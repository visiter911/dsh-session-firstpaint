/**
 * probe-validators.mjs — 只读审计探针：一个「骨架事件」要能通过宿主的每条校验链，
 * 必须保留哪些字段。
 *
 * ## 约束
 *
 * - 只 import **真宿主模块**，不 mock、不复制实现。宿主路径由 `--host=` 或
 *   `DSH_INSTALL_DIR` 决定（默认是桌面安装目录）。
 * - 不改任何文件；只读宿主 `lib/**` 与插件 `lib/**`。
 * - 只覆盖**校验链**（envelope / surface / message / settlement / header /
 *   title / tool-history / repair / 持久化读写 admission）。不覆盖 service
 *   层、前端、内存测量。
 *
 * ## 三种形态
 *
 * 1. `完整`         —— 原始事件（控制组；必须全部 OK，否则说明 fixture 本身不合法）
 * 2. `当前骨架`     —— `dsh-session-firstpaint/lib/windowed-log.js` 的 `shrinkEvent`：
 *                      `{type,seq,time,surfaceOp?,sourceEventSeqs?,ignorable?,data:{}}`，
 *                      仅 `data.headerSeq` 是数字时保留 `{headerSeq}`。
 * 3. `候选最小骨架` —— 本探针推导的、**能通过全部校验链**的最小字段集
 *                      （见文件末尾 CANDIDATE 段与运行时打印的定义）。
 *
 * ## 用法
 *
 *     node tools/probe-validators.mjs                 # 全表 + 定义 + 断言
 *     node tools/probe-validators.mjs --only-throws   # 只打印 THROW / FAIL 行
 *     node tools/probe-validators.mjs --host="C:/.../node_modules/@deepseek-ai"
 *
 * 退出码：0 = 候选最小骨架在所有类型 × 所有链上全部 OK；1 = 有失败。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// 宿主模块装载（file:// + %20，路径含空格）
// ---------------------------------------------------------------------------

const USER_HOME = process.env.USERPROFILE ?? homedir()
const DEFAULT_HOST =
  join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')

const args = process.argv.slice(2)
const argOf = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}
const HOST_DIR = (argOf('host') ?? process.env.DSH_HOST_MODULES ?? DEFAULT_HOST).replace(/\\/gu, '/')
const ONLY_THROWS = args.includes('--only-throws')

/** 把一个宿主包内相对路径变成可 import 的 file:// URL。 */
function hostUrl(rel) {
  const abs = `${HOST_DIR.replace(/\/$/u, '')}/${rel.replace(/^\/+/u, '')}`
  return pathToFileURL(abs).href
}

const SESSION = await import(hostUrl('dsh-session/lib/index.js'))
const STORE = await import(hostUrl('dsh-session-store/lib/index.js'))
const S = { ...SESSION, ...STORE }

/** rc.1/rc.2 兼容构造（rc.2 create；rc.1 fromData）。 */
function createSession(id, seed = [], meta = {}, inheritedEventCount = 0, projections = []) {
  if (typeof S.Session?.create === 'function') return S.Session.create(id, seed, meta, inheritedEventCount, projections)
  const events = (seed ?? []).map((event) => structuredClone(event))
  const data = {
    header: { ...meta, id }, inheritedEventCount,
    get seq() { return events.length }, get isEmpty() { return events.length === 0 },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    eventAt(seq) { return events[seq] },
    readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    append(batch) { events.push(...batch) },
    getState() { return undefined },
  }
  return S.Session.fromData(data, { mode: 'create', projections })
}

/** rc.1 fromRestore 不存在时用 fromData(mode:'restore')。 */
function restoreSession(id, seed = [], meta = {}, inheritedEventCount = 0, projections = []) {
  if (typeof S.Session?.fromRestore === 'function') return S.Session.fromRestore(id, seed, meta, inheritedEventCount, 'detached', projections)
  const events = (seed ?? []).map((event) => structuredClone(event))
  const data = {
    header: { ...meta, id }, inheritedEventCount,
    get seq() { return events.length }, get isEmpty() { return events.length === 0 },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    eventAt(seq) { return events[seq] },
    readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    append(batch) { events.push(...batch) },
    getState() { return undefined },
  }
  return S.Session.fromData(data, { mode: 'restore', projections })
}
const SURFACE = await import(hostUrl('dsh-session/lib/types/surface.js'))
let TOOL_HISTORY
let REQUEST_HEADER
try { TOOL_HISTORY = await import(hostUrl('dsh-session/lib/types/tool-history.js')) } catch (error) { console.log(`SKIP dsh-session/lib/types/tool-history.js（宿主缺失：${String(error?.code ?? error?.message).slice(0, 120)}）`) }
try { REQUEST_HEADER = await import(hostUrl('dsh-session/lib/types/request-header.js')) } catch (error) { console.log(`SKIP dsh-session/lib/types/request-header.js（宿主缺失：${String(error?.code ?? error?.message).slice(0, 120)}）`) }
const REPAIR = await import(hostUrl('dsh-session/lib/types/repair.js'))
const TITLE = await import(hostUrl('dsh-session-title/lib/index.js'))
const IMAGE_OFFLOAD = await import(hostUrl('dsh-compaction-image-offload/lib/types/projection.js'))
const FORMAT_V34 = await import(hostUrl('dsh-session-format-v3-to-v4/lib/index.js'))

const KNOWN = S.KNOWN_SESSION_EVENT_TYPES
const imageProjection = IMAGE_OFFLOAD.imageOffloadProjection

/** 会话头：同时满足 Session.create（:1084）与 V4 格式头（v3→v4:946）的全部必填项。 */
const HEADER = Object.freeze({
  version: 4,
  id: 's1',
  createdAt: 1,
  cwd: 'C:/probe',
  isSeeded: false,
  delegationDepth: 0,
})

// ---------------------------------------------------------------------------
// 三种形态
// ---------------------------------------------------------------------------

/** 插件当前实现（windowed-log.js `shrinkEvent`，语义逐行等价）。 */
const SKELETON = Symbol.for('dsh.sessionFirstpaint.windowSkeleton')
function skeletonOf(event) {
  if (event === null || typeof event !== 'object') return event
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  const headerSeq = event.data?.headerSeq
  out.data = typeof headerSeq === 'number' ? { headerSeq } : Object.freeze({})
  Object.defineProperty(out, SKELETON, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return out
}

/** 日志里被 `image/offload` 引用的 seq（这些 message 的 content 不能清空）。 */
function offloadTargetSeqs(log) {
  const seqs = new Set()
  for (const event of log) {
    if (event?.type !== 'image/offload') continue
    for (const target of event.data?.targets ?? []) {
      if (typeof target?.seq === 'number') seqs.add(target.seq)
    }
  }
  return seqs
}

/** 日志里被 `developer/message.headerSeq` 引用的 request/header（其 tools 不能丢）。 */
function referencedHeaderSeqs(log) {
  const seqs = new Set()
  for (const event of log) {
    if (event?.type !== 'developer/message') continue
    const headerSeq = event.data?.headerSeq
    if (typeof headerSeq === 'number') seqs.add(headerSeq)
  }
  return seqs
}

/**
 * 候选最小骨架的 `data`。
 *
 * 设计原则：只保留**被校验链读取**的字段；身份（id / callId / seq 引用 /
 * turn / step / messageSeqs）一律保留，因为跨事件的关系校验按它们索引。
 * 正文（content / arguments / 工具 schema / summary / stream chunk / usage）
 * 可以丢，但有两处例外，由日志级引用关系决定：
 *  - 被 `image/offload` 引用的 message 必须保留 content（按图片序号索引）；
 *  - 被 `developer/message.headerSeq` 引用的 request/header 必须保留 tools。
 */
function candidateData(event, log) {
  const d = event.data ?? {}
  const offloaded = offloadTargetSeqs(log)
  const referencedHeaders = referencedHeaderSeqs(log)
  switch (event.type) {
    case 'user/message':
      return {
        id: d.id,
        role: 'user',
        source: {
          kind: d.source?.kind ?? 'user',
          // V4 (v3→v4:814) 用 source.compactionId 把 compact-checkpoint 覆盖配对到 compaction/start。
          ...(d.source?.compactionId === undefined ? {} : { compactionId: d.source.compactionId }),
        },
        // 被 image/offload 引用时按图片序号定位，必须保留原 content。
        content: offloaded.has(event.seq) ? d.content : [],
      }
    case 'system/message':
      return {
        turn: d.turn,
        step: d.step,
        message: {
          id: d.message?.id,
          role: 'system',
          source: { kind: 'system-prompt' },
          content: [],
        },
      }
    case 'developer/message': {
      const data = {
        turn: d.turn,
        step: d.step,
        message: {
          id: d.message?.id,
          role: 'developer',
          source: { kind: d.message?.source?.kind ?? 'developer' },
          content: (d.message?.content ?? [])
            .filter((b) => b?.type === 'tool-addition' || b?.type === 'tool-removal')
            .map((b) => ({ type: b.type, toolName: b.toolName })),
        },
      }
      // validateSessionEventData :260 —— headerSeq 恰好当 tool-addition 存在时必需。
      if (data.message.content.some((b) => b.type === 'tool-addition')) data.headerSeq = d.headerSeq
      return data
    }
    case 'assistant/message':
      return {
        turn: d.turn,
        step: d.step,
        stream: [],
        message: {
          id: d.message?.id,
          role: 'assistant',
          source: {
            kind: 'model',
            provider: d.message?.source?.provider,
            model: d.message?.source?.model,
          },
          // tool-call 广告是后续 tool/call、tool/result 校验的索引，不能丢。
          content: (d.message?.content ?? [])
            .filter((b) => b?.type === 'tool-call')
            .map((b) => ({ type: 'tool-call', id: b.id, name: b.name, arguments: b.arguments })),
        },
      }
    case 'assistant/attempt':
      return { turn: d.turn, step: d.step, stream: [] }
    case 'tool/result': {
      const data = {
        turn: d.turn,
        step: d.step,
        message: {
          id: d.message?.id,
          role: 'tool',
          source: { kind: 'tool', callId: d.message?.source?.callId },
          toolCallId: d.message?.toolCallId,
          isError: d.message?.isError === true,
          content: [],
        },
      }
      // validateSessionEventData :272 —— error 存在时 message.isError 必须为 true。
      if (d.error !== undefined) data.error = { name: d.error?.name, code: d.error?.code }
      return data
    }
    case 'request/header': {
      const header = { config: { provider: d.header?.config?.provider, model: d.header?.config?.model } }
      // assertDeveloperHeader :335 / ToolHistoryProjection :728 —— 被引用的 header 必须带 tools。
      if (referencedHeaders.has(event.seq) && Array.isArray(d.header?.tools)) header.tools = d.header.tools
      if (d.header?.adapterDefaults !== undefined) {
        // assertAdapterDefaults :1220 —— 标记为 true 的项在 config 里必须有对应字段。
        header.adapterDefaults = d.header.adapterDefaults
        if (d.header.adapterDefaults.reasoningEffort === true) header.config.reasoningEffort = d.header.config.reasoningEffort
        if (d.header.adapterDefaults.maxTokens === true) header.config.maxTokens = d.header.config.maxTokens
      }
      const data = { header, reason: d.reason }
      if (d.startsSeries === true) data.startsSeries = true
      return data
    }
    case 'request/context':
      return {}
    case 'session/title': {
      const source = { kind: d.source?.kind }
      if (d.source?.provider !== undefined) source.provider = d.source.provider
      if (d.source?.model !== undefined) source.model = d.source.model
      // title + messageSeqs 是 V4 titleSources（v3→v4:836）与 foldSessionTitle（:188）的必读字段。
      return { title: d.title, messageSeqs: d.messageSeqs, source }
    }
    case 'session/title-llm-request':
      // V4 :847 要求 messages 恰有 1 条 user 消息、source.kind 为 dsh-session-title-llm、单 text 块。
      return {
        titleProvider: d.titleProvider,
        messageSeqs: d.messageSeqs,
        messages: [
          {
            id: d.messages?.[0]?.id,
            role: 'user',
            source: { kind: 'dsh-session-title-llm' },
            content: [{ type: 'text', text: '' }],
          },
        ],
      }
    case 'session/end-seed':
      return d.inherited === true ? { inherited: true } : {}
    case 'turn/start':
    case 'turn/end':
    case 'step/start':
    case 'step/end':
      return { turn: d.turn, ...(event.type === 'turn/end' ? { reason: d.reason } : {}), ...(d.step === undefined ? {} : { step: d.step }) }
    case 'tool/call':
      // V4 :644 要求 name/arguments 与 assistant/message 广告的内容逐字相等。
      return { turn: d.turn, step: d.step, callId: d.callId, name: d.name, arguments: d.arguments }
    case 'tool/ptc-dispatch-start':
    case 'tool/ptc-dispatch': {
      const data = {
        rootCallId: d.rootCallId,
        parentCallId: d.parentCallId,
        subCallId: d.subCallId,
        name: d.name,
        arguments: d.arguments,
      }
      // V4 :668 要求 dispatch 与其 start 的 root/parent/name/arguments 完全一致。
      if (event.type === 'tool/ptc-dispatch' && d.isError === true) data.isError = true
      return data
    }
    case 'compaction/start':
      return { compactionId: d.compactionId, turn: d.turn, ...(d.sourceCommandId === undefined ? {} : { sourceCommandId: d.sourceCommandId }) }
    case 'compaction/summary':
      return {
        compactionId: d.compactionId,
        ...(d.sourceCommandId === undefined ? {} : { sourceCommandId: d.sourceCommandId }),
        // V4 span() :731 要求 shadowedRange/shadowedSeqs 精确命中当前 surface 区间。
        shadowedRange: d.shadowedRange,
        shadowedSeqs: d.shadowedSeqs,
      }
    case 'compaction/prune':
      return { shadowedRange: d.shadowedRange, shadowedSeqs: d.shadowedSeqs }
    case 'compaction/end':
      return {
        compactionId: d.compactionId,
        turn: d.turn,
        ...(d.sourceCommandId === undefined ? {} : { sourceCommandId: d.sourceCommandId }),
        // "成功的 compaction/end 需要一条 summary"（:723）由 summary 事件标志驱动，不需要 error 以外的字段。
        ...(d.error === undefined ? {} : { error: true }),
      }
    case 'llm/retry':
      // V4 retry() :676 用 retryId/retry/turn/step/provider/policyKey 做配对与连续性校验。
      return {
        retryId: d.retryId,
        turn: d.turn,
        step: d.step,
        provider: d.provider,
        policyKey: d.policyKey,
        retry: d.retry,
      }
    case 'llm/retry-started':
      return { retryId: d.retryId, turn: d.turn, step: d.step, retry: d.retry }
    case 'subagent/catalog': {
      // V4 nativeCatalogFact :1055 要求 version/childId/mode/childCreatedAt/label/name。
      const data = {
        version: d.version,
        childId: d.childId,
        childCreatedAt: d.childCreatedAt,
        mode: d.mode,
      }
      if (d.label !== undefined) data.label = d.label
      if (d.name !== undefined) data.name = d.name
      return data
    }
    case 'command/run':
      return { commandId: d.commandId }
    case 'command/done': {
      const data = { commandId: d.commandId, kind: d.kind }
      if (d.sourceEventSeq !== undefined) data.sourceEventSeq = d.sourceEventSeq
      return data
    }
    case 'agent/inbox/spliced':
      // V4 mapEventMessages :34 要求 inserted 是消息数组；正文可清空。
      return {
        target: d.target,
        start: d.start,
        inserted: (d.inserted ?? []).map((message) => ({
          id: message?.id,
          role: message?.role,
          source: { kind: message?.source?.kind },
          content: [],
        })),
      }
    case 'image/offload':
      // image/offload 必须带 projection；targets 是它唯一的语义字段。
      return { targets: d.targets }
    default:
      return {}
  }
}

function candidateOf(event, log) {
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  out.data = candidateData(event, log)
  return out
}

const clone = (value) => structuredClone(value)

// ---------------------------------------------------------------------------
// fixture：每种事件类型一份「完整」事件 + 它需要的上下文前缀
// （前缀在三种形态之间完全一致，只有被测事件变化 —— 这样比较才公平）
// ---------------------------------------------------------------------------

const T = 1000

const turnStart = (turn = 1) => ({ type: 'turn/start', time: T, data: { turn } })
const stepStart = (turn = 1, step = 1) => ({ type: 'step/start', time: T, data: { turn, step } })
const sysMsg = (turn = 1, step = 1, text = 'system prompt') => ({
  type: 'system/message',
  time: T,
  surfaceOp: 'append',
  data: {
    turn,
    step,
    message: {
      id: 'sys-1',
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text }],
    },
  },
})
const userMsg = (text = 'hi', id = 'u-1', source = { kind: 'user' }) => ({
  type: 'user/message',
  time: T,
  surfaceOp: 'append',
  data: { id, role: 'user', source, content: [{ type: 'text', text }] },
})
const asstMsg = (content, { turn = 1, step = 1, id = 'as-1' } = {}) => ({
  type: 'assistant/message',
  time: T,
  surfaceOp: 'append',
  data: {
    turn,
    step,
    stream: [],
    usage: { inputTokens: 1, outputTokens: 1 },
    message: {
      id,
      role: 'assistant',
      source: { kind: 'model', provider: 'prov', model: 'mdl' },
      content,
    },
  },
})
const toolCall = (callId = 'c1', name = 't', args = '{"x":1}') => ({
  type: 'tool/call',
  time: T,
  data: { turn: 1, step: 1, callId, name, arguments: args },
})
const requestHeader = (tools) => ({
  type: 'request/header',
  time: T,
  data: {
    header: { config: { provider: 'prov', model: 'mdl' }, ...(tools === undefined ? {} : { tools }) },
    reason: 'initial',
  },
})
const TOOL_DEF = {
  name: 't',
  description: 'probe tool',
  parameters: { type: 'object', properties: {}, required: [] },
}
const toolResult = (callId, eventSeq) => ({
  type: 'tool/result',
  time: T,
  surfaceOp: 'append',
  data: {
    turn: 1,
    step: 1,
    message: {
      id: 'tr-1',
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    },
  },
  ...(eventSeq === undefined ? {} : { sourceEventSeqs: [eventSeq] }),
})

/** 前缀：开 turn + 开 step。 */
const P_TURN = () => [turnStart(1), stepStart(1, 1)]
/** 前缀：开 turn + 开 step + 首个 surface 节点（system prompt）。 */
const P_HEAD = () => [...P_TURN(), sysMsg()]

/** 每种类型的 fixture：`prefix()` 返回上下文，`event(seq)` 返回被测的完整事件。 */
const FIXTURES = {
  'user/message': {
    prefix: () => P_HEAD(),
    event: (seq) => userMsg('user text'),
  },
  'user/message (replace)': {
    // V4 (v3→v4:814) 要求 compact-checkpoint 覆盖必须有一个匹配的 compaction/start。
    prefix: () => P_HEAD().concat([
      userMsg('old text', 'u-old'),
      { type: 'compaction/start', time: T, data: { compactionId: 'cp-1', turn: 1 } },
    ]),
    event: (seq) => ({
      type: 'user/message',
      time: T,
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
      sourceEventSeqs: [3],
      data: {
        id: 'u-new',
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'cp-1' },
        content: [{ type: 'text', text: 'sum' }],
      },
    }),
  },
  'system/message': {
    prefix: () => P_TURN(),
    event: (seq) => sysMsg(),
  },
  'system/message (replace)': {
    prefix: () => [...P_TURN(), sysMsg()],
    event: (seq) => ({
      type: 'system/message',
      time: T,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
      data: {
        turn: 1,
        step: 1,
        message: { id: 'sys-2', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'new' }] },
      },
    }),
  },
  'developer/message': {
    prefix: () => P_HEAD().concat([requestHeader([TOOL_DEF])]),
    event: (seq) => ({
      type: 'developer/message',
      time: T,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        headerSeq: 3,
        message: {
          id: 'dev-1',
          role: 'developer',
          source: { kind: 'probe' },
          content: [{ type: 'tool-addition', toolName: 't' }],
        },
      },
    }),
  },
  'developer/message (no tool change)': {
    prefix: () => P_HEAD(),
    event: (seq) => ({
      type: 'developer/message',
      time: T,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { id: 'dev-2', role: 'developer', source: { kind: 'probe' }, content: [] },
      },
    }),
  },
  'assistant/message': {
    prefix: () => P_HEAD(),
    event: (seq) => asstMsg([{ type: 'text', text: 'answer' }]),
  },
  'assistant/message (tool-call)': {
    prefix: () => P_HEAD(),
    event: (seq) => asstMsg([{ type: 'tool-call', id: 'c1', name: 't', arguments: '{"x":1}' }]),
  },
  'assistant/attempt': {
    prefix: () => P_TURN(),
    event: (seq) => ({ type: 'assistant/attempt', time: T, data: { turn: 1, step: 1, stream: [] } }),
  },
  'tool/result': {
    prefix: () => P_HEAD().concat([
      asstMsg([{ type: 'tool-call', id: 'c1', name: 't', arguments: '{"x":1}' }]),
      toolCall('c1', 't', '{"x":1}'),
    ]),
    event: (seq) => toolResult('c1', 4),
  },
  'tool/result (replace)': {
    prefix: () => P_HEAD().concat([
      asstMsg([{ type: 'tool-call', id: 'c1', name: 't', arguments: '{"x":1}' }]),
      toolCall('c1', 't', '{"x":1}'),
      toolResult('c1', 4),
    ]),
    event: (seq) => ({
      ...toolResult('c1'),
      surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
      sourceEventSeqs: [5],
      data: { ...toolResult('c1').data, message: { ...toolResult('c1').data.message, content: [{ type: 'text', text: 'trimmed' }] } },
    }),
  },
  'tool/call': {
    prefix: () => P_HEAD().concat([asstMsg([{ type: 'tool-call', id: 'c1', name: 't', arguments: '{"x":1}' }])]),
    event: (seq) => toolCall('c1', 't', '{"x":1}'),
  },
  'tool/ptc-dispatch-start': {
    prefix: () => P_TURN(),
    event: (seq) => ({
      type: 'tool/ptc-dispatch-start',
      time: T,
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:1', name: 't', arguments: { x: 1 } },
    }),
  },
  'tool/ptc-dispatch': {
    prefix: () => P_TURN().concat([{
      type: 'tool/ptc-dispatch-start',
      time: T,
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:1', name: 't', arguments: { x: 1 } },
    }]),
    event: (seq) => ({
      type: 'tool/ptc-dispatch',
      time: T,
      data: {
        rootCallId: 'c1',
        parentCallId: 'c1',
        subCallId: 'c1:1',
        name: 't',
        arguments: { x: 1 },
        isError: false,
        content: [{ type: 'text', text: 'ok' }],
      },
    }),
  },
  'request/header': {
    prefix: () => P_TURN(),
    event: (seq) => requestHeader([TOOL_DEF]),
  },
  'request/header (no tools)': {
    prefix: () => P_TURN(),
    event: (seq) => requestHeader(undefined),
  },
  'request/header (adapterDefaults)': {
    prefix: () => P_TURN(),
    event: (seq) => ({
      type: 'request/header',
      time: T,
      data: {
        header: {
          config: { provider: 'prov', model: 'mdl', reasoningEffort: 'high' },
          adapterDefaults: { reasoningEffort: true },
        },
        reason: 'series',
        startsSeries: true,
      },
    }),
  },
  'request/context': {
    prefix: () => P_TURN(),
    event: (seq) => ({ type: 'request/context', time: T, data: { provider: 'prov', model: 'mdl', contextWindow: 1000 } }),
  },
  'session/title': {
    prefix: () => [userMsg('human prompt')],
    event: (seq) => ({ type: 'session/title', time: T, data: { title: 'PROBE TITLE', messageSeqs: [0], source: { kind: 'fallback' } } }),
  },
  'session/title (user)': {
    prefix: () => [userMsg('human prompt')],
    event: (seq) => ({ type: 'session/title', time: T, data: { title: 'PINNED', messageSeqs: [], source: { kind: 'user' } } }),
  },
  'session/title-llm-request': {
    prefix: () => [userMsg('human prompt')],
    event: (seq) => ({
      type: 'session/title-llm-request',
      time: T,
      data: {
        titleProvider: 'session-title-first-prompt-llm',
        messageSeqs: [0],
        route: { provider: 'prov', model: 'mdl' },
        system: 'make a title',
        maxTokens: 4096,
        reasoningEffort: 'off',
        messages: [
          { id: 'tl-1', role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'make a title' }] },
        ],
      },
    }),
  },
  'session/end-seed': {
    prefix: () => [],
    event: (seq) => ({ type: 'session/end-seed', time: T, data: {} }),
  },
  'turn/start': { prefix: () => [], event: (seq) => turnStart(1) },
  'turn/end': {
    prefix: () => [turnStart(1)],
    event: (seq) => ({ type: 'turn/end', time: T, data: { turn: 1, reason: { kind: 'completed' } } }),
  },
  'step/start': { prefix: () => [turnStart(1)], event: (seq) => stepStart(1, 1) },
  'step/end': { prefix: () => P_TURN(), event: (seq) => ({ type: 'step/end', time: T, data: { turn: 1, step: 1 } }) },
  'todo/write': {
    prefix: () => [],
    event: (seq) => ({ type: 'todo/write', time: T, data: { todos: [{ content: 'task', status: 'pending' }] } }),
  },
  'model/selection': {
    prefix: () => [],
    event: (seq) => ({ type: 'model/selection', time: T, data: { provider: 'prov', model: 'mdl' } }),
  },
  'permission/preset': {
    prefix: () => [],
    event: (seq) => ({ type: 'permission/preset', time: T, data: { preset: 'danger-full-access' } }),
  },
  'sandbox/mode': {
    prefix: () => [],
    event: (seq) => ({ type: 'sandbox/mode', time: T, data: { mode: 'workspace-write', source: 'delegation' } }),
  },
  'agent-preset/selected': {
    prefix: () => [],
    event: (seq) => ({ type: 'agent-preset/selected', time: T, data: { agentPreset: 'cordis' } }),
  },
  'approval/asked': {
    prefix: () => [],
    event: (seq) => ({ type: 'approval/asked', time: T, data: { id: 'ap-1', toolName: 't', callId: 'c1', reason: 'escalate' } }),
  },
  'approval/decided': {
    prefix: () => [],
    event: (seq) => ({ type: 'approval/decided', time: T, data: { id: 'ap-1', outcome: 'allowed-once' } }),
  },
  'job/registered': {
    prefix: () => [],
    event: (seq) => ({
      type: 'job/registered',
      time: T,
      data: { jobId: 'j1', owner: 's1', kind: 'pwsh', label: 'ls', startedAt: T, toolCall: { callId: 'c1', rootCallId: 'c1' } },
    }),
  },
  'job/settled': {
    prefix: () => [],
    event: (seq) => ({
      type: 'job/settled',
      time: T,
      data: {
        jobId: 'j1',
        owner: 's1',
        kind: 'pwsh',
        label: 'ls',
        startedAt: T,
        toolCall: { callId: 'c1', rootCallId: 'c1' },
        finishedAt: T + 1,
        status: 'completed',
        cause: 'producer',
        producerReported: true,
        detail: 'exit code: 0',
      },
    }),
  },
  'deliverables/presented': {
    prefix: () => [],
    event: (seq) => ({ type: 'deliverables/presented', time: T, data: { turn: 1, callId: 'c1', files: [{ path: 'C:/x/y.txt', description: 'd' }] } }),
  },
  'working-directory/change': {
    prefix: () => [],
    event: (seq) => ({ type: 'working-directory/change', time: T, data: { cwd: 'C:/probe/work' } }),
  },
  'workspace/changes': { prefix: () => [], event: (seq) => ({ type: 'workspace/changes', time: T, data: { turn: 1 } }) },
  'agent/inbox/spliced': {
    prefix: () => [],
    event: (seq) => ({
      type: 'agent/inbox/spliced',
      time: T,
      data: { target: 'next-turn', start: 0, inserted: [{ id: 'i-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued' }] }] },
    }),
  },
  'command/run': {
    prefix: () => [],
    event: (seq) => ({ type: 'command/run', time: T, data: { commandId: 'cmd-1', name: 'permission', args: ' danger-full-access', source: { kind: 'user' } } }),
  },
  'command/done': {
    prefix: () => [{ type: 'command/run', time: T, data: { commandId: 'cmd-1', name: 'permission', args: ' x', source: { kind: 'user' } } }],
    event: (seq) => ({ type: 'command/done', time: T, data: { commandId: 'cmd-1', kind: 'success', text: 'preset x' } }),
  },
  'compaction/start': {
    prefix: () => P_TURN().concat([userMsg('to compact')]),
    event: (seq) => ({ type: 'compaction/start', time: T, data: { compactionId: 'cp-1', turn: 1 } }),
  },
  'compaction/summary': {
    prefix: () => P_TURN().concat([
      userMsg('to compact'),
      { type: 'compaction/start', time: T, data: { compactionId: 'cp-1', turn: 1 } },
    ]),
    event: (seq) => ({
      type: 'compaction/summary',
      time: T,
      data: {
        compactionId: 'cp-1',
        summary: [{ type: 'text', text: 'summary' }],
        rawOutput: [{ type: 'text', text: 'summary' }],
        llmStreamCall: true,
        shadowedRange: { start: 2, end: 2 },
        shadowedSeqs: [2],
        shadowedTokenCount: 10,
        provider: 'prov',
        model: 'mdl',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    }),
  },
  'compaction/end': {
    prefix: () => P_TURN().concat([
      userMsg('to compact'),
      { type: 'compaction/start', time: T, data: { compactionId: 'cp-1', turn: 1 } },
      {
        type: 'compaction/summary',
        time: T,
        data: {
          compactionId: 'cp-1',
          summary: [{ type: 'text', text: 'summary' }],
          rawOutput: [{ type: 'text', text: 'summary' }],
          shadowedRange: { start: 2, end: 2 },
          shadowedSeqs: [2],
          provider: 'prov',
          model: 'mdl',
        },
      },
    ]),
    event: (seq) => ({ type: 'compaction/end', time: T, data: { compactionId: 'cp-1', turn: 1 } }),
  },
  'compaction/prune': {
    prefix: () => [userMsg('to prune')],
    event: (seq) => ({
      type: 'compaction/prune',
      time: T,
      data: { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 5 },
    }),
  },
  'llm/retry': {
    prefix: () => P_TURN().concat([requestHeader([TOOL_DEF])]),
    event: (seq) => ({
      type: 'llm/retry',
      time: T,
      data: {
        retryId: 'r-1',
        turn: 1,
        step: 1,
        provider: 'prov',
        mode: 'normal',
        policyKey: '["normal",5,["RATE_LIMIT"]]',
        retry: 1,
        maxRetries: 5,
        delayMs: 1,
        failure: { message: 'rate limited', code: 'RATE_LIMIT' },
      },
    }),
  },
  'llm/retry-started': {
    prefix: () => P_TURN().concat([
      requestHeader([TOOL_DEF]),
      {
        type: 'llm/retry',
        time: T,
        data: {
          retryId: 'r-1',
          turn: 1,
          step: 1,
          provider: 'prov',
          mode: 'normal',
          policyKey: '["normal",5,["RATE_LIMIT"]]',
          retry: 1,
          maxRetries: 5,
          delayMs: 1,
          failure: { message: 'rate limited', code: 'RATE_LIMIT' },
        },
      },
    ]),
    event: (seq) => ({ type: 'llm/retry-started', time: T, data: { retryId: 'r-1', turn: 1, step: 1, retry: 1 } }),
  },
  'subagent/catalog': {
    prefix: () => [],
    event: (seq) => ({
      type: 'subagent/catalog',
      time: T,
      data: { version: 3, childId: 'child-1', childCreatedAt: T, mode: 'continuable', label: 'probe child', name: 'probe-child' },
    }),
  },
  'subagent/descriptor': {
    prefix: () => [],
    event: (seq) => ({
      type: 'subagent/descriptor',
      time: T,
      data: { version: 3, mode: 'continuable', provider: 'fork', label: 'probe', agentProvider: 'prov', agentModel: 'mdl' },
    }),
  },
  'subagent/model-selection-policy': {
    prefix: () => [],
    event: (seq) => ({ type: 'subagent/model-selection-policy', time: T, data: { allowedModels: [{ provider: 'prov', model: 'mdl' }] } }),
  },
  'image/offload': {
    prefix: () => [{
      type: 'user/message',
      time: T,
      surfaceOp: 'append',
      data: {
        id: 'u-img',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 100, width: 4, height: 4 } },
          { type: 'text', text: 'look' },
        ],
      },
    }],
    event: (seq) => ({ type: 'image/offload', time: T, data: { targets: [{ seq: 0, imageIndexes: [0] }] } }),
  },
  'plugin record (plugin:probe/record)': {
    prefix: () => [],
    event: (seq) => ({ type: 'plugin:probe/record', time: T, ignorable: true, data: { anything: [1, 2, 3] } }),
  },
  'unknown ignorable (assistant/live-chunk)': {
    prefix: () => [],
    event: (seq) => ({ type: 'assistant/live-chunk', time: T, ignorable: true, data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'x' } } }),
  },
  'unknown ignorable (future/unknown)': {
    prefix: () => [],
    event: (seq) => ({ type: 'future/unknown', time: T, ignorable: true, data: {} }),
  },
  'unknown required (future/required)': {
    prefix: () => [],
    event: (seq) => ({ type: 'future/required', time: T, data: { x: 1 } }),
    expect: 'must-throw',
  },
}

function buildFixture(name) {
  const fixture = FIXTURES[name]
  const prefix = fixture.prefix().map((event) => ({ ...event }))
  prefix.forEach((event, index) => {
    event.seq = index
  })
  const event = fixture.event(prefix.length)
  event.seq = prefix.length
  const log = [...prefix.map((e) => ({ ...e })), { ...event }]
  return { prefix, event, log, expect: fixture.expect ?? 'ok' }
}

// ---------------------------------------------------------------------------
// 校验链
// ---------------------------------------------------------------------------

const short = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 150 ? `${text.slice(0, 147)}…` : text
}

/**
 * 每条链 = 宿主某条校验路径的真实调用。`run(log, event)` 抛出即 THROW。
 * `note` 里写源码位置（行号来自 dsh-session 0.2.2-rc.5 / 本机安装）。
 */
const CHAINS = [
  {
    name: 'Session.create :1455 → assertSessionEventEnvelope :1157',
    run(log) {
      const session = createSession('s1', clone(log), HEADER, undefined, [imageProjection])
      return `log=${session.seq}`
    },
  },
  {
    name: 'Session.fromRestore :1473',
    run(log) {
      if (typeof S.Session?.fromRestore !== 'function' && typeof S.Session?.fromData !== 'function') return { skip: 'rc.1 无 fromRestore/fromData' }
      const session = restoreSession('s1', clone(log), HEADER, 0, [imageProjection])
      return `log=${session.seq}`
    },
  },
  {
    name: 'adoptSessionEvent :1130',
    run(log, event) {
      S.adoptSessionEvent(clone(event))
      return ''
    },
  },
  {
    name: 'snapshotSessionEvent :1153',
    run(log, event) {
      const copy = S.snapshotSessionEvent(clone(event))
      return `type=${copy.type}`
    },
  },
  {
    name: 'validateSessionEventData :243 (:118 surface)',
    run(log, event) {
      SURFACE.validateSessionEventData(clone(event), `probe ${event.type} at seq ${event.seq}`)
      return ''
    },
  },
  {
    name: 'validateSurfaceMetadata :358 (:299 surface)',
    run(log, event) {
      const op = SURFACE.validateSurfaceMetadata(clone(event))
      return `op=${typeof op === 'string' ? op : (op === undefined ? 'none' : 'replace')}`
    },
  },
  {
    name: 'foldSurface :499 (:470 surface)',
    run(log) {
      const fold = S.foldSurface(clone(log), [imageProjection])
      return `nodes=${fold.nodes.length}`
    },
  },
  {
    name: 'SurfaceManager.validateNext :538 (:506 surface)',
    run(log, event) {
      const prefix = clone(log.slice(0, -1))
      if (typeof SURFACE?.SurfaceManager !== 'function') return { skip: 'rc.1 无 SurfaceManager 导出' }
      const manager = new SURFACE.SurfaceManager(prefix, 0, [imageProjection])
      manager.validateNext(clone(event))
      return `nodes=${manager.nodes.length}`
    },
  },
  {
    name: 'Session.deriveMessages :1753',
    run(log) {
      if (typeof S.Session?.create !== 'function' && typeof S.Session?.fromData !== 'function') return { skip: 'rc.1 无 Session 构造入口' }
      const session = createSession('s1', clone(log), HEADER, undefined, [imageProjection])
      const messages = session.deriveMessages()
      return `messages=${messages.length}`
    },
  },
  {
    name: 'Session.requestHeader :1693 → foldRequestHeader :681',
    run(log) {
      if (typeof REQUEST_HEADER?.foldRequestHeader !== 'function') return { skip: 'rc.1 无 request-header 模块/导出' }
      const header = REQUEST_HEADER.foldRequestHeader(clone(log))
      return `provider=${header?.config?.provider ?? 'none'}`
    },
  },
  {
    name: 'Session.toolHistory :1724 → ToolHistoryProjection :710',
    run(log) {
      if (typeof TOOL_HISTORY?.ToolHistoryProjection !== 'function') return { skip: 'rc.1 无 tool-history 模块/导出' }
      const projection = new TOOL_HISTORY.ToolHistoryProjection()
      for (const event of clone(log)) projection.apply(event)
      const snapshot = projection.snapshot()
      return `tools=${snapshot.tools.length}`
    },
  },
  {
    name: 'ToolCallRecovery.observe :860',
    run(log) {
      const recovery = new REPAIR.ToolCallRecovery({ kind: 'interrupted' })
      for (const event of clone(log)) recovery.observe(event)
      return `pending=${recovery.results().length}`
    },
  },
  {
    name: 'interruptedTurnClosers :951',
    run(log) {
      const closers = REPAIR.interruptedTurnClosers(clone(log))
      return `closers=${closers.length}`
    },
  },
  {
    name: 'foldSessionTitle :188 (session-title)',
    run(log) {
      const title = TITLE.foldSessionTitle(clone(log))
      return `title=${JSON.stringify(title?.title ?? null)}`
    },
  },
  {
    name: 'titleProjectionDefinition.apply :121 (session-title)',
    run(log, event) {
      const state = TITLE.titleProjectionDefinition.apply(null, clone(event))
      return `state=${JSON.stringify(state ?? null)}`
    },
  },
  {
    name: 'imageOffloadProjection.project (compaction-image-offload)',
    run(log, event) {
      if (event.type !== 'image/offload') return { skip: 'not image/offload' }
      const messages = imageProjection.project(clone(event), {
        nodes: log.map((e) => e.seq),
        events: clone(log),
        baseSeq: 0,
        messages: new Map(),
      })
      return `projected=${messages.size}`
    },
  },
  {
    name: 'assertV4RowAdmission :1125 (持久化读侧逐行 admission)',
    run(log, event) {
      FORMAT_V34.assertV4RowAdmission(clone(event), KNOWN)
      return ''
    },
  },
  {
    name: 'releasedV4SessionFormatCodec.encodeEvent :1110 (持久化写侧)',
    run(log, event) {
      const encoded = FORMAT_V34.releasedV4SessionFormatCodec.encodeEvent(clone(event))
      return `keys=${Object.keys(encoded).join('|')}`
    },
  },
  {
    name: 'restoreReleasedV4Artifact :982 (持久化整段恢复)',
    run(log) {
      const artifact = { header: { ...HEADER }, inheritedEventCount: 0, events: clone(log) }
      FORMAT_V34.restoreReleasedV4Artifact(artifact, KNOWN)
      return `events=${artifact.events.length}`
    },
  },
  {
    name: 'Session.create(isSeeded) 构造器 seed 校验 :1479-1505',
    run(log) {
      // 只有以 session/end-seed{inherited:true} 收尾的前缀才算合法继承切点。
      const seed = clone(log)
      const cut = seed.length
      seed.push({ type: 'session/end-seed', seq: cut, time: T, data: { inherited: true } })
      const header = { ...HEADER, isSeeded: true }
      const session = createSession('s1', seed, header, cut, [imageProjection])
      return `inherited=${session.inheritedEventCount} log=${session.seq}`
    },
  },
]

/** 负向对照：这些事件**必须** THROW，用来证明断言的判据确实生效（不是全放过）。 */
const NEGATIVE = [
  {
    name: 'surface-eligible 缺 surfaceOp',
    build: () => [[], { type: 'user/message', seq: 0, time: T, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] } }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: '非 surface-eligible 却带 surfaceOp',
    build: () => [[], { type: 'todo/write', seq: 0, time: T, surfaceOp: 'append', data: {} }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: '未知类型未标 ignorable',
    build: () => [[], { type: 'future/required', seq: 0, time: T, data: {} }],
    chain: 'restoreReleasedV4Artifact :982 (持久化整段恢复)',
  },
  {
    name: 'envelope 多出未知字段',
    build: () => [[], { type: 'todo/write', seq: 0, time: T, data: {}, extra: 1 }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'surface 节点 0 非 system/message 覆盖',
    build: () => [
      [sysMsg(), userMsg('u')],
      {
        type: 'user/message',
        seq: 2,
        time: T,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
        data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [] },
      },
    ],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'replace 的 sourceEventSeqs 漏掉被遮蔽节点',
    build: () => [
      [sysMsg(), userMsg('u')],
      {
        type: 'user/message',
        seq: 2,
        time: T,
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [],
        data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [] },
      },
    ],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'assistant/message 携带 sourceEventSeqs',
    build: () => [
      [sysMsg()],
      {
        type: 'assistant/message',
        seq: 1,
        time: T,
        surfaceOp: 'append',
        sourceEventSeqs: [0],
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: { id: 'a', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [] },
        },
      },
    ],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'request/header 缺 provider/model',
    build: () => [[], { type: 'request/header', seq: 0, time: T, data: { header: { config: { provider: 'p' } }, reason: 'initial' } }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'request/header 缺 reason',
    build: () => [[], { type: 'request/header', seq: 0, time: T, data: { header: { config: { provider: 'p', model: 'm' } } } }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'request/header adapterDefaults 标记但 config 无对应字段',
    build: () => [[], {
      type: 'request/header',
      seq: 0,
      time: T,
      data: { header: { config: { provider: 'p', model: 'm' }, adapterDefaults: { reasoningEffort: true } }, reason: 'initial' },
    }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'developer/message 有 tool-addition 但缺 headerSeq',
    build: () => [[], {
      type: 'developer/message',
      seq: 0,
      time: T,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { id: 'd', role: 'developer', source: { kind: 'p' }, content: [{ type: 'tool-addition', toolName: 't' }] },
      },
    }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'tool/result 有 error 但 message.isError 非 true',
    build: () => [[], {
      type: 'tool/result',
      seq: 0,
      time: T,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        error: { name: 'E', code: 'C' },
        message: {
          id: 'r',
          role: 'tool',
          source: { kind: 'tool', callId: 'c' },
          toolCallId: 'c',
          isError: false,
          content: [],
        },
      },
    }],
    chain: 'Session.create :1455 → assertSessionEventEnvelope :1157',
  },
  {
    name: 'session/title 有 provider 源但 messageSeqs 为空',
    build: () => [[userMsg('u')], {
      type: 'session/title',
      seq: 1,
      time: T,
      data: { title: 'T', messageSeqs: [], source: { kind: 'fallback' } },
    }],
    chain: 'restoreReleasedV4Artifact :982 (持久化整段恢复)',
  },
]

const negativeRows = []
for (const control of NEGATIVE) {
  const [prefix, event] = control.build()
  prefix.forEach((item, index) => {
    item.seq = index
  })
  event.seq = prefix.length
  const chain = CHAINS.find((item) => item.name === control.chain)
  let result = 'NO-THROW'
  let message = '（未被拒绝 —— 判据失效！）'
  try {
    chain.run([...clone(prefix), clone(event)], clone(event))
  } catch (error) {
    result = 'THROW'
    message = short(error)
  }
  negativeRows.push({ name: control.name, chain: control.chain, result, message })
}

// ---------------------------------------------------------------------------
// 跑矩阵
// ---------------------------------------------------------------------------

const FORMS = [
  ['完整', (event) => clone(event), null],
  ['当前骨架', (event) => skeletonOf(clone(event)), 'data:{}'],
  ['候选最小', (event, log) => candidateOf(clone(event), log), 'candidate'],
]

const rows = []
for (const name of Object.keys(FIXTURES)) {
  const { prefix, event, log, expect } = buildFixture(name)
  for (const [formName, transform] of FORMS) {
    const tested = transform(event, log)
    for (const chain of CHAINS) {
      // 三种形态使用同一份被测日志的前缀，只有被测事件不同。
      const chainLog = [...prefix.map((e) => clone(e)), clone(tested)]
      let result = 'OK'
      let message = ''
      try {
        const out = chain.run(chainLog, clone(tested))
        message = out && typeof out === 'object' && out.skip !== undefined ? `SKIP ${out.skip}` : String(out ?? '')
        if (message.startsWith('SKIP')) result = 'SKIP'
      } catch (error) {
        result = 'THROW'
        message = short(error)
      }
      rows.push({ type: name, form: formName, chain: chain.name, result, message, expect })
    }
  }
}

// ---------------------------------------------------------------------------
// 其余已知事件类型（自动遍历 KNOWN_SESSION_EVENT_TYPES 里没被显式覆盖的）
// ---------------------------------------------------------------------------

const coveredTypes = new Set(
  Object.keys(FIXTURES).map((name) => name.replace(/ \((?:replace|no tool change|tool-call|no tools|user)\)$/u, '')),
)
const sweepRows = []
for (const type of [...KNOWN].sort()) {
  if (coveredTypes.has(type)) continue
  const base = { type, seq: 0, time: T, data: {} }
  if (SURFACE.isSurfaceEligibleType(type)) base.surfaceOp = 'append'
  const log = [clone(base)]
  for (const [formName, transform] of FORMS) {
    const tested = transform(base, log)
    for (const chain of CHAINS) {
      let result = 'OK'
      let message = ''
      try {
        const out = chain.run([clone(tested)], clone(tested))
        message = out && typeof out === 'object' && out.skip !== undefined ? `SKIP ${out.skip}` : String(out ?? '')
        if (message.startsWith('SKIP')) result = 'SKIP'
      } catch (error) {
        result = 'THROW'
        message = short(error)
      }
      sweepRows.push({ type: `swEEP ${type}`, form: formName, chain: chain.name, result, message, expect: 'ok' })
    }
  }
}

// ---------------------------------------------------------------------------
// 必要性扫描：从「候选最小骨架」里逐个删字段，看是否有校验链 THROW。
// 有 THROW ⇒ 该字段是必须保留的；无 THROW ⇒ 该字段对本探针覆盖的链可丢。
// ---------------------------------------------------------------------------

/** 收集一个 JSON 值的所有叶子路径（含数组元素与对象键）。 */
function leafPaths(value, prefix = [], out = []) {
  if (value === null || typeof value !== 'object') {
    out.push(prefix)
    return out
  }
  if (Array.isArray(value)) {
    if (value.length === 0) out.push(prefix)
    else value.forEach((item, index) => leafPaths(item, [...prefix, index], out))
    return out
  }
  const keys = Object.keys(value)
  if (keys.length === 0) out.push(prefix)
  for (const key of keys) leafPaths(value[key], [...prefix, key], out)
  return out
}

/** 删除一条路径（父容器为空时保留空容器本身，避免误伤结构）。 */
function deletePath(root, path) {
  if (path.length === 0) return
  let node = root
  for (const key of path.slice(0, -1)) {
    if (node === null || typeof node !== 'object') return
    node = node[key]
  }
  const last = path.at(-1)
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node) && typeof last === 'number') node.splice(last, 1)
  else delete node[last]
}

const runAllChains = (prefix, tested) => {
  const failures = []
  for (const chain of CHAINS) {
    const chainLog = [...prefix.map((e) => clone(e)), clone(tested)]
    try {
      const out = chain.run(chainLog, clone(tested))
      if (out && typeof out === 'object' && out.skip !== undefined) continue
    } catch (error) {
      failures.push({ chain: chain.name, message: short(error) })
    }
  }
  return failures
}

const necessity = []
for (const name of Object.keys(FIXTURES)) {
  const { prefix, event, log, expect } = buildFixture(name)
  if (expect !== 'ok') continue
  const candidate = candidateOf(clone(event), log)
  const paths = [
    ['type'],
    ['time'],
    ['seq'],
    ['surfaceOp'],
    ['sourceEventSeqs'],
    ...leafPaths(candidate.data, ['data']),
  ]
  for (const path of paths) {
    const mutated = clone(candidate)
    if (path.length === 1 && (path[0] === 'surfaceOp' || path[0] === 'sourceEventSeqs' || path[0] === 'type')) {
      delete mutated[path[0]]
    } else if (path.length === 1 && (path[0] === 'seq' || path[0] === 'time')) {
      delete mutated[path[0]]
    } else if (path[0] === 'data') {
      deletePath(mutated.data, path.slice(1))
      if (path.length === 1) delete mutated.data
    }
    const failures = runAllChains(prefix, mutated)
    necessity.push({
      type: name,
      path: path.join('.'),
      required: failures.length > 0,
      chain: failures[0]?.chain ?? '',
      message: failures[0]?.message ?? '',
    })
  }
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

const pad = (text, width) => String(text).padEnd(width)
const printRows = (list) => {
  for (const row of list) {
    if (ONLY_THROWS && row.result === 'OK') continue
    if (ONLY_THROWS && row.result === 'SKIP') continue
    console.log(`${pad(row.type, 38)} | ${pad(row.form, 8)} | ${pad(row.result, 5)} | ${row.chain} | ${row.message}`)
  }
}

console.log(`host modules: ${HOST_DIR}`)
console.log(`known event types: ${KNOWN.size}   chains: ${CHAINS.length}   fixtures: ${Object.keys(FIXTURES).length}`)
console.log('')
console.log('=== 逐类型 × 形态 × 校验链 ===')
console.log(`${pad('事件类型', 38)} | ${pad('形态', 8)} | ${pad('结果', 5)} | 校验函数 | 错误/返回值`)
printRows(rows)
console.log('')
console.log('=== 其余已知事件类型：data:{} 是否可为空（form=当前骨架 即 data:{}） ===')
printRows(sweepRows)
console.log('')

// 每种类型在「候选最小」形态下的 data 字面量
console.log('=== 候选最小骨架定义（按类型） ===')
const definitions = new Map()
for (const name of Object.keys(FIXTURES)) {
  const { event, log } = buildFixture(name)
  const candidate = candidateOf(clone(event), log)
  definitions.set(name, candidate)
  console.log(`${name}`)
  console.log(`  ${JSON.stringify(candidate)}`)
}
console.log('')
console.log('=== 必要性扫描：从候选最小骨架逐字段删除后是否破坏校验链 ===')
console.log('（required=YES 表示删掉该字段后有校验链 THROW，即必须保留）')
for (const name of Object.keys(FIXTURES)) {
  const rowsForType = necessity.filter((row) => row.type === name)
  if (rowsForType.length === 0) continue
  console.log(`${name}`)
  for (const row of rowsForType) {
    const flag = row.required ? 'YES ' : 'no  '
    const detail = row.required ? `${row.chain} | ${row.message}` : '（本探针覆盖的链不读取该字段）'
    console.log(`  ${flag} ${pad(row.path, 34)} ${detail}`)
  }
}
console.log('')
console.log('=== 负向对照：这些事件必须被拒绝（证明判据生效） ===')
for (const row of negativeRows) {
  console.log(`${pad(row.result, 9)} | ${pad(row.name, 46)} | ${row.chain} | ${row.message}`)
}
console.log('')

console.log('=== 断言 ===')

const candidateRows = rows.filter((row) => row.form === '候选最小')
const candidateThrows = candidateRows.filter((row) => row.result === 'THROW' && row.expect === 'ok')
const skeletonThrows = rows.filter((row) => row.form === '当前骨架' && row.result === 'THROW')
const fullThrows = rows.filter((row) => row.form === '完整' && row.result === 'THROW' && row.expect === 'ok')
const candidateSweepThrows = sweepRows.filter((row) => row.form === '候选最小' && row.result === 'THROW')

const report = (label, list) => {
  console.log(`${label}: ${list.length}`)
  for (const row of list) console.log(`  - ${row.type} | ${row.chain} | ${row.message}`)
}
report('完整形态 THROW（应为 0，否则 fixture/上下文不合法）', fullThrows)
report('当前骨架 THROW（预期大量）', skeletonThrows)
report('候选最小 THROW（应为 0）', candidateThrows)
report('其余已知类型 候选最小 THROW（应为 0）', candidateSweepThrows)

const ok = candidateThrows.length === 0 && candidateSweepThrows.length === 0
console.log('')
console.log(`RESULT: ${ok ? 'PASS (候选最小骨架通过全部校验链)' : 'FAIL'}`)
process.exitCode = ok ? 0 : 1
