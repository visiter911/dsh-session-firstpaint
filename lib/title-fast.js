/**
 * 标题快取：把 `SessionTitleService.get()` 从「整段物化」降成「一次索引命中」。
 *
 * ## 问题（实测事实）
 *
 * 宿主 `dsh-session-title:287-289`：
 *
 * ```js
 * get(session) { return foldSessionTitle(session.snapshotEvents()); }
 * ```
 *
 * `snapshotEvents()` 是**实参**，eager 求值：先物化整份日志再交给
 * `foldSessionTitle` 的 `events.findLast(item => item.type === 'session/title')`
 * （`dsh-session-title:188-189`）。
 *
 * 列存会话上 `snapshotEvents()` 走 `compactSnapshot()`（`lib/windowed-log.js`），
 * 也就是 `new Array(n)` + 逐 seq 从列里重建事件对象 —— 10 万条会话实测几百 ms、
 * 瞬时几百 MB。「补一条尾部 title 事件」**解决不了**这个问题（物化照旧，只省
 * `findLast` 的 ~33 ms），所以这里根本不追加事件，只把「找最后一条 title」的
 * 定位改成索引直达。
 *
 * ## 做法
 *
 * 1. `record.store.lastSeqOfType('session/title')`（配合 `buildRareIndex()`
 *    的稀疏索引，常驻 5~6 KB）直接给出前缀 [0, prefixEnd) 里最后一条 title 的
 *    seq，**不物化任何事件**；
 * 2. 尾部 [prefixEnd, total) 是**真事件数组**（`record.tailEvents`），从尾往前
 *    比较 `type` 即可，同样不物化（列存构建后任何 append 都会先 `decompact`，
 *    所以 `switched !== true` 时尾部不会变长）；
 * 3. 只有命中的那**一条**事件用容器 `[seq]` 物化（与 `compactSnapshot()` 同一
 *    条读取路径，保证拿到的对象逐字段相同）；
 * 4. 按宿主 `titleSnapshotFromState()` 的字段表重建快照（含防御性拷贝与深冻结）。
 *
 * ## 安全线
 *
 * 任何一步不符合预期（没有 record、已切换回真数组、索引说没有但事件类型不符、
 * `data.title` 不是字符串、`messageSeqs` 不可迭代……）都返回 `hit: false`，
 * 调用方**原样回退**到宿主实现。宁可慢一次，绝不让标题变样子或变没有。
 */

/** 快照没有命中（调用方必须回退宿主实现）。 */
export const TITLE_FAST_MISS = Object.freeze({ hit: false })

/** 标记：这个函数已经是本模块装的快取包装。 */
const FAST = Symbol.for('dsh.sessionFirstpaint.titleFast')
/** 标记：包装上挂着的原始实现。 */
const ORIGINAL = Symbol.for('dsh.sessionFirstpaint.titleFastOriginal')

/**
 * `lib/packed-shell.js` 的模块级类型字典（同一个 `Symbol.for` 键，只读）。
 *
 * `ShellSidecar`（packedShell 大会话的 store）**没有** `lastSeqOfType`，但它有
 * `typeIds: Uint8Array`（每 seq 一个类型 id）与 `length`（= 前缀条数）。本模块
 * 不改 packed-shell，只借用它的全局字典把类型名映射成 id，然后**反向扫一遍列**
 * 找最后一条 `session/title`（O(前缀)，`Uint8Array` 扫描，无对象分配、无读盘）。
 */
const SHELL_TYPE_DICT_KEY = Symbol.for('dsh.sessionFirstpaint.shellTypeDict')

/**
 * 深冻结（与宿主 `dsh-util-values` 的 `deepFreeze` 同语义：递归冻结数组与普通对象）。
 *
 * @template T
 * @param {T} value - 待冻结值。
 * @returns {T} 同一个值。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/**
 * 类型名 → packed 列 id（字典未建 / 该类型从未入库 → `undefined`）。
 *
 * id `0` 是 `<unknown>` 保留槽，不能当命中（否则会定位到外挂类型的首条）。
 *
 * @param {string} name - 事件类型名。
 * @returns {number | undefined} 列 id。
 */
function shellTypeIdOf(name) {
  const dict = globalThis[SHELL_TYPE_DICT_KEY]
  if (dict === null || typeof dict !== 'object') return undefined
  const ids = dict.ids
  if (ids === null || typeof ids !== 'object' || typeof ids.get !== 'function') return undefined
  const id = ids.get(name)
  return typeof id === 'number' && id > 0 ? id : undefined
}

/**
 * packed 前缀列上的「最后一条某类型事件」的 seq（等价于 `lastSeqOfType`）。
 *
 * 只读 `store.typeIds`（`Uint8Array`，下标 = seq）；不做物化、不读盘。
 * 任何形状不符合预期都返回 `undefined`（调用方回退宿主实现）。
 *
 * @param {object} store - `ShellSidecar` 实例。
 * @param {string} type - 事件类型名。
 * @returns {number | undefined} seq。
 */
function lastSeqOfTypeFromColumn(store, type) {
  const ids = store.typeIds
  if (ids === null || typeof ids !== 'object' || typeof ids.length !== 'number' || ids.length <= 0) return undefined
  const declared = typeof store.length === 'number' && store.length >= 0 ? store.length : ids.length
  const length = Math.min(declared, ids.length)
  if (!(length > 0)) return undefined
  const id = shellTypeIdOf(type)
  if (id === undefined) return undefined
  for (let seq = length - 1; seq >= 0; seq -= 1) {
    if (ids[seq] === id) return seq
  }
  return undefined
}

/**
 * 防御性拷贝 title 来源（逐项对齐宿主 `copySessionTitleSource`）。
 *
 * 快照里**不能**别名日志里的对象：日志对象被列存 LRU / 容器共享，
 * 一旦被消费方改写就会污染日志。
 *
 * @param {object} source - 事件里的 `data.source`。
 * @returns {object} 拷贝。
 */
function copySource(source) {
  if (source === null || typeof source !== 'object') {
    throw new TypeError('title source is not an object') //#FSP:01583
  }
  switch (source.kind) {
    case 'fallback': return { kind: 'fallback' }
    case 'provider': {
      const out = { kind: 'provider', provider: source.provider }
      if (source.model !== undefined) out.model = { ...source.model }
      return out
    }
    case 'user': return { kind: 'user' }
    default:
      throw new TypeError(`unknown title source kind: ${String(source.kind)}`) //#FSP:01705
  }
}

/**
 * 从**一条** `session/title` 事件构造快照（逐字段对齐
 * `dsh-session-title` 的 `foldSessionTitle` + `titleSnapshotFromState`）。
 *
 * @param {object} event - `session/title` 事件。
 * @param {object} data - 事件 `data`（显式传入，避免重复取属性）。
 * @returns {{ title: string, messageSeqs: number[], source: object, eventSeq: number, updatedAt: number }} 冻结快照。
 */
export function titleSnapshotOfEvent(event, data) {
  return deepFreeze({
    title: data.title,
    messageSeqs: [...data.messageSeqs],
    source: copySource(data.source),
    eventSeq: event.seq,
    updatedAt: event.time,
  })
}

/**
 * 列存会话上的「最后一条 title」快取。
 *
 * @param {object} session - `Session` 实例。
 * @param {object | undefined} record - `compactRecordOfSession(session)` 的结果。
 * @returns {typeof TITLE_FAST_MISS | { hit: true, snapshot: object }} 命中结果。
 *   **不再有** `{ hit: true, snapshot: undefined }`：那种返回值会让调用方
 *   跳过宿主实现、把标题直接变成空（见 `seq === undefined` 处的说明）。
 */
export function titleFastLookup(session, record) {
  if (session === null || typeof session !== 'object') return TITLE_FAST_MISS
  if (record === null || typeof record !== 'object') return TITLE_FAST_MISS
  // 已写时切换回真数组：容器没了，索引也不再代表完整日志 → 回退宿主实现。
  if (record.switched === true) return TITLE_FAST_MISS
  const store = record.store
  const container = session.log
  if (store === null || typeof store !== 'object') return TITLE_FAST_MISS
  if (container === null || typeof container !== 'object') return TITLE_FAST_MISS
  const total = typeof container.length === 'number' ? container.length : undefined
  if (total === undefined) return TITLE_FAST_MISS
  const prefixEnd = typeof record.prefixLength === 'number' ? record.prefixLength : 0
  // ## issue #10.4：packedShell 会话也必须命中
  //
  // 早先只认 `store.lastSeqOfType`（`CompactLog` 的稀疏索引）。生产主路径是
  // `packedShell`（`ShellSidecar`），它**没有**这个方法 → 所有大会话
  // `TITLE_FAST_MISS`，退回 `snapshotEvents()` 整段物化（本模块存在的理由）。
  // 这里补一条**等价路径**：`ShellSidecar.typeIds`（Uint8Array，下标 = seq）
  // 反向扫最后一条 `session/title`。不读盘、不物化，形状不符就回退。
  const hasTypeIndex = typeof store.lastSeqOfType === 'function'
  const hasTypeColumn = store.typeIds !== null && typeof store.typeIds === 'object'
  if (!hasTypeIndex && !hasTypeColumn) return TITLE_FAST_MISS
  // 列已过期（宿主原地改写过前缀）→ type 列不可信，不许据它定位。
  if (!hasTypeIndex && store.columnsStale === true) return TITLE_FAST_MISS

  let seq
  if (hasTypeIndex) {
    if (store.rareIndex === null && typeof store.buildRareIndex === 'function') {
      // 懒建一次（O(n) 两趟 + 5~6 KB 常驻），之后每次 O(1)。
      store.buildRareIndex()
    }
    seq = store.lastSeqOfType('session/title')
  } else {
    seq = lastSeqOfTypeFromColumn(store, 'session/title')
  }

  // 尾部是构建时的真事件数组：直接比较 `type`，**不物化**。
  const tail = record.tailEvents
  if (Array.isArray(tail)) {
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const event = tail[i]
      if (event !== null && typeof event === 'object' && event.type === 'session/title') {
        const tailSeq = prefixEnd + i
        if (seq === undefined || tailSeq > seq) seq = tailSeq
        break
      }
    }
  }

  // ## `seq === undefined` 必须返回 miss，不能返回「命中但没有标题」
  //
  // `lastSeqOfType` 只走 `buildRareIndex()` 的稀疏索引：**条数 > 阈值（默认 64）
  // 的类型根本不进索引**（`compact-log.js:1917` 的 `counts.get(name) > threshold
  // → continue`）。于是 `index.get(type)` 为 `undefined` 有两种完全不同的含义：
  //
  //   a. 整个前缀里真的没有 `session/title` → 标题本该是空；
  //   b. 该类型条数 > 64、没进索引 → **真正的最后一条 title 漏了**。
  //
  // 早先这里 `return { hit: true, snapshot: undefined }`，把 (b) 也当成 (a)：
  // 调用方拿到 `hit: true` 就直接返回 `undefined` → **标题变空且不回退宿主
  // 实现**（宿主 `foldSessionTitle` 本来能算出来）。凡是「索引缺失/不完整」的
  // 情形都必须走 `TITLE_FAST_MISS`，让调用方原样回退宿主实现 —— 见文件头
  // 「安全线」：任何一步不符合预期都 `hit: false`，宁可慢一次，绝不让标题
  // 变样子或变没有。
  if (seq === undefined) return TITLE_FAST_MISS
  if (typeof seq !== 'number' || seq < 0 || seq >= total) return TITLE_FAST_MISS

  // 只物化这一条：与 `compactSnapshot()` 完全同一条读取路径（container[seq]）。
  const event = container[seq]
  if (event === null || typeof event !== 'object') return TITLE_FAST_MISS
  if (event.type !== 'session/title') return TITLE_FAST_MISS
  const data = event.data
  if (data === null || typeof data !== 'object') return TITLE_FAST_MISS
  // 有损事件（骨架）在这里会被挡住，回退宿主实现拿同样的结果。
  if (typeof data.title !== 'string') return TITLE_FAST_MISS
  if (data.messageSeqs === null || typeof data.messageSeqs !== 'object') return TITLE_FAST_MISS
  if (typeof data.messageSeqs[Symbol.iterator] !== 'function') return TITLE_FAST_MISS
  if (typeof event.seq !== 'number' || typeof event.time !== 'number') return TITLE_FAST_MISS

  return { hit: true, snapshot: titleSnapshotOfEvent(event, data) }
}

/**
 * 把快取装到宿主 `SessionTitleService.prototype.get` 上。
 *
 * 只在 `get` 的**入口**加一层尝试：命中索引就直接返回快照，否则 `this` 上原样
 * 调用原实现。`snapshotEvents()` 的语义一个字节都没改（fork / 导出 / surface
 * 折叠全都还走它）。
 *
 * @param {object} options - 参数。
 * @param {object | undefined} options.ctx - Cordis `Context`（由 `sessions.ctx` 取得）。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {(session: object) => object | undefined} options.recordOf - 取列存记录。
 * @returns {{ installed: boolean, restore: () => void, hits: number, misses: number, errors: number }} 控制句柄。
 */
export function installTitleFast({ ctx, diag, recordOf }) {
  let installed = false
  let restored = false
  /** @type {object | undefined} */
  let patchedProto
  /** @type {object | undefined} */
  let originalDescriptor
  let patchedServiceName
  const counters = { hits: 0, misses: 0, errors: 0 }

  /**
   * 在一个服务实例上装包装（幂等：重复安装复用已挂的原始实现）。
   *
   * @param {object} service - `sessionTitle` 服务实例。
   * @returns {boolean} 是否装好。
   */
  function patchService(service) {
    if (service === null || typeof service !== 'object') return false
    const proto = Object.getPrototypeOf(service)
    if (proto === null || typeof proto !== 'object') return false
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'get')
    if (descriptor === undefined || typeof descriptor.value !== 'function') return false
    // 已经是本模块的包装：复用（热重载时不要包两层）。
    if (descriptor.value[FAST] === true) {
      const previous = descriptor.value[ORIGINAL]
      if (typeof previous !== 'function') return false
      originalDescriptor = { ...descriptor, value: previous }
    } else {
      originalDescriptor = descriptor
    }
    const original = originalDescriptor.value
    const fast = function get(session) {
      try {
        const lookup = titleFastLookup(session, recordOf(session))
        if (lookup !== null && typeof lookup === 'object' && lookup.hit === true) {
          counters.hits += 1
          // 可复现证据（不是每命中都打）：前 3 次 + 每 100 次一行。
          if (counters.hits <= 3 || counters.hits % 100 === 0) {
            diag(`TITLE-FAST-HIT hits=${counters.hits} seq=${String(lookup.snapshot?.eventSeq)} total=${String(session?.log?.length)}`) //#FSP:03730
          }
          return lookup.snapshot
        }
        counters.misses += 1
        // 同一口径的 miss 证据：只打前 3 次 + 每 200 次，避免刷屏。
        if (counters.misses <= 3 || counters.misses % 200 === 0) {
          diag(`TITLE-FAST-MISS misses=${counters.misses} seq=${String(session?.seq)}`) //#FSP:038B3
        }
      } catch {
        // 任何异常都回退：优化绝不能让标题功能变差。
        counters.errors += 1
      }
      return original.call(this, session)
    }
    fast[FAST] = true
    fast[ORIGINAL] = original
    try {
      Object.defineProperty(proto, 'get', { ...originalDescriptor, value: fast })
    } catch {
      return false
    }
    patchedProto = proto
    patchedServiceName = typeof service.name === 'string' ? service.name : 'sessionTitle'
    installed = true
    return true
  }

  /** 还原宿主原型（`stop()` / 热重载）。 */
  function restore() {
    if (restored) return
    restored = true
    if (!installed || patchedProto === undefined || originalDescriptor === undefined) return
    try {
      Object.defineProperty(patchedProto, 'get', originalDescriptor)
    } catch {
      /* 还原失败不阻止卸载 */
    }
  }

  // ---- 安装时机：服务可能还没注册（Cordis 按依赖顺序实例化）----
  let patched = false
  try {
    const service = ctx?.get?.('sessionTitle')
    if (service !== undefined && service !== null) patched = patchService(service)
  } catch {
    /* 拿不到服务就先走 inject */
  }
  if (!patched && typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['sessionTitle'], (injected) => {
        try {
          if (patchService(injected.sessionTitle)) {
            diag(`TITLE-FAST on service=${patchedServiceName}（列存会话按稀疏索引直取最后一条 title）`) //#FSP:03E7E
          }
        } catch {
          /* 安装失败只意味着没有优化 */
        }
      })
      patched = true
    } catch {
      /* inject 不可用（老 ctx）：保持未安装 */
    }
  }
  if (patched && installed) {
    diag(`TITLE-FAST on service=${patchedServiceName}（列存会话按稀疏索引直取最后一条 title）`) //#FSP:03FE9
  }
  return {
    installed,
    restore,
    get hits() { return counters.hits },
    get misses() { return counters.misses },
    get errors() { return counters.errors },
  }
}
