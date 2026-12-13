/**
 * 会话事件瘦身：只砍**明确可以砍的大字段**，其余一律原样保留。
 *
 * ## 血泪教训：为什么从「白名单」改成「黑名单」
 *
 * ### 第一版（白名单，已废弃）—— 线上直接崩掉发消息
 *
 * 第一版按「折需要什么字段」列白名单：
 *
 *     const KEEP_DATA_KEYS = ['headerSeq', 'turn', 'step', 'reason', ...]
 *
 * 脱机验证全过（fold / derived / toolHistory / append 都对），但线上重启后
 * 一发消息就报 `messages is not iterable`。
 *
 * 根因：宿主的 `hasPromptRequest`（api-session-controller:965）这样取消息——
 *
 *     const messages = event.type === "agent/inbox/spliced" ? event.data.inserted : [event.data]
 *     for (const message of messages) { ... }
 *
 * `agent/inbox/spliced` 的 `data.inserted` 是消息数组，被白名单整个丢掉，
 * 于是 `messages` 为 `undefined`，`for...of` 抛 `is not iterable`。
 *
 * 实测这条会话有 **48 种**事件类型，白名单只覆盖了十几种。白名单方式
 * 在「宿主随时可能新增事件类型」的前提下**必然漏**，而漏掉的后果是运行时崩溃，
 * 不是降级。
 *
 * ### 现在的做法：黑名单
 *
 * **默认保留 `data` 的全部字段**，只砍「体积大且明确只用于展示/回放」的部分：
 *
 * | 砍掉 | 依据 | 实测占比 |
 * |---|---|---|
 * | `message.content` 的正文块 | `assertToolResultRewrite:403` 比较前把 content 置 `null`；正文走回盘 | 主体 |
 * | `assistant/message.stream` / `assistant/attempt.stream` | 只用于取首个 token 时间；构造校验只要求是数组 | 5,698 处 |
 * | `tool/ptc-dispatch.content` | 工具内容，展示时回盘 | 少量 |
 * | `web/deepseek-search-llm-request.body` | 搜索请求体，仅在追踪时用 | 少量 |
 * | 未引用的 `request/header.tools` | 只有被 `developer/message.headerSeq` 引用的才需要 | 见下 |
 *
 * **其余全部原样保留**，包括 `agent/inbox/spliced.inserted`、`todos`、
 * `shadowedSeqs`、`files`、`targets` 等所有数组字段。
 *
 * ## 必须保留的硬约束（逐条实测过，不能动）
 *
 * | 字段 | 依据 |
 * |---|---|
 * | `type` / `seq` / `time` | `applySurfaceEvent` 定位 |
 * | `surfaceOp` / `sourceEventSeqs` | `validateSurfaceMetadata` |
 * | `ignorable` | `assertSessionEventEnvelope`（只收 `true` 或缺省）；`pluginRecordOf` 要求 `=== true` 才认插件记录 |
 * | `message.id` / `role` / `source` / `content`（数组） | `assertMessageEventShape:257-274` |
 * | `content` 里的 `tool-addition` / `tool-removal` 块 | `validateSessionEventData:260` 要求与 `headerSeq` 共存 |
 * | `data.headerSeq` | 同上 |
 * | `data.header.config`（含 provider/model） | `assertCurrentLlmShape:179` |
 * | `data.header.tools`（**每一条**都要） | `ToolHistoryProjection.apply:711` 给每条 header 建 Map，并用最新一条填 `active` |
 * | `data.turn` / `step` / **`stream`（必须是数组）** | `assertAssistantSettlementShape:214` |
 * | `source.kind` / `source.callId` / `message.toolCallId` | `assertMessageEventShape:267-297` |
 * | **`agent/inbox/spliced.inserted`（必须是数组）** | `hasPromptRequest:965` 直接 `for...of` |
 *
 * ## 空 content 的语义（两处冲突，必须都满足）
 *
 * ① `deriveEventMessage`（surface.js:94）对 `content.length === 0` 的
 *    `system` / `developer` / `assistant` 返回 `null`。把有内容的消息清成空
 *    数组会让它从 `derived` 里消失（实测 1,502 条掉到 776 条）。
 * ② 但**原本就空**的消息必须保持空 —— 宿主用 `length === 0` 表达「空节点只占
 *    surface 位置，不进历史」。塞占位会让 `derived` 多出消息（实测涨到 1,516 条）。
 *
 * 所以：原本非空 → 留占位块；原本就空 → 保持空。
 */

/** 消息类事件类型（与宿主 `isMessageEventType` 一致）。 */
const MESSAGE_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

/**
 * `content` 里**可以清空正文**的块类型。
 *
 * 白名单式：只有这些块的 `text` 会被清掉，其余块（`image` / `tool-call` /
 * `tool-addition` / `tool-removal` / 任何未知类型）一律原样保留。
 *
 * ## 为什么必须按块白名单，不能整段替换（线上事故）
 *
 * 早先的做法是「保留 tool-addition/tool-removal，其余全部替换成占位文本」。
 * 结果 `image` 块被删掉，于是 `image/offload` 校验失败：
 *
 *     resume failed for session "session-6e78a916-…": SessionQueryError:
 *     stored session "…" is corrupt: invalid seed event at index 9625:
 *     image/offload: image index 0 does not exist (gateway/internal)
 *
 * ## `imageIndexes` 的真实语义（2026-12-07 用宿主源码核实，勿再误判）
 *
 * 它**不是** `content` 数组下标，而是「**第几张图片**」的序号 —— 只数 `image`
 * 块、按 `content` 深度优先出现顺序从 0 计。判定依据是宿主
 * `dsh-compaction-image-offload/lib/types/project-message.js` 的
 * `offloadMessageImages`：它对该消息内每个 `image` 块递增 `imageIndex`，
 * 只在 `imageIndex === indexes[selected]` 时把该块标记 `offloaded: true`。
 *
 * 因此下面这种消息（`content = [text, image]`）声明 `imageIndexes: [0]` 是
 * **完全正确**的：第 0 张图片就是 `content[1]`。
 *
 *     {"type":"text",  "text":"<path>…png</path>"}
 *     {"type":"image", "source":{…}}
 *
 * 只数 image 块，所以清掉 image 块会让序号越界，整个会话**无法 resume** ——
 * 这才是上面那条报错的成因。
 *
 * 曾经据此误以为「声明 [0] 但图片在 content[1]」是宿主 bug，把 79 处
 * `[0]` 批量改成 `[1]`，反而把 3 个本来正常的会话改坏。判据必须用宿主真实的
 * `imageOffloadProjection.project()` 回放，不能用 content 下标去核对。
 *
 * 该会话实测的块构成：
 *
 * | 块类型 | 数量 | 总体积 | 占比 | 平均 |
 * |---|---|---|---|---|
 * | `text` | 16,479 | 14.39 MB | 41.4% | 916 B |
 * | `tool-call` | 10,562 | 12.95 MB | 37.3% | 1,286 B |
 * | `reasoning` | 3,552 | 7.26 MB | 20.9% | 2,144 B |
 * | `image` | 761 | 0.15 MB | 0.4% | 207 B |
 *
 * `image` 只占 0.4% —— 精简它省不了什么，却能毁掉整个会话。
 */
const TRIMMABLE_BLOCK_TYPES = new Set(['text', 'reasoning'])

/**
 * 插件标记注册表（**全局单例**，跨热重载共享）。
 *
 * ## 为什么必须是全局的（优先级 3，smoke 指出）
 *
 * 模块内的 `const SKELETONS = new WeakSet()` 在插件热重载后是**两份**：
 * 旧代码给已窗口化会话的骨架打的标记在新模块里查不到。后果：
 *
 *     eventAt(seq) → isSkeleton(hit) 判 false → 不回盘 → 返回骨架
 *     → deriveMessages 拿到空正文 → **正文永久丢失**（重启才恢复）
 *
 * 所以注册表挂在 `globalThis` 上（用 `Symbol.for` 键，跨模块实例可见），
 * 热重载后新旧模块**共用同一份** WeakSet/WeakMap。
 *
 * ## 为什么用 WeakSet/WeakMap 而不是挂自有 Symbol 键（缺陷 A/C）
 *
 * 宿主 `snapshotJsonValue` 要求 `Reflect.ownKeys(value)` **全是可枚举字符串键**，
 * 遇到任何自有 Symbol 键直接 `return undefined`：
 *
 *     snapshotJsonValue(sk)                        -> undefined
 *     Session.create('x',[sk],header,0,[])
 *       -> Error: seed event at index 0 is not losslessly JSON-serializable
 *
 * 于是 `Session.create(snapshotEvents())`、`SessionStore.fork()`、
 * 以及 `slim-memo` 的冷读路径（瘦身事件当 seed）全被炸掉。
 * WeakSet 语义等价且**完全不污染事件对象**。
 *
 * ## 注意：标记不跨拷贝
 *
 * `structuredClone` / `JSON` 往返 / spread 都会产生**新对象**，不在集合里。
 * 这是对的（克隆体本来就不是我们的对象）；写盘安全因此**不靠标记**，
 * 而靠 `prepare` 入口与 `persistBatch` 入口的显式回盘，
 * 见 `windowed-log.js` 的 `rehydrateSeed` / `rehydrateForWrite`。
 */
const REGISTRY_KEY = Symbol.for('dsh.sessionFirstpaint.markers')

/** 全局单例标记注册表（热重载后仍指向同一对象）。 */
function markerRegistry() {
  let registry = globalThis[REGISTRY_KEY]
  if (registry === undefined || registry === null) {
    registry = {
      /** 窗口化骨架。 */
      skeletons: new WeakSet(),
      /** 骨架 → 来源会话 id。 */
      sources: new WeakMap(),
      /** `slimEvent` 真的清空过正文的瘦身事件。 */
      slimmed: new WeakSet(),
      /**
       * R6：**克隆安全**的瘦身线索（消息 id / callId → 53 位哈希）。
       *
       * `slimmed` 是 WeakSet：`structuredClone` / JSON 往返 / spread 产生的新对象
       * 不在集合里，于是 `isSlimmedEvent` 对克隆体恒 false。写盘守卫拿到的
       * `persistBatch` 批次正是克隆件（宿主 `snapshotJsonValue` 深拷贝），
       * 骨架的 `synthetic-id` / `time-zero` 能跨过去，瘦身事件原来**没有任何**
       * 跨克隆线索（`index.js` 的克隆安全审计表把 `slimmed-marker` 标为「否」）。
       *
       * 这里登记的是**事件自带的真实标识**（清单见 {@link slimIdentityOf}），
       * 不往事件上写任何自有键/data 键（`data.__sfpShell` 的坏模式已被用户否决）：
       *   - 消息类：`message.id`（user/message 取 `data.id`，其余取 `data.message.id`）；
       *   - 非消息类：`data.callId`（`tool/ptc-dispatch` 等）。
       * id 字符串本身**不保留**：只存 53 位哈希（`Map<number, true>`，约 16 B 条目），
       * 避免为了标记再常驻一份 message id。
       *
       * 有界（{@link SLIMMED_FINGERPRINT_MAX}）：超限按插入序淘汰最旧，
       * 退化方向是「老会话的克隆线索失效、回落到形状弱证据」，**不会造成数据损坏**。
       */
      slimmedFingerprints: new Map(),
      /** R6：指纹回补命中的次数（WeakSet 未命中、指纹命中）——真机可观测。 */
      slimmedFingerprintHits: 0,
      /**
       * `sessionId → Map<seq, 真实来源会话 id>`。
       *
       * ## 为什么必须按 sessionId 持久化 provenance（缺陷 R8，persistence 实测）
       *
       * **宿主写盘钩子 `persistBatch` 拿到的永远是克隆件。**
       * `dsh-session-persistence-jsonl`：
       *
       *     :119  const batch = materializeAppendBatch(events)   ← snapshotJsonValue 深拷贝
       *     :214  await this.persistContiguous(materializeAppendBatch(batch))
       *     :236  await this.storage.persistBatch(this.header, batch, ...)  ← 钩子在这里
       *
       * 克隆在第 119/214 行，钩子在 236 行。所以：
       *   - `isSkeletonEvent(clone)`  → **恒 false**（WeakSet 里没有克隆件）
       *   - `skeletonSourceOf(clone)` → **恒 undefined**（WeakMap 同理）
       *   - 只有合成 id（普通字符串）能跨过去
       *
       * 这意味着「按 `skeletonSourceOf` 分组回盘」在 `persistBatch` 里**不可能生效**。
       * 唯一还持有原始 provenance 的时刻是 `prepare`（手上是原始 seed）。
       * 所以 `prepare` 把 `Map<seq, source>` 按 sessionId 存到这里，写盘侧按 id 查回。
       *
       * 用 `Map`（不是 WeakMap）因为它以 id 字符串为键；条目在会话卸载时由
       * `releaseProvenance` 清理，避免无限增长。
       *
       * ## 累积泄漏修复（0.5.8）
       *
       * 这份表挂在 `globalThis` 上、键是**字符串**，所以 GC 永远不会回收它。
       * 实测的泄漏路径是 **fork**：普通冷读时 `recordProvenance` 收到空 Map
       * 走 `delete` 分支（不留条目），只有 `prepare` 窗口化出骨架才登记；
       * 而 agent-team / subagent-fork 每 fork 一次就多一个 sessionId 条目，
       * 一个 10 万条会话约 9.8 万项 × 约 35 B ≈ **3.5 MB**（
       * `tools/probe-provenance-leak.mjs` 实测 3.47 MB；lead 按 50~60 B/项
       * 推演的是 5~6 MB，量级一致），进程生命周期内永不释放。
       * 反复打开同一会话不涨（这正是一批只测「重复 open」的探针
       * 没发现它的原因）。
       *
       * 两层防护：
       *   1. `index.js` 接 `session/disposed` → {@link releaseProvenance}；
       *   2. 这里的 LRU 硬上限 {@link PROVENANCE_MAX}。热重载场景下旧 fiber
       *      已经 dispose、新 fiber 收不到旧会话的 disposed 事件，光靠第 1 层
       *      不够，所以第 2 层是**必须有**的兜底。
       */
      provenance: new Map(),
      /**
       * `sessionId → 该条目最后一次被写入的 `Date.now()`。
       *
       * 只服务于 {@link sweepProvenance} 的**年龄闸**：热重载清理必须避开
       * 「刚 prepare 完、还没来得及 `enter` 进 store」的会话——
       * 那一刻 `ctx.sessions.get(id)` 是 undefined，按存在性判活会把
       * **正在用的** provenance 删掉。有了时间戳就能只清「明显是上辈子
       * 遗留」的条目（默认 > {@link SWEEP_MIN_AGE_MS}）。
       */
      provenanceAt: new Map(),
      /**
       * provenance 表的可观测计数（跨热重载共享，供诊断/探针读取）。
       *
       * `evicted` 持续上涨说明上限在频繁淘汰：要么是 fork 太频繁（正常，说明
       * 兜底起作用），要么是上限偏小导致写盘侧按 seq 反查退化（需要调大）。
       */
      provenanceStats: { recorded: 0, released: 0, evicted: 0, peak: 0, diag: null },
    }
    Object.defineProperty(globalThis, REGISTRY_KEY, {
      value: registry,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  }
  // 热重载可能遇到旧版本留下的不完整表，补齐缺的成员。
  registry.skeletons ??= new WeakSet()
  registry.sources ??= new WeakMap()
  registry.slimmed ??= new WeakSet()
  registry.slimmedFingerprints ??= new Map()
  registry.slimmedFingerprintHits ??= 0
  registry.provenance ??= new Map()
  registry.provenanceAt ??= new Map()
  registry.provenanceStats ??= { recorded: 0, released: 0, evicted: 0, peak: 0, diag: null }
  return registry
}

const MARKERS = markerRegistry()

/**
 * `MARKERS.provenance` 的条目数硬上限（LRU 淘汰）。
 *
 * ## 为什么是 64
 *
 * 这个值同时影响两件事，方向相反：
 *
 * | 太小 | 太大 |
 * |---|---|
 * | {@link provenanceSourceBySeq} 遍历**所有**已登记会话做 seq 反查，条目被淘汰后 fork 链会丢掉来源 → 写盘侧退化成「按子会话读」→ `RANGE-MISS` → 写盘防护整批拒绝 | 每项实测 3.47 MB（10 万条会话），上限本身变成常驻内存 |
 *
 * 实测依据：
 *   - fork 链深度（agent-team / subagent 嵌套）实测一般 **< 10**；
 *   - 同一份 `provenance` 也只在 `prepare`→`persistBatch` 之间需要，而
 *     `session/disposed` 会立刻释放正常路径的条目；
 *   - 64 × 3.47 MB ≈ 222 MB 是**最坏**情形（64 个各 10 万条的窗口化会话
 *     同时挂着），而且只有 64 个会话都还活着才会到这个量级——真实桌面场景
 *     远达不到（同时「活动」的窗口化大会话通常 < 5）。
 *
 * 取 64 让「fork 链 + 并发活动会话」有充足余量，同时把泄漏从
 * 「随 fork 次数无界上涨」压成「有界常数」。
 *
 * @type {number}
 */
export const PROVENANCE_ENTRY_BUDGET = 200_000

/**
 * @deprecated 旧「会话数」上限（64）。现由 {@link PROVENANCE_ENTRY_BUDGET} 取代：
 * 上限口径从「会话数」改成「所有会话合计条目数」，因为单会话 9.8 万项 ≈ 3.5 MB，
 * 64 个会话的上界是 ≈222 MB。保留本常量只为旧探针 `import` 不报错，不再参与淘汰。
 */
export const PROVENANCE_MAX = 64

/**
 * LRU 淘汰：`Map` 的插入顺序天然就是 LRU（命中时 `delete` + 重新 `set` 上浮）。
 *
 * @returns {void}
 */
function evictProvenanceOverflow() {
  const table = MARKERS.provenance
  const at = MARKERS.provenanceAt
  const stats = MARKERS.provenanceStats
  // 口径：**所有会话合计条目数**（`Map<seq, sourceId>` 的总 size），不是会话数。
  // 现场求和而不是维护计数器：会话数很少（几十），且热重载后旧实例的写入不会被新计数器看见。
  let entries = 0
  for (const sources of table.values()) entries += sources.size
  if (entries <= PROVENANCE_ENTRY_BUDGET) return
  let evicted = 0
  while (entries > PROVENANCE_ENTRY_BUDGET && table.size > 0) {
    // 取最早插入的 key（最久未用）。Map 迭代器首个元素就是它。
    const oldest = table.keys().next()
    if (oldest.done === true) break
    const sources = table.get(oldest.value)
    if (sources !== undefined) entries -= sources.size
    table.delete(oldest.value)
    at.delete(oldest.value)
    evicted += 1
  }
  if (evicted === 0) return
  stats.evicted += evicted
  stats.evictions = (stats.evictions === undefined ? 0 : stats.evictions) + evicted
  // 只在前几次淘汰时打 diag（每次 fork 都会走到这里，全打会把日志刷爆）。
  // 线上判断「是否在频繁淘汰」看 `provenanceStats().evictions` 累计计数。
  if (stats.evicted <= 8 && typeof stats.diag === 'function') {
    try {
      stats.diag(`PROVENANCE-EVICT 淘汰 ${evicted} 个会话（条目预算 ${PROVENANCE_ENTRY_BUDGET}，累计 ${stats.evicted}）`) //#FSP:044DB
    } catch {
      // 诊断失败不影响主流程。
    }
  }
}

/**
 * 记录一个会话的「seq → 真实来源会话 id」映射。
 *
 * 由 `windowed-log.prepare` 在**还持有原始 seed** 时调用（那是唯一可靠的时刻，
 * 见 `MARKERS.provenance` 的说明）。写盘侧 `persistBatch` 靠 id 查回，
 * 因为钩子拿到的是克隆件、标记全丢。
 *
 * 登记后立刻做 LRU 上限检查（{@link PROVENANCE_ENTRY_BUDGET}）：这份表挂在
 * `globalThis` 上、键是字符串，GC 收不掉它，不设上限就是**无界累积**
 * （fork 一次涨 3.5 MB，见 `MARKERS.provenance` 的泄漏说明）。
 *
 * @param {string} sessionId - 会话 id。
 * @param {Map<number, string> | undefined} sources - seq → 来源 id；空则清除。
 * @returns {void}
 */
export function recordProvenance(sessionId, sources) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const table = MARKERS.provenance
  const at = MARKERS.provenanceAt
  const stats = MARKERS.provenanceStats
  if (sources === undefined || sources.size === 0) {
    table.delete(sessionId)
    at.delete(sessionId)
    return
  }
  // 命中已有条目时先删再插，让它上浮到 Map 尾部（LRU 的「最近使用」端）。
  if (table.has(sessionId)) table.delete(sessionId)
  table.set(sessionId, sources)
  // 时间戳也一起上浮（重写 = 刷新年龄）。
  at.delete(sessionId)
  at.set(sessionId, Date.now())
  stats.recorded += 1
  if (table.size > stats.peak) stats.peak = table.size
  evictProvenanceOverflow()
}

/**
 * 读 provenance 表的可观测计数（只读，供诊断与探针使用）。
 *
 * 只返回标量，**不返回表本身**：探针要观察的是「条目数有没有越界」，
 * 不需要（也不应该）拿到 `Map<number, string>` 里的会话内容。
 *
 * @returns {{ sessions: number, entries: number, evictions: number, bytesApprox: number }} 计数快照（bytesApprox 口径见函数体）。
 */
export function provenanceStats() {
  const table = MARKERS.provenance
  let entries = 0
  for (const sources of table.values()) entries += sources.size
  return {
    sessions: table.size,
    entries,
    evictions: MARKERS.provenanceStats.evictions === undefined ? 0 : MARKERS.provenanceStats.evictions,
    // 口径：**条目数 × 40 B** 粗估（`Map<number, string>` 每项 key/value + 哈希槽摊薄；
    // 与 `MARKERS.provenance` 说明里「每项实测 3.47 MB / 10 万条 ≈ 36 B/项」同量级）。
    bytesApprox: entries * 40,
  }
}

/**
 * 给 provenance 模块注入诊断输出函数（用于「是否在频繁淘汰」的线上判断）。
 *
 * 由 `index.js` 在 `ctx.effect` 里接上 `diag`；卸载时传 `undefined` 撤回。
 * 用注入而不是直接 import `index.js` 的 `diag`：`slim-events` 被
 * `windowed-log` / `write-guard` 等纯逻辑模块依赖，不该反向依赖插件入口。
 *
 * @param {((line: string) => void) | undefined} sink - 诊断函数。
 * @returns {void}
 */
export function setProvenanceDiag(sink) {
  // 卸载路径（index.js 在 effect 清理里传 `undefined`）→ **清空整个 registry**：
  // provenance 挂在 `globalThis` 上，插件卸载/热重载后旧条目不会被 GC 收掉。
  if (typeof sink !== 'function') {
    MARKERS.provenance.clear()
    MARKERS.provenanceAt.clear()
  }
  MARKERS.provenanceStats.diag = typeof sink === 'function' ? sink : null
}

/**
 * 清空整个 provenance registry（卸载/测试显式调用；返回清掉的会话数）。
 *
 * @returns {number} 被清掉的会话条目数。
 */
export function clearProvenanceRegistry() {
  const table = MARKERS.provenance
  const removed = table.size
  table.clear()
  MARKERS.provenanceAt.clear()
  return removed
}

/**
 * {@link sweepProvenance} 的年龄下限：只清「登记超过这么久」的条目。
 *
 * ## 为什么需要年龄闸（探针自己差点踩到的误删）
 *
 * `ctx.sessions.get(id)` 判的是「是否 **enter** 过 store」，但窗口化发生在
 * `prepare` 里，而 `prepare` → `enter` 之间是**两个独立调用**（宿主 `create`
 * 与 agent 工厂连着调，但公共 API 允许插入任意工作）。在那个窗口里：
 *
 *     provenance 已登记（recordProvenance 在 tryWindow 里）
 *     ctx.sessions.get(id) → undefined      ← 还没 enter
 *
 * 纯按存在性判活会把**正在用的**条目删掉 → 该会话之后写盘 `provenanceOf`
 * 返回 undefined → 退回按子会话读 → `RANGE-MISS` → 写盘防护整批拒绝。
 *
 * 取 30 秒：热重载遗留的条目一定远老于此（插件重装不会在 30 秒内把
 * 「prepare 但没 enter」的会话留在表里），而正常的 prepare→enter 是
 * 同步连续调用、毫秒级。
 *
 * @type {number}
 */
export const SWEEP_MIN_AGE_MS = 30_000

/**
 * 扫一遍 provenance 表，删掉「已不再活着」的会话条目。
 *
 * 这是**第三层**（在 `session/disposed` 与 LRU 之外）的补漏，专门处理
 * 热重载留下的孤儿条目：旧 fiber dispose 后新 fiber 装上时，宿主不会
 * 重放 `session/disposed`，那些早已卸载的会话的条目会一直挂着，直到被 LRU
 * 挤掉。装上时扫一次即可把「已经不存在的会话」立刻清掉。
 *
 * 判据**只能看会话是否活着**（`ctx.sessions.get(id)` 有没有）：绝不能按
 * 「不在 `list()` 里」来删——不少宿主实现 `list()` 只返回已落盘的会话，
 * 刚创建还没 flush 的会话会被误删，那样 fork 写盘会退化成 `RANGE-MISS`。
 *
 * 另外还有**年龄闸**（{@link SWEEP_MIN_AGE_MS}）：太新的条目不删，
 * 避免误删「prepare 完还没 enter」的在用会话。见那里的说明。
 *
 * @param {(sessionId: string) => boolean} isLive - 该 id 的会话是否仍存在。
 * @param {number} [now] - 当前时刻（测试可注入）。
 * @returns {number} 清掉的条目数。
 */
export function sweepProvenance(isLive, now) {
  if (typeof isLive !== 'function') return 0
  const table = MARKERS.provenance
  if (table.size === 0) return 0
  const at = MARKERS.provenanceAt
  const clock = typeof now === 'number' ? now : Date.now()
  /** @type {string[]} */
  const dead = []
  for (const sessionId of table.keys()) {
    // 年龄闸优先：太新的条目一律保留（可能正在 prepare→enter 之间）。
    const recordedAt = at.get(sessionId)
    if (typeof recordedAt === 'number' && clock - recordedAt < SWEEP_MIN_AGE_MS) continue
    let live = false
    try {
      live = isLive(sessionId) === true
    } catch {
      // 判据本身抛错时保守处理：**不删**（宁可留一条，不可误删在用的）。
      live = true
    }
    if (!live) dead.push(sessionId)
  }
  for (const sessionId of dead) {
    table.delete(sessionId)
    at.delete(sessionId)
  }
  // 防御性对齐：`provenanceAt` 是 `provenance` 的影子表，正常路径两者同步增删。
  // 这里再删一次「有戳无条目」的残留（上限 64，代价可忽略），保证两表不漂移。
  for (const sessionId of [...at.keys()]) {
    if (!table.has(sessionId)) at.delete(sessionId)
  }
  if (dead.length > 0) MARKERS.provenanceStats.released += dead.length
  return dead.length
}

/**
 * 取一个会话的 provenance 映射。
 *
 * 命中时把条目上浮到 Map 尾部（`delete` + 重新 `set`），这样**正在写盘的
 * 会话不会被 LRU 淘汰**：`write-guard` 每次写盘都会查一次，查过就是"最近使用"。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {Map<number, string> | undefined} seq → 来源 id。
 */
export function provenanceOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const table = MARKERS.provenance
  const sources = table.get(sessionId)
  if (sources === undefined) return undefined
  // LRU 上浮：删了重插，插入顺序即「最近使用」顺序。
  table.delete(sessionId)
  table.set(sessionId, sources)
  // 时间戳也一起上浮（读一次 = 刷新年龄，避免被 sweep 误删）。
  MARKERS.provenanceAt.delete(sessionId)
  MARKERS.provenanceAt.set(sessionId, Date.now())
  return sources
}

/**
 * 释放一个会话的 provenance（会话卸载时调用，避免 Map 无限增长）。
 *
 * 由 `index.js` 的 `session/disposed` 监听器调用。这是**第一层**防护；
 * 第二层是 {@link PROVENANCE_MAX} 的 LRU 兜底（热重载后旧 fiber 已 dispose、
 * 新 fiber 收不到旧会话的 disposed 事件，所以光靠这一层不够）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 是否真的删掉了一个条目（用于探针断言）。
 */
export function releaseProvenance(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  MARKERS.provenanceAt.delete(sessionId)
  if (MARKERS.provenance.delete(sessionId)) {
    MARKERS.provenanceStats.released += 1
    return true
  }
  return false
}

/**
 * 按 seq 反查 provenance：在**所有**已登记会话里找谁把这个 seq 标成了某个来源。
 *
 * ## 为什么需要按 seq 反查（R8 健壮性，实测）
 *
 * `provenanceOf(sessionId)` 要求写盘用的 id 与窗口化时的内存会话 id **一致**。
 * 真实宿主里它们通常一致，但存在不一致的路径：
 *   - `api-session-controller:814` 的 fork→persist 链
 *   - 导出/迁移工具、测试夹具自建 handle
 * 实测：`prepare('s-child')` + `persistence.create({id:'s-child-disk'})`
 * 时 `provenanceOf('s-child-disk')` 为 undefined → 退化成按子会话读 → `RANGE-MISS`。
 *
 * 按 seq 反查是安全的兜底：骨架 seq 在**同一个已窗口化会话**里是唯一的，
 * 而且只在「按 id 查不到」时才走这条（正常路径零开销）。
 *
 * 若多个会话都登记了同一个 seq（fork 链里很常见 —— 父子共享 seq 空间），
 * 取**第一个非本会话**的来源；都没有则返回 undefined（调用方退回 sessionId）。
 *
 * @param {number} seq - 事件 seq。
 * @param {string} selfId - 当前写盘的会话 id（其自身来源不算命中）。
 * @returns {string | undefined} 来源会话 id。
 */
export function provenanceSourceBySeq(seq, selfId) {
  if (typeof seq !== 'number') return undefined
  for (const [owner, sources] of MARKERS.provenance) {
    const source = sources.get(seq)
    if (source === undefined) continue
    if (source === owner) continue
    if (typeof selfId === 'string' && source === selfId) continue
    return source
  }
  return undefined
}

/**
 * 瘦身标记的**兼容常量**。
 *
 * 0.5.7 起瘦身标记改走 `MARKERS.slimmed`（WeakSet），不再挂自有 Symbol 键。
 * 这个常量只为兼容可能残留的旧引用而保留名字，**不要再用它读写标记**。
 *
 * @deprecated 用 `isSlimmedEvent` / `markSlimmed`。
 */
const SLIMMED_EVENT = Symbol.for('dsh.sessionFirstpaint.slimmedEvent')

/**
 * R6：指纹表上限（LRU，插入序淘汰最旧）。
 *
 * 262,144 ≈ 4 MB 上界（16 B/条目）；对「10 万条会话 + 若干并存会话」足够，
 * 一旦超出说明进程已经开过大量会话，老会话退回形状弱证据是可接受的降级方向。
 */
const SLIMMED_FINGERPRINT_MAX = 262_144

/**
 * R6：取一条事件**自带的、跨克隆不变的真实标识**（只读，不造值）。
 *
 * - 消息类：`message.id`（`user/message` 的 message 就是 `data`）；
 * - 非消息类：`data.callId`（`tool/ptc-dispatch` 等工具派发事件带真 callId）。
 *
 * 两者都拿不到 → `undefined`（该条**没有**克隆安全线索，只能靠形状弱证据）。
 *
 * 为什么不用 `(type, seq, time)` 三元组：seq 在每个会话都从 0 起，跨会话必撞；
 * message.id / callId 是宿主生成的真实唯一标识，克隆后原样保留。
 *
 * @param {object} event - 任意事件（真身或克隆体）。
 * @returns {string | undefined} 标识；没有则 `undefined`。
 */
function slimIdentityOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  const data = event.data
  if (data === null || typeof data !== 'object') return undefined
  const message = event.type === 'user/message' ? data : data.message
  if (message !== null && typeof message === 'object'
    && typeof message.id === 'string' && message.id !== '') {
    return message.id
  }
  if (typeof data.callId === 'string' && data.callId !== '') return data.callId
  return undefined
}

/**
 * R6：把标识哈希成 53 位安全整数（FNV-1a 双通道混合，确定、无随机化）。
 *
 * 53 位键空间对 26 万条目的碰撞概率 ≈ n²/2^54 ≈ 4e-6；即使碰撞，后果也只是
 * 「多回盘一次真身」（isSlimmedEvent 的所有消费者都按「去磁盘取真身」处理），
 * **不会**产生数据改写。
 *
 * @param {string} identity - 非空标识。
 * @returns {number} [0, 2^53) 的安全整数。
 */
function slimFingerprintOf(identity) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < identity.length; i += 1) {
    const code = identity.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0
  }
  return h1 * 2097152 + (h2 & 0x1fffff)
}

/**
 * R6：把一条事件的克隆安全指纹登记进共享表（有界 LRU）。
 *
 * @param {object} event - 瘦身产物（或携带其标识的骨架）。
 * @returns {void}
 */
function rememberSlimFingerprint(event) {
  const identity = slimIdentityOf(event)
  if (identity === undefined) return
  const fingerprints = MARKERS.slimmedFingerprints
  if (!(fingerprints instanceof Map)) return
  const key = slimFingerprintOf(identity)
  // 命中已有键时先删后插：Map 保持插入序，等于把该条移到队尾（LRU）。
  fingerprints.delete(key)
  fingerprints.set(key, true)
  while (fingerprints.size > SLIMMED_FINGERPRINT_MAX) {
    const oldest = fingerprints.keys().next()
    if (oldest.done === true) break
    fingerprints.delete(oldest.value)
  }
}

/**
 * 把一条事件登记为「正文被瘦身过」。
 *
 * 同时登记两处判据（R6）：
 *   1. `MARKERS.slimmed`（WeakSet，进程内对象身份，零成本主判据）；
 *   2. `MARKERS.slimmedFingerprints`（真实 id 的 53 位哈希，**跨克隆存活**）。
 *
 * @param {object} event - 瘦身事件。
 * @returns {object} 同一个对象。
 */
export function markSlimmed(event) {
  if (event !== null && typeof event === 'object') {
    MARKERS.slimmed.add(event)
    rememberSlimFingerprint(event)
  }
  return event
}

/**
 * 该事件是否由 `slimEvent` 清空过正文。
 *
 * 只认标记，不看内容：磁盘上本来就有 1,908 条合法的空文本消息
 * （`[reasoning(""), tool-call]`），靠内容判断必然误伤。
 *
 * ## 三个判据（按成本从低到高）
 *
 * 1. `MARKERS.slimmed`（WeakSet）：本进程内的原始对象，O(1)、零分配；
 * 2. 旧 `SLIMMED_EVENT` 自有 Symbol（0.5.6 及更早，热重载窗口期）；
 * 3. **R6 克隆安全指纹**：`structuredClone` / JSON 往返后的新对象不在 WeakSet 里，
 *    但它保留真实 `message.id` / `data.callId`；按该标识的 53 位哈希回查
 *    `MARKERS.slimmedFingerprints`（见 {@link markSlimmed} 与 {@link slimIdentityOf}）。
 *
 * ## 第 3 条为什么不会误伤（判据的边界）
 *
 * - 新追加的用户消息 id 是宿主新生成的，**不在**指纹表里 → 不会被判成瘦身；
 * - 磁盘上本来就空的 1,908 条真身回复：只要它们没被本进程瘦身过，就不在表里 →
 *   仍按「无标记」处理（形状判据另由 `shell-shape` 负责，本函数不碰内容）；
 * - 同一个 id 的真身与瘦身副本同时存在时（fork / 回填），真身会被判 true →
 *   消费者只会**多回盘一次真身**（幂等、无数据改写），失败方向是「保守」。
 *
 * ## 残留缺口（已在报告 R6 列出）
 *
 * - 没有 `message.id` 且没有 `data.callId` 的事件（部分未知类型）**没有**
 *   克隆安全线索，只能依赖 `shell-shape` 的弱证据 `payload-emptied:*`；
 * - 指纹表有界（{@link SLIMMED_FINGERPRINT_MAX}）：超限后最老会话退化为弱证据。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否需要补正文。
 */
export function isSlimmedEvent(event) {
  if (event === null || typeof event !== 'object') return false
  if (MARKERS.slimmed.has(event)) return true
  // 旧版本遗留的自有 Symbol 标记（热重载窗口期）
  if (event[SLIMMED_EVENT] === true) return true
  // R6：克隆安全指纹（只在 WeakSet / 旧 Symbol 都未命中时才算哈希）。
  const identity = slimIdentityOf(event)
  if (identity === undefined) return false
  const fingerprints = MARKERS.slimmedFingerprints
  if (!(fingerprints instanceof Map) || fingerprints.size === 0) return false
  if (fingerprints.has(slimFingerprintOf(identity)) !== true) return false
  MARKERS.slimmedFingerprintHits += 1
  return true
}

/**
 * R6：克隆安全指纹表的可观测快照（真机汇总行 / 探针用）。
 *
 * `learned` 是当前表内条目数（有界，见 SLIMMED_FINGERPRINT_MAX）；
 * `hits` 是「WeakSet 未命中、靠指纹翻回 true」的次数 —— 真机上 >0 就证明
 * 本修复确实接住了跨克隆路径（修复前该路径恒为 false）。
 *
 * @returns {{ learned: number, max: number, hits: number }} 快照。
 */
export function slimmedCloneStats() {
  const fingerprints = MARKERS.slimmedFingerprints
  return {
    learned: fingerprints instanceof Map ? fingerprints.size : 0,
    max: SLIMMED_FINGERPRINT_MAX,
    hits: MARKERS.slimmedFingerprintHits,
  }
}

/**
 * `text` / `reasoning` 块被清空时保留的空文本块。
 *
 * 必须是非空块：`deriveEventMessage`（surface.js:94）对 `content.length === 0`
 * 的 `system` / `developer` / `assistant` 返回 `null`，会让消息从 `derived`
 * 里整个消失（实测 1,502 → 776 条）。
 */
const EMPTY_TEXT_BLOCK = Object.freeze({ type: 'text', text: '' })

/**
 * 需要精简的 `data` 字段（黑名单）。
 *
 * 只有这些会被清成 `[]`，**其余字段一律原样保留**。
 *
 * `web/deepseek-search-llm-request` 的 `body` 曾经在这里，已移除：实测
 * 99,709 条事件的会话里只有 12 条该事件、body 合计 0.01 MB，而它是唯一
 * 需要改动内层结构的地方 —— 省不到东西却有结构风险。
 */
const SLIM_STRING_FIELDS = {
  // 工具派发的内容（展示时回盘）。`ask_user_question` 除外，见 shouldClearFields。
  'tool/ptc-dispatch': ['content'],
}

/**
 * 该事件的这些字段是否真的可以清空。
 *
 * `tool/ptc-dispatch` 目前唯一的例外是 `ask_user_question`：宿主
 * `dsh-user-questions:240` 要读它的 `content` 判断问题是否 pending。
 * 那条分支写的是
 *
 *     if (event.data.name !== "ask_user_question" || event.data.isError
 *         || !isPendingResult(event.data.content)) return fold
 *
 * 清空后 `isPendingResult([])` 恒为 false（`[].find()` 返回 undefined），
 * 于是本该「continued」的问题被当成已结束从 active 里摘掉。
 *
 * 只保留这 15 条共 1.8 KB，收益几乎不损失。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否可以清空。
 */
function shouldClearFields(event) {
  if (event.type === 'tool/ptc-dispatch') return event.data?.name !== 'ask_user_question'
  return true
}

/**
 * 从事件集合里收集「被引用的 header seq」。
 *
 * 供统计用。**注意**：即使没被引用，`header.tools` 也必须保留 ——
 * `ToolHistoryProjection` 需要每一条。
 *
 * @param {readonly object[]} events - 完整事件集合。
 * @returns {Set<number>} 被引用的 header seq。
 */
export function collectReferencedHeaders(events) {
  const referenced = new Set()
  for (const event of events) {
    if (event?.type !== 'developer/message') continue
    const headerSeq = event.data?.headerSeq
    if (typeof headerSeq === 'number') referenced.add(headerSeq)
  }
  return referenced
}

/**
 * 一条事件的 JSON 字节数。
 *
 * @param {object} event - 会话事件。
 * @returns {number} 字节数。
 */
export function eventBytes(event) {
  try {
    return JSON.stringify(event).length
  } catch {
    return 0
  }
}

/**
 * 宿主事件**信封标量**（`SessionEvent` 除 `type` / `seq` / `time` / `data`
 * 之外的**全部**可选字段）—— `slimEvent` / `skeletonizeEvent` 重建事件时
 * 必须逐个带走。
 *
 * 这份清单不是猜的：宿主 `assertSessionEventEnvelope`
 * （`@deepseek-ai/dsh-session/lib/index.js:1157-1173`）用一个 `switch` 逐字列出
 * 允许的信封键，也就是
 * `type` / `seq` / `time` / `data` / `surfaceOp` / `sourceEventSeqs` /
 * `ignorable`——多带一个未知键就抛
 * `seed event at index N has an invalid event envelope`，少带一个就丢语义。
 *
 * ## 为什么提成一份清单（缺陷：`slimEvent` 丢掉 `ignorable`）
 *
 * 两个瘦身函数各自手写一遍 `if (event.x !== undefined) out.x = event.x`，
 * 于是清单一旦只补一处就分叉。真实后果：`slimEvent` 只带走 `surfaceOp` /
 * `sourceEventSeqs`，**漏了 `ignorable`**；而宿主 `pluginRecordOf`
 * （同文件 :1352-1361）第一行就是
 *
 *     if (event.ignorable !== true || !isPluginRecordType(type)) return void 0
 *
 * 于是经瘦身路径读回的插件记录一律认不出 →
 * `@deepseek-ai/dsh-experimental-cot-translation` 的写后校验必然失败
 * （`TRANSLATION_STORAGE_ERROR`），界面永久显示「翻译暂不可用，已显示原文」。
 *
 * 这个常量同时是本文件的**回归测试缝**：夹具可以直接断言
 * `ENVELOPE_SCALARS` 覆盖宿主信封的每一个可选标量。
 *
 * @type {readonly string[]}
 */
export const ENVELOPE_SCALARS = Object.freeze(['surfaceOp', 'sourceEventSeqs', 'ignorable'])

/**
 * 把 `event` 的**信封标量**按 {@link ENVELOPE_SCALARS} 逐个搬到 `out`。
 *
 * 只在 `!== undefined` 时拷：**缺键必须保持缺键**，不许伪造
 * `ignorable: false` —— 宿主 `assertSessionEventEnvelope`（:1173）只接受
 * `true` 或缺省，写 `false` 会让整份 seed 被拒。
 *
 * @param {object} out - 已放好 `type` / `seq` / `time` 的新事件对象。
 * @param {object} event - 原始事件。
 * @returns {object} 同一个 `out`。
 */
function carryEnvelope(out, event) {
  for (const key of ENVELOPE_SCALARS) {
    if (event[key] !== undefined) out[key] = event[key]
  }
  return out
}

/**
 * 瘦身一条事件。
 *
 * @param {object} event - 原始会话事件。
 * @returns {object} 瘦身后的事件（新对象，不修改输入）。
 */
export function slimEvent(event) {
  // ## 信封标量必须**全部**带走（缺陷：曾经漏了 `ignorable`）
  //
  // 见 {@link ENVELOPE_SCALARS}。瘦身产出的是**新对象**，宿主只看得到带上来的
  // 键：漏 `ignorable` 会让插件记录（`plugin:<pkg>/<name>` + `ignorable:true`）
  // 在 `pluginRecordOf` 里一律 `undefined`，`dsh-experimental-cot-translation`
  // 的写后校验随即 `TRANSLATION_STORAGE_ERROR`。
  const out = carryEnvelope({ type: event.type, seq: event.seq, time: event.time }, event)
  /** 本条事件是否真的被清空了正文（决定要不要打标记）。 */
  let slimmed = false

  const data = event.data
  if (data === null || typeof data !== 'object') {
    out.data = data
    return out
  }

  // ---- 默认：整份 data 浅拷贝（所有字段原样保留）----
  const keep = { ...data }

  // ---- 消息类：只清 trimmable 块的正文，其余块原样保留 ----
  //
  // ## 逐块处理，不整段替换（线上事故）
  //
  // 早先写的是「没有 tool 块就用占位替换整个 content」。这会连 `image`
  // 和 `tool-call` 一起丢掉：
  //   - 丢 `image` → `image/offload` 的 `imageIndexes` 越界 → 会话无法 resume
  //   - 丢 `tool-call` → 工具调用记录消失
  //
  // 现在只对 `TRIMMABLE_BLOCK_TYPES`（text / reasoning）清正文，其余块
  // （image / tool-call / tool-addition / tool-removal / 未知类型）原样带走。
  const message = event.type === 'user/message' ? data : data.message
  if (MESSAGE_TYPES.has(event.type) && message !== null && typeof message === 'object') {
    const originalContent = Array.isArray(message.content) ? message.content : []
    const content = []
    /** 本条消息是否真的清掉过正文（用于打瘦身标记）。 */
    let clearedText = false
    for (const block of originalContent) {
      if (block === null || typeof block !== 'object') { content.push(block); continue }
      if (!TRIMMABLE_BLOCK_TYPES.has(block.type)) {
        // image / tool-call / tool-addition / tool-removal / 未知类型：完整保留
        content.push(block)
        continue
      }
      // text / reasoning：只留类型，正文清空
      const trimmed = { ...block }
      if (typeof trimmed.text === 'string' && trimmed.text !== '') {
        trimmed.text = ''
        clearedText = true
      }
      content.push(trimmed)
    }
    // ## 空 content 的两处相反约束
    //
    // ① `deriveEventMessage`（surface.js:94）对 `content.length === 0` 的
    //    `system` / `developer` / `assistant` 返回 `null`，消息会从 `derived`
    //    里消失（实测 1,502 → 776 条）。
    // ② 但**原本就空**的消息必须保持空 —— 宿主用 `length === 0` 表达「空节点
    //    只占 surface 位置，不进历史」。塞占位会多出消息（实测 → 1,516 条）。
    //
    // 所以：原本非空但被清光了 → 留一个空文本块；原本就空 → 保持空。
    const slimContent = content.length > 0
      ? content
      : originalContent.length > 0
        ? [{ ...EMPTY_TEXT_BLOCK }]
        : []
    const slimMessage = { ...message, content: slimContent }
    if (event.type === 'user/message') Object.assign(keep, slimMessage)
    else keep.message = slimMessage
    // 真的清掉过正文才打标记：见文件头「为什么需要 Symbol 标记」。
    if (clearedText) slimmed = true
  }

  // ---- 流数据：必须是数组，内容可空；**清 stream 必须还 usage**（BUG-2） ----
  //
  // `assistant/message` / `assistant/attempt` 的 `stream` 只用于取首个 token
  // 时间（`firstTokenTime`）；`assertAssistantSettlementShape:214` 只要求它是数组。
  //
  // ## 为什么不能只清不还（BUG-2）
  //
  // 宿主 `usageOf`（`dsh-token-meter/lib/types/usage-projection.js:60-74`）：
  //   - `assistant/message`：先看 `data.usage`，没有才回落到 stream 末个 usage chunk；
  //   - `assistant/attempt`：**只**认 `lastAssistantStreamChunk(stream,'usage')`。
  // 所以 `stream = []` 会把 usage 一并丢掉（attempt 必丢，message 在
  // usage 只存在于 stream 时丢）。这条与 {@link skeletonizeEvent} 的
  // 「清 `stream` 时 usage 两条通路都还回去」（本文件 :1921-1948）必须同规则，
  // 否则同一条会话经 slim 路径与骨架路径得到不同的 token 计量。
  //
  // 只在**能从 stream 取出** usage 时补，不凭空造值；`data.usage` 原本就有时
  // `settlementUsageOf` 直接返回它，写回同值不会改键值。
  if (Array.isArray(data.stream)) {
    const streamUsage = settlementUsageOf(event, event.type)
    keep.stream = []
    if (streamUsage !== undefined) {
      keep.usage = streamUsage
      // 与 skeletonizeEvent 同款合成：attempt 的宿主通路只读 stream，
      // 单条 `{chunk:{type:'usage'}}` 既满足 assert（只要求数组）又保住用量。
      keep.stream = [{ type: 'chunk', chunk: { type: 'usage', usage: streamUsage } }]
    }
  }

  // ---- 黑名单：长字段 ----
  //
  // ## `delete` 和 `= undefined` 都不行（两次线上事故，崩在同一行）
  //
  // 第一版写 `keep[field] = undefined`：键在、值 `undefined`。
  // 第二版改 `delete keep[field]`，理由是「属性不存在 ≈ 本来就没这个属性」
  // —— **这个理由不成立**。消费者要的是**数组本身**，不看键存不存在：
  //
  //     function isPendingResult(content) {
  //       const text = content.find((block) => block.type === "text")
  //     }
  //
  // 两版都让 `content` 变成 `undefined`，整份会话 projection 失败、
  // 切回来报「历史加载失败」：
  //
  //     failed to project session "session-c6fe563f-…":
  //     Cannot read properties of undefined (reading 'find')
  //
  // 正确做法：数组字段清成 `[]`，类型不变，`.find()` / `.length` 照常可用。
  //
  // ## `tool/ptc-dispatch` 的 `content` 不能一刀切
  //
  // `dsh-user-questions:240` 从 `ask_user_question` 的 `content` 解析
  // `{pending:true}` 判断问题是否还挂着。清掉就判不出 pending，问题卡片
  // 状态错乱。按 `name` 区分：`ask_user_question` 原样保留（实测 15 条
  // 共 1.8 KB），其余照清（实测省 13.49 MB）。
  //
  // ## `web/deepseek-search-llm-request` 已不做瘦身
  //
  // 它的 `body` 在宿主里没有内存消费者，但实测 99,709 条事件的会话里只有
  // 12 条该事件、body 合计 0.01 MB —— 省不到东西，却是唯一要动结构的
  // 地方，风险收益不成比例。已从黑名单移除。
  const slimFields = SLIM_STRING_FIELDS[event.type]
  if (slimFields !== undefined && shouldClearFields(event)) {
    for (const field of slimFields) {
      const value = keep[field]
      // 只清数组内容，类型保持为数组：消费者的 `.find(...)` 照常可调。
      if (Array.isArray(value) && value.length > 0) {
        keep[field] = []
        slimmed = true
      }
    }
  }

  out.data = keep
  // ## 为什么需要标记（线上事故）
  //
  // 「文本块全空」无法和宿主本来就有的空消息区分：实测 2,236 个会话、
  // 678,948 条消息事件里，磁盘上存在 **1,908 条**合法的「文本块全空」消息，
  // 全部形如 `[reasoning(""), tool-call]`——模型没输出思考内容，宿主照实存。
  //
  // 瘦身后的消息长得一模一样。任何「看内容判断要不要补正文」的启发式都会
  // 把这两类混在一起：要么漏补真被清空的，要么把宿主本来空的也当成要补。
  //
  // 所以由清空方自己打标记，读取方只认标记。
  //
  // ## 标记走 WeakSet，**不再挂自有 Symbol 键**（缺陷 C，smoke 实测）
  //
  // 早先写 `Object.defineProperty(out, SLIMMED_EVENT, {enumerable:false})`。
  // 自有 Symbol 键会让宿主 `snapshotJsonValue` 返回 `undefined`：
  //
  //     snapshotJsonValue(slimmed) -> undefined
  //     Session.create(seed)       -> not losslessly JSON-serializable
  //
  // 而这条路径**不需要窗口化开启就会撞**：`slim-memo` 把瘦身事件常驻在
  // `coldLogMemo`，冷读时当 seed 喂 `Session.create`。所以缺陷 C 的影响面
  // 比缺陷 A 更大，必须一起改。
  // ## 二次瘦身必须**继承**标记（PR #4 唯一还没落地的部分）
  //
  // 对一条已经瘦身过的事件再调一次 `slimEvent`：它的正文本来就是空的，
  // 这一轮 `clearedText` / `slimFields` 都不会置位，于是 `slimmed` 仍是
  // false —— 但产出的 `out` 是**全新对象**，不在 `MARKERS.slimmed` 里。
  //
  // 标记丢了就等于「看起来合法、实际空正文」的事件从防护网里漏出去：
  // 写盘防护 `isSlimmedEvent` 认不出它（可能把空正文写进磁盘，不可逆），
  // 展示路径也不会回盘（正文永久空白）。所以这里把入参的标记一起继承。
  //
  // 重复瘦身的真实来源：`slim-memo` 的 `memoizeStoredLog` 可能被同一个
  // 已瘦身对象再喂一次（见 `lib/slim-memo.js` 的 `stored.slim` 判断）。
  if (slimmed || isSlimmedEvent(event)) markSlimmed(out)
  return out
}

/**
 * 瘦身一个完整的事件集合。
 *
 * @param {readonly object[]} events - 原始事件（按 seq 升序）。
 * @returns {{ events: object[], savedBytes: number, referenced: Set<number> }} 结果。
 */
export function slimEvents(events) {
  const referenced = collectReferencedHeaders(events)
  const out = new Array(events.length)
  let before = 0
  let after = 0
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    out[i] = slimEvent(event)
    before += eventBytes(event)
    after += eventBytes(out[i])
  }
  return { events: out, savedBytes: before - after, referenced }
}

// ==================== 窗口化骨架（0.5.7） ====================

/**
 * 骨架保留的**完整**事件类型（永不压缩）。
 *
 * ## 为什么这些必须原样留着（逐条有宿主源码依据）
 *
 * | 类型 | 谁读它的 `data` | 读什么 |
 * |---|---|---|
 * | `session/title` | `foldSessionTitle`(dsh-session-title:188) | `data.title` / `data.messageSeqs`(要可迭代) / `data.source` |
 * | `request/header` | `foldRequestHeader`(dsh-session:681)、`ToolHistoryProjection.apply`(711)、`assertDeveloperHeader`(335)、`token-meter:535` | `data.header.config`(provider/model)、`data.reason`、`data.header.tools`(每条) |
 * | `request/context` | `Session.requestContext`(1710) | 整个 `data` 浅拷贝 |
 * | `compaction/summary` / `compaction/prune` | `token-meter:213`/`284` | `shadowedSeqs`、`shadowedRange`、`shadowedTokenCount`、`header` |
 * | `image/offload` | `MESSAGE_PROJECTION_EVENT_TYPES`(145) + `project()` | 消息投影原文 |
 * | `model/selection` | `dsh-model-selection`/`AgentModel.current()` 的 fold | 整个 `data`（`provider` / `model` / 适配器参数）；压成 `{}` 会让 `current()` 返回 `{}` → `provider/model` 双双 `undefined` → `no adapter registered for provider "undefined"` |
 * | `subagent/model-selection-policy` | `dsh-tool-subagent/lib/model-selection-settings.js` 的 fold | 整个 `data`（`allowedModels`）；压成 `{}` 会让子代理模型白名单消失 |
 *
 * 这些事件在真实会话里**条数极少**（c6fe563f：title 1、header 225、context 25、
 * compaction 282、image/offload 0），保留它们的成本 <1% 体积，
 * 但压缩掉其中任何一类都会让宿主直接抛错（见 CHANGELOG 0.5.7）。
 *
 * ## `model/selection` / `subagent/model-selection-policy` 为什么必须在这张表里
 *
 * 这张表不只是「窗口 keep 集」的来源，**`lib/packed-shell.js:48` 的
 * `CONSTRUCT_TYPES` 也是从它派生的**（`new Set([...FULL_EVENT_TYPES, …])`）。
 * 不在表里 → 该类型不进物化集 → `skeletonEventOf` 把它写成 `data = EMPTY_DATA`
 * → 宿主投影拿到 `{}`。实测（另一次审计）`materialize(model/selection).data === {}`，
 * 于是 `AgentModel.current()` 返回 `{}`、`config.provider/model` 双双 `undefined`、
 * 建 adapter 报 `no adapter registered for provider "undefined"`。
 *
 * 两个类型都在宿主已知类型表内：`dsh-session/lib/types/known-event-types.js:48`
 * （`model/selection`）与 `:63`（`subagent/model-selection-policy`）。
 */
export const FULL_EVENT_TYPES = new Set([
  'session/title',
  'request/header',
  'request/context',
  'compaction/summary',
  'compaction/prune',
  'image/offload',
  'model/selection',
  'subagent/model-selection-policy',
])

/** 消息类事件 → 宿主 `MESSAGE_ROLE_BY_TYPE` 要求的 role。 */
const ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
}

/**
 * 消息类事件骨架必须保留的 `source.kind`。
 *
 * 依据 `assertMessageEventShape`(dsh-session:1238)：
 *   - `system/message` 必须是 `system-prompt`
 *   - `assistant/message` 必须是 `model` **且带 provider/model**
 *   - `tool/result` 必须是 `tool` **且 callId 非空**
 *   - `developer/message` / `user/message` 只要求 `kind` 是非空字符串
 */
const KIND_BY_TYPE = {
  'system/message': 'system-prompt',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'model',
  'tool/result': 'tool',
}

/** 骨架里复用同一份空数组（冻结，避免每骨架一份）。 */
const EMPTY_CONTENT = Object.freeze([])

/**
 * 把一个值压成「形状合法」的最小替代，用于 `data` 里**必须存在但内容不要**的字段。
 *
 * @param {unknown} value - 原值。
 * @returns {unknown} 保持同一 JSON 类型的最小值。
 */
function shapeOf(value) {
  if (Array.isArray(value)) return EMPTY_CONTENT
  if (typeof value === 'string') return ''
  if (typeof value === 'number') return 0
  if (typeof value === 'boolean') return false
  if (value === null) return null
  if (typeof value === 'object') return EMPTY_DATA
  return value
}

/**
 * 读取骨架的来源会话 id。
 *
 * ## 为什么需要它（数据安全硬线）
 *
 * 宿主 `SessionStore.fork()`(dsh-session:2097) 的路径是：
 *
 *     fork → liveSource.snapshotEvents() → buildForkSeed(events) → create(seed)
 *          → prepare(seed) → persistBatch/materialize   ← **写成新会话文件**
 *
 * 窗口化后 `snapshotEvents()` 返回的是**骨架**。如果不去掉，fork 出来的子会话
 * 会把这些骨架**当成种子写进磁盘**：正文永久丢失，且子会话 `deriveMessages`
 * 全是空串——不可逆的数据损坏。`dsh-subagent-fork-in-process:22` 同理。
 *
 * 所以骨架旁路记录来源会话 id（`SKELETON_SOURCES`，不挂在事件上）；
 * `prepare` 见到含骨架的 seed 时按 seq 回盘真身，见 `windowed-log.rehydrateSeed`。
 *
 * @param {unknown} event - 可能是骨架的事件。
 * @returns {string | undefined} 来源会话 id。
 */
export function skeletonSourceOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  return SKELETON_SOURCES.get(event)
}

/**
 * 合成骨架 id 的形状：`skeleton-<seq>`。
 *
 * `skeletonMessageData` 给每条消息骨架生成这个 id（宿主只要求「非空字符串」，
 * 见 `assertMessageEventShape`）。
 *
 * ## 为什么需要它（persistence 实测）
 *
 * 它是**唯一能跨克隆边界存活的骨架特征**：WeakSet/WeakMap 标记在
 * `structuredClone` / spread / JSON 往返后全丢（克隆出来是新对象，不在集合里），
 * 但 `id` 是普通字符串，会原样跟着走。
 *
 * 所以**两处入口**都靠它兜底识别「被克隆过的骨架」：
 *   - `write-guard.needsRepair`：写盘前
 *   - `windowed-log.rehydrateSeed`：`prepare(seed)` 建会话前
 *
 * 误判风险：真实会话里出现 `skeleton-<纯数字>` 作为 message id 的可能性极低；
 * 即使出现，后果也只是「从磁盘回盘同 seq 真身」，不会写错内容。
 */
const SYNTHETIC_ID = /^skeleton-\d+$/

/**
 * `skeleton-<seq>` 合成 id 的使用计数与最近一次的唯一码（**必须可见**：
 * 宿主 `dsh-api-session-controller:952 hasPromptRequest` 会按 `message.id` 去重、
 * `dsh-message-feedback:197` 按 `message.id` 定位，合成 id 会破坏这两处）。
 */
const SLIM_SYNTHETIC_IDS = { count: 0, last: null }

/**
 * 本文件的诊断出口：优先用 `index.js` 注入的 diag（`setProvenanceDiag` 同一通道，
 * 模块内唯一的日志通路），未注入时退回 `console.error` —— 合成 id 是必须可见的异常形态，
 * 不允许静默。
 *
 * @param {string} line - 诊断行。
 * @returns {void}
 */
function slimDiag(line) {
  const sink = MARKERS.provenanceStats.diag
  if (typeof sink === 'function') {
    sink(line)
    return
  }
  console.error(line)
}

/**
 * 读「骨架 id 回退成合成值」的计数出口（只读快照；正常数据应恒为 0）。
 *
 * @returns {{ slimSyntheticIds: number, last: object | null }} 快照。
 */
export function slimSyntheticIdStats() {
  const last = SLIM_SYNTHETIC_IDS.last
  const lastText = last === null ? 'none' : `${last.code}/${last.type}/${last.seq}`
  // 汇总行：让「正常数据合成 id 恒 0」这条**可观测、可断言**（不再只进局部变量）。
  slimDiag(`SFP-SLIM-SYNTHETIC-STATS count=${SLIM_SYNTHETIC_IDS.count} last=${lastText}`)
  return {
    slimSyntheticIds: SLIM_SYNTHETIC_IDS.count,
    last: last === null ? null : { ...last },
  }
}

/**
 * 该事件是否携带合成骨架 id（不强依赖 WeakSet 标记，跨克隆有效）。
 *
 * @param {unknown} event - 待判定事件。
 * @returns {boolean} 是否是骨架形态。
 */
export function hasSyntheticId(event) {
  if (event === null || typeof event !== 'object') return false
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  const message = event.type === 'user/message' ? data : data.message
  if (message === null || typeof message !== 'object') return false
  return typeof message.id === 'string' && SYNTHETIC_ID.test(message.id)
}

/** 共享空对象（冻结）。 */
const EMPTY_DATA = Object.freeze({})

/**
 * 骨架注册表（`WeakSet`）。
 *
 * ## 为什么**绝不能**用自有 Symbol 键（0.5.7 缺陷 A，smoke 实测）
 *
 * 早先把标记挂成
 * `Object.defineProperty(event, SKELETON, { enumerable: false })`。
 * 这在 `JSON.stringify` 与 `structuredClone`（丢 Symbol）上看着无害，
 * 但宿主 `snapshotJsonValue` 要求 `Reflect.ownKeys(value)` **全是可枚举字符串键**，
 * 遇到任何自有 Symbol 键直接 `return undefined`：
 *
 *     Reflect.ownKeys(sk)
 *       -> ["type","seq","time","data", Symbol(dsh.sessionFirstpaint.windowSkeleton)]
 *     snapshotJsonValue(sk)                        -> undefined
 *     Session.create('x',[sk],header,0,[])
 *       -> Error: seed event at index 0 is not losslessly JSON-serializable
 *
 * 于是 `Session.create(snapshotEvents())` 与 **`SessionStore.fork()`**
 * 被这条脆弱的副作用整条炸掉。
 *
 * 标记本来就只需「本插件进程内」可见，`WeakSet` 语义等价，
 * 且**完全不污染事件对象**（`Reflect.ownKeys` / 序列化 / 深拷贝都看不见）。
 *
 * ## 数据安全不靠这个标记（重要）
 *
 * 早先的设计是「让序列化失败来阻止落盘」。这是**脆的**：任何剥掉标记的路径
 * （`structuredClone`、手工重建、宿主重构）都会变成静默空正文落盘。
 * 所以现在改成**显式入口防护**：`windowed-log` 的 `prepare` 见到含骨架的
 * seed 时，按 seq 从磁盘回盘真身；补不到就抛错拒绝建会话。
 * 见 `windowed-log.js` 的 `rehydrateSeed`。
 *
 * ## 热重载安全（优先级 3）
 *
 * 集合本身来自 `MARKERS`（挂在 `globalThis` 上的全局单例），
 * 所以热重载后新旧模块**共用同一份**，旧骨架不会「认不出」。
 * 早先用模块内 `new WeakSet()` 时，热重载会让已窗口化的会话全部失忆：
 * `eventAt` 不回盘 → 骨架被当正文 → `deriveMessages` 空串。
 */
const SKELETONS = MARKERS.skeletons

/** 骨架 → 来源会话 id（同样来自全局单例，热重载安全）。 */
const SKELETON_SOURCES = MARKERS.sources

/**
 * 把一条事件登记为骨架。
 *
 * @param {object} event - 骨架事件。
 * @param {string | undefined} sourceId - 来源会话 id。
 * @returns {object} 同一个对象（便于链式）。
 */
export function markSkeleton(event, sourceId) {
  if (event === null || typeof event !== 'object') return event
  SKELETONS.add(event)
  if (typeof sourceId === 'string' && sourceId !== '') SKELETON_SOURCES.set(event, sourceId)
  return event
}

/**
 * 该事件是否为窗口化骨架（正文/形状被压过）。
 *
 * @param {unknown} event - 会话事件。
 * @returns {boolean} 是否骨架。
 */
export function isSkeletonEvent(event) {
  return event !== null && typeof event === 'object' && SKELETONS.has(event)
}

/**
 * 构造一条消息事件的**形状合法骨架**。
 *
 * 目标：通过宿主全部四条校验，同时正文为 0：
 *   - `assertSessionEventEnvelope` → 只要 `type/seq/time/data` 合法
 *   - `validateSessionEventData`   → message 形状
 *   - `assertMessageEventShape`     → id / role / source(kind[,callId,toolCallId]) / content(数组)
 *   - `assertAssistantSettlementShape` → turn / step / stream(数组)
 *
 * ## id **必须保真**（2026-12-10 裁定；旧的「id 可以随便造」前提已不成立）
 *
 * 宿主 `dsh-api-session-controller:952 hasPromptRequest` 会遍历**全部**
 * `user/message` / `agent/inbox/spliced` 并按 `message.id` 去重；
 * `dsh-message-feedback:197` 按 `message.id` 定位反馈。骨架一旦进 `session.log`，
 * `skeleton-<seq>` 就会破坏这两处（静默丢/错位）。
 * 所以：**优先取真身 id**（`user/message` 取 `data.id`，其余取 `data.message.id`，
 * 另一侧作回退）；两者都取不到才回退 `skeleton-<seq>`，并计数 + 唯一码
 * `SFP-SLIM-MSGID-SYNTHETIC`（正常数据恒为 0）。
 *
 * @param {object} event - 原事件。
 * @param {string} type - 事件类型。
 * @returns {object} `data` 骨架。
 */function skeletonMessageData(event, type) {
  const seq = typeof event.seq === 'number' ? event.seq : 0
  const original = type === 'user/message' ? event.data : event.data?.message
  const originalMessage = original !== null && typeof original === 'object' ? original : undefined

  // ---- id：真身优先（宿主按 message.id 去重/定位；合成 id 是最后手段）----
  const dataRecord = event.data !== null && typeof event.data === 'object' ? event.data : undefined
  const innerRecord = dataRecord?.message !== null && typeof dataRecord?.message === 'object'
    ? dataRecord.message
    : undefined
  const primaryId = type === 'user/message' ? dataRecord?.id : innerRecord?.id
  const fallbackId = type === 'user/message' ? innerRecord?.id : dataRecord?.id
  const realId = typeof primaryId === 'string' && primaryId !== ''
    ? primaryId
    : (typeof fallbackId === 'string' && fallbackId !== '' ? fallbackId : undefined)
  let messageId = realId
  if (messageId === undefined) {
    SLIM_SYNTHETIC_IDS.count += 1
    SLIM_SYNTHETIC_IDS.last = {
      code: 'SFP-SLIM-MSGID-SYNTHETIC',
      type: String(type),
      seq,
      message: `SFP-SLIM-MSGID-SYNTHETIC type=${String(type)} seq=${seq} at=lib/slim-events.js:skeletonMessageData`
        + '（真身缺 message.id，只能回退合成 id；正常数据不应出现）',
    }
    // 真正走 diag（不是只写局部变量）：一个原因一个码，附 type/seq 与文件:行号。
    slimDiag(SLIM_SYNTHETIC_IDS.last.message)
    messageId = `skeleton-${seq}`
  }

  /** 骨架消息：形状合法、正文为空。 */
  const message = {
    id: messageId,
    role: ROLE_BY_TYPE[type],
    source: undefined,
    content: EMPTY_CONTENT,
  }

  // ---- source：必须满足 assertMessageEventShape ----
  //
  // ## `source.kind` **不再查表造值**（0.5.9 修正）
  //
  // 旧实现写 `const kind = KIND_BY_TYPE[type]`，等于把真身的 kind 换成表里的默认值：
  // 实测 `developer/message` 的 `source.kind = 'dsh-mnemon'` 被改写成 `'developer'`，
  // 按 kind 分类的 fold（标题、context-pressure、goal、working-directory、
  // agent-loop 的 runtime-context）会整体错位。
  //
  // 现在只用**真身** `source.kind`（前置门 `SFP-SLIM-SOURCE-KIND-MISSING` 保证
  // 它存在且是非空字符串），绝不造默认 kind。
  const originalSource = originalMessage?.source
  const kind = originalSource?.kind
  const source = { kind }
  if (type === 'assistant/message') {
    // 必须带 provider/model（`hasProviderModel`），否则宿主抛
    // `message must have model source`。
    //
    // ## 缺原值时**既不编造、也不在这里抛错**（R4）
    //
    //   - 不编造：旧实现回退字面量 `'skeleton'`，`dsh-llm` 会拿它去查 adapter，
    //     报 `no adapter registered for provider "skeleton"`（把「缺字段」伪装成
    //     「注册缺失」）。
    //   - 不抛错：骨架化是**优化路径**，抛错会让上游 `windowed-log.prepare` 整条
    //     会话打不开；「缺 provider/model 的老会话」是真实存在的形态。
    //
    // 所以前置门在 {@link skeletonizeEvent}：这种事件**根本到不了这里**
    // （已被原样退回 full，并记 `SFP-SLIM-ASSISTANT-SOURCE-MISSING` 计数）。
    // 这里直接取真身值。
    const originalSource = originalMessage?.source
    source.provider = originalSource.provider
    source.model = originalSource.model
    // `replayState` 属于「被 isDeepStrictEqual 比对」的字段
    // （persistence-jsonl:1853）。骨架不参与 stream 重放校验（那条只在
    // 读盘校验里跑，走的是磁盘原文），但**键集合与 null 语义必须保住**：
    // 旧实现用 `shapeOf` 把它压成 `{}`，等于改键集合（同一类缺陷）。
    if (originalSource?.replayState !== undefined) {
      source.replayState = skeletonDataValue(originalSource.replayState, 'replayState', 1)
    }
  } else if (type === 'tool/result') {
    // 必须带 callId 且与 message.toolCallId 一致（宿主 :1261-1262）。
    //
    // ## 缺 callId 时**不许伪造**（0.5.9 修正）
    //
    // 旧实现在两个位置都没有 callId 时写 `skeleton-${seq}`，等于给工具结果编了
    // 一个不存在的 callId —— 它会被宿主拿去做 callId→toolCall 配对，错位是静默的。
    // 现在前置门 `SFP-SLIM-TOOLCALLID-MISSING` 已把这种事件原样退回 full，
    // 这里只搬真身已有的值（`source.callId` 与 `message.toolCallId` 互相补齐时
    // 用的也是真身里真实存在的那个字符串，不是新造的值）。
    const callId = typeof originalMessage?.source?.callId === 'string' && originalMessage.source.callId !== ''
      ? originalMessage.source.callId
      : originalMessage.toolCallId
    source.callId = callId
    message.toolCallId = callId
    if (originalMessage?.isError === true) message.isError = true
  }
  message.source = source

  if (type === 'user/message') {
    // user/message 的 message 就是 data 本身。
    //
    // ## `source.kind` 必须**原样保留**（不能统一成 "user"）
    //
    // 宿主有大量按 `source.kind` 分类的消费者，骨架若把 kind 改掉，
    // 这些分类会**整体错位**（比丢正文更严重，因为它改变 fold 的分支）：
    //
    // | 消费者 | 判据 |
    // |---|---|
    // | `sessionTitleUserMessageOf`(dsh-session-title:91) | `source.kind === "user"` |
    // | `hasPromptRequest`(api-session-controller:971) | `kind` ∈ {user, retry} 且有 `rpcId` |
    // | `token-meter` context-pressure | 按 kind 区分注入消息 |
    // | `dsh-agent-loop` runtime-context | `source.kind === "runtime-context"` |
    // | `dsh-goal` / `dsh-tool-skill` / `dsh-working-directory` | 各自 kind |
    //
    // 所以 kind 取原值（前置门保证是非空字符串；**缺值不写 'user'**，
    // 而是整条让位 `SFP-SLIM-SOURCE-KIND-MISSING`）。
    // `content` 一律清空——`sessionTitleUserMessageOf` 对空文本返回 `undefined`，
    // 不会把骨架误当成人类提示词。
    const keep = { ...message, source: { kind } }
    // `form` / `baseline` 等标量同样参与判定；容器也**不再一律丢弃**：
    // `source.sections`（runtime-context 快照贡献）是宿主 `dsh-agent-loop` 的
    // 变化判定输入（`sectionsOf()` → `deepEqualJson(previous, sections)`），
    // 整只丢掉会让每轮都被当成「首个快照」重新注入整段上下文。
    // 所以这里统一走骨架规则：`sections` 整只保真、其余容器保键集合/长度语义。
    if (originalSource !== null && typeof originalSource === 'object') {
      for (const key of Object.keys(originalSource)) {
        if (key === 'kind') continue
        const value = originalSource[key]
        if (value === undefined) continue
        keep.source[key] = skeletonDataValue(value, key, 1)
      }
    }
    return keep
  }

  /** 骨架 data。 */
  const keep = { message }
  if (type === 'assistant/message') {
    // `assertAssistantSettlementShape`：turn / step 非负安全整数、stream 是数组。
    //
    // ## 缺 turn / step 时**绝不写 0**（0 是真值，会与真 turn 0 冲突）
    //
    // 旧实现在这里 `typeof … === 'number' ? … : 0`，等于给一条缺字段的事件塞了
    // 一个**看起来合法的假坐标**：宿主按 `turn/step` 配对 step/start、step/end
    // 与 token 计量，假 0 会把错位伪装成正常。
    //
    // 宿主 settlement 校验**强依赖这两个键存在**，所以缺值的事件不能骨架化 ——
    // 由 {@link skeletonizeEvent} 的让位闸门原样退回真身
    // （唯一码 `SFP-SLIM-ASSISTANT-SETTLEMENT-MISSING`），到不了这里。
    // 因此这里直接写真身值，不做默认值。
    keep.turn = event.data.turn
    keep.step = event.data.step
    keep.stream = EMPTY_CONTENT
    // ## `usage` 不能丢（0.5.9 修正）
    //
    // 旧注释的理由是「`usage` 与 `stream` 被 isDeepStrictEqual 一起比对，留了会
    // 与空 stream 不一致」。但宿主 `usageOf`（`dsh-token-meter`）读的正是
    // `data.usage`，清空 `stream` 又把 `usage` 一起丢掉 = **用量凭空消失**。
    // 现在由 {@link skeletonizeEvent} 在清 `stream` 后把 usage 提到
    // `data.usage`（与 `compact-log.js` 的 `withUsage` 同义），这里不再处理。
    if (event.data?.interrupted === true) keep.interrupted = true
  } else if (type === 'developer/message') {
    if (typeof event.data?.turn === 'number') keep.turn = event.data.turn
    if (typeof event.data?.step === 'number') keep.step = event.data.step
    // `validateSessionEventData` 要求：**有** tool-addition 块时必须有 headerSeq，
    // 没有时**不能**有 headerSeq。骨架 content 为空 → 不能带 headerSeq，
    // 这一对由 {@link enforceDeveloperHeaderPairing} 统一兜底（成对删）。
  } else if (type === 'system/message') {
    if (typeof event.data?.turn === 'number') keep.turn = event.data.turn
    if (typeof event.data?.step === 'number') keep.step = event.data.step
  }
  return keep
}


/**
 * ## 骨架策略：**显式白名单**（0.5.9「骨架化破坏语义」修正）
 *
 * ### 为什么必须废掉旧的启发式
 *
 * 旧 `skeletonPlainData` 用两条**阈值**启发式做语义决定：
 *   - 对象：`JSON.stringify(value).length ≤ 64 && 无嵌套数组` → 整只保留，否则压 `{}`；
 *   - 数组：一律压成 `[]`。
 * 两者都在**改语义**（键集合 / 数组长度 / 值），实测后果：
 *
 * | 字段 | 旧骨架 | 后果 |
 * |---|---|---|
 * | `turn/end.data.reason`（`{kind,error:{message,code}}`，>64B） | `{}` | `dsh-subagent` 的 `epochStopReason` 拿到 `undefined` → 子代理把 `error`/`interrupted` 误报成 `completed` |
 * | `goal/change.data.goal` | `{}` | `dsh-goal` `decodeSnapshot`（`lib/types/fold.js:59-87`）要求键集合**精确匹配** → replay 直接抛 |
 * | `todo/write.data.todos` | `[]` | `dsh-tool-todo`（`lib/index.js:86`）读 `.todos` → 待办列表静默消失 |
 *
 * 用户的硬规则：**骨架化只能清「已知的大载荷」**，绝不能改标量值、键集合、
 * `null` 语义、数组长度语义与类型。所以判据改成下面四张**显式白名单**，
 * 阈值一个都不许回来（今天的 bug 全部源于阈值）。
 *
 * ### 允许被清空的只有「载荷类字符串」
 *
 * 判据是**字段名**（不是长度、不是类型条数）：`text` / `arguments` /
 * `output` / `rawOutput` / `summary`。其余字符串**一律原样保留**——
 * 包括超长的路径/标识（`cwd`、`id`、`callId`、`provider`、`model`、
 * `name`、`objective`），清它们等于把按值匹配整类打掉。
 */

/** 标识 / 路径类字符串字段：**无论多长都原样保留**。 */
const IDENTITY_STRING_KEYS = new Set([
  'cwd', 'id', 'callId', 'toolCallId', 'provider', 'model', 'name', 'objective',
])

/**
 * **语义化结构字段：整只原样保留**（不递归、不按长度清、不改类型）。
 *
 * - `arguments`：`tool/call.data.arguments` 是**语义化 JSON 字符串**（可达数千 B），
 *   宿主多处 `JSON.parse` 它：
 *     - `dsh-action-cards/lib/types/projection.js:61-106` → 解析失败被 catch 吞掉，
 *       动作卡**静默消失**；
 *     - `dsh-session-query` 的 `extractSessionEventText` 靠它取文本；
 *     - `dsh-user-questions` 的 `questionsOf()` 读它还原问题卡。
 *   `tool/ptc-dispatch*.data.arguments` 是**对象**（293 B/条），同样是语义而非展示载荷。
 *   所以这个键**任何形态都不许清**（0.5.9 修正：早先按「载荷」清成 ''/{}，是缺陷）。
 * - `sections`：`user/message.source.sections`（runtime-context 快照贡献）。
 *   `dsh-agent-loop/lib/index.js:218-219` 的 `sectionsOf()` 直接取它，
 *   `project()`（:338-344）用 `deepEqualJson(previous, sections)` 判断「是否变化」、
 *   用 `section.text` 拼正文。清掉 → 每轮都被当成「首个快照」重新注入整段上下文。
 */
const KEEP_VERBATIM_KEYS = new Set(['arguments', 'sections'])

/**
 * 载荷类字符串字段：**只有这些**允许清成 `''`（正文回盘链路会补）。
 *
 * 注意 `arguments` **不在**这里（见 {@link KEEP_VERBATIM_KEYS}）：它是 JSON 语义，
 * 不是展示正文。判定只认**键名**，不认长度/值类型（旧实现按 128 B 截断是同一类缺陷）。
 */
const PAYLOAD_STRING_KEYS = new Set([
  'text', 'output', 'rawOutput', 'summary',
])

/**
 * 整只保留的对象字段：宿主按**键集合或内容**校验，且体积本来就小。
 *
 * - `reason`：`turn/end.reason = {kind, error:{message,code,...}}`，子代理据此判终态；
 * - `goal`：`goal/change.goal`，`dsh-goal` 要求键集合精确匹配且 `objective` 非空；
 * - `outcome` / `failure` / `decision`：折叠状态机按「对象里读标量」取用；
 * - `error`：`tool/result.error` / `step/error` 的 `{name,code,reason}`；
 * - `source`：消息来源 `{kind,callId,provider,model,...}`，按值分类；
 * - `usage`：token 计量（`dsh-token-meter` 读 `data.usage`）；
 * - `cleared`：`goal/change` 的 clear tombstone `{id,revision}`。
 */
const KEEP_WHOLE_DATA_KEYS = new Set([
  'reason', 'goal', 'outcome', 'failure', 'error', 'source', 'decision', 'usage', 'cleared',
])

/** 「小对象整只保留」的键数上限（**只用于保守保留**，绝不用于决定清空什么）。 */
const KEEP_WHOLE_MAX_KEYS = 8
/** 「小对象整只保留」的长字符串阈值（同上：只用于保守保留）。 */
const KEEP_WHOLE_MAX_STRING = 64

/**
 * 该对象是否可以**整只保留**（保守方向：保留永远不破坏语义）。
 *
 * 判据：无嵌套数组、键数 ≤ 8、且没有长字符串。
 * 命中时直接复用原对象，省一次递归拷贝；不命中仍走递归（键集合照样全保），
 * 所以这里**不是**语义判据，1 字节/64 字节阈值都只影响「保留得更多还是更少拷贝」。
 *
 * @param {unknown} value - 候选对象。
 * @returns {boolean} 是否整只保留。
 */
function isKeepWholeObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length > KEEP_WHOLE_MAX_KEYS) return false
  for (const key of keys) {
    const child = value[key]
    if (child === undefined) continue
    // **载荷类优先**：只要键名在白名单里就走递归，由它负责清空。
    // 否则「小对象整只保留」会把小载荷也留下来，让「哪些能清」变成体积的因变量。
    if (PAYLOAD_STRING_KEYS.has(key)) return false
    if (Array.isArray(child)) return false
    if (typeof child === 'string' && child.length > KEEP_WHOLE_MAX_STRING) return false
    if (child !== null && typeof child === 'object') {
      // 嵌套对象：只允许再一层「小且无数组」，更深就走递归（保证键集合规则一致）。
      for (const innerKey of Object.keys(child)) {
        const inner = child[innerKey]
        if (inner === undefined) continue
        if (PAYLOAD_STRING_KEYS.has(innerKey)) return false
        if (Array.isArray(inner)) return false
        if (typeof inner === 'string' && inner.length > KEEP_WHOLE_MAX_STRING) return false
        if (inner !== null && typeof inner === 'object') return false
      }
    }
  }
  return true
}

/**
 * ## 数组规则：**一律保长度 + 逐元素骨架化**，绝不静默清成 `[]`（0.5.9 修正）
 *
 * 旧实现维护一张 `SEMANTIC_ARRAY_KEYS` 白名单：只对表内键保长度，其余
 * `return EMPTY_CONTENT`。结果是**白名单外一律静默清空、且无任何信号**
 * （无计数、无让位）。实测量到被清空的例子：
 *
 * - `subagent/catalog.entries`（子代理目录 → 列表消失）
 * - `team/task.blockedBy`（任务依赖 → 依赖消失）
 * - `approval/asked.options`（审批选项 → 选项消失）
 * - `job/registered.argv`（作业命令行 → argv 消失）
 *
 * 现在白名单**取消**，改为统一「保长度/保元素」；下表仅作为「历史上被点名过
 * 的语义数组」备查（它们的宿主消费者依据）：
 *
 * | 键 | 谁读它 |
 * |---|---|
 * | `todos` | `dsh-tool-todo` 读 `data.todos`（压空 = 待办列表消失） |
 * | `tools` | `request/header` 空数组抛 `must omit empty tools`（`surface.js:159`） |
 * | `targets` | `image/offload` 投影按 `target.seq` 取消息 |
 * | `shadowedSeqs` / `shadowedRange` / `removedSeqs` | `token-meter` 影子价格 |
 * | `inserted` | `agent/inbox/spliced`，宿主 `for...of` 迭代（`hasPromptRequest`） |
 * | `messageSeqs` | `foldSessionTitle` 迭代 `state.messageSeqs` |
 * | `imageIndexes` | 图片卸载声明（空数组会让序号越界） |
 * | `content` | `tool/ptc-dispatch`：`dsh-user-questions` 的 `isPendingResult` 要 `find` 文本块 |
 *
 * ### 为什么选「保留」而不是「整条让位」
 *
 * 1. 让位会把**所有带未登记数组的事件**排除出优化（`job/*`、`team/*`、`approval/*`、
 *    `subagent/*`、`assistant/attempt` 全都带数组），窗口化收益趋近于 0 —— 那是把
 *    一个语义 bug 换成性能事故。
 * 2. 「保长度 + 保元素形状」是**语义中性**的：元素仍走同一套白名单规则，只有明确
 *    登记的载荷字符串（`text`/`output`/`rawOutput`/`summary`）会被清空，键集合、
 *    null 语义、JSON 类型都保住。
 * 3. 唯一代价是字节数，已实测并写入交付报告。
 *
 * 载荷类键（键名在 `PAYLOAD_STRING_KEYS` 里）的数组仍会清成 `[]`，但那是
 * **显式规则**（上面分支），不是静默。
 */

/**
 * 递归深度上限。
 *
 * 这是**递归护栏**（不是体积阈值）：宿主事件是 JSON，正常嵌套 < 8 层；上限只
 * 用来保证病态/自引用结构上不会无限递归。
 *
 * ## 超限时**原样保留**，绝不换成空容器（用户硬规则）
 *
 * 旧实现在 `depth >= SKELETON_MAX_DEPTH` 时返回「同类型的空容器」
 * （`EMPTY_CONTENT` / `EMPTY_DATA`）。那是**静默换空**：超深子树里的所有键值
 * 凭空消失，而调用方以为拿到了合法骨架 → 又是一条「降级后继续用不完整数据」。
 *
 * 现在超限直接 `return value`（整段保留原值）：语义 100% 正确，代价只是这一段
 * 没被瘦身。递归照样在这里截止（不再往下走），护栏作用不变。
 */
const SKELETON_MAX_DEPTH = 16

/**
 * 把一个 `data` 子树压成骨架（纯函数，返回新容器，不改输入）。
 *
 * @param {unknown} value - 原值。
 * @param {string | undefined} key - 该值在原容器里的键名（根为 `undefined`）。
 * @param {number} depth - 当前深度。
 * @returns {unknown} 骨架值（**同键、同类型、同 null 语义**）。
 */
function skeletonDataValue(value, key, depth) {
  if (value === null) return value
  // ---- 语义化结构字段：整只原样保留（`arguments` / `sections`，见白名单说明） ----
  if (key !== undefined && KEEP_VERBATIM_KEYS.has(key)) return value
  // ---- 载荷类键：**允许清空**（判据是键名白名单，与长度/值类型无关） ----
  //
  // 清空时**保类型**（字符串→`''`、对象→`{}`、数组→`[]`），不改 null。
  if (key !== undefined && PAYLOAD_STRING_KEYS.has(key) && !IDENTITY_STRING_KEYS.has(key)) {
    if (typeof value === 'string') return ''
    if (Array.isArray(value)) return EMPTY_CONTENT
    if (typeof value === 'object') return EMPTY_DATA
    return value
  }
  const kind = typeof value
  // 非载荷类字符串：**无论多长都原样保留**（标识/路径/展示文本）。
  if (kind === 'string') return value
  // 标量（number / boolean / undefined）：原样返回，绝不换成 {} 或 0。
  if (kind !== 'object') return value
  if (Array.isArray(value)) {
    // 超深：**原样保留**（旧实现返回 EMPTY_CONTENT = 静默换空，丢数据）。
    if (depth >= SKELETON_MAX_DEPTH) return value
    // **所有数组**都保长度 + 逐元素骨架化；绝不 `return EMPTY_CONTENT` 静默清空。
    // 依据与「为什么不用让位」见上方「数组规则」注释块。
    return value.map((item) => (item === undefined ? null : skeletonDataValue(item, undefined, depth + 1)))
  }
  // 超深：**原样保留**（旧实现返回 EMPTY_DATA = 静默换空，丢数据）。
  if (depth >= SKELETON_MAX_DEPTH) return value
  // 保守快路径：小对象整只保留（键集合/值全保，语义零风险；省一次递归拷贝）。
  if (isKeepWholeObject(value)) return value
  const keep = {}
  for (const childKey of Object.keys(value)) {
    const child = value[childKey]
    if (child === undefined) continue
    // 整只保留：宿主按键集合/内容校验的字段（`reason` / `goal` / `source` …）。
    keep[childKey] = KEEP_WHOLE_DATA_KEYS.has(childKey)
      ? child
      : skeletonDataValue(child, childKey, depth + 1)
  }
  return keep
}

/**
 * 构造非消息类事件的骨架 `data`。
 *
 * 规则见上面的白名单：**保键集合、保 null、保数组长度语义、保类型**；
 * 只有载荷类字符串被清空，且「整只保留」的对象字段原样带走。
 *
 * 标量 `data`（字符串 / 数字 / 布尔）**原样返回**——旧实现会把它换成 `{}`，
 * 那是把合法值改成了另一种类型（违反「绝不改类型」）。
 *
 * @param {object} event - 原事件。
 * @returns {object | string | number | boolean | null} `data` 骨架。
 */
function skeletonPlainData(event) {
  // ## `data === undefined` 的事件**不在这里造 `{}`**
  //
  // 旧实现在这里 `return EMPTY_DATA`，等于给一条没有 data 的事件凭空造一个空对象：
  // 宿主的 envelope 校验会通过（`data !== undefined` 满足），但读 `data.mode` /
  // `data.provider` 的投影只会拿到 `undefined` —— 错误被静默吞掉。
  // 现在这种事件由 {@link skeletonizeEvent} 的让位闸门**原样退回真身**
  // （唯一码 `SFP-SLIM-DATA-MISSING`），根本到不了这里。
  return skeletonDataValue(event.data, undefined, 0)
}

/**
 * 取一条结算事件的 `usage`（`assistant/message` / `assistant/attempt`）。
 *
 * ## 为什么骨架清 `stream` 时必须单独把 usage 提出来
 *
 * 宿主 `usageOf`（`dsh-token-meter/lib/types/usage-projection.js`）对
 * `assistant/message` 先看 `data.usage`，没有再取 `stream` 里最后一个带
 * `usage` 的 chunk；对 `assistant/attempt` **只**认
 * `lastAssistantStreamChunk(stream, 'usage')?.usage`。骨架把 `stream` 清成
 * `[]` 之后这份用量就整条丢了（token 统计凭空缩水）。
 *
 * 所以骨架化时先把 usage 提出来写进 `data.usage`（与 `compact-log.js` 的
 * `withUsage` 同义，但这里是本模块自足实现，不跨模块依赖）。
 *
 * @param {object} event - 原事件。
 * @param {string} type - 事件类型。
 * @returns {object | undefined} usage 对象；没有则 `undefined`。
 */
function settlementUsageOf(event, type) {
  if (type === 'assistant/message') {
    const direct = event.data?.usage
    if (direct !== null && typeof direct === 'object' && !Array.isArray(direct)) return direct
    const stream = event.data?.stream
    if (!Array.isArray(stream)) return undefined
    // ## R7：宿主 `assistant/message` 的 stream 兜底与 attempt **同形**
    //
    // 宿主 `usageOf`（dsh-token-meter usage-projection）两类结算事件都走
    // `lastAssistantStreamChunk(stream, 'usage')?.usage`，而真实 chunk 记录是
    // `{ type:'chunk', chunk:{ type:'usage', usage } }`（见 compact-log 的
    // `withUsage`：它给 attempt 合成同形 chunk）。早先这里只读
    // `stream[i].usage`（顶层形态）→ 命中不了真实 chunk → 当 usage 只存在于
    // stream 时仍然丢失（数据形态与宿主口径不一致）。
    //
    // 现在**两种形态都认**：先按宿主 chunk 形态，再回落历史顶层形态；
    // 取不到就返回 undefined（不造假）。
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const record = stream[index]
      const chunk = record !== null && typeof record === 'object' ? record.chunk : undefined
      const usage = chunk !== null && typeof chunk === 'object' && chunk.type === 'usage'
        ? chunk.usage
        : (record !== null && typeof record === 'object' ? record.usage : undefined)
      if (usage !== null && typeof usage === 'object' && !Array.isArray(usage)) return usage
    }
    return undefined
  }
  if (type === 'assistant/attempt') {
    const stream = event.data?.stream
    if (!Array.isArray(stream)) return undefined
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const record = stream[index]
      if (record === null || typeof record !== 'object' || record.type !== 'chunk') continue
      const chunk = record.chunk
      if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage') continue
      const usage = chunk.usage
      if (usage !== null && typeof usage === 'object' && !Array.isArray(usage)) return usage
    }
    return undefined
  }
  return undefined
}

/**
 * `developer/message` 的 `content` 与 `headerSeq` **必须成对**。
 *
 * 宿主 `validateSessionEventData`（`dsh-session/lib/index.js:260`、镜像在
 * `types/surface.js:145-147`）的判据是：
 *
 *     if (hasAdditions ? !isEventSeq(data.headerSeq) : Object.hasOwn(data, 'headerSeq'))
 *       throw new Error('requires headerSeq exactly when tool additions are present')
 *
 * 即：`content` 里有 `tool-addition` ⇔ `headerSeq` 必须存在。清掉 `content`
 * 却留下 `headerSeq` 会直接抛错；反过来 `assertDeveloperHeader`
 * （`:342`）又会对 `message.content` 做 `for...of`，所以两者只能同进退。
 *
 * @param {string} type - 事件类型。
 * @param {object | null} data - 骨架 `data`。
 * @returns {object | null} 修正后的 `data`。
 */
function enforceDeveloperHeaderPairing(type, data) {
  if (type !== 'developer/message') return data
  if (data === null || typeof data !== 'object') return data
  const message = data.message
  const content = message !== null && typeof message === 'object' ? message.content : undefined
  let hasAdditions = false
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block !== null && typeof block === 'object' && block.type === 'tool-addition') {
        hasAdditions = true
        break
      }
    }
  }
  if (hasAdditions) return data
  if (!Object.hasOwn(data, 'headerSeq')) return data
  /** 没有 tool additions 就绝不能带 `headerSeq`（否则宿主直接抛）。 */
  const { headerSeq, ...rest } = data
  void headerSeq
  return rest
}

/**
 * ## 骨架化「让位」登记（优化不了就整条不优化）
 *
 * 骨架化是**优化路径**，它不该有能力让一次加载/恢复失败。旧实现在危险的形态上
 * `throw`，而 `windowed-log.prepare` 不 catch → 整条会话打不开（R4 回归）。
 * 「缺 `provider`/`model` 的老会话」是真实存在的形态，所以这里改成**让位**：
 * 原样返回真身事件（full 样式，调用方直接可用），并把这次让位记下来。
 *
 * 为什么不在这里 `diag()`：本文件没有诊断通道（`diag` 由 `windowed-log` 注入），
 * 所以计数与明细通过 {@link skeletonDeclineStats} **导出**给调用方/探针读取，
 * 既不静默也不引入跨模块依赖。
 */
const SKELETON_DECLINES = {
  /** 让位总次数。 */
  count: 0,
  /** 原因码 → 次数。 */
  byCode: new Map(),
  /** 最近若干次让位明细（有界，避免无界增长）。 */
  recent: [],
}

/** `recent` 的长度上限。 */
const SKELETON_DECLINE_RECENT_MAX = 8

/**
 * 登记一次让位并返回**真身事件**（不抛错、不静默、不编造）。
 *
 * @param {object} event - 真身事件（原样返回）。
 * @param {string} code - 唯一原因码，例如 `SFP-SLIM-ASSISTANT-SOURCE-MISSING`。
 * @param {string} field - 具体缺哪个字段（`provider` / `model`），仅用于诊断明细。
 * @returns {object} 同一个真身事件（full 样式）。
 */
function declineSkeletonize(event, code, field) {
  SKELETON_DECLINES.count += 1
  SKELETON_DECLINES.byCode.set(code, (SKELETON_DECLINES.byCode.get(code) ?? 0) + 1)
  SKELETON_DECLINES.recent.push({ code, field, type: event.type, seq: event.seq })
  if (SKELETON_DECLINES.recent.length > SKELETON_DECLINE_RECENT_MAX) SKELETON_DECLINES.recent.shift()
  return event
}

/**
 * 读取骨架化让位统计（只读快照，供调用方/探针检查「有没有事件被迫跳过优化」）。
 *
 * @returns {{count: number, byCode: Record<string, number>, recent: Array<{code: string, field: string, type: unknown, seq: unknown}>}}
 *   让位总次数、按原因码的计数、最近明细。
 */
export function skeletonDeclineStats() {
  return {
    count: SKELETON_DECLINES.count,
    byCode: Object.fromEntries(SKELETON_DECLINES.byCode),
    recent: SKELETON_DECLINES.recent.map((item) => ({ ...item })),
  }
}

/**
 * 清空让位统计（探针/自检用；不影响行为）。
 *
 * @returns {void}
 */
export function resetSkeletonDeclineStats() {
  SKELETON_DECLINES.count = 0
  SKELETON_DECLINES.byCode.clear()
  SKELETON_DECLINES.recent.length = 0
}

/**
 * S-3：把让位计数压成**一行**（供 WINDOW / 真机汇总行拼接）。
 *
 * 为什么要单独导出：`skeletonDeclineStats()` 全树只有探针在调，生产汇总行
 * 从来没打印过 —— 真机上「developer/message 缺 turn/step 让位」这类降级
 * 只能靠探针复现，grep 日志看不到。本函数让调用方**一行**接进既有汇总行
 * （不新增 `#FSP` 槽：它本身不是抛错/诊断锚点，拼接点沿用汇总行原有槽位）。
 *
 * 返回空串表示没有任何让位（汇总行可以原样跳过），格式固定：
 *
 *     slimDeclines=<总数> <CODE>=<n>[ <CODE>=<n>…] recent=<CODE>:<type>:<seq>,…
 *
 * @returns {string} 紧凑段落；全零时 `''`。
 */
export function skeletonDeclineLine() {
  const stats = skeletonDeclineStats()
  if (stats.count === 0) return ''
  const codes = Object.entries(stats.byCode)
    .sort((left, right) => right[1] - left[1])
    .map(([code, count]) => `${code}=${count}`)
    .join(' ')
  const recent = stats.recent
    .map((item) => `${item.code}:${String(item.type)}:${String(item.seq)}`)
    .join(',')
  return `slimDeclines=${stats.count} ${codes} recent=${recent}`
}

/**
 * 把一条事件压成**能通过宿主全部校验**的骨架（0.5.7）。
 *
 * ## 与 0.5.6 的关键差别
 *
 * 0.5.6 的骨架是 `data: {}` —— 合法 JSON，但宿主有至少 7 条消费路径会抛错：
 *
 * | 消费者 | 0.5.6 实测错误 |
 * |---|---|
 * | `foldSessionTitle` | `TypeError: state.messageSeqs is not iterable` |
 * | `snapshotSessionEvent`(user/message) | `lacks an identified message` |
 * | `snapshotSessionEvent`(assistant/message) | `invalid settlement fields` |
 * | `snapshotSessionEvent`(request/header) | `header must be an object` |
 * | `Session.create(seed)` | `seed ... at index N ...` |
 * | `ToolHistoryProjection.apply` | `Cannot read properties of undefined` |
 * | `token-meter` | `has no matching step/start event` |
 *
 * 0.5.7 的骨架**保留宿主校验必需的最小形状**：
 *   - 消息类：`id/role/source(kind[,callId,toolCallId])/content:[]`；
 *     assistant 另加 `turn/step/stream:[]`
 *   - 非消息类：只保留**标量**字段（数字/字符串/布尔），数组→`[]`、对象→`{}`
 *
 * ## 为什么标量必须保留
 *
 * 宿主大量按标量做**关联判断**，丢标量会把「合法事件」变成「非法事件」：
 *   - `token-meter:556` 要求 `assistant/message.turn/step` 与 `step/start` 匹配
 *   - `token-meter:545` 要求 `step/start.turn/step` 存在
 *   - `dsh-time-context` 读 `user/message.source.kind`、`event.time`
 *   - `dsh-jobs-local` 读 `job/*.label`
 *
 * 所以策略是「**留标量，砍容器**」，而不是「全砍」或「全留」。
 *
 * ## 「不能安全骨架化」的事件：**原样退回 full**（优化不了就整条不优化）
 *
 * 骨架化是**优化路径**，不允许有能力让一次加载/恢复失败，也不允许**凭空造值**。
 * 因此遇到「骨架化会与宿主校验或红线冲突」的事件时，本函数**原样返回真身事件**，
 * 并把该次让位计入 {@link skeletonDeclineStats}（唯一原因码 + `type` / `seq`），
 * 既不抛错也不静默。
 *
 * 目前的让位条件（每个原因一个唯一码）：
 *
 * | 原因码 | 触发条件 | 为什么不能骨架化 |
 * |---|---|---|
 * | `SFP-SLIM-DATA-MISSING` | `event.data === undefined` | 造 `{}` 会让宿主 envelope 通过但投影读到 `undefined`（错误被静默吞） |
 * | `SFP-SLIM-ASSISTANT-SETTLEMENT-MISSING` | `assistant/message` / `assistant/attempt` 的 `data.turn` 或 `data.step` 不是 number | 宿主 `assertAssistantSettlementShape` 强依赖；填 `0` 会伪造坐标（0 是真值） |
 * | `SFP-SLIM-ASSISTANT-SOURCE-MISSING` | `assistant/message` 的 `message.source` 缺非空 `provider` / `model` | 宿主 `assertMessageEventShape` 要求；编一个名字会被 `dsh-llm` 拿去查 adapter |
 *
 * @param {object} event - 原事件。
 * @returns {object} 骨架事件（新对象，`data` 已压缩）；无法安全骨架化时返回**原事件**。
 */
export function skeletonizeEvent(event) {
  if (event === null || typeof event !== 'object') return event
  const type = event.type

  // ---- BUG-6：插件记录（`ignorable === true`）**整条不骨架化** ----
  //
  // 与 `lib/compact-log.js:3156`（`if (event.ignorable === true) { plan[seq] = 'full' }`）
  // 同源同义：插件记录的 `data` 是**语义**，不是展示正文。
  //
  // 具体后果：`plugin:translator/result.data = {requestSeq, text}`
  // （`@deepseek-ai/dsh-experimental-translator/src/storage.ts:124`），
  // `text` 正好落在本文件的载荷白名单 `PAYLOAD_STRING_KEYS` 里 →
  // 骨架会把它清成 `''`，任何在内存里读 `pluginRecordOf(event).data` 的消费者
  // 都会拿到被改写的记录（`compact-log` 对同一批记录保留 full，两条表示路径
  // 口径相反）。未提交的 `carryEnvelope` 只保住**信封**（`ignorable` 键本身），
  // 保不住**记录内容**（`data`）。
  //
  // 为什么返回**原事件**而不是新对象：与下面六条让位闸门同款——
  // `windowed-log.shrinkEvent` 用 `out === event` 判断「让位」，不会给真身
  // 打骨架标记（否则 `eventAt`/写盘侧会多走一次无意义的回盘）。
  // 代价：这些事件不参与瘦身（插件记录条数极少，实测可忽略）。
  if (event.ignorable === true) return event

  // ---- 让位闸门①：`data` 缺失 → 不造 `{}`，整条不优化 ----
  if (event.data === undefined) {
    return declineSkeletonize(event, 'SFP-SLIM-DATA-MISSING', 'data')
  }

  // ---- 让位闸门②：结算形状缺 turn/step → 不写 0，整条不优化 ----
  //
  // 宿主 `assertAssistantSettlementShape`（seed 校验与 resume 都会跑）要求
  // `turn` / `step` 是非负安全整数。缺值的事件骨架化后要么被填假 0（伪造坐标），
  // 要么缺键（宿主抛错让会话打不开）—— 两者都不允许，所以退回 full。
  if (type === 'assistant/message' || type === 'assistant/attempt') {
    if (typeof event.data?.turn !== 'number') {
      return declineSkeletonize(event, 'SFP-SLIM-ASSISTANT-SETTLEMENT-MISSING', 'turn')
    }
    if (typeof event.data?.step !== 'number') {
      return declineSkeletonize(event, 'SFP-SLIM-ASSISTANT-SETTLEMENT-MISSING', 'step')
    }
  }
  // ---- 让位闸门②b：`developer/message` 缺 turn/step → 同样整条让位 ----
  //
  // ## 为什么单独一条（S-3 修复）
  //
  // `skeletonMessageData` 对 `developer/message` 是**有条件**拷 turn/step：
  //
  //     if (typeof event.data?.turn === 'number') keep.turn = event.data.turn   // :1393
  //
  // 真身缺值 → 骨架**连键都不写**。而宿主 V4 落盘/恢复期
  // （`dsh-session-format-v3-to-v4/src/developer.ts:57-59`）对
  // `developer/message` **无条件**要求
  //
  //     for (const field of ['turn', 'step']) sessionFormatCount(data[field], ...)
  //
  // 取不到即 `SessionFormatError: developer/message turn must be a non-negative
  // safe integer` → **整段恢复失败**。闸门②只管 assistant（宿主那条
  // `assertAssistantSettlementShape` 也只管 assistant），developer 一直没有对应闸门。
  //
  // 与 assistant 同款处理：缺 turn/step 就**整条退回真身**（不骨架化），
  // 既不伪造 0（0 是真值，会与真实 turn 0 冲突），也不产出缺键骨架。
  // 独立原因码，便于诊断区分（`SFP-SLIM-DEVELOPER-SETTLEMENT-MISSING`）。
  if (type === 'developer/message') {
    if (typeof event.data?.turn !== 'number') {
      return declineSkeletonize(event, 'SFP-SLIM-DEVELOPER-SETTLEMENT-MISSING', 'turn')
    }
    if (typeof event.data?.step !== 'number') {
      return declineSkeletonize(event, 'SFP-SLIM-DEVELOPER-SETTLEMENT-MISSING', 'step')
    }
  }

  // ---- 让位闸门③：消息类必须能从真身取到 `source.kind` → 不造默认 kind ----
  //
  // 骨架的 `source.kind` 决定「这条消息属于哪一类」（标题/context-pressure/goal/
  // working-directory/runtime-context 全按它分类）。旧实现查表 `KIND_BY_TYPE`
  // 造默认值，实测把 `developer/message` 的 `'dsh-mnemon'` 改写成 `'developer'`。
  // 缺 kind 的老会话 → 整条退回 full，绝不写 `'user'` / `'developer'`。
  if (MESSAGE_TYPES.has(type)) {
    const originalMessage = type === 'user/message' ? event.data : event.data?.message
    const kind = originalMessage?.source?.kind
    if (typeof kind !== 'string' || kind === '') {
      return declineSkeletonize(event, 'SFP-SLIM-SOURCE-KIND-MISSING', 'source.kind')
    }
    // ---- 让位闸门④：`tool/result` 缺 callId → 不伪造 `skeleton-<seq>` ----
    //
    // 宿主要求 `message.source.callId === message.toolCallId` 且非空，并用它做
    // callId→tool 配对。旧实现缺值时写 `skeleton-<seq>`，等于编了一个 callId。
    // 真身两个位置都不是非空字符串 → 整条退回 full。
    if (type === 'tool/result') {
      const sourceCallId = originalMessage?.source?.callId
      const toolCallId = originalMessage?.toolCallId
      const hasCallId = (typeof sourceCallId === 'string' && sourceCallId !== '')
        || (typeof toolCallId === 'string' && toolCallId !== '')
      if (!hasCallId) {
        return declineSkeletonize(event, 'SFP-SLIM-TOOLCALLID-MISSING', 'source.callId')
      }
    }
  }

  // ---- 让位闸门⑤：`assistant/message` 的 source 缺 provider/model → 不编造 ----
  //
  // 旧实现在这里 `throw`，上游 `windowed-log.prepare` 不 catch →
  // 「缺 provider/model 的老会话」直接**打不开**。骨架化不该有这个权力。
  if (type === 'assistant/message') {
    const source = event.data?.message?.source
    if (typeof source?.provider !== 'string' || source.provider === '') {
      return declineSkeletonize(event, 'SFP-SLIM-ASSISTANT-SOURCE-MISSING', 'provider')
    }
    if (typeof source?.model !== 'string' || source.model === '') {
      return declineSkeletonize(event, 'SFP-SLIM-ASSISTANT-SOURCE-MISSING', 'model')
    }
  }

  // ---- 让位闸门⑥：`turn/end` 的 `reason.kind` 缺/非法 → 不壳化（宿主裸读） ----
  //
  // 宿主折叠投影**裸读** `event.data.reason.kind`（真机 resume：
  // `TypeError: Cannot read properties of undefined (reading 'kind')`）：
  //   - `dsh-api-session-controller/lib/index.js:501`
  //   - `dsh-subagent/lib/index.js:172` / `:2646`
  //   - `dsh-subagent/lib/types/projection.js:72`
  //   - `dsh-session-telemetry:224` / `dsh-session-query:592`
  // `turn/end.reason` 是宿主契约必填；骨架若缺键 = 产出违约事件。
  // 与 `SFP-PACKED-TURNEND-REASON-MISSING`（packed-shell）、
  // `SFP-SHELL-TURNEND-REASON-MISSING`（shell-sidecar）同因同义：**让位、不造假**
  // （严禁补 `completed` / `interrupted` 之类默认值）。
  if (type === 'turn/end') {
    const reason = event.data?.reason
    const kind = reason !== null && typeof reason === 'object' && !Array.isArray(reason) ? reason.kind : undefined
    if (reason === null || typeof reason !== 'object' || Array.isArray(reason)
      || typeof kind !== 'string' || kind === '') {
      return declineSkeletonize(event, 'SFP-SLIM-TURNEND-REASON-MISSING', 'reason.kind')
    }
  }

  /** 骨架。信封标量走 {@link carryEnvelope}，与 `slimEvent` 共用一份清单。 */
  const out = carryEnvelope({ type, seq: event.seq, time: event.time }, event)
  let data = MESSAGE_TYPES.has(type) ? skeletonMessageData(event, type) : skeletonPlainData(event)

  // ---- 清 `stream` 时 `usage` 必须**两条通路都还回去**（不许静默丢用量） ----
  //
  // 宿主 `usageOf`（`dsh-token-meter/lib/types/usage-projection.js:60-66`）：
  //
  //     if (event.type === 'assistant/message' && event.data.usage !== undefined)
  //       return event.data.usage;
  //     if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')
  //       return undefined;
  //     return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage;
  //
  // 也就是说：
  //   - `assistant/message` 先读 `data.usage`，没有才回落到 `stream`；
  //   - `assistant/attempt` **只**读 `stream`（`data.usage` 对它等于不存在）。
  //
  // 所以「清 `stream`」必须同时做两件事，否则两类事件各丢一半用量：
  //   ① `data.usage`（按任务契约，两类事件都写）；
  //   ② 合成**一条** `{type:'chunk', chunk:{type:'usage', usage}}` 放在 `stream` 里，
  //      让 attempt 的那条通路也读得到（`assertAssistantSettlementShape` 只要求
  //      `stream` 是数组，单条 usage chunk 完全合法）。
  // 体积代价 = 一条 usage 对象（几十字节/事件），实测 B/ev 无可见变化。
  if (type === 'assistant/message' || type === 'assistant/attempt') {
    const usage = settlementUsageOf(event, type)
    if (usage !== undefined) {
      const base = data !== null && typeof data === 'object' ? data : {}
      const synthesizedStream = [{ type: 'chunk', chunk: { type: 'usage', usage } }]
      data = { ...base, usage, stream: synthesizedStream }
    }
  }

  // ---- `developer/message`：`content` 与 `headerSeq` 成对（宿主强校验） ----
  data = enforceDeveloperHeaderPairing(type, data)

  // ---- `tool/ptc-dispatch.content`：与 `slimEvent` 的 `ask_user_question` 例外对齐 ----
  //
  // `slimEvent` 早已有这条例外（`shouldClearFields`：`ask_user_question` 的 content
  // 不清），但 `skeletonizeEvent` 之前没有 → 三套规则互相矛盾。这里对齐：
  //   - 普通派发：`content` 保**长度与元素类型**（元素骨架化），
  //     `isPendingResult` 至少能 `content.find(...)` 拿到块；
  //   - `ask_user_question`：`content` **整只保真**，因为
  //     `isPendingResult`（`dsh-user-questions/lib/index.js:123-132`）要
  //     `JSON.parse(block.text).pending === true`，文本一清就恒 false。
  //     这条事件实测只有 ~30 条，体积可忽略。
  if (type === 'tool/ptc-dispatch' && Array.isArray(event.data?.content)) {
    const original = event.data.content
    data = {
      ...(data !== null && typeof data === 'object' ? data : {}),
      content: event.data?.name === 'ask_user_question'
        ? original
        : original.map((block) => (block === undefined ? null : skeletonDataValue(block, undefined, 1))),
    }
  }

  out.data = data
  return out
}

export { ROLE_BY_TYPE, KIND_BY_TYPE, EMPTY_DATA, EMPTY_CONTENT, shapeOf }
export { MESSAGE_TYPES, TRIMMABLE_BLOCK_TYPES, EMPTY_TEXT_BLOCK, SLIM_STRING_FIELDS }
export { MARKERS, markerRegistry, SLIMMED_EVENT }
