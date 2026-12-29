/**
 * 离线自测。
 *
 * 两部分：
 *   1. `follow` 包装（用假的 ctx / SessionController，不碰真实会话）
 *   2. **窗口化骨架的宿主契约**（0.5.7）—— import **真宿主模块**，不 mock。
 *      这一部分专门守 0.5.6 那次线上崩溃：`data:{}` 骨架让
 *      `foldSessionTitle` / `snapshotSessionEvent` / `Session.create(seed)` /
 *      `foldSurface` 全部抛错。
 *
 * 运行：node test.mjs
 */

import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { constants, zstdCompressSync } from 'node:zlib'

// rc.1/rc.2 兼容构造：rc.2 用 Session.create；rc.1 没有 create，正确入口是 Session.fromData。
function makeCompatSession(SessionCtor, id, seed = [], meta = {}, inheritedEventCount = 0, projections = []) {
  if (typeof SessionCtor?.create === 'function') return SessionCtor.create(id, seed, meta, inheritedEventCount, projections)
  const events = (seed ?? []).map((event) => structuredClone(event))
  const data = {
    header: { ...meta, id },
    inheritedEventCount,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    eventAt(seq) { return events[seq] },
    readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    append(batch) { events.push(...batch) },
    getState(key) {
      const headerEvent = [...events].reverse().find((event) => event?.type === 'request/header')
      const contextEvent = [...events].reverse().find((event) => event?.type === 'request/context')
      if (key === 'requestHeader') return { value: headerEvent?.data?.header ?? null, meta: {} }
      if (key === 'requestContext') return { value: contextEvent?.data ?? null, meta: {} }
      if (key === 'toolHistory') {
        const tools = headerEvent?.data?.header?.tools ?? []
        const ids = tools.map((_, index) => index)
        return { value: { pool: tools, active: ids, available: tools.map((tool) => tool.name), history: { tools: ids, updates: [] }, declared: {} }, meta: {} }
      }
      return undefined
    },
  }
  return SessionCtor.fromData(data, { mode: 'create', projections })
}

// ==========================================================================
// 子进程 worker 分支（`--mem-worker <n>`）——必须留在**主测试流程之前**
//
// 硬指标那一节必须在**全新进程**里量 heap：同进程里上一轮 `Session.create`
// 的深拷贝/冻结产物还没被 GC 回收，量下一个 n 时 `base` 被抬高、`resident`
// 被压小（实测 100k 只报 0.49 MB，斜率变成负数）。
//
// 这个 worker 以前是 `tools/mem-worker.mjs`，但 `tools/` **不进发布包** ——
// 干净 clone 上 `node --expose-gc test.mjs` 会在这里挂 5 项（3 个 n 各一条
// + 单调递增 + 斜率有限，斜率还会算成 NaN）。所以 worker 改成**跑 test.mjs
// 自己**：命中 `--mem-worker` 就先量、打印一行 JSON、`process.exit(0)`，
// 不进主测试流程，也不 import `./index.js`（那些副作用在 worker 里纯属白做）。
//
// 用法：node --expose-gc test.mjs --mem-worker <n|真实会话日志副本路径>
// 输出：最后一行 JSON `{ n, resident, skels, logLen, before, after }`
// ==========================================================================

/**
 * 宿主模块根目录（DSH 安装目录下的 `@deepseek-ai`）。
 *
 * 默认由**通用环境变量** `LOCALAPPDATA` 拼出——不含用户名、不写死盘符路径；
 * 装在别处时用 `DSH_HOST_MODULES` 覆盖。拼出来的目录必须真实存在，否则直接
 * 报错退出：换机器 / 换安装位置时不能静默 import 失败、只跑一半用例。
 */
const HOST_ROOT = (process.env.DSH_HOST_MODULES
  ?? join(
    process.env.LOCALAPPDATA ?? '',
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh',
    'node_modules', '@deepseek-ai',
  )).replace(/\\/gu, '/')

if (!existsSync(HOST_ROOT)) {
  console.error(
    `未找到宿主模块目录：${HOST_ROOT}\n`
    + '请设置 DSH_HOST_MODULES=<DSH>/resources/app/dsh/node_modules/@deepseek-ai',
  )
  process.exit(1)
}

/** 在纯净子进程里量一个 n 的窗口化骨架常驻堆，返回退出码。 */
async function runMemWorker(rawN) {
  const n = typeof rawN === 'number' ? rawN : (/^\d+$/u.test(String(rawN)) ? Number(rawN) : rawN)
  const isPath = typeof n === 'string' && n !== ''
  if (!isPath && !(Number.isInteger(n) && n > 0)) {
    console.error('用法：node --expose-gc test.mjs --mem-worker <n|真实会话日志副本路径>')
  }

  const { installWindowedLog } = await import('./lib/windowed-log.js')
  const { isSkeletonEvent } = await import('./lib/slim-events.js')

  const base = `file:///${HOST_ROOT.replace(/^\/+/, '')}`
  const hostMod = await import(`${base}/dsh-session-store/lib/index.js`)
  const { Session } = hostMod

  const gc3 = () => {
    for (let i = 0; i < 3; i++) globalThis.gc()
    return process.memoryUsage().heapUsed
  }

  /**
   * 造一个「真实形态」会话（T-01：自包含，不读真实会话）。
   *
   * 结构：前 4,000 条纯 log-only（turn/step，不进 surface）→ 尾部 surface 段
   * （system/message 必须是第一个 surface head）→ user/message append。
   * 这保证 `boundary = min(surface.nodes) > 3000`，窗口化真的发生、且能量出骨架。
   */
  function makeLive(count, tag) {
    const out = []
    let s = 0
    let turn = 0
    const push = (event) => { event.seq = s++; out.push(event) }
    const prefixTarget = Math.min(4000, Math.max(0, count - 100))
    while (s + 4 <= prefixTarget) {
      turn += 1
      push({ type: 'turn/start', time: 2 + s, data: { turn } })
      push({ type: 'step/start', time: 3 + s, data: { turn, step: 1 } })
      push({ type: 'step/end', time: 4 + s, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: 5 + s, data: { turn, reason: { kind: 'completed' } } })
    }
    let surfaceStarted = false
    while (s < count) {
      turn += 1
      push({ type: 'turn/start', time: 6 + s, data: { turn } })
      push({ type: 'step/start', time: 7 + s, data: { turn, step: 1 } })
      if (!surfaceStarted) {
        surfaceStarted = true
        push({
          type: 'system/message', time: 8 + s, surfaceOp: 'append',
          data: { message: { id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
        })
      }
      push({
        type: 'user/message', time: 9 + s, surfaceOp: 'append',
        data: { id: `${tag}-u${s}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `正文 ${s} `.repeat(8) }] },
      })
      push({ type: 'step/end', time: 10 + s, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: 11 + s, data: { turn, reason: { kind: 'completed' } } })
    }
    return out.slice(0, count)
  }

  /**
   * 宿主投影定义表（T-01/T-05 同族：**测试夹具缺料，不是产品回归**）。
   *
   * 宿主 `MESSAGE_PROJECTION_EVENT_TYPES = {"image/offload"}`：真实会话里一旦有
   * `image/offload`，`Session.create(id, seed, meta, n, [])` 传空表必抛
   * 「requires a message projection」。投影本体属于 `dsh-image-*" 类插件，本机
   * 未安装，所以这里按宿主契约给**最小纯解释器**：只按 `data.targets` 产出空投影，
   * 不伪造正文。使用它的唯一目的是让硬指标能量「窗口化骨架常驻」这一件事。
   */
  const IMAGE_OFFLOAD_PROJECTION = Object.freeze({
    type: 'image/offload',
    project: () => [],
  })
  const PROJECTIONS = [IMAGE_OFFLOAD_PROJECTION]

  class MemStore {
    constructor(events) {
      this.map = new Map()
      this.src = events
    }
    prepare(id, options) {
      const meta = options?.meta ?? { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
      // ## 投影定义必须交给宿主（否则 image/offload 这类事件被拒）
      //
      // 早先这里传空数组 `[]`：真实会话里一旦含有 `image/offload`，
      // `new Session` 就抛「requires a message projection」，硬指标整段失败——
      // 那不是产品的窗口化回归，是**测试夹具缺投影定义**（T-01/T-05 同族）。
      // 宿主把投影表放在 `@deepseek-ai/dsh-session` 的 `SURFACE_PROJECTIONS`（若存在），
      // 缺失时退化为空表，错误信息保持原样、不掩盖。
      const session = makeCompatSession(Session, id, options?.seed, meta, options?.inheritedEventCount, PROJECTIONS)
      session.header = meta
      session.__src = this.src
      this.map.set(id, session)
      return session
    }
  }

  const header = { version: 4, id: 'session-mem', createdAt: 1, cwd: 'C:\\x', isSeeded: false }

  const before = gc3()
  // 夹具固定为合成会话（T-01）：不读 `~/.dsh/sessions`，也不再接受字符串路径。
  // 夹具（T-01）：字符串 = `%TEMP%` 里的真实会话副本路径；数字 = 合成会话。
  let events
  if (isPath) {
    const { readFileSync } = await import('node:fs')
    const { zstdDecompressSync } = await import('node:zlib')
    // 第 0 帧是 header（`{version,id,createdAt...}`），不是事件——早先直接
    // 按行 JSON.parse 会把 header 当 seed[0]，报「invalid event envelope」。按帧拆：
    // 逐行解析后只保留带 `type` 与数值 `seq` 的行，并校验 seq 连续（0..n-1）。
    const { scanZstdFrames, createRangeReader } = await import('./lib/range-reader.js')
    const buf = readFileSync(n)
    const text = String(zstdDecompressSync(buf))
    const parsed = text.split(/\r?\n/u).filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
    const firstEvent = parsed.findIndex((row) => typeof row?.type === 'string' && Number.isSafeInteger(row?.seq))
    if (firstEvent === -1) throw new Error('副本里找不到事件行（只有 header？）')
    events = parsed.slice(firstEvent)
    for (const [i, row] of events.entries()) {
      if (row.seq !== i) throw new Error(`副本 seq 不连续：index=${i} seq=${row.seq}`)
    }
  } else {
    events = makeLive(n, `s${n}`)
  }
  const store = new MemStore(events)
  const handle = installWindowedLog({
    sessions: store,
    windowEvents: 2000,
    enabled: true,
    rangeRead: (session, from, to) => (session.__src ?? []).slice(from, to).map((e) => structuredClone(e)),
    diag: () => {},
  })
  const live = store.prepare('session-mem', { seed: events, meta: header })
  let skels = 0
  for (const e of live.log) if (isSkeletonEvent(e)) skels += 1
  const logLen = live.log.length
  // 从**实现**取出窗口状态：骨架数必须等于
  // `[0, start)` 减去 keep 集大小（keep 集里的 seq 并不骨架化）。
  const windowState = live[Symbol.for('dsh.sessionFirstpaint.windowState')]
  const startSeq = typeof windowState?.start === 'number' ? windowState.start : 0
  const keepSize = typeof windowState?.keep?.size === 'number' ? windowState.keep.size : 0

  // 切断全部指向「原始完整事件数组」的引用，否则量到的是两份数据。
  events = null
  store.src = null
  live.__src = null
  handle.stop()

  const after = gc3()
  console.log(JSON.stringify({ n, resident: after - before, skels, logLen, before, after, startSeq, keepSize }))
  return 0
}

const MEM_WORKER_AT = process.argv.indexOf('--mem-worker')
if (MEM_WORKER_AT !== -1) {
  // 数字 = 合成会话；字符串 = 真实会话日志副本的路径。
  process.exit(await runMemWorker(process.argv[MEM_WORKER_AT + 1]))
}

const { apply, lastColdOpen } = await import('./index.js')
// 这三个必须在 worker 早退之后才 import（与 index.js 同理：worker 里纯属白做）。
const { createRangeReader } = await import('./lib/range-reader.js')
const { installFrameSplit } = await import('./lib/frame-split.js')
const { readTailEventsFromFile } = await import('./lib/tail-read.js')

let failures = 0
let skipped = 0
function skip(label) {
  skipped += 1
  console.log(`  - 跳过 ${label}`)
}
function check(label, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  if (!ok) failures += 1
  console.log(`${ok ? '  √' : '  ×'} ${label}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实得 ${JSON.stringify(actual)}`}`)
}

/** 把一批事件编码成一个带 checksum 的 zstd 帧（与宿主 compressZstdFrame 等价）。 */
function frame(lines) {
  const text = lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
}

/** 造一份 header + 若干事件帧的会话日志。 */
function writeLog(dir, header, eventFrames) {
  const path = join(dir, 'session.v4.jsonl.zstd')
  const parts = [frame([JSON.stringify(header)])]
  for (const lines of eventFrames) parts.push(frame(lines))
  writeFileSync(path, Buffer.concat(parts))
  return path
}

/** 造事件：多轮对话，每轮 turn/start → user/assistant 交替 → turn/end。 */
function makeEvents(count) {
  const events = []
  let seq = 0
  let turn = 0
  let made = 0
  while (made < count) {
    turn += 1
    events.push({ type: 'turn/start', seq: seq++, time: 1, data: { turn } })
    // 每轮 10 条消息，模拟真实会话「一轮含多次消息」的形态。
    for (let index = 0; index < 10 && made < count; index += 1) {
      events.push({
        type: index % 2 === 0 ? 'user/message' : 'assistant/message',
        seq: seq++,
        time: 2 + made,
        data: { turn, step: 1, message: { id: `m-${made}`, role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `#${made}` }] } },
      })
      made += 1
    }
    events.push({ type: 'turn/end', seq: seq++, time: 999, data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

/** 建一个可用的假上下文：follow 只吐 opening + 一个追加帧，便于观察转交行为。 */
function makeHarness({ cold, tailPath, header, originalFrames, config }) {
  class FakeController {
    async *follow(request, signal) {
      for (const value of originalFrames) {
        if (signal?.aborted === true) return
        yield value
      }
    }
  }
  const proto = FakeController.prototype
  // 插件现在注册两个 effect（follow 补丁 + 分段计时），必须都收集，
  // 否则后一个会覆盖前一个，测试结束时 follow 补丁不会被还原。
  const cleaners = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    sessions: {
      get: (id) => (cold ? undefined : { id }),
    },
    sessionPersistence: {
      stat: async () => (tailPath === undefined ? undefined : { header, location: { kind: 'jsonl', path: tailPath } }),
    },
    // 插件现在也注入 sessionQuery（用于 shared load 补丁）；
    // 这里给一个没有 _corpus 的空对象，fast-load 会自行跳过。
    sessionQuery: {},
    effect: (fn) => {
      cleaners.push(fn())
    },
    get sessionController() {
      return controller
    },
  }
  const controller = new FakeController()
  const originalFollow = proto.follow
  apply(ctx, config)
  return { ctx, proto, controller, originalFollow, restore: () => { for (const clean of cleaners) clean?.() } }
}

const dir = mkdtempSync(join(tmpdir(), 'firstpaint-'))
try {
  const header = { version: 4, id: 'session-test', createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }
  const events = makeEvents(300)
  // 每 20 个事件一帧，模拟真实分帧。
  const frames = []
  for (let index = 0; index < events.length; index += 20) frames.push(events.slice(index, index + 20))
  const path = writeLog(dir, header, frames)

  console.log('用例 1：冷会话命中尾部读')
  {
    const opening = { type: 'snapshot', cursor: 500, records: [], hasMore: true, assistantStream: { revision: 0 } }
    const appended = { type: 'event', event: { type: 'assistant/message', seq: 501, time: 1, data: {} } }
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening, appended] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('首帧是尾部快照', out[0]?.type, 'snapshot')
    check('快照里有事件记录', out[0]?.records.length > 0, true)
    check('cursor 等于末条 seq', out[0]?.cursor, events.at(-1).seq)
    check('hasMore 为真', out[0]?.hasMore, true)
    check('快照不带 projections 字段', Object.hasOwn(out[0] ?? {}, 'projections'), false)
    check('assistantStream 存在', out[0]?.assistantStream, { revision: 0 })
    // 4f6710d：宿主 opening cursor(500) > 快照 cursor(299) 且 opening.records 为空 →
    // 不能丢弃第二份 opening，必须整份重同步（快照帧）；随后才转发 appended。
    check('宿主 opening 以重同步快照转发', out.filter(item => item.type === 'snapshot').length, 2)
    check('重同步快照保留 opening cursor/空记录', [out[1]?.type, out[1]?.cursor, out[1]?.records], ['snapshot', 500, []])
    check('增量帧被转发', out.length, 3)
    check('转发的是 appended', out[2], appended)
    check('cursor 连续不回退（快照 299 → 重同步 500 → appended 501）', [out[0].cursor, out[1].cursor, out[2].event.seq], [events.at(-1).seq, 500, 501])
    h.restore()
  }

  console.log('用例 2：已 attach 的会话走原实现')
  {
    const opening = { type: 'snapshot', cursor: 7, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: false, tailPath: path, header, originalFrames: [opening] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('原样透传', out, [opening])
    h.restore()
  }

  console.log('用例 3：无持久化产物时退回原实现')
  {
    const opening = { type: 'snapshot', cursor: 3, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: undefined, header, originalFrames: [opening] })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) {
      out.push(item)
    }
    check('退回后仍是原 opening', out, [opening])
    h.restore()
  }

  console.log('用例 4：还原后 prototype 恢复')
  {
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [] })
    const patched = h.proto.follow
    h.restore()
    check('打补丁期间函数已被替换', patched !== h.originalFollow, true)
    check('还原后 follow 回到原函数', h.proto.follow === h.originalFollow, true)
    check('还原后 follow 名字回到原样', h.proto.follow.name, 'follow')
  }

  console.log('用例 5：子代理地址不拦截')
  {
    const opening = { type: 'snapshot', cursor: 9, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening] })
    const out = []
    const address = { kind: 'subagent', parentSessionId: 'p', childSessionId: 'c', mode: 'unknown' }
    for await (const item of h.controller.follow({ address }, new AbortController().signal)) out.push(item)
    check('子代理走原实现', out, [opening])
    h.restore()
  }

  console.log('用例 6：config 从 apply 传入而不是读 ctx.config（曾因读 ctx.config 全部 MISS）')
  {
    // 这个 case 用带 stream / header.tools 的真实结构，同时验证裁剪。
    const richFrames = [[
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'request/header', seq: 1, time: 2, data: { header: { config: { model: 'x' }, tools: [{ name: 'a', schema: 'y'.repeat(500) }] } } },
      { type: 'assistant/message', seq: 2, time: 3, data: { turn: 1, step: 1, message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: 'z'.repeat(500) } }] } },
      { type: 'tool/call', seq: 3, time: 4, data: { turn: 1, step: 1, callId: 'c1', name: 'n', arguments: { big: 'q'.repeat(400) } } },
      { type: 'tool/result', seq: 4, time: 5, data: { turn: 1, step: 1, message: { id: 'r', role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'r'.repeat(400) }] }, meta: {} } },
      { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
    ]]
    const richPath = writeLog(dir, header, richFrames)
    const opening = { type: 'snapshot', cursor: 5, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const h = makeHarness({ cold: true, tailPath: richPath, header, originalFrames: [opening], config: { maxMessages: 7 } })
    const out = []
    for await (const item of h.controller.follow({ address: { kind: 'session', sessionId: 'session-test' } }, new AbortController().signal)) out.push(item)
    check('传了 config 仍能命中（不再 MISS）', out[0]?.type, 'snapshot')
    const events = out[0].records.map(record => record.event)
    const am = events.find(event => event.type === 'assistant/message')
    const rh = events.find(event => event.type === 'request/header')
    const tr = events.find(event => event.type === 'tool/result')
    const tc = events.find(event => event.type === 'tool/call')
    check('assistant.stream 清空', am.data.stream, [])
    check('assistant.message 保留', am.data.message.content.length, 1)
    check('header.tools 删除', Object.hasOwn(rh.data.header, 'tools'), false)
    check('header.config 保留', rh.data.header.config, { model: 'x' })
    check('tool/result 正文保留', tr.data.message.content[0].text.length, 400)
    check('tool/call 参数保留', tc.data.arguments.big.length, 400)
    check('seq 仍连续', events.every((event, index) => index === 0 || event.seq === events[index - 1].seq + 1), true)
    h.restore()
  }

  console.log('用例 7：冷开记录最近一次会话，热会话不覆盖')
  {
    const opening = { type: 'snapshot', cursor: 5, records: [], hasMore: false, assistantStream: { revision: 0 } }
    const cold = makeHarness({ cold: true, tailPath: path, header, originalFrames: [opening] })
    for await (const _ of cold.controller.follow({ address: { kind: 'session', sessionId: 'session-cold' } }, new AbortController().signal)) { /* 消费完 */ }
    const afterCold = lastColdOpen()
    check('记录的是冷会话 id', afterCold.sessionId, 'session-cold')
    check('记录了时间戳', afterCold.at > 0, true)
    cold.restore()

    const warm = makeHarness({ cold: false, tailPath: path, header, originalFrames: [opening] })
    for await (const _ of warm.controller.follow({ address: { kind: 'session', sessionId: 'session-warm' } }, new AbortController().signal)) { /* 消费完 */ }
    check('热会话不覆盖冷开记录', lastColdOpen().sessionId, 'session-cold')
    warm.restore()
  }

  console.log('用例 8：热会话窗口被收敛到上限（滑动窗口）')
  {
    // 原实现那边记录收到的 request，验证插件的收窄真的传下去了。
    const seen = []
    class RecordingController {
      async *follow(request) {
        seen.push({ maxMessages: request.maxMessages, minMessages: request.turnWindow?.minMessages, minTurns: request.turnWindow?.minTurns })
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: true, assistantStream: { revision: 0 } }
      }
    }
    const proto = RecordingController.prototype
    const controller = new RecordingController()
    const cleaners = []
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners.push(fn()) },
      get sessionController() { return controller },
    }
    apply(ctx, { maxMessages: 60 })

    // 客户端默认值：maxMessages 500 + turnWindow{minMessages:50,minTurns:2}
    const clientRequest = {
      address: { kind: 'session', sessionId: 'session-warm' },
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
      activate: true,
      assistantStream: true,
    }
    for await (const _ of controller.follow(clientRequest, new AbortController().signal)) { /* 消费完 */ }
    check('热开 maxMessages 收到 60', seen[0]?.maxMessages, 60)
    check('turnWindow 被去掉（它才是窗口膨胀主因）', seen[0]?.minTurns, undefined)
    check('turnWindow.minMessages 也去掉', seen[0]?.minMessages, undefined)
    check('原始请求对象未被修改', clientRequest.maxMessages, 500)
    check('原始请求的 turnWindow 未被修改', clientRequest.turnWindow.minTurns, 2)
    for (const c of cleaners) c?.()

    // 已经是小窗口时不重复包装
    const seen2 = []
    class SmallController {
      async *follow(request) {
        seen2.push(request.maxMessages)
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, assistantStream: { revision: 0 } }
      }
    }
    const c2 = new SmallController()
    const cleaners2 = []
    const ctx2 = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners2.push(fn()) },
      get sessionController() { return c2 },
    }
    apply(ctx2, { maxMessages: 60 })
    for await (const _ of c2.follow({ address: { kind: 'session', sessionId: 'w' }, maxMessages: 40 }, new AbortController().signal)) { /* 消费完 */ }
    check('已小于上限时不改动', seen2[0], 40)
    for (const c of cleaners2) c?.()

    // 未指定 maxMessages 时按客户端 500 处理
    const seen3 = []
    class DefaultController {
      async *follow(request) {
        seen3.push(request.maxMessages)
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, assistantStream: { revision: 0 } }
      }
    }
    const c3 = new DefaultController()
    const cleaners3 = []
    const ctx3 = {
      logger: { info: () => {}, warn: () => {} },
      sessions: { get: () => ({ id: 'live' }) },
      sessionPersistence: { stat: async () => undefined },
      effect: (fn) => { cleaners3.push(fn()) },
      get sessionController() { return c3 },
    }
    apply(ctx3, { maxMessages: 60 })
    for await (const _ of c3.follow({ address: { kind: 'session', sessionId: 'w' } }, new AbortController().signal)) { /* 消费完 */ }
    check('未指定时按 500 收窄到 60', seen3[0], 60)
    for (const c of cleaners3) c?.()
  }

  console.log('用例 9：range-reader 不写入负缓存、文件迁移重定位与 DSH_HOME 支持')
  {
    const homeA = join(dir, 'dsh-home-a')
    const sessionsA = join(homeA, 'sessions')
    const sid = 'session-range-test'
    const ws1 = join(sessionsA, 'ws1', sid)
    mkdirSync(join(sessionsA, 'ws1'), { recursive: true })

    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = homeA
    try {
      const rr = createRangeReader({ diag: () => {} })
      // 1. 首次找不到时不应永久负缓存
      check('首次不存在返回 undefined', rr({ id: sid }, 0, 1), undefined)

      // 2. 落盘后同一 reader 实例应立刻定位成功
      mkdirSync(ws1, { recursive: true })
      const ev = { type: 'user/message', seq: 0, time: 1, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: 'range-ok' }] } }
      writeLog(ws1, { version: 4, id: sid, createdAt: 1, cwd: 'G:\\x', isSeeded: false, delegationDepth: 0 }, [[ev]])
      const found1 = rr({ id: sid }, 0, 1)
      check('新建落盘后同一 reader 命中（无负缓存）', found1?.[0]?.data?.content?.[0]?.text, 'range-ok')

      // 3. 文件迁移到 ws2 后，ENOENT 应同步失效 pathCache 并重新定位。
      //    Windows 不允许 rename 到已存在的目录（POSIX 允许），所以 ws2 不预先创建，
      //    改名后路径仍是 `<root>/ws2/<sid>`，语义与 PR 一致。
      renameSync(join(sessionsA, 'ws1'), join(sessionsA, 'ws2'))
      const found2 = rr({ id: sid }, 0, 1)
      check('迁移目录后重新定位成功', found2?.[0]?.data?.content?.[0]?.text, 'range-ok')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  }

  console.log('用例 10：frame-split 遵守 eventsPerFrame 配置')
  {
    const encodedFrames = []
    class FakePersistence {
      constructor() { this.compression = 'zstd' }
      async encodeMaterialization(_meta, _inherited, events) {
        encodedFrames.push(`header:${events.length}`)
        return Buffer.from(`H:${events.length}\n`)
      }
      async encodeEventBatch(events) {
        encodedFrames.push(`batch:${events.length}`)
        return Buffer.from(`B:${events.length}\n`)
      }
    }
    const fp = new FakePersistence()
    const stopSplit = installFrameSplit({ persistence: fp, eventsPerFrame: 10, diag: () => {} })
    const batch25 = Array.from({ length: 25 }, (_, i) => ({ seq: i }))
    await fp.encodeMaterialization({ id: 's' }, 0, batch25)
    check('25 条事件按 limit=10 切为 header+10+10+5', encodedFrames, ['header:0', 'batch:10', 'batch:10', 'batch:5'])
    stopSplit()
  }

  console.log('用例 11：tail-read 遇到末尾 torn tail 仍走尾部切片读取')
  {
    const tornPath = join(dir, 'torn-tail.jsonl.zstd')
    const skippableSize = 4 * 1024 * 1024 + 16384
    const skipHdr = Buffer.alloc(8)
    skipHdr.writeUInt32LE(0x184D2A50, 0)
    skipHdr.writeUInt32LE(skippableSize, 4)
    const skipFrame = Buffer.concat([skipHdr, Buffer.alloc(skippableSize)])
    const tailEvents = makeEvents(60)
    const tailFrames = []
    for (let i = 0; i < tailEvents.length; i += 15) tailFrames.push(frame(tailEvents.slice(i, i + 15)))
    const tornResidue = Buffer.from([0x28, 0xb5, 0x2f])
    writeFileSync(tornPath, Buffer.concat([frame([JSON.stringify(header)]), skipFrame, ...tailFrames, tornResidue]))

    const res = await readTailEventsFromFile({ path: tornPath, maxMessages: 30, turnWindow: 3 })
    check('torn tail 时仍命中尾部读取（fromFileStart=false）', res?.fromFileStart, false)
    check('torn tail 时仅读取 4MB 尾窗而非全文件', res?.bytesRead, 4 * 1024 * 1024)
    check('torn tail 时返回完整末尾 cursor', res?.cursor, tailEvents.at(-1).seq)
  }

  console.log('用例 12：catalog-fast 在 live 会话时不短路（退回原实现读取内存态）')
  {
    const { installCatalogFastPath } = await import('./lib/catalog-fast.js')
    const cacheDir = join(dir, 'projcache')
    mkdirSync(cacheDir, { recursive: true })
    const sid = 'session-cat-live'
    writeFileSync(join(cacheDir, `${sid}.json`), JSON.stringify({
      record: {
        rows: {
          subagentCatalog: {
            ver: 6,
            seq: 10,
            val: {
              inheritedEventCount: 0,
              head: { values: [{ version: 1, childId: 'disk-old', childCreatedAt: 1 }], previous: null },
            },
          },
        },
      },
    }))

    // 用临时模块名 list-children.js 触发白名单调用栈，只测 live vs cold 分支
    const callerPath = join(dir, 'list-children.js')
    writeFileSync(callerPath, 'export function callObserve(q, id) { return q.observeSession(id) }\n')
    const { callObserve } = await import(pathToFileURL(callerPath).href)

    const liveMap = new Map()
    class FakeQuery {
      async observeSession(id) {
        return { source: 'live-orig', header: { id }, projections: { values: { subagentCatalog: [{ id: 'mem-new' }] } } }
      }
    }
    const q = new FakeQuery()
    const stopCat = installCatalogFastPath({ sessionQuery: q, sessions: liveMap, cacheDir, diag: () => {} })

    // 冷会话：命中磁盘缓存快捷路径
    const coldRes = await callObserve(q, sid)
    check('冷会话 list-children 命中磁盘 projcache', coldRes.projections.values.subagentCatalog[0]?.id, 'disk-old')

    // live 会话：退回原实现读取内存最新状态
    liveMap.set(sid, { id: sid })
    const liveRes = await callObserve(q, sid)
    check('live 会话退回原实现而不返回过期磁盘缓存',
      [liveRes.source, liveRes.projections.values.subagentCatalog[0]?.id], ['live-orig', 'mem-new'])
    stopCat()
  }

  console.log('用例 13：profile installQueryProbe 卸载时不覆写后装的 query-fast 包装')
  {
    const { installQueryProbe } = await import('./lib/profile.js')
    const { installQueryFastPath } = await import('./lib/query-fast.js')
    class FakePersistence { async list() { return [] } }
    class FakeQuery {
      async readSurface() { return {} }
      async readSession() { return { session: {}, inheritedEventCount: 0, events: [] } }
      async listSessions() { return [] }
    }
    const qp = new FakePersistence()
    const qq = new FakeQuery()
    const origSurface = FakeQuery.prototype.readSurface
    const origReadSession = FakeQuery.prototype.readSession

    // 顺序一：先卸载内层 probe → 不能把外层 query-fast 的 readSession 覆盖成 origReadSession
    const stopProbe1 = installQueryProbe({ sessionQuery: qq, diag: () => {} })
    const probeReadSession1 = FakeQuery.prototype.readSession
    const stopFast1 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    const fastReadSession1 = FakeQuery.prototype.readSession

    stopProbe1()
    check('未被外层接管的 readSurface 已还原', FakeQuery.prototype.readSurface === origSurface, true)
    check('已被 query-fast 接管的 readSession 未被 probe 覆盖',
      FakeQuery.prototype.readSession === fastReadSession1, true)
    stopFast1()
    check('再卸载 query-fast 后退回其捕获的 probeReadSession',
      FakeQuery.prototype.readSession === probeReadSession1, true)
    // 清理回 origReadSession 以便继续验证逆序卸载
    Object.defineProperty(FakeQuery.prototype, 'readSession', {
      value: origReadSession, writable: true, configurable: true, enumerable: false,
    })

    // 顺序二：先卸载外层 query-fast，再卸载内层 probe → 回到 origReadSession
    const stopProbe2 = installQueryProbe({ sessionQuery: qq, diag: () => {} })
    const stopFast2 = installQueryFastPath({ sessionQuery: qq, persistence: qp, diag: () => {} })
    stopFast2()
    stopProbe2()
    check('正常逆序卸载后 readSession 完全回到 origReadSession',
      FakeQuery.prototype.readSession === origReadSession, true)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ==========================================================================
// 第二部分：窗口化骨架的宿主契约（0.5.7）
//
// 全部 import **真宿主模块**（不许 mock）。守的是 0.5.6 那次线上崩溃：
// `shrinkEvent` 把 `session.log[i]` 压成 `{type,seq,time,data:{}}`，于是
//   - foldSessionTitle      → TypeError: state.messageSeqs is not iterable
//   - snapshotSessionEvent  → "lacks an identified message" / "invalid settlement fields"
//                            / "header must be an object"
//   - Session.create(seed)  → invalid seed event
//   - foldSurface           → tool/result surface replacement may change only content
//                            / image/offload: image index 0 does not exist
// ==========================================================================

// `HOST_ROOT` 已在文件顶部（worker 分支之前）定义，这里与 worker 共用同一份。

/** 加载宿主模块；拿不到就跳过这一部分（换机器跑离线测试时不至于全红）。 */
async function loadHost() {
  try {
    const base = `file:///${HOST_ROOT.replace(/^\/+/, '')}`
    const session = await import(`${base}/dsh-session/lib/index.js`)
    const store = await import(`${base}/dsh-session-store/lib/index.js`)
    const title = await import(`${base}/dsh-session-title/lib/index.js`)
    const values = await import(`${base}/dsh-util-values/lib/index.js`)
    let sessionData
    let persistenceJsonl
    let cordis
    try { sessionData = await import(`${base}/dsh-session-data/lib/index.js`) } catch { /* rc 无该包 */ }
    try { persistenceJsonl = await import(`${base}/dsh-session-persistence-jsonl/lib/index.js`) } catch { /* 可选 */ }
    try { cordis = await import(`${base}/cordis/lib/index.js`) } catch { /* 可选 */ }
    let imageOffload = undefined
    try {
      imageOffload = await import(`${base}/dsh-compaction-image-offload/lib/index.js`)
    } catch { /* 没装该插件：只跑不含 image/offload 的用例 */ }
    return { session, store, title, values, imageOffload, sessionData, persistenceJsonl, cordis }
  } catch {
    return undefined
  }
}

const host = await loadHost()
if (host === undefined) {
  skip(`宿主契约用例（找不到宿主模块 ${HOST_ROOT}）`)
} else {
  const S = { ...host.session, ...host.store }
  // 0.3.0-rc.1：没有 Session.create；rc.1 正确入口是 Session.fromData（rc.2 继续走 create）。
  const hostIsRc1 = typeof S.Session?.create !== 'function'
  if (hostIsRc1 && typeof S.Session?.fromData === 'function') {
    const Rc1Session = S.Session
    S.Session = { create: (...args) => makeCompatSession(Rc1Session, ...args) }
  }
  const { title: T, values: V } = host
  // 真 image/offload projection：从它自己的 apply() 里取（模块不导出定义）。
  let imageProjection
  if (host.imageOffload !== undefined) {
    try {
      host.imageOffload.apply({
        sessions: { registerMessageProjection: (p) => { imageProjection = p } },
        on: () => {},
      })
    } catch { /* 取不到就只跑无 projection 的用例 */ }
  }
  const projections = imageProjection === undefined ? [] : [imageProjection]

  const {
    FULL_EVENT_TYPES, ENVELOPE_SCALARS, isSkeletonEvent, markSkeleton, skeletonizeEvent, markSlimmed, isSlimmedEvent, slimEvent,
  } = await import('./lib/slim-events.js')
  const { SurfaceBodyLoader, mayNeedBody } = await import('./lib/surface-body.js')
  // T-05：造**真壳**（生产形态）用，确保出口真的看到壳而不是普通对象。
  const { prefixShell } = await import('./lib/shell-sidecar.js')

  const header = { version: 4, id: 'session-skeleton-test', createdAt: 1, cwd: 'C:\\x', isSeeded: false }

  /**
   * 造一份「形状真实」的事件序列：含 surface 事件、被 replace 遮蔽的旧节点、
   * log-only 事件（step/turn 边界）、request/header、session/title、
   * image/offload（若宿主插件可用），以及 assistant 的 stream/usage。
   */
  function makeSessionFixture() {
    const events = []
    let seq = 0
    const push = (e) => { e.seq = seq++; events.push(e); return e }
    push({
      type: 'system/message', seq, time: 1, surfaceOp: 'append',
      data: { message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'you are a bot' }] } },
    })
    push({ type: 'turn/start', time: 2, data: { turn: 1 } })
    const headerSeq = seq
    push({
      type: 'request/header', time: 3,
      data: {
        header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'read', description: 'd', parameters: {} }] },
        reason: 'initial',
      },
    })
    push({ type: 'step/start', time: 4, data: { turn: 1, step: 1 } })
    // 会被后面 replace 遮蔽的旧 user/message（→ 变骨架，且 tool/result 比较路径要它）
    const shadowedUser = push({
      type: 'user/message', time: 5, surfaceOp: 'append',
      data: { id: 'user-old', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '会被遮蔽的旧正文' }] },
    })
    // 大量 log-only，保证尾窗之外有东西可压
    for (let i = 0; i < 40; i++) {
      push({ type: 'step/end', time: 6 + i, data: { turn: 1, step: 1 } })
      push({ type: 'step/start', time: 7 + i, data: { turn: 1, step: 2 + i } })
    }
    // assistant/message：带 stream 与 usage（token-meter 会读）
    push({
      type: 'assistant/message', time: 50, surfaceOp: 'append',
      data: {
        turn: 1, step: 2, stream: [], usage: { input: 10, output: 20 },
        message: {
          id: 'asst-1', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm', replayState: { response: { kind: 'pi-ai' } } },
          content: [{ type: 'text', text: '助手回复正文' }],
        },
      },
    })
    push({ type: 'tool/call', time: 51, data: { turn: 1, step: 2, callId: 'c1', name: 'read', arguments: '{"path":"a"}' } })
    push({
      type: 'tool/result', time: 52, surfaceOp: 'append',
      data: {
        turn: 1, step: 2,
        message: { id: 'tool-1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '工具结果正文' }] },
      },
    })
    // tool/result 的 replace：assertToolResultRewrite 会 deep-compare 新旧两条
    push({
      type: 'tool/result', time: 53, surfaceOp: { op: 'replace', startSeq: seq - 1, endSeq: seq - 1 }, sourceEventSeqs: [seq - 1],
      data: {
        turn: 1, step: 2,
        message: { id: 'tool-1', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '改写后的工具结果' }] },
      },
    })
    push({ type: 'request/context', time: 54, data: { provider: 'p', model: 'm', contextWindow: 1000 } })
    push({ type: 'session/title', time: 55, data: { title: '测试标题', messageSeqs: [4], source: { kind: 'fallback' } } })
    push({ type: 'step/end', time: 56, data: { turn: 1, step: 2 } })
    push({ type: 'turn/end', time: 57, data: { turn: 1, reason: { kind: 'completed' } } })
    // 一段 replace 遮蔽更早的 user（制造 shadowed 节点）
    push({ type: 'turn/start', time: 58, data: { turn: 2 } })
    push({
      type: 'user/message', time: 59, surfaceOp: { op: 'replace', startSeq: shadowedUser.seq, endSeq: shadowedUser.seq },
      sourceEventSeqs: [shadowedUser.seq],
      data: { id: 'user-new', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '替换后的正文' }] },
    })
    for (let i = 0; i < 200; i++) push({ type: 'step/end', time: 60 + i, data: { turn: 2, step: i } })
    return events
  }

  /** 复刻 `tryWindow` 的语义：尾窗内不动，尾窗外的 non-keep 才骨架化。 */
  function windowize(events, windowEvents) {
    const start = Math.max(0, events.length - windowEvents)
    const folded = S.foldSurface(events, projections)
    const keep = new Set()
    const add = (s) => { if (typeof s === 'number' && s >= 0 && s < start) keep.add(s) }
    for (const s of folded.nodes) add(s)
    for (let i = 0; i < events.length; i++) {
      const e = events[i]
      const t = e.type
      if (FULL_EVENT_TYPES.has(t) || t === 'session/end-seed') add(i)
      if (t === 'developer/message' && typeof e.data?.headerSeq === 'number') add(e.data.headerSeq)
      if (t === 'tool/result' && e.surfaceOp !== null && typeof e.surfaceOp === 'object') {
        add(i)
        for (let s = e.surfaceOp.startSeq; s <= e.surfaceOp.endSeq; s++) add(s)
      }
      if (t === 'image/offload' && Array.isArray(e.data?.targets)) {
        for (const target of e.data.targets) if (typeof target?.seq === 'number') add(target.seq)
      }
      if (typeof e.data?.sourceEventSeq === 'number') add(e.data.sourceEventSeq)
    }
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'system/message') { add(i); break }
    }
    return events.map((e, i) => (i >= start || keep.has(i)
      ? e
      : markSkeleton(skeletonizeEvent(e), header.id)))
  }

  const events = makeSessionFixture()
  const windowed = windowize(events, 50)
  const skeletonCount = windowed.reduce((total, e) => total + (isSkeletonEvent(e) ? 1 : 0), 0)

  console.log('\n宿主契约（真宿主模块，0.5.7 骨架）')
  check('夹具确实产生了骨架', skeletonCount > 0, true)

  // ---- 缺陷 A：骨架不得带自有 Symbol 键 ----
  check(
    '骨架无自有 Symbol 键（缺陷A：snapshotJsonValue 才不返回 undefined）',
    windowed.every((e) => !Reflect.ownKeys(e).some((k) => typeof k === 'symbol')),
    true,
  )
  check(
    'snapshotJsonValue(骨架) 不是 undefined（缺陷A）',
    V.snapshotJsonValue(windowed.find((e) => isSkeletonEvent(e))) !== undefined,
    true,
  )

  // ---- snapshotSessionEvent：readSession / readEvent / readSurface 的必经路径 ----
  {
    let threw
    try {
      for (const event of windowed) S.snapshotSessionEvent(structuredClone(event))
    } catch (error) { threw = error.message }
    check('snapshotSessionEvent 遍历全部骨架不抛（0.5.6 崩点 2）', threw, undefined)
  }

  // ---- foldSessionTitle：会话列表标题 → 「会话不可用」 ----
  {
    let title
    let threw
    try { title = T.foldSessionTitle(windowed)?.title } catch (error) { threw = error.message }
    check('foldSessionTitle 不抛（0.5.6 崩点 1：messageSeqs 不可迭代）', threw, undefined)
    check('foldSessionTitle 拿到正确标题', title, '测试标题')
  }

  // ---- Session.create(seed)：readSession / restore 路径 ----
  {
    let threw
    let created
    try {
      created = S.Session.create(header.id, windowed.map((e) => structuredClone(e)), header, undefined, projections)
    } catch (error) { threw = error.message }
    check('Session.create(骨架 seed) 不抛（0.5.6 崩点 3）', threw, undefined)
    check('Session.create 后 seq 正确', created?.seq, windowed.length + 1)
  }

  // ---- foldSurface：analyzeEventLog / readSurface 路径 ----
  {
    let threw
    let same
    try {
      const a = S.foldSurface(windowed, projections)
      const b = S.foldSurface(events, projections)
      same = a.nodes.join() === b.nodes.join()
    } catch (error) { threw = error.message }
    check('foldSurface 不抛（缺陷B：image/offload / tool-result 重写比较）', threw, undefined)
    check('foldSurface 的 surface.nodes 与全量一致', same, true)
  }

  // ---- foldRequestHeader / requestContext / toolHistory ----
  if (typeof S.foldRequestHeader !== 'function') {
    skip('foldRequestHeader（0.3.0-rc.1/rc.3 无该导出；仅 rc.2 有）')
  } else {
    let threw
    let provider
    try { provider = S.foldRequestHeader(windowed)?.config?.provider } catch (error) { threw = error.message }
    check('foldRequestHeader 不抛', threw, undefined)
    check('foldRequestHeader 拿到 provider', provider, 'p')
  }
  {
    {
      let threw
      let ctx
      try {
        const live = S.Session.create(header.id, windowed.map((e) => structuredClone(e)), header, undefined, projections)
        ctx = live.requestContext()
      } catch (error) { threw = error.message }
      check('requestContext 不抛', threw, undefined)
      check('requestContext 拿到 contextWindow', ctx?.contextWindow, 1000)
    }
    {
      let threw
      let names
      try {
        const live = S.Session.create(header.id, windowed.map((e) => structuredClone(e)), header, undefined, projections)
        names = live.toolHistory().tools.map((tool) => tool.name)
      } catch (error) { threw = error.message }
      check('toolHistory 不抛', threw, undefined)
      check('toolHistory 拿到工具定义', names, ['read'])
    }
  }

  // ---- deriveEventMessage / deriveMessages：逐字节一致 ----
  {
    let threw
    let identical
    let count
    try {
      const a = S.Session.create(header.id, windowed.map((e) => structuredClone(e)), header, undefined, projections).deriveMessages()
      const b = S.Session.create(header.id, events.map((e) => structuredClone(e)), header, undefined, projections).deriveMessages()
      count = a.length
      identical = JSON.stringify(a) === JSON.stringify(b)
    } catch (error) { threw = error.message }
    check('deriveMessages 不抛', threw, undefined)
    check('deriveMessages 与全量逐字节一致', identical, true)
    check('deriveMessages 有消息', count > 0, true)
  }
  {
    let threw
    let same
    try {
      const live = S.Session.create(header.id, windowed.map((e) => structuredClone(e)), header, undefined, projections)
      same = live.surface.nodes.every((seq) => {
        const a = live.deriveEventMessage(live.log[seq])
        const b = S.deriveEventMessage(events[seq])
        return JSON.stringify(a) === JSON.stringify(b)
      })
    } catch (error) { threw = error.message }
    check('deriveEventMessage 逐节点不抛', threw, undefined)
    check('deriveEventMessage 逐节点与全量一致', same, true)
  }

  // ---- 缺陷 C：瘦身事件不得带自有 Symbol 键 ----
  {
    const slimmed = slimEvent({
      type: 'user/message', seq: 0, time: 1, surfaceOp: 'append',
      data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(400) }] },
    })
    check('slimEvent 产生瘦身标记', isSlimmedEvent(slimmed), true)
    check(
      '瘦身事件无自有 Symbol 键（缺陷C）',
      Reflect.ownKeys(slimmed).every((k) => typeof k !== 'symbol'),
      true,
    )
    check('snapshotJsonValue(瘦身事件) 不是 undefined（缺陷C）', V.snapshotJsonValue(slimmed) !== undefined, true)
  }

  // ---- 补正点：surface-body / history-cap 必须认骨架 ----
  check('surface-body.mayNeedBody 认骨架（否则 surface 节点永远补不回来）',
    mayNeedBody(windowed.find((e) => isSkeletonEvent(e))), true)
  {
    const { installWriteGuard } = await import('./lib/write-guard.js')
    void installWriteGuard
    const wg = await import('./lib/write-guard.js')
    check('write-guard.isPlaceholderBody 认骨架（否则骨架会被写盘）',
      wg.isPlaceholderBody(windowed.find((e) => isSkeletonEvent(e))), true)
  }

  // ---- 热重载：全局标记注册表跨模块实例共享 ----
  {
    const another = await import('./lib/slim-events.js?reload=1')
    const skeleton = windowed.find((e) => isSkeletonEvent(e))
    check('热重载后新模块仍认得旧骨架（优先级3）', another.isSkeletonEvent(skeleton), true)
    check('标记注册表是全局单例', another.MARKERS === (await import('./lib/slim-events.js')).MARKERS, true)
  }

  // ---- 压缩率（**JSON 文本口径**，不是堆；堆见第三部分硬指标） ----
  {
    const bytesOf = (e) => Buffer.byteLength(JSON.stringify(e))
    let raw = 0
    let compressed = 0
    for (let i = 0; i < events.length; i++) {
      raw += bytesOf(events[i])
      compressed += bytesOf(windowed[i])
    }
    const perEvent = Math.round(compressed / events.length)
    const ratio = ((compressed / raw) * 100).toFixed(1)
    check('骨架 JSON 文本字节 / 事件 < 512（压缩率记录，非常驻）', perEvent > 0 && perEvent < 512, true)
    console.log(`     压缩率（JSON 文本）：${(raw / 1024).toFixed(1)} KB → ${(compressed / 1024).toFixed(1)} KB`
      + `（${perEvent} B/event 文本，${ratio}%）—— 实堆约为其 1.8~2.1 倍`)
  }

  // ---- T-06：ENVELOPE_SCALARS 表驱动（信封标量必须逐键往返） ----
  {
    const base = {
      type: 'user/message', seq: 0, time: 1,
      data: { id: 'u-env', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'env' }] },
    }
    const withAll = { ...base, surfaceOp: 'append', sourceEventSeqs: [7], ignorable: true }
    const envExpected = ['surfaceOp', 'sourceEventSeqs', 'ignorable']
    check('ENVELOPE_SCALARS 覆盖宿主信封的三个可选标量', [...ENVELOPE_SCALARS], envExpected)
    const slimmed = slimEvent(withAll)
    const skeleton = skeletonizeEvent(withAll)
    for (const key of ENVELOPE_SCALARS) {
      check(`slimEvent 保留信封标量 ${key}`, slimmed[key], withAll[key])
      check(`skeletonizeEvent 保留信封标量 ${key}`, skeleton[key], withAll[key])
    }
    check('无标量时 slimEvent 不凭空多键', ENVELOPE_SCALARS.every((key) => !Object.hasOwn(slimEvent(base), key)), true)
    check('无标量时 skeletonizeEvent 不凭空多键', ENVELOPE_SCALARS.every((key) => !Object.hasOwn(skeletonizeEvent(base), key)), true)
    check('ignorable 不得被写成 false', slimEvent(base).ignorable, undefined)
  }

  // ---- T-03 / T-04：真实 installWindowedLog 的出口不变量 ----
  //
  // 这一段不再手工复刻 windowize：用 `installWindowedLog` 对真实 Session 做窗口化，
  // 再验证「读/写出口拿到的是真身」。夹具：前 4,000 条纯 log-only，尾部 surface 段，
  // 因此 `boundary > 3000`、窗口化真的发生。
  {
    const { installWindowedLog } = await import('./lib/windowed-log.js')
    const events = []
    let seq = 0
    let turn = 0
    const push = (event) => { event.seq = seq++; events.push(event) }
    while (seq + 4 <= 4000) {
      turn += 1
      push({ type: 'turn/start', time: 2 + seq, data: { turn } })
      push({ type: 'step/start', time: 3 + seq, data: { turn, step: 1 } })
      push({ type: 'step/end', time: 4 + seq, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: 5 + seq, data: { turn, reason: { kind: 'completed' } } })
    }
    // ## T-03 夹具修正（2026-12-13，只改夹具，不改 windowed-log）
    //
    // 原夹具**没有任何消息事件之外的东西**：前 4,000 条是纯 turn/step，尾部只有
    // system/user/assistant 三条消息，**没有 request/header**，而且第一轮的
    // `turn/start` 从来没有对应的 `turn/end`。实测（远端 fp3 原始 diag）：
    //
    //     SHELL-BOUNDARY-UNKNOWN reason=empty-surface-nodes id=invarian
    //     at=lib/windowed-log.js:boundaryOf
    //     → SFP-WINDOW-FAILED-DISABLED → WINDOW-CHANNELS applied=none
    //
    // `session.surfaceManager.nodes` 为空（没有任何 surface 节点），`boundaryOf`
    // 按契约**必须**抛（不许用 `surfaceOp` 推断边界）；抛错后 `prepare` 按设计
    // "窗口化是纯优化、失败只降级" 永久禁用窗口化 → 没有骨架 → T-03 红。
    // 所以这不是 windowed-log 的缺口，是**夹具不满足窗口化的前置条件**（真实会话
    // 必然有 header 与 surface 节点）。
    //
    // 修法：`boundary` 只能来自**最终 surface 节点**，而 surface 节点只有消息事件
    // （system/user/assistant）会产生 —— `request/header` **不是** surface 事件，补它
    // 仍然 `empty-surface-nodes`（实测 `total=4001` 依旧抛 SHELL-BOUNDARY-UNKNOWN）。
    // 所以把尾部段的**开头的 system/message 上移**：它的 seq 成为 `min(surface.nodes)`
    // （> 3,000 → 窗口化真的发生），后面仍保持 `turn/start → step → user → assistant` 的
    // 合法顺序（user/assistant 必须在已开启的 turn/step 里）。
    turn += 1
    push({
      type: 'system/message', time: 6 + seq, surfaceOp: 'append',
      data: { message: { id: 'sys-inv', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
    })
    push({ type: 'turn/start', time: 7 + seq, data: { turn } })
    push({ type: 'step/start', time: 8 + seq, data: { turn, step: 1 } })
    push({
      type: 'user/message', time: 9 + seq, surfaceOp: 'append',
      data: { id: 'u-inv', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '不可丢的正文-INVARIANT' }] },
    })
    push({
      type: 'assistant/message', time: 10 + seq, surfaceOp: 'append',
      data: { turn, step: 1, stream: [], message: { id: 'a-inv', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答-INVARIANT' }] } },
    })
    push({ type: 'step/end', time: 11 + seq, data: { turn, step: 1 } })
    push({ type: 'turn/end', time: 12 + seq, data: { turn, reason: { kind: 'completed' } } })
    const total = events.length

    const DataCtor = host.sessionData?.ArraySessionData
    const dataService = {
      getState(data, key) {
        const source = Array.isArray(data?.events) ? data.events : []
        const headerEvent = [...source].reverse().find((event) => event?.type === 'request/header')
        const contextEvent = [...source].reverse().find((event) => event?.type === 'request/context')
        if (key === 'requestHeader') return { value: headerEvent?.data?.header ?? null, meta: {} }
        if (key === 'requestContext') return { value: contextEvent?.data ?? null, meta: {} }
        if (key === 'toolHistory') {
          const tools = headerEvent?.data?.header?.tools ?? []
          const ids = tools.map((_, index) => index)
          return { value: { pool: tools, active: ids, available: tools.map((tool) => tool.name), history: { tools: ids, updates: [] }, declared: {} }, meta: {} }
        }
        return undefined
      },
      getStates(data, keys) { return keys.map((key) => this.getState(data, key)) },
    }
    class InvariantStore {
      constructor() { this.map = new Map() }
      prepare(id, options) {
        const meta = options?.meta ?? { ...header, id }
        const seed = (options?.seed ?? []).map((event) => structuredClone(event))
        let session
        if (typeof DataCtor === 'function' && typeof S.Session?.fromData === 'function') {
          const data = new DataCtor({ header: meta, inheritedEventCount: options?.inheritedEventCount ?? 0, events: seed }, dataService)
          session = S.Session.fromData(data, { mode: 'create', projections })
        } else {
          session = S.Session.create(id, seed, meta, options?.inheritedEventCount, projections)
        }
        session.header = meta
        this.map.set(id, session)
        return session
      }
    }
    const store = new InvariantStore()
    /** T-05：出口兜底路径上出现过的 window 级失败行（分支退化成死代码 → 不为空）。 */
    const windowErrors = []
    const handle = installWindowedLog({
      sessions: store,
      windowEvents: 50,
      enabled: true,
      rangeRead: (session, from, to) => events.slice(from, to).map((event) => structuredClone(event)),
      diag: (line) => { if (line.includes('WINDOW-') && !line.includes('WINDOW-ARMED')) windowErrors.push(line) },
    })
    const live = store.prepare('session-invariant', {
      seed: events.map((event) => structuredClone(event)),
      meta: { ...header, id: 'session-invariant' },
    })
    const STATE = Symbol.for('dsh.sessionFirstpaint.windowState')
    const st = live[STATE]
    const skeletonSeq = live.log.findIndex((event) => isSkeletonEvent(event))
    check('T-03 真实 installWindowedLog 产生了骨架', skeletonSeq >= 0, true)
    if (st !== undefined && skeletonSeq >= 0) {
      check('T-04 eventAt(骨架 seq) 返回真身（含正文）',
        isDeepStrictEqual(live.eventAt(skeletonSeq), events[skeletonSeq]), true)
      const t04Actual = live.snapshotEvents(st.boundary, total)
      const t04Expected = events.slice(st.boundary, total)
      // data/窗口读面可以是惰性视图；逐条物化后比较内容，壳化会在此失败。
      check('T-04 snapshotEvents 读面返回真身', isDeepStrictEqual(Array.from(t04Actual), t04Expected), true)
      const derived = live.deriveMessages()
      const baseline = S.Session.create(
        'session-baseline', events.map((event) => structuredClone(event)),
        { ...header, id: 'session-baseline' }, undefined, projections,
      ).deriveMessages()
      check('T-04 deriveMessages 与未窗口化全量一致', isDeepStrictEqual(derived, baseline), true)
      if (typeof host.persistenceJsonl?.JsonlSessionPersistence !== 'function' || host.cordis?.Context === undefined) {
        skip('requireStoredLog 出口（宿主无 dsh-session-persistence-jsonl/cordis）')
      } else {
        const pdir = mkdtempSync(join(tmpdir(), 'firstpaint-persist-'))
        try {
          const pctx = new host.cordis.Context()
          const persistence = new host.persistenceJsonl.JsonlSessionPersistence(pctx, { root: pdir })
          const pheader = { version: 4, id: 'persist-contract', createdAt: 1, cwd: 'C:\\x', isSeeded: false }
          const handle = await persistence.create(pheader)
          const storedSeed = events.slice(0, 5).map((event) => structuredClone(event))
          await handle.append(storedSeed)
          await handle.flush()
          const stored = await persistence.requireStoredLog('persist-contract')
          check('requireStoredLog 真实持久化出口返回已落盘事件',
            Array.isArray(stored?.events) && stored.events.length === storedSeed.length && stored.events[0]?.seq === 0, true)
          await handle.close()
        } finally {
          rmSync(pdir, { recursive: true, force: true })
        }
      }
      // ---- X-02 出口兜底：**不做可达性断言**（2026-12-13 裁决，方案 A）----
      //
      // ## `readStagedPrefixReal` 的 staged 窗口在生产路径上**不可达**
      //
      // X-02 把「swap 换入 → commit」之间的前缀真身兜底放在 `swapPrefixes` 里，
      // 但它与窗口化状态**同生同灭**：`tryWindow` 里
      //
      //     swapPrefixes.set(session, …)      // lib/windowed-log.js:5054
      //     …  // 中间没有任何 yield / 回调 / 可重入点（同一次同步调用）
      //     swapPrefixes.delete(session)      // lib/windowed-log.js:5123（phase='commit'）
      //
      // 是**唯一**的一对 set/delete。`installWindowedLog` 返回的句柄不导出这张表
      // （闭包私有，`index.js` 零引用），所以**任何出口都不可能在这个窗口内被调用**
      // → `stats.exitStagedRealFallbacks` 恒 0 属**预期**，不是回归。
      //
      // 即便窗口可达，它也改变不了可观察结果：它按 `staged.sources.get(seq)` 定位来源，
      // 而该来源来自 `sourceIdOfSeq`，对自有段**直接返回本会话 id**（`:4182-4186`），
      // 于是候选只剩 `[session]` → 它发的单条 `rangeRead` 与 `holeRead` 的精确单条路线
      // **完全同源**。能拿到的一起拿到，拿不到的一起拿不到 ⇒ 冗余兜底。
      //
      // 远端实测（远端测试机，夹具同 T-03，4,007 条）三种触发方式 `stagedFallbacks` 增量全为 0：
      //   - 槽位换成**像真身**的普通对象 → 宿主 `eventAt` 当真身直接返回（它根本不是壳），旧断言因此红；
      //   - 槽位置 `undefined` → 走 `holeRead`（`reloads=1 holes=1`）；
      //   - 槽位换成**真壳** `markSkeleton(prefixShell(真身))` → 仍走 `holeRead`（`reloads=0`）。
      //
      // 结论：把断言改成「`eventAt` 能拿回真身」是**假绿**（它在 staged 分支不命中时也恒为真），
      // 所以删掉。下面只保留**能证明出口没退化**的回归断言。
      const deepSeq = 5 // 远在前缀区（< st.start），T-03 夹具里它已是骨架
      const realBackup = live.log[deepSeq]
      const windowErrorsBefore = windowErrors.length
      // 真壳（生产形态）：`markSkeleton(prefixShell(真身))`，确保出口**真的看到壳**而不是普通对象。
      live.log[deepSeq] = markSkeleton(prefixShell(events[deepSeq]), 'session-invariant')
      try {
        live.eventAt(deepSeq)
      } catch { /* 读不到也是合法 fail-closed；本段只关心是否留下 WINDOW-* 失败行 */ }
      live.log[deepSeq] = realBackup
      // 路由证据：出口兜底被删/退化会立刻红（正常只有 `WINDOW-FAST-RESTORE-SKIP` 与 `WINDOW-CHANNELS`）。
      const noWindowFailure = windowErrorsBefore === windowErrors.length
      check('T-05 出口兜底不产生 WINDOW-* 失败（分支未退化为死代码）', noWindowFailure, true)
    }
    handle.stop()
  }

  // ========================================================================
  // 第三部分：硬指标实测（用户红线 = 常驻内存不随会话规模持续上涨）
  //
  // 复跑方式：
  //   node --expose-gc test.mjs
  // 想只看这三项：
  //   node --expose-gc test.mjs 2>&1 | grep -A40 '硬指标'
  // ========================================================================
  if (typeof globalThis.gc === 'function') {
    const { installWindowedLog } = await import('./lib/windowed-log.js')
    const STATE = Symbol.for('dsh.sessionFirstpaint.windowState')
    const heapMB = () => { globalThis.gc(); return process.memoryUsage().heapUsed / 1048576 }

    /**
     * 造一个「真实形态」会话：**前段纯日志 + 后段 surface 消息**。
     *
     * ## 为什么前段必须是非 surface 区段（2026-12-10 修：② 一直"崩溃"的真因）
     *
     * 旧夹具在 **seq 0** 就放 `system/message`（带 `surfaceOp:'append'`），于是
     * `min(surface.nodes) = 0` → `boundary = 0` → `tryWindow` 在 `if (start <= 0)`
     * 打 `WINDOW-NOOP` 直接 `return false`，那行 `defineProperty(session, STATE, …)`
     * 根本没执行 → `session[STATE]` 整体不存在。后面的 `st.rangesBudget` / `st.ranges`
     * 于是全成 `TypeError`：**把「夹具没窗口化」伪装成「产品崩溃」**，还吞掉了
     * 文件里它之后的所有用例（实测只跑到第 ① 组就断）。
     *
     * 现在：先灌 ~5,000 条**非 surface** 的纯日志（turn/start、step/start/end、
     * turn/end；turn 严格递增——重复 `turn/start{turn:1}` 不合规），再开 surface 段
     * （完整的 turn/start → step/start → user/message → step/end → turn/end），
     * 使 `min(surface.nodes) ≈ 5,000 > 0` → `boundary > 0` → 窗口化真正生效。
     */
    function makeLive(n, tag) {
      const out = []
      let s = 0
      const push = (e) => { e.seq = s++; out.push(e) }
      let turn = 0
      // ---- 前段：纯日志（不进 surface），约 min(3,000, n/3) 条 ----
      // 注意：`system/message` 是 surface-eligible 类型，宿主校验要求它**必须**带
      // `surfaceOp`（"requires a surfaceOp marker"），所以首条不能放它 —— 前缀只是
      // turn/step 这些非 surface 类型（`min(surface.nodes)` 因而 ≈ 5,000）。
      const prefixTurns = Math.floor(Math.max(0, Math.min(3000, Math.floor(n / 3) - 1)) / 4)
      for (let index = 0; index < prefixTurns && s < n; index += 1) {
        turn += 1
        push({ type: 'turn/start', time: 2 + s, data: { turn } })
        push({ type: 'step/start', time: 3 + s, data: { turn, step: 1 } })
        push({ type: 'step/end', time: 4 + s, data: { turn, step: 1 } })
        push({ type: 'turn/end', time: 5 + s, data: { turn, reason: { kind: 'completed' } } })
      }
      // ---- 后段：surface 段（每轮 6 条，system/user 消息进 surface） ----
      let surfaceStarted = false
      while (s < n) {
        turn += 1
        push({ type: 'turn/start', time: 6 + s, data: { turn } })
        push({ type: 'step/start', time: 7 + s, data: { turn, step: 1 } })
        if (!surfaceStarted) {
          surfaceStarted = true
          push({
            type: 'system/message', time: 8 + s, surfaceOp: 'append',
            data: { message: { id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
          })
        }
        push({
          type: 'user/message', time: 9 + s, surfaceOp: 'append',
          data: { id: `${tag}-u${s}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `正文 ${s} `.repeat(8) }] },
        })
        push({ type: 'step/end', time: 10 + s, data: { turn, step: 1 } })
        push({ type: 'turn/end', time: 11 + s, data: { turn, reason: { kind: 'completed' } } })
      }
      return out.slice(0, n)
    }

    /**
     * 造一个最小 SessionStore。
     *
     * **必须用 class**：`installWindowedLog` 靠 `prototypeWith(sessions, 'prepare')`
     * 找原型链上的方法；对象字面量的 `prepare` 是自有属性，装在原型上的补丁
     * 会被自有属性遮蔽，窗口化根本不生效（踩过一次）。
     */
    class MemStore {
      constructor(events) {
        this.map = new Map()
        this.src = events
      }
      prepare(id, options) {
        const meta = options?.meta ?? { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
        const session = S.Session.create(id, options?.seed, meta, options?.inheritedEventCount, [])
        session.header = meta
        session.__src = this.src
        this.map.set(id, session)
        return session
      }
    }
    const makeStore = (events) => new MemStore(events)

    const header = { version: 4, id: 'session-mem', createdAt: 1, cwd: 'C:\\x', isSeeded: false }

    console.log('\n硬指标（红线：常驻不随会话规模持续上涨）')

    // ---- ③ 线性斜率（**真 heap**，不是 JSON 字节） ----
    //
    // 这里以前是 `Buffer.byteLength(JSON.stringify(e))` 累加成「骨架常驻 MB」，
    // 那个数是 **JSON 文本字节**，V8 实堆是它的 1.8~2.1 倍（对象头 16B + 3 个
    // 属性槽 + 字符串对象头），所以旧报的 B/event 只有真值的一半左右。
    //
    // 验收口径（2026-12-08 定案）：
    //   (a) 绝对常驻 MB —— 每个 n 各报一次，这是主验收数
    //   (b) heap 斜率 B/event —— 诚实记录，**不设上限阈值**（Θ(n) 是宿主
    //       `seq = log.length` + 稠密数组契约强制的，斜率只能压不能消）
    //   (c) 3 轮 GC 收敛 —— 见 ①
    //
    // 为什么不是 O(1)：见 FALLBACK 决定的实测依据 —— 磁盘回填方案在本机
    // zstd 帧粒度下（48,544 帧装 100,975 条，中位数 2 条/帧）一次全量遍历
    // 要 5,816 ms，比 `Session.create` 还慢 2.7 倍，故只能走 Θ(n) + 小常数。
    {
      // 每个 n 都在**全新子进程**里量 —— 子进程跑的就是本文件自己的
      // `--mem-worker <n>` 分支（以前是 `tools/mem-worker.mjs`，但 `tools/`
      // 不进发布包，干净 clone 上这一节会整片挂掉）。
      //
      // 为什么不能同进程连测：上一轮 `Session.create` 的深拷贝/冻结产物在量
      // 下一个 n 的 `base` 时还没被 GC 回收，`base` 被抬高、`resident` 被压小
      // —— 实测 100k 那一行只报 0.49 MB，斜率算成 −7.3 B/ev（负数）。
      // `tools/host-contract.mjs` 早记过这条方法论：**每形态独立子进程，
      // 纯净进程里才是真值**。
      const selfPath = fileURLToPath(import.meta.url)
      const rows = []
      const workerFailure = []
      // ---- 夹具：**自包含合成会话**（2026-12-12 修，T-01）----
      //
      // 不再读 `~/.dsh/sessions`：worker 内部用 `makeLive(n)` 造「长 log-only 前缀 +
      // 尾部 surface 段」，surface 起点 > 3000，能真正触发窗口化。每个 n 仍在全新
      // 子进程里量（沿用原方法论）。
      //
      // ## 子进程 stdio 用**文件 fd**，不用管道（T-02 / 沙箱 EPERM）
      //
      // 沙箱下 `spawnSync(..., { encoding: 'utf8' })` 的管道 stdio 会被拒绝
      // （EPERM，status=null、stderr 空）。这里把 stdout/stderr 都重定向到 %TEMP%
      // 的文件 fd，父进程读文件，避免命名管道；失败时打印 run.error/signal。
      const sizes = [10000, 30000, 60000]
      const fixtureDir = mkdtempSync(join(tmpdir(), 'fp-mem-'))
      try {
        for (const n of sizes) {
          const outPath = join(fixtureDir, `mem-${n}.json`)
          const fd = openSync(outPath, 'w')
          let run
          try {
            run = spawnSync(process.execPath, ['--expose-gc', selfPath, '--mem-worker', String(n)], {
              stdio: ['ignore', fd, fd],
              timeout: 600000,
            })
          } finally {
            closeSync(fd)
          }
          const output = readFileSync(outPath, 'utf8').trim()
          const lastLine = output.split('\n').filter((l) => l !== '').at(-1)
          let row
          try {
            row = JSON.parse(lastLine)
          } catch {
            row = undefined
          }
          if (row === undefined) {
            workerFailure.push(n)
            const code = run?.error?.code ?? '(no-error)'
            console.error(`     n=${n} 子进程失败：status=${String(run?.status)} signal=${String(run?.signal)} error=${code}`
              + `${run?.error?.message ? ` ${run.error.message}` : ''}`
              + (code === 'EPERM' ? '（沙箱禁止管道 stdio；本测已改用文件 fd 重定向）' : ''))
            continue
          }
          rows.push(row)
          check(`n=${row.n} 量到的是窗口化骨架形态（skels=${row.skels}, start=${row.startSeq}, keep=${row.keepSize}, logLen=${row.logLen}）`,
            row.skels === row.startSeq - row.keepSize
              && row.skels > 0
              && row.logLen === row.n + 1, true)
        }
      } finally {
        rmSync(fixtureDir, { recursive: true, force: true })
      }
      check('硬指标子进程全部可派生并返回结果', workerFailure.length === 0, true)
      const mb = (r) => r.resident / 1048576
      const slope = rows.length >= 2
        ? (rows.at(-1).resident - rows[0].resident) / (rows.at(-1).n - rows[0].n)
        : Number.NaN
      console.log('     事件数   logLen   骨架数   绝对常驻 MB   真 heap B/event')
      for (const r of rows) {
        console.log(`     ${String(r.n).padStart(7)} ${String(r.logLen).padStart(8)}`
          + ` ${String(r.skels).padStart(8)}`
          + ` ${mb(r).toFixed(2).padStart(13)}`
          + ` ${String(Math.round(r.resident / r.n)).padStart(16)}`)
      }
      console.log(`     实测斜率 ≈ ${slope.toFixed(1)} 真 heap B/event`
        + `（每 10 万条 ≈ ${(slope * 1e5 / 1048576).toFixed(1)} MB；`
        + `外推 100 万条 ≈ ${(slope * 1e6 / 1048576).toFixed(0)} MB）`)
      check('常驻随 n 严格递增（绝对常驻 MB 是主验收数）',
        rows.length >= 2 && rows.every((r, i) => i === 0 || r.resident > rows[i - 1].resident), true)
      check('斜率是有限正数（Θ(n) 诚实线性，不设上限阈值）', Number.isFinite(slope) && slope > 0, true)
    }
    // ---- ① 3 轮 open 的 heap 增量必须收敛 ----
    {
      const events = makeLive(30000, 'conv')
      const store = makeStore(events)
      const handle = installWindowedLog({
        sessions: store, windowEvents: 2000, enabled: true,
        rangeRead: (session, from, to) => events.slice(from, to).map((e) => structuredClone(e)),
        diag: () => {},
      })
      const deltas = []
      for (let round = 0; round < 3; round++) {
        const before = heapMB()
        const live = store.prepare('session-conv', { seed: events.map((e) => ({ ...e })), meta: { ...header, id: 'session-conv' } })
        void live.snapshotEvents(0, live.seq)
        deltas.push(heapMB() - before)
        store.map.delete('session-conv')
      }
      console.log(`     3 轮 open 的 heap 增量：${deltas.map((d) => d.toFixed(2)).join(' → ')} MB`)
      check('第 3 轮增量 ≈ 0（不随时间累加）', Math.abs(deltas.at(-1)) < 5, true)
      handle.stop()
    }

    // ---- ② 上翻窗必须硬上限 + 可回收 ----
    {
      const events = makeLive(20000, 'cap')
      const store = makeStore(events)
      /** ② 自己的 diag 缓冲：夹具没窗口化时用它把 `WINDOW-NOOP` / `WINDOW-FAIL` 打出来。 */
      const capDiag = []
      const handle = installWindowedLog({
        sessions: store, windowEvents: 2000, enabled: true,
        rangeRead: (session, from, to) => events.slice(from, to).map((e) => structuredClone(e)),
        diag: (line) => { capDiag.push(String(line)) },
      })
      const live = store.prepare('session-cap', { seed: events.map((e) => ({ ...e })), meta: { ...header, id: 'session-cap' } })
      const st = live[STATE]
      // ## 空值保护（2026-12-10）：`st` 不存在 ≠ 产品崩溃
      //
      // `tryWindow` 在 `start <= 0`（boundary=0 / 会话太小）时打 `WINDOW-NOOP` 后
      // **直接返回**，`defineProperty(session, STATE, …)` 根本没执行 —— 这是设计
      // （packed/compact 路径也有意不写 STATE），不是产品 bug。旧代码直接
      // `st.rangesBudget` 会抛 TypeError，把整个文件后面的用例全部吞掉。
      // 所以：先断言夹具确实窗口化了；不成立就**跳过**后续 `st.*` 断言并说明原因。
      // 后续 4 条断言一字未改。
      const windowed = st !== undefined
      check('夹具确实窗口化了（boundary>0 → STATE 存在）', windowed, true)
      if (!windowed) {
        const windowLines = capDiag.filter((line) => /WINDOW-(NOOP|FAIL|SKIP)/u.test(line))
        console.log(`     夹具未窗口化，跳过 4 条 st.* 断言（段数上限 / 总字节淘汰 / wide 释放 / rangesBudget）`
          + `；WINDOW diag=${windowLines.length === 0 ? '（无）' : windowLines.slice(0, 3).join(' | ')}`)
      } else {
        check('窗口状态可读且预算 64MB', st?.rangesBudget, 64 * 1024 * 1024)
        for (let i = 0; i < 10; i++) handle.materialize(live, i * 200, i * 200 + 200)
        check('普通浏览段数上限 = 2', st.ranges.length <= 2, true)
        {
          const saved = st.rangesBudget
          st.rangesBudget = 2048
          for (let i = 0; i < 6; i++) handle.materialize(live, i * 200, i * 200 + 200)
          const kept = st.ranges.length
          st.ranges = []
          st.rangesBudget = saved
          check('总字节超预算会淘汰（预算 2KB 时 ≤2 段）', kept <= 2, true)
        }
        live.snapshotEvents(0, live.seq)
        const wideLeft = st.ranges.filter((r) => r.wide === true).length
        check('整段回填后 wide 段被释放（不再永久驻留）', wideLeft, 0)
      }
      handle.stop()
    }
  } else {
    skip('硬指标用例（需要 `node --expose-gc test.mjs`）')
  }
}

// ==========================================================================
// 第四部分：`memoHeapHighWaterMb` 兜底阀（已接上，必须真的生效）
//
// 判定（2026-12-08，修正了上一版「删掉」的错误结论）：这是**兜底阀**，不是重复项。
//   上一版的错在把 GC 当成了回收：
//     - heapGuardMb（2800）触发 HeapProfiler.collectGarbage，只能收**垃圾**；
//       coldLogMemo 仍持有引用的解码结果对它来说全都可达，一个字节也收不掉。
//     - memoHeapHighWaterMb（3000）触发 evictTo(budget/2)，即主动放弃缓存引用，
//       这才是唯一能把「缓存占着的活对象」还回去的动作。
//   两级做不同性质的事，「先便宜（顺序 GC，无代价）后贵（主动驱逐，牺牲命中率）」，
//   所以兜底阀水位高于 GC 水位是设计。
// 2026-12-04 那次「泄压纯负收益」的日志是 used=10MB 的退化场景（缓存几乎空着，
// 砍半预算当然 0 收益），不能用来判机制无效 —— 下面专门造 near-budget 场景量 reclaimed。
//
// 这一段守五件事：
//   1. index.js 会解析 memoHeapHighWaterMb 并传进 installMemoBudget（接上了）
//   2. MEMO_BUDGET_DEFAULTS.heapHighWaterBytes 有正经默认值（不是 undefined）
//   3. 缓存接近 budgetBytes + 堆过水位 → 真的释放，diag 的 reclaimed > 0
//   4. 不传该配置时走默认 2600 MB，正常态不触发、不误伤预算内的条目
//   5. 冷却生效：短时间内不连续泄压（防抖动）
// ==========================================================================
console.log('\n兜底阀 memoHeapHighWaterMb（接上并生效）')
{
  const { readFileSync } = await import('node:fs')
  const { installMemoBudget, MEMO_BUDGET_DEFAULTS } = await import('./lib/memo-budget.js')
  const { isLazyEventsView } = await import('./lib/seq-view.js')
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')

  // ---- 1. 接线确实在（接线被拿掉时这 3 条必红）----
  check('index.js 会解析 memoHeapHighWaterMb', /config\?\.memoHeapHighWaterMb/.test(source), true)
  check('index.js 会把 heapHighWaterBytes 传给 installMemoBudget',
    /heapHighWaterBytes\s*:\s*resolveMemoHighWater\(config\)/.test(source), true)
  check('index.js 的解析函数回落到默认值', /resolveMemoHighWater/.test(source), true)

  // ---- 2. 默认值不是 undefined ----
  const DEFAULT_HIGH_WATER = 2600 * 1024 * 1024
  check('MEMO_BUDGET_DEFAULTS.heapHighWaterBytes 不是 undefined',
    Object.hasOwn(MEMO_BUDGET_DEFAULTS, 'heapHighWaterBytes') && MEMO_BUDGET_DEFAULTS.heapHighWaterBytes !== undefined, true)
  check('默认高水位 = 2600 MB（与默认预算 900 MB 相称）',
    MEMO_BUDGET_DEFAULTS.heapHighWaterBytes, DEFAULT_HIGH_WATER)

  // ## issue #13 第 4.2 条（2026-12-14）：夹具同步到**视图 API**。
  //
  // `40f9cdd` 之后 `coldLogMemo` **只收视图条目**：`toColdLogMemoValue` 要求
  //   - `persistence.root` 存在（否则 `viewSessionsRoot === undefined` → 返回 undefined，即"不缓存"）；
  //   - 且 `resolveBoundary(id)` 能给出 boundary（否则 `memoNoBoundary`，同样不缓存）。
  // 旧夹具两者都没给 ⇒ 插进去的条目全被丢弃（"期望 2 实得 0"即此因）。
  // 现在：root 指向临时目录、resolveBoundary 恒返回 0（前缀为零 → 整段进 tail 视图）。
  const VIEW_ROOT = mkdtempSync(join(tmpdir(), 'firstpaint-memo-view-'))
  const resolveBoundaryZero = () => 0
  /** 最小宿主：与真实 persistence 同形（实例自有 `coldLogMemo`，方法在原型上）。 */
  class FakePersistence {
    constructor() { this.coldLogMemo = new Map(); this.root = VIEW_ROOT }
    open() { return Promise.resolve() }
    memoizeStoredLog(id, value) {
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, value)
    }
  }
  // 630 事件 × 4600 B ≈ 2.76 MB / 条。
  const covered = (n) => ({ events: Array.from({ length: n }, (_, index) => ({ seq: index })) })
  const MB = 1024 * 1024

  // ---- 3. near-budget 场景：真的释放，reclaimed > 0 ----
  //
  // ## issue #13 第 4.2 条（2026-12-14）：**预算口径随视图一起改**
  //
  // 视图条目每条只算 8 B/引用：630 条 ≈ 5,040 B（旧夹具是 630×4600 ≈ 2.9 MB）。
  // 若预算仍取 8 MB，3 条视图只占 ≈15 KB，**永远不会超预算** → 兜底阀不触发、
  // 断言全红（"reclaimed 期望 true 实得 false"）。
  // 所以预算必须按**视图口径**给：3 条 ≈ 15,120 B，取 8 KB 使第 4 条（110×8=880 B）
  // 恰好把用量推过预算；水位仍用 1 字节让压力必然成立。**语义与断言强度不变**。
  {
    const persistence = new FakePersistence()
    const lines = []
    persistence.coldLogMemo.set('a', covered(630))
    persistence.coldLogMemo.set('b', covered(630))
    persistence.coldLogMemo.set('c', covered(630))
    const handle = installMemoBudget({
      persistence,
      diag: (line) => lines.push(line),
      // 视图口径预算：3×630×8 = 15,120 B 已超 8 KB；插入 d（110×8=880 B）继续推高。
      budgetBytes: 8 * 1024,
      heapHighWaterBytes: 1, // 1 字节 → 本进程任何时刻都算「堆过水位」，只为本用例触发
      resolveBoundary: resolveBoundaryZero, // D1：视图条目需要 boundary（0 = 全进 tail 视图）
    })
    check('ARMED 行带上了生效的高水位与冷却',
      lines.some((line) => line.startsWith('MEMOBUDGET-ARMED') && line.includes('pressureHighWater=0MB') && line.includes('pressureCooldown=10s')), true)
    const beforeInsert = handle.stats()
    // 插入第 4 条（880 B 视图引用）：用量已超 8 KB 预算且堆过水位 → 兜底阀砍到半预算（4 KB）。
    persistence.memoizeStoredLog('d', covered(110))
    const after = handle.stats()
    const pressure = lines.find((line) => line.startsWith('MEMOBUDGET-PRESSURE'))
    check('触发时输出了 MEMOBUDGET-PRESSURE', pressure !== undefined, true)
    check('diag 格式含 heap/used/after/reclaimed 四项',
      typeof pressure === 'string' && /^MEMOBUDGET-PRESSURE heap=\d+MB used=\d+MB after=\d+MB reclaimed=\d+MB/.test(pressure), true)
    const reclaimedMb = Number(/(?:^|\s)reclaimed=(\d+)MB/.exec(pressure ?? '')?.[1] ?? -1)
    console.log(`     实测：${pressure ?? '(无 PRESSURE 行)'}`)
    // ## issue #13 第 4.2 条：视图口径下**不能再用 MB 取整判"是否释放"**。
    //
    // 视图条目每条只占 5040 B，一次驱逐 ≈ 5 KB，`reclaimed=XMB` 取整后**必然是 0** ——
    // 那不是"没生效"，是单位太粗（旧夹具的 2.76 MB 真身才有 MB 量级）。
    // 断言强度**提高**：改为直接看**字节级 reclaimed**（`pressureReclaimedBytes` 精确比较）+
    // **宿主缓存确实少了一条**（行为证据），不再依赖取整后的诊断字段。
    check('真的驱逐了条目（字节级 reclaimed > 0，不是空转）', after.pressureReclaimedBytes > 0, true)
    check('宿主缓存确实变少了（entries 下降或条目被移除）',
      persistence.coldLogMemo.size < beforeInsert.entries + 1, true)
    check('stats 记录到泄压命中与累计回收量',
      after.pressureHits === 1 && after.pressureReclaimedBytes > 0, true)
    check('缓存真的被砍到半预算以内', after.usedBytes <= 4 * MB, true)
    // ## issue #13 第 4.2 条：**视图条目**口径。
    //
    // `40f9cdd` 之后 `coldLogMemo` 存的是**边界视图**（`makeLazyEventsView`），
    // `estimateBytes` 对视图只算 **8 B/条引用**（不再按 4600 B/事件 估算）。
    // 所以"被放弃的是最旧那条 b（630 条）"仍成立，但字节数是 `630 × 8`，不是 `630 × 4600`。
    // 断言强度不变（精确相等）：只是把口径从"真身体积"换成"视图引用体积"，
    // 并**新增**两条视图断言（这正是 issue 要的"断言视图条目 + memoFullArrays===0"）。
    const VIEW_BYTES_PER_EVENT = 8
    check('被放弃的是最旧那条（正是 reclaimed 的来源）',
      after.pressureReclaimedBytes, 630 * VIEW_BYTES_PER_EVENT)
    check('缓存里少了一条引用（旧条目已让出）', persistence.coldLogMemo.has('b'), false)
    check('缓存条数 = 插入 1 条 - 驱逐 1 条（净不变）',
      persistence.coldLogMemo.size, beforeInsert.entries)
    // 预算被砍到 4 KB：剩下的只有 d（880 B）；c 也被让出（5040 > 4096）。
    check('剩余用量 = 仅 d 的视图引用体积',
      after.usedBytes, 110 * VIEW_BYTES_PER_EVENT)
    check('被丢弃的不是刚插入的那条', persistence.coldLogMemo.has('d'), true)
    // ---- 视图口径硬断言（issue #13 第 4.2 条核心要求）----
    check('memo 里存的是**视图条目**（不是整段真数组）',
      isLazyEventsView(persistence.coldLogMemo.get('d')?.events), true)
    check('memoFullArrays === 0（没有任何条目退化为整段真数组）',
      after.memoFullArrays, 0)
    check('memoViewEntries 随条目增长（视图路径确实被走）',
      after.memoViewEntries > 0, true)

    // ---- 5. 冷却：紧接着再插入一条（又会把 used 推高），不应立刻二次泄压 ----
    persistence.memoizeStoredLog('e', covered(630))
    const pressureLines = lines.filter((line) => line.startsWith('MEMOBUDGET-PRESSURE'))
    check('冷却期内不连续泄压（10s 内只触发一次）', pressureLines.length, 1)
    handle.stop()
  }

  // ---- 4. 不传配置：走默认 2600 MB，正常态不触发、不误伤 ----
  {
    const persistence = new FakePersistence()
    const lines = []
    const handle = installMemoBudget({
      persistence,
      diag: (line) => lines.push(line),
      budgetBytes: 8 * MB,
      resolveBoundary: resolveBoundaryZero,
    })
    check('不传时 stats 高水位 = 默认 2600 MB', handle.stats().heapHighWaterBytes, DEFAULT_HIGH_WATER)
    persistence.memoizeStoredLog('a', covered(630))
    persistence.memoizeStoredLog('b', covered(630))
    const st = handle.stats()
    check('预算内的条目不会被兜底阀误伤', st.entries, 2)
    check('没到水位时不产生 PRESSURE', lines.some((line) => line.startsWith('MEMOBUDGET-PRESSURE')), false)
    check('没到水位时不记泄压命中', st.pressureHits, 0)
    handle.stop()
  }

  // ---- 5. 宿主直接删 coldLogMemo 后的账本对账（PR #7）----
  // 宿主的 persistBatch / persistHeader / truncateTornTail 会绕过 memoizeStoredLog
  // 直接 coldLogMemo.delete(id)，这里守「账本跟着归零」且「不去篡改宿主 Map」。
  console.log('\nmemo 账本对账（宿主直接删除 coldLogMemo 条目）')
  {
    const { installMemoBudget } = await import('./lib/memo-budget.js')
    const memo = new Map()
    class FakePersistence {
      // issue #13 第 4.2 条：视图 API 需要 root（否则条目不被缓存 → entries 恒 0）。
      constructor() { this.coldLogMemo = memo; this.root = VIEW_ROOT }
      memoizeStoredLog(id, value) { memo.set(id, value) }
    }
    const p = new FakePersistence()
    const mb = installMemoBudget({
      persistence: p,
      diag: () => {},
      budgetBytes: 50 * MB,
      resolveBoundary: resolveBoundaryZero,
    })
    p.memoizeStoredLog('s1', { events: [{ seq: 0 }, { seq: 1 }] })
    p.memoizeStoredLog('s2', { events: [{ seq: 0 }] })
    check('写入两条后账本 entries=2', mb.stats().entries, 2)

    // 模拟宿主 persistBatch 直接 coldLogMemo.delete(id)
    memo.delete('s1')
    memo.delete('s2')
    const afterHostDelete = mb.stats()
    check('宿主删缓存后对账 entries 归零', afterHostDelete.entries, 0)
    check('宿主删缓存后对账 usedBytes 归零', afterHostDelete.usedBytes, 0)
    check('未篡改宿主 coldLogMemo.delete 方法', memo.delete === Map.prototype.delete, true)
    mb.stop()
  }
}

// ==========================================================================
// 第五部分：slim-memo 正文补全闭环（PR #4，迁移到 0.5.9 结构）
//
// 守的是 issue #3：历史会话 / 热开 / 翻页正文全空。PR #4 的 8 条诉求里
// 6 条在 0.5.9 仍然成立，这里逐条上锁。另 2 条（标记改 WeakSet / 冷会话
// `prepare` 识别）早已在主树落地，用例只在前面「缺陷 A/C」处守着
// `snapshotJsonValue` 不许变 undefined —— 那是本 PR 最危险的「合入即回退」
// 陷阱，任何把标记退回自有 Symbol 键的改动都会把它打红。
// ==========================================================================
{
  const { slimEvent, isSlimmedEvent } = await import('./lib/slim-events.js')
  const { installSlimMemo } = await import('./lib/slim-memo.js')
  const { installSurfaceBody, seedLooksSlim } = await import('./lib/surface-body-patch.js')
  const { SurfaceBodyLoader, SURFACE_LOADED } = await import('./lib/surface-body.js')
  const { installWriteGuard, isPlaceholderBody, writeGuardInstallStats } = await import('./lib/write-guard.js')
  const { installHistoryCap } = await import('./lib/history-cap.js')

  const root = mkdtempSync(join(tmpdir(), 'firstpaint-refill-'))
  try {
    const slimHeader = (id) => ({ version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false, delegationDepth: 0 })

    console.log('\n用例 14：瘦身标记继承，且仍然零自有 Symbol 键（PR #4 诉求 1）')
    {
      const origUser = {
        type: 'user/message',
        seq: 0,
        time: 1,
        surfaceOp: 'append',
        data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', source: { kind: 'file' } }, { type: 'text', text: '真实文本' }] },
      }
      const once = slimEvent(origUser)
      const twice = slimEvent(once)
      check('首次瘦身带标记', isSlimmedEvent(once), true)
      check('二次瘦身继承标记（否则写盘防护漏判空正文）', isSlimmedEvent(twice), true)
      check('二次瘦身仍零自有 Symbol 键', Reflect.ownKeys(twice).every((k) => typeof k !== 'symbol'), true)
      if (host !== undefined) {
        // 陷阱本身：宿主 `snapshotJsonValue` 拒绝任何自有 Symbol 键。
        check('snapshotJsonValue(二次瘦身) 不是 undefined（陷阱守门）', host.values.snapshotJsonValue(twice) !== undefined, true)
      }
      const ptc = slimEvent({
        type: 'tool/ptc-dispatch',
        seq: 1,
        time: 2,
        data: { name: 'exec', content: [{ type: 'text', text: '工具输出' }] },
      })
      check('tool/ptc-dispatch 瘦身后也带标记', isSlimmedEvent(ptc), true)
      check('ptc-dispatch 的 content 被清成空数组', ptc.data.content, [])
      if (host !== undefined) {
        check('snapshotJsonValue(瘦身 ptc-dispatch) 不是 undefined', host.values.snapshotJsonValue(ptc) !== undefined, true)
      }
    }

    console.log('用例 15：slim-memo 跳过已瘦身条目（PR #4 诉求 2）')
    {
      const memo = new Map()
      class FakePersistence {
        constructor() { this.coldLogMemo = memo }
        memoizeStoredLog(id, stored) { memo.set(id, stored) }
      }
      const persistence = new FakePersistence()
      const slimMemo = installSlimMemo({ persistence, diag: () => {} })
      const orig = {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '正文' }] },
      }
      persistence.memoizeStoredLog('s1', { events: [orig] })
      const first = memo.get('s1')
      check('首次瘦身打上 slim=true', first.slim, true)
      check('首次瘦身事件进标记表', isSlimmedEvent(first.events[0]), true)
      persistence.memoizeStoredLog('s2', first)
      const second = memo.get('s2')
      check('已瘦身对象直接透传（不再产生第二份拷贝）', second === first, true)
      check('透传事件标记仍在', isSlimmedEvent(second.events[0]), true)
      const stats = slimMemo.stats()
      check('透传计入 skipped', stats.skipped, 1)
      check('透传不重复累加 slimmed', stats.slimmed, 1)
      slimMemo.stop()
    }

    console.log('用例 16：seed 改认标记，不再靠单块空文本猜（PR #4 诉求 3）')
    {
      const slimMulti = slimEvent({
        type: 'assistant/message',
        seq: 0,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a1',
            role: 'assistant',
            content: [
              { type: 'reasoning', text: '想' },
              { type: 'text', text: '答' },
              { type: 'tool-call', callId: 'c1', name: 't' },
            ],
          },
          stream: [],
        },
      })
      check('认出多块 / 混合块瘦身事件（旧启发式漏判）', seedLooksSlim([slimMulti]), true)
      check('未瘦身的 seed 判 false', seedLooksSlim([{
        type: 'user/message', seq: 1, time: 1, data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'x' }] },
      }]), false)
      check('宿主本来就空的单块空文本不再误判为瘦身', seedLooksSlim([{
        type: 'user/message', seq: 2, time: 1, data: { id: 'u3', role: 'user', content: [{ type: 'text', text: '' }] },
      }]), false)

      let loader1 = 0
      let loader2 = 0
      class FakeSessions {
        prepare(_id, options) {
          return { id: 's', log: [...(options?.seed ?? [])], derived: [], derivedNodes: 0, derivedGeneration: 0, surface: { nodes: [0] } }
        }
      }
      const sessions = new FakeSessions()
      const stop1 = installSurfaceBody({
        sessions,
        loader: { load: () => { loader1 += 1; return true }, snapshot: () => ({ nodes: 0, replaced: 0, ms: 0 }) },
        diag: () => {},
      })
      const stop2 = installSurfaceBody({
        sessions,
        loader: { load: () => { loader2 += 1; return true }, snapshot: () => ({ nodes: 0, replaced: 0, ms: 0 }) },
        diag: () => {},
      })
      sessions.prepare('s', { seed: [slimMulti] })
      check('重复安装后切换到新 holder.loader（旧代码写 existing.loader 无效）', [loader1, loader2], [0, 1])
      stop2()
      stop1()
    }

    console.log('用例 17：回盘失败不锁死会话，可重试（PR #4 诉求 4）')
    {
      const realMulti = {
        type: 'assistant/message',
        seq: 0,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '真身正文' }] },
          stream: [],
        },
      }
      const missing = new SurfaceBodyLoader({ sessionsRoot: root, diag: () => {} })
      const missingSession = {
        id: 'session-not-on-disk',
        log: [slimEvent(realMulti)],
        derived: [],
        derivedNodes: 0,
        derivedGeneration: 0,
        surface: { nodes: [0] },
      }
      check('文件不存在时回盘返回 false', missing.load(missingSession), false)
      check('失败时不写 SURFACE_LOADED（否则永不再试）', missingSession[SURFACE_LOADED], undefined)

      const retryDir = join(root, 'ws1', 'session-retry')
      mkdirSync(retryDir, { recursive: true })
      writeLog(retryDir, slimHeader('session-retry'), [[realMulti]])
      const retrySession = {
        id: 'session-retry',
        log: [slimEvent(realMulti)],
        derived: [],
        derivedNodes: 0,
        derivedGeneration: 0,
        surface: { nodes: [0] },
      }
      const retry = new SurfaceBodyLoader({ sessionsRoot: root, diag: () => {} })
      check('文件落盘后同一 session 重试成功', retry.load(retrySession), true)
      check('重试补回正文', retrySession.log[0].data.message.content[0].text, '真身正文')
      check('补全后才打 SURFACE_LOADED', retrySession[SURFACE_LOADED], true)
    }

    console.log('用例 18：write-guard 认 tool/ptc-dispatch 且不叠包（PR #4 诉求 5）')
    {
      const ptcSlim = slimEvent({
        type: 'tool/ptc-dispatch',
        seq: 0,
        time: 1,
        data: { name: 'exec', content: [{ type: 'text', text: '工具输出' }] },
      })
      check('isPlaceholderBody 认出瘦身 ptc-dispatch（旧白名单漏放）', isPlaceholderBody(ptcSlim), true)
      check('isPlaceholderBody 对普通事件仍为 false', isPlaceholderBody({ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } }), false)

      class FakeWriter {
        async persistBatch() { return 'written' }
      }
      const writer = new FakeWriter()
      const original = FakeWriter.prototype.persistBatch
      const stop1 = installWriteGuard({ persistence: writer, sessionsRoot: root, diag: () => {} })
      const afterFirst = FakeWriter.prototype.persistBatch
      const stop2 = installWriteGuard({ persistence: writer, sessionsRoot: root, diag: () => {} })
      check('二次安装先摘旧闭包、再装新包装（不再是空 disposer）',
        FakeWriter.prototype.persistBatch !== afterFirst
          && writeGuardInstallStats().detached > 0
          && FakeWriter.prototype[Symbol.for('dsh.sessionFirstpaint.writeGuard')]?.wrapped
            === FakeWriter.prototype.persistBatch,
        true)

      let threw
      try {
        await writer.persistBatch({ id: 'session-nofile' }, [ptcSlim])
      } catch (error) {
        threw = /WRITEGUARD|seq gap|refus/i.test(String(error?.message ?? '')) ? 'refused' : String(error?.message)
      }
      check('补不到真身时整批拒绝，绝不把空 content 写盘', threw, 'refused')

      stop2()
      stop1()
      check('卸载后还原 persistBatch', FakeWriter.prototype.persistBatch === original, true)
    }

    console.log('用例 19：历史页补正文不被 stripStreams 抹空，冷会话也补（PR #4 诉求 6）')
    {
      const sid = 'session-hist-refill'
      const sessionDir = join(root, 'ws1', sid)
      mkdirSync(sessionDir, { recursive: true })
      const realEvents = [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 2, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题正文' }] } },
        { type: 'assistant/message', seq: 2, time: 3, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: '回答正文' }] }, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: '答' } }] } },
        { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      writeLog(sessionDir, slimHeader(sid), [realEvents])
      const slimRecords = realEvents.map((event) => ({ type: 'event', event: slimEvent(event) }))
      class FakeHistory {
        constructor() { this.ctx = { sessions: new Map() } }
        async events() { return { records: slimRecords, hasMore: false } }
      }
      const history = new FakeHistory()
      const rangeReader = createRangeReader({ sessionsRoot: root, diag: () => {} })
      const stopCap = installHistoryCap({
        sessionController: { historyController: history },
        trimStream: true,
        rangeReader,
        diag: () => {},
      })
      const page = await history.events({ address: { kind: 'session', sessionId: sid }, beforeSeq: 4 })
      check('冷会话（store 里没有实例）也补回 user 正文', page.records[1].event.data.content[0].text, '问题正文')
      check('补回的 assistant 正文没被 stripStreams 抹掉', page.records[2].event.data.message.content[0].text, '回答正文')
      check('补回后的 assistant.stream 仍被裁成空数组', page.records[2].event.data.stream, [])
      stopCap()
    }

    console.log('用例 20：follow 首屏补正文（热未收窄 / 冷回退，PR #4 诉求 7）')
    {
      const sid = 'session-follow-refill'
      const sessionDir = join(root, 'ws2', sid)
      mkdirSync(sessionDir, { recursive: true })
      const realEvents = [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 2, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '首屏正文' }] } },
        { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      writeLog(sessionDir, slimHeader(sid), [realEvents])
      const slimSnapshot = {
        type: 'snapshot',
        cursor: 2,
        records: realEvents.map((event) => ({ type: 'event', event: slimEvent(event) })),
        hasMore: false,
        assistantStream: { revision: 0 },
      }

      const openOnce = async ({ cold }) => {
        class FakeController {
          async *follow() { yield slimSnapshot }
        }
        const controller = new FakeController()
        const cleaners = []
        apply({
          logger: { info: () => {}, warn: () => {} },
          sessions: { get: () => (cold ? undefined : { id: sid }) },
          sessionPersistence: { root, stat: async () => undefined },
          sessionQuery: {},
          effect: (fn) => { cleaners.push(fn()) },
          get sessionController() { return controller },
        }, { maxMessages: 60 })
        const out = []
        for await (const frame of controller.follow(
          { address: { kind: 'session', sessionId: sid }, maxMessages: 30 },
          new AbortController().signal,
        )) out.push(frame)
        for (const clean of cleaners) clean?.()
        return out
      }

      const warm = await openOnce({ cold: false })
      check('热未收窄分支的 snapshot 正文已补回', warm[0].records[1].event.data.content[0].text, '首屏正文')
      const coldOut = await openOnce({ cold: true })
      check('冷回退分支的 snapshot 正文已补回', coldOut[0].records[1].event.data.content[0].text, '首屏正文')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---- 纯函数回归（不依赖宿主模块；与 tools/probe-audit-fixes.mjs 同批断言）----
{
  const { validateDataEvents, dataEventShellReason, snapshotDataDelegateOf } = await import('./lib/windowed-log.js')
  const { makeLazyEventsView, isMemoryBackedEventsView } = await import('./lib/seq-view.js')
  const { markSkeleton } = await import('./lib/slim-events.js')
  const ev = (i, extra = {}) => Object.freeze({ type: 'turn/start', seq: i, time: 100 + i, data: { turn: i }, ...extra })
  const valid = (n) => Array.from({ length: n }, (_, i) => ev(i))
  check('dataEventShellReason: valid 通过', dataEventShellReason(ev(0), 0), undefined)
  check('dataEventShellReason: seq 不齐拒绝', dataEventShellReason(ev(2), 1), 'entry-seq-mismatch')
  check('dataEventShellReason: 非法 time 拒绝', dataEventShellReason({ ...ev(0), time: NaN }, 0), 'entry-time-invalid')
  check('dataEventShellReason: 骨架拒绝', dataEventShellReason(markSkeleton({ ...ev(0) }), 0), 'entry-skeleton')
  check('dataEventShellReason: shell-mark 拒绝', dataEventShellReason(ev(0, { data: { turn: 0, __sfpShell: true } }), 0), 'entry-shell-marker')
  {
    const { findFirstShellSkippingLegitEmpty } = await import('./index.js')
    const legitEmpty = Object.freeze({ type: 'user/message', seq: 0, time: 1, data: { id: 'u-empty', role: 'user', source: { kind: 'user' }, content: [] } })
    check('P0-1 无证据空 user/message 不判壳', findFirstShellSkippingLegitEmpty([legitEmpty]).shell, undefined)
    check('P0-1 骨架仍判壳', findFirstShellSkippingLegitEmpty([markSkeleton({ ...legitEmpty })]).shell !== undefined, true)
  }
  {
    const cache = new WeakMap()
    const arr = valid(3)
    const first = validateDataEvents(arr, cache)
    arr.push(ev(3))
    const second = validateDataEvents(arr, cache)
    check('validateDataEvents: 首轮全量', [first.full, first.checked], [true, 3])
    check('validateDataEvents: 增量只校新增', [second.full, second.checked], [false, 1])
    const bad = valid(3); bad[1] = { ...bad[1], seq: 9 }
    const fail = validateDataEvents(bad, new WeakMap())
    check('validateDataEvents: 失败下标/原因', [fail.failure.index, fail.failure.reason], [1, 'entry-seq-mismatch'])
  }
  check('seq-view: 默认 disk backing', isMemoryBackedEventsView(makeLazyEventsView({ length: 1, get: () => ev(0) })), false)
  check('seq-view: memory backing 判定', isMemoryBackedEventsView(makeLazyEventsView({ length: 1, backing: 'memory', get: () => ev(0) })), true)
  {
    const proto = { snapshotEvents() { return this.events } }
    const events = valid(3)
    const data = Object.create(proto); data.events = events
    const session = { data, log: events, seq: 3 }
    const record = { switched: false, store: { isPayload() {} } }
    const hit = snapshotDataDelegateOf(session, record, { stateOf: () => undefined })
    check('snapshotDataDelegateOf: hit', [hit.verdict, hit.data === data, hit.snapshot === proto.snapshotEvents], ['hit', true, true])
    check('snapshotDataDelegateOf: switched miss', snapshotDataDelegateOf(session, { ...record, switched: true }).reason, 'switched')
    check('snapshotDataDelegateOf: windowed miss', snapshotDataDelegateOf(session, record, { stateOf: () => 1 }).reason, 'windowed')
    check('snapshotDataDelegateOf: length mismatch', snapshotDataDelegateOf({ ...session, log: valid(2) }, record, { stateOf: () => undefined }).reason, 'length-mismatch')
  }
}

// #22：只需宿主数据包，不依赖完整桌面或 prepare 路径。
{
  const entry = join(HOST_ROOT, 'dsh-session-data/lib/index.js')
  const data = existsSync(entry) ? await import(pathToFileURL(entry).href) : undefined
  if (!data?.ReadonlyArraySessionData || !data?.ArraySessionData) {
    skip('#22 宿主缺少数组会话数据类')
  } else {
    const { installWindowedLog, registerSessionDataClasses } = await import('./lib/windowed-log.js')
    const events = ['turn/start', 'turn/end'].map((type, seq) => ({ type, seq, time: seq + 1, data: { turn: 1 } }))
    const log = { header: { id: 'probe', version: 4, createdAt: 1, cwd: '.', isSeeded: false }, inheritedEventCount: 0, events }
    const readers = [new data.ReadonlyArraySessionData(log, {}), new data.ArraySessionData(log, {}).readonlyView()]
    class Store { prepare() {} }
    const verify = async (stage, arrays) => {
      for (const [i, reader] of readers.entries()) {
        const full = await reader.readEvents()
        const range = await reader.readEvents(1, 2)
        check(`#22 ${stage} ${i === 0 ? 'readonly' : 'readonlyView'}`,
          [Array.isArray(reader.snapshotEvents()), Array.isArray(full), [...full], Array.isArray(range), range],
          [arrays, arrays, events, true, events.slice(1)])
      }
    }
    const env = ['DSH_FIRSTPAINT_WINDOW', 'DSH_FIRSTPAINT_PACKED'].map(key => [key, process.env[key]])
    try {
      for (const [key] of env) delete process.env[key]
      registerSessionDataClasses(data)
      for (const [stage, options, arrays] of [
        ['全关', { enabled: false, compact: false, packedShell: false }, true],
        ['仅关数据视图', { compact: true, sessionDataView: false }, true],
        ['列存开启', { compact: true }, false],
      ]) {
        const handle = installWindowedLog({ sessions: new Store(), ...options, diag() {} })
        try { await verify(stage, arrays) } finally { handle.stop() }
        await verify(stage + ' stop', true)
      }
    } finally {
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
}

console.log(failures === 0
  ? `\n全部通过（跳过 ${skipped} 项）`
  : `\n${failures} 项失败（跳过 ${skipped} 项）`)
process.exit(failures === 0 ? 0 : 1)
