#!/usr/bin/env node
/**
 * fork/restore 快路径（`fastRestore`）实测探针。
 *
 * ## 被审对象
 *
 * `lib/windowed-log.js` 的 `fastRestore`：`SessionStore.prepare(seed)` 里当 seed
 * 「除尾部合成事件外全部已冻结」时，把宿主的
 *
 *     Session.create(...)   → new Session(..., "snapshot") → 逐条 snapshotJsonValue + deepFreeze
 *
 * 换成
 *
 *     Session.fromRestore(..., "shared-frozen") → 逐条只校验，不拷贝、不冻结
 *
 * ## 本探针断言什么（全部实测，不 mock 宿主）
 *
 * | 阶段 | 断言 |
 * |---|---|
 * | 1 修前/修后 | 10 万条 fork：基线（fastRestore:false）vs 快路径；快路径必须至少快 4 倍 |
 * | 2 子会话可用 | `surface.nodes` / `deriveMessages` / `append` / `snapshotEvents` / `inheritedEventCount` 全部正常 |
 * | 3 正文逐字节 | 子会话 `deriveMessages()` 与基线 `isDeepStrictEqual`；surface 节点同理；事件前缀逐条相等 |
 * | 4 零拷贝 | 快路径子会话的继承前缀必须是父会话**同一批对象**（`===`），基线则是拷贝 |
 * | 5 安全性 | 部分冻结 / 整段未冻结 / 尾部非 JSON / 显式 eventState / 开关关闭 → 一律**不走**快路径 |
 * | 6 真实会话 | `c6fe563f`（100,975 条）端到端 fork，正文与基线逐字节一致 |
 * | 7 可撤 | `stop()` 后 `Session.create` 必须还原成宿主原函数 |
 *
 * 退出码：**0 = 全部通过**；1 = 有断言不符。
 *
 * ## 用法
 *
 *     node --expose-gc tools/probe-fast-restore.mjs
 *     node --expose-gc tools/probe-fast-restore.mjs --json
 *
 * ## 边界
 *
 * - `%USERPROFILE%\.dsh\sessions\`（可用 `DSH_SESSIONS_ROOT` 覆盖）**只读**：只 `readFileSync`，不写、不建、不删。
 * - 合成会话全部在内存里，不落盘（本探针不涉及 persistence）。
 * - import **真宿主模块**（`@deepseek-ai/dsh-session` + `@deepseek-ai/cordis`）
 *   与**真插件实现**（`installWindowedLog`），`SessionStore` 是真的：
 *   `create` / `fork` / `enter` / `append` 全走宿主原生代码。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'

// ==================== 环境 ====================

/** 宿主 @deepseek-ai 包根（与 test.mjs 同一套解析）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
const HOST_ROOT = (process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')).replace(/\\/gu, '/')

/** 真实会话目录（**只读**）。 */
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT
  ?? join(process.env.DSH_HOME ?? join(USER_HOME, '.dsh'), 'sessions')

/** 本探针要跑的真实会话前缀。 */
const REAL_SESSION_PREFIX = 'c6fe563f'

/** 合成用例的事件条数（与 lead 实测口径一致）。 */
const SYNTHETIC_EVENTS = 100_000

/** 快路径至少要比基线快这么多倍。 */
const MIN_SPEEDUP = 4

const JSON_OUT = process.argv.includes('--json')

let failures = 0
let passes = 0
const results = []

/**
 * 一条断言。
 *
 * @param {string} name - 断言描述。
 * @param {unknown} actual - 实测值。
 * @param {unknown} expected - 期望值。
 */
function check(name, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  if (ok) passes += 1
  else failures += 1
  results.push({ name, ok, actual: summarize(actual), expected: summarize(expected) })
  if (!JSON_OUT) {
    console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok ? '' : ` —— 实测 ${format(actual)}，期望 ${format(expected)}`}`)
  }
}

/**
 * 只在失败时报错的断言（打印用）。
 * @param {string} name - 描述。
 * @param {boolean} ok - 是否通过。
 */
function checkTrue(name, ok) {
  check(name, ok === true, true)
}

/** 值太长时的摘要。 */
function summarize(value) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return `[${value.length}]`
  return typeof value
}

/** 打印用格式化。 */
function format(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 200 ? `${value.slice(0, 200)}…` : value)
  return JSON.stringify(value)
}

/** 毫秒美化。 */
const ms = (value) => `${value.toFixed(0)}ms`

// ==================== 宿主装载 ====================

const hostBase = `file:///${HOST_ROOT.replace(/^\/+/, '')}`
let S
let Context
let installWindowedLog
let freezeStoredEvents
let freezeStoredEvent

try {
  S = await import(`${hostBase}/dsh-session/lib/index.js`)
  ;({ Context } = await import(`${hostBase}/cordis/lib/index.js`))
  ;({ installWindowedLog } = await import('../lib/windowed-log.js'))
  ;({ freezeStoredEvents, freezeStoredEvent } = await import('../lib/utils.js'))
} catch (error) {
  console.error(`无法装载宿主/插件模块（HOST_ROOT=${HOST_ROOT}）：${String(error)}`)
  process.exit(1)
}

/** 宿主 `Session.create` 的原函数（第 7 阶段断言 stop() 能还原）。 */
const HOST_SESSION_CREATE = S.Session.create

// ==================== 工具 ====================

/**
 * 造一个真 `SessionStore`（真 cordis Context，create/enter/append 全走宿主原生实现）。
 *
 * @returns {object} SessionStore 实例。
 */
function makeStore() {
  const ctx = new Context()
  return new S.SessionStore(ctx)
}

/**
 * 造一份「真实形态」事件序列。
 *
 * 每轮 8 条：`turn/start` / `step/start` / `user/message` / `request/header`(每 20 轮) /
 * `assistant/message` / `tool/call` / `tool/result` / `step/end` / `turn/end`，
 * 末尾再留一个**未闭合**的 turn + 一个没结果的 tool call ——
 * 这样 fork 时 `openTurnClosers` 会真的合成
 * `tool/result` + `step/end` + `turn/end` 三条 closer（正是要克隆的那段尾部）。
 *
 * @param {number} count - 目标条数。
 * @param {string} tag - id 前缀。
 * @returns {object[]} 事件数组（seq 连续）。
 */
function makeEvents(count, tag) {
  const out = []
  let seq = 0
  const push = (event) => { event.seq = seq++; out.push(event) }
  push({
    type: 'system/message', time: 1, surfaceOp: 'append',
    data: {
      message: {
        id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'you are a bot' }],
      },
    },
  })
  let turn = 0
  while (seq < count) {
    turn += 1
    const base = 10 + turn * 10
    push({ type: 'turn/start', time: base, data: { turn } })
    push({ type: 'step/start', time: base + 1, data: { turn, step: 1 } })
    push({
      type: 'user/message', time: base + 2, surfaceOp: 'append',
      data: {
        id: `${tag}-u${turn}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: `第 ${turn} 轮正文 `.repeat(8) }],
      },
    })
    if (turn % 20 === 1) {
      push({
        type: 'request/header', time: base + 3,
        data: {
          header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'read', description: 'd', parameters: {} }] },
          reason: turn === 1 ? 'initial' : 'change',
        },
      })
    }
    push({
      type: 'assistant/message', time: base + 4, surfaceOp: 'append',
      data: {
        turn, step: 1, stream: [], usage: { input: 10, output: 20 },
        message: {
          id: `${tag}-a${turn}`, role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: `助手第 ${turn} 轮`.repeat(6) }],
        },
      },
    })
    push({ type: 'tool/call', time: base + 5, data: { turn, step: 1, callId: `${tag}-c${turn}`, name: 'read', arguments: '{"path":"a"}' } })
    push({
      type: 'tool/result', time: base + 6, surfaceOp: 'append',
      data: {
        turn, step: 1,
        message: {
          id: `${tag}-t${turn}`, role: 'tool', toolCallId: `${tag}-c${turn}`, isError: false,
          source: { kind: 'tool', callId: `${tag}-c${turn}` },
          content: [{ type: 'text', text: `工具结果 ${turn} `.repeat(6) }],
        },
      },
    })
    push({ type: 'step/end', time: base + 7, data: { turn, step: 1 } })
    push({ type: 'turn/end', time: base + 8, data: { turn, reason: { kind: 'completed' } } })
  }
  // 末尾留一个未闭合的 turn + 未完成的 tool call（真实「对话进行到一半 fork」形态）
  const openTurn = turn + 1
  const tailBase = 10 + openTurn * 10
  push({ type: 'turn/start', time: tailBase, data: { turn: openTurn } })
  push({ type: 'step/start', time: tailBase + 1, data: { turn: openTurn, step: 1 } })
  push({ type: 'user/message', time: tailBase + 2, surfaceOp: 'append',
    data: {
      id: `${tag}-u-open`, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '未闭合的那一轮' }],
    } })
  push({
    type: 'assistant/message', time: tailBase + 3, surfaceOp: 'append',
    data: {
      turn: openTurn, step: 1, stream: [], usage: { input: 1, output: 1 },
      message: {
        id: `${tag}-a-open`, role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'tool-call', id: `${tag}-c-open`, name: 'read', arguments: '{}' }],
      },
    },
  })
  push({ type: 'tool/call', time: tailBase + 4, data: { turn: openTurn, step: 1, callId: `${tag}-c-open`, name: 'read', arguments: '{}' } })
  return out.slice(0, count)
}

/**
 * 造一份「已深冻结」的事件序列（与落盘读路径 `freezeStoredEvents` 同语义）。
 *
 * @param {number} count - 条数。
 * @param {string} tag - id 前缀。
 * @returns {readonly object[]} 冻结事件数组。
 */
const makeFrozenEvents = (count, tag) => freezeStoredEvents(makeEvents(count, tag))

/** 装一个窗口化/快路径句柄，收集 diag。 */
function install(store, options = {}) {
  const lines = []
  const handle = installWindowedLog({
    sessions: store,
    enabled: options.enabled === true,
    windowEvents: options.windowEvents ?? 2000,
    fastRestore: options.fastRestore !== false,
    rangeRead: options.rangeRead,
    diag: (line) => lines.push(line),
  })
  return { handle, lines }
}

/** 从一批 diag 里找快路径痕迹。 */
const fastHits = (lines) => lines.filter((line) => line.startsWith('WINDOW-FAST-RESTORE id='))
const fastSkips = (lines) => lines.filter((line) => line.startsWith('WINDOW-FAST-RESTORE-SKIP'))
const fastSkipsOf = (lines, reason) => fastSkips(lines).filter((line) => line.includes(`reason=${reason}`))

/** 取 surface 节点序列（宿主内部 `_state.nodes`，windowed-log 自己也读它）。 */
const nodesOf = (session) => session.surfaceManager._state.nodes

/**
 * 逐条比较两份事件前缀，返回首个差异下标（-1 = 全等）。
 *
 * @param {readonly object[]} left - 基线。
 * @param {readonly object[]} right - 快路径。
 * @returns {number} 首个差异下标。
 */
function firstEventDiff(left, right) {
  const n = Math.min(left.length, right.length)
  for (let i = 0; i < n; i += 1) {
    if (!isDeepStrictEqual(left[i], right[i])) return i
  }
  return -1
}

/**
 * 把会话事件序列化成 JSONL 再读回来（模拟「落盘 → 重读」），验证快路径产物可落盘。
 *
 * @param {object} session - 源会话。
 * @returns {object} 从 JSONL 重建的会话。
 */
function roundTrip(session) {
  const lines = session.snapshotEvents().map((event) => JSON.stringify(event))
  const events = freezeStoredEvents(lines.map((line) => JSON.parse(line)))
  const header = {
    version: 4,
    id: session.header.id,
    createdAt: session.header.createdAt,
    ...session.header.cwd === undefined ? {} : { cwd: session.header.cwd },
    isSeeded: session.header.isSeeded,
  }
  return S.Session.fromRestore(session.header.id, events, header, session.inheritedEventCount, 'shared-frozen', [])
}

// ==================== 真实会话读取（只读） ====================

const ZSTD_MAGIC = 0xfd2fb528

/**
 * 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法，proto-compact-log 已验证）。
 *
 * @param {Buffer} buffer - 整份会话文件。
 * @returns {Array<[number, number]>} `[start, end)` 帧区间。
 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    const start = offset
    offset += 4
    const descriptor = buffer.readUInt8(offset++)
    const fcsFlag = descriptor >> 6
    const single = (descriptor >> 5) & 1
    const checksum = (descriptor >> 2) & 1
    const dictFlag = descriptor & 3
    if (!single) offset += 1
    offset += [0, 1, 2, 4][dictFlag]
    offset += [single ? 1 : 0, 2, 4, 8][fcsFlag]
    for (;;) {
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = header & 1
      const type = (header >> 1) & 3
      const size = header >> 3
      offset += type === 1 ? 1 : size
      if (last) break
    }
    if (checksum) offset += 4
    frames.push([start, offset])
  }
  return frames
}

/**
 * 找到某会话的日志文件（**只读**遍历）。
 *
 * 注意目录名带 `session-` 前缀：
 * `<root>/<编码后的cwd>/session-<redacted>-a659-.../session.v4.jsonl.zstd`。
 * 所以**不能**对整条路径 `startsWith(prefix)`（永远匹配不到），必须剥掉
 * `session-` 再按目录名严格前缀匹配（也不用 `path.includes(prefix)`：前缀可能
 * 恰好出现在编码后的 cwd 段里，会误命中别的会话）。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {string | undefined} 文件路径。
 */
function findSessionFile(prefix) {
  const stack = [SESSIONS_ROOT]
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) stack.push(`${directory}/${entry.name}`)
        continue
      }
      if (entry.name !== 'session.v4.jsonl.zstd') continue
      // 会话目录名 = 文件路径的倒数第二段
      const segments = `${directory}`.split('/')
      const sessionDir = segments.at(-1) ?? ''
      const idPart = sessionDir.startsWith('session-') ? sessionDir.slice('session-'.length) : sessionDir
      if (idPart.startsWith(prefix)) return `${directory}/${entry.name}`
    }
  }
  return undefined
}

/**
 * 读一份真实会话：头部行 + 事件行（**只读**）。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {{ id: string, meta: object, events: object[], inheritedEventCount: number } | undefined}
 *   解析结果；找不到文件时 undefined。
 */
function loadRealSession(prefix) {
  const path = findSessionFile(prefix)
  if (path === undefined) return undefined
  const buffer = readFileSync(path)
  let text = ''
  for (const [start, end] of scanFrames(buffer)) {
    try {
      text += zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // 撕裂尾帧忽略（读的是已完成会话，正常不会发生）
    }
  }
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  const head = JSON.parse(lines[0])
  const meta = {
    version: 4,
    id: head.id,
    createdAt: head.createdAt,
    ...head.cwd === undefined ? {} : { cwd: head.cwd },
    ...head.parentSession === undefined ? {} : { parentSession: head.parentSession },
    isSeeded: head.isSeeded,
    ...head.origin === undefined ? {} : { origin: head.origin },
    ...head.delegationDepth === undefined ? {} : { delegationDepth: head.delegationDepth },
    ...head.agentPreset === undefined ? {} : { agentPreset: head.agentPreset },
  }
  const events = []
  for (const line of lines.slice(1)) {
    try {
      events.push(JSON.parse(line))
    } catch {
      // 不完整行跳过
    }
  }
  // inheritedEventCount = 最后一条 `session/end-seed {inherited:true}` 的 seq（宿主约定：
  // 该标记正好落在下标 inheritedEventCount 上，见 Session 构造函数 seeded 校验）。
  let inheritedEventCount = 0
  for (const event of events) {
    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      inheritedEventCount = event.seq
    }
  }
  return { id: head.id, meta, events, inheritedEventCount }
}

// ==================== 开始 ====================

console.log(`fork/restore 快路径探针（宿主 ${HOST_ROOT}）`)

// --------------------------------------------------------------------------
// 阶段 1 + 2 + 3 + 4：合成 10 万条
// --------------------------------------------------------------------------
console.log(`\n[1] 合成 ${SYNTHETIC_EVENTS.toLocaleString()} 条：修前 vs 修后`)

const store = makeStore()
const frozenEvents = makeFrozenEvents(SYNTHETIC_EVENTS, 'p')
/** 父会话：不装插件前先建（走宿主 snapshot 通道），保证父会话与两个子会话口径一致。 */
const parent = store.create('session-parent-a', { seed: frozenEvents, meta: { cwd: 'C:\\x' } })
check('父会话事件数 = 种子 + 1（宿主补的 resume 标记）', parent.seq, frozenEvents.length + 1)

let baselineChild
let baselineMs
{
  const { handle, lines } = install(store, { fastRestore: false })
  const startedAt = performance.now()
  baselineChild = store.fork(parent)
  baselineMs = performance.now() - startedAt
  handle.stop()
  check('fastRestore:false 时不出现 FAST-RESTORE 诊断', fastHits(lines).length + fastSkips(lines).length, 0)
  check('fastRestore:false 时子会话是拷贝（不与父共享事件对象）', baselineChild.log[0] === parent.log[0], false)
}

let fastChild
let fastMs
let fastLines
{
  const { handle, lines } = install(store, { fastRestore: true })
  const startedAt = performance.now()
  fastChild = store.fork(parent)
  fastMs = performance.now() - startedAt
  fastLines = lines
  // 句柄留到最后统一 stop（阶段 7 单独验证还原）
  handle.stop()
}

const speedup = fastMs === 0 ? Infinity : baselineMs / fastMs
console.log(`     父会话 ${parent.seq} 条 / 基线子会话 ${baselineChild.seq} 条 / 快路径子会话 ${fastChild.seq} 条`)
console.log(`     基线 ${ms(baselineMs)} → 快路径 ${ms(fastMs)}（${speedup.toFixed(1)}×）`)
console.log(`     命中诊断：${fastHits(fastLines).join(' | ') || '（无）'}`)
checkTrue(`快路径至少快 ${MIN_SPEEDUP} 倍（实测 ${speedup.toFixed(1)}×）`, speedup >= MIN_SPEEDUP)
check('快路径有 WINDOW-FAST-RESTORE 诊断', fastHits(fastLines).length, 1)
check('快路径无 SKIP 诊断', fastSkips(fastLines).length, 0)
checkTrue('诊断里带 frozenTail 条数', /frozenTail=\d+/.test(fastHits(fastLines)[0] ?? ''))

/** 追加事件之前的事件数（后面 `append` 会 +1，比较时要用这个口径）。 */
const fastSeqBeforeAppend = fastChild.seq

console.log('\n[2] 快路径子会话可用性')
check('inheritedEventCount 与基线一致', fastChild.inheritedEventCount, baselineChild.inheritedEventCount)
check('inheritedEventCount = 父会话事件数', fastChild.inheritedEventCount, parent.seq)
check('surface.nodes 与基线一致', nodesOf(fastChild), nodesOf(baselineChild))
check('surface.nodes 非空', nodesOf(fastChild).length > 1, true)
check('deriveMessages 非空', fastChild.deriveMessages().length > 0, true)
check('snapshotEvents 长度 = 事件数', fastChild.snapshotEvents().length, fastSeqBeforeAppend)
check('seq 与 log 长度一致', fastChild.seq, fastChild.log.length)
{
  const appended = fastChild.append('turn/start', { turn: 2 })
  check('append 可用（类型）', appended.type, 'turn/start')
  check('append 可用（seq 递增）', fastChild.seq, appended.seq + 1)
  check('append 后事件可读', fastChild.log[appended.seq], appended)
}

console.log('\n[3] 正文逐字节 / surface 逐条')
check('deriveMessages 与基线 isDeepStrictEqual', isDeepStrictEqual(fastChild.deriveMessages(), baselineChild.deriveMessages()), true)
check(
  'surface.nodes 与基线 isDeepStrictEqual',
  isDeepStrictEqual(nodesOf(fastChild), nodesOf(baselineChild)),
  true,
)
{
  // 快路径尾部会比基线多一条宿主补的 `session/end-seed {}`（restore 通道的 resume 标记）。
  const extra = fastSeqBeforeAppend - baselineChild.seq
  check('快路径恰好比基线多 1 条事件', extra, 1)
  const tail = fastChild.log[fastSeqBeforeAppend - 1]
  check('多出的那条是 session/end-seed 且 data 为空', [tail.type, isDeepStrictEqual(tail.data, {})], ['session/end-seed', true])
  const diff = firstEventDiff(baselineChild.log, fastChild.log)
  check('公共前缀逐条 isDeepStrictEqual', diff, -1)
}

console.log('\n[4] 零拷贝（快路径必须复用父事件对象）')
{
  let shared = true
  for (let i = 0; i < fastChild.inheritedEventCount; i += 1) {
    if (fastChild.log[i] !== parent.log[i]) { shared = false; break }
  }
  checkTrue('快路径继承前缀与父会话是同一批对象', shared)
  checkTrue('父会话事件对象已冻结', Object.isFrozen(fastChild.log[0]))
  checkTrue('快路径新追加事件也可读', typeof fastChild.log[fastChild.seq - 1]?.type === 'string')
}

console.log('\n[3b] 落盘往返（JSONL 序列化 → 解析 → 重建）')
{
  const reloaded = roundTrip(fastChild)
  check('重读后正文与基线一致', isDeepStrictEqual(reloaded.deriveMessages(), baselineChild.deriveMessages()), true)
  // 重读同样走宿主 restore 通道：最后一条不是 session/end-seed 时会补一条 resume 标记。
  const expected = fastChild.seq + (fastChild.log.at(-1)?.type === 'session/end-seed' ? 0 : 1)
  check('重读后事件数符合宿主规则（+0/+1 条 resume 标记）', reloaded.seq, expected)
}

// --------------------------------------------------------------------------
// 阶段 5：安全性 —— 必须「不走」快路径
// --------------------------------------------------------------------------
console.log('\n[5] 安全性：不该走的时候必须不走')

{
  // 5a 部分冻结：中间一条未冻结 → unfrozen-hole
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  const seed = makeEvents(400, 'q')
  freezeStoredEvent(seed[0])
  freezeStoredEvent(seed[seed.length - 1])
  const session = store2.prepare('session-partial', { seed, meta: { cwd: 'C:\\x' } })
  check('部分冻结 → 有 SKIP 诊断', fastSkips(lines).length, 1)
  check('部分冻结 → reason=unfrozen-hole', fastSkipsOf(lines, 'unfrozen-hole').length, 1)
  check('部分冻结 → 无命中', fastHits(lines).length, 0)
  check('部分冻结 → 走宿主拷贝（不与种子共享对象）', session.log[0] === seed[0], false)
  handle.stop()
}

{
  // 5b 整段未冻结（超过尾部上限）→ unfrozen-prefix
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  const seed = makeEvents(400, 'r')
  const session = store2.prepare('session-unfrozen', { seed, meta: { cwd: 'C:\\x' } })
  check('整段未冻结 → 有 SKIP 诊断', fastSkips(lines).length, 1)
  check('整段未冻结 → reason 以 unfrozen-prefix 开头', fastSkips(lines)[0]?.includes('reason=unfrozen-prefix'), true)
  check('整段未冻结 → 走宿主拷贝', session.log[0] === seed[0], false)
  handle.stop()
}

{
  // 5c 冻结前缀 + 小尾部，但尾部不可无损 JSON 往返 → tail-not-json
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  // 预热「Session 类」：否则会先因为拿不到类而回退（见 5h），测不到 tail-not-json
  store2.create('session-prime-c', { meta: { cwd: 'C:\\x' } })
  const base = makeEvents(200, 's')
  const frozenPrefix = base.slice(0, 199).map((event) => freezeStoredEvent(structuredClone(event)))
  frozenPrefix[199] = freezeStoredEvent(structuredClone(base[199]))
  const badTail = { type: 'turn/end', seq: 200, time: 9, data: { turn: 1, reason: { kind: 'completed' }, junk: undefined } }
  let threw
  try {
    store2.prepare('session-nonjson', { seed: [...frozenPrefix, badTail], meta: { cwd: 'C:\\x' } })
  } catch (error) {
    threw = String(error)
  }
  check('尾部非 JSON → 有 SKIP 诊断', fastSkips(lines).length, 1)
  check('尾部非 JSON → reason=tail-not-json', fastSkipsOf(lines, 'tail-not-json').length, 1)
  console.log(`     尾部非 JSON 诊断：${fastSkips(lines).join(' | ') || '（无）'}`)
  checkTrue('尾部非 JSON → 交给宿主并按其规则报错', threw !== undefined && threw.includes('JSON-serializable'))
  handle.stop()
}

{
  // 5d 调用方自己指定 eventState → 不覆盖
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  const seed = frozenEvents.slice(0, 500)
  const session = store2.prepare('session-explicit', {
    seed,
    inheritedEventCount: 0,
    meta: { version: 4, id: 'session-explicit', createdAt: 1, cwd: 'C:\\x', isSeeded: false },
    eventState: 'detached',
  })
  check('显式 eventState → 无快路径诊断', fastHits(lines).length + fastSkips(lines).length, 0)
  check('显式 eventState → 调用方指定的共享行为保留', session.log[0] === seed[0], true)
  handle.stop()
}

{
  // 5e 开关关闭
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: false })
  const session = store2.prepare('session-off', { seed: frozenEvents.slice(0, 500), meta: { cwd: 'C:\\x' } })
  check('fastRestore:false → 无任何快路径诊断', fastHits(lines).length + fastSkips(lines).length, 0)
  check('fastRestore:false → 走宿主拷贝', session.log[0] === frozenEvents[0], false)
  handle.stop()
}

{
  // 5f 全冻结（无合成尾部）→ all 分支，必须命中且零拷贝。
  //     注意：Session 类是从活会话的 constructor 学来的，全新 store 上第一次
  //     prepare 拿不到（此时保守回退宿主通道，见 5h），所以先建一个小会话预热。
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  store2.create('session-prime', { meta: { cwd: 'C:\\x' } })
  const seed = frozenEvents.slice(0, 500)
  const markers = lines.length
  const startedAt = performance.now()
  const session = store2.prepare('session-all-frozen', { seed, meta: { cwd: 'C:\\x' } })
  const cost = performance.now() - startedAt
  const recent = lines.slice(markers)
  check('全冻结 → 有命中诊断', fastHits(recent).length, 1)
  check('全冻结 → frozenTail=0', fastHits(recent)[0]?.includes('frozenTail=0'), true)
  checkTrue('全冻结 → 零拷贝（复用同一批事件对象）', session.log[0] === seed[0] && session.log[499] === seed[499])
  console.log(`     全冻结 500 条建会话 ${ms(cost)}`)
  handle.stop()
}

{
  // 5h 全新 store 的**第一次** prepare 拿不到 Session 类 → 保守回退（不得报错）
  const store2 = makeStore()
  const { handle, lines } = install(store2, { fastRestore: true })
  const seed = frozenEvents.slice(0, 500)
  const session = store2.prepare('session-cold-store', { seed, meta: { cwd: 'C:\\x' } })
  check('全新 store 首次 prepare → 有 SKIP 诊断', fastSkipsOf(lines, 'no-session-class').length, 1)
  check('全新 store 首次 prepare → 回退宿主拷贝，结果正确', session.seq, seed.length + 1)
  // 同一次 install 里的第二次 prepare 必须已经能走快路径（类已从上一个会话学到）
  const markers = lines.length
  const seed2 = frozenEvents.slice(0, 500)
  store2.prepare('session-warm-store', { seed: seed2, meta: { cwd: 'C:\\x' } })
  check('同一 store 第二次 prepare → 命中快路径', fastHits(lines.slice(markers)).length, 1)
  handle.stop()
}

{
  // 5g 窗口化开启时，父会话 log 里是**骨架**（新对象、未冻结）→ 必须拒绝快路径，
  //    否则会把未冻结的骨架当共享数据交给宿主，落盘时就是空正文。
  const store2 = makeStore()
  const smallEvents = makeFrozenEvents(10_000, 'w')
  const { handle, lines } = install(store2, {
    enabled: true,
    windowEvents: 1000,
    fastRestore: true,
    rangeRead: (session, from, to) => smallEvents.slice(from, to).map((event) => structuredClone(event)),
  })
  const windowedParent = store2.create('session-parent-w', { seed: smallEvents.slice(), meta: { cwd: 'C:\\x' } })
  const markers = lines.length
  const child = store2.fork(windowedParent)
  const recent = lines.slice(markers)
  check('窗口化会话 fork → 无快路径命中（骨架未冻结，必须拒绝）', fastHits(recent).length, 0)
  checkTrue('窗口化会话 fork → 有 SKIP 诊断', fastSkips(recent).length >= 1)
  check('窗口化会话 fork → inheritedEventCount 正确', child.inheritedEventCount, windowedParent.seq)
  check('窗口化会话 fork → 子会话 seq = 继承段 + marker + closer', child.seq > windowedParent.seq, true)
  console.log(`     窗口化 fork：父 ${windowedParent.seq} 条 → 子 ${child.seq} 条`)
  console.log(`     窗口化 fork 诊断：${recent.filter((line) => line.includes('FAST-RESTORE')).join(' | ') || '（无）'}`)
  handle.stop()
}

// --------------------------------------------------------------------------
// 阶段 6：真实会话 c6fe563f 端到端
// --------------------------------------------------------------------------
console.log(`\n[6] 真实会话 ${REAL_SESSION_PREFIX}（只读）`)
{
  const loaded = loadRealSession(REAL_SESSION_PREFIX)
  if (loaded === undefined) {
    console.log(`     （跳过：${SESSIONS_ROOT} 下没找到 ${REAL_SESSION_PREFIX}）`)
  } else {
    console.log(`     读到 ${loaded.events.length.toLocaleString()} 条事件，inherited=${loaded.inheritedEventCount}`)
    const realMeta = {
      cwd: loaded.meta.cwd,
      isSeeded: loaded.meta.isSeeded,
      ...loaded.meta.parentSession === undefined ? {} : { parentSession: loaded.meta.parentSession },
      ...loaded.meta.origin === undefined ? {} : { origin: loaded.meta.origin },
      ...loaded.meta.delegationDepth === undefined ? {} : { delegationDepth: loaded.meta.delegationDepth },
      ...loaded.meta.agentPreset === undefined ? {} : { agentPreset: loaded.meta.agentPreset },
    }
    // image/offload 之类的消息投影：能取到就注册（否则 deriveMessages 可能报缺少解释器）
    const projections = []
    try {
      const imageOffload = await import(`${hostBase}/dsh-compaction-image-offload/lib/index.js`)
      imageOffload.apply({
        sessions: { registerMessageProjection: (projection) => projections.push(projection) },
        on: () => {},
      })
    } catch {
      // 没装该插件：只跑无投影的用例
    }
    const realStore = new S.SessionStore(new Context())
    realStore.projections = projections
    const realFrozen = freezeStoredEvents(loaded.events)
    let realParent
    let createMs = 0
    try {
      const startedAt = performance.now()
      realParent = realStore.create(loaded.id, {
        seed: realFrozen,
        meta: realMeta,
        inheritedEventCount: loaded.inheritedEventCount,
      })
      createMs = performance.now() - startedAt
    } catch (error) {
      checkTrue(`真实会话可被宿主建出（${String(error).slice(0, 120)}）`, false)
    }
    if (realParent !== undefined) {
      console.log(`     父会话 ${realParent.seq.toLocaleString()} 条（建会话 ${ms(createMs)}）`)
      let realBaseline
      let realBaselineMs
      {
        const { handle } = install(realStore, { fastRestore: false })
        const startedAt = performance.now()
        realBaseline = realStore.fork(realParent)
        realBaselineMs = performance.now() - startedAt
        handle.stop()
      }
      let realFast
      let realFastMs
      let realLines
      {
        const { handle, lines } = install(realStore, { fastRestore: true })
        const startedAt = performance.now()
        realFast = realStore.fork(realParent)
        realFastMs = performance.now() - startedAt
        realLines = lines
        handle.stop()
      }
      const realSpeedup = realFastMs === 0 ? Infinity : realBaselineMs / realFastMs
      console.log(`     基线 ${ms(realBaselineMs)} → 快路径 ${ms(realFastMs)}（${realSpeedup.toFixed(1)}×）`)
      console.log(`     命中诊断：${fastHits(realLines).join(' | ') || '（无）'}`)
      checkTrue(`真实会话快路径至少快 ${MIN_SPEEDUP} 倍（实测 ${realSpeedup.toFixed(1)}×）`, realSpeedup >= MIN_SPEEDUP)
      check('真实会话：快路径命中 1 次', fastHits(realLines).length, 1)
      check('真实会话：inheritedEventCount 一致', realFast.inheritedEventCount, realBaseline.inheritedEventCount)
      // 多出的条数只可能是宿主 restore 通道补的那条 resume 标记（0 或 1）。
      const realExtra = realFast.seq - realBaseline.seq
      const realExpectedExtra = realFast.log[realBaseline.seq - 1]?.type === 'session/end-seed' ? 0 : 1
      check('真实会话：事件数差 = 0 或 1（resume 标记）', realExtra, realExpectedExtra)
      if (realExtra === 1) {
        const resumeMarker = realFast.log.at(-1)
        check('真实会话：多出的是 session/end-seed {}', [resumeMarker.type, isDeepStrictEqual(resumeMarker.data, {})], ['session/end-seed', true])
      }
      check(
        '真实会话：deriveMessages 与基线 isDeepStrictEqual',
        isDeepStrictEqual(realFast.deriveMessages(), realBaseline.deriveMessages()),
        true,
      )
      check(
        '真实会话：surface.nodes 与基线 isDeepStrictEqual',
        isDeepStrictEqual(nodesOf(realFast), nodesOf(realBaseline)),
        true,
      )
      const realDiff = firstEventDiff(realBaseline.log, realFast.log)
      check('真实会话：公共前缀逐条相等', realDiff, -1)
      check('真实会话：append 可用', realFast.append('turn/start', { turn: 99_999 }).type, 'turn/start')
    }
  }
}

// --------------------------------------------------------------------------
// 阶段 7：stop() 必须完整还原 Session.create
// --------------------------------------------------------------------------
console.log('\n[7] 可撤销')
{
  const store2 = makeStore()
  // 先建一个会话，让「Session 类」被学到（否则补丁要等到第一次 prepare 之后才装）
  const { handle } = install(store2, { fastRestore: true })
  store2.create('session-prime-2', { meta: { cwd: 'C:\\x' } })
  store2.prepare('session-armed', { seed: frozenEvents.slice(0, 100), meta: { cwd: 'C:\\x' } })
  const patched = S.Session.create
  checkTrue('命中过快路径后 Session.create 是补丁', patched !== HOST_SESSION_CREATE && patched[Symbol.for('dsh.sessionFirstpaint.fastRestore.create')] === true)
  handle.stop()
  check('stop() 后 Session.create 还原成宿主原函数', S.Session.create, HOST_SESSION_CREATE)
}

// ==================== 汇总 ====================

if (JSON_OUT) {
  console.log(JSON.stringify({ passes, failures, results, baselineMs, fastMs, speedup }, undefined, 2))
} else {
  console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}（通过 ${passes} 项）`)
}
process.exit(failures === 0 ? 0 : 1)
