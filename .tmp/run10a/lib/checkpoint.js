/**
 * 会话 fold 状态的 checkpoint：把「事件算出来的状态」独立存下来，
 * 让加载时不必重放历史事件。
 *
 * ## 为什么需要（复审实测）
 *
 * 之前我以为 fold 是惰性的、几乎不要钱。复审推翻了这个判断：
 *
 * | fold | 首次耗时 | 说明 |
 * |---|---|---|
 * | `surface.nodes` | 0 ms | 惰性，确实免费 |
 * | `deriveMessages` | 0–1 ms | 同上 |
 * | **`toolHistory`** | **351 ms** | 遍历全部 36,618 条，183 条 header 各带 92–104 KB tools，逐工具 `JSON.stringify` 比对 |
 * | `requestHeader` | 2 ms | |
 * | `requestContext` | 1 ms | |
 *
 * 注入 `toolHistorySeq = log.length` 后首次也是 **0 ms**。所以 checkpoint 的价值
 * 是双重的：省 351 ms 重算，且让稀疏 log 能正常服务这些 fold。
 *
 * ## 体积构成（实测 1,033 KB / 36,582 条会话）
 *
 * | 项 | 体积 | 能否再压 |
 * |---|---|---|
 * | 对象池 101 份 | 620 KB | 6 份大 tools 数组（547 KB）是必要内容；95 份单工具来自 developer/message 的 tool-addition |
 * | headerMap 183 项 | 1.7 KB | 只存 seq → 池下标 |
 * | nodes / derived / folds | 约 410 KB | derived 只存窗口外节点对应的部分 |
 *
 * ## 失效检测（四层，成本递增）
 *
 * | 层 | 检查 | 成本 | 抓什么 |
 * |---|---|---|---|
 * | L1 | `ino` / `size` / `mtimeNs` / `ctimeNs` | 0.02 ms | DSH 追加、文件被替换、外部改写 |
 * | L2 | `frameCount` | 2.7 ms | 追加、截断 |
 * | L3 | `lastSeq`（语义指纹） | +5 ms | **最强**，seq 无法伪造成一致 |
 * | L4 | `tailHash` | 0.02 ms | 尾部内容变化 |
 *
 * 实测（`_cp-real.mjs` 6/6、`_cp-semantic.mjs` 3/3）：即使刻意恢复 `mtime`+`ctime`，
 * `lastSeq` 变化也必被捕获。唯一漏检场景是「只改中间帧且 seq 不变」，需要特权 +
 * 精确时间伪造，且后果只是「用了旧状态」而非数据损坏。
 *
 * ## 一次都没测过的事（写在这里提醒）
 *
 * checkpoint 落盘后会话继续追加，文件就比 checkpoint 新。加载时若 `lastSeq` 不一致，
 * 本实现**直接丢弃 checkpoint 走全量**，不做增量 fold。因为当前宿主没有暴露
 * 「从 seq N 增量 fold」的接口，自己做容易出错。代价是该会话首次加载退回全量。
 */

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { fsPath as sharedFsPath } from './utils.js'

/**
 * `checkpoint.js` 的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * 位移码占位统一写 `[<SHIFT>]`（不手填，事后统一回填）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const CHECKPOINT_CODE = Object.freeze({
  /**
   * checkpoint 文件**不存在** —— 这是「还没写过」的**正常**状态，不是失败。
   *
   * 必须与 {@link READ_FAIL} 分开：改前两者都是 `undefined`，调用方只能
   * 一律当「没有 checkpoint」静默重建，真正的 IO 故障被吞掉。
   */
  ABSENT: 'FSP-CKPT-ABSENT',
  /** 读 checkpoint 文件失败（权限 / IO 等意外错误）。 */
  READ_FAIL: 'FSP-CKPT-READ-FAIL',
  /** checkpoint 文件存在但内容不是合法 JSON（损坏）。 */
  PARSE_FAIL: 'FSP-CKPT-PARSE-FAIL',
  /** 写 checkpoint 失败（tmp 写入 / rename / mkdir）。 */
  WRITE_FAIL: 'FSP-CKPT-WRITE-FAIL',
})

/**
 * 本模块的运行统计（这些模块**没有 diag 出口**，失败原因只能靠导出观察）。
 *
 * 每次 `readCheckpoint` / `writeCheckpoint` 的失败都会：
 *   - 在返回值里带 `reason`（调用方**必须**判 `ok`）；
 *   - 并且 `lastFailure` 记下最近一次的码与位置，便于外层统一上报。
 *
 * @returns {{ reads: number, readFails: number, parseFails: number, writes: number, writeFails: number, lastFailure: { code: string, at: string, cause: string } | undefined }} 统计快照。
 */
export function checkpointStats() {
  return {
    reads: stats.reads,
    readFails: stats.readFails,
    parseFails: stats.parseFails,
    writes: stats.writes,
    writeFails: stats.writeFails,
    longPathEscalated: stats.longPathEscalated,
    lastFailure: stats.lastFailure === undefined ? undefined : { ...stats.lastFailure },
  }
}

/** 模块内可变统计（只经 {@link checkpointStats} 读出）。 */
const stats = {
  reads: 0,
  readFails: 0,
  parseFails: 0,
  writes: 0,
  writeFails: 0,
  /** 走 `\\?\` 长路径形式的 fs 调用次数（F9；恒为 0 = 本机没触发）。 */
  longPathEscalated: 0,
  lastFailure: undefined,
}

/**
 * Windows **长路径兜底**（F9，实现在 `lib/utils.js:fsPath`）。
 *
 * checkpoint 落在 `<会话目录>/.state/*.json` —— 目录与文件都是长路径的受害者：
 * 越过 Win32 `MAX_PATH=260` 后 `statSync`/`readFileSync` 恒 `ENOENT`，上层只看到
 * 「没有 checkpoint」，于是**每次都重建**（永不命中，白付全量 fold 的代价）。
 * 短路径原样返回（零行为变化）。
 *
 * @param {string} p - 文件/目录路径。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样。
 */
function fsPath(p) {
  return sharedFsPath(p, () => { stats.longPathEscalated += 1 })
}

/**
 * 记录一次失败（唯一入口，保证每次失败都同时进统计与 `lastFailure`）。
 *
 * @param {string} code - 原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {unknown} cause - 原始异常。
 * @returns {{ ok: false, reason: string, at: string, cause: unknown }} 失败结果。
 */
function fail(code, at, cause) {
  const detail = cause instanceof Error ? cause.message : String(cause)
  if (code === CHECKPOINT_CODE.READ_FAIL) stats.readFails += 1
  else if (code === CHECKPOINT_CODE.PARSE_FAIL) stats.parseFails += 1
  else stats.writeFails += 1
  stats.lastFailure = { code, at, cause: detail }
  return { ok: false, reason: code, at, cause }
}

/** checkpoint 格式版本。字段增删必须改。 */
const CHECKPOINT_VERSION = 3

/** checkpoint 目录名（相对会话目录）。 */
const STATE_DIR = '.firstpaint'

/** checkpoint 文件名。 */
const STATE_FILE = 'state.json'

/** 深度冻结（与宿主一致：事件与状态一旦生成不可变）。 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/**
 * 把 tool 定义数组做成「对象池」：内容相同的只存一份，其余存下标。
 *
 * 实测 183 条 request/header 只有 6 份唯一 tools 数组，直接存会多出 15,438 KB。
 *
 * @returns {{ intern: (arr: readonly object[]) => number, pool: object[][] }} 池与入库函数。
 */
function createPool() {
  const pool = []
  const seen = new Map()
  return {
    pool,
    intern(arr) {
      const key = JSON.stringify(arr)
      let idx = seen.get(key)
      if (idx === undefined) {
        idx = pool.length
        pool.push(arr)
        seen.set(key, idx)
      }
      return idx
    },
  }
}

/**
 * 从已 fold 完的 Session 捕获状态。
 *
 * @param {object} session - `Session` 实例（fold 必须已推进到尾部）。
 * @param {object} options - 选项。
 * @param {number} options.keepFrom - 尾部窗起点（窗口外节点的 derived 才需要存）。
 * @param {{ dev: string, ino: string, size: number, mtimeNs: string, ctimeNs: string }} options.identity - 文件身份。
 * @param {number} options.frameCount - 帧数。
 * @param {string} options.tailHash - 尾帧内容哈希。
 * @returns {object} 可 JSON 化的 checkpoint。
 */
export function captureCheckpoint(session, { keepFrom, identity, frameCount, tailHash }) {
  const sm = session.surfaceManager
  const th = session.toolHistoryProjection
  const { intern, pool } = createPool()

  const headerMap = []
  for (const [seq, tools] of th.headers.entries()) headerMap.push([seq, intern(tools)])
  const declaredMap = []
  for (const [name, tool] of th.declared.entries()) declaredMap.push([name, intern([tool])])

  // nodes 与 derived 不是 1:1（有些节点不产消息），需要按节点下标索引
  const nodes = sm._state.nodes
  const outDerived = []
  let derivedCursor = 0
  // 先算出每个 node 是否产消息（用与 derived 相同的顺序）
  const produced = []
  for (const seq of nodes) {
    const event = session.log[seq]
    const msg = event === undefined ? undefined : session.deriveEventMessage(event)
    if (msg !== undefined && msg !== null) { produced.push(derivedCursor); derivedCursor += 1 }
    else produced.push(-1)
  }
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i] >= keepFrom) continue
    const di = produced[i]
    if (di < 0) continue
    outDerived.push([i, session.derived[di]])
  }

  return {
    v: CHECKPOINT_VERSION,
    sessionId: session.id,
    seq: session.seq,
    logLength: session.log.length,
    keepFrom,
    identity,
    frameCount,
    tailHash,
    life: {
      firstLiveSeq: session.firstLiveSeq,
      firstLifecycleSeq: session.firstLifecycleSeq,
      inheritedEventCount: session.inheritedEventCount,
    },
    surface: {
      nodes: [...nodes],
      replaceGeneration: sm._state.replaceGeneration,
      contentGeneration: sm._state.contentGeneration,
      lastProcessedSeq: sm._lastProcessedSeq,
    },
    derived: { out: outDerived },
    headerFold: {
      toolsIdx: intern(session.headerFold?.tools ?? []),
      config: session.headerFold?.config,
      seq: session.headerFoldSeq,
    },
    contextFold: { value: session.contextFold, seq: session.contextFoldSeq },
    toolHistory: {
      seq: session.toolHistorySeq,
      pool,
      headerMap,
      declaredMap,
      activeIdx: intern(th.active),
      available: [...th.available],
      baselineSeq: th.baselineSeq ?? null,
      historyToolsIdx: intern(th.history.tools ?? []),
      historyUpdates: th.history.updates,
    },
  }
}

/**
 * 把 checkpoint 应用到「空构造后改了 log」的 Session 上。
 *
 * ## 为什么必须逐字段注入
 *
 * 实测漏一个就崩：不注入 `derivedGeneration` 时，`deriveMessages`
 * （`dsh-session/lib/index.js:1757`）发现 generation 不匹配会重置 `derivedNodes = 0`，
 * 然后从 0 遍历全部节点去读窗口外的 `log[seq]` → `reading 'seq'` 崩溃。
 *
 * @param {object} session - 目标 Session（log 已改成稀疏）。
 * @param {object} state - checkpoint（已反序列化）。
 * @param {object} options - 选项。
 * @param {object} options.proto - `ToolHistoryProjection` 的原型（从任一真实实例取）。
 * @returns {void}
 */
export function applyCheckpoint(session, state, { proto }) {
  const sm = session.surfaceManager
  const P = state.toolHistory.pool

  sm._state.nodes = [...state.surface.nodes]
  sm._state.replaceGeneration = state.surface.replaceGeneration
  sm._state.contentGeneration = state.surface.contentGeneration
  sm._lastProcessedSeq = state.surface.lastProcessedSeq

  session.firstLiveSeq = state.life.firstLiveSeq
  session.firstLifecycleSeq = state.life.firstLifecycleSeq
  session.inheritedEventCount = state.life.inheritedEventCount

  session.headerFold = deepFreeze({ config: state.headerFold.config, tools: P[state.headerFold.toolsIdx] })
  session.headerFoldSeq = state.headerFold.seq
  session.contextFold = deepFreeze(state.contextFold.value)
  session.contextFoldSeq = state.contextFold.seq
  session.toolHistorySeq = state.toolHistory.seq

  const thp = Object.create(proto)
  thp.headers = new Map(state.toolHistory.headerMap.map(([seq, idx]) => [seq, P[idx]]))
  thp.declared = new Map(state.toolHistory.declaredMap.map(([name, idx]) => [name, P[idx][0]]))
  thp.active = P[state.toolHistory.activeIdx]
  thp.available = new Set(state.toolHistory.available)
  thp.baselineSeq = state.toolHistory.baselineSeq ?? undefined
  thp.history = deepFreeze({
    tools: P[state.toolHistory.historyToolsIdx],
    updates: state.toolHistory.historyUpdates,
  })
  session.toolHistoryProjection = thp

  // derived：窗口外注入，窗口内现算
  const outMap = new Map(state.derived.out)
  const messages = []
  const nodes = sm._state.nodes
  for (let i = 0; i < nodes.length; i++) {
    if (outMap.has(i)) { messages.push(outMap.get(i)); continue }
    const event = session.log[nodes[i]]
    if (event === undefined) continue
    const msg = session.deriveEventMessage(event)
    if (msg !== undefined && msg !== null) messages.push(msg)
  }
  session.derived = messages
  session.derivedNodes = nodes.length
  session.derivedGeneration = sm._state.contentGeneration
}

/**
 * 注入后自检：证明注入真的生效且数据正确。
 *
 * ## 为什么必须有
 *
 * 注入依赖 12 个宿主私有字段。**没有任何稳定性承诺**：宿主改字段名，注入会
 * 静默失效（把值写到一个没人读的属性上），表面一切正常、实际全错。
 *
 * 实测能检出（`_selfcheck3.mjs` 9/9）：字段改名、nodes 缺项/重复/非法、
 * generation 不匹配、headerFold 被改坏、lastProcessedSeq 错、derived 被改坏。
 *
 * 成本 **0.18 ms**（初版用 `JSON.stringify` 全数组比对要 14.57 ms，改成字段指纹后降下来）。
 *
 * ## 抓不到的
 *
 * 「字段名没变、宿主语义变了」（比如 `derivedGeneration` 的比较口径调整）。
 * 这需要与完整重算对比，而完整重算就是全量加载，收益归零。这是本方案固有代价。
 *
 * @param {object} session - 注入后的 Session。
 * @param {number} keepFrom - 尾部窗起点。
 * @returns {{ ok: boolean, problems: string[] }} 结果。
 */
export function selfCheck(session, keepFrom) {
  const problems = []
  const sm = session.surfaceManager

  // ---- L1：字段存在性与类型（抓宿主改名字段）----
  if (sm?._state === undefined) return { ok: false, problems: ['L1 无 surfaceManager._state'] }
  if (!Array.isArray(sm._state.nodes)) problems.push('L1 _state.nodes 非数组')
  if (typeof sm._state.replaceGeneration !== 'number') problems.push('L1 replaceGeneration 非数字')
  if (typeof sm._state.contentGeneration !== 'number') problems.push('L1 contentGeneration 非数字')
  if (typeof sm._lastProcessedSeq !== 'number') problems.push('L1 _lastProcessedSeq 非数字')
  for (const key of ['firstLiveSeq', 'firstLifecycleSeq', 'inheritedEventCount', 'derivedNodes',
    'derivedGeneration', 'headerFoldSeq', 'contextFoldSeq', 'toolHistorySeq']) {
    if (typeof session[key] !== 'number') problems.push(`L1 ${key} 非数字`)
  }
  if (!Array.isArray(session.derived)) problems.push('L1 derived 非数组')
  const thp = session.toolHistoryProjection
  if (thp === undefined) problems.push('L1 toolHistoryProjection 缺失')
  else {
    if (!(thp.headers instanceof Map)) problems.push('L1 thp.headers 非 Map')
    if (!(thp.declared instanceof Map)) problems.push('L1 thp.declared 非 Map')
    if (!(thp.available instanceof Set)) problems.push('L1 thp.available 非 Set')
    if (!Array.isArray(thp.active)) problems.push('L1 thp.active 非数组')
  }
  if (problems.length > 0) return { ok: false, problems }

  // ---- L2：结构不变式 ----
  const nodes = sm._state.nodes
  if (session.log.length <= 0) problems.push('L2 log.length <= 0')
  // 注意：_lastProcessedSeq 是惰性的（append 后不立即推进），只能要求不超过末尾
  if (sm._lastProcessedSeq > session.log.length - 1) {
    problems.push(`L2 lastProcessedSeq=${sm._lastProcessedSeq} > log.length-1`)
  }
  if (nodes.length === 0) problems.push('L2 nodes 为空（注入未生效 / 宿主漂移）')
  const seen = new Set()
  for (const seq of nodes) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= session.log.length) {
      problems.push(`L2 nodes 非法 seq=${seq}`)
      break
    }
    if (seen.has(seq)) { problems.push(`L2 nodes 重复 seq=${seq}`); break }
    seen.add(seq)
  }
  if (session.derivedNodes > nodes.length) problems.push('L2 derivedNodes > nodes.length')
  if (session.derived.length > session.derivedNodes) problems.push('L2 derived.length > derivedNodes')
  if (session.derivedGeneration !== sm._state.contentGeneration) {
    problems.push('L2 derivedGeneration 与 contentGeneration 不匹配')
  }
  for (const key of ['headerFoldSeq', 'contextFoldSeq', 'toolHistorySeq']) {
    if (session[key] > session.log.length) problems.push(`L2 ${key} > log.length`)
  }
  if (problems.length > 0) return { ok: false, problems }

  // ---- L3：语义交叉验证（用尾窗真实事件重算，比对注入结果）----
  let inWindow = 0
  const recalcFingerprints = []
  for (const seq of nodes) {
    if (seq < keepFrom) continue
    inWindow += 1
    const event = session.log[seq]
    if (event === undefined) { problems.push(`L3 尾窗节点 seq=${seq} 无事件`); break }
    if (event.seq !== seq) { problems.push(`L3 节点 seq=${seq} 事件 seq=${event.seq}`); break }
    try {
      const msg = session.deriveEventMessage(event)
      if (msg !== undefined && msg !== null) recalcFingerprints.push(messageFingerprint(msg))
    } catch {
      problems.push('L3 deriveEventMessage 抛错')
      break
    }
  }
  if (problems.length === 0 && inWindow === 0) problems.push('L3 尾窗内无任何节点（可疑）')

  if (problems.length === 0 && recalcFingerprints.length > 0) {
    const injectedTail = session.derived.slice(session.derived.length - recalcFingerprints.length)
    if (injectedTail.length !== recalcFingerprints.length) {
      problems.push(`L3 derived 尾部条数不符（重算 ${recalcFingerprints.length} ≠ 注入 ${injectedTail.length}）`)
    } else {
      for (let i = 0; i < recalcFingerprints.length; i++) {
        if (messageFingerprint(injectedTail[i]) !== recalcFingerprints[i]) {
          problems.push(`L3 derived[${i}] 指纹不符`)
          break
        }
      }
    }
  }

  // 最后一条尾窗内 request/header 与注入的 headerFold 交叉验证
  if (problems.length === 0) {
    let lastHeader
    for (let i = session.log.length - 1; i >= keepFrom; i--) {
      if (session.log[i]?.type === 'request/header') { lastHeader = session.log[i]; break }
    }
    if (lastHeader !== undefined && session.headerFold !== undefined) {
      const actual = lastHeader.data?.header?.tools ?? []
      const folded = session.headerFold.tools ?? []
      if (actual.length !== folded.length) problems.push('L3 headerFold.tools 条数不符')
      else {
        for (let i = 0; i < actual.length; i++) {
          if (actual[i]?.name !== folded[i]?.name) { problems.push(`L3 headerFold.tools[${i}] 名称不符`); break }
        }
      }
    }
  }

  return { ok: problems.length === 0, problems }
}

/**
 * 低成本消息指纹（只取身份与内容长度，不做深序列化）。
 *
 * `JSON.stringify` 比对 678 条要 7.5 ms；这个只要 0.3 ms。
 *
 * @param {object} message - derived 消息。
 * @returns {string} 指纹。
 */
function messageFingerprint(message) {
  if (message === null || typeof message !== 'object') return String(message)
  const content = message.content
  let length = 0
  if (Array.isArray(content)) {
    for (const block of content) length += (block?.text?.length ?? 0) + (block?.type?.length ?? 0)
  } else if (typeof content === 'string') {
    length = content.length
  }
  return `${message.role}|${message.id ?? ''}|${length}`
}

/**
 * 构建文件身份令牌（供失效检测使用）。
 *
 * @param {string} path - 会话日志路径。
 * @param {{ start: number, end: number } | undefined} tailFrame - 末帧边界（由帧索引提供）。
 * @param {number} frameCount - 帧数。
 * @param {number | undefined} lastSeq - 末条事件 seq。
 * @returns {{ identity: object, frameCount: number, tailHash: string, lastSeq: number | undefined }} 指纹。
 */
export function fingerprintFile(path, tailFrame, frameCount, lastSeq) {
  // 长路径兜底（F9）：stat/读都要用同一个 `\\?\` 形式，否则两个调用可能一个成一个败。
  const target = fsPath(path)
  const st = statSync(target, { bigint: true })
  const buffer = readFileSync(target)
  const slice = tailFrame === undefined
    ? buffer.subarray(Math.max(0, buffer.length - 4096))
    : buffer.subarray(tailFrame.start, tailFrame.end)
  const tailHash = createHash('sha256').update(slice).digest('hex')
  return {
    identity: {
      dev: String(st.dev),
      ino: String(st.ino),
      size: Number(st.size),
      mtimeNs: String(st.mtimeNs),
      ctimeNs: String(st.ctimeNs),
    },
    frameCount,
    tailHash,
    lastSeq,
  }
}

/**
 * 判定 checkpoint 是否仍然有效。
 *
 * 任一层不一致即失效，调用方应退回全量路径。
 *
 * @param {object} state - 已加载的 checkpoint。
 * @param {object} current - 当前文件指纹。
 * @returns {{ valid: boolean, reasons: string[] }} 判定结果。
 */
export function validateCheckpoint(state, current) {
  const reasons = []
  if (state?.v !== CHECKPOINT_VERSION) return { valid: false, reasons: [`版本不符 v=${state?.v}`] }

  // L1：文件身份
  const a = state.identity ?? {}
  const b = current.identity ?? {}
  if (a.ino !== b.ino) reasons.push('ino 变化')
  if (a.size !== b.size) reasons.push(`size ${a.size}→${b.size}`)
  if (a.mtimeNs !== b.mtimeNs) reasons.push('mtime 变化')
  if (a.ctimeNs !== b.ctimeNs) reasons.push('ctime 变化')

  // L2：帧数
  if (state.frameCount >= 0 && current.frameCount >= 0 && state.frameCount !== current.frameCount) {
    reasons.push(`帧数 ${state.frameCount}→${current.frameCount}`)
  }

  // L3：语义指纹（最强）
  if (state.lastSeq !== undefined && current.lastSeq !== undefined && state.lastSeq !== current.lastSeq) {
    reasons.push(`lastSeq ${state.lastSeq}→${current.lastSeq}`)
  }

  // L4：尾部内容
  if (state.tailHash !== undefined && current.tailHash !== undefined && state.tailHash !== current.tailHash) {
    reasons.push('tailHash 变化')
  }

  return { valid: reasons.length === 0, reasons }
}

/**
 * 从会话目录读 checkpoint。
 *
 * ## 返回形态（显式失败：不再用 `undefined` 抹平两种不同失败）
 *
 * | 情况 | 改前 | 改后 |
 * |---|---|---|
 * | 成功 | `checkpoint` | `{ ok: true, value: checkpoint }` |
 * | 读文件失败 | `undefined` | `{ ok: false, reason: 'FSP-CKPT-READ-FAIL', at, cause }` |
 * | JSON 解析失败 | `undefined` | `{ ok: false, reason: 'FSP-CKPT-PARSE-FAIL', at, cause }` |
 *
 * 改前「文件不存在 / 读失败 / 内容损坏」**全是 `undefined`**，调用方无法区分
 * 「还没有 checkpoint（正常，重建即可）」与「checkpoint 坏了（异常，应上报）」。
 *
 * **原调用方会看到什么**：唯一调用方是同批的 `lazy-session.js`
 * （已同步改成判 `ok`）。本模块对外没有别的调用方。
 *
 * @param {string} logPath - 会话日志路径。
 * @returns {{ ok: true, value: object } | { ok: false, reason: string, at: string, cause: unknown }} 读取结果。
 */
export function readCheckpoint(logPath) {
  const at = 'checkpoint.js:readCheckpoint'
  const path = join(dirname(logPath), STATE_DIR, STATE_FILE)
  stats.reads += 1
  let text
  try {
    text = readFileSync(fsPath(path), 'utf8')
  } catch (error) {
    // 文件不存在 = 还没写过 checkpoint，属**正常**状态（不计失败）。
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { ok: false, reason: CHECKPOINT_CODE.ABSENT, at, cause: error }
    }
    return fail(CHECKPOINT_CODE.READ_FAIL, at, error)
  }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return fail(CHECKPOINT_CODE.PARSE_FAIL, at, error)
  }
}

/**
 * 把 checkpoint 写入会话目录（原子替换）。
 *
 * ## 返回形态（显式失败：不再用 `false` 抹掉原因）
 *
 * | 情况 | 改前 | 改后 |
 * |---|---|---|
 * | 成功 | `true` | `{ ok: true }` |
 * | 失败 | `false` | `{ ok: false, reason: 'FSP-CKPT-WRITE-FAIL', at, cause }` |
 *
 * ⚠️ **旧写法 `if (writeCheckpoint(...))` 在新形态下恒为真**（对象是 truthy）。
 * 这正是「失败被吞掉」的典型路径 —— 唯一调用方 `lazy-session.js` 已同步改成判 `ok`。
 *
 * @param {string} logPath - 会话日志路径。
 * @param {object} state - checkpoint。
 * @returns {{ ok: true } | { ok: false, reason: string, at: string, cause: unknown }} 写入结果。
 */
export function writeCheckpoint(logPath, state) {
  const at = 'checkpoint.js:writeCheckpoint'
  const path = join(dirname(logPath), STATE_DIR, STATE_FILE)
  stats.writes += 1
  try {
    // 长路径兜底（F9）：mkdir/写/改名三处都用同一个 `\\?\` 形式（`tmp` 与 `path` 同前缀）。
    const target = fsPath(path)
    mkdirSync(fsPath(dirname(path)), { recursive: true })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, target)
    return { ok: true }
  } catch (error) {
    return fail(CHECKPOINT_CODE.WRITE_FAIL, at, error)
  }
}

/**
 * 删除 checkpoint（会话损坏或版本不兼容时）。
 *
 * @param {string} logPath - 会话日志路径。
 * @returns {void}
 */
export function dropCheckpoint(logPath) {
  const path = join(dirname(logPath), STATE_DIR, STATE_FILE)
  try { unlinkSync(fsPath(path)) } catch { /* 不存在即可 */ }
}


export { CHECKPOINT_VERSION, messageFingerprint, deepFreeze }
