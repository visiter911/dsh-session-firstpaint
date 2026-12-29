/**
 * dsh-session-firstpaint — 冷会话首屏尾部优先读取（host 半边）。
 *
 * 问题：冷会话打开时 `SessionController.follow` 必须先 `observeSession`，
 * 而那一步要把整份日志解压 + 逐行 JSON.parse + 冻结 + 重建 Session 才能分页。
 * 实测 54 MB / 34949 帧 / 63234 事件需要约 6 s，期间主线程被连续同步工作占住，
 * 发送与终止按钮一起卡住。
 *
 * 做法：不改任何包，在插件启动时替换 `SessionController.prototype.follow`。
 * 命中「冷会话」条件时：
 *   1. 先把原实现的迭代器启动起来（它在第一个 await 之前就注册好事件监听，
 *      所以此后到达的事件都不会丢）；
 *   2. 只做帧结构扫描 + 从尾部往前解压若干帧，立刻 yield 一个尾部窗口的
 *      opening snapshot，首屏可见；
 *   3. 再丢弃原实现那份等价 opening，只转发它排队中的增量事件。
 * 未命中条件、或尾部读失败时完全退回原实现。
 *
 * 这是纯运行时补丁：不改 asar、不改 profile 文件、不重启；卸载插件即还原。
 */

import { createRequire } from 'node:module'
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readTailEventsFromFile } from './lib/tail-read.js'
import { compactWriteHint } from './lib/compact-view.js'
import { compactRecordForId } from './lib/compact-view.js'
import { installProfile, installQueryProbe } from './lib/profile.js'
import { installGcWatch } from './lib/gc-watch.js'
import { sampleOnce } from './lib/sample.js'
import { installFastLoad, makeLoadCallerProbe } from './lib/fast-load.js'
import { existsSync } from 'node:fs'
import { installQueryFastPath } from './lib/query-fast.js'
import {
  alignsToTurnStart,
  coldOpenWindowOf,
  installPrefetch,
  PREFETCH_DEFAULTS,
  prefetchDeliverableOf,
} from './lib/prefetch.js'
import { installHistoryCap } from './lib/history-cap.js'
import {
  hasSyntheticId,
  isSkeletonEvent,
  isSlimmedEvent,
  releaseProvenance,
  setProvenanceDiag,
  sweepProvenance,
} from './lib/slim-events.js'
import { isShellMarked } from './lib/packed-shell.js'
import { installMemoBudget, MEMO_BUDGET_DEFAULTS } from './lib/memo-budget.js'
import { installSlimMemo } from './lib/slim-memo.js'
import { installWriteGuard, resetWriteChain } from './lib/write-guard.js'
// 保结构壳的**证据分级**判据（`lib/windowed-log.js` 也在消费同一套 API）：
// `shellEvidenceOf` 返回证据名数组，强证据才允许判壳拒写，弱证据只计数放行。
import {
  isStrongShellEvidence,
  isWeakShellEvidence,
  PAYLOAD_SURFACE_KNOWN_EMPTY,
  payloadSurfaceOf,
  shellEvidenceOf,
} from './lib/shell-shape.js'
import { SurfaceBodyLoader } from './lib/surface-body.js'
import { installSurfaceBody } from './lib/surface-body-patch.js'
import { installHeapGuard } from './lib/heap-guard.js'
import { installLoadDedupe, installLoadFlight } from './lib/load-flight.js'
import { installCatalogFastPath } from './lib/catalog-fast.js'
import { installListArtifactsCache } from './lib/list-artifacts-cache.js'
import { installFrameSplit } from './lib/frame-split.js'
import { installLoadsProbe } from './lib/loads-probe.js'

// ==================== 被吞异常的显式记录（SFP-CATCH-SUPPRESSED） ====================
//
// ## 为什么必须有
//
// `catch` 里只 `return` / 只赋值，会把**失败原因**整只吞掉：上层看到的是
// 「没有证据 / 没有判据 / 没有会话」，与「本来就没有」完全同形。本文件里最危险的
// 五处全部属于这一类，而且方向都是**放行或静默降级**：
//
//   - 壳证据收集失败 → 当"无证据" → 合法空正文判定放行壳；
//   - 判活判据异常 → 默认 `return true`（当作还活着）；
//   - 写盘守卫的 `sessionOf` 取值失败 → 判据缺席 → 克隆骨架放行；
//   - `sessionsRoot` 探测失败 → 静默退化到自推导路径（可能不同树）；
//   - 投影缓存读取失败 → `undefined`（首屏投影静默缺失）。
//
// 所以每个被吞点给一个**唯一码**并计数；行格式与 `lib/profile.js` 的
// `noteSuppressed` 完全一致（同一前缀，聚合工具一次 grep 收全仓）：
//
//     SFP-CATCH-SUPPRESSED code=<模块>.<语义> total=<本模块该码次数> global=<全仓次数> detail=<msg>
//
// 计数进两个地方：
//   1. 本模块 `CATCH_SUPPRESSED`（汇总行 `supp=` 用，`catchSuppressedStats()` 可读）；
//   2. `lib/profile.js` 定义的**全局共享表**
//      （`globalThis[Symbol.for('dsh.sessionFirstpaint.suppressedErrors')]`）——
//      `emitSuppressedStats()` / `suppressedErrorStats()` 因此一处看得到全仓。
//
// 热路径（写盘判据逐事件调用）不能逐次打行：同码只在**首次**与**每 100 次**打
// 一行，计数不丢。
const CATCH_SUPPRESSED = new Map()
const SFP_SUPPRESSED_KEY = Symbol.for('dsh.sessionFirstpaint.suppressedErrors')

/** 记录通道自身失败次数（全局表写不动 / diag 抛错）——也是可见计数，不是静默。 */
let catchRecordFailures = 0

/** 取（或懒建）全仓共享的被吞错误计数表。 */
function suppressedTable() {
  let table = globalThis[SFP_SUPPRESSED_KEY]
  if (table === undefined || table === null || typeof table !== 'object') {
    table = Object.create(null)
    Object.defineProperty(globalThis, SFP_SUPPRESSED_KEY, {
      value: table,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  }
  return table
}

/**
 * 记录一次被吞的异常（只留痕，不改变业务控制流）。
 *
 * @param {string} code - 唯一码 `<模块>.<语义>`。
 * @param {unknown} error - 被吞的异常。
 * @param {(line: string) => void} emit - 本模块诊断出口（通常是 `diag`）。
 * @returns {void}
 */
function noteSuppressed(code, error, emit) {
  const total = (CATCH_SUPPRESSED.get(code) ?? 0) + 1
  CATCH_SUPPRESSED.set(code, total)
  let global = 0
  try {
    const table = suppressedTable()
    table[code] = (table[code] ?? 0) + 1
    global = table[code]
  } catch {
    // 全局表写不动（globalThis 被锁）：本模块计数已记上 → `catchRecordFailures` 可见。
    catchRecordFailures += 1
  }
  if (total !== 1 && total % 100 !== 0) return
  const detail = String(error?.message ?? error).slice(0, 160)
  try {
    emit(`SFP-CATCH-SUPPRESSED code=${code} total=${total} global=${global} detail=${detail}`)
  } catch {
    // 诊断出口本身抛错：行计数已在 `CATCH_SUPPRESSED`，失败次数进 `catchRecordFailures`。
    catchRecordFailures += 1
  }
}

/**
 * 本模块被吞异常计数快照（汇总行与探针用）。
 *
 * @returns {{ total: number, failures: number, codes: Record<string, number> }} 快照。
 */
export function catchSuppressedStats() {
  return { total: suppressedTotal(), failures: catchRecordFailures, codes: Object.fromEntries(CATCH_SUPPRESSED) }
}

/** 本模块被吞异常总次数。 */
function suppressedTotal() {
  let sum = 0
  for (const count of CATCH_SUPPRESSED.values()) sum += count
  return sum
}

// ---- 壳解码（vendored fork）：**惰性加载**，import 期零副作用、零 throw ----
//
// 历史事故：早期版本在模块顶层 `await import(vendored)`，而 vendored 自己在顶层
// 拿环境变量并 throw —— 真机没设环境变量时**整个插件加载失败**。
// 现在只在首次真正调用时加载，任何失败返回 `undefined`，由 profile 打
// `SHELLDECODE-SKIP reason=…` 并回落原路径。
const SHELL_HOST_ROOT = resolveHostModulesRoot()
/** 0.3.0 符号取源失败原因（与"符号缺失"分开记，便于真机分辨）。 */
let hostSymbolLoadError = ''
let shellModulePromise
/**
 * 最近一次 vendor 加载 / 壳解码失败的**原因**。
 *
 * 早先 `.catch(() => undefined)` 与 `catch { return undefined }` 把错误整只吞掉，
 * 真机上只剩 `SHELLDECODE-SKIP reason=host-root`，分不清「模块没加载」与
 * 「解码执行时炸了」。这里保留错误对象，同时**照旧抛给 profile**，由
 * `classifyShellFailure` 分档成 `load-error` / `decode-error` 后回落原实现。
 */
let shellLastError
/**
 * 壳解码「不可用」的原因（`host-root` / `load-error`），供诊断与离线自测读取。
 */
let shellDecodeUnavailable
/** 不可用原因只在同一段安装期打一次日志。 */
let shellDecodeUnavailableLogged = false
/** `SHELLDECODE-LOAD-ERROR` 只打一次，避免每次冷开刷屏。 */
let shellLoadErrorLogged = false

/**
 * 标记「壳解码这条加速整体不可用」，只记一次日志。
 *
 * ## 为什么不抛错（根因修复）
 *
 * 壳解码只是**冷开加速**：不可用时 profile 会走宿主自己的完整解码 —— 那条路
 * 产出的一定是真身，不是不完整数据。把它改成抛错等于让「打开会话」直接失败，
 * 属于把环境问题推给用户。这里显式记录原因并返回 undefined，让 profile 正常
 * 降级到宿主实现；**只有解码输入本身非法（文件不存在/坏帧）才抛错**。
 *
 * @param {'host-root' | 'load-error'} reason - 不可用原因。
 * @param {Error | undefined} error - 原始错误（load-error 时保留）。
 * @returns {undefined} 恒为 undefined（调用方 = profile 的「无壳」契约）。
 */
function markShellDecodeUnavailable(reason, error) {
  shellDecodeUnavailable = reason
  if (error !== undefined) shellLastError = error
  if (!shellDecodeUnavailableLogged) {
    shellDecodeUnavailableLogged = true
    diag( //#FSP:02607
      `SHELLDECODE-UNAVAILABLE reason=${reason}`
      + (error === undefined ? '' : ` msg=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)}`)
      + '（禁用壳解码加速：profile 走宿主完整解码，数据必为真身）',
    )
  }
  return undefined
}

/**
 * 壳解码（惰性）：不可用时返回 undefined（调用方必须回落）。
 *
 * ## 第二参数必须**原样转发**（fix-profile 留下的唯一受限点）
 *
 * `lib/profile.js` 是按 `shellDecode(file, { sourceId, signal })` 调用的：
 *   - `sourceId` → vendored `markShellEvents(shell, options.sourceId)` 给每条壳事件
 *     打溯源标记（create/fork 回补必须读**源会话**，读目标 id 必错）；
 *   - `signal`   → 壳解码的取消/超时通道（profile 超时兜底要能**真正打断**解码，
 *     否则回落原实现时会有两份解码同时占堆、内存 2×）。
 * vendored 侧（`decodeShellForOpen(filePath, options)` → `decodeMinimalStream`）早就
 * 支持这两个参数（`lib/vendor/persistence-jsonl.js:4508` / `:4650` / `:4849`），但这个
 * 薄包装只声明了 `(filePath)` —— 真机上第二参数**永远到不了 vendor**：
 * (a) abort 打不断解码；(b) 加载失败与 host-root 不可区分。
 *
 * ## 错误不再吞成 undefined
 *
 * 加载失败与解码执行失败都**照旧抛给 profile**（`classifyShellFailure` 据此分档，
 * 打 `SHELLDECODE-SKIP reason=load-error|decode-error msg=…`），外层 `decodeShell`
 * 统一回落原实现——控制流不变，只是诊断可读。vendored 自己 catch 后返回
 * undefined 的那条路没有 Error 可抛，仍返回 undefined，但这里保留 `shellLastError`
 * 并打一条 `SHELLDECODE-LOAD-ERROR`，真机能看出卡在哪一步。
 *
 * @param {string} filePath - 会话 `.jsonl.zstd` 路径。
 * @param {{ sourceId?: string, signal?: AbortSignal }} [options] - 原样透传给 vendor。
 * @returns {Promise<object | undefined>} `{ header, shell, stats }` 或 undefined。
 */
// ---- 壳缓存实时增量更新（v6）：写成功后后台刷新 sidecar，绝不阻塞宿主写盘 ----
let liveShellCacheVendorPromise
const liveShellCacheQueues = new Map()
const liveShellCacheStats = { scheduled: 0, ok: 0, failed: 0, skipped: 0, noPath: 0 }

async function liveShellCacheVendored() {
  if (shellModulePromise !== undefined) return shellModulePromise
  if (liveShellCacheVendorPromise === undefined) {
    liveShellCacheVendorPromise = import('./lib/vendor/persistence-jsonl.js')
      .then(async (mod) => await mod.loadVendored(SHELL_HOST_ROOT))
      .catch(() => undefined)
  }
  return liveShellCacheVendorPromise
}

/**
 * 写盘成功后的壳缓存刷新（后台、按 session 串行、fail-open）：
 * - isMaterialized=false：用本次全量内存事件写 v6 首份缓存（不读源前缀）；
 * - 否则：updateShellCacheAppend 只处理 append 后缀（不读前缀）。
 */
export function shouldScheduleLiveShellCacheRefresh({ isMaterialized, postcheck }) {
  // 增量 append 只读磁盘 suffix，不依赖内存 fixed：postcheck 超时/跳过也必须更新。
  if (isMaterialized === false) return postcheck?.ok === true && postcheck?.confirmed === true
  return true
}

export function scheduleLiveShellCacheRefresh({ store, header, events, isMaterialized, diag: diagFn }) {
  const sessionId = header?.id
  if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(events) || events.length === 0) return
  liveShellCacheStats.scheduled += 1
  const run = async () => {
    try {
      if (store === null || typeof store !== 'object' || typeof store.findLog !== 'function') {
        liveShellCacheStats.noPath += 1
        return
      }
      const resolved = await store.findLog(sessionId)
      const filePath = resolved?.currentPath ?? resolved?.sourcePath
      if (typeof filePath !== 'string' || filePath === '') { liveShellCacheStats.noPath += 1; return }
      const vendored = await liveShellCacheVendored()
      if (vendored === undefined || vendored === null) { liveShellCacheStats.failed += 1; return }
      const result = isMaterialized === false
        ? await vendored.writeShellCacheFull?.({ filePath, sessionHeader: header, events, sourceId: sessionId })
        : await vendored.updateShellCacheAppend?.({ filePath, sessionHeader: header, events, sourceId: sessionId })
      if (result?.ok === true) {
        if (result.skipped === true) liveShellCacheStats.skipped += 1
        else liveShellCacheStats.ok += 1
      } else {
        liveShellCacheStats.failed += 1
        if (typeof diagFn === 'function' && result?.reason !== 'missing') {
          diagFn('SHELLCACHE-LIVE-SKIP id=' + sessionId + ' reason=' + String(result?.reason ?? 'no-result'))
        }
      }
    } catch (error) {
      liveShellCacheStats.failed += 1
      if (typeof diagFn === 'function') diagFn('SHELLCACHE-LIVE-FAIL id=' + sessionId + ' detail=' + String(error?.message ?? error).slice(0, 160))
    }
  }
  const previous = liveShellCacheQueues.get(sessionId) ?? Promise.resolve()
  const next = previous.then(run, run)
  liveShellCacheQueues.set(sessionId, next)
  next.finally(() => { if (liveShellCacheQueues.get(sessionId) === next) liveShellCacheQueues.delete(sessionId) })
  setImmediate(() => { void next })
}
export async function shellDecodeForOpen(filePath, options) {
  if (SHELL_HOST_ROOT === undefined) {
    // 根因修复见 `resolveHostModulesRoot`（resourcesPath 优先，多候选）。
    // 仍然解析不到 = 本进程不是 DSH 宿主（测试/嵌入）：**显式禁用该加速**，
    // 让 profile 走宿主完整解码（数据必为真身），不把环境问题变成用户可见崩溃。
    return markShellDecodeUnavailable('host-root', undefined)
  }
  shellModulePromise ??= import('./lib/vendor/persistence-jsonl.js')
    .then(async (mod) => {
      const vendored = await mod.loadVendored(SHELL_HOST_ROOT)
      if (vendored === undefined || vendored === null) {
        // vendored 把「宿主依赖解析失败」自己压成了 undefined（它的契约）。
        // 同样是「加速不可用」：记录原始原因后按 unavailable 处理（不抛错）。
        const error = new Error(
          'loadVendored 返回空（hostRoot=' + SHELL_HOST_ROOT + '）',
        )
        shellLoadErrorLogged = true
        diag(`SHELLDECODE-LOAD-ERROR msg=${error.message}`) //#FSP:03F24
        return markShellDecodeUnavailable('load-error', error)
      }
      return vendored
    })
    .catch((error) => {
      // import 失败 / loadVendored 抛错：保留原因并抛给 profile（分档 load-error），
      // 不再伪装成 host-root。
      shellLastError = error
      if (!shellLoadErrorLogged) {
        shellLoadErrorLogged = true
        const msg = String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)
        diag(`SHELLDECODE-LOAD-ERROR msg=${msg}`) //#FSP:04132
      }

      throw error //#FSP:04178
    })
  const mod = await shellModulePromise
  if (mod === undefined || mod === null) {
    // 防御性分支：上面的 then 现在保证返回模块或标记 unavailable。
    return markShellDecodeUnavailable('load-error', shellLastError)
  }
  try {
    return await mod.decodeShellForOpen(filePath, options)
  } catch (error) {
    // **解码输入非法**（文件不存在 / 坏帧 / 权限）：保留原始错误并抛出，
    // 由 profile 分档成 decode-error 后回落宿主完整解码（数据仍为真身）。
    shellLastError = error
    throw error //#FSP:043C8
  }
}
/** vendor 预热状态（离线探针可读：是否开始/完成、耗时）。 */
const vendorPrewarm = { started: false, startedAt: 0, settledAt: 0, ok: false }
/** 预热失败只打一次码。 */
let vendorPrewarmFailLogged = false

/**
 * 读取 vendor 预热状态（供离线自测；返回快照，避免外部改内部状态）。
 *
 * @returns {{started: boolean, ok: boolean, ms: number}} 预热状态快照。
 */
export function vendorPrewarmOf() {
  return {
    started: vendorPrewarm.started,
    ok: vendorPrewarm.ok,
    ms: vendorPrewarm.startedAt === 0 || vendorPrewarm.settledAt === 0
      ? 0
      : vendorPrewarm.settledAt - vendorPrewarm.startedAt,
  }
}

/**
 * apply 期后台预热 vendor（真机实测首次 open 里 `loadVendored` = 158–178ms）。
 *
 * 复用 `shellDecodeForOpen` 的**同一个 memoized promise**（`shellModulePromise`），
 * 所以首次 open 等到它时模块与宿主依赖已在后台加载完。
 *
 * 失败**不许静默**：打一次性码 `SFP-VENDOR-PREWARM-FAILED`（走本文件 diag 通道）；
 * 同时清空 memoized promise，让首次 open 走既有 `load-error` 路径自行重试
 * （失败不固化、不影响主流程）。
 *
 * @returns {void}
 */
function prewarmShellVendor() {
  if (SHELL_HOST_ROOT === undefined) return
  if (shellModulePromise !== undefined) return
  vendorPrewarm.started = true
  vendorPrewarm.startedAt = Date.now()
  shellModulePromise = import('./lib/vendor/persistence-jsonl.js')
    .then(async (mod) => {
      const vendored = await mod.loadVendored(SHELL_HOST_ROOT)
      if (vendored === undefined || vendored === null) {
        throw new Error('loadVendored 返回空（hostRoot=' + SHELL_HOST_ROOT + '）') //#FSP:04A5C
      }
      return vendored
    })
    .then((vendored) => {
      vendorPrewarm.settledAt = Date.now()
      vendorPrewarm.ok = true
      return vendored
    })
    .catch((error) => {
      vendorPrewarm.settledAt = Date.now()
      vendorPrewarm.ok = false
      if (!vendorPrewarmFailLogged) {
        vendorPrewarmFailLogged = true
        const msg = String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)
        // O-07（2026-12-13）：这一行早先挂了两个 `#FSP` 槽（其中一个槽号不是数字），
        // 位移定位会因“同一行两个锚点”而歧义。现在只留数字槽，另一个降级为普通注释。
        diag(`[I04D5B]  SFP-VENDOR-PREWARM-FAILED reason=${msg}`) //#FSP:04D5B
      }
      // 不把失败固化在 memoized promise 上：首次 open 仍会自行加载（既有 load-error 路径）。
      shellModulePromise = undefined
      return undefined
    })
}

/** 原因码：后台全扫在**前缀**里找到该 rpcId（同步那次答了 false）。 */
const PROMPT_RECEIPT_LATE_HIT = 'SFP-PROMPT-RECEIPT-LATE-HIT'

/** 原因码：后台全扫本身失败（不许静默）。 */
const PROMPT_RECEIPT_BG_FAILED = 'SFP-PROMPT-RECEIPT-BGFAILED'

/** 原因码：后台全扫重试达上限（之后不再自动重试；同步路径仍会先做权威全扫）。 */
const PROMPT_RECEIPT_BG_EXHAUSTED = 'SFP-PROMPT-RECEIPT-BG-EXHAUSTED'

/** 原因码：读惰性 `event.data` 抛错（跳过该事件、不抛给提交路径；收据保持不完整）。 */
const PROMPT_RECEIPT_MATERIALIZE_THROW = 'SFP-PROMPT-RECEIPT-MATERIALIZE-THROW'

/** 原因码：某一份 `hasPromptRequest` 实现没找到/形状不符（不静默）。 */
const PROMPT_RECEIPT_CONTROLLER_MISSING = 'SFP-PROMPT-RECEIPT-CONTROLLER-MISSING'

/** `SFP-PROMPT-RECEIPT-CONTROLLER-MISSING` 每个 `which` 只打一次。 */
const promptReceiptMissingLogged = new Set()

/** 惰性 payload 抛错码只打一次。 */
let materializeThrowLogged = false

/** 后台全扫最多重试次数（到上限后只留同步兜底）。 */
const PROMPT_RECEIPT_BG_MAX_RETRIES = 3

/** 接管统计（离线探针可读；不导出可变对象）。 */
const promptReceiptStats = {
  backgroundScans: 0,
  lateHits: 0,
  bgFailures: 0,
  unmaterializedPayloads: 0,
  materializeThrows: 0,
  promptReceiptFullScans: 0,
  promptReceiptFastHits: 0,
  promptReceiptBgRetries: 0,
  /** 显式声明 need=tail 的收据扫描次数（2026-14 need-checkpoint：与 consumerNeedUnknown 区分开）。 */
  scansTailNeed: 0,
  /** R4-08：视图取值（sparse 读）抛错导致本段扫描作废的次数（`clean=false`，下次重扫）。 */
  receiptScanAborted: 0,
}

/**
 * 读取 `hasPromptRequest` 接管统计（供离线自测；返回快照）。
 *
 * @returns {{
 *   backgroundScans: number, lateHits: number, bgFailures: number, unmaterializedPayloads: number,
 *   materializeThrows: number,
 *   promptReceiptFullScans: number, promptReceiptFastHits: number, promptReceiptBgRetries: number,
 *   scansTailNeed: number, receiptScanAborted: number,
 * }} 计数器快照。
 */
export function promptReceiptStatsOf() {
  return { ...promptReceiptStats }
}

/**
 * 逐字段复刻宿主的收据扫描（`dsh-api-session-controller:961-974`）。
 *
 * 语义必须一致：`messages` 去重、`agent/inbox/spliced` 取 `data.inserted`、
 * `event.seq < inheritedEventCount` 的事件**只记 message.id 不记 request**、
 * 只收 `source.kind ∈ {user, retry}` 且带 `rpcId` 的请求。
 *
 * @param {object} session - 会话。
 * @param {{messages: Set<string>, requests: Set<string>}} receipts - 收据。
 * @param {number} from - 扫描起点。
 * @param {{requestId: string, seq: number | undefined} | undefined} [track] - 可选：
 *   记录 `requestId` **首次出现**的 seq（后台全扫用它识别「晚命中」）。
 * @returns {boolean} `true` = 整段干净扫完；`false` = 中途有惰性 payload 抛错
 *   （该事件按「无收据」跳过；调用方**不得**把 receipts 置 complete，必须下次重扫）。
 */
function scanPromptReceipts(session, receipts, from, track) {
  let clean = true
  // ## 消费者意图显式声明（2026-14 need-checkpoint）
  //
  // `windowed-log` 按第三参 options.need 分 checkpoint / tail，**判不出按 tail**。
  // 本处**必须**是 tail，不能是 checkpoint：
  //   - 断言用的是 event.data.inserted / message.source.kind / source.rpcId（**载荷**）；
  //   - checkpointEventsView 对非 FULL 类型返回 data: Object.freeze({})
  //     （lib/windowed-log.js:110），而 user/message **不在** FULL_EVENT_TYPES ——
  //     一旦传 checkpoint，source/id 全空，收据扫描会**静默判「没收到」**。
  //
  // 显式传 tail 的理由是**可观测性**：不传会落进 consumerNeedUnknown（判不出），
  // 与「真的判不出」同形；传了就明确记录「这里要载荷，按 tail 处理」。
  promptReceiptStats.scansTailNeed += 1

  // ## R4-08（2026-12-14）：遍历必须包进 try
  //
  // `session.snapshotEvents(...)` 返回的是**惰性视图**；`for...of` 每取一条都走视图的 `get`，
  // 而 `get` 内部会做 sparse 读（`lib/windowed-log.js` 的 `sparseSeqAt` → 可能抛
  // `SHELL-DATA-UNMATERIALIZED` / 读盘异常）。早先把 `for` 写在 try **之外**，视图抛错时
  // 整条路径直接崩 —— 与下方注释声称的「就地兜住」自相矛盾。
  //
  // 现在整段遍历包进 try：任何一条读失败都不再冒泡，按既有降级语义处理
  // （`clean = false` ⇒ 调用方保持 `complete !== true` ⇒ 下次整段重扫；绝不把
  // 「读不到」误记成「没有收据」）。失败留唯一码 + `receiptScanAborted` 计数。
  try {
    for (const event of session.snapshotEvents(from, undefined, { need: 'tail' })) {
      if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') continue
      // ## 防御：这两类事件的 payload 必须已物化，否则就是「穿透壳读 payload」
      //
      // `agent/inbox/spliced` 属 `shell-contract` class B（宿主读整份 `data.inserted`），
      // 理论上永远是真身；`user/message` 的壳也保留 `id`/`source`。但**这里没有任何断言**
      // 保护那个假设：一旦 `spliced` 将来被归到可壳化类型，或惰性事件物化失败，
      // `event.data.inserted` 会是 `undefined` → 下面的 `for...of` 直接抛 `TypeError`
      //（而且抛在我们自己的代码里，不是宿主）。
      //
      // 处置：形状不合格就**跳过该事件**并打唯一码。方向是安全的——跳过 = 少一条收据，
      // 最坏后果是"把已接受的 prompt 判成没接受"，绝不会误判成"已接受"。
      //
      // ## 惰性 getter 会直接 throw（A-4）
      //
      // 惰性载荷模式下 `event.data` 是 **getter**，未物化时抛错。这个 throw 绝不能冒泡到
      // `hasPromptRequest` 的调用方（`commands.js:305/332/344/366` 的提交路径会直接报错，
      // 比"假 false"更严重）。这里就地兜住：计 `materializeThrows`、打一次性码、
      // 该事件按「无收据」跳过，并让本次扫描返回 `clean = false`（调用方据此保持
      // `complete !== true`，下次查询重扫）。
      let eventData
      try {
        eventData = event.data
      } catch (error) {
        clean = false
        promptReceiptStats.materializeThrows += 1
        if (!materializeThrowLogged) {
          materializeThrowLogged = true
          const sessionId = typeof session.id === 'string' ? session.id : String(session.id)
          const msg = String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)
          diag(`[I0694E]  ${PROMPT_RECEIPT_MATERIALIZE_THROW} seq=${String(event?.seq)} id=${sessionId}` //#FSP:0694E
            + ` reason=${msg} at=index.js:scanPromptReceipts（读到一半失败 → 上抛，禁止重复入队）`)
        }
        // #16：读失败不是“确定没收到”，不返回 clean=false 让调用方当作 false 处理。
        throw error //#FSP:06AB4
      }
      const inserted = event.type === 'agent/inbox/spliced' ? eventData?.inserted : undefined
      const payloadUsable = event.type === 'agent/inbox/spliced'
        ? Array.isArray(inserted)
        : eventData !== null && typeof eventData === 'object'
      if (!payloadUsable) {
        // ## item 4（2026-12-15）：未物化 payload 必须让本次扫描 `clean=false`。
        // 旧实现只计数后 continue：调用方看到 clean=true 就把 receipts.offset/complete
        // 推进到末尾，这条被跳过的 spliced/user 永不重扫；若带当前 requestId，会误判
        // “没收到”并重复提交。与上面 materializeThrows 分支同方向（不可用 ≠ 已确认）。
        clean = false
        promptReceiptStats.unmaterializedPayloads += 1
        if (promptReceiptStats.unmaterializedPayloads === 1) {
          const sessionId = typeof session.id === 'string' ? session.id : String(session.id)
          diag(`SFP-PROMPT-RECEIPT-UNMATERIALIZED id=${sessionId} seq=${event.seq} type=${event.type}` //#FSP:06E91
            + ' at=index.js:scanPromptReceipts（payload 未物化 → 跳过该事件，不会误判"已接受"）')
        }
        continue
      }
      const messages = event.type === 'agent/inbox/spliced' ? inserted : [eventData]
      for (const message of messages) {
        if (receipts.messages.has(message.id)) continue
        receipts.messages.add(message.id)
        if (event.seq < session.inheritedEventCount) continue
        const source = message.source
        if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) {
          receipts.requests.add(source.rpcId)
          if (track !== undefined && track.seq === undefined && track.requestId === source.rpcId) {
            track.seq = event.seq
          }
        }
      }
    }
  } catch (error) {
    clean = false
    promptReceiptStats.receiptScanAborted += 1
    diag('SFP-PROMPT-RECEIPT-SCAN-ABORTED' //#FSP:07260
      + ` id=${typeof session.id === 'string' ? session.id : String(session.id)}`
      + ` reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
      + ' at=index.js:scanPromptReceipts（视图取值抛错 → 上抛给调用方，绝不把读不到当成没收到/已收到）') //#FSP:PROMPTSCANABORT
    // #16 三态：读失败 ≠ 确定没收到；抛给 hasPromptRequest，禁止调用方按 false 重复入队。
    throw error //#FSP:07459
  }
  return clean
}

/**
 * 在原型链上找「自己拥有」指定方法的原型。
 *
 * @param {object | undefined} target - 实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 原型。
 */
function promptOwnerOf(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 接管 `SessionCommandController.hasPromptRequest`：**每会话首查权威全扫一次**，之后增量快扫。
 *
 * ## 为什么改掉「尾部快扫 + 未命中返回 false + 后台补扫」
 *
 * `dsh-api-session-controller:commands.js:305/332/344/366` 拿到 `false` 就**走真正提交路径**
 * → 同一 `requestId` 会被再次提交/执行。未命中返回 false 的窗口里答案已经错了，
 * 后台 LATE-HIT 警告救不回来。所以**正确性优先**：
 *
 * ## 状态机（不变量：`complete === true` ⇒ `scanFrom === 0`）
 *
 * 1. 收据不完整（`complete !== true`）→ **同步**做一次**权威全扫**（`scanFrom = 0`，
 *    扫到 `session.seq`）→ `complete = true`；答案与宿主逐例一致。每会话只付这一次代价；
 * 2. 收据完整 → 只增量扫 `[offset, seq)`（新追加的事件）；命中 → `promptReceiptFastHits += 1`，
 *    未命中**可信号**返回 false（收据已含全历史）；
 * 3. 同步权威全扫**抛错**时：调度后台重试（有上限），并把错误**上抛**（绝不返回可疑 false
 *    让宿主重复提交）；后台失败 → `bgScheduled` 复位 + `promptReceiptBgRetries += 1`，
 *    失败满 `PROMPT_RECEIPT_BG_MAX_RETRIES` 次打 `SFP-PROMPT-RECEIPT-BG-EXHAUSTED`，
 *    之后仍由「下次查询先同步全扫」兜底；
 * 4. `complete` **只在确实从 0 扫过时**才为 true（配 `scanFrom`），杜绝「假完整导致永不补扫」；
 * 5. `receipts.offset` 每条路径都推进到 `session.seq`，与宿主一致；
 * 6. 形状不认识 → 直接交给原实现（原语义、零风险）。
 *
 * @param {object} options - 安装参数。
 * @param {object | undefined} options.commands - `sessionController.commands`（SessionCommandController 实例）。
 * @param {object | undefined} options.logger - 插件 logger（用户可见警告通道）。
 * @param {(line: string) => void} options.diag - 诊断输出。
 * @returns {() => void} 还原函数。
 */
export function installPromptReceiptFastPath({ commands, controller, logger, diag: log }) {
  /** 被接管的 proto → 原方法（支持两份实现各自一份原型）。 */
  const originalByProto = new WeakMap()

  /**
   * 取 `receiver` 所在原型上被我们替换掉的原实现。
   * 形状不认识时包装要交回原实现，绝不能猜。
   *
   * @param {object} receiver - `hasPromptRequest` 的 `this`。
   * @returns {Function} 原方法。
   */
  function originalOf(receiver) {
    const owner = promptOwnerOf(receiver, 'hasPromptRequest')
    const original = owner === undefined ? undefined : originalByProto.get(owner)
    if (typeof original !== 'function') {
      throw new Error( //#FSP:08153
        '[session-firstpaint index.js prompt-receipt] hasPromptRequest 原实现不可用'
        + '（实例的原型不在接管表里）：拒绝猜测原语义',
      )
    }
    return original
  }

  /**
   * 后台补全扫（安全网：只在**同步权威全扫抛错**后调度；失败可重试，有上限）。
   *
   * @param {object} session - 会话。
   * @param {object} receipts - 该会话的收据。
   * @param {string} requestId - 触发本次后台扫的 rpcId。
   * @returns {void}
   */
  function scheduleBackgroundFullScan(session, receipts, requestId) {
    if (receipts.bgScheduled === true) return
    const retries = receipts.bgRetries ?? 0
    if (retries >= PROMPT_RECEIPT_BG_MAX_RETRIES) {
      if (receipts.bgExhaustedLogged !== true) {
        receipts.bgExhaustedLogged = true
        const sessionId = typeof session.id === 'string' ? session.id : String(session.id)
        // 不带位移码：`log()` 不是 `diag` 锚点（不在 `DIAG_CALLEES` 里），消息不写码；原因码已足够定位。
        log(`${PROMPT_RECEIPT_BG_EXHAUSTED} id=${sessionId} retries=${retries}`)
      }
      return
    }
    receipts.bgScheduled = true
    promptReceiptStats.backgroundScans += 1
    setImmediate(() => {
      try {
        const track = { requestId, seq: undefined }
        const clean = scanPromptReceipts(session, receipts, 0, track)
        if (clean) {
          receipts.scanFrom = 0
          receipts.offset = session.seq
          receipts.complete = true
        } else {
          // 惰性 payload 抛错（码已由 scanPromptReceipts 打过）：收据不完整，留待重扫。
          receipts.complete = false
          receipts.bgScheduled = false
        }
        if (track.seq !== undefined) {
          promptReceiptStats.lateHits += 1
          const sessionId = typeof session.id === 'string' ? session.id : String(session.id)
          // 不带位移码：`log()` 不是 `diag` 锚点（不在 `DIAG_CALLEES` 里），消息不写码；原因码已足够定位。
          log(`${PROMPT_RECEIPT_LATE_HIT} id=${sessionId} rpcId=${requestId} seq=${track.seq}`)
          logger?.warn?.(
            `[session-firstpaint] prompt receipt late hit: rpcId=${requestId} was accepted`
            + ` before the authoritative scan completed (id=${sessionId}, seq=${track.seq}).`,
          )
        }
      } catch (error) {
        // 失败必须可重试：复位调度标记 + 记重试次数（绝不静默）。
        receipts.bgScheduled = false
        receipts.bgRetries = (receipts.bgRetries ?? 0) + 1
        receipts.complete = false
        promptReceiptStats.bgFailures += 1
        promptReceiptStats.promptReceiptBgRetries += 1
        const msg = String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 200)
        // 不带位移码：`log()` 不是 `diag` 锚点（不在 `DIAG_CALLEES` 里），消息不写码；原因码已足够定位。
        log(`${PROMPT_RECEIPT_BG_FAILED} reason=${msg} retries=${receipts.bgRetries}`)
      }
    })
  }

  function hasPromptRequest(session, requestId) {
    const receiptsMap = this?.promptReceipts
    // 形状不认识就交回原实现（原语义、零风险）。
    if (!(receiptsMap instanceof WeakMap)
      || session === null || typeof session !== 'object'
      || typeof requestId !== 'string'
      || typeof session.snapshotEvents !== 'function'
      || typeof session.seq !== 'number') {
      return originalOf(this).call(this, session, requestId)
    }
    let receipts = receiptsMap.get(session)
    if (receipts === undefined) {
      receipts = {
        offset: 0,
        messages: new Set(),
        requests: new Set(),
        // 新收据**必须**先做一次权威全扫；`complete` 只在确实从 0 扫过时才置 true。
        complete: false,
        scanFrom: undefined,
        bgScheduled: false,
        bgRetries: 0,
        bgExhaustedLogged: false,
      }
      receiptsMap.set(session, receipts)
    } else if (receipts.complete === undefined) {
      // 宿主自己建的收据：它从 0 扫过 → 视为完整（不变量：complete ⇒ scanFrom === 0）。
      receipts.complete = true
      receipts.scanFrom = 0
    }
    // ---- ① 收据不完整：同步做一次权威全扫（每会话一次代价，答案与宿主逐例一致）----
    if (receipts.complete !== true) {
      let clean
      try {
        clean = scanPromptReceipts(session, receipts, 0)
      } catch (error) {
        // 全扫失败：调度后台重试（有上限），错误上抛 —— 绝不返回可疑 false。
        scheduleBackgroundFullScan(session, receipts, requestId)
        throw error //#FSP:093BE
      }
      if (clean) {
        receipts.scanFrom = 0
        receipts.offset = session.seq
        receipts.complete = true
        promptReceiptStats.promptReceiptFullScans += 1
      } else {
        // 惰性 payload 抛错（已跳过该事件并打码）：收据**不完整**，下次查询重扫。
        receipts.complete = false
        receipts.offset = session.seq
      }
      if (receipts.requests.has(requestId)) return true
      return false
    }
    // ---- ② 收据完整：只增量扫新追加的事件（[offset, seq)），答案可信 ----
    if (receipts.offset !== session.seq) {
      const clean = scanPromptReceipts(session, receipts, receipts.offset)
      if (clean) {
        receipts.offset = session.seq
      } else {
        // 增量扫遇到惰性抛错：收据不再可信，强制下次查询走权威全扫。
        receipts.complete = false
      }
    }
    if (receipts.requests.has(requestId)) {
      promptReceiptStats.promptReceiptFastHits += 1
      return true
    }
    return false
  }

  // ---- 装到**两份实现**上：`sessionController`（index.js:952）与 `commands`（commands.js:380）----
  // 宿主在 `dsh-api-session-controller/lib/index.js:891/916/925/942` 用的是 SessionController 那份，
  // `commands.js:305/332/344/366` 用的是 commands 那份；只接一份会漏掉另一份的全扫。
  const installed = []
  for (const [which, target] of [['controller', controller], ['commands', commands]]) {
    const proto = promptOwnerOf(target, 'hasPromptRequest')
    if (proto === undefined) {
      if (!promptReceiptMissingLogged.has(which)) {
        promptReceiptMissingLogged.add(which)
        // 不带位移码：`log()` 不是 `diag` 锚点（不在 `DIAG_CALLEES` 里），消息不写码；原因码已足够定位。
        log(`${PROMPT_RECEIPT_CONTROLLER_MISSING} which=${which}`)
      }
      continue
    }
    if (proto.hasPromptRequest === hasPromptRequest) continue // 同一原型被两个 target 共享：只装一次
    const original = proto.hasPromptRequest
    originalByProto.set(proto, original)
    Object.defineProperty(proto, 'hasPromptRequest', {
      value: hasPromptRequest, writable: true, configurable: true, enumerable: false,
    })
    installed.push({ which, proto, original })
    log(`PROMPT-RECEIPT-ARMED which=${which} hasPromptRequest（首查权威全扫 + 增量快扫）`)
  }
  if (installed.length === 0) {
    log('PROMPT-RECEIPT-SKIP hasPromptRequest-not-found')
    return () => {}
  }

  return () => {
    for (const { proto, original } of installed) {
      if (proto.hasPromptRequest === hasPromptRequest) {
        Object.defineProperty(proto, 'hasPromptRequest', {
          value: original, writable: true, configurable: true, enumerable: false,
        })
      }
      originalByProto.delete(proto)
    }
    log(`PROMPT-RECEIPT stopped which=${installed.map((item) => item.which).join(',')}`)
  }
}

// window-core 的 seam 导出可能随并行修改短暂消失（原为 named export）。用 namespace import
// 保证 index.js 始终可加载；缺失时写盘守卫仍按“壳不伪造”fail-closed，绝不静默。
import * as windowedLogModule from './lib/windowed-log.js'
const { installWindowedLog, registerSessionDataClasses } = windowedLogModule
const materializeShellEventsForWrite = windowedLogModule.materializeShellEventsForWrite
const resolveRealEventForWrite = windowedLogModule.resolveRealEventForWrite
/** 数据面类注册的**唯一原因码**（取不到类时只打一行，绝不抛）。 */
const DATA_CLASSES_UNAVAILABLE = 'SFP-DATA-CLASSES-UNAVAILABLE'

/**
 * C6：registerDataClassesOnce 的**尝试次数上限**（含首次）。
 *
 * 3 次足够覆盖「apply 早于宿主 session-data 就绪」的时序差；再多就是无意义重试。
 * 这里不挂定时器：重试时机由调用方决定，安装段不新增任何周期任务（红线 2）。
 */
const DATA_CLASSES_MAX_ATTEMPTS = 3

/** 数据面类注册状态（**只跑一次**；热重载后由 Symbol 表沿用同一份判断）。 */
const DATA_CLASSES_KEY = Symbol.for('dsh.sessionFirstpaint.dataClassesReg')

function dataClassesState() {
  let state = globalThis[DATA_CLASSES_KEY]
  if (state === undefined || state === null || typeof state !== 'object') {
    state = { attempts: 0, retries: 0, registered: false, reason: 'not-attempted' }
    globalThis[DATA_CLASSES_KEY] = state
  }
  return state;
}

/**
 * B1（2026-12-14）：把宿主 `dsh-session-data` 的 `ArraySessionData` / `ReadonlyArraySessionData`
 * 交给 `lib/windowed-log.js` 的 `registerSessionDataClasses`（数据面惰性视图补丁）。
 *
 * ## 为什么必须在载体侧接线
 *
 * 该补丁按**类身份**判定「这个对象是不是我该接管的数组数据面」。类只在宿主包里，
 * 插件不持有它们 —— 不注入则补丁只能 fail-open（形同没装）。
 *
 * ## 取源：与 {@link probeHostSymbols030} 同一条已真机验证的 asar-require 通道
 *
 * 0.3.0 是 `app.asar` 打包形态（裸 `<resources>/app/dsh/node_modules` 已不存在），
 * 唯一可行写法是 base 指向 **asar 内的 `dsh/package.json`**，再由 Electron 的 asar
 * 加载器解析。未打包形态补一条 `<resources>/app/dsh/package.json`。
 *
 * ## 取不到只留码、绝不抛
 *
 * 安装期抛会把整个插件装载变成异常（连首屏都不装）。取不到类只是「数据面补丁不生效」，
 * 属可降级：打一行 `SFP-DATA-CLASSES-UNAVAILABLE`（带原因）后继续。
 *
 * ## 只跑一次、不进热路径
 *
 * 只在 `apply()` 的安装段调用一次；`registerSessionDataClasses` 内部只存引用，
 * 之后每次判定都是常数时间比较。
 *
 * @param {(line: string) => void} diagFn - 诊断出口。
 * @returns {boolean} 是否注册成功。
 */
function registerDataClassesOnce(diagFn) {
  const state = dataClassesState();
  // C6（2026-12-14）：**首次失败不再永久放弃**。早先 attempts > 0 就直接返回，
  // 若 apply 时宿主类还没就绪，数据面惰性视图**永久不装**（只剩一行 SKIP 码）。
  // 现在：成功即定格（registered=true 后永不重试）；失败最多尝试 DATA_CLASSES_MAX_ATTEMPTS 次，
  // 由调用方决定何时再来一次（这里**不自挂定时器** —— 安装段不新增任何周期任务）。
  if (state.registered === true) return true;
  if (state.attempts >= DATA_CLASSES_MAX_ATTEMPTS) return false;
  state.attempts += 1;
  if (state.attempts > 1) state.retries += 1;
  if (typeof registerSessionDataClasses !== 'function') {
    state.reason = 'windowed-log-exports-no-registerSessionDataClasses';
    diagFn(DATA_CLASSES_UNAVAILABLE + ' registered=no reason=' + state.reason
      + ' at=index.js:registerDataClassesOnce（插件侧无注册入口 → 数据面补丁 fail-open）');
    return false;
  }
  // 与 probeHostSymbols030 共用同一套宿主根候选（app.asar / execPath / argv /
  // DSH_INSTALL_DIR / 离线测试覆盖）—— 之前这里只认 resourcesPath + execPath，
  // 纯 Node 离线进程一个都不中 → 数据面补丁整条 fail-open。
  const anchors = hostDshRootCandidates().map((root) => root + '/package.json');
  /** 试一个已 require 到的 dsh-session-data 模块；成功即注册并返回 true。 */
  const registerFrom = (mod) => {
    const ArraySessionData = mod?.ArraySessionData;
    const ReadonlyArraySessionData = mod?.ReadonlyArraySessionData;
    if (typeof ArraySessionData !== 'function' || typeof ReadonlyArraySessionData !== 'function') {
      state.reason = 'dsh-session-data-lacks-classes';
      return false;
    }
    try {
      registerSessionDataClasses({ ArraySessionData, ReadonlyArraySessionData });
      state.registered = true;
      state.reason = 'ok';
      diagFn(DATA_CLASSES_UNAVAILABLE + ' registered=yes at=index.js:registerDataClassesOnce');
      return true;
    } catch (error) {
      state.reason = 'register-threw:' + String(error?.message ?? error).slice(0, 120);
      return false;
    }
  };
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      if (registerFrom(req('@deepseek-ai/dsh-session-data'))) return true;
    } catch { /* 下一个候选 */ }
  }
  // 边缘布局：DSH_FIRSTPAINT_HOST_MODULES 直接指到 @deepseek-ai 目录（不在 node_modules 下）→
  // 没有可推导的 dsh 根，但可以按绝对路径 require 该目录里的包。
  for (const dir of hostModulesDirCandidates()) {
    if (dir.endsWith('/node_modules/@deepseek-ai')) continue
    try {
      const req = createRequire(dir + '/dsh-session-data/package.json');
      if (registerFrom(req(dir + '/dsh-session-data'))) return true;
    } catch { /* 下一个候选 */ }
  }
  diagFn(DATA_CLASSES_UNAVAILABLE + ' registered=no reason=' + (state.reason === 'not-attempted' ? 'no-anchor-matched' : state.reason)
    + ' at=index.js:registerDataClassesOnce（取不到 dsh-session-data 的类 → 数据面补丁 fail-open）');
  return false;
}

import { createRangeReader } from './lib/range-reader.js'


export const name = 'session-firstpaint'

/** 需要等待这些服务就绪后再打补丁。 */
export const inject = [
  'sessionController',
  'sessions',
  'sessionPersistence',
  'sessionQuery',
  'workspaceRegistry',
  // 首屏快照要带 projections（整份会话的 sessionStats 等），
  // 否则客户端没有基线，只能按已加载窗口折叠——实测一份 99 轮的会话
  // 在状态栏只显示 2 轮（窗口内 3 轮被折成了 2 轮）。
  'sessionProjectionCache',
]

/** 未安装预缓存时的空实现，保证 follow 分支不必判空。 */
const NULL_PREFETCH = {
  lookup: () => undefined,
  drop: () => {},
  stop: () => {},
  stats: () => ({ hits: 0, misses: 0, built: 0, entries: 0, usedBytes: 0 }),
}

/**
 * 从投影缓存取该会话的 client-visible 投影基线（零 I/O，读内存里的落盘记录）。
 *
 * 首屏窗口只含最近几轮事件；快照若不带 projections，客户端就只能按已加载窗口
 * 折叠，于是状态栏把整份 99 轮的会话显示成 2 轮。这里把缓存里的 `sessionStats`
 * 等值连同它的 `asOfSeq` 一起交给客户端，后续事件在其上继续推进。
 *
 * @param {object} ctx - 插件上下文。
 * @param {object} header - 会话 header（身份见证：id / createdAt / cwd / isSeeded）。
 * @param {string[] | undefined} keys - 只取需要的投影键，undefined 表示全部。
 * @returns {{asOfSeq: number, values: object} | undefined} 无可用记录时为 undefined。
 */
function cachedProjectionBlock(ctx, header, keys) {
  const cache = ctx.sessionProjectionCache
  if (cache === undefined || typeof cache.cachedSnapshot !== 'function') return undefined
  try {
    const block = cache.cachedSnapshot(header, keys)
    if (block === null || typeof block !== 'object') return undefined
    if (typeof block.values !== 'object' || block.values === null) return undefined
    if (Object.keys(block.values).length === 0) return undefined
    if (!Number.isFinite(block.asOfSeq)) return undefined
    return { asOfSeq: block.asOfSeq, values: block.values }
  } catch (error) {
    // 投影缓存读取失败 → 首屏快照静默缺 `projections`：客户端只能按已加载窗口折叠，
    // 99 轮的会话在状态栏显示成 2 轮（**错数据**，且与"缓存本来就没记录"同形）。
    noteSuppressed('index.projection-cache', error, diag)
    return undefined
  }
}

/** 打补丁标记，避免热重载时重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.patched')

/**
 * #9.2（2026-12-13）：**外层** window-skeleton-write-guard 的安装标记（挂在它挂载的那个原型上）。
 *
 * 与 `PATCHED`（`follow` 用）分开：同一个 Symbol 会被两条补丁互相覆盖，
 * 而这里的键必须能被 `write-guard.js` 的 `PATCHED`（Symbol.for('dsh.sessionFirstpaint.writeGuard')）
 * 区分开——两侧各记各的，谁包谁一目了然。
 */
const WINDOW_WRITE_GUARD_PATCHED = Symbol.for('dsh.sessionFirstpaint.windowWriteGuard')

/**
 * W16（2026-12-14）：**层标记**，挂在**包装函数自己**身上（不是原型的 Symbol 上）。
 *
 * 原型上的 `WINDOW_WRITE_GUARD_PATCHED` 只有一个槽，新一层装上就把旧一层的记录覆盖掉，
 * 于是旧层的 `outerDispose` 看到 `proto.persistBatch !== 本层包装` 只能记
 * `skipped++` —— 「被新外层正常包住」（LIFO 清理时必然发生）与「真的掉链」
 * （别人替换/flush 掉了本层却没有再包）**完全同形**，热重载排查时分不出是哪一种。
 *
 * 现在每层把自己的身份写到**它自己的包装函数**上：dispose 时顺着
 * `proto.persistBatch[LAYER].inner` 往下走，只要在链条里找到自己，就判定
 * 「被包住」（正常）；找不到才是「掉链」（真异常）。两条都各有唯一码。
 */
const LAYER = Symbol.for('dsh.sessionFirstpaint.writeGuardLayer')
/**
 * 旧键兼容（历史 write-guard 版本用它写 boolean）：读侧识别，保证 HMR 期间
 * 「旧内层（legacy 标记）+ 新外层」也能被判为链上的一层，不误报 DETACH-LOST。
 */
const LEGACY_LAYER = Symbol.for('dsh.sessionFirstpaint.writeGuard.layer')

/** 安装序号（**仅诊断用**：区分「哪一层」时不必看时间戳）。 */
let installSeq = 0

/**
 * W16：某个实现在**当前链条**里吗？（从 `live` 起沿 `LAYER.inner` 往下走）。
 *
 * @param {unknown} live - `proto.persistBatch` / `proto.materialize` 的当前值。
 * @param {Function} target - 要找的自己那一层。
 * @returns {boolean} 是否在链条里。
 */
function layerChainContains(live, target) {
  if (typeof live !== 'function') return false
  const seen = new Set()
  let cursor = live
  while (typeof cursor === 'function' && !seen.has(cursor)) {
    if (cursor === target) return true
    seen.add(cursor)
    // canonical（对象，带 inner）优先；legacy 键用于 HMR 期间旧版本内层。
    const mark = Object.getOwnPropertyDescriptor(cursor, LAYER)?.value
      ?? Object.getOwnPropertyDescriptor(cursor, LEGACY_LAYER)?.value
    cursor = typeof mark === 'object' && mark !== null ? mark.inner : undefined
  }
  return false
}

/**
 * 首屏目标宽度（消息条数 / 轮数）的**唯一来源**已下移到 `lib/prefetch.js` 的
 * `coldOpenWindowOf` —— 预取与冷开必须同一口径，否则「先预热再冷开」会静默少消息
 * （2026-12-13，R3）。这里只保留给爆发汇总行用的**初始展示**值，不再参与任何窗口计算。
 * `DEFAULT_TURN_WINDOW` 已由 `resolveTurnWindow` → `coldOpenWindowOf` 取代。
 */
const DEFAULT_MAX_MESSAGES = 50

/**
 * 一轮太小的判定阈值（消息条数）。
 * 3 轮加起来不足这个数时，再往前多吃一轮（最多到 {@link DEFAULT_TURN_MAX}）。
 *
 * 取 20 的依据：实测 17 个会话里 3 轮消息数中位 74，最小的几个是 9/11/11/19。
 * 设 6 时一个都不触发（形同虚设），设 20 时恰好补上那 4 个太短的会话。
 */
const DEFAULT_TURN_MIN_MESSAGES = 20

/** 「轮次不够就多吃一轮」的上限。 */
const DEFAULT_TURN_MAX = 4

/**
 * 客户端 `HISTORY_PAGE_OPTIONS.maxMessages` 的取值。
 * 客户端没显式给 maxMessages 时按它算，才能判断是否真的需要收窄。
 */
const DEFAULT_CLIENT_MAX_MESSAGES = 500

/** 诊断日志：固定文件，方便直接看首屏到底花了多久。 */
function diagPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'session-firstpaint.log')
}

/**
 * 会话日志根目录（`<DSH_HOME>/sessions`）。
 *
 * 写盘防护与区间读取都必须用它：`range-reader` 靠这个根定位
 * `<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd`。
 *
 * ## 为什么不传会出事（persistence 实测 R0）
 *
 * `installWriteGuard` 曾经**没传** `sessionsRoot`，于是它内部 `createRangeReader`
 * 退回默认值；一旦 `DSH_HOME` 被覆盖，每次回盘都是 `RANGE-MISS` →
 * 骨架一律补不到 → 整批被拒/被丢。丢弃会造成 seq 空洞、会话永久不可读。
 *
 * 与 `diagPath()` 用同一套 home 解析，保证日志和会话在同一棵树下。
 */
function sessionsRootPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 解析「会话日志根目录」。
 *
 * ## 优先用宿主自己报的根（PR #4 诉求 7）
 *
 * `sessionPersistence.root` 是宿主真正的落盘根，满足三种本插件猜不到的场景：
 *   - 隔离 `DSH_HOME`（测试/多实例）：环境变量与本插件进程可能不是同一套；
 *   - 自定义数据目录（宿主配置里改过路径）；
 *   - 宿主内部把 root 归一化过（相对路径 / 大小写 / 符号链接）。
 *
 * 猜错的后果不是「慢」而是「补不到正文」：`range-reader` 只认
 * `<root>/<workspace>/<id>/session.v4.jsonl.zstd`，根错了就是一片
 * `RANGE-MISS`，界面永久空白，写盘防护还会因此整批拒绝。
 *
 * 顺序：`config.sessionsRoot`（显式覆盖，留给测试/排障）→ 宿主 root →
 * 本插件按 `DSH_HOME` 推导（与诊断日志同一套解析，保证同树）。
 *
 * @param {object} ctx - 插件上下文。
 * @param {object | undefined} config - 插件配置。
 * @returns {string} 会话根目录。
 */
function resolveSessionsRoot(ctx, config) {
  if (typeof config?.sessionsRoot === 'string' && config.sessionsRoot !== '') return config.sessionsRoot
  let hostRoot
  try {
    hostRoot = ctx?.sessionPersistence?.root
  } catch (error) {
    // 会话根探测失败 → 静默退化到**自推导**路径（`sessionsRootPath()`）。两棵树
    // 不一致时，所有回盘 `rangeReader` 都是 MISS → 骨架补不回正文 → 整批拒写/空白，
    // 而表面症状只是"补不到"，看不出根目录猜错了。
    noteSuppressed('index.sessions-root', error, diag)
    hostRoot = undefined
  }
  if (typeof hostRoot === 'string' && hostRoot !== '') return hostRoot
  return sessionsRootPath()
}

/**
 * 全局唯一区间读取器挂在插件上下文上的键名。
 *
 * 放在上下文里而不是只做模块级变量：`apply()` 每次被调用（测试/热重载）
 * 都带自己的 `sessionsRoot`/`diag`，模块级单例会让后一次 apply 复用前一次的
 * 旧根目录（表现为一片 `RANGE-MISS`）。按上下文缓存则「一次 apply = 一个实例」，
 * 同一次 apply 里所有安装点拿到**同一个引用**。
 */
const RANGE_READER_KEY = '__firstpaintRangeReader'

/**
 * 共享读取器最多保留多少份会话帧索引。
 *
 * 取 **1** 的依据（真机内存证据）：每个缓存项持有一份**整份压缩日志字节**
 * （75 MB 文件 ≈ 65 MB 驻留）+ 帧表；旧值 4 等于最多同时驻留 4 份（约 260 MB）。
 * 只留当前会话那一份，切换会话时靠重读文件重建（建索引约 16–30 ms，可接受）。
 */
const RANGE_READER_MAX_CACHED_INDEXES = 1

/**
 * 取（必要时创建）**本插件唯一**的区间读取器。
 *
 * ## 为什么必须唯一（本次改动的根因）
 *
 * 早先 `index.js` / `lib/surface-body.js` / `lib/write-guard.js` /
 * `lib/query-fast.js` **各自** `createRangeReader()` 一次 = 4 个实例。
 * 每个实例有独立的 `indexCache`，每个缓存项又持有整份压缩日志字节
 * （真机 75 MB 文件 ≈ 65 MB 驻留）+ frames：最坏情况白占 260 MB，
 * 是 node 侧峰值 1,522.9 MB 的最大嫌疑之一。
 *
 * 现在只在 `apply()` 里建一次，另外三处改为**注入**（不再自建）。
 *
 * @param {object} ctx - 插件上下文（缓存键挂在它上面）。
 * @param {string} sessionsRoot - 会话日志根目录（只影响新建的那个实例）。
 * @param {(line: string) => void} diag - 诊断输出。
 * @returns {(session: object, from: number, to: number, options?: object) => object[] | undefined}
 *   区间读取函数。
 */
function sharedRangeReader(ctx, sessionsRoot, diag) {
  const cached = ctx?.[RANGE_READER_KEY]
  if (typeof cached === 'function') return cached
  const reader = createRangeReader({
    sessionsRoot,
    diag,
    maxCachedIndexes: RANGE_READER_MAX_CACHED_INDEXES,
  })
  try {
    Object.defineProperty(ctx, RANGE_READER_KEY, {
      value: reader,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  } catch {
    // 上下文不可写（冻结 / 只读代理）时不必失败：本次 apply 内所有安装点
    // 用的是同一个局部引用，唯一性仍然成立。
  }
  return reader
}

/**
 * 诊断日志缓冲：**绝不**在关键路径上做同步文件 I/O。
 *
 * 旧实现每行都 `statSync` + `appendFileSync`：前者是同步 syscall，
 * 后者在 Windows 上还要拿文件锁。冷开时一屏写 5～6 行，正好落在
 * 主线程最忙的窗口里，反而给点击延迟贡献了几十毫秒。
 * 改成攒在内存里、由 unref 的定时器每 250 ms 批量落盘一次。
 */
const diagBuffer = []
let diagFlushTimer = null
let diagBytesSinceRotate = 0

/**
 * 环形缓冲上限 / **保留头部**条数（D-R4 #1）。
 *
 * 失败风暴（一批写盘逐条 diag、或一次打开连续失败）时，旧实现
 * `splice(0, length - 512)` 会把**最早的行挤掉** —— 而失败根因恰恰通常就是第一条。
 * 现在保留**头部 32 行**（根因 / 首次失败）+ 尾部最近 480 行，只裁中间，并把
 * 被裁条数记到 `diagDropped`；下一次 flush 先写一行
 * `SFP-DIAG-BUFFER-DROPPED dropped=… kept=… head=…` 再写本批（见 `flushDiag`）。
 *
 * 为什么头部是 32：一次会话打开的关键阶段行（WINDOW / INDEX / FASTLOAD / …）
 * 一般 < 20 行，32 足够覆盖"第一段根因"，同时仍给尾部留 480 行窗口。
 */
const DIAG_BUFFER_MAX = 512
const DIAG_BUFFER_HEAD = 32

/** 溢出时被裁掉的条数（下一次 flush 出收据后归零）。 */
let diagDropped = 0

/** 关键码同步直写也失败（文件 + stderr 都不可用）的次数 —— 可见计数，不是静默。 */
let diagCriticalWriteFailures = 0

/**
 * 关键码：**绕过缓冲同步直写**（D-R4 #1）。
 *
 * `*-REFUSED` / `*-DENY` / `*-FAIL(ED)` / `*-MISS` 是"为什么失败"的唯一记录。
 * 它们不能依赖 250 ms 防抖 timer（进程崩了就没有下一次 flush），也不能被缓冲
 * 溢出裁掉。命中即同步落盘（先把已缓冲的行 flush 掉，保证文件里时间顺序不乱）。
 */
const CRITICAL_DIAG_RE = /-(?:REFUSE|REFUSED|DENY|FAIL|FAILED|MISS)\b/

/**
 * 把一段已格式化文本同步追加到日志文件；失败返回 `false`（绝不影响主流程）。
 *
 * @param {string} payload - 已带时间戳/换行的文本。
 * @returns {boolean} 是否写成功。
 */
function appendDiagSync(payload) {
  if (payload === '') return true
  try {
    const path = diagPath()
    appendFileSync(path, payload)
    diagBytesSinceRotate += payload.length
    // 轮转只在确实超过阈值时做一次，而不是每次写都 statSync。
    if (diagBytesSinceRotate > 512 * 1024) {
      diagBytesSinceRotate = 0
      try {
        if (statSync(path).size > 512 * 1024) renameSync(path, `${path}.1`)
      } catch {
        // 文件不存在：无需轮转。
      }
    }
    return true
  } catch {
    return false
  }
}

/** 把缓冲行一次性追加到日志文件；失败就丢掉这批，绝不影响主流程。 */
function flushDiag() {
  if (diagBuffer.length === 0 && diagDropped === 0) return
  // ## 溢出收据先于本批落盘（D-R4 #1）
  //
  // 时间顺序：被裁的行都属于「上一次 flush 之后」，所以收据放在本批**前面**
  // 正好说明"这批之前丢了 n 行"。带上 kept/head 让读日志的人知道缓冲窗口口径。
  let receipt = ''
  if (diagDropped > 0) {
    receipt = `${new Date().toISOString()} SFP-DIAG-BUFFER-DROPPED dropped=${diagDropped}`
      + ` kept=${DIAG_BUFFER_MAX} head=${DIAG_BUFFER_HEAD}\n`
    diagDropped = 0
  }
  const lines = diagBuffer.splice(0, diagBuffer.length).join('')
  appendDiagSync(receipt + lines)
}

/**
 * 近期业务事件轨迹：回答「卡顿时正在干什么」。
 *
 * heap 数字只能说明「涨了」，不能说明「谁在分配」。
 * 卡顿往往发生在一次长同步工作的中间，那时没有任何日志产出，
 * 所以要把**卡顿之前**最后几条业务日志留下来，附在 STALL 行上。
 *
 * 只保留最近 12 条、跳过 STALL/GC 自身（否则轨迹会被观测自己的输出淹没）。
 */
const trailRing = []
const TRAIL_MAX = 12

/** 记录一条业务事件（第一段标识即可，足够定位阶段）。 */
function noteTrail(label) {
  trailRing.push({ at: Date.now(), label })
  if (trailRing.length > TRAIL_MAX) trailRing.shift()
}

/**
 * 读出卡顿前的业务轨迹。
 *
 * @returns {Array<{at: string, label: string}>} 相对时刻 + 标签，最旧在前。
 */
function readTrail() {
  const now = Date.now()
  return trailRing.map(item => ({
    // 用「距今多久」表示：卡顿时刻往回数，比绝对时刻更好读。
    at: `-${Math.max(0, now - item.at)}ms`,
    label: item.label,
  }))
}

/** 同一时刻只允许一次 STALL 采样（避免长卡时连环采样自激）。 */
const stallSampleState = { busy: false }

/**
 * STALL 触发的一次性 CPU 采样，结果作为 `stack=…` 附到 STALL 行。
 *
 * 用 `lib/sample.js` 的**有界窗口**设计：默认 10ms 采样窗口 + 采完立即 stop。
 *
 * ## 代价（已实测，如实记录）
 *
 * 一次 `sampleOnce` 的主线程阻塞约 **45ms**（inspector 启停 + `Profiler.stop` 汇总，
 * 持久会话版本同样 ≈44ms），高于最初设想的 30ms。这不影响结论：
 * 它**只在 STALL 真的发生时触发**（不是热路径），一次 5,227ms 的卡顿付 45ms
 * 换到"谁占的主线程"的栈归因是划算的——**仅诊断用，不做任何业务决策**。
 *
 * @param {number} stallMs - 本次观测到的阻塞时长（只用做日志标签）。
 * @returns {Promise<string>} ` stack=<热点函数排行 | 原生调用者>`；采样不可用时为 ` stack=(none)`。
 */
async function sampleForStall(stallMs) {
  if (stallSampleState.busy) return ' stack=(busy)'
  stallSampleState.busy = true
  try {
    const lines = []
    await sampleOnce({
      diag: (line) => lines.push(line),
      label: `stall+${stallMs}ms`,
      // 有界窗口：10ms 足以抓住这段阻塞的热点；加上 inspector 启停，每次 STALL
      // 约 45ms 主线程开销（仅在 STALL 发生时付，仅诊断用，见上面的「代价」）。
      windowMs: 10,
    })
    const sampleLine = lines.find(line => line.startsWith('SAMPLE '))
    const callers = lines.filter(line => line.startsWith('CALLERS '))
    const top = sampleLine === undefined ? '' : (sampleLine.match(/\btop=(.*)$/u)?.[1] ?? '')
    const parts = []
    if (top !== '' && top !== 'none') parts.push(top)
    if (callers.length > 0) parts.push(callers.join(' '))
    return ` stack=${parts.length === 0 ? '(none)' : parts.join(' | ')}`
  } finally {
    stallSampleState.busy = false
  }
}

/**
 * 追加一行诊断。
 *
 * ## 关键码**同步直写**，其余进环形缓冲（D-R4 #1）
 *
 * 普通行走 250 ms 防抖批量落盘（避免关键路径同步 I/O）。但 `*-REFUSE(ED)` /
 * `*-DENY` / `*-FAIL(ED)` / `*-MISS` 是"为什么失败"的唯一记录：它们不能等 timer
 * （进程崩溃就没机会了），也不能被缓冲溢出裁掉 —— 命中即 `flushDiag()` 把此前
 * 的行落盘、再同步追加本行，保证文件里时间顺序不乱。
 *
 * ## 溢出不丢最早的行（D-R4 #1）
 *
 * 见 {@link DIAG_BUFFER_HEAD}：保留头部 + 尾部，只裁中间，裁掉的条数进
 * `diagDropped`，下一次 flush 出 `SFP-DIAG-BUFFER-DROPPED` 收据。
 *
 * @param {string} line - 诊断正文（不带时间戳）。
 * @returns {void}
 */
function diag(line) { //#FSP:10301
  // 观测自身的输出不进轨迹，否则会把自己淹没。
  if (!line.startsWith('STALL ') && !line.startsWith('GC ')) {
    const space = line.indexOf(' ')
    noteTrail(space < 0 ? line : line.slice(0, space))
  }
  const formatted = `${new Date().toISOString()} ${line}\n`
  if (CRITICAL_DIAG_RE.test(line)) {
    // 先把已缓冲的行落盘（否则本行会插在更早的行前面，时间顺序错乱）。
    flushDiag()
    if (appendDiagSync(formatted)) return
    // 文件都写不了（磁盘满 / 权限）：退到 stderr —— 关键码**绝不允许无声消失**。
    diagCriticalWriteFailures += 1
    try {
      process.stderr.write(formatted)
    } catch {
      // stderr 也不可用：已无任何记录通道，失败次数进 `diagCriticalWriteFailures`
      // （`diagBufferStatsOf()` 可读），不让这次丢失变成完全静默。
      diagCriticalWriteFailures += 1
    }
    return
  }
  diagBuffer.push(formatted)
  if (diagBuffer.length > DIAG_BUFFER_MAX) {
    // 保留头部 DIAG_BUFFER_HEAD 行 + 尾部，只裁中间；被裁条数记账。
    const excess = diagBuffer.length - DIAG_BUFFER_MAX
    diagBuffer.splice(DIAG_BUFFER_HEAD, excess)
    diagDropped += excess
  }
  if (diagFlushTimer !== null) return
  diagFlushTimer = setTimeout(() => {
    diagFlushTimer = null
    flushDiag()
  }, 250)
  if (typeof diagFlushTimer.unref === 'function') diagFlushTimer.unref()
}

/**
 * 离线探针缝：把一行送进**同一条** `diag` 通道（不经过插件上下文）。
 *
 * 存在的唯一理由：`diagBuffer` 的溢出/关键码语义必须能被离线探针**确定性地**
 * 压测（D-R4 验收 ①②）。运行时零调用点（`grep 'diagProbe('` 只命中 tools/）。
 *
 * @param {string} line - 诊断正文。
 * @returns {void}
 */
export function diagProbe(line) {
  diag(String(line)) //#FSP:10A5F
}

/**
 * 离线探针缝：立即落盘当前缓冲（等价于 250 ms 定时器那一次 flush）。
 *
 * @returns {void}
 */
export function flushDiagProbe() {
  if (diagFlushTimer !== null) {
    clearTimeout(diagFlushTimer)
    diagFlushTimer = null
  }
  flushDiag()
}

/**
 * 诊断缓冲计数快照（探针 / 线上排查用）。
 *
 * @returns {{ buffered: number, dropped: number, max: number, head: number, criticalWriteFailures: number }} 快照。
 */
export function diagBufferStatsOf() {
  return {
    buffered: diagBuffer.length,
    dropped: diagDropped,
    max: DIAG_BUFFER_MAX,
    head: DIAG_BUFFER_HEAD,
    criticalWriteFailures: diagCriticalWriteFailures,
  }
}

/** 卡顿采样间隔：比一帧略长，足以区分「正常调度」与「主线程被占」。 */
const LAG_SAMPLE_MS = 25

/** 一次冷开之后继续监测的时长，覆盖后台全量读跑完的整个过程。 */
const LAG_WINDOW_MS = 15000

/** 超过这个延迟才算一次卡顿。 */
const LAG_THRESHOLD_MS = 50

/** 最近一次冷开的起点；点击类操作把它当参考零点。 */
let coldOpen = { at: 0, sessionId: '' }

/** 正在运行的卡顿监测定时器；新的冷开会替换旧的。 */
let lagTimer = null

/**
 * 在冷开窗口内采样主线程卡顿。
 *
 * 原理：`setInterval(25ms)` 每次触发时，实际间隔与 25 ms 的差值就是
 * 事件循环被同步代码占住的时间。点击「发送」「终止」之所以会延迟，
 * 正是因为它们的 RPC 处理也要排在这条被占住的主线程后面。
 *
 * 只放一个定时器、只在冷开窗口内运行，对被测对象没有可测量影响。
 * @param {string} sessionId - 触发监测的会话。
 */
function startLagMonitor(sessionId) {
  stopLagMonitor()
  const startedAt = Date.now()
  let last = startedAt
  let samples = 0
  let maxLag = 0
  let overThreshold = 0
  let over200 = 0
  /** 最严重的若干次，按延迟降序保留。 */
  const worst = []

  lagTimer = setInterval(() => {
    const now = Date.now()
    const lag = now - last - LAG_SAMPLE_MS
    last = now
    samples += 1
    if (lag > maxLag) maxLag = lag
    if (lag > LAG_THRESHOLD_MS) {
      overThreshold += 1
      if (lag > 200) over200 += 1
      worst.push({ at: now - startedAt, lag })
      worst.sort((left, right) => right.lag - left.lag)
      if (worst.length > 8) worst.length = 8
    }
    if (now - startedAt >= LAG_WINDOW_MS) {
      stopLagMonitor()
      diag( //#FSP:1142E
        `LAG ${sessionId} samples=${samples} max=${maxLag}ms`
        + ` over50=${overThreshold} over200=${over200}`
        + ` worst=${worst.map(item => `+${item.at}:${item.lag}`).join(',') || 'none'}`,
      )
    }
  }, LAG_SAMPLE_MS)

  if (typeof lagTimer.unref === 'function') lagTimer.unref()
}

/** 停掉正在运行的卡顿监测。 */
function stopLagMonitor() {
  if (lagTimer !== null) {
    clearInterval(lagTimer)
    lagTimer = null
  }
}
/**
 * 插件卸载时的**一次性**清理（O-08，2026-12-13）。
 *
 * ## 为什么需要
 *
 * diagBuffer / diagFlushTimer / burstTimer / trailRing 都是**模块级**状态：
 * 插件卸载（热重载 / Disable）后，250 ms 的 diag flush 定时器与 2 s 的 burst 定时器
 * 仍会触发，把旧 fiber 攒下的诊断行继续追加进 diagBuffer、继续 append 到日志文件；
 * 新 fiber 与旧 fiber 共用同一组模块级变量，于是「谁在写」完全不可分辨，旧定时器还会拖住进程。
 * 早年只清了 lagTimer，其余三个漏了。
 *
 * ## 契约
 *
 * - **不丢已攒的诊断行**：先 flushDiag() 再清定时器（与 flushDiagProbe 同序）；
 * - 清 trailRing（只服务 STALL 轨迹，跨插件实例共享没有意义，且会跨代累积）；
 * - 清 burstTimer（一次浏览的汇总本就属于旧实例，卸载即结束）；
 * - 幂等：任何时刻重复调用都安全。
 *
 * @returns {void}
 */
function disposeDiagState() {
  if (diagFlushTimer !== null) {
    clearTimeout(diagFlushTimer)
    diagFlushTimer = null
  }
  try {
    flushDiag()
  } catch {
    /* 落盘失败不影响卸载 */
  }
  if (burstTimer !== null) {
    clearTimeout(burstTimer)
    burstTimer = null
  }
  trailRing.length = 0
  burst.windowStart = 0
}

/**
 * 从地址里取会话 id。只处理普通会话地址，子代理地址不拦截。
 * @param {object} address - `{ kind: 'session', sessionId }` 或子代理地址。
 * @returns {string | undefined} 普通会话 id，其它形态返回 undefined。
 */
function addressSessionId(address) {
  if (address === null || typeof address !== 'object') return undefined
  if (address.kind !== 'session') return undefined
  return typeof address.sessionId === 'string' ? address.sessionId : undefined
}

/**
 * 尝试尾部优先读取。
 *
 * 先查首屏预缓存：命中且 revision 一致时直接用，省掉整段尾部读
 * （线上实测 `read=100~1004ms`，只剩 `stat=12~184ms`）。
 * 未命中才走原来的「读文件尾部 + 解压窗口」。
 *
 * @param {object} ctx - 插件上下文。
 * @param {string} sessionId - 会话 id。
 * @param {function} log - 宿主日志。
 * @param {object | undefined} config - 插件配置。
 * @param {object} prefetch - 首屏预缓存接口。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @returns {Promise<object | undefined>} 首屏 snapshot 帧。
 */
//
// 导出只是**测试缝**（与 `vendorPrewarmOf` 同性质）：tail-read 的 `prefixComplete` 契约
// 只能在真实的「中段片」文件上验证，走完整 `apply` + 宿主 stat 太重；离线自测
// （tools/probe-prefetch-prefix.mjs）直接拿假 ctx 调它。
export async function tryTailFirst(ctx, sessionId, log, config, prefetch, signal) {
  const tStat = Date.now()
  let stat
  try {
    stat = await ctx.sessionPersistence.stat(sessionId)
  } catch (error) {
    log(`stat 失败，退回原实现：${String(error)}`)
    diag(`MISS stat-failed ${sessionId} ${String(error)}`) //#FSP:121D2
    return undefined
  }
  const statMs = Date.now() - tStat
  if (stat === undefined) {
    diag(`MISS no-stat ${sessionId}`) //#FSP:12273
    return undefined
  }
  // 只处理当前格式代的 zstd 产物；历史代与未压缩布局都退回。
  const location = stat.location
  if (location === undefined || typeof location.path !== 'string') return undefined
  if (!location.path.endsWith('.jsonl.zstd')) return undefined
  // 四项必填（会被原样拷进 snapshot.header 发给客户端）：缺/类型错就在这里显式抛，
  // 绝不把 undefined 送进渲染层；也避免为此白读一遍尾部。
  // 分级校验：id/version 硬性（缺了抛）；createdAt/isSeeded 软性（缺了降级、快照不发该键），
  // 绝不把 undefined 送进渲染层，也不因展示元数据缺失打死首屏。
  const headerFlags = validateFirstPaintHeader(sessionId, stat.header)

  // ---- 预缓存命中：尾部窗口已经在空闲时算好，直接用 ----
  const cachedEntry = prefetch.lookup(location.path)
  let cached = cachedEntry
  if (cached !== undefined) {
    // ## 交付判据（2026-12-13）：预取件能不能当**冷开首屏**直接用，只有一处判据 ——
    // `lib/prefetch.js` 的 `prefetchDeliverableOf`（前缀完整 / 标签版本 / 宽度 / 轮次策略）。
    //   - `prefixComplete !== true` ⇒ 中段片，**任何宽度下都不许当 opening**；
    //     `lookup()` 已经丢过一次旧版本条目，这里再守一道（条目可能被人手工塞过）。
    //   - 宽度/轮次与本次冷开目标不兼容 ⇒ 窄窗口直出会静默少消息（R3），必须退回现场读。
    const wants = coldOpenWindowOf(config)
    /**
     * R-4（2026-12-14）：把宿主 opening 的 `assistantStream.revision` 一并交给判据。
     *
     * ## 为什么早先是死判据
     *
     * `prefetchDeliverableOf` 的 `assistantRevision` 分支只在**消费方传了这个数**时才生效
     * （`prefetch.js:298`，不传则跳过）。这里原本只传了宽度，于是
     * `assistant-revision-mismatch` **永远不可达** —— 判据存在、日志里永远看不到。
     *
     * ## 基线为什么是 0
     *
     * 预取件构建时把 `assistantStream` 硬写成 `{ revision: PREFETCH_ASSISTANT_REVISION }`
     * = `{ revision: 0 }`（`lib/prefetch.js:631`），依据是宿主
     * `SessionAssistantStreamAccumulator.snapshot()`：**无实时 attempt 的冷会话**恒为
     * `{ revision: 0 }`（`assistant-stream.ts:39`）；冷开快照同样发 `{ revision: 0 }`
     * （本文件 `:1500`）。所以「宿主同一 opening 的 revision」在冷会话上就是 0，
     * 这里显式传入才让这条判据**真的可执行**：一旦宿主将来对冷会话给出非 0 基线
     * （或该会话确实有实时 attempt），预取件与现场 opening 的起点会差 1，
     * 直出就会让客户端的「严格 +1」增量校验整条流判失败 —— 此时判据应拒绝直出、
     * 退回现场读，由宿主自己的 opening 决定 revision。
     *
     * **代价**：零（同一个数字的比较，不新增任何读盘/拷贝）。
     */
    const COLD_OPEN_ASSISTANT_REVISION = 0
    const verdict = prefetchDeliverableOf(cached, {
      strict: true,
      ...wants,
      assistantRevision: COLD_OPEN_ASSISTANT_REVISION,
    })
    // 旧判据（首事件必须是 turn/start）只有在「对齐模式**且**窗口真的从轮首切」时才成立。
    // `alignToTurnStart` 在最近几轮里没有 `turn/start` 时会返回 undefined（窗口保持按条数截断），
    // 所以该门由 `alignsToTurnStart()` 打头：非对齐模式下它不再拦截（交付宽度仍由
    // `prefetchDeliverableOf` 与冷开同口径保证，不会少消息）。
    const wantsTurns = resolveTurnWindow(config) > 0
    const firstEvent = cached.records?.[0]
    const firstType = firstEvent?.event?.type ?? firstEvent?.type
    const alignedOk = !wantsTurns || firstType === 'turn/start' || !alignsToTurnStart()
    if (verdict.ok !== true) {
      // 不可交付：丢掉这条缓存（它既不能交付也不能留着占预算），走下面的现场尾部读。
      prefetch.drop(location.path)
      diag( //#FSP:132C9
        `HIT-CACHED-REJECT ${sessionId} reason=${verdict.reason}`
        + ` records=${cached.records?.length ?? '?'} cursor=${String(cached.cursor)}`
        + ` at=index.js:tryTailFirst`,
      )
    } else if (alignedOk) {
      // 预缓存快照若没带投影基线，用缓存补上：否则状态栏按窗口折叠，
      // 整份 99 轮的会话会显示成 2 轮。
      if (cached.projections === undefined) {
        const block = cachedProjectionBlock(ctx, stat.header)
        if (block !== undefined) cached = { ...cached, projections: block }
      }
      const totalMs = Date.now() - tStat
      log(`首屏命中预缓存：${cached.records.length} 条事件，cursor=${cached.cursor}，用时 ${totalMs} ms`)
      diag( //#FSP:135C0
        `HIT-CACHED ${sessionId} stat=${statMs}ms total=${totalMs}ms`
        + ` records=${cached.records.length} cursor=${cached.cursor}`
        + ` proj=${cached.projections === undefined ? 'no' : 'yes'}`,
      )
      return cached
    } else {
      diag( //#FSP:136D4
        `HIT-CACHED-UNALIGNED ${sessionId} first=${firstType}`
        + ` records=${cached.records.length}`,
      )
      prefetch.drop(location.path)
    }
  }

  // 只读文件尾部，不整份载入：紧随其后的原实现还要把整份日志读一遍，
  // 这里也整份读会让一次冷开的磁盘读翻倍。
  const tRead = Date.now()
  let tail
  try {
    tail = await readTailEventsFromFile({
      path: location.path,
      maxMessages: resolveMaxMessages(config),
      turnWindow: resolveTurnWindow(config),
      turnMinMessages: resolveTurnMinMessages(config),
      turnMaxTurns: resolveTurnMax(config),
      signal,
    })
  } catch (error) {
    if (signal?.aborted === true) return undefined
    log(`尾部读取失败，退回原实现：${String(error)}`)
    diag(`MISS read-failed ${sessionId} ${String(error)}`) //#FSP:13A05
    return undefined
  }
  const readMs = Date.now() - tRead
  if (tail === undefined) {
    log('尾部解析未得到连续窗口，退回原实现')
    diag(`MISS tail-failed ${sessionId}`) //#FSP:13AE5
    return undefined
  }
  // ---- 前缀完整性门（2026-12-13）：中段片不得当 opening 交付 ----
  //
  // `thx-write` 的 `prefixComplete` 契约见 lib/tail-read.js：只有 `true` 才是
  // 「从 seq 0 起的合法前缀」，否则 `partialFrom = first` 说明 `[0, partialFrom)` 缺失。
  // 处理方式：**不交付中段片**，把 `partialFrom` 透传给上层（`tryTailFirst` 返回 undefined ⇒
  // follow 走宿主原实现，宿主自己会给出真正的 seq 0 起的前缀）。给一条可机读诊断收据，
  // 绝不"看起来像前缀、其实从中间开始"。
  //
  // ## 与宿主 opening 同一形态：窗口起点必须能被宿主这一帧「合法表达」
  //
  // 宿主 opening（`SessionController.follow` 的 page）永远是**从 seq 0 起的连续前缀**，
  // `cursor` 只是末条 seq（`history/controller.ts` 的 `paginate(events, beforeSeq=undefined)`
  // 从 0 切）。客户端据此把 `records[0].seq` 当成窗口的起点。
  //
  // 所以替换这份 opening 的窗口必须满足其中之一：
  //   1. 从 seq 0 起（`prefixComplete === true`，或窗口首条 seq 为 0）——真前缀；或
  //   2. 本帧是**对齐模式**（`turnWindow > 0`）下的「整轮窗口」：冷开与命中预取走的是
  //      同一套参数、同一份内容（`prefetchDeliverableOf` 已保证），这种窗口从
  //      `turn/start` 起、到 `cursor` 止，客户端靠 `hasMore` + `loadOlder`（`beforeSeq`）
  //      向前补齐，与宿主 opening 的形状不同但**是本插件自 0.5.x 起的既定交付形态**。
  //
  // 其余情况（非对齐模式下的中段片）既不是前缀、也不是整轮窗口 => **不交付**，
  // 退回宿主原实现（它会给出真正的 seq 0 起前缀）。诊断收据可机读：
  // `MISS tail-partial partialFrom=… cursor=…`。
  const firstSeq = typeof tail.events?.[0]?.seq === 'number' ? tail.events[0].seq : undefined
  const alignedDelivery = resolveTurnWindow(config) > 0
  const prefixOk = tail.prefixComplete === true || firstSeq === 0
  if (!prefixOk && !alignedDelivery) {
    const partialFrom = typeof tail.partialFrom === 'number' ? tail.partialFrom : firstSeq
    log(`尾部窗口既非完整前缀、也非整轮窗口（partialFrom=${String(partialFrom)}），退回原实现`)
    diag( //#FSP:1444D
      `MISS tail-partial ${sessionId} partialFrom=${String(partialFrom ?? '?')}`
      + ` cursor=${String(tail.cursor)} events=${tail.events.length}`
      + ` at=index.js:tryTailFirst`,
    )
    return undefined
  }
  const totalMs = statMs + readMs

  const header = stat.header
  // 上面已分级校验过（validateFirstPaintHeader）；这里只取用。
  // 整份会话的投影基线（sessionStats 等）：不带它，客户端只能按窗口折叠，
  // 99 轮的会话会在状态栏显示成 2 轮。
  const projections = cachedProjectionBlock(ctx, header)
  const snapshot = {
    type: 'snapshot',
    header: {
      version: header.version,
      id: header.id,
      // 展示元数据：软校验失败时**留空（不发该键）**，绝不把 undefined 发下去。
      ...headerFlags.createdAtOk ? { createdAt: header.createdAt } : {},
      ...headerFlags.isSeededOk ? { isSeeded: header.isSeeded } : {},
      ...header.cwd === undefined ? {} : { cwd: header.cwd },
      ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
      ...header.origin === undefined ? {} : { origin: header.origin },
      ...header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth },
      ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
    },
    cursor: tail.cursor,
    records: tail.events.map(event => ({ type: 'event', event })),
    hasMore: tail.hasMore,
    // 冷会话没有活跃的 assistant 尝试；客户端要求这个字段存在。
    assistantStream: { revision: 0 },
    // 带上投影缓存里的整份会话统计。取不到（无缓存记录/身份不符）时才省略，
    // 那时客户端会退回按窗口折叠——这是旧的、会少报轮次的退化路径。
    ...projections === undefined ? {} : { projections },
  }
  log(`首屏命中：${tail.events.length} 条事件（${tail.messages} 条消息 / ${tail.turns} 轮），cursor=${tail.cursor}，解码 ${tail.decodedFrames}/${tail.frames} 帧，只读 ${(tail.bytesRead / 1048576).toFixed(2)} MB，用时 ${totalMs} ms`)
  diag( //#FSP:14CB5
    `HIT ${sessionId} bytesRead=${(tail.bytesRead / 1048576).toFixed(2)}MB`
    + ` window=${(tail.windowBytes / 1048576).toFixed(2)}MB fromStart=${tail.fromFileStart}`
    + ` stat=${statMs}ms read=${readMs}ms total=${totalMs}ms`
    + ` events=${tail.events.length} messages=${tail.messages} turns=${tail.turns}`
    + ` frames=${tail.decodedFrames}/${tail.frames}`
    + ` payload=${tail.rawKB}KB->${tail.trimmedKB}KB cursor=${tail.cursor}`
    + ` proj=${projections === undefined ? 'no' : `yes(${Object.keys(projections.values).length})`}`,
  )
  return snapshot
}

/**
 * 列存接管**只读会话** `log` 是否启用（形态 B）。
 *
 * ## 默认关闭（部署期决定，运行期不重读）
 *
 * 列存把 `session.log` 换成「列式前缀 + 保留集真身 + 真尾数组」的混合容器，
 * 收益是骨架 551 B/ev → 列存 95.2 B/ev；风险面是「任何直接读 `log[seq]` 正文
 * 的消费者都会看到有损事件」，只能靠保留集 + 写盘守卫兜住。
 * **默认开启**（用户定案“直接上列存”）：`compactEnabled:false` 或
 * `DSH_FIRSTPAINT_COMPACT=0` 可关；显式 `true`/`=1` 可开。
 *
 * 关闭时：`installWindowedLog` 根本不装载列存模块（`compact-log.js` /
 * `compact-container.js` 是 `import()` 惰性加载的），也不构造任何容器 ——
 * 发布包里少了这两个文件也完全无影响。
 *
 * 开启方式：config `compactEnabled: true`，或环境变量
 * `DSH_FIRSTPAINT_COMPACT=1`（命名与解析风格照抄 {@link resolveWindowEnabled}）。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {boolean} 是否启用。
 */
function resolveCompactEnabled(config) {
  // 优先级：显式 config > env > 默认（默认开）。
  if (config?.compactEnabled === true) return true
  if (config?.compactEnabled === false) return false
  if (process.env.DSH_FIRSTPAINT_COMPACT === '0') return false
  if (process.env.DSH_FIRSTPAINT_COMPACT === '1') return true
  return true
}

/**
 * 低于该事件数不建列存。
 *
 * 默认 3000：照抄 `lib/windowed-log.js` 的 `MIN_EVENTS` 既有门槛
 * （收益不足以抵消「接一条新通道」的风险）。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数条数。
 */
function resolveCompactMinEvents(config) {
  const configured = config?.compactMinEvents
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return 3000
}

/**
 * 列存事件 LRU 容量。
 *
 * 对齐 `lib/compact-log.js` 的 `DEFAULT_LRU_CAPACITY = 2000`：
 * `dsh-session/lib/types/surface.js:609` 用 `log[seq] === candidate.event`
 * 做同一性判定，同一 seq 在回读跨度内必须返回同一对象。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数容量。
 */
function resolveCompactLru(config) {
  const configured = config?.compactLru
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return 2000
}




/**
 * 宿主模块根（`<exe>/resources/app/dsh/node_modules/@deepseek-ai`）。
 *
 * 用于加载 `lib/vendor/persistence-jsonl.js`（插件 hook 不到宿主私有解码器）。
 * 支持 `DSH_FIRSTPAINT_HOST_MODULES` 覆盖；推不出就不启用并打 `SHELLDECODE-SKIP`。
 *
 * @returns {string | undefined} 无尾斜杠的宿主模块根。
 */
/**
 * 0.3.0：宿主符号（foldSurface / pluginRecordOf / appendPluginRecord）的取源。
 *
 * ## 为什么走 asar 感知的 createRequire（真机实证）
 *
 * 0.3.0 把 dsh 整个打进 `resources/app.asar`：
 *   - 裸路径 `<resources>/app/dsh/node_modules/...` **不存在**（0.2.2 的布局已移除）；
 *   - 裸 `createRequire` / `pathToFileURL` 读不到 asar 内部；
 *   - `require.cache` 里也没有（这些包是 ESM）；
 *   - 三个符号**不在**任何已持有句柄（ctx.sessions / sessionPersistence / sessionController）的原型链上。
 * 唯一可行通道：base 指向 **asar 内的 `dsh/package.json`**，Electron 的 asar 加载器即可解析。
 * 真机（107 / 0.3.0-rc.1）命中：`SFP-HOSTSYM-SOURCE=asar-require hits=foldSurface,pluginRecordOf,appendPluginRecord`。
 *
 * @returns {{source: string, store: object} | undefined} 命中结果（取不到时为 undefined，由调用方 fail-closed）。
 */
export function probeHostSymbols030() {
  // 多候选根：resourcesPath 不是唯一来源（0.3.0 真机为 app.asar；纯 Node 离线测试
  // 没有 resourcesPath，只能靠 argv / DSH_INSTALL_DIR / DSH_FIRSTPAINT_HOST_MODULES）。
  const roots = hostDshRootCandidates()
  const errors = []
  /** 从已 require 到的 dsh-session-store 模块提取三个宿主符号。 */
  const hitsOf = (mod) => {
    const hits = {}
    for (const name of ['foldSurface', 'pluginRecordOf', 'appendPluginRecord']) {
      if (typeof mod[name] === 'function') hits[name] = mod[name]
    }
    return Object.keys(hits).length === 0 ? undefined : hits
  }
  for (const root of roots) {
    try {
      const req = createRequire(root + '/package.json')
      const mod = req('@deepseek-ai/dsh-session-store')
      if (mod === null || mod === undefined) { errors.push('empty-module'); continue }
      const hits = hitsOf(mod)
      if (hits === undefined) { errors.push('no-symbols'); continue }
      return { source: 'asar-require', store: hits }
    } catch (error) {
      errors.push(String(error?.code ?? '') + ' ' + String(error?.message ?? error).slice(0, 100))
    }
  }
  // 边缘布局：DSH_FIRSTPAINT_HOST_MODULES 直接指到 @deepseek-ai 目录（不在 node_modules 下）→
  // 没有可推导的 dsh 根，按绝对路径 require 该目录里的包。
  for (const dir of hostModulesDirCandidates()) {
    if (dir.endsWith('/node_modules/@deepseek-ai')) continue
    try {
      const req = createRequire(dir + '/dsh-session-store/package.json')
      const mod = req(dir + '/dsh-session-store')
      if (mod === null || mod === undefined) { errors.push('empty-module'); continue }
      const hits = hitsOf(mod)
      if (hits === undefined) { errors.push('no-symbols'); continue }
      return { source: 'asar-require', store: hits }
    } catch (error) {
      errors.push(String(error?.code ?? '') + ' ' + String(error?.message ?? error).slice(0, 100))
    }
  }
  hostSymbolLoadError = errors.length === 0 ? 'no-candidate-root' : errors.slice(0, 3).join(' | ').slice(0, 320)
  return undefined
}

/**
 * 宿主 `dsh` 根目录候选（含 `package.json` 的那一层，可作 createRequire 的 base）。
 *
 * 来源（按可靠性）：
 *   1. `process.resourcesPath`：`<resources>/app.asar/dsh` 与未打包 `<resources>/app/dsh`；
 *   2. 全局 npm 的 `@deepseek-ai/dsh/lib/bin.js` 绝对入口；
 *   3. `process.execPath` 推导的 `<exeDir>/resources/app.asar/dsh` 等，以及 `process.argv` 中的 Electron 路径；
 *   4. `DSH_INSTALL_DIR`（宿主自报的 `.../dsh/node_modules/@deepseek-ai/<pkg>`）；
 *   5. `DSH_FIRSTPAINT_HOST_MODULES`（离线测试的 @deepseek-ai 目录覆盖）。
 *
 * 0.3.0 真机实证：插件 apply 所在进程若没有 `process.resourcesPath`（纯 Node 离线
 * 进程 / 被 fork 的子进程），旧实现直接 return undefined → SFP-HOSTSYM-UNREACHABLE
 * 且 detail 为空；窗口化/快路径整条静默失效。这里补全候选并让错误可诊断。
 *
 * @returns {string[]} 去重后的 dsh 根目录（无尾斜杠）。
 */
export function hostDshRootCandidates() {
  const roots = []
  const add = (root) => {
    if (typeof root !== 'string' || root === '') return
    const norm = root.replace(/\\/gu, '/').replace(/\/+$/u, '')
    if (norm === '' || roots.includes(norm)) return
    roots.push(norm)
  }
  try {
    if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
      add(process.resourcesPath + '/app.asar/dsh')
      add(process.resourcesPath + '/app/dsh')
    }
  } catch { /* 非 Electron：没有 resourcesPath 字段 */ }
  // npm 的宿主依赖可能嵌在 dsh 包内。先于 execPath 推导，否则 node 与 npm 同目录时，
  // createRequire 可能从推导路径向上找到前缀下的另一份依赖。
  try {
    const entry = Array.isArray(process.argv) ? process.argv[1] : undefined
    if (typeof entry === 'string' && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/u.test(entry)) {
      const norm = entry.replace(/\\/gu, '/')
      if (norm.endsWith('/node_modules/@deepseek-ai/dsh/lib/bin.js')) add(norm.slice(0, -'/lib/bin.js'.length))
    }
  } catch { /* argv 不可用 */ }
  try {
    const exeDir = process.execPath.replace(/[\\/][^\\/]+$/u, '')
    add(exeDir + '/resources/app.asar/dsh')
    add(exeDir + '/resources/app/dsh')
    add(exeDir + '/app/dsh')
  } catch { /* execPath 不可用 */ }
  try {
    for (const arg of Array.isArray(process.argv) ? process.argv : []) {
      if (typeof arg !== 'string' || arg === '') continue
      const norm = arg.replace(/\\/gu, '/')
      const match = norm.match(/^(.*?[\\/](?:app\.asar|app)[\\/]dsh)(?:[\\/]|$)/u)
      if (match !== null) add(match[1])
      const idx = norm.indexOf('/node_modules/@deepseek-ai/')
      if (idx > 0) add(norm.slice(0, idx))
    }
  } catch { /* argv 不可用 */ }
  try {
    const install = process.env.DSH_INSTALL_DIR
    if (typeof install === 'string' && install !== '') {
      const norm = install.replace(/\\/gu, '/').replace(/\/+$/u, '')
      const idx = norm.indexOf('/node_modules/')
      if (idx > 0) add(norm.slice(0, idx))
      else {
        // 边缘布局：没有 node_modules 段（如直接指到 .../@deepseek-ai/<pkg>）→ 取 @deepseek-ai 前缀。
        const ai = norm.indexOf('/@deepseek-ai/')
        if (ai > 0) add(norm.slice(0, ai))
      }
    }
  } catch { /* env 不可用 */ }
  try {
    const hostModules = process.env.DSH_FIRSTPAINT_HOST_MODULES
    if (typeof hostModules === 'string' && hostModules !== '') {
      const norm = hostModules.replace(/\\/gu, '/').replace(/\/+$/u, '')
      const idx = norm.indexOf('/node_modules/')
      if (idx > 0) add(norm.slice(0, idx))
      else if (norm.endsWith('/@deepseek-ai')) add(norm.slice(0, -'/@deepseek-ai'.length))
    }
  } catch { /* env 不可用 */ }
  return roots
}

/**
 * 宿主 `@deepseek-ai` 包目录候选：`<dsh根>/node_modules/@deepseek-ai` + `DSH_FIRSTPAINT_HOST_MODULES`。
 * 覆盖目录可能不在 node_modules 下（边缘布局），调用方需按绝对路径 require 其中的包。
 * @returns {string[]} 去重后的 @deepseek-ai 目录（无尾斜杠）。
 */
export function hostModulesDirCandidates() {
  const dirs = []
  const add = (dir) => {
    if (typeof dir !== 'string' || dir === '') return
    const norm = dir.replace(/\\/gu, '/').replace(/\/+$/u, '')
    if (norm === '' || dirs.includes(norm)) return
    dirs.push(norm)
  }
  for (const root of hostDshRootCandidates()) add(root + '/node_modules/@deepseek-ai')
  try {
    const hostModules = process.env.DSH_FIRSTPAINT_HOST_MODULES
    if (typeof hostModules === 'string' && hostModules !== '') add(hostModules)
  } catch { /* env 不可用 */ }
  return dirs
}
function resolveHostModulesRoot() {
  const override = process.env.DSH_FIRSTPAINT_HOST_MODULES
  if (typeof override === 'string' && override !== '') return override.replace(/[\\/]+$/u, '')
  // ## 根因修复：多候选解析（不再只靠 execPath 拼）
  //
  // 早先只用 `process.execPath` 拼 `<exeDir>/resources/app/dsh/node_modules/@deepseek-ai`：
  // 主进程里能拼对，但嵌入 / 改名 / 测试进程里拼不出来，于是**壳解码整条路被
  // 静默禁用**（表现为 `SHELLDECODE-SKIP reason=host-root`）。现在按可靠性顺序试：
  //   1. `process.resourcesPath`（Electron 官方 API，指向 `<app>/resources`）；
  //   2. `execPath` 推导；
  //   3. `execPath` 同级 `app/dsh`（部分打包形态）。
  // 统一用 hostDshRootCandidates()（含 app.asar 变体 / argv / DSH_INSTALL_DIR / 测试覆盖）。
  const candidates = []
  for (const root of hostDshRootCandidates()) candidates.push(`${root}/node_modules/@deepseek-ai`)
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 该候选不可检查：试下一个。
    }
  }
  return undefined
}

/**
 * 尾部真身条数的下限（`keepFloorEvents`，默认 300）。
 *
 * 窗口化按 surface 节点决定尾部真身之后，需要一条下限保护：surface 节点可能
 * 只有 0~2 个（新建会话 / 刚 compaction），此时不能退化成「整份 log 全骨架」。
 * 300 取的是 `historyPageEvents` 默认一页，一页内浏览不需要读盘。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数下限。
 */
function resolveKeepFloorEvents(config) {
  const configured = config?.keepFloorEvents
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return 300
}

/**
 * 首屏预缓存每条保留的消息条数。
 *
 * **必须与冷开同口径**：早先这里比 `maxMessages` 小（默认 2），预取件与冷开共用
 * 同一个 cursor 却窗口更窄，于是「先点开、切走、再点开」静默少 48 条消息
 * （2026-12-13，R3）。现在宽度由 `lib/prefetch.js` 的 `coldOpenWindowOf` 单点给出，
 * `prefetchMessages` 只作为**显式覆盖**保留（小于冷开宽度时，`prefetchDeliverableOf`
 * 会拒绝把它当首屏交付 —— 即覆盖只会让它退回现场读，不会让客户端看到窄窗口）。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数。
 */
function resolvePrefetchMessages(config) {
  const configured = config?.prefetchMessages
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return coldOpenWindowOf(config).maxMessages
}

/**
 * 首屏预缓存的内存上限（字节）。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数字节数。
 */
function resolvePrefetchBudget(config) {
  const kb = config?.prefetchBudgetKb
  if (typeof kb === 'number' && Number.isSafeInteger(kb) && kb > 0) {
    return kb * 1024
  }
  return PREFETCH_DEFAULTS.budgetBytes
}

/**
 * 会话窗口化是否启用。
 *
 * 默认关闭：窗口语义影响所有读历史的宿主插件，需要先观察回盘命中率与
 * 降级次数稳定后再默认开启。可用 config `windowEnabled: true` 打开，
 * 也兼容环境变量 `DSH_FIRSTPAINT_WINDOW=1`。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {boolean} 是否启用。
 */
function resolveWindowEnabled(config) {
  if (config?.windowEnabled === true) return true
  if (config?.windowEnabled === false) return false
  return process.env.DSH_FIRSTPAINT_WINDOW === '1'
}

/**
 * 单会话灰度名单：**只有** id 在名单里的会话才允许尝试优化通道（window / packed / compact）。
 *
 * ## 缺省 / 空 → 行为与今天逐字节相同
 *
 * 不配（`undefined`）、配空数组、配非法值（不是数组 / 数组里没有字符串）一律返回 `undefined`，
 * 由 `lib/windowed-log.js` 解释成「没有灰度限制」——**所有会话都允许**。这样灰度开关是
 * 纯增量：老配置、老日志、老对拍逐字节不变。
 *
 * ## 匹配规则（与 windowed-log 的 `buildCanaryAllow` 同一套，两处都必须一致）
 *
 * | 名单项 | 匹配方式 |
 * |---|---|
 * | `session-...`（完整 id） | **精确**相等 |
 * | `session-*`（`*` 结尾） | **前缀**匹配（去掉结尾 `*` 后 `startsWith`） |
 *
 * 只有结尾 `*` 才是通配：`"session-"` 这种半截前缀按**精确**匹配（不会误把整批会话放进灰度）。
 * 名单里的空白项、空串、结尾 `*` 去掉后为空（如 `"*"`）都不算有效项。
 *
 * ## 它**只**限制「谁允许尝试」
 *
 * 名单命中与否不改变 allowlist 内部的优先级：0.3.0 SessionData 下仍是 window 优先于 compact，
 * 想在单个会话上测列存仍需 `windowEnabled: false`。写盘/数据语义完全不受影响——
 * 不在名单里的会话干脆不进任何优化通道，走原始完整读路径。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {string[] | undefined} 规范化后的名单；`undefined` = 不限制。
 */
function resolveCanarySessionIds(config) {
  const raw = config?.canarySessionIds
  if (!Array.isArray(raw)) return undefined
  const entries = raw.filter((entry) => typeof entry === 'string' && entry !== '')
  return entries.length === 0 ? undefined : entries
}

/**
 * fork/restore 快路径是否启用。
 *
 * 与 {@link resolveWindowEnabled} **互不影响**：窗口化默认关闭，但快路径默认开启
 * ——它只是把宿主 `Session.create` 的「逐条深拷贝 + 深冻结」换成
 * `Session.fromRestore(shared-frozen)`（宿主的 restore 通道，校验照做、跳过拷贝）。
 * 实测（`tools/probe-fast-restore.mjs`）：合成 100,001 条 fork 1,659 ms → 103 ms；
 * 真实会话 c6fe563f（100,975 条）6,798 ms → 157 ms。
 *
 * 出问题可单独关掉：config `fastRestore: false`，或环境变量
 * `DSH_FIRSTPAINT_FAST_RESTORE=0`。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {boolean} 是否启用。
 */
function resolveFastRestore(config) {
  if (config?.fastRestore === false) return false
  if (config?.fastRestore === true) return true
  return process.env.DSH_FIRSTPAINT_FAST_RESTORE !== '0'
}

/**
 * 解码缓存的内存预算（字节）。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数字节数。
 */
function resolveMemoBudget(config) {
  const mb = config?.memoBudgetMb
  if (typeof mb === 'number' && Number.isSafeInteger(mb) && mb > 0) {
    return mb * 1024 * 1024
  }
  return MEMO_BUDGET_DEFAULTS.budgetBytes
}

/**
 * 解码缓存的堆压力高水位（字节）。
 *
 * 这是**兜底阀**，与 `heapGuardMb` 是两级不同性质的手段，别因为
 * `memoHeapHighWaterMb`（本机 3000）大于 `heapGuardMb`（2800）就判它是死代码：
 *
 *   - `heapGuardMb` 触发的是 `HeapProfiler.collectGarbage`，只能收**垃圾**；
 *     `coldLogMemo` 仍持有引用的解码结果对它来说全都可达，一个字节也收不掉。
 *   - 本水位触发的是 `lib/memo-budget.js` 里的 `evictTo(budget/2)`，即主动放弃
 *     缓存引用——这才是唯一能把「缓存占着的活对象」真的还回去的动作。
 *
 * 先便宜的（顺序 GC，无行为代价），不行再贵的（主动驱逐，牺牲命中率），
 * 所以兜底阀水位高于 GC 水位是设计。详见 lib/memo-budget.js 的 relievePressure。
 *
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数字节数；未配置时用 `MEMO_BUDGET_DEFAULTS.heapHighWaterBytes`（2600 MB）。
 */
function resolveMemoHighWater(config) {
  const mb = config?.memoHeapHighWaterMb
  if (typeof mb === 'number' && Number.isSafeInteger(mb) && mb > 0) {
    return mb * 1024 * 1024
  }
  return MEMO_BUDGET_DEFAULTS.heapHighWaterBytes
}

/**
 * 读取首屏条数上限。配置从 apply(ctx, config) 传进来，绝不读 ctx.config：
 * 那是 Cordis 的受 inject 校验访问器，本插件没 inject 'config'，
 * 直接访问会抛 "cannot get property config without inject"。
 * @param {object | undefined} config - 插件配置。
 * @returns 合法的正整数，否则默认值。
 */
function resolveMaxMessages(config) {
  // 唯一来源：`lib/prefetch.js` 的 `coldOpenWindowOf`（预热与冷开必须同一口径，
  // 见那里的注释与 `prefetchDeliverableOf`）。这里不再复述默认值。
  return coldOpenWindowOf(config).maxMessages
}

/**
 * 解析首屏轮数目标。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 轮数；0 表示退回按条数截断。
 */
function resolveTurnWindow(config) {
  // 同上：唯一来源 `coldOpenWindowOf`。
  return coldOpenWindowOf(config).turnWindow
}

/**
 * 解析「一轮太小」的判定阈值。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 消息条数，低于它就多吃一轮；0 表示不启用。
 */
function resolveTurnMinMessages(config) {
  const configured = config?.turnMinMessages
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 0) {
    return configured
  }
  return DEFAULT_TURN_MIN_MESSAGES
}

/**
 * 解析「多吃一轮」的上限。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 最大轮数；0 表示不设上限。
 */
function resolveTurnMax(config) {
  const configured = config?.turnMaxTurns
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 0) {
    return configured
  }
  return DEFAULT_TURN_MAX
}

/**
 * 把一次 follow 请求收敛成真正的滑动窗口。
 *
 * 实测发现关键点：**`turnWindow.minTurns` 才是窗口膨胀的主因**。
 * 它要求「至少凑满 2 整轮」，而大会话单轮就有 300+ 事件，
 * 所以 `maxMessages: 500` 的硬预算根本没机会生效——
 * 三个大会话实测分别是 327 / 749 / 637 事件、1.2–1.7 MB，
 * 把 maxMessages 从 500 降到 60 也几乎没用（仍 327 / 430 / 355）。
 *
 * 因此这里同时去掉 `turnWindow` 并把 `maxMessages` 收到上限：
 * 窗口变成纯粹的「最近 N 条消息」。`hasMore` 仍由 paginate 如实返回，
 * 客户端滚到顶部会照常触发 `loadOlder` 往前补一页，也就是滑动窗口。
 *
 * 代价是首屏起点可能落在一轮对话中间。这是可接受的：
 * 1. 冷开路径本来就是从尾部直接截断（不对齐 turn/start）；
 * 2. 用户往上滚一屏就自动补齐整轮。
 *
 * @param {object} request - 原始 follow 请求。
 * @param {number} cap - 窗口上限（消息条数）。
 * @returns {object} 新的请求对象；无需收窄时原样返回。
 */
function capFromRequest(request, cap) {
  const current = request?.maxMessages
  // 未指定时按客户端常量 500 处理；已经不大于上限且没有 turnWindow 就原样返回。
  const effective = typeof current === 'number' ? current : DEFAULT_CLIENT_MAX_MESSAGES
  if (effective <= cap) {
    if (request?.turnWindow === undefined) return request
    // #16：调用方明确 maxMessages（如 1）时只去掉 turnWindow，**不要**抬到 cap，
    // 否则会多给整轮、hasMore=false；保留 1 条 + 宿主如实 hasMore=true。
    const { turnWindow, ...rest } = request
    return rest
  }
  const { turnWindow, ...rest } = request
  return { ...rest, maxMessages: cap }
}

/** 把日志行写进宿主 logger，便于用户判断补丁是否生效。 */
function makeLog(ctx) {
  return (line) => {
    try {
      ctx.logger.info(`[firstpaint] ${line}`)
    } catch {
      // logger 不可用时静默：诊断信息不值得让插件失败。
    }
  }
}

/**
 * 当前活跃的打开请求。
 *
 * 用户快速切换会话时，旧会话的完整读取仍在后台跑（那是秒级的同步解码）。
 * 新请求进来时先把上一个中止掉，让 zstd 解码循环在下一个
 * `throwIfAborted()` 检查点退出，把主线程让给新的那一页。
 *
 * 只记录**本插件发起的**调用：客户端自己的 signal 不在这里，
 * 中止一个 follow 只影响我们包装过的那条迭代链。
 */
let activeOpen = undefined

/**
 * 切换爆发的合并统计。
 *
 * 连按方向键翻会话列表时，`follow` 每秒能跑 5 次左右。
 * 每次打印 3 行诊断，2 分 44 秒就能刷出 2571 行——诊断本身成了开销，
 * 也把真正有用的慢日志淹没了。
 *
 * 所以这里只做累加，由 `logBurst` 在爆发结束后合并成一行。
 */
const burst = {
  warm: 0,
  warmOpen: 0,
  cancelled: 0,
  /** R2（2026-12-13）：被新 open 取代、按 retry 语义结束（**不**折成终端 cancelled）的次数。 */
  supersededRetries: 0,
  /** R2（2026-12-13）：被取代的流待命到 60 s 硬上限、强制 finish 的次数。 */
  supersededHoldTimedOut: 0,
  /** 审计 #1（2026-12-14）：旧流被顶掉时**客户端已自行 abort**（= 用户取消）的次数。 */
  supersededClientAborted: 0,
  firstMsSum: 0,
  firstMsMax: 0,
  firstMsCount: 0,
  windowStart: 0,
}

/**
 * R2（2026-12-13）：`follow` 被**同一控制器的另一条 open** 取代时用的中止原因。
 *
 * 与「客户端取消」区分开：宿主把 `abort` 映射为终端 `gateway/cancelled`
 * （`history/controller.ts:178-182`），而客户端对终端流不重试（`remote-stream.ts:129-142`）。
 * 所以本插件在“被取代”这条路上改用可重试原因（`retry: true` + 本类），
 * 让宿主/客户端按“可重试失败”处理，而不是当成用户主动取消。
 */
class SupersededError extends Error {
  constructor (message) {
    super(message)
    this.name = 'SupersededError'
    this.code = 'SFP-FOLLOW-SUPERSEDED'
    this.retry = true
  }
}

/** `SFP-FOLLOW-SUPERSEDED-RETRY` 只打一次（其余只进 `WARM-BURST` 计数）。 */
let supersededRetryLogged = false

/**
 * 被取代的流最多待命多久（毫秒）——**硬上限，到了就强制 finish**。
 *
 * 为什么是 60 s（2026-12-13 裁决）：待命本身不占主线程、不读上游，但它**活着**，
 * 每条被顶掉的冷 open 都多挂一个生成器。客户端绝大多数情况下在秒级内就放弃旧流，
 * 5 分钟只会让「从不 abort 的客户端」把生成器堆到分钟级；60 s 足够覆盖一次会话
 * 切换的合理回切窗口，同时把最坏累积从“分钟”压到“一分钟内自愈”。
 * 超时不是静默：计数 `burst.supersededHoldTimedOut` + 一次性码
 * `SFP-FOLLOW-SUPERSEDED-HOLD-TIMEOUT`，并在 `WARM-BURST` 行带 `supersededTimeout=N`。
 */
const HOLD_OPEN_MAX_MS = 60 * 1000

/** `SFP-FOLLOW-SUPERSEDED-HOLD-TIMEOUT` 只打一次（其余只进计数）。 */
let supersededHoldTimeoutLogged = false

/**
 * 被取代后的「待命」：把这条已交过快照的流**保持开放**，直到客户端自己放弃或硬上限到点。
 *
 * 为什么是待命而不是结束：见 `followBody` 里 `stopForSuperseded` 的说明——在产品电报层
 * 任何结束（return / throw / abort）都会落到终端 `gateway/cancelled`，客户端不重试。
 * 待命期间不再读上游、不占主线程（纯 await），只等 `signal` abort；
 * 防线是 `HOLD_OPEN_MAX_MS`（60 s）——到点**强制 finish**（见返回值的 `timedOut`）。
 *
 * @param {AbortSignal | undefined} signal - 客户端取消信号。
 * @param {AbortSignal | undefined} cancelSignal - 插件的取代信号（已 abort）。
 * @param {string} sessionId - 会话 id（超时诊断用）。
 * @returns {Promise<{timedOut: boolean}>} 客户端放弃 → false；硬上限到点 → true。
 */
async function holdOpenUntilClientAborts(signal, cancelSignal, sessionId) {
  if (signal === undefined || signal.aborted === true) return { timedOut: false }
  const timedOut = await new Promise((resolve) => {
    const finish = (didTimeOut) => {
      clearTimeout(timer)
      signal.removeEventListener?.('abort', onAbort)
      resolve(didTimeOut)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(true), HOLD_OPEN_MAX_MS)
    if (typeof timer.unref === 'function') timer.unref()
    signal.addEventListener?.('abort', onAbort, { once: true })
  })
  if (!timedOut) return { timedOut: false }
  // 硬上限到点：**强制 finish**（调用方据此 return），并留可观测计数/码。
  burst.supersededHoldTimedOut += 1
  if (!supersededHoldTimeoutLogged) {
    supersededHoldTimeoutLogged = true
    diag( //#FSP:1B83C
      `SFP-FOLLOW-SUPERSEDED-HOLD-TIMEOUT id=${String(sessionId)} ms=${HOLD_OPEN_MAX_MS}`
      + ` total=${burst.supersededHoldTimedOut}`
      + ' at=index.js:holdOpenUntilClientAborts（被取代的流待命到硬上限 → 强制 finish，不留永久生成器）',
    )
  }
  return { timedOut: true }
}

/** 最近一次热开的结果，供爆发结束时的汇总行引用。 */
let latestWarmOpen = undefined

/** 爆发窗口：超过这么久没有新动作，就认为一次浏览结束并输出汇总。 */
const BURST_IDLE_MS = 2000

/** 正在等待输出的定时器。 */
let burstTimer = null

/**
 * 记一次切换活动。
 * @param {'warm' | 'warmOpen' | 'cancelled'} kind - 活动类型。
 * @param {number | undefined} firstMs - 热开首帧耗时。
 * @param {number | undefined} records - 首帧记录数。
 */
function noteFire(kind, firstMs, records) {
  const now = Date.now()
  if (burst.windowStart === 0) burst.windowStart = now
  burst[kind] += 1
  if (firstMs !== undefined) {
    burst.firstMsSum += firstMs
    burst.firstMsCount += 1
    if (firstMs > burst.firstMsMax) burst.firstMsMax = firstMs
  }
  void records
  if (burstTimer !== null) clearTimeout(burstTimer)
  burstTimer = setTimeout(flushBurst, BURST_IDLE_MS)
  if (typeof burstTimer.unref === 'function') burstTimer.unref()
}

/**
 * 输出一次浏览爆发的汇总。
 *
 * 只在真正发生过切换时输出；空闲时什么都不写。
 */
function flushBurst() {
  burstTimer = null
  const total = burst.warm + burst.cancelled
  const refillFailures = firstPaintStats.snapshotRefillFailures
  // 没有切换、也没有补正文活动时什么都不写；只有补失败也必须出这一行（否则计数只增不报）。
  if (total === 0 && refillFailures === 0 && refilledTotal === 0) {
    burst.windowStart = 0
    return
  }
  const seconds = Math.max(0.001, (Date.now() - burst.windowStart) / 1000)
  const avg = burst.firstMsCount === 0 ? 0 : burst.firstMsSum / burst.firstMsCount
  const last = latestWarmOpen
  diag( //#FSP:1C045
    `WARM-BURST switches=${total} opened=${burst.warmOpen} cancelled=${burst.cancelled}`
    + ` superseded=${burst.supersededRetries}`
    + ` supersededTimeout=${burst.supersededHoldTimedOut}`
    // 审计小项（2026-12-14）：被顶掉时**客户端已自行 abort**（= 用户取消）的次数。
    // 与 `superseded` / `supersededTimeout` 同族，口径一致：都是本窗口内累计、打印后归零。
    + ` supersededClientAborted=${burst.supersededClientAborted}`
    + ` ${seconds.toFixed(1)}s (${(total / seconds).toFixed(1)}/s)`
    + ` first avg=${avg.toFixed(0)}ms max=${burst.firstMsMax}ms`
    + (last === undefined ? '' : ` last=${last.sessionId} ${last.firstMs}ms`)
    + ` cap=${burstCap}`
    + ` refill=${refilledTotal} refillFailures=${refillFailures}`,
  )
  burst.warm = 0
  burst.warmOpen = 0
  burst.cancelled = 0
  burst.supersededRetries = 0
  burst.supersededHoldTimedOut = 0
  burst.supersededClientAborted = 0
  burst.firstMsSum = 0
  burst.firstMsMax = 0
  burst.firstMsCount = 0
  burst.windowStart = 0
  refilledTotal = 0
  firstPaintStats.snapshotRefillFailures = 0
}

/** 爆发汇总行里回显的消息上限，便于对照。 */
let burstCap = DEFAULT_MAX_MESSAGES

/**
 * 供 `follow` 补正文用的区间读取器（由 `apply` 赋值）。
 *
 * `follow` 在模块级函数里，拿不到 `apply` 的局部变量；而窗口化日志与
 * 历史页都需要同一个实例（帧索引按会话 LRU 缓存，复用能省重复建索引）。
 *
 * 未赋值时（如 `apply` 提前返回）补正文整体跳过，退回旧行为。
 */
let bodyRangeReader

/** 补正文累计条数，供 `REFILL` 汇总行使用。 */
let refilledTotal = 0

/** 原因码：首屏 snapshot 补正文抛错（返回未补的 frame，但必须可观测）。 */
const SNAPSHOT_REFILL_FAIL = 'SFP-INDEX-SNAPSHOT-REFILL-FAIL'

/**
 * 给 `follow` 交出的 snapshot 帧补回真实正文。
 *
 * ## 为什么热开也要补（issue #3 第 2 条）
 *
 * 冷开首帧走 `tail-read` 直接读盘，本来就有正文。但会话一旦进入
 * `coldLogMemo`（瘦身）或被 resume 成热会话，再切回来时 `snapshot.records`
 * 直接来自瘦身后的 `live Session`——整屏文字瞬间空白。
 *
 * 客户端 `loadOlder` 走 `HistoryController.events`（已在 `history-cap` 补），
 * 但**首屏**走的是这条 `follow` 路径，两者是不同入口，必须各补一次。
 *
 * @param {object} frame - `follow` 产出的帧。
 * @param {string | undefined} sessionId - 会话 id。
 * @returns {object} 补过的帧（无需补时原样返回）。
 */
function refillSnapshotBodies(frame, sessionId) {
  if (bodyRangeReader === undefined || sessionId === undefined) return frame
  if (frame?.type !== 'snapshot' || !Array.isArray(frame.records)) return frame

  let lo = Infinity
  let hi = -Infinity
  let need = 0
  for (const record of frame.records) {
    const event = record?.event
    if (!isSlimmedEvent(event)) continue
    const seq = event.seq
    if (typeof seq !== 'number') continue
    need += 1
    if (seq < lo) lo = seq
    if (seq > hi) hi = seq
  }
  if (need === 0) return frame

  // ## 不再要求会话是「活会话」（PR #4 诉求 7）
  //
  // 早先要 `ctx.sessions.get(sessionId)` 拿到 Session 实例，拿不到就整帧
  // 放弃补正文。但热会话在 resume 之前、以及冷回退路径里，store 里都可能
  // 还没有实例 —— 于是「有瘦身事件但补不回来」变成永久空白。
  //
  // `rangeReader` 只用 `session.id` 定位文件（`locate()` 按
  // `<root>/<workspace>/<id>/` 逐个 workspace 找），所以传 `{ id }` 就够。
  let real
  try {
    // `src` 是第 4 个可选参数（只影响 RANGE 行的发起方归因），不是 session 上的字段。
    real = bodyRangeReader({ id: sessionId }, lo, hi + 1, { src: 'refill-snapshot' })
  } catch (error) {
    // ## 补正文失败**不许静默**（A1）：必须能区分「补失败」与「本来空」
    //
    // 行为保持不变：仍把**未补**的 frame 交给首屏（绝不因此打死首屏）。
    // 但补失败是可观测的：
    //   - 唯一码 + 诊断（只在真失败时打，正常首屏路径零额外日志）；
    //   - 计数进 `firstPaintStats.snapshotRefillFailures`，随 `WARM-BURST` 汇总行输出并归零；
    //   - 返回**新对象**并带 `refillFailed: true`（不改原 frame：宿主帧可能是冻结的，
    //     且这个标记会随 snapshot 帧一起交给客户端）。
    const reasonText = String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)
    firstPaintStats.snapshotRefillFailures += 1
    diag( //#FSP:1D2B0
      `[I1D2B0]  ${SNAPSHOT_REFILL_FAIL} id=${String(sessionId)} events=${need}`
      + ` reason=${reasonText} at=index.js:refillSnapshotBodies`,
    )
    return { ...frame, refillFailed: true }
  }
  if (!Array.isArray(real) || real.length === 0) return frame

  const bySeq = new Map()
  for (const event of real) {
    if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
  }
  if (bySeq.size === 0) return frame

  let refilled = 0
  const next = frame.records.map((record) => {
    if (!isSlimmedEvent(record?.event)) return record
    const hit = bySeq.get(record.event.seq)
    if (hit === undefined) return record
    refilled += 1
    return { ...record, event: hit }
  })
  if (refilled === 0) return frame
  refilledTotal += refilled
  return { ...frame, records: next }
}

/**
 * 替换 prototype 上的 follow，返回还原函数。
 * @param {object} ctx - 插件上下文（含三个注入服务）。
 * @param {object | undefined} config - 插件配置（由 apply 传入，不能读 ctx.config）。
 */
function installPatch(ctx, config, prefetch) {
  const service = ctx.sessionController
  const proto = Object.getPrototypeOf(service)
  if (proto === null || typeof proto.follow !== 'function') {
    ctx.logger.warn('[firstpaint] 找不到 SessionController.follow，补丁未安装')
    return () => {}
  }
  const previousRestore = proto[PATCHED]
  if (typeof previousRestore === 'function') {
    // HMR 重载时旧 fiber 的还原函数可能还没跑，也可能永远不会跑。
    // 先执行它把旧包装摘掉，否则磁盘上的新代码不会被加载
    // （旧实现此处直接 return，导致改代码后仍跑旧版本）。
    try {
      previousRestore()
    } catch (error) {
      ctx.logger.warn(`[firstpaint] 摘除旧补丁失败：${String(error)}`)
    }
  }
  // previousRestore 已把 proto 还原到原始 follow；再取一次基准。
  const original = proto.follow
  const log = makeLog(ctx)

  async function* follow(request, signal) {
    const sessionId = addressSessionId(request?.address)
    const cold = sessionId !== undefined && ctx.sessions.get(sessionId) === undefined

    // ---- 只在「还有昂贵后台工作」时才驱逐上一个 ----
    //
    // `follow` 是持久订阅，不是一次性请求：首帧交出后它还要一直开着收新事件。
    // 之前无条件 abort 上一个，导致热会话刚出首帧（1~2ms）就被 40ms 后的
    // 下一次切换中断（实测 CANCEL-STALE 紧跟在 WARM-OPEN 后面），
    // 客户端那条流提前结束、来不及渲染，界面看着像「没切换成功」。
    //
    // 所以只在这两种情况下中断：
    //   1. 上一次还没交出首帧（settled=false）——避免无谓启动；
    //   2. 上一次是冷会话——它首帧之后还有秒级的完整解码在抢主线程。
    // 热会话已出首帧时**不中断**：那没有昂贵后台工作，中断只会破坏渲染。
    //
    // 追加一条**必要**门槛：只驱逐「客户端自己已经放弃」的那条流。
    //
    // 因为 `activeOpen` 是单槽，这里只要新来一个不同会话的 open 就会顶掉前一个，
    // 而客户端可能同时持有两条还在等待的 open（例如聊天面板 + 侧栏/树形预览，
    // 或后台枚举与用户打开撞在一起）。此时前一条流的客户端 signal **没有** abort，
    // 我们却把它掐掉，客户端就表现为「历史加载失败」——实测 36 MB 的
    // session-<redacted> 冷开时只有 BEGIN、没有 HIT/MISS，两秒后出现
    // superseded 取消，正是被这条规则误伤（tryTailFirst 的中止分支静默返回后，
    // 回落到原实现时合并信号已 aborted，于是一个快照都交不出去）。
    //
    // 键盘快速切会话的场景不受影响：切走时客户端会 abort 旧流，条件成立，
    // 昂贵解码照样被中止。
    if (sessionId !== undefined) {
      const previous = activeOpen
      // ## 审计 #1（2026-12-14）：条件写反 —— 「被取代」要求客户端**没**放弃
      //
      // 旧实现第三条件是 `previous.clientSignal?.aborted === true`，与下面 `:2450-2451`
      // 的注释**语义相反**：真正「被新会话顶掉、但客户端仍在等」的旧流（`clientSignal`
      // **没有** abort）**进不来**这个分支，取代信号不生效；而能进来的都是客户端自己
      // 已放弃的流 —— 那时 `signal.aborted === true`，`holdOpenUntilClientAborts` 首行
      //（`:2179` `if (… || signal.aborted === true) return`）即返回，于是
      // `HOLD_OPEN_MAX_MS`(60 s) 与 `supersededHoldTimedOut` **不可达**。
      //
      // 现在分三档（按注释意图 R2）：
      //   - 客户端**已** abort → 普通用户取消：只计数 `cancelled`，**不**计入 superseded、
      //     **不**调 holdOpen（abort 会让 followBody 在 `aborted()` 处正常结束）；
      //   - 客户端**没** abort 且（未 settled / 冷开）→ **被取代**：`retry: true` 语义，
      //     保持流开放并进入待命（60 s 硬上限此刻**可达**）；
      //   - 其余（同会话 / 已 settled 的热开）→ 不动。
      // ## issue #16（2026-12-15）：**不再驱逐未放弃的旧订阅**
      //
      // 旧实现用 `worthEvicting` 把「另一个会话还在 await next」的流 abort 掉；
      // 用户同时保留 A/B 两条订阅时，A 的宿主 signal 被取消，`inner.next()` 直接 done。
      // 现在只取消「同一客户端已经放弃的读取」；其余两条流各自独立。
      const previousAborted = previous !== undefined && previous.clientSignal?.aborted === true
      if (previousAborted && previous.controller.signal.aborted === false) {
        noteFire('cancelled')
        burst.supersededClientAborted = (burst.supersededClientAborted ?? 0) + 1
        previous.controller.abort()
      }
      const controller = new AbortController()
      const entry = { sessionId, controller, cold, settled: false, clientSignal: signal }
      activeOpen = entry
      try {
        yield* followBody.call(this, request, signal, controller.signal, cold, entry)
      } finally {
        // 只有仍是最新那个才清空，避免把后来者清掉。
        if (activeOpen === entry) activeOpen = undefined
      }
      return
    }
    yield* followBody.call(this, request, signal, undefined, cold, undefined)
  }

  /**
   * follow 的实际实现。
   * @param {object} request - 原始请求。
   * @param {AbortSignal | undefined} signal - 客户端取消信号。
   * @param {AbortSignal | undefined} cancelSignal - 本插件的中止信号（被新会话取代时触发）。
   * @param {boolean} cold - 是否冷会话。
   * @param {object | undefined} entry - 活跃请求记录，交出首帧后标记 settled。
   */
  async function* followBody(request, signal, cancelSignal, cold, entry) {
    const sessionId = addressSessionId(request?.address)
    /**
     * 合并后的取消信号。
     *
     * 必须把插件的 `cancelSignal` 并进真实的 signal 再交给原实现：
     * 宿主内部（`readZstdPrefix` 的解压循环）检查的是它收到的那个 signal，
     * 只在 `yield* original.call(this, request, signal)` 里传客户端 signal
     * 的话，「被新会话取代」永远不会传达到解码循环。
     */
    const merged = signal === undefined
      ? cancelSignal
      : cancelSignal === undefined
        ? signal
        : AbortSignal.any([signal, cancelSignal])
    /** 两个信号任一触发就算中止。 */
    const aborted = () => signal?.aborted === true || cancelSignal?.aborted === true
    /**
     * R2（2026-12-13）：只有**被取代**才算可重试中止（客户端自己取消仍是“取消”）。
     * `cancelSignal` 的 reason 是 `SupersededError`（见 `follow` 的驱逐分支）。
     */
    const supersededReason = () => {
      const reason = cancelSignal !== undefined && typeof cancelSignal.reason === 'object'
        ? cancelSignal.reason
        : undefined
      return reason !== undefined && reason !== null && reason.code === 'SFP-FOLLOW-SUPERSEDED' ? reason : undefined
    }
    /**
     * R2（2026-12-13）：被取代时**绝不**结束这条流。
     *
     * 两条宿主约束同时成立：
     *   - `abort` → 终端 `gateway/cancelled`（`history/controller.ts:178-182`）；
     *   - 生成器正常 `return`/抛错 → 同样是**终态**，客户端不重试（`remote-stream.ts:129-142`）。
     * 也就是说：**插件没法在这个位置上表达“可重试”**——任何结束都是终态。
     * 所以被取代的流保持**开放**（不 abort、不 return），只把「昂贵后台工作」停掉：
     * 下面的循环改为 `stopForSuperseded()`（返回 true 即停止读上游、但**不**结束生成器），
     * 之后进入待命：客户端切回来时这条流仍然开着，直接吐它交过的快照。
     */
    const stopForSuperseded = () => supersededReason() !== undefined

    // 上限值：冷热共用同一个配置，保证两条路径的可感受延迟一致。
    const cap = resolveMaxMessages(config)

    // 热会话也要收窄窗口。原实现固定用 maxMessages: 500 + turnWindow.minTurns: 2，
    // 后者会为了凑满两整轮继续往前吃，实测一次热开要搬 327–749 条、1.2–1.7 MB，
    // 比冷开还重 3–4 倍。收窄后 hasMore 仍由 paginate 如实返回，
    // 客户端上滚时照常自动补更早的历史（滑动窗口）。
    const windowed = capFromRequest(request, cap)
    if (!cold && windowed !== request) {
      const tWarm = Date.now()
      burstCap = cap
      // 连按方向键时这里每秒会跑好几次，逐次打印会让日志量翻几倍
      // （实测 2 分 44 秒刷了 857 组三行）。改成累计，爆发结束后合并输出。
      noteFire('warm')
      let first = true
      for await (const frame of original.call(this, windowed, merged)) {
        if (first) {
          first = false
          const firstMs = Date.now() - tWarm
          const records = frame?.type === 'snapshot' ? (frame.records?.length ?? 0) : 0
          noteFire('warmOpen', firstMs, records)
          latestWarmOpen = { sessionId, firstMs, records, at: Date.now() }
          // 首帧已交出：热会话此后不再有昂贵后台工作，标记 settled，
          // 后续切换就不会再来 abort 这条流（否则界面刚渲染就被打断）。
          if (entry !== undefined) entry.settled = true
        }
        yield refillSnapshotBodies(frame, sessionId)
      }
      return
    }

    const tFollow = Date.now()
    if (cold) {
      coldOpen = { at: tFollow, sessionId }
      diag(`BEGIN ${sessionId} cold=true cap=${cap}`) //#FSP:1FD3A
      startLagMonitor(sessionId)
    }

    if (cold) {
      // 先做尾部读，**不要**同时把原实现跑起来。
      //
      // 原实现的完整解码是同步的、按 500 ms 切片占住事件循环（实测 45.6 MB 会话
      // 切成 5 段、每段 500~518 ms，占整个 open 的 75%）。一旦先启动它，尾部读的
      // 文件 I/O 回调就要排队等这些切片，实测被拖到 171 ms；而先做尾部读只要 65 ms。
      //
      // 更要紧的是那个 500 ms 的**第一片**：微任务优先级高于 I/O 与定时器，所以它
      // 会抢在快照真正写上线之前跑完，用户看到的就是「几秒之后才出字」。
      let snapshot
      try {
        // 把插件的取消信号一起传下去：尾部读内部的解压循环会检查它。
        // #16：使用合并后的信号（client signal + 插件 supersede signal），首个 next 前取消
        // 也必须能让宿主抛 AbortError；不能只传 `cancelSignal ?? signal`。
        snapshot = await tryTailFirst(ctx, sessionId, log, config, prefetch, merged)
      } catch (error) {
        // 输入缺陷（header 缺必填字段）必须**显式冒泡**给客户端，不许被"退回原实现"吞掉：
        // 其余尾部读异常仍按既有语义回落宿主原实现（宿主自己会完整解码，数据完整）。
        if (error?.code === FIRSTPAINT_HEADER_INCOMPLETE) {
          diag(`MISS tail-threw ${sessionId} ${String(error?.message ?? error)}`) //#FSP:2031C
          throw error //#FSP:2037B
        }
        log(`尾部读取异常，退回原实现：${String(error)}`)
        diag(`MISS tail-threw ${sessionId} ${String(error)}`) //#FSP:203ED
        snapshot = undefined
      }

      let inner
      let pending
      /**
       * 启动宿主原实现。
       *
       * 推迟到首帧之后启动不会漏事件：原实现在本体第一个 await 之前就建好
       * `EventListener`，而会话要等那次 await 里的 `usingObservation` 完成才会
       * 被 prepare/enter 变成 live；在那之前根本不可能产生属于本会话的事件。
       * 实测这段同步段只有 0.4~0.5 ms。
       */
      const startInner = () => {
        try {
          inner = original.call(this, request, merged)[Symbol.asyncIterator]()
          pending = inner.next()
          // 立刻观察拒绝，避免未处理拒绝。
          void pending.catch(() => undefined)
          return true
        } catch (error) {
          log(`启动原实现失败，直接转交：${String(error)}`)
          diag(`MISS inner-start-failed ${sessionId} ${String(error)}`) //#FSP:207A1
          inner = undefined
          pending = undefined
          return false
        }
      }

      if (snapshot !== undefined) {
        const tEmit = Date.now()
        diag(`EMIT ${sessionId} firstpaint=${tEmit - tFollow}ms`) //#FSP:2089D
        // 冷会话首帧交出后**仍然**标记 settled，但它 `cold=true`，
        // 驱逐判定里依然会被中断——因为首帧之后还有秒级的完整解码
        // 在抢主线程，那才是必须打断的部分。
        if (entry !== undefined) entry.settled = true
        // W3 读面闭环：这条会话若在最近一次写后自检报过失败，打开即留硬码。
        reportPostcheckFailureOnRead(sessionId ?? '')
        yield snapshot
        // 让出一次完整的事件循环：把已排队的 socket 写冲出去，让渲染进程真的
        // 收到并画出这一帧。这一步之后才允许解码开始抢主线程。
        const tFlush = Date.now()
        await new Promise(resolve => setTimeout(resolve, 0))
        diag(`FLUSH ${sessionId} flushWait=${Date.now() - tFlush}ms`) //#FSP:20BF2
        if (!startInner()) return
        try {
          // #16 首屏状态：快速首屏可能缺 projections.asOfSeq / assistantStream.revision 旧于宿主；
          // 不能永久缺，也不能把宿主 opening 丢成“等价”。先看状态，再按 cursor 补事件。
          const opening = await pending
          diag(`OPENING ${sessionId} resumeWatch=${Date.now() - tEmit}ms afterEmit total=${Date.now() - tFollow}ms cursor=${opening.done === true ? 'done' : opening.value?.cursor}`) //#FSP:20D8D
          if (opening.done === true) return
          // ## issue #16 / 2：快速首屏与宿主首屏 cursor 不一致 → 补齐中间事件，**不丢第二份**
          //
          // 快速尾读 cursor 可能落后于宿主 opening（宿主恢复未闭合 turn 会补 synthetic
          // closers；或首屏后、宿主快照前又写入了事件）。旧实现无条件丢弃 opening，
          // 客户端永远收不到中间 seq。现在按 cursor 比较：能按 opening.records 逐条补齐就
          // 逐条 yield（客户端看到增量 8/9/10…）；有空洞/宿主更旧时用整份 opening 重新同步。
          let lastCursor = typeof snapshot.cursor === 'number' ? snapshot.cursor : -1
          if (opening.value?.type === 'snapshot') {
            const hostCursor = typeof opening.value.cursor === 'number' ? opening.value.cursor : lastCursor
            const hostRevision = opening.value.assistantStream?.revision ?? 0
            const fastRevision = snapshot.assistantStream?.revision ?? 0
            const stateStale = (snapshot.projections === undefined && opening.value.projections !== undefined)
              || hostRevision > fastRevision
            if (stateStale && hostCursor >= lastCursor) {
              // 用宿主 opening 做一次**状态修正快照**（含 projections/asOfSeq 与 assistant revision）。
              // 快速首屏已先画出；这帧在其后合并 opening，不新增读盘点，也不丢中间事件。
              const resync = refillSnapshotBodies(opening.value, sessionId)
              yield resync
              lastCursor = hostCursor
              diag( //#FSP:214B8
                `HISTORY-STATE-RESYNC ${sessionId} fastRev=${fastRevision} hostRev=${hostRevision}`
                + ` fastProj=${snapshot.projections === undefined ? 'no' : 'yes'}`
                + ` hostProj=${opening.value.projections === undefined ? 'no' : 'yes'}`
                + ` cursor=${hostCursor} path=opening-snapshot at=index.js:follow`,
              )
            } else if (hostCursor > lastCursor) {
              const records = Array.isArray(opening.value.records) ? opening.value.records : []
              const missing = []
              for (const record of records) {
                const event = record?.event ?? record
                const seq = typeof event?.seq === 'number' ? event.seq : undefined
                if (seq !== undefined && seq > lastCursor && seq <= hostCursor) missing.push(event)
              }
              if (missing.length === hostCursor - lastCursor) {
                for (const event of missing) {
                  yield { type: 'event', event }
                  lastCursor = event.seq
                }
                diag( //#FSP:21907
                  `HISTORY-CURSOR-GAP ${sessionId} fast=${String(lastCursor - missing.length)}`
                  + ` host=${hostCursor} forwarded=${missing.length} path=entries`
                  + ' at=index.js:follow（按 opening.records 补齐，不丢第二份首屏）',
                )
              } else {
                // 补不齐（records 不支持逐 seq / 有空洞）→ 整份宿主 opening 重新同步。
                const resync = refillSnapshotBodies(opening.value, sessionId)
                yield resync
                lastCursor = hostCursor
                diag( //#FSP:21B6B
                  `HISTORY-CURSOR-GAP ${sessionId} fast=${String(snapshot.cursor)} host=${hostCursor}`
                  + ` forwarded=resync path=snapshot at=index.js:follow`,
                )
              }
            } else if (hostCursor < lastCursor) {
              diag( //#FSP:21C91
                `HISTORY-CURSOR-GAP ${sessionId} fast=${lastCursor} host=${hostCursor}`
                + ' path=host-older at=index.js:follow（保留快速首屏，后续增量按 lastCursor 去重）',
              )
            }
          }
          // 首屏之后的完整读取是最贵的一段（秒级同步解码）。
          // 被新会话取代时：停掉后台解码（不再抢主线程），但**不结束这条流**（R2）。
          for (;;) {
            if (stopForSuperseded()) {
              // 到点（60 s）强制 finish；客户端自己放弃则本就该结束。
              await holdOpenUntilClientAborts(signal, cancelSignal, sessionId)
              return
            }
            if (aborted() && !stopForSuperseded()) return
            const next = await inner.next()
            if (next.done === true) return
            // #16：补齐 opening 后，宿主流若还回放 <= lastCursor 的帧则去重，绝不倒退。
            const nextEvent = next.value?.event ?? next.value
            const nextSeq = typeof nextEvent?.seq === 'number' ? nextEvent.seq : undefined
            if (nextSeq !== undefined && nextSeq <= lastCursor) continue
            if (nextSeq !== undefined) lastCursor = nextSeq
            yield next.value
          }
        } finally {
          await inner.return?.(undefined)
        }
        return
      }

      // 尾部读没成功：回到原实现，先启动再把它的首帧转交（若有瘦身事件同样补正文）。
      //
      // PR #4 诉求 7：这条回退分支早先原样透传。但「尾部读失败」恰恰常发生在
      // 瘦身会话上（`coldLogMemo` 命中时文件句柄/索引状态与常规路径不同），
      // 一旦透传，用户看到的就是整屏空正文。
      if (startInner()) {
        try {
          const first = await pending
          if (first.done === true) return
          yield refillSnapshotBodies(first.value, sessionId)
          for (;;) {
            if (stopForSuperseded()) {
              // 到点（60 s）强制 finish；客户端自己放弃则本就该结束。
              await holdOpenUntilClientAborts(signal, cancelSignal, sessionId)
              return
            }
            if (aborted() && !stopForSuperseded()) return
            const next = await inner.next()
            if (next.done === true) return
            yield refillSnapshotBodies(next.value, sessionId)
          }
        } finally {
          await inner.return?.(undefined)
        }
        return
      }
    }

    // 兜底透传：同样逐帧补正文（PR #4 诉求 7）。
    // 这条分支覆盖「热会话无需收窄」「非会话地址」「冷开尾部读与启动双双失败」
    // 三种情形，早先直接 `yield*` 透传，瘦身会话首屏必空。
    for await (const frame of original.call(this, request, merged)) {
      yield refillSnapshotBodies(frame, sessionId)
    }
  }

  Object.defineProperty(proto, 'follow', {
    value: follow,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  // 存还原函数本身，而不是 `true`：下一次 HMR 装载要能借此摘掉旧包装。
  proto[PATCHED] = restore
  log('SessionController.follow 已替换为尾部优先实现')

  function restore() {
    // 迟到的旧 restore 不得摘掉已经装上的新补丁：只有当前 follow 仍是自己
    // 装的那个时才还原。HMR 下旧 fiber 的 cleanup 可能晚于新 fiber 的 apply。
    if (proto.follow !== follow) {
      log('还原跳过：当前 follow 已不是本次安装的实现')
      return
    }
    Object.defineProperty(proto, 'follow', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
    stopLagMonitor()
    log('SessionController.follow 已还原')
  }

  return restore
}

// ---------------------------------------------------------------------------
// 窗口化骨架写盘守卫：共享判据（模块级）
//
// 骨架**绝不能**落盘：`message.content=[]`（消息类）或 `tool/call.arguments=''`
// 写进 `session.v4.jsonl.zstd` 就是**永久数据损坏**——persistence 实测：这样的
// 文件 re-read 零报错（`decodeStoredLog` 照收），没有任何事后发现的机会。
//
// 判据全部**只看事件本身**（不读盘，正常发消息的批次零 I/O）：
//   1. 进程内标记：`isSkeletonEvent` / `isSlimmedEvent`（WeakSet，克隆后失效）；
//   2. 克隆安全的合成 id：`skeleton-<seq>`（`hasSyntheticId`，JSON 往返仍保留）；
//   3. 正文形状：消息类 `content` 是非空数组、`tool/call` 的 `arguments` 非空串。
// 结构事件（permission/preset、turn/start、step/start …）本来就没有正文，
// 绝不能被算成「空正文」——`.107` 就是因此把整批误拒（count=36604）。
// ---------------------------------------------------------------------------

/** message 类事件：正文放在 `content` 数组里（骨架是 `[]`）。 */
const GUARD_MESSAGE_TYPES = new Set([
  'user/message', 'system/message', 'developer/message', 'assistant/message', 'tool/result',
])

/**
 * issue #13 第 3 条（2026-12-14）：**允许合法空正文**的消息类型（`isLegitEmptyWithoutShellEvidence` 专用）。
 *
 * 允许的消息类：实测源文件里确实存在 `data:{}` / `content: []` 的真身（见 `shell-shape.js:488-492`）。
 * `user/message` 也在列：宿主 `dsh-api-session-controller.prompt()` 对 `request.content.length === 0`
 * 的 continuation 会创建空正文 user/message（`content: []`）并 append（审计 P0-1；此前误按
 * 「宿主不允许空用户正文」拒绝，导致外层 `repair()` 抛 `WRITEGUARD-REJECT`、宿主 `drainPaused`
 * 卡死后续消息）。无任何壳证据的空 user/message 是合法空正文，必须放行；带骨架/瘦身标记、
 * 合成 id、强壳证据或前缀区间的仍由前面的证据判据拒绝。
 * `tool/result` 不在此列（它的空正文另有判定）。
 */
const LEGIT_EMPTY_ALLOWED_TYPES = new Set([
  'user/message', 'system/message', 'developer/message', 'assistant/message',
])

/**
 * 找 `persistBatch` 的挂载点（写盘守卫要包在那个对象上）。
 *
 * **根因修复**：早先只遍历 `Object.getPrototypeOf(target)` 原型链，遇到代理
 * 包装 / class field / 实例自有方法的 persistence 就误判成「没有写盘入口」，
 * 整层守卫静默缺席。现在按「原型链 → 属性可访问」两段找，并把挂载点返回给
 * 调用方（它负责在上面 defineProperty 与还原）。
 *
 * @param {object | undefined} target - `ctx.sessionPersistence`。
 * @returns {object | undefined} 挂载点（原型或实例本身）；确实没有写盘方法时 undefined。
 */
function findPersistBatchOwner(target) {
  if (target === null || target === undefined) return undefined
  for (let p = Object.getPrototypeOf(target); p !== null; p = Object.getPrototypeOf(p)) {
    if (typeof Object.getOwnPropertyDescriptor(p, 'persistBatch')?.value === 'function') return p
  }
  // 方法可访问但不在原型链上（代理透出 / 实例自有）：把实例当挂载点。
  return typeof target.persistBatch === 'function' ? target : undefined
}

/**
 * 取 message 类事件的正文块数组。
 *
 * `undefined` 表示这条事件**本来就没有 content 容器**：磁盘上真实存在
 * `developer/message` / `system/message` 的 `data: {}`（结构事件，实测 76 条），
 * 它们不是壳，不能判成「正文为空」。
 *
 * @param {object} event - 会话事件。
 * @returns {readonly unknown[] | undefined} 正文块数组。
 */
function messageContentOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  const data = event.data
  if (data === null || typeof data !== 'object') return undefined
  const content = event.type === 'user/message' ? data.content : data.message?.content
  return Array.isArray(content) ? content : undefined
}

/**
 * 消息类事件的正文是否为空。
 *
 * `content: []` 是骨架；`content` **存在但不是数组**同样按空处理（形状被压坏）。
 * `content` 缺失（`data` 里根本没有消息体）**不算空**：那是合法的结构事件。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 正文是否为空。
 */
function messageBodyEmpty(event) {
  const content = messageContentOf(event)
  if (content !== undefined) return content.length === 0
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  const message = event.type === 'user/message' ? data : data.message
  if (message === null || typeof message !== 'object') return false
  return Object.hasOwn(message, 'content')
}

/**
 * `tool/call` 的 `arguments` 是否为空。
 *
 * 宿主契约里它是**字符串**（`dsh-session/src/types.ts`：`arguments: string`，
 * 即序列化后的 JSON；无参工具是 `'{}'`——非空），骨架会把载荷串清成 `''`。
 * 所以「空」只可能是壳，正常无参工具不会被误判。
 *
 * @param {unknown} argumentsValue - `event.data.arguments`。
 * @returns {boolean} 是否为空。
 */
function toolArgumentsEmpty(argumentsValue) {
  if (argumentsValue === undefined || argumentsValue === null || argumentsValue === '') return true
  if (Array.isArray(argumentsValue)) return argumentsValue.length === 0
  if (typeof argumentsValue === 'object') return Object.keys(argumentsValue).length === 0
  return false
}

/**
 * 「合法空正文」判据（**只用于放行，不用于判壳**）：无任何壳证据 + 该类型本来就允许空。
 *
 * 真机事故（2026-12-10）：`seq=66030` 是**尾部真身**、内容合法为空，却被
 * `shellReasonOf` 的 `empty-content` 无条件判壳 → 整批拒写（用户消息发不出去且无报错）。
 * 壳的"空"与合法的"空"必须分开：
 *   - 有**任何**壳证据（进程内标记 / 合成 id / 瘦身标记 / `shellEvidenceOf` 任意一条 /
 *     `data.__sfpShell`）→ 不是合法空，仍交 `shellReasonOf` 判壳并拒写；
 *   - 无证据且类型是消息类 → 只认 `messageBodyEmpty`（**仅空正文这一条**）；
 *   - `tool/call` → 只认 `toolArgumentsEmpty`；
 *   - 其它类型 → false（结构事件不参与）。
 *
 * @param {object} event - 待写事件。
 * @returns {boolean} 是否可判为合法空正文并放行。
 */
export function isLegitEmptyWithoutShellEvidence(event, sessionId) {
  if (event === null || typeof event !== 'object') return false
  if (isSkeletonEvent(event)) return false
  if (hasSyntheticId(event)) return false
  if (isSlimmedEvent(event)) return false
  let evidence = []
  try {
    evidence = shellEvidenceOf(event)
  } catch (error) {
    // ## W7 修复（2026-12-13）：证据收集失败 = **判据不可用 = 不是合法空正文**
    //
    // 它决定 `isLegitEmptyWithoutShellEvidence()` 是否放行一条正文为空的待写事件。
    // 早先这里 catch 后 `evidence = []`，于是「**不知道**有没有壳证据」被当成
    // 「**确定没有**壳证据」→ 壳/瘦身占位正文可能被判"合法空"放行、写进磁盘
    // （重读零报错，不可逆）。
    // 而同一事件在 `shellReasonOf` 里被判 `evidence-threw`（**壳**）——
    // 两处判据相反，于是 `findFirstShellSkippingLegitEmpty` 会「判壳 + 放行」。
    // 现在与 `shellReasonOf` 同向：**不放行**（返回 false），码 + 计数照旧。
    noteSuppressed('index.shell-evidence', error, diag)
    return false
  }
  // ## 只有**强证据**是硬否决票
  //
  // 合法空正文（`content: []`）本身必然带 `payload-emptied:data.content` 的**弱证据** ——
  // 若拿"任何证据"当否决，真机那条合法空消息仍然会被拒（验收 ① 就永远红）。
  if (Array.isArray(evidence) && evidence.some(isStrongShellEvidence)) return false
  if (event.data !== null && typeof event.data === 'object' && event.data.__sfpShell === true) return false
  // ## 弱证据：**只有**「确知落在壳化区间」或「载荷面判不了」才判壳
  //
  // 否则：只带弱证据的历史壳 / slim 产物会被判"合法空"放行 → 壳进盘，
  // 违反 `write-path-never-persists-shell`。
  //
  // ## P0-empty-content（2026-12-14）：删掉「拿不到 prefixLength ⇒ 判壳」
  //
  // 旧代码末尾有一行 `if (!(prefixLength > 0)) return false`，把「**拿不到列存记录**」
  // 等同于「**落在壳化区间**」—— 这是以偏概全。真机事故：fork 的父会话做**整份物化**时
  // 根本没有列存记录（`compactWriteHint` 返回 undefined）→ `prefixLength = 0` → 那条
  // `developer/message`（`content: []`，合法空正文）被判 `empty-content` → 整批拒写。
  // 而 `shell-shape.js:488-492` 的裁定明写：`developer/message` 的 `data:{}` 是**弱证据**
  // `message-shape-suspect`，盘上还是 `{}` 就按合法空正文放行、绝不用强证据打死整批。
  //
  // 现在：
  //   1. `hint` 存在且 `seq < hint.prefixLength` → **真在前缀区间** → 判壳（硬否决，不变）；
  //   2. `hint` 缺失 = 无列存前缀 = **不在**壳化区间 → 再看 `payloadSurfaceOf` 三态：
  //      - `known-empty` → 合法空正文 → **放行**（计 `emptyContentAllowed`）；
  //      - `known-real` / `unknown` → 仍判壳（计 `emptyContentRejected`）；
  //   3. `unknown` 一律保守判壳（判不了的绝不冒充空正文）。
  const weak = Array.isArray(evidence) ? evidence.filter(isWeakShellEvidence) : []
  if (weak.length > 0) {
    const hint = typeof compactWriteHint === 'function' ? compactWriteHint(sessionId) : undefined
    const inPrefix = hint !== undefined
      && Number.isSafeInteger(hint.prefixLength) && hint.prefixLength > 0
      && typeof event.seq === 'number' && event.seq < hint.prefixLength
    if (inPrefix) {
      // 审计 #7.1（2026-12-14）：与 `SFP-WRITE-WEAK-NOT-KNOWN-EMPTY` **各自独立**的只打一次闩锁。
      // 旧实现共用一个 `weakShellGuardLogged`，先命中哪个就把另一个的日志**永久吞掉**。
      if (!weakShellInPrefixLogged) {
        weakShellInPrefixLogged = true
        diag( //#FSP:254FC
          `SFP-WRITE-WEAK-SHELL-GUARD id=${String(sessionId).slice(0, 8)} seq=${String(event.seq)}`
          + ` weak=[${weak.slice(0, 4).join(',')}] prefixLength=${hint.prefixLength}`
          + ' at=index.js:isLegitEmptyWithoutShellEvidence（弱证据落在前缀区间 → 仍判壳，不许当合法空正文放行）',
        )
      }
      shellReasonStats.emptyContentRejected += 1
      return false
    }
    // 不在壳化区间：只有**三态判定为确定空正文**才放行，其余（known-real / unknown）仍判壳。
    if (payloadSurfaceOf(event) !== PAYLOAD_SURFACE_KNOWN_EMPTY) {
      shellReasonStats.emptyContentRejected += 1
      if (!weakShellNotKnownEmptyLogged) {
        weakShellNotKnownEmptyLogged = true
        diag( //#FSP:25802
          `SFP-WRITE-WEAK-NOT-KNOWN-EMPTY id=${String(sessionId).slice(0, 8)} seq=${String(event.seq)}`
          + ` type=${String(event.type)} surface=${String(payloadSurfaceOf(event))}`
          + ' at=index.js:isLegitEmptyWithoutShellEvidence（不在前缀区间但载荷面判不了 → 仍判壳）',
        )
      }
      return false
    }
    shellReasonStats.emptyContentAllowed += 1
  }
  const type = event.type
  // ## P0-1（2026-12-15）：`user/message` 的空正文**合法**
  //
  // 宿主 `dsh-api-session-controller.prompt()` 对 `request.content.length === 0` 的 continuation
  // 会创建 `user/message{content:[]}` 并 append；此前按「宿主不允许空用户正文」拒绝，
  // 外层 `repair()` 因此抛 `WRITEGUARD-REJECT`、宿主 `drainBuffered` 失败后置 `drainPaused`，
  // 后续该会话新消息全部不再落盘（只能重启）。现在把 `user/message` 纳入
  // `LEGIT_EMPTY_ALLOWED_TYPES`：无任何壳证据（骨架/瘦身标记、合成 id、强壳证据、前缀区间）
  // 的空正文视为合法空，放行；有证据的仍走前面的拒绝分支。
  // ⚠ `GUARD_MESSAGE_TYPES` 在其它分支（`:2994`/`:3421`）的用途保持不变。
  if (LEGIT_EMPTY_ALLOWED_TYPES.has(type)) return messageBodyEmpty(event)
  // `tool/call` 的**空 `arguments`** 不在本判据内放行：
  // 宿主契约里无参工具的 `arguments` 是 `'{}'`（非空），空串只可能是壳（见 `toolArgumentsEmpty` 注释）。
  return false
}

/** `SFP-WRITE-WEAK-SHELL-GUARD`（弱证据落在前缀区间）只打一次。 */
let weakShellInPrefixLogged = false
/** `SFP-WRITE-WEAK-NOT-KNOWN-EMPTY`（不在前缀但载荷面判不了）只打一次。 */
let weakShellNotKnownEmptyLogged = false

/**
 * 整批复检：找出第一条**真壳**，同时收集可放行的合法空正文 seq。
 *
 * 与 {@link findFirstShellInBatch} 的唯一区别：合法空正文条目（无壳证据）**跳过**，
 * 不再把"本来就地空"判成壳。带证据的壳行为完全不变（仍返回，调用方拒批）。
 *
 * @param {readonly object[]} events - 待写批次。
 * @returns {{ shell: object | undefined, legitEmptySeqs: number[] }} 真壳与放行的合法空正文 seq。
 */
export function findFirstShellSkippingLegitEmpty(events, sessionId) {
  if (!Array.isArray(events)) return { shell: undefined, legitEmptySeqs: [] }
  let shell
  const legitEmptySeqs = []
  for (const event of events) {
    const reason = shellReasonOf(event)
    if (reason === undefined) continue
    if (isLegitEmptyWithoutShellEvidence(event, sessionId)) {
      if (typeof event?.seq === 'number') legitEmptySeqs.push(event.seq)
      legitEmptyPassed += 1
      continue
    }
    // 不早退：继续扫完整批，把后面可放行的合法空正文也记录上（日志能解释"拒的是哪条"）
    if (shell === undefined) {
      shell = { seq: typeof event?.seq === 'number' ? event.seq : undefined, type: event?.type, reason }
    }
  }
  return { shell, legitEmptySeqs }
}

/** 合法空正文放行累计（`findFirstShellSkippingLegitEmpty` 消费方打码用）。 */
let legitEmptyPassed = 0
/** `SFP-WRITE-LEGIT-EMPTY-INDEX` 只打一次（避免每批刷屏）。 */
let legitEmptyIndexLogged = false

/**
 * 打一次「合法空正文已放行」的收据（`findFirstShellSkippingLegitEmpty` 的两个消费点共用）。
 *
 * @param {string} sessionId - 会话 id。
 * @param {readonly number[]} seqs - 被放行的合法空正文 seq。
 * @returns {void}
 */
function logLegitEmptyIndex(sessionId, seqs) {
  if (legitEmptyIndexLogged || !Array.isArray(seqs) || seqs.length === 0) return
  legitEmptyIndexLogged = true
  diag( //#FSP:2669D
    `SFP-WRITE-LEGIT-EMPTY-INDEX id=${String(sessionId).slice(0, 8)}`
    + ` seqs=[${seqs.slice(0, 8).join(',')}] count=${seqs.length}`
    + ' at=index.js:repair（无任何壳证据的合法空正文 → 放行，不拒批）',
  )
}

/**
 * 廉价空载荷统计（**不读盘**）：只统计「本来该有正文」的两类事件。
 *
 * 与 `WRITEGUARD-EMPTY-BODY` 的口径完全一致：结构事件单独计、不参与判定。
 *
 * @param {readonly object[]} events - 待写批次。
 * @returns {{emptyMessage: number, emptyToolCall: number, structural: number}} 分档计数。
 */
function countEmptyPayload(events) {
  let emptyMessage = 0
  let emptyToolCall = 0
  let structural = 0
  if (!Array.isArray(events)) return { emptyMessage, emptyToolCall, structural }
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    if (GUARD_MESSAGE_TYPES.has(type)) {
      if (messageBodyEmpty(event)) emptyMessage += 1
    } else if (type === 'tool/call') {
      if (toolArgumentsEmpty(event.data?.arguments)) emptyToolCall += 1
    } else {
      structural += 1
    }
  }
  return { emptyMessage, emptyToolCall, structural }
}

/**
 * 输入校验失败文案：`[<SHIFT>] <原因码> id=… at=index.js:<函数名> detail`。
 *
 * 位移码占位 `[<SHIFT>]` 写成**字面量**（不是变量引用）：由 `seal-audit --write --fill-placeholders`
 * 统一回填，本文件不自行编号，也不与其它模块的码体系混用。
 *
 * 这两个原因码不是**事件作用域**的（`inheritedEventCount` / `header` 都是整体输入），
 * 所以不带 `seq=`，也不编造占位值。
 *
 * @param {string} reason - 原因码。
 * @param {string | undefined} id - 会话 id。
 * @param {string} site - 本文件内的函数名。
 * @param {string} detail - 具体字段/类型信息。
 * @returns {string} 固定格式的诊断文案。
 */
function invalidInputLine(reason, id, site, detail) {
  // 不带位移码：本 helper 被多个原因码共用（`reason` 是入参），填任何单码都是错归因；
  // 位移定位靠**各调用点自己**的行尾 `//#FSP` 槽位。
  return `${reason} id=${String(id)} at=index.js:${site} ${detail}`
}

/** 原因码：写盘包装收到的 `inheritedEventCount` 是**非法值**（非安全非负整数）。 */
const INHERITED_COUNT_INVALID = 'SFP-INDEX-INHERITED-INVALID'

/**
 * 归一化并校验 `inheritedEventCount`（`persistBatch` / `materialize` 的继承段长度）。
 *
 * ## 口径（与宿主 `toHeaderLine` 完全一致）
 *
 * - `undefined` / `null` = **宿主合法缺省**（宿主自己就是 `inheritedEventCount ?? 0`）→ 视为 `0`，
 *   **不抛、不打码**；
 * - 安全非负整数 → 原值返回；
 * - 其余（负数 / 非安全整数 / 非 number：`'x'`、`NaN`、`Infinity`…）→ 抛
 *   `SFP-INDEX-INHERITED-INVALID`（带 `got` / `typeof`）。
 *
 * 为什么只拦非法值、不拦缺省：宿主 `appendLines` 根本不用这个参数、
 * `toHeaderLine` 又用 `?? 0` 兜底，所以「缺省」在宿主侧是**正常路径**；
 * 把它打成写失败会让正常发消息直接报错。而非法值不会报错、只会把继承段写错 —— 必须拦。
 *
 * @param {string | undefined} id - 会话 id（仅用于文案）。
 * @param {unknown} value - 待归一化/校验的值。
 * @param {string} site - 调用方函数名（`persistBatch` / `materialize`）。
 * @returns {number} 归一化后的继承段长度（`undefined`/`null` → `0`）。
 */
function normalizedInheritedEventCount(id, value, site) {
  if (value === undefined || value === null) return 0
  if (Number.isSafeInteger(value) && value >= 0) return value
  throw new Error( //#FSP:27560
    invalidInputLine(
      INHERITED_COUNT_INVALID, id, site,
      `got=${String(value)} typeof=${typeof value}`
      + '（只接受安全非负整数；undefined/null 是宿主合法缺省，等价 0）',
    ),
  )
}

/** 原因码：首屏 snapshot 的 header 缺**硬性**字段（`id` / `version`）或类型不对。 */
const FIRSTPAINT_HEADER_INCOMPLETE = 'SFP-INDEX-HEADER-INCOMPLETE'

/** 原因码：首屏 header 的**展示元数据**（`createdAt` / `isSeeded`）缺失或被降级（不打死首屏）。 */
const FIRSTPAINT_HEADER_DEGRADED = 'SFP-INDEX-HEADER-DEGRADED'

/** 首屏诊断统计（离线探针可读；不导出可变对象）。 */
const firstPaintStats = { headerDegraded: 0, snapshotRefillFailures: 0 }

/**
 * 写盘相关计数的**模块级容器**（W3，2026-12-13）：写后自检只出收据不再抛，
 * 失败次数必须可观测，所以单独留计数器（与 `write-guard` 自己的 stats 分离：
 * 那是内层回补计数，这里是稳定的外层自检计数）。
 * 键名与诊断码一一对应：`postcheckFailures` ↔ `WRITEGUARD-POSTCHECK-FAIL*`。
 */
const writePathStats = {
  postcheckFailures: 0,
  /**
   * C1（2026-12-14）：写后自检里**为整批建数组/Set** 的次数。
   *
   * 红线 1 要求：不允许对完整 `written` 建任何容器。当前实现按尾窗索引取值、
   * 对磁盘读回的 `events`（本身就是尾窗）线性扫描，**不再有任何全批分配**，
   * 所以这个计数只在定义里出现、恒为 0 —— 它就是「这条红线没有被破坏」的自证。
   */
  postcheckFullBatchArrays: 0,
  postcheckPasses: 0,
  /** item 3：写后自检遇到合法空正文（无壳证据）而放行的条数。 */
  postcheckLegitEmptySkipped: 0,
  /**
   * W5（2026-12-14）：写后自检**跳过**的分原因计数（`Map<reason, count>`）。
   *
   * 用 `Map` 而不是普通对象：`reason` 是有界枚举，但用 Map 避免原型链键名（`__proto__`）
   * 之类的意外；模块级持有 ⇒ 热重载后新实例仍能看到累计值。
   * 只在「跳过」分支写入（见 `logPostcheckSkip`），正常完成的批次**不碰**它。
   */
  postcheckSkip: new Map(),
  /**
   * W3 读面闭环（2026-12-13）：写后自检报失败、但宿主/agent-loop 未必读 `postcheck` 收据，
   * 于是“写坏了”只能靠日志。这里把**失败过的会话 id** 记下来，读面（`prepare` 之后）
   * 对它们 fail-closed：命中即打一条可 grep 的硬码并计数，让读侧一定看得见。
   * 只保留最近 RECENT_POSTCHECK_FAIL_MAX 个 id（会话不会无限累积）。
   */
  failedSessionIds: new Set(),
  /** W3（2026-12-13）：写成功后清除的失败记录条数（与 `postcheckFailures` 对账）。 */
  postcheckCleared: 0,
}


/** W3 读面闭环：失败会话 id 的保留上限（够定位最近几次写坏，不会无限累积）。 */
const RECENT_POSTCHECK_FAIL_MAX = 32

/** W5（2026-12-14）：同一原因每累计这么多次就**重打一行** `WRITEGUARD-POSTCHECK-SKIP`。 */
const POSTCHECK_SKIP_RELOG_EVERY = 100

/**
 * W5：把跳过计数渲染成汇总用的 `reason:count` 串（全零时返回 `''`，调用方据此不打印）。
 *
 * @returns {string} 形如 `large-batch:312,timeout:4`；无跳过时 `''`。
 */
function postcheckSkipLine() {
  const bucket = writePathStats.postcheckSkip
  if (bucket === undefined || bucket.size === 0) return ''
  const parts = []
  for (const [reason, count] of bucket) parts.push(`${reason}:${count}`)
  return parts.join(',')
}

/** `SFP-READ-POSTCHECK-FAILED` 只打一次（其余只计数）。 */
let readPostcheckFailLogged = false

/**
 * W3（2026-12-13）：记录一个「写后自检报失败」的会话 id。
 *
 * 背景：自检发生在 vendor `handle.sync()` **之后**，此时再抛错会让宿主 reject 而磁盘已写成功
 * （同 seq 重试 → `PUSH-CONFLICT` / seq 空洞），所以写侧只能出 `postcheck.ok:false` 收据。
 * 但**宿主/agent-loop 未必读这个收据**——那样“写坏了”就只剩日志。这里把失败会话记下来，
 * 由读面（`prepare` 之后）在校验时 fail-closed，把可观测性补到**读侧**：
 *   - 读面命中 → 打 `SFP-READ-POSTCHECK-FAILED`（可 grep）+ 计数 `readPostcheckFailedHits`；
 *   - 未命中 → 行为零变化（正常路径一次 `Set.has`）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {void}
 */
function notePostcheckFailure(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  writePathStats.failedSessionIds.add(sessionId)
  // 有界：超限即丢最早的那个（Set 插入序），避免会话数无限累积。
  while (writePathStats.failedSessionIds.size > RECENT_POSTCHECK_FAIL_MAX) {
    const oldest = writePathStats.failedSessionIds.values().next()
    if (oldest.done === true) break
    writePathStats.failedSessionIds.delete(oldest.value)
  }
}

/**
 * 读面侧：该会话是否在最近一次写后自检里报过失败（fail-closed 判据）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 命中为 true。
 */
function hasPostcheckFailure(sessionId) {
  return typeof sessionId === 'string' && writePathStats.failedSessionIds.has(sessionId)
}
/**
 * W3（2026-12-13 裁决）：**写成功后清除**失败记录。
 *
 * 失败记录的生命周期必须闭环：只记不清会让同一 id 的会话每次重开都再报一次
 * `SFP-READ-POSTCHECK-FAILED`（历史失败被无限重放）。所以每次 `persistBatch`/`materialize`
 * **自检通过**（`postcheck.ok === true`）时删除该 id，并计 `postcheckCleared`。
 * 不删的只有一种：本批自检又失败了（由 `notePostcheckFailure` 重新写入，语义相同）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 本次是否真的清掉了记录（可观测）。
 */
function clearPostcheckFailure(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  if (!writePathStats.failedSessionIds.delete(sessionId)) return false
  writePathStats.postcheckCleared = (writePathStats.postcheckCleared ?? 0) + 1
  return true
}

/**
 * 读面闭环的落点：`prepare` 之后对**刚构造的会话**做一次判据。
 *
 * 为什么要挂在这里而不是 `eventAt`：`eventAt`/`snapshotEvents` 是热路径（每次快照逐条走），
 * 在这里做全局判据会把成本摊到每一次读；而「写坏了」的会话一旦被**打开**就应该立刻
 * 被看见，`prepare` 是每个会话必经且只走一次的位置（与本文件 surface-body 的补正文同一挂点）。
 *
 * fail-closed 的口径：**不改数据、不抛错**（抛错会把会话变成打不开），只打硬码 + 计数。
 * 真正的修复（从盘上回补 / 让用户重建）属于写入侧与后续路线，这里只保证「可见」。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 命中为 true。
 */
function reportPostcheckFailureOnRead(sessionId) {
  if (!hasPostcheckFailure(sessionId)) return false
  writePathStats.readPostcheckFailedHits = (writePathStats.readPostcheckFailedHits ?? 0) + 1
  if (!readPostcheckFailLogged) {
    readPostcheckFailLogged = true
    diag( //#FSP:2920C
      `SFP-READ-POSTCHECK-FAILED id=${String(sessionId)}`
      + ` hits=${String(writePathStats.readPostcheckFailedHits)}`
      + ' at=index.js:reportPostcheckFailureOnRead（该会话最近一次写盘后自检报过失败：读面 fail-closed，回盘/重建后再消失）',
    )
  }
  return true
}

/**
 * 读取首屏诊断统计（供离线自测；返回快照，避免外部改内部状态）。
 *
 * @returns {{headerDegraded: number, snapshotRefillFailures: number}} 计数器快照。
 */
export function firstPaintStatsOf() {
  return { ...firstPaintStats }
}

/**
 * 首屏 header **分级**校验（硬/软两级）。
 *
 * - **硬**：`id`（非空字符串）、`version`（有限数）缺失或类型错 → 抛
 *   `SFP-INDEX-HEADER-INCOMPLETE`：这两个缺了确实没法用（会话身份 / 格式代）。
 * - **软**：`createdAt` / `isSeeded` 缺失或类型错 → **不抛**：它们只是展示元数据，
 *   老会话/迁移会话可能本来就没有；打 `SFP-INDEX-HEADER-DEGRADED`，
 *   `firstPaintStats.headerDegraded += 1`，并让快照**不发该键**（而不是发 `undefined`）。
 *
 * @param {string} sessionId - 会话 id（仅用于文案）。
 * @param {unknown} header - `sessionPersistence.stat()` 返回的 header。
 * @returns {{ createdAtOk: boolean, isSeededOk: boolean }} 软字段是否可用于快照。
 */
function validateFirstPaintHeader(sessionId, header) {
  if (header === null || typeof header !== 'object') {
    const error = new Error(
      invalidInputLine(
        FIRSTPAINT_HEADER_INCOMPLETE, sessionId, 'tryTailFirst',
        `bad=[header:${header === null ? 'null' : typeof header}]（id/version 是硬性字段）`,
      ),
    )
    error.code = FIRSTPAINT_HEADER_INCOMPLETE
    throw error //#FSP:2990B
  }
  const hard = []
  const soft = []
  if (typeof header.id !== 'string' || header.id === '') hard.push(`id:${typeof header.id}`)
  if (typeof header.version !== 'number' || !Number.isFinite(header.version)) {
    hard.push(`version:${typeof header.version}`)
  }
  const createdAtOk = Number.isSafeInteger(header.createdAt)
    && header.createdAt >= 0
    && !Object.is(header.createdAt, -0)
  if (!createdAtOk) soft.push(`createdAt:${typeof header.createdAt}`)
  const isSeededOk = typeof header.isSeeded === 'boolean'
  if (!isSeededOk) soft.push(`isSeeded:${typeof header.isSeeded}`)
  if (hard.length > 0) {
    const error = new Error(
      invalidInputLine(
        FIRSTPAINT_HEADER_INCOMPLETE, sessionId, 'tryTailFirst',
        `bad=[${hard.join(',')}]（id/version 是硬性字段：缺了没法用，拒绝出首屏）`,
      ),
    )
    error.code = FIRSTPAINT_HEADER_INCOMPLETE
    throw error //#FSP:29CAB
  }
  if (soft.length > 0) {
    firstPaintStats.headerDegraded += 1
    diag( //#FSP:29D0D
      `[I29D0D]  ${FIRSTPAINT_HEADER_DEGRADED} id=${String(sessionId)}`
      + ` bad=[${soft.join(',')}] at=index.js:tryTailFirst`,
    )
  }
  return { createdAtOk, isSeededOk }
}

/**
 * 壳原因的统一文案：`<原因码> id=… seq=… at=index.js:<函数名>`（**不带位移码**，见 helper 注释）。
 *
 * 一个原因码只对应一个原因（见 {@link shellReasonOf} 的清单），不许把两个原因
 * 合并成一个码。
 *
 * @param {string} reason - `shellReasonOf` 返回的原因码。
 * @param {string | undefined} id - 会话 id。
 * @param {string | number | undefined} seq - 事件 seq。
 * @param {string} site - 本文件内的函数名（`repair` / `postcheckOf`）。
 * @returns {string} 固定格式的诊断文案。
 */
function shellReasonLine(reason, id, seq, site) {
  // 不带位移码：本 helper 被多个原因码共用（`reason` 是入参），填任何单码都是错归因；
  // 位移定位靠**各调用点自己**的行尾 `//#FSP` 槽位。
  return `${reason} id=${String(id)} seq=${String(seq)} at=index.js:${site}`
}

/**
 * 给写盘结果挂上**写后自检收据**（W3，2026-12-13）。
 *
 * 自检发生在 vendor `handle.sync()` 之后：数据已经 durability 落定，
 * 此时**不能再抛**（抛=宿主 reject 而磁盘已写成功，宿主按同 seq 重试 →
 * `SFP-COMPACT-PUSH-CONFLICT` / seq 空洞）。所以自检结论以收据形式返回：
 *
 *     fail  -> { ...result, ok: true, postcheck: { ok:false, reason, seq } }
 *     pass  -> 原样返回 result（不为正常路径加键，保持与基线逐字节一致）
 *
 * 语义：`ok:true` 表示**这次写盘成功**（不是"自检通过"）；`postcheck.ok=false`
 * 表示"已写成功但写后自检发现问题"，由诊断码 `WRITEGUARD-POSTCHECK-FAIL` 与计数
 * `postcheckFailures` 承担可观测性，不做拒写（拒写一律在 sync 之前的 `repair()`）。
 *
 * @param {unknown} result - 宿主原实现的返回值（可能是 undefined）。
 * @param {{ ok: boolean, reason?: string, seq?: number }} postcheck - 自检收据。
 * @returns {unknown} 带收据的返回值（自检通过时原样返回）。
 */
function attachWriteReceipt(result, postcheck) {
  if (postcheck === null || typeof postcheck !== 'object' || postcheck.ok !== false) return result
  const hostResult = result !== null && typeof result === 'object' ? result : {}
  // 收据只**追加**字段：宿主原有返回值里的键一个不动（否则会破坏调用方按返回值分支的逻辑）。
  return { ...hostResult, ok: true, postcheck: { ok: false, reason: postcheck.reason, seq: postcheck.seq } }
}

/**
 * 壳原因诊断统计（离线探针可读；不导出可变对象、不给默认假值）。
 *
 * `suspectPayload`：**形状像壳但没有强证据**的次数（合法空文本消息也长这样），
 * 这类只计数 + 打 `SFP-SHELL-PAYLOAD-SUSPECT`，**不拒写**。
 *
 * `evidenceThrew`：`shellEvidenceOf` 抛错（判据不可用）的次数 —— 此时 `shellReasonOf`
 * 返回 `'evidence-threw'`（判壳），所以它是「拒写」而不是「放行」，单独计数便于区分。
 */
const shellReasonStats = {
  suspectPayload: 0,
  evidenceThrew: 0,
  /** P0-empty-content（2026-12-14）：弱证据但是**确定为空正文**且不在壳化区间 → 放行。 */
  emptyContentAllowed: 0,
  /** 同场景但 `known-real` / `unknown`（判不了） → 仍判壳。 */
  emptyContentRejected: 0,
}

/**
 * 读取壳原因诊断统计（供离线自测；返回快照，避免外部改内部状态）。
 *
 * @returns {{suspectPayload: number, evidenceThrew: number, emptyContentAllowed: number, emptyContentRejected: number}} 计数器快照。
 */
export function shellReasonStatsOf() {
  return { ...shellReasonStats }
}

/**
 * 取事件自带的 id（只读；没有就返回 undefined，不在文案里编造值）。
 *
 * @param {object} event - 会话事件。
 * @returns {string | undefined} message id / user/message 的 id。
 */
function shellEventIdOf(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  const message = event.type === 'user/message' ? data : data.message
  if (message === null || typeof message !== 'object') return undefined
  return typeof message.id === 'string' ? message.id : undefined
}

/**
 * 弱证据：形状命中但三条强证据都不成立 → 只计数 + 打 SUSPECT 诊断，**不拒写**。
 *
 * ## 为什么不能凭形状拒写
 *
 * `lib/windowed-log.js` 记载磁盘上存在 1,908 条真身就是「`content` 全是空文本块」
 * 的合法消息；`shellEvidenceOf` 只给出 `payload-emptied:*` 弱证据，分不出
 * 「只清 text 的壳」与「合法的空文本消息」。只凭形状拒写 = 用户发一条空文本消息会被拒写 —— 那是把崩溃推给用户。
 *
 * @param {object} event - 会话事件。
 * @returns {void}
 */
function noteSuspectShellPayload(event) {
  shellReasonStats.suspectPayload += 1
  diag(shellReasonLine('SFP-SHELL-PAYLOAD-SUSPECT', shellEventIdOf(event), event?.seq, 'shellReasonOf')) //#FSP:2B0E2
}

/**
 * 「这条事件是不是壳」统一判据（写前整批复检 / 写后自检共用）。
 *
 * ## 多重证据规则（不许只凭形状拒写）
 *
 * 证据分级**全部来自 `lib/shell-shape.js`**（与 `windowed-log.js` / `write-guard.js`
 * 同一套 API，避免两处判据漂移）：
 *
 *     shellEvidenceOf(event)          // string[]：强证据在前、弱证据在后
 *     isStrongShellEvidence(name)    // synthetic-id / time-zero / source-missing-provider-model
 *     isWeakShellEvidence(name)      // payload-emptied:<路径>
 *
 * **既有 5 个原因（行为一律不变，真拦）**
 *
 * | 原因码 | 判据 | 克隆后仍可判 |
 * |---|---|---|
 * | `skeleton-marker` | 进程内骨架标记（`isSkeletonEvent`） | 否（WeakSet 不跨克隆） |
 * | `synthetic-id` | 合成 id `skeleton-<seq>`（`hasSyntheticId`；同时是强证据之一） | 是 |
 * | `slimmed-marker` | 瘦身占位标记（`isSlimmedEvent`） | 否（WeakSet 不跨克隆） |
 * | `empty-content` | 消息类 `content` 为空 / 非数组 | 是 |
 * | `empty-arguments` | `tool/call.arguments` 为空 | 是 |
 *
 * **强证据（任一命中 → 判壳并拒写）**
 *
 * | 原因码 | 证据名（来自 `shellEvidenceOf`） |
 * |---|---|
 * | `SFP-SHELL-PAYLOAD-EMPTY` | `synthetic-id` / `time-zero` / `source-missing-provider-model` |
 *
 * **弱证据（仅 `payload-emptied:*` → 不拒写）**
 *
 * | 原因码 | 行为 |
 * |---|---|
 * | `SFP-SHELL-PAYLOAD-SUSPECT` | 计数 `shellReasonStats.suspectPayload` + 一行诊断；`shellReasonOf` 返回 undefined（放行） |
 *
 * 弱证据不能拒写的理由：磁盘上存在真身就是「content 全是空文本块」的合法消息
 * （`lib/windowed-log.js` 记载 1,908 条），只凭形状拒写 = 用户发一条空文本消息
 * 会被拒写 —— 那是把崩溃推给用户。
 *
 * @param {object} event - 会话事件。
 * @returns {string | undefined} 壳的原因（见上表）；不是壳/仅疑似返回 undefined。
 */
function shellReasonOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  // ---- 既有 6 个判据：行为一律不变 ----
  if (isSkeletonEvent(event)) return 'skeleton-marker'
  if (hasSyntheticId(event)) return 'synthetic-id'
  if (isSlimmedEvent(event)) return 'slimmed-marker'
  const type = event.type
  if (GUARD_MESSAGE_TYPES.has(type)) {
    if (messageBodyEmpty(event)) return 'empty-content'
  } else if (type === 'tool/call') {
    if (toolArgumentsEmpty(event.data?.arguments)) return 'empty-arguments'
  }
  // ---- 证据分级：唯一判据源 lib/shell-shape.js ----
  //
  // W7（2026-12-13）：判据抛错 → `evidence-threw`（**判壳**），绝不冒泡、
  // 也绝不当「无证据」放行。与 `isLegitEmptyWithoutShellEvidence` 的
  // fail-closed 分支同向（两处必须同形，否则「判壳 + 放行」互相抵消）。
  let evidence
  try {
    evidence = shellEvidenceOf(event)
  } catch (error) {
    shellReasonStats.evidenceThrew += 1
    if (shellReasonStats.evidenceThrew === 1) {
      diag( //#FSP:2BD76
        `[I2BD76]  SFP-SHELL-EVIDENCE-THREW id=${String(shellEventIdOf(event))}`
        + ` seq=${String(event?.seq)} type=${String(event?.type)}`
        + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
        + ' at=index.js:shellReasonOf（证据收集抛错 → 判壳拒写，不冒泡）',
      )
    }
    return 'evidence-threw'
  }
  if (evidence.length === 0) return undefined
  // 强证据 → 判壳并拒写
  if (evidence.some(isStrongShellEvidence)) return 'SFP-SHELL-PAYLOAD-EMPTY'
  // 仅弱证据 → **不拒写**：计数 + 诊断，返回 undefined（放行）
  if (evidence.some(isWeakShellEvidence)) noteSuspectShellPayload(event)
  return undefined
}

/**
 * 整批找第一条壳（写前**硬闸门**；出口给离线自测，见 test.mjs 之外的临时脚本）。
 *
 * @param {readonly object[]} events - 待写批次。
 * @returns {{seq: number | undefined, type: string | undefined, reason: string} | undefined}
 *   第一条壳；整批干净返回 undefined。
 */
export function findFirstShellInBatch(events) {
  if (!Array.isArray(events)) return undefined
  for (const event of events) {
    const reason = shellReasonOf(event)
    if (reason !== undefined) {
      return { seq: typeof event?.seq === 'number' ? event.seq : undefined, type: event?.type, reason }
    }
  }
  return undefined
}

/**
 * 插件入口：安装运行时补丁，并注册还原。
 * @param {object} ctx - 插件上下文。
 * @param {object | undefined} config - 插件配置，由 Loader 传入而不是读 ctx.config。
 */
/**
 * 等 `sessionQuery` 服务就绪再安装补丁（apply 期拿不到服务时不再永久 SKIP）。
 *
 * 背景：插件模块已声明 `export const inject = [... 'sessionQuery' ...]`，正常 Cordis
 * 装载会等服务就绪才 apply；但嵌入/测试上下文或 loader 不尊重 inject 时，`ctx.sessionQuery`
 * 可能是 undefined，旧的 `ctx.effect(() => installX({ sessionQuery: ctx.sessionQuery }))`
 * 只会跑一次 → 打印 SKIP 后**永不重试**（fast-load/query-fast 整条失效，host 的
 * snapshotLive 逐事件 structuredClone 重新成为热路径）。这里：
 *   - 服务已就绪 → 与旧行为逐字节一致（直接 ctx.effect）；
 *   - 未就绪且 ctx.inject 可用 → 订阅服务出现后再装（其 effect 随子 fiber 释放）；
 *   - 都没有（老 ctx / 测试 mock）→ 仍按旧方式直接安装，保留 SKIP 诊断。
 *
 * @param {object} ctx - 插件上下文。
 * @param {string} label - effect 标签（卸载用）。
 * @param {(sessionQuery: object | undefined, scope: object) => (() => void) | void} build - 安装函数。
 */
export function installWithSessionQuery(ctx, label, build) {
  const serviceOf = (scope) => {
    try { return scope?.get?.('sessionQuery') ?? scope?.sessionQuery } catch { return undefined }
  }
  const direct = serviceOf(ctx)
  if (direct !== undefined && direct !== null) {
    ctx.effect(() => build(direct, ctx), label)
    return
  }
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['sessionQuery'], (injected) => {
        const svc = serviceOf(injected)
        if (svc === undefined || svc === null) return
        injected.effect(() => build(svc, injected), label)
      })
      return
    } catch { /* 老 ctx：退化到下面的直接安装（保留 SKIP 诊断） */ }
  }
  ctx.effect(() => build(undefined, ctx), label)
}

export function apply(ctx, config) {
  // 首屏预缓存：把「未归档普通会话」的尾部窗口在空闲时先算好。
  // 实测 29 个目标、28 个可缓存、总占用 288 KB，冷开省掉 100~1000 ms。
  // 必须在 follow 补丁之前装好，补丁闭包要拿到同一个 cache 实例。
  let prefetch = NULL_PREFETCH
  /** 窗口化句柄（供诊断/离线自测读取）。 */
  let windowedLog
  /** 是否已判定「必须关掉窗口化」（写盘守卫装不上时的正确降级：不留骨架）。 */
  let windowingDisabled = false

  /**
   * 关掉窗口化（幂等；apply 作用域共享，两个写盘守卫都用它）。
   *
   * ## 为什么这是正确语义（不是回退）
   *
   * 写盘守卫装不上时，唯一安全的做法是**别造骨架**：窗口化一旦生效，
   * `session.log` 里就会出现 `content: []` 的骨架，而没有任何守卫能在写盘前
   * 把它们换回真身 → 骨架可能落盘（不可逆）。反过来，只要窗口化不生效，
   * `session.log` 里全是真身，写盘路径就不需要任何回补，正确性仍然成立。
   *
   * 两种时序都要覆盖：
   *   - 还没装窗口化（lib 写盘守卫先装、先失败）→ 只记标记，稍后窗口化**不会安装**；
   *   - 已经装了窗口化 → `handle.stop()` 把已窗口化的会话恢复真身。
   *
   * @param {string} reason - 关掉的原因（写进日志）。
   * @param {string} [detail] - 追加细节。
   * @returns {() => void} 卸载函数（窗口化已由这里停掉/阻止，无需再还原）。
   */
  function disableWindowing(reason, detail) {
    windowingDisabled = true
    const suffix = detail === undefined ? '' : ` ${detail}`
    const handle = windowedLog
    if (handle === undefined) {
      // 窗口化还没装：标记已禁用，后面那个 effect 会直接跳过安装。
      diag( //#FSP:2D287
        `WINDOW-WRITE-GUARD-ABORT reason=${reason}${suffix}`
        + '（窗口化尚未安装：已标记禁用，稍后不会安装；session.log 保持真身）',
      )
      return () => {}
    }
    try {
      handle.stop()
    } catch (error) {
      // 连窗口化都停不下来：这是必须立刻处理的故障（骨架可能落盘）。
      throw new Error( //#FSP:2D404
        '[session-firstpaint index.js window-skeleton-write-guard] 无法安装写盘守卫'
        + `（reason=${reason}）且无法停用窗口化：${String(error?.message ?? error)}`
        + '；拒绝在「窗口化开着但没有写盘守卫」的状态下继续运行',
      )
    }
    windowedLog = undefined
    diag( //#FSP:2D569
      `WINDOW-WRITE-GUARD-ABORT reason=${reason}${suffix}`
      + '（已禁用窗口化：session.log 恢复真身，写盘不再需要回补）',
    )
    return () => {}
  }
  ctx.effect(
    () => {
      prefetch = installPrefetch({
        persistence: ctx.sessionPersistence,
        workspaceRegistry: ctx.workspaceRegistry,
        projectionCache: ctx.sessionProjectionCache,
        maxMessages: () => resolvePrefetchMessages(config),
        // 与冷开同一套窗口参数：否则预取窗口会按「消息数硬截」切在轮次中间。
        turnWindow: () => resolveTurnWindow(config),
        turnMinMessages: () => resolveTurnMinMessages(config),
        turnMaxTurns: () => resolveTurnMax(config),
        // ## 对齐门注册（2026-12-13）：不传它，`alignsToTurnStart()` 恒返回 true，
        // 而 `turnWindow > 0` 时 `alignToTurnStart` **不保证**窗口从 turn/start 起
        // → 命中块旧判据 `alignedOk` 把完整件一律 drop，预热收益归零。
        resolveTailAlignment: () => resolveTurnWindow(config) > 0,
        diag,
        budgetBytes: resolvePrefetchBudget(config),
        delayMs: config?.prefetchDelayMs,
      })
      return () => {
        prefetch.stop()
        prefetch = NULL_PREFETCH
      }
    },
    'session-firstpaint: prefetch',
  )
  ctx.effect(() => installPatch(ctx, config, prefetch), 'session-firstpaint: follow patch')
  // 幂等扫描起点抬到 surface 边界（真机 resume 全扫 68,276 条 ≈2.5s）。
  // 接管 `sessionController.commands.hasPromptRequest`；未命中回退原语义全扫一次并留码+警告。
  ctx.effect(
    () => installPromptReceiptFastPath({
      commands: ctx.sessionController?.commands,
      // 宿主另一份实现（dsh-api-session-controller/lib/index.js:952，调用点 :891/916/925/942）
      // 必须一起接管，否则那份每次提交仍会 snapshotEvents(0) 全扫。
      controller: ctx.sessionController,
      logger: ctx.logger,
      diag,
    }),
    'session-firstpaint: prompt receipt fast path',
  )
  // 解码缓存扩容：宿主写死只缓存 2 个会话，切第三个就挤出第一个，
  // 切回来又要 2~4 秒重新解码。这里换成字节预算 + LRU（默认 900 MB）。
  // 必须在任何会话被打开之前装好，否则早期解码进不了新策略。
  let memoBudget = { stop() {}, stats() { return {} } }
  ctx.effect(
    () => {
      memoBudget = installMemoBudget({
        persistence: ctx.sessionPersistence,
        diag,
        budgetBytes: resolveMemoBudget(config),
        // 兜底阀：堆超过这个水位就把缓存砍到半预算（GC 收不掉缓存持有的活对象）。
        // 不传时 memo-budget 用默认的 2600 MB。
        heapHighWaterBytes: resolveMemoHighWater(config),
        // D1（裁决 A）：memo 条目不得持完整事件数组；由注入的 boundary 决定
        // 「surface 之后 tail 区间读 / surface 之前稀疏单点读」。取不到记录 → undefined，
        // memo-budget 对该条目**不缓存**（fail-open，不猜 0/length）。
        resolveBoundary: (id) => {
          try {
            const record = compactRecordForId(id)
            return typeof record?.prefixLength === 'number' ? record.prefixLength : undefined
          } catch {
            return undefined
          }
        },
      })
      return () => {
        memoBudget.stop()
        memoBudget = { stop() {}, stats() { return {} } }
      }
    },
    'session-firstpaint: memo budget',
  )
  // 让 coldLogMemo 存**瘦身事件**：只保留 fold 与构造校验需要的结构，去掉正文。
  //
  // 这是唯一真正降内存的改动。实测 63.6 MB / 73,186 条会话：
  //   memo 存全量 + Session  = 409.5 MB
  //   memo 存瘦身 + Session  =  27.1 MB   节省 382.4 MB（93%）
  // 而 foldSurface 的 nodes / replacements 逐字节相同，Session 构造、
  // append、四个 fold 全部正常。正文由 range-reader 在展示时按需回盘。
  //
  // **必须装在这之后**（在 memo-budget 外层）：memo-budget 用
  // `estimateBytes(value)` 算体积，只有它拿到的 `value.events` 已经是瘦身的，
  // 才会按 200 B/条 而不是 4600 B/条 记账。反过来装会让一个 13.6 MB 的条目
  // 被记成 321 MB，预算提前打满、把还能用的小会话挤出去。
  let slimMemo = { stop() {}, stats() { return {} } }
  ctx.effect(
    () => {
      slimMemo = installSlimMemo({
        persistence: ctx.sessionPersistence,
        diag,
      })
      return () => {
        slimMemo.stop()
        slimMemo = { stop() {}, stats() { return {} } }
      }
    },
    'session-firstpaint: slim memo',
  )
  // 写盘防护：**绝不允许把正文被清空的事件写进会话文件。**
  //
  // 宿主的写盘入口（persistence-jsonl:2921 `persistBatch` / :3203
  // `materialize`）接收的是调用方传来的一批事件。若那批事件来自被瘦身的
  // `session.log`，空正文会被永久写进 `session.v4.jsonl.zstd` —— 不可逆损坏。
  //
  // 实测确认的风险点：`agent-loop:1676` 的
  //   `session.snapshotEvents(SessionLogOffset(stored.storedCount))`
  // 直接切 `session.log`，然后 `handle.append(suffix)` 落盘。
  //
  // 本层在写盘前逐条检查：发现占位正文就按 seq 从磁盘回盘替换；读不到就把
  // 该条从批次剔除并告警 —— 宁可少写一条，不可写坏一条。
  //
  // 成本：正常发消息的批次是 1~2 条新事件（不含占位），零开销。只有批量
  // 补写历史那种本不该发生的情形才会回盘。
  const sessionsRoot = resolveSessionsRoot(ctx, config)

  // ---- 唯一的区间读取器：**只在这里建一次**，下面四类安装点全部注入同一个引用 ----
  //
  // 收敛对象（旧行为 = 4 份重复驻留）：
  //   1. 首屏 follow 补正文（`refillSnapshotBodies` → 模块级 `bodyRangeReader`）
  //   2. 历史页补正文（`installHistoryCap` 的 `rangeReader`）
  //   3. 窗口化日志上翻窗（`installWindowedLog` 的 `rangeRead`）
  //   4. 写盘防护（`installWriteGuard`）/ surface 正文补全（`SurfaceBodyLoader`）
  //      / 导出路径壳正文回盘（`installQueryFastPath`）
  //
  // 后三者旧实现各自 `createRangeReader()`，各自一份 `indexCache`，每项持整份
  // 压缩日志字节（真机 75 MB 文件 ≈ 65 MB 驻留）——这就是本次要消掉的那部分。
  const rangeReader = sharedRangeReader(ctx, sessionsRoot, diag)


  let writeGuard = () => {}
  ctx.effect(
    () => {
      const installed = installWriteGuard({
        persistence: ctx.sessionPersistence,
        // **必须传 sessionsRoot**（persistence 实测 R0）：
        // `rangeReader` 靠它定位 `~/.dsh/sessions/<ws>/<id>/session.v4.jsonl.zstd`。
        // 不传时每次回盘都是 `RANGE-MISS` → 骨架一律补不到 → 整批被拒
        // （曾经是「一律丢弃」，那会写出 seq 空洞、让会话永久不可读）。
        sessionsRoot,
        // 按 id 取活动 Session：写盘防护靠它把「同 seq 在内存里是骨架」的
        // 克隆体也认出来（WeakSet 标记不跨 structuredClone 边界）。
        // 没有这层，克隆过的骨架会被当成合法的空消息写进磁盘，
        // 且重读零报错——persistence 已用这条路径实测写出过空正文。
        sessionOf: (id) => {
          try {
            return ctx.sessions?.get?.(id)
          } catch (error) {
            // 注入给写盘守卫的会话取值器：抛错 → 守卫拿到 `undefined` → 内存侧判据
            // 整个缺席（`liveGuardHint` / `memoryLiveEvent` 都退化）→ 克隆骨架在
            // 写盘批次里被静默放行。这是「守卫自己看不见」的根因之一。
            noteSuppressed('index.writeguard-session-of', error, diag)
            return undefined
          }
        },
        // **注入全局唯一的读取器**（不再让 write-guard 自建）：帧索引与帧字节
        // 只驻留一份，写盘回补/历史页/上翻窗共用同一份缓存。
        rangeReader,
        diag,
      })
      if (installed === false) {
        // `lib/write-guard.js` 装不上（挂载点被冻结/锁定）时**返回 false、不抛**
        // （它自己已打 `WRITEGUARD-INSTALL-FAIL`）。这里必须接住：
        //   ① `writeGuard` 保持可调用（否则 dispose 时 `writeGuard()` 会 TypeError）；
        //   ② **关掉窗口化** —— 没有写盘守卫就不许造骨架，这样 `session.log`
        //      里全是真身，写盘不需要回补，正确性仍然成立。
        writeGuard = () => {}
        return disableWindowing('install-failed')
      }
      writeGuard = installed
      return () => {
        writeGuard()
        writeGuard = () => {}
      }
    },
    'session-firstpaint: write guard',
  )
  // 正文补全（两阶段）：`slim-memo` 把正文砍掉了，构造完 Session 后立刻只给
  // **surface 节点**补回真实正文。
  //
  // 为什么挂 `prepare` 而不是 `snapshotEvents`：`Session.deriveMessages()`
  // （types/index.js:858）直接读 `this.log[seq]`，**绕过 snapshotEvents**。
  // 挂在 snapshotEvents 上的补丁对发消息路径完全无效，线上表现为
  // `code=empty_message_content / param=messages[1].content`。
  //
  // 为什么只补 surface 节点（13 个大会话实测）：
  //   surface 节点     375~1,626 条（占全部事件 0.4%~3.8%）
  //   seq 位置分布     **100% 落在最后 10%~30%**（8/8 会话）
  //   回盘成本         140~890 ms（全量要 2.6~6.7 秒，快 10~41 倍）
  //
  // 为什么跑 fold 而不是用启发式预测 surface：
  //   试过「只看 shadowedSeqs 预测」，18 个会话里 15 个精确、3 个各差 1 条。
  //   replace 的嵌套语义与 sourceEventSeqs 的引用关系耦合，启发式复刻不了。
  //   老老实实跑 fold —— Session 构造本来就会跑，只是拿 surface.nodes 而已。
  // 注入同一个共享读取器：loader 不再自建 `RangeReader`（旧行为 = 第 2 份重复驻留）。
  const surfaceLoader = new SurfaceBodyLoader({ sessionsRoot, diag, rangeReader })
  let surfaceBody = () => {}
  ctx.effect(
    () => {
      surfaceBody = installSurfaceBody({
        sessions: ctx.sessions,
        loader: surfaceLoader,
        diag,
        // C6（2026-12-14）：数据面类注册**只在首次 prepare 时尝试一次**（幂等、不挂定时器）。
        // 这个时机比「窗口化装上后补一次」可靠：Session 构造成功 ⇒ `dsh-session-data` 必然已就绪。
        registerDataClasses: () => registerDataClassesOnce(diag),
      })
      return () => {
        surfaceBody()
        surfaceBody = () => {}
      }
    },
    'session-firstpaint: surface body',
  )
  // 翻历史那一页不经过 follow：客户端 loadOlder 自带
  // `maxMessages: 500 + turnWindow.minTurns: 2`，实测一页搬 300~1188 条、
  // 0.7~2.9 MB。
  //
  // 2026-11-20：改写默认关闭。理由见 lib/history-cap.js 顶部——客户端的
  // `native` 消费分支不做锚点补偿，只依赖 `overflow-anchor`，而该属性在
  // 滚动动效激活时被置为 `none`；两者叠加时改写页长会让内容跳动。
  //
  // 2026-12-07：新增**正文补全**（issue #3）。`surface-body` 只补
  // `session.surface.nodes`（发给 LLM 的尾部），而历史页是任意区间，
  // 两者不重叠——上滚翻页和切回热会话拿到的都是瘦身后的空正文。
  // 这里按页内 `[minSeq, maxSeq+1)` 从磁盘补回真身，不改任何分页语义。
  //
  // `rangeReader` 与窗口化日志共用同一个实例：帧索引按会话 LRU 缓存，
  // 两处复用能省掉重复建索引（实测 48062 帧的会话建索引约 30 ms）。
  //
  // 2026-12-10：不再在这里 `createRangeReader()`——直接用 `apply()` 顶部建好的
  // **那一个**共享实例（`maxCachedIndexes: 1`）。旧行为在这里建第 3 份实例，
  // 每份都持整份压缩日志字节（真机 75 MB ≈ 65 MB 驻留）。
  bodyRangeReader = rangeReader
  ctx.effect(
    () => installHistoryCap({
      sessionController: ctx.sessionController,
      pageEvents: config?.historyPageEvents,
      rewrite: config?.historyRewrite === true,
      turnMinMessages: config?.historyTurnMinMessages,
      trimStream: config?.historyTrimStream,
      rangeReader: bodyRangeReader,
      diag,
    }),
    'session-firstpaint: history page cap',
  )
  // ## vendor 预热（真机实测首次 open 里 loadVendored = 158–178ms；挪到 apply 期后台跑）
  //
  // 与 `shellDecodeForOpen` 共用同一个 memoized promise；失败打一次性码
  // `SFP-VENDOR-PREWARM-FAILED`，不影响主流程（首次 open 会自行重试）。
  prewarmShellVendor()
  // 加载层 in-flight 去重（48.6s 放大器的接线）：profile 的 `timedOpen` 在
  // `access === 'read'` 路径用它合并同会话的并发整份解码。
  // **契约：profile 期望一个带 `.run` 的对象**（拼 `loadDedupe.run` 会让它判成
  // `provided=function` → 打 `SFP-LOAD-DEDUPE-MISSING` 并退回去重），所以这里传对象本身。
  const loadDedupe = installLoadDedupe({ diag })
  // 分段计时补丁：只读计时，不改变任何行为，用来定位冷读的各段耗时。
  ctx.effect(
    () => {
      const stopProfile = installProfile({
        persistence: ctx.sessionPersistence,
        diag,
        thresholdMs: config?.profileThresholdMs,
        loadDedupe,
      // 壳解码：**只有显式 `shellDecode: true` 才启用；未设 / `false` 均关闭**
      // （`cordis.patch.yml` 不传该键 ⇒ 默认关闭，与本表达式一致）。
      // 启用后的失效模式是「未知消费者慢但正确」：白名单机制保证未知调用方走完整真身，
      // 不会是「静默丢正文」。
      shellDecode: config?.shellDecode === true ? shellDecodeForOpen : undefined,
      shellSkipReason: config?.shellDecode === true
        ? (SHELL_HOST_ROOT === undefined ? 'host-root' : undefined)
        : 'disabled',
      })
      return () => {
        loadDedupe.stop()
        stopProfile?.()
      }
    },
    'session-firstpaint: cold-read profile',
  )
  // surface 快照计时：这些方法内部逐个 structuredClone 事件，
  // 采样显示累计 3893 ms，是首屏之后卡顿的主要嫌疑。
  installWithSessionQuery(ctx, 'session-firstpaint: query probe', (sessionQuery) => installQueryProbe({
    sessionQuery,
    diag,
    thresholdMs: config?.profileThresholdMs,
  }))
  // 消除 snapshotLive 的全量深拷贝：实测一次 33 MB 会话要克隆 43950 个事件，
  // 花掉 1.4～2.2 秒、多占 418 MB 堆，而这些事件本来就是 deepFreeze 过的不可变值。
  installWithSessionQuery(ctx, 'session-firstpaint: shared load', (sessionQuery, scope) => installFastLoad({
    sessionQuery,
    persistence: scope?.sessionPersistence ?? ctx.sessionPersistence,
    // #12（更正轮）：`makeLoadCallerProbe` 现在返回 **`'signature'`** 而不是恒 `'full'`。
    //
    // 上一轮的错误前提：我把 `SessionCorpus.load` 的调用面当成了全部调用面。实际上
    // `PROFILE-OPEN` 计时的入口是 **`persistence.open(...)`**，消费方集合不同（远端实扫 9 处，
    // 见 `_review/fp-final-wire2.md` 的调用方表）。其中确证「只要 header」的只有
    // `dsh-message-feedback` 的前缀持久性核对（只比 header 三字段）。
    //
    // 所以接线方式是：**声明 `'signature'`**，由 `lib/fast-load.js` 的
    // `HEADER_ONLY_SIGNATURES` 白名单在**栈上**核对（文件 + 方法名 + 锚点指纹**三样同时命中**）；
    // 没命中就拒绝（`headerOnlyDenied`）并完整解码 —— 拿不准一律 `full`。
    loadCaller: makeLoadCallerProbe({ diag }),
    diag,
  }))
  // 消除 sessionQuery 上两处纯浪费：
  // readSession 里被丢弃的 Session.create（3.1 s）与逐事件克隆（2.5 s）；
  // readEvent 每次全量 list 会话（每次 1.3 s，连续 5 次合计 6.5 s）。
  installWithSessionQuery(ctx, 'session-firstpaint: query fast path', (sessionQuery, scope) => installQueryFastPath({
    sessionQuery,
    persistence: scope?.sessionPersistence ?? ctx.sessionPersistence,
    // **注入同一个共享读取器**：导出路径的壳正文回盘不再自建第 4 份实例。
    rangeReader,
    diag,
  }))
  // 常驻卡顿归因：区分「GC 造成」还是「同步代码造成」。
  // CPU 采样改成一次性触发，不再常驻——上一版常驻采样器自激出 3.1 s 周期卡顿，
  // 原因见 lib/sample.js 顶部说明。
  ctx.effect(
    () => installGcWatch({
      diag,
      stallMs: config?.stallThresholdMs,
      gcMs: config?.gcThresholdMs,
      trail: readTrail,
      // 接上 onStall：STALL 只有 heap+trail 无法归因到具体调用；这里触发一次性
      // CPU 采样（有界 10ms 窗口），热点排行作为 `stack=` 附到 STALL 行。
      onStall: sampleForStall,
    }),
    'session-firstpaint: stall attribution',
  )
  // 堆压力护栏：堆接近 4192 MB 上限时，进程内强制一次全量 GC。
  // 两次 OOM 都是「几十秒连开十几个大会话」把堆推到 3.8 GB；强制 GC 能把
  // 「本该回收却没回收」的那部分收掉，把撞上限的时间往后推。平时开销只有
  // 每 1.5 秒一次 memoryUsage()，实测空闲 982 MB 永不触发。
  ctx.effect(
    () => installHeapGuard({
      highWaterMb: config?.heapGuardMb,
      cooldownMs: config?.heapGuardCooldownMs,
      intervalMs: config?.heapGuardIntervalMs,
      diag,
    }),
    'session-firstpaint: heap guard',
  )
  // 单飞合并：同一个会话在打开时会被 follow / agent resume / list 三路并发
  // 要求整份解码，而 session-query 的 acquire() 没有 in-flight 合并，
  // 于是同一个 20 MB 会话被解了 4 次（4.6/6.2/10.0/15.3 s），主线程被占满，
  // 首屏从 139 ms 变成 11.4 s。这里只合并重复工作，不增加任何缓存。
  ctx.effect(
    () => installLoadFlight({ sessionQuery: ctx.sessionQuery, diag }),
    'session-firstpaint: load flight',
  )
  // 纯观测：记录 `loadSource`（整份解码）的调用方，不改变任何行为。
  // 实测同会话独立进程解码 284ms，宿主里 56 秒 —— 差 198 倍，说明主线程被抢占。
  // 动手前先确认这些解码是谁要的：follow（必须要 events）还是列表/摘要（只要投影）。
  ctx.effect(
    () => installLoadsProbe({ sessionQuery: ctx.sessionQuery, diag }),
    'session-firstpaint: loads probe',
  )
  // 子智能体目录快捷路径：`listChildren` 只读 `subagentCatalog`，却会整份解码父会话。
  // `listDescendants` 对每个后代都要 observe 一次，实测 240 个后代 = 240 次完整解码
  // （43.5 MB 文件、82,444 行、峰值堆 +342 MB），而需要的 catalog 事件只有 240 条。
  // 磁盘投影缓存里已有折叠好的结果，命中即返回；非 list-children 调用方一律走原实现。
  ctx.effect(
    // 通过 `sessions` 判 live：磁盘 projcache 只反映已落盘的投影，live 会话内存里
    // 可能刚派生了子代理还没刷新到缓存，命中它会返回过期列表，必须退回原实现。
    () => installCatalogFastPath({ sessionQuery: ctx.sessionQuery, sessions: ctx.sessions, diag }),
    'session-firstpaint: catalog fast path',
  )
  // 会话列表 header 缓存：`persistence.list()` 每次 2.0~2.7 秒（2,072 个会话），
  // 主要花在对每个文件解首帧（异步调度开销，不是 IO）。文件没变就复用上次的
  // header，省掉整轮 open/read/close。
  // 首次调用会并行跑一遍原实现做逐条对比，不一致就永久退回原实现。
  ctx.effect(
    () => installListArtifactsCache({ persistence: ctx.sessionPersistence, diag }),
    'session-firstpaint: list artifacts cache',
  )
  // 分帧写入：把「一次性写入的全部事件」切成多个小帧。
  //
  // 实测问题：某 fork 会话 16.25 MB / 108 帧，但 54,721 个事件全挤在第 1 帧
  // （压缩 16.1 MB → 解压 131.90 MB），读任意一条尾部事件都要解压 131.90 MB
  // / 404.5 ms。
  //
  // 已验证（用宿主真实 JsonlSessionPersistence）：按 500 条/帧重建后
  //   - 解压后内容逐字节相同（54,943 行）
  //   - 宿主 open() 读到 54,942 事件、seq 连续
  //   - 只解压尾帧：111 KB / 1.03 ms（原 16.1 MB / 404.5 ms，提速 393 倍）
  //   - 文件体积 16.25 → 17.22 MB（+6.5%，小帧压缩率略降）
  //
  // 只影响新写入；已有的巨帧不会被改写。
  ctx.effect(
    () => installFrameSplit({ persistence: ctx.sessionPersistence, diag }),
    'session-firstpaint: frame split',
  )
  // 一次性采样：默认 30 s 后自动停，全程只采一次、只停一次。
  if (config?.sample === true) {
    ctx.effect(
      () => {
        void sampleOnce({
          diag,
          label: 'startup',
          windowMs: config?.sampleWindowMs,
          intervalUs: config?.sampleIntervalUs,
        })
        return () => {}
      },
      'session-firstpaint: one-shot sample',
    )
  }
  // provenance 生命周期（累积内存泄漏修复，0.5.8）。
  //
  // `lib/slim-events.js` 的 `MARKERS.provenance` 是挂在 `globalThis` 上、
  // **以 sessionId 字符串为键**的 `Map`，GC 永远收不掉它。窗口化时
  // `windowed-log.prepare` 会把「骨架 seq → 真实来源会话」整份登记进去
  // （一个 10 万条会话约 9.7 万项 ≈ 5~6 MB）。
  //
  // 泄漏只在 **fork** 路径累积：普通冷读时 `recordProvenance` 收到空 Map
  // 会走 delete 分支，不留条目；而每次 fork / subagent-fork 都会产生一个
  // 新 sessionId 并窗口化出骨架 → 每 fork 一次涨 5~6 MB，进程生命周期内
  // 不回收（`probe-e2e` 的三轮「重复 open」测试因此测不出来）。
  //
  // 这里接 `session/disposed` 释放。**必须放在 `ctx.effect` 里**：
  // 监听器随插件卸载一起撤，否则热重载会留下一组悬空监听器
  //（而且旧的 fiber 已经 dispose，新 fiber 也收不到旧会话的 disposed 事件，
  //  所以这只是第一层，`slim-events` 里还有 `PROVENANCE_MAX` 的 LRU 兜底）。
  ctx.effect(
    () => {
      // 诊断出口：淘汰时会打 `PROVENANCE-EVICT`（只在前几次打，避免刷日志）。
      setProvenanceDiag(diag)
      // 测试夹具的假 ctx 没有 `on`（只实现 `effect`），没有就当不支持，
      // 此时只剩 LRU 兜底——不影响单测，也不该在单测里炸。
      if (typeof ctx.on !== 'function') {
        return () => { setProvenanceDiag(undefined) }
      }
      // ---- W3 读面闭环（2026-12-13）：写后自检失败过的会话，一被读取就留硬码 ----
      //
      // `postcheck.ok:false` 收据宿主不一定读；这里用 `session/created`（会话进入 live；window-core
      // 已核对是宿主真实生命周期事件）做一次判据，命中即打 `SFP-READ-POSTCHECK-FAILED`。事件名不可用时整段跳过（不影响任何行为）。
      let offReadFace
      try {
        if (typeof ctx.on === 'function') {
          offReadFace = ctx.on('session/created', (session) => {
            try {
              reportPostcheckFailureOnRead(typeof session?.id === 'string' ? session.id : '')
            } catch {
              /* 读面判据失败绝不影响宿主 */
            }
            // ## 写链超时恢复（2026-12-15）：会话进入 live 时显式尝试 reset
            //
            // `write-guard` 的看门狗超时会把会话标为 invalidated（旧底层写可能仍在飞），
            // 之后该会话的 persistBatch/materialize 一律 fail-closed。唯一的安全恢复入口
            // 是显式 reset：这里在 session/created（会话新开/重新进入 live）调用；若此刻旧
            // work 仍未 settle，reset 返回 false 并由 write-guard 登记 pending，待旧 work
            // settle 后自动完成（不会永久锁死，也不会并发写）。
            try {
              if (typeof session?.id === 'string' && session.id !== '') resetWriteChain(session.id)
            } catch {
              /* 写链恢复失败绝不阻断宿主 */
            }
          })
        }
      } catch {
        offReadFace = undefined
      }
      // 兜底：`session/created` 不可用时，用「每次 open 都必经」的 follow 快照路径做判据。
      // （`followBody` 交快照前调用 `reportPostcheckFailureOnRead`；未命中时零开销。）
      const off = ctx.on('session/disposed', (session) => {
        // **绝不**让清理抛错：session/disposed 是宿主的卸载路径，
        // 这里抛会干扰宿主 teardown（宿主只 warn，但没必要制造噪音）。
        try {
          releaseProvenance(session?.id)
          // 扩窗态收回：会话关闭/驱逐时把写入期临时扩开的真身重新骨架化。
          try {
            windowedLog?.reclaim?.(session)
          } catch (error) {
            // ## 体内只有一句注释的空体（本次清零的同类）
            //
            // 扩窗态回收失败 = 该会话的写入期真身没有重新骨架化：常驻内存降不下来、
            // 窗口状态残留。它不改变数据正确性，但旧实现连计数都没有 —— "收不回来"
            // 与"本来就不需要收"完全同形，探针无法区分。码 + 计数让回收失败可观测。
            noteSuppressed('index.window-reclaim', error, diag)
          }
        } catch {
          /* 不阻断宿主 */
        }
      })
      // 装好立刻扫一次：热重载场景下旧 fiber 已经 dispose，宿主**不会重放**
      // 旧会话的 `session/disposed`，那些条目会一直挂到被 LRU 挤掉。
      // 用 `ctx.sessions.get` 判活，并且**有年龄闸**——刚 prepare 完还没
      // enter 的会话在 store 里查不到，但它恰恰是正在用的（见
      // `sweepProvenance` 与 `SWEEP_MIN_AGE_MS` 的说明）。
      try {
        const dropped = sweepProvenance((id) => {
          try {
            return ctx.sessions?.get?.(id) !== undefined
          } catch (error) {
            // ## 判定函数异常 → 默认 `return true`（默认接受）
            //
            // `sweepProvenance` 的判活闸：抛错时返回 true = "当作还活着" → 该条
            // provenance **永不被清理**。方向是保守的（不误删在用的会话），但它把
            // 「判据坏了」和「会话还活着」变成同一种结果：条目只会在 LRU 里慢慢被
            // 挤掉，泄漏量看不见。码 + 计数让"判据坏了多少次"可观测。
            noteSuppressed('index.sweep-live', error, diag)
            return true
          }
        })
        if (dropped > 0) diag(`PROVENANCE-SWEEP 清掉 ${dropped} 条已卸载会话的 provenance（热重载遗留）`) //#FSP:3404E
      } catch {
        /* 清扫失败不影响启动 */
      }
      return () => {
        try {
          if (typeof off === 'function') off()
        } catch {
          /* 撤监听失败不影响卸载 */
        }
        // W3 读面（2026-12-13 裁决）：监听的是 `session/created`（window-core 核对为宿主真实生命周期事件）；
        // 订阅成功过就必须在这里解除，否则插件卸载后监听器仍挂在 ctx 上（悬空监听）。
        // 置 undefined 是为了让重复 cleanup / 误调用不再二次解绑。
        try {
          if (typeof offReadFace === 'function') {
            offReadFace()
            diag('SFP-READ-POSTCHECK-UNSUBSCRIBED at=index.js:cleanup（session/created 读面钩子已解除）') //#FSP:3435A
          }
        } catch {
          /* 撤读面监听失败不影响卸载 */
        } finally {
          offReadFace = undefined
        }
        setProvenanceDiag(undefined)
        // ## O-08（2026-12-13）：模块级诊断状态也随插件卸载一起收（见 disposeDiagState）。
        //
        // 放在这里而不是每个 effect 各自清：diag / burst / trail 是**全模块共享**的，
        // 任何一个 fiber 卸载都该把它们停掉；重复调用幂等。
        disposeDiagState()
      }
    },
    'session-firstpaint: provenance lifecycle',
  )
  // 会话窗口化 v4-dual（稀疏化 + 双窗 + 按区间读取）：把大会话的旧事件槽位
  // 清空，只驻留尾部窗口。
  //
  // 实测（session-<redacted>，88,499 事件 / 65.92 MB zstd）：
  //   session.log 序列化 208.59 MB，derived 只 1.52 MB（0.7%），surface.nodes 4 KB
  //   ⇒ 99.9% 的内存都在事件数组上，而这些事件在正常对话中几乎不被读取。
  //   清空旧槽后 heapUsed 531 MB → 18 MB（省 513 MB），seq/append/surface/derive
  //   全部原生正确，只需兜底 eventAt / snapshotEvents 两处越界读。
  //
  // **不清宿主 coldLogMemo / 观测缓存**：那条路会让宿主反复重解码且无人接手，
  //   线上实测 OOM，详见 lib/windowed-log.js 的「为什么不再清持有者」。
  //
  // 默认关闭（需 config `windowEnabled: true` 或 DSH_FIRSTPAINT_WINDOW=1）：
  //   窗口语义会影响所有读历史的宿主插件。
  // ## 0.3.0：宿主符号取源提前做（effect 体内同步，装不了异步等待）
  //
  // 只在安装期跑一次；取不到 → SFP-HOSTSYM-UNREACHABLE（不静默）。
  const hostSymbols030 = probeHostSymbols030()
  if (hostSymbols030 !== undefined) {
    diag('SFP-HOSTSYM-SOURCE=' + hostSymbols030.source + ' hits=' + Object.keys(hostSymbols030.store).join(',') + ' at=index.js:probeHostSymbols030') //#FSP:34AEB
  } else {
    diag('SFP-HOSTSYM-UNREACHABLE reason=asar-require-failed detail=' + hostSymbolLoadError + ' at=index.js:probeHostSymbols030') //#FSP:34B99
  }
  // 数据面惰性视图补丁（B1，2026-12-14）：**安装期一次**把宿主 `dsh-session-data` 的两个类
  // 注入 `lib/windowed-log.js`。必须**先于** `installWindowedLog` 生效（补丁要在首次 prepare
  // 之前具备类身份），否则只能 fail-open。只跑一次、不进热路径；取不到只留码、绝不抛。
  registerDataClassesOnce(diag)

  ctx.effect(
    () => {
      // 写盘守卫装不上时**绝不安装窗口化**：没有守卫就没法把骨架换回真身，
      // 不造骨架是唯一安全的选择（session.log 保持真身，写盘不需要回补）。
      if (windowingDisabled) {
        diag('WINDOW-SKIP write-guard-unavailable（写盘守卫装不上：不装窗口化，session.log 保持真身）') //#FSP:34EBB
        return () => {}
      }
      const compactEnabled = resolveCompactEnabled(config)
      const handle = installWindowedLog({
        // 0.3.0：asar-require 取到的宿主符号（未取到为 undefined，由 windowed-log 记 SFP-HOSTSYM-ABSENT）
        hostSymbols: hostSymbols030,
        sessions: ctx.sessions,
        windowEvents: config?.windowEvents,
        enabled: resolveWindowEnabled(config),
        // fork/restore 快路径：seed 里的事件全部已冻结时改走
        // `Session.fromRestore(shared-frozen)`，跳过宿主的逐条深拷贝 + 深冻结。
        // 与窗口化相互独立（默认开），实测 fork 10 万条 1,659 ms → 103 ms。
        fastRestore: resolveFastRestore(config),
        // 按区间读取（双滑窗的「上翻窗」数据源）：只解压涉及的那几百个帧，
        // 实测 1500 条约 100 ms，单条约 5 ms。不再全量回盘。
        // **复用上方的 `bodyRangeReader`**（历史页补全与 follow 补正文共用的那个实例）：
        // 两处共用同一个帧索引 LRU 缓存（实测 48062 帧的会话建索引约 30 ms）。
        // 这里若再 `createRangeReader` 一次，等于每处各建一份索引，白花这 30 ms。
        rangeRead: bodyRangeReader,
        // 列存（形态 B）：只对**只读会话**接管 log。默认关；
        // 关掉时下面三个参数完全不生效，也不装载列存模块（惰性 import）。
        compact: compactEnabled,
        // 单会话灰度（`canarySessionIds`）：非空名单时**只有**名单内的会话才允许尝试
        // window / packed / compact 三个通道，其余会话走原始完整读路径（数据不变）。
        // 缺省/空/非法 → 传 `undefined`，三个通道的判定逐字节不变。
        canarySessionIds: resolveCanarySessionIds(config),
        // packed 骨架（列存容器，2026-12-08 接线）：`boundary = min(surface.nodes)`，
        // `[0,boundary)` 走 packed 列、`[boundary,total)` 真身。
        // 三态开关由 **lib/windowed-log.js** 解释（本文件不读、不复制任何 env 解析）：
        // `DSH_FIRSTPAINT_PACKED=1` 开启（优先于本项）、`=0` 关闭（优先于本项）、
        // 未设/其它值按本项；本项未设 config 键时默认开（`!== false`），
        // 与 windowed-log 的「生产入口传 `!== false`（默认开）」契约一致。
        packedShell: config?.packedShell !== false,
        compactMinEvents: resolveCompactMinEvents(config),
        compactLru: resolveCompactLru(config),
        // 尾部真身下限（防 surface 过少/为空时退化）：不配也行，代码默认 300。
        keepFloorEvents: resolveKeepFloorEvents(config),
        // 冷启动后裁剪 `coldLogMemo`（常驻优化）。**默认关**：开了导出/查询会多一次完整重解码。
        trimColdMemo: config?.trimColdMemo === true,
        diag,
      })
      windowedLog = handle
      // C6（2026-12-14）：若 apply 时宿主 `dsh-session-data` 还没就绪，这里在**窗口化真正装上之后**
      // 再补一次尝试（有限：DATA_CLASSES_MAX_ATTEMPTS 封顶，成功即定格）。
      // 仍然只是安装期的一次同步调用，**不挂任何定时器**、不进热路径。
      if (dataClassesState().registered !== true) registerDataClassesOnce(diag)
      // 单独一行（不改 `INSTALL` 行）：关闭时**不输出**，保证关闭态日志逐字节相同。
      if (compactEnabled) {
        diag( //#FSP:35D22
          `COMPACT on minEvents=${resolveCompactMinEvents(config)} lru=${resolveCompactLru(config)}`
          + '（列存接管只读会话 log；写时切换回真事件）',
        )
      }
      return () => {
        windowedLog = undefined
        handle.stop()
      }
    },
    'session-firstpaint: windowed log',
  )
  // 窗口化日志的写盘防护接线（GAP 1，persistence 实测）。
  //
  // 骨架**绝不能**落盘：`message.content=[]`、`stream=[]` 写进
  // `session.v4.jsonl.zstd` 就是永久数据损坏，而且 re-read 零报错（无法事后发现）。
  //
  // 两条写盘路径，必须各守一处：
  //   1. `create(seed)` / `fork()` / subagent fork → 经 `sessions.prepare`，
  //      已被 `windowed-log` 的 `rehydrateSeed` 拦住（含抛错拒绝）。
  //   2. `persistBatch` / `materialize` → **不经过 prepare**，由下面这层守。
  //      宿主 `agent-loop:1676 appendUnstoredSuffix` 拿
  //      `session.snapshotEvents(storedCount)` 切片直接 append，走这条。
  //
  // 判据不看标记靠不靠得住（WeakSet 在 structuredClone 后失效），
  // 而是**只要批次里出现骨架对象**就整批回盘；回盘失败就丢弃该条并告警。
  ctx.effect(
    () => {
      // ---- 根因修复①：先确认「被保护的东西」装上了没有 ----
      //
      // 句柄在**上一个 effect**（windowed log）里同步赋值给 `windowedLog`；
      // `apply()` 按代码顺序执行 effect，所以这里拿到的是安装结果常量。
      // 早先每次写盘都去读可变闭包 `windowedLog`：窗口化卸载 / HMR 之后读到
      // undefined，于是「无 handle」被判成异常 —— 那是**判据写错了**，不是环境坏了。
      const handle = windowedLog
      if (handle === undefined || typeof handle.rehydrateForWrite !== 'function') {
        // 窗口化没生效（sessions 上找不到 prepare，或已卸载）⇒ 内存 log 里**没有骨架**
        // ⇒ 写盘拿到的必然是真身，没有需要回补的东西。不装守卫就是正确处理
        // （既不直通、也不抛错：这条路径上根本不存在「不完整数据」）。
        diag( //#FSP:365DF
          'WINDOW-WRITE-GUARD-SKIP windowing-inactive'
          + '（窗口化未生效：session.log 只有真身，写盘无需回补）',
        )
        return () => {}
      }

      // ---- 根因修复②：找 persistBatch/materialize 的挂载点 ----
      //
      // 正常宿主：方法在 persistence 的**原型链**上（persistence-jsonl 的类方法）。
      // 同时认实例自有属性与「属性可访问但不在原型链上」的代理形态：早先只走
      // 原型链，代理包装的 persistence 会被误判成没有写盘入口 → 整层守卫静默缺席。
      //
      // 装不上时的正确处理（`disableWindowing`，apply 作用域共享）：
      // 关掉窗口化让 `session.log` 恢复真身，而不是抛错或带着骨架硬跑。
      const target = ctx.sessionPersistence

      const owner2 = findPersistBatchOwner(target)
      if (owner2 === undefined) {
        // 该 persistence 没有 JSONL 写盘入口（只读 / 内存实现）：没有会话文件可被
        // 写坏；但窗口化本身仍会造骨架，**一并关掉**才是零风险的正确处理。
        return disableWindowing('persistBatch-not-found')
      }
      // ---- #9.2（2026-12-13）：先看清「当前挂在原型上的到底是哪一层」 ----
      //
      // 原型上可能已经有一层本插件的包装：
      //   - **外层自己**（热重载遗留：旧 fiber 的 cleanup 可能永远不跑）→ 先摘掉，避免叠层；
      //   - **内层 `write-guard.js`**（合法：它是 `ctx.effect` 顺序里先装的那层）→ 记下来，
      //     `persistBatch` 的原始实现在**内层之下**，我们不能把它当宿主原函数保存。
      //
      // 判据用彼此的 `Symbol.for` 标记：`WINDOW_WRITE_GUARD_PATCHED`（外层）与
      // `dsh.sessionFirstpaint.writeGuard`（内层），各自 `wrapped` 字段指向当前挂着的那一个。
      const innerMarkerKey = Symbol.for('dsh.sessionFirstpaint.writeGuard')
      const staleOuter = owner2[WINDOW_WRITE_GUARD_PATCHED]
      if (staleOuter !== undefined && typeof staleOuter === 'object') {
        try {
          if (typeof staleOuter.dispose === 'function') staleOuter.dispose()
          diag( //#FSP:36EC4
            'WINDOW-WRITE-GUARD-STALE-DETACHED'
            + ' at=index.js:window skeleton write guard（原型上已有一层旧的外层包装：先摘掉，不叠层）',
          )
        } catch (error) {
          diag( //#FSP:36FB6
            'WINDOW-WRITE-GUARD-STALE-DETACH-FAIL'
            + ` reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
          )
        }
      }
      const innerMarker = owner2[innerMarkerKey]
      const wrapsInner = innerMarker !== undefined
        && typeof innerMarker === 'object'
        && typeof innerMarker.wrapped === 'function'
        && owner2.persistBatch === innerMarker.wrapped
      if (wrapsInner) {
        diag( //#FSP:37195
          'WINDOW-WRITE-GUARD-CHAINS-INNER'
          + ' at=index.js:window skeleton write guard（本次安装套在内层 write-guard 之外；卸载顺序必须先摘外层）',
        )
      }
      const originalPersistBatch2 = owner2.persistBatch
      const originalMaterialize2 = owner2.materialize
      /** 挂载点（= owner2；保留原名，install/cleanup 用它定义与还原）。 */
      const proto2 = owner2
      /** `WRITEGUARD-NO-ID` 限流：同一进程 10 s 最多一条，其余只计数。 */
      let noIdLogAt = 0
      let noIdSuppressed = 0

      /** 没有会话 id 时的限流告警（回补要按 id 定位，没有 id 直接拒绝写盘）。 */
      function logNoIdThrottled(events) {
        const now = Date.now()
        if (now - noIdLogAt < 10_000) {
          noIdSuppressed += 1
          return
        }
        noIdLogAt = now
        const suppressed = noIdSuppressed
        noIdSuppressed = 0
        const { emptyMessage, emptyToolCall } = countEmptyPayload(events)
        diag( //#FSP:375B3
          `WRITEGUARD-NO-ID batch=${Array.isArray(events) ? events.length : -1}`
          + ` emptyMessage=${emptyMessage} emptyToolCall=${emptyToolCall}`
          + (suppressed > 0 ? ` suppressed=${suppressed}` : ''),
        )
      }

      /** 从批次里修掉骨架；补不到就整批复检，仍不行就拒绝（**绝不回落宿主原实现**）。 */
      const repair = (header, events, isMaterialized, inheritedEventCount) => {
        const sessionId = header?.id
        const batch = Array.isArray(events) ? events.length : -1
        // ① 句柄是**安装期常量**（上面已确认 `rehydrateForWrite` 存在），所以这里
        //    不存在「守卫层不可用」这种运行期分支 —— 早先每次写盘读可变闭包、
        //    读到 undefined 就直通/抛错，是把「安装判据」写成了「每次写盘判据」。
        // ② 没有会话 id：回补要按 id 定位。这是**非法输入**（宿主 header 必带 id，
        //    本插件也从不构造无 id 的 header），所以这里允许抛错。
        if (typeof sessionId !== 'string' || sessionId === '') {
          logNoIdThrottled(events)
          throw new Error( //#FSP:37A6A
            '[session-firstpaint index.js persistBatch/materialize · repair] 批次缺少字符串 header.id'
            + `（batch=${batch}）：无法按会话 id 回补壳事件，拒绝写盘（不回落宿主原实现）`,
          )
        }
        // 注意：**不要**用 `header.parentSession` 找父会话——宿主
        // `SessionStore.fork()` 传的 meta 只有 `cwd` 和 `isSeeded`，
        // 不含 `parentSession`（实测 `B.header.parentSession === undefined`）。
        // 所以这里没有可用的父 id，靠骨架自带的 `skeletonSourceOf` 就够了。
        // ## issue #15 第 3 条（2026-12-14）：**透传继承段长度**
        //
        // 旧实现只传 `{ isMaterialized }`，而 `windowed-log.rehydrateForWrite` 的新分支
        // 读 `options.inheritedEventCount`（缺失按 0）→ 继承段判据（`seq < inheritedCount`
        // 属于父会话、必须按父文件回盘）**整条失效**，继承前缀被当成子会话自有 seq。
        //
        // 这里传的 `inheritedEventCount` 就是 `persistBatch`(`:4821`)/`materialize`(`:4841`)
        // 归一化后的那个值 —— 同一个变量还直接交给宿主 `originalPersistBatch2.call(...)`
        // (`:4825`) / `originalMaterialize2.call(...)`(`:4844`)，所以它与宿主 `Session.
        // inheritedEventCount` **同源同值**（宿主 `toHeaderLine` 也是 `?? 0`）。
        const rawFixed = handle.rehydrateForWrite(sessionId, events, {
          isMaterialized: isMaterialized === true,
          inheritedEventCount: typeof inheritedEventCount === 'number' ? inheritedEventCount : 0,
        })
        // 只读一次收据：fixed 一律是安全对象（undefined/null/非对象都归一成 {}），
        // 这样下面任何一处 fixed.events 都不会自己抛 TypeError（把「拒绝」变成「崩溃」）。
        const fixed = rawFixed !== null && typeof rawFixed === 'object' ? rawFixed : {}
        // ============================================================
        // ## W1 修复（2026-12-13）：**失败只用一种信号**，`undefined` 也算失败
        //
        // 事故链：`windowed-log.rehydrateForWrite` 的「有壳但无来源」分支
        // （`WINDOW-WRITE-NO-SOURCE`）返回 `undefined`（注释写「拒绝写盘」），
        // 而这里早先把它归入「成功且无需回补」，一路走到下面的 `return events`
        // → **含骨架的原批次原样交给 `originalPersistBatch`**（无标记 packed 壳 /
        // 空 data 结构壳静默落盘，seq 稠密、重读零报错）。
        //
        // 现在契约唯一：**只有 `fixed.ok === true` 才是成功**。
        //   - `ok:false`（含 `reason/id/seqs`）→ 拒绝写盘；
        //   - `undefined` / `null` / 非对象 / 缺 `ok` → **同样拒绝**（reason=no-receipt）；
        //   - `ok:true` 且 `skipped:true` → 确实没有需要回补的壳，放行原批次；
        //   - `ok:true` 但 `events` 不是数组（且没有 `skipped`）→ **同样拒绝**。
        // 「合法空正文」不属于这里：它由下一段整批复检
        // （`findFirstShellSkippingLegitEmpty`）放行，与回补是否成功无关。
        // ============================================================
        // 契约 2：`ok:true` 必须带 `events` 数组；契约 3：`ok:true, skipped:true` 表示「确实无壳」。
        const receiptOk = fixed.ok === true && (Array.isArray(fixed.events) || fixed.skipped === true)
        // ## issue #13 第 2 条（2026-12-14）：`skipped` 分支曾是**死代码**
        //
        // 旧代码把 `if (fixed?.skipped === true) return events` 写在下面这个
        // `if (!receiptOk)` 块里 —— 但 `receiptOk === fixed.ok === true && (Array.isArray
        // (fixed.events) || fixed.skipped === true)`，能进来说明 `fixed.ok` **不是** `true`；
        // 而该分支里 `ok === true` 的路径只会走 `return fixed.events` 或 throw，
        // **永远到不了** `skipped` 那行。于是 `{ok:true, skipped:true}` 落到
        // `findFirstShellSkippingLegitEmpty(fixed.events === undefined)` → 返回
        // `{shell:undefined}` → `return fixed.events` = **undefined**（把 undefined 当批次）。
        //
        // 现在：**先**统一出 `candidate`（skipped 用原批次，否则用回补后的数组），
        // 之后所有失败分支与整批复检都只看 `candidate`，不再分叉。
        const candidate = fixed.ok === true && fixed.skipped === true ? events : fixed.events
        if (!receiptOk) {
          // 显式失败契约（2026-12-08 / 2026-12-13）：`{ ok:false, reason, id, seqs }`
          // 携带精确原因；没有收据（undefined 等）单列为 `no-receipt`，先落日志再拒绝。
          if (fixed.ok === false) {
            diag( //#FSP:38DB6
              `WRITEGUARD-REHYDRATE-FAIL id=${sessionId} reason=${String(fixed.reason)}`
              + ` batch=${batch} materialized=${isMaterialized === true}`
              + ` failSeqs=${Array.isArray(fixed.seqs) ? fixed.seqs.length : -1}`
              + '（回补收据 ok:false：拒绝写盘，不回落宿主原实现）',
            )
          } else {
            diag( //#FSP:38F44
              `WRITEGUARD-REHYDRATE-FAIL id=${sessionId} reason=no-receipt`
              + ` receipt=${rawFixed === null ? 'null' : typeof rawFixed} ok=${String(fixed.ok)} batch=${batch}`
              + '（回补没有返回成功收据（undefined/非对象/缺 ok）：按失败拒绝写盘）',
            )
          }
          // **必须**先打日志再抛：宿主会吞掉这里抛出的异常，界面与插件日志
          // 都不会留下任何痕迹，用户只感知到「消息发不出去且无报错」。
          // （2026-12-08 实机故障就是这条静默路径。）
          const offenders = []
          for (const event of events) {
            if (offenders.length >= 8) break
            if (typeof event?.type === 'string' && event?.seq !== undefined) {
              offenders.push(`${event.seq}:${event.type}`)
            }
          }
          // 降级而不是拒绝：抛错 = prompt rejected（用户「点击发送就报错」）；
          // 退回宿主原实现 = 慢但能发出去。原因与 offender 全打进日志。
          // ## 降级必须**改走宿主原实现**，绝不原样返回壳批次
          //
          // 历史教训（`.107` V2）：这里曾经 `return events`，于是未回补的壳事件被直接写盘
          // —— 200 条 message 抽样里 103 条正文为空、无 refusing、无报错（静默数据损坏）。
          // 不变量：**磁盘上永远不许出现壳事件**。
          //
          // 现在：先尝试一次「整份源读 + 全量替换」（见 windowed-log 的 WRITEPATH-FULLREAD），
          // 仍失败则拒绝写盘（抛错让用户看见），绝不写入空正文。
          // 写前硬闸门：只统计**本来该有正文**的两类事件
          //
          // `.107` 教训：早先把 permission/preset、sandbox/mode、approval/policy、turn/start、step/start
          // 这些**结构事件**也算成"空正文"（count=36604），于是整批被误判非法、误拒。
          // 结构事件本来就没有正文，必须分开计数、且不参与闸门判定。
          // ## 审计 #7.2（2026-12-14）：与 `preflightOf` **统一口径**
          //
          // 旧实现把 `system/message` / `developer/message` 也算进 `emptyMessage`，
          // 而 `preflightOf`(`:4567-4575`) 只算 `user` / `assistant` / `tool/result` ——
          // 于是同一个批次在两行 diag 里给出**不同**的 emptyMessage，对账时必然对不上。
          // 现在与 preflight 一致：这两类**不计入** `emptyMessage`；它们的空正文另有独立计数
          // `emptyLegitOptional`（合法允许空、且不参与闸门），并明确**不算** structural。
          let emptyMessage = 0
          let emptyToolCall = 0
          let emptyLegitOptional = 0
          let structural = 0
          for (const event of events) {
            if (event === null || typeof event !== 'object') continue
            const type = event.type
            if (type === 'system/message' || type === 'developer/message') {
              const content = event.data?.message?.content
              if (!Array.isArray(content) || content.length === 0) emptyLegitOptional += 1
            } else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
              const content = type === 'user/message' ? event.data?.content : event.data?.message?.content
              if (!Array.isArray(content) || content.length === 0) emptyMessage += 1
            } else if (type === 'tool/call') {
              const args = event.data?.arguments
              const empty = args === undefined || args === null || args === ''
                || (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)
              if (empty) emptyToolCall += 1
            } else {
              structural += 1
            }
          }
          diag( //#FSP:39EDA
            `WRITEGUARD-EMPTY-BODY id=${sessionId} emptyMessage=${emptyMessage}`
            + ` emptyToolCall=${emptyToolCall} emptyLegitOptional=${emptyLegitOptional}`
            + ` structural=${structural} batch=${events.length}`,
          )
          // ## 不许回落宿主原实现（规则 ①）
          //
          // 早先这里在「整批复检无壳」时 `return events`，等于把回补失败的批次
          // 直接交给宿主原实现去写 —— 那就是「直通」，而且回补失败本身已经说明
          // 我们拿不到完整真身。现在一律拒绝：先打日志（带 offender 与原因），再抛错。
          //
          // ## issue #14 第 2 条（2026-12-14）：`ok:false` **必须在这里就抛**
          //
          // 旧实现：`if (fixed.ok === false)` 只打日志、不抛；随后走 `:4431` 的整批复检，
          // 若原批次里**没有强壳**（`remaining === undefined`）就落到下面「收据成功」段，
          // 最终在 `:4462` 抛出 **`回补收据 ok:true 但 events 不是数组`** —— 把 `ok:false`
          // 的失败收据误报成 `ok:true` 缺 events，且 `fixed.reason` / `fixed.seqs` 全丢。
          // 现在：`!receiptOk` 是**终态**（本批一定拒写），在打完全部诊断后立即抛；
          // 文案按形态分开（`ok:false` → `rehydrate-failed reason=… seqs=…`；其余 → `no-receipt`）。
          const scanLegit = findFirstShellSkippingLegitEmpty(events, sessionId)
          if (scanLegit.legitEmptySeqs.length > 0) logLegitEmptyIndex(sessionId, scanLegit.legitEmptySeqs)
          const remaining = scanLegit.shell
          if (remaining !== undefined) {
            diag( //#FSP:3A5B9
              `WRITEGUARD-REJECT id=${sessionId} firstBadSeq=${String(remaining.seq)}`
              + ` firstBadType=${String(remaining.type)} reason=${remaining.reason}`
              + ` batch=${events.length} materialized=${isMaterialized === true}`
              + ` offenders=[${offenders.join(',')}]`
              + '（回补失败：拒绝写盘，不回落宿主原实现）',
            )
            diag(shellReasonLine(remaining.reason, sessionId, remaining.seq, 'repair')) //#FSP:3A76A
            throw new Error( //#FSP:3A7CF
              `[session-firstpaint index.js persistBatch/materialize · repair] 回补失败 for session "${sessionId}"`
              + `（reason=${remaining.reason}, seq=${String(remaining.seq)}, batch=${events.length}）：`
              + `拒绝写盘（不回落宿主原实现）；${shellReasonLine(remaining.reason, sessionId, remaining.seq, 'repair')}`,
            )
          }
          // ## `!receiptOk` 是**终态**：到这里一定拒写（issue #14 第 2 条）
          //
          // 旧实现从 `remaining === undefined` 一路落到这里，还打出
          // `SFP-WRITE-REHYDRATE-NO-REPAIR` 与 `reason=ok-without-events`：
          // 对 `ok:false` 的收据来说两条都是**误报**（它既不是「无需回补」，
          // 也不是「ok:true 缺 events」）。现在按收据形态分开抛，并透传原因。
          if (fixed.ok === false) {
            // `ok:false` = **显式失败收据**：透传 `reason` 与受影响 seq（前 8 条）。
            const failSeqs = Array.isArray(fixed.seqs)
              ? fixed.seqs.slice(0, 8).map((seq) => String(seq)).join(',')
              : 'none'
            const failCount = Array.isArray(fixed.seqs) ? fixed.seqs.length : -1
            diag( //#FSP:3ACD0
              `WRITEGUARD-REHYDRATE-FAILED id=${sessionId} reason=${String(fixed.reason)}`
              + ` seqs=[${failSeqs}] seqCount=${failCount}`
              + ` batch=${batch} offenders=[${offenders.join(',')}]`
              + '（回补显式失败收据 ok:false：拒绝写盘，不回落宿主原实现）',
            )
            throw new Error( //#FSP:3AE3E
              `[session-firstpaint index.js persistBatch/materialize · repair] 回补失败（rehydrate-failed）`
              + ` for session "${sessionId}" reason=${String(fixed.reason)}`
              + ` seqs=[${failSeqs}]${failCount > 8 ? '…' : ''}`
              + ` batch=${batch}：拒绝写盘（不回落宿主原实现）`,
            )
          }
          // 非 `ok:false` 的 `!receiptOk`：没有可用收据（`undefined`/非对象/缺 `ok`/
          // `ok:true` 但既无 `events` 也无 `skipped`）。同样终态拒写，独立文案。
          diag(shellReasonLine('SFP-WRITE-REHYDRATE-NO-RECEIPT', sessionId, undefined, 'repair')) //#FSP:3B09D
          throw new Error( //#FSP:3B10C
            `[session-firstpaint index.js persistBatch/materialize · repair] 回补没有返回成功收据`
            + `（session "${sessionId}", batch=${batch}, receipt=${rawFixed === null ? 'null' : typeof rawFixed}, ok=${String(fixed.ok)}）：拒绝写盘`,
          )
        }
        // ③ 回补「成功」也要整批复检（写前硬闸门）。
        //
        // `rehydrateForWrite` 可能返回 `repaired:0` 却仍有壳：`tool/call` 的
        // `arguments` 被清空的那类骨架不满足它的 `looksMinimalEvent`（判据看
        // `data` 键数，不看 `arguments`），于是根本不会去回补 → 空 arguments
        // 原样落盘。磁盘上永远不许出现壳事件，这里再拦一次才交给底层写。
        // 整批复检只看 `candidate`（skipped 时即原批次；否则回补后的数组）。
        // 这是 issue #13 第 2 条的**正确落点**：原来这里写死了 `fixed.events`，
        // 而 `skipped` 收据没有 `events` → 扫描空数组 → 最终 `return undefined`。
        const scanLegitFixed = findFirstShellSkippingLegitEmpty(candidate, sessionId)
        if (scanLegitFixed.legitEmptySeqs.length > 0) logLegitEmptyIndex(sessionId, scanLegitFixed.legitEmptySeqs)
        const remaining = scanLegitFixed.shell
        if (remaining !== undefined) {
          diag( //#FSP:3B679
            `WRITEGUARD-REJECT id=${sessionId} firstBadSeq=${String(remaining.seq)}`
            + ` firstBadType=${String(remaining.type)} reason=${remaining.reason}`
            + ` batch=${Array.isArray(candidate) ? candidate.length : -1}`
            + '（回补后整批复检仍含壳，拒绝写盘）',
          )
          diag(shellReasonLine(remaining.reason, sessionId, remaining.seq, 'repair')) //#FSP:3B7DA
          throw new Error( //#FSP:3B83D
            `session-firstpaint: refusing to persist shell events for session "${sessionId}"`
            + `（回补后整批复检仍含壳：seq=${String(remaining.seq)} ${remaining.reason}）`
            + `；${shellReasonLine(remaining.reason, sessionId, remaining.seq, 'repair')}`,
          )
        }
        return candidate
      }
      /**
       * 写前预检：对**即将交给底层写盘的那个数组**统计空正文（不是中间产物）。
       *
       * 只看「本来该有正文」的两类：`user/message`、`assistant/message`、`tool/result`（content）与 `tool/call`（arguments）。
       * `developer/message` / `system/message` 允许合法空 content（实测源文件里就存在），不计入。
       *
       * @param {string} sessionId - 会话 id。
       * @param {readonly object[]} events - 真正要写出的数组。
       * @returns {{emptyMessage:number, emptyToolCall:number, samples:number[]}} 统计结果。
       */
      function preflightOf(sessionId, events) {
        let emptyMessage = 0
        let emptyToolCall = 0
        const samples = []
        if (Array.isArray(events)) {
          for (const event of events) {
            if (event === null || typeof event !== 'object') continue
            const type = event.type
            if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
              const content = type === 'user/message' ? event.data?.content : event.data?.message?.content
              if (!Array.isArray(content) || content.length === 0) {
                emptyMessage += 1
                if (samples.length < 5 && typeof event.seq === 'number') samples.push(event.seq)
              }
            } else if (type === 'tool/call') {
              const args = event.data?.arguments
              const empty = args === undefined || args === null || args === ''
                || (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)
              if (empty) {
                emptyToolCall += 1
                if (samples.length < 5 && typeof event.seq === 'number') samples.push(event.seq)
              }
            }
          }
        }
        diag( //#FSP:3C10E
          `WRITE-PREFLIGHT id=${sessionId} total=${Array.isArray(events) ? events.length : -1}`
          + ` emptyMessage=${emptyMessage} emptyToolCall=${emptyToolCall}`
          + ` samples=[${samples.join(',')}]`,
        )
        return { emptyMessage, emptyToolCall, samples }
      }

      /** 写后自检回读条数（**末尾 N 条**就够；整份回读只是白花时间）。 */
      const TAIL_POSTCHECK_EVENTS = 20
      /**
       * 单批超过这么多条就跳过写后自检。
       *
       * 宿主 `encodeMaterialization`（persistence-jsonl:3277）把**整批事件压成一个帧**：
       * fork / 恢复大会话的首次落盘是一个几十 MB 的巨帧。尾部读要定位帧边界，
       * 巨帧找不到起始 magic 就只能一路扩窗到整份文件，再解压那个巨帧（实测
       * 会出现数百 MB 的瞬时解压）——为了自检反倒制造一次长耗时/内存峰值。
       * 这种整份首写只发生一次，且事件刚经过 `repair` 硬闸门；**增量追加**
       * （正常发消息，1~几条）永远走自检，这才是空正文真正高发的那条路。
       */
      const POSTCHECK_MAX_BATCH = 500
      /**
       * 写后自检的**硬上限**（毫秒）。
       *
       * 自检是「已经写成功之后」的附加校验，绝不允许它把写盘结果拖成秒级：
       * 一旦读尾部超过这个时间就中止（`AbortController` 传给
       * `readTailEventsFromFile`），记 `WRITEGUARD-POSTCHECK-SKIP reason=timeout`
       * 后**放行**（写盘已成功，跳过自检只会少一次校验，不会写坏数据）。
       *
       * 150ms：真机上「尾部窗口被迫跨进首写巨帧」时单次解压可达 2.3s；
       * 本批条数 ≤ 20 时 `maxMessages` 已收窄到本批条数（正常 ≈ 1–10ms），
       * 这一条是「本批条数 > 20」等病态场景的兜底 —— 宁可少一次校验，不可拖慢写盘。
       */
      const POSTCHECK_TIMEOUT_MS = 150
      /**
       * W3（2026-12-15）：**小批次首窗**。
       *
       * 正常发消息的增量批次只有 1–8 条事件，宿主把它们压成**一帧**（几 KB 压缩）。
       * 240KB 的首窗对它们是纯浪费：多读 192KB、多扫 192KB 的帧结构。
       * 所以 `written.length <= POSTCHECK_SMALL_BATCH` 时首窗降到 64KB。
       *
       * **正确性不受影响**：`lib/tail-read.js` 把首窗钳在 `[64KB, size]`
       *（`MIN_INITIAL_TAIL_BYTES`），凑不够目标条数时按既有 **×4** 扩窗重试
       *（`:676-712`）——最坏情况只是多一次读+扫描，仍返回同一个窗口或 undefined。
       * 自检的失败语义（seq 连续 / 本批无壳 / 尾部 seq 齐全）一条没少。
       */
      const POSTCHECK_SMALL_BATCH = 8
      const POSTCHECK_WINDOW_SMALL_BYTES = 64 * 1024
      const POSTCHECK_WINDOW_BYTES = 256 * 1024
      /**
       * ## W5（2026-12-14）：分原因计数 + 每 100 次重打，**不再永久静默**
       *
       * 旧实现是 `let postcheckSkipLogged = false` 一次性闩锁：第一个触发跳过的原因
       * （最常见是首写 `written>500` 的 `large-batch`）把闩锁吃掉之后，**此后所有**
       * `WRITEGUARD-POSTCHECK-SKIP` 永远不再打日志 —— 自检形同关闭且无人知晓。
       *
       * 现在：
       *   - 每个 **reason** 各自计数（`Map<reason, count>`），**首次必打**；
       *   - 之后每累计 `POSTCHECK_SKIP_RELOG_EVERY`（=100）次重打一行，带 `count=`；
       *   - 计数表挂 `writePathStats.postcheckSkip`（模块级），**热重载不丢**，
       *     并由 {@link postcheckSkipLine} 进汇总行；
       *   - **零常态开销**：只有真的走「跳过」分支才记账（自检正常完成的批次不碰它）。
       *
       * @param {string} sessionId - 会话 id。
       * @param {string} reason - 跳过原因（有界枚举，见各调用点）。
       * @param {string} [detail] - 附加上下文。
       * @returns {void}
       */
      function logPostcheckSkip(sessionId, reason, detail) {
        const key = typeof reason === 'string' && reason !== '' ? reason : 'other'
        const bucket = writePathStats.postcheckSkip
        const count = (bucket.get(key) ?? 0) + 1
        bucket.set(key, count)
        // 首次必打；之后每 100 次重打一行（避免刷屏又不静默）。
        if (count !== 1 && count % POSTCHECK_SKIP_RELOG_EVERY !== 0) return
        diag( //#FSP:3D2E6
          `WRITEGUARD-POSTCHECK-SKIP id=${sessionId} reason=${key} count=${count}`
          + (detail === undefined ? '' : ` ${detail}`),
        )
      }

      /**
       * 写后自检：**只回读尾部 20 条**，断言 seq 连续、message 类 content 非空、
       * `tool/call` arguments 非空。失败 → 抛 `WRITEGUARD-POSTCHECK-FAIL`。
       *
       * ## 为什么必须回读磁盘（而不是复用入参）
       *
       * 入参是「我们想写的」，磁盘才是「真正写进去的」。宿主写盘链路会
       * `snapshotJsonValue` 深拷贝、按行序列化，任何一步都可能把正文丢掉；
       * 这种损坏**重读零报错**，只能靠写后立刻回读一次逮住。
       *
       * ## 为什么不整份回读（早先那块实现为什么是死代码）
       *
       * 早先这里用 `bodyRangeReader({ id }, 0, 0x7fffffff)` 读整份：`readRange`
       * 会把 `to - from` 当成**期望条数**，实测必然 `RANGE-SHORT`（got=3
       * expected=2147483647）→ 返回 undefined → 每次写盘都打一条
       * `WRITEGUARD-POSTCHECK-SKIP reason=empty-read` 然后放行 —— 自检全程没跑。
       * 即便改成真实尾 seq，整份解码对大会话也是每次写盘多一次全量解压。
       * 所以改为「`findLog` 拿路径 + 尾部读 20 条」：代价是读最后 4 MB 的一帧窗口，
       * 与首屏尾部读共用同一个现成实现（`lib/tail-read.js`）。
       *
       * ## 只对本批负责
       *
       * 尾部窗口里 `seq < 本批首条` 的事件属于历史（可能本来就有合法的空文本），
       * 不归这次写盘负责，不做正文断言；本批写出的事件一条都不许是壳。
       *
       * @param {object} store - persistence 实例（取 `findLog`）。
       * @param {string} sessionId - 会话 id。
       * @param {readonly object[]} written - 真正交给底层写盘的数组。
       * @returns {Promise<{ ok: boolean, reason?: string, seq?: number }>} 自检收据。
       *   **绝不抛（W3，2026-12-13）**：本函数在 vendor `handle.sync()` **之后**运行，
       *   此时数据已经落盘；再抛错会让宿主收到 reject 而磁盘已写成功，宿主按同 seq
       *   重试 → `SFP-COMPACT-PUSH-CONFLICT` 或 seq 空洞。所以自检只出**收据**：
       *   发现问题 -> `{ok:false, reason, seq}` + `WRITEGUARD-POSTCHECK-FAIL*` 诊断 + 计数，
       *   由调用方原样带回（`fix.ok:true` + `postcheck` 字段）；「必须拒写」的判定一律
       *   在 sync **之前**（`repair()` 的整批复检）。
       */
      async function postcheckOf(store, sessionId, written) {
        // `confirmed=false`：跳过自检（large-batch/timeout/no-path/no-findLog/empty-read）不是“已验证一致”。
        const pass = { ok: true, confirmed: false }
        if (!Array.isArray(written) || written.length === 0) return pass
        // 整份首写（fork/恢复大会话）是单个巨帧：回读要么扩到整份文件、要么解压巨帧，
        // 代价远大于收益。增量追加才是空正文高发路径，自检只守它。
        if (written.length > POSTCHECK_MAX_BATCH) {
          logPostcheckSkip(sessionId, 'large-batch', `written=${written.length}`)
          return pass
        }
        const last = written.at(-1)
        if (last === null || typeof last !== 'object' || typeof last.seq !== 'number') return pass
        if (store === null || typeof store !== 'object' || typeof store.findLog !== 'function') {
          logPostcheckSkip(sessionId, 'no-findLog')
          return pass
        }
        let path
        try {
          const resolved = await store.findLog(sessionId)
          path = resolved?.currentPath ?? resolved?.sourcePath
        } catch (error) {
          logPostcheckSkip(sessionId, 'findLog', String(error?.message ?? error).slice(0, 120))
          return pass
        }
        if (typeof path !== 'string' || path === '') {
          logPostcheckSkip(sessionId, 'no-path')
          return pass
        }
        // 尾部 20 条的序列化体积（宿主把整批压成**一个帧**，这就是回读要面对的帧）。
        // 超过尾部读窗口（`lib/tail-read.js` 初始 4 MB）时，回读只能一路扩窗到
        // 整帧再一次性解压 —— 那会在写盘路径上制造一次大内存峰值。宁可跳过自检。
        let tailBytes = 0
        const TAIL_BYTES_BUDGET = 3 * 1024 * 1024
        // 红线（2026-12-14）：**不做 `slice()` 拷贝** —— 即使只是尾部 20 条，也按索引直接遍历
        // 原数组。语义完全相同（只看最后 TAIL_POSTCHECK_EVENTS 条），零额外分配。
        const from = Math.max(0, written.length - TAIL_POSTCHECK_EVENTS)
        for (let index = from; index < written.length; index += 1) {
          // P2：廉价上界替代 JSON.stringify（后者在 200ms 增量批次上高频分配）。
          tailBytes += upperBoundJsonBytes(written[index], TAIL_BYTES_BUDGET - tailBytes)
          if (tailBytes > TAIL_BYTES_BUDGET) break
        }
        if (tailBytes > TAIL_BYTES_BUDGET) {
          logPostcheckSkip(sessionId, 'large-frame', `tailBytes~${tailBytes}`)
          return pass
        }
        let tail
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), POSTCHECK_TIMEOUT_MS)
        if (typeof timer.unref === 'function') timer.unref()
        try {
          tail = await readTailEventsFromFile({
            path,
            // ## 只读到「本批条数」为止（真机 2.3s → ≤10ms 的关键）
            //
            // 固定读 20 条时，本批只写 3 条也要凑 20 条 → 尾部窗口一路往前扩，
            // 最终跨进「首写巨帧」（vendor `encodeMaterialization` 把整批压成一帧，
            // 50–110MB JSONL）→ 解压整帧 ≈2.3s，全部落在写盘之后的等待里。
            // 本批条数少于窗口时只读本批：校验目标本来就是「本批编码没丢正文」，
            // 跨批内容不该由它验。`written.length >= 1` 已在上面保证。
            maxMessages: Math.min(TAIL_POSTCHECK_EVENTS, written.length),
            // P2：增量自检只读本批 20 条，首窗从 4MB 降到 256KB；不足时按既有 ×4 扩窗。
            // W3（2026-12-15）：小批次（≤8 条，正常发消息）再降到 64KB —— 见
            // `POSTCHECK_WINDOW_SMALL_BYTES` 的注释（钳位与 ×4 扩窗保证正确性不变）。
            initialWindowBytes: written.length <= POSTCHECK_SMALL_BATCH
              ? POSTCHECK_WINDOW_SMALL_BYTES
              : POSTCHECK_WINDOW_BYTES,
            signal: controller.signal,
          })
        } catch (error) {
          logPostcheckSkip(
            sessionId,
            controller.signal.aborted ? 'timeout' : 'read',
            String(error?.message ?? error).slice(0, 120),
          )
          return pass
        } finally {
          clearTimeout(timer)
        }
        if (controller.signal.aborted) {
          // `readTailEventsFromFile` 在 abort 时按契约返回 undefined（不抛）。
          logPostcheckSkip(sessionId, 'timeout', `ms=${POSTCHECK_TIMEOUT_MS}`)
          return pass
        }
        const events = Array.isArray(tail?.events) ? tail.events : []
        if (events.length === 0) {
          logPostcheckSkip(sessionId, 'empty-read')
          return pass
        }
        // ① seq 必须连续（宿主契约：日志 seq 稠密；出现空洞=写坏了）
        for (let index = 1; index < events.length; index += 1) {
          const prev = events[index - 1]?.seq
          const seq = events[index]?.seq
          if (typeof prev !== 'number' || typeof seq !== 'number') continue
          if (seq === prev + 1) continue
          diag( //#FSP:3F1FB
            `WRITEGUARD-POSTCHECK-FAIL id=${sessionId} firstBadSeq=${seq}`
            + ` reason=seq-gap prev=${prev} tail=${events.length}`,
          )
          // W3 (2026-12-13): 已 sync —— 只出收据，绝不抛（抛=宿主 reject 而磁盘已写成功）。
          writePathStats.postcheckFailures += 1
          notePostcheckFailure(sessionId)
          return { ok: false, reason: 'seq-gap', seq }
        }
        // ② 本批写出的那一段不许出现壳（message content 空 / tool/call arguments 空）
        const firstSeq = written[0]?.seq
        for (const event of events) {
          const seq = event?.seq
          if (typeof seq !== 'number') continue
          if (typeof firstSeq === 'number' && seq < firstSeq) continue
          const reason = shellReasonOf(event)
          if (reason === undefined) continue
          // ## item 3（2026-12-15）：与 `repair()` 共用同一「合法空正文」判据。
          // 只有**无任何壳证据**时才放行（`isLegitEmptyWithoutShellEvidence` 内含
          // 前缀区间/标记/证据检查）；带壳证据仍然失败，语义与写前拒绝一致。
          if (isLegitEmptyWithoutShellEvidence(event, sessionId)) {
            writePathStats.postcheckLegitEmptySkipped = (writePathStats.postcheckLegitEmptySkipped ?? 0) + 1
            continue
          }
          diag( //#FSP:3F775
            `WRITEGUARD-POSTCHECK-FAIL id=${sessionId} firstBadSeq=${seq}`
            + ` firstBadType=${String(event.type)} reason=${reason}`
            + ` tail=${events.length} written=${written.length}`,
          )
          diag(shellReasonLine(reason, sessionId, seq, 'postcheckOf')) //#FSP:3F870
          // W3 (2026-12-13): 已 sync —— 只出收据（reason=empty-body）。
          writePathStats.postcheckFailures += 1
          notePostcheckFailure(sessionId)
          return { ok: false, reason: 'empty-body', seq }
        }
        // ③ 本批尾部（最多 20 条）必须都能在磁盘尾部读到：写丢了同样是写盘故障
        //
        // 红线 1（2026-12-14，C1）：**不许为整批建数组/Set**。
        // 早先这里对整个 `written` 建 `expectedSeqs` 再 `splice` 只留尾 20，
        // 又对整个 `written` 建 `seen` Set —— 大批次（首写/恢复几十万条）等于两次全量分配。
        // 现在两个集合都**不存在**：
        //   - 期望 seq 按**索引**直接从 `written` 的尾窗取（与 :4543 同一个 `from` 口径）；
        //   - 磁盘读回的 `events` 本身就是尾窗（`maxMessages: min(20, written.length)`），
        //     直接对它线性扫描即可，不建 Set。
        // 复杂度 O(tail × tail) 但 tail ≤ 20 ⇒ 常数级；且没有过全批的任何分配。
        const tailFrom = Math.max(0, written.length - TAIL_POSTCHECK_EVENTS)
        let missingSeq
        for (let index = tailFrom; index < written.length; index += 1) {
          const seq = written[index]?.seq
          if (typeof seq !== 'number') continue
          let found = false
          for (let scan = 0; scan < events.length; scan += 1) {
            if (events[scan]?.seq === seq) { found = true; break }
          }
          if (!found) { missingSeq = seq; break }
        }
        if (missingSeq !== undefined) {
          diag( //#FSP:3FF24
            `WRITEGUARD-POSTCHECK-FAIL id=${sessionId} firstBadSeq=${missingSeq}`
            + ` reason=seq-missing tail=${events.length} written=${written.length}`,
          )
          // W3 (2026-12-13): 已 sync —— 只出收据（reason=seq-missing）。
          writePathStats.postcheckFailures += 1
          notePostcheckFailure(sessionId)
          return { ok: false, reason: 'seq-missing', seq: missingSeq }
        }
        // W5（2026-12-14）：把**跳过**的分原因计数带进这条已在打的汇总行（全零则不加字段）。
        const skipSummary = postcheckSkipLine()
        diag( //#FSP:401A2
          `WRITEGUARD-POSTCHECK id=${sessionId} tail=${events.length}`
          + ` written=${written.length} ok`
          + (skipSummary === '' ? '' : ` postcheckSkip={${skipSummary}}`),
        )
        writePathStats.postcheckPasses += 1
        return { ok: true, confirmed: true }
      }

      /**
       * P2：JSON 字节数的**廉价上界**（不做 stringify、不建字符串）。
       *
       * 每个 UTF-16 code unit 最多 6 字节（控制字符 `\u00XX` 的 JSON 转义上界），
       * 键名同样计入；数字/布尔给固定 32B。达到 cap 即提前返回（调用方只关心是否超限）。
       * 这是**上界**：宁可多跳过「大帧」自检，也不在 200ms 写路径上做 20 次 stringify。
       *
       * @param {unknown} value - 任意 JSON 值。
       * @param {number} cap - 超过即停。
       * @returns {number} 上界字节数（可能大于真实值）。
       */
      function upperBoundJsonBytes(value, cap) {
        let total = 0
        const stack = [value]
        while (stack.length > 0) {
          const current = stack.pop()
          if (total > cap) return total
          if (current === null || current === undefined) { total += 4; continue }
          const kind = typeof current
          if (kind === 'string') { total += current.length * 6 + 2; continue }
          if (kind === 'number' || kind === 'boolean') { total += 32; continue }
          if (kind !== 'object') { total += 16; continue }
          if (Array.isArray(current)) {
            total += 2
            for (let i = 0; i < current.length; i += 1) stack.push(current[i])
            continue
          }
          total += 2
          for (const key of Object.keys(current)) {
            total += key.length * 6 + 4
            stack.push(current[key])
          }
        }
        return total
      }

      /** 批次里是否有需要 materialize 的壳/骨架（正常批次零数组拷贝）。 */
      function batchHasShellEvents(events) {
        for (let index = 0; index < events.length; index += 1) {
          const event = events[index]
          if (event !== null && typeof event === 'object' && (isSkeletonEvent(event) || isShellMarked(event))) return true
        }
        return false
      }

      /**
       * 写盘安全（2026-12-15）：批次里的**壳/骨架**在 `repair()` 之前换成宿主真身。
       *
       * `materializeShellEventsForWrite` 只对 isSkeletonEvent/isShellMarked 调 resolveReal；
       * 取不到真身就保留原值（不伪造），随后由 `repair()` 的写前闸门 fail-closed。
       * 正常真身批次：helper 不调 resolver / 不碰磁盘（只做一次页长数组拷贝）。
       *
       * @param {readonly object[]} events - 待写批次。
       * @param {string | undefined} sessionId - persistBatch 用 header.id；materialize 用 meta.id。
       * @returns {readonly object[]} 可能已换真身的批次。
       */
      function materializeWriteBatchShells(events, sessionId) {
        if (!Array.isArray(events) || typeof sessionId !== 'string' || sessionId === '') return events
        // P10：正常真身批次直接原数组返回（不建页长副本、不调 resolver）。
        if (!batchHasShellEvents(events)) return events
        if (typeof materializeShellEventsForWrite !== 'function') {
          // seam 缺失：本批已确认含壳；不能伪造，也不能继续交给 repair（可能被放行）。直接 fail-closed。
          diag('WRITEGUARD-MATERIALIZE-SEAM-MISSING at=index.js:persistBatch/materialize（windowed-log 未导出 materializeShellEventsForWrite）') //#FSP:40F77
          const error = new Error('session-firstpaint: WRITEGUARD-MATERIALIZE-SEAM-MISSING（含壳批次无真身解析器，拒绝写盘）')
          error.code = 'WRITEGUARD-MATERIALIZE-SEAM-MISSING'
          throw error //#FSP:410E7
        }
        const session = ctx.sessions?.get?.(sessionId)
        const result = materializeShellEventsForWrite(events, (event) => {
          // window-core 专用真身 API：data.snapshotEvents(seq,seq+1) → eventAt；仍壳/undefined
          // 会抛 SFP-WRITE-REAL-UNAVAILABLE（本 helper 记为 rejected）。
          if (typeof resolveRealEventForWrite === 'function' && session !== undefined) {
            try { return resolveRealEventForWrite(session, event) } catch { return undefined }
          }
          // 兼容旧版 windowed-log：eventAt 结果必须**确认非骨架/非壳标记**才当真身。
          if (session === undefined || typeof session.eventAt !== 'function') return undefined
          try {
            const real = session.eventAt(event.seq)
            if (real !== undefined && real !== null && !isSkeletonEvent(real) && !isShellMarked(real)) return real
            return undefined
          } catch {
            return undefined
          }
        })
        if (result.rejected > 0) {
          // helper 已保留原壳（不伪造）；这里显式拒绝写盘，绝不把壳交给持久化。
          diag( //#FSP:41590
            `WRITEGUARD-MATERIALIZE-REJECTED id=${sessionId} rejected=${result.rejected}`
            + ` materialized=${result.materialized}`
            + ' at=index.js:persistBatch/materialize（真身不可用，写前 fail-closed）',
          )
          const error = new Error(`session-firstpaint: WRITEGUARD-MATERIALIZE-REJECTED id=${sessionId} rejected=${result.rejected}（真身不可用，拒绝写盘）`)
          error.code = 'WRITEGUARD-MATERIALIZE-REJECTED'
          throw error //#FSP:4178B
        }
        if (result.materialized > 0) {
          diag( //#FSP:417DF
            `WRITEGUARD-MATERIALIZED id=${sessionId} count=${result.materialized}`
            + ' at=index.js:persistBatch/materialize（repair 前把壳换成宿主真身）',
          )
        }
        return result.events
      }

      async function persistBatch(header, events, isMaterialized, inheritedEventCount) {
        // 继承段长度先归一化：宿主合法缺省（undefined/null → 0，与 toHeaderLine 的 `?? 0` 同口径），
        // 只有非法值才会抛（非法值在宿主侧不会报错、只会写错继承段）。
        const inherited = normalizedInheritedEventCount(header?.id, inheritedEventCount, 'persistBatch')
        const fixed = repair(header, materializeWriteBatchShells(events, header?.id), isMaterialized, inherited)
        if (typeof header?.id === 'string') preflightOf(header.id, fixed)
        const result = await originalPersistBatch2.call(
          this, header, fixed, isMaterialized, inherited,
        )
        // ## W3 (2026-12-13): 写后自检**不再抛** —— 它发生在 vendor `handle.sync()` 之后，
        //    数据已落盘。抛错会让宿主 reject 而磁盘已写成功，宿主按同 seq 重试 →
        //    `SFP-COMPACT-PUSH-CONFLICT` 或 seq 空洞。这里把它折成收据的一部分：
        //    以 `{...result, ok:true, postcheck}` 交回（`result` 是宿主自己的返回值，
        //    不能替换）；拒写判定一律在 `repair()`（sync 之前）完成。
        const postcheck = typeof header?.id === 'string'
          ? await postcheckOf(this, header.id, fixed)
          : { ok: true }
        // 实时壳缓存：只有**写后自检确认磁盘与本批一致**（confirmed=true）才更新 sidecar；
        // postcheck 失败或跳过（large-batch/timeout/no-path…）绝不推进缓存。
        if (typeof header?.id === 'string' && shouldScheduleLiveShellCacheRefresh({ isMaterialized, postcheck })) {
          try { scheduleLiveShellCacheRefresh({ store: this, header, events: fixed, isMaterialized, diag }) } catch { /* fail-open */ }
        }
        // W3（2026-12-13 裁决）：本次写盘自检通过 → 清除该会话的失败记录（生命周期闭环）。
        if (typeof header?.id === 'string' && postcheck.ok === true) clearPostcheckFailure(header.id)
        return attachWriteReceipt(result, postcheck)
      }
      async function materialize(meta, inheritedEventCount, events) {
        // 整份首次落盘：不许裁剪（isMaterialized === false）。继承段长度同样先归一化。
        const inherited = normalizedInheritedEventCount(meta?.id, inheritedEventCount, 'materialize')
        const fixed = repair(meta, materializeWriteBatchShells(events, meta?.id), false, inherited)
        if (typeof meta?.id === 'string') preflightOf(meta.id, fixed)
        const result = await originalMaterialize2.call(this, meta, inherited, fixed)
        // W3 (2026-12-13): 同 persistBatch —— 自检只出收据，绝不抛。
        const postcheck = typeof meta?.id === 'string'
          ? await postcheckOf(this, meta.id, fixed)
          : { ok: true }
        // 实时壳缓存：首写同样只在 postcheck **确认**后才写（大批判通常跳过自检 → 不写）。
        if (typeof meta?.id === 'string' && shouldScheduleLiveShellCacheRefresh({ isMaterialized: false, postcheck })) {
          try { scheduleLiveShellCacheRefresh({ store: this, header: meta, events: fixed, isMaterialized: false, diag }) } catch { /* fail-open */ }
        }
        // W3（2026-12-13 裁决）：同 persistBatch —— 自检通过即清除失败记录。
        if (typeof meta?.id === 'string' && postcheck.ok === true) clearPostcheckFailure(meta.id)
        return attachWriteReceipt(result, postcheck)
      }
      try {
        Object.defineProperty(proto2, 'persistBatch', {
          value: persistBatch, writable: true, configurable: true, enumerable: false,
        })
        if (typeof originalMaterialize2 === 'function') {
          Object.defineProperty(proto2, 'materialize', {
            value: materialize, writable: true, configurable: true, enumerable: false,
          })
        }
        // #9.2（2026-12-13）：登记「当前这一层是谁」——下一次热重载靠它识别并先摘旧的。
        // 只有**真正装成**才写；写失败（冻结原型）走下面的 catch，按安装失败处理。
        // W16：把自己的层身份写到包装函数上（见 LAYER 注释）。
        // `inner` = 本层安装时下面那一层（可能 undefined），dispose 时用来判「我还在链条里吗」。
        Object.defineProperty(persistBatch, LAYER, {
          value: { id: installSeq += 1, inner: originalPersistBatch2, installedAt: Date.now() },
          writable: false,
          configurable: true,
          enumerable: false,
        })
        if (typeof originalMaterialize2 === 'function') {
          Object.defineProperty(materialize, LAYER, {
            value: { id: installSeq, inner: originalMaterialize2, installedAt: Date.now() },
            writable: false,
            configurable: true,
            enumerable: false,
          })
        }
        Object.defineProperty(proto2, WINDOW_WRITE_GUARD_PATCHED, {
          value: {
            dispose: outerDispose,
            wrapped: persistBatch,
            wrappedMaterialize: typeof originalMaterialize2 === 'function' ? materialize : undefined,
            installedAt: Date.now(),
          },
          writable: true,
          configurable: true,
          enumerable: false,
        })
      } catch (error) {
        // 挂载点不可写（冻结 / 代理拒绝 defineProperty）：先回滚已装的一半，
        // 再**禁用窗口化** —— 装不上守卫就不许窗口化，写盘仍是真身。
        try {
          if (proto2.persistBatch === persistBatch) {
            Object.defineProperty(proto2, 'persistBatch', {
              value: originalPersistBatch2, writable: true, configurable: true, enumerable: false,
            })
          }
        } catch {
          // 回滚失败：下面 disableWindowing 仍会把窗口化停掉，正确性由它兜底。
        }
        return disableWindowing(
          'install-failed',
          `defineProperty=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
        )
      }
      diag('WINDOW-WRITE-GUARD-ARMED persistBatch/materialize（拒绝把骨架写盘）') //#FSP:43101
      /**
       * 外层卸载（#9.2，2026-12-13）。
       *
       * 契约（与 `lib/write-guard.js` 的 `stop()` 同形）：
       *   - **只摘自己**：`proto2.persistBatch === persistBatch` 才还原，否则说明第三方/内层已接管，
       *     无条件回写会把别人的实现冲掉（并让调用链断在这一层）；
       *   - 还原目标是**安装时捕获的那一个**（可能是内层包装）。因为本层是 `ctx.effect` 里后装的，
       *     LIFO 清理时先摘外层再把内层交还，顺序天然正确；若某个 fiber 的 cleanup 顺序错乱，
       *     内层的 `stop()` 会因 `!== ` 跳过还原（它自己会打 `SFP-WRITEGUARD-DETACH-SKIP`），
       *     结果是**内层残留**而不是外层残留——内层对“无骨架批次”是直通的，风险低于悬空的外层。
       *   - 只删除**我们自己的**标记（`wrapped === persistBatch` 时）。
       *
       * @returns {void}
       */
      function outerDispose() {
        /**
         * W16（2026-12-14）：`skipped` 现在**必须区分两种形态**，不再一个计数混用：
         *
         *   - `buried`：本层仍在链条里，只是**被更新的外层正常包住**（LIFO 清理时必然发生）。
         *     这是正常形态 —— 不再回写（回写会冲掉新层），只留一行可查的码。
         *   - `dropped`：链条里**找不到本层**，说明它被人替换/摘掉且没再包 —— 真异常，
         *     此时 `originalPersistBatch2` 那层也没人接，必须显式报出来。
         *
         * 判据来自 {@link layerChainContains}（沿包装函数自身的 `LAYER.inner` 走），
         * 不依赖原型上那个**只有一个槽**的 `WINDOW_WRITE_GUARD_PATCHED`（早先正是它
         * 让「被包住」与「掉链」同形）。
         */
        let buried = 0
        let dropped = 0
        try {
          if (proto2.persistBatch === persistBatch) {
            Object.defineProperty(proto2, 'persistBatch', {
              value: originalPersistBatch2, writable: true, configurable: true, enumerable: false,
            })
          } else if (layerChainContains(proto2.persistBatch, persistBatch)) {
            buried += 1
          } else {
            dropped += 1
          }
          if (typeof originalMaterialize2 === 'function') {
            if (proto2.materialize === materialize) {
              Object.defineProperty(proto2, 'materialize', {
                value: originalMaterialize2, writable: true, configurable: true, enumerable: false,
              })
            } else if (layerChainContains(proto2.materialize, materialize)) {
              buried += 1
            } else {
              dropped += 1
            }
          }
        } catch (error) {
          // 还原失败不许抛（ctx cleanup 里抛会把一次正常卸载变成异常），但必须留码。
          diag( //#FSP:43CF8
            'WINDOW-WRITE-GUARD-DETACH-FAIL'
            + ` reason=restore-throw detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`,
          )
          return
        }
        try {
          const mine = proto2[WINDOW_WRITE_GUARD_PATCHED]
          if (mine !== undefined && mine !== null && typeof mine === 'object' && mine.wrapped === persistBatch) {
            delete proto2[WINDOW_WRITE_GUARD_PATCHED]
          }
        } catch {
          /* 标记删除失败不影响已完成的还原 */
        }
        // W16：两种形态各有唯一码。`buried` 只打一行可查（正常），`dropped` 必须显眼。
        if (buried > 0) {
          diag( //#FSP:43FC1
            `SFP-WINDOW-WRITE-GUARD-DETACH-SKIP skipped=${buried}`
            + ' reason=buried-by-newer-layer at=index.js:outerDispose'
            + '（本层仍在链条里、被更新的外层正常包住：不回写，避免冲掉新层）',
          )
        }
        if (dropped > 0) {
          diag( //#FSP:44108
            `SFP-WINDOW-WRITE-GUARD-DETACH-LOST lost=${dropped}`
            + ' reason=not-in-chain at=index.js:outerDispose'
            + '（链条里找不到本层：被替换或摘掉却没再包 —— 写盘守卫在本层到内层之间出现缺口，需排查）',
          )
        }
        diag('WINDOW-WRITE-GUARD stopped') //#FSP:4424D
      }
      return outerDispose
    },
    'session-firstpaint: window skeleton write guard',
  )
  // 插件装载/重载时留一条记录，用来确认磁盘上的新代码确实被加载了。
  diag(`INSTALL maxMessages=${resolveMaxMessages(config)} turnWindow=${resolveTurnWindow(config)} turnMinMessages=${resolveTurnMinMessages(config)} turnMaxTurns=${resolveTurnMax(config)} segmented=yes stallWatch=yes profile=yes memo=${resolveMemoBudget(config) / 1048576}MB historyRewrite=${config?.historyRewrite === true ? 'on' : 'off'} sample=${config?.sample === true ? 'on' : 'off'}`) //#FSP:44347
}

/** 供离线自测读取的最近一次冷开时间，避免为测试导出内部状态。 */
export function lastColdOpen() {
  return { ...coldOpen }
}
