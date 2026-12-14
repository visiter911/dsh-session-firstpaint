#!/usr/bin/env node
/**
 * ## 宿主解码缓存常驻性与 519 MB 归属（单臂单进程，串行）
 *
 * 上一轮结论：隔离「纯表示」列存 7.14×，但整机常驻只差 6.6%，差的那 ~519 MB
 * 被怀疑是 `dsh-session-persistence-jsonl` 的 `coldLogMemo`（`decodeStoredLog()`
 * 把解出来的**全量真事件 deep-frozen 图** memo 起来，上限
 * `COLD_LOG_MEMO_MAX_ENTRIES = 2` 条条目；`persistBatch()` 一写就删）。
 *
 * 本轮唯一与上轮的差别：**不主动清 `coldLogMemo`**，先量生产路径的 heapUsed，
 * 再**分步释放、每步量**，把 ~519 MB 的归属钉死。
 *
 * ### 步进（`--order` 决定前两步的先后，用于排除「谁先清谁掉」的假象）
 *
 * | 步 | log-first（默认） | memo-first |
 * |---|---|---|
 * | 1 | 放 `session.log`（骨架槽置空 / `releaseCompactForId`） | 清 `persistence.coldLogMemo` |
 * | 2 | 清 `persistence.coldLogMemo` | 放 `session.log` |
 * | 3 | 放 `rangeReader` / `handle` | 同左 |
 * | 4 | 放 `Session` 对象本身 | 同左 |
 *
 * ### 用法（串行，绝不并发）
 *
 * ```
 * node --expose-gc --max-old-space-size=3072 tools/probe-memo-residency.mjs --arm skeleton --order log-first
 * node --expose-gc --max-old-space-size=3072 tools/probe-memo-residency.mjs --arm compact  --order log-first
 * ```
 *
 * 只读纪律：真实会话先 `cpSync` 到 `%TEMP%`，`~/.dsh/sessions` 零写入。
 * 不调 `handle.stop()`（列存臂会 `decompact()`），打印完即退出。
 */

import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
function opt(name, fallback) {
  const at = argv.indexOf(`--${name}`)
  if (at === -1) return fallback
  const value = argv[at + 1]
  return value === undefined || value.startsWith('--') ? true : value
}

const ARM = String(opt('arm', 'skeleton'))
const ORDER = String(opt('order', 'log-first'))
const SESSION_ID_RAW = String(opt('session', 'c6fe563f-a659-4555-9486-9f7152bb1307'))
const SESSION_ID = SESSION_ID_RAW.startsWith('session-') ? SESSION_ID_RAW : `session-${SESSION_ID_RAW}`
const PROJECT = String(opt('project', '--G-deepseek~0020harness--'))
const USER_HOME = process.env.USERPROFILE ?? homedir()
const REAL_ROOT = process.env.DSH_SESSIONS_ROOT
  ?? join(process.env.DSH_HOME ?? join(USER_HOME, '.dsh'), 'sessions')
const WINDOW_EVENTS = Number(opt('window', 2000))
const COMPACT_MIN_EVENTS = Number(opt('min', 3000))
const COMPACT_LRU = Number(opt('lru', 2000))
const KEEP_TEMP = argv.includes('--keep-temp')

const HOST_ROOT = process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
const HOST_URL = pathToFileURL(HOST_ROOT.endsWith('/') ? HOST_ROOT : `${HOST_ROOT}/`).href
const LIB_URL = new URL('../lib/', import.meta.url).href

if (typeof globalThis.gc !== 'function') {
  console.error('需要 `--expose-gc`')
  process.exit(2)
}
if (ARM !== 'skeleton' && ARM !== 'compact') {
  console.error(`未知 --arm "${ARM}"（skeleton|compact）`)
  process.exit(2)
}
if (ORDER !== 'log-first' && ORDER !== 'memo-first') {
  console.error(`未知 --order "${ORDER}"（log-first|memo-first）`)
  process.exit(2)
}

function gc3() {
  for (let round = 0; round < 3; round += 1) globalThis.gc()
  return process.memoryUsage().heapUsed
}
const mb = (bytes) => bytes / 1048576
const fix = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : String(value))

// ==================== 夹具：真实会话 → %TEMP%（源只读） ====================

const TMP_ROOT = join(tmpdir(), `fp-memo-${ARM}-${process.pid}`)
const SESSIONS_ROOT = join(TMP_ROOT, 'sessions')
const SOURCE_DIR = join(REAL_ROOT, PROJECT, SESSION_ID)
const TARGET_DIR = join(SESSIONS_ROOT, PROJECT, SESSION_ID)
mkdirSync(dirname(TARGET_DIR), { recursive: true })
try {
  cpSync(SOURCE_DIR, TARGET_DIR, { recursive: true })
} catch (error) {
  console.error(`复制真实会话失败（源：${SOURCE_DIR}）：${String(error)}`)
  process.exit(2)
}

// ==================== 宿主动态导入（两臂同一基线） ====================

const cordis = await import(`${HOST_URL}cordis/lib/index.js`)
const backend = await import(`${HOST_URL}dsh-session-persistence-jsonl/lib/index.js`)
const S = await import(`${HOST_URL}dsh-session/lib/index.js`)
const windowedLog = await import(`${LIB_URL}windowed-log.js`)
const rangeReaderModule = await import(`${LIB_URL}range-reader.js`)
const slim = await import(`${LIB_URL}slim-events.js`)
const compactView = await import(`${LIB_URL}compact-view.js`)
await import(`${LIB_URL}compact-log.js`)
await import(`${LIB_URL}compact-container.js`)
await new Promise((resolve) => { setTimeout(resolve, 0) })

let ctx = new cordis.Context()
await backend.apply(ctx, { root: SESSIONS_ROOT, listConcurrency: 2 })
let persistence = ctx.get('sessionPersistence')
let store = new S.SessionStore(ctx)
const DIAG = []
const diag = (line) => DIAG.push(line)

const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms) })

// ==================== 载入（真读路径；memo 不清） ====================

const base = gc3()

let handle
try {
  handle = await persistence.open(SESSION_ID, 'read')
} catch (error) {
  console.error(`打开真实会话失败：${String(error)}`)
  process.exit(2)
}
const header = handle.header
let loaded = await handle.read(0, undefined)
let seed = loaded.events
const total = seed.length
const afterRead = gc3()

let rangeReader = rangeReaderModule.createRangeReader({ sessionsRoot: SESSIONS_ROOT, diag })
let pluginHandle = windowedLog.installWindowedLog({
  sessions: store,
  windowEvents: WINDOW_EVENTS,
  enabled: true,
  fastRestore: false,
  rangeRead: rangeReader,
  diag,
  compact: ARM === 'compact',
  compactMinEvents: COMPACT_MIN_EVENTS,
  compactLru: COMPACT_LRU,
})
if (ARM === 'compact') await tick(200)

let session = store.prepare(SESSION_ID, { seed, meta: header })
if (ARM === 'compact' && !compactView.isCompactLogContainer(session.log)) {
  let attempts = 0
  while (attempts < 10 && !compactView.isCompactLogContainer(session.log)) {
    attempts += 1
    await tick(100)
    session = store.prepare(SESSION_ID, { seed, meta: header })
  }
  if (attempts > 0) console.error(`（compact：重试 prepare ${attempts} 次）`)
}
const afterPrepare = gc3()

// ---- 生产模拟：局部 seed / loaded.events 自然出作用域（只留 memo 在持久化插件里） ----
seed = null
loaded.events = null
loaded = null
const afterDropLocals = gc3()
const PROD = afterDropLocals

const memoState = () => {
  const memo = persistence?.coldLogMemo
  if (memo === undefined || memo === null) return { entries: 0, events: undefined, frozen: undefined }
  const entry = memo.get(SESSION_ID)
  return {
    entries: typeof memo.size === 'number' ? memo.size : 0,
    events: Array.isArray(entry?.events) ? entry.events.length : undefined,
    frozen: entry?.eventState,
  }
}
const memo0 = memoState()

// ---- 归属诊断（不改变任何持有关系） ----
const isArray = Array.isArray(session.log)
const isContainer = compactView.isCompactLogContainer(session.log)
const logLength = session.log.length
let memoEntry = persistence?.coldLogMemo?.get?.(SESSION_ID)
let memoEvents = memoEntry?.events
/**
 * 列存臂专属诊断：`snapshotEvents()` 是否把整段物化结果**缓存**到实例上。
 *
 * 若 `eventsSnapshot` 是一个长度 == total 的数组，就说明列存路径漏了释放语义
 * （上一轮的 522 MB 首要嫌疑）。这里只读，不动任何持有关系。
 */
const snapHolder = (() => {
  const raw = session.eventsSnapshot
  if (raw === undefined) return undefined
  return { isArray: Array.isArray(raw), length: Array.isArray(raw) ? raw.length : undefined }
})()
const snapStats = (() => {
  const st = pluginHandle?.stats ?? windowedLog.stats
  if (st === undefined || st === null) return undefined
  return {
    compactSnapshots: st.compactSnapshots,
    compactSnapshotEvents: st.compactSnapshotEvents,
    compactSnapshotMs: st.compactSnapshotMs,
  }
})()
let sameObjectSlots = 0
let realSlots = 0
let skeletonSlots = 0
let logJsonBytes = 0
if (isArray) {
  for (let i = 0; i < logLength; i += 1) {
    const event = session.log[i]
    if (event === null || event === undefined) continue
    if (memoEvents !== undefined && event === memoEvents[i]) sameObjectSlots += 1
    if (slim.isSkeletonEvent(event)) skeletonSlots += 1
    else realSlots += 1
    logJsonBytes += Buffer.byteLength(JSON.stringify(event))
  }
}
const record = compactView.compactRecordOfSession(session)
const resident = typeof record?.store?.residentBytes === 'function' ? record.store.residentBytes() : undefined

// ---- 分步释放 ----
const steps = []

/** 放 session.log（骨架：置空全部槽；列存：releaseCompactForId + 断引用）。 */
function releaseLog() {
  if (isContainer) {
    try {
      compactView.releaseCompactForId(SESSION_ID)
    } catch (error) {
      console.error(`releaseCompactForId 失败 ${String(error)}`)
    }
    try {
      session.surfaceManager.log = null
      session.log = null
    } catch {
      /* 断引用失败不影响下一步 */
    }
    return
  }
  const log = session.log
  if (Array.isArray(log)) {
    for (let i = 0; i < log.length; i += 1) if (log[i] !== null) log[i] = null
  }
  try {
    if (session.surfaceManager !== null && session.surfaceManager !== undefined) session.surfaceManager.log = []
    session.log = []
  } catch (error) {
    console.error(`清骨架槽失败 ${String(error)}`)
  }
}

function clearMemo() {
  try {
    persistence?.coldLogMemo?.clear?.()
  } catch (error) {
    console.error(`清 coldLogMemo 失败 ${String(error)}`)
  }
}

function step(label, action, from) {
  action()
  const after = gc3()
  steps.push({ label, before: from, after, freed: from - after })
  return after
}

let cursor = PROD
const order = ORDER === 'log-first' ? ['log', 'memo'] : ['memo', 'log']
for (const which of order) {
  if (which === 'log') cursor = step('releaseLog', releaseLog, cursor)
  else cursor = step('clearColdLogMemo', clearMemo, cursor)
}
const afterLogAndMemo = cursor

// ---- 判决步：列存臂的 `eventsSnapshot` 是否持有整段物化副本 ----
// 清完 memo + 放完容器之后，实例上若还有一个长度 == total 的数组，
// 那就是 `eventsSnapshot ??= Object.freeze([...this.log])` 的永久缓存。
let eventsSnapshotLive
cursor = step('clearEventsSnapshot', () => {
  const live = session?.eventsSnapshot
  eventsSnapshotLive = live === undefined
    ? { defined: false, isArray: false, length: undefined }
    : { defined: true, isArray: Array.isArray(live), length: Array.isArray(live) ? live.length : undefined }
  try {
    if (session !== null && session !== undefined) session.eventsSnapshot = undefined
  } catch {
    /* 不可写就当作没有 */
  }
}, cursor)
const afterClearSnapshot = cursor
// 放 rangeReader / 读句柄
cursor = step('dropRangeReaderHandle', () => {
  try {
    if (typeof rangeReader?.dispose === 'function') rangeReader.dispose()
    if (typeof rangeReader?.close === 'function') rangeReader.close()
  } catch {
    /* 无 dispose 也无妨：下面断引用即可 */
  }
  try {
    handle.close?.()
  } catch {
    /* 只读句柄 */
  }
  handle = null
  rangeReader = null
}, cursor)
// 放 Session 自身 + store
cursor = step('dropSession', () => {
  try {
    try { delete session[Symbol.for('dsh.sessionFirstpaint.windowState')] } catch { /* noop */ }
    if (session.surfaceManager) { try { session.surfaceManager.sessions?.clear?.() } catch { /* noop */ } }
    session = null
  } catch {
    /* noop */
  }
}, cursor)
// 放插件/宿主壳（只留「谁被清」的逐步证据；这一步用来找残余持有者）
let pluginHandleKeep = pluginHandle
cursor = step('dropPluginHost', () => {
  try {
    pluginHandle = null
    store = null
    persistence = null
    ctx = null
  } catch {
    /* noop */
  }
}, cursor)
const afterAll = cursor

// ---- 追加诊断（不改变上面的步进口径，用来定位残余持有者）----
// ① 探针自身的 memo 别名：`memoEntry.events` 就是宿主解码图本身，
//    清 `coldLogMemo` 清不掉它（本地 const 仍强引用）。null 掉看掉多少。
cursor = step('dropMemoAliases', () => {
  memoEntry = null
  memoEvents = null
}, cursor)
const afterMemoAliases = cursor
// ② 列存模块内部强引用：`compactSessionRecords` 一个强 Set 仍持有 record。
//    这里只报数，不 decompact（decompact 会重新物化 522 MB，反而污染判决）。
const afterStopPlugin = cursor

const delta = (a, b) => a - b
const rows = {
  arm: ARM,
  order: ORDER,
  session: SESSION_ID,
  form: isContainer ? 'columnar-container' : (isArray ? 'windowed-skeleton' : 'unknown'),
  totalEvents: total,
  logLength,
  skeletonSlots,
  realSlots,
  sameObjectSlots,
  logJsonBytes,
  eventsSnapshot: snapHolder,
  compactSnapshotStats: snapStats,
  compactRecordCount: (() => {
    try {
      return compactView.compactRecordCount?.()
    } catch {
      return undefined
    }
  })(),
  baseHeap: base,
  afterRead,
  afterPrepare,
  afterDropLocals,
  prodHeap: PROD,
  prodDeltaVsBase: delta(PROD, base),
  prodPerEvent: delta(PROD, base) / total,
  memoEntries: memo0.entries,
  memoEvents: memo0.events,
  memoFrozen: memo0.frozen,
  selfResidentBytes: resident?.total,
  steps,
  afterLogAndMemo,
  eventsSnapshotLive,
  afterClearSnapshot,
  afterMemoAliases,
  afterAll,
  totalFreedFromProd: delta(PROD, afterAll),
  diagCount: DIAG.length,
}

console.log('='.repeat(88))
console.log(`宿主解码缓存常驻性（${ARM} 臂，order=${ORDER}，pid=${process.pid}）`)
console.log('='.repeat(88))
console.log(`会话                ${SESSION_ID}｜总事件 ${total}`)
console.log(`形态                ${rows.form}｜log.length=${logLength}｜骨架槽=${isArray ? skeletonSlots : '(n/a)'}｜真身槽=${isArray ? realSlots : '(n/a)'}`)
console.log(`log 槽与 memo 同对象 ${sameObjectSlots} 个（严格 ===；>0 说明两处共享同一 frozen 图）`)
console.log(`base                ${fix(mb(base))} MB`)
console.log(`读盘后              ${fix(mb(afterRead))} MB`)
console.log(`prepare 后          ${fix(mb(afterPrepare))} MB`)
console.log(`放局部 seed 后      ${fix(mb(afterDropLocals))} MB`)
console.log(`★ 生产路径(不清memo) ${fix(mb(PROD))} MB  增量 ${fix(mb(delta(PROD, base)))} MB = ${fix(PROD === 0 ? 0 : delta(PROD, base) / total)} B/ev`)
console.log(`coldLogMemo         条目 ${memo0.entries}｜events ${memo0.events}｜eventState ${memo0.frozen}`)
console.log(`★ eventsSnapshot(实例上) ${JSON.stringify(snapHolder)}｜snapshot 统计 ${JSON.stringify(snapStats)}`)
console.log(`★ 放容器+清memo 后 eventsSnapshot ${JSON.stringify(eventsSnapshotLive)}`)
console.log('--- 分步释放（每步 3 轮 GC 后量 heapUsed）---')
for (const row of steps) {
  console.log(`  ${row.label.padEnd(22)} ${fix(mb(row.before)).padStart(9)} → ${fix(mb(row.after)).padStart(9)} MB`
    + `  掉 ${fix(mb(row.freed))} MB`)
}
console.log(`清 log+清 memo 后   ${fix(mb(afterLogAndMemo))} MB｜全放后 ${fix(mb(afterAll))} MB`
  + `（从生产路径共掉 ${fix(mb(delta(PROD, afterAll)))} MB）`)
console.log('='.repeat(88))
console.log(JSON.stringify(rows))

try {
  if (!KEEP_TEMP) rmSync(TMP_ROOT, { recursive: true, force: true })
  else console.error(`夹具保留在 ${TMP_ROOT}`)
} catch {
  /* 清理失败不影响结果 */
}
process.exit(0)
