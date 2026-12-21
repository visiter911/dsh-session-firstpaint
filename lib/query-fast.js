/**
 * 消除 sessionQuery 上两处纯浪费（实测合计省 5.6 s + 每次 1.3 s）。
 *
 * ## 一、`readSession` 的两处浪费
 *
 * 原始实现（`dsh-session-query/lib/index.js`）：
 *
 *   async readSession(sessionId) {
 *     const loaded = await this._corpus.load(sessionId)
 *     Session.create(sessionId, loaded.events, loaded.header, ...)   // ← 结果直接丢弃
 *     return {
 *       session: structuredClone(loaded.header),
 *       inheritedEventCount: loaded.inheritedEventCount,
 *       events: loaded.events.map(snapshotSessionEvent)              // ← 每个事件深拷贝
 *     }
 *   }
 *
 * 真实 55.3 MB / 64340 事件会话离线实测：
 *   Session.create（结果没人用）      3087 ms
 *   events.map(snapshotSessionEvent)  2529 ms
 *   直接返回已冻结引用                   0 ms
 *
 * 线上日志同一条会话 `QUERY readSession 8479ms events=48841`，
 * 减去 load 开销正好对上。唯一消费者是 `dsh-session-log-export`，
 * 它只把 events 交给 `formatSessionMarkdown()` 做只读格式化，不修改事件。
 *
 * 事件本身已经深冻结（落盘路径 `freezeStoredEvents` / 追加路径
 * `createAppendEvent` 都做 `deepFreeze`），所以再克隆一遍只是复制不可变数据。
 *
 * ## 二、`readEvent` 每次全量列会话
 *
 * `SessionCorpus.load` 的冷路径里写着：
 *
 *   const listed = (await listPersisted(persistence, signal))
 *     .find(snapshot => snapshot.header.id === sessionId)
 *
 * `listPersisted` 会扫目录并对**每个**会话 `stat` 一次（实测 1327 ms），
 * 只为从里面挑出 1 个。线上连续 5 次 `readEvent` 各花 2～3 秒，正是这个开销。
 *
 * 这里给 `persistence.list()` 加一个很短的 TTL 缓存（默认 2 s）：
 * 连续操作共享同一份列表，稍后自然过期，不改变任何可见语义。
 *
 * 全部是运行时补丁：不改 asar、不改包、不改配置；卸载即还原。
 */

import { watch } from 'node:fs'

import { prototypeWith, isEventFrozen, freezeStoredEvent, resolveDshSession, shortId } from './utils.js'
import { createRangeReader } from './range-reader.js'
import { isLazyEventsView, isMemoryBackedEventsView, makeLazyEventsView } from './seq-view.js'
import { materializeDataShellRange } from './windowed-log.js'
import { surfaceNodeSeqs } from './compact-log.js'
import { isSkeletonEvent } from './slim-events.js'
import { isShellMarked } from './packed-shell.js'

/** fast-load 的 data shell 读面标记（Symbol.for：跨模块稳定，不改 windowed-log）。 */
const DATA_SHELL_READ = Symbol.for('dsh.sessionFirstpaint.dataShellReadView')
/** 该惰性视图来自 data 壳 `snapshotEvents(0,total)`，不是 D1 磁盘边界视图。 */
function isDataShellReadView(value) {
  return value !== null && typeof value === 'object' && value[DATA_SHELL_READ] === true
}
/** 识别 fast-load delegate 的 `dataShell:true`（或视图标记）。 */
function isDataShellLoad(loaded) {
  return loaded !== null && typeof loaded === 'object'
    && (loaded.dataShell === true || isDataShellReadView(loaded.events))
}
/** P1-4：fast-load 已用批量 API 换成真身数组时，query-fast 不再重复物化。 */
function dataShellEventsAlreadyReal(loaded) {
  if (loaded?.dataShellEventsReal === true) return Array.isArray(loaded.events)
  const events = loaded?.events
  if (!Array.isArray(events)) return false
  for (const event of events) {
    if (event === null || typeof event !== 'object') return false
    if (isSkeletonEvent(event) || isShellMarked(event)) return false
  }
  return true
}
import {
  shellEvidenceOf, isStrongShellEvidence,
  payloadSurfaceOf, notePayloadUnjudged,
  PAYLOAD_SURFACE_KNOWN_REAL, PAYLOAD_SURFACE_KNOWN_EMPTY, PAYLOAD_SURFACE_UNKNOWN,
  SHELL_PAYLOAD_KEYS, SHELL_MARKER_FIELD, SHELL_SYNTHETIC_ID, KNOWN_PAYLOAD_TYPES,
} from './shell-shape.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.queries')

/**
 * 导出/读取路径「壳正文回盘」的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * `[<SHIFT>]` 段表示本质是**下标/区间位移**（seq ↔ 磁盘区间错位、越界收窄）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const QUERY_CODE = Object.freeze({
  /** 强证据事件在磁盘上取不到真身（或取到的仍是壳）。 */
  BODY_MISSING: 'SFP-QUERY-BODY-MISSING',
  /** 区间读回来的事件 seq 落在请求区间之外（帧索引位移）。 */
  BODY_SEQ: 'SFP-QUERY-BODY-SEQ',
  /** 区间读本身失败（磁盘损坏 / 根目录错 / 文件此刻消失）。 */
  BODY_READ: 'SFP-QUERY-BODY-READ',
  /** 宿主 `snapshotSessionEvent` 不可用 → 无法回填，而批内含强壳证据（环境问题，但拒绝交空正文）。 */
  BODY_UNREPAIRABLE: 'SFP-QUERY-BODY-UNREPAIRABLE',
  /** 需要回填的壳事件超过规模上限（拒绝闷头读整段前缀）。 */
  BODY_TOO_LARGE: 'SFP-QUERY-BODY-TOO-LARGE',
  /** 内存侧有真载荷、盘上没有：回填不到又不许静默保留 ⇒ 显式失败。 */
  BODY_WEAK_LOST: 'SFP-QUERY-BODY-WEAK-LOST',
  /** data shell 批量真身需要 live session，但 sessions 服务/session 取不到（环境不可用）。 */
  DATA_SHELL_NO_SESSIONS: 'SFP-QUERY-DATA-SHELL-NO-SESSIONS',
})

/**
 * 回填的**块大小（条数）**：逐块读、逐块 adopt、逐块释放，内存与单次延迟有界。
 *
 * 依据：整段前缀回盘实测 6,975 / 7,691 / 8,200 ms（`range-reader` 建帧索引 + 全前缀解压），
 * 分块后每块的堆占用与单次读延迟都只与块大小相关，与整个前缀无关。
 */
const REPAIR_CHUNK_EVENTS = 2000

/**
 * **装配分帧**的每帧条数：比 `REPAIR_CHUNK_EVENTS` 小得多。
 *
 * 原因（实测）：最终装配这一格要做 `adoptEvent`（未冻结事件走宿主 `snapshotSessionEvent`
 * 的 `structuredClone` + 深校验 + 深冻）。28208 条实测约 190ms，其中 JSON 克隆约 182ms、
 * 深冻约 63ms —— **单条耗时是区间读的几十倍**，所以 2000 条/帧仍会长到几十毫秒。
 * 取 256 让单帧稳定落在个位数毫秒，事件循环在装配期间也能持续让出。
 */
const REPAIR_ASSEMBLY_FRAME_EVENTS = 256

/**
 * 在 repair 的**分块边界**让出一轮事件循环（不改变任何读顺序/读面）。
 *
 * 根因（2026-12-21 事故）：`repairShellBodies` 原为**全同步**函数，28208 条事件 / 10 个 RANGE
 * 一口气跑完，事件循环被占住 5.6s；同一时刻的会话写因结果投递被推迟而被写链看门狗误判超时。
 *
 * 现在每读完一块（`REPAIR_CHUNK_EVENTS` 条）就让出一轮：单次同步长度从「整份 repair」降到
 * 「一块」，阻塞量有界且远小于现有 5s 看门狗阈值。
 *
 * **不影响契约**：`readSession` 本来就是 `async`（返回 `Promise<SessionLogSnapshot>`），
 * 让出只是在它内部多几个 await；读顺序、读面、区间规划、最终装配全部不变。
 * `setImmediate` 缺失时退化为 `setTimeout(0)`。
 *
 * @returns {Promise<void>} 让出一轮后 resolve。
 */
function yieldToEventLoop() {
  if (typeof setImmediate === 'function') {
    return new Promise((resolve) => { setImmediate(resolve) })
  }
  return new Promise((resolve) => { setTimeout(resolve, 0) })
}

/**
 * 回填**总条数上限**的默认值（可由 `DSH_FIRSTPAINT_REPAIR_MAX_EVENTS` 覆盖，供测试/排障）。
 *
 * 判据：只有「读盘原文也不可用 + 需要回填的壳事件超过这个数」才**显式失败**
 * （`SFP-QUERY-BODY-TOO-LARGE`）—— 那时确实是资源不可承受。
 * 早先这里是 2000 且**不分块**，等于把「大会话导出」直接判死（把体积问题变成抛错）。
 */
const MAX_REPAIR_EVENTS_DEFAULT = 100000

/**
 * 取回填总条数上限（**惰性读取**：宿主可能在插件加载后才设置 env）。
 *
 * @returns {number} 上限（正整数）。
 */
function maxRepairEvents() {
  const raw = Number(process.env.DSH_FIRSTPAINT_REPAIR_MAX_EVENTS)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : MAX_REPAIR_EVENTS_DEFAULT
}

/**
 * 回填区间的**合并间隙**：相邻候选 seq 相差超过它就必须断段（不再并成一个大区间）。
 *
 * ## 为什么从 512 降到 192（真机实测 `[4343,31401) events=27,058 cost=2,230ms`）
 *
 * 旧实现用 `seqRunsOf(seqs)` 默认 `gap=512`：稀疏的壳候选会被 512 的间隙一路并起来，
 * 一个区间就横跨几万条 —— 读盘要把这些**候选之间的空隙**全部解压一遍，纯粹白烧。
 * 192 仍能吃掉「同一轮里几十条连续事件」的正常形态，但不会再把整段历史缝成
 * 一条 2.2 秒的巨区间。
 */
const REPAIR_RANGE_MAX_GAP = 192

/**
 * 单个回填区间的**最多事件条数**（seq 稠密 ⇒ 条数 = `hi - lo + 1`）：超出就强制切段。
 *
 * 间隙收窄只能治「稀疏并段」，治不了「整段真的稠密」（例如 2 万条骨架落在连续
 * seq 上）：那种情况下必须按条数切段，才能把**单次读的延迟与峰值内存**压成常数。
 * 4096 = 一次读的实测成本仍在几十 ms 量级（远小于 2,230ms 的巨区间）。
 */
const REPAIR_RANGE_MAX_EVENTS = 4096

/**
 * 把一组候选 seq 规划成**若干个小区间**（`[lo, hi]` 闭区间，升序）。
 *
 * 两条约束同时生效（任一超限就断段）：
 *
 * 1. `seq - lastHi <= maxGap`：相邻候选之间不留大空隙（不白读候选之间的事件）；
 * 2. `seq - lastLo + 1 <= maxEvents`：单区间条数有界（单次读延迟/内存有界）。
 *
 * 导出只为**可测**（验收要拿真实会话的候选 seq 对比「改前/改后」的区间数与总解压条数）。
 *
 * @param {Iterable<number>} seqs - 候选 seq 列表（重复/乱序都会被规整）。
 * @param {number} [maxGap] - 合并间隙，默认 {@link REPAIR_RANGE_MAX_GAP}。
 * @param {number} [maxEvents] - 单区间最多条数，默认 {@link REPAIR_RANGE_MAX_EVENTS}。
 * @returns {[number, number][]} 升序的闭区间列表；空输入返回 `[]`。
 */
export function planRepairRanges(seqs, maxGap = REPAIR_RANGE_MAX_GAP, maxEvents = REPAIR_RANGE_MAX_EVENTS) {
  const gap = Number.isInteger(maxGap) && maxGap > 0 ? maxGap : REPAIR_RANGE_MAX_GAP
  const cap = Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : REPAIR_RANGE_MAX_EVENTS
  const sorted = []
  for (const seq of seqs ?? []) {
    if (typeof seq === 'number' && Number.isFinite(seq)) sorted.push(seq)
  }
  sorted.sort((a, b) => a - b)
  const ranges = []
  for (const seq of sorted) {
    const last = ranges[ranges.length - 1]
    // `seq - last[0] + 1 <= cap` 保证**区间起点到当前**的条数不超上限。
    if (last !== undefined && seq - last[1] <= gap && seq - last[0] + 1 <= cap) {
      last[1] = seq
      continue
    }
    ranges.push([seq, seq])
  }
  return ranges
}

/**
 * readSurface 稀疏化的计数（readSurface 补丁没有独立 stats 对象；模块级导出给 probe/汇总行）。
 *
 * - `sparseCalls`：走「壳信封 fold + 逐 surface 单点读」的调用次数；
 * - `sparseRangeCalls` / `sparseSeqs`：实际单点物化调用次数 / 物化的 surface 条数（应相等）；
 * - `foldHost` / `foldFallback`：fold 用宿主 `foldSurface` / 回落项目 `surfaceNodeSeqs` 的次数；
 * - `sparseFailures`：稀疏化失败（fold 不可用/物化失败/壳/宿主拒绝）→ **fail-closed** 的次数。
 *
 * 没有「全前缀回退/重试」计数：按用户红线，失败必须显式失败，不得调用全量路径。
 */
const SURFACE_SPARSE_STATS = {
  sparseCalls: 0,
  sparseRangeCalls: 0,
  sparseSeqs: 0,
  foldHost: 0,
  foldFallback: 0,
  sparseFailures: 0,
}

/** @returns {{sparseCalls:number, sparseRangeCalls:number, sparseSeqs:number, foldHost:number, foldFallback:number, sparseFailures:number}} 计数快照。 */
export function readSurfaceSparseStats() {
  return { ...SURFACE_SPARSE_STATS }
}
/**
 * readSession repair memo 的硬预算（用户 P2）：
 * - `maxEntries`：最多 8 个会话（原有上限）；
 * - `maxBytes`：总字节预算（按事件重量估算，不再只按条数）；
 * - `maxCachedEvents`：超过该条数的会话**不缓存完整 repaired.events**（只留 handledSeqs），
 *   避免 8000 条会话每份 ~5MB 常驻；
 * - `eventBytes`：单事件重量估算（观测 2000 条≈1.4MB → ~700B/事件，取 768 保守）。
 */
const REPAIR_MEMO_LIMITS = Object.freeze({ maxEntries: 8, maxBytes: 4 * 1024 * 1024, maxCachedEvents: 4096, eventBytes: 768 })
/** 最近一次安装的 memo（只读快照出口用）。 */
let activeRepairMemo
let repairMemoEvictions = 0
let repairMemoHugeSkips = 0

/**
 * 只读快照：memo 条目数/估算字节/键序（LRU 顺序：最旧在前）/是否有完整 events。
 * @returns {{entries:number, bytes:number, keys:Array<{id:string,length:number,events:number,repaired:boolean,handled:number}>, evictions:number, hugeSkips:number, limits:object}} 快照。
 */
export function readSessionRepairMemoSnapshot() {
  if (activeRepairMemo === undefined) {
    return { entries: 0, bytes: 0, keys: [], evictions: 0, hugeSkips: 0, limits: { ...REPAIR_MEMO_LIMITS } }
  }
  let bytes = 0
  const keys = []
  for (const [id, entry] of activeRepairMemo) {
    const eventCount = Array.isArray(entry?.repaired?.events) ? entry.repaired.events.length : 0
    const weight = eventCount * REPAIR_MEMO_LIMITS.eventBytes + (entry?.handledSeqs?.size ?? 0) * 16
    bytes += weight
    keys.push({ id, length: entry?.length ?? 0, events: eventCount, repaired: eventCount > 0, handled: entry?.handledSeqs?.size ?? 0 })
  }
  return { entries: activeRepairMemo.size, bytes, keys, evictions: repairMemoEvictions, hugeSkips: repairMemoHugeSkips, limits: { ...REPAIR_MEMO_LIMITS } }
}


/** 宿主 `foldSurface`（注入优先：windowed-log 发布到 globalThis；再回落旧包/新包 import）。 */
let hostFoldSurfacePromise
async function resolveHostFoldSurface() {
  if (hostFoldSurfacePromise !== undefined) return hostFoldSurfacePromise
  hostFoldSurfacePromise = (async () => {
    try {
      const table = globalThis[Symbol.for('dsh.sessionFirstpaint.hostSymbols')]
      if (table !== null && typeof table === 'object' && typeof table.foldSurface === 'function') return table.foldSurface
    } catch { /* ignore */ }
    for (const spec of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store']) {
      try {
        const mod = await import(spec)
        if (mod !== null && typeof mod === 'object' && typeof mod.foldSurface === 'function') return mod.foldSurface
      } catch { /* 试下一个 */ }
    }
    return undefined
  })()
  return hostFoldSurfacePromise
}

/** 宿主 `([imageOffloadProjection])` 投影表；拿不到就让 fold 不带投影（image/offload 会抛 → 上层回落）。 */
let messageProjectionsPromise
async function resolveMessageProjections() {
  if (messageProjectionsPromise !== undefined) return messageProjectionsPromise
  messageProjectionsPromise = (async () => {
    try {
      const mod = await import('@deepseek-ai/dsh-session-format-catalog/message-projections')
      if (mod !== null && typeof mod === 'object' && Array.isArray(mod.currentSessionMessageProjections)) return mod.currentSessionMessageProjections
    } catch { /* 回落为不带投影 */ }
    return undefined
  })()
  return messageProjectionsPromise
}

/**
 * B（hang-query，修订版）：**只对每个 current surface seq 做单点物化**。
 *
 * 消费者矩阵结论：`readSurface` 只消费 `analyzeEventLog(...).currentSeqs` 上的事件
 * （宿主 `dsh-session-query/lib/types/tracing.js:21-30`：`currentSeqs.map(seq =>
 * snapshotSessionEvent(events[seq]))`），其余事件一个字节都不会读。所以：
 *
 * 1. **先用壳信封折面**：宿主 `foldSurface`（注入优先）或项目内同语义的
 *    `surfaceNodeSeqs`（compact-log）拿到 current surface seqs；折面只读
 *    `type/seq/surfaceOp/sourceEventSeqs` 这些信封标量，壳事件正文为空不影响；
 * 2. **逐 seq 单点物化**（一次只读一个 seq：`materializeRange(seq, seq+1)`）。
 *    **不做 gap 合并/小段读**（用户读路径红线：只读被请求的 seq，不为性能夹带相邻事件）；
 * 3. 任一步失败（fold 不可用、物化失败/短读/seq 不符/仍是壳）→ 返回 `ok:false`。
 *    调用方必须**显式失败**（fail-closed）：本模块不提供全前缀回退/重试。
 *
 * ## 内存
 * 折面只走惰性视图的下标读（壳对象用完即弃）；`realBySeq` 只含 surface 条数（常态 ≤1,626），
 * 不建任何「前缀长度」级的数组。
 *
 * @param {object} eventsView - data shell 事件视图（壳信封；支持 `length` + 下标读）。
 * @param {number} total - 事件总数。
 * @param {(from: number, to: number) => {ok: boolean, events: object[], reason?: string}} materializeRange
 *   区间物化函数（`to` 为**开区间**，与 `materializeDataShellRange({from,to})` 同语义）。
 *   本函数只会以 `(seq, seq+1)` 调用它。
 * @param {object} [options] - 测试注入：`foldSurface` / `projections`。
 * @returns {{ok: boolean, reason?: string, realBySeq: Map<number, object>, surfaceSeqs: number[], ranges: Array<[number, number]>, calls: number, path: string}}
 *   `ok:true` 时 `realBySeq` 覆盖**全部** surface seqs 且 `ranges` 每项长度恒为 1；`ok:false` 时调用方必须 fail-closed。
 */
export async function surfaceSparseReads(eventsView, total, materializeRange, options = {}) {
  const fail = (reason, extra = {}) => ({
    ok: false, reason, realBySeq: new Map(), surfaceSeqs: [], ranges: [], calls: 0, path: 'none', ...extra,
  })
  if (!Number.isInteger(total) || total <= 0 || materializeRange === undefined || materializeRange === null
    || typeof materializeRange !== 'function') return fail('bad-input')
  if (eventsView === null || typeof eventsView !== 'object' || typeof eventsView.length !== 'number') return fail('bad-events-view')
  const foldSurface = options.foldSurface !== undefined ? options.foldSurface : await resolveHostFoldSurface()
  let nodes
  let path = 'none'
  if (typeof foldSurface === 'function') {
    try {
      const projections = options.projections !== undefined ? options.projections : await resolveMessageProjections()
      const folded = projections === undefined ? foldSurface(eventsView) : foldSurface(eventsView, projections)
      if (folded !== null && typeof folded === 'object' && Array.isArray(folded.nodes)) { nodes = folded.nodes; path = 'fold-surface' }
    } catch { nodes = undefined }
  }
  if (!Array.isArray(nodes)) {
    try {
      nodes = [...surfaceNodeSeqs(eventsView)]
      path = 'project-fold'
    } catch { return fail('fold-unavailable') }
  }
  const seen = new Set()
  const surfaceSeqs = []
  for (const node of nodes) {
    if (typeof node !== 'number' || !Number.isInteger(node) || node < 0 || node >= total) continue
    if (seen.has(node)) continue
    seen.add(node)
    surfaceSeqs.push(node)
  }
  surfaceSeqs.sort((left, right) => left - right)
  if (surfaceSeqs.length === 0) return { ok: true, realBySeq: new Map(), surfaceSeqs, ranges: [], calls: 0, path }
  // ## 逐个 seq 单点物化（不合并 gap、不做小段读）
  const ranges = []
  const realBySeq = new Map()
  let calls = 0
  for (const seq of surfaceSeqs) {
    ranges.push([seq, seq])
    calls += 1
    let part
    try { part = materializeRange(seq, seq + 1) } catch { return fail('materialize-throw:' + seq, { calls, path }) }
    if (part === null || typeof part !== 'object' || part.ok !== true || !Array.isArray(part.events)) {
      return fail('materialize-fail:' + String(part?.reason ?? 'bad-result'), { calls, path })
    }
    if (part.events.length !== 1) return fail('materialize-short:' + seq, { calls, path })
    const event = part.events[0]
    if (event === null || typeof event !== 'object') return fail('materialize-nonobject:' + seq, { calls, path })
    if (event.seq !== seq) return fail('materialize-seq-mismatch:' + seq, { calls, path })
    if (isSkeletonEvent(event) || isShellMarked(event)) return fail('materialize-shell:' + seq, { calls, path })
    realBySeq.set(seq, event)
  }
  return { ok: true, realBySeq, surfaceSeqs, ranges, calls, path }
}

/**
 * 深走 payload 之前用的 **O(1) 预筛**：这条事件**是否可能**产生壳证据。
 *
 * ## 为什么必须是否定安全的超集
 *
 * 判 `false` 的事件会被直接跳过、不再调 `shellEvidenceOf`。漏判 = 强壳被当成真身
 * 放行 = 导出空正文且无报错。所以这里只列 `shellEvidenceOf` **能产生证据的所有
 * 前提**，逐一用便宜判据覆盖（来源：`lib/shell-shape.js` 的 `shellEvidenceOf`）：
 *
 * | 证据 | 前提 | 这里的便宜判据 |
 * |---|---|---|
 * | `time-zero` | `event.time === 0` | `event.time === 0` |
 * | `shell-marker` | `data.__sfpShell === true` | 同键判断 |
 * | `synthetic-id` | `data.id` / `data.message.id` 匹配 `skeleton-<n>` | 取两个 id 跑一次正则 |
 * | `message-shape-*` / 类型限定载荷 | `type ∈ MESSAGE_TYPES ∪ TYPE_SCOPED 键 ∪ SCOPED_EMPTIED 键` | `KNOWN_PAYLOAD_TYPES.has(type)`（该集合正是这三张表派生，见 shell-shape.js:604） |
 * | 通用载荷（`content[*].text` / `message.content[*].text` / `stream[*].chunk.text` / `header.tools[*].description` / 顶层 `text/output/summary/rawOutput`） | `data` 上有这些键 | `Object.hasOwn` 逐个查 |
 *
 * 反过来：`data` 不是 record、type 不在已知集合、也没有任何通用载荷键 ⇒
 * `shellEvidenceOf` 必然返回 `[]`（它所有分支都依赖上述前提），跳过是安全的。
 *
 * @param {unknown} event - 任意事件。
 * @returns {boolean} 是否值得深走（`true` = 需要 `shellEvidenceOf`）。
 */
export function mayHaveShellEvidence(event) {
  if (event === null || typeof event !== 'object') return false
  if (event.time === 0) return true
  const type = event.type
  if (typeof type !== 'string') return false
  // 消息类 + 所有「类型限定载荷表」里的类型都在这个集合里（含 tool/call、tool/ptc-dispatch）。
  if (KNOWN_PAYLOAD_TYPES.has(type)) return true
  const data = event.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  if (data[SHELL_MARKER_FIELD] === true) return true
  const message = data.message
  const id = typeof data.id === 'string'
    ? data.id
    : (message !== null && typeof message === 'object' && typeof message.id === 'string' ? message.id : undefined)
  if (typeof id === 'string' && SHELL_SYNTHETIC_ID.test(id)) return true
  for (const key of GENERIC_PAYLOAD_HINT_KEYS) {
    if (Object.hasOwn(data, key)) return true
  }
  return false
}

/**
 * 通用载荷键（任何事件类型都可能出现，见 shell-shape.js 的 `KNOWN_PAYLOAD_PATHS`
 * 与顶层 `SHELL_PAYLOAD_KEYS`）。命中任意一个就必须深走。
 */
const GENERIC_PAYLOAD_HINT_KEYS = Object.freeze([
  ...SHELL_PAYLOAD_KEYS,
  'content',
  'message',
  'stream',
  'header',
])

/**
 * 导出/读取路径拿不到真身时的**显式失败**。
 *
 * 判据：这里抛错是「会产出坏数据」（导出把空正文当正文交出去），不是记账问题，
 * 所以必须硬失败；文案带唯一原因码与位置，便于线上直接定位。
 */
class ExportBodyError extends Error {
  /**
   * @param {string} reason - {@link QUERY_CODE} 里的原因码。
   * @param {{ id?: string, seqs?: number[], count?: number, from?: number, to?: number, note?: string, cause?: unknown }} [detail] - 上下文。
   */
  constructor(reason, detail = {}) {
    const parts = [reason]
    if (detail.id !== undefined) parts.push(`id=${detail.id}`)
    if (detail.count !== undefined) parts.push(`count=${detail.count}`)
    if (Array.isArray(detail.seqs) && detail.seqs.length > 0) parts.push(`seqs=${detail.seqs.join(',')}`)
    if (detail.from !== undefined) parts.push(`from=${detail.from} to=${detail.to}`)
    if (detail.note !== undefined && detail.note !== '') parts.push(`detail=${detail.note}`)
    parts.push('at=lib/query-fast.js:readSession')
    // 三种原因的共同后果：宁可失败，也不把空正文当正文交给导出。
    parts.push('（拒绝把空正文交给导出）')
    super(parts.join(' '))
    this.name = 'ExportBodyError'
    this.code = reason
    this.id = detail.id
    this.seqs = detail.seqs
    if (detail.cause !== undefined) this.cause = detail.cause
  }
}


/** 单次 persistence.list 超过这个耗时才记录。 */
const LIST_SLOW_MS = 300

/**
 * 推模型缓存的「最大年龄」兜底。
 *
 * `fs.watch` 只看得到文件系统，看不见宿主 `tracker.pendingEntries()` 里那些
 * **尚未落盘**的会话。正常情况下 pending 会话在首次 append 时就会发布并 fsync，
 * 几秒内出现在文件系统里、触发 watch 事件；这个上限只是「万一没写上」时的铺垫。
 *
 * ## 为什么是 180 秒，不是 60 秒
 *
 * 60 秒是拍脑袋定的，实测立刻暴露问题：把上限设成 60 秒后，
 * 两次 `persistence.list` 的间隔是 **91 秒**——每次调用都先被上限判为过期，
 * 于是永远重算、`cacheHits` 恒为 0。
 *
 * 实测调用间隔分布（102 次样本）：
 *
 *   900 秒（15 分钟）  绝大多数——常规刷新节奏
 *   346~809 秒        有活动时提前
 *   91 秒             正在操作时
 *
 * 脏标记收窄到「只认成员变化」之后，间隔已经不是瓶颈了。这个上限只需要
 * 覆盖「pending 会话迟迟没落盘」这一种情况：pending 在首次 append 就会发布
 * 并 fsync，正常几秒内落盘并触发 rename 事件。
 *
 * 取 15 分钟与常规刷新节奏一致：既不额外打断命中，又保证即使
 * `fs.watch` 完全漏掉事件，列表最多滞后 15 分钟。
 */
const LIST_FINGERPRINT_MAX_AGE_MS = 900_000

/**
 * 全进程共享的列表耗时累计，用来在 `listSessions` 内做减法：
 * 「总耗时 − 列表耗时 = 克隆 + 排序」的耗时。
 */
const listStats = { calls: 0, costMs: 0 }

/**
 * 「这次 `_corpus.load` 付了整份解码」的保守判据（毫秒）。
 *
 * 冷 load = `open('read')`（memo 命中时也至少是 `fs.stat` + header 校验）+ `interruptedTurnClosers`；
 * 热 load = `snapshotEvents()`（共享冻结数组）或 `snapshotLive`。两者在 11 MB 会话上相差三个数量级，
 * 60 ms 的阈值只会把「本来就不冷的会话」误记为 warm，不会把冷 load 漏记成 warm。
 */
const COLD_LOAD_MS = 60

/**
 * 给会话根目录装一个「脏标记」监听器（推模型）。
 *
 * ## 为什么改推模型
 *
 * 上一版是 15 秒 TTL。实测调用方每 **15 分钟**才列一次表（20:10 / 20:25 / 20:40 …），
 * TTL 永远撞不上，`cacheHits` 恒为 0；而宿主 `persistence.list()` 稳定耗时
 * **1.27~1.38 秒**（1,899 个会话，每个都要解压 zstd 帧并校验 header）。
 *
 * 也考虑过「拉模型」：每次进 `list()` 先花 ~200 ms 算内容指纹、一致就复用。
 * 但推模型更省——命中时**完全不碰文件系统**，只在真有变化时才重算。
 *
 * 实测 `fs.watch(root, { recursive: true })`：建立 0.6 ms、1 个句柄、
 * 20 秒内正常收到会话文件的 change 事件。
 *
 * ## 只把「成员集合变化」当作脏（第一性原理）
 *
 * 最初的实现是「任何事件都置脏」。实测 90 秒内收到 **114 个事件**，全部是
 * 正在写的 3 个会话的文件 append（1.3 次/秒）——于是脏标记永远是脏的，
 * `cacheHits` 恒为 0，缓存完全失效。
 *
 * 回到根本：`persistence.list()` 的**成员集合只由目录结构决定**。会话文件被
 * append 确实会改变快照里的 `revision` 与 `sizeBytes`，但这两个字段的消费方
 * （`dsh-api-session-controller` 的 `summarizeCold`）只解构 `header` 与
 * `formatStatus`，从不读取它们：
 *
 *     summarizeCold({ header, formatStatus }) { ... header.id / listFields(header) }
 *
 * 也就是说，内容写入对列表结果**没有任何影响**，让它失效纯属浪费。
 *
 * 所以判据收窄为：只有下面两类路径变化才置脏
 *   - 会话目录本身的出现 / 删除（`dirname` 深度 == 会话目录）
 *   - 日志文件的 create / rename / delete（新会话落盘、格式迁移、删除）
 * 文件 append 触发的 `change` 不算。
 *
 * 代价与兜底：`fs.watch` 的 `rename` 语义在 Windows 上不完全可靠（目录删除
 * 有时只报在父目录上），所以保留时间上限兜底，并且监听器出错时永久置脏。
 *
 * @param {string} root - 持久化根目录。
 * @param {(error: unknown) => void} onError - 监听器自身出错时的回调。
 * @returns {{ generation: Function, isDirty: Function, markClean: Function, close: Function, available: boolean }}
 */
function installDirtyWatcher(root, onError) {
  /**
   * 世代计数器：每收到一个**影响成员集合**的事件就 +1。
   *
   * 不能用布尔标记。「计算前取世代 / 算完再比对」才能不漏事件：
   * 若用 `dirty = true` 再在算完后 `dirty = false`，计算**过程中**到达的事件
   * 会被抹掉，于是返回一份已经过期的列表。
   */
  let generation = 0
  let cleanGeneration = 0
  let closed = false
  let watcher

  try {
    watcher = watch(root, { recursive: true }, (eventType, filename) => {
      const name = String(filename ?? '')
      if (name.length === 0) {
        // 拿不到路径时无法判断，保守置脏。
        generation += 1
        return
      }
      const parts = name.split(/[\\/]+/).filter((part) => part.length > 0)
      // 实测（Windows）事件形态：
      //
      //   会话文件 append
      //     change  depth=2  `项目\会话目录`        ← 目录 mtime 变化
      //     change  depth=3  `项目\会话目录\日志`
      //   新建会话目录
      //     change  depth=1  `项目`
      //     rename  depth=2  `项目\新会话目录`      ← 成员变化
      //     rename  depth=3  `项目\新会话目录\日志`
      //
      // 所以判据是：**rename 一律算成员变化**；深度 ≤1 的 change 也算
      // （项目目录条目增删）。深度 2 的 change 只是会话目录被写入，内容变化，
      // 不改变列表成员——这正是之前 90 秒 114 个事件把缓存打穿的原因。
      if (eventType === 'rename' || parts.length <= 1) {
        generation += 1
      }
    })
    watcher.on('error', (error) => {
      // 监听器失效后必须永远置脏：置 closed=true 防止后续 markClean 误推平世代。
      closed = true
      generation += 1
      cleanGeneration = -1
      try {
        watcher.close()
      } catch {
        // 关闭失败不影响降级。
      }
      onError(error)
    })
  } catch (error) {
    onError(error)
    return {
      generation: () => -1,
      isDirty: () => true,
      markClean: () => {},
      close: () => {},
      available: false,
    }
  }
  return {
    /** 取当前世代；调用 `list()` 前取一次，算完把它交回 `markClean`。 */
    generation: () => (closed ? -1 : generation),
    isDirty: () => closed || generation !== cleanGeneration,
    /** 把「已同步到的世代」推进到 `seen`；期间到达的新事件不会被抹掉。 */
    markClean: (seen) => {
      if (typeof seen !== 'number' || seen <= cleanGeneration) return
      cleanGeneration = seen
    },
    close: () => {
      closed = true
      try {
        watcher.close()
      } catch {
        // 关闭失败不影响卸载。
      }
    },
    available: true,
  }
}

/**
 * 列表缓存的**内容新鲜度**校验（R4：不能只看成员集合）。
 *
 * 每条快照的身份 = `(id, revision, location.path)`。命中前用宿主的
 * `stat(id)` 重新取一次 revision（它对现存会话只读 header 帧 + 一次 `fs.stat`，
 * 不解压事件区，成本与旧 `list()` 里那一步相同），逐条比较：
 *
 *   - revision 变了 ⇒ 内容写入过 ⇒ **作废**整份缓存（重新 list）；
 *   - 快照消失 / 变历史代 / location 缺失 ⇒ 同样作废；
 *   - 快照没有 location（宿主 `tracker.pendingEntries()` 里**尚未落盘**的会话）
 *     ⇒ 没有文件可 stat，无法证明它没变 ⇒ 作废（重新 list 才能拿到 pending 的最新
 *     revision）。这类条目只在「刚创建、还没 flush」的窗口里出现，频率极低。
 *
 * 单个 id 的 stat 抛错也按「无法证明」处理（作废），绝不把不确定当成「没变」。
 *
 * @param {object} persistence - `ctx.sessionPersistence`。
 * @param {readonly object[]} snapshots - 缓存中的快照数组。
 * @param {{signal?: AbortSignal}} [options] - 取消信号（与 `list` 同一个 signal）。
 * @returns {Promise<{fresh: boolean, checked: number, stale: string}>} 判定结果与原因码。
 */
async function revisionsStillMatch(persistence, snapshots, options) {
  const signal = options?.signal
  let checked = 0
  for (const snapshot of snapshots) {
    signal?.throwIfAborted()
    const id = snapshot?.header?.id
    if (typeof id !== 'string' || id === '') return { fresh: false, checked, stale: 'missing-id' }
    // 没有 location ⇒ 未落盘的 pending 条目：无文件可 stat，不许猜「没变」。
    if (snapshot?.location === undefined || snapshot.location === null) {
      return { fresh: false, checked, stale: `pending:${id}` }
    }
    let current
    try {
      current = await persistence.stat(id, signal === undefined ? undefined : { signal })
    } catch (error) {
      signal?.throwIfAborted()
      return { fresh: false, checked, stale: `stat-threw:${id}` }
    }
    checked += 1
    if (current === undefined) return { fresh: false, checked, stale: `stat-absent:${id}` }
    if (current.revision !== snapshot.revision) return { fresh: false, checked, stale: `revision:${id}` }
    if (current.formatStatus === 'migration-required' || snapshot.formatStatus === 'migration-required') {
      return { fresh: false, checked, stale: `migration:${id}` }
    }
    if (current.location?.path !== snapshot.location.path) return { fresh: false, checked, stale: `path:${id}` }
  }
  return { fresh: true, checked, stale: '' }
}

/** 三态里「判得出」的两档（`unknown` 与 `contract-broken` 都算判不出）。 */
function isJudgedSurface(surface) {
  return surface === PAYLOAD_SURFACE_KNOWN_REAL || surface === PAYLOAD_SURFACE_KNOWN_EMPTY
}

/**
 * 记一次「载荷面判不了」（三态 `unknown`/`contract-broken`）的读侧计数。
 *
 * 用 `lib/shell-shape.js` 的 `notePayloadUnjudged('read', event)`（site='read'），
 * 计数只在**首次**打一行诊断（其余进 `payloadUnjudgedTable()` 汇总），
 * 所以热路径上除了一次自增之外没有额外开销。
 *
 * @param {'read' | 'write'} site - 调用点。
 * @param {object | undefined} event - 判不了的事件。
 * @returns {void}
 */
function notePayloadUnjudgedDiag(site, event, diagFn) {
  const counted = notePayloadUnjudged(site, event)
  if (counted.first !== true) return
  if (typeof diagFn !== 'function') return
  diagFn(
    `SFP-PAYLOAD-UNJUDGED site=${site} type=${counted.type} seq=${String(counted.seq)}`
    + ` count=${counted.siteTotal} at=lib/query-fast.js（判不了载荷面：不当空载荷放行）`,
  )
}

/**
 * 捕获调用栈，认出「是谁在调这个方法」。
 *
 * 这些查询方法被多个包调用，只看总耗时分不清是谁在触发。
 * 取栈里第一个不属于本插件、也不属于 session-query 自身业务的方法名。
 * @param {string[]} skip - 需要跳过的包名片段。
 * @returns {string} 调用者描述；**永不为 `unknown`**：拿不到栈 `#nostack`，栈里没有宿主帧 `#no-host-frame`。
 *   这两个值都能被 grep 到，且含义互斥（issue #12 的 `by=unknown` 正因为二者混在一起）。
 */
function callerOf(skip) {
  const start = new Error().stack
  // `#nostack` 而不是 `unknown`：拿不到栈（手机/受限运行时）与「栈里全是自过滤帧」
  // 是两种不同的事实，日志里必须能分开（issue #12：`by=unknown` 曾被当成"查不到"）
  if (typeof start !== 'string') return '#nostack'
  const lines = start.split('\n').slice(1)
  for (const line of lines) {
    if (!line.includes(' at ')) continue
    // 形如 `at methodName (file:///.../dsh-xxx/lib/index.js:123:45)`
    const match = /\s+at\s+(?:async\s+)?([^\s(]+)\s*(?:\((.+)\))?/.exec(line)
    if (match === null) continue
    let name = match[1] ?? ''
    let file = match[2] ?? ''
    // 无括号形式是 `at file:///path:line:col`，名字位置放的就是路径。
    if (file === '' && /[\\/]|\.m?js/.test(name)) {
      file = name
      name = ''
    }
    const haystack = `${name} ${file}`
    if (/session-firstpaint/.test(haystack)) continue
    if (skip.some(part => haystack.includes(part))) continue
    // 文件路径压缩成最后 3 段，便于一眼认出是谁。
    let short = ''
    if (file !== '') {
      const clean = file.replace(/^file:\/\/\/?/, '').replace(/^.*?node_modules[\\/]/, '')
      short = clean.split(/[\\/]/).filter(Boolean).slice(-3).join('/')
    }
    if (short !== '' && name !== '') return `${name}@${short}`
    return short !== '' ? short : name
  }
  // 栈里没有任何「非本插件」帧（例如被 cordis 代理整个吞掉）：明说栈已探完。
  return '#no-host-frame'
}

/**
 * 毫秒时钟。
 * @returns {number} 当前毫秒。
 */
function nowMs() {
  return performance.now()
}

/**
 * 取宿主的 `snapshotSessionEvent`。
 * @returns {Promise<((event: object) => object) | undefined>} 快照函数。
 */
async function resolveSnapshotEvent() {
  const mod = await resolveDshSession()
  return typeof mod?.snapshotSessionEvent === 'function' ? mod.snapshotSessionEvent : undefined
}

/**
 * 「未注入 reader、自己建单缓存实例」只打一次（`SFP-RANGE-READER-SELF`）。
 *
 * 生产路径不会走到：`index.js` 在 `apply()` 里建**唯一**的共享实例并注入本模块。
 * 这条码的意义是让「谁自建了 reader」可 grep —— 旧实现每个模块各建一份，
 * 每份都持有整份压缩日志字节（真机 75 MB 文件 ≈ 65 MB 驻留）。
 */
let selfReaderReported = false

/**
 * 「既没注入 reader、也没拿到会话根目录」只打一次（`SFP-RANGE-READER-MISSING`）。
 *
 * 此时导出/读取路径的壳正文回盘**不可用**：需要回盘的调用会显式失败
 * （`SFP-QUERY-BODY-UNREPAIRABLE`），绝不把空正文当正文交出去。
 */
let missingReaderReported = false

/**
 * 解析导出路径要用的区间读取器（注入优先，其次宿主根目录自建，最后不可用）。
 *
 * 三档（与 `surface-body.js` / `write-guard.js` 同口径）：
 *   1. 注入了函数 → 直接用（生产路径：与其它三个入口**共享同一个实例**）；
 *   2. 未注入但拿到了会话根目录 → 自建，且 `maxCachedIndexes: 1`
 *      （同一时刻只留一份会话帧索引）+ 一次性码 `SFP-RANGE-READER-SELF`；
 *   3. 两者都没有 → 不可用：一次性码 `SFP-RANGE-READER-MISSING`，返回 `undefined`。
 *
 * @param {unknown} rangeReader - 注入的读取器（可选）。
 * @param {string | undefined} sessionsRoot - 会话根目录（可选）。
 * @param {(line: string) => void} diag - 输出。
 * @returns {((session: object, from: number, to: number) => object[] | undefined) | undefined}
 *   可用的读取器；不可用时 `undefined`。
 */
function resolveRangeReader(rangeReader, sessionsRoot, diag) {
  if (typeof rangeReader === 'function') return rangeReader
  if (typeof sessionsRoot === 'string' && sessionsRoot !== '') {
    if (!selfReaderReported) {
      selfReaderReported = true
      diag( //#FSP:096D0
        'SFP-RANGE-READER-SELF at=lib/query-fast.js:resolveRangeReader'
        + ` root=${sessionsRoot} maxCachedIndexes=1`
        + '（未注入 rangeReader：自建单缓存实例；生产路径不应出现，index.js 会注入共享实例）',
      )
    }
    return createRangeReader({ sessionsRoot, diag, maxCachedIndexes: 1 })
  }
  if (!missingReaderReported) {
    missingReaderReported = true
    diag( //#FSP:0987E
      'SFP-RANGE-READER-MISSING at=lib/query-fast.js:resolveRangeReader'
      + '（既未注入 rangeReader 也没有会话根目录：导出路径的壳正文回盘不可用，需要回盘时显式失败）',
    )
  }
  return undefined
}

/**
 * 安装 sessionQuery 的两处优化。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {object} options.persistence - `ctx.sessionPersistence` 服务实例。
 * @param {(session: object, from: number, to: number) => object[] | undefined} [options.rangeReader]
 *   **注入**的区间读取器（生产路径：与历史页 / 上翻窗 / 写盘防护共享同一个实例）。
 *   未注入但宿主报了 `persistence.root` 时自建**单缓存**实例（打一次 `SFP-RANGE-READER-SELF`）；
 *   两者都没有则壳正文回盘不可用（打一次 `SFP-RANGE-READER-MISSING`，需要回盘时显式失败）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
/** 安装期版本标（日志可判“热启用是否加载到本次修复”）。 */
export const QUERY_FAST_REV = 'readrepair-a9e276e+rollback-fix'

export function installQueryFastPath({ sessionQuery, persistence, diag, rangeReader: injectedRangeReader, snapshotSessionEvent: injectedSnapshotEvent }) {
  const restores = []
  /** 本实例的 repair memo Map（stop 时释放；块作用域外可见）。 */
  let repairMemoForStop
  diag('QUERYFAST-REV rev=' + QUERY_FAST_REV + ' repairMemo=1 appendHandled=1 snapshotInject=' + (typeof injectedSnapshotEvent === 'function' ? '1' : '0')) //#FSP:09E71
  // 公共 sessions 服务（install 时注入；避免只依赖 rc.1 私有 `_ctx`）。
  const installedSessions = sessionQuery?.ctx?.sessions ?? sessionQuery?._ctx?.sessions ?? undefined
  let dataShellNoSessions = 0
  let dataShellNoSessionsLogged = false
  // 独立汇总（不依赖 readSession 原型存在）：60s 一次，非 0 才输出并清零。
  const dataShellNoSessionsTimer = setInterval(() => {
    if (dataShellNoSessions === 0) return
    diag('READSESSION-STAT dataShellNoSessions=' + dataShellNoSessions + '（60s 窗口；data shell 批量真身的 live session 不可用）') //#FSP:0A0E8
    dataShellNoSessions = 0
  }, 60_000)
  if (typeof dataShellNoSessionsTimer.unref === 'function') dataShellNoSessionsTimer.unref()
  restores.push(() => {
    // stop 时兜底出口（不依赖 60s 定时器是否触发）。
    if (dataShellNoSessions > 0) {
      diag('READSESSION-STAT dataShellNoSessions=' + dataShellNoSessions + '（stop 汇总；data shell 批量真身的 live session 不可用）') //#FSP:0A291
      dataShellNoSessions = 0
    }
    clearInterval(dataShellNoSessionsTimer)
  })
  /** data shell 批量真身的前置：解析 live session；不可用 → 专用码（不混泛化 BODY_UNREPAIRABLE）。 */
  function resolveDataShellSession(engine, sessionId, total, label) {
    const svc = installedSessions
      ?? engine?._ctx?.sessions
      ?? engine?._corpus?._ctx?.sessions
      ?? engine?.ctx?.sessions
    if (svc === undefined || svc === null || typeof svc.get !== 'function') {
      dataShellNoSessions += 1
      if (!dataShellNoSessionsLogged) {
        dataShellNoSessionsLogged = true
        diag('SFP-QUERY-DATA-SHELL-NO-SESSIONS label=' + label + ' id=' + shortId(sessionId) + ' at=lib/query-fast.js:resolveDataShellSession（sessions 服务不可用）') //#FSP:0A598
      }
      throw new ExportBodyError(QUERY_CODE.DATA_SHELL_NO_SESSIONS, { //#FSP:0A659
        id: shortId(sessionId), count: total,
        note: 'skip=sessions-unavailable label=' + label,
      })
    }
    const live = svc.get(sessionId)
    if (live === undefined) {
      dataShellNoSessions += 1
      if (!dataShellNoSessionsLogged) {
        dataShellNoSessionsLogged = true
        diag('SFP-QUERY-DATA-SHELL-NO-SESSIONS label=' + label + ' id=' + shortId(sessionId) + ' reason=session-not-live at=lib/query-fast.js:resolveDataShellSession') //#FSP:0A7D6
      }
      throw new ExportBodyError(QUERY_CODE.DATA_SHELL_NO_SESSIONS, { //#FSP:0A891
        id: shortId(sessionId), count: total,
        note: 'skip=session-not-live label=' + label,
      })
    }
    return live
  }

  // ---- R12（issue #12 的回归可观测性）：`stat` 与「完整解码」必须能分开数 ----
  //
  // 这两个计数**由 `readSession` 的装填点写入、由 `QUERYFAST` 汇总行输出**（同一安装期共享，
  // 热重载时旧计数随旧闭包一起丢弃）。口径：
  //   - `statOnlyOpens`：本插件在 `readSession` 里**只为 header/revision** 调用 `persistence.stat`
  //     的次数（零事件解码：宿主 `stat` 只解压文件第一个 zstd 帧）；
  //   - `fullDecodeOpens`：本插件在 `readSession` 里为了拿 events 真的付了**整份解码**的次数。
  //     来源只有两条：语料冷 `load` 的 `open('read')`（走 `fast-load` 或宿主原实现），
  //     以及本文件 `readStoredEventsRaw` 的一次 `open('read') + read(0)`。
  //
  // **偷不走的地方**（如实标注）：`SessionCorpus.load` 本身是宿主/`fast-load` 的代码，本文件不覆盖它；
  // 所以这两个数是「本文件能看见的部分」，冷 load 的完整解码由 `READSESSION` 行的 `load=` 与
  // `fast-load` 的 `FASTLOAD headerOnly=` 共同对账（见 report §证据）。
  const decodeLedger = {
    statOnlyOpens: 0,
    fullDecodeOpens: 0,
    statOnlyMs: 0,
    fullDecodeMs: 0,
    statMissing: 0,
    statThrew: 0,
    warmLoads: 0,
    lastFullRevision: '',
  }

  /**
   * 本插件唯一允许的「零事件解码」观测：只取 header 与 revision。
   *
   * 宿主 `stat(id)` 返回 `{ header, revision, sizeBytes, location, formatStatus }`（
   * `dsh-session-persistence-jsonl/lib/index.js:2570-2600`），路径是
   * `findLog` → `readGenerationHeader`（只解压**第一个** zstd 帧，:3386-3417）→ `fs.stat`，
   * **没有任何事件解码**。凡是只要 header/revision 的判断都必须走这里，不许退化成 `open`。
   * @param {string} sessionId - 会话 id。
   * @param {{signal?: AbortSignal}} [options] - 取消信号。
   * @returns {Promise<object|undefined>} 快照；stat 抛错时原样上抛（调用方决定是否退让）。
   */
  async function statOnlySnapshot(sessionId, options) {
    // 宿主没有 `stat`（极老版本）：**不许**拿 `open('read')` 当替代（那是整份解码），
    // 直接抛给调用方，让它走 `openLedgerEntry` 的 catch（只记 `statThrew`）。
    if (typeof persistence?.stat !== 'function') throw new Error('persistence-stat-missing') //#FSP:0B2C2
    const start = nowMs()
    const snapshot = await persistence.stat(sessionId, options)
    decodeLedger.statOnlyOpens += 1
    decodeLedger.statOnlyMs += nowMs() - start
    return snapshot
  }

  /** 记一次「为了拿 events 付了整份解码」。@param {number} ms - 这次解码耗掉的毫秒。 */
  function recordFullDecode(ms) {
    decodeLedger.fullDecodeOpens += 1
    decodeLedger.fullDecodeMs += ms
  }

  /**
   * `readSession` 的开场：只取 header/revision（零事件解码），并开一份 ledger 条目。
   *
   * 失败**不上抛**：`stat` 只服务记账，真正的「会话不存在」判据仍由 `_corpus.load` 给出。
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<{id: string, revision: string, formatStatus: string, ms: number} | undefined>}
   *   拿到 revision 时的条目（`statOnlyOpens` 已在 {@link statOnlySnapshot} 里 +1）；
   *   拿不到时 `undefined`：该次 readSession 不计入 statOnly，只进 `statMissing` / `statThrew`。
   */
  async function openLedgerEntry(sessionId) {
    try {
      const snapshot = await statOnlySnapshot(sessionId)
      if (snapshot === undefined || typeof snapshot.revision !== 'string') {
        decodeLedger.statMissing += 1
        return undefined
      }
      return { id: String(sessionId), revision: snapshot.revision, formatStatus: String(snapshot.formatStatus ?? '') }
    } catch (error) {
      // 记账失败不许影响业务：只留一个计数（`stat` 抛错通常意味着会话不存在/坏件，
      // 后者由 `_corpus.load` 显式给出）。
      decodeLedger.statThrew += 1
      void error
      return undefined
    }
  }

  /**
   * 收尾一份 ledger 条目：把「同一 revision 的冷 load」记成一次整份解码。
   * @param {{id: string, revision: string} | undefined} entry - 开场条目。
   * @param {number} loadStart - 进入 `_corpus.load` 的时间。
   * @param {number} loadMs - `readSession` 到目前为止的总耗时。
   */
  function finishLedgerEntry(entry, loadStart, loadMs) {
    if (entry === undefined) return
    const loadCost = nowMs() - loadStart
    // 宿主 `SessionCorpus.load` 的冷路径**必**走 `open('read')`（fast-load 或原实现：
    // `dsh-session-query/lib/index.js:128-157` → `inspectPersisted` → `readColdSessionLog`），
    // 热路径只 `snapshotEvents()`、不解码。冷/热由**宿主 store 里有没有这个实例**决定，
    // 本文件不装探针去猜，只用 `load` 期间的耗时做保守判据：
    //   超过 {@link COLD_LOAD_MS} ⇒ 记为一次整份解码（并把该 revision 记为「已整份解过」）；
    //   否则记为 warm（`warmLoads`），绝不把「小会话的冷 load」算成 warm 以外的任何东西。
    if (loadCost >= COLD_LOAD_MS) {
      recordFullDecode(loadCost)
      decodeLedger.lastFullRevision = entry.revision
    } else {
      decodeLedger.warmLoads += 1
    }
    void loadMs
  }

  // 区间读取器：**在这里一次解析完**，之后所有回盘都用它（不再惰性 `createRangeReader()`）。
  // 旧实现是在第一次需要回盘时自建第 4 份实例，每份都持整份压缩日志字节。
  const queryRangeReader = resolveRangeReader(
    injectedRangeReader,
    // 根目录优先用宿主自己报的（与 index.js `resolveSessionsRoot` 同优先级：
    // config 覆盖 > 宿主 root > DSH_HOME 推导）；拿不到就让 range-reader 自推。
    typeof persistence?.root === 'string' && persistence.root !== '' ? persistence.root : undefined,
    diag,
  )

  /** 异步解析宿主的 snapshotSessionEvent；注入优先（离线 probe/嵌入方）。 */
  let originalSnapshotEvent = typeof injectedSnapshotEvent === 'function' ? injectedSnapshotEvent : undefined
  const ready = originalSnapshotEvent !== undefined
    ? Promise.resolve()
    : resolveSnapshotEvent().then((fn) => {
      originalSnapshotEvent = fn
      if (fn === undefined) diag('QUERYFAST-WARN snapshotSessionEvent 未找到，readSession 将全量克隆') //#FSP:0C295
      else diag('QUERYFAST-READY snapshotSessionEvent 已就绪') //#FSP:0C301
    })

  // ---- 一、readSession：跳过被丢弃的 Session.create 与逐事件克隆 ----
  const queryProto = prototypeWith(sessionQuery, 'readSession')
  if (queryProto === undefined) {
    // diag 槽位锚点：避开与 memo-budget 的渲染码冲突（无运行时作用）
    diag('QUERYFAST-SKIP readSession-not-found') //#FSP:0C467
  } else {
    const previous = queryProto[PATCHED]
    if (typeof previous === 'function') {
      try {
        previous()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }

    const originalReadSession = queryProto.readSession
    /**
     * 统计：共享了多少事件、克隆了多少事件。
     *
     * `adoptShared` / `adoptCloned` 是**验收口径**：二者之和必须等于交出去的事件条数
     * （`adoptShared + adoptCloned === events.length`）。`sharedEvents` / `clonedEvents`
     * 是旧口径（沿用给既有 `READSESSION` / 定时汇总行），语义与上面两个新计数器一致。
     */
    const stats = {
      calls: 0,
      /** 红线 1：本出口建「契约全长引用数组」的次数（readSession 的 return 契约要求真数组）。 */
      contractArrays: 0,
      /** 红线 1：override Map 登记的槽位数（= 被盘上真身替换的条数，≤ candidates）。 */
      repairOverrides: 0,
      /** 红线 1：发生**整表数据复制**的次数（`slice()`/`[...events]`）；应恒为 0。 */
      repairFullCopy: 0,
      sharedEvents: 0,
      clonedEvents: 0,
      costMs: 0,
      bodyRepairChunks: 0,
      bodyRepairEvents: 0,
      bodyRepairRanges: 0,
      adoptShared: 0,
      adoptCloned: 0,
      classifyCalls: 0,
      classifyWalked: 0,
      classifySkipped: 0,
    }
    /**
     * 上一批收尾时的累计基线（`finishReadSession` 用它算**本批**的共享/克隆/分类次数，
     * 这样同一进程里多次 `readSession` 也能逐个批次对账）。
     */
    const adoptBase = { shared: 0, cloned: 0, classify: 0 }

    /**
     * 与 `snapshotSessionEvent(event)` 等价，但对**已冻结**的事件直接复用。
     *
     * `snapshotSessionEvent` = `adoptSessionEvent(structuredClone(event))`：
     * 先深拷贝，再校验信封 / surface 元数据 / 消息形状，最后 `deepFreeze`
     * 被识别出来的消息。事件进入日志的两条路径（落盘读取的
     * `freezeStoredEvents`、实时追加的 `createAppendEvent`）都已经做过
     * `deepFreeze`，所以对这类事件再拷贝一遍只是复制不可变数据。
     *
     * 判定标准取最保守的一条：**事件本身已冻结**。冻结即意味着这条
     * 不可变事件不可能再被就地修改，共享它不改变任何可见语义。
     * 未冻结的事件（**语料**里冷读出来的事件：它可能被别的消费者持有）仍走完整克隆。
     *
     * 我们自己刚解码出来的事件不走这里，走 {@link adoptOwnedEvent}（就地深冻 + 共享）。
     *
     * @param {object} event - 一个事件。
     * @returns {object} 可直接交给调用方的事件。
     */
    function adoptEvent(event) {
      if (isEventFrozen(event)) {
        stats.adoptShared += 1
        stats.sharedEvents += 1
        return event
      }
      stats.adoptCloned += 1
      stats.clonedEvents += 1
      return originalSnapshotEvent(event)
    }

    /**
     * 共享**我们自己刚解码出来**的事件：就地深冻（`freezeStoredEvent`，与宿主
     * `freezeStoredEvent` 逐字节同语义：顶层 + 所有嵌套对象/数组）后直接交出，
     * **零克隆**。
     *
     * ## 为什么可以冻结（真机 59 秒的主因）
     *
     * `rangeRead(...)` / `persistence.open(id,'read').read(0)` 返回的都是**这次调用
     * 现场 `JSON.parse` 出来的新对象**，没有第二个持有者；它们天然不可变语义
     * （磁盘原文，任何就地修改都是数据损坏）。旧实现把它们全量走
     * `originalSnapshotEvent`（`structuredClone` + 深校验 + 深冻）：
     * 66,039 事件 × 4.6KB ≈ **304MB 复制**，就是 59s 里 load 之后那 53s 的主体。
     *
     * 冻结之后 `isEventFrozen` 为真：同一批数据以后再被 adopt 也是 O(1) 共享。
     *
     * @param {object} event - 我们自己解码出来的事件（不得来自语料缓存）。
     * @returns {object} 已深冻的同一个引用。
     */
    function adoptOwnedEvent(event) {
      if (event !== null && typeof event === 'object' && !isEventFrozen(event)) {
        freezeStoredEvent(event)
      }
      stats.adoptShared += 1
      stats.sharedEvents += 1
      return event
    }

    // ---- 壳正文回盘：**只服务 readSession（导出 / 读取路径）** ----
    //
    // 为什么必须在这里做：导出的链路上宿主还会 `structuredClone(event)`
    //（`dsh-session-log-export:930` → `readSession` → `snapshotLive`），
    // **WeakSet / Symbol 标记克隆后恒为 false**。所以判据只能用形状
    //（`lib/shell-shape.js`，跨克隆存活）：强证据必须补到真身；弱证据只在
    // 「盘上确实有非空正文」时替换（1,908 条合法空回复不许被当壳）。
    // 拿不到真身 → 显式失败：「导出成功但正文全空」比报错坏得多。
    //
    // 不碰主路径：正常会话里 `shellEvidenceOf` 全空 → 不建读器、不读盘、不改任何事件。
    /**
     * 取区间读取器（**注入 / 自建已在安装时解析完**，这里绝不再创建实例）。
     *
     * @returns {((session: object, from: number, to: number) => object[] | undefined) | undefined}
     *   不可用时 `undefined`（调用方必须显式失败，不许当成「这段没有正文」）。
     */
    function bodyRangeRead() {
      return queryRangeReader
    }

    // 区间规划统一走模块级 {@link planRepairRanges}：gap=192 + 单区间 ≤4096 条。
    // 旧的内联 `seqRunsOf(seqs, maxGap = 512)` 已删除 —— 正是它把稀疏候选并成
    // 几万条的巨区间（真机 `[4343,31401) events=27,058 cost=2,230ms`）。

    /**
     * 形状证据分类（**克隆安全**）：强证据 = 必须回填；弱证据 = 看盘上有没有真载荷。
     *
     * ## 只跑一次 + O(1) 预筛（真机 59 秒的第二个主因）
     *
     * 旧实现在同一次 `readSession` 里**最多深走 payload 三遍**：
     * `readSession` 分类一遍、`readStoredEventsRaw` 校验 raw 又一遍、
     * `repairShellBodies` 里再分类一遍 —— 66k 事件 × 3 遍，数秒~十几秒。
     * 现在：`readSession` 分类一次，结果作为 `prescan` 传给后两者复用
     * （`classifyCalls` 计数可验证每次读只有 1 次分类）。
     *
     * 每次分类内部再用 {@link mayHaveShellEvidence} 预筛：判 false 的事件不深走
     * （O(1) 属性读就把 `turn/start`、`step/start`、`model/selection` 这类结构事件
     * 全部跳过），`classifyWalked` / `classifySkipped` 给出比例。
     *
     * @param {readonly object[]} events - 事件数组（可以是壳事件、克隆件）。
     * @returns {{ strongIndex: number[], strongSeq: number[], weakIndex: number[], weakSeq: number[] }}
     *   两类的「数组下标」与「事件 seq」（seq 缺省时退回下标，保证可读盘）。
     */
    async function classifyShellEvidence(events) {
      stats.classifyCalls += 1
      const strongIndex = []
      const strongSeq = []
      const weakIndex = []
      const weakSeq = []
      // ## 分帧分类（2026-12-21 事故根因 2）
      //
      // 实测：28208 条分类独占 ~119ms，是 repair 里**最长的一段同步代码**。
      // 每 `REPAIR_ASSEMBLY_FRAME_EVENTS` 条让出一轮；判据与遍历顺序完全不变
      //（同一 index 只走同一分支），输出与同步版逐项相同。
      let frameStart = 0
      for (let index = 0; index < events.length; index += 1) {
        if (index - frameStart >= REPAIR_ASSEMBLY_FRAME_EVENTS) {
          frameStart = index
          await yieldToEventLoop()
        }
        const event = events[index]
        if (event === null || typeof event !== 'object') continue
        // 预筛是**否定安全**的超集判据：false ⇒ shellEvidenceOf 必然返回 []（见其文档表）。
        if (!mayHaveShellEvidence(event)) {
          stats.classifySkipped += 1
          continue
        }
        stats.classifyWalked += 1
        const evidence = shellEvidenceOf(event)
        if (evidence.length === 0) continue
        const seq = typeof event.seq === 'number' ? event.seq : index
        let strong = false
        for (const name of evidence) {
          if (isStrongShellEvidence(name)) {
            strong = true
            break
          }
        }
        if (strong) {
          strongIndex.push(index)
          strongSeq.push(seq)
        } else {
          weakIndex.push(index)
          weakSeq.push(seq)
        }
      }
      return { strongIndex, strongSeq, weakIndex, weakSeq }
    }

    /**
     * 从持久化读**盘上原文**（一次顺序读）：`persistence.open(id,'read')` + `handle.read(0)`。
     *
     * 与 zip/JSONL 导出完全同一个入口（`@deepseek-ai/dsh-session-log-export:967`
     * `persistence.open(id,'read')` → `handle.read(0, void 0)`；宿主 `dsh-session-query:36`
     * `readColdSessionLog` 也是它）。盘上永远是真身，所以这条路**不需要任何壳判据与回填**。
     *
     * 拿不到可用原文时返回 `undefined`（调用方退回收窄的回填路径），条件必须显式：
     *   1. `persistence.open` 不存在 / 抛错；
     *   2. `handle.read(0)` 没给数组 / 空数组；
     *   3. seq 不是从 0 的密集序列（导出要求"完整原始日志"）；
     *   4. 读回来的事件比 `loaded.events` 短（**活会话还没落盘的尾部**：markdown 导出
     *      不像 zip 导出那样先 `flushLiveSessionLog`，短读会截断尾部）；
     *   5. 读回来仍带**强壳证据**（这次 open 走了壳路由，拿到的是壳）。
     *
     * @param {string} sessionId - 会话 id。
     * @param {readonly object[]} corpusEvents - 语料里的事件（用于「磁盘是否更完整」的比较）。
     * @param {{ strongSeq: number[], weakIndex: number[], weakSeq: number[] } | undefined} corpusClass
     *   **复用**的语料分类结果（`readSession` 已经算过一次）：只拿它定位「语料侧的弱证据
     *   事件」，避免为了对照再整份建 `Map`、也避免重复深走。
     * @returns {Promise<object[] | undefined>} 盘上真身事件；不可用时 undefined。
     */
    async function readStoredEventsRaw(sessionId, corpusEvents, corpusClass) {
      const opener = persistence?.open
      if (typeof opener !== 'function') {
        diag(`READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=persistence-open-missing`) //#FSP:0EC0D
        return undefined
      }
      // 这里**确实需要 events**（要盘上真身做导出）：完整解码是必要成本，但必须记账。
      const decodeStart = nowMs()
      let handle
      try {
        handle = await opener.call(persistence, sessionId, 'read', {})
      } catch (error) {
        // 宿主 `open('read')` 在抛错前可能已经整份解码过（例如身份校验失败）：照实记账。
        if (nowMs() - decodeStart >= 50) recordFullDecode(nowMs() - decodeStart)
        diag( //#FSP:0EE7E
          `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=open-failed`
          + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
        )
        return undefined
      }
      try {
        const result = await handle.read(0, undefined)
        const events = result?.events
        if (!Array.isArray(events) || events.length === 0) {
          diag(`READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=empty-read`) //#FSP:0F01C
          recordFullDecode(nowMs() - decodeStart)
          return undefined
        }
        if (events[0]?.seq !== 0 || events[events.length - 1]?.seq !== events.length - 1) {
          diag( //#FSP:0F133
            `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=seq-not-dense`
            + ` first=${String(events[0]?.seq)} last=${String(events[events.length - 1]?.seq)} len=${events.length}`,
          )
          recordFullDecode(nowMs() - decodeStart)
          return undefined
        }
        if (events.length < corpusEvents.length) {
          diag( //#FSP:0F2B2
            `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=behind-live-log`
            + ` disk=${events.length} corpus=${corpusEvents.length}（尾部还没落盘，短读会截断导出）`,
          )
          recordFullDecode(nowMs() - decodeStart)
          return undefined
        }
        const rawClassified = await classifyShellEvidence(events)
        if (rawClassified.strongSeq.length > 0) {
          diag( //#FSP:0F46E
            `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=shell-route`
            + ` strong=${rawClassified.strongSeq.length}（这次 open 拿到的是壳，不是盘上真身）`,
          )
          return undefined
        }
        // ## S-3：弱证据壳**不许**当"盘上真身"接受
        //
        // vendor 的 minimal 壳**没有** `skeleton-` 合成 id（只有弱证据），所以这里只卡
        // strong 是不够的：raw 若读回弱证据壳，会被当成真身 → 导出空正文且无报错。
        // 判据：逐条与内存侧比载荷 —— 内存侧有真载荷而 raw 没有 ⇒ raw 是壳 ⇒ 拒绝。
        if (rawClassified.weakSeq.length > 0) {
          // 只对照**语料侧同样被判为弱证据**的那些 seq（复用 `readSession` 的分类结果）：
          // 旧实现为这件事整份建了 66k 条目的 `Map`（又一次 O(n) 扫描 + 常驻）。
          const corpusClassAt = new Map()
          if (corpusClass !== undefined) {
            for (let i = 0; i < corpusClass.weakSeq.length; i += 1) {
              corpusClassAt.set(corpusClass.weakSeq[i], corpusClass.weakIndex[i])
            }
          } else if (!isLazyEventsView(corpusEvents)) {
            // 兜底（没有 prescan 的调用方）：按 seq 建下标表（O(n) 单次，不重复扫描）。
            // ## C：view 输入不建全量 map（每条 get 是一次 rangeRead）；weak 对照循环
            // 走下面的**单点稀疏 get**（候选 seq）。
            for (let i = 0; i < corpusEvents.length; i += 1) {
              const event = corpusEvents[i]
              if (event !== null && typeof event === 'object' && typeof event.seq === 'number') {
                corpusClassAt.set(event.seq, i)
              }
            }
          }
          const weaker = []
          for (let i = 0; i < rawClassified.weakSeq.length; i += 1) {
            const seq = rawClassified.weakSeq[i]
            const rawEvent = events[rawClassified.weakIndex[i]]
            const corpusIndex = corpusClassAt.get(seq)
            // ## C：视图输入按候选 seq 做**单点稀疏 get**（候选几十~几百），既不 EMPTY 跳过、
            // 也不全量遍历；数组输入维持原 map 查找。
            const corpusEvent = typeof corpusIndex === 'number'
              ? corpusEvents[corpusIndex]
              : (isLazyEventsView(corpusEvents) ? corpusEvents[seq] : undefined)
            if (corpusEvent === undefined) continue
            // ## 三态判据（2026-12-14）：不得把「判不出载荷面」当成「空载荷」
            //
            // 旧写法 `hasRealPayload(corpusEvent) && !hasRealPayload(rawEvent)` 把
            // `unknown`（类型不在 `KNOWN_PAYLOAD_TYPES`，0.3.0 新词汇表里的
            // `schedule/change` 等）当作"无载荷"，于是「盘上 raw 也不是真身」这条
            // 硬判据会**静默放过**——raw 被当成盘上真身接受。
            // 现在：只有两边都**判得出**（`known-real` / `known-empty`）才做比较；
            // 任一侧为 `unknown` / `contract-broken` ⇒ 本判据不成立（不 push），
            // 由下游的 `classifyShellEvidence` 弱证据路径继续处理，并计数一次。
            const corpusSurface = payloadSurfaceOf(corpusEvent)
            const rawSurface = payloadSurfaceOf(rawEvent)
            if (!isJudgedSurface(corpusSurface) || !isJudgedSurface(rawSurface)) {
              notePayloadUnjudgedDiag('read', rawEvent, diag)
              continue
            }
            if (corpusSurface === PAYLOAD_SURFACE_KNOWN_REAL && rawSurface === PAYLOAD_SURFACE_KNOWN_EMPTY) weaker.push(seq)
          }
          if (weaker.length > 0) {
            diag( //#FSP:1035A
              `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=weak-shell-on-disk`
              + ` count=${weaker.length} seqs=${weaker.slice(0, 8).join(',')}`
              + '（内存侧有真载荷、raw 没有 ⇒ 拒绝 raw，交给回填/显式失败）',
            )
            return undefined
          }
          // 两边同档（都没有更多载荷）：可能是合法空正文，按盘上真身接受，但必须留痕。
          diag( //#FSP:1053E
            `READSESSION-BODY-RAW-WEAK id=${shortId(sessionId)} count=${rawClassified.weakSeq.length}`
            + ` seqs=${rawClassified.weakSeq.slice(0, 8).join(',')}`
            + '（raw 与内存侧同档：弱证据但两边都没有更多载荷，按盘上真身接受）',
          )
        }
        // 只有真正交出去（= 确实为 events 付了这次整份解码）才记数；被拒绝的读也算
        // （宿主 `open('read')` 一进来就已解码完毕，拒绝发生在解码之后）。
        recordFullDecode(nowMs() - decodeStart)
        return events
      } catch (error) {
        recordFullDecode(nowMs() - decodeStart)
        diag( //#FSP:107F0
          `READSESSION-BODY-RAW-MISS id=${shortId(sessionId)} reason=read-failed`
          + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
        )
        return undefined
      } finally {
        try {
          await handle.close()
        } catch (error) {
          // 关不掉句柄会泄漏 lease：必须留痕（但不改变「已读到的数据可用」这个事实）。
          diag( //#FSP:109B3
            `READSESSION-BODY-RAW-CLOSE-FAIL id=${shortId(sessionId)}`
            + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
          )
        }
      }
    }

    /**
     * 按形状证据把壳事件的正文从盘上回盘（同步：`rangeRead` 是同步读）。
     *
     * @param {string} sessionId - 会话 id。
     * @param {readonly object[]} events - 已装配的事件（可能与壳事件是同一批对象）。
     * @param {{ strongIndex: number[], strongSeq: number[], weakIndex: number[], weakSeq: number[] } | undefined} prescan
     *   **复用**的语料分类结果（`readSession` 已经算过一次）。不传才会自己分类；
     *   生产路径必须传，否则同一次读会被深走两遍（真机 59 秒的第二个主因）。
     * @returns {{ events: readonly object[], repaired: number, skippedWeak: number, skippedWeakSeqs: number[],
     *   chunks: number, ranges: number, processed: number }}
     *   回盘后的事件数组、替换条数、
     *   按「两边都没有更多载荷」保留原事件的弱证据条数与 **seq 列表**（调用方必须可见）、
     *   **分块数**、**实际读盘区间数**与**已处理候选条数**（逐块读/逐块 adopt/逐块释放）。
     * @throws {ExportBodyError} 强证据拿不到真身 / 弱证据内存有载荷而盘上没有 / 区间读失败 / 帧索引位移 / 分块后仍超总上限。
     * @throws {ExportBodyError} 强证据拿不到真身 / 弱证据内存有载荷而盘上没有 / 区间读失败 / 帧索引位移 / 规模超限。
     */
    async function repairShellBodies(sessionId, events, prescan) {
      const { strongIndex, strongSeq, weakIndex, weakSeq } = prescan ?? await classifyShellEvidence(events)
      if (strongIndex.length === 0 && weakIndex.length === 0) {
        // 理论上不可达（调用方只在有壳证据时才进来）；仍要 adopt，绝不把语料原对象直接交出去。
        return {
          events: events.map(adoptEvent), repaired: 0, skippedWeak: 0, skippedWeakSeqs: [], chunks: 0, ranges: 0, processed: 0,
        }
      }
      const wanted = strongSeq.length + weakSeq.length
      const limit = maxRepairEvents()
      if (wanted > limit) {
        throw new ExportBodyError(QUERY_CODE.BODY_TOO_LARGE, { //#FSP:112A9
          id: shortId(sessionId),
          count: wanted,
          seqs: strongSeq.slice(0, 8),
          note: `已按 ${REPAIR_CHUNK_EVENTS} 条/块分块规划，仍需回填 ${wanted} 条 > 上限 ${limit}`
            + `（strong=${strongSeq.length} weak=${weakSeq.length}）：读盘原文不可用且规模超出资源可承受`,
        })
      }
      // ---- 候选按 seq 升序打包（保留数组下标与「强/弱」标记）----
      const candidates = []
      for (let i = 0; i < strongIndex.length; i += 1) {
        candidates.push({ index: strongIndex[i], seq: strongSeq[i], strong: true })
      }
      for (let i = 0; i < weakIndex.length; i += 1) {
        candidates.push({ index: weakIndex[i], seq: weakSeq[i], strong: false })
      }
      candidates.sort((a, b) => a.seq - b.seq)
      // ---- 分块推进：**逐块读、逐块填槽、逐块释放**（内存与单次延迟有界）----
      //
      // `out` 是**槽位工作区**：初始全是语料事件引用，命中的槽位换成盘上真身。
      // 最终装配统一在函数末尾做：真身槽位走 `adoptOwnedEvent`（我们刚解码出来的 →
      // 就地深冻 + 共享，零克隆）；其余槽位走 `adoptEvent`（已冻结→共享，未冻结→克隆）。
      // 这样**不再**先 `loaded.events.map(adoptEvent)` 把 66k 条全量克隆一遍。
      //
      // ## 红线 1（2026-12-14，lead 裁决 B）：**不要工作区数组**
      //
      // 旧实现 `const out = events.slice()` 是**整表复制**（66k 条时一份全长数组），
      // 只为登记"哪几格被盘上真身替换"。现在改成**只含候选下标的 override Map**
      //（长度 = `candidates.length`，受 `maxRepairEvents()` 上限约束），
      // 末尾一次性装配合成**唯一一份**契约数组（见下面"最终装配"）。
      // `events`（语料自有数组）**只读不写**：不把真身写回可能被 memo 共享的语料。
      /** @type {Map<number, object>} 下标 → 盘上真身（未命中的下标不在表里）。 */
      const overrides = new Map()
      const missing = []
      const lostWeak = []
      const skippedWeakSeqs = []
      let repaired = 0
      let skippedWeak = 0
      let chunks = 0
      /** 本次实际发出的读盘区间数（每块内按 gap=192 / ≤4096 条切段）。 */
      let ranges = 0
      const read = bodyRangeRead()
      // ## 回盘能力不可用（未注入 reader 且没有会话根目录）：**显式失败**
      //
      // `SFP-RANGE-READER-MISSING` 已在安装时打过一次。这里不许「跳过回填继续导出」：
      // 导出成功但正文全空比报错坏得多（`ExportBodyError` 就是本模块的显式失败契约）。
      if (read === undefined) {
        throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:11DE5
          id: shortId(sessionId),
          count: wanted,
          note: 'SFP-RANGE-READER-MISSING：区间读取器不可用（未注入且无会话根目录），拒绝交出空正文',
        })
      }
      for (let start = 0; start < candidates.length; start += REPAIR_CHUNK_EVENTS) {
        const chunk = candidates.slice(start, start + REPAIR_CHUNK_EVENTS)
        chunks += 1
        stats.bodyRepairChunks += 1
        stats.bodyRepairEvents += chunk.length
        // 本块读回的事件表：块作用域内 `const`，出块即可回收（**不跨块攒事件**）。
        const bySeq = new Map()
        // gap=192 + 单区间 ≤4096 条：稀疏段不再并成几万条的巨区间，
        // 稠密段按条数切开，单次读的延迟与峰值内存都是常数（真机 2,230ms → 见验收）。
        for (const [lo, hi] of planRepairRanges(chunk.map((candidate) => candidate.seq))) {
          ranges += 1
          stats.bodyRepairRanges += 1
          let part
          try {
            // `src` 是第 4 个可选参数（只影响 `RANGE` 行的发起方归因）。
            part = read({ id: sessionId }, lo, hi + 1, { src: 'readsession-repair' })
          } catch (error) {
            throw new ExportBodyError(QUERY_CODE.BODY_READ, { //#FSP:12301
              id: shortId(sessionId),
              from: lo,
              to: hi + 1,
              note: String(error?.message ?? error).slice(0, 200),
              cause: error,
            })
          }
          if (!Array.isArray(part)) {
            throw new ExportBodyError(QUERY_CODE.BODY_MISSING, { //#FSP:12444
              id: shortId(sessionId),
              from: lo,
              to: hi + 1,
              note: '会话文件定位失败（RANGE-MISS：根目录 / 代际 / 文件不存在）',
            })
          }
          for (const real of part) {
            if (real === null || typeof real !== 'object') continue
            const seq = real.seq
            if (typeof seq !== 'number') continue
            // 帧索引位移（读回来的 seq 不在请求区间）绝不许当成真身用。
            if (seq < lo || seq >= hi + 1) {
              throw new ExportBodyError(QUERY_CODE.BODY_SEQ, { //#FSP:126BA
                id: shortId(sessionId),
                from: lo,
                to: hi + 1,
                seqs: [seq],
                note: '读回来的 seq 落在请求区间之外（帧索引位移）',
              })
            }
            bySeq.set(seq, real)
          }
        }
        for (const candidate of chunk) {
          const real = bySeq.get(candidate.seq)
          if (candidate.strong) {
            if (real === undefined) {
              missing.push(candidate.seq)
              continue
            }
            let stillShell = false
            for (const name of shellEvidenceOf(real)) {
              if (isStrongShellEvidence(name)) {
                stillShell = true
                break
              }
            }
            if (stillShell) {
              missing.push(candidate.seq)
              continue
            }
            // 真身先落**槽位**（不在这里 adopt）：最终装配统一决定共享/克隆，
            // 保证 `adoptShared + adoptCloned === events.length` 可对账。
            overrides.set(candidate.index, real)
            repaired += 1
            continue
          }
          // ---- 弱证据：S-4 语义（**不许静默保留原壳**）----
          //
          // 内存侧（装配后的事件）有真载荷、盘上却没有 ⇒ 回填不到真身 ⇒ 显式失败；
          // 两边都没有更多载荷 ⇒ 认作合法空正文，保留原事件，但**必须把 seq 交出去**
          //（返回值 + 调用方日志），不许静默。
          // ## 三态判据（2026-12-14）：`unknown` 既不是「有载荷」也不是「空载荷」
          //
          // 旧写法用布尔 `hasRealPayload`：判不出的类型（不在 `KNOWN_PAYLOAD_TYPES`）
          // 一律返回 false，于是"盘上也没有更多载荷"成立 ⇒ 该壳事件被写成
          // `skippedWeak`（当作**合法空正文**保留原壳交给导出）。那是把
          // 「判不出」当成了「确实为空」——正是实机回流第 1 条的镜像。
          // 现在按三态：
          //   - 任一侧 `unknown`/`contract-broken` ⇒ **不得当空载荷放行**：
          //     计入 `lostWeak`（触发 `BODY_WEAK_LOST` 显式失败），并计数一次；
          //   - 两边都判得出且内存侧 `known-real`、盘上 `known-empty` ⇒ 同样 lostWeak；
          //   - 两边都判得出且内存侧也是 `known-empty` ⇒ 合法空正文，按原 skippedWeak。
          const realSurface = real === undefined ? PAYLOAD_SURFACE_UNKNOWN : payloadSurfaceOf(real)
          const memSurface = payloadSurfaceOf(events[candidate.index])
          if (!isJudgedSurface(realSurface) || !isJudgedSurface(memSurface)) {
            notePayloadUnjudgedDiag('read', real === undefined ? events[candidate.index] : real, diag)
            lostWeak.push(candidate.seq)
            continue
          }
          if (realSurface === PAYLOAD_SURFACE_KNOWN_EMPTY) {
            if (memSurface === PAYLOAD_SURFACE_KNOWN_REAL) {
              lostWeak.push(candidate.seq)
              continue
            }
            skippedWeak += 1
            skippedWeakSeqs.push(candidate.seq)
            continue
          }
          overrides.set(candidate.index, real)
          repaired += 1
        }
        // 分块边界让出一轮：把单次同步长度从「整份 repair」压到「一块」，
        // 事件循环得以在 repair 期间继续驱其它任务（含写链看门狗、定时器、I/O 回调）。
        // 读顺序/读面/候选集合都不变——这一行只影响调度，不影响结果。
        await yieldToEventLoop()
      }
      if (lostWeak.length > 0) {
        throw new ExportBodyError(QUERY_CODE.BODY_WEAK_LOST, { //#FSP:13435
          id: shortId(sessionId),
          count: lostWeak.length,
          seqs: lostWeak.slice(0, 8),
          note: '内存侧有真载荷、盘上没有：回填不到真身，拒绝把空正文交给导出',
        })
      }
      if (missing.length > 0) {
        throw new ExportBodyError(QUERY_CODE.BODY_MISSING, { //#FSP:1358C
          id: shortId(sessionId),
          count: missing.length,
          seqs: missing.slice(0, 8),
          note: '强证据事件在磁盘上取不到真身（或取到的仍是壳），拒绝把空正文交给导出',
        })
      }
      // ---- 最终装配（**唯一的 adopt 点**，且**只建一份**全长数组）----
      //
      // 旧实现两条装配路径各建**两份**全长数组：
      //   ① `out = events.slice()`（工作区）  ② `assembled = new Array(n)`（装配结果）
      // 现在合二为一：override Map 记忆「哪几格被盘上真身替换」，单趟填充唯一一份
      // 契约数组。`adoptEvent` **每条只调用一次**（旧实现则在替身上调用两次：
      // 先 slice 工作区里那条、再装配时逐条 adopt 回写）。
      //
      // ## 为什么这份全长数组是**契约必需**（不计入红线违规）
      //
      // `readSession` 的返回类型是宿主 `SessionLogSnapshot`，其 `events` 字段写明
      // **`SessionEvent[]` / "Cloned contiguous raw events"**
      // （`_stage/030/x-dsh-session-query/package/src/types.ts:72`）。唯一外部消费者
      // 是 `dsh-session-log-export`，它把这整份日志交给格式化器做整体遍历；
      // 惰性视图（`lib/seq-view.js`）的 `Array.isArray === false`、
      // `JSON.stringify` 只得到 `{length}`（见 seq-view.js:18-21 自述），递过去即坏。
      // 所以这里是**契约出口**：一份「引用数组」（8 字节/条，不是事件拷贝），
      // 事件对象本身该共享共享、该克隆克隆（由 `adoptEvent` 决定）。
      // 计数：`contractArrays`（本出口次数，应 == body=repair 的次数）、
      // `repairOverrides`（override Map 条目数）、`repairFullCopy`（应为 0）。
      // ## 分帧装配（2026-12-21 事故的第二个热点）
      //
      // 这一段是 repair 里**唯一**遍历全长的循环；28208 条在实验室实测独占 ~217ms
      //（远大于 15 个区间读合计的 ~15ms）。整段同步会把事件循环钉住同样久。
      // 现在按 `REPAIR_ASSEMBLY_FRAME_EVENTS` 分帧：每帧填一块就 `await` 让出一轮。
      // 语义不变——`out` 仍是**唯一一份**全长契约数组，`adoptEvent` 仍每格只调一次，
      // 只是把「一口气填完」改成「分块填完」，结果逐格相同。
      const out = new Array(events.length)
      for (let start = 0; start < events.length; start += REPAIR_ASSEMBLY_FRAME_EVENTS) {
        const end = Math.min(start + REPAIR_ASSEMBLY_FRAME_EVENTS, events.length)
        for (let i = start; i < end; i += 1) {
          const real = overrides.get(i)
          out[i] = real === undefined ? adoptEvent(events[i]) : adoptOwnedEvent(real)
        }
        if (end < events.length) await yieldToEventLoop()
      }
      stats.contractArrays += 1
      stats.repairOverrides += overrides.size
      return { events: out, repaired, skippedWeak, skippedWeakSeqs, chunks, ranges, processed: candidates.length }
    }

    /** `readSession` 的统一收尾：统计 + 慢日志 + 返回形状（三条装配路径共用）。 */
    function finishReadSession(loaded, events, caller, start, loadMs, bodySource, decodeThisCall = 0, statThisCall = false) {
      stats.calls += 1
      const totalMs = nowMs() - start
      stats.costMs += totalMs
      // 验收口径：`adoptShared + adoptCloned` 必须等于交出的事件条数（每批归零后累加，
      // 所以这里用本批差值而不是累计值）。
      const adoptShared = stats.adoptShared - adoptBase.shared
      const adoptCloned = stats.adoptCloned - adoptBase.cloned
      const classifyCalls = stats.classifyCalls - adoptBase.classify
      adoptBase.shared = stats.adoptShared
      adoptBase.cloned = stats.adoptCloned
      adoptBase.classify = stats.classifyCalls
      if (adoptShared + adoptCloned !== events.length) {
        diag( //#FSP:14220
          `READSESSION-ADOPT-MISMATCH id=${shortId(loaded.header?.id ?? '')}`
          + ` adoptShared=${adoptShared} adoptCloned=${adoptCloned} events=${events.length}`
          + '（共享+克隆必须等于交出条数：出现差值说明有事件没走 adopt）',
        )
      }
      if (totalMs >= 300) {
        diag( //#FSP:14379
          `READSESSION ${totalMs.toFixed(0)}ms load=${loadMs.toFixed(0)}ms`
          + ` events=${events.length} shared=${stats.sharedEvents}`
          + ` adoptShared=${adoptShared} adoptCloned=${adoptCloned}`
          + ` classifyCalls=${classifyCalls} walked=${stats.classifyWalked} skipped=${stats.classifySkipped}`
          // R12：**这一次** readSession 的「零解码 / 整份解码」归属。
          // 注意区分：`decodeLedger.*Opens` 是**窗口累计**（汇总行会清零）；这里用两个
          // 调用局部量，避免把「上一次窗口里别的调用」算到这一行头上。
          + ` stat=${statThisCall ? '1' : '0'} full=${decodeThisCall}`
          + ` body=${bodySource} by=${caller}`,
        )
      }
      return {
        session: structuredClone(loaded.header),
        inheritedEventCount: loaded.inheritedEventCount,
        events,
      }
    }

    // 同一 sessionId + 同一 corpus 长度/尾 seq 的壳证据与回填结果 memo：
    // 宿主会周期性重复 readSession；语料里的弱壳证据是稳定的，回填结果必须复用，
    // 否则每次调用都重复 classify + 分块 RANGE 读盘（现场 1.4–2.8s/5–10s）。
    // 不复用“读取器内部状态”，只复用本次调用已经算出的纯派生物；
    // 预算：≤8 个会话 + 总字节上限 + 超大会话不缓存完整 events（只留 handledSeqs）。
    const readSessionRepairMemo = new Map()
    repairMemoForStop = readSessionRepairMemo
    activeRepairMemo = readSessionRepairMemo
    repairMemoEvictions = 0
    repairMemoHugeSkips = 0

    /** 单条 memo 的估算字节（完整 events 是大头；handledSeqs 少量）。 */
    function memoWeightOf(entry) {
      const events = Array.isArray(entry?.repaired?.events) ? entry.repaired.events.length : 0
      return events * REPAIR_MEMO_LIMITS.eventBytes + (entry?.handledSeqs?.size ?? 0) * 16
    }

    /** 真 LRU：命中即 delete+set（Map 插入序 = 最近使用序）。 */
    function touchRepairMemo(id, entry) {
      if (readSessionRepairMemo.get(id) !== entry) return
      readSessionRepairMemo.delete(id)
      readSessionRepairMemo.set(id, entry)
    }

    /**
     * 预算淘汰：先按条数（保留旧行为 `size > 8`），再按总字节；当前会话尽量留到最后一轮。
     * 所有删除都只是丢缓存，不影响 correctness（下一次会重新 repair）。
     */
    function enforceRepairMemoBudget(currentId) {
      if (readSessionRepairMemo.size > 8) {
        const oldest = readSessionRepairMemo.keys().next().value
        if (oldest !== undefined && oldest !== currentId) {
          readSessionRepairMemo.delete(oldest)
          repairMemoEvictions += 1
        }
      }
      let total = 0
      for (const entry of readSessionRepairMemo.values()) total += memoWeightOf(entry)
      while (total > REPAIR_MEMO_LIMITS.maxBytes && readSessionRepairMemo.size > 0) {
        let victim
        for (const id of readSessionRepairMemo.keys()) {
          if (id === currentId && readSessionRepairMemo.size > 1) continue
          victim = id
          break
        }
        if (victim === undefined) break
        const removed = readSessionRepairMemo.get(victim)
        readSessionRepairMemo.delete(victim)
        total -= memoWeightOf(removed)
        repairMemoEvictions += 1
      }
    }

    async function readSession(sessionId) {
      const start = nowMs()
      // 先建本批的局部账：`hotInStore` 此刻为真 ⇒ 这次 load 一定是热路径（零解码）。
      const wasLive = this._ctx?.sessions?.get?.(sessionId) !== undefined
      // 认调用者：这些方法被多个包共用，只看耗时分不清是谁触发的。
      // `callerOf` 保证**永不返回 `unknown`**（`#nostack` / `#no-host-frame` 是两种确定事实）。
      const caller = callerOf(['dsh-session-query', 'dsh-api-session-controller', 'dsh-typert'])
      // 等解析完成，确保快路径启用时 snapshotSessionEvent 一定可用。
      await ready
      // ---- R12：这一次 readSession 的开场快照（**在** corpus load 之前）----
      //
      // 为什么要在这里 `stat`：宿主 `readSession`/`readSurface` 的**合法性检查**（会话存在、
      // id 与 header 一致）本来就是 header/revision 级的事实；用 `stat` 拿到它，就等于
      // 「只要 header 的判断绝不进解码」。同时把 revision 记进 ledger，供 `QUERYFAST` 汇总行
      // 与 `READSESSION` 慢行做「同一 revision 被整份重解了几次」的核对。
      //
      // `stat` 抛错/不存在时**不吞**：交给 `_corpus.load`（它会把 notFound 语义原样给出），
      // 这里只记 `statMissing`，绝不用**猜出来的** header 替代真身。
      const opening = await openLedgerEntry(sessionId)
      const fullBefore = decodeLedger.fullDecodeOpens
      const loadStart = nowMs()
      const loaded = await this._corpus.load(sessionId)
      let loadMs = nowMs() - start
      const opened = opening !== undefined
      let decodeThisCall = decodeLedger.fullDecodeOpens - fullBefore
      // 宿主 store 里本来就有这个会话 ⇒ `SessionCorpus.load` 走热路径（`snapshotEvents`，
      // 零解码），上面的 `fullDecode` 差值只可能来自 `readStoredEventsRaw`（它**确实**要 events）。
      // 反之（冷会话）差值至少是 1：语料 `load` 的 `open('read')`。
      if (wasLive && decodeThisCall > 1) decodeThisCall = 1
      // ## C（2026-12-15）：**磁盘支承**的惰性视图绝不进入全量遍历
      //
      // D1 边界视图的前缀 get 是一次 rangeRead；classify/map/repair 全量遍历 = O(n) 单点盘读。
      // 这里直接走**一次** `persistence.open('read')`（已有通道 `readStoredEventsRaw`）取真身数组。
      // 但 `backing:'memory'` 的视图（fast-load A 的 live 覆盖视图）是内存支承：**不做 open**，
      // 落到下面正常内存遍历（否则活会话尾部未落盘会 behind-live-log → BODY_UNREPAIRABLE）。
      if (isLazyEventsView(loaded.events) && !isMemoryBackedEventsView(loaded.events) && !isDataShellLoad(loaded)) {
        // 红线：磁盘支承惰性视图的 readSession 全量契约只能靠 open+read(0) 全前缀解码；
        // 禁止全前缀读 → 显式 fail-closed，不遍历视图、不回退全量。
        const corpusLength = typeof loaded.events.length === 'number' ? loaded.events.length : 0
        throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:15D17
          id: shortId(sessionId),
          count: corpusLength,
          note: 'READSESSION-LAZY-VIEW-FULL-PREFIX-REFUSED：磁盘惰性视图的 readSession 需要全量真身；'
            + '按红线拒绝 open+read(0)/全前缀，请改用按 seq/readSurface/单点消费',
        })
      }
      // 收尾：冷 load 的整份解码成本只在这里可见（热会话零解码，不计）。
      finishLedgerEntry(opening, loadStart, loadMs)
      // ## data shell（N2/P1-4）：专用读面，**显式物化真身**
      //
      // carrier 有两种（delegate hit: events=壳数组；fast-load: events=lazy view），统一用
      // `snapshot(0,total)` 取按 seq 的受控读面；但不能把 lazy contract shell 当最终 events
      if (isDataShellLoad(loaded)) {
        const total = typeof loaded.events?.length === 'number' ? loaded.events.length : 0
        // fast-load 已批量换成真身数组（dataShellEventsReal）→ 直接采用，绝不重复调用
        // materializeDataShellRange（否则同一批 rangeRead 读两遍）。
        if (dataShellEventsAlreadyReal(loaded)) {
          const events = new Array(total)
          for (let index = 0; index < total; index += 1) events[index] = adoptOwnedEvent(loaded.events[index])
          stats.dataShellReusedReal = (stats.dataShellReusedReal ?? 0) + 1
          diag( //#FSP:162B1
            `READSESSION-BODY-DATA-SHELL-REUSE id=${shortId(sessionId)} events=${events.length}`
            + ' path=fast-load.dataShellEventsReal（已是批量真身，不重复物化） by=' + caller,
          )
          return finishReadSession(loaded, events, caller, start, loadMs, 'data-shell-real', decodeThisCall, opened)
        }
        // 红线：不构造全长真身数组；交给调用方一个**惰性视图**，仅访问到的 seq 单点物化。
        const session = this._ctx?.sessions?.get?.(sessionId)
        if (session === undefined) {
          throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:16507
            id: shortId(sessionId), count: total,
            note: 'READSESSION-DATA-SHELL-NO-LIVE-SESSION：惰性单点物化需要 live session（拒绝回退全前缀）',
          })
        }
        const lazyEvents = makeLazyEventsView({
          length: total,
          label: 'readsession-data-shell',
          backing: 'disk',
          get: (index) => {
            const bulk = materializeDataShellRange(session, { from: index, to: index + 1 })
            const real = bulk?.ok === true && Array.isArray(bulk.events) ? bulk.events[0] : undefined
            if (real === null || typeof real !== 'object' || isSkeletonEvent(real) || isShellMarked(real)) {
              throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:167FE
                id: shortId(sessionId), count: total,
                note: `readSession data shell 单点物化失败 seq=${index}`,
              })
            }
            return adoptOwnedEvent(real)
          },
        })
        diag( //#FSP:16933
          `READSESSION-BODY-DATA-SHELL-LAZY id=${shortId(sessionId)} events=${total}`
          + ' path=makeLazyEventsView(单点 materialize，不建全长数组) by=' + caller,
        )
        return finishReadSession(loaded, lazyEvents, caller, start, loadMs, 'data-shell-lazy', decodeThisCall, opened)
      }
      if (originalSnapshotEvent === undefined) {
        //   - 无强证据 ⇒ 允许走原实现兜底，但必须留下「本批没有回填」的收据。
        const classified = await classifyShellEvidence(loaded.events)
        if (classified.strongSeq.length > 0) {
          throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:16B9C
            id: shortId(sessionId),
            count: classified.strongSeq.length,
            seqs: classified.strongSeq.slice(0, 8),
            note: `宿主 snapshotSessionEvent 不可用，无法把壳事件回填成真身（weak=${classified.weakSeq.length}）`,
          })
        }
        stats.clonedEvents += 1
        diag( //#FSP:16D30
          `READSESSION-BODY-NO-REPAIR id=${shortId(sessionId)} events=${loaded.events.length}`
          + ` strong=0 weak=${classified.weakSeq.length}`
          + ` reason=snapshotSessionEvent-unavailable by=${caller}`
          + '（无强壳证据，允许走原实现兜底：本批**没有**回填）',
        )
        return originalReadSession.call(this, sessionId)
      }

      // ---- 1) 形状判据（克隆安全）：没有任何壳迹象 → 与改造前完全一致的快路径 ----
      // （不读盘、不建读器、不额外 clone，正常会话零额外成本。）
      const memoLength = typeof loaded.events?.length === 'number' ? loaded.events.length : -1
      const memoLastSeq = memoLength > 0 ? loaded.events[memoLength - 1]?.seq : undefined
      const existingMemo = readSessionRepairMemo.get(sessionId)
      // 并发乱序：先返回的新长度 memo 不得被后返回的旧长度覆盖。
      const memoNewer = existingMemo !== undefined && existingMemo.length > memoLength
      let repairMemo = existingMemo
      const previousHandledSeqs = memoNewer ? undefined : existingMemo?.handledSeqs
      // 真 LRU：命中即把它移到 Map 末尾（最近使用）；memoNewer 的旧调用不更新访问序。
      if (repairMemo !== undefined && repairMemo === existingMemo && !memoNewer) touchRepairMemo(sessionId, repairMemo)
      // append 扩展：保留上次已修好的前缀（否则新长度会让旧弱证据再次 RANGE 回填）。
      let repairInput = loaded.events
      if (!memoNewer && repairMemo !== undefined && memoLength > repairMemo.length
        && repairMemo.repaired?.events?.length === repairMemo.length) {
        repairInput = repairMemo.repaired.events.concat(loaded.events.slice(repairMemo.length))
      }
      if (memoNewer) {
        // 旧调用只算本次输出，不写回/不淘汰更新 memo。
        repairMemo = { length: memoLength, lastSeq: memoLastSeq, shellClass: undefined, repaired: undefined, memoLogged: false }
      } else if (repairMemo === undefined || repairMemo.length !== memoLength || repairMemo.lastSeq !== memoLastSeq) {
        repairMemo = { length: memoLength, lastSeq: memoLastSeq, shellClass: undefined, repaired: undefined, memoLogged: false }
        readSessionRepairMemo.set(sessionId, repairMemo)
        enforceRepairMemoBudget(sessionId)
      }
      let shellClass = repairMemo.shellClass ?? await classifyShellEvidence(repairInput)
      // append 时只回填**新出现**的候选：已处理过的 seq（repaired 或合法 weak）不再 RANGE。
      // 只有「前缀复用」场景（repairInput 已包含上次修好的真身）才能跳过 handledSeqs；
      // 超大跳过时 repairMemo.repaired 为空且 repairInput === loaded.events（仍是有损原数组），
      // 此时跳过会把 weak 候选全部滤掉 → 未回填的弱壳被当 clean 返回（correctness 回归）。
      if (repairMemo.repaired === undefined && previousHandledSeqs !== undefined && previousHandledSeqs.size > 0
        && repairInput !== loaded.events) {
        const keep = (indices, seqs) => {
          const outIndex = []; const outSeq = []
          for (let i = 0; i < indices.length; i += 1) {
            if (previousHandledSeqs.has(seqs[i])) continue
            outIndex.push(indices[i]); outSeq.push(seqs[i])
          }
          return [outIndex, outSeq]
        }
        const [si, ss] = keep(shellClass.strongIndex, shellClass.strongSeq)
        const [wi, ws] = keep(shellClass.weakIndex, shellClass.weakSeq)
        shellClass = { strongIndex: si, strongSeq: ss, weakIndex: wi, weakSeq: ws }
      }
      repairMemo.shellClass = shellClass
      if (isDataShellLoad(loaded)) {
        diag( //#FSP:17BD8
          `READSESSION-BODY-DATA-SHELL id=${shortId(sessionId)} events=${loaded.events.length}`
          + ` strong=${shellClass.strongSeq.length} weak=${shellClass.weakSeq.length}`
          + ' path=data-shell-read（不 open 宿主文件，不触发 behind-live-log） by=' + caller,
        )
      }
      if (shellClass.strongSeq.length === 0 && shellClass.weakSeq.length === 0) {
        // 红线 1：这本来就是**调用方的返回数组**（宿主 `readSession` 契约就是"完整事件"，
        // 导出立刻整体消费），不是内部缓存/影子副本，也不是额外的全长分配之外的拷贝。
        return finishReadSession(loaded, repairInput.map(adoptEvent), caller, start, loadMs, 'clean', decodeThisCall, opened)
      }
      // ---- 2) 有强证据（窗口化前缀壳）→ **优先读盘原文**，与 zip/JSONL 导出同一入口 ----
      // 盘上永远是真身：一次顺序读即可，不需要壳判据、不需要回填。
      // data shell：前缀来自 packed/window 壳读面，尾部是活 session.log；这里**绝不能**走
      // persistence.open('read')（活会话尾部未落盘 → behind-live-log）。强证据落到下面的
      // 分块 repair（按 seq 直接从读面/区间取），正文正确性由既有契约保证。
      // 红线：不允许为此走 persistence.open + read(0) 全前缀预读。
      // 强/弱壳都统一走下方 repairShellBodies 的稀疏区间回填（只读候选 seq）。
      // ---- 3) 兜底：读盘不可用 → 形状判据 + **分块**按 seq 区间回填 ----
      //
      // **不再**先把 `loaded.events` 全量 `map(adoptEvent)`（66k 次克隆，304MB）；
      // 直接把语料数组和**本批唯一的分类结果**传进去：`repairShellBodies` 只对
      // 真正被替换的槽位 adopt（且是 own-share），其余槽位在最终装配时按
      // 「已冻结共享 / 未冻结克隆」处理。
      let bodyRepair = repairMemo.repaired
      if (bodyRepair === undefined) {
        bodyRepair = await repairShellBodies(sessionId, repairInput, shellClass)
        // 超大会话：完整 events 不常驻（只留 handledSeqs；下次重新 repair，correctness 不变）。
        if (bodyRepair.events.length > REPAIR_MEMO_LIMITS.maxCachedEvents) {
          repairMemo.repaired = undefined
          repairMemo.hugeSkip = true
          repairMemoHugeSkips += 1
        } else {
          repairMemo.repaired = bodyRepair
        }
      } else {
        stats.bodyRepairMemoHits = (stats.bodyRepairMemoHits ?? 0) + 1
        if (!repairMemo.memoLogged) {
          repairMemo.memoLogged = true
          diag( //#FSP:18655
            'READSESSION-BODY-REPAIR-MEMO id=' + shortId(sessionId) + ' events=' + bodyRepair.events.length
            + ' repaired=' + bodyRepair.repaired + ' keptWeak=' + bodyRepair.skippedWeak
            + ' reason=same-corpus-length+lastSeq（不重复 classify/RANGE 读盘） by=' + caller,
          )
        }
      }
      const handledSeqs = previousHandledSeqs ?? new Set()
      for (const seq of shellClass.strongSeq) handledSeqs.add(seq)
      for (const seq of shellClass.weakSeq) handledSeqs.add(seq)
      repairMemo.handledSeqs = handledSeqs
      // handledSeqs 增长会改变重量；重算预算，超限时淘汰最久未用（当前会话最后才动）。
      if (readSessionRepairMemo.get(sessionId) === repairMemo) {
        touchRepairMemo(sessionId, repairMemo)
        enforceRepairMemoBudget(sessionId)
      }
      const events = bodyRepair.events
      if (bodyRepair.repaired > 0 || bodyRepair.skippedWeak > 0) {
        diag( //#FSP:18A29
          `READSESSION-BODY-REPAIR id=${shortId(sessionId)} repaired=${bodyRepair.repaired}`
          + ` keptWeak=${bodyRepair.skippedWeak} events=${events.length} by=${caller}`
          + (bodyRepair.skippedWeakSeqs.length > 0
            ? ` keptWeakSeqs=${bodyRepair.skippedWeakSeqs.slice(0, 8).join(',')}`
            : ''),
        )
      }
      // 分块/分段汇总：一次导出回填了多少块、多少条读区间（有界内存与有界单次延迟的依据）。
      // `ranges` 与 `chunks` 一起看才是真成本：块只有 2000 条候选，但切段后可能落在
      // 几十个小区间上；两数都远小于「一条几万条的巨区间」。
      if (bodyRepair.chunks > 0) {
        diag( //#FSP:18D11
          `READSESSION-BODY-REPAIR-CHUNKED id=${shortId(sessionId)} chunks=${bodyRepair.chunks}`
          + ` ranges=${bodyRepair.ranges}`
          + ` events=${bodyRepair.processed} chunkSize=${REPAIR_CHUNK_EVENTS}`
          + ` maxGap=${REPAIR_RANGE_MAX_GAP} maxRangeEvents=${REPAIR_RANGE_MAX_EVENTS}`
          + ` repaired=${bodyRepair.repaired} keptWeak=${bodyRepair.skippedWeak} by=${caller}`,
        )
      }
      return finishReadSession(loaded, events, caller, start, loadMs, 'repair', decodeThisCall, opened)
    }

    Object.defineProperty(queryProto, 'readSession', {
      value: readSession,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    // 独立槽位：避免与 profile.js:2033 decode throw 的 F17BC1 撞 5 位渲染码。
    diag('QUERYFAST-ARMED readSession rev=' + QUERY_FAST_REV + ' (single load, shared frozen events; repairMemo=1)') //#FSP:1903B
    // ---- `by=` 的确定取值（issue #12）----
    //
    // 「谁在读会话」在 `fast-load` / `profile` 那边曾经只在**壳开且慢过阈值**时才有值（
    // `PROFILE-OPEN ... by=unknown`）。本文件这里把**本安装期自己**的归属固定写进日志：
    // `readSession` 一旦被调，调用方链就立刻可见，不依赖壳开关、不依赖 200 ms 阈值；
    // 且 `callerOf` 不会再返回 `unknown`（见该函数的注释）。
    diag( //#FSP:1929D
      'QUERYFAST-OPEN-BY readSession'
      + ` by=${callerOf(['dsh-session-query', 'dsh-api-session-controller', 'dsh-typert'])}`
      + '（本安装期最近一次 readSession 的调用方；`PROFILE-OPEN` 的 by= 走 profile 的采样策略）',
    )

    // 每分钟汇总一次：共享/克隆比例是判断补丁是否生效的唯一可靠指标。
    const sessionTimer = setInterval(() => {
      if (stats.calls === 0) return
      diag( //#FSP:1946F
        `READSESSION-STAT calls=${stats.calls}`
        + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`
        + ` repairChunks=${stats.bodyRepairChunks} repairEvents=${stats.bodyRepairEvents}`
        + ` repairOverrides=${stats.repairOverrides} repairFullCopy=${stats.repairFullCopy} contractArrays=${stats.contractArrays}`
        + ` avg=${(stats.costMs / stats.calls).toFixed(0)}ms`,
      )
      stats.calls = 0
      stats.sharedEvents = 0
      stats.clonedEvents = 0
      stats.bodyRepairChunks = 0
      stats.bodyRepairEvents = 0
      stats.repairOverrides = 0
      stats.repairFullCopy = 0
      stats.contractArrays = 0
      stats.costMs = 0
    }, 60_000)
    if (typeof sessionTimer.unref === 'function') sessionTimer.unref()

    function restoreReadSession() {
      clearInterval(sessionTimer)
      if (queryProto.readSession !== readSession) return
      Object.defineProperty(queryProto, 'readSession', {
        value: originalReadSession,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete queryProto[PATCHED]
    }
    // 必须把还原函数挂到原型上：安装时上面的 `queryProto[PATCHED]` 就是靠它摘旧补丁。
    // 旧版只读只删不写，于是热重载时二次安装读不到上一个还原函数，
    // 旧包装连同它的 `sessionTimer` 一起泄漏（每重载一次多一个 60s 定时器）。
    queryProto[PATCHED] = restoreReadSession
    restores.push(restoreReadSession)
  }

  // ---- 二、persistence.list：推模型缓存（脏标记 + 兜底上限） ----
  //
  // 旧版是 15 秒 TTL，但调用方每 15 分钟才列一次表，TTL 永远撞不上
  // （实测 `cacheHits=0` 恒为 0，每次稳定付 1.27~1.38 秒）。
  // 现在改成推模型：根目录装 fs.watch，任何变化置脏；不脏就直接返回缓存，
  // 命中时完全不碰文件系统。
  const LIST_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastList')
  const listProto = prototypeWith(persistence, 'list')
  if (listProto === undefined) {
    diag('QUERYFAST-SKIP persistence.list-not-found') //#FSP:19CA7
  } else {
    const prevList = listProto[LIST_PATCHED]
    if (typeof prevList === 'function') {
      try {
        prevList()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }
    const originalList = listProto.list
    let cached
    let cachedAt = 0
    let cachedGeneration = -1
    let hits = 0
    let calls = 0
    let costMs = 0
    let invalidations = 0
    /** 因 revision 不符（内容已写）而作废列表缓存的次数；进 `QUERYFAST list` 汇总行。 */
    let revisionsStale = 0

    // 根目录由宿主实例提供；拿不到就退回「永远置脏」，等价于不做缓存。
    const root = typeof persistence?.root === 'string' ? persistence.root : undefined
    /**
     * 缓存里每条快照的 `revision`（= 宿主 `stat` 同源的 fileRevision：dev:ino:size:mtimeNs:ctimeNs）。
     *
     * 推模型只监听目录结构，**看不见文件内容写入**；而 `SessionObservationReader` 把
     * `stat.revision` 当成「日志没变」的证据（observation.ts:232-244）——列表里的
     * revision 若是 append 之前的旧值，命中就会把「内容已新增」判成「未变」（R4，2026-12-13）。
     *
     * 所以命中前必须**逐条校验**：只要有一个文件的 revision 变了，整份缓存作废。
     * 校验本身用 `stat`（宿主对**现存会话**只 `findLog` + `readGenerationHeader` + 一次
     * `fs.stat`，不解压事件区），与 `persistence.stat()` 同一步序；`list()` 里还有
     * **未落盘 pending** 条目（没有 location），这部分哈希不到，见 `cacheStampOf`。
     */
    let cachedRevisionKeys = null
    let cachedRevisions = 0
    /** @type {{ generation: Function, isDirty: Function, markClean: Function, close: Function, available: boolean }} */
    let watcherState = {
      generation: () => 0,
      isDirty: () => true,
      markClean: () => {},
      close: () => {},
      available: false,
    }
    if (root !== undefined) {
      watcherState = installDirtyWatcher(root, (error) => {
        invalidations += 1
        // 监听器出问题只记一次，后续靠「永远置脏」兜住正确性。
        if (invalidations === 1) {
          diag(`LIST-WATCH-ERROR ${String(error)}（列表缓存退化为每次实时计算）`) //#FSP:1A5AC
        }
      })
    }
    if (watcherState.available) {
      diag(`QUERYFAST-ARMED persistence.list (push-model watch root=${root === undefined ? '-' : 'ok'})`) //#FSP:1A651
    } else {
      diag('QUERYFAST-ARMED persistence.list (push-model unavailable, no cache)') //#FSP:1A6D5
    }

    async function list(options) {
      const signal = options?.signal
      // 取消语义先照原样传达：已取消的调用绝不能拿到缓存结果。
      signal?.throwIfAborted()
      const now = Date.now()
      let fresh = cached !== undefined
        && !watcherState.isDirty()
        && now - cachedAt < LIST_FINGERPRINT_MAX_AGE_MS
      // ## 内容新鲜度校验（R4，2026-12-13）
      //
      // 脏标记只认成员变化（文件 append 不算），所以「成员没变但内容写了」时
      // 缓存仍是「不脏」的。宿主的 revision 判定（observation.ts:232-244）拿到的
      // 就是这份陈旧的 revision ⇒ 把 append 后的会话误判成「日志未变」。
      // 这里在**命中前**用 `stat(id)` 逐条核对（成本 = 每会话一次 header 读 + 一次
      // fs.stat，与旧 list 内那一步同量；只解析 header 帧、不解压事件区）。
      // 任一不符 ⇒ 当 miss：继续走下面的实时 `list()`，**不缩短 TTL**。
      if (fresh) {
        const verdict = await revisionsStillMatch(persistence, cached, signal === undefined ? undefined : { signal })
        if (verdict.fresh !== true) {
          revisionsStale += 1
          if (revisionsStale === 1) {
            diag( //#FSP:1AC35
              `LIST-CACHE-STALE reason=${verdict.stale} checked=${verdict.checked}`
              + '（列表缓存里的 revision 与磁盘不符：作废重列，不缩短 TTL）',
            )
          }
          cached = undefined
          cachedAt = 0
          fresh = false
        }
      }
      if (fresh) {
        hits += 1
        return Array.isArray(cached) ? cached.slice() : cached
      }

      calls += 1
      const caller = callerOf([
        'dsh-session-query',
        'dsh-api-session-controller',
        'dsh-typert',
        'dsh-session-persistence',
      ])
      const seenGeneration = watcherState.generation()
      const start = Date.now()
      // 传 undefined 而非 options：缓存值是共享的，不能让某个调用方的
      // signal 取消掉整份计算；各调用方在自己的 await 之后各自检查取消。
      const result = await originalList.call(this, undefined)
      const cost = Date.now() - start
      costMs += cost
      listStats.calls += 1
      listStats.costMs += cost
      if (cost >= LIST_SLOW_MS) {
        diag( //#FSP:1B08D
          `LIST-SLOW persistence.list ${cost}ms`
          + ` sessions=${Array.isArray(result) ? result.length : '-'}`
          + ` by=${caller}`,
        )
      }
      // 只在「世代未倒退且监听器有效」时替换缓存：
      //   - 一次迟到的旧计算（seenGeneration < cachedGeneration）绝不能覆盖更新的结果；
      //   - 世代相等时要照常刷新 `cachedAt`：超过 LIST_FINGERPRINT_MAX_AGE_MS 的
      //     兜底重算里 generation 并未变化（期间没有 rename 事件），旧条件
      //     `seenGeneration > cachedGeneration` 会判 false，导致 cachedAt 永不刷新，
      //     此后每次 list() 都穿透缓存直到下一次 rename。
      //   - `generation()` 在监听器失效/出错时返回 -1，必须用 `>= 0` 与
      //     `available` 双重挡住，否则会把「永久脏」的无效世代当成可缓存。
      if (watcherState.available && seenGeneration >= 0 && seenGeneration >= cachedGeneration) {
        cached = result
        cachedAt = Date.now()
        cachedGeneration = seenGeneration
        watcherState.markClean(seenGeneration)
      }
      signal?.throwIfAborted()
      return Array.isArray(result) ? result.slice() : result
    }

    Object.defineProperty(listProto, 'list', {
      value: list,
      writable: true,
      configurable: true,
      enumerable: false,
    })

    const timer = setInterval(() => {
      const ledgerIdle = decodeLedger.statOnlyOpens === 0
        && decodeLedger.fullDecodeOpens === 0
        && decodeLedger.statMissing === 0
        && decodeLedger.statThrew === 0
        && decodeLedger.warmLoads === 0
      if (hits === 0 && calls === 0 && ledgerIdle) return
      diag( //#FSP:1B75D
        `QUERYFAST list calls=${calls} cacheHits=${hits} sumCost=${costMs}ms`
        + ` invalidationErrors=${invalidations} revisionStale=${revisionsStale}`,
      )
      // ---- R12：解码归属汇总（issue #12 的回归判据）----
      //
      // `statOnly` : 只为 header/revision 做的零事件解码（本次安装期累计）；
      // `fullDecode`: 为拿 events 真付了整份解码的次数 + 总毫秒（冷 load / 盘上原文）；
      // `warm`      : 命中宿主 store 的 load（零解码）；
      // `statMiss` / `statThrew`：记账没拿到 revision 的那几次（判据不完整必须可见）。
      //
      // 判读：`LUNA-*` 无关；**首屏快路径生效** ⇔ 同一 `revision` 下 `fullDecode` 不再随
      // `statOnly` 线性增长；`fullDecode` 若仍按 44–47 s 的节奏增长，说明冷 load 仍在整份重解。
      diag( //#FSP:1BAE8
        `QUERYFAST decode statOnly=${decodeLedger.statOnlyOpens}`
        + ` fullDecode=${decodeLedger.fullDecodeOpens}`
        + ` warm=${decodeLedger.warmLoads}`
        + ` statMiss=${decodeLedger.statMissing + decodeLedger.statThrew}`
        + ` statMs=${decodeLedger.statOnlyMs.toFixed(0)} fullMs=${decodeLedger.fullDecodeMs.toFixed(0)}`
        + ` lastFullRevision=${decodeLedger.lastFullRevision === '' ? '-' : decodeLedger.lastFullRevision.slice(0, 16)}`,
      )
      // 汇总行即窗口边界：清零后下一行只反映**新窗口**（累计值由 lastFullRevision 串起来）。
      decodeLedger.statOnlyOpens = 0
      decodeLedger.fullDecodeOpens = 0
      decodeLedger.warmLoads = 0
      decodeLedger.statMissing = 0
      decodeLedger.statThrew = 0
      decodeLedger.statOnlyMs = 0
      decodeLedger.fullDecodeMs = 0
      hits = 0
      calls = 0
      costMs = 0
    }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()

    function restoreList() {
      clearInterval(timer)
      watcherState.close()
      if (listProto.list !== list) return
      Object.defineProperty(listProto, 'list', {
        value: originalList,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete listProto[LIST_PATCHED]
      cached = undefined
      cachedGeneration = -1
    }
    listProto[LIST_PATCHED] = restoreList
    restores.push(restoreList)
  }

  // ---- 三、listSessions 分段计时：14.5 秒到底花在哪 ----
  const LIST_SESSIONS_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastListSessions')
  const listSessionsProto = prototypeWith(sessionQuery, 'listSessions')
  if (listSessionsProto !== undefined && typeof listSessionsProto.listSessions === 'function') {
    const prevListSessions = listSessionsProto[LIST_SESSIONS_PATCHED]
    if (typeof prevListSessions === 'function') {
      try {
        prevListSessions()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }
    const originalListSessions = listSessionsProto.listSessions

    async function listSessions(signal) {
      const startTotal = nowMs()
      const callsBefore = listStats.calls
      const costBefore = listStats.costMs
      const result = await originalListSessions.call(this, signal)
      const total = nowMs() - startTotal
      if (total < LIST_SLOW_MS) return result
      // 列表本身的净耗时：总耗时减掉它，剩下的就是克隆 + 排序 + 等主线程。
      const listCost = listStats.costMs - costBefore
      const listCalls = listStats.calls - callsBefore
      void callsBefore
      const count = Array.isArray(result) ? result.length : 0
      diag( //#FSP:1C584
        `LIST-SESSIONS total=${total.toFixed(0)}ms`
        + ` listCalls=${listCalls} listCost=${listCost.toFixed(0)}ms`
        + ` clone+sort=${Math.max(0, total - listCost).toFixed(0)}ms`
        + ` sessions=${count}`,
      )
      return result
    }

    Object.defineProperty(listSessionsProto, 'listSessions', {
      value: listSessions,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    diag('LIST-SESSIONS-ARMED listSessions') //#FSP:1C748

    function restoreListSessions() {
      if (listSessionsProto.listSessions !== listSessions) return
      Object.defineProperty(listSessionsProto, 'listSessions', {
        value: originalListSessions,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete listSessionsProto[LIST_SESSIONS_PATCHED]
    }
    listSessionsProto[LIST_SESSIONS_PATCHED] = restoreListSessions
    restores.push(restoreListSessions)
  }

  // ---- 四、filterEvents：data shell 的唯一全量载荷消费者（批量真身，不逐 seq getter）----
  // 宿主 `SessionQueryEngine.filterEvents(sessionId, filters)` 内部 `_corpus.load` + 文本抽取；
  // 这里只在 data shell 且 events 仍为壳/lazy 时，先批量物化，再用一次强制 load 覆盖本调用。
  const FILTER_EVENTS_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastFilterEvents')
  const filterProto = prototypeWith(sessionQuery, 'filterEvents')
  if (filterProto !== undefined && typeof filterProto.filterEvents === 'function') {
    const prevFilter = filterProto[FILTER_EVENTS_PATCHED]
    if (typeof prevFilter === 'function') { try { prevFilter() } catch { /* ignore */ } }
    const originalFilterEvents = filterProto.filterEvents
    // 并发安全：**长期 wrapper + 活跃覆盖 map**（不嵌套临时替换 corpus.load）。
    // 覆盖存在时按 sessionId 返回批量真身；否则委托原 load；map 清空后恢复原函数身份。
    const FORCE_LOAD = Symbol.for('dsh.sessionFirstpaint.queryFastForcedLoad')
    function ensureCorpusOverrides(corpus) {
      let overrides = corpus[FORCE_LOAD]
      if (overrides !== undefined) return overrides
      overrides = new Map()
      const originalLoad = corpus.load
      const originalDesc = Object.getOwnPropertyDescriptor(corpus, 'load')
      const wrapper = async function loadWithOverrides(id, ...rest) {
        const forced = overrides.get(id)
        if (forced !== undefined) {
          // 宿主契约：load(id, signal) 必须先观察取消；forced 分支不能绕过 throwIfAborted。
          rest?.[0]?.throwIfAborted?.()
          return forced.loaded
        }
        return originalLoad.apply(this, [id, ...rest])
      }
      overrides.__release = () => {
        if (overrides.size !== 0) return
        if (corpus.load !== wrapper) return
        // 按原始属性归属恢复：自有→descriptor；原型→delete 回落（不留 own 阴影遮蔽热重载）。
        if (originalDesc !== undefined) Object.defineProperty(corpus, 'load', originalDesc)
        else { try { delete corpus.load } catch { /* ignore */ } }
        try { delete corpus[FORCE_LOAD] } catch { /* ignore */ }
      }
      Object.defineProperty(corpus, FORCE_LOAD, { value: overrides, configurable: true })
      corpus.load = wrapper
      return overrides
    }
    async function filterEventsReal(sessionId, filters) {
      let loaded
      try { loaded = await this._corpus?.load?.(sessionId) } catch { return originalFilterEvents.apply(this, [sessionId, filters]) }
      if (loaded === undefined) return originalFilterEvents.apply(this, [sessionId, filters])
      const total = typeof loaded.events?.length === 'number' ? loaded.events.length : 0
      // 非 dataShell：realEvents 用原 loaded（但仍通过 override 交给原实现，避免二次 load）。
      let realEvents = loaded.events
      if (isDataShellLoad(loaded) && !dataShellEventsAlreadyReal(loaded)) {
        // 宿主 `SessionQueryEngine` 自身不一定有 `_ctx`（其 `SessionCorpus` 有 `_ctx`，见
        // dsh-session-query/lib/index.js `var SessionCorpus = class { _ctx; ... }`）→ 逐级回退。
        // 红线：不先造完整 realEvents；交给宿主一个逐条按需的惰性视图。
        const liveSession = resolveDataShellSession(this, sessionId, total, 'filterEvents')
        realEvents = makeLazyEventsView({
          length: total,
          label: 'filter-events-data-shell',
          backing: 'disk',
          get: (index) => {
            const bulk = materializeDataShellRange(liveSession, { from: index, to: index + 1 })
            return bulk?.ok === true && Array.isArray(bulk.events) ? bulk.events[0] : loaded.events[index]
          },
        })
      }
      const corpus = this._corpus
      const overrides = ensureCorpusOverrides(corpus)
      const token = { loaded: { ...loaded, events: realEvents } }
      overrides.set(sessionId, token)
      try { return await originalFilterEvents.apply(this, [sessionId, filters]) } finally {
        if (overrides.get(sessionId) === token) overrides.delete(sessionId)
        overrides.__release()
      }
    }
    Object.defineProperty(filterProto, 'filterEvents', {
      value: filterEventsReal, writable: true, configurable: true, enumerable: false,
    })
    diag('FILTER-EVENTS-ARMED filterEvents(data-shell-bulk)') //#FSP:1DA6B
    function restoreFilterEvents() {
      if (filterProto.filterEvents !== filterEventsReal) return
      Object.defineProperty(filterProto, 'filterEvents', {
        value: originalFilterEvents, writable: true, configurable: true, enumerable: false,
      })
      delete filterProto[FILTER_EVENTS_PATCHED]
    }
    filterProto[FILTER_EVENTS_PATCHED] = restoreFilterEvents
    restores.push(restoreFilterEvents)

    // ---- readSurface（P1-1）：data shell 全量载荷消费者（与 filterEvents 同款 override）----
    // 宿主签名：`async readSurface(sessionId)`（dsh-session-query/lib/index.js:1222）；
    // 内部 `analyzeEventLog(...).currentSeqs.map(seq => snapshotSessionEvent(events[seq]))`，
    // 每个 surface 节点 structuredClone → lazy 壳 getter 会逐节点单条 rangeRead。
    const READ_SURFACE_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastReadSurface')
    const surfaceProto = prototypeWith(sessionQuery, 'readSurface')
    if (surfaceProto !== undefined && typeof surfaceProto.readSurface === 'function') {
      const prevSurface = surfaceProto[READ_SURFACE_PATCHED]
      if (typeof prevSurface === 'function') { try { prevSurface() } catch { /* ignore */ } }
      const originalReadSurface = surfaceProto.readSurface
      async function readSurfaceReal(sessionId) {
        let loaded
        try { loaded = await this._corpus?.load?.(sessionId) } catch { return originalReadSurface.apply(this, [sessionId]) }
        if (loaded === undefined) return originalReadSurface.apply(this, [sessionId])
        const total = typeof loaded.events?.length === 'number' ? loaded.events.length : 0
        let realEvents = loaded.events
        if (isDataShellLoad(loaded) && !dataShellEventsAlreadyReal(loaded)) {
          const liveSession = resolveDataShellSession(this, sessionId, total, 'readSurface')
          // ## B：先折壳信封拿 current surface seqs，只对这些 seq **逐个单点**物化
          //
          // 消费者矩阵：宿主 `readSurface` 只消费 `analyzeEventLog(...).currentSeqs`
          // 上的事件（`currentSeqs.map(seq => snapshotSessionEvent(events[seq]))`），
          // 其余事件不读。按用户红线：只读被请求的 seq（一次只读一个），**不做 gap
          // 合并小段**；任何失败都 fail-closed，**不回退全前缀、不重试全量**。
          const sparse = typeof surfaceSparseReads === 'function'
            ? await surfaceSparseReads(loaded.events, total, (from, to) => materializeDataShellRange(liveSession, { from, to }))
            : { ok: false, reason: 'sparse-unavailable', calls: 0, path: 'none' }
          if (sparse.ok !== true) {
            SURFACE_SPARSE_STATS.sparseFailures += 1
            diag( //#FSP:1E57C
              'READ-SURFACE-SPARSE-FAIL id=' + shortId(sessionId) + ' total=' + total
              + ' reason=' + String(sparse.reason ?? 'unknown')
              + ' at=lib/query-fast.js:readSurfaceReal（fail-closed：拒绝全前缀回退）',
            )
            throw new ExportBodyError(QUERY_CODE.BODY_UNREPAIRABLE, { //#FSP:1E6A1
              id: shortId(sessionId), count: total,
              note: 'readSurface 稀疏物化失败（拒绝全前缀回退）:' + String(sparse.reason ?? 'bad-result'),
            })
          }
          SURFACE_SPARSE_STATS.sparseCalls += 1
          SURFACE_SPARSE_STATS.sparseRangeCalls += sparse.calls
          SURFACE_SPARSE_STATS.sparseSeqs += sparse.realBySeq.size
          if (sparse.path === 'fold-surface') SURFACE_SPARSE_STATS.foldHost += 1
          else if (sparse.path === 'project-fold') SURFACE_SPARSE_STATS.foldFallback += 1
          // 红线：不构造 total 条满载 rows；惰性视图只在宿主实际访问某 seq 时
          // 返回 surface 真身或原壳信封（不预构造消费者不读的条目）。
          realEvents = makeLazyEventsView({
            length: total,
            label: 'read-surface-data-shell',
            backing: 'disk',
            get: (index) => {
              const real = sparse.realBySeq.get(index)
              return real === undefined ? loaded.events[index] : real
            },
          })
          diag( //#FSP:1EB28
            'READ-SURFACE-SPARSE id=' + shortId(sessionId) + ' total=' + total
            + ' surface=' + sparse.realBySeq.size + ' singleReads=' + sparse.calls
            + ' path=' + sparse.path + ' at=lib/query-fast.js:readSurfaceReal',
          )
        }
        const overrides = ensureCorpusOverrides(this._corpus)
        const token = { loaded: { ...loaded, events: realEvents } }
        overrides.set(sessionId, token)
        try { return await originalReadSurface.apply(this, [sessionId]) } finally {
          if (overrides.get(sessionId) === token) overrides.delete(sessionId)
          overrides.__release()
        }
      }
      Object.defineProperty(surfaceProto, 'readSurface', {
        value: readSurfaceReal, writable: true, configurable: true, enumerable: false,
      })
      diag('READ-SURFACE-ARMED readSurface(data-shell 单点稀疏，fail-closed 不回退)') //#FSP:1EE62
      function restoreReadSurface() {
        if (surfaceProto.readSurface !== readSurfaceReal) return
        Object.defineProperty(surfaceProto, 'readSurface', {
          value: originalReadSurface, writable: true, configurable: true, enumerable: false,
        })
        delete surfaceProto[READ_SURFACE_PATCHED]
      }
      surfaceProto[READ_SURFACE_PATCHED] = restoreReadSurface
      restores.push(restoreReadSurface)
    }
  }
  return () => {
    // ## memo 生命周期（用户 P3）：stop 必须释放本实例的 repair memo 引用，
    // 否则最多 8 个会话的 repaired.events 会一直挂在模块级 `activeRepairMemo` 上
    // 直到重装/进程结束。多实例时只清自己：若 active 已指向新实例的 Map，保留新实例。
    try {
      repairMemoForStop?.clear()
    } catch { /* ignore */ }
    if (repairMemoForStop !== undefined && activeRepairMemo === repairMemoForStop) {
      activeRepairMemo = undefined
      repairMemoEvictions = 0
      repairMemoHugeSkips = 0
    }
    for (const restore of restores) {
      try {
        restore()
      } catch {
        // 还原失败不影响其它项。
      }
    }
  }
}
