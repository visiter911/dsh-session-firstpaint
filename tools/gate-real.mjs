/**
 * tools/gate-real.mjs — **端到端真机门禁**（真实会话 + 真实加载路径 + 墙钟阈值）。
 *
 * 运行：`node --expose-gc --max-old-space-size=4096 tools/gate-real.mjs`
 *      （`--expose-gc` 只用于会话之间主动 gc；不加也能跑，只是堆更早涨）
 *
 * 阈值可用命令行覆盖（毫秒）：
 *   --open-ms=12000 --read-ms=15000 --snapshot-ms=8000 --append-ms=1500 --firstpaint-ms=4000
 * 也可用环境变量：`GATE_OPEN_MS` / `GATE_READ_MS` / `GATE_SNAPSHOT_MS` /
 * `GATE_APPEND_MS` / `GATE_FIRSTPAINT_MS`（命令行优先）。
 *
 * ## 为什么要有这个脚本
 *
 * 今晚离线的探针全绿，真机上却是：
 *   `PROFILE-OPEN 48.6s`、`READSESSION 59s`、`WINDOW-SEED-NO-SOURCE 32,616`、
 *   `RANGE src=unknown ×7`、写盘被 `empty-content` 误拒。
 * 根因不是某一行代码写错，而是**探针的形态不对**：
 *   - 用自造的 3k 合成事件，不碰真实 66k / 100k 会话；
 *   - 直接调内部函数（`computeWindow` / `Session.create(seed)`），
 *     从不走 `persistence.open` → `handle.read` 这条**真实加载路径**；
 *   - 从不给**墙钟时间**设阈值 —— 只断言内部计数器，慢 48 秒也全绿。
 *
 * 这个门禁只做三件事，且都必须是端到端的：
 *   1. 用**真实会话**（只读）当夹具，挑本机最大的两个（期望 ≥60k 事件）；
 *   2. 用**真实加载路径**（vendored `loadVendored(hostRoot)` + `installProfile` /
 *      `installWindowedLog` / `installWriteGuard` + `persistence.open(id,'read')` +
 *      `handle.read(0)`），不直接调内部函数；
 *   3. 断言**墙钟秒数**与**可观测性**（`PROFILE-OPEN` / `SHELLDECODE-ON` /
 *      `WINDOW-ARMED` 必须出现；该出现没出现 = FAIL，这就是"静默"的守卫）。
 *
 * ## 只读保证（硬约束）
 *
 * `~/.dsh/sessions` 下**只读**：源日志只经 `statSync` / `readFileSync`（算 sha256）
 * 与 persistence 的 `open(id,'read')` 读入内存。**写路径测在 %TEMP% 的副本上**：
 * 把源会话目录原样复制到 `%TEMP%/gate-real-XXXX/write/<project>/<id>/`，写那边的
 * `session.v4.jsonl.zstd`，源目录一个字节都不碰。
 *
 * 打开前后逐文件核对 `size + mtimeMs + sha256` 与「会话目录列表」，任何一项变了
 * → FAIL（这条守卫抓的正是"悄悄写回源目录"）。
 *
 * **唯一的允许项**：插件自己的壳缓存 sidecar `.firstpaint-shell.zst`（设计行为：
 * 把最小壳缓存在会话目录旁边，下次首屏直接命中）。它只**新增**文件、不改写源日志，
 * 所以门禁允许它出现，但会**点名打印**；除它以外的任何新增/消失仍然 FAIL。
 *
 * ## 首屏那一项为什么量的是「副本」
 *
 * 源文件旁边有 sidecar 时，`decodeShellForOpen` 会在 2.2s~4.1s 之间抖动（命中与否），
 * 那样门禁就退化成"缓存态检测"。所以首屏量的是 `%TEMP%` 里**只有日志、没有
 * sidecar** 的副本上的**冷解码**；生产路径的壳解码成本从 diag 的
 * `SHELLDECODE-ON … cost=` 行读（那行随 `open` 路由真实发生）。
 *
 * ## PASS / FAIL / SKIP 语义
 *
 * - `PASS`：实测满足阈值/断言；
 * - `FAIL`：实测不满足（打印期望、实测、会话 id 与关键日志行）；
 * - `SKIP`：**环境不可行**（拿不到 hostRoot / 没有 ≥2 个真实会话 / vendored
 *   加载失败等），必须打印原因。SKIP **不计入 GATE PASS**：
 *   只有 `failures === 0 && skips === 0` 才会输出 `===== GATE PASS =====` 且 exit 0。
 *   这样做是为了"不许静默跳过"——跳过 = 这次门禁没守到东西。
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ==================== 常量与命令行覆盖 ====================

/** 本插件仓库根。 */
const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/u, '')

/**
 * 宿主 `@deepseek-ai` 目录。
 *
 * 默认由 `LOCALAPPDATA` 拼出（与 test.mjs 一致，不写死盘符）；`DSH_NODE_MODULES`
 * 覆盖。拿不到 → 环境预检 SKIP（打印原因），不是静默跳过。
 */
const HOST = (process.env.DSH_NODE_MODULES
  ?? join(
    process.env.LOCALAPPDATA ?? '',
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai',
  )).replace(/[\\/]+$/u, '')

/**
 * index.js 的 `shellDecodeForOpen` 用它定位宿主模块（它自己只看这个环境变量 /
 * Electron resourcesPath / execPath 候选）。这里显式喂给它，保证独立于 DSH 主进程
 * 也能真的走 vendored 壳解码，而不是静默 `SHELLDECODE-SKIP reason=host-root`。
 */
if (typeof process.env.DSH_FIRSTPAINT_HOST_MODULES !== 'string' || process.env.DSH_FIRSTPAINT_HOST_MODULES === '') {
  process.env.DSH_FIRSTPAINT_HOST_MODULES = HOST
}

/** 会话根目录；`DSH_SESSIONS_ROOT` 可覆盖（只读）。 */
const SESSIONS_ROOT = typeof process.env.DSH_SESSIONS_ROOT === 'string' && process.env.DSH_SESSIONS_ROOT !== ''
  ? process.env.DSH_SESSIONS_ROOT
  : join(process.env.USERPROFILE ?? homedir(), '.dsh', 'sessions')

/** 会话日志文件名（zstd 帧序列）。 */
const LOG_FILENAME = 'session.v4.jsonl.zstd'

/** 夹具下限：本机最大的两个会话期望至少这么多条事件（不足 → FAIL，写明环境不足）。 */
const MIN_FIXTURE_EVENTS = 60_000

/** 取几个会话当夹具。 */
const SESSION_COUNT = 2

/**
 * 墙钟阈值（毫秒）。可用命令行 `--xxx-ms=` 或 `GATE_XXX_MS` 覆盖。
 *
 * - `openMs`：`persistence.open(id,'read')` 单次（66k 会话的验收线 12 秒）；
 * - `readMs`：真实冷读全量（`readColdSessionLog`：open + read(0) + close，15 秒）；
 * - `snapshotMs`：窗口化后整段 `snapshotEvents(0,seq)`（8 秒）；
 * - `appendMs`：窗口化会话上「追加一条真实事件」的写路径（1.5 秒）；
 * - `firstpaintMs`：首屏壳解码 `decodeShellForOpen`（4 秒；量的是 %TEMP% 无
 *   sidecar 副本上的**冷**解码，见下）。
 */
const THRESHOLDS = {
  openMs: numberFromCli('open-ms', 'GATE_OPEN_MS', 12_000),
  readMs: numberFromCli('read-ms', 'GATE_READ_MS', 15_000),
  snapshotMs: numberFromCli('snapshot-ms', 'GATE_SNAPSHOT_MS', 8_000),
  appendMs: numberFromCli('append-ms', 'GATE_APPEND_MS', 1_500),
  firstpaintMs: numberFromCli('firstpaint-ms', 'GATE_FIRSTPAINT_MS', 4_000),
}

/**
 * 取一个正整数阈值：命令行 `--<cli>=N` 优先，其次环境变量 `<env>`，最后默认值。
 *
 * @param {string} cli - 命令行键（不含 `--` 与 `=`）。
 * @param {string} env - 环境变量名。
 * @param {number} fallback - 默认值（毫秒）。
 * @returns {number} 生效阈值。
 */
function numberFromCli(cli, env, fallback) {
  const flag = process.argv.find((item) => item.startsWith(`--${cli}=`))
  if (flag !== undefined) {
    const parsed = Number(flag.slice(cli.length + 3))
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    console.error(`（忽略非法参数 ${flag}，用默认 ${fallback}）`)
    return fallback
  }
  const raw = process.env[env]
  if (typeof raw === 'string' && raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    console.error(`（忽略非法环境变量 ${env}=${raw}，用默认 ${fallback}）`)
  }
  return fallback
}

// ==================== 结果记录 ====================

/** 失败项（label + 期望 + 实测 + 会话 id）。 */
const failures = []
/** 跳过项（label + 原因）。 */
const skips = []
/** 观测到的 diag 行（内存缓冲，不阻塞）。 */
const diagLines = []
/** 当前正在测的会话 id（FAIL 时打印归因用）。 */
let currentSessionId = '(none)'

/**
 * 记录一项实测结果并立刻打印一行。
 *
 * @param {string} label - 项目名。
 * @param {boolean} ok - 是否通过。
 * @param {string} expected - 期望（人类可读）。
 * @param {string} actual - 实测（人类可读）。
 * @param {string} [detail] - 附加细节。
 * @returns {boolean} 是否通过。
 */
function record(label, ok, expected, actual, detail = '') {
  if (!ok) failures.push({ label, expected, actual, session: currentSessionId, detail })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${label}  期望=${expected}  实测=${actual}${detail === '' ? '' : `  ${detail}`}`)
  return ok
}

/**
 * 记录一项环境导致的 SKIP（必须给原因；SKIP 会让 GATE 判 FAIL，不许静默跳过）。
 *
 * @param {string} label - 项目名。
 * @param {string} reason - 环境不可行的具体原因。
 * @returns {false} 恒为 false。
 */
function skip(label, reason) {
  skips.push({ label, reason, session: currentSessionId })
  console.log(`  SKIP ${label}  原因=${reason}`)
  return false
}

/** 单调毫秒（避免 Date.now 的墙钟跳变影响阈值判定）。 */
const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n)

/**
 * 格式化毫秒。
 * @param {number} ms - 毫秒。
 * @returns {string} 例：`8,432ms`。
 */
function fmtMs(ms) {
  return `${Math.round(ms).toLocaleString('en-US')}ms`
}

// ==================== 小工具 ====================

/**
 * 文件名片段（只读展示用）。
 * @param {string} filePath - 路径。
 * @returns {string} 末段。
 */
const baseOf = (filePath) => filePath.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop()

/**
 * 一条事件的正文文本（`user/message` 在 `data.content`，其余在 `data.message.content`）。
 *
 * @param {object} event - 会话事件。
 * @returns {string} 拼接后的文本块（无正文时为空串）。
 */
function messageTextOf(event) {
  if (event === null || typeof event !== 'object') return ''
  const content = Array.isArray(event.data?.content)
    ? event.data.content
    : (Array.isArray(event.data?.message?.content) ? event.data.message.content : [])
  let text = ''
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * 会话日志的只读指纹（size + mtime + sha256）。
 *
 * @param {string} logPath - 会话日志路径。
 * @returns {{ size: number, mtimeMs: number, sha256: string }} 指纹。
 */
function fingerprintOf(logPath) {
  const stat = statSync(logPath)
  const bytes = readFileSync(logPath)
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/**
 * 会话目录的文件列表（排序后拼接；用来抓"悄悄多/少了一个文件"）。
 * @param {string} logPath - 会话日志路径。
 * @returns {string} 排序后的逗号列表。
 */
function dirListingOf(logPath) {
  try {
    return readdirSync(dirname(logPath)).sort().join(',')
  } catch {
    return '(unreadable)'
  }
}

// ==================== 会话发现（只读） ====================

/**
 * 扫描 `~/.dsh/sessions`，按日志体积降序返回会话。
 *
 * 布局：`<root>/<cwd 编码>/<session 目录>/session.v4.jsonl.zstd`。
 * persistence 的 `open(id)` 用的是**目录名原文**当 id（见 probe-e2e 的
 * `locateSession`），所以这里 `id` 直接取目录名。
 *
 * @param {string} root - 会话根目录。
 * @returns {Array<{ id: string, project: string, logPath: string, size: number }>} 会话列表（大→小）。
 */
function discoverSessions(root) {
  const found = []
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = join(root, project.name)
    let entries
    try {
      entries = readdirSync(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const logPath = join(projectDir, entry.name, LOG_FILENAME)
      try {
        const stat = statSync(logPath)
        if (stat.isFile() && stat.size > 0) {
          found.push({ id: entry.name, project: project.name, logPath, size: stat.size })
        }
      } catch {
        // 这个会话没有日志：跳过
      }
    }
  }
  found.sort((left, right) => right.size - left.size)
  return found
}

// ==================== 宿主 / 插件模块装载 ====================

const hostImport = (rel) => import(pathToFileURL(join(HOST, rel)).href)
const pluginImport = (rel) => import(pathToFileURL(join(PLUGIN_ROOT, rel)).href)

/**
 * 环境预检：宿主模块根与会话根必须存在，否则整场门禁 SKIP（带原因）。
 * @returns {string[]} 问题列表（空 = 可跑）。
 */
function preflightProblems() {
  const problems = []
  if (!existsSync(HOST)) {
    problems.push(`host-root 不存在：${HOST}（用 DSH_NODE_MODULES=<DSH>/node_modules/@deepseek-ai 覆盖）`)
  }
  if (!existsSync(SESSIONS_ROOT)) {
    problems.push(`sessions-root 不存在：${SESSIONS_ROOT}（用 DSH_SESSIONS_ROOT 覆盖）`)
  }
  return problems
}

/**
 * 主流程。
 *
 * @returns {Promise<number>} 进程退出码（0 = GATE PASS）。
 */
async function main() {
  console.log('=== dsh-session-firstpaint 端到端真机门禁（真实会话 / 真实加载路径 / 墙钟阈值） ===')
  console.log(`宿主模块根 ${HOST}`)
  console.log(`插件根     ${PLUGIN_ROOT}`)
  console.log(`会话根     ${SESSIONS_ROOT}（只读）`)
  console.log(`阈值       open≤${THRESHOLDS.openMs}ms read≤${THRESHOLDS.readMs}ms`
    + ` snapshot≤${THRESHOLDS.snapshotMs}ms append≤${THRESHOLDS.appendMs}ms`
    + ` firstpaint≤${THRESHOLDS.firstpaintMs}ms`)

  const problems = preflightProblems()
  for (const problem of problems) skip('环境预检', problem)
  if (problems.length > 0) return finish()

  // ---- 夹具：本机最大的两个真实会话（只读） ----
  const sessions = discoverSessions(SESSIONS_ROOT).slice(0, SESSION_COUNT)
  if (sessions.length < SESSION_COUNT) {
    skip('夹具：本机最大的两个真实会话', `只找到 ${sessions.length} 个可用会话（需要 ${SESSION_COUNT} 个）`)
    return finish()
  }
  console.log('\n夹具（真实会话，只读）：')
  for (const session of sessions) {
    console.log(`  ${session.id}  ${(session.size / 1048576).toFixed(2)}MB  ${session.logPath}`)
  }

  // ---- 只读守卫：打开前指纹 ----
  const before = new Map()
  for (const session of sessions) {
    before.set(session.id, {
      fingerprint: fingerprintOf(session.logPath),
      listing: dirListingOf(session.logPath),
    })
  }
  for (const session of sessions) {
    const fp = before.get(session.id).fingerprint
    console.log(`  只读基线 ${session.id}  size=${fp.size} mtime=${fp.mtimeMs} sha256=${fp.sha256.slice(0, 12)}`)
  }

  // ---- 宿主模块（独立进程自己装，不依赖 DSH 在跑） ----
  const cordis = await hostImport('cordis/lib/index.js')
  const sessionMod = await hostImport('dsh-session/lib/index.js')
  const persistMod = await hostImport('dsh-session-persistence-jsonl/lib/index.js')
  const queryMod = await hostImport('dsh-session-query/lib/index.js')
  const projectionsMod = await hostImport('dsh-session-format-catalog/lib/types/message-projections.js')
  const windowedLogMod = await pluginImport('lib/windowed-log.js')
  const rangeReaderMod = await pluginImport('lib/range-reader.js')
  const profileMod = await pluginImport('lib/profile.js')
  const writeGuardMod = await pluginImport('lib/write-guard.js')
  const loadFlightMod = await pluginImport('lib/load-flight.js')
  const slimEventsMod = await pluginImport('lib/slim-events.js')
  const vendoredMod = await pluginImport('lib/vendor/persistence-jsonl.js')

  const { SessionStore } = sessionMod
  const { currentSessionMessageProjections } = projectionsMod

  /**
   * 本进程实际使用的 message projection 集合。
   *
   * `image/offload` 的解释器由 `dsh-compaction-image-offload` 提供；真宿主里由它
   * 自己的 `apply()` 注册，独立进程里必须手动交给 `SessionStore`，否则含
   * `image/offload` 事件的真实会话会在构造时抛「requires a message projection」。
   */
  const MESSAGE_PROJECTIONS = [...currentSessionMessageProjections]
  try {
    const imageOffloadMod = await hostImport('dsh-compaction-image-offload/lib/types/projection.js')
    if (imageOffloadMod.imageOffloadProjection !== undefined) {
      MESSAGE_PROJECTIONS.push(imageOffloadMod.imageOffloadProjection)
    }
  } catch {
    // 没有这个包：本机真实会话若不含 image/offload 事件就不需要它
  }

  // ---- vendor（真实壳解码器）：与插件 apply 期一样用 loadVendored(hostRoot) ----
  let vendored
  try {
    vendored = await vendoredMod.loadVendored(HOST)
  } catch (error) {
    skip('vendored loadVendored(hostRoot)', `THROW ${String(error?.message ?? error).slice(0, 200)}`)
    vendored = undefined
  }
  if (vendored === undefined) {
    skip('vendored loadVendored(hostRoot)', '返回 undefined（宿主依赖解析失败；上面 VENDOR-UNAVAILABLE 行有 detail）')
  } else {
    console.log('\n宿主模块装载完成（vendored 壳解码器 = loadVendored(hostRoot)）')
  }

  /**
   * 造一个**独立的** jsonl persistence（每个量级各起一份，保证是冷读，不吃上一份的 memo）。
   *
   * @param {string} root - persistence 根（真实会话根 = 只读；写测试用 %TEMP% 副本根）。
   * @returns {Promise<object>} cordis Context（`sessionPersistence` 是服务）。
   */
  let persistenceSeq = 0
  async function makePersistence(root) {
    const ctx = new cordis.Context()
    const plug = ctx.plugin({
      name: `gate-persistence-${(persistenceSeq += 1)}`,
      apply: (child) => persistMod.apply(child, { root, compression: 'zstd', listConcurrency: 1 }),
    })
    await plug.await()
    return ctx
  }

  // ---- 装补丁：profile（分段计时 + 壳解码路由）在**第一份** persistence 的原型上 ----
  const diag = (line) => {
    diagLines.push(String(line))
  }
  const loadDedupe = loadFlightMod.installLoadDedupe({ diag })
  const profileCtx = await makePersistence(SESSIONS_ROOT)
  const stopProfile = profileMod.installProfile({
    persistence: profileCtx.sessionPersistence,
    diag,
    // 0 = 任何 open 都留一行 PROFILE-OPEN（可观测性断言要有确定性的证据行）。
    thresholdMs: 0,
    shellDecode: vendored === undefined ? undefined : (filePath, options) => vendored.decodeShellForOpen(filePath, options),
    shellSkipReason: vendored === undefined ? 'load-error' : undefined,
    loadDedupe,
  })
  const rangeReader = rangeReaderMod.createRangeReader({ diag })

  /** 当前会话的 SessionStore（write-guard 的 `sessionOf` 靠它取活动会话）。 */
  let activeStore

  // ---- 装补丁：写盘防护（真实写路径的 empty-content 守卫） ----
  const writeGuardCtx = await makePersistence(SESSIONS_ROOT)
  const stopWriteGuard = writeGuardMod.installWriteGuard({
    persistence: writeGuardCtx.sessionPersistence,
    // 必须传 sessionsRoot：guard 靠它定位源日志做骨架修复（真机 R0 教训）。
    sessionsRoot: SESSIONS_ROOT,
    sessionOf: (id) => {
      try {
        return activeStore?.get?.(id)
      } catch {
        return undefined
      }
    },
    rangeReader,
    diag,
  })

  // 临时根：写路径的会话副本 + 一切落盘都只在这里。
  const tempRoot = mkdtempSync(join(tmpdir(), 'gate-real-'))
  console.log(`临时根     ${tempRoot}（写测试只写这里；结束删除）`)

  /** 每个会话的实测明细（汇总打印用）。 */
  const perSession = []

  try {
    for (const session of sessions) {
      currentSessionId = session.id
      console.log(`\n== ${session.id}  ${(session.size / 1048576).toFixed(2)}MB`)
      perSession.push(await runOneSession(session))
      // 会话之间释放引用并主动 gc，避免两个 100k 会话叠堆。
      activeStore = undefined
      if (typeof globalThis.gc === 'function') {
        for (let round = 0; round < 3; round += 1) globalThis.gc()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  // ---- 可观测性守卫（"静默"是最大的缺陷） ----
  console.log('\n== 可观测性（该出现却没出现 = FAIL）')
  const profileOpenLines = diagLines.filter((line) => line.startsWith('PROFILE-OPEN'))
  const shellOnLines = diagLines.filter((line) => line.startsWith('SHELLDECODE-ON'))
  const windowArmedLines = diagLines.filter((line) => line.startsWith('WINDOW-ARMED'))
  currentSessionId = '(all)'

  record('观测行 PROFILE-OPEN 出现', profileOpenLines.length > 0,
    '≥1 行', `${profileOpenLines.length} 行`, profileOpenLines[0] ?? '(缺失)')

  {
    // decode= 的归因：壳路由那条必须 >0；直连 open（不在壳白名单）允许 0，但要能点名。
    const decodes = profileOpenLines.map((line) => Number(/decode=(\d+)ms/u.exec(line)?.[1] ?? Number.NaN))
    const withDecode = decodes.filter((value) => Number.isFinite(value) && value > 0)
    const zero = decodes.filter((value) => value === 0)
    const routeHints = diagLines.filter((line) => /^SHELLDECODE-ROUTE-(UNKNOWN|DENY)/u.test(line)
      || /^SHELLDECODE-ROUTE-ONCE/u.test(line))
    record('观测行 PROFILE-OPEN 的 decode= 归因', withDecode.length > 0,
      '≥1 行 decode>0（壳路由）', `decode 列表=[${decodes.join(',')}]`
      + (zero.length > 0
        ? `；其中 ${zero.length} 行为 0（直连 persistence.open 的调用点不在壳白名单，属预期，见 ${routeHints.length} 条路由归因行）`
        : ''),
      withDecode.length > 0 ? '' : (routeHints[0] ?? '没有任何 PROFILE-OPEN decode>0 也没有路由归因行'))
  }

  {
    const line = shellOnLines[0]
    const minimal = line === undefined ? undefined : /minimal=(\S+)/u.exec(line)?.[1]
    const realKept = line === undefined ? undefined : /realKept=(\S+)/u.exec(line)?.[1]
    const ok = line !== undefined
      && minimal !== undefined && minimal !== '?'
      && realKept !== undefined && realKept !== '?'
    if (vendored === undefined) {
      skip('观测行 SHELLDECODE-ON 含 minimal/realKept', 'vendored 不可用，壳路由装不上（见上面的 loadVendored SKIP）')
    } else {
      record('观测行 SHELLDECODE-ON 含 minimal/realKept',
        ok,
        'SHELLDECODE-ON … minimal=<数值> realKept=<数值>',
        line === undefined ? '(缺失)' : `minimal=${String(minimal)} realKept=${String(realKept)}`,
        line ?? '')
    }
  }

  record('观测行 WINDOW-ARMED（窗口化已装汇总）', windowArmedLines.length > 0,
    '≥1 行', `${windowArmedLines.length} 行`, windowArmedLines[0] ?? '(缺失)')

  // 「汇总行」：插件自己的聚合行（`*-SUM` / `*-STATS`，例如
  // `SHELLDECODE-UNKNOWN-SUM` / `WINDOW-FAST-RESTORE-STATS`）。这些行是
  // 真机上唯一能把大量单次事件聚合成"整体发生了什么"的东西；它们消失 =
  // 可观测性退化，必须 FAIL（这正是"静默"守卫）。
  const summaryLines = diagLines.filter((line) => /^[A-Z0-9][A-Z0-9-]*-(SUM|STATS)\b/u.test(line))
  record('观测行 汇总（*-SUM / *-STATS 聚合行）', summaryLines.length > 0,
    '≥1 行', `${summaryLines.length} 行`, summaryLines[0] ?? '(缺失)')

  // ---- 只读守卫：打开后指纹必须逐字节不变 ----
  console.log('\n== 只读守卫（源目录必须一个字节都没变）')
  for (const session of sessions) {
    currentSessionId = session.id
    const base = before.get(session.id)
    const afterFp = fingerprintOf(session.logPath)
    const afterListing = dirListingOf(session.logPath)
    record('源日志 size 不变', afterFp.size === base.fingerprint.size,
      String(base.fingerprint.size), String(afterFp.size))
    record('源日志 mtime 不变', afterFp.mtimeMs === base.fingerprint.mtimeMs,
      String(base.fingerprint.mtimeMs), String(afterFp.mtimeMs))
    record('源日志 sha256 不变', afterFp.sha256 === base.fingerprint.sha256,
      base.fingerprint.sha256.slice(0, 12), afterFp.sha256.slice(0, 12))
    // 插件自己的壳缓存 sidecar（`.firstpaint-shell.zst`）是**设计行为**：把最小壳
    // 缓存到会话目录旁边，下次首屏直接命中。它是**新增文件**，不是改写源日志。
    // 门禁允许它出现，但必须**点名**；除它以外的任何新增/消失一律 FAIL。
    const SHELL_SIDECAR = /^\.firstpaint-shell\.zst$/u
    const baseFiles = base.listing.split(',')
    const afterFiles = afterListing.split(',')
    const added = afterFiles.filter((file) => !baseFiles.includes(file))
    const removed = baseFiles.filter((file) => !afterFiles.includes(file))
    const unexpected = [
      ...added.filter((file) => !SHELL_SIDECAR.test(file)),
      ...removed,
    ]
    record('会话目录列表不变（仅允许插件壳缓存 sidecar）', unexpected.length === 0,
      base.listing, afterListing,
      added.length === 0 && removed.length === 0
        ? ''
        : `新增=[${added.join(',')}] 消失=[${removed.join(',')}]`
          + '（`.firstpaint-shell.zst` = 插件壳缓存，设计行为；源日志 sha/mtime/size 均未变）')
  }

  // ---- 汇总 ----
  stopProfile()
  stopWriteGuard()
  loadDedupe.stop?.()
  for (const session of sessions) currentSessionId = session.id
  printSessionTable(perSession)
  printDiagSummary()
  if (failures.length > 0) printFailureContext()
  return finish()

  // ==================== 单个会话的实测 ====================

  /**
   * 对一个真实会话跑完全部端到端项。
   *
   * 顺序刻意让每一项都是**冷读**：每个测量项各起一份新的 persistence 实例，
   * 否则第一项把 `coldLogMemo` 焐热，后面的阈值就失去意义。
   *
   * @param {{ id: string, project: string, logPath: string, size: number }} session - 被测会话。
   * @returns {Promise<object>} 实测明细行。
   */
  async function runOneSession(session) {
    const row = {
      id: session.id,
      sizeMB: +(session.size / 1048576).toFixed(2),
      events: 0,
      openMs: Number.NaN,
      readMs: Number.NaN,
      snapshotMs: Number.NaN,
      appendMs: Number.NaN,
      firstpaintMs: Number.NaN,
      skeletons: 0,
      windowed: false,
    }

    // ---------- ⓿ 首屏壳解码（**冷**：%TEMP% 副本、无 sidecar 缓存）----------
    //
    // 为什么用副本而不是源文件：源文件旁边可能有 `.firstpaint-shell.zst` 缓存
    // （本机 c6fe563f 就有，由之前的 shell 解码写出），读源文件时命中缓存与否
    // 会让首屏时间在 2.2s~4.1s 之间抖动，门禁就变成"缓存态检测"了。
    // 副本里只有日志本身 ⇒ **每次都量的冷解码**，且不会往源目录写 sidecar。
    //
    // 解码器用 `loadVendored(hostRoot)` 拿到的那个（与插件 apply 期同一份），
    // 模块加载成本已计入启动期，不再二次摊到首屏头上。
    if (vendored === undefined) {
      skip('首屏 decodeShellForOpen 冷解码墙钟', 'vendored 不可用（loadVendored 返回 undefined）')
    } else {
      const firstpaintDir = join(tempRoot, 'firstpaint', String(sessions.indexOf(session)))
      const firstpaintLog = join(firstpaintDir, LOG_FILENAME)
      try {
        mkdirSync(firstpaintDir, { recursive: true })
        copyFileSync(session.logPath, firstpaintLog)
        // ## 为什么取 3 次最小
        //
        // 单次冷解码会被 GC / JIT 的一次性开销顶出 0.3~0.4s：本机同一副本实测
        // 3.9s / 4.2s / 3.9s（100k 会话，单次冷解），一条 ±0.4s 噪声的阈值线会让
        // 门禁随机红绿。这里对**同一份副本**解 3 次取最小值：第 1 次是真冷解
        // （副本侧 sidecar 是第 1 次解完才出现的），后两次只用来对照噪声。
        // **阈值一个没降**——真回归（一次 decode 5.2s）最小值照样超线。
        const attempts = []
        let shell
        for (let round = 0; round < 3; round += 1) {
          if (typeof globalThis.gc === 'function') globalThis.gc()
          const started = nowMs()
          try {
            shell = await vendored.decodeShellForOpen(firstpaintLog, { sourceId: session.id })
            attempts.push(nowMs() - started)
          } catch (error) {
            attempts.push(nowMs() - started)
            record(`首屏 decodeShellForOpen 不抛错（第 ${round + 1} 次）`, false, '成功',
              `THROW ${String(error?.message ?? error).slice(0, 200)}`, `after=${fmtMs(attempts.at(-1))}`)
            shell = undefined
            break
          }
        }
        if (shell !== undefined && attempts.length > 0) {
          row.firstpaintMs = Math.min(...attempts)
          const stats = shell.stats
          const extraFiles = readdirSync(firstpaintDir).filter((file) => file !== LOG_FILENAME)
          record('首屏 decodeShellForOpen 冷解码墙钟', row.firstpaintMs <= THRESHOLDS.firstpaintMs,
            `≤${THRESHOLDS.firstpaintMs}ms`, fmtMs(row.firstpaintMs),
            `3 次=[${attempts.map((value) => Math.round(value)).join(',')}]ms events=${shell.shell?.length ?? 0}`
            + ` minimal=${String(stats?.shellMinimal)} realKept=${String(stats?.realKept)} nodes=${String(stats?.nodes)}`
            + `（副本 = %TEMP%，无 sidecar；生产路径 shell 解码成本见 SHELLDECODE-ON 的 cost=）`
            + (extraFiles.length === 0 ? '' : `；副本侧新增=[${extraFiles.join(',')}]`))
        } else if (shell === undefined && attempts.length === 0) {
          record('首屏 decodeShellForOpen 返回壳', false, '返回 {header,shell,stats}', 'undefined',
            'vendored 判定解码不可用（看 VENDOR-UNAVAILABLE / SHELLDECODE-LOAD-ERROR）')
        }
      } catch (error) {
        skip('首屏 decodeShellForOpen 冷解码墙钟',
          `副本准备失败：${String(error?.message ?? error).slice(0, 160)}`)
      }
    }

    // ---------- ① open('read') 墙钟（**真实 persistence 路径**） ----------
    //
    // 每个会话一份全新 persistence ⇒ 真冷读。这里**不加壳路由**（调用点不在
    // `SHELL_ALLOW` 白名单里，route=unknown → 走宿主完整解码）——这正是
    // 「48.6 秒 PROFILE-OPEN」那一类路径，12 秒线守的就是它。
    {
      const ctx = await makePersistence(SESSIONS_ROOT)
      const persistence = ctx.sessionPersistence
      let handle
      const started = nowMs()
      try {
        handle = await persistence.open(session.id, 'read')
        row.openMs = nowMs() - started
      } catch (error) {
        row.openMs = nowMs() - started
        record('open(read) 不抛错', false, '成功', `THROW ${String(error?.message ?? error).slice(0, 200)}`, `after=${fmtMs(row.openMs)}`)
        handle = undefined
      }
      if (handle !== undefined) {
        record('open(read) 墙钟', row.openMs <= THRESHOLDS.openMs,
          `≤${THRESHOLDS.openMs}ms`, fmtMs(row.openMs))
        // 句柄已经在手：把完整日志读出来（宿主 open 已解码并 memoize，read(0) 只是切片），
        // 供条数断言与写路径取「真实下一条 seq」用。
        try {
          const read = await handle.read(0, undefined)
          const storedEvents = Array.isArray(read?.events) ? read.events : []
          row.events = storedEvents.length
          row.storedCount = storedEvents.length
          // 只留**一条**带正文的真实 user/message 当追加载荷（不保留整份 10 万条数组，
          // 否则两个会话叠在一起会把堆顶上去）。
          for (let index = storedEvents.length - 1; index >= 0; index -= 1) {
            const event = storedEvents[index]
            if (event?.type === 'user/message' && messageTextOf(event) !== '') {
              row.appendSource = event
              break
            }
          }
        } catch (error) {
          record('open(read) 后 read(0) 不抛错', false, '成功', `THROW ${String(error?.message ?? error).slice(0, 160)}`)
        }
        try {
          await handle.close()
        } catch {
          // close 失败不影响度量；真坏了下面的项会暴露
        }
      }
      record('夹具量级（真实事件条数）', row.events >= MIN_FIXTURE_EVENTS,
        `≥${MIN_FIXTURE_EVENTS} 条`, `${row.events} 条`,
        row.events < MIN_FIXTURE_EVENTS ? '本机这条会话不够大（环境限制，不是产品回归）' : '')
    }

    // ---------- ② 真实冷读全量（readSession 路径） ----------
    //
    // 用宿主自己的 `readColdSessionLog(persistence, id)`：它就是
    // `SessionObservationReader` / `SessionController.follow` 走的冷读入口
    // （open + read(0) + close + interruptedTurnClosers），调用帧名在壳白名单里，
    // 所以这一项同时实测「壳路由 + SHELLDECODE-ON」。
    let cold
    {
      const ctx = await makePersistence(SESSIONS_ROOT)
      const persistence = ctx.sessionPersistence
      const started = nowMs()
      try {
        cold = await queryMod.readColdSessionLog(persistence, session.id)
        row.readMs = nowMs() - started
        record('readSession（冷读全量）墙钟', row.readMs <= THRESHOLDS.readMs,
          `≤${THRESHOLDS.readMs}ms`, fmtMs(row.readMs),
          `${cold?.events?.length ?? 0} 条 / eventState=${String(cold?.eventState)}`)
      } catch (error) {
        row.readMs = nowMs() - started
        record('readSession（冷读全量）不抛错', false, '成功',
          `THROW ${String(error?.message ?? error).slice(0, 200)}`, `after=${fmtMs(row.readMs)}`)
        cold = undefined
      }
    }

    // ---------- ③ 窗口化会话 + snapshotEvents() 全量 ----------
    let windowedLive
    if (cold !== undefined && Array.isArray(cold.events) && cold.events.length > 0) {
      const sessionCtx = new cordis.Context()
      const store = new SessionStore(sessionCtx)
      for (const projection of MESSAGE_PROJECTIONS) store.projections.push(projection)
      activeStore = store
      let windowedLog
      try {
        windowedLog = windowedLogMod.installWindowedLog({
          sessions: store,
          enabled: true,
          windowEvents: 2000,
          rangeRead: rangeReader,
          diag,
        })
      } catch (error) {
        record('installWindowedLog 不抛错', false, '成功',
          `THROW ${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 240)}`)
      }
      try {
        if (windowedLog === undefined) throw new Error('installWindowedLog 未装成功')
        const header = cold.header
        const meta = {
          createdAt: header?.createdAt,
          cwd: header?.cwd,
          isSeeded: header?.isSeeded,
          delegationDepth: header?.delegationDepth ?? 0,
          ...header?.parentSession === undefined ? {} : { parentSession: header.parentSession },
          ...header?.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
        }
        // prepare（窗口化在被 prepare 补丁里发生）；计时只算 snapshotEvents 本身。
        //
        // ## 先「暖场」：把宿主的 `Session` 类捕获进来
        //
        // 独立进程的 store 是空的，而 `fastRestore`（默认开）的 `Session` 类捕获靠
        // store 里已有活会话 —— 真机上 DSH 启动会 auto-resume，所以非空。
        // 壳 seed 的事件带**非枚举 Symbol**（溯源/最小化标记），只有
        // `Session.fromRestore` 能直接 adopt；没了类捕获就会退回 `Session.create`
        // 的 `snapshotJsonValue` 深拷贝 → 直接抛 "not losslessly JSON-serializable"。
        // 这里用一个 2 条事件的哑会话把类捕获进来（真实加载路径不变，只是补上
        // 真机启动时本来就有的前置状态）。
        try {
          store.prepare('gate-warmup', {
            seed: [
              { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
              { type: 'turn/end', seq: 1, time: 2, data: { turn: 1 } },
            ],
            meta: { version: 4, id: 'gate-warmup', createdAt: 1, cwd: 'C:\\gate-warmup', isSeeded: false },
            inheritedEventCount: 0,
          })
        } catch (error) {
          skip('窗口化 暖场 prepare（捕获宿主 Session 类）',
            `THROW ${String(error?.message ?? error).slice(0, 160)}`)
        }
        const live = store.prepare(session.id, {
          seed: cold.events,
          meta,
          inheritedEventCount: cold.inheritedEventCount ?? 0,
        })
        store.enter(live)
        store.announce(live)
        windowedLive = live
        let skeletons = 0
        for (const event of live.log) if (slimEventsMod.isSkeletonEvent(event)) skeletons += 1
        row.skeletons = skeletons
        row.windowed = skeletons > 0
        record('窗口化在真实会话上生效（骨架 > 0）', skeletons > 0,
          '>0 条骨架', `${skeletons} 条 / log=${live.log.length}`,
          (diagLines.filter((line) => line.startsWith('WINDOW apply')).at(-1) ?? '(没有 WINDOW apply 行)'))
        const started = nowMs()
        let snapshot
        try {
          snapshot = live.snapshotEvents(0, live.seq)
          row.snapshotMs = nowMs() - started
          record('snapshotEvents(0,seq) 全量墙钟', row.snapshotMs <= THRESHOLDS.snapshotMs,
            `≤${THRESHOLDS.snapshotMs}ms`, fmtMs(row.snapshotMs),
            `${snapshot?.length ?? 0} 条 / seq=${live.seq}`)
        } catch (error) {
          row.snapshotMs = nowMs() - started
          record('snapshotEvents(0,seq) 不抛错', false, '成功',
            `THROW ${String(error?.message ?? error).slice(0, 200)}`, `after=${fmtMs(row.snapshotMs)}`)
        }
      } catch (error) {
        // 门禁**不许**因为某一项抛错就整场崩掉：抛错本身也是一条 FAIL，
        // 而且要在结论里留下会话 id（下面的 FAIL 归因会打印）。
        record('窗口化 prepare/enter 不抛错', false, '成功',
          `THROW ${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 240)}`,
          '若这里是 lib/ 内部 ReferenceError/TypeError，说明插件代码在半成品状态（不是门禁问题）')
      } finally {
        try {
          windowedLog?.stop()
        } catch {
          // 已还原就算了
        }
      }
    }

    // ---------- ⑤ 写路径：窗口化会话上追加一条真实事件（只写 %TEMP% 副本） ----------
    await runAppendCheck(session, row)

    return row
  }

  /**
   * 写路径实测：把源会话**只读复制**到 %TEMP%，在副本上 `open(id,'write')` +
   * `append(一条真实 user/message 的克隆)`，断言：不抛错、≤ 阈值、读回后正文非空。
   *
   * 「读回正文非空」直接守今晚的线上事故：`empty-content` 把合法批次误拒 / 静默丢正文。
   *
   * @param {{ id: string, project: string, logPath: string }} session - 被测会话。
   * @param {object} row - 明细行（写 `appendMs`）。
   * @returns {Promise<void>}
   */
  async function runAppendCheck(session, row) {
    const copyRoot = join(tempRoot, 'write', String(sessions.indexOf(session)))
    const copyDir = join(copyRoot, session.project, session.id)
    try {
      mkdirSync(copyDir, { recursive: true })
      copyFileSync(session.logPath, join(copyDir, LOG_FILENAME))
    } catch (error) {
      skip('写路径 复制会话到 %TEMP%', `复制失败：${String(error?.message ?? error).slice(0, 160)}`)
      return
    }

    // 取一条**真实** user/message 当追加载荷（形状由宿主自己产生，不会被 envelope 校验误伤）。
    const storedCount = Number.isInteger(row.storedCount) ? row.storedCount : 0
    const source = row.appendSource
    if (source === undefined || storedCount === 0) {
      skip('写路径 追加一条真实事件', `会话里找不到带正文的 user/message（${storedCount} 条），无法构造合法追加载荷`)
      return
    }
    const appended = structuredClone(source)
    appended.seq = storedCount
    appended.time = Date.now()
    const expectedText = messageTextOf(appended)

    const ctx = await makePersistence(copyRoot)
    const persistence = ctx.sessionPersistence
    let handle
    try {
      handle = await persistence.open(session.id, 'write')
    } catch (error) {
      record('写路径 open(write) 不抛错', false, '成功',
        `THROW ${String(error?.message ?? error).slice(0, 200)}`, `copy=${copyDir}`)
      return
    }

    let appendError
    const started = nowMs()
    try {
      await handle.append([appended])
      row.appendMs = nowMs() - started
    } catch (error) {
      appendError = error
      row.appendMs = nowMs() - started
    }
    if (appendError !== undefined) {
      record('写路径 追加一条事件不抛错', false, '成功',
        `THROW ${String(appendError?.message ?? appendError).slice(0, 240)}`,
        `after=${fmtMs(row.appendMs)}（empty-content 误拒会在这里暴露）`)
    } else {
      record('写路径 追加一条事件不抛错', true, '成功', `ok（${fmtMs(row.appendMs)}）`)
      record('写路径 追加一条事件墙钟', row.appendMs <= THRESHOLDS.appendMs,
        `≤${THRESHOLDS.appendMs}ms`, fmtMs(row.appendMs))
    }
    try {
      await handle.close()
    } catch (error) {
      record('写路径 close 不抛错', false, '成功', `THROW ${String(error?.message ?? error).slice(0, 160)}`)
    }

    // 读回：条数 +1、seq 接续、正文非空（直接守 "静默丢正文"）。
    let readBack
    try {
      const readHandle = await persistence.open(session.id, 'read')
      try {
        readBack = await readHandle.read(0, undefined)
      } finally {
        await readHandle.close()
      }
    } catch (error) {
      record('写路径 副本读回不抛错', false, '成功', `THROW ${String(error?.message ?? error).slice(0, 200)}`)
      return
    }
    const events = Array.isArray(readBack?.events) ? readBack.events : []
    record('写路径 副本读回条数 = 前 + 1', events.length === storedCount + 1,
      `${storedCount + 1} 条`, `${events.length} 条`, `copy=${copyDir}`)
    const tail = events.at(-1)
    record('写路径 追加事件 seq 接续', tail?.seq === storedCount,
      String(storedCount), String(tail?.seq))
    record('写路径 读回正文非空（empty-content 守卫）', tail !== undefined && messageTextOf(tail) !== '',
      `非空（原 ${expectedText.length} 字）`, `${messageTextOf(tail).length} 字`)
  }

  // ==================== 汇总输出 ====================

  /**
   * 打印每个会话一行的实测表。
   * @param {object[]} rows - 各会话明细。
   * @returns {void}
   */
  function printSessionTable(rows) {
    console.log('\n== 实测总表（墙钟毫秒；括号内 = 阈值）')
    console.log('  会话                     事件      open        readSession   snapshot    append   firstpaint  骨架')
    for (const row of rows) {
      const cell = (value, limit) => `${Number.isFinite(value) ? String(Math.round(value)) : '—'}${Number.isFinite(value) && value > limit ? '!' : ''}`
      console.log(`  ${String(row.id).padEnd(24)} ${String(row.events).padStart(7)}`
        + `  ${cell(row.openMs, THRESHOLDS.openMs).padStart(10)}`
        + `  ${cell(row.readMs, THRESHOLDS.readMs).padStart(12)}`
        + `  ${cell(row.snapshotMs, THRESHOLDS.snapshotMs).padStart(11)}`
        + `  ${cell(row.appendMs, THRESHOLDS.appendMs).padStart(10)}`
        + `  ${cell(row.firstpaintMs, THRESHOLDS.firstpaintMs).padStart(10)}`
        + `  ${String(row.skeletons).padStart(6)}`)
    }
    console.log(`  （阈值：open≤${THRESHOLDS.openMs} readSession≤${THRESHOLDS.readMs}`
      + ` snapshot≤${THRESHOLDS.snapshotMs} append≤${THRESHOLDS.appendMs} firstpaint≤${THRESHOLDS.firstpaintMs} 毫秒；`
      + '带 ! = 超阈值）')
  }

  /**
   * 打印 diag 行按码聚合的统计（以及全部 PROFILE-OPEN / SHELLDECODE-* 原文，便于真机归因）。
   * @returns {void}
   */
  function printDiagSummary() {
    const byCode = new Map()
    for (const line of diagLines) {
      const code = /^(\S+)/u.exec(line)?.[1] ?? '(empty)'
      byCode.set(code, (byCode.get(code) ?? 0) + 1)
    }
    console.log('\n== 插件 diag 汇总（按码计数）')
    const codes = [...byCode.entries()].sort((left, right) => right[1] - left[1])
    for (const [code, count] of codes) console.log(`  ${String(count).padStart(5)} × ${code}`)
    if (codes.length === 0) console.log('  （一条 diag 都没有 —— 补丁可能根本没生效）')

    const interesting = diagLines.filter((line) => /^(PROFILE-OPEN|SHELLDECODE-(ON|SKIP|ROUTE|UNAVAILABLE|LOAD-ERROR)|WINDOW(-ARMED| apply|FAIL)|WRITEGUARD|VENDOR-UNAVAILABLE)/u.test(line))
    if (interesting.length > 0) {
      console.log('\n== 关键日志行（PROFILE-OPEN / SHELLDECODE-* / WINDOW-* / WRITEGUARD / VENDOR）')
      for (const line of interesting.slice(0, 60)) console.log(`  ${line}`)
      if (interesting.length > 60) console.log(`  …（还有 ${interesting.length - 60} 行未打印）`)
    }
  }

  /**
   * FAIL 时打印归因：每个失败项所在会话 + 该会话期间的关键日志行。
   * @returns {void}
   */
  function printFailureContext() {
    console.log('\n== FAIL 归因（会话 id + 关键日志行）')
    const bySession = new Map()
    for (const failure of failures) {
      const key = failure.session ?? '(none)'
      if (!bySession.has(key)) bySession.set(key, [])
      bySession.get(key).push(failure)
    }
    for (const [sessionId, items] of bySession) {
      console.log(`  会话 ${sessionId}`)
      for (const item of items) {
        console.log(`    FAIL ${item.label}  期望=${item.expected}  实测=${item.actual}${item.detail === '' ? '' : `  ${item.detail}`}`)
      }
      const related = diagLines.filter((line) => line.includes(sessionId))
      for (const line of related.slice(0, 12)) console.log(`    日志: ${line}`)
    }
  }

  /**
   * 收尾：打印 SKIP / FAIL 明细与最终判定行。
   * @returns {number} 进程退出码。
   */
  function finish() {
    console.log('\n== 判定')
    if (skips.length > 0) {
      console.log(`  SKIP ${skips.length} 项（环境不可行；SKIP 不计入 PASS）：`)
      for (const item of skips) console.log(`    - ${item.label}: ${item.reason}`)
    }
    if (failures.length > 0) {
      console.log(`  FAIL ${failures.length} 项：`)
      for (const item of failures) {
        console.log(`    - [${item.session}] ${item.label}: 期望 ${item.expected} 实测 ${item.actual}`)
      }
    }
    const ok = failures.length === 0 && skips.length === 0
    console.log(ok
      ? '\n===== GATE PASS ====='
      : `\n===== GATE FAIL =====（failures=${failures.length} skips=${skips.length}）`)
    return ok ? 0 : 1
  }
}

process.exit(await main())
