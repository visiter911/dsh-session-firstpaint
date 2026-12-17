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
 * 2. 尾部 [prefixEnd, total) 是 **tail 覆盖层**（`record.tailEvents`，
 *    `makeTailOverlay` 产出的**类数组**，`Array.isArray === false`；不要用
 *    `Array.isArray` 判它）；从尾往前按下标比较 `type` 即可，同样不物化
 *    （列存构建后任何 append 都会先 `decompact`，所以 `switched !== true` 时尾部不会变长）；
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
import { AsyncLocalStorage } from 'node:async_hooks'

import { makeLazyEventsView } from './seq-view.js'

export const TITLE_FAST_MISS = Object.freeze({ hit: false })

/** 标记：这个函数已经是本模块装的快取包装。 */
const FAST = Symbol.for('dsh.sessionFirstpaint.titleFast')
/** 标记：包装上挂着的原始实现。 */
const ORIGINAL = Symbol.for('dsh.sessionFirstpaint.titleFastOriginal')

/**
 * title provider 的 async 作用域（**模块级**，跨 HMR generation 共享）：
 * 只有 provider 自己的 await 链能看到 filtered view；其它并发调用没有 store
 * → 稳定 wrapper 回落原始 `snapshotEvents()`。
 */
const PROVIDER_SCOPE = new AsyncLocalStorage()

/**
 * session → 稳定的 `snapshotEvents` wrapper 注册表（模块级，跨 generation 复用，
 * 绝不在同一 session 上叠第二层）。`owners` = 各 generation 的强引用计集合；
 * 最后一个持有者 release 时从**所有** owner Set 删除该 session（不泄漏 Session）。
 * @type {WeakMap<object, {wrapper: Function, previous: PropertyDescriptor | undefined, active: number, owners: Set<Set<object>>}>}
 */
const SNAPSHOT_SCOPES = new WeakMap()

/** 当前存活的稳定 wrapper 数（探针可读；WeakMap 不可枚举，这是唯一计数出口）。 */
let snapshotScopeCount = 0

/** 标记：本模块安装的稳定 snapshotEvents wrapper。 */
const SNAPSHOT_SCOPED = Symbol.for('dsh.sessionFirstpaint.titleSnapshotScoped')

/**
 * 取快照作用域（必要时安装**稳定 wrapper**）：并发调用只加引用计数，不重复包装。
 * @param {object} session - 会话。
 * @param {Set<object>} [owners] - 本 generation 的强引用集合（release 时按引用计数移除）。
 * @returns {object | undefined} 注册表条目；安装失败时 undefined。
 */
function acquireProviderSnapshot(session, owners) {
  if (session === null || typeof session !== 'object') return undefined
  let entry = SNAPSHOT_SCOPES.get(session)
  if (entry === undefined) {
    const previous = Object.getOwnPropertyDescriptor(session, 'snapshotEvents')
    const baseSnapshot = session.snapshotEvents
    if (typeof baseSnapshot !== 'function') return undefined
    const wrapper = function snapshotEventsProviderScoped(...args) {
      const scoped = PROVIDER_SCOPE.getStore()
      if (scoped !== undefined && scoped.session === session) return scoped.view
      return baseSnapshot.apply(this, args)
    }
    Object.defineProperty(wrapper, SNAPSHOT_SCOPED, { value: true, enumerable: false })
    try {
      Object.defineProperty(session, 'snapshotEvents', {
        value: wrapper,
        configurable: true,
        writable: true,
        enumerable: previous?.enumerable === true,
      })
    } catch {
      return undefined
    }
    entry = { wrapper, previous, active: 0, owners: new Set() }
    SNAPSHOT_SCOPES.set(session, entry)
    snapshotScopeCount += 1
  }
  entry.active += 1
  if (owners instanceof Set) {
    owners.add(session)
    entry.owners.add(owners)
  }
  return entry
}

/**
 * 最后一个持有者释放时：从所有 generation 的 owner Set 删除 session、恢复原描述符、
 * 清注册表（不把 Session 永久 pin 在 `ownedSnapshotSessions` 里）。
 * @param {object} session - 会话。
 * @param {object} entry - 注册表条目。
 * @returns {void}
 */
function disposeSnapshotScope(session, entry) {
  SNAPSHOT_SCOPES.delete(session)
  snapshotScopeCount = Math.max(0, snapshotScopeCount - 1)
  for (const owners of entry.owners) owners.delete(session)
  entry.owners.clear()
  try {
    if (session.snapshotEvents !== entry.wrapper) return
    if (entry.previous !== undefined) Object.defineProperty(session, 'snapshotEvents', entry.previous)
    else delete session.snapshotEvents
  } catch { /* 恢复失败不影响其它会话 */ }
}

/**
 * 释放一次引用；最后一个持有者释放时按 owner guard 恢复原描述符并移除强引用。
 * @param {object} session - 会话。
 * @returns {void}
 */
function releaseProviderSnapshot(session) {
  const entry = SNAPSHOT_SCOPES.get(session)
  if (entry === undefined) return
  entry.active -= 1
  if (entry.active > 0) return
  disposeSnapshotScope(session, entry)
}

/** 调试/探针：存活稳定 wrapper 数。 */
export function titleFastSnapshotScopeCount() { return snapshotScopeCount }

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
    throw new TypeError('title source is not an object') //#FSP:01858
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
      throw new TypeError(`unknown title source kind: ${String(source.kind)}`) //#FSP:019DA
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


  let seq
  // ## 两条 O(1) 通道（都不扫描 `typeIds`）
  //
  // ① `store.lastSeqByType`：**我们维护**的 per-type 末索引（`ShellSidecar` 在
  //    `fromEvents`/`rebuildColumns` 的建列循环里顺手更新，`Map<typeName, seq>`，
  //    长度 = 出现过的类型数）。查询就是一次 `Map.get`。
  // ② `store.lastSeqOfType`：宿主旧接口（`CompactLog` 的稀疏索引）。
  // 两者都没有才 MISS（由宿主 `snapshotEvents()` 算标题；`TITLE-FAST-MISS` 可见）。
  //
  // 上一版借 `Symbol.for('dsh.sessionFirstpaint.shellTypeDict')` 反向扫类型列，
  // 每次 O(prefix) 且无缓存，已被用户判为纯开销并删除；本索引把成本移到**建列**
  // （本来就有的一次 O(n) 循环）里，查询期零遍历。
  const typeIndex = store.lastSeqByType
  if (typeIndex instanceof Map) {
    seq = typeIndex.get('session/title')
  } else if (typeof store.lastSeqOfType === 'function') {
    if (store.rareIndex === null && typeof store.buildRareIndex === 'function') {
      // 懒建一次（O(n) 两趟 + 5~6 KB 常驻），之后每次 O(1)。
      store.buildRareIndex()
    }
    seq = store.lastSeqOfType('session/title')
  } else {
    return TITLE_FAST_MISS
  }
  // 尾部是构建时的 **tail 覆盖层**（`makeTailOverlay`：类数组、非 Array）：按下标
  // 直接比较 `type`，**不物化**。不要用 `Array.isArray`（对覆盖层恒 false →
  // 会静默跳过整个尾部反向扫描，返回前缀里的旧标题且**不走 TITLE_FAST_MISS**）。
  const tail = record.tailEvents
  const tailArrayLike = tail !== null && typeof tail === 'object'
    && Number.isSafeInteger(tail.length) && tail.length >= 0
  if (tailArrayLike) {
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
  /** @type {Function | undefined} */
  let patchedFast
  /** @type {Function | undefined} */
  let patchedRunProvider
  /** @type {object | undefined} */
  let runProviderDescriptor
  /** @type {object | undefined} */
  let originalDescriptor
  let patchedServiceName
  const counters = { hits: 0, misses: 0, errors: 0, providerFiltered: 0, providerSeqs: 0, providerSkipped: 0, providerErrors: 0 }
  /** 本 generation 触碰过的 session（restore 时按 owner guard 回收空闲 wrapper）。 */
  const ownedSnapshotSessions = new Set()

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
            diag(`TITLE-FAST-HIT hits=${counters.hits} seq=${String(lookup.snapshot?.eventSeq)} total=${String(session?.log?.length)}`) //#FSP:03CFA
          }
          return lookup.snapshot
        }
        counters.misses += 1
        // 同一口径的 miss 证据：只打前 3 次 + 每 200 次，避免刷屏。
        if (counters.misses <= 3 || counters.misses % 200 === 0) {
          diag(`TITLE-FAST-MISS misses=${counters.misses} seq=${String(session?.seq)}`) //#FSP:03E7D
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
    // ---- provider 路径：仅供 title 自己的 for..of/findLast 使用过滤视图 ----
    // 通用 snapshotEvents 仍返回完整 lazy view；这里在 runProvider 调用期间临时
    // 覆盖 session.snapshotEvents，把过滤列表只交给 title provider。
    const rpDescriptor = Object.getOwnPropertyDescriptor(proto, 'runProvider')
    if (rpDescriptor !== undefined && typeof rpDescriptor.value === 'function') {
      const originalRunProvider = rpDescriptor.value[FAST] === true ? rpDescriptor.value[ORIGINAL] : rpDescriptor.value
      runProviderDescriptor = { ...rpDescriptor, value: originalRunProvider }
      const runProviderFast = async function runProvider(session, work, route) {
        let filtered
        try {
          const record = recordOf(session)
          const store = record?.store
          if (record !== undefined && record.switched !== true && typeof store?.typeAt === 'function') {
            const total = session?.log?.length ?? 0
            const storeLen = typeof store.length === 'number' ? store.length : total
            const seqs = []
            for (let seq = 0; seq < total; seq += 1) {
              let type
              if (seq < storeLen) { try { type = store.typeAt(seq) } catch { type = undefined } }
              else { type = session.log[seq]?.type }
              if (type === 'user/message' || type === 'session/title') seqs.push(seq)
            }
            filtered = makeLazyEventsView({
              length: seqs.length,
              label: 'title-provider-filtered',
              backing: 'disk',
              get: (index) => session.log[seqs[index]],
            })
            counters.providerFiltered += 1
            counters.providerSeqs += seqs.length
            counters.providerSkipped += Math.max(0, total - seqs.length)
          }
        } catch { counters.providerErrors += 1 }
        if (filtered === undefined) return await originalRunProvider.call(this, session, work, route)
        // ## 稳定 wrapper + 引用计数（用户 P0）：并发 A/B 共享同一个 session.snapshotEvents，
        // wrapper 内部按 **AsyncLocalStorage** 选各自 view；绝不按调用 defineProperty/恢复，
        // 因此 A 结束不会把 B 的包装写回、也不会多叠一层。
        const entry = acquireProviderSnapshot(session, ownedSnapshotSessions)
        if (entry === undefined) {
          counters.providerErrors += 1
          return await originalRunProvider.call(this, session, work, route)
        }
        let released = false
        const release = () => { if (!released) { released = true; releaseProviderSnapshot(session) } }
        try {
          return await PROVIDER_SCOPE.run({ session, view: filtered }, async () => {
            try { return await originalRunProvider.call(this, session, work, route) } finally { release() }
          })
        } catch (error) {
          release()
          throw error //#FSP:04BEE
        }
      }
      runProviderFast[FAST] = true
      runProviderFast[ORIGINAL] = originalRunProvider
      try { Object.defineProperty(proto, 'runProvider', { ...rpDescriptor, value: runProviderFast }); patchedRunProvider = runProviderFast } catch { /* optional */ }
    }
    patchedProto = proto
    patchedFast = fast
    patchedServiceName = typeof service.name === 'string' ? service.name : 'sessionTitle'
    installed = true
    return true
  }

  /** 还原宿主原型（`stop()` / 热重载）。 */
  function restore() {
    if (restored) return
    restored = true
    // 回收空闲的稳定 snapshot wrapper（active>0 的等最后一次 release 自己恢复；
    // 已被别人覆盖的由 owner guard 跳过）。
    for (const session of ownedSnapshotSessions) {
      const entry = SNAPSHOT_SCOPES.get(session)
      if (entry === undefined || entry.active > 0) continue
      // 空闲 wrapper：按统一 dispose（owner guard + 从所有 owner Set 移除 + 计数-1）。
      disposeSnapshotScope(session, entry)
    }
    ownedSnapshotSessions.clear()
    if (!installed || patchedProto === undefined || originalDescriptor === undefined || patchedFast === undefined) return
    // HMR owner/generation 守卫：只撤销自己的包装；若已换成更新 generation，保留新版。
    const current = Object.getOwnPropertyDescriptor(patchedProto, 'get')
    if (current === undefined || current.value !== patchedFast) return
    try {
      Object.defineProperty(patchedProto, 'get', originalDescriptor)
    } catch {
      /* 还原失败不阻止卸载 */
    }
    if (patchedRunProvider !== undefined && runProviderDescriptor !== undefined) {
      const currentRp = Object.getOwnPropertyDescriptor(patchedProto, 'runProvider')
      if (currentRp !== undefined && currentRp.value === patchedRunProvider) {
        try { Object.defineProperty(patchedProto, 'runProvider', runProviderDescriptor) } catch { /* ignore */ }
      }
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
            diag(`TITLE-FAST on service=${patchedServiceName}（列存会话按稀疏索引直取最后一条 title）`) //#FSP:05652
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
    diag(`TITLE-FAST on service=${patchedServiceName}（列存会话按稀疏索引直取最后一条 title）`) //#FSP:057BD
  }
  return {
    installed,
    restore,
    get hits() { return counters.hits },
    get misses() { return counters.misses },
    get errors() { return counters.errors },
    get providerFiltered() { return counters.providerFiltered },
    get providerSeqs() { return counters.providerSeqs },
    get providerSkipped() { return counters.providerSkipped },
    /** 本 generation 仍强引用的 session 数（应为 0；>0 只可能在 provider 活跃期间）。 */
    get providerOwnedSessions() { return ownedSnapshotSessions.size },
    /** 模块级存活稳定 wrapper 数（探针用）。 */
    get providerSnapshotScopes() { return snapshotScopeCount },
  }
}
