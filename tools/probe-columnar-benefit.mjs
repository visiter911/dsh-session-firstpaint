#!/usr/bin/env node
/**
 * ## 列存到底省不省内存：真实大会话 + 真 heap 口径（单臂单进程）
 *
 * 背景：此前那轮「真机」用的是 **180 B/事件的小 payload 合成会话**，量出
 * 「列存 126 B/ev > 骨架 79 B/ev、反而更贵」。那个结论**只在那个规模/payload 下
 * 成立**，因为它比的是「列存固定开销 vs 骨架常数」，而骨架常数**取决于 payload**：
 * `slim-events.skeletonPlainData()` 的策略是「留标量、砍容器」，而
 * `tool/call.data.arguments` 是**字符串（标量）**——它被骨架原样保留。
 * 所以 payload 一大，骨架反而很肥，列存（把字符串压进字典/列）才可能赢。
 *
 * 本探针用**同一份真实会话**把两种形态各量一次，只回答一个问题：
 * 在真实大会话上，列存相对骨架**省 / 持平 / 更费**。
 *
 * ### 两臂
 *
 * | 臂 | `installWindowedLog` 参数 | 形态 |
 * |---|---|---|
 * | `skeleton` | `enabled:true, compact:false` | `tryWindow()` 窗口化骨架（`Array.isArray(log)===true`） |
 * | `compact`  | `enabled:true, compact:true`  | `tryCompact()` 列存混合容器（`Array.isArray(log)===false`） |
 *
 * **每臂一个独立进程**（`test.mjs --mem-worker` 的既定方法论：同进程连测会让
 * 上一轮的深拷贝/冻结产物抬高 `base`，实测斜率能算成负数）。串行跑，绝不并发。
 *
 * ### 口径（三列严格分开，不许互相换算）
 *
 * 1. **真 heap B/ev（主结论）**：`process.memoryUsage().heapUsed`
 *    （`--expose-gc` + 3 轮 `globalThis.gc()`），
 *    分子 = `after - base`（载入增量），**分母 = 会话总事件数**（两臂同分母）。
 * 2. **自报 B/ev**：`residentBytes()` / `COMPACT-APPLY` 的 `resident=`
 *    —— 那是插件按容器自估的数，**分母是 compacted ev**，与真 heap 不可混比。
 * 3. **条数**：骨架条数 / `column=`·`keep=`·`tail=`。
 *
 * ### 为什么必须清 `coldLogMemo`（否则测出假「持平」）
 *
 * `dsh-session-persistence-jsonl` 的 `decodeStoredLog()` 会把解出来的**全量真事件**
 * （deep-frozen）memo 在 `persistence.coldLogMemo` 里。不清它，两臂都被这份
 * 全量真事件钉住，差值被稀释成噪声 → 假的「持平」。两臂**同样处理**：
 * `prepare` 之后 `coldLogMemo.clear()` + 断开 seed 引用 + 撤读句柄，再 GC。
 * 被清掉的那份有多大，由 `--arm payload` 用真 heap 单独量（见输出
 * `memoPinnedBytes`）——这是「本次对比把宿主解码缓存排除在外」的透明度，
 * 不是改测法。
 *
 * ### 只读纪律
 *
 * 真实会话目录**只读**：先把 `session-<id>/` 整个 `cpSync` 到 `%TEMP%`，
 * 再让**真 jsonl 后端**从临时根解码（同一份字节、同一条读路径），
 * `~/.dsh/sessions` 零写入。
 *
 * ### 不能调 `handle.stop()`
 *
 * `stop()` 会对列存会话执行 `decompact()`（把容器还原成满数组），列存臂
 * 一停就量到真身。所以两臂都**不**调 `stop()`：进程打印完即退出。
 *
 * ### 用法
 *
 * ```
 * node --expose-gc --max-old-space-size=3072 tools/probe-columnar-benefit.mjs --arm skeleton
 * node --expose-gc --max-old-space-size=3072 tools/probe-columnar-benefit.mjs --arm compact
 * node --expose-gc --max-old-space-size=3072 tools/probe-columnar-benefit.mjs --arm payload
 * node --expose-gc --max-old-space-size=3072 tools/probe-columnar-benefit.mjs --arm rep-skeleton
 * node --expose-gc --max-old-space-size=3072 tools/probe-columnar-benefit.mjs --arm rep-compact
 * ```
 *
 * 五个臂（**每臂一个独立进程**，串行）：
 *
 * | 臂 | 量什么 |
 * |---|---|
 * | `skeleton` | 装插件 `compact:false` → 窗口骨架，量「载入后 3 轮 GC 的 heapUsed 增量」 |
 * | `compact`  | 装插件 `compact:true`  → 列存容器，同上 |
 * | `payload`  | 不装插件，只量 payload 量级（JSON 总量 / `tool/call.arguments` / 全量真事件真 heap / `coldLogMemo` 被排除的那份） |
 * | `rep-skeleton` / `rep-compact` | **不建 Session**，只把前缀 97,508 条真事件转成该形态，再丢真身，量「纯表示」真 heap |
 *
 * `rep-*` 两臂是交叉校验：会话臂的增量 = 纯表示 + 必须保留的真身（尾窗 2000 + 保留集 1467）+ 宿主壳。
 * 三者对不上就说明会话臂里有别的持有者（回退点 / 缓存），不许直接把差值当结论。
 *
 * 可选：`--session <id>`（默认 c6fe563f，`session-` 前缀可省）、`--project <dir 名>`、
 * `--window 2000`、`--min 3000`、`--lru 2000`、`--prefix 98975`、`--keep-temp`。
 *
 * 退出码：0 = 量到数；2 = 环境/夹具错误（会打印原因）。
 */

import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ==================== 参数 ====================

const argv = process.argv.slice(2)

/**
 * 取 `--name value`；缺值或下一个 token 又是 `--x` 时视为布尔真。
 *
 * @param {string} name - 参数名（不含 `--`）。
 * @param {string | boolean} fallback - 缺省值。
 * @returns {string | boolean} 值。
 */
function opt(name, fallback) {
  const at = argv.indexOf(`--${name}`)
  if (at === -1) return fallback
  const value = argv[at + 1]
  return value === undefined || value.startsWith('--') ? true : value
}

/** 臂：`skeleton` | `compact` | `payload`。 */
const ARM = String(opt('arm', 'skeleton'))
/**
 * 真实会话 id（默认主测对象 c6fe563f）。
 *
 * 注意：后端把**整个目录名**当 id（`encodeSegment(id)` 原样使用，dir = id），
 * 而真实目录名带 `session-` 前缀 —— 所以 id 必须是 `session-<uuid>`，
 * 只传 uuid 会 `SessionPersistenceNotFoundError`。两种写法都接受，自动补前缀。
 */
const SESSION_ID_RAW = String(opt('session', 'c6fe563f-a659-4555-9486-9f7152bb1307'))
const SESSION_ID = SESSION_ID_RAW.startsWith('session-') ? SESSION_ID_RAW : `session-${SESSION_ID_RAW}`
/** 会话所在的 project 目录名（真实会话根下的一级目录）。 */
const PROJECT = String(opt('project', '--G-deepseek~0020harness--'))
/** 用户主目录（Windows 上 `homedir()` 即 `USERPROFILE`；保留环境变量覆盖）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
/** DSH 数据根（与宿主 `DSH_HOME` 约定一致）。 */
const DSH_HOME = process.env.DSH_HOME ?? join(USER_HOME, '.dsh')
/** 真实会话根（只读；可用 `DSH_SESSIONS_ROOT` 覆盖）。 */
const REAL_ROOT = process.env.DSH_SESSIONS_ROOT ?? join(DSH_HOME, 'sessions')
/** 尾窗事件数（与部署默认一致）。 */
const WINDOW_EVENTS = Number(opt('window', 2000))
/** 列存最小事件数（`compactMinEvents` 默认 3000）。 */
const COMPACT_MIN_EVENTS = Number(opt('min', 3000))
/** 列存 LRU 容量（`compactLru` 默认 2000）。 */
const COMPACT_LRU = Number(opt('lru', 2000))
/** 保留 `%TEMP%` 夹具（排查用）。 */
const KEEP_TEMP = argv.includes('--keep-temp')

/** 宿主 `@deepseek-ai` 包根（与 test.mjs / 其它探针同一口径）。 */
const HOST_ROOT = process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
const HOST_URL = pathToFileURL(HOST_ROOT.endsWith('/') ? HOST_ROOT : `${HOST_ROOT}/`).href
const LIB_URL = new URL('../lib/', import.meta.url).href

if (typeof globalThis.gc !== 'function') {
  console.error('需要 `--expose-gc`（真 heap 口径要求 3 轮 globalThis.gc()）')
  process.exit(2)
}
if (!['skeleton', 'compact', 'payload', 'rep-skeleton', 'rep-compact'].includes(ARM)) {
  console.error(`未知 --arm "${ARM}"，可选：skeleton|compact|payload|rep-skeleton|rep-compact`)
  process.exit(2)
}

// ==================== 真 heap 口径 ====================

/**
 * 3 轮 GC 后的 `heapUsed`（本轮唯一真 heap 口径）。
 *
 * @returns {number} 字节。
 */
function gc3() {
  for (let round = 0; round < 3; round += 1) globalThis.gc()
  return process.memoryUsage().heapUsed
}

/** 人读的 MB。 */
const mb = (bytes) => bytes / 1048576

/** 定点格式化。 */
const fix = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : String(value))

// ==================== 夹具：把真实会话复制到 %TEMP%（真实目录只读） ====================

const TMP_ROOT = join(tmpdir(), `fp-columnar-${ARM}-${process.pid}`)
const SESSIONS_ROOT = join(TMP_ROOT, 'sessions')
const SESSION_DIR_NAME = SESSION_ID
const SOURCE_DIR = join(REAL_ROOT, PROJECT, SESSION_DIR_NAME)
const TARGET_DIR = join(SESSIONS_ROOT, PROJECT, SESSION_DIR_NAME)

mkdirSync(dirname(TARGET_DIR), { recursive: true })
try {
  cpSync(SOURCE_DIR, TARGET_DIR, { recursive: true })
} catch (error) {
  console.error(`复制真实会话失败（源：${SOURCE_DIR}）：${String(error)}`)
  process.exit(2)
}

// ==================== 宿主动态导入 ====================

const cordis = await import(`${HOST_URL}cordis/lib/index.js`)
const backend = await import(`${HOST_URL}dsh-session-persistence-jsonl/lib/index.js`)
const S = await import(`${HOST_URL}dsh-session/lib/index.js`)
const windowedLog = await import(`${LIB_URL}windowed-log.js`)
const rangeReader = await import(`${LIB_URL}range-reader.js`)
const slim = await import(`${LIB_URL}slim-events.js`)
const compactView = await import(`${LIB_URL}compact-view.js`)

// ## 预装载列存模块（两臂都做，保证进程基线一致）
//
// `installWindowedLog({compact:true})` 里 `loadCompactModules()` 是惰性 `import()`；
// ESM 模块缓存命中后立即就绪。**两臂都预装载**，是为了让「模块代码对象」这笔
// 一次性固定开销**不进任何一臂的增量**——否则开态白背 ~1 MB 代码，差值被污染。
// 这笔固定开销由 `--arm payload` 单独量（输出 `compactModuleBytes`）。
await import(`${LIB_URL}compact-log.js`)
await import(`${LIB_URL}compact-container.js`)
await new Promise((resolve) => { setTimeout(resolve, 0) })

const ctx = new cordis.Context()
await backend.apply(ctx, { root: SESSIONS_ROOT, listConcurrency: 2 })
const persistence = ctx.get('sessionPersistence')
const store = new S.SessionStore(ctx)

/** 插件 `diag` 行（`COMPACT-APPLY` 从这里取原文）。 */
const DIAG = []
const diag = (line) => DIAG.push(line)

// ==================== 载入 ====================

/**
 * 用**真持久化读路径**把真实会话解出来（只读）。
 *
 * @returns {Promise<{ header: object, events: readonly object[], eventState: string | undefined }>}
 *   会话头、全量事件（deep-frozen）、以及后端声明的别名状态。
 */
async function readRealSession() {
  let handle
  try {
    handle = await persistence.open(SESSION_ID, 'read')
    const header = handle.header
    const { events, eventState } = await handle.read(0, undefined)
    return { header, events, eventState }
  } finally {
    try {
      await handle?.close()
    } catch {
      /* 只读句柄关闭失败不影响测量 */
    }
  }
}

/**
 * 后端 `coldLogMemo` 的现状（清之前取，用于透明度报告）。
 *
 * @returns {{ count: number, events: number | undefined, eventState: string | undefined }}
 *   缓存条目数、被 memo 钉住的事件条数、后端声明的别名状态。
 */
function memoSnapshot() {
  const memo = persistence?.coldLogMemo
  if (memo === undefined || memo === null) return { count: 0, events: undefined, eventState: undefined }
  const entry = memo.get(SESSION_ID)
  return {
    count: typeof memo.size === 'number' ? memo.size : 0,
    events: Array.isArray(entry?.events) ? entry.events.length : undefined,
    eventState: typeof entry?.eventState === 'string' ? entry.eventState : undefined,
  }
}

// ==================== 臂：payload（量 payload 量级 + 两笔固定开销） ====================

/**
 * `--arm payload`：不装插件，只量
 *   ① 全量真事件的 payload 量级（总 JSON 字节 / 每事件 / `tool/call.arguments`）；
 *   ② `coldLogMemo` 钉住的真 heap（= 本次对比排除掉的那份）；
 *   ③ 列存两个模块的代码固定开销。
 *
 * @returns {Promise<number>} 退出码。
 */
async function runPayloadArm() {
  const base = gc3()
  const loaded = await readRealSession()
  let events = loaded.events
  const total = events.length
  const pinned = gc3()
  // ---- payload 量级（此刻真事件在手） ----
  let jsonBytes = 0
  let argChars = 0
  let argCount = 0
  let argMax = 0
  /** @type {Map<string, { count: number, bytes: number }>} */
  const byType = new Map()
  for (const event of events) {
    const size = Buffer.byteLength(JSON.stringify(event))
    jsonBytes += size
    const type = typeof event.type === 'string' ? event.type : '(none)'
    const row = byType.get(type) ?? { count: 0, bytes: 0 }
    row.count += 1
    row.bytes += size
    byType.set(type, row)
    if (type === 'tool/call') {
      const args = event.data?.arguments
      if (typeof args === 'string') {
        argChars += args.length
        argCount += 1
        if (args.length > argMax) argMax = args.length
      }
    }
  }
  const topTypes = [...byType.entries()]
    .sort((left, right) => right[1].bytes - left[1].bytes)
    .slice(0, 10)
    .map(([type, row]) => ({ type, count: row.count, bytes: row.bytes }))

  // ---- 骨架到底留了什么（JSON 文本口径，与真 heap 分开报） ----
  //
  // `slim-events.skeletonPlainData()` 的策略是「留标量、砍容器」，所以
  // `tool/call.data.arguments` 这类**字符串标量**会被原样保留。这里量一遍
  // 「骨架 JSON 总字节」，用来解释骨架真 heap 为什么可能远大于自报值。
  let skeletonJsonBytes = 0
  let skeletonJsonMax = 0
  let skeletonJsonMaxType = ''
  for (const event of events) {
    const size = Buffer.byteLength(JSON.stringify(slim.skeletonizeEvent(event)))
    skeletonJsonBytes += size
    if (size > skeletonJsonMax) {
      skeletonJsonMax = size
      skeletonJsonMaxType = typeof event.type === 'string' ? event.type : '(none)'
    }
  }

  // ---- 清 memo：量「全量真事件」与「被排除掉的那份」真 heap ----
  //
  // 必须同时断掉两处引用，否则量到的是 0：
  //   ① `persistence.coldLogMemo`（后端 memo 的 deep-frozen 原图）；
  //   ② `loaded.events` / 本地 `events`（`readCurrent()` 返回的 `.slice()` 指针副本）。
  const memo = memoSnapshot()
  persistence?.coldLogMemo?.clear?.()
  events = null
  loaded.events = null
  const freed = gc3()
  const fullGraphBytes = pinned - freed

  console.log('='.repeat(88))
  console.log(`payload 量级（真实会话 ${SESSION_ID}，不装插件）`)
  console.log('='.repeat(88))
  console.log(`事件总数            ${total}`)
  console.log(`唯一 payload 总量   ${fix(mb(jsonBytes))} MB（JSON 文本）｜${fix(jsonBytes / total)} B/ev`)
  console.log(`tool/call 条数      ${argCount}｜arguments 平均 ${fix(argChars / Math.max(1, argCount))} 字符`
    + `｜最长 ${argMax}`)
  console.log(`coldLogMemo（清前） size=${memo.count} 条条目｜钉住 events=${memo.events}`
    + `｜eventState=${memo.eventState}`)
  console.log(`全量真事件真 heap   ${fix(mb(fullGraphBytes))} MB＝${fix(fullGraphBytes / total)} B/ev`
    + `（pinned=${fix(mb(pinned))} → freed=${fix(mb(freed))}）`)
  console.log(`骨架 JSON 总量      ${fix(mb(skeletonJsonBytes))} MB＝${fix(skeletonJsonBytes / total)} B/ev`
    + `（原图 ${fix(mb(jsonBytes))} MB＝${fix(jsonBytes / total)} B/ev；最大一条骨架 ${skeletonJsonMax} B，类型 ${skeletonJsonMaxType}）`)
  console.log(`  ↳ 其中 coldLogMemo 是宿主解码缓存的唯一持有者；本次对比两臂都把它清掉后再 GC，`
    + `所以下表两臂的增量**不含**这 ${fix(mb(fullGraphBytes))} MB`)
  console.log('按事件类型（前 10，JSON 字节）')
  for (const row of topTypes) {
    console.log(`  ${row.type.padEnd(26)} ${String(row.count).padStart(7)} 条`
      + ` ${fix(mb(row.bytes)).padStart(9)} MB  ${fix(row.bytes / total).padStart(8)} B/ev(总分母)`)
  }
  console.log(JSON.stringify({
    arm: 'payload',
    session: SESSION_ID,
    totalEvents: total,
    jsonBytes,
    jsonBytesPerEvent: jsonBytes / total,
    skeletonJsonBytes,
    skeletonJsonBytesPerEvent: skeletonJsonBytes / total,
    skeletonJsonMax,
    skeletonJsonMaxType,
    toolCallCount: argCount,
    toolCallArgumentsAverage: argChars / Math.max(1, argCount),
    toolCallArgumentsMax: argMax,
    memoEntries: memo.count,
    memoEvents: memo.events,
    memoEventState: memo.eventState,
    fullGraphBytes,
    fullGraphPerEvent: fullGraphBytes / total,
    baseHeap: base,
    topTypes,
  }))
  return 0
}

/** 让出一轮宏任务（等插件的惰性 `import()` 落地）。 */
const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms) })

// ==================== 臂：rep-skeleton / rep-compact（隔离量「纯表示」） ====================

/**
 * 不建 `Session`，只把**前缀那 97,508 条真事件**各自转成本形态，再丢掉真身，
 * 用真 heap 量「这份表示本身占多少」。用来交叉校验会话臂的数字：
 *   - 若与「会话臂增量 − base − 尾窗/保留集」吻合 ⇒ 会话臂可信；
 *   - 若差一个量级 ⇒ 会话臂里有测量污染（另有持有者在钉原始事件）。
 *
 * 前缀长度取会话臂实测的 `prefix=98975`（`COMPACT-APPLY` / `WINDOW apply` 同值），
 * 于是两臂保留的真身条数相同（keep 1467 + tail 2000），差值只反映前缀表示。
 *
 * @returns {Promise<number>} 退出码。
 */
async function runRepArm() {
  const base = gc3()
  const loaded = await readRealSession()
  let events = loaded.events
  const total = events.length
  const PREFIX = Number(opt('prefix', 98975))
  const isColumnar = ARM === 'rep-compact'
  let rep
  let resident
  if (isColumnar) {
    const { CompactLog } = await import(`${LIB_URL}compact-log.js`)
    const prefixEvents = events.slice(0, PREFIX)
    rep = CompactLog.fromEvents(prefixEvents, { lruCapacity: COMPACT_LRU })
    prefixEvents.length = 0
    resident = typeof rep.residentBytes === 'function' ? rep.residentBytes() : undefined
  } else {
    rep = new Array(PREFIX)
    for (let i = 0; i < PREFIX; i += 1) rep[i] = slim.skeletonizeEvent(events[i])
  }
  // 丢掉全量真身（memo + read 副本 + 本地），只留下这份表示
  const memo = memoSnapshot()
  persistence?.coldLogMemo?.clear?.()
  events = null
  loaded.events = null
  const after = gc3()
  // **必须读一次 `rep`**：否则 V8 会把「赋值后从未被读」的局部变量当死存储消掉，
  // 表示对象立刻变垃圾，量出假的 0.9 MB（踩过）。
  const repLength = rep.length
  const delta = after - base
  console.log('='.repeat(88))
  console.log(`隔离表示真 heap（${ARM} 臂，pid=${process.pid}）`)
  console.log('='.repeat(88))
  console.log(`前缀条数            ${PREFIX}／总事件 ${total}（表示长度 ${repLength}）`)
  console.log(`base heap           ${fix(mb(base))} MB`)
  console.log(`表示 + 3 轮 GC 后   ${fix(mb(after))} MB`)
  console.log(`表示真 heap         ${fix(mb(delta))} MB = ${fix(delta / PREFIX)} B/ev（分母＝前缀条数 ${PREFIX}）`
    + `｜按总事件分母 = ${fix(delta / total)} B/ev`)
  if (resident !== undefined) {
    console.log(`自报 residentBytes  ${fix(mb(resident.total))} MB = ${fix(resident.total / PREFIX)} B/ev`
      + `（自报，不与真 heap 混比）`)
  }
  console.log(`coldLogMemo 清前    size=${memo.count}｜events=${memo.events}`)
  console.log('='.repeat(88))
  console.log(JSON.stringify({
    arm: ARM,
    session: SESSION_ID,
    totalEvents: total,
    prefixEvents: PREFIX,
    baseHeap: base,
    afterHeap: after,
    deltaBytes: delta,
    deltaPerPrefixEvent: delta / PREFIX,
    deltaPerTotalEvent: delta / total,
    selfResidentBytes: resident?.total,
    memoEvents: memo.events,
  }))
  return 0
}

// ==================== 臂：skeleton / compact ====================

/**
 * 装插件 + 从真实读路径载入 + 量真 heap 增量。
 *
 * @returns {Promise<number>} 退出码。
 */
async function runHeapArm() {
  const base = gc3()

  // ---- 真持久化读路径（全量真事件） ----
  const loaded = await readRealSession()
  let seed = loaded.events
  const total = seed.length
  const afterRead = gc3()

  // ---- 装插件 ----
  const handle = windowedLog.installWindowedLog({
    sessions: store,
    windowEvents: WINDOW_EVENTS,
    enabled: true,
    fastRestore: false,
    rangeRead: rangeReader.createRangeReader({ sessionsRoot: SESSIONS_ROOT, diag }),
    diag,
    compact: ARM === 'compact',
    compactMinEvents: COMPACT_MIN_EVENTS,
    compactLru: COMPACT_LRU,
  })

  // ---- 等列存模块就绪（`loadCompactModules()` 的惰性 import 刚发起） ----
  //
  // 不等到位就第一个 `prepare`，会命中 `COMPACT-SKIP reason=modules-not-ready`
  // 并**回落到窗口化骨架**——那会静默量错形态（实测踩过：compact 臂量出
  // 骨架的 5,858 B/ev）。模块已在文件头预装载，这里只要让出几轮宏任务。
  if (ARM === 'compact') await tick(200)

  // ---- 构造会话（`prepare` + seed = 真实路径；不做 append，保持只读） ----
  let session = store.prepare(SESSION_ID, { seed, meta: loaded.header })
  // 极少数情况下第一个 prepare 仍赶在模块就绪之前：重试（旧 session 无引用，
  // GC 会回收；`SessionStore.prepare` 不把会话放进 store，所以可重复调用）。
  if (ARM === 'compact' && !compactView.isCompactLogContainer(session.log)) {
    let attempts = 0
    while (attempts < 10 && !compactView.isCompactLogContainer(session.log)) {
      attempts += 1
      await tick(100)
      session = store.prepare(SESSION_ID, { seed, meta: loaded.header })
    }
    if (attempts > 0) console.error(`（compact：重试 prepare ${attempts} 次才接上列存）`)
  }
  // 诊断：此刻「全量真事件（memo + seed 副本）」**与**会话 log 同时在手，
  // 若 `Session.create` 是深拷贝，这里会看到两份图（≈2× 全量）。
  const afterPrepare = gc3()

  // ---- 断掉所有指向「全量真事件」的引用（否则量到的是两份数据） ----
  //
  // 两处都必须断：`seed`（`Session.create` 的输入）与 `loaded.events`
  // （后端 `.slice()` 的指针副本）。只断 `seed` 会让 coldLogMemo 图仍被
  // `loaded.events` 钉住，增量里白背一整份 100k 真事件。
  const memo = memoSnapshot()
  persistence?.coldLogMemo?.clear?.()
  seed = null
  loaded.events = null
  const memoCleared = memoSnapshot()
  const after = gc3()

  // ---- 形态自检 ----
  const isArray = Array.isArray(session.log)
  const isContainer = compactView.isCompactLogContainer(session.log)
  const logLength = session.log.length
  let skeletonCount = 0
  if (isArray) {
    for (let i = 0; i < logLength; i += 1) {
      if (slim.isSkeletonEvent(session.log[i])) skeletonCount += 1
    }
  }
  const windowState = session[Symbol.for('dsh.sessionFirstpaint.windowState')]
  const record = compactView.compactRecordOfSession(session)
  const resident = typeof record?.store?.residentBytes === 'function' ? record.store.residentBytes() : undefined
  const compactApply = DIAG.find((line) => line.startsWith('COMPACT-APPLY'))
  const windowApply = DIAG.find((line) => line.startsWith('WINDOW apply'))
  const stats = handle.stats()

  const delta = after - base
  const perEvent = delta / total
  const rows = {
    arm: ARM,
    session: SESSION_ID,
    project: PROJECT,
    form: isContainer ? 'columnar-container' : (isArray ? 'windowed-skeleton' : 'unknown'),
    totalEvents: total,
    logLength,
    skeletonCount: isArray ? skeletonCount : 0,
    baseHeap: base,
    afterReadHeap: afterRead,
    afterPrepareHeap: afterPrepare,
    afterHeap: after,
    deltaBytes: delta,
    deltaPerEvent: perEvent,
    // 自报（不可与真 heap 混比）
    selfReport: {
      residentBytes: resident,
      residentTotal: resident?.total,
      compactApply: compactApply ?? null,
      windowApply: windowApply ?? null,
      statsSkeletonEvents: stats.skeletonEvents,
      statsSkeletonBytes: stats.skeletonBytes,
      statsCompacted: stats.compacted,
      statsCompactPrefixEvents: stats.compactPrefixEvents,
    },
    // 透明度：本次对比排除掉的宿主解码缓存
    memoEntriesBefore: memo.count,
    memoEventsBefore: memo.events,
    memoEventState: memo.eventState,
    memoEntriesAfterClear: memoCleared.count,
    diagCount: DIAG.length,
  }

  console.log('='.repeat(88))
  console.log(`真 heap 增量（${ARM} 臂，独立进程 pid=${process.pid}）`)
  console.log('='.repeat(88))
  console.log(`会话                ${SESSION_ID}`)
  console.log(`形态                ${rows.form}`)
  console.log(`总事件数（分母）    ${total}｜log.length=${logLength}｜骨架条数=${isArray ? skeletonCount : '(容器，不适用)'}`)
  console.log(`base heap           ${fix(mb(base))} MB`)
  console.log(`载入后（读盘+解析） ${fix(mb(afterRead))} MB`)
  console.log(`prepare 后（未清）  ${fix(mb(afterPrepare))} MB（含 seed/memo 两份引用，仅诊断）`)
  console.log(`3 轮 GC 后（扣 seed）${fix(mb(after))} MB`)
  console.log(`真 heap 增量        ${fix(mb(delta))} MB = ${fix(perEvent)} B/ev（分母 ${total} 条总事件）`)
  console.log('--- 自报（插件自估，不可与真 heap 混比；分母是 compacted ev / 骨架条数）---')
  if (windowApply !== undefined) console.log(`  ${windowApply}`)
  if (compactApply !== undefined) console.log(`  ${compactApply}`)
  console.log(`  residentBytes()=${resident === undefined ? '(无列存记录)'
    : `${fix(mb(resident.total))} MB / ${fix(resident.total / Math.max(1, total))} B per 总事件`}`)
  console.log(`  stats: skeletonEvents=${stats.skeletonEvents} skeletonBytes=${stats.skeletonBytes}`
    + ` compacted=${stats.compacted} compactPrefixEvents=${stats.compactPrefixEvents}`)
  console.log('--- 透明度：被排除的宿主解码缓存（coldLogMemo）---')
  console.log(`  清前 size=${memo.count}｜events=${memo.events}｜eventState=${memo.eventState}`
    + ` → 清后 size=${memoCleared.count}`)
  console.log('='.repeat(88))
  console.log(JSON.stringify(rows))

  // 形状自检失败必须是硬错误（否则报的数是另一个形态）
  if (ARM === 'skeleton' && !(isArray && skeletonCount > 0)) {
    console.error(`× 骨架臂没量到骨架形态：isArray=${isArray} skeletonCount=${skeletonCount}`)
    return 2
  }
  if (ARM === 'compact' && !isContainer) {
    console.error(`× 列存臂没量到列存容器：isArray=${isArray}`
      + `｜COMPACT-APPLY=${compactApply ?? '(缺)'}`
      + `｜相关 diag：${DIAG.filter((line) => line.startsWith('COMPACT')).slice(-4).join(' ｜ ') || '(无)'}`)
    return 2
  }

  // ---- 诊断：那坨常驻到底挂在谁身上（**测量已完成**，此处只诊断） ----
  //
  // 分两阶段把 `session.log` 的槽位置空并各 GC 一次：
  //   阶段 1 只清**骨架槽** → 骨架的真 heap；
  //   阶段 2 清**真身槽**（保留集 + 尾窗）→ 真身的真 heap。
  // 两者相加 ≈ 载入增量，就能定「那 500+ MB 到底在谁身上」。
  if (Array.isArray(session.log)) {
    const log = session.log
    // 先量「槽里到底是瘦骨架还是肥真身」：JSON 文本口径，只做归属诊断。
    let slotJson = 0
    let skelJson = 0
    let slotJsonMax = 0
    let slotJsonMaxSeq = -1
    const sizes = new Float64Array(log.length)
    for (let i = 0; i < log.length; i += 1) {
      const event = log[i]
      if (event === null || event === undefined) continue
      const size = Buffer.byteLength(JSON.stringify(event))
      sizes[i] = size
      slotJson += size
      if (slim.isSkeletonEvent(event)) skelJson += size
      if (size > slotJsonMax) {
        slotJsonMax = size
        slotJsonMaxSeq = i
      }
    }
    console.log(`诊断：log 槽位 JSON 合计 ${fix(mb(slotJson))} MB（其中骨架槽 ${fix(mb(skelJson))} MB）`
      + `｜最大一条 ${slotJsonMax} B @seq=${slotJsonMaxSeq}`
      + `｜最大一条是骨架=${slim.isSkeletonEvent(log[slotJsonMaxSeq] ?? null)}`)
    // ---- 保留集 / 尾窗的真身拆分（回答「218 MB 到底在谁身上」） ----
    {
      const START = total - WINDOW_EVENTS
      const keepRows = []
      const tailRows = []
      let keepBytes = 0
      let tailBytes = 0
      for (let i = 0; i < log.length; i += 1) {
        if (log[i] === null || log[i] === undefined || slim.isSkeletonEvent(log[i])) continue
        const row = { seq: i, bytes: sizes[i], type: typeof log[i].type === 'string' ? log[i].type : '(none)' }
        if (i < START) {
          keepRows.push(row)
          keepBytes += row.bytes
        } else {
          tailRows.push(row)
          tailBytes += row.bytes
        }
      }
      const per = (bytes, count) => (count === 0 ? 0 : bytes / count)
      console.log(`诊断：保留集 keep=${keepRows.length} 条，JSON 合计 ${fix(mb(keepBytes))} MB`
        + `（${fix(per(keepBytes, keepRows.length))} B/条）`
        + `｜尾窗 tail=${tailRows.length} 条，JSON 合计 ${fix(mb(tailBytes))} MB`
        + `（${fix(per(tailBytes, tailRows.length))} B/条）`
        + `｜两者合计 ${fix(mb(keepBytes + tailBytes))} MB（真 heap 见下一行）`)
      const byType = new Map()
      for (const row of keepRows) {
        const acc = byType.get(row.type) ?? { count: 0, bytes: 0 }
        acc.count += 1
        acc.bytes += row.bytes
        byType.set(row.type, acc)
      }
      const topKeepTypes = [...byType.entries()]
        .sort((left, right) => right[1].bytes - left[1].bytes)
        .slice(0, 10)
      console.log('诊断：keep 的类型分布（前 10，按 JSON 字节）')
      for (const [type, acc] of topKeepTypes) {
        console.log(`        ${type.padEnd(26)} ${String(acc.count).padStart(5)} 条`
          + ` ${fix(mb(acc.bytes)).padStart(8)} MB ${fix(per(acc.bytes, acc.count)).padStart(9)} B/条`)
      }
      const topKeepRows = [...keepRows].sort((left, right) => right.bytes - left.bytes).slice(0, 5)
      console.log('诊断：keep 里 payload 最大的 5 条'
        + `｜${topKeepRows.map((row) => `seq=${row.seq} ${row.type} ${row.bytes}B`).join('；')}`)
      // ---- keep 的 seq 分布：散点还是连续长 run（判别逻辑是否有误） ----
      let longest = 0
      let longestFrom = -1
      let run = 0
      let runFrom = -1
      for (let k = 0; k < keepRows.length; k += 1) {
        if (k > 0 && keepRows[k].seq === keepRows[k - 1].seq + 1) {
          run += 1
        } else {
          run = 1
          runFrom = keepRows[k].seq
        }
        if (run > longest) {
          longest = run
          longestFrom = runFrom
        }
      }
      console.log(`诊断：keep seq 分布 前20=[${keepRows.slice(0, 20).map((row) => row.seq).join(',')}]`)
      console.log(`        后20=[${keepRows.slice(-20).map((row) => row.seq).join(',')}]`
        + `｜最长连续 run=${longest} @seq=${longestFrom}`
        + `｜keep 占前缀比例=${fix((keepRows.length / Math.max(1, START)) * 100)}%`)
    }
    // 槽位 JSON 只有几十 MB 却占了几百 MB heap ⇒ 必有「JSON 看不见的引用」
    // （非枚举属性 / Symbol 键）。把骨架样本的 ownKeys 打出来定性。
    {
      const sample = log.find((event) => event !== null && slim.isSkeletonEvent(event))
      if (sample !== undefined) {
        console.log('诊断：骨架样本 ownKeys=' + JSON.stringify(Reflect.ownKeys(sample).map((key) => String(key)))
          + '｜symbols=' + JSON.stringify(Object.getOwnPropertySymbols(sample).map((key) => String(key)))
          + '｜dataKeys=' + JSON.stringify(Object.keys(sample?.data ?? {}))
          + '｜proto=' + String(Object.getPrototypeOf(sample)?.constructor?.name ?? 'null'))
      }
    }
    let skelSlots = 0
    let fullSlots = 0
    const skelIdx = []
    for (let i = 0; i < log.length; i += 1) if (log[i] !== null && slim.isSkeletonEvent(log[i])) skelIdx.push(i)
    // 前半 / 后半分别置空：均匀 ⇒ 每条骨架自己背着 ~5.4 KB 的隐藏持有；
    // 只在前半或后半掉 ⇒ 是「单点锚」（某个大对象挂在一个槽位上）。
    const mid = skelIdx.length >> 1
    try {
      for (let k = 0; k < mid; k += 1) {
        log[skelIdx[k]] = null
        skelSlots += 1
      }
    } catch (error) {
      console.error(`诊断：清骨架槽失败 ${String(error)}`)
    }
    const afterHalf = gc3()
    try {
      for (let k = mid; k < skelIdx.length; k += 1) {
        log[skelIdx[k]] = null
        skelSlots += 1
      }
    } catch (error) {
      console.error(`诊断：清骨架槽失败 ${String(error)}`)
    }
    const afterSkelSlots = gc3()
    console.log(`诊断：骨架槽前半 ${mid} 个清掉后掉 ${fix(mb(after - afterHalf))} MB`
      + `｜后半 ${skelIdx.length - mid} 个再掉 ${fix(mb(afterHalf - afterSkelSlots))} MB`)
    try {
      for (let i = 0; i < log.length; i += 1) {
        if (log[i] !== null) {
          log[i] = null
          fullSlots += 1
        }
      }
      if (session.surfaceManager !== null && session.surfaceManager !== undefined) {
        session.surfaceManager.log = []
      }
      session.log = []
    } catch (error) {
      console.error(`诊断：清真身槽失败 ${String(error)}`)
    }
    const afterAllSlots = gc3()
    console.log(`诊断：骨架槽 ${skelSlots} 个占 ${fix(mb(after - afterSkelSlots))} MB（${fix((after - afterSkelSlots) / Math.max(1, skelSlots))} B/ev）`
      + `｜真身槽 ${fullSlots} 个占 ${fix(mb(afterSkelSlots - afterAllSlots))} MB`
      + `｜清空后 heap=${fix(mb(afterAllSlots))} MB（base=${fix(mb(base))}）`)
  } else {
    // 列存容器没有可置空的槽位：改为分层释放，看常驻挂在谁身上。
    try {
      compactView.releaseCompactForId(SESSION_ID)
    } catch (error) {
      console.error(`诊断：releaseCompactForId 失败 ${String(error)}`)
    }
    const afterRelease = gc3()
    try {
      session.surfaceManager.log = null
      session.log = null
    } catch (error) {
      console.error(`诊断：断开容器引用失败 ${String(error)}`)
    }
    const afterContainer = gc3()
    console.log(`诊断：releaseCompactForId（放 keepEvents+tailEvents 真身）后 heap=${fix(mb(afterRelease))} MB`
      + `（掉了 ${fix(mb(after - afterRelease))} MB）`
      + `｜再断开容器引用后 heap=${fix(mb(afterContainer))} MB（再掉 ${fix(mb(afterRelease - afterContainer))} MB）`
      + `｜base=${fix(mb(base))} MB`)
  }
  return 0
}

// ==================== 主流程 ====================

let code
try {
  if (ARM === 'payload') code = await runPayloadArm()
  else if (ARM === 'rep-skeleton' || ARM === 'rep-compact') code = await runRepArm()
  else code = await runHeapArm()
} catch (error) {
  console.error(`× ${ARM} 臂失败：${error?.stack ?? String(error)}`)
  code = 2
} finally {
  if (!KEEP_TEMP) {
    try {
      rmSync(TMP_ROOT, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结果 */
    }
  } else {
    console.error(`夹具保留在 ${TMP_ROOT}`)
  }
}
process.exit(code)
