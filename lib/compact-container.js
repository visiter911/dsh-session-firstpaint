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
import { isSkeletonEvent } from './slim-events.js'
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
 * 小会话用 4096 兜底，避免上限过小把正常回填拒掉。
 */
const KEEP_EVENTS_MIN_LIMIT = 4096

/** 「surface 区占全量比例」的上界（4%）× 2 = 8%，见 {@link KEEP_EVENTS_MIN_LIMIT}。 */
const KEEP_EVENTS_SURFACE_RATIO = 0.08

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
})

/**
 * 计数器的固定顺序段。
 *
 * **错误文案与聚合行共用这一份口径**，否则「日志里看到 hole=3」和「抛了 3 次」
 * 可能对不上。字段名风格与 `range-reader` 的 `probeFail/releaseFail/truncatedIndex`
 * 一致（小驼峰、总数在左、逐码在右）。
 *
 * @param {{ reads: number, oob: number, hole: number, released: number, tailgone: number, readonly: number, badmark: number, keepEventsOverflow: number }} counts - 计数器。
 * @returns {string} 形如 `reads=12 oob=0 hole=3 …` 的段落。
 */
function compactStatsSegment(counts) {
  return `reads=${counts.reads} oob=${counts.oob} hole=${counts.hole}`
    + ` released=${counts.released} tailgone=${counts.tailgone}`
    + ` readonly=${counts.readonly} badmark=${counts.badmark}`
    // C2：前缀回填超上限、改为「不回填、按需重读」的条数。>0 说明保留集已封顶。
    + ` keepOverflow=${counts.keepEventsOverflow}`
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
 * @param {((seq: number) => (object | undefined)) | undefined} [options.fetch]
 *   前缀真身的**按需读取**函数（同步）：`packed-shell` 的前缀零驻留后，
 *   `materialize(seq)` 会抛 `SHELL-NEEDS-FETCH`，这里用它读回真身（**不缓存**）。
 * @returns {object} 混合容器代理。
 */
export function createHybridContainer({
  store,
  prefixEnd,
  keepEvents,
  tailEvents,
  markPrefix,
  state,
  onMutate,
  fetch,
  onGet,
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
  const storeRef = { value: store }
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
   * @type {{ reads: number, oob: number, hole: number, released: number, tailgone: number, readonly: number, badmark: number, keepEventsOverflow: number }}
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
  }
  /** 让调用方（`windowed-log` 的 `record.state`）也能取到计数，无需新入参。 */
  shared.compactStats = counts

  /**
   * 前缀保留集上限（C2）：`max(4096, ceil(prefixEnd × 8%))`。
   *
   * 为什么需要上限：`writeIndex` 的前缀分支是「正文补全回填真身」的落点，
   * 每回填一条就多一份常驻真身。实测 5 万次前缀写 → `keepEvents.size=50000`，
   * 列存收益归零（等于退回「整份数组常驻」）。上限之外**不再回填**：该 seq 的
   * 读取退回列存/按需重读路径（`readAt` 的 on-demand fetch），**不是**数据丢失。
   */
  const keepEventsLimit = Math.max(
    KEEP_EVENTS_MIN_LIMIT,
    Math.ceil(prefixEnd * KEEP_EVENTS_SURFACE_RATIO),
  )
  shared.keepEventsLimit = keepEventsLimit

  /**
   * 容器侧**聚合输出行**（单行、字段固定顺序、可直接 `diag()`）。
   *
   * 容器自身没有 diag 通道（`createHybridContainer` 的入参里没有 diag，也不该
   * 为此新增一个没人传的死参数），所以这里把聚合行**备好**，由持有 `session.log`
   * 的调用方在它自己的聚合行里打出来：
   *
   *     diag(session.log.compactStatsLine)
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
    throw compactError(code, at, { ...detail, counts }) //#FSP:030B8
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

  /** 当前事件总数。切换后以真数组为准。 */
  function size() {
    return shared.target !== null ? shared.target.length : prefixEnd + tailEvents.length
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
    const limit = prefixEnd + tailEvents.length
    // 数组下标语义的越界读：`log[log.length]` 在宿主里是合法写法，必须给 undefined。
    if (seq >= limit) return undefined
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
      return tail
    }
    const kept = keepEvents.get(seq)
    if (kept !== undefined) return kept
    const cache = materializeCache
    if (cache !== undefined) {
      const ref = cache.get(seq)
      if (ref !== undefined) {
        const hit = ref.deref()
        if (hit !== undefined) return hit
        cache.delete(seq) // 已被 GC 回收：删掉死条目，下面重建
      }
    }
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
      if (error === null || typeof error !== 'object' || error.needsFetch !== true) throw error //#FSP:04CBE
      if (typeof fetch !== 'function' || typeof active.materializeFrom !== 'function') throw error //#FSP:04D2F
      fetchedOnDemand = true
      event = active.materializeFrom(seq, fetch)
      if (event !== null && typeof event === 'object' && typeof event.then === 'function') {
        throw new Error( //#FSP:04DFF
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
    const marked = markPrefix === undefined ? event : markPrefix(seq, event)
    if (marked === undefined || marked === null || typeof marked !== 'object') {
      fail(COMPACT_CODE.BADMARK, 'compact-container.js:readAt', {
        seq,
        limit,
        note: '（markPrefix 没有交出事件对象）',
      })
    }
    // 按需取回的真身**不缓存**（用完即弃）；列存自己造的骨架才进 WeakRef 缓存。
    if (fetchedOnDemand === false && cache !== undefined) cache.set(seq, new WeakRef(marked))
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
  function realAt(seq) {
    if (!Number.isInteger(seq) || seq < 0) {
      fail(COMPACT_CODE.OOB, 'compact-container.js:realAt', { seq, note: '（下标必须是非负整数）' })
    }
    const event = readAt(seq)
    // 唯一的合法 undefined：`seq >= size()`（数组越界读）。**不是**「事件不存在」。
    if (event === undefined) return undefined
    // 形状非法（宿主可能用 `log[seq] = null` 之类写入非事件值）→ 按「不可用」处理。
    // 不抛：写盘守卫只需回答「内存里有没有可用真身」，形状问题由写盘侧校验负责。
    if (event === null || typeof event !== 'object') return undefined
    // ## C1（P0，不可逆丢正文）：**占位正文 ≠ 真身**
    //
    // 列存对 `reduced` / `rewrite` 两类策略物化出来的事件，正文是**占位/摘要**
    // （`summary: []` 这种），构造期就打了 `markPlaceholderMaterialized` 并记进
    // `store.placeholderSeqs`。早先 `realAt` 只查 `isSkeletonEvent`，这些事件
    // 没有骨架标记 → 被当成「可用真身」交给写盘守卫 → **空正文写进磁盘**，
    // 重读零报错、不可逆。
    //
    // 两道判据缺一不可：
    //   1. 对象身份判据（同进程，O(1) 属性查）；
    //   2. **克隆安全**的 `(store, seq)` 判据 —— 写盘钩子拿到的是
    //      `snapshotJsonValue` 的克隆件，非枚举标记跨不过去，只有 seq 靠得住。
    if (isPlaceholderMaterialized(event)) return undefined
    const activeStore = storeRef.value
    if (activeStore !== undefined && isPlaceholderSeqOf(activeStore, seq, prefixEnd)) return undefined
    return isSkeletonEvent(event) ? undefined : event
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
  function writeIndex(seq, value) {
    if (shared.target !== null) {
      shared.target[seq] = value
      return true
    }
    if (seq >= prefixEnd) {
      // 合法追加位是 `prefixEnd + tailEvents.length`；再往后就是空洞 → 拒绝。
      if (seq > prefixEnd + tailEvents.length) return false
      tailEvents[seq - prefixEnd] = value
      return true
    }
    // 前缀里的槽位：正文补全（`surface-body`）会这样写。收进保留集，
    // **不**触发写时切换（这不是追加，长度不变）。
    //
    // ## C2：保留集**有上限**，超限改为「不回填、按需重读」
    //
    // 实测 5 万次前缀写 → `keepEvents.size=50000`：每条前缀事件都常驻一份真身，
    // 列存收益归零（等于退回「整份数组常驻」）。上限之内照旧回填；超限时这是一个
    // **缓存级写入**（不是数据变更）：不存真身，后续读取退回列存的按需
    // materialize / 按需 fetch 路径 —— 内容仍是同一份数据，只是可能再读一次。
    // 计数 `keepEventsOverflow` 让「保留集已封顶」可观测（聚合行 `keepOverflow=`）。
    if (!keepEvents.has(seq) && keepEvents.size >= keepEventsLimit) {
      counts.keepEventsOverflow += 1
      // 该 seq 的物化缓存作废：本次没存真身，缓存里的旧副本不该继续充当「已回填」。
      materializeCache?.delete(seq)
      return true
    }
    keepEvents.set(seq, value)
    // 该 seq 的物化缓存作废：`keepEvents` 在 `readAt` 里优先，死条目留着只是浪费。
    materializeCache?.delete(seq)
    return true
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
  function pushItems(items) {
    // 写时切换已发生：前缀物化缓存不再被读取，立刻整表释放（WeakRef 本来也能被
    // GC 回收，这里只是不等 GC）。
    if (shared.target !== null && materializeCache !== undefined && materializeCache.size > 0) {
      materializeCache.clear()
    }
    // ## C4：两条分支共用**同一套** seq 校验
    //
    // 早先只有「原地追加」分支校验 `item.seq === size()`；写时切换后的分支直接
    // `target.push(item)` —— 错 seq/重排/跳号会被静默接受，造出与 seq 契约不符的
    // 数组（宿主 7 条路径直接按 `log[seq]` 取值，不做空值/一致性判断）。
    // 现在校验在任何一分支之前，`size()` 切换后即 `target.length`，口径一致。
    let appended = 0
    for (const item of items) {
      const seq = size()
      if (item === null || typeof item !== 'object'
        || typeof item.seq !== 'number' || item.seq !== seq) {
        fail(COMPACT_CODE.HOLE, 'compact-container.js:pushItems', {
          note: `compact log push seq mismatch: expect ${seq}, got ${String(item?.seq)}`,
        })
      }
      if (shared.target !== null) shared.target.push(item)
      else tailEvents.push(item)
      appended += 1
    }
    if (shared.target !== null) return shared.target.length
    // 只记账（写时切换的旧钩子不再需要）；**不** decompact。
    if (onMutate !== undefined && appended > 0) onMutate('push-append')
    return size()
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
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:0802D
      let seq = rest.length > 0 ? 0 : 1
      let accumulator = rest.length > 0 ? rest[0] : readAt(0)
      for (; seq < total; seq += 1) accumulator = callback(accumulator, readAt(seq), seq, proxy)
      return accumulator
    },
    reduceRight(callback, ...rest) {
      const total = size()
      if (total === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:081D6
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
      const raw = from === undefined ? total - 1 : toIntegerOrInfinity(from)
      if (raw === -Infinity) return -1
      let seq = raw >= 0 ? Math.min(raw, total - 1) : total + raw
      for (; seq >= 0; seq -= 1) {
        if (readAt(seq) === value) return seq
      }
      // `-1` 是 **Array 语义**（`Array.prototype.lastIndexOf` 规范返回值），不是失败哨兵。
      return -1
    },
    includes(value, from) {
      return methods.indexOf(value, from) !== -1
    },
    join(separator) {
      const total = size()
      const parts = new Array(total)
      for (let seq = 0; seq < total; seq += 1) parts[seq] = String(readAt(seq))
      return parts.join(separator)
    },
    toString() { return methods.join(',') },
    toReversed() {
      const total = size()
      const out = new Array(total)
      for (let seq = 0; seq < total; seq += 1) out[seq] = readAt(total - 1 - seq)
      return out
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
      // 诊断出口（只读快照）：容器侧逐码计数。返回**副本**，防止调用方改坏内部状态。
      if (property === 'compactStats') return { ...counts }
      // 诊断出口（只读）：容器侧聚合行，调用方在**自己的**聚合行里打
      // `diag(session.log.compactStatsLine)`；无需给 `createHybridContainer` 新增 diag 入参。
      if (property === 'compactStatsLine') return statsLine()
      if (typeof property === 'string') {
        if (/^\d+$/u.test(property)) {
          const seq = Number(property)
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
        return Object.hasOwn(methods, property) ? methods[property] : undefined
      }
      // Symbol 或其它非字符串键：target 上没有这个属性 → `undefined`（属性缺失）。
      return undefined
    },
    has(_target, property) {
      if (property === 'length' || property === Symbol.iterator) return true
      if (property === Symbol.toStringTag || property === 'constructor') return true
      if (typeof property === 'string') {
        if (/^\d+$/u.test(property)) return Number(property) < size()
        return Object.hasOwn(methods, property)
      }
      return false
    },
    ownKeys() {
      // 只暴露 `length`：target 上没有数字自有属性，返回数字键会直接触发
      // Proxy 不变量 TypeError（`CompactLog.asView()` 踩过同一条）。
      return ['length']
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
      // 数字键**必须**返回 undefined（返回描述符 = 声明 target 有该自有属性，
      // 与 ownKeys 不返回它矛盾 → 不变量错误）。
      return undefined
    },
    set(_target, property, value) {
      // 长度只能通过 `push` 增长：直接赋 `length` 会绕过 `seq = log.length` 契约。
      if (property === 'length') return false
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        return writeIndex(Number(property), value)
      }
      return false
    },
    defineProperty(_target, property, descriptor) {
      if (property === 'length') return false
      // 数字键必须走 `set` 的**同一条路**（见 {@link writeIndex}）。
      // 早先这里只校验后 `return true`：`Object.defineProperty(log, seq, { value })`
      // 报告成功但值被静默丢弃 → `log[seq]` 仍是有损副本/骨架。
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        if (descriptor === null || typeof descriptor !== 'object') return false
        if (!('value' in descriptor)) return false
        return writeIndex(Number(property), descriptor.value)
      }
      return false
    },
    deleteProperty() { return false },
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
