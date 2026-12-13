/**
 * host-contract.mjs — 宿主事件契约矩阵探针
 *
 * 判定「插件把 `Session.log[i]` 换成骨架事件（只留 type/seq/time/surfaceOp/data={}）」
 * 在宿主每一条消费路径上会发生什么。所有判定来自实跑。
 *
 * 硬约束（本脚本遵守）：
 *   - 只 import 真宿主模块（`@deepseek-ai/*` 的 lib/index.js），**不 mock**、不重写宿主逻辑。
 *   - 只读宿主：不写宿主安装目录下任何文件。
 *   - 合成会话是**数据**：由宿主自己的消息工厂构造、宿主自己的 `Session.create` 校验。
 *
 * 用法：
 *   node tools/host-contract.mjs              # 自动带 --expose-gc 重跑（内存核算需要）
 *   node tools/host-contract.mjs --no-mem     # 跳过内存核算
 *   node tools/host-contract.mjs --quick      # 只跑 empty/minimal 的 warm 路径（少跑一轮）
 *
 * 退出码：
 *   0 = minimal 骨架在所有 exact 消费点上既不 THROW 也不产生信封级漂移；
 *   1 = 出现 THROW 或信封级漂移，契约矩阵失效。
 */

import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const HOST_ROOT = 'C:/Users/cheny/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai'
const hostUrl = (rel) => pathToFileURL(`${HOST_ROOT}/${rel}`).href

if (global.gc === undefined) {
  // 内存核算需要精确 gc；没有就以 --expose-gc 重新跑一遍自己，并把退出码原样传出。
  try {
    execFileSync(process.execPath, ['--expose-gc', ...process.argv.slice(1)], { stdio: 'inherit' })
    process.exit(0)
  } catch (error) {
    process.exit(typeof error.status === 'number' ? error.status : 1)
  }
}

/**
 * `--mem-worker=<case>`：内存核算子进程模式。
 *
 * 每个形态必须在**全新进程**里测：V8 的 heapUsed 在一次性灌入 10 万个对象后
 * 不会回落到基线（实测第二轮差值降到 0），在同一进程里连测多个形态必然失真。
 * 子进程只做一件事：造 N 条、量差值、把 B/event 打到 stdout。
 */
const MEM_WORKER = (process.argv.find((a) => a.startsWith('--mem-worker=')) ?? '').slice('--mem-worker='.length)

const QUICK = process.argv.includes('--quick')

// ─────────────────────────────────────────────────────────────
// 0. 常驻 heap 核算（--mem-worker 子进程模式）
//
// **必须放在文件最前面、在任何宿主模块 import 和合成会话构造之前。**
// 原因：`heapUsed` 的差值是「本次新增对象的字节数」，但模块级已经建好的
// 3,598 条合成事件、上下文、store 会改变 V8 的堆布局与 old-space 起点，
// 实测把同一形态从 64 B/event 抬到 80 B/event（纯净进程里才是真值）。
// 所以子进程只做一件事：造 N 条 → 量差值 → 打印 → exit。
// ─────────────────────────────────────────────────────────────

const EMPTY_DATA = Object.freeze({})
/** 真实 `time` 是 epoch-ms（~1.79e12），超出 V8 SMI 的 31 位范围（SMI 上限 2^30-1）。 */
const REAL_TIME = 1_790_506_815_595
const MEM_N = 100_000
const MEM_PROVIDER = 'probe-provider'
const MEM_MODEL = 'probe-model'
const MEM_TOOL = Object.freeze({
  name: 'probe_tool',
  description: 'probe tool for the host contract matrix',
  parameters: Object.freeze({ type: 'object', properties: Object.freeze({ x: Object.freeze({ type: 'string' }) }) }),
})
/** 骨架标记：插件标在被 shrinkEvent 压过的槽位上（非枚举 Symbol）。 */
const PLUGIN_SKELETON = Symbol.for('dsh.sessionFirstpaint.windowSkeleton')
const MEM_SHARED = {
  seqs: Object.freeze([1]),
  source: Object.freeze({ kind: 'user' }),
  content: Object.freeze([]),
  sym1: PLUGIN_SKELETON,
  sym2: Symbol.for('dsh.sessionFirstpaint.slimmedEvent'),
}

/**
 * 内存核算形态表：`[key, label, declaredN|null, build]`。
 * `build(n)` 造 n 条并返回数组（返回值必须被调用方持有，否则会被回收）。
 */
const MEM_FORMS = [
  ['env-smi', 'envelope only（time 用 SMI，理想化）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = { type: 'turn/start', seq: i, time: 1 + i, data: EMPTY_DATA }
    return out
  }],
  ['env-real', 'envelope only（time 用真实 epoch-ms → HeapNumber）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = { type: 'turn/start', seq: i, time: REAL_TIME + i, data: EMPTY_DATA }
    return out
  }],
  ['env-op', 'envelope + surfaceOp:"append"（真实 time）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = { type: 'user/message', seq: i, time: REAL_TIME + i, data: EMPTY_DATA, surfaceOp: 'append' }
    return out
  }],
  ['env-op-seqs', 'envelope + surfaceOp + 共享 sourceEventSeqs[]', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = { type: 'tool/result', seq: i, time: REAL_TIME + i, data: EMPTY_DATA, surfaceOp: 'append', sourceEventSeqs: MEM_SHARED.seqs }
    return out
  }],
  ['plugin-1sym', '插件 0.5.6 实际形态（+1 个非枚举 Symbol）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const o = { type: 'turn/start', seq: i, time: REAL_TIME + i, data: EMPTY_DATA }
      Object.defineProperty(o, MEM_SHARED.sym1, { value: true, enumerable: false })
      out[i] = o
    }
    return out
  }],
  ['plugin-2sym', '插件形态 + 第 2 个 Symbol（slimmed）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const o = { type: 'turn/start', seq: i, time: REAL_TIME + i, data: EMPTY_DATA }
      Object.defineProperty(o, MEM_SHARED.sym1, { value: true, enumerable: false })
      Object.defineProperty(o, MEM_SHARED.sym2, { value: true, enumerable: false })
      out[i] = o
    }
    return out
  }],
  ['min-user-uniq', 'minimal user/message（唯一 id + 独立 source）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = {
      type: 'user/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
      data: { id: `u-${i.toString(16).padStart(12, '0')}`, role: 'user', source: { kind: 'user' }, content: [] },
    }
    return out
  }],
  ['min-user-shared', 'minimal user/message（共享冻结 id/source/content）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = {
      type: 'user/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
      data: { id: 'shared-message-id', role: 'user', source: MEM_SHARED.source, content: MEM_SHARED.content },
    }
    return out
  }],
  ['min-asst-uniq', 'minimal assistant/message（独立 message/source + stream:[]）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = {
      type: 'assistant/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
      data: {
        turn: 1 + (i % 500), step: 1,
        message: { id: `m-${i.toString(16).padStart(12, '0')}`, role: 'assistant', source: { kind: 'model', provider: MEM_PROVIDER, model: MEM_MODEL }, content: [] },
        stream: [],
      },
    }
    return out
  }],
  ['min-asst-shared', 'minimal assistant/message（共享 frozen source + stream）', null, (n) => {
    const source = Object.freeze({ kind: 'model', provider: MEM_PROVIDER, model: MEM_MODEL })
    const stream = Object.freeze([])
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = {
      type: 'assistant/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
      data: { turn: 1 + (i % 500), step: 1, message: { id: `m-${i}`, role: 'assistant', source, content: MEM_SHARED.content }, stream },
    }
    return out
  }],
  ['min-tool-uniq', 'minimal tool/result（唯一 callId + toolCallId）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const callId = `call-${i.toString(16).padStart(12, '0')}`
      out[i] = {
        type: 'tool/result', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
        data: { message: { id: `t-${i}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [] } },
      }
    }
    return out
  }],
  ['min-header', 'minimal request/header（config + tools 引用共享定义）', null, (n) => {
    const tools = Object.freeze([MEM_TOOL])
    const config = Object.freeze({ provider: MEM_PROVIDER, model: MEM_MODEL })
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = { type: 'request/header', seq: i, time: REAL_TIME + i, data: { header: { config, tools }, reason: 'change' } }
    return out
  }],
  ['orig-event', '原始事件（真实会话里一条 assistant/message 的等价体），N=1000', 1_000, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = buildOriginalAssistantEvent(i)
    return out
  }],
  // ── 插件 0.5.7 真实骨架（直接调用 lib/slim-events.js#skeletonizeEvent） ──
  ['v057-user', '插件 0.5.7 真实骨架：user/message（skeletonizeEvent）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) {
      out[i] = MEM_V057.skeletonizeEvent({
        type: 'user/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append',
        data: { id: `u-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(200) }] },
      })
    }
    return out
  }],
  ['v057-asst', '插件 0.5.7 真实骨架：assistant/message（skeletonizeEvent）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) {
      out[i] = MEM_V057.skeletonizeEvent(buildOriginalAssistantEvent(i))
    }
    return out
  }],
  ['v057-mixed', '插件 0.5.7 真实骨架：真实会话类型配比混合（每 100 条一循环）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = MEM_V057.skeletonizeEvent(buildMixedRealisticEvent(i))
    return out
  }],
  // 0.5.7 的 skeletonPlainData 会**原样保留字符串标量**，
  // tool/call.arguments 是最大的那个（真实会话里动辄几百~几千字符）。
  ['v057-toolcall-arg200', '插件 0.5.7 骨架：tool/call（arguments 200 字符）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = MEM_V057.skeletonizeEvent({
      type: 'tool/call', seq: i, time: REAL_TIME + i,
      data: { turn: 1, step: 1, callId: `c-${i}`, name: 'probe_tool', arguments: JSON.stringify({ code: 'x'.repeat(200) }) },
    })
    return out
  }],
  ['v057-toolcall-arg1000', '插件 0.5.7 骨架：tool/call（arguments 1000 字符）', null, (n) => {
    const out = new Array(n)
    for (let i = 0; i < n; i += 1) out[i] = MEM_V057.skeletonizeEvent({
      type: 'tool/call', seq: i, time: REAL_TIME + i,
      data: { turn: 1, step: 1, callId: `c-${i}`, name: 'probe_tool', arguments: JSON.stringify({ code: 'x'.repeat(1000) }) },
    })
    return out
  }],
]

/** 造一条「原始（未骨架化）」assistant/message 事件，量级对齐真实会话。 */
function buildOriginalAssistantEvent(i) {
  const text = 'probe reasoning for a realistic assistant message, long enough to matter. '.repeat(4)
  return {
    type: 'assistant/message',
    seq: i,
    time: REAL_TIME + i,
    surfaceOp: 'append',
    data: {
      turn: 1 + Math.floor(i / 10),
      step: 1,
      message: {
        id: `f8aa7c61-5934-4af6-942b-${i.toString(16).padStart(12, '0')}`,
        role: 'assistant',
        source: {
          kind: 'model', provider: MEM_PROVIDER, model: MEM_MODEL,
          replayState: {
            response: { kind: 'pi-ai', version: 2, api: 'anthropic-messages', provider: MEM_PROVIDER, model: MEM_MODEL, responseId: `resp-${i}`, stopReason: 'toolUse' },
            blocks: [{ type: 'reasoning', thinkingSignature: '' }, { type: 'text' }, { type: 'tool-call' }],
          },
        },
        content: [
          { type: 'reasoning', text },
          { type: 'text', text: 'probe answer text' },
          { type: 'tool-call', id: `call-${i}-1`, name: 'probe_tool', arguments: JSON.stringify({ x: String(i) }) },
        ],
      },
      usage: { inputTokens: 14055, outputTokens: 4160, totalTokens: 18215 },
      stream: [
        { type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['a', 'b'] },
        { type: 'tool-call-chunks', time0: 5, index: 1, dt: [], id: `call-${i}-1`, name: 'probe_tool', args: ['{"x":', '"1"}'] },
      ],
    },
  }
}

/**
 * 造一条「原始（未骨架化）」事件，按真实会话 c6fe563f 的**类型配比**取样。
 * 配比取自该会话 100,975 条事件的实测分布（见报告附录）。
 * @param {number} i - 序号。
 * @returns {object} 一条原始事件。
 */
function buildMixedRealisticEvent(i) {
  const slot = i % 100
  if (slot < 12) return MEM_V057.skeletonizeEvent === undefined ? {} : {
    type: 'step/start', seq: i, time: REAL_TIME + i, data: { turn: 1 + Math.floor(i / 12), step: 1 },
  }
  if (slot < 24) return { type: 'step/end', seq: i, time: REAL_TIME + i, data: { turn: 1 + Math.floor(i / 24), step: 1 } }
  if (slot < 36) return buildOriginalAssistantEvent(i)
  if (slot < 47) return {
    type: 'tool/ptc-dispatch', seq: i, time: REAL_TIME + i,
    data: { name: 'probe_tool', arguments: '{"x":"' + 'y'.repeat(120) + '"}', content: [{ type: 'text', text: 'z'.repeat(200) }], isError: false, parentCallId: `pc-${i}`, rootCallId: `rc-${i}`, subCallId: `sc-${i}` },
  }
  if (slot < 58) return {
    type: 'tool/result', seq: i, time: REAL_TIME + i, surfaceOp: 'append', sourceEventSeqs: [i - 1],
    data: { turn: 1, step: 1, message: { id: `t-${i}`, role: 'tool', source: { kind: 'tool', callId: `c-${i}` }, toolCallId: `c-${i}`, content: [{ type: 'text', text: 'w'.repeat(300) }] } },
  }
  if (slot < 69) return { type: 'tool/call', seq: i, time: REAL_TIME + i, data: { turn: 1, step: 1, callId: `c-${i}`, name: 'probe_tool', arguments: '{"x":"1"}' } }
  if (slot < 77) return {
    type: 'agent/inbox/spliced', seq: i, time: REAL_TIME + i,
    data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: `m-${i}`, role: 'user', source: { kind: 'user', rpcId: `r-${i}` }, content: [{ type: 'text', text: 'q'.repeat(150) }] }] },
  }
  if (slot < 84) return { type: 'job/registered', seq: i, time: REAL_TIME + i, data: { jobId: `j-${i}`, kind: 'pwsh', label: 'probe job', owner: 'probe', startedAt: 1, toolCall: `c-${i}` } }
  if (slot < 90) return { type: 'user/message', seq: i, time: REAL_TIME + i, surfaceOp: 'append', data: { id: `u-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'p'.repeat(150) }] } }
  if (slot < 94) return { type: 'turn/start', seq: i, time: REAL_TIME + i, data: { turn: 1 + Math.floor(i / 94) } }
  if (slot < 98) return { type: 'turn/end', seq: i, time: REAL_TIME + i, data: { turn: 1 + Math.floor(i / 98), reason: { kind: 'completed' } } }
  return { type: 'system/message', seq: i, time: REAL_TIME + i, data: { turn: 1, step: 1, message: { id: `s-${i}`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'S'.repeat(400) }] } } }
}

/** 插件 0.5.7 的 skeletonizeEvent（worker 里按需载入）。 */
let MEM_V057 = null
if (MEM_WORKER !== '') {
  MEM_V057 = await import(pathToFileURL('C:/Users/cheny/.dsh/plugins-src/dsh-session-firstpaint/lib/slim-events.js').href)
}

if (MEM_WORKER !== '') {
  const form = MEM_FORMS.find(([key]) => key === MEM_WORKER)
  if (form === undefined) {
    console.error(`unknown mem worker case "${MEM_WORKER}"`)
    process.exit(2)
  }
  const [, , declaredN, build] = form
  const n = declaredN ?? MEM_N
  build(Math.min(n, 4_000)) // 预热：JIT、隐藏类、共享常量
  global.gc()
  const before = process.memoryUsage().heapUsed
  const keep = build(n)
  global.gc()
  const after = process.memoryUsage().heapUsed
  if (keep.length !== n) {
    console.error('builder lost events')
    process.exit(2)
  }
  console.log(JSON.stringify({ key: MEM_WORKER, n, bytes: after - before, perEvent: (after - before) / n }))
  process.exit(0)
}

/**
 * 在全新子进程里测一个形态的 B/event。
 * @param {string} key - MEM_FORMS 的 key。
 * @returns {number} B/event。
 */
function measureInFreshProcess(key) {
  const args = ['--expose-gc', ...process.argv.slice(1).filter((a) => !a.startsWith('--mem-worker=')), `--mem-worker=${key}`]
  const out = execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  return JSON.parse(out.trim().split('\n').at(-1)).perEvent
}

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(2)

// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// 1. 真宿主模块
// ─────────────────────────────────────────────────────────────

const { Context } = await import(hostUrl('cordis/lib/index.js'))
const S = await import(hostUrl('dsh-session/lib/index.js'))
const LLM = await import(hostUrl('dsh-llm/lib/index.js'))
const TITLE = await import(hostUrl('dsh-session-title/lib/index.js'))
const PROJ = await import(hostUrl('dsh-session-projection/lib/index.js'))
const QUERY = await import(hostUrl('dsh-session-query/lib/index.js'))
const COMPACTION = await import(hostUrl('dsh-compaction/lib/index.js'))
const TM = await import(hostUrl('dsh-token-meter/lib/index.js'))
const EXPORT = await import(hostUrl('dsh-session-log-export/lib/index.js'))
const PERSIST = await import(hostUrl('dsh-session-persistence/lib/index.js'))
const CATALOG = await import(hostUrl('dsh-session-format-catalog/lib/types/message-projections.js'))
const GOAL = await import(hostUrl('dsh-goal/lib/index.js'))
const PLAN = await import(hostUrl('dsh-plan-mode/lib/index.js'))
const PRESET = await import(hostUrl('dsh-agent-preset-registry/lib/index.js'))
const LOGDS = await import(hostUrl('dsh-session-log-deepseek/lib/index.js'))

const MESSAGE_PROJECTIONS = CATALOG.currentSessionMessageProjections

// ─────────────────────────────────────────────────────────────
// 2. 合成会话（3000+ 事件）
// ─────────────────────────────────────────────────────────────

const PROVIDER = 'probe-provider'
const MODEL = 'probe-model'
const EMPTY = Object.freeze({})
const TOOL = {
  name: 'probe_tool',
  description: 'probe tool for the host contract matrix',
  parameters: { type: 'object', properties: { x: { type: 'string' } } },
}

/** 宿主 seed 校验要求无损 JSON（dsh-session:1480）：先过一遍 JSON 往返。 */
const jsonSafe = (value) => JSON.parse(JSON.stringify(value))

/** 用宿主自己的装配器让 `message.content` 与 `data.stream` 严格自洽。 */
function settlement(text, calls) {
  const stream = []
  let t = 1_000_000
  if (text.length > 0) {
    stream.push({ type: 'text-chunks', time0: t, index: 0, dt: [], texts: [text] })
    t += 1
  }
  for (const [i, call] of calls.entries()) {
    stream.push({ type: 'tool-call-chunks', time0: t, index: text.length > 0 ? i + 1 : i, dt: [], id: call.id, name: call.name, args: [call.arguments] })
    t += 1
  }
  const asm = LLM.assembleAssistantStream(stream)
  return { stream, content: asm.blocks() }
}

/**
 * 造一个覆盖真实事件词表的合成会话。
 * @param {number} turns - 轮数（每轮约 16 事件；220 轮 ≈ 3600 事件）。
 * @returns {object[]} 事件数组（seq 连续）。
 */
function buildSyntheticSession(turns = 220) {
  const events = []
  const push = (type, data, extra) => {
    events.push(jsonSafe({ type, seq: events.length, time: 1_700_000_000_000 + events.length, data, ...extra }))
    return events.length - 1
  }
  const SYS = LLM.createSystemMessage('You are a probe system prompt. '.repeat(20))
  let systemAdded = false

  for (let turn = 1; turn <= turns; turn += 1) {
    const headerSeq = push('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL }, tools: [TOOL] },
      reason: turn === 1 ? 'initial' : turn % 7 === 0 ? 'series' : 'change',
      ...(turn % 5 === 0 ? { startsSeries: true } : {}),
    })
    push('request/context', {
      provider: PROVIDER,
      model: MODEL,
      contextWindow: 262144,
      ...(turn === 1 ? { systemPromptUpdate: 'append' } : {}),
    })
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    if (!systemAdded) {
      push('system/message', { turn, step: 1, message: SYS }, { surfaceOp: 'append' })
      systemAdded = true
    }
    push(
      'developer/message',
      {
        turn,
        step: 1,
        message: LLM.createDeveloperMessage({
          source: { kind: 'tool-registry' },
          content: [{ type: 'tool-addition', toolName: TOOL.name }],
        }),
        headerSeq,
      },
      { surfaceOp: 'append', sourceEventSeqs: [headerSeq] },
    )
    push(
      'user/message',
      LLM.createUserMessage({
        source: turn % 3 === 0 ? { kind: 'user', rpcId: `rpc-${turn}` } : { kind: 'user' },
        content: [{ type: 'text', text: `probe prompt for turn ${turn}` }],
      }),
      { surfaceOp: 'append' },
    )
    const callId = LLM.ToolCallId(`call-${turn}-1`)
    const settle = settlement(`probe reasoning for turn ${turn}`, [
      { id: callId, name: TOOL.name, arguments: JSON.stringify({ x: String(turn) }) },
    ])
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        message: LLM.createAssistantMessage({ content: settle.content, source: { provider: PROVIDER, model: MODEL } }),
        stream: settle.stream,
        usage: { inputTokens: 100 + turn, outputTokens: 40, totalTokens: 140 + turn },
      },
      { surfaceOp: 'append' },
    )
    push('tool/call', { turn, step: 1, callId, name: TOOL.name, arguments: JSON.stringify({ x: String(turn) }) })
    push(
      'tool/result',
      {
        turn,
        step: 1,
        message: LLM.createToolResultMessage({
          callId,
          content: [{ type: 'text', text: `probe tool output for turn ${turn}` }],
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs: [events.length - 1] },
    )
    if (turn % 4 === 0) {
      const badCallId = LLM.ToolCallId(`call-${turn}-bad`)
      const bad = settlement('', [{ id: badCallId, name: TOOL.name, arguments: '{}' }])
      push('step/end', { turn, step: 1 })
      push('step/start', { turn, step: 2 })
      push(
        'assistant/message',
        { turn, step: 2, message: LLM.createAssistantMessage({ content: bad.content, source: { provider: PROVIDER, model: MODEL } }), stream: bad.stream },
        { surfaceOp: 'append' },
      )
      push('tool/call', { turn, step: 2, callId: badCallId, name: TOOL.name, arguments: '{}' })
      push(
        'tool/result',
        {
          turn,
          step: 2,
          message: LLM.createToolResultMessage({
            callId: badCallId,
            isError: true,
            content: [{ type: 'text', text: 'probe tool failed' }],
          }),
          error: { name: 'ProbeError', code: 'PROBE_FAILED' },
        },
        { surfaceOp: 'append', sourceEventSeqs: [events.length - 1] },
      )
      push('assistant/attempt', { turn, step: 2, stream: [] })
      push('llm/retry', {
        turn, step: 2, provider: PROVIDER, policyKey: 'default', retry: 1,
        retryId: `retry-${turn}`, delayMs: 500, maxRetries: 3, mode: 'auto',
        failure: { code: 'PROBE_FAILED' },
      })
      push('llm/retry-started', { turn, step: 2, retry: 1, retryId: `retry-${turn}` })
      push('step/end', { turn, step: 2 })
    } else {
      push('step/end', { turn, step: 1 })
    }
    push('turn/end', {
      turn,
      reason: turn % 11 === 0
        ? { kind: 'max-tokens' }
        : turn % 17 === 0
          ? { kind: 'error', error: { message: 'probe turn error', code: 'PROBE_TURN_ERROR' } }
          : { kind: 'completed' },
    })

    if (turn % 6 === 0) {
      push('model/selection', { provider: PROVIDER, model: MODEL, reasoningEffort: 'high' })
      push('permission/preset', { preset: 'workspace-write' })
      push('sandbox/mode', { mode: 'workspace-write' })
      push('approval/policy', { policy: 'ask' })
      push('plan/mode', { active: turn % 12 === 0 })
      push('agent-preset/selected', { agentPreset: 'ptc' })
      push('working-directory/change', { cwd: 'C:/probe' })
      push('todo/write', { todos: [{ status: 'pending', content: `probe todo ${turn}` }] })
      push('workspace/changes', { turn })
      push('job/registered', { jobId: `job-${turn}`, kind: 'pwsh', label: 'probe job', owner: 'probe', startedAt: 1, toolCall: `call-${turn}-1` })
      push('job/settled', { jobId: `job-${turn}`, kind: 'pwsh', label: 'probe job', owner: 'probe', startedAt: 1, finishedAt: 2, status: 'completed', toolCall: `call-${turn}-1` })
      push('goal/change', { goal: { id: `goal-${turn}`, objective: `probe goal ${turn}` }, kind: 'create', operation: 'set', version: 6, createdAt: 1, updatedAt: 2, roundsStarted: 0 })
      push('subagent/catalog', { childId: `child-${turn}`, childCreatedAt: 1, label: 'probe child', mode: 'in-process', version: 1 })
      push('command/run', { commandId: `cmd-${turn}`, name: 'probe', args: 'x', source: 'user' })
      push('command/done', { commandId: `cmd-${turn}`, kind: 'success', text: 'ok' })
      push('deliverables/presented', { turn, callId: `call-${turn}-1`, files: [] })
    }
    if (turn % 9 === 0) {
      push('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [LLM.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `queued ${turn}` }] })],
      })
      push('session/title', { title: `probe title ${turn}`, messageSeqs: [], source: { kind: 'fallback' } })
      push('session/title-llm-request', {
        titleProvider: 'probe',
        messageSeqs: [],
        route: { provider: PROVIDER, model: MODEL },
        system: 'probe title system',
        messages: [LLM.createUserMessage({ source: { kind: 'probe' }, content: [{ type: 'text', text: 'title' }] })],
        maxTokens: 64,
      })
      push('session-log-deepseek/delivery-accepted', { sessionId: 'PROBE_SESSION_ID', throughSeq: 0, sessionFormatVersion: 4 })
    }
    if (turn % 13 === 0) {
      const shadow = events.length - 8
      push('compaction/start', { compactionId: `compact-${turn}`, turn })
      push('compaction/prune', { shadowedRange: { start: shadow, end: shadow }, shadowedSeqs: [shadow], shadowedTokenCount: 12 })
      push('compaction/summary', {
        compactionId: `compact-${turn}`, turn, provider: PROVIDER, model: MODEL, maxTokens: 512,
        rawOutput: 'probe summary', summary: 'probe compaction summary text',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, llmStreamCall: 'probe',
        shadowedRange: { start: shadow, end: shadow }, shadowedSeqs: [shadow], shadowedTokenCount: 12,
      })
      push('compaction/end', { compactionId: `compact-${turn}`, turn })
    }
  }
  push('session/end-seed', {})
  return events
}

const BASE_EVENTS = buildSyntheticSession()
const headerFor = (id) => ({ version: 4, id, createdAt: 1, isSeeded: false })
const cloneEvents = () => BASE_EVENTS.map((e) => structuredClone(e))

if (BASE_EVENTS.length < 3000) throw new Error(`synthetic session has only ${BASE_EVENTS.length} events; need 3000+`)
const PRESENT_TYPES = [...new Set(BASE_EVENTS.map((e) => e.type))].sort()

// ─────────────────────────────────────────────────────────────
// 14. SECTION E：常驻 heap 核算
//
// 关键方法说明：`heapUsed` 的差值**只能在全新进程里测一次**。
// 实测：在同一个进程里连测会立刻失真——第一轮差值 6,392,800 B，
// 第二轮就掉到 3,160 B、第三轮 32 B（V8 没有把这一大坨对象还回 OS，
// 基线被抬高，之后的差值全是垃圾）。所以每个形态各开一个子进程。
// ─────────────────────────────────────────────────────────────

function memorySection() {
  console.log('')
  console.log(`## SECTION E — 常驻 heap（--expose-gc，每形态独立子进程，N=${MEM_N}，B/event）`)
  console.log('  方法：新进程里 --expose-gc → 预热 → global.gc() → 读 heapUsed →')
  console.log('        造 N 条并持有 → global.gc() → 再读 heapUsed → 差值 / N。')
  console.log('  为什么必须每形态一个进程：实测同一进程连测会立刻失真——')
  console.log('        第一轮差值 6,392,800 B、第二轮 3,160 B、第三轮 32 B。')
  console.log('  为什么子进程要在 import 宿主模块之前：实测 3598 条合成事件常驻后，')
  console.log('        同一形态从 64 B/event 抬到 80 B/event，纯进程里才是真值。')
  console.log('')
  const stableLabel = { 'env-smi': 'envelope only（time 用 SMI，理想化）', 'env-real': 'envelope only（time 用真实 epoch-ms）' }
  console.log('  | 形态 | 条数 | B/event | 10万条 MB | 100万条 MB |')
  console.log('  |---|---|---|---|---|')
  const measured = new Map()
  for (const [key, label, declaredN] of MEM_FORMS) {
    const n = declaredN ?? MEM_N
    const per = measureInFreshProcess(key)
    measured.set(key, per)
    console.log(`  | ${label} | ${n} | ${Math.round(per)} | ${mb(per * 100_000)} | ${mb(per * 1_000_000)} |`)
  }

  const g = (k) => Math.round(measured.get(k))
  console.log('')
  console.log('  关键差值（B/event）：')
  console.log(`    envelope only（time=SMI，理想化）        ${g('env-smi')}`)
  console.log(`    envelope only（time=真实 epoch-ms）      ${g('env-real')}   ← HeapNumber 装箱 +${g('env-real') - g('env-smi')}`)
  console.log(`    + surfaceOp:"append"                     +${g('env-op') - g('env-real')}`)
  console.log(`    + sourceEventSeqs（共享冻结数组）        +${g('env-op-seqs') - g('env-op')}`)
  console.log(`    + 第 1 个非枚举 Symbol                   +${g('plugin-1sym') - g('env-real')}`)
  console.log(`    + 第 2 个非枚举 Symbol                   +${g('plugin-2sym') - g('plugin-1sym')}`)
  console.log(`    minimal user/message（唯一 id）          ${g('min-user-uniq')}   ← 相对 envelope ${g('min-user-uniq') - g('env-op')}`)
  console.log(`    minimal user/message（全共享冻结）       ${g('min-user-shared')}   ← 相对唯一 id 版省 ${g('min-user-uniq') - g('min-user-shared')}`)
  console.log(`    minimal assistant/message（独立）        ${g('min-asst-uniq')}`)
  console.log(`    minimal assistant/message（共享）        ${g('min-asst-shared')}   ← 省 ${g('min-asst-uniq') - g('min-asst-shared')}`)
  console.log(`    minimal tool/result                      ${g('min-tool-uniq')}`)
  console.log(`    minimal request/header                   ${g('min-header')}`)
  console.log('')
  console.log(`  对照：lead 实测原始事件 JSON = 2431 B/条`)
  console.log(`        本探针实测原始事件 heap：${g('orig-event')} B/条（一条真实量级的 assistant/message 不带 store 引用）`)
  void stableLabel

  global.gc()
  const beforeSlots = process.memoryUsage().heapUsed
  const slots = new Array(1_000_000)
  global.gc()
  const slotBytes = process.memoryUsage().heapUsed - beforeSlots
  console.log(`  参考：空 Array 100 万槽位 = ${mb(slotBytes)} MB（${(slotBytes / 1_000_000).toFixed(2)} B/槽，纯指针）`)
  void slots
}


// ─────────────────────────────────────────────────────────────
// 3. 骨架规则
// ─────────────────────────────────────────────────────────────

/** 宿主 `assertSessionEventEnvelope`（dsh-session:1160-1169）允许的 7 个信封键。 */
function envelopeOf(event) {
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  return out
}

/**
 * 「骨架要能过该校验，必须保留什么」——从宿主校验/读取代码反推的最小字段集。
 * 每个构造器只留宿主真的会碰的字段，删掉其余一切。行号指向真实宿主 lib/index.js。
 */
const MINIMAL_DATA = {
  // dsh-session:1191-1201 config.provider/model、reason；264-271 header 必须是对象；
  // 344-347 tool-addition 要在 headerSeq 里找到**完整** tool 定义 → tools 必须留。
  'request/header': (e) => ({
    header: { config: { provider: e.data.header.config.provider, model: e.data.header.config.model }, tools: e.data.header.tools },
    reason: e.data.reason,
    ...(e.data.startsSeries === true ? { startsSeries: true } : {}),
  }),
  // dsh-session:248-261 + 1238-1263（id/role/source/content）；
  // dsh-session:728-747 ToolHistoryProjection 按 content 里的 tool-addition/tool-removal 更新历史工具集，
  // 所以这类 block 必须保留 toolName（tool 定义本身在 request/header.tools 里）。
  'developer/message': (e) => ({
    message: {
      id: e.data.message.id,
      role: 'developer',
      source: { kind: e.data.message.source.kind },
      content: e.data.message.content
        .filter((block) => block.type === 'tool-addition' || block.type === 'tool-removal')
        .map((block) => ({ type: block.type, toolName: block.toolName })),
    },
    // dsh-session:260：tool-addition 存在时 headerSeq 必须**恰好**存在（反之必须缺席）
    ...(e.data.headerSeq === undefined ? {} : { headerSeq: e.data.headerSeq }),
  }),
  'system/message': (e) => ({ message: { id: e.data.message.id, role: 'system', source: { kind: 'system-prompt' }, content: [] } }),
  // user/message 的 data **就是** message（dsh-session:222, 1243）
  'user/message': (e) => ({ id: e.data.id, role: 'user', source: { kind: e.data.source.kind }, content: [] }),
  'tool/result': (e) => {
    const callId = e.data.message.source.callId
    return {
      message: {
        id: e.data.message.id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [],
        ...(e.data.message.isError === true ? { isError: true } : {}),
      },
      ...(e.data.error === undefined ? {} : { error: e.data.error }),
    }
  },
  // dsh-session:1213-1217（turn/step/stream）+ 1256-1258（model source）
  // tool-call block 必须保留（只留 id 也够）：dsh-compaction:23-27 的 eventDelta 按
  // content 里的 tool-call 计数，dsh-session:872 的 ToolCallRecovery 按 block.id 配对 tool/result。
  'assistant/message': (e) => ({
    turn: e.data.turn,
    step: e.data.step,
    message: {
      id: e.data.message.id,
      role: 'assistant',
      source: { kind: 'model', provider: e.data.message.source.provider, model: e.data.message.source.model },
      content: e.data.message.content
        .filter((block) => block.type === 'tool-call')
        .map((block) => ({ type: 'tool-call', id: block.id, name: block.name, arguments: '' })),
    },
    stream: [],
  }),
  // dsh-session:872：ToolCallRecovery 按 tool-call block 的 id 建立待配对集合；
  // dsh-compaction:23-27：eventDelta 按 tool-call 数量 +1、tool/result -1。
  // 所以 assistant/message 的 content 里**必须**保留 tool-call block 骨架（id 即可）。
  'assistant/attempt': (e) => ({ turn: e.data.turn, step: e.data.step, stream: [] }),
  // dsh-session-title:122-130 / 191-197：title / messageSeqs / source 三个字段都会被读
  'session/title': (e) => ({ title: e.data.title, messageSeqs: [...e.data.messageSeqs], source: { kind: e.data.source.kind } }),
  // dsh-token-meter:213-224 / 283-294
  'compaction/summary': (e) => ({ shadowedRange: { start: e.data.shadowedRange.start, end: e.data.shadowedRange.end }, shadowedSeqs: [...e.data.shadowedSeqs], shadowedTokenCount: e.data.shadowedTokenCount }),
  'compaction/prune': (e) => ({ shadowedRange: { start: e.data.shadowedRange.start, end: e.data.shadowedRange.end }, shadowedSeqs: [...e.data.shadowedSeqs], shadowedTokenCount: e.data.shadowedTokenCount }),
  // dsh-session:802-812（openTurnClosers）+ dsh-session-query:601-609（reason.error.message）
  'turn/start': (e) => ({ turn: e.data.turn }),
  'turn/end': (e) => ({
    turn: e.data.turn,
    reason: {
      kind: e.data.reason.kind,
      ...(e.data.reason.error === undefined ? {} : { error: { message: e.data.reason.error.message, code: e.data.reason.error.code } }),
    },
  }),
  'step/start': (e) => ({ turn: e.data.turn, step: e.data.step }),
  'step/end': (e) => ({ turn: e.data.turn, step: e.data.step }),
  // dsh-session:877-881（ToolCallRecovery）+ dsh-session-query:585（name/arguments 文本）
  'tool/call': (e) => ({ turn: e.data.turn, step: e.data.step, callId: e.data.callId, name: e.data.name, arguments: e.data.arguments }),
  // dsh-llm-retry:105-112
  'llm/retry': (e) => ({ provider: e.data.provider, policyKey: e.data.policyKey, retry: e.data.retry, retryId: e.data.retryId }),
  'llm/retry-started': (e) => ({ turn: e.data.turn, step: e.data.step, retry: e.data.retry, retryId: e.data.retryId }),
  // 各 projection 单元的单字段读取
  'plan/mode': (e) => ({ active: e.data.active }),
  'sandbox/mode': (e) => ({ mode: e.data.mode }),
  'permission/preset': (e) => ({ preset: e.data.preset }),
  'approval/policy': (e) => ({ policy: e.data.policy }),
  'working-directory/change': (e) => ({ cwd: e.data.cwd }),
  'agent-preset/selected': (e) => ({ agentPreset: e.data.agentPreset }),
  'model/selection': (e) => ({ provider: e.data.provider, model: e.data.model }),
  'workspace/changes': (e) => ({ turn: e.data.turn }),
  // dsh-session:1708-1714：requestContext() 直接 `{...event.data}` 整体发布给调用方
  'request/context': (e) => ({
    provider: e.data.provider,
    model: e.data.model,
    ...(e.data.contextWindow === undefined ? {} : { contextWindow: e.data.contextWindow }),
    ...(e.data.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: e.data.systemPromptUpdate }),
  }),
  // dsh-session-log-deepseek:111-131
  'session-log-deepseek/delivery-accepted': (e) => ({ sessionId: e.data.sessionId, throughSeq: e.data.throughSeq, sessionFormatVersion: e.data.sessionFormatVersion }),
  // dsh-session-query:591
  'todo/write': (e) => ({ todos: e.data.todos }),
}

const SKELETON_FORMS = ['empty', 'minimal', 'plugin', 'v057']

/**
 * 骨架形态：
 *   empty   — `data: {}`（插件 0.5.6 的形态）
 *   minimal — 本脚本反推的「必须保留字段」集
 *   plugin  — 精确复刻 dsh-session-firstpaint 0.5.6 的 shrinkEvent 结果
 *   v057    — **直接调用插件 0.5.7 真实的 `lib/slim-events.js#skeletonizeEvent`**，
 *             并对 `FULL_EVENT_TYPES` 里的类型保持原事件不压（复刻 computeWindow 的保留集）。
 */
async function loadV057() {
  const mod = await import(pathToFileURL('C:/Users/cheny/.dsh/plugins-src/dsh-session-firstpaint/lib/slim-events.js').href)
  return mod
}
const V057 = await loadV057()

function skeletonize(event, form) {
  const out = envelopeOf(event)
  if (form === 'empty') {
    out.data = EMPTY
  } else if (form === 'minimal') {
    const build = MINIMAL_DATA[event.type]
    out.data = build === undefined ? EMPTY : build(event)
  } else if (form === 'plugin') {
    const headerSeq = event.data !== null && typeof event.data === 'object' ? event.data.headerSeq : undefined
    out.data = typeof headerSeq === 'number' ? { headerSeq } : EMPTY
    Object.defineProperty(out, PLUGIN_SKELETON, { value: true, enumerable: false, configurable: false, writable: false })
  } else if (form === 'v057') {
    // 插件 0.5.7 的 computeWindow 对 FULL_EVENT_TYPES 整条保留，不骨架化。
    if (V057.FULL_EVENT_TYPES.has(event.type)) return event
    return V057.skeletonizeEvent(event)
  } else {
    throw new Error(`unknown skeleton form "${form}"`)
  }
  return out
}

// ─────────────────────────────────────────────────────────────
// 4. 指纹
// ─────────────────────────────────────────────────────────────

function hash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 20)
}

/**
 * 值指纹。会话 id 会被归一化掉（不同变体必然用不同 id，否则 SessionStore 拒绝重复）。
 * @param {unknown} value - 待指纹化的值。
 * @param {string[]} ids - 需要归一化成 `<SID>` 的会话 id。
 * @returns {string} 指纹。
 */
function fingerprint(value, ids) {
  if (value === undefined) return 'undefined'
  let text
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch (error) {
    return `UNSERIALIZABLE(${error && error.message})`
  }
  for (const id of ids ?? []) if (id) text = text.split(id).join('<SID>')
  return 'sha:' + hash(text)
}

/**
 * 结构指纹：只保留「骨架必须保住」的信封部分（长度 / seq / type / surfaceOp / time）。
 * 用于那些必然返回骨架本身的消费点，它们不可能与全量结果字节相同。
 */
function structureFingerprint(events) {
  if (!Array.isArray(events)) return fingerprint(events)
  const shape = events.map((event) => {
    if (event === null || typeof event !== 'object') return String(event)
    const op = event.surfaceOp === undefined ? '-' : event.surfaceOp === 'append' ? 'a' : 'r'
    return [event.seq, event.type, op, event.time].join('|')
  })
  return `n${events.length}:` + hash(shape.join('\n'))
}

// ─────────────────────────────────────────────────────────────
// 5. 宿主上下文
// ─────────────────────────────────────────────────────────────

const ctx = new Context()
new S.SessionStore(ctx)
new PROJ.SessionProjectionRegistry(ctx)

for (const name of ['dsh-session-stats', 'dsh-session-turn-outline', 'dsh-llm-retry']) {
  const mod = await import(hostUrl(`${name}/lib/index.js`))
  if (typeof mod.apply === 'function') await mod.apply(ctx)
}
for (const def of [GOAL.goalProjectionDefinition, PLAN.planProjectionDefinition, PRESET.agentPresetProjectionDefinition, TITLE.titleProjectionDefinition]) {
  await ctx.sessionProjections.register(def)
}
// titleInput 单元（dsh-session-title 在 Service.init 里注册）：用它的判定口径重建
await ctx.sessionProjections.register({
  key: 'titleInput',
  stateVersion: 3,
  stateSchema: { parse: (v) => v },
  init: () => ({ first: null, count: 0, lastSeq: null }),
  apply: (state, event) => {
    if (event.type !== 'user/message') return state
    const source = event.data && event.data.source
    if (!source || source.kind !== 'user') return state
    const content = Array.isArray(event.data.content) ? event.data.content : []
    const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    if (text.length === 0) return state
    return { first: state.first ?? { seq: event.seq, text }, count: state.count + 1, lastSeq: event.seq }
  },
})

const titleService = new TITLE.SessionTitleService(ctx, { fallbackMaxWords: 8, fallbackMaxBytes: 200, maxTitleBytes: 400 })
const tokenMeter = new TM.TokenMeter(ctx, {})
const queryEngine = new QUERY.SessionQueryEngine(ctx)

// ─────────────────────────────────────────────────────────────
// 6. 消费点表
//
// expect:
//   'structural' — 返回骨架本身，只要求信封结构不变（长度/seq/type/surfaceOp/time）
//   'exact'      — 派生结果，要求与全量结果一致
// kind:
//   'envelope' — 输出只含结构元数据；骨架化后若漂移 = 硬错误（静默错误）
//   'content'  — 输出包含消息正文/条目；骨架化后正文变空是**必然**，漂移记为「内容丢失」
// ─────────────────────────────────────────────────────────────

const CONSUMERS = [
  // ── live Session 快照 / 索引 API ──
  { id: 'snapshotEvents', label: 'session.snapshotEvents()', expect: 'structural', kind: 'envelope', basis: 'dsh-session:1529-1535', run: (s) => s.snapshotEvents() },
  { id: 'ownEvents', label: 'session.ownEvents()', expect: 'structural', kind: 'envelope', basis: 'dsh-session:1542-1544', run: (s) => s.ownEvents() },
  { id: 'eventAt', label: 'session.eventAt(i) for i in [0,seq)', expect: 'structural', kind: 'envelope', basis: 'dsh-session:1516-1518', run: (s) => { const out = []; for (let i = 0; i < s.seq; i += 1) out.push(s.eventAt(i)); return out } },
  { id: 'surfaceNodes', label: 'session.surface.nodes', expect: 'exact', kind: 'envelope', basis: 'dsh-session:605-609, 426-467', run: (s) => s.surface.nodes },
  { id: 'deriveMessages', label: 'session.deriveMessages()', expect: 'exact', kind: 'content', basis: 'dsh-session:1753-1768, 218-231', run: (s) => s.deriveMessages() },
  { id: 'deriveEventMessage', label: 'session.deriveEventMessage(node) per node', expect: 'exact', kind: 'content', basis: 'dsh-session:1775-1777, 218-231', run: (s) => s.surface.nodes.map((seq) => s.deriveEventMessage(s.eventAt(seq))) },
  { id: 'requestHeader', label: 'session.requestHeader()', expect: 'exact', kind: 'envelope', basis: 'dsh-session:1693-1699, 681-685, 648-655', run: (s) => s.requestHeader() },
  { id: 'requestContext', label: 'session.requestContext()', expect: 'exact', kind: 'envelope', basis: 'dsh-session:1708-1714', run: (s) => s.requestContext() },
  { id: 'toolHistory', label: 'session.toolHistory()', expect: 'exact', kind: 'envelope', basis: 'dsh-session:1724-1728, 710-748', run: (s) => s.toolHistory() },

  // ── 标题 ──
  { id: 'foldSessionTitle', label: 'foldSessionTitle(snapshotEvents())', expect: 'exact', kind: 'envelope', basis: 'dsh-session-title:188-198, 122-130', run: (s) => TITLE.foldSessionTitle(s.snapshotEvents()) },
  { id: 'titleServiceGet', label: 'SessionTitleService.get(session)', expect: 'exact', kind: 'envelope', basis: 'dsh-session-title:287-289', run: (s) => titleService.get(s) },

  // ── 投影 ──
  // 注意：projectionSnapshot 的 turnOutline 里含 prompt/response 正文，属于内容派生
  { id: 'projectionSnapshot', label: 'sessionProjections.snapshot(session)', expect: 'exact', kind: 'content', basis: 'dsh-session-projection:457-495, 503-521', run: (s) => ctx.sessionProjections.snapshot(s) },
  { id: 'projectionHydrate', label: 'sessionProjections.hydrate(session,{},events,0)', expect: 'exact', kind: 'content', basis: 'dsh-session-projection:457-495, 503-512', run: (s) => ctx.sessionProjections.hydrate(s, {}, s.snapshotEvents(), S.SessionLogOffset(0)) },

  // ── token-meter / compaction ──
  { id: 'tokenMeterMeasure', label: 'tokenMeter.measure(session)', expect: 'exact', kind: 'content', basis: 'dsh-token-meter:846-889, 213-240, 371-374, 545-562', run: (s) => tokenMeter.measure(s) },
  { id: 'toolPairing', label: 'toolPairingBalancedBefore/After(session,node)', expect: 'exact', kind: 'envelope', basis: 'dsh-compaction:41-71, 23-27', run: (s) => { const out = []; for (const seq of s.surface.nodes) out.push(COMPACTION.toolPairingBalancedBefore(s, seq), COMPACTION.toolPairingBalancedAfter(s, seq)); return out } },

  // ── 会话日志深水区 ──
  { id: 'acceptedThrough', label: 'acceptedThrough(session)', expect: 'exact', kind: 'envelope', basis: 'dsh-session-log-deepseek:111-131', run: (s) => LOGDS.acceptedThrough(s) },
  { id: 'formatSessionMarkdown', label: 'formatSessionMarkdown(events)', expect: 'exact', kind: 'content', basis: 'dsh-session-log-export:584-680', run: (s) => EXPORT.formatSessionMarkdown(s.snapshotEvents()) },
  { id: 'serializeSessionLog', label: 'serializeSessionLog(header, events)', expect: 'structural', kind: 'envelope', basis: 'dsh-session-log-export:71-88', run: (s) => EXPORT.serializeSessionLog(s.header, s.snapshotEvents()).split('\n').length },

  // ── 纯事件数组（冷重放 / 分叉 / 持久化 / 查询） ──
  { id: 'foldSurface', label: 'foldSurface(events, projections)', expect: 'exact', kind: 'envelope', basis: 'dsh-session:499-511, 426-467', onEvents: (events) => S.foldSurface(events, MESSAGE_PROJECTIONS) },
  { id: 'foldRequestHeader', label: 'foldRequestHeader(events)', expect: 'exact', kind: 'envelope', basis: 'dsh-session:681-685', onEvents: (events) => S.foldRequestHeader(events) },
  { id: 'buildSessionEventRecords', label: 'buildSessionEventRecords(id, events)', expect: 'exact', kind: 'envelope', basis: 'dsh-session-query:634-643, 984-1016', onEvents: (events) => QUERY.buildSessionEventRecords('probe', events) },
  { id: 'buildSessionEventSearchDocuments', label: 'buildSessionEventSearchDocuments(id, events)', expect: 'exact', kind: 'content', basis: 'dsh-session-query:650-666, 581-600', onEvents: (events) => QUERY.buildSessionEventSearchDocuments('probe', events) },
  { id: 'snapshotSessionEventAll', label: 'events.map(snapshotSessionEvent)', expect: 'structural', kind: 'envelope', basis: 'dsh-session:1153-1155, 1130-1147, 1238-1263', onEvents: (events) => events.map((e) => S.snapshotSessionEvent(e)).map((e) => ({ seq: e.seq, type: e.type })) },
  { id: 'validateStoredEvents', label: 'validateStoredEvents(meta, events)', expect: 'structural', kind: 'envelope', basis: 'dsh-session-persistence:182-197', onEvents: (events) => PERSIST.validateStoredEvents({ id: 'probe', version: 4 }, structuredClone(events), undefined).map((e) => ({ seq: e.seq, type: e.type })) },
  {
    id: 'buildForkSeed', label: 'buildForkSeed(events, b) + Session.create', expect: 'exact', kind: 'content', basis: 'dsh-session:971-980, 794-842',
    onEvents: (events) => {
      const boundary = events.length - 2
      const seed = S.buildForkSeed(events, boundary)
      const child = S.Session.create('fork-probe', seed, { version: 4, id: 'fork-probe', createdAt: 1, isSeeded: true }, boundary + 1)
      return { closers: seed.length - boundary - 1, nodes: child.surface.nodes.length, messages: child.deriveMessages().length }
    },
  },
  { id: 'interruptedTurnClosers', label: 'interruptedTurnClosers(events)', expect: 'exact', kind: 'envelope', basis: 'dsh-session:951-953, 794-842, 848-941', onEvents: (events) => S.interruptedTurnClosers(events) },
  {
    id: 'coldSessionCreate', label: 'Session.create(id, events, header)', expect: 'exact', kind: 'content', basis: 'dsh-session:1476-1506',
    onEvents: (events) => {
      const session = S.Session.create('cold-probe', events, headerFor('cold-probe'), undefined, MESSAGE_PROJECTIONS)
      return { nodes: session.surface.nodes.length, messages: session.deriveMessages().length }
    },
  },
  {
    id: 'fromRestore', label: 'Session.fromRestore(..., "detached")', expect: 'exact', kind: 'content', basis: 'dsh-session:1473-1475, 1476-1506',
    onEvents: (events) => {
      const session = S.Session.fromRestore('restore-probe', events, headerFor('restore-probe'), S.SessionLogOffset(0), 'detached', MESSAGE_PROJECTIONS)
      return { nodes: session.surface.nodes.length, messages: session.deriveMessages().length }
    },
  },
  {
    id: 'expandAssistantStream', label: 'expandAssistantStream(data.stream) per event', expect: 'exact', kind: 'content', basis: 'dsh-session-persistence-jsonl:1838-1854',
    onEvents: (events) => {
      const out = []
      for (const event of events) {
        if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
        out.push(LLM.expandAssistantStream(event.data.stream).length)
      }
      return out
    },
  },
]

const QUERY_CONSUMERS = [
  ['query.readSession', 'dsh-session-query:1128-1136', 'content', (id) => queryEngine.readSession(id)],
  ['query.readSurface', 'dsh-session-query:1215-1223, 892-901', 'content', (id) => queryEngine.readSurface(id)],
  ['query.listEvents', 'dsh-session-query:1190-1192, 883-885', 'envelope', (id) => queryEngine.listEvents(id)],
  ['query.readEvent', 'dsh-session-query:1257-1281', 'content', (id) => queryEngine.readEvent({ sessionId: id, seq: 3 })],
  ['query.traceEvent', 'dsh-session-query:1243-1250, 907-934', 'envelope', (id) => queryEngine.traceEvent({ sessionId: id, seq: 3 })],
  ['query.filterEvents', 'dsh-session-query:1199-1208, 650-666', 'content', (id) => queryEngine.filterEvents(id, [{ kind: 'type', values: ['user/message', 'assistant/message', 'session/title', 'todo/write', 'turn/end', 'tool/call'] }])],
  ['query.readTitle', 'dsh-session-query:1153-1155, 1176-1184', 'envelope', (id) => queryEngine.readTitle(id)],
  ['query.readTitleSnapshot', 'dsh-session-query:1162-1184', 'envelope', (id) => queryEngine.readTitleSnapshot(id)],
]

/**
 * 只读 header / 语料清单的消费点：**完全不碰事件对象**，
 * 与骨架化无关，因此单独测一次并标注，不参与矩阵。
 */
const HEADER_ONLY_CONSUMERS = [
  ['query.listSessions', 'dsh-session-query:1119-1121（只读 header）', () => queryEngine.listSessions()],
  ['query.traceSession', 'dsh-session-query:1231-1235（只读 header/lineage）', (id) => queryEngine.traceSession(id)],
]

// ─────────────────────────────────────────────────────────────
// 7. 判定
// ─────────────────────────────────────────────────────────────

const results = []
const goldenRaw = new Map()
const record = (section, consumer, shape, outcome, detail, verdict, basis, kind) =>
  results.push({ section, consumer, shape, outcome, detail, verdict, basis, kind })

/**
 * 跑一个消费点并与 golden 比对。
 * @returns {'OK'|'THROW'|'CONTENT-LOSS'|'SILENT'}
 */
function runConsumer(section, consumer, shape, session, golden, sid) {
  let value
  try {
    value = consumer.run !== undefined ? consumer.run(session) : consumer.onEvents(session.snapshotEvents())
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error)
    record(section, consumer.label, shape, 'THROW', message.slice(0, 200), '抛错', consumer.basis, consumer.kind)
    return 'THROW'
  }
  const fp = consumer.expect === 'structural' ? structureFingerprint(value) : fingerprint(value, [sid])
  const expected = golden.get(consumer.id)
  if (fp === expected) {
    record(section, consumer.label, shape, 'OK', fp, 'OK', consumer.basis, consumer.kind)
    return 'OK'
  }
  const verdict = consumer.kind === 'content' ? '内容丢失' : '静默错误'
  const detail = `${fp} != ${expected}${process.env.HOST_CONTRACT_DEBUG ? ' | GOT=' + JSON.stringify(value).slice(0, 400) + ' | WANT=' + JSON.stringify(goldenRaw.get(consumer.id)).slice(0, 400) : ''}`
  record(section, consumer.label, shape, 'OK', detail, verdict, consumer.basis, consumer.kind)
  return consumer.kind === 'content' ? 'CONTENT-LOSS' : 'SILENT'
}

/** 跑一个 query engine 消费点。 */
async function runQueryConsumer(section, label, shape, fn, id, golden, kind, basis) {
  let value
  try {
    value = await fn(id)
  } catch (error) {
    record(section, label, shape, 'THROW', String(error && error.message).slice(0, 200), '抛错', basis, kind)
    return 'THROW'
  }
  const fp = fingerprint(value, [id])
  if (fp === golden.get(label)) {
    record(section, label, shape, 'OK', fp, 'OK', basis, kind)
    return 'OK'
  }
  record(section, label, shape, 'OK', `${fp} != ${golden.get(label)}`, kind === 'content' ? '内容丢失' : '静默错误', basis, kind)
  return kind === 'content' ? 'CONTENT-LOSS' : 'SILENT'
}

// ─────────────────────────────────────────────────────────────
// 8. 会话生命周期工具
// ─────────────────────────────────────────────────────────────

function liveSession(id) {
  // createdAt 固定：query 的返回里带着 header，否则每次都是 Date.now() 会让指纹必然不同
  return ctx.sessions.create(id, { seed: cloneEvents(), meta: { isSeeded: false, createdAt: 1_700_000_000_000 } })
}

/** 预热宿主派生缓存（复刻插件 tryWindow 的预热清单 + 更多宿主状态）。 */
function warmAll(session) {
  const attempt = (fn) => { try { fn() } catch { /* 预热失败不算错 */ } }
  attempt(() => void session.surface.nodes)
  attempt(() => void session.surface.contentGeneration)
  attempt(() => void session.deriveMessages())
  attempt(() => void session.toolHistory())
  attempt(() => void session.requestHeader())
  attempt(() => void session.requestContext())
  attempt(() => { for (const seq of session.surface.nodes) COMPACTION.toolPairingBalancedBefore(session, seq) })
  attempt(() => void tokenMeter.measure(session))
  attempt(() => void ctx.sessionProjections.snapshot(session))
  attempt(() => void LOGDS.acceptedThrough(session))
  attempt(() => void titleService.get(session))
  attempt(() => void queryEngine.readSurface(session.id))
}

/** 把 log 槽位压成骨架（复刻插件做法：替换槽位 + 清 eventsSnapshot）。 */
function skeletonizeLog(session, form, onlyType) {
  let changed = 0
  for (let i = 0; i < session.log.length; i += 1) {
    const event = session.log[i]
    if (event === null || typeof event !== 'object') continue
    if (onlyType !== undefined && event.type !== onlyType) continue
    session.log[i] = skeletonize(event, form)
    changed += 1
  }
  session.eventsSnapshot = undefined
  return changed
}

/** 跑一整轮：可选预热 → 压骨架 → 全部消费点。 */
async function runScenario({ id, form, warm, onlyType }) {
  const session = liveSession(id)
  if (warm) warmAll(session)
  skeletonizeLog(session, form, onlyType)
  const cells = new Map()
  const label = `${form}${warm ? '/warm' : '/cold'}`
  for (const consumer of CONSUMERS) cells.set(consumer.id, runConsumer(`B:${label}`, consumer, label, session, GOLDEN, id))
  for (const [qlabel, basis, kind, fn] of QUERY_CONSUMERS) {
    cells.set(qlabel, await runQueryConsumer(`B:${label}`, qlabel, label, fn, id, GOLDEN, kind, basis))
  }
  return cells
}

// ─────────────────────────────────────────────────────────────
// 9. Golden 基线
// ─────────────────────────────────────────────────────────────

console.log('# HOST-CONTRACT probe')
console.log(`# 合成会话：${BASE_EVENTS.length} 事件 / ${PRESENT_TYPES.length} 类型`)
console.log('')

const GOLDEN_ID = 'golden'
const GOLDEN = new Map()
{
  const session = liveSession(GOLDEN_ID)
  for (const consumer of CONSUMERS) {
    let value
    try {
      value = consumer.run !== undefined ? consumer.run(session) : consumer.onEvents(session.snapshotEvents())
    } catch (error) {
      console.error(`FATAL: golden consumer "${consumer.label}" 在全量日志上就抛错: ${error && error.message}`)
      process.exit(1)
    }
    GOLDEN.set(consumer.id, consumer.expect === 'structural' ? structureFingerprint(value) : fingerprint(value, [GOLDEN_ID]))
    goldenRaw.set(consumer.id, value)
  }
  for (const [label, , , fn] of QUERY_CONSUMERS) {
    try {
      GOLDEN.set(label, fingerprint(await fn(GOLDEN_ID), [GOLDEN_ID]))
    } catch (error) {
      console.error(`FATAL: golden consumer "${label}" 在全量日志上就抛错: ${error && error.message}`)
      process.exit(1)
    }
  }
}

/** 与骨架化无关的 header-only 消费点：单独打一行，证明它们不受影响。 */
console.log('## SECTION 0 — 只读 header 的消费点（不碰事件对象，作对照）')
for (const [label, basis, fn] of HEADER_ONLY_CONSUMERS) {
  try {
    await fn(GOLDEN_ID)
    console.log(`  ${label}\tOK（不读取事件对象）\t${basis}`)
  } catch (error) {
    console.log(`  ${label}\tTHROW ${String(error && error.message).slice(0, 120)}\t${basis}`)
  }
}
console.log('')

/** golden 会话保留在 store 里，会让后续变体 id 各不相同；header-only 已单独测过。 */

// ─────────────────────────────────────────────────────────────
// 10. SECTION A：冷 seed 校验链
// ─────────────────────────────────────────────────────────────

console.log('## SECTION A — 冷 seed 校验（Session.create，每类型单独压 data={}）')
const seedEmpty = new Map()
for (const type of PRESENT_TYPES) {
  const sid = 'se-' + type.replace(/[^a-z0-9]+/gi, '-')
  try {
    S.Session.create(sid, cloneEvents().map((e) => (e.type === type ? skeletonize(e, 'empty') : e)), headerFor(sid), undefined, MESSAGE_PROJECTIONS)
    seedEmpty.set(type, { outcome: 'OK', detail: '通过' })
  } catch (error) {
    seedEmpty.set(type, { outcome: 'THROW', detail: String(error && error.message).slice(0, 200) })
  }
}
for (const type of PRESENT_TYPES) console.log(`  ${type}\t${seedEmpty.get(type).outcome}\t${seedEmpty.get(type).detail}`)

console.log('')
console.log('## SECTION A2 — 冷 seed 校验（每类型单独压 minimal）')
const seedMinimal = new Map()
for (const type of PRESENT_TYPES) {
  const sid = 'sm-' + type.replace(/[^a-z0-9]+/gi, '-')
  try {
    S.Session.create(sid, cloneEvents().map((e) => (e.type === type ? skeletonize(e, 'minimal') : e)), headerFor(sid), undefined, MESSAGE_PROJECTIONS)
    seedMinimal.set(type, { outcome: 'OK', detail: '通过' })
  } catch (error) {
    seedMinimal.set(type, { outcome: 'THROW', detail: String(error && error.message).slice(0, 200) })
  }
}
for (const type of PRESENT_TYPES) console.log(`  ${type}\t${seedMinimal.get(type).outcome}\t${seedMinimal.get(type).detail}`)

// ─────────────────────────────────────────────────────────────
// 11. SECTION B：live 路径（warm / cold × empty / minimal / plugin）
// ─────────────────────────────────────────────────────────────

console.log('')
console.log('## SECTION B — live 路径（预热状态 × 骨架形态，全类型同时压）')
const SCENARIOS = []
for (const form of SKELETON_FORMS) {
  for (const warm of [true, false]) {
    if (QUICK && !warm && form !== 'minimal') continue
    SCENARIOS.push({ form, warm })
  }
}
const scenarioCells = new Map()
for (const { form, warm } of SCENARIOS) {
  const id = `live-${form}-${warm ? 'warm' : 'cold'}`
  const cells = await runScenario({ id, form, warm })
  scenarioCells.set(`${form}/${warm ? 'warm' : 'cold'}`, cells)
  const tally = (v) => [...cells.values()].filter((x) => x === v).length
  console.log(`  ${form}/${warm ? 'warm' : 'cold'}\tOK=${tally('OK')}\tTHROW=${tally('THROW')}\tSILENT=${tally('SILENT')}\tCONTENT-LOSS=${tally('CONTENT-LOSS')}`)
}

// ─────────────────────────────────────────────────────────────
// 12. SECTION B2：逐类型（live，warm + cold，empty + minimal）
// ─────────────────────────────────────────────────────────────

console.log('')
console.log('## SECTION B2 — 逐类型压骨架（live；empty / minimal × warm / cold）')
const perType = new Map()
for (const type of PRESENT_TYPES) {
  const entry = new Map()
  for (const form of ['empty', 'minimal']) {
    for (const warm of QUICK ? [true] : [true, false]) {
      const id = `pt-${form}-${warm ? 'w' : 'c'}-` + type.replace(/[^a-z0-9]+/gi, '-')
      entry.set(`${form}/${warm ? 'warm' : 'cold'}`, await runScenario({ id, form, warm, onlyType: type }))
    }
  }
  perType.set(type, entry)
  const brief = (key) => {
    const cells = entry.get(key)
    const bad = [...cells.entries()].filter(([, v]) => v === 'THROW' || v === 'SILENT').map(([k]) => k)
    return `${key}:${bad.length === 0 ? 'clean' : bad.length + '[' + bad.slice(0, 3).join(',') + (bad.length > 3 ? ',…' : '') + ']'}`
  }
  const keys = [...entry.keys()]
  console.log(`  ${type}\t${keys.map(brief).join('\t')}`)
}

// ─────────────────────────────────────────────────────────────
// 13. SECTION C：consumer × shape 矩阵
// ─────────────────────────────────────────────────────────────

console.log('')
console.log('## SECTION C — consumer × 形态矩阵')
const COLUMNS = [...scenarioCells.keys()]
const pad = (text, width) => text + ' '.repeat(Math.max(0, width - text.length))
const HEAD = pad('consumer', 50) + COLUMNS.map((c) => pad(c, 20)).join('') + 'kind\tbasis'
console.log('  ' + HEAD)
const matrix = []
for (const consumer of CONSUMERS) {
  const cells = COLUMNS.map((c) => scenarioCells.get(c).get(consumer.id))
  matrix.push({ label: consumer.label, cells, kind: consumer.kind, basis: consumer.basis })
  console.log('  ' + pad(consumer.label, 50) + cells.map((c) => pad(c, 20)).join('') + `${consumer.kind}\t${consumer.basis}`)
}
for (const [label, basis, kind] of QUERY_CONSUMERS) {
  const cells = COLUMNS.map((c) => scenarioCells.get(c).get(label))
  matrix.push({ label, cells, kind, basis })
  console.log('  ' + pad(label, 50) + cells.map((c) => pad(c, 20)).join('') + `${kind}\t${basis}`)
}

// ─────────────────────────────────────────────────────────────
// 14. SECTION D：minimal 全类型同时压（回归基线）
// ─────────────────────────────────────────────────────────────

console.log('')
console.log('## SECTION D — minimal 全类型同时压（回归基线）')
let minimalColdSeed = 'OK'
try {
  S.Session.create('minimal-cold', BASE_EVENTS.map((e) => structuredClone(skeletonize(e, 'minimal'))), headerFor('minimal-cold'), undefined, MESSAGE_PROJECTIONS)
} catch (error) {
  minimalColdSeed = 'THROW: ' + String(error && error.message).slice(0, 200)
}
console.log(`  cold seed(minimal, 全类型) = ${minimalColdSeed}`)

const regressionFailures = []
for (const c of COLUMNS) {
  if (!c.startsWith('minimal/')) continue
  for (const [id, outcome] of scenarioCells.get(c)) {
    if (outcome === 'THROW') regressionFailures.push(`${c}:${id}(THROW)`)
    if (outcome === 'SILENT') regressionFailures.push(`${c}:${id}(SILENT)`)
  }
}
console.log(`  minimal 场景（${COLUMNS.filter((c) => c.startsWith('minimal/')).join(', ')}）里 THROW/SILENT 的格子：`)
if (regressionFailures.length === 0) console.log('    （无）')
else for (const f of regressionFailures) console.log(`    ${f}`)

// minimal 已通过 seed 校验但仍抛错的类型说明什么
const minimalStillBad = []
for (const type of PRESENT_TYPES) {
  const entry = perType.get(type)
  for (const [key, cells] of entry) {
    if (!key.startsWith('minimal/')) continue
    for (const [id, v] of cells) if (v === 'THROW' || v === 'SILENT') minimalStillBad.push(`${type} @ ${key} → ${id}(${v})`)
  }
}
console.log('')
console.log(`  minimal 下仍不合格的「类型 × 消费点」组合：${minimalStillBad.length}`)
for (const line of minimalStillBad.slice(0, 30)) console.log(`    ${line}`)

// 把每条不合格格子的详情也打出来，报告要引用真实错误消息
const minimalBadDetail = results.filter(
  (r) => (r.section.startsWith('B2:minimal') || r.section.startsWith('B:minimal')) && (r.outcome === 'THROW' || r.verdict === '静默错误'),
)
console.log('')
console.log(`  minimal 下不合格格子的实际证据（${minimalBadDetail.length} 条）：`)
for (const r of minimalBadDetail.slice(0, 40)) console.log(`    [${r.section}] ${r.consumer} → ${r.verdict}: ${r.detail}`)


if (!process.argv.includes('--no-mem')) memorySection()

// ─────────────────────────────────────────────────────────────
// 16. 汇总 + 退出码
// ─────────────────────────────────────────────────────────────

const throwCells = results.filter((r) => r.outcome === 'THROW')
const silentCells = results.filter((r) => r.verdict === '静默错误')
const contentCells = results.filter((r) => r.verdict === '内容丢失')

const forbidden = []
const minimalEnough = []
const fullySafe = []
for (const type of PRESENT_TYPES) {
  const entry = perType.get(type)
  const isBad = (form) => {
    const cells = entry.get(`${form}/warm`)
    if (cells === undefined) return false
    for (const [, v] of cells) if (v === 'THROW' || v === 'SILENT') return true
    return false
  }
  const emptyBad = isBad('empty')
  const minimalBad = isBad('minimal')
  if (!emptyBad && !minimalBad) fullySafe.push(type)
  else if (emptyBad && !minimalBad) minimalEnough.push(type)
  else forbidden.push(type)
}

const seedForbidden = PRESENT_TYPES.filter((t) => seedEmpty.get(t).outcome === 'THROW')
const seedNeeds = PRESENT_TYPES.filter((t) => seedEmpty.get(t).outcome === 'THROW' && seedMinimal.get(t).outcome === 'OK')
const seedNever = PRESENT_TYPES.filter((t) => seedMinimal.get(t).outcome === 'THROW')

console.log('')
console.log('## 汇总')
console.log(`  矩阵格子总数: ${results.length}（THROW=${throwCells.length} / 静默错误=${silentCells.length} / 内容丢失=${contentCells.length}）`)
console.log('')
console.log(`  冷 seed：data={} 就抛错（${seedForbidden.length}）: ${seedForbidden.join(', ')}`)
console.log(`  冷 seed：给足 minimal 才过（${seedNeeds.length}）: ${seedNeeds.join(', ') || '（无）'}`)
console.log(`  冷 seed：minimal 也过不去（${seedNever.length}）: ${seedNever.join(', ') || '（无）'}`)
console.log('')
console.log(`  绝对不能骨架化（${forbidden.length} 类）: ${forbidden.join(', ') || '（无）'}`)
console.log(`  data={} 不行、minimal 可行（${minimalEnough.length} 类）: ${minimalEnough.join(', ') || '（无）'}`)
console.log(`  两种形态都全绿（${fullySafe.length} 类）: ${fullySafe.join(', ') || '（无）'}`)

const pass = regressionFailures.length === 0
console.log('')
console.log(`  回归判据（minimal 在所有已测消费点上不得 THROW / 信封级漂移）：${pass ? 'PASS' : 'FAIL'}`)
console.log(`  EXIT ${pass ? 0 : 1}`)
process.exit(pass ? 0 : 1)
