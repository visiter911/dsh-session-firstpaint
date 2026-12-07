/**
 * 磁盘写入防护：**绝不允许把正文被清空的事件写进会话文件。**
 *
 * ## 为什么必须有这一层
 *
 * `lib/slim-memo.js` 会把 `coldLogMemo` 里的事件正文清空（换占位空文本）。
 * 而宿主的写盘路径（persistence-jsonl:2921 `persistBatch` 等）接收的是
 * **调用方传来的一批事件**，如果那批事件来自被瘦身的 `session.log`，
 * 空正文就会被写进 `session.v4.jsonl.zstd` —— **永久数据损坏**。
 *
 * 会话文件是用户不可再生的资产（实测铁律：分帧结构、seq 密集、不能整份重压）。
 * 一旦写坏，恢复极难。所以宁可在写盘前多花一次回盘，也不能冒这个风险。
 *
 * ## 实测的写盘路径（4 条）
 *
 * | 入口 | 用途 | 风险 |
 * |---|---|---|
 * | `persistBatch` | 常规 append / 首次 materialize | **高**（`appendUnstoredSuffix` 会传 `session.log` 切片） |
 * | `persistHeader` | 空会话落盘（`events` 恒为 `[]`） | 无 |
 * | `materialize` | 原子重写整份 | **高**（若是重写已有会话） |
 * | `truncateTornTail` | 截断撕裂尾帧 | 无（只截断） |
 *
 * 只防护前两类有风险的。
 *
 * ## 怎么防
 *
 * 写盘前逐条检查：如果发现「正文是占位空文本」的事件，先用 `RangeReader`
 * 从磁盘读回该 seq 的真实事件替换。读不到就把该事件从批次里剔除并告警
 * （宁可少写一条，不可写坏一条）。
 *
 * ## 成本
 *
 * 只在「批次里真的有占位事件」时才回盘。正常发消息的批次是 1–2 条新事件，
 * 不含占位，所以零成本。只有 `appendUnstoredSuffix` 那种「批量补写历史」
 * 才会触发，而那种情形本来就不该发生（`storedCount` 应等于已有条数）。
 */

import { createRangeReader } from './range-reader.js'
import { compactWriteHint, isCompactLogContainer } from './compact-view.js'
import {
  hasSyntheticId,
  isSkeletonEvent,
  isSlimmedEvent,
  provenanceOf,
  provenanceSourceBySeq,
  skeletonSourceOf,
} from './slim-events.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.writeGuard')

/** 正文可能被清空的事件类型。 */
const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

/**
 * 判断一个事件的正文是否被瘦身清空过。
 *
 * ## 只认 Symbol 标记（第三次修正）
 *
 * 前两版都是靠内容猜，都漏：
 *   1. `content.length === 1 && content[0].text === ''` —— 只认单块；
 *   2. 后来改成"所有块都是空 text/reasoning" —— 遇到混合块
 *      （`[reasoning, text(""), tool-call]`）里带 `tool-call` 就判为「有正文」，
 *      于是瘦身空正文可能被误写回磁盘，**不可逆损坏**。
 *
 * 而磁盘上本来就存在 1,908 条合法的「文本块全空」消息，靠内容判断还会
 * 反过来误伤（把宿主本来空的也当成要回盘）。
 *
 * 所以和 `surface-body.js` 用同一个判据：只认 `slimEvent` 打的标记。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否缺正文。
 */
/**
 * 判断一个事件是否为「必须回盘才能写」的占位事件。
 *
 * ## 判据一：窗口化骨架（0.5.7，**最危险的一类**）
 *
 * 骨架的 `message.content` 是 `[]`、`stream` 是 `[]`、`data` 只留标量。
 * 一旦写进 `session.v4.jsonl.zstd` 就是**不可逆空正文损坏**，而且
 * persistence 实测：这样的文件**重读时零报错**（`decodeStoredLog` 照收），
 * 所以没有任何事后发现的机会 —— 只能在这里拦。
 *
 * 宿主实测路径：`dsh-agent-loop:1676` `appendUnstoredSuffix` 拿
 * `session.snapshotEvents(storedCount)` 切片直接 `handle.append()`。
 * 该路径**不经过** `sessions.prepare`，所以 `prepare` 入口的防护覆盖不到它。
 *
 * 骨架判据不看 `event.type`：骨架可能出现在任何类型上。
 *
 * ## 判据二：瘦身占位正文（0.5.6 起）
 *
 * `slim-memo` 把 `coldLogMemo` 里的事件正文清成占位空文本。
 * 这条判据只对消息类事件成立（只有它们有 `content`）。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否需要回盘。
 */
function isPlaceholderBody(event) {
  if (event === null || typeof event !== 'object') return false
  // 骨架优先：任何类型都可能是骨架。
  if (isSkeletonEvent(event)) return true
  // ## 不再限制消息类型白名单（PR #4 诉求 5）
  //
  // `slimEvent` 会清空 `tool/ptc-dispatch.data.content`（`SLIM_STRING_FIELDS`），
  // 并给它打上瘦身标记。早先这里先过 `MESSAGE_EVENT_TYPES`，于是这类事件
  // 被判「有正文」直接放行 —— 空 content 就这样写进磁盘，不可逆。
  //
  // 标记本身就是「清空方自己打的」确证，与类型无关，不需要白名单兜底。
  return isSlimmedEvent(event)
}

/**
 * 判据说明：给定 `event`（以及可选的内存侧判据）判断是否需要回盘。
 *
 * 只看标记时等价于 `isPlaceholderBody`；给出 `hint.isLiveSkeleton(seq)`
 * 后**能识别被克隆过、标记已丢失的骨架**——见 `needsRepair` 的说明。
 * `hint.isLiveSkeleton` 是**点查**（O(1)），不再预先建整份骨架 seq 表。
 */

/**
 * 在原型链上找「自己拥有」指定方法的原型。
 *
 * @param {object} target - 实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 原型。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 安装写盘防护。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {string | undefined} [options.sessionsRoot] - 会话根目录。
 * @param {(id: string) => object | undefined} [options.sessionOf] - 按 id 取活动的
 *   `Session`（用于按 seq 查「这个槽位在内存里是不是骨架」）。见 `liveGuardHint`。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installWriteGuard({ persistence, sessionsRoot, sessionOf, diag }) {
  const proto = prototypeWith(persistence, 'persistBatch')
  if (proto === undefined) {
    diag('WRITEGUARD-SKIP persistBatch-not-found')
    return () => {}
  }

  // 只有「同一个 persistence 实例 + 同一个 sessionsRoot」的重复安装才算
  // 热重载重复（见下方 `proto[PATCHED]` 赋值处的说明）。
  const existing = proto[PATCHED]
  if (existing !== undefined && existing.persistence === persistence && existing.sessionsRoot === sessionsRoot) {
    return () => {}
  }

  const rangeReader = createRangeReader({ sessionsRoot, diag })
  const originalPersistBatch = proto.persistBatch
  const originalMaterialize = proto.materialize
  const stats = { batches: 0, guarded: 0, repaired: 0, dropped: 0, failed: 0 }

  /**
   * 判断一个待写事件是否为「必须回盘才能写」的占位事件。
   *
   * ## 判据一：窗口化骨架（标记）
   *
   * 骨架的 `message.content` 是 `[]`、`stream` 是 `[]`、`data` 只留标量。
   * 写进 `session.v4.jsonl.zstd` 就是**不可逆空正文损坏**，而且 persistence
   * 实测这样的文件**重读时零报错**，没有事后发现的机会。
   *
   * ## 判据一·补：**按 seq 比对活动 log**（克隆后标记会丢）
   *
   * 标记（WeakSet）**不跨拷贝边界**：`structuredClone` / JSON 往返 / spread
   * 都会产出不在集合里的新对象。而克隆体的形状是**自洽的**
   * （`content: []` 合法、`id/role/source` 齐全），与磁盘上 1,908 条
   * 合法的空文本消息无法靠内容区分。persistence 用这条路径实测写出过
   * 空正文 `user/message`（`id: "skeleton-3"`，`content: []`），无任何告警。
   *
   * 所以对「不是骨架、但可能来自骨架」的事件，用 **seq** 这个可靠键兜底：
   * 若活动 Session 的 `log[event.seq]` 是**已标记的骨架**，那这条同 seq 的
   * 待写事件必然是它的克隆/派生 → 必须回盘。
   *
   * @param {object} event - 待写事件。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint
   *   内存侧判据。`isLiveSkeleton(seq)` 是「活动 log 在该 seq 的槽位是不是骨架」
   *   的**点查**（O(1)，见 {@link liveGuardHint}），`compact` 是列存前缀判据
   *   （见 `lib/compact-view.js`）。
   * @returns {boolean} 是否需要回盘。
   */
  function needsRepair(event, hint) {
    if (event === null || typeof event !== 'object') return false
    // 骨架优先：任何类型都可能是骨架。
    if (isSkeletonEvent(event)) return true
    // ## 判据一·补二：列存前缀区间（形态 B，O(1)）
    //
    // 列存 Materialize 出来的事件**没有任何跨克隆标记**：既不在 WeakSet 里，
    // 也没有 `skeleton-<seq>` 合成 id（`lib/compact-log.js` 的 `fillContent`
    // 只补占位正文块、不动 id）。所以旧的三条判据对它们**全部为 false** →
    // 静默放行 → 空正文写进磁盘（重读零报错，不可逆）。
    //
    // 唯一克隆安全的键是 `seq` + 列存自报的 `prefixLength`：
    // `seq = log.length` 只增不减，所以「seq 落在列存前缀里」的待写事件
    // 必然是列存材料化出来的有损副本，绝不可能是本次新追加的事件。
    const compact = hint?.compact
    if (compact !== undefined
      && typeof event.seq === 'number'
      && event.seq >= 0
      && event.seq < compact.prefixLength) {
      return true
    }
    // 克隆兜底①：同 seq 在活动 log 里是骨架 **且这条正文确实为空**。
    //
    // **必须联合 `bodyLooksEmpty`**（缺陷 E2）：fork 子会话的 `log[seq]` 在内存里
    // 仍是骨架，但待写批次里可能已经是回盘出来的真身。只看 seq 会把真身误判成
    // 骨架 → 按子会话 id 再回盘（子文件还没有）→ 整批拒绝。
    //
    // 这里是**点查**（`isLiveSkeleton(seq)` = 旧 `liveSkeletons.has(seq)` 的
    // 逐字等价物，见 `liveGuardHint`）：只问批次里的 seq，不建整份表。
    const isLiveSkeleton = hint?.isLiveSkeleton
    if (isLiveSkeleton !== undefined
      && typeof event.seq === 'number'
      && isLiveSkeleton(event.seq)
      && bodyLooksEmpty(event)) {
      return true
    }
    // 克隆兜底②：合成 id（`skeleton-<seq>`）。这是唯一跨克隆存活的骨架特征，
    // 且**不依赖 seq 未被改写**。见 SYNTHETIC_ID 的说明。
    if (hasSyntheticId(event)) return true
    // ## 不再限制消息类型白名单（PR #4 诉求 5）
    //
    // 与 `isPlaceholderBody` 同一判据：`tool/ptc-dispatch` 的 `content` 也会被
    // `slimEvent` 清成 `[]` 并打标记。早先这里先过白名单，于是这类占位事件
    // 在写盘批次里被静默放行 —— 空正文落盘不可逆，而且重读零报错。
    return isSlimmedEvent(event)
  }

  /**
   * 收集内存侧的骨架判据 —— **按 seq 点查的闭包，不是建好的 seq 表**。
   *
   * ## 为什么不再建表（0.5.9 性能修复，实测确证）
   *
   * 旧实现无条件遍历 `session.log` 建一张 `seq → true` 的 Map：
   *
   *     for (let i = 0; i < log.length; i++) if (isSkeletonEvent(log[i])) seqs.set(i, true)
   *
   * 窗口化会话 90%+ 是骨架，于是**每一次写盘**都付一次 O(n)：
   * 实测 10 万条（9.8 万骨架）「追加 1 条并落盘」不装插件 3.77 ms → 装插件
   * 22.43 ms；斜率约 0.19~0.41 µs/骨架（`tools/probe-live-append.mjs`）。
   *
   * 但那张表**唯一的消费者**是 {@link needsRepair} 的成员判据：
   * `liveSkeletons.has(event.seq)` —— 也就是「活动 log 在该 seq 上的槽位
   * 是不是骨架」。这本来就是一次 O(1) 的数组索引，**没有任何调用方需要
   * 「整份 log 的骨架全集」**：`repairBatch` / `refuseBatch` 只查批次里那几条。
   * 所以这里改成闭包，判据逐字等价（`isSkeletonEvent(log[seq])`），
   * 但每次写盘只查 O(批次数)，与 `log.length` 无关。
   *
   * 等价性要点（改这里必须先读）：
   *   - 旧表的**键是 log 的下标**，查询键是 `event.seq`；本次实现同样用
   *     `log[event.seq]`，所以宿主保证的 `log[i].seq === i` 即便不成立也一致。
   *   - 旧实现对 `log[seq]` 是 `undefined`（空洞/越界）、非数字 key、
   *     非整数 key 一律 `has` 为 false；闭包逐条同样为 false。
   *   - 旧实现在「一条骨架都没有」时返回 `undefined`；闭包返回一个恒 false
   *     的判据。`needsRepair` 的结果完全相同（其他判据不受影响）。
   *
   * ## 为什么不按 session 缓存 seq 表（评估后否决）
   *
   * 缓存必须有精确的失效条件，而这个仓库里 `session.log` 的槽位会被**就地**
   * 改写，方向还不止一种：
   *   - 窗口化（`lib/windowed-log.js` `tryWindow`）`log[i] = skeleton`（真身→骨架，
   *     发生在 `prepare` 内部）；
   *   - `lib/surface-body.js:166` `session.log[seq] = 真身`（骨架→真身）；
   *   - `decompact()` 直接**换数组对象**（`session.log = out`）；
   *   - `windowed-log.stop()` 会把窗口化空洞尽量填回真身。
   * 任何一条漏判要么让真身被误判（多一次回盘，甚至误拒），要么让骨架被判
   * 放行（**不可逆空正文落盘**）。而「判定结果与改动前逐字一致」是硬约束——
   * 点查没有任何失效问题：它读的就是**调用当下的** `session.log`（与旧实现
   * 同一同步时刻），闭包只活一次 `repairBatch` 调用，不跨会话留存，也就没有
   * 泄漏（本文件刚修过 provenance 泄漏，不新增第二张按 id 累积的表）。
   *
   * ## 列存会话仍是 O(1) 且完全不碰 log
   *
   * 列存容器接上 `session.log` 之后，任何遍历都是对整个前缀的**全量物化**。
   * 所以列存优先：命中 `compactWriteHint` 就直接返回 `compact` 判据
   * （`prefixLength` + `sourceOf`），区间判定在 {@link needsRepair} 里做
   * 常数时间比较；没命中但 `log` 确实是列存容器时**宁可判据缺席**，也不遍历。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined}
   *   判据；没有时 undefined。
   */
  function liveGuardHint(sessionId) {
    // 列存优先级最高：命中就不许再碰 log。
    const compact = compactWriteHint(sessionId, sessionOf)
    if (compact !== undefined) return { isLiveSkeleton: undefined, compact }
    if (typeof sessionOf !== 'function') return undefined
    let session
    try {
      session = sessionOf(sessionId)
    } catch {
      return undefined
    }
    if (session === null || typeof session !== 'object') return undefined
    const log = session.log
    // 双保险：即使 compactWriteHint 没命中（实例/ID 对不上），也不许遍历容器。
    // 遍历容器 = 全量物化，宁可判据缺席（走标记判据）也不接受这次开销。
    if (isCompactLogContainer(log)) return undefined
    if (!Array.isArray(log)) return undefined
    // 点查判据：与旧「全量建表 + `has(seq)`」逐字等价，但只查被问到的 seq。
    // 旧表以 log 下标为键，这里同样以 `seq` 直接索引。
    return {
      isLiveSkeleton: (seq) => typeof seq === 'number'
        && seq >= 0
        && seq < log.length
        && isSkeletonEvent(log[seq]),
      compact: undefined,
    }
  }

  /**
   * 该事件是否**正文为空**（骨架形态）。
   *
   * ## 为什么需要这个判据（缺陷 E2，两层叠加时实测）
   *
   * `liveSkeletons`（活日志里哪些 seq 是骨架）单独用会**误杀真事件**：
   * fork 出来的子会话，其 `log[1..n]` 在内存里仍是骨架，但写盘批次里可能
   * 已经是 `rehydrateForWrite` 回盘出来的**真身**。真身的 seq 与骨架相同，
   * 于是被判「仍需修复」→ 按子会话 id 回盘 → 子会话文件还没有 → 整批拒绝。
   *
   * 实测症状：`handle.rehydrateForWrite -> repaired=3900 dropped=0`（修好了），
   * 紧接着 `WRITEGUARD-REFUSE reason=read-empty`（又被自己拒掉）。
   *
   * 所以 seq 判据必须**与「正文确实为空」联合**才算数。
   *
   * ## 局限（务必看：这条启发式只用于「待写批次」，不用于磁盘读回的 hit）
   *
   * 非消息类骨架把所有数组压成 `[]`，所以「没有非空数组」可以当作空正文的
   * **近似**。但真身也可能本来就没有数组字段（如 `turn/start` 的 `{turn:1}`），
   * 于是近似会把真身误判为空。
   *
   * 因此：这个函数只用于**首次判定待写批次**（此时事件要么是骨架、要么是
   * 明显有正文的真身），**绝不用于判断磁盘读回的 `hit`**——那一步用
   * {@link hitStillEmpty}，它不参考内存状态。
   *
   * @param {object} event - 待判定事件。
   * @returns {boolean} 正文是否为空（骨架近似）。
   */
  function bodyLooksEmpty(event) {
    if (event === null || typeof event !== 'object') return false
    const data = event.data
    if (data === null || typeof data !== 'object') return true
    // 消息类：看 content 数组是否为空。
    if (MESSAGE_EVENT_TYPES.has(event.type)) {
      const message = event.type === 'user/message' ? data : data.message
      if (message === null || typeof message !== 'object') return true
      return Array.isArray(message.content) && message.content.length === 0
    }
    // 非消息类骨架：所有数组都被压成 `[]`。只要存在**非空**数组就是真身。
    for (const key of Object.keys(data)) {
      const value = data[key]
      if (Array.isArray(value) && value.length > 0) return false
    }
    return true
  }

  /**
   * 从磁盘读回的 `hit` 是否**仍然**是空正文（补不到真身）。
   *
   * ## 为什么不复用 {@link needsRepair}（缺陷 E3，实测）
   *
   * `needsRepair` 会查 `liveSkeletons`（内存日志里该 seq 是骨架）——这个判据
   * 对**待写批次**成立，但对**磁盘读回的 hit** 完全错误：hit 来自磁盘，
   * 内存里那个 seq 是骨架只说明「我们窗口化过它」，不说明磁盘上是空的。
   *
   * 复用会导致：`turn/start` 这类无数组字段的真身被 `bodyLooksEmpty` 近似判空，
   * 再叠加 `liveSkeletons` 命中 → 永远判「补不到」→ 整批拒绝。
   * 实测症状：`reason=unrepaired-seq-1`，而磁盘上 seq=1 明明是 `{turn:1}` 真身。
   *
   * 磁盘上的骨架只可能由本进程写入过（我们阻止了写盘），所以同进程内
   * `isSkeletonEvent`/`isSlimmedEvent` 足够；**不再参考 liveSkeletons**。
   *
   * @param {object} hit - 从磁盘读回的事件。
   * @returns {boolean} 是否仍不可用。
   */
  function hitStillEmpty(hit) {
    if (hit === null || typeof hit !== 'object') return true
    if (isSkeletonEvent(hit)) return true
    if (hasSyntheticId(hit)) return true
    if (MESSAGE_EVENT_TYPES.has(hit.type)) return isSlimmedEvent(hit)
    return false
  }

  /**
   * 把一批事件里的占位正文换成真实事件。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 待写入的事件。
   * @returns {object[]} 修复后的事件数组（可能原样）。
   */
  function repairBatch(sessionId, events) {
    if (!Array.isArray(events) || events.length === 0) return events
    // ## 写盘路径遇到列存视图：**先把会话切回真事件**（形态 B 阶段 3）
    //
    // 这一步是「写时切换」的第二道闸（第一道是混合容器的 `push` 陷阱）：
    // `persistBatch` / `materialize` 还有不经过 `append` 的入口
    // （`agent-loop:1676` 的 `appendUnstoredSuffix`、fork 的整段 materialize），
    // 一旦这些入口先到，会话的 `log` 还是列存容器 —— 那就先整体切换成真数组，
    // 再走原有的回盘判据。幂等：已切换的会话立即返回。
    //
    // 注意：**切换不等于数据安全**。切出来的那批事件是有损的（列存只保证
    // 宿主 fold / deriveMessages 的语义），所以下面的回盘判据照旧按
    // `prefixLength` 把它们逐条按盘上真身替换，一条都不能少。
    const hint = liveGuardHint(sessionId)
    if (hint?.compact !== undefined) hint.compact.decompact()
    let dirty = false
    for (const event of events) {
      if (needsRepair(event, hint)) { dirty = true; break }
    }
    if (!dirty) return events

    stats.guarded += 1
    // ## 按来源会话分组回盘（缺陷 E1/R8，fork 落盘实测）
    //
    // fork 出来的子会话是混合日志：继承前缀的**真身在父会话文件里**。
    // 早先只用 `{ id: sessionId }`（子会话）去读：
    //   rangeReader({ id: 子 }, ...) → 子文件还没落盘 → 返回空 → 整批拒绝
    // 实测症状：大会话 fork 后落盘报 `WRITEGUARD-REFUSE reason=read-empty`，
    // 等于「大会话 fork 不可用」。
    //
    // ## 为什么不能靠 `skeletonSourceOf`（R8 的真正根因）
    //
    // **宿主的写盘钩子拿到的永远是克隆件**：
    //   `dsh-session-persistence-jsonl:119` `materializeAppendBatch` → snapshotJsonValue
    //   `:236` `storage.persistBatch(header, batch, …)`   ← 钩子在这里，batch 已被克隆
    //
    // 所以 `skeletonSourceOf(event)` 在钩子里**恒 undefined**（WeakMap 不过拷贝边界），
    // 分组会退化成「全部归到子会话」→ 仍然 `RANGE-MISS`。
    //
    // 唯一还持有原始 provenance 的时刻是 `prepare`。所以那条映射由
    // `windowed-log` 在窗口化时按 sessionId 登记进全局注册表，
    // 这里用 `provenanceOf(sessionId)` 按 id 查回——与是否克隆无关。
    const provenance = provenanceOf(sessionId)
    /** @type {Map<string, number[]>} sourceId → seq 列表 */
    const bySource = new Map()
    for (const event of events) {
      if (!needsRepair(event, hint)) continue
      if (typeof event.seq !== 'number') continue
      // 来源判定（顺序即优先级）：
      //   0. 列存前缀的 `sourceOf(seq)`（零常驻：不建逐 seq 大 Map）
      //   1. 按写盘 id 登记的 provenance（克隆安全，正常路径）
      //   2. 按 seq 反查（写盘 id 与内存会话 id 不一致时的兜底）
      //   3. 事件自带标记（原始对象才有效）
      const source = hint?.compact?.sourceOf?.(event.seq)
        ?? provenance?.get(event.seq)
        ?? provenanceSourceBySeq(event.seq, sessionId)
        ?? skeletonSourceOf(event)
        ?? sessionId
      const bucket = bySource.get(source)
      if (bucket === undefined) bySource.set(source, [event.seq])
      else bucket.push(event.seq)
    }
    if (bySource.size === 0) return events

    /** @type {Map<number, object>} */
    const bySeq = new Map()
    let anyRead = false
    for (const [source, seqs] of bySource) {
      let lo = Number.POSITIVE_INFINITY
      let hi = -1
      for (const seq of seqs) {
        if (seq < lo) lo = seq
        if (seq > hi) hi = seq
      }
      if (hi < 0) continue
      let real
      try {
        real = rangeReader({ id: source }, lo, hi + 1)
      } catch (error) {
        stats.failed += 1
        diag(`WRITEGUARD-READ-FAIL id=${String(source).slice(0, 16)} [${lo},${hi + 1}) ${String(error)}`)
        continue
      }
      if (!Array.isArray(real) || real.length === 0) {
        stats.failed += 1
        diag(`WRITEGUARD-READ-EMPTY id=${String(source).slice(0, 16)} [${lo},${hi + 1}) 需 ${seqs.length} 条`)
        continue
      }
      anyRead = true
      for (const event of real) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
    }
    // 一个来源都读不到 → 整批拒绝（宁可写失败，不可写坏）。
    if (!anyRead) {
      stats.failed += 1
      return refuseBatch(sessionId, events, hint, 'read-empty')
    }
    let repaired = 0
    const out = []
    for (const event of events) {
      if (!needsRepair(event, hint)) { out.push(event); continue }
      const hit = bySeq.get(event.seq)
      if (hit === undefined || hitStillEmpty(hit)) {
        // 读回来还是空 → **整批拒绝**，绝不剔除（见 refuseBatch 的说明）。
        return refuseBatch(sessionId, events, hint, `unrepaired-seq-${event.seq}`)
      }
      out.push(hit)
      repaired += 1
    }
    stats.repaired += repaired
    if (repaired > 0) {
      const spans = [...bySource].map(([src, seqs]) => `${String(src).slice(0, 8)}:${seqs.length}`).join(',')
      diag(`WRITEGUARD-REPAIRED id=${String(sessionId).slice(0, 16)} repaired=${repaired} sources=[${spans}]`)
    }
    return out
  }

  /**
   * 拒绝整批写盘（**不做任何剔除**）。
   *
   * ## 为什么绝不能「剔除那一条、写其余的」（PERSISTENCE R0，实测）
   *
   * 会话日志是**只追加且 seq 必须稠密**的结构。把一条从批次里摘掉，磁盘上
   * 就出现 `0,2` 这样的空洞，而宿主 `append()` **不会抛错**——它
   * resolve 成功，调用方以为已持久化，文件却变成**永久不可读**：
   *
   *     row 1 has seq gap (expected 1, got 2)
   *
   * 这比「空正文」严重得多：空正文至少还能解析、还能回盘修；seq 空洞直接
   * 让整份会话报废。所以只要有一条补不到真身，**整批都不能写**。
   *
   * ## 为什么抛出而不是静默放行
   *
   * 抛出会让 `append()` 失败、调用方回滚，磁盘保持原样（安全）。
   * 错误信息直接点出「哪个 seq 是补不到的窗口骨架」，维护者一眼能定位；
   * 静默剔除只会留下一个几周后才被发现的空洞。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 原批次。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint
   *   内存侧判据（`isLiveSkeleton` 为点查，见 {@link liveGuardHint}）。
   * @param {string} reason - 拒绝原因（写进 diag 便于排查）。
   * @returns {never} 总是抛出。
   */
  function refuseBatch(sessionId, events, hint, reason) {
    const offenders = []
    for (const event of events) {
      if (!needsRepair(event, hint)) continue
      offenders.push(`${event.seq}:${event.type}`)
      if (offenders.length >= 8) break
    }
    stats.dropped += offenders.length === 0 ? 1 : offenders.length
    diag(
      `WRITEGUARD-REFUSE id=${String(sessionId).slice(0, 16)} reason=${reason}`
      + ` batch=${events.length} offenders=[${offenders.join(",")}]`
      + '（丢弃会造成 seq 空洞，整批拒绝）',
    )
    throw new Error(
      `session-firstpaint: refusing to write batch for session "${sessionId}" (${reason}): `
      + 'window skeleton cannot be rehydrated from disk; '
      + 'dropping it would leave a seq gap and permanently corrupt the session log',
    )
  }

  /**
   * 包装 `persistBatch`。
   *
   * @param {object} header - 会话 header。
   * @param {readonly object[]} events - 待写入批次。
   * @param {boolean} isMaterialized - 是否已有 artifact。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @returns {Promise<void>} 写入结果。
   */
  async function persistBatch(header, events, isMaterialized, inheritedEventCount) {
    stats.batches += 1
    const id = header?.id
    if (typeof id !== 'string') return originalPersistBatch.call(this, header, events, isMaterialized, inheritedEventCount)
    const fixed = repairBatch(id, events)
    return originalPersistBatch.call(this, header, fixed, isMaterialized, inheritedEventCount)
  }

  /**
   * 包装 `materialize`（原子重写整份）。
   *
   * @param {object} meta - 会话元信息。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @param {readonly object[]} events - 全部事件。
   * @returns {Promise<void>} 写入结果。
   */
  async function materialize(meta, inheritedEventCount, events) {
    const id = meta?.id
    if (typeof id !== 'string') return originalMaterialize.call(this, meta, inheritedEventCount, events)
    const fixed = repairBatch(id, events)
    return originalMaterialize.call(this, meta, inheritedEventCount, fixed)
  }

  Object.defineProperty(proto, 'persistBatch', {
    value: persistBatch,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  if (typeof originalMaterialize === 'function') {
    Object.defineProperty(proto, 'materialize', {
      value: materialize,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }

  const timer = setInterval(() => {
    if (stats.batches === 0 && stats.guarded === 0) return
    if (stats.guarded > 0 || stats.failed > 0) {
      diag(
        `WRITEGUARD batches=${stats.batches} guarded=${stats.guarded}`
        + ` repaired=${stats.repaired} dropped=${stats.dropped} failed=${stats.failed}`,
      )
    }
    stats.batches = 0
    stats.guarded = 0
    stats.repaired = 0
    stats.dropped = 0
    stats.failed = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  diag('WRITEGUARD-ARMED persistBatch/materialize（拒绝把空正文写盘）')

  // 打上「已安装」标记（PR #4 诉求 5）。
  //
  // 早先只**读** `proto[PATCHED]` 却从不赋值：第二次安装永远走不到
  // 「已有补丁就返回」的分支，于是原型上叠出 N 层 persistBatch 包装、
  // 每个都挂一个 60 s 的统计定时器（热重载时泄漏）。
  //
  // ## 去重键必须带上安装目标（不是全局"这个原型补过"）
  //
  // `persistBatch` 挂在宿主类原型上，而原型可能被**多个 persistence 实例**
  // 共享（同进程里不同 `root` 的实例、审计探针的多个 env）。本包装把
  // `persistence` / `sessionsRoot` / `sessionOf` 闭包在内部，所以
  // 「换个实例再装」本该真的再装一层：否则第二个实例拿到的是第一个实例的
  // root，护栏形同虚设（`tools/probe-persistence.mjs` 的 R7 半边用例实测
  // 从「抛错」退化成「空正文静默落盘」）。只有**同一实例重复安装**才算
  // 重复（热重载那条路径），那种情况直接返回空卸载函数。
  proto[PATCHED] = { persistence, sessionsRoot }

  return () => {
    clearInterval(timer)
    if (proto.persistBatch === persistBatch) {
      Object.defineProperty(proto, 'persistBatch', {
        value: originalPersistBatch,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    if (proto.materialize === materialize) {
      Object.defineProperty(proto, 'materialize', {
        value: originalMaterialize,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    // 只归还自己那份标记：外层实例卸载时不能把里层实例的标记一起抹掉
    // （否则里层明明还装着，下一次安装却以为没装过）。
    if (proto[PATCHED]?.persistence === persistence) {
      if (existing === undefined) delete proto[PATCHED]
      else proto[PATCHED] = existing
    }
    diag('WRITEGUARD stopped')
  }
}

export { isPlaceholderBody }
