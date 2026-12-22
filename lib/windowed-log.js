import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  PAYLOAD_SURFACE_CONTRACT_BROKEN,
  PAYLOAD_SURFACE_KNOWN_EMPTY,
  PAYLOAD_SURFACE_KNOWN_REAL,
  PAYLOAD_SURFACE_UNKNOWN,
  notePayloadUnjudged,
  isNonEmptyPayloadValue,
  isStrongShellEvidence,
  isWeakShellEvidence,
  payloadSurfaceOf,
  payloadValueAt,
  shellEvidenceOf,
  SHELL_MARKER_FIELD,
} from './shell-shape.js'

import { freezeStoredEvent, isEventFrozen, prototypeWith, shortId } from './utils.js'

/** `SFP-EXIT-UNJUDGED-REFUSED` 每进程只打一次（快照是高频路径）。 */
let exitUnjudgedRefusedLogged = false
/** `SFP-WRITE-DEGRADE-PREFIX-UNKNOWN` 每进程只打一次。 */
let writeDegradePrefixUnknownLogged = false

// ==================== A9：0.3.0 宿主符号（注入通道 + 共享计数） ====================
//
// 0.3.0 把 `foldSurface` / `pluginRecordOf` / `appendPluginRecord` 从
// @deepseek-ai/dsh-session 迁到 @deepseek-ai/dsh-session-store。本文件的
// `resolveHostSymbols` 已经取到它们；这里把结果**发布**到进程内符号表，
// 供 vendored 解码器（lib/vendor/persistence-jsonl.js）在运行时优先消费，
// 避免它继续从旧包 import 得到 undefined。
//
// 计数三分（宿主符号使用口径，窗口与 vendor 共享同一张表）：
//   used     = vendor 成功用了注入的 foldSurface
//   fallback = vendor 回落旧 `@deepseek-ai/dsh-session` 并成功取到
//   absent   = 两条都不可用（vendor 走「全部事件按真身保留」的降级路径，不崩）
const HOST_SYMBOLS_KEY = Symbol.for('dsh.sessionFirstpaint.hostSymbols')
const HOST_SYMBOLS_STATS_KEY = Symbol.for('dsh.sessionFirstpaint.hostSymbolsStats')

/** 取/建宿主符号共享计数表（跨热重载、跨模块单例）。 */
function hostSymbolsStatsTable() {
  const existing = globalThis[HOST_SYMBOLS_STATS_KEY]
  if (existing !== null && typeof existing === 'object' && typeof existing.hostSymbolsUsed === 'number') return existing
  const created = { hostSymbolsUsed: 0, hostSymbolsFallback: 0, hostSymbolsAbsent: 0, absentLogged: false }
  try { globalThis[HOST_SYMBOLS_STATS_KEY] = created } catch { /* 冻结 globalThis：退化为本模块可见 */ }
  return created
}

/** 宿主符号计数快照（诊断/探针用）。 @returns {{used:number, fallback:number, absent:number}} */
export function hostSymbolsStats() {
  const table = hostSymbolsStatsTable()
  return { hostSymbolsUsed: table.hostSymbolsUsed, hostSymbolsFallback: table.hostSymbolsFallback, hostSymbolsAbsent: table.hostSymbolsAbsent }
}

/**
 * 把 `resolveHostSymbols` 的结果发布到进程内符号表（vendor 的唯一注入口）。
 * 取不到 `foldSurface` 时打唯一码并计 absent —— vendor 会降级为「全真身」而非 TypeError。
 */
function publishHostSymbols(resolved, diagSink) {
  const sink = typeof diagSink === 'function' ? diagSink : () => {}
  const record = Object.freeze({
    source: resolved?.source ?? 'missing',
    foldSurface: typeof resolved?.foldSurface === 'function' ? resolved.foldSurface : undefined,
    pluginRecordOf: typeof resolved?.pluginRecordOf === 'function' ? resolved.pluginRecordOf : undefined,
    appendPluginRecord: typeof resolved?.appendPluginRecord === 'function' ? resolved.appendPluginRecord : undefined,
  })
  try { globalThis[HOST_SYMBOLS_KEY] = record } catch { /* 见上 */ }
  if (record.foldSurface !== undefined) {
    sink(`SFP-HOSTSYM-PUBLISHED source=${String(record.source)} names=foldSurface${record.pluginRecordOf === undefined ? '' : ',pluginRecordOf'}${record.appendPluginRecord === undefined ? '' : ',appendPluginRecord'} at=lib/windowed-log.js:publishHostSymbols`)
    return record
  }
  const table = hostSymbolsStatsTable()
  table.hostSymbolsAbsent += 1
  if (table.absentLogged !== true) {
    table.absentLogged = true
    sink('SFP-HOSTSYM-ABSENT where=install reason=no-foldSurface at=lib/windowed-log.js:publishHostSymbols（壳折面将回落旧 import；仍不可用则 vendor 降级为全真身，不崩）')
  }
  return record
}

/**
 * W-03（出口壳判定三态）：这条事件**契约上是否本来就没有载荷**（可安全放行）。
 *
 * 只读这一条事件的类型表与载荷位，**O(1)**；不扫描、不读盘、不进任何解码预算。
 * `unknown`（表外类型）**不放行** —— 由调用方记 `SFP-PAYLOAD-UNJUDGED` / `SFP-EXIT-UNJUDGED-REFUSED`。
 *
 * @param {object} event - 出口将要交付的事件（可能是壳）。
 * @returns {'known-empty' | 'known-real' | 'unknown' | 'contract-broken' | 'non-object'} 三态判定值。
 */
function exitPayloadVerdict(event) {
  if (event === null || typeof event !== 'object') return 'non-object'
  return payloadSurfaceOf(event)
}

import {
  COMPACT_MIN_EVENTS,
  DEFAULT_COMPACT_LRU_CAPACITY,
  compactRecordForId,
  compactRecordOfSession,
  compactWriteHint,
  isCompactLogContainer,
  isDenseEventContainer,
  registerCompactRecord,
  releaseCompactForId,
  unregisterCompactRecord,
} from './compact-view.js'
import { installTitleFast } from './title-fast.js'
import {
  isLazyEventsView,
  makeLazyEventsView,
  materializeRange,
  normalizeSliceBounds,
  viewStats,
} from './seq-view.js'

/**
 * 把"本次调用专用的临时数组"包成惰性视图（`Array.isArray === false`），不复制元素。
 *
 * ## 为什么这样不持有完整数组
 *
 * 视图只闭包 `{length, get}`；元素仍由传入的那份**本次调用专用**数组承载 ——
 * 它在快照返回后随调用方引用存活，但**我们不再额外持有一份**。
 * 之前的 `Object.freeze(out)` 只是冻结同一份数组，所以这里换成视图**净开销 ≈ 0**：
 * 不再多一份拷贝，还省掉 freeze 对后续访问的不可扩展惩罚。
 *
 * ## 边界（必须如实记录）
 *
 * 宿主若在 `snapshotEvents` 的返回值上做 `Array.isArray()` 判定，视图会判假。
 * 已知会这么做的是**导出/持久化**路径（它们要真数组，我们让它们走 `materializeRange`）；
 * 其余读取方都是按下标/迭代（视图支持 `length` / `[i]` / `Symbol.iterator` / `.at`）。
 *
 * @param {object[]} events - 本次调用专用数组。
 * @param {string} label - 视图标签（诊断用）。
 * @returns {object} 惰性视图；空数组时原样返回（避免空视图开销）。
 */
function asEventsView(events, label) {
  // 已经是视图（例如上游已包过一次）→ 原样返回，不叠两层。
  if (isLazyEventsView(events)) return events
  if (!Array.isArray(events) || events.length === 0) return events
  return makeLazyEventsView({
    length: events.length,
    label,
    // 入参是本次调用专用的内存数组 → 纯内存支承（当前无调用方，语义先行标对）。
    backing: 'memory',
    get: (index) => events[index],
  })
}


/**
 * **统一失效判据**（2026-12-14）：同长度替换内容时，只看 length 会返回过期数据。
 *
 * ## A3（2026-12-14）：**不引用闭包内 `stats`**
 *
 * 本函数在模块顶层，而 `stats` 定义在 `installWindowedLog` 内 —— 早先直接写
 * `stats.staleViaLengthOnly += 1` 会在模块作用域抛 ReferenceError。现在改为
 * **由调用方注入 `statsSink`**（可为 `undefined`），退化分支只计数、**永不抛**。
 *
 * 判据优先级（全部 O(1)，**不做全表扫描**）：
 *   1. 数组身份：`a === b` 恒等 → 同一份数据，可复用；身份不同 → 一律失效；
 *   2. revision：调用方拿到宿主 `stat.revision` 时一并比对；
 *   3. 首尾 seq 指纹：拿不到 revision 时校验首尾 seq 是否构成连续区间；
 *   4. 都拿不到 → 计 `staleViaLengthOnly`（理想恒 0）并**保守判失效**。
 *
 * @param {object[] | undefined} prev - 缓存/上次看到的数组。
 * @param {object[] | undefined} curr - 当前数组。
 * @param {number | undefined} prevRevision - 上次的 revision（可无）。
 * @param {number | undefined} currRevision - 当前的 revision（可无）。
 * @param {object | undefined} statsSink - 计数接收者（`stats` 对象；可 undefined）。
 * @returns {boolean} 是否可以**安全复用**。
 */
function sameSnapshotIdentity(prev, curr, prevRevision, currRevision, statsSink) {
  /** 退化计数（`statsSink` 拿不到就什么都不做，**绝不抛**）。 */
  const noteFallback = () => {
    if (statsSink !== null && typeof statsSink === 'object') {
      statsSink.staleViaLengthOnly = (statsSink.staleViaLengthOnly ?? 0) + 1
    }
  }
  if (prev === undefined || curr === undefined) return false
  if (prev !== curr) return false
  if (typeof prevRevision === 'number' && typeof currRevision === 'number') {
    return prevRevision === currRevision
  }
  const length = Array.isArray(curr) ? curr.length : (typeof curr?.length === 'number' ? curr.length : 0)
  if (length > 0) {
    const first = curr[0]
    const last = curr[length - 1]
    const firstSeq = typeof first?.seq === 'number' ? first.seq : undefined
    const lastSeq = typeof last?.seq === 'number' ? last.seq : undefined
    if (firstSeq === undefined || lastSeq === undefined) { noteFallback(); return false }
    if (lastSeq !== firstSeq + length - 1) { noteFallback(); return false }
    return true
  }
  noteFallback();
  return false
}
/**
 * 消费者意图（**显式**）：`tail` / `unknown`（`checkpoint`/`full` 均已退役）。
 *
 * 未显式传 `options.need` → `'unknown'`（调用方按 tail 处理并计数，**不许默认 full**）。
 * **A3**：不引用闭包内 `stats` —— 退役计数由 `statsSink` 注入，缺失时静默、绝不抛。
 *
 * @param {unknown} options - snapshotEvents 的第三参。
 * @param {object | undefined} statsSink - 计数接收者（可 undefined）。
 * @returns {'tail'|'unknown'} 消费者意图（`full` 已退役，外部传入同样降级为 tail）。
 */
function consumerNeedOf(options, statsSink) {
  const need = options !== null && typeof options === 'object' ? options.need : undefined
  if (need === 'checkpoint') {
    if (statsSink !== null && typeof statsSink === 'object') {
      statsSink.checkpointRetired = (statsSink.checkpointRetired ?? 0) + 1
    }
    return 'tail'
  }
  // ## A4：`full` 档退役（全树无 `need:'full'` 消费者）→ 安全降级为 tail 并计数。
  if (need === 'full') {
    if (statsSink !== null && typeof statsSink === 'object') {
      statsSink.fullRetired = (statsSink.fullRetired ?? 0) + 1
    }
    return 'tail'
  }
  if (need === 'tail') return 'tail'
  return 'unknown'
}

/** 事件里「跨克隆仍存活」的壳标记字段（与 shell-shape 的 shell-marker 判据同源）。 */
const DATA_DELEGATE_SHELL_MARK_FIELD = '__sfpShell'

/**
 * `data.events` 完整真身校验的增量缓存。
 *
 * 键 = `data.events` 数组身份（数组被替换则自动失效/回收）；值 =
 * `{ validated, failed }`。只存计数与失败下标，不存事件/数组。
 */
const dataEventsValidationCache = new WeakMap()

/**
 * 对一条 `data.events` 条目做**完整真身**判据（覆盖全部条目；不是抽样）。
 *
 * 硬壳判据（任一命中即不是真身）：
 *  - 非对象 / `seq !== index`（顺序错位）
 *  - `isSkeletonEvent`（进程内骨架标记）、`isShellMarked`（packed 壳 WeakSet）、
 *    `isSlimmedEvent`（瘦身标记）、`isMinimizedShellPayloadEvent`（最小化壳）、
 *    `SHELL_MINIMAL`（跨克隆 Symbol 标记）
 *  - `hasSyntheticId`（`skeleton-<seq>` 合成 id）
 *  - 强壳证据：非法 `time`（`time-zero`）、`data.__sfpShell === true`（`shell-marker`）、
 *    `assistant/message` 缺 `source.provider/model`（`source-missing-provider-model`）、
 *    `user/message`/`assistant/message` 形状缺失（`message-shape-missing`）。
 *
 * **不含弱证据**（`payload-emptied:*` / `message-shape-suspect`）：本仓已有 1,908 条
 * 合法空文本真身会产生 `payload-emptied:content[0].text`；把它当壳会把合法会话判 miss。
 * `data.events` 是宿主权威数组（插件从不改写它），只对「确定是壳」的情形 fail-closed。
 *
 * @param {unknown} event - 待判事件。
 * @param {number} index - 期望的 seq。
 * @returns {string | undefined} 失败原因（稳定分类码，不带下标）；undefined = 通过。
 */
export function dataEventShellReason(event, index) {
  if (event === null || typeof event !== 'object') return 'entry-not-object'
  if (event.seq !== index) return 'entry-seq-mismatch'
  if (isSkeletonEvent(event)) return 'entry-skeleton'
  if (isShellMarked(event)) return 'entry-shell-mark'
  if (isSlimmedEvent(event)) return 'entry-slimmed'
  if (isMinimizedShellPayloadEvent(event)) return 'entry-minimized-shell'
  if (event[SHELL_MINIMAL] === true) return 'entry-shell-minimal'
  if (hasSyntheticId(event)) return 'entry-synthetic-id'
  if (!isValidEventTime(event.time)) return 'entry-time-invalid'
  const data = event.data
  if (data !== null && typeof data === 'object' && data[DATA_DELEGATE_SHELL_MARK_FIELD] === true) {
    return 'entry-shell-marker'
  }
  // 强证据的剩余两类只可能来自 user/assistant 消息（与 shell-shape 的表一致）：
  // source-missing-provider-model / message-shape-missing。
  if (event.type === 'user/message' || event.type === 'assistant/message') {
    if (data === null || typeof data !== 'object' || Object.keys(data).length === 0
      || (!Object.hasOwn(data, 'message') && !Object.hasOwn(data, 'content'))) {
      return 'entry-message-shape-missing'
    }
    if (event.type === 'assistant/message') {
      const message = data.message
      const source = message !== null && typeof message === 'object' ? message.source : undefined
      const provider = source !== null && typeof source === 'object' ? source.provider : undefined
      const model = source !== null && typeof source === 'object' ? source.model : undefined
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        return 'entry-source-missing-provider-model'
      }
    }
  }
  return undefined
}

/**
 * F1：fork 首写放行判据（导出便于离线断言）。
 *
 * 背景：0.3.0 fork 首写 `persistBatch(..., isMaterialized=false, inherited)` 不经过 prepare，
 * 拿不到 create 的 `parentSource.sessionId`；但批次本身是**从 seq 0 开始、覆盖继承段的
 * 连续 seed**（inherited>0）。在这条形态上，弱证据的 known-real 载荷不等于壳；
 * 显式骨架/SHELL_SOURCE/强证据/unknown 载荷仍 fail-closed。
 */
export function forkFirstWriteAllowance({ events, isMaterialized, inheritedCount, ledgerSource, hasProvenSource }) {
  if (isMaterialized !== false) return false
  if (ledgerSource !== undefined) return false
  if (!Array.isArray(events) || events.length === 0) return false
  if (typeof inheritedCount !== 'number' || !Number.isSafeInteger(inheritedCount) || inheritedCount <= 0) return false
  if (events.length < inheritedCount) return false
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') return false
    if (event.seq !== index) return false
    if (event[SHELL_SOURCE] !== undefined) return false
    if (isShellMarked(event) || isSkeletonEvent(event)) return false
    const surface = payloadSurfaceOf(event)
    if (surface === PAYLOAD_SURFACE_UNKNOWN) {
      // F1：UNJUDGED_TYPES（表外类型）无法判载荷面，但 fork 首写有**显式父来源**
      // （persistence.create 捕获的 parentSource.sessionId）+ 连续 seed + 无壳标记/强证据，
      // 可以安全放行；没有父来源证明 → 仍 fail-closed。
      const unjudged = UNJUDGED_TYPES !== null && typeof UNJUDGED_TYPES === 'object'
        && Object.prototype.hasOwnProperty.call(UNJUDGED_TYPES, event.type)
      if (hasProvenSource !== true || !unjudged) return false
    }
    const evidence = shellEvidenceOf(event)
    if (evidence.some(isStrongShellEvidence)) return false
  }
  return true
}
/**
 * 完整校验 `data.events`（可增量；首次覆盖全部条目）。
 *
 *  - 数组身份变化 → 新缓存条目（WeakMap 自动回收）；
 *  - 长度变短（异常收缩）→ 从 0 重算；
 *  - 长度只增（正常 append）→ **只校验 `[validated, length)` 新增区间**；
 *  - 已缓存失败：每次先 O(1) 复核失败条目；若已修复/身份内容变化 → 从 0 重算；
 *  - 成功缓存还做 O(1) 首/尾哨兵复核，发现被就地改成壳 → 从 0 重算（不把可疑内容当命中）。
 *  - 宿主保证 `events` 深冻结且只 append；中段被外部就地替换不属于宿主不变量，
 *    若要强制重验可替换 `data.events` 数组（身份变化即重算）。
 *
 * @param {object[]} events - `data.events`。
 * @param {WeakMap | undefined} [validationCache] - 可注入的缓存（离线断言/隔离用）。
 * @returns {{ failure: { index: number, reason: string } | undefined, checked: number, full: boolean }}
 *   本次结果与校验工作量。
 */
export function validateDataEvents(events, validationCache) {
  const cache = validationCache instanceof WeakMap ? validationCache : dataEventsValidationCache
  let state = cache.get(events)
  if (state === undefined) {
    state = { validated: 0, failed: undefined }
    cache.set(events, state)
  }
  const length = events.length
  let checked = 0
  let full = false
  if (length < state.validated) {
    state.validated = 0
    state.failed = undefined
  }
  if (state.failed !== undefined) {
    const fail = state.failed
    if (fail.index >= length) {
      state.validated = 0
      state.failed = undefined
    } else {
      const again = dataEventShellReason(events[fail.index], fail.index)
      if (again === fail.reason) return { failure: fail, checked: 0, full: false }
      // 失败条目已被修复/替换 → 从头完整重算。
      state.validated = 0
      state.failed = undefined
    }
  }
  // O(1) 哨兵：成功缓存的首/尾已校验条目若被就地改成壳，立即丢弃缓存从头重算。
  if (state.validated > 0) {
    const sentinels = state.validated > 1 ? [0, state.validated - 1] : [0]
    for (const sentinel of sentinels) {
      if (sentinel < length && dataEventShellReason(events[sentinel], sentinel) !== undefined) {
        state.validated = 0
        state.failed = undefined
        break
      }
    }
  }
  if (state.validated === 0) full = length > 0
  for (let index = state.validated; index < length; index += 1) {
    checked += 1
    const reason = dataEventShellReason(events[index], index)
    if (reason !== undefined) {
      state.failed = { index, reason }
      state.validated = index
      return { failure: state.failed, checked, full }
    }
  }
  state.validated = length
  return { failure: undefined, checked, full }
}

/**
 * 0.3.0 packed 会话的 `snapshotEvents` **data 委托**判据（导出，供包装与离线断言共用）。
 *
 * ## 事实（0.3.0 `dsh-session-store`）
 *
 * 活 Session 的 `session.data.events` 始终是**完整真身数组**；`Session.log` 只是同一批
 * 事件对象的引用数组（`session-store/lib/index.js:910-918`：log 与 data 每次 append 都 push）。
 * packed 只把 `session.log` 换成容器，**从未清 `data.events`**。所以 `snapshotEvents`
 * 直接委托 `data` 即：零盘读、返回真身、与关闭插件时的宿主语义逐字一致
 * （全量同一 frozen 缓存 / 区间 frozen slice / 越界夹紧）。
 *
 * 判据（任一不满足返回 miss + reason，调用方计数/首次码后走既有 packed 路径，绝不静默）：
 *  - packed 记录存在且未 switched；无窗口状态（windowed 会话不动）；
 *  - `data.events` 为真数组，长度与 `session.log.length`/`session.seq` 对齐；
 *  - **完整真身校验**（非抽样）：见 {@link dataEventShellReason} / {@link validateDataEvents}；
 *    首次校验全部条目，之后按数组身份+长度增量校验新增区间；
 *  - 取**原型**上的 `snapshotEvents`（fast-restore 可能在实例上覆盖为 seed 版本；
 *    覆盖版返回种子/克隆而不是 `data.events` 全量真身，必须绕开）。
 *
 * @param {object} session - 宿主 Session 实例（需有 data/log/seq）。
 * @param {object | undefined} record - 该会话的 packed 记录（`compactRecordOfSession/ById`）。
 * @param {{ stateOf?: Function, stateOfById?: Function, stats?: Record<string, number>, validationCache?: WeakMap }} [stateFns]
 *   窗口状态探测 / 计数接收者 / 校验缓存（均可无）。
 * @returns {{ verdict: 'hit', reason: '', data: object, snapshot: Function, events: object[] }
 *   | { verdict: 'miss', reason: string, index?: number }} 判定。
 */
export function snapshotDataDelegateOf(session, record, stateFns = {}) {
  const miss = (reason, index) => (index === undefined
    ? { verdict: 'miss', reason }
    : { verdict: 'miss', reason, index })
  if (session === null || typeof session !== 'object') return miss('no-session')
  if (record === undefined || record === null) return miss('no-record')
  if (record.switched === true) return miss('switched')
  if (typeof record.store?.isPayload !== 'function') return miss('not-packed')
  try {
    if (typeof stateFns.stateOf === 'function' && stateFns.stateOf(session) !== undefined) return miss('windowed')
    if (typeof stateFns.stateOfById === 'function' && stateFns.stateOfById(session) !== undefined) return miss('windowed-by-id')
  } catch {
    return miss('state-throw')
  }
  const data = session.data
  if (data === null || typeof data !== 'object') return miss('data-missing')
  const events = data.events
  if (!Array.isArray(events)) return miss('data-events-not-array')
  const log = session.log
  const logLength = typeof log?.length === 'number' ? log.length : undefined
  if (logLength === undefined || events.length !== logLength) return miss('length-mismatch')
  const seq = typeof session.seq === 'number' ? session.seq : undefined
  if (seq !== undefined && seq !== events.length) return miss('seq-mismatch')
  // N2：data shell 已安装 → 不做整段 skeleton 校验（第一条就是壳，validate 会恒 miss）；
  // 交给 data 自己的 snapshotEvents（from>0 已 materialize 真数组）。
  if (data[DATA_SHELL_STATE] !== undefined) {
    if (typeof data.snapshotEvents !== 'function') return miss('data-shell-no-snapshot')
    const statsSinkShell = stateFns.stats
    if (statsSinkShell !== null && typeof statsSinkShell === 'object') {
      statsSinkShell.snapshotDataDelegateDataShellHits = (statsSinkShell.snapshotDataDelegateDataShellHits ?? 0) + 1
    }
    return { verdict: 'hit', reason: 'data-shell', data, snapshot: data.snapshotEvents.bind(data), events, dataShell: true }
  }
  const proto = Object.getPrototypeOf(data)
  const snapshot = proto !== null && typeof proto?.snapshotEvents === 'function'
    ? proto.snapshotEvents
    : (Object.hasOwn(data, 'snapshotEvents') ? undefined : data.snapshotEvents)
  if (typeof snapshot !== 'function') return miss('no-proto-snapshot')
  const validation = validateDataEvents(events, stateFns.validationCache)
  const statsSink = stateFns.stats
  if (statsSink !== null && typeof statsSink === 'object') {
    if (validation.checked > 0) {
      statsSink.snapshotDataDelegateValidatedEvents = (statsSink.snapshotDataDelegateValidatedEvents ?? 0) + validation.checked
      if (validation.full) statsSink.snapshotDataDelegateFullScans = (statsSink.snapshotDataDelegateFullScans ?? 0) + 1
      else statsSink.snapshotDataDelegateIncrementalScans = (statsSink.snapshotDataDelegateIncrementalScans ?? 0) + 1
    }
  }
  if (validation.failure !== undefined) {
    return miss(validation.failure.reason, validation.failure.index)
  }
  return { verdict: 'hit', reason: '', data, snapshot, events }
}

import {
  SHELL_MARKER,
  ShellSidecar,
  materializedSetOf,
  packedShellStats,
  shellEventAt,
} from './packed-shell.js'
/**
 * 「本进程标记过的 packed 壳」判据（`packed-shell.js` 的 `SHELL_MARKS` WeakSet）。
 *
 * ## 为什么是本文件自带一份，而不是从 `packed-shell.js` 导入（2026-12-13）
 *
 * `windowed-log.js` 的 `rehydrateSeed` 要认「packed 壳」（issue #10.1②），那个 WeakSet
 * 由 `packed-shell.js` 的 `applyShellMarker` 维护 —— **但它不导出**（主树这份
 * `packed-shell.js` 仍是 HEAD 版本，没有 `isShellMarked`）。而 `windowed-log.js`
 * 已经 `import './packed-shell.js'` 并在 **ESM 链接阶段**就执行 —— 在这里直接往同一个
 * 全局单例 WeakSet 里 add 是**安全且即时可见**的：`applyShellMarker` 之后调用
 * `add` 时，单例早已由本文件建好（模块求值顺序：本文件 → packed-shell 的求值
 * 只是导出绑定，不影响单例创建时机）。
 *
 * 不写自有键（那会让宿主 `snapshotJsonValue` 返回 undefined → fork 必崩）。
 */
const PACKED_SHELL_MARKS_KEY = Symbol.for('dsh.sessionFirstpaint.packedShellMarks')

/**
 * 宿主 `dsh-session-data` 的类登记键（**运行期**由载体写入，插件不 import 宿主包）。
 *
 * 载体（`index.js` / 适配层）若能拿到 `ArraySessionData` / `ReadonlyArraySessionData`，
 * 就写 `globalThis[SESSION_DATA_REGISTRY_KEY] = { ArraySessionData, ReadonlyArraySessionData }`。
 * 拿不到就**什么都不写** —— 本插件的视图补丁会 fail-open（`SFP-DATA-VIEW-UNAVAILABLE`），
 * 功能不受影响。这样 `windowed-log` 不必绑死具体包路径 / asar 结构。
 */
const SESSION_DATA_REGISTRY_KEY = Symbol.for('dsh.sessionFirstpaint.sessionDataClasses')

/**
 * **供载体调用的唯一入口**：把宿主 `dsh-session-data` 的两个类登记给本插件。
 *
 * 载体（`index.js` 或 0.3.0 适配层）拿到类后只需：
 *
 *     import { registerSessionDataClasses } from './lib/windowed-log.js'
 *     registerSessionDataClasses({ ArraySessionData, ReadonlyArraySessionData })
 *
 * 之后再 `installWindowedLog(...)` 就会自动装视图补丁。**不传、传错、传 null 一律安全**
 * （视图补丁 fail-open，功能不受影响）。
 *
 * @param {{ ArraySessionData?: Function, ReadonlyArraySessionData?: Function }} classes - 宿主类。
 * @returns {boolean} 是否登记成功（至少有一个可用的构造函数）。
 */
export function registerSessionDataClasses(classes) {
  try {
    const src = classes !== null && typeof classes === 'object' ? classes : {}
    const pick = (value) => (typeof value === 'function' ? value : undefined)
    const ArraySessionData = pick(src.ArraySessionData)
    const ReadonlyArraySessionData = pick(src.ReadonlyArraySessionData)
    if (ArraySessionData === undefined && ReadonlyArraySessionData === undefined) return false
    globalThis[SESSION_DATA_REGISTRY_KEY] = { ArraySessionData, ReadonlyArraySessionData }
    return true
  } catch {
    return false
  }
}
const PACKED_SHELL_MARKS = (() => {
  const existing = globalThis[PACKED_SHELL_MARKS_KEY]
  if (existing instanceof WeakSet) return existing
  const created = new WeakSet()
  try { globalThis[PACKED_SHELL_MARKS_KEY] = created } catch { /* 冻结的 globalThis：退化为本模块内可见 */ }
  return created
})()
/**
 * 这条事件是否被标记为本进程合成的 packed 壳。
 *
 * @param {unknown} event - 待判定事件。
 * @returns {boolean} 是壳为 true。
 */
function isShellMarked(event) {
  return event !== null && typeof event === 'object' && PACKED_SHELL_MARKS.has(event)
}
import { REQUIRED_PATHS_BY_TYPE, UNJUDGED_TYPES, isValidEventTime, requiresPayload, unshellableReasonOf } from './shell-contract.js'
import {
  isMinimizedShellPayloadEvent,
  shellSeedFingerprintOf,
  syncProgressLine,
} from './profile.js'
// P0-1：读元信息（truncated/clamped）—— 指数级契约见 lib/range-reader.js 的
// `rangeReadMetaOf` / `createRangeReader().lastReadMeta()`（同一份实现，无环依赖）。
import { rangeReadMetaOf } from './range-reader.js'

/**
 * 证据扫描的**调用次数**累计（仅用于诊断输出：真机怀疑逐事件证据扫描是 92 秒大头）。
 *
 * 只加计数，不参与任何判定；`rehydrateForWrite` 的 `WRITE-LOOP-DONE` 会带出本次增量。
 */
let evidenceCallCount = 0

/**
 * `hasUnwritableShape` 因 `shell-marker`（`data.__sfpShell`）硬否决的次数。
 *
 * 与 `evidenceCallCount` 一样**只加计数、不参与判定**；`__sfpShell` 绝不受
 * `allowLegacyStrong` 豁免（见该函数里的裁决注释）。
 */
let shellMarkerRejected = 0

/**
 * P0 溯源指纹的**模块级**计数与输出口。
 *
 * `sourceOfSeed` / `assertProvenanceFingerprintConsistency` / `seedFingerprintOf` 都是
 * **模块级**函数（这一段的缩进是历史遗留，它们并不在 `installWindowedLog` 闭包里），
 * 拿不到闭包里的 `stats` / `diag`。所以计数放模块级，`diag` 由 install 时注入
 * （{@link provenanceDiagSink}）；`stats` 对象上以 getter 形式暴露，汇总行照常可读。
 */
let provenanceLookupMissCount = 0
let provenanceFpMismatchCount = 0
/** install 时注入的诊断输出口（未 install 前为空操作）。 */
let provenanceDiagSink = () => {}

/**
 * P1：**补丁没挂上**的次数（模块级：`installWindowedLog` 里 `prepare` 原型都找不到时
 * `stats` 还没建出来，而那时恰恰是最需要记一笔的时刻）。
 *
 * `stats` 上以 getter `windowPatchMissing` 暴露，进 WINDOW 汇总行。
 */
let windowPatchMissingCount = 0

/** 一行**同步落盘**的进度（走 profile 的同一份实现/同一个日志文件；失败静默）。 */
function packedProgress(line) {
  try {
    syncProgressLine(line)
  } catch {
    // 观测失败不影响任何路径。
  }
}
import { createHybridContainer, INPLACE_ORIGINAL_SEQ, INPLACE_NEEDS_REAL } from './compact-container.js'
import { prefixShell, shellSidecarStats } from './shell-sidecar.js'
import {
  FULL_EVENT_TYPES,
  hasSyntheticId,
  isSkeletonEvent,
  isSlimmedEvent,
  markSkeleton,
  markSlimmed,
  provenanceOf,
  skeletonizeEvent,
  skeletonSourceOf,
  recordProvenance,
} from './slim-events.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.windowedLog.v3')

/**
 * 会话窗口状态（不可枚举，挂实例上）。
 *
 * 用 `Symbol.for` 而不是模块内 `Symbol`：热重载后新旧模块要认同一份状态，
 * 否则旧会话的窗口状态在新模块里查不到（和 `MARKERS` 是同一个理由）。
 * 顺带让 `test.mjs` / 探针能读到 `ranges`、`rangesBudget` 做硬上限断言。
 */
const STATE = Symbol.for('dsh.sessionFirstpaint.windowState')

/**
 * A-R8-1：投影缓存行里的「前缀被改写过」标记 key。
 *
 * 写成一条 `{ver:0, seq:0, val:{epoch}}` 的 checkpoint 行：`ver:0` 与任何
 * `stateVersion` 都不匹配，因此 `viewCheckpoint` / `restore` 会自然忽略它；
 * hydrate 闸门①只看这个 key 是否存在。下一次正常 checkpoint 整份替换 rows
 * 时会把它一起抹掉（自愈）。
 */
const PROJ_REWRITE_MARKER = '@prefixRewriteEpoch'

/**
 * 构造投影缓存行里的「前缀被改写过」标记行（A-R8-1）。
 *
 * `ver: 0` 与任何 `stateVersion` 都不匹配，所以 registry 的 `viewCheckpoint` /
 * `restore` 都会忽略这条行；hydrate 闸门只按 key 是否存在判拒。
 *
 * @param {number} epoch - 改写代数（单调递增，记录在 `val.epoch`）。
 * @returns {{ver: number, seq: number, val: {epoch: number}}} checkpoint 行形状。
 */
export function prefixRewriteMarkerRowOf(epoch) {
  return { ver: 0, seq: 0, val: { epoch: typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : 1 } }
}

/**
 * hydrate 闸门①的判定（A-R8-1）：内存两路代数 + **持久标记**取最大值。
 *
 * @param {object} input - 三路信号。
 * @param {number | undefined} input.storeEpoch - 列存 store 的 `columnsEpoch`（实例字段）。
 * @param {number | undefined} input.recordEpoch - `record.prefixRewriteEpoch`（内存）。
 * @param {object | undefined} input.persistedRows - projection cache 行（可能含持久标记）。
 * @returns {{epoch: number, persistedEpoch: number, rejected: boolean}} 判定结果。
 */
export function projectionRewriteGateOf({ storeEpoch, recordEpoch, persistedRows }) {
  const markerRow = persistedRows !== null && typeof persistedRows === 'object'
    ? persistedRows[PROJ_REWRITE_MARKER]
    : undefined
  const persistedEpoch = markerRow !== null && typeof markerRow === 'object'
    && typeof markerRow.val?.epoch === 'number'
    ? markerRow.val.epoch
    : 0
  const epoch = Math.max(
    typeof storeEpoch === 'number' ? storeEpoch : 0,
    typeof recordEpoch === 'number' ? recordEpoch : 0,
    persistedEpoch,
  )
  return { epoch, persistedEpoch, rejected: epoch > 0 }
}

/**
 * vendor / 本项目共用的「载荷已最小化成壳」标记（**非枚举 Symbol**）。
 *
 * ## 为什么必须是模块级常量 + 必须与别处同一拼写
 *
 * 拼写是 `dsh.sessionFirstpaint.shellMinimal`（驼峰 `firstpaint`），与
 * `lib/profile.js` 的 `SHELL_MINIMAL`、本文件 `markShellSeedSkeletons` 里的
 * `shellRefilled/shellMinimal` 判据**必须逐字一致**——`Symbol.for` 是按字符串
 * 注册表取值的，差一个连字符就是**两个不同的 Symbol**，`event[SHELL_MINIMAL] === true`
 * 会恒为 false，那条「读面节点内不许有壳」的检查等于从未生效。
 *
 * 早先这里（`surfaceInvariantOf` 内）写成了连字符版本且在函数内重新声明，
 * 于是既没生效、也没人发现。现在统一提到模块级，只此一处定义。
 */
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')

/** 低于这个事件数不窗口化（收益不足以抵消风险）。 */
const MIN_EVENTS = 3000

/**
 * 读取面 `[boundary, total)` **整段留真身**的字节预算（JSON 字节）。
 *
 * 读面是「随时可能被消费」的那一段（用户定案的边界规则），默认整段留真身：
 * 实测 `c6fe563f` 读面 6,210 条 = 11.41 MB JSON，代价远小于它省下的
 * 前缀骨架（94,502 条 × 226 B = 20 MB / 旧骨架 68 MB）。
 *
 * 超出预算时**才**允许把读面壳化（用户明示的唯一例外：「因内存压力必须壳化」），
 * 此时每个壳都必须能从磁盘物化；读路径拿不到真身会抛
 * `SHELL-DATA-UNMATERIALIZED`（fail-closed，不许回落宿主实现）。
 * 合成会话（surface 节点从 seq 0 起，boundary=0）就落在这条路径上。
 */
const WINDOW_SUFFIX_REAL_BUDGET_BYTES = 32 * 1024 * 1024

/** 读面字节估算的抽样条数（见 `estimateRangeBytes`）。 */
const SUFFIX_SAMPLE_EVENTS = 256

/**
 * 读面整段留真身的**条数上限**。
 *
 * 条数与字节数必须同时满足：真身事件在堆上是「对象头 + 字段槽 + 字符串」的
 * 放大版（实测约 1.8~2.1× JSON 字节），一条 assistant/message 可达数 KB。
 * 超过这个条数就按「内存压力例外」壳化（每个壳可物化，读路径保证拿回真身）。
 *
 * 取值依据：实测 `c6fe563f` 读面 6,210 条（真身 JSON 11.41 MB）留真身后
 * peakHeap 明显低于改前；再往上加（8k+）就把「首开」重新推回几百 MB。
 */
const WINDOW_SUFFIX_WARN_EVENTS = 8192

/**
 * packed 前缀按需取的**单条事件 LRU 上限**（≤64）。
 *
 * 红线（2026-12-14 终审）：**禁止块对齐全读**（旧实现每块 4096 条，为取一条 seq 读回整块）。
 * 现在只读**被请求的那一条** `[seq, seq+1)`；命中走本 LRU。
 * 顺序消费的代价由消费者承担（按 run 批量请求 / checkpoint），不在此处用块读掩盖。
 */
const PACKED_FETCH_LRU_EVENTS = 64

/**
 * 快照「合并区间读」的**最大间隙阈值**（相邻 needed seq 间隔 ≤ 此值就并进同一段）。
 *
 * ## 口径来源（离线基准 `%TEMP%\fp-gap-bench.mjs`，真实会话 `session-<redacted>` 100,975 条、
 * prefix 94,765、4,090 个必须真身的散落 seq，**真实 `rangeRead` 打真实文件**，
 * 每档跑 2 遍取后一遍）：
 *
 * | gap | runs | decoded | 实测 ms |
 * |-----|------|---------|---------|
 * | 32  | 686  | 24,221  | 19,551  |
 * | 64  | 348  | 39,614  | 11,938  |
 * | 128 | 142  | 58,098  | 7,568   |
 * | **192** | **76** | **68,276** | **6,667** |
 * | 256 | 38   | 76,833  | 5,999   |
 * | 384 | 15   | 83,627  | 5,964   |
 * | 512 | 6    | 87,474  | 6,604   |
 *
 * ## 选择理由（裁定 B：192）
 *
 * 实测耗时在 gap≥256 后**趋于平台**（6.0s → 5.96s，几乎不再降），而 gap=128→192
 * 仍能显著降 runs（142→76）且解码增量可接受；相对 gap=64：**耗时 11,938→6,667ms（−44.2%）**，
 * `decoded` 39,614→68,276（仍低于 70,000 上限）。
 * 核心结论：**耗时由 `runs`（`rangeRead` 调用次数）主导**，不是解码量。
 */
const SNAPSHOT_MERGE_GAP = 192

/**
 * I：一次完整快照里**合并读的总解码量上限**（条）。
 *
 * `boundedRuns` 只保证**单段** ≤4096 条，**聚合**从未封顶：真机 05:36 一次快照
 * 串行解压 **27,058 条 / 2,230 ms**（多段之和）。这里给整次快照一个硬上限：
 * 解码到 120,000 条即**按 seq 升序截断**，剩余 seq 不再批量解码 → 改为**惰性事件**
 * 放进 `out`（按需物化）+ 记入 `snapshotDecodePending` 待后续按需取。
 *
 * **绝不允许静默截断**：截断时打唯一码 `SFP-SNAPSHOT-DECODE-BUDGET`（一次）+ 
 * `stats.snapshotDecodeBudgetCapped` / `snapshotDecodeDeferred` 进 WINDOW 汇总行。
 */
const SNAPSHOT_DECODE_BUDGET = (() => {
  // 测试缝：`DSH_FIRSTPAINT_SNAPSHOT_DECODE_BUDGET` 只用于**离线探针**把预算压到很小
  // （否则必须造 >12 万条可壳化前缀的会话才能触发触顶）。生产不设，恒 120,000。
  const override = Number(process.env.DSH_FIRSTPAINT_SNAPSHOT_DECODE_BUDGET)
  return Number.isSafeInteger(override) && override > 0 ? override : 120_000
})()

/**
 * I 的**验证用测试缝**：`DSH_FIRSTPAINT_SNAPSHOT_FORCE_PENDING=1` 时，前缀里
 * `seq < prefixLength` 的槽位**跳过壳合成与惰性捷径**，一律进入 `pendingReal`。
 *
 * ## 为什么必须有它（否则预算路径永远不可验证）
 *
 * 真实数据下 `pendingReal` 几乎恒为 0：可壳化类型走 `columnShellOf`，不可壳化类型
 * 至少能造出惰性事件（`makeLazyEvent` 只要 type/time 两列）。于是"合并读总量封顶"
 * 这条路径在生产里**从未被触发过** —— 等于没有验证。
 *
 * 本开关**只影响分类分支**：进入 `pendingReal` 之后，预算内照常区间读、超预算仍照常
 * 用 `makeLazyEvent` 造惰性事件（不会被本开关吞掉）。默认关，生产行为逐字节不变。
 */
const SNAPSHOT_FORCE_PENDING = process.env.DSH_FIRSTPAINT_SNAPSHOT_FORCE_PENDING === '1'

/**
 * 「最近一次完整历史快照」缓存：`sessionId → { total, events }`，**最多 1 项**。
 *
 * 真机 v21：一次 resume 内同一会话被要求 **19 次** `[0,total)` 全量快照（内容完全相同），
 * 每次都要把不可壳化前缀逐条读盘（2,611ms × 19 = 47s）——纯重复计算。
 * 命中条件（只有三条，**无 TTL**）：同 `sessionId` + `from===0 && to===total`
 * + 缓存 total 与当前 total 相同；追加/变更必然改 total → 自动失效。
 */
const snapshotCache = new Map()
/**
 * `SFP-BLOCK-READ-STACK` 的每会话配额（最多 3 条；Map 有界 8 个会话）。
 *
 * 为什么需要：真机 22 条块读自动归因成了 `Object.when@index.js`（Cordis 的 promise 工具），
 * 这是**包装帧**——真实业务回调在 async 边界之外，光看 src 指不出来。这时把完整栈
 *（含 `Object.when`/`cordis` 包装帧）打出来一次，就能看到被包装的业务回调是谁。
 */
const blockReadStackDumps = new Map()

/**
 * 容器 `get`（数字键）的**调用者直方图**：每会话只记前 50 次，聚合成一行 diag。
 *
 * 用途：`fallback-audit` 结论是 `preStep → planState → cellFor → buildCell` 正常应命中
 * `registration.cells`，不该每 turn 重折；容器读取的调用者分布能直接看出是不是每次都在重折。
 */
const containerGetHistograms = new Map()

/** 栈里第一个「非本插件」帧，形如 `函数@文件:行`。 */
function callerSigOf() {
  try {
    const previousLimit = Error.stackTraceLimit
    Error.stackTraceLimit = 10
    let stack
    try {
      stack = new Error().stack
    } finally {
      Error.stackTraceLimit = previousLimit
    }
    if (typeof stack !== 'string') return 'unknown@?'
    for (const line of stack.split('\n')) {
      const text = line.trim()
      if (!text.startsWith('at ')) continue
      const body = text.slice(3)
      const open = body.indexOf('(')
      const filePart = open >= 0 ? body.slice(open + 1, body.lastIndexOf(')')) : body
      const fnPart = open >= 0 ? body.slice(0, open).trim() : ''
      if (filePart === '' || filePart.startsWith('node:')) continue
      if (filePart.includes('windowed-log.js')) continue
      if (filePart.includes('compact-container.js')) continue
      if (filePart.includes('packed-shell.js')) continue
      const m = /^(.*?):(\d+):(\d+)$/.exec(filePart)
      const fileRaw = m === null ? filePart : m[1]
      const lineNo = m === null ? '?' : m[2]
      const cleaned = fileRaw.replace(/^file:\/\/\//, '').replace(/^file:\/\//, '')
      const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
      const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned
      const fn = fnPart === '' ? 'anonymous' : fnPart.replace(/^async /, '')
      return `${fn}@${base}:${lineNo}`
    }
    return 'unknown@?'
  } catch {
    return 'unknown@?'
  }
}

/** Map → `k×count` 前 N 名。 */
function topCounts(map, limit) {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => `${key}×${count}`)
    .join(',')
}

/**
 * 记一次容器 `get`：总数 +1；每会话**前 50 次**累积直方图，第 50 次打一行汇总。
 *
 * @param {(line: string) => void} diagFn - 诊断输出。
 * @param {object} statsObj - 实例 stats（计 `containerGetCalls`）。
 * @param {string} sessionId - 会话 id。
 * @param {number} seq - 被读的 seq。
 * @param {unknown} event - 读到的事件（用于 type 直方图）。
 * @returns {void}
 */
function noteContainerGet(diagFn, statsObj, sessionId, seq, event) {
  statsObj.containerGetCalls += 1
  const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : '(unknown)'
  let hist = containerGetHistograms.get(key)
  if (hist === undefined) {
    hist = { n: 0, sigs: new Map(), types: new Map(), done: false }
    containerGetHistograms.set(key, hist)
    while (containerGetHistograms.size > 4) {
      const oldest = containerGetHistograms.keys().next().value
      if (oldest === undefined) break
      const dropped = containerGetHistograms.get(oldest)
      containerGetHistograms.delete(oldest)
      if (dropped !== undefined) dropped.sigs.clear(), dropped.types.clear()
    }
  }
  if (hist.done || hist.n >= 50) return
  hist.n += 1
  const sig = callerSigOf()
  hist.sigs.set(sig, (hist.sigs.get(sig) ?? 0) + 1)
  const type = typeof event?.type === 'string' ? event.type : '(none)'
  hist.types.set(type, (hist.types.get(type) ?? 0) + 1)
  if (hist.n === 50) {
    hist.done = true
    diagFn(
      `SFP-CONTAINER-GET-SIG id=${key.slice(0, 8)} n=50`
      + ` top=${topCounts(hist.sigs, 5)} types=${topCounts(hist.types, 5)}`,
    )
  }
}

/**
 * 本次 `snapshotEvents` 是否来自 projection 折叠（栈里出现 `dsh-session-projection`）。
 *
 * 观测用：`projectionFoldSnapshots` 若在每 turn 增长，说明 cell 没被缓存（或 session 每 turn 重建）。
 *
 * @returns {boolean} 是否来自 projection 折叠。
 */
function snapshotCameFromTitle() {
  try {
    const previousLimit = Error.stackTraceLimit
    Error.stackTraceLimit = 12
    let stack
    try { stack = new Error().stack } finally { Error.stackTraceLimit = previousLimit }
    return typeof stack === 'string' && stack.includes('dsh-session-title')
  } catch { return false }
}

function snapshotCameFromProjection() {
  try {
    const previousLimit = Error.stackTraceLimit
    Error.stackTraceLimit = 6
    let stack
    try {
      stack = new Error().stack
    } finally {
      Error.stackTraceLimit = previousLimit
    }
    return typeof stack === 'string' && stack.includes('dsh-session-projection')
  } catch {
    return false
  }
}
/** 块读原因标签（观测）：发起方在读取前设置，`RANGE src=packed-block:<原因>` 会带上它。 */
let packedFetchReason = 'other'

/**
 * 未标原因的块读：现场抓一次栈，解析真实调用者 → `packed-block:auto:<fn>@<file>`。
 *
 * 只在 `packedFetchReason === 'other'` 时调用（其它路径零额外开销）。
 * 解析要求：能吃 `file:///C:/…` 这种**带冒号**的路径（旧版 `[^():]+` 正则正是在这里失败，
 * 于是 48 条块读一直显示 `src=unknown`）。跳过 `range-reader.js` 与 `windowed-log.js`
 * 自身帧；解析不出来返回 `undefined`（调用方回落 `packed-block:other`），绝不抛。
 *
 * @returns {string | undefined} 形如 `packed-block:auto:fnName@fileName` 的标签。
 */
function autoBlockFetchSrc() {
  try {
    const stack = new Error().stack
    if (typeof stack !== 'string') return undefined
    for (const line of stack.split('\n')) {
      const text = line.trim()
      if (!text.startsWith('at ')) continue
      const body = text.slice(3)
      const open = body.indexOf('(')
      const filePart = open >= 0 ? body.slice(open + 1, body.lastIndexOf(')')) : body
      const fnPart = open >= 0 ? body.slice(0, open).trim() : ''
      if (filePart === '' || filePart.startsWith('node:')) continue
      if (filePart.includes('range-reader.js')) continue
      // 自身帧（fetchOne / 本文件任何函数）不是调用者。
      if (filePart.includes('windowed-log.js')) continue
      // 本插件自己的取数管道（容器 → sidecar 的按需取数）也不是"发起方"，继续往上找业务帧。
      if (filePart.includes('packed-shell.js')) continue
      if (filePart.includes('compact-container.js')) continue
      // `file:///C:/a/b.js:12:34` → 去掉 scheme 与行列，只留文件名（路径里的冒号不能当分隔）。
      const withoutScheme = filePart.replace(/^file:\/\/\//, '').replace(/^file:\/\//, '')
      const cleaned = withoutScheme.replace(/:\d+:\d+$/, '').replace(/:\d+$/, '')
      const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
      const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned
      const fn = fnPart === '' ? 'anonymous' : fnPart.replace(/^async /, '')
      if (base === '') return undefined
      return `packed-block:auto:${fn}@${base}`
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 抓一条**完整**调用栈（含 `Object.when` / `cordis` 包装帧），供 `SFP-BLOCK-READ-STACK` 用。
 *
 * 与 {@link autoBlockFetchSrc} 的区别：那个是为了给 `RANGE` 行一个**业务帧**标签，
 * 会跳过本插件的取数管道；这里相反——**不跳过任何包装帧**，只跳过
 * `range-reader.js`（读盘实现）与 `windowed-log.js`（本文件自身帧），
 * 这样 async 边界之外的业务回调（被 `Object.when` 包装的那个）能出现在栈里。
 *
 * @param {number} limit - 最多保留几帧。
 * @returns {string} `fn@file:line>fn@file:line…`；抓不到返回 `<unavailable>`。
 */
function blockReadStackFrames(limit) {
  try {
    const previousLimit = Error.stackTraceLimit
    Error.stackTraceLimit = 30
    let stack
    try {
      stack = new Error().stack
    } finally {
      Error.stackTraceLimit = previousLimit
    }
    if (typeof stack !== 'string') return '<unavailable>'
    const frames = []
    for (const line of stack.split('\n')) {
      const text = line.trim()
      if (!text.startsWith('at ')) continue
      const body = text.slice(3)
      const open = body.indexOf('(')
      const filePart = open >= 0 ? body.slice(open + 1, body.lastIndexOf(')')) : body
      const fnPart = open >= 0 ? body.slice(0, open).trim() : ''
      if (filePart === '' || filePart.startsWith('node:')) continue
      if (filePart.includes('range-reader.js')) continue
      if (filePart.includes('windowed-log.js')) continue
      // `file:///C:/a/b.js:12:34` / `C:\a\b.js:12:34`：从**尾部**剥行列，路径里的冒号不参与切分。
      const m = /^(.*?):(\d+):(\d+)$/.exec(filePart)
      const fileRaw = m === null ? filePart : m[1]
      const lineNo = m === null ? '?' : m[2]
      const cleaned = fileRaw.replace(/^file:\/\/\//, '').replace(/^file:\/\//, '')
      const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
      const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned
      if (base === '') continue
      const fn = fnPart === '' ? 'anonymous' : fnPart.replace(/^async /, '')
      frames.push(`${fn}@${base}:${lineNo}`)
      if (frames.length >= limit) break
    }
    return frames.length === 0 ? '<unavailable>' : frames.join('>')
  } catch {
    return '<unavailable>'
  }
}

/**
 * 打一条 `SFP-BLOCK-READ-STACK`（每会话最多 3 条，Map 有界 8 会话）。
 *
 * @param {(line: string) => void} diagFn - 所在实例的诊断输出函数（模块级函数拿不到闭包里的 diag）。
 * @param {string} sessionId - 会话 id（仅用于配额与诊断）。
 * @param {number} lo - 块起点 seq。
 * @param {number} hi - 块终点 seq（不含）。
 * @returns {void}
 */
function noteBlockReadStack(diagFn, sessionId, lo, hi) {
  const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : '(unknown)'
  const used = blockReadStackDumps.get(key) ?? 0
  if (used >= 3) return
  blockReadStackDumps.set(key, used + 1)
  while (blockReadStackDumps.size > 8) {
    const oldest = blockReadStackDumps.keys().next().value
    if (oldest === undefined) break
    blockReadStackDumps.delete(oldest)
  }
  diagFn(
    `SFP-BLOCK-READ-STACK id=${sessionId.slice(0, 8)} span=[${lo},${hi})`
    + ` frames=${blockReadStackFrames(8)}`,
  )
}

/**
 * `enabled === false` 是否已经打过「窗口化未启用」的日志（**每进程一次**）。
 *
 * 为什么需要：纯 packed 工作负载下，`PACKED-APPLY` 在 `enabled` 早退之前就已接管，
 * 之后永不进 window 路径 → `stats.checked` 恒 0；若连「窗口化被配置关掉了」都
 * 不打一行，线上就完全看不出「是配置关的」还是「插件没装/没触发」。
 */
let windowDisabledLogged = false

/**
 * 尾部（surface 之后）真身的**告警阈值**（不是上限）。
 *
 * 尾部不设上限是**稳妥性要求**：boundary 到 tailStart 之间一旦被壳化，用户看到的
 * 就是「最近消息不见了」——那是直接可见的数据缺失，不能用内存预算换。
 * `8192` 只用来提示「这个会话尾部异常长」，**不改变任何行为**（不降级、不转壳）。
 */

/**
 * 投影前缀异步预热的开关（**默认关闭**；只有显式 `DSH_FIRSTPAINT_PROJECTION_PREFIX=1` 才启用）。
 *
 * ## 为什么默认关闭（2026-12-09 定案，B 方案被证不可行后改 A）
 *
 * 本意是"首屏之后异步把前缀真身读回来，让投影折叠到真身"。`consumer-audit` 只读核实
 * 了宿主投影后确认**这条路在宿主管线上不成立**：
 *
 *   1. `sessionProjections.restore` 是**纯折叠函数**，重建 artifact 但**不安装 cell**；
 *   2. `hydrate` 对"同一末尾切点"直接短路（`complete` 判定），对"更早切点"用
 *      `observedSeq > row.seq` 跳过 —— **已建立的 cell 永不重算**；
 *   3. 要让它重算必须删 `registration.cells`（宿主内部 `WeakMap`），宿主**没有公开的
 *      invalidate/失效 API**；而 `sessionProjections` 也不在插件 `inject` 列表里。
 *
 * 也就是说：预热即使把真身读回来，也**只能惠及"尚未建立 projection cell"的会话**
 * （首次 `buildCell` 之前落地的那种），已经建过 cell 的会话拿不到任何收益。
 *
 * ## 结论
 *
 * 代码、计数、分批读、异步预热、有界短命缓存**全部保留**（将来宿主若提供 invalidate，
 * 可直接接线），但**默认不跑**：未设 `=1` 时零调度、零读盘、零行为变化。
 *
 * 顺带记：读盘代价 O(前缀) 且不设条数上限；缓存 ≤2 会话 / TTL 30s。
 */
const projectionPrefixEnabled = process.env.DSH_FIRSTPAINT_PROJECTION_PREFIX === '1'

/**
 * **设计说明（非 TODO）**：`snapshotEvents` 的前缀壳**不在内存里物化**。
 *
 * 前缀壳之所以是壳，就是因为它的真身已经为省内存被替换掉了（`tryWindow` 清槽）。
 * 内存里**没有**可用的真身副本（`compact-container.realAt` 对骨架事件返回
 * `undefined`），要物化只能读盘，代价 O(前缀)——正是 `.107` 那次 17 s 停摆的成因。
 *
 * 因此：完整历史请求里前缀**仍然交壳**（与改前一致）。投影读数的一致性由
 * 宿主侧或「读盘物化」方案另行决定，**本模块不做**，也不为此保留任何计数/上限。
 */

/**
 * 尾部「活跃窗」条数：只保证最近几条事件是真身。
 *
 * 其余真身需求由 `computeWindow` 的 keep 集（surface 节点等）与下面的
 * {@link WINDOW_KEEP_FLOOR_EVENTS} 覆盖；首屏与上翻分页都走磁盘范围读。
 */
export const WINDOW_ACTIVE_TAIL_EVENTS = 50

/**
 * 尾部真身的**下限**条数默认值（可用配置 `keepFloorEvents` 覆盖）。
 *
 * 取 300 = `historyPageEvents` 默认一页（一页内不需要读盘），首屏
 * `maxMessages: 80` 折合事件也在这个量级内。防止 surface 节点过少/为空时
 * 退化出首屏无正文这类新 bug。
 */

/**
 * **宿主运行态事件类型前缀**：这些事件被宿主从日志里 fold 出运行态
 * （`dsh-agent-loop` 的 `readState()` 只认 `agent/inbox/spliced`；`turn/`、`step/`
 * 提供 `data.turn` / `data.step` 状态机）。
 *
 * ## 单一来源
 *
 * 同一条规则在**两处**实现，任何一处漏掉都会让会话在恢复后 prompt 失败
 * （实测 `.107`：`invalid persisted inbox splice at session seq 6` → 宿主包成 `session/agent-busy`）：
 *
 * 1. 窗口化 keep 集：本文件 {@link computeWindow}（依据本常量）；
 * 2. 壳解码保真集：`lib/vendor/persistence-jsonl.js` 的 `needsFull`
 *    （那里的注释同样指向本常量）。
 *
 * **改这里必须同时改那里**（两处注释互相指回）。
 */
  const RUNTIME_STATE_TYPE_PREFIXES = Object.freeze(['agent/', 'turn/', 'step/'])

export const WINDOW_KEEP_FLOOR_EVENTS = 300

/**
 * 已扩窗、尚未收回的会话：`id` → `{ session, at }`。
 *
 * 强引用是刻意的：只有「还没收回」的会话才会在这里，收回/会话不再活时立即删除，
 * 因此不会把关闭的会话钉在堆里（区别于「给所有窗口化会话建登记表」）。
 */
  /**
   * 壳事件的**来源会话 id** 标记（vendor 解码器挂在每个事件上，非枚举）。
   *
   * create/fork 时 seed 来自源会话、目标会话磁盘上还没有 log：
   * 回补必须读**源**，否则读空 → 拒绝写盘（.107 `v2mat-45` bug）。
   */

/** 会话事件集的**克隆安全指纹**：只依赖 seq/type/time（structuredClone / snapshot 都保留）。 */
/**
 * 会话事件集的**克隆安全指纹**（读取侧；**格式 = 写入侧 vendor 的实现，逐字节相同**）。
 *
 * ## 格式（与 `lib/vendor/persistence-jsonl.js:shellSeedFingerprint` 完全一致）
 *
 *     `${事件数}|${sha1(首事件JSON前1KB + \0 + 末事件JSON前1KB).hex[:16]}|${9 个采样点 seq:type 逗号串}`
 *
 * ## 为什么必须带内容哈希（跨会话错源）
 *
 * 旧格式只有「事件数 + 9 个采样点 `seq:type`」：**fork 只继承前缀**时，源会话与
 * 另一条同形会话极易算出相同指纹 → 同一张账本表（`Symbol.for(
 * 'dsh.sessionFirstpaint.shellProvenanceFp')`）后来者覆盖前者 → create/fork 回补读到
 * **错源会话**（数据正确性事故）。vendor 侧已把首尾 ~1KB 内容哈希并入键，
 * 读取侧（本函数）**必须同步**，否则算出的 key 与写入侧不同 → 账本查不到 →
 * create/fork 的壳回补**静默降级**（这是本函数存在的唯一理由）。
 *
 * ## 逐字约束（改任何一处都必须两边同时改）
 *
 * - 采样点集合与顺序（`n <= 8` 全采样；否则 8 个点排序去重）；
 * - 分隔符：段间 `|`，哈希输入间 `\u0000`（**不是** `|`）；
 * - 哈希：`sha1`，utf8（`createHash().update(string)` 默认），hex 取**前 16 字节**；
 * - 内容签名：`JSON.stringify(event)` 后 `slice(0, 1024)`；stringify 抛错 → 空串。
 *
 * 一致性由 {@link assertProvenanceFingerprintConsistency} 在运行期实测（`SFP-PROVENANCE-FP-MISMATCH`）。
 *
 * @param {readonly object[]} events - 壳事件数组（可能已被 `slice` / 克隆）。
 * @returns {string} 指纹串；空输入返回空串。
 */
function seedFingerprintOf(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  const n = events.length
  const at = n <= 8
    ? Array.from({ length: n }, (_, i) => i)
    : [...new Set([0, 1, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 3, n - 2, n - 1])].sort((a, b) => a - b)
  const parts = []
  for (const i of at) {
    const e = events[i]
    parts.push(`${e?.seq ?? 'x'}:${e?.type ?? 'x'}`)
  }
  // 内容哈希：首尾事件各取 ~1KB（JSON 文本），不同内容 → 不同键（fork 前缀不再碰撞）。
  const contentSig = (event) => {
    try { return JSON.stringify(event).slice(0, 1024) } catch { return '' }
  }
  const digest = createHash('sha1')
    .update(contentSig(events[0]))
    .update('\u0000')
    .update(contentSig(events[n - 1]))
    .digest('hex')
    .slice(0, 16)
  return `${n}|${digest}|${parts.join(',')}`
}

/**
 * **旧格式**指纹（`事件数|采样点`，无内容哈希）——**只用于诊断**，绝不参与查表。
 *
 * 读写方版本错位时，账本里可能只有旧格式键；拿它做「表里到底有没有这份 seed 的条目」
 * 的探测，才能在 miss 的瞬间区分「真的没登记」与「登记了但格式对不上」。
 *
 * @param {readonly object[]} events - 壳事件数组。
 * @returns {string} 旧格式指纹串；空输入返回空串。
 */
function legacySeedFingerprintOf(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  const n = events.length
  const at = n <= 8
    ? Array.from({ length: n }, (_, i) => i)
    : [...new Set([0, 1, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 3, n - 2, n - 1])].sort((a, b) => a - b)
  const parts = []
  for (const i of at) {
    const e = events[i]
    parts.push(`${e?.seq ?? 'x'}:${e?.type ?? 'x'}`)
  }
  return `${n}|${parts.join(',')}`
}

  const PROVENANCE_FP_KEY = Symbol.for('dsh.sessionFirstpaint.shellProvenanceFp')
  /** 插件内记账：`target sessionId → 源 sessionId`（克隆安全，不依赖事件标记）。 */
  const sessionSource = new Map()
/** 冷读自足子会话：继承段已在子文件里；self source 合法，不受 ledger-self 防护限制。 */
const selfCompleteSessions = new Set()
  /** 按 target 取源 id。 */
  function sourceOfSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const mapped = sessionSource.get(sessionId)
    if (typeof mapped === 'string' && mapped !== '') return mapped
    return undefined
  }
  /** `SFP-PROVENANCE-FP-MISMATCH` 只打一次（计数每次都 +1，不刷屏）。 */
  let provenanceFpMismatchLogged = false
  /** `SFP-PROVENANCE-LOOKUP-MISS` 只打一次（计数每次都 +1，进 WINDOW 汇总行）。 */
  let provenanceLookupMissLogged = false
  /**
   * **读写侧指纹一致性断言**（同一 events 的两侧 key 必须相等）。
   *
   * 三份实现共用同一张账本表，格式必须逐字节相同：
   *   1. 写入侧 vendor `lib/vendor/persistence-jsonl.js:shellSeedFingerprint`（**模块私有，不导出**）；
   *   2. 读取侧本文件 {@link seedFingerprintOf}（已同步成内容哈希格式）；
   *   3. `lib/profile.js` 的 `shellSeedFingerprintOf`（导出，供离线比对）。
   *
   * vendor 那份拿不到函数引用，所以**只能实测**：账本命中 → 一致；账本里只剩旧格式键
   * （{@link legacySeedFingerprintOf}）或 profile 那份算出不同的串 → 判「格式错位」。
   * 错位时打唯一码 `SFP-PROVENANCE-FP-MISMATCH`（一次）+ 计数，绝不静默降级。
   *
   * @param {readonly object[]} events - seed 事件数组。
   * @param {string} fp - 读取侧算出的指纹。
   * @returns {void}
   */
  function assertProvenanceFingerprintConsistency(events, fp) {
    let legacyKey = ''
    let profileKey = ''
    try {
      legacyKey = legacySeedFingerprintOf(events)
    } catch {
      legacyKey = ''
    }
    try {
      profileKey = typeof shellSeedFingerprintOf === 'function' ? shellSeedFingerprintOf(events) : ''
    } catch {
      profileKey = ''
    }
    let legacyHit = false
    try {
      const table = globalThis[PROVENANCE_FP_KEY]
      legacyHit = legacyKey !== '' && table instanceof Map && table.has(legacyKey) && (fp === '' || !table.has(fp))
    } catch {
      legacyHit = false
    }
    const profileMismatch = profileKey !== '' && fp !== '' && profileKey !== fp
    if (!profileMismatch && !legacyHit) return
    provenanceFpMismatchCount += 1
    if (provenanceFpMismatchLogged) return
    provenanceFpMismatchLogged = true
    provenanceDiagSink(
      `SFP-PROVENANCE-FP-MISMATCH read=${fp.slice(0, 96)}`
      + ` profile=${profileKey === '' ? '(n/a)' : profileKey.slice(0, 96)}`
      + ` legacyInTable=${legacyHit ? 1 : 0}`
      + ' at=lib/windowed-log.js:assertProvenanceFingerprintConsistency'
      + '（读取侧指纹与写入侧/profile 侧不一致 → 账本查不到，create/fork 壳回补会静默降级）',
    )
  }
  /**
   * **测试缝 · 非公共 API**（P0 追溯指纹）。
   *
   * vendor 的写入侧实现 `shellSeedFingerprint` 是**模块私有、不导出**，所以"两侧 key 相等"
   * 只能离线比对。这里把三个纯函数 + 一致性断言 + 计数暴露给离线探针
   * （生产链路不引用：全仓 grep 只有探针/诊断脚本会用到）。
   *
   * 不变量：`readKeyOf(events) === profileKeyOf(events)`（profile.js 同步后）
   * 且 `readKeyOf` 与 vendor `shellSeedFingerprint` **逐字节相同**。
   */
  export const PROVENANCE_FP_SEAM = Object.freeze({
    /** 读取侧指纹（唯一生产口径）。 */
    readKeyOf: (events) => seedFingerprintOf(events),
    /** 旧格式指纹（仅诊断：判断账本里的键是不是旧格式）。 */
    legacyKeyOf: (events) => legacySeedFingerprintOf(events),
    /** `lib/profile.js` 那份实现算的指纹（第三方比对口径）。 */
    profileKeyOf: (events) => shellSeedFingerprintOf(events),
    /**
     * 跑一次一致性断言并返回读取侧 key（不一致时打 `SFP-PROVENANCE-FP-MISMATCH` + 计数）。
     *
     * @param {readonly object[]} events - 任意事件数组。
     * @returns {string} 读取侧指纹。
     */
    assertConsistencyOf: (events) => {
      const fp = seedFingerprintOf(events)
      assertProvenanceFingerprintConsistency(events, fp)
      return fp
    },
    /** 当前计数（`{ lookupMiss, fpMismatch }`）。 */
    counters: () => ({ lookupMiss: provenanceLookupMissCount, fpMismatch: provenanceFpMismatchCount }),
    /** 走一次真实的 seed → 源会话 反查（查不到会 `lookupMiss+1` 并打一次性码）。 */
    sourceOfSeedOf: (seed) => sourceOfSeed(seed),
    /** 注入诊断出口（探针用；生产由 `installWindowedLog` 注入）。 */
    setDiagSink: (fn) => { provenanceDiagSink = typeof fn === 'function' ? fn : () => {} },
  })

  /** 从 seed 反查源会话 id：指纹注册表优先，其次事件标记。 */
  function sourceOfSeed(seed) {
    if (!Array.isArray(seed) || seed.length === 0) return undefined
    const fp = seedFingerprintOf(seed)
    // 一致性断言（不参与判定，只记账/打一次性码）
    assertProvenanceFingerprintConsistency(seed, fp)
    const table = globalThis[PROVENANCE_FP_KEY]
    const byFp = fp !== '' && table instanceof Map ? table.get(fp) : undefined
    if (typeof byFp === 'string' && byFp !== '') return { source: byFp, by: 'fingerprint' }
    // 查不到 → 计数（不静默；vendor 侧账本有 64 条 LRU 上限，登记被挤掉也算 miss）
    if (fp !== '') {
      provenanceLookupMissCount += 1
      if (!provenanceLookupMissLogged) {
        provenanceLookupMissLogged = true
        provenanceDiagSink(
          `SFP-PROVENANCE-LOOKUP-MISS fp=${fp.slice(0, 96)}`
          + ' at=lib/windowed-log.js:sourceOfSeed'
          + '（账本无此指纹：已被 LRU 淘汰 / 写入侧尚未登记 / 格式错位；将回退事件标记）',
        )
      }
    }
    for (const event of seed) {
      const marked = shellSourceOfEvent(event)
      if (typeof marked === 'string' && marked !== '') return { source: marked, by: 'marker' }
    }
    return undefined
  }

  const SHELL_SOURCE = Symbol.for('dsh.sessionFirstpaint.shellSourceId')
  /** 取事件的来源会话 id（标记优先，其次 skeleton 来源）。 */
  function shellSourceOfEvent(event) {
    if (event === null || typeof event !== 'object') return undefined
    const marked = event[SHELL_SOURCE]
    if (typeof marked === 'string' && marked !== '') return marked
    return skeletonSourceOf(event)
  }

const writeExpanded = new Map()

  /**
   * 每个会话「打开时已在磁盘上的事件条数」（= append 语义下的 cursor）。
   *
   * 恢复会话后第一条消息的批次是**整份 log**（agent-loop `snapshotEvents(storedCount=0)`），
   * 多数事件磁盘上早就有。写盘前用它裁掉前缀，只写真正的新增后缀 —— 否则要做
   * 10 万条整份回补（.107 实测 600s）甚至重复写。
   */
  const persistedCounts = new Map()
const DEFAULT_WINDOW_EVENTS = 2000

/**
 * 上翻窗单段区间大小（事件数）。
 *
 * 用户往回翻一页时，`paginate` 实际扫描约 1,500 条（实测 maxMessages=50 →
 * 1,477 条）。取 4000 让左右各留一半余量，同时保证 `rangeRead` 只解
 * 约 1900 帧（实测 ~100 ms）。
 */
const RANGE_CHUNK = 4000

/**
 * 单条 `eventAt` 命中空洞时读多少条。
 *
 * 单条读拉整块 {@link RANGE_CHUNK} 实测要 589 ms，而绝大多数单条调用只读它自己。
 * 取 256 条：实测 5~20 ms，且相邻 read 能复用同一块。
 */
const EVENT_RANGE_CHUNK = 256

/**
 * 上翻窗最多保留几段。
 *
 * 用户在一次浏览里通常只会来回一两页，保留 2 段（新旧各一）足够；
 * 超出就释放最旧的，保证内存占用是「尾部窗 + 最多 2 段」。
 */
const MAX_RANGES = 2

/**
 * 整段历史回填的最大轮数。
 *
 * `fork` / 标题生成会请求 `snapshotEvents(0, seq)`，即整段历史。单轮只补
 * {@link RANGE_CHUNK} 条，真实会话 95,000 条需要约 24 轮。上限设为 40 轮
 * （≈16 万条）足够覆盖；超出时停止并打 `WINDOW-HOLE-WIDE`，不静默给空洞。
 */
const WIDE_FILL_PASSES = 40

/**
 * 整段回填时允许的上翻窗段数上限。
 *
 * ## 为什么从 32 降到 8（2026-12-07 硬指标）
 *
 * 早先设为 32 且「回填完成后不主动收缩」。代价可以从常量算出来：
 *
 *     32 段 × 4000 条/段 × 2.7 KB/条 ≈ 345 MB
 *
 * 也就是**一次 fork 或标题生成就能把整份历史装回堆里**，而且永不释放——
 * 常驻内存随会话规模持续上涨，正是用户点名禁止的结构。
 *
 * 现在两道保险：
 *   1. 段数上限降到 8（32K 条 ≈ 86 MB 峰值），只覆盖单次调用所需
 *   2. `snapshotEvents` 整段路径在 **finally 里 `releaseRanges(st, true)`**，
 *      用完立刻放掉（见 {@link releaseRanges} 的说明）
 */
const WIDE_MAX_RANGES = 8

/**
 * X-01：前缀（`seq < boundary`）**批量物化**时单次区间读的条数上限。
 *
 * ## 为什么是 8192（= `SNAPSHOT_DECODE_BUDGET` 的量级，而不是 4000）
 *
 * 前缀回读的全部成本都在"解了多少条 zstd 内容"上，调用次数是次要项；
 * 一页 4000 条（≈1900 帧，~100 ms）对 9 万条前缀意味着 23 次以上调用。取 8192
 * 让常见的"整段前缀"请求落在十几次调用内，同时不超过单次快照的总解码预算
 * （{@link SNAPSHOT_DECODE_BUDGET}，触顶即停）。**超出部分不会被静默交壳**：
 * 仍缺的 seq 由单条兜底物化，再拿不到就 fail-closed。
 */
const EXIT_PREFIX_CHUNK = 8192

/**
 * 上翻窗**总字节**预算（默认 64 MB）。
 *
 * 段数上限挡不住「段少但每段巨大」的情形（一个 4000 条的大事件段可能就 40 MB）。
 * 所以再加一道总字节闸：超出就从最旧的段开始丢，至少保留 1 段保证本次读取有效。
 *
 * 64 MB 的依据：正常上翻一页实测 0.7~2.9 MB，2 段最多 6 MB；
 * 留到 64 MB 已经覆盖 10 倍余量，同时把「意外长期驻留」封顶在 64 MB/会话。
 */
const MAX_RANGES_BYTES = 64 * 1024 * 1024

/** 估算段字节数时首尾各采样多少条（避免 JSON.stringify 整个大段）。 */
const BYTES_SAMPLE = 16

// ==================== 稀疏读物化（投影前缀）常量 ====================

/**
 * 预热条数**不设上限**（2026-12-09 定案）。
 *
 * 前缀里所有“内存侧不是真身”的 seq 全部读回：上限只会让投影在大会话上继续少算，
 * 而真正的成本闸门是「**首屏同步路径零 I/O**」——读盘全部延到首屏之后的异步预热里，
 * 慢一点不影响打开会话。I/O 仍按 {@link PROJECTION_PREFIX_CHUNK}=4096 条/次分块，
 * 块大小是**分批粒度**，不是总上限。
 */

/** 预热结果缓存：最多保留几个会话（LRU，按插入序淘汰最旧）。 */
const PROJECTION_PREFIX_WARM_MAX_SESSIONS = 2

/** 预热结果缓存的存活时间（ms）：过期即视为未预热，`snapshotEvents` 继续交壳。 */
const PROJECTION_PREFIX_WARM_TTL_MS = 30_000

/** 稀疏读的区间合并间距（`boundedRuns` 的 `maxGap`）：越小越稀疏、段数越多。 */
//
// ## D：512 → **192**（真机 39k 条前缀的驻留封顶配套）
//
// gap 越大，合并出来的段越"肥"（段内非目标 seq 也被解压进来），单段解压条数是停顿主体；
// 192 让段更贴目标 seq：`reads` 次数略增（区间读本身有块缓冲），但 `decoded` 明显下降。
const PROJECTION_PREFIX_GAP = 192

/**
 * D：**`override`（前缀真身覆盖表）的 LRU 上限**（条）。
 *
 * 真机口径 4.6 KB/条：39k 条 = **≈180 MB/会话**；预热缓存本身只留 2 会话 × TTL 30 s，
 * 上界 360 MB。这里封到 8k 条（≈37 MB/会话、两会话 ≈74 MB），超限按插入序淘汰最旧
 * （`projectionPrefixOverrideEvicted` 计数）。**保住"最近读到的"那批真身**，
 * 投影折叠只按 seq 升序消费，LRU 正好命中使用序。
 */
const PROJECTION_PREFIX_OVERRIDE_MAX = 8 * 1024

/**
 * 单次 `rangeRead` 的条数上限。
 *
 * 前缀读是**并行于首屏**的投影路径：单次拉 4000 条在本机实测约 589 ms，
 * 取 4096 条量级正好一个 chunk（与 {@link RANGE_CHUNK} 同量级、不额外放大峰值），
 * 配合 `seqRunsOf` 合并后总读取量由"需要的 seq 数"决定，与块大小无关。
 */
const PROJECTION_PREFIX_CHUNK = 4096

/**
 * fork/restore 快路径允许「自己克隆 + 深冻结」的尾部事件条数上限。
 *
 * fork seed 的合成尾部实测是 2 条（`session/end-seed` + 若干 `openTurnClosers`
 * 的结果，真实会话里最多几十条）。上限设 64 是「确定性余量 + 绝不误伤大段未冻结
 * 事件」的折中：超过就说明这不是「父事件 + 合成尾部」的形态（例如窗口化会话回盘
 * 出来的整段未冻结事件），必须放弃快路径，交给宿主的 snapshot 通道。
 */
const FAST_RESTORE_TAIL_LIMIT = 64

/**
 * F：尾部克隆后**逐条整图深比较**的类型白名单（结构最复杂、克隆最易丢信息的几类）。
 *
 * 其余类型按 {@link FAST_CLONE_SAMPLE_STRIDE} 抽样比较 —— 全量 `isDeepStrictEqual`
 * 是 66k 量级 ≈900 MB 瞬时堆的另一半来源。
 */
const FAST_CLONE_DEEP_CHECK_TYPES = new Set([
  'session/end-seed',
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'request/header',
  'request/context',
])

/** F：白名单外的类型每 N 条做一次整图深比较（`0 % N === 0` → 首条必比）。 */
const FAST_CLONE_SAMPLE_STRIDE = 8

/** `Session.create` 补丁标记（热重载后新旧模块要认得出彼此的补丁）。 */
const CREATE_PATCHED = Symbol.for('dsh.sessionFirstpaint.fastRestore.create')

/** 补丁函数上挂「被它包住的原始 create」，热重载重装时可继续往下传。 */
const CREATE_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.fastRestore.createOriginal')

/**
 * **全局** create 补丁登记（O-01，2026-12-13）：`Session.create` 上当前由哪个实例装的补丁。
 *
 * ## 为什么不能是 `installWindowedLog` 内的闭包变量
 *
 * 早先 `let createPatch` 是**每实例闭包**：HMR / 重装后新实例的 `createPatch` 恒 `undefined`，
 * 于是 `ensureCreatePatch` 的 `if (createPatch !== undefined) return true` 永假 —— 每次都重新
 * 定义一次 `create`（热重载一下就有两层补丁链），而旧的 stop 又因为 `target.create === patched`
 * 判成 `unrestored`（foreign），**快路径永久失效**且日志里只看到 `WINDOW-STOP-UNRESTORED`。
 *
 * 现在登记到 `globalThis[Symbol.for(...)]`（与 {@link CREATE_PATCHED} / {@link CREATE_ORIGINAL}
 * 同一套"跨模块实例可见"的约定），新实例能看见并**复用**旧补丁；stop 时用**身份比对**
 * （`record.owner === 本实例的 stop` / `target.create === record.patched`）决定还原还是让位。
 */
const CREATE_PATCH_REGISTRY_KEY = Symbol.for('dsh.sessionFirstpaint.fastRestore.createPatch')

// ==================== 列存惰性事件（前缀 `seq < prefixLength` 的**访问形态**） ====================
//
// ## 用户定案的不变量（唯一准则）
//
//     seq <  boundary（前缀区） → 常驻形态只能是【列存列 + arena 字节】，零真身 JS 对象
//     seq >= boundary（surface 区） → 必须【真身】，全字段不许裁剪
//     禁止回退：不 decompact、不换通道、不"回退真身继续"
//     访问形态（snapshotEvents / eventAt 读到的内容）→ 必须是真身（按需物化，用完即弃，
//                                                              不进 keepEvents / 缓存）
//
// 所以前缀快照**不能再交"壳"**（只有标量、payload 有损 → 宿主序列化时静默丢正文），
// 也不能为了一次快照就把整段前缀物化成真身对象常驻。答案是**惰性包装**：
// 常驻只有 `type` / `seq` / `time` 三个标量（外加列里 O(1) 能取的 `surfaceOp` /
// `ignorable`），`data` 与 `sourceEventSeqs` 是 getter，第一次访问才物化，物化结果
// **不缓存**（用完即弃）。

/**
 * 惰性事件标记（与 `installWindowedLog` 闭包里的 `LAZY_EVENT` **是同一个**全局注册符号）。
 *
 * 用 `Symbol.for` 而不是模块内 `Symbol()`：热重载后新旧模块必须互相认出对方的惰性事件
 * （`isLazyEvent` / `materializeLazyForSerialize` / 写盘前物化都靠它）。
 */
const COMPACT_LAZY_EVENT = Symbol.for('dsh.sessionFirstpaint.lazyEvent')

/** 事件形状判定（容器/列存/磁盘三条通道共用一个判据）。 */
function isEventLike(value) {
  return value !== null && typeof value === 'object' && value.type !== undefined
}

/**
 * 造**列存惰性事件**的适配层（`CompactLog` 路径专用，不能复用 `makeLazyEvent`）。
 *
 * ## 为什么是"另写适配层"而不是复用 `makeLazyEvent`
 *
 * `makeLazyEvent`（本文件闭包内）读的是 **packed sidecar 列**：`record.store.shellAt` /
 * `isPayload`、`record.store.typeIds` / `timeBlocks`。而列存（`tryCompact`）的
 * `record.store` 是 `CompactLog` 实例，**没有这些访问器** —— 它只有
 * `typeAt(seq)` / `timeAt(seq)` / `materialize(seq)`。两套 store 的列布局不同，
 * 硬复用只会得到 `type === undefined` 的空惰性事件。
 *
 * ## 常驻 / 访问的分界（见文件头不变量）
 *
 * - 常驻：`type`（列）、`seq`、`time`（列）、`surfaceOp`（2 bit 列）、`ignorable`（旁路集合）；
 * - 访问才物化：`data`、`sourceEventSeqs`（列里没有独立访问器 → 只能走整条物化）；
 * - 物化结果**不写回包装、不进 `keepEvents`、不进快照缓存**（用完即弃）。
 *
 * ## 物化失败必须**抛**，绝不返回 `undefined`
 *
 * 早先惰性事件物化失败会给 `data` 一个 `undefined` → `JSON.stringify` **直接省略 data 键**
 * （导出 / 网关 / `structuredClone` 同病）→ 静默丢正文、重读零报错。这里一律抛
 * `SFP-LAZY-EVENT-MATERIALIZE-FAIL`，任何序列化路径都会立刻暴露。
 *
 * ## 物化通道顺序（先内存、后磁盘，与容器 `readAt` 同源）
 *
 * 1. `record.container[seq]`：列存 / 保留集 / 尾部，含 `markPrefix` 的骨架标记与按需回盘；
 * 2. `record.store.materialize(seq)`：容器已释放（`decompact` 之后）时的列存直读；
 * 3. `rangeRead({ id }, seq, seq + 1)`：磁盘单条兜底（真身优先）。
 *
 * 三条都取不到才抛。**不许**在这里"回退真身继续"（那会把前缀整段物化进常驻内存）。
 *
 * @param {object} options - 依赖注入（都是 `installWindowedLog` 闭包里的同一份）。
 * @param {object} options.stats - 计数器（`compactLazy*`）。
 * @param {((session: object, from: number, to: number) => readonly object[] | undefined) | undefined} options.rangeRead
 *   磁盘按区间读（单条时 `[seq, seq+1)`）；`undefined` = 该通道不可用。
 * @returns {{
 *   compactLazyOf: (record: object, seq: number) => object | undefined,
 *   compactRealEventOf: (record: object, seq: number) => object | undefined,
 * }} 适配层两个出口。
 */

/**
 * 把某个惰性访问器**固化**成数据属性（模块级：`createCompactLazyAdapter` 的惰性事件与
 * `withLazyContractPayload` 的惰性 payload 字段共用同一语义）。
 *
 * 宿主若对快照事件做 `event.data = ...` / `data.callId = ...` 这类就地写，语义必须与真事件
 * 一致（写进去就是写进去）；访问器不装 setter 的话严格模式下赋值会抛 TypeError。
 *
 * @param {object} target - 惰性包装。
 * @param {string} key - 字段名。
 * @param {unknown} value - 写入值。
 * @returns {void}
 */
function freezeAsDataField(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

/**
 * 把惰性 payload 字段固化成**可写、不可删**的数据属性（对真事件上普通数据属性建模）。
 *
 * 与 {@link freezeAsDataField} 的差别只有 `configurable`：
 *   - 惰性事件自身的 `data` / `sourceEventSeqs` 是可重新定义 / 可删的**外壳**槽位；
 *   - 而 `data.callId` 这类 payload 字段在真事件上就是普通数据属性——写进去生效、delete
 *     **失败**、之后再读写都是新值。若这里用 `configurable: true`，一次 `delete` 会把
 *     字段删掉、回落到惰性 getter 读到旧真身值 ⇒ 宿主的写入静默丢失。
 *
 * @param {object} target - 惰性 data。
 * @param {string} key - 字段名。
 * @param {unknown} value - 写入值。
 * @returns {void}
 */
function freezeAsPayloadDataField(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: false,
  })
}

export function createCompactLazyAdapter({ stats, rangeRead }) {
  /**
   * 物化一条前缀事件：容器 → 列存直读 → 磁盘单条。
   *
   * @param {object} record - 列存记录。
   * @param {number} seq - 前缀 seq。
   * @returns {object | undefined} 真身；三条通道都取不到时为 `undefined`（**只**给
   *   `compactLazyOf` 的 getter 用，它会把 `undefined` 变成带码抛错）。
   */
  function compactRealEventOf(record, seq, failures) {
    const causes = Array.isArray(failures) ? failures : []
    const note = (channel, code, reason) => causes.push({ channel, code, reason })
    const container = record?.container
    if (container !== null && typeof container === 'object') {
      try {
        const event = container[seq]
        if (isEventLike(event)) return event
        note('container', 'not-event-like')
      } catch (error) {
        // 容器已释放（RELEASED）/区间空洞（HOLE）/越界：换下一通道。
        note('container', error?.code ?? 'container-threw', String(error?.message ?? error).slice(0, 120))
      }
    }
    const store = record?.store
    if (typeof store?.materialize === 'function') {
      try {
        const event = store.materialize(seq)
        if (isEventLike(event)) return event
        note('store', 'not-event-like')
      } catch (error) {
        // 列存侧失败（stale/已释放）→ 磁盘兜底
        note('store', error?.code ?? 'store-threw', String(error?.message ?? error).slice(0, 120))
      }
    } else {
      note('store', 'materialize-missing')
    }
    if (typeof rangeRead !== 'function') { note('range', 'unavailable'); return undefined }
    const sessionId = record?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') { note('range', 'no-session-id'); return undefined }
    try {
      const part = rangeRead({ id: sessionId }, seq, seq + 1)
      if (!Array.isArray(part) || part.length === 0) { note('range', 'empty'); return undefined }
      const hit = part[0]
      if (isEventLike(hit)) return hit
      note('range', 'not-event-like')
      return undefined
    } catch (error) {
      note('range', error?.code ?? 'range-threw', String(error?.message ?? error).slice(0, 120))
      return undefined
    }
  }

  /**
   * 造一条列存惰性事件（`type` / `time` 取列；`data` 是 getter）。
   *
   * @param {object} record - 列存记录（`store` 是 `CompactLog`）。
   * @param {number} seq - 前缀 seq。
   * @returns {object | undefined} 惰性包装；列里取不到 `type`/`time` 时为 `undefined`
   *   （调用方回退 `log[seq]`，与旧行为一致）。
   */
  function compactLazyOf(record, seq) {
    const store = record?.store
    let type
    let time
    try {
      type = typeof store?.typeAt === 'function' ? store.typeAt(seq) : undefined
    } catch {
      type = undefined
    }
    try {
      time = typeof store?.timeAt === 'function' ? store.timeAt(seq) : undefined
    } catch {
      time = undefined
    }
    if (typeof type !== 'string' || type === '' || !isValidEventTime(time)) {
      stats.compactLazySkipped += 1
      return undefined
    }
    const sessionId = record?.sessionId ?? record?.session?.id
    // ## 缓存（用户任务 1/2）：同一惰性事件重复读 `.data`/`sourceEventSeqs`/`meta.materialize()`
    // **只物化一次**，且返回**同一个对象**（对象同一性）。记录被切换/换 store/换容器 → 失效重取。
    let realCache
    const storeRef = store
    const containerRef = record?.container
    /** 真正向列存/磁盘取真身（失败抛唯一码，绝不返回 undefined）。 */
    function materializeNow(failuresIn) {
      const failures = Array.isArray(failuresIn) ? failuresIn : []
      const real = compactRealEventOf(record, seq, failures)
      if (real === undefined) {
        stats.compactLazyMaterializeFails += 1
        const causeText = failures.length === 0 ? 'none'
          : failures.map((item) => `${item.channel}:${item.code ?? item.reason ?? 'unknown'}`).join(',')
        const error = new Error(
          `SFP-LAZY-EVENT-MATERIALIZE-FAIL id=${String(sessionId ?? '-')} seq=${seq} causes=[${causeText}]`
          + ' at=lib/windowed-log.js:compactLazyOf(data getter)'
          + '（列存惰性事件物化失败：绝不静默省略 data 键）',
        )
        error.code = 'SFP-LAZY-EVENT-MATERIALIZE-FAIL'
        error.seq = seq
        error.sessionId = sessionId
        error.causes = failures
        throw error //#FSP:14E77
      }
      stats.compactLazyMaterializations += 1
      return real
    }
    /** 取（或复用）本惰性事件的真身；`meta.materialize()` 与 data/sourceEventSeqs getter 共用。 */
    function resolveReal(failuresIn) {
      if (realCache !== undefined) {
        // 记录被 decompact/换 store/换容器 → 旧物化结果不可信，丢弃重取。
        if (record?.switched !== true && record?.store === storeRef && record?.container === containerRef) return realCache
        realCache = undefined
      }
      realCache = materializeNow(failuresIn)
      return realCache
    }
    const meta = {
      record,
      seq,
      session: record?.session,
      /** 兼容旧调用方：重复调用返回同一份真身（不再重复跑列存）。 */
      materialize(failuresIn) {
        return resolveReal(failuresIn)
      },
    }
    const lazy = { type, seq, time }
    // ## 信封标量：能从列里 O(1) 取到的**先取**（零物化）
    //
    // 宿主 `foldSurface` 与探针对拍会**逐条**读 `surfaceOp` / `ignorable`；若这两个也
    // 走物化，"只读标量"的消费方就会把整段前缀解出来，惰性等于白做。
    // 真身事件只在有值时才有这两个键，所以 `undefined`/`false` 时**不加键**（键集合一致）。
    let surfaceOp
    try {
      surfaceOp = typeof store?.surfaceOpAt === 'function' ? store.surfaceOpAt(seq) : undefined
    } catch {
      surfaceOp = undefined
    }
    if (surfaceOp !== undefined) lazy.surfaceOp = surfaceOp
    let ignorable = false
    try {
      ignorable = typeof store?.isIgnorableAt === 'function' ? store.isIgnorableAt(seq) === true : false
    } catch {
      ignorable = false
    }
    if (ignorable) lazy.ignorable = true
    // data 先于 surfaceOp/ignorable 定义（真身 `_build` 也是先写 data，再写信封标量）。
    Object.defineProperties(lazy, {
      data: {
        configurable: true,
        enumerable: true,
        get() {
          return resolveReal().data
        },
        set(value) {
          freezeAsDataField(lazy, 'data', value)
        },
      },
      // `sourceEventSeqs` 在 `CompactLog` 里没有单列访问器（由形状树重建）。
      // 初始非枚举：真事件没有该键时 `Object.keys()` 不出现；Proxy 的 ownKeys 在枚举时
      // 按真身键序返回，存在真身上才暴露。
      sourceEventSeqs: {
        configurable: true,
        enumerable: false,
        get() {
          return resolveReal().sourceEventSeqs
        },
        set(value) {
          freezeAsDataField(lazy, 'sourceEventSeqs', value)
        },
      },
    })
    Object.defineProperty(lazy, COMPACT_LAZY_EVENT, { value: meta, configurable: true, enumerable: false })
    // ## 键集合/顺序与真身一致（而不是无条件暴露 sourceEventSeqs）
    //
    // 真身事件只有在真有 sourceEventSeqs 时才有该键，且键序由 `_build` 决定。
    // 枚举时物化一次（并缓存），返回真身的键序；常规 `.data`/`type` 访问仍零枚举。
    // get 对**真身有、包装没有**的键回落到真身（否则 Object.keys 列出的键读出来是 undefined）。
    const proxy = new Proxy(lazy, {
      ownKeys(target) {
        const real = resolveReal()
        return Reflect.ownKeys(real)
      },
      getOwnPropertyDescriptor(target, key) {
        const real = resolveReal()
        const realDesc = Object.getOwnPropertyDescriptor(real, key)
        const targetDesc = Reflect.getOwnPropertyDescriptor(target, key)
        if (key === 'data' || key === 'sourceEventSeqs') {
          if (realDesc === undefined) return undefined
          return { ...targetDesc, enumerable: realDesc.enumerable === true }
        }
        return targetDesc !== undefined ? targetDesc : realDesc
      },
      get(target, key, receiver) {
        if (Object.prototype.hasOwnProperty.call(target, key)) return Reflect.get(target, key, receiver)
        if (key === COMPACT_LAZY_EVENT) return Reflect.get(target, key, receiver)
        const real = resolveReal()
        return Reflect.get(real, key, real)
      },
      has(target, key) {
        // 键存在性以真身为准：`sourceEventSeqs` 只在真身有时才 `in` 为 true（键集一致）。
        if (key === COMPACT_LAZY_EVENT) return true
        return Reflect.has(resolveReal(), key)
      },
    })
    // ## 与列存 `materialize` 出来的前缀事件**同一标记**
    //
    // 写盘守卫按 `isSkeletonEvent(event)` 判"这条可能是列存有损副本，按 seq 回盘"。
    // 惰性包装不是真身对象，但它代表的就是列存前缀里的有损副本 —— 不打标记的话，
    // 写盘路径会把 `data` getter 物化出来的有损正文当真身直接落盘（不可逆）。
    return markSkeleton(proxy, typeof sessionId === 'string' ? sessionId : undefined)
  }

  return { compactLazyOf, compactRealEventOf }
}


/**
 * 安装会话窗口化（v4-dual）。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`（`SessionStore`）。
 * @param {number | undefined} options.windowEvents - 窗口大小（事件数）。
 * @param {boolean | undefined} options.enabled - 是否启用；未给时看环境变量。
 * @param {((session: object, from: number, to: number) => readonly object[] | undefined) | undefined} options.rangeRead
 *   按区间读取回调：返回 `[from, to)` 的事件数组，失败返回 undefined。
 *   只解压涉及的 zstd 帧（实测 1500 条约 100 ms），不读全量（见 lib/range-reader.js）。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {boolean | undefined} options.fastRestore - 是否启用 fork/restore 快路径
 *   （默认 true）。与 `enabled` 无关：窗口化关掉时快路径照样生效。
* @returns {{ stop: () => void, materialize: (session: object) => number, stats: () => object }}
*   控制句柄。
*/
/**
 * 尾窗**写穿覆盖视图**的标记（`Array.isArray === false`）。
 *
 * 背景（R5-01/02/03）：packed/compact 的 `record.tailEvents` 是只读惰性视图，但容器
 * 仍在写它（`tail[slot]=` / `push` / `length=0`）→ Proxy set 陷阱抛 TypeError。
 * 这里给 tail 套一层**可写覆盖视图**：读走 overrides → base；写只写 overrides；
 * `length` 可写（0 = clear）；底层 base 仍是对 `log` 的视图，**不物化整段真数组**。
 */
const TAIL_OVERLAY_TAG = Symbol.for('dsh.sessionFirstpaint.tailOverlay')

/** @param {unknown} value @returns {boolean} 是否 tail 覆盖视图。 */
function isTailOverlay(value) {
  return value !== null && typeof value === 'object' && value[TAIL_OVERLAY_TAG] === true
}

/**
 * 造一个**可写**尾窗覆盖视图（只读 base + 稀疏 overrides）。
 *
 * - 读：`get(i)` 先查 overrides，再回 base（`log[boundary+i]` 的视图）；
 * - 写：`tail[i]=v` / `push(v)` 只写 overrides，**不复制 base**；
 * - `length` 可写：置 0 → overrides.clear()+base 长度归零；置小 → 删超界 overrides；
 * - `rebase(head)`：边界收缩时把 `head`（收缩跨度）接到前面并平移 overrides，O(跨度+overrides)。
 *
 * @param {object} options - `{ baseGet, baseLength|lengthOf, stats, label, initialOverrides?, initialLength? }`。
 * @returns {object} Proxy（类数组，不可 `Array.isArray`）。
 */
export function makeTailOverlay({ baseGet, baseLength, lengthOf, stats, label, initialOverrides, initialLength }) {
  const overrides = initialOverrides instanceof Map ? initialOverrides : new Map()
  const getBase = typeof baseGet === 'function' ? baseGet : () => undefined
  let baseLen = Number.isSafeInteger(baseLength) ? baseLength : (typeof lengthOf === 'function' ? lengthOf() : 0)
  let len = Number.isSafeInteger(initialLength) ? initialLength : baseLen
  const bump = (key) => { if (stats !== null && typeof stats === 'object') stats[key] = (stats[key] ?? 0) + 1 }
  /** ECMAScript ToIntegerOrInfinity（at 使用；不 32 位截断）。 */
  const toIntegerOrInfinity = (value) => {
    const number = Number(value)
    if (Number.isNaN(number) || number === 0) return 0
    if (number === Infinity || number === -Infinity) return number
    return Math.trunc(number)
  }
  /** canonical array index：'01'/'1.0' 等不是索引（与 Array 一致）。 */
  const arrayIndexOf = (property) => {
    if (typeof property !== 'string' || property === '') return undefined
    const value = Number(property)
    if (!Number.isInteger(value) || value < 0 || value > 0xFFFFFFFE) return undefined
    return String(value) === property ? value : undefined
  }
  /** 数组 length 赋值：ToUint32 范围 + 整数；不 32 位截断。 */
  const toArrayLength = (value) => {
    const number = Number(value)
    if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > 0xFFFFFFFF) {
      throw new RangeError('Invalid array length') //#FSP:17194
    }
    return number
  }
  const read = (index) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= len) return undefined
    if (overrides.has(index)) return overrides.get(index)
    return index < baseLen ? getBase(index) : undefined
  }
  const write = (index, value) => {
    if (!Number.isSafeInteger(index) || index < 0) return false
    // 无洞契约：只允许覆盖已有槽位或末尾追加；跨越空洞显式 RangeError（不再静默扩容）。
    if (index > len) throw new RangeError('sparse tail overlay write creates holes (unsupported)') //#FSP:173C5
    overrides.set(index, value)
    if (index === len) len = index + 1
    bump('tailWritesThrough')
    return true
  }
  const resize = (nextRaw) => {
    // 原生 Array length：ToUint32 + 整数；Infinity/2^32/负数/小数都显式 RangeError。
    const next = toArrayLength(nextRaw)
    if (next === 0) {
      overrides.clear()
      baseLen = 0
      len = 0
      bump('tailOverlayClear')
      return true
    }
    for (const key of overrides.keys()) if (key >= next) overrides.delete(key)
    len = next
    // ## 审计 #3b（2026-12-14）：**同步夹紧 baseLen**
    //
    // 旧实现只改 `len`，`baseLen` 保持截断前的值。于是 resize 之后：
    //   - `read(index)`（`index < baseLen` 分支）仍会从 `getBase` 透出**截断前的旧值**；
    //   - `push` 写 `len` 位置时，`read` 会先命中过期的 base 区域；
    //   - `rebase` 用 `len + headLen` 作 `baseLength`，而旧的 `getBase` 偏移已错位。
    // 现在：baseLen 与 len 一起收到新值（收缩时 baseLen 也收缩，扩长时不放大 base 区）。
    baseLen = Math.min(baseLen, next)
    bump('tailResizes')
    return true
  }
  const toArray = () => {
    // 可失败断言：谁要求整段真数组，这里就 +1（真机应为 0）。
    bump('tailFullArrays')
    const out = new Array(len)
    for (let index = 0; index < len; index += 1) out[index] = read(index)
    return out
  }
  const methods = {
    push: (...items) => { for (const item of items) write(len, item); return len },
    clear() { return resize(0) },
    set(index, value) { return write(index, value) },
    at(index) {
      const i = toIntegerOrInfinity(index)
      if (!Number.isFinite(i) || i >= len) return undefined
      return read(i < 0 ? len + i : i)
    },
    *entries() { for (let index = 0; index < len; index += 1) yield [index, read(index)] },
    *keys() { for (let index = 0; index < len; index += 1) yield index },
    *values() { for (let index = 0; index < len; index += 1) yield read(index) },
    [Symbol.iterator]() { return methods.values() },
    forEach(callback, thisArg) { for (let index = 0; index < len; index += 1) callback.call(thisArg, read(index), index, view) },
    map(callback, thisArg) { const out = new Array(len); for (let index = 0; index < len; index += 1) out[index] = callback.call(thisArg, read(index), index, view); return out },
    filter(callback, thisArg) { const out = []; for (let index = 0; index < len; index += 1) { const value = read(index); if (callback.call(thisArg, value, index, view)) out.push(value) } return out },
    indexOf(value, from) {
      const start = from === undefined ? 0 : Math.max(0, toIntegerOrInfinity(from))
      for (let index = start; index < len; index += 1) if (read(index) === value) return index
      return -1
    },
    lastIndexOf(value, from) {
      if (len === 0) return -1
      const start = from === undefined ? len - 1 : Math.min(toIntegerOrInfinity(from), len - 1)
      const begin = start < 0 ? len + start : start
      for (let index = begin; index >= 0; index -= 1) if (read(index) === value) return index
      return -1
    },
    includes(value, from) {
      const start = from === undefined ? 0 : Math.max(0, toIntegerOrInfinity(from))
      for (let index = start; index < len; index += 1) {
        const item = read(index)
        if (item === value || (item !== item && value !== value)) return true
      }
      return false
    },
    find(callback, thisArg) {
      for (let index = 0; index < len; index += 1) {
        const value = read(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    findIndex(callback, thisArg) {
      for (let index = 0; index < len; index += 1) if (callback.call(thisArg, read(index), index, view)) return index
      return -1
    },
    findLast(callback, thisArg) {
      for (let index = len - 1; index >= 0; index -= 1) {
        const value = read(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    findLastIndex(callback, thisArg) {
      for (let index = len - 1; index >= 0; index -= 1) if (callback.call(thisArg, read(index), index, view)) return index
      return -1
    },
    reduce(callback, ...rest) {
      if (len === 0 && rest.length === 0) throw new TypeError('Reduce of empty array with no initial value') //#FSP:1852B
      let index = rest.length > 0 ? 0 : 1
      let accumulator = rest.length > 0 ? rest[0] : read(0)
      for (; index < len; index += 1) accumulator = callback(accumulator, read(index), index, view)
      return accumulator
    },
    reduceRight(callback, ...rest) {
      if (len === 0 && rest.length === 0) throw new TypeError('Reduce of empty array with no initial value') //#FSP:186B4
      let index = rest.length > 0 ? len - 1 : len - 2
      let accumulator = rest.length > 0 ? rest[0] : read(len - 1)
      for (; index >= 0; index -= 1) accumulator = callback(accumulator, read(index), index, view)
      return accumulator
    },
    some(callback, thisArg) {
      for (let index = 0; index < len; index += 1) if (callback.call(thisArg, read(index), index, view)) return true
      return false
    },
    every(callback, thisArg) {
      for (let index = 0; index < len; index += 1) if (!callback.call(thisArg, read(index), index, view)) return false
      return true
    },
    // ## 审计 #3a（2026-12-14）：slice 边界走**共享归一化**（与 `seq-view` 同一语义/同一实现）
    //
    // 旧写法 `Math.max(0, Number(start) | 0)`：
    //   - `slice(-5)` → from=0 → **整段拷贝**（按规范应为 `len-5`）；
    //   - `slice(0, -1)` → to=0 → 空数组（应为 `len-1`）；
    //   - `slice(0, len+100)` → 不夹紧 → 分配超长数组并填 `undefined`。
    slice(start, end) {
      const { from, to } = normalizeSliceBounds(start, end, len)
      const out = new Array(Math.max(0, to - from))
      for (let index = from; index < to; index += 1) out[index - from] = read(index)
      return out
    },
    toReversed() { const out = new Array(len); for (let index = 0; index < len; index += 1) out[index] = read(len - 1 - index); return out },
    toJSON() { return toArray() },
    toArray,
    /** 边界收缩：把 `head`（新升格的真身）接到前面，overrides 整体平移。 */
    rebase(head) {
      const headLen = Array.isArray(head) ? head.length : 0
      const shifted = new Map()
      for (const [key, value] of overrides) shifted.set(key + headLen, value)
      return makeTailOverlay({
        // ## 审计 #3（2026-12-14）：base 区**实际只有 baseLen**（resize 会夹小它）。
        // 旧写法 `len + headLen` 把 base 区宣称到 push 后的 len，若先 resize 缩过，
        // 读 [headLen+baseLen, headLen+len) 会穿透到旧 getBase。现在：
        //   1. baseLength = baseLen + headLen（head 是新前置真身，base 只有 baseLen）；
        //   2. baseGet 自己再夹一次（index - headLen >= baseLen → undefined），
        //      即使上层判定变化也不会透出旧 base。
        baseGet: (index) => (index < headLen
          ? head[index]
          : (index - headLen < baseLen ? getBase(index - headLen) : undefined)),
        baseLength: baseLen + headLen,
        initialOverrides: shifted,
        initialLength: len + headLen,
        stats,
        label,
      })
    },
  }
  const target = Object.create(null)
  for (const key of Object.keys(methods)) Object.defineProperty(target, key, { value: methods[key], enumerable: false })
  Object.defineProperty(target, Symbol.iterator, { value: methods[Symbol.iterator], enumerable: false })
  let view
  view = new Proxy(target, {
    get(t, key) {
      if (key === TAIL_OVERLAY_TAG) return true
      if (key === 'length') return len
      const index = arrayIndexOf(key)
      if (index !== undefined) return read(index)
      return Reflect.get(t, key)
    },
    set(t, key, value) {
      if (key === 'length') return resize(value)
      const index = arrayIndexOf(key)
      if (index !== undefined) return write(index, value)
      return Reflect.set(t, key, value)
    },
    has(t, key) {
      if (key === 'length') return true
      const index = arrayIndexOf(key)
      if (index !== undefined) return index < len
      return Reflect.has(t, key)
    },
  })
  return view
}
/**
 * 批 1：把**契约安全壳**的 payload 字段改成按需 materialize，同时完整保留壳标记。
 *
 * 关键：`isSkeletonEvent` 是 WeakSet 身份判定，`{...shell}` 会失去标记 → 必须对新对象
 * 重新 `markSkeleton`（并保留 packed-shell 的 WeakSet 标记）。无法证明是壳 → fail-closed。
 */
/** 壳里没列但消费方会读的字段（必须普通 accessor，不能用 Proxy：structuredClone 不可克隆 Proxy）。 */
const EXTRA_LAZY_PAYLOAD_KEYS = Object.freeze({
  'user/message': ['source'],
  'request/context': ['messages', 'system'],
  'compaction/summary': ['summary'],
})

export function withLazyContractPayload(shell, materialize, payloadKeys) {
  if (shell === null || typeof shell !== 'object') return undefined
  const data = shell.data
  if (data === null || typeof data !== 'object') return undefined
  // 进入前必须已是可识别的壳；否则绝不交付“伪真身”。
  if (!isSkeletonEvent(shell) && !isShellMarked(shell)) return undefined
  let real
  const lazyData = { ...data }
  /** 壳标量的初始值：物化后若未被改写，用真身值刷新（壳对 reason/usage 做过归一化）。 */
  const shellScalars = new Map()
  for (const key of Object.keys(data)) shellScalars.set(key, data[key])
  // ## 已知限制（P2/P3 残留 1，2026-12-22）：首轮枚举/克隆只覆盖「壳标量 + 已知 payload/extra 键」。
  // Object.keys / spread / JSON.stringify / structuredClone 都先按当时的自有键快照取值；
  // completeLazyData 在 payload getter 执行时才补的壳外顶层字段进不了本次结果。
  // 需要完整真身字段时，先读任意 payload 字段（触发物化+补齐）再枚举/克隆。
  // 另：turn/end 这类没有 payload accessor 的类型不会被本视图物化；壳对 reason 的归一化
  // （丢 error.name / 截断 message）属壳契约的 SOFT 损失，除非别处先物化该事件。
  /**
   * 按需取真身：只有读 payload 字段才 materialize，失败用统一错误码包装。
   *
   * P2（2026-12-22）：上一版把 data 做成「一访问就整条物化」的 getter，连壳里已有的
   * 标量（turn/step/id/source…）都会触发按需读盘，物化失败时标量也读不到。现在标量
   * 直接是 lazyData 的普通数据属性（来自壳），只有 payload accessor 才走这里。
   */
  const loadReal = (key) => {
    if (real === undefined) {
      try { real = materialize() } catch (error) {
        lazyPayloadMaterializeFailures += 1
        const wrapped = new Error('SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL seq=' + String(shell?.seq) + ' key=' + key + ' cause=' + String(error?.message ?? error).slice(0, 160))
        wrapped.code = 'SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL'
        throw wrapped //#FSP:1A009
      }
      if (real === undefined || real === null) {
        lazyPayloadMaterializeFailures += 1
        const wrapped = new Error('SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL seq=' + String(shell?.seq) + ' key=' + key + ' cause=empty')
        wrapped.code = 'SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL'
        throw wrapped //#FSP:1A14E
      }
      completeLazyData()
    }
    return real
  }
  /**
   * 物化成功后把视图与真身对齐：
   *   - 壳里没有的顶层键 → 补进 lazyData（之后的枚举/JSON/克隆可见）；
   *   - 壳归一化过的标量（turn/end.reason 丢 error.name/截断 message、usage…）→ 若该键
   *     自壳构造以来没被宿主改写（仍是壳初始值、可配置），用真身值刷新；
   *   - payload accessor 自己读真身；宿主已赋值/已冻结的键保持宿主值。
   */
  function completeLazyData() {
    const realData = real?.data
    if (realData === null || typeof realData !== 'object') return
    for (const key of Object.keys(realData)) {
      if (Object.prototype.hasOwnProperty.call(lazyData, key)) {
        const desc = Object.getOwnPropertyDescriptor(lazyData, key)
        if (desc === undefined || desc.get !== undefined || desc.writable !== true || desc.configurable === false) continue
        if (shellScalars.has(key) && Object.is(lazyData[key], shellScalars.get(key))) {
          lazyData[key] = realData[key]
        }
        continue
      }
      Object.defineProperty(lazyData, key, { value: realData[key], writable: true, enumerable: true, configurable: true })
    }
  }
  const payloadKeySet = payloadKeys instanceof Set ? payloadKeys : new Set(payloadKeys ?? [])
  for (const key of payloadKeySet) {
    Object.defineProperty(lazyData, key, {
      enumerable: true, configurable: true,
      set(value) { freezeAsPayloadDataField(lazyData, key, value) },
      get() { return loadReal(key)?.data?.[key] },
    })
  }
  // 契约壳只含可壳化标量；已知的额外 payload 字段（source/messages/summary…）补 accessor。
  const extraKeys = EXTRA_LAZY_PAYLOAD_KEYS[shell?.type] ?? []
  for (const key of extraKeys) {
    if (payloadKeySet.has(key)) continue
    Object.defineProperty(lazyData, key, {
      enumerable: true, configurable: true,
      set(value) { freezeAsPayloadDataField(lazyData, key, value) },
      get() { return loadReal(key)?.data?.[key] },
    })
  }
  const lazyEvent = { ...shell, data: lazyData }
  // 重新登记身份标记（WeakSet 不随对象复制）
  if (isSkeletonEvent(shell)) markSkeleton(lazyEvent, skeletonSourceOf(shell))
  if (isShellMarked(shell)) PACKED_SHELL_MARKS.add(lazyEvent)
  if (!isSkeletonEvent(lazyEvent) && !isShellMarked(lazyEvent)) return undefined
  return lazyEvent
}
/**
 * 批 2：`data.events` 的真实 Array 契约（Proxy over 稀疏 Array）。
 * 数字 get：tail 真身 / 前缀壳；`Array.isArray===true`；map/slice/forEach/iterator/ownKeys 可用；
 * push 交给调用方 `push(item)`（必须落真实存储，不得静默丢）。
 */
const MAX_ARRAY_INDEX = 0xFFFFFFFE
/** 与 compact-container 同一 canonical index 判定：'01'/'1.0' 不是索引。 */
function canonicalArrayIndex(property) {
  if (typeof property !== 'string' || property === '') return undefined
  const value = Number(property)
  if (!Number.isInteger(value) || value < 0 || value > MAX_ARRAY_INDEX) return undefined
  if (String(value) !== property) return undefined
  return value
}

export function makeArrayShellEvents({ lengthOf, read, push, stats }) {
  const target = new Array(0)
  const bump = (key) => { if (stats !== null && typeof stats === 'object') stats[key] = (stats[key] ?? 0) + 1 }
  const pushFn = (...items) => { for (const item of items) push(item); return lengthOf() }
  return new Proxy(target, {
    get(t, key, receiver) {
      if (key === 'length') return lengthOf()
      if (canonicalArrayIndex(key) !== undefined) return read(canonicalArrayIndex(key))
      if (key === 'push') return pushFn
      return Reflect.get(t, key, receiver)
    },
    set(t, key, value) {
      if (key === 'length') return true
      if (canonicalArrayIndex(key) !== undefined) { bump('shellArraySet'); return Reflect.set(t, key, value) }
      return Reflect.set(t, key, value)
    },
    has(t, key) {
      if (key === 'length') return true
      if (canonicalArrayIndex(key) !== undefined) return canonicalArrayIndex(key) < lengthOf()
      return Reflect.has(t, key)
    },
    ownKeys(t) {
      const len = Math.max(0, lengthOf())
      // E：data.events 全量枚举观测（Object.keys/spread/structuredClone 会走这里）。
      bump('shellArrayOwnKeys')
      if (stats !== null && typeof stats === 'object') stats.shellArrayOwnKeyIndices = (stats.shellArrayOwnKeyIndices ?? 0) + len
      const keys = []
      for (let index = 0; index < len; index += 1) keys.push(String(index))
      keys.push('length')
      return keys
    },
    getOwnPropertyDescriptor(t, key) {
      if (key === 'length') return { configurable: false, enumerable: false, writable: true, value: lengthOf() }
      if (canonicalArrayIndex(key) !== undefined) {
        const index = canonicalArrayIndex(key)
        if (index < lengthOf()) return { configurable: true, enumerable: true, writable: true, value: read(index) }
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
}
/** 批 3：data shell 生命周期（保存原 events/方法描述符，可统一还原）。 */
const DATA_SHELL_STATE = Symbol.for('dsh.sessionFirstpaint.dataShellState')
/** N3：lazy payload materialize 失败计数（唯一码对应）。 */
let lazyPayloadMaterializeFailures = 0
/** P1-3：restore 失败时拒绝用壳量 token 的次数。 */
let tokenMeasureShellRefused = 0
/** A：外部 token state 丢失被 fail-closed 拒绝的次数（不在 measure/_sync 内同步全前缀恢复）。 */
let tokenMeasureStateLostRefused = 0
/** 首次 measure 就遇到 state loss 时的有界回退（不抛给宿主；ACP/compaction 可继续）。 */
const TOKEN_EMPTY_MEASUREMENT = Object.freeze({
  logRevision: 0,
  baseline: Object.freeze({ kind: 'none', tokens: 0 }),
  surfaceDeltaTokens: 0,
  totalTokens: 0,
  surfaceTokens: 0,
  nodes: Object.freeze([]),
})
let tokenMeasureStateLostLogged = false
const dataShellData = new Set()
/** P1-3：被 tokenMeter guard 包装过的实例（stop 还原）。 */
const tokenMeterPatched = new Set()
/** 本模块 token guard 在 meter 上的持久状态键（跨热重载 stable）。 */
const TOKEN_METER_GUARD_STATE = Symbol.for('dsh.sessionFirstpaint.tokenMeterGuardInline')

/** @param {unknown} value @returns {WeakRef | undefined} */
function tokenWeakRef(value) {
  try {
    if (value !== null && typeof value === 'object' && typeof WeakRef === 'function') return new WeakRef(value)
  } catch { /* fallthrough */ }
  return undefined
}
/** @param {WeakRef | undefined} ref @returns {object | undefined} */
function tokenRefValue(ref) {
  try { return ref === undefined ? undefined : ref.deref() } catch { return undefined }
}

/**
 * 按 session 对象/id 找 entry；WeakRef 已死/已 GC 的条目顺带清除（自动去泄漏）。
 * @param {object} state - meter guard 状态。
 * @param {unknown} sessionArg - 本次调用参数。
 * @param {string | undefined} argId - 从参数解析出的 session id。
 * @returns {object | undefined} entry。
 */
function tokenGuardEntryFor(state, sessionArg, argId) {
  const entries = state.entries
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const session = tokenRefValue(entry.sessionRef)
    if (entry.sessionRef !== undefined && session === undefined) { entries.splice(index, 1); continue }
    if (session === sessionArg
      || (argId !== undefined && (entry.sessionId === argId || session?.id === argId
        || session?.header?.id === argId))) return entry
  }
  return undefined
}

/** 数据壳已还原：清掉对应 token guard entry；若无任何 entry 则一并还原 meter 包装。 */
function invalidateTokenGuardEntriesForData(data) {
  if (data === null || typeof data !== 'object') return
  for (const meter of [...tokenMeterPatched]) {
    const state = meter[TOKEN_METER_GUARD_STATE]
    if (state === undefined || !Array.isArray(state.entries)) continue
    let removed = false
    for (let index = state.entries.length - 1; index >= 0; index -= 1) {
      const entry = state.entries[index]
      const session = tokenRefValue(entry.sessionRef)
      if (entry.sessionRef !== undefined && session === undefined) { state.entries.splice(index, 1); removed = true; continue }
      const entryData = tokenRefValue(entry.dataRef)
      if (entryData === data || session?.data === data) { state.entries.splice(index, 1); removed = true }
    }
    if (removed) restoreTokenMeterLayerIfIdle(meter, state)
  }
}

/** 仅当本层仍是当前包装且没有 entry 时还原 meter；旧代/外层存在时只标 stopped，不拆新层。 */
function restoreTokenMeterLayerIfIdle(meter, state) {
  if (state.entries.length !== 0) return false
  try { if (state.wrappedMeasure !== undefined) state.wrappedMeasure[WRAPPER_STOPPED] = true } catch { /* ignore */ }
  try { if (state.wrappedSync !== undefined) state.wrappedSync[WRAPPER_STOPPED] = true } catch { /* ignore */ }
  if (meter.measure !== state.wrappedMeasure) return false // 已被新一代/更外层包装：不拆
  if (state.wrappedSync !== undefined && meter._sync !== state.wrappedSync) return false
  try {
    meter.measure = state.originals.measure
    if (state.originals.sync !== undefined) meter._sync = state.originals.sync
    try { delete meter[TOKEN_METER_GUARD_STATE] } catch { /* ignore */ }
    tokenMeterPatched.delete(meter)
    return true
  } catch { return false }
}
export function installDataShellState(data, originalEvents, kind, owner, liveEvents, liveAccessors) {
  if (data === null || typeof data !== 'object') return undefined
  const descs = {}
  for (const key of ['eventAt', 'snapshotEvents', 'readEvents']) {
    descs[key] = Object.getOwnPropertyDescriptor(data, key)
  }
  let weakOriginal
  try { weakOriginal = originalEvents === null || typeof originalEvents !== 'object' ? undefined : new WeakRef(originalEvents) } catch { weakOriginal = undefined }
  const state = { originalEvents: weakOriginal, descs, kind, owner, liveEvents, liveAccessors }
  Object.defineProperty(data, DATA_SHELL_STATE, { value: state, configurable: true, enumerable: false })
  dataShellData.add(data)
  return state
}
/** 还原一个 data shell；`fallbackEvents` 用于原数组已被释放（decompact 的 out）。 */
export function restoreDataShell(data, fallbackEvents) {
  if (data === null || typeof data !== 'object') return false
  const state = data[DATA_SHELL_STATE]
  // 幂等：没有 shell 状态 = 已还原/从未壳化（token guard 据此区分“已还原”与真正失败）。
  if (state === undefined) return true
  try {
    for (const key of ['eventAt', 'snapshotEvents', 'readEvents']) {
      const desc = state.descs[key]
      if (desc !== undefined) Object.defineProperty(data, key, desc)
      else { try { delete data[key] } catch { /* fallback to prototype */ } }
    }
    let original
    try { original = state.originalEvents instanceof WeakRef ? state.originalEvents.deref() : undefined } catch { original = undefined }
    let live
    try { live = typeof state.liveEvents === 'function' ? state.liveEvents() : undefined } catch { live = undefined }
    const currentLength = typeof data.events?.length === 'number' ? data.events.length : undefined
    const validReal = (arr) => {
      if (!Array.isArray(arr)) return false
      if (currentLength !== undefined && arr.length !== currentLength) return false
      for (let index = 0; index < arr.length; index += 1) {
        const event = arr[index]
        if (event === undefined || event === null) return false
        if (isSkeletonEvent(event) || isShellMarked(event)) return false
        // 严格：seq 必须是 number 且等于下标（防止 [[lo,hi]] 区间表示/错位对象被当成真身）。
        if (event.seq !== index) return false
      }
      return true
    }
    // C：优先调用方 out → 当前真身 liveEvents → 旧数组；都不合格时**不再分块全读前缀**，
    // 改为「真数组 + 稀疏 accessor」：tail 直接引用、前缀 index 首次访问时单点物化。
    // 这样 stop/热重载不因 N 个大会话串行卡死，也不违反“禁止分块全读前缀”红线。
    let chosen
    if (validReal(fallbackEvents)) chosen = fallbackEvents
    else if (validReal(live)) chosen = live
    else if (validReal(original)) { chosen = original; data.__sfpDataShellRestoreStaleOriginal = (data.__sfpDataShellRestoreStaleOriginal ?? 0) + 1 }
    const accessors = state.liveAccessors
    if (chosen === undefined && accessors !== null && typeof accessors === 'object'
      && typeof accessors.length === 'function') {
      try {
        const length = accessors.length()
        const tailStart = typeof accessors.tailStart === 'function' ? accessors.tailStart() : length
        if (Number.isInteger(length) && length >= 0) {
          const lazy = new Array(length)
          let usable = true
          for (let index = 0; index < length; index += 1) {
            if (index >= tailStart) {
              const event = accessors.getTail(index)
              if (event === undefined || event === null || isSkeletonEvent(event) || isShellMarked(event)) { usable = false; break }
              lazy[index] = event
            } else {
              Object.defineProperty(lazy, index, {
                enumerable: true,
                configurable: true,
                get() {
                  const event = accessors.getPrefix(index)
                  if (event === undefined || event === null || isSkeletonEvent(event) || isShellMarked(event)) {
                    const error = new Error('SFP-RESTORE-LAZY-UNAVAILABLE seq=' + String(index) + ' at=lib/windowed-log.js:restoreDataShell（前缀懒恢复单点物化失败）')
                    error.code = 'SFP-RESTORE-LAZY-UNAVAILABLE'
                    throw error //#FSP:1D7B8
                  }
                  return event
                },
              })
            }
          }
          if (usable) {
            chosen = lazy
            data.__sfpDataShellLazyAccessors = (data.__sfpDataShellLazyAccessors ?? 0) + 1
          }
        }
      } catch { /* fall through to fail-closed */ }
    }
    if (chosen === undefined) {
      data.__sfpDataShellRestoreFailClosed = (data.__sfpDataShellRestoreFailClosed ?? 0) + 1
      return false
    }
    data.events = chosen
    if (original === undefined) {
      data.__sfpDataShellRestoreFallback = (data.__sfpDataShellRestoreFallback ?? 0) + 1
    }
    try { delete data[Symbol.for('dsh.sessionFirstpaint.windowDataShell')] } catch { /* best effort */ }
    try { delete data[Symbol.for('dsh.sessionFirstpaint.packedDataShell')] } catch { /* best effort */ }
    if (state.owner !== null && typeof state.owner === 'object') {
      try { delete state.owner.dataShell } catch { /* delete may fail on frozen record */ }
    }
    delete data[DATA_SHELL_STATE]
    dataShellData.delete(data)
    // issue #21：data shell 已还原 → 对应 token guard entry 必须失效，防止后续 state loss
    // 调回旧 guard.restore/reinstall 把已还原的会话重新壳化。
    invalidateTokenGuardEntriesForData(data)
    return true
  } catch { return false }
}
/** stop()：尽力还原所有仍安装的 shell。 */
export function restoreAllDataShells(fallbackEvents) {
  let restored = 0
  for (const data of [...dataShellData]) {
    if (restoreDataShell(data, fallbackEvents)) restored += 1
  }
  return restored
}
/**
 * P1-3：per-session tokenMeter 重算闸门。
 *
 * - entry 生命周期：同 session 重装**替换** entry（g1→g2 保留 g2 与最新 warmState）；
 *   data shell 还原（restoreDataShell/decompact/restoreAllDataShells）时清除对应 entry；
 *   uninstall(owner) 只清本代 entries；entries 全空才还原 meter 包装。
 * - session/guard/data 用 WeakRef 持有，避免 entries 永久拉住会话/记录。
 * - reentrant/insideOriginal 是 **per-entry** 的：A 的递归恢复窗口不会让 B 的 state loss 透传。
 * - 包装挂 SEMANTIC_ORIGINAL/SEMANTIC_HOST/WRAPPER_STOPPED，旧 wrapper stop 后只直通活跃下层。
 *
 * @param {object} meter - tokenMeter 实例。
 * @param {object} session - 会话。
 * @param {{session: object, restore: Function, reinstall: Function}} guard - data shell 还原器。
 * @param {object} [owner] - 本次 installWindowedLog 的唯一 owner（stop 只清本代）。
 * @returns {boolean} 是否安装/登记成功。
 */
export function installTokenMeterShellGuard(meter, session, guard, owner, diagSink) {
  if (meter === null || typeof meter !== 'object') return false
  if (typeof meter.measure !== 'function') return false
  if (meter.states === null || typeof meter.states !== 'object' || typeof meter.states.get !== 'function') return false
  const sink = typeof diagSink === 'function' ? diagSink : undefined
  let state = meter[TOKEN_METER_GUARD_STATE]
  // HMR 防御：旧版本 cleanup 可能已无条件 delete marker，但把旧 wrapper 留在了 meter 上。
  // 这里检测「无 marker 的 firstpaint wrapper」，先标 stopped 再剥到它的语义宿主，避免新层套旧层。
  if (state === undefined) {
    const repair = (fn, apply) => {
      if (typeof fn !== 'function' || fn[WRAPPER_STOPPED] === true) return fn
      if (typeof fn[SEMANTIC_ORIGINAL] !== 'function') return fn
      try { fn[WRAPPER_STOPPED] = true } catch { /* ignore */ }
      const host = typeof fn[SEMANTIC_HOST] === 'function' ? fn[SEMANTIC_HOST] : fn[SEMANTIC_ORIGINAL]
      if (typeof host === 'function') {
        try { apply(host) } catch { /* ignore */ }
        return host
      }
      return fn
    }
    repair(meter.measure, (fn) => { meter.measure = fn })
    if (typeof meter._sync === 'function') repair(meter._sync, (fn) => { meter._sync = fn })
  }
  // 上一代已停止且无 entry：旧 state 不可复用，否则新会话会拿不到 guard。
  if (state !== undefined && state.entries.length === 0 && state.wrappedMeasure?.[WRAPPER_STOPPED] === true) {
    try { delete meter[TOKEN_METER_GUARD_STATE] } catch { /* ignore */ }
    tokenMeterPatched.delete(meter)
    state = undefined
  }
  if (state === undefined) {
    state = {
      entries: [],
      originals: { measure: meter.measure, sync: typeof meter._sync === 'function' ? meter._sync : undefined },
      wrappedMeasure: undefined,
      wrappedSync: undefined,
      shellRefused: (sessionArg) => {
        const error = new Error('SFP-TOKEN-MEASURE-SHELL-REFUSED session=' + String(sessionArg?.id ?? '(unknown)') + ' at=lib/windowed-log.js:token-guard（restore 失败 → 拒绝用壳量 token）')
        error.code = 'SFP-TOKEN-MEASURE-SHELL-REFUSED'
        return error
      },
      /** A：外部状态丢失 → 不抛给宿主；记一次计数/日志后走有界 per-call 回退。 */
      noteStateLost: (sessionArg) => {
        tokenMeasureStateLostRefused += 1
        if (!tokenMeasureStateLostLogged) {
          tokenMeasureStateLostLogged = true
          if (sink !== undefined) sink('SFP-TOKEN-MEASURE-STATE-LOST session=' + String(sessionArg?.id ?? sessionArg?.header?.id ?? '(unknown)')
            + ' at=lib/windowed-log.js:token-guard（外部 state 丢失：本次 measure 用有界回退，不做同步全前缀 restore/reinstall，不抛给宿主）')
        }
      },
    }
    const fallbackOf = (entry, kind) => {
      if (kind !== 'measure') return entry.lastSync
      const cached = entry.lastMeasurement
      return cached !== null && typeof cached === 'object' ? cached : TOKEN_EMPTY_MEASUREMENT
    }
    const makeGuarded = (original, kind) => {
      const guarded = function guardedMeterCall(sessionArg, ...rest) {
        if (guarded[WRAPPER_STOPPED] === true) {
          return liveSemanticTarget(original).call(this, sessionArg, ...rest)
        }
        const argId = typeof sessionArg?.id === 'string' ? sessionArg.id : (typeof sessionArg?.header?.id === 'string' ? sessionArg.header.id : undefined)
        const entry = tokenGuardEntryFor(state, sessionArg, argId)
        if (entry === undefined) return original.call(this, sessionArg, ...rest)
        // HMR/宿主重建后 state 可能已恢复：清掉 latched failed，继续走正常路径。
        if (entry.failed === true) {
          let stillLost = true
          try { stillLost = isTokenMeterStateLost(this, sessionArg, entry.warmState) } catch { stillLost = true }
          if (stillLost) {
            if (entry.failedReason === 'state-lost') return fallbackOf(entry, kind)
            throw state.shellRefused(sessionArg) //#FSP:1F201
          }
          entry.failed = false
          entry.failedReason = undefined
        }
        // 宿主 _sync 自身在投影 revision 不一致时会 states.delete(session); return this._sync(...)。
        // 这种“原实现内部递归”不是外部状态丢失：本 entry 的递归窗口内直接交回原实现。
        if (entry.reentrant === true) return original.call(this, sessionArg, ...rest)
        if (isTokenMeterStateLost(this, sessionArg, entry.warmState) && entry.insideOriginal > 0) {
          return original.call(this, sessionArg, ...rest)
        }
        try {
          if (isTokenMeterStateLost(this, sessionArg, entry.warmState)) {
            // A（P0 hang）：外部 state 丢失时**不做**同步全前缀 restore/reinstall（那会卡死主线程）。
            // 也**不抛给宿主**（rc3 的 ACP usage_update / compaction measure / session/event _sync
            // 均无 catch）：本次返回有界回退（上次成功 measurement；首次则安全空值），
            // 下一次若宿主 state 恢复会自动清 latch 继续正常测量。
            entry.failed = true
            entry.failedReason = 'state-lost'
            state.noteStateLost(sessionArg)
            return fallbackOf(entry, kind)
          }
        } catch (error) {
          if (error?.code === 'SFP-TOKEN-MEASURE-SHELL-REFUSED') throw error //#FSP:1F798
          /* 其它探测失败 → 原实现 */
        }
        entry.insideOriginal += 1
        entry.reentrant = true
        let plainResult
        try { plainResult = original.call(this, sessionArg, ...rest) } finally {
          entry.reentrant = false
          entry.insideOriginal -= 1
        }
        // 只有 response 可用时才作为回退缓存；_sync 失败时 undefined 不覆盖旧值。
        if (kind === 'measure') entry.lastMeasurement = plainResult
        else entry.lastSync = plainResult
        // 顶层正常返回后刷新 warmState（宿主内部 delete/recurse 重建的 state 不应让下次误判丢失）。
        try {
          const current = this.states?.get?.(sessionArg)
          if (current !== undefined) entry.warmState = current
        } catch { /* ignore */ }
        return plainResult
      }
      Object.defineProperty(guarded, SEMANTIC_ORIGINAL, { value: original, configurable: true })
      Object.defineProperty(guarded, SEMANTIC_HOST, { value: semanticHostOf(original), configurable: true })
      Object.defineProperty(guarded, WRAPPER_STOPPED, { value: false, configurable: true, writable: true })
      return guarded
    }
    Object.defineProperty(meter, TOKEN_METER_GUARD_STATE, { value: state, configurable: true, enumerable: false })
    state.wrappedMeasure = makeGuarded(meter.measure, 'measure')
    meter.measure = state.wrappedMeasure
    if (state.originals.sync !== undefined) {
      state.wrappedSync = makeGuarded(state.originals.sync, 'sync')
      meter._sync = state.wrappedSync
    }
    tokenMeterPatched.add(meter)
  }
  // 同 session 重装：**替换**旧 entry（不丢 g2），并刷新 warmState 与新 guard。
  const sessionId = typeof session?.id === 'string' ? session.id : (typeof session?.header?.id === 'string' ? session.header.id : undefined)
  const nextEntry = {
    owner,
    sessionId,
    sessionRef: tokenWeakRef(session),
    guardRef: tokenWeakRef(guard),
    dataRef: tokenWeakRef(session?.data),
    warmState: meter.states.get(session),
    reentrant: false,
    insideOriginal: 0,
  }
  let replaced = false
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = state.entries[index]
    const existingSession = tokenRefValue(entry.sessionRef)
    if (entry.sessionRef !== undefined && existingSession === undefined) { state.entries.splice(index, 1); continue }
    if (existingSession === session || (sessionId !== undefined && entry.sessionId === sessionId)) {
      if (!replaced) { state.entries[index] = nextEntry; replaced = true }
      else state.entries.splice(index, 1) // 旧版本可能留下同 session 重复 entry：一并清掉
    }
  }
  if (!replaced) state.entries.push(nextEntry)
  return true
}

/**
 * P1-3：stop 时只还原**本代**（owner）的 token guard；旧实例迟到 stop 不得拆新 wrapper。
 * 无 owner 参数时保持旧语义（清空所有 entries），仅供外部/测试直接调用。
 * @param {object} [owner] - installWindowedLog 的 tokenGuardOwner。
 * @returns {number} 真正还原的 meter 数。
 */
export function uninstallTokenMeterShellGuards(owner) {
  const scoped = arguments.length > 0
  let restored = 0
  for (const meter of [...tokenMeterPatched]) {
    const state = meter[TOKEN_METER_GUARD_STATE]
    if (state === undefined) { tokenMeterPatched.delete(meter); continue }
    for (let index = state.entries.length - 1; index >= 0; index -= 1) {
      if (!scoped || state.entries[index].owner === owner) state.entries.splice(index, 1)
    }
    if (state.entries.length === 0 && restoreTokenMeterLayerIfIdle(meter, state)) restored += 1
  }
  return restored
}

export function isTokenMeterStateLost(meter, session, state) {
  try {
    if (meter === null || typeof meter !== 'object') return false
    if (meter.states === null || typeof meter.states !== 'object') return false
    if (typeof meter.states.get !== 'function') return false
    // 只有“状态完全丢失”才判重算风险；正常调用后 states 对象会被宿主更新（身份变化不是丢失）。
    return meter.states.get(session) === undefined
  } catch { return false }
}

/** 测试缝（零成本）：install 时注册；外部可构造 STATE/start/total/log/holeRead 调用真实 installWindowDataShell。 */
let windowDataShellSeamFactory
/** @param {object} session @param {object} st @param {object} [opts] @returns {boolean} */
export function __sfpWindowDataShellSeam(session, st, opts = {}) {
  if (typeof windowDataShellSeamFactory !== 'function') return false
  return windowDataShellSeamFactory(session, st, opts)
}

/** P2：写前专用真身解析（读面 lazy 不能拿来写盘）。 */
export function resolveRealEventForWrite(session, event) {
  const seq = event?.seq
  const fail = (why) => {
    const err = new Error('SFP-WRITE-REAL-UNAVAILABLE seq=' + String(seq) + ' cause=' + why)
    err.code = 'SFP-WRITE-REAL-UNAVAILABLE'
    throw err //#FSP:20B1D
  }
  if (typeof seq !== 'number') fail('no-seq')
  try {
    const arr = session?.data?.snapshotEvents?.(seq, seq + 1)
    const real = arr?.[0]
    if (real !== undefined && real !== null && !isSkeletonEvent(real) && !isShellMarked(real)) return real
  } catch { /* fall through */ }
  try {
    const real = session?.eventAt?.(seq)
    if (real !== undefined && real !== null && !isSkeletonEvent(real) && !isShellMarked(real)) return real
  } catch { /* fall through */ }
  return fail('still-shell')
}

/** P2：resolver 结果必须是真身（非 skeleton/shell），否则保留原事件并计 rejected。 */
export function materializeShellEventsForWrite(events, resolveReal) {
  if (!Array.isArray(events) || typeof resolveReal !== 'function') return { events, materialized: 0, rejected: 0 }
  let materialized = 0
  let rejected = 0
  const out = new Array(events.length)
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event !== null && typeof event === 'object' && (isSkeletonEvent(event) || isShellMarked(event))) {
      let real
      try { real = resolveReal(event) } catch { real = undefined }
      if (real !== undefined && real !== null && !isSkeletonEvent(real) && !isShellMarked(real)) {
        out[index] = real
        materialized += 1
        continue
      }
      rejected += 1
    }
    out[index] = event
  }
  return { events: out, materialized, rejected }
}
/** a) 模块级入口（安装后注册；未安装返回 fail-closed）。 */
let dataShellRangeImpl
export function materializeDataShellRange(session, range) {
  if (typeof dataShellRangeImpl !== 'function') return { ok: false, events: [], reason: 'not-installed' }
  return dataShellRangeImpl(session, range)
}

const SFP_APPEND_GUARD = Symbol.for('dsh.sessionFirstpaint.appendGuard')
/** 跨模块统一语义 original 键：所有 firstpaint 写方法包装都应挂它，便于链式解包。 */
const SEMANTIC_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
/** interface（core-shell）：解包后的宿主函数（语义链底）。 */
const SEMANTIC_HOST = Symbol.for('dsh.sessionFirstpaint.semanticHost')
/** interface（core-shell）：本包装层已停止；restore 时无论是否拆得掉都要先置 true。 */
const WRAPPER_STOPPED = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
/** 沿语义链找宿主函数（有 SEMANTIC_HOST 直接用；否则走到底）。 */
function semanticHostOf(fn) {
  let cur = fn
  const seen = new Set()
  while (cur !== null && typeof cur === 'function') {
    if (cur[SEMANTIC_HOST] !== undefined) return cur[SEMANTIC_HOST]
    const next = cur[SEMANTIC_ORIGINAL]
    if (typeof next !== 'function' || seen.has(cur)) break
    seen.add(cur)
    cur = next
  }
  return cur
}
/** 调用期活跃层解析：跳过 stopped 层，直到活跃函数/宿主。 */
function liveSemanticTarget(fn) {
  let cur = fn
  const seen = new Set()
  while (cur !== null && typeof cur === 'function') {
    if (cur[WRAPPER_STOPPED] !== true) return cur
    const next = cur[SEMANTIC_ORIGINAL]
    if (typeof next === 'function' && !seen.has(cur)) { seen.add(cur); cur = next; continue }
    const host = cur[SEMANTIC_HOST]
    if (typeof host === 'function') return host
    break
  }
  return cur
}
/** 跳过已 stopped 的陈旧层，返回可实际调用的 runtime 层。 */
function unwrapStoppedLayer(fn) {
  let cur = fn
  const seen = new Set()
  while (cur !== null && typeof cur === 'function' && cur[WRAPPER_STOPPED] === true) {
    const next = cur[SEMANTIC_ORIGINAL]
    if (typeof next !== 'function' || seen.has(cur)) break
    seen.add(cur)
    cur = next
  }
  return cur
}
  /**
   * issue #16：在宿主 `materializeAppendBatch` **深拷贝之前**拦截已知精简记录。
   * 包装 persistence.create/open 返回的 handle.append（原始输入上判 isSkeletonEvent/isShellMarked）。
   * 合法空 user/message（无任何进程内标记）不受影响。
   */
  function installPersistenceAppendGuard(deps) {
    const { sessions: sessionsDep, stats: statsDep, diag: diagDep, isSkeletonEvent: isSkel, isShellMarked: isShell, prototypeWith: protoWith } = deps
    /** 记录失败原因（**不**在这里计失败次数：每次安装最多计一次，由末尾 fail() 统一计）。 */
    let firstFailure = ''
    const skip = (reason, extra = '') => {
      if (firstFailure === '') firstFailure = reason
      if (typeof diagDep === 'function') diagDep('SFP-APPEND-GUARD-SKIP reason=' + reason + (extra === '' ? '' : ' ' + extra) + ' at=lib/windowed-log.js:installPersistenceAppendGuard')
      return undefined
    }
    const fail = (reason) => {
      statsDep.appendGuardUnavailable = (statsDep.appendGuardUnavailable ?? 0) + 1
      if (typeof diagDep === 'function') diagDep('SFP-APPEND-GUARD-UNAVAILABLE reason=' + reason + ' at=lib/windowed-log.js:installPersistenceAppendGuard（本次安装失败计 1 次）')
      return undefined
    }
    let persistence
    try { persistence = sessionsDep?.ctx?.get?.('sessionPersistence') } catch { persistence = undefined }
    if (persistence === null || typeof persistence !== 'object') { skip('no-persistence'); return fail('no-persistence') }
    const guardHandle = (handle) => {
      if (handle === null || typeof handle !== 'object' || typeof handle.append !== 'function') return handle
      if (handle.append[SFP_APPEND_GUARD] === true) return handle
      const originalAppend = handle.append
      const originalDesc = Object.getOwnPropertyDescriptor(handle, 'append')
      const guarded = function appendGuarded(events, options) {
        // 调用期 stopped 闸门：闭包布尔（无 handle 引用）+ 本层标记，任一停止即绕过检查/统计。
        if (guardStopped === true || guarded[WRAPPER_STOPPED] === true) {
          return liveSemanticTarget(originalAppend).call(this, events, options)
        }
        try {
          if (Array.isArray(events)) {
            for (const event of events) {
              if (event === null || typeof event !== 'object') continue
              if (!isSkel(event) && !isShell(event) && !isSlimmedEvent(event) && !isMinimizedShellPayloadEvent(event)) continue
              statsDep.writeSkeletonAppendRejected = (statsDep.writeSkeletonAppendRejected ?? 0) + 1
              const error = new Error(
                'SFP-WRITE-SKELETON-APPEND seq=' + String(event.seq) + ' type=' + String(event.type)
                + ' at=lib/windowed-log.js:installPersistenceAppendGuard（已知精简记录不得进入 handle.append；深拷贝前拒绝）',
              )
              error.code = 'SFP-WRITE-SKELETON-APPEND'
              throw error //#FSP:2255F
            }
          }
        } catch (error) { if (error?.code === 'SFP-WRITE-SKELETON-APPEND') throw error } //#FSP:225DD
        return originalAppend.call(this, events, options)
      }
      Object.defineProperty(guarded, SFP_APPEND_GUARD, { value: true })
      Object.defineProperty(guarded, SEMANTIC_ORIGINAL, { value: originalAppend, configurable: true })
      Object.defineProperty(guarded, SEMANTIC_HOST, { value: semanticHostOf(originalAppend), configurable: true })
      Object.defineProperty(guarded, WRAPPER_STOPPED, { value: false, configurable: true, writable: true })
      try {
        // 保留原 descriptor 的 enumerable/writable/configurable；装不上必须可观测（不再静默）。
        Object.defineProperty(handle, 'append', {
          value: guarded,
          configurable: originalDesc?.configurable ?? true,
          writable: originalDesc?.writable ?? true,
          enumerable: originalDesc?.enumerable ?? false,
        })
        statsDep.appendGuardHandlesGuarded = (statsDep.appendGuardHandlesGuarded ?? 0) + 1
        return handle
      } catch (error) {
        statsDep.appendGuardHandleFailures = (statsDep.appendGuardHandleFailures ?? 0) + 1
        if (typeof diagDep === 'function') diagDep('SFP-APPEND-GUARD-HANDLE-SKIP reason=define-failed id=' + String(handle?.id ?? '?') + ' cause=' + String(error?.message ?? error).slice(0, 120) + ' at=lib/windowed-log.js:guardHandle')
        return handle
      }
    }
    const patches = []
    /** 闭包级停止标志（不引用任何 handle；所有 guard 共享，无强引用滞留）。 */
    let guardStopped = false
    const wrapService = (method) => {
      const host = protoWith(persistence, method)
      if (host === undefined || typeof host[method] !== 'function') { skip('no-' + method + '-prototype'); return }
      let desc = Object.getOwnPropertyDescriptor(host, method)
      let runtimeOriginal = unwrapStoppedLayer(host[method])
      if (runtimeOriginal !== host[method]) {
        try {
          Object.defineProperty(host, method, { value: runtimeOriginal, configurable: true, writable: true, enumerable: desc?.enumerable ?? false })
          desc = Object.getOwnPropertyDescriptor(host, method)
        } catch { /* ignore */ }
      }
      if (typeof runtimeOriginal !== 'function') return
      const hostOriginal = semanticHostOf(runtimeOriginal)
      const wrapped = async function guardedServiceMethod(...args) {
        // 调用期 stopped 闸门：本层已停 → 不跑 guardHandle/统计，直接转活跃下层/宿主。
        if (wrapped[WRAPPER_STOPPED] === true) {
          const target = liveSemanticTarget(runtimeOriginal)
          return target.apply(this, args)
        }
        const target = runtimeOriginal[WRAPPER_STOPPED] === true ? liveSemanticTarget(runtimeOriginal) : runtimeOriginal
        const result = await target.apply(this, args)
        // await 期间本层被 stop：resolved 结果不得再装新 guard（否则 stopped 后 handle 仍会跑检查）。
        if (wrapped[WRAPPER_STOPPED] === true || guardStopped === true) return result
        return guardHandle(result)
      }
      Object.defineProperty(wrapped, SFP_APPEND_GUARD, { value: true })
      Object.defineProperty(wrapped, SEMANTIC_ORIGINAL, { value: runtimeOriginal, configurable: true })
      Object.defineProperty(wrapped, SEMANTIC_HOST, { value: hostOriginal, configurable: true })
      Object.defineProperty(wrapped, WRAPPER_STOPPED, { value: false, configurable: true, writable: true })
      wrapped.__sfpAppendGuardOriginal = runtimeOriginal
      try {
        Object.defineProperty(host, method, { value: wrapped, configurable: true, writable: true, enumerable: desc?.enumerable ?? false })
        patches.push({ host, method, desc, wrapped, runtimeOriginal, hostOriginal })
      } catch { skip('define-failed', 'method=' + method) }
    }
    const restoreLayer = (patch) => {
      // 1) 无论本次是否拆得掉，都先标记本层已停止。
      try { patch.wrapped[WRAPPER_STOPPED] = true } catch { /* ignore */ }
      // 2) 正常写回 runtimeOriginal；仅当下层也是已 stopped 陈旧层时才沿语义链退到宿主。
      let target = patch.runtimeOriginal
      if (target !== null && typeof target === 'function' && target[WRAPPER_STOPPED] === true) {
        target = typeof target[SEMANTIC_HOST] === 'function' ? target[SEMANTIC_HOST] : patch.hostOriginal
      }
      try {
        if (patch.host[patch.method] !== patch.wrapped) return false // 已被更外层包装 → 不拆外层
        if (patch.desc !== undefined) Object.defineProperty(patch.host, patch.method, { ...patch.desc, value: target })
        else delete patch.host[patch.method]
        return true
      } catch { return false }
    }
    const rollbackPatches = () => {
      guardStopped = true
      for (const patch of patches) restoreLayer(patch)
      patches.length = 0
    }
    try { wrapService('create') } catch { skip('wrap-threw-create'); rollbackPatches(); return fail(firstFailure || 'wrap-threw-create') }
    try { wrapService('open') } catch { skip('wrap-threw-open'); rollbackPatches(); return fail(firstFailure || 'wrap-threw-open') }
    if (patches.length === 0) return fail(firstFailure || 'nothing-patched')
    statsDep.appendGuardInstalled = (statsDep.appendGuardInstalled ?? 0) + 1
    return () => {
      // 闭包标志：所有已挂 guard 的旧 handle 一律绕过检查/统计（不遍历、不持有 handle）。
      guardStopped = true
      let restored = 0
      for (const patch of patches) {
        if (restoreLayer(patch)) restored += 1
      }
      return restored
    }
  }
export function installWindowedLog({
  sessions,
  windowEvents,
  enabled: enabledOption,
  rangeRead,
  diag,
  fastRestore: fastRestoreOption,
  compact: compactOption,
  compactMinEvents: compactMinEventsOption,
  compactLru: compactLruOption,
  keepFloorEvents: keepFloorEventsOption,
  trimColdMemo: trimColdMemoOption,
  packedShell: packedShellOption,
  // seed 回补闸门（issue #10.1；缺省 = `enabled`）。见下方 `seedRehydrate` 的推导。
  seedRehydrate: seedRehydrateOption,
  // ## 单会话灰度（`config.canarySessionIds`，2026-12-21）
  //
  // 非空名单时**只有** id 命中的会话才允许尝试优化通道（window / packed / compact）；
  // 其余会话在三个入口处全部被拒，走原始完整读路径（`session.log` 原样，数据不变）。
  // 缺省 / 空 / 非法 → `canaryAllow` 为空集哨兵 `undefined`，三个入口逐字节回到旧判定。
  canarySessionIds: canarySessionIdsOption,
  // ## 0.3.0：宿主符号（foldSurface / pluginRecordOf / appendPluginRecord）取源结果
  //
  // 由 index.js 经 **asar 感知的 createRequire** 运行时取到后传入（04 已带 probeHostSymbols030）。
  // 本文件只做选择与计数，不 import 宿主：0.3.0 把 dsh 打进 app.asar，普通解析取不到。
  hostSymbols: hostSymbolsInput,
}) {
  // 双源解析：先 store 后 session（0.2.2 在 session、0.3.0 在 store）；都取不到 → 唯一码。
  const hostSymbols = resolveHostSymbols(hostSymbolsInput, diag)
  // A9：**真正流到消费点** —— 发布到进程内符号表，vendored 解码器运行时优先消费；
  // 缺 foldSurface 时打 SFP-HOSTSYM-ABSENT 并让 vendor 降级（全真身），绝不 TypeError。
  publishHostSymbols(hostSymbols, diag)
  // F1：fork 父来源捕获状态（必须先于 N4 的安装期调用完成初始化，避免 TDZ 被 catch 吞掉）。
  const forkParentSourceById = new Map()
  let forkSourcePatch
  // issue #16 的 append 守卫在 stats 定义之后安装（见方法尾部；stats 是块级 const，此处引用会 TDZ）。
  // N4：parentSource 捕获必须在**首次 fork/create 之前**（rehydrateForWrite 内才 patch 会错过首 fork）。
  try { ensureForkSourceCapture() } catch { /* best-effort */ }
  dataShellRangeImpl = (session, range) => materializeDataShellRangeInner(session, range)
  windowDataShellSeamFactory = (session, st, opts = {}) => installWindowDataShell(session, st, { ...opts, tokenMeterWarmed: opts.tokenMeterWarmed ?? true, stats, diag })
  const enabled = enabledOption === true || process.env.DSH_FIRSTPAINT_WINDOW === '1'
  // P0：模块级溯源函数（`sourceOfSeed` / 一致性断言）没有闭包里的 `diag`，这里注入出口。
  provenanceDiagSink = typeof diag === 'function' ? diag : () => {}
  const windowSize = typeof windowEvents === 'number' && windowEvents > 0
    ? windowEvents
    : DEFAULT_WINDOW_EVENTS
  // ## W6：`enabled=false` 必须**完全**退回（2026-12-12）
  //
  // 早先这里是 `fastRestoreOption !== false`：窗口化关掉时 `Session.create` 快路径
  // 照样装上补丁、照样登记 `fastSeeds` ——「关」不等于「没动」。用户的验收口径是
  // 「关闭后不产生任何副作用」，所以默认值收成**随窗口化开关**：只有窗口化真的
  // 开着才默认启用；显式传 `fastRestore: true` 仍可单独打开（探针/对拍场景，
  // 那种场合调用方自己声明了「我要这条通道」）。
  // ## W10：`enabled:false` + 未显式配置 `fastRestore` → **一条通道都不装**
  //
  // 旧式 `fastRestoreOption === true || (fastRestoreOption !== false && enabled)` 在
  // `fastRestore: true` 且 `enabled: false` 时仍装 `Session.create` 补丁 —— 「关闭后零副作用」
  // 不成立。现在显式 `true` 只有在窗口化开着（或调用方**显式声明**要这条通道，
  // 见 `config.fastRestoreExplicit`）时才生效；否则一律不装。
  const fastRestore = enabled
    ? (fastRestoreOption !== false)
    : (fastRestoreOption === true && process.env.DSH_FIRSTPAINT_FAST_RESTORE_EXPLICIT === '1')
  // 指向内存的收益通道（形态 B），**与窗口化互相独立**：窗口化把旧槽清成骨架，
  // 列存把旧槽换成列式编码 + 混合容器。同一会话只会命中其中一条（`prepare`
  // 里先试列存，成功就不再窗口化）。
  const compactEnabled = compactOption === true
  /** packed 骨架（列存容器）：默认值**取决于调用方**（见下），可用 `DSH_FIRSTPAINT_PACKED` 显式覆盖。 */
  //
  //                 | 条件                                   | 结果 |
  //                 |---|---|
  //                 | `DSH_FIRSTPAINT_PACKED === '1'`        | 开（优先于入参） |
  //                 | `DSH_FIRSTPAINT_PACKED === '0'`        | 关（优先于入参） |
  //                 | 未设 / 其它值                          | 按 `packedShellOption` |
  //
  // 默认值取决于调用方：生产入口 `index.js` 传 `packedShell: !== false`（默认开）；
  // 直连 `installWindowedLog` 的测试/对拍不传（`undefined`）→ 默认关，否则「关态」
  // 测的就不再是窗口化实现。
  const packedShellEnv = process.env.DSH_FIRSTPAINT_PACKED
  const packedShellEnabled = packedShellEnv === '1'
    ? true
    : (packedShellEnv === '0' ? false : packedShellOption === true)
  /**
   * **seed 回补闸门**（`prepareInner` 里「seed 含骨架 ⇒ 从盘回补真身」的判定依据）。
   *
   * ## 为什么它**不能**等于 `enabled`（issue #10.1，P0 数据可达性）
   *
   * 旧实现把回补整段锁在 `if (enabled && …)` 里。默认配置是
   * `enabled:false, packedShell:true`：窗口化不造骨架，但 **packed 容器把前缀全换成壳**
   * （`materialize` 合成的壳）。于是 `fork()` 拿 `snapshotEvents()`（全壳）当 seed 交给
   * `Session.create`，而回补被 `enabled` 挡住 —— 壳被当种子落盘（再叠加自有 Symbol
   * 壳标记就是 issue #10.1 的 100% fork 崩溃；标记已改 WeakSet，本条是第二道）。
   *
   * 口径：`enabled` 回答「这次要不要**造**骨架」，回补回答「seed 里的骨架要不要**换回**真身」，
   * 两个问题无关。凡是**可能造骨架**的通道（窗口化本身 / packed 容器 / 列存容器）开着，
   * seed 就必须回补。调用方可以显式传 `seedRehydrate` 覆盖；缺省 = `enabled`
   * （直连 `installWindowedLog` 的老调用方行为逐字节不变）。
   */
  const seedRehydrate = seedRehydrateOption === true
    || (seedRehydrateOption === undefined && (enabled || packedShellEnabled || compactEnabled))
  const compactMinEvents = typeof compactMinEventsOption === 'number'
    && Number.isSafeInteger(compactMinEventsOption) && compactMinEventsOption > 0
    ? compactMinEventsOption
    : COMPACT_MIN_EVENTS
  const compactLru = typeof compactLruOption === 'number'
    && Number.isSafeInteger(compactLruOption) && compactLruOption > 0
    ? compactLruOption
    : DEFAULT_COMPACT_LRU_CAPACITY

  /**
   * 是否在冷启动后裁剪 `coldLogMemo`（**默认关**）。
   *
   * 默认关的理由：开了之后导出/查询命中裁剪 memo 会**多一次完整重解码**
   * （正确性不受影响，但导出变慢）；而常驻收益尚未量出。
   * 配置项：`trimColdMemo: true`。
   */
  const trimColdMemoEnabled = trimColdMemoOption === true

  /**
   * 单会话灰度名单（规范化后的匹配器；`undefined` = **不限制**，所有会话都允许）。
   *
   * ## 语义（用户定案，2026-12-21）
   *
   * | 名单 | 谁允许尝试 window/packed/compact |
   * |---|---|
   * | 缺省 / 空 / 非法 | **全部**会话（= 今天的行为，逐字节不变） |
   * | 非空 | **只有**命中的会话 |
   *
   * 匹配规则：完整 id **精确**相等；以 `*` 结尾的项按**前缀**匹配（去掉结尾 `*` 后 `startsWith`）。
   * 只有结尾 `*` 才是通配，`"session-"` 这种半截前缀按精确匹配（防误把整批会话放进灰度）。
   *
   * ## 它**只**限制「谁允许尝试」，不改任何内部判定
   *
   * 命中与否不会改变 allowlist 内部的优先级（0.3.0 SessionData 下 window 优先于 compact）、
   * 也不改写盘/数据语义：不在名单里的会话干脆一个优化通道都不进，走原始完整读路径。
   * 三个入口（`windowPrecheck030` / `packedShellEnabled` / `compactEnabled`）**都**查同一个判定，
   * 任一处漏查都会让 canary 名不副实。
   */
  const canaryAllow = buildCanaryAllow(canarySessionIdsOption)
  /** 已被记过拒绝的会话（WeakSet，不阻止 GC）：保证一次 prepare 只记一次。 */
  const canaryDeniedSeen = new WeakSet()
  /** 尾部真身下限（默认 300）：防 surface 过少/为空时退化。 */
  const keepFloorEvents = typeof keepFloorEventsOption === 'number'
    && Number.isSafeInteger(keepFloorEventsOption) && keepFloorEventsOption > 0
    ? keepFloorEventsOption
    : WINDOW_KEEP_FLOOR_EVENTS

  const proto = prototypeWith(sessions, 'prepare')
  if (proto === undefined) {
    // P1：**补丁没挂上 ≠ 正常跳过** —— 独立码 + 计数（热重载/宿主改签名时会静默失效）
    windowPatchMissingCount += 1
    // diag 槽位锚点：避开与 write-guard 渲染码冲突（无运行时作用）
    diag( //#FSP:260D0
      'SFP-WINDOW-PATCH-MISSING surface=prepare at=lib/windowed-log.js:installWindowedLog'
      + '（SessionStore.prepare 找不到 → 窗口化/写盘回填/列存/快路径全部未挂载；这不是"正常跳过"）',
    )
    diag('WINDOW-SKIP prepare-not-found') //#FSP:261CD
    return { stop: () => {}, materialize: async () => -1, stats: () => ({}) }
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  /**
   * 标题快取（只对列存会话生效，其余会话原样回退宿主实现）。
   *
   * 宿主 `dsh-session-title:288` 是 `foldSessionTitle(session.snapshotEvents())`：
   * `snapshotEvents()` 先整段物化，然后 `findLast` 只为了找**一条** `session/title`。
   * 列存会话上这次物化就是几百 MB 的瞬时峰值。稀疏索引（`buildRareIndex` /
   * `lastSeqOfType`）本来就是为这个准备的，但之前零调用点 —— 这里把它接上：
   * 只物化命中的那一条，其余全部原样回退。
   *
   * 语义边界：**不改** `snapshotEvents()`，fork / 导出 / surface 折叠全都不受影响。
   */
  const titleFast = installTitleFast({
    ctx: sessions?.ctx,
    diag,
    recordOf: (session) => compactRecordOfSession(session),
  })

  /**
   * 本安装实例是否已因「窗口化内部断言失败」被禁用（R2 的 `disableWindowing` 等价物）。
   *
   * 窗口化是纯优化：失败只降级为「这个会话不走窗口化」，且**后续会话不再尝试**
   * （与 `index.js` 的 `disableWindowing()` 同语义；本文件内没有那个函数，
   * 所以用实例级开关表达，并在失败时打 `SFP-WINDOW-FAILED-DISABLED`）。
   */
  let windowingDisabled = false
  /** token guard owner：每个 installWindowedLog 唯一，旧实例迟到 stop 只能清自己那一代。 */
  const tokenGuardOwner = {}
  const stats = {
    /** canary：因不在灰度名单而被拒绝尝试优化通道的会话数（只增，进 WINDOW-COUNTERS 汇总）。 */
    canaryDenied: 0,
    checked: 0,
    windowed: 0,
    droppedEvents: 0,
    rollbacks: 0,
    reloads: 0,
    reloadMs: 0,
    reloadFail: 0,
    /** holeRead 空读次数（W1：空读不再掐断候选读法，只计数）。 */
    reloadEmpty: 0,
    holes: 0,
    wideHoles: 0,
    /** 因总字节预算而被淘汰的上翻窗段数（硬指标②）。 */
    rangeEvicted: 0,
    /** 整段回填结束后主动释放的段数（硬指标②）。 */
    wideReleased: 0,
    /** 窗口化后实际驻留的骨架字节估算（骨架条数 × 每条平均字节）。 */
    skeletonEvents: 0,
    skeletonBytes: 0,
    /** `seq < boundary` 被丢弃载荷的条数（前缀极简壳）。 */
    prefixPayloadDropped: 0,
    /** 读面 `seq >= boundary` 整段留真身的条数（正常路径）。 */
    suffixReal: 0,
    /** 容器装好后**成功**用投影 checkpoint 播种 cell 的次数（跳过 resume 全折）。 */
    projectionHydrateHits: 0,
    /** 上述播种被跳过的次数（服务/行缺失、版本不符、后缀含壳、抛错等；一律回落全折）。 */
    projectionHydrateSkips: 0,
    /**
     * A-R8-1：hydrate 因**持久化改写标记**（`@prefixRewriteEpoch` 行）而拒绝播种的次数。
     *
     * 前缀改写只在内存里留代数（`record.prefixRewriteEpoch`），重启后归零；
     * 持久化标记把"改写过了"带过进程边界，避免用改写前的 checkpoint 播种。
     */
    hydrateRejectedByPersistedEpoch: 0,
    /** 前缀改写时向 projection cache 写持久标记：成功/跳过/失败（不静默）。 */
    projRewriteMarkerWrites: 0,
    projRewriteMarkerSkipped: 0,
    projRewriteMarkerFailed: 0,
    /** 尾部超过告警阈值（WINDOW_SUFFIX_WARN_EVENTS）的次数（只告警，不降级）。 */
    suffixLargeWarnings: 0,
    /** 尾部 `[boundary,total)` 出现**合成壳**（`synthetic-id`，或非法 `time` 的 `time-zero`；模型上下文事故）的次数：命中即禁用窗口化。 */
    tailShellLeaks: 0,
    /** 尾部里只是**历史最小化标记**（shellDecode 的 `SHELLDECODE-MARK` 等弱证据）的条数：只计数，**不禁用**。 */
    tailShellWeakMarked: 0,
    /**
     * **S-06**：`time === 0` 被按合法时间接受、不再当"缺失/壳指纹"的判定次数。
     *
     * 0.3.0 契约只要求 `Number.isSafeInteger(time)`（`validation.ts:117-123`），
     * **0 合法**；本文件所有对称谓词统一走 `isValidEventTime`。按判定次数计数
     * （同一事件在尾部校验与读写判定各判一次会计两次），仅诊断用。
     */
    timeZeroAccepted: 0,
    /** 单侧判据 `isGenuineEvent` 对**表外类型**（payload 面 unknown）放行并计数的条数。 */
    genuineUnknownPassed: 0,
    /** `contract-broken`（已知类型违约，如 `turn/end` 缺 `reason.kind`）命中数：必须走真身。 */
    contractBrokenEvents: 0,
    /** 读面因内存压力被壳化的条数（唯一例外；必须可物化）。 */
    suffixShelled: 0,
    /** 没有可清前缀、因而未窗口化的次数（不是失败）。 */
    windowNoop: 0,
    /** 甲：0.3.0 窗口化优先通道的尝试次数（= tryWindow 进入次数）。 */
    windowChecked: 0,
    /** 最近一次窗口路径未尝试的原因码（枚举，见 windowSkippedReasons）。 */
    windowSkippedBy: 'none',
    /** 大前缀载荷跳过窗口化 / packed 的次数（delta）。 */
    windowSkippedLargePrefix: 0,
    packedSkippedLargePrefix: 0,
    /** 各原因码累计（有界：固定枚举集）。 */
    windowSkippedReasons: Object.create(null),
    /** seed 含骨架且成功回盘的次数（fork/create 路径）。 */
    seedRehydrated: 0,
    /** seed 含骨架但回盘失败的次数（会抛错拒绝建会话）。 */
    seedUnfixed: 0,
    /** 写盘批次含骨架且成功回盘的条数。 */
    writeRehydrated: 0,
    /** 写盘批次含骨架且补不到真身、被丢弃的条数。 */
    writeDropped: 0,
    /** 写盘批次含骨架但无法回盘、整批拒绝的次数。 */
    writeUnfixed: 0,
    /** 宿主 `session-data` 视图补丁：本次被包装成惰性视图的次数。 */
    dataViewPatched: 0,
    /** 视图补丁：每次 getter 命中视图（**省掉一次宿主整段拷贝**）的次数。 */
    dataViewCopiesAvoided: 0,
    /** 视图补丁：探测失败/包装抛错而退回真数组的次数（fail-open）。 */
    dataViewFallbacks: 0,
    /** D1：`snapshotEvents` 全范围调用返回惰性视图的次数。 */
    snapshotFullViews: 0,
    /** D1：`snapshotEvents` 仍返回**真数组且长度 == seq** 的次数（真机应为 0；能非零）。 */
    snapshotFullArrays: 0,
    /** D1：`snapshotEvents` 视图补丁探测失败/抛错而 fail-open 的次数。 */
    snapshotViewFallbacks: 0,
    /**
     * 新建普通会话（无账本、无继承段、prefixLength=0）里"像壳"的事件按真身放行的次数。
     *
     * 这些会话不可能被壳化（窗口化门槛 3000 条），所以 `action=degrade` 在此改为放行，
     * 计数用于观测"首轮写盘曾走到该分支"，**不是**拒绝计数。
     */
    writeDegradeNewSession: 0,
    /** 逐 seq 判：offender 落在本次新增尾部（`seq >= prefixLength`）→ 不可能是壳，计一次放行。 */
    writeDegradeTailSeq: 0,
    /** W-06：写水位未知（<=0 / NaN / undefined）时按 offender 处理的批次数。 */
    writeDegradePrefixUnknown: 0,
    /** 逐 seq 判：offender 无载荷（`hasRealPayload === false`）→ 不计违规。 */
    writeDegradeNoPayloadOffender: 0,
    /** issue #14：七个条件齐备 + 元数据核对通过 → 放行的批次数（**可非零**）。 */
    selfShelledMetadataAllows: 0,
    /** issue #14：走原守卫、仍按 `source-self-shelled` 拒写的批次数（**可非零**）。 */
    selfShelledRejects: 0,
    /** issue #15：元数据核对拒绝的次数（原因码见 `SFP-WRITE-SELF-SHELLED-META-REJECT`）。 */
    selfShelledMetaRejects: 0,
    /** 逐 seq 判：整批 offender 为 0 → 放弃回补、按真身放行的次数。 */
    writeDegradeAllowBatch: 0,
    /** 骨架缺来源标记的条数（标记在拷贝中丢失，无法定位磁盘）。 */
    seedNoSource: 0,
    /** 继承段里无来源标记、因而保持完整的条数（窗口化可能退化的指标）。 */
    skeletonNoProvenance: 0,
    /** 因「刚从骨架回盘建出」而跳过立即窗口化的次数（缺陷 D）。 */
    windowSkippedFresh: 0,
    /** 走 fork/restore 快路径（跳过深拷贝 + 深冻结）的次数。 */
    fastRestore: 0,
    /** 判定过但放弃快路径的次数。 */
    fastRestoreSkip: 0,
    /** A10：0.3.0 prepare 从 SessionData 成功产出 seed 的次数。 */
    prepareSeedProduced: 0,
    /** A10：SessionData 取不到 seed（fail-open 走宿主通道）的次数。 */
    prepareSeedAbsent: 0,
    /** A10：`ensureCreatePatch` 走 0.3.0 `fromData` 通道武装成功的次数。 */
    fromDataArmed: 0,
    /** R5-04：`Session.fromData` 非插件调用**原样委托**的次数（宿主正常调用会增长）。 */
    fromDataPassThrough: 0,
    /** CV-05：把位置参形状喂给 `fromData` 的次数（应恒 0）。 */
    fromDataCreateMisuse: 0,
    /** CV-01：swap 期间**同时**持两份大结构（整份 nextLog + replaced）的次数，应为 0。 */
    swapDoubleStructures: 0,
    /** tail 视图化兜底：`log` 不可索引而退化为数组的次数（应恒 0，**可非零**）。 */
    tailFallbackArrays: 0,
    /** R5-01/02/03：尾窗覆盖视图的**写穿**次数（slot 赋值 / push）。 */
     tailWritesThrough: 0,
    /** R5-01/02/03：尾窗覆盖视图被 clear / `length=0` 的次数。 */
     tailOverlayClear: 0,
    /** R5-01/02/03：尾窗覆盖视图被要求**整段真数组**的次数（可失败断言，真机应 0）。 */
     tailFullArrays: 0,
    /** R5-01/02/03：覆盖视图 `length` 被改小（非 0）的次数。 */
     tailResizes: 0,
    /** CV-03：按缺失 seq 最小覆盖区间稀疏读、仍未补到真身的次数（fail-open）。 */
    sourceRunReadMiss: 0,
    /** 快路径里自己克隆 + 深冻结的合成尾部事件条数。 */
    fastRestoreTail: 0,
    /** 快路径的判定 + 克隆累计耗时。 */
    fastRestoreMs: 0,
    /** 因「写入批次含骨架」而**临时扩窗再收回**的次数（见 `expandWindowForWrite`）。 */
    windowWriteExpand: 0,
    /** 冷启动后裁剪 `coldLogMemo` 的事件数（常驻优化，见 `trimColdMemo`）。 */
    memoTrimmed: 0,
    /** 骨架补回 `data.turn`/`data.step` 的条数。 */
    turnStepPatched: 0,
    /** `model/selection` 的 provider/model 从 `request/header` 逐字恢复成功的条数。 */
    modelSelectionRecovered: 0,
    /** 写盘验证里被判「合法空正文」放行的条数（只在**无强壳证据**时计数）。 */
    legitEmptyText: 0,
    /** 只有弱壳证据、按「不凭形状判壳」放行的计数（诊断用）。 */
    tailAllowed: 0,
    /** 写盘：靠「区间判据」（`seq < prefixLength`）救回的漂移壳数。 */
    writeShellRepairedByRange: 0,
    /**
     * 写盘：判定处**现算**前缀边界时发现读数与快照不同（`refreshBoundary` 改小了
     * `record.prefixLength`）→ 重取读数的次数（只增，不参与判定）。
     */
    writePrefixStaleDetected: 0,
    /**
     * create/fork 溯源：读取侧指纹（`seedFingerprintOf`）在账本里**查不到**的次数
     * （LRU 淘汰 / 写入侧未登记 / 格式错位；每次 miss 都计数，首个 miss 打唯一码）。
     *
     * **getter**：真正的计数在模块级（`sourceOfSeed` 是模块级函数，见
     * {@link provenanceLookupMissCount}）；`{ ...stats }` 会取到值，汇总行照常可读。
     */
    get provenanceLookupMiss() { return provenanceLookupMissCount },
    /** 读取侧指纹与写入侧/profile 侧实现**格式不一致**的次数（打 `SFP-PROVENANCE-FP-MISMATCH`）。 */
    get provenanceFpMismatch() { return provenanceFpMismatchCount },
    /** P1：「补丁没挂上 ≠ 正常跳过」的次数（`SFP-WINDOW-PATCH-MISSING`）。 */
    get windowPatchMissing() { return windowPatchMissingCount },
    /**
     * P0-3：`stop()` 撤补丁时**跳过**的项目数（当前值已不是我们的实现 = 被新实例/第三方接管）。
     * >0 说明发生过"旧 stop 晚于新 apply"，那次 stop **没有**破坏新补丁。
     */
    windowStopSkippedForeign: 0,
    /**
     * B：写盘时「**弱证据 + 正文已清空**」但回补不到真身的条目，按区间/保留集判为
     * **真身**（`seq >= prefixLength` 或命中 `record.keepEvents`）→ 放行、不拒批、不回补的条数。
     */
    writeWeakEmptyRealByRange: 0,
    /** 写盘：同类条目但 `seq < prefixLength` 且不在保留集 → 判**壳**并拒批的条数。 */
    writeWeakEmptyShellRejected: 0,
    /**
     * P0-1：`probeBeyond` 因「索引被收窄 / 内存记录说该 seq 已落盘」而**判不出来**
     * （保守不放行）的次数。>0 意味着写盘曾被保守拒绝过（宁可拒写，不可写重复 seq）。
     */
    probeUncertain: 0,
    /**
     * P0-2：压缩期 `eventAt` 取不到真身、按「空消息跳过」处理的条数
     * （旧行为是抛 `SHELL-DATA-UNMATERIALIZED` 直接中断压缩）。
     */
    compactionHoleMiss: 0,
    /**
     * ① 不可壳化类型（`unshellableReasonOf !== undefined`）带弱证据时，**跳过**
     * "可疑壳"统计的条数（这些类型本来整条保留真身，弱证据不构成壳化证据）。
     */
    weakEvidenceSkippedUnshellable: 0,
    /** C-R4 ①：压缩期批量读的 `rangeRead` 次数 / 块缓存命中条数（诊断成本侧）。 */
    compactionBatchReads: 0,
    compactionBatchHits: 0,
    /** I：一次快照的合并解码量触顶 {@link SNAPSHOT_DECODE_BUDGET} 的次数。 */
    snapshotDecodeBudgetCapped: 0,
    /** I：因预算触顶而**改为按需物化**（惰性事件）的事件条数。 */
    snapshotDecodeDeferred: 0,
    // ---- 会话驻留限量（P0：多会话不释放）----
    /** 驻留上限（`MAX_RESIDENT_SESSIONS`；getter，不进清零）。 */
    get residentCap() { return MAX_RESIDENT_SESSIONS },
    /** 当前驻留记录数（getter）。 */
    get sessionRecordsResident() { return compactSessionRecords.size },
    /** 因驻留超限被动过（降档/释放）的会话数。 */
    sessionRecordsEvicted: 0,
    /** 有候选但被 pin / ACTIVE_MS 保护而没动的次数。 */
    sessionRecordsPinned: 0,
    /** 其中走 `release()`（容器已摘除）的次数。 */
    evictedReleased: 0,
    /** 其中只做"降档"、**不摘 record/container** 的次数。 */
    evictedRefsOnly: 0,
    /** `keepEvents` 被收缩掉的条目数（只收缩可从盘上重取的）。 */
    keepEventsShrunk: 0,
    /** 丢掉的壳对象图条数（快照缓存 + 宿主 eventsSnapshot + 块缓存）。 */
    shellObjectsDropped: 0,
    /** 被"活跃保护"挡下（`evictPinned`）的次数。 */
    evictPinned: 0,
    /** 估算的被降档/释放字节数（只进汇总，不参与判定）。 */
    evictedBytesEstimate: 0,
    /** E：`surfaceInvariantOf` 走「只查壳集合、不取事件体」的 packed 快路径次数。 */
    surfaceInvariantPackedShortcuts: 0,
    /** E：`surfaceInvariantOf` 真正 `log[seq]` 取事件体的次数（升序顺序访问；packed 快路径为 0）。 */
    surfaceInvariantBodyReads: 0,
    /** 写盘：区间内事件回补不到真身 → 整批拒绝的次数（绝不静默写壳）。 */
    writeShellUnrepairable: 0,
    /** 合法空正文放行条数（无壳证据 + 盘上同样为空）/ 被拒的壳条数（含证据，见 SFP-WRITE-SHELL-REFUSED）。 */
    writeLegitEmptyPassed: 0,
    writeRefusedSeqs: 0,
    /** legacy 同组强证据豁免命中的次数（与 write-guard 同码同义）。 */
    /** 读侧因弱证据而触发按需物化的条数（合法空文本块也会 +1；只计数、不逐条打日志）。 */
    weakEvidenceRefetch: 0,
    /**
     * A#1：读侧「**盘上也确认是合法空载荷**」的条数（`confirmedSeqs` 的写入次数）。
     *
     * 口径 = 已落盘区内存判假（弱证据/空载荷）→ `surface-forced-real` 读回盘上**同形态**
     * 的事件 → 记进该 record 的 `confirmedSeqs`。之后同一 seq 不再 forced 读盘
     * （`isGenuineEvent` 命中即判真）。总量受 {@link CONFIRMED_SEQ_LIMIT} 约束。
     */
    legitEmptyConfirmed: 0,
    /**
     * A#1：**当前** `confirmedSeqs` 集合大小（盖器，不随汇总清零）。
     *
     * 每个 record 一个 Map，LRU 上限 {@link CONFIRMED_SEQ_LIMIT}；这里报最近一次
     * 变更的那个 record 的大小（真机/夹具都只有一两个活跃 record）。
     */
    confirmedSeqsSize: 0,
    shellWeakEvidence: 0,
    /** `model/selection` 既恢复不出、也不完整 → 保留原样并计数的条数（不再抛错）。 */
    modelSelectionUnrecoverable: 0,
    /** 窗口化内部断言失败 → 禁用窗口化的次数（纯优化失败，不影响会话可用）。 */
    windowFailures: 0,
    /** packed 接管抛错 → 发生回滚/跳过的次数。 */
    packedFailures: 0,
    /** packed 前缀 surface 节点按需取失败、跳过断言（不炸开屏）的次数。 */
    packedPrefixFetchSkipped: 0,
    /** packed 前缀真身按需取**命中块缓冲**的次数（不需要 rangeRead）。 */
    packedFetchHits: 0,
    /** packed 前缀真身按需取**单点读**的次数（每次只请求 1 条；性能回归的关键指标）。 */
    packedFetchBlocks: 0,
    /** 这些按需读一共读回多少条事件（单点路径下 ≡ packedFetchBlocks）。 */
    packedFetchEvents: 0,
    /** 单点事件 LRU 淘汰掉的条数（上限 {@link PACKED_FETCH_LRU_EVENTS}）。 */
    packedFetchEvictions: 0,
    /** 单点事件 LRU 的常驻字节估算：`条数 × 4600`（真机实测 4,600 B/事件）。 */
    packedFetchBlockBytes: 0,
    /** 红线：壳断言/need 扫描里取事件体的次数（元数据路径应为 0，可失败断言）。 */
    prepareNodeBodyReads: 0,
    /** 红线：一次按需读 = 一个 run = 被请求的那 1 条（计数）。 */
    sparseReqs: 0,
    /** 红线：按需读回的事件条数（= sparseReqs；按实际请求条数统计）。 */
    sparseBytes: 0,
    // ## 已删除的死计数（2026-12-14）：`sparseRunsCoalesced` / `blockReads`。
    // 两者全文件**没有自增点**（仅定义、汇总行打印、flush 置 0），恒 0 会误导读者。
    // "没有块读"的证据改为**代码层**：全文件无 `PACKED_FETCH_BLOCK` 块对齐逻辑（见报告 grep）。
    /** `tryPackedShell` 被**尝试**的次数（纯 packed 负载下汇总行的存活依据）。 */
    packedAttempts: 0,
    /** packed **成功接管**的次数。 */
    packedApplied: 0,
    /** packed 回滚失败次数（独立计数，进 WINDOW 汇总行）。 */
    packedRollbackFailures: 0,
    /** `session.log` 形状非预期（不是数组/容器）→ 跳过校验的次数（不抛）。 */
    logShapeUnexpected: 0,
    /** A-R4：读期体检判定为「导入可疑」而整条降级为全量真身的会话数。 */
    importSuspectSessions: 0,
    /** A-R4：可疑导入会话的 provenance 自指登记**失败**次数（不许静默）。 */
    importProvenanceUnregistered: 0,
    /** A-R4：可疑导入会话的 provenance 自指登记**成功**次数。 */
    importProvenanceSelfRegistered: 0,
    /** A-R4：可疑结论按原因码分类的计数（`seq-non-dense` / `no-request-header` …）。 */
    importSuspectByReason: Object.create(null),
    /** 壳 seed 被打上骨架标记的条数。 */
    shellMarked: 0,
    /** 列存接管的只读会话数（形态 B）。 */
    compacted: 0,
    /** 列存前缀里「真正走列式编码」的事件条数（扣掉保留集）。 */
    compactPrefixEvents: 0,
    /** 写时切换次数（每次写入都会请求，真切换一次）。 */
    compactWrites: 0,
    /** 列存/ packed 会话**原地追加**（保持列存表示、不 decompact）的次数。 */
    compactInPlaceAppends: 0,
    /**
     * 列存前缀**惰性包装**条数（快照里 `seq < prefixLength` 的零真身访问形态）。
     *
     * 口径 = `compactSnapshot` 用 `compactLazyOf()` 造出的条数；它 + 保留集条数 +
     * 尾部条数 = 快照总条数（前缀里不允许再出现"立刻物化的真身"）。
     */
    compactLazyBuilt: 0,
    /** 列存惰性事件被访问而**物化**的次数（`.data` / `sourceEventSeqs` getter）。 */
    compactLazyMaterializations: 0,
    /** 列存惰性事件物化失败而抛 `SFP-LAZY-EVENT-MATERIALIZE-FAIL` 的次数（期望恒 0）。 */
    compactLazyMaterializeFails: 0,
    /** 列里取不到 `type`/`time` → 不造惰性包装、回退 `log[seq]` 的条数。 */
    compactLazySkipped: 0,
    /**
     * 列存会话上 `push-append` **原地追加**（保持列存表示、不 decompact）的次数。
     *
     * 用户定案：追加是**唯一**允许的变更形态，且不许触发写时切换
     * （`decompact` 会把整段前缀物化成真数组 = 内存收益归零）。
     */
    compactAppendIncremental: 0,
    /**
     * `push-append` 被**降级**成 `decompact`（写时切换）的次数 / 其它变更触发切换的次数。
     *
     * 用户定案：追加是**唯一**允许的变更形态，且不许触发写时切换
     * （`decompact` 会把整段前缀物化成真数组 = 内存收益归零）。
     *
     * 所以 `push-append` 分支**永远**走 `compactAppendIncremental`、绝不进这里；
     * 本计数器只由「非追加变更」的写时切换递增（阶段 3 收口后连这条也应消失）。
     * 追加路径上它的不变量是**恒 0** —— 探针 `[6d]` 直接断言这两个值
     * （`compactAppendIncremental=追加数`、`compactDemoteAppend=0`）。
     */
    compactDemoteAppend: 0,
    /** A-P0：非 `push-append` 变更被**显式拒绝**的次数（抛 `SFP-COMPACT-MUTATE-UNSUPPORTED`）。 */
    compactMutateUnsupported: 0,
    /** setLength/显式长度变更的合法 onMutate kind 次数（不再记入 unsupported）。 */
    compactSetLengthMutations: 0,
    /** 继承来源：用 parent-file 兜底成功的次数。 */
    inheritedSourceByParentFile: 0,
    /** 继承来源：多个候选通过边界且前缀等价、确定性取一的次数。 */
    inheritedSourceAmbiguous: 0,
    /** 继承来源：最终 fail-closed 的次数。 */
    inheritedSourceUnknown: 0,
    /** eager 前缀写回被容器 admission/越界拒绝的次数（尊重 evictedEver/limit，不绕过）。 */
    compactEagerRejected: 0,
    /** replaceVisible in-place 变更次数（合法，不再记为 unsupported）。 */
    compactInPlaceMutations: 0,
    /** in-place 切换完成 record 生命周期（switched/container/store 释放）的次数。 */
    compactInPlaceSwitches: 0,
    /** in-place 切换中 target 事件无法证明为真身、已显式标记为骨架的条数。 */
    compactInPlaceUnresolved: 0,
    /** in-place 有损事件按 INPLACE_ORIGINAL_SEQ 从磁盘成功解析回真身的条数。 */
    compactInPlaceResolvedOriginal: 0,
    /** A-P0：读面 `seq >= boundary` 取不到真身、按红线抛 `SFP-SURFACE-DATA-UNAVAILABLE` 的次数。 */
    surfaceDataUnavailable: 0,
    /** P0-1：标量消费者（session/title、eventsNewestFirst、assertModelSelectionAt）跳过尾部缺条的次数。 */
    surfaceDataSkipped: 0,
    /** A-R9-1：容忍判定命中的**函数名**分桶（观测误用：哪个消费者被容忍）。 */
    toleranceMatched: Object.create(null),
    /** A-R9-2：栈帧被打断（帧数 < 上限）的次数。 */
    toleranceStackTruncated: 0,
    /** P0-1（.107）：写路径里为「尾部拿不到内存真身」做**单条直接读盘**成功的次数。 */
    /** P0-1（.107）：写路径直接读盘也拿不到、按红线抛错的次数（>0 才允许抛）。 */
    /** 假设 A：请求上界越过 total（seq >= total）的次数（夹紧后不抛）。 */
    seqOutOfRange: 0,
    /** 第5次复验：`seq >= persisted` 的追加事件直接取自内存（不读盘）的次数。 */
    unpersistedTailDirectUses: 0,
    /** 第5次复验：未落盘且内存也没有（真缺失）的次数。 */
    unpersistedTailMissing: 0,
    /** ② 归因：已落盘区读盘兜底时内存里**没有**事件的次数。 */
    surfaceForcedRealMemoryUndefined: 0,
    /** ② 归因：已落盘区读盘兜底时内存里有事件但被判假的次数（该修内存侧）。 */
    surfaceForcedRealMemoryShell: 0,
    /** 第 7 次真机：surface 区（`seq >= boundary`）拒绝壳化的次数。 */
    surfaceShellRefused: 0,
    /** 第 7 次真机：boundary 收缩后把新 surface 区恢复成真身的次数。 */
    surfaceShellsRestored: 0,
    /** P1-5：boundary 收缩/新 surface 后由 `pinSeqs` 新 pin 的 seq 数。 */
    surfacePinnedByBoundary: 0,
    /** 第 7 次真机：`columnShellOf` 里因类型不可壳化而拒绝出壳的次数。 */
    shellUnshellableRejected: 0,
    /** B-R9-1：`decompact` 重新登记时检测到 BY_ID 已被新 record 接管、拒绝覆盖的次数。 */
    registerStaleRecordSkips: 0,
    /** B-R8-5：`decompact` 切换后清掉切换前快照/惰性批次的次数。 */
    decompactClearedCaches: 0,
    /** P1-4：通道回滚失败（`applied=broken`）的次数。 */
    channelRollbackFailures: 0,
    /** P2-6：`onMutate` 抛错时容器**已经变更**的次数（调用方不得重试同 seq）。 */
    compactMutateAfterContainerChanged: 0,
    /** B-R8-1：注销后 CONTAINERS 仍残留映射的告警次数。 */
    containerLeakGuards: 0,
    /** D#2：列存 `materialize()` 的调用次数 / 返回事件条数累计。 */
    materializeCalls: 0,
    materializeSeqsTotal: 0,
    /** 列存会话上触发的整段 `snapshotEvents()` 次数 / 事件数 / 累计耗时。 */
    compactSnapshots: 0,
    /** 红线 1：compactSnapshot 返回惰性视图的次数（不建整段数组）。 */
    compactSnapshotViews: 0,
    /** 契约确需真数组时的次数（**仅**显式 `options.need === 'array'`）。 */
    compactSnapshotArrays: 0,
    /** 消费者三分类（显式 need；未知→tail）：各自服务次数。 */
    /** 外部仍传 `need:'checkpoint'`（已无内部调用方）而被安全降级为 tail 的次数。 */
    checkpointRetired: 0,
    /** A4：外部传入已退役的 `need:'full'` → 安全降级为 tail 的次数。 */
    fullRetired: 0,
    /** A5：写侧遇到 `unknown` 载荷判定（不当作载荷丢失）的次数。 */
    payloadUnjudgedWrite: 0,
    /** 统一失效判据：**只能靠长度**判定的次数（理想恒 0；非 0 说明身份/revision/指纹都拿不到）。 */
    staleViaLengthOnly: 0,
    /** snapshotCache 因身份/revision 判为失效而被删除的次数。 */
    snapshotCacheInvalidatedByIdentity: 0,
    tailServed: 0,
    /** tail 视图按 seq 单点稀疏读的次数 / LRU 命中 / 单点读不回。 */
    sparseSeqReads: 0,
    sparseSeqCached: 0,
    sparseUnresolved: 0,
    /** 调用方未显式传 need（→ 按 tail 处理）的次数。 */
    consumerNeedUnknown: 0,
    /** surface 前后分离：请求整段落在 boundary 之后（只读 surface）的次数。 */
    surfaceOnlyReads: 0,
    /** 全量快照里用**列存合成壳**（零磁盘）的前缀条数。 */
    snapshotPrefixShells: 0,
    /** 累计：快照里因「合不出壳」而回退到 `log[seq]`（会触发块读）的条数。 */
    snapshotPrefixFallbackReads: 0,
    /** 累计：快照合并读的区间段数与实际读回条数（用户定案：合并连续）。 */
    snapshotMergedRuns: 0,
    snapshotMergedEvents: 0,
    /** 合并区间读**真实解压**的条数（所有区间 `events=` 之和；停顿主体口径）。 */
    snapshotMergedDecodedEvents: 0,
    /** 方案 A：构造出的惰性事件数 / `.data` 被访问而物化的次数 / 写盘前强制物化条数。 */
    lazyEventsBuilt: 0,
    lazyEventMaterializations: 0,
    /** 惰性批次合并读的区间数 / 真实解压条数（一次批量，不是逐条）。 */
    lazyBatchRuns: 0,
    lazyBatchDecodedEvents: 0,
    /** retired 批次重跑整批的次数 / 批次重跑耗尽后落单条读的次数。 */
    lazyBatchRebatches: 0,
    lazyBatchRetiredSingleReads: 0,
    /** 惰性批次淘汰时**误伤别的会话**的次数（按会话分组后期望恒 0）。 */
    lazyBatchEvictedForeign: 0,
    /** E#1：惰性批次缓存的当前总字节数 / 被预算淘汰的条目数。 */
    lazyBatchCacheBytes: 0,
    lazyBatchCacheTrimmed: 0,
    /** E#1：按 LRU 淘汰的会话桶数。 */
    lazyBatchBucketEvicted: 0,
    /** 无 `sessionId` 的**全局** `retireLazyBatches()` 被调用次数（会作废其它会话的当前批次）。 */
    lazyRetireAll: 0,
    /** 惰性 `data` getter 物化失败而抛错的次数（SFP-LAZY-EVENT-MATERIALIZE-FAIL）。 */
    lazyMaterializeThrows: 0,
    /** 序列化前统一物化（materializeLazyForSerialize）替换的惰性事件条数。 */
    lazyEventsMaterializedForSerialize: 0,
    /** 惰性批次区间读失败次数（已带 SFP-LAZY-BATCH-READ-FAIL 码）。 */
    lazyBatchReadFails: 0,
    /** hydrate 推进失败次数（已带 SFP-PROJ-HYDRATE-MATERIALIZE-FAIL 码）。 */
    projectionHydrateMaterializeFails: 0,
    lazyEventsMaterializedForWrite: 0,
    /** 惰性事件无法物化的次数（含用户可见通道成功投递的次数）。 */
    lazyEventFallbacks: 0,
    lazyEventFallbacksUserVisible: 0,
    /** 完整历史快照缓存命中 / 未命中次数。 */
    snapshotCacheHits: 0,
    /** 快照出口按 id 兜底：命中容器记录但对象换了（副本）的次数。 */
    snapshotIdFallbackMiss: 0,
    /** 快照出口确认「本插件从未接管该会话」→ 走宿主原实现的次数。 */
    snapshotNoContainer: 0,
    /** 0.3.0：packed `snapshotEvents` 委托 `session.data` 命中次数（零盘读、返回真身）。 */
    snapshotDataDelegateHits: 0,
    /** 委托判据未通过次数（reason 分桶；随后仍走既有 packed 真身路径）。 */
    snapshotDataDelegateMisses: 0,
    /** 完整真身校验累计检查的事件条数（首次全量 + 后续增量/哨兵）。 */
    snapshotDataDelegateValidatedEvents: 0,
    /** 完整校验从头重算（首次/身份变化/长度收缩/失败修复/哨兵发现可疑）的次数。 */
    snapshotDataDelegateFullScans: 0,
    /** 只校验新增区间的增量次数。 */
    snapshotDataDelegateIncrementalScans: 0,
    /** 委托返回值形态：宿主持久 frozen 数组 / 插件 data 视图（都零盘读）。 */
    snapshotDataDelegateArrays: 0,
    snapshotDataDelegateViews: 0,
    /** 委托调用本身抛错的次数（计数 + 首次码；随后 log 路径兜底）。 */
    snapshotDataDelegateErrors: 0,
    /** 委托 miss 的 reason 分桶（有界枚举）。 */
    snapshotDataDelegateReasons: Object.create(null),
    /** `requestHeader`/`requestContext` 因目标事件真身取不到而回退宿主原实现的次数。 */
    requestGetterFallback: 0,
    snapshotCacheMisses: 0,
    /** 累计：缓存**增量续建**命中次数（只补新尾部，前缀复用缓存数组）。 */
    snapshotCacheExtends: 0,
    /** 快照缓存失效次数（事件改写/追加/回填/边界变化，正确性红线）。 */
    snapshotCacheInvalidations: 0,
    /** 追加尾部/写盘回补时**保留**快照缓存的次数（应由 EXTEND 续建，不重建）。 */
    snapshotCacheKeptOnAppend: 0,
    /** eager 写路径：判定为「真前缀改写」而置 stale 的次数 / 判定为「非前缀写」的次数。 */
    eagerStaleHits: 0,
    eagerStaleMisses: 0,
    /** boundary 想「变大」但被拒绝的次数（避免 install 时刻 tailEvents 陈旧引用）。 */
    boundaryGrowSkipped: 0,
    /** C-R9-1：windowed 自己的 boundary 总数/边界不同步计数（与 packedShellStats 的那份分开）。 */
    boundaryDesyncs: 0,
    /** 边界重算导致快照作废（不清列）的次数。 */
    snapshotCacheClearedOnBoundary: 0,
    /** stale 列按当前真身重建的次数（重建后壳重新可用）。 */
    columnsRebuilds: 0,
    /** R5-08：列重建的单份全量数组分配次数（每次重建 +1；数组长度 = prefix，引用级）。 */
    columnRebuildArrays: 0,
    /** `markColumnsStale` 被调用的次数（按 reason 打出 `SFP-COLUMNS-STALE`）。 */
    columnsStaleMarks: 0,
    /** 重建列被跳过的次数（输入含壳/不连续/读不到；保持 stale = 回退真身）。 */
    columnsRebuildFailed: 0,
    /** 空 data 壳被拒收的次数（REQUIRED / contract B 类型不许给空壳）。 */
    shellEmptyDataRejected: 0,
    /** `snapshotEvents` 的调用栈里出现 `dsh-session-projection` 的次数（每 turn 重折的判据）。 */
    projectionFoldSnapshots: 0,
    /**
     * O-030-4（2026-12-14）：宿主 0.3.0 新增 `Session.readEvents()`（async），并把
     * `eventAt` / `snapshotEvents` 标为 **@deprecated**。这里统计 readEvents 包装的落地情况。
     *
     * - `readEventsPatched`：成功给**原型**装上 `readEvents` 包装的个数（一次安装 +1）；
     * - `readEventsFallbacks`：`readEvents` 包装内部**退化为直通**原实现的次数
     *   （形状判不出 / 非 Promise 返回 / 非窗口化会话——这三种都只让读口保持宿主语义）；
     * - `readEventsDelegated`：正常复用 `snapshotEvents` 出口判定的次数（**走同一套壳判定**）。
     */
    readEventsPatched: 0,
    readEventsFallbacks: 0,
    readEventsDelegated: 0,
    /** Q-4：readEvents 把惰性视图物化成**真数组**（引用级，不复制事件对象）的次数。 */
    readEventsMaterialized: 0,
    /** Q-4：readEvents 拿到的已经是真数组、原样直通的次数。 */
    readEventsPassThrough: 0,
    /** 容器数字键 `get` 的总调用次数（观测用）。 */
    containerGetCalls: 0,
    /** boundary 重算次数 / 其中「边界缩小」次数。 */
    boundaryRecomputes: 0,
    boundaryShrunk: 0,
    /** 前缀快照里因不可物化（`materialize` 抛错/无此方法）而回退读盘的条数。 */
    snapshotPrefixShellsSkipped: 0,
    compactSnapshotEvents: 0,
    /** 快照出口回盘修复的壳数 / 拒绝数（硬不变量观测）。 */
    exitShellRepaired: 0,
    exitShellFail: 0,
    /**
     * 出口**合法放行**的前缀壳数。
     *
     * ## X-01（2026-12-12）之后这个计数**应当恒为 0**
     *
     * 用户定案：所有可访问出口都必须返回真身。过去这里统计的是
     * 「`seq < boundary` 直接交壳」的条数（"合法"是因为前缀从不参与断言），
     * 现在前缀一律**批量回盘物化后交真身**，物化不到就抛 `SHELL-DATA-UNMATERIALIZED`。
     * 唯一还会放壳的是 `allowShell: true` 的**显式**调用（纯标量消费者）。
     */
    exitShellAllowed: 0,
    /** X-01：前缀壳**批量物化**成功的条数（同一次快照内按 seq 去重后统计）。 */
    exitPrefixMaterialized: 0,
    /** X-01：前缀段批量 `rangeRead` 的次数。 */
    exitPrefixReads: 0,
    /** X-01：物化失败（该段读完仍缺 seq）而 fail-closed 抛错的条数。 */
    exitPrefixUnmaterialized: 0,
    /** X-01：`allowShell: true` 的显式壳调用次数。 */
    exitShellExplicit: 0,
    /** R5-C1：`allowShell:true` 时实际交出的壳条数（known-real/unknown 不再抛）。 */
    allowShellDelivered: 0,
    // 审计 #5：`allowShellViolations` **已删除** —— 两处 `if (allowShell === true)`
    // 都在它之前 `return event`，该计数在结构上恒不可达（与 `c2534b8` 删 `blockReads` 同口径）。
    /** X-02：swap 后未提交前，出口用 `readStagedPrefixReal` 补回真身的次数 / 条数。 */
    // defensive, unreachable —— X-02 出口兜底在 swap 生命周期内不可达（set:5055 / delete:5124/:5143 之间无 yield）；这两个计数恒 0，不要拿它们当 "X-02 工作过" 的证据
    exitStagedRealFallbacks: 0,
    exitStagedRealEvents: 0,
    /** X-02：`tryWindow` 换入后抛错并**回滚**的次数（期望恒 0）。 */
    swapRollbacks: 0,
    /** R5-05：swap 期同时持有的原真身引用峰值（按需回读方案下恒 1，可非零）。 */
    swapOriginalsPeak: 0,
    /** R5-05：回滚时需还原的 seq 数峰值（替代原近全长引用表；**可非零**）。 */
    swapRollbackSeqsPeak: 0,
    /** R5-05：回滚期稀疏单点回读次数。 */
    rollbackSparseReads: 0,
    /** R5-05：回滚期盘上也读不到原真身、且锚点顶不上的次数（fail-closed 可见）。 */
    rollbackReadMiss: 0,
    /** W6：因"可物化来源装不下将被壳化的 seq"而跳过窗口化的次数。 */
    windowUnaddressable: 0,
    /** 前缀放壳且**类型未知**（`payloadSurfaceOf` 给 unknown）的事件数（只计数，不逐条打日志）。 */
    snapshotUnknownShellAllowed: 0,
    /** `replaceAll` 复制盘上弱证据壳被拒的次数（内存侧有真载荷）。 */
    copiedWeakShellRefused: 0,
    /** `replaceAll` 复制盘上弱证据壳但两侧都无载荷（合法空正文）的次数。 */
    copiedLegitEmptyShell: 0,
    /** `replaceAll` 拒绝复制里由**逐条弱证据路径**比对命中的次数（覆盖 `hasRealPayload` 盲区）。 */
    copiedWeakShellRefusedByPath: 0,
    // ---- 稀疏读物化（投影前缀）----
    /** 稀疏读实际发起的 `rangeRead` 次数。 */
    projectionPrefixReads: 0,
    /** 稀疏读回来（含区间内非目标 seq）的事件总条数。 */
    projectionPrefixEvents: 0,
    /** 稀疏读回来的估算字节数。 */
    projectionPrefixBytes: 0,
    /** 稀疏读累计耗时（ms）。 */
    projectionPrefixMs: 0,
    /** 前缀真身缓存命中次数（每次用缓存顶替一次壳）。 */
    projectionPrefixCacheHits: 0,
    /** 因规模/段数超限而**放弃读盘**（保持交壳）的次数。 */
    projectionPrefixReadSkipped: 0,
    /** 读盘失败（异常/空结果）而放弃的次数（保持交壳，不抛）。 */
    projectionPrefixReadFailed: 0,
    /** 读回来的事件没通过 `isGenuineEvent`（仍按壳处理）的条数。 */
    projectionPrefixUntrusted: 0,
    /** D：`override` 覆盖表超 8k 条而按 LRU 淘汰的次数（封顶内存用）。 */
    projectionPrefixOverrideEvicted: 0,
    compactSnapshotMs: 0,
  }

  /**
   * 列存惰性事件适配层（`seq < prefixLength` 的**访问形态**，见 {@link createCompactLazyAdapter}）。
   *
   * 注入的是本实例闭包里的**同一份** `stats` / `rangeRead`：计数器归一到同一张表，
   * 磁盘兜底走调用方注入的 `rangeRead`（与 `makeLazyEvent` 的兜底读同一通道）。
   */
  const { compactLazyOf, compactRealEventOf } = createCompactLazyAdapter({ stats, rangeRead })

  /**
   * X-02：**已换入前缀壳、但尚未"提交"窗口化**的会话 → 临时回盘上下文。
   *
   * `tryWindow` 从 swap 到 `phase='commit'` 之间若抛错，会话还没进 `patched`、
   * `STATE` 也可能没定义 —— 此时出口既不能交壳、也不能把整段前缀逐条回读
   * （大会话 OOM）。这张表让出口能**精确地**补回被换掉的那批 seq 的真身
   * （见 `readStagedPrefixReal`）。提交/回滚时立刻删除，常驻为 O(1)。
   *
   * @type {WeakMap<object, object>}
   */
  const swapPrefixes = new WeakMap()

  /** 已接上列存容器的会话（WeakSet，不阻止 GC）。 */
  const compactRecords = new WeakSet()

  /**
   * 本实例接管过的列存记录（可迭代，`stop()` 用它还原）。
   *
   * `WeakSet` 不能遍历，而热重载时必须把每一个已换成容器的 `log` 都还原，
   * 否则旧闭包（含 `rangeRead`/列存）会跟着活会话跑到下次重启
   * （`lib/windowed-log.js` 的 `stop()` 注释里记录过同类事故）。
   */
  const compactSessionRecords = new Set()

  /**
   * 列存模块的**惰性**装载位。
   *
   * ## 发布口径（0.5.9 起已更新）
   *
   * `lib/compact-log.js`、`lib/compact-container.js`、`lib/compact-view.js` 均已随
   * npm 包发布，且 `windowed-log.js` 顶部的**静态 import 链已经存在**（compact-view /
   * compact-container 等）；源码与 `npm pack` 解包内容是**同一份完整实现**，不存在
   * “发布包缺文件导致 `ERR_MODULE_NOT_FOUND`”的问题（0.5.8 时代的说明已过时）。
   *
   * 这里的动态 `import()` 仅用于保留装载时序（列存默认关闭时不做额外模块初始化），
   * 不再是规避缺文件的补丁：
   *   - 开关默认关 → 模块可正常解析，只是不触发初始化；
   *   - 开关打开 → `installWindowedLog` 时发起装载，首个会话 prepare 之前
   *     早已就绪；万一还没就绪，该会话**跳过列存**并打 `COMPACT-SKIP`，
   *     绝不半途接一个残缺的容器。
   */
  const compactModules = {
    CompactLog: undefined,
    createHybridContainer: undefined,
    ready: false,
    loading: undefined,
    error: undefined,
  }

  /**
   * 发起列存模块的惰性装载（幂等；只在 `compactEnabled` 为真时调用）。
   *
   * @returns {void}
   */
  function loadCompactModules() {
    if (compactModules.ready || compactModules.loading !== undefined) return
    compactModules.loading = Promise.all([
      import('./compact-log.js'),
      import('./compact-container.js'),
    ]).then(([logModule, containerModule]) => {
      compactModules.CompactLog = logModule.CompactLog
      compactModules.createHybridContainer = containerModule.createHybridContainer
      compactModules.ready = true
      diag('COMPACT modules loaded (compact-log.js + compact-container.js)') //#FSP:30725
      return true
    }).catch((error) => {
      compactModules.error = String(error)
      diag(`COMPACT-SKIP lazy-import ${String(error)}`) //#FSP:307D6
      return false
    })
  }

  /** 已窗口化会话（WeakSet，不阻止 GC）。 */
  const patched = new WeakSet()


  /**
   * 取窗口状态。
   *
   * @param {object} session - Session 实例。
   * @returns {{ start: number, total: number, ranges: { from: number, to: number, events: readonly object[] }[], warned: boolean } | undefined} 状态。
   */
  /** P0-1：`SFP-SURFACE-DATA-SKIPPED` 只打一次（计数每次都 +1，进 WINDOW-COUNTERS）。 */
  let surfaceDataSkipLogged = false

  /**
   * P0（真机 session-<redacted> seq=8541）：`SFP-SURFACE-DATA-SKIP-NOPAYLOAD` 只打一次。
   *
   * 该码表示"读面里一条**本来就没有正文**的事件（`command/run.args=""` 等）取不到真身 →
   * 按原样放行"，**不是**"丢了数据"；计数 `surfaceNoPayloadDirectUses` 每次都 +1。
   */
  let surfaceNoPayloadLogged = false

  /** A-R9-2：容忍判定用的栈深度上限（默认 10 帧不够深链路）。 */
  const STACK_TRACE_LIMIT_FOR_TOLERANCE = 24

  /**
   * A-R9-1：允许触发「标量消费者容忍」的**函数名**（精确匹配，禁止包路径片段）。
   *
   * 早先匹配 `'session-title'` 这种包路径片段会命中**标题生成**路径
   * （`SessionTitleService` 用 `snapshotEvents()` 拼 LLM prompt，需要正文）→
   * 该抛不抛 → prompt 前缀正文是壳 → 标题基于空内容生成（静默错）。
   */
  const SCALAR_ONLY_CALLEES = [
    'foldSessionTitle',
    'eventsNewestFirst',
    'assertModelSelectionAt',
  ]

  /**
   * P0-1：调用方是否**只读标量**（缺一条尾部真身不该让它整单失败）。
   *
   * 命中这些宿主消费者时，`compactSnapshot` 对「尾部拿不到真身」改为**跳过该条**
   * （保留壳、计数、打一次性码），而不是抛错：
   *
   * - `foldSessionTitle` / `session-title`：只要**一条** `session/title`；
   * - `eventsNewestFirst`：只读 `type`（以及命中那条的 `data`）；
   * - `assertModelSelectionAt`：只读 `model/selection` 那几条。
   *
   * 只在**将要抛错**的分支采样一次栈（与 `calledFromCompaction()` 同口径，热路径零开销）。
   *
   * @returns {boolean} 是否标量消费者。
   */
  /**
   * P0-1（.107 复验）：当前调用是否来自**写盘链路**。
   *
   * `compactSnapshot` 同时服务「显示/投影读面」和「写盘取真身」；写盘时抛
   * `SFP-SURFACE-DATA-UNAVAILABLE` 会让第二次 `prompt2` 直接失败（真机 `OK2=False`）。
   * 写路径必须改为**直接单条读盘**，只有盘上也没有才允许抛。
   *
   * 判据（栈帧函数名，精确匹配，禁止包路径片段）：
   * `repairBatch` / `persistBatch` / `originalPersistBatch` / `writeOnce` / `materialize`
   * （`write-guard.js` 与宿主 persistence 的写入口）。
   *
   * @returns {boolean} 是否写盘链路。
   */
  function calledFromWritePath() {
    try {
      const previousLimit = Error.stackTraceLimit
      let stack = ''
      try {
        Error.stackTraceLimit = STACK_TRACE_LIMIT_FOR_TOLERANCE
        const holder = {}
        if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(holder, calledFromWritePath)
        else holder.stack = new Error().stack
        stack = String(holder.stack ?? '')
      } finally {
        Error.stackTraceLimit = previousLimit
      }
      for (const name of WRITE_PATH_CALLEES) {
        if (stack.includes(`at ${name} `) || stack.includes(`at ${name}(`)) return true
      }
      return false
    } catch {
      return false
    }
  }

  /** P0-1：写盘链路的帧名（精确匹配）。 */
  const WRITE_PATH_CALLEES = [
    'repairBatch',
    'persistBatch',
    'originalPersistBatch',
    'writeOnce',
    'materialize',
  ]

  function calledFromScalarOnlyReader() {
    try {
      // ## A-R9-2：必须**抬高** `Error.stackTraceLimit`（默认 10 帧）
      //
      // 深链路 `follow → observeSession → preparedProjections → hydrate → buildCell
      // → snapshotEvents → compactSnapshot` 已 7~8 帧，再套 prefetch/memo 就超 10 →
      // 容忍判不出 → 抛 `SFP-SURFACE-DATA-UNAVAILABLE` → 整单失败。
      // 做法同 `profile.js captureStack()`：临时抬高、try/finally 恢复。
      const previousLimit = Error.stackTraceLimit
      let stack = ''
      try {
        Error.stackTraceLimit = STACK_TRACE_LIMIT_FOR_TOLERANCE
        const holder = {}
        if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(holder, calledFromScalarOnlyReader)
        else holder.stack = new Error().stack
        stack = String(holder.stack ?? '')
      } finally {
        Error.stackTraceLimit = previousLimit
      }
      // 栈被别处截断（抓到帧数明显少于 limit）→ 计数，便于判断容忍是否可靠
      const frames = stack === '' ? 0 : stack.split('\n').length - 1
      if (frames >= 2 && frames < STACK_TRACE_LIMIT_FOR_TOLERANCE - 2) stats.toleranceStackTruncated += 1
      // ## A-R9-1：只匹配**函数名**，不匹配包路径
      //
      // 早先 `stack.includes('session-title')` 会命中该包**任意帧**（含标题**生成**
      // 路径：`SessionTitleService` 用 `snapshotEvents()` 拼 LLM prompt，需要正文）
      // → 该抛不抛 → prompt 里前缀正文是壳 → 标题基于空内容生成（静默错）。
      // 现在只认调用帧里的函数名：`at foldSessionTitle` / `at eventsNewestFirst` /
      // `at assertModelSelectionAt`。
      for (const name of SCALAR_ONLY_CALLEES) {
        if (stack.includes(`at ${name} `) || stack.includes(`at ${name}(`)) {
          stats.toleranceMatched[name] = (stats.toleranceMatched[name] ?? 0) + 1
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  /**
   * P0-1：`assertModelSelectionAt` 的**不许再抛**包装（失败路径专用）。
   *
   * `prepare` 的通道失败分支里已经有一次失败；这条复检再抛一次会让
   * 「本来还能靠窗口化打开的会话」直接打不开。所以这里吞掉异常但**留痕**：
   * 计数 `modelSelectionAtThrew` + 一次性码 `SFP-MODELSELECTION-AT-THREW`。
   *
   * @param {object} session - 会话。
   * @param {number[]} seqs - 待复检的 `model/selection` seq。
   * @param {string} site - 调用点标识。
   * @returns {boolean} 是否复检通过（抛错时 `false`）。
   */
  function safeAssertModelSelectionAt(session, seqs, site) {
    try {
      assertModelSelectionAt(session, seqs, site)
      return true
    } catch (error) {
      stats.modelSelectionAtThrew = (stats.modelSelectionAtThrew ?? 0) + 1
      if (modelSelectionAtThrewLogged === false) {
        modelSelectionAtThrewLogged = true
        diag( //#FSP:322D7
          `SFP-MODELSELECTION-AT-THREW site=${site}`
          + ` id=${typeof session?.id === 'string' ? shortId(session.id) : '(mint)'}`
          + ` err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/windowed-log.js:safeAssertModelSelectionAt（失败路径不再二次抛错）',
        )
      }
      return false
    }
  }

  /** P0-1：`SFP-MODELSELECTION-AT-THREW` 只打一次。 */
  let modelSelectionAtThrewLogged = false

  function stateOf(session) {
    return session === null || session === undefined ? undefined : session[STATE]
  }

  // ==================== 按 sessionId 兜底索引（有界） ====================

  /**
   * 最近接管过的会话（`session.id → session`）**有界保留最近 2 个**。
   *
   * 为什么需要：`stateOf` / `compactRecordOfSession` 都是 WeakMap/对象键索引，
   * `fromRestore`/fork/clone 出来的**新对象**查不到 → 旧实现会静默退回宿主实现。
   * 这里按 id 兜底；对象身份仍是第一优先，id 只用来跨"同一会话的副本"。
   */
  const RECENT_SESSION_LIMIT = 2
  const recentSessionsById = new Map()

  /**
   * W6：`stop()` 时**撤掉**本实例装上的 `Session.create` 补丁。
   *
   * 「窗口化关闭时零副作用」只覆盖安装期；运行期关掉（`stop()` / 热重载）时，
   * 补丁留着一个不再有人消费的 `fastSeeds` 闭包 —— 直接还原成原始 create。
   *
   * @returns {void}
   */
  function undoCreatePatchOnStop() {
    const patch = createPatch
    if (patch === undefined) return
    createPatch = undefined
    // 只在"当前值仍是我们的补丁"时还原：别人（新实例/第三方）接管过就不动
    // （与 `stop()` 里撤原型补丁的同一身份比对口径）。
    if (patch.target?.create !== patch.patched) return
    try {
      Object.defineProperty(patch.target, 'create', {
        value: patch.original, writable: true, configurable: true, enumerable: false,
      })
    } catch {
      // 还原失败：补丁留着，但它只对旧 `fastSeeds` 里的 seed 生效（WeakSet 已空）。
    }
  }

  /** 记住一个已接管会话（按 id；超出上限淘汰最旧）。 */
  function rememberSessionById(session) {
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id === undefined || id === '') return
    recentSessionsById.delete(id)
    recentSessionsById.set(id, session)
    while (recentSessionsById.size > RECENT_SESSION_LIMIT) {
      const oldest = recentSessionsById.keys().next().value
      if (oldest === undefined) break
      recentSessionsById.delete(oldest)
    }
  }

  /** 按 id 取「本插件接管过的那个对象」；没接管过返回 undefined。 */
  function liveSessionById(session) {
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id === undefined || id === '') return undefined
    return recentSessionsById.get(id)
  }

  /** `stateOf` 的 id 兜底（对象键未命中时用）。 */
  function stateOfById(session) {
    const live = liveSessionById(session)
    return live === undefined ? undefined : stateOf(live)
  }

  // ==================== 会话驻留 LRU 限量（P0：多会话不释放） ====================

  /**
   * **同时驻留**的会话记录上限（默认 2，env `DSH_FIRSTPAINT_MAX_RESIDENT_SESSIONS` 覆盖）。
   *
   * 真机 heapUsed 982.9MB ≈ 4.4 个会话（单会话 222.8MB、3 会话 623.6MB），
   * 而 `compactSessionRecords` / `compact-view.BY_ID` 会把**打开过的每个会话**连
   * record + store + session 一起永久持有（只有 `stop()` 才 `releaseCompactForId`）。
   * 这里按 id 做 LRU：超过上限就把"最久未用且不忙"的记录摘掉，让 GC 能回收。
   */
  const MAX_RESIDENT_SESSIONS = (() => {
    const raw = Number(process.env.DSH_FIRSTPAINT_MAX_RESIDENT_SESSIONS)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 2
  })()

  /**
   * "最近活跃"保护窗（默认 5000ms）：这段时间内被 `touch` 过的会话**不淘汰**。
   *
   * 测试缝：`DSH_FIRSTPAINT_RESIDENT_ACTIVE_MS=0` 可关掉该窗口（夹具验证 LRU 用；
   * 生产不设 → 5s 内连续打开的会话都受保护，绝不打断刚用过的那几个）。
   */
  const RESIDENT_ACTIVE_MS = (() => {
    if (process.env.DSH_FIRSTPAINT_RESIDENT_ACTIVE_MS === undefined) return 5000
    const raw = Number(process.env.DSH_FIRSTPAINT_RESIDENT_ACTIVE_MS)
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : 5000
  })()

  /** `sessionId → { lastTouched, pins }`：LRU 排序依据 + 忙碌钉住计数。 */
  const residentState = new Map()

  /** 取（必要时建）某会话的驻留状态。 */
  function residentStateOf(id) {
    let entry = residentState.get(id)
    if (entry === undefined) {
      entry = { lastTouched: 0, pins: 0 }
      residentState.set(id, entry)
    }
    return entry
  }

  /** 标记该会话"刚用过"（LRU 排序依据）。 */
  function touchResident(id) {
    if (typeof id !== 'string' || id === '') return
    residentStateOf(id).lastTouched = Date.now()
  }

  /** 操作期间**钉住**该会话（`prepare`/写盘/snapshot 期间不参与淘汰）。 */
  function pinResident(id) {
    if (typeof id !== 'string' || id === '') return
    residentStateOf(id).pins += 1
  }

  /** 解除钉住（幂等，不会减成负数）。 */
  function unpinResident(id) {
    if (typeof id !== 'string' || id === '') return
    const entry = residentState.get(id)
    if (entry === undefined) return
    entry.pins = Math.max(0, entry.pins - 1)
  }

  /** `SFP-SESSION-EVICTED` 只打一次（计数每次都 +1，进 WINDOW-COUNTERS）。 */
  let sessionEvictedLogged = false

  /**
   * 一个驻留记录的**常驻字节估算**（只进汇总，不参与判定）。
   *
   * @param {object} record - 列存/packed 记录。
   * @returns {number} 估算字节。
   */
  function residentBytesOf(record) {
    const bytes = record?.bytes
    if (typeof bytes === 'number' && bytes > 0) return bytes
    try {
      const measured = record?.store?.residentBytes?.()
      if (typeof measured === 'number' && measured > 0) return measured
    } catch {
      /* 估算失败按尾巴条数兜底 */
    }
    const tailCandidate = record?.tailEvents
    const tail = tailCandidate !== null && typeof tailCandidate === 'object'
      && typeof tailCandidate.length === 'number' ? tailCandidate.length : 0
    return tail * 4600
  }

  /**
   * **降档**一个非可见会话的真身驻留：**保留 `record` 与 container**（宿主随时可用），
   * 只丢**可重建**的那部分内存。
   *
   * ## 为什么不是 `release()`/摘引用（红线）
   *
   * `record.release()` 会清 `store/keepEvents/tailEvents` 并置空 `shared.storeRef.value`，
   * 而容器读路径依赖这些（`createHybridContainer` 把三者存进 `shared`）→ 对宿主仍可能
   * 使用的会话直接 release，会让读前缀拿到空/壳（**可能把壳写回盘，不可逆**）。
   * 所以分两类：
   *
   * | 情况 | 动作 | 计数 |
   * |---|---|---|
   * | `record.switched === true`（已切回真数组，容器已摘除） | `release()`（安全）+ 摘按 id 缓存 | `evictedReleased` |
   * | 容器仍在用 | 只做"降档"：丢快照缓存/块缓存 + 收缩**可重取**的 `keepEvents` | `evictedRefsOnly` |
   *
   * ## 降档丢什么（全部可重建，读出来还是同一份内容）
   *
   * 1. `snapshotCache[id]`：整份快照数组（含壳对象图）→ 下次快照重建；
   * 2. 宿主 `session.eventsSnapshot`（同上）；
   * 3. packed 的 `record.fetchBlocks`（块读 LRU）→ 按需重读；
   * 4. `keepEvents` 里 **`store.isPayload(seq) === true`** 的条目（真身在盘上可重取：
   *    容器抛 `ShellNeedsFetchError` → range-read 回补，**语义不变**）。
   *    - 保留：最后 `WINDOW_KEEP_FLOOR_EVENTS` 条 + 全部 `surface.nodes`；
   *    - 不丢：改写/不可壳化的真身（`isPayload !== true`）、compact-log 记录（无 sidecar）。
   *
   * @param {object} record - 目标记录。
   * @param {string} reason - 原因（诊断）。
   * @returns {void}
   */
  function downgradeResidentRecord(record, reason) {
    if (record === null || typeof record !== 'object') return
    const id = typeof record.sessionId === 'string' ? record.sessionId : undefined
    if (id === undefined) return
    const session = record.session
    let droppedShells = 0
    let released = false
    if (record.switched === true) {
      // 容器已摘除（log 已是真数组）：两本账都不再需要，release 是安全的
      try {
        record.release?.()
        released = true
      } catch {
        /* 释放失败不影响正确性 */
      }
    }
    // 1) 本会话快照缓存（整份数组 + 壳对象图）
    const cached = snapshotCache.get(id)
    if (cached !== undefined) {
      droppedShells += Array.isArray(cached.events) ? cached.events.length : 0
      snapshotCache.delete(id)
    }
    // 2) 宿主快照缓存（`eventsSnapshot ??= freeze([...log])`，可能是整份数组）
    try {
      if (session !== null && typeof session === 'object' && session.eventsSnapshot !== undefined) {
        droppedShells += Array.isArray(session.eventsSnapshot) ? session.eventsSnapshot.length : 0
        session.eventsSnapshot = undefined
      }
    } catch {
      /* 不可写：跳过（不影响正确性） */
    }
    // 3) packed 块读缓存（LRU，按需重读）
    const fetchBlocks = record.fetchBlocks
    if (fetchBlocks !== null && typeof fetchBlocks === 'object' && typeof fetchBlocks.clear === 'function') {
      droppedShells += typeof fetchBlocks.size === 'number' ? fetchBlocks.size : 0
      fetchBlocks.clear()
    }
    // 3c) sidecar 的**壳对象 LRU**（`store.cache`，最多 2000 个壳 JS 对象/会话）
    //
    // 壳对象完全可以由列存重建（`shellAt` / `materialize`），清掉只影响"下一次重造"，
    // **不改变读出来是什么**（同 seq 的壳内容由列决定，不是缓存对象本身的状态）。
    const shellCache = record?.store?.cache
    if (shellCache instanceof Map) {
      droppedShells += shellCache.size
      shellCache.clear()
    }
    // 3b) 待按需物化清单（只是 id 集合）
    snapshotDecodePending.delete(id)
    // 4) keepEvents：只丢「可从盘上重取」的条目
    let shrunk = 0
    const keep = record.keepEvents
    const sidecar = record.store
    const canRefetch = typeof sidecar?.isPayload === 'function'
    if (canRefetch && keep !== undefined && keep !== null && typeof keep.delete === 'function') {
      const prefixLength = typeof record.prefixLength === 'number' ? record.prefixLength : 0
      const floorSeq = Math.max(0, prefixLength - WINDOW_KEEP_FLOOR_EVENTS)
      const surfaceSeqs = new Set()
      try {
        const nodes = session?.surfaceManager?._state?.nodes ?? session?.surfaceManager?.nodes
        if (nodes !== undefined && nodes !== null) {
          for (const node of nodes) {
            const seq = typeof node === 'number' ? node : node?.seq
            if (typeof seq === 'number') surfaceSeqs.add(seq)
          }
        }
      } catch {
        /* 拿不到 nodes：只按 floor 保护（保守） */
      }
      const removable = []
      for (const seq of keep.keys()) {
        if (seq >= floorSeq || surfaceSeqs.has(seq)) continue
        let refetchable = false
        try {
          refetchable = sidecar.isPayload(seq) === true
        } catch {
          refetchable = false
        }
        if (refetchable) removable.push(seq)
      }
      for (const seq of removable) {
        keep.delete(seq)
        shrunk += 1
      }
      if (shrunk > 0) record.keepEventsSize = keep.size
    }
    stats.keepEventsShrunk += shrunk
    stats.shellObjectsDropped += droppedShells
    if (released) stats.evictedReleased += 1
    else {
      stats.evictedRefsOnly += 1
      stats.sessionRecordsEvicted += 1
      stats.evictedBytesEstimate += residentBytesOf(record)
    }
    if (!sessionEvictedLogged) {
      sessionEvictedLogged = true
      diag( //#FSP:352CD
        `SFP-SESSION-EVICTED id=${shortId(id)} mode=${released ? 'release' : 'refs-only'}`
        + ` resident=${MAX_RESIDENT_SESSIONS} reason=${reason}`
        + ` keepEventsShrunk=${shrunk} shellObjectsDropped=${droppedShells}`
        + ' at=lib/windowed-log.js:downgradeResidentRecord'
        + '（非可见会话降档：保留 record/container，只丢可重建的驻留）',
      )
    }
  }

  /**
   * 驻留超限时按 **LRU** 降档（跳过：当前会话、被 pin 的、`ACTIVE_MS` 内刚用过的）。
   *
   * @param {string | undefined} currentId - 当前正在 prepare 的会话 id（绝不动它自己）。
   * @returns {void}
   */
  function enforceResidentCap(currentId) {
    if (compactSessionRecords.size <= MAX_RESIDENT_SESSIONS) return
    const now = Date.now()
    const candidates = []
    for (const record of compactSessionRecords) {
      const id = typeof record?.sessionId === 'string' ? record.sessionId : undefined
      if (id === undefined || id === currentId) continue
      const state = residentState.get(id)
      const pinned = state !== undefined && state.pins > 0
      const recentlyUsed = state !== undefined && now - state.lastTouched < RESIDENT_ACTIVE_MS
      if (pinned || recentlyUsed) {
        // 正在 prepare/写盘/snapshot 中的会话，或 ACTIVE_MS 内刚用过 → **不动**
        stats.sessionRecordsPinned += 1
        stats.evictPinned += 1
        continue
      }
      candidates.push({ record, at: state?.lastTouched ?? 0 })
    }
    candidates.sort((left, right) => left.at - right.at)
    // 只把"超出上限"的那些降档（不是全部）
    const excess = compactSessionRecords.size - MAX_RESIDENT_SESSIONS
    for (const candidate of candidates.slice(0, Math.max(0, excess))) {
      downgradeResidentRecord(candidate.record, 'lru')
    }
  }

  /**
   * `compactRecordOfSession` 的 **id 兜底**（对象键未命中时用）。
   *
   * ## 同时接受两种形态（P2 真 bug，2026-12-13）
   *
   * 旧签名只收 `Session` 实例。而 `rehydrateForWriteInner`（:9180）传的是
   * **`{ id: sessionId }`** —— 于是 `typeof session === 'object'` 成立、`liveSessionById`
   * 拿到的是 `id`（`'```string````）→ `recentSessionsById.get(id)` 未命中 → 静默 undefined：
   * 写盘路径**永远拿不到**列存/packed 记录（`invalidatePackedSnapshot`、`keepEvents`
   * 判真身两处都失效，且不报错）。
   *
   * 现在：`Session` 实例 → 原逻辑（对象键 + 按 id 取**已接管对象**）；`{ id }` /
   * 裸字符串 → 直接查 `compact-view.BY_ID`（`compactRecordForId`），这才是"按 id 取记录"
   * 的本义。两种形态都不会抛。
   *
   * @param {unknown} session - `Session` 实例，或 `{ id: string }`，或裸 `sessionId`。
   * @returns {object | undefined} 记录。
   */
  function compactRecordById(session) {
    const id = typeof session === 'string'
      ? session
      : (typeof session?.id === 'string' ? session.id : undefined)
    if (typeof id === 'string' && id !== '') {
      const byId = compactRecordForId(id)
      if (byId !== undefined) return byId
    }
    // `{ id }` / 裸字符串 没有对象键可查：到上面为止就是全部判据。
    if (typeof session !== 'object' || session === null) return undefined
    const live = liveSessionById(session)
    return live === undefined ? undefined : compactRecordOfSession(live)
  }

  /** `SFP-SNAPSHOT-NO-CONTAINER` / `SFP-SNAPSHOT-ID-FALLBACK-MISS` 只打一次（汇总语义，不逐条刷屏）。 */
  let snapshotNoContainerLogged = false
  /** miss reason 首次诊断（有界：验证原因稳定分类码，不含下标；下标只进 detail）。 */
  const snapshotDataDelegateLogged = new Set()
  /** 委托调用抛错的首次诊断（每安装一次最多一行）。 */
  let snapshotDataDelegateErrorLogged = false
  /**
   * 取（或重算）本会话的 data 委托判定。
   *
   * **不缓存判定结果**：完整校验的增量状态在 {@link dataEventsValidationCache}（按
   * `data.events` 数组身份存 `{validated, failed}`），每次这里只做 O(1) 基本判据 +
   * 增量/哨兵复核，因此长度/内容一有变化就能立即发现，不会返回过期 hit。
   * @param {object} session - 宿主 Session。
   * @param {object | undefined} record - packed 记录。
   * @returns {object} {@link snapshotDataDelegateOf} 的判定。
   */
  function snapshotDataDelegateFor(session, record) {
    return snapshotDataDelegateOf(session, record, { stateOf, stateOfById, stats })
  }
  let snapshotIdFallbackMissLogged = false
  /** `SFP-REQUEST-GETTER-FALLBACK` 只打一次（请求 getter 回退宿主时）。 */
  let requestGetterFallbackLogged = false
  /** `SFP-COLUMNS-REBUILD-SKIP` 只打一次（重建列被跳过的原因汇总）。 */
  let columnsRebuildSkipLogged = false
  /** `SFP-SHELL-EMPTY-DATA-REJECTED` 只打一次（空 data 壳拒收）。 */
  let shellEmptyDataRejectedLogged = false
  /** `SFP-BOUNDARY-GROW-SKIPPED` 只打一次（扩大边界被拒绝）。 */
  let boundaryGrowSkipLogged = false
  /** SFP-LAZY-BATCH-READ-FAIL 只打一次。 */
  let lazyBatchReadFailLogged = false
  /** `SFP-LAZY-RETIRE-ALL` 只打一次（全局 retire 会误伤别的会话，必须可见但不刷屏）。 */
  let lazyRetireAllLogged = false
  /** P0-1：`SFP-PROBE-TRUNCATED-UNCERTAIN` 只打一次（计数每次都 +1）。 */
  let probeUncertainLogged = false

  /**
   * C：`SHELL_EVIDENCE-SUSPECT` 的**降噪状态**。
   *
   * 真机口径：每条弱证据打一行 → 每次 open 3.6 万行。现在：
   *   - 按 `(type, 证据路径)` **去重**（同一类同一路径只打一次）；
   *   - 每类**每进程最多 3 行**（{@link SHELL_SUSPECT_LINES_PER_TYPE}）；
   *   - 其余**只计数**：本周期按 type 累计，进 WINDOW 汇总行的
   *     `shellEvidenceSuspectByType=type=n,...`（`shellSuspectDeltaByType` 随 flush 清零）。
   *
   * 三点都不影响判定 —— `looksMinimalEvent` 的返回值完全不变，只改"打多少行"。
   */
  const SHELL_SUSPECT_LINES_PER_TYPE = 3
  /** type → 本进程已打印行数（**不随 flush 清零**）。 */
  const shellSuspectLinesByType = new Map()
  /** 已打印过的 `(type|证据路径)` 键（进程内去重集合）。 */
  const shellSuspectSeenKeys = new Set()
  /** type → 本周期命中次数（**随 flush 清零**，进 WINDOW 汇总行）。 */
  const shellSuspectDeltaByType = new Map()
  /**
   * `SHELL_EVIDENCE-SUSPECT` 的本周期计数段（`type=n`，逗号分隔；全零返回空串）。
   *
   * @returns {string} 汇总段。
   */
  function shellSuspectSegment() {
    if (shellSuspectDeltaByType.size === 0) return ''
    const parts = []
    for (const [type, count] of shellSuspectDeltaByType) {
      if (count > 0) parts.push(`${type}=${count}`)
    }
    return parts.join(',')
  }

  // ==================== 上翻窗 ====================

  /**
   * 在上翻窗里查一条事件。
   *
   * @param {object} st - 窗口状态。
   * @param {number} seq - 绝对 seq。
   * @returns {object | undefined} 事件。
   */
  function rangeLookup(st, seq) {
    const ranges = st.ranges
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]
      if (seq >= range.from && seq < range.to) {
        const hit = range.events[seq - range.from]
        if (hit !== undefined) {
          // LRU：命中的段移到末尾
          if (i !== ranges.length - 1) {
            ranges.splice(i, 1)
            ranges.push(range)
          }
          return hit
        }
      }
    }
    return undefined
  }

  /**
   * 判断 `[from, to)` 是否还有未覆盖的部分。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq。
   * @returns {boolean} 是否缺。
   */
  function rangeFullMissing(st, from, to) {
    let cursor = from
    const ranges = [...st.ranges].sort((a, b) => a.from - b.from)
    for (const range of ranges) {
      if (range.from > cursor) break
      if (range.to > cursor) cursor = range.to
      if (cursor >= to) return false
    }
    return cursor < to
  }

  /**
   * 把一段事件放进上翻窗，超出 {@link MAX_RANGES} 就释放最旧的。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq（不含）。
   * @param {readonly object[]} events - 事件数组（下标 0 对应 seq=from）。
   * @param {number | undefined} maxRanges - 本次允许的上限，默认 {@link MAX_RANGES}。
   */
  /**
   * 把一段事件放进上翻窗，超出上限就释放最旧的。
   *
   * ## 三道上限（全部必须生效，见「常驻内存硬指标」）
   *
   * | 上限 | 常量 | 目的 |
   * |---|---|---|
   * | 段数 | {@link MAX_RANGES} / {@link WIDE_MAX_RANGES} | 正常浏览 2 段；整段回填临时放宽到 8 段 |
   * | **总字节** | {@link MAX_RANGES_BYTES} | 防止「段数没超但每段很大」 |
   * | **单段字节** | 隐式：整段回填按 {@link RANGE_CHUNK} 切，单段 ≤ chunk×平均事件大小 | — |
   *
   * `WIDE_MAX_RANGES` 从 32 降到 8 是硬指标要求：32 段 × 4000 条 × 平均
   * 2.7 KB ≈ 345 MB，一次 fork/标题生成就能把堆顶回去。整段回填只为**那一次调用**
   * 服务，用完由 `releaseRanges()` 主动释放（见 `snapshotEvents` 的 finally）。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq（不含）。
   * @param {readonly object[]} events - 事件数组（下标 0 对应 seq=from）。
   * @param {number | undefined} maxRanges - 本次允许的段数上限，默认 {@link MAX_RANGES}。
   * @returns {void}
   */
  function rangeStore(st, from, to, events, maxRanges) {
    const limit = typeof maxRanges === 'number' ? maxRanges : MAX_RANGES
    const ranges = st.ranges
    // 与已有段重叠就合并边界（简单起见：直接替换重叠段）
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]
      if (range.to <= from || range.from >= to) continue
      ranges.splice(i, 1)
    }
    ranges.push({ from, to, events, bytes: estimateEventsBytes(events) })
    // 段数上限
    while (ranges.length > limit) {
      ranges.shift()
    }
    // 总字节上限：从最旧的开始丢，直到降到预算内（至少留 1 段，否则本次读取失效）
    while (ranges.length > 1 && rangeBytes(ranges) > st.rangesBudget) {
      ranges.shift()
      stats.rangeEvicted += 1
    }
  }

  /**
   * 估算一段**事件数组**的字节数。
   *
   * ## 为什么叫 `estimateEventsBytes` 而不是 `estimateRangeBytes`（2026-12-09）
   *
   * 本闭包里曾经有**两个同名** `estimateRangeBytes` 函数声明：一个收 `events`、
   * 一个收 `(log, from, to)`。JS 里后声明者覆盖前者，于是 `rangeStore` 里
   * `estimateRangeBytes(events)` 实际调用的是 `(log, from, to)` 版本，
   * `from/to` 为 `undefined` → 恒返回 0 → **`st.ranges` 的字节预算完全失效**
   *（只剩段数上限在起作用）。改名后两者语义各自明确。
   *
   * 不做 `JSON.stringify` 整个大数组：首尾各采样 {@link BYTES_SAMPLE} 条后外推。
   *
   * @param {readonly object[]} events - 事件数组。
   * @returns {number} 估算字节数。
   */
  function estimateEventsBytes(events) {
    const total = events.length
    if (total === 0) return 0
    const sample = Math.min(BYTES_SAMPLE, total)
    let bytes = 0
    let counted = 0
    for (let i = 0; i < sample; i++) {
      // 首尾各取一半，避免只采样到同质事件（如连续 step/start）
      const index = i % 2 === 0 ? i >> 1 : total - 1 - (i >> 1)
      const event = events[index]
      if (event === null || typeof event !== 'object') continue
      try {
        bytes += JSON.stringify(event).length
        counted += 1
      } catch { /* 循环引用等：忽略该样本 */ }
    }
    if (counted === 0) return total * 256
    return Math.round((bytes / counted) * total)
  }

  /**
   * 上翻窗当前总字节。
   *
   * @param {{ bytes?: number }[]} ranges - 段数组。
   * @returns {number} 总字节。
   */
  function rangeBytes(ranges) {
    let sum = 0
    for (const range of ranges) sum += typeof range.bytes === 'number' ? range.bytes : 0
    return sum
  }

  /**
   * 一条事件的字节数（用于斜率统计；非枚举 Symbol 不计入）。
   *
   * @param {object | undefined} event - 事件。
   * @returns {number} 字节数。
   */
  function estimateEventBytes(event) {
    if (event === null || typeof event !== 'object') return 0
    try {
      return JSON.stringify(event).length
    } catch {
      return 0
    }
  }

  /**
   * 主动释放上翻窗（可全部释放，或只释放整段回填留下的大段）。
   *
   * ## 为什么必须有这个（硬指标②）
   *
   * `snapshotEvents(0, seq)`（fork / 标题生成）会把整段历史按
   * {@link RANGE_CHUNK} 切成几十段塞进 `st.ranges`。早先实现「回填完不主动收缩」，
   * 于是那些段**永久驻留**——一次 fork 就等于把整份历史装回堆里，
   * 常驻内存随会话规模持续上涨（正是用户点名禁止的结构）。
   *
   * 现在改为：整段回填的段只在**那一次调用**内有效，调用结束（finally）立即释放。
   * 用户正常上翻的段（≤{@link MAX_RANGES} 段）不受影响。
   *
   * @param {object} st - 窗口状态。
   * @param {boolean | undefined} onlyWide - 只释放宽回填段（`st.wideFrom` 之后标记的）。
   * @returns {number} 释放的段数。
   */
  function releaseRanges(st, onlyWide) {
    const before = st.ranges.length
    if (onlyWide === true) {
      // 宽回填段统一标了 `wide: true`；用户浏览段没标。
      for (let i = st.ranges.length - 1; i >= 0; i--) {
        if (st.ranges[i].wide === true) st.ranges.splice(i, 1)
      }
    } else {
      st.ranges.length = 0
    }
    return before - st.ranges.length
  }

  // ==================== Session 原型兜底补丁 ====================

  /**
   * 已 patch 的 Session 原型集合。
   *
   * 宿主持有**两份 Session 类**（`dsh-session/lib/index.js:1400` 与
   * `lib/types/index.js:430`），旧实现用单布尔 + 单原型：只有**先来的那一份**被 patch，
   * 另一份永远不 patch 却因为布尔已置位而返回 true（"没 patch 却报成功"）。
   * 现在按原型逐个记录。
   */
  const patchedProtos = new WeakSet()
  /** 每个原型**各自**的 originals（还原时必须按原型分开，共用一份会还原错对象）。 */
  const patchedProtoOriginals = new WeakMap()
  /** 还原用：WeakMap 不可迭代，另存一份原型列表（数量极少，最多等于宿主 Session 类个数）。 */
  const patchedProtoList = []

  /**
   * P0-3：`原型 → 我们装上去的实现`（撤补丁时的**身份比对**依据）。
   *
   * 只靠 `originals` 无法区分「当前值还是我们的补丁」与「已被新实例/第三方覆盖」；
   * 旧实例迟到的 `stop` 若无条件回写 `originals`，就会把别人的补丁打掉。
   */
  const patchedProtoFns = new WeakMap()

  /**
   * 给 Session 原型装「空洞兜底」：只包 eventAt 与 snapshotEvents。
   *
   * 这两个是宿主读取历史事件的**唯一**同步入口，其余消费方都经由它们。
   *
   * @param {object} sessionProto - `Session.prototype`。
   * @returns {boolean} 是否成功。
   */
  // ==================== 压缩期批量读（C-R4 ① 的成本侧） ====================

  /**
   * 压缩期 `eventAt` 的**块缓存**：`sessionId → { start, end, events }`（最多 2 个会话）。
   *
   * 宿主 `compaction-basic` 折历史时按 **seq 连续**（常见倒序）逐条 `eventAt`；
   * 若每次走单条按需读，1 万条前缀 = 1 万次 `rangeRead`（每次几 ms → 几十秒）。
   * 这里按 {@link COMPACTION_BATCH_EVENTS} 对齐成块，一次区间读填满块内 Map，
   * 后续 seq 直接命中（倒序 1 万条 = 块 8192/4096/0 共 3 次读）。
   */
  const compactionReadCache = new Map()

  /** 压缩期单次批量读的条数（与 `boundedRuns` 的单段上限同量级）。 */
  const COMPACTION_BATCH_EVENTS = 4096
  /** P1-3：暴露给 window data shell 的唯一真身读取入口（holeRead 实现在 installHoleFallback 内）。 */
  let windowHoleRead
  function installHoleFallback(sessionProto) {
    // 幂等：**这个原型**已装过就直接成功；其它原型不受影响（各自装各自的）。
    if (sessionProto === null || sessionProto === undefined) return false
    if (patchedProtos.has(sessionProto)) return true
    const originals = {}

    const eventAtDesc = Object.getOwnPropertyDescriptor(sessionProto, 'eventAt')
    const snapDesc = Object.getOwnPropertyDescriptor(sessionProto, 'snapshotEvents')
    if (typeof eventAtDesc?.value !== 'function' || typeof snapDesc?.value !== 'function') {
      // P1：**补丁没挂上 ≠ 正常跳过**（宿主改了这两个方法名/签名时，我们会静默失去读面保护）
      windowPatchMissingCount += 1
      diag( //#FSP:3970B
        'SFP-WINDOW-PATCH-MISSING surface=eventAt/snapshotEvents at=lib/windowed-log.js:ensureProtoPatches'
        + `（eventAt=${typeof eventAtDesc?.value} snapshotEvents=${typeof snapDesc?.value}）`
        + '：读面壳保护/写盘回补全部未挂载，这不是"正常跳过"',
      )
      diag('WINDOW-SKIP eventAt/snapshotEvents-not-found') //#FSP:3984E
      return false
    }
    originals.eventAt = eventAtDesc.value
    originals.snapshotEvents = snapDesc.value

    // ==================== requestHeader / requestContext 接管（零前缀扫盘） ====================
    //
    // 宿主实现（`dsh-session/lib/index.js:1693` / `:1708`）都是
    //   `for (const event of this.log.slice(this.headerFoldSeq)) …`
    // 逐条遍历**整段日志**：packed 前缀零驻留 → 每条都触发按需块读
    // （真机 48 条 4096 块读 = 2 遍整段前缀扫，`Session.requestHeader@index.js` ×24 +
    // `Session.requestContext@index.js` ×24）。
    //
    // 但这两个折叠**只关心 `request/header` / `request/context` 两类事件**：
    // 非目标事件对结果零影响。所以这里用列存 `typeIds` 纯数值找出目标事件 seq
    //（前缀零磁盘、零事件构造；尾部直接看 log），只读取那几个目标事件（通常同块 → ≤1 次块读），
    // 然后**把宿主原函数原样调用**在"只含目标事件的压缩 log"上 —— 折叠规则/冻结/返回值形状
    // 全部由宿主自己决定，不复制 `canonicalHeader` / `deepFreeze` 任何内部逻辑。
    const typeDictGlobal = globalThis[Symbol.for('dsh.sessionFirstpaint.shellTypeDict')]

    /** 列存里第 seq 条的类型名（纯数组查表）；取不到返回 undefined。 */
    function columnTypeAt(record, seq) {
      const storeLocal = record?.store
      const names = storeLocal?.typeNames ?? typeDictGlobal?.names
      if (storeLocal === undefined || names === undefined) return undefined
      const typeId = storeLocal.typeIds?.[seq]
      return typeId === undefined ? undefined : names[typeId]
    }

    /** 从后往前找最后一条 `type` 事件的 seq（前缀查列、尾部直接读 log）；找不到返回 -1。 */
    function lastSeqOfType(session, record, type) {
      const logLocal = session.log
      const totalLocal = logLocal.length
      const prefix = typeof record?.prefixLength === 'number' ? record.prefixLength : 0
      for (let seq = totalLocal - 1; seq >= 0; seq -= 1) {
        if (seq >= prefix) {
          if (logLocal[seq]?.type === type) return seq
        } else {
          // ## W6：前缀段判不了类型（没有列存 typeIds）→ 返回 **-2** 哨兵
          //（`-1` 的语义是"确认全表没有该类型"，不能拿"判不了"冒充它，否则会静默返回旧值）。
          const columnType = columnTypeAt(record, seq)
          if (columnType === undefined) return -2
          if (columnType === type) return seq
        }
      }
      return -1
    }

    /** 记录一次 getter 回退（一次性打码，不逐条刷屏）。 */
    function noteRequestGetterFallback(kind, session, seq) {
      stats.requestGetterFallback += 1
      if (requestGetterFallbackLogged) return
      requestGetterFallbackLogged = true
      diag( //#FSP:3A3F2
        `[W3A3F2]  SFP-REQUEST-GETTER-FALLBACK kind=${kind} id=${shortId(session?.id)} seq=${seq}`
        + ' at=lib/windowed-log.js:installHoleFallback'
        + '（目标事件真身取不到 → 回退宿主原实现）',
      )
    }

    /** 取一条目标事件的真身：尾部直接读 log，前缀按需读（最多 1 次块读）。 */
    function readTargetEvent(session, seq) {
      try {
        const event = session.log[seq]
        return event === null || event === undefined || typeof event !== 'object' ? undefined : event
      } catch {
        return undefined
      }
    }

    const requestHeaderDesc = Object.getOwnPropertyDescriptor(sessionProto, 'requestHeader')
    const requestContextDesc = Object.getOwnPropertyDescriptor(sessionProto, 'requestContext')

    if (typeof requestHeaderDesc?.value === 'function') {
      const hostRequestHeader = requestHeaderDesc.value
      originals.requestHeader = hostRequestHeader
      originals.requestHeaderDesc = requestHeaderDesc
      Object.defineProperty(sessionProto, 'requestHeader', {
        value: function requestHeader() {
          const record = compactRecordOfSession(this) ?? compactRecordById(this)
          if (record === undefined || record === null) return hostRequestHeader.call(this)
          const totalLocal = this.log.length
          if (this.headerFoldSeq >= totalLocal) return this.headerFold
          const prefix = typeof record.prefixLength === 'number' ? record.prefixLength : 0
          const needed = []
          for (let seq = this.headerFoldSeq; seq < totalLocal; seq += 1) {
            // ## W6：前缀段**判不了类型**（没有列存 typeIds）时必须回退宿主原实现
            //
            // window 路径的 `record` 可能来自 packed 通道：`record.prefixLength` 与实际壳区
            // 不一致，而 `columnTypeAt` 只查 `record.store.typeIds`（window 路径没有列存 →
            // 恒 undefined）。旧实现把 undefined 当成"不是 request/header"直接跳过 ⇒
            // **前缀里的 header 永远漏读** ⇒ 折叠结果停在旧值。现在：拿不到类型就回退。
            let type
            if (seq >= prefix) type = this.log[seq]?.type
            else {
              type = columnTypeAt(record, seq)
              if (type === undefined) {
                noteRequestGetterFallback('requestHeader', this, seq)
                return hostRequestHeader.call(this)
              }
            }
            if (type !== 'request/header') continue
            const event = readTargetEvent(this, seq)
            if (event === undefined || event.type !== 'request/header') {
              noteRequestGetterFallback('requestHeader', this, seq)
              return hostRequestHeader.call(this)
            }
            needed.push(event)
          }
          // 只有目标事件参与折叠：把宿主原函数跑在压缩 log 上（语义逐字段等价）。
          // 0.3.0 宿主方法会读 `this.data.getState(...)` → 伪 this 必须带上当前会话 data；
          // 任何宿主私有字段缺失导致抛错时，回退真实 this（绝不把 TypeError 抛给调用方）。
          let folded
          try {
            folded = hostRequestHeader.call({
              headerFold: this.headerFold,
              headerFoldSeq: 0,
              log: needed,
              data: this.data,
              seq: needed.length,
              inheritedEventCount: this.inheritedEventCount ?? 0,
            })
          } catch (error) {
            noteRequestGetterFallback('requestHeader', this, -1)
            return hostRequestHeader.call(this)
          }
          this.headerFold = folded
          this.headerFoldSeq = totalLocal
          return folded
        },
        writable: requestHeaderDesc.writable,
        configurable: requestHeaderDesc.configurable,
        enumerable: requestHeaderDesc.enumerable,
      })
    }

    if (typeof requestContextDesc?.value === 'function') {
      const hostRequestContext = requestContextDesc.value
      originals.requestContext = hostRequestContext
      originals.requestContextDesc = requestContextDesc
      Object.defineProperty(sessionProto, 'requestContext', {
        value: function requestContext() {
          const record = compactRecordOfSession(this) ?? compactRecordById(this)
          if (record === undefined || record === null) return hostRequestContext.call(this)
          const totalLocal = this.log.length
          if (this.contextFoldSeq >= totalLocal) return this.contextFold
          const target = lastSeqOfType(this, record, 'request/context')
          if (target === -2) {
            // W6：前缀段类型判不了 → **退回宿主原实现**（绝不返回旧值 / 绝不把水位推到末尾）。
            noteRequestGetterFallback('requestContext', this, -1)
            return hostRequestContext.call(this)
          }
          if (target < 0) {
            // ## W8：没有 context 事件 → **不推进水位**（只是这次没得折，不是"已经折到末尾"）
            //
            // 旧实现 `this.contextFoldSeq = totalLocal`：把水位推到最后一条 → 之后真正的
            // `request/context` 进来时 `contextFoldSeq >= totalLocal` 直接返回旧 fold，
            // **头一次没命中就让后续永远不折**（用户看到的"换模型后上下文丢"）。
            // 现在只有"确认全表没有该类型且日志已折到末尾"才可能推进：返回原 fold，水位不动。
            stats.requestContextEmptyHold = (stats.requestContextEmptyHold ?? 0) + 1
            return this.contextFold
          }
          const event = readTargetEvent(this, target)
          if (event === undefined || event.type !== 'request/context') {
            noteRequestGetterFallback('requestContext', this, target)
            return hostRequestContext.call(this)
          }
          let folded
          try {
            folded = hostRequestContext.call({
              contextFold: this.contextFold,
              contextFoldSeq: 0,
              log: [event],
              data: this.data,
              seq: 1,
              inheritedEventCount: this.inheritedEventCount ?? 0,
            })
          } catch (error) {
            noteRequestGetterFallback('requestContext', this, target)
            return hostRequestContext.call(this)
          }
          this.contextFold = folded
          this.contextFoldSeq = totalLocal
          return folded
        },
        writable: requestContextDesc.writable,
        configurable: requestContextDesc.configurable,
        enumerable: requestContextDesc.enumerable,
      })
    }

    /**
     * 从磁盘按区间补一个空洞。
     *
     * ## 双滑窗
     *
     * 每个窗口化会话有两个窗：
     *   - **尾部窗**：`Session.log` 保留的最后 `windowSize` 条（热路径全在这）
     *   - **上翻窗**：`st.ranges`，用户翻到哪就加载哪，最多 {@link MAX_RANGES} 段
     *
     * 命中空洞时优先查上翻窗；未命中则**同步按区间读取**（实测 1500 条约
     * 100 ms，单条约 5 ms），结果放进上翻窗，不保留全量数组。
     *
     * 这与旧实现的关键差别：旧版命中空洞就**全量回盘**（65 MB 会话 6 秒、
     * 装回 235 MB 抵消滑窗收益）；现在只读那一小段，峰值不升。
     *
     * ## 拿不到真身就抛（lead 硬约束：不许回落宿主实现）
     *
     * 旧版在这里 `return undefined`，让宿主的 `eventAt` 原始实现把壳交出去，
     * 或者让 `snapshotEvents` 返回含壳数组——两种都是**静默把活推回宿主**：
     * 调用方拿到的是空正文/缺字段的「事件」，问题被推迟到写盘或显示时才炸。
     * 现在统一抛 `SHELL-DATA-UNMATERIALIZED`（带 seq / type / 文件位置），
     * 让故障在读取点立刻可见。
     *
     * @param {object} session - Session 实例。
     * @param {number} seq - 绝对 seq。
     * @returns {object} 事件真身。
     * @throws {Error} `SHELL-DATA-UNMATERIALIZED`：这个 seq 补不到真身。
     */
    function holeRead(session, seq) {
      const st = stateOf(session)
      if (st === undefined) {
        throw new Error( //#FSP:3C485
          `SHELL-DATA-UNMATERIALIZED seq=${seq} type=unknown at=lib/windowed-log.js:holeRead`
          + ' reason=session-not-windowed',
        )
      }
      // 1. 上翻窗命中
      const cached = rangeLookup(st, seq)
      if (cached !== undefined) return cached
      // 2. 未命中：按区间同步读取（单条也走这条路，实测 5~8 ms）
      if (rangeRead === undefined) {
        stats.reloadFail += 1
        const type = session.log[seq]?.type
        diag( //#FSP:3C683
          `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
          + ' reason=no-range-read',
        )
        throw new Error( //#FSP:3C72D
          `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
          + ' reason=no-range-read at=lib/windowed-log.js:holeRead',
        )
      }
      const startedAt = Date.now()
      // 单条读不该拉整块 {@link RANGE_CHUNK}：实测拉 4000 条要 589 ms，
      // 而绝大多数单条调用只读它自己（`dsh-tool-goal:13` 等）。
      // 这里只读一个小块（{@link EVENT_RANGE_CHUNK}），相邻读自然复用同一块。
      const chunk = Math.max(1, Math.min(EVENT_RANGE_CHUNK, st.start - seq + 1))
      const from = Math.max(0, seq - Math.floor(chunk / 2))
      const to = Math.min(st.start, from + chunk)
      // `range-reader` 对**真损坏**（坏帧 / 条数不足 / seq 不连续）现在抛
      // `RangeReadError`（带 id/from/to/got/want/frame/size）。这里不裸冒泡进宿主：
      // 记下来继续试后面更可靠的路线（精确单条 / 继承来源 / 局部区间）。
      let blockError = null
      let events
      try {
        events = rangeRead(session, from, to)
      } catch (error) {
        blockError = error
        events = undefined
      }
      if (blockError !== null) {
        stats.reloadFail += 1
        diag( //#FSP:3CC1F
          `WINDOW-RANGE-ERROR at=holeRead id=${shortId(session.id)} seq=${seq}`
          + ` span=[${from},${to}) err=${String(blockError?.message ?? blockError).slice(0, 300)}`,
        )
      }
      // ## 空读 ≠ 损坏：继续走下面的候选读法（W1）
      //
      // 这里曾混进一段 `readProjectionPrefixSparse` 的残片（引用本作用域里不存在的
      // `override` / `id` / `lo` / `hi`）：rangeRead 返回空或抛错时会先抛
      // ReferenceError，把 `materializeAttempts` 的降级链整条掐断。
      // 空读本身不是损坏，交给下面的候选路线（真损坏由最后一条路线 fail-closed）。
      const hasEvents = Array.isArray(events) && events.length > 0
      if (!hasEvents) {
        stats.reloadEmpty += 1
        diag( //#FSP:3CF4E
          `WINDOW-RANGE-EMPTY at=holeRead id=${shortId(session.id)} seq=${seq}`
          + ` span=[${from},${to}) cause=empty-or-error`,
        )
      }
      stats.reloads += 1
      stats.reloadMs += Date.now() - startedAt
      // 空读时不要用「请求区间」覆盖缓存：那会把空洞记成已载入（与 W4 同源）。
      if (hasEvents) {
        rangeStore(st, from, to, events)
        const hit = rangeLookup(st, seq)
        if (hit !== undefined) return hit
      }
      // ## 拿不到就**换正确的读法**，不是直接抛（lead 硬约束 ②）
      //
      // 单块 `rangeRead` 可能是空的：区间跨了 zstd 帧边界 / 该段被迁移 / fork 的继承
      // 段在**父文件**里。逐个试正确的来源，最后才判定「数据真损坏」：
      //   1. 精确单条区间 `[seq, seq+1)`（最不容易被帧边界坑）；
      //   2. fork 继承段：按 provenance 记录的真实来源会话 id 再读一次；
      //   3. 局部区间回读（有界；只在前面都失败时走）。
      for (const attempt of materializeAttempts(session, st, seq)) {
        // 路线失败（含 `RangeReadError`）≠ 数据损坏：继续下一条更可靠的路线。
        let got
        try {
          got = attempt()
        } catch (error) {
          stats.reloadFail += 1
          diag( //#FSP:3D4AE
            `WINDOW-RANGE-ERROR at=holeRead id=${shortId(session.id)} seq=${seq}`
            + ` route=attempt err=${String(error?.message ?? error).slice(0, 300)}`,
          )
          got = undefined
        }
        if (got !== undefined) return got
      }
      const type = session.log[seq]?.type
      diag( //#FSP:3D5FA
        `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
        + ` reason=all-sources-exhausted span=[${from},${to})`,
      )
      throw new Error( //#FSP:3D6B9
        `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
        + ` reason=all-sources-exhausted（本会话文件 / 继承来源 / 局部区间都读不到该 seq，数据已损坏）`
        + ' at=lib/windowed-log.js:holeRead',
      )
    }

    /**
     * 物化**任意** seq 的真身（窗口内被壳化时也走这条）。
     *
     * 与 {@link holeRead} 的差别：不做「读块」优化，也不假设 seq 在冷区。
     * 用于 `eventAt` 命中窗口内壳（读面被内存压力壳化 / 别的模块塞了壳）。
     *
     * @param {object} session - Session 实例。
     * @param {number} seq - 绝对 seq。
     * @returns {object} 真身事件。
     * @throws {Error} `SHELL-DATA-UNMATERIALIZED`：所有路线都读不到。
     */
    windowHoleRead = holeRead
    function materializeAt(session, seq) {
      const st = stateOf(session)
      if (st === undefined) {
        throw new Error( //#FSP:3DA93
          `SHELL-DATA-UNMATERIALIZED seq=${seq} type=unknown at=lib/windowed-log.js:materializeAt`
          + ' reason=session-not-windowed',
        )
      }
      const cached = rangeLookup(st, seq)
      if (cached !== undefined) return cached
      for (const attempt of materializeAttempts(session, st, seq)) {
        // 路线失败（含 `RangeReadError`）≠ 数据损坏：继续下一条更可靠的路线。
        let got
        try {
          got = attempt()
        } catch (error) {
          stats.reloadFail += 1
          diag( //#FSP:3DCD4
            `WINDOW-RANGE-ERROR at=materializeAt id=${shortId(session.id)} seq=${seq}`
            + ` route=attempt err=${String(error?.message ?? error).slice(0, 300)}`,
          )
          got = undefined
        }
        if (got !== undefined) return got
      }
      const type = session.log[seq]?.type
      diag( //#FSP:3DE25
        `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
        + ' reason=all-sources-exhausted at=materializeAt',
      )
      throw new Error( //#FSP:3DEE0
        `SHELL-DATA-UNMATERIALIZED seq=${seq} type=${String(type)} id=${shortId(session.id)}`
        + ' reason=all-sources-exhausted（本会话文件 / 继承来源都读不到该 seq，数据已损坏）'
        + ' at=lib/windowed-log.js:materializeAt',
      )
    }

    /**
     * X-01：把快照里 **`seq < boundary` 且内存中是壳** 的那批 seq **按区间批量物化**。
     *
     * ## 为什么不是逐条 `holeRead`
     *
     * `.107` 实测：逐条读 9 万条前缀 = 10 次 RANGE 重读 + **17,096 ms 停摆**、
     * heap 1.15 GB。逐条的每一跳都要"区间读 256 条 + 建段 + 淘汰"，而真正的解码
     * 成本只跟"读了多少条"有关 —— 所以这里把仍缺的 seq 合并成**连续区间**，
     * 每段一次 `rangeRead`，解的条数严格不超过请求区间。
     *
     * ## 预算（用户约束：不许"每次无参调用整段回盘"）
     *
     * | 约束 | 实现 |
     * |---|---|
     * | 单次读条数 | 每段 ≤ {@link EXIT_PREFIX_CHUNK}（≤ {@link SNAPSHOT_DECODE_BUDGET}） |
     * | 总解码量 | Σ 实际解压条数 ≤ {@link SNAPSHOT_DECODE_BUDGET}（触顶即停，剩余按 fail-closed 处理） |
     * | 常驻 | **零**：结果只进本次调用专用的返回 Map，不进 `st.ranges`、不缓存 |
     * | 部分命中 | 命中几条就先交几条真身；缺的进**下一段**，不因整段没读全就退回交壳 |
     *
     * ## 读法（与 `holeRead` 同一条降级链，只是按区间）
     *
     *   1. 本会话文件的区间读；
     *   2. 该段里**有 provenance 记录**的 seq → 按来源会话 id 再读一次（fork 继承段）；
     *   3. 仍缺的 seq 由调用方走单条兜底（`holeRead`）。
     *
     * @param {object} session - Session 实例。
     * @param {object} st - 窗口状态。
     * @param {number} from - 请求起点（含）。
     * @param {number} to - 请求终点（不含）。
     * @param {number} boundarySeq - 读面边界（前缀 = `[from, boundarySeq)`）。
     * @returns {Map<number, object> & { reads: number, materialized: number, unresolved: number, firstMissing: number, decoded: number }}
     *   前缀真身表 + 本次统计。
     */
    // （exitPrefixMaterialize / exitPrefixReadRange 已按 2026-12-14 用户裁定删除：
    //   不存在 full 消费者，不再按块读全部前缀；tail 视图按 seq 单点稀疏读。）

    /**
     * X-02：**swap 后、提交前**那一段窗口里的前缀真身回补。
     *
     * `tryWindow` 现在的顺序是「建临时数组 → 判定 → 装 STATE → 整体换入 → 提交」，
     * 换入与提交之间理论上仍可能抛错（别处模块塞进来的异常、`patched.add` 等）。
     * 那时会话还没进 `patched`、`stateOf()` 也可能拿不到记录 —— 出口**不能**
     * 因为"没有窗口状态"就把壳交给调用方。
     *
     * 本函数只做**有界**的事：按 seq 精确读那一条（本会话文件 → 继承来源），
     * 并做形状校验（`seq` 必须一致）。读到就返回真身，读不到返回 `undefined`
     * （由调用方决定 fail-closed）。
     *
     * @param {object} session - Session 实例（可能还没提交窗口化）。
     * @param {number} seq - 绝对 seq。
     * @returns {object | undefined} 真身；不可得 undefined。
     */
    function readStagedPrefixReal(session, seq) {
      const staged = swapPrefixes.get(session)
      if (staged === undefined) return undefined
      if (typeof seq !== 'number' || seq < 0 || seq > staged.lastSeq) return undefined
      const already = staged.fetched.get(seq)
      if (already !== undefined) {
        stats.exitStagedRealFallbacks += 1
        stats.exitStagedRealEvents += 1
        return already
      }
      const candidates = [session]
      const recorded = staged.sources instanceof Map ? staged.sources.get(seq) : undefined
      const mapped = typeof session?.id === 'string' ? sessionSource.get(session.id) : undefined
      for (const sourceId of [recorded, mapped]) {
        if (typeof sourceId === 'string' && sourceId !== '' && sourceId !== session?.id) {
          candidates.push({ id: sourceId })
        }
      }
      for (const target of candidates) {
        if (rangeRead === undefined) break
        let part
        try {
          part = rangeRead(target, seq, seq + 1)
        } catch {
          part = undefined
        }
        const event = Array.isArray(part) ? part[0] : undefined
        // **形状校验**：seq 必须对得上，且必须是真身（壳一律拒收）。
        if (event === null || typeof event !== 'object') continue
        if (typeof event.seq === 'number' && event.seq !== seq) continue
        if (!isGenuineEvent(event)) continue
        staged.fetched.set(seq, event)
        stats.exitStagedRealFallbacks += 1
        stats.exitStagedRealEvents += 1
        return event
      }
      return undefined
    }

    /**
     * 一个 seq 的**候选物化路线**（按代价从低到高）。
     *
     * 每条返回真身事件或 `undefined`。调用方（{@link holeRead} / {@link materializeAt}）
     * 只在全部失败时才认定数据损坏——这是「修到能拿到」而不是「拿不到就抛」的落地。
     *
     * @param {object} session - Session 实例。
     * @param {object} st - 窗口状态。
     * @param {number} seq - 绝对 seq。
     * @returns {(() => object | undefined)[]} 依次尝试的读取器。
     */
    function materializeAttempts(session, st, seq) {
      /** @type {(() => object | undefined)[]} */
      const attempts = []
      // 1. 精确单条
      attempts.push(() => {
        if (rangeRead === undefined) return undefined
        const one = rangeRead(session, seq, seq + 1)
        const event = Array.isArray(one) ? one[0] : undefined
        if (event === undefined || event === null) return undefined
        rangeStore(st, seq, seq + 1, [event])
        return event
      })
      // 2. 继承来源（fork 的 seq < inheritedEventCount 只存在于父会话文件）
      const candidates = new Set()
      const sessionId = typeof session.id === 'string' ? session.id : ''
      const mapped = sessionId !== '' ? sessionSource.get(sessionId) : undefined
      if (typeof mapped === 'string' && mapped !== '') candidates.add(mapped)
      // `tryWindow` 登记过「骨架 seq → 真实来源会话 id」；fork 子会话的继承段在这里。
      const recorded = sessionId !== '' ? provenanceOf(sessionId) : undefined
      if (recorded instanceof Map) {
        const source = recorded.get(seq)
        if (typeof source === 'string' && source !== '') candidates.add(source)
      }
      for (const sourceId of candidates) {
        if (sourceId === sessionId) continue
        attempts.push(() => {
          if (rangeRead === undefined) return undefined
          const one = rangeRead({ id: sourceId }, seq, seq + 1)
          const event = Array.isArray(one) ? one[0] : undefined
          if (event === undefined || event === null) return undefined
          rangeStore(st, seq, seq + 1, [event])
          return event
        })
      }
      // 3. 局部区间回读（有界，**绝不整段**）。
      //
      //    `.107` 事故里这里曾是 `rangeRead(session, 0, st.start)`：单次读整份
      //    前缀（9 万条），配合 snapshotEvents 的逐条 holeRead → 17 s 停摆。
      //    现在只读 `seq` 附近 {@link EVENT_RANGE_CHUNK} 条；帧边界错位时
      //    相邻读会自然命中同一块，成本 O(块) 而不是 O(前缀)。
      if (seq < st.start) {
        attempts.push(() => {
          if (rangeRead === undefined) return undefined
          const lo = Math.max(0, seq - EVENT_RANGE_CHUNK)
          const hi = Math.min(st.start, seq + EVENT_RANGE_CHUNK + 1)
          const all = rangeRead(session, lo, hi)
          if (!Array.isArray(all) || all.length === 0) return undefined
          let real
          for (const event of all) {
            if (typeof event?.seq === 'number') {
              if (event.seq === seq) real = event
            }
          }
          return real
        })
      }
      return attempts
    }

  /**
   * P0-2：当前调用是否来自**宿主压缩**（`compaction-basic` 逐条 `eventAt` 折历史）。
   *
   * ## 判据
   *
   * 调用栈里出现 `compaction-basic`（宿主模块文件名，稳定；`compaction` 太宽，
   * 会把我们自己日志里的 `compaction/` 前缀也匹配掉，所以用带连字符的模块名）。
   *
   * ## 只在**将要抛错**的分支采样一次栈
   *
   * 正常 `eventAt`（热路径）零栈开销：调用方先照原样尝试物化，抛了才问这一次。
   *
   * @returns {boolean} 是否压缩期。
   */
  function calledFromCompaction() {
    try {
      const holder = {}
      if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(holder, calledFromCompaction)
      else holder.stack = new Error().stack
      return String(holder.stack ?? '').includes('compaction-basic')
    } catch {
      return false
    }
  }

  /** P0-2：`SFP-COMPACTION-HOLE-MISS` 只打一次（计数每次都 +1）。 */
  let compactionHoleMissLogged = false


  /**
   * P0-2：压缩期取不到真身**不许抛**（抛 = 整个压缩中断）。
   *
   * 宿主 `compaction-basic` 逐条 `eventAt(seq)` 折历史；冷前缀上拿不到真身时旧实现抛
   * `SHELL-DATA-UNMATERIALIZED` → 压缩中断。这里改成返回 `undefined`（宿主对该条按
   * "空消息"跳过，压缩继续）+ 计数 + 一次性码。
   *
   * @param {object} session - 会话。
   * @param {number} seq - 缺失的 seq。
   * @param {unknown} error - 原始异常（只用于诊断文案）。
   * @returns {undefined} 恒 `undefined`。
   */
  function noteCompactionHoleMiss(session, seq, error) {
    stats.compactionHoleMiss += 1
    if (!compactionHoleMissLogged) {
      compactionHoleMissLogged = true
      diag( //#FSP:40664
        `SFP-COMPACTION-HOLE-MISS seq=${seq} id=${shortId(session?.id)}`
        + ` cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/windowed-log.js:eventAt'
        + '（压缩期冷前缀取不到真身：返回 undefined 让压缩继续，绝不中断会话）',
      )
    }
    return undefined
  }


  /**
   * 压缩期批量取一条真身：块读 + 局部 Map 缓存。
   *
   * 语义与 {@link holeRead} 的"读不到就给不出"一致：块里没有该 seq → `found:false`，
   * 调用方按 `noteCompactionHoleMiss` 处理（返回 undefined，压缩继续）。
   *
   * @param {object} session - 会话。
   * @param {number} seq - 目标 seq。
   * @returns {{ found: boolean, event: object | undefined }} 是否命中/命中的真身。
   */
  function compactionEventBatch(session, seq) {
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id === undefined || typeof seq !== 'number' || seq < 0) return { found: false, event: undefined }
    const total = typeof session?.log?.length === 'number' ? session.log.length : 0
    let cache = compactionReadCache.get(id)
    if (cache === undefined || seq < cache.start || seq >= cache.end) {
      const start = Math.floor(seq / COMPACTION_BATCH_EVENTS) * COMPACTION_BATCH_EVENTS
      const end = Math.min(total, start + COMPACTION_BATCH_EVENTS)
      if (!(end > start)) return { found: false, event: undefined }
      let part
      try {
        part = rangeRead === undefined ? undefined : rangeRead(session, start, end, { src: 'compaction-batch' })
      } catch {
        part = undefined
      }
      stats.compactionBatchReads += 1
      const events = new Map()
      if (Array.isArray(part)) {
        for (const event of part) {
          if (event !== null && typeof event === 'object' && typeof event.seq === 'number') events.set(event.seq, event)
        }
      }
      cache = { start, end, events }
      compactionReadCache.set(id, cache)
      // 只留最近 2 个会话的块（压缩是短命路径，不清也无害；这里给硬上限）
      while (compactionReadCache.size > 2) {
        const oldest = compactionReadCache.keys().next().value
        compactionReadCache.delete(oldest)
      }
    }
    const event = cache.events.get(seq)
    if (event === undefined) return { found: false, event: undefined }
    stats.compactionBatchHits += 1
    return { found: true, event }
  }

    Object.defineProperty(sessionProto, 'eventAt', {
      value: function eventAt(seq) {
        // 归因：这条 `originals.eventAt` 会落到容器 `readAt` → 按需块读，
        // 若不标原因就一律记为 `packed-block:other`（真机 48 条无法定位）。
        const previousReason = packedFetchReason
        packedFetchReason = 'event-at'
        let hit
        try {
          hit = originals.eventAt.call(this, seq)
        } finally {
          packedFetchReason = previousReason
        }
        const st = stateOf(this)
        // 未窗口化的会话：这个原型补丁对它们没有语义（没有壳可补）——原样交给宿主实现。
        if (st === undefined) return hit
        // A：windowed data 壳化后，前缀返回惰性事件（payload getter 按需 holeRead）；
        // 不能在这里逐条 materialize（否则 H1/type-only 全扫退化为 O(prefix) 盘读）。
        if (st.dataShell === true) return hit
        // 真正越界（超出数组末尾）不是骨架，原样返回
        if (typeof seq !== 'number' || seq < 0 || seq >= this.log.length) return hit
        // ## 窗口内也**不许出壳**
        //
        // 正常情况下 `[start,total)` 是真身。但读面被内存压力壳化、或者有别的模块
        // 往槽位里塞了壳时，直接返回就等于「把壳交给调用方」。这里统一判：
        // 命中壳 → **必须物化**；物化拿不到才抛 `SHELL-DATA-UNMATERIALIZED`
        // （lead 硬约束：不许回落宿主实现）。
        if (seq >= st.start) {
          if (isGenuineEvent(hit)) return hit
          stats.holes += 1
          // P0-2：压缩期**不许抛**（抛 = 压缩中断）。栈判定只在抛错分支里采样一次。
          if (calledFromCompaction()) {
            // C-R4 ①：压缩按 seq 连续折历史 → **批量区间读**（块缓存），不再逐条单读。
            const batched = compactionEventBatch(this, seq)
            if (batched.found && isGenuineEvent(batched.event)) return batched.event
            return noteCompactionHoleMiss(this, seq, new Error('compaction-batch-miss'))
          }
          return materializeAt(this, seq)
        }
        // 窗口外（冷区）：骨架或壳都必须物化。
        //
        // `seq >= st.boundary`（读取面）是硬要求；`seq < boundary`（前缀）同样走物化：
        // 磁盘上原文还在，读得到就给真身。
        if (isGenuineEvent(hit)) return hit
        stats.holes += 1
        if (calledFromCompaction()) {
          // C-R4 ①：冷前缀同理走**批量块读**（1 万条倒序 = 3 次区间读，不是 1 万次单读）
          const batched = compactionEventBatch(this, seq)
          if (batched.found && isGenuineEvent(batched.event)) return batched.event
          return noteCompactionHoleMiss(this, seq, new Error('compaction-batch-miss'))
        }
        return holeRead(this, seq)
      },
      writable: true,
      configurable: true,
      enumerable: eventAtDesc.enumerable,
    })

    Object.defineProperty(sessionProto, 'snapshotEvents', {
      value: function snapshotEvents(fromSeq, toSeqExclusive, exitOptions) {
        // ## 出口口径（X-01，用户定案 2026-12-12）
        //
        // **所有可访问出口必须返回真身**（真身 = 与磁盘上逐字节一致的事件对象）；
        // 壳只允许存在于插件内部存储。所以这里默认 `allowShell = false`：
        //   - `seq >= boundary`（读面）：拿不到真身 → 抛 `SHELL-DATA-UNMATERIALIZED`（fail-closed）；
        //   - `seq <  boundary`（前缀）：按**区间**批量回盘物化，物化了就交真身；
        //     批量读仍拿不到的 seq 同样抛 `SHELL-DATA-UNMATERIALIZED`（**绝不静默交壳**）。
        //
        // 唯一能拿到壳的途径是**显式**参数 `{ allowShell: true }`（给纯标量消费者用，
        // 例如只需要 `type`/`seq`/`time` 的折叠）。显式请求一律计数
        // `exitShellExplicit`，不做默认。
        const allowShell = exitOptions !== null && typeof exitOptions === 'object'
          && exitOptions.allowShell === true
        if (allowShell) stats.exitShellExplicit += 1
        // ## 观测：本次快照是否来自 projection 折叠（每 turn 重折 cell 的判据）
        if (snapshotCameFromProjection()) stats.projectionFoldSnapshots += 1
        // ## 列存会话必须**先**短路（形态 B 的最大性能雷）
        //
        // 宿主的原生实现是：
        //
        //     this.eventsSnapshot ??= Object.freeze([...this.log])
        //
        // `[...this.log]` 对混合容器是**逐条 materialize**，更糟的是结果会被
        // **永久**缓存在 `session.eventsSnapshot` 里 —— 一次整段请求就把列存
        // 前缀全部物化并常驻，内存收益当场归零（标题生成每次 open 都会整段请求，
        // `dsh-session-title:288`）。
        //
        // 所以这里自己材料化一份**不缓存**的冻结数组：消费方拿到的东西与原生
        // 逐条相同（真事件对象，有损程度等于列存本身），但不会被 `eventsSnapshot`
        // 长期拉住。成本记在 `compactSnapshots/compactSnapshotEvents/Ms` 上。
        // ## 入口归一化（一处修、全路径受益）
        //
        // 无参调用传 `undefined`；真机 v9 证明"同一函数里两套 undefined 语义"会让下游
        // 判据静默失效（`undefined >= boundary` 恒 false）。所以在最短路径分叉**之前**
        // 就把下标归一化，packed 分支与窗口化分支共用同一组 `from/toEnd`。
        const total = this.log.length
        const from = fromSeq ?? 0
        const toEnd = toSeqExclusive ?? total
        // ## 消费者分类（2026-12-14）：**显式 need**，不抓栈；未知按 tail。
        //
        // `checkpoint` 分支已**删除**（thx-obs 证明无可达调用方；`index.js` 唯一调用点传
        // `need:'tail'`，标题/投影/计数都不走 `snapshotEvents`）。`consumerNeedOf` 遇到
        // 外部传入的 `checkpoint` 会**降级为 tail** 并计 `checkpointRetired` —— 不留死分支，
        // 也不会因未知参数报错。`full` 在插件内不存在（用户红线）。
        const needRaw = consumerNeedOf(exitOptions, stats)
        if (needRaw === 'unknown') stats.consumerNeedUnknown += 1
        stats.tailServed += 1
        // W5：出口 **detach**（浅拷贝一格）。默认开；`DSH_FIRSTPAINT_EXIT_DETACH=0` 可关（对拍用）。
        const detachOut = process.env.DSH_FIRSTPAINT_EXIT_DETACH !== '0'
        const compactRecord = compactRecordOfSession(this)
        // title 专用过滤视图已移到 title-fast 的 runProvider 包装：通用
        // snapshotEvents 始终返回完整 lazy view，过滤器不暴露给其他消费者。
        // ---- 0.3.0 packed：snapshotEvents 直接委托 session.data（根因修复，零盘读）----
        // 活 Session 的 `data.events` 始终是完整真身数组（`Session.log` 只是同一批对象的
        // 引用数组，见 `dsh-session-store:910-918`；packed 只换 log、从未清 data）。委托即
        // 与关闭插件时的宿主语义逐字一致：全量同一 frozen 缓存 / 区间 frozen slice / 越界夹紧。
        const delegateRecord = compactRecord ?? compactRecordById(this)
        // A：windowed data 壳化同样走 data 的惰性视图（st.dataShell 由 tryWindow 设置）。
        const windowShellState = stateOf(this)
        if (windowShellState !== undefined && windowShellState.dataShell === true) {
          stats.windowDataShellSnapshotHits = (stats.windowDataShellSnapshotHits ?? 0) + 1
          const wFrom = Math.max(0, Math.min(from, total))
          const wTo = Math.max(wFrom, Math.min(toEnd, total))
          return this.data.snapshotEvents(wFrom, wTo)
        }
        // ---- P0-3 stage 1：data 已壳化 → snapshotEvents 走 data 的惰性视图（零整段物化）----
        if (delegateRecord !== undefined && delegateRecord.dataShell === true) {
          stats.snapshotDataShellHits = (stats.snapshotDataShellHits ?? 0) + 1
          touchResident(typeof this.id === 'string' ? this.id : undefined)
          const shellFrom = Math.max(0, Math.min(from, total))
          const shellTo = Math.max(shellFrom, Math.min(toEnd, total))
          return this.data.snapshotEvents(shellFrom, shellTo)
        }
        if (delegateRecord !== undefined
          && delegateRecord.switched !== true
          && typeof delegateRecord.store?.isPayload === 'function') {
          const delegate = snapshotDataDelegateFor(this, delegateRecord)
          if (delegate.verdict === 'hit') {
            stats.snapshotDataDelegateHits += 1
            touchResident(typeof this.id === 'string' ? this.id : undefined)
            const delegateFrom = Math.max(0, Math.min(from, total))
            const delegateTo = Math.max(delegateFrom, Math.min(toEnd, total))
            try {
              const delegated = delegate.snapshot.call(delegate.data, delegateFrom, delegateTo)
              if (Array.isArray(delegated)) stats.snapshotDataDelegateArrays += 1
              else stats.snapshotDataDelegateViews += 1
              return delegated
            } catch (error) {
              stats.snapshotDataDelegateErrors += 1
              if (!snapshotDataDelegateErrorLogged) {
                snapshotDataDelegateErrorLogged = true
                diag( //#FSP:435A4
                  `SFP-SNAPSHOT-DATA-DELEGATE-ERROR id=${shortId(this.id)}`
                  + ` cause=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
                  + ' at=lib/windowed-log.js:snapshotEvents（委托 data 抛错 → 走既有 packed 路径）',
                )
              }
            }
          } else {
            stats.snapshotDataDelegateMisses += 1
            const reason = typeof delegate.reason === 'string' && delegate.reason !== '' ? delegate.reason : 'unknown'
            stats.snapshotDataDelegateReasons[reason] = (stats.snapshotDataDelegateReasons[reason] ?? 0) + 1
            if (!snapshotDataDelegateLogged.has(reason) && snapshotDataDelegateLogged.size < 32) {
              snapshotDataDelegateLogged.add(reason)
              diag( //#FSP:438D8
                `SFP-SNAPSHOT-DATA-DELEGATE-SKIP reason=${reason}`
                + (typeof delegate.index === 'number' ? ` seq=${delegate.index}` : '')
                + ` id=${shortId(this.id)} at=lib/windowed-log.js:snapshotEvents（完整判据不满足 → 走既有 packed 真身路径）`)
            }
          }
        }
        if (compactRecord !== undefined && compactRecord.switched !== true) {
          // 驻留 LRU：快照是"真在用"的强信号（可见会话会持续被 touch，绝不被降档）
          touchResident(typeof this.id === 'string' ? this.id : undefined)
          // ## stale 列先按当前真身重建（否则所有前缀壳永久失效）
          if (typeof compactRecord.store?.isPayload === 'function') ensureColumnsFresh(compactRecord, this)
          // ## surface 前移/后移：重算 boundary（不再冻结在装载时刻）
          // 判据不能只看 packed 的 isPayload：列存 CompactLog 也有自己的边界
          // （typeAt/materialize），旧 gate 让列存记录永远不 rebase。
          if (typeof compactRecord.store?.isPayload === 'function'
            || typeof compactRecord.store?.typeAt === 'function') refreshBoundary(this, compactRecord)
          // ## 前缀**改写**检测（宿主压缩 / surface-body 回填会在**不改 total** 的情况下
          // 直接写 `log[seq]` → 容器只把它塞进保留集）。
          //
          // 三条口径（A/B 审计修正）：
          //   1. 初值 = 装载时的真实条数（不是 0，否则第一次比较必然假阳性）；
          //   2. 追加（`onMutate`）/ eager 写 / boundary 重算都会**同步**这个计数；
          //   3. 只有"保留集**新增**了条目"才算前缀改写 —— 保留集按设计只存
          //      `seq < prefixLength` 的真身（尾部追加走 tailEvents），所以条数增长即前缀改写。
          const keepSizeNow = compactRecord.keepEvents?.size
          if (typeof keepSizeNow === 'number' && keepSizeNow > compactRecord.keepEventsSize) {
            compactRecord.keepEventsSize = keepSizeNow
            invalidatePackedSnapshot(compactRecord, 'keep-events', { staleColumns: true })
          } else if (typeof keepSizeNow === 'number') {
            // 只同步、不失效（条数减少/不变都不是前缀改写）
            compactRecord.keepEventsSize = keepSizeNow
          }
          // ## packed 路径：前缀壳要真身（S-1/S-2），但**首屏绝不读盘**
          //
          // 只查"异步预热好的缓存"（`projectionPrefixWarmLookup`，O(1)、零 I/O）；
          // 未预热/已过期 → `undefined` → `compactSnapshot` 照旧交壳（与关闭该功能
          // 时的 I/O 完全一致）。读盘由 `scheduleProjectionPrefixWarm` 在**当前 tick
          // 之后**做一次。
          const warm = projectionPrefixEnabled
            ? projectionPrefixWarmLookup(typeof this.id === 'string' ? this.id : undefined)
            : undefined
          // ## A2（2026-12-14）：原 `{ need }` 引用未定义标识符 → ReferenceError。
          // 统一用 `:3790` 已解析的 `needRaw`（唯一消费者意图来源）。
          const snapshot = compactSnapshot(this, compactRecord, from, toEnd, warm, { need: needRaw, allowShell })
          if (projectionPrefixEnabled) scheduleProjectionPrefixWarm(this)
          return snapshot
        }
        const st = stateOf(this) ?? stateOfById(this)
        if (st === undefined) {
          // ## 按 sessionId 兜底（对象键在 fromRestore/fork 副本上会 miss）
          const recordById = compactRecordById(this)
          if (recordById !== undefined && recordById.switched !== true) {
            const warmById = projectionPrefixEnabled
              ? projectionPrefixWarmLookup(typeof this.id === 'string' ? this.id : undefined)
              : undefined
            const snapshotById = compactSnapshot(this, recordById, from, toEnd, warmById, { need: needRaw, allowShell })
            if (projectionPrefixEnabled) scheduleProjectionPrefixWarm(this)
            return snapshotById
          }
          // 本插件接管过这个 id（只是对象换了）→ **不许**退回宿主：按原数组拼装并打码。
          if (liveSessionById(this) !== undefined) {
            if (!snapshotIdFallbackMissLogged) {
              snapshotIdFallbackMissLogged = true
              diag( //#FSP:44A51
                `[W44A51]  SFP-SNAPSHOT-ID-FALLBACK-MISS id=${shortId(this.id)}`
                + ` span=[${from},${toEnd}) at=lib/windowed-log.js:snapshotEvents`
                + '（同 id 接管过但拿不到该对象的容器/窗口状态 → 按原数组拼装，不退回宿主）',
              )
            }
            stats.snapshotIdFallbackMiss += 1
            return Object.freeze(this.log.slice(from, toEnd))
          }
          // 真正没接管过（小会话 / 从未窗口化）→ 宿主原实现最快，这是正确路径。
          if (!snapshotNoContainerLogged) {
            snapshotNoContainerLogged = true
            diag( //#FSP:44CF5
              `[W44CF5]  SFP-SNAPSHOT-NO-CONTAINER id=${shortId(this.id)}`
              + ` span=[${from},${toEnd}) at=lib/windowed-log.js:snapshotEvents`
              + '（本插件从未接管该会话 → 走宿主原实现）',
            )
          }
          stats.snapshotNoContainer += 1
          // 归因：宿主原生 `[...this.log]` 会对容器逐条 readAt → 按需块读。
        const previousReason = packedFetchReason
        packedFetchReason = 'host-snapshot'
        try {
          return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        } finally {
          packedFetchReason = previousReason
        }
        }
        const to = toEnd
        // 快速路径：区间完全落在尾部窗内 —— 但**不许把壳交出去**。
        //
        // 正常情况窗口内全是真身；读面被内存压力壳化、或别的模块往槽位塞了壳时，
        // 这条快路径会把壳原样返回给写盘/导出。所以先扫一遍：有壳就走下面的
        // 逐条物化路径（拿不到会抛 `SHELL-DATA-UNMATERIALIZED`）。
        if (from >= st.start) {
          // ## W2（2026-12-14）：**不建数组**，直接在 `this.log` 上建视图
          //
          // 旧写法 `const snapshot = new Array(toEnd-from)` + 逐条拷 `this.log[i]` →
          // 底层**完整数组照样常驻**，视图只是套在外面 ⇒ 零内存收益（违反红线 1/2）。
          // 现在：视图的 `get` 直接读 `this.log[from+index]`（容器/惰性槽按需物化），
          // 我们这边**不持有任何数组**。
          //
          // ## W6（重做，2026-12-14）：出口**按消费者分级**，不再整份 fail-closed
          //
          // `need` 由调用方显式声明（`consumerNeedOf`，不抓栈）；判不出按 `tail`：
          //   - `checkpoint`：命中非真身**原样返回**（信封标量齐全），零物化零读盘、永不抛；
          //   - `tail`（默认）：命中非真身时**只对该条**做单点 `holeRead`，读回真身就用，
          //     读不回才抛 `SHELL-DATA-UNAVAILABLE seq=…`（**单条失败，不影响同视图其它条目**）。
          const logRef = this.log
          const baseSeq = from
          // ## A1（2026-12-14）：删掉 `consumerNeedOf(options)` —— 本函数作用域里**没有**
          // `options`（形参是 `fromSeq/toSeqExclusive/exitOptions`），那行既是 ReferenceError 源，
          // 又赋值后从未使用。消费者意图统一用 `:3790` 已算好的 `needRaw`（唯一来源，避免重复计算）。
          const view = makeLazyEventsView({
            length: toEnd - from,
            label: 'snapshotEvents-tail',
            get: (index) => {
              const seq = baseSeq + index
              const event = logRef[seq]
              if (event !== null && typeof event === 'object' && isGenuineEvent(event)) return event
              let real
              try {
                real = holeRead(this, seq)
              } catch (readError) {
                // ## A8（2026-12-14）：`holeRead` 抛错时**先走契约判据**，不要直接 rethrow
              // （旧写法会让 `known-empty` 的条目绕过放行、整条报错）。
              //
              //   known-empty → 放行该条（本来就没正文，读不回是应有结果）；
              //   unknown     → 不放行 + `notePayloadUnjudged('read')` + 首条一次性码；
                //   其余         → 仍然抛（真缺数据）。
                const readVerdict = exitPayloadVerdict(event)
                if (readVerdict === PAYLOAD_SURFACE_KNOWN_EMPTY) {
                  stats.exitEmptyPayloadAllowed = (stats.exitEmptyPayloadAllowed ?? 0) + 1
                  return event
                }
                if (readVerdict === PAYLOAD_SURFACE_UNKNOWN) {
                  stats.exitUnjudgedRefused = (stats.exitUnjudgedRefused ?? 0) + 1
                  notePayloadUnjudged('read', event)
                  if (!exitUnjudgedRefusedLogged) {
                    exitUnjudgedRefusedLogged = true
                    diag( //#FSP:45D5E
                      `SFP-EXIT-UNJUDGED-REFUSED seq=${seq} type=${String(event?.type)} id=${shortId(this?.id)}`
                      + ' at=lib/windowed-log.js:snapshotEvents.tailView（判不了载荷 → 不放行；首条一次性码）',
                    )
                  }
                }
                // R5-C1：显式 allowShell → known-real/unknown 一律**交壳**（不抛，也不冒充真身）。
                if (allowShell === true) {
                  stats.allowShellDelivered += 1
                  return event
                }
                stats.sparseUnresolved += 1
                // ## 审计 #5（2026-12-14）：**删除死计数** `allowShellViolations`
                //
                // 旧写法在 `:4202` 已经 `if (allowShell === true) { …; return event }`，
                // 因此走到本行的前提就是 `allowShell !== true` ⇒ 这个 `if` **恒不可达**。
                // 选"删除"而不是"外层 try/catch 统一捕获"的理由：
                //   本视图的 `get` 是**惰性**的——调用方逐条取值时才执行，
                //   `snapshotEvents` 返回时异常尚未发生，外层捕获不到"某一条被拒"的事件粒度；
                //   硬要在外层计数只会变成"这次调用里有没有任何一条抛过"，语义与名字不符，
                //   等于又造一个会误导的计数（与 `c2534b8` 删 `blockReads` 同口径）。
                throw readError //#FSP:4633E
              }
              if (real !== undefined && real !== null && isGenuineEvent(real)) {
                stats.sparseSeqReads += 1
                return real
              }
              // ## W-03：契约上无载荷的那条**放行**（同 sparse 口径），只影响这一条。
              const verdict = exitPayloadVerdict(event)
              if (verdict === PAYLOAD_SURFACE_KNOWN_EMPTY) {
                stats.exitEmptyPayloadAllowed = (stats.exitEmptyPayloadAllowed ?? 0) + 1
                return event
              }
              if (verdict === PAYLOAD_SURFACE_UNKNOWN) {
                // 表外类型：**不放行**，记账 + 首条一次性码（快照是高频路径，不逐条打日志）。
                stats.exitUnjudgedRefused = (stats.exitUnjudgedRefused ?? 0) + 1
                notePayloadUnjudged('read', event)
                if (!exitUnjudgedRefusedLogged) {
                  exitUnjudgedRefusedLogged = true
                  diag(`SFP-EXIT-UNJUDGED-REFUSED where=read seq=${seq} type=${String(event?.type)} id=${shortId(this?.id)} at=lib/windowed-log.js:snapshotEvents.tailView`) //#FSP:46732
                }
              }
              // R5-C1：显式 allowShell → 交壳（known-real/unknown 不再 fail-closed）。
              if (allowShell === true) {
                stats.allowShellDelivered += 1
                return event
              }
              stats.sparseUnresolved += 1
              // 审计 #5：同上 —— `:4230` 已对 `allowShell === true` 先 return，本行不可达，删除。
              throw new Error( //#FSP:46996
                `session-firstpaint: SHELL-DATA-UNAVAILABLE seq=${seq} type=${String(event?.type)} id=${shortId(this?.id)}`
                + ' at=lib/windowed-log.js:snapshotEvents.tailView（仅此一条读不回；不整份失败）',
              )
            },
          })
          if (projectionPrefixEnabled) scheduleProjectionPrefixWarm(this)
          return view
        }

        // ## 出口断言范围（`.107` 事故修复，2026-12-08）
        //
        // 规则（用户定案）：
        //   - `seq < boundary`（前缀）**允许是壳**：载荷已被有意丢弃，出口不参与断言；
        //   - `seq >= boundary`（读面）**必须是真身**：拿不到就按 seq 单点物化。
        //
        // 旧实现把 `[from,to)` 整段都当读面（含 0..boundary 的 9 万条合法壳），
        // 于是整段回填 + 逐条 holeRead：`.107` 实测 `SHELL-EXIT-UNREAL span=[0,100975)`
        // + 10 次 RANGE 重读 + **17,096 ms 停摆**（heap 1.15 GB）。前缀根本不参与断言。
        //
        // ## W2/W3（2026-14 性能回滚）：边界复核**不再**在每个读出口跑
        //
        // 早先这里每次都 `refreshWindowState(this, st)`：遍历 `surfaceManager.nodes` 求
        // `min(seq)` —— 大会话几万个节点，**每次快照**都扫一遍，是新的热路径开销。
        // 现在只在**写入路径**后复核一次（`append`/`flush`/`compactSnapshot` 写完），
        // 读出口直接用当时的基准。重算语义不变（不清槽、不重新 windowing、只读）。
        //
        // ## ③（2026-12-14）plain window 的写入钩子：**不按长度判**
        //
        // 早期 `st.boundaryHookLength !== this.log.length` 只看长度：宿主**同长度替换**内容
        // （日志长度不变但条目变了）时不会触发重算 → boundary 停在旧值。
        // 现在用统一判据 `sameSnapshotIdentity(st.boundaryHookLog, this.log)`：
        // 同一数组身份 +（拿不到 revision 时）首尾 seq 连续 ⇒ 才算"没写过"。
        const logNow = this.log
        if (!sameSnapshotIdentity(st.boundaryHookLog, logNow, undefined, undefined, stats)) {
          st.boundaryHookLog = logNow
          refreshWindowState(this, st)
          stats.boundaryRecomputed = (stats.boundaryRecomputed ?? 0) + 1
        }
        const boundarySeq = typeof st.boundary === 'number' && st.boundary >= 0 ? st.boundary : st.start
        // ## 稀疏读物化：请求区间**覆盖前缀**时补前缀真身（投影折叠用）
        //
        // 前缀壳化区间是 `[0, boundarySeq)`；任何覆盖它的请求都需要真身：
        //   - 宿主 `:517` 无参 `snapshotEvents()` → 覆盖；
        //   - 宿主 `:553` `snapshotEvents(0, event.seq)` → `event.seq >= boundary` 时覆盖；
        //   - `snapshotEvents(10, 20)` → 不覆盖 → 不读盘。
        // 返回的 Map 只服务本次调用（组装完随栈帧丢弃），不做常驻缓存。
        // ## 稀疏读物化：**只消费异步预热的结果**（首屏零 I/O）
        //
        // 前缀壳化区间是 `[0, boundarySeq)`。这里**不读盘**：只查预热缓存
        // （`projectionPrefixWarmLookup`）；未预热/已过期 → 交壳（与关闭功能时一致）。
        // 读盘由 `scheduleProjectionPrefixWarm` 在当前 tick 之后异步做一次。
        const prefixOverride = projectionPrefixEnabled ? projectionPrefixWarmLookup(this.id) : undefined
        // ## 稀疏读（2026-12-14 用户裁定）：**不存在 full 消费者**，也**不按块读全部前缀**。
        // tail 视图的 get 只按该 seq 单点读：`log[seq]` 真身 → 直接给；上翻窗/预热命中 → 复用；
        // 否则 `holeRead`（单条 / 块上限 256 / 继承来源）同步稀疏读。读到真身进小 LRU（≤1024）。
        // 单点读失败只影响该 seq（不整段 fail-closed）。
        const length = Math.max(0, toEnd - from)
        const SPARSE_CACHE_MAX = 1024
        const sparseCache = new Map()
        const sparseSeqAt = (seq) => {
          const cached = sparseCache.get(seq)
          if (cached !== undefined) { stats.sparseSeqCached += 1; return cached }
          const direct = this.log[seq]
          if (direct !== undefined && direct !== null && isGenuineEvent(direct)) return direct
          let real = rangeLookup(st, seq)
          if (real === undefined && prefixOverride !== undefined) {
            const warm = prefixOverride.get(seq)
            if (warm !== undefined && isGenuineEvent(warm)) real = warm
          }
          if (real === undefined) {
            stats.sparseSeqReads += 1
            try { real = holeRead(this, seq) } catch (error) { stats.sparseUnresolved += 1; throw error } //#FSP:47C8F
          }
          if (real === undefined || real === null || !isGenuineEvent(real)) {
            // ## W-03：契约上无载荷的那条**放行**（壳与原事件语义等价），只影响这一条。
            if (exitPayloadVerdict(direct) === PAYLOAD_SURFACE_KNOWN_EMPTY) {
              stats.exitEmptyPayloadAllowed = (stats.exitEmptyPayloadAllowed ?? 0) + 1
              return direct
            }
            stats.sparseUnresolved += 1
            throw new Error(`session-firstpaint: SHELL-DATA-UNMATERIALIZED seq=${seq}` //#FSP:47E7F
              + ` id=${shortId(this.id)} span=[${from},${to}) at=lib/windowed-log.js:snapshotEvents.sparse`
              + '（该 seq 单点稀疏读不回；只影响这一条，不整段 fail-closed）')
          }
          sparseCache.set(seq, real)
          if (sparseCache.size > SPARSE_CACHE_MAX) sparseCache.delete(sparseCache.keys().next().value)
          return real
        }
        // detach：get 时按需一格浅拷贝（LRU ≤1024），不整段循环。
        const DETACH_CACHE_MAX = 1024
        const detached = detachOut ? new Map() : undefined
        const detachAt = (index, event) => {
          if (detachOut !== true || event === null || typeof event !== 'object') return event
          const hit = detached.get(index)
          if (hit !== undefined) return hit
          const clone = { ...event }
          if (detached.size >= DETACH_CACHE_MAX) {
            const oldest = detached.keys().next()
            if (oldest.done !== true) detached.delete(oldest.value)
          }
          detached.set(index, clone)
          stats.exitDetached = (stats.exitDetached ?? 0) + 1
          return clone
        }
        if (projectionPrefixEnabled) scheduleProjectionPrefixWarm(this)
        reportProjectionPrefixStatsOnce(this.id)
        return makeLazyEventsView({
          length,
          label: 'snapshotEvents-tail',
          get: (index) => detachAt(index, sparseSeqAt(from + index)),
        })
      },
      writable: true,
      configurable: true,
      enumerable: snapDesc.enumerable,
    })

    // ==================== O-030-4：readEvents 补丁分支（2026-12-14） ====================
    //
    // 宿主 0.3.0 新增 `Session.readEvents(fromSeq?, toSeqExclusive?)`（**async**，返回 Promise），
    // 并把 `eventAt` / `snapshotEvents` 标为 **@deprecated**（「new calls are prohibited」）。
    // 旧读口必须继续保留（既有消费方仍在用，上面的包装是壳判定的唯一实现）；
    // 这里再给 `readEvents` 补一条**同语义**分支，保证新读口不被旁路。
    //
    // ## 为什么不复制一套实现
    //
    // `readEvents` 与 `snapshotEvents` 出口口径完全相同（同区间、同样必须交真身、同样按
    // checkpoint/tail 分消费者）。复制一份判定就是第二套真相源，日后必然漂移。所以包装体只
    // 做一件事：交给**已装好的** `this.snapshotEvents`。它**永不**回落宿主 `readEvents`。
    //
    // ## fail-open 的边界
    //
    // 「判不出形状」只发生在**安装期**：原型上没有 `readEvents`（0.2.2）或它不是函数。
    // 此时**不装、不抛**，只打一行 `SFP-READ-EVENTS-UNAVAILABLE`。装好之后运行期每次调用
    // 都走窗口化，不存在悄悄旁路。
    const readEventsDesc = Object.getOwnPropertyDescriptor(sessionProto, 'readEvents')
    // ## P0 修复补回（2026-12-14，第 6 次文件拷贝回退事故后重做）：
    //
    // `async function readEventsV030` 若**声明在 `else` 块内**，而 `patchRecord` 在**块外**引用它，
    // 块级函数声明（严格模式）**不外泄** ⇒ `ReferenceError: readEventsV030 is not defined`
    // ⇒ 被 prepare 包成 `SFP-PACKED-FAILED-NO-FALLBACK` ⇒ 读面直接被打死。
    //
    // 修法：外层 `let` 声明，块内**赋值函数表达式**。（选"提升"而非"把 patchRecord 搬进 else"，
    // 因为后者会让 0.2.2（无 readEvents）也拿不到 patchRecord，改变既有登记语义。）
    /** @type {Function | undefined} 仅在宿主有 `readEvents` 时被赋值。 */
    let readEventsV030
    if (typeof readEventsDesc?.value !== 'function') {
      diag( //#FSP:READEVENTSNA
        'SFP-READ-EVENTS-UNAVAILABLE reason=no-readEvents at=lib/windowed-log.js:installHoleFallback'
        + `（readEvents=${typeof readEventsDesc?.value}；0.2.2 无此读口 → 不装、不抛，事件面语义不变）`,
      ) //#FSP:48D5F
    } else {
      originals.readEvents = readEventsDesc.value
      /**
       * `readEvents` 包装：async（宿主契约返回 Promise），交给同一套 `snapshotEvents`。
       *
       * @param {number} [fromSeq] - 起始 seq（含）。
       * @param {number} [toSeqExclusive] - 结束 seq（不含）。
       * @returns {Promise<any>} 与宿主同形状的事件快照。
       */
      readEventsV030 = async function readEventsV030(fromSeq, toSeqExclusive) {
        stats.readEventsDelegated += 1
        // 直接复用**已装好的** snapshotEvents（同区间、同出口口径、同消费者分类）。
        // 拿的是 `this.snapshotEvents`（即上面刚定义的包装），不是 originals。
        // 传 `need:'tail'`：readEvents 是**宿主契约读口**，不是内部视图消费者。
        const read = await this.snapshotEvents(fromSeq, toSeqExclusive, { need: 'tail' })
        // ## Q-4（2026-12-14）：**必须交真数组**
        //
        // 宿主契约 `SessionLogSnapshot.events: SessionEvent[]` —— 宿主要 `.map` /
        // `JSON.stringify` / 直接索引。`snapshotEvents` 走窗口 tailView 分支时返回的是
        // **惰性视图**（`Array.isArray === false`），直接交出去违反契约。
        // 这里**只做引用级物化**（8B/条的指针数组，**不复制事件对象**），是插件里
        // **唯一**允许整段数组的地方；内部消费者仍拿视图（`snapshotEvents` 行为不变）。
        if (Array.isArray(read)) {
          stats.readEventsPassThrough += 1
          return read
        }
        if (read !== null && typeof read === 'object' && typeof read.length === 'number') {
          stats.readEventsMaterialized += 1
          return materializeRange(read, 0, read.length)
        }
        stats.readEventsPassThrough += 1
        return read
      }
      Object.defineProperty(sessionProto, 'readEvents', {
        value: readEventsV030,
        writable: true,
        configurable: true,
        enumerable: readEventsDesc.enumerable,
      })
      stats.readEventsPatched += 1
    }

    const patchRecord = { originals, readEvents: typeof originals.readEvents === 'function' ? readEventsV030 : undefined }
    Object.defineProperty(sessionProto, PATCHED, {
      value: patchRecord,
      configurable: true,
      enumerable: false,
    })
    // 只有**真的装成了**才登记（否则会出现"没 patch 却返回 true"）。
    patchedProtos.add(sessionProto)
    patchedProtoOriginals.set(sessionProto, originals)
    // P0-3：同时记下**我们装上去的实现**与那份 `{ originals }` 记录对象的身份。
    // 撤补丁时必须逐项 `===` 比对：旧实例迟到的 `stop` 只许撤**自己**的补丁，
    // 否则会把新实例的实现覆盖回自己当年捕获的原函数（窗口化/读面保护静默失效）。
    patchedProtoFns.set(sessionProto, {
      eventAt: sessionProto.eventAt,
      snapshotEvents: sessionProto.snapshotEvents,
      requestHeader: sessionProto.requestHeader,
      requestContext: sessionProto.requestContext,
      record: patchRecord,
    })
    patchedProtoList.push(sessionProto)
    return true
  }

  // ==================== 回盘 ====================

  /**
   * 预热上翻窗：把 `[from, to)` 这段装进上翻窗。
   *
   * 供**已知需要该段全量**的场景主动调用（fork 前、标题生成前）。
   * 不保留全量数组，只保留请求的那一段。
   *
   * @param {object} session - Session 实例。
   * @param {number | undefined} from - 起始 seq，默认 0。
   * @param {number | undefined} to - 结束 seq，默认窗口起点。
   * @returns {number} 装入的事件数，失败 -1；未窗口化的会话返回 -1。
   */
  function materialize(session, from, to) {
    // D#2：materialize() 入口与返回条数（可观测：判断是否有人整段物化前缀）
    stats.materializeCalls += 1
    const st = stateOf(session)
    if (st === undefined) return -1
    if (rangeRead === undefined) {
      stats.reloadFail += 1
      return -1
    }
    const lo = typeof from === 'number' ? Math.max(0, from) : 0
    const hi = typeof to === 'number' ? Math.min(st.start, to) : st.start
    if (hi <= lo) return 0
    const startedAt = Date.now()
    // `RangeReadError`（真损坏）不改语义：本函数返回 -1 表示这段没装进来，
    // 调用方会回退到逐条物化（不许裸冒泡进宿主）。
    let events
    try {
      events = rangeRead(session, lo, hi)
    } catch (error) {
      stats.reloadFail += 1
      diag( //#FSP:4A080
        `WINDOW-RANGE-ERROR at=materialize id=${shortId(session.id)}`
        + ` span=[${lo},${hi}) err=${String(error?.message ?? error).slice(0, 300)}`,
      )
      return -1
    }
    if (!Array.isArray(events) || events.length === 0) {
      stats.reloadFail += 1
      return -1
    }
    stats.reloads += 1
    stats.reloadMs += Date.now() - startedAt
    stats.materializeSeqsTotal += events.length
    rangeStore(st, lo, hi, events)
    return events.length
  }

  /**
   * 解除一个会话的窗口化：把清掉的槽位从磁盘读回，恢复成完整数组。
   *
   * ## 为什么必须能解除（线上事故）
   *
   * 宿主的 `snapshotEvents()` **不带参数**时返回整段历史，有三个调用方
   * 直接依赖它拿到**每一条事件**：
   *
   * | 位置 | 调用 | 窗口化后的后果 |
   * |---|---|---|
   * | `dsh-session-title:288` | `foldSessionTitle(session.snapshotEvents())` | `events.findLast(e => e.type === …)` 对 `undefined` 取 `.type` → **TypeError** |
   * | `dsh-session-title:482` | `collectSessionTitleMessages(events, …)` | `event.seq > throughSeq` → **TypeError** |
   * | `dsh-session:2100` | `fork()` → `buildForkSeed(events, …)` | fork 出**缺历史**的子会话 |
   *
   * 而 `snapshotEvents(0, total)` 在窗口化下返回的数组长度正确、内容却是
   * `undefined`（实测 100,970 条里 98,015 个空洞）。宿主这些消费方没有一处
   * 做空值判断——它们假定「数组里是事件」。
   *
   * ## 为什么是「临时补齐」而不是「解除窗口化」
   *
   * 第一版实现是永久解除（把 `log` 填满、删掉窗口状态）。实测
   * `unwindow=1` 立刻出现：**打开大会话后标题生成马上要求整段历史**，
   * 于是该会话永久退出窗口化，接下来整场会话都按全量驻留 —— 窗口化对
   * 每一个新会话都只生效几秒，收益归零。
   *
   * 所以改成：**只在返回值里补齐**，`session.log` 保持窗口化不变。
   * `snapshotEvents` 本来就返回 `Object.freeze([...this.log])` 的新数组，
   * 我们把空洞填进那份副本即可，调用方拿到完整数据，内存不涨。
   *
   * @param {object} session - Session 实例。
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {{ events: object[], filled: number } | undefined} 补齐后的数组；失败 undefined。
   */

  // ==================== 窗口化 ====================

  /** 共享的空 data：所有骨架复用同一个冻结对象。 */
  const EMPTY_DATA = Object.freeze({})

  /**
   * 骨架标记（进程内 `WeakSet`，见 `slim-events.SKELETONS`）。
   *
   * ## 为什么**不是**自有 Symbol 键（0.5.7 缺陷 A，smoke 实测）
   *
   * 早先用 `Object.defineProperty(event, SKELETON, {enumerable:false})` 挂自有
   * Symbol 键。`JSON.stringify` 与 `structuredClone`（丢 Symbol）看着没事，
   * 但宿主 `snapshotJsonValue` 要求 `Reflect.ownKeys` 全是可枚举字符串键，
   * 见到自有 Symbol 键直接返回 `undefined`：
   *
   *     snapshotJsonValue(sk)                        -> undefined
   *     Session.create('x',[sk],header,0,[])
   *       -> Error: seed event at index 0 is not losslessly JSON-serializable
   *
   * 于是 `Session.create(snapshotEvents())` 与 `SessionStore.fork()` 全被炸掉。
   *
   * `WeakSet` 语义等价（只需进程内可见），且**完全不污染事件对象**。
   *
   * ## 为什么仍需显式标记（线上事故）
   *
   * 第一版清成 `undefined`，`eventAt` 靠 `hit !== undefined` 判断空洞。
   * 改成骨架后骨架是**真对象**，原生 `eventAt` 直接返回它，
   * 兜底逻辑认为「非空洞」——正文永远补不回来，
   * `deriveMessages` 的 1,249 个文本块全部是空串。
   *
   * 所以判据从「值是不是 undefined」改成「在不在骨架注册表里」。
   */

  /**
   * 把一条事件压成「骨架」：保留宿主 fold / 分析需要的字段，丢掉正文。
   *
   * ## 为什么不能用 `undefined` 清槽（线上崩溃）
   *
   * 窗口化原实现是 `log[i] = undefined`。这在插件自己的读取路径上没问题
   * （`eventAt` / `snapshotEvents` 有兜底），但**宿主有多个入口直接遍历
   * `session.log` 并对每个元素取属性**，没有一处做空值判断：
   *
   *   - `foldSurface` → `planSurfaceEvent` 第一行就是 `event.seq`
   *   - `analyzeEventLog` → `events.map(e => e.seq)`
   *   - `readSurface` / `readSession` / `traceEvent` / `listEvents` 全走上面两处
   *
   * 实测：
   *
   *     foldSurface([ev, undefined, ev])
   *     → TypeError: Cannot read properties of undefined (reading 'seq')
   *
   * 这不是实现细节，是**设计假设**：宿主认为 `log` 是稠密数组。
   *
   * ## 骨架体积（实测 c6fe563f 100,975 条）
   *
   * | 形态 | JSON 总量 | 平均每条 |
   * |---|---|---|
   * | 原始 | 234.1 MB | 2,431 B |
   * | 骨架 | 7.5 MB | 78 B |
   *
   * 压缩到 3.2%，而宿主所有遍历路径都正常工作。
   *
   * ## 骨架必须仍然「长得像事件」
   *
   * `surfaceOpOf` 会检查：
   *   - surface-eligible 类型**必须**带 `surfaceOp`
   *   - 非 surface-eligible 类型**不能**带 `surfaceOp` / `sourceEventSeqs`
   *   - `ignorable === true` 的未知类型放过
   *
   * 所以按原事件有什么就留什么，不增不减。
   *
   * @param {object} event - 原始事件。
   * @returns {object} 骨架事件（新对象）。
   */
  /**
   * 某个 seq 的事件**在磁盘上的归属会话** —— **兜底推断**，优先用 `inheritedSources`。
   *
   * ## 为什么它只是兜底，不是主判据（lead 实测纠正了我上一版）
   *
   * `SessionStore.fork()`(dsh-session:2097-2110) 建子会话时的 meta 是：
   *
   *     meta: {
   *       ...(cwd !== undefined ? { cwd } : {}),
   *       isSeeded: true,
   *     }                                    // ← **不含 parentSession**
   *
   * 实测：`B.header.parentSession === undefined`，
   * `B.header` 只有 `version,id,createdAt,cwd,isSeeded`。
   *
   * 所以早先这一版按 `header.parentSession` 取父 id 是**事实错误**：
   * fork 场景它永远 undefined，继承段会被标成子会话自己，
   * 落盘时 `rangeRead({id: 子id})` 读不到继承前缀 → 整批拒绝 → fork 失败。
   *
   * ## 真正的主判据
   *
   * `prepare` 里 `rehydrateSeed` **本来就知道**每条骨架的真实来源
   * （它靠 `skeletonSourceOf` 找到了父文件并回盘成功）。那份 seq→来源 映射
   * 会一路传给 {@link tryWindow} 的 `inheritedSources`，那才是主判据。
   *
   * 这里只在「没有 `inheritedSources`」时使用：
   *   - 普通冷读（seed 来自磁盘原文，没有骨架）→ 全部归本会话，正确；
   *   - 某些宿主未来可能真的传 `parentSession` → 那时这里也能对上。
   *
   * @param {object} session - Session 实例。
   * @param {number} seq - 事件 seq。
   * @returns {string | undefined} 推测的归属会话 id。
   */
  function sourceIdOfSeq(session, seq) {
    const ownId = typeof session?.id === 'string' ? session.id : undefined
    const inherited = typeof session?.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    // 自有段：就在本会话文件里。
    if (seq >= inherited) return ownId
    // 继承段：**仅当宿主未来开始传 `parentSession` 时才生效**。
    //
    // 当前 `SessionStore.fork()`（dsh-session:2106-2109）的 meta 只有
    // `cwd` + `isSeeded`，实测 `B.header.parentSession === undefined`，
    // 所以**这个分支当前恒不命中**。留着是为了宿主将来真的开始传；
    // 正常情况下继承段的归属由调用方传入的 `inheritedSources` 决定
    //（`prepare` 回盘时确知的来源），那才是主判据。
    const parent = session?.header?.parentSession
    if (typeof parent === 'string' && parent !== '') return parent
    // 拿不到父 id：退回本会话。子会话文件本身含继承前缀
    //（`encodeMaterialization` 写全部 events），所以这个退回也是可回盘的。
    return ownId
  }

  /**
   * 把一条事件压成**能通过宿主全部校验**的骨架（0.5.7）。
   *
   * ## 为什么 0.5.6 的 `data: {}` 骨架是错的（线上崩溃）
   *
   * 0.5.6 保留 `type/seq/time/surfaceOp/sourceEventSeqs/ignorable`，
   * 但 `data` 一律压成 `{}` 或 `{headerSeq}`。这在「宿主只遍历取值」的路径上
   * 没问题，但宿主有至少 7 条路径会**读 `data` 内部并校验**，实测全部抛错：
   *
   * | 消费者 | 0.5.6 实测错误 |
   * |---|---|
   * | `foldSessionTitle`(dsh-session-title:191) | `TypeError: state.messageSeqs is not iterable` |
   * | `snapshotSessionEvent`(user/message) | `lacks an identified message` |
   * | `snapshotSessionEvent`(assistant/message) | `invalid settlement fields` |
   * | `snapshotSessionEvent`(request/header) | `header must be an object` |
   * | `Session.create(seed)`(dsh-session:1476) | `invalid seed event at index N` |
   * | `foldRequestHeader` / `ToolHistoryProjection` | `Cannot read properties of undefined` |
   * | `token-meter` | `has no matching step/start event` |
   *
   * ## 0.5.7 的两条修正
   *
   * **① 有些类型干脆不压**（{@link FULL_EVENT_TYPES}）：它们的 `data` 被
   * 宿主 fold 直接读取，且条数极少（实测 100,975 条会话里 title 1 条、
   * header 225 条、context 25 条、compaction 282 条），留着只占 <1% 体积。
   *
   * **② 其余类型压成「形状合法骨架」**（`slim-events.skeletonizeEvent`）：
   * 消息类保留 `id/role/source(kind[,callId])/content:[]`，
   * assistant 再加 `turn/step/stream:[]`；非消息类保留**全部标量**，
   * 只把数组压成 `[]`、对象压成 `{}`。
   *
   * ## 为什么标量必须保留
   *
   * 宿主的 fold 大量用标量做**关联判断**，丢标量会把合法事件变成非法事件：
   *   - `token-meter:556` 要 `assistant/message.turn/step` 与 `step/start` 匹配
   *   - `dsh-time-context` 读 `user/message.source.kind` 与 `event.time`
   *   - `dsh-api-session-controller:971` 读 `source.rpcId` 判回执
   *   - `sessionTitleUserMessageOf` 要 `source.kind === "user"`
   *
   * ## 实测（会话 c6fe563f，100,975 条 / 259.5 MB）
   *
   * | 形态 | JSON 总量 | 平均每条 | 压缩比 |
   * |---|---|---|---|
   * | 原始 | 259.5 MB | 2,695 B | — |
   * | 0.5.6 骨架（`data:{}`） | 7.5 MB | 78 B | 3.2%，**宿主崩溃** |
   * | **0.5.7 骨架** | **53.1 MB** | **551 B** | **20.5%，宿主全部校验通过** |
   *
   * 压缩率从 3.2% 退到 20.5% 是**必要代价**：用户已明确压缩率不再是验收线，
   * 真正的验收线是「常驻不随会话规模重扩」。骨架仍是 O(n) 但常数 551 B/条。
   *
   * @param {object} event - 原始事件。
   * @param {string | undefined} sourceId - 来源会话 id（写进骨架旁路表）。
   * @returns {object} 骨架事件（新对象）。
   */
  /**
   * 给骨架补回宿主 fold 读的 `data.turn` / `data.step`。
   *
   * **保字段、不保正文**：完整保真身会让窗口化形同废掉
   * （keptFull 13 → 188 MB），而宿主 projection 只需要这两个数字。
   *
   * @param {object} original - 原事件。
   * @param {object} skeleton - `shrinkEvent` 产出的骨架。
   * @param {string | undefined} sourceId - 磁盘来源（重新打标用）。
   * @returns {object} 可能补了字段的骨架。
   */
  function turnStepSkeleton(original, skeleton, sourceId) {
    const data = original?.data
    if (data === null || typeof data !== 'object') return skeleton
    // ## 不能动 replace 事件（尤其 `tool/result`）
    //
    // `assertToolResultRewrite`（dsh-session:395-411）要求 replace 事件与被遮蔽节点
    // 「去掉 content 后逐键等价」。骨架只剩 `{}` 已经不等价；再往里塞
    // `turn/step` 只会更糟。这类事件由 keep 集（`tool/result` replace 对）保真身，
    // 不会进到这里；万一进来了，**一律不动**。
    if (original?.type === 'tool/result') return skeleton
    if (original?.surfaceOp !== undefined) return skeleton
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    const step = typeof data.step === 'number' ? data.step : undefined
    if (turn === undefined && step === undefined) return skeleton
    // 保字段不保正文：保留骨架已有的字段（如 `assistant/attempt` 的
    // `stream: []`、message 的形状字段），只追加 turn/step。
    const merged = { ...(skeleton.data ?? {}) }
    if (turn !== undefined) merged.turn = turn
    if (step !== undefined) merged.step = step
    const next = { ...skeleton, data: Object.freeze(merged) }
    markSkeleton(next, sourceId)
    stats.turnStepPatched += 1
    return next
  }

  function shrinkEvent(event, sourceId) {
    if (event === null || typeof event !== 'object') return event
    const out = skeletonizeEvent(event)
    // **必须搬移 `slimmed` 标记**：`surface-body.mayNeedBody` 只认它。
    // 丢了标记，被瘦身过的 surface 节点就不会补正文——
    // 实测 `deriveMessages` 的 1,249 个文本块全部是空串。
    //
    // 标记走 WeakSet（`markSlimmed`），**不挂自有 Symbol 键**：
    // 自有 Symbol 会让 `snapshotJsonValue` 返回 undefined，
    // 炸掉 `Session.create(seed)` 与 fork（缺陷 A/C）。
    if (isSlimmedEvent(event)) markSlimmed(out)
    // 骨架标记走 WeakSet（**不挂自有键**）：自有 Symbol 键会让
    // `snapshotJsonValue` 返回 undefined，从而炸掉 `Session.create` 与 fork。
    // 见 slim-events.js 缺陷 A 的说明。
    // 来源会话 id 也走旁路表：`prepare` 见到含骨架的 seed 时按 seq 回盘真身。
    //
    // ## 让位事件**不打**骨架标记
    //
    // `skeletonizeEvent` 在「不能安全骨架化」时**原样返回真身**（`out === event`）。
    // 这种事件打上骨架标记只会制造假阳性：写盘前多一次按 seq 回盘、`eventAt`
    // 也多走一次回盘（数据不会坏，但纯属多余 I/O）。
    if (out === event) return event
    return markSkeleton(out, sourceId)
  }

  /** 该槽位是否为骨架（需要回盘真身）。 */
  function isSkeleton(event) {
    return isSkeletonEvent(event)
  }

  /**
   * 计算必须保留的事件 seq 集合。
   *
   * ## 为什么不能用连续窗口
   *
   * 宿主的 `planSurfaceEvent` 里有四处**直接读 `log[index]`**，绕过
   * `eventAt` / `snapshotEvents` 兜底：
   *
   *   :340  assertDeveloperHeader    read(headerSeq)
   *         校验 developer/message 的 tool-addition 时回读**任意更早**的
   *         request/header。窗口外读到 undefined 就抛
   *         「headerSeq must reference an earlier request/header」——
   *         这就是「开启插件后发消息报错」的根因（已用真实会话复现）。
   *
   *   :399  assertToolResultRewrite  read(originalSeq)
   *         回读被遮蔽的旧 surface 节点。
   *
   *   :422  assertSystemHeadRewrite  read(state.nodes[0])
   *         回读 surface 节点 0。
   *
   *   :1763 deriveMessages           this.log[seq]（seq 来自 surface.nodes）
   *         节点 seq 落在窗口外就抛 `reading 'seq'`。
   *
   * 真实会话实测：`request/header` 有 213 条，最早在 seq=14。若按「连续窗口」
   * 保护它们，窗口起点会被退到 14，**等于完全没窗口化**（只清 14 条）。
   *
   * 因此窗口改为**保留集合**：尾部窗连续保留，另外把上述被直接索引的 seq
   * 也保留（它们只占少数）。真实会话 95,600 条里保留约 2,400 条，收益仍在 97%。
   *
   * @param {readonly object[]} log - 完整事件数组。
   * @param {number} total - 事件总数。
   * @param {readonly number[] | undefined} nodeSeqs - `surface.nodes` 的 seq 列表。
   * @returns {{ start: number, keep: Set<number> }} 尾部窗起点与额外保留集。
   */
  /**
   * 计算读取面边界 `boundary` = `min(surface.nodes 的 seq)` 并上未闭合 turn 的起点。
   *
   * 必须用**最终 surface 节点**（`surfaceManager.nodes`），不能用「surfaceOp 存在与否」：
   * 压缩日志为了让宿主 fold 正常工作也保留 surfaceOp，那不等于它在最终 surface 里。
   *
   * @param {object} session - 活会话。
   * @param {readonly number[] | undefined} nodes - `surface.nodes`。
   * @returns {number} boundary（-1 表示无法确定）。
   */
  function boundaryOf(session) {
    // ## 先确保 surface 已折叠，再读最终节点
    //
    // 窗口化入口（`tryWindow`）本来就已经 `void session.surface.nodes` 预热过；
    // 这里再取一次是**兜底拿得到**，不是回退：
    //   - `surfaceManager._state.nodes` 是 fold 的权威产物；
    //   - 万一 manager 还没建 `_state`（构造未完成、热重载），`session.surface.nodes`
    //     这个 getter 会触发 fold 并返回同一份节点。
    // 两条都拿不到才是真的非法状态（宿主契约要求 Session 一定有 surface）。
    let nodes = session?.surfaceManager?._state?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) {
      try {
        nodes = session?.surface?.nodes
      } catch (error) {
        throw new Error( //#FSP:4E5B9
          `SHELL-BOUNDARY-UNKNOWN reason=surface-fold-failed id=${shortId(session?.id)}`
          + ` at=lib/windowed-log.js:boundaryOf cause=${String(error?.message ?? error).slice(0, 160)}`,
        )
      }
    }
    if (!Array.isArray(nodes) || nodes.length === 0) {
      throw new Error( //#FSP:4E6EE
        `SHELL-BOUNDARY-UNKNOWN reason=${Array.isArray(nodes) ? 'empty-surface-nodes' : 'surface-nodes-missing'}`
        + ` id=${shortId(session?.id)} at=lib/windowed-log.js:boundaryOf`
        + '（边界只能来自 session.surfaceManager.nodes 的最终节点，不许用 surfaceOp 推断）',
      )
    }
    let boundary = -1
    for (const seq of nodes) {
      const value = typeof seq === 'number' ? seq : seq?.seq
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error( //#FSP:4E914
          `SHELL-BOUNDARY-UNKNOWN reason=non-numeric-node value=${String(value)}`
          + ` id=${shortId(session?.id)} at=lib/windowed-log.js:boundaryOf`,
        )
      }
      if (boundary < 0 || value < boundary) boundary = value
    }
    if (boundary < 0) {
      throw new Error( //#FSP:4EA44
        `SHELL-BOUNDARY-UNKNOWN reason=no-node-seq id=${shortId(session?.id)} at=lib/windowed-log.js:boundaryOf`,
      )
    }
    return boundary
  }

  /**
   * 抽样外推 `[from, to)` 的 JSON 字节数（O(1) 次 `JSON.stringify`）。
   *
   * 只用于「读面能不能整段留真身」这一个决策：精确求和要 stringify 十万条
   * （实测 ~1.2 s），而这里只需要量级。抽样上限 {@link SUFFIX_SAMPLE_EVENTS} 条，
   * 均匀取样后按比例外推，空值按原事件计入（宁可高估 → 宁可走压力模式）。
   *
   * @param {readonly object[]} log - 事件数组。
   * @param {number} from - 起点（含）。
   * @param {number} to - 终点（不含）。
   * @returns {number} 估算字节数。
   */
  function estimateRangeBytes(log, from, to) {
    const span = to - from
    if (span <= 0) return 0
    const samples = Math.min(span, SUFFIX_SAMPLE_EVENTS)
    const step = Math.max(1, Math.floor(span / samples))
    let sum = 0
    let count = 0
    for (let i = from; i < to && count < samples; i += step) {
      sum += estimateEventBytes(log[i])
      count += 1
    }
    if (count === 0) return 0
    return Math.round((sum / count) * span * 1.08)
  }

  function computeWindow(log, total, nodeSeqs, boundarySeq, sessionId) {
    // ## 尾部窗按**实际读取需求**取值，不再按固定条数
    //
    // 实测（a84d0598: total=53458）：`keep=2000 keptOutside=563 keptFull=21134983B`
    // —— 2,563 条真身 21.1 MB，而冷区 50,895 条骨架才 25.5 MB：**4.8% 的条数吃掉 45% 的内存**。
    // 而首屏 / 上翻分页全部走**磁盘范围读**，真正需要内存真身的只有
    // `surface.nodes` 按 seq 直接索引的那些（c6fe563f 只有 1,368 个）。
    //
    // 所以尾部真身只保留「活跃尾部」{@link WINDOW_ACTIVE_TAIL_EVENTS} 条（保证当前 turn
    // 的几条是实的），其余真身需求由 keep 集里的 surface 节点覆盖。
    // `windowEvents` 保留为**下限保护**（小窗口配置/测试仍按它工作）。
    const activeTail = Math.max(1, Math.min(windowSize, WINDOW_ACTIVE_TAIL_EVENTS))
    // ## 下限保护（floor）
    //
    // surface 节点数不恒定：新建会话可能只有 0~2 个，刚 compaction 过也很少。
    // 那时 `keep = surface` 会退化成几乎空 → 首屏/上翻/标题/工具历史拿不到正文。
    // 所以尾部真身至少保留 `keepFloorEvents` 条（默认 300）；
    // 总条数 ≤ floor 时 `start = 0` → **整个 log 全真身、不骨架化**。
    const floorCount = Math.max(1, Math.min(
      typeof keepFloorEvents === 'number' && keepFloorEvents > 0 ? keepFloorEvents : WINDOW_KEEP_FLOOR_EVENTS,
      total,
    ))
    const tailKeep = Math.max(activeTail, floorCount)
    const tailStart = Math.max(0, total - tailKeep)
    // ## 硬不变量：`[boundary, total)` 是**读取面**，默认整段留真身
    //
    // boundary = `surfaceManager.nodes`（最终 surface）里最小的 seq，**只能**来自那里：
    // `isSurfaceEvent()`/「有 surfaceOp」≠「在最终 surface 里」（压缩日志必须保留
    // surfaceOp，否则 `planSurfaceEvent` 重放直接抛）。实测用错判据会算出 9（真值 94,765），
    // 窗口化当场退化成全量。
    //
    // 例外（用户明示，唯一）：读面若超出 {@link WINDOW_SUFFIX_REAL_BUDGET_BYTES}，
    // 允许壳化，但每个壳必须可从磁盘物化，且读路径拿不到真身就抛
    // `SHELL-DATA-UNMATERIALIZED`——见 {@link installHoleFallback}。
    const boundary = typeof boundarySeq === 'number' && boundarySeq >= 0 ? boundarySeq : total
    const suffixBytes = estimateRangeBytes(log, boundary, total)
    const suffixCount = total - boundary
    // ## 尾部**永远**真身：不再受条数限制
    //
    // 以前 `suffixCount <= WINDOW_SUFFIX_REAL_MAX_EVENTS` 一旦超限就把 `suffixReal`
    // 打成 false → `start = tailStart` → `[boundary, tailStart)` 没有真身（变壳）→
    // 用户看不到最近消息。现在只保留**字节预算**这一条物理约束（内存压力例外），
    // 条数只作为**告警**（`WINDOW_SUFFIX_WARN_EVENTS`），绝不改变行为。
    const suffixReal = suffixCount > 0 && suffixBytes <= WINDOW_SUFFIX_REAL_BUDGET_BYTES
    // ## 超过告警阈值：只计数 + 限流日志，**不改变行为**
    if (suffixCount > WINDOW_SUFFIX_WARN_EVENTS) {
      stats.suffixLargeWarnings += 1
      const sid = typeof sessionId === 'string' ? sessionId : ''
      if (suffixLargeWarnedIds.has(sid) === false) {
        suffixLargeWarnedIds.add(sid)
        diag( //#FSP:4FCB6
          `[W4FCB6]  ${WINDOW_SUFFIX_LARGE} id=${shortId(sid)} suffixCount=${suffixCount}`
          + ` warnThreshold=${WINDOW_SUFFIX_WARN_EVENTS} at=lib/windowed-log.js:computeWindow`
          + '（尾部异常长：仍是真身，不降级、不转壳）',
        )
      }
    }
    // `suffixReal` → start 钳到 boundary（读面整段真身）；
    // 否则 start 留在尾部窗（读面被压缩成**可物化**骨架，内存压力例外）。
    const start = suffixReal ? Math.min(tailStart, boundary) : tailStart
    const keep = new Set()
    // log 只有 0~2 条：直接全真身，不进骨架化（窗口化对它们没有意义，且边界最容易切错）。
    if (start === 0 || total <= 2) {
      return { start: 0, keep, boundary, suffixReal: false, suffixBytes }
    }

    const add = (seq) => {
      if (typeof seq !== 'number' || seq < 0 || seq >= total) return
      // 只在尾部窗之外才需要额外保留
      if (seq < start) keep.add(seq)
    }

    // 1. 永远保留完整的类型（`FULL_EVENT_TYPES`）。
    //
    //    `foldSessionTitle` 读 `session/title.data.messageSeqs`（要可迭代）、
    //    `foldRequestHeader`/`ToolHistoryProjection` 读 `request/header.data.header`、
    //    `Session.requestContext` 浅拷贝 `request/context.data`、
    //    `token-meter` 读 `compaction/*` 的 shadow 字段。
    //
    //    实测条数极少（100,975 条会话：title 1、header 225、context 25、
    //    compaction 282），保留成本 <1%。
    //
    //    **`session/end-seed` 也必须留**：`Session` 构造要读
    //    `this.log[inheritedEventCount].data.inherited`（dsh-session:1499），
    //    骨架化后 `data.inherited` 会丢，fork/恢复会判错继承边界。
    for (let i = 0; i < total; i++) {
      const type = log[i]?.type
      if (type === undefined) continue
      if (FULL_EVENT_TYPES.has(type) || type === 'session/end-seed') add(i)
    }

    // 1b. **宿主运行态**：`agent/*`（inbox 折叠）、`turn/*`、`step/*`（turn/step 状态机）
    //     以及任何带数值 `data.turn` / `data.step` 的事件 —— 一律保留真身。
    //
    //     实测失败形态（`.107`）：`invalid persisted inbox splice at session seq 6`、
    //     `[n,"turn"] expected number, received undefined` —— 都是这些事件的 data 被
    //     壳化成 `{}` 后宿主 fold 出来的。规则定义见 {@link RUNTIME_STATE_TYPE_PREFIXES}。
    for (let i = 0; i < total; i++) {
      const type = log[i]?.type
      if (type === undefined) continue
      // 只保**宿主从日志 fold 队列的那一类**（`agent/inbox/spliced` 是队列状态的唯一来源）。
      // `turn/*`、`step/*` **不**整条保真身（否则会把几乎所有冷区事件拉回内存，
      // 实测 keptFull 188 MB、小会话甚至 cleared=0）；它们需要的 `turn`/`step`
      // 字段由骨架层面补齐（见 `turnStepSkeleton`）。
      if (type === 'agent/inbox/spliced') add(i)
    }

    // 2. `developer/message` 引用的 `request/header`：`assertDeveloperHeader`
    //    按 `data.headerSeq` 回读并校验工具定义（:335）。
    //
    //    早先无条件保留全部 header，实测代价极大：一条 header 可携带
    //    76~83 KB 的 tools 定义，183~327 条就是 13~24 MB。所以只保留
    //    **真正被引用**的那些。
    const referencedHeaders = new Set()
    for (let i = 0; i < total; i++) {
      const event = log[i]
      if (event?.type !== 'developer/message') continue
      const headerSeq = event.data?.headerSeq
      if (typeof headerSeq === 'number') referencedHeaders.add(headerSeq)
    }
    for (const seq of referencedHeaders) add(seq)

    // 3. surface.nodes 的每个 seq：`deriveMessages` 直接读 `this.log[seq]`
    //    并把它交给 `deriveEventMessage`，正文必须是真的。
    if (Array.isArray(nodeSeqs)) {
      for (const seq of nodeSeqs) {
        // **宁可多保一条**：每个 surface seq 扩 ±1（边界切错一条就是显示类 bug）。
        add(seq - 1)
        add(seq)
        add(seq + 1)
      }
    }

    // 4. `tool/result` 的 replace 事件**本身**与它覆盖的旧节点都必须完整：
    //    `assertToolResultRewrite`(:395) 用 `isDeepEqualJson` 逐字段比较
    //    「replacement 去掉 content」与「原节点去掉 content」。骨架里
    //    message 的字段集合不同（缺/多 `isError` 等），比较必然不等 →
    //    抛 `tool/result surface replacement may change only content`，
    //    整份日志 fold 失败（实测在 seq 4871 触发）。
    //
    //    实测只有 41 对（100,975 条会话），成本可忽略。
    for (let i = 0; i < total; i++) {
      const event = log[i]
      if (event?.type !== 'tool/result') continue
      const op = event.surfaceOp
      if (op === null || typeof op !== 'object' || Array.isArray(op)) continue
      add(i)
      const lo = op.startSeq
      const hi = op.endSeq
      if (typeof lo !== 'number' || typeof hi !== 'number') continue
      for (let seq = lo; seq <= hi && seq < start; seq++) add(seq)
    }

    // 5. **projection 从 `data` 里指向别的 seq 的引用**（缺陷 B，smoke 实测）。
    //
    //    这是与 `assertDeveloperHeader` 同性质的约束：宿主 projection 在
    //    replay 时会**直接读**这些 seq 的正身。
    //
    //    | 事件 | 引用字段 | 谁读 |
    //    |---|---|---|
    //    | `image/offload` | `data.targets[].seq` | `imageOffloadProjection.project()`：
    //    |                 |                    | `context.events[seq]` 取该消息的 image 块，
    //    |                 |                    | 按 `imageIndexes` 定位；骨架化后
    //    |                 |                    | 报 `image index 0 does not exist` |
    //    | `command/done`  | `data.sourceEventSeq` | 格式迁移 `v3-to-v4:804` 回读 source |
    //
    //    实测（会话 6e78a916，106,736 条）：`image/offload` 43 条，targets 指向的
    //    seq（如 7492/7527/…）**早于尾部窗起点且不是最终 surface 节点**
    //    （被后续 replace 遮蔽，最终节点最小 seq 是 56181），所以全被骨架化成
    //    `content:[]`，`foldSurface` 抛 `image/offload: image index 0 does not exist`，
    //    `analyzeEventLog` 跟着抛 `SESSION_QUERY_INVALID_SURFACE`。
    //
    //    注意 `data.shadowedSeqs` **不需要**保留：`token-meter:214` 只把它装进
    //    `Set` 做成员判定（`shadowed.has(system.seq)`），不读那些事件的正身。
    for (let i = 0; i < total; i++) {
      const event = log[i]
      const type = event?.type
      if (type === 'image/offload') {
        const targets = event.data?.targets
        if (!Array.isArray(targets)) continue
        for (const target of targets) {
          const seq = target?.seq
          if (typeof seq === 'number') add(seq)
        }
        continue
      }
      // `command/done` 的 sourceEventSeq：只有格式迁移读，但保留成本极低
      //（实测 5 条），顺手纳入避免迁移路径踩坑。
      const sourceEventSeq = event?.data?.sourceEventSeq
      if (typeof sourceEventSeq === 'number') add(sourceEventSeq)
    }

    // 6. 最后一条 system/message（surface 节点 0 的锚点）
    for (let i = total - 1; i >= 0; i--) {
      if (log[i]?.type === 'system/message') { add(i); break }
    }

    // 6. **永远保留 log 最新的两条**：刚 append 的事件可能还没进 `surface.nodes`；
    //    有 open turn / 未闭合 assistant message 时末条不在 surface 里。
    add(total - 1)
    add(total - 2)

    // 7. **未闭合的尾部 turn 整段保真身**：最后一个 `turn/start` 之后没有
    //    `turn/end` 时，那段（可能含流式 assistant message）按 seq 直接读，
    //    骨架会把 "open" 判定读错。
    let openTurnStart = -1
    for (let i = total - 1; i >= 0; i -= 1) {
      const type = log[i]?.type
      if (type === 'turn/end') break
      if (type === 'turn/start') { openTurnStart = i; break }
    }
    if (openTurnStart >= 0) {
      for (let seq = openTurnStart; seq < total; seq += 1) add(seq)
    }

    // 去重（Set 天然）+ 按 seq 升序（重建 Set 以固定迭代顺序）。
    const sorted = new Set()
    for (const seq of [...keep].sort((a, b) => a - b)) sorted.add(seq)
    return { start, keep: sorted, boundary, suffixReal, suffixBytes }
  }

  /**
   * 把 Session 的旧事件槽位清空（保留数组长度）。
   *
   * @param {object} session - Session 实例。
   * @param {Map<number, string> | undefined} inheritedSources - `prepare` 回盘时
   *   记录的「seq → 真实来源会话 id」。fork 场景下继承段的骨架必须标成父 id，
   *   否则子会话落盘时按自己的 id 找不到那些 seq。见 {@link sourceIdOfSeq}。
   * @returns {boolean} 是否成功。
   */
  // ==================== 分段内存水位（只打点，不改语义） ====================
  const PEAK_STATE_KEY = Symbol.for('dsh.sessionFirstpaint.peak')
  /**
   * 打一条分段 Memory 水位：`SHELLPEAK phase=… heap=… rss=… total=…`
   *
   * - `heap`  = 当前 `heapUsed`（MB）
   * - `rss`   = 相对**本轮 open 基线**的 RSS 增量（MB）
   * - `total` = 本轮 open 到目前为止见过的最大 `heapUsed`（MB，整条 open 的总峰值）
   */
  function peakMark(phase) {
    const now = process.memoryUsage()
    let state = globalThis[PEAK_STATE_KEY]
    if (state === undefined) {
      state = { baseRss: now.rss, maxHeap: now.heapUsed, serial: 0 }
      globalThis[PEAK_STATE_KEY] = state
    }
    if (now.heapUsed > state.maxHeap) state.maxHeap = now.heapUsed
    const mb = (bytes) => (bytes / 1048576).toFixed(1)
    state.serial += 1
    diag(`SHELLPEAK phase=${phase} heap=${mb(now.heapUsed)}MB rss=+${mb(now.rss - state.baseRss)}MB total=${mb(state.maxHeap)}MB`) //#FSP:52369
  }
  /** 重置本轮 open 的水位基线（profile 的 openShell 入口调用）。 */
  function peakReset() {
    const now = process.memoryUsage()
    globalThis[PEAK_STATE_KEY] = { baseRss: now.rss, maxHeap: now.heapUsed, serial: 0 }
    return peakMark
  }

  function tryWindow(session, inheritedSources) {
    if (windowingDisabled) return false
    // ## canary 兜底（缺陷 1 的第二道闸）：**任何**调用 `tryWindow` 的地方都不许绕过灰度
    //
    // 主判定在 `prepare` 的 `canaryPreview` / `tryWindow` 前的正式判定；这里再查一次是为了
    // 「调用点漏查也挡得住」（预检就是这样漏的）。放在 `stats.checked` 计数之前：被拒会话
    // 不算「尝试过窗口通道」，`windowChecked` 保持 0。一次 prepare 只记一次拒绝（WeakSet 去重）。
    if (!canaryAllows(session)) return false
    if (session === null || typeof session !== 'object') return false
    if (patched.has(session) || session[STATE] !== undefined) return false
    const log = session.log
    if (!Array.isArray(log)) return false
    if (log.length < MIN_EVENTS) return false

    stats.checked += 1
    stats.windowChecked = (stats.windowChecked ?? 0) + 1
    const total = log.length
    /** A：tokenMeter 必须在清槽前（事件仍是真身）预热；失败 → 不壳化 data。 */
    let tokenMeterWarmed = false

    // 预热全部派生缓存：这些必须在清槽前完成，否则之后无法重建
    // （它们只依赖窗口内事件或自身累积状态）。
    try {
      void session.surface.nodes
      void session.deriveMessages()
      void session.toolHistory()
      void session.requestHeader()
      void session.requestContext()
      try {
        const meter = sessions?.ctx?.get?.('tokenMeter')
        if (meter !== undefined && typeof meter._sync === 'function') {
          meter._sync(session, false)
          tokenMeterWarmed = true
        }
      } catch (error) {
        stats.windowTokenWarmFailed = (stats.windowTokenWarmFailed ?? 0) + 1
        diag(`SFP-WINDOW-TOKEN-WARM-FAIL id=${shortId(session.id)} cause=${String(error?.message ?? error).slice(0, 160)}`) //#FSP:52C0F
      }
    } catch (error) {
      // **不回落宿主实现**（lead 硬约束）：预热失败说明这个会话的派生面本身有问题，
      // 静默跳过只会把问题推到后面（发消息 / 首屏时才炸），且窗口化收益全丢。
      stats.rollbacks += 1
      diag(`WINDOW-FAIL 预热缓存失败: ${String(error)}`) //#FSP:52DB5
      throw new Error( //#FSP:52E01
        `WINDOW-PREHEAT-FAILED id=${shortId(session.id)} at=lib/windowed-log.js:tryWindow`
        + ` reason=${String(error?.message ?? error).slice(0, 200)}`,
      )
    }

    // 窗口必须等 surface.nodes 预热完才能算准（要覆盖每个节点的 seq）。
    // 读法与 `boundaryOf` 一致：先取 fold 权威产物，退回 `session.surface.nodes`（
    // 这个 getter 会触发 fold 并返回同一份节点）；两条都拿不到时交给
    // `computeWindow` 按「无节点可用」处理（它不抛，只会把全部事件当保留集）。
    let nodes = session.surfaceManager?._state?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) {
      try {
        nodes = session.surface?.nodes
      } catch {
        nodes = undefined
      }
    }
    // boundary 只来自最终 surface 节点（窗口化路径沿用 boundaryOf：含未闭合 turn 起点）。
    const boundary = boundaryOf(session)
    const { start, keep, suffixReal, suffixBytes } = computeWindow(log, total, nodes, boundary, session.id)
    if (start <= 0) {
      // 没有可清的前缀（会话太小 / 读面就是整个 log）：不是失败，是**无事可做**。
      stats.windowNoop += 1
      diag( //#FSP:532E7
        `WINDOW-NOOP id=${shortId(session.id)} total=${total} boundary=${boundary}`
        + ` start=${start} suffixMode=${suffixReal ? 'real' : 'pressure'}`,
      )
      return false
    }

    // ## 继承段里「来源不明」的事件**一律不骨架化**（缺陷 D 尾巴，lead 推演）
    //
    // `inheritedSources` 只记录 seed 里**是骨架**的 seq。父会话 `snapshotEvents()`
    // 里还有一批**本来就是真身**的事件（keep 集：surface.nodes、request/header 等），
    // 它们从来没有标记 → 这里查不到来源。
    //
    // 若把这类继承段事件骨架化，只能退化到 `sourceIdOfSeq` 猜归属；而 fork 不传
    // `parentSession`，猜出来的就是**本会话自己**——落盘时按本会话 id 回盘
    // 继承前缀必然失败（本会话文件还没有那些 seq），整批被拒（缺陷 E 的触发源）。
    //
    // **不要试图猜它属于父还是祖父**：猜错就写坏。正确做法是保持完整、放进保留集。
    //
    // ## 只在**确实存在 provenance 映射**时才启用（否则是纯负面）
    //
    // 普通冷读（`seed` 来自磁盘原文，全是真身、没有骨架）时 `inheritedSources`
    // 是 `undefined`。那种情况下本会话文件**本来就含全部事件**
    //（`encodeMaterialization` 写全部 events），归到本会话完全正确，不需要保护。
    // 早先无条件启用，导致每个 isSeeded 会话的继承前缀被判「无来源」全部保留
    // → 窗口化退化、heap 增量涨到 4.13 MB（probe-e2e 2f6ffdc8 实测）。
    const inheritedCount = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    let noProvenance = 0
    if (inheritedCount > 0 && inheritedSources !== undefined) {
      const limit = Math.min(start, inheritedCount)
      for (let i = 0; i < limit; i++) {
        if (keep.has(i)) continue
        if (inheritedSources.get(i) !== undefined) continue
        keep.add(i)
        noProvenance += 1
      }
      if (noProvenance > 0) {
        stats.skeletonNoProvenance += noProvenance
        diag( //#FSP:53B5C
          `WINDOW-NO-PROVENANCE id=${shortId(session.id)} inherited=${inheritedCount}`
          + ` keptIntact=${noProvenance}`
          + '（继承段无来源标记 → 保持完整，避免猜错归属）',
        )
      }
    }

    // 装兜底补丁
    const sessionProto = Object.getPrototypeOf(session)
    if (!installHoleFallback(sessionProto)) {
      // **不回落**：装不上补丁就把 log 清掉 = 之后读到的全是壳。
      stats.rollbacks += 1
      diag('WINDOW-FAIL 兜底补丁安装失败') //#FSP:53D53
      throw new Error( //#FSP:53D93
        `WINDOW-FALLBACK-PATCH-FAILED id=${shortId(session.id)} at=lib/windowed-log.js:tryWindow`
        + '（eventAt/snapshotEvents 补丁装不上，不能清槽）',
      )
    }

    // 校验：SurfaceManager 必须已折叠到末尾，否则清槽会导致重放
    const sm = session.surfaceManager
    const expectedTail = (sm?.baseSeq ?? 0) + log.length - 1
    if (sm === undefined || sm === null || sm._lastProcessedSeq !== expectedTail) {
      stats.rollbacks += 1
      diag( //#FSP:53F99
        'WINDOW-FAIL SurfaceManager 未折叠到末尾'
        + ` last=${sm?._lastProcessedSeq} expect=${expectedTail}`,
      )
      throw new Error( //#FSP:54035
        `WINDOW-SURFACE-NOT-FOLDED id=${shortId(session.id)} last=${sm?._lastProcessedSeq} expect=${expectedTail}`
        + ' at=lib/windowed-log.js:tryWindow（SurfaceManager 未折叠到末尾，清槽会重放）',
      )
    }

    // ## 尾部完整性不变式（**模型上下文**硬约束，不是显示问题）
    //
    // 尾部 `[boundary, total)` 是**模型上下文的直接来源**（agent-loop 读最近消息构造
    // prompt）。尾部一旦是壳 → 模型收到**空 content** → 表现为「忘记刚说过的话 / 重复
    // 提问 / 答非所问」，属**数据事故**，比「用户看不见」严重得多。
    //
    // 所以：窗口化**只许清 `[0, min(start, boundary))`**，绝不碰 `[boundary, total)`。
    // 这里用 O(1) 判定（`start > boundary` 就意味着本会壳化尾部），不额外扫描：
    // 命中即**放弃窗口化**并禁用（宁可没有窗口化，也不能让模型读壳），会话照常打开。
    //
    // 复核（N-1 误报修复配套）：这条判的是「**计算出的清槽区间**有没有覆盖尾部」，
    // 不看事件内容，因此 shellDecode 的历史最小化标记 (`SHELLDECODE-MARK`) **不会**
    // 让它误报 —— 与 packed 侧那条按证据判的校验不同源，不受同一误报影响。
    if (start > boundary) {
      stats.tailShellLeaks += 1
      diag( //#FSP:545C2
        `[W545C2]  ${WINDOW_TAIL_SHELL_LEAK} id=${shortId(session.id)} seq=${boundary}`
        + ` count=${start - boundary} at=lib/windowed-log.js:tryWindow`
        + '（尾部会被壳化 → 放弃窗口化并禁用，绝不让模型读壳）',
      )
      windowingDisabled = true
      diag(`WINDOW-SKIP reason=tail-shell-leak id=${shortId(session.id)}`) //#FSP:546FD
      return false
    }
    // ## 批 6：窗口列前移 —— 在骨架化前从真身 log 捕获完整信封字段（仅需要的 seq）。
    const windowShellExtras = new Map()
    for (let extraSeq = 0; extraSeq < start; extraSeq += 1) {
      const extraEvent = log[extraSeq]
      if (extraEvent === null || typeof extraEvent !== 'object') continue
      const extraData = extraEvent.data
      const extraSource = extraData?.source ?? extraData?.message?.source
      const entry = {}
      if (extraSource !== null && typeof extraSource === 'object') entry.source = extraSource
      if (extraEvent.type === 'session/title') entry.fullData = extraData
      if (extraEvent.type === 'session-log-deepseek/delivery-accepted') entry.fullData = extraData
      const toolCallId = extraData?.callId ?? extraData?.toolCallId
      if (extraEvent.type === 'tool/call' || extraEvent.type === 'tool/result') {
        const toolFields = {}
        for (const key of ['callId', 'toolCallId', 'name', 'id']) if (extraData?.[key] !== undefined) toolFields[key] = extraData[key]
        if (Object.keys(toolFields).length > 0) entry.toolFields = toolFields
      }
      if (Object.keys(entry).length > 0) windowShellExtras.set(extraSeq, entry)
    }
    // ## 清槽：**先建临时数组，再整体换入**（X-02，2026-12-12）
    //
    // 旧实现就地写 `log[i] = skeleton`，而它后面的校验
    // （seq 不变 / `defineProperty(session, STATE)`）一旦抛错：
    //   - 前缀**已经换壳**，`STATE` 却**还没定义** → `stateOf()` 返回 undefined
    //     → 全退出通道退回宿主原实现 `[...this.log]` 把壳交给调用方（真身不变量被破），
    //   - 而且没有任何回滚。
    //
    // 现在：壳先写进 `nextLog`（与 `log` 同一 length 的临时数组），
    // 判定全部通过、`STATE` 也装好之后，才**一次性**把窗口内槽位换过去；
    // 换入之后到 tryWindow 返回之间只有 O(1) 操作（不再有抛点）。
    // 任何提前返回/抛错路径都执行 finally 里的**回滚**：把已被替换的槽位还原成真身。
    //
    // ⚠ 清槽循环**只许**对这个临时数组（`phase = 'stage'`）或"已经进过 swap 的槽位"
    // （`phase = 'swap'`）写入；其它任何阶段都不许碰 `log` —— 那会把回滚吃掉。
    /** 'stage' = 只写 nextLog；'swap' = 整体换入中；'commit' = 已换入且不再回滚。 */
    let phase = 'stage'
    /** 回滚上限：只有被 swap 换掉的槽位才有资格被"真身"还原。 */
    let rollbackUpTo = 0
    /** 已换入窗口的槽位原值（回滚用；commit 后立即丢弃，不常驻）。 */
    let replaced = []
    /** 保留集里被测到的最重一条（A/B 两边共用同一个值，见下）。 */
    const keepHeaviest = { seq: -1, bytes: 0 }
    /** 临时数组下标（只在 phase='stage' 有意义）。 */
    let scan = 0
    /** 本次是否把会话登记进了按 id 的兜底索引（回滚时要撤，见 finally）。 */
    let rememberedById = false
    /**
     * 回滚锚点的**保底候选**：首条被壳化的真身 seq（`-1` = 还没有）。
     *
     * ## 为什么需要它（issue：T-03 纯日志夹具窗口化退化为 no-anchor）
     *
     * 锚点 `keepHeaviest` 只在 `keep` 集里采样。`keep` 是"必须常驻真身"的一小撮
     * （header / surface 节点 / 被引用事件）。合成或不含 header 的纯日志前缀
     * （`events` 夹具：turn/step 构造事件 + 一条 user/message，中间没有 header）
     * 的 `keep` **可以是空的** —— 这时 `keepHeaviest.seq = -1` → 判 `no-anchor`
     * → 整个窗口化被拒（`log` 保持全量真身，功能性但不省内存）。
     *
     * 锚点的唯一用途是回滚时给"原值本身就是壳"的槽位顶一条真身；而**每一条被壳化的
     * 真身**本身就是真身样本，比 keep 集里挑出来的等价甚至更准。所以保留集没样本时，
     * 用首条被壳化的真身当锚点。
     */
    let firstShelledRealSeq = -1
    /** CV-01：swap 时被换掉的槽位原值（只含被换掉的 seq；commit 时一起释放）。 */
    // ## R5-05：**不再保存原真身引用**（近全长结构，红线 1）。回滚改为按需稀疏回读。
    /** 回滚时按需读一条原真身（稀疏单点；失败返回 undefined，由回滚路径 fail-closed 计数）。 */
    const readOriginalForRollback = (seq) => {
      stats.rollbackSparseReads = (stats.rollbackSparseReads ?? 0) + 1
      if (rangeRead === undefined) return undefined
      try {
        const part = rangeRead(session, seq, seq + 1)
        if (!Array.isArray(part)) return undefined
        for (const event of part) {
          if (event !== null && typeof event === 'object' && event.seq === seq && !isSkeletonEvent(event)) return event
        }
      } catch { /* 读失败由调用方计入 rollbackReadMiss */ }
      return undefined
    }
    // ## CV-01（2026-12-14）：`nextLog` 不再整份 `log.slice()`（那是 N 条引用常驻）
    //
    // swap 只需要"被壳化的那几条"，其余槽位 `log[i]` 原样不动。所以暂存换成
    // **只装骨架的 Map**（条数 = 被壳化条数，远小于 N），swap 段直接按 seq 换入。
    /** 暂存：seq → 将要换入的骨架事件（只含真正被壳化的 seq）。 */
    const stagedShells = new Map()
    let cleared = 0
    let skeletonBytes = 0
    let keptBytes = 0
    /**
     * 本次窗口化时，每个骨架 seq 的真实来源会话 id。
     *
     * 这是**唯一**能让 `persistBatch` 正确回盘的凭据：宿主的写盘钩子拿到的是
     * `snapshotJsonValue` 深拷贝，`skeletonSourceOf` 在克隆件上恒为 undefined
     *（见 `slim-events.MARKERS.provenance` 的说明）。
     *
     * 所以这里把「骨架 seq → 来源」记下来，按 sessionId 存进全局注册表，
     * 写盘侧按 id 查回。不记录的话 fork 子会话落盘会一律 `RANGE-MISS`。
     *
     * @type {Map<number, string>}
     */
    const provenance = new Map()
    /**
     * 前缀载荷丢弃条数（`seq < boundary` 且真正被壳化的槽位）。
     *
     * 这些事件的正文载荷**永久不出现在内存里**（磁盘上仍有原文，读路径可物化）。
     * 计数只统计真的被替换的槽位，保留集（request/header、compaction 等）不算。
     */
    let prefixPayloadDropped = 0
    /**
     * 读面（`seq >= boundary`）里因内存压力被壳化的条数。
     *
     * 正常应为 0（读面整段真身）。非 0 表示走了「用户明示的唯一例外」：
     * 必须每个壳都能从磁盘物化，读路径拿不到真身就抛 `SHELL-DATA-UNMATERIALIZED`。
     */
    let suffixShelled = 0
    for (let i = 0; i < start; i++) {
      if (keep.has(i)) {
        // 保留集里的完整事件也是常驻成本，一起计入斜率统计。
        const keptEvent = log[scan]
        keptBytes += estimateEventBytes(keptEvent)
        // 保留集是**最重**的一批真身，也是回滚锚点的采样源（见下面的回滚段）。
        if (keptEvent !== null && typeof keptEvent === 'object' && !isSkeletonEvent(keptEvent)) {
          const keptSize = estimateEventBytes(keptEvent)
          if (keptSize > keepHeaviest.bytes) {
            keepHeaviest.bytes = keptSize
            keepHeaviest.seq = scan
          }
        }
        scan += 1
        continue
      }
      // **逐条判定磁盘归属**（缺陷 D）：fork 出来的会话里，继承前缀的 seq
      // 只存在于**父会话文件**中。优先用 `prepare` 回盘时记录的真实来源
      //（{@link inheritedSources}），它比任何启发式都准；没有记录才退化到
      // `sourceIdOfSeq` 的兜底推断。
      const sourceId = inheritedSources?.get(i) ?? shellSourceOfEvent(log[i]) ?? sourceIdOfSeq(session, i)
      const original = log[scan]
      // ## 两档壳
      //
      // | 区间 | 形态 | 依据 |
      // |---|---|---|
      // | `seq < boundary` | **极简壳**：载荷全丢（无 time/content/arguments/id…） | 用户规则：几乎永远不会被消费 |
      // | `boundary <= seq < start` | 可物化壳（`skeletonizeEvent` 形状） | 只在读面超预算时出现（内存压力例外），读路径必须能拿回真身 |
      const skeleton = i < boundary
        ? markSkeleton(prefixShell(original), sourceId)
        : turnStepSkeleton(original, shrinkEvent(original, sourceId), sourceId)
      // `isSlimmedEvent` 标记必须搬过去（`surface-body.mayNeedBody` 只认它）。
      if (isSlimmedEvent(original)) markSlimmed(skeleton)
      // X-02：只写暂存表；真正换入 `log` 发生在下面 swap 段（全部判定通过之后）。
      stagedShells.set(i, skeleton)
      scan += 1
      if (i < boundary) prefixPayloadDropped += 1
      else suffixShelled += 1
      if (typeof sourceId === 'string' && sourceId !== '') provenance.set(i, sourceId)
      // 回滚锚点的**保底来源**：首条被壳化的真身（它就是 `log[i]` 里那条完整的真身）。
      if (firstShelledRealSeq < 0) firstShelledRealSeq = i
      skeletonBytes += estimateEventBytes(skeleton)
      cleared += 1
    }
    // ## P1（52228 回归）：**前缀载荷丢弃过多 → 不窗口化**
    //
    // 先例：13241 条会话 boundary=11101，prefixPayloadDropped=10605；窗口化后
    // 模型切换/历史读对 [0,boundary) 的每个 seq 走 `holeRead`，256 条同步块读、
    // MAX_RANGES=2 缓存被反复冲掉 → 497 次 RANGE / 11.1× 解码放大 / 95s LAG。
    // 这类“大前缀 + 大量真实载荷”会话的窗口化收益远小于历史读回填成本；
    // 直接保留真身数组（不换 log，不产生 holeRead），正常小会话仍窗口化。
    const LARGE_PREFIX_PAYLOAD_DROP_LIMIT = 4096
    if (prefixPayloadDropped >= LARGE_PREFIX_PAYLOAD_DROP_LIMIT) {
      stats.windowSkippedLargePrefix = (stats.windowSkippedLargePrefix ?? 0) + 1
      diag( //#FSP:56EEE
        `WINDOW-SKIP id=${shortId(session.id)} reason=prefix-payload-large`
        + ` total=${total} boundary=${boundary} start=${start}`
        + ` prefixPayloadDropped=${prefixPayloadDropped} limit=${LARGE_PREFIX_PAYLOAD_DROP_LIMIT}`
        + ' at=lib/windowed-log.js:tryWindow（保持真身，不产生 holeRead 回填放大）',
      )
      return false
    }
    // ## swap 前置判定（**在动 `log` 之前**，X-02）
    //
    // 两条判定原本写在清槽之后，于是失败时前缀已换壳、`STATE` 未定义。
    // 现在提前到这里：任何一条不成立都直接 `return false`（`log` 从未被写，
    // 不需要回滚）。
    //   ⓐ `clearLastSeq`：本窗口化最多可能使多少个 seq 失去唯一真身副本。
    //      这里取最保守的口径 —— `keep` 之外的**全部**前缀槽位都算"失去"。
    //      所有可物化来源（本会话文件 / 继承来源 / 每个 seq 记录过的 provenance）
    //      合计若装不下这么多 seq，就**不是一次可回滚的窗口化**。
    //   ⓑ `keepHeaviest`：保底留一条保留集里的真身做锚点。
    //      一个会话**必然**至少有一条 request/header（或 surface 节点）在保留集里；
    //      连一条都没有 → 说明这个会话形态异常 → 不让它进入「不可回滚」状态。
    const clearLastSeq = boundary
    // ## 回滚锚点的保底来源（`keep` 集为空时不再判 `no-anchor`）
    //
    // `keepHeaviest` 只在保留集里采样；合成 / 无 header 的纯日志前缀，`keep` 可能为空
    // → 旧实现判 `no-anchor` 放弃窗口化（`log` 保持全量真身，功能正确但不省内存）。
    // 而**每一条被壳化的真身**本身就是真身样本，等价甚至更准：保留集没样本就用它。
    if (keepHeaviest.seq < 0) keepHeaviest.seq = firstShelledRealSeq
    if (keepHeaviest.seq < 0) {
      stats.windowUnaddressable = (stats.windowUnaddressable ?? 0) + 1
      diag( //#FSP:576E3
        `WINDOW-SKIP reason=no-anchor id=${shortId(session.id)} total=${total}`
        + ` boundary=${boundary} keep=${keep.size}`
        + ' at=lib/windowed-log.js:tryWindow（保留集里没有一条真身可作回滚锚点）',
      )
      return false
    }

    Object.defineProperty(session, STATE, {
      value: {
        start,
        total,
        keep,
        /**
         * 读取面边界：`surfaceManager.nodes`（最终 surface）的最小 seq。
         *
         * 读路径用它判定「这条必须能拿到真身」：
         * `seq >= boundary` 拿不到真身 → 抛 `SHELL-DATA-UNMATERIALIZED`（fail-closed）。
         */
        boundary,
        /** 读面是否整段留真身（false = 内存压力模式，读面壳可物化）。 */
        suffixReal,
        ranges: [],
        /**
         * 上翻窗总字节预算（硬指标②：所有缓存必须有硬上限）。
         *
         * 存在实例上而不是读模块常量，是为了让 test.mjs 能把预算压到很小
         * 从而在几十条事件上验证「超预算就淘汰」。
         */
        rangesBudget: MAX_RANGES_BYTES,
        warned: false,
        wideWarned: false,
        /** ③ 上次复核时的 `session.log` **数组身份**（同长度替换也能识别）。 */
        boundaryHookLog: undefined,
      },
      writable: false,
      configurable: true,
      enumerable: false,
    })

    // ==================== X-02：整体换入（从这里开始的抛点全部可回滚） ====================
    //
    // 为什么不是"循环里已经换好了、这里只记账"：换入必须**成对**地与
    // `phase/rollbackUpTo/replaced` 一起推进，所以整段放进同一个 try 里。
    // 从 swap 开始到 try 结束、再到 finally 的 `phase = 'commit'` 之间，
    // 任何抛错（含别处模块塞进来的异常）都会走 finally 的**回滚**：
    //   - 已换入的槽位还原成原真身 `replaced[i]`；
    //   - `STATE` 已定义 → 已在补充回滚里摘掉（`stateOf()` 回到 undefined）。
    //
    // 这条不变量是用户定案的一部分：**不许出现"壳在 log 里、出口却没有兜底"的窗口**。
    try {
      // 登记 provenance（写盘侧靠它，见上）。
      recordProvenance(typeof session.id === 'string' ? session.id : '', provenance)
      session.eventsSnapshot = undefined
      stats.skeletonEvents += cleared
      stats.skeletonBytes += skeletonBytes
      stats.prefixPayloadDropped += prefixPayloadDropped
      stats.suffixReal += suffixReal ? total - start : 0
      stats.suffixShelled += suffixShelled
      const perEvent = cleared === 0 ? 0 : Math.round(skeletonBytes / cleared)

      // == swap：把临时数组里**真正被壳化**的槽位换进 `log`（成对记原值） ==
      //
      // `replaced` 存扁平对 (`seq, 原值`)，回滚时直接按对还原 —— 不额外驻留
      // 第二份"壳 → 真身"映射表（真身本来就在 `replaced` 里）。
      // ## CV-01：`replaced` **只记 seq**（不记事件引用）——回滚时从 `stagedShells` 旁边的
      // R5-05：`replaced` 只记 seq；原值不保存，回滚时才按需稀疏回读。
      phase = 'swap'
      for (const [seq, skeleton] of stagedShells) {
        if (keep.has(seq)) continue
        if (log[seq] === skeleton) continue
        rollbackUpTo = seq
        replaced.push(seq)
        stats.swapRollbackSeqsPeak = Math.max(stats.swapRollbackSeqsPeak ?? 0, replaced.length)
        stats.swapOriginalsPeak = Math.max(stats.swapOriginalsPeak ?? 0, 1)
        log[seq] = skeleton
      }
      stagedShells.clear()
      // 前缀被换壳、但"窗口化完好"还差最后几步的那一小段窗口里，出口必须**知道**
      // 这些壳在哪儿可物化（`readStagedPrefixReal`）。它是本次调用专用、有界的。
      if (replaced.length > 0) {
        // `st` 早已删（见下注释）：`staged.st` 从无消费者，而它在 `tryWindow` 作用域里不存在。
        swapPrefixes.set(session, {
          session,
          sources: provenance,
          lastSeq: Math.min(clearLastSeq, start - 1),
          anchorSeq: keepHeaviest.seq,
          anchorEvent: log[keepHeaviest.seq],
          // ## X-02 出口兜底用不到 `st`（2026-12-13，实测 T-03 `st is not defined`）
          //
          // **代码路径级证据**（`swapPrefixes` 全树只有 5 处读点，见下）：
          //   - :1900 声明（WeakMap）；:3272 get；:4990 set；:5052/:5071 delete；
          //   - 唯一消费者 `readStagedPrefixReal`（:3271-3308）只读 `staged.lastSeq`
          //     (:3274) / `staged.fetched` (:3275,:3302) / `staged.sources` (:3282)；
          //   - `tryWindow` 全函数（:4631-5173）里**没有任何裸 `st` 引用**（脚本核对）。
          //   故不需要伪造一个"staged 对象"再灌 `st`：字段面已经覆盖全部消费者。
          //
          // 这条记录只被 `readStagedPrefixReal` 消费，它读 `lastSeq / sources / fetched`，
          // **从不读 `st`**。旧写法在这里写了 `st,`，而 `st` 在 `tryWindow` 作用域里
          // 根本不存在 → 形参求值即抛 `ReferenceError: st is not defined` → 换入已被执行的
          // 3704 条槽位全部回滚（`WINDOW-ROLLBACK swapped=3704`），窗口化被判失败并禁用。
          // 删掉这一项即可（语义不变：没有消费者）。
          /** 本次 swap 内已回盘并验证过的 seq（防同一批快照重复解码）。 */
          fetched: new Map(),
        })
      }

      patched.add(session)
      rememberSessionById(session)
      rememberedById = liveSessionById(session) === session
      stats.windowed += 1
      stats.droppedEvents += cleared
      // ## 口径修正：**替换动作全部完成后**再实测字节
      //
      // 旧口径在循环里用估算值累加，与最终 log 里的对象差 3.7×
      // （`WINDOW apply skeleton=737B/ev` vs 实测 275.7B/ev）——以后所有成本判断都会错。
      // 现在直接对最终数组逐条 `JSON.stringify` 求和，并验证它与载荷之和一致。
      let measuredSkeletonBytes = 0
      let measuredKeptBytes = 0
      let measuredSkeletonSlots = 0
      for (let i = 0; i < total; i += 1) {
        const event = log[i]
        if (event === undefined || event === null) continue
        let size = 0
        try { size = Buffer.byteLength(JSON.stringify(event)) } catch { size = 0 }
        if (i >= start || keep.has(i)) measuredKeptBytes += size
        else { measuredSkeletonBytes += size; measuredSkeletonSlots += 1 }
      }
      const measuredTotal = measuredSkeletonBytes + measuredKeptBytes
      const drift = measuredTotal > 0 ? Math.abs(measuredTotal - measuredSkeletonBytes - measuredKeptBytes) / measuredTotal : 0
      if (drift > 0.02) diag(`WINDOW-MEASURE-DRIFT id=${shortId(session.id)} drift=${(drift * 100).toFixed(1)}%`) //#FSP:5920D
      const measuredCleared = Math.max(1, measuredSkeletonSlots)
      const measuredPerEvent = Math.round(measuredSkeletonBytes / measuredCleared)
      diag( //#FSP:5930E
        `WINDOW apply id=${shortId(session.id)} total=${total}`
        + ` boundary=${boundary}`
        + ` prefixPayloadDropped=${prefixPayloadDropped}`
        + ` suffixReal=${suffixReal ? total - start : 0}`
        + ` suffixShelled=${suffixShelled}`
        + ` suffixMode=${suffixReal ? 'real' : 'pressure'}`
        + ` suffixEstBytes=${suffixBytes}`
        + ` keep=${total - start}`
        + ` keptOutside=${keep.size} cleared=${cleared}`
        + ` skeleton=${measuredPerEvent}B/ev (${measuredSkeletonBytes}B measure=post-mutation)`
        + ` keptFull=${measuredKeptBytes}B`
        + ` estSkeleton=${skeletonBytes}B estKept=${keptBytes}B`
        + ` droppedSeqs=[0,${start}) slots=${total}`,
      )
      // A：windowed data 壳化（失败 fail-open，不改 data）。
      try {
        const windowState = stateOf(session)
        if (installWindowDataShell(session, windowState, { start, total, log, windowShellExtras, tokenMeterWarmed, stats, diag })) {
          if (windowState !== null && typeof windowState === 'object') windowState.dataShell = true
        }
      } catch (error) {
        stats.windowDataShellFailures = (stats.windowDataShellFailures ?? 0) + 1
        diag(`SFP-WINDOW-DATA-SHELL-FAIL id=${shortId(session.id)} cause=${String(error?.message ?? error).slice(0, 160)}`) //#FSP:597D7
      }
      // 从这里起 `log` 里有壳、"会话已窗口化"、出口兜底三者**同时成立**，不再回滚。
      phase = 'commit'
      replaced = []
      swapPrefixes.delete(session)
      return true
      // eslint-disable-next-line no-useless-catch
    } catch (error) {
      // 回滚交给 finally（`phase !== 'commit'` 时执行），这里只补一条可观测码。
      stats.rollbacks += 1
      stats.swapRollbacks += 1
      diag( //#FSP:59A23
        `WINDOW-ROLLBACK id=${shortId(session.id)} total=${total} start=${start}`
        + ` swapped=${replaced.length} err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)}`
        + ' at=lib/windowed-log.js:tryWindow（换入后抛错 → 已替换槽位全部还原成真身）',
      )
      throw error //#FSP:59B76
    } finally {
      if (phase !== 'commit') {
        // ## 回滚：把**已经换进 `log`** 的槽位还原成真身（X-02）
        //
        // 顺序很重要：先摘 STATE（否则 `stateOf()` 命中一个"壳已还原但记录还挂着"
        // 的半成品状态），再还原槽位，最后摘 swap 覆盖表。
        swapPrefixes.delete(session)
        let restored = 0
        let anchorUsed = 0
        // ## R5-05：`replaced` 只存 seq；原值按需稀疏回读（不持近全长引用表）。
        for (let k = replaced.length - 1; k >= 0; k -= 1) {
          const seq = replaced[k]
          // R5-05：按需从盘上稀疏单点回读原真身（不持有近全长引用表）。
          const original = readOriginalForRollback(seq)
          const current = log[seq]
          if (current === original) continue
          if (original !== null && typeof original === 'object' && !isSkeletonEvent(original)) {
            log[seq] = original
            restored += 1
            continue
          }
          // 原值本身就是壳（极少见：清槽前就有壳）→ 用锚点顶上，好过留一个
          // 出口无法兜底的壳。锚点在 swap 之前就存下来了，不受 swap 影响。
          const anchor = log[keepHeaviest.seq]
          if (seq !== keepHeaviest.seq && anchor !== null && typeof anchor === 'object'
            && !isSkeletonEvent(anchor)) {
            log[seq] = anchor
            anchorUsed += 1
          }
          // R5-05：盘上也读不到、锚点也顶不上 → 显式计数（fail-closed 可见，不静默）。
          if (log[seq] === current && (original === undefined)) {
            stats.rollbackReadMiss = (stats.rollbackReadMiss ?? 0) + 1
          }
        }
        let stateDetached = false
        try {
          // 先摘 STATE：否则 `stateOf()` 会命中一个"壳已还原、记录还挂着"的半成品。
          if (stateOf(session) !== undefined) {
            delete session[STATE]
            stateDetached = true
          }
        } catch { /* 摘除失败已由下面的码记录 */ }
        patched.delete(session)
        // 按 id 的兜底索引也要撤：它会让 `snapshotEvents` 走 "同 id 接管过" 分支。
        if (rememberedById && typeof session?.id === 'string') {
          if (recentSessionsById.get(session.id) === session) recentSessionsById.delete(session.id)
        }
        replaced = []
        rollbackUpTo = 0
        if (restored > 0 || anchorUsed > 0 || stateDetached) {
          diag( //#FSP:5A58B
            `WINDOW-ROLLBACK-DONE id=${shortId(session.id)} restored=${restored}`
            + ` anchorFill=${anchorUsed} stateDetached=${stateDetached ? 'yes' : 'no'}`
            + ' at=lib/windowed-log.js:tryWindow',
          )
        }
      }
    }
  }

  // ==================== 列存混合容器（形态 B） ====================

  /**
   * 列存会话的整段快照：自己材料化一份冻结数组，**不写 `eventsSnapshot`**。
   *
   * ## 为什么不复用宿主原生实现
   *
   * 原生实现 `this.eventsSnapshot ??= Object.freeze([...this.log])` 会把结果
   * **永久**缓存在实例上：一次整段请求（标题生成每次 open 都会做，
   * `dsh-session-title:288`）就把列存前缀全部物化并常驻，收益当场归零。
   *
   * ## 为什么不用 `asView()` 直接返回视图
   *
   * 视图的 `ownKeys` 只暴露 `length`、`JSON.stringify` 得到 `{}`（见
   * `lib/compact-log.js` 的视图红线）。`snapshotEvents()` 是宿主与所有插件
   * 的**公共边界**，任何一处 `Array.isArray(events)` / 序列化都会踩坑。
   * 所以这里返回**真数组**（冻结），语义与原生逐条一致。
   *
   * @param {object} session - Session 实例。
   * @param {object} record - 列存记录。
   * @param {number | undefined} fromSeq - 起点（含）。
   * @param {number | undefined} toSeqExclusive - 终点（不含）。
   * @param {Map<number, object> | undefined} prefixOverride - 本次调用专用的前缀真身
   *   覆盖表（由异步预热 {@link scheduleProjectionPrefixWarm} 产生；可为 undefined）。
   *   **生命周期只到本次返回**：不缓存、不跨调用复用。
   * @returns {readonly object[]} 冻结的事件数组。
   */
  /**
   * 前缀快照壳：**只调用 `packed-shell` 的 `shellEventAt(record, seq)`**，不再自己拼。
   *
   * 真机事故：早先这里手工产 `{ type, seq, time, data: {} }` —— 宿主投影折快照时读
   * `event.data.<x>.kind` → `Cannot read properties of undefined (reading 'kind')`
   * （`buildCell` ← `applySessionListMetadata`）。空 `data` 的半成品壳比"少算"危险得多：
   * 少算只是数字偏低，空 data 是**直接 TypeError**。
   *
   * 语义：`shellEventAt` 未落地 / 抛错 / 返回 undefined / 合成出来的 `data` 为空 →
   * 一律返回 `undefined`，由 `compactSnapshot` 回退原路径 `log[seq]`（按需读真身）。
   * **绝不允许**再产出空 `data` 的壳。
   *
   * @param {object} record - 列存记录（含 `store` / `prefixLength`）。
   * @param {number} seq - 前缀 seq。
   * @returns {object | undefined} 由 `packed-shell` 合成的壳；不可合成时 undefined。
   */
  /**
   * 「零读点类型」：`shell-contract` 里**没有 REQUIRED 路径**且不是 contract B 的类型。
   *
   * 判据直接取权威表，不本地硬编码：
   *   - `requiresPayload(type) === true` → contract B（宿主读整份 data spread）→ 空 data 壳**必拒**；
   *   - `REQUIRED_PATHS_BY_TYPE[type]` 非空 → 有必填路径 → 空 data 壳**必拒**；
   *   - 两条都不成立（表里无该类型 / 明确无读点，如 `job/registered`、`compaction/start`）
   *     → 空 data 是**合法**壳（宿主不读），允许返回。
   *
   * @param {string} type - 事件类型。
   * @returns {boolean} 空 data 壳是否允许。
   */
  function emptyDataShellAllowed(type) {
    if (typeof type !== 'string' || type === '') return false
    if (requiresPayload(type) === true) return false
    const required = REQUIRED_PATHS_BY_TYPE[type]
    if (Array.isArray(required) && required.length > 0) return false
    return true
  }

  /**
   * 出口自检：**空 data 壳拒收**（真机事故：`request/context` 拿到 `data={}` 壳，
   * 宿主 `buildCell → applySessionListMetadata` 读 `data.source.kind` 直接 TypeError）。
   *
   * @param {object} shell - 刚合成的壳。
   * @param {object | undefined} record - 列存记录（诊断用）。
   * @param {number} seq - 前缀 seq。
   * @returns {boolean} true = 可以返回；false = 丢弃（调用方回退真身）。
   */
  function acceptShellOrReject(shell, record, seq) {
    const type = shell?.type
    if (emptyDataShellAllowed(type)) return true
    let isEmptyData = false
    try {
      const data = shell.data
      if (data === undefined || data === null) {
        isEmptyData = true
      } else if (typeof data === 'object') {
        // `packed-shell` 会在壳 data 里打 `__sfpShell: true` 标记；它**不算内容**。
        // 去掉标记后没有任何键 = 空壳（真机 `request/context` 事故即此形态）。
        isEmptyData = Object.keys(data).every((key) => key === '__sfpShell')
      }
    } catch {
      return true
    }
    if (!isEmptyData) return true
    stats.shellEmptyDataRejected += 1
    if (!shellEmptyDataRejectedLogged) {
      shellEmptyDataRejectedLogged = true
      diag( //#FSP:5B92F
        `SFP-SHELL-EMPTY-DATA-REJECTED id=${shortId(record?.sessionId)} type=${String(type)} seq=${seq}`
        + ' at=lib/windowed-log.js:columnShellOf（ REQUIRED/B 类类型不许空 data 壳 → 回退真身）',
      )
    }
    return false
  }

  function columnShellOf(record, seq) {
    // ## 第 7 次真机不变量：`seq >= boundary`（surface 区）**绝不壳化**
    //
    // 真机 `SFP-SURFACE-FORCED-REAL-ATTR` 显示 surface 区里出现 `payload-emptied:*`
    // 形态的壳（`command/run`、`agent/inbox/spliced`、`user/message`…）→ 读面判假 →
    // 逐条 `surface-forced-real` 读盘。不变量是「surface 及之后必须是真身」，
    // 所以这里加**最后一道闸**：surface seq 一律不返回壳（返回 `undefined` 让调用方
    // 走真身/读盘路径），并留一次性码便于真机确认是谁在往 surface 塞壳。
    if (typeof seq === 'number' && seq >= (record?.prefixLength ?? 0)) {
      stats.surfaceShellRefused = (stats.surfaceShellRefused ?? 0) + 1
      if (surfaceShellRefusedLogged === false) {
        surfaceShellRefusedLogged = true
        diag( //#FSP:5BDB3
          `SFP-SHELL-IN-SURFACE id=${shortId(record?.sessionId)} seq=${seq}`
          + ` boundary=${record?.prefixLength} at=lib/windowed-log.js:columnShellOf`
          + '（surface 区拒绝壳化：返回 undefined，走真身）',
        )
      }
      return undefined
    }
    // ## 正确性红线：列被标记 stale（压缩改写/回填过）时**一律回退读真身**，绝不给旧壳
    const staleStore = record?.store
    if (typeof staleStore?.markColumnsStale === 'function' && staleStore.columnsStale) return undefined
    // ## 首选：`packed-shell.shellEventAt(record, seq, { allowPayload: true })`
    //
    // 它是**纯内存**的壳构造（只读列、不读盘、不触发 `SHELL-NEEDS-FETCH`、不抛），
    // 且已把「缺列值→不造值/`undefined`」的规则写死（`source.kind` 字典还原、
    // `tool/result.callId`、`assistant provider/model`、`turn/end.reason`）。
    // 第三参 `allowPayload` 由 `packed-source-fix` 实现：落地后**物化集合**也能给壳，
    // 本文件无需再改；当前版本忽略该参数（物化集合仍返回 undefined）→ 走下面的回退。
    try {
      // ## 传参修正（真机 v23 事故）：`shellAt` 是 **`ShellSidecar`** 的方法，不是 compact record 的。
      // 之前把 compact record 直接传给 `shellEventAt`，其内部判 `typeof record.shellAt !== 'function'`
      // 恒成立 → 每天全量快照 100% 返回 undefined → 全部回退 `log[seq]` 读盘
      // （真机表现：`SFP-SNAPSHOT-PREFIX-SHELL-SKIP` 每快照 1 次、`RANGE events=4096` 168 条、2.6s/次）。
      const sidecar = typeof record?.shellAt === 'function'
        ? record
        : (typeof record?.store?.shellAt === 'function' ? record.store : undefined)
      const shell = sidecar === undefined ? undefined : shellEventAt(sidecar, seq, { allowPayload: true })
      if (shell !== null && typeof shell === 'object') {
        // ③ 不可壳化类型在**任何区域**都不许出壳（`agent/inbox/spliced` 等；
        // `shell-contract` 是唯一裁决表，packed 侧漏判时这里兜住）。
        const unshellableReason = unshellableReasonOf(shell.type)
        if (typeof unshellableReason === 'string' && unshellableReason !== '') {
          stats.shellUnshellableRejected = (stats.shellUnshellableRejected ?? 0) + 1
          return undefined
        }
        if (!acceptShellOrReject(shell, record, seq)) return undefined
        return isSkeletonEvent(shell) ? shell : markSkeleton(shell, typeof record?.sessionId === 'string' ? record.sessionId : undefined)
      }
    } catch {
      // 合成抛错 → 落到 materialize 回退（再不行就 undefined，由调用方读盘）。
    }
    // ## 回退：`store.materialize(seq)`（`ShellSidecar` 公共 API；规则同源）
    const store = record?.store
    if (store === null || typeof store !== 'object') return undefined
    if (typeof store.materialize !== 'function') return undefined
    try {
      const shell = store.materialize(seq)
      if (shell === null || shell === undefined || typeof shell !== 'object') return undefined
      if (!acceptShellOrReject(shell, record, seq)) return undefined
      return isSkeletonEvent(shell) ? shell : markSkeleton(shell, typeof record?.sessionId === 'string' ? record.sessionId : undefined)
    } catch {
      // `ShellNeedsFetchError`（前缀真身零驻留）/ `ShellDataUnmaterializedError` → 回退 log[seq]
      return undefined
    }
  }


  /**
   * 事件被改写/追加/回填 → **快照缓存与列壳立刻失效**（正确性红线）。
   *
   * 宿主压缩会在**不改变 total** 的情况下改写前缀事件；`snapshotCache` 只按 total 失效时
   * 会静默返回旧快照。所以任何变更路径都要清缓存，并通知列存把壳列标记为 stale
   * （`store.markColumnsStale` 由 `packed-source-fix` 提供；未落地时静默跳过）。
   *
   * @param {object | undefined} record - 列存记录（可能尚未构造完成）。
   * @param {string} reason - 变更原因（诊断用）。
   * @returns {void}
   */
  /**
   * 惰性事件标记（方案 A）：`event[LAZY_EVENT]` 存在即为惰性对象。
   *
   * 真机证据：`dsh-agent-loop:311` 的 `eventsNewestFirst` 只消费 `event.type`，
   * `user/message` 才读 `data.source.kind`，命中那一条才读 `data.source.{form,sections}`。
   * 所以前缀里契约 B 类事件**不需要正文** —— 但此前为构造数组把它们全回盘（`decoded=68,276`）。
   */
  const LAZY_EVENT = Symbol.for('dsh.sessionFirstpaint.lazyEvent')

  /** 列里取 `type`（零磁盘）。 */
  function lazyTypeOf(record, seq) {
    const dict = globalThis[Symbol.for('dsh.sessionFirstpaint.shellTypeDict')]
    const storeLocal = record?.store
    const names = storeLocal?.typeNames ?? dict?.names
    if (names === undefined || storeLocal === undefined) return undefined
    const typeId = storeLocal.typeIds?.[seq]
    return typeId === undefined ? undefined : names[typeId]
  }

  /** 列里取 `time`（块基准 1024 + 块内 delta；溢出优先）。 */
  function lazyTimeOf(record, seq) {
    const storeLocal = record?.store
    if (storeLocal === undefined) return undefined
    if (typeof storeLocal.timeOf === 'function') {
      const time = storeLocal.timeOf(seq)
      return isValidEventTime(time) ? time : undefined
    }
    let time
    if (typeof storeLocal.timeOverflow?.get === 'function') time = storeLocal.timeOverflow.get(seq)
    if (typeof time !== 'number') {
      const block = storeLocal.timeBlocks?.[Math.floor(seq / 1024)]
      const delta = storeLocal.timeDeltas?.[seq]
      if (typeof block === 'number' && typeof delta === 'number') time = block + delta
    }
    // S-06：`time: 0` 合法（0.3.0 `validation.ts:117-123` 只要求 safe integer），
    // 不把 0 当"取不到列值"；判据单一来源 = `shell-contract.isValidEventTime`。
    return isValidEventTime(time) ? time : undefined
  }

  /**
   * 惰性对象无法物化时的**响亮回退**：打唯一码 + 争取用户可见警告，绝不静默。
   *
   * 通道优先级：`ctx.get(...)` 上的通知/警告服务 → `ctx.logger.warn` → 仅 `diag`。
   *
   * @param {string} sessionId - 会话 id。
   * @param {number} seq - 事件 seq。
   * @param {string} reason - 失败原因。
   * @returns {void}
   */
  function notifyLazyFallback(sessionId, seq, reason) {
    stats.lazyEventFallbacks += 1
    const code = 'SFP-LAZY-EVENT-FALLBACK'
    const message = `某会话历史事件按需读取失败，已回退为完整物化（${code} id=${shortId(sessionId)} seq=${seq} reason=${reason}）`
    diag(`${code} id=${shortId(sessionId)} seq=${seq} reason=${reason} at=lib/windowed-log.js:materializeLazyEvent`) //#FSP:5D80E
    const ctx = sessions?.ctx
    const services = ['notify', 'notification', 'toasts', 'warnings']
    if (typeof ctx?.get === 'function') {
      for (const name of services) {
        let service
        try { service = ctx.get(name) } catch { service = undefined }
        if (service === undefined || service === null) continue
        const fn = typeof service === 'function'
          ? service
          : (typeof service.warn === 'function'
            ? service.warn.bind(service)
            : (typeof service.notify === 'function' ? service.notify.bind(service) : undefined))
        if (typeof fn !== 'function') continue
        try {
          fn(message)
          stats.lazyEventFallbacksUserVisible += 1
          return
        } catch {
          // 继续尝试下一个通道
        }
      }
    }
    if (typeof ctx?.logger?.warn === 'function') {
      try {
        ctx.logger.warn(message)
        stats.lazyEventFallbacksUserVisible += 1
        return
      } catch {
        // 落到 diag（已打）
      }
    }
    // 没有任何用户可见通道：diag 已带唯一码（不静默），计数如实记在 lazyEventFallbacks。
  }

  /**
   * 物化一条惰性事件：`rangeRead` 单条 → 容器按需读；都失败返回 `undefined` 并告警。
   *
   * @param {object} record - 列存记录。
   * @param {object} session - Session 实例。
   * @param {number} seq - 前缀 seq。
   * @returns {object | undefined} 真身事件。
   */
  function materializeLazyEvent(record, session, seq) {
    const sessionId = record?.sessionId ?? session?.id
    if (rangeRead !== undefined) {
      try {
        const part = rangeRead({ id: sessionId }, seq, seq + 1)
        if (Array.isArray(part) && part.length > 0) {
          const hit = part[0]
          if (hit !== null && typeof hit === 'object' && hit.type !== undefined) return hit
        }
      } catch {
        // 单条区间读失败 → 试容器按需读
      }
    }
    try {
      const event = session?.log?.[seq]
      if (event !== null && typeof event === 'object' && event.type !== undefined) return event
    } catch {
      // 容器读也失败 → 走响亮回退
    }
    notifyLazyFallback(sessionId, seq, 'materialize-failed')
    return undefined
  }

  // ==================== 惰性事件：共享批次（一次合并读物化整批） ====================

  /**
   * 活跃惰性批次：`sessionId → Set<batch>`（**每会话**最多 2 个：当前快照 + 上一快照）。
   *
   * ## 为什么不能是全局 Set（B-R4 #5）
   *
   * 旧实现 `while (activeLazyBatches.size > 2)` 是**全局**上限：A/B 两会话交替快照时，
   * B 的新批次会把 **A 当前正在用的批次**淘汰掉（`retired` + 清缓存）→ A 后续取 `.data`
   * 只能走单条兜底读（真机 42s 形态）。按会话分组后，淘汰只发生在**同一个会话**内部。
   *
   * 会话 key 取 `session.id`（拿不到时用 `record.sessionId`，再不行用 `(no-session)` 独占一桶）。
   */
  const activeLazyBatches = new Map()
  /** 会话 key 无法判定时用的兜底桶（绝不与任何真实会话混桶）。 */
  const LAZY_BATCH_NO_SESSION = '(no-session)'
  /** E#1：单批惰性缓存的**字节预算**（超出按 LRU 淘汰最旧条目）。 */
  const LAZY_BATCH_CACHE_BUDGET_BYTES = 32 * 1024 * 1024
  /** E#1：活跃桶（会话）上限，按最近使用 LRU 淘汰。 */
  const LAZY_BATCH_MAX_BUCKETS = 2

  /**
   * 惰性批次所属的**会话分组键**。
   *
   * @param {object} batch - 批次对象。
   * @returns {string} 会话 id（或兜底桶名）。
   */
  function lazyBatchKeyOf(batch) {
    const sessionId = batch?.session?.id ?? batch?.record?.sessionId
    return typeof sessionId === 'string' && sessionId !== '' ? sessionId : LAZY_BATCH_NO_SESSION
  }

  /**
   * 建一个**快照级**惰性批次：所有惰性事件共享它，首次 `.data` 访问触发**一次合并读**。
   *
   * 真机教训（v32）：每条 `.data` 各走一次单条 `rangeRead` → 7,568 次 × ≈5.6ms = 42s。
   * 现在整批用 `seqRunsOf(seqs, SNAPSHOT_MERGE_GAP)` 合并成约 76 个区间，一次读完，
   * 结果按 seq 缓存（**每 seq 只物化一次**）。
   *
   * @returns {object} 批次对象。
   */
  function createLazyBatch(record, session) {
    const batch = {
      record,
      session,
      seqs: [],
      cache: new Map(),
      ensured: false,
      retired: false,
    }
    const key = lazyBatchKeyOf(batch)
    let bucket = activeLazyBatches.get(key)
    if (bucket === undefined) {
      bucket = new Set()
      activeLazyBatches.set(key, bucket)
    }
    bucket.add(batch)
    // E#1：桶数按**最近使用** LRU（Map 插入序，touch = 删后重插）
    activeLazyBatches.delete(key)
    activeLazyBatches.set(key, bucket)
    while (activeLazyBatches.size > LAZY_BATCH_MAX_BUCKETS) {
      const oldestKey = activeLazyBatches.keys().next().value
      if (oldestKey === undefined) break
      const evicted = activeLazyBatches.get(oldestKey)
      activeLazyBatches.delete(oldestKey)
      stats.lazyBatchBucketEvicted = (stats.lazyBatchBucketEvicted ?? 0) + 1
      if (evicted !== undefined && typeof evicted === 'object' && typeof evicted.clear === 'function') {
        for (const oldBatch of evicted) {
          if (typeof oldBatch?.cacheBytes === 'number') stats.lazyBatchCacheBytes = Math.max(0, (stats.lazyBatchCacheBytes ?? 0) - oldBatch.cacheBytes)
          oldBatch.cache.clear()
          oldBatch.cacheBytes = 0
          oldBatch.retired = true
        }
      }
    }
    // 有界：**每个会话**只保留最近 2 个批次；更旧的 retire（清缓存，后续靠重跑/单条读兜底）
    while (bucket.size > 2) {
      const oldest = bucket.values().next().value
      if (oldest === undefined) break
      bucket.delete(oldest)
      // 期望恒 0：分组后淘汰的批次必属本会话；万一 key 退化（拿不到 session.id）才会计数
      if (lazyBatchKeyOf(oldest) !== key) stats.lazyBatchEvictedForeign += 1
      oldest.cache.clear()
      oldest.retired = true
    }
    return batch
  }

  /**
   * 快照失效/前缀改写时清活跃批次（否则压缩改写后的旧数据会复活）。
   *
   * @param {string} [sessionId] - 只清**该会话**的批次（前缀改写只会让本会话的快照作废）；
   *   省略 = 清全部（保持旧语义，但会误伤其它会话的当前批次 → 打一次性码 `SFP-LAZY-RETIRE-ALL`）。
   * @returns {void}
   */
  function retireLazyBatches(sessionId) {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const bucket = activeLazyBatches.get(sessionId)
      // ## issue #10.2：`bucket` 为空必须先返回（**不能**先 `for…of`）
      //
      // 旧实现顺序是「先 `for (const batch of bucket)`、后 `if (bucket === undefined) return`」：
      // 该会话**没有**活跃惰性批次时 `bucket === undefined`，`for…of undefined` 直接抛
      // `TypeError: bucket is not iterable`。`packedShell=true` 的 fork 路径必然走到这里
      // （子会话在快照失效时调 retire，但它还没有任何批次）→ **fork 100% 撞崩**。
      // 两道守卫都在循环之前；同时删掉原来的**第二轮**遍历（它和第一轮做同一件事，
      // 只是少了记账 —— 第一轮已经`clear()`+`retired=true`+`cacheBytes=0`）。
      if (bucket === undefined) return
      // E#1：卸载会话时把该桶的批次字节记账扣回（并清缓存）
      for (const batch of bucket) {
        if (typeof batch?.cacheBytes === 'number') stats.lazyBatchCacheBytes = Math.max(0, (stats.lazyBatchCacheBytes ?? 0) - batch.cacheBytes)
        try { batch.cache.clear() } catch { /* 已消失的桶 */ }
        batch.cacheBytes = 0
        batch.retired = true
      }
      activeLazyBatches.delete(sessionId)
      return
    }
    // 无参 = 清全部（旧语义）：这是**会误伤别的会话**的路径，必须留码 + 计数
    if (activeLazyBatches.size > 0) {
      stats.lazyRetireAll += 1
      if (!lazyRetireAllLogged) {
        lazyRetireAllLogged = true
        diag( //#FSP:5F8B2
          `SFP-LAZY-RETIRE-ALL sessions=${activeLazyBatches.size}`
          + ' at=lib/windowed-log.js:retireLazyBatches'
          + '（无 sessionId 的全局 retire：会一并作废其它会话的当前惰性批次，调用方应传 sessionId）',
        )
      }
    }
    for (const bucket of activeLazyBatches.values()) {
      for (const batch of bucket) {
        batch.cache.clear()
        batch.retired = true
      }
    }
    activeLazyBatches.clear()
  }

  /**
   * 一次性物化整批：合并区间 → 逐区间 `rangeRead` → 按 seq 填入批次缓存。
   *
   * ## retired 批次允许"再来一次合并读"（真机 42s 形态的根因修复）
   *
   * 早先 `retired` 立刻 return，`lazyRealEvent` 于是逐条走单条 `rangeRead`
   *（真机 7,568 次 × ≈5.6ms = 42s）。现在：retired 批次**允许重跑一次**整批合并读
   *（`lazyBatchRebatches` 计数）；仍失败才落单条（`lazyBatchRetiredSingleReads`）。
   *
   * ## `ensured` 只在**成功走完**后置位
   *
   * 早先在同步 ensure 之前置 `ensured = true`：中途抛/提前 return 会让该批次永久不再尝试。
   *
   * @param {object} batch - `createLazyBatch` 的返回。
   * @returns {void}
   */
  function ensureLazyBatch(batch) {
    if (batch.ensured && batch.retired !== true) return
    if (batch.retired === true) {
      // 已重试过一次就不再试（避免每次访问都重跑整批）
      if (batch.rebatchTried === true) return
      batch.rebatchTried = true
      stats.lazyBatchRebatches += 1
    }
    const seqs = batch.seqs
    if (seqs.length === 0 || rangeRead === undefined) return
    // record 已释放 / 已 decompact：批量重跑没有意义，交给单条兜底（并计数）
    if (batch.record?.switched === true || batch.record?.store === undefined) {
      stats.lazyBatchRetiredSingleReads += 1
      return
    }
    const sessionId = batch.record?.sessionId ?? batch.session?.id
    const runs = boundedRuns(seqs, 4096, SNAPSHOT_MERGE_GAP)
    stats.lazyBatchRuns += runs.length
    // 触发者：批量是**第一次 `.data` 访问**带起来的，这里的栈才是真凶（每个快照 1 条）
    const from = firstForeignFrame()
    let decoded = 0
    for (const [lo, hi] of runs) {
      let part
      try {
        part = rangeRead({ id: sessionId }, lo, hi + 1)
      } catch (error) {
        // 不许静默：区间读失败必须留码 + 计数（物化失败会走响亮回退兜底）
        stats.lazyBatchReadFails += 1
        if (!lazyBatchReadFailLogged) {
          lazyBatchReadFailLogged = true
          diag( //#FSP:6030B
            `SFP-LAZY-BATCH-READ-FAIL id=${shortId(sessionId)} span=[${lo},${hi + 1})`
            + ` cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:ensureLazyBatch`,
          )
        }
        continue
        continue
      }
      if (!Array.isArray(part)) continue
      decoded += part.length
      stats.lazyBatchDecodedEvents += part.length
      for (const event of part) {
        const seq = event?.seq
if (typeof seq === 'number' && !batch.cache.has(seq)) {
        // E#1：字节预算（32MB/批）—— 超出按 LRU 淘汰最旧条目，防单批 75MB 常驻
        const bytes = estimateEventBytes(event)
        batch.cache.set(seq, event)
        batch.cacheBytes = (batch.cacheBytes ?? 0) + bytes
        stats.lazyBatchCacheBytes = (stats.lazyBatchCacheBytes ?? 0) + bytes
        while (batch.cacheBytes > LAZY_BATCH_CACHE_BUDGET_BYTES && batch.cache.size > 0) {
          const oldestSeq = batch.cache.keys().next().value
          if (oldestSeq === undefined) break
          const oldEvent = batch.cache.get(oldestSeq)
          batch.cache.delete(oldestSeq)
          const oldBytes = estimateEventBytes(oldEvent)
          batch.cacheBytes = Math.max(0, batch.cacheBytes - oldBytes)
          stats.lazyBatchCacheBytes = Math.max(0, (stats.lazyBatchCacheBytes ?? 0) - oldBytes)
          stats.lazyBatchCacheTrimmed = (stats.lazyBatchCacheTrimmed ?? 0) + 1
        }
      }
      }
    }
    diag( //#FSP:608CF
      `SFP-LAZY-BATCH-FILL id=${shortId(sessionId)} seqs=${seqs.length} runs=${runs.length}`
      + ` decoded=${decoded} from=${from} at=lib/windowed-log.js:ensureLazyBatch`,
    )
    // 只有**成功走完**才置 ensured：中途抛/提前 return 时下次访问还会再试
    batch.ensured = true
  }

  /**
   * I：惰性事件物化成功后，把该 seq 从「超预算待物化清单」里删掉（用完即清）。
   *
   * 集合只用于观测「还有多少条是预算外、等着按需取」；删空即整表移除该会话条目，
   * 不会随会话生命周期无限增长。
   *
   * @param {object} meta - 惰性事件 meta（`{ record, seq }`）。
   * @returns {void}
   */
  function noteSnapshotDecodePendingDone(meta) {
    const id = meta?.record?.sessionId
    if (typeof id !== 'string' || id === '') return
    const pending = snapshotDecodePending.get(id)
    if (pending === undefined) return
    pending.delete(meta.seq)
    if (pending.size === 0) snapshotDecodePending.delete(id)
  }

  /** 惰性事件取真身：批次缓存 → 批量物化 → 单条兜底（retired 批次/列缺失）。 */
  function lazyRealEvent(meta) {
    const batch = meta.batch
    // 最先被访问的 3 个 seq 的调用者（批量由第一次访问触发，第一次的调用者才是真凶）
    if (batch !== undefined) {
      if (batch.firstAccesses === undefined) batch.firstAccesses = []
      if (batch.firstAccesses.length < 3 && !batch.firstAccesses.includes(meta.seq)) {
        batch.firstAccesses.push(meta.seq)
        diag( //#FSP:60EFF
          `SFP-LAZY-FIRST-ACCESS id=${shortId(batch.record?.sessionId ?? batch.session?.id)}`
          + ` seq=${meta.seq} from=${firstForeignFrame()} at=lib/windowed-log.js:lazyRealEvent`,
        )
      }
    }
    if (batch !== undefined) {
      const hit = batch.cache.get(meta.seq)
      if (hit !== undefined) {
        // 每 seq 只记一次物化（重复访问同一 seq 不再计,也不再加读）
        if (batch.counted === undefined) batch.counted = new Set()
        if (!batch.counted.has(meta.seq)) {
          batch.counted.add(meta.seq)
          stats.lazyEventMaterializations += 1
        }
        noteSnapshotDecodePendingDone(meta)
        return hit
      }
      ensureLazyBatch(batch)
      const filled = batch.cache.get(meta.seq)
      if (filled !== undefined) return lazyRealEvent(meta)
    }
    const real = materializeLazyEvent(meta.record, meta.session, meta.seq)
    if (real !== undefined) {
      stats.lazyEventMaterializations += 1
      noteSnapshotDecodePendingDone(meta)
    } else if (batch?.retired === true) {
      // 批次已 retire 且重跑过一次批量仍拿不到 → 单条兜底（响亮计数，真机口径）
      stats.lazyBatchRetiredSingleReads += 1
    }
    return real
  }

  /**
   * 构造惰性事件：`type`/`seq`/`time` 零读盘取自列；`data` 是 getter，
   * 首次访问触发**批次合并读**（不是单条读）。
   *
   * @param {object} record - 列存记录。
   * @param {object} session - Session 实例。
   * @param {number} seq - 前缀 seq。
   * @param {object} [batch] - 快照级共享批次。
   * @returns {object | undefined} 惰性事件；列缺失时 `undefined`（调用方回退合并读）。
   */
  function makeLazyEvent(record, session, seq, batch) {
    const type = lazyTypeOf(record, seq)
    const time = lazyTimeOf(record, seq)
    if (typeof type !== 'string' || type === '' || time === undefined) return undefined
    const lazy = { type, seq, time }
    const meta = {
      record,
      session,
      seq,
      batch,
      materialize: () => lazyRealEvent(meta),
    }
    if (batch !== undefined) batch.seqs.push(seq)
    Object.defineProperty(lazy, 'data', {
      configurable: true,
      enumerable: true,
      get() {
        const event = meta.materialize()
        // ## 物化失败**必须响亮**：早先返回 `undefined`，于是 `JSON.stringify` 会**省略 data 键**
        //（`snapshotJsonValue`/typert 编码/structuredClone 同病）→ 落盘缺 payload、重读即空正文，
        // 全程无报错。这里改成抛带码 Error，任何序列化路径都会立刻暴露。
        if (event === undefined) {
          const error = new Error(
            `SFP-LAZY-EVENT-MATERIALIZE-FAIL id=${String(meta.record?.sessionId ?? meta.session?.id)}`
            + ` seq=${meta.seq} at=lib/windowed-log.js:makeLazyEvent(data getter)`
            + '（惰性事件物化失败：绝不允许静默省略 data 键）',
          )
          error.code = 'SFP-LAZY-EVENT-MATERIALIZE-FAIL'
          error.seq = meta.seq
          error.sessionId = meta.record?.sessionId ?? meta.session?.id
          stats.lazyMaterializeThrows += 1
          throw error //#FSP:61B99
        }
        return event.data
      },
    })
    Object.defineProperty(lazy, LAZY_EVENT, { value: meta, configurable: true, enumerable: false })
    return lazy
  }

  /** 是否惰性事件（写盘路径必须先用 {@link materializeLazy} 物化）。 */
  function isLazyEvent(event) {
    return event !== null && typeof event === 'object' && event[LAZY_EVENT] !== undefined
  }

  /**
   * 序列化前**统一物化**：把数组里的惰性事件换成真身（`lazyEventsMaterializedForSerialize += n`）。
   *
   * 为什么必须有：惰性 `data` 是 getter，`JSON.stringify`/`structuredClone`/编码器一旦碰到
   * 未物化的惰性事件要么触发批量读（不可控时机），要么在失败时抛错（改后行为）。
   * 交给这些出口前先显式物化，读次数可预期、失败可解释。
   *
   * @param {readonly object[]} events - 事件数组（可为冻结数组）。
   * @returns {object[]} 新数组（惰性事件已换成真身；非惰性原样）。
   */
  function materializeLazyForSerialize(events) {
    if (!Array.isArray(events)) return events
    let replaced = 0
    let out = events
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]
      if (!isLazyEvent(event)) continue
      // 只在**真的有惰性事件**时才复制数组：无惰性时返回**同一个引用**（零开销、
      // 调用方可以靠 `result !== events` 判断「这次是否发生了物化」）。
      if (out === events) out = events.slice()
      out[index] = materializeLazy(event)
      replaced += 1
    }
    if (replaced > 0) stats.lazyEventsMaterializedForSerialize += replaced
    return out
  }

  /** 取惰性事件的**真身**；物化失败时返回原对象（并已发响亮回退）。 */
  function materializeLazy(event) {
    const meta = event?.[LAZY_EVENT]
    if (meta === undefined) return event
    const real = meta.materialize()
    return real === undefined ? event : real
  }

  /**
   * 持久化「前缀被原地改写过」这个事实（A-R8-1）。
   *
   * ## 为什么必须持久化
   *
   * hydrate 的闸门①只能看到内存信号（`record.prefixRewriteEpoch` / `store.columnsEpoch`），
   * 两者重启后都归零；而 `sessionProjectionCache` 的持久行是**压缩改写前**折叠出来的。
   * 重启后闸门放行 → 用旧行播种 → `advanceCell` 只向前不重折 → 内容敏感投影
   * （`turnOutline` 预览、compaction 摘要）永久停在旧内容，静默且不可自愈。
   *
   * ## 做法
   *
   * 在该会话的 projection cache 行里写一枚**标记行** `@prefixRewriteEpoch`
   * （`{ver:0, seq:0, val:{epoch}}`，ver=0 与任何 `stateVersion` 都不匹配，
   * 所以 `viewCheckpoint` / `restore` 会忽略它；hydrate 闸门①按 key 存在与否判拒）。
   * 下一次正常 checkpoint（`cache.write`）整份替换 rows 时会自动抹掉这枚标记。
   *
   * 失败仍然**不许静默**：计数 + `SFP-PROJ-REWRITE-MARK-FAILED`（写失败只影响
   * 缓存健康，不影响主流程——最坏情况是这条会话下次 hydrate 仍可能用旧行，与旧行为相同）。
   *
   * @param {object | null | undefined} record - 压缩会话 record（含 `session` 与 `sessionId`）。
   * @returns {void}
   */
  function persistPrefixRewriteMarker(record) {
    const session = record?.session
    const header = session?.header
    const id = typeof record?.sessionId === 'string'
      ? record.sessionId
      : (typeof session?.id === 'string' ? session.id : undefined)
    const ctx = sessions?.ctx
    const cache = typeof ctx?.get === 'function' ? ctx.get('sessionProjectionCache') : undefined
    if (id === undefined || header === null || typeof header !== 'object'
      || typeof cache?.put !== 'function' || typeof cache.recordFor !== 'function') {
      stats.projRewriteMarkerSkipped += 1
      return
    }
    const cut = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    if (header.isSeeded !== true && cut !== 0) {
      stats.projRewriteMarkerSkipped += 1
      return
    }
    // 与宿主 `identityOf()`（dsh-session-projection-cache:372-379）逐字段同形。
    const identity = {
      formatVersion: header.version,
      createdAt: header.createdAt,
      isSeeded: header.isSeeded,
      inheritedEventCount: cut,
    }
    if (header.cwd !== undefined) identity.cwd = header.cwd
    const existing = cache.recordFor(id, identity)
    const rows = existing?.rows
    if (rows === null || typeof rows !== 'object') {
      // 没有可用行 ⇒ 本就没有可播种的旧 checkpoint，无需标记。
      stats.projRewriteMarkerSkipped += 1
      return
    }
    const epoch = typeof record?.prefixRewriteEpoch === 'number' ? record.prefixRewriteEpoch : 1
    const marked = { ...rows, [PROJ_REWRITE_MARKER]: prefixRewriteMarkerRowOf(epoch) }
    cache.put(id, identity, marked).then(
      () => { stats.projRewriteMarkerWrites += 1 },
      (error) => {
        stats.projRewriteMarkerFailed += 1
        diag( //#FSP:62FAF
          `SFP-PROJ-REWRITE-MARK-FAILED id=${shortId(id)} epoch=${epoch}`
          + ` err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)}`
          + ' at=lib/windowed-log.js:persistPrefixRewriteMarker',
        )
      },
    )
  }

  function invalidatePackedSnapshot(record, reason, options = {}) {
    // ## 缓存只在「前缀被原地改写」时清（真机 v31：5 次全量重建 = 5 × 40,601 解压 = 20s+）
    //
    // - **追加尾部**（`mutate:push` / append）：前缀内容没变 → 缓存仍有效，
    //   交给 `compactSnapshot` 里已有的 **EXTEND**（`from===0 && to>covered`）续建；
    // - **写盘回补**（`rehydrateForWrite`）：同样不改前缀 → 不清；
    // - 只有真的改写 `seq < prefixLength` 的既有事件（`staleColumns: true`）才清缓存 + 置 stale。
    if (options.staleColumns !== true) {
      stats.snapshotCacheKeptOnAppend += 1
      // 边界重算（surface 前移/后移）会让 `[新,旧)` 从壳改判真身 → 旧快照**必须**作废，
      // 但这不属于"前缀被改写"，所以不清列、也不计 `snapshotCacheInvalidations`。
      if (options.clearCache === true) {
        snapshotCache.clear()
        // 快照作废 → 惰性批次必须一起失效（否则压缩改写后的旧数据复活）；
        // 只清**本会话**的批次（别的会话的当前批次不该被我们顺手作废）。
        retireLazyBatches(record?.sessionId)
        stats.snapshotCacheClearedOnBoundary += 1
      }
      return
    }
    snapshotCache.clear()
    retireLazyBatches(record?.sessionId)
    stats.snapshotCacheInvalidations += 1
    // 真机回退教训（v30）：**追加尾部 / 写盘回补不改变前缀列**，绝不能置 stale。
    // 早期对 onMutate（push 追加）也 markColumnsStale → columnsStale 长期为真 →
    // columnShellOf 对整段前缀返回 undefined → snapshotPrefixShellsSkipped 3,859 → 98,624。
    // ## 每会话的「前缀被原地改写」代数（**不许用模块级全局数**）
    //
    // `hydrate` 只重放 `seq > row.seq` 的后缀（`dsh-session-projection:425`），
    // **不会重放 `row.seq` 之前的既有事件**。所以凡是在 checkpoint 之后发生过
    // 前缀原地改写（压缩 `surfaceOp: replace` / surface-body 回填 / 列重建），
    // 用该 checkpoint 播种出来的状态就是按**旧内容**算的 → 静默错误。
    // 这里在 `record` 上留一枚只增代数，供 `tryHydrateProjectionsFromCache` 判闸门。
    if (record !== null && typeof record === 'object') {
      record.prefixRewriteEpoch = (typeof record.prefixRewriteEpoch === 'number' ? record.prefixRewriteEpoch : 0) + 1
    }
    // ## A#1：前缀被**原地改写** → "盘上已确认空载荷"的记忆作废
    //
    // `staleColumns: true` 唯一语义就是「`seq < prefixLength` 的既有事件内容变了」，
    // 同一条 seq 现在可能是**有正文**的真身 → 旧确认（盘上是空）不再成立，
    // 留着会让读面把内存里的空壳当真身用（丢正文）。所以和快照缓存一起清。
    // 注意：追加尾部 / 写盘回补 / 边界重算**不**走这里（内容没变，记忆仍有效）。
    forgetConfirmedSeqs(record)
    // A-R8-1：内存代数重启归零，必须把"改写过了"**持久化**，否则新进程里的
    // hydrate 闸门①看不到任何信号 → 用改写前折叠出来的行播种 → 内容敏感投影
    // 永久停在改写前内容（静默、不可自愈）。
    persistPrefixRewriteMarker(record)
    const store = record?.store
    if (typeof store?.markColumnsStale !== 'function') return
    store.markColumnsStale(reason)
    stats.columnsStaleMarks += 1
    diag(`SFP-COLUMNS-STALE id=${shortId(record?.sessionId)} reason=${reason} at=lib/windowed-log.js:invalidatePackedSnapshot`) //#FSP:63E97
  }

  /**
   * surface 前移/后移 → 重算 `boundary = min(surfaceManager.nodes)`，不再冻结在装载时刻。
   *
   * - 新 boundary **更小**：`[新, 旧)` 由「前缀壳」改判**真身**（读一次小区间塞进保留集）；
   * - 新 boundary **更大**：这段本来就在尾部数组里（真身），复制进保留集后只更新边界；
   * - 两种情况都清快照缓存（边界变了，旧快照不可信）。
   *
   * @param {object} session - Session 实例。
   * @param {object} record - packed 列存记录。
   * @returns {void}
   */
  function refreshBoundary(session, record) {
    const nodes = session?.surfaceManager?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) return
    const oldPrefix = typeof record?.prefixLength === 'number' ? record.prefixLength : 0
    let minSeq = Infinity
    for (const node of nodes) {
      // 宿主 `surfaceManager.nodes` 是**裸数字**（`dsh-session:474 state.nodes.push(plan.seq)`），
      // 不是 `{ seq }` 对象。早先只读 `node?.seq` → 恒 undefined → `minSeq=Infinity` →
      // 在 `boundaryRecomputes += 1` 之前早退，boundary 重算**从未生效**（boundaryRecomputes=0 即指纹）。
      const seq = typeof node === 'number' ? node : node?.seq
      if (typeof seq === 'number' && seq < minSeq) minSeq = seq
    }
    if (!Number.isFinite(minSeq) || minSeq === oldPrefix) return
    stats.boundaryRecomputes += 1
    const keep = record.keepEvents
    if (minSeq < oldPrefix) {
      // 缩小：[minSeq, oldPrefix) 必须是真身 —— 读一次小区间（有界），塞进保留集。
      if (keep !== undefined && rangeRead !== undefined && oldPrefix > minSeq) {
        try {
          const real = rangeRead({ id: session.id }, minSeq, oldPrefix)
          if (Array.isArray(real)) {
            for (const event of real) {
              const seq = event?.seq
              if (typeof seq === 'number' && seq >= minSeq && seq < oldPrefix) keep.set(seq, event)
            }
          }
        } catch {
          // 读不到就让这些 seq 走容器按需读真身（`readAt` → fetchOne），绝不给壳。
        }
      }
      record.prefixLength = minSeq
      stats.boundaryShrunk += 1
    } else {
      // 扩大：`[旧, 新)` 仍在 `sidecar.tailEvents`（install 时刻的**旧引用**）里，
      // `store.materialize()` 会拿到陈旧真身 → 这里**不扩边界**，保持旧边界并计数。
      // （旧实现把 `record.tailEvents` 复制进保留集，等于把 install 时刻的旧真身当现值。）
      stats.boundaryGrowSkipped += 1
      if (!boundaryGrowSkipLogged) {
        boundaryGrowSkipLogged = true
        diag( //#FSP:649BA
          `SFP-BOUNDARY-GROW-SKIPPED id=${shortId(record?.sessionId)}`
          + ` old=${oldPrefix} want=${minSeq} at=lib/windowed-log.js:refreshBoundary`
          + '（扩大边界会拿到 install 时刻的 tailEvents 旧引用 → 保持旧边界，绝不喂陈旧真身）',
        )
      }
      return
    }
    // 保留集条数同步（边界缩小会往里塞真身；避免下一轮快照把它当"改写"重复失效）
    if (keep !== undefined) record.keepEventsSize = keep.size
    // ## C-R7 双 owner 修复：**收缩边界时尾部数组只能有一个主人**
    //
    // 早先这里给 `store.syncBoundary(…, alignedTail)` 传新数组，但**容器仍持有旧数组**
    // （`compact-container.js:253 prefixEnd` 闭包常量 + push 都写旧数组）→ 收缩后
    // 两个 tail 并存：容器继续 push 旧的、store 用新的 → 新追加对 `store.materialize`
    // 不可见（越界/错事件），下次收缩取真身得 undefined → 永久 SYNC-INCOMPLETE。
    //
    // 现在：`alignedTail` **只构造一次**；若容器提供 `rebaseTail`（fix-aux 交付中），
    // 由**容器成为唯一 owner**（rebaseTail 原子重定基准，并把同一引用交给 store），
    // 然后 `syncBoundary(prefix)` 不传 tail；纯 packed（无容器）才传同引用。
    // rebase 抛 `SFP-COMPACT-REBASE-INVALID` → 不缩边界、回退 `prefixLength` /
    // `keepEventsSize`、打码，绝不留在半状态。
    const store = record?.store
    const container = record?.container
    // ## gate 放宽（第 8 次真机）：compact 记录的 store 是 `CompactLog`（**无** `syncBoundary`），
    // 旧 gate 只认 `ShellSidecar` → compact 通道整段被跳过（连 `rebasePrefix` 都不可达）
    // → 容器 `prefixEnd` 保持旧值 → `[新boundary, 旧prefixEnd)` 仍按前缀物化（payload 已
    // 被 `planRetention` 丢）→ 读面判假 → `surface-forced-real` 逐条读盘（真机 57 次）。
    if (typeof store?.syncBoundary === 'function' || typeof record?.container?.rebasePrefix === 'function') {
      const total = Number.isInteger(session?.log?.length) ? session.log.length : -1
      // R5-01/02/03：tail 可能是覆盖视图（`Array.isArray === false`），不能再当空数组。
      const tailCandidate = record.tailEvents
      const oldTail = tailCandidate !== null && typeof tailCandidate === 'object'
        && typeof tailCandidate.length === 'number' ? tailCandidate : makeTailOverlay({ stats })
      const oldKeepSize = record.keepEventsSize
      let alignedTail = oldTail
      let usable = true
      if (total >= record.prefixLength) {
        // ## A7（2026-12-14）：**不再复制整段 tail**
        //
        // 旧写法 `new Array(total - 新prefixLength)` 后逐条拷 `oldTail[...]`：
        // 每次收缩都是 O(tail) 分配 + O(tail) 拷贝（大会话 = 几万条 × 每次收缩）。
        //
        // 现在：只**新增**跨度 `[新prefixLength, oldPrefix)` 的那一小段（长度 = 收缩量），
        // 把旧 tail 引用整体 `concat` 在后面 —— 仍是 O(收缩量) 的分配而非 O(tail)，
        // 且**事件对象不复制**（引用级）。
        const span = oldPrefix - record.prefixLength
        const head = new Array(Math.max(0, span))
        for (let index = 0; index < span; index += 1) {
          const seq = record.prefixLength + index
          const real = keep?.get?.(seq)
          if (real === undefined || real === null || real.seq !== seq) { usable = false; break }
          head[index] = real
        }
        if (usable) {
          // R5-07：只拼「收缩跨度」；overlay 用 rebase 平移 overrides，O(span)，不复制旧 tail。
          if (isTailOverlay(oldTail)) {
            alignedTail = oldTail.rebase(head)
          } else {
            alignedTail = oldTail.length === 0 ? head : head.concat(oldTail)
          }
        }
      } else {
        usable = false
      }
      /** 失败回退：边界 / keepEventsSize / 断言三件一起做，绝不留半状态。 */
      const rollbackBoundary = (code, error) => {
        record.prefixLength = oldPrefix
        // 收缩过程中 rangeRead 可能已往 keepEvents 塞入真身；回滚后按真实条数记账，
        // 否则下一轮 keepSizeNow>keepEventsSize 会误判“前缀改写”并全量 stale。
        record.keepEventsSize = record.keepEvents?.size ?? oldKeepSize
        diag( //#FSP:65B5C
          `${code} id=${shortId(record?.sessionId)} old=${oldPrefix} want=${minSeq}`
          + (error === undefined ? '' : ` err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 120)}`)
          + ' at=lib/windowed-log.js:refreshBoundary（已回退边界与 keepEventsSize）',
        )
        const restored = typeof store.assertBoundaryConsistent === 'function'
            ? store.assertBoundaryConsistent(record.prefixLength, container?.size?.() ?? total)
          : (typeof container?.prefixEnd === 'number' ? container.prefixEnd === record.prefixLength : true)
        if (restored === false) {
          stats.boundaryDesyncs += 1
          diag( //#FSP:65E0E
            `SFP-BOUNDARY-DESYNC store=${String(store.boundary)} record=${record.prefixLength}`
            + ` id=${shortId(record?.sessionId)} at=lib/windowed-log.js:refreshBoundary（回退后仍不一致）`,
          )
        }
      }
      if (!usable) {
        stats.boundaryShrinkUnavailable = (stats.boundaryShrinkUnavailable ?? 0) + 1
        rollbackBoundary('SFP-BOUNDARY-SYNC-INCOMPLETE')
      } else {
        let syncError
        let rebased = false
        try {
          if (typeof container?.rebasePrefix === 'function') {
            // 容器成为唯一 owner（rebasePrefix 先校验后原子赋值）；同一引用，禁止复制
            container.rebasePrefix(record.prefixLength, alignedTail)
            if (typeof store?.syncBoundary === 'function') store.syncBoundary(record.prefixLength)
            rebased = true
          } else if (container === undefined || container === null) {
            // 纯 packed：store 是唯一 owner（没有容器，不存在双 owner）
            store.syncBoundary(record.prefixLength, alignedTail)
          } else {
            // ## B-R10-5（fail-closed）：容器存在但**没有** `rebasePrefix` → 缩边界会留下
            // **双 owner**（`record.tailEvents` 与容器闭包 tail 是两个数组，store/读面各自
            // 看到一半旧值）。宁可不缩边界，也不许留在半状态。
            throw new Error('SFP-COMPACT-REBASE-UNAVAILABLE') //#FSP:663AA
          }
        } catch (error) {
          syncError = error
        }
        if (syncError === undefined) {
          // R5-01/03：只回写覆盖视图（绝不写真数组）。
          record.tailEvents = alignedTail
          // ## A#1：边界**成功收缩** → `[新boundary, 旧boundary)` 从「前缀壳」改判真身
          //
          // 这段事件的内容/形态可能刚被上文的 `rangeRead` 回填成真身（也可能改写），
          // 所以"盘上已确认空载荷"的旧结论一律作废：下次快照按新内容重新判定。
          // 只在这一支（收缩已提交）清；rebase 失败回退时前缀没变，记忆仍然有效。
          if (typeof record.prefixLength === 'number' && typeof oldPrefix === 'number'
            && oldPrefix > record.prefixLength) {
            forgetConfirmedSeqs(record)
          }
          // ## 第 7 次真机：收缩后 `[新boundary, 旧boundary)` 变成 **surface 区**，
          // 里面若还留着收缩前的壳（历史 prefix 壳化产物），必须**恢复成真身**：
          // 先查 `keepEvents`（可能已有真身），没有再 `rangeRead` 回填并常驻。
          // 否则读面会判假 → 逐条 `surface-forced-real` 读盘（真机 57 次）。
          if (typeof record.prefixLength === 'number' && typeof oldPrefix === 'number' && oldPrefix > record.prefixLength) {
            const newlySurface = []
            for (let seq = record.prefixLength; seq < oldPrefix; seq += 1) {
              const inKeep = keep?.get?.(seq)
              if (inKeep === undefined || !isGenuineEvent(inKeep)) newlySurface.push(seq)
            }
            if (newlySurface.length > 0) {
              let restored = 0
              if (rangeRead !== undefined && typeof record.sessionId === 'string') {
                const runs = boundedRuns(newlySurface, 4096, SNAPSHOT_MERGE_GAP)
                for (const [lo, hi] of runs) {
                  try {
                    const part = rangeRead({ id: record.sessionId }, lo, hi + 1, { src: 'surface-restore' })
                    if (!Array.isArray(part)) continue
                    for (const event of part) {
                      const seq = event?.seq
                      if (typeof seq !== 'number' || seq < lo || seq > hi) continue
                      if (!isGenuineEvent(event)) continue
                      if (keep !== undefined && typeof keep.set === 'function') keep.set(seq, event)
                      const slot = seq - record.prefixLength
                      if (slot >= 0 && slot < record.tailEvents.length) record.tailEvents[slot] = event
                      restored += 1
                    }
                  } catch { /* 单段失败：保持现状（读面按真身兜底） */ }
                }
              }
              // 内存里已有的真身（keep 命中）也要写回 tail 槽位
              for (const seq of newlySurface) {
                const inKeep = keep?.get?.(seq)
                if (inKeep !== undefined && isGenuineEvent(inKeep)) {
                  const slot = seq - record.prefixLength
                  if (slot >= 0 && slot < record.tailEvents.length) {
                    record.tailEvents[slot] = inKeep
                    restored += 1
                  }
                }
              }
              // `fix-aux` 的 pin API（未落地时是 no-op）：恢复成真身的 seq 常驻，别被再淘汰
              // ## P1-5（.107 A#3）：新升格为 surface 的 seq 必须**pin** 在容器里
              //
              // `pinSeqs` 幂等、会重算 `keepEventsLimit` 并解除 `evictedEver` 封印；
              // 不调它 → 非 `mustKeepRealType` 名单的新 surface 仍会被淘汰 → `surface-forced-real` 复现。
              try {
                const pinned = typeof container?.pinSeqs === 'function' && newlySurface.length > 0
                  ? container.pinSeqs(newlySurface)
                  : 0
                const pinnedCount = typeof pinned === 'number' ? pinned : (pinned === true ? newlySurface.length : 0)
                if (pinnedCount > 0) stats.surfacePinnedByBoundary = (stats.surfacePinnedByBoundary ?? 0) + pinnedCount
              } catch { /* 容器侧无此接口：pin 不可用，不影响边界正确性 */ }
              if (restored > 0) stats.surfaceShellsRestored += restored
            }
          }
          diag( //#FSP:67545
            `SFP-BOUNDARY-SYNCED id=${shortId(record?.sessionId)} old=${oldPrefix}`
            + ` next=${record.prefixLength} tail=${alignedTail.length} rebased=${rebased}`
            + ' at=lib/windowed-log.js:refreshBoundary',
          )
          const consistent = typeof store.assertBoundaryConsistent === 'function'
            ? store.assertBoundaryConsistent(record.prefixLength, container?.size?.() ?? total)
            : (typeof container?.prefixEnd === 'number' ? container.prefixEnd === record.prefixLength : true)
          // 对账：容器侧 prefixEnd 必须与 record.prefixLength 一致
          try { container?.noteBoundaryMismatch?.(record.prefixLength) } catch { /* 容器侧已打码 */ }
          if (consistent === false) {
            stats.boundaryDesyncs += 1
            diag( //#FSP:67880
              `SFP-BOUNDARY-DESYNC store=${String(store.boundary)} record=${record.prefixLength}`
              + ` id=${shortId(record?.sessionId)} at=lib/windowed-log.js:refreshBoundary`,
            )
          }
        } else if (/REBASE/iu.test(String(syncError?.code ?? syncError?.name ?? ''))
          || /SFP-COMPACT-REBASE-(?:INVALID|UNAVAILABLE)/iu.test(String(syncError?.message ?? syncError ?? ''))
          // 容器 onMutate 里的小写 `rebase-tail` 也必须归到 rebase 类（大小写不敏感），
          // 否则会误走 boundaryGrowSkipped / BOUNDARY-GROW-REJECTED。
          || /kind=rebase-tail/iu.test(String(syncError?.message ?? syncError ?? ''))) {
          // rebase 拒绝：不缩边界、复原、断言（容器与 store 都没被改到半状态）
          rollbackBoundary('SFP-COMPACT-REBASE-INVALID', syncError)
        } else {
          // 放大 / 非法入参被 store 拒绝（`ShellBoundaryGrowError`）→ 打码回退，绝不外抛
          stats.boundaryGrowSkipped += 1
          rollbackBoundary('SFP-BOUNDARY-GROW-REJECTED', syncError)
        }
      }
    }

    // 边界变化 → 旧快照不可信
    invalidatePackedSnapshot(record, 'boundary', { clearCache: true })
  }

  /**
   * **W7**：装/换 `session.log` 时**同步**宿主的私有字段 `surfaceManager.log`（唯一入口）。
   *
   * 宿主的 `_processDelta` 直接读 `surfaceManager.log`；本插件把 `session.log` 换成容器/
   * eager Proxy 后必须一起换，否则"两份日志分叉"。早先三处手写、**无身份比对**：
   * 热重载或迟到的 `decompact` 会把已经切走的值**覆盖回旧数组**。
   *
   * @param {object} session - Session 实例。
   * @param {object} nextLog - 要装上去的 log 值。
   * @param {string} site - 调用点（日志用）。
   * @param {{ expect?: object }} [options] - 给了 `expect` 时，只有当前 `sm.log === expect` 才写。
   * @returns {boolean} 是否写入。
   */
  function installSurfaceLog(session, nextLog, site, options) {
    const sm = session?.surfaceManager
    if (sm === null || sm === undefined || typeof sm !== 'object') return false
    if (options !== undefined && options !== null && 'expect' in options && sm.log !== options.expect) {
      stats.surfaceLogForeignSkip = (stats.surfaceLogForeignSkip ?? 0) + 1
      diag( //#FSP:681D3
        `SFP-SURFACE-LOG-FOREIGN-SKIP id=${shortId(session?.id)} site=${site} at=lib/windowed-log.js:installSurfaceLog`
        + '（sm.log 已被别的实例/通道接管 → 不回写，避免把宿主导回旧数组）',
      )
      return false
    }
    try {
      sm.log = nextLog
      return true
    } catch (error) {
      diag( //#FSP:68337
        `SFP-SURFACE-LOG-WRITE-FAIL id=${shortId(session?.id)} site=${site} cause=${String(error?.message ?? error).slice(0, 120)}`,
      )
      return false
    }
  }

  /**
   * **W2 + W3**：窗口化会话的**只读**边界重算（2026-12-13）。
   *
   * ## 为什么需要（两条问题合并成同一个入口）
   *
   * - **W3**：`st.boundary` 在安装时写一次（`Object.defineProperty(..., writable:false)`），
   *   而宿主压缩/替换会让 `min(surface.nodes)` **上升**；`refreshBoundary` 只服务 packed
   *   record，window 路径从来没有重算入口 → 新区间 `[旧boundary, 新boundary)` 里的壳
   *   被当成读面（要么 fail-closed 抛错，要么把壳交出去）。
   * - **W2**：`suffixReal=false` 时 `start=tailStart`（`:4565`），读面可能不覆盖 boundary；
   *   唯一的防线 `:4898 if (start > boundary)` 只在 open 时跑**一次**，追加/flush 后不复核。
   *
   * ## 本函数的边界（**只读**）
   *
   * 不重新清槽、不 rewindow、不改 `snapshotEvents` 的断言范围语义 —— 只**更新判定基准**：
   *   1. 重算 `min(surface.nodes)`；**下降** → 更新 `st.boundary`（读面变大，宁可多要真身）；
   *   2. 若 `suffixReal === false` 且新边界 > `st.start`（尾部窗没覆盖读面）→ 打一次性码
   *      + 计数，并把 `st.boundary` **钳到 `st.start`**（读面按"尾部窗起点"算，绝不把
   *      `[start, boundary)` 里可能已壳化的行当读面）。
   *
   * @param {object} session - Session 实例。
   * @param {object} st - 窗口状态（`STATE`）。
   * @returns {boolean} 边界是否发生变化。
   */
  function refreshWindowState(session, st) {
    if (st === null || st === undefined || typeof st !== 'object') return false
    let nodes
    try {
      nodes = session?.surfaceManager?.nodes
    } catch {
      return false
    }
    if (!Array.isArray(nodes) || nodes.length === 0) return false
    let minSeq = Infinity
    for (const node of nodes) {
      const seq = typeof node === 'number' ? node : node?.seq
      if (typeof seq === 'number' && seq < minSeq) minSeq = seq
    }
    if (!Number.isFinite(minSeq)) return false
    let changed = false
    // 1) 边界**下降**（节点被 replace 到更早位置）→ 读面变大：更新基准（保守方向）。
    if (minSeq < st.boundary) {
      st.boundary = minSeq
      changed = true
      stats.windowBoundaryShrunk = (stats.windowBoundaryShrunk ?? 0) + 1
    }
    // 2) 边界**上升**：读面里那一小段可能已壳化（它们原本在前缀区）。
    //    只有 `suffixReal === true`（读面整段真身）或新边界 <= start 时才安全地抬基准；
    //    否则把基准**钳到 start**（读面按尾部窗起点算），并打一次性码。
    if (minSeq > st.boundary) {
      if (st.suffixReal === true || minSeq <= st.start) {
        st.boundary = minSeq
        changed = true
        stats.windowBoundaryGrown = (stats.windowBoundaryGrown ?? 0) + 1
      } else {
        if (st.boundary !== st.start) {
          st.boundary = st.start
          changed = true
        }
        stats.windowBoundaryClamped = (stats.windowBoundaryClamped ?? 0) + 1
        if (!windowBoundaryClampLogged) {
          windowBoundaryClampLogged = true
          diag( //#FSP:69064
            `WINDOW-BOUNDARY-CLAMP id=${shortId(session?.id)} start=${st.start} want=${minSeq}`
            + ' at=lib/windowed-log.js:refreshWindowState'
            + '（追加后 min(surface.nodes) 已越过尾部窗起点且 suffixReal=false → 读面基准钳到 start，绝不把可能已壳化的行当读面）',
          )
        }
      }
    }
    return changed
  }

  /** `WINDOW-BOUNDARY-CLAMP` 只打一次。 */
  let windowBoundaryClampLogged = false

  /**
   * 列被标记 stale（压缩改写/回填过）→ **按当前真身重建列**，让壳重新可信。
   *
   * eager 失效是正确性红线（stale 期间一律回退读真身），但长期 stale 会让所有前缀壳失效
   * （性能退化）。所以下一次快照时用**当前前缀真身**重建列：`packed-shell.rebuildColumns`
   * 会整体换掉 type/time/kind/turn/step 等列并清 stale，之后壳重新可用且与真身一致。
   *
   * 成本：一次 `[0, prefixLength)` 区间读（只在 stale 后第一次快照发生）。
   *
   * @param {object} record - packed 列存记录。
   * @param {object} session - Session 实例。
   * @returns {void}
   */
  function ensureColumnsFresh(record, session) {
    const store = record?.store
    if (store === undefined || store.columnsStale !== true) return
    if (typeof store.rebuildColumns !== 'function' || rangeRead === undefined) return
    const prefix = typeof record.prefixLength === 'number' ? record.prefixLength : 0
    if (!(prefix > 0)) return
    /** 跳过重建（保持 stale = 回退真身），只汇总一次打码。 */
    const skip = (why) => {
      stats.columnsRebuildFailed += 1
      if (columnsRebuildSkipLogged) return
      columnsRebuildSkipLogged = true
      diag( //#FSP:69759
        `SFP-COLUMNS-REBUILD-SKIP id=${shortId(record?.sessionId)} reason=${why} prefix=${prefix}`
        + ' at=lib/windowed-log.js:ensureColumnsFresh（保持 stale，回退读真身）',
      )
    }
    // ## R5-08（2026-12-14）：**单遍就地构建**（只分配一份 prefix 长度引用数组）。
    //
    // 旧实现每 4096 块 `events = (events ?? []).concat(part)`（反复整段重拷，O(prefix²/4096)），
    // 过滤时再建第二份全量 `genuine`。现在：一次 `new Array(prefix)`，区间读到的块逐条
    // 校验后**直接写入最终数组**；校验失败走 skip（保持 stale、回退读真身）。
    // 内存上界：prefix × 8B 引用（单份，无第二份）；计数 `columnRebuildArrays`。
    const events = new Array(prefix)
    let cursor = 0
    try {
      for (let lo = 0; lo < prefix; lo += 4096) {
        const part = rangeRead({ id: session.id }, lo, Math.min(prefix, lo + 4096), { src: 'columns-rebuild' })
        if (!Array.isArray(part)) { skip('read-empty'); return }
        for (const event of part) {
          if (event === null || typeof event !== 'object') { skip('non-object'); return }
          if (isSkeletonEvent(event)) { skip('skeleton'); return }
          const seq = event.seq
          if (typeof seq !== 'number') { skip('seq-missing'); return }
          if (cursor >= prefix) { skip('long-input'); return }
          if (cursor > 0 && seq !== events[cursor - 1].seq + 1) { skip('not-contiguous'); return }
          events[cursor] = event
          cursor += 1
        }
      }
    } catch {
      skip('range-read-failed')
      return
    }
    if (cursor !== prefix || events[0]?.seq !== 0) { skip('short-input'); return }
    try {
      store.rebuildColumns(events)
      stats.columnRebuildArrays = (stats.columnRebuildArrays ?? 0) + 1
      stats.columnsRebuilds += 1
      snapshotCache.clear()
    } catch {
      skip('rebuild-threw')
    }
  }

  // ==================== 诊断：session 实例编号 + 非插件调用帧 ====================

  /**
   * `WeakMap<session, number>`：给 Session **实例**编号（1,2,3…）。
   *
   * 用途：判定「`hydrate` 装 cell 的那个实例」与「后来触发整段折叠的那个实例」是不是同一个。
   * WeakMap 不持有引用，不构成常驻缓存。
   */
  const sessionTags = new WeakMap()
  let nextSessionTag = 0

  /**
   * 取（必要时分配）一个 Session 实例的诊断编号。
   *
   * @param {object} session - Session 实例。
   * @returns {number} 实例编号；非对象返回 -1。
   */
  function sessionTagOf(session) {
    if (session === null || typeof session !== 'object') return -1
    let tag = sessionTags.get(session)
    if (tag === undefined) {
      nextSessionTag += 1
      tag = nextSessionTag
      sessionTags.set(session, tag)
    }
    return tag
  }

  /**
   * 栈里**第一个非本插件**的调用帧（`fn@…/file.js:line`）。
   *
   * 只在 `SNAPSHOT-MERGED` 这种"整段合并读"上取样：回答「这次折叠是谁触发的」
   * （宿主 `cellFor` / `drive` / 其它消费者）。失败一律返回 `'(unknown)'`，绝不影响主流程。
   *
   * @returns {string} 形如 `buildCell@session-projection/lib/index.js:517`。
   */
  function firstForeignFrame() {
    try {
      const stack = String(new Error().stack ?? '')
      for (const raw of stack.split('\n')) {
        const line = raw.trim()
        if (line === '' || line.startsWith('Error')) continue
        if (line.includes('windowed-log.js')) continue
        if (line.includes('node:internal')) continue
        const match = /at\s+(?:(.*?)\s+\()?(.+?):(\d+):(\d+)\)?$/u.exec(line)
        if (match === null) continue
        const name = match[1] === undefined || match[1] === '' ? '(anon)' : match[1]
        const file = match[2].replace(/\\/gu, '/').split('/').slice(-2).join('/')
        return `${name}@${file}:${match[3]}`
      }
    } catch {
      // 诊断失败不影响任何路径。
    }
    return '(unknown)'
  }

  /**
   * I：**超预算、改为按需物化的 seq**：`sessionId → Set<seq>`。
   *
   * 一次快照的解码量超过 {@link SNAPSHOT_DECODE_BUDGET} 时，剩余 seq 不再批量解压，
   * 而是交**惰性事件**（读哪条解哪条）。这里留着这份"待物化清单"：
   *   - {@link lazyRealEvent} 物化成功后删掉对应 seq（用过即清）；
   *   - `stop()` 整表清空（不跨实例驻留）。
   *
   * 规模上限 = 单会话前缀长度（数字 Set，约 40 B/条），远小于"把真身全读进来"的 4.6 KB/条。
   */
  const snapshotDecodePending = new Map()

  /** I：`SFP-SNAPSHOT-DECODE-BUDGET` 只打一次（计数每次都 +1）。 */
  let snapshotDecodeBudgetLogged = false

  /**
   * I：取（必要时建）某会话的「待按需物化 seq」集合。
   *
   * @param {string} id - 会话 id。
   * @returns {Set<number>} 可写集合。
   */
  function snapshotDecodePendingOf(id) {
    let pending = snapshotDecodePending.get(id)
    if (pending === undefined) {
      pending = new Set()
      snapshotDecodePending.set(id, pending)
    }
    return pending
  }


  /** 假设 A：`SFP-SEQ-OUT-OF-RANGE` 只打一次。 */
  let seqOutOfRangeLogged = false

  /** ② 归因：`SFP-SURFACE-FORCED-REAL-ATTR` 的样本（最多 8 条）。 */
  const forcedRealAttrSamples = []
  /** 第 7 次真机：surface 区拒绝壳化的一次性码。 */
  let surfaceShellRefusedLogged = false

  function compactSnapshot(session, record, fromSeq, toSeqExclusive, prefixOverride, options) {
    // ## surface 前后分离（2026-12-14）：请求整段在 `boundary` 之后（只读 surface）时
    // **不碰前缀列**：不调 ensureColumnsFresh（它可能重建整段前缀列），也不进入前缀物化。
    const requestFromEarly = typeof fromSeq === 'number' ? fromSeq : 0
    const boundaryEarly = typeof record?.prefixLength === 'number' && record.prefixLength > 0
      ? record.prefixLength
      : 0
    const surfaceOnlyRead = boundaryEarly > 0 && requestFromEarly >= boundaryEarly
    if (surfaceOnlyRead) stats.surfaceOnlyReads += 1
    // ## 消费者只剩两类：compact 视图一律按 tail 服务（checkpoint 已在入口短路）。
    const need = 'tail'
    // ## 若列在本次调用前刚被置 stale（例如 boundary 重算/改写检测），先按真身重建，
    // 否则整份前缀都会退化成真身（正确但慢）。非 stale 时是 O(1) 早退。
    if (!surfaceOnlyRead && requestFromEarly < boundaryEarly) ensureColumnsFresh(record, session)
    const startedAt = Date.now()
    const log = session.log
    const total = log.length
    // ## 假设 A（.107 off-by-one）：宿主会请求 `[from, total + 1)`
    //
    // 真机失败 detail 固定为 `SFP-SURFACE-DATA-UNAVAILABLE seq=100977 … total=100977`
    // —— `seq === total`（最大合法 seq 是 total-1）。来源是「watermark = 新事件的 seq
    // = total」这类请求：`snapshotEvents(0, event.seq + 1)` 的 `to` 比 `length` 多 1，
    // 循环因此走到 `seq === total`（`log[total] === undefined`）→ 尾部闸门判假 → 抛。
    //
    // 修法：**夹紧上界**（`to = min(to, total)`，与宿主原生 `slice(from,to)` 语义一致：
    // 越界部分本来就返回短数组），并打一次性码留痕；**不抛**（写路径不能因它失败）。
    const requestFrom = typeof fromSeq === 'number' ? fromSeq : 0
    const requestTo = typeof toSeqExclusive === 'number' ? toSeqExclusive : total
    const from = Math.max(0, Math.min(requestFrom, total))
    const to = Math.max(from, Math.min(requestTo, total))
    if (requestTo > total || requestFrom > total) {
      stats.seqOutOfRange = (stats.seqOutOfRange ?? 0) + 1
      if (seqOutOfRangeLogged === false) {
        seqOutOfRangeLogged = true
        diag( //#FSP:6B652
          `SFP-SEQ-OUT-OF-RANGE seq=${Math.max(requestFrom, requestTo - 1)} total=${total}`
          + ` from=${requestFrom} to=${requestTo} caller=${calledFromWritePath() ? 'write' : 'read'}`
          + ' at=lib/windowed-log.js:compactSnapshot（上界已夹紧到 total，返回 undefined，不抛）',
        )
      }
    }
    const length = Math.max(0, to - from)
    // ## 红线 1（2026-12-14，第二轮）：不再分配 length 长度的结果数组。
    // 视图只在 get 时取底层值；`overrides` 只登记「值 ≠ log[seq]」的下标。
    const overrides = new Map()
    /** ① EXTEND：复用前段的上界（缓存只存元数据，W3 后恒为 0）。 */
    let reusedUpTo = 0
    const wholeHistory = from === 0 && to === total
    // ## 缓存命中（三条，无 TTL）：同 `sessionId` + `from===0 && to===total` + 缓存 total 与当前 total 相同
    //
    // ## 失效口径：**仅 total 失效**
    // 追加/变更必然改变 `log.length`（容器原地追加也是 `size()+1`），所以 `cached.total !== total`
    // 就足以立即失效；不额外读容器私有变更计数（拿不到稳定信号，避免耦合内部字段）。
    // ## 通用缓存（真机 v28）：任何 `from === 0` 的构建都写入缓存，按**覆盖范围**增量扩展。
    //
    // 之前缓存只在「`to === total` 的整份构建」时写入 → 宿主 `drive` 用
    // `snapshotEvents(0, event.seq)` 折到中间水位，这类调用**既不命中也不写缓存**，
    // 于是一轮 resume 里把 10 万条重拼 5~8 遍（每遍 ~2.5s、每次触发全部 23 个块读）。
    // 现在缓存条目记 `covered`（已构建到的 seq），任意 `[from,to)`：
    //   `to <= covered` → 直接切片（~1ms）；
    //   `from === 0 && to > covered` → 复用前段、只构建 `[covered,to)` 后写回。
    // ## 命中判定对**任意 `from`** 生效（真机 v29）：宿主 `agent-loop` 会用
    // `snapshotEvents(storedCount)`（`from != 0`）取后缀，之前这类调用走不到缓存、
    // 每次把整段前缀重扫一遍（23 个块 ≈ 2.5s）。缓存数组按**绝对 seq** 索引，
    // 所以 `[from,to)` 落在覆盖范围内时直接切片即可。
    // ## W3（2026-12-14）：`snapshotCache` **不再持整份数组**，只存元数据
    //
    // 旧实现 `snapshotCache.set(id, { events: frozen })` 把整份历史数组 pin 住并"命中直返"
    // —— 明确违反「缓存不得 pin 完整数组」。现在缓存条目只有 `{ covered, revision }`：
    //   - `covered` = 上一次完整构建覆盖到的 seq（用于判断区间是否已"构建过"）；
    //   - `revision` = 构建时的 `total`（长度变化即失效，与旧口径一致）。
    // 命中**不返回任何数组**，而是落到下面的正常区段构建（按请求区间现算口径），
    // 也就是"用元数据减少重复判定，但绝不缓存数据本身"。
    // 代价：同区间重复请求会重复构建（计数 `snapshotCacheRebuilds` 可观测）；
    // 收益：常驻内存不再有"整份历史数组"。
    // ③ 统一失效判据：缓存条目只有元数据，但**"命中"本身也必须按身份+revision 判**
    //（同长度替换内容会让"仍在覆盖内"的结论过期）。
    {
      const cachedEntry = snapshotCache.get(record.sessionId)
      if (cachedEntry !== undefined) {
        const reusable = sameSnapshotIdentity(cachedEntry.logIdentity, log, cachedEntry.revision, total, stats)
        if (reusable) stats.snapshotCacheMetaHits += 1
        else {
          snapshotCache.delete(record.sessionId)
          stats.snapshotCacheInvalidatedByIdentity = (stats.snapshotCacheInvalidatedByIdentity ?? 0) + 1
        }
      }
    }
    // ## W3 之后：EXTEND 的"前段复用"**不再从缓存数组拿**（缓存已无数组）
    //
    // 复用改为**按请求区间现算**：`[0,to)` 逐条走正常区段构建（前缀壳合成 / 惰性包装 /
    // 解码预算 / 尾部真身检查）。`reusedUpTo` 保持 0 之外不再有其他取值来源。
    // 代价（如实记录）：`drive` 的中间水位调用会重复构建整段 —— 这是"不许 pin 完整数组"的
    // 必然开销；计数 `snapshotCacheRebuilds` 让它可观测。
    void reusedUpTo
    if (wholeHistory) {
      stats.snapshotCacheMisses += 1
    }
    // ## 前缀快照**一律给壳**：不许为了一次快照把整段前缀从磁盘物化
    //
    // 真机 v20：20 次全量快照 × 每 2.5s，每次内部 24 条 RANGE 整段扫前缀 →
    // 合计 49.9s / 523 条 RANGE。前缀是「零驻留」的，快照只是 UI/统计读取，
    // 按设计**只给壳**（A2/A3 已定：投影少算可接受）。这里对 `seq < prefixLength`
    // 用列存（type/time）纯内存合成壳，**零 readAt / 零 rangeRead**；
    // 尾部（`seq >= prefixLength`）仍是真身数组，照旧取。
    const prefixLength = typeof record?.prefixLength === 'number' && record.prefixLength > 0
      ? record.prefixLength
      : 0
    // `shellEventAt` 合成失败/不可用 → 回退 `log[seq]`（按需读真身）；只汇总、不逐条打。
    let prefixShellsSkipped = 0
    // 只对 **packed** 容器做「前缀给壳」：列存（tryCompact）不是零驻留，compactSnapshot
    // 必须保持逐条真身（对拍探针 [2]/[5] 的硬约束）。判据用 packed sidecar 独有的 isPayload。
    const store = typeof record?.store?.isPayload === 'function' ? record.store : undefined
    /**
     * 列存（`CompactLog`）store：与 packed sidecar **互斥**的两套列布局。
     *
     * - packed：`shellAt` / `isPayload` / `typeIds` / `timeBlocks`（壳合成 + 按需块读）；
     * - 列存：`typeAt` / `timeAt` / `materialize`（`seq` 就是下标，列在内存里）。
     *
     * 判据取"有 `typeAt` 且不是 packed"，两条路径同一时刻只会命中一条。
     */
    const compactColumns = store === undefined && typeof record?.store?.typeAt === 'function'
      ? record.store
      : undefined
    // 组装：稀疏读回来的**真身优先**（`prefixOverride` 只在本调用内有效，可能是 undefined）。
    const previousFetchReason = packedFetchReason
    packedFetchReason = 'snapshot-skip'
    // ## 合并连续（用户 2026-12-10 定案）：先收集「合不出壳」的 seq，最后**按区间一次读**。
    //
    // 旧实现是逐 `log[seq]` 触发容器按需读：3,859 个散落 seq → 每碰一个块就读一块，
    // 真机实测 71 次 4096 块读 / 7.5s，且互相挤 16 块 LRU（`packedFetchEvictions=55`）。
    // 现在收集后 `seqRunsOf` 合并、每段一次 `rangeRead`，实测可把调用数压到个位数。
    const pendingReal = []
    const lazyBatch = createLazyBatch(record, session)
    // ① `[from, reusedUpTo)` 已复用进 `out`：这里只构建扩展段。
    // tail：从 boundary 起构建；`seq < prefixLength` 只在 get 时按该 seq 单点读（`log[seq]`）。
    const loopStart = Math.max(from, reusedUpTo, prefixLength)
    // ## 列存前缀（`seq < prefixLength`）必须给**惰性包装**（用户不变量：零真身常驻）
    //
    // 旧循环从 `prefixLength` 起，前缀分支（`seq < prefixLength && compactColumns`）永远
    // 不可达 → `snapshotEvents()` 前缀直接落到视图 get 的默认 `log[seq]`（容器物化真身），
    // `compactLazyBuilt` 恒 0、对拍 [2]/[5] 直接失败。这里单独补前缀段：
    // 保留集真身优先，其余一律惰性包装（物化在 getter 按需发生）。
    if (compactColumns !== undefined && prefixLength > 0) {
      const prefixStop = Math.min(to, prefixLength)
      for (let seq = Math.max(from, reusedUpTo); seq < prefixStop; seq += 1) {
        const warmReal = prefixOverride === undefined ? undefined : prefixOverride.get(seq)
        if (warmReal !== undefined) {
          overrides.set(seq, warmReal)
          stats.projectionPrefixCacheHits += 1
          continue
        }
        const keptPrefix = record?.keepEvents?.get?.(seq)
        if (keptPrefix !== undefined && isGenuineEvent(keptPrefix, record)) {
          overrides.set(seq, keptPrefix)
          continue
        }
        const lazyPrefix = SNAPSHOT_FORCE_PENDING ? undefined : compactLazyOf(record, seq)
        if (lazyPrefix !== undefined) {
          overrides.set(seq, lazyPrefix)
          stats.compactLazyBuilt += 1
        } else {
          stats.snapshotPrefixFallbackReads += 1
        }
      }
    }
    for (let seq = loopStart; seq < to; seq += 1) {
      const real = prefixOverride === undefined ? undefined : prefixOverride.get(seq)
      if (real !== undefined) {
        overrides.set(seq, real)
        stats.projectionPrefixCacheHits += 1
        continue
      }
      // ## 正确性红线：保留集里的是**改写后/改判后的真身**，优先于一切列壳
      const keptEvent = record?.keepEvents?.get?.(seq)
      // 第 8 次真机：keep 里可能是**收缩前的壳**（弱证据有损副本）→ 只有真身才直接返回。
      // 所有 keep（含 seq < prefixLength）都必须过 isGenuineEvent；不能因在列存前缀就跳过校验，
      // 否则有损壳会被当真身直接交给消费方。
      if (keptEvent !== undefined && isGenuineEvent(keptEvent, record)) {
        overrides.set(seq, keptEvent)
        continue
      }
      if (seq < prefixLength && store !== undefined) {
        // 测试缝（默认关）：强制走 `pendingReal`，用于验证「合并读总量封顶」路径
        const shell = SNAPSHOT_FORCE_PENDING ? undefined : columnShellOf(record, seq)
        if (shell !== undefined) {
          overrides.set(seq, shell)
          stats.snapshotPrefixShells += 1
          continue
        }
        // 不可合成（factory 未落地 / 抛错 / data 为空）→ 记一次跳过
        prefixShellsSkipped += 1
        // ## 方案 A：B 类（不可壳化）前缀 seq 不再立刻回盘，先给**惰性事件**。
        // `eventsNewestFirst` 这类消费方只读 `type`（以及命中那条的 `data`），
        // 所以只要没人碰 `.data`，这里就零读盘。物化失败会在 getter 里走响亮回退。
        const lazy = SNAPSHOT_FORCE_PENDING ? undefined : makeLazyEvent(record, session, seq, lazyBatch)
        if (lazy !== undefined) {
          overrides.set(seq, lazy)
          stats.lazyEventsBuilt += 1
          continue
        }
        pendingReal.push(seq)
        continue
      }
      // ## 列存（`CompactLog`）前缀：**惰性包装**，绝不在这里物化真身
      //
      // 旧实现是 `out[seq] = log[seq]`：一次整段 `snapshotEvents()` 就把 2~4 万条前缀
      // 逐条物化，并**随快照缓存常驻**（`snapshotCache` 持有整份数组）—— 列存的内存收益
      // 当场归零，而且这与"常驻形态只能是列存列 + arena 字节"的不变量直接冲突。
      //
      // 现在只放**惰性包装**（`type`/`seq`/`time` + 列里 O(1) 取到的 `surfaceOp`/`ignorable`）：
      // 常驻零真身对象；宿主一旦访问 `.data`（导出 / 网关 / `structuredClone`）就按需
      // 物化**真身**（列存 → 磁盘兜底），用完即弃、不进 `keepEvents`/快照缓存。
      // 物化失败在 getter 里抛 `SFP-LAZY-EVENT-MATERIALIZE-FAIL`（绝不静默省略 data 键）。
      if (seq < prefixLength && compactColumns !== undefined) {
        const lazyColumnar = SNAPSHOT_FORCE_PENDING ? undefined : compactLazyOf(record, seq)
        if (lazyColumnar !== undefined) {
          overrides.set(seq, lazyColumnar)
          stats.compactLazyBuilt += 1
          continue
        }
        // 列里取不到 `type`/`time`（列存已释放/形状异常）→ 回退 `log[seq]`（真身），
        // 与旧行为一致；`compactLazySkipped` 已在适配层计数。
      }
      // ## A-P0 ②：`seq >= boundary`（读面）**必须真身** —— 壳/惰性/undefined 一律不许给
      //
      // 尾部（`>= record.prefixLength`）在容器里就是真身区；这里再校一次是因为
      // 内存压力壳化、或别的模块把壳塞进槽位时，直接返回等于把壳交给调用方。
      // 判据用现成的 `isGenuineEvent()`；不真就按需读一次盘，仍拿不到 → 按红线抛
      // `SFP-SURFACE-DATA-UNAVAILABLE`（**不许**返回壳，也不许静默省略）。
      const tailEvent = log[seq]
      // ## 第 5 次复验的**真因假设**：未落盘的追加事件不是壳
      //
      // `prompt2` 追加的 2 条只在**内存**（还没 `persistBatch` 落盘）。它们可能带
      // 骨架标记/缺字段，`isGenuineEvent` 判假 → 旧逻辑去磁盘单条读 → **盘上没有**
      // → 抛 `SFP-SURFACE-DATA-UNAVAILABLE seq=100977`（真机 OK2=False），
      // 而 `surface-forced-real ×59` 正是这条路径。
      //
      // 修法：判据用**是否已落盘**（`persistedCounts` 水位），不用 `isGenuineEvent`：
      // `seq >= persisted` 且内存有事件 → **直接用**，禁止任何读盘；
      // 未落盘且内存也没有 → 才是真缺失，抛（带 `unpersisted=true` 便于区分）。
      const persistedMark = typeof persistedCounts?.get === 'function'
        ? persistedCounts.get(record?.sessionId)
        : undefined
      const persistedWatermark = typeof persistedMark === 'number' && persistedMark >= 0 ? persistedMark : total
      if (seq >= prefixLength && seq >= persistedWatermark) {
        if (tailEvent !== undefined && tailEvent !== null) {
          stats.unpersistedTailDirectUses = (stats.unpersistedTailDirectUses ?? 0) + 1
          // 不登记：值就是 log[seq]，get 时默认读取。
          continue
        }
        stats.unpersistedTailMissing = (stats.unpersistedTailMissing ?? 0) + 1
        const missingUnpersisted = `SFP-SURFACE-DATA-UNAVAILABLE seq=${seq}`
          + ` id=${shortId(record?.sessionId)} boundary=${prefixLength} unpersisted=true`
          + ' at=lib/windowed-log.js:compactSnapshot（未落盘且内存也没有 → 真缺失）'
        diag(missingUnpersisted) //#FSP:6EE1A
        throw new Error(missingUnpersisted) //#FSP:6EE48
      }
      // ## A#1：带上 `record` → 命中 `confirmedSeqs`（盘上已确认同为空载荷）时直接判真，
      // **跳过下面的 forced 读盘**。这是本函数里唯一需要"per-record 记忆"的判据点。
      if (seq >= prefixLength && !isGenuineEvent(tailEvent, record)) {
        stats.surfaceDataUnavailable += 1
        // ## ② 归因（真机 `surface-forced-real ×57`）：本文件**只有这里**打该 RANGE 标签
        //
        // 走到这里 = 已落盘区（`seq < persisted`）的内存事件被判非真身。两种可能必须分开：
        //   - 内存里没有事件（`undefined`）→ 读盘是唯一的合法来源；
        //   - 内存里有事件但判假 → **该修的是内存侧**（壳化/最小化/形状可疑），不是多读盘。
        if (tailEvent === undefined || tailEvent === null) {
          stats.surfaceForcedRealMemoryUndefined = (stats.surfaceForcedRealMemoryUndefined ?? 0) + 1
        } else {
          stats.surfaceForcedRealMemoryShell = (stats.surfaceForcedRealMemoryShell ?? 0) + 1
          if (forcedRealAttrSamples.length < 8) {
            const evidence = shellEvidenceOf(tailEvent)
            const strong = evidence.filter(isStrongShellEvidence)
            const reason = [isSkeletonEvent(tailEvent) ? 'skeleton' : '', isMinimizedShellPayloadEvent(tailEvent) ? 'minimized' : '', strong.length > 0 ? strong.join('+') : (evidence.length > 0 ? 'weak-only' : 'unknown')].filter(Boolean).join('/')
            forcedRealAttrSamples.push(`${seq}:${String(tailEvent.type)}:${reason}`)
            if (forcedRealAttrSamples.length === 8) {
              diag( //#FSP:6F4F0
                `SFP-SURFACE-FORCED-REAL-ATTR samples=[${forcedRealAttrSamples.join(',')}]`
                + ` shell=${stats.surfaceForcedRealMemoryShell} undefined=${stats.surfaceForcedRealMemoryUndefined}`
                + ' at=lib/windowed-log.js:compactSnapshot（已落盘区内存判代表的样本）',
              )
            }
          }
        }
        let forced
        if (rangeRead !== undefined && typeof record?.sessionId === 'string') {
          try {
            const one = rangeRead({ id: record.sessionId }, seq, seq + 1, { src: 'surface-forced-real' })
            const fromDisk = Array.isArray(one) ? one[0] : undefined
            if (fromDisk !== undefined && fromDisk !== null && isGenuineEvent(fromDisk)) {
              forced = fromDisk
              stats.surfaceDataForcedReal = (stats.surfaceDataForcedReal ?? 0) + 1
            } else if (isEmptyPayloadShape(tailEvent) && isEmptyPayloadShape(fromDisk)) {
              // ## A#1：盘上读回的也是「弱证据/空载荷」→ 这就是**合法空正文**
              //
              // 与内存**同形态**（不是"盘上有正文被我们丢了"），即盘上本来就没有可拉回的
              // 真身。记进 `confirmedSeqs` 后，同一 seq 的下一次快照直接判真、**不再读盘**
              // （真机 `surface-forced-real=57` 此前是**每轮**出现、不是一次性）。
              //
              // 只在这个 else-if 里记：`isGenuineEvent(fromDisk)` 为真（盘上有真身）时
              // 走上面那条，绝不能把"盘上有正文"的 seq 记成"合法空"（那是丢数据）。
              rememberConfirmedEmpty(record, seq)
            }
          } catch {
            // 读盘失败 → 落到下面抛错（fail-closed）
          }
        }
        if (forced === undefined) {
          // ## P0（真机 session-<redacted> seq=8541）：**无载荷事件**取不到时不许整单失败
          //
          // 真机证据：`command/run` 的 `data.args === ""`（空参数）→ `hasRealPayload` 为 false →
          // `isGenuineEvent` 判它「不是真身」→ 去盘上强制读回，读回的也是同一条（无载荷）→
          // `isEmptyPayloadShape(tailEvent) && isEmptyPayloadShape(fromDisk)` 不成立
          // （`isEmptyPayloadShape` 只覆盖消息/tool 形状）→ `forced === undefined` → **整单读面抛错**。
          // 于是**任何含 /compact 命令的真实会话，打开/读快照都直接失败**。
          //
          // ## 判据（**事件类型 + 是否有载荷**，不看调用方）
          //
          //   `hasRealPayload(tailEvent) === false` 且内存里有这条事件 → 它**本来就没有正文**
          //   （`command/run.args=""` / `step/start` / `turn/start` 这类结构事件），
          //   读不到"真身"是**应有的**结果，不是数据缺失 → **按原样放行**（不是"跳过省略"）。
          //
          // 仍然 fail-closed 的情形（**不放宽**）：
          //   - 该条**有载荷**（`hasRealPayload === true`）却读不回 → 抛 `SFP-SURFACE-DATA-UNAVAILABLE`；
          //   - 内存里**根本没有**这条事件（`tailEvent` undefined）→ 上面已由 `unpersisted` 分支抛；
          //   - 显式请求完整读面（导出/全量快照）时，即便无载荷也只**计数**不改变结论（见下）。
          // ## N-1（2026-14）：读面改**三态**（不再用布尔 `hasRealPayload === false`）
          //
          //   `known-empty` → 放行（本来就没正文）；`known-real` → fail-closed（消费者要真身）；
          //   `unknown` → **不放行**（scalar 可交壳，但**不得冒充真身**），并记 `notePayloadUnjudged('read')`。
          const readSurfaceState = tailEvent !== undefined && tailEvent !== null
            ? payloadSurfaceOf(tailEvent)
            : undefined
          if (readSurfaceState === PAYLOAD_SURFACE_KNOWN_EMPTY) {
            stats.surfaceNoPayloadDirectUses = (stats.surfaceNoPayloadDirectUses ?? 0) + 1
            if (surfaceNoPayloadLogged === false) {
              surfaceNoPayloadLogged = true
              diag( //#FSP:70586
                `SFP-SURFACE-DATA-SKIP-NOPAYLOAD seq=${seq} type=${String(tailEvent?.type)}`
                + ` id=${shortId(record?.sessionId)} boundary=${prefixLength} hasPayload=false`
                + ' at=lib/windowed-log.js:compactSnapshot（无载荷事件：读不回属于应有结果 → 放行，不整单失败）',
              )
            }
            // 不登记：值就是 log[seq]，get 时默认读取。
            continue
          }
          if (readSurfaceState === PAYLOAD_SURFACE_UNKNOWN) {
            // 判不了真假：标量消费者**交壳但不冒充真身**（计数区分），完整读面仍 fail-closed。
            notePayloadUnjudged('read', tailEvent)
            stats.payloadUnjudgedRead = (stats.payloadUnjudgedRead ?? 0) + 1
            const readNeed = options?.need === 'scalar' || options?.allowShell === true
            if (readNeed) {
              stats.shellDeliveredScalar += 1
              if (options?.allowShell === true) stats.allowShellDelivered += 1
              // 不登记：值就是 log[seq]。
              continue
            }
          }
          // ## 显示/投影路径：按**调用方需求**分级，而不是一刀切抛
          //
          // `snapshotEvents()` 是被宿主到处调用的公共读面：`foldSessionTitle`（只要一条
          // `session/title`）、`eventsNewestFirst`（只读 `type`）、`assertModelSelectionAt`
          // （只读 `model/selection`）这些**标量消费者**拿不到一条尾部真身时，
          // 整单抛错会让「会话标题 / 投影 / 页面」全挂 —— 比少一条严重得多。
          // 所以：标量消费者 → **跳过该条**（保留壳、不抛）+ 计数 + 打码；
          //      完整读面（全量快照 / 导出）→ 仍然 fail-closed 抛错。
          const tolerant = options?.tolerateUnavailable === true || calledFromScalarOnlyReader()
          if (tolerant) {
            stats.surfaceDataSkipped += 1
            if (surfaceDataSkipLogged === false) {
              surfaceDataSkipLogged = true
              diag( //#FSP:70DD9
                `SFP-SURFACE-DATA-SKIPPED seq=${seq} id=${shortId(record?.sessionId)}`
                + ` boundary=${prefixLength} caller=scalar-only`
                + ' at=lib/windowed-log.js:compactSnapshot（标量消费者：跳过该条，不整单失败）',
              )
            }
            // 不登记：值就是 log[seq]。
            continue
          }
          const code = `SFP-SURFACE-DATA-UNAVAILABLE seq=${seq}`
            + ` id=${shortId(record?.sessionId)} boundary=${prefixLength}`
            + ' at=lib/windowed-log.js:compactSnapshot'
          diag(code) //#FSP:71035
          throw new Error(code) //#FSP:71057
        }
        overrides.set(seq, forced)
        continue
      }
      // 不登记：值就是 log[seq]。
      if (seq < prefixLength) stats.snapshotPrefixFallbackReads += 1
    }
    // ## 合并读（区间化）：把收集到的 `pendingReal` 合成最少区间，每段一次 `rangeRead`。
    //
    // ## I：**总解码量封顶**（{@link SNAPSHOT_DECODE_BUDGET} = 120,000 条）
    //
    // 单段已 ≤4096，但**聚合从未封顶**：真机 05:36 一次快照串行解压 27,058 条 / 2,230 ms。
    // 现在按 **seq 升序**解码到预算为止；超出部分**不静默丢**：
    //   - 换成**惰性事件**放进 `out`（读哪条解哪条，不再整段解压）；
    //   - 同时记入 `snapshotDecodePending`（`lazyRealEvent` 物化一条删一条）；
    //   - 一次性码 `SFP-SNAPSHOT-DECODE-BUDGET` + `snapshotDecodeBudgetCapped/Deferred` 计数。
    if (pendingReal.length > 0 && rangeRead !== undefined) {
      const id = record.sessionId
      const runs = boundedRuns(pendingReal, 4096, SNAPSHOT_MERGE_GAP)
      const fetched = new Map()
      // 真实**解压**条数（所有区间 `events=` 之和）：合并越大，解压越多 → 这是停顿主体。
      let decoded = 0
      /** 预算已耗尽：后续所有 run 不再读盘（转按需物化）。 */
      let budgetHit = false
      /** 超预算、交给惰性事件的 seq（升序，**不许静默丢**）。 */
      const deferredSeqs = []
      for (const [lo, hi] of runs) {
        const hiExclusive = hi + 1
        if (budgetHit) {
          for (let seq = lo; seq < hiExclusive; seq += 1) deferredSeqs.push(seq)
          continue
        }
        // 按 seq 升序截断：本段只读前 `remaining` 条，其余转按需物化。
        const remaining = SNAPSHOT_DECODE_BUDGET - decoded
        const readEnd = Math.min(hiExclusive, lo + remaining)
        if (!(readEnd > lo)) {
          budgetHit = true
          for (let seq = lo; seq < hiExclusive; seq += 1) deferredSeqs.push(seq)
          continue
        }
        let part
        try {
          part = rangeRead({ id }, lo, readEnd, { src: 'snapshot-merged' })
        } catch (error) {
          diag( //#FSP:71918
            `[W2MRG1]  SFP-SNAPSHOT-MERGED-READ-FAIL id=${shortId(id)} span=[${lo},${readEnd})`
            + ` cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:compactSnapshot`,
          )
          part = undefined
        }
        if (Array.isArray(part)) {
          decoded += part.length
          for (const event of part) {
            if (event === null || typeof event !== 'object') continue
            fetched.set(event.seq, event)
          }
        }
        if (readEnd < hiExclusive) {
          budgetHit = true
          for (let seq = readEnd; seq < hiExclusive; seq += 1) deferredSeqs.push(seq)
        }
      }
      stats.snapshotMergedRuns += runs.length
      stats.snapshotMergedEvents += fetched.size
      stats.snapshotMergedDecodedEvents += decoded
      const deferredSet = new Set(deferredSeqs)
      for (const seq of pendingReal) {
        if (deferredSet.has(seq)) continue
        const real = fetched.get(seq)
        if (real !== undefined) overrides.set(seq, real)
        // real === undefined 时视图 get 默认读 log[seq]。
      }
      if (deferredSet.size > 0) {
        // 超预算的 seq：交**惰性事件**（禁止 `log[seq]` 立刻回盘，那等于没封顶）
        stats.snapshotDecodeBudgetCapped += 1
        stats.snapshotDecodeDeferred += deferredSet.size
        const pending = snapshotDecodePendingOf(id)
        for (const seq of deferredSeqs) {
          pending.add(seq)
          const lazy = makeLazyEvent(record, session, seq, lazyBatch)
          if (lazy !== undefined) overrides.set(seq, lazy)
          // lazy === undefined 时视图 get 默认读 log[seq]。
        }
        if (!snapshotDecodeBudgetLogged) {
          snapshotDecodeBudgetLogged = true
          diag( //#FSP:7201E
            `SFP-SNAPSHOT-DECODE-BUDGET id=${shortId(id)} budget=${SNAPSHOT_DECODE_BUDGET}`
            + ` decoded=${decoded} deferred=${deferredSet.size} runs=${runs.length}`
            + ' at=lib/windowed-log.js:compactSnapshot'
            + '（解码量封顶：超预算的 seq 转惰性事件按需物化，**不是静默截断**）',
          )
        }
      }
      diag( //#FSP:721AD
        `SNAPSHOT-MERGED id=${shortId(id)} seqs=${pendingReal.length} runs=${runs.length} gap=${SNAPSHOT_MERGE_GAP}`
        + ` events=${fetched.size} decoded=${decoded} deferred=${deferredSeqs.length}`
        + ` tag=${sessionTagOf(session)} from=${firstForeignFrame()}`
        + ' at=lib/windowed-log.js:compactSnapshot',
      )
    } else if (pendingReal.length > 0) {
      // 本支没有额外值：全部走视图 get 的默认 log[seq]（不登记任何下标）。
    }
    packedFetchReason = previousFetchReason
    const cost = Date.now() - startedAt
    if (prefixShellsSkipped > 0) {
      stats.snapshotPrefixShellsSkipped += prefixShellsSkipped
      // 汇总一次（不逐条打）：本快照有多少条前缀因不可物化而回退读盘。
      diag(`[W724C7]  SFP-SNAPSHOT-PREFIX-SHELL-SKIP id=${shortId(record.sessionId)} skipped=${prefixShellsSkipped} at=lib/windowed-log.js:compactSnapshot`) //#FSP:724C7
    }
    stats.compactSnapshots += 1
    stats.compactSnapshotEvents += length
    stats.compactSnapshotMs += cost
    {
      const id = shortId(record.sessionId)
      if (length >= 5000 || cost >= 100) {
        diag( //#FSP:72643
          `COMPACT-SNAPSHOT id=${id} [${from},${to}) events=${length} cost=${cost}ms`
          + '（自己材料化、不写 eventsSnapshot）',
        )
      }
    }
    // ## W3：缓存只记 `{ covered, revision }` 元数据，**不持有任何事件**。
    if (from === 0) {
      snapshotCache.clear()
      // ③ 元数据里同时记 **log 数组身份**（不是副本），供下次做 O(1) 身份比对。
      snapshotCache.set(record.sessionId, { covered: to, revision: total, logIdentity: log })
    }
    // ## 消费者核查（2026-12-14）：本插件与宿主对返回值的使用方式为
    // `length` / `[i]` / `Symbol.iterator` / `map` / `findLast` / `slice` / `entries`
    // （fast-load `:376` map、title `findLast`、fork seed `entries()`），**无一处依赖
    // `Array.isArray`**；因此默认返回惰性视图。仅当调用方显式传
    // `options.need === 'array'`（明确要真数组，例如导出）时才材质化，并单独计数。
    const DETACH_CACHE_MAX = 1024
    const detached = new Map()
    const detachAt = (index, event) => {
      if (event === null || typeof event !== 'object') return event
      // 惰性包装**原样返回**：它是 getter 视图，不是真身对象；`{...event}` 会触发
      // ownKeys/get → 把整条前缀在这里物化并丢掉 LAZY_EVENT 标记（对拍 [2]/[5] 失败）。
      if (event[COMPACT_LAZY_EVENT] !== undefined) return event
      const hit = detached.get(index)
      if (hit !== undefined) return hit
      const clone = { ...event }
      if (detached.size >= DETACH_CACHE_MAX) {
        const oldest = detached.keys().next()
        if (oldest.done !== true) detached.delete(oldest.value)
      }
      detached.set(index, clone)
      stats.exitDetached = (stats.exitDetached ?? 0) + 1
      return clone
    }
    if (options?.need === 'array') {
      const materialized = new Array(length)
      for (let index = 0; index < length; index += 1) {
        const seq = from + index
        materialized[index] = detachAt(index, overrides.has(seq) ? overrides.get(seq) : log[seq])
      }
      stats.compactSnapshotArrays += 1
      return materialized
    }
    stats.compactSnapshotViews += 1
    return makeLazyEventsView({
      length,
      label: 'compactSnapshot',
      get: (index) => {
        const seq = from + index
        let event
        if (overrides.has(seq)) event = overrides.get(seq)
        // 前缀任何被真正访问的 seq：走容器/磁盘的**单点**读（`log[seq]`），不整段物化。
        if (event === undefined) event = log[seq]
        return detachAt(index, event)
      },
    })
  }

  /**
   * 把只读会话的 `log` 换成「列存前缀 + 保留集真身 + 真尾数组」的混合容器。
   *
   * ## 为什么必须在 `Session` 构造**之后**做
   *
   * 宿主 `Session` 构造（`dsh-session:1476-1506`）会 `seed.entries()` 逐条遍历并
   * `this.log.push(...)`：任何视图喂进构造函数都会被**完整物化**（`asView()`
   * 之所以能过校验，恰恰因为它实现了 `entries()`），收益归零且更慢。
   * 所以唯一合法接入点是「构造完、拿到宿主实例之后」原地改写 `log` 槽位。
   *
   * ## 为什么还要 re-point `surfaceManager.log`
   *
   * `dsh-session:1477` 构造 `SurfaceManager` 时**捕获了当时那个数组引用**
   * （`types/surface.js:496-497 this.log = log`）。只换 `session.log` 改不了
   * 它手里的引用，于是它后续 `validateNext` / `_processDelta` 读的还是旧数组
   * （一个已经没人引用的、装着**真事件**的数组）—— 内存一点没省，而且
   * 新事件推进入新数组后两份日志会分叉。
   *
   * ## 为什么先校验 `_lastProcessedSeq`
   *
   * `SurfaceManager.validateNext`（`surface.js:508-510`）与 `_assertProjections`
   * 都按 `baseSeq + log.length` 推位置。若它没折叠到末尾，换容器后
   * `_processDelta()` 会把 `[0, total)` **当成未处理区间重放一遍**：那是 O(n)
   * 的 fold，且会对已经应用过的 `replace` 再应用一次（surface 节点序列错乱）。
   * 所以对齐校验不通过就**放弃列存**，绝不带病接上。
   *
   * @param {object} session - 宿主 `Session` 实例。
   * @param {Map<number, string> | undefined} inheritedSources - 继承段来源。
   * @returns {boolean} 是否接管成功。
   */
  function tryCompact(session, inheritedSources) {
    if (!compactEnabled) return false
    // canary：列存入口同样受灰度闸门约束（早于模块装载与 record 建表，被拒即返回 false）。
    if (!canaryAllows(session)) return false
    if (!compactModules.ready) {
      // 装载还没完成（理论上只会出现在「安装后第一个会话立刻 prepare」）：
      // 这个会话跳过列存，绝不用残缺的模块硬接。
      loadCompactModules()
      diag('COMPACT-SKIP reason=modules-not-ready') //#FSP:739A4
      return false
    }
    if (session === null || typeof session !== 'object') return false
    const id = session.id
    if (typeof id !== 'string' || id === '') return false
    if (compactRecords.has(session) || session[STATE] !== undefined) return false
    const log = session.log
    // 必须是「稠密事件容器」而不是 `Array.isArray`：容器接上之后，
    // 重复 prepare / 回盘路径都可能把容器再送进来。
    if (!isDenseEventContainer(log)) return false
    if (isCompactLogContainer(log)) return false
    const total = log.length
    if (!(total >= MIN_EVENTS) || total < compactMinEvents) return false
    // 只对**只读会话**生效：已挂进 store 的活会话不碰（它们随时会 append）。
    let live
    try {
      live = sessions.get(id)
    } catch {
      live = undefined
    }
    if (live !== undefined) return false
    // SurfaceManager 必须已折叠到末尾（理由见上）。
    const sm = session.surfaceManager
    if (sm === null || sm === undefined) return false
    if (sm.baseSeq !== 0) return false
    // ## 必须先取一次 nodes 再做折叠校验（实测：构造完还差一条）
    //
    // `Session` 构造末尾会 `append('session/end-seed')`：`commit` 里
    // `validateNext` 只做**校验 + 记 pendingPlan**，真正 fold 发生在下一次
    // `_processDelta()`（由 `nodes` / `deriveMessages` / `validateNext` 触发）。
    // 所以刚构造完时 `_lastProcessedSeq === total - 2`，直接校验必然误判。
    //
    // `tryWindow` 是靠「预热 `session.surface.nodes`」顺手把这条 fold 掉的；
    // 这里同样先取一次 nodes（与 `computeWindow` 需要的 nodeSeqs 正好同一份）。
    let nodes
    try {
      nodes = [...sm.nodes]
    } catch (error) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=fold ${String(error)}`) //#FSP:740F6
      return false
    }
    if (sm._lastProcessedSeq !== total - 1) {
      diag( //#FSP:74194
        `COMPACT-SKIP id=${shortId(id)} reason=surface-not-folded`
        + ` last=${sm._lastProcessedSeq} expect=${total - 1}`,
      )
      return false
    }
    // 保留集与窗口化**共用同一套判据**（`computeWindow`）：宿主直接索引读取的
    // seq（surface 节点、被引用的 header、rewrite 对、image targets…）必须是真身，
    // 否则 `deriveMessages` / `foldSurface` 会读到有损正文。
    const { start, keep } = computeWindow(log, total, nodes)
    if (start <= 0) return false
    // 收益太小就不做（保留集占满了前缀 = 白忙）。
    const compacted = start - countBelow(keep, start)
    if (compacted < Math.max(1, Math.floor(compactMinEvents / 2))) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=low-gain prefix=${start} keep=${countBelow(keep, start)}`) //#FSP:74489
      return false
    }
    const startedAt = Date.now()
    /** @type {Map<number, object>} 保留集：seq → 真身。 */
    const keepEvents = new Map()
    for (const seq of keep) {
      if (seq < start) keepEvents.set(seq, log[seq])
    }
    // R5-06：不再 `log.slice(start)`（整段 tail 真数组）→ 覆盖视图（base 直接读 log）。
    const tailEvents = makeTailOverlay({
      baseGet: (index) => log[start + index],
      baseLength: Math.max(0, log.length - start),
      stats,
      label: 'compact-tail',
    })
    // ## N-3（2026-12-14）：前缀不再 `log.slice(0, start)`（整段数组）；
    // `CompactLog.fromEvents` 只按下标/长度读取，喂惰性视图即可。
    const prefixEvents = start > 0
      ? makeLazyEventsView({
        length: start,
        label: 'tryCompact-prefix',
        // 入参 log 是会话当前内存数组（宿主真身/窗口内事件）→ 纯内存前缀视图。
        backing: 'memory',
        get: (index) => log[index],
      })
      : []
    let store
    try {
      store = compactModules.CompactLog.fromEvents(prefixEvents, {
        lruCapacity: compactLru > 0 ? compactLru : DEFAULT_COMPACT_LRU_CAPACITY,
      })
    } catch (error) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=build ${String(error)}`) //#FSP:749DB
      return false
    }
    // 视图无整段数组可让出（`length` 不可变）；列存已把需要的数据编码进列/字典/fullData。
    const resident = typeof store.residentBytes === 'function' ? store.residentBytes() : undefined
    const inheritedCount = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    /** 共享可变状态：写时切换把真数组写进 `target`。 */
    const state = { target: null }
    /** @type {object} */
    let record
    const container = compactModules.createHybridContainer({
      store,
      prefixEnd: start,
      // 第5次复验（并行）：surface 节点传进容器 → 容器按节点数定上限并**永久 pin**
      surfaceNodes: (Array.isArray(session?.surfaceManager?.nodes) ? session.surfaceManager.nodes : (session?.surfaceManager?.nodes?.length ?? 0)),
      keepEvents,
      tailEvents,
      state,
      // 列存材料化出来的前缀事件**必须**打「需回盘」标记：
      //   - 写盘守卫靠它把有损事件换回盘上真身；
      //   - fork 的 `rehydrateSeed` 靠它（+ 来源标记）从磁盘重建子会话 seed。
      markPrefix: (seq, event) => markSkeleton(
        event,
        inheritedSources?.get(seq) ?? sourceIdOfSeq(session, seq),
      ),
      onMutate: (kind) => {
        // ## 契约（用户 bug）：onMutate 在容器**已经变更之后**才被调用。
        // 这里**绝不许抛**（否则 rebaseTail/writeIndex 已提交、调用方 catch 回滚 record
        // → 容器 prefixEnd 与 record.prefixLength 永久 desync）。
        stats.compactWrites += 1
        const safeSync = () => {
          if (record === undefined || record === null || typeof record !== 'object') return
          try {
            // 以容器真实状态为准（不猜 `kind` 语义）：prefixEnd 是唯一事实。
            if (typeof container?.prefixEnd === 'number') record.prefixLength = container.prefixEnd
            record.keepEventsSize = keepEvents.size
            invalidatePackedSnapshot(record, `mutate:${String(kind)}`)
          } catch (error) {
            // 同步失败也不能抛（容器已变更）；留计数 + 一次性码。
            stats.compactMutateSyncFails = (stats.compactMutateSyncFails ?? 0) + 1
            diag(`SFP-COMPACT-MUTATE-SYNC-FAIL kind=${String(kind)} id=${shortId(id)}` //#FSP:7533C
              + ` cause=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
              + ' at=lib/windowed-log.js:tryCompact.onMutate（已提交变更，仅记录）')
          }
        }
        if (kind === 'push-append') {
          stats.compactInPlaceAppends += 1
          stats.compactAppendIncremental += 1
          safeSync()
          diag(`COMPACT-APPEND id=${shortId(id)}（原地追加，保持列存：不 decompact）`) //#FSP:75508
          return
        }
        if (kind === 'in-place') {
          // replaceVisible（sort/fill/splice/...）已把容器切到 bound 真数组；
          // 必须完成与 decompact 等价的 record 生命周期，否则 refreshBoundary 会
          // 继续 rebase 已失效容器，读面/写盘状态分叉。
          stats.compactInPlaceMutations = (stats.compactInPlaceMutations ?? 0) + 1
          if (!switchInPlaceToTarget(record)) {
            // shared.target 不是数组（异常/半状态）：走完整 decompact 兜底。
            decompact(record)
          }
          return
        }
        if (kind === 'rebase-tail') {
          // 边界收缩：容器已原子提交 prefixEnd/tail；同步 record 并失效快照。
          stats.compactBoundaryRebases = (stats.compactBoundaryRebases ?? 0) + 1
          safeSync()
          diag(`COMPACT-REBASE id=${shortId(id)} prefix=${String(record?.prefixLength)}` //#FSP:758D6
            + ' at=lib/windowed-log.js:tryCompact.onMutate（边界收缩已提交，记录已同步）')
          return
        }
        if (kind === 'set-length-target' || kind === 'set-length-tail' || kind === 'set-length-prefix') {
          // setLength 是合法变更：明确处理，避免落到 unknown 误报 UNSUPPORTED。
          stats.compactSetLengthMutations = (stats.compactSetLengthMutations ?? 0) + 1
          safeSync()
          return
        }
        if (kind === 'write-index-tail' || kind === 'write-index-target') {
          // surface-body / 写回填：只失效快照缓存，前缀长度不变。
          stats.compactWriteIndexMutations = (stats.compactWriteIndexMutations ?? 0) + 1
          safeSync()
          return
        }
        // 未知 kind：容器已变更，**同样不许抛**；响亮计数 + 码，交给上层观察。
        stats.compactMutateUnsupported += 1
        stats.compactMutateAfterContainerChanged += 1
        safeSync()
        diag(`SFP-COMPACT-MUTATE-UNSUPPORTED kind=${String(kind)} id=${shortId(id)}` //#FSP:75D1F
          + ' at=lib/windowed-log.js:tryCompact.onMutate（已接受变更：回调后置，不抛，避免半状态）')
      },
    })
    record = {
      sessionId: id,
      session,
      store,
      container,
      state,
      keepEvents,
      tailEvents,
      /** 列存前缀长度：**切换后依然有效**（那批事件在内存里仍是有损的）。 */
      prefixLength: start,
      /**
       * 上次快照时看到的保留集条数（前缀改写检测用；初值 = 装载时的真实条数）。
       *
       * 与 packed 路径同一口径：追加只动 `tailEvents`，保留集条数不变 → 不该误判成
       * "前缀被原地改写"。没有初值的话第一次比较必然假阳性（旧实现靠快照侧补写）。
       */
      keepEventsSize: keepEvents.size,
      inheritedCount,
      inheritedSources,
      switched: false,
      /**
       * 写盘守卫 `hint.compact.decompact()` 的真实通路（此前 record 上没赋值 → 空调用）。
       * `mode=full`（整份重写 / 批次内容升格）必须真的切换，且要能被验证。
       */
      decompact: () => decompact(record),
      bytes: resident,
      builtMs: Date.now() - startedAt,
      release: () => {
        const shared = record.state
        if (shared !== null && typeof shared === 'object') shared.storeRef && (shared.storeRef.value = undefined)
        record.store = undefined
        record.keepEvents && record.keepEvents.clear()
        record.tailEvents && (record.tailEvents.length = 0)
      },
    }
    // ## 兜底补丁必须先装（stage 4 #13）
    //
    // 列存会话的整段 `snapshotEvents()` 如果走宿主原生实现，会
    // `eventsSnapshot ??= Object.freeze([...this.log])` —— 一次整段请求就把
    // 前缀全部物化并**永久**缓存。补丁里对列存会话短路（见 `compactSnapshot`）。
    const compactProto = Object.getPrototypeOf(session)
    if (!installHoleFallback(compactProto)) {
      stats.rollbacks += 1
      diag(`COMPACT-SKIP id=${shortId(id)} reason=fallback-patch-failed`) //#FSP:7656C
      return false
    }
    // 列存 eager 写回包装：surface-body/回填直接 `session.log[seq]=real` 时
    // 前缀写由容器 `writeIndex` 走保留集 admission；容器拒绝（evicted / limit）时
    // 这里**尊重拒绝**：计 `compactEagerRejected` 并返回 false（绝不绕过 admission
    // 直接 keepEvents.set 兜底，避免架空容器淘汰策略）；非前缀写照常返回容器结果。
    const compactEagerLog = new Proxy(container, {
      set(target, property, value) {
        let ok = false
        try { ok = Reflect.set(target, property, value) } catch { ok = false }
        const index = canonicalArrayIndex(property)
        if (index !== undefined) {
          if (index < record.prefixLength) {
            if (!ok) {
              // 容器 writeIndex 因 evictedEver/limit 拒绝：尊重淘汰策略，不绕过 admitKeepEvent。
              stats.compactEagerRejected = (stats.compactEagerRejected ?? 0) + 1
              return false
            }
            record.keepEventsSize = record.keepEvents?.size ?? record.keepEventsSize
            invalidatePackedSnapshot(record, 'compact-eager-prefix-write', { staleColumns: true })
            stats.eagerStaleHits = (stats.eagerStaleHits ?? 0) + 1
            return true
          }
          if (!ok) stats.eagerStaleMisses = (stats.eagerStaleMisses ?? 0) + 1
        }
        return ok
      },
      defineProperty(target, property, descriptor) {
        let ok = false
        try { ok = Reflect.defineProperty(target, property, descriptor) } catch { ok = false }
        const index = canonicalArrayIndex(property)
        if (index !== undefined && index < record.prefixLength) {
          if (!ok) { stats.compactEagerRejected = (stats.compactEagerRejected ?? 0) + 1; return false }
          record.keepEventsSize = record.keepEvents?.size ?? record.keepEventsSize
          invalidatePackedSnapshot(record, 'compact-eager-prefix-define', { staleColumns: true })
          stats.eagerStaleHits = (stats.eagerStaleHits ?? 0) + 1
          return true
        }
        return ok
      },
    })
    // 三处必须同时改（漏一处就会两份日志分叉）——W7：统一走 `installSurfaceLog`
    session.log = compactEagerLog
    installSurfaceLog(session, compactEagerLog, 'install-compact')
    session.eventsSnapshot = undefined
    registerCompactRecord(record, compactEagerLog)
    rememberSessionById(session)
    compactRecords.add(session)
    compactSessionRecords.add(record)
    // 驻留 LRU：新接管一个会话 → 记账 + 超限时把最久未用的**非可见**会话降档
    touchResident(id)
    enforceResidentCap(id)
    const perEvent = resident === undefined ? 0 : Math.round(resident.total / Math.max(1, start))
    stats.compacted += 1
    stats.compactPrefixEvents += start - countBelow(keep, start)
    const skipped = countBelow(keep, start)
    diag( //#FSP:7711E
      `COMPACT-APPLY id=${shortId(id)} total=${total} prefix=${start}`
      + ` column=${start - skipped} keep=${skipped} tail=${total - start}`
      + ` resident=${resident === undefined ? '?' : `${(resident.total / 1048576).toFixed(2)}MB/${perEvent}B per compacted ev`}`
      + ` build=${Date.now() - startedAt}ms lru=${compactLru}（只读会话接管 log，Array.isArray=false）`,
    )
    return true
  }

  /**
   * 集合里小于 `limit` 的元素个数。
   *
   * @param {Set<number>} set - 集合。
   * @param {number} limit - 上界（不含）。
   * @returns {number} 个数。
   */
  function countBelow(set, limit) {
    let count = 0
    for (const value of set) {
      if (value < limit) count += 1
    }
    return count
  }

  /**
   * 把列存会话**整体切换成真事件数组**（写时切换）。
   *
   * ## 幂等
   *
   * 第一次写入（`push` 陷阱或写盘守卫的 `decompact()` 请求）触发；之后
   * `record.switched === true` 直接返回。**不会**出现「切换两次、日志分叉」。
   *
   * ## 为什么要保留 `record`
   *
   * 切换出来的那批事件是**有损**的（列存只保证宿主 fold / `deriveMessages`
   * 的语义）。所以 `record` 必须留着，让写盘守卫继续按
   * `prefixLength` 把它们逐条换成盘上真身；同时释放列存本身占的内存
   * （typed array 的底层 buffer 才是大头）。
   *
   * @param {object} record - 列存记录。
   * @returns {void}
   */
  /**
   * packed 骨架接管（列存容器路线，2026-12-08 接线）。
   *
   * `boundary` = **最终 surface 节点的 min(seq)**（`boundaryOf`，不许用 surfaceOp 推断）。
   * `[0,boundary)` 走 packed 列（`lib/packed-shell.js`）；`[boundary,total)` 整段真身。
   * `session.log` 换成 `createHybridContainer()` 的 Proxy，物化集合的行是真身。
   *
   * @param {object} session - Session 实例。
   * @param {Map<number, string> | undefined} inheritedSources - fork 继承来源。
   * @returns {boolean} 是否接管成功（失败一律抛错，不回落）。
   */
  /**
   * ## 用宿主已落盘的投影 checkpoint 播种 cell（跳过 resume 的整段全折）
   *
   * `agent-loop` resume 造新 Session 后，`preStep → cellFor` 发现没有 cell 就
   * `buildCell(def, …, session.snapshotEvents())` 从 seq 0 全折（实测 22 次块读 /
   * 4.8 s）。而宿主 `sessionProjectionCache` 本来就把每个单元的
   * `{ver, seq, val}` 落了盘，只是 resume 路径从不 `hydrate`。
   *
   * ## 为什么只折后缀是安全的
   *
   * 宿主 `restore()` 的折叠起点是 `row.seq - baseSeq + 1`（`dsh-session-projection:425`）：
   * 传 `baseSeq = restoreFloor(rows)`（最低可用水位）时，只有 `seq >= baseSeq + 1` 的
   * 事件会被喂给 `def.apply`，前缀（壳所在区间）只作为水位证据、**不参与折叠**。
   * 所以这里只取 `[baseSeq, total)` 这段后缀；后缀里一旦出现壳就整批跳过
   * （壳被 `apply` 当真身折进去会得到错值）。
   *
   * ## 红线
   *
   * 任何失败（服务缺失 / 行缺失或版本不符 / 后缀含壳 / hydrate 抛错）都**静默回落**
   * 到原有全折路径：本函数绝不抛、绝不改变既有行为。
   *
   * @param {object} session - 刚装好 packed/列存容器的只读 Session。
   * @returns {boolean} 是否成功播种。
   */
  function tryHydrateProjectionsFromCache(session) {
    const id = typeof session?.id === 'string' ? shortId(session.id) : '(mint)'
    const skip = (reason) => {
      stats.projectionHydrateSkips += 1
      diag(`SFP-PROJ-HYDRATE-SKIP id=${id} reason=${reason}`) //#FSP:77F75
      return false
    }
    try {
      const ctx = sessions?.ctx
      const cache = typeof ctx?.get === 'function' ? ctx.get('sessionProjectionCache') : undefined
      const registry = typeof ctx?.get === 'function' ? ctx.get('sessionProjections') : undefined
      if (cache === undefined || registry === undefined) return skip('services-missing')
      if (typeof cache.recordFor !== 'function') return skip('recordFor-missing')
      if (typeof registry.restoreFloor !== 'function' || typeof registry.hydrate !== 'function') {
        return skip('registry-api-missing')
      }
      // ## 闸门①：前缀被原地改写过 → **不许**用 checkpoint 播种
      //
      // `restore` 只重放 `seq > row.seq` 的后缀，不重放更早的既有事件；一旦 checkpoint
      // 之后发生过前缀原地改写（`prefix-rewrite` / `prefix-define` / `keep-events`），
      // 播种出来的状态是按旧内容算的 → 静默错误。
      //
      // 信号三路：
      // 1. `record.prefixRewriteEpoch`（`invalidatePackedSnapshot` 打，**内存**）；
      // 2. store 的 `columnsEpoch`（`markColumnsStale` 打，**实例字段**）；
      // 3. **持久标记** `@prefixRewriteEpoch`（A-R8-1）：前两者重启后都归零，
      //    只有持久标记能把"改写过了"带过进程边界。
      const header = session?.header
      if (header === null || typeof header !== 'object') return skip('header-missing')
      const cut = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
      if (header.isSeeded !== true && cut !== 0) return skip('identity-impossible')
      // 与宿主 `identityOf()`（`dsh-session-projection-cache:372-379`）逐字段同形；
      // 形状对不上只会让 `recordFor` 返回 undefined → 走下面的 rows-missing 回落。
      const expected = {
        formatVersion: header.version,
        createdAt: header.createdAt,
        isSeeded: header.isSeeded,
        inheritedEventCount: cut,
      }
      if (header.cwd !== undefined) expected.cwd = header.cwd
      const record = cache.recordFor(session.id, expected)
      {
        const rewriteRecord = compactRecordOfSession(session)
        const storeEpoch = typeof rewriteRecord?.store?.columnsEpoch === 'number'
          ? rewriteRecord.store.columnsEpoch
          : 0
        const recordEpoch = typeof rewriteRecord?.prefixRewriteEpoch === 'number'
          ? rewriteRecord.prefixRewriteEpoch
          : 0
        const gate = projectionRewriteGateOf({
          storeEpoch,
          recordEpoch,
          persistedRows: record?.rows,
        })
        const persistedEpoch = gate.persistedEpoch
        const rewriteEpoch = gate.epoch
        if (rewriteEpoch > 0) {
          stats.projectionHydrateSkips += 1
          if (persistedEpoch > 0) stats.hydrateRejectedByPersistedEpoch += 1
          diag( //#FSP:78B0B
            `SFP-PROJ-HYDRATE-PREFIX-REWRITTEN id=${id} epoch=${rewriteEpoch}`
            + ` storeEpoch=${storeEpoch} recordEpoch=${recordEpoch} persistedEpoch=${persistedEpoch}`
            + ' at=lib/windowed-log.js:tryHydrateProjectionsFromCache',
          )
          return false
        }
      }
      const rows = record?.rows
      if (rows === null || typeof rows !== 'object' || Object.keys(rows).length === 0) {
        return skip('rows-missing')
      }
      const baseSeq = registry.restoreFloor(rows)
      if (typeof baseSeq !== 'number' || !Number.isSafeInteger(baseSeq) || baseSeq < 0) {
        return skip('floor-unknown')
      }
      // 版本闸门：`viewCheckpoint` 只对 `ver === stateVersion` 的行给值。全空说明行不可用，
      // 此时 `restore` 会从 0 重折（等于把壳喂给 `apply`），必须避开。
      if (typeof registry.viewCheckpoint === 'function'
        && Object.keys(registry.viewCheckpoint(rows)).length === 0) {
        return skip('rows-version-mismatch')
      }
      const total = typeof session.log?.length === 'number' ? session.log.length : 0
      if (total <= 0) return skip('empty-log')
      // ## 判据（2026-12-10 修正）：按**行水位最大值**判，不拿 `restoreFloor` 的返回值硬比
      //
      // `restoreFloor(rows)` 返回的是**要重放的起点**（最低可用水位，`restoreFloor:346-355`
      // 的 `Math.max(floor - 1, 0)`），拿它与 `total` 比大小时，`row.seq === total - 1`
      // （checkpoint 正好覆盖到末尾）**不会**被判超前 —— 但真机上仍出现 `base-ahead`，
      // 说明真正需要区分的是"行水位踩到/越过日志末尾"：
      //   - `rowSeqMax === total - 1` → 已覆盖到末尾：`events = []`、起点 `total`，直接装 cell；
      //   - `rowSeqMax >= total`      → 行声称的事件超出现有日志（越界 1 条或更多）→ 不可信；
      //   - 其余                       → 按 `restoreFloor` 起点读后缀，补 checkpoint 之后的新事件。
      const rowSeqs = []
      for (const key of Object.keys(rows)) {
        const seq = rows[key]?.seq
        if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) rowSeqs.push(seq)
      }
      rowSeqs.sort((left, right) => left - right)
      const rowSeqMax = rowSeqs.length === 0 ? undefined : rowSeqs[rowSeqs.length - 1]
      if (rowSeqMax !== undefined && rowSeqMax >= total && rowSeqMax !== total - 1) {
        // 逐字段真值：这条是"为什么被判超前"的唯一证据（旧日志只有 reason、没有量纲）。
        //
        // `restoreFloor` 内部先算 `floor = min(row.seq + 1)`（**行不可用记 0**），再返回
        // `max(floor - 1, 0)`；这里按同一规则把**未减一的 floor** 也算出来，
        // 否则 `baseSeq` 里已经减掉的那个 1 会把 off-by-one 的源头藏起来。
        let floorByHostRule
        const stateVersions = new Map()
        const regsForFloor = registry.registrations
        if (regsForFloor !== null && typeof regsForFloor === 'object'
          && typeof regsForFloor.values === 'function') {
          for (const reg of regsForFloor.values()) {
            const key = reg?.def?.key
            const ver = reg?.def?.stateVersion
            if (typeof key === 'string' && Number.isSafeInteger(ver)) stateVersions.set(key, ver)
          }
        }
        for (const [key, row] of Object.entries(rows)) {
          const ver = stateVersions.get(key)
          const usableRow = row !== null && typeof row === 'object' && typeof row.seq === 'number'
            && (ver === undefined || row.ver === ver)
          const need = usableRow ? Math.max(row.seq + 1, 0) : 0
          floorByHostRule = floorByHostRule === undefined ? need : Math.min(floorByHostRule, need)
        }
        diag( //#FSP:79A37
          `SFP-PROJ-HYDRATE-BASE id=${id} baseSeq=${baseSeq} floor=${String(floorByHostRule)} total=${total}`
          + ` seq=${String(session.seq)} rows=${rowSeqs.length}`
          + ` rowSeqs=${rowSeqs.slice(0, 3).join(',')}`
          + ` rowSeqMin=${String(rowSeqs[0])} rowSeqMax=${String(rowSeqMax)}`
          + ' at=lib/windowed-log.js:tryHydrateProjectionsFromCache',
        )
        return skip('base-ahead')
      }
      const startedAt = Date.now()
      const atEnd = rowSeqMax === total - 1
      const replayFrom = atEnd ? total : baseSeq
      const events = atEnd ? [] : session.snapshotEvents(replayFrom, total)
      // ## A6（2026-12-14）：出口已统一返回**惰性视图**（`Array.isArray === false`），
      // 旧判 `!Array.isArray(events)` 会**恒 skip**（投影 hydration 永久静默跳过）。
      // 现在只要求"类数组且长度对"：视图与真数组都接受（后续 `for…of` 两者都支持）。
      const eventsArrayLike = Array.isArray(events) || isLazyEventsView(events)
      if (!eventsArrayLike || events.length !== total - replayFrom) return skip('suffix-shape')
      if (!atEnd) {
        for (const event of events) {
          if (event === null || typeof event !== 'object') continue
          if (isSkeletonEvent(event) || isMinimizedShellPayloadEvent(event)) return skip('suffix-has-shell')
        }
      }
      let liveSame
      try {
        liveSame = typeof sessions?.get === 'function' ? sessions.get(session.id) === session : undefined
      } catch {
        liveSame = undefined
      }
      diag( //#FSP:7A07C
        `SFP-PROJ-HYDRATE-SESSION id=${id} tag=${sessionTagOf(session)} seq=${String(session.seq)}`
        + ` live=${String(liveSame)} at=lib/windowed-log.js:tryHydrateProjectionsFromCache`,
      )
      registry.hydrate(session, rows, events, replayFrom)
      // ## 闸门②：断言"不落后"（实时性与原路径一致）
      //
      // 原路径（`cellFor` → `advanceCell`）的终止水位是 `cursorBefore(session.seq)`，
      // 即 `session.seq - 1`。播种后必须达到同一水位；不成立说明某些行被 `restore`
      // 判为不可用而在更早的起点起步 → 结果作废，丢弃并沿原路径推进到末尾。
      const expectSeq = typeof session.seq === 'number' && Number.isSafeInteger(session.seq)
        ? session.seq - 1
        : total - 1
      let observedSeq
      if (typeof registry.checkpoint === 'function') {
        const after = registry.checkpoint(session)
        if (after !== null && typeof after === 'object') {
          for (const key of Object.keys(after)) {
            const seq = after[key]?.seq
            if (typeof seq === 'number' && (observedSeq === undefined || seq < observedSeq)) observedSeq = seq
          }
        }
      }
      if (observedSeq !== undefined && observedSeq > expectSeq) {
        stats.projectionHydrateSkips += 1
        diag( //#FSP:7A5C6
          `SFP-PROJ-HYDRATE-STALE id=${id} observed=${observedSeq} expect=${expectSeq}`
          + ' at=lib/windowed-log.js:tryHydrateProjectionsFromCache',
        )
        // 丢弃该结果：把已装的 cell 沿原路径推到末尾（等价于首次读时的 `advanceCell`，
        // 走 `eventAt` 物化），绝不带着落后水位继续。推进失败也只是回到原有全折路径。
        try {
          if (typeof registry.materializeCells === 'function') registry.materializeCells(session)
        } catch (error) {
          // 不许静默：推进失败留码 + 计数（行为仍是回到原有全折路径，不改变语义）
          stats.projectionHydrateMaterializeFails += 1
          diag( //#FSP:7A8AB
            `SFP-PROJ-HYDRATE-MATERIALIZE-FAIL id=${id}`
            + ` cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:tryHydrateProjectionsFromCache`,
          )
        }
        return false
      }
      stats.projectionHydrateHits += 1
      // ## 装了等于没装？看 `regs` 与 `refs0`
      //
      // 宿主 `hydrate` 对 `refs === 0` 的单元直接 `continue`（`:419`/`:482`）：若登记表里
      // 大部分单元此刻 `refs === 0`，cell 装不上，后面的折叠自然把整段重算一遍。
      let regs = 0
      let refs0 = 0
      const regsAll = registry.registrations
      if (regsAll !== null && typeof regsAll === 'object' && typeof regsAll.values === 'function') {
        for (const reg of regsAll.values()) {
          if (reg === null || typeof reg !== 'object') continue
          regs += 1
          if (reg.refs === 0) refs0 += 1
        }
      }
      diag( //#FSP:7AC65
        `SFP-PROJ-HYDRATE-HIT id=${id} baseSeq=${replayFrom} events=${events.length} total=${total}`
        + ` observedSeq=${String(observedSeq)} regs=${regs} refs0=${refs0}`
        + ` rows=${Object.keys(rows).length} ms=${Date.now() - startedAt}`
        + ' at=lib/windowed-log.js:tryHydrateProjectionsFromCache',
      )
      return true
    } catch (error) {
      return skip(`throw ${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`)
    }
  }

  // ==================== P0-3 stage 1：data 层壳化 ====================
  const PACKED_DATA_SHELL = Symbol.for('dsh.sessionFirstpaint.packedDataShell')
  function packedTypeNameOf(record, seq) {
    const typeId = record?.store?.typeIds?.[seq]
    if (typeId === undefined) return undefined
    const names = record?.store?.typeNames ?? globalThis[Symbol.for('dsh.sessionFirstpaint.shellTypeDict')]?.names
    const name = Array.isArray(names) ? names[typeId] : undefined
    return typeof name === 'string' && name !== '' ? name : undefined
  }
  const PACKED_PAYLOAD_KEYS = Object.freeze({
    'user/message': ['content', 'source'],
    'system/message': ['message'],
    'developer/message': ['message'],
    'assistant/message': ['message', 'stream'],
    'tool/result': ['message', 'callId', 'toolCallId'],
    'tool/call': ['arguments', 'callId', 'toolCallId'],
    'request/header': ['header'],
    'request/context': ['messages', 'system'],
    'compaction/summary': ['summary'],
    'image/offload': ['targets'],
  })
  function makePackedLazyEvent(record, seq, fetchSeq) {
    // 批 1：使用契约安全壳（完整信封 + skeleton marker），不再手拼 {type,seq,time,data}。
    const contractShell = columnShellOf(record, seq)
    if (contractShell === undefined) return undefined
    const shellPayloadKeys = new Set(PACKED_PAYLOAD_KEYS[contractShell.type] ?? [])
    return withLazyContractPayload(contractShell, () => fetchSeq(seq), shellPayloadKeys)
    // eslint-disable-next-line no-unreachable
    const type = packedTypeNameOf(record, seq)
    if (type === undefined) return undefined
    const store = record?.store
    let time
    try { time = typeof store?.timeOf === 'function' ? store.timeOf(seq) : undefined } catch { time = undefined }
    const scalar = (name) => { try { return typeof store?.[name] === 'function' ? store[name](seq) : undefined } catch { return undefined } }
    const turn = scalar('turnOf')
    const step = scalar('stepOf')
    const usage = type === 'assistant/message' ? scalar('usageOf') : undefined
    const data = {}
    if (turn !== undefined) data.turn = turn
    if (step !== undefined) data.step = step
    if (usage !== undefined) data.usage = usage
    if (type === 'user/message') data.source = { kind: 'user' }
    let real
    const ensureReal = () => { if (real !== undefined) return real; try { real = fetchSeq(seq) } catch { real = undefined } return real }
    for (const key of PACKED_PAYLOAD_KEYS[type] ?? []) {
      Object.defineProperty(data, key, {
        enumerable: true, configurable: true,
        get() { const event = ensureReal(); return event?.data?.[key] },
      })
    }
    return { type, seq, time, data }
  }
  function readShellEvent(record, seq, fetchSeq) {
    if (typeof seq !== 'number' || seq < 0 || seq >= record.container.length) return undefined
    if (seq >= record.prefixLength) return record.container[seq]
    const lazy = makePackedLazyEvent(record, seq, fetchSeq)
    if (lazy !== undefined) return lazy
    // P1-2：壳工厂失败时**不得**把 container 里的壳当真身交付；先试 fetchSeq，再 fail-closed。
    if (typeof fetchSeq === 'function') {
      try {
        const real = fetchSeq(seq)
        if (real !== undefined && real !== null && !isSkeletonEvent(real)) return real
      } catch { /* fall through */ }
    }
    return undefined
  }
  function makeShellEventsArray(record, fetchSeq) {
    const cache = new Map()
    const getShell = (seq) => { const hit = cache.get(seq); if (hit !== undefined) return hit; const shell = makePackedLazyEvent(record, seq, fetchSeq); if (shell !== undefined) { cache.set(seq, shell); if (cache.size > 256) cache.delete(cache.keys().next().value); if (stats) stats.shellArrayShells = (stats.shellArrayShells ?? 0) + 1 } return shell }
    return makeArrayShellEvents({
      lengthOf: () => record.container.length,
      read: (seq) => seq >= record.prefixLength ? record.container[seq] : (getShell(seq) ?? record.container[seq]),
      push: (item) => { const seq = item?.seq; if (typeof seq === 'number' && record.container[seq] === item) return; if (typeof seq === 'number' && seq === record.container.length) { record.container.push(item); return } if (stats) stats.shellArrayPushRejected = (stats.shellArrayPushRejected ?? 0) + 1 },
      stats,
    })
  }
  function withLazyReversed(view) {
    const len = view.length
    Object.defineProperty(view, 'toReversed', {
      value: () => makeLazyEventsView({ length: len, label: 'packed-reversed', get: (index) => view[len - 1 - index] }),
      enumerable: false, configurable: true,
    })
    return view
  }
  /** fork 走真身 seed：包装 data.fork（view.fork 会转发到 source.fork），临时把 snapshotEvents 换成批量真身。 */
  function installForkRealSeed(data, session, totalOf) {
    if (data === null || typeof data !== 'object') return false
    // 每次安装都重建 wrapper（restore/reinstall 后 record/container 可能更换，旧闭包会 stale）。
    const protoFork = Object.getPrototypeOf(data)?.fork
    if (typeof protoFork !== 'function') return false
    const wrapper = function forkRealSeed(childId, forkOptions) {
      // 红线：禁止为 fork 做 {0,total} 全前缀批量真身预读。
      // 直接走宿主 fork 的惰性 snapshotEvents：只在实际访问到的 seq 单点物化。
      return protoFork.call(this, childId, forkOptions)
    }
    wrapper.__sfpForkReal = true
    try { Object.defineProperty(data, 'fork', { value: wrapper, configurable: true, writable: true, enumerable: false }); return true } catch { return false }
  }
  function installPackedDataShell(session, record, options) {
    if (process.env.SFP_DATA_SHELL === '0') return false
    const { boundary, total, fetchSeq, originalLog, stats: statsSink, diag: diagSink } = options
    const data = session?.data
    if (data === null || typeof data !== 'object' || data[PACKED_DATA_SHELL] === true) return data?.[PACKED_DATA_SHELL] === true
    const oldEvents = data.events
    if (!Array.isArray(oldEvents) || oldEvents.length !== total) return false
    if (boundary <= 0 || boundary > total || packedTypeNameOf(record, 0) === undefined) return false
    const emit = typeof diagSink === 'function' ? diagSink : () => {}
    // ## 硬闸门：拿不到 tokenMeter / 预热失败 → **不壳化**（绝不静默降级）。
    try {
      const ctx = sessions?.ctx
      const meter = typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : undefined
      if (meter === undefined || typeof meter._sync !== 'function') {
        if (statsSink) statsSink.dataShellNoTokenMeter = (statsSink.dataShellNoTokenMeter ?? 0) + 1
        emit('SFP-DATA-SHELL-SKIP reason=no-token-meter at=lib/windowed-log.js:installPackedDataShell（不壳化 data）')
        return false
      }
      meter._sync(session, false)
      if (statsSink) statsSink.dataShellTokenWarm = (statsSink.dataShellTokenWarm ?? 0) + 1
    } catch (error) {
      if (statsSink) statsSink.dataShellTokenWarmFailed = (statsSink.dataShellTokenWarmFailed ?? 0) + 1
      emit(`SFP-DATA-SHELL-SKIP reason=token-warm-failed cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:installPackedDataShell（不壳化 data）`)
      return false
    }
    try { data.eventsSnapshot = undefined } catch { /* ignore */ }
    try { if (data.handle?.state !== undefined) data.handle.state.primed = undefined } catch { /* ignore */ }
    try { const memo = sessions?.ctx?.get?.('sessionPersistence')?.coldLogMemo; if (memo instanceof Map && memo.delete(session.id) && statsSink) statsSink.dataShellMemoDropped = (statsSink.dataShellMemoDropped ?? 0) + 1 } catch { /* ignore */ }
    data.events = makeShellEventsArray(record, fetchSeq)
    const snapshotView = (fromArg, toArg) => {
      if (record.container === undefined || record.switched === true) {
        return Object.getPrototypeOf(data).snapshotEvents.call(data, fromArg, toArg)
      }
      const currentTotal = record.container.length
      const from = fromArg === undefined ? 0 : Math.max(0, Math.min(fromArg, currentTotal))
      const to = toArg === undefined ? currentTotal : Math.max(from, Math.min(toArg, currentTotal))
      // 非零起点 = tail 后缀（flush/增量写/观察租约）：**显式 materialize 成真数组**，
      // 不能把 lazy 视图交给宿主 `snapshotJsonValue`/`handle.append`（会丢/抛）。
      if (from > 0) {
        const out = new Array(to - from)
        for (let index = 0; index < out.length; index += 1) {
          const seq = from + index
          let ev = readShellEvent(record, seq, fetchSeq)
          if (ev === undefined || isSkeletonEvent(ev) || isShellMarked(ev)) {
            try {
              const real = typeof fetchSeq === 'function' ? fetchSeq(seq) : undefined
              if (real !== undefined && real !== null && !isSkeletonEvent(real)) ev = real
            } catch { /* fail-closed below */ }
          }
          if (ev === undefined || isSkeletonEvent(ev) || isShellMarked(ev)) {
            const err = new Error('SFP-SNAPSHOT-PREFIX-UNMATERIALIZED seq=' + String(seq))
            err.code = 'SFP-SNAPSHOT-PREFIX-UNMATERIALIZED'
            throw err //#FSP:7D276
          }
          out[index] = ev
        }
        return Object.freeze(out)
      }
      return makeLazyEventsView({ length: to - from, label: 'packed-data-snapshot', backing: 'disk', lazyToReversed: true, get: (index) => readShellEvent(record, from + index, fetchSeq) })
    }
    installForkRealSeed(data, session, () => record.container?.length ?? 0)
    // C：不再提供 eager liveEvents（会同步全前缀分块读）；改为 tail 直取 + 前缀懒单点的 accessors。
    installDataShellState(data, oldEvents, 'packed', record, undefined, {
      length: () => record.container?.length ?? 0,
      tailStart: () => record.prefixLength,
      getTail: (seq) => record.container?.[seq],
      getPrefix: (seq) => {
        try {
          const event = readShellEvent(record, seq, fetchSeq)
          if (event !== undefined && event !== null && !isSkeletonEvent(event) && !isShellMarked(event)) return event
        } catch { /* fall through */ }
        try {
          const real = typeof fetchSeq === 'function' ? fetchSeq(seq) : undefined
          if (real !== undefined && real !== null && !isSkeletonEvent(real) && !isShellMarked(real)) return real
        } catch { /* fall through */ }
        return undefined
      },
    })
    Object.defineProperty(data, 'eventAt', { value: (seq) => (record.container === undefined || record.switched === true) ? Object.getPrototypeOf(data).eventAt.call(data, seq) : readShellEvent(record, seq, fetchSeq), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, 'snapshotEvents', { value: (from, to) => snapshotView(from, to), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, 'readEvents', { value: (from, to) => Promise.resolve(snapshotView(from, to)), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, PACKED_DATA_SHELL, { value: true, configurable: true, enumerable: false })
    // P1-3：packed 也装同一 per-session tokenMeter guard（安装期已 `_sync` 预热，warmState 有效）。
    let packedGuardOk = false
    try {
      const meter = sessions?.ctx?.get?.('tokenMeter')
      if (meter !== undefined && meter !== null) {
        packedGuardOk = installTokenMeterShellGuard(meter, session, {
          session,
          restore: () => restoreDataShell(session.data),
          reinstall: () => {
            try {
              let boundary = options.boundary
              try { const nodes = [...session.surfaceManager.nodes]; if (nodes.length > 0) boundary = Math.min(...nodes) } catch { /* keep old */ }
              installPackedDataShell(session, record, { ...options, boundary, total: record.container?.length ?? options.total })
            } catch { /* fail-open：保持真身 */ }
          },
        }, tokenGuardOwner, diag)
      }
    } catch { packedGuardOk = false }
    if (!packedGuardOk) {
      if (statsSink) statsSink.dataShellTokenGuardUnavailable = (statsSink.dataShellTokenGuardUnavailable ?? 0) + 1
      restoreDataShell(session.data)
      emit('SFP-DATA-SHELL-SKIP reason=token-guard-unavailable at=lib/windowed-log.js:installPackedDataShell（fail-closed，保留真身）')
      return false
    }
    // 释放旧前缀引用：data.events 被宿主 freezeStoredEvents 冻结（不可写），
    // 真正还持有整段引用的是 Session.log 原数组（尾部 overlay 的闭包）。
    try {
      if (Array.isArray(originalLog) && Object.isFrozen(originalLog) !== true) {
        for (let seq = 0; seq < boundary; seq += 1) originalLog[seq] = undefined
      }
    } catch { /* 释放失败不阻断壳化 */ }
    if (statsSink) { statsSink.dataShellInstalled = (statsSink.dataShellInstalled ?? 0) + 1; statsSink.dataShellPrefixReleased = (statsSink.dataShellPrefixReleased ?? 0) + boundary }
    emit(`SFP-DATA-SHELL id=${shortId(session.id)} total=${total} boundary=${boundary} prefixReleased=${boundary} at=lib/windowed-log.js:installPackedDataShell`)
    return true
  }

  // ==================== A：windowed data 层壳化 ====================
  const WINDOW_DATA_SHELL = Symbol.for('dsh.sessionFirstpaint.windowDataShell')
  function buildWindowColumns(log, total) {
    const names = []; const typeIndex = new Map()
    const typeIds = new Uint16Array(total)
    const times = new Float64Array(total)
    const turns = new Int32Array(total); turns.fill(-2147483648)
    const steps = new Int32Array(total); steps.fill(-2147483648)
    const kinds = []; const kindIndex = new Map(); const kindIds = new Uint8Array(total)
    for (let seq = 0; seq < total; seq += 1) {
      const event = log[seq]
      const type = typeof event?.type === 'string' ? event.type : 'unknown'
      let id = typeIndex.get(type)
      if (id === undefined) { id = names.length; names.push(type); typeIndex.set(type, id) }
      typeIds[seq] = id
      times[seq] = typeof event?.time === 'number' ? event.time : 0
      const turn = event?.data?.turn; if (typeof turn === 'number') turns[seq] = turn
      const step = event?.data?.step; if (typeof step === 'number') steps[seq] = step
      const kind = event?.data?.source?.kind ?? event?.data?.message?.source?.kind
      let kid = kindIndex.get(typeof kind === 'string' ? kind : '')
      if (kid === undefined) { kid = kinds.length; kinds.push(typeof kind === 'string' ? kind : ''); kindIndex.set(kinds[kid], kid) }
      kindIds[seq] = kid
    }
    return { names, typeIds, times, turns, steps, kinds, kindIds }
  }
  function makeWindowLazyEvent(session, st, columns, seq, extras, readReal) {
    // 批 1：window 前缀直接使用 session.log 的骨架事件（skeletonizeEvent 已保留完整信封）。
    const skeleton = session?.log?.[seq]
    if (skeleton === null || typeof skeleton !== 'object') return undefined
    // P1-1：keep 集里未被壳化的真身事件直接返回，不要包装/返回 undefined（避免空洞）。
    if (!isSkeletonEvent(skeleton) && !isShellMarked(skeleton)) return skeleton
    const windowPayloadKeys = new Set(WINDOW_PAYLOAD_KEYS[skeleton.type] ?? [])
    const lazy = withLazyContractPayload(skeleton, () => readReal(seq), windowPayloadKeys)
    if (lazy === undefined) return undefined
    const extra = extras?.get(seq)
    if (extra !== undefined) {
      // 批 6：source.form/sections、title.data、delivery 字段、tool callId 等从 swap 前模板补齐。
      if (extra.source !== undefined) lazy.data.source = extra.source
      if (extra.fullData !== undefined) Object.assign(lazy.data, extra.fullData)
      if (extra.toolFields !== undefined) Object.assign(lazy.data, extra.toolFields)
    }
    return lazy
    // eslint-disable-next-line no-unreachable
    const type = columns.names[columns.typeIds[seq]] ?? 'unknown'
    const turn = columns.turns[seq] === -2147483648 ? undefined : columns.turns[seq]
    const step = columns.steps[seq] === -2147483648 ? undefined : columns.steps[seq]
    const kind = columns.kinds[columns.kindIds[seq]] || undefined
    const data = {}
    if (turn !== undefined) data.turn = turn
    if (step !== undefined) data.step = step
    if (kind !== undefined) data.source = { kind }
    let real
    const ensureReal = () => {
      if (real !== undefined) return real
      try { real = holeRead(session, seq) } catch { real = undefined }
      return real
    }
    const keys = WINDOW_PAYLOAD_KEYS[type] ?? []
    for (const key of keys) {
      Object.defineProperty(data, key, { enumerable: true, configurable: true, get() { const event = ensureReal(); return event?.data?.[key] } })
    }
    return { type, seq, time: columns.times[seq], data }
  }
  const WINDOW_PAYLOAD_KEYS = Object.freeze({
    'user/message': ['content', 'source'],
    'system/message': ['message'],
    'developer/message': ['message'],
    'assistant/message': ['message', 'stream'],
    'tool/result': ['message', 'callId', 'toolCallId'],
    'tool/call': ['arguments', 'callId', 'toolCallId'],
    'request/header': ['header'],
    'request/context': ['messages', 'system'],
    'compaction/summary': ['summary'],
    'image/offload': ['targets'],
  })
  function installWindowDataShell(session, st, options) {
    if (process.env.SFP_WINDOW_DATA_SHELL === '0') return false
    const { start, total, log, stats: statsSink, diag: diagSink } = options
    const data = session?.data
    if (data === null || typeof data !== 'object' || data[WINDOW_DATA_SHELL] === true) return false
    const oldEvents = data.events
    if (!Array.isArray(oldEvents) || oldEvents.length !== total) return false
    if (!(start > 0) || start >= total) return false
    const emit = typeof diagSink === 'function' ? diagSink : () => {}
    // 硬闸门：tokenMeter 必须在**清槽前**预热成功（tryWindow 早期注入结果）。
    if (options.tokenMeterWarmed !== true) {
      if (statsSink) statsSink.windowDataShellNoTokenMeter = (statsSink.windowDataShellNoTokenMeter ?? 0) + 1
      emit('SFP-WINDOW-DATA-SHELL-SKIP reason=no-token-meter at=installWindowDataShell（不壳化 data）')
      return false
    }
    const columns = buildWindowColumns(log, total)
    const extras = options.windowShellExtras instanceof Map ? options.windowShellExtras : undefined
    const holeReadFn = typeof options.holeRead === 'function' ? options.holeRead : windowHoleRead
    const readReal = (seq) => {
      if (typeof holeReadFn !== 'function') {
        const err = new Error('SFP-SNAPSHOT-PREFIX-UNMATERIALIZED seq=' + String(seq) + ' cause=no-hole-read')
        err.code = 'SFP-SNAPSHOT-PREFIX-UNMATERIALIZED'
        throw err //#FSP:7F806
      }
      return holeReadFn(session, seq)
    }
    const readShell = (seq) => {
      const liveTotal = Array.isArray(session.log) ? session.log.length : total
      if (typeof seq !== 'number' || seq < 0 || seq >= liveTotal) return undefined
      if (seq >= start) return session.log[seq]
      return makeWindowLazyEvent(session, st, columns, seq, extras, readReal)
    }
    try { data.eventsSnapshot = undefined } catch { /* ignore */ }
    try { if (data.handle?.state !== undefined) data.handle.state.primed = undefined } catch { /* ignore */ }
    try { const memo = sessions?.ctx?.get?.('sessionPersistence')?.coldLogMemo; if (memo instanceof Map) memo.delete(session.id) } catch { /* ignore */ }
    const windowShellCache = new Map()
    const cachedRead = (seq) => {
      if (seq >= start) return session.log[seq]
      const hit = windowShellCache.get(seq)
      if (hit !== undefined) return hit
      const shell = readShell(seq)
      if (shell !== undefined) {
        windowShellCache.set(seq, shell)
        if (windowShellCache.size > 256) windowShellCache.delete(windowShellCache.keys().next().value)
      }
      return shell
    }
    data.events = makeArrayShellEvents({
      lengthOf: () => session.log.length,
      read: cachedRead,
      push: (item) => {
        const seq = item?.seq
        if (typeof seq === 'number' && session.log[seq] === item) { st.total = session.log.length; return }
        if (typeof seq === 'number' && seq === session.log.length) { session.log.push(item); st.total = session.log.length; return }
        if (stats) stats.windowShellPushRejected = (stats.windowShellPushRejected ?? 0) + 1
      },
      stats,
    })
    const snapshotView = (fromArg, toArg) => {
      if (!Array.isArray(session.log)) {
        return Object.getPrototypeOf(data).snapshotEvents.call(data, fromArg, toArg)
      }
      const currentTotal = session.log.length
      const from = fromArg === undefined ? 0 : Math.max(0, Math.min(fromArg, currentTotal))
      const to = toArg === undefined ? currentTotal : Math.max(from, Math.min(toArg, currentTotal))
      if (from > 0) {
        const out = new Array(to - from)
        for (let i = 0; i < out.length; i += 1) {
          const seq = from + i
          let ev
          if (seq >= start) ev = readShell(seq)
          else { try { ev = readReal(seq) } catch { ev = undefined } }
          if (ev === undefined || isSkeletonEvent(ev) || isShellMarked(ev)) {
            const err = new Error('SFP-SNAPSHOT-PREFIX-UNMATERIALIZED seq=' + String(seq))
            err.code = 'SFP-SNAPSHOT-PREFIX-UNMATERIALIZED'
            throw err //#FSP:8025D
          }
          out[i] = ev
        }
        return Object.freeze(out)
      }
      return makeLazyEventsView({ length: to - from, label: 'window-data-snapshot', backing: 'disk', lazyToReversed: true, get: (i) => readShell(from + i) })
    }
    installForkRealSeed(data, session, () => Array.isArray(session.log) ? session.log.length : 0)
    // C：tail（session.log[start..]) 直接引用；前缀 index getter 单点 holeRead。
    installDataShellState(data, oldEvents, 'window', st, undefined, {
      length: () => Array.isArray(session.log) ? session.log.length : 0,
      tailStart: () => start,
      getTail: (seq) => session.log?.[seq],
      getPrefix: (seq) => { try { return readReal(seq) } catch { return undefined } },
    })
    Object.defineProperty(data, 'eventAt', { value: (seq) => Array.isArray(session.log) ? readShell(seq) : Object.getPrototypeOf(data).eventAt.call(data, seq), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, 'snapshotEvents', { value: (from, to) => Array.isArray(session.log) ? snapshotView(from, to) : Object.getPrototypeOf(data).snapshotEvents.call(data, from, to), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, 'readEvents', { value: (from, to) => Array.isArray(session.log) ? Promise.resolve(snapshotView(from, to)) : Object.getPrototypeOf(data).readEvents.call(data, from, to), configurable: true, writable: true, enumerable: false })
    Object.defineProperty(data, WINDOW_DATA_SHELL, { value: true, configurable: true, enumerable: false })
    try { session.surfaceManager.log = session.log } catch { /* ignore */ }
    if (statsSink) {
      statsSink.windowDataShellInstalled = (statsSink.windowDataShellInstalled ?? 0) + 1
      statsSink.windowDataShellPrefixReleased = (statsSink.windowDataShellPrefixReleased ?? 0) + start
    }
    // P1-3：tokenMeter 重算闸门（states 丢失时还原真身重算，再重新预热+壳化）。
    let guardOk = false
    try {
      const meter = sessions?.ctx?.get?.('tokenMeter')
      if (meter !== undefined && meter !== null && typeof meter === 'object'
        && meter.states !== null && typeof meter.states === 'object'
        && typeof meter.states.get === 'function' && typeof meter.measure === 'function') {
        guardOk = installTokenMeterShellGuard(meter, session, {
          session,
          restore: () => restoreDataShell(session.data),
          reinstall: () => { try { installWindowDataShell(session, st, { ...options, total: Array.isArray(session.log) ? session.log.length : options.total }) } catch { /* fail-open */ } },
        }, tokenGuardOwner, diag)
      }
    } catch { guardOk = false }
    if (!guardOk) {
      if (statsSink) statsSink.windowDataShellTokenGuardUnavailable = (statsSink.windowDataShellTokenGuardUnavailable ?? 0) + 1
      restoreDataShell(session.data)
      emit('SFP-WINDOW-DATA-SHELL-SKIP reason=token-guard-unavailable（fail-closed，保留真身）')
      return false
    }
    emit(`SFP-WINDOW-DATA-SHELL id=${shortId(session.id)} total=${total} start=${start} released=${start}`)
    return true
  }

 function tryPackedShell(session, inheritedSources, seedEvents) {
    if (!packedShellEnabled) return false
    // canary：packed 入口同样受灰度闸门约束（放在 `packedAttempts` 计数**之前**：
    // 被拒的会话连「尝试」都不算，`stats.packedAttempts` 保持 0，与 window 的 `windowChecked` 同口径）。
    if (!canaryAllows(session)) return false
    // 观测：**每次被尝试**都计（含随后因各种前置条件返回 false 的情形），
    // 否则纯 packed 负载下 `stats.checked` 恒 0、汇总行被全零早退吞掉。
    stats.packedAttempts += 1
    if (session === null || typeof session !== 'object') return false
    const id = session.id
    if (typeof id !== 'string' || id === '') return false
    if (compactRecords.has(session) || session[STATE] !== undefined) return false
    const log = session.log
    if (!Array.isArray(log)) return false
    const total = log.length
    if (total < MIN_EVENTS) return false
    // ## item2：0.3.0 只读判据必须看 SessionData.writable（open read=false / write=true）。
    //
    // 宿主 agent-loop.resume 顺序是 open('write') → prepare → enter/announce，
    // prepare 时 `sessions.get(id)` 恒 undefined，旧判据会把**写会话**也 packed 接管。
    const dataWritable = session?.data?.writable
    const markedWritable = session?.data?.__sfpWritable
    // ## item1（P1）：默认 packed 必须可达。
    // 0.3.0 的 sessions.prepare 入口主要是**写会话**（writable===true）；旧判据把写会话
    // 一律拒绝，导致默认 packed 路径永不执行。data shell 的收益来自释放 data.events 前缀，
    // 写会话同样成立；追加走 tail（动态 total），写前由 resolveRealEventForWrite 兜底。
    // 三态：undefined=未标记 plain（拒绝）；false=只读标记（允许）；true=写标记（允许，计写会话）。
    if (dataWritable === undefined && markedWritable === undefined) return false
    if (dataWritable === true || markedWritable === true) {
      if (stats) stats.packedWriteSessions = (stats.packedWriteSessions ?? 0) + 1
    } else if (stats) stats.packedReadonlySessions = (stats.packedReadonlySessions ?? 0) + 1
    const sm = session.surfaceManager
    if (sm === null || sm === undefined) return false
    if (sm.baseSeq !== 0) return false
    let nodes
    try {
      nodes = [...sm.nodes]
    } catch (error) {
      throw new Error(`PACKED-FAIL id=${shortId(id)} at=nodes reason=${String(error?.message ?? error).slice(0, 200)}`) //#FSP:8185D
    }
    if (nodes.length === 0) return false
    // 用户定案：boundary **只**取最终 surface 节点的 min(seq)（不并入未闭合 turn 起点）。
    // 空 surface（新建/合成会话）在本函数提前 `return false`，**不做整条壳化**
    //（那是会崩的能力：没有读面就没有真身基准，壳化整条 log 无从回补）。
    const boundary = Math.min(...nodes)
    // 判据异常（含 0 以外的非法值 / nodes 里有非整数）→ 抛错，不许静默
    if (!Number.isInteger(boundary) || boundary < 0 || boundary > total
      || (boundary === 0 && total > MIN_EVENTS)) {
      throw new Error( //#FSP:81B58
        `SHELL-BOUNDARY-UNKNOWN id=${shortId(id)} boundary=${boundary} total=${total} nodes=${nodes.length}`
        + '（boundary 必须 = 最终 surface 节点的 min(seq)，不许用 surfaceOp 推断）',
      )
    }
    if (sm._lastProcessedSeq !== total - 1) {
      throw new Error( //#FSP:81C89
        `PACKED-FAIL id=${shortId(id)} at=surface-not-folded last=${sm._lastProcessedSeq} expect=${total - 1}`,
      )
    }
    const startedAt = Date.now()
    let tPacked = Date.now()
    packedProgress(`PACKED-PROGRESS id=${shortId(id)} phase=packed-begin`)
    // ## N-3（2026-12-14）：前缀不再 `log.slice(0, boundary)`（整段数组）；
    // `materializedSetOf` + `ShellSidecar.fromEvents` 都只按下标/长度读取。
    const prefixEvents = boundary > 0
      ? makeLazyEventsView({
        length: boundary,
        label: 'tryPackedShell-prefix',
        // 入参 log 是会话当前内存数组（宿主真身/窗口内事件）→ 纯内存前缀视图。
        backing: 'memory',
        get: (index) => log[index],
      })
      : []
    const materialized = materializedSetOf(prefixEvents, { tailStart: boundary })
    packedProgress(`PACKED-PROGRESS id=${shortId(id)} phase=packed-materialized-done ms=${Date.now() - tPacked} materialized=${materialized.size}`)
    // ## 必须真身的补充（`.107` 阻断缺陷修复，2026-12-08）
    //
    // 前缀壳集合 = `seq < boundary` **减去**下面这些必须真身的 seq。
    // 实测 `c6fe563f` 有 **11 个 surface 节点落在 boundary 之前**（replace 链 /
    // 压缩前节点）——早先只按 `seq < boundary` 一刀切，把它们也壳化了，
    // `PACKED-SURFACE-SHELL shelled=11` 拒绝打开、`.107` 两条消息全发不出。
    const addReal = (seq) => {
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq >= prefixEvents.length) return
      materialized.add(seq)
    }
    for (const seq of nodes) {
      addReal(seq)
      const event = log[seq]
      if (event === null || typeof event !== 'object') continue
      // ② surface 节点的 replace 对（被遮蔽节点整段）
      const op = event.surfaceOp
      if (op !== null && typeof op === 'object' && !Array.isArray(op) && op.op === 'replace'
        && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
        const start = Math.max(0, Math.ceil(op.startSeq))
        const end = Math.min(prefixEvents.length - 1, Math.floor(op.endSeq))
        for (let shadowed = start; shadowed <= end; shadowed += 1) addReal(shadowed)
      }
      // ③ developer/message 的 headerSeq 指向的 header
      const headerSeq = event.data?.headerSeq
      if (typeof headerSeq === 'number') addReal(headerSeq)
      // ③ image/offload 的 targets[].seq
      if (Array.isArray(event.data?.targets)) {
        for (const target of event.data.targets) addReal(target?.seq)
      }
      // ④ tool/result 的 replace 对（assertToolResultRewrite 逐键深等）
      if (event.type === 'tool/result' && op !== null && typeof op === 'object' && !Array.isArray(op)
        && op.op === 'replace' && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
        const start = Math.max(0, Math.ceil(op.startSeq))
        const end = Math.min(prefixEvents.length - 1, Math.floor(op.endSeq))
        for (let shadowed = start; shadowed <= end; shadowed += 1) addReal(shadowed)
      }
    }
    // ## 52228/86cab85f 回归：packed 大前缀载荷路径必须拒绝
    //
    // 判据必须在 **addReal 之后**：surface 节点 / replace 遮蔽段 / headerSeq /
    // image targets / tool-result replace 都会把真身 seq 追加进 materialized，
    // 这些正是 packed 的 payloadSeqs（逐 seq fetchOne 的那批）。只看 materializedSetOf
    // 的初值会漏掉“压缩 replace 遮蔽 0..N”的会话 → 仍放行 → 数千次同步读。
    const PACKED_LARGE_PREFIX_LIMIT = 4096
    if (materialized.size >= PACKED_LARGE_PREFIX_LIMIT) {
      stats.packedSkippedLargePrefix = (stats.packedSkippedLargePrefix ?? 0) + 1
      diag( //#FSP:52228P
        `PACKED-SKIP id=${shortId(id)} reason=prefix-payload-large boundary=${boundary} total=${total} materialized=${materialized.size} limit=${PACKED_LARGE_PREFIX_LIMIT}` //#FSP:82B77
        + ' at=lib/windowed-log.js:tryPackedShell（packed 逐 seq 回读不适用于大前缀，保持真身）',
      )
      return false
    }
    // ⑤ 尾部窗口：`[boundary,total)` 已在 tailEvents 里（真身数组），无需进旁路。
    //
    // `tailEvents` **必须在建 sidecar 之前**：前缀零驻留后，`materialize(seq >= length)`
    // 直接从这份数组给真身引用（否则尾部读会走 SHELL-NEEDS-FETCH，白白读盘）。
    // ## CV-02（2026-12-14）：**不再 `log.slice(boundary)`**
    //
    // 整段 tail 数组（N-boundary 条引用）会被 `fromEvents` / sidecar 长期持有。改为
    // **惰性视图**：只闭包 `{length, get}`，元素仍来自 `log` 本身 —— 不复制、不驻留。
    // 下游只按 `tailEvents.length` 与 `tailEvents[i]` 访问（已知消费点）：
    //   - 尾部完整性扫描（下面 `for index`）→ 走 `get`，O(tail) 只读一次；
    //   - sidecar 建列 / materialize → 按 seq 取值，非整段数组；
    //   - `refreshBoundary` 的 `alignedTail` 需要真数组时才 `materializeRange`（见下）。
    //
    // ## 已根治（2026-12-14）：`packed-shell` 改为**类数组判定**（`isArrayLikeTail`），
    // 视图不再被置 null；`materialize(seq >= boundary)` 仍走零 I/O 引用路径。
    // 因此这里**产出惰性视图**，**不再有全长度真数组**（红线 1）。
    //
    // 若某天因故退化为真数组（例如 `log` 不是可索引对象），走下面的兜底分支并计
    // `tailFallbackArrays`（**应恒 0，但可非零** —— 非 0 即说明有人把尾巴又物化了）。
    let tailEvents
    if (log !== null && typeof log === 'object' && typeof log.length === 'number') {
      // R5-01/02/03：packed tail 改为**可写**覆盖视图（容器仍会 `tail[slot]=` / `push`）。
      tailEvents = makeTailOverlay({
        baseGet: (index) => log[boundary + index],
        baseLength: Math.max(0, log.length - boundary),
        stats,
        label: 'packed-tail',
      })
    } else {
      // 异常路径：`log` 不可索引 → 只能退化为**空数组**（不复制任何事件）。
      stats.tailFallbackArrays = (stats.tailFallbackArrays ?? 0) + 1
      diag( //#FSP:3FFFF1
        `SFP-TAIL-FALLBACK-ARRAY id=${shortId(session?.id)} at=lib/windowed-log.js:tryPackedShell` //#FSP:83525
        + '（log 不可索引 → 退化空数组，绝不整段物化）',
      )
      tailEvents = []
    }
    // ## 尾部完整性不变式（packed 侧）：**只拦「我们自己合成的壳」**
    //
    // 尾部是模型上下文的直接来源（agent-loop 用最近消息构造 prompt）。尾部是壳 →
    // 模型收到空 content → 数据事故，所以这条校验必须留。
    //
    // ⚠️ 但**不能拿 `isSkeletonEvent` 当判据**：`SHELLDECODE-MARK`（历史既有）会给
    // 事件打「最小化」标记，`log.slice(boundary)` 里本来就有这类对象 —— 它们
    // `isSkeletonEvent === true`，却**不是我们本轮壳化的**。用旧判据会在真机上误报
    //（`.107` 终版 A 组：`SHELLDECODE-MARK marked=39814` → 误报 → 自己把窗口化关掉，
    // `PACKED-APPLY` 一次都不打）。
    //
    // 正确判据：**强壳证据里出现 `synthetic-id`** —— 我们合成的壳带
    // `id: skeleton-<seq>`；shellDecode 的最小化事件保留原 id/time，不会命中。
    // **S-06**：`time: 0` 是合法时间（0.3.0 `validation.ts:117-123` 只要求 safe
    // integer），**不再**作为"我们合成的壳"的指纹；合法 0 只计 `timeZeroAccepted`。
    // 只命中弱证据/历史标记 → 只计数 `tailShellWeakMarked`，**不 disable**。
    let tailShellLeaks = 0
    let tailShellWeakMarked = 0
    let firstTailLeakSeq = -1
    for (let index = 0; index < tailEvents.length; index += 1) {
      const event = tailEvents[index]
      if (event === null || typeof event !== 'object') continue
      if (!isSkeletonEvent(event)) continue
      const evidence = shellEvidenceOf(event)
      // S-06：合法 `time: 0` 不再当壳指纹（`synthetic-id` 仍是唯一"合成"指纹）；
      // 只有 `time` 非法（`NaN`/`Infinity`/非数字）时才保留 `time-zero` 的否决力。
      if (evidence.includes('time-zero') && isValidEventTime(event.time)) {
        stats.timeZeroAccepted += 1
      }
      const synthetic = evidence.includes('synthetic-id')
        || (evidence.includes('time-zero') && !isValidEventTime(event.time))
      if (synthetic) {
        if (firstTailLeakSeq < 0) firstTailLeakSeq = boundary + index
        tailShellLeaks += 1
        continue
      }
      tailShellWeakMarked += 1
    }
    if (tailShellWeakMarked > 0) stats.tailShellWeakMarked += tailShellWeakMarked
    if (tailShellLeaks > 0) {
      stats.tailShellLeaks += 1
      diag( //#FSP:83F71
        `[W83F71]  ${WINDOW_TAIL_SHELL_LEAK} id=${shortId(id)} seq=${firstTailLeakSeq}`
        + ` count=${tailShellLeaks} at=lib/windowed-log.js:tryPackedShell`
        + '（packed 尾部出现**合成壳**（synthetic-id，或非法 time）→ 放弃 packed 并禁用窗口化，绝不让模型读壳）',
      )
      windowingDisabled = true
      return false
    }
    // ## 传 `expectedTailLength`（整段尾巴 `total - boundary`）：让 packed-shell 的可失败断言
    // 真的能判（不传只会得到 `SFP-TAIL-ASSERT-SKIPPED`）。
    const sidecar = ShellSidecar.fromEvents(prefixEvents, {
      materialized,
      tailEvents,
      expectedTailLength: Math.max(0, log.length - boundary),
    })
    packedProgress(`PACKED-PROGRESS id=${shortId(id)} phase=packed-columns-done ms=${Date.now() - tPacked} materialized=${materialized.size}`)
    // 视图无整段数组可让出（`length` 不可变）。
    const state = { target: null }
    // ## 前缀真身按需读：**有界多块 LRU**（单块缓存 + 乱序访问 = 抖动 = 80 秒）
    //
    // 真机证据（v17，100,975 事件 / boundary=94,765）：`PACKED-APPLY` 之后
    // `SHELLDECODE-REQUIRE-PHASE … phase=decode ms=1 begin` **80 秒零输出**，
    // 同会话 open 路由只要 1929ms。机制：`requireStoredLog` 要再全扫 20,005 个
    // surface 节点，而节点访问是**乱序**的；只保一块（4096 条）时每次换块都要重读，
    // ≈2 万次磁盘读 → 80 s + 2.7 GB WS。
    //
    // 现在（2026-12-14 终审，红线）：**逐 seq 单点读**（`[seq, seq+1)`）+ **≤64 条事件 LRU**。
    // - 只为**被请求的那一条**读盘，绝不块对齐/读未请求的 seq；
    // - 乱序访问是**消费者**的问题（应按 run 批量请求 / 走 checkpoint），不用块读掩盖；
    // - `release()` 清空 LRU。
    const fetchBlocks = new Map()
    /**
     * 前缀真身在**哪个会话的文件里**（fork 子会话的头号坑）。
     *
     * ## 根因（2026-12-13，iso-fork 实测 56 条 `SHELL-DATA-UNMATERIALIZED`）
     *
     * `fetchOne` 原先一律 `rangeRead(session, lo, hi)` —— `session` 是**子会话**，
     * 而子会话的 `seq < inheritedEventCount` 段在**父会话文件**里（子文件只有自有段）。
     * 于是子会话 `eventAt(2..57)` 走 packed 按需读 → 读子文件 → 空 → fail-closed 抛错。
     * 判据必须与窗口化/写盘同源（`sourceIdOfSeq`）：继承段 → 父 id（`inheritedSources`
     * 里按 seq 记的来源优先，其次 `inheritedEventCount` 之前的段一律按来源账本取）。
     */
    const prefixSourceIdOf = (seq) => {
      const inheritedCount = typeof session?.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
      if (seq >= inheritedCount) return id
      const recorded = inheritedSources instanceof Map ? inheritedSources.get(seq) : undefined
      if (typeof recorded === 'string' && recorded !== '') return recorded
      const mapped = sessionSource.get(id)
      if (typeof mapped === 'string' && mapped !== '') return mapped
      const sourced = sourceIdOfSeq(session, seq)
      return typeof sourced === 'string' && sourced !== '' ? sourced : id
    }
    const fetchOne = (seq) => {
      if (rangeRead === undefined) return undefined
      if (typeof seq !== 'number' || seq < 0 || seq >= total) return undefined
      // ## 单点 LRU（≤64 条）：命中即返回，不再读盘；不存块。
      const cached = fetchBlocks.get(seq)
      if (cached !== undefined) {
        stats.packedFetchHits += 1
        fetchBlocks.delete(seq)
        fetchBlocks.set(seq, cached)
        return cached
      }
      const autoSrc = packedFetchReason === 'other' ? autoBlockFetchSrc() : undefined
      if (packedFetchReason === 'other') noteBlockReadStack(diag, id, seq, seq + 1)
      let slice
      try {
        // 按 **seq 的真实归属**读：继承段读父会话文件（见 `prefixSourceIdOf`）。
        const fetchTargetId = prefixSourceIdOf(seq)
        const fetchTarget = fetchTargetId === id ? session : { id: fetchTargetId }
        // ## 红线：只读**被请求的这一个 seq**（[seq,seq+1)）。不做块对齐、不读未请求的 seq。
        slice = rangeRead(fetchTarget, seq, seq + 1, { src: autoSrc ?? `packed-sparse:${packedFetchReason}` })
      } catch (error) {
        diag( //#FSP:850D0
          `[W850D0]  SFP-PACKED-FETCH-RANGE-FAIL id=${shortId(id)} span=[${seq},${seq + 1})`
          + ` cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:tryPackedShell`,
        )
        return undefined
      }
      if (!Array.isArray(slice) || slice.length === 0) return undefined
      stats.packedFetchBlocks += 1
      stats.packedFetchEvents += slice.length
      stats.sparseReqs = (stats.sparseReqs ?? 0) + 1
      stats.sparseBytes = (stats.sparseBytes ?? 0) + slice.length
      // 单点 API 无批量上下文（容器/消费者逐条 fetch）→ 本路径没有可合并的 run。
      // （原 `sparseRunsCoalesced` 计数已删除：全文件无自增点，恒 0 会误导。）
      const first = slice.find((event) => event !== null && typeof event === 'object' && event.seq === seq) ?? slice[0]
      if (first === undefined || first === null) return undefined
      fetchBlocks.set(seq, first)
      while (fetchBlocks.size > PACKED_FETCH_LRU_EVENTS) {
        const oldest = fetchBlocks.keys().next().value
        if (oldest === undefined) break
        fetchBlocks.delete(oldest)
        stats.packedFetchEvictions += 1
      }
      stats.packedFetchBlockBytes = fetchBlocks.size * 4600
      return first
    }
    let record
    // **同一份**保留集：容器读（`readAt` 先查它）与 `record.keepEvents` 必须共用一个 Map，
    // 否则「边界缩小后改判真身」写进去的真身，容器根本读不到。
    const keepEvents = new Map()
    const container = createHybridContainer({
      store: sidecar,
      prefixEnd: boundary,
      // 第5次复验（并行）：surface 节点 → pin
      surfaceNodes: (Array.isArray(session?.surfaceManager?.nodes) ? session.surfaceManager.nodes : (session?.surfaceManager?.nodes?.length ?? 0)),
      keepEvents,
      tailEvents,
      state,
      fetch: fetchOne,
      // 按需取回的是**真身**（`isPayload`），不该打骨架标记；只有列存自造的骨架才打。
      markPrefix: (seq, event) => (sidecar.isPayload(seq)
        ? event
        : markSkeleton(event, inheritedSources?.get(seq) ?? sourceIdOfSeq(session, seq))),
      onMutate: (kind) => {
        // tail 追加/改写后尾部字节估算必须失效（诊断口径，不是业务缓存）。
        sidecar.tailBytesEstimate = undefined
        stats.compactWrites += 1
        stats.compactInPlaceAppends += 1
        // ## 正确性红线：事件被改写/追加 → 快照缓存与列壳立刻失效
        invalidatePackedSnapshot(record, `mutate:${String(kind)}`)
        // 追加路径**同步**保留集计数：否则下一次快照会把"初值 0 vs 实际条数"误判成前缀改写
        if (record !== undefined && typeof record === 'object') record.keepEventsSize = keepEvents.size
        // **原地追加**：写盘不再把列存整段展开成数组（真机 `COMPACT-DECOMPACT
        // after=array(len=100975)`、WorkingSet +0.4GB 的根因）。只记账 + 打码。
        // ## ② 边界复核**只在这里**（写入路径后一次）
        //
        // `surfaceManager.nodes` 只会在追加/压缩/替换时变化；读出口不再复核（见快照段注释）。
        // 重算仍只读：不重新清槽、不重新 windowing。
        const stForRefresh = stateOf(session) ?? stateOfById(session)
        if (stForRefresh !== undefined) refreshWindowState(session, stForRefresh)
        diag(`PACKED-WRITE id=${shortId(id)}（原地追加，保持列存）`) //#FSP:85E68
      },
      // 容器 `get` 调用者直方图（只读观测；每会话前 50 次，第 50 次打一行）
      onGet: (seq, event) => noteContainerGet(diag, stats, id, seq, event),
    })
    // C-R9-2 接线：sidecar 的 tail 从容器现取；refreshBoundary 收缩时容器 rebasePrefix
    // 换了 tail，sidecar 立即看到同一引用（此前 attachContainer 从未调用，导致边界失配）。
    sidecar.attachContainer(container)
    const resident = sidecar.residentBytes()
    // 双滑窗**分开报**：`columnBytes` = 前缀列存列（零真身驻留，只剩列）；
    // `tailBytes` = 尾部真身（调用方数组持有，不在 sidecar 口径里）。混在一起看不出省在哪。
    const breakdown = typeof sidecar.residentBreakdown === 'function'
      ? sidecar.residentBreakdown()
      : { columnBytes: resident, tailBytes: 0, total: resident }
    record = {
      sessionId: id,
      session,
      store: sidecar,
      container,
      state,
      keepEvents,
      tailEvents,
      prefixLength: boundary,
      /** 上次快照时看到的保留集条数（前缀改写/回填检测用；初值 = 装载时的真实条数）。 */
      keepEventsSize: keepEvents.size,
      inheritedCount: typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0,
      inheritedSources,
      switched: false,
      /**
       * 写盘守卫 `hint.compact.decompact()` 的真实通路（此前 record 上没赋值 → 空调用）。
       * `mode=full`（整份重写 / 批次内容升格）必须真的切换，且要能被验证。
       */
      decompact: () => decompact(record),
      bytes: resident,
      builtMs: Date.now() - startedAt,
      release: () => {
        // 释放块缓冲（多块 LRU；卸载时必须立刻丢）
        fetchBlocks.clear()
        try {
          sidecar.release()
        } catch { /* 释放失败不影响正确性 */ }
        record.tailEvents.length = 0
      },
    }
    // ## 断言必须**全部在改状态之前**（要么全装 + 断言过，要么完全没装过）
    //
    // 以前这里是「先 `session.log = container` + 登记三张表，再抛 PACKED-SURFACE-SHELL /
    // PACKED-DECOMPACT-SHELL」：`prepare` 的 catch 只记账不回滚 → 会话带着**被自己断言
    // 判定为坏**的容器继续返回（`tryCompact`/`tryWindow` 都因 `log` 不是数组而跳过）→
    // 断言被架空、静默数据错误，比原来抛穿更难发现。
    //
    // 现在：断言只用**已建好的** `container`/`sidecar` 计算，通过后才做
    // `installHoleFallback` + 三处赋值 + 三张表登记。install 之后不再有任何抛点。
    // 形状断言：读面（surface 节点）必须是真身，有壳直接失败（不回落）。
    //
    // ## 前缀节点：**按需取**，取不到只计数、不炸开屏
    //
    // 前缀零驻留后 `container[seq]` 对「属于物化集合」的前缀节点会触发
    // `SHELL-NEEDS-FETCH` → 容器内 `readAt` 已按需读回（`fetchOne`）。
    // 若读盘失败/错位（`SHELL-DATA-UNMATERIALIZED`）而该节点在**前缀**里，
    // 这里跳过该节点的断言并计数（开屏唯一硬阻塞不许因取数失败而抛）；
    // 读面节点（`seq >= boundary`）仍必须真身 —— 取不到就照旧抛。
    let shellNodes = 0
    let prefixFetchSkipped = 0
    // ## 不取事件体（2026-12-14）：packed 元数据判据，等价 `surfaceInvariantOf`（wl:9049-9071）。
    //
    // 旧实现逐节点 `container[seq]`：前缀节点会触发 `readAt` → `fetchOne` → 2 万次单点读。
    // 现在前缀只看「keepEvents 命中 / isPayload 可在盘上取回 / 是否尾部」，**零正文读**；
    // 尾部直接读 `tailEvents`（内存覆盖视图，base 是 log），同样不读盘。
    // 仅当元数据不可用（防御分支）才回退 `container[seq]` 并计 `prepareNodeBodyReads`（可失败）。
    const packedMetaUsable = keepEvents instanceof Map
      && typeof sidecar?.isPayload === 'function'
    for (const seq of nodes) {
      const seqNum = typeof seq === 'number' ? seq : seq?.seq
      if (typeof seqNum !== 'number' || seqNum < 0 || seqNum >= total) { shellNodes += 1; continue }
      if (seqNum >= boundary) {
        const tailEvent = tailEvents[seqNum - boundary]
        if (tailEvent === undefined || tailEvent === null || isSkeletonEvent(tailEvent)) shellNodes += 1
        continue
      }
      if (!packedMetaUsable) {
        stats.prepareNodeBodyReads = (stats.prepareNodeBodyReads ?? 0) + 1
        let fallback
        try { fallback = container[seqNum] } catch { fallback = undefined }
        if (fallback === undefined || fallback === null || isSkeletonEvent(fallback)) shellNodes += 1
        continue
      }
      const kept = keepEvents.has(seqNum)
      let materialized = false
      try { materialized = sidecar.isPayload(seqNum) === true } catch { materialized = false }
      if (!kept && !materialized) shellNodes += 1
    }
    if (prefixFetchSkipped > 0) {
      stats.packedPrefixFetchSkipped += prefixFetchSkipped
      diag( //#FSP:872F0
        `[W872F0]  ${PACKED_PREFIX_FETCH_SKIPPED} id=${shortId(id)}`
        + ` count=${prefixFetchSkipped} nodes=${nodes.length}`
        + ' at=lib/windowed-log.js:tryPackedShell（前缀节点按需取失败 → 跳过该节点断言，不炸开屏）',
      )
    }
    if (shellNodes > 0) {
      throw new Error(`PACKED-SURFACE-SHELL id=${shortId(id)} nodes=${nodes.length} shelled=${shellNodes}`) //#FSP:87433
    }
    // ## 原「物化行强证据」断言已删除（`isRow` 现在**恒 false**）
    //
    // 前缀零驻留后，`sidecar.rows` 不再存在、`isRow(seq)` 恒 false，旧循环
    //（`isRow(seq) !== true → continue`）**恒空转**，留着只会误导。物化行本身也不再
    // 从旁路“整段物化进 log”：前缀真身一律走 `materializeFrom(seq, readFn)` 按需读，
    // 并由它做**形状校验**（seq/type 错位、读不到 → `SHELL-DATA-UNMATERIALIZED`，
    // fail-closed）。因此这里不再需要按行做证据复查。
    const sessionProto = Object.getPrototypeOf(session)
    if (!installHoleFallback(sessionProto)) {
      throw new Error(`PACKED-FALLBACK-PATCH-FAILED id=${shortId(id)}（不能在没有出口补丁时换 log）`) //#FSP:8775A
    }
    // ---- 以下**不可回退点**：断言已全部通过，这里的赋值/登记不会再抛 ----
    // ## eager 失效包装（正确性红线：写完**立刻**失效，不等下一次快照）
    //
    // 容器的 `writeIndex` 对**前缀** seq 只把真身收进保留集（`keepEvents`），不触发
    // `onMutate`（那是"追加/长度变更"钩子）。所以这里套一层只读透明 Proxy：
    // `set`/`defineProperty` 落到容器之后，**立即** `markColumnsStale` + 清快照缓存。
    // 其它所有 trap 原样转发（`length`/迭代器/`realAt`/`compactStats` 等行为不变）。
    const eagerLog = new Proxy(container, {
      set(target, property, value) {
        const ok = Reflect.set(target, property, value)
        if (ok && canonicalArrayIndex(property) !== undefined) {
          const seq = Number(property)
          // 用**实时**边界（`record.prefixLength`，refreshBoundary 会改它），
          // 不用 install 时刻的闭包 `boundary`（两者会分叉 → 用旧边界必然误判一段）。
          if (seq < record.prefixLength) {
            stats.eagerStaleHits += 1
            // 真的改写既有前缀事件 → 立即置 stale（不等下一次快照）
            invalidatePackedSnapshot(record, 'prefix-rewrite', { staleColumns: true })
            record.keepEventsSize = keepEvents.size
          } else {
            stats.eagerStaleMisses += 1
          }
        }
        return ok
      },
      defineProperty(target, property, descriptor) {
        const ok = Reflect.defineProperty(target, property, descriptor)
        if (ok && canonicalArrayIndex(property) !== undefined) {
          const seq = Number(property)
          if (seq < record.prefixLength) {
            stats.eagerStaleHits += 1
            invalidatePackedSnapshot(record, 'prefix-define', { staleColumns: true })
            record.keepEventsSize = keepEvents.size
          } else {
            stats.eagerStaleMisses += 1
          }
        }
        return ok
      },
    })
    session.log = eagerLog
    installSurfaceLog(session, eagerLog, 'install-packed')
    session.eventsSnapshot = undefined
    registerCompactRecord(record, container)
    rememberSessionById(session)
    packedProgress(`PACKED-PROGRESS id=${shortId(id)} phase=packed-install-done ms=${Date.now() - tPacked}`)
    compactRecords.add(session)
    compactSessionRecords.add(record)
    // P0-3 stage 1：data 层壳化（失败 fail-open，不改 data）
    try {
      if (installPackedDataShell(session, record, { boundary, total, fetchSeq: fetchOne, originalLog: log, stats, diag })) {
        record.dataShell = true
      } else {
        stats.dataShellSkipped = (stats.dataShellSkipped ?? 0) + 1
      }
    } catch (error) {
      stats.dataShellFailures = (stats.dataShellFailures ?? 0) + 1
      diag(`SFP-DATA-SHELL-FAIL id=${shortId(id)} cause=${String(error?.message ?? error).slice(0, 200)}`) //#FSP:88308
    }
    // 驻留 LRU：同 compact 路径（新接管 → touch + 超限降档最久未用的非可见会话）
    touchResident(id)
    enforceResidentCap(id)
    const cold = Math.max(1, boundary - materialized.size)
    stats.compacted += 1
    stats.compactPrefixEvents += cold
    stats.packedApplied += 1
    diag( //#FSP:884B9
      `PACKED-APPLY id=${shortId(id)} total=${total} boundary=${boundary}`
      + ` materialized=${materialized.size} tail=${tailEvents.length}`
      + ` column=${(breakdown.columnBytes / 1048576).toFixed(2)}MB/${(breakdown.columnBytes / cold).toFixed(1)}B per cold ev`
      + ` tailBytes=${(breakdown.tailBytes / 1048576).toFixed(2)}MB`
      + ` build=${Date.now() - startedAt}ms`,
    )
    packedProgress(`PACKED-PROGRESS id=${shortId(id)} phase=packed-end ms=${Date.now() - tPacked} total=${total} boundary=${boundary}`)
    return true
  }

  /** replaceVisible 已把 shared.target 换成 bound 真数组：直接完成 record 生命周期切换，不再复制。 */
  /** 克隆事件并重绑 seq（保留描述符/冻结/惰性 getter）；不修改共享真身对象。 */
  function rebindEventSeq(event, seq) {
    if (event === null || typeof event !== 'object' || event.seq === seq) return event
    const clone = Object.create(Object.getPrototypeOf(event))
    const descriptors = Object.getOwnPropertyDescriptors(event)
    descriptors.seq = { ...(descriptors.seq ?? { enumerable: true }), value: seq }
    Object.defineProperties(clone, descriptors)
    if (Object.isFrozen(event)) Object.freeze(clone)
    return clone
  }

  /** 未解析有损事件：克隆+data.__sfpShell，保证冻结/只读 data 也能打上 clone-safe 强证据。 */
  function markUnresolvedShell(event, sourceId) {
    const clone = Object.create(Object.getPrototypeOf(event))
    const descriptors = Object.getOwnPropertyDescriptors(event)
    const data = event.data
    if (data !== null && typeof data === 'object') {
      const markedData = { ...data }
      Object.defineProperty(markedData, SHELL_MARKER_FIELD, { value: true, enumerable: true, configurable: true, writable: true })
      if (descriptors.data !== undefined) descriptors.data = { ...descriptors.data, value: markedData }
      else descriptors.data = { value: markedData, enumerable: true, configurable: true, writable: true }
    }
    Object.defineProperties(clone, descriptors)
    markSkeleton(clone, typeof sourceId === 'string' ? sourceId : undefined)
    if (Object.isFrozen(event)) Object.freeze(clone)
    return clone
  }

  function switchInPlaceToTarget(record) {
    if (record === null || typeof record !== 'object' || record.switched === true) return false
    const target = record.state?.target
    if (!Array.isArray(target)) return false
    const session = record.session
    const container = record.container
    if (container === undefined || container === null) return false
    const total = container.length
    const previousLog = session.log
    // replaceVisible 的 bound 来自 readAt，可能是列存有损物化。切换前逐条按
    // isGenuineEvent 校验；惰性 getter 先触发一次 materialize；仍不真则显式
    // markSkeleton（写盘守卫可识别），绝不把裸空正文当真身交给宿主。
    let unresolved = 0
    let resolvedFromOriginal = 0
    const oldPrefixLength = typeof record.prefixLength === 'number' ? record.prefixLength : 0
    for (let seq = 0; seq < target.length; seq += 1) {
      const event = target[seq]
      if (event !== null && typeof event === 'object' && isGenuineEvent(event, record)) continue
      // 有损搬位事件带原 seq：必须按 originalSeq 解析，不能用新下标回盘。
      const originalSeq = event?.[INPLACE_ORIGINAL_SEQ]
      const needsReal = event?.[INPLACE_NEEDS_REAL] === true
      if (Number.isSafeInteger(originalSeq)) {
        // 强制走磁盘通道：container 已是 target，store 可能是同一 lossy 物化。
        let real
        try {
          real = compactRealEventOf({ ...record, container: undefined, store: undefined }, originalSeq, [])
        } catch { real = undefined }
        if (real !== undefined && isGenuineEvent(real, record)) {
          // 盘上真身的 seq 是 originalSeq；target 下标是重排后的新 seq，必须重绑。
          target[seq] = rebindEventSeq(real, seq)
          resolvedFromOriginal += 1
          continue
        }
      }
      // 未搬位但位于旧前缀的有损事件：源 seq 就是当前下标，按磁盘解析后重绑。
      if (!Number.isSafeInteger(originalSeq) && seq < oldPrefixLength) {
        let realAtSame
        try {
          realAtSame = compactRealEventOf({ ...record, container: undefined, store: undefined }, seq, [])
        } catch { realAtSame = undefined }
        if (realAtSame !== undefined && isGenuineEvent(realAtSame, record)) {
          target[seq] = rebindEventSeq(realAtSame, seq)
          resolvedFromOriginal += 1
          continue
        }
      }
      if (!needsReal) {
        try { void event.data } catch { /* lazy getter failed */ }
        if (isGenuineEvent(event, record)) continue
      }
      unresolved += 1
      try {
        if (event !== null && typeof event === 'object') {
          target[seq] = markUnresolvedShell(event, record.sessionId)
        }
      } catch { /* 标记失败也计数；写守卫仍按形状/其他判据 */ }
    }
    stats.compactInPlaceUnresolved = (stats.compactInPlaceUnresolved ?? 0) + unresolved
    stats.compactInPlaceResolvedOriginal = (stats.compactInPlaceResolvedOriginal ?? 0) + resolvedFromOriginal
    record.state.target = target
    session.log = target
    const smNow = session.surfaceManager
    if (smNow !== null && smNow !== undefined && typeof smNow === 'object') {
      if (smNow.log === previousLog || smNow.log === container || smNow.log === record.container) smNow.log = target
    }
    record.prefixLength = 0
    record.keepEventsSize = 0
    session.eventsSnapshot = undefined
    record.switched = true
    unregisterCompactRecord(record)
    record.container = undefined
    try { restoreDataShell(session?.data, target) } catch { /* restore 失败不阻断 */ }
    forgetConfirmedSeqs(record)
    try { record.release?.() } catch { /* release 失败不影响正确性 */ }
    const nowRecord = compactRecordOfSession(session)
    const byIdRecord = compactRecordById(session)
    if (byIdRecord !== undefined && byIdRecord !== record) {
      stats.registerStaleRecordSkips += 1
    } else if (nowRecord !== undefined && nowRecord !== record) {
      stats.registerStaleRecordSkips += 1
    } else {
      registerCompactRecord(record, undefined)
    }
    snapshotCache.delete(record.sessionId)
    retireLazyBatches(record.sessionId)
    stats.compactInPlaceSwitches = (stats.compactInPlaceSwitches ?? 0) + 1
    diag(`COMPACT-INPLACE-SWITCH id=${shortId(record.sessionId)} total=${total}` //#FSP:89E47
      + ' at=lib/windowed-log.js:switchInPlaceToTarget（record 已 switched，container/store 释放）')
    return true
  }

  function decompact(record) {
    if (record === null || typeof record !== 'object') return
    if (record.switched === true) return
    const startedAt = Date.now()
    const session = record.session
    const container = record.container
    if (container === undefined || container === null) return
    const total = container.length
    const out = new Array(total)
    let decompactLazy = 0
    let decompactUnavailable = 0
    for (let seq = 0; seq < total; seq += 1) {
      // 容器槽位可能是壳/有损副本；decompact 后宿主会**直接** `session.log[seq]` 读，
      // 所以这里必须给真身或安全惰性事件，不能把壳原样塞进真数组。
      let event = container[seq]
      if (!isGenuineEvent(event, record)) {
        let real
        try { real = compactRealEventOf(record, seq, []) } catch { real = undefined }
        if (real !== undefined && isGenuineEvent(real, record)) {
          event = real
        } else {
          const lazy = compactLazyOf(record, seq)
          if (lazy !== undefined) {
            event = lazy
            decompactLazy += 1
          } else {
            decompactUnavailable += 1
          }
        }
      }
      out[seq] = event
    }
    stats.decompactLazyEvents = (stats.decompactLazyEvents ?? 0) + decompactLazy
    stats.decompactUnavailable = (stats.decompactUnavailable ?? 0) + decompactUnavailable
    // 先把目标数组交给容器（`push` 正在穿过它时也要落到这份数组上），
    // 再改 `session.log`：两步之间不能让任何路径读到旧状态。
    record.state.target = out
    session.log = out
    // ## W7：回写宿主的私有字段前**必须身份比对**
    //
    // `surfaceManager.log` 是宿主私有字段（`surface.ts` 的 `_processDelta` 直接读它）。
    // 早先无条件写：热重载 / 迟到的 `decompact`（旧实例）会把新实例已经切过去的
    // `sm.log` 指回**旧数组** → 宿主读旧数组 → 投影与派生态分叉。
    // 现在只有"当前 `sm.log` 仍是本 record 装的容器"时才回写；否则不动并计数。
    const smNow = session.surfaceManager
    if (smNow !== null && smNow !== undefined && typeof smNow === 'object') {
      const installedByUs = smNow.log === record.container || smNow.log === session.log
      if (installedByUs) smNow.log = out
      else {
        stats.surfaceLogForeignSkip = (stats.surfaceLogForeignSkip ?? 0) + 1
        diag( //#FSP:8A8BF
          `SFP-SURFACE-LOG-FOREIGN-SKIP id=${shortId(session?.id)} at=lib/windowed-log.js:decompact`
          + '（sm.log 已被别的实例/通道接管 → 不回写，避免把宿主导回旧数组）',
        )
      }
    }
    session.eventsSnapshot = undefined
    record.switched = true
    // ## B-R8-1：**先注销再清 container**
    //
    // `compact-view.unregisterCompactRecord` 靠 `record.container` 去找要删的
    // `CONTAINERS` 条目；早先先置 `undefined` 再注销 → container→旧 record 映射
    // **永久泄漏**，陈旧 container 仍能查到已 release 的死 record（写盘判据/诊断误判）。
    const originalContainer = record.container
    unregisterCompactRecord(record)
    if (originalContainer !== null && typeof originalContainer === 'object') {
      let still = false
      try {
        const mapped = compactRecordOfSession(session)
        still = mapped !== undefined && mapped !== record && mapped.container === originalContainer
      } catch { still = false }
      if (still) {
        stats.containerLeakGuards += 1
        diag( //#FSP:8AD21
          `SFP-CONTAINER-LEAK-GUARD container=object id=${shortId(record.sessionId)}`
          + ' at=lib/windowed-log.js:decompact（注销后仍有 container→record 映射）',
        )
      }
    }
    record.container = undefined
    // 批 3：decompact 生成真数组 out → 还原 data shell（data.events=out，恢复原方法）。
    try { restoreDataShell(session?.data, out) } catch { /* restore 失败不阻断 decompact */ }
    // ## A#1：切换表示（列存/容器 → 真数组）→ 确认记忆作废
    //
    // 切换后 `session.log` 是真数组，读面不再走 `compactSnapshot` 的 per-record 记忆；
    // 而前缀内容此后可能被原地改写（压缩/回填），旧"盘上也是空"的结论不能带过去。
    forgetConfirmedSeqs(record)
    const before = { prefix: record.prefixLength, tail: record.tailEvents.length }
    try {
      record.release?.()
    } catch {
      /* 释放失败不影响正确性 */
    }
    diag( //#FSP:8B107
      `COMPACT-DECOMPACT id=${shortId(record.sessionId)}`
      + ` before=compact(prefix=${before.prefix},tail=${before.tail},total=${total})`
      + ` after=array(len=${out.length}) cost=${Date.now() - startedAt}ms`
      + '（对齐 surfaceManager.log，后续写入与未接入时逐字节相同）',
    )
    // 切换后列存容器不再是 `session.log`：容器身份表可以让位了。
    // **记录本身保留**（写盘守卫还要按 prefixLength 回盘）。
    // ## B-R8-2：登记**原对象**，禁止浅拷贝
    //
    // `{...record}` 会把 `prefixLength`/`keepEventsSize` 复制成**快照值**：之后
    // `refreshBoundary` 改原对象 → BY_ID 副本永久陈旧 → `compactWriteHint` 的区间
    // 判据漏判/误判；且 `stop()` 注销原对象时 `BY_ID.get(id) === record` 为 false →
    // 新条目残留（热重载泄漏）。登记原对象后两处都同源。
    // ## B-R9-1：重新登记必须**条件化**，绝不覆盖更新的 record
    //
    // `unregisterCompactRecord` 只在 `BY_ID.get(id) === record` 时删；若期间该会话
    // 已被**新 record** 接管（re-adopt / 热重载 / 二次 compact），旧 record 的
    // unregister 什么都没删，紧接着无条件 `BY_ID.set(id, record)` 就会用**旧
    // （switched、store 已 release）record 覆盖新 record** → 写盘判据拿到
    // `store===undefined` 的旧 record → `isPlaceholderSeq` 恒 false、`prefixLength`
    // 陈旧 → **漏判占位（放行方向，写坏）**。
    const nowRecord = compactRecordOfSession(session)
    // ## B-R10-3：**按 id** 的第二重检查（对象身份不够）
    //
    // 同一会话 id 被重新打开成**新 Session 实例**时，`SESSIONS.get(旧session)` 已在
    // unregister 时删除 → `nowRecord === undefined` → 旧（switched、store 已 release）
    // record 会覆盖 `BY_ID` 里的新 record → 写盘判据拿到陈旧 `prefixLength`、
    // `isPlaceholderSeq` 恒 false → **漏判占位（放行方向，写坏）**。
    const byIdRecord = compactRecordById(session)
    const staleById = byIdRecord !== undefined && byIdRecord !== record
    if (staleById) {
      stats.registerStaleRecordSkips += 1
      diag( //#FSP:8B9E7
        `SFP-REGISTER-STALE-RECORD id=${shortId(record.sessionId)} reason=by-id`
        + ' at=lib/windowed-log.js:decompact（BY_ID 已有同 id 的新 record → 拒绝覆盖）',
      )
    } else if (nowRecord !== undefined && nowRecord !== record) {
      stats.registerStaleRecordSkips += 1
      diag( //#FSP:8BB2B
        `SFP-REGISTER-STALE-RECORD id=${shortId(record.sessionId)}`
        + ' at=lib/windowed-log.js:decompact（BY_ID 已被新 record 接管 → 拒绝覆盖）',
      )
    } else {
      registerCompactRecord(record, undefined)
    }
    // ## B-R8-5：切换前的快照缓存 / 惰性批次必须作废
    //
    // 否则切换后仍有调用方走 `snapshotCache` → 拿到**切换前的有损快照**（旧 total/骨架）。
    snapshotCache.delete(record.sessionId)
    retireLazyBatches(record.sessionId)
    stats.decompactClearedCaches += 1
  }

  const originalPrepare = proto.prepare

  /**
   * 若 seed 里含骨架事件，按 seq 从磁盘回盘真身。
   *
   * ## 为什么必须在 prepare 入口做（数据安全硬线）
   *
   * 宿主 `SessionStore.fork()`(dsh-session:2097)：
   *
   *     fork → liveSource.snapshotEvents() → buildForkSeed(events)
   *          → create(seed) → prepare(seed) → persistBatch/materialize
   *
   * `snapshotEvents()` 在窗口化下返回骨架。如果原样当 seed，
   * **子会话文件里写的就是骨架** —— 正文永久丢失，不可逆。
   *
   * `dsh-subagent-fork-in-process:22`（`parent.session.snapshotEvents()`）
   * 走的是同一条路。
   *
   * ## 代价
   *
   * 只有真的 fork 一个**窗口化过**的会话才会走到这里（一次性解压整份日志，
   * 实测 65 MB 会话约 2.6~6 秒）。这是必须付的：宁可慢，不可写坏数据。
   * 没有 rangeRead 注入时保守返回 `undefined` 表示「无法修复」，
   * 由调用方决定回滚——**绝不把骨架当种子用**。
   *
   * @param {readonly object[]} seed - prepare 收到的种子。
   * @returns {readonly object[] | undefined} 修复后的种子；无需修复时原样返回。
   */
  /**
   * 本批请求的 seq 里有多少条没在 `bySeq` 里拿到（收窄读的完整性校验）。
   *
   * 
ange-reader 收窄后可能只返回区间内**已解压帧**的那部分（缺尾部），
   * 早先不校验就把这部分当真身，等于把半份数据写盘。
   *
   * @param {Map<number, object>} bySeq - seq → 真身。
   * @param {Iterable<number>} seqs - 本批请求的 seq。
   * @returns {number} 缺失条数。
   */
  function missingCountOf(bySeq, seqs) {
    let missing = 0
    for (const seq of seqs) if (!bySeq.has(seq)) missing += 1
    return missing
  }

  function rehydrateSeed(seed) {
    if (!Array.isArray(seed) || seed.length === 0) return seed
    // 先分类：有骨架吗？有骨架但没有来源标记吗？
    //
    // `无来源标记` 与 `没有骨架` 必须区分开（lead 指出）：前者是**无法修复**的
    // 严重情形（标记在拷贝/重组中丢了），静默跳过只会让后面的
    // 「仍有 N 条补不到真身」看不出原因。所以单独计数并打专属告警。
    //
    // ## 克隆过的骨架也要认出来（persistence 实测）
    //
    // `isSkeletonEvent` 靠 WeakSet，**不跨 `structuredClone` / spread / JSON 往返**。
    // 克隆体没有标记，于是早先这里判「无骨架」直接放行，把克隆骨架当种子用。
    // 靠下游 write-guard 兜住是不该依赖的结构（它一旦出问题就是不可逆损坏）。
    //
    // 所以这里也认合成 id `skeleton-<seq>`：那是唯一跨克隆存活的骨架特征。
    // 但克隆体也**丢了来源标记**（WeakMap 同样不过拷贝边界），因此无法定位磁盘
    // 文件——只能整体拒绝，绝不能当种子用。
    let hasSkeleton = false
    let noSource = 0
    let clonedOnly = 0
    // ## issue #10.1②：`packed` 前缀壳也必须算「骨架」
    //
    // `packed` 容器合成的壳带 `data.__sfpShell === true`（`freezeShellData`），这是
    // `shellEvidenceOf` 的**强证据** `shell-marker`。它**不一定**在 `SKELETONS` WeakSet 里：
    // `materialize`/`shellAt` 出口只调 `restoreShellMarker`（`applyShellMarker` + 可选
    // `markSkeleton`），所以存活的壳可能既不是 skeleton、也没有来源标记。
    // 旧实现只认 `isSkeletonEvent`/`hasSyntheticId` → `hasSkeleton=false` → 原样放行 →
    // 壳被当 seed 落盘（`fork` 在 `enabled:false, packedShell:true` 下必踩）。
    let packedShell = 0
    for (const event of seed) {
      if (isSkeletonEvent(event)) {
        hasSkeleton = true
        if (skeletonSourceOf(event) === undefined) noSource += 1
        continue
      }
      if (isShellMarked(event) || shellEvidenceOf(event).some(isStrongShellEvidence)) {
        // 进程内 `WeakSet` 标记（已知是本进程造的壳）或强证据（`__sfpShell` / 合成 id）。
        hasSkeleton = true
        packedShell += 1
        if (skeletonSourceOf(event) === undefined) noSource += 1
        continue
      }
      // 没有标记但带合成 id → 克隆过的骨架（来源必然也丢了）。
      if (hasSyntheticId(event)) {
        hasSkeleton = true
        clonedOnly += 1
        continue
      }
      // 壳形状判据（looksLikeShellPayload）不在这里用：它会把「合法空正文事件」也算成骨架，
      // 导致 prepare 直接拒绝（实测：整个 probe-open 报 rehydrate failed）。
      // 它只留给「写前/写后的出口断言」使用。
    }
    // 没有骨架：正常的冷读路径，原样返回（零开销）。
    if (!hasSkeleton) return seed
    if (clonedOnly > 0) {
      stats.seedNoSource += clonedOnly
      diag( //#FSP:8D0D9
        `WINDOW-SEED-CLONED ${clonedOnly} 条骨架被克隆过（合成 id 仍在，标记已丢）`
        + '（无法定位磁盘文件，拒绝当种子用）',
      )
      stats.seedUnfixed += 1
      return undefined
    }
    if (noSource > 0) {
      stats.seedNoSource += noSource
      diag( //#FSP:8D218
        `WINDOW-SEED-NO-SOURCE ${noSource} 条骨架缺来源标记`
        + `（标记在拷贝/重建中丢失，无法定位磁盘文件）`,
      )
      // 有缺标记的就整体拒绝：残缺修复等于写坏数据。
      stats.seedUnfixed += 1
      return undefined
    }
    if (rangeRead === undefined) {
      stats.seedUnfixed += 1
      diag('WINDOW-SEED-SKELETON 种子含骨架但未注入区间读取（拒绝把骨架当种子，返回 undefined）') //#FSP:8D392
      return undefined
    }
    const startedAt = Date.now()
    const total = seed.length
    // ## 必须**按来源分组**回盘（缺陷 D 第二层，lead 指出）
    //
    // fork 出来的会话是混合日志：继承段（`seq < inheritedEventCount`）在**父**
    // 文件里，自有段在本文件里。所以同一份 seed 里的骨架可能指向**多个**会话 id。
    //
    // 早先只取第一条骨架的 sourceId，然后 `[0,total)` 整段用它：
    //   - 孙会话（fork 的 fork）第一条骨架是**祖父** id，
    //     但 `[0,total)` 包含子会话自有事件，那些 seq 在祖父文件里不存在
    //   - → `missing > 0` → 返回 undefined → **孙会话 fork 直接失败**
    //
    // 现在按 sourceId 分组，每组只读自己的区间，再按 seq 合并。
    // 顺带把「整份 `[0,total)` 一次解压」优化成「只读真正需要的区间」。
    //
    // issue #10.1②：判据与上面的分类**完全一致**（骨架 / packed 壳标记 / 强证据）。
    // 只认 `isSkeletonEvent` 会把 packed 壳漏出分组 → `missing = 条数` → 整份拒绝
    // （方向是安全的，但 fork 100% 失败）。这里补上同类判据，壳才能真正被回补掉。
    const bySource = new Map()
    for (const event of seed) {
      if (!isSkeletonEvent(event)
        && event?.[SHELL_SOURCE] === undefined
        && !isShellMarked(event)
        && !shellEvidenceOf(event).some(isStrongShellEvidence)) continue
      const id = shellSourceOfEvent(event)
      if (id === undefined || typeof event.seq !== 'number') continue
      const bucket = bySource.get(id)
      if (bucket === undefined) bySource.set(id, [event.seq])
      else bucket.push(event.seq)
    }
    if (bySource.size === 0) return undefined
    const bySeq = new Map()
    /**
     * 本次回盘**读失败**的来源会话 id（区间读异常 / 读回为空）。
     *
     * ## 为什么必须在本作用域声明
     *
     * 早先这里只在 `rehydrateForWrite` 里声明了同名 `Set`，`rehydrateSeed` 却直接
     * `failedSources.add(id)` —— 那是**自由变量**：走到「区间读异常 / 读回为空」
     * 分支必抛 `ReferenceError`，表现为崩溃而不是设计好的硬拒。
     * 现在在本作用域声明并接线（见下方 `failedSources.size > 0` 的显式拒绝）。
     */
    const failedSources = new Set()
    for (const [id, seqs] of bySource) {
      // 只读本批骨架 seq 的**最小覆盖区间**（多段合并；绝不 0..MAX 整份读）。
      const runs = boundedRuns(seqs)
      const real = []
      let readErr = null
      for (const [lo, hi] of runs) {
        try {
          const part = rangeRead({ id }, lo, hi + 1, { src: 'rehydrate-range' })
          if (Array.isArray(part)) {
            // P0-1：读回**少于请求条数** = 索引收窄/半写帧的直接证据（后续空读不可信）
            noteRangeShort(id, hi - lo + 1, part.length)
            real.push(...part)
          }
        } catch (error) { readErr = error; break }
      }
      diag(`WRITEPATH-RANGE lo=${runs[0]?.[0] ?? -1} hi=${runs[runs.length - 1]?.[1] ?? -1} reads=${runs.length} src=${shortId(id)} fallback=1`) //#FSP:8E045
      if (readErr !== null) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 区间读异常 id=${shortId(id)} ${String(readErr)}`) //#FSP:8E141
        continue
      }
      if (real.length === 0) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 区间读为空 id=${shortId(id)}`) //#FSP:8E21F
        continue
      }
      for (const event of real) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
    }
    if (failedSources.size > 0) {
      // 有来源读失败 → **显式拒绝**（不猜、不跳过、不把骨架当种子）。
      // 这条分支以前是 `ReferenceError` 崩溃点，现在是可解释的硬拒。
      stats.seedUnfixed += 1
      diag( //#FSP:8E401
        `WINDOW-SEED-SOURCE-FAILED sources=${bySource.size} failedSources=${failedSources.size}`
        + ` ids=${[...failedSources].map((failed) => shortId(failed)).join(',')}`
        + '（来源区间读失败/读空，拒绝把骨架当种子）',
      )
      return undefined
    }
    // 骨架以外的事件（真实事件）优先原样保留；骨架换成回盘真身。
    const fixed = new Array(total)
    let replaced = 0
    let missing = 0
    for (let index = 0; index < total; index++) {
      const event = seed[index]
      // ## issue #10.1②：**凡认作骨架的都必须替换**（与上面的分类同口径）
      //
      // 旧实现只替换 `isSkeletonEvent` —— 一条既没进 `SKELETONS` 又没来源的 packed 壳会
      // 原样留在 seed 里（`missing` 也数不到它），于是「回补成功」的 seed 里仍混着壳。
      // 现在：骨架 / `SHELL_MARKS` 标记 / 强证据任一命中 ⇒ 必须换真身，换不到就拒。
      const shellish = isSkeletonEvent(event)
        || isShellMarked(event)
        || shellEvidenceOf(event).some(isStrongShellEvidence)
      if (!shellish) { fixed[index] = event; continue }
      const hit = bySeq.get(event.seq)
      if (hit === undefined) { fixed[index] = event; missing += 1; continue }
      fixed[index] = hit
      replaced += 1
    }
    if (missing > 0) {
      stats.seedUnfixed += 1
      diag( //#FSP:8E99B
        `WINDOW-SEED-SKELETON 仍有 ${missing} 条补不到真身 sources=${bySource.size}`
        + ` failedSources=${failedSources.size}`
        + ` replaced=${replaced}（拒绝把骨架当种子，返回 undefined）`,
      )
      return undefined
    }
    stats.seedRehydrated += 1
    diag( //#FSP:8EAD7
      `WINDOW-SEED-REHYDRATE sources=${bySource.size} events=${total}`
      + ` replaced=${replaced} cost=${Date.now() - startedAt}ms`,
    )
    return fixed
  }

  /**
   * 写盘前把一批事件里的骨架回盘成真身（GAP 1）。
   *
   * ## 为什么要单独一个入口（persistence 实测）
   *
   * 写盘有**两条**路，`prepare` 只覆盖其中一条：
   *
   * | 写盘路径 | 经 prepare？ | 谁 |
   * |---|---|---|
   * | `create(seed)` / `fork()` / subagent fork | **是** | 被 `rehydrateSeed` 拦住 |
   * | `persistBatch` / `materialize` | **否** | `agent-loop:1676 appendUnstoredSuffix` |
   *
   * 后者拿 `session.snapshotEvents(storedCount)` 切片直接 `handle.append()`。
   * 当前宿主实现下该切片只含尾部窗新事件（`storedCount` 在 restore 时等于当时
   * 总数，之后只追加），**实测不可达**；但这条依赖是隐式的，
   * 一旦宿主改动就变成「静默空正文落盘」——persistence 已证实这种损坏
   * **重读时零报错**，无法事后发现。
   *
   * 所以提供显式修复入口，由 `index.js` 接到 `persistBatch`/`materialize` 上。
   * 规则与 `write-guard` 一致：**宁可少写一条，不可写坏一条**——补不到真身就丢弃并告警。
   *
   * @param {string} sessionId - 会话 id（骨架缺来源标记时的兜底）。
   * @param {readonly object[]} events - 待写事件。
   * @returns {{ events: readonly object[], repaired: number, dropped: number } | undefined}
   *   结果；无骨架时原样返回 `{events, repaired:0, dropped:0}`；
   *   有骨架但无法回盘（未注入 rangeRead）时返回 `undefined`（调用方应整批拒绝）。
   */
  /**
   * 首次写入触发的**永久退出窗口化**（治本）。
   *
   * ## 为什么不能「每次写入都回盘」
   *
   * 治标版（`rehydrateForWrite` 的 T1/T2）能保证写成功，但宿主
   * `materialize()` / `persistBatch()` 会带着**整条 log** 调写盘：窗口化会话的
   * 冷区全是骨架 → 每一批写入（每次发消息）都要把整段历史回盘一次。10 万条会话
   * 上就是每次消息几秒 CPU + 几百 MB 瞬时分配，且**永不收敛**。
   *
   * ## 现在怎么做
   *
   * 一旦某批待写事件里出现骨架，就判定「这个会话已经进入写路径，窗口化对它不再
   * 安全也不再有意义」：
   *
   * 1. 按来源（fork 子会话的继承段在父文件）**整份读**一次；
   * 2. 把真身**就地写回 `session.log` 的槽位**（替换骨架），`seq`/`surfaceOp`/
   *    `sourceEventSeqs` 全部来自磁盘真身，稠密契约不变；
   * 3. 冷区校验无骨架、无空洞后，**摘掉窗口状态**（`st = undefined`），此后
   *    `eventAt` / `snapshotEvents` / `prepare` 全部回到宿主原生实现；
   * 4. 打 `WINDOW-WRITE-EXIT`。此后写盘走「批次里没有骨架」的快速路径，**零回盘**。
   *
   * 有任何一个 seq 补不到 → **不退出**（冷区留着），返回 `< 0`，由调用方回退到
   * 原有 T1/T2 兜底 + `WINDOW-WRITE-REFUSE` 安全阀。宁可这一次继续按治标路径走，
   * 也不许留下半退出状态（半退出 = 冷区仍含骨架但 `st` 没了，`eventAt` 会直接
   * 给骨架）。
   *
   * @param {object} live - store 里的活会话实例。
   * @param {Map<string, number[]>} bySource - 来源 id → 骨架 seq 列表。
   * @param {Map<number, object>} bySeq - 输出：seq → 真身（顺带供本批替换复用）。
   * @returns {number} 退出成功返回回填条数（`>= 0`）；失败返回负值；未窗口化返回 0。
   */
  function expandWindowForWrite(live, bySource, bySeq) {
    const st = stateOf(live)
    if (st === undefined) return undefined
    // ## 扩窗态复用（策略 C）
    //
    // 扩窗后保持扩窗态：只要还登记在 `writeExpanded` 里且冷区已无骨架，就直接复用，
    // **不重复回盘**。连续发消息只付一次扩窗代价。
    const id0 = typeof live.id === 'string' ? live.id : ''
    if (id0 !== '' && writeExpanded.has(id0) && st.writeExpanded === true) {
      let pending = 0
      for (let seq = 0; seq < st.start; seq += 1) {
        if (isSkeletonEvent(live.log[seq]) || live.log[seq] === undefined) pending += 1
      }
      if (pending === 0) {
        return { expanded: 0, reused: true, target: st.start, startedAt: Date.now() }
      }
    }
    if (rangeRead === undefined) return undefined
    const log = live.log
    if (!Array.isArray(log)) return undefined
    const startedAt = Date.now()
    const target = st.start
    let expanded = 0
    {
      const srcs = [...bySource.keys()]
      diag(`WRITEPATH-SRC target=${shortId(live.id ?? '')} source=${srcs.map((x) => shortId(x)).join(',')} by=expand`) //#FSP:8FD72
    }
    for (const [id, seqs] of bySource) {
      // 只读这批骨架 seq 的最小覆盖区间（多段就多次小 rangeRead），绝不整份读。
      const runs = boundedRuns(seqs)
      const realAll = []
      let readOk = true
      for (const [lo, hi] of runs) {
        let part
        try {
          part = rangeRead({ id }, lo, hi + 1)
        } catch (error) {
          diag(`WINDOW-WRITE-EXPAND-FAIL 区间读异常 id=${shortId(id)} [${lo},${hi}] ${String(error)}`) //#FSP:8FF79
          readOk = false
          break
        }
        if (Array.isArray(part)) realAll.push(...part)
      }
      diag(`WRITEPATH-RANGE lo=${runs[0]?.[0] ?? -1} hi=${runs[runs.length - 1]?.[1] ?? -1} reads=${runs.length} src=${shortId(id)}`) //#FSP:90060
      if (!readOk || realAll.length === 0) {
        diag(`WINDOW-WRITE-EXPAND-FAIL 区间读为空 id=${shortId(id)}`) //#FSP:90122
        continue
      }
      for (const event of realAll) {
        if (event === null || typeof event !== 'object') continue
        const seq = event.seq
        if (typeof seq !== 'number') continue
        bySeq.set(seq, event)
        if (seq < 0 || seq >= target) continue
        const current = log[seq]
        if (current === undefined || isSkeletonEvent(current)) {
          log[seq] = event
          expanded += 1
        }
      }
    }
    // 宿主 `snapshotEvents()` 原生缓存里是**骨架副本**，不清掉收回后还会拿到骨架。
    try {
      live.eventsSnapshot = undefined
    } catch {
      // 不可写就退回 T1/T2 兜底（仍正确，只是慢）。
    }
    st.writeExpanded = true
    if (typeof live.id === 'string' && live.id !== '') {
      writeExpanded.set(live.id, { session: live, at: Date.now() })
    }
    return { expanded, target, startedAt }
  }

  /**
   * 写完**立刻**把窗口收回正常大小（`windowEvents`）。
   *
   * 复用现有窗口化实现：清掉 `patched` / `st` 后用正常 `windowEvents` 重跑
   * `tryWindow()`（= `computeWindow` + keep 集 + `skeletonizeEvent`），不新写机制。
   * 批次 `out` 里持有的事件对象是真身引用，log 槽位重新骨架化**不会**影响已修好的批次。
   *
   * @param {object} live - 活会话。
   * @returns {{ restored: number, cost: number } | undefined} 收回结果。
   */
  /**
   * 收回某个会话的扩窗态（**只在会话被关闭/回收时调用**）。
   *
   * 不做时间驱动的空闲收回：正常聊天必然有空闲间隔，超时收回会让每条消息重新
   * 付一次整段回盘（8 s）。
   *
   * @param {object} session - 会话实例（可以已经 dispose）。
   * @returns {boolean} 是否确实收回。
   */
  /**
   * 把一组 seq 切成**最小覆盖区间**（区间内允许少量空洞，gap 超过 `maxGap` 就分段）。
   *
   * 架构不变量 I3：写盘回补只允许按「批次里骨架 seq 的最小覆盖区间」读盘，
   * 不许 `rangeRead(0, 0x7fffffff)` 整份扩开（.107 上 10 万条整份回读 3~5s+）。
   */
  /** 计算 surface 不变量：nodes 总数 / 真身数 / 缺失数 / 违例 seq。 */
  function surfaceInvariantOf(session) {
    const nodes = session?.surfaceManager?._state?.nodes
    if (!Array.isArray(nodes)) return { nodes: 0, covered: 0, missing: 0, firstViolation: -1, violations: [] }
    // 模块级 `SHELL_MINIMAL`（`dsh.sessionFirstpaint.shellMinimal`）：与 `lib/profile.js`
    // 的同一 Symbol。早先这里是函数内 `Symbol.for('dsh.session-firstpaint.shellMinimal')`
    // （连字符）→ `event[SHELL_MINIMAL] === true` 恒 false，判据名存实亡。
    const log = session?.log
    const total = typeof log?.length === 'number' ? log.length : 0
    /** 逐节点判定（**保持 `nodes` 原序**：`firstViolation` 的语义依赖它）。 */
    const badFlags = new Array(nodes.length).fill(false)
    const seqsOf = new Array(nodes.length)
    // ## E：**不许逐条乱序 `session.log[seq]`**
    //
    // packed 容器下 `log[seq]` 是**随机块访问**：换一块就解压一块（≈4.6MB/4096 条 →
    // 单个块约 18.8MB 解压），20k 个 surface 节点真机见过 **2.6 s**。两条路线：
    //
    //   1. **packed 容器**（记录带 `store.isPayload`）：**不取事件体**，只查壳集合 ——
    //      「内存侧会给出壳」= `seq < prefixLength && 不在 keepEvents && !isPayload(seq)`
    //      （`readAt` 的查找顺序是 保留集 → 尾部真身 → 列存壳），零 `log[seq]`、零 `rangeRead`；
    //   2. **数组 / 窗口化**（无块解压，但仍是逐条读）：**先按 seq 排序再顺序取**，
    //      升序访问让每块只解压一次（乱序 = 反复换块）。
    //
    // 违例仍按 `nodes` 原序收集（`firstViolation` = 原序第一条），不变。
    const record = compactRecordOfSession(session)
    const packedStore = typeof record?.store?.isPayload === 'function' ? record.store : undefined
    if (packedStore !== undefined) {
      stats.surfaceInvariantPackedShortcuts += 1
      const keep = record.keepEvents
      const prefixLength = typeof record.prefixLength === 'number' && record.prefixLength > 0
        ? record.prefixLength
        : 0
      for (let index = 0; index < nodes.length; index += 1) {
        const nodeSeq = nodes[index]
        const seq = typeof nodeSeq === 'number' ? nodeSeq : nodeSeq?.seq
        seqsOf[index] = seq
        if (typeof seq !== 'number' || seq < 0 || seq >= total) { badFlags[index] = true; continue }
        if (seq >= prefixLength) continue    // 尾部 = 真身（容器直接从 tailEvents 取）
        const kept = keep !== undefined && keep !== null && typeof keep.has === 'function' && keep.has(seq)
        if (kept) continue
        // 属于物化集合（`isPayload`）= 真身在盘上、按需取 → 不是壳；否则内存侧就是列存壳。
        let materialized = false
        try {
          materialized = packedStore.isPayload(seq) === true
        } catch {
          materialized = false
        }
        badFlags[index] = !materialized
      }
    } else {
      const order = []
      for (let index = 0; index < nodes.length; index += 1) {
        const nodeSeq = nodes[index]
        const seq = typeof nodeSeq === 'number' ? nodeSeq : nodeSeq?.seq
        seqsOf[index] = seq
        if (typeof seq !== 'number' || seq < 0 || seq >= total) { badFlags[index] = true; continue }
        order.push(index)
      }
      order.sort((a, b) => seqsOf[a] - seqsOf[b])
      for (const index of order) {
        stats.surfaceInvariantBodyReads += 1
        const event = log[seqsOf[index]]
        badFlags[index] = event === undefined || isSkeletonEvent(event)
          || isMinimizedShellPayloadEvent(event)
          || event[SHELL_MINIMAL] === true
      }
    }
    const violations = []
    let covered = 0
    for (let index = 0; index < nodes.length; index += 1) {
      if (badFlags[index]) violations.push(seqsOf[index])
      else covered += 1
    }
    return { nodes: nodes.length, covered, missing: violations.length, firstViolation: violations[0] ?? -1, violations }
  }

  function seqRunsOf(seqs, maxGap = 512) {
    const sorted = [...seqs].sort((a, b) => a - b)
    const runs = []
    for (const seq of sorted) {
      const last = runs[runs.length - 1]
      if (last !== undefined && seq - last[1] <= maxGap) { last[1] = seq; continue }
      runs.push([seq, seq])
    }
    return runs
  }

  /**
   * 合并区间后**强制切段**：每段 ≤ `maxEvents` 条。
   *
   * 真机事故（本机 05:36）：`seqRunsOf(seqs)` 默认 gap=512 会把近连续骨架并成
   * `[4343,31401)` 这种几万条的区间，单次解压 27,058 条/2,230ms。切片后单次
   * ≤4096 条，总解压条数不变（只多几次 `rangeRead` 调用）。
   *
   * @param {Iterable<number>} seqs - 需要真身的 seq。
   * @param {number} [maxEvents] - 单段上限（默认 4096）。
   * @param {number} [maxGap] - 合并间隙（默认 512，与旧行为一致）。
   * @returns {Array<[number, number]>} 区间列表（含端点）。
   */

  function boundedRuns(seqs, maxEvents = 4096, maxGap = 512) {
    const runs = []
    for (const [lo, hi] of seqRunsOf(seqs, maxGap)) {
      for (let start = lo; start <= hi; start += maxEvents) {
        runs.push([start, Math.min(hi, start + maxEvents - 1)])
      }
    }
    return runs
  }

  // ==================== 稀疏读物化（投影前缀） ====================
  //
  // ## 背景（已定论，不要重新论证）
  //
  // 宿主 `dsh-session-projection.buildCell` 折叠整段历史（`:517` 无参调用、
  // `:553` `snapshotEvents(0, event.seq)`），而 `snapshotEvents` 对
  // `seq < boundary` 的前缀直接交壳 → `sessionStats` 的 ttft/decode 少算、
  // `turnOutline` 预览为空。
  //
  // **内存物化已被证伪**：前缀真身为省内存已壳化，容器 `realAt` 对骨架返回
  // `undefined`，内存里没有可用副本。唯一可行是**按需读盘**。
  //
  // ## 本实现的三条硬约束（违反任何一条都是事故）
  //
  //   1. **只在完整历史请求时触发**（`from === 0 && to >= total`）。部分区间
  //      请求保持交壳——那是上翻/写盘热路径，读盘会直接变慢。
  //   2. **稀疏**：只读"真正需要的 seq"合并成的最小区间，单次 ≤
  //      {@link PROJECTION_PREFIX_CHUNK} 条分批；**不设总条数上限**。
  //      绝不像整段回填那样扫 O(前缀)。
  //   3. **失败即降级**：超规模 / 读失败 / 读回不可信 → **保持交壳** + 计数 +
  //      唯一码，绝不抛（投影只是"少几个数字"，不是会话可用性）。

  /** sessionId → `{ bySeq, events, bytes }`（LRU 用 Map 插入序：命中即删后重插）。 */
  /** SFP-WINDOW-SUFFIX-LARGE 的限流集合：每会话只打一次（尾部异常长时）。 */
  const suffixLargeWarnedIds = new Set()
  /**
   * 八个 `projectionPrefix*` 计数是否已在本汇总周期打印过（PROJECTION-PREFIX-STATS）。
   *
   * 快照是高频路径，这些计数**每次非零就逐次打**会刷屏，所以每周期只打一次；
   * timer 归零计数时一并复位。
   */
  let projectionPrefixStatsReported = false

  /**
   * 八个 `projectionPrefix*` 计数的**唯一输出通道**（此前只写不读 → 真机看不到）。
   *
   * @param {string | undefined} sessionId - 触发本次快照的会话 id（文案用）。
   * @returns {void}
   */
  function reportProjectionPrefixStatsOnce(sessionId) {
    if (projectionPrefixStatsReported) return
    const total = stats.projectionPrefixReads + stats.projectionPrefixEvents + stats.projectionPrefixBytes
      + stats.projectionPrefixMs + stats.projectionPrefixCacheHits + stats.projectionPrefixReadSkipped
      + stats.projectionPrefixReadFailed + stats.projectionPrefixUntrusted
    if (total === 0) return
    projectionPrefixStatsReported = true
    diag( //#FSP:9290D
      `PROJECTION-PREFIX-STATS id=${shortId(typeof sessionId === 'string' ? sessionId : '')}`
      + ` reads=${stats.projectionPrefixReads} events=${stats.projectionPrefixEvents}`
      + ` bytes=${stats.projectionPrefixBytes} ms=${stats.projectionPrefixMs}`
      + ` cacheHits=${stats.projectionPrefixCacheHits} skipped=${stats.projectionPrefixReadSkipped}`
      + ` failed=${stats.projectionPrefixReadFailed} untrusted=${stats.projectionPrefixUntrusted}`,
    )
  }


  /**
   * 前缀上界：**窗口化**用 `st.boundary`，**packed** 用记录的 `prefixLength`。
   *
   * packed 容器没有 `boundary` 概念（边界只出现在 `PACKED-APPLY` 日志里），但
   * `registerCompactRecord` 记了 `prefixLength`；两者都拿不到时退化成"整段算前缀"
   * （只有完整历史这类大请求才会走到读盘）。
   *
   * @param {object} session - 会话实例。
   * @param {object|undefined} st - 窗口状态（packed 路径为 undefined）。
   * @param {object|undefined} compactRecord - 列存记录（窗口化路径为 undefined）。
   * @returns {number} 前缀上界（0 表示无法确定）。
   */
  function projectionPrefixEndOf(session, st, compactRecord) {
    if (st !== undefined) {
      const boundary = typeof st.boundary === 'number' && st.boundary >= 0 ? st.boundary : st.start
      if (typeof boundary === 'number' && boundary > 0) return boundary
    }
    if (compactRecord !== undefined
      && typeof compactRecord.prefixLength === 'number' && compactRecord.prefixLength > 0) {
      return compactRecord.prefixLength
    }
    const total = session?.log?.length
    return typeof total === 'number' && total > 0 ? total : 0
  }

  /**
   * 稀疏读前缀真身，返回 `seq → 真身事件` 的 Map（**只给异步预热用**）。
   *
   * ## 调用位置（架构硬约束）
   *
   * **只允许从 {@link scheduleProjectionPrefixWarm} 的异步回调里调用**。
   * `snapshotEvents` 里**绝不**直接调它——首屏路径一个字节都不许多读，
   * 否则又会变成"打开会话时同步读盘"（`.107` 17 s 停摆的形态）。
   *
   * ## 生命周期
   *
   * 返回的 Map 由预热调度器放进**有界短命缓存**（≤2 会话 / TTL 30 s）；
   * `snapshotEvents` 只读缓存，未预热/已过期 → 照旧交壳。
   *
   * ## 触发判据
   *
   * 仅当 ① 开关开 ② `rangeRead` 可用 ③ `from === 0` ④ 请求区间**覆盖前缀**
   * （`toEnd >= prefixEnd`）⑤ 前缀里**确实有壳** 时读盘。
   *
   * ## 失败口径（**没有条数上限**）
   *
   * 前缀里需要的 seq 全部读回。异常只有两类：读盘抛错（`-FAILED`）、
   * 空读/短读（`-SKIPPED`）→ 保留壳 + 计数 + 唯一码；读回不是真身 → `projectionPrefixUntrusted`。
   * **任何情况都不抛、不造假。**
   *
   * @param {object} session - 会话实例。
   * @param {number} from - 起点（预热恒为 0）。
   * @param {number} toEnd - 终点（不含）。
   * @param {number} prefixEnd - 前缀上界。
   * @returns {Map<number, object> | undefined} 覆盖表；`undefined` 表示不触发。
   */
  function readProjectionPrefixSparse(session, from, toEnd, prefixEnd) {
    if (!projectionPrefixEnabled) return undefined
    if (rangeRead === undefined) return undefined
    if (from !== 0) return undefined
    if (!(typeof toEnd === 'number' && typeof prefixEnd === 'number')) return undefined
    if (!(prefixEnd > 0 && toEnd >= prefixEnd)) return undefined
    const id = typeof session?.id === 'string' && session.id !== '' ? session.id : undefined
    if (id === undefined) return undefined
    const log = session.log
    if (log === null || typeof log !== 'object') return undefined
    const total = typeof log.length === 'number' ? log.length : 0
    const scanEnd = Math.min(prefixEnd, toEnd, total)
    if (!(scanEnd > 0)) return undefined
    // packed 容器优先用 `realAt`（骨架返回 undefined，比逐条证据判定便宜且精确）。
    const realAt = typeof log.realAt === 'function' ? log.realAt : undefined
    // 需要的 seq = 前缀里「内存侧不是真身」的那些。
    //
    // ## D：**只保留一份集合**（`wanted`）
    //
    // 旧实现同时维护数组 `needed` 与 `new Set(needed)`（`wanted`），39k 条时是两份驻留；
    // 现在边扫边建 Set，`boundedRuns` 直接吃 Set（它内部自己排序/合并）。
    const wanted = new Set()
    for (let seq = 0; seq < scanEnd; seq++) {
      const direct = realAt !== undefined ? realAt.call(log, seq) : log[seq]
      if (direct !== undefined && direct !== null
        && isGenuineEvent(direct)) continue
      wanted.add(seq)
    }
    if (wanted.size === 0) return undefined
    // ## D：`boundedRuns` = 合并间距 {@link PROJECTION_PREFIX_GAP}(192) + **单段 ≤4096 条**
    //
    // 旧实现 `seqRunsOf(needed, 512)` 没有单段上限 → 近连续骨架被并成 `[4343,31401)` 这种
    // 几万条的段（真机 05:36：单次解压 27,058 条 / 2,230 ms）。切段后单次解压有界。
    const runs = boundedRuns(wanted, PROJECTION_PREFIX_CHUNK, PROJECTION_PREFIX_GAP)
    const override = new Map()
    const startedAt = Date.now()
    try {
      for (const [lo, hi] of runs) {
        let events
        try {
          events = rangeRead(session, lo, hi + 1)
        } catch (error) {
          stats.projectionPrefixReadFailed += 1
          diag( //#FSP:93E81
            `[W93E81]  SFP-PROJECTION-PREFIX-READ-FAILED id=${shortId(id)}`
            + ` span=[${lo},${hi + 1}) cause=${String(error?.message ?? error).slice(0, 200)}`
            + ' at=lib/windowed-log.js:readProjectionPrefixSparse',
          )
          return override
        }
        if (!Array.isArray(events) || events.length === 0) {
          stats.projectionPrefixReadFailed += 1
          diag( //#FSP:9402A
            `[W9402A]  SFP-PROJECTION-PREFIX-READ-FAILED id=${shortId(id)}`
            + ` span=[${lo},${hi + 1}) cause=empty`
            + ' at=lib/windowed-log.js:readProjectionPrefixSparse',
          )
          return override
        }
        stats.projectionPrefixReads += 1
        stats.projectionPrefixEvents += events.length
        stats.projectionPrefixBytes += estimateEventsBytes(events)
        for (const event of events) {
          const seq = event?.seq
          if (typeof seq !== 'number' || !wanted.has(seq)) continue
          if (override.has(seq)) continue
          // 读回来的必须是真身：壳 / 最小化载荷一律不用（仍按壳处理）。
          if (!isGenuineEvent(event)) {
            stats.projectionPrefixUntrusted += 1
            continue
          }
          // ## D：`override` **LRU 上限 8k**（真身 ≈4.6KB/条；不封顶 = ≈180MB/会话）
          //
          // 超限时按插入序淘汰最旧（`Map` 迭代序 = 插入序）。投影折叠按 seq **升序**消费，
          // 所以这里淘汰"最早读到的"正好是"已经用过的"——不牺牲命中率。
          if (override.size >= PROJECTION_PREFIX_OVERRIDE_MAX) {
            const oldest = override.keys().next()
            if (oldest.done !== true) {
              override.delete(oldest.value)
              stats.projectionPrefixOverrideEvicted += 1
            }
          }
          override.set(seq, event)
        }
      }
    } finally {
      stats.projectionPrefixMs += Date.now() - startedAt
      reportProjectionPrefixStatsOnce(id)
    }
    return override
  }

  // ==================== 异步预热（首屏绝不读盘） ====================

  /** sessionId → `{ map, at }`（LRU 按插入序；TTL 见 {@link PROJECTION_PREFIX_WARM_TTL_MS}）。 */
  const projectionPrefixWarm = new Map()
  /**
   * sessionId → 允许下一次预热的最早时刻（冷却窗 = TTL）。
   *
   * 不能只用一个'已排队'集合：缓存被 LRU 淘汰后，那个会话必须能**再次**预热，
   * 否则它会永久停在'交壳'状态。冷却窗同时挡住\'同一会话每帧都排队\'的读盘风暴。
   */
  const projectionPrefixWarmNextAt = new Map()

  /**
   * 查预热结果（`snapshotEvents` 唯一的读取入口，O(1)、零 I/O）。
   *
   * @param {string|undefined} id - 会话 id。
   * @returns {Map<number, object> | undefined} 预热好的前缀真身；未预热/过期 → undefined。
   */
  function projectionPrefixWarmLookup(id) {
    if (typeof id !== 'string' || id === '') return undefined
    const hit = projectionPrefixWarm.get(id)
    if (hit === undefined) return undefined
    if (Date.now() - hit.at > PROJECTION_PREFIX_WARM_TTL_MS) {
      projectionPrefixWarm.delete(id)
      return undefined
    }
    return hit.map
  }

  /**
   * 存预热结果（有界 LRU：会话数超上限从最旧开始丢）。
   *
   * @param {string} id - 会话 id。
   * @param {Map<number, object>} map - 前缀真身覆盖表。
   * @returns {void}
   */
  function storeProjectionPrefixWarm(id, map) {
    projectionPrefixWarm.delete(id)
    projectionPrefixWarm.set(id, { map, at: Date.now() })
    while (projectionPrefixWarm.size > PROJECTION_PREFIX_WARM_MAX_SESSIONS) {
      const oldest = projectionPrefixWarm.keys().next().value
      projectionPrefixWarm.delete(oldest)
    }
  }

  /**
   * **首屏之后**异步预热一次前缀真身（绝不阻塞首屏、绝不抛进宿主）。
   *
   * ## 为什么不在 `snapshotEvents` 里同步读
   *
   * 首屏（`follow` 首帧 + 投影 `buildCell`）会同步调 `snapshotEvents()`；
   * 在那里读盘 = 打开会话时同步 O(前缀) I/O（`.107` 实测 17 s 停摆）。
   * 所以本函数只做两件事：① 记一次 `DEFERRED` 留痕；② 用 `setImmediate`
   * 把读盘推到**当前 tick 之后**，让首屏先返回。
   *
   * ## 不变量
   *
   * `snapshotEvents` **只查缓存**（{@link projectionPrefixWarmLookup}），
   * 因此"首屏 I/O == 关闭该功能时的 I/O"。
   *
   * @param {object} session - 会话实例。
   * @returns {void}
   */
  function scheduleProjectionPrefixWarm(session) {
    if (!projectionPrefixEnabled) return
    if (session === null || typeof session !== 'object') return
    if (projectionPrefixWarmLookup(typeof session.id === 'string' ? session.id : undefined) !== undefined) return
    const id = typeof session.id === 'string' && session.id !== '' ? session.id : undefined
    if (id === undefined) return
    const now = Date.now()
    const nextAt = projectionPrefixWarmNextAt.get(id)
    if (typeof nextAt === 'number' && now < nextAt) return
    projectionPrefixWarmNextAt.delete(id)
    projectionPrefixWarmNextAt.set(id, now + PROJECTION_PREFIX_WARM_TTL_MS)
    while (projectionPrefixWarmNextAt.size > PROJECTION_PREFIX_WARM_MAX_SESSIONS) {
      projectionPrefixWarmNextAt.delete(projectionPrefixWarmNextAt.keys().next().value)
    }
    diag( //#FSP:953C3
      `SFP-PROJECTION-PREFIX-DEFERRED id=${shortId(id)}`
      + ' at=lib/windowed-log.js:scheduleProjectionPrefixWarm（已排队，首屏不读盘）',
    )
    const run = () => {
      const startedAt = Date.now()
      try {
        if (projectionPrefixWarmLookup(id) !== undefined) return
        const st = stateOf(session)
        const record = compactRecordOfSession(session)
        const prefixEnd = projectionPrefixEndOf(session, st, record)
        if (!(prefixEnd > 0)) return
        const total = typeof session.log?.length === 'number' ? session.log.length : 0
        const map = readProjectionPrefixSparse(session, 0, total, prefixEnd)
        if (map === undefined || map.size === 0) return
        storeProjectionPrefixWarm(id, map)
        diag( //#FSP:956D2
          `SFP-PROJECTION-PREFIX-WARMED id=${shortId(id)} events=${map.size}`
          + ` ms=${Date.now() - startedAt} at=lib/windowed-log.js:scheduleProjectionPrefixWarm`,
        )
      } catch (error) {
        stats.projectionPrefixReadFailed += 1
        diag( //#FSP:957EC
          `SFP-PROJECTION-PREFIX-READ-FAILED id=${shortId(id)}`
          + ` cause=${String(error?.message ?? error).slice(0, 200)}`
          + ' at=lib/windowed-log.js:scheduleProjectionPrefixWarm',
        )
      } finally {
        reportProjectionPrefixStatsOnce(id)
      }
    }
    const handle = typeof setImmediate === 'function' ? setImmediate(run) : setTimeout(run, 0)
    if (handle !== undefined && typeof handle.unref === 'function') handle.unref()
  }

  function reclaimExpanded(session) {
    if (session === null || typeof session !== 'object') return false
    const id = typeof session.id === 'string' ? session.id : undefined
    if (id === undefined) return false
    const entry = writeExpanded.get(id)
    if (entry === undefined) return false
    writeExpanded.delete(id)
    const live = entry.session
    if (live === null || typeof live !== 'object') return false
    const restored = restoreWindowAfterWrite(live)
    const st = stateOf(live)
    let keptFull = 0
    if (st !== undefined) {
      for (const seq of st.keep) keptFull += 1
    }
    diag( //#FSP:95C38
      `WINDOW-WRITE-RECLAIM id=${shortId(id)}`
      + ` restore=${restored === undefined ? 'FAIL' : restored.restored}`
      + ` keptOutside=${keptFull}（会话关闭/回收时收回扩窗态）`,
    )
    return restored !== undefined
  }

  function restoreWindowAfterWrite(live) {
    const startedAt = Date.now()
    if (typeof live.id === 'string') writeExpanded.delete(live.id)
    try {
      patched.delete(live)
      Object.defineProperty(live, STATE, {
        value: undefined,
        writable: false,
        configurable: true,
        enumerable: false,
      })
    } catch {
      return undefined
    }
    let ok = false
    try {
      ok = tryWindow(live, undefined)
    } catch (error) {
      diag(`WINDOW-WRITE-EXPAND-FAIL 收回异常 id=${shortId(live.id)} ${String(error)}`) //#FSP:95F1C
      return undefined
    }
    if (!ok) {
      diag(`WINDOW-WRITE-EXPAND-FAIL 收回失败 id=${shortId(live.id)}（log 仍是全真身，功能正确但内存未收回）`) //#FSP:95FB1
      return undefined
    }
    const st = stateOf(live)
    let restored = 0
    if (st !== undefined) {
      for (let seq = 0; seq < st.start; seq += 1) {
        if (isSkeletonEvent(live.log[seq])) restored += 1
      }
    }
    return { restored, cost: Date.now() - startedAt }
  }

  /**
   * 冷启动后裁剪 `coldLogMemo`（常驻大头）。
   *
   * ## 为什么只裁 memo、不碰 session.log
   *
   * 实测：温度下的 519 MB 几乎全是 `coldLogMemo` 里那份
   * **完整解码图**（実体事件、deep-frozen）。会话自己的 `log` 已经被窗口化/列存接管，不是大头。
   *
   * 裁剪**只清正文文本载荷**（`assistant/attempt.stream` 置空数组，scalar 字段 turn/step/interrupted 全保留）；
   * **绝不清 `data`**：旧 `TRIM_SAFE` 白名单把 data 冻成 `{}` 是封雷对象（宿主按标量读 reason/turn/todos/blockedBy）。
   * 裁剪后的条目打 `trimmed: true`；导出/查询走
   * `lib/profile.js` 的 `requireStoredLog` 包装时会**丢弃该条目重新完整解码**，
   * 所以导出拿到的仍是完整正文。
   *
   * @param {object} session - 刚建好的会话。
   * @returns {void}
   */
  function trimColdMemo(session) {
    if (!trimColdMemoEnabled) return
    try {
      const id = session?.id
      if (typeof id !== 'string' || id === '') return
      let persistence
      try {
        persistence = sessions?.ctx?.get?.('sessionPersistence')
      } catch {
        persistence = undefined
      }
      const memo = persistence?.coldLogMemo
      if (memo === null || memo === undefined || typeof memo.set !== 'function') return
      const entry = memo.get(id)
      if (entry === null || typeof entry !== 'object') return
      if (entry.trimmed === true) return
      const events = entry.events
      if (!Array.isArray(events) || events.length === 0) return

      const out = new Array(events.length)
      let trimmed = 0
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index]
        const next = trimEventForMemo(event)
        if (next !== event) trimmed += 1
        out[index] = next
      }
      if (trimmed === 0) return
      Object.freeze(out)
      memo.set(id, { ...entry, events: out, trimmed: true })
      stats.memoTrimmed += trimmed
      diag(`WINDOW-MEMO-TRIM id=${shortId(id)} events=${events.length} trimmed=${trimmed}`) //#FSP:96953
    } catch (error) {
      diag(`WINDOW-MEMO-TRIM-FAIL ${String(error)}`) //#FSP:969D2
    }
  }

  /** 构建期确定不需要正文、且不参与 surface 的类型（只认这些，不猜）。 */
  // 已废弃（封雷）：旧 `TRIM_SAFE` 白名单会把 `data` 清成 `{}`，破坏宿主按标量读的 fold。
  // 保留名字以免引用残留，但**任何地方都不得再用它判定裁剪**。

  /**
   * 按审计清单裁一条事件的 `data`。
   *
   * @param {object} event - 原始事件（已 deep-frozen）。
   * @returns {object} 原事件（不裁）或一个裁过的冻结副本。
   */
  function trimEventForMemo(event) {
    if (event === null || typeof event !== 'object') return event
    const type = event.type
    if (typeof type !== 'string') return event
    // message 类与 surface 相关一律不动。
    if (FULL_EVENT_TYPES.has(type)) return event
    if (event.surfaceOp !== undefined || event.sourceEventSeqs !== undefined) return event
    if (type.startsWith('compaction/')) return event
    if (type === 'assistant/attempt') {
      const data = event.data
      if (data === null || typeof data !== 'object') return event
      const next = { turn: data.turn, step: data.step, stream: Object.freeze([]) }
      if (typeof data.interrupted === 'boolean') next.interrupted = data.interrupted
      return Object.freeze({ type, seq: event.seq, time: event.time, data: Object.freeze(next) })
    }
    // ## 封雷：**不允许**把 `data` 清成 `{}`
    //
    // 旧分支会把 step/*、turn/*、tool/call、todo/*、team/*、llm/*、command/*、
    // permission/*、sandbox/*、request/context 的 `data` 冻成 `{}`，而宿主这些 fold 是**按标量取字段**的：
    //   · `turn/end.data.reason.kind`（dsh-agent/types/consumed-work.js、dsh-subagent）→ TypeError
    //   · `step/start.data.turn/step`（dsh-token-meter）→ has no matching step/start，统计作废
    //   · `todo/write.data.todos.flatMap`（dsh-session-query）→ TypeError
    //   · plan-mode / permission / sandbox / approval 枚举变 undefined
    //
    // 因此：不再裁剪任何事件的 `data`（`trimColdMemo` 默认也是关的，这条分支本就是纯雷）。
    // 真正需要省内存的地方是「骨架化」路径（slim-events，它保标量/保键集合），不是这里。
    return event
  }

  /**
   * **要不要回补**（不再是「是不是壳」的判决）。
   *
   * 这个判据只回答一个问题：这条事件的载荷可能被清过、**值得从磁盘再读一次**吗？
   * 回补本身无害（读回来的就是真身），所以**弱证据也算**——不能因为「只有弱证据」
   * 就不去回补，那会把「无标记弱壳」当成真身原样用掉（漏修）。
   *
   * 命中条件：写入方/加载方打的显式标记（`isSkeletonEvent` /
   * `isMinimizedShellPayloadEvent` / `SHELL_MINIMAL` Symbol），或
   * `shellEvidenceOf(event)` 有**任何**证据（强或弱），或旧的空载荷结构判据。
   *
   * 真正的「回补后能不能当真的」由 {@link isGenuineEvent} / {@link isWritableUnacceptable} 判，两者必须分开：
   * 同一个判据同时承担两件事，就会在「漏修」和「误杀合法空正文」之间二选一。
   *
   * @param {object} event - 任意事件（可能是克隆体；WeakSet 标记不跨拷贝）。
   * @param {string} [nearId] - 调用方会话 id（仅用于 SUSPECT 诊断文案）。
   * @returns {boolean} 是否值得从磁盘回补。
   */
  /** 这些类型的 `data` **本该有载荷**；它们为空才是壳。其余类型空 data 是合法结构事件。 */
  const PAYLOAD_BEARING_TYPES = new Set([
    'tool/call', 'tool/result', 'request/header', 'request/context',
    'session/title', 'session/title-llm-request', 'compaction/summary', 'compaction/prune',
    'image/offload', 'assistant/attempt', 'agent/inbox/spliced',
  ])

  function looksMinimalEvent(event, nearId) {
    if (event === null || typeof event !== 'object') return false
    if (isSkeletonEvent(event)) return true
    // 写入方/加载方打的**显式标记**（不是形状猜）：命中即需回补。
    if (isMinimizedShellPayloadEvent(event)) return true
    if (event[SHELL_MINIMAL] === true) return true
    // 诊断计数（不参与判定）：真机怀疑「逐事件证据扫描」是 92 秒大头，这里数调用次数。
    evidenceCallCount += 1
    const evidence = shellEvidenceOf(event)
    // ## B3：**显式**判弱证据，不再靠 `evidence.length > 0` 隐式兜底
    //
    // 以前这里用「证据数组非空」间接表达「有强或弱证据」；将来若 `shell-shape`
    // 增加第三类证据名，这个隐式依赖会偏差。现在逐类显式判定（语义与旧实现相同）。
    const strongEvidence = evidence.some(isStrongShellEvidence)
    const weakEvidence = evidence.some(isWeakShellEvidence)
    if (strongEvidence || weakEvidence) {
      if (!strongEvidence) {
        // ## ① 不可壳化类型（保留真身的类型）带弱证据是**正常**的，不算"可疑壳"
        //
        // 真机：`shellWeakEvidence=4` 全部来自 `agent/inbox/spliced`——它已在
        // `shell-contract` 里被判**不可壳化**（`unshellableReasonOf !== undefined`），
        // 我们本来就整条保留真身；它的 `payload-emptied:*` 只是"该类型登记了载荷路径"，
        // 不是壳化证据。这里直接跳过：不计数、不打码（单独计 `weakEvidenceSkippedUnshellable`）。
        const suspectType = typeof event.type === 'string' && event.type !== '' ? event.type : '(no-type)'
        if (suspectType !== '(no-type)' && unshellableReasonOf(suspectType) !== undefined) {
          stats.weakEvidenceSkippedUnshellable += 1
          return true
        }
        stats.shellWeakEvidence += 1
        // ## C：**降噪**（判定不变，只改打多少行）
        //
        // 旧实现每条弱证据打一行 → 真机每次 open 3.6 万行。现在按 `(type, 证据路径)`
        // 去重 + 每类每进程最多 3 行，其余只计数（进 WINDOW 汇总行
        // `shellEvidenceSuspectByType`）。`return true` 语义完全不变。
        const suspectPath = evidence.find((name) => isWeakShellEvidence(name)) ?? '(weak-unknown)'
        shellSuspectDeltaByType.set(suspectType, (shellSuspectDeltaByType.get(suspectType) ?? 0) + 1)
        const emittedLines = shellSuspectLinesByType.get(suspectType) ?? 0
        const suspectKey = `${suspectType}|${suspectPath}`
        if (emittedLines < SHELL_SUSPECT_LINES_PER_TYPE && !shellSuspectSeenKeys.has(suspectKey)) {
          shellSuspectSeenKeys.add(suspectKey)
          shellSuspectLinesByType.set(suspectType, emittedLines + 1)
          const id = typeof nearId === 'string' && nearId !== '' ? shortId(nearId) : '(no-session)'
          diag(modelSelectionLine(SHELL_EVIDENCE_SUSPECT, id, typeof event.seq === 'number' ? event.seq : '(no-seq)', 'looksMinimalEvent')) //#FSP:984C5
        }
      }
      return true
    }
    const type = event.type
    const data = event.data
    if (typeof type !== 'string' || data === null || typeof data !== 'object') return false
    if (type === 'user/message' || type === 'system/message' || type === 'developer/message'
      || type === 'assistant/message' || type === 'tool/result') {
      const content = type === 'user/message' ? data.content : data.message?.content
      return Array.isArray(content) && content.length === 0
    }
    // ## 只有「本该有载荷」的类型才参与“data 为空 = 壳”判定
    //
    // `.107` / 本地实测：`session/end-seed`(35)、`developer/message`(39)、`system/message`(2) 共 76 条
    // 真身的 `data` 就是 `{}`（结构事件）。早先把它们当“壳”去回补，
    // 回补到的真身同样是 `{}` → 被判定“补不到”→ dropped=76 → **误拒整批**。
    return PAYLOAD_BEARING_TYPES.has(type) && Object.keys(data).length === 0
  }


  /**
   * **两侧共用**的「不可当真身」核心判据：三种与「观察来源」无关的否决票。
   *
   * 1. 进程内标记（骨架 / 最小化 / `SHELL_MINIMAL` Symbol）；
   * 2. `hasSyntheticId`（我们合成的壳：克隆后唯一幸存的合成特征）；
   * 3. 强证据（缺 provider/model、`message-shape-missing` 等）。
   *    **S-06**：`time-zero` 只在 `time` 非法时保留否决力；合法 `time: 0`
   *    （0.3.0 `validation.ts:117-123` 只要求 safe integer）不再算壳证据。
   *
   * 读侧与写侧**都**先过这一段；之后各加自己的第 4 条（见两个包装函数的注释）。
   * 「一处定义、两处引用」——避免两侧判据各写一遍、日后漂移。
   *
   * @param {object} event - 待判事件。
   * @returns {boolean} `true` = 命中否决票（不可当真身）。
   */
  /**
   * 「我们合成的壳」专属强证据名。
   *
   * **S-06**：`time-zero` 已移除 —— `time: 0` 是合法时间（0.3.0 `validation.ts:117-123`
   * 只要求 `Number.isSafeInteger(time)`）。合法 0 在下面被过滤并计 `timeZeroAccepted`；
   * 只有非法 `time` 才让 `time-zero` 继续当否决票。
   */
  const SYNTHETIC_STRONG_EVIDENCE = new Set(['synthetic-id'])

  function hasUnwritableShape(event, options) {
    // 诊断计数（不参与判定）：写盘/读侧每判一次事件就 +1，WRITE-LOOP-DONE 汇总。
    evidenceCallCount += 1
    if (event === null || typeof event !== 'object') return true
    if (isSkeletonEvent(event)) return true
    if (isMinimizedShellPayloadEvent(event)) return true
    if (event[SHELL_MINIMAL] === true) return true
    if (hasSyntheticId(event)) return true
    // S-06：合法的 `time: 0` 不是壳证据（不计入 strong，也不否决）；非法 time 保留。
    const strong = shellEvidenceOf(event).filter((name) => {
      if (!isStrongShellEvidence(name)) return false
      if (name !== 'time-zero') return true
      if (isValidEventTime(event.time)) {
        stats.timeZeroAccepted += 1
        return false
      }
      return true
    })
    if (strong.length === 0) return false
    // 合成指纹（`synthetic-id`；非法 time 的 `time-zero` 仍在上面的 strong 里）→ 一律否决。
    if (strong.some((name) => SYNTHETIC_STRONG_EVIDENCE.has(name))) return true
    // ## `shell-marker`（`data.__sfpShell === true`）是**我们自己打的跨克隆标记**
    // （裁定 1A），**任何情况下都不许被 `allowLegacyStrong` 豁免**：那条豁免是为
    // "历史数据缺陷"（缺 provider/model 等）准备的，而把自家壳当"老会话合法空正文"
    // 放行 = **壳被写进盘**（不可逆，破坏 write-path-never-persists-shell 契约）。
    // 老会话的壳应当由 `rehydrateForWrite` 从盘上回补真身，补不到就响亮拒批。
    if (strong.includes('shell-marker')) {
      shellMarkerRejected += 1
      if (shellMarkerRejected === 1) {
        diag('SFP-WRITE-SHELL-MARKER-REJECTED count=1 at=lib/windowed-log.js:hasUnwritableShape' //#FSP:994F6
          + '（__sfpShell 硬否决：不受 allowLegacyStrong 豁免）')
      }
      return true
    }
    if (event.data !== null && typeof event.data === 'object' && event.data.__sfpShell === true) {
      shellMarkerRejected += 1
      return true
    }
    // 其余强证据（`source-missing-provider-model` / `message-shape-missing` 等）是
    // **legacy 数据缺陷**：读侧仍否决（宁可多读一次盘拉回真身）；写侧**允许**
    //（`options.allowLegacyStrong === true`），否则老会话的合法空正文会被整批拒写。
    return options?.allowLegacyStrong === true ? false : true
  }

  /**
   * A#1：`confirmedSeqs` 的单条上限（LRU 淘汰最旧）。
   *
   * 只记「**盘上读回来也是合法空载荷**」的 seq：合法空正文在真机上有 1,908 条量级，
   * 但每轮快照都重新 forced 读盘（`surface-forced-real` 每轮 57 次）纯属重复劳动。
   * 上限取 4,096 = 与 `boundedRuns` 单段上限同量级，常驻成本 = 一个 Map（几 KB）。
   */
  const CONFIRMED_SEQ_LIMIT = 4096

  /**
   * A#1：取（必要时创建）某 record 的「已确认盘上也空」seq 集合。
   *
   * 用 `Map` 保**插入顺序**当 LRU：命中刷新位置（`delete` + `set`），超上限删最旧
   * （首个 key）。两处维护都在 {@link rememberConfirmedEmpty} 里，O(1)。
   * 集合挂在 **record** 上（不是模块级）：`decompact` / 重建 record 自然丢弃。
   *
   * @param {object} record - compact record。
   * @returns {Map<number, true> | undefined} 集合（record 非法时 undefined）。
   */
  function confirmedSeqsOf(record) {
    if (record === null || typeof record !== 'object') return undefined
    let set = record.confirmedSeqs
    if (!(set instanceof Map)) {
      set = new Map()
      record.confirmedSeqs = set
    }
    return set
  }

  /**
   * A#1：把一条 seq 记成「盘上已确认也是合法空载荷」（有界 LRU + 计数）。
   *
   * @param {object} record - compact record。
   * @param {number} seq - 事件 seq。
   * @returns {void}
   */
  function rememberConfirmedEmpty(record, seq) {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return
    const confirmed = confirmedSeqsOf(record)
    if (confirmed === undefined) return
    if (confirmed.has(seq)) confirmed.delete(seq)
    confirmed.set(seq, true)
    while (confirmed.size > CONFIRMED_SEQ_LIMIT) {
      const oldest = confirmed.keys().next()
      if (oldest.done === true) break
      confirmed.delete(oldest.value)
    }
    stats.legitEmptyConfirmed += 1
    stats.confirmedSeqsSize = confirmed.size
  }

  /**
   * A#1：**失效**该 record 的确认记忆（内容可能变了 → 旧的"盘上也空"不再成立）。
   *
   * 调用点：`invalidatePackedSnapshot(..., { staleColumns: true })`（前缀原地改写）、
   * `decompact`（切换表示）、`refreshBoundary` **成功收缩**（`[新,旧)` 改判真身）。
   *
   * @param {object} record - compact record。
   * @returns {void}
   */
  function forgetConfirmedSeqs(record) {
    const confirmed = record?.confirmedSeqs
    if (!(confirmed instanceof Map)) return
    if (confirmed.size === 0) return
    confirmed.clear()
    stats.confirmedSeqsSize = 0
  }

  /**
   * A#1：事件是否是「**弱证据/空载荷**」形态（= 读侧判假、但盘上可能**同样是空**的那一族）。
   *
   * 与 {@link hasUnwritableShape} 互补：它判假有两条腿 ——
   * ① 进程内壳标记 / 合成指纹 / 强证据（**不是**合法空载荷，盘上不可能"同样为空"）；
   * ② 载荷面 known-empty + 弱证据（读侧故意偏严 → 拉回真身；盘上真身也是空）。
   *
   * 只有②才允许写进 `confirmedSeqs`，所以这里把①整体排除。
   *
   * @param {object} event - 事件（内存副本或盘上读回的副本）。
   * @returns {boolean} 是否是「合法空载荷」形态。
   */
  function isEmptyPayloadShape(event) {
    if (event === null || typeof event !== 'object') return false
    if (hasUnwritableShape(event)) return false
    return payloadSurfaceOf(event) === PAYLOAD_SURFACE_KNOWN_EMPTY
  }

  /**
   * **单侧**真身判据（读侧：`eventAt` / `snapshotEvents`）：只看事件自己。
   *
   * ## 为什么需要（`audit-write` 已证）
   *
   * 早期实现用 `isTrustworthy(x, x)` 自比较时：两侧证据集合必然逐字相等 → 同组豁免恒成立，
   * 于是「强证据 → 不可信」这条**被架空**；`structuredClone` 之后的壳（WeakSet / 自持
   * Symbol 全丢）只剩 `id: skeleton-<seq>` 这类**数据形状**线索，若判据只看进程内标记，
   * 克隆壳会被判成可信 → `:1570` 的 fail-closed 断言失效。
   *
   * 判据（顺序即优先级）：
   * 1. {@link hasUnwritableShape}（进程内标记 / 合成 id / 强证据）→ 不可信；
   * 1b. **A#1 有界记忆命中**（`record.confirmedSeqs` 里有该 seq）→ 直接可信，
   *    **跳过 forced 读盘**（见 {@link rememberConfirmedEmpty}）；
   * 2. 载荷面：`KNOWN_REAL` → 可信；`UNKNOWN` → **放行并计数**（与 `write-guard`
   *    `payloadUnjudged` 同口径：表外类型只记账、不凭空判定）；
   * 3. `KNOWN_EMPTY`：**弱证据也算可疑**（读侧故意偏严，见下）。
   *
   * @param {object} event - 待判事件。
   * @param {object} [record] - 该事件所属的 compact record（给出时启用 A#1 确认记忆）。
   * @returns {boolean} 是否可当作真身使用。
   */
  function isGenuineEvent(event, record) {
    if (hasUnwritableShape(event)) return false
    // ## A#1：盘上已确认「合法空载荷」的 seq → 直接判真（跳过 forced 读）
    //
    // 位置在 {@link hasUnwritableShape} **之后**：进程内壳标记 / 合成指纹 / 强证据
    // 仍然是硬否决（它们是「我们造的壳」或历史缺陷，盘上不可能"同样是空"）；
    // 只有「载荷面 known-empty + 弱证据」这一族才允许走记忆 —— 那正是盘上读回来
    // 同形态、确认"本来就空"的那批（仓库注释里的 1,908 条合法空文本块）。
    if (record !== undefined && record !== null) {
      const confirmed = record.confirmedSeqs
      if (confirmed instanceof Map && typeof event?.seq === 'number' && confirmed.has(event.seq)) return true
    }
    const surface = payloadSurfaceOf(event)
    // ## 契约被破坏（turn/end 缺 reason.kind 等）→ **必须走真身**
    // 这类事件已知类型但违反宿主裸读的必填契约：判可信会让上层拿到缺 reason 的事件，
    // 合成壳更会把它彻底写坏。只计数、不逐条打日志。
    if (surface === PAYLOAD_SURFACE_CONTRACT_BROKEN) {
      stats.contractBrokenEvents += 1
      return false
    }
    if (surface === PAYLOAD_SURFACE_UNKNOWN) {
      // 表外类型：不凭空判壳，只记账（真机口径与写盘侧 `payloadUnjudged` 一致）。
      stats.genuineUnknownPassed += 1
      return true
    }
    if (surface === PAYLOAD_SURFACE_KNOWN_REAL) return true
    // `KNOWN_EMPTY`：读侧**故意**保持严格——弱证据很可能是「我们自己的壳被克隆/落盘后
    // 只剩形状线索」，拉回真身一次（多读一块盘）是期望行为；1,908 条合法空文本块因此
    // 多读一次盘，但盘上也是空 → 后续按「合法空正文」处理，不丢数据。只计数、不逐条打日志。
    if (shellEvidenceOf(event).some(isWeakShellEvidence)) {
      stats.weakEvidenceRefetch += 1
      return false
    }
    return true
  }

  /**
   * **写盘专用**判据：这条事件「能不能落盘」。
   *
   * ## 为什么写侧与读侧判据不同
   *
   * - **读侧**（{@link isGenuineEvent}）问的是「**要不要拉回真身**」：多读一块盘是可接受
   *   代价，所以弱证据也算可疑 → 物化。
   * - **写侧**（本函数）问的是「**能不能落盘**」：误拒 = 会话发不出消息（可用性事故），
   *   所以**弱证据不再是否决票** —— 弱证据只说明载荷被清，而「本来就没有载荷」的合法
   *   空正文（`content: []` / `arguments: ''` / 1,908 条空文本块）必须能写。
   *
   * 否决票**只有四种**：{@link hasUnwritableShape} 的三种 + 「有独立盘上副本
   * （`src !== event`）且内存有载荷、盘上那份没有」= 真丢正文。
   *
   * @param {object} event - 待写事件。
   * @param {object | undefined} src - 独立盘上副本（同一对象 / 无则不参与第 4 条）。
   * @returns {boolean} `true` = 不可接受（拒写）；`false` = 可接受。
   */
  function isWritableUnacceptable(event, src) {
    // 写侧允许 legacy 强证据（老会话的合法空正文不能被整批拒写）；合成指纹仍否决。
    if (hasUnwritableShape(event, { allowLegacyStrong: true })) return true
    const distinctSource = src !== undefined && src !== null && typeof src === 'object' && src !== event
    // ## A5：三态（布尔 `hasRealPayload` 会把 `unknown` 当成"无载荷损失"）。
    if (distinctSource) {
      const memState = payloadSurfaceOf(event)
      const srcState = payloadSurfaceOf(src)
      if (memState === PAYLOAD_SURFACE_UNKNOWN || srcState === PAYLOAD_SURFACE_UNKNOWN) {
        // 判不了真假 → **不能**据此判"真丢正文"，只记账（不否决）。
        notePayloadUnjudged('write', memState === PAYLOAD_SURFACE_UNKNOWN ? event : src)
        stats.payloadUnjudgedWrite = (stats.payloadUnjudgedWrite ?? 0) + 1
      } else if (memState === PAYLOAD_SURFACE_KNOWN_REAL && srcState !== PAYLOAD_SURFACE_KNOWN_REAL) {
        return true
      }
    }
    return false
  }

  /**
   * P0-1：**疑似索引被收窄**的会话 id（写读交错时的半写帧）。
   *
   * `range-reader` 扫到半写帧时会把 `availableEnd` **静默收窄**（只打
   * `RANGE-INDEX-TRUNCATED`），于是「区间越过磁盘末尾」与「索引丢了尾部」两种情况
   * 在我们的 `rangeRead` 回调眼里**长得一样**。一旦某次区间读短于请求的条数，
   * 就记下这个会话：此后空读**不再能证明**「越过末尾」。
   */
  const rangeTruncatedIds = new Set()

  /**
   * P0-1：记录一次区间读的**收窄证据**（读回条数 < 请求条数 → 该会话可疑）。
   *
   * @param {string} id - 会话 id。
   * @param {number} requested - 请求条数（区间长度）。
   * @param {number} got - 实际读回条数。
   * @returns {void}
   */
  function noteRangeShort(id, requested, got) {
    if (typeof id !== 'string' || id === '') return
    if (!(requested > 0) || !(got >= 0)) return
    if (got < requested) rangeTruncatedIds.add(id)
  }

  /**
   * `seq` 之后源盘还有没有事件（与 `write-guard.repairBatch` 的 `probeBeyond` 同口径）。
   *
   * `seq > 源最大 seq` 只是「我们没读到更后面的」，**不等于**「宿主新追加」：
   * 源盘该 seq 之后若仍有事件，说明中间有空洞，按新事件放行会插到错误位置。
   *
   * ## P0-1：三种「空读」必须区分开（否则重复 seq/空洞，事后零报错）
   *
   * 1. **磁盘上已经有这个 seq** → 这是重复写，直接判 `hole`（保守拒绝）；
   * 2. **索引被收窄过**（本会话读回过"少于请求"的条数 → 半写帧）**或**
   *    `seq < persistedCount`（内存记录说它早该落盘）→ 空读**不能证明**越过末尾
   *    → 判 `unknown`（保守不放行）+ 计数 `probeUncertain` + 一次性码
   *    `SFP-PROBE-TRUNCATED-UNCERTAIN`；
   * 3. 其余（索引完整、seq 也确实不存在）→ 才是 `beyond-tail`。
   *
   * @param {string} sessionId - 源会话 id。
   * @param {number} seq - 待判定 seq。
   * @returns {'beyond-tail'|'hole'|'unknown'} 三态（unknown = 读失败/无法判定，保守不放行）。
   */
  function probeBeyond(sessionId, seq) {
    if (rangeRead === undefined) return 'unknown'
    // ① 先读 **seq 自己**：磁盘上已有这一条 = 重复写，绝不判「新事件」。
    let self
    try {
      self = rangeRead({ id: sessionId }, seq, seq + 1)
    } catch {
      return 'unknown'
    }
    if (!Array.isArray(self)) return 'unknown'
    if (self.length > 0) return 'hole'
    // ② 空读 → 只有**索引完整**时才能当"越过末尾"。
    let probe
    try {
      probe = rangeRead({ id: sessionId }, seq + 1, seq + 2)
    } catch {
      return 'unknown'
    }
    if (!Array.isArray(probe)) return 'unknown'
    // ## P0-1：用 `range-reader` 的**读元信息**区分「磁盘真没写」与「索引丢了尾部」
    //
    // 新契约（`lib/range-reader.js` 已落地）：
    //   - `truncated` = 索引不完整（帧表在 torn tail / 坏帧头处停下）——**索引级事实**；
    //   - `clamped`   = 本次 `to` 越过了可确证的磁盘末尾；
    //   - **只有 `truncated && clamped`** 才不能据此判 `beyond-tail`；
    //     纯 `clamped`（索引完整、磁盘确实没写到）判断**可靠**（不许误伤新事件）。
    const meta = rangeReadMetaOf(probe) ?? rangeReadMetaOf(self)
      ?? (typeof rangeRead.lastReadMeta === 'function' ? rangeRead.lastReadMeta() : undefined)
    const uncertain = meta !== undefined
      && meta.truncated === true
      && meta.clamped === true
    // 兜底（老 reader 不给 meta）：本会话曾读到"少于请求"的条数 或 内存记录说该 seq
    // 早该落盘 → 同样不敢判 beyond-tail。
    const stored = persistedCounts.get(sessionId)
    const fallbackSuspect = meta === undefined
      && (rangeTruncatedIds.has(sessionId) || (Number.isInteger(stored) && stored > 0 && seq < stored))
    if (uncertain || fallbackSuspect) {
      stats.probeUncertain += 1
      if (!probeUncertainLogged) {
        probeUncertainLogged = true
        diag( //#FSP:9CC37
          `SFP-PROBE-TRUNCATED-UNCERTAIN id=${shortId(sessionId)} seq=${seq}`
          + ` truncated=${meta === undefined ? '(no-meta)' : (meta.truncated === true ? 1 : 0)}`
          + ` clamped=${meta === undefined ? '(no-meta)' : (meta.clamped === true ? 1 : 0)}`
          + ` availableEnd=${meta === undefined ? '(n/a)' : String(meta.availableEnd)}`
          + ` trailingBytes=${meta === undefined ? '(n/a)' : String(meta.trailingBytes)}`
          + ` persistedCount=${Number.isInteger(stored) ? stored : '(n/a)'}`
          + ' at=lib/windowed-log.js:probeBeyond'
          + '（索引不完整 + 本次被 clamp → 空读不等于越过末尾 → 保守不放行，绝不写重复 seq）',
        )
      }
      return 'unknown'
    }
    return probe.length === 0 ? 'beyond-tail' : 'hole'
  }

  /**
   * 写盘回补入口：**钉住本会话**（写盘期间绝不被驻留 LRU 降档）+ 记一次活动。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 待写事件。
   * @param {object} [options] - 透传。
   * @returns {object | undefined} 同 {@link rehydrateForWriteInner}。
   */
  // F1：fork 父来源捕获（persistence.create 运行期补丁）
  function ensureForkSourceCapture() {
    if (forkSourcePatch !== undefined) return
    try {
      const persistence = sessions?.ctx?.get?.('sessionPersistence')
      if (persistence === null || persistence === undefined) return
      const host = prototypeWith(persistence, 'create')
      if (host === undefined || typeof host.create !== 'function') return
      const original = host.create
      const wrapped = async function (header, options, ...rest) {
        // 调用期 stopped 闸门：停用后不再做 parentSource 捕获，直接转活跃下层/宿主。
        if (wrapped[WRAPPER_STOPPED] === true) {
          return liveSemanticTarget(original).call(this, header, options, ...rest)
        }
        try {
          const parent = options?.parentSource?.sessionId
          const rid = header?.id
          if (typeof rid === 'string' && typeof parent === 'string' && parent !== '') {
            forkParentSourceById.delete(rid)
            forkParentSourceById.set(rid, parent)
            while (forkParentSourceById.size > 256) {
              const oldest = forkParentSourceById.keys().next().value
              if (oldest === undefined) break
              forkParentSourceById.delete(oldest)
            }
          }
        } catch { /* capture failure must not affect create */ }
        return original.call(this, header, options, ...rest)
      }
      Object.defineProperty(wrapped, SEMANTIC_ORIGINAL, { value: original, configurable: true })
      Object.defineProperty(wrapped, SEMANTIC_HOST, { value: semanticHostOf(original), configurable: true })
      Object.defineProperty(wrapped, WRAPPER_STOPPED, { value: false, configurable: true, writable: true })
      Object.defineProperty(host, 'create', { value: wrapped, writable: true, configurable: true, enumerable: false })
      forkSourcePatch = { host, original, wrapped }
    } catch { /* patch failure -> provenance unproven -> fail-closed */ }
  }
  function stopForkSourceCapture() {
    const patch = forkSourcePatch
    if (patch === undefined) return
    forkSourcePatch = undefined
    try { patch.wrapped[WRAPPER_STOPPED] = true } catch { /* ignore */ }
    try {
      if (patch.host.create === patch.wrapped) {
        let target = patch.original
        if (target !== null && typeof target === 'function' && target[WRAPPER_STOPPED] === true) {
          target = typeof target[SEMANTIC_HOST] === 'function' ? target[SEMANTIC_HOST] : semanticHostOf(target)
        }
        Object.defineProperty(patch.host, 'create', { value: target, writable: true, configurable: true, enumerable: false })
      }
    } catch { /* restore failure must not block stop */ }
  }

  /**
   * 批量真身读取（data shell 专用；供 stop/guard restore 与 query-fast 全量消费者）。
   * window：按 rangeRead 区间批量；packed：按 sidecar fetch 单点（无批量原语时退化为逐条，但统一校验）。
   * @returns {{ok: boolean, events: object[], reason?: string}}
   */
  function materializeDataShellRangeInner(session, { from = 0, to, chunk = 512 } = {}) {
    const data = session?.data
    if (data === null || typeof data !== 'object') return { ok: false, events: [], reason: 'no-data' }
    const shellState = data[DATA_SHELL_STATE]
    const owner = shellState?.kind === 'window' ? shellState.owner : undefined
    const st = stateOf(session) ?? (owner !== undefined && typeof owner.start === 'number' ? owner : undefined)
    const end = to === undefined ? (Array.isArray(session.log) ? session.log.length : (typeof st?.total === 'number' ? st.total : 0)) : to
    if (!(end > from)) return { ok: true, events: [] }
    const out = new Array(end - from)
    if (st !== undefined && typeof st.start === 'number') {
      // 混合区间：前缀 [from, min(end, st.start)) 走 rangeRead 批量；尾段 [max(from, st.start), end)
      // 直接从 session.log 内存取真身（安装后 append、未落盘的 seq 不得交给 rangeRead）。
      const boundary = typeof st.start === 'number' ? st.start : 0
      const prefixEnd = Math.min(end, Math.max(from, boundary))
      if (from < prefixEnd) {
        if (typeof rangeRead !== 'function') return { ok: false, events: [], reason: 'no-range-read' }
        try {
          for (let cursor = from; cursor < prefixEnd; cursor += chunk) {
            const hi = Math.min(prefixEnd, cursor + chunk)
            const part = rangeRead(session, cursor, hi)
            if (!Array.isArray(part) || part.length !== hi - cursor) return { ok: false, events: [], reason: 'range-short' }
            for (let index = 0; index < part.length; index += 1) {
              const event = part[index]
              if (event === undefined || isSkeletonEvent(event) || isShellMarked(event)) return { ok: false, events: [], reason: 'range-shell' }
              out[cursor - from + index] = event
            }
          }
        } catch { return { ok: false, events: [], reason: 'range-throw' } }
      }
      const tailStart = Math.max(from, prefixEnd)
      for (let seq = tailStart; seq < end; seq += 1) {
        const event = session.log?.[seq]
        if (event === undefined || isSkeletonEvent(event) || isShellMarked(event)) return { ok: false, events: [], reason: 'tail-unavailable:' + seq }
        out[seq - from] = event
      }
      return { ok: true, events: out }
    }
    // packed：record 来自注册表；测试 seam 可用 session.__sfpRecordForTest 注入（不冒充 window）。
    const record = compactRecordById({ id: session.id }) ?? session?.__sfpRecordForTest
    if (record === undefined) return { ok: false, events: [], reason: 'no-record' }
    // b)：packed 前缀走**区间批量** rangeRead（与 holeRead 同一底层读法），tail 取自 container 真身。
    const prefixEnd = Math.min(end, typeof record.prefixLength === 'number' ? record.prefixLength : end)
    if (from < prefixEnd) {
      if (typeof rangeRead !== 'function') return { ok: false, events: [], reason: 'no-range-read' }
      try {
        for (let cursor = from; cursor < prefixEnd; cursor += chunk) {
          const hi = Math.min(prefixEnd, cursor + chunk)
          const part = rangeRead(session, cursor, hi)
          if (!Array.isArray(part) || part.length !== hi - cursor) return { ok: false, events: [], reason: 'range-short' }
          for (let index = 0; index < part.length; index += 1) {
            const event = part[index]
            if (event === undefined || isSkeletonEvent(event) || isShellMarked(event)) return { ok: false, events: [], reason: 'range-shell' }
            out[cursor - from + index] = event
          }
        }
      } catch { return { ok: false, events: [], reason: 'range-throw' } }
    }
    for (let seq = Math.max(from, prefixEnd); seq < end; seq += 1) {
      const event = record.container?.[seq]
      if (event === undefined || isSkeletonEvent(event) || isShellMarked(event)) return { ok: false, events: [], reason: 'tail-unavailable:' + seq }
      out[seq - from] = event
    }
    return { ok: true, events: out }
  }
  function rehydrateForWrite(sessionId, events, options) {
    touchResident(sessionId)
    pinResident(sessionId)
    try {
      return rehydrateForWriteInner(sessionId, events, options)
    } finally {
      unpinResident(sessionId)
    }
  }

  function rehydrateForWriteInner(sessionId, events, options) {
    ensureForkSourceCapture()
    // 写批次只改**盘**：这里不清快照缓存、也不置列 stale（语义即如此，不是漏传参数）
    //
    // `invalidatePackedSnapshot(..., 'write')` 不带 `staleColumns` → 只累计
    // `snapshotCacheKeptOnAppend`（缓存保留，交给 EXTEND 续建）。内存侧真正的失效
    // 由 **eager Proxy**（`session.log[seq]=…`/`defineProperty`）与 `onMutate` 各自负责，
    // 所以这里不需要也不应该清缓存（清了会引入不必要的整份重建）。
    //
    // 顺带缓存这份记录：B 项的「判真身」第二个依据是 `record.keepEvents`（保留集里是
    // 改写后/改判后的**真身**），后面判定处直接用它，不再重复查。
    const writeRecord = compactRecordById({ id: sessionId })
    invalidatePackedSnapshot(writeRecord, 'write')
    // ## 方案 A 红线：**惰性事件绝不许落盘** —— 写盘前先全部物化成真身
    if (Array.isArray(events)) {
      // P3：先探测，只有存在 lazy 事件才分配新数组（普通无 lazy 批零分配短路）。
      let lazyCount = 0
      for (const event of events) if (isLazyEvent(event)) lazyCount += 1
      if (lazyCount > 0) {
        const materializedEvents = new Array(events.length)
        for (let index = 0; index < events.length; index += 1) {
          const event = events[index]
          materializedEvents[index] = isLazyEvent(event) ? materializeLazy(event) : event
        }
        events = materializedEvents
        stats.lazyEventsMaterializedForWrite += lazyCount
      }
    }
    /**
     * 回补失败的**显式契约**（不再用 `undefined` 让调用方猜）。
     *
     * 三种已知原因：
     * - `source-unreadable`：源盘读不到（无 rangeRead / 整批未取到真身）；
     * - `ledger-self`：账本把目标映射成自己（没有可用来源）；
     * - `frame-mismatch`：收窄读缺 seq / 回填后仍有壳。
     *
     * @param {string} reason - 失败原因。
     * @param {{ id?: string, seqs?: number[] }} [extra] - 定位信息。
     * @returns {{ ok: false, reason: string, id: string, seqs: number[] }} 失败收据。
     */
    const failWrite = (reason, extra = {}) => {
      const id = typeof extra.id === 'string' ? extra.id : sessionId
      const seqs = Array.isArray(extra.seqs) ? extra.seqs : []
      stats.writeUnfixed += 1
      diag(`WRITEPATH-REHYDRATE-FAIL reason=${reason} id=${shortId(id)} seqs=${seqs.length}`) //#FSP:9F75D
      return { ok: false, reason, id, seqs }
    }
    if (!Array.isArray(events) || events.length === 0) {
      // 收据契约（thx-write）：成功必须显式 `ok:true`，空批次同样算成功（没有要写的壳）。
      return { ok: true, events, repaired: 0, dropped: 0 }
    }
    // ## 前缀裁剪必须**拒绝**（跨层 seq 空洞，唯一能毁整份会话的一条）
    //
    // 机制（已确证）：裁剪只改**交给写侧的数组**，而宿主用**裁剪前**的
    // `batch.length` 推进 cursor（`vendor/persistence-jsonl.js:398/407/409`
    // `this.state.cursor += batch.length`）。于是磁盘上出现 seq 空洞，而且
    // **写成功、不报错** —— 整份会话从此不可读。
    //
    // 规则（用户/lead 定案）：写侧不得改变批次长度或 seq 起点。
    // 所以这里**不裁剪**：
    //   1. 先校验磁盘真实条数与 prepare 记录的已持久化条数一致（`cursor-1` 那一条必须
    //      读得回来且 seq 密集），不一致 → `failWrite('trim-mismatch')`；
    //   2. 一致但必须裁剪才能续写（写侧无法把新长度回传给宿主推进 cursor）→
    //      `failWrite('trim-mismatch')` 里的 `SFP-WRITE-TRIM-UNSUPPORTED`，绝不偷偷裁。
    // 后者的正确修法在宿主/接线侧（把裁剪后长度回传，或由宿主自己按 storedCount 切片）。
    if (options?.isMaterialized === true) {
      const cursor = persistedCounts.get(sessionId)
      if (Number.isInteger(cursor) && cursor > 0 && events.length > cursor
        && events[0]?.seq === 0 && events[cursor]?.seq === cursor) {
        // ① 磁盘真实条数校验：用 rangeRead 读回「最后一条已持久化事件」验 seq 密集。
        if (rangeRead === undefined) {
          stats.writeUnfixed += 1
          diag( //#FSP:9FEF6
            `[W9FEF6]  ${WRITE_TRIM_UNSUPPORTED} id=${shortId(sessionId)} cursor=${cursor}`
            + ' at=lib/windowed-log.js:rehydrateForWrite（无 rangeRead 无法校验磁盘条数，拒绝执行裁剪）',
          )
          return failWrite('trim-mismatch', { seqs: [cursor] })
        }
        let tail
        try {
          tail = rangeRead({ id: sessionId }, cursor - 1, cursor)
        } catch (error) {
          stats.writeUnfixed += 1
          diag( //#FSP:A00DE
            `[WA00DE]  ${WRITE_TRIM_MISMATCH} id=${shortId(sessionId)} cursor=${cursor}`
            + ` at=lib/windowed-log.js:rehydrateForWrite reason=${String(error?.message ?? error).slice(0, 160)}`,
          )
          return { ...failWrite('trim-mismatch', { seqs: [cursor] }), cause: error }
        }
        const lastStored = Array.isArray(tail) && tail.length === 1 ? tail[0] : undefined
        if (lastStored === undefined || lastStored?.seq !== cursor - 1) {
          stats.writeUnfixed += 1
          diag( //#FSP:A02F8
            `[WA02F8]  ${WRITE_TRIM_MISMATCH} id=${shortId(sessionId)} cursor=${cursor}`
            + ` at=lib/windowed-log.js:rehydrateForWrite got=${Array.isArray(tail) ? tail.length : String(tail)}`
            + '（磁盘真实条数与 prepare 记录不一致，拒绝裁剪/续写）',
          )
          return failWrite('trim-mismatch', { seqs: [cursor] })
        }
        // ② 磁盘一致，但裁剪会改变批次长度/seq 起点且无法回传 → 拒绝，不偷偷裁。
        stats.writeUnfixed += 1
        diag( //#FSP:A0523
          `[WA0523]  ${WRITE_TRIM_UNSUPPORTED} id=${shortId(sessionId)} cursor=${cursor}`
          + ` batch=${events.length} at=lib/windowed-log.js:rehydrateForWrite`
          + '（写侧不得改变批次长度/seq 起点；裁剪后的长度须由宿主/接线侧推进 cursor）',
        )
        return failWrite('trim-mismatch', { seqs: [cursor] })
      }
    }
    // ## 克隆安全的「可能被壳化区间」判据（正确性红线，优先于一切性能）
    //
    // fork 的父子会话共享同一批事件对象，子会话在 `profile.js` 零拷贝路径上会 `delete`
    // 掉共享对象上的骨架标记；父会话随后写盘时 `looksMinimalEvent` 认不出这条壳 →
    // **空正文壳被当真身写进磁盘**（静默损坏）。
    // 所以判据不能只看对象标记：`seq < prefixLength` 一律按"可能需要回补"处理
    //（`compactWriteHint` 与 `write-guard.js:516` 同一口径，克隆安全：只用 (sessionId, seq)）。
    const writeHint = typeof compactWriteHint === 'function'
      ? compactWriteHint(sessionId, (id) => {
        try {
          return sessions?.get?.(id) ?? recentSessionsById.get(id)
        } catch {
          return undefined
        }
      })
      : undefined
    let writePrefixLength = typeof writeHint?.prefixLength === 'number' ? writeHint.prefixLength : 0
    /**
     * A：前缀边界**现算**（本函数里所有「区间判据」的唯一取值口）。
     *
     * ## 为什么不能只用循环前那一次快照（历史事故）
     *
     * `refreshBoundary` 会在同一会话上把 `record.prefixLength` **改小**
     * （surface 前移 → `[新,旧)` 由「前缀壳」改判真身）。本函数在收集来源/回盘读之前
     * 取过一次快照，到判定处才用；期间边界一旦变化，判定用的就是**旧的大值**：
     * 那些"新落进前缀、对象标记又被克隆吃掉"的 seq 会与真身判据错位，
     * 结果是**壳被当成正文写盘**（不可逆）。所以判定处一律现算。
     *
     * `compactWriteHint` 返回的 `prefixLength` 是**活 getter**（直读 `record.prefixLength`），
     * 重读一次即 O(1)，不做任何遍历。读数与快照不同 → `writePrefixStaleDetected += 1`
     * （只增，不参与判定）。
     *
     * @returns {number} 当前前缀长度（>=0）。
     */
    const liveWritePrefixLength = () => {
      let now = writePrefixLength
      try {
        const live = writeHint?.prefixLength
        if (typeof live === 'number' && Number.isFinite(live) && live >= 0) now = live
      } catch {
        now = writePrefixLength
      }
      if (now !== writePrefixLength) {
        stats.writePrefixStaleDetected += 1
        writePrefixLength = now
      }
      return now
    }
    /**
     * **正文是否已清空**（B 项判据的前半）。
     *
     * 与写后内容校验（`WINDOW-WRITE-VERIFY`）同一口径：message 类看 `content`，
     * `tool/call` 看 `arguments`。其余类型**不算**「正文已清空」（结构事件本来就是空 data）。
     *
     * @param {object} event - 事件。
     * @returns {boolean} 正文是否为空。
     */
    const bodyEmptiedOf = (event) => {
      const type = event?.type
      const data = event?.data
      if (typeof type !== 'string' || data === null || typeof data !== 'object') return false
      if (type === 'user/message') {
        const content = data.content
        return !Array.isArray(content) || content.length === 0
      }
      if (type === 'system/message' || type === 'developer/message'
        || type === 'assistant/message' || type === 'tool/result') {
        const content = data.message?.content
        return !Array.isArray(content) || content.length === 0
      }
      if (type === 'tool/call') {
        const args = data.arguments
        return args === undefined || args === null || args === ''
          || (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)
      }
      return false
    }

    /**
     * **只有弱证据**（载荷被清）且**正文已清空**的条目 —— B 项判真身/判壳的对象。
     *
     * 「弱证据」= `shellEvidenceOf` 里出现 `isWeakShellEvidence`、且**没有任何强证据**；
     * 进程内标记（`isSkeletonEvent` / `isMinimizedShellPayloadEvent` / `SHELL_MINIMAL`）
     * 与合成 id 都不属于弱证据 → 这类条目**不走** B 的区间判据（照旧拒批）。
     *
     * @param {object} event - 待判事件。
     * @returns {boolean} 是否「弱证据 + 正文已清空」。
     */
    const isWeakEmptyCandidate = (event) => {
      if (event === null || typeof event !== 'object') return false
      if (isSkeletonEvent(event) || isMinimizedShellPayloadEvent(event)) return false
      if (event[SHELL_MINIMAL] === true || hasSyntheticId(event)) return false
      let evidence = []
      try {
        evidence = shellEvidenceOf(event)
      } catch {
        evidence = []
      }
      if (!evidence.some(isWeakShellEvidence)) return false
      if (evidence.some(isStrongShellEvidence)) return false
      return bodyEmptiedOf(event)
    }

    /**
     * B：**用区间/保留集判真身**（绝不只凭形状猜）。
     *
     * 判真身的两个依据（任一命中即可，均与内容形状无关）：
     *   1. `seq >= prefixLength` → 落在**尾部**（尾部按设计全是真身，壳只可能在前缀）；
     *   2. `record.keepEvents` 命中该 seq → 保留集里存的就是**改写后/改判后的真身**。
     *
     * 都不命中（`seq < prefixLength` 且不在保留集）→ 判**壳**（拒批，绝不写空正文）。
     *
     * @param {object} event - 待判事件（必须已有数字 seq）。
     * @param {number} prefixNow - **判定时**现算的前缀上界。
     * @returns {boolean} `true` = 判真身（不拒批、不回补）。
     */
    const weakEmptyRealByRange = (event, prefixNow) => {
      if (typeof event?.seq !== 'number') return false
      if (event.seq >= prefixNow) return true
      const keep = writeRecord?.keepEvents
      if (keep !== undefined && keep !== null && typeof keep.has === 'function' && keep.has(event.seq)) return true
      return false
    }
    // 快速路径：没有骨架就原样返回（正常发消息走这条，零开销）。
    let hasSkeleton = false
    const prefixAtScan = liveWritePrefixLength()
    for (const event of events) {
      if (looksMinimalEvent(event, sessionId)) { hasSkeleton = true; break }
      // 区间判据（克隆安全）：前缀内的 seq 即使标记全被删掉，也可能是有损壳 → 必须走回补
      if (prefixAtScan > 0 && typeof event?.seq === 'number' && event.seq < prefixAtScan) {
        hasSkeleton = true
        stats.writeShellRepairedByRange += 1
        break
      }
    }
    if (!hasSkeleton) return { ok: true, events, repaired: 0, dropped: 0 }
    if (rangeRead === undefined) {
      stats.writeUnfixed += 1
      diag(`WINDOW-WRITE-SKELETON 待写批次含骨架但未注入区间读取 id=${shortId(sessionId)}`) //#FSP:A20DB
      return failWrite('source-unreadable', {
        seqs: events.map(event => event?.seq).filter(seq => typeof seq === 'number'),
      })
    }
    // 收集来源：**按 sourceId 分组**（缺陷 D 第二层），每组只读自己的区间。
    //
    // 早先 `sourceId ??= skeletonSourceOf(event)` 只取第一条，然后整批用一个 id：
    // fork 出来的会话里继承段在父文件、自有段在本文件，单一 id 必然读不全。
    const bySource = new Map()
    let markerSources = 0
    const ledgerSource = sourceOfSession(sessionId)
    // ## 整份 seed（create/fork）→ 来源一律取账本，**完全不看事件标记**
    //
    // `.107`：dropped=76 里有 session/end-seed、developer/message、system/message，
    // 它们的 source 被标成**目标 id** —— 因为克隆后标记丢失/被重写成目标 id。
    // 但整份批次是 create/fork 的 seed，来源只能是账本里的源会话；一条都不该用目标 id。
    //
    // 判据：账本存在 + （materialize 整份落盘，或批次 seq 恰好覆盖 0..n-1）。
    const coversWholeLog = Array.isArray(events) && events.length > 0
      && events[0]?.seq === 0
      && events[events.length - 1]?.seq === events.length - 1
    const wholeSeed = ledgerSource !== undefined
      && (options?.isMaterialized === false || coversWholeLog)
    const selfCompleteSource = selfCompleteSessions.has(sessionId)
    if (wholeSeed && ledgerSource === sessionId) {
      // 冷读自足子会话：继承段就在子文件里，self 是合法来源（不是“无来源”）。
      if (selfCompleteSource) {
        stats.ledgerSelfSelfComplete = (stats.ledgerSelfSelfComplete ?? 0) + 1
        diag(`WRITEPATH-SRC-SELF-COMPLETE target=${shortId(sessionId)} seqs=${events.length}` //#FSP:A2809
          + ' at=lib/windowed-log.js:rehydrateForWrite（自足子文件，允许 self source）')
        // 自足整份写已完成：自映射与标志只服务这一次，避免长期账本/Set 只增不减。
        sessionSource.delete(sessionId)
        selfCompleteSessions.delete(sessionId)
        return { ok: true, events, repaired: 0, dropped: 0 }
      }
      // 账本把自己映射成自己 = 没有可用来源 → 拒绝（绝不猜、绝不读目标盘）
      diag(`WRITEPATH-SRC-WRONG target=${shortId(sessionId)} mapped=self action=reject`) //#FSP:A2A51
      return failWrite('ledger-self')
    }
    for (const event of events) {
      if (!looksMinimalEvent(event, sessionId) && event?.[SHELL_SOURCE] === undefined && ledgerSource === undefined) continue
      if (typeof event.seq !== 'number') continue
      const marked = event[SHELL_SOURCE]
      if (typeof marked === 'string' && marked !== '') markerSources += 1
      // 账本优先级最高：克隆会丢 Symbol，但 target→source 的映射不会丢。
      const id = wholeSeed
        ? ledgerSource
        : (ledgerSource ?? shellSourceOfEvent(event) ?? sessionId)
      const bucket = bySource.get(id)
      if (bucket === undefined) bySource.set(id, [event.seq])
      else bucket.push(event.seq)
    }
    if (bySource.size === 0) {
      // 命中了壳形状但分不出任何来源 → **拒绝**（不能把壳当真身写盘）。
      stats.writeUnfixed += 1
      diag(`WINDOW-WRITE-NO-SOURCE id=${shortId(sessionId)} batch=${events.length}（有壳但无来源，拒绝写盘）`) //#FSP:A2E2E
      // 拒绝必须是**显式收据**（thx-write 只认 {ok:false,…}；旧的 `undefined` 会让外层无法区分
      // "回补器坏了"与"数据确实补不回来"）。
      return failWrite('no-source', {
        seqs: events.map(event => event?.seq).filter(seq => typeof seq === 'number'),
      })
    }
    if (bySource.has(sessionId)) {
      const wrongSeqs = bySource.get(sessionId)
      if (ledgerSource !== undefined && ledgerSource !== sessionId) {
        // 读目标 id 的桶 → 合并进源桶（绝不按目标读盘）。
        bySource.delete(sessionId)
        const bucket = bySource.get(ledgerSource)
        if (bucket === undefined) bySource.set(ledgerSource, wrongSeqs)
        else bucket.push(...wrongSeqs)
        diag(`WRITEPATH-SRC-WRONG target=${shortId(sessionId)} mapped=${shortId(ledgerSource)} seqs=${wrongSeqs.length} action=redirect`) //#FSP:A31A9
      } else {
        // ## `action=degrade`：**逐 seq 级**判据（2026-12-14 真机 86cab85f 复盘）
        //
        // 走到这里 = 批次里有一批「看起来像壳」的事件，桶键恰好是 `sessionId` 自己
        // （`:9534` 的 `ledgerSource ?? … ?? sessionId` 兜底）。旧实现一律**整批拒绝**。
        //
        // 真机证据（重启后继续写旧会话 86cab85f，`reuse=8873 want=8874`）：
        //   `WRITEPATH-SRC-WRONG … action=degrade` → `WRITEGUARD-REJECT reason=ok-without-events`
        //   → diskBytes 完全不变，用户看到「发不出去」。
        // 因为旧判据是**整会话级**（`ledgerSource===undefined && inheritedCount===0 && prefixLength===0`），
        // 只有“全新会话”能过；**重启后继续写的旧会话**（`prefixLength>0`）一律被拒。
        //
        // 现在：offender 逐个 seq 判，只有「该 seq 落在可能被壳化的区间」才算违规：
        //   - `seq >= writePrefixLength`（本次新增的尾部）**不可能是壳** → 不计 offender；
        //   - `seq <  writePrefixLength` 且事件 `hasPayload === false`（无载荷）→ 不计 offender；
        //   - `seq <  writePrefixLength` 且**有载荷** → **真 offender** → 整批 fail-closed（不放宽）。
        // 全部 offender 都被排除 ⇒ 放弃回补、按真身放行（`ok:true`, `repaired:0`）。
        const livePrefix = typeof liveWritePrefixLength === 'function' ? liveWritePrefixLength() : writePrefixLength
        // ## W-06（2026-12-14）：拿不到写水位时**不许默认放行**
        //
        // 旧判据 `livePrefix > 0 && seq >= livePrefix` 在 livePrefix <= 0 / 非数 / undefined 时把
        // 整个"尾部"豁免掉：window 线拿不到水位 -> 全部 seq 都被当尾部 -> 判据失效、静默放行。
        // 现在三档：有限且 >0 才是真尾部（可豁免）；<=0 / NaN / undefined → 无从判断 → 一律按 offender。
        const prefixKnown = typeof livePrefix === 'number' && Number.isFinite(livePrefix) && livePrefix > 0
        if (!prefixKnown) {
          stats.writeDegradePrefixUnknown = (stats.writeDegradePrefixUnknown ?? 0) + 1
          if (!writeDegradePrefixUnknownLogged) {
            writeDegradePrefixUnknownLogged = true
            diag('SFP-WRITE-DEGRADE-PREFIX-UNKNOWN target=' + shortId(sessionId) + ' livePrefix=' + String(livePrefix) + ' seqs=' + wrongSeqs.length + ' at=lib/windowed-log.js:rehydrateForWrite') //#FSP:A3B69
          }
        }
        // P10：wrongSeqs 通常很小；用 Set 单次遍历 events 只收集命中的 offender，
        // 避免为整批建 Map（100k 事件 = O(n) 额外内存）。
        const wrongSet = new Set(wrongSeqs)
        const eventBySeq = new Map()
        for (const item of events) {
          const itemSeq = item?.seq
          if (typeof itemSeq === 'number' && wrongSet.has(itemSeq)) eventBySeq.set(itemSeq, item)
        }
        const offenderSeqs = []
        for (const seq of wrongSeqs) {
          if (typeof seq !== 'number') continue
          if (prefixKnown && seq >= livePrefix) {
            stats.writeDegradeTailSeq = (stats.writeDegradeTailSeq ?? 0) + 1
            continue
          }
          const offenderEvent = eventBySeq.get(seq)
          // ## N-1（写面）：改三态。`known-empty` → 不计 offender；`known-real` → 计；
          // `unknown` → **计 offender**（写盘不许写"判不了"的事件），并记 `notePayloadUnjudged('write')`。
          const offenderState = offenderEvent !== undefined && offenderEvent !== null
            ? payloadSurfaceOf(offenderEvent)
            : undefined
          if (offenderState === PAYLOAD_SURFACE_UNKNOWN) {
            notePayloadUnjudged('write', offenderEvent)
            stats.payloadUnjudgedWrite = (stats.payloadUnjudgedWrite ?? 0) + 1
          }
          if (offenderEvent !== undefined && offenderState === PAYLOAD_SURFACE_KNOWN_EMPTY) {
            stats.writeDegradeNoPayloadOffender = (stats.writeDegradeNoPayloadOffender ?? 0) + 1
            diag( //#FSP:A4263
              `SFP-WRITE-DEGRADE-NOPAYLOAD-OFFENDER target=${shortId(sessionId)} seq=${seq} type=${String(offenderEvent?.type)}`
              + ` prefix=${String(livePrefix)} at=lib/windowed-log.js:rehydrateForWrite`
            )
            continue
          }
          offenderSeqs.push(seq)
        }
        if (offenderSeqs.length === 0) {
          stats.writeDegradeAllowBatch = (stats.writeDegradeAllowBatch ?? 0) + 1
          bySource.delete(sessionId)
          diag( //#FSP:A4453
            `WRITEPATH-SRC-WRONG target=${shortId(sessionId)} seqs=${wrongSeqs.length} action=degrade-allow`
            + ` prefix=${String(livePrefix)} offenders=0`
            + ' at=lib/windowed-log.js:rehydrateForWrite（逐 seq 判：全部落在尾部新增区或无载荷 → 放弃回补、按真身放行）',
          )
          return { ok: true, events, repaired: 0, dropped: 0 }
        }
        // ## issue #14 第 1 条（2026-12-14）：**保守放行**）
        //
        // 现场：正常正文里夹空白块（`content[1].text=''` / `'  '`）会产生**弱证据**
        // `payload-emptied:content[N].text`；`payloadSurfaceOf` 仍是 `known-real`。
        // 旧实现把它算作 offender → `source-self-shelled` → 整批拒写（消息发不出去）。
        //
        // 放行条件（**七个同时成立**，缺一不可；其余一律走原守卫）：
        //   ① `options.isMaterialized === true`（整份 materialize 落盘，不是 fork seed）；
        //   ② 无外源（`ledgerSource === undefined`，不是继承/子会话）；
        //   ③ `prefixKnown && livePrefix === 0`（无法用前缀证明任何一条是旧壳）；
        //   ④ 批次 seq **严格连续**且**不属于继承段**（`seq >= inheritedCount`）；
        //   ⑤ **无壳标记**（`!looksMinimalEvent` 且无 `SHELL_SOURCE`）；
        //   ⑥ 疑点**仅弱证据**（无强证据）；
        //   ⑦ 该条**有真实载荷**（`payloadSurfaceOf === known-real`）。
        // 再加一条**元数据核对**：用一次区间读的 `availableEnd` 证明批次首 seq 已落盘
        // （索引完整、无坏尾）。核对不过 → 不放行。
        const batchContiguous = events.length > 0 && events.every((event, index) =>
          typeof event?.seq === 'number' && event.seq === events[0].seq + index)
        const inheritedCount14 = typeof options?.inheritedEventCount === 'number' ? options.inheritedEventCount : 0
        const noInheritedSeq = events.every((event) => typeof event?.seq !== 'number' || event.seq >= inheritedCount14)
        // ## issue #15 修法 A（2026-12-14）：**显式骨架标记**与**弱证据**分开判
        //
        // 旧实现用 `looksMinimalEvent` 判"无壳标记"，但那个函数对**弱证据**也返回 true
        // （正常正文里夹一个空文本块就命中）→ `noShellMark` 恒 false → 在 `metadataOk()`
        // 之前短路 → **放行路径一次都没执行（reads=0）**。
        //
        // 现在 `noShellMark` 只看**显式**标记（三处来源），弱证据交给下面的
        // `onlyWeakEvidence` 单独判（作为另一条独立条件）：
        //   ① 本进程 packed 壳 WeakSet（`isShellMarked`）；
        //   ② 形状侧骨架（`isSkeletonEvent`：`data.__sfpShell` / 合成 id 等显式指纹）；
        //   ③ 事件自带的来源标记 `SHELL_SOURCE`（有即为"别人给的壳"）。
        const noShellMark = events.every((event) => payloadSurfaceOf(event) !== PAYLOAD_SURFACE_UNKNOWN
          && event?.[SHELL_SOURCE] === undefined
          && !isShellMarked(event)
          && !isSkeletonEvent(event))
        const onlyWeakEvidence = offenderSeqs.every((seq) => {
          const ev = eventBySeq.get(seq)
          if (ev === undefined || payloadSurfaceOf(ev) !== PAYLOAD_SURFACE_KNOWN_REAL) return false
          const evidence = shellEvidenceOf(ev)
          return !evidence.some(isStrongShellEvidence)
        })
        // ## issue #15 修法 B：元数据核对 = 「**空读 + 盘尾一致**」
        //
        // 旧实现 `meta.clamped === true → return false`：`range-reader` 的
        // `clamped = to > availableEnd`，而正常追加时 `firstSeq === availableEnd`、
        // `to = firstSeq + 1` ⇒ **clamped 必然 true** ⇒ 即使索引完整也永远放行不了。
        // 而"空读 + clamped"恰恰**正是**我们要的形态（要写的 seq 还不存在）。
        //
        // 新判据（全部满足才放行）：
        //   - `truncated !== true`（不是半写帧）；
        //   - `tailCorrupt !== true`（盘尾不可解析）；
        //   - `availableEnd === firstSeq`（**精确相等**：盘上正好结束在批次起点，
        //     即"这些 seq 都还不存在"）；`availableEnd < firstSeq` 说明中间有缺口 → 拒。
        // 失败原因码：`meta-missing` / `meta-truncated` / `meta-tailcorrupt` / `meta-not-at-end`。
        const metadataReject = (reason) => {
          stats.selfShelledMetaRejects = (stats.selfShelledMetaRejects ?? 0) + 1
          diag( //#FSP:A5693
            `SFP-WRITE-SELF-SHELLED-META-REJECT target=${shortId(sessionId)} reason=${reason}`
            + ' at=lib/windowed-log.js:rehydrateForWrite（元数据核对不过 → 走原守卫）',
          )
          return false
        }
        const metadataOk = () => {
          if (typeof rangeRead !== 'function' || events.length === 0) return metadataReject('meta-missing')
          const firstSeq = events[0].seq
          try {
            rangeRead({ id: sessionId }, firstSeq, firstSeq + 1, { src: 'self-shelled-meta' })
            const meta = typeof rangeRead.lastReadMeta === 'function' ? rangeRead.lastReadMeta() : undefined
            if (meta === undefined) return metadataReject('meta-missing')
            if (meta.truncated === true) return metadataReject('meta-truncated')
            if (meta.tailCorrupt === true) return metadataReject('meta-tailcorrupt')
            // 空读 + 盘尾恰在批次起点（clamped 在这时**正常为 true**，不再作否决条件）。
            return typeof meta.availableEnd === 'number' && meta.availableEnd === firstSeq
          } catch {
            return metadataReject('meta-missing')
          }
        }
        // 注意：`prefixKnown` 的定义是 `livePrefix > 0`，**不能**与 `livePrefix === 0` 同时成立。
        // 本条件的本意就是"前缀为零（无法按前缀证明）"这一情形，故直接判 `livePrefix === 0`
        // 且 `livePrefix` 是**数字**（拿不到前缀（undefined）时不放行）。
        if (options?.isMaterialized === true && ledgerSource === undefined
          && livePrefix === 0 && batchContiguous && noInheritedSeq && noShellMark && onlyWeakEvidence
          && metadataOk()) {
          stats.selfShelledMetadataAllows = (stats.selfShelledMetadataAllows ?? 0) + 1
          diag( //#FSP:A5DC3
            `SFP-WRITE-SELF-SHELLED-ALLOW target=${shortId(sessionId)} offenders=${offenderSeqs.length}`
            + ' at=lib/windowed-log.js:rehydrateForWrite（七个条件齐备 + 元数据核对通过 → 放行，不是整批拒写）',
          )
          return { ok: true, events, repaired: 0, dropped: 0 }
        }
        // ## F1：fork 首写（isMaterialized=false + inherited>0 的连续 seed）放行。
        if (forkFirstWriteAllowance({
          events,
          isMaterialized: options?.isMaterialized,
          inheritedCount: inheritedCount14,
          ledgerSource,
          hasProvenSource: typeof forkParentSourceById.get(sessionId) === 'string',
        })) {
          stats.selfShelledForkAllows = (stats.selfShelledForkAllows ?? 0) + 1
          diag(`SFP-WRITE-SELF-SHELLED-FORK-ALLOW target=${shortId(sessionId)} offenders=${offenderSeqs.length} inherited=${inheritedCount14} at=lib/windowed-log.js:rehydrateForWrite（fork 首写 seed：弱证据 known-real 放行）`) //#FSP:A60E8
          return { ok: true, events, repaired: 0, dropped: 0 }
        }
        stats.selfShelledRejects = (stats.selfShelledRejects ?? 0) + 1
        diag(`WRITEPATH-SRC-WRONG target=${shortId(sessionId)} seqs=${wrongSeqs.length} action=degrade`) //#FSP:A6270
        diag( //#FSP:A62E6
          `SFP-WRITE-DEGRADE-OFFENDERS target=${shortId(sessionId)} prefix=${String(livePrefix)}`
          + ` offenders=${offenderSeqs.length} seqs=[${offenderSeqs.slice(0, 8).join(',')}]`
          + ' at=lib/windowed-log.js:rehydrateForWrite（落在壳化区间且有载荷 → 整批拒写）',
        )
        return failWrite('source-self-shelled', { seqs: offenderSeqs })
      }
    }
    diag( //#FSP:A648A
      `WRITEPATH-SRC target=${shortId(sessionId)}`
      + ` source=${[...bySource.keys()].map((x) => shortId(x)).join(',')}`
      + ` by=${ledgerSource !== undefined ? 'ledger' : (markerSources > 0 ? 'marker' : 'fallback')}`,
    )
    // ---- 观测：先量清楚生产到底传多少（区分「增量」与「整份物化」）----
    //
    // 只在批次含骨架时打（本函数无骨架时已提前返回，正常发消息不会刷日志）。
    // batch ≈ 新事件数 = 增量追加；batch ≈ logLen = 整份物化。
    // 必须在扩窗之前打。
    {
      let logLen
      try {
        const liveForLen = sessions.get(sessionId)
        if (liveForLen !== undefined && liveForLen !== null) logLen = liveForLen.log?.length
      } catch {
        logLen = undefined
      }
      let sn = 0
      for (const event of events) if (isSkeletonEvent(event)) sn += 1
      diag( //#FSP:A681F
        'WINDOW-WRITE-BATCH id=' + shortId(sessionId) + ' batch=' + events.length
        + (typeof logLen === 'number' ? ' logLen=' + logLen + ' skeletons=' + sn : ' skeletons=' + sn),
      )
    }
    const startedAt = Date.now()
    const bySeq = new Map()
    const failedSources = new Set()
    // ---- 治本：活会话首次写入即**永久退出窗口化**（之后写盘零回盘）----
    //
    // 失败（返回负值）时不退出，继续走下面的 T1/T2 治标路径 + 安全阀。
    // ---- 临时扩窗：把冷区骨架就地换成真身（写盘那一刻批次里不再有骨架）----
    let liveSession
    try {
      liveSession = sessions.get(sessionId)
    } catch {
      liveSession = undefined
    }
    let expanded
    if (liveSession !== undefined && liveSession !== null) {
      expanded = expandWindowForWrite(liveSession, bySource, bySeq)
    }
    // 策略 C：**扩窗态一直保持**（活跃会话就该是全量，DSH 原生也这样）。
    // 收回时机只有：`session/disposed`、`stop()`、会话关闭/驱逐。
    // **不引入任何时间常数**：不会出现「打字超过 30 s 下一条消息又赶 8 s」。
    const finish = (result) => {
      if (expanded !== undefined) {
        stats.windowWriteExpand += 1
        if (typeof liveSession.id === 'string') {
          const entry = writeExpanded.get(liveSession.id)
          if (entry !== undefined) entry.at = Date.now()
        }
        diag( //#FSP:A6DF1
          `WINDOW-WRITE-EXPAND expand=${expanded.expanded}`
          + ` reuse=${expanded.reused === true ? 1 : 0} restore=0`
          + ` cost=${Date.now() - expanded.startedAt}ms id=${shortId(sessionId)}`,
        )
      }
      return result
    }
    // 复用已扩态时 bySeq 为空：直接从已真身的 log 取（不读盘）。
    if (bySeq.size === 0 && expanded !== undefined && expanded.reused === true && liveSession !== undefined) {
      for (const event of events) {
        if (!isSkeletonEvent(event)) continue
        const real = liveSession.log[event.seq]
        if (real !== undefined && real !== null && !isSkeletonEvent(real)) bySeq.set(event.seq, real)
      }
    }
    if (bySeq.size === 0) {
    for (const [id, seqs] of bySource) {
      // T1：只读本批骨架 seq 的**最小覆盖区间**（多段合并；绝不 0..MAX 整份读）。
      const runs = boundedRuns(seqs)
      const real = []
      let readErr = null
      for (const [lo, hi] of runs) {
        try {
          const part = rangeRead({ id }, lo, hi + 1, { src: 'rehydrate-range' })
          if (Array.isArray(part)) {
            // P0-1：读回**少于请求条数** = 索引收窄/半写帧的直接证据（后续空读不可信）
            noteRangeShort(id, hi - lo + 1, part.length)
            real.push(...part)
          }
        } catch (error) { readErr = error; break }
      }
      diag(`WRITEPATH-RANGE lo=${runs[0]?.[0] ?? -1} hi=${runs[runs.length - 1]?.[1] ?? -1} reads=${runs.length} src=${shortId(id)} fallback=1`) //#FSP:A738B
      if (readErr !== null) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 回盘异常 id=${shortId(id)} ${String(readErr)}`) //#FSP:A7487
        continue
      }
      if (real.length === 0) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 回盘失败 id=${shortId(id)}`) //#FSP:A7562
        continue
      }
      for (const event of real) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
    }
    // ---- T2 兜底：窄区间读空/异常时，整份读该来源再取真身 ----
    //
    // 生产实测（2026-12-08）：宿主 `materialize()` 会带着**整条 log** 调
    // `persistBatch`，窗口化会话的冷区全是骨架 → 必须全部回盘成真身才写。
    // 窄区间读在某些路径上返回空（负缓存 / 索引未命中 / 跨工作区定位），
    // 此时整批被拒绝，而拒绝异常被宿主吞掉，表现为
    // **消息发不出去且界面无任何报错**（用户实际遇到的那次故障）。
    //
    // 所以这里补一层兜底：整份解码该会话文件，代价是一次全量解码，但能保证
    // 写成功。只对 T1 失败的来源做，正常路径零开销。
    const needT2 = failedSources.size > 0 || bySeq.size === 0
    if (needT2) {
      for (const [id, seqs] of bySource) {
        if (failedSources.size > 0 && !failedSources.has(id)) continue
        // 只读该来源本批骨架 seq 的最小覆盖区间（多段合并；绝不整份读）。
        const runs = boundedRuns(seqs)
        const realT2 = []
        let readErr = null
        for (const [lo, hi] of runs) {
          try {
            const part = rangeRead({ id }, lo, hi + 1, { src: 'rehydrate-write-t2' })
            if (Array.isArray(part)) {
              // P0-1：同 T1，短读 = 索引收窄证据
              noteRangeShort(id, hi - lo + 1, part.length)
              realT2.push(...part)
            }
          } catch (error) { readErr = error; break }
        }
        diag(`WRITEPATH-RANGE lo=${runs[0]?.[0] ?? -1} hi=${runs[runs.length - 1]?.[1] ?? -1} reads=${runs.length} src=${shortId(id)} fallback=2`) //#FSP:A7C57
        if (readErr !== null) {
          diag(`WINDOW-WRITE-SKELETON 区间读异常 id=${shortId(id)} ${String(readErr)}`) //#FSP:A7D19
          continue
        }
        if (realT2.length === 0) {
          diag(`WINDOW-WRITE-SKELETON 区间读为空 id=${shortId(id)}`) //#FSP:A7DC3
          continue
        }
        for (const event of realT2) {
          if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
        }
        const lackedT2 = missingCountOf(bySeq, seqs)
        if (lackedT2 > 0) diag(`WINDOW-WRITE-SKELETON 整份读仍缺 id=${shortId(id)} 缺=${lackedT2}/${seqs.length}`) //#FSP:A7EF6
        diag(`WINDOW-WRITE-SKELETON 整份读兜住 id=${shortId(id)} events=${realT2.length}`) //#FSP:A7F6A
      }
    }
    }
    // 一个来源都读不到 → 整批拒绝（调用方抛错，宁可写失败不可写坏）。
    // 注意：这里**必须**打 diag——早先直接 `return undefined`，拒绝异常被宿主
    // 吞掉后表现为「静默不写盘」，是那次故障最难查的地方。
    if (bySeq.size === 0) {
      diag( //#FSP:A8128
        `WINDOW-WRITE-SKELETON 回盘彻底失败 id=${shortId(sessionId)}`
        + ` sources=${bySource.size} failedSources=${failedSources.size}`
        + '（T1 窄区间 + T2 整份读均未取到真身，拒绝整批写盘）',
      )
      return finish(failWrite('source-unreadable'))
    }
    // ## 账本存在（create/fork）时的整份读兜底（V2 空正文的根因修复）
    //
    // seed 被克隆过 → Symbol/WeakSet 全丢 → 形状上仍能看出「空正文」；
    // 但按「本批 seq 的最小覆盖区间」读可能被截断（`.107`：hi=100678 而源更长），
    // 于是部分 seq 拿不到真身。这里对账本源做**一次整份读**把它补满。
    let sourceMaxSeq = -1
    if (ledgerSource !== undefined && bySeq.size < events.length) {
      // ## CV-03（2026-12-14）：**禁止整份读** `rangeRead(0, 0x7fffffff)`
      //
      // DECISIONS §5.6 明确禁止（真机 3–5 s，.107 上 17 s）。原来这一行在"本批还有缺"
      // 时把**整个会话文件**解一遍，只为补几条 seq。
      // 现在：只读**本批仍缺的 seq** 的最小覆盖区间（`boundedRuns` 多段合并），
      // 与 T1 同口径；仍读不到 → fail-open（不扩开、不整份读）+ 唯一码。
      const missingSeqs = []
      for (const event of events) {
        const seq = event?.seq
        if (typeof seq === 'number' && !bySeq.has(seq)) missingSeqs.push(seq)
      }
      try {
        let added = 0
        if (missingSeqs.length > 0) {
          for (const [lo, hi] of boundedRuns(missingSeqs)) {
            const part = rangeRead({ id: ledgerSource }, lo, hi + 1, { src: 'writepath-missing-runs' })
            if (!Array.isArray(part)) continue
            for (const event of part) {
              if (typeof event?.seq !== 'number') continue
              if (event.seq < lo || event.seq > hi) continue
              if (!bySeq.has(event.seq)) { bySeq.set(event.seq, event); added += 1 }
            }
          }
        }
        diag( //#FSP:A892E
          `WRITEPATH-MISSING-RUNS src=${shortId(ledgerSource)} missing=${missingSeqs.length}`
          + ` added=${added} bySeq=${bySeq.size} at=lib/windowed-log.js:rehydrateForWrite`
          + '（只读本批缺失 seq 的最小覆盖区间，绝不整份扩开）',
        )
        if (added === 0 && missingSeqs.length > 0) {
          stats.sourceRunReadMiss = (stats.sourceRunReadMiss ?? 0) + 1
          diag( //#FSP:A8AE1
            `SFP-SOURCE-RUN-READ-MISS src=${shortId(ledgerSource)} missing=${missingSeqs.length}`
            + ' at=lib/windowed-log.js:rehydrateForWrite（稀疏读未补到 → fail-open，不整份读）',
          )
        }
      } catch (error) {
        // ## 失败即拒绝（这是「缺陷 1」的使能条件）
        //
        // 早先只 diag 就继续：整份读失败后 bySeq 不完整，后面的组装会把「读不到」
        // 当成「源里没有」，于是弱证据壳被当作真身写出（不可逆空正文）。
        // 现在：置失败位 → `failWrite('source-unreadable')` → **不进组装阶段**，
        // 且把原始错误挂进拒绝收据的 `cause`（诊断链不丢）。
        stats.writeUnfixed += 1
        diag( //#FSP:A8DFE
          `[WA8DFE]  ${WRITE_FULLREAD_FAIL} id=${shortId(sessionId)} src=${shortId(ledgerSource)}`
          + ` at=lib/windowed-log.js:rehydrateForWrite reason=${String(error?.message ?? error).slice(0, 160)}`,
        )
        return finish({
          ...failWrite('source-unreadable', {
            seqs: events.map((item) => item?.seq).filter((seq) => typeof seq === 'number'),
          }),
          cause: error,
        })
      }
    }
    // 源最大 seq：不依赖 fullread 是否执行（否则 create/fork 的目标自有收尾事件
    // 会因为 sourceMaxSeq=-1 而被当成「补不到的壳」计入 dropped，导致整批拒绝）。
    if (sourceMaxSeq < 0) {
      for (const key of bySeq.keys()) {
        if (typeof key === 'number' && key > sourceMaxSeq) sourceMaxSeq = key
      }
    }
    const out = []
    let repaired = 0
    let dropped = 0
    // 账本存在 = create/fork：seed 可能被克隆过（Symbol 全丢），此时**整批**都要按源真身替换，
    // 不能只替换 isSkeletonEvent 为真的那些（否则空正文会被原样写盘）。
    const replaceAll = ledgerSource !== undefined
    // ## 写盘分块同步观测（不改判定）：每 4096 条一行，卡死时最后一行即进度。
    const tWriteLoop = Date.now()
    let tWriteChunk = tWriteLoop
    let writeLoopIndex = 0
    let writeSuspects = 0
    const evidenceBefore = evidenceCallCount
    for (const event of events) {
      const markedShell = looksMinimalEvent(event, sessionId)
      // ## 区间判据（克隆安全）：前缀内的 seq 一律按"可能需要回补"处理，
      // 即使对象上已没有任何骨架标记（fork 场景被子会话 delete 掉）。
      //
      // **判定处现算**（A）：`refreshBoundary` 可能在本轮回盘读期间把
      // `record.prefixLength` 改小，用循环前的旧快照会让判据与世界错位。
      const prefixNow = liveWritePrefixLength()
      const seqInPrefix = prefixNow > 0 && typeof event?.seq === 'number' && event.seq < prefixNow
      const needsRepair = markedShell || seqInPrefix
      writeLoopIndex += 1
      if (needsRepair) writeSuspects += 1
      if (writeLoopIndex % 4096 === 0) {
        packedProgress(`WRITE-CHUNK done=${writeLoopIndex} ms=${Date.now() - tWriteChunk} suspect=${writeSuspects}`)
        tWriteChunk = Date.now()
      }
      if (!replaceAll && !needsRepair) { out.push(event); continue }
      const hit = bySeq.get(event.seq)
      // 只有“源里找不到”才是失败；源里找到的就是磁盘原文（不能再用形状判定它“像壳”）。
      //
      // `.107` / 本地实测：源文件里 `developer/message`、`system/message` 真的存在
      // `content: []` 的合法事件（seq 78560-78568 等 41 条）；
      // 用形状判定它们“像壳”→ 误判回补失败 → 整批拒绝。
      if (hit === undefined) {
        // ## 区间判据命中但回补不到真身 → **不许静默放行**，整批拒绝
        if (seqInPrefix) {
          stats.writeShellUnrepairable += 1
          diag( //#FSP:A9A27
            `SFP-WRITE-SHELL-UNREPAIRABLE id=${shortId(sessionId)} seq=${event.seq}`
            + ` prefixLength=${prefixNow} at=lib/windowed-log.js:rehydrateForWrite`
            + '（前缀区间内事件回补不到真身 → 拒绝整批，绝不把壳写盘）',
          )
          return finish(failWrite('shell-unrepairable', { seqs: [event.seq] }))
        }
        // 拿不到真身：真身事件原样保留；**壳/空正文一律整批拒绝**（绝不静默写空正文）
        if (!needsRepair) { out.push(event); continue }
        // ## 超出源范围的 seq **不许仅凭 seq 越界就放行**
        //
        // 目标自有的尾部事件（create/fork 收尾）在源里当然找不到，但「源里没有」
        // 不等于「它是真身」：弱证据壳也会走到这里，原样 push 就把空正文永久写出，
        // 而且事后重读**零报错**（验证只看 `content.length`，长度 1 就算非空）。
        // 所以按证据分级处置：
        //   - 强证据 → `failWrite('frame-mismatch')`（整批拒绝）；
        //   - 无强证据但**内存有真载荷、盘上那份没有** → 判壳，`failWrite('frame-mismatch')`；
        //   - 其余（无强证据 + 内存也没正文可丢）→ 放行 + 计数 + `SFP-WRITE-TAIL-ALLOWED`。
        if (sourceMaxSeq >= 0 && typeof event.seq === 'number' && event.seq > sourceMaxSeq) {
          if (shellEvidenceOf(event).some(isStrongShellEvidence)) {
            diag(modelSelectionLine(WRITE_TAIL_STRONG_EVIDENCE, sessionId, event.seq, 'rehydrateForWrite')) //#FSP:AA016
            return finish(failWrite('frame-mismatch', { seqs: [event.seq] }))
          }
          // ## A5：三态 —— `unknown` 不当作"载荷丢失"（那样会误拒写）。
          const eventState = payloadSurfaceOf(event)
          const srcStateA5 = payloadSurfaceOf(bySeq.get(event.seq))
          const payloadLost = eventState === PAYLOAD_SURFACE_UNKNOWN || srcStateA5 === PAYLOAD_SURFACE_UNKNOWN
            ? (notePayloadUnjudged('write', event), stats.payloadUnjudgedWrite = (stats.payloadUnjudgedWrite ?? 0) + 1, false)
            : eventState === PAYLOAD_SURFACE_KNOWN_REAL && srcStateA5 !== PAYLOAD_SURFACE_KNOWN_REAL
          if (payloadLost) {
            diag(modelSelectionLine(WRITE_TAIL_PAYLOAD_LOST, sessionId, event.seq, 'rehydrateForWrite')) //#FSP:AA332
            return finish(failWrite('frame-mismatch', { seqs: [event.seq] }))
          }
          // ## 缺口 2：`seq > sourceMaxSeq` **不等于**「宿主新追加」
          //
          // 与 `write-guard.repairBatch` 的 `probeBeyond` 三态同口径：
          //   - `beyond-tail`（源盘该 seq 之后没有任何事件）→ 才是新事件，放行；
          //   - `hole`（源盘 seq+1 还有事件）→ 这是**磁盘中间空洞**，按新事件放行会在
          //     空洞位置插入错序事件；
          //   - `unknown`（读失败/无法判定）→ 保守不放行。
          const beyond = probeBeyond(sessionId, event.seq)
          if (beyond !== 'beyond-tail') {
            diag( //#FSP:AA673
              `[WAA673]  ${WRITE_TAIL_HOLE} id=${shortId(sessionId)} seq=${event.seq}`
              + ` reason=${beyond} sourceMax=${sourceMaxSeq} at=lib/windowed-log.js:rehydrateForWrite`,
            )
            return finish(failWrite('frame-mismatch', { seqs: [event.seq] }))
          }
          out.push(event)
          stats.tailAllowed += 1
          diag(modelSelectionLine(WRITE_TAIL_ALLOWED, sessionId, event.seq, 'rehydrateForWrite')) //#FSP:AA7F2
          continue
        }
        // 回盘不到真身 → **整批拒绝**（缺陷 E）。
        //
        // 早先这里是「丢弃该条、继续写其余」。这是错的：宿主
        // `persistence.append()` 要求批次 seq 从 `observedLength` 起**连续**，
        // 少一条立刻抛
        //
        //     append seq mismatch: expected 54996 at index 54996, got 54997
        //
        // 结果是**一条都写不进去**，而错误信息完全暴露不出根因（用户看到的是
        // seq mismatch，真实原因是骨架回盘失败）。比写坏更难查。
        //
        // 所以改成整批拒绝，让 `index.js` 抛
        // `refusing to persist window skeletons`——错误信息直接指向真因，
        // 且绝不产生 seq 空洞。
        //
        // ## 绝对不要重排 seq
        //
        // `session/title.data.messageSeqs`、`image/offload.data.targets[].seq`、
        // `sourceEventSeqs`、`command/done.data.sourceEventSeq`、
        // `compaction.shadowedSeqs` 全部硬引用**绝对 seq**。重排等于让所有引用
        // 指向错误的事件——那种损坏比缺一条隐蔽得多，绝不允许。
        // ## B：弱证据 + 正文已清空 → 用**区间/保留集**判真身，绝不只凭形状猜
        //
        // 判真身（`seq >= prefixLength` 尾部，或命中 `record.keepEvents`）：放行，
        // **不拒批、不回补**（回补也回补不到，硬拒会把合法空正文的会话整批堵死）。
        // 判壳（`seq < prefixLength` 且不在保留集）：落到下面的整批拒绝（绝不写空正文）。
        if (isWeakEmptyCandidate(event)) {
          if (weakEmptyRealByRange(event, prefixNow)) {
            stats.writeWeakEmptyRealByRange += 1
            out.push(event)
            continue
          }
          stats.writeWeakEmptyShellRejected += 1
        }
        dropped += 1
        stats.writeDropped += 1
        diag( //#FSP:AB020
          `WINDOW-WRITE-DROP id=${shortId(sessionId)} seq=${event.seq} ${event.type}`
          + ` source=${shortId(skeletonSourceOf(event) ?? sessionId)}`
          + '（整批拒绝，避免 seq 空洞）',
        )
        continue
      }
      // ## B4：`replaceAll` 复制盘上**弱证据壳**前必须比对载荷
      //
      // `replaceAll`（create/fork 带账本）会把盘上那份直接 `out.push(hit)`。若源盘那份
      // 本身就是弱证据壳（载荷被清空），就会原样复制进新会话。两层判据：
      //   ① `hasRealPayload` 快速路径（粗粒度）；
      //   ② **逐条弱证据路径**比对（与 `write-guard` ④ 同语义）：对盘上那份的每条弱证据名
      //      `payload-emptied:<路径>`，用 `payloadValueAt` 取**内存侧替换前**与**盘上**的同
      //      路径值，`isNonEmptyPayloadValue(mem) && !isNonEmptyPayloadValue(hit)` → 载荷丢失
      //      → 拒绝复制。覆盖 `hasRealPayload` 覆盖不到的类型/字段
      //      （`tool/ptc-dispatch.arguments` 对象、`request/header.tools[*].description`、`title` …）。
      // 两侧都无载荷（合法空正文）→ 允许复制并计数（唯一码，非静默）。
      const hitWeakEvidence = shellEvidenceOf(hit).filter(isWeakShellEvidence)
      const hitWeakShell = hitWeakEvidence.length > 0
      if (hitWeakShell) {
        // 先做**逐条路径**比对（更精确、能给出 `evidence=<路径>`）；路径比对给不出结论时
        // 再回落到 `hasRealPayload` 粗粒度快速判据（覆盖没有路径映射的类型/字段）。
        let lostPath = ''
        for (const name of hitWeakEvidence) {
          const memValue = payloadValueAt(event, name)
          const hitValue = payloadValueAt(hit, name)
          if (isNonEmptyPayloadValue(memValue) && !isNonEmptyPayloadValue(hitValue)) {
            lostPath = name
            break
          }
        }
        // ## A5：三态 —— 只有"内存有正文且盘上确定没有"才算丢正文；
        // `unknown` 判不了 → 不记 lostPath（只计 unjudged），避免误判成数据丢失。
        if (lostPath === '') {
          const memState = payloadSurfaceOf(event)
          const hitState = payloadSurfaceOf(hit)
          if (memState === PAYLOAD_SURFACE_UNKNOWN || hitState === PAYLOAD_SURFACE_UNKNOWN) {
            notePayloadUnjudged('write', memState === PAYLOAD_SURFACE_UNKNOWN ? event : hit)
            stats.payloadUnjudgedWrite = (stats.payloadUnjudgedWrite ?? 0) + 1
          } else if (memState === PAYLOAD_SURFACE_KNOWN_REAL && hitState !== PAYLOAD_SURFACE_KNOWN_REAL) {
            lostPath = '(hasRealPayload)'
          }
        }
        if (lostPath !== '') {
          stats.copiedWeakShellRefused += 1
          if (lostPath !== '(hasRealPayload)') stats.copiedWeakShellRefusedByPath += 1
          diag( //#FSP:ABB9A
            `[WABB9A]  ${WRITE_COPY_WEAK_SHELL} id=${shortId(sessionId)} seq=${event.seq}`
            + ` evidence=${lostPath}`
            + ' at=lib/windowed-log.js:rehydrateForWrite（盘上那份是弱证据壳且内存侧有该路径载荷 → 拒绝复制）',
          )
          return finish(failWrite('frame-mismatch', { seqs: [event.seq] }))
        }
        stats.copiedLegitEmptyShell += 1
        diag( //#FSP:ABD4C
          `[WABD4C]  ${WRITE_COPY_LEGIT_EMPTY} id=${shortId(sessionId)} seq=${event.seq}`
          + ' at=lib/windowed-log.js:rehydrateForWrite（两侧都无载荷，按合法空正文允许复制）',
        )
      }
      out.push(hit)
      repaired += 1
      // 区间判据救回的壳（对象上已经没有任何标记，只靠 `seq < prefixLength` 认出来）
      if (seqInPrefix && !markedShell) stats.writeShellRepairedByRange += 1
    }
    // 写盘循环结束：一条同步收尾行（total/ms/suspects/evidenceCalls，供真机一次定位）
    packedProgress(
      `WRITE-LOOP-DONE total=${writeLoopIndex} ms=${Date.now() - tWriteLoop}`
      + ` suspects=${writeSuspects} evidenceCalls=${evidenceCallCount - evidenceBefore} repaired=${repaired}`,
    )
    // ## 内容验证（不能只数条目）
    //
    // `.107` V2：`repaired=95319` 自称全修好，写后 200 条抽样 103 条正文为空。
    // 根因是「只靠 isSkeletonEvent 判定」——WeakSet 不跨克隆，漏掉的壳事件根本没进 bySource，
    // 却被算进 repaired。这里逐条验证关键字段非空：
    //   message 类 → `content` 数组非空；`tool/call` → `arguments` 非空（非 {} / ''）。
    let verifiedNonEmpty = 0
    // ## 最终判据：`isWritableUnacceptable`（回补后能不能**落盘**）
    //
    // 「要不要回补」由 `looksMinimalEvent`（弱证据也算）判；「回补后能不能落盘」
    // 由 `isWritableUnacceptable(event, src)` 判，二者已拆开。同一个判据兼两职只能在
    // 「漏修」与「误杀合法空正文」之间二选一（本批前两次都在这个坑里）。
    //
    // 写侧与读侧判据**故意不同**：读侧 `isGenuineEvent` 把弱证据也算可疑（多读一块盘是
    // 可接受代价），写侧**弱证据不再是否决票**（误拒 = 会话发不出消息）。所以
    // `content: []` / `arguments: ''` 这类合法空正文在这里按**合法空正文**放行并计数；
    // 只有「进程内标记 / 合成 id / 强证据 / 独立副本上真丢正文」四种才拒。 
    let stillEmpty = 0
    let selfProofRefused = 0
    /** 判合法空正文放行的条数（进 stats 汇总）。 */
    let writeLegitEmptyLogged = false
    const noteLegitEmpty = (seq) => {
      stats.legitEmptyText += 1
      // 真机口径：合法空正文必须单独可数（与"壳被拒"分开看）
      stats.writeLegitEmptyPassed += 1
      if (!writeLegitEmptyLogged) {
        writeLegitEmptyLogged = true
        diag( //#FSP:AC762
          `SFP-WRITE-LEGIT-EMPTY id=${shortId(sessionId)} seq=${seq}`
          + ' at=lib/windowed-log.js:rehydrateForWrite（无任何壳证据 + 盘上同样为空 → 合法空正文，放行）',
        )
      }
      diag(modelSelectionLine(WRITE_VERIFY_LEGIT_EMPTY, sessionId, seq, 'rehydrateForWrite')) //#FSP:AC856
    }
    /** 被判为壳而拒批的 seq + 证据（拒批必须能说出是哪几条、凭什么）。 */
    const refusedShells = []
    /** 逐条取"壳证据名"（无证据返回空数组）——只用于拒批日志与计数，不参与放行判定。 */
    const writeShellEvidenceOf = (event) => {
      const names = []
      if (isSkeletonEvent(event)) names.push('skeleton-marker')
      if (hasSyntheticId(event)) names.push('synthetic-id')
      let evidence = []
      try {
        evidence = shellEvidenceOf(event)
      } catch {
        evidence = []
      }
      for (const name of evidence) names.push(name)
      if (event?.data !== null && typeof event?.data === 'object' && event.data.__sfpShell === true) {
        names.push('data.__sfpShell')
      }
      return names
    }
    /** 被 `isWritableUnacceptable` 判不可接受（四种否决票之一）的空正文条目：逐条记账，随后整批拒绝。 */
    const noteSelfProof = (event) => {
      selfProofRefused += 1
      refusedShells.push({ seq: event?.seq, type: event?.type, evidence: writeShellEvidenceOf(event) })
      diag(modelSelectionLine(WRITE_VERIFY_SELF_PROOF, sessionId, event?.seq, 'rehydrateForWrite')) //#FSP:ACD21
    }
    for (const event of out) {
      if (event === null || typeof event !== 'object') continue
      const type = event.type
      const src = bySeq.get(event.seq)
      const distinctSource = src !== undefined && src !== event
      // ## 写盘只问「能不能落盘」：用 `isWritableUnacceptable`（弱证据**不是**否决票）
      //
      // 与读侧 {@link isGenuineEvent} 分开的理由见该函数的注释：读侧问「要不要拉回真身」
      // （弱证据也算可疑 → 物化），写侧问「能不能落盘」（误拒 = 会话发不出消息）。
      // 因此 `content: []` / `arguments: ''` 这类**合法空正文**在这里放行；
      // 只有「进程内标记 / 合成 id / 强证据 / 独立副本上的真丢正文」四类才拒。
      const trustworthy = !isWritableUnacceptable(event, distinctSource ? src : undefined)
      if (type === 'user/message' || type === 'system/message' || type === 'developer/message'
        || type === 'assistant/message' || type === 'tool/result') {
        const content = type === 'user/message' ? event.data?.content : event.data?.message?.content
        if (!Array.isArray(content) || content.length === 0) {
          if (!trustworthy) {
            stillEmpty += 1
            noteSelfProof(event)
          } else noteLegitEmpty(event.seq)
        } else verifiedNonEmpty += 1
      } else if (type === 'tool/call') {
        const args = event.data?.arguments
        const empty = args === undefined || args === null || args === ''
          || (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)
        if (empty) {
          if (!trustworthy) {
            stillEmpty += 1
            noteSelfProof(event)
          } else noteLegitEmpty(event.seq)
        } else verifiedNonEmpty += 1
      }
    }
    if (selfProofRefused > 0) {
      // 拒批必须说得清**哪几条被判为壳、凭什么**（seqs + evidence）
      stats.writeRefusedSeqs += refusedShells.length
      const seqs = refusedShells.slice(0, 8).map((item) => String(item.seq)).join(',')
      const evidence = refusedShells
        .slice(0, 8)
        .map((item) => `${String(item.seq)}:${item.evidence.length === 0 ? '(none)' : item.evidence.join('+')}`)
        .join(' ')
      diag( //#FSP:AD689
        `SFP-WRITE-SHELL-REFUSED id=${shortId(sessionId)} seqs=[${seqs}]`
        + ` evidence=${evidence} count=${refusedShells.length} at=lib/windowed-log.js:rehydrateForWrite`,
      )
      diag( //#FSP:AD75E
        `WINDOW-WRITE-SELF-PROOF id=${shortId(sessionId)} selfProofRefused=${selfProofRefused}`
        + '（isWritableUnacceptable 判不可接受：进程内标记 / 合成 id / 强证据 / 独立副本上真丢正文；下面整批拒绝）',
      )
    }
    if (stats.legitEmptyText > 0) {
      diag(`WINDOW-WRITE-LEGIT-EMPTY id=${shortId(sessionId)} legitEmptyText=${stats.legitEmptyText}（无强证据且内存无正文可丢，按合法空正文放行）`) //#FSP:AD8A0
    }
    diag( //#FSP:AD95D
      `WINDOW-WRITE-VERIFY id=${shortId(sessionId)} repaired=${repaired}`
      + ` verifiedNonEmpty=${verifiedNonEmpty} stillEmpty=${stillEmpty} dropped=${dropped}`,
    )
    stats.writeRehydrated += repaired
    // 有任何一条补不到 → 整批拒绝。
    if (dropped > 0 || stillEmpty > 0) {
      stats.writeUnfixed += 1
      diag( //#FSP:ADAC4
        `WINDOW-WRITE-ABORT id=${shortId(sessionId)} dropped=${dropped}/${events.length}`
        + ` sources=${bySource.size} failedSources=${failedSources.size}`
        + '（补不到真身，拒绝整批写盘）',
      )
      return finish(failWrite('frame-mismatch', { seqs: Array.from(failedSources) }))
    }
    if (options?.isMaterialized === false && sessionSource.has(sessionId)) {
      sessionSource.delete(sessionId)
      selfCompleteSessions.delete(sessionId)
      diag(`PROVENANCE-DROP target=${shortId(sessionId)}（create/fork 写盘完成）`) //#FSP:ADCBD
    }
    diag( //#FSP:ADD27
      `WINDOW-WRITE-REHYDRATE sources=${bySource.size} repaired=${repaired}`
      + ` failedSources=${failedSources.size}`
      + ` cost=${Date.now() - startedAt}ms`,
    )
    // ## 收据契约闭口（thx-write）：**成功**必须显式 `ok:true`
    //
    // 本批所有出口现在只有两类形态：`{ ok:true, events, repaired, dropped }` 与
    // `failWrite(...)` = `{ ok:false, reason, id, seqs }`。外层 `repair` 只认
    // 「`ok===true` 且（`Array.isArray(events)` 或 `skipped===true`）」——
    // 旧实现在这里返回不带 `ok` 的对象，被收紧后的契约判成拒绝 → **整批写盘被拒**
    // （用户看到"消息发不出且无报错"，正是 issue #11 那一类卡死）。
    return finish({ ok: true, events: out, repaired, dropped })
  }

  // ==================== fork / restore 快路径（fastRestore）====================
  //
  // 设计见模块头「fork / restore 快路径」。这里只放三块：
  //   1. {@link seedFastPlan} / {@link seedFastCloneTail}：判定 + 克隆尾部
  //   2. {@link ensureCreatePatch}：把 `Session.create` 换成「命中登记就改走 fromRestore」
  //   3. 在 `prepare` 包装里登记 seed（见 prepare 内的 `fastRestore` 段）
  //
  // **为什么登记在 prepare、判断在 Session.create**：prepare 手里只有调用方给的
  // 半成品 meta（没有 version/id），而 create 手里 id / 完整 header /
  // inheritedEventCount / projections 全齐。所以「安全判定」放 prepare（那里能拿到
  // 调用方真正要用的 seed），「换通道」放 create（那里什么都是现成的）。

  /** O-01：本安装实例的身份令牌（stop 用它判断全局补丁是不是自己装的）。 */
  const installIdentity = { installedAt: Date.now(), id: Math.random().toString(36).slice(2) }

  /** 宿主 `Session` 类（延迟解析，来自任一活会话的 constructor）。 */
  let sessionClass

  /** 已在 prepare 里判定为「可共享」的 seed 数组；由 create 补丁消费一次。 */
  const fastSeeds = new WeakSet()
  /**
   * R5-04：**插件自己**构造的 `SessionData`（WeakSet；零自有键、无克隆风险）。
   * `Session.fromData` 补丁只服务插件内部快路径；宿主正常 `fromData(data, opts)` 必须原样委托。
   */
  const pluginFromDataSeed = new WeakSet()
  /** F3：prepare 的 `next` SessionData → 已登记的 fastSeed（WeakMap；create/fromData 包装消费一次）。 */
  const fastSeedByData = new WeakMap()

  /**
   * 当前安装的 create 补丁（撤销用）。
   *
   * O-01：登记**既有**的全局补丁（`globalThis[CREATE_PATCH_REGISTRY_KEY]`），否则本实例
   * 就是第一个装的人（`undefined` 时什么都不做）。这样 HMR 之后新实例也能看见旧补丁、
   * 直接复用（不叠第二层），`WINDOW-FAST-RESTORE-SKIP reason=no-session-class` 不再反复出现。
   */
  let createPatch = globalThis[CREATE_PATCH_REGISTRY_KEY]

  /**
   * 壳 seed → 骨架标记。
   *
   * 必须在 `originalPrepare` **之后**打（之前会被 `rehydrateSeed` 误判为「需回盘」）。
   * 不打标的后果：写盘守卫把空 data 当真身写入 → **正文永久丢失**。
   *
   * @param {object} session - 已建好的会话。
   * @param {readonly object[] | undefined} seed - 建会话用的 seed。
   * @returns {number} 打标条数。
   */
  function markShellSeedSkeletons(session, seed) {
    if (seed === null || seed === undefined) return 0
    // 判据一：数组上的 `shellSeed` 标记（直接传我们的冻结数组时存在）。
    const arrayMarked = seed[Symbol.for('dsh.sessionFirstpaint.shellSeed')] === true
    // 判据二（**主判据**）：逐事件标记。宿主的 `handle.read()` 会 `slice()`，
    // 数组标记必然丢失，但事件对象上的 `shellRefilled/shellMinimal` 会跟着走。
    const REFILLED = Symbol.for('dsh.sessionFirstpaint.shellRefilled')
    // `MINIMAL` 早先是本函数内的重复声明；现在统一用模块级常量（见 `SHELL_MINIMAL`）。
    let refilled = 0
    let hasEventMark = false
    for (const event of session.log) {
      if (event === null || typeof event !== 'object') continue
      if (event[REFILLED] === true) { refilled += 1; hasEventMark = true; continue }
      if (event[SHELL_MINIMAL] === true) hasEventMark = true
    }
    if (!arrayMarked && !hasEventMark) return 0
    // ## 打标必须**带来源**（真机 `WINDOW-SEED-NO-SOURCE 32,616` = 全部骨架丢来源）
    //
    // `markSkeleton(event)` 不传 source 时只进 WeakSet、不写 `SKELETON_SOURCES`；
    // 下一次 `prepare(seed)` 的 `rehydrateSeed` 见到"是骨架但没有来源"就整份拒绝
    // （`WINDOW-SEED-NO-SOURCE × 32,616`，与真机日志完全一致）。
    // 来源优先级：事件自带的 `SHELL_SOURCE`（fork 继承段是父会话）→ 当前会话 id（自有段）。
    const sessionIdForMark = typeof session?.id === 'string' && session.id !== '' ? session.id : undefined
    let marked = 0
    let markedWithoutSource = 0
    for (const event of session.log) {
      if (event === null || typeof event !== 'object') continue
      // 已补回真身的事件**不标记**（surface 节点 / keep 集 / FULL 类型）。
      if (event[REFILLED] === true) continue
      if (!arrayMarked && event[SHELL_MINIMAL] !== true) continue
      if (isSkeletonEvent(event)) continue
      if (FULL_EVENT_TYPES.has(event.type)) continue
      const sourceOfEvent = typeof event[SHELL_SOURCE] === 'string' && event[SHELL_SOURCE] !== ''
        ? event[SHELL_SOURCE]
        : sessionIdForMark
      if (sourceOfEvent === undefined) markedWithoutSource += 1
      markSkeleton(event, sourceOfEvent)
      marked += 1
    }
    if (markedWithoutSource > 0) {
      // 不许静默：没有来源就没法定位磁盘文件，必须可见（含用户可见 logger 通道）
      stats.seedNoSource += markedWithoutSource
      diag( //#FSP:AF4BD
        `SFP-SEED-MARK-NO-SOURCE id=${shortId(sessionIdForMark)} count=${markedWithoutSource}`
        + ' at=lib/windowed-log.js:markShellSeedSkeletons（会话 id 缺失，骨架无法定位来源）',
      )
      try {
        sessions?.ctx?.logger?.warn?.(
          `[session-firstpaint] 骨架打标缺少来源会话 id（count=${markedWithoutSource}），这些骨架无法回盘真身`,
        )
      } catch {
        // 用户可见通道不可用：diag 已带唯一码，不静默
      }
    }
    if (marked > 0) stats.shellMarked += marked
    diag( //#FSP:AF704
      `SHELLDECODE-MARK marked=${marked} refilled=${refilled}`
      + ` total=${session.log.length}${arrayMarked ? ' via=seed-array' : ' via=event-markers'}`,
    )
    return marked
  }
  /**
   * 判定一份 seed 能否走 `shared-frozen`。
   *
   * @param {readonly object[]} seed - 待建会话的种子事件。
   * @returns {{ kind: 'all' } | { kind: 'tail', first: number } | { kind: 'skip', reason: string }}
   *   `all` = 全部已冻结；`tail` = 前 `first` 条冻结、其后恰好是连续未冻结后缀；
   *   `skip` = 放弃（带原因）。
   */
  function seedFastPlan(seed) {
    const total = seed.length
    let first = -1
    for (let index = 0; index < total; index += 1) {
      if (!isEventFrozen(seed[index])) { first = index; break }
    }
    if (first === -1) return { kind: 'all' }
    // 未冻结的必须**恰好是一段后缀**：中间再出现冻结事件，说明这批事件的来源
    // 不可判定（例如窗口化会话回盘出的整段未冻结事件里混入尾部窗的真身），
    // 一律放弃，交给宿主 snapshot 通道。
    for (let index = first; index < total; index += 1) {
      const event = seed[index]
      if (event === null || typeof event !== 'object') return { kind: 'skip', reason: 'not-object' }
      if (isEventFrozen(event)) return { kind: 'skip', reason: 'unfrozen-hole' }
    }
    const tail = total - first
    if (tail > FAST_RESTORE_TAIL_LIMIT) {
      return { kind: 'skip', reason: `unfrozen-prefix-${tail}` }
    }
    return { kind: 'tail', first }
  }

  /**
   * 克隆 + 深冻结 seed 的未冻结后缀，返回新的 seed 数组（不改动入参）。
   *
   * ## 为什么克隆而不是原地深冻结
   *
   * 原地冻结会改动**调用方持有**的对象（`prepare` 的 seed 是借来的）。宿主自己的
   * snapshot 通道也只冻结拷贝，调用方对象保持可变。这里保持同语义。
   * 尾部最多 {@link FAST_RESTORE_TAIL_LIMIT} 条，克隆成本可忽略。
   *
   * ## F：为什么改成 `structuredClone`（不再 JSON 往返）
   *
   * 旧实现 `JSON.parse(JSON.stringify(event))` 会先拼出**整条 JSON 文本**再解析：
   * 大事件（tool/result 的正文块）时瞬时堆是同时存在的「原文 + 文本 + 副本」三份，
   * 真机 66k 量级见过 **≈900 MB 瞬时堆**。`structuredClone` 是宿主原生深拷贝，
   * 不产生中间字符串（同量级实测省掉那 ≈900 MB 的文本副本）。
   *
   * ## F：深比较只对**抽样 / 白名单类型**做
   *
   * `isDeepStrictEqual(clone, event)` 对每条尾部事件做一次整图比较，是同一批 900 MB 里
   * 的另一半来源。现在改成：**白名单类型**（结构最复杂、克隆最易丢信息的那几类）
   * 逐条比较 + 其余按 {@link FAST_CLONE_SAMPLE_STRIDE} 抽样比较；一旦不一致就放弃快路径
   * （让宿主的 snapshot 通道照常走完它的校验，绝不"猜着收下"）。
   *
   * 语义差异（**已知且可接受**）：旧实现的 JSON 往返顺带复刻了 `snapshotJsonValue`
   * 的「非 JSON 值会变 undefined」判定；`structuredClone` 更宽容（保留 `Date`/`Map` 等）。
   * 但尾部本来就是**宿主刚刚合成**的事件（`session/end-seed` / turn closers），
   * 白名单 + 抽样足以覆盖结构风险，且真正落盘前还有 `snapshotJsonValue` 那一关。
   *
   * @param {readonly object[]} seed - 原始 seed。
   * @param {number} first - 第一个未冻结下标。
   * @returns {object[] | undefined} 新的 seed 数组；任一条不可克隆时 undefined。
   */
  function seedFastCloneTail(seed, first) {
    const out = seed.slice(0, first)
    for (let index = first; index < seed.length; index += 1) {
      const event = seed[index]
      let clone
      try {
        clone = structuredClone(event)
      } catch {
        return undefined
      }
      if (clone === null || typeof clone !== 'object') return undefined
      // F：深比较**只对抽样 / 白名单类型**做（全量比较是 ≈900 MB 瞬时的另一半）
      if (needsFastCloneDeepCheck(event, index - first) && !isDeepStrictEqual(clone, event)) {
        return undefined
      }
      out.push(freezeStoredEvent(clone))
    }
    return out
  }

  /**
   * F：尾部克隆后**要不要做整图深比较**。
   *
   * @param {object} event - 原始事件。
   * @param {number} offset - 相对尾部起点的下标（抽样用）。
   * @returns {boolean} 是否需要 `isDeepStrictEqual`。
   */
  function needsFastCloneDeepCheck(event, offset) {
    if (offset % FAST_CLONE_SAMPLE_STRIDE === 0) return true
    return typeof event?.type === 'string' && FAST_CLONE_DEEP_CHECK_TYPES.has(event.type)
  }

  /**
   * 判断 `Session.create` 收到的是否是宿主 `prepare` 组好的完整 canonical header。
   *
   * 只有完整 header 才能直接交给 `Session.fromRestore`（它会走
   * `validateRestoredSessionHeader`，要求 version/id/createdAt/isSeeded 齐全）。
   * `Session.create` 被别处直接调用时 header 可能省略，那种情况一律不碰。
   *
   * @param {string} id - 会话 id。
   * @param {unknown} header - create 收到的 header。
   * @returns {boolean} 是否可直接交给 fromRestore。
   */
  function validFastHeader(id, header) {
    if (header === null || typeof header !== 'object' || Array.isArray(header)) return false
    const prototype = Reflect.getPrototypeOf(header)
    if (prototype !== Object.prototype && prototype !== null) return false
    return header.version === 4
      && header.id === id
      && typeof header.isSeeded === 'boolean'
      && typeof header.createdAt === 'number'
      && Number.isSafeInteger(header.createdAt)
      && header.createdAt >= 0
  }

  /**
   * 记住宿主 `Session` 类（来自任一活会话）。
   *
   * @param {unknown} candidate - Session 实例或类本身。
   * @returns {Function | undefined} Session 类。
   */
// ==================== 0.3.0 适配：Session 构造入口三入口运行时探测 ====================
//
// 0.2.2：`Session.create` + `Session.fromRestore` 都在；0.3.0：两者被删，改走 `Session.fromData`。
// 判定**只看形状**（`typeof`），不读版本号（0.3.0 打进 app.asar，读不到 package.json）。
// 三条都没有 → fail-closed + 唯一码，绝不静默返回 undefined。
const SESSION_ENTRY_UNSUPPORTED = 'SFP-SESSION-ENTRY-UNSUPPORTED'
/** `Session` 构造通道探测命中计数（真机 grep 用）。 */
let sessionEntryProbed = 0
let sessionEntryUnsupported = 0
/** 当前选中的通道（由 `captureSessionClass` 填；`ensureCreatePatch` 只读）。 */
let sessionEntry

const HOST_ENTRY_CODES = Object.freeze({
  LEGACY: 'WINDOW-HOST-PROBE mode=legacy-0.2.2',
  FROMDATA: 'WINDOW-HOST-PROBE mode=fromData-0.3.0',
  UNSUPPORTED: SESSION_ENTRY_UNSUPPORTED,
})

/**
 * 探测 `Session` 类支持哪条构造通道。
 *
 * @param {Function} ctor - 宿主 Session 类。
 * @returns {{mode: string, code: string, create?: Function, fromRestore?: Function, fromData?: Function, detail?: string}} 探测结果。
 */
function probeSessionEntry(ctor) {
  const create = typeof ctor?.create === 'function' ? ctor.create : undefined
  const fromRestore = typeof ctor?.fromRestore === 'function' ? ctor.fromRestore : undefined
  const fromData = typeof ctor?.fromData === 'function' ? ctor.fromData : undefined
  if (create !== undefined && fromRestore !== undefined) {
    return { mode: 'legacy', code: HOST_ENTRY_CODES.LEGACY, create, fromRestore, fromData }
  }
  if (fromData !== undefined) return { mode: 'fromData', code: HOST_ENTRY_CODES.FROMDATA, fromData }
  return {
    mode: 'unsupported',
    code: HOST_ENTRY_CODES.UNSUPPORTED,
    detail: `create=${typeof create} fromRestore=${typeof fromRestore} fromData=${typeof fromData}`,
  }
}

/**
 * `Session.fromData(SessionData)` 的前置必需成员：宿主 `new Session` 内部直接调用
 * `data.snapshotEvents()`（0.3.0 `dsh-session-store/lib/index.js:948`）。裸 `{events}` 对象没有这个
 * 成员 → `TypeError: data.snapshotEvents is not a function` → `prepare` 抛给宿主 → 会话打不开。
 *
 * 真机实证（107 / 0.3.0-rc.1）：`SHELLDECODE-ERROR phase=resume ... data.snapshotEvents is not a function`。
 * 规则：候选本身带 `snapshotEvents` → **原样返回**（它就是被核实的配方）；否则补一个语义等价方法。
 *
 * @param {object} candidate - 候选 SessionData。
 * @param {readonly object[] | undefined} events - 已安全读到的事件数组。
 * @returns {object} 可直接交给 `fromData` 的对象。
 */
function alignSessionDataForFromData(candidate, events) {
  if (typeof candidate?.snapshotEvents === 'function') return candidate
  const source = candidate !== null && typeof candidate === 'object' ? candidate : {}
  const data = { ...source, events: Array.isArray(source.events) ? source.events : events }
  if (typeof data.snapshotEvents !== 'function') {
    Object.defineProperty(data, 'snapshotEvents', {
      value: function snapshotEvents() { return data.events },
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }
  return data
}

/**
 * 把插件的 `create(id, seed, header, inheritedEventCount, projections)` 位置实参装成 SessionData。
 *
 * @param {string} id - 会话 id。
 * @param {readonly object[]} seed - 事件数组。
 * @param {object} header - canonical header。
 * @param {number} inheritedEventCount - 继承事件数。
 * @param {unknown} projections - 0.2.2 专有的第 5 个位置实参。
 * @returns {object} SessionData 形状（尚未补 `snapshotEvents`）。
 */
function sessionDataFromPositional(id, seed, header, inheritedEventCount, projections) {
  const data = { header, events: seed, inheritedEventCount }
  if (projections !== undefined) return { ...data, projections }
  return data
}
  function captureSessionClass(candidate) {
    if (sessionClass !== undefined) return sessionClass
    if (candidate === null || candidate === undefined) return undefined
    const ctor = typeof candidate === 'function' ? candidate : candidate.constructor
    if (typeof ctor !== 'function') return undefined
    // ## 0.3.0：不再要求 create/fromRestore 都存在
    //
    // 旧判据 `typeof ctor.create !== 'function' || typeof ctor.fromRestore !== 'function'` 在 0.3.0
    // （两者已删）上让 sessionClass 永远是 undefined → ensureCreatePatch **静默**返回 false。
    // 现在只要类有任一条可用通道就捕获，由 probeSessionEntry 决定怎么用。
    const entry = probeSessionEntry(ctor)
    if (entry.mode === 'unsupported') {
      sessionEntryUnsupported += 1
      if (sessionEntryUnsupported === 1) {
        diag(`${SESSION_ENTRY_UNSUPPORTED} at=lib/windowed-log.js:captureSessionClass ${entry.detail}`) //#FSP:B216B
      }
      return undefined
    }
    sessionClass = ctor
    sessionEntry = entry
    sessionEntryProbed += 1
    diag(`${entry.code} arity=${typeof entry.fromData === 'function' ? entry.fromData.length : -1} at=lib/windowed-log.js:captureSessionClass`) //#FSP:B224E
    return sessionClass
  }

  // ==================== 宿主 session-data 视图补丁（用户裁定「甲」） ====================
  /**
   * `dsh-session-data` 的**运行时视图补丁**。
   *
   * 宿主 `ArraySessionData.eventsSnapshot` 走的是 `Object.freeze([...this.events])` ——
   * 每次调用**整段拷贝**。本补丁把**暴露给调用方**的那份换成惰性视图（`lib/seq-view.js`）。
   * 底层存储与 `append` 语义不变：只在最终返回值上包。
   *
   * ## 自省（绝不假设实现细节）
   *
   * 类从全局登记拿（`windowed-log` 不直接 import 宿主包，避免与 asar 路径耦合）；
   * 原型上必须有 `eventsSnapshot` **getter** 才装；instance 字段名不假设，
   * 包装后按每次实际返回值探测。任一环节失败 → **fail-open**（不装，功能不受影响）。
   */
  function installSessionDataView(diagSink) {
    const emit = typeof diagSink === 'function' ? diagSink : diag
    try {
      const reg = globalThis[SESSION_DATA_REGISTRY_KEY]
      if (reg === null || typeof reg !== 'object') {
        stats.dataViewFallbacks += 1
        diag('SFP-DATA-VIEW-UNAVAILABLE reason=classes-not-registered at=lib/windowed-log.js:installSessionDataView（fail-open：不装）') //#FSP:B276B
        return { installed: false, reason: 'classes-not-registered' }
      }
      const ctors = [reg.ArraySessionData, reg.ReadonlyArraySessionData].filter((c) => typeof c === 'function')
      const installed = []
      let snapshotPatched = 0
      for (const Ctor of ctors) {
        const proto = Ctor.prototype
        if (proto === null || typeof proto !== 'object') continue
        const desc = Object.getOwnPropertyDescriptor(proto, 'eventsSnapshot')
        const hasGetter = desc !== undefined && typeof desc.get === 'function'
        if (!hasGetter) {
          // 0.3.0（rc1 起）：`eventsSnapshot` 是**实例自有数据属性**，原型无 getter。
          // 跳过 getter 补丁，但**继续**给同一原型装 `snapshotEvents` 惰性视图（两件事拆开）。
          stats.dataViewFallbacks += 1
        }
        const original = hasGetter ? desc.get : undefined
        if (hasGetter) {
        /** 视图缓存键：命中时返回**同一个视图**，不重复包装。 */
        const CACHE = Symbol.for('dsh.sessionFirstpaint.dataViewCache')
        /**
         * **不委托原 getter**（2026-12-14 修正）。
         *
         * 宿主原 getter 内部就是 `Object.freeze([...this.events])` —— 一调用就整段拷贝。
         * lead 已用 Electron+asar 扫过全部 `@deepseek-ai` 包：`eventsSnapshot` 的引用只有 4 处，
         * **全在定义类内部**，没有任何外部消费者。所以这里可以**完全绕过**原 getter，
         * 直接按 `this.events` 现造视图 —— 那条 `this.eventsSnapshot ??= Object.freeze([...])` 永不执行。
         *
         * 缓存失效判据：**底层数组长度变化**（`append` 后长度必变）→ 重建视图；长度不变则复用。
         */
        const wrapper = function eventsSnapshotView() {
          try {
            const base = this.events
            if (!Array.isArray(base)) {
              // 字段名不是 `events`（宿主改过实现）→ 退回原 getter（fail-open，保证功能）。
              stats.dataViewFallbacks += 1
              return original.call(this)
            }
            // ## N-2（2026-12-14）：缓存按**数组身份**判失效，length 只作附加断言
            //
            // 只按 `cached.length === base.length` 判复用的后果：底层数组被**同长度替换**
            // （实例换了 `events` 数组、或宿主原地替换内容）时仍返回**旧 base 闭包** → 过期数据。
            // 现在 `cached.base === this.events` 才复用；长度只作为附加断言（更快命中）。
            const cached = this[CACHE]
            // ① 统一失效判据（原为 `cached.length === base.length`，同长度替换会返回过期视图）。
            // 这里能直接做**身份比对**（`this.events` 就是数据源本身），不需要 revision：
            // 身份相同 ⇒ 同一数组 ⇒ 内容不可能被同长度替换（换了数组引用必变）。
            if (cached !== undefined && sameSnapshotIdentity(cached.base, base, undefined, undefined, stats)) {
              stats.dataViewCopiesAvoided += 1
              return cached.view
            }
            const view = makeLazyEventsView({
              length: base.length,
              label: 'session-data-eventsSnapshot',
              // 纯内存支承（base = this.events，不是磁盘/容器）：必须标 memory，
              // 否则 query-fast 会把它当磁盘视图走 persistence.open('read')。
              backing: 'memory',
              get: (index) => base[index],
            })
            Object.defineProperty(this, CACHE, {
              value: { base, length: base.length, view },
              configurable: true,
              writable: true,
              enumerable: false,
            })
            stats.dataViewPatched += 1
            stats.dataViewCopiesAvoided += 1
            return view
          } catch (error) {
            stats.dataViewFallbacks += 1
            return original.call(this)
          }
        }
        try {
          Object.defineProperty(proto, 'eventsSnapshot', {
            get: wrapper,
            set: desc.set,
            configurable: true,
            enumerable: desc.enumerable,
          })
          installed.push({ proto, key: 'eventsSnapshot', desc });
        } catch {
          stats.dataViewFallbacks += 1
        }
        }
        // ## D1：`snapshotEvents` 全范围也改惰性视图（不再 `Object.freeze([...events])`）。
        // 宿主 `replaySurfaceEvents` 只用 `entries()`（`dsh-session-store:707-712`），
        // 而 `seq-view` 的 `entries` 就是 `yield [index, get(index)]` —— 视图可直接喂 replay。
        const snapDesc = Object.getOwnPropertyDescriptor(proto, 'snapshotEvents')
        if (snapDesc !== undefined && typeof snapDesc.value === 'function') {
          const originalSnap = snapDesc.value
          const SNAP_CACHE = Symbol.for('dsh.sessionFirstpaint.snapshotViewCache')
          const wrappedSnap = function snapshotEvents(fromSeq, toSeqExclusive) {
            try {
              const base = this.events
              const total = typeof this.seq === 'number' ? this.seq : (Array.isArray(base) ? base.length : 0)
              const from = fromSeq === undefined ? 0 : fromSeq
              const to = toSeqExclusive === undefined ? total : toSeqExclusive
              if (from === 0 && to === total && Array.isArray(base)) {
                const cached = this[SNAP_CACHE]
                if (cached !== undefined && cached.base === base && cached.length === total) {
                  stats.snapshotFullViews += 1
                  return cached.view
                }
                const view = makeLazyEventsView({
                  length: total,
                  label: 'session-data-snapshotEvents',
                  // 纯内存支承（base = this.events）：标 memory 避免被 query-fast 误判为磁盘视图。
                  backing: 'memory',
                  get: (index) => base[index],
                })
                Object.defineProperty(this, SNAP_CACHE, {
                  value: { base, length: total, view },
                  configurable: true, writable: true, enumerable: false,
                })
                stats.snapshotFullViews += 1
                return view
              }
              const out = originalSnap.call(this, from, to)
              if (Array.isArray(out) && out.length === total) stats.snapshotFullArrays += 1
              return out
            } catch {
              stats.snapshotViewFallbacks += 1
              const out = originalSnap.call(this, fromSeq, toSeqExclusive)
              // 可失败证据：fail-open 路径确实可能把整段真数组交出去（真机应恒 0）。
              if (Array.isArray(out) && typeof this.seq === 'number' && out.length === this.seq) stats.snapshotFullArrays += 1
              return out
            }
          }
          try {
            Object.defineProperty(proto, 'snapshotEvents', { ...snapDesc, value: wrappedSnap })
            installed.push({ proto, key: 'snapshotEvents', desc: snapDesc })
            snapshotPatched += 1
          } catch {
            stats.snapshotViewFallbacks += 1
          }
        }
      }
      if (installed.length === 0) {
        stats.dataViewFallbacks += 1
        diag('SFP-DATA-VIEW-UNAVAILABLE reason=no-eventsSnapshot-getter at=lib/windowed-log.js:installSessionDataView（fail-open：不装）') //#FSP:B450A
        return { installed: false, reason: 'no-getter' };
      }
      if (!installed.some((item) => item.key === 'eventsSnapshot') && snapshotPatched > 0) {
        emit('SFP-DATA-VIEW-PARTIAL reason=no-eventsSnapshot-getter snapshotEvents=on at=lib/windowed-log.js:installSessionDataView')
      }
      if (snapshotPatched === 0) {
        stats.snapshotViewFallbacks += 1
        diag('SFP-SNAPSHOT-VIEW-UNAVAILABLE reason=no-snapshotEvents at=lib/windowed-log.js:installSessionDataView（fail-open：不装，宿主仍走 list→full array）') //#FSP:B4720
      }
      emit(`SFP-DATA-VIEW-ARMED protos=${installed.length} at=lib/windowed-log.js:installSessionDataView`);
      return {
        installed: true,
        reason: 'armed',
        stop() {
          for (const item of installed) {
            try { Object.defineProperty(item.proto, item.key, item.desc) } catch { /* 已被他人接管：不覆盖 */ }
          }
        },
      };
    } catch (error) {
      stats.dataViewFallbacks += 1;
      diag(`SFP-DATA-VIEW-UNAVAILABLE reason=threw cause=${String(error?.message ?? error).slice(0, 120)} at=lib/windowed-log.js:installSessionDataView（fail-open：不装）`) //#FSP:B499D
      return { installed: false, reason: 'threw' };
    }
  }
  /**
   * 装 `Session.create` 补丁（幂等）。
   *
   * @returns {boolean} 是否可用（拿不到 Session 类 / 类是冻结的 → false，跳过快路径）。
   */
  function ensureCreatePatch() {
    // ## W6 闸门：窗口化关闭时**不装** `Session.create` 补丁
    //
    // 快路径只有在窗口化开着时才可能被需要（见 `fastRestore` 默认值）；
    // 这里再兜一层，防止将来有调用方绕过默认值直接进来 —— 关闭就必须**零副作用**。
    if (!fastRestore) return false
    if (createPatch !== undefined) return true
    let target = sessionClass
    if (target === undefined) {
      try {
        if (typeof sessions.list === 'function') {
          for (const live of sessions.list()) {
            target = captureSessionClass(live)
            if (target !== undefined) break
          }
        }
      } catch {
        // 拿不到活会话就放弃：快路径是纯优化，缺了就回退宿主原通道。
      }
    }
    if (target === undefined) return false
    // ## 0.3.0：通道探测（sessionEntry 由 captureSessionClass 填）；取不到就 fail-closed + 唯一码
    const entry = sessionEntry ?? probeSessionEntry(target)
    if (entry.mode === 'unsupported') {
      sessionEntryUnsupported += 1
      diag(`${SESSION_ENTRY_UNSUPPORTED} at=lib/windowed-log.js:ensureCreatePatch ${entry.detail}`) //#FSP:B4FB2
      return false
    }
    // create 只是"宿主原来的补丁挂点"；0.3.0 没有 create 时挂到 fromData 上（类自身属性）。
    const current = entry.mode === 'legacy' ? target.create : target.fromData
    if (typeof current !== 'function') return false
    // 热重载：旧补丁还在时接着它下面那一层原始实现，别把链条串成两层。
    const original = current[CREATE_PATCHED] === true
      ? (current[CREATE_ORIGINAL] ?? current)
      : current
    /**
     * `Session.create(id, seed, header, inheritedEventCount, projections)` 的替身。
     *
     * 只对「prepare 里刚刚登记过」的 seed 生效（WeakSet 命中即消费），其余
     * 一律原样转交原始实现 —— 所以直接调用 `Session.create` 的其它宿主代码不受影响。
     */
    function create(id, seed, header, inheritedEventCount, projections) {
      // ## R5-04（P0）：`fromData` 只接管**插件自己造的** SessionData。
      //
      // 宿主正常调用 `Session.fromData(data, options)`（argc=2）时，下面的位置参路径会走
      // `sessionDataFromPositional(id, ...)` 把对象当 id → 造坏 SessionData。判据不能看 argc，
      // 只能看第一个参数是否在 `pluginFromDataSeed`（WeakSet，零自有键）。
      // 没有标记 → **原样委托**原实现（含全部实参），并计数。
      if (entry.mode !== 'legacy') {
        const first = arguments[0]
        const ours = first !== null && typeof first === 'object' && pluginFromDataSeed.has(first)
        if (ours) {
          const fastSeed = fastSeedByData.get(first)
          fastSeedByData.delete(first)
          if (fastSeed !== undefined) {
            stats.fromDataArmed = (stats.fromDataArmed ?? 0) + 1
            if (stats.fromDataArmed === 1) {
              diag('WINDOW-FAST-RESTORE-ARMED-EVENTS channel=fromData events=' + fastSeed.length + ' at=lib/windowed-log.js:create.fromData') //#FSP:B574F
            }
            try {
              // N1：原样透传宿主 options（mode/projections）；0.3.0 fromData 已不深拷贝，
              // 不再用非法 `shared-frozen` 冒充（会跳过 end-seed、firstLifecycleSeq 算错）。
              const passthroughOptions = arguments.length >= 2 ? arguments[1] : undefined
              const restored = passthroughOptions !== undefined
                ? entry.fromData.call(target, first, passthroughOptions)
                : entry.fromData.call(target, first)
              stats.fastRestore += 1
              return restored
            } catch (error) {
              stats.fastRestoreSkip += 1
              diag(`SFP-FAST-RESTORE-MODE-DEGRADED mode=passthrough id=${shortId(first?.header?.id ?? first?.id)} err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`) //#FSP:B5A85
              return original.apply(this, arguments)
            }
          }
          stats.fromDataSeedNoFast = (stats.fromDataSeedNoFast ?? 0) + 1
        } else stats.fromDataPassThrough = (stats.fromDataPassThrough ?? 0) + 1
        return original.apply(this, arguments)
      }
      // ## CV-05（2026-12-14 latent）：**fromData 是对象参数**，绝不能用 create 的位置参数调它
      //
      // 这里按 `entry.mode` 分流：legacy → 位置参 `create/fromRestore`；
      // fromData → `fromData(SessionData, { mode })`（下面已如此）。
      // 该分支再加计数 `fromDataCreateMisuse`：**任何**把位置参形状喂给 fromData 的路径都 +1
      //（正常应为 0；非 0 即说明有人又写回了位置参构造）。
      if (entry.mode !== 'legacy' && arguments.length > 2) {
        stats.fromDataCreateMisuse = (stats.fromDataCreateMisuse ?? 0) + 1
        diag( //#FSP:B5EDC
          `SFP-FROMDATA-CREATE-MISUSE argc=${arguments.length} id=${shortId(id)}`
          + ' at=lib/windowed-log.js:create（fromData 是对象参数，位置参构造会坏）',
        )
      }
      const registered = fastSeeds.has(seed)
      if (registered) fastSeeds.delete(seed)
      // ## G：**交给宿主之前**物化惰性事件（与 `prepare` 里同一口径）
      //
      // 两条出口都会逐条 `snapshotJsonValue`：`fromRestore`（`shared-frozen`）与原始 `create`。
      // 惰性 `data` getter 在宿主手里被读 = 不可控批量读；这里在**我们**手里先物化，
      // 读次数可预期、失败可解释（计数进 `lazyEventsMaterializedForSerialize`）。
      // 无惰性事件时返回**同一引用**，热路径零开销。
      const seedForHost = Array.isArray(seed) ? materializeLazyForSerialize(seed) : seed
      if (registered) {
        if (validFastHeader(id, header)) {
          if (entry.mode === 'legacy') {
            stats.fastRestore += 1
            return target.fromRestore(id, seedForHost, header, inheritedEventCount, 'shared-frozen', projections)
          }
          // ## 0.3.0：fromRestore('shared-frozen') 已不存在 → 改走 fromData(SessionData, { mode })
          // arity >= 2 才传第二参；宿主拒绝 shared-frozen 时**不冒充成功**，计降级码后交回原实现。
          const data = alignSessionDataForFromData(
            sessionDataFromPositional(id, seedForHost, header, inheritedEventCount, projections),
            seedForHost,
          )
          pluginFromDataSeed.add(data)
          try {
            // N1：宿主合法 mode 只有 create/restore；此处是已登记 seed 的 restore 语义，
            // 显式传 restore + projections（不再用 shared-frozen）。
            const restoreOptions = { mode: 'restore', projections }
            const restored = entry.fromData.length >= 2
              ? entry.fromData.call(target, data, restoreOptions)
              : entry.fromData.call(target, data)
            stats.fastRestore += 1
            return restored
          } catch (error) {
            stats.fastRestoreSkip += 1
            diag(`SFP-FAST-RESTORE-MODE-DEGRADED mode=restore id=${shortId(id)} err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`) //#FSP:B6784
            return entry.fromData.length >= 2
              ? original.call(this, data, { mode: 'restore', projections })
              : original.call(this, data)
          }
        }
        stats.fastRestoreSkip += 1
        diag(`WINDOW-FAST-RESTORE-SKIP reason=header-not-canonical id=${shortId(id)}`) //#FSP:B6907
      }
      if (entry.mode === 'legacy') {
        return original.call(this, id, seedForHost, header, inheritedEventCount, projections)
      }
      // 0.3.0：未登记 seed 的普通调用，原实现收的就是 (SessionData, options)。
      return original.call(this, sessionDataFromPositional(id, seedForHost, header, inheritedEventCount, projections))
    }
    create[CREATE_PATCHED] = true
    create[CREATE_ORIGINAL] = original
    try {
      Object.defineProperty(target, entry.mode === 'legacy' ? 'create' : 'fromData', {
        value: create,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    } catch (error) {
      diag(`WINDOW-FAST-RESTORE-SKIP reason=patch-failed ${String(error)}`) //#FSP:B6C0A
      return false
    }
    createPatch = { target, original, patched: create, slot: entry.mode === 'legacy' ? 'create' : 'fromData' }
    // O-01：同步进**全局**登记（跨实例/HMR 可见）；带着 owner（本实例 stop）用于身份比对。
    try {
      // `owner` 存的是"本实例的身份令牌"（不引用 `stop`：`stop` 在本函数之后才定义，
      // 直接引用会踩 TDZ）。stop 里用 `record.owner === identity` 判断"这补丁是不是我装的"。
      globalThis[CREATE_PATCH_REGISTRY_KEY] = { target, original, patched: create, owner: installIdentity }
    } catch {
      // 冻结的 globalThis：退化为本实例闭包（与旧行为同级）。
    }
    diag(entry.mode === 'legacy' //#FSP:B6F25
      ? 'WINDOW-FAST-RESTORE-ARMED（fork/create(seed) 走 fromRestore 快路径）'
      : 'WINDOW-FAST-RESTORE-ARMED（fork/create(seed) 走 fromData 快路径 · 0.3.0）')
    return true
  }

  /**
   * 包装 prepare：Session 构造完成后尝试窗口化。
   *
   * @param {string | undefined} id - 会话 id。
   * @param {object | undefined} options - 构造选项。
   * @returns {object} Session。
   */
  /** 用错误栈判断失败发生在哪一段（**只用于日志**）：projection / resume / prepare。 */
  function errorPhaseOf(error) {
    const stack = String(error?.stack ?? '')
    if (stack.includes('session-query') || stack.includes('projection')) return 'projection'
    if (stack.includes('dsh-agent-loop') || stack.includes('raceAbort') || stack.includes('resume')) return 'resume'
    return 'prepare'
  }

  /** 打一条「壳 seed 被宿主拒绝」的诊断（宿主错误全文，截断 1200 字符）。 */
  function diagReject(phase, id, error) { //#FSP:B7315
    const sid = typeof id === 'string' ? id : '(mint)'
    const frames = String(error?.stack ?? '').split('\n').slice(0, 6).join(' | ')
    diag( //#FSP:B73CE
      `SHELLDECODE-ERROR phase=${phase} id=${sid}`
      + ` name=${error?.name ?? 'Error'} msg=${String(error?.message ?? error).slice(0, 300)}`
      + ` stack=${frames}`,
    )
    diag(`SHELLDECODE-REJECT phase=${phase} id=${sid} error=${String(error?.message ?? error).slice(0, 1200)}`) //#FSP:B7499
  }

  /**
   * 诊断码（**一个码 = 一个原因，全局唯一、可 grep**）。
   *
   * 文案格式固定：
   *
   *     [<SHIFT>] <原因码> id=<id> seq=<seq> at=lib/windowed-log.js:<函数名>
   *
   * `[<SHIFT>]` 是**位移码占位**（由工具按字节偏移统一分配后填），本轮不发明任何
   * 顺序计数码，也不与其它模块的码体系混用。
   */
  /** 原因码：`model/selection` 的 provider/model 既补不回来（见 {@link recoverModelSelection}）。 */
  const MODEL_SELECTION_EMPTY = 'SFP-MODEL-SELECTION-EMPTY'
  /** 原因码：已从同一日志里的 `request/header` 恢复出 provider/model。 */
  const MODEL_SELECTION_RECOVERED = 'SFP-MODEL-SELECTION-RECOVERED'
  /** 原因码：`session.log` 不是事件容器，恢复/校验无法执行（绝不允许静默放行）。 */
  const SESSION_LOG_NOT_CONTAINER = 'SFP-SESSION-LOG-NOT-CONTAINER'
  /** 原因码：读面仍有壳、修不回来 → 已按记录回滚，拒绝把该会话交出去。 */
  const SURFACE_INVARIANT_UNREPAIRED = 'SFP-SURFACE-INVARIANT-UNREPAIRED'
  /** 原因码：拿不到该会话的列存 record，无法按记录回滚（不许「假回滚」后继续）。 */
  const DECOMPACT_NO_RECORD = 'SFP-DECOMPACT-NO-RECORD'
  /** 原因码：`replaceAll` 路径下「来源」就是待验对象本身，不能自证为合法空正文。 */
  const WRITE_VERIFY_SELF_PROOF = 'SFP-WRITE-VERIFY-SELF-PROOF'
  /** 原因码：同对象且**只有弱证据**（无强壳证据）→ 按合法空正文放行（计数）。 */
  const WRITE_VERIFY_LEGIT_EMPTY = 'SFP-WRITE-VERIFY-LEGIT-EMPTY'
  /** 原因码：壳形状判据里只有**弱证据**（仅载荷被清）→ 记账（仍需回补），可信性由 `isGenuineEvent`（读）/ `isWritableUnacceptable`（写）判。 */
  const SHELL_EVIDENCE_SUSPECT = 'SFP-SHELL-EVIDENCE-SUSPECT'
  /** 原因码：目标自有尾部事件（seq > 源最大 seq）带**强壳证据** → 拒绝整批。 */
  const WRITE_TAIL_STRONG_EVIDENCE = 'SFP-WRITE-TAIL-STRONG-EVIDENCE'
  /** 原因码：目标自有尾部事件弱证据，但**内存有载荷、盘上没有** → 拒绝整批。 */
  const WRITE_TAIL_PAYLOAD_LOST = 'SFP-WRITE-TAIL-PAYLOAD-LOST'
  /** 原因码：目标自有尾部事件无强证据且内存无正文可丢 → 放行并计数。 */
  const WRITE_TAIL_ALLOWED = 'SFP-WRITE-TAIL-ALLOWED'
  /** 原因码：账本整份读失败（必须先读成功才能组装）→ `failWrite('source-unreadable', cause)`。 */
  const WRITE_FULLREAD_FAIL = 'SFP-WRITE-FULLREAD-FAIL'
  /** 原因码：磁盘真实条数与 prepare 记录的已持久化条数不一致 → `failWrite('trim-mismatch')`。 */
  const WRITE_TRIM_MISMATCH = 'SFP-WRITE-TRIM-MISMATCH'
  /** 原因码：必须裁剪才能续写，但写侧无法把新长度回传给宿主推进 cursor → 拒绝（不偷偷裁）。 */
  const WRITE_TRIM_UNSUPPORTED = 'SFP-WRITE-TRIM-UNSUPPORTED'
  /** 原因码：packed 路径**物化行**里出现强壳证据（`isRow` 不是真身的充分条件）→ 抛。 */
  const PACKED_DECOMPACT_SHELL = 'SFP-PACKED-DECOMPACT-SHELL'
  /**
   * 原因码：`model/selection` 的 provider/model 既不能从日志恢复、也不完整。
   *
   * **不再抛错**（R1 回归修复）：会话级打不开远比「这一轮切模型失败」严重。
   * 宿主本来就会在 turn 层报 `MODEL_SWITCH_COMPACTION_FAILED`，用户可以换模型重试；
   * 而会话打不开等于数据不可用。这里保留原事件原样 + 计数，**不是静默**：
   * 唯一码 + `stats.modelSelectionUnrecoverable` + WINDOW 汇总行三个出口都在。
   */
  const MODEL_SELECTION_UNRECOVERABLE = 'SFP-MODEL-SELECTION-UNRECOVERABLE'
  /** 原因码：窗口化内部断言失败 → **禁用窗口化**（纯优化失败不许让会话打不开）。 */
  const WINDOW_FAILED_DISABLED = 'SFP-WINDOW-FAILED-DISABLED'
  /** 原因码：packed 接管抛错 → 本会话**不接管**（已回滚），继续走后面的路径。 */
  const PACKED_FAILED_SKIPPED = 'SFP-PACKED-FAILED-SKIPPED'
  /** 原因码：packed 前缀真身按需读的**区间读**失败（不返回骨架，调用方 fail-closed）。 */
  const PACKED_FETCH_RANGE_FAIL = 'SFP-PACKED-FETCH-RANGE-FAIL'
  /** 原因码：packed 前缀 surface 节点按需取失败 → 跳过该节点断言并计数（不炸开屏）。 */
  const PACKED_PREFIX_FETCH_SKIPPED = 'SFP-PACKED-PREFIX-FETCH-SKIPPED'
  /** 原因码：尾部条数超过告警阈值（**只告警**，尾部仍是真身）。 */
  const WINDOW_SUFFIX_LARGE = 'SFP-WINDOW-SUFFIX-LARGE'
  /** 原因码：尾部 `[boundary,total)` 出现骨架 → 禁用窗口化（模型上下文事故）。 */
  const WINDOW_TAIL_SHELL_LEAK = 'SFP-WINDOW-TAIL-SHELL-LEAK'
  /** 原因码：packed 接管失败后的**回滚本身**也失败（独立计数，不许吞）。 */
  const PACKED_ROLLBACK_FAILED = 'SFP-PACKED-ROLLBACK-FAILED'
  /** 原因码：`session.log` 形状非预期（不是数组/容器）→ 跳过校验、不抛。 */
  const LOG_SHAPE_UNEXPECTED = 'SFP-LOG-SHAPE-UNEXPECTED'
  /** 原因码：legacy 数据两侧携带**同一组强证据** → 不因强证据判壳（与 write-guard 同码）。 */
  /** 原因码：`seq > 源最大 seq` 但源盘该 seq 之后仍有事件（中间空洞）→ 不按新事件放行。 */
  const WRITE_TAIL_HOLE = 'SFP-WRITE-TAIL-HOLE'
  /** 原因码：完整历史快照里前缀壳**内存物化失败**（保持壳，计数）。 */
  /** 原因码：完整历史快照因**规模上限**拒绝物化前缀（保持壳，计数）。 */
  /** 原因码：`replaceAll` 想复制盘上弱证据壳、但内存侧有真载荷 → 拒绝（修不了就不写）。 */
  const WRITE_COPY_WEAK_SHELL = 'SFP-WRITE-COPY-WEAK-SHELL'
  /** 原因码：`replaceAll` 复制盘上弱证据壳且两侧都无载荷（合法空正文）→ 允许并计数。 */
  const WRITE_COPY_LEGIT_EMPTY = 'SFP-WRITE-COPY-LEGIT-EMPTY'

  /** 判据：非空字符串（`trim()` 后仍非空）。不做任何默认值兜底。 */
  function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== ''
  }

  /**
   * `packed-shell.js` 的**进程级**统计快照 → 只含**非零**项的紧凑段落（全零返回 `''`）。
   *
   * ## 为什么必须有这个出口
   *
   * `packedShellStats()` 原全树零调用、`packedNote()` 返回值在每个调用点被语句式丢弃，
   * 于是 `SFP-PACKED-TYPE-UNSHELLABLE` / `SFP-PACKED-TOOLCALLID-MISSING` /
   * `SFP-PACKED-SOURCE-KIND-REAL` / `SFP-PACKED-SOURCE-DICT-OVERFLOW` /
   * `SFP-PACKED-SOURCE-MISSING` 这些码**从不进日志**，`skeletonUnfaithful` /
   * `toolCallIdMissing` / `unknownReasonKinds` / `turnEndMissingReason` 等计数只写不读。
   *
   * 这些是**进程累计值**：两次汇总之间增长是正常的，**绝不清零**（只读快照）。
   *
   * @returns {string} 形如 `builds=2 skeletonUnfaithful=1 codes=SFP-PACKED-…x1` 的段落；
   *   全零时返回 `''`（不打噪音）。
   */
  function packedStatsSegment() {
    const snapshot = packedShellStats()
    const parts = []
    // 遍历快照里所有非零数值字段（不再维护漏项白名单；新计数自动进入线上汇总）。
    for (const [key, value] of Object.entries(snapshot)) {
      if (typeof value === 'number' && value !== 0) parts.push(`${key}=${value}`)
    }
    const codes = Object.entries(snapshot.lastCodes ?? {}).filter(([, count]) => count !== 0)
    if (codes.length > 0) parts.push(`codes=${codes.map(([code, count]) => `${code}x${count}`).join(',')}`)
    return parts.join(' ')
  }

  /**
   * `shell-sidecar.js` 的**进程级**统计快照 → 只含**非零**项的紧凑段落（全零返回 `''`）。
   *
   * ## 为什么必须有这个出口
   *
   * `shellSidecarStats()` 原来全树零消费：`SHELL_STATS.toolCallIdMissing` /
   * `lastToolCallIdMissing`（`tool/result` 缺 callId 时整条不壳化）等计数**加了没人看**，
   * 等于静默。这里把非零项 + 最后一个原因码（`SFP-SHELL-TOOLCALLID-MISSING`）打出来。
   *
   * 与 packed 计数同性质：**进程累计值**，两次汇总之间增长正常，**绝不清零**。
   *
   * @returns {string} 形如 `toolCallIdMissing=1 last=SFP-SHELL-TOOLCALLID-MISSING seq=42`；
   *   全零时返回 `''`。
   */
  function shellStatsSegment() {
    const snapshot = shellSidecarStats()
    const parts = []
    for (const key of ['sourceMissing', 'sourceKindMissing', 'toolCallIdMissing']) {
      const value = snapshot[key]
      if (typeof value === 'number' && value !== 0) parts.push(`${key}=${value}`)
    }
    const last = snapshot.lastToolCallIdMissing
    if (last !== null && typeof last === 'object') {
      parts.push(`last=${last.code} seq=${String(last.seq)}`)
    }
    const lastSource = snapshot.lastSourceMissing
    if (lastSource !== null && typeof lastSource === 'object') {
      parts.push(`lastSource=${lastSource.code} seq=${String(lastSource.seq)}`)
    }
    const lastKind = snapshot.lastSourceKindMissing
    if (lastKind !== null && typeof lastKind === 'object') {
      parts.push(`lastKind=${lastKind.code} seq=${String(lastKind.seq)}`)
    }
    return parts.join(' ')
  }

  /**
   * 拼一条固定格式的诊断文案。
   *
   * **不带位移码**：本 helper 被多个原因码共用（`reason` 是入参），填任何单码都是错归因
   * （与 `packed-shell.js` 的 `packedNote` 同一个坑）；位移定位靠**各调用点自己**的行尾
   * `//#FSP:XXXXX` 槽位。
   */
  function modelSelectionLine(reason, id, seq, site, extra = '') {
    return `${reason} id=${id} seq=${seq}${extra} at=lib/windowed-log.js:${site}`
  }

  /**
   * 一条 `model/selection` 的 provider/model 是否完整（只读，不改事件）。
   *
   * @param {object} event - 事件。
   * @returns {{ provider: string, model: string } | undefined} 完整时返回**原值**，否则 `undefined`。
   */
  function completeSelectionOf(event) {
    const data = event === null || typeof event !== 'object' ? undefined : event.data
    if (data === null || typeof data !== 'object') return undefined
    const { provider, model } = data
    if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
    return { provider, model }
  }

  /**
   * 从一条 `request/header` 取 `data.header.config.provider` / `.model`（逐字，不做任何变换）。
   *
   * 任何一个不是非空字符串 → 返回 `undefined`（调用方跳过它继续找下一条，
   * 绝不用半残的 header 去修）。
   *
   * @param {object} event - 事件。
   * @returns {{ provider: string, model: string } | undefined} 可用来源；不可用 `undefined`。
   */
  function headerConfigOf(event) {
    const config = event?.data?.header?.config
    if (config === null || typeof config !== 'object') return undefined
    const { provider, model } = config
    if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
    return { provider, model }
  }

  /**
   * **先修，再抛**：为一条缺 provider/model 的 `model/selection` 在**本会话日志**里找真身来源。
   *
   * ## 规则（用户明令：不要「抛了就不管」）
   *
   *   1. 优先取该 seq **之前最近一条** `request/header` 的 `data.header.config.{provider,model}`；
   *   2. 之前没有可用的，取**之后最近一条** `request/header` 的同字段；
   *   3. 只填 `provider` / `model`（`reasoningEffort` 等原有字段有则保留、没有就不加），
   *      保留原事件的全部信封字段（`seq`/`time`/`type`…）；
   *   4. 恢复值**逐字来自** `request/header`，不编造、不填默认值、不写占位字符串；
   *   5. **只改内存里这份 log**（`log[index] = 新事件对象`），绝不回写磁盘；
   *   6. 找不到任何可用来源 → 返回 `undefined`，由调用方抛 `SFP-MODEL-SELECTION-EMPTY`。
   *
   * @param {readonly object[]} log - 事件数组（`session.log`）。
   * @param {readonly { seq: number, provider: string, model: string }[]} headers - 可用 header 来源（按日志顺序）。
   * @param {number} index - 该 `model/selection` 在 log 里的下标。
   * @param {number} seq - 该事件的 seq（文案用）。
   * @param {string} id - 会话 id（文案用）。
   * @param {string} site - 函数名（文案用）。
   * @returns {object | undefined} 重建后的事件（已写回 `log[index]`）；无来源时 `undefined`。
   */
  function recoverModelSelection(log, headers, index, seq, id, site) {
    const event = log[index]
    if (event === null || typeof event !== 'object') return undefined
    /** 最近的可用来源：先找「该 seq 之前最近」，再找「之后最近」。 */
    let source
    for (let cursor = 0; cursor < headers.length; cursor += 1) {
      const candidate = headers[cursor]
      if (candidate.seq < seq) source = candidate
      else break
    }
    if (source === undefined) {
      for (let cursor = headers.length - 1; cursor >= 0; cursor -= 1) {
        const candidate = headers[cursor]
        if (candidate.seq > seq) source = candidate
        else break
      }
    }
    if (source === undefined) return undefined
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    // 只填 provider/model：其余字段沿用原 data（`reasoningEffort` 有则保留、没有就不加）。
    const rebuilt = { ...event, data: { ...data, provider: source.provider, model: source.model } }
    log[index] = rebuilt
    stats.modelSelectionRecovered += 1
    diag(modelSelectionLine( //#FSP:BAAC6
      MODEL_SELECTION_RECOVERED,
      id,
      seq,
      site,
      ` from=request/header seq=${source.seq}`,
    ))
    return rebuilt
  }

  /**
   * **A 道**：检查并（必要时）修复日志里每一条 `model/selection`。
   *
   * ## 为什么插件必须自己守（宿主不校验这条事件）
   *
   * 宿主的 `assertCurrentLlmShape` 白名单里没有 `model/selection`。投影把它读成 `{}`
   * 之后：`AgentModel.current()` 直接返回它 → `seedConfig={provider:undefined,model:undefined}`
   * → `dsh-llm` 抛 `no adapter registered for provider "undefined"`，线上症状是
   * `Cannot switch to undefined/undefined` / `MODEL_SWITCH_COMPACTION_FAILED`。
   *
   * ## 处理顺序：**恢复优先，恢复不了才抛**
   *
   * 旧缓存 / 旧 packed 产物可能把 `data` 清成 `{}`。直接抛会把「旧会话」变成
   * **打不开**，而它们的真值通常就在同一份日志的 `request/header` 里。所以：
   * 先按 {@link recoverModelSelection} 逐字恢复并计数 + 打 RECOVERED；
   * 只有本会话日志里**找不到任何可用来源**时才抛 `SFP-MODEL-SELECTION-EMPTY`。
   *
   * ## 为什么返回 seq 列表
   *
   * 之后 `session.log` 可能被换成列存容器（`tryPackedShell` / `tryCompact`）。
   * 整段遍历容器 = 全量物化（10 万条约 150~250 ms），所以这里只记下**本类型的 seq**，
   * 转换后用 {@link assertModelSelectionAt} 按 seq 逐条复检（几条事件，O(1)/条）。
   *
   * @param {object} session - 宿主 `Session`。
   * @param {string} site - 校验发生的函数名（文案用）。
   * @returns {number[]} 处理过的 `model/selection` seq（供转换后复检恢复后的值）。
   */
  function assertModelSelectionIntact(session, site) {
    const id = typeof session?.id === 'string' ? session.id : '(mint)'
    const log = session?.log
    if (!isDenseEventContainer(log)) {
      // ## R10：**不许抛**（会话打不开 << 少做一次校验）
      //
      // 这条 `throw` 在 `prepare` 里不在任何 try 内：宿主一旦给出非预期形状
      // （`session.log` 不是数组/容器），整个会话就打不开。形状异常本身有明确码 +
      // 独立计数 + WINDOW 汇总行，属于「已知且可观测的降级」，不需要牺牲可用性。
      // 这里跳过 model/selection 校验，返回空 seq 列表让 prepare 继续。
      stats.logShapeUnexpected += 1
      const shape = log === null || log === undefined ? String(log) : typeof log
      diag( //#FSP:BB4F0
        `[WBB4F0]  ${LOG_SHAPE_UNEXPECTED} id=${id} shape=${shape}`
        + ` at=lib/windowed-log.js:${site}`,
      )
      return []
    }
    /** 第一遍：收集可用 header 来源与待处理的 selection 位置。 */
    const headers = []
    const selections = []
    let index = 0
    for (const event of log) {
      if (event !== null && typeof event === 'object') {
        if (event.type === 'request/header') {
          const config = headerConfigOf(event)
          if (config !== undefined && typeof event.seq === 'number') {
            headers.push({ seq: event.seq, provider: config.provider, model: config.model })
          }
        } else if (event.type === 'model/selection') {
          selections.push({ index, event })
        }
      }
      index += 1
    }
    headers.sort((left, right) => left.seq - right.seq)
    /** 第二遍：完整的直接过；不完整的**先恢复**；恢复不了 → 记账 + 保留原事件（不抛）。 */
    const seqs = []
    for (const selection of selections) {
      const seq = typeof selection.event.seq === 'number'
        ? selection.event.seq
        : `${String(selection.event.seq)}(logIndex=${selection.index})`
      if (typeof selection.event.seq === 'number') seqs.push(selection.event.seq)
      if (completeSelectionOf(selection.event) !== undefined) continue
      const recovered = recoverModelSelection(log, headers, selection.index, seq, id, site)
      if (recovered === undefined) {
        // ## R1：**不许抛**（会话打不开 >> 单轮切模型失败）
        // 原事件原样保留（不改写、不合成），三个出口：唯一码 + 计数 + WINDOW 汇总行。
        stats.modelSelectionUnrecoverable += 1
        diag(modelSelectionLine(MODEL_SELECTION_UNRECOVERABLE, id, seq, site)) //#FSP:BBBC9
      }
    }
    return seqs
  }

  /**
   * 日志被换成容器/壳之后，按 seq 复检那几条 `model/selection`（只读这几条，不整段物化）。
   *
   * 复检到的是 {@link assertModelSelectionIntact} 恢复后的值。到这一步仍不完整
   * （例如容器把刚恢复的 `data` 又丢了）→ **仍不抛**：计入
   * `stats.modelSelectionUnrecoverable` + 打 `SFP-MODEL-SELECTION-UNRECOVERABLE`
   * （R1：会话级打不开远比单轮切模型失败严重；宿主会在 turn 层报
   * `MODEL_SWITCH_COMPACTION_FAILED`，用户可换模型重试）。
   *
   * @param {object} session - 宿主 `Session`。
   * @param {readonly number[]} seqs - {@link assertModelSelectionIntact} 返回的 seq 列表。
   * @param {string} site - 校验发生的函数名（文案用）。
   * @returns {void}
   */
  function assertModelSelectionAt(session, seqs, site) {
    if (seqs.length === 0) return
    const id = typeof session?.id === 'string' ? session.id : '(mint)'
    const log = session?.log
    // ## 按 **run 批量读**，不逐条 `log[seq]`
    //
    // 逐条读 `log[seq]` 在 packed 容器上每次都触发 `readAt` → `SHELL-NEEDS-FETCH`
    // → `rangeRead(seq, seq+1)`：**一个事件一次磁盘读**（真机 v14 实测
    // `RANGE×11 events=1`，11 条 model/selection = 11 次读）。
    // 这里把整数 seq 合并成 run（{@link seqRunsOf}，gap=512），每段**一次** `rangeRead`
    // 建 `Map<seq,event>` 再逐条断言。11 条通常合并成 1 段 → 1 次读。
    const numeric = []
    for (const seq of seqs) if (typeof seq === 'number') numeric.push(seq)
    /** @type {Map<number, object>} 批量读回的事件（只覆盖本次需要的 seq）。 */
    const fetched = new Map()
    if (numeric.length > 0 && rangeRead !== undefined) {
      const runs = boundedRuns(numeric)
      for (const run of runs) {
        let slice
        try {
          slice = rangeRead({ id }, run[0], run[1] + 1, { src: 'projection-prefix' })
        } catch (error) {
          // 读失败**不抛**（R10 口径）：不完整的条目由下面逐条断言计数并打唯一码。
          diag( //#FSP:BC49E
            `[WBC49E]  ${PACKED_FETCH_RANGE_FAIL} id=${shortId(id)} span=[${run[0]},${run[1] + 1})`
            + ` cause=${String(error?.message ?? error).slice(0, 160)} at=lib/windowed-log.js:assertModelSelectionAt`,
          )
          slice = undefined
        }
        if (!Array.isArray(slice)) continue
        for (const event of slice) {
          const seq = event?.seq
          if (typeof seq === 'number') fetched.set(seq, event)
        }
      }
    }
    for (const seq of seqs) {
      const event = typeof seq === 'number' && fetched.has(seq)
        ? fetched.get(seq)
        : (log === null || typeof log !== 'object' ? undefined : log[seq])
      if (event === null || typeof event !== 'object' || event.type !== 'model/selection'
        || completeSelectionOf(event) === undefined) {
        stats.modelSelectionUnrecoverable += 1
        diag(modelSelectionLine(MODEL_SELECTION_UNRECOVERABLE, id, seq, site)) //#FSP:BC813
      }
    }
  }


  /**
   * P1：`prepare` 的**通道出口漏斗**（三通道全败也必须留一行）。
   *
   * 真机曾整轮只剩回退，日志里没有任何一行能说明「这次 prepare 到底走了哪条路」。
   * 现在每次 prepare 恰好一行：
   *
   *     WINDOW-CHANNELS applied=[compact|packed|window|none] fallbacks=[…] reason=…
   *
   * `applied=none` **也打** —— 排查可用性事故的第一行就是它。
   */
  const prepareFallbacks = []
  /**
   * 记录一次 prepare 的通道去向并返回会话（唯一出口）。
   *
   * @param {object} session - 会话实例。
   * @param {'compact'|'packed'|'window'|'none'} channel - 实际生效的通道。
   * @param {string} reason - 一句话原因（`ok` / `window-disabled` / …）。
   * @returns {object} `session`（便于 `return finishPrepare(...)`）。
   */
  /** D#4：`applied=none` 的用户可见告警只打一次。 */
  let noneChannelWarnLogged = false

  /**
   * 记录一次“窗口路径未被尝试”的原因（甲：把 checked=0 的门显式化）。
   * 原因码是固定枚举，`windowSkippedReasons` 不会无界增长。
   *
   * @param {string} reason - 枚举原因码。
   * @returns {void}
   */
  function noteWindowSkip(reason) {
    stats.windowSkippedBy = reason
    stats.windowSkippedReasons[reason] = (stats.windowSkippedReasons[reason] ?? 0) + 1
  }

  /**
   * 单会话灰度闸门：这个会话**允许**尝试优化通道吗？
   *
   * `canaryAllow === undefined`（缺省/空/非法名单）→ 恒 `true`，三个入口逐字节回到旧判定。
   * 名单非空 → 只有精确命中或前缀命中的 id 才为 `true`。
   *
   * **调用点必须在各通道真正的「尝试」之前**（window 的窗口化预检、packed 的 `tryPackedShell`、
   * compact 的 `tryCompact`），这样被拒的会话连通道入口都不会进：`stats.windowChecked` /
   * `stats.packedAttempts` 保持 0，`session.log` 保持原始完整数组。
   *
   * 只计数、只打码：被拒是**灰度设计的正常结果**，不是错误，也绝不 throw。
   *
   * @param {object} session - 待判定会话（`prepare` 刚产出的宿主 Session）。
   * @returns {boolean} 允许尝试为 true。
   */
  function canaryAllows(session) {
    if (canaryAllow === undefined) return true
    // 一次 `prepare` 里**只记一次拒绝**：三个通道入口都会调这个函数，逐次计数会把同一个
    // 会话记成 2~3 次（`windowSkippedReasons` 也一样被重复 +1），汇总失真。
    const seen = session !== null && typeof session === 'object'
    if (seen && canaryDeniedSeen.has(session)) return false
    const deny = (reasonCode) => {
      stats.canaryDenied += 1
      if (seen) {
        try { canaryDeniedSeen.add(session) } catch { /* 不可 WeakSet 的宿主形态：不影响判定 */ }
      }
      diag(reasonCode) //#FSP:BD3CB
      return false
    }
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id === undefined || id === '') {
      // 拿不到 id（mint/异常形态）→ 按「不在名单里」处理：灰度期宁可少优化，不可错放。
      return deny(
        'SFP-CANARY-DENY reason=no-id at=lib/windowed-log.js:canaryAllows'
        + '（canarySessionIds 生效期间拿不到会话 id → 不进优化通道）',
      )
    }
    if (canaryMatcherAllows(canaryAllow, id)) return true
    return deny(
      `SFP-CANARY-DENY reason=not-allowlisted id=${shortId(id)}`
      + ' at=lib/windowed-log.js:canaryAllows（canarySessionIds 未包含该会话 → 走原始完整读路径）',
    )
  }

  function finishPrepare(session, channel, reason) {
    // ## D#4：`applied=none` 必须让用户**有感知**（此前是纯 diag）
    //
    // 三通道全失败 = 本会话完全没走优化（内存/首屏收益为零）。用户看不到 diag
    // 文件时对这件事零感知，所以这里额外走一次用户可见通道（每进程一次，不刷屏）。
    if (channel === 'none' && noneChannelWarnLogged === false) {
      noneChannelWarnLogged = true
      const message = `会话未启用任何优化通道（applied=none reason=${reason === undefined || reason === '' ? 'none' : reason}）；`
        + '功能与数据不受影响，代价是内存/首屏未优化。'
      const ctx = sessions?.ctx
      if (typeof ctx?.logger?.warn === 'function') {
        try { ctx.logger.warn(message) } catch { /* 落到 diag（上面已打） */ }
      }
    }
    const fallbacks = prepareFallbacks.length === 0 ? 'none' : prepareFallbacks.join(',')
    diag( //#FSP:BDA93
      `WINDOW-CHANNELS applied=${channel} fallbacks=[${fallbacks}]`
      + ` reason=${reason === undefined || reason === '' ? 'none' : reason}`
      + ` id=${typeof session?.id === 'string' ? shortId(session.id) : '(mint)'}`
      // ## 视图补丁计数（宿主 session-data 的 eventsSnapshot 是否已交视图）
      + ` dataViewPatched=${stats.dataViewPatched} dataViewCopiesAvoided=${stats.dataViewCopiesAvoided}`
      + ` dataViewFallbacks=${stats.dataViewFallbacks}`
      // ## 接入点 4：视图计数（`views=0` + 日志里没有整段快照 = 没发生整段物化）
      + (() => {
        try {
          const vs = viewStats()
          return ` views=${vs.views} rangeMat=${vs.rangeMaterializations} peakRange=${vs.peakRangeLength}`
        } catch {
          return ' views=n/a'
        }
      })(),
    )
    prepareFallbacks.length = 0
    return session
  }

  // ==================== A-R4：导入会话的读期体检 ====================

  /** 体检的**均匀抽样**点数（常数开销：与会话规模无关）。 */
  const IMPORT_HEALTH_SAMPLES = 64
  /** 头部**全量**结构扫描的条数上限（细查前缀，仍是常数）。 */
  const IMPORT_HEALTH_HEAD_SCAN = 1024
  /** 「有 developer/message 却找不到 request/header」的**有界**确认扫描上限。 */
  const IMPORT_HEALTH_HEADER_CONFIRM = 4096
  /** `SFP-IMPORT-SUSPECT` 逐会话一次性码的去重上限（防日志刷屏）。 */
  const IMPORT_SUSPECT_LOG_MAX = 64
  /** @type {Set<string>} 已打过一次性码的会话 id。 */
  const importSuspectLogged = new Set()

  /**
   * 读期体检：这批事件**是不是可能来自绕过 `Session.create` 的导入路径**。
   *
   * ## 为什么需要它（A-R4 审计）
   *
   * 宿主 `dsh-deepseek-chat-import/lib/index.js:1355-1375` 的 `writeSession()`
   * 走的是 `persistence.create(header)` + `handle.append(conversion.events)`，
   * **不经 `Session.create` 的完整校验**、也不经过我们的 `write-guard`。
   * 转换器若产出「seq 不密集 / `surfaceOp` 区间不闭合 / `developer/message`
   * 引用了不存在的 `request/header`」的文件，第一次打开时宿主
   * `planSurfaceEvent` 重放或我们的 `boundaryOf` 就会抛错 → **会话打不开**。
   *
   * ## 为什么必须廉价
   *
   * 只读「头部 1024 条 + 均匀 64 个点 + 有界确认扫描」，**不扫全量**
   * （10 万条会话的实测开销 < 1 ms；见交付报告）。
   * 误判方向刻意**偏向降级**：可疑就退回全量真身，宁可少省内存，不可打不开。
   *
   * ## 判据（任一命中即可疑）
   *
   * 1. `seq` 不满足 `log[i].seq === i`（含 `log[0].seq !== 0`）；
   * 2. `surfaceOp` 结构坏：`replace` 的 `startSeq..endSeq` 不闭合/越界/不指向更早事件，
   *    `append` 的 seq 非单增（抽样内）；
   * 3. 前缀里有 `developer/message` 却**找不到任何 `request/header`**
   *    （抽样 + 头部有界确认扫描）；
   * 4. `developer/message.headerSeq` 指向的不是 `request/header`（O(1) 点查）。
   *
   * @param {object} session - 刚建好的会话（`session.log` 仍是数组）。
   * @returns {{ reason: string, seq: number } | undefined} 可疑结论；健康时 `undefined`。
   */
  function importHealthOf(session) {
    const log = session?.log
    if (!Array.isArray(log)) return undefined
    const total = log.length
    if (total === 0) return undefined
    // 取样位点：头部全量 + 均匀抽样（去重、升序）。
    /** @type {number[]} */
    const indexes = []
    const seen = new Set()
    const head = Math.min(total, IMPORT_HEALTH_HEAD_SCAN)
    for (let i = 0; i < head; i += 1) {
      indexes.push(i)
      seen.add(i)
    }
    for (let k = 0; k < IMPORT_HEALTH_SAMPLES; k += 1) {
      const i = k === IMPORT_HEALTH_SAMPLES - 1
        ? total - 1
        : Math.floor(((total - 1) * k) / (IMPORT_HEALTH_SAMPLES - 1))
      if (!seen.has(i)) {
        seen.add(i)
        indexes.push(i)
      }
    }
    indexes.sort((a, b) => a - b)

    let lastAppendSeq = -1
    let sawHeader = false
    let developerSeq = -1
    /** 头部窗口内按偏移增量维护的 surface 节点 seq（只用于 `replace` 目标成员校验）。 */
    const nodes = []
    for (const i of indexes) {
      const event = log[i]
      if (event === null || typeof event !== 'object') return { reason: 'event-shape', seq: i }
      // ① seq 必须从 0 密集（`append` 重编号错位是最常见的导入损坏）。
      if (event.seq !== i) return { reason: i === 0 ? 'seq-origin' : 'seq-non-dense', seq: i }
      // ② surfaceOp 结构必须闭合且指向更早事件。
      const op = event.surfaceOp
      if (op === 'append') {
        if (event.seq <= lastAppendSeq) return { reason: 'surface-append-order', seq: i }
        lastAppendSeq = event.seq
        if (i < head) nodes.push(i)
      } else if (op !== null && typeof op === 'object' && !Array.isArray(op)) {
        const start = op.startSeq
        const end = op.endSeq
        if (op.op !== 'replace') return { reason: 'surface-op-shape', seq: i }
        if (typeof start !== 'number' || typeof end !== 'number'
          || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
          || start < 0 || end < start || end >= event.seq) {
          return { reason: 'surface-op-unclosed', seq: i }
        }
        // 头部窗口内还能做**目标成员**校验：`replace` 必须覆盖当前 surface 上的连续节点，
        // 否则宿主 `planSurfaceEvent` 重放会抛「replace target is not a surface node」。
        if (i < head) {
          const at = nodes.indexOf(start)
          const endAt = nodes.indexOf(end)
          if (at < 0 || endAt < at) return { reason: 'surface-op-unmatched', seq: i }
          nodes.splice(at, endAt - at + 1, i)
        }
      }
      // ③④ developer/message 与 request/header 的配对。
      if (event.type === 'request/header') sawHeader = true
      if (event.type === 'developer/message') {
        if (developerSeq < 0) developerSeq = i
        const headerSeq = event.data?.headerSeq
        if (typeof headerSeq === 'number') {
          if (!Number.isSafeInteger(headerSeq) || headerSeq < 0 || headerSeq >= total
            || log[headerSeq]?.type !== 'request/header') {
            return { reason: 'developer-header-missing', seq: i }
          }
          sawHeader = true
        }
      }
    }
    // ③ 有 developer/message 但（取样内）没有任何 request/header → 有界确认扫描。
    if (developerSeq >= 0 && !sawHeader) {
      const limit = Math.min(total, IMPORT_HEALTH_HEADER_CONFIRM)
      for (let i = 0; i < limit; i += 1) {
        if (log[i]?.type === 'request/header') { sawHeader = true; break }
      }
      if (!sawHeader) return { reason: 'no-request-header', seq: developerSeq }
    }
    return undefined
  }

  /**
   * 打一次 `SFP-IMPORT-SUSPECT`（每会话 id 一次；超过去重上限也不再刷屏）。
   *
   * @param {object} session - 会话。
   * @param {{ reason: string, seq: number }} verdict - 体检结论。
   * @returns {void}
   */
  function noteImportSuspect(session, verdict) {
    const id = typeof session?.id === 'string' ? session.id : '(mint)'
    if (importSuspectLogged.has(id) || importSuspectLogged.size >= IMPORT_SUSPECT_LOG_MAX) return
    importSuspectLogged.add(id)
    diag( //#FSP:BF7CD
      `SFP-IMPORT-SUSPECT reason=${verdict.reason} id=${shortId(id)} seq=${verdict.seq}`
      + ' at=lib/windowed-log.js:prepare（读期体检判定为可疑导入 → 不打壳/不窗口化，退回全量真身）',
    )
  }

  /**
   * 给可疑导入会话登记**provenance 自指**：`seq → 自身`（A-R4 的第二半）。
   *
   * 这类会话的前缀没有 provenance 条目，fork/窗口化后写盘时 `sourceIdOfSeq`
   * 的兜底会把它误判归属 → `RANGE-MISS` 整批拒绝写盘。登记「每个 seq 都属于自己」
   * 是这类文件唯一正确的归属（它的全部事件确实都在自己的文件里）。
   *
   * 登记**必须可验证**：目标条目要真的在表里且条数等于 `log.length`，
   * 否则计数 `importProvenanceUnregistered` + 唯一码，绝不静默。
   *
   * @param {object} session - 会话。
   * @returns {void}
   */
  function registerImportSelfProvenance(session) {
    const log = session?.log
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id === undefined || !Array.isArray(log) || log.length === 0) {
      stats.importProvenanceUnregistered += 1
      diag( //#FSP:BFC77
        `SFP-IMPORT-PROVENANCE-UNREGISTERED reason=no-session-or-log id=${id === undefined ? '(mint)' : shortId(id)}`
        + ` events=${Array.isArray(log) ? log.length : -1} at=lib/windowed-log.js:registerImportSelfProvenance`,
      )
      return
    }
    const total = log.length
    const self = new Map()
    for (let i = 0; i < total; i += 1) self.set(i, id)
    try {
      recordProvenance(id, self)
    } catch (error) {
      stats.importProvenanceUnregistered += 1
      diag( //#FSP:BFE70
        `SFP-IMPORT-PROVENANCE-UNREGISTERED reason=record-threw id=${shortId(id)} events=${total}`
        + ` err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 120)}`
        + ' at=lib/windowed-log.js:registerImportSelfProvenance',
      )
      return
    }
    const registered = provenanceOf(id)
    if (registered === undefined || registered.size !== total) {
      stats.importProvenanceUnregistered += 1
      diag( //#FSP:C0038
        `SFP-IMPORT-PROVENANCE-UNREGISTERED reason=not-in-table id=${shortId(id)} events=${total}`
        + ` registered=${registered === undefined ? 0 : registered.size}`
        + ' at=lib/windowed-log.js:registerImportSelfProvenance',
      )
      return
    }
    stats.importProvenanceSelfRegistered += 1
    diag(`PROVENANCE-SELF id=${shortId(id)} seqs=${total}（可疑导入会话：seq→自身，避免写盘按错会话回盘）`) //#FSP:C0187
  }

// ==================== 0.3.0 适配：prepare 入参形状（(id, opts) vs (SessionData, opts)） ====================
//
// 0.2.2：`prepare(id, options)`，第一参是**字符串 id**。
// 0.3.0：`prepare(data, options)`，第一参是 **SessionData 对象**（含 snapshotEvents 方法/events 数组）。
// 两者 arity 都是 2 → **不能只看 arity**，必须叠加第一参的实际类型。判不出就 fallback + 唯一码。
/** prepare 形状判定的唯一码（判不出 → 原样转发、不做窗口化）。 */
const PREPARE_ARITY_FALLBACK = 'SFP-PREPARE-ARITY-FALLBACK'
/** 形状判定计数（真机 grep 用）。 */
const prepareShapeCounts = { legacy: 0, sessionData: 0, fallback: 0 }

/**
 * 判定 `prepare` 收的是哪一代入参形状。
 *
 * @param {unknown} first - 第一次实参。
 * @returns {'legacy' | 'sessionData' | 'fallback'} 判定结果。
 */
/**
 * 双源解析宿主符号：先 `store` 后 `session`。
 *
 * 0.2.2：foldSurface / pluginRecordOf / appendPluginRecord 在 @deepseek-ai/dsh-session；
 * 0.3.0：迁到 @deepseek-ai/dsh-session-store（dsh-session 那边已删）。
 *
 * @param {{store?: object, session?: object} | undefined} input - index.js 的探测结果。
 * @param {(message: string) => void} [diagSink] - 诊断出口。
 * @returns {{source: string, foldSurface?: Function, pluginRecordOf?: Function, appendPluginRecord?: Function}} 选择结果。
 */
function resolveHostSymbols(input, diagSink) {
  const sink = typeof diagSink === 'function' ? diagSink : () => {}
  const names = ['foldSurface', 'pluginRecordOf', 'appendPluginRecord']
  if (input === undefined || input === null) {
    sink('SFP-HOSTSYM-ABSENT reason=not-supplied at=lib/windowed-log.js:resolveHostSymbols')
    return { source: 'missing' }
  }
  for (const bucket of ['store', 'session']) {
    const mod = bucket === 'store' ? input.store : input.session
    if (mod === undefined || mod === null) continue
    const hits = {}
    for (const name of names) {
      if (typeof mod[name] === 'function') hits[name] = mod[name]
    }
    if (Object.keys(hits).length === 0) continue
    // host-version 断言：取到哪个源本身就是"宿主是哪一代"的证词（真机 grep 一行即可）。
    sink(`WINDOW-HOSTSYM source=${String(input.source ?? bucket)} hits=${Object.keys(hits).join(',')} missing=${names.filter((n) => !hits[n]).join(',')}`)
    return { source: String(input.source ?? bucket), bucket, ...hits }
  }
  sink('SFP-HOSTSYM-MISSING names=foldSurface,pluginRecordOf,appendPluginRecord at=lib/windowed-log.js:resolveHostSymbols')
  return { source: 'missing' }
}

/**
 * 构造单会话灰度名单的匹配器（`canarySessionIds`）。
 *
 * ## 为什么返回 `undefined` 而不是空集
 *
 * 「不限制」（缺省/空/非法）与「名单为空、谁都不许」是**两种相反**的语义：
 * 前者必须保持今天的行为（所有会话都允许），所以用一个 `undefined` 哨兵显式表达，
 * 绝不把非法输入 fallback 成「谁都不许」（那等于一次配置写错就悄悄把优化全关）。
 *
 * ## 匹配规则
 *
 * | 名单项 | 匹配 |
 * |---|---|
 * | `session-abc` | **精确**相等 |
 * | `session-*` | **前缀**（去掉结尾 `*` 后 `startsWith`） |
 *
 * 只有结尾 `*` 是通配；空白项 / 空串 / 去掉 `*` 后为空（如 `"*"`）都不算有效项。
 * `index.js:resolveCanarySessionIds` 已经做了一遍同样的规范化，这里**再兜一次**：
 * 直连 `installWindowedLog` 的探针/对拍不经过 index.js，两处必须同语义。
 *
 * @param {unknown} raw - `config.canarySessionIds` 原值（或任意非法值）。
 * @returns {{ exact: Set<string>, prefixes: string[] } | undefined} 匹配器；`undefined` = 不限制。
 */
function buildCanaryAllow(raw) {
  if (!Array.isArray(raw)) return undefined
  const exact = new Set()
  const prefixes = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const item = entry.trim()
    if (item === '') continue
    if (item.endsWith('*')) {
      const prefix = item.slice(0, -1)
      if (prefix !== '') prefixes.push(prefix)
      continue
    }
    exact.add(item)
  }
  if (exact.size === 0 && prefixes.length === 0) return undefined
  return { exact, prefixes }
}

/**
 * 名单匹配的**纯函数**版：只回答「这个 id 是否在名单里」，**不计数、不打日志、无副作用**。
 *
 * ## 为什么必须有它（缺陷 2，P2）
 *
 * 窗口化预检发生在 `session` 还不存在的时候，只能拿 `prepare` 的原始 `id` 判；早先那里调的是
 * `canaryAllows({ id })`（临时对象），而拒绝去重是按**对象引用**（WeakSet）——临时对象永远不命中
 * 真会话，于是预检 deny 一次、正式判定再 deny 一次：`stats.canaryDenied=2`、`SFP-CANARY-DENY` 两行。
 * 现在预检只走这个纯函数，计数/日志只在针对**真实 session**的正式判定（{@link canaryAllows}）里做，
 * 一次 `prepare` 至多记一次。
 *
 * @param {{ exact: Set<string>, prefixes: string[] } | undefined} allow - 匹配器；`undefined` = 不限制。
 * @param {unknown} id - 会话 id（非字符串/空串一律视为**不在名单**）。
 * @returns {boolean} 在名单里（或名单不限制）为 true。
 */
function canaryMatcherAllows(allow, id) {
  if (allow === undefined) return true
  if (typeof id !== 'string' || id === '') return false
  if (allow.exact.has(id)) return true
  for (const prefix of allow.prefixes) {
    if (id.startsWith(prefix)) return true
  }
  return false
}

function detectPrepareShape(first) {
  if (typeof first === 'string') return 'legacy'
  // 0.2.2 允许 `id` 为 undefined（mint）；0.3.0 也允许 data 省略。
  if (first === undefined || first === null) return 'legacy'
  if (typeof first === 'object' && !Array.isArray(first)) {
    // 0.3.0 的 SessionData：要么是事件容器（有 events 数组 / snapshotEvents 方法），
    // 要么至少带一个对象形态的 header。两者都像才认，否则算判不出。
    if (Array.isArray(first.events) || typeof first.snapshotEvents === 'function') return 'sessionData'
    if (first.header !== null && typeof first.header === 'object' && !Array.isArray(first.header)) return 'sessionData'
    return 'fallback'
  }
  return 'fallback'
}

/**
 * 把插件内部 `prepare(id, options)` 的调用换算成 0.3.0 `prepare(SessionData, options)`。
 *
 * `options.seed` → `events`；`options.inheritedEventCount` → 同名键；`id`/`header` 原样带上。
 *
 * @param {string | undefined} id - 会话 id。
 * @param {object | undefined} options - 0.2.2 形状的选项。
 * @returns {{data: object, options: object}} 换算结果。
 */
/**
 * A10：从 **0.3.0 SessionData** 里取事件数组（fastSeeds / 快路径的 seed 来源）。
 *
 * 0.3.0 的 `prepare(data, options)` 第一参是 SessionData：可能带 `events` 数组、
 * 也可能只有 `snapshotEvents()` **方法**（真机 `data.snapshotEvents is not a function` 已证）。
 * 取不到就返回 `undefined` —— 调用方必须 fail-open + 唯一码，**不许**当空数组。
 *
 * @param {unknown} data - 宿主 SessionData。
 * @returns {readonly object[] | undefined} 事件数组；取不到 undefined。
 */
function seedOfSessionData(data) {
  if (data === null || typeof data !== 'object') return undefined
  // item5：0.3.0 插件会把 `snapshotEvents` 补成惰性视图；`Array.isArray` 兜底会恒失效。
  // 先认真实数组/惰性视图（两者都可按下标/迭代读取），再退回旧路径。
  const direct = data.events
  if (Array.isArray(direct) && direct.length > 0) return direct
  if (typeof direct === 'object' && direct !== null && isLazyEventsView(direct) && typeof direct.length === 'number' && direct.length > 0) return direct
  if (typeof data.snapshotEvents === 'function') {
    try {
      const snapshot = data.snapshotEvents()
      if (Array.isArray(snapshot) && snapshot.length > 0) return snapshot
      if (isLazyEventsView(snapshot) && typeof snapshot.length === 'number' && snapshot.length > 0) return snapshot
    } catch {
      return undefined
    }
  }
  return undefined
}
function sessionDataFromPrepareArgs(id, options) {
  const source = options !== null && typeof options === 'object' ? options : {}
  const header = source.header !== null && typeof source.header === 'object' ? source.header : { id, isSeeded: false }
  const data = {
    id,
    header,
    events: Array.isArray(source.seed) ? source.seed : [],
    inheritedEventCount: typeof source.inheritedEventCount === 'number' ? source.inheritedEventCount : 0,
  }
  const forwarded = { ...source }
  delete forwarded.seed
  return { data, options: forwarded }
}
  function prepare(id, options) {
    // ## 0.3.0 适配：形状在**这里**判一次，往下统一用"会话 id"语义
    const shape = detectPrepareShape(id)
    prepareShapeCounts[shape] += 1
    if (shape === 'sessionData') {
      if (prepareShapeCounts.sessionData === 1) {
        diag('WINDOW-HOST-PROBE mode=sessionData-0.3.0 surface=prepare at=lib/windowed-log.js:prepare') //#FSP:C25A8
      }
      const sid = typeof id?.id === 'string' ? id.id : (typeof id?.header?.id === 'string' ? id.header.id : undefined)
      const opts = options !== null && typeof options === 'object' ? options : undefined
      // ## A10：把 SessionData 接给 fastSeeds / 快路径（旧实现这里**不产出 seed**，下面是死代码）
      //
      // 0.2.2 的 seed 在 `options.seed`；0.3.0 在 SessionData 的 `events` / `snapshotEvents()`。
      // 取不到 → **fail-open + 唯一码**（照常走宿主原通道），绝不静默、绝不 TypeError。
      // 先走 `sessionDataFromPrepareArgs`（统一换算入口，此前**无调用方**=死代码）：由它给出
      // 规范化后的 SessionData；若宿主原始 data 里没有 events，就用它的事件数组兜底。
      const normalized = sessionDataFromPrepareArgs(id, opts)
      const dataSeed = seedOfSessionData(id) ?? (Array.isArray(normalized.data.events) && normalized.data.events.length > 0
        ? normalized.data.events
        : undefined)
      if (dataSeed === undefined) {
        stats.prepareSeedAbsent = (stats.prepareSeedAbsent ?? 0) + 1
        if (stats.prepareSeedAbsent === 1) {
          diag('SFP-PREPARE-SEED-ABSENT surface=sessionData（SessionData 无 events/snapshotEvents → 快路径不武装，照常走宿主通道）') //#FSP:A310
        } //#FSP:C2AC5
      } else {
        stats.prepareSeedProduced = (stats.prepareSeedProduced ?? 0) + 1
      }
      touchResident(sid)
      pinResident(sid)
      try {
        return prepareInner.call(this, sid, {
          ...opts,
          // F2：宿主 0.3.0 的 options 只有 {mode}；inheritedEventCount 在 SessionData 上。
          // 不透传 → prepareInner 的 inheritedSources/sessionSource 解析恒为死代码。
          ...(typeof id?.inheritedEventCount === 'number' ? { inheritedEventCount: id.inheritedEventCount } : {}),
          __sfpSessionData: id,
          __sfpShape: 'sessionData',
          // 产出 seed：让 `fastSeeds.add` / `ensureCreatePatch` 在 0.3.0 上**可达**。
          ...(dataSeed === undefined ? {} : { seed: dataSeed }),
        })
      } finally {
        unpinResident(sid)
      }
    }
    if (shape === 'fallback') {
      diag(`${PREPARE_ARITY_FALLBACK} first=${typeof id} at=lib/windowed-log.js:prepare（形状判不出 → 原样转发，不做窗口化）`) //#FSP:C2EE2
      return originalPrepare.call(this, id, options)
    }
    // 驻留 LRU：prepare 是"这个会话正在被打开/使用"的强信号；pin 到 prepare 结束
    // （`enforceResidentCap` 本身也排除 `currentId`，这里是双保险）。
    const sid = typeof id === 'string' ? id : undefined
    touchResident(sid)
    pinResident(sid)
    try {
      return prepareInner.call(this, id, options)
    } finally {
      unpinResident(sid)
    }
  }

  function prepareInner(id, options) {
    // ## enabled=false 要能自证（**在 packed/列存早退之前**）
    //
    // 纯 packed 负载下 `PACKED-APPLY` 会先接管并直接 return，走不到下面
    // `if (!enabled)` 分支 —— 若那条日志放在分支里，线上永远看不到「窗口化是配置关的」。
    // 所以这里提前打，且**每进程一次**（`windowDisabledLogged`）。
    if (!enabled && windowDisabledLogged === false) {
      windowDisabledLogged = true
      diag('WINDOW-OFF reason=disabled-by-config（窗口化未启用）') //#FSP:C334D
    }
    /** 本次 prepare 是否从「含骨架的 seed」回盘而来。 */
    let rehydratedFromSeed = false
    /**
     * 「seq → 真实来源会话 id」映射。
     *
     * ## 为什么必须在这里记、并一路传给 tryWindow（缺陷 D 的正确修法）
     *
     * fork 链路：
     *   1. A 窗口化 → `A.snapshotEvents()` 全是骨架，`skeletonSourceOf = A`
     *   2. `fork` → `buildForkSeed` → `create(B, { seed })`
     *   3. **这里** `rehydrateSeed(seed)` 靠 `skeletonSourceOf` 拿到了 A，
     *      从 A 的文件回盘成功 —— **此刻是唯一确知「这批 seq 来自 A」的时刻**
     *   4. `originalPrepare` 建出 B
     *
     * 如果第 4 步之后重新窗口化 B 时只用 `session.id`（或 `header.parentSession`，
     * fork 根本不传它），继承前缀就会被标成 B —— 而那些 seq 只在 A 的文件里，
     * 落盘时读不到 → fork 失败。
     *
     * 所以把第 3 步的知识留存下来传给 `tryWindow`。
     */
    /** @type {Map<number, string> | undefined} */
    let inheritedSources
    // ## 与回补同闸门（issue #10.1）：`seedRehydrate` 而不是 `enabled`
    //
    // `enabled:false + packedShell:true`（默认配置）下 fork 的前缀来自**源会话**；
    // 不登记这层映射，后续写盘会把继承段标成目标会话 → 读不到真身。
    if (seedRehydrate && options !== null && typeof options === 'object' && Array.isArray(options.seed) && typeof id === 'string') {
      // 先把 target 映射回**源会话**：克隆过的 seed 会丢事件 Symbol，只有指纹可靠。
      const seedSource = sourceOfSeed(options.seed)
      if (seedSource !== undefined && seedSource.source !== id) {
        sessionSource.set(id, seedSource.source)
        diag(`PROVENANCE-REG target=${shortId(id)} source=${shortId(seedSource.source)} by=${seedSource.by}`) //#FSP:C3AB9
      }
    }
    // ## issue #10.1：回补闸门是 `seedRehydrate`，**不是** `enabled`
    //
    // `enabled` = 「这次要不要造骨架」；回补 = 「seed 里的骨架要不要换回真身」。
    // 默认配置 `enabled:false, packedShell:true` 下前缀全是 packed 壳，
    // `fork()` 把它当 seed 交给 `Session.create` —— 旧实现把这整段锁在 `enabled` 里，
    // 回补根本没跑，壳就直接当种子进了宿主（见 `seedRehydrate` 的推导）。
    // 现在：窗口化 / packed / 列存任一能造骨架的通道开着就必须回补
    //（`seedRehydrate` 已把它们三项合并；显式传 `seedRehydrate: true` 可单独打开）。
    if (seedRehydrate && options !== null && typeof options === 'object' && Array.isArray(options.seed)) {
      // 回盘**之前**先记下每段骨架的真实来源（回盘后骨架就被替换掉了）。
      for (const event of options.seed) {
        if (!isSkeletonEvent(event)) continue
        const source = skeletonSourceOf(event)
        if (source === undefined || typeof event.seq !== 'number') continue
        inheritedSources ??= new Map()
        inheritedSources.set(event.seq, source)
      }
      const repaired = rehydrateSeed(options.seed)
      // undefined 表示「种子含骨架且补不回来」：绝不能把骨架当种子落盘。
      if (repaired === undefined) {
        throw new Error('session-firstpaint: refusing to build a Session from window skeletons (rehydrate failed)') //#FSP:C40AF
      }
      if (repaired !== options.seed) {
        options = { ...options, seed: repaired }
        rehydratedFromSeed = true
      }
    }
    // ## fork 继承段的来源判定（2026-12-13，fork-harness 实测 56 条不可读的根因）
    //
    // packed 模式下父会话的继承段在 seed 里是**真身**（没有 `SKELETONS` 标记），
    // 上面的骨架收集循环一条都收不到 → `inheritedSources` 为 undefined →
    // `tryPackedShell` 的 `prefixSourceIdOf` 三条线索全空 → 继承段被当成本会话
    // 自有段 → 读**子文件**（那里没有那些 seq）→ 每条 fail-closed 抛错。
    //
    // 裁决（lead 定档）：`inheritedEventCount > 0` 时把 `[0, inheritedEventCount)`
    // **整段**映射到唯一可信的父会话 id，优先级：
    //   1. 账本（`sessionSource` / `sourceOfSeed` 指纹）—— 已登记过就直接用；
    //   2. `sessions.list()` 里仍在的父会话 —— 按 seed 尾部/槽位不可能反推，
    //      所以只在"名单里恰好有一个**非本会话**的**seeded 祖先**"时采用；
    //   3. 都拿不到 → **fail-closed**（抛明确失败收据），绝不退回读子会话自己的文件。
    if (options !== null && typeof options === 'object' && Array.isArray(options.seed)
      && typeof id === 'string' && id !== '') {
      const inheritedCount = typeof options.inheritedEventCount === 'number' && options.inheritedEventCount > 0
        ? options.inheritedEventCount
        : 0
      if (inheritedCount > 0) {
        inheritedSources ??= new Map()
        const covered = inheritedSources.size >= inheritedCount
        if (!covered) {
          /** 冷读子会话自己的完整磁盘文件：继承段就在本文件里，无需实时父来源。 */
          let selfComplete = false
          if (typeof rangeRead === 'function') {
            try {
              const probeSelf = rangeRead({ id }, 0, Math.min(inheritedCount, 4))
              selfComplete = Array.isArray(probeSelf) && probeSelf.length > 0
                && typeof probeSelf[0]?.seq === 'number' && probeSelf[0].seq === 0
            } catch { selfComplete = false }
          }
          /** 全前缀比较共用判据（与 boundary 内的 comparable 同口径，提到外层供 fullPrefixOf 使用）。 */
          const prefixComparable = (event) => event !== null && typeof event === 'object'
            && !isSkeletonEvent(event) && !isSlimmedEvent(event)
            && !isMinimizedShellPayloadEvent(event) && event[SHELL_MINIMAL] !== true
          const prefixSameEvent = (a, b) => a !== null && b !== null && typeof a === 'object' && typeof b === 'object'
            && prefixComparable(a) && prefixComparable(b)
            && a.type === b.type && a.time === b.time
            && isDeepStrictEqual(a.data, b.data)
          /** 候选的 inheritedCount-1 边界是否与 seed 的边界事件 seq/type/time 对齐。 */
          const matchesInheritedBoundary = (candidate) => {
            if (typeof rangeRead !== 'function') return false
            try {
              const probeEnd = rangeRead({ id: candidate }, inheritedCount - 1, inheritedCount)
              const endEvent = Array.isArray(probeEnd) ? probeEnd[0] : undefined
              if (endEvent === undefined || endEvent.seq !== inheritedCount - 1) return false
              const seedEnd = options.seed[inheritedCount - 1]
              if (seedEnd === null || typeof seedEnd !== 'object') return false
              if (seedEnd.type !== endEvent.type || seedEnd.time !== endEvent.time) return false
              // type/time 可能被同一 timeBase 的无关会话撞上；必须有**内容可证**匹配。
              // 结构事件（turn/end、step/start 等）没有 payload，但 data 仍有 turn/step/reason，
              // 可以比较；不能把 hasRealPayload 当整条边界的必要条件。
              const comparable = (event) => event !== null && typeof event === 'object'
                && !isSkeletonEvent(event) && !isSlimmedEvent(event)
                && !isMinimizedShellPayloadEvent(event) && event[SHELL_MINIMAL] !== true
              const sameEvent = (a, b) => a !== null && b !== null && typeof a === 'object' && typeof b === 'object'
                && comparable(a) && comparable(b)
                && a.type === b.type && a.time === b.time
                && isDeepStrictEqual(a.data, b.data)
              if (!sameEvent(seedEnd, endEvent)) return false
              // 多点采样继承前缀（端点 + 1/4 + 1/2 + 3/4，排除已在上面校验的 n-1）：
              // 同生成器/同 timeBase 的无关会话可能连边界 data 都一样，必须用前缀摘要区分。
              const samples = new Set([0, Math.floor((inheritedCount - 1) / 4), Math.floor((inheritedCount - 1) / 2), Math.floor(3 * (inheritedCount - 1) / 4)])
              samples.delete(inheritedCount - 1)
              for (const seq of samples) {
                if (seq < 0 || seq >= inheritedCount) continue
                const seedSample = options.seed[seq]
                if (seedSample === null || typeof seedSample !== 'object' || !comparable(seedSample)) continue
                const probeSample = rangeRead({ id: candidate }, seq, seq + 1)
                const diskSample = Array.isArray(probeSample) ? probeSample[0] : undefined
                if (diskSample === undefined || diskSample.seq !== seq) return false
                if (!sameEvent(seedSample, diskSample)) return false
              }
              // 边界本身已通过 sameEvent：inheritedCount===1 或所有非边界 seed 样本
              // 都被骨架化/不可比时，接受边界作为唯一证据（安全取舍：边界 seq/type/time/data 已证）。
              return true
            } catch { return false }
          }
          /**
           * 单候选与多候选共用的完整继承前缀证明：磁盘真身优先，live.log 只补磁盘缺/不可比的 seq。
           * 任一 seed 可比 seq 在两侧都不可比/读不到 → unknown；同 seq 真身不同 → mismatch。
           */
          const fullPrefixOf = (candidate) => {
            try {
              let diskAll
              if (typeof rangeRead === 'function') {
                try {
                  const direct = rangeRead({ id: candidate }, 0, inheritedCount)
                  if (Array.isArray(direct) && direct.length >= inheritedCount) diskAll = direct
                  else {
                    const head = inheritedCount > 1 ? rangeRead({ id: candidate }, 0, inheritedCount - 1) : []
                    const last = rangeRead({ id: candidate }, inheritedCount - 1, inheritedCount)
                    const joined = Array.isArray(head) && Array.isArray(last) ? [...head, ...last] : undefined
                    if (Array.isArray(joined) && joined.length >= inheritedCount) diskAll = joined
                  }
                } catch { diskAll = undefined }
              }
              // 索引对齐：磁盘候选必须从 seq0 起；首条错位的够长数组不能当继承前缀（交给 live 可比真身补充）。
              if (Array.isArray(diskAll) && diskAll[0]?.seq !== 0) diskAll = undefined
              let live
              try { live = typeof sessions?.get === 'function' ? sessions.get(candidate) : undefined } catch { live = undefined }
              if (live === undefined && typeof sessions?.list === 'function') {
                live = sessions.list().find((item) => item?.id === candidate)
              }
              const liveLog = live?.log
              const liveLen = typeof liveLog?.length === 'number' ? liveLog.length : -1
              let comparable = 0
              let nonBoundaryComparable = 0
              for (let seq = 0; seq < inheritedCount; seq += 1) {
                const seedEvent = options.seed[seq]
                if (seedEvent === null || typeof seedEvent !== 'object' || !prefixComparable(seedEvent)) continue
                const diskEvent = Array.isArray(diskAll) ? diskAll[seq] : undefined
                const liveEvent = liveLen > seq ? liveLog[seq] : undefined
                // 磁盘优先；磁盘该 seq 缺失/骨架/壳时才用 live 的**可比真身**补充。
                let event
                if (prefixComparable(diskEvent)) event = diskEvent
                else if (prefixComparable(liveEvent)) event = liveEvent
                else return { ok: false, comparable, unknown: true, reason: 'no-comparable', diskLen: Array.isArray(diskAll) ? diskAll.length : -1, liveLen, seq }
                if (event.seq !== seq) return { ok: false, comparable, unknown: true, reason: 'seq-mismatch', seq }
                if (!prefixSameEvent(seedEvent, event)) return { ok: false, comparable, mismatch: true, seq }
                comparable += 1
                if (seq !== inheritedCount - 1) nonBoundaryComparable += 1
              }
              if (comparable === 0 || (inheritedCount > 1 && nonBoundaryComparable === 0)) {
                return { ok: false, comparable, unknown: true, reason: 'insufficient-comparable', diskLen: Array.isArray(diskAll) ? diskAll.length : -1, liveLen, nonBoundaryComparable }
              }
              return { ok: true, comparable }
            } catch (error) { return { ok: false, comparable: 0, unknown: true, reason: 'throw:' + String(error?.message ?? error).slice(0, 80) } }
          }
          /** 父会话 id（来源判定结果）。 */
          let parentId = selfComplete ? id : sourceOfSession(id)
          let by = selfComplete ? 'self-complete' : (parentId !== undefined ? 'ledger' : '')
          /** step2 单候选的完整前缀结果缓存；2c 复用，避免同一候选重复读整段前缀。 */
          const prefixResultCache = new Map()
          if (parentId === undefined) {
            // 2) 名单兜底：只接受**唯一**一个 seeded 祖先（父会话 fork 时仍在 store 里）。
            try {
              const candidates = []
              if (typeof sessions?.list === 'function') {
                for (const live of sessions.list()) {
                  const liveId = typeof live?.id === 'string' ? live.id : undefined
                  if (liveId === undefined || liveId === id) continue
                  // 祖先判定：它的 log 长度覆盖本会话继承段（父会话必然 >= inheritedCount）。
                  const liveLen = typeof live?.log?.length === 'number' ? live.log.length : 0
                  if (liveLen < inheritedCount) continue
                  // 唯一候选也必须过继承边界校验；否则会静默认无关活会话为父。
                  if (!matchesInheritedBoundary(liveId)) continue
                  candidates.push(liveId)
                }
              }
              if (candidates.length === 1) {
                // 单候选也必须过完整前缀校验，不能只靠 boundary+4 点采样。
                const prefix = fullPrefixOf(candidates[0])
                prefixResultCache.set(candidates[0], prefix)
                if (prefix.ok === true) {
                  parentId = candidates[0]
                  by = 'sessions'
                } else if (prefix.mismatch === true) {
                  diag(`SFP-INHERITED-PREFIX-MISMATCH id=${shortId(id)} candidates=1` //#FSP:C6D5A
                    + ` at=lib/windowed-log.js:prepareInner（单候选完整前缀与 seed 不一致 → 排除）`)
                } else if (prefix.unknown === true) {
                  diag(`SFP-INHERITED-PREFIX-UNCOMPARABLE id=${shortId(id)} total=1 unknown=1` //#FSP:C6E69
                    + ` detail=${JSON.stringify([{ id: shortId(candidates[0]), reason: prefix.reason }])}`
                    + ' at=lib/windowed-log.js:prepareInner（step2 单候选完整前缀不可比 → 继续 2c/fail-closed）')
                }
              }
            } catch (error) {
              // 名单扫描失败 = 判据不可用 → 走下面的 fail-closed（绝不退化成"读子会话自己的文件"）。
              diag( //#FSP:C7086
                `SFP-INHERITED-PARENT-SCAN-FAIL id=${shortId(id)} cause=${String(error?.message ?? error).slice(0, 120)}`
                + ' at=lib/windowed-log.js:prepareInner',
              )
            }
          }
          if (!selfComplete && (parentId === undefined || parentId === id)) {
            // ## 2c（P0，真机 6e78a916）：**账本为空也能 fork** —— 父会话文件存在就放行
            //
            // 真机证据：会话拷到新的 DSH_HOME（或重启 DSH）后再 fork：
            //   PROVENANCE-LOOKUP-MISS → 账本空 → 上面 1/2 都拿不到 → INHERITED-SOURCE-UNKNOWN。
            // 但 fork 的父会话**就在调用现场**（`SessionStore.fork(session, count)` 的入参），
            // 宿主只是不把它传给 `create(seed)`（meta 只有 cwd+isSeeded）。所以"账本没登记"
            // 不等于"来源未知"：继承段一定在**父会话文件**里。
            //
            // 判据（不猜、也绝不退回读子会话自己）：从 `recentSessionsById` / `sessionSource`
            // 里取"此前见过的、非本会话的 id"，用 `rangeRead` 探 `[0, min(inheritedCount,4))`：
            // 读回非空且首条 seq 落在继承段内 ⇒ 该 id 的文件确实持有继承段 ⇒ 用它作来源。
            let probeParentId
            let probeOk = false
            const boundaryCandidates = []
            try {
              const knownIds = []
              for (const known of recentSessionsById.keys()) {
                if (typeof known === 'string' && known !== '' && known !== id) knownIds.push(known)
              }
              for (const sourceId of sessionSource.values()) {
                if (typeof sourceId === 'string' && sourceId !== '' && sourceId !== id && !knownIds.includes(sourceId)) knownIds.push(sourceId)
              }
              // 冷开（新 DSH_HOME / 重启后）：`recentSessionsById` 可能是空的，但父会话
              // 通常仍在 `sessions` 名单里（fork 前用户刚打开过它）。把这些 id 也当候选 ——
              // 仍然要**过文件探测**，所以误判成本只是多读几条，方向是安全的。
              try {
                if (typeof sessions?.list === 'function') {
                  for (const live of sessions.list()) {
                    const liveId = typeof live?.id === 'string' ? live.id : undefined
                    if (liveId !== undefined && liveId !== '' && liveId !== id && !knownIds.includes(liveId)) knownIds.push(liveId)
                  }
                }
              } catch { /* 名单不可用：只用已知 id */ }
              if (typeof rangeRead === 'function') {
                for (const candidate of knownIds) {
                  try {
                    const probe = rangeRead({ id: candidate }, 0, Math.min(inheritedCount, 4))
                    if (!Array.isArray(probe) || probe.length === 0) continue
                    const firstSeq = typeof probe[0]?.seq === 'number' ? probe[0].seq : -1
                    if (firstSeq < 0 || firstSeq >= inheritedCount) continue
                    if (!matchesInheritedBoundary(candidate)) continue
                    boundaryCandidates.push(candidate)
                  } catch {
                    // 该候选读不到：继续试下一个（都读不到 → fail-closed）。
                  }
                }
              }
            } catch (error) {
              diag( //#FSP:C7E3D
                `SFP-INHERITED-PROBE-FAIL id=${shortId(id)} cause=${String(error?.message ?? error).slice(0, 120)}`
                + ' at=lib/windowed-log.js:prepareInner',
              )
            }
            // 多个都通过边界（父与兄弟共享继承前缀）：**逐候选完整比较继承前缀**。
            // 不能再用 liveLen/采样代替前缀证明：采样只用于 boundary 候选筛选，
            // 这里必须逐 seq 比 sameEvent；骨架/不可比样本跳过但至少要有界内可比证据。
            let survivors = []
            // 单候选与多候选统一做完整前缀证明；matching 非空时 unknown 不再一票否决。
            if (boundaryCandidates.length > 0) {
              const examined = boundaryCandidates.map((candidate) => {
                if (!prefixResultCache.has(candidate)) prefixResultCache.set(candidate, fullPrefixOf(candidate))
                return { candidate, prefix: prefixResultCache.get(candidate) }
              })
              const unknown = examined.filter((item) => item.prefix.unknown === true)
              const matching = examined.filter((item) => item.prefix.ok === true)
              const mismatching = examined.filter((item) => item.prefix.mismatch === true)
              if (matching.length === 1) {
                survivors = [matching[0].candidate]
              } else if (matching.length > 1) {
                // 每个候选都与 seed 的完整继承前缀逐条一致；此时才允许确定性取一。
                stats.inheritedSourceAmbiguous = (stats.inheritedSourceAmbiguous ?? 0) + 1
                diag(`SFP-INHERITED-PARENT-AMBIGUOUS id=${shortId(id)} total=${examined.length}` //#FSP:C84B5
                  + ` matching=${matching.length} unknown=${unknown.length}`
                  + ` ids=${matching.map((item) => shortId(item.candidate)).join(',')}`
                  + ' at=lib/windowed-log.js:prepareInner（完整继承前缀逐条全同 → 确定性取一）')
                matching.sort((a, b) => {
                  const la = sessions?.get?.(a.candidate)?.log?.length ?? 0
                  const lb = sessions?.get?.(b.candidate)?.log?.length ?? 0
                  return lb - la
                })
                survivors = [matching[0].candidate]
              } else if (unknown.length > 0) {
                survivors = []
                diag(`SFP-INHERITED-PREFIX-UNCOMPARABLE id=${shortId(id)} total=${examined.length} unknown=${unknown.length}` //#FSP:C87B4
                  + ` detail=${JSON.stringify(examined.map((item) => ({ id: shortId(item.candidate), ...(item.prefix.reason ? { reason: item.prefix.reason } : {}), ...(item.prefix.diskLen !== undefined ? { diskLen: item.prefix.diskLen } : {}), ...(item.prefix.liveLen !== undefined ? { liveLen: item.prefix.liveLen } : {}), ...(item.prefix.comparable !== undefined ? { comparable: item.prefix.comparable } : {}) })))}`
                  + ' at=lib/windowed-log.js:prepareInner（无 matching 且存在不可比 → fail-closed）')
              } else {
                survivors = []
                diag(`SFP-INHERITED-PREFIX-MISMATCH id=${shortId(id)} total=${examined.length}` //#FSP:C8A89
                  + ` mismatching=${mismatching.length}`
                  + ' at=lib/windowed-log.js:prepareInner（候选继承前缀与 seed 不一致 → 排除）')
              }
            }
            if (survivors.length === 1) {
              probeParentId = survivors[0]
              probeOk = true
            } else if (survivors.length > 1) {
              // 理论上不会到达（上面的全可比分支排序后保留多个）；保守 fail-closed。
              stats.inheritedSourceAmbiguous = (stats.inheritedSourceAmbiguous ?? 0) + 1
            }
            if (probeOk && typeof probeParentId === 'string') {
              parentId = probeParentId
              by = 'parent-file'
              stats.inheritedSourceByParentFile = (stats.inheritedSourceByParentFile ?? 0) + 1
            }
          }
          if (parentId === undefined || (parentId === id && !selfComplete)) {
            // 3) fail-closed：不许把继承段当自有段（那会让子会话读自己的空文件）。
            stats.inheritedSourceUnknown = (stats.inheritedSourceUnknown ?? 0) + 1
            diag( //#FSP:C8F45
              `SFP-WRITE-INHERITED-SOURCE-UNKNOWN id=${shortId(id)} inherited=${inheritedCount}`
              + ' at=lib/windowed-log.js:prepareInner（继承段来源未知 → 拒绝建会话，绝不读子会话自己的文件）',
            )
            throw new Error( //#FSP:C905E
              `session-firstpaint: inherited-source-unknown id=${id} inherited=${inheritedCount}`
              + '（fork 的继承段没有可信来源：账本未登记且名单里找不到唯一父会话；拒绝把继承段当自有段）',
            )
          }
          sessionSource.set(id, parentId)
          if (selfComplete) selfCompleteSessions.add(id)
          for (let seq = 0; seq < inheritedCount; seq += 1) {
            if (!inheritedSources.has(seq)) inheritedSources.set(seq, parentId)
          }
          diag( //#FSP:C9293
            `PROVENANCE-INHERITED target=${shortId(id)} parent=${shortId(parentId)} by=${by}`
            + ` seqs=${inheritedCount} at=lib/windowed-log.js:prepareInner`,
          )
        }
      }
    }
    // ## G：seed **交给宿主之前**把惰性事件统一物化（`snapshotJsonValue` 调用前的唯一拦截点）
    //
    // 宿主 `Session.create(seed)` / `Session.fromRestore(seed)` 会逐条做
    // `snapshotJsonValue`（深拷贝 + 逐值校验）；惰性事件的 `data` 是 getter，
    // 一旦在那里被读到就是**不可控的批量读**（真机见过一次 2.6 s 的块解压尖峰），
    // 物化失败还会把建会话整条炸掉。所以在这里 —— 既在 `originalPrepare` **之前**、
    // 也在快路径 `fastSeeds` 登记**之前**（保证交给宿主的仍是同一个数组引用）——
    // 显式物化（计数进 `lazyEventsMaterializedForSerialize`）。
    //
    // 只在**确实含惰性事件**时替换数组（`!==` 判定），正常 seed 零开销、引用不变。
    if (options !== null && typeof options === 'object' && Array.isArray(options.seed)) {
      const seedForHost = materializeLazyForSerialize(options.seed)
      if (seedForHost !== options.seed) options = { ...options, seed: seedForHost }
    }
    // ---- fork/restore 快路径：判定 + 登记（见模块头「fork / restore 快路径」）----
    //
    // 必须放在 `rehydrateSeed` **之后**：骨架回盘会把 seed 换成真身事件，
    // 判定要看的是最终交给宿主的这批对象。
    // ## W9：`eventState` 路径（`detached` / `shared-frozen`）**不是**快路径
    //
    // 宿主 `Session.fromRestore`（index.ts:1249-1262）自己处理 eventState，本插件不接管；
    // 旧口径把它和"真被跳过"混在一起看，导致 `fastRestoreSkip` 虚高。这里单独计
    // `fastRestoreNotApplicable`（**不计入** skip），skip 只表示"本该走快路径却没能走"。
    if (fastRestore
      && options !== null
      && typeof options === 'object'
      && options.eventState !== undefined) {
      stats.fastRestoreNotApplicable = (stats.fastRestoreNotApplicable ?? 0) + 1
    }
    if (fastRestore
      && options !== null
      && typeof options === 'object'
      && options.eventState === undefined
      && Array.isArray(options.seed)
      && options.seed.length > 0) {
      // ## 惰性重试：每次 prepare 都先尝试一次捕获 Session 类
      //
      // 冷启动（store 空）时第一个会话必然 miss；但真实 DSH 启动会**自动恢复**
      // 会话，用户手动开大会话时 `sessions.list()` 通常已非空。
      // 在 plan 之前先尝试一次（`list()` 有 query-fast 的 TTL 缓存，开销可忽略），
      // 捕获到就能让**第一个**会话走上 `fromRestore`（省 ~6.3 s / 100k 事件）。
      if (sessionClass === undefined) {
        try {
          if (typeof sessions.list === 'function') {
            for (const live of sessions.list()) {
              if (captureSessionClass(live) !== undefined) break
            }
          }
        } catch {
          // 拿不到活会话：保持 undefined，等下一次 prepare 再试。
        }
      }
      const startedAt = Date.now()
      const plan = seedFastPlan(options.seed)
      if (plan.kind === 'skip') {
        stats.fastRestoreSkip += 1
        stats.fastRestoreMs += Date.now() - startedAt
        diag(`WINDOW-FAST-RESTORE-SKIP reason=${plan.reason} events=${options.seed.length}`) //#FSP:CA029
      } else if (!ensureCreatePatch()) {
        stats.fastRestoreSkip += 1
        stats.fastRestoreMs += Date.now() - startedAt
        diag(`WINDOW-FAST-RESTORE-SKIP reason=no-session-class events=${options.seed.length}`) //#FSP:CA115
      } else {
        let fastSeed = options.seed
        let clonedTail = 0
        if (plan.kind === 'tail') {
          const cloned = seedFastCloneTail(options.seed, plan.first)
          if (cloned === undefined) {
            stats.fastRestoreSkip += 1
            stats.fastRestoreMs += Date.now() - startedAt
            diag(`WINDOW-FAST-RESTORE-SKIP reason=tail-not-json events=${options.seed.length}`) //#FSP:CA2C3
            fastSeed = undefined
          } else {
            fastSeed = cloned
            clonedTail = cloned.length - plan.first
          }
        }
        if (fastSeed !== undefined) {
          if (fastSeed !== options.seed) options = { ...options, seed: fastSeed }
          fastSeeds.add(fastSeed)
          // ## A10：0.3.0 上快路径经 `fromData` 通道武装成功（与 0.2.2 的 create 通道同口径计一次）。
          if (sessionEntry?.mode === 'fromData') {
            // F3：这里只记「已准备」，armed 在 fromData 包装真正走 shared-frozen 时才 +1（避免口径失真）。
            stats.fromDataPrepared = (stats.fromDataPrepared ?? 0) + 1
            if (stats.fromDataPrepared === 1) {
              diag('WINDOW-FAST-RESTORE-PREPARED channel=fromData events=' + fastSeed.length + ' at=lib/windowed-log.js:prepareInner') //#FSP:A311
            } //#FSP:CA61A
          }
          stats.fastRestoreTail += clonedTail
          stats.fastRestoreMs += Date.now() - startedAt
          diag( //#FSP:CA736
            `WINDOW-FAST-RESTORE id=${typeof id === 'string' ? shortId(id) : '(mint)'} events=${fastSeed.length}`
            + ` frozenTail=${clonedTail} cost=${Date.now() - startedAt}ms`,
          )
        }
      }
    }
    peakMark('prepare-in')
    let session
    try {
      // ## 0.3.0 适配：落宿主时按 `__sfpShape` 换形状
      //
      // 上面整段（rehydrateSeed / fastSeeds / provenance）都跑在 0.2.2 语义（id + options.seed）上，
      // 只有真正落到原实现这一行需要换形状：以宿主给的 SessionData 为底（保留 snapshotEvents 等方法），
      // 只把本次可能改写过的 seed 同步进 events。
      if (options !== null && typeof options === 'object' && options.__sfpShape === 'sessionData') {
        const base = options.__sfpSessionData
        const next = alignSessionDataForFromData(base, options.seed)
        // P1：id 在 0.3.0 是 sessionId 字符串；writable 必须取自 SessionData（base/id 对象）。
        const srcWritable = (base !== null && typeof base === 'object' && typeof base.writable === 'boolean')
          ? base.writable
          : (typeof id === 'object' && id !== null && typeof id.writable === 'boolean' ? id.writable : undefined)
        try { Object.defineProperty(next, '__sfpWritable', { value: srcWritable === true, configurable: true, enumerable: false }) } catch { /* frozen data: cannot mark */ }
        // F3：把 prepare 产出的 SessionData 与 fastSeed 关联；fromData 包装据此走 shared-frozen。
        if (options.seed !== undefined && fastSeeds.has(options.seed)) {
          pluginFromDataSeed.add(next)
          fastSeedByData.set(next, options.seed)
        }
        if (Array.isArray(options.seed) && next.events !== options.seed) {
          Object.defineProperty(next, 'snapshotEvents', {
            value: function snapshotEvents(fromArg, toArg) {
              const live = Array.isArray(next.events) ? next.events : options.seed
              const currentTotal = Array.isArray(live) ? live.length : 0
              const from = fromArg === undefined ? 0 : Math.max(0, Math.min(fromArg, currentTotal))
              const to = toArg === undefined ? currentTotal : Math.max(from, Math.min(toArg, currentTotal))
              return live.slice(from, to)
            },
            writable: true,
            configurable: true,
            enumerable: false,
          })
        }
        const opts = { ...options }
        delete opts.__sfpSessionData
        delete opts.__sfpShape
        delete opts.seed
        session = originalPrepare.call(this, next, opts)
      } else {
        session = originalPrepare.call(this, id, options)
      }
    } catch (error) {
      diagReject(errorPhaseOf(error), id, error) //#FSP:CB1F8
      throw error //#FSP:CB236
    }
    // ## 读期校验：`model/selection` 的 provider/model 必须是非空串（**所有会话**都过）
    //
    // 位置：`prepare` 里**唯一**一个「已经拿到 session、还没进任何早退分支」的地方 ——
    // packed 容器 / 列存容器 / `!enabled` / 窗口化跳过（WINDOW-SKIP）/ 正常窗口化，
    // 五条出口全部从这里往下流，所以**不会**因为只读、未窗口化或小于 MIN_EVENTS 而漏检。
    //
    // seed 路径：上面的 `rehydrateSeed` 已经把骨架 seed 换成盘上真身，所以这里读到
    // 的就是**最终**数据；之后若 `session.log` 被换成列存容器，用返回的 seq 复检
    // （见各出口的 `assertModelSelectionAt`）。
    const modelSelectionSeqs = assertModelSelectionIntact(session, 'assertModelSelectionIntact')
    // ## W6：`enabled === false` 时**不许**有任何副作用（2026-12-12 用户定稿）
    //
    // 早先这三行在 `if (!enabled) return` **之前**无条件执行：
    //   - `markShellSeedSkeletons`：给 seed 行打骨架标记（改了事件对象）；
    //   - `persistedCounts.set`：写全局水位表（appends/write 路径会读它）。
    // 于是"窗口化关掉"并不等于"插件没动过"。现在统一闸在 `enabled` 上；
    // `fastSeeds` / `Session.create` 补丁同理（见 `fastRestore` 默认值与
    // `ensureCreatePatch` 的闸门）。
    if (enabled) {
      // 壳 seed：建好会话后立即把空 data 行打上骨架标记。
      markShellSeedSkeletons(session, options?.seed)
      // 记录「打开时已持久化条数」：append 语义裁剪（WRITEPATH-TRIM）的唯一依据。
      if (typeof id === 'string' && Array.isArray(options?.seed)) {
        persistedCounts.set(id, options.seed.length)
      }
    }
    peakMark('fromRestore-out')
    // 记住宿主 Session 类：之后任何 fork 都能直接装 create 补丁。
    if (sessionClass === undefined) captureSessionClass(session)

    // ==================== A-R4：导入会话读期体检（首次打壳/窗口化**之前**） ====================
    //
    // 宿主导入路径（`dsh-deepseek-chat-import/lib/index.js:1355-1375`）用
    // `persistence.create()` + `handle.append()` 直接写文件，**绕过 `Session.create`
    // 校验与我们全部的写盘守卫**。这种文件一旦「seq 不密集 / `surfaceOp` 不闭合 /
    // `developer/message` 缺配对 header」，第一次打开时宿主重放或 `boundaryOf`
    // 就会抛错 → 会话打不开。
    //
    // 所以在**任何通道（packed / 列存 / 窗口化）动手之前**做一次廉价体检：
    // 可疑 → **不打壳、不窗口化**，退回「全量真身」最安全路径 + 唯一码 + 计数，
    // 并给该会话登记 provenance 自指（它的全部 seq 都属于它自己的文件）。
    //
    // 体检自身抛错也必须**朝向安全侧**：计可疑、走降级，绝不让 prepare 炸掉。
    let importVerdict
    try {
      importVerdict = importHealthOf(session)
    } catch (error) {
      diag( //#FSP:CBE71
        `SFP-IMPORT-HEALTH-ERROR id=${typeof session?.id === 'string' ? shortId(session.id) : '(mint)'}`
        + ` err=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
        + ' at=lib/windowed-log.js:prepare（体检抛错按可疑处理 → 退回全量真身）',
      )
      importVerdict = { reason: 'health-check-error', seq: -1 }
    }
    if (importVerdict !== undefined) {
      noteWindowSkip('import-suspect')
      stats.importSuspectSessions += 1
      const byReason = stats.importSuspectByReason
      byReason[importVerdict.reason] = (byReason[importVerdict.reason] ?? 0) + 1
      noteImportSuspect(session, importVerdict)
      prepareFallbacks.push(`import:${importVerdict.reason}`)
      registerImportSelfProvenance(session)
      trimColdMemo(session)
      safeAssertModelSelectionAt(session, modelSelectionSeqs, 'import-suspect')
      return finishPrepare(session, 'none', `import-suspect-${importVerdict.reason}`)
    }

    // ## 列存（形态 B）与窗口化**互相独立**
    //
    // 两条都是「把旧事件槽位换掉」的通道，同一会话只能命中一条：
    // 先试列存（只对只读会话生效、收益更大），成功就直接返回，不再窗口化。
    // 注意这一步必须在 `if (!enabled) return session` **之前**：
    // `compactEnabled` 与 `enabled`（窗口化）是两个独立开关。
    // packed 骨架（列存容器）：只对只读会话生效，成功就直接返回。
    //
    // ## R3：packed 抛错**不许让会话打不开**
    //
    // `packedShell` 默认开，而 `PACKED-FAIL` / `PACKED-SURFACE-SHELL` /
    // `SHELL-BOUNDARY-UNKNOWN` 任一抛错都会直达 `prepare` 外。packed 是**纯优化**：
    // 捕获后本会话**不接管**、计数 + 打码，继续走后面的列存/窗口化/正常路径。
    // ## 2026-12-14 甲：0.3.0 SessionData 形态下**窗口化优先**
    //
    // 早先 packed/compact 通道先试且成功即 return（现 :12986 起的 packed 块），0.3.0 冷开被 packed 接管后
    // **tryWindow 一次都不会被调用** → 真机 `checked=0/windowed=0`。这里在 packed 之前
    // 先尝试窗口化；失败/无事可做 **fail-open** 继续原通道（不拒开、不改宿主）。
    // ## canary（2026-12-21，缺陷 1 修复版）：**窗口化预检**同样受灰度闸门约束
    //
    // ## 缺陷 1（P0）：预检曾经**漏了** `canaryPreview`
    //
    // 早先 `windowPrecheck030` 的条件里没有 canary，`tryWindow` 自身也不判 canary —— 于是
    // `__sfpShape === 'sessionData'` 且 `enabled: true` 时，被灰度拒掉的会话照样走
    // `tryWindow` 并 `return finishPrepare(session, 'window', 'window-030-precheck')`：
    // **灰度在 0.3.0 SessionData 路径上被完全绕过**。现在预检条件里显式 `&& canaryPreview`，
    // 并且 `tryWindow` 入口再加一道兜底（见 `lib/windowed-log.js:tryWindow` 的 canary 判定），
    // 两处都查同一个判定：任何未来的新调用点都绕不过灰度。
    //
    // ## 缺陷 2（P2）：预检**只做纯匹配**，不计数、不打日志
    //
    // 早先这里调 `canaryAllows({ id })`（临时对象）：拒绝去重按对象引用（WeakSet）→ 临时对象
    // 永远不命中真会话 → 预检 deny 一次、正式判定再 deny 一次（`canaryDenied=2`、两行码）。
    // 现在 `canaryPreview` 只走 {@link canaryMatcherAllows}（无副作用）；计数/日志只在
    // `tryWindow` 的正式判定（真实 session）与 packed/compact 入口里做，一次 prepare 至多一次。
    const canaryPreview = canaryMatcherAllows(canaryAllow, id)
    const windowPrecheck030 = enabled
      && canaryPreview
      && options !== null && typeof options === 'object'
      && options.__sfpShape === 'sessionData'
      && !windowingDisabled
      && !(rehydratedFromSeed && !(inheritedSources !== undefined && inheritedSources.size > 0))
    if (windowPrecheck030) {
      try {
        if (tryWindow(session, inheritedSources)) {
          trimColdMemo(session)
          safeAssertModelSelectionAt(session, modelSelectionSeqs, 'window-030')
          return finishPrepare(session, 'window', 'window-030-precheck')
        }
        noteWindowSkip('window-noop-030')
      } catch (error) {
        // 纯优化：失败只禁用本实例窗口化并退回原通道，绝不让会话打不开。
        stats.windowFailures += 1
        windowingDisabled = true
        diag(`WINDOW-ERROR(030-precheck) ${String(error)}`) //#FSP:A320
      } //#FSP:CD038
    }
    if (packedShellEnabled) {
      try {
        if (tryPackedShell(session, inheritedSources)) {
          noteWindowSkip('packed-takeover')
          trimColdMemo(session)
          // 日志已换成 packed 容器：按 seq 复检那几条 `model/selection`（只读几条）。
          assertModelSelectionAt(session, modelSelectionSeqs, 'assertModelSelectionAt')
          // ## `packed-shell` 的计数/原因码**必须真的出现在日志里**
          //
          // `packed-shell.js` 的 `packedShellStats()` 原来全树零调用，`packedNote()` 的返回值
          // 在每个调用点都被语句式丢弃 → `SFP-PACKED-TYPE-UNSHELLABLE` /
          // `SFP-PACKED-TOOLCALLID-MISSING` / `SFP-PACKED-SOURCE-*` 这些码**一条都不会打印**，
          // `skeletonUnfaithful` / `toolCallIdMissing` / `unknownReasonKinds` 等计数也只写不读。
          // 这里在 packed 接管成功后打一行**只含非零项**的快照（全零不打，避免噪音）。
          {
            const packedStats = packedStatsSegment()
            if (packedStats !== '') diag(`PACKED-STATS ${packedStats} at=lib/windowed-log.js:prepare`) //#FSP:CD4DF
            // `shell-sidecar` 的非零计数同理必须落地（`SHELL_STATS.toolCallIdMissing` 等）
            const shellStats = shellStatsSegment()
            if (shellStats !== '') diag(`SHELL-STATS ${shellStats} at=lib/windowed-log.js:prepare`) //#FSP:CD5EF
          }
          // 容器已装好：用落盘 checkpoint 播种投影 cell（失败静默回落全折）。
          tryHydrateProjectionsFromCache(session)
          return finishPrepare(session, 'packed', 'packed-takeover')
        }
        prepareFallbacks.push('packed:skip')
      } catch (error) {
        // `packedFailures` 语义 = **发生回滚/跳过的次数**
        stats.packedFailures += 1
        prepareFallbacks.push('packed:error')
        diag(modelSelectionLine(PACKED_FAILED_SKIPPED, typeof id === 'string' ? id : '(mint)', '(no-seq)', 'prepare')) //#FSP:CD814
        diag(`PACKED-FAIL-SKIPPED reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 180)}`) //#FSP:CD898
        // ## 防御性回滚：**要么全装，要么完全没装过**
        //
        // 断言已经全部前移到赋值之前（见 `tryPackedShell`），所以正常路径这里没有
        // 需要回滚的状态。但只要将来有人在 install 之后新增抛点，这段保证不会留下
        // 「被自己的断言判定为坏、却还挂在 session.log 上的容器」——那会让
        // `tryCompact`/`tryWindow` 全部因 `log` 不是数组而静默跳过，断言被架空。
        // 回滚本身失败**不许吞**：独立计数 + 唯一码 + WINDOW 汇总行。
        let rollbackFailed = false
        const record = compactRecordOfSession(session)
        if (record !== undefined) {
          try {
            decompact(record)
            const leftover = compactRecordOfSession(session)
            if (leftover !== undefined) unregisterCompactRecord(leftover)
            compactRecords.delete(session)
            compactSessionRecords.delete(record)
          } catch (rollbackError) {
            stats.packedRollbackFailures += 1
            rollbackFailed = true
            diag(modelSelectionLine(PACKED_ROLLBACK_FAILED, typeof id === 'string' ? id : '(mint)', '(no-seq)', 'prepare')) //#FSP:CDD7A
            diag(`PACKED-ROLLBACK-FAIL reason=${String(rollbackError?.message ?? rollbackError).replace(/\s+/gu, ' ').slice(0, 180)}`) //#FSP:CDE03
          }
        }
        // ## A-P0 ②：**取消通道互相兜底** —— packed 失败就是失败，不再落 compact/window
        diag( //#FSP:CDF1B
          `SFP-PACKED-FAILED-NO-FALLBACK id=${typeof id === 'string' ? shortId(id) : '(mint)'}`
          + ` reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/windowed-log.js:prepare（packed 失败不换通道：禁止回退）',
        )
        // ## P1-4：回滚失败 → `applied='broken'`（**不许谎报 none**）
        //
        // 回滚失败时 `session.log` 可能***仍是列存 Proxy***，而清理只写在成功分支：
        // 此时再报 `applied=none` 会让调用方以为「干净地未优化」→ 后续按真数组路径
        // 使用一个容器，读到的是有损/错位数据。所以显式标 broken + 强制摘除 + 打码。
        if (rollbackFailed === true) {
          stats.channelRollbackFailures = (stats.channelRollbackFailures ?? 0) + 1
          diag( //#FSP:CE286
            `SFP-CHANNEL-ROLLBACK-FAILED channel=packed`
            + ` id=${typeof id === 'string' ? shortId(id) : '(mint)'}`
            + ' at=lib/windowed-log.js:prepare（容器/记录可能仍挂在会话上）',
          )
          try {
            const stuck = compactRecordOfSession(session)
            if (stuck !== undefined) {
              unregisterCompactRecord(stuck)
              compactRecords.delete(session)
              compactSessionRecords.delete(stuck)
            }
          } catch { /* 摘除失败已由上面的码记录 */ }
          return finishPrepare(session, 'broken', 'packed-rollback-failed')
        }
        trimColdMemo(session)
        safeAssertModelSelectionAt(session, modelSelectionSeqs, 'packed-failed')
        return finishPrepare(session, 'none', 'packed-failed')
      }
    }
    if (compactEnabled) {
      try {
        if (tryCompact(session, inheritedSources)) {
          // ## 架构不变量 I1：surface 之内不许有骨架/壳化事件
    //
    // 遍历 `surfaceManager.nodes`，每个 seq 对应的事件必须是真身（非骨架、非 shellMinimal）。
    // 有违例 → 打 SHELL-NVARIANT-VIOLATION 并**尽量就地修复**（按 seq 单点 rangeRead）；
    // 修不回来再打 SHELL-NVARIANT-FALLBACK（该会话后续不再参与壳/窗口化路径）。
    const invariant = surfaceInvariantOf(session)
    if (invariant.nodes > 0) {
      diag(`SURFACE-COVER nodes=${invariant.nodes} covered=${invariant.covered} missing=${invariant.missing} src=window`) //#FSP:CE834
    }
    if (invariant.missing > 0) {
      diag(`SHELL-NVARIANT-VIOLATION count=${invariant.missing} firstSeq=${invariant.firstViolation} id=${shortId(session.id)}`) //#FSP:CE8E2
      let repaired = 0
      if (rangeRead !== undefined && typeof session?.id === 'string') {
        for (const seq of invariant.violations) {
          // `range-reader` 现在对「坏帧 / 条数不足 / seq 不连续」返回 **undefined**（不再返回短数组）。
          // 直接解构 `undefined` 会抛 TypeError —— 那会走异常路径，日志只剩兜底、分不清是真修不了还是被守卫挡掉。
          // 所以显式判断：非数组或首元素缺失 → 直接跳过（走 FALLBACK），不靠抛异常。
          let one
          try {
            one = rangeRead({ id: session.id }, seq, seq + 1)
          } catch {
            one = undefined
          }
          if (!Array.isArray(one) || one[0] === undefined || one[0] === null) continue
          const real = one[0]
          if (!isSkeletonEvent(real)) {
            session.log[seq] = real
            repaired += 1
          }
        }
      }
      const after = surfaceInvariantOf(session)
      if (after.missing === 0) diag(`SHELL-NVARIANT-REPAIRED fixed=${repaired} id=${shortId(session.id)}`) //#FSP:CED74
      else {
        diag(`SHELL-NVARIANT-FALLBACK stillMissing=${after.missing} firstSeq=${after.firstViolation} id=${shortId(session.id)}（按记录回滚后拒绝继续）`) //#FSP:CEDE2
        // 曾经只 diag 就继续 → 壳会被当真身写盘。
        //
        // ## `decompact` 的形参是 **record**，不是 session（这里以前是假回滚）
        //
        // `decompact(record)` 第一件事是 `record.switched === true` 早退、第二件是
        // `record.container === undefined` 早退。传 `session` 时两者都不成立 →
        // **什么都没做就返回**，日志却写着「decompact 后拒绝继续」。
        // 现在按记录回滚：拿不到记录（不该发生）就显式抛带原因码的错，
        // 绝不「假回滚 + 静默返回 undefined」。
        const staleRecord = compactRecordOfSession(session)
        if (staleRecord === undefined) {
          throw new Error( //#FSP:CF172
            modelSelectionLine(DECOMPACT_NO_RECORD, session?.id, after.firstViolation, 'prepare'),
          )
        }
        decompact(staleRecord)
        throw new Error( //#FSP:CF230
          modelSelectionLine(SURFACE_INVARIANT_UNREPAIRED, session?.id, after.firstViolation, 'prepare'),
        )
      }
    }
    trimColdMemo(session)
          // 日志已换成列存容器：按 seq 复检那几条 `model/selection`（只读几条）。
          assertModelSelectionAt(session, modelSelectionSeqs, 'assertModelSelectionAt')
          // 容器已装好：用落盘 checkpoint 播种投影 cell（失败静默回落全折）。
          tryHydrateProjectionsFromCache(session)
          noteWindowSkip('compact-takeover')
          return finishPrepare(session, 'compact', 'compact-takeover')
        }
        prepareFallbacks.push('compact:skip')
      } catch (error) {
        stats.rollbacks += 1
        prepareFallbacks.push('compact:error')
        diag(`COMPACT-ERROR ${String(error)}`) //#FSP:CF55D
        // ## A-P0 ②：**取消通道互相兜底** —— compact 失败就是失败，不再落 window/packed
        diag( //#FSP:CF60B
          `SFP-COMPACT-FAILED-NO-FALLBACK id=${typeof id === 'string' ? shortId(id) : '(mint)'}`
          + ` reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/windowed-log.js:prepare（列存失败不换通道：禁止回退）',
        )
        // ## P1-4（compact 通道）：失败后容器/记录仍挂在该会话上 → applied='broken' + 强制摘除
        let stuckCompact
        try { stuckCompact = compactRecordOfSession(session) } catch { stuckCompact = undefined }
        if (stuckCompact !== undefined) {
          stats.channelRollbackFailures += 1
          diag( //#FSP:CF897
            `SFP-CHANNEL-ROLLBACK-FAILED channel=compact`
            + ` id=${typeof id === 'string' ? shortId(id) : '(mint)'}`
            + ' at=lib/windowed-log.js:prepare（列存记录仍挂在会话上）',
          )
          try {
            unregisterCompactRecord(stuckCompact)
            compactRecords.delete(session)
            compactSessionRecords.delete(stuckCompact)
          } catch { /* 摘除失败已由上面的码记录 */ }
          return finishPrepare(session, 'broken', 'compact-rollback-failed')
        }
        trimColdMemo(session)
        safeAssertModelSelectionAt(session, modelSelectionSeqs, 'compact-failed')
        return finishPrepare(session, 'none', 'compact-failed')
      }
    }
    if (!enabled) {
      noteWindowSkip('window-disabled-config')
      // `WINDOW-OFF` 已在 `prepare` 入口打过（每进程一次）——那里在 packed/列存早退
      // 之前，纯 packed 负载才看得见；这里只做早退，不再重复打。
      trimColdMemo(session)
      return finishPrepare(session, 'none', 'window-disabled')
    }
    // ## 只有在**完全没有来源信息**时才跳过立即窗口化（缺陷 D 第二层）
    //
    // 早先无条件跳过「回盘建出的会话」，把整条 fork 链毁了（lead 推演 + 实测）：
    //
    //   1. B 的 seed（来自已窗口化的 A）含骨架 → 回盘成功 → 跳过窗口化
    //   2. **B 变成全量真身常驻**
    //   3. `B.snapshotEvents()` 返回真事件 → **B 的 provenance 彻底消失**
    //   4. C fork B → C 的 seed 全是真事件 → `inheritedSources` 为空
    //   5. C 窗口化 → `sourceIdOfSeq` 拿不到父 id → 继承段标成 C 自己
    //   6. C 落盘 → 按 C 读继承前缀 → 失败（smoke 的 `骨架来源数=1 [c]`）
    //
    // 有 `inheritedSources` 时重新骨架化是**正确且必需**的：继承段会被标回
    // 真正持有它的会话（A），B 也保住窗口化收益，链可以逐层递归。
    // 没有来源信息时重新骨架化必然标错，才需要跳过。
    const hasProvenance = inheritedSources !== undefined && inheritedSources.size > 0
    if (rehydratedFromSeed && !hasProvenance) {
      noteWindowSkip('no-provenance')
      stats.windowSkippedFresh += 1
      diag(`WINDOW-SKIP 无来源信息，不立即窗口化 id=${shortId(session?.id)}`) //#FSP:D01AC
      trimColdMemo(session)
      return finishPrepare(session, 'none', 'window-skip-no-provenance')
    }
    try {
      if (windowingDisabled) {
        noteWindowSkip('windowing-disabled-flag')
        diag(`WINDOW-SKIP disabled id=${shortId(session?.id)}`) //#FSP:D02DB
      } else if (!canaryAllows(session)) {
        // ## canary：窗口化的**正式判定**（按 `session.id`，而不是 `prepare` 的原始 `id`）
        //
        // 这一段是窗口化唯一的动手点（`tryWindow`），所有早退分支之上。预检（`canaryPreview`）
        // 只挡了 `prepare` 的 `id` 是字符串的情形；`id` 为 mint/占位时只能在这里按真身 id 判。
        // 被拒 → **不碰 `session.log`**：会话走原始完整读路径，数据逐条不变。
        // 原因码只在这里记（预检只做纯匹配、不记账）：一次 prepare 恰好一条 `canary-not-allowlisted`。
        noteWindowSkip('canary-not-allowlisted')
        diag(`WINDOW-SKIP canary id=${shortId(session?.id)}（canarySessionIds 未包含该会话）`) //#FSP:D05E2
        trimColdMemo(session)
        return finishPrepare(session, 'none', 'window-canary-not-allowlisted')
      } else {
        tryWindow(session, inheritedSources)
        peakMark('window-out')
      }
    } catch (error) {
      // ## R2：窗口化是**纯优化**，失败只能降级，不许让会话打不开
      //
      // 以前这里 `throw error`：任何内部断言（`boundaryOf`、`SKELETON-ASSISTANT-*`、
      // `PACKED-*`）都会变成「会话失败」。窗口化关掉结果也是正确的，所以：
      // 计数 + 打码 + **禁用本实例的窗口化**（后续会话不再尝试），然后继续把
      // 未窗口化的会话正常返回。**不是静默**：唯一码 + `stats.windowFailures` +
      // WINDOW 汇总行三个出口都在。
      stats.windowFailures += 1
      windowingDisabled = true
      diag(modelSelectionLine(WINDOW_FAILED_DISABLED, typeof id === 'string' ? id : '(mint)', '(no-seq)', 'prepare')) //#FSP:D09A8
      diag(`WINDOW-ERROR ${String(error)}`) //#FSP:D0A2B
      const frames = String(error?.stack ?? '').split('\n').slice(0, 6).join(' | ')
      diag( //#FSP:D0AB8
        `SHELLDECODE-ERROR phase=window id=${typeof id === 'string' ? id : '(mint)'}`
        + ` name=${error?.name ?? 'Error'} msg=${String(error?.message ?? error).slice(0, 300)} stack=${frames}`,
      )
    }
    trimColdMemo(session)
    // 窗口化/未窗口化都会走到这里：最后再按 seq 复检那几条 `model/selection`
    // （窗口化会把前缀换成壳，壳若把 `data` 清空也是在这里被拦成显式错误）。
    safeAssertModelSelectionAt(session, modelSelectionSeqs, 'all-channels-failed')
    // P1：本次 prepare 的通道去向（三通道全败 = `applied=none` 也必须留一行）
    const windowedNow = windowingDisabled !== true
      && (stateOf(session) !== undefined || stateOfById(session) !== undefined)
    return finishPrepare(
      session,
      windowedNow ? 'window' : 'none',
      windowingDisabled ? 'windowing-disabled' : (windowedNow ? 'windowed' : 'window-noop'),
    )
  }

  Object.defineProperty(proto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** P0-2：28 个黑洞计数的**累计值**（周期行打 delta、汇总行打 total）。 */
  const windowTotals = Object.create(null)

  /**
   * 汇总行刷新（timer 每 60 s 一次；stop() 退出前也强制 flush 一次）。
   *
   * 逻辑**原样**搬移，不改任何判定；抽成函数只为了「短命进程退出前补打一次」，
   * 否则最后 60 s 内的计数会整段丢失（真机 .107 就是这样看不见 packed 工作的）。
   * 它自带清零，重复调用不会重复打印同样的数字。
   */
  /**
   * P1：**「黑洞计数」的独立出口**（此前只写不读 → 真机日志里一个都看不见）。
   *
   * 合成一行 `WINDOW-COUNTERS …`，在 {@link flushWindowStats} 的**所有早退之前**调用：
   * 否则它们永远排在「其它计数都为零就 return」的后面，短命进程根本看不到。
   * 全零不打（避免每 10 s 一行噪音）；打完即清零（与其它汇总计数同口径）。
   *
   * 注：审计清单里的 `compactionSnapshotMs` 不在本文件（属 profile/index 侧所有权），
   * 这里补本文件的等价项 `compactionHoleMiss`，并额外带 `windowPatchMissing`。
   */
  function flushWindowCounters() {
    const names = [
      'windowNoop', 'windowSkippedFresh', 'writeDropped', 'writeRehydrated',
      'exitShellAllowed', 'exitShellRepaired', 'memoTrimmed', 'seedRehydrated',
      'shellMarked', 'snapshotPrefixFallbackReads', 'turnStepPatched', 'windowWriteExpand',
      'windowPatchMissing', 'compactionHoleMiss',
      // ② 解码预算触顶 / 转惰性条数（此前只进 WINDOW 汇总行，真机 grep 不到）
      'snapshotDecodeBudgetCapped', 'snapshotDecodeDeferred',
      'snapshotDataDelegateHits', 'snapshotDataDelegateMisses', 'snapshotDataDelegateArrays',
      'snapshotDataDelegateViews', 'snapshotDataDelegateErrors',
      'snapshotDataDelegateValidatedEvents', 'snapshotDataDelegateFullScans',
      'snapshotDataDelegateIncrementalScans',
      // ③ 压缩期批量读次数 / 块缓存命中条数
      'compactionBatchReads', 'compactionBatchHits',
      // ① 不可壳化类型跳过的弱证据条数
      'weakEvidenceSkippedUnshellable',
      // A-R8-1：持久改写标记导致的 hydrate 拒绝 + 标记写侧计数
      'hydrateRejectedByPersistedEpoch', 'projRewriteMarkerWrites',
      'projRewriteMarkerSkipped', 'projRewriteMarkerFailed',
      // 会话驻留限量（P0）：上限 + 降档/释放/pin/收缩计数
      'residentCap', 'sessionRecordsEvicted', 'evictedReleased', 'evictedRefsOnly',
      'evictPinned', 'keepEventsShrunk', 'shellObjectsDropped',
      // P0-1/D#2：尾部标量跳过 / 尾部不可用 / materialize 调用与条数（D#2 可观测性）
      'surfaceDataSkipped', 'surfaceDataUnavailable', 'materializeCalls', 'materializeSeqsTotal',
      'unpersistedTailDirectUses', 'unpersistedTailMissing', 'surfaceForcedRealMemoryUndefined', 'surfaceForcedRealMemoryShell',
      'surfaceShellRefused', 'surfaceShellsRestored', 'shellUnshellableRejected',
      'lazyBatchCacheTrimmed', 'lazyBatchBucketEvicted',
      // P1-4/P0-2：通道回滚失败 / 批次内容升格（出现在各自模块汇总行，这里也留一份）
      'channelRollbackFailures',
      // A#1：读侧「盘上也确认是合法空载荷」的条数（有界记忆写入；命中次数见 WINDOW 行）
      'legitEmptyConfirmed',
      // X-01：前缀出口物化（成功条数 / 区间读次数 / fail-closed 条数 / 显式放壳次数）
      'exitPrefixMaterialized', 'exitPrefixReads', 'exitPrefixUnmaterialized', 'exitShellExplicit',
      // X-02：swap 窗口内的出口回补 + 回滚次数
      'exitStagedRealFallbacks', 'exitStagedRealEvents', 'swapRollbacks',
      // W6：因"来源装不下 / 没有锚点"而跳过窗口化的次数
      'windowUnaddressable',
      'windowSkippedLargePrefix', 'packedSkippedLargePrefix',
      'inheritedSourceByParentFile', 'inheritedSourceAmbiguous', 'inheritedSourceUnknown',
      'compactSetLengthMutations', 'compactEagerRejected', 'compactInPlaceMutations', 'compactInPlaceSwitches', 'compactInPlaceUnresolved', 'compactInPlaceResolvedOriginal', 'compactMutateUnsupported',
    ]
    const parts = []
    for (const name of names) {
      // P0-2：累计（清零前）——汇总行读这份，周期行读 stats（delta）
      if (typeof stats[name] === 'number') windowTotals[name] = (windowTotals[name] ?? 0) + stats[name]
      const value = stats[name]
      if (typeof value === 'number' && value !== 0) parts.push(`${name}=${value}`)
    }
    if (parts.length === 0) return
    // ## 零值项用 `zeros=` 补齐（真机只看到 1 个字段时无法确认其余 12 项是否接线）
    //
    // 只打非零项（避免一行 14 个 `=0` 的噪音），但把「一共有多少项是零」显式带出来：
    // `zeros=12` = 14 项里有 12 项已接线且本周期为 0。字段名清单见上面的 `names`。
    diag(`WINDOW-COUNTERS ${parts.join(' ')} zeros=${names.length - parts.length} scope=delta`) //#FSP:D229E
    for (const name of names) {
      if (name === 'windowPatchMissing') { windowPatchMissingCount = 0; continue }
      // getter 型（不可赋值）：residentCap / sessionRecordsResident 只读
      if (name === 'residentCap' || name === 'sessionRecordsResident') continue
      if (typeof stats[name] === 'number') stats[name] = 0
    }
    for (const key of Object.keys(stats.snapshotDataDelegateReasons)) delete stats.snapshotDataDelegateReasons[key]
  }

  /**
   * A-R4：导入体检计数的**独立出口**（全零不打，避免正常会话日志多一行）。
   *
   * 只报「可疑 / provenance 登记失败」；体检通过的会话不产生任何输出 ——
   * 这样正常会话的诊断行与改动前**逐字节一致**（验收①）。
   *
   * @returns {void}
   */
  function flushImportHealth() {
    if (stats.importSuspectSessions === 0
      && stats.importProvenanceUnregistered === 0
      && stats.importProvenanceSelfRegistered === 0) return
    const byReason = stats.importSuspectByReason
    const reasons = Object.keys(byReason).length === 0
      ? 'none'
      : Object.keys(byReason).map((key) => `${key}=${byReason[key]}`).join(',')
    diag( //#FSP:D27AD
      `IMPORT-HEALTH suspect=${stats.importSuspectSessions} reasons=[${reasons}]`
      + ` provSelf=${stats.importProvenanceSelfRegistered} provUnregistered=${stats.importProvenanceUnregistered}`,
    )
    stats.importSuspectSessions = 0
    stats.importProvenanceSelfRegistered = 0
    stats.importProvenanceUnregistered = 0
    for (const key of Object.keys(byReason)) delete byReason[key]
  }

  function flushWindowStats() {
    // P1：黑洞计数在最前面（所有早退之前），保证短命进程也能看见
    flushWindowCounters()
    // A-R4：导入体检计数同理（早退之前；全零时不打印任何东西）
    flushImportHealth()
    if (stats.checked === 0 && stats.reloads === 0 && stats.holes === 0
      && stats.fastRestore === 0 && stats.fastRestoreSkip === 0
      && shellSuspectDeltaByType.size === 0
      && compactSessionRecords.size === 0) return
    const avgReload = stats.reloads === 0 ? 0 : Math.round(stats.reloadMs / stats.reloads)
    // fork/restore 快路径与窗口化是两条独立通道，窗口化关闭时也要单独报出来，
    // 否则线上看不出快路径到底命中没有。
    if (stats.fastRestore !== 0 || stats.fastRestoreSkip !== 0) {
      const avgFast = stats.fastRestore === 0 ? 0 : Math.round(stats.fastRestoreMs / stats.fastRestore)
      diag( //#FSP:D2CF1
        `WINDOW-FAST-RESTORE-STATS hit=${stats.fastRestore} skip=${stats.fastRestoreSkip}`
        + ` frozenTail=${stats.fastRestoreTail} avg=${avgFast}ms`,
      )
      stats.fastRestore = 0
      stats.fastRestoreSkip = 0
      stats.fastRestoreTail = 0
      stats.fastRestoreMs = 0
    }
    // ## 容器侧聚合行（`wired-tree-check` 已把行备好，容器侧零新增入参）
    //
    // 容器自己没有 diag 通道，只把逐码计数算成一行（`reads/oob/hole/released/
    // tailgone/readonly/badmark`），由持有 `session.log` 的这里打印。
    // `session.log` 可能已切回真数组（decompact 后）→ 属性不存在时**不打**，绝不抛。
    //
    // 放在 WINDOW 汇总行之前：容器会话可能整轮都没有窗口化统计，
    // 否则会被下面的 `return` 吞掉，聚合行永远不出现。
    for (const record of compactSessionRecords) {
      const line = record?.session?.log?.compactStatsLine
      if (typeof line === 'string' && line !== '') diag(line) //#FSP:D3102
    }
    if (stats.checked === 0 && stats.reloads === 0 && stats.holes === 0
      && stats.exitShellAllowed === 0 && stats.exitPrefixReads === 0
      && stats.exitPrefixUnmaterialized === 0 && stats.exitShellExplicit === 0
      && stats.exitStagedRealFallbacks === 0 && stats.swapRollbacks === 0
      && stats.windowUnaddressable === 0
      && stats.modelSelectionRecovered === 0
      && stats.modelSelectionUnrecoverable === 0
      && stats.windowFailures === 0
      && stats.packedFailures === 0
      && stats.packedRollbackFailures === 0
      && stats.logShapeUnexpected === 0
      && stats.projectionPrefixReads === 0
      && stats.projectionPrefixCacheHits === 0
      && stats.projectionPrefixReadSkipped === 0
      && stats.projectionPrefixReadFailed === 0
      && stats.projectionPrefixUntrusted === 0
      && stats.projectionPrefixEvents === 0
      && stats.projectionPrefixBytes === 0
      && stats.projectionPrefixMs === 0
      && stats.suffixLargeWarnings === 0
      && stats.tailShellLeaks === 0
      && stats.tailShellWeakMarked === 0
      && stats.copiedWeakShellRefused === 0
      && stats.packedAttempts === 0
      && stats.packedFetchBlocks === 0
      && stats.genuineUnknownPassed === 0
      && stats.contractBrokenEvents === 0
      && stats.snapshotPrefixShellsSkipped === 0
      && stats.snapshotCacheHits === 0
      && stats.snapshotIdFallbackMiss === 0
      && stats.snapshotNoContainer === 0
      && stats.requestGetterFallback === 0
      && stats.snapshotCacheInvalidations === 0
      && stats.projectionFoldSnapshots === 0
      && stats.containerGetCalls === 0
      && stats.boundaryRecomputes === 0
      && shellSuspectDeltaByType.size === 0) return
    diag( //#FSP:D37CF
      `WINDOW checked=${stats.checked} windowed=${stats.windowed}`
      + ` windowChecked=${stats.windowChecked} windowSkippedBy=${stats.windowSkippedBy}`
      + ` windowSkippedReasons=${JSON.stringify(stats.windowSkippedReasons)}`
      + ` droppedEvents=${stats.droppedEvents} rollback=${stats.rollbacks}`
      + ` modelSelectionRecovered=${stats.modelSelectionRecovered}`
      + ` modelSelectionUnrecoverable=${stats.modelSelectionUnrecoverable}`
      + ` legitEmptyText=${stats.legitEmptyText}`
      + ` shellWeakEvidence=${stats.shellWeakEvidence}`
      + ` shellEvidenceSuspectByType=${shellSuspectSegment() || 'none'}`
      + ` tailAllowed=${stats.tailAllowed}`
      + ` writeShellRepairedByRange=${stats.writeShellRepairedByRange}`
      + ` writePrefixStaleDetected=${stats.writePrefixStaleDetected}`
      + ` writeWeakEmptyRealByRange=${stats.writeWeakEmptyRealByRange}`
      + ` writeWeakEmptyShellRejected=${stats.writeWeakEmptyShellRejected}`
      + ` surfaceInvariantPackedShortcuts=${stats.surfaceInvariantPackedShortcuts}`
      + ` surfaceInvariantBodyReads=${stats.surfaceInvariantBodyReads}`
      + ` probeUncertain=${stats.probeUncertain}`
      + ` compactionHoleMiss=${stats.compactionHoleMiss}`
      + ` snapshotDecodeBudgetCapped=${stats.snapshotDecodeBudgetCapped}`
      + ` snapshotDecodeDeferred=${stats.snapshotDecodeDeferred}`
      + ` provenanceLookupMiss=${stats.provenanceLookupMiss}`
      + ` provenanceFpMismatch=${stats.provenanceFpMismatch}`
      + ` writeLegitEmptyPassed=${stats.writeLegitEmptyPassed} writeRefusedSeqs=${stats.writeRefusedSeqs}`
      + ` writeShellUnrepairable=${stats.writeShellUnrepairable}`
      + ` weakEvidenceRefetch=${stats.weakEvidenceRefetch}`
      // A#1：有界确认记忆（delta + 累计；`confirmedSeqsSize` 是**盖器**，不累计、不清零）
      + ` legitEmptyConfirmed=${stats.legitEmptyConfirmed} legitEmptyConfirmed-total=${windowTotals.legitEmptyConfirmed ?? 0}`
      + ` confirmedSeqsSize=${stats.confirmedSeqsSize ?? 0}`
      + ` windowFailures=${stats.windowFailures} packedFailures=${stats.packedFailures}`
      + ` packedRollbackFailures=${stats.packedRollbackFailures}`
      + ` logShapeUnexpected=${stats.logShapeUnexpected}`
      // D#3：packed-shell 的 boundary 三计数（此前只自增、无汇总行 → 黑洞）
      + ` boundaryGrowRejected=${packedShellStats()?.boundaryGrowRejected ?? 0}`
      + ` boundaryTailMisaligned=${packedShellStats()?.boundaryTailMisaligned ?? 0}`
      + ` boundaryDesyncs=${packedShellStats()?.boundaryDesyncs ?? 0}`
      + ` windowBoundaryDesyncs=${stats.boundaryDesyncs ?? 0}`
      + ` materializeCalls=${stats.materializeCalls} materializeSeqsTotal=${stats.materializeSeqsTotal}`
      + ` surfaceDataSkipped=${stats.surfaceDataSkipped} surfaceDataUnavailable=${stats.surfaceDataUnavailable}`
      + ` unpersistedTailDirectUses=${stats.unpersistedTailDirectUses ?? 0} unpersistedTailMissing=${stats.unpersistedTailMissing ?? 0}` 
      + ` surfaceForcedRealMemoryUndefined=${stats.surfaceForcedRealMemoryUndefined ?? 0} surfaceForcedRealMemoryShell=${stats.surfaceForcedRealMemoryShell ?? 0}`
      + ` surfaceShellRefused=${stats.surfaceShellRefused ?? 0} surfaceShellsRestored=${stats.surfaceShellsRestored ?? 0} shellUnshellableRejected=${stats.shellUnshellableRejected ?? 0}`
      + ` boundaryShrinkUnavailable=${stats.boundaryShrinkUnavailable ?? 0}`
      + ` packedStats=${packedStatsSegment() || 'none'}`
      + ` shellStats=${shellStatsSegment() || 'none'}`
      + ` copiedWeakShellRefused=${stats.copiedWeakShellRefused}`
      + ` copiedLegitEmptyShell=${stats.copiedLegitEmptyShell}`
      + ` copiedWeakShellRefusedByPath=${stats.copiedWeakShellRefusedByPath}`
      + ` snapshotUnknownShellAllowed=${stats.snapshotUnknownShellAllowed}`
      // X-01/X-02/W6：出口物化与回滚（全零不打在 WINDOW-COUNTERS 里，这里给累计口径）
      + ` exitShellAllowed=${stats.exitShellAllowed} exitPrefixReads=${stats.exitPrefixReads}`
      + ` exitPrefixMaterialized=${stats.exitPrefixMaterialized} exitPrefixUnmaterialized=${stats.exitPrefixUnmaterialized}`
      + ` exitShellExplicit=${stats.exitShellExplicit}`
      // 红线 1 / surface 前后分离：视图化与只读 surface 的计数（全零也会打，便于核对）
      + ` compactSnapshotViews=${stats.compactSnapshotViews} compactSnapshotArrays=${stats.compactSnapshotArrays}`
      + ` surfaceOnlyReads=${stats.surfaceOnlyReads}`
      + ` checkpointRetired=${stats.checkpointRetired} tailServed=${stats.tailServed} consumerNeedUnknown=${stats.consumerNeedUnknown}`
      + ` sparseSeqReads=${stats.sparseSeqReads} sparseSeqCached=${stats.sparseSeqCached} sparseUnresolved=${stats.sparseUnresolved}`
      + ` exitStagedRealFallbacks=${stats.exitStagedRealFallbacks} exitStagedRealEvents=${stats.exitStagedRealEvents}`
      + ` swapRollbacks=${stats.swapRollbacks} windowUnaddressable=${stats.windowUnaddressable}`
      + ` compactInPlaceAppends=${stats.compactInPlaceAppends}`
      + ` compactLazyBuilt=${stats.compactLazyBuilt} compactLazyMaterializations=${stats.compactLazyMaterializations}`
      + ` compactLazyMaterializeFails=${stats.compactLazyMaterializeFails} compactLazySkipped=${stats.compactLazySkipped}`
      + ` compactAppendIncremental=${stats.compactAppendIncremental} compactDemoteAppend=${stats.compactDemoteAppend}`
      + ` packedPrefixFetchSkipped=${stats.packedPrefixFetchSkipped}`
      + ` packedAttempts=${stats.packedAttempts} packedApplied=${stats.packedApplied}`
      + ` packedFetchBlocks=${stats.packedFetchBlocks} packedFetchHits=${stats.packedFetchHits}`
      + ` sparseReqs=${stats.sparseReqs} sparseBytes=${stats.sparseBytes}`
      + ` tailWritesThrough=${stats.tailWritesThrough} tailOverlayClear=${stats.tailOverlayClear} tailResizes=${stats.tailResizes} tailFullArrays=${stats.tailFullArrays} columnRebuildArrays=${stats.columnRebuildArrays}`
      + ` rollbackSparseReads=${stats.rollbackSparseReads} rollbackReadMiss=${stats.rollbackReadMiss} swapOriginalsPeak=${stats.swapOriginalsPeak} swapRollbackSeqsPeak=${stats.swapRollbackSeqsPeak} allowShellDelivered=${stats.allowShellDelivered} prepareNodeBodyReads=${stats.prepareNodeBodyReads}`
      + ` snapshotPrefixShells=${stats.snapshotPrefixShells} snapshotPrefixShellsSkipped=${stats.snapshotPrefixShellsSkipped}`
      + ` snapshotCacheHits=${stats.snapshotCacheHits} snapshotCacheMisses=${stats.snapshotCacheMisses}`
      + ` snapshotCacheExtends=${stats.snapshotCacheExtends}`
      + ` snapshotCacheInvalidations=${stats.snapshotCacheInvalidations}`
      + ` snapshotCacheKeptOnAppend=${stats.snapshotCacheKeptOnAppend}`
      + ` snapshotCacheClearedOnBoundary=${stats.snapshotCacheClearedOnBoundary}`
      + ` eagerStaleHits=${stats.eagerStaleHits} eagerStaleMisses=${stats.eagerStaleMisses}`
      + ` boundaryGrowSkipped=${stats.boundaryGrowSkipped}`
      + ` boundaryRecomputes=${stats.boundaryRecomputes} boundaryShrunk=${stats.boundaryShrunk}`
      + ` projectionFoldSnapshots=${stats.projectionFoldSnapshots} containerGetCalls=${stats.containerGetCalls}`
      + ` projectionHydrateHits=${stats.projectionHydrateHits} projectionHydrateSkips=${stats.projectionHydrateSkips}`
      + ` hydrateRejectedByPersistedEpoch=${stats.hydrateRejectedByPersistedEpoch}`
      + ` projRewriteMarkerWrites=${stats.projRewriteMarkerWrites}`
      + ` projRewriteMarkerSkipped=${stats.projRewriteMarkerSkipped}`
      + ` projRewriteMarkerFailed=${stats.projRewriteMarkerFailed}`
      + ` snapshotIdFallbackMiss=${stats.snapshotIdFallbackMiss} snapshotNoContainer=${stats.snapshotNoContainer}`
      + ` dataDelegateHits=${stats.snapshotDataDelegateHits} dataDelegateMisses=${stats.snapshotDataDelegateMisses}`
      + ` dataDelegateArrays=${stats.snapshotDataDelegateArrays} dataDelegateViews=${stats.snapshotDataDelegateViews} dataDelegateErrors=${stats.snapshotDataDelegateErrors}`
      + ` dataDelegateValidated=${stats.snapshotDataDelegateValidatedEvents}`
      + ` dataDelegateFull=${stats.snapshotDataDelegateFullScans} dataDelegateIncr=${stats.snapshotDataDelegateIncrementalScans}`
      + ` dataDelegateSkip=${JSON.stringify(stats.snapshotDataDelegateReasons)}`
      + ` requestGetterFallback=${stats.requestGetterFallback}`
      + ` packedFetchEvents=${stats.packedFetchEvents} packedFetchEvictions=${stats.packedFetchEvictions}`
      + ` packedFetchBlockBytes=${stats.packedFetchBlockBytes}`
      + ` snapshotMergedRuns=${stats.snapshotMergedRuns} snapshotMergedEvents=${stats.snapshotMergedEvents}`
      + ` snapshotMergedDecodedEvents=${stats.snapshotMergedDecodedEvents} columnsRebuilds=${stats.columnsRebuilds}`
      + ` lazyEventsBuilt=${stats.lazyEventsBuilt} lazyEventMaterializations=${stats.lazyEventMaterializations}`
      + ` lazyEventsMaterializedForWrite=${stats.lazyEventsMaterializedForWrite}`
      + ` lazyBatchRuns=${stats.lazyBatchRuns} lazyBatchDecodedEvents=${stats.lazyBatchDecodedEvents}`
      + ` lazyBatchReadFails=${stats.lazyBatchReadFails}`
      + ` lazyBatchRebatches=${stats.lazyBatchRebatches}`
      + ` lazyBatchRetiredSingleReads=${stats.lazyBatchRetiredSingleReads}`
      + ` sessionRecordsResident=${stats.sessionRecordsResident} residentCap=${stats.residentCap}`
      + ` lazyBatchEvictedForeign=${stats.lazyBatchEvictedForeign} lazyRetireAll=${stats.lazyRetireAll}`
      + ` lazyBatchCacheBytes=${stats.lazyBatchCacheBytes ?? 0} lazyBatchCacheTrimmed=${stats.lazyBatchCacheTrimmed ?? 0} lazyBatchBucketEvicted=${stats.lazyBatchBucketEvicted ?? 0}`
      // P0-2：同一份统计的**累计口径**（周期行已清零，这里读快照，避免恒 0 误导）
      + ` surfaceForcedRealMemoryShell-total=${windowTotals.surfaceForcedRealMemoryShell ?? 0} surfaceForcedRealMemoryUndefined-total=${windowTotals.surfaceForcedRealMemoryUndefined ?? 0}`
      + ` unpersistedTailDirectUses-total=${windowTotals.unpersistedTailDirectUses ?? 0} unpersistedTailMissing-total=${windowTotals.unpersistedTailMissing ?? 0}`
      + ` surfaceShellRefused-total=${windowTotals.surfaceShellRefused ?? 0} surfaceShellsRestored-total=${windowTotals.surfaceShellsRestored ?? 0}`
      + ` lazyBatchCacheTrimmed-total=${windowTotals.lazyBatchCacheTrimmed ?? 0} lazyBatchBucketEvicted-total=${windowTotals.lazyBatchBucketEvicted ?? 0}`
      + ` lazyMaterializeThrows=${stats.lazyMaterializeThrows}`
      + ` lazyEventsMaterializedForSerialize=${stats.lazyEventsMaterializedForSerialize}`
      + ` projectionHydrateMaterializeFails=${stats.projectionHydrateMaterializeFails}`
      + ` lazyEventFallbacks=${stats.lazyEventFallbacks} lazyEventFallbacksUserVisible=${stats.lazyEventFallbacksUserVisible}`
      + ` columnsStaleMarks=${stats.columnsStaleMarks} columnsRebuildFailed=${stats.columnsRebuildFailed}`
      + ` shellEmptyDataRejected=${stats.shellEmptyDataRejected}`
      + ` genuineUnknownPassed=${stats.genuineUnknownPassed}`
      + ` contractBrokenEvents=${stats.contractBrokenEvents}`
      + ` suffixLargeWarnings=${stats.suffixLargeWarnings} tailShellLeaks=${stats.tailShellLeaks}`
      + ` tailShellWeakMarked=${stats.tailShellWeakMarked}`
      + ` projectionPrefixReads=${stats.projectionPrefixReads}`
      + ` projectionPrefixEvents=${stats.projectionPrefixEvents}`
      + ` projectionPrefixKB=${(stats.projectionPrefixBytes / 1024).toFixed(0)}`
      + ` projectionPrefixMs=${stats.projectionPrefixMs}`
      + ` projectionPrefixCacheHits=${stats.projectionPrefixCacheHits}`
      + ` projectionPrefixReadSkipped=${stats.projectionPrefixReadSkipped}`
      + ` projectionPrefixReadFailed=${stats.projectionPrefixReadFailed}`
      + ` projectionPrefixUntrusted=${stats.projectionPrefixUntrusted}`
      + ` projectionPrefixOverrideEvicted=${stats.projectionPrefixOverrideEvicted}`
      + ` skeleton=${stats.skeletonEvents}ev/${(stats.skeletonBytes / 1048576).toFixed(1)}MB`
      + ` reloads=${stats.reloads}/${avgReload}ms fail=${stats.reloadFail}`
      + ` holeReads=${stats.holes} wideHoleReads=${stats.wideHoles}`
      + ` rangeEvicted=${stats.rangeEvicted} wideReleased=${stats.wideReleased}`
      + ` noProvenance=${stats.skeletonNoProvenance}`
            + ` window=${windowSize} enabled=${enabled}`
            + ` appendGuardInstalled(cumulative)=${stats.appendGuardInstalled ?? 0}`
            + ` appendGuardUnavailable(window)=${stats.appendGuardUnavailable ?? 0}`
            + ` appendGuardHandlesGuarded(window)=${stats.appendGuardHandlesGuarded ?? 0}`
            + ` appendGuardHandleFailures(window)=${stats.appendGuardHandleFailures ?? 0}`
            + ` writeSkeletonAppendRejected=${stats.writeSkeletonAppendRejected ?? 0}`,
    )
    stats.checked = 0
    // appendGuardInstalled 是**安装状态量**（不是窗口事件量），跨窗口不清零；只清失败/拒绝计数。
    stats.appendGuardUnavailable = 0
    stats.appendGuardHandlesGuarded = 0
    stats.appendGuardHandleFailures = 0
    stats.writeSkeletonAppendRejected = 0
    stats.windowed = 0
    stats.droppedEvents = 0
    stats.modelSelectionRecovered = 0
    stats.modelSelectionUnrecoverable = 0
    stats.legitEmptyText = 0
    stats.copiedWeakShellRefused = 0
    stats.copiedLegitEmptyShell = 0
    stats.copiedWeakShellRefusedByPath = 0
    stats.snapshotUnknownShellAllowed = 0
    stats.compactInPlaceAppends = 0
    stats.compactLazyBuilt = 0
    stats.compactLazyMaterializations = 0
    stats.compactLazyMaterializeFails = 0
    stats.compactLazySkipped = 0
    stats.compactAppendIncremental = 0
    stats.compactDemoteAppend = 0
    stats.packedPrefixFetchSkipped = 0
    stats.packedAttempts = 0
    stats.windowSkippedLargePrefix = 0
    stats.packedSkippedLargePrefix = 0
    stats.packedFetchBlocks = 0
    stats.packedFetchHits = 0
    stats.packedFetchEvents = 0
    stats.packedFetchEvictions = 0
    stats.packedFetchBlockBytes = 0
    // ## 2026-12-14 真机暴露：同一 if 块里递增的 sparse* 漏清零 → 与 packedFetch* 同框矛盾。
    // 与 `packedFetchBlocks` 同口径（周期 delta，不保留自启动累计）。
    stats.sparseReqs = 0
    stats.sparseBytes = 0
    stats.prepareNodeBodyReads = 0
    // 尾窗覆盖视图 / 列重建 / 回滚 / allowShell 的新增计数（同为 delta）。
    stats.tailWritesThrough = 0
    stats.tailOverlayClear = 0
    stats.tailResizes = 0
    stats.tailFullArrays = 0
    stats.columnRebuildArrays = 0
    stats.rollbackReadMiss = 0
    stats.rollbackSparseReads = 0
    stats.swapOriginalsPeak = 0
    stats.swapRollbackSeqsPeak = 0
    stats.allowShellDelivered = 0
    stats.snapshotMergedRuns = 0
    stats.snapshotMergedEvents = 0
    stats.snapshotMergedDecodedEvents = 0
    stats.lazyEventsBuilt = 0
    stats.lazyEventMaterializations = 0
    stats.lazyBatchRuns = 0
    stats.lazyBatchReadFails = 0
    stats.lazyBatchRebatches = 0
    stats.lazyBatchRetiredSingleReads = 0
    stats.lazyBatchEvictedForeign = 0
    stats.lazyRetireAll = 0
    stats.lazyMaterializeThrows = 0
    stats.lazyEventsMaterializedForSerialize = 0
    stats.projectionHydrateMaterializeFails = 0
    stats.lazyBatchDecodedEvents = 0
    stats.lazyEventsMaterializedForWrite = 0
    stats.lazyEventFallbacks = 0
    stats.lazyEventFallbacksUserVisible = 0
    stats.columnsRebuilds = 0
    stats.columnsStaleMarks = 0
    stats.columnsRebuildFailed = 0
    stats.shellEmptyDataRejected = 0
    stats.snapshotPrefixShells = 0
    stats.snapshotCacheHits = 0
    stats.snapshotCacheExtends = 0
    stats.snapshotCacheInvalidations = 0
    stats.snapshotCacheKeptOnAppend = 0
    stats.snapshotCacheClearedOnBoundary = 0
    stats.hydrateRejectedByPersistedEpoch = 0
    stats.projRewriteMarkerWrites = 0
    stats.projRewriteMarkerSkipped = 0
    stats.projRewriteMarkerFailed = 0
    stats.eagerStaleHits = 0
    stats.eagerStaleMisses = 0
    stats.boundaryGrowSkipped = 0
    stats.projectionFoldSnapshots = 0
    stats.containerGetCalls = 0
    stats.boundaryRecomputes = 0
    stats.boundaryShrunk = 0
    stats.snapshotCacheMisses = 0
    stats.snapshotIdFallbackMiss = 0
    stats.snapshotNoContainer = 0
    stats.requestGetterFallback = 0
    stats.snapshotPrefixShellsSkipped = 0
    stats.genuineUnknownPassed = 0
    stats.contractBrokenEvents = 0
    stats.packedApplied = 0
    stats.suffixLargeWarnings = 0
    stats.tailShellLeaks = 0
    stats.tailShellWeakMarked = 0
    stats.projectionPrefixReads = 0
    stats.projectionPrefixEvents = 0
    stats.projectionPrefixBytes = 0
    stats.projectionPrefixMs = 0
    stats.projectionPrefixCacheHits = 0
    stats.projectionPrefixReadSkipped = 0
    stats.projectionPrefixReadFailed = 0
    stats.projectionPrefixUntrusted = 0
    stats.projectionPrefixOverrideEvicted = 0
    projectionPrefixStatsReported = false
    stats.shellWeakEvidence = 0
    shellSuspectDeltaByType.clear()
    stats.tailAllowed = 0
    stats.writeShellRepairedByRange = 0
    stats.writePrefixStaleDetected = 0
    stats.writeWeakEmptyRealByRange = 0
    stats.writeWeakEmptyShellRejected = 0
    stats.surfaceInvariantPackedShortcuts = 0
    stats.surfaceInvariantBodyReads = 0
    stats.probeUncertain = 0
    stats.compactionHoleMiss = 0
    stats.weakEvidenceSkippedUnshellable = 0
    stats.compactionBatchReads = 0
    stats.compactionBatchHits = 0
    // 会话驻留限量计数随汇总周期清零（residentCap / resident 是 getter，不动）
    stats.sessionRecordsEvicted = 0
    stats.sessionRecordsPinned = 0
    stats.evictedReleased = 0
    stats.evictedRefsOnly = 0
    stats.evictPinned = 0
    stats.keepEventsShrunk = 0
    stats.shellObjectsDropped = 0
    stats.evictedBytesEstimate = 0
    stats.snapshotDecodeBudgetCapped = 0
    stats.snapshotDecodeDeferred = 0
    // 模块级计数（getter 暴露，不能直接给 stats 赋值）
    provenanceLookupMissCount = 0
    provenanceFpMismatchCount = 0
    stats.writeShellUnrepairable = 0
    stats.writeLegitEmptyPassed = 0
    stats.writeRefusedSeqs = 0
    stats.weakEvidenceRefetch = 0
    // A#1：delta 计数（盖器 `confirmedSeqsSize` **不许**在这里清零）
    stats.legitEmptyConfirmed = 0
    stats.windowFailures = 0
    stats.packedFailures = 0
    stats.packedRollbackFailures = 0
    stats.logShapeUnexpected = 0
    stats.rollbacks = 0
    stats.reloads = 0
    stats.reloadMs = 0
    stats.reloadFail = 0
    stats.holes = 0
    stats.wideHoles = 0
    stats.rangeEvicted = 0
    stats.wideReleased = 0
    stats.skeletonEvents = 0
    stats.skeletonBytes = 0
    stats.skeletonNoProvenance = 0
  }
  // ## 周期从 60s 改成 10s（2026-12-09 真机教训）
  //
  // 真机 A 组会话只活 16~20 秒，且 probe 结束时进程被强杀（`stop()` 不执行），
  // 于是 60s 定时器一次都不触发 → `WINDOW checked=` 汇总行**从头到尾没有输出**，
  // 新增的 `snapshotPrefixShells*` / `snapshotCacheHits` / `packedFetchBlocks`
  // 等计数全部变成"只增不报"，导致多轮真机验证看不到真正的工作量（v22/v23/v24 皆如此）。
  // 10s 保证短命进程至少能吐一次；flush 自带清零，重复触发不会重复打。
  const timer = setInterval(flushWindowStats, 10_000)
  if (typeof timer.unref === 'function') timer.unref()

  /**
   * 撤销：尽力还原已窗口化会话，然后**真撤** Session 原型补丁。
   *
   * ## 为什么必须真撤（线上事故）
   *
   * 早先这里只撤 `prepare` 包装，故意留着 `Session.prototype` 的
   * `eventAt` / `snapshotEvents` 补丁，理由是「怕撤掉后活跃窗口化会话读空洞」。
   *
   * 后果是**旧补丁连同它捕获的旧 `rangeRead` 闭包一起活着**，热重载后新装的
   * `range-reader`（带索引失效检测）根本接管不到已窗口化的会话。线上实测：
   *
   *     RANGE id=6e78a916 [104434,105148) events=0 cost=0ms frames=43055
   *
   * `frames=43055` 是旧索引，文件实际已 43,396 帧。于是每次读都从错位的帧
   * 边界出发返回空数组，而新代码才有的 `RANGE-EMPTY` 告警从未出现——
   * 因为跑的是旧实例。这条会一直持续到进程重启。
   *
   * ## 现在怎么做
   *
   * 1. 用 `st.ranges` 把已窗口化会话的 `log` 空洞尽量填回。
   * 2. 无论填没填满，都撤掉原型补丁——填不满的会话读窗口外会得到 `undefined`，
   *    这是**显式缺失**而不是静默错位；新装的 `range-reader` / `surface-body`
   *    会接管后续读取。
   * 3. 清掉每个会话的窗口状态，让它们回到原生实现。
   */
  // ## 宿主 `session-data` 视图补丁（用户裁定「甲」：合理算插件形式）
  //
  // 只在**安装期**装一次；拿不到类 / 原型上没有 getter → fail-open（`SFP-DATA-VIEW-UNAVAILABLE`）。
  // 卸载时随 `stop` 一起还原（`stopDataView()`）。
  let stopDataView
  try {
    const patched = installSessionDataView(diag)
    if (patched !== null && typeof patched === 'object' && patched.installed === true
      && typeof patched.stop === 'function') {
      stopDataView = patched.stop
    }
  } catch (error) {
    stats.dataViewFallbacks += 1
    diag(`SFP-DATA-VIEW-UNAVAILABLE reason=install-threw cause=${String(error?.message ?? error).slice(0, 120)} at=lib/windowed-log.js:installWindowedLog（fail-open：不装）`) //#FSP:D8A9E
  }

  /** 幂等：重复 stop（热重载/宿主双重 dispose）不再重复卸载，也不再假装「还原失败」。 */
  let stopAppendGuard = null
  let stoppedOnce = false
  const stop = () => {
    // 顺序：先拆 append guard（外层），再拆 F1 fork 捕获（内层），否则内层看到的是外层 wrapper → 不还原。
    try { if (typeof stopAppendGuard === 'function') stopAppendGuard() } catch { /* stop restore best-effort */ }
    stopAppendGuard = null
    try { stopForkSourceCapture() } catch { /* stop restore best-effort */ }
    try {
      const pendingBefore = dataShellData.size
      const restoredShells = restoreAllDataShells()
      const failedShells = Math.max(0, pendingBefore - restoredShells)
      if (pendingBefore > 0) diag(`SFP-DATA-SHELL-STOP-RESTORE restored=${restoredShells} failed=${failedShells} pending=${pendingBefore}`) //#FSP:D8E62
    } catch { /* stop restore best-effort */ }
    try { uninstallTokenMeterShellGuards(tokenGuardOwner) } catch { /* stop restore best-effort */ }
    if (stoppedOnce) {
      diag('WINDOW stopped again (noop，本次启动已卸载过)') //#FSP:D8F8F
      return
    }
    stoppedOnce = true
    // 先还原宿主 session-data 的视图补丁（把 `eventsSnapshot` getter 恢复成宿主的原实现）。
    if (typeof stopDataView === 'function') {
      try {
        stopDataView()
      } catch (error) {
        diag(`SFP-DATA-VIEW-UNRESTORE cause=${String(error?.message ?? error).slice(0, 120)} at=lib/windowed-log.js:stop`) //#FSP:D90EA
      }
      stopDataView = undefined
    }
    // ## 退出前**强制 flush** 一次（短命进程别丢最后一段计数）
    //
    // 以前只 `clearInterval`：真机上（.107）packed 工作负载的计数在进程结束前
    // 60 s 窗口里一次都没打出来，等于观测通道不存在。`flushWindowStats()` 自带清零，
    // 所以重复调用不会重复打印同样的数字。
    try {
      flushWindowStats()
    } catch (error) {
      // drain 失败**不许挡住卸载**（stop 的契约是尽力还原），但要留痕。
      diag(`WINDOW-FLUSH-FAIL at=lib/windowed-log.js:stop reason=${String(error?.message ?? error).slice(0, 160)}`) //#FSP:D93A6
    }
    clearInterval(timer)
    // 卸载时把仍在扩窗态的会话收回（否则全量事件跟着活会话跑到热重载之后）。
    try {
      for (const [id, entry] of [...writeExpanded]) {
        try {
          reclaimExpanded(entry.session ?? { id })
        } catch {
          writeExpanded.delete(id)
        }
      }
    } catch {
      writeExpanded.clear()
    }
    // 撤标题快取（热重载时必须还原宿主原型，否则新实例的包装会套在旧包装外面）。
    try {
      titleFast?.restore?.()
    } catch {
      /* 还原失败不阻止卸载 */
    }
    // ## 先把已接上列存容器的会话还原成真数组（形态 B 的回滚点）
    //
    // 不还原的话，活会话会带着**旧闭包**（旧 `rangeRead`、旧列存）跑到下次重启
    // —— 与文件头记录的热重载事故同性质。`decompact` 是幂等的：
    // 已切换的会话直接返回。
    let compactRestored = 0
    for (const record of compactSessionRecords) {
      try {
        // E#1：会话卸载统一清惰性批次（`session/disposed` 在热重载时会丢，这里兜住）
        retireLazyBatches(record.sessionId)
        if (record.switched !== true) decompact(record)
        record.release?.()
        // ## P1：`compact-view` 的 `BY_ID` 是**按会话 id**的常驻表，`decompact` 不删它。
        // 这里显式回收（只调用 compact-view 的公开导出，不改别人文件）：
        // 否则热重载后 `BY_ID` 一直钉着旧会话记录 → 内存 + 写盘判据读到陈旧记录。
        releaseCompactForId(record.sessionId)
        compactRestored += 1
      } catch (error) {
        diag(`COMPACT-STOP-FAIL id=${shortId(record.sessionId)} ${String(error)}`) //#FSP:D9AC5
      }
    }
    compactSessionRecords.clear()
    if (proto.prepare === prepare) {
      Object.defineProperty(proto, 'prepare', {
        value: originalPrepare,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    // 撤 Session 原型补丁（恢复原始实现）
    //
    // `protoState` 三态，避免以前那种「没打过补丁」也被报成 `protoRestored=false`
    // 而看不出真假：
    //   none       = 本次实例从未装过原型补丁（例如启动期没有 ≥MIN_EVENTS 的会话被窗口化）
    //   restored   = 装过且**逐项校验**已还原
    //   unrestored = 装过但撤不掉/被别人覆盖（真 bug，另打 WINDOW-STOP-UNRESTORED）
    let restoredProto = false
    let protoState = 'none'
    if (patchedProtoList.length > 0) {
      // 逐原型还原：每个原型用**它自己的** originals（共用一份会还原错对象）。
      try {
        let allRestored = true
        for (const patchedProto of patchedProtoList) {
          const originals = patchedProtoOriginals.get(patchedProto)
          const ours = patchedProtoFns.get(patchedProto)
          if (originals === undefined || ours === undefined) { allRestored = false; continue }
          // ## P0-3：**只撤自己的补丁**（逐项 `===` 身份比对）
          //
          // 旧实例迟到的 `stop`（`index.js` 已注明旧 cleanup 可能晚于新 apply）若无条件
          // 回写 `originals`，会把**新实例**的 `eventAt/snapshotEvents` 覆盖回旧原函数，
          // 并删掉新实例的 `PATCHED` 标记 → 新实例此后再 `stop` 认不出自己的补丁 →
          // 窗口化/读面保护**静默失效**。所以：当前值不是我们的实现就**跳过并计数**。
          if (patchedProto.eventAt === ours.eventAt) {
            Object.defineProperty(patchedProto, 'eventAt', {
              value: originals.eventAt,
              writable: true,
              configurable: true,
              enumerable: false,
            })
          } else if (patchedProto.eventAt !== originals.eventAt) {
            stats.windowStopSkippedForeign += 1
          }
          if (patchedProto.snapshotEvents === ours.snapshotEvents) {
            Object.defineProperty(patchedProto, 'snapshotEvents', {
              value: originals.snapshotEvents,
              writable: true,
              configurable: true,
              enumerable: false,
            })
          } else if (patchedProto.snapshotEvents !== originals.snapshotEvents) {
            stats.windowStopSkippedForeign += 1
          }
          // O-030-4：readEvents 包装同样只撤自己（没装过就两边都是 undefined，自然跳过）。
          if (originals.readEvents !== undefined) {
            if (patchedProto.readEvents === ours.readEvents) {
              Object.defineProperty(patchedProto, 'readEvents', {
                value: originals.readEvents,
                writable: true,
                configurable: true,
                enumerable: false,
              })
            } else if (patchedProto.readEvents !== originals.readEvents) {
              stats.windowStopSkippedForeign += 1
            }
          }
          // 标记只在「仍是**我们那份记录对象**」时删（新实例的记录对象不许删）
          if (patchedProto[PATCHED] === ours.record) {
            delete patchedProto[PATCHED]
          } else if (patchedProto[PATCHED] !== undefined) {
            stats.windowStopSkippedForeign += 1
          }
          // 请求 getter 也一起还原：**只在当前值是我们的补丁（或已是原函数）时**回写。
          if (originals.requestHeaderDesc !== undefined) {
            const currentHeader = patchedProto.requestHeader
            if (currentHeader === ours.requestHeader || currentHeader === originals.requestHeader) {
              Object.defineProperty(patchedProto, 'requestHeader', originals.requestHeaderDesc)
              if (patchedProto.requestHeader !== originals.requestHeader) allRestored = false
            } else {
              stats.windowStopSkippedForeign += 1
            }
          }
          if (originals.requestContextDesc !== undefined) {
            const currentContext = patchedProto.requestContext
            if (currentContext === ours.requestContext || currentContext === originals.requestContext) {
              Object.defineProperty(patchedProto, 'requestContext', originals.requestContextDesc)
              if (patchedProto.requestContext !== originals.requestContext) allRestored = false
            } else {
              stats.windowStopSkippedForeign += 1
            }
          }
          if (stats.windowStopSkippedForeign > 0) allRestored = false
          // P0（本轮）：还原后必须从「已打补丁」登记里移除，否则下一次安装的
          // `installHoleFallback` 见 `patchedProtos.has(proto)` 直接 return true，
          // 原型上只剩宿主原实现 → compact 惰性读面/窗口化出口全部静默失效。
          patchedProtos.delete(patchedProto)
          patchedProtoOriginals.delete(patchedProto)
          patchedProtoFns.delete(patchedProto)
          if (patchedProto.eventAt !== originals.eventAt
            || patchedProto.snapshotEvents !== originals.snapshotEvents
            || (originals.readEvents !== undefined && patchedProto.readEvents !== originals.readEvents)) allRestored = false
        }
        restoredProto = allRestored
        protoState = restoredProto ? 'restored' : 'unrestored'
      } catch {
        // 还原失败：补丁留着，但下面的状态清理仍会让读取走显式缺失
        protoState = 'unrestored'
      }
      patchedProtoList.length = 0
    }
    // P0-3：`prepare` 原型的 `PATCHED` 标记只在**仍是本实例的 stop**时才删
    if (proto[PATCHED] === stop) delete proto[PATCHED]
    // 撤 `Session.create` 补丁：不撤就会一直留着对旧 fastSeeds 的引用闭包，
    // 热重载后的新模块登记不到它（和上面原型补丁同一个理由）。
    let createRestored = false
    let createState = 'none'
    if (createPatch !== undefined) {
      const { target, original, patched } = createPatch
      // 0.3.0：补丁挂在 fromData 上而不是 create 上；挂点必须与安装时一致。
      const slot = createPatch.slot ?? (sessionEntry?.mode === 'legacy' ? 'create' : 'fromData')
      if (target[slot] === patched) {
        try {
          Object.defineProperty(target, slot, {
            value: original,
            writable: true,
            configurable: true,
            enumerable: false,
          })
          createRestored = target[slot] === original
          createState = createRestored ? 'restored' : 'unrestored'
        } catch {
          // 还原失败：补丁留着，但它只对旧 fastSeeds 里的 seed 生效（WeakSet 已空）。
          createState = 'unrestored'
        }
      } else {
        // 装过但当前 `create` 已不是我们的补丁：被别人覆盖，还是需要如实报出来。
        createState = 'unrestored'
      }
      // O-01：用**身份比对**决定全局登记的去留 —— 只有"这个补丁是我装的"才摘掉它；
      // 若不是我装的（HMR 后被新实例接管），让位即可（不删别人的登记、也不误报 unrestored）。
      try {
        const registered = globalThis[CREATE_PATCH_REGISTRY_KEY]
        if (registered !== undefined && registered !== null
          && registered.target === target && registered.patched === patched) {
          if (registered.owner === installIdentity) delete globalThis[CREATE_PATCH_REGISTRY_KEY]
          else if (createState === 'unrestored') createState = 'handover'
        }
      } catch {
        // 冻结的 globalThis：不影响还原结果。
      }
      createPatch = undefined
    }
    // 本实例没装过补丁、但全局登记存在别家的 → 保留（下次 ensureCreatePatch 直接复用）。
    if (createState === 'handover') {
      diag('WINDOW-STOP-HANDOVER which=Session.create（补丁由另一实例安装并仍然有效 → 让位，不还原）') //#FSP:DBAC8
    }
    if (sessionSource.size > 0) {
      diag(`PROVENANCE-DROP count=${sessionSource.size}（stop 清理）`) //#FSP:DBB7C
      sessionSource.clear()
    }
    if (selfCompleteSessions.size > 0) {
      diag(`PROVENANCE-DROP selfComplete=${selfCompleteSessions.size}（stop 清理）`) //#FSP:DBC1F
      selfCompleteSessions.clear()
    }
    if (protoState === 'unrestored') diag('WINDOW-STOP-UNRESTORED which=Session.prototype(eventAt,snapshotEvents)') //#FSP:DBCCD
    if (createState === 'unrestored') diag('WINDOW-STOP-UNRESTORED which=Session.create') //#FSP:DBD4F
    // ## 卸载清理：模块级容器不随插件实例消失，必须显式清空（否则停用后不会 GC）
    //
    // - `snapshotCache`：整份快照数组（元素是指向壳/真身的引用，真机 12–22MB）
    // - `recentSessionsById`：强引用最多 2 个 session
    // - `projectionPrefixWarm` / `projectionPrefixWarmNextAt`：前缀真身（env 开启时几十 MB）
    {
      const freedSnapshotCache = snapshotCache.size
      const freedRecentSessions = recentSessionsById.size
      const freedProjectionWarm = projectionPrefixWarm.size + projectionPrefixWarmNextAt.size
      // P2：两张**跨热重载会残留**的表也一起清（此前 stop 不管它们）
      const freedPersisted = persistedCounts.size
      const freedBlockReadDumps = blockReadStackDumps.size
      snapshotCache.clear()
      recentSessionsById.clear()
      projectionPrefixWarm.clear()
      projectionPrefixWarmNextAt.clear()
      persistedCounts.clear()
      blockReadStackDumps.clear()
      // I：超预算待按需物化清单也一起清（不跨 stop 驻留）
      snapshotDecodePending.clear()
      // 会话驻留 LRU 的活动/钉住表（不跨 stop 驻留）
      residentState.clear()
      // ③：压缩期块缓存也一起清（压缩是短命路径，但 stop 后不该再被旧块拉住）
      compactionReadCache.clear()
      diag( //#FSP:DC2F0
        `WINDOW-STOP-CLEARED snapshotCache=${freedSnapshotCache}`
        + ` recentSessions=${freedRecentSessions} projectionWarm=${freedProjectionWarm}`
        + ` persistedCounts=${freedPersisted} blockReadStackDumps=${freedBlockReadDumps}`,
      )
    }
    diag( //#FSP:DC40B
      `WINDOW stopped protoRestored=${restoredProto} createRestored=${createRestored}`
      + ` protoState=${protoState} createState=${createState}`
      + ` compactReturned=${compactRestored}`
      + ` abortedForeign=${stats.windowStopSkippedForeign}`
      + '（原型补丁已撤，已窗口化的会话窗口外读将返回 undefined，由 range-reader 接管）',
    )
  }
  proto[PATCHED] = stop
  // 开关打开时才装载列存模块（默认关 → 这两个文件从不被加载，
  // 发布包不包含它们也完全无影响，见 `compactModules` 的说明）。
  if (compactEnabled) loadCompactModules()
  diag( //#FSP:DC695
    `WINDOW-ARMED v4-dual (enabled=${enabled}, window=${windowSize}, minEvents=${MIN_EVENTS},`
    + ` rangeChunk=${RANGE_CHUNK}, maxRanges=${MAX_RANGES},`
    + ` rangeRead=${typeof rangeRead === 'function' ? 'yes' : 'no'},`
    + ` fastRestore=${fastRestore}`
    // 关闭态**不加任何字段**：保证这条日志行与未接入列存时逐字节相同
    // （开关打开才追加 `, compact=on(...)`）。
    + (compactEnabled ? `, compact=on(minEvents=${compactMinEvents},lru=${compactLru})` : '')
    // canary 同理：只在**灰度名单生效**时追加，缺省/空 → 这一行与今天逐字节相同。
    + (canaryAllow === undefined ? '' : `, canary=${canaryAllow.exact.size}exact+${canaryAllow.prefixes.length}prefix`)
    + ')',
  )

  // issue #16：append 入口守卫（深拷贝前识别已知精简记录）；stats 已初始化。
  try {
    stopAppendGuard = installPersistenceAppendGuard({ sessions, stats, diag, isSkeletonEvent, isShellMarked, prototypeWith })
  } catch (error) {
    // 内层 fail() 走 return 不会到 catch；能到这里的只有“未计数的内部抛出” → 按单次口径补 1。
    stats.appendGuardUnavailable = (stats.appendGuardUnavailable ?? 0) + 1
    diag('SFP-APPEND-GUARD-SKIP reason=install-threw cause=' + String(error?.message ?? error).slice(0, 160) + ' at=lib/windowed-log.js:installWindowedLog') //#FSP:DCB76
  }
  return {
    stop,
    materialize,
    /**
     * 把一批事件里的骨架按 seq 回盘成真身（写盘前调用）。
     *
     * ## 为什么需要这个独立入口（GAP 1，persistence 实测）
     *
     * 写盘有**两个**入口，`prepare` 只覆盖其中一个：
     *
     * | 入口 | 是否经 prepare |
     * |---|---|
     * | `fork` / `create(seed)` / subagent fork | **是** → 已被 `rehydrateSeed` 拦住 |
     * | `persistBatch` / `materialize`（`agent-loop:1676 appendUnstoredSuffix`） | **否** |
     *
     * 后者拿 `session.snapshotEvents(storedCount)` 切片直接落盘，永远不经过
     * `prepare`。当前宿主代码下该切片只含尾部窗新事件（`storedCount` 在
     * prepare 后等于当时总数，之后只追加），**实测不可达**；但这条依赖是隐式的，
     * 一旦宿主改动就会变成静默空正文落盘。所以提供一个显式修复入口，
     * 由 `index.js` 接到写盘路径上（见 `installWriteRepair`）。
     *
     * @param {string} sessionId - 来源会话 id。
     * @param {readonly object[]} events - 待写事件。
     * @returns {{ events: readonly object[], repaired: number, dropped: number } | undefined}
     *   修复结果；无骨架时原样返回；无法修复且未注入 rangeRead 时 `undefined`。
     */
    rehydrateForWrite: (sessionId, events, options) => rehydrateForWrite(sessionId, events, options),
    /** 批量真身读取（query-fast/stop/guard 全量消费者用）：(session,{from,to,chunk}) => {ok,events,reason?} */
    materializeDataShellRange: (session, range) => materializeDataShellRangeInner(session, range),
    /** 该会话打开时已持久化的事件条数（append 裁剪依据；未知返回 undefined）。 */
    persistedCountOf: (sessionId) => persistedCounts.get(sessionId),
    /** 架构不变量 I1 的探针入口（测试用）。 */
    surfaceInvariantOf: (session) => surfaceInvariantOf(session),
    /** 收回某会话的扩窗态（`session/disposed` / 关闭 / 驱逐时调；幂等）。 */
    reclaim: (session) => reclaimExpanded(session),
    /** 序列化前统一物化惰性事件（JSON.stringify/structuredClone/编码器出口用；见 stats.lazyEventsMaterializedForSerialize）。 */
    materializeLazyForSerialize: (events) => materializeLazyForSerialize(events),
    // ---- P0 追溯指纹（测试缝 · 非公共 API）----
    /** 读取侧指纹（必须与 vendor 写入侧 `shellSeedFingerprint` 逐字相同）。 */
    provenanceFingerprintOf: (events) => seedFingerprintOf(events),
    /** 旧格式指纹（仅诊断：判断账本里的键是不是旧格式）。 */
    provenanceFingerprintLegacyOf: (events) => legacySeedFingerprintOf(events),
    /**
     * 跑一次**两侧指纹一致性断言**并返回两侧的串（不一致时已打
     * `SFP-PROVENANCE-FP-MISMATCH` + `stats.provenanceFpMismatch += 1`）。
     *
     * @param {readonly object[]} events - 任意事件数组（诊断用，不必是真实 seed）。
     * @returns {{ readKey: string, profileKey: string, mismatch: boolean, legacyKey: string }} 两侧口径。
     */
    checkProvenanceFingerprint: (events) => {
      const readKey = seedFingerprintOf(events)
      assertProvenanceFingerprintConsistency(events, readKey)
      let profileKey = ''
      try {
        profileKey = typeof shellSeedFingerprintOf === 'function' ? shellSeedFingerprintOf(events) : ''
      } catch {
        profileKey = ''
      }
      return {
        readKey,
        profileKey,
        mismatch: profileKey !== '' && readKey !== '' && profileKey !== readKey,
        legacyKey: legacySeedFingerprintOf(events),
      }
    },
    /** 测试缝：在模块 realm 内注册 session-data 类并安装视图补丁（生产不调用）。 */
    installSessionDataViewSeam: (classes) => {
      try { globalThis[SESSION_DATA_REGISTRY_KEY] = classes } catch { /* ignore */ }
      return installSessionDataView(diag)
    },
    stats: () => ({ ...stats }),
  }
}
