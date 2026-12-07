/**
 * 列存**混合容器**：把 `CompactLog` 的列存前缀接成 `session.log` 的只读代理。
 *
 * ## 形态（形态 B 的结构本体）
 *
 * ```
 *                 session.log
 *                      │
 *         ┌────────────┴─────────────┐
 *         │   混合容器（本文件）      │
 *         ├──────────────────────────┤
 *    [0, prefixEnd)             [prefixEnd, total)
 *         │                            │
 *    ┌────┴─────┐                  真尾数组（真事件对象）
 *    │          │
 *  保留集      列存（CompactLog.materialize）
 *  （真身）    （有损，读时打「需回盘」标记）
 * ```
 *
 * 三条必须同时满足的宿主契约（`dsh-session:1479-1490`、`:1553-1556`、`:1603`/`:1671`）：
 *
 * 1. `length` = 总事件数；
 * 2. 下标 = `seq`，且**稠密**（不能有 `undefined` 空洞，宿主有 7 条路径直接
 *    遍历 `log` 取属性、没有一处做空值判断）；
 * 3. **可 `push`**（`seq = log.length`，追加就是 `log.push`）。
 *
 * ## 为什么保留集必须是真身
 *
 * 列存材料化出来的事件是**有损**的（非 surface 的 `message.content` 被清空、
 * 长字符串按内容丢弃）。宿主有几条路径**直接读 `log[seq]` 并消费正文**：
 *
 * | 消费者 | 读什么 | 有损会怎样 |
 * |---|---|---|
 * | `Session.deriveMessages`（`dsh-session:1753-1768`） | `this.log[seq]`，seq 来自 `surface.nodes` | 空正文发给模型 |
 * | `assertDeveloperHeader`（`surface.js:340`） | `log[headerSeq].data.header.tools` | 工具定义丢失 |
 * | `assertToolResultRewrite`（`surface.js:399`） | `log[originalSeq]` 结构比对 | fold 抛错 |
 * | `assertSystemHeadRewrite`（`surface.js:422`） | `log[state.nodes[0]]` | fold 抛错 |
 * | `imageOffloadProjection` | `log[targets[].seq].data.message.content` | `image index 0 does not exist` |
 *
 * 所以保留集（与窗口化共用 `computeWindow` 的同一套判据）走**真身**，
 * 其余才走列存。这样 `deriveMessages` 的字节正确性**不依赖** compact-log 的
 * 保留策略（路线 B）是否已经落定 —— 少省约 2.5% 的事件，换掉一整类依赖。
 *
 * ## 为什么 `Array.isArray(container) === false`
 *
 * 它是 Proxy（target 是普通对象，`ownKeys` 只暴露 `length`）：`Array.isArray`
 * 对非数组 target 的 Proxy 一律 false。仓库里有四处 `Array.isArray` 闸
 * （见 `lib/compact-view.js` 的 `isDenseEventContainer`），必须一起换掉，
 * 否则它们会**静默跳过**（不抛错）。
 *
 * ## `JSON.stringify(container) === '{}'`
 *
 * 这是刻意保留的危险面（与 `CompactLog.asView()` 同款设计）：容器只给
 * 「按元素访问」的消费者用。任何把整个事件数组序列化的地方都必须先
 * `snapshotEvents()`（那条路径已被补丁接管，返回真数组）。
 */

import { isCompactLogContainer } from './compact-view.js'

/**
 * 造一个列存混合容器。
 *
 * @param {object} options - 选项。
 * @param {object} options.store - `CompactLog`，覆盖 `[0, prefixEnd)`。
 * @param {number} options.prefixEnd - 列存前缀的结束下标（= 尾部真数组起点的 seq）。
 * @param {Map<number, object>} options.keepEvents - 保留集：seq → **真身**事件。
 * @param {object[]} options.tailEvents - 尾部真数组（下标 0 对应 `seq = prefixEnd`）。
 * @param {((seq: number, event: object) => object) | undefined} [options.markPrefix]
 *   列存材料化事件的下发钩子（打「需回盘」标记；返回同一个或包装后的对象）。
 * @param {object} [options.state] - 共享可变状态（`{ target }`，写时切换用）。
 * @param {((kind: string) => void) | undefined} [options.onMutate] - 追加/长度变更钩子。
 * @returns {object} 混合容器代理。
 */
export function createHybridContainer({
  store,
  prefixEnd,
  keepEvents,
  tailEvents,
  markPrefix,
  state,
  onMutate,
}) {
  const shared = state ?? { target: null }
  /**
   * 列存的可空引用。
   *
   * 写时切换（`decompact`）之后，前缀已经被材料化进真数组，列存**必须能被回收**
   * —— 它才是内存大头（typed array 的底层 `ArrayBuffer` 不在 V8 堆里，但一样
   * 是常驻）。而闭包变量本身不可从外部置空，所以用一层 `{ value }` 容器。
   */
  const storeRef = { value: store }
  shared.storeRef = storeRef
  shared.keepEvents = keepEvents
  shared.tailEvents = tailEvents

  /** 当前事件总数。切换后以真数组为准。 */
  function size() {
    return shared.target !== null ? shared.target.length : prefixEnd + tailEvents.length
  }

  /**
   * 取第 seq 条事件（材料化只发生在列存前缀的**非保留**区间）。
   *
   * @param {number} seq - 下标 = seq。
   * @returns {object | undefined} 事件。
   */
  function readAt(seq) {
    if (!Number.isInteger(seq) || seq < 0) return undefined
    const target = shared.target
    if (target !== null) return target[seq]
    if (seq >= prefixEnd) return tailEvents[seq - prefixEnd]
    const kept = keepEvents.get(seq)
    if (kept !== undefined) return kept
    const active = storeRef.value
    if (active === undefined) return undefined
    const event = active.materialize(seq)
    if (event === undefined) return undefined
    return markPrefix === undefined ? event : markPrefix(seq, event)
  }

  /** 数组式迭代器（宿主 `[...log]` / `for…of` / `entries()` 都走这里）。 */
  function * iterate() {
    const total = size()
    for (let seq = 0; seq < total; seq += 1) yield readAt(seq)
  }

  /**
   * 归一化 `slice` 的起止下标（与 `Array.prototype.slice` 同语义）。
   *
   * @param {number | undefined} from - 起点。
   * @param {number | undefined} to - 终点。
   * @param {number} total - 长度。
   * @returns {{ lo: number, hi: number }} 区间。
   */
  function clampRange(from, to, total) {
    const rawLo = from === undefined ? 0 : Math.trunc(Number(from)) || 0
    const rawHi = to === undefined ? total : Math.trunc(Number(to)) || 0
    const lo = rawLo < 0 ? Math.max(0, total + rawLo) : Math.min(total, rawLo)
    const hi = rawHi < 0 ? Math.max(0, total + rawHi) : Math.min(total, rawHi)
    return { lo, hi: Math.max(lo, hi) }
  }

  /**
   * 写时切换钩子：把追加转交给切换后的真数组。
   *
   * 容器一旦被 `push`，就不再是 `session.log` 了（`lib/windowed-log.js` 的
   * `decompact` 会把 log 换成真数组并 re-point `surfaceManager.log`）。
   * 但 `push` 是**正在穿过容器**的调用，不能丢，所以由 `onMutate` 把
   * 切换后的目标数组写回 `shared.target`，这里再落到那份数组上。
   *
   * @param {object[]} items - 待追加事件。
   * @returns {number} 追加后的长度。
   */
  function pushItems(items) {
    if (shared.target === null && onMutate !== undefined) onMutate('push')
    const target = shared.target
    if (target === null) throw new Error('session-firstpaint: compact log is read-only (decompact hook missing)')
    for (const item of items) target.push(item)
    return target.length
  }

  const methods = {
    at(index) {
      const total = size()
      const seq = typeof index === 'number' && index < 0 ? total + index : Number(index)
      if (!Number.isInteger(seq) || seq < 0 || seq >= total) return undefined
      return readAt(seq)
    },
    slice(from, to) {
      const { lo, hi } = clampRange(from, to, size())
      const out = new Array(hi - lo)
      for (let seq = lo; seq < hi; seq += 1) out[seq - lo] = readAt(seq)
      return out
    },
    * entries() {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) yield [seq, readAt(seq)]
    },
    * keys() {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) yield seq
    },
    * values() { yield * iterate() },
    push(...items) { return pushItems(items) },
    find(predicate, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const event = readAt(seq)
        if (predicate.call(thisArg, event, seq, proxy)) return event
      }
      return undefined
    },
    findLast(predicate, thisArg) {
      for (let seq = size() - 1; seq >= 0; seq -= 1) {
        const event = readAt(seq)
        if (predicate.call(thisArg, event, seq, proxy)) return event
      }
      return undefined
    },
    findIndex(predicate, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (predicate.call(thisArg, readAt(seq), seq, proxy)) return seq
      }
      return -1
    },
    findLastIndex(predicate, thisArg) {
      for (let seq = size() - 1; seq >= 0; seq -= 1) {
        if (predicate.call(thisArg, readAt(seq), seq, proxy)) return seq
      }
      return -1
    },
    forEach(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) callback.call(thisArg, readAt(seq), seq, proxy)
    },
    map(callback, thisArg) {
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = callback.call(thisArg, readAt(seq), seq, proxy)
      return out
    },
    filter(callback, thisArg) {
      const out = []
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const event = readAt(seq)
        if (callback.call(thisArg, event, seq, proxy)) out.push(event)
      }
      return out
    },
    flatMap(callback, thisArg) {
      const out = []
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const value = callback.call(thisArg, readAt(seq), seq, proxy)
        if (Array.isArray(value)) out.push(...value)
        else out.push(value)
      }
      return out
    },
    reduce(callback, ...rest) {
      const total = size()
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value')
      let seq = rest.length > 0 ? 0 : 1
      let accumulator = rest.length > 0 ? rest[0] : readAt(0)
      for (; seq < total; seq += 1) accumulator = callback(accumulator, readAt(seq), seq, proxy)
      return accumulator
    },
    reduceRight(callback, ...rest) {
      const total = size()
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value')
      let seq = rest.length > 0 ? total - 1 : total - 2
      let accumulator = rest.length > 0 ? rest[0] : readAt(total - 1)
      for (; seq >= 0; seq -= 1) accumulator = callback(accumulator, readAt(seq), seq, proxy)
      return accumulator
    },
    some(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (callback.call(thisArg, readAt(seq), seq, proxy)) return true
      }
      return false
    },
    every(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (!callback.call(thisArg, readAt(seq), seq, proxy)) return false
      }
      return true
    },
    indexOf(value, from) {
      const { lo } = clampRange(from, undefined, size())
      const total = size()
      for (let seq = lo; seq < total; seq += 1) {
        if (readAt(seq) === value) return seq
      }
      return -1
    },
    lastIndexOf(value, from) {
      const total = size()
      let seq = from === undefined ? total - 1 : Math.min(total - 1, Math.trunc(Number(from)) || 0)
      if (seq < 0) seq += total
      for (; seq >= 0; seq -= 1) {
        if (readAt(seq) === value) return seq
      }
      return -1
    },
    includes(value, from) {
      return methods.indexOf(value, from) !== -1
    },
    join(separator) {
      const total = size()
      const parts = new Array(total)
      for (let seq = 0; seq < total; seq += 1) parts[seq] = String(readAt(seq))
      return parts.join(separator)
    },
    toString() { return methods.join(',') },
    toReversed() {
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = readAt(total - 1 - seq)
      return out
    },
  }

  // ## 目标对象上**不挂** `length` 自有属性（Proxy 不变量）
  //
  // 长度是会变的（`push`）。一旦把它定义成 target 上的
  // `writable:false/configurable:false` 数据属性，`get` trap 就必须永远返回
  // 同一个值，否则每次读 `.length` 都会抛
  // 「proxy invariant: expected the same value」。而 `CompactLog.asView()`
  // 能那么写，是因为它是**只读**的、长度永不改变。
  //
  // 所以这里 target 保持空对象，`length` 由 trap 现算：
  //   - `ownKeys` 返回 `['length']`（target 可扩展，允许报告额外键）；
  //   - `getOwnPropertyDescriptor('length')` 必须 `configurable: true`
  //     （「不存在的自有属性不能报告为不可配置」这条不变量）；
  //   - 因此**不支持** `Object.freeze(container)`：`preventExtensions`
  //     直接返回 false（冻结会抛 TypeError —— 显式失败，好过静默错值）。
  //     需要冻结副本的调用方走 `snapshotEvents()`（补丁返回真数组）。
  const target = {}

  let proxy
  proxy = new Proxy(target, {
    get(_target, property) {
      if (property === 'length') return size()
      if (property === Symbol.iterator) return methods.values
      if (property === Symbol.toStringTag) return 'Array'
      if (property === 'constructor') return Array
      if (property === 'log') return undefined
      if (typeof property === 'string') {
        if (/^\d+$/u.test(property)) return readAt(Number(property))
        return Object.hasOwn(methods, property) ? methods[property] : undefined
      }
      return undefined
    },
    has(_target, property) {
      if (property === 'length' || property === Symbol.iterator) return true
      if (property === Symbol.toStringTag || property === 'constructor') return true
      if (typeof property === 'string') {
        if (/^\d+$/u.test(property)) return Number(property) < size()
        return Object.hasOwn(methods, property)
      }
      return false
    },
    ownKeys() {
      // 只暴露 `length`：target 上没有数字自有属性，返回数字键会直接触发
      // Proxy 不变量 TypeError（`CompactLog.asView()` 踩过同一条）。
      return ['length']
    },
    getOwnPropertyDescriptor(_target, property) {
      if (property === 'length') {
        // `configurable` 必须是 true：该属性并不在 target 上，
        // 报告成不可配置会违反 Proxy 不变量（见上面 target 的说明）。
        return {
          value: size(),
          writable: false,
          enumerable: false,
          configurable: true,
        }
      }
      // 数字键**必须**返回 undefined（返回描述符 = 声明 target 有该自有属性，
      // 与 ownKeys 不返回它矛盾 → 不变量错误）。
      return undefined
    },
    set(_target, property, value) {
      // 长度只能通过 `push` 增长：直接赋 `length` 会绕过 `seq = log.length` 契约。
      if (property === 'length') return false
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        const seq = Number(property)
        if (shared.target !== null) { shared.target[seq] = value; return true }
        if (seq >= prefixEnd) { tailEvents[seq - prefixEnd] = value; return true }
        // 前缀里的槽位：正文补全（`surface-body`）会这样写。收进保留集，
        // **不**触发写时切换（这不是追加，长度不变）。
        keepEvents.set(seq, value)
        return true
      }
      return false
    },
    defineProperty(_target, property, descriptor) {
      if (property === 'length') return false
      // 数字键走 set 同一条路（`Object.defineProperty(log, seq, {value})`）。
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        const seq = Number(property)
        if (descriptor === null || typeof descriptor !== 'object') return false
        if (!('value' in descriptor)) return false
        return true
      }
      return false
    },
    deleteProperty() { return false },
    preventExtensions() {
      // 不支持冻结（理由见上面 target 的说明）：显式失败，不静默给错值。
      return false
    },
    setPrototypeOf() { return false }
  })

  return proxy
}

/**
 * 容器是否已「切回真事件」（诊断/探针用）。
 *
 * @param {unknown} container - 容器。
 * @param {object} state - 共享状态。
 * @returns {boolean} 是否已切换。
 */
export function isSwitched(container, state) {
  if (!isCompactLogContainer(container)) return true
  return state !== null && typeof state === 'object' && state.target !== null
}
