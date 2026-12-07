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
  let evicted = 0
  while (table.size > PROVENANCE_MAX) {
    // 取最早插入的 key（最久未用）。Map 迭代器首个元素就是它。
    const oldest = table.keys().next()
    if (oldest.done === true) break
    table.delete(oldest.value)
    at.delete(oldest.value)
    evicted += 1
  }
  if (evicted === 0) return
  stats.evicted += evicted
  // 只在前几次淘汰时打 diag（每次 fork 都会走到这里，全打会把日志刷爆）。
  // 线上判断「是否在频繁淘汰」看 `provenanceStats().evicted` 累计计数。
  if (stats.evicted <= 8 && typeof stats.diag === 'function') {
    try {
      stats.diag(`PROVENANCE-EVICT 淘汰 ${evicted} 条（上限 ${PROVENANCE_MAX}，累计 ${stats.evicted}）`)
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
 * 登记后立刻做 LRU 上限检查（{@link PROVENANCE_MAX}）：这份表挂在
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
 * @returns {{ size: number, max: number, recorded: number, released: number, evicted: number, peak: number }} 计数快照。
 */
export function provenanceStats() {
  return {
    size: MARKERS.provenance.size,
    max: PROVENANCE_MAX,
    recorded: MARKERS.provenanceStats.recorded,
    released: MARKERS.provenanceStats.released,
    evicted: MARKERS.provenanceStats.evicted,
    peak: MARKERS.provenanceStats.peak,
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
  MARKERS.provenanceStats.diag = typeof sink === 'function' ? sink : null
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
 * 把一条事件登记为「正文被瘦身过」。
 *
 * @param {object} event - 瘦身事件。
 * @returns {object} 同一个对象。
 */
export function markSlimmed(event) {
  if (event !== null && typeof event === 'object') MARKERS.slimmed.add(event)
  return event
}

/**
 * 该事件是否由 `slimEvent` 清空过正文。
 *
 * 只认标记，不看内容：磁盘上本来就有 1,908 条合法的空文本消息
 * （`[reasoning(""), tool-call]`），靠内容判断必然误伤。
 *
 * ## 兼容旧标记
 *
 * 热重载瞬间可能还有**旧模块**打的 `SLIMMED_EVENT` 自有 Symbol 标记
 * （0.5.6 及更早产生的对象）。所以这里两个判据都认，避免那一瞬间漏判。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否需要补正文。
 */
export function isSlimmedEvent(event) {
  if (event === null || typeof event !== 'object') return false
  if (MARKERS.slimmed.has(event)) return true
  // 旧版本遗留的自有 Symbol 标记（热重载窗口期）
  return event[SLIMMED_EVENT] === true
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
 * 瘦身一条事件。
 *
 * @param {object} event - 原始会话事件。
 * @returns {object} 瘦身后的事件（新对象，不修改输入）。
 */
export function slimEvent(event) {
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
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

  // ---- 流数据：必须是数组，内容可空 ----
  //
  // `assistant/message` / `assistant/attempt` 的 `stream` 只用于取首个 token
  // 时间（`firstTokenTime`）；`assertAssistantSettlementShape:214` 只要求它是数组。
  if (Array.isArray(data.stream)) keep.stream = []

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
 *
 * 这些事件在真实会话里**条数极少**（c6fe563f：title 1、header 225、context 25、
 * compaction 282、image/offload 0），保留它们的成本 <1% 体积，
 * 但压缩掉其中任何一类都会让宿主直接抛错（见 CHANGELOG 0.5.7）。
 */
export const FULL_EVENT_TYPES = new Set([
  'session/title',
  'request/header',
  'request/context',
  'compaction/summary',
  'compaction/prune',
  'image/offload',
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
 * ## id 为什么可以随便造
 *
 * `id` 只被要求「非空字符串」。宿主的**消息身份**比较发生在
 * `deriveEventMessage` 之外（surface 折叠只看 `seq`），而骨架永远不是
 * surface 节点（保留集覆盖了全部节点），所以这个 id 不会被用于去重比对。
 * 但为了**确定性**（同一 seq 多次骨架化得到同一对象），这里用 seq 派生。
 *
 * @param {object} event - 原事件。
 * @param {string} type - 事件类型。
 * @returns {object} `data` 骨架。
 */
function skeletonMessageData(event, type) {
  const seq = typeof event.seq === 'number' ? event.seq : 0
  const original = type === 'user/message' ? event.data : event.data?.message
  const originalMessage = original !== null && typeof original === 'object' ? original : undefined

  /** 骨架消息：形状合法、正文为空。 */
  const message = {
    id: `skeleton-${seq}`,
    role: ROLE_BY_TYPE[type],
    source: undefined,
    content: EMPTY_CONTENT,
  }

  // ---- source：必须满足 assertMessageEventShape ----
  const kind = KIND_BY_TYPE[type]
  const source = { kind }
  if (type === 'assistant/message') {
    // 必须带 provider/model（`hasProviderModel`），否则抛
    // `message must have model source`。
    const originalSource = originalMessage?.source
    const provider = typeof originalSource?.provider === 'string' && originalSource.provider !== ''
      ? originalSource.provider
      : 'skeleton'
    const model = typeof originalSource?.model === 'string' && originalSource.model !== ''
      ? originalSource.model
      : 'skeleton'
    source.provider = provider
    source.model = model
    // `replayState` 属于「被 isDeepStrictEqual 比对」的字段
    // （persistence-jsonl:1853）。骨架不参与 stream 重放校验（那条只在
    // 读盘校验里跑，走的是磁盘原文），但保持类型一致以免下游 `.kind` 读取崩。
    if (originalSource?.replayState !== undefined) {
      source.replayState = shapeOf(originalSource.replayState)
    }
  } else if (type === 'tool/result') {
    // 必须带 callId 且与 message.toolCallId 一致（:1261-1262）
    const callId = typeof originalMessage?.source?.callId === 'string' && originalMessage.source.callId !== ''
      ? originalMessage.source.callId
      : typeof originalMessage?.toolCallId === 'string' && originalMessage.toolCallId !== ''
        ? originalMessage.toolCallId
        : `skeleton-${seq}`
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
    // 所以 kind 取原值（非空字符串时），只有原值缺失才退回 "user"。
    // `content` 一律清空——`sessionTitleUserMessageOf` 对空文本返回 `undefined`，
    // 不会把骨架误当成人类提示词。
    const originalKind = originalMessage?.source?.kind
    const kind = typeof originalKind === 'string' && originalKind !== '' ? originalKind : KIND_BY_TYPE[type]
    const keep = { ...message, source: { kind } }
    // `form` / `baseline` 等标量同样参与判定，保留标量、丢弃容器。
    const originalSource = originalMessage?.source
    if (originalSource !== null && typeof originalSource === 'object') {
      for (const key of Object.keys(originalSource)) {
        if (key === 'kind') continue
        const value = originalSource[key]
        if (value !== null && typeof value === 'object') continue
        keep.source[key] = value
      }
    }
    return keep
  }

  /** 骨架 data。 */
  const keep = { message }
  if (type === 'assistant/message') {
    // `assertAssistantSettlementShape`：turn / step 非负安全整数、stream 是数组。
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : 0
    const step = typeof event.data?.step === 'number' ? event.data.step : 0
    keep.turn = turn
    keep.step = step
    keep.stream = EMPTY_CONTENT
    // `usage` 与 `stream` 一起被 isDeepStrictEqual 比对，且 token-meter 读它。
    // 骨架的 stream 是空的，assembler.usage 就会是 `undefined`；
    // 因此骨架**不能**留 `usage`（留了反而会与空 stream 不一致）。
    // 但 token-meter 用 `usage !== undefined` 判断走哪条估算分支，
    // 留空 stream + 无 usage 会走 `deriveEventMessage` 分支（骨架 message
    // 的 content 是空数组 → 返回 null → 0 token），这是安全的降级。
    if (event.data?.interrupted === true) keep.interrupted = true
  } else if (type === 'developer/message') {
    if (typeof event.data?.turn === 'number') keep.turn = event.data.turn
    if (typeof event.data?.step === 'number') keep.step = event.data.step
    // `validateSessionEventData` 要求：**有** tool-addition 块时必须有 headerSeq，
    // 没有时**不能**有 headerSeq。骨架 content 为空 → 不能带 headerSeq。
  } else if (type === 'system/message') {
    if (typeof event.data?.turn === 'number') keep.turn = event.data.turn
    if (typeof event.data?.step === 'number') keep.step = event.data.step
  }
  return keep
}

/**
 * 构造非消息类事件的骨架 `data`。
 *
 * 依据：这些类型在宿主里只有「按字段取标量」的消费者，或者它们的
 * `data` 被整体丢弃（只由单独的回盘链路补正文）。
 *
 * @param {object} event - 原事件。
 * @returns {object} `data` 骨架。
 */
function skeletonPlainData(event) {
  const data = event.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return data === null ? null : EMPTY_DATA
  }
  /** 只留标量字段 + 空数组占位，丢掉所有体积。 */
  const keep = {}
  for (const key of Object.keys(data)) {
    const value = data[key]
    if (Array.isArray(value)) { keep[key] = EMPTY_CONTENT; continue }
    if (value !== null && typeof value === 'object') { keep[key] = EMPTY_DATA; continue }
    keep[key] = value
  }
  return keep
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
 * @param {object} event - 原事件。
 * @returns {object} 骨架事件（新对象，`data` 已压缩）。
 */
export function skeletonizeEvent(event) {
  if (event === null || typeof event !== 'object') return event
  const type = event.type
  /** 骨架。 */
  const out = { type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  out.data = MESSAGE_TYPES.has(type) ? skeletonMessageData(event, type) : skeletonPlainData(event)
  return out
}

export { ROLE_BY_TYPE, KIND_BY_TYPE, EMPTY_DATA, EMPTY_CONTENT, shapeOf }
export { MESSAGE_TYPES, TRIMMABLE_BLOCK_TYPES, EMPTY_TEXT_BLOCK, SLIM_STRING_FIELDS }
export { MARKERS, markerRegistry, SLIMMED_EVENT }
