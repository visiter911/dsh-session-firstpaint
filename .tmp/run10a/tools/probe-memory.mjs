#!/usr/bin/env node
/**
 * tools/probe-memory.mjs — 骨架事件的常驻内存实测（A/B/C 三组）。
 *
 *     node --expose-gc tools/probe-memory.mjs
 *     node --expose-gc tools/probe-memory.mjs --session a84d0598 --events 50000
 *     node --expose-gc tools/probe-memory.mjs --json > memory.json
 *
 * 退出码：0 = 三组测量完成、B 组红线通过、候选骨架通过宿主断言；
 *         1 = 测量失败 / B 组判定随时间上涨 / 候选骨架过不了宿主断言。
 *
 * ## 这个探针测什么（以及为什么不是压缩比）
 *
 * 用户的验收红线不是压缩率，而是 **常驻内存不随真实会话大小持续上涨**。
 * `session.log` 是宿主（`@deepseek-ai/dsh-session`）强制的稠密数组，骨架只把
 * 每槽位的**堆**占用做小：它是 O(n) 带小常数，不是 O(1)。所以本探针只报
 * **实测斜率**（B/event）和**重扩行为**，不写「零增长」这类措辞。
 *
 * ## 测量方法（关键：为什么必须流式）
 *
 * 第一版把「解码整份日志 → 建骨架 → 丢掉原始池」当作骨架的堆占用，结果量出
 * 5276 B/event（比完整事件还大）。这是**方法错误**：`heapUsed` 在
 * 「原始池还被局部变量持有」时包含整份原始事件，骨架那一次测到的是
 * 「原始池 + 骨架」而不是骨架本身。
 *
 * 正确做法是**流式**：解压一帧 → 解析 → 立刻转骨架 → 丢弃解析结果。
 * 这样堆上永远只驻留「已经建好的骨架」，与真实窗口化时
 * `log[i] = shrinkEvent(log[i])` 的驻留形态一致（完整事件被逐条替换掉）。
 *
 * 每次测量都做多轮、取**最小值**：GC 后的残留垃圾只会抬高读数，
 * 最小值是最接近「真实驻留」的估计。
 *
 * ## A 组：三种形态的 B/event
 *
 * | 形态 | 定义 |
 * |---|---|
 * | `full` | 完整事件（对照基线） |
 * | `current` | 0.5.6 现状 `shrinkEvent()`：`type/seq/time` + 可选 `surfaceOp/sourceEventSeqs/ignorable` + `data:{headerSeq}` 或共享空 `data` |
 * | `candidate` | 候选最小骨架：额外保留 `message.id/role/source/content:[]`，assistant 加 `turn/step/stream:[]` |
 *
 * 候选形态的字段定义**没有 `VALIDATORS.md` 可对齐**（该文件当时尚未产出），
 * 因此直接反推自宿主断言，并用宿主自己的 `adoptSessionEvent()` 验证：
 *
 *   `dsh-session/src/index.ts:337 assertMessageEventShape()`
 *     - `message.id` 非空字符串；`message.role` === 该事件类型的固定角色
 *     - `message.source` 是带非空 `kind` 的对象；`message.content` 是数组
 *     - `tool/result` 另要求 `message.toolCallId === message.source.callId`
 *     - `developer/message` 的 tool-addition 块要求 `data.headerSeq` 存在
 *   `dsh-session/src/index.ts:287 assertAssistantSettlementShape()`
 *     - `assistant/message` / `assistant/attempt` 需要 `turn`/`step` 安全整数、
 *       `stream` 是数组
 *   `dsh-session/src/surface.ts:166 validateSessionEventData()`
 *     - `request/header` 必须有 `data.header` 对象
 *     - `developer/message` 的 `headerSeq` 必须**恰好**在有 tool-addition 时出现
 *
 * 最后一条决定了候选形态的一个反直觉约束：**content 清空后必须同时丢掉
 * `headerSeq`**，否则「有 headerSeq 但没有 tool-addition」会被宿主判为非法。
 *
 * ## B 组：是否随时间重扩（用户红线）
 *
 * 用真实（或合成）≥47,000 条会话建**真** `Session`，窗口化一次，然后：
 *   1. 记窗口化后的基线；
 *   2. 连续 append 100 条新事件 → gc → 记增量（**活跃增长**斜率）；
 *   3. `prepare → 用（整段回填 + derive）→ 丢弃` 重复 3 轮，每轮 gc 后记残留。
 *
 * 断言：第 3 轮残留 ≈ 0（不得累加）。
 *
 * ## C 组：`st.ranges` 累积
 *
 * `MAX_RANGES=2` / `WIDE_MAX_RANGES=32` / `RANGE_CHUNK=4000`。造一次整段回填
 * （`snapshotEvents(0, N)`，N 落在尾部窗起点之前），量 `st.ranges` 的段数/
 * 条数/MB，再跑 10 次普通读看是否收缩，最后打一次**未被覆盖**的空洞读。
 *
 * ## 数据来源标注
 *
 * 优先用 `~/.dsh/sessions/**` 下的真实 `session.v4.jsonl.zstd`（zstd 多帧，
 * 逐帧解压）；真实事件必须先通过宿主 `Session.create()` 才算数。否则退回
 * 合成事件。每组的数字都标注来源。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

// ==================== 参数 ====================

const argv = process.argv.slice(2)

/**
 * 取 `--name value` / `--name=value` 参数。
 * @param {string} name - 参数名（不含 `--`）。
 * @param {string} fallback - 缺省值。
 * @returns {string} 值。
 */
function argValue(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index !== -1 && argv[index + 1] !== undefined) return argv[index + 1]
  const hitting = argv.find(item => item.startsWith(`--${name}=`))
  if (hitting !== undefined) return hitting.slice(name.length + 3)
  return fallback
}

const WANT_JSON = argv.includes('--json')
/** A 组统计用的样本量（真实会话可能少于这个数，那就用全部）。 */
const PROBE_EVENTS = Math.max(1000, Number.parseInt(argValue('events', '200000'), 10) || 200_000)
/** 每次测量的重复轮数（取最小值）。 */
const PASSES = Math.max(2, Number.parseInt(argValue('passes', '3'), 10) || 3)
/** 与 profile 一致：`windowEvents: 2000`。 */
const WINDOW_EVENTS = Number.parseInt(argValue('window', '2000'), 10) || 2000
const B_ROUNDS = 3
const B_APPEND = 100
/** B 组红线：第 3 轮残留超过这个数就判「随时间上涨」。 */
const B_FAIL_BYTES = 16 * 1024 * 1024
/** C 组整段回填的目标上限（不超过尾部窗起点）。 */
const C_WIDE_TO = 40_000
/** 诊断行留档上限（防止 diag 自己变成测量噪声）。 */
const DIAG_LIMIT = 400

const MB = 1024 * 1024

// ==================== 宿主模块解析 ====================

/**
 * 解析宿主 `@deepseek-ai` 安装目录。
 *
 * 必须交给 `pathToFileURL()` 处理空格：手写 `%20` 会被二次编码成 `%2520`
 * 而解析失败（实测）。
 *
 * @returns {string} `…/node_modules/@deepseek-ai` 绝对路径。
 */
function hostModulesDir() {
  if (process.env.DSH_PROBE_HOST_DIR !== undefined && process.env.DSH_PROBE_HOST_DIR !== '') {
    return process.env.DSH_PROBE_HOST_DIR
  }
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}

const HOST_MODULES = hostModulesDir()
const PLUGIN_LIB = new URL('../lib/', import.meta.url)

/**
 * 导入宿主管包的入口。
 * @param {string} relative - 相对 `@deepseek-ai` 的路径。
 * @returns {Promise<object>} 模块命名空间。
 */
async function importHost(relative) {
  return import(pathToFileURL(join(HOST_MODULES, relative)).href)
}

// ==================== 输出 ====================

/**
 * 打印一行。
 * @param {string} text - 文本。
 */
function say(text = '') {
  console.log(text)
}

/**
 * 打印等宽表格。
 * @param {string[]} headers - 表头。
 * @param {(string|number)[][]} rows - 行。
 */
function table(headers, rows) {
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...rows.map(row => String(row[index] ?? '').length),
  ))
  /** 渲染一行。 */
  const render = row => row.map((cell, index) => String(cell ?? '').padEnd(widths[index])).join('  ')
  say(render(headers))
  say(widths.map(width => '-'.repeat(width)).join('  '))
  for (const row of rows) say(render(row))
}

/** 字节 → MB 字符串。 */
function mb(bytes) {
  return `${(bytes / MB).toFixed(1)} MB`
}

/** 数字 → 定点字符串。 */
function fixed(value, digits = 1) {
  return Number(value).toFixed(digits)
}

// ==================== 内存原语 ====================

if (typeof global.gc !== 'function') {
  console.error('本探针需要 --expose-gc：node --expose-gc tools/probe-memory.mjs')
  process.exit(1)
}

/** 强制回收（三次，覆盖新生代与老生代）。 */
function collect() {
  for (let index = 0; index < 3; index += 1) global.gc()
}

/**
 * 取回收稳定后的 heapUsed：多次采样取最小值。
 *
 * 最小值比平均值更接近「仍驻留的对象」——GC 后残留的未回收垃圾只会抬高
 * 读数。
 *
 * @returns {number} 字节。
 */
function settledHeap() {
  let min = Number.POSITIVE_INFINITY
  for (let index = 0; index < 5; index += 1) {
    collect()
    const value = process.memoryUsage().heapUsed
    if (value < min) min = value
  }
  return min
}

/**
 * 释放一个可能被冻结的数组引用。
 *
 * 宿主 `Session.snapshotEvents()` 返回 `Object.freeze(...)`，对它写 `length`
 * 会抛 `TypeError: Cannot assign to read only property 'length'`。这里统一
 * 处理：可写就清空（立刻断掉元素引用），冻结就什么也不做——调用方把变量
 * 置 null 即可让整份数组可回收。
 *
 * @param {unknown[]|null|undefined} value - 待释放的数组。
 * @returns {null} 恒为 null，方便写成 `x = releaseArray(x)`。
 */
function releaseArray(value) {
  if (Array.isArray(value) && !Object.isFrozen(value)) {
    try {
      value.length = 0
    } catch {
      // 不可写就算了，交给 GC。
    }
  }
  return null
}

// ==================== 会话日志 ====================

/**
 * 列出真实会话日志，按文件大小降序。
 *
 * @param {string} root - `~/.dsh/sessions`。
 * @returns {{ id: string, path: string, size: number }[]} 候选。
 */
function findSessionLogs(root) {
  const out = []
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const workspaceDir = join(root, workspace.name)
    let entries
    try {
      entries = readdirSync(workspaceDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = join(workspaceDir, entry.name, 'session.v4.jsonl.zstd')
      try {
        const stat = statSync(path)
        if (stat.isFile() && stat.size > 0) out.push({ id: entry.name, path, size: stat.size })
      } catch {
        // 该 workspace 下没有这个会话。
      }
    }
  }
  return out.sort((left, right) => right.size - left.size)
}

/**
 * 逐帧解压会话日志，对每条事件调用 `onEvent`（不保留事件）。
 *
 * @param {string} path - 日志路径。
 * @param {Function} scanZstdFrames - 帧边界扫描器。
 * @param {(event: object, lineBytes: number) => void} onEvent - 回调。
 * @returns {{ events: number, jsonBytes: number, frames: number, fileBytes: number }} 统计。
 */
function scanSession(path, scanZstdFrames, onEvent) {
  const buffer = readFileSync(path)
  const frames = scanZstdFrames(buffer)
  let events = 0
  let jsonBytes = 0
  for (const frame of frames) {
    let plain
    try {
      plain = zstdDecompressSync(buffer.subarray(frame.start, frame.end))
    } catch {
      continue
    }
    const text = plain.toString('utf8')
    let cursor = 0
    while (cursor < text.length) {
      let newline = text.indexOf('\n', cursor)
      if (newline === -1) newline = text.length
      if (newline > cursor) {
        const line = text.slice(cursor, newline)
        cursor = newline + 1
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        // header 行没有 seq。
        if (parsed === null || typeof parsed !== 'object' || parsed.seq === undefined) continue
        const lineBytes = Buffer.byteLength(line, 'utf8')
        events += 1
        jsonBytes += lineBytes
        onEvent(parsed, lineBytes)
        continue
      }
      cursor = newline + 1
    }
  }
  return { events, jsonBytes, frames: frames.length, fileBytes: buffer.length }
}

/**
 * 解码全部事件到数组（只用于 B/C 建会话，不能用于 A 组测量）。
 *
 * @param {string} path - 日志路径。
 * @param {Function} scanZstdFrames - 帧扫描器。
 * @param {number} limit - 最多取多少条。
 * @returns {object[]} 事件。
 */
function decodeSession(path, scanZstdFrames, limit = Number.POSITIVE_INFINITY) {
  const events = []
  scanSession(path, scanZstdFrames, event => {
    if (events.length < limit) events.push(event)
  })
  return events
}

// ==================== 骨架形态 ====================

/** 与 `lib/windowed-log.js` / `lib/slim-events.js` 共享的 Symbol.for 键。 */
const SKELETON = Symbol.for('dsh.sessionFirstpaint.windowSkeleton')
const SLIMMED_EVENT = Symbol.for('dsh.sessionFirstpaint.slimmedEvent')

/** 共享空 data（0.5.6 的 `EMPTY_DATA`）。 */
const EMPTY_DATA = Object.freeze({})
/** 候选骨架共享的空 content / stream 数组。 */
const EMPTY_LIST = Object.freeze([])
/** 宿主的「消息类」surface 事件类型。 */
const MESSAGE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/**
 * 打骨架标记（非枚举全局 Symbol，与插件一致）。
 * @param {object} event - 骨架。
 * @returns {object} 同一对象。
 */
function markSkeleton(event) {
  Object.defineProperty(event, SKELETON, { value: true, enumerable: false, configurable: false, writable: false })
  return event
}

/**
 * 公共信封字段（两种骨架共用）。
 * @param {object} event - 原始事件。
 * @returns {object} 半成品骨架。
 */
function envelope(event) {
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  return out
}

/**
 * 0.5.6 `shrinkEvent()` 的等价实现（逐条对照 `lib/windowed-log.js:678`）。
 *
 * @param {object} event - 原始事件。
 * @returns {object} 骨架。
 */
function currentSkeleton(event) {
  if (event === null || typeof event !== 'object') return event
  const out = envelope(event)
  const headerSeq = event.data?.headerSeq
  out.data = typeof headerSeq === 'number' ? { headerSeq } : EMPTY_DATA
  if (event[SLIMMED_EVENT] === true) {
    Object.defineProperty(out, SLIMMED_EVENT, { value: true, enumerable: false, configurable: false, writable: false })
  }
  return markSkeleton(out)
}

/**
 * 候选最小骨架：保留宿主消息断言需要的最小字段。
 *
 * 字段依据见文件头「A 组」的断言清单。几个反直觉点：
 *
 * 1. **`content` 清空后必须同时丢掉 `headerSeq`** —— `validateSessionEventData`
 *    要求 `developer/message` 的 `headerSeq` 恰好出现在有 tool-addition 块时；
 *    块被清空却留着 `headerSeq` 会被判非法。
 * 2. `tool/result` 必须同时留 `message.toolCallId`，断言要求它等于
 *    `message.source.callId`。
 * 3. `source` 直接**引用原对象**（已深冻结，零拷贝）；`content`/`stream` 用
 *    共享空数组。这是最小实现下最省的形态，但它比 0.5.6 多留住了一整棵
 *    `source` 对象 + 唯一 `id`/`toolCallId` 字符串——见 A 组实测。
 *
 * @param {object} event - 原始事件。
 * @returns {object} 骨架。
 */
function candidateSkeleton(event) {
  if (event === null || typeof event !== 'object') return event
  const out = envelope(event)
  const data = event.data
  const headerSeq = typeof data?.headerSeq === 'number' ? data.headerSeq : undefined

  if (MESSAGE_TYPES.has(event.type)) {
    const message = event.type === 'user/message' ? data : data?.message
    if (message !== null && typeof message === 'object' && typeof message.id === 'string') {
      const kept = { id: message.id, role: message.role, source: message.source, content: EMPTY_LIST }
      if (event.type === 'tool/result') kept.toolCallId = message.toolCallId
      if (event.type === 'user/message') {
        out.data = kept
      } else {
        const wrapper = { message: kept }
        if (event.type === 'assistant/message') {
          wrapper.turn = data.turn
          wrapper.step = data.step
          wrapper.stream = EMPTY_LIST
        }
        // developer/message：content 已清空 ⇒ 不得留 headerSeq（见上面第 1 点）。
        out.data = wrapper
      }
      return markSkeleton(out)
    }
  }

  if (event.type === 'assistant/attempt' && data !== null && typeof data === 'object') {
    out.data = { turn: data.turn, step: data.step, stream: EMPTY_LIST }
  } else {
    out.data = headerSeq !== undefined ? { headerSeq } : EMPTY_DATA
  }
  return markSkeleton(out)
}

/**
 * 候选骨架的「节省版」变体：把 `message.source` 按内容池化共享。
 *
 * 只作为 A 组的诊断对照，用来证明候选形态多出来的成本几乎全在 `source`
 * 对象图上——**不是**建议方案（池化要求对 source 内容做键，会引入自己的
 * 一致性与内存风险）。
 *
 * @param {object} event - 原始事件。
 * @returns {object} 骨架。
 */
const SOURCE_POOL = new Map()
function pooledSource(source) {
  if (source === null || typeof source !== 'object') return source
  // callId 类 source 每条唯一，不池化。
  if (source.callId !== undefined) return source
  const key = `${source.kind}|${source.provider ?? ''}|${source.model ?? ''}`
  let hit = SOURCE_POOL.get(key)
  if (hit === undefined) {
    hit = Object.freeze({ ...source })
    SOURCE_POOL.set(key, hit)
  }
  return hit
}
function pooledCandidateSkeleton(event) {
  if (event === null || typeof event !== 'object') return event
  const out = envelope(event)
  const data = event.data
  if (MESSAGE_TYPES.has(event.type)) {
    const message = event.type === 'user/message' ? data : data?.message
    if (message !== null && typeof message === 'object' && typeof message.id === 'string') {
      const kept = { id: message.id, role: message.role, source: pooledSource(message.source), content: EMPTY_LIST }
      if (event.type === 'tool/result') kept.toolCallId = message.toolCallId
      if (event.type === 'user/message') {
        out.data = kept
      } else {
        const wrapper = { message: kept }
        if (event.type === 'assistant/message') {
          wrapper.turn = data.turn
          wrapper.step = data.step
          wrapper.stream = EMPTY_LIST
        }
        out.data = wrapper
      }
      return markSkeleton(out)
    }
  }
  const headerSeq = typeof data?.headerSeq === 'number' ? data.headerSeq : undefined
  out.data = headerSeq !== undefined ? { headerSeq } : EMPTY_DATA
  return markSkeleton(out)
}

// ==================== 合成事件 ====================

/** 合成正文填充长度（让单条 JSON 接近真实量级）。 */
const FILLER = 'x'.repeat(120)

/**
 * 造一条宿主能接受的合成事件。
 *
 * @param {number} seq - 事件序号。
 * @param {object} plan - 形态说明。
 * @returns {object} 事件。
 */
function synthEvent(seq, plan) {
  const { type } = plan
  switch (type) {
    case 'system/message':
      return { type, seq, time: 1, surfaceOp: 'append', data: { message: { id: `sys-${seq}`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: `system ${FILLER}` }] } } }
    case 'user/message':
      return { type, seq, time: 2, surfaceOp: 'append', data: { id: `u-${seq}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: `user ${FILLER}` }] } }
    case 'assistant/message':
      return { type, seq, time: 3, surfaceOp: 'append', data: { turn: plan.turn, step: plan.step, usage: { inputTokens: 10, outputTokens: 20 }, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: `stream ${FILLER}` } }], message: { id: `a-${seq}`, role: 'assistant', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1-flash' }, content: [{ type: 'text', text: `assistant ${FILLER}` }] } } }
    case 'tool/result':
      return { type, seq, time: 4, surfaceOp: 'append', data: { turn: plan.turn, step: plan.step, message: { id: `r-${seq}`, role: 'tool', toolCallId: `call-${seq}`, source: { kind: 'tool', callId: `call-${seq}` }, content: [{ type: 'text', text: `result ${FILLER}` }] } } }
    case 'request/header':
      return { type, seq, time: 5, data: { reason: 'initial', header: { config: { provider: 'deepseek', model: 'deepseek-v4.1-flash' }, tools: [{ name: plan.toolName, description: 'desc', parameters: { type: 'object' } }] } } }
    case 'developer/message':
      return { type, seq, time: 6, surfaceOp: 'append', data: { headerSeq: plan.headerSeq, message: { id: `d-${seq}`, role: 'developer', source: { kind: 'developer' }, content: [{ type: 'tool-addition', toolName: plan.toolName }] } } }
    case 'tool/call':
      return { type, seq, time: 7, data: { turn: plan.turn, step: plan.step, callId: `call-${seq}`, name: 'probe', arguments: { pad: FILLER } } }
    case 'turn/start':
      return { type, seq, time: 8, data: { turn: plan.turn } }
    case 'turn/end':
      return { type, seq, time: 9, data: { turn: plan.turn, reason: { kind: 'completed' } } }
    case 'step/start':
      return { type, seq, time: 10, data: { turn: plan.turn, step: plan.step } }
    case 'step/end':
      return { type, seq, time: 11, data: { turn: plan.turn, step: plan.step } }
    default:
      throw new Error(`synthEvent: 未知类型 ${type}`)
  }
}

/**
 * 造一段宿主能接受的连续事件流（seq 从 0 起、surface 契约合法）。
 *
 * @param {number} count - 目标事件数。
 * @returns {object[]} 事件。
 */
function synthStream(count) {
  const out = []
  let seq = 0
  let turn = 0
  let step = 0
  const push = plan => { out.push(synthEvent(seq, plan)); seq += 1 }
  push({ type: 'system/message' })
  while (out.length < count) {
    turn += 1
    push({ type: 'request/header', toolName: `tool-${turn}` })
    const headerSeq = seq - 1
    push({ type: 'developer/message', headerSeq, toolName: `tool-${turn}` })
    push({ type: 'turn/start', turn })
    step += 1
    push({ type: 'step/start', turn, step })
    push({ type: 'user/message' })
    push({ type: 'assistant/message', turn, step })
    push({ type: 'tool/call', turn, step })
    push({ type: 'tool/result', turn, step })
    push({ type: 'step/end', turn, step })
    if (out.length >= count) break
    push({ type: 'turn/end', turn })
  }
  return out.slice(0, count)
}

// ==================== 会话对象 ====================

/**
 * 读插件挂在 Session 上的窗口状态。
 *
 * `STATE` 是模块私有 `Symbol('…windowState')`（没有 `Symbol.for`），
 * 只能按 description 在自有 Symbol 里找。
 *
 * @param {object} session - Session 实例。
 * @returns {object|undefined} 状态。
 */
function windowState(session) {
  const key = Object.getOwnPropertySymbols(session).find(symbol => symbol.description === 'dsh.sessionFirstpaint.windowState')
  return key === undefined ? undefined : session[key]
}

/**
 * 统计上翻窗段数与事件数。
 *
 * @param {object} state - 窗口状态。
 * @returns {{ ranges: number, events: number, wide: number, declaredBytes: number }} 统计。
 */
function rangeStats(state) {
  let events = 0
  let wide = 0
  let declaredBytes = 0
  for (const range of state.ranges) {
    events += range.events.length
    if (range.wide === true) wide += 1
    if (typeof range.bytes === 'number') declaredBytes += range.bytes
  }
  return { ranges: state.ranges.length, events, wide, declaredBytes }
}

/**
 * 造一个能被 `installWindowedLog` 包装的假 SessionStore。
 *
 * 只实现 `prepare`：`Session.create(id, seed)`。这与宿主
 * `SessionStore.prepare()` 的非 restore 路径是同一个构造器、同一套 seed 校验；
 * 差别只在于不写模块私有的 `attachments`，于是会话仍是「独立 Session」
 * （允许 append），正好是测量需要的形态。
 *
 * @param {object} Session - 宿主 Session 类。
 * @param {() => object[]} seedFactory - 每次 prepare 的 seed。
 * @returns {Function} 可传入 `installWindowedLog` 的 sessions 对象。
 */
function makeProbeStore(Session, seedFactory) {
  return class ProbeStore {
    constructor() {
      this.counter = 0
    }

    prepare(id) {
      const sessionId = id ?? `probe-${++this.counter}`
      return Session.create(sessionId, seedFactory())
    }
  }
}

// ==================== A 组 ====================

/**
 * 流式测量一种骨架形态的 B/event。
 *
 * 解压一帧 → 解析 → 立刻转骨架 → 丢弃解析结果，堆上只驻留骨架。
 *
 * @param {object} options - 参数。
 * @param {string|undefined} options.path - 真实日志路径（有则用真实）。
 * @param {Function} options.scanZstdFrames - 帧扫描器。
 * @param {Function} options.build - 单条事件 → 骨架。
 * @returns {{ per: number, count: number, bytes: number }} 结果。
 */
function measureSkeletonPass({ path, scanZstdFrames, build }) {
  collect()
  const before = settledHeap()
  let count = 0
  let held
  if (path !== undefined) {
    held = []
    scanSession(path, scanZstdFrames, event => {
      held.push(build(event))
      count += 1
    })
  } else {
    held = synthStream(PROBE_EVENTS).map(build)
    count = held.length
  }
  collect()
  const after = settledHeap()
  const bytes = after - before
  // 丢掉骨架，避免污染下一次测量。
  held = releaseArray(held)
  collect()
  return { per: bytes / count, count, bytes }
}

/**
 * 流式测量完整事件的 B/event（对照基线）。
 *
 * @param {object} options - 参数。
 * @param {string|undefined} options.path - 真实日志路径。
 * @param {Function} options.scanZstdFrames - 帧扫描器。
 * @returns {{ per: number, count: number, bytes: number, jsonPerEvent: number }} 结果。
 */
function measureFullPass({ path, scanZstdFrames }) {
  collect()
  const before = settledHeap()
  let count = 0
  let jsonBytes = 0
  let held
  if (path !== undefined) {
    held = []
    scanSession(path, scanZstdFrames, (event, lineBytes) => {
      held.push(event)
      count += 1
      jsonBytes += lineBytes
    })
  } else {
    held = synthStream(PROBE_EVENTS)
    count = held.length
    for (const event of held) jsonBytes += Buffer.byteLength(JSON.stringify(event), 'utf8')
  }
  collect()
  const after = settledHeap()
  const bytes = after - before
  held = releaseArray(held)
  collect()
  return { per: bytes / count, count, bytes, jsonPerEvent: jsonBytes / count }
}

/**
 * 多次测量取最小值（更接近真实驻留）。
 *
 * @param {Function} pass - 一次测量。
 * @returns {{ per: number, count: number, bytes: number, jsonPerEvent: number, all: number[] }} 最好的一次 + 全部读数。
 */
function bestOf(pass) {
  let best
  const all = []
  for (let index = 0; index < PASSES; index += 1) {
    const result = pass()
    all.push(result.per)
    if (best === undefined || result.per < best.per) best = result
  }
  return { ...best, all }
}

/**
 * A 组：三种形态的 B/event。
 *
 * @param {object} options - 参数。
 * @param {string|undefined} options.path - 真实日志路径（undefined = 合成）。
 * @param {Function} options.scanZstdFrames - 帧扫描器。
 * @param {string} options.source - 来源标注。
 * @returns {object} 结果。
 */
function probeA({ path, scanZstdFrames, source }) {
  say('============================================================')
  say('A. 单条骨架的真实堆占用（heapUsed 差值，含对象头/属性槽）')
  say(`   来源 ${source}${path === undefined ? '' : `（${path.split(/[\\/]/).slice(-2)[0]}）`}`)
  say(`   方法：流式解压→转骨架→丢弃原始事件；${PASSES} 轮取最小值`)
  say('============================================================')

  const full = bestOf(() => measureFullPass({ path, scanZstdFrames }))
  say(`   样本量 ${full.count.toLocaleString('en-US')} 条`)
  say('')
  const current = bestOf(() => measureSkeletonPass({ path, scanZstdFrames, build: currentSkeleton }))
  const candidate = bestOf(() => measureSkeletonPass({ path, scanZstdFrames, build: candidateSkeleton }))
  const pooled = bestOf(() => measureSkeletonPass({ path, scanZstdFrames, build: pooledCandidateSkeleton }))

  say('   形态                      B/event   100k       1M        相对 full   各轮读数')
  say('   ------------------------  --------  ---------  ---------  ---------  ----------------')
  /** 渲染一行。 */
  const row = (label, stat) => {
    const ratio = `${(stat.per / full.per * 100).toFixed(2)}%`
    say(`   ${label.padEnd(24)}  ${fixed(stat.per).padStart(8)}  ${mb(stat.per * 100_000).padStart(9)}  ${mb(stat.per * 1_000_000).padStart(9)}  ${ratio.padStart(9)}  ${stat.all.map(v => v.toFixed(0)).join(', ')}`)
  }
  row('full (baseline)', full)
  row('current 0.5.6', current)
  row('candidate minimal', candidate)
  row('candidate + pooled src', pooled)

  say('')
  say(`   单条 JSON（同批样本实测）：${fixed(full.jsonPerEvent)} B/event`)
  say(`   骨架 JSON 换算（0.5.6 官方口径 78 B/event）—— 上表是**堆**，不是 JSON`)
  say('')
  say(`   ★ 候选最小骨架比 0.5.6 现状**更贵**：${fixed(candidate.per)} vs ${fixed(current.per)} B/event`
    + `（+${fixed((candidate.per - current.per) / current.per * 100, 1)}%）。`)
  say('     原因：它把 `message.source`（对象图）以及每条唯一的 `message.id`/')
  say('     `toolCallId` 字符串留在堆上；0.5.6 的骨架一条消息字段都不留。')
  say(`     把 source 按内容池化后回落到 ${fixed(pooled.per)} B/event，仍比现状贵 `
    + `${fixed((pooled.per - current.per) / current.per * 100, 1)}%——因为 id 字符串无法池化。`)
  say('     结论：**保留消息字段的骨架在堆上是一笔净亏**，除非它能换掉别处更大的开销。')

  return { full, current, candidate, pooled, source, count: full.count }
}

/**
 * A2：候选骨架对宿主断言的通过率。
 *
 * @param {Function} adoptSessionEvent - 宿主 `adoptSessionEvent`。
 * @param {object[]} sample - 真实事件样本（可为空）。
 * @param {string|undefined} path - 真实日志路径。
 * @param {Function} scanZstdFrames - 帧扫描器。
 * @returns {object} 结果。
 */
function probeA2({ adoptSessionEvent, path, scanZstdFrames }) {
  say('')
  say('A2. 候选骨架对宿主断言的通过率（宿主 adoptSessionEvent）')
  const pool = []
  if (path !== undefined) {
    scanSession(path, scanZstdFrames, event => { if (pool.length < 4000) pool.push(event) })
  }
  for (const event of synthStream(60)) pool.push(event)

  /** 校验一种形态。 */
  const verify = build => {
    let checked = 0
    let passed = 0
    const failures = new Map()
    /** 单条校验。 */
    const one = event => {
      checked += 1
      let skeleton
      try {
        skeleton = build(event)
      } catch (error) {
        failures.set(event.type, String(error.message ?? error).slice(0, 120))
        return
      }
      try {
        adoptSessionEvent(skeleton)
        passed += 1
      } catch (error) {
        if (!failures.has(event.type)) failures.set(event.type, String(error.message ?? error).slice(0, 160))
      }
    }
    for (const event of pool) one(event)
    return { checked, passed, failures }
  }

  const current = verify(currentSkeleton)
  const candidate = verify(candidateSkeleton)
  const rows = [
    ['current 0.5.6', `${current.passed}/${current.checked}`, `${(current.passed / current.checked * 100).toFixed(2)}%`],
    ['candidate minimal', `${candidate.passed}/${candidate.checked}`, `${(candidate.passed / candidate.checked * 100).toFixed(2)}%`],
  ]
  table(['form', 'passed', 'rate'], rows)
  const report = result => {
    if (result.failures.size === 0) {
      say('     无失败类型')
      return
    }
    for (const [type, error] of result.failures) say(`     × ${type}: ${error}`)
  }
  say('   current 失败类型：')
  report(current)
  say('   candidate 失败类型：')
  report(candidate)
  say('')
  say('   注：`request/header` 的骨架必然失败——宿主 `validateSessionEventData`')
  say('   要求它带完整 `data.header`。0.5.6 的骨架同样丢掉该字段，所以这一条')
  say('   对两种形态都是「结构上不可能通过」，不是候选方案的退步。')
  return { current, candidate, poolSize: pool.length }
}

// ==================== B 组 ====================

/**
 * 开一个会话并用一下（整段回填 + derive），返回纯数字，不泄漏引用。
 *
 * 放在独立函数里，确保 `session` 在函数返回后立刻可回收——否则
 * `st.ranges` 会一直挂在调用者的局部变量上，量出来的「残留」是假泄漏。
 *
 * @param {object} store - 假 store 实例。
 * @param {string} id - 会话 id。
 * @param {boolean} wide - 是否做整段回填。
 * @returns {{ ranges: number, rangeEvents: number, nodes: number, derived: number, start: number, total: number }} 统计。
 */
function openAndUse(store, id, wide) {
  const session = store.prepare(id)
  const state = windowState(session)
  let nodes = 0
  let derived = 0
  try {
    // 起点必须非 0：`from === 0 && to > start` 是快速路径，不做区间回填。
    if (wide && state !== undefined && state.start > 1001) {
      session.snapshotEvents(1000, Math.min(state.start, C_WIDE_TO))
    }
    nodes = session.surface.nodes.length
    derived = session.deriveMessages().length
  } catch {
    // 「用一下」失败不该中断测量。
  }
  const stats = state === undefined ? { ranges: 0, events: 0, wide: 0 } : rangeStats(state)
  return {
    ranges: stats.ranges,
    rangeEvents: stats.events,
    wideRanges: stats.wide,
    nodes,
    derived,
    start: state?.start ?? 0,
    total: state?.total ?? 0,
  }
}

/**
 * B 组：窗口化后是否随「打开次数」重扩。
 *
 * @param {object} options - 参数。
 * @param {object} options.Session - 宿主 Session。
 * @param {object[]|undefined} options.realEvents - 真实事件（建会话用）。
 * @param {object|undefined} options.realSession - 真实会话 {id, path}。
 * @param {Function} options.rangeRead - 区间读取。
 * @param {Function} options.installWindowedLog - 安装器。
 * @param {string} options.source - 来源标注。
 * @returns {object} 结果。
 */
function probeB({ Session, realEvents, realSession, rangeRead, installWindowedLog, source }) {
  say('')
  say('============================================================')
  say('B. 随时间是否重扩（用户红线）')
  say('============================================================')

  let stream
  let sessionId
  let origin
  if (realEvents !== undefined && realEvents.length >= 47_000) {
    stream = realEvents
    sessionId = realSession.id
    origin = `real ${realEvents.length.toLocaleString('en-US')} events`
  } else {
    stream = synthStream(50_000)
    sessionId = 'probe-synthetic-50k'
    origin = `synthetic ${stream.length.toLocaleString('en-US')} events`
  }
  say(`   会话：${origin}（${source}）id=${sessionId}`)
  say(`   窗口：windowEvents=${WINDOW_EVENTS}；append 段 ${B_APPEND} 条；重复 ${B_ROUNDS} 轮`)

  const diag = []
  /** 收集诊断行。 */
  const note = line => { if (diag.length < DIAG_LIMIT) diag.push(line) }

  const Store = makeProbeStore(Session, () => stream)
  const store = new Store()
  const handle = installWindowedLog({ sessions: store, windowEvents: WINDOW_EVENTS, enabled: true, rangeRead, diag: note })

  try {
    // 热身：确认窗口化真的生效。
    const warm = openAndUse(store, sessionId, false)
    if (warm.total === 0) {
      say('   × 窗口化没有生效（MIN_EVENTS 门槛 3000 或预热失败），B 组无法判定')
      return { failed: true, reason: 'windowing-not-applied' }
    }
    say(`   窗口化生效：total=${warm.total} start=${warm.start} 尾部窗=${warm.total - warm.start}`
      + ` surface.nodes=${warm.nodes}`)

    // 基线：seed 池在场、没有任何会话存活。
    collect()
    const baseline = settledHeap()
    say(`   基线 heapUsed（gc 后，含 seed 池 ${mb(Buffer.byteLength('x') * 0 + stream.length * 0)}${stream.length} 条）：${mb(baseline)}`)

    // ---- 1. 首次 prepare + 使用 ----
    say('')
    say('   [1] 单次 open → 使用 → 丢弃')
    collect()
    const firstBase = settledHeap()
    const firstUse = openAndUse(store, sessionId, true)
    collect()
    const duringFirst = settledHeap() - firstBase
    say(`       使用中：+${mb(duringFirst)}（ranges=${firstUse.ranges}/${firstUse.rangeEvents}，derive=${firstUse.derived} 条）`)
    collect()
    const afterFirst = settledHeap() - firstBase
    say(`       丢弃后残留：+${mb(afterFirst)}（应 ≈0；非 0 说明有对象被外部持有）`)

    // ---- 2. 连续 append 100 条 ----
    say('')
    say('   [2] 已窗口化会话上连续 append 新事件')
    collect()
    const appendBase = settledHeap()
    let appendMs = 0
    {
      const live = store.prepare(sessionId)
      const state = windowState(live)
      const logBefore = live.log.length
      collect()
      const beforeAppend = settledHeap()
      const startedAt = Date.now()
      for (let index = 0; index < B_APPEND; index += 1) {
        live.append('turn/start', { turn: 900_000 + index })
      }
      appendMs = Date.now() - startedAt
      collect()
      const afterAppend = settledHeap()
      const delta = afterAppend - beforeAppend
      say(`       +${B_APPEND} 条：+${mb(delta)}（${fixed(delta / B_APPEND)} B/条，${appendMs} ms）`)
      say(`       log ${logBefore} → ${live.log.length}；窗口状态 start=${state?.start} 不变（窗口化只在 prepare 时应用一次）`)
      say('       注意：新 append 的事件**始终是完整事件**，不会被再次骨架化。')
      live.log = releaseArray(live.log)
    }
    collect()
    const afterAppendDrop = settledHeap() - appendBase
    say(`       丢弃该会话后残留：+${mb(afterAppendDrop)}`)

    // ---- 3. 多轮 open → 用 → 丢弃 ----
    say('')
    say(`   [3] open →（整段回填 + derive）→ 丢弃，重复 ${B_ROUNDS} 轮`)
    const rounds = []
    for (let round = 1; round <= B_ROUNDS; round += 1) {
      collect()
      const roundBase = settledHeap()
      const statsBefore = typeof handle.stats === 'function' ? handle.stats() : {}
      const used = openAndUse(store, sessionId, true)
      collect()
      const during = settledHeap() - roundBase
      const statsAfter = typeof handle.stats === 'function' ? handle.stats() : {}
      collect()
      const residual = settledHeap() - roundBase
      const reloads = (statsAfter.reloads ?? 0) - (statsBefore.reloads ?? 0)
      const wideReleased = (statsAfter.wideReleased ?? 0) - (statsBefore.wideReleased ?? 0)
      rounds.push({
        round,
        during,
        residual,
        ranges: used.ranges,
        rangeEvents: used.rangeEvents,
        wideRanges: used.wideRanges,
        reloads,
        wideReleased,
      })
      say(`       第 ${round} 轮：使用中 +${mb(during)}  ·  丢弃后残留 +${mb(residual)}`
        + `  (ranges=${used.ranges}/${used.rangeEvents}, wide=${used.wideRanges},`
        + ` 区间读=${reloads}, 自报释放wide=${wideReleased})`)
    }

    const firstResidual = rounds[0].residual
    const lastResidual = rounds.at(-1).residual
    const growth = lastResidual - firstResidual
    const rising = lastResidual > B_FAIL_BYTES
    say('')
    if (rising) {
      say(`   × 判定：**随时间上涨** — 第 ${B_ROUNDS} 轮丢弃后仍残留 ${mb(lastResidual)}`
        + `（阈值 ${mb(B_FAIL_BYTES)}），轮间增长 ${mb(growth)}`)
      say('     定位候选：')
      say('       · `st.ranges`：宽回填的 4000 条/段真身挂在会话上（会话丢弃即释放）')
      say('       · `Session.eventsSnapshot`：`snapshotEvents()` 缓存的一份冻结副本（append 时置 undefined）')
      say('       · `createRangeReader` 闭包里的 `pathCache` / `indexCache`（LRU=4）：')
      say('         跨会话存活，每个 FrameIndex 持有整份 file Buffer（external）与帧表（heap）')
    } else {
      say(`   √ 判定：**没有随「打开次数」重扩** — 第 ${B_ROUNDS} 轮丢弃后残留 ${mb(lastResidual)}`
        + `（阈值 ${mb(B_FAIL_BYTES)}），轮间变化 ${mb(growth)}`)
    }

    const rangeReads = diag.filter(line => line.startsWith('RANGE ') || line.startsWith('RANGE-')).length
    say(`       区间读取次数（diag）：${rangeReads}；诊断留档 ${diag.length} 行`)

    return {
      failed: false,
      rising,
      origin,
      source,
      total: warm.total,
      start: warm.start,
      baseline,
      duringFirst,
      afterFirst,
      appendBytes: rounds.length === 0 ? 0 : undefined,
      appendMs,
      rounds,
      lastResidual,
      growth,
      rangeReads,
    }
  } finally {
    try { handle.stop() } catch { /* 已停 */ }
  }
}

// ==================== C 组 ====================

/**
 * C 组：`st.ranges` 累积与回收。
 *
 * @param {object} options - 参数。
 * @param {object} options.Session - 宿主 Session。
 * @param {object[]} options.stream - seed 事件。
 * @param {string} options.sessionId - 会话 id。
 * @param {Function} options.rangeRead - 区间读取。
 * @param {Function} options.installWindowedLog - 安装器。
 * @param {string} options.source - 来源标注。
 * @returns {object} 结果。
 */
function probeC({ Session, stream, sessionId, rangeRead, installWindowedLog, source }) {
  say('')
  say('============================================================')
  say('C. st.ranges 累积与回收')
  say('============================================================')
  const diag = []
  /** 收集诊断行。 */
  const note = line => { if (diag.length < DIAG_LIMIT) diag.push(line) }

  // 峰值采样：整段回填是**同步**的，调用期间没有机会插入采样点。但每次
  // `rangeRead` 回调都发生在 `rangeStore` 之后，正好是「段已装入」的时刻。
  // 所以把 rangeRead 包一层，在回调里读 st.ranges 求峰值。
  /** 当前会话的窗口状态（prepare 后赋值）。 */
  let stateRef
  /** 回填过程中的段峰值。 */
  const peak = { ranges: 0, events: 0, samples: 0 }
  /** 带峰值采样的区间读取。 */
  const samplingRangeRead = (session, from, to) => {
    const events = rangeRead(session, from, to)
    if (stateRef !== undefined) {
      const stats = rangeStats(stateRef)
      peak.samples += 1
      if (stats.ranges > peak.ranges) { peak.ranges = stats.ranges; peak.events = stats.events }
    }
    return events
  }

  const Store = makeProbeStore(Session, () => stream)
  const store = new Store()
  const handle = installWindowedLog({
    sessions: store,
    windowEvents: WINDOW_EVENTS,
    enabled: true,
    rangeRead: samplingRangeRead,
    diag: note,
  })

  try {
    const session = store.prepare(sessionId)
    const state = windowState(session)
    stateRef = state
    if (state === undefined) {
      say('   × 窗口化没有生效，C 组无法测量')
      session.log = releaseArray(session.log)
      return { failed: true }
    }
    // 段字节预算（新实现挂在状态上；旧实现没有）。
    const budget = typeof state.rangesBudget === 'number' ? state.rangesBudget : undefined
    say(`   会话：${source} total=${state.total} 尾部窗起点 start=${state.start}`)
    say(`   段预算：rangesBudget=${budget === undefined ? '未定义（旧实现）' : mb(budget)}`)

    collect()
    const base = settledHeap()
    say(`   基线（窗口化后、ranges 为空）：${mb(base)}  ranges=${state.ranges.length}`)

    // ---- 场景 1：整段回填（snapshotEvents 覆盖窗口外）----
    //
    // 注意：`from === 0 && to > start` 在现实现里是**快速路径**——直接返回
    // 骨架数组，完全不做区间回填。要真正触发回填必须请求一个**非 0 起点**
    // 且落在窗口外的区间。
    //
    // 回填过程中的段由 `rangeStore` 逐轮加入，新实现会打 `wide: true` 并在
    // `finally` 里 `releaseRanges(st, true)` 全部释放。因此「调用结束后剩
    // 几段」会恒为 0——那**不是**峰值。峰值靠插件自己的计数器
    // （`stats().reloads` / `rangeEvicted` / `wideReleased`）与堆读数交叉确认。
    const wideTo = Math.min(state.start, C_WIDE_TO)
    say('')
    say(`   [1] 整段回填：snapshotEvents(1000, ${wideTo})（起点非 0 才会走回填路径）`)
    const statsBefore = typeof handle.stats === 'function' ? handle.stats() : {}
    const fillStarted = Date.now()
    let wide
    try {
      wide = session.snapshotEvents(1000, wideTo)
    } catch (error) {
      say(`       × 调用失败：${String(error).slice(0, 160)}`)
      wide = []
    }
    const fillMs = Date.now() - fillStarted
    const statsAfter = typeof handle.stats === 'function' ? handle.stats() : {}
    const reloads = (statsAfter.reloads ?? 0) - (statsBefore.reloads ?? 0)
    const wideReleased = (statsAfter.wideReleased ?? 0) - (statsBefore.wideReleased ?? 0)
    const evicted = (statsAfter.rangeEvicted ?? 0) - (statsBefore.rangeEvicted ?? 0)
    const returnedCount = wide.length
    collect()
    const afterFill = settledHeap() - base
    const filled = rangeStats(state)
    say(`       → 返回 ${returnedCount} 条，${fillMs} ms；区间读取 ${reloads} 次`)
    say(`       回填**过程中**的段峰值（在每次 rangeRead 回调里采样 ${peak.samples} 次）：`
      + `**${peak.ranges} 段 / ${peak.events.toLocaleString('en-US')} 条**`)
    say(`       st.ranges（调用结束后）：**${filled.ranges} 段 / ${filled.events.toLocaleString('en-US')} 条**`
      + ` / wide=${filled.wide}`)
    say(`       堆增量：调用结束后 +${mb(afterFill)}（含返回值 ${returnedCount} 条）`)
    if (wideReleased > 0) say(`       → 插件自报释放了 ${wideReleased} 个 wide 段（finally 收缩生效）`)
    if (evicted > 0) say(`       → 插件自报按段数/字节上限淘汰了 ${evicted} 段`)
    wide = releaseArray(wide)

    // ---- 场景 2：10 次普通读（eventAt，走 holeRead → rangeStore 默认上限）----
    say('')
    for (let index = 0; index < 10; index += 1) session.eventAt(1000 + index * 7)
    collect()
    const afterHits = rangeStats(state)
    const afterHitsBytes = settledHeap() - base
    say(`   [2] 10 次 eventAt（命中已回填区间）：ranges=${afterHits.ranges}/${afterHits.events}`
      + `  wide=${afterHits.wide}  +${mb(afterHitsBytes)}`)

    // ---- 场景 3：一次未覆盖的空洞读（验证 MAX_RANGES 是否把它挤掉）----
    const uncovered = Math.max(1, Math.min(state.start - 1, wideTo + 5000))
    const beforeHole = rangeStats(state)
    session.eventAt(uncovered)
    collect()
    const afterHole = rangeStats(state)
    const afterHoleBytes = settledHeap() - base
    const collapsed = afterHole.ranges < beforeHole.ranges
    say(`   [3] 1 次**未覆盖**空洞读 eventAt(${uncovered})：`
      + ` ${beforeHole.ranges}/${beforeHole.events} → ${afterHole.ranges}/${afterHole.events}`
      + `  wide=${beforeHole.wide}→${afterHole.wide}  +${mb(afterHoleBytes)}`)
    if (collapsed) {
      say(`       → 段数下降，MAX_RANGES 生效：${beforeHole.events - afterHole.events} 条真身被释放`)
    } else {
      say('       → 段数未下降（空洞读没挤掉任何段）')
    }

    // ---- 场景 4：整段请求是否在返回后自己释放 wide 段 ----
    say('')
    const beforeWide = rangeStats(state)
    let wideAgain = session.snapshotEvents(1, wideTo)
    collect()
    const afterWide = rangeStats(state)
    const afterWideBytes = settledHeap() - base
    const wideAgainCount = wideAgain.length
    say(`   [4] 再一次整段回填 snapshotEvents(1, ${wideTo})：返回 ${wideAgainCount} 条`)
    say(`       调用期间宽段数：${beforeWide.wide} → 调用后 ${afterWide.wide}（段数 ${afterWide.ranges}/${afterWide.events}）`)
    say(`       说明：${afterWide.wide === 0
      ? '整段回填的段在返回前已被 finally 释放（常驻不涨）'
      : `仍有 ${afterWide.wide} 个 wide 段残留`}  +${mb(afterWideBytes)}`)
    wideAgain = releaseArray(wideAgain)

    // ---- 判定 ----
    let verdict
    if (afterWide.wide === 0 && afterWide.events <= afterHole.events) {
      verdict = '**会收缩**：整段回填的段标 wide 并在调用返回前释放，驻留不随历史规模上涨'
    } else if (collapsed) {
      verdict = '**会收缩**：宽回填被 MAX_RANGES 挤掉（段数下降）'
    } else {
      verdict = '**不收缩**：宽回填段留在 st.ranges 直到会话销毁'
    }
    say('')
    say(`   结论：回填后 ${verdict}`)
    say(`   数量级：回填过程中段峰值 ${peak.ranges} 段 / ${peak.events.toLocaleString('en-US')} 条真身`
      + `（RANGE_CHUNK=4000 ⇒ 至多 WIDE_MAX_RANGES 段同时驻留）；`
      + `调用结束后 st.ranges 驻留 ${afterWide.ranges} 段 / ${afterWide.events} 条`)
    say(`   堆读数（重要）：+${mb(afterFill)} 是**调用结束后**的净值，此时返回值`
      + `（${returnedCount.toLocaleString('en-US')} 条数组）仍在堆上——它是本次调用的结果，`
      + `不是缓存；调用方丢弃后即回收。段缓存本身的增量看「调用后 st.ranges」。`)
    say(`   第二次回填后净值 +${mb(afterWideBytes)}（返回值 ${wideAgainCount.toLocaleString('en-US')} 条仍在堆上）`)

    session.log = releaseArray(session.log)
    collect()
    const afterDrop = settledHeap() - base
    say(`   会话丢弃后残留：+${mb(afterDrop)}`)

    return {
      failed: false,
      wideTo,
      budget,
      peakRanges: peak.ranges,
      peakEvents: peak.events,
      peakSamples: peak.samples,
      fillRanges: filled.ranges,
      fillEvents: filled.events,
      fillWide: filled.wide,
      fillBytes: afterFill,
      fillMs,
      reloads,
      wideReleased,
      evicted,
      afterHitsRanges: afterHits.ranges,
      afterHitsEvents: afterHits.events,
      afterHoleRanges: afterHole.ranges,
      afterHoleEvents: afterHole.events,
      afterWideRanges: afterWide.ranges,
      afterWideEvents: afterWide.events,
      afterWideWide: afterWide.wide,
      afterWideBytes,
      collapsed,
      verdict,
      afterDrop,
      source,
    }
  } finally {
    try { handle.stop() } catch { /* 已停 */ }
  }
}

// ==================== 主流程 ====================

let Session
let adoptSessionEvent
let installWindowedLog
let createRangeReader
let scanZstdFrames

try {
  const hostSession = await importHost('dsh-session/lib/index.js')
  Session = hostSession.Session
  adoptSessionEvent = hostSession.adoptSessionEvent
  const windowed = await import(new URL('windowed-log.js', PLUGIN_LIB).href)
  installWindowedLog = windowed.installWindowedLog
  const reader = await import(new URL('range-reader.js', PLUGIN_LIB).href)
  createRangeReader = reader.createRangeReader
  scanZstdFrames = reader.scanZstdFrames
} catch (error) {
  console.error(`无法加载宿主/插件模块：${String(error)}`)
  console.error(`宿主目录解析为：${HOST_MODULES}`)
  console.error('可用 DSH_PROBE_HOST_DIR 指定 …/node_modules/@deepseek-ai')
  process.exit(1)
}

say(`宿主 @deepseek-ai：${HOST_MODULES}`)
say(`node ${process.version}  进程上限 ${fixed(process.memoryUsage().heapTotal / MB)} MB（已用 heap）`)

// 记录被测量代码的指纹：lib/ 是与其它 agent 共享的工作区，测量必须可追溯到
// 具体实现版本，否则数字无法复现。
try {
  const libFiles = ['windowed-log.js', 'range-reader.js', 'slim-events.js']
  const parts = []
  for (const name of libFiles) {
    const url = new URL(name, PLUGIN_LIB)
    const stat = statSync(fileURLToPath(url))
    const text = readFileSync(url, 'utf8')
    // 抓关键常量，方便对照「测量时 WIDE_MAX_RANGES 是多少」。
    const grab = pattern => (text.match(pattern)?.[1] ?? '?')
    parts.push({
      file: name,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      maxRanges: grab(/const MAX_RANGES = (\d+)/u),
      wideMaxRanges: grab(/const WIDE_MAX_RANGES = (\d+)/u),
      rangeChunk: grab(/const RANGE_CHUNK = (\d+)/u),
      rangesBudget: grab(/const MAX_RANGES_BYTES = ([^\n]+)/u),
      hasReleaseRanges: /function releaseRanges/u.test(text),
    })
  }
  say('被测代码指纹：')
  for (const item of parts) {
    const knobs = item.maxRanges === '?'
      ? ''
      : `  MAX_RANGES=${item.maxRanges} WIDE_MAX_RANGES=${item.wideMaxRanges}`
        + ` RANGE_CHUNK=${item.rangeChunk} 段预算=${item.rangesBudget} releaseRanges=${item.hasReleaseRanges}`
    say(`   ${item.file.padEnd(18)} ${String(item.bytes).padStart(7)} B  mtime=${item.mtime}${knobs}`)
  }
  globalThis.__codeFingerprint = parts
} catch (error) {
  say(`被测代码指纹读取失败（不影响测量）：${String(error).slice(0, 120)}`)
}

const sessionsRoot = process.env.DSH_PROBE_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')
const candidates = findSessionLogs(sessionsRoot)
const wanted = argValue('session', '')
const chosen = wanted === ''
  ? candidates[0]
  : (candidates.find(item => item.id.includes(wanted)) ?? candidates[0])

/** A 组用的真实路径（只有在通过宿主校验时才启用）。 */
let aPath
/** B/C 用的真实事件。 */
let realEvents
let realSession
let sourceLabel = 'synthetic'

if (chosen !== undefined) {
  say(`真实会话候选：${chosen.id}（${fixed(chosen.size / MB)} MB zstd）`)
  try {
    const events = decodeSession(chosen.path, scanZstdFrames, 4000)
    Session.create('probe-validate', events)
    aPath = chosen.path
    sourceLabel = 'real'
    say(`   → 通过宿主 Session.create 校验，A 组使用真实事件`)
  } catch (error) {
    say(`   → 未通过宿主校验，A 组退回合成事件：${String(error).slice(0, 200)}`)
  }
} else {
  say(`未在 ${sessionsRoot} 找到真实会话，全部使用合成事件`)
}
if (sourceLabel === 'synthetic') say('A 组来源：合成事件（非真实会话，量级作参考）')

// ---- A ----
const aResult = probeA({ path: aPath, scanZstdFrames, source: sourceLabel })

// ---- A2 ----
const a2Result = probeA2({ adoptSessionEvent, path: aPath, scanZstdFrames })

// ---- 准备 B/C 的真实会话 ----
if (chosen !== undefined && sourceLabel === 'real') {
  try {
    const events = decodeSession(chosen.path, scanZstdFrames)
    if (events.length >= 3000) {
      Session.create('probe-real-check', events.slice(0, 2000))
      realEvents = events
      realSession = { id: chosen.id, path: chosen.path }
      say('')
      say(`B/C 会话：真实 ${realEvents.length.toLocaleString('en-US')} 条（${chosen.id}）`)
    }
  } catch (error) {
    say(`B/C 真实会话不可用，退回合成：${String(error).slice(0, 200)}`)
  }
}

const readerDiag = []
const realRangeRead = createRangeReader({
  sessionsRoot,
  diag: line => { if (readerDiag.length < DIAG_LIMIT) readerDiag.push(line) },
})
/** 合成回退的区间读取：直接切片（模拟按区间回盘）。 */
const synthRangeRead = (_session, from, to) => synthStream(50_000).slice(from, to)

const bcReal = realSession !== undefined
const rangeRead = bcReal ? realRangeRead : synthRangeRead
const bcSource = bcReal ? `real ${realEvents.length} events` : 'synthetic 50000 events'

// ---- B ----
const bResult = probeB({
  Session,
  realEvents,
  realSession,
  rangeRead,
  installWindowedLog,
  source: bcSource,
})

// ---- C ----
const cStream = bcReal ? realEvents : synthStream(50_000)
const cSessionId = bcReal ? realSession.id : 'probe-synthetic-50k'
const cResult = probeC({
  Session,
  stream: cStream,
  sessionId: cSessionId,
  rangeRead,
  installWindowedLog,
  source: bcSource,
})

// ==================== 汇总 ====================

say('')
say('============================================================')
say('换算表（按 A 组实测 B/event 线性外推；骨架是 O(n) 小常数，不是 O(1)）')
say('============================================================')
table(
  ['form', 'B/event', '10k', '100k', '1M'],
  [
    ['full (baseline)', fixed(aResult.full.per), mb(aResult.full.per * 10_000), mb(aResult.full.per * 100_000), mb(aResult.full.per * 1_000_000)],
    ['current 0.5.6', fixed(aResult.current.per), mb(aResult.current.per * 10_000), mb(aResult.current.per * 100_000), mb(aResult.current.per * 1_000_000)],
    ['candidate minimal', fixed(aResult.candidate.per), mb(aResult.candidate.per * 10_000), mb(aResult.candidate.per * 100_000), mb(aResult.candidate.per * 1_000_000)],
    ['candidate + pooled src', fixed(aResult.pooled.per), mb(aResult.pooled.per * 10_000), mb(aResult.pooled.per * 100_000), mb(aResult.pooled.per * 1_000_000)],
  ],
)
say('')
say('   注 1：这是 `session.log` 单会话的驻留量，不含 range-reader 的帧索引与')
say('         file Buffer（`indexCache` LRU=4；一个 72 MB 会话的帧表约数 MB 堆 +')
say('         整份 Buffer 走 external，见 C 组）。')
say('   注 2：`full` 一列是「完整事件全部驻留」的对照，不是可达状态——')
say('         窗口化后只有尾部窗（windowEvents=2000）是完整事件。')

const summary = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  source: { a: aResult.source, bc: bcSource, session: chosen?.id ?? null },
  a: {
    count: aResult.count,
    full: aResult.full.per,
    current: aResult.current.per,
    candidate: aResult.candidate.per,
    pooled: aResult.pooled.per,
    passes: PASSES,
  },
  a2: {
    current: { passed: a2Result.current.passed, checked: a2Result.current.checked },
    candidate: { passed: a2Result.candidate.passed, checked: a2Result.candidate.checked },
  },
  b: bResult,
  c: cResult,
}
summary.pass = bResult.rising !== true && bResult.failed !== true

if (WANT_JSON) {
  say('')
  say('---- JSON ----')
  say(JSON.stringify(summary, null, 2))
}

// ==================== 判定 ====================

say('')
say('============================================================')
say('判定')
say('============================================================')
say(`   A. B/event：full ${fixed(aResult.full.per)} → current ${fixed(aResult.current.per)}`
  + ` → candidate ${fixed(aResult.candidate.per)}`)
say(`      候选比现状 ${aResult.candidate.per > aResult.current.per ? '**更贵**' : '更省'}`
  + `（${fixed((aResult.candidate.per - aResult.current.per) / aResult.current.per * 100, 1)}%）`)
say(`   A2. 候选宿主断言 ${a2Result.candidate.passed}/${a2Result.candidate.checked}`
  + `（现状 ${a2Result.current.passed}/${a2Result.current.checked}）`)
if (bResult.failed !== true) {
  say(`   B. 随时间是否上涨：${bResult.rising ? '**上涨**' : '未观察到随打开次数累加'}`
    + `（第 ${B_ROUNDS} 轮丢弃后 +${fixed(bResult.lastResidual / MB)} MB）`)
} else {
  say('   B. 无法判定（窗口化未生效）')
}
if (cResult.failed !== true) {
  const shrinks = cResult.afterWideWide === 0
  say(`   C. 回填后是否永不收缩：${shrinks ? '**否**（wide 段在返回前释放）' : (cResult.collapsed ? '**否**（被 MAX_RANGES 挤掉）' : '**是**（驻留到会话销毁）')}`)
  say(`      回填中段峰值 ${cResult.peakRanges} 段 / ${cResult.peakEvents} 条；`
    + `调用后残留 ${cResult.afterWideRanges} 段 / ${cResult.afterWideEvents} 条 / ${fixed(cResult.afterWideBytes / MB)} MB`)
} else {
  say('   C. 无法判定（窗口化未生效）')
}

const failed = []
if (bResult.failed === true) failed.push('B 组窗口化未生效')
if (bResult.rising === true) failed.push(`B 组判定随时间上涨：${fixed(bResult.lastResidual / MB)} MB > ${fixed(B_FAIL_BYTES / MB)} MB`)
if (a2Result.candidate.passed !== a2Result.candidate.checked) {
  const blocked = [...a2Result.candidate.failures.keys()]
  // request/header 结构上不可能通过，两种形态都一样；只对其它类型要求全通过。
  const other = blocked.filter(type => type !== 'request/header')
  if (other.length > 0) failed.push(`候选骨架未通过宿主断言：${other.join(', ')}`)
}
if (cResult.failed === true) failed.push('C 组窗口化未生效')

say('')
if (failed.length === 0) {
  say('全部测量完成，exit 0')
  process.exit(0)
}
for (const reason of failed) say(`   × ${reason}`)
process.exit(1)

