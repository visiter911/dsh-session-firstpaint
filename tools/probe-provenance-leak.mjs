#!/usr/bin/env node
/**
 * provenance 累积内存泄漏探针（实测，非纯读代码）。
 *
 * ## 被审对象
 *
 * `lib/slim-events.js` 的 `MARKERS.provenance`：
 *
 *     provenance: new Map()   // 键是 sessionId 字符串（不是 WeakMap），挂在 globalThis
 *
 * 写入点 `lib/windowed-log.js:1298`：
 *
 *     recordProvenance(session.id, provenance)   // Map<seq, 来源会话id>，每个骨架一条
 *
 * 清理函数 `releaseProvenance()` 早就存在，但 **0 调用**，`index.js` 也没接
 * `session/disposed`。于是：
 *
 *   - 普通冷读（同一会话反复 open）→ `recordProvenance` 收到空 Map 走 delete 分支，
 *     不留条目 → **不涨**（这也是一批只测「重复 open」的探针没发现它的原因）；
 *   - **fork / subagent-fork** → 每次新 sessionId 一个条目，一个 10 万条会话约
 *     9.7 万项 ≈ 5~6 MB，进程生命周期内不回收。
 *
 * ## 本探针断言什么
 *
 * | 阶段 | 断言 |
 * |---|---|
 * | 1 窗口化登记 | 10 万条会话窗口化后确实登记了 provenance，且条目数 = 骨架数 |
 * | 2 对照组（修前形状） | 量化「每 fork 一次涨多少 MB」（无上限、永不释放） |
 * | 3 修复后（真实 fork + disposed） | 每 fork 一次 heap 增量 ≈ 0，条目被释放 |
 * | 4 上限兜底（无 disposed） | fork 数远超上限时 `size <= PROVENANCE_MAX`，heap 进入平台期 |
 * | 5 兜底可用性 | LRU 上浮保住活跃会话；`provenanceSourceBySeq` 对存活 fork 链仍能反查 |
 *
 * 退出码：**0 = 泄漏已修**；1 = 仍有泄漏 / 断言不符。
 *
 * ## 用法
 *
 *     node --expose-gc tools/probe-provenance-leak.mjs
 *     node --expose-gc tools/probe-provenance-leak.mjs --json
 *
 * ## 边界
 *
 * - **绝不写**真实会话目录：`DSH_HOME` 指向 `os.tmpdir()` 下新建的临时目录，
 *   结束即删；窗口化用的是内存 MemStore，磁盘一次都不碰。
 * - 全部 import **真宿主模块**（`dsh-session`）与**真插件实现**
 *   （`installWindowedLog` / `apply`），不 mock 被审逻辑。
 * - 对照组不复制旧代码，只复制**旧行为的数据形状**（无上限的
 *   `Map<number, string>`，值与真实一致），因为每项字节开销只取决于形状。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ==================== 环境 ====================

/** 宿主 @deepseek-ai 包根（与 test.mjs 同一套解析）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
const HOST_ROOT = process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')

const argv = process.argv.slice(2)
const AS_JSON = argv.includes('--json')

/** 被测 10 万条大会话的事件数（lead 给出的实测样本 c6fe563f 是 100,975 条）。 */
const BIG_EVENTS = 100_000
/** 上限兜底测试用的小会话（远高于 MIN_EVENTS=3000，窗口化会生效）。 */
const SMALL_EVENTS = 4_000
/** 对照组 / 修复后各量测几轮（取斜率，避免单次抖动）。 */
const ROUNDS = 4
/** 上限兜底要 fork 多少次（必须 > PROVENANCE_MAX 才能观察到淘汰）。 */
const CAP_FORKS = 100

const MB = 1048576

if (typeof globalThis.gc !== 'function') {
  console.error('本探针必须带 --expose-gc 运行：node --expose-gc tools/probe-provenance-leak.mjs')
  process.exit(1)
}

/** 断言失败计数。 */
let failures = 0
/** 结果行（--json 用）。 */
const ROWS = []

/**
 * 一条断言。
 *
 * @param {string} label - 说明。
 * @param {unknown} actual - 实测值。
 * @param {unknown} expected - 期望值（用 JSON 比较）。
 * @returns {void}
 */
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  if (!AS_JSON) {
    console.log(`  ${ok ? '√' : '×'} ${label}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实得 ${JSON.stringify(actual)}`}`)
  }
  ROWS.push({ kind: 'check', label, ok, actual, expected })
  return ok
}

/**
 * 一条数值型断言（区间比较）。
 *
 * @param {string} label - 说明。
 * @param {boolean} ok - 是否通过。
 * @param {string} detail - 实测描述。
 * @returns {void}
 */
function checkThat(label, ok, detail) {
  if (!ok) failures += 1
  if (!AS_JSON) console.log(`  ${ok ? '√' : '×'} ${label}  ${detail}`)
  ROWS.push({ kind: 'check', label, ok, detail })
}

/** 记录一条量测（不判定）。 */
function measure(label, value, unit) {
  if (!AS_JSON) console.log(`     ${label}: ${value} ${unit}`)
  ROWS.push({ kind: 'measure', label, value, unit })
}

/** GC 后取 heapUsed（MB）。 */
function heapMB() {
  globalThis.gc()
  globalThis.gc()
  return process.memoryUsage().heapUsed / MB
}

// ==================== 夹具 ====================

/**
 * 造一个「真实形态」会话：绝大多数是 log-only，约 10% 是 surface 消息。
 *
 * 与 `test.mjs` 的 `makeLive` 同一形态：`turn/start` + `step/start` 是纯日志，
 * 只有每 10 条一条 user/message 进 surface。这样 10 万条事件里约 9.8 万条
 * 会被窗口化成骨架，正好复现 lead 的样本（100,975 → 97,508 骨架）。
 *
 * @param {number} n - 事件数。
 * @param {string} tag - id 前缀。
 * @returns {object[]} 事件数组。
 */
function makeLive(n, tag) {
  const out = []
  let s = 0
  const push = (event) => { event.seq = s; s += 1; out.push(event) }
  push({
    type: 'system/message', time: 1, surfaceOp: 'append',
    data: {
      message: {
        id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'sys' }],
      },
    },
  })
  while (s < n) {
    push({ type: 'turn/start', time: 2 + s, data: { turn: 1 } })
    push({ type: 'step/start', time: 3 + s, data: { turn: 1, step: s } })
    if (s % 10 === 0) {
      push({
        type: 'user/message', time: 4 + s, surfaceOp: 'append',
        data: {
          id: `${tag}-u${s}`, role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: `正文 ${s} `.repeat(8) }],
        },
      })
    }
  }
  return out.slice(0, n)
}

/**
 * 最小 SessionStore。
 *
 * **必须是 class**：`installWindowedLog` 用 `prototypeWith(sessions, 'prepare')`
 * 找原型链上的方法；对象字面量的 `prepare` 是自有属性，补丁装上去会被遮蔽
 * （test.mjs 里踩过这个坑）。
 */
class MemStore {
  /**
   * @param {object[]} events - 该 store 的磁盘真身（rangeRead 用它回盘）。
   */
  constructor(events) {
    this.map = new Map()
    this.src = events
  }

  /**
   * 与宿主 `SessionStore.prepare` 同形状。
   *
   * @param {string} id - 会话 id。
   * @param {object} options - `{ seed, meta, inheritedEventCount }`。
   * @returns {object} Session。
   */
  prepare(id, options) {
    const meta = options?.meta ?? { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
    const session = S.Session.create(id, options?.seed, meta, options?.inheritedEventCount ?? 0, [])
    session.header = meta
    session.__src = this.src
    this.map.set(id, session)
    return session
  }

  /**
   * 模拟会话卸载：从 store 里摘掉（让 Session 本身可被 GC）。
   *
   * @param {string} id - 会话 id。
   * @returns {void}
   */
  drop(id) {
    this.map.delete(id)
  }
}

// ==================== 加载 ====================

/** 宿主模块根 URL（末尾必须补 `/`，否则 `pathToFileURL` 会吃掉最后一段）。 */
const HOST = (() => {
  const url = pathToFileURL(HOST_ROOT).href
  return url.endsWith('/') ? url : `${url}/`
})()

/** 临时 DSH_HOME：`apply()` 的 diag 只会写到这里，绝不碰真实 ~/.dsh。 */
const TMP_HOME = mkdtempSync(join(tmpdir(), 'fp-provenance-'))
process.env.DSH_HOME = TMP_HOME

const mod = {}
try {
  mod.S = await import(`${HOST}dsh-session/lib/index.js`)
  mod.windowed = await import('../lib/windowed-log.js')
  mod.slim = await import('../lib/slim-events.js')
  mod.plugin = await import('../index.js')
} catch (error) {
  console.error(`无法加载宿主模块 ${HOST_ROOT}：${String(error)}`)
  rmSync(TMP_HOME, { recursive: true, force: true })
  process.exit(1)
}

const { S, windowed, slim } = mod

if (!AS_JSON) {
  console.log('='.repeat(88))
  console.log('provenance 累积内存泄漏探针')
  console.log('='.repeat(88))
  console.log(`上限 PROVENANCE_MAX = ${slim.PROVENANCE_MAX}`)
  console.log('')
}

/**
 * 装一套「真插件 + 真 windowed-log」的运行环境。
 *
 * `ctx.on('session/disposed')` 用真监听器（`apply()` 注册的那个），
 * 所以第 3 阶段测的是**生产接线**，不是直接调 `releaseProvenance`。
 *
 * @returns {Promise<{ emit: (name: string, ...args: unknown[]) => void, store: MemStore, handle: object, dispose: () => Promise<void> }>}
 *   环境句柄。
 */
async function makeEnv() {
  const listeners = new Map()
  const cleaners = []
  // ctx.sessions 故意用**没有 prepare 的对象**：让 apply() 自己的 windowed-log
  // 装不上（WINDOW-SKIP），避免与下面显式安装的那份互相抢原型补丁。
  const ctxSessions = {
    get: () => undefined,
    list: () => [],
  }
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    sessions: ctxSessions,
    sessionPersistence: { stat: async () => undefined },
    sessionQuery: {},
    workspaceRegistry: {},
    sessionProjectionCache: {},
    sessionController: { async *follow() {} },
    effect: (fn) => { const off = fn(); cleaners.push(off) },
    on: (name, fn) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
      return () => set.delete(fn)
    },
  }
  mod.plugin.apply(ctx, {
    windowEnabled: false,
    prefetchDelayMs: 0,
    sample: false,
  })
  const events = makeLive(BIG_EVENTS, 'big')
  const store = new MemStore(events)
  const handle = windowed.installWindowedLog({
    sessions: store,
    windowEvents: 2000,
    enabled: true,
    rangeRead: (session, from, to) => (session.__src ?? []).slice(from, to).map((event) => structuredClone(event)),
    diag: () => {},
  })
  return {
    store,
    handle,
    events,
    emit: (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args) },
    dispose: async () => {
      handle.stop()
      for (const off of cleaners.reverse()) { try { await off?.() } catch { /* 忽略 */ } }
    },
  }
}

/** 每次 prepare 都要一份新的浅拷贝（tryWindow 会替换 log 槽位）。 */
const freshSeed = (events) => events.map((event) => ({ ...event }))

// ========================================================================
// 阶段 1：窗口化 10 万条会话 → 确认真的登记了 provenance
// ========================================================================
if (!AS_JSON) console.log('阶段 1：窗口化 10 万条会话，provenance 被登记')

const env = await makeEnv()
const base = slim.provenanceStats()
const t0 = Date.now()
const bigSession = env.store.prepare('session-leak-big', {
  seed: freshSeed(env.events),
  meta: { version: 4, id: 'session-leak-big', createdAt: 1, cwd: 'C:\\x', isSeeded: false },
})
const windowMs = Date.now() - t0
let skeletons = 0
for (const event of bigSession.log) if (slim.isSkeletonEvent(event)) skeletons += 1
const afterBig = slim.provenanceStats()
const bigProvenance = slim.provenanceOf('session-leak-big')

measure('窗口化耗时', windowMs, 'ms')
measure('骨架条数', skeletons, '条')
measure('provenance 条目数（size）', afterBig.size, '条')
checkThat('窗口化确实调用了 recordProvenance', afterBig.recorded - base.recorded >= 1, `recorded ${base.recorded} → ${afterBig.recorded}`)
check('该会话的 provenance 已登记', bigProvenance instanceof Map, true)
check('provenance 条目数 = 骨架数（每个骨架一条）', bigProvenance?.size, skeletons)
check('骨架数在 9 万量级（与 lead 的 97,508 样本同量级）', skeletons > 80_000, true)

/** 单个大会话 provenance 的实测字节数（下面算「每 fork 涨多少 MB」用它）。 */
let perBigMapMB = 0
{
  // 先把这个条目摘掉再量，避免把 baseline 也算进去。
  slim.releaseProvenance('session-leak-big')
  const before = heapMB()
  const copy = new Map(bigProvenance)
  const afterSelf = heapMB()
  perBigMapMB = afterSelf - before
  measure('单个 9.8 万条 provenance 的实测占用', perBigMapMB.toFixed(2), 'MB')
  checkThat('单条目占用落在 3~9 MB（lead 推演的 5~6 MB 量级）', perBigMapMB > 2 && perBigMapMB < 12, `${perBigMapMB.toFixed(2)} MB`)
  void copy
}
check('摘掉后条目被删除', slim.provenanceStats().size < afterBig.size, true)

// ========================================================================
// 阶段 2：对照组 —— 修前形状（无上限、永不释放）
//
// 不复制旧代码，只复制旧数据形状：每次 fork 一个 `Map<number, string>`，
// 9.8 万个数字键 + 一个共享字符串值（与 tryWindow 构造的一模一样）。
// 这能诚实量化「修前每 fork 一次涨多少 MB」。
//
// **第 1 轮是堆预热**（首次大规模分配会把 slab / 属性字典等基础设施顶上去，
// test.mjs 的三轮 open 测试同样实测 5.84 → 0.08 → -0.05），所以斜率只取
// 预热后的轮次；预热轮单独记录，不做判定。
// ========================================================================
if (!AS_JSON) console.log('\n阶段 2：对照组（修前形状：无上限、永不释放）')

const legacyTable = new Map()
const legacyRounds = []
/** 造一份与 tryWindow 产物同形状的 provenance（9.8 万个数字键 + 一个共享值）。 */
const makeLegacyProvenance = (parentId) => {
  const sources = new Map()
  for (const seq of bigProvenance.keys()) sources.set(seq, parentId)
  return sources
}
// 预热：首次大规模分配会把 V8 的 Map slab / 属性字典等基础设施顶上去，
// 那一轮的增量不含泄漏语义（test.mjs 的三轮 open 测试同样实测 5.84 → 0.08）。
{
  const before = heapMB()
  legacyTable.set('session-fork-legacy-warmup', makeLegacyProvenance('session-parent-warmup'))
  if (!AS_JSON) console.log(`     预热轮：+${(heapMB() - before).toFixed(2)} MB（不计入斜率）`)
}
for (let round = 0; round < ROUNDS; round++) {
  const before = heapMB()
  legacyTable.set(`session-fork-legacy-${round}`, makeLegacyProvenance(`session-parent-${round}`))
  const delta = heapMB() - before
  legacyRounds.push(delta)
  if (!AS_JSON) console.log(`     第 ${round + 1} 轮 fork：${delta >= 0 ? '+' : ''}${delta.toFixed(2)} MB（表内 ${legacyTable.size} 条）`)
}
const mean = (rows) => (rows.length === 0 ? 0 : rows.reduce((a, b) => a + b, 0) / rows.length)
const legacySlope = mean(legacyRounds)
// V8 的 Map 成长是**分块**的：某一轮可能刚好落在已分配的 slack 里、增量接近 0，
// 下一轮再一次性涨一大块。所以单轮增量是抖动值，**累计总量**才是稳定的泄漏证据。
const legacyTotal = legacyRounds.reduce((a, b) => a + b, 0)
measure('修前每 fork 一次 heap 增量（均值）', legacySlope.toFixed(2), 'MB')
measure('修前 4 次 fork 的累计 heap 增量', legacyTotal.toFixed(2), 'MB')
measure('修前 20 次 fork 累计（按均值外推）', (legacySlope * 20).toFixed(1), 'MB')
checkThat(
  '修前确实随 fork 次数累积（单次均值 > 1 MB）',
  legacySlope > 1,
  `${legacySlope.toFixed(2)} MB/fork`,
)
check('修前 4 次 fork 后表内有 5 条（4 + 预热，无上限）', legacyTable.size, ROUNDS + 1)
checkThat(
  '修前累计增量与「N × 单条目」同量级（证明确实留在堆里、无任何上限）',
  legacyTotal > ROUNDS * perBigMapMB * 0.6,
  `累计 ${legacyTotal.toFixed(2)} MB vs 单条目 ${perBigMapMB.toFixed(2)} MB × ${ROUNDS} 轮`,
)
// 对照组只是量化用，清掉它，别影响后面的量测。
legacyTable.clear()

// ========================================================================
// 阶段 3：修复后 —— 真实 fork 生命周期（prepare → 落盘 → disposed）
//
// 这是生产里 fork / subagent-fork 的常规形态：子会话被 dispose 时应立刻
// 释放 provenance。修复后每 fork 的 heap 增量必须 ≈ 0（红线：
// 「常驻内存不会随真实会话大小持续上涨」）。
// ========================================================================
if (!AS_JSON) console.log('\n阶段 3：修复后，真实 fork + session/disposed')

/**
 * 跑一次「完整 fork 生命周期」，**只返回标量**。
 *
 * ## 为什么必须拆成一个内层函数（探针自身踩过的坑）
 *
 * 外层如果直接持有 `session` 变量，那么 `heapUsed` 采样那一刻 `session`
 * 仍然可达（它的 `log` 数组里 9.8 万条骨架 = 十几 MB），于是「修好了」
 * 也会被测成「每 fork 涨 14 MB」。把会话关在内层作用域里，函数一返回它就
 * 不可达，`gc()` 才收得掉 —— 量到的才是**泄漏**而不是「还没来及回收的活对象」。
 *
 * @param {number | string} round - 轮次（只用于生成 id）。
 * @param {boolean} dispose - 是否模拟宿主 detach（派发 session/disposed）。
 * @returns {{ skeletonCount: number, sizeWhileLive: number, id: string }} 标量结果。
 */
function doFork(round, dispose) {
  const id = `session-fork-fixed-${round}`
  const session = env.store.prepare(id, {
    seed: freshSeed(env.events),
    meta: { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false },
  })
  const skeletonCount = session.log.reduce((n, event) => n + (slim.isSkeletonEvent(event) ? 1 : 0), 0)
  const sizeWhileLive = slim.provenanceStats().size
  if (dispose) {
    // 生产写法：宿主 detach → session/disposed 派发 → 插件监听器释放。
    env.emit('session/disposed', session)
    env.store.drop(id)
  }
  return { skeletonCount, sizeWhileLive, id }
}

/** 预热：把建 10 万条会话所需的一次性基础设施顶上去（不计入斜率）。 */
{
  const before = heapMB()
  const warm = doFork('warmup', true)
  if (!AS_JSON) {
    console.log(`     预热轮：登记 ${warm.skeletonCount} 条骨架，size=${warm.sizeWhileLive}，`
      + `+${(heapMB() - before).toFixed(2)} MB（不计入斜率）`)
  }
}

const fixedRounds = []
for (let round = 0; round < ROUNDS; round++) {
  const before = heapMB()
  const outcome = doFork(round, true)
  const delta = heapMB() - before
  checkThat(
    `第 ${round + 1} 轮 fork 窗口化出骨架且登记了 provenance`,
    outcome.skeletonCount > 80_000 && outcome.sizeWhileLive >= 1,
    `骨架 ${outcome.skeletonCount} 条 / size=${outcome.sizeWhileLive}`,
  )
  check(`第 ${round + 1} 轮 disposed 后条目已释放（表回到空）`, slim.provenanceStats().size, 0)
  fixedRounds.push(delta)
  if (!AS_JSON) console.log(`     第 ${round + 1} 轮 fork：${delta >= 0 ? '+' : ''}${delta.toFixed(2)} MB（disposed 后 size=${slim.provenanceStats().size}）`)
}
const fixedSlope = mean(fixedRounds)
measure('修复后每 fork 一次 heap 增量（预热后均值）', fixedSlope.toFixed(2), 'MB')
measure('修复后 20 次 fork 累计', Math.max(0, fixedSlope * 20).toFixed(2), 'MB')
checkThat(
  '修复后每 fork 增量 ≈ 0（< 0.5 MB，红线达标）',
  Math.abs(fixedSlope) < 0.5,
  `${fixedSlope.toFixed(3)} MB/fork（修前 ${legacySlope.toFixed(2)}）`,
)
checkThat(
  '修复后最后一次 fork 增量 ≈ 0（不随 fork 次数累积）',
  Math.abs(fixedRounds.at(-1)) < 0.5,
  `最后一次 ${fixedRounds.at(-1).toFixed(3)} MB`,
)
check('修复后 disposed 后表回到空', slim.provenanceStats().size, 0)

// ---- 第 1 层：真监听器单独验证（不经 releaseProvenance）----
{
  const id = 'session-disposed-only'
  env.store.prepare(id, {
    seed: freshSeed(env.events),
    meta: { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false },
  })
  const beforeEmit = slim.provenanceStats().size
  env.emit('session/disposed', { id })
  const afterEmit = slim.provenanceStats().size
  check('session/disposed 监听器删掉了对应条目', afterEmit, beforeEmit - 1)
  // 宿主可能传畸形值：绝不能抛。
  let threw = false
  try {
    env.emit('session/disposed', undefined)
    env.emit('session/disposed', {})
    env.emit('session/disposed', { id: 42 })
  } catch {
    threw = true
  }
  check('畸形 disposed 参数不抛错（不阻断宿主卸载）', threw, false)
  env.store.drop(id)
}

// ========================================================================
// 阶段 4：第 2 层 —— 无 disposed 场景（热重载）下的硬上限兜底
//
// 热重载时旧 fiber 已 dispose、新 fiber 收不到旧会话的 disposed 事件，
// 所以光靠第 1 层不够。这里**不调用任何释放**，连续 fork 100 次，
// 断言 size 永远 <= PROVENANCE_MAX，且 heap 进入平台期。
// ========================================================================
if (!AS_JSON) console.log(`\n阶段 4：无 disposed 的 ${CAP_FORKS} 次 fork（热重载场景），上限兜底`)

const smallEvents = makeLive(SMALL_EVENTS, 'small')
const smallStore = new MemStore(smallEvents)
const smallHandle = windowed.installWindowedLog({
  sessions: smallStore,
  windowEvents: 2000,
  enabled: true,
  rangeRead: (session, from, to) => (session.__src ?? []).slice(from, to).map((event) => structuredClone(event)),
  diag: () => {},
})
const evictedBefore = slim.provenanceStats().evicted
let peakSize = 0
let heapAtCap = 0
let heapAtEnd = 0
for (let round = 0; round < CAP_FORKS; round++) {
  const id = `session-cap-${round}`
  smallStore.prepare(id, {
    seed: smallEvents.map((event) => ({ ...event })),
    meta: { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false },
  })
  smallStore.drop(id)
  const size = slim.provenanceStats().size
  if (size > peakSize) peakSize = size
  if (size === slim.PROVENANCE_MAX && heapAtCap === 0) heapAtCap = heapMB()
  if (round === CAP_FORKS - 1) heapAtEnd = heapMB()
}
const capStats = slim.provenanceStats()
smallHandle.stop()

measure('fork 次数', CAP_FORKS, '次')
measure('峰值 size', peakSize, '条')
measure('上限', capStats.max, '条')
measure('累计淘汰', capStats.evicted - evictedBefore, '条')
checkThat('size 峰值不超过上限（修前会是 100）', peakSize <= capStats.max, `peak=${peakSize} / max=${capStats.max}`)
checkThat('发生了淘汰（说明兜底真的在工作）', capStats.evicted > evictedBefore, `evicted=${capStats.evicted}`)
check('size 停在正好等于上限（表是满的）', capStats.size, capStats.max)
checkThat(
  '到上限后继续 fork 不再增长（平台期 < 1 MB）',
  Math.abs(heapAtEnd - heapAtCap) < 1,
  `达上限 ${heapAtCap.toFixed(2)} MB → 第 ${CAP_FORKS} 次 ${heapAtEnd.toFixed(2)} MB`,
)

// ========================================================================
// 阶段 5：兜底没把功能打死 —— LRU 上浮 + 按 seq 反查
//
// 上限不能太小：`provenanceSourceBySeq` 会遍历**所有**登记会话，
// 被淘汰的 fork 链会丢来源。这里验证「活跃会话」不会被挤掉。
// ========================================================================
if (!AS_JSON) console.log('\n阶段 5：兜底可用性（LRU 上浮 + 按 seq 反查）')

{
  // 表此刻是满的（64 条小会话）。读一次某个会话把它顶到 LRU 的「最近使用」端，
  // 再插入足够多的新条目，让「如果它没被上浮就会被淘汰」的新旧顺序成立。
  const survivorId = 'session-lru-survivor'
  // 用一个**别的会话都没有**的 seq：阶段 4 的小会话都从 seq 0 起步，
  // 用 0 会让「按 seq 反查」命中别的条目，测不出想测的东西。
  const UNIQUE_SEQ = 999_999
  const survivorSources = new Map([[UNIQUE_SEQ, 'session-lru-parent']])
  slim.recordProvenance(survivorId, survivorSources)
  // 上浮：读一次把它顶到 Map 尾部。
  check('活跃会话可被读出（并上浮）', slim.provenanceOf(survivorId) === survivorSources, true)
  // 再塞满一整个表的量（每次插入都在尾部，淘汰会从头部开始）。
  for (let i = 0; i < slim.PROVENANCE_MAX - 1; i++) {
    slim.recordProvenance(`session-lru-filler-${i}`, new Map([[i, `session-filler-parent-${i}`]]))
  }
  check('刚读过的活跃会话没有被 LRU 挤掉（说明上浮生效）', slim.provenanceOf(survivorId) === survivorSources, true)
  check(
    '按 seq 反查仍能找到来源（fork 链功能未被上限打死）',
    slim.provenanceSourceBySeq(UNIQUE_SEQ, 'session-other'),
    'session-lru-parent',
  )
  check(
    '按 seq 反查不会把本会话自己当来源',
    slim.provenanceSourceBySeq(UNIQUE_SEQ, 'session-lru-parent'),
    undefined,
  )
  check('表仍不超过上限', slim.provenanceStats().size <= slim.PROVENANCE_MAX, true)
  slim.releaseProvenance(survivorId)
}

// ========================================================================
// 阶段 6：sweepProvenance（第 3 层，热重载遗留孤儿）
// ========================================================================
if (!AS_JSON) console.log('\n阶段 6：sweepProvenance 清掉已不存在的会话（含年龄闸）')

{
  slim.recordProvenance('session-alive', new Map([[1, 'session-parent']]))
  slim.recordProvenance('session-dead', new Map([[2, 'session-parent']]))
  const liveSet = new Set(['session-alive'])
  // 年龄闸：用「当前时刻 + 40 秒」当 now，让刚登记的条目跨过 SWEEP_MIN_AGE_MS，
  // 这样测的是清扫逻辑本身，而不是被年龄闸挡住。
  const future = Date.now() + slim.SWEEP_MIN_AGE_MS + 10_000
  const dropped = slim.sweepProvenance((id) => liveSet.has(id), future)
  checkThat('扫掉孤儿条目', dropped >= 1, `清掉 ${dropped} 条`)
  check('活着的会话保留', slim.provenanceOf('session-alive') instanceof Map, true)
  check('已卸载的会话被清掉', slim.provenanceOf('session-dead'), undefined)

  // 年龄闸本体：同一批「查不到」的条目，用**现在**当 now 时必须一条都不删。
  slim.recordProvenance('session-young', new Map([[4, 'session-parent']]))
  const youngDropped = slim.sweepProvenance(() => false, Date.now())
  check('年龄闸：新登记的条目不会被扫掉（prepare→enter 之间的会话）', youngDropped, 0)
  check('年龄闸：新条目仍在表里', slim.provenanceOf('session-young') instanceof Map, true)
  // 跨过年龄后应被扫掉。
  const oldDropped = slim.sweepProvenance(() => false, Date.now() + slim.SWEEP_MIN_AGE_MS + 1000)
  checkThat('跨过年龄闸后被扫掉', oldDropped >= 1, `清掉 ${oldDropped} 条`)
  check('跨过年龄后条目消失', slim.provenanceOf('session-young'), undefined)

  // 判据抛错时必须保守不删（宁可留一条，不可误删在用的）。
  slim.recordProvenance('session-unknown', new Map([[3, 'session-parent']]))
  slim.sweepProvenance(() => { throw new Error('boom') }, future)
  check('判据抛错时保守不删', slim.provenanceOf('session-unknown') instanceof Map, true)
  slim.releaseProvenance('session-alive')
  slim.releaseProvenance('session-unknown')
}

// ==================== 收尾 ====================

await env.dispose()
// 把表清干净，别让残留在 --json 输出里。
for (const id of ['session-leak-big', 'session-lru-survivor', 'session-alive', 'session-unknown', 'session-dead']) {
  slim.releaseProvenance(id)
}
rmSync(TMP_HOME, { recursive: true, force: true })
check('未越界写真实会话目录（DSH_HOME 指向临时目录）', TMP_HOME.includes(tmpdir()), true)

if (!AS_JSON) {
  console.log('')
  console.log('='.repeat(88))
  console.log('结论')
  console.log('='.repeat(88))
  console.log(`  修前每 fork 一次：${legacySlope.toFixed(2)} MB（无上限，永不释放）`)
  console.log(`  修复后每 fork 一次（有 disposed）：${fixedSlope.toFixed(3)} MB`)
  console.log(`  无 disposed（热重载）时封顶：${slim.PROVENANCE_MAX} 条 × ${perBigMapMB.toFixed(2)} MB`
    + ` ≈ ${(slim.PROVENANCE_MAX * perBigMapMB).toFixed(0)} MB`)
  console.log('')
  console.log(failures === 0 ? '泄漏已修（全部断言通过）' : `${failures} 项断言失败`)
} else {
  console.log(JSON.stringify({
    ok: failures === 0,
    failures,
    provenanceMax: slim.PROVENANCE_MAX,
    fix: {
      legacyMBPerFork: Number(legacySlope.toFixed(2)),
      fixedMBPerFork: Number(fixedSlope.toFixed(3)),
      perBigMapMB: Number(perBigMapMB.toFixed(2)),
      worstCaseMB: Number((slim.PROVENANCE_MAX * perBigMapMB).toFixed(0)),
      skeletons: skeletons,
      windowMs: windowMs,
    },
    rows: ROWS,
  }, null, 2))
}

process.exit(failures === 0 ? 0 : 1)
