/**
 * **极小骨架（packed 列）+ 物化旁路** —— 与 `lib/shell-sidecar.js`（前缀极简壳）
 * 并列的第二形态：后者逐条产 JS 对象，本文件按列打包，目标 **≤10 B/ev / ≤1 MB**。
 *
 * 列（合计 10 B/ev）：
 *
 * | 列 | 类型 | 字节/事件 |
 * |---|---|---|
 * | `typeIds` | Uint8（全局类型字典） | 1 |
 * | `times` | 每 1024 条一个 Float64 基准 + `Uint32Array` 相对 ms | ≈4.01 |
 * | `turns` | `Uint16Array`（0xFFFF = 无） | 2 |
 * | `steps` | `Uint8Array`（0xFF = 无） | 1 |
 * | `sourceIds` | Uint8（**本 build 的** `source.kind` 动态字典，0 = 无显式 kind） | 1 |
 * | `opKinds` | Uint8（0 无 / 1 append / 2 replace） | 1 |
 *
 * `seq` 不占字节（= 下标）。稀疏旁路只有 replace 的 `{startSeq,endSeq}` +
 * `sourceEventSeqs`（宿主校验只对 replace 要求二者成对且完整）。
 *
 * **正文一律不进骨架**。`surface` 之后（尾部窗口 `[boundary,total)`）的真身由调用方
 * 自己的数组持有，本模块**不复制、不计数**；`seq < boundary` 的**前缀真身一律不驻留**
 * ——只留列存元信息 + 「哪些 seq 属于物化集合」的位图。前缀真身被请求时：
 *
 * - `materialize(seq)` 抛 {@link ShellNeedsFetchError}（`code = SHELL-NEEDS-FETCH`，
 *   带 `seq`/`type`/`needsFetch`）：**由调用方按需读盘**（`windowed-log` 的
 *   `holeRead`/`materializeAt` 已有区间回读路线），**绝不返回骨架冒充真身、绝不造值**；
 * - 也提供 `materializeFrom(seq, readFn)` 通路：把读盘函数交进来，本模块只做形状校验
 *   与「不驻留」返回，不缓存事件对象。
 *
 * ## fail-closed
 *
 * 前缀里**该有真身却真读不到**（不可忠实壳化的类型 / 列被改坏）仍抛
 * {@link ShellDataUnmaterializedError}（`code = SHELL-DATA-UNMATERIALIZED`）。
 *
 * @module session-firstpaint/packed-shell
 */

import { FULL_EVENT_TYPES, isSkeletonEvent, markSkeleton } from './slim-events.js'
import { checkShellContract, isShellableType, isUnjudgedType, requiredPathsOf, shellClassOf, shellRegionOf, unshellableReasonOf } from './shell-contract.js'
// per-type 末索引（O(1) 更新/查询）：只依赖 shell-sidecar 的纯函数，不构成循环依赖。
import { createTypeLastIndex, noteTypeLastSeq } from './shell-sidecar.js'

/** fail-closed 错误码。 */
export const SHELL_DATA_UNMATERIALIZED = 'SHELL-DATA-UNMATERIALIZED'

/** 物化集合缺失时的错误。 */
export class ShellDataUnmaterializedError extends Error {
  /** @param {string} message - 说明。 @param {object} [detail] - 诊断。 */
  constructor(message, detail = {}) {
    super(message)
    this.name = 'ShellDataUnmaterializedError'
    this.code = SHELL_DATA_UNMATERIALIZED
    Object.assign(this, detail)
  }
}

/** 前缀真身「不在内存、需要调用方按需取数」的错误码。 */
export const SHELL_NEEDS_FETCH = 'SHELL-NEEDS-FETCH'

/**
 * 前缀真身不在内存时抛出（**双滑窗**：历史窗口按页现读、翻走即丢）。
 *
 * 语义是「去读盘」，不是「数据坏了」也不是「给你一条壳」：
 * 调用方拿到它应当走自己的区间回读（`windowed-log` 的 `holeRead` / `materializeAt`，
 * `history-cap.refillPageBodies`），读到后自己持有、用完即弃——本模块**不缓存**。
 */
export class ShellNeedsFetchError extends Error {
  /**
   * @param {number} seq - 绝对 seq。
   * @param {string} type - 事件类型（列里存的）。
   * @param {string} message - 说明。
   */
  constructor(seq, type, message) {
    super(message)
    this.name = 'ShellNeedsFetchError'
    this.code = SHELL_NEEDS_FETCH
    /** 明确信号：本条需要按需取数（**不是**事件对象，不许当事件用）。 */
    this.needsFetch = true
    this.seq = seq
    this.type = type
  }
}

/**
 * 边界**放大**被拒（Bug A，2026-12-10）：`syncBoundary(next)` 只许把边界**变小**。
 *
 * 放大 = 把已属于真身区的区间重新划回合成区（允许裁剪真实数据）→ 直接抛，不允许"宽容"。
 */
export class ShellBoundaryGrowError extends Error {
  /**
   * @param {number} store - 当前 store 边界。
   * @param {number} next - 被拒绝的新边界。
   */
  constructor(store, next) {
    super(`session-firstpaint: boundary may only shrink (store=${store}, next=${next})`)
    this.name = 'ShellBoundaryGrowError'
    this.code = PACKED_CODE_BOUNDARY_GROW
    this.store = store
    this.next = next
  }
}

/**
 * 边界缩小后传入的 `tailEvents` **与边界不对齐**（Finding 4，2026-12-10）。
 *
 * `materialize` 用 `tail[seq - boundary]` 索引：`tailEvents[0].seq !== boundary` 会让整段索引
 * 平移 → 返回错事件/undefined。调用方可以传空数组（= 新边界之后没有内存真身），但**不能**
 * 传一个从旧边界开始的数组。
 */
export class ShellBoundaryTailMisalignedError extends Error {
  /**
   * @param {number} expect - 期望的 `tailEvents[0].seq`（= 新边界）。
   * @param {number | undefined} got - 实际的 `tailEvents[0].seq`。
   * @param {number} length - `tailEvents` 条数。
   */
  constructor(expect, got, length) {
    super(`${PACKED_CODE_BOUNDARY_TAIL_MISALIGNED} expect=${expect} got=${got} len=${length}`)
    this.name = 'ShellBoundaryTailMisalignedError'
    this.code = PACKED_CODE_BOUNDARY_TAIL_MISALIGNED
    this.expect = expect
    this.got = got
  }
}

/** 构造期 fold 必须真 data 的类型。 */
export const CONSTRUCT_TYPES = new Set([
  ...FULL_EVENT_TYPES,
  'session/end-seed',
  'agent/inbox/spliced',
  // 宿主直接读 `data` 的语义事件：不许壳化成 `{}`（否则 `event.data.cwd/.todos`
  // 变 undefined、`goal.objective` 丢失）。这些类型条数很少，按真身保留。
  'working-directory/change',
  'todo/write',
  // `tool/ptc-dispatch` 的 `ask_user_question.content` 是宿主 `content.find` 的输入；
  // 其 `name` 不在 packed 列里，壳化会丢 `content` → 整体按真身保留。
  'tool/ptc-dispatch',
  'goal/change',
  'model/selection',
  'team/mode',
  'plan/mode',
  'agent-preset/selected',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  // ==================== 2026-12-09 审计：表外类型不许造 `{}` ====================
  // 判据：**宿主/消费方运行期会按字段读 `data`** 的类型一律真身（壳化只能给
  // `{}` 或 `{turn,step}`，等于凭空造值）。`SHELLABLE_TYPES` 之外的已知类型全部在册，
  // 未知（外挂插件）类型由 `fromEvents` 动态保真身 + 计数，见 `SFP-PACKED-TYPE-UNSHELLABLE`。
  //
  // `tool/call.{callId,name,arguments,turn,step}`：旧骨架只留 `{turn,step}` →
  // `callId/name/arguments` 全丢（`dsh-mnemon` skillActivity、`experimental-auto-review`
  // 的 schema 解析都读它们，实测 `tool/call → {"turn":1,"step":1}`）。
  'tool/call',
  'tool/ptc-dispatch-start',
  // `assistant/attempt.stream[].usage`：token-meter 结算读 `stream`（实测被清成 `[]`）。
  'assistant/attempt',
  'job/registered',
  'job/settled',
  'subagent/catalog',
  'subagent/descriptor',
  'team/member',
  'team/message/delivered',
  'team/message/queued',
  'team/task',
  'command/run',
  'command/done',
  'approval/asked',
  'approval/decided',
  'hook/invoked',
  'hook/result',
  'llm/retry',
  'llm/retry-started',
  'feedback/message-delete',
  'feedback/message-put',
  'feedback/record',
  'deliverables/presented',
  'schedule/change',
  'workspace/changes',
  'session/title-llm-request',
  'web/deepseek-search-llm-request',
  'session-log-deepseek/delivery-accepted',
  'compaction/start',
  'compaction/end',
  'tool-workflow/agent-start',
  'tool-workflow/agent-end',
  'tool-workflow/run-start',
  'tool-workflow/run-end',
])


/** 时间列的分块大小（块内用相对 uint32，块基准 Float64）。 */
const TIME_BLOCK = 1024

// ==================== 类型字典 ====================

const DICT_KEY = Symbol.for('dsh.sessionFirstpaint.shellTypeDict')

function typeDict() {
  const existing = globalThis[DICT_KEY]
  if (existing !== undefined) return existing
  const dict = { names: ['<unknown>'], ids: new Map([['<unknown>', 0]]) }
  globalThis[DICT_KEY] = dict
  return dict
}

function typeIdOf(name, dict = typeDict()) {
  const known = dict.ids.get(name)
  if (known !== undefined) return known
  const id = dict.names.length
  if (id > 65535) {
    PACKED_STATS.typeDictOverflow = (PACKED_STATS.typeDictOverflow ?? 0) + 1
    return 0
  }
  dict.names.push(name)
  dict.ids.set(name, id)
  return id
}

function typeNameOf(id, dict = typeDict()) {
  return dict.names[id] ?? '<unknown>'
}

// ==================== 形状常量 ====================

const ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
}

const KIND_BY_TYPE = {
  'system/message': 'system-prompt',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'model',
  'tool/result': 'tool',
}

/**
 * 骨架能**忠实**表达 `data` 的类型（其余一律保真身，**不许造 `{}`**）。
 *
 * - 消息类（`ROLE_BY_TYPE`）：`{id,role,source,content:[]}`，`assistant` 另加
 *   `turn/step/stream`，`tool/result` 另加 `source.callId` **且** `toolCallId`（宿主
 *   `assertMessageEventShape` 要求两者相等，见 `HOST-CONTRACT.md` #26）；
 * - `turn/start.data.{turn}`、`turn/end.data.{turn,reason.kind}`、
 *   `step/start|end.data.{turn,step}`：`data` **只有**数字标量，按列还原即逐键相等
 *   （宿主契约见 `HOST-CONTRACT.md` §377）。
 */
export const SHELLABLE_TYPES = new Set([
  ...Object.keys(ROLE_BY_TYPE),
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
])

const EMPTY_CONTENT = Object.freeze([])

/** 唯一原因码（一码一因；这些情况**不抛**，改为该条不壳化、保留真身）。 */
export const PACKED_CODE_SOURCE_KIND_UNKNOWN = 'SFP-PACKED-SOURCE-KIND-REAL'
export const PACKED_CODE_SOURCE_DICT_OVERFLOW = 'SFP-PACKED-SOURCE-DICT-OVERFLOW'
export const PACKED_CODE_SOURCE_MISSING = 'SFP-PACKED-SOURCE-MISSING'
/** `SHELLABLE_TYPES` 之外的事件类型：骨架没法忠实表达 `data` → 该条保真身（不造 `{}`）。 */
export const PACKED_CODE_UNSHELLABLE_TYPE = 'SFP-PACKED-TYPE-UNSHELLABLE'
/** `tool/result` 真身缺 `source.callId` / `toolCallId`：伪造成 `skeleton-<seq>` 会让 `tool/call` 关联失配。 */
export const PACKED_CODE_TOOL_CALLID_MISSING = 'SFP-PACKED-TOOLCALLID-MISSING'
/**
 * 真身 `turn/end` 缺可还原的 `reason.kind`：**不许壳化**（宿主折叠投影裸读
 * `event.data.reason.kind`，缺键即 `TypeError`），该条强制真身 + 计数 + 本唯一码。
 */
export const PACKED_CODE_TURNEND_REASON_MISSING = 'SFP-PACKED-TURNEND-REASON-MISSING'
/**
 * 契约表（`lib/shell-contract.js#checkShellContract`）判定该壳不合格：**不返回该壳**
 * （返回 `undefined`，由调用方按需取真身），计数 + 本唯一码，文案带 `type`/`missing`。
 */
export const PACKED_CODE_CONTRACT_REJECT = 'SFP-PACKED-CONTRACT-REJECT'
/**
 * 契约壳出厂自检**失败**（2026-12-10 不变量："禁止回退"）：打了本码就**不许回退真身** ——
 * `shellAt` 返回 `undefined`，调用方必须把该条当"无壳"处理；绝不允许把合成区降级成真身。
 * 文案带 `type` / `seq` / `missing=`，见 `acceptShell`。
 */
export const PACKED_CODE_CONTRACT_FAIL = 'SFP-PACKED-CONTRACT-FAIL'
/** 故意不判（UNJUDGED_TYPES）：不壳化、保真身；与通用 CONTRACT-FAIL 分码，避免噪声误判为契约破坏。 */
export const PACKED_CODE_CONTRACT_UNJUDGED = 'SFP-PACKED-CONTRACT-UNJUDGED'
/**
 * 契约壳的 REQUIRED 路径**填不满**（列里取不到）→ 不返回该壳（`undefined`，回退真身）。
 * 与 `SFP-PACKED-CONTRACT-REJECT`（出厂后 `checkShellContract` 判不合格）区分：这是**构造前**。
 */
export const PACKED_CODE_CONTRACT_MISSING = 'SFP-PACKED-CONTRACT-MISSING'
/**
 * 消息类壳**取不到真 `message.id`**（三种候选来源都为空）→ 不返回该壳（回退真身）。
 * 文案带 `tried=data.id:?/message.id:?/event.id:?`，比"静默拒绝"可诊断。
 */
export const PACKED_CODE_MSGID_MISSING = 'SFP-PACKED-MSGID-MISSING'
/**
 * **边界只许变小**（2026-12-10，Bug A）：`syncBoundary(next)` 发现 `next > this.boundary`
 * → 抛本码。放大边界会把"真身区"重新划进合成区（等于允许裁剪真实数据），必须响亮拒绝。
 */
export const PACKED_CODE_BOUNDARY_GROW = 'SFP-BOUNDARY-GROW-REJECTED'
/**
 * `store.boundary` 与调用方的 live `record.prefixLength` **不同步**（Bug A）。
 * 文案带 `store=… record=…`；不同步期间 `[min, max)` 会被判成错误区间 → 报警并计数。
 */
export const PACKED_CODE_BOUNDARY_DESYNC = 'SFP-BOUNDARY-DESYNC'
/**
 * `syncBoundary(next, tailEvents)` 传入的尾部数组**与边界不对齐**（2026-12-10，Finding 4）。
 *
 * `materialize` 用 `tail[seq - this.boundary]` 索引；边界缩小后若 `tailEvents[0].seq !== next`
 * （或传了空数组但调用方以为有真身），整段索引会平移 → 返回错事件/undefined。
 * 文案带 `expect=… got=…`；调用方必须传**从新边界开始**的尾部数组（空数组合法）。
 */
export const PACKED_CODE_BOUNDARY_TAIL_MISALIGNED = 'SFP-BOUNDARY-TAIL-MISALIGNED'
/** 壳里出现 payload 字段（红线 1）：**不返回该壳** + 计数 + 本唯一码（文案带命中路径）。 */
export const PACKED_CODE_PAYLOAD_IN_SHELL = 'SFP-PACKED-PAYLOAD-IN-SHELL'
/**
 * `store.totalLength` 与调用方（容器 `size()`）的总数**不同步**（C-R8-3）。
 *
 * `totalLength = boundary + tail.length` 与 `compact-container.size() = prefixEnd + tail.length`
 * 是两个独立总数；只比 `boundary` 兜不住尾部数组被换/被裁的偏移 → 文案带
 * `store=… expect=… got=…`。
 */
export const PACKED_CODE_BOUNDARY_TOTAL_DESYNC = 'SFP-BOUNDARY-TOTAL-DESYNC'
/**
 * 位图里有该 seq、但 `restoreShellMarker` **没能把标记补回去**（对象冻结/代理等）。
 * 这是"识别失败"的响亮信号：调用方必须把该条当壳处理（宁可多回补一次），不许当真身。
 */
export const PACKED_CODE_SHELL_MARKER_MISSED = 'SFP-PACKED-SHELL-MARKER-MISSED'
/**
 * 位图不可用（跨会话复制/冷启动，`shellMarkerSeqs` 为空）时，调用方按 `conservative`
 * 模式**保守判壳**：把传进来的事件一律补上壳标记 + 记本码（宁可多回补一次）。
 */
export const PACKED_CODE_SHELL_MARKER_CONSERVATIVE = 'SFP-PACKED-SHELL-MARKER-CONSERVATIVE'
/**
 * **尾部来源与边界不一致**（C-R9-2）：`attachContainer` 之后 store 每次现取容器的
 * `tailEvents`；若 `tailEvents[0].seq !== store.boundary`，`materialize` 的
 * `tail[seq - boundary]` 会整体偏移 → 返回错事件/undefined。文案带
 * `expect=… got=… len=…`（按 boundary 去重，不刷屏）。
 */
export const PACKED_CODE_TAIL_SOURCE_MISMATCH = 'SFP-TAIL-SOURCE-MISMATCH'
/** provider/model 字典每边的上限（12 bit 槽位，超出不抛、改为保留真身）。 */
export const PACKED_SOURCE_DICT_LIMIT = 4096
/** kind 字典里「无显式 kind」的保留索引（`source.kind` 列 1 B，0 号不能给真实 kind）。 */
const KIND_ID_NONE = 0
/** `sourceIds` 只有 1 B：0 号保留，所以同一个 build 内真实 kind 上限 = 255。 */
export const PACKED_SOURCE_KIND_LIMIT = 255
/** `sourcePairs` 里 provider / model 各占的位数（12 + 12 = 24 bit，装得进 Uint32）。 */
const SOURCE_PAIR_BITS = 12
const SOURCE_PAIR_MASK = (1 << SOURCE_PAIR_BITS) - 1

/**
 * 模块级计数/原因码出口（`packedShellStats()` 读它；每类一个计数，**不静默**）。
 *
 * 计数是**进程内累计**的（跨 build 累加，方便诊断「到底发生过没」）；诊断单次 build
 * 时对比前后快照即可。`unknownReasonKinds` / `turnEndMissingReason` 就是原来那个
 * **无读取方**的实例计数器（`ShellSidecar#unknownReasonKinds`）：现在两边都能读。
 */
/**
 * **CV-02（2026-12-14）：尾部窗口接受"类数组"，不再强制真数组。**
 *
 * 旧判据 `Array.isArray(tailEvents)` 会把 `seq-view` 的惰性视图置 `null` →
 * `materialize(seq >= boundary)` 退化成逐条 `SHELL-NEEDS-FETCH` 读盘（性能倒退）。
 *
 * 现在只要求**可按下标取值 + 有合法 length**：真数组与惰性视图都接受。
 * 本模块对 tail 的**全部**用法都只是 `tail[i]` / `tail.length` / `tail[0]?.seq`，
 * 所以视图完全够用；**不依赖** `map/slice/concat` 等数组方法。
 *
 * @param {unknown} value - 候选 tail。
 * @returns {boolean} 是否是可用的类数组。
 */
/**
 * **可失败断言**：若 `tail` 是**真数组**且长度等于整段尾巴（`total - boundary`），
 * 说明有人在内存里物化了全长度 tail（红线 1 违规）→ 计数 + 唯一码。
 *
 * @param {unknown} tail - 收到的 tail。
 * @param {number} expectedTotal - **整段日志长度**（`total`，不是 tail 自身长度）。
 * @param {string} site - 调用点。
 * @returns {void}
 */
function noteTailFullArray(tail, expectedTotal, site) {
  // ## 修正（2026-12-14，lead 复审）：**没有"整段尾巴长度"就绝不静默**
  //
  // 旧实现 `expectedLength <= 0 → return`：`fromEvents` 时 `boundary === length` ⇒ 期望恒 0
  // ⇒ **永不触发**；而 `syncBoundary` 传的是 `tailEvents.length` 自身 ⇒ `:379` 恒假
  // ⇒ **恒触发**。两者都不是可失败断言。
  //
  // 现在：期望长度不可用 → 打 `SFP-TAIL-ASSERT-SKIPPED` 并计 `tailAssertSkipped`（**不静默**）；
  // 期望长度可用 → 严格按"真数组 且 长度 === 整段尾巴"判定。
  if (Array.isArray(tail) !== true) return
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0) {
    PACKED_STATS.tailAssertSkipped += 1
    packedNote('SFP-TAIL-ASSERT-SKIPPED', '', -1, site, 'reason=no-expected-length len=' + String(tail.length))
    return
  }
  // 整段尾巴长度为 0（`[boundary, total)` 为空）⇒ 唯一可能的"全长度真数组"就是空数组，
  // 不构成红线违规，也**不是**断言失效（不计数、不掷）。
  if (expectedTotal === 0) return
  // ## R5-C1 修正（2026-12-14）：比较对象是**整段日志长度**，不是 tail 自身长度。
  // 旧实现传 `total - boundary`（= tail.length）→ 恒等 → 每次 build 都误报。
  // 现在只有「tail 数组装下了整段日志」（`tail.length === total`，即 boundary=0 的整段真数组）
  // 才计数；正常窗口化 tail 恒小于 total → 不触发。
  if (tail.length !== expectedTotal) return
  PACKED_STATS.tailFullArrays += 1
  packedNote(
    'SFP-TAIL-FULL-ARRAY',
    '',
    expectedTotal,
    site,
    'len=' + tail.length,
  )
}

function isArrayLikeTail(value) {
  return value !== null && typeof value === 'object'
    && typeof value.length === 'number' && Number.isSafeInteger(value.length) && value.length >= 0
}

const PACKED_STATS = {
  /** CV-02：`tailEvents` 以**类数组/惰性视图**形式被接受的次数（不再是"必须真数组"）。 */
  tailViewAccepted: 0,
  /** CV-02：`tailEvents` 以**真数组**形式被接受的次数（行为与改前一致）。 */
  tailArrayAccepted: 0,
  /**
   * **可失败断言**（2026-12-14）：收到「**全长度真数组**」tail 的次数。
   *
   * 与 `tailArrayAccepted` 的区别：后者只说明"是数组"，本条只在**数组长度正好等于
   * `total - boundary`**（即整段尾巴被物化成真数组，违反红线 1）时 +1，并打
   * `SFP-TAIL-FULL-ARRAY`。**这个计数是真会非零的** —— 只要有人传全长度真数组就 +1，
   * 不是恒 0 的自证。正常路径（惰性视图）让它保持 0。
   */
  tailFullArrays: 0,
  /**
   * 断言**无法判定**的次数（拿不到"整段尾巴长度"，或尾巴为空）。
   *
   * 与 `tailFullArrays` 互补：前者=违规计数（可非零），后者=断言失效计数（**必须为 0**；
   * 非 0 说明某个调用点没把 `expectedTailLength` 传进来）。
   */
  tailAssertSkipped: 0,
  sourceKindOverflow: 0,
  sourceDictOverflow: 0,
  sourceMissing: 0,
  /** 表外/不可忠实壳化的类型（保真身）条数。 */
  skeletonUnfaithful: 0,
  /** `tool/result` 缺真 `callId`（保真身）条数。 */
  toolCallIdMissing: 0,
  /** `materialize` 时 `turn/end` 没有 `reason.kind` 的次数（**禁止默认 completed**）。 */
  unknownReasonKinds: 0,
  /** `fromEvents` 时 `turn/end` 真身缺 `reason.kind` 的条数（建列口径）。 */
  turnEndMissingReason: 0,
  /** 尾部窗口常驻真身条数（**最近一次 build 汇报**；尾部由调用方数组持有）。 */
  payloadResident: 0,
  /** 累计：前缀物化集合里**不在内存**的条数（每条 sidecar 的 `payloadSeqs.size` 之和）。 */
  payloadEvicted: 0,
  /** 累计：前缀真身被请求的次数（`materialize`/`materializeFrom` 命中 → 需按需取数）。 */
  payloadFetchNeeded: 0,
  /** 累计：经 `materializeFrom(seq, readFn)` **成功取回**的前缀真身次数。 */
  payloadFetched: 0,
  /** 累计：契约表自检（`checkShellContract`）判不合格、因此**没返回该壳**的次数。 */
  shellContractRejected: 0,
  /** 累计：红线 1 自检（`assertNoPayload`）命中、因此**没返回该壳**的次数。 */
  payloadInShellHits: 0,
  /** 累计：`shellAt` 产出的壳数（与 `snapshotPrefixShells*` 一起可见）。 */
  shellAtShells: 0,
  /** 累计：`shellAt` 拒绝/未给壳的条数。 */
  shellAtSkipped: 0,
  /** 累计：`markColumnsStale(...)` 被调用的次数（列已过期，壳一律不给）。 */
  columnsStaleMarks: 0,
  /** 累计：`materialize` 因列过期改走 needsFetch（回退真身）的次数。 */
  materializeStaleSkipped: 0,
  /** 累计：per-sidecar 类型字典超 65535 种、typeId 回退 0 的次数。 */
  typeDictOverflow: 0,
  /** 累计：消息类壳**带真 `message.id`** 出厂的条数（裁定 1A）。 */
  shellsWithRealId: 0,
  /** 累计：消息类壳**因缺真 id 回退真身**的条数（裁定 1A）。 */
  shellsMissingId: 0,
  /** 累计：契约壳**填满 REQUIRED 路径**并出厂的条数。 */
  contractShellsFilled: 0,
  /** 累计：契约壳因 **REQUIRED 路径取不到**而回退真身（返回 undefined）的条数。 */
  contractShellsRejected: 0,
  /** 累计：UNJUDGED_TYPES 故意不判 → 不壳化、保真身的条数（独立码，不混 CONTRACT-FAIL）。 */
  unjudgedShellsRejected: 0,
  /** 累计：`store.boundary` 与 `record.prefixLength` 失配（`assertBoundaryConsistent`）的次数。 */
  boundaryDesyncs: 0,
  /** 累计：边界**放大**被拒（`syncBoundary` 抛 `SFP-BOUNDARY-GROW-REJECTED`）的次数。 */
  boundaryGrowRejected: 0,
  /** 累计：`totalLength` 与容器 `size()` 不同步（`SFP-BOUNDARY-TOTAL-DESYNC`）的次数。 */
  boundaryTotalDesyncs: 0,
  /** 累计：壳标记从 `shellMarkerSeqs` 位图**成功恢复**的次数（C-R8-1）。 */
  shellMarkerRestored: 0,
  /** 累计：位图不可用时按 `conservative` **保守判壳**的次数（`SFP-PACKED-SHELL-MARKER-CONSERVATIVE`）。 */
  shellMarkerConservative: 0,
  /** 累计：位图里有该 seq、但恢复失败（对象冻结等）的次数（C-R8-1）。 */
  shellMarkerRestoreMissed: 0,
  /** 累计：`tailEventsOf`() 从 tail source **现取**容器的次数（C-R9-2）。 */
  tailSourceReads: 0,
  /** 累计：tail source 首条 seq 与 store.boundary 不一致的次数（按 boundary 去重）。 */
  tailSourceMismatches: 0,
  /** 累计：`syncBoundary(tailEvents)` 的尾部数组**未对齐**（`tailEvents[0].seq !== boundary`）的次数。 */
  boundaryTailMisaligned: 0,
  /** 累计：壳标记从 `shellMarkerSeqs` 位图**恢复**的次数（中间方案，替代 `data.__sfpShell` 跨克隆）。 */
  shellMarkerFromColumn: 0,
  /** 累计：白名单工具的 `arguments` **保留**（进列）的条数。 */
  argsKept: 0,
  /** 累计：白名单工具 `arguments` 超 `ARGS_KEEP_LIMIT` 而被**截断**的条数（= 子集 of argsKept）。 */
  argsTruncated: 0,
  /** 累计：白名单工具 `arguments` 序列化后长度超限的条数（含被截断的那些；= argsTruncated）。 */
  argsOversize: 0,
  /** 累计：**按类型**统计"取不到真 `message.id`"因而回退真身的条数（诊断用）。 */
  msgIdMissByType: {},
  builds: 0,
  /** 累计：`fromEvents` / `rebuildColumns` 收到**类数组/惰性视图**输入（不是真 Array）的次数。 */
  fromEventsViewInputs: 0,
  lastCodes: {},
  lastNotes: {},
}

/**
 * 记一条唯一码日志（计数 + 最近一次文案），**绝不抛**。
 *
 * 文案形如 ` CODE type=… seq=… at=lib/packed-shell.js:<函数名>`（**前导一个空格**）。
 *
 * ## 为什么不写 `[<SHIFT>]` 占位（裁定 C）
 *
 * 本 helper 用**同一个模板**给多个不同原因码拼消息（`code` 是入参），回填工具无法给同一
 * 模板填不同码：留着 `[<SHIFT>]` 会让 `--check` 报 `placeholder-unfilled`，且回填会把它
 * 错填成该 helper 锚点的那一个码（所有 code 都变成同一个错码）。因此这里**不写占位**；
 * 位移定位靠该 helper 的行尾 `//#FSP` 槽位。
 *
 * @param {string} code - 唯一原因码（`SFP-PACKED-*`）。
 * @param {string} type - 事件 `type`。
 * @param {number} seq - 事件 `seq`。
 * @param {string} at - 发生位置（`fromEvents` / `materialize` / `shellAt`）。
 * @param {string} [detail] - 追加诊断（如 `missing=a|b`；只有调用点显式传才写）。
 * @returns {string} 文案。
 */
function packedNote(code, type, seq, at, detail) {
  PACKED_STATS.lastCodes[code] = (PACKED_STATS.lastCodes[code] ?? 0) + 1
  const note = ` ${code} type=${String(type)} seq=${String(seq)} at=lib/packed-shell.js:${at}`
    + (detail === undefined ? '' : ` ${detail}`)
  PACKED_STATS.lastNotes[code] = note
  return note
}

/**
 * 读模块级统计（唯一码计数出口；不抛、不静默）。
 *
 * @returns {{
 *   sourceKindOverflow: number, sourceDictOverflow: number, sourceMissing: number,
 *   skeletonUnfaithful: number, toolCallIdMissing: number,
 *   unknownReasonKinds: number, turnEndMissingReason: number,
 *   payloadResident: number, payloadEvicted: number, payloadFetchNeeded: number, payloadFetched: number,
 *   shellContractRejected: number,
 *   builds: number, lastCodes: Record<string, number>, lastNotes: Record<string, string>,
 * }} 快照。
 */
export function packedShellStats() {
  return {
    sourceKindOverflow: PACKED_STATS.sourceKindOverflow,
    sourceDictOverflow: PACKED_STATS.sourceDictOverflow,
    sourceMissing: PACKED_STATS.sourceMissing,
    skeletonUnfaithful: PACKED_STATS.skeletonUnfaithful,
    toolCallIdMissing: PACKED_STATS.toolCallIdMissing,
    unknownReasonKinds: PACKED_STATS.unknownReasonKinds,
    turnEndMissingReason: PACKED_STATS.turnEndMissingReason,
    payloadResident: PACKED_STATS.payloadResident,
    payloadEvicted: PACKED_STATS.payloadEvicted,
    payloadFetchNeeded: PACKED_STATS.payloadFetchNeeded,
    payloadFetched: PACKED_STATS.payloadFetched,
    shellContractRejected: PACKED_STATS.shellContractRejected,
    payloadInShellHits: PACKED_STATS.payloadInShellHits,
    shellAtShells: PACKED_STATS.shellAtShells,
    shellAtSkipped: PACKED_STATS.shellAtSkipped,
    columnsStaleMarks: PACKED_STATS.columnsStaleMarks,
    materializeStaleSkipped: PACKED_STATS.materializeStaleSkipped,
    typeDictOverflow: PACKED_STATS.typeDictOverflow,
    shellsWithRealId: PACKED_STATS.shellsWithRealId,
    shellsMissingId: PACKED_STATS.shellsMissingId,
    contractShellsFilled: PACKED_STATS.contractShellsFilled,
    contractShellsRejected: PACKED_STATS.contractShellsRejected,
    unjudgedShellsRejected: PACKED_STATS.unjudgedShellsRejected,
    boundaryDesyncs: PACKED_STATS.boundaryDesyncs,
    boundaryGrowRejected: PACKED_STATS.boundaryGrowRejected,
    boundaryTotalDesyncs: PACKED_STATS.boundaryTotalDesyncs,
    shellMarkerRestored: PACKED_STATS.shellMarkerRestored,
    shellMarkerConservative: PACKED_STATS.shellMarkerConservative,
    shellMarkerRestoreMissed: PACKED_STATS.shellMarkerRestoreMissed,
    tailSourceReads: PACKED_STATS.tailSourceReads,
    tailSourceMismatches: PACKED_STATS.tailSourceMismatches,
    boundaryTailMisaligned: PACKED_STATS.boundaryTailMisaligned,
    shellMarkerFromColumn: PACKED_STATS.shellMarkerFromColumn,
    argsKept: PACKED_STATS.argsKept,
    argsTruncated: PACKED_STATS.argsTruncated,
    argsOversize: PACKED_STATS.argsOversize,
    msgIdMissByType: { ...PACKED_STATS.msgIdMissByType },
    builds: PACKED_STATS.builds,
    fromEventsViewInputs: PACKED_STATS.fromEventsViewInputs,
    lastCodes: { ...PACKED_STATS.lastCodes },
    lastNotes: { ...PACKED_STATS.lastNotes },
  }
}

// ==================== build 内字典（绝不挂 globalThis） ====================
//
// 三张字典**每次 `fromEvents` 新建**，随 sidecar 生命周期回收：
// - `kind` 字典：`source.kind` → 1B 索引（`sourceIds` 列）。0 号 = 无显式 kind，
//   所以真实 kind 最多 255 个；同一个 build 内超了就把**那一条**保真身（不抛、不映射 0 号）。
// - provider / model 字典：字符串 → 12 bit 索引，拼进 `sourcePairs`（24 bit）。每边上限 4096；
//   溢出同样只把那一条保真身（不抛）。
//
// 旧实现把 provider/model 字典挂在 `globalThis` 且上限 255，换过 255 个模型后
// **永久**打不开（`SFP-PACKED-SOURCE-DICT-FULL`）。字典只在 build 内有意义。

/**
 * 新建一个空的 kind 字典（0 号 = 空串 = 无显式 kind）。
 *
 * @returns {{ names: string[], ids: Map<string, number> }} 字典。
 */
function createKindDict() {
  return { names: [''], ids: new Map([['', KIND_ID_NONE]]) }
}

/**
 * 取/登记 `source.kind` 的 1B 索引。
 *
 * @param {{ names: string[], ids: Map<string, number> }} dict - 本 build 的 kind 字典。
 * @param {string} kind - 真实 `source.kind`（如 `runtime-context` / `compact-checkpoint`）。
 * @returns {number | undefined} 索引；本 build 已装不下（> 255 个不同 kind）时 `undefined`。
 */
function kindIdOf(dict, kind) {
  const known = dict.ids.get(kind)
  if (known !== undefined) return known
  const id = dict.names.length
  if (id > PACKED_SOURCE_KIND_LIMIT) return undefined
  dict.names.push(kind)
  dict.ids.set(kind, id)
  return id
}

/**
 * 新建一个空的 provider / model 字符串字典。
 *
 * **不预留 0 号**：provider/model 进来前已拒绝空串，所以 12 bit 的 0..4095 全部可用
 * （= `PACKED_SOURCE_DICT_LIMIT` 条，与文档口径一致）。
 *
 * @returns {{ names: string[], ids: Map<string, number> }} 字典。
 */
function createSourceStringDict() {
  return { names: [], ids: new Map() }
}

/**
 * 取/登记 provider / model 字符串的 12 bit 索引。
 *
 * @param {{ names: string[], ids: Map<string, number> }} dict - 本 build 的字典。
 * @param {string} value - provider / model 名。
 * @returns {number | undefined} 索引；本 build 已装不下（≥ 4096 个不同值）时 `undefined`。
 */
function sourceStringIdOf(dict, value) {
  const known = dict.ids.get(value)
  if (known !== undefined) return known
  const id = dict.names.length
  if (id >= PACKED_SOURCE_DICT_LIMIT) return undefined
  dict.names.push(value)
  dict.ids.set(value, id)
  return id
}



const OP_NONE = 0
const OP_APPEND = 1
const OP_REPLACE = 2

// ==================== 物化集合 ====================

/**
 * 计算必须真身的 seq 集合。
 *
 * 五类来源：尾部窗口、最终 surface 节点、构造期类型、tool/result replace 对、
 * 以及 surface 节点的 `sourceEventSeqs` 引用闭包（replace 链祖先）。
 *
 * **注意口径**：`user/message` 的 replace 跨度可以上万（实测 10,186），但宿主
 * 只对 `tool/result` 的 replace 做 `assertToolResultRewrite`（逐键比较被遮蔽节点），
 * 其余类型只校验 `sourceEventSeqs` 列表本身。所以 replace 对只把 `tool/result`
 * 的整段拉进集合；其它类型只补 `sourceEventSeqs` 里点名的祖先。
 *
 * @param {readonly object[]} events - 完整事件数组。
 * @param {object} options - 参数。
 * @param {readonly number[] | undefined} options.surfaceSeqs - 最终 surface 节点 seq。
 * @param {number} options.tailStart - 尾部窗口起点（含）。
 * @param {boolean} [options.includeAncestors] - 是否把**全部** `sourceEventSeqs`
 *   祖先拉进集合（用户规格 ② 的字面实现）。默认 `false`：宿主**只对
 *   `tool/result` 的 replace 做逐键比较**（`assertToolResultRewrite`），其它类型的
 *   `sourceEventSeqs` 只校验列表自身（长度/去重/全部早于当前 seq），不读被引用事件。
 *   实测 c6fe563f：字面实现让集合从 ≈1,700 涨到 **42,405**（正文旁路 130 MB+），
 *   等于把内存收益吃掉。保留开关只为复现规格、不是默认行为。
 * @returns {Set<number>} 物化集合。
 */
export function materializedSetOf(events, { surfaceSeqs, tailStart, includeAncestors }) {
  const total = events.length
  const set = new Set()
  const add = (seq) => {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq >= total) return false
    set.add(seq)
    return true
  }
  const tail = typeof tailStart === 'number' && tailStart > 0 ? tailStart : total
  for (let seq = tail; seq < total; seq += 1) add(seq)
  if (Array.isArray(surfaceSeqs)) for (const seq of surfaceSeqs) add(seq)
  for (let seq = 0; seq < total; seq += 1) {
    const type = events[seq]?.type
    if (typeof type === 'string' && CONSTRUCT_TYPES.has(type)) add(seq)
  }
  // tool/result replace 对：整段被遮蔽节点（宿主逐键比较）。
  for (let seq = 0; seq < total; seq += 1) {
    if (events[seq]?.type !== 'tool/result') continue
    const op = events[seq]?.surfaceOp
    if (op === null || typeof op !== 'object' || Array.isArray(op) || op.op !== 'replace') continue
    add(seq)
    if (typeof op.startSeq !== 'number' || typeof op.endSeq !== 'number') continue
    const start = Math.max(0, Math.ceil(op.startSeq))
    const end = Math.min(total - 1, Math.floor(op.endSeq))
    for (let shadowed = start; shadowed <= end; shadowed += 1) add(shadowed)
  }
  // 引用闭包：只从集合内事件出发（replace 链祖先）。默认关（理由见 JSDoc）。
  if (includeAncestors !== true) return set
  let pending = [...set]
  const seen = new Set(pending)
  while (pending.length > 0) {
    const next = []
    for (const seq of pending) {
      const event = events[seq]
      if (event === null || typeof event !== 'object') continue
      if (!Array.isArray(event.sourceEventSeqs)) continue
      for (const source of event.sourceEventSeqs) {
        if (typeof source !== 'number' || seen.has(source)) continue
        seen.add(source)
        if (add(source)) next.push(source)
      }
    }
    pending = next
  }
  return set
}

// ==================== 骨架事件 ====================

/**
 * 冻结壳的 `data`。**绝不写任何自有标记键**（P0 修复：`__sfpShell` 全量撤销）。
 *
 * ## 为什么不再写 `data.__sfpShell`（与 `shell-sidecar` 的 S-2 同族）
 *
 * 早先这里对**非 `image/offload`** 的壳无条件 `data.__sfpShell = true`，自称「跨克隆识别」。
 * 该键是真身**永不会带**的字段，于是 `shell-shape.js:452` 的 `shellEvidenceOf` 把它判成
 * 强证据 `shell-marker` —— 一个「自带强证据、却冒充真身」的壳。用户已定案该键全量撤销
 * （`packed-shell.js:850` 的 `SHELL_MARKER` 注释：「任何代码都不许再把它写到事件对象上」），
 * `lib/shell-sidecar.js` 的 `prefixShell` 已在上一轮改成共享 WeakSet。这里补上剩余的这半边。
 *
 * ## 标记去哪里了（**不要**以为不写键就等于没标记）
 *
 * 「这条是本进程合成的壳」的事实改由**两条非自有键的旁路**承担，且都已就位：
 *   - `SHELL_MARKS`（`Symbol.for('dsh.sessionFirstpaint.packedShellMarks')` 的 WeakSet，
 *     与 `shell-sidecar` / `windowed-log` 共享**同一个**单例）；`isShellMarked()` 判定；
 *   - 本 sidecar 的 `shellMarkerSeqs` 位图（`applyShellMarker`/`restoreShellMarker`），
 *     跨克隆/冷启动仍可恢复。
 *
 * 所有出厂路径都已登记：`acceptShell`（:2743 `applyShellMarker`）是**唯一**的正规出口
 * （`contractShellOf` 的结果也经 `shellAtUncounted:2815` 进 `acceptShell`），
 * `materialize` 出口再有 `restoreShellMarker` 兜底（:2123）。所以删掉自有键**不丢识别能力**。
 *
 * ## 保留了 `image/offload` 的专用约束
 *
 * 宿主 `dsh-compaction-image-offload/lib/types/projection.js:16` 要求
 * `Object.keys(data).length === 1`，所以 `image/offload` 的 `data` **只能是 `{targets}`**。
 * 现在这条约束对所有类型**自动成立**（不再往 data 加键），`assertNoPayload`（:960）
 * 仍对该类型做「恰一键 + 结构目标」的额外校验，作为**执行机制**保留。
 *
 * **区间不变量**（2026-12-10）：冻结只允许发生在前缀区（`seq < boundary`）。`surface` 及之后
 * 必须是真实数据 → 这里**抛错**（不是回退、不是静默）：真出现即违反"禁止回退/禁止合成"。
 *
 * @param {object} data - 已组装好的 data（**不再被就地加键**，只做冻结）。
 * @param {string} type - 事件类型（仅用于 `image/offload` 断言的可读性，不再决定加键）。
 * @param {number} seq - 壳的 seq。
 * @param {number} boundary - 前缀长度（= min(final surface seq)）。
 * @returns {object} 冻结后的 data。
 */
function freezeShellData(data, type, seq, boundary) {
  if (shellRegionOf(seq, boundary) !== 'prefix') {
    throw new Error(`session-firstpaint: refusing to synthesize shell data at seq ${seq} (boundary ${boundary}); surface region must stay real`) //#FSP:095F6
  }
  // ## 不再写 `__sfpShell`（P0）：壳标记一律走 SHELL_MARKS WeakSet + shellMarkerSeqs 位图。
  // `image/offload` 的「data 恰一键」约束由 `assertNoPayload` 继续执行（现在是天然成立）。
  void type
  return Object.freeze(data)
}

/**
 * 从列值构造形状合法的骨架事件（纯函数，不读正文、**绝不抛**）。
 *
 * @param {object} columns - 列值。
 * @param {string} columns.kindName - 本 build 字典还原出的**真实** `source.kind`（`''` = 无显式 kind）。
 * @param {(kind: string) => object} columns.sourceOfKind - 取缓存的 `{ kind }` source 对象。
 * @param {string | undefined} columns.callId - `tool/result` 的**真实** `source.callId`（列里存的）。
 * @returns {object | undefined} 骨架事件；类型不可忠实壳化时 `undefined`（不可达，见函数尾）。
 */
function skeletonEventOf({
  type, seq, time, turn, step, kindName, sourceOfKind, provider, model, callId, messageId, reasonKind, opKind, replace, sourceEventSeqs, ignorable,
  reasonErrorCode, reasonErrorMessage, usage, sourceExtras, boundary,
  requireKind = false,
}) {
  // ## 区间不变量（2026-12-10）：合成只允许发生在前缀区（`seq < boundary`）。
  // surface 及之后一律不造壳（返回 `undefined`，由调用方给真实数据），杜绝"运行中把
  // 合成区/真身区搞混"。
  if (shellRegionOf(seq, boundary) !== 'prefix') return undefined
  const event = { type, seq, time }
  if (opKind === OP_APPEND) event.surfaceOp = 'append'
  else if (opKind === OP_REPLACE) event.surfaceOp = { op: 'replace', startSeq: replace.startSeq, endSeq: replace.endSeq }
  if (sourceEventSeqs !== undefined) event.sourceEventSeqs = sourceEventSeqs
  if (ignorable === true) event.ignorable = true
  const role = ROLE_BY_TYPE[type]
  if (role !== undefined) {
    // **裁定 1A**：壳必须保留**真 `message.id`**（`skeleton-<seq>` 会打断 message-feedback
    // 定位与 developer↔toolHistory 配对）。真身没给 id → 不壳化（由调用方回退真身）。
    if (typeof messageId !== 'string' || messageId === '') return undefined
    const id = messageId
    // **一律用本 build 字典还原出的真实 kind**（不许按 type 硬编码：`compact-checkpoint`
    // 曾被伪造成 `user`）。**红线 4**：不许用 `KIND_BY_TYPE` 兜底编造 `source.kind` ——
    // 缺 kind 就不壳化（`requireKind` 时返回 `undefined`，由调用方按需取真身）。
    if (requireKind === true && kindName === '') return undefined
    const kind = kindName
    let source
    if (type === 'tool/result') {
      // 宿主 `assertMessageEventShape`：`source.kind === 'tool'` 且 `source.callId` 必须存在、
      // 并与 `message.toolCallId` **相等**（不等 → `mismatched tool call ids`）。
      // `callId` 来自真身列；缺了**不造 `skeleton-<seq>`**（会把 `tool/call` 关联搞错）：
      // 省略这两个键，由调用方记唯一码 `SFP-PACKED-TOOLCALLID-MISSING`。
      source = typeof callId === 'string' && callId !== ''
        ? Object.freeze({ kind: 'tool', callId })
        : Object.freeze({ kind: 'tool' })
    } else if (type === 'assistant/message') {
      // assistant 的 source 必须带**真身**的 provider/model（宿主 `message must have model
      // source` / `dsh-llm:forAdapter`）。缺值时**不造值、不抛**：省略这两个键，由调用方
      // 记唯一码 `SFP-PACKED-SOURCE-MISSING`（`fromEvents` 已把这类事件强制真身，正常不可达）。
      source = typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
        ? Object.freeze({ kind, provider, model })
        : Object.freeze({ kind })
    } else if (type === 'user/message' && sourceExtras !== undefined) {
      // P0：`user/message.data.source` 的标量（`rpcId`/`goalId`/`form`/…）+ `entries` 数组
      // 折在列里；`kind` 仍取自 kind 列（真实值）。只搬结构化字段，正文一律不进壳。
      source = Object.freeze({ kind, ...sourceExtras })
    } else source = sourceOfKind(kind)
    const message = { id, role, source, content: EMPTY_CONTENT }
    if (type === 'assistant/message') {
      // 缺 turn/step 时**不许填 0**：0 是真值（会与真实 turn 0 冲突）。
      // 宿主 `assertAssistantSettlementShape` 只在 seed 构造期校验；壳是构造后的
      // 物化产物，缺字段就**不写该键**，由读侧（写前失败闭锁）承担。
      if (typeof turn === 'number') message.turn = turn
      if (typeof step === 'number') message.step = step
      message.stream = EMPTY_CONTENT
    }
    if (type === 'tool/result') {
      // `toolCallId === source.callId`（宿主 #26）；缺真 callId 时两个键都不写。
      if (typeof callId === 'string' && callId !== '') message.toolCallId = callId
    }
    if (type === 'user/message') {
      event.data = freezeShellData({ id, role, source, content: EMPTY_CONTENT }, type, seq, boundary)
      return event
    }
    const data = { message }
    if (type === 'assistant/message') {
      // ## 区间口径（2026-12-10 不变量）：下面这些裁剪（`stream=[]`、`usage` 只保列里的标量、
      // `content=[]`）**只允许发生在前缀区**（`seq < boundary`）。`surface` 及之后根本不会走到
      // 这里（`skeletonEventOf` 顶部区间闸门 + `shellAt` 只服务前缀），所以真身区字段永不被裁剪。
      data.stream = EMPTY_CONTENT
      if (typeof turn === 'number') data.turn = turn
      if (typeof step === 'number') data.step = step
      // P0：`data.usage` 是 token totals 的唯一来源（真机 158M → 0）。列里折的是**标量对象**，
      // 逐键与真身一致；没有 usage 的真身则保持缺失（**不造 0**）。
      if (usage !== undefined) data.usage = usage
    }
    if (type === 'tool/result') {
      // 宿主 `ToolCallRecovery` 用 `tool/result.data.{turn,step}` 与 `tool/call` 配对
      //（`entry.turn === event.data.turn && entry.step === event.data.step`）：只写**真身有**的值。
      if (typeof turn === 'number') data.turn = turn
      if (typeof step === 'number') data.step = step
    }
    event.data = freezeShellData(data, type, seq, boundary)
    return event
  }
  if (type === 'turn/end') {
    // `turn/end.data = {turn, reason:{kind, error?:{code,message}}}`（`HOST-CONTRACT.md` §377）。
    // `reason` 在宿主 schema 里**必填**（折叠投影裸读 `event.data.reason.kind`），所以这里
    // **无条件写 `reason`**；缺 `reason.kind` 的真身**绝不会**走到本分支——`materialize`
    // 已前置 fail-closed（并把该条强制真身），见 `PACKED_CODE_TURNEND_REASON_MISSING`。
    //
    // P0（客户端 `turn-error.ts:55 endFailure(event.data.reason)` 按 `reason.kind` 分支、
    // 按 `reason.error.code/message` 显示失败原因）：`error.code`/`error.message` 是标量，
    // 折在 extras 里并在此重建。**其余 reason 字段仍缺失**（如 `reason.reason`、`status`
    // ——它们不是标量或客户端不读；缺了只会让该条 `checkShellContract` 判不合格而回退真身）。
    const data = {}
    if (typeof turn === 'number') data.turn = turn
    const reason = { kind: reasonKind }
    if (typeof reasonErrorCode === 'string' && reasonErrorCode !== '') {
      const error = { code: reasonErrorCode }
      if (typeof reasonErrorMessage === 'string') error.message = reasonErrorMessage
      reason.error = Object.freeze(error)
    }
    data.reason = Object.freeze(reason)
    event.data = freezeShellData(data, type, seq, boundary)
    return event
  }
  if (type === 'turn/start' || type === 'step/start' || type === 'step/end') {
    // `data` 只有数字标量（`turn/start.{turn}`、`step/start|end.{turn,step}`）：逐键相等。
    const data = {}
    if (typeof turn === 'number') data.turn = turn
    if (typeof step === 'number') data.step = step
    event.data = freezeShellData(data, type, seq, boundary)
    return event
  }
  // 不可达：`materialize` 已按 `SHELLABLE_TYPES` 前置拦截，`fromEvents` 把其余类型全部
  // 强制真身。这里**绝不造 `{}`**（旧实现就是这条兜底把 `job/settled` 清成了 `{}`）。
  return undefined
}

// ==================== 旁路 ====================

/**
 * 事件序列输入的长度（**真数组与类数组/惰性视图都接受**）。
 *
 * 红线 1（2026-12-14）：调用点不得为了喂给本模块先 `log.slice(0, boundary)` 复制整个
 * 前缀。这里只要求 `length` 是安全非负整数 + 通过下标取值（`events[seq]`），
 * 因此 `lib/seq-view.js` 的惰性视图、代理视图、真数组都能直接传入。
 * 本函数**不复制、不展开、不 Array.from**，只做 O(1) 校验。
 *
 * @param {unknown} events - 事件序列（`readonly object[]` 或 `{ length, [index] }`）。
 * @param {string} where - 抛错时的定位（函数名）。
 * @returns {number} 序列长度。
 * @throws {TypeError} 不是数组/类数组，或 `length` 不是安全非负整数。
 */
function eventSequenceLengthOf(events, where) {
  if (events === null || typeof events !== 'object') {
    throw new TypeError(`${where}: expected an event sequence (array or array-like view with a safe integer length), got ${events === null ? 'null' : typeof events}`) //#FSP:0BAEF
  }
  const length = events.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new TypeError(`${where}: event sequence length must be a non-negative safe integer, got ${String(length)}`) //#FSP:0BBFB
  }
  return length
}

/** 骨架 LRU 默认容量（`surface.js:609` 的 `===` 同一性判定用）。 */
export const DEFAULT_SHELL_LRU = 2000

const NO_TURN = 0xffff
const NO_STEP = 0xff

/** 共享的冻结空 `data`（契约表里「无必读路径」的壳用 `{}`，宿主零读点）。 */
const EMPTY_FROZEN_DATA = Object.freeze({})

/** 壳里**绝对不允许**出现的 payload 键（红线 1；`assertNoPayload` 的执行依据）。
 *  注：`arguments` **不在**这里——P0 裁定它必须是**字符串**（客户端 `argsRaw: string`），
 *  由 `assertNoPayload` 单独按"只允许 string"校验，绝不允许它是对象/数组。
 *  注：`targets` **不在**这里（2026-12-10 中间方案）：`image/offload` 恢复壳化，宿主
 *  `dsh-compaction-image-offload/lib/types/projection.js:16` 只要求 `data` 恰一个键 →
 *  壳的 `data` 只放 `targets`（结构数组），**壳标记不进 data**（走 `SHELL_MARKER` 旁路 +
 *  `shellMarkerSeqs` 位图）。历史：曾因该宿主校验整类回退为真身，已撤销。 */
const FORBIDDEN_SHELL_KEYS = Object.freeze([
  'header', 'persona', 'todos', 'inserted', 'shadowedSeqs',
])

/** 只能是**空数组**的键（正文 / 流）。 */
const EMPTY_ONLY_SHELL_KEYS = Object.freeze(['content', 'stream'])

/**
 * 壳标记的**旁路键**（历史名保留；**不再挂在事件对象上**，详见 {@link SHELL_MARKS}）。
 *
 * ## 2026-12-12（issue #10.1）：自有 Symbol 键把 fork 100% 炸掉
 *
 * 早先 `applyShellMarker` 直接 `event[SHELL_MARKER] = true`。宿主
 * `snapshotJsonValue` 要求 `Reflect.ownKeys(value)` **全是可枚举字符串键**
 * （`dsh-util-values:670 enumerableStringKeys`），遇到任何自有 Symbol 键直接
 * 返回 `undefined`：
 *
 *     Session.create(id, seed, …)
 *       -> Error: seed event at index N is not losslessly JSON-serializable
 *
 * 而 `store.fork()` 的 seed 恰恰是 `snapshotEvents()` —— 默认配置
 * （`enabled:false, packedShell:true`）下前缀全是壳、每条都带这个 Symbol，
 * 于是 **fork 必崩**。`lib/slim-events.js` 的 `SKELETONS` 早就踩过同一个坑并改用
 * `WeakSet`（见其 `markSkeleton` 注释），这里只是把同一条结论落到 packed 侧。
 *
 * 现在标记放在**进程内 `WeakSet`**（`SHELL_MARKS`）：语义等价（「本进程内这条是壳」）、
 * `Reflect.ownKeys` / 序列化 / 深拷贝**都看不见**，交给 `Session.create` 的壳干净得像真身。
 * 跨克隆恢复仍由 sidecar 的 `shellMarkerSeqs` 位图负责（壳对象本来也不是真身，
 * 克隆壳的唯一出处是容器自己的 `materialize`/`restoreShellMarker`）。
 *
 * 本常量只作文档/外部识别用，**任何代码都不许再把它写到事件对象上**。
 */
export const SHELL_MARKER = Symbol.for('dsh.sessionFirstpaint.shellMarker')

/**
 * 「这条对象是壳」的事实集（`WeakSet`，热重载安全）。
 *
 * 与 `lib/slim-events.js` 的 `MARKERS.skeletons` 同构：挂在 `globalThis` 的全局单例上，
 * 所以热重载后新旧模块共用同一份，旧壳不会「认不出」。`WeakSet` 不持有强引用，
 * 壳被回收后条目自动消失，零泄漏。
 */
const SHELL_MARKS = (() => {
  const KEY = Symbol.for('dsh.sessionFirstpaint.packedShellMarks')
  const existing = globalThis[KEY]
  if (existing instanceof WeakSet) return existing
  const created = new WeakSet()
  try {
    globalThis[KEY] = created
  } catch {
    // 冻结的 globalThis：至少本模块实例内可用（热重载会丢，与旧行为同级）。
  }
  return created
})()

/**
 * 这条对象是否被本进程标记为壳（{@link SHELL_MARKS} 判据，不读任何自有键）。
 *
 * @param {unknown} event - 待判定对象。
 * @returns {boolean} 是壳为 true。
 */
export function isShellMarked(event) {
  return event !== null && typeof event === 'object' && SHELL_MARKS.has(event)
}

/** `image/offload.targets` 单条目标允许的键（结构 id/序号，**不含正文**）。 */
const OFFLOAD_TARGET_KEYS = Object.freeze(['seq', 'imageIndexes'])

/** 目标数组上限（超过即视为"不可壳化"，由调用方回退真身，**绝不截断**）。 */
const OFFLOAD_TARGETS_LIMIT = 1024
const OFFLOAD_INDEXES_LIMIT = 1024

/**
 * `arguments` 保留内容的**白名单工具**（2026-12-10 Bug B 收窄）。
 *
 * 只留两个**交互参数**（参数小、UI 真的需要）：`ask_user_question` / `propose_action`。
 * **移除** `write_file` / `edit`：它们的 `arguments` 可能含整份文件内容（MB 级），
 * 本来就不该进壳；而且 `PartialArguments.fromText` 是容错解析器（永不抛），
 * 截断后的 JSON 会被客户端静默吃成半截参数 → 宁可不保留。
 */
const ARGS_KEPT_TOOL_NAMES = Object.freeze(['ask_user_question', 'propose_action'])

/**
 * 单条 `arguments` 的保留上限（字符，Bug B：2048 → **8192**）。
 * 交互参数 8KB 足够；超限**只存前 N 个字符**并在壳上标 `argumentsTruncated: true`。
 */
const ARGS_KEEP_LIMIT = 8192

/**
 * `targets` 的**结构校验**：只允许宿主
 * `dsh-compaction-image-offload/lib/types/projection.js:16-24` 认定的形状：
 * `{ targets: [{ seq: 非负整数, imageIndexes: 严格递增的非负整数[] }] }`，数组非空、
 * 每条目标**恰好 2 个键**、`imageIndexes` 非空。任何额外键/非整数/空数组/乱序 → 命中。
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
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0)) return false
    if (seen.has(seq)) return false
    seen.add(seq)
    const indexes = target.imageIndexes
    if (!Array.isArray(indexes) || indexes.length === 0 || indexes.length > OFFLOAD_INDEXES_LIMIT) return false
    let previous = -1
    for (const index of indexes) {
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || Object.is(index, -0) || index <= previous) return false
      previous = index
    }
  }
  return true
}

/**
 * 红线 1 的**执行机制**（不靠自觉）：递归检查壳 `data` 里有没有 payload 字段。
 *
 * - `FORBIDDEN_SHELL_KEYS` 里任何键出现（任意深度）→ 命中；
 * - `content` / `stream` 只允许 `[]`，非空即命中；
 * - `arguments` 只允许字符串；`targets` 只允许 `[{seq, imageIndexes}]` 结构数组；
 * - 命中 → 调用方必须**不返回该壳**（返回 `undefined`）+ 计数 + `SFP-PACKED-PAYLOAD-IN-SHELL`。
 *
 * @param {object} shell - 候选壳事件。
 * @returns {string | null} 命中的字段路径；没有 payload 字段返回 `null`。
 */
export function assertNoPayload(shell, boundary) {
  // ## 区间口径（2026-12-10 不变量）：`seq >= boundary`（surface 及之后）是**真身**，
  // 不许被判成壳（也不做 payload 判定）；`seq < boundary` 才是壳，payload 命中不变。
  // `boundary` 省略时保持旧行为（纯形状判定），供历史调用点兼容。
  if (shell !== null && typeof shell === 'object' && Number.isInteger(boundary)
    && shellRegionOf(shell.seq, boundary) !== 'prefix') {
    return null
  }
  // `image/offload` 的**专用执行机制**：宿主 `projection.js:16` 要求 `data` **恰一个键**
  // （`targets`），所以这里不是"允许 targets"，而是"**只**允许 targets，且结构必须合法"。
  // 任何多余键（包括旧的 `__sfpShell`）、非结构目标、空数组都算命中。
  if (shell !== null && typeof shell === 'object' && shell.type === 'image/offload') {
    const data = shell.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return 'data'
    const keys = Object.keys(data)
    if (keys.length !== 1 || keys[0] !== 'targets') return keys.length === 0 ? 'data' : `data.${keys.find((key) => key !== 'targets') ?? 'extra'}`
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
      // P0：`arguments` 只允许**字符串**（客户端 `argsRaw: string`；`fromText({})` 会静默
      // 算出 `#size=NaN`）。对象/数组一律命中。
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
  return walk(shell === null || typeof shell !== 'object' ? undefined : shell.data, '', 0)
}

/**
 * 契约表判定：该类型能否**不靠正文**给壳。
 *
 * **判定只走 `lib/shell-contract.js` 的表**（`shellClassOf` / `isShellableType`）：
 * - 表外类型（`shellClassOf === undefined`）→ `false`（必须真身）；
 * - `class B`（HARD 行只有真身能满足）→ `false`；
 * - `class A` → 看 `isShellableType`。
 *
 * `SHELLABLE_TYPES` 里的 9 类走既有精确形状路径，这里返回 `false`。
 *
 * @param {string} type - 事件类型。
 * @returns {boolean} 是否可用契约壳。
 */
function isContractShellable(type) {
  if (typeof type !== 'string' || type === '') return false
  if (SHELLABLE_TYPES.has(type)) return false
  // P0（2026-12-10）：`goal/change` / `team/task` / `subagent/descriptor` /
  // `agent/inbox/spliced` / `todo/write` 的 data 含嵌套对象/数组，壳化必然丢字段 → 永不壳化。
  // 判定与原因都取自 `lib/shell-contract.js`（权威表），不在这里另立名单。
  if (unshellableReasonOf(type) !== undefined) return false
  return shellClassOf(type) === 'A' && isShellableType(type) === true
}

/**
 * `rebuildColumns(prefixEvents)` 就地换列时要搬的字段（列 + 字典 + 物化事实集 + 尾部）。
 * **不含**累计计数器与 `columnsEpoch`（代数只增、计数保留）。
 */
const REBUILT_COLUMN_KEYS = Object.freeze([
  'typeIds', 'typeNames', 'timeBlocks', 'timeDeltas', 'timeMissing', 'turnBlocks', 'turnDeltas', 'steps',
  'sourceIds', 'sourceSeqs', 'sourcePairs', 'callSeqs', 'callIds',
  'contractNames', 'toolCallSeqs', 'toolCallIds', 'toolCallNameIds', 'ptcSeqs', 'ptcNameIds',
  'shadowSeqs', 'shadowStarts', 'shadowEnds', 'requiredSeqs', 'requiredValues',
  'usageSeqs', 'usageValues', 'messageSourceSeqs', 'messageSourceValues',
  'offloadSeqs', 'offloadTargets', 'argsSeqs', 'argsValues', 'argsTruncatedSeqs',
  'opKinds', 'timeOverflow', 'turnOverflow', 'stepOverflow', 'extras',
  'kindNames', 'providerNames', 'modelNames',
  'tailEvents', 'tailBytesEstimate', 'tailExpectedTotal', 'payloadSeqs', 'payloadResident', 'payloadEvicted',
  'turnEndMissingReason',
  'lastSeqByType',
])

/** 从 plain 对象按 `a.b` 取标量（只支持点路径；取不到 `undefined`）。 */
function readPathValue(data, path) {
  if (data === null || typeof data !== 'object') return undefined
  let node = data
  for (const key of path.split('.')) {
    if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, key)) return undefined
    node = node[key]
    if (node === undefined) return undefined
  }
  return node
}

/** 把 `a.b = value` 写进 plain 对象（只为拼 `shadowedRange` 这类容器）。 */
function writePathValue(target, path, value) {
  const keys = path.split('.')
  let node = target
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index]
    const next = node[key]
    if (next === null || typeof next !== 'object') node[key] = {}
    node = node[key]
  }
  node[keys[keys.length - 1]] = value
}

/**
 * 在升序 `Int32Array` 里二分找 seq。
 *
 * @param {Int32Array} seqs - 升序 seq 列。
 * @param {number} seq - 目标。
 * @returns {number} 下标；找不到 `-1`。
 */
function indexOfSeq(seqs, seq) {
  let lo = 0
  let hi = seqs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const value = seqs[mid]
    if (value === seq) return mid
    if (value < seq) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

/**
 * 32 位 popcount（`PayloadSeqSet.union` 维护 `count` 用）。
 *
 * @param {number} value - 32 位无符号位图字。
 * @returns {number} 置位个数。
 */
function popcount32(value) {
  let bits = value >>> 0
  bits = bits - ((bits >>> 1) & 0x55555555)
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333)
  bits = (bits + (bits >>> 4)) & 0x0f0f0f0f
  return Math.imul(bits, 0x01010101) >>> 24
}

/**
 * 物化集合的 seq 事实集（**只存位图，不存事件对象**）。
 *
 * 双滑窗口径：`seq < boundary` 的真身**不驻留**，但仍必须记住「哪些 seq 属于物化集合」
 * （`materializedSetOf` 的语义不变），否则 `materialize` 无法区分「该有真身 → 需按需取」
 * 与「本来就该是壳（骨架）」。94,765 条只要 ≈11.6 KB（`Set<number>` 要 ≈1.5 MB）。
 *
 * 与 `Set<number>` 同接口：`has/add/delete/clear/size` + 可迭代
 * （`tools/probe-shell-sidecar.mjs` 的 `[...sidecar.payloadSeqs]` 仍可用）。
 */
class PayloadSeqSet {
  /** @param {number} length - 前缀条数（seq 取值上界，开区间）。 */
  constructor(length = 0) {
    this.length = length
    this.bits = new Uint32Array(Math.ceil(length / 32))
    this.count = 0
  }

  /** @param {number} seq - seq。 @returns {boolean} 是否属于物化集合。 */
  has(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.length) return false
    return (this.bits[seq >>> 5] & (1 << (seq & 31))) !== 0
  }

  /** @param {number} seq - seq。 @returns {PayloadSeqSet} this。 */
  add(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.length) return this
    const word = seq >>> 5
    const mask = 1 << (seq & 31)
    if ((this.bits[word] & mask) !== 0) return this
    this.bits[word] = (this.bits[word] | mask) >>> 0
    this.count += 1
    return this
  }

  /** @param {number} seq - seq。 @returns {boolean} 是否真的删掉了。 */
  delete(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.length) return false
    const word = seq >>> 5
    const mask = 1 << (seq & 31)
    if ((this.bits[word] & mask) === 0) return false
    this.bits[word] = (this.bits[word] & ~mask) >>> 0
    this.count -= 1
    return true
  }

  /** 清空（`release()` 用）。 */
  clear() {
    this.bits.fill(0)
    this.count = 0
  }

  /**
   * 并入另一个位图（`rebuildColumns` 采用 rebuilt 的**壳标记事实集**时用）。
   *
   * @param {PayloadSeqSet} other - 另一个位图。
   * @returns {PayloadSeqSet} this。
   */
  union(other) {
    if (other === null || typeof other !== 'object' || !(other.bits instanceof Uint32Array)) return this
    const words = Math.min(this.bits.length, other.bits.length)
    for (let word = 0; word < words; word += 1) {
      const incoming = other.bits[word] >>> 0
      if (incoming === 0) continue
      const before = this.bits[word] >>> 0
      const after = (before | incoming) >>> 0
      if (after === before) continue
      this.bits[word] = after
      this.count += popcount32(after) - popcount32(before)
    }
    return this
  }

  /** @returns {number} 属于物化集合的条数。 */
  get size() {
    return this.count
  }

  /** 按 seq 升序迭代。 */
  *[Symbol.iterator]() {
    for (let word = 0; word < this.bits.length; word += 1) {
      let value = this.bits[word] >>> 0
      while (value !== 0) {
        const low = (value & -value) >>> 0
        const bit = 31 - Math.clz32(low)
        yield (word << 5) | bit
        value = (value ^ low) >>> 0
      }
    }
  }

  /** @returns {IterableIterator<number>} 同 `[Symbol.iterator]`。 */
  keys() {
    return this[Symbol.iterator]()
  }

  /** @returns {IterableIterator<number>} 同 `[Symbol.iterator]`。 */
  values() {
    return this[Symbol.iterator]()
  }
}

/** 极小骨架 + 物化旁路（前缀零真身驻留）。 */
export class ShellSidecar {
  /** @param {object} options - 列与旁路。 */
  constructor(options) {
    this.length = options.length
    this.typeIds = options.typeIds
    /** 本 sidecar 自己的类型字典（不再依赖 globalThis 的 255 上限）。 */
    this.typeNames = options.typeNames ?? typeDict().names
    /**
     * **per-type 末索引**：`Map<typeName, seq>`，长度 = 本会话出现过的类型数（与事件数无关）。
     *
     * 由 `fromEvents` / `rebuildColumns` 在既有的建列循环里顺手更新（O(1)/条，无新增遍历）；
     * `titleFastLookup` 据此 O(1) 取「前缀里最后一条 session/title」，**不扫描 typeIds**。
     * 只挂实例、随 sidecar 回收（不写 globalThis、不进模块级缓存）。
     */
    this.lastSeqByType = options.lastSeqByType instanceof Map ? options.lastSeqByType : createTypeLastIndex()
    this.timeBlocks = options.timeBlocks
    this.timeDeltas = options.timeDeltas
    this.timeMissing = options.timeMissing ?? new PayloadSeqSet(options.length ?? 0)
    this.turnBlocks = options.turnBlocks
    this.turnDeltas = options.turnDeltas
    this.steps = options.steps
    this.sourceIds = options.sourceIds
    this.sourceSeqs = options.sourceSeqs
    this.sourcePairs = options.sourcePairs
    /** `tool/result` 真实 `callId` 的稀疏列（与 `sourceSeqs/sourcePairs` 同构）。 */
    this.callSeqs = options.callSeqs ?? new Int32Array(0)
    this.callIds = options.callIds ?? []
    /**
     * 契约表驱动壳（class A）的**标量列**：`tool/call` 的 `callId`+`name`、
     * `tool/ptc-dispatch` 的 `name`、`compaction/summary|prune` 的 `shadowedRange.{start,end}`。
     * 只存字符串/数字（不存事件对象、不存数组），随 sidecar 回收。
     */
    this.contractNames = options.contractNames ?? []
    this.toolCallSeqs = options.toolCallSeqs ?? new Int32Array(0)
    this.toolCallIds = options.toolCallIds ?? []
    this.toolCallNameIds = options.toolCallNameIds ?? new Uint16Array(0)
    this.ptcSeqs = options.ptcSeqs ?? new Int32Array(0)
    this.ptcNameIds = options.ptcNameIds ?? new Uint16Array(0)
    this.shadowSeqs = options.shadowSeqs ?? new Int32Array(0)
    this.shadowStarts = options.shadowStarts ?? new Uint32Array(0)
    this.shadowEnds = options.shadowEnds ?? new Uint32Array(0)
    /** 契约自检/红线自检的实例计数。 */
    this.shellContractRejected = 0
    this.payloadInShellHits = 0
    this.shellAtShells = 0
    this.shellAtSkipped = 0
    // ---- 列过期（stale）：宿主压缩会**不改 total** 地改写前缀事件（`surfaceOp: replace`、
    // surface-body 回填），本 build 的列（type/kind/turn/step/reasonKind）随即不可信。
    // 过期后 `shellAt` **一律不给壳**（宁可回退读真身），直到调用方 `rebuildColumns(...)`。
    this._columnsStale = false
    this._columnsStaleReason = ''
    this._columnsEpoch = 0
    this.columnsStaleMarks = 0
    this.materializeStaleSkipped = 0
    this.shellsWithRealId = 0
    this.shellsMissingId = 0
    this.contractShellsFilled = 0
    this.contractShellsRejected = 0
    /** 契约壳的**通用标量列**（低量 class A 类型；只存标量，不存正文/数组）。 */
    this.requiredSeqs = options.requiredSeqs ?? new Int32Array(0)
    this.requiredValues = options.requiredValues ?? []
    /**
     * P0 折列（投影必需的结构化字段；**正文仍清空**）：
     * - `usageSeqs/usageValues`：`assistant/message.data.usage`（token totals 唯一来源）；
     * - `messageSourceSeqs/messageSourceValues`：`user/message.data.source` 的标量 + `entries`。
     * 注：`arguments` **不进列**（红线：正文仍清空；壳里给字符串 `''`，见 `contractDataOf`）。
     */
    this.usageSeqs = options.usageSeqs ?? new Int32Array(0)
    this.usageValues = options.usageValues ?? []
    this.messageSourceSeqs = options.messageSourceSeqs ?? new Int32Array(0)
    this.messageSourceValues = options.messageSourceValues ?? []
    /**
     * 2026-12-10 中间方案（两列组）：
     * - `offloadSeqs/offloadTargets`：`image/offload.data.targets` 的**结构 id/序号数组**
     *   （壳的 data 只放 targets，宿主 `projection.js:16` 要求恰一个键）；
     * - `argsSeqs/argsValues`：白名单工具（见 `ARGS_KEPT_TOOL_NAMES`）的 `arguments` 字符串，
     *   单条上限 `ARGS_KEEP_LIMIT`；被截断的 seq 记在 `argsTruncatedSeqs` 位图里。
     */
    this.offloadSeqs = options.offloadSeqs ?? new Int32Array(0)
    this.offloadTargets = options.offloadTargets ?? []
    this.argsSeqs = options.argsSeqs ?? new Int32Array(0)
    this.argsValues = options.argsValues ?? []
    this.argsTruncatedSeqs = options.argsTruncatedSeqs ?? new PayloadSeqSet(this.length)
    /**
     * 壳标记旁路（2026-12-10 中间方案）：本 sidecar 知道**哪些 seq 是壳**（位图事实集），
     * 壳对象上还有 `SHELL_MARKS` WeakSet 登记（**不是**自有键，issue #10.1）。
     * 原先是自有符号键：宿主 `snapshotJsonValue` 遇到自有 Symbol 直接返回 undefined
     * → fork 必崩（issue #10.1）。跨克隆时容器可用
     * {@link ShellSidecar#restoreShellMarker} 按位图恢复标记（不再依赖 `data.__sfpShell`
     * 在克隆里幸存；`image/offload` 的 data 里根本就没有标记）。
     */
    this.shellMarkerSeqs = options.shellMarkerSeqs ?? new PayloadSeqSet(this.length)
    /** 从列/位图**恢复**壳标记的次数（`shellMarkerFromColumn` 汇总计数）。 */
    this.shellMarkerFromColumn = 0
    /** 边界失配（`assertBoundaryConsistent` 命中）次数（Bug A 自检计数）。 */
    this.boundaryDesyncs = 0
    /** 边界放大被拒次数（`syncBoundary` 抛出点计数，seal-audit D#3）。 */
    this.boundaryGrowRejected = 0
    this.boundaryTotalDesyncs = 0
    this.shellMarkerRestored = 0
    this.shellMarkerConservative = 0
    this.shellMarkerRestoreMissed = 0
    /** 尾部数组与边界不对齐次数（Finding 4）。 */
    this.boundaryTailMisaligned = 0
    /** 本 build 的 `source.kind` 字典（0 号 = 无显式 kind；`materialize` 用它还原**真实** kind）。 */
    this.kindNames = options.kindNames ?? ['']
    /** 本 build 的 provider / model 字符串字典（按 build 回收，**绝不跨 build 累积**）。 */
    this.providerNames = options.providerNames ?? []
    this.modelNames = options.modelNames ?? []
    /** `{ kind }` source 对象缓存（每个 build 独立，避免逐次分配）。 */
    this.kindSources = new Map()
    this.opKinds = options.opKinds
    this.timeOverflow = options.timeOverflow
    this.turnOverflow = options.turnOverflow
    this.stepOverflow = options.stepOverflow
    this.extras = options.extras
    /**
     * 尾部窗口真身（`seq >= length`）：**由调用方数组持有**，这里只存引用——
     * 不复制、不驻留、不计入本模块的 `residentBytes()`。
     */
    // CV-02：接受类数组（惰性视图）——判据见 {@link isArrayLikeTail}，否则置 null。
    if (isArrayLikeTail(options.tailEvents)) {
      this.tailEvents = options.tailEvents
      if (Array.isArray(options.tailEvents)) PACKED_STATS.tailArrayAccepted += 1
      else PACKED_STATS.tailViewAccepted += 1
    } else {
      this.tailEvents = null
    }
    /**
     * **单一所有权**（C-R9-2）：`attachContainer(container)` 之后，store **不再自己存一份
     * tail**，每次 `materialize`/`totalLength` 都通过本函数**现取**容器的 `tailEvents`
     * （容器 rebase/push 之后立即可见）。没有 source（纯 packed，无容器）时才回退到
     * `this.tailEvents`（安装期引用，行为与改前一致）。
     *
     * @type {null | (() => readonly object[] | null)}
     */
    this._tailSource = null
    /** tail source 现取次数（C-R9-2）。 */
    this.tailSourceReads = 0
    /** tail source 与边界不一致次数（按 boundary 去重）。 */
    this.tailSourceMismatches = 0
    /** 上次已报告过的不一致 key（`boundary:got`），避免每次读都刷屏。 */
    this._tailMismatchKey = ''
    /**
     * **双滑窗不变量**（2026-12-10）：
     * - `seq <  boundary` → 前缀/合成区：只许给壳（合成数据），不许保留真实 payload；
     * - `seq >= boundary` → surface 及之后：只许真实数据（全字段，任何裁剪即违约）。
     *
     * `boundary` = `fromEvents(prefixEvents)` 的 `prefixEvents.length`
     * （`windowed-log` 用 `log.slice(0, prefixLength)` 建 store，`record.prefixLength` 即该值）。
     * 区间判据只走 `shell-contract.shellRegionOf`（权威表），本模块不另立口径。
     */
    this.boundary = this.length
    /**
     * 调用方声明的**整段日志长度**（`total`）。
     *
     * R5-C1：**不再是 tail 自身长度**（`total - boundary`）。旧语义让
     * `noteTailFullArray` 的 `tail.length === expectedLength` 恒成立 → 每次 build 误报。
     * 调用点（`windowed-log`）应传 `expectedTotalLength = log.length`；
     * 未传时退化为本 sidecar 自身可算的 `length + tail.length`（正确、且不误报）。
     */
    const declaredTotal = options.expectedTotalLength
    const tailLen = this.tailEvents === null ? 0 : this.tailEvents.length
    this.tailExpectedTotal = Number.isSafeInteger(declaredTotal) && declaredTotal >= tailLen
      ? declaredTotal
      : this.length + tailLen
    // 兼容字段：旧调用方仍传 `expectedTailLength`（= tail 长度），不再参与断言判定。
    // （R5-C1 修复中发现：此前这里引用的是**未绑定标识符** `expectedTailLength`，
    //  构造函数会直接 ReferenceError；改为读 options，保持兼容且不再抛。）
    this.tailExpectedLength = options.expectedTailLength
    noteTailFullArray(this.tailEvents, this.tailExpectedTotal, 'fromEvents')
    /** 物化集合 seq 事实集（位图，**不是**事件对象；语义与 `materializedSetOf` 一致）。 */
    this.payloadSeqs = options.payloadSeqs ?? new PayloadSeqSet(this.length)
    /** 前缀真身行：**恒空**（前缀真身一律不驻留）。字段保留只为 API 兼容。 */
    this.rows = new Map()
    /** 尾部窗口常驻真身条数（调用方窗口内的条数；随 tail source 现取刷新）。 */
    this.payloadResident = this.tailEvents === null ? 0 : this.tailEvents.length
    /** 前缀物化集合里**不在内存**的条数（= `payloadSeqs.size`，全部按需取数）。 */
    this.payloadEvicted = this.payloadSeqs.size
    /** 前缀真身被请求的次数（需按需取数）。 */
    this.payloadFetchNeeded = 0
    /** 经 `materializeFrom(seq, readFn)` 成功取回的前缀真身次数。 */
    this.payloadFetched = 0
    /** 尾部真身字节粗估（懒算一次）。 */
    this.tailBytesEstimate = undefined
    PACKED_STATS.payloadResident = this.payloadResident
    PACKED_STATS.payloadEvicted += this.payloadEvicted
    this.lruCapacity = options.lruCapacity ?? DEFAULT_SHELL_LRU
    this.cache = new Map()
    this.cacheHits = 0
    this.unmaterialized = 0
    /** 没有 reasonKind 的 `turn/end` 物化次数（禁止默认 completed；已并入 `packedShellStats()`）。 */
    this.unknownReasonKinds = 0
    /** 建列期统计：`turn/end` 真身缺 `reason.kind` 的条数（已并入 `packedShellStats()`）。 */
    this.turnEndMissingReason = options.turnEndMissingReason ?? 0
  }

  /**
   * 列是否已过期（宿主压缩改写前缀后应为 `true`；过期时 `shellAt` **一律不给壳**）。
   *
   * @returns {boolean} 是否过期。
   */
  get columnsStale() {
    return this._columnsStale === true
  }

  /**
   * per-type 末索引的条目数（诊断用）。
   *
   * 上界 = 本会话出现过的**事件类型**数（宿主内建类型 + 外挂插件类型，量级几十），
   * 与事件条数 / 前缀长度**无关**；`Map` 每个类型只留一个 seq。
   *
   * @returns {number} 条目数。
   */
  get indexEntries() {
    return this.lastSeqByType instanceof Map ? this.lastSeqByType.size : 0
  }
  /**
   * 列的代数（每次 {@link ShellSidecar#markColumnsStale} +1；重建列**不重置**）。
   *
   * @returns {number} 代数。
   */
  get columnsEpoch() {
    return this._columnsEpoch
  }

  /** @returns {string} 过期原因（未过期是空串）。 */
  get columnsStaleReason() {
    return this._columnsStaleReason
  }

  /**
   * 标记列过期（**不重建列**；重建由调用方决定，见 {@link ShellSidecar#rebuildColumns}）。
   *
   * 宿主压缩会在**不改变 total** 的情况下改写前缀事件（`surfaceOp: replace`、surface-body
   * 回填）→ 本 build 的列与壳来自建列那一刻的快照，继续给壳就是**静默错值**（比崩溃更糟）。
   * 过期后 `shellAt` 一律 `undefined`（宁可回退读真身），壳 LRU 同时作废。
   *
   * @param {string} reason - 为什么过期（非字符串按 `String()` 存）。
   * @returns {void}
   */
  markColumnsStale(reason) {
    this._columnsStale = true
    this._columnsStaleReason = String(reason)
    this._columnsEpoch += 1
    this.columnsStaleMarks += 1
    PACKED_STATS.columnsStaleMarks += 1
    // 缓存里的壳是**旧列**产物：一并作废，避免重建后命中旧壳。
    this.cache.clear()
  }

  /**
   * 用**当前** log 的前缀事件重建列（复用 {@link ShellSidecar.fromEvents} 的列构造逻辑），
   * 就地把列换到本实例上（保持 `store` 身份，调用方引用不用换）。
   *
   * 契约：`prefixEvents` 必须是**前缀** `[0, boundary)`（与 `fromEvents` 入参一致）；
   * 尾部窗口继续用本实例的 `tailEvents` 引用（不动、不复制）。
   *
   * 重建后 `columnsStale === false`；`columnsEpoch` **不重置**（代数只增）；壳 LRU 清空；
   * 实例累计计数器（fetch/contract/stale…）保留。
   *
   * @param {readonly object[] | { length: number, [index: number]: object }} prefixEvents -
   *   当前 log 的前缀真身（`seq === 下标`）；**真数组或类数组/惰性视图**均可。
   * @returns {ShellSidecar} this（便于链式调用）。
   */
  rebuildColumns(prefixEvents) {
    // 红线 1：**不再要求真数组**。类数组/惰性视图（`length` + 索引取值）直接接受，
    // 调用点不必先 `log.slice(0, boundary)` 复制整个前缀；`undefined/null` 仍按空前缀。
    const events = prefixEvents === undefined || prefixEvents === null ? [] : prefixEvents
    const materialized = new Set()
    for (const seq of this.payloadSeqs) materialized.add(seq)
    const rebuilt = ShellSidecar.fromEvents(events, {
      materialized,
      lruCapacity: this.lruCapacity,
      // C-R9-2：把**当前有效** tail 传给 rebuilt（有 source 时按 source 现取）。
      tailEvents: this.tailEventsOf() ?? undefined,
    })
    for (const key of REBUILT_COLUMN_KEYS) this[key] = rebuilt[key]
    this.length = rebuilt.length
    // C-R8-1：壳标记事实集**跨 rebuild 保留**（位图并集），并把 rebuilt 缓存里的壳对象补标记。
    // 不这样做时，`rebuildColumns` 之后 `image/offload` 壳（data 里无标记）会彻底不可识别。
    if (rebuilt.shellMarkerSeqs !== undefined && rebuilt.shellMarkerSeqs !== null) {
      this.shellMarkerSeqs.union(rebuilt.shellMarkerSeqs)
    }
    this.restoreCachedShellMarkers()
    // 边界只许**变小**（Bug A）：`rebuildColumns` 可能由一个"旧长度"的 rebuilt 提供边界 →
    // 取两者较小者，绝不把 `syncBoundary` 缩小过的界再放大回去。
    this.boundary = Math.min(this.boundary, rebuilt.boundary ?? rebuilt.length)
    // 总数是 getter（read-through）：不在这里赋值；容器 tail 变化后自动跟随。
    this.kindSources = rebuilt.kindSources
    this.cache = rebuilt.cache
    this._columnsStale = false
    this._columnsStaleReason = ''
    this._columnsEpoch += 1
    return this
  }

  /**
   * 从**前缀**事件建骨架 + 物化集合事实集。
   *
   * 双滑窗口径：
   * - `events` = 前缀 `[0, boundary)`；本方法**只留列存元信息 + 物化集合位图**，
   *   **不保存任何事件对象**（前缀真身零驻留）；
   * - 尾部 `[boundary, total)` 的真身由调用方数组持有，通过 `tailEvents` 传进来时
   *   `materialize(seq >= boundary)` 只返回**引用**，不复制。
   *
   * @param {readonly object[] | { length: number, [index: number]: object }} events -
   *   前缀真身（`seq === 下标`；长度即 `boundary`）。**真数组与类数组/惰性视图都接受**：
   *   内部只读 `length` 与 `events[seq]`，不复制、不展开、不 `Array.from`
   *   （红线 1：调用点不必先 `log.slice(0, boundary)`）。
   * @param {object} [options] - 参数。
   * @param {ReadonlySet<number>} [options.materialized] - 物化集合（`materializedSetOf` 的输出）。
   * @param {number} [options.lruCapacity] - 骨架 LRU 容量。
   * @param {readonly object[]} [options.tailEvents] - 尾部窗口真身数组（`seq >= boundary`）。
   * @returns {ShellSidecar} 旁路。
   */
  static fromEvents(events, {
    materialized = new Set(),
    lruCapacity,
    tailEvents,
    // ## R5-C1：**整段日志长度**（`total`）。传了才判 `SFP-TAIL-FULL-ARRAY`；
    // 不传时由本模块用 `length + tail.length` 自算（不误报）；旧字段仍兼容接收。
    expectedTotalLength,
    expectedTailLength,
  } = {}) {
    const length = eventSequenceLengthOf(events, 'ShellSidecar.fromEvents')
    // 计数：类数组/惰性视图输入（真数组不计）。用于证明调用点确实在走"零全量拷贝"路径。
    if (!Array.isArray(events)) PACKED_STATS.fromEventsViewInputs += 1
    const typeIds = new Uint16Array(length)
    // 类型字典 per-sidecar：不挂 globalThis，不随其它会话累积溢出。
    const localTypeDict = { names: ['<unknown>'], ids: new Map([['<unknown>', 0]]) }
    const blocks = Math.max(1, Math.ceil(length / TIME_BLOCK))
    const timeBlocks = new Float64Array(blocks)
    const timeDeltas = new Uint32Array(length)
    let turns = new Uint16Array(length).fill(NO_TURN)
    const turnBlocks = new Uint16Array(blocks)
    const turnDeltas = new Uint8Array(length).fill(0xff)
    const steps = new Uint8Array(length).fill(NO_STEP)
    const sourceIds = new Uint8Array(length)
    // provider/model 是**稀疏**的（只有 assistant/message 才有）：sourceSeqList + sourcePairList，
    // 构建期收集、结束后转 Int32Array/Uint32Array（净开销 ≈ 6 B × assistant 条数，而非 2 B × 全前缀）。
    const sourceSeqList = []
    const sourcePairList = []
    // `tool/result` 的**真实** `callId` 也是稀疏的（只有 tool/result 才有）：同样用
    // 「seq 数组 + 值数组」存，不入正文旁路（宿主按 callId 关联 `tool/call`，伪造会让关联失配）。
    const callSeqList = []
    const callIdList = []
    // ---- 契约表驱动的壳（class A）所需**标量列**（不是缓存：只存串/数，不存事件/数组）----
    // 判定走 `lib/shell-contract.js`：`requiredPathsOf(type)` 里能从真身取到的**标量**才进列；
    // `tool/call` 的 `callId`+`name`、`tool/ptc-dispatch` 的 `name`、
    // `compaction/summary|prune` 的 `shadowedRange.{start,end}` 是仅有的几处。
    const contractNameDict = createSourceStringDict()
    const toolCallSeqList = []
    const toolCallIdList = []
    const toolCallNameIdList = []
    const ptcSeqList = []
    const ptcNameIdList = []
    const shadowSeqList = []
    const shadowStartList = []
    const shadowEndList = []
    /** 契约壳的**通用标量列**（低量 class A 类型）：seq + 冻结的小对象（只含标量）。 */
    const requiredSeqList = []
    const requiredValueList = []
    // ---- P0（2026-12-10）：投影必需的结构化字段折列（**只折标量/小数组，正文仍清空**）----
    // `assistant/message.data.usage`：token totals 的唯一来源（真机 158M → 0 的 P0）。
    const usageSeqList = []
    const usageValueList = []
    // `user/message.data.source`：除 `kind`（走 kind 列）外的标量 + `entries` 数组。
    const messageSourceSeqList = []
    const messageSourceValueList = []
    // 2026-12-10 中间方案：`image/offload.targets` 结构列 + 白名单工具的 `arguments` 列。
    const offloadSeqList = []
    const offloadTargetList = []
    const argsSeqList = []
    const argsValueList = []
    const argsTruncatedSeqs = new PayloadSeqSet(length)
    /** 建列口径：`turn/end` 真身缺 `reason.kind` 的条数（宿主禁止默认 completed）。 */
    let turnEndMissingReason = 0
    const opKinds = new Uint8Array(length)
    const timeOverflow = new Map()
    const timeMissing = new PayloadSeqSet(length)
    const turnOverflow = new Map()
    const stepOverflow = new Map()
    const extras = new Map()
    // 物化集合的 **seq 事实集**（位图）：不是事件对象，前缀真身一个都不留。
    const payloadSeqs = new PayloadSeqSet(length)
    // ---- 本 build 内字典（随 sidecar 生命周期回收；**绝不挂 globalThis**） ----
    const kindDict = createKindDict()
    const providerDict = createSourceStringDict()
    const modelDict = createSourceStringDict()
    PACKED_STATS.builds += 1
    const lastSeqByType = createTypeLastIndex()
    for (let seq = 0; seq < length; seq += 1) {
      const event = events[seq]
      if (event === null || typeof event !== 'object') continue
      typeIds[seq] = typeIdOf(typeof event.type === 'string' ? event.type : '', localTypeDict)
      // O(1)：与建列同一循环，不新增遍历。
      noteTypeLastSeq(lastSeqByType, event.type, seq)
      // ---- 时间列：块基准 + 块内相对 uint32 ----
      if (typeof event.time === 'number' && Number.isFinite(event.time)) {
        const block = Math.floor(seq / TIME_BLOCK)
        if (seq % TIME_BLOCK === 0) timeBlocks[block] = event.time
        const delta = event.time - timeBlocks[block]
        if (Number.isInteger(delta) && delta >= 0 && delta <= 0xffffffff) timeDeltas[seq] = delta
        else timeOverflow.set(seq, event.time)
      } else {
        timeMissing.add(seq)
      }
      const data = event.data
      const record = data !== null && typeof data === 'object' && !Array.isArray(data) ? data : undefined
      const turn = typeof record?.turn === 'number' ? record.turn : undefined
      const step = typeof record?.step === 'number' ? record.step : undefined
      if (turn !== undefined) {
        if (Number.isInteger(turn) && turn >= 0 && turn < NO_TURN) turns[seq] = turn
        else turnOverflow.set(seq, turn)
      }
      if (step !== undefined) {
        if (Number.isInteger(step) && step >= 0 && step < NO_STEP) steps[seq] = step
        else stepOverflow.set(seq, step)
      }
      /** 本条是否因「装不下 / 缺值 / 类型不可忠实壳化」被强制保真身（不壳化、**不抛**）。 */
      let forceReal = false
      // ---- 类型闸门：`SHELLABLE_TYPES` 之外的事件**不许壳化**（壳化只会造 `{}`/丢字段）----
      // 已在物化集合里的（构造期类型）本来就是真身，不必再计。未知（外挂插件）类型同样走这里。
      if (typeof event.type !== 'string' || !SHELLABLE_TYPES.has(event.type)) {
        if (!materialized.has(seq)) {
          forceReal = true
          PACKED_STATS.skeletonUnfaithful += 1
          packedNote(PACKED_CODE_UNSHELLABLE_TYPE, event.type, seq, 'fromEvents')
        }
      }
      if (typeof event.type === 'string' && ROLE_BY_TYPE[event.type] !== undefined) {
        const message = event.type === 'user/message' ? record : record?.message
        const source = message !== null && typeof message === 'object' ? message.source : undefined
        const kind = source !== null && typeof source === 'object' ? source.kind : undefined
        if (typeof kind === 'string' && kind !== '') {
          // 未知/新 kind **动态登记**进本 build 字典（真实会话里有 `runtime-context` /
          // `compact-checkpoint` / `agent-message` / `dsh-mnemon` …）。只有本 build 真装不下
          // （> 255 个不同 kind）才把**这一条**保真身 + 计数，**绝不抛、绝不映射 0 号**。
          const kindId = kindIdOf(kindDict, kind)
          if (kindId === undefined) {
            forceReal = true
            PACKED_STATS.sourceKindOverflow += 1
            packedNote(PACKED_CODE_SOURCE_KIND_UNKNOWN, event.type, seq, 'fromEvents')
          } else sourceIds[seq] = kindId
        }
        if (event.type === 'assistant/message' && !forceReal) {
          const provider = source !== null && typeof source === 'object' ? source.provider : undefined
          const model = source !== null && typeof source === 'object' ? source.model : undefined
          if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
            // 缺 provider/model：**不抛、不造值**（旧实现两个 `SKELETON-ASSISTANT-*-MISSING` 直接
            // 抛，而 `prepare` 没有 try/catch → 整条会话打不开）。改成这一条保真身 + 计数 +
            // 唯一码 `SFP-PACKED-SOURCE-MISSING`（encode / materialize 同码同文案）。
            forceReal = true
            PACKED_STATS.sourceMissing += 1
            packedNote(PACKED_CODE_SOURCE_MISSING, event.type, seq, 'fromEvents')
          } else {
            const providerId = sourceStringIdOf(providerDict, provider)
            const modelId = sourceStringIdOf(modelDict, model)
            if (providerId === undefined || modelId === undefined) {
              // 本 build 的字典溢出（每边 4096）：同样只保这一条真身，**不抛**。
              forceReal = true
              PACKED_STATS.sourceDictOverflow += 1
              packedNote(PACKED_CODE_SOURCE_DICT_OVERFLOW, event.type, seq, 'fromEvents')
            } else {
              sourceSeqList.push(seq)
              sourcePairList.push((providerId << SOURCE_PAIR_BITS) | modelId)
            }
          }
        }
        if (event.type === 'tool/result' && !forceReal) {
          // `tool/result` 的 `callId` 必须**保真**：宿主按它把结果关联到 `tool/call`
          //（`ToolCallRecovery` / 统计投影 / token-meter 都读 `data.message.source.callId`）。
          // 旧骨架伪造成 `skeleton-<seq>` → 关联全失配。真身没有 → 保真身（**不填伪 id**）。
          const realCallId = source !== null && typeof source === 'object' ? source.callId : undefined
          const messageCallId = message !== null && typeof message === 'object' ? message.toolCallId : undefined
          const callId = typeof realCallId === 'string' && realCallId !== '' ? realCallId : messageCallId
          if (typeof callId !== 'string' || callId === '') {
            forceReal = true
            PACKED_STATS.toolCallIdMissing += 1
            packedNote(PACKED_CODE_TOOL_CALLID_MISSING, event.type, seq, 'fromEvents')
          } else {
            callSeqList.push(seq)
            callIdList.push(callId)
          }
        }
        // ---- P0：`assistant/message.data.usage` 折成标量列（token totals 的唯一来源）----
        if (event.type === 'assistant/message') {
          const usage = record?.usage
          if (usage !== null && typeof usage === 'object' && !Array.isArray(usage)) {
            const values = {}
            for (const key of Object.keys(usage)) {
              const value = usage[key]
              const kind = typeof value
              if (kind === 'string' || kind === 'number' || kind === 'boolean') values[key] = value
            }
            if (Object.keys(values).length > 0) {
              usageSeqList.push(seq)
              usageValueList.push(Object.freeze(values))
            }
          }
        }
          // ---- P0：`user/message.data.source` 折列（**只搬结构化短标量**，长文本仍属正文）
          // 红线：壳里不允许出现长度 >64 的字符串（`tools/probe-shell-sidecar.mjs` 的验收
          // 不变量，`callId`/`toolCallId` 除外）。`source.summary` 是文本摘要、`entries[].description`
          // 是展示文案 → **不搬**；`entries[].id/name` 等短标量照搬（skill 目录反查用的就是它们）。
          if (event.type === 'user/message') {
            const userSource = record?.source
            if (userSource !== null && typeof userSource === 'object' && !Array.isArray(userSource)) {
              const values = {}
              for (const key of Object.keys(userSource)) {
                if (key === 'kind') continue
                const value = userSource[key]
                if (key === 'entries' && Array.isArray(value)) {
                  const compact = []
                  for (const item of value) {
                    if (typeof item === 'string') { if (item.length <= 64) compact.push(item); continue }
                    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
                    const fields = {}
                    for (const fieldKey of Object.keys(item)) {
                      const fieldValue = item[fieldKey]
                      const fieldKind = typeof fieldValue
                      if (fieldKind === 'string') { if (fieldValue.length <= 64) fields[fieldKey] = fieldValue; continue }
                      if (fieldKind === 'number' || fieldKind === 'boolean') fields[fieldKey] = fieldValue
                    }
                    if (Object.keys(fields).length > 0) compact.push(Object.freeze(fields))
                  }
                  if (compact.length > 0) values.entries = Object.freeze(compact)
                  continue
                }
                const kind = typeof value
                if (kind === 'string') { if (value.length <= 64) values[key] = value; continue }
                if (kind === 'number' || kind === 'boolean') values[key] = value
              }
              if (Object.keys(values).length > 0) {
                messageSourceSeqList.push(seq)
                messageSourceValueList.push(Object.freeze(values))
              }
            }
          }
      }
      // ---- 2026-12-10 中间方案 A：`image/offload.data.targets` 结构列。
      // 壳的 `data` **只放 targets**（宿主 projection.js:16 要求恰一个键），壳标记走
      // `SHELL_MARKER` 旁路 + `shellMarkerSeqs` 位图，绝不再往 data 里塞 `__sfpShell`。
      if (event.type === 'image/offload' && isStructuralTargets(record?.targets)) {
        const compact = []
        for (const target of record.targets) {
          compact.push(Object.freeze({ seq: target.seq, imageIndexes: Object.freeze(target.imageIndexes.slice()) }))
        }
        offloadSeqList.push(seq)
        offloadTargetList.push(Object.freeze(compact))
      }
      // ---- 2026-12-10 中间方案 B：白名单工具的 `arguments` 内容列（其余工具仍 `''`）。
      // `tool/call` 的 arguments 是 JSON 字符串；`tool/ptc-dispatch` 是对象 → 列里存 JSON 字符串。
      // 超 `ARGS_KEEP_LIMIT` 只存前 N 个字符并记入 `argsTruncatedSeqs`（壳上标 `argumentsTruncated`）。
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch') {
        const toolName = record?.name
        if (typeof toolName === 'string' && ARGS_KEPT_TOOL_NAMES.includes(toolName)) {
          const rawArguments = record?.arguments
          let text
          if (typeof rawArguments === 'string') text = rawArguments
          else if (rawArguments !== null && typeof rawArguments === 'object') {
            try { text = JSON.stringify(rawArguments) } catch { text = undefined }
          }
          if (typeof text === 'string' && text.length > 0) {
            PACKED_STATS.argsKept += 1
            if (text.length > ARGS_KEEP_LIMIT) {
              PACKED_STATS.argsOversize += 1
              PACKED_STATS.argsTruncated += 1
              argsSeqList.push(seq)
              argsValueList.push(text.slice(0, ARGS_KEEP_LIMIT))
              argsTruncatedSeqs.add(seq)
            } else {
              argsSeqList.push(seq)
              argsValueList.push(text)
            }
          }
        }
      }
      // ---- 契约表驱动壳的**标量列**：只搬 `requiredPathsOf(type)` 里能取到的标量 ----
      // 不存任何正文/数组/对象；取不到就留空，出厂时由 `checkShellContract` 判（不合格不返回）。
      if (typeof event.type === 'string' && isContractShellable(event.type)) {
        if (event.type === 'tool/call') {
          const callId = record?.callId
          const name = record?.name
          if (typeof callId === 'string' && callId !== '' && typeof name === 'string' && name !== '') {
            const nameId = sourceStringIdOf(contractNameDict, name)
            if (nameId !== undefined) {
              toolCallSeqList.push(seq)
              toolCallIdList.push(callId)
              toolCallNameIdList.push(nameId)
            }
          }
        } else if (event.type === 'tool/ptc-dispatch') {
          const name = record?.name
          if (typeof name === 'string' && name !== '') {
            const nameId = sourceStringIdOf(contractNameDict, name)
            if (nameId !== undefined) {
              ptcSeqList.push(seq)
              ptcNameIdList.push(nameId)
            }
          }
        } else if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
          const start = record?.shadowedRange?.start
          const end = record?.shadowedRange?.end
          if (Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end >= 0) {
            shadowSeqList.push(seq)
            shadowStartList.push(start)
            shadowEndList.push(end)
          }
        }
        // ---- 契约壳的**通用标量列**（表驱动，低量类型）：按 `requiredPathsOf(type)` 只搬标量。
        // 覆盖 `tool/ptc-dispatch-start`（真机 ~12,000 条，空 data 拒绝的主犯）、
        // `request/context`、`session/end-seed`、`plan/mode`、`sandbox/mode`、`permission/preset`、
        // `agent-preset/selected`、`command/run`、`working-directory/change`、`session/title` 等。
        // `tool/call` / `tool/ptc-dispatch` 已有专用紧凑列，跳过以免重复存。
        if (event.type !== 'tool/call') {
          const required = requiredPathsOf(event.type)
          if (required.length > 0) {
            const values = {}
            for (const path of required) {
              if (path === '*' || path.includes('[]') || path === 'message' || path.startsWith('message.')) continue
              const value = readPathValue(record, path)
              const kind = typeof value
              // 红线：壳里不允许 >64 字符串（`tools/probe-shell-sidecar.mjs` 不变量）。
              // 超长标量不搬 → 该 REQUIRED 路径缺失 → 构造前闸门会拒绝该壳（回退真身）。
              if (kind === 'string') { if (value.length <= 64) writePathValue(values, path, value); continue }
              if (kind === 'number' || kind === 'boolean') writePathValue(values, path, value)
            }
            // `'*'` 类型（`model/selection` / `subagent/catalog` / `team/mode`）：宿主 spread 整份
            // data，契约里没有点路径可填 → 把真身 data 的**顶层标量**全部收进来（只收
            // string/number/boolean，且跳过红线里的 payload 键名；不存正文/数组/对象）。
            if (required.includes('*') && record !== null && typeof record === 'object' && !Array.isArray(record)) {
              for (const key of Object.keys(record)) {
                if (FORBIDDEN_SHELL_KEYS.includes(key)) continue
                const value = record[key]
                const kind = typeof value
                if (kind === 'string') { if (value.length <= 64) values[key] = value; continue }
                if (kind === 'number' || kind === 'boolean') values[key] = value
              }
            }
            if (Object.keys(values).length > 0) {
              requiredSeqList.push(seq)
              requiredValueList.push(Object.freeze(values))
            }
          }
        }
      }
      // ---- 表面操作：append 走 1B 列；replace 走稀疏旁路（+ sourceEventSeqs） ----
      const op = event.surfaceOp
      const replace = op !== null && typeof op === 'object' && !Array.isArray(op) ? op : undefined
      if (op === 'append') opKinds[seq] = OP_APPEND
      else if (replace !== undefined && replace.op === 'replace') opKinds[seq] = OP_REPLACE
      let extra
      if (replace !== undefined) {
        extra = { startSeq: replace.startSeq, endSeq: replace.endSeq, sourceEventSeqs: Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [] }
      } else if ((event.type === 'compaction/start' || event.type === 'compaction/end') && record?.turn === null) {
        // C-R4 ②：宿主 `session-format-v0-to-v1:330` 用 `nullableValue(turn, countValue)`，
        // `turn` **可以显式为 null**（真机 5+5 条）。turn 列只存数字，null 这个事实只能走 extras，
        // 否则这类条目会被 REQUIRED `turn` 拒绝成真身（白白回退）。
        extra = { turnNull: true }
      } else if (event.type === 'turn/end') {
        const kind = record?.reason?.kind
        if (typeof kind === 'string' && kind !== '') {
          // P0（客户端 `turn-error.ts:55 endFailure(event.data.reason)` 按 `reason.kind`
          // 判分支、按 `reason.error.code/message` 显示）→ 这两个标量也折进同一条 extras。
          // 其余 reason 字段（如 `reason`/`status`）仍缺失，见壳构造处注释。
          extra = { reasonKind: kind }
          const reasonError = record?.reason?.error
          if (reasonError !== null && typeof reasonError === 'object' && !Array.isArray(reasonError)) {
            if (typeof reasonError.code === 'string' && reasonError.code !== '') extra.reasonErrorCode = reasonError.code
            // 红线：壳里不允许 >64 字符串（`tools/probe-shell-sidecar.mjs` 不变量）。`message`
            // 是展示文案、常 >64 → **不搬**（客户端 `endFailure` 仍能按 `kind`/`error.code` 分支）。
            if (typeof reasonError.message === 'string' && reasonError.message.length <= 64) extra.reasonErrorMessage = reasonError.message
          }
        } else {
          // 真身 `turn/end` 没有可还原的 `reason.kind`：**不许壳化**——宿主折叠投影
          // （`dsh-api-session-controller/lib/index.js:501`）裸读 `event.data.reason.kind`，
          // 缺键即 `TypeError`（真机 resume 直接失败）。这一条**强制真身**（由调用方按需取），
          // 计数保留；**绝不**补 `completed` / `interrupted` 之类假值。
          forceReal = true
          turnEndMissingReason += 1
          PACKED_STATS.turnEndMissingReason += 1
          packedNote(PACKED_CODE_TURNEND_REASON_MISSING, event.type, seq, 'fromEvents')
        }
      }
      // ## 信封 `ignorable` 与 replace 跨度**正交**（S-1 修复：两者必须可共存）
      //
      // 早先这里是 `} else if (event.ignorable === true)`，与上面的 `replace` 分支
      // **互斥**：一条「未知插件记录 + `surfaceOp:{op:'replace'}`」先命中 replace 分支，
      // 到不了这里 → `extra.ignorable` 永不写入 → 壳上缺 `ignorable` 键。宿主
      // `surfaceOpOf`（dsh-session/src/surface.ts:306）对**未知类型**只在
      // `ignorable === true` 时放过 `surfaceOp`/`sourceEventSeqs`，丢键后变成
      // 「非 surface-eligible 类型携带 surfaceOp」→ `Session.fromRestore` 抛
      // `is not surface-eligible and cannot carry surfaceOp`（**会话打不开**）；
      // 同时 `pluginRecordOf`（同目录 index.ts:514-517）要求 `ignorable === true`，
      // 读回一律 `undefined`（cot-translation 写后校验 `TRANSLATION_STORAGE_ERROR`）。
      //
      // 参考实现：`lib/compact-log.js:2226-2234` 的 `_build` 把 `surfaceOp` 与
      // `ignorable` **分列独立还原**（`ops` 与 `ignorable` 两个独立事实集）。这里同理：
      // `ignorable` 是**信封标量**，与 replace / turnNull / reasonKind 这些**槽位事实**
      // 互不替代，所以必须在所有槽位分支之后**无条件**叠加，不能挂在 else-if 上。
      //
      // 键集合口径：真身只在 `ignorable === true` 时才有该键；`false`/缺省**不加键**
      // （宿主 `assertSessionEventEnvelope` 只接受 `true` 或缺省，写 `false` 整份 seed 被拒）。
      if (event.ignorable === true) {
        extra = extra === undefined ? { ignorable: true } : { ...extra, ignorable: true }
      }
      // ---- 裁定 1A：记**真 `message.id`**（壳必须保留它；`skeleton-<seq>` 会打断
      // message-feedback 定位与 developer↔toolHistory 配对）。与 `reasonKind` 同机制：
      // 复用按 seq 的稀疏 extras，只存一个 id 字符串（~36B/条），不存任何正文。
      // 覆盖 4 类 surface 消息事件（`user/message` 取 `data.id`，其余取 `data.message.id`）；
      // `system/message` 同样有 host 必填的 `message.id`，一并记（否则该类型只能回退真身）。
      let messageId
      if (typeof event.type === 'string' && ROLE_BY_TYPE[event.type] !== undefined) {
        // 真机事件形状并不统一：`user/message` 的 id 在 `data.id`；其余消息类在
        // `data.message.id`。两者**互为回退**，再回退真身顶层的 `event.id`。
        const dataId = typeof record?.id === 'string' && record.id !== '' ? record.id : undefined
        const nestedId = typeof record?.message?.id === 'string' && record.message.id !== '' ? record.message.id : undefined
        const eventId = typeof event.id === 'string' && event.id !== '' ? event.id : undefined
        const preferred = event.type === 'user/message'
          ? (dataId ?? nestedId ?? eventId)
          : (nestedId ?? dataId ?? eventId)
        if (preferred !== undefined) messageId = preferred
        else {
          // 取不到：把「三种来源是否为空」挂在**这条** extras 上（只有缺 id 的条才有，量小），
          // 供 `buildShellOf` 打 `SFP-PACKED-MSGID-MISSING`（tried=…）用——拒绝必须可诊断。
          const tried = `data.id:${dataId !== undefined ? 1 : 0},message.id:${nestedId !== undefined ? 1 : 0},event.id:${eventId !== undefined ? 1 : 0}`
          extra = extra === undefined ? { msgIdTried: tried } : { ...extra, msgIdTried: tried }
        }
      }
      if (messageId !== undefined) {
        extra = extra === undefined ? { messageId } : { ...extra, messageId }
      }
      if (extra !== undefined) extras.set(seq, extra)
      // `forceReal`（类型不可壳化 / kind 溢出 / 字典溢出 / 缺 provider·model / 缺 callId）
      // 与物化集合：该条**该有真身**，但前缀真身一律不驻留 → 只记「属于物化集合」的事实
      // （位图），取数由调用方按需读盘（`materialize` 抛 `ShellNeedsFetchError`）。
      if (materialized.has(seq) || forceReal) payloadSeqs.add(seq)
    }
    // turn 列窄化：按 1024 条一块存基准（Uint16）+ 块内相对量（Uint8）。
    // turn 在同一块内几乎不涨，多数事件 delta=0；涨多了进 turnOverflow。
    const turnBaseSet = new Uint8Array(blocks)
    for (let seq = 0; seq < length; seq += 1) {
      if (turns[seq] === NO_TURN) continue
      const block = Math.floor(seq / TIME_BLOCK)
      if (turnBaseSet[block] === 0) {
        turnBlocks[block] = turns[seq]
        turnBaseSet[block] = 1
      }
    }
    for (let seq = 0; seq < length; seq += 1) {
      if (turns[seq] === NO_TURN) continue
      const block = Math.floor(seq / TIME_BLOCK)
      const delta = turns[seq] - turnBlocks[block]
      if (delta >= 0 && delta < 0xff) turnDeltas[seq] = delta
      else turnOverflow.set(seq, turns[seq])
    }
    turns = undefined
    return new ShellSidecar({
      length, typeIds, timeBlocks, timeDeltas, turnBlocks, turnDeltas, steps, sourceIds,
      typeNames: localTypeDict.names,
      sourceSeqs: Int32Array.from(sourceSeqList),
      sourcePairs: Uint32Array.from(sourcePairList),
      callSeqs: Int32Array.from(callSeqList),
      callIds: callIdList,
      contractNames: contractNameDict.names,
      toolCallSeqs: Int32Array.from(toolCallSeqList),
      toolCallIds: toolCallIdList,
      toolCallNameIds: Uint16Array.from(toolCallNameIdList),
      ptcSeqs: Int32Array.from(ptcSeqList),
      ptcNameIds: Uint16Array.from(ptcNameIdList),
      shadowSeqs: Int32Array.from(shadowSeqList),
      shadowStarts: Uint32Array.from(shadowStartList),
      shadowEnds: Uint32Array.from(shadowEndList),
      requiredSeqs: Int32Array.from(requiredSeqList),
      requiredValues: requiredValueList,
      usageSeqs: Int32Array.from(usageSeqList),
      usageValues: usageValueList,
      messageSourceSeqs: Int32Array.from(messageSourceSeqList),
      messageSourceValues: messageSourceValueList,
      offloadSeqs: Int32Array.from(offloadSeqList),
      offloadTargets: offloadTargetList,
      argsSeqs: Int32Array.from(argsSeqList),
      argsValues: argsValueList,
      argsTruncatedSeqs,
      turnEndMissingReason,
      kindNames: kindDict.names,
      providerNames: providerDict.names,
      modelNames: modelDict.names,
      opKinds,
      timeOverflow, turnOverflow, stepOverflow, extras, payloadSeqs, tailEvents, lruCapacity,
      timeMissing,
      expectedTotalLength,
      expectedTailLength,
      lastSeqByType,
    })
  }

  /**
   * 取 assistant/message 的 provider/model 稀疏对（Int32Array seq 上二分）。
   *
   * @param {number} seq - 事件 seq。
   * @returns {number | undefined} `(providerId << 12) | modelId`；没有则 `undefined`。
   */
  sourcePairOf(seq) {
    const seqs = this.sourceSeqs
    let lo = 0
    let hi = seqs.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const value = seqs[mid]
      if (value === seq) return this.sourcePairs[mid]
      if (value < seq) lo = mid + 1
      else hi = mid - 1
    }
    return undefined
  }

  /**
   * 取 `tool/result` 的**真实** `callId`（`callSeqs` 上二分）。
   *
   * @param {number} seq - 事件 seq。
   * @returns {string | undefined} 真 `callId`；没有则 `undefined`（不造 `skeleton-<seq>`）。
   */
  callIdOf(seq) {
    const seqs = this.callSeqs
    let lo = 0
    let hi = seqs.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const value = seqs[mid]
      if (value === seq) return this.callIds[mid]
      if (value < seq) lo = mid + 1
      else hi = mid - 1
    }
    return undefined
  }

  /**
   * 取缓存的 `{ kind }` source 对象（**只按真实 kind 造，不按 type 猜**）。
   *
   * @param {string} kind - 真实 `source.kind`。
   * @returns {object} 冻结的 source 对象。
   */
  sourceOfKind(kind) {
    const cached = this.kindSources.get(kind)
    if (cached !== undefined) return cached
    const source = Object.freeze({ kind })
    this.kindSources.set(kind, source)
    return source
  }

  /** 该 seq 是否是「前缀真身在内存」（恒 `false`：前缀真身一律不驻留，仅为 API 兼容保留）。 */
  isRow(seq) {
    return this.rows.has(seq)
  }

  /** 该 seq 是否**属于物化集合**（事实集；真身可能不在内存，需要按需取数）。 */
  isPayload(seq) {
    return this.payloadSeqs.has(seq)
  }

  /**
   * 该 seq 是否「属于物化集合但不在内存」→ 调用方需要**按需取数**。
   *
   * @param {number} seq - 绝对 seq。
   * @returns {boolean} 需要外部读盘。
   */
  needsFetchOf(seq) {
    return Number.isInteger(seq) && seq >= 0 && seq < this.length && this.payloadSeqs.has(seq)
  }

  /**
   * 取第 seq 条事件。双滑窗语义：
   *
   * - `seq >= boundary`（**尾部窗口**）→ 返回调用方 `tailEvents` 里的真身**引用**（同步）；
   * - `seq < boundary` 且**属于物化集合**（历史窗口）→ 抛 {@link ShellNeedsFetchError}
   *   （`needsFetch: true`）：**绝不返回骨架冒充真身、绝不造值**，由调用方读盘；
   * - `seq < boundary` 且不在物化集合 → 返回骨架（这是壳的**应有**形态）。
   *
   * @param {number} seq - 下标。
   * @returns {object | undefined} 事件（骨架 / 尾部真身）；越界 `undefined`。
   * @throws {ShellNeedsFetchError} 前缀真身不在内存。
   * @throws {ShellDataUnmaterializedError} 前缀「该有真身却不可壳化」等 fail-closed 情形。
   */
  materialize(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.totalLength) return undefined
    // ---- 窗口 1：`seq >= boundary`（surface 及之后）**只许真实数据**：直接返回调用方
    // 持有的尾部真身引用（不复制、不合成、任何一个字段都不裁剪）。
    if (seq >= this.boundary) {
      // C-R9-2：tail 从 source 现取（容器 rebase/push 立即可见），无 source 时回退字段。
      const tail = this.tailEventsOf()
      if (tail === null) return undefined
      const tailEvent = tail[seq - this.boundary]
      if (tailEvent === undefined || tailEvent === null) return undefined
      // C-R9-2：tail source 与边界不一致时索引会整体偏移 → **绝不返回错事件**（宁 undefined）。
      // 不一致本身已在 `tailEventsOf()` 里打码 + 计数（`SFP-TAIL-SOURCE-MISMATCH`）。
      if (tailEvent.seq !== seq) return undefined
      return tailEvent
    }
    // stale 闸只对前缀区生效：尾部真身本来就在内存中，不能因为列过期被拒。
    if (this._columnsStale === true) {
      this.materializeStaleSkipped += 1
      PACKED_STATS.materializeStaleSkipped = (PACKED_STATS.materializeStaleSkipped ?? 0) + 1
      const staleType = this.typeNames?.[this.typeIds[seq]] ?? typeNameOf(this.typeIds[seq])
      // stale 的语义是回退真身；readAt 只对 needsFetch 才走 fetchRange，不能返回 undefined（会变 HOLE）。
      throw new ShellNeedsFetchError(seq, staleType, 'columns-stale') //#FSP:1C56E
    }
    // ---- 窗口 2：前缀（历史窗口）**零真身驻留** ----
    const cached = this.cache.get(seq)
    if (cached !== undefined) {
      this.cacheHits += 1
      // 命中必须刷新 LRU 顺序（此前是 FIFO，热壳会被冷壳挤掉）。
      this.cache.delete(seq)
      this.cache.set(seq, cached)
      // C-R8-1：缓存里的壳在克隆/rebuild 后可能丢了 Symbol → 出口处按位图补一次。
      return this.restoreShellMarker(cached)
    }
    const type = this.typeNames?.[this.typeIds[seq]] ?? typeNameOf(this.typeIds[seq])
    if (this.payloadSeqs.has(seq)) {
      // 前缀真身不在内存：发**明确信号**，由调用方按需读盘（不许拿骨架顶替）。
      this.payloadFetchNeeded += 1
      PACKED_STATS.payloadFetchNeeded += 1
      throw new ShellNeedsFetchError( //#FSP:1C8E2
        seq,
        type,
        `session-firstpaint: prefix payload seq ${seq} (${type}) is not resident`
          + '（双滑窗：历史窗口按页现读、翻走即丢）; caller must fetch it on demand at=lib/packed-shell.js:materialize',
      )
    }
    if (CONSTRUCT_TYPES.has(type)) {
      this.unmaterialized += 1
      throw new ShellDataUnmaterializedError( //#FSP:1CA60
        `session-firstpaint: construct-time event seq ${seq} (${type}) must be materialized, not skeletonized`,
        { seq, type },
      )
    }
    if (!SHELLABLE_TYPES.has(type)) {
      // 表外/不可忠实表达的类型：**不许造 `{}`**（旧实现就是在下面兜底成空 data）。
      // `fromEvents` 已把这类事件强制真身，正常不可达；走到这里只可能是列被改坏。
      this.unmaterialized += 1
      PACKED_STATS.skeletonUnfaithful += 1
      packedNote(PACKED_CODE_UNSHELLABLE_TYPE, type, seq, 'materialize')
      throw new ShellDataUnmaterializedError( //#FSP:1CCCD
        `session-firstpaint: event seq ${seq} (${type}) has no faithful skeleton form; refusing to invent data`,
        { seq, type },
      )
    }
    const extra = this.extras.get(seq)
    const reasonKind = typeof extra?.reasonKind === 'string' ? extra.reasonKind : ''
    if (type === 'turn/end' && reasonKind === '') {
      // 宿主 schema 里 `turn/end.reason` **必填**，且折叠投影裸读 `event.data.reason.kind`
      //（`dsh-api-session-controller/lib/index.js:501`）→ 产出缺 `reason` 的壳会让真机 resume
      // 直接 `TypeError`。**不许物化成壳**（也不许补 `completed`/`interrupted` 假值）：
      // 正常路径上 `fromEvents` 已把这类条目强制真身（走 `ShellNeedsFetchError`），
      // 走到这里说明列/事实集被改坏 → fail-closed。
      this.unmaterialized += 1
      this.unknownReasonKinds += 1
      PACKED_STATS.unknownReasonKinds += 1
      throw new ShellDataUnmaterializedError( //#FSP:1D0A8
        `session-firstpaint: turn/end seq ${seq} has no restorable data.reason.kind;`
          + ' refusing to emit a shell without reason'
          + '（宿主折叠投影裸读 event.data.reason.kind，缺键即 TypeError）'
          + ' at=lib/packed-shell.js:materialize',
        { seq, type },
      )
    }
    // **一律从本 build 的 `kindNames` 还原真实 kind**：不许按 type 硬编码（`compact-checkpoint`
    // 曾被伪造成 `user`，`runtime-context` / `dsh-mnemon` 根本进不来）。
    const kindId = this.sourceIds[seq]
    let kindName = ''
    if (kindId !== KIND_ID_NONE) {
      const restored = this.kindNames[kindId]
      if (typeof restored === 'string') kindName = restored
      else {
        // 列损坏（索引超出本 build 字典）：不改值、不猜 kind —— 记唯一码后按「无显式 kind」降级。
        PACKED_STATS.sourceKindOverflow += 1
        packedNote(PACKED_CODE_SOURCE_KIND_UNKNOWN, type, seq, 'materialize')
      }
    }
    const pair = this.sourcePairOf(seq)
    const provider = pair === undefined ? undefined : this.providerNames[pair >>> SOURCE_PAIR_BITS]
    const model = pair === undefined ? undefined : this.modelNames[pair & SOURCE_PAIR_MASK]
    if (type === 'assistant/message'
      && (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '')) {
      // 正常**不可达**：`fromEvents` 已把缺 provider/model 的 assistant 事件强制真身。
      // 万一走到这里也**不抛、不造值**：省略 provider/model 键，只记唯一码 + 计数。
      PACKED_STATS.sourceMissing += 1
      packedNote(PACKED_CODE_SOURCE_MISSING, type, seq, 'materialize')
    }
    // `tool/result` 的**真实** `callId`（列里存的）；缺了省略两个键，**不造 `skeleton-<seq>`**。
    const callId = type === 'tool/result' ? this.callIdOf(seq) : undefined
    if (type === 'tool/result' && (typeof callId !== 'string' || callId === '')) {
      // 正常**不可达**：`fromEvents` 已把缺 callId 的 tool/result 强制真身。
      PACKED_STATS.toolCallIdMissing += 1
      packedNote(PACKED_CODE_TOOL_CALLID_MISSING, type, seq, 'materialize')
    }
    const event = this.buildShellOf(seq, type, extra, reasonKind, kindName, provider, model, callId, true)
    if (event === undefined) {
      // 壳构造不出来（缺**真** `message.id` / 缺 kind / 缺 provider·model / 缺 callId）：
      // **不造假、不缓存**，返回 `undefined` 由调用方按需取真身（裁定 1A）。
      this.unmaterialized += 1
      return undefined
    }
    this.applyShellMarker(seq, event)
    this.cache.set(seq, event)
    if (this.cache.size > this.lruCapacity) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    // C-R8-1：出口统一补一次旁路标记（幂等；`applyShellMarker` 已在 acceptShell 里打过，
    // 这里保证"凡从本 sidecar 出去的事件对象都被 SHELL_MARKS 登记 + 位图事实"）。
    return this.restoreShellMarker(event)
  }

  /**
   * 用**已解码**的列值造壳（本文件唯一调用 `skeletonEventOf` 的地方，两条入口共用：
   * `materialize` 与纯壳入口 `shellAt`）。
   *
   * **无副作用**：不抛、不计数、不读 payload、不写 LRU。
   *
   * @param {number} seq - 前缀 seq。
   * @param {string} type - 事件类型（列里还原的）。
   * @param {object | undefined} extra - 稀疏旁路（replace / reasonKind / ignorable / sourceEventSeqs）。
   * @param {string} reasonKind - `turn/end` 的 reason.kind（`''` = 无）。
   * @param {string} kindName - 真实 `source.kind`（`''` = 无显式 kind）。
   * @param {string | undefined} provider - assistant 的 provider（列里还原的）。
   * @param {string | undefined} model - assistant 的 model（列里还原的）。
   * @param {string | undefined} callId - `tool/result` 的真实 callId。
   * @returns {object | undefined} 壳事件（`skeletonEventOf` 不可壳化时 `undefined`）。
   */
  buildShellOf(seq, type, extra, reasonKind, kindName, provider, model, callId, requireKind) {
    const messageId = typeof extra?.messageId === 'string' && extra.messageId !== '' ? extra.messageId : undefined
    const shell = skeletonEventOf({
      type,
      seq,
      time: this.timeOf(seq),
      turn: this.turnOf(seq),
      step: this.stepOf(seq),
      kindName,
      sourceOfKind: (kind) => this.sourceOfKind(kind),
      provider,
      model,
      callId,
      messageId,
      reasonKind,
      // P0 折列：`turn/end.reason.error` 两个标量 + `assistant.usage` + `user.source` 结构化字段。
      reasonErrorCode: typeof extra?.reasonErrorCode === 'string' ? extra.reasonErrorCode : undefined,
      reasonErrorMessage: typeof extra?.reasonErrorMessage === 'string' ? extra.reasonErrorMessage : undefined,
      usage: type === 'assistant/message' ? this.usageOf(seq) : undefined,
      sourceExtras: type === 'user/message' ? this.messageSourceOf(seq) : undefined,
      opKind: this.opKinds[seq],
      replace: extra,
      sourceEventSeqs: Array.isArray(extra?.sourceEventSeqs) ? extra.sourceEventSeqs : undefined,
      ignorable: extra?.ignorable,
      // 区间不变量：合成只允许 `seq < boundary`；`skeletonEventOf` 会再自查一次。
      boundary: this.boundary,
      requireKind: requireKind === true,
    })
    // 裁定 1A 计数：消息类壳「带真 id 出厂」/「因缺真 id 回退真身」（拒绝必须可诊断）。
    if (ROLE_BY_TYPE[type] !== undefined) {
      if (messageId === undefined) {
        this.shellsMissingId += 1
        PACKED_STATS.shellsMissingId += 1
        PACKED_STATS.msgIdMissByType[type] = (PACKED_STATS.msgIdMissByType[type] ?? 0) + 1
        const tried = typeof extra?.msgIdTried === 'string' ? extra.msgIdTried : 'data.id:?,message.id:?,event.id:?'
        packedNote(PACKED_CODE_MSGID_MISSING, type, seq, 'buildShellOf', `tried=${tried}`)
      } else if (shell !== undefined) {
        this.shellsWithRealId += 1
        PACKED_STATS.shellsWithRealId += 1
      }
    }
    return shell
  }

  /** 时间列还原（块基准 + 块内相对 `uint32`；溢出走旁路）。 */
  timeOf(seq) {
    if (this.timeMissing?.has(seq)) return undefined
    const blockTime = this.timeBlocks[Math.floor(seq / TIME_BLOCK)]
    return this.timeOverflow.get(seq) ?? (blockTime + this.timeDeltas[seq])
  }

  /** `turn` 列还原（块基准 + 块内 delta；无 = `undefined`）。 */
  turnOf(seq) {
    const overflow = this.turnOverflow.get(seq)
    if (overflow !== undefined) return overflow
    if (this.turnDeltas[seq] === 0xff) return undefined
    return this.turnBlocks[Math.floor(seq / TIME_BLOCK)] + this.turnDeltas[seq]
  }

  /** `step` 列还原（`0xFF` = 无）。 */
  stepOf(seq) {
    const overflow = this.stepOverflow.get(seq)
    if (overflow !== undefined) return overflow
    return this.steps[seq] === NO_STEP ? undefined : this.steps[seq]
  }

  /** @returns {string | undefined} `tool/call` 的真实 `name`（列里存的）。 */
  contractNameOf(seq) {
    const at = indexOfSeq(this.toolCallSeqs, seq)
    if (at < 0) return undefined
    const name = this.contractNames[this.toolCallNameIds[at]]
    return typeof name === 'string' && name !== '' ? name : undefined
  }

  /** @returns {{ callId: string, name: string } | undefined} `tool/call` 的两个必读标量。 */
  toolCallOf(seq) {
    const at = indexOfSeq(this.toolCallSeqs, seq)
    if (at < 0) return undefined
    const callId = this.toolCallIds[at]
    const name = this.contractNames[this.toolCallNameIds[at]]
    if (typeof callId !== 'string' || callId === '' || typeof name !== 'string' || name === '') return undefined
    return Object.freeze({ callId, name })
  }

  /** @returns {string | undefined} `tool/ptc-dispatch` 的真实 `name`。 */
  ptcNameOf(seq) {
    const at = indexOfSeq(this.ptcSeqs, seq)
    if (at < 0) return undefined
    const name = this.contractNames[this.ptcNameIds[at]]
    return typeof name === 'string' && name !== '' ? name : undefined
  }

  /** @returns {{ start: number, end: number } | undefined} `compaction/*` 的 `shadowedRange`。 */
  shadowRangeOf(seq) {
    const at = indexOfSeq(this.shadowSeqs, seq)
    if (at < 0) return undefined
    return Object.freeze({ start: this.shadowStarts[at], end: this.shadowEnds[at] })
  }

  /**
   * 契约表驱动壳的 `data`：**只放列里能取到的标量**（`turn`/`step` + 三个专门列）。
   * 其余必读路径不编造；能不能合格由 `checkShellContract` 在出厂前判。
   *
   * @param {number} seq - 前缀 seq。
   * @param {string} type - 事件类型。
   * @returns {object | undefined} 标量 data；该类型必需的标量列缺失时 `undefined`。
   */
  contractDataOf(seq, type) {
    // ## 区间不变量（2026-12-10）：`contractDataOf` **只**为前缀区服务。
    // `seq >= boundary`（surface 及之后）必须是真实数据，任何字段不许清空/合成 →
    // 直接返回 `undefined`（调用方拿真身），绝不在这一侧裁剪字段。
    if (shellRegionOf(seq, this.boundary) !== 'prefix') return undefined
    const data = {}
    const turn = this.turnOf(seq)
    if (turn !== undefined) data.turn = turn
    // C-R4 ②：`compaction/start|end` 的 `turn` 允许显式 null（宿主 `nullableValue`）；
    // 列里只存数字，null 的事实走 extras（见 `fromEvents`），这里原样还原成 `null`。
    else if (this.extras.get(seq)?.turnNull === true) data.turn = null
    const step = this.stepOf(seq)
    if (step !== undefined) data.step = step
    if (type === 'tool/call') {
      const entry = this.toolCallOf(seq)
      if (entry === undefined) return undefined
      data.callId = entry.callId
      data.name = entry.name
    } else if (type === 'tool/ptc-dispatch') {
      const name = this.ptcNameOf(seq)
      if (name === undefined) return undefined
      data.name = name
    } else if (type === 'compaction/summary' || type === 'compaction/prune') {
      const range = this.shadowRangeOf(seq)
      if (range === undefined) return undefined
      data.shadowedRange = range
    } else if (type === 'image/offload') {
      // 2026-12-10 中间方案：`data` **只放 targets**（宿主 projection.js:16 要求恰一个键）；
      // 壳标记不进 data（`SHELL_MARKER` 旁路 + `shellMarkerSeqs` 位图）。
      const targets = this.offloadTargetsOf(seq)
      if (targets === undefined) return undefined
      data.targets = targets
    }
    // 通用标量列（表驱动）：补上该类型其余 REQUIRED 标量（`tool/ptc-dispatch-start` 的
    // 4 个 callId/name、`request/context.contextWindow`、`compaction/*.shadowedTokenCount`、
    // `plan/mode.active`、`sandbox/mode.mode` …… 取到什么填什么，取不到交给构造前闸门）。
    if (type !== 'tool/call') {
      const required = this.requiredValuesOf(seq)
      if (required !== undefined) Object.assign(data, required)
    }
    // ## `arguments` 的形态（2026-12-10 中间方案；**只属于前缀区**）
    // - **必须是字符串**：客户端 `dsh-client-ui-chat:conversation-nodes/tool.ts:47 argsRaw: string`，
    //   `PartialArguments.fromText({})` 不抛但算出 `#size=NaN` → 工具卡片参数静默消失；
    // - **白名单工具保留内容**（`ARGS_KEPT_TOOL_NAMES`）：从 `argsSeqs/argsValues` 列还原；
    //   超 `ARGS_KEEP_LIMIT` 的只给前 N 个字符并标 `argumentsTruncated: true`；
    // - 其余工具（以及 `tool/ptc-dispatch-start`）仍是 `''`（体积目标不变）；
    // - **区间约束**：这里的"清空/裁剪"只在 `seq < boundary` 成立。`surface` 区不走壳、
    //   不裁剪任何字段（真身全字段）。
    if (type === 'tool/call' || type === 'tool/ptc-dispatch') {
      const keptArguments = this.argumentsOf(seq)
      data.arguments = typeof keptArguments === 'string' ? keptArguments : ''
      if (this.argsTruncatedSeqs.has(seq)) data.argumentsTruncated = true
    } else if (type === 'tool/ptc-dispatch-start') {
      data.arguments = ''
    }
    return data
  }

  /**
   * 取该 seq 的**通用标量对象**（`requiredSeqs` 上二分）。
   *
   * @param {number} seq - 前缀 seq。
   * @returns {object | undefined} 冻结的标量对象；列里没有则 `undefined`。
   */
  requiredValuesOf(seq) {
    const at = indexOfSeq(this.requiredSeqs, seq)
    return at < 0 ? undefined : this.requiredValues[at]
  }

  /** @returns {object | undefined} `assistant/message.data.usage`（列里折好的标量对象）。 */
  usageOf(seq) {
    const at = indexOfSeq(this.usageSeqs, seq)
    return at < 0 ? undefined : this.usageValues[at]
  }

  /** @returns {object | undefined} `user/message.data.source` 的额外字段（标量 + `entries`）。 */
  messageSourceOf(seq) {
    const at = indexOfSeq(this.messageSourceSeqs, seq)
    return at < 0 ? undefined : this.messageSourceValues[at]
  }

  /**
   * @param {number} seq - 前缀 seq。
   * @returns {ReadonlyArray<object> | undefined} `image/offload.data.targets`（冻结结构数组）。
   */
  offloadTargetsOf(seq) {
    const at = indexOfSeq(this.offloadSeqs, seq)
    return at < 0 ? undefined : this.offloadTargets[at]
  }

  /**
   * @param {number} seq - 前缀 seq。
   * @returns {string | undefined} 白名单工具的 `arguments` 字符串（列里没有 = 该条给 `''`）。
   */
  argumentsOf(seq) {
    const at = indexOfSeq(this.argsSeqs, seq)
    return at < 0 ? undefined : this.argsValues[at]
  }

  /**
   * 给壳对象打上**旁路壳标记**（`SHELL_MARKS` WeakSet + `shellMarkerSeqs` 位图）。
   *
   * 这是 2026-12-10 中间方案的核心：`image/offload` 的 `data` 里不能放任何标记键，但
   * 「这条是壳」的事实必须跨克隆可恢复 → 事实集放在 sidecar 上（位图），壳对象上放标记。
   * 标记是 **`WeakSet`**（issue #10.1：自有 Symbol 会让宿主 `snapshotJsonValue` 返回
   * undefined → fork 必崩）。
   * 若该 seq **已在位图里**而壳对象上没有标记（典型：容器重建/克隆后丢了标记），
   * 就算一次 `shellMarkerFromColumn`（从列恢复）。
   *
   * @param {number} seq - 壳的 seq。
   * @param {object} event - 壳对象（就地登记进 `SHELL_MARKS`，**不写任何自有键**）。
   * @returns {object} 同一个 event。
   */
  applyShellMarker(seq, event) {
    if (event === null || typeof event !== 'object') return event
    const fromColumn = this.shellMarkerSeqs.has(seq) && !isShellMarked(event)
    // ## issue #10.1：标记**只能**进 WeakSet，绝不写自有键
    //
    // 旧实现 `event[SHELL_MARKER] = true` 会让宿主 `snapshotJsonValue` 返回 undefined
    // → `Session.create(seed)` / `store.fork()` 必崩（见 `SHELL_MARKER` 注释）。
    // WeakSet 对 `Reflect.ownKeys` / 序列化 / 深拷贝完全不可见，语义等价。
    SHELL_MARKS.add(event)
    this.shellMarkerSeqs.add(seq)
    if (fromColumn) {
      this.shellMarkerFromColumn += 1
      PACKED_STATS.shellMarkerFromColumn += 1
    }
    return event
  }

  /**
   * **跨克隆恢复**壳标记（C-R8-1 的接线点）：容器/导出路径重建事件对象后调用。
   *
   * 判据优先级：`shellMarkerSeqs` 位图（**事实集**）→ 可选 `conservative`（位图不可用，
   * 例如跨会话复制/冷启动）。恢复动作 = `SHELL_MARKS` WeakSet 登记 + `markSkeleton`
   * （让 `isSkeletonEvent` 一致），并计数 `shellMarkerRestored`；恢复失败（对象冻结/代理）
   * 计数 `shellMarkerRestoreMissed` + 打码 `SFP-PACKED-SHELL-MARKER-MISSED` —— 调用方必须把
   * 该条当壳处理，不许当真身。
   *
   * @param {object} event - 可能是壳、但已丢标记的事件对象。
   * @param {{ conservative?: boolean }} [options] - `conservative` = 位图不可用时保守判壳。
   * @returns {object} 同一个 event。
   */
  restoreShellMarker(event, options) {
    if (event === null || typeof event !== 'object') return event
    if (isShellMarked(event)) {
      // 已带标记：只补事实集（跨克隆的壳对象可能由调用方克隆而来）。
      if (Number.isInteger(event.seq)) this.shellMarkerSeqs.add(event.seq)
      return event
    }
    const conservative = options !== null && typeof options === 'object' && options.conservative === true
    const known = Number.isInteger(event.seq) && this.shellMarkerSeqs.has(event.seq)
    if (!known && !conservative) return event
    try {
      // ## issue #10.1：`markSkeleton(event)` 只往 WeakSet 里登记（不写自有键）；
      // `applyShellMarker` 同样只进 `SHELL_MARKS`。两者都不可能污染对象。
      this.applyShellMarker(event.seq, event)
      markSkeleton(event)
      this.shellMarkerRestored += 1
      PACKED_STATS.shellMarkerRestored += 1
      if (!known) {
        // ## 保守分支的**唯一发射点**（seal-audit 曾报本码"无发射点"——位图不可用
        // （跨会话复制/冷启动）时这里就是它的产生处；同时计数 `shellMarkerConservative`，
        // 不再只有常量没有出口）。
        this.shellMarkerConservative += 1
        PACKED_STATS.shellMarkerConservative += 1
        packedNote(PACKED_CODE_SHELL_MARKER_CONSERVATIVE, event.type, event.seq, 'restoreShellMarker', `bitmap-missing size=${this.shellMarkerSeqs.size}`)
      }
      return event
    } catch {
      // 对象不可写（冻结/代理）→ 响亮记一次"恢复失败"，调用方按壳处理。
      this.shellMarkerRestoreMissed += 1
      PACKED_STATS.shellMarkerRestoreMissed += 1
      packedNote(PACKED_CODE_SHELL_MARKER_MISSED, event.type, event.seq, 'restoreShellMarker', 'frozen-or-proxy')
      return event
    }
  }

  /**
   * **批量恢复**（容器重建/`snapshotEvents`/导出路径的统一入口）：按位图给一串事件补壳标记。
   *
   * @param {Iterable<object>} events - 重建后的事件对象。
   * @param {{ conservative?: boolean }} [options] - 传给 {@link ShellSidecar#restoreShellMarker}。
   * @returns {number} 本次**新恢复**的条数。
   */
  restoreShellMarkers(events, options) {
    if (events === null || typeof events !== 'object') return 0
    const before = this.shellMarkerRestored
    for (const event of events) this.restoreShellMarker(event, options)
    return this.shellMarkerRestored - before
  }

  /**
   * 把**本 sidecar 已知的壳位点**全部重新打标（`rebuildColumns` 采用 rebuilt 后调用）：
   * 位图并集 + 缓存里的壳对象补标记。返回新恢复条数。
   *
   * @returns {number} 本次新恢复的条数。
   */
  restoreCachedShellMarkers() {
    const before = this.shellMarkerRestored
    if (this.cache !== null && typeof this.cache === 'object' && typeof this.cache.values === 'function') {
      for (const shell of this.cache.values()) this.restoreShellMarker(shell)
    }
    return this.shellMarkerRestored - before
  }

  /** @param {number} seq - seq。 @returns {boolean} 该 seq 是否是壳（位图事实集）。 */
  isShellMarkerSeq(seq) {
    return this.shellMarkerSeqs.has(seq)
  }

  /**
   * 区间判据（**唯一口径**，转调 `shell-contract.shellRegionOf`）。
   *
   * @param {number} seq - 绝对 seq。
   * @returns {'prefix' | 'surface' | 'invalid' | 'unknown'} `prefix` = 只许壳；`surface` = 只许真身。
   */
  regionOf(seq) {
    return shellRegionOf(seq, this.boundary)
  }

  /**
   * **总长度**（C-R9-2：改成 getter，read-through）：`boundary + tail.length`。
   *
   * 有 tail source（容器）时每次**现取**容器 `tailEvents` 的长度 → 容器 rebase/push 之后
   * 立即一致；没有 source 时退回 `this.tailEvents`（纯 packed 行为与改前一致）。
   *
   * @returns {number} 总条数（= 容器 `size()`）。
   */
  get totalLength() {
    const tail = this.tailEventsOf()
    return this.boundary + (tail === null ? 0 : tail.length)
  }

  /**
   * **单一所有权**：绑定容器，让 store 永远读容器的那份 tail（而不是自己存一份）。
   *
   * `fix-semantics` 的接线约定：`store.attachContainer(container)`，并把
   * `container.size()` 传给 `assertBoundaryConsistent(prefixLength, expectedTotal)`。
   *
   * @param {object | (() => readonly object[] | null)} container - 容器（含 `tailEvents`）或取 tail 的函数。
   * @returns {ShellSidecar} this。
   */
  attachContainer(container) {
    if (typeof container === 'function') return this.setTailSource(container)
    if (container === null || typeof container !== 'object') {
      throw new TypeError('attachContainer expects a container object (with tailEvents) or a tail-source function') //#FSP:22251
    }
    // CV-02：容器提供的 tail 同样接受类数组（视图）；每取一次都按当前值判定。
    this._tailSource = () => {
      const tail = container.tailEvents
      if (!isArrayLikeTail(tail)) return null
      if (Array.isArray(tail)) PACKED_STATS.tailArrayAccepted += 1
      else PACKED_STATS.tailViewAccepted += 1
      // R5-C1：判据是「tail 装下整段日志」→ 传**整段日志长度**（total），不是 tail 自身长度。
      noteTailFullArray(tail, this.totalLength, 'attachContainer')
      return tail
    }
    this.payloadResident = this.tailEventsOf()?.length ?? 0
    PACKED_STATS.payloadResident = this.payloadResident
    this.tailBytesEstimate = undefined
    return this
  }

  /**
   * @param {() => readonly object[] | null} source - 每次调用返回**当前**尾部真身数组。
   * @returns {ShellSidecar} this。
   */
  setTailSource(source) {
    if (typeof source !== 'function') throw new TypeError('setTailSource expects a function returning the tail array') //#FSP:22687
    this._tailSource = source
    this.payloadResident = this.tailEventsOf()?.length ?? 0
    PACKED_STATS.payloadResident = this.payloadResident
    this.tailBytesEstimate = undefined
    return this
  }

  /** 解绑容器（回到"自己存 tail"的纯 packed 模式）。 @returns {ShellSidecar} this。 */
  detachContainer() {
    this._tailSource = null
    this.tailSourceReads = 0
    this.tailSourceMismatches = 0
    this._tailMismatchKey = ''
    return this
  }

  /**
   * **唯一的 tail 读取点**（C-R9-2）：有 tail source 就每次现取（计数 `tailSourceReads`），
   * 否则用 `this.tailEvents`。顺带做**首条 seq 与 boundary 一致性**校验：不一致时按
   * `boundary:got` 去重计数 + 打码 {@link PACKED_CODE_TAIL_SOURCE_MISMATCH}，
   * 返回的还是 tail（调用方据此决定要不要用；`materialize` 的越界检查会兜住）。
   *
   * @returns {readonly object[] | null} 当前尾部真身数组（无则 `null`）。
   */
  tailEventsOf() {
    if (this._tailSource === null) return this.tailEvents
    this.tailSourceReads += 1
    PACKED_STATS.tailSourceReads += 1
    let tail
    try {
      tail = this._tailSource()
    } catch {
      tail = null
    }
    // CV-02：**唯一的 tail 读取点**也必须接受类数组（视图只是少一层 Array 判定，
    // 下游全部按 `tail[i]` / `tail.length` 用，见 {@link isArrayLikeTail} 的说明）。
    if (!isArrayLikeTail(tail)) return null
    if (tail.length > 0) {
      const got = tail[0]?.seq
      if (got !== this.boundary) {
        const key = `${this.boundary}:${String(got)}`
        if (key !== this._tailMismatchKey) {
          this._tailMismatchKey = key
          this.tailSourceMismatches += 1
          PACKED_STATS.tailSourceMismatches += 1
          packedNote(PACKED_CODE_TAIL_SOURCE_MISMATCH, '', this.boundary, 'tailEventsOf', `expect=${this.boundary} got=${String(got)} len=${tail.length}`)
        }
      } else this._tailMismatchKey = ''
    }
    return tail
  }

  /**
   * **同步边界**（Bug A 的 store 侧一半）：`windowed-log.refreshBoundary` 缩小
   * `record.prefixLength` 后，必须同步调用本方法，否则 `[minSeq, oldPrefix)` 这段会在 store
   * 眼里仍是 `prefix` → 被放出合成壳，而所有读面已按新边界要求真身 → 错数据。
   *
   * 规则：**只许变小**。`next > this.boundary` → 抛 {@link ShellBoundaryGrowError}
   * （码 `SFP-BOUNDARY-GROW-REJECTED`）。放大意味着把真身区重新划回合成区，绝不接受。
   *
   * `tailEvents` 可选：边界缩小后尾部窗口应从新边界开始；调用方若已持有对齐的新数组可一并传入
   * （只换引用，不复制）。不传则保持原引用（调用方自己保证索引对齐）。
   *
   * @param {number} nextBoundary - 新边界（= live `record.prefixLength`）。
   * @param {readonly object[]} [tailEvents] - 与 `nextBoundary` 对齐的尾部真身数组。
   * @returns {number} 生效后的 `this.boundary`。
   * @throws {ShellBoundaryGrowError} 边界被要求放大。
   */
  syncBoundary(nextBoundary, tailEvents) {
    // ## 只许变小（Bug A）：放大 = 把真身区重新划回合成区 → 响亮拒绝。
    // seal-audit D#3：光有 `error.code` 不够（catch 里只打 message 就丢码、吞掉则完全静默）→
    // 抛出点**同时**打唯一码日志 + 计数（`boundaryGrowRejected`，进 `packedShellStats()`）。
    if (!Number.isInteger(nextBoundary) || nextBoundary < 0 || nextBoundary > this.boundary) {
      this.boundaryGrowRejected += 1
      PACKED_STATS.boundaryGrowRejected += 1
      packedNote(PACKED_CODE_BOUNDARY_GROW, '', nextBoundary, 'syncBoundary', `store=${this.boundary} next=${String(nextBoundary)}`)
      throw new ShellBoundaryGrowError(this.boundary, nextBoundary) //#FSP:235C7
    }
    // ## Finding 4：传了尾部数组就必须**与边界对齐**（`materialize` 用 `tail[seq - boundary]`）。
    // 空数组合法（= 新边界之后没有内存真身）；非空则首条必须 `seq === nextBoundary`。
    // ## C-R9-2：有 tail source（容器）时**忽略**传入的 tail —— 单一所有权，避免两份。
    const hasTailSource = this._tailSource !== null
    if (!hasTailSource && isArrayLikeTail(tailEvents)) {
      const got = tailEvents.length === 0 ? undefined : tailEvents[0]?.seq
      if (tailEvents.length !== 0 && got !== nextBoundary) {
        this.boundaryTailMisaligned += 1
        PACKED_STATS.boundaryTailMisaligned += 1
        packedNote(PACKED_CODE_BOUNDARY_TAIL_MISALIGNED, '', nextBoundary, 'syncBoundary', `expect=${nextBoundary} got=${String(got)} len=${tailEvents.length}`)
        throw new ShellBoundaryTailMisalignedError(nextBoundary, got, tailEvents.length) //#FSP:2396B
      }
    }
    this.boundary = nextBoundary
    if (!hasTailSource && isArrayLikeTail(tailEvents)) {
      this.tailEvents = tailEvents
      if (Array.isArray(tailEvents)) PACKED_STATS.tailArrayAccepted += 1
      else PACKED_STATS.tailViewAccepted += 1
      // ## R5-C1：传**整段日志长度**（`totalLength`）。旧代码传 `totalLength - boundary`
      //（= tail 自身长度）→ 比较恒成立 → 每次 syncBoundary 都误报 SFP-TAIL-FULL-ARRAY。
      noteTailFullArray(tailEvents, this.totalLength, 'syncBoundary')
    }
    // tail/总数都是 read-through：这里只刷新派生的常驻计数与字节缓存。
    const effectiveTail = this.tailEventsOf()
    this.payloadResident = effectiveTail === null ? 0 : effectiveTail.length
    PACKED_STATS.payloadResident = this.payloadResident
    this.tailBytesEstimate = undefined
    return this.boundary
  }

  /**
   * **边界一致性自检**（Bug A）：store 侧 `boundary` 必须等于调用方 live `prefixLength`。
   *
   * 命中即打码 `SFP-BOUNDARY-DESYNC store=… record=…` + 计数（`boundaryDesyncs`），并返回
   * `false`（调用方据此拒绝合成/告警，不许静默继续）。*只报告，不自动改边界*——
   * 缩小必须走 {@link ShellSidecar#syncBoundary}，扩大永远不许。
   *
   * @param {number} expected - 调用方的 live `record.prefixLength`。
   * @param {number} [expectedTotal] - 调用方（容器 `size()`）的 live 总数（C-R8-3）。
   * @returns {boolean} true = 两项都一致。
   */
  assertBoundaryConsistent(expected, expectedTotal) {
    if (!Number.isInteger(expected) || expected < 0) return false
    let ok = true
    if (expected !== this.boundary) {
      this.boundaryDesyncs += 1
      PACKED_STATS.boundaryDesyncs += 1
      packedNote(PACKED_CODE_BOUNDARY_DESYNC, '', expected, 'assertBoundaryConsistent', `store=${this.boundary} record=${expected}`)
      ok = false
    }
    // ## C-R8-3：`totalLength = boundary + tail.length` 与容器 `size() = prefixEnd + tail.length`
    // 是**两个独立总数**，只比 boundary 兜不住"尾部数组被换/被裁"的偏移 → 第二参可选校验。
    if (Number.isInteger(expectedTotal) && expectedTotal >= 0 && this.totalLength !== expectedTotal) {
      this.boundaryTotalDesyncs += 1
      PACKED_STATS.boundaryTotalDesyncs += 1
      packedNote(PACKED_CODE_BOUNDARY_TOTAL_DESYNC, '', expectedTotal, 'assertBoundaryConsistent', `store=${this.totalLength} expect=${expectedTotal} got=${this.totalLength}`)
      ok = false
    }
    return ok
  }

  /**
   * 契约表驱动壳：envelope 与 {@link skeletonEventOf} 一致，`data` 只含标量。
   *
   * @param {number} seq - 前缀 seq。
   * @param {string} type - 事件类型（必须是契约表 class A）。
   * @returns {object | undefined} 壳事件；标量缺失时 `undefined`。
   */
  contractShellOf(seq, type) {
    // 故意不判类型：不尝试造壳（保真身），分码 + 按 (type,seq) 去重，绝不打通用 CONTRACT-FAIL。
    if (isUnjudgedType(type)) {
      this.unjudgedShellsRejected = (this.unjudgedShellsRejected ?? 0) + 1
      PACKED_STATS.unjudgedShellsRejected += 1
      if (this.unjudgedNotes === undefined) this.unjudgedNotes = new Set()
      const key = type + ':' + String(seq)
      if (!this.unjudgedNotes.has(key)) {
        if (this.unjudgedNotes.size > 128) this.unjudgedNotes.clear()
        this.unjudgedNotes.add(key)
        packedNote(PACKED_CODE_CONTRACT_UNJUDGED, type, seq, 'contractShellOf', 'reason=unjudged-type')
      }
      return undefined
    }
    const extra = this.extras.get(seq)
    const data = this.contractDataOf(seq, type)
    if (data === undefined) {
      this.contractShellsRejected += 1
      PACKED_STATS.contractShellsRejected += 1
      // 2026-12-10：契约失败统一打 SFP-PACKED-CONTRACT-FAIL（禁止回退真身，无兜底通道）。
      packedNote(PACKED_CODE_CONTRACT_FAIL, type, seq, 'contractShellOf', 'missing=<columns>')
      return undefined
    }
    // ## 构造前闸门（真机回归修复）：REQUIRED 路径**必须**从列取到并填进 data。
    // 之前这里只填了少数类型 → `data = { __sfpShell: true }`，`windowed-log` 出口自检
    // （空 data 且类型有 REQUIRED 路径 → 拒收）每快照拒 4.5~5.7 万个壳并回退读真身。
    // 判定用**权威表**：`checkShellContract`（HARD/scalar 必填、`-or-absent` 允许缺席）
    // + 「REQUIRED 非空 ⇒ data 至少一个键」（对齐 windowed-log 的空 data 拒收口径）。
    const required = requiredPathsOf(type)
    if (required.length > 0 && Object.keys(data).length === 0) {
      this.contractShellsRejected += 1
      PACKED_STATS.contractShellsRejected += 1
      packedNote(PACKED_CODE_CONTRACT_FAIL, type, seq, 'contractShellOf', 'missing=<empty-data>')
      return undefined
    }
    // ## 信封契约不得无声丢失
    //
    // 真身的 replace `surfaceOp` 是一个**信封事实**：`fromEvents` 会把它折进 `extras`
    // （`startSeq`/`endSeq`/`sourceEventSeqs`）。若列里 `opKinds[seq] === OP_REPLACE` 而
    // `extras` 里取不到跨度（典型：跨会话复制 / 冷启动建的侧车），旧实现在 `extra !== undefined`
    // 的守卫下**静默跳过** `surfaceOp` —— 而 surface-eligible 类型（system/developer/user/
    // assistant/tool/result）缺 `surfaceOp` 会被宿主 `surfaceOpOf`（surface.ts:317）判违约，
    // `Session.fromRestore` 直接抛，**会话打不开**。这类壳就算物化出来也是坏事件。
    //
    // 所以这里 fail-closed：跨度不可还原就**不产出该壳**（返回 `undefined`，调用方取真身）。
    // 记唯一码 `SFP-PACKED-CONTRACT-MISSING`（该码此前已声明但全树零使用）。
    if (this.opKinds[seq] === OP_REPLACE && (extra === undefined
      || typeof extra.startSeq !== 'number' || typeof extra.endSeq !== 'number')) {
      this.contractShellsRejected += 1
      PACKED_STATS.contractShellsRejected += 1
      packedNote(PACKED_CODE_CONTRACT_MISSING, type, seq, 'contractShellOf', 'missing=replace-range')
      return undefined
    }
    const event = { type, seq, time: this.timeOf(seq) }
    const opKind = this.opKinds[seq]
    if (opKind === OP_APPEND) event.surfaceOp = 'append'
    else if (opKind === OP_REPLACE) {
      event.surfaceOp = { op: 'replace', startSeq: extra.startSeq, endSeq: extra.endSeq }
    }
    if (Array.isArray(extra?.sourceEventSeqs)) event.sourceEventSeqs = extra.sourceEventSeqs
    // 信封 `ignorable`：只有真身显式为 `true` 才写键（`false`/缺省一律不加键，
    // 宿主 `assertSessionEventEnvelope` 只接受 `true` 或缺省）。
    if (extra?.ignorable === true) event.ignorable = true
    event.data = freezeShellData(data, type, seq, this.boundary)
    const verdict = checkShellContract(event)
    if (verdict.ok !== true) {
      this.contractShellsRejected += 1
      PACKED_STATS.contractShellsRejected += 1
      packedNote(PACKED_CODE_CONTRACT_FAIL, type, seq, 'contractShellOf', `missing=${verdict.missing.join('|')}`)
      return undefined
    }
    this.contractShellsFilled += 1
    PACKED_STATS.contractShellsFilled += 1
    // ## S-4：契约壳出厂时**就地**登记 `SHELL_MARKS`（不再依赖 `data.__sfpShell`）
    //
    // 契约壳（`plan/mode` / `sandbox/mode` / `command/run` / `tool/ptc-dispatch-start` …）
    // 早先靠 `freezeShellData` 往 `data` 塞 `__sfpShell` 来标识。该自有键已撤销（P0），
    // 于是本函数**必须**自己承担标记责任 —— 否则任何绕过 `acceptShell` 的调用方
    // （现有唯一入口 `shellAtUncounted:2815` 会再经 `acceptShell`，但那是隐式契约）
    // 拿到的契约壳就是**无标记的壳**：`isShellMarked` 为 false、`write-guard`/`rehydrateSeed`
    // 只能退到形状强证据去认，`image/offload` 这种 data 无任何可判特征的壳会被当成真身。
    //
    // 用 `applyShellMarker`（而非直接 `SHELL_MARKS.add`）是为了同步写
    // `shellMarkerSeqs` 位图：跨克隆/冷启动时 `restoreShellMarker` 靠它把标记补回来。
    this.applyShellMarker(seq, event)
    return event
  }

  /**
   * 出厂前双重自检（红线 1 + 红线 7）。任一不过 → **不返回该壳**（`undefined`）+ 计数 + 唯一码。
   *
   * @param {object} shell - 候选壳。
   * @param {boolean} payloadBacked - 该条是否「有真身、正文不在内存」（是则打 `markSkeleton`）。
   * @returns {object | undefined} 通过则返回壳（必要时已打标记）。
   */
  acceptShell(shell, payloadBacked) {
    // 区间不变量：shell 只允许来自前缀区；surface 及之后必须是真身 → 这里拒绝合成。
    if (shellRegionOf(shell?.seq, this.boundary) !== 'prefix') {
      this.shellContractRejected += 1
      PACKED_STATS.shellContractRejected += 1
      packedNote(PACKED_CODE_CONTRACT_FAIL, shell?.type, shell?.seq, 'acceptShell', 'region=surface')
      return undefined
    }
    const payloadPath = assertNoPayload(shell, this.boundary)
    if (payloadPath !== null) {
      this.payloadInShellHits += 1
      PACKED_STATS.payloadInShellHits += 1
      packedNote(PACKED_CODE_PAYLOAD_IN_SHELL, shell.type, shell.seq, 'shellAt', `path=${payloadPath}`)
      return undefined
    }
    const verdict = checkShellContract(shell)
    if (verdict.reason === 'unjudged-type') {
      this.unjudgedShellsRejected = (this.unjudgedShellsRejected ?? 0) + 1
      PACKED_STATS.unjudgedShellsRejected += 1
      if (this.unjudgedNotes === undefined) this.unjudgedNotes = new Set()
      const key = shell?.type + ':' + String(shell?.seq)
      if (!this.unjudgedNotes.has(key)) {
        if (this.unjudgedNotes.size > 128) this.unjudgedNotes.clear()
        this.unjudgedNotes.add(key)
        packedNote(PACKED_CODE_CONTRACT_UNJUDGED, shell?.type, shell?.seq, 'acceptShell', 'reason=unjudged-type')
      }
      return undefined
    }
    if (verdict.ok !== true) {
      // ## 禁止回退（2026-12-10）：契约失败**不许**把合成区降级成真身继续。
      // 打 `SFP-PACKED-CONTRACT-FAIL` 并返回 `undefined`；调用方必须把该条当"无壳"处理，
      // 不许改读真身兜底（回退通道 = 禁止）。
      this.shellContractRejected += 1
      PACKED_STATS.shellContractRejected += 1
      packedNote(PACKED_CODE_CONTRACT_FAIL, shell.type, shell.seq, 'acceptShell', `missing=${verdict.missing.join('|')}`)
      return undefined
    }
    // 2026-12-10 中间方案：壳标记**不进 data**（`image/offload` 的宿主严格校验恰一个键），
    // 改走旁路：`SHELL_MARKS` WeakSet + `shellMarkerSeqs` 位图，跨克隆可恢复。
    this.applyShellMarker(shell.seq, shell)
    return payloadBacked ? markSkeleton(shell) : shell
  }

  /**
   * **纯壳构造**（供 `windowed-log` 的快照前缀合成复用：`shellEventAt` 的实现）。
   *
   * 与 {@link ShellSidecar#materialize} 共用同一套判定/保留规则，但语义是"能给就给、
   * 不能给就 `undefined`"：
   *
   * - **不读盘、不读 payload、不触发 `ShellNeedsFetchError`**（零 `rangeRead` 调用）；
   * - 不写 LRU 缓存、不做 fail-closed 抛、不增计数（纯函数语义，可安全地反复取）；
   * - 类型不可忠实壳化（`CONSTRUCT_TYPES` / `SHELLABLE_TYPES` 之外）、或**关键信息缺失**
   *   （`turn/end` 无 `reason.kind`、`assistant/message` 无 provider/model、
   *   `tool/result` 无 callId、越界/非前缀）→ **返回 `undefined`**，**绝不返回 `data:{}`
   *   的半成品**。
   *
   * ## 两种语义（`options.allowPayload`）
   *
   * - `false`（默认，"壳就是最终形态"）：该条**属于物化集合**（有真身、正文不在内存）
   *   时返回 `undefined` —— 正文不可得时不允许给壳；
   * - `true`（"快照用壳、正文可按需取"）：**跳过**这一条拒绝，继续走其余**全部**判定，
   *   并对「有真身的壳」打 `markSkeleton(...)` 标记（与窗口化路径同标记），使
   *   `isSkeletonEvent(shell) === true`，`write-guard` / `isGenuineEvent` / 按需物化
   *   路径都能识别"这是壳、正文需取真身"。表外/构造期类型、缺 `reason.kind`、
   *   缺 provider/model、缺 callId 在 `true` 下**同样**返回 `undefined`（不许半成品）。
   *
   * @param {number} seq - 前缀 seq（`0 <= seq < 本 sidecar 的前缀长度`）。
   * @param {object} [options] - 选项。
   * @param {boolean} [options.allowPayload] - `true` = 允许给"有真身"的条目产出带标记的壳。
   * @returns {object | undefined} 壳事件或 `undefined`。
   */
  shellAt(seq, options) {
    // 列过期（宿主压缩改写前缀但 total 不变）→ **一律不给壳**：宁可与调用方一起回退读真身，
    // 也绝不拿建列那一刻的旧标量冒充当前事件（静默错值比崩溃更糟）。
    if (this._columnsStale === true) {
      this.shellAtSkipped += 1
      PACKED_STATS.shellAtSkipped += 1
      return undefined
    }
    const shell = this.shellAtUncounted(seq, options)
    if (shell === undefined) {
      this.shellAtSkipped += 1
      PACKED_STATS.shellAtSkipped += 1
    } else {
      this.shellAtShells += 1
      PACKED_STATS.shellAtShells += 1
    }
    return shell
  }

  /**
   * {@link ShellSidecar#shellAt} 的主体（不含快照计数；计数在入口统一做）。
   *
   * @param {number} seq - 前缀 seq。
   * @param {object} [options] - 选项（`allowPayload`）。
   * @returns {object | undefined} 壳或 `undefined`。
   */
  shellAtUncounted(seq, options) {
    // ## 区间不变量（2026-12-10）：`seq >= boundary`（surface 及之后）**只许真实数据** →
    // 这里一律返回 `undefined`（调用方走窗口 1 的真身引用），绝不合成壳。
    if (shellRegionOf(seq, this.boundary) !== 'prefix') return undefined
    const allowPayload = options !== null && typeof options === 'object' && options.allowPayload === true
    /** 该条是否「有真身、但正文不在内存」（物化集合）。 */
    const payloadBacked = this.payloadSeqs.has(seq)
    if (payloadBacked && !allowPayload) return undefined
    const type = this.typeNames?.[this.typeIds[seq]] ?? typeNameOf(this.typeIds[seq])
    // **判定只走 `lib/shell-contract.js` 的表**：表外类型 / class B → 必须真身，不给壳。
    if (!SHELLABLE_TYPES.has(type) && !isContractShellable(type)) return undefined
    // ---- (a) 契约表 class A：标量壳（`data` 只放列里取得到的标量；出厂前双重自检）----
    if (isContractShellable(type)) {
      const shell = this.contractShellOf(seq, type)
      return shell === undefined ? undefined : this.acceptShell(shell, payloadBacked)
    }
    // ---- (b) `SHELLABLE_TYPES` 的 9 类：既有精确形状 ----
    const extra = this.extras.get(seq)
    const reasonKind = typeof extra?.reasonKind === 'string' ? extra.reasonKind : ''
    if (type === 'turn/end' && reasonKind === '') return undefined
    const kindId = this.sourceIds[seq]
    const kindName = kindId === KIND_ID_NONE ? '' : (this.kindNames[kindId] ?? '')
    // 红线 4：`source.kind` 不许用 `KIND_BY_TYPE` 兜底编造 —— 消息类缺 kind 就不壳化。
    if (kindName === '' && KIND_BY_TYPE[type] !== undefined) return undefined
    const pair = this.sourcePairOf(seq)
    const provider = pair === undefined ? undefined : this.providerNames[pair >>> SOURCE_PAIR_BITS]
    const model = pair === undefined ? undefined : this.modelNames[pair & SOURCE_PAIR_MASK]
    if (type === 'assistant/message'
      && (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '')) {
      return undefined
    }
    const callId = type === 'tool/result' ? this.callIdOf(seq) : undefined
    if (type === 'tool/result' && (typeof callId !== 'string' || callId === '')) return undefined
    const shell = this.buildShellOf(seq, type, extra, reasonKind, kindName, provider, model, callId, true)
    if (shell === undefined) return undefined
    return this.acceptShell(shell, payloadBacked)
  }

  /**
   * 前缀真身的**按需取数**通路（历史窗口：按页现读、翻走即丢）。
   *
   * `readFn(seq)` 由调用方提供——**谁读盘是调用方的事**（`windowed-log` 的
   * `holeRead` / `materializeAt` 区间回读；上翻页由 `history-cap.refillPageBodies` 驱动）。
   * 本方法只做三件事：计数、**形状校验**、把真身交给调用方；**不缓存、不驻留**
   * （调用方用完即弃，本模块的后缀内存不会因此增长）。
   *
   * @param {number} seq - 绝对 seq。
   * @param {(seq: number) => (object | undefined | Promise<object | undefined>)} [readFn] - 读盘函数。
   *   `readFn` 可以返回事件，也可以返回 `Promise<事件>`（异步读盘时本方法返回 Promise）。
   * @returns {object | undefined | Promise<object | undefined>} 真身（越界 / 骨架情形按
   *   {@link ShellSidecar#materialize} 语义返回）。
   * @throws {ShellNeedsFetchError} 该 seq 是前缀真身但没给 `readFn`。
   * @throws {ShellDataUnmaterializedError} `readFn` 读不到 / 读到的不是这一条（fail-closed）。
   */
  materializeFrom(seq, readFn) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.totalLength) return undefined
    // C-R9-2：区间判据用 `boundary`（rebase 后 boundary < length，[boundary, length) 是真身区）。
    if (seq >= this.boundary) return this.materialize(seq)
    if (!this.payloadSeqs.has(seq)) return this.materialize(seq)
    this.payloadFetchNeeded += 1
    PACKED_STATS.payloadFetchNeeded += 1
    const type = this.typeNames?.[this.typeIds[seq]] ?? typeNameOf(this.typeIds[seq])
    if (typeof readFn !== 'function') {
      throw new ShellNeedsFetchError( //#FSP:2801A
        seq,
        type,
        `session-firstpaint: prefix payload seq ${seq} (${type}) needs an on-demand reader`
          + '（没给 readFn；不返回骨架、不造值）at=lib/packed-shell.js:materializeFrom',
      )
    }
    /**
     * 校验读回来的东西（**不缓存**）。
     *
     * @param {object | undefined | null} event - 读盘结果。
     * @returns {object} 真身。
     */
    const accept = (event) => {
      if (event === null || typeof event !== 'object') {
        this.unmaterialized += 1
        throw new ShellDataUnmaterializedError( //#FSP:28267
          `session-firstpaint: on-demand read for seq ${seq} (${type}) returned no event;`
            + ' refusing to fabricate data at=lib/packed-shell.js:materializeFrom',
          { seq, type },
        )
      }
      if (event.seq !== seq || event.type !== type
        || isSkeletonEvent(event) || isShellMarked(event)) {
        this.unmaterialized += 1
        throw new ShellDataUnmaterializedError( //#FSP:2840F
          `session-firstpaint: on-demand read for seq ${seq} (${type}) returned`
            + ` seq=${String(event.seq)} type=${String(event.type)}（错位，拒绝交付）`
            + ' at=lib/packed-shell.js:materializeFrom',
          { seq, type },
        )
      }
      this.payloadFetched += 1
      PACKED_STATS.payloadFetched += 1
      return event
    }
    const fetched = readFn(seq)
    if (fetched !== null && typeof fetched === 'object' && typeof fetched.then === 'function') {
      return Promise.resolve(fetched).then(accept)
    }
    return accept(fetched)
  }

  /**
   * 列存列（骨架）字节。**只算列**：前缀真身不驻留（不占内存），尾部真身由调用方
   * 数组持有（不在本模块口径里）。两者分开报告见 {@link ShellSidecar#residentBreakdown}。
   *
   * @returns {number} 字节。
   */
  residentBytes() {
    return Object.values(this.columnBytes()).reduce((sum, value) => sum + value, 0)
  }

  /**
   * 常驻口径**分开报告**（双滑窗各一栏）。
   *
   * - `columnBytes`：前缀列存列（= {@link ShellSidecar#residentBytes}，100,975 事件≈1.4 MB 量级）；
   * - `tailBytes`：尾部窗口真身的粗估（调用方 `tailEvents` 数组；懒算一次后缓存）；
   * - `total`：两者之和。
   *
   * @returns {{ tailBytes: number, columnBytes: number, total: number }} 分开的两栏 + 合计。
   */
  residentBreakdown() {
    const columnBytes = this.residentBytes()
    if (this.tailBytesEstimate === undefined) {
      let bytes = 0
      const tail = this.tailEventsOf()
      if (tail !== null) {
        // CV-02：按**下标**取值（不依赖 `Symbol.iterator`），真数组与视图同一路径。
        for (let index = 0; index < tail.length; index += 1) {
          const event = tail[index]
          let size = 0
          try {
            size = Buffer.byteLength(JSON.stringify(event))
          } catch {
            size = 0
          }
          bytes += size + 40
        }
      }
      this.tailBytesEstimate = bytes
    }
    return { tailBytes: this.tailBytesEstimate, columnBytes, total: this.tailBytesEstimate + columnBytes }
  }

  /**
   * `extras` 旁路的字节粗估（**按条目实际内容**估，不再一律 96B/条）。
   *
   * 稀疏 extras 现在同时承载 `reasonKind` / replace 跨度 / `ignorable` / **真 `message.id`**
   * （裁定 1A：消息类每条都有，真机 ~15,000 条）。只含 `messageId` 的条目远比
   * replace 条目小，按内容分项估算才不失真。
   *
   * @returns {number} 估算字节。
   */
  extrasBytes() {
    let bytes = 0
    for (const extra of this.extras.values()) {
      if (extra === null || typeof extra !== 'object') { bytes += 32; continue }
      bytes += 48 // Map 条目 + 对象头
      if (typeof extra.messageId === 'string') bytes += 16 + extra.messageId.length * 2
      if (typeof extra.reasonKind === 'string') bytes += 16 + extra.reasonKind.length * 2
      if (extra.startSeq !== undefined) bytes += 16
      if (Array.isArray(extra.sourceEventSeqs)) bytes += 24 + extra.sourceEventSeqs.length * 8
    }
    return bytes
  }

  /** 逐列字节明细（列存列 + 物化集合位图；**不含**任何事件正文）。 */
  columnBytes() {
    return {
      typeIds: this.typeIds.byteLength,
      timeBlocks: this.timeBlocks.byteLength,
      timeDeltas: this.timeDeltas.byteLength,
      turnBlocks: this.turnBlocks.byteLength,
      turnDeltas: this.turnDeltas.byteLength,
      steps: this.steps.byteLength,
      sourceIds: this.sourceIds.byteLength,
      sourceSeqs: this.sourceSeqs.byteLength,
      sourcePairs: this.sourcePairs.byteLength,
      callSeqs: this.callSeqs.byteLength,
      callIds: this.callIds.length * 32,
      contractNames: this.contractNames.length * 16,
      toolCallSeqs: this.toolCallSeqs.byteLength,
      toolCallIds: this.toolCallIds.length * 32,
      toolCallNameIds: this.toolCallNameIds.byteLength,
      ptcSeqs: this.ptcSeqs.byteLength,
      ptcNameIds: this.ptcNameIds.byteLength,
      shadowSeqs: this.shadowSeqs.byteLength,
      shadowStarts: this.shadowStarts.byteLength,
      shadowEnds: this.shadowEnds.byteLength,
      requiredSeqs: this.requiredSeqs.byteLength,
      requiredValues: this.requiredValues.length * 64,
      usageSeqs: this.usageSeqs.byteLength,
      usageValues: this.usageValues.length * 64,
      messageSourceSeqs: this.messageSourceSeqs.byteLength,
      messageSourceValues: this.messageSourceValues.length * 64,
      offloadSeqs: this.offloadSeqs.byteLength,
      // 结构目标数组：2 键 + 整数数组，按 ~48B/target 估。
      offloadTargets: this.offloadTargets.reduce((sum, targets) => sum + 24 + targets.length * 48, 0),
      argsSeqs: this.argsSeqs.byteLength,
      // `arguments` 是字符串本体（白名单工具；上限 ARGS_KEEP_LIMIT 字符）→ 24 + char*2。
      argsValues: this.argsValues.reduce((sum, text) => sum + 24 + String(text).length * 2, 0),
      argsTruncatedSeqs: this.argsTruncatedSeqs.bits.byteLength,
      shellMarkerSeqs: this.shellMarkerSeqs.bits.byteLength,
      sourceKindNames: this.kindNames.length * 16,
      sourceProviderNames: this.providerNames.length * 16,
      sourceModelNames: this.modelNames.length * 16,
      opKinds: this.opKinds.byteLength,
      timeOverflow: this.timeOverflow.size * 16,
      turnOverflow: this.turnOverflow.size * 16,
      stepOverflow: this.stepOverflow.size * 16,
      extras: this.extrasBytes(),
      /** 物化集合事实集位图（≈ length/8 B）。 */
      payloadBits: this.payloadSeqs.bits.byteLength,
    }
  }

  /**
   * 正文侧车字节。**前缀真身零驻留** → `rows/bytes` 恒 0；
   * 尾部真身由调用方持有，这里只报条数（字节见 {@link ShellSidecar#residentBreakdown} 的 `tailBytes`）。
   *
   * @returns {{ rows: number, bytes: number, resident: number, evicted: number }} 明细。
   */
  payloadBytes() {
    return { rows: 0, bytes: 0, resident: this.payloadResident, evicted: this.payloadEvicted }
  }

  /** 释放大对象（前缀真身本来就不驻留；这里清列 + 位图 + 尾部引用）。 */
  release() {
    this.rows.clear()
    this.payloadSeqs.clear()
    this.payloadSeqs = new PayloadSeqSet(0)
    this.cache.clear()
    this.extras.clear()
    this.timeOverflow.clear()
    this.timeMissing = new PayloadSeqSet(0)
    this.turnOverflow.clear()
    this.stepOverflow.clear()
    this.typeIds = new Uint16Array(0)
    this.typeNames = []
    // 卸载/释放：per-type 末索引必须一起清空（列已清空，索引再留着就是悬空 seq）。
    if (this.lastSeqByType instanceof Map) this.lastSeqByType.clear()
    this.timeDeltas = new Uint32Array(0)
    this.timeBlocks = new Float64Array(0)
    this.turnBlocks = new Uint16Array(0)
    this.turnDeltas = new Uint8Array(0)
    this.steps = new Uint8Array(0)
    this.sourceIds = new Uint8Array(0)
    this.sourceSeqs = new Int32Array(0)
    this.sourcePairs = new Uint32Array(0)
    this.callSeqs = new Int32Array(0)
    this.callIds = []
    this.contractNames = []
    this.toolCallSeqs = new Int32Array(0)
    this.toolCallIds = []
    this.toolCallNameIds = new Uint16Array(0)
    this.ptcSeqs = new Int32Array(0)
    this.ptcNameIds = new Uint16Array(0)
    this.shadowSeqs = new Int32Array(0)
    this.shadowStarts = new Uint32Array(0)
    this.shadowEnds = new Uint32Array(0)
    this.requiredSeqs = new Int32Array(0)
    this.requiredValues = []
    this.usageSeqs = new Int32Array(0)
    this.usageValues = []
    this.messageSourceSeqs = new Int32Array(0)
    this.messageSourceValues = []
    this.offloadSeqs = new Int32Array(0)
    this.offloadTargets = []
    this.argsSeqs = new Int32Array(0)
    this.argsValues = []
    this.argsTruncatedSeqs = new PayloadSeqSet(0)
    this.shellMarkerSeqs = new PayloadSeqSet(0)
    this.shellMarkerFromColumn = 0
    this.contractShellsFilled = 0
    this.contractShellsRejected = 0
    this.shellContractRejected = 0
    this.payloadInShellHits = 0
    this.shellAtShells = 0
    this.shellAtSkipped = 0
    this.shellsWithRealId = 0
    this.shellsMissingId = 0
    // 尾部窗口数组是调用方的：只丢引用，不动它的内容。
    this.tailEvents = null
    this.tailBytesEstimate = 0
    this.payloadResident = 0
    this.payloadEvicted = 0
    this.payloadFetchNeeded = 0
    this.payloadFetched = 0
    this._tailSource = null
    this.tailSourceReads = 0
    this.tailSourceMismatches = 0
    this._tailMismatchKey = ''
    // 本 build 的字典随 sidecar 一起回收（不挂 globalThis，不跨 build 累积）。
    this.kindNames = []
    this.providerNames = []
    this.modelNames = []
    this.kindSources.clear()
    this.opKinds = new Uint8Array(0)
    this.length = 0
    this.boundary = 0
    this.boundaryDesyncs = 0
    this.boundaryGrowRejected = 0
    this.boundaryTotalDesyncs = 0
    this.shellMarkerRestored = 0
    this.shellMarkerConservative = 0
    this.shellMarkerRestoreMissed = 0
    this.boundaryTailMisaligned = 0
    // 列已随 release 丢掉：置为过期（新列由调用方重新 `fromEvents` / `rebuildColumns` 建）。
    this._columnsStale = true
    this._columnsStaleReason = 'released'
  }
}

/**
 * **纯壳构造入口**（供 `windowed-log` 的快照前缀合成复用，`columnShellOf` 用它）。
 *
 * 只需要 `fromEvents` 的返回值 `record`（里面有列与本 build 的字典），**不读盘、不物化
 * 正文、不触发 `ShellNeedsFetchError`、不写 LRU、不抛**：能给壳就给壳，不能给就 `undefined`。
 *
 * 判定与保留规则**完整复用** `skeletonEventOf`（不是另一套简化逻辑）：
 * - 消息类：`{id, role, source, content: []}`（`source.kind` 是列里还原的**真实** kind；
 *   `assistant/message` 另带 `turn`/`step`/`stream: []`；`tool/result` 另带
 *   `source.callId` + `toolCallId`（两者相等））；
 * - `turn/end`：`{turn, reason: {kind}}`（**有** `reason.kind` 才给壳，否则 `undefined`）；
 * - `turn/start` / `step/start|end`：`{turn?, step?}` 标量。
 *
 * ## `options.allowPayload`
 *
 * - `false`（默认）：**壳就是最终形态** —— 该条属于物化集合（有真身、正文不在内存）时
 *   返回 `undefined`，正文不可得就不允许给壳；
 * - `true`：**快照用壳、正文可按需取** —— 允许给"有真身"的条目产出壳，同时该壳带
 *   `markSkeleton(...)`（`isSkeletonEvent(shell) === true`），标量真、正文省略 + 标记；
 *   表外/构造期类型、`turn/end` 缺 `reason.kind`、`assistant` 缺 provider/model、
 *   `tool/result` 缺 callId 在 `true` 下**仍然**返回 `undefined`。
 *
 * @param {object} record - `ShellSidecar.fromEvents(…)` 的返回值。
 * @param {number} seq - 前缀绝对 seq。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.allowPayload] - `true` = 允许给"有真身"的条目产出带标记的壳。
 * @returns {object | undefined} 壳事件；必须真身且未开 `allowPayload` / 不可忠实壳化 /
 *   关键信息缺失 / 越界时为 `undefined`（**绝不返回 `data:{}` 的半成品**）。
 */
export function shellEventAt(record, seq, options) {
  if (record === null || typeof record !== 'object') return undefined
  if (typeof record.shellAt !== 'function') return undefined
  return record.shellAt(seq, options)
}
