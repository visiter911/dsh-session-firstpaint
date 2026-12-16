/**
 * VENDORED FORK: 复制自 `@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js`（3,650 行附近）。
 *
 * ## 为什么复制
 * `SessionLogScanner` / `consumeEventLine` / `readZstdPrefix` / `NodePrivateZstdFrameDecoder`
 * 全是模块私有，插件无法 hook；而这条私有解码路径比插件自建（公开 API 逐帧 `zstdDecompressSync`）
 * 快 1.5~2 倍（实测 5.3 s vs 7.7 s / 48,544 帧）。复制过来即可复用。
 *
 * ## 用法约束
 * - **仅用于 open 路径的解码加速**（壳 seed + sidecar）。
 * - 宿主原模块行为不变、原文件不改。
 * - 本副本对原有逻辑**只新增、不修改**（便于将来随宿主升级对照）。
 *
 * ## 导入说明
 * 原文件的裸模块名（`@deepseek-ai/...`）在插件包里无法解析；发布前需要改成宿主绝对路径
 * 或由 `index.js` 注入解析器。当前原型通过运行时重写 specifier 的方式加载。
 */
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { readdirSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, toNamespacedPath } from "node:path";
import { performance } from "node:perf_hooks";
import { scheduler } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import { constants, createZstdCompress, createZstdDecompress, zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from "node:zlib";
import { isDeepStrictEqual, promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { constants as constants$1 } from "node:buffer";
import { Worker } from "node:worker_threads";
import { Readable, pipeline } from "node:stream";

/**
 * vendor 侧没有 `diag` 通道：把**可诊断**的信息攒到 `globalThis`，由
 * `lib/profile.js#flushVendorWarnings` 打成日志（同一个 key，见 profile.js:566-572）。
 *
 * @param {string} line - 单行告警（**必须**带可 grep 的前缀）。
 */
function vendorWarn(line) {
  try {
    const key = Symbol.for('dsh.sessionFirstpaint.vendorWarnings')
    const list = globalThis[key] ?? (globalThis[key] = [])
    list.push(String(line))
  } catch { /* 告警通道本身失败不影响主流程 */ }
}

/**
 * 畸形头计数器（进程内；**两个原因分开计，不合并**）。
 *
 * 「畸形头当无会话」是宿主 `list()`/`stat()` 的容错契约（改抛会让一个坏会话拖垮整份列表），
 * 但它必须是**可观测**的：每次命中都会 +1 并打一条 `SFP-VENDOR-HEADER-MALFORMED` 日志。
 *
 * 两个原因码（一个码 = 一个原因，无位移别名）：
 * | reason | 触发 | 计数 |
 * |---|---|---|
 * | `json`   | 头部行 JSON 解析失败（JSON 损坏） | `json` |
 * | `status` | JSON 合法但 format catalog 判定 `status="malformed"`（格式不符） | `status` |
 *
 * 计数出口见 `decodeMinimalStream` 的 `stats.malformedHeader*`。
 */
const vendorHeaderMalformed = { status: 0, json: 0 }
/**
 * 本副本新增的「不再持整份」计数（可 grep、可进 stats 出口）。
 * - `liveBufferOverflowPaused`：活事件缓冲触到硬上限、拒绝新事件的次数（fail-closed）。
 * - `shellCacheChunked`：壳缓存**逐条 JSONL 流式**压缩的次数（不再整份 JSON.stringify）。
 * - `shellCacheBypassed`：写缓存前主动跳过（不缓存，fail-open + 码）的次数。
 * - `shellCacheRecoveredTruncated`：崩溃窗口后按 header 已提交边界**截回**未提交尾部字节的次数。
 *   计数死账修复：此前只自增，没有 stats 出口/清零；现由 {@link vendorNoFullStats} 暴露、
 *   {@link resetVendorNoFullStats} 清零（缓存行为不变）。
 */
let liveBufferOverflowPaused = 0
let shellCacheChunked = 0
let shellCacheBypassed = 0
let shellCacheLiveWrites = 0
let shellCacheRecoveredTruncated = 0
/**
 * 活事件缓冲的**硬上限**（条）。live 事件由宿主逐条 `enqueueLive` 进入，200ms 批量落盘；
 * 写盘持续失败时旧实现会无限 `push`（无 backpressure）。超限时先尝试即时排水，
 * 仍满则**拒绝新事件并抛唯一码**（fail-closed：丢数据不可接受，静默增长更不可接受）。
 */
const LIVE_BUFFER_MAX_EVENTS = 2048
const LIVE_BUFFER_FULL_CODE = 'SFP-VENDOR-LIVE-BUFFER-FULL'

/**
 * 记录一次「畸形头 ≡ 无会话」：计数 + `[<SHIFT>]` 日志（`[<SHIFT>]` = 与宿主默认行为的位移点：
 * 宿主静默跳过，本副本额外留痕）。
 *
 * `list()` / `listArtifacts()` 路径**不知道**会话 id（只拿到路径），所以 `expectedId`
 * 可能为 `undefined`：此时用会话目录名作为真实 id（目录名 = `encodeSegment(id)`，
 * 普通 id 与自身相同），不编造占位符。
 *
 * @param {unknown} expectedId - 期望的会话 id（`readGenerationHeader` 的 `expectedId`）。
 * @param {"json"|"status"} reason - 两个互不合并的原因码。
 * @param {string} at - 发生位置（本文件的函数名），进日志便于定位。
 * @param {string} sourcePath - 该 artifact 的绝对路径（现场字段，另用作 id 回退来源）。
 * @returns {void}
 */
function noteMalformedHeader(expectedId, reason, at, sourcePath) {
  if (reason === "json") vendorHeaderMalformed.json += 1
  else vendorHeaderMalformed.status += 1
  const cut = Math.max(String(sourcePath).lastIndexOf("/"), String(sourcePath).lastIndexOf("\\"))
  const id = expectedId === undefined ? basename(String(sourcePath).slice(0, cut)) : String(expectedId)
  vendorWarn(`[<SHIFT>] SFP-VENDOR-HEADER-MALFORMED id=${id} path=${String(sourcePath)} reason=${reason} at=lib/vendor/persistence-jsonl.js:${at}`)
}

/**
 * 「vendored 加速器在本机不可用」的**唯一**出口（返回 undefined，不 throw）。
 *
 * ## 为什么这里允许 undefined
 *
 * 判据是「回退 = 产出不完整或错误数据」。这里**没有数据**：宿主模块根缺失 /
 * 宿主依赖解析失败 / factory 初始化失败——加速的前置不满足，调用方（`index.js`）
 * 走宿主完整读是正确主路径，不是兜底。
 *
 * 但与旧版不同：**不再是静默 undefined**，原因与明细进 `vendorWarnings` 日志通道，
 * 现场第一眼就能看到 `VENDOR-UNAVAILABLE reason=…`。
 *
 * @param {string} reason - 机器可读原因（`host-root` | `require` | `factory` …）。
 * @param {string} [detail] - 人可读明细（错误文案/路径）。
 * @returns {undefined} 恒为 undefined（契约：调用方据此走宿主主路径）。
 */
function vendorUnavailable(reason, detail) {
  vendorWarn(`VENDOR-UNAVAILABLE reason=${reason}${detail === undefined ? '' : ` detail=${String(detail).slice(0, 240)}`}`)
  return undefined
}

// ============================================================
// ## 最小事件构造器（模块顶层：主线程与 worker **共用同一份实现**）
//
// 原先这些函数在 `loadVendored` 的 factory 闭包里，worker 无法复用（只能复制粘贴 →
// 必然分叉）。逐字节一致性是并行解码的硬红线，因此把它们整段提到模块作用域并 `export`;
// factory 内部仍直接引用同名绑定（ESM 作用域链），行为零变化。
// ============================================================

/**
 * 载荷类键：**只有**这些键的字符串可以清成 `''`。
 *
 * 逐个都经过审计：宿主/插件读它们时只当「内容」用，清空不改变任何语义；
 * 其余键（尤其 `arguments`/`objective`/`args`/`cwd`）清空会造成静默功能失效。
 */
const MIN_PAYLOAD_KEYS = new Set(['text', 'output', 'rawOutput', 'summary', 'reasoningText'])
/**
 * 流式增量数组：长度只被宿主 `expandAssistantStream` 用来**三组对齐**消费，
 * 三组（`texts`/`dt`/`args`）同时为零仍然自洽；保长度反而每条助手消息多花
 * ~20KB（实测 `texts` 最多 4,178 项、`dt` 4,177 项、`args` 3,608 项）。
 */
const MIN_STREAM_DELTA_ARRAY_KEYS = new Set(['texts', 'dt', 'args'])
/**
 * **整条 `data` 原样保留**的事件类型（不做任何最小化）。
 *
 * 这些事件的 `data` 是插件按「精确键 + 精确值」折叠出来的小快照，键少、值短，
 * 骨架化收益接近 0，但清错一个键就是静默功能消失（goal / 团队任务图 /
 * 子代理工具限制 / 待办 / 命令参数）。
 */
const MIN_FULL_DATA_TYPES = new Set([
  'goal/change', 'subagent/descriptor', 'subagent/catalog',
  'todo/write', 'command/run', 'command/done',
])
/** `team/*` 全家（`team/task`、`team/catalog`…）同样整条保真。 */
const MIN_FULL_DATA_PREFIXES = ['team/']
// ============================================================
// ## 壳事件溯源标记（写盘守卫的唯一判据）
//
// 「结构全保留」之后 `data` 永远有键，靠「data 为空」判骨架已经不成立
// （实测 0/100,975）。所以解码时给每个事件打**非枚举**标记：
//   - `shellRefilled` = 已补回真身（surface 节点 / keep 集）
//   - `shellMinimal`  = 仍是壳（载荷已清空）→ 写盘时必须回补
// 标记不进 JSON/序列化，也不改变任何宿主校验。
// ============================================================
const SHELL_REFILLED = Symbol.for('dsh.sessionFirstpaint.shellRefilled')
// 壳事件来源会话 id：create/fork 时回补必须读**源会话**，不能读目标 id（.107 v2mat-45 bug）。
const SHELL_SOURCE = Symbol.for('dsh.sessionFirstpaint.shellSourceId')
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
/** 给壳事件数组打标记：refill 过的保留 `shellRefilled`，其余打 `shellMinimal`。 */
/**
 * **克隆稳定指纹**：只取 `seq:type`（**不用 time**：壳事件的 time 可能被统一成 0）。
 *
 * 同一份壳无论 `slice` / `structuredClone` / `JSON` 往返，算出来必须一致——
 * 这是 create/fork 账本（target → 源会话）在克隆后仍能登记的唯一依据。
 *
 * 格式与 `lib/windowed-log.js` 的 `seedFingerprintOf` **必须完全相同**（两处是同一张表的读写方）。
 *
 * @param {readonly object[]} events - 壳事件数组。
 * @returns {string} 指纹串。
 */
/**
 * **克隆稳定指纹**：`事件数 | 首尾内容哈希 | 9 个采样点 seq:type`。
 *
 * ## 为什么必须带内容哈希（跨会话错源修复）
 *
 * 旧实现只有「事件数 + 9 个采样点 `seq:type`」：**fork 只继承前缀**时，两个会话
 * （源 fork 出的子会话 vs 另一条同形会话）极易算出相同指纹 → `provenanceTable`
 * 后来者覆盖前者 → create/fork 回补读到**错源会话**（数据正确性事故）。
 * 现在把首尾事件各 ~1KB 的内容哈希并入键；不同内容必然不同键。
 *
 * 格式变更：读取侧 `lib/windowed-log.js` 的 `seedFingerprintOf` **必须同步**
 * （见交付里的「读取侧需同步」行）。
 *
 * @param {readonly object[]} events - 壳事件数组。
 * @returns {string} 指纹串。
 */
function shellSeedFingerprint(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  const n = events.length
  const at = n <= 8
    ? Array.from({ length: n }, (_, i) => i)
    : [...new Set([0, 1, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 3, n - 2, n - 1])].sort((a, b) => a - b)
  const parts = []
  for (const i of at) {
    const e = events[i]
    parts.push(`${e?.seq ?? 'x'}:${e?.type ?? 'x'}`)
  }
  // 内容哈希：首尾事件各取 ~1KB（JSON 文本），不同内容 → 不同键（fork 前缀不再碰撞）。
  const contentSig = (event) => {
    try { return JSON.stringify(event).slice(0, 1024) } catch { return '' }
  }
  const digest = createHash('sha1')
    .update(contentSig(events[0]))
    .update('\u0000')
    .update(contentSig(events[n - 1]))
    .digest('hex')
    .slice(0, 16)
  return `${n}|${digest}|${parts.join(',')}`
}

/** 账本表（跨模块共享：windowed-log 读同一张表）。 */
function provenanceTable() {
  const key = Symbol.for('dsh.sessionFirstpaint.shellProvenanceFp')
  let table = globalThis[key]
  if (!(table instanceof Map)) { table = new Map(); globalThis[key] = table }
  return table
}

/** 账本表 LRU 上限（并发/长期运行时防止无界增长）。 */
const PROVENANCE_TABLE_MAX = 64

/**
 * 写一条指纹 → 源会话账目（**带上限 LRU**：超限淘汰最旧条目）。
 *
 * @param {string} fingerprint - {@link shellSeedFingerprint} 的返回值。
 * @param {string} sourceId - 源会话 id。
 * @returns {void}
 */
function rememberProvenance(fingerprint, sourceId) {
  if (typeof fingerprint !== 'string' || fingerprint === '') return
  if (typeof sourceId !== 'string' || sourceId === '') return
  const table = provenanceTable()
  // 重插到队尾（Map 迭代序 = 插入序，删了再插即 LRU 语义）。
  table.delete(fingerprint)
  table.set(fingerprint, sourceId)
  while (table.size > PROVENANCE_TABLE_MAX) {
    const oldest = table.keys().next()
    if (oldest.done === true) break
    table.delete(oldest.value)
  }
}

/**
 * 读指纹账目。
 *
 * @param {string} fingerprint - 指纹串。
 * @returns {string | undefined} 源会话 id。
 */
function provenanceSourceOf(fingerprint) {
  if (typeof fingerprint !== 'string' || fingerprint === '') return undefined
  return provenanceTable().get(fingerprint)
}

/**
 * 打一个非枚举标记。
 *
 * - 冻结/不可扩展事件（`Object.isFrozen` / `!isExtensible`）→ **返回 false**，不抛
 *   （C#3：批量打标遇到冻结事件不该中断整批；失败由调用方计数 `markShellFailures`）。
 * - 其它失败（极端 defineProperty 拒绝）→ 仍抛（打不上 = 壳语义不可信）。
 *
 * @param {object} event - 目标事件。
 * @param {symbol} symbol - 标记 Symbol。
 * @param {unknown} value - 标记值。
 * @returns {boolean} 是否打上。
 */
function markShellEvent(event, symbol, value) {
  if (event === null || typeof event !== 'object') return false
  if (Object.isFrozen(event) || Object.isExtensible(event) === false) return false
  try {
    Object.defineProperty(event, symbol, { value, enumerable: false, configurable: true })
    return true
  } catch (error) {
    throw new Error(
      `shell mark failed (${String(Symbol.keyFor(symbol) ?? symbol.description ?? 'symbol')}):`
      + ` ${String(error?.message ?? error).slice(0, 120)}`,
    )
  }
}

/**
 * 给壳事件打标记：refill 过的 `shellRefilled`，其余 `shellMinimal`。
 *
 * ## 旧缺陷 #6：打标失败曾静默跳过
 *
 * 冻结事件打不上标的后果是**写盘守卫认不出骨架**（把壳体当正文写盘），所以
 * 这里改成一失败就抛 → 上层回落宿主完整实现。
 *
 * @param {object[]} shell - 壳事件数组。
 * @param {string} [sourceId] - 源会话 id（create/fork 回补用）。
 * @returns {{refilled: number, minimal: number}}
 */
// ============================================================
// ## 「真壳」判据（`SHELL_MINIMAL` 的唯一依据）
//
// **镜像** `lib/packed-shell.js#assertNoPayload`（同一套键表；两处必须同步改）：
// - `FORBIDDEN_SHELL_KEYS` 里任何键出现（任意深度）→ 命中（有 payload）；
// - `content` / `stream` 只允许 `[]`，非空即命中；
// - 返回命中的路径串，`null` 表示「载荷已清空」= **真壳**。
//
// 为什么需要它：旧实现把「不是 refilled」当成「是壳」，于是 60,808 条带 schema 级
// payload 的事件（`tool/call` 的 `arguments`、`assistant/message` 的非空 `content` …，
// 这些键是封雷③ 要求保真的）被误标 `shellMinimal`，写盘路径会当成「需要回补」。
// ============================================================
/**
 * 壳里**绝对不允许**出现的 payload 键。
 *
 * ## ⚠ 必须与 `lib/packed-shell.js` 的 `FORBIDDEN_SHELL_KEYS` 逐项一致
 *
 * 2026-12-10 P0：内存侧（packed-shell）已把 `arguments` / `targets` **移出**本表
 * （`arguments` 改为「只允许字符串」、`targets` 由 `image/offload` 专用结构校验），
 * 而写盘侧这里还留着旧表 → 带 `arguments` 的壳被判成「有 payload = 真身」→
 * 不打 `shellMinimal` → `rehydrateForWrite` 不回补 → **清掉的字段永久落盘丢失**。
 * 启动期自检见 {@link checkShellKeyTableSync}。
 */
const FORBIDDEN_SHELL_KEYS = Object.freeze([
  'header', 'persona', 'todos', 'inserted', 'shadowedSeqs',
])
/** 只能是**空数组**的键（正文 / 流）。 */
const EMPTY_ONLY_SHELL_KEYS = Object.freeze(['content', 'stream'])
/** `image/offload.targets` 单条目标允许的键（结构 id/序号，**不含正文**）。 */
const OFFLOAD_TARGET_KEYS = Object.freeze(['seq', 'imageIndexes'])
/** 目标数组 / 索引数组上限（超限即视为不可壳化）。 */
const OFFLOAD_TARGETS_LIMIT = 1024
const OFFLOAD_INDEXES_LIMIT = 1024
/**
 * `arguments` 保留内容的**白名单工具**（与 `lib/packed-shell.js:771` 同表）。
 *
 * 2026-12-10 同步：`packed-shell` 把白名单收窄到两个**交互型**工具——它们的参数小、
 * 且 UI 需要读（`ask_user_question` / `propose_action`）；`write_file`/`edit` 的
 * `arguments` 可能包含整份文件（MB 级），不保留。两处表必须逐字一致，
 * `checkShellKeyTableSync()` 会在失配时打 `SFP-SHELL-KEYTABLE-DESYNC`。
 */
const ARGS_KEPT_TOOL_NAMES = Object.freeze(['ask_user_question', 'propose_action'])

/**
 * `targets` 的**结构校验**（与 `lib/packed-shell.js#isStructuralTargets` 同口径）。
 *
 * @param {unknown} value - 候选 `data.targets`。
 * @returns {boolean} true = 宿主可投影的纯结构目标数组。
 */
function isStructuralTargets(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > OFFLOAD_TARGETS_LIMIT) return false
  const seen = new Set()
  for (const target of value) {
    if (target === null || typeof target !== 'object' || Array.isArray(target)) return false
    const keys = Object.keys(target)
    if (keys.length !== 2) return false
    for (const key of keys) if (!OFFLOAD_TARGET_KEYS.includes(key)) return false
    const seq = target.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return false
    if (seen.has(seq)) return false
    seen.add(seq)
    const indexes = target.imageIndexes
    if (!Array.isArray(indexes) || indexes.length === 0 || indexes.length > OFFLOAD_INDEXES_LIMIT) return false
    for (let i = 0; i < indexes.length; i += 1) {
      const index = indexes[i]
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return false
      if (i > 0 && index <= indexes[i - 1]) return false
    }
  }
  return true
}

/**
 * 判断一个（已最小化的）事件是否仍带 payload（写盘侧判据）。
 *
 * 与 `lib/packed-shell.js#assertNoPayload` 的**形状判定**逐条对齐（缺 boundary 参数：
 * 写盘侧 `refilled` 已覆盖 surface 真身，剩余非 refilled 即为壳）：
 * - `FORBIDDEN_SHELL_KEYS` 命中即 payload；
 * - `arguments` **只允许字符串**（对象/数组 = payload）；
 * - `content` / `stream` 只允许 `[]`；
 * - `image/offload` 的 `data` **恰一个键 `targets`** 且必须是结构数组。
 *
 * @param {object} event - 待判事件（读 `event.data`）。
 * @returns {string | null} 命中路径；`null` = 载荷已清空（真壳）。
 */
function shellPayloadPathOf(event) {
  if (event === null || typeof event !== 'object') return 'event'
  // 有损标记优先：minimalEvent 在确实清过内容时打了 SHELL_MINIMAL，
  // 这类产物**就是壳**（写盘必须回补），不许再按 data 形状判成「有 payload 的真身」。
  if (event[SHELL_MINIMAL] === true) return null
  if (event.type === 'image/offload') {
    const data = event.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return 'data'
    const keys = Object.keys(data)
    if (keys.length !== 1 || keys[0] !== 'targets') {
      return keys.length === 0 ? 'data' : `data.${keys.find((key) => key !== 'targets') ?? 'extra'}`
    }
    return isStructuralTargets(data.targets) ? null : 'data.targets'
  }
  const walk = (value, path, depth) => {
    if (value === null || typeof value !== 'object' || depth > 8) return null
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const hit = walk(value[index], `${path}[${index}]`, depth + 1)
        if (hit !== null) return hit
      }
      return null
    }
    for (const key of Object.keys(value)) {
      const childPath = path === '' ? key : `${path}.${key}`
      if (FORBIDDEN_SHELL_KEYS.includes(key)) return childPath
      // `arguments` 只允许字符串（客户端 `argsRaw: string`）；对象/数组一律算 payload。
      if (key === 'arguments') {
        if (typeof value[key] !== 'string') return childPath
        continue
      }
      if (EMPTY_ONLY_SHELL_KEYS.includes(key)) {
        const child = value[key]
        if (!Array.isArray(child) || child.length !== 0) return childPath
        continue
      }
      const hit = walk(value[key], childPath, depth + 1)
      if (hit !== null) return hit
    }
    return null
  }
  return walk(event.data, '', 0)
}

/** 键表自检结果（一次性）。 */
let shellKeyTableCheckStarted = false
/** 键表与 packed-shell 失配次数。 */
let shellKeyTableDesync = 0
/** 键表解析失败次数（源码缺失/裁剪/正则不匹配）。 */
let shellKeyTableUnparsed = 0
/** 读 packed-shell 源码失败次数。 */
let shellKeyTableReadFailed = 0
/** 汇总行是否已打（每进程一次）。 */
let keyTableSyncSummaryEmitted = false

/**
 * **启动期自检**：两侧壳键表必须逐项一致（防再次分叉）。
 *
 * 用动态 import 读 `lib/packed-shell.js`（避免静态循环依赖）；失配时打
 * `SFP-SHELL-KEYTABLE-DESYNC side=… missing=…` + 计数，**不抛**（自检不许影响解码）。
 *
 * @returns {Promise<void>} 自检完成（永不 reject）。
 */
async function checkShellKeyTableSync(options = {}) {
  // warn 形参 = 测试缝（探针可直接收集；生产默认 vendorWarn）。
  const warn = typeof options.warn === 'function' ? options.warn : vendorWarn
  const summary = { tables: 0, ok: 0, unparsed: 0, desync: 0, readFailed: 0 }
  let source
  try {
    if (typeof options.sourceText === 'string') {
      source = options.sourceText
    } else {
      const { readFile } = await import('node:fs/promises')
      const { fileURLToPath } = await import('node:url')
      const here = fileURLToPath(new URL('.', import.meta.url))
      source = await readFile(options.packedShellPath ?? `${here}../packed-shell.js`, 'utf8')
    }
  } catch (error) {
    shellKeyTableReadFailed += 1
    summary.readFailed += 1
    warn(`SFP-SHELL-KEYTABLE-READ-FAIL reason=${String(error?.message ?? error).slice(0, 160)} count=${shellKeyTableReadFailed}`)
    emitKeyTableSyncSummary(summary, warn)
    return summary
  }
  // 解析数组字面量（`Object.freeze([...])` / `Object.freeze(['a','b'])`）与数字常量。
  const parseList = (name) => {
    const match = new RegExp(`${name}\\s*=\\s*Object\\.freeze\\(\\[([\\s\\S]*?)\\]\\)`, 'u').exec(source)
    if (match === null) return undefined
    return [...match[1].matchAll(/'([^']+)'/gu)].map((m) => m[1])
  }
  const parseNumber = (name) => {
    const match = new RegExp(`${name}\\s*=\\s*(\\d+)\\s*;?`, 'u').exec(source)
    return match === null ? undefined : Number(match[1])
  }
  /** 一张表：解析→比对→打码。 */
  const compareTable = (table, mine, theirs) => {
    summary.tables += 1
    if (theirs === undefined) {
      shellKeyTableUnparsed += 1
      summary.unparsed += 1
      warn(`SFP-SHELL-KEYTABLE-UNPARSED table=${table} count=${shellKeyTableUnparsed}`)
      return
    }
    summary.ok += 1
    const missing = mine.filter((key) => !theirs.includes(key))
    const extra = theirs.filter((key) => !mine.includes(key))
    if (missing.length === 0 && extra.length === 0) return
    shellKeyTableDesync += 1
    summary.desync += 1
    warn(`SFP-SHELL-KEYTABLE-DESYNC table=${table} side=vendor missing=${missing.join('|') || 'none'} extra=${extra.join('|') || 'none'}`)
  }
  /** 一个数字常量：解析→比对→打码（失配同样走 DESYNC，标 table=<常量名>）。 */
  const compareNumber = (table, mine, theirs) => {
    summary.tables += 1
    if (theirs === undefined) {
      shellKeyTableUnparsed += 1
      summary.unparsed += 1
      warn(`SFP-SHELL-KEYTABLE-UNPARSED table=${table} count=${shellKeyTableUnparsed}`)
      return
    }
    summary.ok += 1
    if (mine === theirs) return
    shellKeyTableDesync += 1
    summary.desync += 1
    warn(`SFP-SHELL-KEYTABLE-DESYNC table=${table} side=vendor missing=vendor:${mine} extra=packed:${theirs}`)
  }

  // ## 比对集 = **全部 4 张表**（旧实现只比 forbidden/emptyOnly，盖不住真分叉）
  compareTable('FORBIDDEN_SHELL_KEYS', FORBIDDEN_SHELL_KEYS, parseList('FORBIDDEN_SHELL_KEYS'))
  compareTable('EMPTY_ONLY_SHELL_KEYS', EMPTY_ONLY_SHELL_KEYS, parseList('EMPTY_ONLY_SHELL_KEYS'))
  compareTable('ARGS_KEPT_TOOL_NAMES', ARGS_KEPT_TOOL_NAMES, parseList('ARGS_KEPT_TOOL_NAMES'))
  compareTable('OFFLOAD_TARGET_KEYS', OFFLOAD_TARGET_KEYS, parseList('OFFLOAD_TARGET_KEYS'))
  compareNumber('OFFLOAD_TARGETS_LIMIT', OFFLOAD_TARGETS_LIMIT, parseNumber('OFFLOAD_TARGETS_LIMIT'))
  compareNumber('OFFLOAD_INDEXES_LIMIT', OFFLOAD_INDEXES_LIMIT, parseNumber('OFFLOAD_INDEXES_LIMIT'))

  // 汇总行：**每进程一次**（`KEYTABLE-SYNC tables=6 ok=… unparsed=… desync=… readFail=…`）。
  emitKeyTableSyncSummary(summary, warn)
  return summary
}

/**
 * 打一行键表自检汇总（每进程一次）。
 *
 * @param {{tables:number, ok:number, unparsed:number, desync:number, readFailed:number}} summary - 本次结果。
 * @returns {void}
 */
function emitKeyTableSyncSummary(summary, warn = vendorWarn) {
  if (keyTableSyncSummaryEmitted) return
  keyTableSyncSummaryEmitted = true
  warn(`KEYTABLE-SYNC tables=${summary.tables} ok=${summary.ok} unparsed=${summary.unparsed}`
    + ` desync=${summary.desync} readFail=${summary.readFailed}`)
}

function markShellEvents(shell, sourceId, reportChunk) {
  // 启动期自检（一次性、非阻塞）：两侧壳键表失配必须可见（SFP-SHELL-KEYTABLE-DESYNC）。
  if (!shellKeyTableCheckStarted) {
    shellKeyTableCheckStarted = true
    void checkShellKeyTableSync()
  }
  const source = typeof sourceId === 'string' && sourceId !== ''
    ? sourceId
    : globalThis[Symbol.for('dsh.sessionFirstpaint.shellSourceIdGlobal')]
  // 同时写指纹表：克隆过的 seed 只能靠它反查源会话（Symbol/WeakSet 都不跨克隆）。
  if (typeof source === 'string' && source !== '') {
    try {
      const fp = shellSeedFingerprint(shell)
      if (fp !== '') rememberProvenance(fp, source)
    } catch { /* 指纹失败不影响标记 */ }
  }
  let refilled = 0
  let minimal = 0
  let realKept = 0
  // ## 分块同步计时（真机 92 秒黑洞的嫌疑之一：逐条打标 95,042 条）
  // 每 4096 条回调一次 mark-chunk，结束时 mark-done；回调由 profile 同步落盘。
  const tMark = Date.now()
  let tChunk = tMark
  let done = 0
  for (const event of shell) {
    done += 1
    if (typeof reportChunk === 'function' && done % 4096 === 0) {
      reportChunk('mark-chunk', { done, ms: Date.now() - tChunk })
      tChunk = Date.now()
    }
    if (event === null || typeof event !== 'object') continue
    if (typeof source === 'string' && source !== '') markShellEvent(event, SHELL_SOURCE, source)
    // ## 修打标（缺陷：把「非 refilled」当成「是壳」）
    //
    // `SHELL_MINIMAL` 的语义是「载荷已清空 → 写盘时必须回补」。但 refill 只覆盖
    // surface 节点 + 尾 300 + 少数 FULL 类型，其余事件是**扫描器最小化产物**——
    // 其中相当一部分仍带着 schema 级 payload（`arguments` / 非空 `content` / `todos` …，
    // 封雷③ 明确要求这些键保真），它们**不是**「载荷已清空」的壳：给它们打
    // `shellMinimal` 会让写盘路径误判「需要回补」→ 额外的回盘 I/O 与瞬时内存。
    //
    // 判据与写盘侧**同一套**（`lib/packed-shell.js#assertNoPayload` 的内联镜像）：
    // 只有 `data` 里确实不再含 payload 的对象才是真壳。
    if (event[SHELL_REFILLED] === true) { refilled += 1; continue }
    // 已有有损标记的直接认领（`minimalEvent` 已打 `SHELL_MINIMAL`，见 C#2）。
    if (event[SHELL_MINIMAL] === true) { minimal += 1; continue }
    if (shellPayloadPathOf(event) === null) {
      // C#3：冻结/不可扩展事件打不上标 → 计数 + 显式失败，不许中断整批、也不许静默放行。
      let marked = false
      try {
        marked = markShellEvent(event, SHELL_MINIMAL, true)
      } catch (error) {
        markShellFailures += 1
        vendorWarn(`SFP-MARK-BATCH-FAILED seq=${String(event?.seq)} type=${String(event?.type)} reason=${String(error?.message ?? error).slice(0, 120)}`)
        realKept += 1
        continue
      }
      if (!marked) {
        markShellFailures += 1
        if (markShellFailures === 1 || markShellFailures % 100 === 0) {
          vendorWarn(`SFP-MARK-BATCH-FROZEN seq=${String(event?.seq)} type=${String(event?.type)} failures=${markShellFailures}`)
        }
        realKept += 1
        continue
      }
      minimal += 1
    } else {
      realKept += 1
    }
  }
  if (typeof reportChunk === 'function') reportChunk('mark-done', { total: done, ms: Date.now() - tMark, refilled, minimal, realKept })
  return { refilled, minimal, realKept }
}

/**
 * 语义数组：**原样保留**（连骨架化都不做）。
 *
 * 它们是纯序号/引用表，宿主 fold 与投影按值消费（`targets[].seq`、
 * `shadowedSeqs`、`inserted` 的消息体…），清空或骨架化都会改变语义。
 */
const MIN_SEMANTIC_ARRAY_KEYS = new Set([
  'targets', 'shadowedSeqs', 'shadowedRange', 'inserted', 'removedSeqs', 'imageIndexes',
])

/**
 * 递归：保留全部键与 null，**只**清载荷类字符串。
 *
 * - 字符串：`MIN_PAYLOAD_KEYS` 里的键 → `''`；**其余键无论多长原样保留**
 *   （`objective`/`args`/`cwd`/`arguments`/`name`/`description`/`title`… 都是宿主的
 *   精确值契约，清空即静默失效）。
 * - 数组：语义数组原样；流式增量数组（`texts`/`dt`/`args`）清成 `[]`（三组同时
 *   为零仍自洽）；**其余一律保长度 + 元素骨架化**（不再清成 `[]`）。
 * - 对象：逐键递归；`undefined` 键保持省略（与真身 JSON 语义一致）。
 *
 * @param {unknown} value - 任意 JSON 值。
 * @param {string} key - 该值在父对象里的键名。
 * @param {boolean} [inStream] - 是否处在 `data.stream[]` 的增量记录内。
 * @returns {unknown} 骨架化后的值。
 */
/**
 * ## 有损标记（P0）：`minimizePayload` 真的清过内容时必须留下事实
 *
 * `minimizePayload` 的产物走的是**活 log 通道**（`minimalEvent` → `event.data`），
 * 绕过了造壳（`freezeShellData` 只在 `packed-shell` 里调用），所以 `shellRegionOf`
 * 拦不到 → 下游只看到「弱证据事件」（`payload-emptied:*`）只能猜。
 *
 * 这里在**确实清空**时置位 `minimizeTrimmed`，由 {@link minimalEvent} 在返回前
 * 打 `SHELL_MINIMAL` 标记（与造壳同一枚 Symbol）+ 计数 `minimizedMarked`。
 */
let minimizeTrimmed = false
/** 本次最小化清空的**键名**（用于 markedByKey 分桶审计）。 */
const minimizeTrimmedKeys = []
/** 按键分桶的有损标记数（键 → 次数）。 */
const minimizedByKey = new Map()
/** 打标失败（冻结/不可扩展）计数。 */
let markShellFailures = 0
/** 打上「有损」标记的事件数。 */
let minimizedMarked = 0
/** 未打标记的最小化产物数（应当为 0：任何有损产物都必须可识别）。 */
let minimizedUnmarked = 0

/**
 * `minimizePayload` 的最小化出口。
 *
 * @param {unknown} value - 任意 JSON 值。
 * @param {string} key - 该值在父对象里的键名。
 * @param {boolean} [inStream] - 是否处在 `data.stream[]` 的增量记录内。
 * @returns {unknown} 骨架化后的值。
 */
function minimizePayload(value, key, inStream) {
  const stream = inStream === true
  if (value === null) return null
  if (Array.isArray(value)) {
    // 语义数组：宿主 fold/projection 要按值读，原样保留
    if (MIN_SEMANTIC_ARRAY_KEYS.has(key)) return value
    // 流式增量三元组：长度只用于三组对齐，同时为零自洽（保长度反而每条消息多 ~20KB）
    if (stream && MIN_STREAM_DELTA_ARRAY_KEYS.has(key)) {
      if (value.length > 0) minimizeTrimmed = true
      return []
    }
    // 默认：保长度 + 元素骨架化（`todos`/`blockedBy`/`writeScopes`/`content`/`stream`/
    // `sections`/`tools`/`allow`/`deny`… 全靠这一档，清成 [] 就是静默丢语义）
    return value.map((item) => (item === undefined ? null : minimizePayload(item, key, stream)))
  }
  if (typeof value === 'string') {
    if (!MIN_PAYLOAD_KEYS.has(key)) return value
    if (value !== '') {
      minimizeTrimmed = true
      // 按键分桶（C#2）：下游证据表要按 key 认领「payload-emptied:<key>」。
      if (!minimizeTrimmedKeys.includes(key)) minimizeTrimmedKeys.push(key)
    }
    return ''
  }
  if (typeof value === 'object') {
    const childStream = stream || key === 'stream'
    const out = {}
    for (const childKey of Object.keys(value)) {
      const child = value[childKey]
      if (child === undefined) continue
      out[childKey] = minimizePayload(child, childKey, childStream)
    }
    return out
  }
  return value
}

/** 事件 `data` 的最小化：顶层 key 一个不丢，`null` 原样保留（不变成 undefined/删键）。 */
function minimalData(data) {
  if (data === null) return null
  if (typeof data !== 'object') return data
  const out = {}
  for (const key of Object.keys(data)) {
    const child = data[key]
    if (child === undefined) continue
    out[key] = minimizePayload(child, key, false)
  }
  return out
}

/**
 * 该类型是否**整条 `data` 原样保留**（不做任何最小化）。
 *
 * @param {string} type - 事件类型。
 * @returns {boolean} 需要整条保真时为 true。
 */
function isFullDataEventType(type) {
  if (MIN_FULL_DATA_TYPES.has(type)) return true
  return MIN_FULL_DATA_PREFIXES.some((prefix) => type.startsWith(prefix))
}

/**
 * 把一条完整事件压成最小事件（完整结构 + 清空载荷）。
 *
 * ## 有损必须有标记（P0）
 *
 * 最小化产物走**活 log 通道**（不等于造壳），下游不能只靠弱证据猜。
 * 这里在**确实清过内容**时给事件打 `SHELL_MINIMAL`（与造壳同一枚 Symbol），
 * 并计数 `minimizedMarked`；没清过内容的事件**不打**（不误伤）。
 *
 * ## boundary 守卫
 *
 * 拿到 `boundary`（surface 起始 seq）时，`seq >= boundary` 的**真身不许 minimize**：
 * 打 `SFP-MINIMIZE-IN-SURFACE seq=…` 并整条原样保留。扫描期通常拿不到 boundary
 * （调用方传 `undefined`）→ 跳过该守卫，行为不变。
 *
 * @param {object} parsed - 真身事件。
 * @param {string} typeHint - 类型提示。
 * @param {number} seq - 序号。
 * @param {number} [boundary] - surface 起始 seq（可选）。
 * @returns {object} 最小事件（可能带 SHELL_MINIMAL）。
 */
function minimalEvent(parsed, typeHint, seq, boundary) {
  const type = typeof parsed.type === 'string' ? parsed.type : typeHint
  const event = { type, seq, time: typeof parsed.time === 'number' ? parsed.time : 0 }
  if (parsed.surfaceOp !== undefined) event.surfaceOp = parsed.surfaceOp
  if (parsed.sourceEventSeqs !== undefined) event.sourceEventSeqs = parsed.sourceEventSeqs
  if (parsed.ignorable !== undefined) event.ignorable = parsed.ignorable
  // 真身没有 data 就不造 data；真身 data 是 null 就保 null。
  // 小快照类事件（goal/team/subagent/todo/command）整条原样保留：骨架化收益≈0，
  // 清错一个键就是静默功能消失。
  // ## in-surface 闸（C#1）：两级判据
  //
  // ① 数值 boundary：调用方拿到 「surface 起始 seq」时传第 4 参（单遍扫描路径拿不到，
  //    只有窗口化/测试缝能给）；
  // ② **逐事件等价判据**：`surfaceOp !== undefined` 即 surface 事件（v4 里 surface 行必带
  //    surfaceOp，`packed-shell`/`windowed-log` 也按它分流）→ 这些事件绝不许 minimize，
  //    否则真身正文被清成 '' 再回补失败就是不可逆丢正文。
  const inSurface = (typeof boundary === 'number' && Number.isInteger(boundary)
    && typeof seq === 'number' && seq >= boundary)
    || parsed.surfaceOp !== undefined
  if (parsed.data !== undefined) {
    if (inSurface) {
      minimizeInSurface += 1
      // C#4 节流：首现 + 每 100 次（`vendorWarn` 写全局数组，不许无上限刷屏）。
      if (minimizeInSurface === 1 || minimizeInSurface % 100 === 0) {
        vendorWarn(`SFP-MINIMIZE-IN-SURFACE seq=${seq} type=${type} boundary=${boundary ?? 'surfaceOp'} count=${minimizeInSurface}`)
      }
      event.data = parsed.data
    } else if (isFullDataEventType(type)) {
      event.data = parsed.data
    } else {
      minimizeTrimmed = false
      minimizeTrimmedKeys.length = 0
      event.data = minimalData(parsed.data)
      if (minimizeTrimmed) {
        // 有损事实：打与造壳同一枚 Symbol（下游 `shellPayloadPathOf` 据此识别为壳）。
        const marked = markShellEvent(event, SHELL_MINIMAL, true)
        if (marked) {
          minimizedMarked += 1
          for (const key of minimizeTrimmedKeys) minimizedByKey.set(key, (minimizedByKey.get(key) ?? 0) + 1)
        } else {
          // 有损却打不上标（冻结事件）→ 必须可见，绝不静默放行。
          minimizedUnmarked += 1
          markShellFailures += 1
          if (minimizedUnmarked === 1 || minimizedUnmarked % 100 === 0) {
            vendorWarn(`SFP-MINIMIZE-MARK-FAILED seq=${seq} type=${type} unmarked=${minimizedUnmarked}`)
          }
        }
      }
      // 未清过内容 → 不打标记（不误伤）。
    }
  }
  retainAssistantUsage(parsed, event)
  dropDanglingHeaderSeq(event)
  return event
}

/** surface 内被要求最小化的次数（应恒为 0；boundary 通常不可得）。 */
let minimizeInSurface = 0

/**
 * 最小化统计（测试缝/诊断用）。
 *
 * @returns {{marked:number, unmarked:number, inSurface:number}} 计数快照。
 */
export function minimizeStats() {
  return {
    marked: minimizedMarked,
    unmarked: minimizedUnmarked,
    inSurface: minimizeInSurface,
    markFailures: markShellFailures,
    markedByKey: Object.fromEntries(minimizedByKey),
  }
}

/**
 * 本副本「不再持整份」改动的计数出口（真机可 grep/可对账）。
 *
 * - `liveBufferOverflowPaused`：活事件缓冲触顶、**拒绝**新事件的次数（fail-closed）。
 * - `shellCacheChunked`：壳缓存以**逐条 JSONL 流**压缩的次数（D2）。
 * - `shellCacheBypassed`：写缓存前主动跳过（不缓存，fail-open）的次数（D2）。
 *
 * @returns {{liveBufferOverflowPaused:number, liveBufferMaxEvents:number, shellCacheChunked:number, shellCacheBypassed:number, shellCacheRecoveredTruncated:number}} 计数快照。
 */
export function vendorNoFullStats() {
  return {
    liveBufferOverflowPaused,
    liveBufferMaxEvents: LIVE_BUFFER_MAX_EVENTS,
    shellCacheChunked,
    shellCacheBypassed,
    shellCacheRecoveredTruncated,
  }
 }

/**
 * 清零 {@link vendorNoFullStats} 的窗口计数（探针 / 长跑进程按窗口对账时用）。
 * 只动计数，**不改变**壳缓存/活缓冲的任何行为。
 * @returns {void}
 */
export function resetVendorNoFullStats() {
  liveBufferOverflowPaused = 0
  shellCacheChunked = 0
  shellCacheBypassed = 0
  shellCacheRecoveredTruncated = 0
  shellCacheLiveWrites = 0
}

/**
 * ## 计量必需字段：`assistant/message.data.usage` 必须在壳里**逐字保留**
 *
 * `dsh-token-meter` 的 `usageOf(event)`（`types/usage-projection.js:65`）语义：
 * `assistant/message` 有 `data.usage` 就用它；否则回退 `stream` 里的 usage chunk；
 * 两者皆无 → 该消息 token **静默不计入** `tokenUsage.totals`（累计用量/费用少算）。
 *
 * ## 为什么还要「显式」保留
 *
 * 当前 `minimalData` 是 keep-all-keys，`usage` 事实上已被保留（实测：壳里
 * `data.usage` 与真身逐字相等）。但那是**隐式**的：任何一次最小化白名单化/瘦身都会
 * 静默把它清掉，而失效形态是「计量少算」——不报错、不崩、只是数字偏小。
 * 所以这里把它变成显式契约 + 可观测兜底：
 * - 源有 `usage` 而最小化后没有 → 恢复并打 `[<SHIFT>] SFP-VENDOR-USAGE-RESTORED`；
 * - 连 `event.data` 都不是对象（结构不可能被压掉）→ 抛 `SFP-VENDOR-USAGE-DROPPED`。
 *
 * 赋值用**源对象整体**（不白名单、不补默认值）：TokenUsage 将来新增字段也不会丢，
 * 且体积就是一个 ~5 整数的小对象。
 *
 * @param {object} parsed - 刚 `JSON.parse` 出来的真身事件。
 * @param {object} event - 已最小化的壳事件（就地补 `usage`）。
 * @returns {void}
 */
function retainAssistantUsage(parsed, event) {
  if (event.type !== 'assistant/message') return
  const sourceData = parsed.data
  if (sourceData === null || typeof sourceData !== 'object') return
  const sourceUsage = sourceData.usage
  if (sourceUsage === undefined) return
  if (event.data === null || typeof event.data !== 'object') {
    throw new Error(
      `SFP-VENDOR-USAGE-DROPPED: lib/vendor/persistence-jsonl.js:minimalEvent seq=${event.seq}`
      + ' — assistant/message lost its data object during shell minimization; token accounting would silently under-count',
    )
  }
  if (event.data.usage === undefined) {
    vendorWarn(`[<SHIFT>] SFP-VENDOR-USAGE-RESTORED id=seq:${event.seq} at=lib/vendor/persistence-jsonl.js:retainAssistantUsage`)
  }
  event.data.usage = sourceUsage
}

/**
 * ## `developer/message` 的 `headerSeq` 必须与 tool-addition **同生同灭**（旧缺陷 #3）
 *
 * 宿主的硬约束（`dsh-session/lib/types/surface.js:145-147`）：
 * `tool-addition ⟺ headerSeq`——有 tool-addition 就必须有 `headerSeq`，
 * 没有就必须**完全不出现**这个键。骨架化会清掉块内容，一旦留下孤立的
 * `headerSeq`，宿主 `foldSurface` 立刻抛
 * `requires headerSeq exactly when tool additions are present`。
 *
 * @param {object} event - 已最小化的事件（就地删除悬挂的键）。
 */
function dropDanglingHeaderSeq(event) {
  if (event.type !== 'developer/message') return
  const data = event.data
  if (data === null || typeof data !== 'object' || !Object.hasOwn(data, 'headerSeq')) return
  const message = data.message
  const blocks = message !== null && typeof message === 'object' ? message.content : undefined
  let additions = 0
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block !== null && typeof block === 'object' && block.type === 'tool-addition') additions += 1
    }
  }
  // 骨架里已经没有 tool-addition 块（content 被清空/清掉块类型）→ 必须删掉 headerSeq
  if (additions === 0) delete data.headerSeq
}

/**
 * 加载 vendored 实现（惰性 + 记忆化）。
 *
 * ## import 期零副作用、零 throw
 *
 * 历史教训：早期版本在模块顶层就拿 `process.env.DSH_FIRSTPAINT_HOST_MODULES`
 * 并 `throw`，于是环境变量没设的真机上**整个插件加载失败**
 * （throw 发生在 `apply` 之前，连降级分支都拿不到机会）。
 *
 * 现在：模块顶层只有 node 内置 import；宿主依赖全部放进这个函数，
 * 首次调用才解析；宿主根缺失 / 依赖解析失败 / 实现异常 → 走
 * {@link vendorUnavailable}（**带原因的** undefined + 日志），不 throw。
 *
 * @param {string} hostRoot - 宿主模块根（`…/node_modules/@deepseek-ai`）。
 * @returns {Promise<{ decodeShellForOpen: (filePath: string, options?: object) => Promise<object> } | undefined>}
 */
export async function loadVendored(hostRoot) {
  if (typeof hostRoot !== 'string' || hostRoot === '') return vendorUnavailable('host-root', 'hostRoot is empty')
  const root = hostRoot.endsWith('/') ? hostRoot.slice(0, -1) : hostRoot
  let requireFromHost
  try {
    requireFromHost = createRequire(pathToFileURL(root + '/dsh-session/lib/index.js').href)
  } catch (error) {
    return vendorUnavailable('require', String(error?.message ?? error))
  }
  /**
   * 解析宿主依赖 specifier。
   *
   * 解析不到是**环境/依赖问题**，直接抛精确错误（由最外层 catch 折成
   * `VENDOR-UNAVAILABLE reason=factory`），不再返回 undefined 让调用方猜。
   */
  const hostAny = (spec) => {
    try {
      return pathToFileURL(requireFromHost.resolve(spec)).href
    } catch (error) {
      throw new Error(`cannot resolve host dependency ${spec}: ${String(error?.message ?? error).slice(0, 160)}`)
    }
  }
  try {
    const { default: z } = await importHost('@deepseek-ai/schemastery')
    const { SessionFormatUnsupportedMigrationError, createSessionFormatCatalogWithChildren, historicalSessionFormatCatalog, sessionFormatCatalog } = await importHost('@deepseek-ai/dsh-session-format-catalog')
    const { default: pLimit } = await importHost('p-limit')
    const { SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionFormatUnsupportedError, SessionHandleClosedError, SessionPersistence, SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionPersistenceRevision, SessionReadOnlyError, assertContiguous, assertStoredId, materializeAppendBatch, materializeCreateHeader, sessionFormatVersionRefusal, validateStoredEvents } = await importHost('@deepseek-ai/dsh-session-persistence')
    const { BlockAssembler, errorChain, expandAssistantStream } = await importHost('@deepseek-ai/dsh-llm')
    const { tryLockExclusive } = await importHost('@deepseek-ai/node-addon-system/flock')
    const { KNOWN_SESSION_EVENT_TYPES, SESSION_FORMAT_VERSION, Session, SessionId, SessionLogOffset } = await importHost('@deepseek-ai/dsh-session')
    const { SessionFormatError, SessionFormatUnsupportedMigrationError: SessionFormatUnsupportedMigrationError$1, parseSessionFormatLogFilename, sessionFormatLogFilename } = await importHost('@deepseek-ai/dsh-session-format')
    const { assertReleasedV4Relationships, assertV4RowAdmission, historicalChildCatalogSource } = await importHost('@deepseek-ai/dsh-session-format-v3-to-v4')
    const { currentSessionMessageProjections } = await importHost('@deepseek-ai/dsh-session-format-catalog/message-projections')
    /** 解析不到就报错（带 specifier 与底层原因），由最外层统一折成 VENDOR-UNAVAILABLE。 */
    async function importHost(spec) {
      return import(hostAny(spec))
    }

    // ==================== A9：宿主符号注入消费（0.3.0） ====================
    //
    // 0.3.0 把 foldSurface 从 @deepseek-ai/dsh-session 迁到 dsh-session-store；
    // 旧 import 会得到 undefined。窗口化安装时（lib/windowed-log.js: publishHostSymbols）
    // 已把解析结果发布到进程内符号表，这里**优先消费注入**，失败才回落旧 import。
    // 两条都不可用：打 SFP-HOSTSYM-ABSENT，返回 undefined 由调用方降级（绝不裸 TypeError）。
    const HOST_SYMBOLS_KEY = Symbol.for('dsh.sessionFirstpaint.hostSymbols')
    const HOST_SYMBOLS_STATS_KEY = Symbol.for('dsh.sessionFirstpaint.hostSymbolsStats')
    /** @returns {{foldSurface?: Function, pluginRecordOf?: Function, appendPluginRecord?: Function, source?: string} | undefined} */
    function injectedHostSymbols() {
      try {
        const table = globalThis[HOST_SYMBOLS_KEY]
        return table !== null && typeof table === 'object' ? table : undefined
      } catch {
        return undefined
      }
    }
    function hostSymbolsCounters() {
      try {
        const existing = globalThis[HOST_SYMBOLS_STATS_KEY]
        if (existing !== null && typeof existing === 'object' && typeof existing.hostSymbolsUsed === 'number') return existing
        const created = { hostSymbolsUsed: 0, hostSymbolsFallback: 0, hostSymbolsAbsent: 0, absentLogged: false }
        globalThis[HOST_SYMBOLS_STATS_KEY] = created
        return created
      } catch {
        return { hostSymbolsUsed: 0, hostSymbolsFallback: 0, hostSymbolsAbsent: 0, absentLogged: true }
      }
    }
    let hostSymbolsAbsentWarned = false
    /**
     * 取 foldSurface：注入优先 → 旧包回落 → 都失败返回 undefined（调用方降级）。
     * @param {string} where - 调用点标签。
     * @returns {Promise<Function | undefined>}
     */
    async function resolveFoldSurface(where) {
      const counters = hostSymbolsCounters()
      const injected = injectedHostSymbols()
      if (injected !== undefined && typeof injected.foldSurface === 'function') {
        counters.hostSymbolsUsed += 1
        return injected.foldSurface
      }
      try {
        const mod = await importHost('@deepseek-ai/dsh-session')
        if (mod !== null && typeof mod === 'object' && typeof mod.foldSurface === 'function') {
          counters.hostSymbolsFallback += 1
          return mod.foldSurface
        }
      } catch {
        // 旧包不可用（0.3.0）→ 继续走 absent。
      }
      counters.hostSymbolsAbsent += 1
      if (!hostSymbolsAbsentWarned) {
        hostSymbolsAbsentWarned = true
        counters.absentLogged = true
        const line = `SFP-HOSTSYM-ABSENT where=${where} at=lib/vendor/persistence-jsonl.js:resolveFoldSurface（foldSurface 注入与旧 import 均不可用 → 壳折面降级为全真身，不抛 TypeError）`
        try {
          if (typeof process.emitWarning === 'function') process.emitWarning(line, 'SessionFirstpaintWarning')
          else console.warn(line) // eslint-disable-line no-console
        } catch {
          // 告警出口失败不影响降级。
        }
      }
      return undefined
    }


    /**
    * The JSONL session handle. Mutations serialize on a per-handle promise
    * chain; reads re-scan the artifact on demand and never observe a shorter log
    * than a prior read on this handle. Routed live events buffer in a bounded
    * window and drain through the same chain as explicit appends.
    */
    var JsonlSessionHandle = class {
    	storage;
    	id;
    	header;
    	access;
    	state;
    	lease;
    	chain = Promise.resolve();
    	closing;
    	observedLength = 0;
    	/** Routed live events awaiting their batching deadline (persistence-owned copies). */
    	buffered = [];
    	batchTimer;
    	/** Set when a drain failed; the automatic timer stays quiet until the next drain. */
    	drainPaused = false;
    	draining;
    	constructor(storage, id, header, access, state, lease) {
    		this.storage = storage;
    		this.id = id;
    		this.header = header;
    		this.access = access;
    		this.state = state;
    		this.lease = lease;
    	}
    	/** Exact fork-inherited prefix length stored with this session's log. */
    	get inheritedEventCount() {
    		return this.state.inheritedEventCount;
    	}
    	/**
    	* Read a slice of the valid contiguous logical log; see the seam contract.
    	* @param offset - first logical seq to include (default 0).
    	* @param length - maximum events returned (default: the rest).
    	* @param options - optional cancellation.
    	* @returns a slice carrying the aliasing state established by its producer.
    	*/
    	async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
    		this.assertOpen("read");
    		if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError(`read offset must be a non-negative safe integer, got ${String(offset)}`);
    		if (!Number.isSafeInteger(length) || length < 0) throw new TypeError(`read length must be a non-negative safe integer, got ${String(length)}`);
    		options?.signal?.throwIfAborted();
    		let result;
    		const primed = this.state.primed;
    		if (primed !== void 0) if (this.access === "write") result = this.readPrimed(primed, offset, length);
    		else {
    			const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal);
    			if (currentPath === void 0) result = this.readPrimed(primed, offset, length);
    			else {
    				this.state.primed = void 0;
    				result = await this.readCurrent(currentPath, offset, length, options?.signal);
    			}
    		}
    		else if (this.access === "write" && !this.state.materialized) result = {
    			eventState: "detached",
    			events: []
    		};
    		else {
    			const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal);
    			if (currentPath !== void 0) result = await this.readCurrent(currentPath, offset, length, options?.signal);
    			else if (this.storage.hasPendingSession(this.id)) result = {
    				eventState: "detached",
    				events: []
    			};
    			else throw new SessionPersistenceNotFoundError(this.id);
    		}
    		return result;
    	}
    	/** Read one slice from the prepared historical prefix retained by this handle. */
    	readPrimed(source, offset, length) {
    		this.observedLength = Math.max(this.observedLength, source.events.length);
    		return {
    			eventState: source.eventState,
    			events: source.events.slice(offset, offset + length)
    		};
    	}
    	/** Read one current physical generation and enforce this handle's monotonic view. */
    	async readCurrent(path, offset, length, signal) {
    		const source = await this.storage.readStoredLog(path, this.id, signal);
    		if (source.events.length < this.observedLength) throw new Error(`session "${this.id}": stored log shrank below a previously observed prefix (${source.events.length} < ${this.observedLength})`);
    		this.observedLength = source.events.length;
    		return {
    			eventState: source.eventState,
    			events: source.events.slice(offset, offset + length)
    		};
    	}
    	/**
    	* Durably append a contiguous batch; see the seam contract.
    	* @param events - the contiguous batch in seq order.
    	* @param options - optional cancellation observed before the write starts.
    	*/
    	async append(events, options) {
    		this.assertOpen("append");
    		const batch = materializeAppendBatch(events);
    		return this.run("append", async () => {
    			options?.signal?.throwIfAborted();
    			await this.persistContiguous(batch);
    		});
    	}
    	/**
    	* Durability barrier; materializes the artifact when nothing has been
    	* appended yet, so an explicitly flushed empty session survives this process.
    	* @param options - optional cancellation observed before the barrier starts.
    	*/
    	flush(options) {
    		return this.run("flush", async () => {
    			options?.signal?.throwIfAborted();
    			if (this.access !== "write") throw new SessionReadOnlyError(this.id, "flush");
    			if (this.state.materialized) return;
    			await this.ensureLease();
    			await this.storage.persistHeader(this.header, this.state.inheritedEventCount);
    			this.state.materialized = true;
    		});
    	}
    	/**
    	* Release the handle; see the seam contract. Idempotent and uncancellable.
    	* A write handle first drains its routed live buffer through the still-open
    	* storage, so backend teardown loses nothing regardless of which fiber
    	* unwinds first; a drain or lock-release failure still frees the in-process
    	* claim, then rejects — both failures together reject as one
    	* `AggregateError`.
    	* @returns settlement of the release.
    	*/
    	close() {
    		return this.closing ??= (async () => {
    			let drainFailure;
    			// ## 排水上限（防 close 永不返回，#3）
    			// 原实现 `for (;;)` 无上限；即便 drainLive 自身挂住，rounds 上限也救不了，
    			// 所以这里用**整体 5 秒竞速**：谁先到就谁生效，超时只报警并返回，不挂起调用方。
    			const drainStartedAt = Date.now();
    			let drainRounds = 0;
    			const drainLoop = (async () => {
    				for (;;) {
    					drainRounds += 1;
    					try {
    						await this.drainLive();
    					} catch (error) {
    						drainFailure = error;
    						return;
    					}
    					await this.chain;
    					if (this.buffered.length === 0) return;
    					if (drainRounds >= 20) return;
    				}
    			})();
    			let drainTimedOut = false;
    			await Promise.race([
    				drainLoop,
    				new Promise((resolve) => {
    					// **不要 unref**：这是 close() 的兜底保证，事件循环若只剩它也必须能触发。
    					setTimeout(() => { drainTimedOut = true; resolve(); }, 5000);
    				}),
    			]);
    			if (drainTimedOut) {
    				this.drainPaused = true;
    				const warnKey = Symbol.for('dsh.sessionFirstpaint.vendorWarnings');
    				const warnList = globalThis[warnKey] ?? (globalThis[warnKey] = []);
    				warnList.push(
    					`CLOSE-DRAIN-TIMEOUT rounds=${drainRounds} buffered=${this.buffered.length}`
    					+ ` elapsed=${Date.now() - drainStartedAt}ms id=${this.id}`
    				);
    			}
    			// 超时后 `this.chain` 可能永不 settle（排水未完成），**不能再等**，否则 close 依旧挂住。
    			if (!drainTimedOut) await this.chain;
    			const failures = [];
    			if (drainFailure !== void 0) failures.push(drainFailure instanceof Error ? drainFailure : new Error(errorChain(drainFailure)));
    			try {
    				if (this.lease !== void 0) {
    					// lease.release 也可能挂住（底层锁/句柄异常）：给 2 秒上限，不能让 close 无界。
    					await Promise.race([
    						this.lease.release(),
    						new Promise((resolve) => setTimeout(resolve, 2000)),
    					]);
    				}
    			} catch (releaseFailure) {
    				/* v8 ignore next -- lock releases reject with Error */
    				failures.push(releaseFailure instanceof Error ? releaseFailure : new Error(errorChain(releaseFailure)));
    			}
    			this.storage.releaseHandle(this, this.state.materialized);
    			if (failures.length > 1) throw new AggregateError(failures, `session "${this.id}": close failed to drain and to release its write lock`);
    			if (failures[0] !== void 0) throw failures[0];
    		})();
    	}
    	/** `await using` support: delegates to {@link close}. */
    	[Symbol.asyncDispose]() {
    		return this.close();
    	}
    	/**
    	* Buffer one published live session event and arm the bounded batching
    	* window when it is idle. The routing installer is the only caller.
    	* @param event - the live event, retained as a persistence-owned copy.
    	* @param reportBackgroundFailure - observes a deadline-driven drain failure
    	*   (the events stay buffered; the next {@link drainLive} retries loudly).
    	*/
    enqueueLive(event, reportBackgroundFailure) {
    		if (this.buffered.length >= LIVE_BUFFER_MAX_EVENTS) {
    			liveBufferOverflowPaused += 1;
    			this.bufferedOverflowPaused = (this.bufferedOverflowPaused ?? 0) + 1;
    			if (this.bufferedOverflowPaused === 1) vendorWarn(`[<SHIFT>] ${LIVE_BUFFER_FULL_CODE} id=${this.id} buffered=${this.buffered.length} max=${LIVE_BUFFER_MAX_EVENTS} at=lib/vendor/persistence-jsonl.js:enqueueLive（拒绝新事件，不静默丢弃、不无限增长）`);
    			// 可能只是 200ms 窗口还没到：先踢一次排水；暂停态（写盘失败）下不踢，直接 fail-closed。
    			if (this.drainPaused !== true) void this.drainLive().catch(() => {});
    			if (this.buffered.length >= LIVE_BUFFER_MAX_EVENTS) {
    				const error = new Error(`${LIVE_BUFFER_FULL_CODE}: session "${this.id}" live buffer full (${this.buffered.length} events, max ${LIVE_BUFFER_MAX_EVENTS}); new event refused instead of unbounded growth`);
    				error.code = LIVE_BUFFER_FULL_CODE;
    				this.bufferedOverflowError = error;
    				throw error;
    			}
    		}
    		this.buffered.push(structuredClone(event));
    		if (this.batchTimer !== void 0 || this.drainPaused) return;
    		this.batchTimer = setTimeout(() => {
    			this.batchTimer = void 0;
    			this.drainLive().catch(reportBackgroundFailure);
    		}, 200);
    	}
    	/**
    	* Durably drain the routed live buffer through the mutation chain;
    	* concurrent callers join one drain, and a failure retains the batch in
    	* order so `session/flush` can retry and reject loudly.
    	*/
    	drainLive() {
    		return this.draining ??= this.drainBuffered().finally(() => {
    			this.draining = void 0;
    		});
    	}
    	async drainBuffered() {
    		if (this.batchTimer !== void 0) {
    			clearTimeout(this.batchTimer);
    			this.batchTimer = void 0;
    		}
    		this.drainPaused = false;
    		while (this.buffered.length > 0) await this.enqueueChain(async () => {
    			const batch = this.buffered.splice(0);
    			try {
    				await this.persistContiguous(materializeAppendBatch(batch));
    			} catch (error) {
    				this.buffered = batch.concat(this.buffered);
    				this.drainPaused = true;
    				throw error;
    			}
    		});
    	}
    	/** The shared durable-append body: contiguity, ownership, torn-tail repair, storage write, state advance. */
    	async persistContiguous(batch) {
    		if (this.access !== "write") throw new SessionReadOnlyError(this.id, "append");
    		if (batch.length === 0) return;
    		await this.ensureLease();
    		assertContiguous(this.id, batch, this.state.cursor);
    		if (this.state.tornTruncateTo !== void 0) {
    			await this.storage.truncateTornTail(this.header, this.state.tornTruncateTo);
    			this.state.tornTruncateTo = void 0;
    		}
    		if (this.state.recoveredTail !== void 0) {
    			if (this.state.recoveredTail.length > 0) await this.storage.persistBatch(this.header, this.state.recoveredTail, this.state.materialized, this.state.inheritedEventCount);
    			this.state.recoveredTail = void 0;
    		}
    		await this.storage.persistBatch(this.header, batch, this.state.materialized, this.state.inheritedEventCount);
    		this.state.materialized = true;
    		this.state.cursor += batch.length;
    		this.state.primed = void 0;
    		this.observedLength = this.state.cursor;
    	}
    	/**
    	* Hold the cross-process write lock before this session's first durable
    	* write. An open write handle holds it from construction; a create handle
    	* acquires it here — immediately before the first log bytes publish — and
    	* keeps it through close even when materialization then fails, so a
    	* materializing session stays exclusively owned across retries.
    	*/
    	async ensureLease() {
    		this.lease ??= await this.storage.acquireWriteLease(this.header);
    	}
    	/** Serialize one operation onto the chain without the closed-handle refusal (drain-from-close). */
    	enqueueChain(op) {
    		const next = this.chain.then(op);
    		this.chain = next.catch(() => {});
    		return next;
    	}
    	/** Serialize one public mutating operation onto this handle's chain. */
    	async run(operation, op) {
    		this.assertOpen(operation);
    		return this.enqueueChain(async () => {
    			this.assertOpen(operation);
    			return op();
    		});
    	}
    	assertOpen(operation) {
    		if (this.closing !== void 0) throw new SessionHandleClosedError(this.id, operation);
    	}
    };
    /**
    * The JSONL backend's in-process bookkeeping: the single active writer per
    * session id (doubling as the live event router), the open-handle set the
    * teardown sweep closes, and the created-but-unmaterialized sessions this
    * process can already observe.
    */
    var JsonlBackendTracker = class {
    	name;
    	/** Every open handle; teardown closes what remains. */
    	openHandles = /* @__PURE__ */ new Set();
    	/** `null` marks a claim whose handle is still being constructed. */
    	writers = /* @__PURE__ */ new Map();
    	pending = /* @__PURE__ */ new Map();
    	counter = 0;
    	/** @param name - backend label used in in-memory revision tokens and teardown errors. */
    	constructor(name) {
    		this.name = name;
    	}
    	/**
    	* Claim write ownership and record the created session as pending, making
    	* it observable to this process before it materializes. Before
    	* materialization this registration is the only guard — session ids do not
    	* collide across processes, and no durable artifact exists for another
    	* process to open; the handle takes the cross-process lock at its first
    	* materializing write.
    	* @param header - the validated detached header.
    	* @param inheritedEventCount - the exact fork-inherited prefix length.
    	* @throws {SessionAlreadyExistsError} when a concurrent create or an open
    	*   write handle holds the id — for create, the duplicate is the fact.
    	*/
    	registerCreated(header, inheritedEventCount) {
    		if (this.writers.has(header.id)) throw new SessionAlreadyExistsError(header.id);
    		this.writers.set(header.id, null);
    		this.pending.set(header.id, {
    			header,
    			revision: SessionPersistenceRevision(`memory:${this.name}:${++this.counter}`),
    			inheritedEventCount
    		});
    	}
    	/**
    	* Claim write ownership for an existing session.
    	* @param id - the session to claim.
    	* @throws {SessionAlreadyOwnedError} when an active write handle exists.
    	*/
    	claimWrite(id) {
    		if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id);
    		this.writers.set(id, null);
    	}
    	/**
    	* Roll a failed write open back.
    	* @param id - the session whose claim is dropped.
    	*/
    	releaseClaim(id) {
    		this.writers.delete(id);
    	}
    	/**
    	* The pending entry for a created-but-unmaterialized session, if any.
    	* @param id - the session to look up.
    	* @returns the pending header and in-memory revision.
    	*/
    	pendingOf(id) {
    		return this.pending.get(id);
    	}
    	/**
    	* Whether this process still tracks a created-but-unmaterialized session.
    	* @param id - the session to test.
    	* @returns true while the pending entry exists.
    	*/
    	hasPending(id) {
    		return this.pending.has(id);
    	}
    	/**
    	* Iterate the pending sessions for listing.
    	* @returns the pending entries, keyed by session id.
    	*/
    	pendingEntries() {
    		return this.pending.entries();
    	}
    	/**
    	* Drop a pending entry once the session materialized durably.
    	* @param id - the session that reached durable storage.
    	*/
    	materialized(id) {
    		this.pending.delete(id);
    	}
    	/**
    	* Track one open handle for teardown and, for a write handle, bind it as
    	* the session's live event route.
    	* @param handle - the just-constructed handle.
    	* @returns the same handle, for construction-site chaining.
    	*/
    	adopt(handle) {
    		this.openHandles.add(handle);
    		if (handle.access === "write") this.writers.set(handle.id, handle);
    		return handle;
    	}
    	/**
    	* Release one handle's bookkeeping on close. A write handle drops its
    	* ownership claim; a creator that never materialized leaves nothing behind —
    	* the session never existed.
    	* @param handle - the closing handle.
    	* @param materialized - whether the session reached durable storage.
    	*/
    	release(handle, materialized) {
    		this.openHandles.delete(handle);
    		if (handle.access !== "write") return;
    		this.writers.delete(handle.id);
    		if (!materialized) this.pending.delete(handle.id);
    	}
    	/**
    	* Drain and flush every active write handle — the service-wide durability
    	* barrier behind `SessionPersistence.flush`.
    	* @throws {AggregateError} naming each session whose flush failed; the
    	*   remaining handles still flush.
    	*/
    	async flushAll() {
    		const errors = [];
    		for (const writer of [...this.writers.values()]) {
    			if (writer === null) continue;
    			try {
    				await writer.drainLive();
    				await writer.flush();
    			} catch (error) {
    				if (error instanceof SessionHandleClosedError) continue;
    				errors.push(error);
    			}
    		}
    		if (errors.length > 0) throw new AggregateError(errors, `${this.name} flush failed`);
    	}
    	/**
    	* Install the backend's live session routing and teardown. Persistence
    	* enforces one active write handle per id, so the listeners route published
    	* sessions' events by id; the teardown effect closes every open handle —
    	* close drains the routed buffer — and aggregates failures. This provider
    	* owns no separate storage connection, so closing handles is the complete
    	* teardown. The returned effect removes listeners before closing handles.
    	* @param ctx - the backend's resource-owning context.
    	* @returns the disposer to run after persistence consumers finish unloading.
    	*/
    	install(ctx) {
    		const { writers, openHandles, name } = this;
    		return ctx.effect(function* () {
    			yield async () => {
    				const errors = [];
    				for (const handle of [...openHandles]) try {
    					await handle.close();
    				} catch (error) {
    					errors.push(error);
    				}
    				if (errors.length > 0) throw new AggregateError(errors, `${name} dispose failed`);
    			};
    			yield ctx.on("session/event", (session, event) => {
    				writers.get(session.id)?.enqueueLive(event, (error) => {
    					ctx.logger.warn(`session-persistence: background write for session "${session.id}" failed (buffered events retained): ${String(error)}`);
    				});
    			});
    			yield ctx.on("session/flush", (session) => {
    				const writer = writers.get(session.id);
    				// [NULL-EXIT 1/17] 合法无值 — 该 session 未注册 writer；宿主 `session/flush` 处理器返回 undefined = 无需 flush（不是失败）。
    				if (writer === null || writer === void 0) return void 0;
    				return (async () => {
    					await writer.drainLive();
    					await writer.flush();
    				})();
    			});
    			yield ctx.on("session/disposed", (session) => {
    				const writer = writers.get(session.id);
    				if (writer === null || writer === void 0) return;
    				writer.close().catch((error) => {
    					ctx.logger.warn(`session-persistence: final drain for session "${session.id}" failed: ${String(error)}`);
    				});
    			});
    		}, `${this.name} live routing and open handles`);
    	}
    };
    //#endregion
    //#region lib/types/win32.js
    /**
    * Windows durable namespace helpers for the JSONL backend.
    *
    * POSIX publishes a newly-created log by creating a directory entry and then
    * fsyncing the parent directory. Windows does not expose that parent-directory
    * fsync contract through Node, so the Windows path uses the native durable
    * namespace primitive instead: create a staging object in the target directory
    * and publish it with `MoveFileExW(..., MOVEFILE_WRITE_THROUGH)` without
    * replacement or cross-volume copy fallback.
    *
    * @module dsh-session-persistence-jsonl/win32
    */
    const MOVEFILE_WRITE_THROUGH = 8;
    const WAIT_OBJECT_0 = 0;
    const WAIT_TIMEOUT = 258;
    const ERROR_FILE_NOT_FOUND = 2;
    const ERROR_PATH_NOT_FOUND = 3;
    const ERROR_ACCESS_DENIED = 5;
    const ERROR_NOT_SAME_DEVICE = 17;
    const ERROR_SHARING_VIOLATION = 32;
    const ERROR_FILE_EXISTS = 80;
    const ERROR_INVALID_NAME = 123;
    const ERROR_ALREADY_EXISTS = 183;
    let bindings;
    /** Load the small Win32 API lazily so non-Windows processes never load Koffi. */
    async function win32() {
    	if (bindings !== void 0) return bindings;
    	const kernel32 = (await import("koffi")).default.load("kernel32.dll");
    	bindings = {
    		moveFileExW: kernel32.func("__stdcall", "MoveFileExW", "int", [
    			"str16",
    			"str16",
    			"uint"
    		]),
    		createSemaphoreW: kernel32.func("__stdcall", "CreateSemaphoreW", "intptr", [
    			"void*",
    			"int",
    			"int",
    			"str16"
    		]),
    		waitForSingleObject: kernel32.func("__stdcall", "WaitForSingleObject", "uint", ["intptr", "uint"]),
    		releaseSemaphore: kernel32.func("__stdcall", "ReleaseSemaphore", "int", [
    			"intptr",
    			"int",
    			"void*"
    		]),
    		closeHandle: kernel32.func("__stdcall", "CloseHandle", "int", ["intptr"]),
    		getLastError: kernel32.func("__stdcall", "GetLastError", "uint", [])
    	};
    	return bindings;
    }
    function errnoCode(win32Code) {
    	switch (win32Code) {
    		case ERROR_FILE_NOT_FOUND:
    		case ERROR_PATH_NOT_FOUND: return "ENOENT";
    		case ERROR_ACCESS_DENIED: return "EACCES";
    		case ERROR_NOT_SAME_DEVICE: return "EXDEV";
    		case ERROR_SHARING_VIOLATION: return "EBUSY";
    		case ERROR_FILE_EXISTS:
    		case ERROR_ALREADY_EXISTS: return "EEXIST";
    		case ERROR_INVALID_NAME: return "EINVAL";
    		default: return "EIO";
    	}
    }
    function win32Error(syscall, win32Code, path, dest) {
    	const code = errnoCode(win32Code);
    	const error = /* @__PURE__ */ new Error(`${syscall} ${code} (Win32 ${win32Code}): ${path} -> ${dest}`);
    	error.code = code;
    	error.errno = win32Code;
    	error.syscall = syscall;
    	error.path = path;
    	error.dest = dest;
    	error.win32Code = win32Code;
    	return error;
    }
    function isENOENT$1(error) {
    	return error?.code === "ENOENT";
    }
    function isEEXIST$1(error) {
    	return error?.code === "EEXIST";
    }
    async function assertDirectory(path) {
    	try {
    		if ((await stat(path === parse(path).root ? path : toNamespacedPath(path))).isDirectory()) return true;
    		const error = /* @__PURE__ */ new Error(`path exists but is not a directory: ${path}`);
    		error.code = "ENOTDIR";
    		error.path = path;
    		throw error;
    	} catch (error) {
    		if (isENOENT$1(error)) return false;
    		throw error;
    	}
    }
    /**
    * Publish `existing` at `replacement` with Windows write-through rename
    * semantics. The destination must not already exist; the move must stay within
    * the volume (no copy fallback flag is set).
    * @param existing - the synced staging path to move.
    * @param replacement - the final path, which must not already exist.
    */
    async function publishNewFileWin32(existing, replacement) {
    	const api = await win32();
    	if (api.moveFileExW(toNamespacedPath(existing), toNamespacedPath(replacement), MOVEFILE_WRITE_THROUGH) === 0) throw win32Error("MoveFileExW", api.getLastError(), existing, replacement);
    }
    /**
    * Acquire the session write lock as a named kernel semaphore (count 1) whose
    * name is derived from the canonical lock path. A kernel object never touches
    * the filesystem, so readers, searches, and directory removal proceed freely
    * while the lock is held; a second acquirer's zero-timeout wait times out
    * (`EBUSY`); and when the last handle closes — including on any process
    * death — the object is destroyed, so a successor's create starts fresh.
    * @param path - the lock file path the name is derived from (case-folded:
    *   Windows paths are case-insensitive).
    * @returns the open semaphore handle, released via {@link releaseLockHandleWin32}.
    */
    async function acquireLockHandleWin32(path) {
    	const api = await win32();
    	const name = `Local\\dsh-session-lock-${createHash("sha256").update(resolve(path).toLowerCase()).digest("hex")}`;
    	const handle = api.createSemaphoreW(null, 1, 1, name);
    	if (handle === 0) throw win32Error("CreateSemaphoreW", api.getLastError(), path, name);
    	const wait = api.waitForSingleObject(handle, 0);
    	if (wait === WAIT_OBJECT_0) return handle;
    	api.closeHandle(handle);
    	if (wait === WAIT_TIMEOUT) throw win32Error("WaitForSingleObject", ERROR_SHARING_VIOLATION, path, name);
    	throw win32Error("WaitForSingleObject", api.getLastError(), path, name);
    }
    /**
    * Release a lock from {@link acquireLockHandleWin32}: restore the semaphore
    * count and close the handle (the object dies with its last handle).
    * @param handle - the open semaphore handle.
    */
    async function releaseLockHandleWin32(handle) {
    	const api = await win32();
    	const released = api.releaseSemaphore(handle, 1, null);
    	const closed = api.closeHandle(handle);
    	if (released === 0 || closed === 0) throw win32Error("ReleaseSemaphore", api.getLastError(), `handle:${handle}`, `handle:${handle}`);
    }
    /**
    * Create `target` and its missing ancestors with durable Windows namespace
    * publication. Each missing directory is first created as a random staging
    * sibling, then moved to its final name with `MOVEFILE_WRITE_THROUGH`; races
    * with another creator are accepted only after verifying the winner is a
    * directory.
    * @param target - the absolute directory path to create durably when absent.
    */
    async function ensureDurableDirectoryWin32(target) {
    	const absolute = resolve(target);
    	const root = parse(absolute).root;
    	await assertDirectory(root);
    	const segments = absolute.slice(root.length).split(/[\\/]+/).filter((part) => part.length > 0);
    	let current = root;
    	for (const segment of segments) {
    		const next = join(current, segment);
    		if (!await assertDirectory(next)) await createLeafDirectoryWin32(current, next);
    		current = next;
    	}
    }
    async function createLeafDirectoryWin32(parent, target) {
    	const staging = await mkdtemp(toNamespacedPath(join(parent, ".dsh-mkdir-")));
    	try {
    		await publishNewFileWin32(staging, target);
    	} catch (error) {
    		await rm(staging, {
    			recursive: true,
    			force: true
    		});
    		if (isEEXIST$1(error) && await assertDirectory(target)) return;
    		throw error;
    	}
    }
    //#endregion
    //#region lib/types/lease.js
    /**
    * Cross-process write-ownership lock for one session's artifact directory,
    * held for the whole life of a write handle. The arbiter is the kernel:
    * POSIX takes a non-blocking `flock(2)` via native system support on `session.lock`
    * beside the log, and Windows holds a named kernel semaphore derived from
    * that path — never a file lock or handle, so readers, searches, and
    * directory removal proceed freely while the lock is held. Contention maps
    * to `SessionAlreadyOwnedError`; the kernel releases the lock when the
    * holder's descriptor or last object handle closes, including on any process
    * death, so a crashed holder never blocks a successor. A live but wedged
    * holder keeps the lock until its process exits: there is deliberately no
    * expiry that could expropriate a stalled writer whose resumed appends would
    * tear the log.
    * A POSIX lock names an inode, not a path, so after locking the holder
    * verifies the locked inode is still the file at the lock path and retries
    * otherwise: an unlinked-and-recreated lock file carries a fresh inode, and
    * a lock on the orphaned one proves nothing. Removing a live session's lock
    * file therefore forfeits exclusion on POSIX (nothing in the harness does
    * so); Windows has no lock file at all. Readers never touch the lock.
    * The lock is acquired at write-open of an existing artifact and, for a
    * created session, only right before its first materializing write — an
    * unmaterialized session has no filesystem footprint. Release never removes
    * the POSIX lock file: every acquired lock belongs to a materialized or
    * materializing session, and the surviving file keeps the stable inode later
    * lockers verify against. The browser worker stubs the native flock entry to
    * immediate success: it is single-process, so the in-process write claim
    * already excludes every writer.
    * @module @deepseek-ai/dsh-session-persistence-jsonl/lease
    */
    /** Base name of the kernel lock file inside a session's directory. */
    const LEASE_FILENAME = "session.lock";
    /** Whether a flock failure means another descriptor holds the lock. */
    function isLockContention(error) {
    	const code = error?.code;
    	return code === "EAGAIN" || code === "EWOULDBLOCK";
    }
    /**
    * One held write lock. Constructed only by {@link SessionWriteLease.acquire};
    * `release` closes the descriptor or handle, which is what releases the lock.
    */
    var SessionWriteLease = class SessionWriteLease {
    	held;
    	released = false;
    	constructor(held) {
    		this.held = held;
    	}
    	/**
    	* Acquire the session directory's kernel write lock.
    	* @param dir - the session's artifact directory (created if absent).
    	* @param id - the session the lock guards, for error identities.
    	* @returns the held lock.
    	* @throws {SessionAlreadyOwnedError} while another holder keeps the lock.
    	*/
    	static async acquire(dir, id) {
    		const path = join(dir, LEASE_FILENAME);
    		await mkdir(dir, {
    			recursive: true,
    			mode: 448
    		});
    		/* v8 ignore start -- native Windows coverage exercises this platform branch; Linux covers the POSIX peer */
    		if (process.platform === "win32") {
    			let handle;
    			try {
    				handle = await acquireLockHandleWin32(path);
    			} catch (error) {
    				if (error?.code === "EBUSY") throw new SessionAlreadyOwnedError(id);
    				throw error;
    			}
    			return new SessionWriteLease({
    				kind: "win32",
    				handle
    			});
    		}
    		/* v8 ignore stop */
    		for (let attempt = 0; attempt < 3; attempt += 1) {
    			const handle = await open(path, "w");
    			try {
    				try {
    					await tryLockExclusive(handle.fd);
    				} catch (error) {
    					if (isLockContention(error)) throw new SessionAlreadyOwnedError(id);
    					throw error;
    				}
    				const held = await handle.stat({ bigint: true });
    				const current = await stat(path, { bigint: true }).catch((error) => {
    					// [NULL-EXIT 2/17] 合法无值 — open 与 stat 之间文件消失（ENOENT）；acquire 的 3 次重试把「尚未发布」当正常竞态，抛错会提前中断重试语义。
    					if (error?.code === "ENOENT") return void 0;
    					throw error;
    				});
    				if (current !== void 0 && current.ino === held.ino && current.dev === held.dev) return new SessionWriteLease({
    					kind: "posix",
    					handle
    				});
    			} catch (error) {
    				await handle.close();
    				throw error;
    			}
    			await handle.close();
    		}
    		throw new SessionAlreadyOwnedError(id);
    	}
    	/**
    	* Release the kernel lock by closing its descriptor or handle. The POSIX
    	* lock file is never removed: every acquired lock belongs to a
    	* materialized or materializing session, and keeping the file preserves
    	* the stable inode later lockers verify against. Idempotent.
    	*/
    	async release() {
    		if (this.released) return;
    		this.released = true;
    		/* v8 ignore start -- native Windows coverage exercises this platform branch; Linux covers the POSIX peer */
    		if (this.held.kind === "win32") {
    			await releaseLockHandleWin32(this.held.handle);
    			return;
    		}
    		/* v8 ignore stop */
    		await this.held.handle.close();
    	}
    };
    //#endregion
    //#region lib/types/format.js
    /**
    * On-disk format helpers for the JSONL session-persistence backend: path
    * sanitization (a {@link SessionId} is an unvalidated branded string, so it
    * MUST be encoded before use in a path — no traversal, no collision), the
    * per-project/session directory layout, header-line (de)serialization, and the
    * truncation-repair offset computation.
    *
    * @module dsh-session-persistence-jsonl/format
    */
    /**
    * Return the artifact suffix for one physical encoding.
    * @param compression - configured JSONL artifact encoding.
    * @returns `.jsonl.zstd` for Zstandard or `.jsonl` for plaintext.
    */
    function logSuffix(compression) {
    	return `.jsonl${compressionSuffix(compression)}`;
    }
    function compressionSuffix(compression) {
    	return compression === "zstd" ? ".zstd" : "";
    }
    /**
    * Return the canonical filename for one immutable Session format generation.
    * Version zero retains the original suffix-only name; every later generation
    * carries a lowercase numeric `vN` component.
    * @param version - non-negative safe Session format version.
    * @param compression - configured JSONL artifact encoding.
    * @returns the generation filename inside one Session directory.
    */
    function generationLogFilename(version, compression) {
    	return `${sessionFormatLogFilename(version)}${compressionSuffix(compression)}`;
    }
    /**
    * Parse one canonical generation filename for the selected physical encoding.
    * Noncanonical, temporary, uppercase, leading-zero, and version-zero-tagged names do
    * not identify committed generations.
    * @param filename - one entry from a Session directory.
    * @param compression - configured JSONL artifact encoding.
    * @returns its format version, or `undefined` when the name is not canonical.
    */
    function parseGenerationLogFilename(filename, compression) {
    	const suffix = compressionSuffix(compression);
    	// [NULL-EXIT 3/17] 合法无值 — 非规范/临时/大写/前导零文件名不标识已提交代；目录扫描对每个 entry 都必须能探测。
    	if (!filename.endsWith(suffix)) return void 0;
    	return parseSessionFormatLogFilename(filename.slice(0, filename.length - suffix.length));
    }
    const HEADER_REQUIRED_KEYS = [
    	"type",
    	"version",
    	"id",
    	"createdAt",
    	"isSeeded",
    	"delegationDepth"
    ];
    const HEADER_OPTIONAL_KEYS = [
    	"cwd",
    	"parentSession",
    	"origin",
    	"agentPreset"
    ];
    const HEADER_KEYS = new Set([...HEADER_REQUIRED_KEYS, ...HEADER_OPTIONAL_KEYS]);
    /**
    * Refuse policy fields that never belong to a released Session header.
    * @param value - parsed physical header candidate.
    * @returns nothing after successful validation.
    */
    function assertNoRetiredHeaderFields(value) {
    	if (typeof value !== "object" || value === null) return;
    	if (Object.hasOwn(value, "sandboxMode") || Object.hasOwn(value, "approvalPolicy")) throw new Error("session header uses retired policy baseline fields");
    }
    /**
    * Build the header line object from a {@link SessionHeader}.
    * @param header - the immutable session metadata to serialize.
    * @param inheritedEventCount - exact inherited prefix length; required for a
    * seeded header and omitted only for an unseeded header.
    * @returns the `type: 'session'`-tagged line object, absent optional fields omitted (never null).
    */
    function toHeaderLine(header, inheritedEventCount) {
    	if (header.isSeeded && inheritedEventCount === void 0) throw new Error("seeded session header requires an inherited event count");
    	const cut = SessionLogOffset(inheritedEventCount ?? 0);
    	if (!header.isSeeded && cut !== 0) throw new Error("unseeded session header inherited event count must be 0");
    	return sessionFormatCatalog.encodeCurrentHeader({
    		...header,
    		delegationDepth: header.delegationDepth ?? 0
    	}, cut);
    }
    /**
    * Translate one current physical header into logical metadata and its cut.
    * @param line - the shape-checked first line of a log (see the `isHeaderLine` guard).
    * @returns logical Session metadata paired with the exact inherited prefix length.
    */
    function fromHeaderLine(line) {
    	return {
    		meta: {
    			version: SESSION_FORMAT_VERSION,
    			id: line.id,
    			createdAt: line.createdAt,
    			...line.cwd !== void 0 ? { cwd: line.cwd } : {},
    			...line.parentSession !== void 0 ? { parentSession: line.parentSession } : {},
    			isSeeded: line.isSeeded,
    			...line.origin !== void 0 ? { origin: line.origin } : {},
    			delegationDepth: line.delegationDepth,
    			...line.agentPreset !== void 0 ? { agentPreset: line.agentPreset } : {}
    		},
    		inheritedEventCount: SessionLogOffset(0)
    	};
    }
    /** Type guard: a parsed first line is a well-formed session header. */
    function isHeaderLine(value) {
    	return typeof value === "object" && value !== null && !Array.isArray(value) && HEADER_REQUIRED_KEYS.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => HEADER_KEYS.has(key)) && value.type === "session" && typeof value.version === "number" && typeof value.id === "string" && typeof value.createdAt === "number" && Number.isSafeInteger(value.createdAt) && value.createdAt >= 0 && !Object.is(value.createdAt, -0) && typeof value.delegationDepth === "number" && Number.isSafeInteger(value.delegationDepth) && value.delegationDepth >= 0 && !Object.is(value.delegationDepth, -0) && (value.cwd === void 0 || typeof value.cwd === "string" && isAbsolute(value.cwd)) && (value.parentSession === void 0 || typeof value.parentSession === "string") && typeof value.isSeeded === "boolean" && (value.origin === void 0 || value.origin === "subagent") && (value.agentPreset === void 0 || typeof value.agentPreset === "string");
    }
    /**
    * Encode an arbitrary string as a single safe path segment, injectively over ALL JS (UTF-16)
    * strings — including lone surrogates. A {@link SessionId} is an unvalidated branded string,
    * so this neutralizes `../`, absolute paths, NUL, and separators before any filesystem use.
    * Safe code units remain literal; every other unit, including `~`, becomes
    * `~XXXX`. Operating on code units preserves lone surrogates, while special-
    * casing `.` and `..` prevents traversal by an otherwise safe whole segment.
    *
    * @param raw - the string to encode; must be non-empty (throws on `''`).
    * @returns the escaped single path segment, decodable back to `raw`.
    */
    function encodeSegment(raw) {
    	if (raw.length === 0) throw new Error("cannot encode an empty path segment");
    	if (raw === ".") return "~002E";
    	if (raw === "..") return "~002E~002E";
    	let out = "";
    	for (let i = 0; i < raw.length; i++) {
    		const code = raw.charCodeAt(i);
    		const ch = String.fromCharCode(code);
    		if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    		else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
    	}
    	return out;
    }
    /**
    * Build the readable directory key for a project path.
    * Filesystem separators and drive separators become `-`; unsafe code units use
    * the same `~XXXX` escape as session ids. The key is bounded for filesystem
    * component limits. Separator replacement and truncation are intentionally
    * lossy, following the common human-navigable project-directory convention.
    * @param cwd - the session's project directory.
    * @returns a single filesystem-safe project directory name.
    */
    function projectKey(cwd) {
    	if (cwd.length === 0) throw new Error("cannot encode an empty project path");
    	let readable = "";
    	let separatorRun = false;
    	for (let i = 0; i < cwd.length; i++) {
    		const code = cwd.charCodeAt(i);
    		const ch = String.fromCharCode(code);
    		if (ch === "/" || ch === "\\" || ch === ":") {
    			if (!separatorRun) readable += "-";
    			separatorRun = true;
    		} else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
    			readable += ch;
    			separatorRun = false;
    		} else {
    			readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
    			separatorRun = false;
    		}
    	}
    	return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
    }
    /**
    * The configured root's human-navigable project directory. A configured root
    * may be local or shared; this grouping does not prescribe its deployment.
    * @param root - the backend's session root directory.
    * @param cwd - the session's project directory; `undefined` selects `_no-cwd`.
    * @returns the project directory path under `root`.
    */
    function projectDir(root, cwd) {
    	if (cwd === void 0) return join(root, "_no-cwd");
    	return join(root, projectKey(cwd));
    }
    /**
    * The directory owned by one session and available for future session-local
    * artifacts.
    * @param root - the backend's session root directory.
    * @param cwd - the session's project directory.
    * @param id - the session id, encoded to one safe path segment.
    * @returns the session directory beneath its project directory.
    */
    function sessionDir(root, cwd, id) {
    	return join(projectDir(root, cwd), encodeSegment(id));
    }
    /**
    * Build one immutable Session format generation path.
    * @param root - the backend's session root directory.
    * @param cwd - the session's project directory (`undefined` → `_no-cwd`).
    * @param id - the session id, path-encoded via {@link encodeSegment} before filesystem use.
    * @param version - physical Session format generation.
    * @param compression - physical artifact encoding and filename suffix.
    * @returns the selected generation's configured JSONL artifact path.
    */
    function generationLogPath(root, cwd, id, version, compression) {
    	return join(sessionDir(root, cwd, id), generationLogFilename(version, compression));
    }
    /**
    * Build the current generation's append target path for a Session.
    * @param root - the backend's session root directory.
    * @param cwd - the session's project directory (`undefined` → `_no-cwd`).
    * @param id - the session id, path-encoded via {@link encodeSegment} before filesystem use.
    * @param compression - physical artifact encoding and filename suffix.
    * @returns the current Session format generation path.
    */
    function logPath(root, cwd, id, compression) {
    	return generationLogPath(root, cwd, id, SESSION_FORMAT_VERSION, compression);
    }
    /**
    * Serialize a current event batch as JSONL lines (no trailing newline). Compact
    * Assistant streams are nested event data; every event occupies one row.
    *
    * **调用方必须先过 `assertWritableBatch`**：本函数对坏行没有任何防御
    * （`JSON.stringify(undefined)` → `undefined`、NaN seq → `null`），会把垃圾直接写进 JSONL。
    *
    * @param events - the batch to serialize, in log order.
    * @returns the batch's JSONL text; the writer adds the final newline.
    */
    function eventLines(events) {
    	return events.map(eventLine).join("\n");
    }
    /**
    * ## 写前必填校验（本副本新增：把「静默写坏」变成「显式拒绝」）
    *
    * ### 为什么需要
    *
    * 本副本的三个写入口 `persistBatch` / `materialize` / `appendLines` **原本零校验**：
    * 唯一的结构检查是句柄层的 `assertContiguous`（只查 seq 与 cursor 的关系），
    * 而存储层写入口可被直接调用（插件侧 `write-guard` / `agent-loop` 的
    * `appendUnstoredSuffix` 就走这条路）。坏批次一旦走到 `eventLines()`：
    *
    * - 非数组 → `events.map is not a function`（抛在序列化里，位置与原因无关）；
    * - `seq` 缺失/非数字 → `JSON.stringify` 把 `NaN`/`undefined` 行静默写成 `null`，
    *   落盘后**整份会话**在下次读取时才炸（而写盘已经发生，且 seq 空洞无法自愈）；
    * - `type` 缺失 → 宿主读取侧无法把行归类，同样是「写成功、读失败」。
    *
    * 这里是**唯一**在字节落盘前拦得住的位置，且只校验宿主 schema 本就要求的必填骨架：
    * 不新增语义、不改变任何合法批次的走向（合法批次只是多一次 O(n) 只读遍历）。
    *
    * ### 原因码（一个码 = 一个原因，无位移别名）
    *
    * | 码 | 触发 | 分类 |
    * |---|---|---|
    * | `WRITEBATCH-NOT-ARRAY` | `events` 不是数组 | 缺失/形态非法 |
    * | `WRITEBATCH-ROW-NOT-OBJECT` | 某行是 `null`/数组/原始值 | 缺失/形态非法 |
    * | `WRITEBATCH-SEQ-INVALID` | `seq` 不是非负安全整数 | 必填字段非法 |
    * | `WRITEBATCH-TYPE-INVALID` | `type` 不是非空字符串 | 必填字段非法 |
    *
    * @param events - 即将写盘的批次（`unknown`：正是要校验它）。
    * @param stage - 调用点（`persistBatch` | `materialize` | `appendLines`），写进错误信息便于定位。
    * @returns {void}
    * @throws {TypeError} 批次不满足必填骨架；消息 = 原因码 + `文件:函数名(stage)` + 现场字段。
    */
    function assertWritableBatch(events, stage) {
    	if (!Array.isArray(events)) {
    		throw new TypeError(`WRITEBATCH-NOT-ARRAY: lib/vendor/persistence-jsonl.js:assertWritableBatch(${stage}) events=${events === null ? "null" : typeof events}`);
    	}
    	for (let index = 0; index < events.length; index += 1) {
    		const event = events[index];
    		if (event === null || typeof event !== "object" || Array.isArray(event)) {
    			throw new TypeError(`WRITEBATCH-ROW-NOT-OBJECT: lib/vendor/persistence-jsonl.js:assertWritableBatch(${stage}) index=${index} row=${event === null ? "null" : Array.isArray(event) ? "array" : typeof event} batch=${events.length}`);
    		}
    		if (typeof event.seq !== "number" || !Number.isSafeInteger(event.seq) || event.seq < 0) {
    			throw new TypeError(`WRITEBATCH-SEQ-INVALID: lib/vendor/persistence-jsonl.js:assertWritableBatch(${stage}) index=${index} seq=${String(event.seq)} seqType=${typeof event.seq} type=${String(event.type)} batch=${events.length}`);
    		}
    		if (typeof event.type !== "string" || event.type === "") {
    			throw new TypeError(`WRITEBATCH-TYPE-INVALID: lib/vendor/persistence-jsonl.js:assertWritableBatch(${stage}) index=${index} seq=${event.seq} type=${String(event.type)} batch=${events.length}`);
    		}
    	}
    }
    /**
    * Serialize one current event as one JSONL record without its trailing newline.
    * @param event - current event to encode.
    * @returns one physical JSON record.
    */
    function eventLine(event) {
    	return JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event));
    }
    /**
    * Refuse a header carrying a format version this build does not read BEFORE
    * validating the current header shape or decoding any event row: a future
    * format need not satisfy this build's structural checks at all, and its user
    * must see "upgrade the harness", never "corrupt session log".
    * @param parsed - the JSON-parsed first line of a session artifact.
    */
    function refuseForeignFormatVersion(parsed) {
    	const { version, id } = parsed;
    	if (typeof version !== "number" || version === SESSION_FORMAT_VERSION) return;
    	throw new SessionFormatUnsupportedError(sessionFormatVersionRefusal(typeof id === "string" ? id : String(id), version));
    }
    /** Parse one complete header record supplied independently from event rows. */
    function parseHeaderRecord(record) {
    	if (record.length === 0 || record.at(-1) !== 10 || record.indexOf(10) !== record.length - 1) throw new Error("empty or header-less session log");
    	let parsed;
    	try {
    		parsed = JSON.parse(record.subarray(0, -1).toString("utf8"));
    	} catch {
    		throw new Error("corrupt session log: header line is not valid JSON");
    	}
    	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("corrupt session log: first line is not a JSON object");
    	refuseForeignFormatVersion(parsed);
    	assertNoRetiredHeaderFields(parsed);
    	if (!isHeaderLine(parsed)) throw new Error("corrupt session log: first line is not a session header");
    	let restore;
    	try {
    		restore = sessionFormatCatalog.createRestore(parsed, {
    			recovery: "strict",
    			validation: "transformed"
    		});
    	} catch {
    		/* v8 ignore next -- isHeaderLine matches the current codec; this preserves classification if it tightens. */
    		throw new Error("corrupt session log: first line is not a session header");
    	}
    	return {
    		meta: fromHeaderLine(parsed).meta,
    		restore
    	};
    }
    /**
    * Incrementally scan complete JSONL event records after an independently
    * supplied header record. Newline search and byte offsets stay on raw buffers;
    * only complete records are decoded to UTF-8. A fragment crossing writes is
    * copied because a decoder may reuse its output buffer after `write()` returns.
    */
    var SessionLogScanner = class {
    	recovery;
    	meta;
    	restore;
    	eventCount = 0;
    	fragments = [];
    	fragmentBytes = 0;
    	inputBytes;
    	committedBytes;
    	eventLine = 0;
    	issue;
    	finished = false;
    	/**
    	* Create an event scanner from exactly one newline-terminated header record.
    	* @param headerRecord - the complete first JSONL record, including its newline.
    	*/
    	constructor(headerRecord, recovery = "recoverable") {
    		this.recovery = recovery;
    		const parsed = parseHeaderRecord(headerRecord);
    		this.meta = parsed.meta;
    		this.restore = parsed.restore;
    		this.inputBytes = headerRecord.length;
    		this.committedBytes = headerRecord.length;
    	}
    	/**
    	* Consume the next raw plaintext chunk, retaining only an incomplete final record.
    	* @param chunk - bytes immediately following all previously supplied bytes.
    	*/
    	write(chunk) {
    		if (this.finished) throw new Error("cannot write to a finished session log scanner");
    		const chunkStart = this.inputBytes;
    		this.inputBytes += chunk.length;
    		let lineStart = 0;
    		for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, lineStart)) {
    			const fragment = chunk.subarray(lineStart, newline);
    			let line = fragment;
    			if (this.fragments.length > 0) {
    				if (fragment.length > 0) this.fragments.push(fragment);
    				line = Buffer.concat(this.fragments, this.fragmentBytes + fragment.length);
    				this.fragments = [];
    				this.fragmentBytes = 0;
    			}
    			this.consumeEventLine(line, chunkStart + newline + 1);
    			lineStart = newline + 1;
    		}
    		if (lineStart < chunk.length) {
    			const fragment = Buffer.from(chunk.subarray(lineStart));
    			this.fragments.push(fragment);
    			this.fragmentBytes += fragment.length;
    		}
    	}
    	/**
    	* Snapshot progress before appending a recoverable torn-frame prefix.
    	* @returns byte, committed-prefix, and expanded-event cursors.
    	*/
    	checkpoint() {
    		return {
    			inputBytes: this.inputBytes,
    			committedBytes: this.committedBytes,
    			eventCount: SessionLogOffset(this.eventCount)
    		};
    	}
    	/**
    	* Finish scanning, ignoring a final record without a newline as a torn tail.
    	* @returns the header, contiguous event prefix, and safe truncation offset.
    	*/
    	finish() {
    		this.finished = true;
    		const artifact = this.restore.finish();
    		assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);
    		return {
    			meta: this.meta,
    			inheritedEventCount: SessionLogOffset(artifact.inheritedEventCount),
    			events: artifact.events,
    			committedBytes: this.committedBytes
    		};
    	}
    	/** Decode one complete event row and update the contiguous prefix. */
    	consumeEventLine(line, endByte) {
    		this.eventLine += 1;
    		let decoded;
    		try {
    			decoded = JSON.parse(line.toString("utf8"));
    		} catch {
    			const issue = /* @__PURE__ */ new Error(`corrupt session log: unparsable committed event at line ${this.eventLine}`);
    			if (this.recovery === "strict") throw issue;
    			this.issue ??= issue;
    			return;
    		}
    		try {
    			assertV4RowAdmission(decoded, KNOWN_SESSION_EVENT_TYPES);
    		} catch (error) {
    			if (error instanceof SessionFormatUnsupportedMigrationError$1) throw new SessionFormatUnsupportedError(error.message);
    			throw error;
    		}
    		if (this.issue !== void 0) {
    			if (typeof decoded === "object" && decoded !== null && decoded.type === "turn/end") throw this.issue;
    			return;
    		}
    		try {
    			this.restore.decodeRow(decoded);
    		} catch (error) {
    			/* v8 ignore next -- every production Session format decoder rejects with Error. */
    			const detail = error instanceof Error ? error.message : String(error);
    			const issue = new Error(`corrupt session log: invalid committed event at line ${this.eventLine}: ${detail}`, { cause: error });
    			if (this.recovery === "strict") throw issue;
    			this.issue = issue;
    			if (typeof decoded === "object" && decoded !== null && decoded.type === "turn/end") throw issue;
    			return;
    		}
    		this.eventCount += 1;
    		this.committedBytes = endByte;
    	}
    };
    /**
    * Parse a complete or torn JSONL buffer into its preserved event prefix. This
    * compatibility wrapper supplies the first record separately, then delegates
    * event rows to {@link SessionLogScanner}.
    *
    * @param buffer - the raw bytes of the log file (header line first).
    * @returns the header, preserved event prefix, and byte offset safe to append at.
    */
    function scanLog(buffer) {
    	const headerEnd = buffer.indexOf(10);
    	if (headerEnd === -1) throw new Error("empty or header-less session log");
    	const scanner = new SessionLogScanner(buffer.subarray(0, headerEnd + 1));
    	scanner.write(buffer.subarray(headerEnd + 1));
    	return scanner.finish();
    }
    //#endregion
    //#region lib/types/zstd-private-decoder.js
    /**
    * Node-private synchronous Zstandard frame decoder optimization.
    * @module dsh-session-persistence-jsonl/zstd-private-decoder
    */
    const DECODE_CHUNK_SIZE = 1024 * 1024;
    /** Return the stream with its observed private Node contract, or reject that optimization. */
    function privateZstdStream(stream) {
    	const candidate = stream;
    	const handle = candidate._handle;
    	const errorKey = Reflect.ownKeys(stream).find((key) => typeof key === "symbol" && key.description === "kError");
    	/* v8 ignore next -- one test runtime exposes one Node-private shape; the Node 24/26 matrix checks compatibility. */
    	// [NULL-EXIT 4/17] 合法无值 — Node 私有 handle 形状不符（Node 24/26 差异）⇒ 放弃该优化，回落公开解码器（文档化 "reject that optimization"）。
    	if (typeof handle !== "object" || handle === null || typeof handle.writeSync !== "function" || !(candidate._writeState instanceof Uint32Array) || candidate._writeState.length < 2 || typeof candidate._defaultFlushFlag !== "number" || errorKey === void 0 || candidate[errorKey] !== null) return void 0;
    	return {
    		stream,
    		errorKey
    	};
    }
    /**
    * Synchronous multi-frame decoder backed by one Node Zstd stream handle. Node
    * exposes synchronous decoding only as a one-shot API, so this adapter uses
    * the stream's private handle contract to reuse its native context and output
    * chunks across frames.
    */
    var NodePrivateZstdFrameDecoder = class NodePrivateZstdFrameDecoder {
    	stream;
    	errorKey;
    	output = Buffer.allocUnsafe(DECODE_CHUNK_SIZE);
    	decoderError;
    	started = false;
    	closed = false;
    	constructor(stream, errorKey) {
    		this.stream = stream;
    		this.errorKey = errorKey;
    		this.stream.on("error", (error) => {
    			this.decoderError ??= error;
    		});
    	}
    	/**
    	* Create the optimized decoder when this Node release exposes the expected
    	* private stream shape.
    	* @returns a shared decoder, or `undefined` when callers must use the public fallback.
    	*/
    	static create() {
    		const stream = createZstdDecompress({ chunkSize: DECODE_CHUNK_SIZE });
    		const privateAccess = privateZstdStream(stream);
    		/* v8 ignore next -- reached only when a supported Node release changes its private stream shape. */
    		if (privateAccess !== void 0) return new NodePrivateZstdFrameDecoder(privateAccess.stream, privateAccess.errorKey);
    		/* v8 ignore next -- the active Node runtime passed the private-shape probe above. */
    		stream.close();
    	}
    	/** @inheritdoc */
    	*decode(source, frames) {
    		if (this.started) throw new Error("Zstandard frame decoder was already started");
    		if (this.closed) throw new Error("cannot start a closed Zstandard frame decoder");
    		this.started = true;
    		try {
    			for (const frame of frames) try {
    				yield this.decodeFrame(source.subarray(frame.start, frame.end));
    			} catch (error) {
    				throw new Error(`corrupt Zstandard session log: frame at byte ${frame.start} failed validation`, { cause: error });
    			}
    		} finally {
    			this.close();
    		}
    	}
    	/** Decode one frame; its returned scratch view remains valid until the next call. */
    	decodeFrame(input) {
    		const handle = this.stream._handle;
    		/* v8 ignore next -- decode() rejects closed instances before entering this private frame operation. */
    		if (this.closed || handle === null) throw new Error("cannot decode with a closed Zstandard frame decoder");
    		let inputOffset = 0;
    		let inputRemaining = input.length;
    		let outputBytes = 0;
    		const fullChunks = [];
    		for (;;) {
    			handle.writeSync(this.stream._defaultFlushFlag, input, inputOffset, inputRemaining, this.output, 0, this.output.length);
    			if (this.decoderError !== void 0) throw this.decoderError;
    			const internalError = this.stream[this.errorKey];
    			if (internalError !== null) {
    				if (internalError instanceof Error) throw internalError;
    				throw new Error("Zstandard decoder exposed a non-Error internal failure");
    			}
    			const outputAfter = this.stream._writeState[0];
    			const inputAfter = this.stream._writeState[1];
    			const consumed = inputRemaining - inputAfter;
    			const produced = this.output.length - outputAfter;
    			if (produced > 0) {
    				outputBytes += produced;
    				/* v8 ignore next -- Buffer cannot materialize a frame beyond its own process-wide maximum length. */
    				if (outputBytes > constants$1.MAX_LENGTH) throw new Error(`Zstandard frame output exceeds ${constants$1.MAX_LENGTH} bytes`);
    			}
    			if (outputAfter !== 0) {
    				/* v8 ignore next -- structurally scanned ranges contain exactly one complete frame and no trailing bytes. */
    				if (inputAfter !== 0) throw new Error("Zstandard frame decoder left trailing input");
    				const finalChunk = this.output.subarray(0, produced);
    				if (fullChunks.length === 0) return finalChunk;
    				if (produced > 0) fullChunks.push(Buffer.from(finalChunk));
    				const onlyChunk = fullChunks[0];
    				return fullChunks.length === 1 ? onlyChunk : Buffer.concat(fullChunks, outputBytes);
    			}
    			fullChunks.push(Buffer.from(this.output));
    			inputOffset += consumed;
    			inputRemaining = inputAfter;
    		}
    	}
    	/** @inheritdoc */
    	close() {
    		if (this.closed) return;
    		this.closed = true;
    		this.stream.close();
    	}
    };
    //#endregion
    //#region lib/types/zstd-public-decoder.js
    /**
    * Public-API synchronous Zstandard frame decoder fallback.
    * @module dsh-session-persistence-jsonl/zstd-public-decoder
    */
    /** Multi-frame adapter built exclusively from Node's supported one-shot API. */
    var PublicZstdFrameDecoder = class {
    	started = false;
    	closed = false;
    	/** @inheritdoc */
    	*decode(source, frames) {
    		if (this.started) throw new Error("Zstandard frame decoder was already started");
    		if (this.closed) throw new Error("cannot start a closed Zstandard frame decoder");
    		this.started = true;
    		try {
    			for (const { start, end } of frames) {
    				let decoded;
    				try {
    					decoded = zstdDecompressSync(source.subarray(start, end));
    				} catch (error) {
    					throw new Error(`corrupt Zstandard session log: frame at byte ${start} failed validation`, { cause: error });
    				}
    				yield decoded;
    			}
    		} finally {
    			this.close();
    		}
    	}
    	/** @inheritdoc */
    	close() {
    		this.closed = true;
    	}
    };
    //#endregion
    //#region lib/types/zstd.js
    /**
    * Zstandard frame primitives for the JSONL persistence backend. The backend
    * owns a concatenated-frame container so it can append and recover batches
    * without exposing compression mechanics through the persistence seam.
    * @module dsh-session-persistence-jsonl/zstd
    */
    const ZSTD_MAGIC = 4247762216;
    const zstdCompressAsync = promisify(zstdCompress);
    const zstdDecompressAsync = promisify(zstdDecompress);
    const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
    const INCOMPLETE_FRAME_OPTIONS = { finishFlush: constants.ZSTD_e_flush };
    /**
    * Locate complete frames without decompressing their blocks. Invalid complete
    * structure rejects; EOF inside the final frame returns its start for repair.
    * @param buffer - complete bytes currently present in the session artifact.
    * @param maxFrames - optional complete-frame limit for metadata-only readers.
    * @returns complete frame ranges and an optional incomplete-final-frame start.
    */
    function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
    	const frames = [];
    	let offset = 0;
    	while (offset < buffer.length) {
    		const start = offset;
    		if (buffer.length - offset < 4) return {
    			frames,
    			tornStart: start
    		};
    		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    		offset += 4;
    		if (offset === buffer.length) return {
    			frames,
    			tornStart: start
    		};
    		const descriptor = buffer.readUInt8(offset);
    		offset += 1;
    		if ((descriptor & 24) !== 0) throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    		const contentSizeFlag = descriptor >>> 6;
    		const singleSegment = (descriptor & 32) !== 0;
    		const checksum = (descriptor & 4) !== 0;
    		const dictionaryFlag = descriptor & 3;
    		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    		const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
    		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    		if (buffer.length - offset < remainingHeaderBytes) return {
    			frames,
    			tornStart: start
    		};
    		offset += remainingHeaderBytes;
    		for (;;) {
    			if (buffer.length - offset < 3) return {
    				frames,
    				tornStart: start
    			};
    			const blockHeader = buffer.readUIntLE(offset, 3);
    			offset += 3;
    			const lastBlock = (blockHeader & 1) !== 0;
    			const blockType = blockHeader >>> 1 & 3;
    			const blockSize = blockHeader >>> 3;
    			if (blockType === 3) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
    			const payloadBytes = blockType === 1 ? 1 : blockSize;
    			if (buffer.length - offset < payloadBytes) return {
    				frames,
    				tornStart: start
    			};
    			offset += payloadBytes;
    			if (lastBlock) break;
    		}
    		if (checksum) {
    			if (buffer.length - offset < 4) return {
    				frames,
    				tornStart: start
    			};
    			offset += 4;
    		}
    		frames.push({
    			start,
    			end: offset
    		});
    		if (frames.length === maxFrames) return { frames };
    	}
    	return { frames };
    }
    /**
    * Compress one independently decodable, checksummed Zstandard frame.
    * @param input - JSONL bytes for a header or durable event batch.
    * @returns the complete encoded frame.
    */
    async function compressZstdFrame(input) {
    	return zstdCompressAsync(input, CHECKSUM_OPTIONS);
    }
    /**
    * Decompress one complete frame and validate its checksum.
    * @param input - one structurally complete Zstandard frame.
    * @returns the frame plaintext.
    */
    async function decompressZstdFrame(input) {
    	return zstdDecompressAsync(input);
    }
    /**
    * Select the shared private decoder when the running Node 24/26 shape is
    * compatible, otherwise preserve correctness with the public one-shot API.
    * @returns a synchronous decoder with an implementation-independent lifecycle.
    */
    function createZstdFrameDecoder() {
    	return NodePrivateZstdFrameDecoder.create() ?? new PublicZstdFrameDecoder();
    }
    /**
    * Recover available plaintext from a structurally incomplete final frame.
    * `ZSTD_e_flush` deliberately suppresses final-frame and checksum completion;
    * callers must establish the torn frame boundary before using this helper.
    * @param input - available bytes from a known incomplete Zstandard frame.
    * @returns plaintext produced from the available input.
    */
    async function decompressZstdPrefix(input) {
    	return zstdDecompressAsync(input, INCOMPLETE_FRAME_OPTIONS);
    }
    //#endregion
    //#region lib/types/migration-verifier.js
    /** Isolated verification for a staged or competing current JSONL generation. */
    /** Process-wide memory bound for full-generation verification isolates. */
    const MAX_CONCURRENT_VERIFIERS = 2;
    var VerificationScheduler = class {
    	active = 0;
    	waiting = [];
    	async run(operation, signal) {
    		const permit = this.acquire(signal);
    		if (permit !== void 0) await permit;
    		try {
    			signal?.throwIfAborted();
    			return await operation();
    		} finally {
    			this.release();
    		}
    	}
    	acquire(signal) {
    		signal?.throwIfAborted();
    		if (this.active < MAX_CONCURRENT_VERIFIERS) {
    			this.active += 1;
    			return;
    		}
    		return new Promise((resolve, reject) => {
    			const waiter = { grant: () => {
    				signal?.removeEventListener("abort", abort);
    				resolve();
    			} };
    			const abort = () => {
    				const index = this.waiting.indexOf(waiter);
    				this.waiting.splice(index, 1);
    				reject(verifierAbortError(signal));
    			};
    			this.waiting.push(waiter);
    			signal?.addEventListener("abort", abort, { once: true });
    		});
    	}
    	release() {
    		const next = this.waiting.shift();
    		if (next === void 0) {
    			this.active -= 1;
    			return;
    		}
    		next.grant();
    	}
    };
    const verificationScheduler = new VerificationScheduler();
    function workerSpawn(request) {
    	/* v8 ignore next 3 -- built-worker coverage owns the bundled path. */
    	if (!import.meta.url.endsWith(".ts")) return {
    		entry: new URL("./worker.cjs", import.meta.url),
    		options: {
    			workerData: request,
    			execArgv: []
    		}
    	};
    	const workerEntry = new URL("./worker.ts", import.meta.url);
    	const bootstrap = [
    		`import { register as registerEsm } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}`,
    		`import { register as registerCjs } from ${JSON.stringify(import.meta.resolve("tsx/cjs/api"))}`,
    		"registerCjs()",
    		"registerEsm()",
    		`await import(${JSON.stringify(workerEntry.href)})`
    	].join("\n");
    	return {
    		entry: new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`),
    		options: {
    			workerData: request,
    			execArgv: []
    		}
    	};
    }
    /**
    * Verify one current generation in a fresh Worker Thread.
    * @param path - staged or competing current-generation path.
    * @param compression - configured physical encoding.
    * @param expectedId - Session id expected in the decoded header.
    * @param expectedEventCount - exact logical event count expected after decoding.
    * @param expectedPrefix - verified physical prefix; an append tail may be present and is not validated.
    * @param signal - optional cancellation for scheduler wait and Worker execution.
    * @returns the worker's physical identity and digest after its natural zero exit.
    */
    function verifyCurrentGenerationInWorker(path, compression, expectedId, expectedEventCount, expectedPrefix, signal) {
    	return verificationScheduler.run(() => runVerificationWorker(path, compression, expectedId, expectedEventCount, expectedPrefix, signal), signal);
    }
    function runVerificationWorker(path, compression, expectedId, expectedEventCount, expectedPrefix, signal) {
    	signal?.throwIfAborted();
    	const { entry, options } = workerSpawn({
    		path,
    		compression,
    		expectedId,
    		expectedEventCount,
    		...expectedPrefix === void 0 ? {} : { expectedPrefix }
    	});
    	const worker = new Worker(entry, options);
    	return new Promise((resolve, reject) => {
    		let settled = false;
    		let success;
    		const cleanup = () => {
    			signal?.removeEventListener("abort", abort);
    		};
    		const fail = (error) => {
    			/* v8 ignore next -- a late error/exit races only after another terminal callback settled. */
    			if (settled) return;
    			settled = true;
    			cleanup();
    			worker.terminate().then(() => {
    				reject(error);
    			}, (cleanup) => {
    				reject(new AggregateError([error, cleanup], "migration verifier termination failed"));
    			});
    		};
    		worker.once("message", (value) => {
    			/* v8 ignore next -- a duplicate message races only after another terminal callback settled. */
    			if (settled) return;
    			if (typeof value !== "object" || value === null || typeof value.ok !== "boolean") {
    				fail(/* @__PURE__ */ new Error("migration verifier returned an invalid response"));
    				return;
    			}
    			const response = value;
    			if (!response.ok) {
    				const error = new Error(response.message);
    				if (response.stack !== void 0) error.stack = response.stack;
    				fail(error);
    				return;
    			}
    			success = response;
    		});
    		worker.once("error", fail);
    		worker.once("exit", (code) => {
    			if (settled) return;
    			settled = true;
    			cleanup();
    			if (success === void 0) reject(/* @__PURE__ */ new Error(`migration verifier exited before reporting a result (code ${code})`));
    			else if (code !== 0) reject(/* @__PURE__ */ new Error(`migration verifier exited after reporting a result (code ${code})`));
    			else resolve(success.result);
    		});
    		const abort = () => {
    			fail(verifierAbortError(signal));
    		};
    		signal?.addEventListener("abort", abort, { once: true });
    	});
    }
    function verifierAbortError(signal) {
    	const reason = signal?.reason;
    	return reason instanceof Error ? reason : new Error("migration verifier aborted", { cause: reason });
    }
    //#endregion
    //#region lib/types/generation.js
    /**
    * Durable whole-generation publication for JSONL Session artifacts.
    *
    * Format packages transform parsed JSON values. This module owns the physical
    * encoding, exact source identity, immutable generation files, and exclusive
    * current-generation publication for both configured JSONL suffixes.
    * @module @deepseek-ai/dsh-session-persistence-jsonl/generation
    */
    /** Internal scheduling bounds: preserve old decode cadence and cap each synchronous encode slice. */
    const MIGRATION_DECODE_YIELD_INTERVAL_MS = 500;
    const MIGRATION_WORK_CHUNK_BYTES = 1024 * 1024;
    const MIGRATION_WRITE_CHUNK_BYTES = 4 * 1024 * 1024;
    const ZSTD_CHECKSUM_OPTIONS = {
    	chunkSize: MIGRATION_WORK_CHUNK_BYTES,
    	params: { [constants.ZSTD_c_checksumFlag]: 1 }
    };
    /** A historical source changed after its single decode and migration pass. */
    var JsonlGenerationSourceChangedError = class extends Error {
    	path;
    	name = "JsonlGenerationSourceChangedError";
    	/** @param path - historical generation whose revision changed. */
    	constructor(path) {
    		super(`historical session generation changed during migration: "${path}"`);
    		this.path = path;
    	}
    };
    /** A historical artifact is intact, but the format edge refuses its contents. */
    var JsonlGenerationUnsupportedMigrationError = class extends Error {
    	fromVersion;
    	reason;
    	name = "JsonlGenerationUnsupportedMigrationError";
    	/**
    	* @param fromVersion - unchanged source generation version.
    	* @param reason - format-edge refusal.
    	*/
    	constructor(fromVersion, reason) {
    		super(reason.message, { cause: reason });
    		this.fromVersion = fromVersion;
    		this.reason = reason;
    	}
    };
    /** A current-generation filename already names different or invalid bytes. */
    var JsonlGenerationTargetConflictError = class extends Error {
    	path;
    	reason;
    	name = "JsonlGenerationTargetConflictError";
    	/**
    	* @param path - immutable target that prevented exclusive publication.
    	* @param reason - why the existing target cannot be accepted.
    	*/
    	constructor(path, reason) {
    		super(`current session generation already exists at "${path}": ${reason.message}`, { cause: reason });
    		this.path = path;
    		this.reason = reason;
    	}
    };
    const defaultFileSystem = {
    	open: (path, flags, mode) => open(path, flags, mode),
    	readFile: (path, signal) => readFile(path, signal === void 0 ? void 0 : { signal }),
    	readdir: (path) => readdir(path),
    	stat: (path) => stat(path, { bigint: true }),
    	lstat: (path) => lstat(path),
    	link,
    	rm: (path) => rm(path, { force: true })
    };
    const defaultInternals = {
    	fs: defaultFileSystem,
    	randomToken: () => randomBytes(8).toString("hex"),
    	platform: process.platform,
    	publishNewWin32: publishNewFileWin32,
    	barrier: () => {}
    };
    function isEEXIST(error) {
    	return error?.code === "EEXIST";
    }
    /** Whether a filesystem-owned failure should retain its original errno and path. */
    function isErrnoException$1(error) {
    	return typeof error?.code === "string";
    }
    function identity(value) {
    	return [
    		value.dev,
    		value.ino,
    		value.size,
    		value.mtimeNs,
    		value.ctimeNs
    	].join(":");
    }
    /**
    * Read one stable revision of a JSONL file with a single retry. If an append
    * overlaps both reads, return the second read's committed pre-read prefix
    * instead of starving behind a continuous writer.
    * @param path - the generation file to read.
    * @param signal - optional cancellation for the stat/read work.
    * @returns the stable bytes (or the committed prefix) and their stat identity.
    */
    async function readStableJsonlFile(path, signal) {
    	return defaultGenerationRuntime.readStable(path, signal);
    }
    async function readStableSnapshot(path, signal, fs) {
    	signal?.throwIfAborted();
    	let before = await fs.stat(path);
    	for (let attempt = 0;; attempt += 1) {
    		const bytes = await fs.readFile(path, signal);
    		signal?.throwIfAborted();
    		const after = await fs.stat(path);
    		if (identity(before) === identity(after)) {
    			signal?.throwIfAborted();
    			return {
    				bytes,
    				identity: after
    			};
    		}
    		if (attempt === 1) return {
    			bytes: bytes.subarray(0, Number(before.size)),
    			identity: before
    		};
    		before = after;
    	}
    }
    /** Parse the version discriminator without validating any version-specific field. */
    function storedVersion(header) {
    	if (typeof header !== "object" || header === null || Array.isArray(header)) throw new Error("corrupt session log: first line is not a JSON object");
    	const version = header.version;
    	if (!Number.isSafeInteger(version) || version < 0 || Object.is(version, -0)) throw new Error("corrupt session log: header version is not a non-negative safe integer");
    	return version;
    }
    function parseJson(text, subject) {
    	try {
    		return JSON.parse(text);
    	} catch (error) {
    		throw new Error(`corrupt session log: ${subject} is not valid JSON`, { cause: error });
    	}
    }
    /** Incremental JSONL parser that retains only one cross-frame record fragment. */
    var MigratingJsonlRows = class {
    	restore;
    	fragments = [];
    	fragmentBytes = 0;
    	rowIndex = 0;
    	issue;
    	constructor(restore) {
    		this.restore = restore;
    	}
    	/** Consume plaintext bytes following the independently decoded header. */
    	write(chunk) {
    		let lineStart = 0;
    		for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, lineStart)) {
    			const fragment = chunk.subarray(lineStart, newline);
    			let line = fragment;
    			if (this.fragments.length > 0) {
    				if (fragment.length > 0) this.fragments.push(fragment);
    				line = Buffer.concat(this.fragments, this.fragmentBytes + fragment.length);
    				this.fragments = [];
    				this.fragmentBytes = 0;
    			}
    			this.consume(line);
    			lineStart = newline + 1;
    		}
    		if (lineStart < chunk.length) {
    			const fragment = Buffer.from(chunk.subarray(lineStart));
    			this.fragments.push(fragment);
    			this.fragmentBytes += fragment.length;
    		}
    	}
    	/** Refuse a record fragment left by structurally complete Zstandard frames. */
    	assertCompleteFramesEndOnRecord() {
    		if (this.fragments.length > 0) throw new Error("corrupt Zstandard session log: complete frame contains a torn JSONL record");
    	}
    	finish() {
    		return this.restore.finish();
    	}
    	consume(line) {
    		const index = this.rowIndex;
    		this.rowIndex += 1;
    		let row;
    		try {
    			row = parseJson(line.toString("utf8"), `row ${index + 1}`);
    		} catch (error) {
    			this.issue ??= asError(error);
    			return;
    		}
    		if (this.issue !== void 0) {
    			if (typeof row === "object" && row !== null && row.type === "turn/end") throw this.issue;
    			return;
    		}
    		this.restore.decodeRow(row);
    	}
    };
    async function startMigrationStream(headerRecord, sourceVersion, format, validateHistoricalHeader) {
    	const value = parseJson(headerRecord.subarray(0, -1).toString("utf8"), "header line");
    	const version = storedVersion(value);
    	if (version !== sourceVersion) throw new Error(`resolved JSONL source filename identifies v${sourceVersion}, but its header identifies v${version}`);
    	const header = value;
    	const validation = validateHistoricalHeader?.(header);
    	if (validation !== void 0) await validation;
    	return { parser: new MigratingJsonlRows(format.createRestore(header)) };
    }
    async function consumeMigrationBytes(rows, chunks, signal) {
    	signal?.throwIfAborted();
    	let yieldDeadline = performance.now() + MIGRATION_DECODE_YIELD_INTERVAL_MS;
    	for (const bytes of chunks) for (let offset = 0; offset < bytes.length; offset += MIGRATION_WORK_CHUNK_BYTES) {
    		rows.write(bytes.subarray(offset, offset + MIGRATION_WORK_CHUNK_BYTES));
    		if (performance.now() < yieldDeadline) continue;
    		await scheduler.yield();
    		signal?.throwIfAborted();
    		yieldDeadline = performance.now() + MIGRATION_DECODE_YIELD_INTERVAL_MS;
    	}
    }
    async function decodeStreamingMigration(bytes, compression, sourceVersion, format, validateHistoricalHeader, signal) {
    	signal?.throwIfAborted();
    	if (compression === "none") {
    		const headerEnd = bytes.indexOf(10);
    		if (headerEnd === -1) throw new Error("empty or header-less session log");
    		const stream = await startMigrationStream(bytes.subarray(0, headerEnd + 1), sourceVersion, format, validateHistoricalHeader);
    		signal?.throwIfAborted();
    		const bodyEnd = bytes.lastIndexOf(10);
    		if (bodyEnd > headerEnd) await consumeMigrationBytes(stream.parser, [bytes.subarray(headerEnd + 1, bodyEnd + 1)], signal);
    		return stream.parser.finish();
    	}
    	const { frames, tornStart } = scanZstdFrames(bytes);
    	if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
    	const decoder = createZstdFrameDecoder();
    	try {
    		const decoded = decoder.decode(bytes, frames);
    		const first = decoded.next();
    		/* v8 ignore next -- a non-empty structural frame list yields once or throws. */
    		if (first.done) throw new Error("empty or header-less Zstandard session log");
    		assertIndependentHeaderFrame(first.value);
    		const stream = await startMigrationStream(first.value, sourceVersion, format, validateHistoricalHeader);
    		signal?.throwIfAborted();
    		await consumeMigrationBytes(stream.parser, decoded, signal);
    		stream.parser.assertCompleteFramesEndOnRecord();
    		if (tornStart !== void 0) {
    			let recovered = Buffer.alloc(0);
    			try {
    				recovered = await decompressZstdPrefix(bytes.subarray(tornStart));
    			} catch {
    				/* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent. */
    				if (signal?.aborted) signal.throwIfAborted();
    			}
    			signal?.throwIfAborted();
    			const newline = recovered.lastIndexOf(10);
    			if (newline !== -1) await consumeMigrationBytes(stream.parser, [recovered.subarray(0, newline + 1)], signal);
    		}
    		return stream.parser.finish();
    	} finally {
    		decoder.close();
    	}
    }
    async function verifyCurrentGeneration(path, compression, expectedId, expectedEventCount, fs, expectedPrefix) {
    	const before = await fs.stat(path);
    	const bytes = await fs.readFile(path);
    	const after = await fs.stat(path);
    	if (expectedPrefix !== void 0) {
    		if (bytes.length < expectedPrefix.bytes) throw new Error("target bytes are shorter than the migrated generation");
    		const digest = createHash("sha256").update(bytes.subarray(0, expectedPrefix.bytes)).digest("hex");
    		if (digest !== expectedPrefix.digest) throw new Error("target bytes do not begin with the migrated generation");
    		return {
    			identity: after,
    			bytes: expectedPrefix.bytes,
    			digest
    		};
    	}
    	if (identity(before) !== identity(after)) throw new Error("current session generation changed during verification");
    	const snapshot = {
    		bytes,
    		identity: after
    	};
    	const generation = decodeCurrentGeneration(snapshot.bytes, compression);
    	validateStoredEvents(generation.meta, generation.events, {
    		kind: "jsonl",
    		path
    	});
    	if (generation.meta.id !== expectedId) throw new Error(`current session generation contains id "${generation.meta.id}", expected "${expectedId}"`);
    	if (generation.events.length !== expectedEventCount) throw new Error(`current session generation contains ${generation.events.length} events, expected ${expectedEventCount}`);
    	Session.fromRestore(generation.meta.id, generation.events, generation.meta, generation.inheritedEventCount, "detached", currentSessionMessageProjections);
    	assertCurrentAssistantStreams(generation.events);
    	return {
    		identity: snapshot.identity,
    		bytes: snapshot.bytes.length,
    		digest: createHash("sha256").update(snapshot.bytes).digest("hex")
    	};
    }
    /** Fully replay embedded streams only inside isolated current-generation verification. */
    function assertCurrentAssistantStreams(events) {
    	for (const [index, event] of events.entries()) {
    		if (event.type !== "assistant/message" && event.type !== "assistant/attempt") continue;
    		const assembler = new BlockAssembler();
    		let timed;
    		try {
    			timed = expandAssistantStream(event.data.stream);
    			for (const member of timed) assembler.push(member.chunk);
    		} catch (error) {
    			throw new Error(`seed ${event.type} at index ${index} has an invalid embedded stream`, { cause: error });
    		}
    		if (event.type === "assistant/attempt" || timed.length === 0) continue;
    		const content = event.data.interrupted === true ? assembler.interruptedBlocks() : assembler.blocks();
    		if (!isDeepStrictEqual(event.data.message.content, content)) throw new Error(`seed assistant/message at index ${index} content disagrees with its embedded stream`);
    		if (!isDeepStrictEqual(event.data.usage, assembler.usage)) throw new Error(`seed assistant/message at index ${index} usage disagrees with its embedded stream`);
    		if (!isDeepStrictEqual(event.data.message.source.replayState, assembler.replayState)) throw new Error(`seed assistant/message at index ${index} replay state disagrees with its embedded stream`);
    	}
    }
    function decodeCurrentGeneration(bytes, compression) {
    	if (compression === "none") {
    		const headerEnd = bytes.indexOf(10);
    		if (headerEnd === -1) throw new Error("empty or header-less session log");
    		const scanner = new SessionLogScanner(bytes.subarray(0, headerEnd + 1), "strict");
    		scanner.write(bytes.subarray(headerEnd + 1));
    		return finishCurrentGenerationScan(scanner);
    	}
    	const { frames, tornStart } = scanZstdFrames(bytes);
    	if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
    	if (tornStart !== void 0) throw new Error("current session generation has a torn physical tail");
    	const decoder = createZstdFrameDecoder();
    	try {
    		const plaintext = decoder.decode(bytes, frames);
    		const header = plaintext.next();
    		/* v8 ignore next -- a non-empty structural frame list yields once or throws. */
    		if (header.done) throw new Error("empty or header-less Zstandard session log");
    		assertIndependentHeaderFrame(header.value);
    		const scanner = new SessionLogScanner(header.value, "strict");
    		for (const chunk of plaintext) scanner.write(chunk);
    		return finishCurrentGenerationScan(scanner);
    	} finally {
    		decoder.close();
    	}
    }
    function finishCurrentGenerationScan(scanner) {
    	const inputBytes = scanner.checkpoint().inputBytes;
    	const decoded = scanner.finish();
    	if (decoded.committedBytes !== inputBytes) throw new Error("current session generation has a torn physical tail");
    	return decoded;
    }
    function stringifyJson(value, subject) {
    	let text;
    	try {
    		text = JSON.stringify(value);
    	} catch (error) {
    		throw new Error(`${subject} is not lossless JSON`, { cause: error });
    	}
    	if (typeof text !== "string") throw new Error(`${subject} is not lossless JSON`);
    	return text;
    }
    function assertIndependentHeaderFrame(plaintext) {
    	if (plaintext.length === 0 || plaintext.indexOf(10) !== plaintext.length - 1) throw new Error("corrupt Zstandard session log: first frame is not exactly one header line");
    }
    function assertGenerationPaths(sourcePath, sourceVersion, currentPath, currentVersion, compression) {
    	const expectedSource = generationLogFilename(sourceVersion, compression);
    	const expectedCurrent = generationLogFilename(currentVersion, compression);
    	if (basename(sourcePath) !== expectedSource) throw new Error(`resolved JSONL source path must end with "${expectedSource}": ${sourcePath}`);
    	if (basename(currentPath) !== expectedCurrent) throw new Error(`current JSONL generation path must end with "${expectedCurrent}": ${currentPath}`);
    	if (dirname(sourcePath) !== dirname(currentPath)) throw new Error("source and current JSONL generations must share one Session directory");
    	return logSuffix(compression);
    }
    async function syncDirectory(path, internals) {
    	/* v8 ignore next -- Windows namespace operations request write-through directly. */
    	if (internals.platform === "win32") return;
    	const handle = await internals.fs.open(path, "r");
    	try {
    		await handle.sync();
    	} finally {
    		await handle.close();
    	}
    }
    /** Produce bounded JSONL chunks while yielding between main-thread encoding slices. */
    async function* encodeMigrationRows(artifact, format, signal) {
    	signal?.throwIfAborted();
    	let lines = [];
    	let bytes = 0;
    	for (const value of artifact.events) {
    		const line = `${stringifyJson(format.encodeEvent(value), `migrated Session event ${value.seq}`)}\n`;
    		const lineBytes = Buffer.byteLength(line);
    		if (bytes > 0 && bytes + lineBytes > MIGRATION_WORK_CHUNK_BYTES) {
    			yield Buffer.from(lines.join(""));
    			await scheduler.yield();
    			signal?.throwIfAborted();
    			lines = [];
    			bytes = 0;
    		}
    		lines.push(line);
    		bytes += lineBytes;
    	}
    	yield Buffer.from(lines.join(""));
    }
    async function writeMigrationChunks(chunks, write) {
    	let pending = [];
    	let bytes = 0;
    	for await (const chunk of chunks) {
    		pending.push(chunk);
    		bytes += chunk.length;
    		if (bytes < MIGRATION_WRITE_CHUNK_BYTES) continue;
    		await write(pending.length === 1 ? pending[0] : Buffer.concat(pending, bytes));
    		pending = [];
    		bytes = 0;
    	}
    	if (bytes > 0) await write(pending.length === 1 ? pending[0] : Buffer.concat(pending, bytes));
    }
    /** Encode directly into one synced stage without a whole-artifact row or byte buffer. */
    async function writeSyncedTemp(currentPath, suffix, compression, artifact, format, signal, internals) {
    	signal?.throwIfAborted();
    	let path;
    	let handle;
    	for (;;) {
    		path = join(dirname(currentPath), `session.migration.${internals.randomToken()}${suffix}.tmp`);
    		try {
    			handle = await internals.fs.open(path, "wx", 384);
    			break;
    		} catch (error) {
    			if (isEEXIST(error)) continue;
    			throw error;
    		}
    	}
    	const hash = createHash("sha256");
    	let bytes = 0;
    	const write = async (chunk) => {
    		await handle.writeFile(chunk);
    		hash.update(chunk);
    		bytes += chunk.length;
    	};
    	let failure;
    	try {
    		const headerValue = format.encodeHeader(artifact.header, artifact.inheritedEventCount);
    		const header = Buffer.from(`${stringifyJson(headerValue, "migrated session header")}\n`);
    		await write(compression === "zstd" ? await compressZstdFrame(header) : header);
    		if (artifact.events.length > 0) {
    			const rows = encodeMigrationRows(artifact, format, signal);
    			if (compression === "none") await writeMigrationChunks(rows, write);
    			else await new Promise((resolve, reject) => {
    				pipeline(Readable.from(rows, {
    					objectMode: false,
    					highWaterMark: MIGRATION_WORK_CHUNK_BYTES
    				}), createZstdCompress(ZSTD_CHECKSUM_OPTIONS), async (source) => {
    					await writeMigrationChunks(source, write);
    				}, (error) => {
    					if (error instanceof Error) reject(error);
    					else resolve();
    				});
    			});
    		}
    		signal?.throwIfAborted();
    		await handle.sync();
    	} catch (error) {
    		failure = error;
    	}
    	try {
    		await handle.close();
    	} catch (error) {
    		failure = failure === void 0 ? error : new AggregateError([failure, error], `failed to write and close migration stage "${path}"`);
    	}
    	if (failure !== void 0) {
    		const writeError = failure instanceof Error ? failure : new Error("migration stage write failed with a non-Error rejection", { cause: failure });
    		await removeTemporary(path, writeError, internals);
    		throw writeError;
    	}
    	return {
    		path,
    		bytes,
    		digest: hash.digest("hex")
    	};
    }
    /** Remove one temporary file without hiding the operation failure that made it disposable. */
    async function removeTemporary(path, primaryFailure, internals) {
    	try {
    		await internals.fs.rm(path);
    	} catch (cleanupFailure) {
    		throw new AggregateError([primaryFailure, cleanupFailure], `failed to clean migration temporary "${path}" after an earlier failure`);
    	}
    }
    /** Remove a redundant stage after the target has been validated as committed. */
    async function removeCommittedTemporary(path, internals) {
    	try {
    		await internals.fs.rm(path);
    	} catch {}
    }
    async function publishCurrentExclusive(staged, currentPath, internals) {
    	if (internals.platform === "win32") try {
    		await internals.publishNewWin32(staged, currentPath);
    		return true;
    	} catch (error) {
    		/* v8 ignore else -- native helper tests own non-collision Win32 failures. */
    		if (isEEXIST(error)) return false;
    		/* v8 ignore next -- the filesystem error is already complete. */
    		throw error;
    	}
    	try {
    		await internals.fs.link(staged, currentPath);
    	} catch (error) {
    		/* v8 ignore else -- a non-collision filesystem error propagates unchanged. */
    		if (isEEXIST(error)) return false;
    		/* v8 ignore next -- the filesystem error is already complete. */
    		throw error;
    	}
    	await syncDirectory(dirname(currentPath), internals);
    	return true;
    }
    function asError(error) {
    	return error instanceof Error ? error : new Error("current-generation validation failed with a non-Error rejection", { cause: error });
    }
    async function inspectExpectedCurrent(currentPath, internals, inspect) {
    	try {
    		const expectedName = basename(currentPath);
    		const names = await internals.fs.readdir(dirname(currentPath));
    		if (!names.includes(expectedName)) {
    			const noncanonical = names.find((name) => name.toLowerCase() === expectedName.toLowerCase());
    			if (noncanonical !== void 0) throw new Error(`target resolves to noncanonical directory entry "${noncanonical}"`);
    		}
    		const info = await internals.fs.lstat(currentPath);
    		if (info.isSymbolicLink() || !info.isFile()) throw new Error(`target is a ${info.isSymbolicLink() ? "symbolic link" : "non-regular file"}`);
    		return await inspect();
    	} catch (error) {
    		if (isErrnoException$1(error)) throw error;
    		throw new JsonlGenerationTargetConflictError(currentPath, asError(error));
    	}
    }
    function withOverrides(overrides) {
    	return {
    		...defaultInternals,
    		...overrides,
    		fs: {
    			...defaultFileSystem,
    			...overrides.fs
    		}
    	};
    }
    async function publishPreparedMigration(options, suffix, artifact, sourceIdentity, internals) {
    	await scheduler.yield();
    	const { sourcePath, currentPath, compression, verifyCurrentFile } = options;
    	const eventCount = artifact.events.length;
    	let staged = await writeSyncedTemp(currentPath, suffix, compression, artifact, options.format, void 0, internals);
    	try {
    		const verifiedStage = await verifyCurrentFile(staged.path, compression, artifact.header.id, eventCount);
    		if (verifiedStage.bytes !== staged.bytes || verifiedStage.digest !== staged.digest) throw new Error("staged session generation changed during verification");
    		await internals.barrier("before-source-check", 1);
    		await options.validateRelatedSources?.();
    		if (identity(await internals.fs.stat(sourcePath)) !== identity(sourceIdentity)) throw new JsonlGenerationSourceChangedError(sourcePath);
    		const published = await publishCurrentExclusive(staged.path, currentPath, internals);
    		if (published && internals.platform === "win32") staged = {
    			...staged,
    			path: ""
    		};
    		await internals.barrier("after-publication", 1);
    		let currentIdentity;
    		if (published) {
    			if (staged.path !== "") {
    				await removeCommittedTemporary(staged.path, internals);
    				staged = {
    					...staged,
    					path: ""
    				};
    			}
    			currentIdentity = await internals.fs.stat(currentPath);
    		} else {
    			currentIdentity = (await inspectExpectedCurrent(currentPath, internals, async () => {
    				const candidate = await verifyCurrentFile(currentPath, compression, artifact.header.id, eventCount, staged);
    				if (candidate.bytes !== staged.bytes || candidate.digest !== staged.digest) throw new Error("target bytes differ from the migrated generation");
    				return candidate;
    			})).identity;
    			await removeCommittedTemporary(staged.path, internals);
    			staged = {
    				...staged,
    				path: ""
    			};
    		}
    		return currentIdentity;
    	} catch (error) {
    		if (staged.path !== "") await removeTemporary(staged.path, error, internals);
    		throw error;
    	}
    }
    async function prepareMigration(options, internals) {
    	const { sourcePath, sourceVersion, currentPath, compression, format, signal } = options;
    	const suffix = assertGenerationPaths(sourcePath, sourceVersion, currentPath, format.currentVersion, compression);
    	if (sourceVersion >= format.currentVersion) throw new Error(`migration preparation requires a historical source, got v${sourceVersion}`);
    	const source = await readStableSnapshot(sourcePath, signal, internals.fs);
    	let artifact;
    	try {
    		artifact = await decodeStreamingMigration(source.bytes, compression, sourceVersion, format, options.validateHistoricalHeader, signal);
    	} catch (error) {
    		if (format.isUnsupportedMigrationError?.(error) === true) throw new JsonlGenerationUnsupportedMigrationError(sourceVersion, error);
    		throw error;
    	}
    	if (artifact.header.version !== format.currentVersion) throw new Error(`format migration returned v${artifact.header.version}, expected v${format.currentVersion}`);
    	await options.validateRelatedSources?.();
    	const sourceIdentity = source.identity;
    	let publication;
    	return {
    		sourceIdentity,
    		artifact,
    		publish() {
    			if (publication === void 0) publication = publishPreparedMigration(options, suffix, artifact, sourceIdentity, internals);
    			return publication;
    		}
    	};
    }
    /**
    * Decode and migrate one historical generation without writing its successor.
    * @param options - resolved source, current target, format adapter, and load cancellation.
    * @returns the current artifact and an idempotent explicit publication operation.
    */
    function prepareJsonlMigration(options) {
    	return defaultGenerationRuntime.prepare(options);
    }
    /**
    * Create one generation runtime with fixed filesystem and publication dependencies.
    * @param overrides - deterministic filesystem, platform, and race dependencies.
    * @returns bound generation operations.
    */
    function createJsonlGenerationRuntime(overrides = {}) {
    	const internals = withOverrides(overrides);
    	return {
    		readStable: (path, signal) => readStableSnapshot(path, signal, internals.fs),
    		prepare: (options) => prepareMigration(options, internals),
    		verify: (path, compression, expectedId, expectedEventCount, expectedPrefix) => verifyCurrentGeneration(path, compression, expectedId, expectedEventCount, internals.fs, expectedPrefix)
    	};
    }
    const defaultGenerationRuntime = createJsonlGenerationRuntime();
    /**
    * Read one stable source through the shared streaming parser without publishing a generation.
    * @param path - selected source generation path.
    * @param version - physical source version identified by its filename.
    * @param compression - source encoding.
    * @param format - codec/restore factory, independent of current-generation publication.
    * @param signal - cancellation observed during source reads and decode yields.
    * @returns decoded artifact and physical source identity for later revalidation.
    * @throws SessionFormatError for physical decoding failures; storage, cancellation, and unsupported migration errors retain their category.
    */
    async function readDecodedJsonlSource(path, version, compression, format, signal) {
    	const source = await readStableJsonlFile(path, signal);
    	let artifact;
    	try {
    		artifact = await decodeStreamingMigration(source.bytes, compression, version, format, void 0, signal);
    	} catch (error) {
    		if (signal?.aborted || error instanceof SessionFormatError) throw error;
    		throw new SessionFormatError(String(error), { cause: error });
    	}
    	return {
    		artifact,
    		identity: source.identity
    	};
    }
    //#endregion
    //#region lib/types/catalog-migration.js
    /** Collect historical discovery facts without recursively preparing related current generations. */
    /**
    * Collect each related child's own descriptor through existing historical codecs.
    * @param parentId - parent whose incoming migration consumes these facts.
    * @param sources - header-indexed direct children in the selected source corpus.
    * @param compression - configured source encoding.
    * @param signal - cancellation forwarded through each source read.
    * @returns compact facts and child-local failures; complete child event arrays are released after extraction.
    */
    async function prepareCatalogFacts(parentId, sources, compression, signal) {
    	const facts = [];
    	const failures = [];
    	const witnesses = [];
    	for (const source of sources) {
    		signal.throwIfAborted();
    		const version = parseGenerationLogFilename(basename(source.path), compression);
    		if (version === void 0) throw new SessionFormatUnsupportedMigrationError$1(`unrecognized historical child generation ${source.path}`);
    		const witness = {
    			path: source.path,
    			identity: await stat(source.path, { bigint: true })
    		};
    		witnesses.push(witness);
    		const unavailable = {
    			childId: source.header.id,
    			childCreatedAt: source.header.createdAt,
    			descriptorCount: 0,
    			descriptor: null,
    			sourcePath: source.path
    		};
    		let restored;
    		try {
    			restored = await readDecodedJsonlSource(source.path, version, compression, { createRestore: (header) => (version <= 3 ? historicalSessionFormatCatalog : sessionFormatCatalog).createRestore(header, {
    				recovery: "recoverable",
    				validation: "current"
    			}) }, signal);
    		} catch (error) {
    			signal.throwIfAborted();
    			failures.push({
    				path: source.path,
    				error
    			});
    			facts.push(unavailable);
    			continue;
    		}
    		witness.identity = restored.identity;
    		const header = restored.artifact.header;
    		if (header.id !== source.header.id || header.createdAt !== source.header.createdAt || header.parentSession !== parentId || header.origin !== "subagent" || [
    			"cwd",
    			"isSeeded",
    			"delegationDepth",
    			"agentPreset"
    		].some((key) => header[key] !== source.header[key])) throw new JsonlGenerationSourceChangedError(source.path);
    		let fact;
    		try {
    			fact = historicalChildCatalogSource(restored.artifact);
    		} catch (error) {
    			failures.push({
    				path: source.path,
    				error
    			});
    			facts.push(unavailable);
    			continue;
    		}
    		facts.push({
    			...fact,
    			sourcePath: source.path
    		});
    	}
    	return {
    		facts,
    		failures,
    		async validate() {
    			for (const witness of witnesses) {
    				const current = await stat(witness.path, { bigint: true });
    				if (current.dev !== witness.identity.dev || current.ino !== witness.identity.ino || current.size !== witness.identity.size || current.mtimeNs !== witness.identity.mtimeNs || current.ctimeNs !== witness.identity.ctimeNs) throw new JsonlGenerationSourceChangedError(witness.path);
    			}
    		}
    	};
    }
    //#endregion
    //#region lib/types/index.js
    /**
    * JSONL durable session-persistence backend. It stores a header and contiguous
    * events in immutable generation files under one directory per session and serves the handle-based
    * `SessionPersistence` API: `create`/`open` return per-session handles, and
    * every read validates the same fail-closed storage contract.
    * @module @deepseek-ai/dsh-session-persistence-jsonl
    */
    /**
    * Internal handoff-reuse policy, not deployment configuration: a cold
    * observation and the resume that immediately follows it reuse one parsed
    * log, so the memo only needs the sessions in flight between those steps.
    */
    /**
     * cold-log memo 容量（2 → 4）：并发 open 的 5 个调用方不再互相挤掉对方条目。
     */
    const COLD_LOG_MEMO_MAX_ENTRIES = 4;
    /**
     * cold-log memo 的**字节**上界（估算）。条数上限之外的第二道闸：4 个 100k 事件的
     * 大会话仍可能各占几十 MB，只看条数会把常驻顶穿。默认 96MB，env 可覆盖。
     */
    const COLD_LOG_MEMO_MAX_BYTES = (() => {
    	const raw = Number(process.env.DSH_FIRSTPAINT_COLD_MEMO_MAX_MB);
    	const mb = Number.isFinite(raw) && raw > 0 ? raw : 96;
    	return Math.round(mb * 1024 * 1024);
    })();
    /** 「正在 open 的会话」pin 集合：pin 期间其 memo 条目不被 LRU 淘汰。 */
    const COLD_LOG_PINNED = new Set();
    const DEFAULT_COMPRESSION = "zstd";
    /**
    * Internal scheduling constant, not deployment configuration: balance
    * frame-boundary event-loop yields against `setImmediate` overhead. One frame
    * remains an indivisible synchronous decode.
    */
    const ZSTD_DECODE_YIELD_INTERVAL_MS = 500;
    /** Assert that the independently decodable first frame contains only the header record. */
    function assertZstdHeaderFrame(plaintext) {
    	if (plaintext.length === 0 || plaintext.indexOf(10) !== plaintext.length - 1) throw new Error("corrupt Zstandard session log: first frame is not exactly one header line");
    }
    /** Loader schema for the JSONL artifact's physical encoding. */
    const JsonlCompressionSchema = z.union([z.const("zstd"), z.const("none")]).default(DEFAULT_COMPRESSION);
    /** Default maximum listing filesystem operations in flight per backend. */
    const DEFAULT_LIST_CONCURRENCY = 3;
    /** Deep-freeze acyclic stored JSON; its arrays contain only indexed JSON values. */
    function freezeStoredEvent(event) {
    	const pending = [event];
    	while (pending.length > 0) {
    		const current = pending.pop();
    		Object.freeze(current);
    		if (Array.isArray(current)) for (let index = 0; index < current.length; index += 1) {
    			const child = current[index];
    			if (child !== null && typeof child === "object") pending.push(child);
    		}
    		else for (const key in current) {
    			const child = current[key];
    			if (child !== null && typeof child === "object") pending.push(child);
    		}
    	}
    }
    /** Establish immutable sharing for one decoded event graph and report that state. */
    function freezeStoredEvents(events) {
    	for (const event of events) freezeStoredEvent(event);
    	Object.freeze(events);
    	return {
    		eventState: "shared-frozen",
    		events
    	};
    }
    /** Build the stat-derived best-effort change token shared by full and lightweight reads. */
    function fileRevision(identity) {
    	return SessionPersistenceRevision([
    		identity.dev,
    		identity.ino,
    		identity.size,
    		identity.mtimeNs,
    		identity.ctimeNs
    	].join(":"));
    }
    /**
     * 估算一份已解码事件的**常驻字节**（coldLogMemo 的字节预算用）。
     *
     * 采样首尾各 16 条（交错取，避免同质），按 JSON 文本 ×1.6（对象头/键槽/字符串开销）
     * 外推 + 每事件 8B 数组槽位。只用于**淘汰决策**，不追求精确；任何异常返回保守上界。
     *
     * @param {readonly object[]} events - 已冻结的事件数组。
     * @returns {number} 估算字节。
     */
    function estimateDecodedEventsBytes(events) {
    	const total = events.length;
    	if (total === 0) return 0;
    	const sample = Math.min(32, total);
    	let bytes = 0;
    	let counted = 0;
    	for (let i = 0; i < sample; i += 1) {
    		const index = i % 2 === 0 ? i >> 1 : total - 1 - (i >> 1);
    		const event = events[index];
    		if (event === null || typeof event !== "object") continue;
    		try { bytes += JSON.stringify(event).length; } catch { continue; }
    		counted += 1;
    	}
    	const per = counted === 0 ? 512 : Math.max(128, Math.round(bytes / counted));
    	return Math.round(per * total * 1.6) + total * 8;
    }
    /** Whether a filesystem error means absence; every non-ENOENT failure must surface. */
    function isENOENT(error) {
    	return error?.code === "ENOENT";
    }
    /**
    * Run `task` over `items` through the backend's shared listing limiter and
    * settle every call. Callers consume the outcomes in input order, so the first
    * failure they report matches a sequential loop whatever the completion order.
    * A limited task must never wait on the same limiter.
    * @param limit - the backend's shared listing limiter.
    * @param items - inputs in their sequential order.
    * @param task - per-item operation.
    * @returns one outcome per item, in input order.
    */
    function settleLimited(limit, items, task) {
    	return Promise.allSettled(items.map((item) => limit(() => task(item))));
    }
    /**
    * Unwrap outcomes from {@link settleLimited}, rethrowing the first rejection in input order.
    * @param outcomes - outcomes in input order.
    * @returns the fulfilled values in input order.
    */
    function settledValues(outcomes) {
    	return outcomes.map((outcome) => {
    		if (outcome.status === "rejected") throw outcome.reason;
    		return outcome.value;
    	});
    }
    /** Whether a filesystem-owned failure should retain its original errno and path. */
    function isErrnoException(error) {
    	return typeof error?.code === "string";
    }
    /** Preserve an Error abort reason and normalize hostile non-Error reasons. */
    function abortError(signal) {
    	return signal.reason instanceof Error ? signal.reason : new Error("session migration preparation aborted", { cause: signal.reason });
    }
    /** Let one caller stop waiting without transferring cancellation ownership to shared work. */
    function waitWithAbort(operation, signal) {
    	if (signal === void 0) return operation;
    	/* v8 ignore next -- requireStoredLog synchronously rechecks the signal immediately before waiting. */
    	if (signal.aborted) return Promise.reject(abortError(signal));
    	return new Promise((resolve, reject) => {
    		const stopWaiting = () => {
    			reject(abortError(signal));
    		};
    		signal.addEventListener("abort", stopWaiting, { once: true });
    		operation.then((value) => {
    			signal.removeEventListener("abort", stopWaiting);
    			resolve(value);
    		}, (error) => {
    			signal.removeEventListener("abort", stopWaiting);
    			/* v8 ignore else -- the preparation owner normalizes every rejection before this waiter sees it. */
    			if (error instanceof Error) reject(error);
    			else reject(new Error("session migration preparation failed", { cause: error }));
    		});
    	});
    }
    /**
    * The JSONL backend registered as `ctx.sessionPersistence` by the plugin.
    * Sessions materialize lazily: a created session is
    * visible to this process immediately, reaches disk on its first append or
    * flush, and never existed if the process crashes before that.
    */
    var JsonlSessionPersistence = class extends SessionPersistence {
    	config;
    	tracker;
    	/** Backend label for diagnostics and effects; shadows `Service.name` without changing the service key. */
    	name = "session-persistence-jsonl";
    	root;
    	compression;
    	/**
    	* Bounds directory, header, and stat I/O across every concurrent listing of
    	* this backend (`list()`, the root encoding check, historical fingerprints).
    	* Queued tasks of a cancelled listing run and reject at their signal check.
    	*/
    	listLimit;
    	rootEncodingCheck;
    	generationFormat;
    	/**
    	* Bounded LRU of parsed, validated stored logs keyed by session id and
    	* guarded by the stat-derived revision, so an immediate cold-read handoff
    	* (observation then resume) parses the artifact once. Every local mutation
    	* for an id invalidates its entry; a foreign write misses through the
    	* revision guard.
    	*/
    coldLogMemo = /* @__PURE__ */ new Map();
    /** coldLogMemo 的估算常驻字节（与条数上限共同决定淘汰）。 */
    coldLogMemoBytes = 0;
    	/** One joinable decode/migration operation per selected historical Session file revision. */
    	migrationPreparations = /* @__PURE__ */ new Map();
    	constructor(ctx, config, tracker) {
    		super(ctx);
    		this.config = config;
    		this.tracker = tracker;
    		/* v8 ignore next 5 -- generated catalog and Session source share one build-time version owner. */
    		if (sessionFormatCatalog.currentVersion !== SESSION_FORMAT_VERSION) throw new Error(`session-persistence-jsonl: format catalog v${sessionFormatCatalog.currentVersion} does not match Session v${SESSION_FORMAT_VERSION}`);
    		this.root = resolve(config.root);
    		this.compression = config.compression ?? DEFAULT_COMPRESSION;
    		this.listLimit = pLimit(config.listConcurrency ?? DEFAULT_LIST_CONCURRENCY);
    		this.generationFormat = {
    			currentVersion: sessionFormatCatalog.currentVersion,
    			encodeHeader: (header, inheritedEventCount) => sessionFormatCatalog.encodeCurrentHeader(header, inheritedEventCount),
    			encodeEvent: (event) => sessionFormatCatalog.encodeCurrentEvent(event),
    			isUnsupportedMigrationError: (error) => error instanceof SessionFormatUnsupportedMigrationError
    		};
    		this.assertUsableRoot();
    	}
    	/**
    	* 畸形头计数的**只读快照**（本副本新增，纯附加：不改任何既有行为）。
    	*
    	* 「畸形头 ≡ 无会话」是宿主 `list()`/`stat()` 的容错契约（改抛会让一个坏会话拖垮
    	* 整份列表），但必须可观测。该路径在本文件里**没有 stats 返回**，所以计数放在
    	* 进程级 `vendorHeaderMalformed`，由本 getter 在 `persistence` 上直接读；每次命中
    	* 同时有一条 `[<SHIFT>] SFP-VENDOR-HEADER-MALFORMED` 日志。
    	*
    	* 返回的是**展开后的新对象**：调用方改它不会影响内部计数。
    	*
    	* @returns {{status: number, json: number}} 两个**不合并**的原因计数
    	*   （`status` = format catalog 判定 malformed；`json` = 头部行 JSON 损坏）。
    	*/
    	get headerDiagnostics() {
    		return { ...vendorHeaderMalformed };
    	}
    	/**
    	* Refusal-diagnostics hook: the absolute target path, without touching the filesystem.
    	* @param meta - the stored header naming the session and its cwd.
    	* @returns the artifact kind and absolute path.
    	*/
    	locate(meta) {
    		return {
    			kind: "jsonl",
    			path: logPath(this.root, meta.cwd, meta.id, this.compression)
    		};
    	}
    	/**
    	* Create a new stored session and take its write ownership. The session is
    	* visible to this process immediately; the physical artifact appears on the
    	* first append or flush.
    	* @param header - the immutable header to store; must be losslessly
    	*   JSON-serializable with a non-negative safe-integer `createdAt`.
    	* @param options - optional cancellation.
    	* @returns the owned write handle.
    	*/
    	async create(header, options) {
    		options?.signal?.throwIfAborted();
    		const snapshot = materializeCreateHeader(header);
    		toHeaderLine(snapshot, options?.inheritedEventCount);
    		const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0);
    		await this.ensureRootEncoding();
    		options?.signal?.throwIfAborted();
    		if (this.tracker.hasPending(snapshot.id) || await this.findLog(snapshot.id, options?.signal) !== void 0) throw new SessionAlreadyExistsError(snapshot.id);
    		options?.signal?.throwIfAborted();
    		this.tracker.registerCreated(snapshot, inheritedEventCount);
    		return this.tracker.adopt(new JsonlSessionHandle(this, snapshot.id, snapshot, "write", {
    			cursor: 0,
    			materialized: false,
    			inheritedEventCount
    		}));
    	}
    	/**
    	* Open an existing stored session for `read` or single-writer `write`.
    	* @param id - the stored session to open.
    	* @param access - `read` (no ownership) or `write` (atomic in-process claim).
    	* @param options - optional cancellation.
    	* @returns the open handle.
    	*/
    	/**
    	* `open(id,'read')` 的只读主体（旧实现原样搬入）。
    	*
    	* pin（`COLD_LOG_PINNED`）由调用方 `open` 维护：进入前 pin、finally 解 pin，
    	* 这样整个「查找 → memo 命中/解码 → 装配」窗口内该会话不会被 LRU 淘汰。
    	*
    	* @param id - the session to open for reading.
    	* @param options - optional cancellation.
    	* @returns the adopted read handle.
    	*/
    	async openReadPinned(id, options) {
    		const pending = this.tracker.pendingOf(id);
    		if (pending !== void 0) return this.tracker.adopt(new JsonlSessionHandle(this, id, pending.header, "read", {
    			cursor: 0,
    			materialized: false,
    			inheritedEventCount: pending.inheritedEventCount
    		}));
    		let stored;
    		try {
    			stored = await this.requireStoredLog(id, options?.signal);
    		} catch (error) {
    			if (!(error instanceof JsonlGenerationSourceChangedError)) throw error;
    			stored = await this.requireStoredLog(id, options?.signal);
    		}
    		let state;
    		if (stored.status === "prepared") state = {
    			cursor: 0,
    			materialized: true,
    			inheritedEventCount: stored.inheritedEventCount,
    			primed: stored
    		};
    		else state = {
    			cursor: 0,
    			materialized: true,
    			inheritedEventCount: stored.inheritedEventCount
    		};
    		return this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, "read", state));
    	}
    	async open(id, access, options) {
    		options?.signal?.throwIfAborted();
    		await this.ensureRootEncoding();
    		options?.signal?.throwIfAborted();
    		const pending = this.tracker.pendingOf(id);
    		if (access === "read") {
    			// ## pin 正在 open 的会话（memo 条目不被 LRU 淘汰；finally 必解 pin）
    			if (pending === void 0) COLD_LOG_PINNED.add(id);
    			try {
    				return await this.openReadPinned(id, options);
    			} finally {
    				if (pending === void 0) COLD_LOG_PINNED.delete(id);
    			}
    		}
    		this.tracker.claimWrite(id);
    		let lease;
    		try {
    			const resolved = await this.findLog(id, options?.signal);
    			if (resolved === void 0) throw new SessionPersistenceNotFoundError(id);
    			lease = await this.acquireLease(id, void 0, dirname(resolved.currentPath));
    			const prepared = await this.requireStoredLog(id, options?.signal);
    			options?.signal?.throwIfAborted();
    			let stored;
    			if (prepared.status === "prepared") stored = await this.publishStoredMigration(id, prepared);
    			else stored = prepared;
    			options?.signal?.throwIfAborted();
    			return this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, "write", {
    				cursor: stored.events.length,
    				materialized: true,
    				tornTruncateTo: stored.tornTruncateTo,
    				recoveredTail: stored.recoveredTail,
    				inheritedEventCount: stored.inheritedEventCount,
    				primed: stored
    			}, lease));
    		} catch (error) {
    			/* v8 ignore next -- typed backends and fs reject with Error */
    			const failure = error instanceof Error ? error : new Error(String(error));
    			let releaseFailure;
    			try {
    				await lease?.release();
    			} catch (raw) {
    				/* v8 ignore next -- lock releases reject with Error */
    				releaseFailure = raw instanceof Error ? raw : new Error(String(raw));
    			}
    			this.tracker.releaseClaim(id);
    			if (releaseFailure !== void 0) throw new AggregateError([failure, releaseFailure], `session "${id}": write open failed and its lock release failed`);
    			throw failure;
    		}
    	}
    	/**
    	* Flush every active write handle in one durability barrier; see the seam
    	* contract.
    	* @returns resolution once every write handle active at the call has flushed.
    	*/
    	flush() {
    		return this.tracker.flushAll();
    	}
    	/**
    	* Observe one stored session without reading its event log.
    	* @param id - the stored session to observe.
    	* @param options - optional cancellation.
    	* @returns the snapshot (`sizeBytes` carries the physical artifact size), or
    	*   `undefined` when the session does not exist.
    	*/
    	async stat(id, options) {
    		options?.signal?.throwIfAborted();
    		await this.ensureRootEncoding();
    		options?.signal?.throwIfAborted();
    		const pending = this.tracker.pendingOf(id);
    		if (pending !== void 0) return {
    			header: pending.header,
    			revision: pending.revision
    		};
    		const selected = await this.findLog(id, options?.signal);
    		// [NULL-EXIT 5/17] 合法无值 — findLog 未找到任何代 ⇒ session 不存在（stat 的文档返回值）。
    		if (selected === void 0) return void 0;
    		const metadata = await this.readGenerationHeader(selected, id, options?.signal);
    		// [NULL-EXIT 6/17] 合法无值 — 头读不出来（ENOENT 竞态或头部畸形）；宿主把「读不到头」等同「无会话」，list()/stat() 依赖此容错。**升级候选见交付说明，未擅自改**。
    		if (metadata === void 0) return void 0;
    		try {
    			const identity = await stat(selected.sourcePath, { bigint: true });
    			options?.signal?.throwIfAborted();
    			return {
    				...metadata,
    				revision: selected.sourceVersion < SESSION_FORMAT_VERSION ? SessionPersistenceRevision(`${fileRevision(identity)}:${await this.historicalCorpusRevision(options?.signal)}`) : fileRevision(identity),
    				sizeBytes: Number(identity.size),
    				location: {
    					kind: "jsonl",
    					path: selected.sourcePath
    				}
    			};
    		} catch (error) {
    			options?.signal?.throwIfAborted();
    			// [NULL-EXIT 7/17] 合法无值 — 最终 stat 时文件已消失（ENOENT）⇒ 会话已不存在。
    			if (isENOENT(error)) return void 0;
    			throw error;
    		}
    	}
    	/**
    	* List every stored session visible to this process: materialized artifacts
    	* plus this process's created-but-unmaterialized sessions.
    	* @param options - optional cancellation.
    	* @returns one snapshot per session, in no promised order.
    	*/
    	async list(options) {
    		const signal = options?.signal;
    		const snapshots = [];
    		const listed = /* @__PURE__ */ new Set();
    		const pending = [...this.tracker.pendingEntries()];
    		const artifacts = await this.listArtifacts(signal);
    		const corpusRevision = artifacts.some((artifact) => artifact.sourceVersion < SESSION_FORMAT_VERSION) ? await this.historicalCorpusRevision(signal) : void 0;
    		const statted = settledValues(await settleLimited(this.listLimit, artifacts, async (artifact) => {
    			signal?.throwIfAborted();
    			try {
    				const identity = await stat(artifact.path, { bigint: true });
    				signal?.throwIfAborted();
    				return {
    					artifact,
    					identity
    				};
    			} catch (error) {
    				signal?.throwIfAborted();
    				if (!isENOENT(error)) throw error;
    				return;
    			}
    		}));
    		for (const entry of statted) {
    			if (entry === void 0) continue;
    			const { artifact, identity } = entry;
    			listed.add(artifact.header.id);
    			snapshots.push({
    				header: artifact.header,
    				formatStatus: artifact.formatStatus,
    				revision: artifact.sourceVersion < SESSION_FORMAT_VERSION ? SessionPersistenceRevision(`${fileRevision(identity)}:${corpusRevision}`) : fileRevision(identity),
    				sizeBytes: Number(identity.size),
    				location: {
    					kind: "jsonl",
    					path: artifact.path
    				}
    			});
    		}
    		for (const [id, entry] of pending) if (!listed.has(id)) snapshots.push({
    			header: entry.header,
    			revision: entry.revision
    		});
    		signal?.throwIfAborted();
    		return snapshots;
    	}
    	/** Resolve and read one stored log, refusing loudly when the artifact is absent. */
    	async requireStoredLog(id, signal) {
    		const selected = await this.findLog(id, signal);
    		if (selected === void 0) throw new SessionPersistenceNotFoundError(id);
    		if (selected.sourceVersion < SESSION_FORMAT_VERSION) {
    			const sourceRevision = fileRevision(await stat(selected.sourcePath, { bigint: true }));
    			signal?.throwIfAborted();
    			let preparation = this.migrationPreparations.get(id);
    			if (preparation === void 0 || preparation.sourcePath !== selected.sourcePath || preparation.sourceRevision !== sourceRevision) {
    				const controller = new AbortController();
    				const promise = this.loadStoredMigration(id, selected, sourceRevision, controller.signal);
    				preparation = {
    					sourcePath: selected.sourcePath,
    					sourceRevision,
    					controller,
    					promise,
    					settled: false,
    					waiters: 0
    				};
    				this.migrationPreparations.set(id, preparation);
    				const created = preparation;
    				const release = () => {
    					created.settled = true;
    					if (this.migrationPreparations.get(id) === created) this.migrationPreparations.delete(id);
    				};
    				promise.then(release, release);
    			}
    			signal?.throwIfAborted();
    			return this.waitForPreparation(id, preparation, signal);
    		}
    		if (selected.sourceVersion > SESSION_FORMAT_VERSION) {
    			/* v8 ignore else -- a readable future header is rejected inside readGenerationHeader. */
    			if (await this.readGenerationHeader(selected, id, signal) === void 0) throw new SessionPersistenceCorruptionError(`session "${id}": stored log has a malformed header (raw log: ${selected.sourcePath})`, { cause: /* @__PURE__ */ new Error("malformed Session header") });
    			/* v8 ignore next -- readGenerationHeader rejects every future version. */
    			throw new SessionFormatUnsupportedError(`${sessionFormatVersionRefusal(id, selected.sourceVersion)} (raw log: ${selected.sourcePath})`, {
    				kind: "jsonl",
    				path: selected.sourcePath
    			});
    		}
    		const probe = fileRevision(await stat(selected.sourcePath, { bigint: true }));
    		const memoized = this.coldLogMemo.get(id);
    		if (memoized?.status === "current" && memoized.revision === probe) {
    			this.coldLogMemo.delete(id);
    			this.coldLogMemo.set(id, memoized);
    			return memoized;
    		}
    		const current = await readStableJsonlFile(selected.sourcePath, signal);
    		return this.decodeStoredLog(selected.sourcePath, id, current.bytes, fileRevision(current.identity), signal);
    	}
    	/** Probe the memo and otherwise decode one historical generation under backend cancellation. */
    	async loadStoredMigration(id, selected, sourceRevision, signal) {
    		signal.throwIfAborted();
    		const memoized = this.coldLogMemo.get(id);
    		if (memoized?.status === "prepared" && memoized.revision === sourceRevision) {
    			try {
    				await memoized.validateRelatedSources();
    			} catch (error) {
    				this.dropColdLogMemo(id);
    				throw this.generationFailure(id, selected, error);
    			}
    			this.coldLogMemo.delete(id);
    			this.coldLogMemo.set(id, memoized);
    			return memoized;
    		}
    		return this.prepareStoredMigration(id, selected, signal);
    	}
    	/** Await shared preparation for one caller and abort it only after its last waiter leaves. */
    	async waitForPreparation(id, preparation, signal) {
    		preparation.waiters += 1;
    		try {
    			return await waitWithAbort(preparation.promise, signal);
    		} finally {
    			preparation.waiters -= 1;
    			if (preparation.waiters === 0 && !preparation.settled) {
    				/* v8 ignore else -- a newer selected source may already own this id's preparation slot. */
    				if (this.migrationPreparations.get(id) === preparation) this.migrationPreparations.delete(id);
    				preparation.controller.abort();
    			}
    		}
    	}
    	/** Decode one historical generation without publishing a successor. */
    	async prepareStoredMigration(id, selected, signal) {
    		let prepared;
    		let validateRelatedSources;
    		try {
    			const children = async () => (await this.listArtifacts(signal)).filter((source) => source.header.origin === "subagent" && source.header.parentSession === id);
    			const sources = await children();
    			const related = await prepareCatalogFacts(id, sources, this.compression, signal);
    			for (const failure of related.failures) this.ctx.logger.warn(`${this.name}: session "${id}" catalog retained a child with unknown descriptor (raw log: ${failure.path}): ${String(failure.error)}`);
    			const membership = sources.map((source) => source.path).sort();
    			validateRelatedSources = async () => {
    				const current = (await children()).map((source) => source.path).sort();
    				const before = new Set(membership);
    				const after = new Set(current);
    				const changed = current.find((path) => !before.has(path)) ?? membership.find((path) => !after.has(path));
    				if (changed !== void 0) throw new JsonlGenerationSourceChangedError(changed);
    				await related.validate();
    			};
    			prepared = await prepareJsonlMigration({
    				sourcePath: selected.sourcePath,
    				sourceVersion: selected.sourceVersion,
    				currentPath: selected.currentPath,
    				compression: this.compression,
    				format: {
    					...this.generationFormat,
    					createRestore: (header) => createSessionFormatCatalogWithChildren(related.facts).createRestore(header, {
    						recovery: "recoverable",
    						validation: "transformed"
    					})
    				},
    				validateRelatedSources,
    				verifyCurrentFile: verifyCurrentGenerationInWorker,
    				validateHistoricalHeader: (headerValue) => this.validateSourceIdentity(selected, headerValue, id, signal),
    				signal
    			});
    		} catch (error) {
    			throw this.generationFailure(id, selected, error);
    		}
    		const meta = this.currentHeader(prepared.artifact.header);
    		assertStoredId(id, meta);
    		const events = prepared.artifact.events;
    		validateStoredEvents(meta, events, {
    			kind: "jsonl",
    			path: selected.sourcePath
    		});
    		const stored = {
    			status: "prepared",
    			validateRelatedSources,
    			meta,
    			...freezeStoredEvents(events),
    			tornTruncateTo: void 0,
    			recoveredTail: [],
    			inheritedEventCount: SessionLogOffset(prepared.artifact.inheritedEventCount),
    			revision: fileRevision(prepared.sourceIdentity),
    			publication: {
    				source: selected,
    				value: prepared
    			}
    		};
    		this.memoizeStoredLog(id, stored);
    		return stored;
    	}
    	/** Publish a prepared historical log before granting write access. */
    	async publishStoredMigration(id, stored) {
    		const migration = stored.publication;
    		let identity;
    		try {
    			identity = await migration.value.publish();
    		} catch (error) {
    			/* v8 ignore else -- a newer preparation may have replaced this stale cache entry. */
    			if (this.coldLogMemo.get(id) === stored) this.dropColdLogMemo(id);
    			throw this.generationFailure(id, migration.source, error);
    		}
    		const published = {
    			status: "current",
    			meta: stored.meta,
    			eventState: stored.eventState,
    			events: stored.events,
    			tornTruncateTo: stored.tornTruncateTo,
    			recoveredTail: stored.recoveredTail,
    			inheritedEventCount: stored.inheritedEventCount,
    			revision: fileRevision(identity)
    		};
    		this.memoizeStoredLog(id, published);
    		return published;
    	}
    	/** Translate generation-layer failures into the persistence seam's error vocabulary. */
    	generationFailure(id, selected, error) {
    		if (error instanceof JsonlGenerationUnsupportedMigrationError) return new SessionFormatUnsupportedError(`${error.message}; source v${error.fromVersion} artifact remains unchanged (raw log: ${selected.sourcePath})`, {
    			kind: "jsonl",
    			path: selected.sourcePath
    		});
    		if (error instanceof JsonlGenerationSourceChangedError) return error;
    		if (error instanceof SessionFormatUnsupportedError || error instanceof SessionPersistenceCorruptionError || isErrnoException(error) || error instanceof DOMException && error.name === "AbortError") return error;
    		return new SessionPersistenceCorruptionError(`session "${id}": stored log is corrupt: ${String(error)} (raw log: ${selected.sourcePath})`, { cause: error });
    	}
    	/**
    	* Read, parse, and validate one stored log as the current logical prefix.
    	* @param path - the artifact file to read.
    	* @param expectedId - the session identity the artifact must carry.
    	* @param signal - optional cancellation for the stat/read/decode work.
    	* @returns the validated stored log with any torn-tail truncation point.
    	*/
    	async readStoredLog(path, expectedId, signal) {
    		signal?.throwIfAborted();
    		const probe = fileRevision(await stat(path, { bigint: true }));
    		const memoized = this.coldLogMemo.get(expectedId);
    		if (memoized?.status === "current" && memoized.revision === probe) {
    			this.coldLogMemo.delete(expectedId);
    			this.coldLogMemo.set(expectedId, memoized);
    			return memoized;
    		}
    		const { bytes, identity } = await readStableJsonlFile(path, signal);
    		return this.decodeStoredLog(path, expectedId, bytes, fileRevision(identity), signal);
    	}
    	/** Decode and memoize one already-stable current physical snapshot. */
    	async decodeStoredLog(path, expectedId, buffer, revision, signal) {
    		let parsed;
    		try {
    			if (this.compression === "zstd") parsed = await this.readZstdPrefix(buffer, signal);
    			else {
    				signal?.throwIfAborted();
    				const { meta, inheritedEventCount, events, committedBytes } = scanLog(buffer);
    				signal?.throwIfAborted();
    				parsed = {
    					meta,
    					inheritedEventCount,
    					events,
    					tornTruncateTo: committedBytes < buffer.byteLength ? committedBytes : void 0,
    					recoveredTail: []
    				};
    			}
    		} catch (error) {
    			signal?.throwIfAborted();
    			if (error instanceof SessionFormatUnsupportedError) throw new SessionFormatUnsupportedError(`${error.message} (raw log: ${path})`, {
    				kind: "jsonl",
    				path
    			});
    			throw new SessionPersistenceCorruptionError(`session "${expectedId}": stored log is corrupt: ${String(error)} (raw log: ${path})`, { cause: error });
    		}
    		signal?.throwIfAborted();
    		await this.assertStoredIdentity(path, SESSION_FORMAT_VERSION, parsed.meta, expectedId, signal);
    		signal?.throwIfAborted();
    		assertStoredId(expectedId, parsed.meta);
    		const location = this.locate(parsed.meta);
    		validateStoredEvents(parsed.meta, parsed.events, location);
    		const { events, ...rest } = parsed;
    		const stored = {
    			status: "current",
    			...rest,
    			...freezeStoredEvents(events),
    			revision
    		};
    		this.memoizeStoredLog(expectedId, stored);
    		return stored;
    	}
    /** Insert one parsed log into the bounded handoff cache. */
    memoizeStoredLog(id, stored) {
    		const previous = this.coldLogMemo.get(id);
    		if (previous !== undefined) this.coldLogMemoBytes = Math.max(0, this.coldLogMemoBytes - (previous.estimatedBytes ?? 0));
    		const estimatedBytes = estimateDecodedEventsBytes(Array.isArray(stored.events) ? stored.events : []);
    		Object.defineProperty(stored, "estimatedBytes", { value: estimatedBytes, enumerable: false, configurable: true });
    		this.coldLogMemoBytes += estimatedBytes;
    		this.coldLogMemo.delete(id);
    		this.coldLogMemo.set(id, stored);
    		// ## 双上限淘汰：条数（原语义）+ 估算字节（新增）。pin 期条目不淘汰。
    		for (const oldest of this.coldLogMemo.keys()) {
    			if (this.coldLogMemo.size <= COLD_LOG_MEMO_MAX_ENTRIES && this.coldLogMemoBytes <= COLD_LOG_MEMO_MAX_BYTES) break;
    			if (COLD_LOG_PINNED.has(oldest)) continue;
    			const victim = this.coldLogMemo.get(oldest);
    			this.coldLogMemoBytes = Math.max(0, this.coldLogMemoBytes - (victim?.estimatedBytes ?? 0));
    			this.coldLogMemo.delete(oldest);
    		}
   	}
    	/** 失效一条 memo（**同时**扣减字节账；所有 invalidation 都必须走这里）。 */
    	dropColdLogMemo(id) {
    		const entry = this.coldLogMemo.get(id);
    		if (entry === undefined) return;
    		this.coldLogMemoBytes = Math.max(0, this.coldLogMemoBytes - (entry.estimatedBytes ?? 0));
    		this.coldLogMemo.delete(id);
    	}
    	/** cold-log memo 的只读统计（条数 + 估算字节 + 双上限），供诊断/真机核对。 */
    	get coldLogMemoStats() {
    		return {
    			entries: this.coldLogMemo.size,
    			bytes: this.coldLogMemoBytes,
    			maxEntries: COLD_LOG_MEMO_MAX_ENTRIES,
    			maxBytes: COLD_LOG_MEMO_MAX_BYTES
    		};
    	}
    	/**
    	* Resolve a session's current-generation log path.
    	* @param id - the stored session to locate.
    	* @param signal - optional cancellation for the directory scans.
    	* @returns the current artifact path, or `undefined` while only a historical generation exists.
    	*/
    	async resolveCurrentLog(id, signal) {
    		await this.ensureRootEncoding();
    		signal?.throwIfAborted();
    		const selected = await this.findLog(id, signal);
    		// [NULL-EXIT 8/17] 合法无值 — findLog 未找到任何代 ⇒ 当前代不存在。
    		if (selected === void 0) return void 0;
    		if (selected.sourceVersion === SESSION_FORMAT_VERSION) return selected.sourcePath;
    		// [NULL-EXIT 9/17] 合法无值 — 只有历史代（sourceVersion < 当前）；文档化 "undefined while only a historical generation exists"。
    		if (selected.sourceVersion < SESSION_FORMAT_VERSION) return void 0;
    		throw new SessionFormatUnsupportedError(`${sessionFormatVersionRefusal(id, selected.sourceVersion)} (raw log: ${selected.sourcePath})`, {
    			kind: "jsonl",
    			path: selected.sourcePath
    		});
    	}
    	// ============================================================
    	// ## WRITEPATH-TRIM（插件侧前缀裁剪）在本文件内**不可达** —— 代码依据
    	//
    	// 审计疑问：裁剪后数组长度与宿主 `batch.length` 不一致 → 磁盘 seq 空洞。
    	// 在本副本（vendor）内的结论：**不可达，且无法在此校验**。依据：
    	//
    	// 1) `WRITEPATH-TRIM` 在本文件**零出现**；它只存在于插件侧
    	//    `lib/windowed-log.js`（`:3525` 注释、`:3539` diag、`:4552` 注释）。
    	// 2) 本文件写路径对 `events` **没有任何数组变换**：
    	//    `persistBatch → appendLines → encodeEventBatch → eventLines` 与
    	//    `persistBatch → materialize → encodeMaterialization → eventLines`；
    	//    `eventLines(events)` 是 `events.map(eventLine).join("\n")`（纯映射，不裁剪、
    	//    不丢头尾）；`rollbackAppend` 只按**字节**回滚（`truncate(path, before.size)`），
    	//    不增删行。grep 结论：本文件 `events.slice/splice/filter/sort/pop/shift/reverse`
    	//    只出现在**读路径**（`read`/`readPrimed`/`readCurrent` 的 `slice(offset, …)`）。
    	// 3) `persistBatch(header, events, isMaterialized, inheritedEventCount)` 的签名里
    	//    **没有「期望条数」**参数：裁剪发生在本文件**之外**的上游包装
    	//    （`lib/write-guard.js` / `index.js` / `lib/windowed-log.js` 包在
    	//    `SessionBatchWriterStore.persistBatch` 外），宿主原始 `batch.length`
    	//    永远不进入本文件 → 本文件没有可比较的基准。
    	// 4) 要在这里校验「磁盘条数 == 宿主 batch.length」，只能 (a) 改宿主 API 加参数，
    	//    或 (b) 在本文件猜测上游裁剪意图 —— 两者都会改变宿主语义/新增哨兵，
    	//    硬约束明令禁止。
    	//
    	// ⇒ 风险正确落点是插件侧包装（`windowed-log.js` 裁剪点 / `write-guard.js` 写前钩子），
    	//    不在本副本。本副本只保证：**写入口不会自己裁剪**（见 `assertWritableBatch`）。
    	// ============================================================
    	/**
    	* Durably append one validated batch; lazily materializes on the first write.
    	*
    	* **本副本改动**：入口处补 `assertWritableBatch`（写前必填校验）。宿主原型里这一步是
    	* 「相信调用方已经校验过」，但存储层写入口可被插件/`agent-loop` 直接调用，
    	* 坏批次会静默落盘（见 `assertWritableBatch` 的说明）。
    	*
    	* ## 写后回读：**未实现**
    	*
    	* 写后回读未实现：成本与 I/O 行为变化，需编排方批准；当前正确性依赖上游三层
    	* （index 闸门 / write-guard / windowed-log 回盘校验）。
    	*
    	* 具体成本：写完立刻回读刚写的帧、解压、比对 seq/行数才是「写成功」的强证据，
    	* 但它给每次 append 增加一次 `read` + zstd inflate + `JSON.parse`（正常 2 行批次
    	* ≈ 一次额外 frame 解压，48k 帧的会话上写放大接近 read 侧成本），并且**改变宿主
    	* 写盘路径的 I/O 行为**——按硬约束属于「必须编排方先批准」的范畴，本轮不实现。
    	*
    	* @param header - the session's stored header.
    	* @param events - the validated contiguous batch, in seq order.
    	* @param isMaterialized - whether the session already has a durable artifact.
    	* @param inheritedEventCount - the exact fork-inherited prefix length written into a materializing header line.
    	*/
    	async persistBatch(header, events, isMaterialized, inheritedEventCount) {
    		assertWritableBatch(events, "persistBatch");
    		this.dropColdLogMemo(header.id);
    		await this.ensureRootEncoding();
    		if (isMaterialized) await this.appendLines(header, events);
    		else {
    			await this.materialize(header, inheritedEventCount, events);
    			this.tracker.materialized(header.id);
    		}
    	}
    	/**
    	* Materialize a header-only artifact for an explicitly durable empty session.
    	* @param header - the session's stored header.
    	* @param inheritedEventCount - the exact fork-inherited prefix length written into the header line.
    	*/
    	async persistHeader(header, inheritedEventCount) {
    		this.dropColdLogMemo(header.id);
    		await this.ensureRootEncoding();
    		await this.materialize(header, inheritedEventCount, []);
    		this.tracker.materialized(header.id);
    	}
    	/**
    	* Truncate a torn physical tail durably before this session's first new append.
    	* @param header - the session's stored header.
    	* @param truncateTo - the byte offset the artifact is truncated to.
    	*/
    	async truncateTornTail(header, truncateTo) {
    		this.dropColdLogMemo(header.id);
    		await this.repair(header, truncateTo);
    		this.ctx.logger.warn(`${this.name}: session "${header.id}" recovered from a torn tail; incomplete tail bytes were discarded`);
    	}
    	/**
    	* Whether this process still tracks a created-but-unmaterialized session.
    	* @param id - the session to test.
    	* @returns true while the pending entry exists.
    	*/
    	hasPendingSession(id) {
    		return this.tracker.hasPending(id);
    	}
    	/**
    	* Release one handle's backend bookkeeping on close.
    	* @param handle - the closing handle.
    	* @param materialized - whether the session reached durable storage.
    	*/
    	releaseHandle(handle, materialized) {
    		this.tracker.release(handle, materialized);
    	}
    	/**
    	* Acquire the session directory's kernel write lock; the kernel holds it
    	* until the handle's close releases the descriptor, including on process death.
    	* @param id - the session the lock guards.
    	* @param cwd - header cwd used to derive the directory for a fresh session.
    	* @param dir - the resolved directory of an existing artifact, when known.
    	* @returns the held lock.
    	*/
    	acquireLease(id, cwd, dir = sessionDir(this.root, cwd, id)) {
    		return SessionWriteLease.acquire(dir, id);
    	}
    	/**
    	* Acquire the cross-process write lock for a materializing created session,
    	* called by its handle immediately before the first log bytes publish.
    	* @param header - the session's stored header (its cwd derives the directory).
    	* @returns the held lock.
    	*/
    	async acquireWriteLease(header) {
    		await this.rejectOppositeArtifact(header.cwd, header.id);
    		return this.acquireLease(header.id, header.cwd);
    	}
    	/** Decode complete frames and retain complete JSONL records from a torn final frame. */
    	async readZstdPrefix(buffer, signal) {
    		signal?.throwIfAborted();
    		const { frames, tornStart } = scanZstdFrames(buffer);
    		signal?.throwIfAborted();
    		if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
    		const decoder = createZstdFrameDecoder();
    		let yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;
    		try {
    			const decodedFrames = decoder.decode(buffer, frames);
    			signal?.throwIfAborted();
    			const headerFrame = decodedFrames.next();
    			signal?.throwIfAborted();
    			/* v8 ignore next -- a non-empty structural frame list makes the decoder yield its first frame or throw. */
    			if (headerFrame.done) throw new Error("empty or header-less Zstandard session log");
    			assertZstdHeaderFrame(headerFrame.value);
    			const scanner = new SessionLogScanner(headerFrame.value);
    			let remainingFrames = frames.length - 1;
    			for (const plaintext of decodedFrames) {
    				signal?.throwIfAborted();
    				scanner.write(plaintext);
    				remainingFrames -= 1;
    				if (remainingFrames > 0 && performance.now() >= yieldDeadline) {
    					await scheduler.yield();
    					signal?.throwIfAborted();
    					yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;
    				}
    			}
    			signal?.throwIfAborted();
    			const complete = scanner.checkpoint();
    			if (complete.committedBytes !== complete.inputBytes) throw new Error("corrupt Zstandard session log: complete frame contains a torn JSONL record");
    			if (tornStart === void 0) {
    				const prefix = scanner.finish();
    				return {
    					meta: prefix.meta,
    					inheritedEventCount: prefix.inheritedEventCount,
    					events: prefix.events,
    					tornTruncateTo: void 0,
    					recoveredTail: []
    				};
    			}
    			let recoveredPlaintext = Buffer.alloc(0);
    			try {
    				signal?.throwIfAborted();
    				recoveredPlaintext = await decompressZstdPrefix(buffer.subarray(tornStart));
    			} catch {
    				/* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
    				if (signal?.aborted) signal.throwIfAborted();
    			}
    			signal?.throwIfAborted();
    			scanner.write(recoveredPlaintext);
    			const prefix = scanner.finish();
    			return {
    				meta: prefix.meta,
    				inheritedEventCount: prefix.inheritedEventCount,
    				events: prefix.events,
    				tornTruncateTo: tornStart,
    				recoveredTail: prefix.events.slice(complete.eventCount)
    			};
    		} catch (error) {
    			/* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
    			if (signal?.aborted) signal.throwIfAborted();
    			throw error;
    		} finally {
    			decoder.close();
    		}
    	}
    	/** Enumerate selected physical generations without interpreting their headers or bodies. */
    	async listGenerations(signal) {
    		return (await this.mapSessionDirectories((dir) => {
    			signal?.throwIfAborted();
    			return this.resolveGenerationInDirectory(dir, signal);
    		}, signal)).filter((source) => source !== void 0);
    	}
    	/**
    	* Apply `task` to every Session directory through the shared listing
    	* limiter. Results and the first failure follow the sequential
    	* project-then-directory order; a project whose listing fails ends the
    	* traversal after the directories of the projects before it.
    	* @param task - per-directory operation; must not wait on the listing limiter.
    	* @param signal - optional cancellation for directory listings.
    	* @returns per-directory results in traversal order.
    	*/
    	async mapSessionDirectories(task, signal) {
    		const limit = this.listLimit;
    		const projects = await settleLimited(limit, await limit(() => this.listProjectDirs(signal)), (project) => this.listSessionDirs(project, signal));
    		const dirs = [];
    		let projectFailure;
    		for (const outcome of projects) {
    			if (outcome.status === "rejected") {
    				projectFailure = outcome;
    				break;
    			}
    			for (const dir of outcome.value) dirs.push(dir);
    		}
    		const results = settledValues(await settleLimited(limit, dirs, task));
    		if (projectFailure !== void 0) throw projectFailure.reason;
    		return results;
    	}
    	/** Historical logical events depend on the corpus, including members with unreadable headers. */
    	async historicalCorpusRevision(signal) {
    		const paths = (await this.listGenerations(signal)).map((source) => source.sourcePath).sort();
    		const entries = settledValues(await settleLimited(this.listLimit, paths, async (path) => {
    			signal?.throwIfAborted();
    			try {
    				return {
    					path,
    					revision: fileRevision(await stat(path, { bigint: true }))
    				};
    			} catch (error) {
    				if (!isENOENT(error)) throw error;
    				return {
    					path,
    					revision: "missing"
    				};
    			}
    		}));
    		const hash = createHash("sha256");
    		for (const { path, revision } of entries) hash.update(JSON.stringify([path, revision]));
    		signal?.throwIfAborted();
    		return hash.digest("hex");
    	}
    	async listArtifacts(signal) {
    		signal?.throwIfAborted();
    		await this.ensureRootEncoding();
    		signal?.throwIfAborted();
    		const generations = await this.listGenerations(signal);
    		const headers = await settleLimited(this.listLimit, generations, async (selected) => {
    			signal?.throwIfAborted();
    			try {
    				return {
    					selected,
    					metadata: await this.readGenerationHeader(selected, void 0, signal)
    				};
    			} catch (error) {
    				if (error instanceof SessionFormatUnsupportedError || error instanceof SessionPersistenceCorruptionError) return {
    					selected,
    					metadata: void 0
    				};
    				throw error;
    			}
    		});
    		const artifacts = [];
    		const ids = /* @__PURE__ */ new Set();
    		for (const outcome of headers) {
    			if (outcome.status === "rejected") throw outcome.reason;
    			const { selected, metadata } = outcome.value;
    			if (metadata === void 0) continue;
    			if (ids.has(metadata.header.id)) throw new Error(`duplicate JSONL session id "${metadata.header.id}" appears in multiple project directories`);
    			ids.add(metadata.header.id);
    			artifacts.push({
    				...metadata,
    				path: selected.sourcePath,
    				sourceVersion: selected.sourceVersion
    			});
    		}
    		signal?.throwIfAborted();
    		return artifacts;
    	}
    	/** Read and translate one selected generation header without inspecting its body. */
    	async readGenerationHeader(selected, expectedId, signal) {
    		let first;
    		try {
    			first = this.compression === "zstd" ? await this.readFirstZstdLine(selected.sourcePath, signal) : await this.readFirstLine(selected.sourcePath, signal);
    		} catch (error) {
    			signal?.throwIfAborted();
    			// [NULL-EXIT 10/17] 合法无值 — 读首行时文件消失（ENOENT）⇒ 该代已不存在。
    			if (isENOENT(error)) return void 0;
    			throw error;
    		}
    		signal?.throwIfAborted();
    		// [NULL-EXIT 11/17] 合法无值 — 空文件 / 没有完整首行（readFirstLine/readFirstZstdLine 的文档化返回值）。
    		if (first === void 0) return void 0;
    		let value;
    		try {
    			value = JSON.parse(first);
    		} catch (error) {
    			// 保留宿主契约（畸形头 ≡ 无会话，list()/stat() 继续跑），但**留痕 + 计数**：
    			// reason=json 专指「头部行 JSON 损坏」，与下方 catalog 的「格式不符」是两个原因。
    			noteMalformedHeader(expectedId, "json", "readGenerationHeader", selected.sourcePath);
    			return;
    		}
    		assertNoRetiredHeaderFields(value);
    		const result = sessionFormatCatalog.readHeader(value);
    		if ("storedVersion" in result && result.storedVersion !== selected.sourceVersion) throw new Error(`session generation filename identifies v${selected.sourceVersion}, but its header identifies v${result.storedVersion}`);
    		if (result.status === "unsupported") {
    			const physicalId = String(value.id);
    			let reason = result.reason;
    			/* v8 ignore else -- released historical header migrations cannot refuse after physical decoding. */
    			if (result.storedVersion > SESSION_FORMAT_VERSION) reason = sessionFormatVersionRefusal(physicalId, result.storedVersion);
    			throw new SessionFormatUnsupportedError(`${reason} (raw log: ${selected.sourcePath})`, {
    				kind: "jsonl",
    				path: selected.sourcePath
    			});
    		}
    		// [NULL-EXIT 12/17] 合法无值 — 头部畸形（format catalog status=malformed）；宿主把畸形头当「无有效会话」。
    		// 保留该容错（改抛会让一个坏会话拖垮整份 list），但**留痕 + 计数**：reason=status（格式不符，不是 JSON 损坏）。
    		if (result.status === "malformed") {
    			noteMalformedHeader(expectedId, "status", "readGenerationHeader", selected.sourcePath);
    			return void 0;
    		}
    		const header = this.currentHeader(result.header);
    		await this.assertStoredIdentity(selected.sourcePath, selected.sourceVersion, header, expectedId, signal);
    		return {
    			header,
    			formatStatus: result.status
    		};
    	}
    	/** Convert format-catalog string identities to current branded Session metadata. */
    	currentHeader(header) {
    		/* v8 ignore next 3 -- readable catalog results are restored to its configured current version. */
    		if (header.version !== SESSION_FORMAT_VERSION) throw new Error(`format catalog returned non-current logical header v${header.version}`);
    		return {
    			version: SESSION_FORMAT_VERSION,
    			id: SessionId(header.id),
    			createdAt: header.createdAt,
    			...header.cwd === void 0 ? {} : { cwd: header.cwd },
    			...header.parentSession === void 0 ? {} : { parentSession: SessionId(header.parentSession) },
    			isSeeded: header.isSeeded,
    			...header.origin === void 0 ? {} : { origin: header.origin },
    			delegationDepth: header.delegationDepth,
    			...header.agentPreset === void 0 ? {} : { agentPreset: header.agentPreset }
    		};
    	}
    	/** Atomically write the header line + first batch (temp-write, fsync, publish). */
    	async materialize(meta, inheritedEventCount, events) {
    		// 写前必填校验（本副本新增）：坏批次绝不能被 [header][body] 原子发布出去。
    		assertWritableBatch(events, "materialize");
    		const project = projectDir(this.root, meta.cwd);
    		const dir = sessionDir(this.root, meta.cwd, meta.id);
    		const finalPath = logPath(this.root, meta.cwd, meta.id, this.compression);
    		await this.rejectOppositeArtifact(meta.cwd, meta.id);
    		const content = await this.encodeMaterialization(meta, inheritedEventCount, events);
    		/* v8 ignore next -- native Windows coverage exercises this platform dispatch; Linux covers the POSIX peer */
    		if (process.platform === "win32") await this.materializeWin32(project, dir, finalPath, meta.id, content);
    		else await this.materializePosix(project, dir, finalPath, meta.id, content);
    	}
    	/* v8 ignore start -- Windows uses the Win32 durable-publish path; POSIX coverage exercises this peer. */
    	async materializePosix(project, dir, finalPath, id, content) {
    		await mkdir(this.root, {
    			recursive: true,
    			mode: 448
    		});
    		await this.syncDirPosix(dirname(this.root));
    		await mkdir(project, {
    			recursive: true,
    			mode: 448
    		});
    		await this.syncDirPosix(this.root);
    		await mkdir(dir, {
    			recursive: true,
    			mode: 448
    		});
    		await this.syncDirPosix(project);
    		await this.rejectExistingLog(finalPath, id);
    		const tmp = await this.writeSyncedTempFile(finalPath, content);
    		let linked = false;
    		try {
    			await link(tmp, finalPath);
    			linked = true;
    		} finally {
    			/* v8 ignore next -- link failure is the TOCTOU/IO race guarded above; not reachable in test */
    			if (!linked) await rm(tmp, { force: true });
    		}
    		await this.syncDirPosix(dir);
    		try {
    			await rm(tmp, { force: true });
    		} catch {}
    	}
    	/* v8 ignore stop */
    	/* v8 ignore start -- native Windows coverage exercises this integration path */
    	async materializeWin32(project, dir, finalPath, id, content) {
    		await ensureDurableDirectoryWin32(this.root);
    		await ensureDurableDirectoryWin32(project);
    		await ensureDurableDirectoryWin32(dir);
    		await this.rejectExistingLog(finalPath, id);
    		const tmp = await this.writeSyncedTempFile(finalPath, content);
    		try {
    			await publishNewFileWin32(tmp, finalPath);
    		} catch (error) {
    			await rm(tmp, { force: true });
    			throw error;
    		}
    	}
    	/* v8 ignore stop */
    	async rejectExistingLog(finalPath, id) {
    		/* v8 ignore next 3 -- create guards collisions before materialize; this is a TOCTOU backstop */
    		if (await this.resolveGenerationInDirectory(dirname(finalPath)) !== void 0) throw new Error(`refusing to materialize "${id}": a log already exists on disk (open it instead)`);
    	}
    	async writeSyncedTempFile(finalPath, content) {
    		const tmp = `${finalPath}.${randomBytes(6).toString("hex")}.tmp`;
    		const handle = await open(tmp, "wx", 384);
    		try {
    			await handle.writeFile(content);
    			await handle.sync();
    		} finally {
    			await handle.close();
    		}
    		return tmp;
    	}
    	/** Encode the header and first batch without combining their frame boundaries. */
    	async encodeMaterialization(meta, inheritedEventCount, events) {
    		const header = JSON.stringify(toHeaderLine(meta, meta.isSeeded ? inheritedEventCount : void 0)) + "\n";
    		if (events.length === 0) return this.compression === "none" ? header : compressZstdFrame(header);
    		const body = eventLines(events) + "\n";
    		if (this.compression === "none") return header + body;
    		const headerFrame = await compressZstdFrame(header);
    		const eventFrame = await compressZstdFrame(body);
    		return Buffer.concat([headerFrame, eventFrame]);
    	}
    	/** Encode one durable append batch in the configured physical representation. */
    	async encodeEventBatch(events) {
    		const body = eventLines(events) + "\n";
    		return this.compression === "zstd" ? compressZstdFrame(body) : body;
    	}
    	/** fsync a POSIX directory so a just-created/renamed entry is crash-durable. */
    	/* v8 ignore start -- Windows uses write-through namespace operations; POSIX coverage exercises directory fsync. */
    	async syncDirPosix(dir) {
    		const handle = await open(dir, "r");
    		try {
    			await handle.sync();
    		} finally {
    			await handle.close();
    		}
    	}
    	/* v8 ignore stop */
    	/**
    	* Append and fsync event lines. On a partial write or sync failure, restore the
    	* previous size before rethrowing because the unchanged cursor will retry the
    	* batch; leaving partial bytes would create duplicate sequence numbers.
    	*/
    	async appendLines(meta, events) {
    		// 写前必填校验（本副本新增）：这是字节真正 append 到盘上的最后一道。
    		assertWritableBatch(events, "appendLines");
    		const content = await this.encodeEventBatch(events);
    		const path = logPath(this.root, meta.cwd, meta.id, this.compression);
    		const handle = await open(path, "a");
    		let closed = false;
    		const closeAppendHandle = async () => {
    			if (closed) return;
    			closed = true;
    			await handle.close();
    		};
    		try {
    			const { size: before } = await handle.stat();
    			try {
    				await handle.writeFile(content);
    				await handle.sync();
    			} catch (error) {
    				try {
    					await closeAppendHandle();
    					await this.rollbackAppend(path, before);
    				} catch (rollbackError) {
    					throw new AggregateError([error, rollbackError], `failed to roll back append to "${path}"`);
    				}
    				throw error;
    			}
    		} finally {
    			await closeAppendHandle();
    		}
    	}
    	async rollbackAppend(path, size) {
    		const handle = await open(path, "r+");
    		try {
    			await handle.truncate(size);
    			await handle.sync();
    		} finally {
    			await handle.close();
    		}
    	}
    	/** Truncate the log file to `offset` bytes and fsync (discard the crash tail). */
    	async repair(meta, offset) {
    		const path = logPath(this.root, meta.cwd, meta.id, this.compression);
    		await truncate(path, offset);
    		const handle = await open(path, "r+");
    		try {
    			await handle.sync();
    		} finally {
    			await handle.close();
    		}
    	}
    	/**
    	* Read the first newline-terminated line of a file without loading the whole
    	* file. Returns undefined if the file is empty or has no complete first line.
    	* Reads in bounded chunks so a huge log costs only the header read.
    	*/
    	async readFirstLine(path, signal) {
    		signal?.throwIfAborted();
    		const handle = await open(path, "r");
    		try {
    			signal?.throwIfAborted();
    			const chunks = [];
    			const buf = Buffer.alloc(8192);
    			for (;;) {
    				signal?.throwIfAborted();
    				const { bytesRead } = await handle.read(buf, 0, buf.length, null);
    				signal?.throwIfAborted();
    				// [NULL-EXIT 13/17] 合法无值 — 读到 EOF 仍无换行（空文件/无完整首行，文档化 "Returns undefined if the file is empty or has no complete first line"）。
    				if (bytesRead === 0) return void 0;
    				const slice = buf.subarray(0, bytesRead);
    				const nl = slice.indexOf(10);
    				if (nl !== -1) {
    					chunks.push(slice.subarray(0, nl));
    					signal?.throwIfAborted();
    					return Buffer.concat(chunks).toString("utf8");
    				}
    				chunks.push(Buffer.from(slice));
    			}
    		} finally {
    			await handle.close();
    		}
    	}
    	/** Read only the header frame; compression failures reject as corruption, while I/O and cancellation propagate. */
    	async readFirstZstdLine(path, signal) {
    		signal?.throwIfAborted();
    		const handle = await open(path, "r");
    		try {
    			signal?.throwIfAborted();
    			let content = Buffer.alloc(0);
    			const chunk = Buffer.alloc(8192);
    			for (;;) {
    				signal?.throwIfAborted();
    				const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    				signal?.throwIfAborted();
    				// [NULL-EXIT 14/17] 合法无值 — 读到 EOF 仍无完整首帧（空文件/无完整首行）。
    				if (bytesRead === 0) return void 0;
    				signal?.throwIfAborted();
    				content = Buffer.concat([content, chunk.subarray(0, bytesRead)]);
    				signal?.throwIfAborted();
    				try {
    					const first = scanZstdFrames(content, 1).frames[0];
    					if (first === void 0) continue;
    					const plaintext = await decompressZstdFrame(content.subarray(first.start, first.end));
    					signal?.throwIfAborted();
    					assertZstdHeaderFrame(plaintext);
    					return plaintext.subarray(0, -1).toString("utf8");
    				} catch (error) {
    					/* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
    					if (signal?.aborted) signal.throwIfAborted();
    					throw new SessionPersistenceCorruptionError(`corrupt Zstandard session log: header frame failed validation: ${String(error)} (raw log: ${path})`, { cause: error });
    				}
    			}
    		} finally {
    			await handle.close();
    		}
    	}
    	/** Select the numerically highest canonical generation in one Session directory. */
    	async resolveGenerationInDirectory(dir, signal) {
    		signal?.throwIfAborted();
    		let entries;
    		try {
    			entries = await readdir(dir, { withFileTypes: true });
    		} catch (error) {
    			// [NULL-EXIT 15/17] 合法无值 — 会话目录不存在（ENOENT）⇒ 该目录没有代。
    			if (isENOENT(error)) return void 0;
    			throw error;
    		}
    		signal?.throwIfAborted();
    		const generations = [];
    		const opposite = [];
    		for (const entry of entries) {
    			const version = parseGenerationLogFilename(entry.name, this.compression);
    			if (version !== void 0) {
    				generations.push({
    					path: join(dir, entry.name),
    					version
    				});
    				continue;
    			}
    			if (parseGenerationLogFilename(entry.name, this.oppositeCompression()) !== void 0) opposite.push(join(dir, entry.name));
    		}
    		if (opposite.length > 0) throw this.encodingMismatch(opposite[0]);
    		const latest = generations.sort((left, right) => right.version - left.version)[0];
    		// [NULL-EXIT 16/17] 合法无值 — 目录里没有任何规范代（generations 为空）。
    		if (latest === void 0) return void 0;
    		return {
    			sourcePath: latest.path,
    			sourceVersion: latest.version,
    			currentPath: join(dir, generationLogFilename(sessionFormatCatalog.currentVersion, this.compression))
    		};
    	}
    	/** Find the unique authoritative generation for an id across project directories. */
    	async findLog(id, signal) {
    		const matches = [];
    		for (const project of await this.listProjectDirs(signal)) {
    			signal?.throwIfAborted();
    			await this.rejectLegacyFlatArtifact(project, id, signal);
    			signal?.throwIfAborted();
    			const dir = join(project, encodeSegment(id));
    			const selected = await this.resolveGenerationInDirectory(dir, signal);
    			if (selected !== void 0) matches.push(selected);
    		}
    		if (matches.length > 1) throw new Error(`duplicate JSONL session id "${id}" appears in multiple project directories`);
    		signal?.throwIfAborted();
    		return matches[0];
    	}
    	/** Require an existing configured root to be a readable directory. */
    	assertUsableRoot() {
    		try {
    			readdirSync(this.root);
    		} catch (error) {
    			if (isENOENT(error)) return;
    			throw error;
    		}
    	}
    	/** Reject metadata that does not identify the selected physical log. */
    	async assertStoredIdentity(path, storedVersion, meta, expectedId, signal) {
    		signal?.throwIfAborted();
    		if (expectedId !== void 0 && meta.id !== expectedId) throw new Error(`corrupt session log "${path}": requested id "${expectedId}" does not match header id "${meta.id}"`);
    		let expectedPath;
    		try {
    			expectedPath = generationLogPath(this.root, meta.cwd, meta.id, storedVersion, this.compression);
    		} catch (error) {
    			throw new Error(`corrupt session log "${path}": header id cannot name a storage path`, { cause: error });
    		}
    		if (path !== expectedPath && !await this.sameFile(path, expectedPath, signal)) throw new Error(`corrupt session log "${path}": header id "${meta.id}" and cwd identify "${expectedPath}"`);
    		signal?.throwIfAborted();
    	}
    	/** Validate a supported historical header against the selected source path. */
    	validateSourceIdentity(selected, headerValue, expectedId, signal) {
    		const result = sessionFormatCatalog.readHeader(headerValue);
    		if (result.status !== "current" && result.status !== "migration-required") return;
    		return this.assertStoredIdentity(selected.sourcePath, selected.sourceVersion, this.currentHeader(result.header), expectedId, signal);
    	}
    	/**
    	* Whether two path spellings resolve to the same physical file. This admits
    	* case aliases on case-insensitive filesystems without weakening identity
    	* checks on case-sensitive stores.
    	*/
    	async sameFile(path, expectedPath, signal) {
    		signal?.throwIfAborted();
    		try {
    			const [actual, expected] = await Promise.all([realpath(path), realpath(expectedPath)]);
    			signal?.throwIfAborted();
    			return actual === expected;
    		} catch (error) {
    			signal?.throwIfAborted();
    			/* v8 ignore else -- non-ENOENT realpath failures require an external permission or I/O fault */
    			if (isENOENT(error)) return false;
    			/* v8 ignore next -- non-ENOENT realpath failures are external I/O faults, propagated unchanged */
    			throw error;
    		}
    	}
    	/** The human-readable project directories under the configured root. */
    	async listProjectDirs(signal) {
    		try {
    			signal?.throwIfAborted();
    			const entries = await readdir(this.root, { withFileTypes: true });
    			signal?.throwIfAborted();
    			return entries.filter((e) => e.isDirectory()).map((e) => join(this.root, e.name));
    		} catch (error) {
    			if (isENOENT(error)) return [];
    			throw error;
    		}
    	}
    	/** List session-owned directories and reject the obsolete flat-file layout. */
    	async listSessionDirs(project, signal) {
    		signal?.throwIfAborted();
    		const entries = await readdir(project, { withFileTypes: true });
    		signal?.throwIfAborted();
    		const legacy = entries.find((entry) => entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zstd")));
    		if (legacy !== void 0) throw this.legacyLayout(join(project, legacy.name));
    		return entries.filter((entry) => entry.isDirectory()).map((entry) => join(project, entry.name));
    	}
    	/** Reject a root that already belongs to the other physical encoding. */
    	ensureRootEncoding() {
    		this.rootEncodingCheck ??= this.checkRootEncoding();
    		return this.rootEncodingCheck;
    	}
    	async checkRootEncoding() {
    		await this.mapSessionDirectories(async (dir) => {
    			const incompatible = await this.findOppositeGenerationInDirectory(dir);
    			if (incompatible !== void 0) throw this.encodingMismatch(incompatible);
    		});
    	}
    	async rejectLegacyFlatArtifact(project, id, signal) {
    		signal?.throwIfAborted();
    		const encoded = encodeSegment(id);
    		for (const compression of ["zstd", "none"]) {
    			const path = join(project, encoded + logSuffix(compression));
    			const artifactExists = await this.exists(path);
    			signal?.throwIfAborted();
    			if (artifactExists) throw this.legacyLayout(path);
    		}
    	}
    	async rejectOppositeArtifact(cwd, id) {
    		const path = await this.findOppositeGenerationInDirectory(sessionDir(this.root, cwd, id));
    		if (path !== void 0) throw this.encodingMismatch(path);
    	}
    	/** Return the highest canonical generation encoded with the other configured suffix. */
    	async findOppositeGenerationInDirectory(dir) {
    		let entries;
    		try {
    			entries = await readdir(dir, { withFileTypes: true });
    		} catch (error) {
    			// [NULL-EXIT 17/17] 合法无值 — 目录不存在（ENOENT）⇒ 没有反向编码代。
    			if (isENOENT(error)) return void 0;
    			throw error;
    		}
    		const generations = [];
    		for (const entry of entries) {
    			const version = parseGenerationLogFilename(entry.name, this.oppositeCompression());
    			if (version !== void 0) generations.push({
    				name: entry.name,
    				version
    			});
    		}
    		const latest = generations.sort((left, right) => right.version - left.version)[0];
    		return latest === void 0 ? void 0 : join(dir, latest.name);
    	}
    	oppositeCompression() {
    		return this.compression === "zstd" ? "none" : "zstd";
    	}
    	encodingMismatch(path) {
    		return /* @__PURE__ */ new Error(`session artifact ${JSON.stringify(path)} uses ${logSuffix(this.oppositeCompression())}, but this backend is configured for compression ${JSON.stringify(this.compression)}; use a separate root or select the matching compression mode`);
    	}
    	legacyLayout(path) {
    		return /* @__PURE__ */ new Error(`session artifact ${JSON.stringify(path)} uses the unsupported flat-file layout; use a separate root or move it into a project/session directory before loading`);
    	}
    	async exists(path) {
    		try {
    			await (await open(path, "r")).close();
    			return true;
    		} catch (error) {
    			/* v8 ignore else -- Windows reports file-valued parents as ENOENT; POSIX covers direct ENOTDIR. */
    			if (isENOENT(error)) {
    				/* v8 ignore next -- native Windows coverage exercises this platform dispatch; POSIX reports ENOTDIR from open */
    				if (process.platform === "win32") await this.assertLogParentAllowsAbsence(path);
    				return false;
    			}
    			/* v8 ignore next -- Windows repairs ENOTDIR from ENOENT above; POSIX covers direct ENOTDIR. */
    			throw error;
    		}
    	}
    	/* v8 ignore start -- native Windows coverage exercises this repair; POSIX open reports ENOTDIR before this point. */
    	async assertLogParentAllowsAbsence(path) {
    		try {
    			const parent = dirname(path);
    			if ((await stat(parent)).isDirectory()) return;
    			const error = /* @__PURE__ */ new Error(`ENOTDIR: parent path exists but is not a directory: ${parent}`);
    			error.code = "ENOTDIR";
    			error.path = parent;
    			throw error;
    		} catch (error) {
    			if (isENOENT(error)) return;
    			throw error;
    		}
    	}
    };
    /** JSONL persistence plugin label. */
    const name = "session-persistence-jsonl";
    /** Loader schema for the backend's root, physical encoding, and listing concurrency. */
    const Config = z.object({
    	root: z.string().required(),
    	compression: JsonlCompressionSchema,
    	listConcurrency: z.natural().min(1).default(DEFAULT_LIST_CONCURRENCY)
    });
    /**
    * Mount persistence with live routing and handles retained through the
    * consumer unloads triggered by removing this provider. Consumers must own
    * cleanup in their injecting scope; concurrent root disposal is not ordered.
    * @param ctx - the owning plugin context.
    * @param config - the storage root, physical encoding, and listing concurrency.
    * @returns resolves when the service is ready.
    */
    async function apply(ctx, config) {
    	let service;
    	ctx.effect(function* () {
    		const tracker = new JsonlBackendTracker(name);
    		yield tracker.install(ctx);
    		service = ctx.plugin({
    			name: "session-persistence-jsonl-service",
    			apply(serviceCtx) {
    				new JsonlSessionPersistence(serviceCtx, config, tracker);
    			}
    		});
    		yield service.dispose;
    	}, "session-persistence-jsonl resources");
    	await service.await();
    }
    //#endregion


    // ============================================================================
    // session-firstpaint 新增（只新增，不改上方任何原有逻辑）
    // ============================================================================

    /**
     * open 路径专用：用宿主自己的私有解码器做「壳解码」。
     *
     * - 逐帧解压走 `createZstdFrameDecoder()`（与宿主 `readZstdPrefix` 同一条私有路径）；
     * - 逐行**廉价扫描**只取 `"type":"…"`，`seq` 直接取位置；
     * - 只对「含 surfaceOp 的行 / assistant/attempt / message 类 / tool/result /
     *   request/header / compaction/*」做完整 `JSON.parse`（这些构建期或 fold 要读）；
     * - 其余行产出最小壳 `{ type, seq, time: 0, data: {} }`。
     *
     * 实测（c6fe563f，100,975 事件）：廉价 73,445 行、完整 parse 27,530 行、type/seq 与全量 parse 100% 一致。
     *
     * @param {string} filePath - 会话 `.jsonl.zstd` 绝对路径。
     * @returns {Promise<{ header: object, shell: object[], stats: object }>}
     */
    // ---- 类型索引（sidecar）：命中时不解压任何帧 ----
    const INDEX_MAGIC = 0x58495046 // 'FPIX'
    const INDEX_VERSION = 1

    /** 会话目录旁的索引文件路径（**不改会话文件**）。 */
    function indexPathOf(filePath) {
      const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
      return filePath.slice(0, cut + 1) + '.firstpaint-index.bin'
    }

    /**
    * 读文件头 4KB 的 sha1。
    *
    * **未接线（零调用点）**：本文件内没有任何 `headHashOf(...)` 调用；它只服务于
    * 「sidecar 类型索引」那一版未接线的实现（同类死码：`packIndex` / `unpackIndex` /
    * `indexPathOf` / `decodeShellForOpenIndexed`）。保留作将来把 `surfaceOp` 编进索引时
    * 的参考，**不要**当作活路径。当前生效的指纹是 `shellStampOf`（fileSize/fileMtime/headHash）。
    */
    async function headHashOf(filePath) {
      const buf = await readFile(filePath)
      const head = buf.subarray(0, Math.min(4096, buf.length))
      return createHash('sha1').update(head).digest('hex')
    }

    /** 序列化索引。 */
    function packIndex({ seqCount, fileSize, fileMtime, headHash, types, typeTable, turns, steps, frameOfSeq, keepSeqs, header }) {
      const head = Buffer.from(JSON.stringify({ v: INDEX_VERSION, seqCount, fileSize, fileMtime, headHash, typeTable, header }), 'utf8')
      const lens = [head.length, types.byteLength, turns.byteLength, steps.byteLength, frameOfSeq.byteLength, keepSeqs.byteLength]
      const hdr = Buffer.alloc(8 + lens.length * 4)
      hdr.writeUInt32LE(INDEX_MAGIC, 0)
      hdr.writeUInt32LE(lens.length, 4)
      lens.forEach((n, i) => hdr.writeUInt32LE(n, 8 + i * 4))
      return Buffer.concat([hdr, head, Buffer.from(types.buffer, types.byteOffset, types.byteLength), Buffer.from(turns.buffer, turns.byteOffset, turns.byteLength), Buffer.from(steps.buffer, steps.byteOffset, steps.byteLength), Buffer.from(frameOfSeq.buffer, frameOfSeq.byteOffset, frameOfSeq.byteLength), Buffer.from(keepSeqs.buffer, keepSeqs.byteOffset, keepSeqs.byteLength)])
    }

    /**
     * 反序列化索引（**判别式返回**，不再有哑 `undefined`）。
     *
     * 这条 sidecar 索引路径**当前未接线**（见 `decodeShellForOpen` 注释），保留作将来把
     * `surfaceOp` 编进索引时参考。它的失败只表示「索引不可用」——正常处置是按现场盘重建，
     * 所以返回具体原因而不是 undefined 让调用方猜。
     *
     * @param {Buffer} buf - 索引文件全文（文件不存在时传空 Buffer）。
     * @returns {{ok:true, head:object, types:Uint8Array, turns:Int32Array, steps:Int32Array,
     *   frameOfSeq:Uint32Array, keepSeqs:Int32Array} | {ok:false, reason:string, detail:string}}
     */
    function unpackIndex(buf) {
      const fail = (reason, detail) => ({ ok: false, reason, detail: String(detail).slice(0, 160) })
      try {
        if (buf.length < 8) return fail('layout', `shorter than header: ${buf.length}`)
        if (buf.readUInt32LE(0) !== INDEX_MAGIC) return fail('magic', 'bad magic')
        if (buf.readUInt32LE(4) !== 6) return fail('layout', `section count ${buf.readUInt32LE(4)} != 6`)
        const lens = []
        for (let i = 0; i < 6; i += 1) lens.push(buf.readUInt32LE(8 + i * 4))
        let off = 8 + 6 * 4
        const take = (n) => { const b = Buffer.alloc(n); buf.copy(b, 0, off, off + n); off += n; return b }
        const head = JSON.parse(take(lens[0]).toString('utf8'))
        if (head.v !== INDEX_VERSION) return fail('version', `v${String(head.v)} != v${INDEX_VERSION}`)
        const types = new Uint8Array(take(lens[1]))
        const turns = new Int32Array(take(lens[2]).buffer.slice(0))
        const steps = new Int32Array(take(lens[3]).buffer.slice(0))
        const frameOfSeq = new Uint32Array(take(lens[4]).buffer.slice(0))
        const keepSeqs = new Int32Array(take(lens[5]).buffer.slice(0))
        return { ok: true, head, types, turns, steps, frameOfSeq, keepSeqs }
      } catch (error) {
        return fail('corrupt', String(error?.message ?? error))
      }
    }

    /**
     * open 用的壳解码（**当前实现 = `decodeMinimalStream`**）。
     *
     * 下面保留的 `decodeShellForOpenIndexed` 是上一版「sidecar 索引 + 只补 keep 帧」的实现：
     * 索引里没有 `surfaceOp`，命中路径重建不出面结构（nodes 会归零），因此**不再接线**，
     * 只留作将来把 surfaceOp 也编进索引时参考。字段规则见 `lib/windowed-log.js` 的 `MIN_FIELD_SPEC`。
     *
     * @param {string} filePath - `session.v4.jsonl.zstd` 绝对路径。
     * @returns {Promise<object>}
     */
    async function decodeShellForOpen(filePath, options) {
      return await decodeMinimalStream(filePath, options)
    }

    /**
     * （旧）索引命中版壳解码：**未接线**，见 `decodeShellForOpen` 注释。
     */
    async function decodeShellForOpenIndexed(filePath) {
      const started = Date.now()
      const MESSAGE_TYPES = new Set(['user/message', 'system/message', 'developer/message', 'assistant/message', 'tool/result'])
      const FULL_TYPES = new Set(['request/header', 'request/context', 'compaction/summary', 'compaction/prune', 'image/offload', 'session/title', 'session/title-llm-request', 'session/end-seed'])
      const bytes = await readFile(filePath)
      const fileSize = bytes.length
      const headHash = createHash('sha1').update(bytes.subarray(0, Math.min(4096, bytes.length))).digest('hex')
      const fileMtime = (await stat(filePath)).mtimeMs
      const unpackedIndex = unpackIndex(await readFile(indexPathOf(filePath)).catch(() => Buffer.alloc(0)))
      // 索引不可用（不存在/版本不符/损坏）→ 全量重建；判别式结果让「为什么没用索引」可诊断。
      if (unpackedIndex.ok !== true) vendorWarn(`INDEX-SKIP reason=${unpackedIndex.reason} detail=${unpackedIndex.detail}`)
      const index = unpackedIndex.ok === true ? unpackedIndex : undefined
      const total = index?.head.seqCount

      // ---------- 命中索引 ----------
      if (index !== undefined && index.head.fileSize === fileSize && index.head.fileMtime === fileMtime && index.head.headHash === headHash) {
        const tRead = Date.now()
        const { types, turns, steps, frameOfSeq, keepSeqs, head } = index
        const typeTable = head.typeTable
        const shell = new Array(types.length)
        for (let seq = 0; seq < types.length; seq += 1) {
          const type = typeTable[types[seq]]
          const event = { type, seq, time: 0, data: {} }
          const turn = turns[seq]
          const step = steps[seq]
          if (turn !== -1 || step !== -1) {
            const data = {}
            if (turn !== -1) data.turn = turn
            if (step !== -1) data.step = step
            event.data = data
          }
          if (type === 'assistant/attempt') event.data = { turn: turns[seq] === -1 ? 0 : turns[seq], step: steps[seq] === -1 ? 0 : steps[seq], stream: [] }
          shell[seq] = event
        }
        const readMs = Date.now() - tRead
        // 只解 keep 相关帧
        let peakHeap = 0
        let peakRss = 0
        const baseRss = process.memoryUsage().rss
        const mark = () => {
          const m = process.memoryUsage()
          if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
          if (m.rss - baseRss > peakRss) peakRss = m.rss - baseRss
        }
        const tFrames = Date.now()
        const { frames } = scanZstdFrames(bytes)
        const byFrame = new Map()
        const frameStart = new Map()
        for (let seq = 0; seq < types.length; seq += 1) {
          const fi = frameOfSeq[seq]
          if (!frameStart.has(fi)) frameStart.set(fi, seq)
        }
        for (const seq of keepSeqs) {
          const fi = frameOfSeq[seq]
          let list = byFrame.get(fi)
          if (list === undefined) { list = []; byFrame.set(fi, list) }
          list.push(seq)
        }
        let refilled = 0
        for (const [fi, seqs] of byFrame) {
          const frame = frames[fi]
          if (frame === undefined) continue
          const plain = zstdDecompressSync(bytes.subarray(frame.start, frame.end))
          const base = frameStart.get(fi)
          const wanted = new Set(seqs)
          let start = 0
          let local = 0
          while (start < plain.length) {
            let nl = plain.indexOf(10, start)
            if (nl === -1) nl = plain.length
            const line = plain.subarray(start, nl)
            start = nl + 1
            const s = base + local
            local += 1
            if (s >= types.length) break
            if (!wanted.has(s)) continue
            shell[s] = JSON.parse(line.toString('utf8'))
            refilled += 1
            if ((refilled & 255) === 0) mark()
          }
        }
        mark()
        const framesMs = Date.now() - tFrames
        return { header: head.header, shell, stats: { hit: true, seqCount: types.length, keep: keepSeqs.length, refilled, readMs, framesMs, totalMs: Date.now() - started, baseRss, peakHeap, peakRss } }
      }

      // ---------- 未命中：完整扫描一遍，同时产出索引 ----------
      const { frames } = scanZstdFrames(bytes)
      if (frames.length === 0) throw new Error('shell decode: empty or header-less Zstandard session log')
      const TXT = Buffer.from('"type":"')
      const OP = Buffer.from('"surfaceOp"')
      let header
      let seq = -1
      const shell = []
      const typeTable = []
      const typeId = new Map()
      const types = []
      const turns = []
      const steps = []
      const frameOfSeq = []
      const nodes = []
      const decoder = createZstdFrameDecoder()
      let frameIndex = 0
      let peakHeap = 0
      let peakRss = 0
      const baseRss = process.memoryUsage().rss
      const mark = () => {
        const m = process.memoryUsage()
        if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
        if (m.rss - baseRss > peakRss) peakRss = m.rss - baseRss
      }
      try {
        for (const plain of decoder.decode(bytes, frames)) {
          let start = 0
          while (start < plain.length) {
            let nl = plain.indexOf(10, start)
            if (nl === -1) nl = plain.length
            const line = plain.subarray(start, nl)
            start = nl + 1
            if (seq === -1) { header = JSON.parse(line.toString('utf8')); seq = 0; continue }
            const ti = line.indexOf(TXT)
            const ts = ti + TXT.length
            let te = ts
            while (te < line.length && line[te] !== 34) te += 1
            const type = line.subarray(ts, te).toString('utf8')
            let id = typeId.get(type)
            if (id === undefined) { id = typeTable.length; typeId.set(type, id); typeTable.push(type) }
            types.push(id)
            frameOfSeq.push(frameIndex)
            const parsed = JSON.parse(line.toString('utf8'))
            const d = parsed.data
            turns.push(typeof d?.turn === 'number' ? d.turn : -1)
            steps.push(typeof d?.step === 'number' ? d.step : -1)
            shell.push(parsed)
            const op = parsed.surfaceOp
            if (op === 'append' && MESSAGE_TYPES.has(type)) nodes.push(seq)
            else if (op !== null && typeof op === 'object' && typeof op.startSeq === 'number') {
              const a = nodes.indexOf(op.startSeq)
              const b = nodes.indexOf(op.endSeq)
              if (a >= 0 && b >= a) nodes.splice(a, b - a + 1, seq)
            }
            seq += 1
          }
          frameIndex += 1
          mark()
        }
      } finally {
        decoder.close()
      }
      mark()
      const totalSeqs = shell.length
      // ## keep 用宿主真 fold求（不自研）
      //
      // 自研的简化 fold 在 replace 上会失败（`indexOf(startSeq)` 返回 -1
      // → 节点只增不减）。这里用宿主 `foldSurface` 在**已完整解析**
      // 的事件上跑一遍（miss 路径本来就全部 parse 了，零额外开销）。
      let nodeSeqs = nodes
      let foldOk = false
      let foldError
      try {
        // A9：注入优先，旧 import 兜底；都没有 → 缓存壳不可信，强制按现场盘重扫
        //（miss 段会走「全真身」降级），绝不裸 TypeError。
        const foldSurface = await resolveFoldSurface('decodeShell.cacheHit.verify')
        if (foldSurface === undefined) {
          return { ok: false, reason: 'hostsym-absent' }
        }
        const folded = foldSurface(shell)
        nodeSeqs = folded.nodes
        foldOk = true
      } catch (error) {
        foldError = String(error?.message ?? error).slice(0, 120)
      }
      const keep = new Set()
      for (const nodeSeq of nodeSeqs) keep.add(nodeSeq)
      for (let i = Math.max(0, totalSeqs - 300); i < totalSeqs; i += 1) keep.add(i)
      for (let i = 0; i < totalSeqs; i += 1) {
        const t = typeTable[types[i]]
        if (t === 'agent/inbox/spliced' || FULL_TYPES.has(t) || t.startsWith('compaction/') || t.startsWith('image/') || t.startsWith('session/title') || t.startsWith('llm/')) keep.add(i)
        if (shell[i].surfaceOp !== undefined || shell[i].sourceEventSeqs !== undefined) keep.add(i)
      }
      const keepSeqs = Int32Array.from([...keep].sort((a, b) => a - b))
      // 第二遍：把 keep 之外的事件压成最小事件（保字段不保正文）
      for (let i = 0; i < totalSeqs; i += 1) {
        if (keep.has(i)) continue
        const t = typeTable[types[i]]
        if (t === 'assistant/attempt') {
          shell[i] = { type: t, seq: i, time: shell[i].time, data: { turn: turns[i] === -1 ? 0 : turns[i], step: steps[i] === -1 ? 0 : steps[i], stream: [] } }
          continue
        }
        const data = {}
        if (turns[i] !== -1) data.turn = turns[i]
        if (steps[i] !== -1) data.step = steps[i]
        const next = { type: t, seq: i, time: shell[i].time, data }
        if (shell[i].surfaceOp !== undefined) next.surfaceOp = shell[i].surfaceOp
        if (shell[i].sourceEventSeqs !== undefined) next.sourceEventSeqs = shell[i].sourceEventSeqs
        shell[i] = next
      }
      // 写索引（失败不影响 open）
      try {
        const packed = packIndex({
          seqCount: totalSeqs, fileSize, fileMtime, headHash, types: Uint8Array.from(types),
          typeTable, turns: Int32Array.from(turns), steps: Int32Array.from(steps),
          frameOfSeq: Uint32Array.from(frameOfSeq), keepSeqs, header,
        })
        await writeFile(indexPathOf(filePath), packed)
      } catch { /* 索引写失败只影响下次命中 */ }
      return { header, shell, stats: { hit: false, seqCount: totalSeqs, nodes: nodeSeqs.length, foldOk, foldError, keep: keepSeqs.length, refilled: totalSeqs - keepSeqs.length, totalMs: Date.now() - started, baseRss, peakHeap, peakRss } }
    }

    // ============================================================
    // ## `decodeMinimalStream`：流式段峰值 ≤60MB 的壳解码
    //
    // 与上面 `decodeShellForOpen` 的 miss 路径的差别只有一处、但致命：
    // **每读一行就把它压成最小事件，原 parsed 对象立刻丢弃**，不再先攒
    // 完整事件再回头压。
    //
    // ## 字段依据**只有本文件这一份**（不再是 windowed-log 的导出）
    //
    // 旧注释说「依据 `lib/windowed-log.js` 的 `MIN_FIELD_SPEC` / `MIN_MESSAGE_FIELDS`，
    // 这里内联一份」——那两个导出在 windowed-log 侧早已全树零 import（本轮已确认：
    // 插件内除本文件注释外零引用），**对壳解码不生效**。壳事件的字段规则实际就是
    // 本文件的 `minimalEvent` / `minimalData` / `minimizePayload`，
    // 以及 `MIN_FULL_DATA_TYPES`（整条保真）三处。
    //
    // ## 计量必需字段：`assistant/message.data.usage`
    //
    // `dsh-token-meter` 的 `usageOf(event)`（`types/usage-projection.js:65`）先读
    // `event.data.usage`，没有才回退 `lastAssistantStreamChunk(event.data.stream,'usage')`。
    // 壳里若两者皆无 → 该消息的 token **静默不计入** `tokenUsage.totals`（会话累计用量/费用少算）。
    // 因此 `usage`（≈ 5 个整数的对象）是壳化**必须逐字保留**的字段，见
    // `retainAssistantUsage`；`stream` 只为结构保长度（封雷③），计量不依赖它。
    //
    // 峰值构成（实测 75.9MB / 100,975 事件）：
    // - pass1 只留最小事件：~20MB
    // - keep 帧补真身：节点 1,368 + 尾 300 + 少量 FULL 类型
    // ============================================================
    // ============================================================
    // ## 最小事件 = 「真身完整结构 + 清空载荷」
    //
    // 三轮补字段（turn 缺失 → retryId 缺失 → null 被省略）都栽在同一件事：
    // 宿主的 schema 校验要求**键集合与 null 语义与真身一致**。挑字段的白名单永远会
    // 漏下一个，所以改成递归遍历：保留全部 key、数组/对象形状、null 与短值，
    // 只把大载荷字符串清空。判据：`Object.keys(minimal.data)` 与真身完全相同，
    // 且每个 key 的 null 性质相同（`data` 层与嵌套层都成立）。
    // ============================================================
    // ============================================================
    // ## 最小化 = 「只清载荷，其余精确保真」（旧缺陷 #3）
    //
    // 旧实现用 `MIN_STRING_KEEP_MAX = 128` 对所有字符串一刀切、非白名单数组一律
    // 清成 `[]`，打穿了宿主的**精确键 / 精确值契约**（audit-contract 实测全是静默失败）：
    //   - `goal/change.goal.objective`（>128）→ `''` ⇒ dsh-goal 抛
    //     "objective must be non-empty"，goal 投影整条 failure，UI 里 goal 消失；
    //   - `todo/write.data.todos` → `[]` ⇒ 待办列表消失（schema 允许 `[]`，零报错）；
    //   - `team/task.data.task.blockedBy`/`writeScopes` → `[]` ⇒ 任务依赖图静默丢失；
    //   - `subagent/descriptor.data.toolFilter.allow/deny` → `[]` ⇒ 工具限制语义改变；
    //   - `command/run.data.args`（>128）→ `''` ⇒ `''.trim() !== 'off'` 误判「想开 plan」；
    //   - `working-directory/change.data.cwd`（>128）→ `''` ⇒ 工作目录变空；
    //   - `tool/call.data.arguments` → `''` ⇒ action-cards `JSON.parse('')` 抛错被吞，卡片消失。
    //
    // 新规则（三条，见 `minimalEvent` / `minimalData` / `minimizePayload`）：
    //   1. **字符串**：只有**载荷类键**可清成 `''`；其余键无论多长都原样保留
    //      （`objective`/`args`/`cwd`/`name`/`description`/`arguments`/`id`/`callId`/
    //      `provider`/`model`/`policyKey`/`retryId`/`title` … 一律保真）。
    //   2. **数组**：默认**保长度 + 元素骨架化**，不再清成 `[]`。例外只有两类：
    //      语义数组（`targets`/`shadowedSeqs`… 原样保留，连骨架化都不做，因为它们
    //      本身就是纯序号表）与流式增量数组（见 `MIN_STREAM_DELTA_ARRAY_KEYS`）。
    //   3. **整条 `data` 原样保留**（完全不做最小化）：见 `MIN_FULL_DATA_TYPES`。
    // ============================================================
    // ============================================================
    // ## 壳缓存（`<会话目录>/.firstpaint-shell.zst`）
    //
    // 只对 `≥10MB` 的会话建缓存；缓存 = 最小壳 JSON（zstd）+ 每帧事件数（u16，
    // 命中时用来把 keep seq 定位回帧，不用再存 frameOfSeq）+ 会话 header + 指纹。
    // 会话文件本身**只读不写**；缓存写失败一律降级并在日志里打 SKIP。
    // ============================================================
    const SHELL_CACHE_MAGIC = 0x31535046 // 'FPS1'
    // v5：载荷从「一个 JSON 数组」改为 **JSONL**（每行一条事件），支持流式压缩/解压；
    // 版本不符 → 旧缓存（v4 及更早）自动作废重建。
    // v6：支持**分段增量**（live append 只追加新 segment，不改已有 payload）；
    // 指纹由整文件 size/mtime 全等改为 baseSize + 前缀尾锚（tailHash）。
    // v7：固定 header/counts 槽位 + payload 只追加（live append 不再整文件重写）。
    const SHELL_CACHE_VERSION = 7
    const SHELL_CACHE_TAIL_ANCHOR_BYTES = 4096
    const SHELL_CACHE_HEAD_SLOT = 64 * 1024
    const SHELL_CACHE_COUNTS_SLOT = 64 * 1024
    const SHELL_CACHE_PAYLOAD_OFFSET = 12 + SHELL_CACHE_HEAD_SLOT + SHELL_CACHE_COUNTS_SLOT
    const SHELL_CACHE_MIN_FILE_BYTES = 10 * 1024 * 1024
    /**
     * 壳缓存上限（字节），**默认 32MB**，可用 `DSH_FIRSTPAINT_SHELL_CACHE_MAX_MB` 覆盖。
     *
     * ## 为什么从 8MB 抬到 32MB
     *
     * 封雷③（精确键 / 精确值契约）之后 `tool/call.data.arguments`、`goal.objective`、
     * `command/run.args`、`team/task.blockedBy`… 全部逐字保真，骨架从 284 B/ev 涨到
     * 1220 B/ev（100k 会话压缩后 ≈14MB）。8MB 上限会让这类大会话直接
     * `SHELLCACHE-SKIP reason=oversize`——缓存彻底失效、**每次 open 都重扫**
     * （实测 1.07s → 5.53s）。缓存是对「已打开过的大会话」的加速，占盘 14MB/会话
     * （会话本身 75MB）可接受，所以抬到 32MB。
     *
     * 惰性读取：测试/运维可以在同一进程里改 env 生效。
     *
     * @returns {number} 上限字节数（正整数）。
     */
    function shellCacheMaxBytes() {
      const raw = Number(process.env.DSH_FIRSTPAINT_SHELL_CACHE_MAX_MB)
      const mb = Number.isFinite(raw) && raw > 0 ? raw : 32
      return Math.round(mb * 1024 * 1024)
    }

    /** 缓存文件路径（与会话日志同目录，**不改会话文件**）。 */
    function shellCachePathOf(filePath) {
      const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
      return filePath.slice(0, cut + 1) + '.firstpaint-shell.zst'
    }

    /** 指纹：fileSize / fileMtime / headHash（前 4KB sha1）。 */
    async function shellStampOf(filePath) {
      const fh = await open(filePath)
      try {
        const st = await fh.stat()
        const headBytes = Math.min(4096, st.size)
        const headBuf = Buffer.allocUnsafe(headBytes)
        if (headBytes > 0) await fh.read(headBuf, 0, headBytes, 0)
        // v7：前缀尾锚 = 文件末尾 4KB 的 sha1（增量验证用；不读整份前缀）。
        const tailBytes = Math.min(SHELL_CACHE_TAIL_ANCHOR_BYTES, st.size)
        const tailBuf = Buffer.allocUnsafe(tailBytes)
        if (tailBytes > 0) await fh.read(tailBuf, 0, tailBytes, st.size - tailBytes)
        return {
          fileSize: st.size,
          fileMtime: st.mtimeMs,
          headHash: createHash('sha1').update(headBuf).digest('hex'),
          tailHash: createHash('sha1').update(tailBuf).digest('hex'),
          tailBytes,
        }
      } finally {
        await fh.close()
      }
    }

    /**
     * 增量压缩最小壳：逐条 `JSON.stringify(event)` 喂 zstd 流。
     *
     * 不用 `zstdCompressSync(JSON.stringify(shell))`：那会瞬间多出 22MB 字符串 +
     * 22MB 输入拷贝，把首开的 peakHeap/peakRss 顶高 ~40MB。
     *
     * @returns {Promise<Buffer>} 压缩后的 JSON 字节。
     */
    async function compressShellJson(shell) {
    	// ## D2：逐条 `JSON.stringify(event)+"\n"` 喂 zstd 流（JSONL 载荷）。
    	//
    	// 旧实现 `zstdCompressSync(JSON.stringify(shell))` 同一瞬间造出「整份 JSON 字符串
    	// （≈1.19e8 字符）+ zstd 输入拷贝」两份会话级内存；这里任意时刻只持**一条**事件的
    	// 字符串 + 压缩输出块（总长 ≤ 缓存上限）。命中侧逐行流式 parse（D3）。
    	// 复用本文件既有的 `pipeline + createZstdCompress` 模式（migrate 写入段），错误/背压可靠。
    	shellCacheChunked += 1
    	const out = []
    	await new Promise((resolve, reject) => {
    		const lines = (async function* shellJsonl() {
    			for (let i = 0; i < shell.length; i += 1) yield Buffer.from(`${JSON.stringify(shell[i])}\n`)
    		})()
    		pipeline(
    			Readable.from(lines, { objectMode: false, highWaterMark: 64 * 1024 }),
    			createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 1 } }),
    			async (source) => { for await (const chunk of source) out.push(chunk) },
    			(error) => { if (error instanceof Error) reject(error); else resolve() },
    		)
    	})
    	return Buffer.concat(out)
    }

    /**
     * ## 优化 ①：壳缓存的压缩 + 落盘**异步化**（首屏不等它）
     *
     * 旧实现在 open 的关键路径上同步做完 `JSON.stringify(≈1.19 亿字符)` +
     * `zstdCompressSync(L1)` + `Buffer.concat` + `writeFile`（真机实测 ≈560ms）。
     * 现在把这四步整体丢进 `setImmediate`：`decodeMinimalStream` 返回时首屏已经不欠它，
     * 缓存稍后落盘，命中语义完全不变（指纹是 fileSize/fileMtime/headHash）。
     *
     * ## 为什么**不丢写**
     *
     * - 用 `setImmediate`（不是 unref 的 timer）：事件循环会把它跑完；里面的 `writeFile`
     *   是真正的 fs promise，未 settle 前进程不会退出；
     * - 压缩输入是**同一个 shell 数组引用**（D5：不再 `shell.slice()` 全量浅拷贝）：
     *   任务在 refill 完成之后才真正读它，数组不会被再改写；载荷 = refill 后的完整壳，
     *   命中路径会照常对 keep 再 refill 一次（幂等）。
     * - 成功 / 超限 / 失败各打**唯一码**：`SHELLCACHE-DEFERRED-OK` /
     *   `SHELLCACHE-DEFERRED-OVERSIZE` / `SHELLCACHE-DEFERRED-FAILED`，
     *   并同步回填 `cache.*`（`written`/`cacheBytes`/`writeMs`/`skipReason`/`skipError`）。
     *
     * @param {object} job - 压缩所需的一切（值全部在调用点已确定）。
     * @param {string} job.cachePath - 缓存文件路径。
     * @param {object} job.cache - 对外暴露的 stats.cache（会在异步完成后回填）。
     * @param {object} job.sessionHeader - 会话 header（进缓存头）。
     * @param {object} job.stamp - 指纹（fileSize/fileMtime/headHash）。
     * @param {Uint16Array} job.frameEvents - 每帧事件数。
     * @param {number} job.seqCount - 事件总数。
     * @param {object[]} job.skeleton - 壳数组**引用**（零拷贝；不再要求快照）。
     * @param {string} job.sessionId - 诊断用会话 id。
     * @returns {void}
     */
    function scheduleShellCacheWrite({ cachePath, cache, sessionHeader, stamp, frameEvents, seqCount, skeleton, sessionId }) {
      const startedAt = Date.now()
      const settle = (code, detail) => {
        cache.deferred = false
        vendorWarn(`${code} id=${sessionId}${detail === undefined ? '' : ` ${detail}`}`)
      }
      setImmediate(() => {
        void (async () => {
          let releaseLock
          try {
            // 冷解码 deferred full write 与 live append 共用同一把跨进程锁。
            releaseLock = await acquireShellCacheFileLock(cachePath)
            if (releaseLock === false) { cache.skipReason = 'locked'; settle('SHELLCACHE-DEFERRED-SKIP', 'reason=locked'); return }
            if (releaseLock === undefined) { cache.skipReason = 'lock-error'; settle('SHELLCACHE-DEFERRED-SKIP', 'reason=lock-error'); return }
            // 解码期间已有其它写者提交了更新的缓存（mtime >= 本次开始）→ 不覆盖。
            const existing = await stat(cachePath).catch(() => undefined)
            if (existing !== undefined && existing.mtimeMs >= startedAt) {
              cache.skipReason = 'existing-cache'
              settle('SHELLCACHE-DEFERRED-SKIP', 'reason=existing-cache')
              return
            }
          const tCompress = Date.now()
          let payload
          try {
            payload = await compressShellJson(skeleton)
          } catch (error) {
            cache.skipReason = 'write'
            cache.skipError = String(error?.message ?? error).slice(0, 160)
            settle('SHELLCACHE-DEFERRED-FAILED', `phase=compress detail=${cache.skipError}`)
            return
          }
          cache.compressMs = Date.now() - tCompress
          try {
            const packed = packShellCache({ sessionHeader, stamp, frameEvents, seqCount, payload })
            if (packed.length > shellCacheMaxBytes()) {
              shellCacheBypassed += 1
              cache.skipReason = 'oversize'
              settle('SHELLCACHE-DEFERRED-OVERSIZE', `bytes=${packed.length} limit=${shellCacheMaxBytes()}`)
              return
            }
            // ## 原子发布：temp + fsync + rename，**绝不原地覆盖**
            //
            // 旧实现直接 `writeFile(cachePath, packed)`：并发两次 open 各写一次时，
            // 读者可能看到「头 A + 载荷 B」的拼接文件。现在写临时文件 → fsync → rename，
            // 失败时删临时文件并**保留可用的旧缓存**（不覆盖）。
            // 并发写无需串行化：每个写者只 rename 自己那份完整文件，最终是其中一份完整版本。
            const tmpPath = `${cachePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
            try {
              const handle = await open(tmpPath, 'w')
              try {
                await handle.writeFile(packed)
                await handle.sync()
              } finally {
                await handle.close()
              }
              await rename(tmpPath, cachePath)
            } catch (error) {
              await rm(tmpPath, { force: true })
              throw error
            }
            cache.written = true
            cache.cacheBytes = packed.length
            cache.writeMs = Date.now() - startedAt
            settle('SHELLCACHE-DEFERRED-OK', `bytes=${packed.length} ms=${Date.now() - startedAt}`)
          } catch (error) {
            cache.skipReason = 'write'
            cache.skipError = String(error?.message ?? error).slice(0, 160)
            settle('SHELLCACHE-DEFERRED-FAILED', `phase=write detail=${cache.skipError}`)
          }
          } finally {
            if (typeof releaseLock === 'function') { try { await releaseLock() } catch { /* ignore */ } }
          }
        })()
      })
    }

    /** 打包缓存：`[magic,headerLen,countsLen][header JSON][frameEvents u16][zstd 壳 JSONL]`（v5）。 */
    function packShellCache({ sessionHeader, stamp, frameEvents, seqCount, payload, segments, payloadBytes }) {
      const segs = Array.isArray(segments) && segments.length > 0
        ? segments
        : [{ seqStart: 0, count: seqCount, payloadBytes: payload.length }]
      const head = Buffer.from(JSON.stringify({
        v: SHELL_CACHE_VERSION,
        sessionHeader,
        // v7：baseSize/tailHash 是增量验证的**唯一**依据；fileSize/fileMtime 仅诊断。
        baseSize: stamp.fileSize,
        tailHash: stamp.tailHash,
        fileSize: stamp.fileSize,
        fileMtime: stamp.fileMtime,
        headHash: stamp.headHash,
        seqCount,
        frameCount: frameEvents.length,
        payloadBytes: typeof payloadBytes === 'number' ? payloadBytes : payload.length,
        segments: segs,
      }), 'utf8')
      if (head.length > SHELL_CACHE_HEAD_SLOT) throw new Error('cache head too large')
      if (frameEvents.length * 2 > SHELL_CACHE_COUNTS_SLOT) throw new Error('cache frame counts too large')
      const hdr = Buffer.allocUnsafe(12)
      hdr.writeUInt32LE(SHELL_CACHE_MAGIC, 0)
      hdr.writeUInt32LE(head.length, 4)
      hdr.writeUInt32LE(frameEvents.length * 2, 8)
      const headSlot = Buffer.alloc(SHELL_CACHE_HEAD_SLOT)
      head.copy(headSlot, 0)
      const countsSlot = Buffer.alloc(SHELL_CACHE_COUNTS_SLOT)
      for (let i = 0; i < frameEvents.length; i += 1) {
        countsSlot.writeUInt16LE(Math.min(frameEvents[i], 0xffff), i * 2)
      }
      return Buffer.concat([hdr, headSlot, countsSlot, payload])
    }

    /**
     * 解包壳缓存：**判别式返回**，不再有哑 `undefined`。
     *
     * ## 为什么这些失败不是「错误」而是正常路径
     *
     * 缓存是纯派生物：magic/版本/布局/计数/指纹任一处不符，唯一正确处置是
     * **按现场盘重建**（miss 路径），产出的是完整壳。所以这里返回
     * `{ ok:false, reason, detail }` 让调用方**带着原因**去重建，而不是 undefined 让它猜。
     * reason 取值：`magic` | `layout` | `version` | `payload` | `seq-count` |
     * `frame-count` | `count-sum` | `corrupt`。
     *
     * @param {Buffer} buf - 缓存文件全文。
     * @returns {Promise<{ok:true, head:object, frameEvents:Uint16Array, shell:object[]}
     *   | {ok:false, reason:string, detail:string}>} 解包结果或**具体**不可用原因。
     */
    async function unpackShellCache(buf) {
      const fail = (reason, detail) => ({ ok: false, reason, detail: String(detail).slice(0, 160) })
      try {
        if (buf.length < 12) return fail('layout', `shorter than header: ${buf.length}`)
        if (buf.readUInt32LE(0) !== SHELL_CACHE_MAGIC) return fail('magic', `bad magic 0x${buf.readUInt32LE(0).toString(16)}`)
        const headLen = buf.readUInt32LE(4)
        const countsLen = buf.readUInt32LE(8)
        if (headLen > SHELL_CACHE_HEAD_SLOT || countsLen > SHELL_CACHE_COUNTS_SLOT) return fail('layout', 'head/counts over slot')
        if (SHELL_CACHE_PAYLOAD_OFFSET > buf.length) return fail('layout', `payload offset ${SHELL_CACHE_PAYLOAD_OFFSET} > ${buf.length}`)
        const head = JSON.parse(buf.subarray(12, 12 + headLen).toString('utf8'))
        if (head.v !== SHELL_CACHE_VERSION) return fail('version', `cache v${String(head.v)} != v${SHELL_CACHE_VERSION}`)
        const payloadOffset = SHELL_CACHE_PAYLOAD_OFFSET
        if (typeof head.payloadBytes === 'number' && head.payloadBytes !== buf.length - payloadOffset) {
          return fail('payload-bytes', `payloadBytes ${head.payloadBytes} != actual ${buf.length - payloadOffset}`)
        }
        const countsBuf = buf.subarray(12 + SHELL_CACHE_HEAD_SLOT, 12 + SHELL_CACHE_HEAD_SLOT + countsLen)
        if (countsLen % 2 !== 0) return fail('layout', `odd counts length ${countsLen}`)
        const frameEvents = new Uint16Array(countsLen / 2)
        for (let i = 0; i < frameEvents.length; i += 1) frameEvents[i] = countsBuf.readUInt16LE(i * 2)
        // ## D3：流式解压 + 逐行 parse（JSONL 载荷）；不再 `全文解压 → 整串 UTF-16 → 一次 JSON.parse`
        // 同时持四份会话级内存。任意时刻只多一条事件的字符串。
        const payloadBuf = buf.subarray(payloadOffset)
        let shell
        if (Array.isArray(head.segments) && head.segments.length > 0) {
          shell = []
          let offset = 0
          for (const seg of head.segments) {
            const bytes = Number(seg?.payloadBytes)
            const count = Number(seg?.count)
            if (!Number.isInteger(bytes) || bytes < 0 || !Number.isInteger(count) || count < 0) return fail('segments', 'bad segment entry')
            if (offset + bytes > payloadBuf.length) return fail('segments', 'segment overruns payload')
            const part = await decodeShellJsonlPayload(payloadBuf.subarray(offset, offset + bytes))
            if (!Array.isArray(part) || part.length !== count) return fail('segments', `segment count ${part.length} != ${count}`)
            for (const event of part) shell.push(event)
            offset += bytes
          }
          if (offset !== payloadBuf.length) return fail('segments', `segments cover ${offset} != ${payloadBuf.length}`)
        } else {
          shell = await decodeShellJsonlPayload(payloadBuf)
        }
        if (!Array.isArray(shell)) return fail('payload', 'shell payload is not an array')
        if (head.seqCount !== undefined && shell.length !== head.seqCount) {
          return fail('seq-count', `shell.length ${shell.length} != head.seqCount ${head.seqCount}`)
        }
        // 帧表必须与 head 自述一致（#2）：不一致会让命中路径混用缓存帧数/现场帧数 → 帧 seq 错位。
        if (typeof head.frameCount === 'number' && head.frameCount !== frameEvents.length) {
          return fail('frame-count', `frameEvents ${frameEvents.length} != head.frameCount ${head.frameCount}`)
        }
        if (head.seqCount !== undefined) {
          let sum = 0
          for (let i = 0; i < frameEvents.length; i += 1) sum += frameEvents[i]
          if (sum !== head.seqCount) return fail('count-sum', `sum(frameEvents) ${sum} != head.seqCount ${head.seqCount}`)
        }
        return { ok: true, head, frameEvents, shell }
      } catch (error) {
        // zstd 解压失败 / head JSON 损坏：缓存内容坏了（派生物），重建即可。
        return fail('corrupt', String(error?.message ?? error))
      }
    }

    /** v7：primary header/counts 撕裂时用 .bak 的已提交 slots + primary payload 重建可读缓存。 */
    async function unpackShellCacheWithBackup(raw, cachePath) {
      const primary = await unpackShellCache(raw)
      if (primary.ok === true) return primary
      const backupSlots = await readFile(shellCacheBackupPathOf(cachePath)).catch(() => undefined)
      if (backupSlots === undefined) return primary
      let parsed
      try { parsed = readShellCacheHeader(backupSlots) } catch { return primary }
      if (parsed.ok !== true) return primary
      const payloadBytes = parsed.head.payloadBytes
      const available = raw.length - SHELL_CACHE_PAYLOAD_OFFSET
      if (typeof payloadBytes !== 'number' || payloadBytes > available) return primary
      const combined = Buffer.concat([
        backupSlots.subarray(0, SHELL_CACHE_PAYLOAD_OFFSET),
        raw.subarray(SHELL_CACHE_PAYLOAD_OFFSET, SHELL_CACHE_PAYLOAD_OFFSET + payloadBytes),
      ])
      const second = await unpackShellCache(combined)
      return second.ok === true ? second : primary
    }

    /**
     * 把 JSONL 载荷（每行一条事件）**流式**解成事件数组。
     *
     * 用 `StringDecoder` 处理多字节 UTF-8 跨块边界；行缓冲只为「一条事件」的长度，
     * 不构造整份 JSON 字符串。解析失败由调用方按 `corrupt` 处理（缓存是派生物）。
     *
     * @param {Buffer} payload - zstd 压缩的 JSONL 字节。
     * @returns {Promise<object[]>} 事件数组。
     */
    async function decodeShellJsonlPayload(payload) {
      const decoder = createZstdDecompress({ chunkSize: DECODE_CHUNK_SIZE })
      const strings = new StringDecoder('utf8')
      const shell = []
      let carry = ''
      /** parse 失败必须转成 reject：事件回调里抛错是未捕获异常（会杀进程）。 */
      let parseError
      const consume = (chunk) => {
        if (parseError !== undefined) return
        carry += chunk
        try {
          let index = carry.indexOf('\n')
          while (index !== -1) {
            const line = carry.slice(0, index)
            carry = carry.slice(index + 1)
            if (line.length > 0) shell.push(JSON.parse(line))
            index = carry.indexOf('\n')
          }
        } catch (error) {
          parseError = error
          decoder.destroy(error)
        }
      }
      await new Promise((resolve, reject) => {
        decoder.on('data', (chunk) => consume(strings.write(chunk)))
        decoder.on('end', resolve)
        decoder.on('error', reject)
        decoder.end(payload)
      })
      consume(strings.end())
      if (parseError !== undefined) throw parseError
      if (carry.trim().length > 0) shell.push(JSON.parse(carry))
      return shell
    }

    /**
     * 只用帧头扫出每帧的绝对字节区间（不解压）——命中路径拿它来按偏移 read。
     *
     * ## 残帧尾（旧缺陷 #1）
     *
     * 扫到 EOF 仍剩半帧时，`carryLen !== 0` 就是「最后那个帧是残的」的**唯一证据**。
     * 旧实现直接丢掉它并当正常结束，于是命中路径拿一份少一帧的偏移表继续用。
     * 这里显式返回 `torn: true`，命中路径必须先作废缓存重建（miss 路径见下面的门禁）。
     *
     * @returns {Promise<{starts:number[], ends:number[], torn:boolean}>} 帧区间 + 残帧尾标志。
     */
    async function scanFrameOffsets(filePath, chunkBytes, signal) {
      const starts = []
      const ends = []
      let work = Buffer.allocUnsafe(chunkBytes + 2 * 1024 * 1024)
      let workBase = 0
      let carryLen = 0
      let position = 0
      const fh = await open(filePath)
      try {
        for (;;) {
          if (signal?.aborted === true) {
            const error = new Error('shell decode aborted')
            error.name = 'ShellDecodeAbort'
            throw error
          }
          if (work.length === carryLen) {
            const grown = Buffer.allocUnsafe(work.length * 2)
            work.copy(grown, 0, 0, carryLen)
            work = grown
          }
          const readLen = Math.min(chunkBytes, work.length - carryLen)
          const { bytesRead } = await fh.read(work, carryLen, readLen, position)
          if (bytesRead === 0) break
          position += bytesRead
          const total = carryLen + bytesRead
          const buf = work.subarray(0, total)
          const scan = scanZstdFrames(buf)
          for (let i = 0; i < scan.frames.length; i += 1) {
            starts.push(workBase + scan.frames[i].start)
            ends.push(workBase + scan.frames[i].end)
          }
          const torn = scan.tornStart
          if (torn === undefined) {
            carryLen = 0
            workBase += total
          } else if (torn === 0 && scan.frames.length === 0) {
            carryLen = total
          } else {
            work.copyWithin(0, torn, total)
            carryLen = total - torn
            workBase += torn
          }
        }
      } finally {
        await fh.close()
      }
      return { starts, ends, torn: carryLen !== 0 }
    }

    /**
     * 只重解含 keep seq 的帧补真身（命中/未命中两条路径共用）。
     *
     * 读盘策略：按 1MB 窗口读（跨过不需要的大段空洞），窗口内把需要的帧解出来；
     * 比「每个 keep 帧一次 read」少两个数量级的 syscall（48k 帧日志实测 2,000+ 次 → 几十次）。
     *
     * ## 旧缺陷 #4：部分补失败无人知
     *
     * 帧表/窗口只要错一点，某些 keep seq 就**补不到真身**，而函数照常返回
     * `{refilled}`，上层把「一半骨架」当完整壳用。现在返回前断言
     * `refilled === keep 中 < total 的条数`，不等即 `throw` 让上层回落。
     *
     * @returns {Promise<{refilled:number, keepFrames:number, refillMs:number}>}
     */
    async function refillKeepFrames({ filePath, shell, keep, frameEvents, frameStart, frameEnd, onProgress, signal }) {
      const tRefill = Date.now()
      const total = shell.length
      const frameOf = new Uint32Array(total)
      let cursor = 0
      for (let f = 0; f < frameEvents.length; f += 1) {
        const n = frameEvents[f]
        for (let k = 0; k < n && cursor < total; k += 1) frameOf[cursor++] = f
      }
      // 帧表必须覆盖整份壳：覆盖不全时 frameOf 尾部是 0，会把 keep seq 映射到第 0 帧 → 静默漏补。
      if (cursor !== total) {
        throw new Error(`shell refill: frame table covers ${cursor}/${total} events (frame-table mismatch)`)
      }
      const firstSeq = new Uint32Array(frameEvents.length)
      let acc = 0
      for (let f = 0; f < frameEvents.length; f += 1) { firstSeq[f] = acc; acc += frameEvents[f] }
      const keepFrames = new Set()
      /** keep 里落在事件范围内的条数 = 本轮**必须**补到的条数（断言基准）。 */
      let expected = 0
      for (const s of keep) {
        if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 0 || s >= total) continue
        expected += 1
        keepFrames.add(frameOf[s])
      }
      const needFrames = [...keepFrames].sort((a, b) => a - b)
      let refilled = 0
      /** 本阶段 JSON.parse 次数（逐条装配证据；配合 efilled 一起看）。 */
      let parses = 0
      if (needFrames.length === 0) {
        if (expected !== 0) throw new Error(`shell refill: no frame for ${expected} keep events (frame-table mismatch)`)
        return { refilled, keepFrames: 0, parses, refillMs: Date.now() - tRefill }
      }
      const WINDOW = 1024 * 1024
      const rfh = await open(filePath)
      const refillDecoder = createZstdFrameDecoder()
      const decodeOne = (decoder, input) => (typeof decoder.decodeFrame === 'function' ? decoder.decodeFrame(input) : zstdDecompressSync(input))
      const decodeFrameInto = (fi, slice) => {
        const plain = decodeOne(refillDecoder, slice)
        const baseSeq = firstSeq[fi]
        let start = 0
        let here = 0
        while (start < plain.length) {
          let nl = plain.indexOf(10, start)
          if (nl === -1) nl = plain.length
          const line = plain.subarray(start, nl)
          start = nl + 1
          const lineIndex = here
          here += 1
          if (line.length === 0) continue
          // 第 0 帧的第一行是 header，不属于事件序列
          if (fi === 0 && lineIndex === 0) continue
          const absolute = baseSeq + (fi === 0 ? lineIndex - 1 : lineIndex)
          if (absolute < 0 || absolute >= total) continue
          if (frameOf[absolute] !== fi) continue
          if (!keep.has(absolute)) continue
          const real = JSON.parse(line.toString('utf8'))
          parses += 1
          if (real !== null && typeof real === 'object') {
            Object.defineProperty(real, SHELL_REFILLED, { value: true, enumerable: false, configurable: true })
          }
          shell[absolute] = real
          refilled += 1
        }
      }
      try {
        let i = 0
        while (i < needFrames.length) {
          if (signal?.aborted === true) {
            const error = new Error('shell decode aborted')
            error.name = 'ShellDecodeAbort'
            throw error
          }
          const beforeIndex = i
          const firstFrame = needFrames[i]
          const from = frameStart[firstFrame]
          const lastFrame = needFrames[needFrames.length - 1]
          const limit = frameEnd[lastFrame]
          const to = Math.min(limit, frameEnd[firstFrame] > from + WINDOW ? frameEnd[firstFrame] : from + WINDOW)
          const length = to - from
          const window = Buffer.allocUnsafe(length)
          let got = 0
          while (got < length) {
            const { bytesRead } = await rfh.read(window, got, length - got, from + got)
            if (bytesRead === 0) throw new Error('shell decode: short read')
            got += bytesRead
          }
          while (i < needFrames.length && frameEnd[needFrames[i]] <= to) {
            const fi = needFrames[i]
            decodeFrameInto(fi, window.subarray(frameStart[fi] - from, frameEnd[fi] - from))
            i += 1
          }
          if (typeof onProgress === 'function') onProgress()
          // ## 进度保证（防同步死循环，#1）
          //
          // 本轮若消费 0 帧（缓存/现场帧表错位时 `frameEnd[needFrames[i]] > to` 恒成立），
          // i 不前进且循环体内无 await → 同步死循环（CPU 100%）。必须抛错回落完整实现；
          // 不许 i += 1 蒙混（会跳帧丢数据）。
          if (i === beforeIndex) {
            const stallFrame = needFrames[i]
            throw new Error(
              'shell refill stalled: no frame consumed in window loop'
              + ` SHELLREFILL-STALL frame=${stallFrame} i=${i}/${needFrames.length}`
              + ` to=${to} frameEnd=${frameEnd[stallFrame]} frameStart=${frameStart[stallFrame]} window=${WINDOW}`,
            )
          }
        }
      } finally {
        refillDecoder.close()
        await rfh.close()
      }
      // ## 门禁：keep 里每条 < total 的事件都**必须**补到真身
      if (refilled !== expected) {
        throw new Error(
          'shell refill incomplete: refilled !== keep-in-range'
          + ` SHELLREFILL-PARTIAL refilled=${refilled} expected=${expected}`
          + ` keep=${keep.size} total=${total} frames=${needFrames.length}`,
        )
      }
      return { refilled, keepFrames: needFrames.length, parses, refillMs: Date.now() - tRefill }
    }

    /**
     * 把壳事件折叠成面节点 seq —— **用的正是宿主自己的 projection 集**。
     *
     * ## 根因（旧实现折不出来的原因）
     *
     * 旧代码调 `foldSurface(shell)`，第二个参数缺省值是 `[]`，于是凡是含
     * `image/offload` 的会话都会抛
     * `session event "image/offload" requires a message projection`。
     * 但宿主自己的 `Session.fromRestore(..., currentSessionMessageProjections)` /
     * 持久化 `verifyCurrentGeneration` 用的就是这份投影表（`currentSessionMessageProjections`
     * 的定义就是 `[imageOffloadProjection]`）。壳解码只是没传它，不是会话有问题。
     *
     * 传上之后 `image/offload` 会话与其它会话一样折得出来 → 不再需要「结构 fold 兜底」
     * （那种兜底会给出与宿主**不同**的 nodes，属于静默降级）。
     *
     * @param {object[]} shell - 最小壳事件（seq 连续）。
     * @returns {Promise<number[]>} 面节点 seq（宿主语义）。
     * @throws 当事件本身违反宿主 surface 契约（格式/未知 projection 类型）时抛。
     */
    async function foldShellNodes(shell) {
      // A9：注入优先 → 旧 import 兜底 → undefined（调用方降级为全真身）。
      const foldSurface = await resolveFoldSurface('foldShellNodes')
      if (foldSurface === undefined) return undefined
      return foldSurface(shell, currentSessionMessageProjections).nodes
    }

    /**
     * 壳解码遇到**数据本身不可信**时抛的明确错误（带机器可读 code）。
     *
     * 只有两类：残帧尾（盘上最后那个帧是断的）与「refill 全成功但面节点仍缺真身」
     * （帧表/壳自相矛盾）。两者都属「输入本身损坏」，按规矩**抛错**而不是返回半份壳。
     * `error.name` 用 `ShellDataError` 便于 `lib/profile.js` 的日志一眼区分。
     *
     * @param {string} code - 机器可读错误码（`SHELLSCAN-TORN` / `SHELLCOVER-BROKEN` …）。
     * @param {string} message - 人可读明细（必须带位置/计数）。
     * @returns {Error} 可直接 throw 的错误对象。
     */
    function shellDataError(code, message) {
      const error = new Error(`${code}: ${message}`)
      error.name = 'ShellDataError'
      error.code = code
      return error
    }

    /** 最小壳上的 keep 集：面节点 + 尾 300 + 少数必须整条的类型。 */
    function shellKeepSet(shell, nodes) {
      const keep = new Set()
      for (const nodeSeq of nodes) keep.add(nodeSeq)
      const total = shell.length
      for (let i = Math.max(0, total - 300); i < total; i += 1) keep.add(i)
      for (let i = 0; i < total; i += 1) {
        const t = shell[i].type
        if (t === 'agent/inbox/spliced' || t === 'request/header' || t === 'request/context' || t === 'session/end-seed'
          || t.startsWith('compaction/') || t.startsWith('image/') || t.startsWith('session/title')) keep.add(i)
        // image/offload 的投影会去读 target 消息的 content（数图片块），必须补真身
        if (t === 'image/offload') {
          const targets = shell[i].data?.targets
          if (Array.isArray(targets)) {
            for (const target of targets) if (typeof target?.seq === 'number' && target.seq >= 0 && target.seq < total) keep.add(target.seq)
          }
        }
      }
      return keep
    }

    /**
     * ## 面覆盖率按**真实标记**统计（旧缺陷 #5）
     *
     * 旧实现 `for (const nodeSeq of nodes) if (keep.has(nodeSeq)) covered += 1`：
     * `keep` 由 `shellKeepSet` 无条件加入全部 nodes，所以 `missing` **数学恒为 0**，
     * 是一条假检查。现在逐条看事件本身有没有 `shellRefilled` 标记（refill 成功才会打），
     * 得到的是「真正补回真身的面节点数」——任何一条没补到就 `missing > 0`。
     *
     * @param {readonly object[]} shell - 已打标记的壳事件。
     * @param {readonly number[]} nodes - 面节点 seq。
     * @returns {{nodes:number, covered:number, missing:number}} 覆盖率三元组。
     */
    function surfaceCoverageOf(shell, nodes) {
      let missing = 0
      for (const nodeSeq of nodes) {
        const event = shell[nodeSeq]
        if (event === null || typeof event !== 'object' || event[SHELL_REFILLED] !== true) missing += 1
      }
      return { nodes: nodes.length, covered: nodes.length - missing, missing }
    }

    /**
     * 逐帧流式解码 + 壳缓存：**每行 parse 后立刻最小化**，原对象不留。
     *
     * miss：流式扫（最小事件 + 每帧事件数）→ fold → 序列化最小壳 → refill → 写缓存。
     * hit ：读 `.firstpaint-shell.zst` → inflate+parse → fold → 只解 keep 帧 refill。
     *
     * ## 契约：**要么产出完整壳，要么抛明确错误**（不再返回 undefined）
     *
     * - 缓存不可用 / 帧表与现场盘不符 / 缓存壳折不动 → 都不是错误：**按现场盘重扫**
     *   （{@link runCacheHit} 返回 `{ok:false, reason}`，本函数继续走 miss 段）。
     * - 折叠失败（事件本身违反宿主 surface 契约）与残帧尾（盘上尾帧是断的）：
     *   输入本身不可信 → 抛 {@link shellDataError}（带 code/位置），
     *   由 `lib/profile.js` 记 `SHELLDECODE-ERROR` 后走宿主**修复**路径。
     * - 数据损坏另一处：面节点在 refill 全成功后仍缺真身 → 抛 `SHELLCOVER-BROKEN`。
     *
     * @param {string} filePath - `session.v4.jsonl.zstd` 绝对路径。
     * @param {{ chunkBytes?: number, useCache?: boolean, sourceId?: string, signal?: AbortSignal }} [options]
     *   `useCache:false` 关闭缓存（对照/测量用）；`chunkBytes` 覆盖读块大小。
     * @returns {Promise<{header: object, shell: object[], stats: object}>} 完整壳（绝不为 undefined）。
     */
    /** v7：读取 filePath 在 [offset-K, offset) 的 sha1（只读 K 字节，不读整段前缀）。 */
    async function shellTailHashAt(filePath, offset) {
      if (!Number.isInteger(offset) || offset <= 0) return undefined
      const bytes = Math.min(SHELL_CACHE_TAIL_ANCHOR_BYTES, offset)
      const fh = await open(filePath)
      try {
        const buf = Buffer.allocUnsafe(bytes)
        await fh.read(buf, 0, bytes, offset - bytes)
        return createHash('sha1').update(buf).digest('hex')
      } finally { await fh.close() }
    }
    /** v7：只读 [start,end) 的区间字节（append 后缀/尾锚），绝不整份读源文件。 */
    async function readFileRange(filePath, start, end) {
      const length = end - start
      if (!Number.isInteger(length) || length < 0) throw new Error('bad range')
      const buf = Buffer.allocUnsafe(length)
      if (length === 0) return buf
      const fh = await open(filePath)
      try {
        let done = 0
        while (done < length) {
          const got = await fh.read(buf, done, length - done, start + done)
          if (got.bytesRead <= 0) throw new Error('short read')
          done += got.bytesRead
        }
        return buf
      } finally { await fh.close() }
    }
    /**
     * v7：解码 append 后缀 [baseSize, EOF) —— 只读后缀，产出最小壳 + 帧事件数。
     * 任何不一致（seq 不连续/坏帧）返回 {ok:false}，调用方回退整份重建。
     */
    async function decodeShellSuffix(filePath, baseSize, startSeq) {
      try {
        const suffix = await readFileRange(filePath, baseSize, (await stat(filePath)).size)
        if (suffix.length === 0) return { ok: true, shells: [], frameEvents: [] }
        const { frames } = scanZstdFrames(suffix)
        const shells = []
        const frameEvents = []
        let seq = startSeq
        for (const frame of frames) {
          const plain = zstdDecompressSync(suffix.subarray(frame.start, frame.end))
          let offset = 0
          let count = 0
          while (offset < plain.length) {
            let nl = plain.indexOf(10, offset)
            if (nl === -1) nl = plain.length
            const line = plain.subarray(offset, nl)
            offset = nl + 1
            if (line.length === 0) continue
            const event = JSON.parse(line.toString('utf8'))
            if (event === null || typeof event !== 'object' || event.seq !== seq) return { ok: false, reason: 'suffix-seq' }
            shells.push(minimalEvent(event, event.type, event.seq))
            seq += 1
            count += 1
          }
          frameEvents.push(count)
        }
        return { ok: true, shells, frameEvents }
      } catch (error) {
        return { ok: false, reason: 'suffix', detail: String(error?.message ?? error).slice(0, 160) }
      }
    }
    async function decodeMinimalStream(filePath, options = {}) {
      const useCache = options.useCache !== false
      // ## 取消通道
      //
      // 超时兜底必须能**真正打断**壳解码：否则 profile 回落原实现时会有两份解码
      // 同时在堆里（内存 2×、更慢、可能 OOM）。信号优先取参数，其次取 profile
      // 通过 globalThis 传进来的「本轮 open 的 cancel 通道」。
      const signal = options.signal ?? globalThis[Symbol.for('dsh.sessionFirstpaint.shellAbortSignal')]
      const throwIfAborted = () => {
        if (signal?.aborted === true) {
          const error = new Error('shell decode aborted')
          error.name = 'ShellDecodeAbort'
          throw error
        }
      }
      const chunkBytes = typeof options.chunkBytes === 'number' && options.chunkBytes > 0 ? options.chunkBytes : 4 * 1024 * 1024
      // ## 渐进式观测（只读）：`requireStoredLog` 路径 95 秒卡死时定位阶段用
      //
      // 真机：`SHELLDECODE-REQUIRE-PHASE phase=decode ms=1 begin` 之后 95 秒零输出，
      // 而同一会话 open 路由只要 1929ms（scan/fold/refill 都有数）。解码内部的
      // scan/fold/refill/freeze 四段在本函数里，所以把 `onProgress` 逐段回调出去；
      // 每段**开始前**也回调一次（`phase=xxx-begin`），卡死时最后一行就是卡点。
      // 观测绝不允许影响解码：回调异常被吞掉（这里不是「错误处理」，是隔离观测副作用）。
      const progress = typeof options.onProgress === 'function' ? options.onProgress : undefined
      const emitProgress = (phase, info) => {
        if (progress === undefined) return
        try {
          progress(phase, { sourceId: options.sourceId, ...info })
        } catch {
          // 观测失败不影响解码（唯一允许吞掉的地方：它是纯副作用）。
        }
      }
      emitProgress('enter', {})
      emitProgress('enter-done', {})
      const started = Date.now()
      const base = process.memoryUsage()
      const baseHeap = base.heapUsed
      const baseRss = base.rss
      let peakHeap = 0
      let peakRss = 0
      // 分段峰值（scan / fold / refill 各自的最大增量，用于「哪一段在吃内存」）
      let phaseHeap = 0
      let phaseRss = 0
      const mark = () => {
        const m = process.memoryUsage()
        const dh = m.heapUsed - baseHeap
        const dr = m.rss - baseRss
        if (dh > peakHeap) peakHeap = dh
        if (dr > peakRss) peakRss = dr
        if (dh > phaseHeap) phaseHeap = dh
        if (dr > phaseRss) phaseRss = dr
      }
      /** 结算当前分段的峰值并重置，返回 `[heap, rss]` 增量字节。 */
      const stampPhase = () => {
        const out = [phaseHeap, phaseRss]
        phaseHeap = 0
        phaseRss = 0
        return out
      }
      const finish = (header, shell, body) => ({
        header,
        shell,
        stats: {
          seqCount: shell.length,
          nodes: body.nodes,
          foldOk: body.foldOk,
          foldError: body.foldError,
          foldFallback: body.foldFallback === true,
          surfaceCover: body.surfaceCover ?? { nodes: 0, covered: 0, missing: 0 },
          shellRefilled: body.shellRefilled ?? 0,
          shellMinimal: body.shellMinimal ?? 0,
          realKept: body.realKept ?? 0,
          keep: body.keep,
          keepFrames: body.keepFrames,
          refilled: body.refilled,
          baseHeap,
          baseRss,
          peakHeap,
          peakRss,
          scanPeakHeap: body.scanPeakHeap ?? 0,
          scanPeakRss: body.scanPeakRss ?? 0,
          foldPeakHeap: body.foldPeakHeap ?? 0,
          foldPeakRss: body.foldPeakRss ?? 0,
          refillPeakHeap: body.refillPeakHeap ?? 0,
          refillPeakRss: body.refillPeakRss ?? 0,
          heapAfterScan: body.heapAfterScan ?? 0,
          scanMs: body.scanMs ?? 0,
          foldMs: body.foldMs,
          refillMs: body.refillMs,
          cache: body.cache,
          // ============================================================
          // ## 畸形头计数（可观测出口）
          //
          // 「畸形头 ≡ 无会话」发生在宿主 `list()`/`stat()` 路径（`JsonlSessionPersistence`），
          // 那条路径在本文件里**没有 stats 返回**。所以计数放在进程级
          // `vendorHeaderMalformed`，并在本文件**唯一的 stats 出口**（壳解码 stats）里快照出去：
          // `malformedHeader` 是总数，`malformedHeaderStatus` / `malformedHeaderJson` 是
          // 两个**不合并**的原因明细。日志另有 `[<SHIFT>] SFP-VENDOR-HEADER-MALFORMED` 即时可查。
          //
          // 最小接线（已落地）：`JsonlSessionPersistence` 上有只读 getter
          // `headerDiagnostics`（返回 `{ status, json }` 快照），编排方可在 `list()`/`stat()`
          // 之后直接读 `persistence.headerDiagnostics`，无需只能捞日志。
          // ============================================================
          malformedHeader: vendorHeaderMalformed.status + vendorHeaderMalformed.json,
          malformedHeaderStatus: vendorHeaderMalformed.status,
          malformedHeaderJson: vendorHeaderMalformed.json,
          // 并行壳解码账目（方案 A）：用了 / 回退 / 分片 / worker 峰值 rss 合计
          parallelDecodeUsed: body.parallelDecodeUsed === true,
          parallelDecodeWorkers: body.parallelDecodeWorkers ?? 0,
          parallelDecodeShards: body.parallelDecodeShards ?? 0,
          parallelDecodeFallbacks: body.parallelDecodeFallbacks ?? 0,
          parallelDecodeSkipped: body.parallelDecodeSkipped ?? '',
          parallelDecodeMs: body.parallelDecodeMs ?? 0,
          workerPeakHeapBytes: body.workerPeakHeapBytes ?? 0,
          parallelDecodeWallMs: body.parallelDecodeWallMs ?? 0,
          parallelDecodeWorkerMs: body.parallelDecodeWorkerMs ?? 0,
          chunkBytes,
          totalMs: Date.now() - started,
        },
      })

      /**
       * 命中路径：把缓存壳补成**完整 artifact**（判别式返回，不再返回 undefined）。
       *
       * ## 为什么用判别式而不是「失败就抛」
       *
       * 缓存是纯派生物：残帧尾 / 帧表与现场盘不符 / 缓存壳折不动 / refill 不全，都说明
       * **这份缓存不可信**，正确处置是**按现场盘重扫**（miss 段），产物仍是完整壳。
       * 只有现场盘本身不可信（真残帧尾、事件违反宿主 surface 契约）才由 miss 段抛错。
       *
       * @param {{shell: object[], sessionHeader: object, frameEvents: Uint16Array}} hit - 已解包的缓存内容。
       * @returns {Promise<{ok: true, artifact: object} | {ok: false, reason: string, detail: string}>}
       */
      const runCacheHit = async ({ shell, sessionHeader, frameEvents }) => {
        const tOffsets = Date.now()
        emitProgress('offsets-begin', {})
        const offsets = await scanFrameOffsets(filePath, chunkBytes, signal)
        emitProgress('offsets-done', { ms: Date.now() - tOffsets, frames: offsets.starts.length })
        cache.offsetsMs = Date.now() - tOffsets
        if (offsets.torn === true) {
          // 现场盘尾帧是断的：缓存偏移表少一帧 → 缓存不可信（miss 段会抛出带位置的明确错误）。
          return { ok: false, reason: 'torn-tail', detail: `live frames=${offsets.starts.length}` }
        }
        if (offsets.starts.length !== frameEvents.length) {
          return { ok: false, reason: 'frame-mismatch', detail: `cache=${frameEvents.length} live=${offsets.starts.length}` }
        }
        const tFold = Date.now()
        let nodes
        try {
          nodes = await foldShellNodes(shell)
        } catch (error) {
          // 缓存壳折不动 → 先当缓存不可信重扫；若重扫仍折不动，miss 段抛明确错误。
          return { ok: false, reason: 'fold', detail: String(error?.message ?? error).slice(0, 160) }
        }
        if (nodes === undefined) {
          // A9：宿主符号两路都不可用 → 该缓存不可信，强制重扫（miss 段走全真身降级）。
          return { ok: false, reason: 'hostsym-absent' }
        }
        const foldMs = Date.now() - tFold
        mark()
        const foldPeak = stampPhase()
        const keep = shellKeepSet(shell, nodes)
        let refill
        try {
          refill = await refillKeepFrames({ filePath, shell, keep, frameEvents, frameStart: offsets.starts, frameEnd: offsets.ends, onProgress: mark, signal })
        } catch (error) {
          // 缓存帧表/偏移与现场盘对不上（或缓存被截断）：缓存不可信 → 重扫。
          return { ok: false, reason: 'refill', detail: String(error?.message ?? error).slice(0, 160) }
        }
        mark()
        const refillPeak = stampPhase()
        // 缓存命中路径同样逐条打标（真机 92 秒黑洞就在 cache-hit-done 之后）：
        // 分块回调 → profile 同步落盘，卡死时最后一行即块进度。
        emitProgress('mark-begin', { events: shell.length })
        const marks = markShellEvents(shell, options.sourceId, (phase, info) => emitProgress(phase, info))
        emitProgress('mark-done', { total: shell.length })
        const cover = surfaceCoverageOf(shell, nodes)
        if (cover.missing > 0) {
          // 面节点没全补到真身：缓存壳与帧表自相矛盾 → 重扫（miss 段有硬校验）。
          return { ok: false, reason: 'coverage', detail: `nodes=${cover.nodes} covered=${cover.covered} missing=${cover.missing}` }
        }
        cache.hit = true
        cache.hitMs = Date.now() - started
        return {
          ok: true,
          artifact: finish(sessionHeader, shell, {
            surfaceCover: cover,
            shellRefilled: marks.refilled,
            shellMinimal: marks.minimal,
        realKept: marks.realKept,
            nodes: nodes.length,
            foldOk: true,
            foldError: undefined,
            foldFallback: false,
            keep: keep.size,
            keepFrames: refill.keepFrames,
            refilled: refill.refilled,
            foldMs,
            refillMs: refill.refillMs,
            foldPeakHeap: foldPeak[0],
            foldPeakRss: foldPeak[1],
            refillPeakHeap: refillPeak[0],
            refillPeakRss: refillPeak[1],
            cache,
          }),
        }
      }

      // ---------- 指纹 + 缓存命中尝试 ----------
      emitProgress('stamp-begin', {})
      const tStamp = Date.now()
      const stamp = await shellStampOf(filePath)
      emitProgress('stamp-done', { ms: Date.now() - tStamp, size: stamp.fileSize })
      const stampMs = Date.now() - tStamp
      const cache = { eligible: useCache && stamp.fileSize >= SHELL_CACHE_MIN_FILE_BYTES, hit: false, stampMs, fileSize: stamp.fileSize }
      // ============================================================
      // ## 上游必填：`eligible === false` 时必须给出**真实**的 `ineligibleReason`
      //
      // `lib/profile.js` 对 `eligible === false` 且缺该字段的 cache 结果会打
      // `FSP-PROFILE-CACHE-INELIGIBLE-REASON-MISSING` 收据（不猜、不崩，但原因一直欠着）。
      //
      // `cache.eligible` 只在上一行计算一次、之后**从不被改成 false**（本文件内无
      // `cache.eligible = …`；重建递归路径也只在统计里保留原值），所以 `eligible === false`
      // 的成因只有两条，各对应一个字符串常量（一个原因码 = 一个原因，无位移别名）：
      //
      // | 分支条件（原样） | ineligibleReason |
      // |---|---|
      // | `useCache === false`（开关/门禁关闭） | `'disabled'` |
      // | `stamp.fileSize < SHELL_CACHE_MIN_FILE_BYTES`（小文件不建缓存） | `'small'` |
      //
      // 其余「缓存不可用」的路径（写侧 `skipReason='oversize'|'write'`、读侧
      // `rebuildReason='oversize'|'missing'|'fingerprint'|'fold'|'refill'|'coverage'` 等）
      // 都发生在 `eligible === true` 的路径上，已由 `skipReason`/`rebuildReason` 表达
      // 真实原因，**按需求「eligible===true 一行不改」保持原样**，不重复写这个字段。
      // ============================================================
      if (cache.eligible === false) {
        cache.ineligibleReason = useCache === false ? 'disabled' : 'small'
        shellCacheBypassed += 1
      }
      const cachePath = shellCachePathOf(filePath)
      if (cache.eligible) {
        emitProgress('cache-read-begin', {})
        const tRead = Date.now()
        const raw = await readFile(cachePath).catch(() => undefined)
        emitProgress('cache-read-done', { ms: Date.now() - tRead, bytes: raw === undefined ? 0 : raw.length })
        cache.readMs = Date.now() - tRead
        if (raw === undefined) {
          // 还没有缓存文件：**正常前置**（首次打开），不是失败，也不需要「回落」。
          cache.rebuildReason = 'missing'
        } else if (raw.length > shellCacheMaxBytes()) {
          cache.cacheBytes = raw.length
          cache.rebuildReason = 'oversize'
        } else {
          cache.cacheBytes = raw.length
          emitProgress('cache-unpack-begin', { bytes: raw.length })
          const tInflate = Date.now()
          const unpacked = await unpackShellCacheWithBackup(raw, cachePath)
          emitProgress('cache-unpack-done', { ms: Date.now() - tInflate, ok: unpacked.ok === true })
          cache.inflateMs = Date.now() - tInflate
          if (unpacked.ok !== true) {
            // 缓存不可用（magic/版本/布局/计数/载荷损坏）：带上**具体原因**去重建。
            cache.rebuildReason = unpacked.reason
            cache.rebuildDetail = unpacked.detail
          } else if (typeof unpacked.head.baseSize !== 'number' || typeof unpacked.head.tailHash !== 'string') {
            // 旧格式（v5 及更早）：安全回退整份重建。
            cache.rebuildReason = 'version'
          } else {
            const baseSize = unpacked.head.baseSize
            // v7：用**前缀尾锚**（baseSize 前 4KB 的 sha1）验证，不依赖整文件 size/mtime 全等。
            const anchor = baseSize > 0 ? await shellTailHashAt(filePath, baseSize) : ''
            const anchorOk = anchor === unpacked.head.tailHash
            if (!anchorOk || stamp.fileSize < baseSize) {
              cache.rebuildReason = 'anchor'
            } else {
              let hitShell = unpacked.shell
              let hitFrameEvents = unpacked.frameEvents
              if (stamp.fileSize > baseSize) {
                // append-extension：只解码缺失后缀，不重扫前缀。
                const suffix = await decodeShellSuffix(filePath, baseSize, hitShell.length)
                if (suffix.ok !== true) {
                  cache.rebuildReason = suffix.reason ?? 'suffix'
                  cache.rebuildDetail = suffix.detail
                } else {
                  if (suffix.shells.length > 0) {
                    hitShell = hitShell.concat(suffix.shells)
                    const merged = new Uint16Array(hitFrameEvents.length + suffix.frameEvents.length)
                    merged.set(hitFrameEvents, 0)
                    merged.set(suffix.frameEvents, hitFrameEvents.length)
                    hitFrameEvents = merged
                    cache.suffixDecoded = suffix.shells.length
                    cache.suffixFrames = suffix.frameEvents.length
                  } else {
                    cache.suffixDecoded = 0
                  }
                }
              }
              if (cache.rebuildReason === undefined) {
                // ---------- 命中（完整或 append-extension） ----------
                emitProgress('cache-hit-begin', {})
                const hit = await runCacheHit({ shell: hitShell, sessionHeader: unpacked.head.sessionHeader, frameEvents: hitFrameEvents })
                if (hit.ok === true) { emitProgress('cache-hit-done', {}); return hit.artifact }
                cache.rebuildReason = hit.reason
                cache.rebuildDetail = hit.detail
              }
            }
          }
        }
        // 需要重建：缓存文件留着，重建成功后再覆盖（下面的 miss 段必然产出完整壳）
      }

      emitProgress('frames-scan-call-begin', {})
      // ---------- 并行壳解码（方案 A）：大文件先试 worker 池 ----------
      //
      // 失败**不抛**：`scanShellWithWorkers` 内部已打一次性码
      // `SFP-DECODE-PARALLEL-FALLBACK reason=…` 并返回 undefined → 下面走既有单线程路径
      // （两条路径产物必须逐字节一致，单线程路径同时是对照组）。
      const tParallel0 = Date.now()
      const parallelScan = stamp.fileSize >= PARALLEL_MIN_FILE_BYTES
        ? await scanShellWithWorkers({ filePath, signal, scanFrames: scanZstdFrames, emitProgress })
        : undefined
      const parallelStats = {
        used: parallelScan !== undefined,
        workers: parallelScan === undefined ? 1 : parallelScan.workers,
        shards: parallelScan === undefined ? 0 : parallelScan.shards,
        workerPeakHeapBytes: parallelScan === undefined ? 0 : parallelScan.workerPeakHeapBytes,
        fallbacks: parallelScan === undefined && parallelSkipReason === undefined ? 1 : 0,
        skipped: parallelSkipReason,
        ms: parallelScan === undefined ? 0 : Date.now() - tParallel0,
        wallMs: parallelScan === undefined ? 0 : parallelScan.wallMs,
        workerMs: parallelScan === undefined ? 0 : parallelScan.workerMs,
      }
      // ---------- miss：流式扫描 ----------
      // （`"type":"` 预扫的 `TXT` 常量已随本批优化 ② 删除：type 直接取 `parsed.type`。）
      const typePool = new Map()
      let header
      let seq = -1
      const shell = []
      const frameEvents = []
      const frameStarts = []
      const frameEnds = []
      let frameLines = 0
      // 滑动窗口：一个 work 缓冲循环复用（copyWithin），避免每块 `Buffer.concat`
      // 产生 ~72MB 垃圾缓冲（那会把 peakRss 顶起来）。
      let work = Buffer.allocUnsafe(chunkBytes + 2 * 1024 * 1024)
      let workBase = 0
      let carryLen = 0
      let frameIndex = 0
      let position = 0
      emitProgress('scan-begin', {})
      const tScan = Date.now()
      // 复用同一个解码器上下文（Node 24/26 私有 handle）：每帧一次 `zstdDecompressSync`
      // 会每帧新建原生上下文，48k 帧实测慢 ~2 倍且 RSS 抖动。
      const scanDecoder = createZstdFrameDecoder()
      const decodeOne = (decoder, input) => (typeof decoder.decodeFrame === 'function' ? decoder.decodeFrame(input) : zstdDecompressSync(input))
      const fh = await open(filePath)
      try {
        // 并行已产出完整壳 → 跳过流式扫描（单线程实现保留，回退与对照用）。
        if (parallelScan === undefined) for (;;) {
          if (work.length === carryLen) {
            const grown = Buffer.allocUnsafe(work.length * 2)
            work.copy(grown, 0, 0, carryLen)
            work = grown
          }
          const readLen = Math.min(chunkBytes, work.length - carryLen)
          const { bytesRead } = await fh.read(work, carryLen, readLen, position)
          if (bytesRead === 0) break
          position += bytesRead
          const total = carryLen + bytesRead
          const buf = work.subarray(0, total)
          const scan = scanZstdFrames(buf)
          const found = scan.frames
          for (let i = 0; i < found.length; i += 1) {
            throwIfAborted()
            const frame = found[i]
            frameLines = 0
            frameStarts.push(workBase + frame.start)
            frameEnds.push(workBase + frame.end)
            const plain = decodeOne(scanDecoder, buf.subarray(frame.start, frame.end))
            // ------------------------------------------------------------
            // ## 整帧转一次字符串 + 直接用 parsed.type（本批优化 ②③）
            //
            // 旧实现每行调两次 `Buffer#toString`（一次取 `"type":"` 预扫的 type、
            // 一次给 `JSON.parse`），100k 行 ≈ 20 万次小字符串分配；实测占 scan 段的
            // ~9%。现在：
            //  - 整帧 `plain.toString('utf8')` **一次**（帧内 ~2 行，帧体很小）；
            //  - 行切分改在字符串上做（`indexOf('\n')` + `slice`，V8 里是切片不复制）；
            //  - type 不再预扫：v4 行必带 `type`，`JSON.parse` 之后直接取 `parsed.type`
            //    （预扫与 parse 扫同一行，纯重复）。
            // 语义保持：`frameLines` 仍逐段计数（含空段），空行仍跳过，header 仍是首个非空行。
            // ------------------------------------------------------------
            const text = plain.toString('utf8')
            let textStart = 0
            while (textStart < text.length) {
              let nl = text.indexOf('\n', textStart)
              if (nl === -1) nl = text.length
              const line = text.slice(textStart, nl)
              textStart = nl + 1
              frameLines += 1
              if (line.length === 0) continue
              if (seq === -1) {
                header = JSON.parse(line)
                seq = 0
                continue
              }
              // 关键：parse → 最小化 → 原对象在本次迭代结束即可回收
              const parsed = JSON.parse(line)
              const type = typeof parsed.type === 'string' ? parsed.type : ''
              let pooled = typePool.get(type)
              if (pooled === undefined) { pooled = type; typePool.set(type, type) }
              shell.push(minimalEvent(parsed, pooled, seq))
              seq += 1
            }
            // 第 0 帧的首行是 header，不计入事件数
            frameEvents.push(frameLines - (frameIndex === 0 ? 1 : 0))
            frameIndex += 1
          }
          // 半帧留到下一块再扫（只留最后一个不完整帧）
          const torn = scan.tornStart
          if (torn === undefined) {
            carryLen = 0
            workBase += total
          } else if (torn === 0 && found.length === 0) {
            // 单帧比窗口还大：整段保留，下一轮扩容后继续读
            carryLen = total
          } else {
            work.copyWithin(0, torn, total)
            carryLen = total - torn
            workBase += torn
          }
          mark()
          throwIfAborted()
        }
      } finally {
        scanDecoder.close()
        await fh.close()
      }
      // ============================================================
      // ## 残帧尾：盘上最后那个帧是断的（**输入本身损坏**）
      //
      // 扫描到 EOF 仍剩半帧（`carryLen !== 0`）时，说明盘上最后那个帧是残的。
      // 旧实现静默丢掉它、照常返回一份「看起来完整」的壳：于是 resume 之后新写入的
      // 事件全部落到残帧**之后**，而壳（以及宿主按壳的 seq 数算出的长度）永远看不见
      // 它们——写入的一切从此不可见。
      //
      // 既不能返回半份壳（规则 ②），也不该悄悄回退（规则 ①）：按规则 ④
      // ——「数据真损坏」——**抛带位置的明确错误**。`lib/profile.js` 记
      // `SHELLDECODE-ERROR name=ShellDataError` 后交给宿主的 torn-tail 修复
      // （`readZstdPrefix` → `tornTruncateTo` + `recoveredTail`）。
      // ============================================================
      if (carryLen !== 0) {
        const tornOffset = position - carryLen
        vendorWarn(`SHELLSCAN-TORN bytes=${carryLen} at=${tornOffset} frames=${frameIndex} events=${shell.length} id=${String(options.sourceId ?? '')}`)
        throw shellDataError(
          'SHELLSCAN-TORN',
          `torn tail frame at byte ${tornOffset} (${carryLen} trailing bytes, ${frameIndex} complete frames, ${shell.length} events) — refusing to publish a shell that would hide later appends`,
        )
      }
      // ---------- 并行结果就位（若有）：填充与单线程相同的四个产物 ----------
      if (parallelScan !== undefined) {
        header = parallelScan.header
        for (const event of parallelScan.shell) shell.push(event)
        for (let i = 0; i < parallelScan.frameEvents.length; i += 1) frameEvents.push(parallelScan.frameEvents[i])
        for (let i = 0; i < parallelScan.frameStarts.length; i += 1) {
          frameStarts.push(parallelScan.frameStarts[i])
          frameEnds.push(parallelScan.frameEnds[i])
        }
        emitProgress('scan-done', { ms: parallelStats.ms, events: shell.length, frames: frameEvents.length, parallel: true, workers: parallelStats.workers, shards: parallelStats.shards })
      } else {
        emitProgress('scan-done', { ms: Date.now() - tScan, events: shell.length, frames: frameEvents.length })
      }
      const scanMs = Date.now() - tScan
      mark()
      const scanPeak = stampPhase()
      const total = shell.length
      const heapAfterScan = process.memoryUsage().heapUsed - baseHeap

      // ---------- 面节点：宿主 fold（带宿主 projection 集）在最小事件上跑 ----------
      //
      // ## 根因修法（原 `SHELLFOLD-SKIP → return undefined`）
      //
      // 旧代码 `foldSurface(shell)` 少了第二个参数（缺省 `[]`），于是含 `image/offload`
      // 的会话必然抛 `requires a message projection` → 只好「放弃」。现在传
      // `currentSessionMessageProjections`（宿主 `Session.fromRestore` 用的同一份，
      // 定义就是 `[imageOffloadProjection]`），这类会话**照样折得出来**。
      // 传了之后还折不动，只剩「事件本身违反宿主 surface 契约」——按规则 ④ 抛。
      emitProgress('fold-begin', {})
      const tFold = Date.now()
      let nodes
      try {
        nodes = await foldShellNodes(shell)
      } catch (error) {
        vendorWarn(`SHELLFOLD-BROKEN phase=scan events=${shell.length} foldError=${String(error?.message ?? error).slice(0, 200)} id=${String(options.sourceId ?? '')}`)
        throw shellDataError(
          'SHELLFOLD-BROKEN',
          `host surface fold rejected this session's events (${shell.length} events): ${String(error?.message ?? error).slice(0, 200)}`,
        )
      }
      // ## A9 降级：宿主符号不可用（0.3.0 迁移 + 旧包缺失）→ **全事件按真身保留**。
      // 不伪造节点（那会让 keep 缺面节点、壳写坏）；用 lazy 序号视图表达 nodes=全部 seq，
      // keep 覆盖全部事件（refill 全量，慢但正确），且**不落壳缓存**。绝不裸 TypeError。
      let foldDegraded = false
      if (nodes === undefined) {
        foldDegraded = true
        vendorWarn(`SFP-HOSTSYM-ABSENT-DEGRADE phase=scan events=${shell.length} id=${String(options.sourceId ?? '')} at=lib/vendor/persistence-jsonl.js:decodeShellForOpen（全事件按真身保留；不启用壳折面）`)
        nodes = {
          length: shell.length,
          [Symbol.iterator]: function* allSeqNodes() {
            for (let i = 0; i < shell.length; i += 1) yield i
          },
        }
      }
      const foldMs = Date.now() - tFold
      emitProgress('fold-done', { ms: foldMs, nodes: Array.isArray(nodes) ? nodes.length : 0 })
      mark()
      const foldPeak = stampPhase()
      const keep = shellKeepSet(shell, nodes)

      // ---------- 壳缓存：首屏**不等**它（优化 ①：压缩 + 落盘异步化） ----------
      //
      // 旧实现在这里同步做 `JSON.stringify(≈1.19 亿字符)` + zstd + concat + writeFile，
      // 真机 ≈560ms 全部压在 open 关键路径上。
      //
    	// ## 红线（D5）：**不再 `shell.slice()` 做全量浅拷贝**。
    	//
    	// 压缩任务用**同一份数组引用**（零拷贝）。refill 已在此之前完成，任务真正运行时
    	// `shell` 不再被改写（本函数返回后由调用方持有），所以载荷 = refill 之后的完整壳
    	// —— 语义仍正确（命中路径本来就会对 keep 再 refill 一次，重复补无害），
    	// 代价只是 keep 区的真身也进了缓存（体积略大，超 32MB 走既有 oversize 跳过）。
      // 异步任务在**本函数最后**（refill/mark 之后、return 之前）才 schedule：
      // 那里之后到 return 之间**没有 await**，所以 `setImmediate` 只会在调用方拿到结果
      // **之后**才跑 —— 否则它会插进后面的 `await refillKeepFrames(...)` I/O 空档里，
      // 把压缩时间又吃回 open 窗口内（实测过：那样几乎白改）。
      // A9：降级（全真身）会话**不写壳缓存**，避免把「全真身」误缓存成壳。
    	const cacheSkeleton = cache.eligible && foldDegraded !== true ? shell : undefined

      // ---------- pass2：只按偏移 read keep 帧补真身 ----------
      // 永远补：`refill:false` 那种「拿半份壳」的诊断开关已删除（规则 ②：不许降级后继续用
      // 不完整数据）。测骨架峰值请直接读缓存载荷（它就是 refill 前的纯骨架）。
      emitProgress('refill-begin', { keep: keep.size })
      const refill = await refillKeepFrames({ filePath, shell, keep, frameEvents, frameStart: frameStarts, frameEnd: frameEnds, onProgress: mark, signal })
      emitProgress('refill-done', { ms: refill.refillMs, refilled: refill.refilled, keepFrames: refill.keepFrames, parses: refill.parses })
      mark()
      const refillPeak = stampPhase()

      emitProgress('freeze-begin', { events: shell.length })
      emitProgress('mark-begin', { events: shell.length })
      const marksMiss = markShellEvents(shell, options.sourceId, (phase, info) => emitProgress(phase, info))
      emitProgress('mark-done', { total: shell.length })
      // ## 架构不变量 I1：surface 节点必须全部**真的**补到了真身
      //
      // 旧缺陷 #5：`covered` 从 `keep` 数、`keep` 又无条件包含全部 nodes →
      // `missing` 数学恒 0（假检查）。现在按事件上的 `shellRefilled` 标记数。
      //
      // `refillKeepFrames` 已经硬断言「keep 里每条 < total 的事件都补到了」，
      // 而 keep ⊇ nodes，所以这里 missing>0 只可能是**帧表/壳自相矛盾**（数据损坏）
      // → 按规则 ④ 抛明确错误，绝不返回缺真身的壳。
      const cover = surfaceCoverageOf(shell, nodes)
      if (cover.missing > 0) {
        vendorWarn(`SHELLCOVER-BROKEN phase=scan nodes=${cover.nodes} covered=${cover.covered} missing=${cover.missing} refilled=${refill.refilled} keep=${keep.size} id=${String(options.sourceId ?? '')}`)
        throw shellDataError(
          'SHELLCOVER-BROKEN',
          `surface nodes lack refilled bodies after a complete refill (nodes=${cover.nodes} covered=${cover.covered} missing=${cover.missing})`,
        )
      }
      emitProgress('freeze-done', { events: shell.length, heapDeltaMB: Math.round((process.memoryUsage().heapUsed - baseHeap) / 1048576) })
      // ## 优化 ①：**解码末端**才排异步缓存任务（此处到 return 之间没有 await）
      if (cacheSkeleton !== undefined) {
        cache.deferred = true
        scheduleShellCacheWrite({
          cachePath,
          cache,
          sessionHeader: header,
          stamp,
          frameEvents,
          seqCount: total,
          skeleton: cacheSkeleton,
          sessionId: String(options.sourceId ?? ''),
        })
      }
      return finish(header, shell, {
        surfaceCover: cover,
        shellRefilled: marksMiss.refilled,
        shellMinimal: marksMiss.minimal,
        realKept: marksMiss.realKept,
        nodes: nodes.length,
        // A9：降级时 foldOk=false/foldFallback=true/foldError='SFP-HOSTSYM-ABSENT'，供诊断识别。
        foldOk: foldDegraded !== true,
        foldError: foldDegraded === true ? 'SFP-HOSTSYM-ABSENT' : undefined,
        foldFallback: foldDegraded === true,
        keep: keep.size,
        keepFrames: refill.keepFrames,
        refilled: refill.refilled,
        foldMs,
        refillMs: refill.refillMs,
        scanPeakHeap: scanPeak[0],
        scanPeakRss: scanPeak[1],
        foldPeakHeap: foldPeak[0],
        foldPeakRss: foldPeak[1],
        refillPeakHeap: refillPeak[0],
        refillPeakRss: refillPeak[1],
        heapAfterScan,
        scanMs,
        cache,
        parallelDecodeUsed: parallelStats.used,
        parallelDecodeWorkers: parallelStats.workers,
        parallelDecodeShards: parallelStats.shards,
        parallelDecodeFallbacks: parallelStats.fallbacks,
        parallelDecodeSkipped: parallelStats.skipped ?? '',
        parallelDecodeMs: parallelStats.ms,
        workerPeakHeapBytes: parallelStats.workerPeakHeapBytes,
        parallelDecodeWallMs: parallelStats.wallMs,
        parallelDecodeWorkerMs: parallelStats.workerMs,
      })
    }

    /** 解析缓存头（不解 payload）：magic/head/counts/segments。 */
    function readShellCacheHeader(buf) {
      if (buf.length < 12) return { ok: false, reason: 'layout' }
      if (buf.readUInt32LE(0) !== SHELL_CACHE_MAGIC) return { ok: false, reason: 'magic' }
      const headLen = buf.readUInt32LE(4)
      const countsLen = buf.readUInt32LE(8)
      if (headLen > SHELL_CACHE_HEAD_SLOT || countsLen > SHELL_CACHE_COUNTS_SLOT) return { ok: false, reason: 'layout' }
      if (SHELL_CACHE_PAYLOAD_OFFSET > buf.length) return { ok: false, reason: 'layout' }
      const head = JSON.parse(buf.subarray(12, 12 + headLen).toString('utf8'))
      if (head.v !== SHELL_CACHE_VERSION) return { ok: false, reason: 'version' }
      if (typeof head.baseSize !== 'number' || typeof head.tailHash !== 'string') return { ok: false, reason: 'version' }
      const payloadOffset = SHELL_CACHE_PAYLOAD_OFFSET
      const counts = new Uint16Array(countsLen / 2)
      for (let i = 0; i < counts.length; i += 1) counts[i] = buf.readUInt16LE(12 + SHELL_CACHE_HEAD_SLOT + i * 2)
      return { ok: true, head, counts, payloadOffset }
    }

    /** v7：header/counts 备份槽（只含 12B+slots，不含 payload；原子 rename）。 */
    function shellCacheBackupPathOf(cachePath) { return cachePath + '.bak' }
    async function writeShellCacheBackup(cachePath, slots) {
      const backupPath = shellCacheBackupPathOf(cachePath)
      const tmp = backupPath + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
      try {
        const handle = await open(tmp, 'w')
        try { await handle.writeFile(slots); await handle.sync() } finally { await handle.close() }
        await rename(tmp, backupPath)
      } catch (error) { await rm(tmp, { force: true }).catch(() => {}); throw error }
    }

    /** 跨进程互斥：lock 文件 'wx' + 有界重试 + 30s 陈旧锁清理。返回 release/undefined(错误)/false(超时)。 */
    async function acquireShellCacheFileLock(cachePath) {
      const lockPath = cachePath + '.lock'
      const deadline = Date.now() + 500
      const release = async () => { try { await rm(lockPath, { force: true }) } catch { /* ignore */ } }
      for (;;) {
        try {
          const handle = await open(lockPath, 'wx')
          try { await handle.writeFile(String(process.pid)); await handle.sync() } finally { await handle.close() }
          return release
        } catch (error) {
          if (error?.code !== 'EEXIST') return undefined
          let st
          try { st = await stat(lockPath) } catch { st = undefined }
          if (st !== undefined && Date.now() - st.mtimeMs > 30_000) {
            try { await rm(lockPath, { force: true }) } catch { /* ignore */ }
            continue
          }
          if (Date.now() >= deadline) return false
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
    }
    /** 写路径实时增量更新壳缓存（v7）：只读 header/counts 槽 + 后缀 + 4KB 尾锚，payload 追加写入。 */
    async function updateShellCacheAppendInner({ filePath, sessionHeader, events, sourceId }) {
      const started = Date.now()
      try {
        if (typeof filePath !== 'string' || filePath === '') return { ok: false, reason: 'no-path' }
        const cachePath = shellCachePathOf(filePath)
        const cacheStat = await stat(cachePath).catch(() => undefined)
        if (cacheStat === undefined) return { ok: false, reason: 'missing' }
        if (cacheStat.size > shellCacheMaxBytes()) return { ok: false, reason: 'oversize' }
        // 只读固定 header/counts 槽位（不读旧 payload，更不读源前缀）。
        const rawHeader = await readFileRange(cachePath, 0, Math.max(0, Math.min(cacheStat.size, SHELL_CACHE_PAYLOAD_OFFSET)))
        let parsed
        try { parsed = readShellCacheHeader(rawHeader) } catch { parsed = { ok: false, reason: 'corrupt' } }
        let committedSlots = rawHeader
        if (parsed.ok !== true) {
          // primary header/counts 撕裂：尝试 .bak 中最近一次已提交的 header/counts。
          const backupSlots = await readFile(shellCacheBackupPathOf(cachePath)).catch(() => undefined)
          let backupParsed
          try { backupParsed = backupSlots === undefined ? { ok: false, reason: 'no-backup' } : readShellCacheHeader(backupSlots) } catch { backupParsed = { ok: false, reason: 'backup-corrupt' } }
          if (backupParsed.ok !== true) return { ok: false, reason: 'layout' }
          parsed = backupParsed
          committedSlots = backupSlots.subarray(0, SHELL_CACHE_PAYLOAD_OFFSET)
        }
        const head = parsed.head
        if (typeof head.payloadBytes !== 'number') return { ok: false, reason: 'layout' }
        const actualPayloadBytes = cacheStat.size - SHELL_CACHE_PAYLOAD_OFFSET
        let appendAt = SHELL_CACHE_PAYLOAD_OFFSET + head.payloadBytes
        let recoveredBytes = 0
        if (head.payloadBytes > actualPayloadBytes) {
          // header 承诺的已提交 payload 都比文件大 ⇒ payload 被截断，无法安全恢复；
          // 保持 fail-open，冷开 miss 会重建（绝不伪造成功）。
          return { ok: false, reason: 'layout-truncated' }
        }
        if (head.payloadBytes < actualPayloadBytes) {
          // 崩溃窗口：payload 已追加但 header 未提交（或写到一半）。多出的尾部是**未提交**字节，
          // 安全截回已提交边界；源文件里的 suffix 会由下一次正常 append 重新吸收。
          try {
            await truncate(cachePath, appendAt)
            recoveredBytes = actualPayloadBytes - head.payloadBytes
            shellCacheRecoveredTruncated += 1
          } catch (error) {
            return { ok: false, reason: 'layout-truncate-failed', detail: String(error?.message ?? error).slice(0, 160) }
          }
        }
        const stamp = await shellStampOf(filePath)
        if (stamp.fileSize <= head.baseSize) return { ok: true, skipped: true, reason: 'up-to-date' }
        const anchor = await shellTailHashAt(filePath, head.baseSize)
        if (anchor !== head.tailHash) return { ok: false, reason: 'anchor' }
        const suffix = await decodeShellSuffix(filePath, head.baseSize, head.seqCount)
        if (suffix.ok !== true) return { ok: false, reason: suffix.reason ?? 'suffix' }
        if (suffix.shells.length === 0) return { ok: true, skipped: true, reason: 'no-new-events' }
        // 多批/合并/并发队列：不要求调用方 events.length 等于整段 suffix；
        // 以**盘上 baseSize/后缀实际内容**为准推进缓存。
        const newPayload = await compressShellJson(suffix.shells)
        const oldSegments = Array.isArray(head.segments) ? head.segments : []
        const segments = oldSegments.concat([{ seqStart: head.seqCount, count: suffix.shells.length, payloadBytes: newPayload.length }])
        const mergedCounts = new Uint16Array(parsed.counts.length + suffix.frameEvents.length)
        mergedCounts.set(parsed.counts, 0)
        mergedCounts.set(suffix.frameEvents, parsed.counts.length)
        const oldPayloadBytes = typeof head.payloadBytes === 'number' ? head.payloadBytes : 0
        const totalPayloadBytes = oldPayloadBytes + newPayload.length
        // 只在文件尾部追加新 payload；旧 payload 字节原地不动，不 Buffer.concat 整份缓存。
        const slots = packShellCache({
          sessionHeader: head.sessionHeader ?? sessionHeader,
          stamp,
          frameEvents: mergedCounts,
          seqCount: head.seqCount + suffix.shells.length,
          payload: Buffer.alloc(0),
          payloadBytes: totalPayloadBytes,
          segments,
        })
        if (slots.length !== SHELL_CACHE_PAYLOAD_OFFSET) throw new Error('cache slot layout mismatch')
        const finalSize = SHELL_CACHE_PAYLOAD_OFFSET + totalPayloadBytes
        if (finalSize > shellCacheMaxBytes()) return { ok: false, reason: 'oversize-next', bytes: finalSize }
        // 覆盖 primary 前先持久化一份 **旧 committed header/counts**（单次撕裂可回退）。
        await writeShellCacheBackup(cachePath, committedSlots)
        const handle = await open(cachePath, 'r+')
        try {
          // 1) 新 segment 追加到 EOF（旧 payload 原位保留）
          await handle.write(newPayload, 0, newPayload.length, appendAt)
          // 2) 只覆盖固定 header/counts 槽位
          await handle.write(slots, 0, slots.length, 0)
          await handle.sync()
        } finally { await handle.close() }
        shellCacheLiveWrites += 1
        vendorWarn('SHELLCACHE-LIVE-OK id=' + String(sourceId ?? '') + ' appended=' + suffix.shells.length + ' bytes=' + newPayload.length + ' ms=' + (Date.now() - started))
        return { ok: true, appended: suffix.shells.length, bytes: newPayload.length, reused: true, recoveredBytes, ms: Date.now() - started }
      } catch (error) {
        shellCacheBypassed += 1
        vendorWarn('SHELLCACHE-LIVE-FAIL id=' + String(sourceId ?? '') + ' detail=' + String(error?.message ?? error).slice(0, 160))
        return { ok: false, reason: 'write', detail: String(error?.message ?? error).slice(0, 160) }
      }
    }

    /** 同一缓存文件的增量写串行化（多批/并发队列不互相覆盖 header）。 */
    const cacheAppendQueues = new Map()
    async function updateShellCacheAppend(args) {
      const cachePath = shellCachePathOf(args.filePath)
      const previous = cacheAppendQueues.get(cachePath) ?? Promise.resolve()
      let release
      const gate = new Promise((resolve) => { release = resolve })
      const queued = previous.then(() => gate)
      cacheAppendQueues.set(cachePath, queued)
      await previous
      let releaseLock
      try {
        releaseLock = await acquireShellCacheFileLock(cachePath)
        if (releaseLock === false) return { ok: false, reason: 'locked' }
        if (releaseLock === undefined) return { ok: false, reason: 'lock-error' }
        return await updateShellCacheAppendInner(args)
      } finally {
        if (typeof releaseLock === 'function') { try { await releaseLock() } catch { /* ignore */ } }
        release()
        if (cacheAppendQueues.get(cachePath) === queued) cacheAppendQueues.delete(cachePath)
      }
    }

    /** 首次整份写入：只用本次内存事件构建 v7 段，不读源文件前缀。 */
    async function writeShellCacheFullInner({ filePath, sessionHeader, events, sourceId }) {
      const started = Date.now()
      try {
        if (typeof filePath !== 'string' || filePath === '' || !Array.isArray(events) || events.length === 0) return { ok: false, reason: 'no-input' }
        const shells = events.map((event) => minimalEvent(event, event.type, event.seq))
        const payload = await compressShellJson(shells)
        const stamp = await shellStampOf(filePath)
        if (events.length > 0xffff) return { ok: false, reason: 'too-many-events', detail: String(events.length) }
        // 真实文件 = header 帧(0 事件) + 一个 event 帧；与 scanZstdFrames/scanFrameOffsets 对齐。
        const frameEvents = new Uint16Array([0, events.length])
        const packed = packShellCache({ sessionHeader, stamp, frameEvents, seqCount: events.length, payload, segments: [{ seqStart: 0, count: events.length, payloadBytes: payload.length }] })
        if (packed.length > shellCacheMaxBytes()) return { ok: false, reason: 'oversize' }
        const cachePath = shellCachePathOf(filePath)
        const tmpPath = cachePath + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
        const handle = await open(tmpPath, 'w')
        try { await handle.writeFile(packed); await handle.sync() } finally { await handle.close() }
        try { await rename(tmpPath, cachePath) } catch (error) { await rm(tmpPath, { force: true }); throw error }
        shellCacheLiveWrites += 1
        vendorWarn('SHELLCACHE-LIVE-FULL id=' + String(sourceId ?? '') + ' events=' + events.length + ' bytes=' + packed.length + ' ms=' + (Date.now() - started))
        return { ok: true, bytes: packed.length, ms: Date.now() - started }
      } catch (error) {
        shellCacheBypassed += 1
        vendorWarn('SHELLCACHE-LIVE-FAIL id=' + String(sourceId ?? '') + ' phase=full detail=' + String(error?.message ?? error).slice(0, 160))
        return { ok: false, reason: 'write', detail: String(error?.message ?? error).slice(0, 160) }
      }
    }
    /** 首次整份写入的跨进程锁包装。 */
    async function writeShellCacheFull(args) {
      const cachePath = shellCachePathOf(args.filePath)
      const releaseLock = await acquireShellCacheFileLock(cachePath)
      if (releaseLock === false) return { ok: false, reason: 'locked' }
      if (releaseLock === undefined) return { ok: false, reason: 'lock-error' }
      try { return await writeShellCacheFullInner(args) } finally { try { await releaseLock() } catch { /* ignore */ } }
    }

    /** 测试用：读取并解包壳缓存（不折面），供离线 probe 验证 segments/seq 完整性。 */
    async function inspectShellCache(filePath) {
      try {
        const cachePath = shellCachePathOf(filePath)
        const raw = await readFile(cachePath)
        const unpacked = await unpackShellCacheWithBackup(raw, cachePath)
        if (unpacked.ok !== true) return { ok: false, reason: unpacked.reason, detail: unpacked.detail }
        return { ok: true, head: unpacked.head, shellLength: unpacked.shell.length, lastSeq: unpacked.shell.at(-1)?.seq, frameCount: unpacked.frameEvents.length, bytes: raw.length }
      } catch (error) { return { ok: false, reason: 'inspect', detail: String(error?.message ?? error).slice(0, 160) } }
    }
    return { decodeShellForOpen, decodeMinimalStream, updateShellCacheAppend, writeShellCacheFull, inspectShellCache }
  } catch (error) {
    // factory 初始化失败（宿主依赖版本不符 / 解析失败 / 实现异常）：加速前置不满足，
    // 带原因返回 undefined，调用方走宿主完整读。**不再是静默 undefined**。
    return vendorUnavailable('factory', String(error?.message ?? error))
  }
}

// ============================================================
// ## 并行壳解码（方案 A）：常驻 worker 池 + 有序拼装 + **响亮回退**
//
// 设计边界（红线）：
// - worker 只做「解压 + 逐行 JSON.parse + 构造最小壳」，最小化实现**复用本模块导出的
//   那一份** `minimalEvent`（`lib/vendor/decode-worker.js` 直接 import 它，无分叉实现）；
// - 主线程独占 fold / keep / cache / refill / mark —— 壳的语义与顺序完全不变；
// - 拼装严格按分片 index 顺序，并**重编号** `event.seq = i`（并行 decode 的唯一
//   序列化保证），拼装后逐条校验 `shell[i].seq === i`；
// - 任何失败（worker_threads 不可用 / 起不来 / 分片报错 / 超时 / 计数不符）→
//   **回退到现有单线程路径**，打一次性码 `SFP-DECODE-PARALLEL-FALLBACK reason=…`，
//   绝不静默、绝不吞错误结果。
// - 池常驻复用，但**不常驻解码数据**：每个分片的 `ArrayBuffer` 随 transfer 移交给 worker，
//   任务结束即释放；主线程不保留 shard 结果之外的中间态。
// ============================================================
const PARALLEL_MAX_WORKERS = 4
const PARALLEL_MIN_FILE_BYTES = 8 * 1024 * 1024
/** 每个分片的帧数（默认 2500；SFP_DECODE_PARALLEL_SHARD_FRAMES 可覆盖，便于调参与离线基准）。 */
const PARALLEL_SHARD_FRAMES = (() => {
  const raw = Number(process.env.SFP_DECODE_PARALLEL_SHARD_FRAMES)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 2500
})()
const PARALLEL_SHARD_TIMEOUT_MS = 60_000
/** 已打过的一次性回退码（同一 reason 只打一次，避免每次 open 刷屏）。 */
const parallelFallbackLogged = new Set()
/** 常驻池（模块级，进程内复用；`worker_threads` 不可用/失败时置 `undefined`）。 */
let shellWorkerPoolState
let shellWorkerPoolFailure
/** 池熔断计数：**只熔断本次/连续少量失败**，不是进程级永久拉黑。 */
let shellWorkerPoolTrips = 0
/** 本次 open「没走并行」的**正常**原因（disabled / workers-1）：不是故障，不收回退码。 */
let parallelSkipReason

/**
 * 记录一次并行回退（**唯一码**，同 reason 只打一次）。
 *
 * @param {string} reason - `disabled` | `single-worker` | `worker-url` | `spawn` | `read` |
 *   `scan` | `too-few-frames` | `shard-failed` | `shard-error` | `shard-shape` |
 *   `shard-count` | `header` | `forced`。
 * @param {string} [detail] - 现场字段（错误文案/计数）。
 * @returns {undefined} 恒为 undefined（调用方据此走单线程路径）。
 */
function parallelFallback(reason, detail) {
  if (!parallelFallbackLogged.has(reason)) {
    parallelFallbackLogged.add(reason)
    vendorWarn(`SFP-DECODE-PARALLEL-FALLBACK reason=${reason}${detail === undefined ? '' : ` detail=${String(detail).slice(0, 200)}`}`)
  }
  return undefined
}

/**
 * 池里应有的 worker 数。
 *
 * ## 默认 **1（= 关闭并行）**：实测未达标，不许默认开
 *
 * 真机会话 `session-<redacted>`（100,975 事件，只读、`useCache:false`）实测：
 * - 单线程 `totalMs=3,933`（scan 3,383 / fold 35 / refill 420），peakHeap 126.7MB；
 * - 并行 `N=4` `totalMs=10,435`（parallelMs 9,846，20 分片），workerPeakHeap 合计 760.2MB；
 * - **加速比 0.38×（即慢 2.65×）**。成因：worker 只能用公开 `zstdDecompressSync`
 *   （私有解码器是 factory 闭包，另有批准流程才能搬），每帧新建原生上下文；48.5k 帧上
 *   公开版逐帧解码本身比私有版慢 ~2× 且多 worker **并发同步 native 调用互相拖慢**，
 *   收益被吃掉。合成夹具上的 0.92× 也不达标。
 * - 因此并行**默认关**，只在显式 `SFP_DECODE_PARALLEL_WORKERS=2|3|4` 时启用；
 *   真实收益需等「worker 复用私有解码器」落地后重测（已获批准但本轮按指示不做）。
 *
 * > 本版实测未达标（合成夹具 0.92×，真实负载未达 ≥1.5× 验收线），并行路径默认关闭，留待下版。
 */
function shellDecodeWorkerCount() {
  const raw = Number(process.env.SFP_DECODE_PARALLEL_WORKERS)
  if (Number.isFinite(raw) && raw > 0) return Math.min(PARALLEL_MAX_WORKERS, Math.floor(raw))
  // 默认关闭：实测并行未达标（见上），**不许默认开一个没达标的路径**。
  return 1
}

/**
 * 取得常驻 worker 池（懒建、失败记忆）。
 *
 * @returns {{workers: {worker: import('node:worker_threads').Worker}[], count: number} | undefined}
 *   池；不可用时返回 undefined（已打回退码）。
 */
function shellDecodeWorkers() {
  if (process.env.SFP_DECODE_PARALLEL === '0') {
    // 显式关闭 = 正常对照，不是故障：不打 FALLBACK 码。
    parallelSkipReason = 'disabled'
    return undefined
  }
  if (shellWorkerPoolState !== undefined) return shellWorkerPoolState
  if (shellWorkerPoolFailure !== undefined) return parallelFallback(shellWorkerPoolFailure.reason, shellWorkerPoolFailure.detail)
  const count = shellDecodeWorkerCount()
  if (count < 2) {
    // `SFP_DECODE_PARALLEL_WORKERS=1`：正常对照（单线程基线），**不打** FALLBACK 码。
    parallelSkipReason = 'workers-1'
    return undefined
  }
  let workerPath
  try {
    workerPath = fileURLToPath(new URL('./decode-worker.js', import.meta.url))
  } catch (error) {
    shellWorkerPoolFailure = { reason: 'worker-url', detail: String(error?.message ?? error) }
    return parallelFallback('worker-url', shellWorkerPoolFailure.detail)
  }
  try {
    if (process.env.SFP_DECODE_PARALLEL_FAIL === '1') throw new Error('forced by SFP_DECODE_PARALLEL_FAIL')
    const workers = []
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker(workerPath)
      // 空闲时不阻止进程退出；派活时再 `ref()`（见 runShellShard）。
      worker.unref()
      workers.push({ worker })
    }
    shellWorkerPoolState = { workers, count }
    return shellWorkerPoolState
  } catch (error) {
    shellWorkerPoolFailure = { reason: 'spawn', detail: String(error?.message ?? error) }
    return parallelFallback('spawn', shellWorkerPoolFailure.detail)
  }
}

/** 池不可信时整池废弃（并记住原因），后续 open 直接走单线程。 */
function invalidateShellWorkerPool(reason, detail) {
  const state = shellWorkerPoolState
  shellWorkerPoolState = undefined
  // 熔断范围：连续 3 次才永久拉黑；每次失败都打码，避免一次抖动就永久失去并行。
  shellWorkerPoolTrips += 1
  if (shellWorkerPoolTrips >= 3) shellWorkerPoolFailure = { reason, detail }
  vendorWarn(`SFP-PARALLEL-POOL-TRIPPED trip=${shellWorkerPoolTrips} reason=${reason} detail=${String(detail ?? '').slice(0, 120)}`)
  if (state !== undefined) {
    for (const { worker } of state.workers) {
      try { worker.terminate() } catch { /* 已退出 */ }
    }
  }
  return parallelFallback(reason, detail)
}

/**
 * 给一个 worker 派一个分片，等它的回传。
 *
 * @param {{worker: import('node:worker_threads').Worker}} entry - 池里的 worker。
 * @param {object} job - 分片任务（`bytes` 会被 transfer）。
 * @returns {Promise<object>} worker 的回复（`{index, shells, frameLineCounts, header}`）。
 */
function runShellShard(entry, job) {
  const { worker } = entry
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      worker.off('message', onMessage)
      worker.off('error', onError)
      worker.off('exit', onExit)
      try { worker.unref() } catch { /* 已终止 */ }
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`worker shard timeout after ${PARALLEL_SHARD_TIMEOUT_MS}ms`)), PARALLEL_SHARD_TIMEOUT_MS)
    const onMessage = (msg) => {
      if (msg === null || typeof msg !== 'object' || msg.index !== job.index) return
      if (msg.error === undefined) finish(resolve, msg)
      else finish(reject, new Error(String(msg.error)))
    }
    const onError = (error) => finish(reject, error)
    const onExit = (code) => finish(reject, new Error(`worker exited code=${code}`))
    worker.on('message', onMessage)
    worker.on('error', onError)
    worker.on('exit', onExit)
    try { worker.ref() } catch { /* 已终止 */ }
    try {
      worker.postMessage(job, [job.bytes])
    } catch (error) {
      finish(reject, error)
    }
  })
}

/**
 * 并行扫描：整文件读一次 → `scanZstdFrames` → 按 2500 帧切片 → N 个 worker → 有序拼装。
 *
 * @param {object} args - 参数。
 * @param {string} args.filePath - 会话 `.jsonl.zstd` 绝对路径。
 * @param {AbortSignal} [args.signal] - 取消通道。
 * @param {(buffer: Buffer) => {frames: {start: number, end: number}[], tornStart?: number}} args.scanFrames - 帧扫描器（factory 内的 `scanZstdFrames`）。
 * @param {(phase: string, extra?: object) => void} [args.emitProgress] - 阶段回调。
 * @returns {Promise<{header: object, shell: object[], frameEvents: number[], frameStarts: number[],
 *   frameEnds: number[], workers: number, shards: number, workerPeakRssBytes: number} | undefined>}
 *   成功返回完整扫描结果；任何失败返回 undefined（已打回退码，调用方走单线程）。
 */
async function scanShellWithWorkers({ filePath, signal, scanFrames, emitProgress }) {
  parallelSkipReason = undefined
  const pool = shellDecodeWorkers()
  if (pool === undefined) return undefined
  let bytes
  try {
    bytes = await readFile(filePath)
  } catch (error) {
    return parallelFallback('read', String(error?.message ?? error))
  }
  let frames
  try {
    if (typeof scanFrames !== 'function') throw new Error('scanFrames missing')
    frames = scanFrames(bytes).frames
  } catch (error) {
    return parallelFallback('scan', String(error?.message ?? error))
  }
  if (process.env.SFP_DECODE_PARALLEL_FAIL === '1') return parallelFallback('forced', 'SFP_DECODE_PARALLEL_FAIL=1')
  if (frames.length < pool.count * 2) return parallelFallback('too-few-frames', `frames=${frames.length} workers=${pool.count}`)
  // 自适应分片：目标每 worker ≈4 片（负载均衡），上限 PARALLEL_SHARD_FRAMES。
  const shardFrames = Math.min(PARALLEL_SHARD_FRAMES, Math.max(1, Math.ceil(frames.length / (pool.count * 4))))
  const shards = []
  for (let f = 0; f < frames.length; f += shardFrames) {
    const last = Math.min(frames.length, f + shardFrames) - 1
    const byteStart = frames[f].start
    const byteEnd = frames[last].end
    const frameStarts = []
    const frameEnds = []
    for (let k = f; k <= last; k += 1) {
      frameStarts.push(frames[k].start - byteStart)
      frameEnds.push(frames[k].end - byteStart)
    }
    shards.push({ index: shards.length, byteStart, byteEnd, frameStarts, frameEnds, firstFrame: f })
  }
  if (typeof emitProgress === 'function') emitProgress('scan-parallel-dispatch', { shards: shards.length, workers: pool.count })
  const tDispatch = Date.now()
  const results = new Array(shards.length)
  let nextShard = 0
  const runner = async (entry) => {
    for (;;) {
      if (signal?.aborted === true) {
        const error = new Error('shell decode aborted')
        error.name = 'ShellDecodeAbort'
        throw error
      }
      const i = nextShard
      nextShard += 1
      if (i >= shards.length) return
      const shard = shards[i]
      const length = shard.byteEnd - shard.byteStart
      const bytesCopy = new ArrayBuffer(length)
      Buffer.from(bytesCopy).set(bytes.subarray(shard.byteStart, shard.byteEnd))
      results[i] = await runShellShard(entry, {
        index: shard.index,
        compression: 'zstd',
        bytes: bytesCopy,
        frameStarts: shard.frameStarts,
        frameEnds: shard.frameEnds,
        skipHeaderLine: shard.index === 0,
      })
    }
  }
  try {
    await Promise.all(pool.workers.map(runner))
  } catch (error) {
    if (error?.name === 'ShellDecodeAbort') throw error
    invalidateShellWorkerPool('shard-failed', String(error?.message ?? error))
    return undefined
  }
  // ---------- 有序拼装（严格 index 顺序）+ 重编号 ----------
  const shell = []
  const frameEvents = []
  const frameStarts = []
  const frameEnds = []
  let header
  let workerPeakHeapBytes = 0
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]
    if (result === null || typeof result !== 'object') return invalidateShellWorkerPool('shard-error', `index=${i}`)
    if (result.error !== undefined) return invalidateShellWorkerPool('shard-error', `index=${i} ${String(result.error).slice(0, 160)}`)
    const shard = shards[i]
    const counts = result.frameLineCounts
    if (!Array.isArray(counts) || counts.length !== shard.frameStarts.length) {
      return invalidateShellWorkerPool('shard-shape', `index=${i} counts=${Array.isArray(counts) ? counts.length : 'none'} frames=${shard.frameStarts.length}`)
    }
    let expected = 0
    for (let k = 0; k < counts.length; k += 1) {
      const count = k === 0 && i === 0 ? counts[k] - 1 : counts[k]
      if (!Number.isSafeInteger(count) || count < 0) return invalidateShellWorkerPool('shard-shape', `index=${i} frame=${k} count=${count}`)
      frameEvents.push(count)
      expected += count
      const absolute = frames[shard.firstFrame + k]
      frameStarts.push(absolute.start)
      frameEnds.push(absolute.end)
    }
    if (!Array.isArray(result.shells) || result.shells.length !== expected) {
      return invalidateShellWorkerPool('shard-count', `index=${i} shells=${Array.isArray(result.shells) ? result.shells.length : 'none'} expected=${expected}`)
    }
    if (i === 0) {
      if (result.header === null || typeof result.header !== 'object') return invalidateShellWorkerPool('header', 'shard 0 returned no header')
      header = result.header
    }
    for (const event of result.shells) {
      event.seq = shell.length
      shell.push(event)
    }
    // 语义修正：worker 上报的是**各自 isolate 的 heapUsed 峰值**，多条分片取 **max**（不是相加）。
    workerPeakHeapBytes = Math.max(workerPeakHeapBytes, Number(result.workerPeakHeapBytes ?? 0))
  }
  if (header === undefined) return invalidateShellWorkerPool('header', 'missing header')
  // 顺序不变量：并行 decode 的唯一序列化保证（拼装后逐条校验）。
  for (let i = 0; i < shell.length; i += 1) {
    if (shell[i] === null || typeof shell[i] !== 'object' || shell[i].seq !== i) {
      return invalidateShellWorkerPool('shard-count', `seq mismatch at ${i} (${String(shell[i]?.seq)})`)
    }
  }
  const wallMs = Date.now() - tDispatch
  let workerMs = 0
  for (const result of results) workerMs += Number(result.workerMs ?? 0)
  return { header, shell, frameEvents, frameStarts, frameEnds, workers: pool.count, shards: shards.length, workerPeakHeapBytes, wallMs, workerMs }
}

// 测试缝（离线探针用）：写盘侧「是否仍带 payload」判据，非公共 API。
export { minimalEvent, shellPayloadPathOf as shellPayloadPathOfForTest, checkShellKeyTableSync as checkShellKeyTableSyncForTest }
