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

import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readTailEventsFromFile } from './lib/tail-read.js'
import { installProfile, installQueryProbe } from './lib/profile.js'
import { installGcWatch } from './lib/gc-watch.js'
import { sampleOnce } from './lib/sample.js'
import { installFastLoad } from './lib/fast-load.js'
import { installQueryFastPath } from './lib/query-fast.js'
import { installPrefetch, PREFETCH_DEFAULTS } from './lib/prefetch.js'
import { installHistoryCap } from './lib/history-cap.js'
import { isSlimmedEvent, releaseProvenance, setProvenanceDiag, sweepProvenance } from './lib/slim-events.js'
import { installMemoBudget, MEMO_BUDGET_DEFAULTS } from './lib/memo-budget.js'
import { installSlimMemo } from './lib/slim-memo.js'
import { installWriteGuard } from './lib/write-guard.js'
import { SurfaceBodyLoader } from './lib/surface-body.js'
import { installSurfaceBody } from './lib/surface-body-patch.js'
import { installHeapGuard } from './lib/heap-guard.js'
import { installLoadFlight } from './lib/load-flight.js'
import { installCatalogFastPath } from './lib/catalog-fast.js'
import { installListArtifactsCache } from './lib/list-artifacts-cache.js'
import { installFrameSplit } from './lib/frame-split.js'
import { installLoadsProbe } from './lib/loads-probe.js'
import { installWindowedLog } from './lib/windowed-log.js'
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
  } catch {
    return undefined
  }
}

/** 打补丁标记，避免热重载时重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.patched')

/** 首屏目标消息条数；够渲染最近几轮对话即可。 */
const DEFAULT_MAX_MESSAGES = 50

/** 首屏目标轮数：优先按整轮对齐，比按条数截断更符合阅读习惯。 */
const DEFAULT_TURN_WINDOW = 3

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
  } catch {
    hostRoot = undefined
  }
  if (typeof hostRoot === 'string' && hostRoot !== '') return hostRoot
  return sessionsRootPath()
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

/** 把缓冲行一次性追加到日志文件；失败就丢掉这批，绝不影响主流程。 */
function flushDiag() {
  if (diagBuffer.length === 0) return
  const lines = diagBuffer.splice(0, diagBuffer.length).join('')
  try {
    const path = diagPath()
    appendFileSync(path, lines)
    diagBytesSinceRotate += lines.length
    // 轮转只在确实超过阈值时做一次，而不是每次写都 statSync。
    if (diagBytesSinceRotate > 512 * 1024) {
      diagBytesSinceRotate = 0
      try {
        if (statSync(path).size > 512 * 1024) renameSync(path, `${path}.1`)
      } catch {
        // 文件不存在：无需轮转。
      }
    }
  } catch {
    // 诊断失败不影响主流程。
  }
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

/** 追加一行诊断（纯内存操作，调用方可以放心放在关键路径上）。 */
function diag(line) {
  // 观测自身的输出不进轨迹，否则会把自己淹没。
  if (!line.startsWith('STALL ') && !line.startsWith('GC ')) {
    const space = line.indexOf(' ')
    noteTrail(space < 0 ? line : line.slice(0, space))
  }
  diagBuffer.push(`${new Date().toISOString()} ${line}\n`)
  if (diagBuffer.length > 512) diagBuffer.splice(0, diagBuffer.length - 512)
  if (diagFlushTimer !== null) return
  diagFlushTimer = setTimeout(() => {
    diagFlushTimer = null
    flushDiag()
  }, 250)
  if (typeof diagFlushTimer.unref === 'function') diagFlushTimer.unref()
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
      diag(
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
async function tryTailFirst(ctx, sessionId, log, config, prefetch, signal) {
  const tStat = Date.now()
  let stat
  try {
    stat = await ctx.sessionPersistence.stat(sessionId)
  } catch (error) {
    log(`stat 失败，退回原实现：${String(error)}`)
    diag(`MISS stat-failed ${sessionId} ${String(error)}`)
    return undefined
  }
  const statMs = Date.now() - tStat
  if (stat === undefined) {
    diag(`MISS no-stat ${sessionId}`)
    return undefined
  }
  // 只处理当前格式代的 zstd 产物；历史代与未压缩布局都退回。
  const location = stat.location
  if (location === undefined || typeof location.path !== 'string') return undefined
  if (!location.path.endsWith('.jsonl.zstd')) return undefined

  // ---- 预缓存命中：尾部窗口已经在空闲时算好，直接用 ----
  const cachedEntry = prefetch.lookup(location.path)
  let cached = cachedEntry
  if (cached !== undefined) {
    // 加固：预取快照必须与冷开采用同样的轮次对齐。旧缓存是按「消息数硬截」
    // 算出来的，起点可能落在轮次中间——直接服务会让客户端看到半轮和缺失
    // `turn/start` 的残片（实测 25 条，而同一会话正确窗口是 435 条）。
    const wantsTurns = resolveTurnWindow(config) > 0
    const firstEvent = cached.records?.[0]
    const firstType = firstEvent?.event?.type ?? firstEvent?.type
    const alignedOk = !wantsTurns || firstType === 'turn/start'
    if (alignedOk) {
      // 预缓存快照若没带投影基线，用缓存补上：否则状态栏按窗口折叠，
      // 整份 99 轮的会话会显示成 2 轮。
      if (cached.projections === undefined) {
        const block = cachedProjectionBlock(ctx, stat.header)
        if (block !== undefined) cached = { ...cached, projections: block }
      }
      const totalMs = Date.now() - tStat
      log(`首屏命中预缓存：${cached.records.length} 条事件，cursor=${cached.cursor}，用时 ${totalMs} ms`)
      diag(
        `HIT-CACHED ${sessionId} stat=${statMs}ms total=${totalMs}ms`
        + ` records=${cached.records.length} cursor=${cached.cursor}`
        + ` proj=${cached.projections === undefined ? 'no' : 'yes'}`,
      )
      return cached
    }
    diag(
      `HIT-CACHED-UNALIGNED ${sessionId} first=${firstType}`
      + ` records=${cached.records.length}`,
    )
    prefetch.drop(location.path)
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
    diag(`MISS read-failed ${sessionId} ${String(error)}`)
    return undefined
  }
  const readMs = Date.now() - tRead
  if (tail === undefined) {
    log('尾部解析未得到连续窗口，退回原实现')
    diag(`MISS tail-failed ${sessionId}`)
    return undefined
  }
  const totalMs = statMs + readMs

  const header = stat.header
  // 整份会话的投影基线（sessionStats 等）：不带它，客户端只能按窗口折叠，
  // 99 轮的会话会在状态栏显示成 2 轮。
  const projections = cachedProjectionBlock(ctx, header)
  const snapshot = {
    type: 'snapshot',
    header: {
      version: header.version,
      id: header.id,
      createdAt: header.createdAt,
      isSeeded: header.isSeeded,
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
  diag(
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
 * 的消费者都会看到有损事件」，只能靠保留集 + 写盘守卫兜住。所以它必须与
 * 窗口化一样是**部署期开关**，默认关、`=== '1'` 才开。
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
  if (config?.compactEnabled === true) return true
  if (config?.compactEnabled === false) return false
  return process.env.DSH_FIRSTPAINT_COMPACT === '1'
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
 * 首屏预缓存每条保留的消息条数。
 *
 * 比 `maxMessages` 小：预缓存只需要「打开就能看到最近几轮」，
 * 更早的内容客户端上滚时会照常 `loadOlder` 补齐。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 正整数。
 */
function resolvePrefetchMessages(config) {
  const configured = config?.prefetchMessages
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return PREFETCH_DEFAULTS.messages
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
  const configured = config?.maxMessages
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    return configured
  }
  return DEFAULT_MAX_MESSAGES
}

/**
 * 解析首屏轮数目标。
 * @param {object | undefined} config - 插件配置。
 * @returns {number} 轮数；0 表示退回按条数截断。
 */
function resolveTurnWindow(config) {
  const configured = config?.turnWindow
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 0) {
    return configured
  }
  return DEFAULT_TURN_WINDOW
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
  if (effective <= cap && request?.turnWindow === undefined) return request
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
  firstMsSum: 0,
  firstMsMax: 0,
  firstMsCount: 0,
  windowStart: 0,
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
  if (total === 0) {
    burst.windowStart = 0
    return
  }
  const seconds = Math.max(0.001, (Date.now() - burst.windowStart) / 1000)
  const avg = burst.firstMsCount === 0 ? 0 : burst.firstMsSum / burst.firstMsCount
  const last = latestWarmOpen
  diag(
    `WARM-BURST switches=${total} opened=${burst.warmOpen} cancelled=${burst.cancelled}`
    + ` ${seconds.toFixed(1)}s (${(total / seconds).toFixed(1)}/s)`
    + ` first avg=${avg.toFixed(0)}ms max=${burst.firstMsMax}ms`
    + (last === undefined ? '' : ` last=${last.sessionId} ${last.firstMs}ms`)
    + ` cap=${burstCap}`,
  )
  burst.warm = 0
  burst.warmOpen = 0
  burst.cancelled = 0
  burst.firstMsSum = 0
  burst.firstMsMax = 0
  burst.firstMsCount = 0
  burst.windowStart = 0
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
    real = bodyRangeReader({ id: sessionId }, lo, hi + 1)
  } catch {
    return frame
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
    // session-6e78a916 冷开时只有 BEGIN、没有 HIT/MISS，两秒后出现
    // superseded 取消，正是被这条规则误伤（tryTailFirst 的中止分支静默返回后，
    // 回落到原实现时合并信号已 aborted，于是一个快照都交不出去）。
    //
    // 键盘快速切会话的场景不受影响：切走时客户端会 abort 旧流，条件成立，
    // 昂贵解码照样被中止。
    if (sessionId !== undefined) {
      const previous = activeOpen
      const worthEvicting = previous !== undefined
        && previous.sessionId !== sessionId
        && previous.controller.signal.aborted === false
        && previous.clientSignal?.aborted === true
        && (previous.settled === false || previous.cold === true)
      if (worthEvicting) {
        noteFire('cancelled')
        previous.controller.abort(new Error('superseded by another session open'))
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
      diag(`BEGIN ${sessionId} cold=true cap=${cap}`)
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
        snapshot = await tryTailFirst(ctx, sessionId, log, config, prefetch, cancelSignal ?? signal)
      } catch (error) {
        log(`尾部读取异常，退回原实现：${String(error)}`)
        diag(`MISS tail-threw ${sessionId} ${String(error)}`)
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
          diag(`MISS inner-start-failed ${sessionId} ${String(error)}`)
          inner = undefined
          pending = undefined
          return false
        }
      }

      if (snapshot !== undefined) {
        const tEmit = Date.now()
        diag(`EMIT ${sessionId} firstpaint=${tEmit - tFollow}ms`)
        // 冷会话首帧交出后**仍然**标记 settled，但它 `cold=true`，
        // 驱逐判定里依然会被中断——因为首帧之后还有秒级的完整解码
        // 在抢主线程，那才是必须打断的部分。
        if (entry !== undefined) entry.settled = true
        yield snapshot
        // 让出一次完整的事件循环：把已排队的 socket 写冲出去，让渲染进程真的
        // 收到并画出这一帧。这一步之后才允许解码开始抢主线程。
        const tFlush = Date.now()
        await new Promise(resolve => setTimeout(resolve, 0))
        diag(`FLUSH ${sessionId} flushWait=${Date.now() - tFlush}ms`)
        if (!startInner()) return
        try {
          // 丢弃原实现那份等价 opening（cursor 与上面同一个尾部 seq）。
          const opening = await pending
          diag(`OPENING ${sessionId} resumeWatch=${Date.now() - tEmit}ms afterEmit total=${Date.now() - tFollow}ms cursor=${opening.done === true ? 'done' : opening.value?.cursor}`)
          if (opening.done === true) return
          // 首屏之后的完整读取是最贵的一段（秒级同步解码）。
          // 一旦被新会话取代就立刻退出，不要继续抢主线程。
          for (;;) {
            if (aborted()) return
            const next = await inner.next()
            if (next.done === true) return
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
            if (aborted()) return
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

/**
 * 插件入口：安装运行时补丁，并注册还原。
 * @param {object} ctx - 插件上下文。
 * @param {object | undefined} config - 插件配置，由 Loader 传入而不是读 ctx.config。
 */
export function apply(ctx, config) {
  // 首屏预缓存：把「未归档普通会话」的尾部窗口在空闲时先算好。
  // 实测 29 个目标、28 个可缓存、总占用 288 KB，冷开省掉 100~1000 ms。
  // 必须在 follow 补丁之前装好，补丁闭包要拿到同一个 cache 实例。
  let prefetch = NULL_PREFETCH
  /** 窗口化句柄（供诊断/离线自测读取）。 */
  let windowedLog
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

  let writeGuard = () => {}
  ctx.effect(
    () => {
      writeGuard = installWriteGuard({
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
          } catch {
            return undefined
          }
        },
        diag,
      })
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
  const surfaceLoader = new SurfaceBodyLoader({ sessionsRoot, diag })
  let surfaceBody = () => {}
  ctx.effect(
    () => {
      surfaceBody = installSurfaceBody({
        sessions: ctx.sessions,
        loader: surfaceLoader,
        diag,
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
  bodyRangeReader = createRangeReader({ sessionsRoot, diag })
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
  // 分段计时补丁：只读计时，不改变任何行为，用来定位冷读的各段耗时。
  ctx.effect(
    () => installProfile({
      persistence: ctx.sessionPersistence,
      diag,
      thresholdMs: config?.profileThresholdMs,
    }),
    'session-firstpaint: cold-read profile',
  )
  // surface 快照计时：这些方法内部逐个 structuredClone 事件，
  // 采样显示累计 3893 ms，是首屏之后卡顿的主要嫌疑。
  ctx.effect(
    () => installQueryProbe({
      sessionQuery: ctx.sessionQuery,
      diag,
      thresholdMs: config?.profileThresholdMs,
    }),
    'session-firstpaint: query probe',
  )
  // 消除 snapshotLive 的全量深拷贝：实测一次 33 MB 会话要克隆 43950 个事件，
  // 花掉 1.4～2.2 秒、多占 418 MB 堆，而这些事件本来就是 deepFreeze 过的不可变值。
  ctx.effect(
    () => installFastLoad({ sessionQuery: ctx.sessionQuery, persistence: ctx.sessionPersistence, diag }),
    'session-firstpaint: shared load',
  )
  // 消除 sessionQuery 上两处纯浪费：
  // readSession 里被丢弃的 Session.create（3.1 s）与逐事件克隆（2.5 s）；
  // readEvent 每次全量 list 会话（每次 1.3 s，连续 5 次合计 6.5 s）。
  ctx.effect(
    () => installQueryFastPath({
      sessionQuery: ctx.sessionQuery,
      persistence: ctx.sessionPersistence,
      diag,
    }),
    'session-firstpaint: query fast path',
  )
  // 常驻卡顿归因：区分「GC 造成」还是「同步代码造成」。
  // CPU 采样改成一次性触发，不再常驻——上一版常驻采样器自激出 3.1 s 周期卡顿，
  // 原因见 lib/sample.js 顶部说明。
  ctx.effect(
    () => installGcWatch({
      diag,
      stallMs: config?.stallThresholdMs,
      gcMs: config?.gcThresholdMs,
      trail: readTrail,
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
      const off = ctx.on('session/disposed', (session) => {
        // **绝不**让清理抛错：session/disposed 是宿主的卸载路径，
        // 这里抛会干扰宿主 teardown（宿主只 warn，但没必要制造噪音）。
        try {
          releaseProvenance(session?.id)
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
          } catch {
            // 判据抛错时保守不删（返回 true = 当作还活着）。
            return true
          }
        })
        if (dropped > 0) diag(`PROVENANCE-SWEEP 清掉 ${dropped} 条已卸载会话的 provenance（热重载遗留）`)
      } catch {
        /* 清扫失败不影响启动 */
      }
      return () => {
        try {
          if (typeof off === 'function') off()
        } catch {
          /* 撤监听失败不影响卸载 */
        }
        setProvenanceDiag(undefined)
      }
    },
    'session-firstpaint: provenance lifecycle',
  )
  // 会话窗口化 v4-dual（稀疏化 + 双窗 + 按区间读取）：把大会话的旧事件槽位
  // 清空，只驻留尾部窗口。
  //
  // 实测（session-c6fe563f，88,499 事件 / 65.92 MB zstd）：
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
  ctx.effect(
    () => {
      const compactEnabled = resolveCompactEnabled(config)
      const handle = installWindowedLog({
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
        compactMinEvents: resolveCompactMinEvents(config),
        compactLru: resolveCompactLru(config),
        diag,
      })
      windowedLog = handle
      // 单独一行（不改 `INSTALL` 行）：关闭时**不输出**，保证关闭态日志逐字节相同。
      if (compactEnabled) {
        diag(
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
      const target = ctx.sessionPersistence
      const proto2 = target === undefined || target === null
        ? undefined
        : (() => {
            for (let p = Object.getPrototypeOf(target); p !== null; p = Object.getPrototypeOf(p)) {
              if (typeof Object.getOwnPropertyDescriptor(p, 'persistBatch')?.value === 'function') return p
            }
            return undefined
          })()
      if (proto2 === undefined) {
        diag('WINDOW-WRITE-GUARD-SKIP persistBatch-not-found')
        return () => {}
      }
      const originalPersistBatch2 = proto2.persistBatch
      const originalMaterialize2 = proto2.materialize
      /** 从批次里修掉骨架；补不到就整批拒绝（抛错，宁可写失败不可写坏）。 */
      const repair = (header, events) => {
        const handle = windowedLog
        if (handle === undefined) return events
        const sessionId = header?.id
        if (typeof sessionId !== 'string') return events
        // 注意：**不要**用 `header.parentSession` 找父会话——宿主
        // `SessionStore.fork()` 传的 meta 只有 `cwd` 和 `isSeeded`，
        // 不含 `parentSession`（实测 `B.header.parentSession === undefined`）。
        // 所以这里没有可用的父 id，靠骨架自带的 `skeletonSourceOf` 就够了。
        const fixed = handle.rehydrateForWrite(sessionId, events)
        if (fixed === undefined) {
          throw new Error(
            `session-firstpaint: refusing to persist window skeletons for session "${sessionId}"`
            + '（回盘失败，拒绝写盘以免永久损坏会话文件）',
          )
        }
        return fixed.events
      }
      async function persistBatch(header, events, isMaterialized, inheritedEventCount) {
        return originalPersistBatch2.call(
          this, header, repair(header, events), isMaterialized, inheritedEventCount,
        )
      }
      async function materialize(meta, inheritedEventCount, events) {
        return originalMaterialize2.call(this, meta, inheritedEventCount, repair(meta, events))
      }
      Object.defineProperty(proto2, 'persistBatch', {
        value: persistBatch, writable: true, configurable: true, enumerable: false,
      })
      if (typeof originalMaterialize2 === 'function') {
        Object.defineProperty(proto2, 'materialize', {
          value: materialize, writable: true, configurable: true, enumerable: false,
        })
      }
      diag('WINDOW-WRITE-GUARD-ARMED persistBatch/materialize（拒绝把骨架写盘）')
      return () => {
        if (proto2.persistBatch === persistBatch) {
          Object.defineProperty(proto2, 'persistBatch', {
            value: originalPersistBatch2, writable: true, configurable: true, enumerable: false,
          })
        }
        if (typeof originalMaterialize2 === 'function' && proto2.materialize === materialize) {
          Object.defineProperty(proto2, 'materialize', {
            value: originalMaterialize2, writable: true, configurable: true, enumerable: false,
          })
        }
      }
    },
    'session-firstpaint: window skeleton write guard',
  )
  // 插件装载/重载时留一条记录，用来确认磁盘上的新代码确实被加载了。
  diag(`INSTALL maxMessages=${resolveMaxMessages(config)} turnWindow=${resolveTurnWindow(config)} turnMinMessages=${resolveTurnMinMessages(config)} turnMaxTurns=${resolveTurnMax(config)} segmented=yes stallWatch=yes profile=yes memo=${resolveMemoBudget(config) / 1048576}MB historyRewrite=${config?.historyRewrite === true ? 'on' : 'off'} sample=${config?.sample === true ? 'on' : 'off'}`)
}

/** 供离线自测读取的最近一次冷开时间，避免为测试导出内部状态。 */
export function lastColdOpen() {
  return { ...coldOpen }
}

