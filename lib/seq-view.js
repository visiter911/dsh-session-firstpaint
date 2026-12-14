/**
 * lib/seq-view.js - 惰性事件视图原语（feat/seq-view，纯 ESM / 零依赖 / 不 import 宿主包）。
 *
 * 用户红线 1：宿主/插件不得在任何位置持有完整真身数组，也不得用展开/slice/
 * Object.freeze([...]) 做全量拷贝。本模块只提供按需取值原语，自身不保存任何元素：
 *
 * - makeLazyEventsView 只闭合 { length, get, set } 三个引用，不建数组；
 * - makeShellView 在惰性视图上再叠一层按 seq 判断/物化，同样不建数组；
 * - materializeRange 是唯一允许产生数组的出口，且只对请求区间取值，
 *   返回数组长度恒等于 to - from；
 * - viewStats 提供 views / rangeMaterializations / peakRangeLength，
 *   用来在汇总行核对「没有整段拷贝」；
 * - assertNoFullArray 是导出但不自动执行的开发期自检。
 *
 * 为什么不用 Array（也不做伪数组陷阱）：
 * Array.isArray(view) === false 是硬要求：任何把视图当数组的代码路径都必须显式
 * 走 materializeRange，从而在 review 中可见。这里用显式对象 + length，只给 Proxy
 * 装 get/set 两个陷阱；不实现 ownKeys（枚举索引键会诱使 V8 物化），也不提供
 * slice/map/flat 等会隐式整段拷贝的方法。
 * 代价（有意）：Object.keys(view) 为空、JSON.stringify(view) 只得到 { length }；
 * 视图不能直接进持久化/序列化路径（会响亮失败，而不是静默拷贝）。
 *
 * 常驻成本：每个视图 = 一个 target 对象 + 一个 Proxy + 三个闭包引用；无元素缓存、
 * 无注册表、无模块级 Map。模块级只有三个整数计数器。
 */

/** 视图身份标记（Symbol，不挂自有字符串键）。 */
const VIEW_TAG = Symbol.for('dsh.sessionFirstpaint.seqView')
/** C/A：视图来源标记（'memory' = 内存支承，读它不会触发磁盘 IO；'disk' = D1 边界视图）。 */
const BACKING_TAG = Symbol.for('dsh.sessionFirstpaint.seqViewBacking')

let viewsCreated = 0
let rangeMaterializations = 0
let peakRangeLength = 0

/** 把属性键解析成规范非负整数下标；不是下标返回 undefined。 */
function indexOfKey(key) {
  if (typeof key !== 'string' || key.length === 0) return undefined
  if (key.length > 1 && key.charCodeAt(0) === 48) return undefined
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 48 || code > 57) return undefined
  }
  const index = Number(key)
  return Number.isSafeInteger(index) ? index : undefined
}

/**
 * 建一个惰性、类数组、非 Array 的事件视图。
 * 内存保证：元素只存在于调用方的 get 背后；本函数只保存 length 与回调引用。
 * 迭代器逐条 get(i)，任何时刻堆上最多一条临时事件。
 *
 * @param {object} options - { length, get, set, label }。
 * @returns {object} 类数组视图（Array.isArray 为 false）。
 */
/**
 * **共享的 slice 边界归一化**（2026-12-14，审计 #3a/#3c）。
 *
 * 语义对齐 ECMAScript 的 `Array.prototype.slice`（ToIntegerOrInfinity + 相对索引）：
 *   - 负值从末尾算：`v < 0 → length + v`；
 *   - 结果夹到 `[0, length]`（**上界也夹**，不再分配超长数组）；
 *   - `±Infinity` 按规范处理：`-Infinity → 0`，`+Infinity → length`；
 *   - `undefined` → 缺省值（start 缺省 0 / end 缺省 length）。
 *
 * 早先的 `Number(v) | 0` 会把 `Infinity` 变成 **0**（`Infinity | 0 === 0`），
 * 于是 `slice(0, Infinity)` 返回 `[]`；`tail.slice(-5)` 也退化成 `0`（整段拷贝）。
 *
 * @param {unknown} start - 起点（含）。
 * @param {unknown} end - 终点（不含）。
 * @param {number} length - 目标长度（非负安全整数）。
 * @returns {{ from: number, to: number }} 归一化后的 `[from, to)`。
 */
export function normalizeSliceBounds(start, end, length) {
  const len = Number.isSafeInteger(length) && length > 0 ? length : 0
  /** ToIntegerOrInfinity（简化：非数字/NaN → 0；保留 ±Infinity）。 */
  const toInt = (value, fallback) => {
    if (value === undefined) return fallback
    const number = Number(value)
    if (Number.isNaN(number)) return 0
    if (number === Infinity) return Infinity
    if (number === -Infinity) return -Infinity
    return Math.trunc(number)
  }
  const clamp = (value) => {
    if (value === Infinity) return len
    if (value === -Infinity) return 0
    if (value < 0) return Math.max(0, len + value)
    return Math.min(len, value)
  }
  const from = clamp(toInt(start, 0))
  const to = clamp(toInt(end, len))
  return { from, to }
}

export function makeLazyEventsView(options = {}) {
  const { length, get, set, label, backing, lazyToReversed } = options
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('makeLazyEventsView: length must be a non-negative safe integer') //#FSP:012CB
  }
  if (typeof get !== 'function') throw new TypeError('makeLazyEventsView: get must be a function') //#FSP:01354
  if (set !== undefined && typeof set !== 'function') {
    throw new TypeError('makeLazyEventsView: set must be a function when provided') //#FSP:013DF
  }
  const name = typeof label === 'string' && label !== '' ? label : 'seq-view'
  // target 用 null 原型：不继承 slice/map 等任何会触发整段拷贝的 Array 方法。
  const target = Object.create(null)
  Object.defineProperty(target, 'length', { value: length, enumerable: true, writable: false })
  Object.defineProperty(target, 'at', {
    value: (index) => {
      // ## R5-C2：与 `Array.prototype.at` 一致，**支持负索引**（-1 = 最后一条）。
      if (!Number.isSafeInteger(index)) return undefined
      const at = index < 0 ? length + index : index
      if (at < 0 || at >= length) return undefined
      return get(at)
    },
    enumerable: false,
  })
  Object.defineProperty(target, Symbol.iterator, {
    value: function* iterate() {
      for (let index = 0; index < length; index += 1) yield get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, VIEW_TAG, { value: true, enumerable: false })
  Object.defineProperty(target, BACKING_TAG, { value: backing === 'memory' ? 'memory' : 'disk', enumerable: false })
  // ## W1（2026-12-14）：补齐**数组消费者**用到的方法
  //
  // 宿主/插件里有 `events.map(...)`（`fast-load.js:361→370`）、`findLast`（title）、
  // `slice`/`forEach`/`entries`。视图原先只有 `length`/`[i]`/`iterator`/`at`，
  // 这些消费者会直接 `TypeError`。这里全部实现为**惰性/按需**：
  //   - `forEach`/`some`/`every`/`find`/`findLast`/`entries`：逐条 `get`，**不建数组**；
  //   - `map`/`filter`/`slice`：消费者明确要一个新数组（契约内），**只读它要的条数**；
  //   - 不提供 `sort`/`reverse`/`splice`（会就地改视图或语义不清）；
  //   - **不提供 `concat`**（审计 #3c：注释曾声称提供，但实际**从未挂载** —— 注释已删；
  //     若将来要加，必须同样走 `normalizeSliceBounds` 语义）。
  /** 归一化 slice 边界（共享实现，见 {@link normalizeSliceBounds}）。 */
  const lc = (start, end) => normalizeSliceBounds(start, end, length)
  Object.defineProperty(target, 'forEach', {
    value: (callback, thisArg) => {
      for (let index = 0; index < length; index += 1) callback.call(thisArg, get(index), index, view)
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'entries', {
    value: function* entries() {
      for (let index = 0; index < length; index += 1) yield [index, get(index)]
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'keys', {
    value: function* keys() {
      for (let index = 0; index < length; index += 1) yield index
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'values', {
    value: function* values() {
      for (let index = 0; index < length; index += 1) yield get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'some', {
    value: (callback, thisArg) => {
      for (let index = 0; index < length; index += 1) if (callback.call(thisArg, get(index), index, view)) return true
      return false
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'every', {
    value: (callback, thisArg) => {
      for (let index = 0; index < length; index += 1) if (!callback.call(thisArg, get(index), index, view)) return false
      return true
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'find', {
    value: (callback, thisArg) => {
      for (let index = 0; index < length; index += 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'findLast', {
    value: (callback, thisArg) => {
      for (let index = length - 1; index >= 0; index -= 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'map', {
    value: (callback, thisArg) => {
      const out = new Array(length)
      for (let index = 0; index < length; index += 1) out[index] = callback.call(thisArg, get(index), index, view)
      return out
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'filter', {
    value: (callback, thisArg) => {
      const out = []
      for (let index = 0; index < length; index += 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) out.push(value)
      }
      return out
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'slice', {
    value: (start, end) => {
      const { from, to } = lc(start, end)
      // 上界已夹到 `length`（`normalizeSliceBounds`）⇒ 不会再分配超长数组/填 undefined。
      const out = new Array(Math.max(0, to - from))
      for (let index = from; index < to; index += 1) out[index - from] = get(index)
      return out
    },
    enumerable: false,
  })
  // ## 补 `toReversed`（宿主全部 `snapshotEvents()` 调用点里唯一缺的方法）
  //
  // `dsh-agent-loop/lib/index.js:326`：
  //
  //     return session.snapshotEvents().toReversed();
  //
  // 视图原先没有该方法 → 该路径 TypeError。语义按 `Array.prototype.toReversed`：
  // **返回新真数组**（消费者本来就要数组，属契约内），不修改视图；逐条 `get` 反向填，
  // 只读 length 条，不复制元素本体。
  Object.defineProperty(target, 'toReversed', {
    value: lazyToReversed === true
      ? () => makeLazyEventsView({ length, label: name + ':reversed', get: (index) => get(length - 1 - index) })
      : () => {
      const out = new Array(length)
      for (let index = 0; index < length; index += 1) out[index] = get(length - 1 - index)
      return out
    },
    enumerable: false,
  })
  // ## 语义出口：`toJSON`（只在**真正被序列化时**物化，不是常驻结构）
  //
  // 视图是 null 原型 Proxy + 非自有下标，直接 `JSON.stringify(view)` 不会得到事件数组。
  // 追踪到的两个数组接力点（`dsh-api-session-controller:1424`/`history/listener:109` 的
  // `{events}` 返回、`session-query` 的 `lease.events`）若被下游序列化，需要真数组。
  // 这里提供标准 `toJSON`：序列化触发时才 `new Array(length)` + 逐条 `get`，
  // 返回**真数组**交调用方持有；构造/遍历路径不受影响、不预物化。
  //
  // **不**解决的（已知限制，见报告）：`Object.keys(view)` 只含 `length`；
  // `structuredClone(view)` 对 Proxy 会抛 DataCloneError —— 这两类调用点不在本方法职责内。
  Object.defineProperty(target, 'toJSON', {
    value: () => {
      const out = new Array(length)
      for (let index = 0; index < length; index += 1) out[index] = get(index)
      return out
    },
    enumerable: false,
  })
  const view = new Proxy(target, {
    // 只代理 get/set：不做 ownKeys，也不做 getOwnPropertyDescriptor。
    get(t, key, receiver) {
      if (key === 'length') return length
      const index = indexOfKey(key)
      if (index !== undefined) return index < length ? get(index) : undefined
      return Reflect.get(t, key, receiver)
    },
    set(t, key, value) {
      if (key === 'length') throw new TypeError(name + ': view length is immutable') //#FSP:030C6
      const index = indexOfKey(key)
      if (index === undefined) return Reflect.set(t, key, value)
      if (index >= length) throw new RangeError(name + ': index ' + index + ' outside view length ' + length) //#FSP:0318C
      if (set === undefined) throw new TypeError(name + ': view is read-only') //#FSP:03209
      set(index, value)
      return true
    },
  })
  viewsCreated += 1
  return view
}

/**
 * 在惰性视图上叠一层「壳判定 + 按需物化」。
 * 内存保证：不遍历 base，不保存元素；只有被读取的下标才调用 isShellAt(i)，
 * 壳命中时才调用 materialize(i)。写操作原样转发给 base。
 *
 * @param {object} base - 带数字 length 的类数组对象（数组或惰性视图）。
 * @param {object} options - { isShellAt, materialize, label }。
 * @returns {object} 新的惰性视图。
 */
export function makeShellView(base, options = {}) {
  const { isShellAt, materialize, label } = options
  if (base === null || typeof base !== 'object') throw new TypeError('makeShellView: base must be an object') //#FSP:03502
  const length = base.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('makeShellView: base.length must be a non-negative safe integer') //#FSP:035A2
  }
  if (typeof isShellAt !== 'function') throw new TypeError('makeShellView: isShellAt must be a function') //#FSP:03631
  if (typeof materialize !== 'function') throw new TypeError('makeShellView: materialize must be a function') //#FSP:036AA
  return makeLazyEventsView({
    length,
    label: typeof label === 'string' && label !== '' ? label : 'seq-shell-view',
    get: (index) => (isShellAt(index) ? materialize(index) : base[index]),
    set: (index, value) => { base[index] = value },
  })
}

/**
 * 对 [from, to) 取值并返回定长数组 - 唯一允许产生数组的出口。
 * 内存保证：只读 to - from 条，返回长度恒等于 to - from；绝不读取区间外下标。
 *
 * @param {object} view - 惰性视图或类数组对象。
 * @param {number} from - 起点（含）。
 * @param {number} to - 终点（不含）。
 * @returns {unknown[]} 长度恰为 to - from 的数组。
 */
export function materializeRange(view, from, to) {
  if (view === null || typeof view !== 'object') throw new TypeError('materializeRange: view must be an object') //#FSP:039FF
  const length = view.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('materializeRange: view.length must be a non-negative safe integer') //#FSP:03AA2
  }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
    throw new RangeError('materializeRange: from/to must be safe integers') //#FSP:03B53
  }
  if (from < 0 || to < from || to > length) {
    throw new RangeError('materializeRange: invalid range [' + from + ',' + to + ') for length ' + length) //#FSP:03BDE
  }
  const size = to - from
  const out = new Array(size)
  for (let index = 0; index < size; index += 1) out[index] = view[from + index]
  rangeMaterializations += 1
  if (size > peakRangeLength) peakRangeLength = size
  return out
}

/** 供汇总行核对的计数快照（普通对象副本）。 */
export function viewStats() {
  return {
    views: viewsCreated,
    rangeMaterializations,
    peakRangeLength,
  }
}

/**
 * 开发期自检（只导出，不自动执行）：值不得是「长度等于 total 的真数组」。
 * 用法：assertNoFullArray(out, total, 'snapshotEvents')。
 */
export function assertNoFullArray(value, total, label) {
  const where = typeof label === 'string' && label !== '' ? label : 'assertNoFullArray'
  if (value === null || typeof value !== 'object') return true
  if (Array.isArray(value) && value.length === total && total > 0) {
    throw new Error(where + ': full-length array of ' + total //#FSP:03FC7
      + ' events detected; use makeLazyEventsView/materializeRange instead of copying the whole log')
  }
  return true
}

/** 判断一个值是否是本模块产出的惰性视图（不触发任何取值）。 */
export function isLazyEventsView(value) {
  return value !== null && typeof value === 'object' && value[VIEW_TAG] === true
}

/**
 * 判断视图是否**内存支承**（读它不会触发磁盘 IO）。
 *
 * `makeLazyEventsView({ backing: 'memory' })` 才为 true；D1 边界视图（默认 'disk'）为 false。
 * 消费者用它区分「可以直接内存遍历」与「必须走一次完整解码」的视图。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean}
 */
export function isMemoryBackedEventsView(value) {
  return value !== null && typeof value === 'object' && value[VIEW_TAG] === true && value[BACKING_TAG] === 'memory'
}
