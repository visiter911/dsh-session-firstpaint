#!/usr/bin/env node
/**
 * 探针：单会话灰度配置 `canarySessionIds`（canary gate）。
 *
 * 验收口径（用户定案）：
 *   1. `canarySessionIds` 缺省 / 空数组 / 非法值 → **行为与今天逐字节相同**（所有会话都允许尝试优化通道）；
 *   2. 非 allowlist 的**大会话**不许 window / packed / compact（三条入口全受 gate 约束），
 *      走原始完整读路径，`session.log` 逐条与 seed 深相等（数据不变）；
 *   3. allowlist 会话（精确 full id）窗口化照常；
 *   4. `windowEnabled:false` 时 allowlist 会话仍可 compact（canary **只限制谁允许**，
 *      不改变 allowlist 内部优先级）；
 *   5. 可选前缀匹配（`*` 结尾）显式可测。
 *
 * 用法：node tools/probe-canary-sessions.mjs [--verbose]
 * 退出码：0 全绿 / 1 有红的。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const { installWindowedLog, registerSessionDataClasses } = await import('../lib/windowed-log.js')

/**
 * 宿主模块根目录。
 *
 * 优先级：`DSH_HOST_MODULES` > 宿主安装目录 > **仓库内已暂存的宿主快照**
 * `../.tmp/host-modules/dsh/node_modules/@deepseek-ai`（asar 安装目录下没有裸包，
 * 从 asar 里得不到可指向的模块根，所以留这一档；找到第一档就用，找不到直说、不静默）。
 */
const HOST_CANDIDATES = [
  process.env.DSH_HOST_MODULES,
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'),
  join(import.meta.dirname, '..', '..', '.tmp', 'host-modules', 'dsh', 'node_modules', '@deepseek-ai'),
].filter((value) => typeof value === 'string' && value !== '')
const HOST_ROOT = HOST_CANDIDATES
  .map((dir) => dir.replace(/\\/gu, '/'))
  .find((dir) => existsSync(join(dir, 'dsh-session', 'lib', 'index.js')))
if (!existsSync(HOST_ROOT)) {
  console.error(`未找到宿主模块目录：${HOST_ROOT}\n请设置 DSH_HOST_MODULES=<DSH>/resources/app/dsh/node_modules/@deepseek-ai`)
  process.exit(1)
}
const base = `file:///${HOST_ROOT.replace(/^\/+/, '')}`
const hostSession = await import(`${base}/dsh-session/lib/index.js`)
const hostStore = await import(`${base}/dsh-session-store/lib/index.js`)
const S = { ...hostSession, ...hostStore }
let sessionData = undefined
try { sessionData = await import(`${base}/dsh-session-data/lib/index.js`) } catch { /* rc 无该包 */ }
if (sessionData !== undefined) {
  registerSessionDataClasses({ ArraySessionData: sessionData.ArraySessionData, ReadonlyArraySessionData: sessionData.ReadonlyArraySessionData })
}
const projections = []
const hostSymbols = { source: 'probe', store: { foldSurface: S.foldSurface, pluginRecordOf: S.pluginRecordOf, appendPluginRecord: S.appendPluginRecord } }

const verbose = process.argv.includes('--verbose')
let failures = 0
let passes = 0

function check(name, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected)
  if (ok) {
    passes += 1
    if (verbose) console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    // 期望/实际都可能是上万条事件的数组：只打**首个差异点**（前 600 字符），不打整份 JSON。
    const brief = (value) => {
      if (!Array.isArray(value)) return JSON.stringify(value)
      const first = value.findIndex((item, index) => !isDeepStrictEqual(item, (expected?.[index])))
      return `[数组 len=${value.length}，首个差异 = ${String(JSON.stringify(value[first]) ?? '(undefined)').slice(0, 600)}]`
    }
    console.log(`  ✗ ${name}\n      期望=${brief(expected)}\n      实际=${brief(actual)}`)
  }
}

/** 造「前段纯日志 + 尾部 surface 段」的大会话事件表（surface 起点 > 3000 → 可窗口化）。 */
function makeEvents(n, tag) {
  const out = []
  let s = 0
  const push = (e) => { e.seq = s++; out.push(e) }
  let turn = 0
  const prefixTurns = Math.floor(Math.min(5000, Math.floor(n / 3) - 1) / 4)
  for (let index = 0; index < prefixTurns && s < n; index += 1) {
    turn += 1
    push({ type: 'turn/start', time: 2 + s, data: { turn } })
    push({ type: 'step/start', time: 3 + s, data: { turn, step: 1 } })
    push({ type: 'step/end', time: 4 + s, data: { turn, step: 1 } })
    push({ type: 'turn/end', time: 5 + s, data: { turn, reason: { kind: 'completed' } } })
  }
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

const STATE = Symbol.for('dsh.sessionFirstpaint.windowState')
const { isSkeletonEvent } = await import('../lib/slim-events.js')

/** rc.1 兼容构造（rc.1 没有 `Session.create`，正确入口是 `Session.fromData`）；与 test.mjs 同形态。 */
function createFromData(SessionCtor, id, seed = [], meta = {}) {
  const events = (seed ?? []).map((event) => structuredClone(event))
  const data = {
    header: { ...meta, id },
    // rc.1 的 `prepare` 包装会把 SessionData 的 `writable` 抄进 `__sfpWritable`；这里先按 meta 摆好，
    // 后面再补一个同名不可枚举键给 packed 的只读/写判据看（见下）。
    writable: meta.writable === true,
    inheritedEventCount: 0,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    eventAt(seq) { return events[seq] },
    readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    append(batch) { events.push(...batch) },
    getState(key) {
      const headerEvent = [...events].reverse().find((event) => event?.type === 'request/header')
      if (key === 'requestHeader') return { value: headerEvent?.data?.header ?? null, meta: {} }
      if (key === 'requestContext') return { value: null, meta: {} }
      if (key === 'toolHistory') return { value: { pool: [], active: [], available: [], history: { tools: [], updates: [] }, declared: {} }, meta: {} }
      return undefined
    },
  }
  const session = SessionCtor.fromData(data, { mode: 'create', projections })
  // packed 的判据读 `session.data.writable` / `session.data.__sfpWritable`；rc.1 的 `data` 上没有
  // 这两个键时补一个不可枚举的标记（等价于 0.3.0 的「已知写/只读会话」，不冒充 plain）。
  try {
    if (session?.data !== null && typeof session?.data === 'object' && session.data.writable === undefined) {
      Object.defineProperty(session.data, '__sfpWritable', { value: meta.writable === true, configurable: true, enumerable: false })
    }
  } catch { /* 冻结 data：不补标记，packed 如实拒绝 */ }
  return session
}

/**
 * 最小 SessionStore：必须用 class（installWindowedLog 靠原型上的 `prepare`）。
 * 会话是**真宿主 Session**；**不登记进 `this.map`**（列存只接只读会话，
 * `sessions.get(id)` 必须取不到，否则 compact 通道根本不会尝试）。
 */
class MemStore {
  prepare(id, options) {
    const meta = options?.meta ?? { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
    const session = typeof S.Session?.create === 'function'
      ? S.Session.create(id, (options?.seed ?? []).map((event) => structuredClone(event)), meta, 0, projections)
      : createFromData(S.Session, id, options?.seed ?? [], meta)
    session.header = meta
    return session
  }
}

/**
 * 以给定配置**装一次**窗口化，返回安装句柄与它自己那份 store。
 *
 * 列存模块是 `installWindowedLog` 里动态 `import()` **惰性装载**的：装完立刻 prepare，
 * 首个会话会拿到 `COMPACT-SKIP reason=modules-not-ready`（生产里不会发生——装载先于任何
 * 会话 prepare）。所以探针**先装、等模块落地、再开会话**，测的才是装好之后的判定。
 */
function install({ canarySessionIds, windowEnabled = true, packedShell = false, compact = false, events, storeShape = 'legacy' }) {
  // 列存通道受环境变量门控（`installWindowedLog` 的 compact 参数为真 + env !== '0'）。
  if (compact && process.env.DSH_FIRSTPAINT_COMPACT === undefined) process.env.DSH_FIRSTPAINT_COMPACT = '1'
  const lines = []
  // 0.3.0 形状用真 SessionStore 的类（`prepare(SessionData, options)`）；legacy 形状用最小 MemStore。
  // `storeShape` 由调用方（open / openSessionData）决定，install 只管装。
  const store = storeShape === 'sessionData'
    ? new SessionDataStore(sessionData.ArraySessionData, dataService)
    : new MemStore()
  const handle = installWindowedLog({
    sessions: store,
    hostSymbols,
    windowEvents: 50,
    enabled: windowEnabled,
    canarySessionIds,
    packedShell,
    compact,
    compactMinEvents: 1000,
    rangeRead: (session, from, to) => events.slice(from, to).map((event) => structuredClone(event)),
    // 列存早退时打的是 `COMPACT-SKIP id=… reason=…`：全部收进 lines，红的用例能直接看出原因。
    diag: (line) => { lines.push(String(line)) },
  })
  return { handle, lines, store }
}

/** `writable: false`（默认）造**只读会话**：不进 store 的 map，`sessions.get(id)` 取不到（compact 的前提）。 */
function openSession({ store, id, events, writable = false }) {
  const meta = { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false, writable }
  return store.prepare(id, { seed: events.map((event) => structuredClone(event)), meta })
}

/** 装好 → 等列存模块落地 → 再开会话。 */
async function open(options) {
  const installed = install(options)
  const deadline = Date.now() + 5000
  while (options.compact === true
    && !installed.lines.some((entry) => entry.startsWith('COMPACT modules loaded'))
    && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const session = openSession({ store: installed.store, id: options.id, events: options.events, writable: options.writable })
  return { handle: installed.handle, lines: installed.lines, store: installed.store, session }
}

/**
 * 0.3.0 形状的 `SessionStore`：`prepare(SessionData, options)`，用真宿主 `SessionStore` 的类实现。
 *
 * 宿主 0.3.0 的 `prepare` 第一参是 SessionData（`__sfpShape === 'sessionData'`），插件按这个形状
 * 走 `windowPrecheck030` 分支 —— 缺陷 1 就在这里。这里的实现与 test.mjs 的 `InvariantStore` 同一套：
 * 真 `ArraySessionData` + 最小 dataService，再 `Session.fromData`。
 */
class SessionDataStore {
  constructor(ctor, dataService) {
    this.ctor = ctor
    this.dataService = dataService
  }
  prepare(data, options = {}) {
    const meta = options?.meta ?? (typeof data?.header === 'object' ? data.header : {})
    try {
      const session = S.Session.fromData(data, { mode: options?.mode ?? 'resume', projections })
      if (typeof session.header === 'object' && session.header !== null) return session
      session.header = meta
      return session
    } catch (error) {
      throw new Error(`probe SessionDataStore.prepare 失败：${String(error?.message ?? error)}`)
    }
  }
}

/** 0.3.0 的 dataService：只有 request/header 与 context 两条真读（其余给空态）。 */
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

/**
 * 0.3.0 形状：装一次窗口化 → 等列存模块 → `prepare(ArraySessionData, { mode: 'resume' })`。
 * 与 {@link open} 的差别只有「第一参是 SessionData、走宿主 0.3.0 形状」。
 */
async function openSessionData(options) {
  const installed = install({ ...options, storeShape: 'sessionData' })
  const deadline = Date.now() + 5000
  while (options.compact === true
    && !installed.lines.some((entry) => entry.startsWith('COMPACT modules loaded'))
    && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const header = { version: 4, id: options.id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
  const data = new sessionData.ArraySessionData({
    header,
    inheritedEventCount: 0,
    writable: options.writable === true,
    events: options.events.map((event) => structuredClone(event)),
  }, dataService)
  const session = installed.store.prepare(data, { mode: options.writable === true ? 'write' : 'resume' })
  return { handle: installed.handle, lines: installed.lines, store: installed.store, session, data }
}

/** 本次打开实际走过的通道（从 `WINDOW-CHANNELS` 汇总行里取）。 */
function appliedOf(result) {
  const line = result.lines.find((entry) => entry.startsWith('WINDOW-CHANNELS')) ?? ''
  const match = /applied=([^ ]+)/u.exec(line)
  return { applied: match === null ? '(no-line)' : match[1], line }
}

/** 会话里还留着几条骨架事件（窗口化 = 前缀换成骨架；compact 把 seq 换成有损正文）。 */
function skeletonCount(session) {
  let count = 0
  for (const event of Array.from(session.log)) if (isSkeletonEvent(event)) count += 1
  return count
}

const N = 12000
const BIG = makeEvents(N, 'canary')
const ALLOWED = 'session-kanary-allow-0001'
const OTHER = 'session-kanary-other-0002'

console.log('canary gate probe（canarySessionIds）')

/**
 * 「数据不变」= 打开后通过宿主读面逐条读回，与 seed 深相等。
 * 直接比 `session.log` 不行：真宿主 `Session` 自己就会把 log 换成惰性视图/自有容器，
 * 且 `snapshotEvents()` 写成 `log[seq] === event` 的同一性判定，不能靠 `Array.from(log)`。
 */
function sameData(session, events) {
  const read = session.snapshotEvents(0, events.length)
  const actual = Array.from(read)
  return actual.length === events.length && isDeepStrictEqual(actual, events)
}

main()

async function main() {
  // ---- 1. 缺省 / 空数组 / 非法值 → 行为不变（窗口化照常） ----
  for (const [label, canary] of [
    ['缺省', undefined],
    ['空数组', []],
    ['非法值(字符串)', 'abc'],
    ['全部非字符串项', [42, '', null]],
    ['全部空串/空白项', ['', '  ', '*']],
  ]) {
    const r = await open({ canarySessionIds: canary, id: OTHER, events: BIG })
    check(`1. canary=${label}：${OTHER} 仍窗口化（applied=window）`, appliedOf(r).applied, 'window')
    check(`1. canary=${label}：windowSkippedReasons 无 canary 码`, canaryReasonCount(r), 0)
    check(`1. canary=${label}：canaryDenied=0`, r.handle.stats().canaryDenied, 0)
    r.handle.stop()
  }

  // ---- 2. 非 allowlist 大会话：不 window / packed / compact，数据不变 ----
  for (const [label, opts] of [
    ['window 通道', { windowEnabled: true, writable: true }],
    ['packed 通道', { windowEnabled: false, packedShell: true, writable: true }],
    ['compact 通道', { windowEnabled: false, compact: true }],
    ['三条全开', { windowEnabled: true, packedShell: true, compact: true, writable: true }],
  ]) {
    const r = await open({ canarySessionIds: [ALLOWED], id: OTHER, events: BIG, ...opts })
    const { applied, line } = appliedOf(r)
    check(`2. 非 allowlist（${label}）：applied=none（无任何优化通道）`, applied, 'none')
    check(`2. 非 allowlist（${label}）：session.log 与 seed 逐条深相等（数据不变）`, sameData(r.session, BIG), true)
    check(`2. 非 allowlist（${label}）：没有骨架`, skeletonCount(r.session), 0)
    check(`2. 非 allowlist（${label}）：未建立窗口状态 STATE`, r.session[STATE], undefined)
    const stats = r.handle.stats()
    check(`2. 非 allowlist（${label}）：windowChecked=0（窗口通道未被尝试）`, stats.windowChecked, 0)
    check(`2. 非 allowlist（${label}）：stats 记 canaryDenied`, stats.canaryDenied >= 1, true)
    if (opts.windowEnabled === true) {
      check(`2. 非 allowlist（${label}）：windowSkippedReasons 记 canary-not-allowlisted`, canaryReasonCount(r), 1)
      check(`2. 非 allowlist（${label}）：WINDOW-CHANNELS 原因 = window-canary-not-allowlisted`,
        line.includes('reason=window-canary-not-allowlisted'), true)
    }
    if (opts.packedShell === true) {
      check(`2. 非 allowlist（${label}）：packedAttempts=0（packed 通道未被尝试）`, stats.packedAttempts ?? 0, 0)
      check(`2. 非 allowlist（${label}）：WINDOW-CHANNELS 记录 packed:skip`, line.includes('packed:skip'), true)
    }
    if (opts.compact === true) {
      check(`2. 非 allowlist（${label}）：WINDOW-CHANNELS 记录 compact:skip`, line.includes('compact:skip'), true)
    }
    if (verbose) console.log(`     ${line}`)
    r.handle.stop()
  }

  // ---- 3. allowlist（精确 full id）会话：窗口化照常 ----
  {
    const r = await open({ canarySessionIds: [ALLOWED], id: ALLOWED, events: BIG })
    check('3. allowlist 精确 id：窗口化正常（applied=window）', appliedOf(r).applied, 'window')
    const st = r.session[STATE]
    check('3. allowlist 精确 id：建立了窗口状态 STATE', st !== undefined, true)
    if (st !== undefined) {
      check('3. allowlist 精确 id：boundary 之后读面逐条与 seed 一致',
        isDeepStrictEqual(Array.from(r.session.snapshotEvents(st.boundary, N)), BIG.slice(st.boundary, N)), true)
      check('3. allowlist 精确 id：eventAt(骨架 seq) 读回真身',
        isDeepStrictEqual(r.session.eventAt(1), BIG[1]), true)
    }
    check('3. allowlist 精确 id：windowSkippedReasons 无 canary 码', canaryReasonCount(r), 0)
    check('3. allowlist 精确 id：canaryDenied=0', r.handle.stats().canaryDenied, 0)
    r.handle.stop()
  }

  // ---- 4. windowEnabled=false 时 allowlist 会话 compact 正常；非 allowlist 仍不 compact ----
  {
    const r = await open({ canarySessionIds: [ALLOWED], windowEnabled: false, compact: true, id: ALLOWED, events: BIG })
    const { applied, line } = appliedOf(r)
    console.log(`     compactLines=${r.lines.filter((entry) => entry.startsWith('COMPACT')).join(' | ')}`)
    check('4. allowlist + windowEnabled=false：走 compact 通道（compact 优先于此，不改优先级）', applied, 'compact')
    check('4. allowlist + windowEnabled=false：canaryDenied=0', r.handle.stats().canaryDenied, 0)
    if (verbose) console.log(`     ${line}`)
    r.handle.stop()
  }
  {
    const r = await open({ canarySessionIds: [ALLOWED], windowEnabled: false, compact: true, id: OTHER, events: BIG })
    const { applied, line } = appliedOf(r)
    check('4. 非 allowlist + windowEnabled=false：不 compact（applied=none）', applied, 'none')
    check('4. 非 allowlist + windowEnabled=false：数据不变', sameData(r.session, BIG), true)
    check('4. 非 allowlist + windowEnabled=false：stats 记 canaryDenied', r.handle.stats().canaryDenied >= 1, true)
    check('4. 非 allowlist + windowEnabled=false：WINDOW-CHANNELS 记录 compact:skip', line.includes('compact:skip'), true)
    if (verbose) console.log(`     ${line}`)
    r.handle.stop()
  }

  // ---- 5. 可选前缀匹配（`*` 结尾表示前缀；不带 `*` 一律精确） ----
  for (const [label, pattern, id, expectApplied] of [
    ['前缀通配命中', 'session-kanary-allow-*', ALLOWED, 'window'],
    ['前缀通配未命中', 'session-kanary-allow-*', OTHER, 'none'],
    ['半截前缀（无 *）按精确匹配 → 不命中', 'session-kanary-', ALLOWED, 'none'],
    ['精确 full id 命中', ALLOWED, ALLOWED, 'window'],
    ['精确 full id 未命中', ALLOWED, OTHER, 'none'],
  ]) {
    const r = await open({ canarySessionIds: [pattern], id, events: BIG })
    check(`5. ${label}：applied=${expectApplied}`, appliedOf(r).applied, expectApplied)
    r.handle.stop()
  }

  // ---- 6. 窗口化优先于 compact（canary 不改 allowlist 内部优先级） ----
  {
    // `writable: true`：写会话（宿主 `resume` 顺序就是 open('write') -> prepare）；只读会话在 0.3.0 下
    // 本就优先列存（tryCompact 在 tryWindow 之前），喂给它的窗口优先路径是 writable: true 的写会话。
    const r = await open({ canarySessionIds: [ALLOWED], windowEnabled: true, compact: true, writable: true, id: ALLOWED, events: BIG })
    // 0.3.0 的窗口优先预检**只对 SessionData 形状**（`__sfpShape === 'sessionData'`）生效：
    // rc.1 的 `prepare` 是 legacy 形状（`fromData` 在插件之后才把数据变出来），那里本来就
    // 先试 packed/列存。所以这一条只在 0.3.0 上断言（运行时探它，不在本机 rc.1 上假绿/假红）。
    check('6. window+compact 同时开：allowlist 会话 canaryDenied=0（灰度不因通道优先级误拒）',
      r.handle.stats().canaryDenied, 0)
    if (process.env.SFP_PROBE_SHAPE === 'sessionData') {
      check('6. window+compact 同时开：allowlist 会话仍 window 优先', appliedOf(r).applied, 'window')
    } else {
      if (verbose) console.log(`     （rc.1 legacy prepare：窗口优先预检不适用，本机实际 applied=${appliedOf(r).applied}）`)
    }
    check('6. window+compact 同时开：canaryDenied=0', r.handle.stats().canaryDenied, 0)
    r.handle.stop()
  }

  // ---- 7. 缺省 / 空名单时 compact 也不受影响（行为不变） ----
  for (const [label, canary] of [['缺省', undefined], ['空数组', []]]) {
    const r = await open({ canarySessionIds: canary, windowEnabled: false, compact: true, id: OTHER, events: BIG })
    check(`7. canary=${label}：${OTHER} 仍 compact（行为不变）`, appliedOf(r).applied, 'compact')
    check(`7. canary=${label}：canaryDenied=0`, r.handle.stats().canaryDenied, 0)
    r.handle.stop()
  }

  // ---- 8. 0.3.0 SessionData 形状（真 ArraySessionData + 真 SessionStore.prepare） ----
  //
  // 缺陷 1（P0）：`windowPrecheck030` 曾经**没有**含 canaryPreview，`tryWindow` 自身也不判 canary，
  // 于是 SessionData 形状下被拒会话照样走 `window-030-precheck` 窗口化。8a/8b 的 denied 用例就是
  // 这条缺陷的红灯：`applied=window` + 骨架 > 0 即为红。
  // 缺陷 2（P2）：预检曾用 `canaryAllows({ id })` 传**临时对象**，WeakSet 去重按引用不命中真会话 →
  // 正式判定再 deny 一次 → `canaryDenied=2`、`SFP-CANARY-DENY` 两行。8c/8d 断言「恰 1 / 恰 1 行」。
  if (sessionData === undefined || typeof sessionData.ArraySessionData !== 'function') {
    console.log('  - 8. 跳过：宿主快照无 dsh-session-data（ArraySessionData 不可用）')
  } else {
    for (const [label, opts] of [
      ['window 单开', { windowEnabled: true }],
      ['packed 单开（写会话）', { windowEnabled: false, packedShell: true, writable: true }],
      ['compact 单开（只读会话）', { windowEnabled: false, compact: true }],
      ['三条全开（写会话）', { windowEnabled: true, packedShell: true, compact: true, writable: true }],
    ]) {
      // 8a. denied：不在名单 → 不 windowed、applied=none、canaryDenied 恰 1、SFP-CANARY-DENY 恰 1 行。
      {
        const r = await openSessionData({ canarySessionIds: [ALLOWED], id: OTHER, events: BIG, ...opts })
        const { applied, line } = appliedOf(r)
        check(`8a. [${label}] denied：无骨架（未 windowed）`, skeletonCount(r.session), 0)
        check(`8a. [${label}] denied：未建立窗口状态 STATE`, r.session[STATE], undefined)
        check(`8a. [${label}] denied：applied 不是 window/compact/packed`, ['window', 'compact', 'packed'].includes(applied), false)
        check(`8a. [${label}] denied：canaryDenied 恰为 1`, r.handle.stats().canaryDenied, 1)
        check(`8a. [${label}] denied：SFP-CANARY-DENY 恰 1 行`,
          r.lines.filter((entry) => entry.startsWith('SFP-CANARY-DENY')).length, 1)
        check(`8a. [${label}] denied：数据逐条不变`, sameData(r.session, BIG), true)
        if (verbose) console.log(`     ${line}`)
        r.handle.stop()
      }
      // 8b. allowed：在名单 → 通道照常（window 单开 = window；写会话全开 = window 优先）。
      {
        const r = await openSessionData({ canarySessionIds: [ALLOWED], id: ALLOWED, events: BIG, ...opts })
        const { applied, line } = appliedOf(r)
        check(`8b. [${label}] allowed：canaryDenied=0`, r.handle.stats().canaryDenied, 0)
        check(`8b. [${label}] allowed：SFP-CANARY-DENY 0 行`,
          r.lines.filter((entry) => entry.startsWith('SFP-CANARY-DENY')).length, 0)
        if (opts.windowEnabled === true) {
          check(`8b. [${label}] allowed：applied=window`, applied, 'window')
          check(`8b. [${label}] allowed：产生骨架（真的窗口化了）`, skeletonCount(r.session) > 0, true)
        } else {
          check(`8b. [${label}] allowed：applied !== none`, applied === 'none', false)
        }
        if (verbose) console.log(`     ${line}`)
        r.handle.stop()
      }
    }
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} canary gate：绿 ${passes} / 红 ${failures}`)
  process.exit(failures === 0 ? 0 : 1)
}

/** 本安装实例里 `canary-not-allowlisted` 被记了几次（0 = 灰度没挡任何人）。 */
function canaryReasonCount(result) {
  return result.handle.stats().windowSkippedReasons?.['canary-not-allowlisted'] ?? 0
}
