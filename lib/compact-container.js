/**
 * 列存**混合容器**：把 `CompactLog` 的列存前缀接成 `session.log` 的只读代理。
 *
 * ## 形态（形态 B 的结构本体）
 *
 * ```
 *                 session.log
 *                      │
 *         ┌────────────┴─────────────┐
 *         │   混合容器（本文件）      │
 *         ├──────────────────────────┤
 *    [0, prefixEnd)             [prefixEnd, total)
 *         │                            │
 *    ┌────┴─────┐                  真尾数组（真事件对象）
 *    │          │
 *  保留集      列存（CompactLog.materialize）
 *  （真身）    （有损，读时打「需回盘」标记）
 * ```
 *
 * 三条必须同时满足的宿主契约（`dsh-session:1479-1490`、`:1553-1556`、`:1603`/`:1671`）：
 *
 * 1. `length` = 总事件数；
 * 2. 下标 = `seq`，且**稠密**（不能有 `undefined` 空洞，宿主有 7 条路径直接
 *    遍历 `log` 取属性、没有一处做空值判断）；
 * 3. **可 `push`**（`seq = log.length`，追加就是 `log.push`）。
 *
 * ## 为什么保留集必须是真身
 *
 * 列存材料化出来的事件是**有损**的（非 surface 的 `message.content` 被清空、
 * 长字符串按内容丢弃）。宿主有几条路径**直接读 `log[seq]` 并消费正文**：
 *
 * | 消费者 | 读什么 | 有损会怎样 |
 * |---|---|---|
 * | `Session.deriveMessages`（`dsh-session:1753-1768`） | `this.log[seq]`，seq 来自 `surface.nodes` | 空正文发给模型 |
 * | `assertDeveloperHeader`（`surface.js:340`） | `log[headerSeq].data.header.tools` | 工具定义丢失 |
 * | `assertToolResultRewrite`（`surface.js:399`） | `log[originalSeq]` 结构比对 | fold 抛错 |
 * | `assertSystemHeadRewrite`（`surface.js:422`） | `log[state.nodes[0]]` | fold 抛错 |
 * | `imageOffloadProjection` | `log[targets[].seq].data.message.content` | `image index 0 does not exist` |
 *
 * 所以保留集（与窗口化共用 `computeWindow` 的同一套判据）走**真身**，
 * 其余才走列存。这样 `deriveMessages` 的字节正确性**不依赖** compact-log 的
 * 保留策略（路线 B）是否已经落定 —— 少省约 2.5% 的事件，换掉一整类依赖。
 *
 * ## 为什么 `Array.isArray(container) === false`
 *
 * 它是 Proxy（target 是普通对象，`ownKeys` 只暴露 `length`）：`Array.isArray`
 * 对非数组 target 的 Proxy 一律 false。仓库里有四处 `Array.isArray` 闸
 * （见 `lib/compact-view.js` 的 `isDenseEventContainer`），必须一起换掉，
 * 否则它们会**静默跳过**（不抛错）。
 *
 * ## `JSON.stringify(container) === '{}'`
 *
 * 这是刻意保留的危险面（与 `CompactLog.asView()` 同款设计）：容器只给
 * 「按元素访问」的消费者用。任何把整个事件数组序列化的地方都必须先
 * `snapshotEvents()`（那条路径已被补丁接管，返回真数组）。
 */

import { isCompactLogContainer } from './compact-view.js'
import { FULL_EVENT_TYPES, isSkeletonEvent, isSlimmedEvent, markSkeleton, markSlimmed, skeletonSourceOf } from './slim-events.js'
import { isShellMarked } from './packed-shell.js'
// A#3：前缀标记必须放行「读面要求真身」的类型（否则 boundary 收缩后必然判假 → surface-forced-real）。
// 权威表来自 `shell-contract`（HARD 行/投影 scopes）与 `slim-events.FULL_EVENT_TYPES`，不自造名单。
import { projectionNeedsPayload, requiresPayload } from './shell-contract.js'
// C1：占位正文判据（`reduced`/`rewrite` 物化事件）——写盘路径的真身判定必须排除它们。
// 依赖方向 `compact-container → compact-log`，后者只依赖 `slim-events`，无环。
import {
  isPlaceholderMaterialized,
  isPlaceholderSeqOf,
  markPlaceholderMaterialized,
} from './compact-log.js'

/**
 * 前缀保留集（`keepEvents`）的**下限**（C2）。
 *
 * 上限 = `max(本值, 估算 surface 区条数 × 2)`：容器拿不到 surface 节点数，
 * 但文件头实测 surface 节点只占全量 **0.4%–3.8%**（`lib/surface-body.js` 的
 * 13 个大会话统计，上界按 4% 取），×2 后取 8% 作为「预期需要回填的真身条数」。
 * 小会话用 8192 兜底，避免上限过小把正常回填拒掉。
 */
const KEEP_EVENTS_MIN_LIMIT = 8192

/** 「surface 区占全量比例」的上界（4%）× 2 = 8%，见 {@link KEEP_EVENTS_MIN_LIMIT}。 */
const KEEP_EVENTS_SURFACE_RATIO = 0.04

/**
 * 启用「前缀材料化缓存」的最大前缀长度。
 *
 * 超过这个量级就不建缓存：`Map<seq, WeakRef>` 的记账本身（约 100~140 B/条）
 * 会盖过收益。实测最大真实会话 10 万条左右，留 4 倍余量。
 */
const MATERIALIZE_CACHE_LIMIT = 400_000

/**
 * 容器层原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * `[<SHIFT>]` 段表示该失败的本质是**下标/偏移位移**（越界、位移、长度不符）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const COMPACT_CODE = Object.freeze({
  /** 入参不是合法下标（非整数 / 负数）：调用方 bug。 */
  OOB: 'SFP-COMPACT-OOB',
  /** `[0, size())` 内但保留集与列存都给不出事件：**内存空洞**（文件头契约 2 禁止）。 */
  HOLE: 'SFP-COMPACT-HOLE',
  /** 列存引用已释放（`record.release()` 之后）仍读前缀。 */
  RELEASED: 'SFP-COMPACT-RELEASED',
  /** `seq` 落在尾部区间，但尾部数组条目不是事件（被 release 清空 / 从未写入）。 */
  TAILGONE: 'SFP-COMPACT-TAILGONE',
  /** `push` 时写时切换钩子缺失（容器按设计只读）。 */
  READONLY: 'SFP-COMPACT-READONLY',
  /** `markPrefix` 没有交出对象（打「需回盘」标记失败）。 */
  BADMARK: 'SFP-COMPACT-BADMARK',
  /**
   * B-R5-3：`push` 重试同一 seq，但**内容不同**（不是幂等重试，而是真冲突）。
   * 旧的同 seq 重试会被当成 HOLE 误抛；内容不同才是真错误。
   */
  PUSH_CONFLICT: 'SFP-COMPACT-PUSH-CONFLICT',
  /** logicalLength 截断期间 push 无法安全落到可见 tail（写保留集失败）→ 显式拒绝。 */
  PUSH_REJECTED: 'SFP-COMPACT-PUSH-REJECTED',
  /** 就地方法写入非事件值 / 壳事件无法安全重绑 → 显式拒绝（不切 target、不留半改）。 */
  INPLACE_NON_EVENT: 'SFP-COMPACT-INPLACE-NON-EVENT',
  INPLACE_TOO_LARGE: 'SFP-COMPACT-INPLACE-TOO-LARGE',
  INPLACE_UNRESOLVED: 'SFP-COMPACT-INPLACE-UNRESOLVED',
  REBASE_TRUNCATED: 'SFP-COMPACT-REBASE-TRUNCATED',
  /** B-R5-2：前缀真身需要按需读盘，但取数失败（未落盘 / 真空洞 / 父文件不可达）。 */
  FETCH_NOT_FLUSHED: 'SFP-COMPACT-FETCH-NOT-FLUSHED',
  /** B-R5-4：`storeRef.value` 与建容器时的 store **不是同一个对象**（被换过）→ 保守判占位。 */
  STORE_MISMATCH: 'SFP-REALAT-STORE-MISMATCH',
  /** P0：`rebaseTail` 入参非法（放大 / 首条不对齐 / 非数组）→ 状态不变，显式失败。 */
  REBASE_INVALID: 'SFP-COMPACT-REBASE-INVALID',
  /** B-R6-4：`existingAt` 取到的是**非事件值**（`null` / 标量）—— 既不是空洞也不是事件。 */
  TARGET_NOT_EVENT: 'SFP-COMPACT-TARGET-NOT-EVENT',
})

/**
 * 保留集（`keepEvents`）**降级码**（`seal-audit` D#5：必须能被外部按常量 import，不能只剩文案模板）。
 *
 * 这三个码**不是抛错码**：数据没丢，只是「不再常驻」（回填真身按 LRU 淘汰）。
 * 因此它们不进 {@link COMPACT_COUNTER_BY_CODE}（那张表只服务 `compactError()` 的抛错路径），
 * 计数走 `counts.keepEventsOverflow` / `counts.keepEventsEvicted`，可见性出口见 {@link statsLine}
 * （由 `lib/windowed-log.js` 的 WINDOW 汇总行打印，见那里的 `compactStatsLine` 消费点）。
 *
 * @example
 * import { KEEP_EVENTS_CODE } from './compact-container.js'
 * const first = line.includes(`code=${KEEP_EVENTS_CODE.OVERFLOW_FIRST}`)
 * // first === true 时说明该会话**首次触顶**保留集上限
 *
 * @type {Readonly<{ OVERFLOW: string, OVERFLOW_FIRST: string, EVICTED: string }>}
 */
export const KEEP_EVENTS_CODE = Object.freeze({
  /** 保留集封顶，开始 LRU 淘汰最旧回填真身（首现 + 每 100 次）。 */
  OVERFLOW: 'SFP-KEEP-EVENTS-OVERFLOW',
  /** **一次性**：本容器首次触顶（便于定位"哪个会话先到上限"）。 */
  OVERFLOW_FIRST: 'SFP-KEEP-EVENTS-OVERFLOW-FIRST',
  /** 具体被淘汰的 seq（首现 + 每 100 次）。 */
  EVICTED: 'SFP-KEEP-EVENTS-EVICTED',
})

/**
 * 原因码 → 计数器字段名（一个码对应一个独立计数器）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const COMPACT_COUNTER_BY_CODE = Object.freeze({
  [COMPACT_CODE.OOB]: 'oob',
  [COMPACT_CODE.HOLE]: 'hole',
  [COMPACT_CODE.RELEASED]: 'released',
  [COMPACT_CODE.TAILGONE]: 'tailgone',
  [COMPACT_CODE.READONLY]: 'readonly',
  [COMPACT_CODE.BADMARK]: 'badmark',
  [COMPACT_CODE.PUSH_CONFLICT]: 'pushConflict',
  [COMPACT_CODE.PUSH_REJECTED]: 'pushRejected',
  [COMPACT_CODE.INPLACE_NON_EVENT]: 'inplaceNonEvent',
  [COMPACT_CODE.INPLACE_TOO_LARGE]: 'inplaceTooLarge',
  [COMPACT_CODE.INPLACE_UNRESOLVED]: 'inplaceUnresolved',
  [COMPACT_CODE.REBASE_TRUNCATED]: 'rebaseTruncated',
  [COMPACT_CODE.TARGET_NOT_EVENT]: 'targetNotEvent',
  [COMPACT_CODE.REBASE_INVALID]: 'rebaseInvalid',
})

/**
 * 计数器的固定顺序段。
 *
 * **错误文案与聚合行共用这一份口径**，否则「日志里看到 hole=3」和「抛了 3 次」
 * 可能对不上。字段名风格与 `range-reader` 的 `probeFail/releaseFail/truncatedIndex`
 * 一致（小驼峰、总数在左、逐码在右）。
 *
 * @param {{ reads: number, oob: number, hole: number, released: number, tailgone: number, readonly: number, badmark: number, keepEventsOverflow: number, keepEventsEvicted: number, fetchNotFlushed: number, compactPushDup: number, pushConflict: number, storeMismatch: number }} counts - 计数器。
 * @returns {string} 形如 `reads=12 oob=0 hole=3 …` 的段落。
 */
/**
 * C-R10b：淘汰类型 top5（`type:count` 逗号连接；空则 `-`）。
 *
 * @param {{ evictedByType: Record<string, number> }} counts - 计数器。
 * @returns {string} 形如 `user/message:12,step/end:8,…`。
 */
/**
 * A#3：该类型的前缀行**必须保持真身**吗（= 不能打骨架标记）？
 *
 * `readAt` 对 `seq < prefixEnd` 的行统一走 `markPrefix`（packed/compact 路径都是打骨架标记）。
 * 但读面 `isGenuineEvent` 首判 `isSkeletonEvent(event)`，一旦这些行升格为 surface（boundary 收缩），
 * 会**必然判假** → 逐条 `surface-forced-real` 回盘（与 payload 是否丢失无关）。
 *
 * 权威名单来源（不自造）：
 *   - `slim-events.FULL_EVENT_TYPES` 与 vendor `persistence-jsonl` 的 FULL_TYPES 同源；
 *   - vendor `:4881` 的额外放行：`agent/inbox/spliced`、`compaction/*`、`image/*`、`session/title*`、`llm/*`；
 *   - `shell-contract.requiresPayload / projectionNeedsPayload`（HARD 行/投影读 payload 的类型）。
 *
 * @param {unknown} type - 事件类型。
 * @returns {boolean} 是否必须真身。
 */
function mustKeepRealType(type) {
  if (typeof type !== "string" || type === "") return false
  if (type === "agent/inbox/spliced") return true
  if (FULL_EVENT_TYPES.has(type)) return true
  if (type.startsWith("compaction/") || type.startsWith("image/")
    || type.startsWith("session/title") || type.startsWith("llm/")) return true
  return requiresPayload(type) === true || projectionNeedsPayload(type) === true
}

function evictedByTypeLine(counts) {
  const entries = Object.entries(counts.evictedByType ?? {})
  if (entries.length === 0) return "-"
  entries.sort((a, b) => b[1] - a[1])
  return entries.slice(0, 5).map(([type, n]) => `${type}:${n}`).join(",")
}

function compactStatsSegment(counts) {
  return `reads=${counts.reads} oob=${counts.oob} hole=${counts.hole}`
    + ` released=${counts.released} tailgone=${counts.tailgone}`
    + ` readonly=${counts.readonly} badmark=${counts.badmark}`
    // C2/B-R5-1：保留集封顶（LRU 淘汰最旧）的次数 / 被淘汰条数。
    + ` keepOverflow=${counts.keepEventsOverflow} keepEvicted=${counts.keepEventsEvicted}`
    // A#3 + E#2：上限口径（base / 实际 limit / pin 数）+ 前缀跳过骨架标记数。
    + ` keepBase=${counts.keepEventsBaseLimitSnapshot} keepLimit=${counts.keepEventsLimitSnapshot} pinned=${counts.pinnedCountSnapshot}`
    + ` markSkipFull=${counts.prefixMarkSkippedFullTypes}`
    // C-R10：surface pin 失效数 / pin-only 超限 / backlog 读触发回填数。
    + ` evictSurface=${counts.keepEvictedForSurfaceNodes} pinnedOnly=${counts.keepEventsPinnedOnly} backlogRefills=${counts.backlogRefills}`
    // C-R10b：写回填跳过数 / 非 surface 淘汰数 / 淘汰类型 top5。
    + ` refillSkip=${counts.refillSkippedEvicted} evictNonSurface=${counts.evictedNonSurface}`
    // BUG-4：前缀写回的**失败**次数（对外返回 false 的条数）+ 越界拒绝条数。
    + ` writeDrop=${counts.writeIndexDropped} writeReject=${counts.writeIndexOutOfRange}`
    + ` evictTop=${evictedByTypeLine(counts)} `
    // C-R10c：边界收缩后新增 pin 条数。
    + ` pinnedByShrink=${counts.pinnedByBoundaryShrink}`
    // E#2b：surface 增长的增量 pin（显式 vs 自动）。
    + ` pinGrowth=${counts.pinnedBySurfaceGrowth} autoPin=${counts.autoPinnedSurface}`
    // B-R10：pin 生命周期（limit 重算 / 僵尸 pin 清理 / 淘汰封印解除）。
    + ` pinRecalc=${counts.pinnedLimitRecomputes} zombiePins=${counts.zombiePinsPurged} evictedCleared=${counts.evictedFlagCleared}`
    // B-R5-3：同 seq 幂等重试被忽略的次数 / 内容冲突次数。
    + ` pushDup=${counts.compactPushDup} pushConflict=${counts.pushConflict}`
    // B-R5-2：前缀按需取数失败（未落盘 / 真空洞 / 父文件不可达）次数。
    + ` fetchNotFlushed=${counts.fetchNotFlushed}`
    // B-R5-4：store 身份失配（保守判占位）次数。
    + ` storeMismatch=${counts.storeMismatch}`
    // E#5/E#2：批式 miss 队列（合并区间数 / 解出事件数 / 退化次数）。
    + ` batchRuns=${counts.batchMissRuns} batchDecoded=${counts.batchMissDecoded}`
    // E#5-fix：同步 flush 次数 / 同步 flush 仍失败次数。
    + ` batchSync=${counts.batchMissSyncFlush} batchSyncMiss=${counts.batchMissSyncFlushMiss}`
    // E-R9-1：自适应取数形态（扩块 / 窄读）。
    + ` batchNarrow=${counts.batchMissNarrow} batchGap=${counts.batchMissGapLimit}`
    + ` batchBridged=${counts.batchMissBridgedGaps} batchWasted=${counts.batchMissWastedEvents}`
    + ` batchCapped=${counts.batchMissBudgetCapped} wasteLimit=${counts.batchMissWasteLimitEvents}`
    + ` bytesPerEvent=${counts.batchMissBytesPerEvent ?? 'n/a'} byteSamples=${counts.batchMissByteSamples}`
    // P0：rebaseTail（收缩）次数 / 丢弃条目数。
    + ` rebases=${counts.containerRebases} rebaseDropped=${counts.rebaseTailDropped} rebaseInvalid=${counts.rebaseInvalid}`
    // A-R8-2：边界 rebase 分桶（packed/compact）+ 边界不一致次数。
    + ` rebasePacked=${counts.boundaryRebasesPacked} rebaseCompact=${counts.boundaryRebasesCompact} boundaryMismatch=${counts.compactBoundaryMismatch}`
    // B-R6：cache 陈旧丢弃 / 重试无从比对 / 非事件槽位。
    + ` cacheStale=${counts.materializeCacheStaleDropped}`
    + ` pushUnverified=${counts.compactPushUnverified} targetNotEvent=${counts.targetNotEvent}`
    // C-W1：join 走增量拼串（零会话级数组）的次数。
    + ` joinChunked=${counts.joinChunked}`
}

/**
 * 造容器层错误。
 *
 * 文案固定字段顺序，便于 grep 与日志解析：
 *
 *     session-firstpaint: code=<CODE> id=<id|-> seq=<seq> limit=<limit> at=<文件:函数名> stats=<聚合计数>
 *
 * `id=-` 表示**容器拿不到会话 id**：`createHybridContainer` 的入参里没有 id
 * （调用方 `windowed-log.js` 的 `state` 只带 `{ target }`），所以用 `-` 显式标出
 * 「不可得」而不是编造一个。定位靠 `at=` 与 `seq=`。
 *
 * `stats=` 段是**抛出那一刻**的累计计数：单看一条报错就能知道「这个码已经触发过几次」，
 * 不必等聚合行。
 *
 * @param {string} code - {@link COMPACT_CODE} 里的原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {object} [detail] - 细节。
 * @param {number | string | undefined} [detail.seq] - 相关 seq。
 * @param {number | undefined} [detail.limit] - 合法上界（`size()`）。
 * @param {string | undefined} [detail.note] - 补充说明（不含可变数据的固定文案）。
 * @param {object | undefined} [detail.counts] - 逐码计数器；给出时会自增并附 `stats=` 段。
 * @returns {Error} 带 `code` / `sfpSeq` 的错误。
 */
function compactError(code, at, { seq, limit, note, counts } = {}) {
  const fields = [`code=${code}`, 'id=-']
  if (seq !== undefined) fields.push(`seq=${String(seq)}`)
  if (limit !== undefined) fields.push(`limit=${String(limit)}`)
  fields.push(`at=${at}`)
  let stats = ''
  if (counts !== undefined) {
    const key = COMPACT_COUNTER_BY_CODE[code]
    if (key !== undefined) counts[key] += 1
    stats = ` stats=${compactStatsSegment(counts)}`
  }
  const error = new Error(
    `session-firstpaint: ${fields.join(' ')}${note === undefined ? '' : ` ${note}`}${stats}`,
  )
  error.code = code
  if (seq !== undefined) error.sfpSeq = seq
  return error
}

/**
 * 造一个列存混合容器。
 *
 * @param {object} options - 选项。
 * @param {object} options.store - `CompactLog`，覆盖 `[0, prefixEnd)`。
 * @param {number} options.prefixEnd - 列存前缀的结束下标（= 尾部真数组起点的 seq）。
 * @param {Map<number, object>} options.keepEvents - 保留集：seq → **真身**事件。
 * @param {object[]} options.tailEvents - 尾部真数组（下标 0 对应 `seq = prefixEnd`）。
 * @param {((seq: number, event: object) => object) | undefined} [options.markPrefix]
 *   列存材料化事件的下发钩子（打「需回盘」标记；返回同一个或包装后的对象）。
 * @param {object} [options.state] - 共享可变状态（`{ target }`，写时切换用）。
 * @param {((kind: string) => void) | undefined} [options.onMutate] - 追加/长度变更钩子。
 * @param {((line: string) => void) | undefined} [options.diag] - 诊断出口（可为空）。
 *   容器自己不打日志，但 B-R5-1/2/4 三个**非抛错**的失败（保留集封顶、按需取数失败、
 *   store 身份失配）必须有一行码可查；调用方把自己的 diag 传进来即可。
 * @param {((seq: number) => (object | undefined)) | undefined} [options.fetch]
 *   前缀真身的**按需读取**函数（同步）：`packed-shell` 的前缀零驻留后，
 *   `materialize(seq)` 会抛 `SHELL-NEEDS-FETCH`，这里用它读回真身（**不缓存**）。
 * @returns {object} 混合容器代理。
 * @param {((from: number, to: number) => (object[] | undefined)) | undefined} [options.fetchRange]
 *   前缀真身的**批式**读取函数（同步，E#5）：`(from, to)` → 事件数组。给了它时，
 *   一次遍历里的 miss 不再逐条取，而是按 `boundedRuns(4096, 192)` 合并区间后一批取回；
 *   miss 期间仍抛 `SHELL-NEEDS-FETCH`（语义不变），微任务收尾后下一次访问即命中。
 *   未提供时退回单条 `options.fetch`（计数 `batchMissFallbackSingle`）。
 * @param {number | Iterable<number> | undefined} [options.surfaceNodes]
 *   C-R10：surface 节点规模。传**数字** = 只用于定 `keepEvents` 上限
 *   `max(4096, ceil(nodes × 0.5))`；传**可迭代 seq** = 同时把这些 seq 永久 **pin**
 * @param {boolean} [options.autoPinSurfaceGrowth]
 *   E#2b：**可选自动模式**。开启后容器在 `admitKeepEvent` 发现「带 `surfaceOp` 的事件」
 *   或 `seq >= prefixEnd` 的行 → 自动 pin（计 `autoPinnedSurface`），无需上层调 `surfaceGrowth()`。
 *   默认关（显式 `surfaceGrowth()` 更可控：只在真正新增 surface 时 pin，pin 集合增长与读面一致）。
 *   （永不 LRU 淘汰，计数 `keepEvictedForSurfaceNodes` 期望恒 0）。拿不到时上限
 *   退回 `max(16384, 8% × prefixEnd)`（真机 2.1 万次淘汰抖动的修复）。
 */
/** 就地方法允许同步物化的最大事件数（超过显式拒绝，避免 10 万前缀阻塞事件循环）。 */
const INPLACE_MAX_EVENTS = 10000

/**
 * 搬位事件的原 seq 元数据。windowed 的 switchInPlaceToTarget 必须按它调用
 * compactRealEventOf(record, originalSeq) 取回真身，而不是按新下标。
 */
export const INPLACE_ORIGINAL_SEQ = Symbol.for('dsh.sessionFirstpaint.inplaceOriginalSeq')
/** 该 target 事件来自无法证明的前缀有损对象，windowed 必须按 originalSeq 解析真身。 */
export const INPLACE_NEEDS_REAL = Symbol.for('dsh.sessionFirstpaint.inplaceNeedsReal')

export function createHybridContainer({
  store,
  prefixEnd,
  keepEvents,
  tailEvents,
  markPrefix,
  state,
  onMutate,
  fetch,
  fetchRange,
  surfaceNodes,
  allowEvictedRefill,
  autoPinSurfaceGrowth,
  onGet,
  diag,
}) {
  const shared = state ?? { target: null }
  /** 只读观测回调：`(seq, event) => void`（数字键 `get` 时触发；窗口侧据此统计调用者直方图）。 */
  if (typeof onGet === 'function') shared.onGet = onGet
  /**
   * 列存的可空引用。
   *
   * 写时切换（`decompact`）之后，前缀已经被材料化进真数组，列存**必须能被回收**
   * —— 它才是内存大头（typed array 的底层 `ArrayBuffer` 不在 V8 堆里，但一样
   * 是常驻）。而闭包变量本身不可从外部置空，所以用一层 `{ value }` 容器。
   */
  /** 列存可空引用；createdStore 记录**建容器时**的 store 身份（B-R5-4 失配校验用）。 */
  const storeRef = { value: store, createdStore: store }
  /** 列存形态：`packed`（ShellSidecar，有 syncBoundary）/ `compact`（CompactLog，没有）。 */
  const storeKind = store !== null && typeof store === 'object' && typeof store.syncBoundary === 'function' ? 'packed' : 'compact'
  shared.storeRef = storeRef
  shared.keepEvents = keepEvents
  shared.tailEvents = tailEvents

  /**
   * 容器侧逐码计数器（**一个码一个计数器**）。
   *
   * 为什么需要：这三个码（`HOLE`/`RELEASED`/`TAILGONE`）按规则必须**抛**，
   * 但抛出之后如果没有计数，「上线后这些码到底会不会触发、触发多少次」就没人
   * 回答得了 —— 只能靠捞异常栈。计数与聚合行就是回答这个问题的出口。
   *
   * ## `reads` 的确切口径（别再自行解释，以这段为准）
   *
   * `reads` = **通过下标校验的读取次数**（分母），因此它包含：
   *   - 随后**抛错**的读取（例如合法区间内的 `HOLE`、`RELEASED`、`TAILGONE` 也会 +1）；
   *   - **数组语义的越界读**（`c[3]` / `c[999]` 这类 `seq >= size()` 的读，它们按
   *     `Array` 契约返回 `undefined` 而不是抛，但**确实通过了下标校验**，也 +1）。
   *
   * 与之相对，`reads` **不包含**：
   *   - 在**下标校验阶段**就抛掉的下标（`realAt(-1)`、`realAt(1.5)` 这类）——
   *     它们计入 `oob`，**不计入** `reads`（校验在前，`counts.reads += 1` 在后）；
   *   - 不经过 `readAt` 的失败（`push` 的 `READONLY`），只计入各自那个码。
   *
   * 一句话：**`reads` 是「走到读路径上」的次数，`oob` 是「没被允许走到读路径」的次数。**
   *
   * @type {{ reads: number, oob: number, hole: number, released: number, tailgone: number, readonly: number, badmark: number, keepEventsOverflow: number, keepEventsEvicted: number, fetchNotFlushed: number, compactPushDup: number, pushConflict: number, storeMismatch: number }}
   */
  const counts = {
    reads: 0,
    oob: 0,
    hole: 0,
    released: 0,
    tailgone: 0,
    readonly: 0,
    badmark: 0,
    /** C2：前缀回填超上限、改为「不回填、按需重读」的条数。 */
    keepEventsOverflow: 0,
    /** B-R5-1：封顶后按 LRU 淘汰的**最旧**回填真身条数（新回填永远留在内存）。 */
    keepEventsEvicted: 0,
    /** C-R10：被淘汰的**surface 节点**条数（设计上恒 0；不为 0 说明 pin 失效）。 */
    keepEvictedForSurfaceNodes: 0,
    /** C-R10：保留集全是 pinned、无法淘汰而暂时超限的次数。 */
    keepEventsPinnedOnly: 0,
    /** C-R10：evictedBacklog 里的 seq 被**读**触发回填成功的次数（E#2 口径）。 */
    backlogRefills: 0,
    /** C-R10b（B 方案）：已淘汰 seq 的**写回填**被跳过的次数（避免「淘汰→回填→再淘汰」）。 */
    refillSkippedEvicted: 0,
    /**
     * BUG-4：前缀写回（`writeIndex`）因 `admitKeepEvent` 判定「不落盘」
     * （目前 = 已淘汰 seq 的写回填跳过）而**失败**的次数。
     *
     * 与 `refillSkippedEvicted` 分开计：后者是**容器内部**的跳过动作，
     * 本计数是**对外承诺失败**的次数（`writeIndex` 返回 false）。
     * 两者正常情况下相等；不等说明有其它路径把写回吞掉了。
     */
    writeIndexDropped: 0,
    /** BUG-4：`writeIndex` 因越界/非法追加位直接拒绝的次数（不进入 `admitKeepEvent`）。 */
    writeIndexOutOfRange: 0,
    /** 对 canonical 索引执行 delete：按无洞契约 no-op 的次数（数据保留）。 */
    deleteIndexNoop: 0,
    /** 用户 bug：onMutate 在**状态已变更后**抛错的次数（容器吞掉并计数，绝不半状态外抛）。 */
    mutateCallbackFails: 0,
    /** C-R10b：被淘汰的**非 surface** 条数（表面节点已 pin，理论上 = keepEventsEvicted）。 */
    evictedNonSurface: 0,
    /** C-R10b：淘汰分类型计数（top5 由 {@link evictedByTypeLine} 汇总）。 */
    evictedByType: Object.create(null),
    /** C-R10c：**边界收缩后**经 `pinSeqs()` 新增的 pin 条数（区别于建容器时的初值）。 */
    pinnedByBoundaryShrink: 0,
    /** E#2b：经 `surfaceGrowth()` 新增的 pin 条数（与 boundary 收缩分开计）。 */
    pinnedBySurfaceGrowth: 0,
    /** E#2b：自动模式（`autoPinSurfaceGrowth`）自动 pin 的 surface 节点条数。 */
    autoPinnedSurface: 0,
    /** B-R10-1：pin 变更后重算 `keepEventsLimit` 的次数。 */
    pinnedLimitRecomputes: 0,
    /** B-R10-1：`rebaseTail` 清理的**僵尸 pin** 条数（pin 的 seq 已不在新前缀内）。 */
    zombiePinsPurged: 0,
    /** B-R10-2：`evictedEver` 封印被解除的次数（pin 升格 / 读回填成功）。 */
    evictedFlagCleared: 0,
    /** A#3：前缀行因「必须真身」而**跳过骨架标记**的条数。 */
    prefixMarkSkippedFullTypes: 0,
    /** E#2：上限快照（供**模块级**聚合行使用；闭包外不可见）。 */
    keepEventsBaseLimitSnapshot: 0,
    keepEventsLimitSnapshot: 0,
    pinnedCountSnapshot: 0,
    /** B-R5-2：前缀真身按需取数失败（未落盘 / 真空洞 / 父文件不可达）的次数。 */
    fetchNotFlushed: 0,
    /** B-R5-3：`push` 同 seq 同内容重试 → 幂等忽略的次数。 */
    compactPushDup: 0,
    /** B-R5-3：`push` 同 seq 但内容不同 → `SFP-COMPACT-PUSH-CONFLICT` 次数。 */
    pushConflict: 0,
    /** logicalLength 截断期间 push 写保留集失败（显式拒绝）次数。 */
    pushRejected: 0,
    /** 就地方法拒绝非事件值/不可重绑壳事件的次数。 */
    inplaceNonEvent: 0,
    inplaceTooLarge: 0,
    inplaceUnresolved: 0,
    rebaseTruncated: 0,
    /** D#5：SFP-KEEP-EVENTS-OVERFLOW-FIRST 是否已发射（布尔，保证幂等/只一次）。 */
    keepEventsOverflowFirstEmitted: false,
    /** E#5：进入批式 miss 队列的 seq 条数（去重后累计）。 */
    batchMissQueued: 0,
    /** E#5：批式 flush 合并出的区间数（每次 flush 累加）。 */
    batchMissRuns: 0,
    /** E#5：批式 flush 真正解出并回填的事件数。 */
    batchMissDecoded: 0,
    /** E#5：无 fetchRange/fetch 可用时退化为单条/放弃的次数。 */
    batchMissFallbackSingle: 0,
    /** E#5-fix：同步 flush（readAt 内立即批读后重试）次数。 */
    batchMissSyncFlush: 0,
    /** E#5-fix：同步 flush 后**仍**拿不到数据、只能抛 SHELL-NEEDS-FETCH 的次数。 */
    batchMissSyncFlushMiss: 0,
    /** E-R9-1：本批按**窄读**（只读 run 本身）处理的区间数。 */
    batchMissNarrow: 0,
    // 审计：`batchMissBlock` **已删除** —— 块读路径（`seq - seq % 4096` 对齐）已移除，
    // dense 情形也只按 run 读（宽度由 `adaptiveRuns` 的浪费封顶约束）。
    /** 自适应：因封顶（读次数预算或浪费比例）下调阈值的次数。 */
    batchMissBudgetCapped: 0,
    /** 自适应：本次使用的空隙阈值（事件数）。 */
    batchMissGapLimit: 0,
    /** 自适应：被空隙合并"桥接"掉的间隙总数（= 请求条数 - 段数）。 */
    batchMissBridgedGaps: 0,
    /** 自适应：夹带的未请求事件总数（浪费量）。 */
    batchMissWastedEvents: 0,
    /** 自适应：窗内最近实测的单次读耗时（ms）/ 单事件耗时（ms），未实测时为 undefined。 */
    batchMissLastReadMs: undefined,
    batchMissLastEventMs: undefined,
    /** 窗口实测的**平均事件解码字节**（EMA）；未测到为 undefined（用 4096 兜底）。 */
    batchMissBytesPerEvent: undefined,
    /** 采样次数（字节估算的样本条数，用于确认"确实在做实测"）。 */
    batchMissByteSamples: 0,
    /** 本次的浪费上限（事件数）= min(成本临界点, 4MB / bytesPerEvent)。 */
    batchMissWasteLimitEvents: 0,
    /** P0：rebaseTail 成功次数。 */
    containerRebases: 0,
    /** P0：rebaseTail 从旧尾部丢弃的条目数（区外 seq 计数）。 */
    rebaseTailDropped: 0,
    /** P0：rebaseTail 非法入参（SFP-COMPACT-REBASE-INVALID）次数。 */
    rebaseInvalid: 0,
    /** A-R8-2：packed 容器的边界 rebase 次数。 */
    boundaryRebasesPacked: 0,
    /** A-R8-2：compact 容器的边界 rebase 次数。 */
    boundaryRebasesCompact: 0,
    /** A-R8-2：外部边界与容器 prefixEnd 不一致的次数（一次性码 SFP-COMPACT-BOUNDARY-STALE）。 */
    compactBoundaryMismatch: 0,
    /** A-R8-2：上面的码是否已发射（一次性幂等）。 */
    compactBoundaryMismatchLogged: false,
    /** B-R5-4：`storeRef.value` 与建容器时 store 不同源 → 保守判占位的次数。 */
    storeMismatch: 0,
    /** B-R6-1：`materializeCache` 命中但版本不符 → 丢弃重建的次数（读面内容一致性）。 */
    materializeCacheStaleDropped: 0,
    /** B-R6-2：`push` 同 seq 重试但本地无从比对（前缀已淘汰）→ 不作冲突判定、幂等忽略的次数。 */
    compactPushUnverified: 0,
    /** B-R6-4：`existingAt` 取到非事件值的次数（`SFP-COMPACT-TARGET-NOT-EVENT`）。 */
    targetNotEvent: 0,
    /** C-W1（2026-12-14）：`join()` 走**增量拼串**（零会话级数组）的次数。 */
    joinChunked: 0,
    /**
     * B-R6-3/C1：`realAtState` 的五种结果分桶（读面/写面口径可观测）。
     * @type {{ real: number, placeholder: number, notFlushed: number, storeMismatch: number, absent: number }}
     */
    realAtByState: { real: 0, placeholder: 0, notFlushed: 0, storeMismatch: 0, absent: 0 },
  }
  /** 让调用方（`windowed-log` 的 `record.state`）也能取到计数，无需新入参。 */
  shared.compactStats = counts

  /**
   * 前缀保留集上限（C2）：`max(8192, ceil(prefixEnd × 8%))`。
   *
   * 为什么需要上限：`writeIndex` 的前缀分支是「正文补全回填真身」的落点，
   * 每回填一条就多一份常驻真身。实测 5 万次前缀写 → `keepEvents.size=50000`，
   * 列存收益归零（等于退回「整份数组常驻」）。上限之外**不再回填**：该 seq 的
   * 读取退回列存/按需重读路径（`readAt` 的 on-demand fetch），**不是**数据丢失。
   */
  /**
   * C-R10：解析 `options.surfaceNodes`（数字 = 只给节点数；可迭代 = seq 集合，同时**pin**）。
   *
   * surface 节点是读面主力（`deriveMessages`/投影/导出按 seq 直取），它们一旦被 LRU
   * 淘汰就会在下一轮读到 miss → 回读抖动（真机 `STALL 5,977ms`）。所以：
   *   - 给了 seq 集合 → 这些 seq 进 `pinnedSeqs`，**永不淘汰**；
   *   - 给了数字 → 只用于定上限（调用方拿不到具体 seq 时的降级）。
   */
  const pinnedSeqs = new Set()
  /** C-R10b（B）：**历史曾被淘汰**的 seq（写回填直接跳过；读触发仍可回填）。 */
  const evictedEver = new Set()
  let surfaceNodeCount
  if (typeof surfaceNodes === 'number' && Number.isFinite(surfaceNodes) && surfaceNodes >= 0) {
    surfaceNodeCount = Math.floor(surfaceNodes)
  } else if (surfaceNodes !== null && surfaceNodes !== undefined && typeof surfaceNodes === 'object'
    && typeof surfaceNodes[Symbol.iterator] === 'function') {
    for (const seq of surfaceNodes) {
      if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 && seq < prefixEnd) pinnedSeqs.add(seq)
    }
    surfaceNodeCount = pinnedSeqs.size
  }
  /**
   * C-R10b：`baseKeepEventsLimit` 是**非 pin 部分**的预算（pin 不占预算）。
   *
   * 真机第 6 次（有 pin）比第 5 次（无 pin）`keepEvicted` 反而从 21,223 升到 24,709，
   * 根因是旧公式 `limit = max(base, pinned + 4096)`：pin 的 6,000 条**吃掉了**预算，
   * 非 pin 部分只剩 4,096 条容量 → 非 surface 历史事件被反复淘汰。
   *
   * 现在：`limit = base + pinnedSeqs.size`（A 方案）。pin **不占**预算，
   * 非 pin 部分始终有完整的 `base` 容量（下限 16,384）。
   */
  const baseKeepEventsLimit = Math.max(
    KEEP_EVENTS_MIN_LIMIT,
    Math.ceil(prefixEnd * KEEP_EVENTS_SURFACE_RATIO),
    // 只给节点数（拿不到具体 seq）时，再按「节点数 × 0.5」兜一层下限。
    surfaceNodeCount === undefined ? 0 : Math.ceil(surfaceNodeCount * 0.5),
  )
  let keepEventsLimit = baseKeepEventsLimit + pinnedSeqs.size
  shared.keepEventsLimit = keepEventsLimit
  counts.keepEventsBaseLimitSnapshot = baseKeepEventsLimit
  counts.keepEventsLimitSnapshot = keepEventsLimit
  counts.pinnedCountSnapshot = pinnedSeqs.size
  shared.keepEventsBaseLimit = baseKeepEventsLimit
  shared.pinnedSeqs = pinnedSeqs

  /**
   * 容器侧聚合输出行。
   *
   * ## 消费者（`seal-audit` D#5：降级不能只有内部计数可见）
   *
   * 本行由 **`lib/windowed-log.js` 的 WINDOW 汇总行**消费：
   * `windowed-log.js:10049-10052` 遍历列存会话记录并 `diag(record.session.log.compactStatsLine)`，
   * 位置在 WINDOW 汇总行之前（避免被它的 `return` 吞掉）。
   *
   * 因此下面这些**降级**指标会随 WINDOW 汇总行一起落盘：
   *   - `keepOverflow=`：保留集触顶次数（数据没丢，只是回填真身开始按 LRU 淘汰）；
   *   - `keepEvicted=`：被淘汰的最旧回填真身条数；
   *   - `cacheStale=` / `pushUnverified=` / `targetNotEvent=` 等 B-R6 口径。
   *
   * `SFP-KEEP-EVENTS-OVERFLOW-FIRST`（一次性）与周期码 `…-OVERFLOW` / `…-EVICTED`
   * 走 `diag` 直出，见 {@link KEEP_EVENTS_CODE}。
   *
   * @returns {string} 形如 `COMPACT-STATS id=- reads=… oob=… hole=… …` 的单行。
   */

  function statsLine() {
    return `COMPACT-STATS id=- ${compactStatsSegment(counts)}`
  }

  /**
   * 抛错并计数（容器内唯一的抛错出口）。
   *
   * @param {string} code - 原因码。
   * @param {string} at - 位置。
   * @param {object} [detail] - 细节（同 {@link compactError}）。
   * @returns {never} 一定抛出。
   */
  function fail(code, at, detail) {
    throw compactError(code, at, { ...detail, counts }) //#FSP:08DA4
  }

  /** 非抛错诊断出口（容器无 diag 通道时降级为 no-op，调用方传了才打）。 */
  const emit = typeof diag === 'function' ? diag : () => {}

  /**
   * 打一行「首次 + 每 100 次」的码（计数器始终累加，日志不被逐条刷屏）。
   *
   * @param {number} total - 该码的累计次数。
   * @param {string} line - 完整诊断行（含唯一码）。
   * @returns {void}
   */
  function emitEvery(total, line) {
    if (total <= 0 || (total !== 1 && total % 100 !== 0)) return
    emit(line)
  }

  /**
   * 前缀材料化缓存：`seq` → `WeakRef(事件)`。`undefined` = 不启用（前缀过大）。
   *
   * ## 为什么必须有（`.107` 首次写盘 8.24 s 的主因之一，实测）
   *
   * 写盘前，宿主与插件会**连续请求整段 `snapshotEvents()`**（`.107` 实测 10 次，
   * STALL trail 里是 `COMPACT-SNAPSHOT ×10`）。`compactSnapshot`
   * （`lib/windowed-log.js:2389-2412`）的实现是逐条 `log[seq]`，而列存的逐条物化
   * **没有跨调用缓存**：底层 store（`ShellSidecar`，`lib/packed-shell.js:256`
   * 的 LRU 只有 2000 行）在任何一次整段遍历里都会被全部翻新。
   *
   * 实测（c6fe563f，100,975 条 / 前缀 94,765）：
   *
   * ```
   * 10 × snapshotEvents(0,total) = 3,027 ms（247~469 ms/次）
   *   其中 store.materialize = 947,650 次 / 2,021 ms
   * 首次 append（写时切换 = decompact 整段物化） = 260 ms / 94,765 次
   * ```
   *
   * 缓存住「物化出来的那个对象」之后：第 2 次起的整段快照只是指针填充
   * （O(n) 数组写入，~10 ms），写时切换也**直接命中缓存**、不再整段重物化 ——
   * 这正是「全量 snapshot ×10 合并成一次」与「decompact 不整段重物化」的落点。
   *
   * ## 为什么是 WeakRef 而不是强引用
   *
   * 强引用 = 整份前缀持久物化常驻（10 万条约 50 MB/会话），而
   * `compactSnapshot` 刻意**不写** `session.eventsSnapshot` 就是为了避免这一点
   * （`lib/windowed-log.js:1252-1265`：一次整段请求会让列存收益当场归零）。
   * WeakRef 让 GC 随时可回收：缓存只对「同一段连续调用」有效，长期常驻为 0。
   *
   * 失效规则（唯一可变的两处）：
   *   - 前缀槽位被 `set`/`defineProperty` 覆盖 → 删该 seq 的缓存（`writeIndex`）；
   *   - 写时切换发生（`shared.target !== null`）→ 整表清空并停用（见 `readAt`）。
   */
  const materializeCache = prefixEnd > 0 && prefixEnd <= MATERIALIZE_CACHE_LIMIT
    ? new Map()
    : undefined

  /**
   * 每个 seq 的「保留集回填版本」（B-R6-1）。
   *
   * `keepEvents` 里的真身补丁被写一次 +1；被 LRU 淘汰时删除（下次重建视为新版本）。
   * `materializeCache` 条目记录创建时的版本，命中时比对：版本不符 = 该 seq 的真身
   * 在条目创建后已被回填/淘汰过 → 缓存副本不再是「当前真身」→ **丢弃重建**。
   * 这解决「淘汰后仍命中淘汰前的 WeakRef 副本，同一 seq 不同时刻读到不同内容」。
   */
  const keepSeqVersion = new Map()

  /**
   * 容器「真身视图」的版本号：回填 / 淘汰 / 追加都会推进（
ealAtState().version）。
   * 调用方可据此判断「两次读之间真身是否变过」（B-R6-1 的读面一致性口径）。
   */
  let truthVersion = 0

  // ==================== E#5：批式 miss 队列 + E#2：淘汰回补 ====================
  //
  // ## 为什么需要（E#5 放大效应）
  //
  // 列存对每个元素单独 `materialize(seq)`，缺列只抛 `SHELL-NEEDS-FETCH`，**没有批次队列**。
  // 于是任何"直接按 seq 抓"的消费方（surface fold、`[...log]`、导出序列化）都是
  // **每条一次单条 rangeRead**（≈5.6 ms）：缺列 5% → 26 s、20% → 106 s。
  //
  // 这里把 miss **登记**进当前批；一次同步遍历结束后（微任务）按
  // `boundedRuns(maxEvents, maxGap)` 合并成区间，一次读一批回填 `keepEvents`。
  // 语义不变：miss 期间仍抛 `SHELL-NEEDS-FETCH`（调用方行为不变），只是**下一次**
  // 访问就能命中。
  /** 待批式回补的 miss seq（去重）。 */
  const pendingMiss = new Set()
  /** 是否已调度微任务收尾（避免每 miss 一次调度）。 */
  let batchFlushScheduled = false
  /** E#2：被 LRU 淘汰、待回补的 seq（读到时并入 {@link pendingMiss}）。 */
  const evictedBacklog = new Set()
  /** 批式合并参数（与 `windowed-log` 的块大小/区间口径一致）。 */
  const BATCH_MAX_EVENTS = 4096
  const BATCH_MAX_GAP = 192

  /** 逻辑尾部（setLength 截断进列存前缀时隐藏物理前缀尾部；undefined=物理长度）。 */
  let logicalLength
  /** 逻辑截断进前缀后，被隐藏的物理区间 [hiddenFrom, hiddenTo)；读写确认前读为 undefined。 */
  let hiddenFrom = Infinity
  let hiddenTo = 0
  /** 截断区间内被重新写入的 seq（push/set），重新可见。 */
  const hiddenRestored = new Set()

  /** 当前事件总数。切换后以真数组为准。 */
  function physicalSize() {
    return shared.target !== null ? shared.target.length : prefixEnd + tailEvents.length
  }
  function size() {
    return logicalLength !== undefined ? Math.min(logicalLength, physicalSize()) : physicalSize()
  }

  /**
   * 取第 seq 条事件（材料化只发生在列存前缀的**非保留**区间）。
   *
   * ## 三分类（用户硬规则：越界 / 合法缺失 / 内存损坏 各走各的出口）
   *
   * | 输入 | 归类 | 行为 |
   * |---|---|---|
   * | 非整数 / 负数 `seq` | **越界**（调用方 bug） | 抛 `SFP-COMPACT-OOB[<SHIFT>]` |
   * | `seq >= size()` | **数组下标语义的越界读**（同 `arr[arr.length]`） | 返回 `undefined`（Array 契约，不抛） |
   * | `[0, size())` 内却取不到事件 | **内存空洞**（文件头契约 2 明确禁止） | 抛 `SFP-COMPACT-HOLE` |
   *
   * 第三类是本次收口的重点：宿主的 7 条遍历路径直接 `log[seq]` 取属性、**没有一处
   * 做空值判断**，这里返回 `undefined` 等于把「数据缺失」伪装成「没有这条」，
   * 故障会出现在下游（空正文进请求体 / fold 抛错 / 静默少条），且**无迹可循**。
   *
   * 计数口径见下方 `counts` 的 JSDoc：**凡通过下标校验进入本函数的读，不论最终返回
   * 还是抛错，都计入 `counts.reads`**（含 `seq >= size()` 的数组语义越界读）；只有
   * 下标校验阶段就失败的才只计 `oob`。
   *
   * @param {number} seq - 下标 = seq。
   * @returns {object | undefined} 事件；**仅当 `seq >= size()`**（数组越界读）时为 `undefined`。
   * @throws {Error} `SFP-COMPACT-OOB[<SHIFT>]` 入参非法 / `SFP-COMPACT-HOLE` 区间内空洞
   *   / `SFP-COMPACT-RELEASED` 列存已释放 / `SFP-COMPACT-TAILGONE` 尾部条目不是事件
   *   / `SFP-COMPACT-BADMARK` 标记钩子未交出对象。
   */
  function readAt(seq) {
    if (!Number.isInteger(seq) || seq < 0) {
      fail(COMPACT_CODE.OOB, 'compact-container.js:readAt', { seq, note: '（下标必须是非负整数）' })
    }
    counts.reads += 1
    const target = shared.target
    if (target !== null) {
      // 已切换：缓存（以及它 WeakRef 指向的对象）不再有意义，顺手整表清掉。
      if (materializeCache !== undefined && materializeCache.size > 0) materializeCache.clear()
      // 已切换成真数组：越界读返回 undefined，与 `Array` 完全一致（这是契约，不是缺失）。
      if (seq >= target.length) return undefined
      const switched = target[seq]
      // ## C3：切换后也要做与切换前**同一套**区间空洞检查（fail-closed）
      //
      // 早先这里直接 `return target[seq]`：`[0, target.length)` 内的空洞会静默返回
      // `undefined`，而宿主的 7 条遍历路径**不做空值判断** → 空正文进请求体 /
      // 静默少条，且无迹可循。切换前同一个洞抛 `SFP-COMPACT-HOLE`，切换后必须一致。
      if (switched === undefined) {
        fail(COMPACT_CODE.HOLE, 'compact-container.js:readAt(switched)', {
          seq,
          limit: target.length,
          note: '（切换后真数组在 [0,length) 内出现空洞）',
        })
      }
      return switched
    }
    const limit = size()
    // 数组下标语义的越界读：`log[log.length]` 在宿主里是合法写法，必须给 undefined。
    if (seq >= limit) return undefined
    // 逻辑截断隐藏的旧物理槽：未重新写入前返回 undefined（不得复活被截断事件）。
    if (seq >= hiddenFrom && seq < hiddenTo && !hiddenRestored.has(seq)) return undefined
    if (seq >= prefixEnd) {
      const tail = tailEvents[seq - prefixEnd]
      if (tail === undefined || tail === null || typeof tail !== 'object') {
        // 区间是合法的（`seq < limit`），却拿不到事件：尾部被 release 清空过，
        // 或有人用 `set` 写进了非事件值 —— 都不能让宿主把它当「没有这条」。
        // C7：`typeof null === 'object'` 会把 `null` 误报成 `object`，这里显式区分。
        const tailKind = tail === undefined ? 'undefined' : tail === null ? 'null' : typeof tail
        fail(COMPACT_CODE.TAILGONE, 'compact-container.js:readAt', {
          seq,
          limit,
          note: `（尾部条目=${tailKind}，tailStart=${prefixEnd}）`,
        })
      }
      // P0（本轮）：尾部条目必须与绝对下标**对齐**（`tail[seq - prefixEnd].seq === seq`）。
      // 旧实现只检查「是对象」，错位/重复 seq 会被静默返回给宿主（7 条遍历路径不做校验）。
      if (tail.seq !== seq) {
        fail(COMPACT_CODE.TAILGONE, 'compact-container.js:readAt(tail-misaligned)', {
          seq,
          limit,
          note: `（尾部条目 seq=${String(tail.seq)} 与下标不符，tailStart=${prefixEnd}）`,
        })
      }
      return tail
    }
    const kept = keepEvents.get(seq)
    if (kept !== undefined) return kept
    const cache = materializeCache
    if (cache !== undefined) {
      const entry = cache.get(seq)
      if (entry !== undefined) {
        // ## B-R6-1：命中必须校验版本；B-R6-3 补充：还必须校验 store 身份
        //
        // - 版本（seq / prefixEnd / 保留集回填版本 / 淘汰世代）不符 → 条目过期；
        // - **store 已释放 / 被换掉**时**绝不能**从缓存"借"到事件：那会绕过
        //   `RELEASED` 的 fail-closed（容器已死却还返回"真身"）。
        // 任一不符 → 丢弃重建（重建路径自己会撞 RELEASED 并抛）。
        const storeIntact = storeRef.value !== undefined
          && (storeRef.createdStore === undefined || storeRef.value === storeRef.createdStore)
        const currentVersion = keepEvents.has(seq) ? (keepSeqVersion.get(seq) ?? 0) : 0
        const activeStore = storeRef.value
        const columnsEpoch = activeStore?.columnsEpoch
        const entryValid = storeIntact
          && activeStore?.columnsStale !== true
          && entry.columnsEpoch === columnsEpoch
          && entry.seq === seq
          && entry.prefixEnd === prefixEnd
          && entry.version === currentVersion
        if (!entryValid) {
          cache.delete(seq)
          counts.materializeCacheStaleDropped += 1
        } else {
          const hit = entry.ref.deref()
          if (hit !== undefined) return hit
          cache.delete(seq) // 已被 GC 回收：删掉死条目，下面重建
        }
      }
    }
    // ## E#2：被 LRU 淘汰过的 seq → 并入批式回补（下一次访问即命中真身）
    //
    // 不改变本次读的语义（仍按既有路径返回列存副本/按需取数）；只是登记到
    // `pendingMiss`，微任务收尾时按 `boundedRuns` 一次补一批。
    if (evictedBacklog.has(seq)) noteMiss(seq)
    const active = storeRef.value
    if (active === undefined) {
      // 列存已被 release 回收，但 `session.log` 仍挂着这个容器 → 读前缀必然空洞。
      // 旧实现在这里返回 undefined，等于把「容器已死」伪装成「这条不存在」。
      fail(COMPACT_CODE.RELEASED, 'compact-container.js:readAt', {
        seq,
        limit,
        note: '（列存 store 已 release，容器不该再被读取）',
      })
    }
    // ## 前缀真身**零驻留**：`materialize` 对「属于物化集合但不在内存」的 seq 抛
    // `SHELL-NEEDS-FETCH`（`needsFetch: true`）。这里按需读回真身（`fetch` 由
    // `windowed-log` 注入的同步 `rangeRead` 包装），**绝不缓存**：取回的真身交给
    // 调用方用完即弃，容器不因此增长（这就是「每页现读、翻走即丢」的落点）。
    // 取不到 → `materializeFrom` 抛 `SHELL-DATA-UNMATERIALIZED`（fail-closed），
    // 这里**原样透传**，绝不返回骨架冒充真身。
    let event
    let fetchedOnDemand = false
    try {
      event = active.materialize(seq)
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.needsFetch !== true) throw error //#FSP:0C1EC
      // ## E#5-fix（方案 A）：miss 先入批，然后**同步 flush + 重试**
      //
      // 同步读路径（`log[seq]`）必须**当次**拿到数据；把回填推迟到微任务会让
      // `[...log]` / surface fold 读到"未回填"状态（`fix-semantics` 隔离探针 ③
      // 的 `type 违规 260 条` / `prefix payload seq … is not resident` 就是这个原因）。
      // 所以这里立即用 `fetchRange` 批读（区间扩整块 → 后续同块 seq 全部命中，
      // N 条 miss 仍是 1 次批读），回填后**重试**；只有仍拿不到才抛。
      counts.batchMissSyncFlush += 1
      noteMiss(seq)
      flushPendingMiss({ sync: true })
      const admittedNow = keepEvents.get(seq)
      if (admittedNow !== undefined) return admittedNow
      counts.batchMissSyncFlushMiss += 1
      if (typeof fetchRange === 'function') throw error //#FSP:0C574
      if (typeof fetch !== 'function' || typeof active.materializeFrom !== 'function') throw error //#FSP:0C5E4
      fetchedOnDemand = true
      event = active.materializeFrom(seq, fetch)
      if (event !== null && typeof event === 'object' && typeof event.then === 'function') {
        throw new Error( //#FSP:0C6B0
          'session-firstpaint: async on-demand fetch is not supported on the synchronous read path'
            + '（readAt 是同步入口，异步读盘会破坏 `log[seq]` 的宿主契约）at=lib/compact-container.js:readAt',
        )
      }
    }
    if (event === undefined) {
      fail(COMPACT_CODE.HOLE, 'compact-container.js:readAt', {
        seq,
        limit,
        note: `（前缀内 seq 既不在保留集也不在列存：keep=${keepEvents.size} prefixEnd=${prefixEnd}）`,
      })
    }
    // ## A#3：**必须真身**的类型（FULL_TYPES / HARD-payload / 投影读 payload）→ 不打骨架标记
    //
    // 读面 `isGenuineEvent` 首判 `isSkeletonEvent(event)`；这些行一旦升格为 surface
    // （boundary 收缩）就会必然判假 → 逐条 `surface-forced-real` 回盘。名单来自
    // shell-contract / slim-events 的权威表（见 `mustKeepRealType`），不自造。
    const mustKeepReal = markPrefix !== undefined && mustKeepRealType(event.type)
    if (mustKeepReal) {
      counts.prefixMarkSkippedFullTypes += 1
      emitEvery(
        counts.prefixMarkSkippedFullTypes,
        `SFP-PREFIX-MARK-SKIPPED-FULL-TYPE seq=${seq} type=${event.type}`
        + ` count=${counts.prefixMarkSkippedFullTypes}（该类型读面要求真身，不打骨架标记）`,
      )
    }
    const marked = markPrefix === undefined || mustKeepReal ? event : markPrefix(seq, event)
    if (marked === undefined || marked === null || typeof marked !== 'object') {
      fail(COMPACT_CODE.BADMARK, 'compact-container.js:readAt', {
        seq,
        limit,
        note: '（markPrefix 没有交出事件对象）',
      })
    }
    // 按需取回的真身**不缓存**（用完即弃）；列存自己造的骨架才进 WeakRef 缓存。
    if (fetchedOnDemand === false && cache !== undefined) {
      cache.set(seq, {
        ref: new WeakRef(marked),
        seq,
        prefixEnd,
        columnsEpoch: active.columnsEpoch,
        version: keepEvents.has(seq) ? (keepSeqVersion.get(seq) ?? 0) : 0,
      })
    }
    // ## E#5：单条 fetch 取回的真身收进保留集（有界），让**下一次访问命中**
    //
    // 批式模式（`fetchRange`）下走不到这里（miss 直接抛，由微任务 flush 回填）；
    // 这里覆盖"只有单条 fetch"的生产形态。骨架/有损对象**不**入保留集：
    // `keepEvents` 的语义是「真身」，塞骨架会制造写盘/读面事故。
    if (fetchedOnDemand === true && shared.target === null && seq < prefixEnd && !isSkeletonEvent(marked)) {
    admitKeepEvent(seq, marked, { fromRead: true })
    }
    return marked
  }

  /** 数组式迭代器（宿主 `[...log]` / `for…of` / `entries()` 都走这里）。 */
  function * iterate() {
    const total = size()
    for (let seq = 0; seq < total; seq += 1) yield readAt(seq)
  }

  /**
   * 取第 seq 条事件**仅当它在内存里已经是可用真身**（写盘守卫用，绝不读盘）。
   *
   * ## 为什么需要这个出口（`.107` 的 7 s 炸弹）
   *
   * 写盘守卫 `repairBatch` 对「判为有损」的事件一律按 seq 从磁盘回盘。
   * 对一个 10 万条会话，整段前缀回盘 = `createRangeReader` 一次全量：
   * **实测 6,975 ms**（48.5k 帧，帧固定开销主导），而且**没有**跨调用缓存
   * （第二次仍是 7,691 ms）。只要某次写盘批次覆盖整个前缀，
   * 「发消息」就被这 7 s 拖死。
   *
   * 但内存里其实有三类**真身**可以直接用，完全不必读盘：
   *   1. 尾部真数组（`seq >= prefixEnd`，设计上就是真身对象）；
   *   2. 保留集（`keepEvents`，正文补全回填的真身）；
   *   3. 列存/旁路里被标为「物化行」的 seq —— 这类事件不会被 `markPrefix`
   *      打骨架标记，因此 `isSkeletonEvent(event) === false` 就是
   *      「与盘上一致」的写入方保证（写盘守卫自己用的也是这条标记判据）。
   *
   * **但「物化行」里有一类不是真身：占位正文**（C1）。`reduced` / `rewrite`
   * 策略物化出来的事件正文是占位/摘要，已记进 `store.placeholderSeqs`。
   * 它们必须返回 `undefined`（=「内存里没有可用真身，按 seq 回盘」），
   * 否则写盘守卫会把空正文当成真身写进磁盘（不可逆）。
   *
   * 判据**与 `needsRepair` 完全同源**：标记是写入方打的，不是靠形状猜。
   *
   * @param {number} seq - 下标 = seq。
   * @returns {object | undefined} 可用真身；**内存里没有可用真身**时 `undefined`。
   *   这里的 `undefined` 语义是「不可用」，**不是**「事件不存在」——调用方
   *   （写盘守卫）据此决定「按 seq 回盘」，绝不能据此认为该 seq 没有事件。
   * @throws {Error} 入参非法时抛 `SFP-COMPACT-OOB[<SHIFT>]`（与 {@link readAt} 同一判据）；
   *   区间内空洞由 {@link readAt} 抛 `SFP-COMPACT-HOLE`，本函数不吞。
   */
  /**
   * `realAt` 的**五态**版本（B-R6-3 / C1）：把「拿不到」拆成可区分的 state。
   *
   * ## 为什么必须拆
   *
   * 旧 `realAt` 把五种完全不同的情况统一折叠成 `undefined`：
   *   1. 越界（`seq >= size()`，数组语义）；
   *   2. 占位正文 / 骨架（正文有损，写盘会丢正文）；
   *   3. store 身份失配（`storeRef` 被换过）；
   *   4. 按需取数失败（`SHELL-NEEDS-FETCH` / `SHELL-DATA-UNMATERIALIZED`：未落盘、
   *      另一进程正在 append、**继承段 seq 只在父文件**）；
   *   5. 形状非法（`null` / 标量）。
   *
   * 写盘面（`write-guard` 的 `repairBatch`）因此无法区分 —— `not-flushed` 会被当成
   * `absent`，而 `absent` 在「新事件」判定里可以放行 → **继承前缀事件被当成新事件
   * 写进子会话文件**（重复 seq、破坏继承契约）。所以这里按语义分五种 state。
   *
   * 语义表：
   *   - `real`：内存里有可用真身，`event` 给出；
   *   - `placeholder`：内存里有事件但正文是占位/骨架（含**克隆安全**的占位 seq 判据）→ 必须回盘；
   *   - `not-flushed`：前缀真身要按需读盘但读不到 → **等/换源**，**不是** absent；
   *   - `store-mismatch`：`storeRef` 与建容器时的 store 不同源 → 保守回盘；
   *   - `absent`：越界 / 形状非法（`RELEASED`/`HOLE`/`TAILGONE` 仍按数据损坏**抛**）。
   *
   * @param {number} seq - 下标。
   * @returns {{ state: 'real' | 'placeholder' | 'not-flushed' | 'store-mismatch' | 'absent', event?: object, version: number }} 状态。
   */
  function realAtState(seq) {
    if (!Number.isInteger(seq) || seq < 0) {
      fail(COMPACT_CODE.OOB, 'compact-container.js:realAt', { seq, note: '（下标必须是非负整数）' })
    }
    /** 记桶并返回状态（`version` = 当前真身视图版本）。 */
    const settle = (state, event) => {
      const bucket = state === 'not-flushed' ? 'notFlushed'
        : state === 'store-mismatch' ? 'storeMismatch'
          : state
      if (bucket in counts.realAtByState) counts.realAtByState[bucket] += 1
      return event === undefined ? { state, version: truthVersion } : { state, event, version: truthVersion }
    }
    // ## B-R5-4 / 补充约束②：store **身份校验**（fail-closed）
    //
    // 占位判据读 `storeRef.value.placeholderSeqs`。若 storeRef 被换成另一个 store
    // （release 之外的重绑 / 陈旧 BY_ID record 复用 / 将来的 swap 路径），占位集合
    // 就不再属于当前容器 → 要么误判占位（拒写），要么漏判（把占位当真身写盘）。
    // 不同源时返回 `store-mismatch`（写面据此**回盘**，唯一不会写错的方向）。
    const activeStore = storeRef.value
    if (activeStore !== undefined && storeRef.createdStore !== undefined
      && activeStore !== storeRef.createdStore) {
      counts.storeMismatch += 1
      emitEvery(
        counts.storeMismatch,
        `SFP-REALAT-STORE-MISMATCH seq=${seq}`
        + '（storeRef 与建容器时的 store 不同源 → 保守判占位，按 seq 回盘）',
      )
      return settle('store-mismatch')
    }
    // ## B-R5-2 / B-R6-3：按需取数失败 → `not-flushed`（**不是** absent）
    let event
    try {
      event = readAt(seq)
    } catch (error) {
      const code = error?.code
      if (code === 'SHELL-NEEDS-FETCH' || code === 'SHELL-DATA-UNMATERIALIZED') {
        counts.fetchNotFlushed += 1
        emitEvery(
          counts.fetchNotFlushed,
          `SFP-COMPACT-FETCH-NOT-FLUSHED seq=${seq} code=${code}`
          + ` count=${counts.fetchNotFlushed}（内存拿不到前缀真身 → 交回盘路径，不抛）`,
        )
        return settle('not-flushed')
      }
      // 其它（HOLE / RELEASED / TAILGONE / BADMARK…）是数据完整性 fail-closed：照旧抛。
      throw error //#FSP:0E9EE
    }
    // 越界（数组语义）/ 形状非法：absent（**不是**数据缺失，读面按 undefined 处理）。
    if (event === undefined || event === null || typeof event !== 'object') return settle('absent')
    // ## C1（P0）：占位正文 ≠ 真身（对象身份判据 + 克隆安全判据）
    if (isPlaceholderMaterialized(event)) return settle('placeholder')
    if (activeStore !== undefined && isPlaceholderSeqOf(activeStore, seq, prefixEnd)) return settle('placeholder')
    if (isSkeletonEvent(event)) return settle('placeholder')
    return settle('real', event)
  }

  /**
   * 兼容出口：`event | undefined`（**默认返回形状绝对不能变**）。
   *
   * `lib/write-guard.js` 的 `usable(log.realAt(seq))` 与 `lib/windowed-log.js` 的
   * `realAt.call(log, seq)` 都把它**当事件用**；返回五态对象会让它们把包装对象
   * 过一遍 `needsRepair`（占位/骨架那支有把壳写盘的风险）。需要状态请用
   * {@link realAtState}（`session.log.realAtState(seq)`）。
   *
   * @param {number} seq - 下标。
   * @returns {object | undefined} 可用真身；否则 `undefined`。
   */
  function realAt(seq) {
    const state = realAtState(seq)
    return state.state === 'real' ? state.event : undefined
  }
  /**
   * ECMAScript **ToIntegerOrInfinity**（`at` / `lastIndexOf` 共用）。
   *
   * C6：`Math.trunc(Number(from)) || 0` 这种写法把 `-0` / `NaN` / `-Infinity`
   * 揉进同一支，与规范不一致，而且各方法各写一遍必然漂移。这里只实现一次：
   *   - `NaN` → `0`；
   *   - `±0` → 原样（保留 `-0`，让 `at(-0.5)` 落到元素 0）；
   *   - `±Infinity` → 原样（调用方各自处理越界）；
   *   - 其余 → `Math.trunc`（向零截断）。
   *
   * @param {unknown} value - 任意值（`Number()` 强制转换后按规范取整）。
   * @returns {number} 整数或 ±Infinity。
   */
  function toIntegerOrInfinity(value) {
    const num = Number(value)
    if (Number.isNaN(num)) return 0
    if (num === 0 || num === Infinity || num === -Infinity) return num
    return Math.trunc(num)
  }

  /**
   * 归一化 `slice` 的起止下标（与 `Array.prototype.slice` 同语义）。
   *
   * @param {number | undefined} from - 起点。
   * @param {number | undefined} to - 终点。
   * @param {number} total - 长度。
   * @returns {{ lo: number, hi: number }} 区间。
   */
  function clampRange(from, to, total) {
    const rawLo = from === undefined ? 0 : Math.trunc(Number(from)) || 0
    const rawHi = to === undefined ? total : Math.trunc(Number(to)) || 0
    const lo = rawLo < 0 ? Math.max(0, total + rawLo) : Math.min(total, rawLo)
    const hi = rawHi < 0 ? Math.max(0, total + rawHi) : Math.min(total, rawHi)
    return { lo, hi: Math.max(lo, hi) }
  }

  /**
   * 数字键写入（`set` 与 `defineProperty` 的**唯一**落点）。
   *
   * ## 为什么必须共用这一条（缺陷：defineProperty 静默丢值）
   *
   * `defineProperty` trap 早先只做了校验就 `return true`（`const seq = Number(property)`
   * 之后再没用过）—— 任何 `Object.defineProperty(session.log, seq, { value: 真身 })`
   * 形式的回填都会**报告成功但值被丢弃**：trap 返回 true 表示「已按描述符定义」，
   * 而 `log[seq]` 仍走 `readAt()` 给出旧值（列存有损副本 / 骨架）→ 空正文进请求体、
   * 进写盘。两条 trap 必须落到同一份存储上，否则「一条生效一条丢弃」这种缺陷
   * 在类型系统里永远看不见。
   *
   * ## 越界判据（缺陷：绝对下标造空洞）
   *
   * 尾部是按**绝对下标**寻址的（`tailEvents[seq - prefixEnd]`）。只判 `seq >= prefixEnd`
   * 就写，会把 `length` 撑大并留下 `undefined` 空洞 —— 宿主有 7 条路径直接遍历
   * `log` 取属性且**不做空值判断**（见文件头契约 2）。所以超出「尾部末尾 + 1」
   * （= `prefixEnd + tailEvents.length`，正好是合法的追加位）一律拒绝。
   *
   * @param {number} seq - 绝对下标（= seq）。
   * @param {unknown} value - 要写入的值。
   * @returns {boolean} 是否写入成功（false → 调用方必须看到失败）。
   */
  /**
   * 通知变更钩子（**状态已提交之后**）。钩子抛错绝不许外抛：容器已变更，
   * 让调用方收到异常只会导致它回滚自己的记录 → 与容器 desync（用户复现的根因）。
   * 失败计入 `mutateCallbackFails`（诊断快照可读），状态保持已提交。
   * @param {string} kind - 变更种类。
   * @returns {void}
   */
  function notifyMutate(kind) {
    if (onMutate === undefined) return
    try {
      onMutate(kind)
    } catch {
      counts.mutateCallbackFails += 1
    }
  }

  function writeIndex(seq, value) {
    // 统一整数/边界校验：`log[attr]` 的 set/defineProperty 与回填共用这一入口。
    // 旧实现：切换后分支完全不校验、未切换尾写不推进版本/不通知 onMutate。
    if (!Number.isInteger(seq) || seq < 0) {
      counts.writeIndexOutOfRange += 1
      return false
    }
    if (shared.target !== null) {
      // 已切换真数组：只允许「已有槽位」或「数组末尾追加位」，越界会造空洞 → 拒绝。
      if (seq > shared.target.length) {
        counts.writeIndexOutOfRange += 1
        return false
      }
      shared.target[seq] = value
      if (seq >= hiddenFrom && seq < hiddenTo) hiddenRestored.add(seq)
      truthVersion += 1
      notifyMutate('write-index-target')
      return true
    }
    if (seq >= prefixEnd) {
      // 合法追加位是 `prefixEnd + tailEvents.length`；再往后就是空洞 → 拒绝。
      if (seq > prefixEnd + tailEvents.length) {
        counts.writeIndexOutOfRange += 1
        return false
      }
      tailEvents[seq - prefixEnd] = value
      if (seq >= hiddenFrom && seq < hiddenTo) hiddenRestored.add(seq)
      truthVersion += 1
      notifyMutate('write-index-tail')
      return true
    }
    // 前缀里的槽位：正文补全（`surface-body`）/ 批式回补都会走这里，
    // 语义与上限（LRU 淘汰最旧 + 计数 + 唯一码）统一在 `admitKeepEvent`。
    // ## BUG-4：必须把「没落盘」如实返回
    //
    // 早先这里无条件 return true：admitKeepEvent 命中已淘汰 seq 的写回填跳过
    // （refillSkippedEvicted）时写回被丢弃，但 writeIndex 仍报告成功 → 调用方
    // （surface-body 的 log[seq] = 真身）继续 replaced++，并可能打上
    // SURFACE_LOADED 终态标记，之后读到的仍是列存有损副本 / 骨架（空正文）。
    // 现在返回 admission 的真实结果，失败计 writeIndexDropped（与内部动作
    // refillSkippedEvicted 分开计）。
    const admitted = admitKeepEvent(seq, value, { fromRead: false })
    if (admitted === true && seq >= hiddenFrom && seq < hiddenTo) hiddenRestored.add(seq)
    if (admitted !== true) {
      counts.writeIndexDropped += 1
      emitEvery(
        counts.writeIndexDropped,
        `SFP-KEEP-EVENTS-WRITE-DROPPED seq=${seq} skipped=${counts.refillSkippedEvicted}`
        + ` dropped=${counts.writeIndexDropped} limit=${keepEventsLimit}`
        + ' at=lib/compact-container.js:writeIndex（前缀写回未落进保留集：调用方必须看到 false）',
      )
    }
    return admitted
  }
  /**
   * 把一个「回填真身」收进保留集（`keepEvents`），并执行**上限 + LRU 淘汰**。
   *
   * 两条入口共用（E#2 要求同一套语义/计数）：
   *   1. `writeIndex` 的前缀写回（`surface-body` 回填真身）；
   *   2. E#5/E#2 的**批式回补** flush（`flushPendingMiss` 一次读一批后回填）。
   *
   * ## 上限语义（B-R5-1）
   *
   * 封顶时淘汰**最旧**的一条（Map 插入顺序），**新的回填永远留在内存**：
   * 「刚回填、马上就要读/写」的那条一定命中。计数 + 唯一码让封顶可观测。
   *
   * @param {number} seq - 前缀内的绝对下标（必须 `< prefixEnd`）。
   * @param {object} value - 真身事件。
   * @param {{ fromRead?: boolean } | undefined} [options] - `fromRead=true` 表示读触发。
   * @returns {boolean} 是否真的把这条写进 `keepEvents`（BUG-4：写路径可能被
   *   `evictedEver` 跳过，调用方必须能区分「已落进保留集」与「被丢弃」）。
   */
  function admitKeepEvent(seq, value, options) {
    const fromRead = options?.fromRead === true
    // ## C-R10b（B）：**已被淘汰过的 seq，写回填直接跳过**
    //
    // 真机 `keepEvicted` 反升 3,486 的直接机制是「淘汰 → surface-body/写路径再次回填 →
    // 再被淘汰」的循环。回填对**读面**有用，但若这条 seq 已经被淘汰过，再存进保留集只会
    // 立刻占用预算并挤掉别人 → 纯抖动。所以写路径（`fromRead !== true`）直接跳过并计数；
    // **读触发**（readAt 按需 / backlog 回填）不受影响 —— 那才是真正需要它的时刻。
    if (!fromRead && allowEvictedRefill !== true && evictedEver.has(seq)) {
      counts.refillSkippedEvicted += 1
      // BUG-4：写回填被跳过 = **没有落进保留集**，必须让调用方看到 false。
      return false
    }
    // ## E#2b（可选自动模式）：surface 节点自动 pin
    //
    // surface 节点的定义是「带 `surfaceOp` 的事件」（`seq >= prefixEnd` 的尾部行也算）。
    // 开启后无需上层调用：任何带 surfaceOp 的回填/读回都会自动 pin 并同步抬 limit。
    // 取舍：自动省一次接线、不会漏 pin；代价是`writeIndex` 里每个带 surfaceOp 的写都会检查一次
    // （O(1) 属性查），且 pin 增长完全由数据驱动（内存上限 = base + pin 数，需监控 pinned=）。
    if (autoPinSurfaceGrowth === true && !pinnedSeqs.has(seq)) {
      const isSurfaceNode = seq >= prefixEnd
        || (value !== null && typeof value === "object" && value.surfaceOp !== undefined)
      if (isSurfaceNode) {
        clearEvictedFlag(seq)
        pinnedSeqs.add(seq)
        counts.autoPinnedSurface += 1
        recomputeKeepEventsLimit()
      }
    }
    if (!keepEvents.has(seq) && keepEvents.size >= keepEventsLimit) {
      counts.keepEventsOverflow += 1
      // ## D#5：首次触顶打**一次性**码，便于定位"哪个会话先到上限"
      //
      // 与下面的周期码分开：这条只在首次出现一次，日志里看到它
      // 就说明「该容器第一次开始降级」（数据没丢，只是不再常驻）。
      // `keepEventsOverflowFirstEmitted` 保证**幂等**（即使 overflow 被外部清零重计也
      // 不会重复发射）。
      if (!counts.keepEventsOverflowFirstEmitted) {
        counts.keepEventsOverflowFirstEmitted = true
        emit(`${KEEP_EVENTS_CODE.OVERFLOW_FIRST} seq=${seq} limit=${keepEventsLimit}`
          + ' at=lib/compact-container.js:writeIndex'
          + '（本容器首次触顶：后续回填改为 LRU 淘汰最旧，数据不丢但不再常驻）')
      }
      emitEvery(
        counts.keepEventsOverflow,
        `${KEEP_EVENTS_CODE.OVERFLOW} seq=${seq} limit=${keepEventsLimit}`
        + ` overflow=${counts.keepEventsOverflow}`
        + '（保留集封顶：淘汰最旧回填真身，新回填仍留内存）',
      )
      // ## C-R10：淘汰 victim **跳过 surface pin**
      //
      // surface 节点一旦被淘汰，下一轮读面（deriveMessages/投影/导出）立即 miss →
      // 回读抖动（真机 2.1 万次 `keepEvicted` 的来源）。它们永久 pin，绝不淘汰；
      // 若全是 pinned（容量被 pin 占满）→ 宁可暂时超限，也不动 surface 真身。
      let evictedSeq
      for (const candidate of keepEvents.keys()) {
        if (pinnedSeqs.has(candidate)) continue
        evictedSeq = candidate
        break
      }
      if (evictedSeq === undefined) {
        counts.keepEventsPinnedOnly += 1
        emitEvery(
          counts.keepEventsPinnedOnly,
          `SFP-KEEP-EVENTS-PINNED-ONLY limit=${keepEventsLimit} pinned=${pinnedSeqs.size}`
          + '（保留集全是 surface pin：宁可暂时超限，也不淘汰 surface 真身）',
        )
      } else {
        // C-R10：pin 不变式守卫（正常路径走不到；若触发说明淘汰选择逻辑被改坏）。
        if (pinnedSeqs.has(evictedSeq)) counts.keepEvictedForSurfaceNodes += 1
        // C-R10b：淘汰分桶（类型 top5 + 非 surface 计数 + 历史被淘汰集合）
        const evictedEvent = keepEvents.get(evictedSeq)
        const evictedType = typeof evictedEvent?.type === 'string' ? evictedEvent.type : '(no-type)'
        counts.evictedByType[evictedType] = (counts.evictedByType[evictedType] ?? 0) + 1
        if (!pinnedSeqs.has(evictedSeq)) counts.evictedNonSurface += 1
        evictedEver.add(evictedSeq)
        keepEvents.delete(evictedSeq)
        counts.keepEventsEvicted += 1
        // ## B-R6-1：淘汰**必须**同时作废该 seq 的物化缓存与版本
        //
        // 只删 `keepEvents` 不清 `materializeCache` 时，`readAt` 会命中淘汰前的
        // WeakRef 副本并把它当"真身"返回 → **同一 seq 不同时刻读到不同内容**
        // （读面 `deriveMessages`/投影/导出首当其冲）。版本表一并清掉，让
        // 「淘汰前创建的条目」在下次命中被判过期（见 readAt 的条目校验）。
        materializeCache?.delete(evictedSeq)
        keepSeqVersion.delete(evictedSeq)
        truthVersion += 1
        // ## E#2：被淘汰的 seq 登记进「待回补」集合
        //
        // 它下次被读到时**不**再走单条 `materializeFrom`，而是并入 E#5 的批式
        // miss 队列（`boundedRuns` 合并区间，一次读一批补回来）。
        evictedBacklog.add(evictedSeq)
        emitEvery(
          counts.keepEventsEvicted,
          `${KEEP_EVENTS_CODE.EVICTED} seq=${evictedSeq} limit=${keepEventsLimit}`
          + ` evicted=${counts.keepEventsEvicted}（淘汰最旧回填真身 + 作废其物化缓存）`,
        )
      }
    }
    keepEvents.set(seq, value)
    truthVersion += 1
    // 回填版本 +1：任何在本次回填之前创建的缓存条目都不再是「当前真身」。
    keepSeqVersion.set(seq, (keepSeqVersion.get(seq) ?? 0) + 1)
    // 该 seq 的物化缓存作废：`keepEvents` 在 `readAt` 里优先，死条目留着只是浪费。
    materializeCache?.delete(seq)
    evictedBacklog.delete(seq)
    // B-R10-2：**读触发**回填成功 → 解除该 seq 的「已淘汰」封印（写回填下次不再被跳过）。
    if (fromRead) clearEvictedFlag(seq)
    // BUG-4：只有真的走到这里才是「已落进 keepEvents」。
    return true
  }

  /**
   * 把一次 miss 登记进**当前批**（去重），并调度一次微任务收尾。
   *
   * 微任务在调用栈排空后执行 —— 那正好是「一次同步遍历已经把所有 miss 都登记完」
   * 的时刻，可以按区间一次读一批。
   *
   * @param {number} seq - 缺正文的 seq。
   * @returns {void}
   */
  function noteMiss(seq) {
    if (pendingMiss.has(seq)) return
    pendingMiss.add(seq)
    counts.batchMissQueued += 1
    if (batchFlushScheduled) return
    batchFlushScheduled = true
    const run = () => {
      batchFlushScheduled = false
      flushPendingMiss()
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else Promise.resolve().then(run)
  }

  // ## #4 清理（2026-12-14）：`boundedRuns` **已删除** —— 已被 `adaptiveRuns` 取代，无调用方。


  /**
   * **自适应读段**（2026-12-14，用户批准：常量兜底 + 窗内实测 + 上下界）。
   *
   * 取代固定 `boundedRuns(seqs, 4096, 192)`：不再用"间隔 ≤ 192 就合并"这种魔法常量，
   * 而是按**代价比较**决定是否跨过一段空隙：
   *
   * - 合并代价 ≈ `gap * perEventMs`（把夹带的未请求事件也算作成本）；
   * - 切开代价 ≈ `perReadMs`（多一次 I/O）；
   * - **`gap * perEventMs < perReadMs` 才合并**。
   *
   * `perEventMs` / `perReadMs` 取**窗内最近实测的滑动平均**（带上下界，见下），
   * 实测缺失用常量兜底。这样既保留了"小空隙合并"的收益，又不会为了几条 seq 读整段。
   *
   * ## 两道封顶（防止阈值被"测偏"后失控）
   * - **读次数预算**：`maxReads = max(8, ceil(seqs.length / 64))`；分段数超预算 → 阈值减半重算。
   * - **浪费比例上限**：夹带的未请求事件总数 ≤ `seqs.length`；超了同样减半重算。
   *
   * @param {number[]} seqs - 升序 seq（调用方已排序）。
   * @param {{ perReadMs?: number, perEventMs?: number }} [opts] - 实测均值（可缺）。
   * @returns {Array<[number, number]>} 区间 `[from, to)` 列表。
   */
/** 一次 flush 内额外解码字节的上界（2026-12-14，用户裁决 4MB）。 */
const WASTE_BYTES_BUDGET = 4 * 1024 * 1024

/** 未测到 bytesPerEvent 时的兜底值（与历史 PER_EVENT_BYTES 同量级）。 */
const WASTE_BYTES_PER_EVENT_FALLBACK = 4096

  function adaptiveRuns(seqs, opts = {}) {
    const PER_READ_BOUND = [1, 50]
    const PER_EVENT_BOUND = [0.001, 0.05]
    const clamp = (value, [lo, hi]) => Math.min(hi, Math.max(lo, value))
    const perReadMs = clamp(typeof opts.perReadMs === 'number' && Number.isFinite(opts.perReadMs)
      ? opts.perReadMs : 5, PER_READ_BOUND)
    const perEventMs = clamp(typeof opts.perEventMs === 'number' && Number.isFinite(opts.perEventMs)
      ? opts.perEventMs : 0.01, PER_EVENT_BOUND)
    /** 单段上限（保留）：避免一个 run 无界增长。 */
    const maxRunEvents = BATCH_MAX_EVENTS
    const maxReads = Math.max(8, Math.ceil(seqs.length / 64))
    /**
     * 按给定"空隙上限"切段。
     *
     * ## #2 修正（2026-12-14，审计第二轮）：段长用事件跨度 `seq - from + 1`
     *
     * 旧写法 `nextLength = last - from + 2`（只是"到上一条为止 + 新增条"，**没算 gap**）：
     * 当 `last-from+2 ≤ 4096` 而 `gap>0` 时，真实段长可到 `4096 + gapLimit`（超上限）。
     *
     * @param {number} gapLimit - 允许合并的最大空隙（事件数）。
     * @returns {Array<[number, number]>} 区间列表。
     */
    const splitWith = (gapLimit) => {
      const runs = []
      let from = -1
      let last = -1
      for (const seq of seqs) {
        if (from < 0) { from = seq; last = seq; continue }
        const gap = seq - last - 1
        // 真实段长 = [from, seq] 的跨度（含被夹带的空隙）。
        const spanLength = seq - from + 1
        if (gap <= gapLimit && spanLength <= maxRunEvents) { last = seq; continue }
        runs.push([from, last + 1])
        from = seq; last = seq
      }
      if (from >= 0) runs.push([from, last + 1])
      return runs
    }
    /**
     * 夹带的未请求事件总数（浪费量）。
     *
     * ## #4 清理：O(runs)，不再是 O(runs × seqs)
     *
     * 旧实现对每个 run 做一次 `seqs.filter(覆盖检查)` ⇒ 最坏 O(runs × len)。
     * `seqs` 升序、无重复、且**被 runs 完全覆盖**，所以：
     *     wasted = Σ(hi - lo) - seqs.length
     * 一次求和即可（与逐 run 统计等价）。
     *
     * @param {Array<[number, number]>} runs - 区间列表。
     * @returns {number} 夹带的未请求事件数。
     */
    const wastedOf = (runs) => {
      let covered = 0
      for (const [lo, hi] of runs) covered += hi - lo
      return Math.max(0, covered - seqs.length)
    }
    // ## 两个**独立**口径（2026-12-15，复核缺陷清单第 4 条）
    //
    // - **单 gap 代价临界点** `costLimit`：只有 `gap * perEventMs < perReadMs` 时，
    //   为跨过这一个空隙多付一次 I/O 才划算 ⇒ 它决定 `gapLimit` 的**逐 gap 上界**。
    // - **整批浪费预算** `wasteLimitEvents`：一次 flush 里**总共**允许夹带多少未请求
    //   事件（由 4MB 字节预算 / bytesPerEvent 换算）⇒ 二分时 `wasted ≤ budget` 的**总约束**。
    //
    // 旧实现 `max(1, min(costLimit, bytesLimit))` 把两者混成一个数：
    // perReadMs=1 / perEventMs=0.05 时 costLimit=20，于是 4MB（≈1024 条）的**整批**
    // 预算被压成 20 条 —— 合并收益被凭空丢掉（第 4 条 ②）。
    const costLimit = Math.max(0, Math.floor(perReadMs / perEventMs))
    // 字节预算换算成**整批**可浪费事件数（4MB 上界；未测到 bytesPerEvent 用兜底）。
    const bytesLimit = typeof opts.bytesPerEvent === 'number' && Number.isFinite(opts.bytesPerEvent) && opts.bytesPerEvent > 0
      ? Math.floor(WASTE_BYTES_BUDGET / opts.bytesPerEvent)
      : Math.floor(WASTE_BYTES_BUDGET / WASTE_BYTES_PER_EVENT_FALLBACK)
    // 整批浪费预算：只由字节预算决定，**不再与单 gap 代价阈值取 min**。
    const wasteLimitEvents = Math.max(0, bytesLimit)
    // 逐 gap 阈值上界：代价临界点与单段上限取小（0 合法：只合并相邻）。
    const maxGapLimit = Math.min(maxRunEvents, costLimit)
    /** 在 gapLimit=h 时是否满足浪费硬约束。 */
    const wasteOkAt = (h) => wastedOf(splitWith(h)) <= wasteLimitEvents
    // 二分：找满足约束的**最大** h ∈ [0, maxGapLimit]（upper_bound）。
    //
    // ## 下界必须是 0（第 4 条 ①）
    // `gap = seq - last - 1`，相邻请求的 `gap === 0`；`gapLimit=0` 仍能合并相邻
    // （`gap <= 0`）且 waste=0。旧实现下界写死 1：`wasteOkAt(1)` 为 false 时二分
    // 找不到可行 h，兜底又钳回 1 ⇒ **带着超预算的浪费放行**。
    let lo = 0
    let hi = maxGapLimit
    let gapLimit = wasteOkAt(maxGapLimit) ? maxGapLimit : 0
    if (!wasteOkAt(maxGapLimit)) {
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (wasteOkAt(mid)) { gapLimit = mid; lo = mid + 1 } else { hi = mid - 1 }
      }
    }
    // 兜底仍按 [0, maxRunEvents] 夹取（0 = 只合并相邻，绝不块读整段）。
    gapLimit = Math.min(maxRunEvents, Math.max(0, gapLimit))
    let runs = splitWith(gapLimit)
    let capped = false
    // 读次数预算：**只记不调**（下调会让阈值反向崩塌）。
    if (runs.length > maxReads) capped = true
    const wasted = wastedOf(runs)
    return {
      runs, gapLimit, capped, maxReads, runCount: runs.length,
      perReadMs, perEventMs, wasted, wasteLimitEvents, bytesPerEvent: opts.bytesPerEvent,
    }
  }

  /**
   * E#5/E#2 收尾：合并区间、**一次读一批**、回填 `keepEvents`。
   *
   * 取数优先级：
   *   1. `options.fetchRange(from, to)`（新接口：一次读一段，真正的批式 I/O）；
   *   2. 只有单条 `fetch` 时逐条取（计数 `batchMissFallbackSingle`；生产上
   *      `windowed-log` 目前只注入 `fetch`，其内部有块级 LRU，仍优于每次全量解码）；
   *   3. 两者都没有 → 只计数，**不伪造数据**。
   *
   * @returns {void}
   */
  // ## #4 清理（2026-12-14）：`missingRunLength` **已删除** —— 块读判据随块路径一起移除，无调用方。

  /**
   * E#5/E#2 收尾：合并区间、**一次读一批**、回填 `keepEvents`。
   *
   * ## 取数形态（E-R9-1 自适应，防 100× 放大）
   *
   * 早先**每个 run 都扩成 4096 整块**：分散 miss（每条一个 run）会变成
   * `runs × 4096` 次解码（200 条分散 ≈ 81.9 万条），并把 `keepEvents` 反复 LRU 淘汰，
   * 反而更慢。现在按稠密度自适应：
   *
   *   - **稠密**（单 run 且真实缺失连续 ≥4 条）→ 扩成对齐整块，一次块读回本；
   *   - **稀疏/单条**（多 run 或缺失长度 <4）→ 只读 **run 本身**（窄读，不扩块）；
   *   - **成本护栏**：块长 > `MAX_SYNC_DECODE = max(8192, 本批 miss×3)` 时**退回窄读**。
   *
   * 计数：`batchMissNarrow`（本批按窄读处理的区间数）；块读形态已删除
   *（`batchMissBlock` 随之移除），改由 `adaptiveRuns` 的阈值/浪费/预算计数观测。
   *
   * ## 取数优先级
   *
   *   1. `options.fetchRange(from, to)`（批读；真正的批式 I/O）；
   *   2. 只有单条 `fetch` 时逐条取（计 `batchMissFallbackSingle`）；
   *   3. 两者都没有 → 只计数，**不伪造数据**。
   *
   * @param {{ sync?: boolean } | undefined} [options] - `sync=true` 表示同步 flush（readAt 内）。
   * @returns {void}
   */
  /**
   * 红线 1（2026-12-14）：从 `pendingMiss` 取**一窗** seq（至多 `BATCH_MAX_EVENTS` 条）。
   *
   * 直接用 Set 的迭代器取前 N 条再删除 —— **不复制整个集合**。
   * 每次 flush 只处理一窗，处理完递归处理下一窗，任一时刻的临时数组都有界。
   *
   * @returns {number[]} 本窗 seq（升序由调用方排序）。
   */
  function takeMissWindow() {
    const out = []
    for (const seq of pendingMiss) {
      out.push(seq)
      pendingMiss.delete(seq)
      if (out.length >= BATCH_MAX_EVENTS) break
    }
    return out
  }

  /**
   * **窗内实测的时钟**（2026-12-14）：优先 `performance.now()`（单调、不受系统时钟跳变影响），
   * 退化 `Date.now()`。可用 `options.nowMs` **注入**（单测/复演），生产不需要传。
   *
   * @param {object} [options] - 透传选项。
   * @returns {() => number} 取时刻的函数（ms）。
   */
  function resolveNowMs(options) {
    if (options !== null && typeof options === 'object' && typeof options.nowMs === 'function') {
      return options.nowMs
    }
    if (typeof performance === 'object' && performance !== null && typeof performance.now === 'function') {
      return () => performance.now()
    }
    return () => Date.now()
  }

  /** `SFP-BATCH-BUDGET-CAPPED` 只打一次（高频路径，避免刷屏）。 */
  let budgetCappedLogged = false

  function flushPendingMiss(options) {
    const sync = options?.sync === true
    const nowMs = resolveNowMs(options)
    if (pendingMiss.size === 0) return
    // ## 红线 1（2026-12-14）：**不把整批 miss 摊成一个无界数组**
    //
    // 旧实现 `[...pendingMiss]`：`pendingMiss` 是「一次同步遍历里所有 miss」的集合，
    // 长度**不设上限**（一次 `[...log]` / 导出 / fold 可以登记几万条）—— 这正是
    // 「会话级完整数组」形态（虽然元素是 seq 而不是事件，仍是无界驻留）。
    //
    // 现在改为**分窗处理**：每次只从集合里取至多 `BATCH_MAX_EVENTS`（=4096）条，
    // 处理完再取下一窗；集合本身就是去重容器，不需要额外快照。
    // 长度边界：本函数内任一时刻的临时 seq 数组 ≤ `BATCH_MAX_EVENTS`。
    const queued = takeMissWindow()
    // 本窗处理完若集合还有剩余，**递归**处理下一窗（每窗 ≤ BATCH_MAX_EVENTS）。
    // 失败/提前 return 时同样把剩余交给下一次微任务，绝不一次性摊开。
    const scheduleRest = () => {
      if (pendingMiss.size === 0) return
      if (typeof queueMicrotask === 'function') queueMicrotask(() => flushPendingMiss(options))
      else Promise.resolve().then(() => flushPendingMiss(options))
    }
    queued.sort((a, b) => a - b)
    // 只补「仍在前缀、仍未回填、未切换」的 seq（遍历期间可能已被别的路径补齐）。
    const wanted = queued.filter((seq) => shared.target === null
      && seq >= 0 && seq < prefixEnd && !keepEvents.has(seq))
    if (wanted.length === 0) { scheduleRest(); return }
    // ## 自适应读段（2026-12-14）：取代固定 `boundedRuns(wanted,4096,192)`
    //
    // **每窗重算** `gapLimit`（用当时的 EMA），绝不缓存成常量 —— 否则又退化成固定阈值。
    // 没测到时用常量兜底（`perReadMs=5` / `perEventMs=0.01`），测到后立即改用实测 EMA。
    const adaptive = adaptiveRuns(wanted, {
      perReadMs: counts.batchMissLastReadMs,
      perEventMs: counts.batchMissLastEventMs,
      // 字节预算用的实测平均事件大小（EMA）；未测到时走 4096 兜底。
      bytesPerEvent: counts.batchMissBytesPerEvent,
    })
    const runs = adaptive.runs
    counts.batchMissBridgedGaps += Math.max(0, wanted.length - runs.length)
    // #4 清理：存的是**事件数**（不是毫秒）→ 改名 `batchMissGapLimit`（`Ms` 后缀只留给真毫秒量）。
    counts.batchMissGapLimit = adaptive.gapLimit
    counts.batchMissWasteLimitEvents = adaptive.wasteLimitEvents
    counts.batchMissBytesPerEvent = typeof adaptive.bytesPerEvent === 'number'
      ? adaptive.bytesPerEvent : counts.batchMissBytesPerEvent
    counts.batchMissWastedEvents += adaptive.wasted
    if (adaptive.capped) {
      // 软目标未达成：**保持阈值不调**，只计数并留下 budget/actual 便于真机核对。
      counts.batchMissBudgetCapped += 1
      if (!budgetCappedLogged) {
        budgetCappedLogged = true
        diag( //#FSP:15C4A
          `SFP-BATCH-BUDGET-CAPPED budget=${adaptive.maxReads} actual=${adaptive.runCount}`
          + ` gapLimit=${adaptive.gapLimit} wanted=${wanted.length} at=lib/compact-container.js:flushPendingMiss`
          + '（读次数预算为软目标：保持当前阈值，不下调）',
        )
      }
    }
    counts.batchMissRuns += runs.length
    // ## 块读路径**已删除**（2026-12-14）
    //
    // 旧实现（E-R9-1）在 `sync && runs.length===1 && denseCount>=4` 时把区间**对齐到 4096 的块**：
    //     blockFrom = runs[0][0] - (runs[0][0] % BATCH_MAX_EVENTS)
    //     blockTo   = blockFrom + BATCH_MAX_EVENTS
    // 为补 denseCount≥4 条就要读整块 4096 条 —— 与红线 1/2（不许整段/块读、禁非必要开销）冲突。
    // 现在**不存在任何 `seq - seq % N` 的对齐读**：dense 情形也只按 run 读
    // （run 的宽度已由 `adaptiveRuns` 的浪费封顶约束）。计数 `batchMissBlock` 随之删除。
    /** @type {Array<[number, number, 'narrow']>} */
    const plan = []
    for (const [lo, hi] of runs) plan.push([lo, hi, 'narrow'])
    for (const [from, to, mode] of plan) {
      counts.batchMissNarrow += 1
      let list
      if (typeof fetchRange === 'function') {
        // ## 窗内实测（2026-12-14）：**只在真的发生读、且读回 >0 条时**更新 EMA。
        // 每次读只多两次 `now()` 调用（纳秒级），相对一次 I/O 可忽略。
        const startedAt = nowMs()
        try {
          list = fetchRange(from, to)
        } catch {
          list = undefined
        }
        const elapsed = nowMs() - startedAt
        const eventsRead = Array.isArray(list) ? list.length : 0
        if (Number.isFinite(elapsed) && elapsed >= 0 && eventsRead > 0) {
          const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value))
          const previousRead = typeof counts.batchMissLastReadMs === 'number'
            ? counts.batchMissLastReadMs : elapsed
          const previousEvent = typeof counts.batchMissLastEventMs === 'number'
            ? counts.batchMissLastEventMs : elapsed / eventsRead
          // EMA：0.8·旧 + 0.2·新（旧值缺失时直接取本次，等价于"第一次即实测"）。
          counts.batchMissLastReadMs = clamp(0.8 * previousRead + 0.2 * elapsed, 1, 50)
          counts.batchMissLastEventMs = clamp(0.8 * previousEvent + 0.2 * (elapsed / eventsRead), 0.001, 0.05)
          // ## bytesPerEvent 的实测（丙方案 + 补采样，2026-12-14）
          // 
          // 实测来源两档，**都是 O(1)**：
          //   ① 读取器直接给出**解压字节数**（`lastReadMeta().bytes` / `decodedBytes`）；
          //   ② 否则按**首 / 中 / 尾三条**采样（用户 2026-12-14 批准）：
          //      `list[0]` / `list[floor((n-1)/2)]` / `list[n-1]`；`n<3` 时按实际条数**去重**（避免重复采同一条）。
          // 
          // ⚠️ 为什么以前几乎恒走 4096 兜底：`windowed-log` 注入的 `rangeRead` 元数据里
          // **没有 bytes 字段**（只有 availableEnd / clamped / truncated / tailCorrupt / scanDetail）
          // ⇒ ① 恒失败 ⇒ 旧实现"就不更新" ⇒ `bytesLimit = 4MB/4096 = 1024` 恒不变。
          // 
          // ② 的代价是**最多三条**序列化（不是整段），且逐条 try/catch：某条抛就跳过该条，全失败则不更新。
          let sampleBytes
          /** 有效采样条数（②路径）；①路径按 1 计。 */
          let sampledCount = 0
          try {
            const meta = typeof fetchRange.lastReadMeta === 'function' ? fetchRange.lastReadMeta() : undefined
            if (meta !== null && typeof meta === 'object') {
              if (typeof meta.bytes === 'number' && Number.isFinite(meta.bytes) && meta.bytes > 0) sampleBytes = meta.bytes / eventsRead
              else if (typeof meta.decodedBytes === 'number' && Number.isFinite(meta.decodedBytes) && meta.decodedBytes > 0) sampleBytes = meta.decodedBytes / eventsRead
            }
          } catch {
            sampleBytes = undefined
          }
          if (typeof sampleBytes !== 'number') {
            // 回退：**首 / 中 / 尾**三条（O(1)，最多 3 次 stringify）。
            const n = list.length
            /** 去重后的采样下标（`n=1` → [0]；`n=2` → [0,1]；`n>=3` → [0,mid,n-1]）。 */
            const indexes = n >= 3
              ? [0, Math.floor((n - 1) / 2), n - 1]
              : Array.from({ length: n }, (_, k) => k)
            let sampledTotal = 0
            for (const index of indexes) {
              try {
                const candidate = list[index]
                if (candidate === null || typeof candidate !== 'object') continue
                const size = Buffer.byteLength(JSON.stringify(candidate))
                if (Number.isFinite(size) && size > 0) { sampledTotal += size; sampledCount += 1 }
              } catch {
                // 该条 stringify 抛 → 跳过它（不影响其余采样）。
              }
            }
            if (sampledCount > 0) sampleBytes = sampledTotal / sampledCount
          }
          if (typeof sampleBytes === 'number') {
            const previousBytes = typeof counts.batchMissBytesPerEvent === 'number'
              ? counts.batchMissBytesPerEvent : sampleBytes
            // EMA（0.8 旧 + 0.2 新），夹到 [64, 65536] 字节。
            counts.batchMissBytesPerEvent = Math.min(65536, Math.max(64, 0.8 * previousBytes + 0.2 * sampleBytes))
            // 语义：**采样条数**（不是采样次数）。
            counts.batchMissByteSamples += sampledCount > 0 ? sampledCount : 1
          }
        }
      }
      if (!Array.isArray(list)) {
        if (typeof fetch !== 'function') {
          counts.batchMissFallbackSingle += to - from
          continue
        }
        list = []
        for (let seq = from; seq < to; seq += 1) {
          counts.batchMissFallbackSingle += 1
          let one
          try {
            one = fetch(seq)
          } catch {
            one = undefined
          }
          if (one !== null && typeof one === 'object') list.push(one)
        }
      }
      for (const event of list) {
        if (event === null || typeof event !== 'object') continue
        const seq = typeof event.seq === 'number' ? event.seq : -1
        if (seq < 0 || seq >= prefixEnd) continue
        // C-R10：只有「被淘汰、且**真的被读**」的 seq 才回填（backlogRefills 口径）
        const wasBacklog = evictedBacklog.has(seq)
        admitKeepEvent(seq, event, { fromRead: true })
        evictedBacklog.delete(seq)
        counts.batchMissDecoded += 1
        if (wasBacklog) counts.backlogRefills += 1
      }
    }
    // 本窗完成：还有剩余就排下一窗（每窗 ≤ BATCH_MAX_EVENTS，临时数组有界）。
    scheduleRest()
  }

  /**
   * P0（`shell-contract` C-R7）：把容器**重挂到新的边界/尾部数组**（收缩边界时调用），
   * 让容器成为尾部数组的**唯一 owner**。
   *
   * ## 缺陷（双 owner）
   *
   * `windowed-log` 收缩边界时新建 `alignedTail`，同时赋给 `store.syncBoundary(…, alignedTail)`
   * 与 `record.tailEvents`；但容器是安装期建的，闭包持有**旧** `prefixEnd`/`tailEvents`
   * （`readAt` 的 `tailEvents[seq - prefixEnd]`、`push` 的追加位都基于旧基准）。收缩后：
   *   (a) 容器继续 `push` 进旧数组 → 对 `store.materialize` 不可见；
   *   (b) `size() = prefixEnd + oldTail.length` 与 `store.totalLength` 两个总数并存；
   *   (c) 下次收缩取真身得 `undefined` → 永久 `SFP-BOUNDARY-SYNC-INCOMPLETE`。
   *
   * ## 契约
   *
   * 调用方把与 store **共享的同一个 `alignedTail` 引用**交进来（不要复制数组）。
   * 本方法先**校验**、再**原子赋值**（失败时状态不变）：
   *   - `newPrefixEnd` 必须是非负整数且 **<= 当前 `prefixEnd`**（只许缩小）；
   *   - `newTailEvents` 必须是数组；非空时首条 `seq` 必须等于 `newPrefixEnd`。
   *
   * @param {number} newPrefixEnd - 新前缀结束下标（= 新 tail 的起始 seq）。
   * @param {object[]} newTailEvents - 新尾部真数组（与 store 共享的同一引用）。
   * @returns {{ prefixEnd: number, tailLength: number }} 新边界（调用方据此校验 store）。
   * @throws {Error} `SFP-COMPACT-REBASE-INVALID` 入参非法（状态不变）。
   */
  function rebaseTail(newPrefixEnd, newTailEvents) {
    // 截断隐藏区存在时，新 tail 与旧隐藏事件无法同时定义清楚；显式拒绝而不是静默复活。
    if (logicalLength !== undefined || hiddenFrom !== Infinity) {
      fail(COMPACT_CODE.REBASE_TRUNCATED, 'compact-container.js:rebaseTail', {
        note: `（logicalLength=${String(logicalLength)} hidden=[${String(hiddenFrom)},${String(hiddenTo)})；先恢复/重建再 rebase）`,
      })
    }
    const invalid = (reason) => {
      fail(COMPACT_CODE.REBASE_INVALID, 'compact-container.js:rebaseTail', {
        note: `（${reason}）`,
      })
    }
    if (!Number.isInteger(newPrefixEnd) || newPrefixEnd < 0) {
      invalid(`newPrefixEnd 必须是非负整数，got=${String(newPrefixEnd)}`)
    }
    if (newPrefixEnd > prefixEnd) {
      invalid(`只许缩小：newPrefixEnd=${newPrefixEnd} > prefixEnd=${prefixEnd}`)
    }
    // R5-01/02：tail 现在可能是**可写覆盖视图**（类数组，Array.isArray === false）。
    // 只要求「对象 + 合法 length + 可按下标取」，不把视图误判成非法入参。
    if (newTailEvents === null || typeof newTailEvents !== 'object'
      || typeof newTailEvents.length !== 'number' || !Number.isSafeInteger(newTailEvents.length)) {
      invalid(`newTailEvents 必须是类数组，got=${newTailEvents === null ? 'null' : typeof newTailEvents}`)
    }
    // 完整连续性/对齐校验（旧实现只校验首条）：tail[i].seq 必须严格等于 newPrefixEnd + i。
    for (let index = 0; index < newTailEvents.length; index += 1) {
      const item = newTailEvents[index]
      const itemSeq = item !== null && typeof item === 'object' ? item.seq : undefined
      if (itemSeq !== newPrefixEnd + index) {
        invalid(`tail[${index}] seq=${String(itemSeq)} 必须等于 ${newPrefixEnd + index}（连续/对齐校验）`)
      }
    }
    // 总长不得放大：收缩只允许「新边界 + 新尾部 <= 旧总长」。
    const oldTail = tailEvents
    const oldTotal = prefixEnd + oldTail.length
    const newEnd = newPrefixEnd + newTailEvents.length
    if (newEnd > oldTotal) {
      invalid(`总长放大：newPrefixEnd=${newPrefixEnd}+tail=${newTailEvents.length}=${newEnd} > oldTotal=${oldTotal}`)
    }
    // ---- 校验通过：原子替换（同一数组引用，双 owner 消失）----
    let dropped = 0
    for (const event of oldTail) {
      const seq = event !== null && typeof event === 'object' ? event.seq : undefined
      if (typeof seq !== 'number' || seq < newPrefixEnd || seq >= newEnd) dropped += 1
    }
    prefixEnd = newPrefixEnd
    tailEvents = newTailEvents
    // rebase 是显式边界变更：新 boundary/tail 必须立即可见，旧逻辑截断/隐藏区间一并清除。
    logicalLength = undefined
    hiddenFrom = Infinity
    hiddenTo = 0
    hiddenRestored.clear()
    shared.tailEvents = tailEvents
    counts.rebaseTailDropped += dropped
    counts.containerRebases += 1
    if (storeKind === "packed") counts.boundaryRebasesPacked += 1
    else counts.boundaryRebasesCompact += 1
    truthVersion += 1
    // ## B-R10-1：清理**僵尸 pin** + 重算上限
    //
    // `rebaseTail` 缩小 `prefixEnd` 后，pin 里 `seq >= newPrefixEnd` 的条目已经落在 tail，
    // 不再需要作为前缀真身保留 → 若不清掉，它们会**占预算不干活**（非 surface 事件被反复
    // 淘汰，旧 bug 的变体回归）。
    let purged = 0
    // ## 红线 1（2026-12-14）：**不再 `[...pinnedSeqs]` 做全量快照**
    //
    // `Set` 在迭代中删除**当前元素**是规范允许的（不会重复访问、不会跳过其余元素），
    // 所以直接就地遍历 + 删除即可，无需先摊成数组。
    // 长度边界：`pinnedSeqs` 是 surface 节点 seq 集合（数百～1,600），本来就不是事件数组；
    // 去掉这份临时副本后，这里**零额外分配**。
    for (const pinnedSeq of pinnedSeqs) {
      if (pinnedSeq < newPrefixEnd) continue
      pinnedSeqs.delete(pinnedSeq)
      purged += 1
    }
    if (purged > 0) {
      counts.zombiePinsPurged += purged
      recomputeKeepEventsLimit()
    }
    // 前缀变短：原属 prefix 的 seq 现在落到 tail，真身来源变了 → 作废旧物化缓存/保留集/回补队列，
    // 由下一次读/写按新基准判定（不猜、不复制）。
    if (materializeCache !== undefined && materializeCache.size > 0) materializeCache.clear()
    // 原属前缀的 seq 现在落进 tail：保留集/淘汰封印/待补队列里的旧状态都必须清掉，
    // 否则 rebase 后仍会按“前缀已淘汰/待补”跳过写回或继续排队（僵尸条目）。
    for (const keptSeq of keepEvents.keys()) {
      if (keptSeq >= newPrefixEnd) {
        keepEvents.delete(keptSeq)
        keepSeqVersion.delete(keptSeq)
      }
    }
    for (const seq of evictedBacklog) if (seq >= newPrefixEnd) evictedBacklog.delete(seq)
    for (const seq of evictedEver) if (seq >= newPrefixEnd) evictedEver.delete(seq)
    for (const seq of pendingMiss) if (seq >= newPrefixEnd) pendingMiss.delete(seq)
    notifyMutate('rebase-tail')
    return { prefixEnd, tailLength: tailEvents.length }
  }

  /**
   * `rebaseTail` 的**统一入口**（A-R8-2）：packed 与 compact 容器共用，用来修复
   * 「`prefixEnd` 是建容器时捕获的常量」这个根因。
   *
   * `windowed-log` 收缩边界时只对 `store.syncBoundary` 生效：`ShellSidecar`(packed) 有，
   * `CompactLog`(compact) **没有**。于是 compact 会话收缩后 `record.prefixLength` 变小、
   * 容器仍把 `[新boundary, 旧boundary)` 当前缀 → 该段被允许骨架/有损物化，而
   * `compactSnapshot` 已把这段当读面要求 `isGenuineEvent` → 每条判假 → 逐条
   * `surface-forced-real` 单条 `rangeRead`（`surfaceDataForcedReal` 暴涨）。
   *
   * 语义（与 `rebaseTail` 相同，只是名字更贴近"改基准"）：
   *   - 给了 `newTailEvents`：等价 `rebaseTail(newPrefixEnd, newTailEvents)`；
   *   - 没给：只允许 `newPrefixEnd === prefixEnd`（幂等 no-op）；否则无法凭空造出
   *     `[newPrefixEnd, 旧tail起点)` 的真身，显式失败 `SFP-COMPACT-REBASE-INVALID`。
   *
   * @param {number} newPrefixEnd - 新前缀结束下标。
   * @param {object[] | undefined} [newTailEvents] - 新尾部数组（与 store 共享的同一引用）。
   * @returns {{ prefixEnd: number, tailLength: number }} 新边界。
   */
  function rebasePrefix(newPrefixEnd, newTailEvents) {
    if (newTailEvents === undefined) {
      if (newPrefixEnd !== prefixEnd) {
        fail(COMPACT_CODE.REBASE_INVALID, 'compact-container.js:rebasePrefix', {
          note: `（只改 prefixEnd 必须给 newTailEvents；got newPrefixEnd=${newPrefixEnd} prefixEnd=${prefixEnd}）`,
        })
      }
      return { prefixEnd, tailLength: tailEvents.length }
    }
    return rebaseTail(newPrefixEnd, newTailEvents)
  }

  /**
   * A-R8-2：外部（`windowed-log`）对边界一致性做一次**对账**。
   *
   * 当 `record.prefixLength` 与容器 `prefixEnd` 不一致时（收缩后未 rebase / 陈旧记录），
   * 容器侧给出**一次性**计数 + 码 `SFP-COMPACT-BOUNDARY-STALE`，把"两种成因"
   * （packed 有 syncBoundary vs compact 没有）从"surfaceDataForcedReal 暴涨"这种
   * 间接现象里区分出来。
   *
   * @param {number} expectedPrefixEnd - 调用方认为的当前边界（`record.prefixLength`）。
   * @returns {boolean} 是否一致。
   */
  function noteBoundaryMismatch(expectedPrefixEnd) {
    if (typeof expectedPrefixEnd !== 'number' || expectedPrefixEnd === prefixEnd) return true
    counts.compactBoundaryMismatch += 1
    if (!counts.compactBoundaryMismatchLogged) {
      counts.compactBoundaryMismatchLogged = true
      emit('SFP-COMPACT-BOUNDARY-STALE'
        + ` expected=${expectedPrefixEnd} actual=${prefixEnd} kind=${storeKind}`
        + ' at=lib/compact-container.js:noteBoundaryMismatch'
        + '（容器 prefixEnd 是建容器时的基准：收缩后必须调 rebasePrefix/rebaseTail）')
    }
    return false
  }
  /**
   * C-R10c：把一批 seq **追加为永久 pin**（边界收缩恢复真身后调用）。
   *
   * 背景：compact 会话边界收缩后，`[新boundary, 旧prefixEnd)` 这段 payload 在建容器时
   * 已被丢弃 → 读面每次强制回盘（真机 `surface-forced-real ×57`）。恢复真身后必须把
   * 这些 seq **pin 住**，否则下一次 LRU 淘汰又丢掉 → 再次强制回盘。
   *
   * 语义：
   *   1. 并入 `pinnedSeqs`（永久、不参与淘汰）；
   *   2. **同步抬高** `keepEventsLimit = baseKeepEventsLimit + pinnedSeqs.size`
   *      （pin 不占预算，但容量必须装得下，否则淘汰循环空转）；
   *   3. 只对**新增** pin 计数 `pinnedByBoundaryShrink`；**幂等**（重复调用返回 0）。
   *
   * @param {Iterable<number>} seqs - 要 pin 的 seq（可迭代整数；越界/非整数项跳过）。
   * @returns {number} 本次**新增**的 pin 条数。
   * @throws {TypeError} 入参不是可迭代对象。
   */
  /**
   * pin 变更后**同步重算**上限：`keepEventsLimit = base + pinnedSeqs.size`（B-R10-1）。
   *
   * pin 不占预算，但容量必须装得下 pin；任何 pin 增删都要走这里，避免"僵尸 pin 占预算"。
   */
  function recomputeKeepEventsLimit() {
    keepEventsLimit = baseKeepEventsLimit + pinnedSeqs.size
    shared.keepEventsLimit = keepEventsLimit
    shared.pinnedSeqs = pinnedSeqs
    counts.keepEventsBaseLimitSnapshot = baseKeepEventsLimit
    counts.keepEventsLimitSnapshot = keepEventsLimit
    counts.pinnedCountSnapshot = pinnedSeqs.size
    counts.pinnedLimitRecomputes += 1
  }

  /**
   * B-R10-2：解除某 seq 的「已淘汰」封印（pin 升格 / 读回填成功时调用）。
   *
   * @param {number} seq - 事件 seq。
   * @returns {void}
   */
  function clearEvictedFlag(seq) {
    if (evictedEver.delete(seq)) counts.evictedFlagCleared += 1
  }

  /**
   * C-R10c / B-R10-1：把一批 seq **追加为永久 pin**（边界收缩恢复真身后调用）。
   *
   * - 并入 `pinnedSeqs`（永久、不参与淘汰）；
   * - **同步重算** `keepEventsLimit = base + pinnedSeqs.size`（pin 不占预算，但容量要装得下）；
   * - **解除**这些 seq 的 `evictedEver` 封印（升格 surface 后写回填不再被跳过，B-R10-2）；
   * - 只对新增 pin 计数 `pinnedByBoundaryShrink`；**幂等**（重复调用返回 0）。
   *
   * @param {Iterable<number>} seqs - 要 pin 的 seq（可迭代整数；越界/非整数项跳过）。
   * @returns {number} 本次**新增**的 pin 条数。
   * @throws {TypeError} 入参不是可迭代对象。
   */
  function pinSeqs(seqs, source) {
    // 来源分桶：`surfaceGrowth()` 传 "surface-growth"；默认按边界收缩计（兼容既有调用方）。
    const growthSource = source === "surface-growth"
    if (seqs === null || seqs === undefined || typeof seqs !== "object"
      || typeof seqs[Symbol.iterator] !== "function") {
      throw new TypeError("pinSeqs expects an iterable of integer seqs") //#FSP:1A96C
    }
    let added = 0
    for (const seq of seqs) {
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq >= prefixEnd) continue
      clearEvictedFlag(seq)
      if (pinnedSeqs.has(seq)) continue
      pinnedSeqs.add(seq)
      added += 1
    }
    if (added > 0) {
      if (growthSource) counts.pinnedBySurfaceGrowth += added
      else counts.pinnedByBoundaryShrink += added
      recomputeKeepEventsLimit()
      emitEvery(
        counts.pinnedByBoundaryShrink,
        `SFP-KEEP-EVENTS-PINNED added=${added} pinned=${pinnedSeqs.size}`
        + ` limit=${keepEventsLimit} at=lib/compact-container.js:pinSeqs`,
      )
    }
    return added
  }

  /**
   * E#2b：**surface 增长**时的增量 pin（新 turn 产生新 surface 节点 / surface 前移）。
   *
   * `windowed-log` 在非 boundary 收缩路径检测到新增 surface seq 后，一行调用即可：
   *
   *     container.surfaceGrowth(newlySurfaceSeqs)
   *
   * 与 `pinSeqs` 的差别只有**来源计数**：本方法计 `pinnedBySurfaceGrowth`
   * （`pinSeqs` 默认计 `pinnedByBoundaryShrink`），便于区分两种增长来源。
   * 其余语义一致：永久 pin、解除 `evictedEver` 封印、同步重算 limit、幂等。
   *
   * @param {Iterable<number>} seqs - 本轮**新增**的 surface seq。
   * @returns {number} 本次新增的 pin 条数。
   */
  function surfaceGrowth(seqs) {
    return pinSeqs(seqs, "surface-growth")
  }


  /**
   * B-R10-1：解除一批 pin（不再永久保留；返回实际解除条数，幂等）。
   *
   * @param {Iterable<number>} seqs - 要解除 pin 的 seq。
   * @returns {number} 本次实际解除的 pin 条数。
   * @throws {TypeError} 入参不是可迭代对象。
   */
  function unpinSeqs(seqs) {
    if (seqs === null || seqs === undefined || typeof seqs !== "object"
      || typeof seqs[Symbol.iterator] !== "function") {
      throw new TypeError("unpinSeqs expects an iterable of integer seqs") //#FSP:1B137
    }
    let removed = 0
    for (const seq of seqs) {
      if (typeof seq !== "number") continue
      if (pinnedSeqs.delete(seq)) removed += 1
    }
    if (removed > 0) recomputeKeepEventsLimit()
    return removed
  }




  /**
   * 写时切换钩子：把追加转交给切换后的真数组。
   *
   * 容器一旦被 `push`，就不再是 `session.log` 了（`lib/windowed-log.js` 的
   * `decompact` 会把 log 换成真数组并 re-point `surfaceManager.log`）。
   * 但 `push` 是**正在穿过容器**的调用，不能丢，所以由 `onMutate` 把
   * 切换后的目标数组写回 `shared.target`，这里再落到那份数组上。
   *
   * @param {object[]} items - 待追加事件。
   * @returns {number} 追加后的长度。
   */
  /**
   * 取「同 seq 的本地已有值」用于 `push` 重试判重（B-R6-4）。
   *
   * 四态，**不允许**把「空洞」「非事件值」「本地无从比对」混成 `undefined` 再误判冲突：
   *   - `{ kind: 'event', value }`：槽位里是事件对象（可做内容比较）；
   *   - `{ kind: 'hole' }`：该 seq 槽位确实是空洞（`undefined`）→ 数据损坏，抛 HOLE；
   *   - `{ kind: 'not-event', value }`：非事件值（`null` / 标量）→ `SFP-COMPACT-TARGET-NOT-EVENT`；
   *   - `{ kind: 'unknown' }`：本地**无从比对**（前缀已被 LRU 淘汰/未回填、或越界）。
   *
   * @param {number} seq - 绝对下标。
   * @returns {{ kind: 'event' | 'hole' | 'not-event' | 'unknown', value?: unknown }} 槽位状态。
   */
  function existingSlot(seq) {
    const classify = (value) => {
      if (value === undefined) return { kind: 'hole' }
      if (value === null || typeof value !== 'object') return { kind: 'not-event', value }
      return { kind: 'event', value }
    }
    if (shared.target !== null) {
      if (seq < 0 || seq >= shared.target.length) return { kind: 'unknown' }
      return classify(shared.target[seq])
    }
    if (seq >= prefixEnd) {
      if (seq >= prefixEnd + tailEvents.length) return { kind: 'unknown' }
      return classify(tailEvents[seq - prefixEnd])
    }
    const kept = keepEvents.get(seq)
    // 前缀被淘汰/未回填：本地没有可比对的对象 → 「未知」，**不是**「已存在且不同」。
    if (kept === undefined) return { kind: 'unknown' }
    return classify(kept)
  }

  /**
   * 稳定 JSON（B-R6-2）：**键排序 + 忽略 `undefined` 字段 + 数字按值**。
   *
   * 旧的 `JSON.stringify` 逐字节比较会把「同内容不同键序」「一边有 `undefined`
   * 字段」判成不同 → 宿主重试被误判 `PUSH-CONFLICT`，永久失败。事件契约是 JSON
   * 可序列化，所以这里做一个规范化的 stringify（不追求与 JSON 文本逐字节一致）。
   *
   * @param {unknown} value - 任意值。
   * @returns {string} 规范化文本。
   */
  function canonicalJson(value) {
    if (value === undefined) return 'undefined'
    if (value === null) return 'null'
    const kind = typeof value
    if (kind !== 'object') {
      if (kind === 'number') return Number.isFinite(value) ? String(value) : `#${String(value)}`
      return JSON.stringify(value)
    }
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }

  /**
   * 两条事件内容是否等价（稳定比较，见 {@link canonicalJson}）。
   *
   * @param {unknown} a - 事件 A。
   * @param {unknown} b - 事件 B。
   * @returns {boolean} 是否等价。
   */
  function sameEventContent(a, b) {
    try {
      return canonicalJson(a) === canonicalJson(b)
    } catch {
      // 不可序列化（循环引用 / getter 抛错）：保守判「不同」，让调用方看到 PUSH-CONFLICT。
      return false
    }
  }

  /** 截断隐藏区已全部恢复到 prefixEnd 时，把逻辑长度“落地”为物理长度（tail 物理对齐），清隐藏。 */
  function settleHiddenIfComplete() {
    if (logicalLength === undefined || hiddenFrom === Infinity) return
    const visible = logicalLength
    // 只有长度回到 prefixEnd 之后才可能整体落地；未回到 prefixEnd 时前缀尾部仍不可见。
    if (visible < prefixEnd) return
    // [hiddenFrom, visible) 内所有隐藏 seq 必须已经重新写入；否则仍有未恢复截断。
    const stop = Math.min(hiddenTo, visible)
    for (let seq = hiddenFrom; seq < stop; seq += 1) {
      if (!hiddenRestored.has(seq)) return
    }
    // 物理 tail 对齐到可见长度：丢弃逻辑上已被截断的旧 tail，再清逻辑/隐藏状态。
    tailEvents.length = Math.max(0, visible - prefixEnd)
    logicalLength = undefined
    hiddenFrom = Infinity
    hiddenTo = 0
    hiddenRestored.clear()
  }

  function pushItems(items) {
    // 写时切换已发生：前缀物化缓存不再被读取，立刻整表释放（WeakRef 本来也能被
    // GC 回收，这里只是不等 GC）。
    if (shared.target !== null && materializeCache !== undefined && materializeCache.size > 0) {
      materializeCache.clear()
    }
    // ## C4 + B-R5-3：两条分支共用同一套 seq 校验，且**同 seq 重试是幂等的**
    //
    // C4：早先只有原地追加分支校验 `item.seq === size()`，切换后分支直接
    // `target.push(item)` —— 错 seq 会被静默接受。
    //
    // B-R5-3：但宿主 `persistBatch` 失败后会**用相同 seq 重试**（同一批再 append），
    // 旧实现 `item.seq !== size()` 一刀切成 `SFP-COMPACT-HOLE` → append 直接失败，
    // 重试永远不可能成功。正确语义按 seq 分三种：
    //   - `item.seq < size()`：重试/回放。同内容 → **幂等忽略**（计 `compactPushDup`，长度不变）；
    //     不同内容 → 真冲突，抛 `SFP-COMPACT-PUSH-CONFLICT`；
    //   - `item.seq === size()`：正常追加；
    //   - `item.seq > size()`：跳号 → 真空洞，抛 `SFP-COMPACT-HOLE`。
    let appended = 0
    for (const item of items) {
      const seq = size()
      // P0（本轮）：非法 seq（非对象/非整数/负数）以前会落进 `existingSlot(-1)` 的
      // `unknown` 分支被静默吞掉（返回旧长度）。这里先显式拒绝，只有合法但本地无副本的
      // `unknown` 才保留 B-R6-2 的幂等忽略语义。
      if (item === null || typeof item !== 'object' || !Number.isInteger(item.seq) || item.seq < 0) {
        fail(COMPACT_CODE.OOB, 'compact-container.js:pushItems', {
          seq: typeof item?.seq === 'number' ? item.seq : undefined,
          note: `（push item.seq 必须是非负整数，got=${String(item?.seq)}）`,
        })
      }
      if (item.seq < seq) {
        const slot = existingSlot(item.seq)
        // B-R6-4：空洞 / 非事件值各有独立码，只有「两边都是事件且内容不同」才是冲突。
        if (slot.kind === 'hole') {
          fail(COMPACT_CODE.HOLE, 'compact-container.js:pushItems', {
            seq: item.seq,
            limit: seq,
            note: '（同 seq 重试时发现本地槽位是空洞：数据已损坏，不许静默覆盖）',
          })
        }
        if (slot.kind === 'not-event') {
          fail(COMPACT_CODE.TARGET_NOT_EVENT, 'compact-container.js:pushItems', {
            seq: item.seq,
            limit: seq,
            note: `（槽位值=${slot.value === null ? 'null' : typeof slot.value}，不是事件对象）`,
          })
        }
        if (slot.kind === 'event') {
          if (sameEventContent(slot.value, item)) {
            counts.compactPushDup += 1
            continue
          }
          fail(COMPACT_CODE.PUSH_CONFLICT, 'compact-container.js:pushItems', {
            seq: item.seq,
            limit: seq,
            note: '（同 seq 重试但内容不同：不是幂等回放，拒绝覆盖已存在的事件）',
          })
        }
        // ## B-R6-2：本地**无从比对**时不许判冲突
        //
        // `unknown` = 该 seq 在前缀里但真身已被 LRU 淘汰 / 从未回填（本地没有可比对
        // 的副本）。此时把它判成 `PUSH-CONFLICT` 会让宿主重试**永久失败**；容器自己
        // 也无法在这里回盘（`push` 没有读盘能力）。所以：记 `compactPushUnverified`
        // 并幂等忽略，**交调用方按需回盘比对**（写盘守卫/窗口层有 rangeReader）。
        counts.compactPushUnverified += 1
        continue
      }
      if (item === null || typeof item !== 'object'
        || typeof item.seq !== 'number' || item.seq !== seq) {
        fail(COMPACT_CODE.HOLE, 'compact-container.js:pushItems', {
          note: `compact log push seq mismatch: expect ${seq}, got ${String(item?.seq)}`,
        })
      }
      if (logicalLength !== undefined) {
        // 逻辑截断期间：seq 是 size()（逻辑末尾）。必须写进可见存储并推进逻辑长度，
        // 不能直接 `tailEvents.push`（可能落到 prefix 之前的不可见 tail）。
        const ok = writeIndex(seq, item)
        if (!ok) {
          fail(COMPACT_CODE.PUSH_REJECTED, 'compact-container.js:pushItems', {
            seq,
            note: `（logicalLength=${logicalLength} 截断期间 push 无法写入可见存储）`,
          })
        }
        logicalLength = Math.min(seq + 1, physicalSize())
        settleHiddenIfComplete()
      } else if (shared.target !== null) shared.target.push(item)
      else {
        tailEvents.push(item)
        if (seq >= hiddenFrom && seq < hiddenTo) hiddenRestored.add(seq)
      }
      appended += 1
    }
    if (appended > 0) truthVersion += 1
    if (shared.target !== null) return shared.target.length
    // 只记账（写时切换的旧钩子不再需要）；**不** decompact。
    if (appended > 0) notifyMutate('push-append')
    return size()
  }

  /** 就地变更的原子实现：先物化可见数组，变换后切到真数组，绝不留半改状态。 */
  function replaceVisible(transform) {
    const total = size()
    // P2：同步物化全前缀会阻塞事件循环；超过门槛在**改动前**显式拒绝。
    if (total > INPLACE_MAX_EVENTS) {
      fail(COMPACT_CODE.INPLACE_TOO_LARGE, 'compact-container.js:replaceVisible', {
        seq: total,
        note: `（total=${total} > INPLACE_MAX_EVENTS=${INPLACE_MAX_EVENTS}：拒绝就地全量物化）`,
      })
    }
    const current = new Array(total)
    const inPlaceNeedsReal = new Set()
    for (let seq = 0; seq < total; seq += 1) {
      let event
      try { event = readAt(seq) } catch (error) {
        if (error?.code === 'SHELL-NEEDS-FETCH' || error?.code === 'SHELL-DATA-UNMATERIALIZED') {
          fail(COMPACT_CODE.INPLACE_UNRESOLVED, 'compact-container.js:replaceVisible', { seq, note: '（前缀真身需回盘，就地方法不静默物化）' })
        }
        throw error //#FSP:1DCB2
      }
      // 前缀事件若无法证明是真身，不在此处把空正文当真身；保留 originalSeq + NEEDS_REAL，
      // 由 windowed 在切换前/switchInPlaceToTarget 中按原 seq 解析真身。
      let needsReal = false
      if (seq < prefixEnd) {
        const state = realAtState(seq)
        if (state.state !== 'real' && !isSkeletonEvent(event) && !isSlimmedEvent(event)) {
          needsReal = true
          counts.inplaceUnresolved += 1
        }
      }
      current[seq] = event
      if (needsReal) inPlaceNeedsReal.add(seq)
    }
    const next = transform(current)
    const bound = new Array(next.length)
    for (let seq = 0; seq < next.length; seq += 1) {
      const event = next[seq]
      if (event === null || typeof event !== 'object' || typeof event.type !== 'string' || !Number.isInteger(event.seq)) {
        fail(COMPACT_CODE.INPLACE_NON_EVENT, 'compact-container.js:replaceVisible', { seq, note: '（就地方法只接受事件对象）' })
      }
      if (isShellMarked(event)) {
        fail(COMPACT_CODE.INPLACE_NON_EVENT, 'compact-container.js:replaceVisible', { seq, note: '（packed 壳事件无法安全重绑 seq；拒绝就地搬位）' })
      }
      const needsReal = inPlaceNeedsReal.has(event.seq)
      if (event.seq === seq && !needsReal) { bound[seq] = event; continue }
      // 保留属性描述符/非枚举/惰性 getter，并重绑 seq；所有 WeakSet 标记必须显式迁移。
      const clone = Object.create(Object.getPrototypeOf(event))
      const descriptors = Object.getOwnPropertyDescriptors(event)
      descriptors.seq = { ...(descriptors.seq ?? { enumerable: true }), value: seq }
      Object.defineProperties(clone, descriptors)
      // 原 seq 来源：windowed 解析骨架/瘦身/有损事件时必须按它回盘，不能按新下标。
      Object.defineProperty(clone, INPLACE_ORIGINAL_SEQ, {
        value: event.seq, configurable: true, enumerable: false, writable: false,
      })
      if (needsReal) Object.defineProperty(clone, INPLACE_NEEDS_REAL, { value: true, configurable: true, enumerable: false })
      if (isSkeletonEvent(event)) markSkeleton(clone, skeletonSourceOf(event))
      if (isSlimmedEvent(event)) markSlimmed(clone)
      if (Object.isFrozen(event)) Object.freeze(clone)
      bound[seq] = clone
    }
    shared.target = bound
    logicalLength = undefined
    hiddenFrom = Infinity
    hiddenTo = 0
    hiddenRestored.clear()
    truthVersion += 1
    notifyMutate('in-place')
    return bound
  }

  const methods = {
    at(index) {
      const total = size()
      // ## C5：先 ToIntegerOrInfinity 再判越界
      //
      // `Array.prototype.at` 规范：`at(-0.5)` = `at(-0)` = 元素 0，`at(NaN)` = 元素 0。
      // 早先写成 `total + index`（-0.5 → total-0.5）→ 非整数 → 误判 `undefined`。
      const raw = toIntegerOrInfinity(index)
      const seq = raw < 0 ? total + raw : raw
      // 越界（含负数越界）返回 `undefined`，**不抛**（Array.at 规范）。
      // 这是「下标不存在」的规范答案，不是数据缺失；区间内的空洞由 `readAt` 抛。
      if (!Number.isInteger(seq) || seq < 0 || seq >= total) return undefined
      return readAt(seq)
    },
    slice(from, to) {
      const { lo, hi } = clampRange(from, to, size())
      const out = new Array(hi - lo)
      for (let seq = lo; seq < hi; seq += 1) out[seq - lo] = readAt(seq)
      return out
    },
    * entries() {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) yield [seq, readAt(seq)]
    },
    * keys() {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) yield seq
    },
    * values() { yield * iterate() },
    push(...items) { return pushItems(items) },
    find(predicate, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const event = readAt(seq)
        if (predicate.call(thisArg, event, seq, proxy)) return event
      }
      // `Array.prototype.find` 规范：没有匹配项返回 `undefined`（元素本身也可能合法地
      // 是任何值，所以「没找到」只能由规范定义）。区间内空洞由 `readAt` 抛，不在此吞。
      return undefined
    },
    findLast(predicate, thisArg) {
      for (let seq = size() - 1; seq >= 0; seq -= 1) {
        const event = readAt(seq)
        if (predicate.call(thisArg, event, seq, proxy)) return event
      }
      // 同上：`Array.prototype.findLast` 规范。
      return undefined
    },
    findIndex(predicate, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (predicate.call(thisArg, readAt(seq), seq, proxy)) return seq
      }
      // `-1` 是 **Array 语义**（`Array.prototype.findIndex` 规范返回值），不是失败哨兵。
      return -1
    },
    findLastIndex(predicate, thisArg) {
      for (let seq = size() - 1; seq >= 0; seq -= 1) {
        if (predicate.call(thisArg, readAt(seq), seq, proxy)) return seq
      }
      // `-1` 是 **Array 语义**（`Array.prototype.findLastIndex` 规范返回值），不是失败哨兵。
      return -1
    },
    forEach(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) callback.call(thisArg, readAt(seq), seq, proxy)
    },
    map(callback, thisArg) {
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = callback.call(thisArg, readAt(seq), seq, proxy)
      return out
    },
    filter(callback, thisArg) {
      const out = []
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const event = readAt(seq)
        if (callback.call(thisArg, event, seq, proxy)) out.push(event)
      }
      return out
    },
    flatMap(callback, thisArg) {
      const out = []
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const value = callback.call(thisArg, readAt(seq), seq, proxy)
        if (Array.isArray(value)) out.push(...value)
        else out.push(value)
      }
      return out
    },
    reduce(callback, ...rest) {
      const total = size()
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:1F534
      let seq = rest.length > 0 ? 0 : 1
      let accumulator = rest.length > 0 ? rest[0] : readAt(0)
      for (; seq < total; seq += 1) accumulator = callback(accumulator, readAt(seq), seq, proxy)
      return accumulator
    },
    reduceRight(callback, ...rest) {
      const total = size()
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:1F6D5
      let seq = rest.length > 0 ? total - 1 : total - 2
      let accumulator = rest.length > 0 ? rest[0] : readAt(total - 1)
      for (; seq >= 0; seq -= 1) accumulator = callback(accumulator, readAt(seq), seq, proxy)
      return accumulator
    },
    some(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (callback.call(thisArg, readAt(seq), seq, proxy)) return true
      }
      return false
    },
    every(callback, thisArg) {
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        if (!callback.call(thisArg, readAt(seq), seq, proxy)) return false
      }
      return true
    },
    indexOf(value, from) {
      const { lo } = clampRange(from, undefined, size())
      const total = size()
      for (let seq = lo; seq < total; seq += 1) {
        if (readAt(seq) === value) return seq
      }
      // `-1` 是 **Array 语义**（`Array.prototype.indexOf` 规范返回值），不是失败哨兵；
      // 本文件的 `includes` 就按 `indexOf(...) !== -1` 依赖它。
      return -1
    },
    lastIndexOf(value, from) {
      const total = size()
      if (total === 0) return -1
      // ## C6：`from` 走 ToIntegerOrInfinity，不再用 `Math.trunc(...) || 0`
      //
      // 规范：`from === undefined` → `len-1`；否则 `k = ToIntegerOrInfinity(from)`；
      // `k = -Infinity` → -1；`k >= 0` → `min(k, len-1)`；`k < 0` → `len + k`。
      const raw = arguments.length >= 2 ? toIntegerOrInfinity(from) : total - 1
      if (raw === -Infinity) return -1
      let seq = raw >= 0 ? Math.min(raw, total - 1) : total + raw
      for (; seq >= 0; seq -= 1) {
        if (readAt(seq) === value) return seq
      }
      // `-1` 是 **Array 语义**（`Array.prototype.lastIndexOf` 规范返回值），不是失败哨兵。
      return -1
    },
    includes(value, from) {
      // Array.prototype.includes 用 SameValueZero：NaN 命中 NaN（indexOf 的 === 不命中）。
      const { lo } = clampRange(from, undefined, size())
      const total = size()
      for (let seq = lo; seq < total; seq += 1) {
        const item = readAt(seq)
        if (item === value || (item !== item && value !== value)) return true
      }
      return false
    },
    join(separator) {
      // ## C-W1（2026-12-14，红线 1）：**不要会话级 parts 数组**
      //
      // 旧实现 `const parts = new Array(size())` + 逐条 `String(readAt(seq))` ——
      // 一次 `String(log)` / `log.join(sep)` 就分配一个**长度 = 会话条数**的数组
      // （10 万条 ≈ 800 KB 引用表 + 10 万个临时字符串）。与 `compact-log.js:2724`
      // 的 `join` **同族不同实现**：那边早已改成增量拼串，这边在多次回滚里没跟上。
      //
      // 现在与它**逐字同语义**：`undefined` 分隔符 = `','`；其余交给隐式 ToString
      // （Symbol 分隔符同样抛 TypeError，与原生 Array.join 一致）。零数组分配。
      counts.joinChunked += 1
      const total = size()
      const sep = separator === undefined ? ',' : separator
      // 分隔符只 ToString 一次（原生 Array.join 语义；Symbol 分隔符抛 TypeError）。
      if (typeof sep === 'symbol') {
        throw new TypeError('Cannot convert a Symbol value to a string') //#FSP:203F1
      }
      const sepText = String(sep)
      let out = ''
      for (let seq = 0; seq < total; seq += 1) {
        if (seq > 0) out += sepText
        out += String(readAt(seq))
      }
      return out
    },
    toJSON() {
      // 仅显式 JSON 序列化时物化；不改变普通读路径（不预读前缀）。
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = readAt(seq)
      return out
    },
    toString() { return methods.join(',') },
    reverse() {
      return replaceVisible((current) => { current.reverse(); return current })
    },
    toLocaleString() {
      // 与原生 Array.prototype.toLocaleString 口径一致：逐元素 toLocaleString，null/undefined 为空串。
      let out = ''
      for (let seq = 0; seq < size(); seq += 1) {
        if (seq > 0) out += ','
        const event = readAt(seq)
        if (event === null || event === undefined) continue
        out += typeof event.toLocaleString === 'function' ? event.toLocaleString() : String(event)
      }
      return out
    },
    toReversed() {
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = readAt(total - 1 - seq)
      return out
    },
    // ## 原生数组方法补齐（与 `CompactLog.asView()`/`lib/seq-view.js` 同一套语义；
    // 对拍见 `tools/probe-seqview-array-semantics.mjs`）。
    // 容器**本来就是可写的**（`push`/`setLength`/`writeIndex` 都在），所以就地方法走真改，
    // 不再像只读视图那样 no-op。
    concat(...items) {
      const total = size()
      const out = []
      for (let seq = 0; seq < total; seq += 1) out.push(readAt(seq))
      for (const item of items) {
        if (item === proxy) { for (let seq = 0; seq < total; seq += 1) out.push(readAt(seq)); continue }
        if (item !== null && typeof item === 'object' && item[Symbol.isConcatSpreadable] === false) { out.push(item); continue }
        if (Array.isArray(item)) {
          for (let pos = 0; pos < item.length; pos += 1) out.push(item[pos])
        } else out.push(item)
      }
      return out
    },
    toSorted(compare) {
      if (compare !== undefined && typeof compare !== 'function') throw new TypeError('The comparison function must be either a function or undefined') //#FSP:20D26
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = readAt(seq)
      out.sort(compare)
      return out
    },
    toSpliced(start, deleteCount, ...items) {
      const total = size()
      const lo = clampSpliceStartContainer(start, total)
      const removed = spliceDeleteCountContainer(deleteCount, lo, total, arguments.length >= 2)
      const out = []
      for (let seq = 0; seq < lo; seq += 1) out.push(readAt(seq))
      for (const item of items) out.push(item)
      for (let seq = lo + removed; seq < total; seq += 1) out.push(readAt(seq))
      return out
    },
    with(index, value) {
      const total = size()
      const number = toIntegerOrInfinity(index)
      const at = number < 0 ? total + number : number
      if (!Number.isInteger(at) || at < 0 || at >= total) throw new RangeError('Invalid index : ' + String(index)) //#FSP:210E1
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = seq === at ? value : readAt(seq)
      return out
    },
    flat(depth) {
      const limit = depth === undefined ? 1 : toIntegerOrInfinity(depth)
      const out = []
      const flatten = (source, level) => {
        for (let pos = 0; pos < source.length; pos += 1) {
          const value = source[pos]
          if (level > 0 && Array.isArray(value)) flatten(value, level - 1)
          else out.push(value)
        }
      }
      const total = size()
      for (let seq = 0; seq < total; seq += 1) {
        const value = readAt(seq)
        if (limit > 0 && Array.isArray(value)) flatten(value, limit - 1)
        else out.push(value)
      }
      return out
    },
    fill(value, start, end) {
      return replaceVisible((current) => {
        const lo = clampSpliceStartContainer(start, current.length)
        const hi = end === undefined ? current.length : clampSpliceStartContainer(end, current.length)
        for (let seq = lo; seq < hi; seq += 1) current[seq] = value
        return current
      })
    },
    copyWithin(targetSeq, start, end) {
      return replaceVisible((current) => {
        const total = current.length
        const to = clampSpliceStartContainer(targetSeq, total)
        const from = clampSpliceStartContainer(start, total)
        const last = end === undefined ? total : clampSpliceStartContainer(end, total)
        const count = Math.min(last - from, total - to)
        if (count <= 0) return current
        const copied = current.slice(from, from + count)
        for (let offset = 0; offset < count; offset += 1) current[to + offset] = copied[offset]
        return current
      })
    },
    sort(compare) {
      if (compare !== undefined && typeof compare !== 'function') throw new TypeError('The comparison function must be either a function or undefined') //#FSP:21846
      return replaceVisible((current) => { current.sort(compare); return current })
    },
    pop() {
      const total = size()
      if (total === 0) return undefined
      const last = readAt(total - 1)
      // 与原生一致：截断到 total-1，返回被删的那个元素。
      setLength(total - 1)
      return last
    },
    shift() {
      if (size() === 0) return undefined
      let first
      replaceVisible((current) => { first = current[0]; return current.slice(1) })
      return first
    },
    unshift(...items) {
      if (items.length === 0) return size()
      replaceVisible((current) => [...items, ...current])
      return size()
    },
    splice(start, deleteCount, ...items) {
      const deleteCountProvided = arguments.length >= 2
      let removed = []
      replaceVisible((current) => {
        const total = current.length
        const lo = clampSpliceStartContainer(start, total)
        const removedCount = spliceDeleteCountContainer(deleteCount, lo, total, deleteCountProvided)
        removed = current.slice(lo, lo + removedCount)
        return [...current.slice(0, lo), ...items, ...current.slice(lo + removedCount)]
      })
      return removed
    },
  }

  // ## 目标对象上**不挂** `length` 自有属性（Proxy 不变量）
  //
  // 长度是会变的（`push`）。一旦把它定义成 target 上的
  // `writable:false/configurable:false` 数据属性，`get` trap 就必须永远返回
  // 同一个值，否则每次读 `.length` 都会抛
  // 「proxy invariant: expected the same value」。而 `CompactLog.asView()`
  // 能那么写，是因为它是**只读**的、长度永不改变。
  //
  // 所以这里 target 保持空对象，`length` 由 trap 现算：
  //   - `ownKeys` 返回 `['length']`（target 可扩展，允许报告额外键）；
  //   - `getOwnPropertyDescriptor('length')` 必须 `configurable: true`
  //     （「不存在的自有属性不能报告为不可配置」这条不变量）；
  //   - 因此**不支持** `Object.freeze(container)`：`preventExtensions`
  //     直接返回 false（冻结会抛 TypeError —— 显式失败，好过静默错值）。
  //     需要冻结副本的调用方走 `snapshotEvents()`（补丁返回真数组）。
  /** 原生数组索引上限：0 .. 2^32-2。 */
  const MAX_ARRAY_INDEX = 0xFFFFFFFE
  /** 是否为 canonical array index（非负整数、无前导 0、<= 2^32-2）；'01'/'1.0'/'4294967295' 不是。 */
  function arrayIndexOf(property) {
    if (typeof property !== 'string' || property === '') return undefined
    const value = Number(property)
    if (!Number.isInteger(value) || value < 0 || value > MAX_ARRAY_INDEX) return undefined
    if (String(value) !== property) return undefined
    return value
  }

  /** `splice`/`toSpliced`/`fill`/`copyWithin` 的起点：ToIntegerOrInfinity + 相对索引，夹到 `[0, length]`。 */
  function clampSpliceStartContainer(start, length) {
    const number = toIntegerOrInfinity(start)
    if (number === Infinity) return length
    if (number === -Infinity) return 0
    return number < 0 ? Math.max(0, length + number) : Math.min(length, number)
  }

  /** 原生 `splice` 的删除条数：`undefined` → `length - lo`；其它 ToIntegerOrInfinity，夹到 `[0, length - lo]`。 */
  function spliceDeleteCountContainer(deleteCount, lo, length, provided = true) {
    if (!provided) return length - lo
    const number = toIntegerOrInfinity(deleteCount)
    if (number === Infinity) return length - lo
    if (number === -Infinity) return 0
    return Math.max(0, Math.min(length - lo, number))
  }

  /** 数组 length 写入：tail 内物理截断；进入列存前缀用逻辑长度隐藏（可恢复，不抛）。 */
  function setLength(nextLength) {
    if (Object.is(nextLength, -0)) nextLength = 0
    if (!Number.isInteger(nextLength) || nextLength < 0 || nextLength > MAX_ARRAY_INDEX) {
      throw new RangeError('compact-container: invalid array length ' + String(nextLength)) //#FSP:22801
    }
    const targetLog = shared.target
    if (targetLog !== null) {
      if (nextLength > targetLog.length) throw new RangeError('compact-container: array length expansion creates holes (unsupported)') //#FSP:228D5
      targetLog.length = nextLength
      logicalLength = undefined
      hiddenFrom = Infinity
      hiddenTo = 0
      hiddenRestored.clear()
      truthVersion += 1
      notifyMutate('set-length-target')
      return true
    }
    const physical = physicalSize()
    const current = size()
    // 无洞契约：任何扩长（含跨逻辑隐藏区/扩回物理长度）显式拒绝，绝不制造 undefined 槽。
    if (nextLength > current) {
      throw new RangeError('compact-container: array length expansion creates holes (unsupported)') //#FSP:22B0A
    }
    if (nextLength >= prefixEnd) {
      // tail 内截断：物理裁掉 tail；同时清掉旧逻辑隐藏区间（新 tail 不能落进 hidden）。
      logicalLength = undefined
      hiddenFrom = Infinity
      hiddenTo = 0
      hiddenRestored.clear()
      tailEvents.length = nextLength - prefixEnd
      truthVersion += 1
      notifyMutate('set-length-tail')
      return true
    }
    // 截断进列存前缀：不能物理删列存前缀；用逻辑长度隐藏。隐藏区保持 undefined，
    // 只有 push/set 重新写入的 seq 才重新可见（不能复活旧事件）。
    logicalLength = nextLength
    hiddenFrom = Math.min(hiddenFrom, nextLength)
    hiddenTo = Math.max(hiddenTo, physical)
    for (const seq of hiddenRestored) if (seq >= nextLength) hiddenRestored.delete(seq)
    truthVersion += 1
    notifyMutate('set-length-prefix')
    return true
  }

  const target = {}

  let proxy
  proxy = new Proxy(target, {
    get(_target, property) {
      if (property === 'length') return size()
      if (property === Symbol.iterator) return methods.values
      if (property === Symbol.toStringTag) return 'Array'
      if (property === 'constructor') return Array
      // `log.log` 刻意返回 `undefined`：容器不是「带 log 字段的东西」，这个属性
      // 不存在（**属性缺失**，与事件/数据缺失无关）。
      if (property === 'log') return undefined
      // 写盘守卫专用出口：**只回答内存里是否已是可用真身**（绝不读盘，
      // 见 {@link realAt}）。它不是数组方法，所以单独放行。
      if (property === 'realAt') return realAt
      // B-R6-3：五态出口（写盘面分流用）。默认的 realAt 仍是 event | undefined，
      // 需要区分 not-flushed / absent 的调用方用这个（session.log.realAtState(seq)）。
      if (property === 'realAtState') return realAtState
      // ## C-R9-2：**尾部真身数组的唯一持有者**（`packed-shell.attachContainer` 依赖它）
      //
      // 真机证据（冻结 `39c5b91` / `.107`）：`OK2=False`、`SFP-SURFACE-DATA-UNAVAILABLE
      // seq=100977 boundary=94765`、`tailSourceReads=ABSENT`。根因是 packed 路径下
      // `record.tailEvents` **不是** tail 的持有者（tail 在容器闭包里），而 `windowed-log`
      // 传的回调是 `() => record.tailEvents` → 恒为 null → `attachContainer` 拿不到 tail。
      //
      // 这里暴露**当前** tail（getter 每次读闭包变量：`rebaseTail` 换数组后**立刻**
      // 返回新引用；**不复制、不缓存**，与 store 共享同一份数组）。
      //
      // 契约（`packed-shell.attachContainer` / `tailEventsOf` 侧）：回调必须返回**数组**；
      // 非数组（含 null/undefined）会被判「无 tail」，退回 store 自己的 tail 或直接失败。
      if (property === 'tailEvents') return tailEvents
      // `attachContainer(container)` 的文档约定 `container.size()` 可用（单一总数口径）。
      if (property === 'size') return size
      // C-R10：保留集上限 / 当前条数（诊断与夹具用；只读标量）。
      if (property === 'keepEventsLimit') return keepEventsLimit
      // C-R10b：非 pin 预算（limit = base + pinned）。
      if (property === 'keepEventsBaseLimit') return shared.keepEventsBaseLimit
      if (property === 'keepEventsSize') return keepEvents.size
      if (property === 'pinnedCount') return pinnedSeqs.size
      // P0：收缩边界时把容器重挂到新 tail（唯一 owner）；调用契约见 shell-contract C-R7。
      if (property === 'rebaseTail') return rebaseTail
      // C-R10c：边界收缩恢复真身后 pin 住这些 seq（永久、不参与淘汰）。
      if (property === 'pinSeqs') return pinSeqs
      // E#2b：surface 增长时的增量 pin（来源计数 pinnedBySurfaceGrowth）。
      if (property === 'surfaceGrowth') return surfaceGrowth
      // B-R10-1：解除 pin（返回实际解除条数，幂等）。
      if (property === 'unpinSeqs') return unpinSeqs
      if (property === 'rebasePrefix') return rebasePrefix
      if (property === 'noteBoundaryMismatch') return noteBoundaryMismatch
      // A-R8-2：当前基准（供调用方对账 record.prefixLength；只读标量）。
      if (property === 'prefixEnd') return prefixEnd
      // 诊断出口（只读快照）：容器侧逐码计数。返回**副本**，防止调用方改坏内部状态。
      if (property === 'compactStats') {
        // 深一层的可变对象也复制：调用方改 evictedByType/realAtByState 不得污染内部计数。
        return {
          ...counts,
          evictedByType: { ...counts.evictedByType },
          realAtByState: { ...counts.realAtByState },
        }
      }
      // 诊断出口（只读）：容器侧聚合行，调用方在**自己的**聚合行里打
      // `diag(session.log.compactStatsLine)`；无需给 `createHybridContainer` 新增 diag 入参。
      if (property === 'compactStatsLine') return statsLine()
      if (property === 'toJSON') return methods.toJSON
      if (typeof property === 'string') {
        const index = arrayIndexOf(property)
        if (index !== undefined) {
          const seq = index
          const event = readAt(seq)
          // ## 观测出口（只读，不改语义）：窗口侧用它统计「谁在读容器」的调用者直方图。
          // 观察者抛错绝不能影响读取，所以隔离在这一层。
          if (shared.onGet !== undefined) {
            try {
              shared.onGet(seq, event)
            } catch {
              // 纯观测：失败时忽略。
            }
          }
          return event
        }
        if (Object.hasOwn(target, property)) return Reflect.get(target, property)
        return Object.hasOwn(methods, property) ? methods[property] : undefined
      }
      // Symbol/其它键：普通自有属性（与原生数组一致）；没有则 undefined。
      return Reflect.get(target, property)
    },
    has(_target, property) {
      // C-R9-2：`tailEvents`（数组 getter）与 `size()`（含容器总数的唯一口径）必须报存在。
      if (property === 'tailEvents' || property === 'size' || property === 'pinSeqs' || property === 'unpinSeqs' || property === 'surfaceGrowth') return true
      if (property === 'length' || property === Symbol.iterator) return true
      if (property === Symbol.toStringTag || property === 'constructor') return true
      if (typeof property === 'string') {
        const index = arrayIndexOf(property)
        if (index !== undefined) return index < size()
        return Reflect.has(target, property) || Object.hasOwn(methods, property)
      }
      return Reflect.has(target, property)
    },
    ownKeys() {
      // 只暴露 `length`：target 上没有数字自有属性，返回数字键会直接触发
      // Proxy 不变量 TypeError（`CompactLog.asView()` 踩过同一条）。
      const keys = ['length']
      const total = size()
      for (let seq = 0; seq < total; seq += 1) keys.push(String(seq))
      for (const key of Reflect.ownKeys(target)) if (!keys.includes(key)) keys.push(key)
      return keys
    },
    getOwnPropertyDescriptor(_target, property) {
      if (property === 'length') {
        // `configurable` 必须是 true：该属性并不在 target 上，
        // 报告成不可配置会违反 Proxy 不变量（见上面 target 的说明）。
        return {
          value: size(),
          writable: false,
          enumerable: false,
          configurable: true,
        }
      }
      if (typeof property === 'string') {
        const index = arrayIndexOf(property)
        if (index !== undefined) {
          if (index >= size()) return undefined
          // 枚举/keys/for-in 只问描述符，绝不能在这里读正文/触发前缀物化。
          // 用 accessor 描述符：真正需要 value 的消费者可调用 get()/走 get trap；
          // `Object.keys`/for-in 只读 enumerable，不会触发 readAt。
          return {
            configurable: true,
            enumerable: true,
            get() { return readAt(index) },
            set(value) { writeIndex(index, value) },
          }
        }
      }
      if (Reflect.has(target, property)) return Reflect.getOwnPropertyDescriptor(target, property)
      return undefined
    },
    set(_target, property, value) {
      if (property === 'length') return setLength(value)
      if (typeof property === 'string') {
        const index = arrayIndexOf(property)
        if (index !== undefined) {
          const before = size()
          if (index > before) throw new RangeError('compact-container: sparse index write creates holes (unsupported)') //#FSP:24D8E
          const ok = writeIndex(index, value)
          // 逻辑截断进 prefix 后，末尾追加位应把逻辑长度推进一格（数据仍在列存前缀）。
          if (ok && logicalLength !== undefined && index === before && index < physicalSize()) {
            logicalLength = index + 1
            settleHiddenIfComplete()
          }
          return ok
        }
        return Reflect.set(target, property, value)
      }
      return Reflect.set(target, property, value)
    },
    defineProperty(_target, property, descriptor) {
      if (property === 'length') {
        if (descriptor === null || typeof descriptor !== 'object' || !('value' in descriptor)) return false
        return setLength(descriptor.value)
      }
      // 数字键必须走 `set` 的**同一条路**（见 {@link writeIndex}）。
      // 早先这里只校验后 `return true`：`Object.defineProperty(log, seq, { value })`
      // 报告成功但值被静默丢弃 → `log[seq]` 仍是有损副本/骨架。
      if (typeof property === 'string') {
        const index = arrayIndexOf(property)
        if (index !== undefined) {
          if (descriptor === null || typeof descriptor !== 'object') return false
          if (!('value' in descriptor)) return false
          const before = size()
          if (index > before) throw new RangeError('compact-container: sparse index define creates holes (unsupported)') //#FSP:25327
          const ok = writeIndex(index, descriptor.value)
          if (ok && logicalLength !== undefined && index === before && index < physicalSize()) {
            logicalLength = index + 1
            settleHiddenIfComplete()
          }
          return ok
        }
      }
      if (descriptor === null || typeof descriptor !== 'object') return false
      return Reflect.defineProperty(target, property, descriptor)
    },
    deleteProperty(_target, property) {
      // 无洞容器不能把索引删成洞；返回 true 但**不删除数据**（安全 no-op，避免 strict trap TypeError）。
      if (arrayIndexOf(property) !== undefined) {
        counts.deleteIndexNoop = (counts.deleteIndexNoop ?? 0) + 1
        return true
      }
      // 非索引的普通字符串属性：按原生数组的普通属性语义删除。
      return Reflect.deleteProperty(target, property)
    },
    preventExtensions() {
      // 不支持冻结（理由见上面 target 的说明）：显式失败，不静默给错值。
      return false
    },
    setPrototypeOf() { return false }
  })

  return proxy
}

/**
 * 这个值是不是列存混合容器（C8）。
 *
 * 与 {@link isSwitched} **拆开**：早先 `isSwitched(非容器)` 返回 `true`
 * （"不是容器" = "已切换"），这是范畴错误 —— 探针里 `isSwitched(session.log)`
 * 对普通数组会答 `true`，把"根本没有列存"误报成"已切回真数组"。
 *
 * @param {unknown} value - 待判值。
 * @returns {boolean} 是否列存混合容器。
 */
export function isContainer(value) {
  return isCompactLogContainer(value)
}

/**
 * 共享状态是否已「切回真事件」（诊断/探针用）。
 *
 * C8：**只回答状态问题**，不做容器判定（容器判定见 {@link isContainer}）。
 * 调用方若是「先判形态、再判切换」的语义，应写成：
 *
 *     isContainer(log) && isSwitched(log, state)
 *
 * @param {unknown} container - 容器（不再参与判定，保留入参只为向后兼容）。
 * @param {object} state - 共享状态（`{ target }`）。
 * @returns {boolean} 是否已切换。
 */
export function isSwitched(container, state) {
  void container
  return state !== null && typeof state === 'object' && state.target !== null
}

/**
 * **永久回归夹具**（C1）：写盘路径的真身判定必须拒绝「占位正文」。
 *
 * ## 为什么这是夹具而不是普通函数
 *
 * C1 是「错数据不可逆」级缺陷：`reduced`/`rewrite` 物化事件被判为真身 →
 * 写盘守卫直接采用 → **空正文落盘、重读零报错**。这类缺陷不能只靠一次性探针，
 * 必须有一个**随源码一起提交**的夹具，任何后续改动（判据、缓存、markPrefix）
 * 破坏它都会立即可见。
 *
 * 夹具构造等价于生产路径的最小场景：
 *   - 桩列存：`seq 0` = 占位正文事件（`markPlaceholderMaterialized` +
 *     `placeholderSeqs` 双标记，模拟 `reduced`/`rewrite` 产物）；
 *     `seq 1` = 普通物化事件（对照组）；
 *   - 容器：`prefixEnd=2`、空保留集、空尾部（纯列存前缀）。
 *
 * 断言：
 *   1. `realAt(0) === undefined`（占位 → "内存里没有可用真身" → 写盘按 seq 回盘）；
 *   2. `realAt(1)` 返回事件本身（不得误伤普通真身）。
 *
 * @returns {{ ok: boolean, problems: string[] }} 夹具结果。
 */
export function selfTestRealAtRejectsPlaceholder() {
  const problems = []
  const placeholder = markPlaceholderMaterialized({
    type: 'assistant/message',
    seq: 0,
    time: 1,
    data: { turn: 1, step: 1, message: { id: 'a0', role: 'assistant', content: [] } },
  })
  const plain = { type: 'step/end', seq: 1, time: 2, data: { turn: 1, step: 1 } }
  const store = {
    placeholderSeqs: new Set([0]),
    length: 2,
    materialize(seq) {
      if (seq === 0) return placeholder
      if (seq === 1) return plain
      return undefined
    },
  }
  const container = createHybridContainer({
    store,
    prefixEnd: 2,
    keepEvents: new Map(),
    tailEvents: [],
  })
  try {
    if (container.realAt(0) !== undefined) {
      problems.push('C1: realAt(占位正文) 返回了事件 → 写盘会写入空正文（不可逆）')
    }
    if (container.realAt(1) === undefined) {
      problems.push('C1: realAt(普通列存事件) 返回 undefined → 误伤真身（多读一次盘）')
    }
  } catch (error) {
    problems.push(`C1: realAt 抛错 ${String(error?.message ?? error)}`)
  }
  return { ok: problems.length === 0, problems }
}














