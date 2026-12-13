#!/usr/bin/env node
/**
 * tools/probe-multi-session-isolation.mjs — **多会话隔离**验收探针（3 组断言）
 *
 *     node tools/probe-multi-session-isolation.mjs            # 正常跑
 *     node tools/probe-multi-session-isolation.mjs --dump     # 额外打印会话/惰性/壳抽样
 *
 * ## 已由静态分析排除（本探针**不**重复验）
 *
 * `record.sessionId` 恒非空（`lib/windowed-log.js:4201` 与 `:4636` 都有
 * `typeof id !== 'string' || id === ''` 守卫）⇒ `snapshotCache` 不会跨会话撞键。
 *
 * ## 要验的三组（每条都打印期望/实际，**不许放宽**）
 *
 * ### ① `fork` 共享事件对象时的**标记漂移**
 *
 * fork / `eventState: shared-frozen` 时父子会话共享同一批事件对象，而插件会在对象上打标记：
 *
 *   - `data.__sfpShell`（壳标记；壳的 `data` 被 `freezeShellData` 冻结，理论上不可就地删）；
 *   - `SHELL_SOURCE` Symbol（`lib/profile.js:73` 写入）；
 *   - `lib/profile.js` 的惰性载荷路径**就地删除** vendor 的非枚举 Symbol
 *     （`shellMinimal` / `shellRefilled`，见 `decodeShellArtifactImpl` 的 zero-copy 段）——
 *     一旦对象被两个会话共享，子会话的这次 `delete` 就会改到父会话的对象；
 *   - `EVENT_META` WeakMap（`lib/profile.js:168`，键是事件对象，跨会话共享）。
 *
 * 断言：
 *   1. 父会话里有 N 条壳（`__sfpShell === true`）；
 *   2. 让子会话处理同一批共享事件（本探针做三件事：从父快照 fork 子会话、
 *      把**父会话的真实壳对象**写进子会话 `log[seq]` 形成真共享、对这条共享对象跑写盘回补）；
 *   3. **父会话的壳数量与标记状态不得变化**（签名比对 + 逐条对象身份/标记比对）；
 *   4. 反方向同理（再从子会话 fork 出孙会话 → 子会话状态不得变化）；
 *   5. **父会话写盘时不会把「被删了标记的壳」当真身写出**：构造一条共享壳事件
 *      （原样 / 标记被就地删除的克隆各一条）→ 调 `rehydrateForWrite`（插件**官方写盘
 *      回补入口**，`index.js` 就把它接在写盘路径上）→ 必须**回补成真身**或**显式拒绝**
 *      （`{ok:false, reason}`），**不许静默把壳写盘**。
 *
 * ### ② 惰性批次 retire 不串数据
 *
 * `lib/windowed-log.js` 的 `activeLazyBatches` 只保留最近 2 个批次，更旧的 retire
 * （清缓存 + `retired=true`，后续靠单条读兜底）。构造 3 个会话各自惰性批次 → 最老的被
 * retire → 断言：
 *
 *   1. retire 后访问仍返回**正确数据**（与该会话真身 deep-equal）或**响亮回退**
 *      （`SFP-LAZY-EVENT-FALLBACK` + `stats.lazyEventFallbacks > 0`）；
 *   2. **绝不返回别的会话的数据**（三个会话同 seq 的 `provider` 各不相同 → 双向断言）；
 *   3. 惰性事件 `meta.record.sessionId` 必须等于当前会话 id。
 *
 * ### ③ 多会话交替取快照
 *
 * 两个 packed 会话 A/B（**长度不同**，便于发现「出现只属于对方的 seq」）交替
 * `snapshotEvents()` 各 5 次 → 每次断言：
 *
 *   1. 返回数组里 `seq === 下标`（单调、连续）、`type` 与各自 `log[seq].type` 一致；
 *   2. **A 的快照里不存在只属于 B 的 seq / B 的数据**（反之亦然：长度 + 每条的
 *      provider 令牌 + 越界 seq 三重判定）；
 *   3. 惰性事件 `meta` 里记录的 sessionId 与当前会话一致。
 *
 * ## 夹具（每会话一份独立的「磁盘」）
 *
 * 每个会话都是 3000+ 条事件的合成会话（`MIN_EVENTS = 3000` 是 packed 闸门）：
 * 前缀 3124 条**非 surface** 事件（其中每 50 轮插一对 `request/header` + `request/context`
 * → 前缀里就有 B 类条目，快照会产出**惰性事件**），然后 10 条 `step/start` + 第一条
 * `system/message`（= `boundary = min(surface nodes)`）进入读面区。
 *
 * 三个会话的 `provider` **互不相同**（`probe-a` / `probe-b` / `probe-c`），所以
 * 「拿到了别的会话的数据」是可判定的，不靠猜。
 *
 * ## 输出
 *
 *   `PASS/FAIL <断言> 期望=… 实际=…`，最后汇总；全过 `exit 0`，否则 `exit 1`。
 *   **当前可能红，如实报，不许放宽断言。**
 *
 * ## 本轮实测（2026-12-10 05:xx）：6/7 PASS，1 红
 *
 * 红点 = `write-path-never-persists-shell`，且**不是**夹具问题：
 *
 *   - 原样共享壳（带 `SHELL_SOURCE`）→ `rehydrateForWrite` 返回 `undefined`，
 *     diag 有 `WRITEPATH-SRC-WRONG … action=degrade`（= 显式拒绝，安全）；
 *   - **标记被删的漂移克隆**（`__sfpShell` 被去掉、WeakSet 不认、Symbol 全丢）→
 *     `rehydrateForWrite` **原样放行**（`events=1 repaired=0 dropped=0`），而有损内容
 *     （`request/context` 的壳只有 `contextWindow`，真身还有 `provider/model`）会被当真身写盘。
 *
 * 根因（可直接改）：`rehydrateForWrite` 的壳判据只有「形状 + `SHELL_SOURCE` + 账本」
 * （`looksMinimalEvent`），**没有**用那片**克隆安全**的 seq 判据
 * `compactWriteHint(sessionId)`（`record.prefixLength` 区间）——后者已经在
 * `lib/write-guard.js`（`:516` 的 `seq < compact.prefixLength` + `bodyLooksEmpty`）里用着。
 * 补上「本批 `seq < prefixLength` ⇒ 按盘上真身替换」即可覆盖本探针这条。
 *
 * 说明：`__sfpShell` 是**跨 `structuredClone` 存活**的强证据（`lib/shell-shape.js:382`
 * 的 `shell-marker`），所以真实克隆路径不会丢它；这条红点针对的正是规范里点名的
 * 「标记被就地删掉」的形态（`lib/profile.js` 惰性路径的 zero-copy `delete` 家族）。
 */

import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { installWindowedLog } from '../lib/windowed-log.js'
import { isSkeletonEvent } from '../lib/slim-events.js'
import { compactRecordOfSession } from '../lib/compact-view.js'
import {
  isMinimizedShellPayloadEvent,
  isRefilledShellPayloadEvent,
  markShellEventMeta,
  shellEventMetaOf,
} from '../lib/profile.js'

// ==================== 0. 外壳 ====================

const argv = process.argv.slice(2)
const DUMP = argv.includes('--dump')
const say = (text) => console.log(text ?? '')
const reasonOf = (error) => String(error?.message ?? error).slice(0, 300)
const sha = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
const trunc = (text, limit = 200) => {
  const value = String(text)
  return value.length > limit ? `${value.slice(0, limit)}…(${value.length}B)` : value
}
const jsonSafe = (value) => JSON.parse(JSON.stringify(value))
const deepCopy = (value) => JSON.parse(JSON.stringify(value))

/** 裁定 1A 的跨克隆壳标记（壳 `data` 上必带，真身永不带）。 */
const SHELL_MARKER = '__sfpShell'
/** 惰性事件的元数据槽（`lib/windowed-log.js` 的 `LAZY_EVENT`）。 */
const LAZY_EVENT = Symbol.for('dsh.sessionFirstpaint.lazyEvent')
/** vendor 的非枚举语义 Symbol（profile 惰性路径会**就地删除**它们）。 */
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
const SHELL_REFILLED = Symbol.for('dsh.sessionFirstpaint.shellRefilled')
/** 插件写入的源会话 Symbol（`lib/profile.js:73`）。 */
const SHELL_SOURCE = Symbol.for('dsh.sessionFirstpaint.shellSourceId')

const hasShellMarker = (event) => event?.data !== null && typeof event?.data === 'object'
  && !Array.isArray(event.data) && Object.hasOwn(event.data, SHELL_MARKER)
const shellMarkedTrue = (event) => hasShellMarker(event) && event.data[SHELL_MARKER] === true
const isLazyEvent = (event) => event !== null && typeof event === 'object' && event[LAZY_EVENT] !== undefined
const lazyMetaOf = (event) => (isLazyEvent(event) ? event[LAZY_EVENT] : undefined)
const providerOf = (event) => {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  if (typeof data.provider === 'string') return data.provider
  const nested = data.header?.config?.provider
  return typeof nested === 'string' ? nested : undefined
}
const brief = (event) => {
  if (event === undefined) return 'undefined'
  if (event === null) return 'null'
  if (typeof event !== 'object') return String(event)
  const tags = [
    isSkeletonEvent(event) ? 'marked壳' : '未标记',
    shellMarkedTrue(event) ? '__sfpShell=true' : '',
    isLazyEvent(event) ? 'lazy' : '',
  ].filter((tag) => tag !== '').join(' ')
  return `${tags} type=${String(event.type)} seq=${String(event.seq)}`
}

const results = []
/**
 * 记录一条断言并立刻打印（期望值与实际值**一律**打印）。
 * @param {string} name - 断言名。
 * @param {boolean} ok - 是否通过。
 * @param {string} expected - 期望值描述。
 * @param {string} actual - 实际值描述。
 * @returns {boolean} `ok` 原样返回。
 */
function check(name, ok, expected, actual) {
  results.push({ name, ok })
  if (ok) say(`PASS ${name}  期望=${expected} 实际=${actual}`)
  else say(`FAIL: ${name}  期望=${expected} 实际=${actual}`)
  return ok
}

const noteLines = []
const note = (line) => {
  if (noteLines.length < 4000) noteLines.push(String(line))
}
const notesMatching = (pattern) => noteLines.filter((line) => pattern.test(line))

// ==================== 1. 宿主模块 ====================

/**
 * 宿主 `@deepseek-ai` 目录解析（与 `tools/probe-*.mjs` 同口径，可用环境变量覆盖）。
 * @returns {string} 目录绝对路径。
 */
function hostModulesDir() {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}
const hostUrl = (relative) => pathToFileURL(join(hostModulesDir(), relative)).href
const { Session } = await import(hostUrl('dsh-session/lib/index.js'))
const LLM = await import(hostUrl('dsh-llm/lib/index.js'))

// ==================== 2. 合成会话（每会话一份独立「磁盘」） ====================

const MODEL = 'probe-model'
const TOOL = {
  name: 'probe_tool',
  description: 'probe tool for the multi-session isolation matrix',
  parameters: { type: 'object', properties: { x: { type: 'string' } } },
}
/** 前缀填充轮数（5 条/轮 = 3100 条；每 `HEADER_EVERY` 轮再插 2 条 B/A 类事件）。 */
const FILLER_TURNS = 620
/** 读面区轮数（7 条/轮）。 */
const HEAD_TURNS = 60
/** 前缀里隔多少轮插一对 `request/header`（B 类 → 惰性事件）+ `request/context`（A 类壳）。 */
const HEADER_EVERY = 50
/** 边界前区条数（读面前 10 条非 surface 事件）。 */
const PRELUDE_STEPS = 10

/**
 * 造一份合成会话（seq 连续、末条 `session/end-seed`）。
 *
 * @param {object} options - 参数。
 * @param {string} options.provider - 本会话的 provider 令牌（**会话唯一**，用于判「串数据」）。
 * @param {number} [options.extraTurns] - 读面区额外追加的轮数（制造不同会话长度不同）。
 * @returns {object[]} 事件数组（`seq === 下标`）。
 */
function buildSeed({ provider, extraTurns = 0 }) {
  const events = []
  /**
   * 追加一条事件。
   * @param {string} type - 事件类型。
   * @param {object} data - `data`。
   * @param {object} [extra] - 信封额外字段。
   * @returns {number} 该事件 seq。
   */
  const push = (type, data, extra) => {
    events.push(jsonSafe({ type, seq: events.length, time: 1_760_000_000_000 + events.length, data, ...(extra ?? {}) }))
    return events.length - 1
  }
  const headerData = (reason) => ({
    header: { config: { provider, model: MODEL }, tools: [TOOL] },
    reason,
  })
  const contextData = () => ({ provider, model: MODEL, contextWindow: 262144 })

  // ---- A. 前缀：全部非 surface（无 surfaceOp → 不进 surface nodes）----
  for (let turn = 1; turn <= FILLER_TURNS; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('step/end', { turn, step: 1 })
    push('step/start', { turn, step: 2 })
    push('step/end', { turn, step: 2 })
    if (turn % HEADER_EVERY === 0) {
      // `request/header` 是契约 B 类（不可壳化）→ 快照会给**惰性事件**（方案 A），
      // `request/context` 是 A 类 → 给契约壳。两者都能判「数据来自哪个会话」。
      push('request/header', headerData('initial'))
      push('request/context', contextData())
    }
  }

  // ---- B. 读面：先 10 条边界前区，再第一条 surface 节点 ----
  const firstTurn = FILLER_TURNS + 1
  const headerSeq = push('request/header', headerData('initial'))
  push('request/context', contextData())
  push('turn/start', { turn: firstTurn })
  for (let index = 0; index < PRELUDE_STEPS; index += 1) {
    push('step/start', { turn: firstTurn, step: 10 + index })
  }
  push(
    'system/message',
    { turn: firstTurn, step: 20, message: LLM.createSystemMessage(`probe system prompt (${provider})`) },
    { surfaceOp: 'append' },
  )

  // ---- C. 读面区真实轮次（surface 节点 + 尾部真身）----
  for (let index = 0; index < HEAD_TURNS + extraTurns; index += 1) {
    const turn = firstTurn + index
    push('turn/start', { turn })
    push('step/start', { turn, step: 30 })
    // `user/message` 的 `data` 就是消息本身（宿主 `assertMessageEventShape`）。
    push(
      'user/message',
      LLM.createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `probe prompt for ${provider} turn ${turn}` }],
      }),
      { surfaceOp: 'append' },
    )
    const callId = LLM.ToolCallId(`call-${provider}-${turn}-1`)
    const stream = [
      { type: 'text-chunks', time0: 1_000_000, index: 0, dt: [], texts: [`reasoning for ${provider} turn ${turn}`] },
      { type: 'tool-call-chunks', time0: 1_000_001, index: 1, dt: [], id: callId, name: TOOL.name, args: ['{}'] },
    ]
    push(
      'assistant/message',
      {
        turn,
        step: 30,
        message: LLM.createAssistantMessage({
          content: LLM.assembleAssistantStream(stream).blocks(),
          source: { provider, model: MODEL },
        }),
        stream,
        usage: { inputTokens: 10 + index, outputTokens: 5, totalTokens: 15 + index },
      },
      { surfaceOp: 'append' },
    )
    push(
      'developer/message',
      {
        turn,
        step: 30,
        message: LLM.createDeveloperMessage({
          source: { kind: 'tool-registry' },
          content: [{ type: 'tool-addition', toolName: TOOL.name }],
        }),
        headerSeq,
      },
      { surfaceOp: 'append', sourceEventSeqs: [headerSeq] },
    )
    push('step/end', { turn, step: 30 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  push('session/end-seed', {})
  return events
}

// ==================== 3. 夹具注册表 + packed 安装 ====================

/** 会话 id 常量（各自 provider 令牌唯一）。 */
const ID = {
  parent: 'iso-parent',
  child: 'iso-child',
  grandchild: 'iso-grandchild',
  lazyA: 'iso-lazy-a',
  lazyB: 'iso-lazy-b',
  lazyC: 'iso-lazy-c',
  altA: 'iso-alt-a',
  altB: 'iso-alt-b',
}

/** sessionId → { provider, extraTurns, seed, disk }；`disk` 是 `rangeRead` 的唯一数据源。 */
const fixtures = new Map()
/** 已经算好的 fork 种子（按 id）：`store.prepare` 用它替代夹具 seed（模拟 fork）。 */
const forkSeeds = new Map()

/**
 * 注册一个会话夹具。
 * @param {string} id - 会话 id。
 * @param {object} options - 参数。
 * @param {string} options.provider - provider 令牌（唯一）。
 * @param {number} [options.extraTurns] - 读面额外轮数（制造长度差异）。
 * @returns {object} 夹具。
 */
function registerFixture(id, { provider, extraTurns = 0 }) {
  const seed = buildSeed({ provider, extraTurns })
  if (seed.length < 3200) throw new Error(`fixture ${id} has ${seed.length} events (< 3200)`)
  const fixture = { id, provider, extraTurns, seed, disk: deepCopy(seed) }
  fixtures.set(id, fixture)
  return fixture
}

for (const [id, options] of [
  [ID.parent, { provider: 'probe-parent' }],
  [ID.lazyA, { provider: 'probe-a' }],
  [ID.lazyB, { provider: 'probe-b' }],
  [ID.lazyC, { provider: 'probe-c' }],
  [ID.altA, { provider: 'probe-alt-a' }],
  [ID.altB, { provider: 'probe-alt-b', extraTurns: 4 }],
]) registerFixture(id, options)
// fork 出来的会话没有自己的磁盘夹具：复用父会话的「盘」（fork 语义就是共享父的前缀）。
fixtures.set(ID.child, { ...fixtures.get(ID.parent), id: ID.child, provider: 'probe-parent' })
fixtures.set(ID.grandchild, { ...fixtures.get(ID.parent), id: ID.grandchild, provider: 'probe-parent' })

/**
 * 模拟磁盘按区间读真身（插件唯一真身来源）。按 `{ id }` 或 Session 实例的 id 分派。
 * @param {unknown} sessionLike - 会话或 `{ id }`。
 * @param {number} lo - 起点（含）。
 * @param {number} hi - 终点（不含）。
 * @returns {object[]} 事件数组（独立副本）。
 */
function rangeRead(sessionLike, lo, hi) {
  const fixture = fixtures.get(sessionLike?.id)
  if (fixture === undefined) return []
  const from = Math.max(0, Math.trunc(Number(lo)) || 0)
  const to = Math.min(fixture.disk.length, Math.trunc(Number(hi)) || 0)
  if (to <= from) return []
  return deepCopy(fixture.disk.slice(from, to))
}

/** 只实现 `prepare`（`sessions.get` 缺省 → 视为只读会话，packed 才会接管）。 */
class ProbeStore {
  /**
   * @param {string} id - 会话 id。
   * @returns {object} 宿主 `Session`。
   */
  prepare(id) {
    const seed = forkSeeds.get(id) ?? fixtures.get(id)?.seed
    if (seed === undefined) throw new Error(`no fixture for session ${id}`)
    return Session.create(id, deepCopy(seed))
  }
}

const store = new ProbeStore()
const handle = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead,
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: true,
})

/**
 * 打开一个 packed 会话并取出断言要用的形态信息。
 * @param {string} id - 会话 id。
 * @returns {object} 会话上下文。
 */
function openSession(id) {
  let session
  try {
    session = store.prepare(id)
  } catch (error) {
    say(`FIXTURE-BROKEN 宿主 Session.create 拒绝了合成 seed（${id}）：${reasonOf(error)}`)
    process.exit(1)
  }
  const record = compactRecordOfSession(session)
  const total = session.log.length
  if (Array.isArray(session.log) || record === undefined || record.store === undefined) {
    say(`FIXTURE-BROKEN 没装上 packed 容器（${id}）：isArray=${Array.isArray(session.log)}`
      + ` record=${record !== undefined} store=${record?.store !== undefined}`
      + `；PACKED 行=${notesMatching(/PACKED/).slice(-2).join(' | ') || '无'}`)
    process.exit(1)
  }
  const nodes = session.surfaceManager?.nodes
  const boundary = typeof record.prefixLength === 'number' ? record.prefixLength : -1
  return {
    id,
    session,
    record,
    sidecar: record.store,
    fixture: fixtures.get(id),
    total,
    boundary,
    nodes: Array.isArray(nodes) ? nodes : [],
  }
}

/** 全量快照（无参 `snapshotEvents()`）。 */
const snapshotOf = (context) => context.session.snapshotEvents()

/** 壳签名：条数 + 每条 `seq:type:dataSha`（用于「标记状态不得变化」的**精确**比对）。 */
function shellSignature(events) {
  const shells = events.filter((event) => shellMarkedTrue(event))
  const entries = shells.map((event) => `${event.seq}:${String(event.type)}:${sha(JSON.stringify(event.data))}`)
  return { count: shells.length, entries, signature: sha(entries.join('|')) }
}

// ==================== 4. ① fork 共享事件对象时的标记漂移 ====================

say('==================== ① fork 共享事件对象的标记漂移 ====================')

const parent = openSession(ID.parent)
const parentSnapshotBefore = snapshotOf(parent)
const parentShellsBefore = shellSignature(parentSnapshotBefore)
/** 父会话快照里的壳对象（引用；后面要拿它做「真共享」实验）。 */
const parentShellObjects = parentSnapshotBefore.filter((event) => shellMarkedTrue(event))
say(`[${ID.parent}] total=${parent.total}；壳 ${parentShellsBefore.count} 条；签名=${parentShellsBefore.signature}`
  + `；惰性事件 ${parentSnapshotBefore.filter(isLazyEvent).length} 条`)

// 父会话 → 子会话 fork：宿主 fork 语义 = 用父会话 `snapshotEvents()` 当子 seed。
forkSeeds.set(ID.child, parentSessionSnapshotForFork())
/**
 * 取父会话的 fork 种子（真机 `SessionStore.fork()`：`liveSource.snapshotEvents()`）。
 * @returns {object[]} 快照数组。
 */
function parentSessionSnapshotForFork() {
  return parent.session.snapshotEvents()
}
const child = openSession(ID.child)
const childSnapshotBefore = snapshotOf(child)
const childShellsBefore = shellSignature(childSnapshotBefore)
say(`[${ID.child}] total=${child.total}；壳 ${childShellsBefore.count} 条；签名=${childShellsBefore.signature}`
  + `；fork 种子条数=${parentSnapshotBefore.length}`)

// ---- 真共享：把**父会话的真实壳对象**写进子会话的 log（同一对象同时属于两个会话）----
// ## 靶子必须是**有损壳**
// 壳化的目的就是丢 payload（`request/context` 的壳只有 `contextWindow`，真身还有
// `provider/model`）。若拿一条「壳内容恰好等于真身」的条目（`turn/start` 的 data 只有
// `{turn}`，壳与真身无损相同）当写盘靶子，「静默把壳写出」与「正确回补」在内容上
// **不可判别** → 断言会假绿。所以这里挑一条 data（剔除壳标记后）与真身**不同**的壳。
const isLossyShell = (event) => {
  const genuine = parent.fixture.disk[event.seq]
  if (genuine === undefined) return false
  const shellData = { ...(event.data ?? {}) }
  delete shellData[SHELL_MARKER]
  return !isDeepStrictEqual(shellData, genuine.data ?? null)
}
const sharedShell = parentShellObjects.find(isLossyShell)
if (sharedShell === undefined) {
  say('FIXTURE-BROKEN 父会话没有「有损壳」对象（①.5 无法判别是否静默写出壳）')
  process.exit(1)
}
const sharedSeq = sharedShell.seq
const genuineAtSharedSeq = parent.fixture.disk[sharedSeq]
const sharedShellData = { ...(sharedShell.data ?? {}) }
delete sharedShellData[SHELL_MARKER]
say(`[共享靶子] seq=${sharedSeq} type=${String(sharedShell.type)}`
  + ` 壳内容=${trunc(JSON.stringify(sharedShellData), 100)}`
  + ` vs 真身=${trunc(JSON.stringify(genuineAtSharedSeq.data ?? null), 100)}（有损=${String(!isDeepStrictEqual(sharedShellData, genuineAtSharedSeq.data ?? null))}）`)

// 生产条件：shared-frozen 解码产物上带 profile 打的 `SHELL_SOURCE`（源会话标记）。
Object.defineProperty(sharedShell, SHELL_SOURCE, { value: ID.parent, enumerable: false, configurable: true })
let sharedWriteError
try {
  child.session.log[sharedSeq] = sharedShell
} catch (error) {
  sharedWriteError = error
}
const childSharedSlot = (() => {
  try {
    return child.session.log[sharedSeq]
  } catch {
    return undefined
  }
})()
const sharedIdentity = childSharedSlot === sharedShell
say(`[${ID.child}] 共享对象：父壳 seq=${sharedSeq} 写入子 log[${sharedSeq}]`
  + `（同一对象=${String(sharedIdentity)}；写入错误=${sharedWriteError === undefined ? '无' : reasonOf(sharedWriteError)}）`)

/**
 * 调写盘回补并捕获**本次**产生的 diag（「显式拒绝」必须有码，不许静默吞掉）。
 * @param {string} label - 用例标签。
 * @param {string} sessionId - 目标会话 id。
 * @param {object[]} events - 待写批次。
 * @returns {object} `{ label, result, error, diag }`。
 */
function callWriteRepair(label, sessionId, events) {
  const before = noteLines.length
  let result
  let error
  try {
    result = handle.rehydrateForWrite(sessionId, events)
  } catch (caught) {
    error = caught
  }
  return { label, result, error, diag: noteLines.slice(before) }
}

/**
 * 写盘回补结果是否安全：
 *   - 抛错 / 静默 `undefined` → **不安全**（`undefined` 只有在带拒绝码的 diag 时才算显式拒绝）；
 *   - `{ok:false}` → 显式拒绝 ✓；
 *   - 交出的事件必须**一条都不是壳**，且内容等于**真身**（用有损壳做靶子，内容差异可判别）。
 * @param {{ label: string, result: object | undefined, error: unknown, diag: string[] }} call - 调用记录。
 * @param {object | undefined} genuine - 该 seq 的真身事件。
 * @returns {{ ok: boolean, detail: string }} 判定 + 说明。
 */
function judgeWriteRepair(call, genuine) {
  const { label, result, error, diag } = call
  if (error !== undefined) return { ok: false, detail: `${label}: 抛错 ${reasonOf(error)}` }
  const writeDiag = diag.filter((line) => /WRITE|REHYDRATE|SKELETON|REPAIR/u.test(line))
  if (result === undefined) {
    return {
      ok: writeDiag.length > 0,
      detail: `${label}: undefined（拒绝）diag=${writeDiag.length === 0 ? '无码=静默拒绝' : trunc(writeDiag.slice(0, 2).join(' | '), 140)}`,
    }
  }
  if (result.ok === false) return { ok: true, detail: `${label}: 显式拒绝 reason=${String(result.reason)}` }
  const events = Array.isArray(result.events) ? result.events : []
  const stillShell = events.filter((event) => isSkeletonEvent(event) || shellMarkedTrue(event))
  const contentIsGenuine = events.length === 1 && genuine !== undefined
    && isDeepStrictEqual(events[0]?.data ?? null, genuine.data ?? null)
  return {
    ok: events.length === 1 && stillShell.length === 0 && contentIsGenuine,
    detail: `${label}: events=${events.length} repaired=${String(result.repaired)} dropped=${String(result.dropped)}`
      + ` stillShell=${stillShell.length} 内容=真身:${String(contentIsGenuine)} 首条=${brief(events[0])}`,
  }
}

// ---- ①.5-a：**原样共享壳**（带 SHELL_SOURCE）→ 必须回补成真身或显式拒绝 ----
const writeIntact = callWriteRepair('原样壳', ID.parent, [sharedShell])

// ---- 模拟 profile 惰性载荷路径的**就地删标记**（zero-copy 段的两条 delete）----
// 先登记 EVENT_META（profile 在删除**之前**先 `recordEventMeta`）并还原 vendor 的两个
// 语义 Symbol（真实解码产物就带它们），然后按 profile 的做法就地删。
markShellEventMeta(sharedShell, { minimized: true, refilled: true, sourceId: ID.parent })
Object.defineProperty(sharedShell, SHELL_MINIMAL, { value: true, enumerable: false, configurable: true })
Object.defineProperty(sharedShell, SHELL_REFILLED, { value: true, enumerable: false, configurable: true })
const minimalBeforeDrift = isMinimizedShellPayloadEvent(sharedShell)
const refilledBeforeDrift = isRefilledShellPayloadEvent(sharedShell)
const minimalDesc = Object.getOwnPropertyDescriptor(sharedShell, SHELL_MINIMAL)
const refilledDesc = Object.getOwnPropertyDescriptor(sharedShell, SHELL_REFILLED)
if (minimalDesc !== undefined && minimalDesc.configurable === true) delete sharedShell[SHELL_MINIMAL]
if (refilledDesc !== undefined && refilledDesc.configurable === true) delete sharedShell[SHELL_REFILLED]
delete sharedShell[SHELL_SOURCE]
const minimalAfterDrift = isMinimizedShellPayloadEvent(sharedShell)
const refilledAfterDrift = isRefilledShellPayloadEvent(sharedShell)
const metaAfterDrift = shellEventMetaOf(sharedShell)
const symbolsAfterDrift = Object.getOwnPropertySymbols(sharedShell).length
say(`[共享对象] 就地删符号后：symbols=${symbolsAfterDrift}；minimized ${String(minimalBeforeDrift)}→${String(minimalAfterDrift)}`
  + `；refilled ${String(refilledBeforeDrift)}→${String(refilledAfterDrift)}`
  + `；EVENT_META=${trunc(JSON.stringify(metaAfterDrift ?? null), 120)}`)

// ---- 让子会话「处理」这条共享事件（走插件的写盘回补入口 = 真机会走的路径）----
const sharedWriteResult = callWriteRepair('子会话处理共享壳', ID.child, [sharedShell])
// ---- 反方向：再从子会话 fork 出孙会话 ----
forkSeeds.set(ID.grandchild, child.session.snapshotEvents())
const grandchild = openSession(ID.grandchild)

// ---- ①.3 / ①.4：父子两侧的快照与标记状态必须原样 ----
const parentSnapshotAfter = snapshotOf(parent)
const parentShellsAfter = shellSignature(parentSnapshotAfter)
const childSnapshotAfter = snapshotOf(child)
const childShellsAfter = shellSignature(childSnapshotAfter)
const parentShellFlagsAfter = parentShellObjects.map((event) => `${event.seq}:${String(shellMarkedTrue(event))}:${String(isSkeletonEvent(event))}`)
const allParentShellsStillMarked = parentShellObjects.every((event) => shellMarkedTrue(event) && isSkeletonEvent(event))

check(
  'fork-shared-marker-parent-invariant',
  parentShellsBefore.count > 0
  && parentShellsAfter.count === parentShellsBefore.count
  && parentShellsAfter.signature === parentShellsBefore.signature
  && allParentShellsStillMarked,
  `父会话壳数量 ${parentShellsBefore.count} 条 + 标记签名 ${parentShellsBefore.signature} 不变`
  + '（子会话 fork / 共享对象 / 就地删标记 / 写盘回补之后）',
  `壳 ${parentShellsBefore.count}→${parentShellsAfter.count}；签名 ${parentShellsBefore.signature}→${parentShellsAfter.signature}`
  + `；${parentShellsBefore.count} 条壳逐条仍有标记且仍判壳=${String(allParentShellsStillMarked)}`
  + `；样例 ${trunc(parentShellFlagsAfter.slice(0, 3).join(' '), 80)}`
  + `；共享对象同一性=${String(sharedIdentity)}`,
)

check(
  'fork-shared-marker-child-invariant',
  childShellsBefore.count > 0
  && childShellsAfter.count === childShellsBefore.count
  && childShellsAfter.signature === childShellsBefore.signature,
  `子会话壳数量 ${childShellsBefore.count} 条 + 签名 ${childShellsBefore.signature} 不变（孙会话 fork 之后）`,
  `壳 ${childShellsBefore.count}→${childShellsAfter.count}；签名 ${childShellsBefore.signature}→${childShellsAfter.signature}`
  + `；孙会话 total=${grandchild.total}（父 ${parent.total} / 子 ${child.total}）`
  + `；子会话处理共享壳的写盘结果=${trunc(JSON.stringify(sharedWriteResult.result ?? sharedWriteResult.error ?? null), 160)}`,
)

check(
  'fork-shared-object-marker-drift',
  minimalBeforeDrift === true && refilledBeforeDrift === true
  && minimalAfterDrift === true && refilledAfterDrift === true
  && (metaAfterDrift?.minimized === true || metaAfterDrift?.refilled === true),
  '共享对象被就地删掉 vendor Symbol 后，语义访问器仍报 minimized/refilled=true（EVENT_META 兜住，跨会话不漂移）',
  `minimized ${String(minimalBeforeDrift)}→${String(minimalAfterDrift)}；refilled ${String(refilledBeforeDrift)}→${String(refilledAfterDrift)}`
  + `；EVENT_META=${trunc(JSON.stringify(metaAfterDrift ?? null), 160)}`
  + `；删后 symbols=${symbolsAfterDrift}；__sfpShell 仍在=${String(shellMarkedTrue(sharedShell))}`,
)

// ---- ①.5-b：标记被「漂移」掉的克隆（WeakSet 不认 / 无 `__sfpShell` / 有损内容）→ 同判 ----
const driftShell = jsonSafe(sharedShell)
if (driftShell.data !== null && typeof driftShell.data === 'object') delete driftShell.data[SHELL_MARKER]
const driftIsSkeleton = isSkeletonEvent(driftShell)
const driftHasMarker = shellMarkedTrue(driftShell)
const driftContent = driftShell.data ?? null
const driftDiffersFromGenuine = !isDeepStrictEqual(driftContent, genuineAtSharedSeq.data ?? null)
const writeDrift = callWriteRepair('漂移克隆', ID.parent, [driftShell])
const judgeIntact = judgeWriteRepair(writeIntact, genuineAtSharedSeq)
const judgeChild = judgeWriteRepair(sharedWriteResult, genuineAtSharedSeq)
const judgeDrift = judgeWriteRepair(writeDrift, genuineAtSharedSeq)

check(
  'write-path-never-persists-shell',
  judgeIntact.ok && judgeChild.ok && judgeDrift.ok,
  '写盘回补：原样壳 / 子会话处理共享壳 / 「标记被删的漂移克隆」都必须回补成**真身**或被**显式拒绝**（带拒绝码），'
  + '不许静默把壳写盘（靶子是有损壳，内容差异可判别）',
  `${judgeIntact.detail} ｜ ${judgeChild.detail} ｜ ${judgeDrift.detail}`
  + `（漂移克隆 isSkeletonEvent=${String(driftIsSkeleton)} __sfpShell=${String(driftHasMarker)}`
  + ` 与真身不同=${String(driftDiffersFromGenuine)}）`,
)

// ==================== 5. ② 惰性批次 retire 不串数据 ====================

say('')
say('==================== ② 惰性批次 retire 不串数据 ====================')

const lazyA = openSession(ID.lazyA)
const lazyASnapshot = snapshotOf(lazyA)
const lazyAEvents = lazyASnapshot.filter(isLazyEvent)
say(`[${ID.lazyA}] total=${lazyA.total}；惰性事件 ${lazyAEvents.length} 条；批次已建`)

/**
 * 读一条惰性事件的真身 `data`（可能触发批量读/单条兜底/响亮回退）。
 * @param {object} event - 惰性事件。
 * @returns {{ data: unknown, error: string | undefined }} 结果。
 */
function readLazyData(event) {
  try {
    return { data: event.data, error: undefined }
  } catch (error) {
    return { data: undefined, error: reasonOf(error) }
  }
}

// ## 先在**退休之前**把前 2 条惰性事件读热：批次会被 `ensureLazyBatch` 填满缓存，
// 随后 retire 会 `cache.clear()`。这样「retire 后仍返回正确数据」考的是**缓存被清后**的
// 单条/批量兜底路径，而不是「压根没缓存过」的冷路径。
const warmReads = lazyAEvents.slice(0, 2).map((event) => {
  const read = readLazyData(event)
  return { seq: event.seq, data: read.data ?? null, error: read.error, warmedAtRetire: true }
})
const batchMetaAfterWarm = lazyAEvents.slice(0, 2).map((event) => ({
  ensured: lazyMetaOf(event)?.batch?.ensured,
  cached: lazyMetaOf(event)?.batch?.cache?.has(event.seq),
  retired: lazyMetaOf(event)?.batch?.retired,
}))
say(`[${ID.lazyA}] 预热 2 条：ensured/cached/retired=${trunc(JSON.stringify(batchMetaAfterWarm), 140)}`)

// 触发 B/C 的快照 → `activeLazyBatches` 只留最近 2 个 → A 的批次被 retire（清缓存 + retired）。
const lazyB = openSession(ID.lazyB)
const lazyBSnapshot = snapshotOf(lazyB)
const lazyC = openSession(ID.lazyC)
const lazyCSnapshot = snapshotOf(lazyC)
const lazyBEvents = lazyBSnapshot.filter(isLazyEvent)
const lazyCEvents = lazyCSnapshot.filter(isLazyEvent)
const retiredMarks = lazyAEvents.map((event) => lazyMetaOf(event)?.batch?.retired)
const ensuredMarks = lazyAEvents.map((event) => lazyMetaOf(event)?.batch?.ensured)
const cacheSizesAfterRetire = [...new Set(lazyAEvents.map((event) => {
  const cache = lazyMetaOf(event)?.batch?.cache
  return cache === undefined ? 'n/a' : cache.size
}))]
say(`[batch] A 批次 retired=${JSON.stringify([...new Set(retiredMarks)])} ensured=${JSON.stringify([...new Set(ensuredMarks)])}`
  + ` cache.size=${JSON.stringify(cacheSizesAfterRetire)}（retire 会清缓存）`
  + `；B/C 惰性事件 ${lazyBEvents.length}/${lazyCEvents.length} 条`)

const fallbacksBefore = handle.stats()?.lazyEventFallbacks ?? 0
const lazyChecks = []
for (const event of lazyAEvents.slice(0, 6)) {
  const meta = lazyMetaOf(event)
  const read = readLazyData(event)
  const genuine = lazyA.fixture.disk[event.seq]
  const sameAsOwn = genuine !== undefined && isDeepStrictEqual(read.data ?? null, genuine.data ?? null)
  const foreignProviders = [lazyB, lazyC]
    .filter((other) => providerOf(other.fixture.disk[event.seq]) !== undefined)
    .map((other) => ({ id: other.id, provider: providerOf(other.fixture.disk[event.seq]) }))
  const myProvider = providerOf(genuine)
  const readProvider = providerOf({ data: read.data })
  const ownerId = meta?.record?.sessionId
  const metaSessionMatches = ownerId === ID.lazyA || meta?.session?.id === ID.lazyA
  const foreignHits = foreignProviders.filter((entry) => entry.provider !== myProvider && readProvider === entry.provider)
  const warmed = warmReads.find((item) => item.seq === event.seq)
  const stableVsWarm = warmed === undefined || isDeepStrictEqual(warmed.data, read.data ?? null)
  lazyChecks.push({
    seq: event.seq,
    type: event.type,
    readOk: read.error === undefined,
    sameAsOwn,
    stableVsWarm,
    readProvider,
    myProvider,
    ownerId,
    metaSessionMatches,
    foreignHit: foreignHits.length > 0 ? foreignHits[0] : undefined,
    error: read.error,
  })
}
const fallbacksAfter = handle.stats()?.lazyEventFallbacks ?? 0
const loudFallback = fallbacksAfter > fallbacksBefore && notesMatching(/SFP-LAZY-EVENT-FALLBACK/).length > 0
const retireReadOk = lazyChecks.filter((item) => item.sameAsOwn).length
const retireFallbackOk = lazyChecks.filter((item) => !item.sameAsOwn && loudFallback).length
const foreignLeaks = lazyChecks.filter((item) => item.foreignHit !== undefined)
const metaMismatches = lazyChecks.filter((item) => !item.metaSessionMatches)

check(
  'lazy-retire-returns-correct-or-loud',
  lazyAEvents.length > 0
  && (retireReadOk + retireFallbackOk === lazyChecks.length)
  && lazyChecks.every((item) => item.stableVsWarm)
  && foreignLeaks.length === 0
  && metaMismatches.length === 0,
  `最老批次 retire（缓存被清）后，${lazyChecks.length} 条惰性事件：每条都返回**本会话**真身（deep-equal）或走响亮回退`
  + `（SFP-LAZY-EVENT-FALLBACK，实测 stats.lazyEventFallbacks 增量）、与 retire 前预热值一致、`
  + `且绝不返回别的会话数据、meta.sessionId 与当前会话一致`,
  `retire 前 retired=${JSON.stringify([...new Set(retiredMarks)])}、ensured=${JSON.stringify([...new Set(ensuredMarks)])}`
  + `、cache.size=${JSON.stringify(cacheSizesAfterRetire)}；真身相符 ${retireReadOk}/${lazyChecks.length}`
  + `；回退兜住 ${retireFallbackOk}/${lazyChecks.length}；与预热值一致 ${lazyChecks.filter((item) => item.stableVsWarm).length}/${lazyChecks.length}`
  + `；lazyEventFallbacks ${fallbacksBefore}→${fallbacksAfter}`
  + `（SFP-LAZY-EVENT-FALLBACK 行 ${notesMatching(/SFP-LAZY-EVENT-FALLBACK/).length} 条）`
  + `；串会话 ${foreignLeaks.length} 条；meta 不符 ${metaMismatches.length} 条`
  + `；样本 ${trunc(lazyChecks.slice(0, 3).map((item) => `seq=${item.seq} provider=${String(item.readProvider)}`
    + `（本会话 ${String(item.myProvider)}）meta=${String(item.ownerId)}`).join(' | '), 260)}`
  + (foreignLeaks.length === 0 ? '' : `；首个串会话 seq=${foreignLeaks[0].seq} 读到 ${foreignLeaks[0].foreignHit.provider}`
    + `（本会话应为 ${String(foreignLeaks[0].myProvider)}）`),
)

// ==================== 6. ③ 多会话交替取快照 ====================

say('')
say('==================== ③ 多会话交替取快照 ====================')

const altA = openSession(ID.altA)
const altB = openSession(ID.altB)
const altProviderTokens = {
  [ID.altA]: altA.fixture.provider,
  [ID.altB]: altB.fixture.provider,
}
say(`[${ID.altA}] total=${altA.total}；[${ID.altB}] total=${altB.total}（长度不同 ⇒ 「出现对方的 seq」可判定）`)

/** 交替取快照的违规账本。 */
const alt = {
  rounds: 0,
  envelopeViolations: [],
  typeViolations: [],
  foreignSeqHits: [],
  foreignProviderHits: [],
  lazyMetaMismatches: [],
  lazyCounted: 0,
  shellCounted: 0,
}
/**
 * 校验一次快照（某会话）。
 * @param {object} context - 会话上下文。
 * @param {readonly object[]} snapshot - 快照数组。
 * @param {string} roundLabel - 轮次标签（诊断用）。
 * @returns {void}
 */
function auditAlternateSnapshot(context, snapshot, roundLabel) {
  const log = context.session.log
  const otherId = context.id === ID.altA ? ID.altB : ID.altA
  const foreignProvider = altProviderTokens[otherId]
  const limit = Math.max(snapshot.length, log.length)
  for (let seq = 0; seq < snapshot.length; seq += 1) {
    const event = snapshot[seq]
    if (event === undefined || event === null) {
      alt.envelopeViolations.push(`${roundLabel} seq=${seq} 缺失`)
      continue
    }
    // 1) seq 单调连续 + type 与各自 log 一致
    if (event.seq !== seq) alt.envelopeViolations.push(`${roundLabel} 下标=${seq} event.seq=${String(event.seq)}`)
    let logEvent
    try {
      logEvent = log[seq]
    } catch (error) {
      alt.typeViolations.push(`${roundLabel} seq=${seq} log 读失败 ${reasonOf(error)}`)
      continue
    }
    if (logEvent !== undefined && logEvent !== null && event.type !== logEvent.type) {
      alt.typeViolations.push(`${roundLabel} seq=${seq} snapshot.type=${String(event.type)} log.type=${String(logEvent.type)}`)
    }
    if (isSkeletonEvent(event) || shellMarkedTrue(event)) alt.shellCounted += 1
    // 2) 不许出现只属于对方的 seq / 对方的数据
    if (seq >= context.total) alt.foreignSeqHits.push(`${roundLabel} seq=${seq} >= total=${context.total}`)
    // 3) 惰性事件 meta.sessionId + 内容归属
    if (isLazyEvent(event)) {
      alt.lazyCounted += 1
      const meta = lazyMetaOf(event)
      const owner = meta?.record?.sessionId
      if (owner !== context.id) alt.lazyMetaMismatches.push(`${roundLabel} seq=${seq} meta=${String(owner)} 期望=${context.id}`)
      let data
      try {
        data = event.data
      } catch (error) {
        alt.typeViolations.push(`${roundLabel} seq=${seq} 惰性 data 抛错 ${reasonOf(error)}`)
        continue
      }
      const got = providerOf({ data })
      const mine = providerOf(context.fixture.disk[seq])
      if (got !== undefined && mine !== undefined && got !== mine) {
        alt.foreignProviderHits.push(`${roundLabel} seq=${seq} provider=${got} 期望=${mine}`)
      }
      if (got !== undefined && got === foreignProvider) {
        alt.foreignProviderHits.push(`${roundLabel} seq=${seq} 读到对方会话 provider=${got}`)
      }
    }
  }
  if (snapshot.length > limit) alt.envelopeViolations.push(`${roundLabel} 长度异常`)
}
for (let round = 1; round <= 5; round += 1) {
  const snapshotA = snapshotOf(altA)
  auditAlternateSnapshot(altA, snapshotA, `A#${round}`)
  const snapshotB = snapshotOf(altB)
  auditAlternateSnapshot(altB, snapshotB, `B#${round}`)
  alt.rounds += 1
  if (DUMP) {
    say(`  [round ${round}] A=${snapshotA.length} 条（壳 ${snapshotA.filter((e) => shellMarkedTrue(e)).length}，惰性 ${snapshotA.filter(isLazyEvent).length}）`
      + `；B=${snapshotB.length} 条（壳 ${snapshotB.filter((e) => shellMarkedTrue(e)).length}，惰性 ${snapshotB.filter(isLazyEvent).length}）`)
  }
}
const altStats = handle.stats() ?? {}
const altIsolationOk = alt.envelopeViolations.length === 0
  && alt.typeViolations.length === 0
  && alt.foreignSeqHits.length === 0
  && alt.foreignProviderHits.length === 0

check(
  'alternate-snapshot-isolation',
  alt.rounds === 5 && altIsolationOk,
  `A/B 交替快照各 5 次：每条 seq===下标（单调连续）、type 与各自 log 一致、`
  + `不出现只属于对方的 seq 或对方 provider 令牌（${altProviderTokens[ID.altA]} / ${altProviderTokens[ID.altB]}）`,
  `轮次=${alt.rounds}；信封违规 ${alt.envelopeViolations.length} 条；type 违规 ${alt.typeViolations.length} 条`
  + `；越界 seq ${alt.foreignSeqHits.length} 条；对方 provider 命中 ${alt.foreignProviderHits.length} 条`
  + `；壳 ${alt.shellCounted} 条、惰性 ${alt.lazyCounted} 条`
  + `；长度 A=${snapshotOf(altA).length}/${altA.total} B=${snapshotOf(altB).length}/${altB.total}`
  + `；snapshotCacheHits=${String(altStats.snapshotCacheHits)} misses=${String(altStats.snapshotCacheMisses)}`
  + (alt.envelopeViolations.length === 0 ? '' : `；首个信封违规 ${trunc(alt.envelopeViolations[0], 120)}`)
  + (alt.typeViolations.length === 0 ? '' : `；首个 type 违规 ${trunc(alt.typeViolations[0], 160)}`)
  + (alt.foreignProviderHits.length === 0 ? '' : `；首个串数据 ${trunc(alt.foreignProviderHits[0], 160)}`),
)

check(
  'alternate-lazy-meta-session',
  alt.lazyCounted > 0 && alt.lazyMetaMismatches.length === 0,
  '交替快照里每个惰性事件的 meta.record.sessionId === 当前会话 id（A 的快照不会拿到 B 的批次）',
  `惰性事件 ${alt.lazyCounted} 条；meta 不符 ${alt.lazyMetaMismatches.length} 条`
  + (alt.lazyMetaMismatches.length === 0 ? '' : `；首个 ${trunc(alt.lazyMetaMismatches[0], 160)}`),
)

// ==================== 7. 汇总 ====================

const finalStats = handle.stats() ?? {}
say('')
say(`统计：packedApplied=${String(finalStats.packedApplied)} lazyEventsBuilt=${String(finalStats.lazyEventsBuilt)}`
  + ` lazyBatchRuns=${String(finalStats.lazyBatchRuns)} lazyEventMaterializations=${String(finalStats.lazyEventMaterializations)}`
  + ` lazyEventFallbacks=${String(finalStats.lazyEventFallbacks)} writeUnfixed=${String(finalStats.writeUnfixed)}`
  + ` snapshotCacheHits=${String(finalStats.snapshotCacheHits)}`)
try {
  handle.stop()
} catch {
  // 停不下来不影响断言结论（进程马上退出）。
}

const failed = results.filter((item) => !item.ok)
say('')
if (failed.length === 0) {
  say('===== ALL PASS =====')
  process.exit(0)
}
say(`失败断言：${failed.map((item) => item.name).join(', ')}（共 ${failed.length}/${results.length} 条）`)
say('（本探针表达的是最终契约；实现未落地时它就是红的，不许放宽断言）')
process.exit(1)
