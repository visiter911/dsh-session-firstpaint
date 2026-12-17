#!/usr/bin/env node
/**
 * 列存日志 × 写盘路径 探针（形态 B，阶段 1）。
 *
 * ## 为什么必须有这个探针
 *
 * 列存（`lib/compact-log.js` 的 `CompactLog`）Materialize 出来的事件是**有损**的：
 * 非 surface 的 `message.content` 被清空/压成占位块、长字符串按内容丢弃。
 * 这类事件**既没有** `isSkeletonEvent` 的 WeakSet 标记，**也没有**
 * `skeleton-<seq>` 合成 id —— 写盘守卫原有的三条判据对它**全部为 false**。
 *
 * 后果（`lib/write-guard.js:8-12` 记录过同类事故）：空正文被写进
 * `session.v4.jsonl.zstd`，**重读零报错**，没有事后发现的机会。
 *
 * 所以本探针先证明「没有新判据时会静默写坏」（T1 对照），再证明
 * 「有新判据时按盘上真身逐字节还原、补不到就整批拒绝」（T1c / T3）。
 *
 * ## 硬约束
 *
 * - 全程只写 `os.tmpdir()` 下的临时目录，**绝不碰** `~/.dsh/sessions`。
 * - 写盘走**真实** `dsh-session-persistence-jsonl`（默认 zstd），
 *   比对用 `lib/range-reader.js` 的 `scanZstdFrames` + `zstdDecompressSync`
 *   还原出明文再逐行比。
 * - 列存事件用**真的** `CompactLog.materialize(seq)` 产出，不手搓。
 *
 * ## 用法
 *
 *     node --expose-gc tools/probe-compact-writeback.mjs
 *     node --expose-gc tools/probe-compact-writeback.mjs --keep    # 保留临时目录
 *
 * 退出码：0 = 全部断言通过；1 = 有失败（打印期望 vs 实际）。
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

// ==================== 环境 ====================

/** 用户主目录（Windows 上 `homedir()` 即 `USERPROFILE`）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
/** 宿主 @deepseek-ai 包根。 */
const HOST = process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')

/** 本插件 lib 根。 */
const LIB = new URL('../lib/', import.meta.url).href

const argv = process.argv.slice(2)
const KEEP = argv.includes('--keep')

/** 临时目录，结束即删。 */
const TMP_DIRS = []
/** 断言记录。 */
const ROWS = []

/**
 * 记一条断言。
 *
 * @param {string} name - 断言名。
 * @param {boolean} ok - 是否通过。
 * @param {string} detail - 证据（期望 vs 实际）。
 * @returns {void}
 */
function assert(name, ok, detail) {
  ROWS.push({ name, ok, detail })
  console.log(`${ok ? '√' : '×'} ${name}`)
  if (detail !== '') console.log(`    ${detail}`)
}

/**
 * 建临时目录。
 *
 * @param {string} tag - 标签。
 * @returns {string} 目录。
 */
function tmpRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `fp-cwb-${tag}-`))
  TMP_DIRS.push(dir)
  return dir
}

const mod = {}
const HOST_URL = pathToFileURL(HOST.endsWith('/') ? HOST : `${HOST}/`).href
mod.cordis = await import(`${HOST_URL}cordis/lib/index.js`)
mod.backend = await import(`${HOST_URL}dsh-session-persistence-jsonl/lib/index.js`)
mod.session = await import(`${HOST_URL}dsh-session/lib/index.js`)
mod.store = await import(`${HOST_URL}dsh-session-store/lib/index.js`)
let modData
 try { modData = await import(`${HOST_URL}dsh-session-data/lib/index.js`) } catch { /* 旧宿主 */ }
mod.compact = await import(`${LIB}compact-log.js`)
mod.rangeReader = await import(`${LIB}range-reader.js`)
mod.writeGuard = await import(`${LIB}write-guard.js`)
mod.compactView = await import(`${LIB}compact-view.js`)
mod.slim = await import(`${LIB}slim-events.js`)

/**
 * 起真实 jsonl backend（root 在临时目录）+ SessionStore。
 *
 * @param {string} tag - 临时目录标签。
 * @returns {Promise<{ root: string, persistence: object, store: object, ctx: object }>} 环境。
 */
async function makeEnv(tag) {
  const root = tmpRoot(tag)
  const ctx = new mod.cordis.Context()
  await mod.backend.apply(ctx, { root, listConcurrency: 2 })
  return { root, persistence: ctx.get('sessionPersistence'), store: new (mod.store?.SessionStore ?? mod.session.SessionStore)(ctx), ctx }
}

/**
 * 会话文件落盘路径（backend 按 cwd 分桶，cwd 固定为 C:/tmp）。
 *
 * @param {string} root - 会话根。
 * @param {string} id - 会话 id。
 * @returns {string} 路径。
 */
const dataService = { getState() { return undefined }, getStates() { return [] } }
/** rc3: prepare(data,{mode}); 旧宿主: prepare(id,{seed,meta})。 */
function prepareSession(store, id, options) {
  const SessionClass = mod.store?.Session ?? mod.session.Session
  if (typeof modData?.ArraySessionData === 'function' && typeof SessionClass?.fromData === 'function') {
    const meta = options.meta ?? { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false }
    const events = (options.seed ?? []).map((event) => structuredClone(event))
    const data = new modData.ArraySessionData({ header: { ...meta, id }, inheritedEventCount: options.inheritedEventCount ?? 0, events }, dataService)
    return store.prepare(data, { mode: options.mode ?? 'create' })
  }
  return store.prepare(id, options)
}

function logPathOf(root, id) {
  return join(root, '--C-tmp--', id, 'session.v4.jsonl.zstd')
}

/**
 * 把 zstd 会话文件解成明文行（首行是 header，其余是事件）。
 *
 * @param {string} path - 文件路径。
 * @returns {{ header: string, events: string[] }} 明文。
 */
function readLines(path) {
  const buffer = readFileSync(path)
  const parts = []
  for (const frame of mod.rangeReader.scanZstdFrames(buffer)) {
    try {
      parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
    } catch {
      /* 撕裂尾帧：忽略（与宿主一致） */
    }
  }
  const all = parts.join('').split('\n').filter((line) => line.trim() !== '')
  return { header: all[0] ?? '', events: all.slice(1) }
}

/**
 * 造一份能通过 v4 校验的会话：既有会被列存压掉正文的消息，也有 surface 消息。
 *
 * @returns {{ events: object[], shadowedSeq: number, visibleSeq: number }} 事件。
 */
function fixture() {
  let seq = 0
  const ev = (type, data, extra) => ({ type, seq: seq++, time: 1000 + seq, data, ...extra })
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('system/message', {
      turn: 1,
      step: 1,
      message: { id: 'sys1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'SYS-BODY' }] },
    }, { surfaceOp: 'append' }),
    // seq 3：被 seq 4 replace 遮蔽 → 不进最终 surface → 列存只保留结构
    ev('user/message', {
      id: 'u-old',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'SHADOWED-BODY-MUST-SURVIVE' }],
    }, { surfaceOp: 'append' }),
    // seq 4：replace 掉 seq 3
    ev('user/message', {
      id: 'u-new',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'REPLACEMENT-BODY' }],
    }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] }),
    // seq 5：普通 append 的可见用户消息（surface 节点）
    ev('user/message', {
      id: 'u-visible',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'VISIBLE-BODY' }],
    }, { surfaceOp: 'append' }),
    // seq 6：assistant（stream + message 正文）
    ev('assistant/message', {
      turn: 1,
      step: 1,
      stream: [{ kind: 'text-delta', text: 'VISIBLE-ANSWER' }],
      message: {
        id: 'a1',
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: 'ASSISTANT-LONG-BODY-'.repeat(8) }],
      },
      usage: { inputTokens: 7, outputTokens: 3 },
    }, { surfaceOp: 'append' }),
  ]
  for (let i = 0; i < 40; i += 1) {
    events.push(ev('session/title', { title: `t${i}`, messageSeqs: [5], source: { kind: 'fallback' } }))
    events.push(ev('job/registered', { id: `job-${i}`, label: `JOB-LABEL-${i}` }))
  }
  events.push(ev('step/end', { turn: 1, step: 1 }), ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  return { events, shadowedSeq: 3, visibleSeq: 5 }
}

/**
 * 120×3000 裸列存有损事件夹具（供 window-core 复用；不含 surfaceOp，正文足够长让 CompactLog 降损）。
 * 注意：这是列存 Materialize 夹具，不是合法 v4 持久化行；写盘测试请用 fixture() + 真实 SessionData。
 * @returns {{ events: object[], shadowedSeq: number, visibleSeq: number }} 事件。
 */
export function stressFixture() {
  const text = 'X'.repeat(3000)
  const events = []
  for (let i = 0; i < 120; i += 1) {
    events.push({
      type: 'user/message',
      seq: i,
      time: 2000 + i,
      data: {
        id: `stress-${i}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `LOSSY-${text}` }],
      },
    })
  }
  return { events, shadowedSeq: -1, visibleSeq: -1 }
}

/**
 * 把事件真写到临时磁盘。
 *
 * @param {object} env - 环境。
 * @param {string} id - 会话 id。
 * @param {object[]} events - 事件。
 * @returns {Promise<string>} 落盘路径。
 */
async function persist(env, id, events) {
  const handle = await env.persistence.create(
    { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
    { inheritedEventCount: 0 },
  )
  await handle.append(events)
  await handle.flush()
  await handle.close()
  return logPathOf(env.root, id)
}

/**
 * 冷读。
 *
 * @param {object} env - 环境。
 * @param {string} id - 会话 id。
 * @returns {Promise<{ events: object[], header: object, eventState: string }>} 读结果。
 */
async function readCold(env, id) {
  const handle = await env.persistence.open(id, 'read')
  try {
    const { events, eventState } = await handle.read(0, undefined)
    return { events, header: handle.header, eventState }
  } finally {
    await handle.close()
  }
}

/**
 * 一条事件的「可读正文」长度（消息类），用于证明列存有损。
 *
 * @param {object} event - 事件。
 * @returns {number} 正文字符数；非消息返回 -1。
 */
function bodyChars(event) {
  const message = event?.type === 'user/message' ? event.data : event?.data?.message
  if (message === undefined || message === null) return -1
  if (!Array.isArray(message.content)) return -1
  let chars = 0
  for (const block of message.content) {
    if (typeof block?.text === 'string') chars += block.text.length
  }
  return chars
}

/**
 * 列出「列存把正文变少/变没」的事件。
 *
 * @param {readonly object[]} original - 原始事件。
 * @param {readonly object[]} lossy - 列存材料化结果。
 * @returns {{ total: number, shrunk: number, emptied: number, samples: string[] }} 统计。
 */
function lossiness(original, lossy) {
  let total = 0
  let shrunk = 0
  let emptied = 0
  const samples = []
  for (let seq = 0; seq < original.length; seq += 1) {
    const before = bodyChars(original[seq])
    if (before < 0) continue
    total += 1
    const after = bodyChars(lossy[seq])
    if (after < before) {
      shrunk += 1
      if (after === 0) emptied += 1
      if (samples.length < 4) samples.push(`seq ${seq}: ${before} → ${after} 字符`)
    }
  }
  return { total, shrunk, emptied, samples }
}

/**
 * 把一组事件序列化成行文本（与写入端同序）。
 *
 * @param {readonly object[]} events - 事件。
 * @returns {string[]} 每行一个事件的 JSON。
 */
function eventLines(events) {
  return events.map((event) => JSON.stringify(event))
}

/**
 * 比较两组行文本，返回第一处差异。
 *
 * @param {readonly string[]} expected - 期望。
 * @param {readonly string[]} actual - 实际。
 * @returns {string} 相同返回 ''，否则差异描述。
 */
function diffLines(expected, actual) {
  if (expected.length !== actual.length) {
    return `行数不同：期望 ${expected.length} / 实际 ${actual.length}`
  }
  for (let i = 0; i < expected.length; i += 1) {
    if (expected[i] !== actual[i]) {
      return `第 ${i} 行不同：期望 ${expected[i].slice(0, 120)} … 实际 ${actual[i].slice(0, 120)}`
    }
  }
  return ''
}

// ==================== 阶段 1：判据矩阵 ====================

console.log('='.repeat(96))
console.log('阶段 1：写盘守卫的列存判据（必须 O(1)，且绝不静默放行）')
console.log('='.repeat(96))

const fx = fixture()
const stress = stressFixture()
const store = mod.compact.CompactLog.fromEvents(stress.events)
const stressColumns = stress.events.map((_, seq) => store.materialize(seq))
const loss = lossiness(stress.events, stressColumns)
const columnized = fx.events.map((_, seq) => mod.compact.CompactLog.fromEvents(fx.events).materialize(seq))

// ---- T0：列存确实有损（否则后面的断言全是空的） ----
assert(
  'T0 列存 Materialize 确实有损（判据的前提）',
  loss.shrunk > 0,
  `消息类事件 ${loss.total} 条，正文变少 ${loss.shrunk} 条（其中变空 ${loss.emptied} 条）；`
  + (loss.samples.length > 0 ? loss.samples.join('、') : '无样本'),
)

// ---- T1 对照：**不装列存判据**时，列存事件会被静默写坏（证明判据必要） ----
{
  const env = await makeEnv('wb-control')
  const parentPath = await persist(env, 's-wb-parent', fx.events)
  const parentLines = readLines(parentPath).events
  const childId = 's-wb-lossy'
  const handle = await env.persistence.create(
    { version: 4, id: childId, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
    { inheritedEventCount: 0 },
  )
  let threw = false
  try {
    await handle.append(columnized)
    await handle.flush()
  } catch {
    threw = true
  } finally {
    await handle.close().catch(() => {})
  }
  const childPath = logPathOf(env.root, childId)
  const childLines = existsSync(childPath) ? readLines(childPath).events : []
  const diff = diffLines(parentLines, childLines)
  assert(
    'T1 对照：不装列存判据 → 列存事件被静默写盘（无抛错、正文丢失）',
    threw === false && diff !== '',
    threw
      ? '写盘竟然抛错了 —— 本夹具反而没有触发静默路径，需复查'
      : `无抛错且磁盘与原始事件不一致：${diff.slice(0, 200)}`,
  )
}

// ---- T1c：装了列存判据 → 按盘上真身逐字节还原（fork 子会话的真实形态） ----
{
  const env = await makeEnv('wb-repair')
  const parentPath = await persist(env, 's-wb-parent2', fx.events)
  const parentLines = readLines(parentPath).events
  const childId = 's-wb-fork'
  const cold = await readCold(env, 's-wb-parent2')
  const session = prepareSession(env.store, childId, {
    seed: cold.events.map((event) => structuredClone(event)),
    meta: { version: 4, id: childId, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: true },
    inheritedEventCount: fx.events.length,
  })
  const diagLines = []
  let decompactCalls = 0
  const record = {
    sessionId: childId,
    session,
    prefixLength: fx.events.length,
    inheritedCount: fx.events.length,
    // fork 子会话：继承前缀的**真身在父会话文件里**。
    //
    // 真实链路里这张表由 `prepare` 的 `rehydrateSeed` 填（骨架自带来源标记，
    // 阶段 2 起列存材料化出来的事件也会带 `markSkeleton(…, sourceId)`），
    // 所以这里按「全部前缀都指向父会话」构造是最忠实的等价形态。
    inheritedSources: new Map(fx.events.map((_, seq) => [seq, 's-wb-parent2'])),
    switched: false,
    decompact: () => { decompactCalls += 1 },
    release: () => {},
  }
  mod.compactView.registerCompactRecord(record, { __fakeContainer: true })
  const stopGuard = mod.writeGuard.installWriteGuard({
    persistence: env.persistence,
    sessionsRoot: env.root,
    sessionOf: (id) => (id === childId ? session : undefined),
    diag: (line) => diagLines.push(line),
  })
  let threw
  try {
    const handle = await env.persistence.create(
      { version: 4, id: childId, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: true },
      { inheritedEventCount: fx.events.length },
    )
    try {
      await handle.append(columnized)
      await handle.flush()
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    threw = error
  } finally {
    stopGuard()
    mod.compactView.unregisterCompactRecord(record)
  }
  const childPath = logPathOf(env.root, childId)
  const childLines = existsSync(childPath) ? readLines(childPath).events : []
  const diff = diffLines(parentLines, childLines)
  const repairedLine = diagLines.find((line) => line.includes('WRITEGUARD-REPAIRED')) ?? ''
  assert(
    'T1c 列存前缀逐条按盘上真身还原：重读逐行等于原始事件',
    threw === undefined && diff === '' && repairedLine !== '',
    threw !== undefined
      ? `写盘抛错：${String(threw.message).slice(0, 160)}`
      : diff !== ''
        ? `**字节不一致**：${diff.slice(0, 220)}`
        : `${childLines.length} 行全部与原始事件逐字节相同；守卫打点：${repairedLine.slice(0, 120)}`,
  )
  assert(
    'T1d 写盘路径遇到列存视图会请求「切回真事件」',
    decompactCalls >= 1,
    `decompact 调用 ${decompactCalls} 次（期望 ≥ 1；真实现幂等）`,
  )
}

// ---- T2：列存前缀**之外**的新追加事件 → 不触发回盘（零成本保证） ----
{
  const env = await makeEnv('wb-append')
  const id = 's-wb-append'
  const path = await persist(env, id, fx.events)
  const before = readLines(path).events
  const cold = await readCold(env, id)
  const session = prepareSession(env.store, id, {
    seed: cold.events,
    meta: cold.header,
    inheritedEventCount: 0,
    eventState: cold.eventState,
  })
  const record = {
    sessionId: id,
    session,
    prefixLength: fx.events.length,
    inheritedCount: 0,
    switched: false,
    decompact: () => {},
    release: () => {},
  }
  mod.compactView.registerCompactRecord(record, { __fakeContainer: true })
  const diagLines = []
  const stopGuard = mod.writeGuard.installWriteGuard({
    persistence: env.persistence,
    sessionsRoot: env.root,
    sessionOf: (sessionId) => (sessionId === id ? session : undefined),
    diag: (line) => diagLines.push(line),
  })
  const fresh = { type: 'turn/start', seq: fx.events.length, time: Date.now(), data: { turn: 2 } }
  let appendError
  try {
    const handle = await env.persistence.open(id, 'write')
    try {
      await handle.append([fresh])
      await handle.flush()
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    appendError = error
  } finally {
    stopGuard()
    mod.compactView.unregisterCompactRecord(record)
  }
  const after = readLines(path).events
  const repaired = diagLines.some((line) => line.includes('WRITEGUARD-REPAIRED'))
  const expected = [...before, JSON.stringify({ ...fresh, seq: before.length })]
  const diff = diffLines(expected, after)
  assert(
    'T2 前缀之外的新追加：不触发回盘，落盘逐字节等于原事件 + 新事件',
    appendError === undefined && !repaired && diff === '',
    appendError !== undefined
      ? `追加抛错：${String(appendError.message).slice(0, 160)}`
      : repaired
        ? '**仍然回盘了**（新事件被误判成列存前缀）'
        : diff === ''
          ? `文件 ${before.length} → ${after.length} 行，逐字节符合预期`
          : diff.slice(0, 200),
  )
}

// ---- T3：列存前缀但磁盘读不到 → **整批拒绝**（绝不静默放行） ----
{
  const env = await makeEnv('wb-refuse')
  const id = 's-wb-refuse'
  const session = prepareSession(env.store, id, {
    seed: fx.events.map((event) => structuredClone(event)),
    meta: { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
    inheritedEventCount: 0,
  })
  const record = {
    sessionId: id,
    session,
    prefixLength: fx.events.length,
    inheritedCount: 0,
    switched: false,
    decompact: () => {},
    release: () => {},
  }
  mod.compactView.registerCompactRecord(record, { __fakeContainer: true })
  const stopGuard = mod.writeGuard.installWriteGuard({
    persistence: env.persistence,
    sessionsRoot: env.root,
    sessionOf: (sessionId) => (sessionId === id ? session : undefined),
    diag: () => {},
  })
  let refusal
  try {
    const handle = await env.persistence.create(
      { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
      { inheritedEventCount: 0 },
    )
    try {
      await handle.append(columnized)
      await handle.flush()
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    refusal = error
  } finally {
    stopGuard()
    mod.compactView.unregisterCompactRecord(record)
  }
  const path = logPathOf(env.root, id)
  const refuseText = refusal === undefined ? '' : String(refusal.message)
  assert(
    'T3 列存前缀补不到盘上真身 → 整批拒绝（抛错，不静默写）',
    refusal !== undefined && refuseText.includes('refusing to write batch'),
    refusal === undefined
      ? `**没有抛错** ⇒ 静默写盘（会永久损坏会话）；磁盘文件存在=${existsSync(path)}`
      : `抛错：${refuseText.slice(0, 140)}`,
  )
}

// ---- T4：判据必须 O(1)：装守卫的写盘不得遍历 session.log ----
{
  const env = await makeEnv('wb-o1')
  const id = 's-wb-o1'
  await persist(env, id, fx.events)
  const cold = await readCold(env, id)
  const session = prepareSession(env.store, id, {
    seed: cold.events,
    meta: cold.header,
    inheritedEventCount: 0,
    eventState: cold.eventState,
  })
  let indexReads = 0
  const realLog = session.log
  session.log = new Proxy(realLog, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/u.test(property)) indexReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  const record = {
    sessionId: id,
    session,
    prefixLength: fx.events.length,
    inheritedCount: 0,
    switched: false,
    decompact: () => {},
    release: () => {},
  }
  mod.compactView.registerCompactRecord(record, { __fakeContainer: true })
  const stopGuard = mod.writeGuard.installWriteGuard({
    persistence: env.persistence,
    sessionsRoot: env.root,
    sessionOf: (sessionId) => (sessionId === id ? session : undefined),
    diag: () => {},
  })
  indexReads = 0
  try {
    const handle = await env.persistence.open(id, 'write')
    try {
      await handle.append([{ type: 'turn/start', seq: fx.events.length, time: Date.now(), data: { turn: 2 } }])
      await handle.flush()
    } finally {
      await handle.close().catch(() => {})
    }
  } finally {
    stopGuard()
    mod.compactView.unregisterCompactRecord(record)
    session.log = realLog
  }
  assert(
    'T4 列存会话的写盘判据是 O(1)：未遍历 log（数字下标读 = 0）',
    indexReads === 0,
    `写一次盘期间 session.log 数字下标读取次数 = ${indexReads}（期望 0；非 0 说明每写一次盘就全量物化一次）`,
  )
}

// ==================== 汇总 ====================

const failed = ROWS.filter((row) => !row.ok)
console.log('')
console.log('='.repeat(96))
console.log(`阶段 1 判据：${ROWS.length - failed.length}/${ROWS.length} 通过`)
if (failed.length > 0) {
  for (const row of failed) console.log(`  × ${row.name}\n    ${row.detail}`)
}
console.log('='.repeat(96))

if (!KEEP) {
  for (const dir of TMP_DIRS) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清不掉不影响结果 */
    }
  }
} else {
  console.log(`临时目录保留：${TMP_DIRS.join(', ')}`)
}

process.exit(failed.length === 0 ? 0 : 1)
