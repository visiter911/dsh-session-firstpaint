/**
 * 按区间读取会话事件：只解压目标区间涉及的 zstd 帧。
 *
 * ## 为什么需要这个（而不是全量回盘）
 *
 * 全量回盘实测 65 MB 会话要 **6,093 ms**，并把 235 MB 装回堆里，抵消滑窗收益。
 * 但真实读取只需要一小段：
 *
 * | 场景 | 实际读取 | 占比 |
 * |---|---|---|
 * | GUI 首屏（`paginate` maxMessages=50） | 尾部 1,477 条 | **1.56%** |
 * | 用量显示（`assistantOutput`） | 尾部数百条 | <1% |
 * | 用户翻一页 | 约 1,500 条 | 1.6% |
 *
 * `frame-split` 已把日志切成大量小帧（实测 46,044 帧 / 平均 2.1 行），
 * 因此定位任意区间只需解压少数帧：实测 **729 帧 / 72 ms**（对比全量 6,093 ms，
 * 快 85 倍）。
 *
 * ## 双滑窗
 *
 * 会话本地有两个窗口，互不干扰：
 *
 * | 窗口 | 位置 | 大小 | 用途 |
 * |---|---|---|---|
 * | **尾部窗** | `[seq - windowEvents, seq)` | 固定 2000 | 热路径、首屏、上下文、用量 |
 * | **上翻窗** | 用户翻到哪加载哪 | 按需约 4000 | 用户往回翻历史 |
 *
 * 关键：上翻窗只保留**用户实际翻到的区间**，最多同时驻留
 * {@link MAX_RANGES} 个（新近优先，超出释放最旧）。所以内存占用是
 * 「尾部窗 + 一两段」，不是全量。
 *
 * `snapshotEvents(from, to)` 的语义就是由这两个窗拼出来：
 *   - `from >= 尾部窗起点` → 尾部窗直接给
 *   - `from < 尾部窗起点` → 上翻窗命中则给；未命中则**同步按区间加载**
 *
 * ## 实现要点
 *
 * 帧与 seq 的对应关系靠 `scanZstdFrames` + 逐帧解压首行得到。
 * 首次需要建一次完整帧索引（实测 5,122 ms——这与宿主打开会话时全量解码
 * 的成本同量级，所以必须懒建：只在真的需要跨窗口读取时付这一次）。
 *
 * 但为了不重复付出，索引只记录 **每帧起始 seq**（int32），不保留明文：
 *   46,044 帧 × 4 B ≈ 180 KB，可忽略。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { fsPath as sharedFsPath, shortId } from './utils.js'

/** 走 `\\?\` 的次数（进 `RANGE` 汇总行的 `longPath=`）。 */
let longPathEscalated = 0

/** `locate()` 因 `isSymbolicLink()` 而放行的 workspace 目录数（进汇总行 `symlinkDirs=`）。 */
let symlinkDirsAccepted = 0

/**
 * Windows **长路径兜底**（F9，实现在 `lib/utils.js:fsPath`）。
 *
 * ## 为什么必须转（本文件的失败面最大）
 *
 * Node 在 Windows 上不自动加 `\\?\` 前缀，Win32 默认 `MAX_PATH = 260`。会话日志全路径
 * `<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd` 一旦越过 260：
 * `readFileSync` / `statSync` 直接 `ENOENT` / `ENAMETOOLONG` ⇒ 区间读**全 RANGE-MISS**、
 * 索引每次重建、正文永远补不上。短路径原样返回（零行为变化）。
 *
 * @param {string} p - 文件/目录路径。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样。
 */
function fsPath(p) {
  return sharedFsPath(p, () => { longPathEscalated += 1 })
}


/**
 * 原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * `[<SHIFT>]` 段表示该失败的本质是**下标/字节偏移位移**（帧下标、字节区间、seq 位移）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const RANGE_CODE = Object.freeze({
  /** 区间参数不是有限数。 */
  BADARG: 'SFP-RANGE-BADARG',
  /** 帧下标超出帧表。 */
  FRAMEIDX: 'SFP-RANGE-FRAMEIDX',
  /** zstd 帧解压失败（磁盘真损坏）。 */
  ZSTD: 'SFP-RANGE-ZSTD',
  /** 帧内某行 JSON 解析失败（半截行 / 坏行）。 */
  JSON: 'SFP-RANGE-JSON',
  /** 尾部有坏帧 + 开放上界请求：无法证明「已读完」。 */
  TAILCORRUPT: 'SFP-RANGE-TAILCORRUPT',
  /** 区间内条数不足（落盘 seq 有洞）。 */
  SHORTGAP: 'SFP-RANGE-SHORTGAP',
  /** 区间内 seq 不连续（写盘方破坏「seq 密集」不变量）。 */
  NONCONTIG: 'SFP-RANGE-NONCONTIG',
  /** `statSync` 失败且**不是** ENOENT：不能当成「文件没变大/不存在」。 */
  STAT: 'SFP-RANGE-STAT',
  /** 文件已变大但重读/重扫失败（不是 ENOENT）：不能继续用旧索引。 */
  REREAD: 'SFP-RANGE-REREAD',
  /** 读会话根目录失败且**不是** ENOENT：不能当成「没有会话」。 */
  ROOT: 'SFP-RANGE-ROOT',
  /** 其它未归类的内部异常（统一包成 RangeReadError 后抛出）。 */
  INTERNAL: 'SFP-RANGE-INTERNAL',
})

/**
 * 该错误是否表示「文件/目录不存在」。
 *
 * **只有**这两种 errno 属于「显式缺失」（可以安全地当成「没有」）；
 * `EACCES` / `EPERM` / `EIO` / 句柄耗尽等一律**不是**缺失 —— 把它们当缺失
 * 就是「读失败混成没有」，本次修复的核心。
 *
 * @param {unknown} error - 原始错误。
 * @returns {boolean} 是否为显式缺失。
 */
function isFileMissing(error) {
  const code = error?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** zstd 帧魔数（小端 u32 读取值）。 */
const ZSTD_MAGIC = 0xfd2fb528

/** 会话日志文件名。 */
const LOG_FILENAME = 'session.v4.jsonl.zstd'

/**
 * checkpoint 间隔（帧）。
 *
 * 每多少帧解压一次取 seq 作锚点。取 500 的依据：
 *   - 索引成本 = 逐帧的 1/500（46,125 帧 → 93 次解压，约 16 ms）
 *   - 定位后最多多扫 500 帧（约 60 ms）
 *   - 帧平均 2.06 条事件，500 帧 ≈ 1,030 条事件，正好覆盖一页的量级
 */
const CHECKPOINT_STRIDE = 500

// ==================== SLO：同步阻塞探针（P0） ====================

/**
 * 「同步阻塞」判定阈值（毫秒）：单段同步工作超过它就打 `SLO-BLOCK-RANGE`。
 *
 * 真机 `audit-write` 实查到的两个 >1s 阻塞都在本文件里：
 *
 * | 阻塞 | 位置 | 真机量级 |
 * |---|---|---|
 * | 帧索引重建（`readFileSync` + `scanZstdFrames`） | {@link FrameIndex.ensureFrames} | 100k 条文件 **0.1–1s** |
 * | 单帧解压 + `JSON.parse` | {@link FrameIndex.decodeFrame} | 巨帧 50–110MB ≈ **20ms/MB（1–2.2s）** |
 *
 * 阈值 100ms：比正常路径（一次区间读通常 1–30ms）高一个量级，避免刷屏。
 */
export const SLO_BLOCK_THRESHOLD_MS = 100

/**
 * **索引缓存字节预算**的默认值（160 MB）。
 *
 * ## 为什么必须按字节而不是按条数（上一版的 P0 回归）
 *
 * 一份 `FrameIndex` 实测 ≈ **68 MB**（压缩原文 buffer 65 MB + 48.5k 帧 × 56 B ≈ 2.7 MB）。
 * 把 `maxCachedIndexes` 从 4 提到 8，天花板就从 272 MB 变成 **544 MB** —— 这是
 * 「提高上限换速度」，真机直接翻倍吃内存。
 *
 * 所以现在**条数上限只是防御**（仍是 8），真正的约束是字节预算：
 * 超预算就按 LRU 让位（先丢 buffer 保 frames，再整份淘汰），**pin 的会话最多 2 个**。
 *
 * 可用 `DSH_FIRSTPAINT_INDEX_CACHE_MB` 覆盖（探针/受限机器用）。
 */
export function indexCacheMaxBytes() {
  const mb = Number(process.env.DSH_FIRSTPAINT_INDEX_CACHE_MB)
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb) * 1024 * 1024 : 160 * 1024 * 1024
}

/**
 * 每帧在索引里占的记账字节（`{start,end,lo,hi,count}` + 对象头，实测 ≈56 B）。
 *
 * 只用于**记账**（决定淘汰谁），不参与任何读写逻辑；宁可略高估也不能低估。
 */
const FRAME_ENTRY_BYTES = 56

/** 索引实例号发生器（帧缓存条目的归属令牌；模块级唯一）。 */
let nextIndexInstanceId = 1

/** 帧缓存单索引容量（帧数）：每个索引最多留最近 2 帧。 */
const FRAME_CACHE_SIZE = 2

/** 单帧不入缓存的上限（压缩字节）：>16MB 的帧解出来就扔掉，不占缓存位。 */
const FRAME_CACHE_ENTRY_MAX_BYTES = 16 * 1024 * 1024

/**
 * **帧缓存全局字节预算**的默认值（64 MB）。
 *
 * 帧缓存是**跨所有索引共享**的（模块级 LRU）：上一版把它做成每个 `FrameIndex` 的
 * 字段（2 帧 × 16MB），8 个索引就是 **256MB** 叠加，与索引缓存一起把上界推到 ≈800MB。
 * 现在全局 64MB 封顶，超出按 LRU 让位。`DSH_FIRSTPAINT_FRAME_CACHE_MB` 可覆盖。
 *
 * @returns {number} 字节预算。
 */
export function frameCacheMaxBytes() {
  const mb = Number(process.env.DSH_FIRSTPAINT_FRAME_CACHE_MB)
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb) * 1024 * 1024 : 64 * 1024 * 1024
}

/**
 * 最多 pin 几份索引（最近被读过的会话）。
 *
 * 2 的理由：GUI 通常只有「当前会话 + 一个刚切走的会话」在活跃；再多就不该挤占
 * 字节预算了。pin 的索引**不参与**按字节淘汰（宁可短暂超预算），因为它们被丢掉的
 * 代价是下一次读付 0.1–1s 重建。
 */
const MAX_PINNED_INDEXES = 2

/**
 * 同步阻塞的**模块级累积**（由 `gc-watch` / 汇总行读取）。
 *
 * 每次超过 {@link SLO_BLOCK_THRESHOLD_MS} 的 `ensureFrames` / `decodeFrame` 都记一笔；
 * `syncBlockStats()` 给出总量与分阶段明细，`noteSyncBlock` 是唯一入口（外部也可调用，
 * 用于把别的同步段并进同一份账）。
 */
const syncBlockLedger = {
  count: 0,
  totalMs: 0,
  maxMs: 0,
  /** @type {Record<string, { count: number, totalMs: number, maxMs: number }>} */
  byStage: {},
  /** @type {{ stage: string, ms: number, bytes: number, at: number } | undefined} */
  last: undefined,
}

/**
 * 记录一次**同步阻塞**（≥ {@link SLO_BLOCK_THRESHOLD_MS}）。
 *
 * 只做累加，不打印（打印由调用点决定，因为只有调用点知道上下文 from/to/pinned）。
 * `gc-watch` 之类的汇总方可以定期读 {@link syncBlockStats} 把「这段时间卡在哪」带出来。
 *
 * @param {string} stage - 阶段（`index` / `decode` / 其它）。
 * @param {number} ms - 本次同步耗时（毫秒）。
 * @param {{ bytes?: number }} [info] - 附加信息（字节数）。
 * @returns {void}
 */
export function noteSyncBlock(stage, ms, info = {}) {
  if (!Number.isFinite(ms) || ms < SLO_BLOCK_THRESHOLD_MS) return
  const key = typeof stage === 'string' && stage !== '' ? stage : 'unknown'
  const bucket = syncBlockLedger.byStage[key] ?? { count: 0, totalMs: 0, maxMs: 0 }
  bucket.count += 1
  bucket.totalMs += ms
  if (ms > bucket.maxMs) bucket.maxMs = ms
  syncBlockLedger.byStage[key] = bucket
  syncBlockLedger.count += 1
  syncBlockLedger.totalMs += ms
  if (ms > syncBlockLedger.maxMs) syncBlockLedger.maxMs = ms
  syncBlockLedger.last = {
    stage: key,
    ms,
    bytes: Number.isFinite(info?.bytes) ? info.bytes : -1,
    at: Date.now(),
  }
}

/**
 * 同步阻塞账本快照（给 `gc-watch` / 探针 / 汇总行读）。
 *
 * @returns {{ count: number, totalMs: number, maxMs: number,
 *   byStage: Record<string, { count: number, totalMs: number, maxMs: number }>,
 *   last: { stage: string, ms: number, bytes: number, at: number } | undefined }} 快照。
 */
export function syncBlockStats() {
  const byStage = {}
  for (const [stage, bucket] of Object.entries(syncBlockLedger.byStage)) byStage[stage] = { ...bucket }
  return {
    count: syncBlockLedger.count,
    totalMs: syncBlockLedger.totalMs,
    maxMs: syncBlockLedger.maxMs,
    byStage,
    last: syncBlockLedger.last === undefined ? undefined : { ...syncBlockLedger.last },
  }
}

/**
 * **帧缓存（模块级、全局共享、按字节封顶）**。
 *
 * 条目：`key = instId|rev|size|frameIndex` → `{ instId, rev, size, events, cost }`，
 * `cost` = 解压后明文长度（≈持有的事件对象量级，用来记账）。
 *
 * `Map` 的插入序就是 LRU 序：命中时 `delete` + 重新 `set` 挪到末尾。
 */
const frameCacheStore = new Map()

/** 帧缓存当前总字节（`frameCacheStore` 里所有条目 cost 之和）。 */
let frameCacheBytes = 0

/**
 * 帧缓存账本（模块级：跨索引实例累计，`RANGE` 汇总行直接打印）。
 *
 * `hits` = 命中缓存免掉解压+解析；`misses` = 未命中（含超限跳过）；
 * `skipOversize` = 单帧 >16MB 被**故意**不入缓存；
 * `evictedByBytes` = 因**全局 64MB 预算**被 LRU 淘汰的帧条数。
 */
const frameCacheLedger = {
  hits: 0,
  misses: 0,
  skipOversize: 0,
  evictedByBytes: 0,
  /** C-5（2026-12-14）：单索引标量计数被归零的次数（重建/丢 buffer/释放）。 */
  countRebuilt: 0,
}

/**
 * 把一个索引实例的帧缓存条目全部清掉（索引淘汰/重建/释放时调用）。
 *
 * @param {number} instId - 索引实例号。
 * @returns {void}
 */
function dropFrameCacheOf(instId) {
  const prefix = `${instId}|`
  for (const [key, entry] of frameCacheStore) {
    if (!key.startsWith(prefix)) continue
    frameCacheStore.delete(key)
    frameCacheBytes -= entry.cost
  }
  if (frameCacheBytes < 0) frameCacheBytes = 0
}

/**
 * C-5（2026-12-14）：把某份索引在帧缓存里的**条目计数归零**（重建/丢 buffer/释放时调用）。
 *
 * 只改标量（O(1)），并与 {@link dropFrameCacheOf} 的 Map 清理配对使用；
 * 归零次数进 `frameCacheLedger.countRebuilt`（可观测，防止标量与条面目脱节）。
 *
 * @param {object} index - FrameIndex。
 * @returns {void}
 */
function resetCacheEntryCount(index) {
  if (index === null || typeof index !== 'object' || index.cacheEntryCount === 0) return
  index.cacheEntryCount = 0
  frameCacheLedger.countRebuilt += 1
}

/**
 * C-5（2026-12-14）：`ensureFrames` / `refreshIfGrown` / `ensureBuffer` 三处重建时
 * 的「帧缓存整份作废」统一出口 = 归零标量 + 按 instId 清条目。
 *
 * @param {object} index - FrameIndex。
 * @returns {void}
 */
function resetFrameCacheOf(index) {
  resetCacheEntryCount(index)
  dropFrameCacheOf(index.instId)
}

/**
 * 帧缓存按**全局字节预算**收缩（LRU：最旧的先丢）。
 *
 * @returns {void}
 */
function enforceFrameCacheBudget() {
  const budget = frameCacheMaxBytes()
  let guard = 0
  while (frameCacheBytes > budget && guard < 4096) {
    guard += 1
    const oldest = frameCacheStore.keys().next()
    if (oldest.done === true) break
    const entry = frameCacheStore.get(oldest.value)
    frameCacheStore.delete(oldest.value)
    if (entry !== undefined) {
      frameCacheBytes -= entry.cost
      // C-5：单索引标量计数同步扣减（O(1)，不遍历 Map）。
      if (entry.index !== undefined && entry.index.cacheEntryCount > 0) entry.index.cacheEntryCount -= 1
    }
    frameCacheLedger.evictedByBytes += 1
  }
  if (frameCacheBytes < 0) frameCacheBytes = 0
}

/**
 * 帧索引缓存账本（模块级：`RANGE` 汇总行直接打印，跨实例累计）。
 *
 * - `rebuilds`：**真正重建**帧索引的次数（`readFileSync` + `scanZstdFrames`）——
 *   真机 >1s 的同步阻塞来源。
 * - `cacheHits`：`indexOf()` 命中已缓存索引（且文件大小未变）的次数。
 * - `evictions`：因**条数上限**淘汰的次数（仅作防御；字节预算是主约束）。
 * - `evictedByBytes`：因**字节预算**整份淘汰的次数。
 * - `bufferDropped`：因字节预算**只丢 buffer 保 frames** 的次数（下次读要重读文件）。
 * - `bufferReloads`：丢过 buffer 的索引被再次读到时重读文件的次数（= 速度代价）。
 */
/**
 * C-2（2026-12-14）：帧表提前停止的**模块级分因账本**（跨实例），由 `RANGE-INDEX-TRUNCATED`
 * 与 `rangeReaderBudgetStats().rangeTruncatedBy` 带出。torn tail 属追加中的正常形态，
 * 其余四项（bad-magic / reserved-descriptor-bits / reserved-block-type / short-frame-header）
 * 是结构损坏 —— 必须与 torn tail 可区分。
 * @type {{ 'torn-tail': number, 'bad-magic': number, 'reserved-descriptor-bits': number, 'reserved-block-type': number, 'short-frame-header': number }}
 */
const frameTruncateBy = {
  'torn-tail': 0,
  'bad-magic': 0,
  'reserved-descriptor-bits': 0,
  'reserved-block-type': 0,
  'short-frame-header': 0,
}

const indexLedger = {
  rebuilds: 0,
  cacheHits: 0,
  evictions: 0,
  evictedByBytes: 0,
  bufferDropped: 0,
  bufferReloads: 0,
}

// ==================== 全局预算账本（Round 11 E#3：跨 reader 实例） ====================
//
// ## 为什么预算必须是模块级（真机 OOM 风险）
//
// 上一版把「160MB 索引预算」算在 `createRangeReader` 的**闭包**里 ⇒ **每个实例各
// 160MB**。树里有 4 个实例（`index.js` 共享 8 条、`surface-body`/`write-guard`/
// `query-fast` 各 1 条）：
//
//     单会话 ≈ 共享 pin 2×68MB + 3×68MB ≈ 340MB；3 个大会话 ≈ 1GB
//
// 叠加宿主常驻后逼近 4,192MB 堆上限 —— 第 4 个大会话就 OOM。
//
// 现在**所有实例共用一个账本**：`globalBudget.registry` 里是所有实例缓存中的索引，
// 按模块级 `useTick`（最近使用）跨实例淘汰，`indexCacheMaxBytes()` 是**全局**上限。

/**
 * 全局预算账本（**模块级、所有 reader 实例共享**）。
 *
 * - `registry`：`FrameIndex → { ownerCache, instanceName, sessionId }`。凡是进了某个
 *   实例缓存的索引都必须在这里登记，淘汰/释放时同步摘除（否则账目会漂）。
 * - `instances`：实例名 → 该实例的缓存 Map（供 {@link rangeReaderBudgetStats} 核账）。
 * - `useTick`：单调递增的使用序号（LRU 依据；`Date.now()` 在同毫秒内会并列）。
 * - `pinnedIds`：**全局**最多 2 个活跃会话 id（跨实例）：可丢 buffer，但**不被整份淘汰**。
 * - `instanceSeq`：自建实例的默认命名序号。
 */
const globalBudget = {
  /** @type {Map<FrameIndex, { ownerCache: Map<string, FrameIndex>, instanceName: string, sessionId: string }>} */
  registry: new Map(),
  /** @type {Map<string, { name: string, cache: Map<string, FrameIndex>, limit: number, uncached: boolean }>} */
  instances: new Map(),
  useTick: 0,
  /** @type {Set<string>} */
  pinnedIds: new Set(),
  instanceSeq: 0,
  /** 跨实例整份淘汰次数。 */
  evictions: 0,
}

/** 全局索引记账字节（所有实例缓存中的 index.bytes 之和）。 @returns {number} */
export function globalIndexBytes() {
  let total = 0
  for (const index of globalBudget.registry.keys()) total += index.bytes
  return total
}

/**
 * 全局账本里 **pin 的索引** 的记账字节（它们豁免整份淘汰，但仍可丢 buffer）。
 *
 * @returns {number} 字节数。
 */
export function globalPinnedBytes() {
  let total = 0
  for (const [index, entry] of globalBudget.registry) {
    if (globalBudget.pinnedIds.has(entry.sessionId)) total += index.bytes
  }
  return total
}

/**
 * 把一份索引登记进全局账本（它刚被放进某个实例的缓存）。
 *
 * @param {FrameIndex} index - 索引。
 * @param {Map<string, FrameIndex>} ownerCache - 所属实例缓存。
 * @param {string} instanceName - 实例名。
 * @param {string} sessionId - 会话 id。
 * @returns {void}
 */
function registerGlobalIndex(index, ownerCache, instanceName, sessionId) {
  globalBudget.registry.set(index, { ownerCache, instanceName, sessionId })
}

/**
 * 从全局账本摘掉一份索引（从缓存删除 / 释放时调用）。
 *
 * @param {FrameIndex} index - 索引。
 * @returns {void}
 */
function unregisterGlobalIndex(index) {
  globalBudget.registry.delete(index)
}

/**
 * 标记一次使用（跨实例 LRU 依据）。
 *
 * @param {FrameIndex} index - 索引。
 * @returns {void}
 */
function touchGlobalIndex(index) {
  globalBudget.useTick += 1
  index.lastUseTick = globalBudget.useTick
}

/**
 * 全局预算执行：**跨所有 reader 实例**把索引总字节压到 {@link indexCacheMaxBytes}。
 *
 * 两级让位（与单实例版本同策略，只是范围变成全局）：
 *   1. 全局最旧的、**持有 buffer** 的索引 → 只丢 buffer 保 frames（**pin 也允许**：
 *      pin 只豁免"整份淘汰"，不豁免"丢 buffer"）；
 *   2. 还超预算 → 整份淘汰全局最旧的非 pin 索引（从它的 owner 缓存里删掉并释放）。
 *
 * @returns {void}
 */
function enforceGlobalIndexBudget() {
  const budget = indexCacheMaxBytes()
  let guard = 0
  while (globalIndexBytes() > budget && guard < 2048) {
    guard += 1
    // ① 丢 buffer（含 pin）：挑全局最旧且仍持有 buffer 的索引。
    let oldestBuffer
    for (const index of globalBudget.registry.keys()) {
      if (index.buffer === undefined) continue
      if (oldestBuffer === undefined || index.lastUseTick < oldestBuffer.lastUseTick) oldestBuffer = index
    }
    if (oldestBuffer !== undefined) {
      if (oldestBuffer.dropBuffer()) indexLedger.bufferDropped += 1
      continue
    }
    // ② 整份淘汰：全局最旧的非 pin。
    let oldest
    let oldestEntry
    for (const [index, entry] of globalBudget.registry) {
      if (globalBudget.pinnedIds.has(entry.sessionId)) continue
      if (oldest === undefined || index.lastUseTick < oldest.lastUseTick) {
        oldest = index
        oldestEntry = entry
      }
    }
    if (oldest === undefined) break // 只剩 pin：宁可超预算也不丢活跃会话
    unregisterGlobalIndex(oldest)
    if (oldestEntry !== undefined) oldestEntry.ownerCache.delete(oldestEntry.sessionId)
    releaseIndexGlobal(oldest, 'enforceGlobalIndexBudget')
    globalBudget.evictions += 1
    indexLedger.evictedByBytes += 1
  }
}

/**
 * 全局版释放（`releaseIndex` 需要读实例闭包里的 `stats`，这里给模块级淘汰用）。
 *
 * @param {FrameIndex} index - 索引。
 * @param {string} at - 调用点。
 * @returns {void}
 */
function releaseIndexGlobal(index, at) {
  try {
    index.release()
  } catch (error) {
    indexLedger.releaseFailGlobal = (indexLedger.releaseFailGlobal ?? 0) + 1
    // 释放失败不改变正确性，但必须留痕（由 `rangeReaderBudgetStats().releaseFail` 带出）。
    indexLedger.lastReleaseFail = `${at}: ${String(error)}`
  }
}

/**
 * 跨实例预算快照（供 `WINDOW` 汇总行 / 探针核账）。
 *
 * @returns {{ globalBytes: number, indexBudget: number, indexCount: number,
 *   frameCacheBytes: number, frameCacheBudget: number, evictions: number,
 *   pinned: string[], releaseFail: number,
 *   perInstance: { name: string, bytes: number, indexes: number, bufferBytes: number, limit: number, uncached: boolean }[] }} 快照。
 */
export function rangeReaderBudgetStats() {
  const perInstance = []
  for (const inst of globalBudget.instances.values()) {
    let bytes = 0
    let bufferBytes = 0
    for (const index of inst.cache.values()) {
      bytes += index.bytes
      if (index.buffer !== undefined) bufferBytes += index.buffer.length
    }
    perInstance.push({
      name: inst.name,
      bytes,
      indexes: inst.cache.size,
      bufferBytes,
      limit: inst.limit,
      uncached: inst.uncached,
    })
  }
  perInstance.sort((a, b) => b.bytes - a.bytes)
  return {
    globalBytes: globalIndexBytes(),
    indexBudget: indexCacheMaxBytes(),
    indexCount: globalBudget.registry.size,
    frameCacheBytes,
    frameCacheBudget: frameCacheMaxBytes(),
    evictions: globalBudget.evictions,
    // C-2：帧表提前停止的分因计数（供 WINDOW 汇总行 / 探针核账）。
    rangeTruncatedBy: { ...frameTruncateBy },
    pinned: [...globalBudget.pinnedIds],
    releaseFail: indexLedger.releaseFailGlobal ?? 0,
    perInstance,
  }
}

/**
 * 区间读取失败时抛出的错误。
 *
 * ## 为什么是「抛错」而不是「返回 undefined 让调用方兜底」（用户硬规则）
 *
 * 区间读是数据正确性的最后一道关口：
 *
 * | 旧结局 | 后果 |
 * |---|---|
 * | 返回**短数组** | 消费方按下标对应 seq（`events[seq - from]`）→ seq X 显示 X+1 的内容，且该区间之后不再重读 → **错位永久化** |
 * | 返回 `undefined` | 上层「降级后继续用不完整数据」：这段历史静默消失 / 写盘被拒而界面无原因 |
 *
 * 所以这里只有两种结局：**要么**返回恰好覆盖 `[from, to)` 的数组，**要么**抛
 * 本错误（带位置与原因）。任何「坏帧 / 条数不足 / seq 不连续 / 解码异常」都走后者。
 *
 * 消息格式固定字段顺序，便于 grep 与日志解析：
 *
 *     range-reader: <原因> (id=… from=… to=… got=… want=… frame=… size=…)
 */
export class RangeReadError extends Error {
  /**
   * @param {string} reason - 失败原因（人话，含具体位置）。
   * @param {object} [ctx] - 位置信息。
   * @param {string | undefined} [ctx.id] - 会话 id（外层补）。
   * @param {number | undefined} [ctx.from] - 请求起点 seq。
   * @param {number | undefined} [ctx.to] - 请求终点 seq（不含）。
   * @param {number | undefined} [ctx.got] - 实际拿到的条数。
   * @param {number | undefined} [ctx.want] - 应有条数。
   * @param {number | undefined} [ctx.frame] - 出错帧下标。
   * @param {number | undefined} [ctx.size] - 文件字节数。
   * @param {unknown} [ctx.cause] - 原始错误。
   */
  constructor(reason, ctx = {}) {
    const fields = []
    if (ctx.id !== undefined) fields.push(`id=${ctx.id}`)
    if (ctx.from !== undefined) fields.push(`from=${ctx.from}`)
    if (ctx.to !== undefined) fields.push(`to=${ctx.to}`)
    if (ctx.got !== undefined) fields.push(`got=${ctx.got}`)
    if (ctx.want !== undefined) fields.push(`want=${ctx.want}`)
    if (ctx.frame !== undefined) fields.push(`frame=${ctx.frame}`)
    if (ctx.size !== undefined) fields.push(`size=${ctx.size}`)
    super(`range-reader: ${reason}${fields.length > 0 ? ` (${fields.join(' ')})` : ''}`)
    this.name = 'RangeReadError'
    /** 失败原因（不含字段串）。 @type {string} */
    this.reason = reason
    /** 位置信息。 @type {object} */
    this.ctx = ctx
    if (ctx.cause !== undefined) this.cause = ctx.cause
  }
}

/**
 * 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法）。
 *
 * 不能靠「扫魔数 + 逐个试解压」——压缩数据里的假魔数会导致
 * O(n × candidates)，实测 65 MB 文件要 10~15 秒。这里按 RFC 8878
 * 逐帧解析帧头与块序列，纯 O(n) 偏移计算。
 *
 * @param {Buffer} buffer - 整个文件内容。
 * @returns {{ start: number, end: number }[]} 完整帧的字节区间。
 */
export function scanZstdFrames(buffer) {
  return scanZstdFramesDetailed(buffer).frames
}

const SCAN_DETAIL = Object.freeze({
  NONE: '',
  TORN_TAIL: 'torn-tail',
  BAD_MAGIC: 'bad-magic',
  RESERVED_DESCRIPTOR: 'reserved-descriptor-bits',
  RESERVED_BLOCK_TYPE: 'reserved-block-type',
  SHORT_HEADER: 'short-frame-header',
})

/**
 * C-2（2026-12-14）：与 {@link scanZstdFrames} 同算法，但把「帧表为何提前停止」**带出来**。
 *
 * 为什么不是另一份实现：本函数就是它的唯一实现，`scanZstdFrames` 只是取 `.frames`。
 * 为什么 break 而不是抛（用户红线「torn tail 是追加中的正常形态」）：
 *   - `torn-tail`：文件正在追加，最后一个帧还没写完 —— **正常**；
 *   - `bad-magic` / `reserved-descriptor-bits` / `reserved-block-type` / `short-frame-header`
 *     —— **结构损坏**，与 torn tail 必须可区分（否则 `RANGE-INDEX-TRUNCATED` 无法归因）。
 *
 * @param {Buffer} buffer - 整个文件内容。
 * @returns {{ frames: { start: number, end: number }[], detail: string, trailingBytes: number }} 帧表 + 停止原因 + 停止处剩余字节。
 */
export function scanZstdFramesDetailed(buffer) {
  const frames = []
  let offset = 0
  let detail = SCAN_DETAIL.NONE
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) { detail = SCAN_DETAIL.TORN_TAIL; break }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) { detail = SCAN_DETAIL.BAD_MAGIC; break }
    offset += 4
    if (offset === buffer.length) { detail = SCAN_DETAIL.TORN_TAIL; break }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    // 保留描述符位（bit3/4）：结构损坏，与 torn tail 区分（C-2）
    if ((descriptor & 0x18) !== 0) { detail = SCAN_DETAIL.RESERVED_DESCRIPTOR; break }
    if (buffer.length - offset < remainingHeaderBytes) { detail = SCAN_DETAIL.SHORT_HEADER; break }
    offset += remainingHeaderBytes
    let complete = true
    for (;;) {
      if (buffer.length - offset < 3) { detail = 'torn-tail'; complete = false; break }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      // C-2（2026-12-14）：保留块类型 = **结构损坏**，与 torn tail 区分开记账
      // （不改 break 行为：见 {@link scanZstdFrames} 头注释；区分靠返回值 `detail`）。
      if (blockType === 3) { detail = 'reserved-block-type'; complete = false; break }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) { detail = 'torn-tail'; complete = false; break }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!complete) break
    if (checksum) {
      if (buffer.length - offset < 4) { detail = 'torn-tail'; break }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  const lastEnd = frames.length === 0 ? 0 : frames[frames.length - 1].end
  return { frames, detail, trailingBytes: buffer.length - lastEnd }
}

/**
 * 帧索引：把 zstd 帧映射到 seq 区间。
 *
 * ## 为什么用 checkpoint 而不是逐帧索引
 *
 * 逐帧解压取 seq 要 7,917 ms（46,125 帧），比全量回盘（6,093 ms）还慢。
 * 实测 seq 与帧下标近似线性（seq ≈ 1.96 × frame），但残差 3,605 条 = 1,752 帧，
 * 纯插值不够。
 *
 * 所以采用 **checkpoint 稀疏索引**：每 {@link CHECKPOINT_STRIDE} 帧解压一次
 * 取 seq，记录成锚点。定位时：
 *   1. 二分锚点，确定目标 seq 落在哪两个锚点之间
 *   2. 从较近的锚点开始线性扫描解压，直到覆盖目标区间
 *
 * 索引成本降到逐帧的 1/500（约 16 ms），而区间读取的额外扫描最多
 * {@link CHECKPOINT_STRIDE} 帧（实测约 60 ms）。
 */
/**
 * C-2（2026-12-14）：把 {@link scanZstdFramesDetailed} 的结果装进索引，并记下**停止原因**。
 *
 * 早先 `trailingBytes > 0` 只有「有残留」这一个信息，torn tail（追加中，正常）与
 * 坏帧头/保留位/保留块类型（结构损坏）**同形**。现在 `index.scanDetail` 区分五种，
 * 由 `RANGE-INDEX-TRUNCATED` 行与 `rangeReaderBudgetStats` 带出。
 *
 * @param {FrameIndex} index - 帧索引。
 * @param {{ frames: { start: number, end: number }[], detail: string, trailingBytes: number }} scanned - 扫描结果。
 * @returns {{ start: number, end: number }[]} 帧表（同时写回 index 的字段）。
 */
function assignScan(index, scanned) {
  index.scanDetail = scanned.detail
  index.trailingBytes = scanned.trailingBytes
  // C-2：建索引/重建时即记账（与读时的读侧计数互补；读侧统计「多少次读受此影响」）。
  if (scanned.detail !== '' && Object.prototype.hasOwnProperty.call(frameTruncateBy, scanned.detail)) {
    frameTruncateBy[scanned.detail] += 1
  }
  return scanned.frames
}

/**
 * 宿主 v2+ 日志把 `sourceEventSeqs` 压成 `[[start, end], ...]` 区间；本读面直接
 * `JSON.parse` 帧行，必须在交付前恢复成宿主 `Session` 需要的密集整数数组。
 * 只改该字段，不改其它信封字段。
 * @param {object} event - 刚解析出的单条 JSON 对象（原地规范）。
 * @returns {object} 同一个 event 对象。
 */
function normalizeSourceEventSeqs(event) {
  if (event === null || typeof event !== 'object' || event.sourceEventSeqs === undefined) return event
  const value = event.sourceEventSeqs
  if (!Array.isArray(value)) return event
  const maxEntries = event.seq
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) return event
  const output = []
  let hasRange = false
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      if (!Number.isSafeInteger(entry) || entry < 0) return event
      output.push(entry)
      continue
    }
    if (entry.length !== 2) return event
    const start = entry[0]
    const end = entry[1]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) return event
    if (start > end || end >= maxEntries || end - start + 1 > maxEntries - output.length) return event
    for (let current = start; current <= end; current += 1) output.push(current)
    hasRange = true
  }
  const seen = new Set()
  for (const source of output) {
    if (!Number.isSafeInteger(source) || source < 0 || source >= maxEntries || seen.has(source)) return event
    seen.add(source)
  }
  if (hasRange && output.some((source, index) => index > 0 && source <= output[index - 1])) return event
  event.sourceEventSeqs = output
  return event
}

/** 读取当前文件的版本戳（size + mtime/ctime + 文件标识）；只用于缓存失效判定。 */
function fileStampOf(stat) {
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    dev: stat.dev,
    birthtimeMs: stat.birthtimeMs,
  }
}

/** 两个版本戳是否完全一致；缺少旧戳时按“已变化”处理（宁可重建，不交旧数据）。 */
function sameFileStamp(left, right) {
  return left !== undefined && right !== undefined
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.ino === right.ino
    && left.dev === right.dev
    && left.birthtimeMs === right.birthtimeMs
}

class FrameIndex {
  /**
   * @param {string} path - 会话日志文件路径。
   * @param {{ id?: string, diag?: (line: string) => void }} [options] - 可观测性参数（**只影响日志**）。
   */
  constructor(path, options = {}) {
    this.path = path
    /** 会话 id（仅用于 `RANGE-INDEX-BUILD` 归因）。 @type {string} */
    this.id = typeof options.id === 'string' ? options.id : ''
    /** 诊断出口（由 `createRangeReader` 注入；未注入则不打建索引日志）。 @type {((line: string) => void) | undefined} */
    this.diag = typeof options.diag === 'function' ? options.diag : undefined
    /** `RANGE-INDEX-BUILD` 只打一次的闸门（缓存命中/重建都不打）。 @type {boolean} */
    this.indexBuildReported = false
    /** @type {Buffer | undefined} */
    this.buffer = undefined
    /** @type {{ start: number, end: number }[]} */
    this.frames = []
    /** @type {{ frame: number, seq: number }[]} checkpoint 锚点（frame 升序、seq 升序）。 */
    this.checkpoints = []
    /** @type {number | undefined} */
    this.eventCount = undefined
    /**
     * 磁盘上可确证的「最后一个事件之后一位」（= 该 seq + 1）。
     *
     * 这是**收窄请求区间**的唯一依据：调用方（`windowed-log`）的区间来自内存
     * `session.log`，而磁盘可能还没 flush 到那一条；越过它的请求不是错误，
     * 只是磁盘上还没有 —— 按本值收窄后读磁盘真正存在的那段。
     *
     * @type {number}
     */
    this.availableEnd = 0
    /**
     * 文件末尾存在**解不开的帧**。
     *
     * 为真时「开放上界」请求（`to > availableEnd`）无法证明已读完 → 抛错，
     * 不许静默截断（那等于把坏帧之后的未知事件当成不存在）。
     *
     * @type {boolean}
     */
    this.tailCorrupt = false
    /** 末尾坏区起点（最小的坏帧下标）；无坏帧时 -1。 @type {number} */
    this.tailCorruptFrame = -1
    /**
     * 建索引时**最后一个完整帧之后仍有字节**的字节数。
     *
     * `scanZstdFrames` 遇到不完整/坏头的帧只会 `break`（它必须这样：torn tail 是
     * 追加中的正常形态），于是「帧表被提前截断」这件事在返回值里看不出来 ——
     * 之后的 `availableEnd` 只会变小，越界请求被**静默收窄**。
     *
     * 这不改变收窄的语义（收窄本身是文档化契约），但**不许静默**：
     * 该值 > 0 时 `readRange` 会打 `RANGE-INDEX-TRUNCATED` 并计入聚合出口，
     * 让「拿到一半」有据可查。
     *
     * @type {number}
     */
    this.trailingBytes = 0
    /** C-2：帧表提前停止的原因（`''` = 扫到文件末尾；其余见 `SCAN_DETAIL`）。 @type {string} */
    this.scanDetail = ''
    /** @type {number} */
    this.builtAt = 0
    /** @type {number} */
    this.indexCostMs = 0
    /**
     * 建立索引时的文件字节数。
     *
     * 用于缓存失效判定：会话在运行中持续追加，文件变大后旧索引不再覆盖新事件。
     * `-1` 表示尚未建立（懒建索引，首帧边界还没算出来）。
     *
     * @type {number}
     */
    this.sizeAt = -1
    /** 建索引时的文件版本戳（同尺寸新文件替换/改 mtime 时用来判定缓存失效）。 */
    this.fileStamp = undefined
    /**
     * 最近一次 `ensureFrames()` / `refreshIfGrown()` **重建索引**的耗时与字节数。
     *
     * 这是真机 `STALL` 里找不到的那段（`readFileSync` + `scanZstdFrames`）：它在
     * `readRange` 的 `startedAt` 之前，过去既不计入 `RANGE cost=` 也没有日志。
     * 调用方（`readRange` 包装）在每次读之前清零，读完后按
     * {@link SLO_BLOCK_THRESHOLD_MS} 打 `SLO-BLOCK-RANGE stage=index`。
     *
     * @type {number}
     */
    this.lastEnsureMs = 0
    /** 重建时读入的字节数（SLO 行的 `bytes=`）。 @type {number} */
    this.lastEnsureBytes = 0
    /** 最近一次 decodeFrame 的耗时（毫秒）。 @type {number} */
    this.lastDecodeMs = 0
    /** 跨实例 LRU 的使用序号（由 {@link touchGlobalIndex} 维护）。 @type {number} */
    this.lastUseTick = 0
    /**
     * 本索引是否**不缓存**（`maxCachedIndexes <= 1` 的兜底实例：现建现用，
     * `readRange` 的 finally 会释放它）。
     *
     * @type {boolean}
     */
    this.uncached = false
    /** 最近一次 `decodeFrame()` 的帧字节数（SLO 行的 `bytes=`）。 @type {number} */
    this.lastDecodeBytes = 0
    /**
     * **帧缓存（全局共享）的归属令牌**：本实例的唯一号。
     *
     * 帧条目存在模块级 {@link frameCacheStore} 里，键带 `instId`；索引被淘汰/重建时
     * 用 `dropFrameCacheOf(instId)` 一次性清掉本实例的条目（全局预算不会漏账）。
     *
     * @type {number}
     */
    this.instId = nextIndexInstanceId
    nextIndexInstanceId += 1
    /**
     * 本索引的**记账字节**（buffer 实际字节 + 帧表估算字节）。
     *
     * 索引缓存的淘汰依据是它：超 {@link indexCacheMaxBytes} 就按 LRU 让位。
     * `buffer` 被丢之后这里只剩帧表字节（{@link framesBytes}）。
     *
     * @type {number}
     */
    this.bytes = 0
    /** 帧表估算字节（`frames.length × 56`）。 @type {number} */
    this.framesBytes = 0
    /**
     * C-5（2026-12-14）：本索引在**全局帧缓存**里的条目数（**标量**，替代「遍历全表数自己」）。
     * 入缓存 +1、被淘汰 −1、重建/丢 buffer/释放时由 {@link resetCacheEntryCount} 归零。
     * @type {number}
     */
    this.cacheEntryCount = 0
  }

  /**
   * 重算本索引的记账字节（buffer 实际字节 + 帧表估算字节）。
   *
   * `framesBytes` 是**上界估算**（每帧 56B：5 个数字字段 + 对象头，实测偏保守），
   * 宁高估不低估：低估会让缓存超出预算。
   *
   * @returns {number} 记账字节。
   */
  recountBytes() {
    this.framesBytes = this.frames.length * FRAME_ENTRY_BYTES
    this.bytes = (this.buffer === undefined ? 0 : this.buffer.length) + this.framesBytes
    return this.bytes
  }

  /**
   * 只丢掉压缩原文 buffer、**保留帧表/checkpoint**（字节预算淘汰的第一步）。
   *
   * ## 为什么允许丢 buffer
   *
   * buffer 是索引里最贵的一块（100k 条会话 ≈ 65MB），而帧表只有 2.7MB。丢掉 buffer
   * 后：帧表/锚点仍然可用（`framesFor`/`checkpointFor` 不需要字节），只有真正
   * `decodeFrame` 时才需要重读文件 —— 代价是下一次读多一次 `readFileSync`（SLO 会记到
   * `stage=index`/`bufferReloads` 上，不静默）。
   *
   * @returns {boolean} 是否真的丢了（本来就是空的返回 false）。
   */
  dropBuffer() {
    if (this.buffer === undefined) return false
    this.buffer = undefined
    // 缓冲区内容变了：帧缓存的版本令牌依赖 builtAt/sizeAt，这里显式清掉本实例条目，
    // 避免"buffer 丢了但缓存里还留着旧帧"这种半状态。
    // C-5：先归零标量，再删条目（顺序不能反）。
    resetCacheEntryCount(this)
    dropFrameCacheOf(this.instId)
    this.recountBytes()
    return true
  }

  /**
   * 取压缩原文 buffer；被 {@link dropBuffer} 丢掉过就重读一次。
   *
   * 文件可能在丢掉 buffer 之后又增长/被替换：重读后**校验尺寸**，不一致就走重建
   * （与 `refreshIfGrown` 同一套原子替换），保证帧表与字节永远对得上。
   *
   * @returns {Buffer} 文件字节。
   * @throws {RangeReadError} 重读失败（非 ENOENT）或文件已被替换。
   */
  ensureBuffer() {
    if (this.buffer !== undefined) return this.buffer
    const rereadStartedAt = Date.now()
    let raw
    try {
      raw = readFileSync(fsPath(this.path))
    } catch (error) {
      if (isFileMissing(error)) {
        const missing = new Error(`会话文件不存在: ${this.path}`)
        missing.dshFileMissing = true
        throw missing //#FSP:0A608
      }
      throw new RangeReadError( //#FSP:0A631
        `${RANGE_CODE.REREAD} 丢弃 buffer 后重读失败（非 ENOENT）`
        + ` at=range-reader.js:FrameIndex.ensureBuffer path=${this.path}: ${String(error)}`,
        { size: this.sizeAt, cause: error },
      )
    }
    let stamp
    try { stamp = fileStampOf(statSync(fsPath(this.path))) } catch { stamp = undefined }
    if (raw.length !== this.sizeAt || !sameFileStamp(this.fileStamp, stamp)) {
      // 文件被追加/替换（包括同尺寸换文件/改 mtime）：帧表作废，整份重建。
      this.buffer = raw
      this.frames = assignScan(this, scanZstdFramesDetailed(raw))
      this.trailingBytes = raw.length - (this.frames.length === 0 ? 0 : this.frames.at(-1).end)
      this.checkpoints = []
      this.eventCount = undefined
      this.availableEnd = 0
      this.tailCorrupt = false
      this.tailCorruptFrame = -1
      this.sizeAt = raw.length
      this.fileStamp = stamp
      this.builtAt = Date.now()
      // C-5：先归零标量，再删条目（顺序不能反）。
      resetCacheEntryCount(this)
      dropFrameCacheOf(this.instId)
      this.recountBytes()
      this.lastEnsureMs = Date.now() - rereadStartedAt
      this.lastEnsureBytes = raw.length
      indexLedger.rebuilds += 1
      return this.buffer
    }
    this.buffer = raw
    if (stamp !== undefined) this.fileStamp = stamp
    this.recountBytes()
    indexLedger.bufferReloads += 1
    return this.buffer
  }

  /**
   * 打一行 `RANGE-INDEX-BUILD`（**只打一次**：缓存命中不建索引、重建走 `RANGE-REINDEX`）。
   *
   * `ms` 从 `ensureFrames()` 入口算起 —— 含 `readFileSync` + `scanZstdFrames`
   * + 帧表/尾部字节装配的**全过程**。这正是真机 `STALL` 里找不到的那一段：
   * 它在 `readRange` 的 `startedAt` 之前，过去既不计入 `RANGE cost=` 也没有日志。
   *
   * @param {number} startedAt - `ensureFrames()` 入口的 `Date.now()`。
   * @returns {void}
   */
  reportIndexBuild(startedAt) {
    if (this.indexBuildReported === true) return
    this.indexBuildReported = true
    if (this.diag === undefined) return
    this.diag( //#FSP:0AEA4
      `RANGE-INDEX-BUILD id=${this.id === '' ? 'unknown' : shortId(this.id)}`
      + ` ms=${Date.now() - startedAt} frames=${this.frames.length} size=${this.sizeAt}`,
    )
  }

  /** 确保帧边界与 checkpoint 已建。 */
  ensureFrames() {
    if (this.frames.length > 0) return
    const startedAt = Date.now()
    let raw
    try {
      // Windows 长路径：>240 字符必须走 `\\?\`（见 {@link fsPath}），否则 ENOENT。
      raw = readFileSync(fsPath(this.path))
    } catch (error) {
      // 文件此刻不存在/被移走（宿主在迁移 workspace、或会话刚被清理）：
      // 这是**显式缺失**（与 `RANGE-MISS` 同类），不是「读到了半截数据」。
      // 交给外层失效缓存后按 `RANGE-MISS` 处理（下次会重新定位到新路径），
      // 绝不能当成「内部异常」抛给调用方。
      if (isFileMissing(error)) {
        const missing = new Error(`会话文件不存在: ${this.path}`)
        // 唯一一条「显式缺失」信道：外层（`readRange` 包装）据此失效缓存并返回
        // `undefined`（`test.mjs` 用例 9 的迁移/负缓存断言依赖它）。
        missing.dshFileMissing = true
        throw missing //#FSP:0B377
      }
      // 读不了 ≠ 不存在：权限/IO/句柄错误原样抛，由外层包成 `SFP-RANGE-INTERNAL`。
      throw error //#FSP:0B40D
    }
    this.buffer = raw
    this.frames = assignScan(this, scanZstdFramesDetailed(this.buffer))
    this.trailingBytes = this.buffer.length - (this.frames.length === 0 ? 0 : this.frames.at(-1).end)
    this.sizeAt = this.buffer.length
    try { this.fileStamp = fileStampOf(statSync(fsPath(this.path))) } catch { this.fileStamp = undefined }
    this.builtAt = Date.now()
    // 索引重建 = 真机 >1s 的同步阻塞之一：记耗时/字节，交给 readRange 包装打 SLO 行。
    this.lastEnsureMs = this.builtAt - startedAt
    this.lastEnsureBytes = this.buffer.length
    // 帧表变了：本实例的帧缓存条目全部作废（全局预算同步扣账）。
    // C-5：先归零标量，再删条目（顺序不能反）。
    resetCacheEntryCount(this)
    dropFrameCacheOf(this.instId)
    this.recountBytes()
    indexLedger.rebuilds += 1
    this.reportIndexBuild(startedAt)
  }

  /**
   * 若文件自建索引后变大了，就地重建索引。
   *
   * ## 为什么必须在 readRange 内部做（线上事故）
   *
   * 索引失效原先只在 `indexOf()`（区间读取器的入口）里检查。但活跃会话
   * 一直在追加：`Session.append` 把新事件写进内存后立刻落盘，而窗口化的
   * 会话里这些新 seq **不在 `Session.log`**（被清成 undefined 了吗？不是——
   * 新 seq 在尾部窗内，但 `eventAt` 对它们的读取路径仍可能走到空洞兜底）。
   *
   * 实际故障：窗口化开启后 51 次
   *
   *     RANGE-EMPTY id=a84d0598 [46250,46252) 请求 2 条却读到 0 条
   *
   * 该会话正在追加，索引停留在 46236 条（`WINDOW apply total=46236`），
   * 而请求的是 46250 —— 超出索引覆盖范围，`readRange` 从锚点往后走到底
   * 也没有那些帧，静默返回空数组。于是空洞读失败（`fail=12`）、上翻窗永远
   * 补不上，堆从 1,135 MB 一路涨到 2,090 MB。
   *
   * @returns {boolean} 是否重建过。
   * @throws {RangeReadError} `SFP-RANGE-STAT` / `SFP-RANGE-REREAD`：stat 或重读失败
   *   且**不是** ENOENT —— 此时绝不能假装「文件没变大」而继续用旧索引。
   */
  refreshIfGrown() {
    let stat
    try {
      stat = statSync(fsPath(this.path))
    } catch (error) {
      // 文件消失（迁移/清理）属**显式缺失**：返回 false，后续 `ensureFrames`
      // 会抛 `dshFileMissing`，外层转 `RANGE-MISS`。
      if (isFileMissing(error)) return false
      // 其它 stat 失败（EACCES / EIO / 句柄耗尽）**不是**「没变大」：
      // 用旧索引继续读会定位到错区间（线上 `RANGE-EMPTY` 事故同源）。
      throw new RangeReadError( //#FSP:0BEA3
        `${RANGE_CODE.STAT} 无法 stat 会话文件（非 ENOENT，不能当成「文件没变」）`
        + ` at=range-reader.js:FrameIndex.refreshIfGrown path=${this.path}: ${String(error)}`,
        { size: this.sizeAt, cause: error },
      )
    }
    if (this.sizeAt < 0) return false
    const size = stat.size
    const stamp = fileStampOf(stat)
    const stampChanged = !sameFileStamp(this.fileStamp, stamp)
    if (size === this.sizeAt && !stampChanged) return false
    // 大小变小且版本戳一致：不是追加；其它变化（尤其同尺寸替换）必须重建。
    if (size < this.sizeAt && !stampChanged) return false
    // 重读 + 重扫先落到局部变量，全部成功后再原子替换：避免「新 buffer + 旧 frames」
    // 这种半更新状态（旧实现先赋 `this.buffer` 再扫，扫失败会留下不一致）。
    const rereadStartedAt = Date.now()
    let buffer
    let frames
    try {
      buffer = readFileSync(fsPath(this.path))
      frames = assignScan(this, scanZstdFramesDetailed(buffer))
    } catch (error) {
      if (isFileMissing(error)) return false
      throw new RangeReadError( //#FSP:0C335
        `${RANGE_CODE.REREAD} 文件已变大但重读/重扫失败（非 ENOENT）`
        + ` at=range-reader.js:FrameIndex.refreshIfGrown path=${this.path}: ${String(error)}`,
        { size, cause: error },
      )
    }
    this.buffer = buffer
    this.frames = frames
    this.trailingBytes = buffer.length - (frames.length === 0 ? 0 : frames.at(-1).end)
    this.checkpoints = []
    this.eventCount = undefined
    this.availableEnd = 0
    this.tailCorrupt = false
    this.tailCorruptFrame = -1
    this.sizeAt = buffer.length
    this.fileStamp = stamp
    this.builtAt = Date.now()
    // 重建（追加后重读 + 重扫）同样是同步阻塞：记耗时/字节，并**立刻作废旧帧缓存**
    // （令牌变 = 旧帧不可复用；这里 drop 只是让内存与全局预算马上对账）。
    this.lastEnsureMs = this.builtAt - rereadStartedAt
    this.lastEnsureBytes = buffer.length
    // C-5：先归零标量，再删条目（顺序不能反）。
    resetCacheEntryCount(this)
    dropFrameCacheOf(this.instId)
    this.recountBytes()
    indexLedger.rebuilds += 1
    return true
  }

  /**
   * 解压一帧并返回其事件（不含 header 行）。
   *
   * ## 失败一律**抛错**，绝不返回 `[]` / `undefined`（用户硬规则）
   *
   * 旧实现把「解压失败」与「帧内某行 JSON 解析失败」静默吞掉（`return []` /
   * `continue`）。调用方把这帧当「没有事件」跳过 → 返回的数组**短且不连续** →
   * 消费方按下标对应 seq → **seq X 显示 X+1 的内容**，且之后不再重读，错位
   * 永久化。所以这里三种异常（帧下标越界 / zstd 解压失败 / 行 JSON 解析失败）
   * 全部抛 {@link RangeReadError}，带上帧下标、行号、字节偏移与文件大小。
   *
   * 合法空帧（header 帧、或只有 header 行）仍返回 `[]`。
   *
   * @param {number} index - 帧下标。
   * @returns {object[]} 事件数组（可能为空）。
   * @throws {RangeReadError} 帧下标越界 / zstd 解压失败 / 行 JSON 解析失败。
   */
  decodeFrame(index) {
    // ---- 帧缓存（**全局共享**、按字节封顶、LRU）----
    //
    // 真机：单个巨帧 `zstdDecompressSync + JSON.parse` ≈ 20ms/MB，50–110MB 帧就是
    // 1–2.2s 的同步阻塞。同一区间连续读（回填 + 校验、首屏 + 每轮 fold）会把**同一帧**
    // 解压很多遍。命中直接返回上一份事件数组。
    //
    // 键 = `instId|builtAt|sizeAt|帧下标`：`builtAt/sizeAt` 是**文件版本令牌** ——
    // 文件追加 → `refreshIfGrown()` 重建 → 令牌变 → 旧条目永不命中（绝不拿旧内容）。
    // 预算（`frameCacheMaxBytes()`，默认 64MB）是**跨所有索引**的，不是每索引一份。
    const cacheKey = `${this.instId}|${this.builtAt}|${this.sizeAt}|${index}`
    const cached = frameCacheStore.get(cacheKey)
    if (cached !== undefined) {
      frameCacheLedger.hits += 1
      // LRU：命中挪到末尾（Map 的插入序即最近使用序）。
      frameCacheStore.delete(cacheKey)
      frameCacheStore.set(cacheKey, cached)
      return cached.events
    }
    frameCacheLedger.misses += 1
    // buffer 可能因字节预算被丢过（{@link FrameIndex.dropBuffer}）：按需重读。
    const buffer = this.ensureBuffer()
    const size = buffer.length
    const frame = this.frames[index]
    if (frame === undefined) {
      throw new RangeReadError( //#FSP:0D0E8
        `${RANGE_CODE.FRAMEIDX} 帧下标超出帧表（requested=${index} frames=${this.frames.length}）`
        + ' at=range-reader.js:FrameIndex.decodeFrame',
        { frame: index, size },
      )
    }
    const frameBytes = frame.end - frame.start
    const decodeStartedAt = Date.now()
    let plain
    try {
      plain = zstdDecompressSync(buffer.subarray(frame.start, frame.end))
    } catch (error) {
      throw new RangeReadError( //#FSP:0D2B5
        `${RANGE_CODE.ZSTD} 帧 zstd 解压失败: ${String(error).slice(0, 160)}`
        + `（字节区间 [${frame.start},${frame.end})）at=range-reader.js:FrameIndex.decodeFrame`,
        { frame: index, size, cause: error },
      )
    }
    // 记账成本取**明文长度**（≈持有的事件对象量级）：压缩字节会低估解码后的占用，
    // 用明文长度做预算才不会被「压得越狠越占内存」骗过去。
    const plainBytes = plain.length
    const text = plain.toString('utf8')
    const events = []
    let cursor = 0
    let lineIndex = 0
    while (cursor < text.length) {
      let newline = text.indexOf('\n', cursor)
      if (newline === -1) newline = text.length
      if (newline > cursor) {
        let parsed
        try {
          parsed = JSON.parse(text.slice(cursor, newline))
        } catch (error) {
          // 半截行 / 坏行：整帧判为不可用。绝不许跳过半截行继续拼数组。
          throw new RangeReadError( //#FSP:0D6B0
            `${RANGE_CODE.JSON} 帧内第 ${lineIndex} 行 JSON 解析失败`
            + `（字节偏移 [${cursor},${newline})）: ${String(error).slice(0, 140)}`
            + ' at=range-reader.js:FrameIndex.decodeFrame',
            { frame: index, size, cause: error },
          )
        }
        if (parsed !== null && typeof parsed === 'object' && parsed.seq !== undefined) {
          normalizeSourceEventSeqs(parsed)
          events.push(parsed)
        }
      }
      cursor = newline + 1
      lineIndex += 1
    }
    // 解压 + 解析的**纯同步耗时**：>100ms 时由 readRange 包装打 `SLO-BLOCK-RANGE stage=decode`。
    const decodeMs = Date.now() - decodeStartedAt
    this.lastDecodeMs = decodeMs
    this.lastDecodeBytes = frameBytes
    if (frameBytes > FRAME_CACHE_ENTRY_MAX_BYTES) {
      // 单帧 >16MB（压缩）：不入缓存（内存换时间会换过头），但**照常返回**这份结果。
      frameCacheLedger.skipOversize += 1
      return events
    }
    // 单索引上限（帧数）：本实例超过 {@link FRAME_CACHE_SIZE} 就丢本实例最旧的那条。
    //
    // ## C-5（2026-12-14）：用**标量**计数，不再遍历整张全局 Map
    //
    // 旧实现每次解压都 `for (const key of frameCacheStore.keys()) if (key.startsWith(prefix)) own += 1`
    // —— 热路径上是 O(全局条目数) 的非必要开销（红线 2）。现在每份索引自带
    // `cacheEntryCount`（入缓存 +1、淘汰 −1、重建归零），判定只读这个标量。
    {
      let guard = 0
      while (this.cacheEntryCount >= FRAME_CACHE_SIZE && guard < 64) {
        guard += 1
        const oldest = frameCacheStore.keys().next()
        if (oldest.done === true) break
        const entry = frameCacheStore.get(oldest.value)
        if (entry === undefined) break
        if (entry.instId !== this.instId) break
        frameCacheStore.delete(oldest.value)
        frameCacheBytes -= entry.cost
        this.cacheEntryCount -= 1
      }
    }
    frameCacheStore.set(cacheKey, { instId: this.instId, events, cost: plainBytes, index: this })
    this.cacheEntryCount += 1
    frameCacheBytes += plainBytes
    // 全局字节预算（默认 64MB，跨所有索引共享）：超了按 LRU 丢最旧。
    enforceFrameCacheBudget()
    return events
  }

  /**
   * 索引探测用解码：坏帧在**建索引**时只意味着「取不到锚点」，不在这里抛。
   *
   * 锚点是纯优化、不参与数据正确性；真正读到坏帧时
   * {@link FrameIndex.readRange} 会抛 {@link RangeReadError}。
   *
   * **`undefined` 的语义严格是「这一帧取不到锚点」**，不是「这些 seq 没有事件」，
   * 更不是「数据缺失」。唯一的调用方 {@link FrameIndex.buildCheckpoints} 只把它
   * 用于「跳过该锚点 / 标记 `tailCorrupt`」，绝不据此断言区间内容 —— 任何把
   * `undefined` 读成「没有事件」的新调用方都是**误用**。
   *
   * @param {number} index - 帧下标。
   * @returns {object[] | undefined} 事件数组；该帧不可解码（取不到锚点）时 `undefined`。
   * @throws {RangeReadError} 仅当 `decodeFrame` 抛的是**非** `RangeReadError` 时原样再抛。
   */
  probeFrame(index) {
    try {
      return this.decodeFrame(index)
    } catch (error) {
      if (error instanceof RangeReadError) return undefined
      throw error //#FSP:0E432
    }
  }

  /**
   * 建稀疏 checkpoint 索引：每 CHECKPOINT_STRIDE 帧解一次取首条 seq。
   *
   * @returns {number} 总事件数。
   */
  buildCheckpoints() {
    if (this.checkpoints.length > 0) return this.eventCount ?? 0
    this.ensureFrames()
    const startedAt = Date.now()
    const points = []
    // 头部的 header 帧没有 seq，必须保证锚点覆盖到第一个有事件的位置。
    // 先从前 3 帧里找出第一个有事件的帧作为起始锚点。
    // 坏帧在**建索引**时只是「取不到锚点」（probeFrame 返回 undefined），
    // 不抛错：锚点是纯优化；真正读到坏帧由 readRange 抛 RangeReadError。
    for (let i = 0; i < Math.min(3, this.frames.length); i++) {
      const events = this.probeFrame(i)
      if (events === undefined || events.length === 0) continue
      points.push({ frame: i, seq: events[0].seq })
      break
    }
    // 然后按 CHECKPOINT_STRIDE 铺锚点
    for (let i = 0; i < this.frames.length; i += CHECKPOINT_STRIDE) {
      const events = this.probeFrame(i)
      if (events === undefined || events.length === 0) continue
      const seq = events[0].seq
      const last = points[points.length - 1]
      if (last !== undefined && (seq <= last.seq || i <= last.frame)) continue
      points.push({ frame: i, seq })
    }
    // 补末尾锚点，便于确定上界
    // ---- 末尾真值：从末尾往前找「最后一个能解码且非空」的帧 ----
    //
    // 为什么不能在末帧上就地取 seq（根因 1）：
    //   - 末帧可能是**空帧**（0 条事件：`encodeEventBatch([])` / 只有 header 行的
    //     帧）。旧实现看到 `length === 0` 就把总数记成 `points.at(-1).seq`（下界），
    //     于是 `[0, 0x7fffffff)` 这类开放上界请求算出 `expected` 偏大 → 判「条数
    //     不足」→ 白白失败。
    //   - 末帧也可能是**坏帧**（磁盘真损坏）。这时总数只是下界，不能拿来证明
    //     「开放上界请求已读完」，必须打 `tailCorrupt` 标记（见 readRange）。
    //
    // 实测 2,310 个真实会话日志：末帧全为非空事件帧、0 坏帧，所以这个扫描正常
    // 只走 1 步；上限 256 帧只是防御（避免病态文件上退化成 O(全文件) 解压）。
    let tailSeq = -1
    let tailFrame = -1
    let tailCorrupt = false
    let tailCorruptFrame = -1
    const scanBack = Math.min(this.frames.length, 256)
    for (let i = this.frames.length - 1; i >= this.frames.length - scanBack; i -= 1) {
      const events = this.probeFrame(i)
      if (events === undefined) {
        tailCorrupt = true
        // 往下扫时不断被覆盖，最后留下的是**最小**的坏帧下标（= 坏区起点）。
        tailCorruptFrame = i
        continue
      }
      if (events.length === 0) continue
      tailSeq = events[events.length - 1].seq
      tailFrame = i
      break
    }
    // 末尾锚点必须指向**真正装着 tailSeq 的那一帧**：写成「最后一帧」会让
    // `checkpointFor(tailSeq)` 从空帧/坏帧开始扫，直接漏掉前面那一帧的事件。
    if (tailSeq >= 0 && (points.length === 0 || points[points.length - 1].seq < tailSeq)) {
      points.push({ frame: tailFrame, seq: tailSeq })
    }
    this.checkpoints = points
    this.eventCount = tailSeq >= 0 ? tailSeq + 1 : (points.at(-1)?.seq ?? 0)
    /** 磁盘上可确证的最后一个事件之后一位（= 该 seq + 1）。 */
    this.availableEnd = tailSeq >= 0 ? tailSeq + 1 : 0
    /** 末尾存在解不开的帧 → 开放上界请求无法证明「已读完」。 */
    this.tailCorrupt = tailCorrupt
    /** 末尾坏区起点（最小的坏帧下标）；无坏帧时 -1。 */
    this.tailCorruptFrame = tailCorruptFrame
    this.indexCostMs = Date.now() - startedAt
    return this.eventCount
  }

  /**
   * 找「seq <= target 的最大锚点」。
   *
   * 若 target 在第一个锚点之前（例如读 seq=0 附近），回退到 frame 0，
   * 保证从头扫起而不是直接判定「找不到」。
   *
   * @param {number} target - 目标 seq。
   * @returns {{ frame: number, seq: number }} 锚点。
   */
  checkpointFor(target) {
    if (this.checkpoints.length === 0) return { frame: 0, seq: -1 }
    const first = this.checkpoints[0]
    if (target < first.seq) return { frame: 0, seq: -1 }
    let lo = 0
    let hi = this.checkpoints.length - 1
    let answer = first
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.checkpoints[mid].seq <= target) {
        answer = this.checkpoints[mid]
        lo = mid + 1
      } else hi = mid - 1
    }
    return answer
  }

  /**
   * 按 seq 区间读取事件。
   *
   * 从目标 seq 对应的 checkpoint 开始向前解压，只解与区间相交的帧。
   *
   * ## 契约（三分类，用户硬规则：不许回退/兜底，只修根因）
   *
   * | 情况 | 根因 | 这里的行为 |
   * |---|---|---|
   * | 请求区间**越过磁盘末尾**（`to > availableEnd`） | 调用方的区间来自内存态（`session.log.length`），而磁盘还没 flush 到那一条；或开放上界 `[0, MAX)` | **收窄到磁盘真值**并返回磁盘上**真实存在**的那段（日志 `RANGE-CLAMPED`）。不抛、不返回 undefined。 |
   * | 请求区间与磁盘**无交集**（`from >= availableEnd`） | 同上（纯内存未落盘区间） | 返回 `[]`（空交集是**正确读法**；消费方按绝对 seq 取值，空数组不会错位）。 |
   * | 区间内某帧**解不开**（zstd 坏 / 行 JSON 坏） | 只可能是磁盘真损坏 | 抛 {@link RangeReadError}（带 frame / 字节区间 / size）。 |
   * | 区间内 seq **有洞**（不连续 / 重复 / 逆序） | 写盘方违反「seq 密集」不变量 | 抛 {@link RangeReadError}（带首个出问题的下标与实得 seq）。 |
   *
   * 实测证据（本机 2,310 个真实会话日志）：0 坏帧、0 空洞、0 重复、0 空事件帧，
   * 每个文件恰好 1 行无 seq 的 header —— 所以正常路径**永远不会**走到两个 throw；
   * 之前会失败的场景全部是上面第一、二类（区间越过磁盘末尾），已被收窄修掉。
   *
   * 尾部存在坏帧时（`tailCorrupt`），**开放上界**请求无法证明「已读到文件末尾」，
   * 因而不能静默收窄（那会拿不完整数据冒充完整）→ 抛错。
   *
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {object[]} `[from, min(to, 磁盘末尾))` 区间内的全部事件（seq 连续）。
   * @throws {RangeReadError} 区间内磁盘损坏 / seq 不变量被破坏 / 尾部坏帧下的开放上界请求。
   */
  readRange(from, to) {
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      throw new RangeReadError( //#FSP:0FF1D
        `${RANGE_CODE.BADARG} 非法区间参数（from=${String(from)} to=${String(to)}）`
        + ' at=range-reader.js:FrameIndex.readRange',
        {},
      )
    }
    // 负起点不是「读不到」而是**调用方区间算错**：就地收窄到 0 后正常读。
    const start = Math.max(0, from)
    if (to <= start) return []
    this.ensureFrames()
    // 活跃会话在追加：索引可能落后于文件。不刷新就会「请求 2 条读到 0 条」。
    this.refreshIfGrown()
    this.buildCheckpoints()
    const size = this.buffer === undefined ? -1 : this.buffer.length
    const availableEnd = this.availableEnd
    const clamped = Math.max(start, Math.min(to, availableEnd))
    // 开放上界（to 越过磁盘末尾）在**尾部有坏帧**时不许静默截断：那样等于把
    // 「坏帧之后的未知事件」当成不存在。
    if (to > availableEnd && this.tailCorrupt) {
      throw new RangeReadError( //#FSP:102E7
        `${RANGE_CODE.TAILCORRUPT} 请求越过磁盘可读末尾，且末尾帧不可解码`
        + `（frame=${this.tailCorruptFrame} 起坏，availableEnd=${availableEnd} to=${to}）`
        + ' at=range-reader.js:FrameIndex.readRange',
        { from: start, to, got: 0, want: to - start, frame: this.tailCorruptFrame, size },
      )
    }
    if (clamped <= start) {
      // 区间整体在磁盘末尾之外（内存领先磁盘）。空交集 → 返回 []，这不是错。
      return []
    }
    const expected = clamped - start
    const anchor = this.checkpointFor(start)
    const out = []
    // 从锚点前一帧开始（锚点的 seq 可能略大于 from，也可能正好是区间起点附近）
    for (let i = Math.max(0, anchor.frame); i < this.frames.length; i++) {
      let events
      try {
        events = this.decodeFrame(i)
      } catch (error) {
        // 坏帧落在请求区间内：磁盘真损坏，抛（绝不「当这帧没有事件」跳过去）。
        const reason = error instanceof RangeReadError
          ? error.reason
          : `${RANGE_CODE.INTERNAL} 帧不可解码 at=range-reader.js:FrameIndex.readRange: ${String(error)}`
        throw new RangeReadError(reason, { //#FSP:107BE
          from: start, to, got: out.length, want: expected, frame: i, size, cause: error,
        })
      }
      if (events.length === 0) continue
      const first = events[0].seq
      const last = events[events.length - 1].seq
      // 这帧整体在区间之前：跳过
      if (last < start) continue
      // 这帧整体在区间之后：可以停
      if (first >= clamped) break
      for (const event of events) {
        if (event.seq >= start && event.seq < clamped) out.push(event)
      }
      if (last >= clamped - 1) break
    }
    // 校验 1：区间内条数必须恰好等于 `clamped - start`
    if (out.length !== expected) {
      throw new RangeReadError( //#FSP:10A85
        `${RANGE_CODE.SHORTGAP} 区间内条数不匹配（got=${out.length} expected=${expected}，说明落盘 seq 有洞）`
        + ' at=range-reader.js:FrameIndex.readRange',
        { from: start, to, got: out.length, want: expected, size },
      )
    }
    // 校验 2：seq 必须从 start 开始逐条连续
    for (let i = 0; i < out.length; i++) {
      if (out[i].seq !== start + i) {
        throw new RangeReadError( //#FSP:10C46
          `${RANGE_CODE.NONCONTIG} 落盘 seq 不连续（下标 ${i} 期望 ${start + i} 实得 ${out[i].seq}）`
          + '：写盘方破坏了「seq 密集」不变量 at=range-reader.js:FrameIndex.readRange',
          { from: start, to, got: out.length, want: expected, size },
        )
      }
    }
    return out
  }

  /**
   * 读取单条事件。
   *
   * @param {number} seq - 事件 seq。
   * @returns {object | undefined} 事件；该 seq 还在磁盘末尾之外时 `undefined`。
   * @throws {RangeReadError} 见 {@link FrameIndex.readRange}。
   */
  readOne(seq) {
    return this.readRange(seq, seq + 1)[0]
  }

  /** 释放明文缓冲（保留索引）。 */
  release() {
    this.buffer = undefined
    this.frames = []
    this.checkpoints = []
    this.eventCount = undefined
    this.availableEnd = 0
    this.trailingBytes = 0
    this.scanDetail = ''
    this.tailCorrupt = false
    this.tailCorruptFrame = -1
    // 索引没了，它名下的帧缓存条目也就没有意义：立刻从全局预算里摘掉。
    // C-5：先归零标量，再删条目（顺序不能反）。
    resetCacheEntryCount(this)
    dropFrameCacheOf(this.instId)
    this.recountBytes()
  }
}

// ==================== `RANGE` 行的发起方标签（`src=`，纯归因） ====================
//
// 真机归因需要知道「这次区间读是谁发起的」：`STALL 1068ms trail=RANGE×11` 这种
// 汇总行里，光有 `cost=` 分不出是翻页补正文、写盘回补，还是模型选择断言。
//
// **只加标签，不动任何读取语义**。三条取值优先级：
//   1. 调用方显式传 `readRange(session, from, to, { src: 'xxx' })`（最准，需改调用点）；
//   2. 模块级粘性标签 {@link setRangeReadSource}（调用方进出时 set/clear，无需改签名）；
//   3. 都没有 → 按**调用栈**里最近的非本文件帧分类（本仓库所有现有调用点都走这条，
//      因为它们不改；分类表 {@link READ_SOURCE_PATTERNS} 里的名字全部来自真实函数名/文件名）。
//
// 代价：只有走第 3 条时才抓一次栈（`Error.stackTraceLimit=8`，微秒级，相对区间读的
// ms 成本可忽略）；显式/粘性标签路径**零抓栈**。

/** 粘性发起方标签（`setRangeReadSource` 设置；`undefined` = 未设置）。 */
let stickyReadSource

/**
 * 设置/清除模块级粘性发起方标签（供调用方在进入一段读之前标记归属）。
 *
 * @param {string | undefined} label - 标签；传 `undefined`/空串则清除。
 * @returns {string | undefined} 设置后的标签。
 */
export function setRangeReadSource(label) {
  stickyReadSource = typeof label === 'string' && label !== '' ? label : undefined
  return stickyReadSource
}

/**
 * 栈帧 → 发起方标签。**名字全部来自本仓库真实函数名/文件名**（不是猜的）：
 * `holeRead`(windowed-log:1215/1341)、`rehydrateForWrite`(windowed-log:4387…)、
 * `repairBatch`(write-guard:1063)、`probeBeyond`(windowed-log:4327 / write-guard:866)、
 * `projectionPrefix*`(windowed-log:3816…)、`assertModelSelection*`(windowed-log:5459/5528)、
 * 以及其余同样真实的发起方（seed/expand/packed/prepare/materialize/snapshot-refill/surface-body）。
 * 命中不了的一律 `unknown`。
 */
const READ_SOURCE_PATTERNS = Object.freeze([
  [/\bholeRead\b|\beventAt\b/u, 'hole-read'],
  [/\brehydrateForWrite\b/u, 'write-rehydrate'],
  [/\brepairBatch\b/u, 'repair-batch'],
  [/\bprobeBeyond\b/u, 'probe-beyond'],
  [/projectionPrefix/u, 'projection-prefix'],
  [/assertModelSelection/u, 'assert-model-selection'],
  // 批示枚举之外、但同样是真实发起方的（同样从栈里读到，不是猜）：
  [/\brehydrateSeed\b/u, 'seed-rehydrate'],
  [/\brefillSnapshotBodies\b/u, 'snapshot-refill'],
  [/\bsurface-body\.js\b/u, 'surface-body'],
  [/\bmaterialize\b/u, 'materialize'],
  [/\btryPackedShell\b/u, 'packed-shell'],
  [/\bexpandWindowForWrite\b/u, 'write-expand'],
  [/\bprepare\b/u, 'prepare'],
])

/**
 * 解析**一帧**调用栈文本 → `函数名@文件名:行号`（认不出返回 `undefined`）。
 *
 * ## 为什么不用 `([^():]+)` 抓路径（真机 Bug：观测全瞎）
 *
 * 旧实现的两条正则把路径写成"不含冒号/括号"的字符类：
 *
 *     /([\w$.<>[\]]+)\s+\(([^():]+):\d+:\d+\)/u      // at foo (C:\x\y.js:3:4)
 *     /([\w$.<>[\]]+)\s+\(?([^():]*):\d+:\d+\)?$/u    // at C:\x\y.js:3:4
 *
 * Windows 上盘符本身就带冒号（`C:\…`），`file:///C:/…` 更是 `file:` + `C:` 两个
 * 冒号 ⇒ 两条正则**必然失配** ⇒ 归因挂掉、一律 `unknown`。真机证据：7 条大区间读
 * 全部 `src=unknown`，最大一条 `[4343,31401) events=27,058 cost=2,230ms` ——
 * 完全指不出是谁发的。
 *
 * ## 手法（与 `windowed-log.js` 的 `blockReadStackFrames` 逐字同源）
 *
 * 1. 先按第一个 `(` / 最后一个 `)` 拆出「函数名」与「位置」两部分；
 * 2. 位置部分**从尾部**剥 `:line:col`（正则 `^(.*?):(\d+):(\d+)$` 锚定在末尾），
 *    路径里的 `C:` 因此不参与切分；
 * 3. 去掉 `file:///` / `file://` 前缀；
 * 4. 取 basename（最后一个 `/` 或 `\` 之后）。
 *
 * 导出只为**可测**（验收要构造三种 Windows 形态的栈帧断言解析结果）；生产侧只有
 * {@link classifyReadSource} 在用。
 *
 * @param {string} text - 一行栈帧（`at foo (C:\x\y.js:3:4)` / `C:\a\b.js:9:1` / `file:///C:/a/b.js:12:34`）。
 * @returns {string | undefined} `foo@y.js:3`；认不出返回 `undefined`（调用方继续下一帧）。
 */
export function parseReadSourceFrame(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.includes('node:internal')) return undefined
  const body = trimmed.startsWith('at ') ? trimmed.slice(3) : trimmed
  const open = body.indexOf('(')
  const close = body.lastIndexOf(')')
  const hasParen = open >= 0 && close > open
  const filePart = hasParen ? body.slice(open + 1, close) : body
  const fnPart = hasParen ? body.slice(0, open).trim() : ''
  if (filePart === '' || filePart.startsWith('node:')) return undefined
  // **从尾部剥行列**：路径里的冒号（盘符 / scheme）不参与切分。
  const located = /^(.*?):(\d+):(\d+)$/u.exec(filePart) ?? /^(.*?):(\d+)$/u.exec(filePart)
  if (located === null) return undefined
  const withoutScheme = located[1].replace(/^file:\/\/\//u, '').replace(/^file:\/\//u, '')
  const slash = Math.max(withoutScheme.lastIndexOf('/'), withoutScheme.lastIndexOf('\\'))
  const base = slash >= 0 ? withoutScheme.slice(slash + 1) : withoutScheme
  if (base === '') return undefined
  const fn = fnPart === ''
    ? 'anonymous'
    : fnPart.replace(/^async\s+/u, '').replace(/^new\s+/u, '').replace(/^Object\./u, '')
  if (fn === '') return undefined
  return `${fn}@${base}:${located[2]}`
}

/**
 * 按调用栈给这一次 `readRange` 分类（最近的、非本文件的帧优先）。
 *
 * @returns {string} 发起方标签；识别不了为 `unknown`。
 */
function classifyReadSource() {
  const saved = Error.stackTraceLimit
  let stack = ''
  try {
    Error.stackTraceLimit = 8
    const holder = {}
    if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(holder, classifyReadSource)
    stack = typeof holder.stack === 'string' ? holder.stack : ''
  } catch {
    stack = ''
  } finally {
    Error.stackTraceLimit = saved
  }
  for (const line of stack.split('\n').slice(1)) {
    const text = line.trim()
    if (text === '' || text.includes('node:internal')) continue
    // 跳过本文件自己的帧（`readSourceOf` / `readRange`），否则永远先命中它们。
    if (text.includes('range-reader.js')) continue
    for (const [pattern, label] of READ_SOURCE_PATTERNS) {
      if (pattern.test(text)) return label
    }
  }
  // ## 归因兜底（真机教训）：模式表认不出时，**输出真实调用函数名**而不是 `unknown`。
  //
  // 之前一律返回 `unknown`，导致 `RANGE src=unknown` 71 条无法指认是快照还是写盘发的，
  // 白烧了三轮真机。这里取第一个非内部帧的 `<函数名>@<文件名>:<行号>` 作为标签。
  //
  // 解析必须用 {@link parseReadSourceFrame}（尾部剥行列 + 去 scheme + basename）：
  // Windows 盘符/`file:///C:/` 里的冒号会让「不含冒号」的字符类正则必然失配。
  for (const line of stack.split('\n').slice(1)) {
    const text = line.trim()
    if (text === '' || text.includes('range-reader.js')) continue
    const label = parseReadSourceFrame(text)
    if (label !== undefined) return label
  }
  return 'unknown'
}

/**
 * 取本次区间读的发起方标签（显式 > 粘性 > 栈分类）。
 *
 * @param {{ src?: string } | undefined} options - `readRange` 的可选参数。
 * @returns {string} 标签。
 */
function readSourceOf(options) {
  const explicit = options?.src
  if (typeof explicit === 'string' && explicit !== '') return explicit
  if (stickyReadSource !== undefined) return stickyReadSource
  return classifyReadSource()
}

/**
 * 默认会话持久化根目录（优先尊重 `DSH_HOME`，否则回退 `~/.dsh/sessions`）。
 *
 * 必须**懒解析**（每次 `locate` 时算），而不是在 `createRangeReader` 时算：
 * 与 `index.js` 的 `sessionsRootPath()` 保持同一口径，`DSH_HOME` 被覆盖后
 * 默认根跟着走；否则每次回盘都是 `RANGE-MISS`。
 *
 * @returns {string} 目录路径。
 */
function defaultSessionsRoot() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 一次区间读的**元信息**（截断 / 收窄）挂在返回数组的这个 Symbol 上。
 *
 * ## 为什么必须把「索引被截断」作为结果的一部分（真机 B-R4 #4）
 *
 * `scanZstdFrames` 在**半写帧 / 坏帧头**处停止，帧表因此比文件短 →
 * `availableEnd` 变小 → 越界请求被**静默收窄**（只打了一行 `RANGE-INDEX-TRUNCATED`）。
 * 消费方 `windowed-log.js` 的 `probeBeyond` 据此判 `beyond-tail` → 把**磁盘上其实
 * 已经存在**的 seq 当新事件放行 → 重复 seq / 空洞。
 *
 * 所以「截断」必须和返回值一起交出去，不许只写日志：
 *
 *     const events = read({…})
 *     const meta = rangeReadMetaOf(events)   // { truncated, clamped, availableEnd, … }
 *     if (meta?.truncated && meta?.clamped) { /* 不许据此判定 beyond-tail *\/ }
 *
 * 用 Symbol 且**非枚举**：数组仍是普通数组（`Array.isArray` / 遍历 / JSON 都不变），
 * 现有调用方零改动。
 *
 * @type {symbol}
 */
export const RANGE_READ_META = Symbol.for('dsh.sessionFirstpaint.rangeReadMeta')

/**
 * 取一次 `readRange` 结果的元信息（截断 / 收窄的显式结果）。
 *
 * 返回对象字段：
 * - `truncated`：**索引不完整**（帧表在 torn tail / 坏帧头处停止；`trailingBytes > 0` 或末尾坏帧）。
 *   这是索引级事实，不代表本次区间的每条都缺；
 * - `clamped`：本次请求的 `to` **越过了**可确证的磁盘末尾（`to > availableEnd`）；
 * - `tailCorrupt`：末尾存在解不开的帧；
 * - `availableEnd`：可确证的「最后一个事件 + 1」；
 * - `trailingBytes`：帧表之后剩下的字节数（torn tail / 坏帧头）；
 * - `requestedTo` / `got`：本次请求的 `to` 与实得条数。
 *
 * **`truncated && clamped` 才意味着「不能据本次结果判定 beyond-tail」**：
 * 纯 `clamped`（`truncated === false`）= 磁盘确实还没写到这里（`setRangeReadSource` 那类
 * 内存领先磁盘），此时「末尾之后」的判断是可靠的。
 *
 * @param {unknown} result - `readRange` 的返回值（数组或 `undefined`）。
 * @returns {{ truncated: boolean, clamped: boolean, tailCorrupt: boolean, availableEnd: number,
 *   trailingBytes: number, requestedTo: number, got: number } | undefined} 元信息。
 */
export function rangeReadMetaOf(result) {
  if (result === null || typeof result !== 'object') return undefined
  const meta = result[RANGE_READ_META]
  if (meta === null || typeof meta !== 'object') return undefined
  return meta
}

/**
 * 构造按区间读取器。
 *
 * @param {object} options - 参数。
 * @param {string | undefined} options.sessionsRoot - 会话根目录，默认 `$DSH_HOME/sessions` 或 `~/.dsh/sessions`。
 * @param {number | undefined} options.maxCachedIndexes - 最多保留多少个会话的帧索引。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {((session: object, from: number, to: number, options?: { src?: string }) => object[] | undefined)
 *   & { lastReadMeta: () => object | undefined }}
 *   按区间读取函数（附 `lastReadMeta()`：最近一次读的元信息，供 `undefined`/`[]` 时也能取）。
 */
export function createRangeReader({ sessionsRoot, maxCachedIndexes = 8, diag }) {
  const explicitRoot = typeof sessionsRoot === 'string' && sessionsRoot !== ''
    ? sessionsRoot
    : undefined

  // ---- 预算：**模块级全局**（Round 11 E#3）----
  //
  // `maxCachedIndexes <= 1` 的实例（`surface-body` / `write-guard` / `query-fast`
  // 各自自建的兜底实例）**不再缓存索引**：每次读现建、读完即释放（"按帧区间重读"）。
  // 它们各留一份 68MB 索引，正是 340MB 那笔账的主要来源。
  const uncached = maxCachedIndexes <= 1
  const instanceLimit = uncached ? 0 : Math.min(maxCachedIndexes, 8)

  /** 本实例在全局账本里的名字（`RANGE`/预算快照按它分组）。 */
  globalBudget.instanceSeq += 1
  const instanceName = uncached
    ? `self-${globalBudget.instanceSeq}(uncached)`
    : `shared-${globalBudget.instanceSeq}`

  /** sessionId → 文件路径。 */
  const pathCache = new Map()
  /** sessionId → FrameIndex（LRU；`uncached` 实例永远为空）。 */
  const indexCache = new Map()
  globalBudget.instances.set(instanceName, {
    name: instanceName,
    cache: indexCache,
    limit: instanceLimit,
    uncached,
  })

  /**
   * 聚合出口计数：**所有不抛的异常都必须在这里留下计数**，并由 `RANGE` 行带出。
   *
   * 这样「静默吞掉」不存在了：要么抛，要么至少有一条可 grep 的聚合计数。
   *
   * @type {{ probeFail: number, releaseFail: number, truncatedIndex: number,
   *   truncatedReads: number, clampedReads: number }}
   */
  const stats = {
    probeFail: 0,
    releaseFail: 0,
    /** 旧名保留（= `truncatedReads`，同一次读同时 +1，供既有 grep/文档继续命中）。 */
    truncatedIndex: 0,
    /** 帧索引不完整（torn tail / 坏帧头）时发生的区间读次数。 */
    truncatedReads: 0,
    /** `to` 越过可确证磁盘末尾（被收窄）的区间读次数。 */
    clampedReads: 0,
    // C-2：帧表提前停止的**五类**原因计数（torn tail 属正常追加；其余四项是结构损坏）。
    truncatedByTornTail: 0,
    truncatedByBadMagic: 0,
    truncatedByReservedDescriptor: 0,
    truncatedByReservedBlockType: 0,
    truncatedByShortHeader: 0,
  }

  /**
   * 释放一份帧索引，失败**必须计数**（不许 `catch {}` 静默）。
   *
   * `FrameIndex.release()` 只做属性赋值，正常情况下不会抛；真抛出来说明对象
   * 处于意料之外的状态，必须留下痕迹而不是假装成功。
   *
   * @param {FrameIndex} index - 帧索引。
   * @param {string} at - 调用位置（`函数名`）。
   * @returns {void}
   */
  function releaseIndex(index, at) {
    try {
      index.release()
    } catch (error) {
      stats.releaseFail += 1
      diag( //#FSP:14A49
        `RANGE-RELEASE-FAIL code=${RANGE_CODE.INTERNAL} at=range-reader.js:${at}`
        + ` releaseFail=${stats.releaseFail}: ${String(error)}`,
      )
    }
  }

  /**
   * 定位会话日志文件。
   *
   * 找不到时**不写入负缓存**：新建或延迟落盘的会话（先 MISS、稍后才有文件）
   * 必须能被同一个 reader 再次发现，否则该会话此后再也读不到。
   *
   * ## 什么情况才算「找不到」（本次收口）
   *
   * 只有「根目录不存在（ENOENT/ENOTDIR）」与「所有 workspace 下都没有该文件」
   * 才算**找不到** → 返回 `undefined`（上层转 `RANGE-MISS`）。
   *
   * 其它情况一律**不是**找不到：
   *   - 根目录读不了（EACCES/EIO）→ 抛 `SFP-RANGE-ROOT`；
   *   - 单个 workspace 探测失败（权限/IO）→ 计数 + `RANGE-PROBE-FAIL` 聚合出口，
   *     且当**全部**候选都探测失败时不得静默返回 `undefined`（那等于把「读不了」
   *     伪装成「不存在」）。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {string | undefined} 路径；显式「不存在」时为 `undefined`。
   * @throws {RangeReadError} `SFP-RANGE-ROOT` 根目录不可读（非 ENOENT）。
   */
  function locate(sessionId) {
    if (pathCache.has(sessionId)) return pathCache.get(sessionId)
    const root = explicitRoot ?? defaultSessionsRoot()
    let entries
    try {
      // 长根目录同样要走 `\\?\`（见 {@link fsPath}）。
      entries = readdirSync(fsPath(root), { withFileTypes: true })
    } catch (error) {
      // 根目录不存在 = 这台机器上还没有任何会话 → 显式缺失。
      // （`test.mjs` 用例 9 依赖：`$DSH_HOME/sessions` 尚未创建时 `rr(...)` 返回 undefined）
      if (isFileMissing(error)) {
        diag(`RANGE-MISS 会话根目录尚不存在 id=${shortId(sessionId)} root=${root}`) //#FSP:15185
        return undefined
      }
      throw new RangeReadError( //#FSP:1520E
        `${RANGE_CODE.ROOT} 无法读取会话根目录（非 ENOENT，不能当成「没有会话」）`
        + ` at=range-reader.js:createRangeReader.locate root=${root}: ${String(error)}`,
        { id: shortId(sessionId), cause: error },
      )
    }
    let found
    let probed = 0
    let denied = 0
    for (const entry of entries) {
      // ## F10：junction / symlink 目录的 `isDirectory()` 是 **false**
      //
      // 真机证据：workspace 目录被做成 junction（例如把 `~/.dsh/sessions/<ws>`
      // 链到另一块盘）时，`entry.isDirectory()` 返回 false → 这里 `continue` →
      // **该 workspace 下的会话永久不可见**（区间读全 RANGE-MISS，且没有任何日志）。
      // 放行 symlink 条目，再由 `statSync(candidate).isFile()` 定夺（stat 跟随链接）。
      const isLink = entry.isSymbolicLink()
      if (!entry.isDirectory() && !isLink) continue
      if (isLink) symlinkDirsAccepted += 1
      const candidate = join(root, entry.name, sessionId, LOG_FILENAME)
      probed += 1
      try {
        const st = statSync(fsPath(candidate))
        if (st.isFile() && st.size > 0) { found = candidate; break }
      } catch (error) {
        // 「这个 workspace 下没有该文件」是**正常的**（多 workspace 逐一探测）。
        if (isFileMissing(error)) continue
        // 权限/IO 失败**不是**「没有」：计数，并在下面统一出口。
        denied += 1
        stats.probeFail += 1
        diag( //#FSP:1581D
          `RANGE-PROBE-FAIL code=${RANGE_CODE.ROOT} at=range-reader.js:createRangeReader.locate`
          + ` id=${shortId(sessionId)} candidate=${candidate} probeFail=${stats.probeFail}: ${String(error)}`,
        )
      }
    }
    if (found !== undefined) pathCache.set(sessionId, found)
    if (found === undefined && denied > 0) {
      // 有候选但**一个都没探测成功**：不能报告「不存在」——那会把权限问题
      // 伪装成会话缺失（上层会按 RANGE-MISS 静默跳过）。
      throw new RangeReadError( //#FSP:15A3F
        `${RANGE_CODE.ROOT} 有 ${denied}/${probed} 个候选因非 ENOENT 原因无法探测`
        + ` at=range-reader.js:createRangeReader.locate root=${root}`,
        { id: shortId(sessionId) },
      )
    }
    return found
  }

  /**
   * 本实例缓存的记账字节（只用于日志；**预算判定走全局** {@link enforceGlobalIndexBudget}）。
   *
   * @returns {number} 字节数。
   */
  function indexCacheBytes() {
    let total = 0
    for (const index of indexCache.values()) total += index.bytes
    return total
  }

  /**
   * 把一个新索引放进本实例缓存，并做**全局**预算收敛。
   *
   * 全局预算由 {@link enforceGlobalIndexBudget} 跨所有实例统一执行；这里只负责
   * 登记 + 条数上限（防御性）。
   *
   * @param {string} sessionId - 会话 id。
   * @param {FrameIndex} index - 索引。
   * @returns {void}
   */
  function cacheIndex(sessionId, index) {
    indexCache.set(sessionId, index)
    registerGlobalIndex(index, indexCache, instanceName, sessionId)
    touchGlobalIndex(index)
    // ① 本实例条数上限（防御；字节全局管）
    while (instanceLimit > 0 && indexCache.size > instanceLimit) {
      let victim
      for (const key of indexCache.keys()) {
        if (globalBudget.pinnedIds.has(key)) continue
        victim = key
        break
      }
      if (victim === undefined) break
      const evicted = indexCache.get(victim)
      indexCache.delete(victim)
      if (evicted !== undefined) {
        unregisterGlobalIndex(evicted)
        indexLedger.evictions += 1
        releaseIndex(evicted, 'createRangeReader.cacheIndex(count)')
      }
    }
    // ② 全局字节预算（跨实例）
    enforceGlobalIndexBudget()
  }

  /**
   * 取（或新建）一个会话的帧索引，维护 LRU。
   *
   * ## 为什么每次都要检查文件大小
   *
   * 帧索引记录的是「某个 seq 落在哪个字节区间」。会话在运行中持续追加，
   * 文件变大后旧索引就**不再覆盖**新事件。实测线上症状：
   *
   *     RANGE id=6e78a916 [104434,104574) events=0 cost=0ms frames=43055
   *
   * 日志里 `frames=43055` 而实际已是 `43119` 帧：用旧索引定位到了一个
   * 当时还不存在事件的字节区间，于是**静默返回 0 条**——调用方拿到空数组，
   * 既不是报错也不是 undefined，界面表现为「这段历史加载不出来」。
   *
   * 因此缓存命中时必须校验文件尺寸；只要变了就重建索引。
   * `statSync` 是一次 syscall（实测 0.02 ms），相比解压 100+ ms 可忽略。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {FrameIndex | undefined} 索引。
   */
  function indexOf(sessionId) {
    // ## 不缓存索引的兜底实例（`maxCachedIndexes <= 1`，Round 11 E#3）
    //
    // `surface-body` / `write-guard` / `query-fast` 自建的实例各留一份 ≈68MB 索引，
    // 是「单会话 ≈340MB、3 大会话 ≈1GB」那笔账的主因。它们改成**现建现用**：
    // 每次读新建 FrameIndex、读完由 `readRange` 的 finally 释放（`按帧区间重读`）。
    if (uncached) {
      const path = locate(sessionId)
      if (path === undefined) return undefined
      const transient = new FrameIndex(path, { id: sessionId, diag })
      transient.uncached = true
      return transient
    }
    const hit = indexCache.get(sessionId)
    if (hit !== undefined) {
      touchGlobalIndex(hit)
      // 首次访问时 sizeAt 还是 -1（索引是懒建的），先补上再比
      let stat
      try {
        stat = statSync(fsPath(hit.path))
      } catch (error) {
        // 文件消失或迁移（ENOENT/ENOTDIR）：显式缺失，清缓存后重新定位。
        if (!isFileMissing(error)) {
          // 权限/IO 失败**不是**「文件消失」：当成消失会去重新定位，
          // 定位再失败就变成 RANGE-MISS —— 把读失败伪装成没有。
          throw new RangeReadError( //#FSP:16A0E
            `${RANGE_CODE.STAT} 无法 stat 已缓存索引指向的文件（非 ENOENT，不能当成「已迁移」）`
            + ` at=range-reader.js:createRangeReader.indexOf path=${hit.path}: ${String(error)}`,
            { id: shortId(sessionId), size: hit.sizeAt, cause: error },
          )
        }
        pathCache.delete(sessionId)
        indexCache.delete(sessionId)
        unregisterGlobalIndex(hit)
        releaseIndex(hit, 'createRangeReader.indexOf')
        return indexOf(sessionId)
      }
      const size = stat.size
      const stamp = fileStampOf(stat)
      if (hit.sizeAt < 0) {
        hit.sizeAt = size
        hit.fileStamp = stamp
        indexCache.delete(sessionId)
        indexCache.set(sessionId, hit)
        indexLedger.cacheHits += 1
        return hit
      }
      if (size === hit.sizeAt && sameFileStamp(hit.fileStamp, stamp)) {
        // LRU：移到末尾
        indexCache.delete(sessionId)
        indexCache.set(sessionId, hit)
        indexLedger.cacheHits += 1
        return hit
      }
      // 尺寸变化：旧索引失效
      indexCache.delete(sessionId)
      unregisterGlobalIndex(hit)
      releaseIndex(hit, 'createRangeReader.indexOf')
      diag( //#FSP:16EF4
        `RANGE-REINDEX id=${shortId(sessionId)}`
        + ` size=${hit.sizeAt}→${size}（会话在追加，旧索引已失效）`,
      )
      const rebuilt = new FrameIndex(hit.path, { id: sessionId, diag })
      rebuilt.fileStamp = stamp
      cacheIndex(sessionId, rebuilt)
      return rebuilt
    }
    const path = locate(sessionId)
    // 唯一的合法 undefined：显式「会话文件不存在」（上层转 `RANGE-MISS`）。
    if (path === undefined) return undefined
    const index = new FrameIndex(path, { id: sessionId, diag })
    cacheIndex(sessionId, index)
    return index
  }

  /**
   * 按区间读取。
   *
   * ## 契约（与 {@link FrameIndex.readRange} 一致，根因优先）
   *
   * 用户硬规则：**不许回退、不许让上层兜底、不许降级后继续用不完整数据**。
   * 但「修根因」的意思是：**先让本来能读的区间真的读出来**，只有磁盘真损坏
   * 才抛错。两者的分工：
   *
   * | 场景 | 处置 |
   * |---|---|
   * | `to` 越过磁盘末尾（内存领先磁盘 / 开放上界） | 收窄到磁盘真值，返回真实存在的那段（`RANGE-CLAMPED`） |
   * | 区间与磁盘无交集 | 返回 `[]`（空交集是正确结果，不是兜底） |
   * | 区间内坏帧 / seq 不连续（不变量被破坏） | 抛 {@link RangeReadError}，带 id/from/to/got/want/frame/size |
   *
   * 仍返回 `undefined` 的只有两处**显式缺失**（不是「数据不完整」）：
   *   - `session.id` 为空（非法入参，调用方拿不到会话就没有「读」这回事）
   *   - `RANGE-MISS`：会话文件不存在（`test.mjs` 用例 9 的负缓存/迁移断言依赖它）
   *
   * 仍返回 `undefined` 的只有两处**显式缺失**（不是「数据不完整」，也**不是**
   * 「该区间没有事件」——区间内没有事件一律返回 `[]`）：
   *   - `session.id` 为空（非法入参，调用方拿不到会话就没有「读」这回事）
   *   - `RANGE-MISS`：会话文件不存在（`test.mjs` 用例 9 的负缓存/迁移断言依赖它）
   *
   * **调用方纪律**：`undefined` 只能解释为「这个会话的文件现在读不到」，
   * 不得据此认为「这段历史不存在」或「区间为空」。区分方法：`Array.isArray(x)`。
   *
   * @param {object} session - Session 实例。
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @param {{ src?: string }} [options] - 可选：`src` 覆盖 `RANGE` 行的发起方标签（**只影响日志**）。
   * @returns {object[] | undefined} 事件数组（`[from, min(to, 磁盘末尾))`）；仅显式缺失时 `undefined`。
   *   **返回数组上带非枚举元信息** {@link RANGE_READ_META}：`rangeReadMetaOf(events)` 取
   *   `{ truncated, clamped, availableEnd, trailingBytes, … }` —— 截断/收窄是**结果的一部分**，
   *   不只体现在日志里。
   * @throws {RangeReadError} 区间内磁盘损坏 / seq 不变量被破坏 / stat 与重扫失败
   *   （`SFP-RANGE-STAT` / `SFP-RANGE-REREAD` / `SFP-RANGE-ROOT` / `SFP-RANGE-*`）。
   */
  /**
   * 最近一次读的元信息（`readRange.lastReadMeta()` 返回它）。
   *
   * 与返回数组上的 {@link RANGE_READ_META} 是同一份对象；`undefined`（`RANGE-MISS`）
   * 或抛错时拿不到数组，就用这个入口。每次调用**开始时清空**，避免读到陈旧值。
   *
   * @type {object | undefined}
   */
  let lastReadMeta

  function readRange(session, from, to, options) {
    lastReadMeta = undefined
    // 非法入参：调用方拿不到会话 id 就没有「读」这回事（显式缺失，不是区间为空）。
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return undefined
    // 发起方标签（纯归因）：显式 `options.src` > 粘性标签 > 调用栈分类。
    const src = readSourceOf(options)
    // **pin 活跃会话**（**全局**最多 {@link MAX_PINNED_INDEXES} 个，最近的在前）：
    // 跨实例淘汰时豁免「整份淘汰」（但允许丢 buffer 保 frames）。
    globalBudget.pinnedIds = new Set(
      [sessionId, ...[...globalBudget.pinnedIds].filter((id) => id !== sessionId)].slice(0, MAX_PINNED_INDEXES),
    )
    const pinnedLabel = globalBudget.pinnedIds.size === 0
      ? 'none'
      : [...globalBudget.pinnedIds].map((id) => shortId(id)).join(',')
    const index = indexOf(sessionId)
    if (index === undefined) {
      diag(`RANGE-MISS 找不到会话文件 id=${shortId(sessionId)} src=${src}`) //#FSP:180B9
      return undefined
    }
    // 本次读的同步阻塞窗：清零后由 `ensureFrames`/`refreshIfGrown`/`decodeFrame` 填。
    index.lastEnsureMs = 0
    index.lastEnsureBytes = 0
    index.lastDecodeMs = 0
    index.lastDecodeBytes = 0
    const startedAt = Date.now()
    /**
     * 把本次读里发生的同步阻塞（>100ms）打出来并计入模块账本。
     *
     * 两个阻塞点：
     *   - `stage=index`：帧索引重建（`readFileSync` + `scanZstdFrames`）；
     *   - `stage=decode`：单帧解压 + `JSON.parse`。
     *
     * @returns {void}
     */
    const flushSlo = () => {
      if (index.lastEnsureMs >= SLO_BLOCK_THRESHOLD_MS) {
        noteSyncBlock('index', index.lastEnsureMs, { bytes: index.lastEnsureBytes })
        diag( //#FSP:18416
          `SLO-BLOCK-RANGE stage=index ms=${index.lastEnsureMs} bytes=${index.lastEnsureBytes}`
          + ` from=${from} to=${to} pinned=${pinnedLabel}`
          + ` id=${shortId(sessionId)} src=${src}`,
        )
      }
      if (index.lastDecodeMs >= SLO_BLOCK_THRESHOLD_MS) {
        noteSyncBlock('decode', index.lastDecodeMs, { bytes: index.lastDecodeBytes })
        diag( //#FSP:185A2
          `SLO-BLOCK-RANGE stage=decode ms=${index.lastDecodeMs} frames=1 bytes=${index.lastDecodeBytes}`
          + ` from=${from} to=${to} pinned=${pinnedLabel}`
          + ` id=${shortId(sessionId)} src=${src}`,
        )
      }
    }
    try {
      const events = index.readRange(from, to)
      const availableEnd = index.availableEnd
      const trailingBytes = index.trailingBytes
      // ---- 把「截断 / 收窄」变成**结果的一部分**（真机 B-R4 #4）----
      //
      // `truncated`：索引不完整（帧表在 torn tail / 坏帧头处停止）。这是索引级事实，
      //   不代表本次区间的每条都缺；
      // `clamped`：本次 `to` 越过了可确证的磁盘末尾。
      // **`truncated && clamped` 才是「不能据此判定 beyond-tail」** 的那个组合 ——
      // 消费方（`windowed-log.js` 的 `probeBeyond`）必须用它，不许只看日志。
      // C-2（2026-12-14）：把「为什么停」分五类记账（'' = 完整扫到末尾；其余见 SCAN_DETAIL）。
      // **必须在 meta 之前声明**：meta 的 `scanDetail` 字段要读它（早先声明在 meta 之后 ⇒ TDZ，
      // 真机 `ReferenceError: Cannot access 'scanDetail' before initialization`）。
      const scanDetail = typeof index.scanDetail === 'string' ? index.scanDetail : ''
      const indexIncomplete = trailingBytes > 0 || index.tailCorrupt === true
      const clamped = to > availableEnd
      const meta = {
        truncated: indexIncomplete,
        clamped,
        tailCorrupt: index.tailCorrupt === true,
        // C-2：帧表提前停止的原因（'' = 完整扫到末尾；`torn-tail` = 追加中，正常）。
        scanDetail,
        availableEnd,
        trailingBytes,
        requestedTo: to,
        got: events.length,
      }
      if (indexIncomplete) {
        stats.truncatedIndex += 1
        stats.truncatedReads += 1
        stats.truncatedByTornTail += scanDetail === 'torn-tail' ? 1 : 0
        stats.truncatedByBadMagic += scanDetail === 'bad-magic' ? 1 : 0
        stats.truncatedByReservedDescriptor += scanDetail === 'reserved-descriptor-bits' ? 1 : 0
        stats.truncatedByReservedBlockType += scanDetail === 'reserved-block-type' ? 1 : 0
        stats.truncatedByShortHeader += scanDetail === 'short-frame-header' ? 1 : 0
        const key = scanDetail === '' ? 'torn-tail' : scanDetail
        if (Object.prototype.hasOwnProperty.call(frameTruncateBy, key)) frameTruncateBy[key] += 1
      }
      if (clamped) stats.clampedReads += 1
      // 非枚举挂载：返回的仍是普通数组（遍历 / JSON / `Array.isArray` 全不变）。
      Object.defineProperty(events, RANGE_READ_META, {
        value: meta, enumerable: false, configurable: true, writable: false,
      })
      lastReadMeta = meta
      // 被收窄说明调用方区间越过了磁盘末尾（内存领先磁盘 / 开放上界）。
      // 这不是错误，但必须留痕：否则「为什么只拿到一半」无从追查。
      if (clamped && events.length > 0) {
        diag( //#FSP:191B5
          `RANGE-CLAMPED id=${shortId(sessionId)} from=${from} to=${to}`
          + ` availableEnd=${availableEnd} trailingBytes=${trailingBytes}`
          + ` truncated=${meta.truncated} events=${events.length}`
          + `（请求越过磁盘末尾，已按磁盘真值收窄）`,
        )
      }
      // 「帧表被提前截断」**不许静默**：`scanZstdFrames` 在坏帧头/torn tail 处停止，
      // 帧表变小 → `availableEnd` 变小 → 越界请求被静默收窄。收窄本身是文档化契约
      // （内存领先磁盘），但必须留痕，否则「为什么只拿到一半」无从追查。
      if (indexIncomplete) {
        diag( //#FSP:19466
          `RANGE-INDEX-TRUNCATED id=${shortId(sessionId)} trailingBytes=${trailingBytes}`
          + ` availableEnd=${availableEnd} tailCorrupt=${meta.tailCorrupt}`
          + ` frames=${index.frames.length}`
          + '（scanZstdFrames 在帧头处停止：尾部不完整帧或坏帧；越界请求已按磁盘真值收窄）',
        )
      }
      diag( //#FSP:195E0
        `RANGE id=${shortId(sessionId)} [${from},${to}) events=${events.length}`
        + ` src=${src}`
        + ` cost=${Date.now() - startedAt}ms frames=${index.frames.length}`
        // 聚合出口：所有「不抛」的异常都在这里留计数（见 `stats`）。
        + ` probeFail=${stats.probeFail} releaseFail=${stats.releaseFail}`
        + ` truncatedIndex=${stats.truncatedIndex} trailing=${trailingBytes}`
        + ` truncatedReads=${stats.truncatedReads} clampedReads=${stats.clampedReads}`
        + ` truncBy(torn=${stats.truncatedByTornTail} magic=${stats.truncatedByBadMagic}`
        + ` desc=${stats.truncatedByReservedDescriptor} block=${stats.truncatedByReservedBlockType}`
        + ` short=${stats.truncatedByShortHeader} last=${scanDetail === '' ? '-' : scanDetail})`
        + ` clamped=${clamped} tailCorrupt=${meta.tailCorrupt}`
        // 索引缓存 / 帧缓存的真实命中与**字节占用**（P0：全局字节预算 + 跨实例 LRU）。
        + ` indexRebuilds=${indexLedger.rebuilds}`
        + ` indexCacheHits=${indexLedger.cacheHits}`
        + ` indexCacheEvictions=${indexLedger.evictions}`
        + ` indexBytes=${globalIndexBytes()}`
        + ` indexPinnedBytes=${globalPinnedBytes()}`
        + ` indexBudget=${indexCacheMaxBytes()}`
        + ` indexCount=${globalBudget.registry.size}`
        + ` instanceIndexes=${indexCache.size}`
        + ` instanceName=${instanceName}`
        + ` indexEvictedByBytes=${indexLedger.evictedByBytes}`
        + ` indexBufferDropped=${indexLedger.bufferDropped}`
        + ` indexBufferReloads=${indexLedger.bufferReloads}`
        + ` frameCacheHits=${frameCacheLedger.hits}`
        + ` frameCacheMisses=${frameCacheLedger.misses}`
        + ` frameCacheSkipOversize=${frameCacheLedger.skipOversize}`
        + ` frameCacheBytes=${frameCacheBytes}`
        + ` frameCacheBudget=${frameCacheMaxBytes()}`
        + ` frameCacheEvictedByBytes=${frameCacheLedger.evictedByBytes}`
        + ` pinned=${pinnedLabel}`
        + ` sloBlocks=${syncBlockLedger.count} sloMaxMs=${syncBlockLedger.maxMs}`
        // 长路径/链接兜底的生效情况（F9/F10）：两者恒为 0 说明本机没触发该路径。
        + ` longPath=${longPathEscalated} symlinkDirs=${symlinkDirsAccepted}`,
      )
      flushSlo()
      return events
    } catch (error) {
      flushSlo()
      // 读到一半文件被移走：**显式缺失**（不是损坏，也不是不完整数据）。
      // 失效缓存并返回 undefined，与 `RANGE-MISS` 同一类语义。
      if (error?.dshFileMissing === true) {
        pathCache.delete(sessionId)
        indexCache.delete(sessionId)
        releaseIndex(index, 'createRangeReader.readRange')
        diag(`RANGE-MISS 会话文件此刻不存在 id=${shortId(sessionId)}（已失效缓存，下次重新定位）`) //#FSP:1A0A5
        return undefined
      }
      // 统一补上会话 id 与耗时后**抛出去**（绝不吞掉、绝不返回 undefined）。
      const base = error instanceof RangeReadError
        ? error
        : new RangeReadError(
          `${RANGE_CODE.INTERNAL} 内部异常 at=range-reader.js:createRangeReader.readRange: ${String(error)}`,
          { cause: error },
        )
      const thrown = new RangeReadError(base.reason, {
        id: shortId(sessionId),
        ...base.ctx,
        size: base.ctx?.size ?? index.sizeAt,
      })
      diag( //#FSP:1A34E
        `RANGE-ERROR id=${shortId(sessionId)} cost=${Date.now() - startedAt}ms`
        + ` frames=${index.frames.length} sizeAt=${index.sizeAt} → ${thrown.message}`,
      )
      throw thrown //#FSP:1A418
    } finally {
      // 不缓存索引的兜底实例（`maxCachedIndexes <= 1`）：本次读完立刻释放，
      // 绝不把 ≈68MB 的 buffer 留在内存里（Round 11 E#3 的 340MB 就是它堆出来的）。
      if (index.uncached === true) releaseIndex(index, 'createRangeReader.readRange(uncached)')
      // 读完**再收敛一次全局预算**：本次读可能通过 `ensureBuffer()` 把丢弃过的 buffer
      // 重新读了回来（记账字节会跳回 ≈65MB）。只在插入时收敛的话，读完的稳态可能
      // 超预算 —— 这里补最后一次，保证 `rangeReaderBudgetStats().globalBytes` 恒 ≤ 预算。
      enforceGlobalIndexBudget()
    }
  }

  // 「等价 API」：返回数组拿不到时（`undefined` / `[]` / 抛错前一瞬）也能取最近一次元信息。
  readRange.lastReadMeta = () => lastReadMeta
  return readRange
}
