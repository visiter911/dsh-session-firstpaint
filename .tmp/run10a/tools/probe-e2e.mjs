/**
 * 端到端回归：4 个真实会话 × 5 项验证。
 *
 * 运行：`node --expose-gc tools/probe-e2e.mjs`
 * 单会话：`node --expose-gc tools/probe-e2e.mjs a84d0598`
 *
 * ## 为什么要有这个脚本
 *
 * `test.mjs` 用合成事件，`tools/host-contract.mjs` 用小样本。真实会话文件
 * 才是唯一能证明「窗口化不会把宿主搞崩」的东西——真实事件的类型分布、
 * surface 节点位置、正文形状都和合成数据不同（实测 a84d0598 有三十余种事件类型）。
 *
 * ## 五项验证（全部实测，不用间接指标）
 *
 * | # | 验证 | 判据 |
 * |---|---|---|
 * | 1 | 宿主校验全过 | 逐条 `snapshotSessionEvent`；`foldSurface` / `foldSessionTitle` / `foldRequestHeader` / `Session.create(snapshotEvents())` / `buildSessionEventRecords` / `deriveMessages` 都不 THROW，且结果与基线数量一致 |
 * | 2 | 正文逐字节完整 | **强制重算** derived 之后 `deriveMessages()` 的 JSON 与「未窗口化全量载入」**逐字节相同**，且正文字符数相同、空块为 0 |
 * | 3 | 常驻不再上涨 | 同一会话反复 open 3 轮（detach + prepare + enter），每轮 gc 后 `heapUsed` 增量收敛，第 3 轮 ≈ 0 |
 * | 4 | fork 不写坏 | fork 窗口化会话 → 落盘到 %TEMP% → 重新载入 → 正文块非空且前缀与基线逐字节相同 |
 * | 5 | 导出不丢正文 | 导出到 %TEMP%（live 窗口化序列化 + 落盘读回 + Markdown 三种），正文块非空 |
 *
 * ## 只读保证
 *
 * `~/.dsh/sessions` **只读**：源会话只经 `persistence.open(id,'read')` 读入内存，
 * 然后在进程内 `Session.create` / `store.prepare` 构造。所有写盘都发生在
 * `%TEMP%/firstpaint-e2e-*` 下：fork 落盘用独立 jsonl persistence 指向临时根，
 * 导出写临时文件。脚本结束删除临时根。
 *
 * ## 条数判据：**下界**，不是快照
 *
 * 被测会话是**活的**（本机 DSH 进程在回归期间一直在往同一个文件追加），所以
 * 「条数 == 某个数字」必然漂移。曾经写死的期望值从 47,936 一路涨到 51,028
 * （+6.0%），守卫每跑必失败，而产品代码一个字没变——那是判据类型错了。
 *
 * 现在的判据只用**不随追加漂移**的性质（详见 `TARGETS` 注释与
 * `事件条数（下界+seq连续+冷读只在尾部追加）` 那条守卫）：
 *
 * - 原始存储条数 **≥** 下界（日志只追加，变短 = 截断/读丢事件）；
 * - `seq` 必须从 0 起密集无空洞（丢中间段立刻暴露）；
 * - `readColdSessionLog()` 只能在存储事件**之后**追加合成收尾事件，不能改动原文；
 * - 全量日志基线 = 原始存储事件序列化后**逐条**一行（round-trip 条数一致）。
 *
 * 条数上界故意不设：活会话没有有意义的条数上界，任何上界过一段时间都会再次漂移。
 *
 * ## 堆
 *
 * 默认堆上限 4,192 MB。最大会话（`c6fe563f`，量级 10 万条 / 70 MB+ zstd）
 * 窗口化后单会话常驻实测约 1.0~1.1 GB，不需要放大上限。会话之间主动释放并
 * 三轮 gc，避免四个会话累积。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// ==================== 模块解析 ====================

/** 本插件仓库根。 */
const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '')

/**
 * 宿主 `@deepseek-ai` 目录。
 *
 * 本机 DSH 装在 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app\dsh`。
 * 用 `DSH_NODE_MODULES` 覆盖可直接指定 `@deepseek-ai` 目录，便于换机器复跑。
 *
 * @returns {string} 目录路径。
 */
function locateHostModules() {
  const explicit = process.env.DSH_NODE_MODULES
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
  if (resources !== undefined) return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
  return join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
}

const HOST = locateHostModules()
const hostImport = (rel) => import(pathToFileURL(join(HOST, rel)).href)
const pluginImport = (rel) => import(pathToFileURL(join(PLUGIN_ROOT, rel)).href)

const cordis = await hostImport('cordis/lib/index.js')
const sessionMod = await hostImport('dsh-session/lib/index.js')
const queryMod = await hostImport('dsh-session-query/lib/index.js')
const titleMod = await hostImport('dsh-session-title/lib/index.js')
const persistMod = await hostImport('dsh-session-persistence-jsonl/lib/index.js')
const exportMod = await hostImport('dsh-session-log-export/lib/index.js')
const projectionsMod = await hostImport('dsh-session-format-catalog/lib/types/message-projections.js')
const windowedLogMod = await pluginImport('lib/windowed-log.js')
const rangeReaderMod = await pluginImport('lib/range-reader.js')
const imageOffloadMod = await hostImport('dsh-compaction-image-offload/lib/types/projection.js')
const utilValuesMod = await hostImport('dsh-util-values/lib/index.js')
const slimEventsMod = await pluginImport('lib/slim-events.js')

const { Session, SessionStore, SessionLogOffset, foldSurface, foldRequestHeader, snapshotSessionEvent } = sessionMod
const { currentSessionMessageProjections } = projectionsMod

/**
 * 本进程实际使用的 message projection 集合。
 *
 * `image/offload` 是宿主 `MESSAGE_PROJECTION_EVENT_TYPES` 里唯一的类型，
 * 它的解释器由 `dsh-compaction-image-offload` 提供。真实会话 2f6ffdc8 和
 * 6e78a916 里带 `image/offload` 事件，少了这条 projection，`Session`
 * 构造会抛 `session event "image/offload" requires a message projection`。
 *
 * 在真宿主里这条由插件的 `apply()` 通过 `sessions.registerMessageProjection`
 * 注册；这里是独立进程，直接把它们交给构造函数（与 sessionQuery 的做法一致）。
 */
const MESSAGE_PROJECTIONS = [
  ...currentSessionMessageProjections,
  ...(imageOffloadMod.imageOffloadProjection === undefined ? [] : [imageOffloadMod.imageOffloadProjection]),
]

// ==================== 测试数据 ====================

/**
 * 被测会话（id 前缀匹配）。
 *
 * ## `floor` 是**下界**，不是期望值（2026-12-08 起）
 *
 * 这里原来叫 `expect`，写的是「任务说明给的期望条数」，按 **±5% 偏差**判定。
 * 那是**错误的判据类型**：这些会话是活的，本机 DSH 进程在回归期间持续追加，
 * 同一天里 `a84d0598` 从 47,936 涨到 50,830（+6.0%），守卫必然失败——但产品
 * 代码一个字都没改。把条数钉死等于把回归写成快照比对，每次都要人工重校。
 *
 * `floor` 的含义：**某次实测的原始存储条数**（测量日期记在 `floorAt`）。会话
 * 日志只追加、不会变短，所以任何时候「实测 ≥ floor」都必须成立。它仍然能抓到
 * 真正要抓的两类回归：
 *
 * - 文件被截断 / 读路径丢事件 → 实测 < floor；
 * - 中间段丢失或 seq 被重编号 → 同一条守卫里的 `seq` 连续性断言失败。
 *
 * **故意不设上界**：活会话的条数上界没有意义，任何上界过一段时间都会再次漂移。
 * 复跑发现条数变大了**不用改这个文件**——那是会话在追加，判据本来就允许。
 * 只有真的变小才需要处理，守卫会打印新实测值，照着改 floor + floorAt 即可。
 *
 * `2f6ffdc8` 的 header 是 `isSeeded: true`（fork 出来的会话），必须测——
 * seeded 路径在 `Session.create` 里有额外的 inheritedEventCount 校验。
 */
const TARGETS = [
  { prefix: 'a84d0598', floor: 50830, floorAt: '2026-12-08 01:47', note: '普通会话 ptc' },
  { prefix: 'c6fe563f', floor: 100975, floorAt: '2026-12-07 22:16', note: '最大会话 standard' },
  { prefix: '6e78a916', floor: 106736, floorAt: '2026-12-07 22:16', note: '约 10 万条 ptc' },
  { prefix: '2f6ffdc8', floor: 56995, floorAt: '2026-12-07 22:16', note: '较小 isSeeded fork' },
]

/** 会话根目录；`DSH_SESSIONS_ROOT` 可覆盖。 */
const SESSIONS_ROOT = typeof process.env.DSH_SESSIONS_ROOT === 'string' && process.env.DSH_SESSIONS_ROOT !== ''
  ? process.env.DSH_SESSIONS_ROOT
  : join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'sessions')

const LOG_FILENAME = 'session.v4.jsonl.zstd'

/**
 * 会话目录名的存储层前缀（不是 id 的一部分）。
 *
 * 本机磁盘上是 `session-<uuid>`（实测 `~/.dsh/sessions/<cwd 编码>/session-…`），
 * 但 id 本身是 `a84d0598-619d-…`。匹配前先剥掉它。
 */
const SESSION_DIR_PREFIX = 'session-'

/**
 * 由目录名求会话 id（剥掉存储层的 `session-` 前缀）。
 * @param {string} dirName - 会话目录名。
 * @returns {string} 会话 id。
 */
function sessionIdOfDir(dirName) {
  return dirName.startsWith(SESSION_DIR_PREFIX) ? dirName.slice(SESSION_DIR_PREFIX.length) : dirName
}

/**
 * 按 id 前缀定位会话日志。
 *
 * 布局 `<root>/<cwd 编码>/<sessionId>/session.v4.jsonl.zstd`，前缀可能跨多个
 * workspace 目录，所以两层都要扫。
 *
 * **前缀匹配的是剥掉 `session-` 之后的目录名**：磁盘目录名是 `session-<uuid>`，
 * 而 `TARGETS` 里的 `prefix` 是 uuid 的前 8 位。`startsWith(prefix)` 直接拿目录
 * 名比会失配（目录名以 `session-` 开头、uuid 不以）；反过来把 `session-` 写死进
 * 比对式（`startsWith('session-' + prefix)`）虽然在本机布局下也能用，却把「目录名
 * 一定带这层前缀」当成了判据的一部分——一旦存储层换前缀/去掉前缀就静默失配。
 * 剥掉之后再比，两种布局都能命中。
 *
 * 返回的 `id` 仍然是**目录名原文**（持久化后端按 `encodeSegment(id)` 拼路径，
 * 传入的东西必须和磁盘目录同名），`bareId` 才是去掉存储前缀的 id。
 *
 * @param {string} root - 会话根目录。
 * @param {string} prefix - id 前缀（不含 `session-`）。
 * @returns {{ id: string, bareId: string, path: string, bytes: number } | undefined} 定位结果。
 */
function locateSession(root, prefix) {
  let projects
  try {
    projects = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    throw new Error(`无法读会话根目录 "${root}": ${String(error)}`)
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions
    try {
      sessions = readdirSync(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessions) {
      if (!entry.isDirectory()) continue
      const bareId = sessionIdOfDir(entry.name)
      if (!bareId.startsWith(prefix)) continue
      const path = join(root, project.name, entry.name, LOG_FILENAME)
      try {
        const st = statSync(path)
        if (st.isFile() && st.size > 0) return { id: entry.name, bareId, path, bytes: st.size }
      } catch {
        // 这个 workspace 下没有，继续
      }
    }
  }
  return undefined
}

// ==================== 小工具 ====================

const failures = []
const rows = []

/**
 * 骨架标记。
 *
 * 0.5.7 最终实现**不再把标记挂在事件对象上**（挂在对象上会给事件加一个自有
 * Symbol 键，宿主 `snapshotJsonValue` 直接判成非 JSON 无损 → `Session.create(seed)`
 * 与 fork 全部拒绝）。标记现在由 `lib/slim-events.js` 的模块级 `WeakSet` 持有，
 * 通过 `isSkeletonEvent(event)` 查询。
 *
 * 这里只用导出的判定函数，不再碰 Symbol——否则测试会和实现耦死，
 * 而且拿不到 WeakSet 里的对象就说明它本来就不是骨架。
 */
const isSkeletonEvent = slimEventsMod.isSkeletonEvent

/**
 * 记录一项检查。
 * @param {string} shortId - 会话短 id。
 * @param {string} label - 检查名。
 * @param {boolean} ok - 是否通过。
 * @param {string} detail - 实测细节。
 * @returns {boolean} 是否通过。
 */
function record(shortId, label, ok, detail) {
  if (!ok) failures.push({ session: shortId, label, detail })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${detail === '' ? '' : `  ${detail}`}`)
  return ok
}

/**
 * 把同步检查包成「THROW 也算 FAIL 并记原文」。
 * @param {string} shortId - 会话短 id。
 * @param {string} label - 检查名。
 * @param {() => string} fn - 检查体，返回值是人类可读的实测细节。
 * @returns {{ ok: boolean, value?: string, error?: string }} 结果。
 */
function guarded(shortId, label, fn) {
  try {
    const value = fn()
    record(shortId, label, true, value)
    return { ok: true, value }
  } catch (error) {
    const text = `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
    record(shortId, label, false, `THROW ${text}`)
    return { ok: false, error: text }
  }
}

/**
 * 三轮 gc + 让出事件循环，然后取 heapUsed。
 * @returns {Promise<number>} heapUsed 字节。
 */
async function settledHeap() {
  for (let index = 0; index < 3; index += 1) {
    global.gc()
    await new Promise((resolve) => setImmediate(resolve))
  }
  return process.memoryUsage().heapUsed
}

/**
 * 数骨架条数。
 * @param {readonly object[]} events - 事件数组。
 * @returns {number} 骨架条数。
 */
function countSkeletons(events) {
  let count = 0
  for (const event of events) {
    if (isSkeletonEvent(event)) count += 1
  }
  return count
}

/**
 * 在临时根下找 backend 实际写出的会话日志。
 *
 * 落盘路径由 `logPath(root, header.cwd, id, compression)` 决定，而 `cwd` 会被
 * 编码成一个裸目录名（例如 `--G-deepseek~0020harness--`）。与其在测试里复刻这套
 * 编码（复刻错了就是测试自己的 bug，不是产品 bug），不如直接扫出来。
 *
 * @param {string} root - 临时会话根。
 * @returns {{ path: string, size: number } | undefined} 找到的日志。
 */
function findWrittenLog(root) {
  const pending = [root]
  while (pending.length > 0) {
    const dir = pending.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { pending.push(full); continue }
      if (entry.name !== LOG_FILENAME) continue
      try {
        const st = statSync(full)
        if (st.isFile() && st.size > 0) return { path: full, size: st.size }
      } catch {
        // 跳过
      }
    }
  }
  return undefined
}

/**
 * 统计 `deriveMessages()` 输出的正文块。
 * @param {readonly object[]} messages - 消息数组。
 * @returns {{ blocks: number, empty: number, chars: number }} 统计。
 */
function textStats(messages) {
  let blocks = 0
  let empty = 0
  let chars = 0
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'text') continue
      blocks += 1
      if (typeof block.text !== 'string' || block.text === '') empty += 1
      else chars += block.text.length
    }
  }
  return { blocks, empty, chars }
}

/**
 * 统计一条 JSONL 文本里的正文块（导出检查用）。
 * @param {string} text - JSONL 文本，首行是 header。
 * @returns {{ events: number, header: object | undefined, blocks: number, empty: number, chars: number }} 统计。
 */
function jsonlStats(text) {
  let events = 0
  let header
  let blocks = 0
  let empty = 0
  let chars = 0
  for (const line of text.split('\n')) {
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    if (event.seq === undefined) { header = event; continue }
    events += 1
    const message = event.type === 'user/message' ? event.data : event.data?.message
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'text') continue
      blocks += 1
      if (typeof block.text !== 'string' || block.text === '') empty += 1
      else chars += block.text.length
    }
  }
  return { events, header, blocks, empty, chars }
}

// ==================== 单个会话 ====================

/**
 * 对一个真实会话跑完 5 项验证。
 *
 * @param {object} target - `TARGETS` 里的一项。
 * @param {object} ctx - 指向真实会话根的 cordis 上下文（只读）。
 * @param {string} tempRoot - 本次运行的临时根。
 * @returns {Promise<object>} 结果行。
 */
async function runSession(target, ctx, tempRoot) {
  const shortId = target.prefix
  const located = locateSession(SESSIONS_ROOT, shortId)
  if (located === undefined) {
    record(shortId, '定位会话文件', false,
      `未在 "${SESSIONS_ROOT}" 找到目录名剥掉 ${SESSION_DIR_PREFIX} 后以 "${shortId}" 开头的会话（两种布局都试过）`)
    return { shortId, missing: true }
  }
  const { id, path, bytes } = located
  console.log(`\n== ${shortId}  ${id}`)
  console.log(`   文件 ${(bytes / 1048576).toFixed(2)} MB（${target.note}）`)

  const row = {
    shortId,
    fileMB: +(bytes / 1048576).toFixed(2),
    events: 0,
    stored: 0,
    skeletons: 0,
    isSeeded: false,
    checks: {},
    heapMB: [],
    heapDeltaMB: [],
    heapSkeletons: [],
    windowed: false,
  }

  // ---------- 未窗口化基线 ----------
  const cold = await queryMod.readColdSessionLog(ctx.sessionPersistence, id)
  row.isSeeded = header_isSeeded(cold.header)

  // ## 原始存储事件（磁盘真身）：条数判据一律落在它上面
  //
  // `readColdSessionLog()` 返回的是 `[...storedEvents, ...interruptedTurnClosers(storedEvents)]`
  // ——它**追加了合成的收尾事件**（未完成的工具调用 / turn 闭合），条数因此取决于
  // 「读到的那一瞬最后一步是否还开着」，本身不是稳定量。所以「条数」只能数
  // **原始存储事件**，不能数 `cold.events.length`。
  //
  // 这段读取代价本来就要付（检查 5 的「全量日志」基线必须用它，见下面注释），
  // 现在提前到这里同时供条数守卫使用，不重复读。
  const rawRead = await (async () => {
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      const read = await handle.read(0, undefined)
      return read.events
    } finally {
      await handle.close()
    }
  })()
  row.stored = rawRead.length
  row.events = rawRead.length

  // ## 守卫：条数只能用「下界 + 结构不变式」判，不能用快照
  //
  // 原判据是「实测 ≈ 任务说明给的期望条数（±5%）」。**判据类型错了**：这些
  // 会话是活的，本机 DSH 进程在回归期间持续追加，同一天里 a84d0598 从 47,936
  // 涨到 50,830（+6.0%），守卫必然失败，而产品代码一个字没改。把条数钉死等于
  // 把回归写成快照比对：每次都要人工重校，而且「通过」只说明「和上次一样大」，
  // 说明不了任何产品性质。
  //
  // 现在只用**不随追加漂移**的性质：
  //   1. 单调下界：stored ≥ target.floor。日志只追加、不会变短，变小只能是文件
  //      被截断或读路径丢事件——那才是要抓的回归。
  //   2. seq 连续：第 i 条事件的 seq 必须恰好是 i（0 起、密集、无空洞、无重复）。
  //      丢中间段 / 丢尾部 / 重编号都会立刻打破它；这条**不依赖任何期望值**，
  //      比条数本身更硬。
  //   3. 冷读只在尾部追加：`cold.events` 必须以整份存储事件为前缀（抽头尾逐条
  //      比对），且合成收尾事件的首条 seq 必须紧接着 stored 继续（seq 仍密集）。
  //
  // 条数**上界故意不设**：活会话没有有意义的条数上界，设了又会变成下一个会漂移
  // 的硬编码；用上界兜「读错了会话」也不成立——定位靠目录名前缀 + header，
  // 下面 1a~1g 的逐条校验早就覆盖了。
  guarded(shortId, '事件条数（下界+seq连续+冷读只在尾部追加）', () => {
    const stored = rawRead.length
    if (stored === 0) throw new Error(`原始存储 0 条（${path} 读空了）`)
    // 1. 单调下界
    if (typeof target.floor === 'number' && stored < target.floor) {
      throw new Error(`原始存储 ${stored} 条 < 下界 ${target.floor} 条（${target.floorAt} 实测）。`
        + '会话日志只追加，变小只能是文件被截断或读路径丢事件；'
        + `若确认是会话被有意重写(/compact 落盘新日志)，把 TARGETS 里 ${shortId} 的 floor 改成 ${stored}`
        + `、floorAt 改成测到它的日期——这是复跑唯一可能需要改的数，且只需改这一处`)
    }
    // 2. seq 连续（0 起、密集、无重复）
    let firstBad = -1
    for (let index = 0; index < stored; index += 1) {
      if (rawRead[index]?.seq !== index) { firstBad = index; break }
    }
    if (firstBad >= 0) {
      const event = rawRead[firstBad]
      throw new Error(`seq 不连续：第 ${firstBad} 条 seq=${String(event?.seq)} type=${String(event?.type)}`
        + `（应为 ${firstBad}；空洞 / 重复 / 起点不为 0 都算损坏）`)
    }
    // 3. 冷读 = 原始存储 + 尾部合成收尾
    if (cold.events.length < stored) {
      throw new Error(`readColdSessionLog 返回 ${cold.events.length} 条 < 原始存储 ${stored} 条（丢事件）`)
    }
    const sampleIndexes = []
    for (let index = 0; index < Math.min(8, stored); index += 1) sampleIndexes.push(index)
    for (let index = Math.max(0, stored - 8); index < stored; index += 1) sampleIndexes.push(index)
    for (const index of new Set(sampleIndexes)) {
      if (!isDeepStrictEqual(cold.events[index], rawRead[index])) {
        throw new Error(`readColdSessionLog 改写了第 ${index} 条存储事件（冷读只能在尾部追加，不能改原文）`)
      }
    }
    const closers = cold.events.length - stored
    if (closers > 0 && cold.events[stored]?.seq !== stored) {
      throw new Error(`合成收尾事件首条 seq=${String(cold.events[stored]?.seq)}，应接在 ${stored}（seq 必须密集）`)
    }
    const floorGiven = typeof target.floor === 'number'
    const grew = stored - (floorGiven ? target.floor : stored)
    const grewText = floorGiven
      ? `追加 ${grew >= 0 ? '+' : ''}${grew} 条 / ${grew >= 0 ? '+' : ''}${(grew / target.floor * 100).toFixed(1)}%`
      : '未设下界'
    return `原始存储 ${stored} 条 ≥ 下界 ${String(target.floor)}（${String(target.floorAt)} 实测，${grewText}）`
      + `；seq 密集 0..${stored - 1} 无空洞；冷读 ${cold.events.length} 条 = 存储 ${stored} + 合成收尾 ${closers}`
  })

  const header = cold.header
  const meta = {
    createdAt: header.createdAt,
    cwd: header.cwd,
    isSeeded: header.isSeeded,
    delegationDepth: header.delegationDepth ?? 0,
    ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
    ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
  }

  const baseline = Session.create(id, cold.events, header, cold.inheritedEventCount, MESSAGE_PROJECTIONS)
  const baselineNodes = [...baseline.surface.nodes]
  const baselineMessages = baseline.deriveMessages()
  const baselineJson = JSON.stringify(baselineMessages)
  const baselineText = textStats(baselineMessages)
  // 「全量日志」基准：整份事件的序列化统计。用于校验「落盘导出」——
  // 那条路径读的是磁盘真身，覆盖全部事件；而 deriveMessages 只覆盖 surface
  // 节点（a84d0598 实测约 170 块 vs 全量一万一千多块），两者不能混为同一个期望值。
  //
  // ## 必须用**原始存储事件** `rawRead`，不能用 `cold.events`
  //
  // `readColdSessionLog()` 返回的是 `[...storedEvents, ...interruptedTurnClosers(storedEvents)]`
  // ——它**追加了合成的收尾事件**（未完成的工具调用 / turn 闭合）。
  // 而落盘导出 `readSessionLogText()` 读的是磁盘原文，**不含**这些合成事件。
  // 用 `cold.events` 当基准会凭空多出 1 条（实测差 1 个正文块，
  // 表现为「导出 10900 < 基线 10901」的假失败）。
  //
  // `rawRead` 已经在上面为条数守卫读过一次，这里直接复用（不再重复读盘）。
  //
  // ## 顺带这条 `events` 计数也是 round-trip 不变式
  //
  // `serializeSessionLog()` 必须**每条事件恰好一行**（首行是 header、无 seq），
  // 所以 `jsonlStats().events` 必须等于 `rawRead.length`。序列化丢事件、把 header
  // 写进中间、或某条事件序列化失败被跳过，都会在这里暴露——它不随会话增长漂移。
  const baselineLogStats = jsonlStats(exportMod.serializeSessionLog(header, rawRead))
  guarded(shortId, '全量日志序列化 round-trip', () => {
    if (baselineLogStats.events !== rawRead.length) {
      throw new Error(`serializeSessionLog 解析回 ${baselineLogStats.events} 条 ≠ 原始存储 ${rawRead.length} 条`)
    }
    if (baselineLogStats.header === undefined) throw new Error('序列化结果里没有 header 行（首行应在、且无 seq）')
    return `${rawRead.length} 条 → ${baselineLogStats.events} 行，header 一行`
  })
  console.log(`   基线 seq=${baseline.seq} nodes=${baselineNodes.length} msgs=${baselineMessages.length}`
    + ` deriveMessages 正文块=${baselineText.blocks} 空块=${baselineText.empty} 字符=${baselineText.chars}`)
  console.log(`   全量日志（原始存储 ${rawRead.length} 条，序列化回 ${baselineLogStats.events} 条）`
    + ` 正文块=${baselineLogStats.blocks} 空块=${baselineLogStats.empty} 字符=${baselineLogStats.chars}`)

  // ---------- 窗口化 ----------
  const diagLines = []
  const diag = (line) => { diagLines.push(line) }
  // 每个会话必须有自己的 cordis Context。
  //
  // `SessionStore` 是 cordis `Service`，构造时向所属 Context **注册** `sessions`
  // 这个服务名。同一个 Context 上建第二个 Store 会抛
  // `service "sessions" has been registered at <root>`（实测：跑完第一个会话后崩）。
  // 而不同会话的 `Session` / `SurfaceManager` / 原型补丁本来也应该互相隔离，
  // 所以一个会话一个 Context 是正确做法，不是绕路。
  const sessionCtx = new cordis.Context()
  const store = new SessionStore(sessionCtx)
  // 注册 `image/offload` 的解释器。真宿主里由 dsh-compaction-image-offload 的
  // apply() 调 `sessions.registerMessageProjection` 完成；独立进程里必须自己做，
  // 否则构造 2f6ffdc8 / 6e78a916 这种含 image/offload 的会话会抛
  // 「requires a message projection」。
  //
  // 注意：projection 列表是**每个 SessionStore 各自一份**（新 Context 新 Store），
  // 所以这里不能去重——去重会让第二个会话的 Store 上没有 projection 而直接 THROW。
  for (const projection of MESSAGE_PROJECTIONS) store.projections.push(projection)
  const windowedLog = windowedLogMod.installWindowedLog({
    sessions: store,
    enabled: true,
    rangeRead: rangeReaderMod.createRangeReader({ diag }),
    diag,
  })

  let live
  let detach
  try {
    live = store.prepare(id, { seed: cold.events, meta, inheritedEventCount: cold.inheritedEventCount })
    detach = store.enter(live)
    store.announce(live)
  } catch (error) {
    record(shortId, '窗口化 prepare/enter', false, `THROW ${error?.message ?? error}`)
    windowedLog.stop()
    return row
  }

  const applied = diagLines.filter((line) => line.startsWith('WINDOW apply')).at(-1)
  const snapshot = live.snapshotEvents()
  row.skeletons = countSkeletons(snapshot)
  row.windowed = applied !== undefined && row.skeletons > 0
  console.log(`   窗口化 ${applied ?? '（无 WINDOW apply，该会话未窗口化）'}`)
  console.log(`   snapshotEvents=${snapshot.length} 骨架=${row.skeletons}`)
  record(shortId, '窗口化实际生效', row.windowed, `骨架 ${row.skeletons}/${snapshot.length} 条`)

  // ## 每一项检查都必须在**窗口化状态**下测，否则「通过」没有意义
  //
  // 这个断言是给所有后续检查做前置背书的：如果某一项其实是在未窗口化的会话
  // （全量真身）上跑的，那条 PASS 证明不了任何东西。检查 1~5 全部在
  // `live` 这个**已确认窗口化**的实例上跑；检查 3 的后续轮次每轮都复查骨架数，
  // 检查 4/4b 明确断言写盘批次骨架数归零。任何一处回退到全量都会被记成 FAIL。
  if (!row.windowed) {
    record(shortId, '后续检查的窗口化前置', false,
      `骨架 ${row.skeletons}/${snapshot.length}，WINDOW apply=${applied === undefined ? '缺失' : '存在'}`
      + '——在未窗口化的会话上测出的 PASS 不可信')
  }

  // ========== 检查 1：宿主校验全过 ==========
  console.log('   --- 检查 1：宿主校验 ---')

  // 逐条 snapshotSessionEvent：dsh-session-query readSession / readSurface /
  // readEvent 与 dsh-mnemon query.readSession 共用的校验入口。
  const seqCheck = guarded(shortId, `snapshotSessionEvent × ${snapshot.length}`, () => {
    let bad = 0
    let first
    for (const event of snapshot) {
      try {
        snapshotSessionEvent(event)
      } catch (error) {
        bad += 1
        first ??= `seq=${event?.seq} type=${event?.type}: ${error.message}`
      }
    }
    if (bad > 0) throw new Error(`${bad}/${snapshot.length} 条失败，首条 ${first}`)
    return `${snapshot.length} 条全过`
  })
  row.checks.snapshotSessionEvent = seqCheck.ok ? 'ok' : seqCheck.error

  // 骨架的「可序列化性」单独断言（缺陷 A 的直接判据）。
  //
  // 为什么必须单独测：`snapshotSessionEvent` 走 `structuredClone`，而
  // structuredClone **会丢掉自有 Symbol 键**，所以逐条快照这条路径能掩盖
  // 「骨架挂了 Symbol」的问题。宿主的 `snapshotJsonValue`（dsh-util-values
  // → walkJsonValue → enumerableStringKeys）要求 `Reflect.ownKeys` 全是
  // 可枚举字符串键，**任何自有 Symbol 键都让它直接返回 undefined**，
  // 于是 `Session.create(seed)` / persistence 写入全部拒绝。
  //
  // 0.5.7 早期版本把 SKELETON 标记 defineProperty 挂在事件对象上，实测：
  //   snapshotJsonValue(骨架) === undefined
  //   Session.create('x',[骨架],...) -> seed event at index 0 is not losslessly JSON-serializable
  // 修法是把标记移到 WeakSet（不落在对象上）。这条断言守住它。
  const jsonValues = []
  const jsonCheck = guarded(shortId, '骨架可被宿主导出为 JSON', () => {
    let bad = 0
    let first
    let skeletonSampled = 0
    // 抽样：骨架取最靠前的 64 条 + 每 1000 条一条（覆盖不同事件类型）；
    // 骨架**全部**抽样是没必要的，但必须确保真的抽到了骨架，否则这条断言
    // 会变成「只测了完整事件」而假通过。
    for (let index = 0; index < snapshot.length; index += 1) {
      const event = snapshot[index]
      if (event === null || typeof event !== 'object') continue
      const skeleton = isSkeletonEvent(event)
      if (skeleton) skeletonSampled += 1
      if (!(index < 64 || index % 1000 === 0)) continue
      const value = utilValuesMod.snapshotJsonValue(event)
      jsonValues.push(value !== undefined)
      if (value === undefined) {
        bad += 1
        const symbolKeys = Reflect.ownKeys(event).filter((key) => typeof key === 'symbol')
        first ??= `seq=${event.seq} type=${event.type} 骨架=${skeleton} 自有Symbol键=${symbolKeys.map((s) => String(s)).join(',') || '无'}`
      }
    }
    if (bad > 0) throw new Error(`${bad} 条被 snapshotJsonValue 拒绝，首条 ${first}`)
    return `${jsonValues.length} 条抽样全部可序列化（其中骨架 ${skeletonSampled} 条）`
  })
  row.checks.snapshotJsonValue = jsonCheck.ok ? jsonCheck.value : jsonCheck.error

  const surfaceCheck = guarded(shortId, 'foldSurface', () => {
    const folded = foldSurface(snapshot, MESSAGE_PROJECTIONS)
    if (folded.nodes.length !== baselineNodes.length) {
      throw new Error(`nodes=${folded.nodes.length} 与基线 ${baselineNodes.length} 不一致`)
    }
    return `nodes=${folded.nodes.length}（与基线一致）`
  })
  row.checks.foldSurface = surfaceCheck.ok ? surfaceCheck.value : surfaceCheck.error

  const titleCheck = guarded(shortId, 'foldSessionTitle', () => {
    const title = titleMod.foldSessionTitle(snapshot)
    if (title === undefined) return '无 session/title 事件（宿主允许）'
    return `title=${JSON.stringify(String(title.title).slice(0, 32))} messageSeqs=${title.messageSeqs.length}`
  })
  row.checks.foldSessionTitle = titleCheck.ok ? titleCheck.value : titleCheck.error

  const headerCheck = guarded(shortId, 'foldRequestHeader', () => {
    const folded = foldRequestHeader(snapshot)
    if (folded === undefined) throw new Error('整段历史里没有 request/header，这不正常')
    return `model=${folded.config?.model} tools=${folded.tools?.length ?? 0}`
  })
  row.checks.foldRequestHeader = headerCheck.ok ? headerCheck.value : headerCheck.error

  const seedCheck = guarded(shortId, 'Session.create(snapshotEvents())', () => {
    const shadow = Session.create(id, snapshot, header, cold.inheritedEventCount, MESSAGE_PROJECTIONS)
    return `seq=${shadow.seq}（全量 seed 校验链通过）`
  })
  row.checks.sessionCreateSeed = seedCheck.ok ? seedCheck.value : seedCheck.error

  const analysisCheck = guarded(shortId, 'analyzeEventLog', () => {
    const records = queryMod.buildSessionEventRecords(id, snapshot)
    if (records.length !== snapshot.length) throw new Error(`records=${records.length} 与事件数 ${snapshot.length} 不一致`)
    return `records=${records.length}`
  })
  row.checks.analyzeEventLog = analysisCheck.ok ? analysisCheck.value : analysisCheck.error

  const deriveCheck = guarded(shortId, 'deriveMessages', () => {
    const messages = live.deriveMessages()
    const stats = textStats(messages)
    if (stats.empty > 0) throw new Error(`${stats.empty}/${stats.blocks} 个正文块为空`)
    return `msgs=${messages.length} 正文块=${stats.blocks} 空块=${stats.empty}`
  })
  row.checks.deriveMessages = deriveCheck.ok ? deriveCheck.value : deriveCheck.error

  // ========== 检查 2：正文逐字节 ==========
  console.log('   --- 检查 2：正文逐字节（窗口化 → 回填） ---')
  // 热缓存会掩盖问题，所以清 derived/derivedNodes/derivedGeneration 强制重算，
  // 让 deriveMessages 重新逐节点读 `log[seq]`（宿主自己的实现就是这么读的）。
  const bodyCheck = guarded(shortId, '正文逐字节与基线相同', () => {
    live.derived = []
    live.derivedNodes = 0
    live.derivedGeneration = -1
    const messages = live.deriveMessages()
    const json = JSON.stringify(messages)
    const stats = textStats(messages)
    const byteIdentical = json === baselineJson
    const deepEqual = isDeepStrictEqual(messages, baselineMessages)
    if (stats.empty > 0) throw new Error(`${stats.empty}/${stats.blocks} 个正文块为空`)
    if (!byteIdentical || !deepEqual) {
      throw new Error(`与基线不同：byteIdentical=${byteIdentical} deepEqual=${deepEqual}`
        + ` 窗口化 ${json.length}B / 基线 ${baselineJson.length}B`
        + ` 正文块 ${stats.blocks}/${baselineText.blocks} 空块 ${stats.empty}/${baselineText.empty}`
        + ` 字符 ${stats.chars}/${baselineText.chars}`)
    }
    if (stats.chars !== baselineText.chars) throw new Error(`正文字符 ${stats.chars} 与基线 ${baselineText.chars} 不同`)
    return `byteIdentical=true deepEqual=true ${json.length}B 正文块=${stats.blocks} 空块=0 字符=${stats.chars}`
  })
  row.checks.bodyIdentical = bodyCheck.ok ? 'ok' : bodyCheck.error
  row.bodyBytes = bodyCheck.ok ? baselineJson.length : 0

  // 抽查窗口外的 surface 节点：eventAt 回填后单条投影必须与基线一致。
  const oldNodeSeqs = baselineNodes.filter((seq) => seq < Math.max(0, live.seq - 2000))
  const sampleSeqs = oldNodeSeqs.slice(0, 40)
  const backfillCheck = guarded(shortId, 'eventAt 回填抽样（窗口外节点）', () => {
    if (sampleSeqs.length === 0) return '该会话无窗口外 surface 节点，跳过'
    let bad = 0
    let first
    for (const seq of sampleSeqs) {
      const got = live.deriveEventMessage(live.eventAt(seq))
      const want = baseline.deriveEventMessage(baseline.eventAt(seq))
      if (!isDeepStrictEqual(got, want)) {
        bad += 1
        first ??= `seq=${seq} got=${JSON.stringify(got)?.slice(0, 120)}`
      }
    }
    if (bad > 0) throw new Error(`${bad}/${sampleSeqs.length} 条不一致，首条 ${first}`)
    return `${sampleSeqs.length}/${oldNodeSeqs.length} 条全一致`
  })
  row.checks.eventAtBackfill = backfillCheck.ok ? backfillCheck.value : backfillCheck.error

  // ========== 检查 3：常驻内存 3 轮 open ==========
  console.log('   --- 检查 3：常驻内存 3 轮 open ---')
  // 释放基线 Session 与其事件数组引用，只保留比对结果字符串，否则基线会污染增量。
  baseline.derived = []
  baseline.derivedNodes = 0
  await settledHeap()

  let currentDetach = detach
  for (let round = 1; round <= 3; round += 1) {
    currentDetach()
    await settledHeap()
    const before = process.memoryUsage().heapUsed
    const reopened = store.prepare(id, { seed: cold.events, meta, inheritedEventCount: cold.inheritedEventCount })
    currentDetach = store.enter(reopened)
    store.announce(reopened)
    // 每轮都复查窗口化仍然生效：如果某一轮悄悄退化成全量真身，
    // 这一轮的 heap 增量就会是「装回全量」而不是「重复开关」，必须记成 FAIL。
    const roundSkeletons = countSkeletons(reopened.snapshotEvents())
    row.heapSkeletons.push(roundSkeletons)
    const after = await settledHeap()
    row.heapMB.push(+(after / 1048576).toFixed(1))
    row.heapDeltaMB.push(+((after - before) / 1048576).toFixed(2))
    console.log(`   第 ${round} 轮：heapUsed=${(after / 1048576).toFixed(1)} MB`
      + `  增量=${((after - before) / 1048576).toFixed(2)} MB  seq=${reopened.seq}  骨架=${roundSkeletons}`)
  }
  const third = row.heapDeltaMB[2]
  const stillWindowed = row.heapSkeletons.every((count) => count > 0)
  const heapOk = third <= 1 && row.heapDeltaMB[1] <= 2 && stillWindowed
  record(shortId, '常驻内存 3 轮增量收敛', heapOk,
    `增量 ${row.heapDeltaMB.join(' / ')} MB（第 3 轮 ${third} MB）；堆 ${row.heapMB.join(' → ')} MB`
    + `；每轮骨架 ${row.heapSkeletons.join(' / ')}${stillWindowed ? '' : ' ← 有轮次退化成全量'}`)
  row.checks.heapConverged = heapOk
    ? `deltas=${row.heapDeltaMB.join('/')}MB skeletons=${row.heapSkeletons.join('/')}`
    : `未收敛 deltas=${row.heapDeltaMB.join('/')}MB skeletons=${row.heapSkeletons.join('/')}`

  // 检查 3 之后 live 可能已被换掉，重新取当前实例供 fork / export 使用。
  let current = store.get(id)
  if (current === undefined) {
    record(shortId, '取回 live 会话', false, 'store.get(id) 返回 undefined')
    windowedLog.stop()
    return row
  }

  // ========== 检查 4：fork 不写坏 ==========
  console.log('   --- 检查 4：fork 窗口化会话 → 落盘 → 重载 ---')
  const forkCheck = await (async () => {
    try {
      const forkId = `${id.slice(0, 24)}-e2efork`
      const child = store.fork(current, undefined, forkId)
      const forkRoot = join(tempRoot, `${shortId}-fork`, 'sessions')
      mkdirSync(forkRoot, { recursive: true })
      const forkCtx = new cordis.Context()
      const forkPlug = forkCtx.plugin({
        name: `e2e-persistence-fork-${shortId}`,
        apply: (child2) => persistMod.apply(child2, { root: forkRoot, compression: 'zstd', listConcurrency: 1 }),
      })
      await forkPlug.await()
      const writeHandle = await forkCtx.sessionPersistence.create(child.header, { inheritedEventCount: child.inheritedEventCount })
      let seed = child.snapshotEvents(SessionLogOffset(0))
      const seedSkeletonsBefore = countSkeletons(seed)

      // 关键：fork 出来的子会话**立刻又被窗口化**了（prepare 返回前 tryWindow），
      // 所以 child.snapshotEvents() 拿到的仍然是骨架。生产上 `index.js` 的写盘
      // 护栏会在 persistBatch/materialize 前调 `handle.rehydrateForWrite(sessionId, events)`
      // 把骨架换成磁盘真身。**这里必须走同一个入口**，否则测的不是生产路径。
      if (seedSkeletonsBefore > 0) {
        const repaired = windowedLog.rehydrateForWrite(child.id, seed)
        if (repaired === undefined) {
          throw new Error(
            `写盘护栏拒绝这批事件（rehydrateForWrite 返回 undefined）：`
            + `fork 后的 ${seedSkeletonsBefore}/${seed.length} 条骨架补不成真身。`
            + `生产上这会抛 "refusing to persist window skeletons"，fork 落盘失败。`,
          )
        }
        seed = repaired.events
        console.log(`   写盘护栏：rehydrateForWrite 修复 ${repaired.repaired} 条、丢弃 ${repaired.dropped} 条`)
      }
      const seedSkeletonsAfter = countSkeletons(seed)
      await writeHandle.append(seed)
      await writeHandle.close()
      // 落盘路径由 backend 按 header.cwd 编码决定，不要去猜——直接扫临时根。
      const onDisk = findWrittenLog(forkRoot)
      if (onDisk === undefined) throw new Error(`fork 没有在 ${forkRoot} 下写出 ${LOG_FILENAME}`)
      const reloadedCold = await queryMod.readColdSessionLog(forkCtx.sessionPersistence, forkId)
      const reloaded = Session.create(forkId, reloadedCold.events, reloadedCold.header, reloadedCold.inheritedEventCount, MESSAGE_PROJECTIONS)
      const reloadedMessages = reloaded.deriveMessages()
      const stats = textStats(reloadedMessages)
      const prefixEqual = reloadedMessages.length >= baselineMessages.length
        && isDeepStrictEqual(reloadedMessages.slice(0, baselineMessages.length), baselineMessages)
      console.log(`   fork child seq=${child.seq} 写盘 ${(onDisk.size / 1048576).toFixed(2)} MB`
        + ` seed 骨架 ${seedSkeletonsBefore}→${seedSkeletonsAfter} 重载 events=${reloadedCold.events.length}`
        + ` msgs=${reloadedMessages.length} 正文块=${stats.blocks} 空块=${stats.empty} 字符=${stats.chars}`
        + ` 前缀与基线逐字节相同=${prefixEqual}`)
      if (onDisk.size === 0) throw new Error('fork 落盘文件是空的')
      if (seedSkeletonsAfter > 0) throw new Error(`写盘批次里仍有 ${seedSkeletonsAfter}/${seed.length} 条骨架（必须为 0）`)
      if (stats.blocks === 0) throw new Error('fork 重载后没有任何正文块')
      // 落盘后再读回的事件不可能是骨架（骨架标记只在进程内 WeakSet 里），
      // 所以这里空块必须为 0：磁盘真身上不存在「文本块全空」以外的空块，
      // 而文本块全空在 2f6ffdc8 的 deriveMessages 范围里本来就 0 个。
      if (stats.empty > 0) throw new Error(`${stats.empty}/${stats.blocks} 个正文块为空（正文丢失）`)
      if (!prefixEqual) throw new Error(`重载正文前缀与基线不同（msgs ${reloadedMessages.length}/${baselineMessages.length}，字符 ${stats.chars}/${baselineText.chars}）`)
      record(shortId, 'fork 落盘重载正文完整', true, `正文块=${stats.blocks} 空块=0 前缀逐字节相同`)
      return { ok: true, value: `blocks=${stats.blocks} chars=${stats.chars} prefixEqual=true` }
    } catch (error) {
      const text = `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
      record(shortId, 'fork 落盘重载正文完整', false, `THROW ${text}`)
      return { ok: false, error: text }
    }
  })()
  row.checks.fork = forkCheck.ok ? forkCheck.value : forkCheck.error

  // ========== 检查 4b：fork 的 fork（A → B → C） ==========
  //
  // 为什么必须单独测（第二层问题）：
  //
  // `rehydrateSeed`（lib/windowed-log.js）是这么取来源 id 的：
  //
  //     for (const event of seed) {
  //       const id = skeletonSourceOf(event)
  //       if (id !== undefined) { sourceId = id; break }   // 只取第一条
  //     }
  //     const real = rangeRead({ id: sourceId }, 0, total)  // 然后整段只用一个 id
  //
  // 当子会话 B 的骨架**同时含两个来源**时（继承段来自父 A，自有段来自 B），
  // 只要第一条骨架来自 A，就会拿 A 的 id 去回盘 `[0, total)` —— 而 total 里包含
  // B 自有的事件，那些 seq 在 A 的文件里不存在 → `missing > 0` →
  // `rehydrateSeed` 返回 undefined → `prepare` 抛
  // "refusing to build a Session from window skeletons"。
  //
  // 也就是说：A 能 fork 出 B，但 B 不一定能 fork 出 C。这条专门打这个。
  console.log('   --- 检查 4b：fork 的 fork（A→B→C） ---')
  const forkOfForkCheck = await (async () => {
    try {
      const bId = `${id.slice(0, 22)}-e2e-forkb`
      const cId = `${id.slice(0, 22)}-e2e-forkc`
      const b = store.fork(current, undefined, bId)
      // B 必须先落盘，否则 C 回盘时找不到 B 的文件（真实 fork 链路里父会话总是已落盘的）。
      const bRoot = join(tempRoot, `${shortId}-forkB`, 'sessions')
      mkdirSync(bRoot, { recursive: true })
      const bCtx = new cordis.Context()
      const bPlug = bCtx.plugin({
        name: `e2e-persist-b-${shortId}`,
        apply: (child2) => persistMod.apply(child2, { root: bRoot, compression: 'zstd', listConcurrency: 1 }),
      })
      await bPlug.await()
      let bSeed = b.snapshotEvents(SessionLogOffset(0))
      const bSkeletonsRaw = countSkeletons(bSeed)
      if (bSkeletonsRaw > 0) {
        const repaired = windowedLog.rehydrateForWrite(b.id, bSeed)
        if (repaired === undefined) {
          throw new Error(`B 落盘被护栏拒绝（${bSkeletonsRaw}/${bSeed.length} 条骨架补不成真身）`
            + `：A→B 这一步就已经坏了，C 无从谈起`)
        }
        bSeed = repaired.events
      }
      const bHandle = await bCtx.sessionPersistence.create(b.header, { inheritedEventCount: b.inheritedEventCount })
      await bHandle.append(bSeed)
      await bHandle.close()
      console.log(`   B ${bId.slice(-8)} seq=${b.seq} inherited=${b.inheritedEventCount}`
        + ` 骨架 ${bSkeletonsRaw}→${countSkeletons(bSeed)} 已落盘`)

      // C：从 B 再 fork 一次。B 现在**磁盘上存在**，所以理论上可回盘。
      const c = store.fork(b, undefined, cId)
      let cSeed = c.snapshotEvents(SessionLogOffset(0))
      const cSkeletonsRaw = countSkeletons(cSeed)
      // C 的骨架来源可能有两个（继承自 A 的段 + 继承自 B 的段），这正是要打的地方。
      const sources = new Set()
      for (const event of cSeed) {
        if (!isSkeletonEvent(event)) continue
        const source = slimEventsMod.skeletonSourceOf(event)
        if (source !== undefined) sources.add(source)
      }
      console.log(`   C ${cId.slice(-8)} seq=${c.seq} inherited=${c.inheritedEventCount}`
        + ` 骨架=${cSkeletonsRaw}/${cSeed.length} 骨架来源数=${sources.size}`
        + ` [${[...sources].map((s) => s.slice(-8)).join(', ')}]`)

      let cRepair
      if (cSkeletonsRaw > 0) {
        cRepair = windowedLog.rehydrateForWrite(c.id, cSeed)
        if (cRepair === undefined) {
          throw new Error(`C 落盘被护栏拒绝（${cSkeletonsRaw}/${cSeed.length} 条骨架补不成真身，`
            + `骨架来源 ${[...sources].map((s) => s.slice(-8)).join('+') || '无'}）`
            + `：rehydrateSeed/rehydrateForWrite 只取第一条骨架的来源 id，`
            + `拿单一 id 回盘整段会丢另一半来源的 seq`)
        }
        cSeed = cRepair.events
      }
      const cHandle = await bCtx.sessionPersistence.create(c.header, { inheritedEventCount: c.inheritedEventCount })
      await cHandle.append(cSeed)
      await cHandle.close()
      const cReloaded = await queryMod.readColdSessionLog(bCtx.sessionPersistence, cId)
      const cLoaded = Session.create(cId, cReloaded.events, cReloaded.header, cReloaded.inheritedEventCount, MESSAGE_PROJECTIONS)
      const cMessages = cLoaded.deriveMessages()
      const cStats = textStats(cMessages)
      const cPrefixEqual = cMessages.length >= baselineMessages.length
        && isDeepStrictEqual(cMessages.slice(0, baselineMessages.length), baselineMessages)

      // ---- 第 3 层：继承链 ----
      //
      // fork 的语义是「C 继承 B 的全部事件」，所以 C 的 `inheritedEventCount`
      // 必须**精确等于 B 的事件总数**（B.seq）。如果 `rehydrateSeed` 的分组修好了
      // 但 inheritedEventCount 算错，重载时 `snapshotEvents(inheritedEventCount)`
      // 会切错位置——要么把 B 自有的事件当成继承段（丢正文），要么反过来。
      // 这条断言零额外成本：两个数都已经在手上了。
      const bSeqAtFork = b.seq
      const cInherited = cReloaded.inheritedEventCount
      const inheritChainOk = cInherited === bSeqAtFork

      console.log(`   C 重载 events=${cReloaded.events.length} msgs=${cMessages.length}`
        + ` 正文块=${cStats.blocks} 空块=${cStats.empty} 字符=${cStats.chars}`
        + ` 前缀与基线逐字节相同=${cPrefixEqual}`)
      console.log(`   C inheritedEventCount=${cInherited}  B.seq=${bSeqAtFork}`
        + ` 继承链正确=${inheritChainOk}`)
      if (countSkeletons(cSeed) > 0) throw new Error(`C 写盘批次里仍有 ${countSkeletons(cSeed)} 条骨架`)
      if (cStats.blocks === 0) throw new Error('C 重载后没有任何正文块')
      if (cStats.empty > 0) throw new Error(`C 重载后 ${cStats.empty}/${cStats.blocks} 个正文块为空`)
      if (!inheritChainOk) {
        throw new Error(`C 的 inheritedEventCount=${cInherited} 与 B.seq=${bSeqAtFork} 不符`
          + `（fork 语义要求 C 继承 B 的全部事件，两者必须相等）`)
      }
      if (!cPrefixEqual) {
        throw new Error(`C 重载正文前缀与基线不同（msgs ${cMessages.length}/${baselineMessages.length}，`
          + `字符 ${cStats.chars}/${baselineText.chars}）`)
      }
      record(shortId, 'fork 的 fork（A→B→C）正文完整', true,
        `B 骨架 ${bSkeletonsRaw}→0，C 骨架 ${cSkeletonsRaw}→0（来源 ${sources.size} 个），`
        + `C inheritedEventCount=${cInherited}==B.seq，`
        + `C 重载正文块=${cStats.blocks} 字符=${cStats.chars} 前缀逐字节相同`)
      return { ok: true, value: `C blocks=${cStats.blocks} sources=${sources.size} inherited=${cInherited}` }
    } catch (error) {
      const text = `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
      record(shortId, 'fork 的 fork（A→B→C）正文完整', false, `THROW ${text}`)
      return { ok: false, error: text }
    }
  })()
  row.checks.forkOfFork = forkOfForkCheck.ok ? forkOfForkCheck.value : forkOfForkCheck.error

  // ========== 检查 5：导出不丢正文 ==========
  console.log('   --- 检查 5：导出到 %TEMP% ---')
  const exportCheck = await (async () => {
    try {
      const exportDir = join(tempRoot, `${shortId}-export`)
      mkdirSync(exportDir, { recursive: true })

      // (a) live 窗口化会话按宿主导出格式序列化——这是「导出当前会话」走的路径。
      const liveText = exportMod.serializeSessionLog(current.header, current.snapshotEvents())
      const livePath = join(exportDir, 'live-windowed.jsonl')
      writeFileSync(livePath, liveText, 'utf8')
      const liveStats = jsonlStats(readFileSync(livePath, 'utf8'))

      // (b) 走宿主 readSessionLogText（从磁盘读回并序列化）。
      const persistedText = await exportMod.readSessionLogText(ctx.sessionPersistence, id)
      const persistedPath = join(exportDir, 'persisted.jsonl')
      writeFileSync(persistedPath, persistedText, 'utf8')
      const persistedStats = jsonlStats(readFileSync(persistedPath, 'utf8'))

      // (c) Markdown 导出。
      const markdown = exportMod.formatSessionMarkdown(current.snapshotEvents(), path)
      const markdownPath = join(exportDir, 'session.md')
      writeFileSync(markdownPath, markdown, 'utf8')

      console.log(`   live-windowed.jsonl ${(liveText.length / 1048576).toFixed(2)} MB`
        + ` events=${liveStats.events} 正文块=${liveStats.blocks} 空块=${liveStats.empty} 字符=${liveStats.chars}`)
      console.log(`   persisted.jsonl     ${(persistedText.length / 1048576).toFixed(2)} MB`
        + ` events=${persistedStats.events} 正文块=${persistedStats.blocks} 空块=${persistedStats.empty} 字符=${persistedStats.chars}`)
      console.log(`   session.md          ${(markdown.length / 1048576).toFixed(2)} MB`)
      console.log(`   基线全量日志       正文块=${baselineLogStats.blocks} 空块=${baselineLogStats.empty} 字符=${baselineLogStats.chars}`)

      // ## 为什么判据是「前缀至少等于基线」而不是「完全相等」
      //
      // `a84d0598` 这类会话在**我们读它的时候仍在被 DSH 追加**（实测同一轮回归里
      // 从 50,830 涨到 50,838）。基线是会话开始前读的，落盘导出是几分钟后读的，
      // 中间新增的事件当然会出现在导出里——那是**正确的**，不是导出损坏。
      //
      // 所以判据改成：导出必须**不少于**基线（不丢正文），且新增部分只可能更多。
      // 同时仍然严格校验「空块数不高于基线」——骨架化会制造大量空 text 块，
      // 那是导出损坏的确证，任何新增事件都不会凭空制造空块。
      //
      // 注意不能拿导出跟 deriveMessages() 的正文比：deriveMessages 只覆盖 surface
      // 节点（a84d0598 是 157 块），而整份日志有一万多块，两者本来就不是一个量。
      //
      // 「空块」也不能要求为 0：磁盘上本来就合法存在「文本块全空」的消息
      // （a84d0598 全量日志里有 1 块，形如 `reasoning + 空 text`），那是原始数据。
      if (liveStats.blocks === 0) throw new Error('live 导出没有任何正文块')
      if (persistedStats.blocks < baselineLogStats.blocks) {
        throw new Error(`落盘导出正文块 ${persistedStats.blocks} 少于全量日志 ${baselineLogStats.blocks}（丢正文）`)
      }
      if (persistedStats.chars < baselineLogStats.chars) {
        throw new Error(`落盘导出正文字符 ${persistedStats.chars} 少于全量日志 ${baselineLogStats.chars}（丢正文）`)
      }
      if (persistedStats.empty > baselineLogStats.empty) {
        throw new Error(`落盘导出空正文块 ${persistedStats.empty} 多于全量日志 ${baselineLogStats.empty}（导出损坏）`)
      }
      if (markdown.length < 1024) throw new Error(`Markdown 只有 ${markdown.length} 字节，正文缺失`)
      const grew = persistedStats.blocks - baselineLogStats.blocks
      record(shortId, '导出正文非空', true,
        `落盘 正文块=${persistedStats.blocks}≥基线${baselineLogStats.blocks} 空块=${persistedStats.empty}≤基线`
        + `${baselineLogStats.empty} 字符=${persistedStats.chars}≥基线${baselineLogStats.chars}`
        + `${grew > 0 ? `（会话在测量期间追加 +${grew} 块）` : ''}；`
        + `live 正文块=${liveStats.blocks} 字符=${liveStats.chars}；md=${(markdown.length / 1048576).toFixed(2)} MB`)
      return { ok: true, value: `persisted blocks=${persistedStats.blocks} chars=${persistedStats.chars} empty=${persistedStats.empty}` }
    } catch (error) {
      const text = `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
      record(shortId, '导出正文非空', false, `THROW ${text}`)
      return { ok: false, error: text }
    }
  })()
  row.checks.export = exportCheck.ok ? exportCheck.value : exportCheck.error

  // 清理：撤窗口化并释放当前会话，避免四个会话堆叠。
  try {
    currentDetach()
  } catch {
    // 已经 detach 过就算了
  }
  windowedLog.stop()
  await settledHeap()
  return row
}

/**
 * 取 header.isSeeded。
 * @param {object} header - 会话 header。
 * @returns {boolean} 是否 seeded。
 */
function header_isSeeded(header) {
  return header?.isSeeded === true
}

// ==================== 主流程 ====================

async function main() {
  console.log('=== dsh-session-firstpaint 端到端回归（真实会话） ===')
  console.log(`宿主模块 ${HOST}`)
  console.log(`插件根   ${PLUGIN_ROOT}`)
  console.log(`会话根   ${SESSIONS_ROOT}`)
  if (typeof global.gc !== 'function') {
    console.log('\n必须以 `node --expose-gc` 运行（检查 3 需要 global.gc）')
    process.exit(2)
  }

  const ctx = new cordis.Context()
  const persistencePlug = ctx.plugin({
    name: 'e2e-persistence-source',
    apply: (child) => persistMod.apply(child, { root: SESSIONS_ROOT, compression: 'zstd', listConcurrency: 1 }),
  })
  await persistencePlug.await()

  const tempRoot = mkdtempSync(join(tmpdir(), 'firstpaint-e2e-'))
  console.log(`临时根   ${tempRoot}`)

  const only = process.argv[2]
  const targets = only === undefined ? TARGETS : TARGETS.filter((item) => item.prefix.startsWith(only))
  if (targets.length === 0) {
    console.log(`\n没有匹配前缀 "${only}" 的目标会话`)
    process.exit(2)
  }

  try {
    for (const target of targets) {
      rows.push(await runSession(target, ctx, tempRoot))
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  // ---------- 表格 ----------
  console.log('\n=== 会话 × 检查 汇总 ===')
  const labels = [
    ['snapshotSessionEvent', '1a 逐条快照'],
    ['snapshotJsonValue', '1a2 JSON无损'],
    ['foldSurface', '1b foldSurface'],
    ['foldSessionTitle', '1c foldSessionTitle'],
    ['foldRequestHeader', '1d foldRequestHeader'],
    ['sessionCreateSeed', '1e Session.create'],
    ['analyzeEventLog', '1f analyzeEventLog'],
    ['deriveMessages', '1g deriveMessages'],
    ['bodyIdentical', '2 正文逐字节'],
    ['eventAtBackfill', '2b 回填抽样'],
    ['heapConverged', '3 常驻收敛'],
    ['fork', '4 fork 完整'],
    ['forkOfFork', '4b fork的fork'],
    ['export', '5 导出正文'],
  ]
  const head = ['会话', '文件MB', '事件', '骨架', '窗口化', 'seeded', ...labels.map(([, name]) => name)]
  console.log(head.join(' | '))
  for (const row of rows) {
    if (row.missing === true) { console.log(`${row.shortId} | 缺失 | - | - | - | - | ${labels.map(() => 'MISS').join(' | ')}`); continue }
    // checks 里存的是人类可读的实测细节字符串；以 Error/TypeError 开头或缺失即判 FAIL。
    const cells = labels.map(([key]) => {
      const value = row.checks[key]
      if (value === undefined) return 'N/A'
      const text = String(value)
      if (text.startsWith('Error:') || text.startsWith('TypeError:') || text.startsWith('SessionQueryError:')) return 'FAIL'
      if (text.startsWith('SessionPersistenceCorruptionError:')) return 'FAIL'
      return 'ok'
    })
    console.log([row.shortId, row.fileMB, row.events, row.skeletons, row.windowed ? 'yes' : '**no**', row.isSeeded ? 'yes' : 'no', ...cells].join(' | '))
    console.log(`  heap 增量(MB/轮): ${row.heapDeltaMB.join(' / ')}   堆: ${row.heapMB.join(' → ')}`
      + `   每轮骨架: ${row.heapSkeletons.join(' / ')}`)
  }

  console.log('\n=== 判定 ===')
  if (failures.length === 0) {
    console.log('全部通过')
  } else {
    console.log(`${failures.length} 项失败：`)
    for (const failure of failures) console.log(`  - ${failure.session} / ${failure.label}: ${failure.detail}`)
  }
  process.exit(failures.length === 0 ? 0 : 1)
}

await main()

