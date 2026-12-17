/**
 * 字符串 arena：把整份日志里**所有非内容字符串**去重后存进一块 UTF-8 字节池。
 *
 * ## 为什么不用 `Map<string, id>` + 字符串数组
 *
 * V8 里一个 JS 字符串除了字符本身还有约 24 B 的对象头：
 * 实测 c6fe563f 的骨架有 27,912 条不同字符串 / 885,489 个字符，
 * 用「字符串数组」要 **2.83 MB**（17.5 B/ev 字符 + 11 B/ev 对象头），
 * 而 UTF-8 arena 只要 **0.89 MB + 0.11 MB 偏移表**（9.9 B/ev）。
 *
 * ## 解码是有界的
 *
 * `materialize` 需要真字符串。每次 `TextDecoder.decode` 一个 ID 很便宜，
 * 但全量遍历会重复解同一个 ID（`role`/`kind`/`provider` 每个事件都要），
 * 所以保留一个**有界**的 ID → 字符串缓存（默认 4,096 条）：
 * 高频值常驻，唯一 ID（每条 callId、message id）随缓存翻页淘汰。
 * 缓存上限让"解出来又扔掉"的代价可控，且**不进入常驻统计**之外的膨胀。
 *
 * @module lib/compact-log
 */

/** 默认解码缓存条目数。 */
const DECODE_CACHE_LIMIT = 4096

/**
 * 只读字符串池。
 */
class StringArena {
  /**
   * @param {Uint8Array} bytes - UTF-8 字节池（所有字符串首尾相接）。
   * @param {Uint32Array} offsets - `offsets[i]` 是第 i 条的起始字节，`offsets[n]` 是总长。
   */
  constructor(bytes, offsets) {
    this.bytes = bytes
    this.offsets = offsets
    this.count = offsets.length - 1
    this.decoder = new TextDecoder()
    this.cache = new Map()
  }

  /**
   * 取第 `id` 条字符串。
   *
   * **fail-closed**：`id` 非安全整数或越界都**抛错**。
   * 改前直接 `offsets[id]`/`offsets[id+1]`，越界得到 `undefined` →
   * `subarray(undefined, undefined)` 静默返回**整池**，宿主拿到一整段拼接串。
   *
   * @param {number} id - 字典 id。
   * @returns {string} 字符串。
   */
  get(id) {
    if (!Number.isSafeInteger(id) || id < 0 || id >= this.count) {
      throw compactLogError(COMPACT_LOG_CODE.ARENA_ID, 'compact-log.js:StringArena.get', { //#FSP:007C9
        note: `id=${String(id)} count=${this.count}`,
      })
    }
    const cached = this.cache.get(id)
    if (cached !== undefined) return cached
    const value = this.decoder.decode(this.bytes.subarray(this.offsets[id], this.offsets[id + 1]))
    if (this.cache.size >= DECODE_CACHE_LIMIT) this.cache.clear()
    this.cache.set(id, value)
    return value
  }

  /**
   * 常驻字节数（**不含**解码缓存：那是可回收的瞬时值）。
   *
   * @returns {number} 字节数。
   */
  residentBytes() {
    return this.bytes.byteLength + this.offsets.byteLength
  }
}

/**
 * 字符串 arena 的构建器。
 *
 * 分三步用：
 *  1. `intern()` 全量登记（决定 id 与字节数）；
 *  2. `build()` 拼出只读 {@link StringArena}，但**暂留** id 映射；
 *  3. `release()` 丢掉 id 映射（建列时已用完），此后只剩 arena 本身常驻。
 *
 * 保留到第 3 步再释放是关键：建列时要用 `lookup()` 拿已登记的 id，
 * 若提前释放就得重新 `intern`（会重复编码字节并破坏 id 稳定性）。
 */
class StringArenaBuilder {
  constructor() {
    /** 字符串 → id。 */
    this.ids = new Map()
    /** 已编码的 UTF-8 字节。 */
    this.chunks = []
    this.byteLength = 0
  }

  /**
   * 登记一个字符串，返回 id。
   *
   * @param {string} text - 字符串。
   * @returns {number} 字典 id。
   */
  intern(text) {
    const existing = this.ids.get(text)
    if (existing !== undefined) return existing
    const id = this.ids.size
    this.ids.set(text, id)
    const bytes = Buffer.from(text, 'utf8')
    this.chunks.push(bytes)
    this.byteLength += bytes.length
    return id
  }

  /**
   * 查询一个已登记字符串的 id（**不**新增）。
   *
   * **fail-closed**：未登记就**抛错**。
   * 改前返回 `0`（= 字典第 0 条，通常是空串），于是「查不到」被静默物化成
   * **别的字符串**——列里出现看似合法、实则错位的内容，且不抛错。
   *
   * @param {string} text - 字符串。
   * @returns {number} 字典 id。
   */
  lookup(text) {
    const id = this.ids.get(text)
    if (id === undefined) {
      throw compactLogError(COMPACT_LOG_CODE.ARENA_LOOKUP, 'compact-log.js:StringArenaBuilder.lookup', { //#FSP:010BB
        note: `textLength=${String(text).length}`,
      })
    }
    return id
  }

  /**
   * 拼出只读 arena（**保留** id 映射，供建列时 `lookup`）。
   *
   * @returns {StringArena} 字符串池。
   */
  build() {
    const bytes = new Uint8Array(this.byteLength)
    const offsets = new Uint32Array(this.ids.size + 1)
    let cursor = 0
    let index = 0
    for (const chunk of this.chunks) {
      offsets[index++] = cursor
      bytes.set(chunk, cursor)
      cursor += chunk.length
    }
    offsets[index] = cursor
    this.chunks = undefined
    return new StringArena(bytes, offsets)
  }

  /**
   * 丢掉 id 映射（建列完成后调用，让 14 万条 `Map` 条目可回收）。
   *
   * @returns {void}
   */
  release() {
    this.ids = undefined
  }
}

import { EMPTY_CONTENT, EMPTY_DATA, skeletonizeEvent } from './slim-events.js'
// concat/flat 需要识别「惰性视图」与数组同为可展开片段（seq-view 无副作用，纯判定函数）。
import { isLazyEventsView } from './seq-view.js'

export { StringArena }

/**
 * `compact-log.js` 的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * 与 `compact-container.js` 的 `SFP-COMPACT-*`、`compact-view.js` 的
 * `SFP-COMPACTVIEW-*` 前缀互不重叠，保证全局唯一。
 * `[<SHIFT>]` 段表示失败本质是**下标/偏移位移**。
 *
 * @type {Readonly<Record<string, string>>}
 */
const COMPACT_LOG_CODE = Object.freeze({
  /**
   * 数字槽位里出现「**已定义**但不是数字」的值。
   *
   * 这是形状树分类错误：`kind === 'number'` 的槽位只该收数字。
   * 改前这里会静默折成 `0` 写进整数列，宿主拿到**假的值**且无任何迹象。
   * 现在直接抛（缺席行不走这条路，见 `compileNode` 的 `'number'` 分支）。
   */
  NUMBER_SLOT: 'SFP-COMPACTLOG-NUMBER-SLOT',
  /**
   * 数字槽位有缺席行，却没有 `present` 位图。
   *
   * 缺的数字列必须稠密（填 0），而「缺失」只能由位图表示。没有位图时
   * 那个 0 会被当成**真实数值**读出 —— 两套表示并存时唯一的危险组合。
   */
  NUMBER_MISSING_MASK: 'SFP-COMPACTLOG-NUMBER-MISSING-MASK',
  /**
   * `timeAt` 在时间主列读到哨兵，但旁路表里没有该 seq。
   *
   * 说明写入侧漏记溢出（不变式已破）。改前这里会 `undefined` 参与加法 → `NaN`，
   * 宿主拿到 `NaN` 时间戳且不抛错。现在响亮失败。
   */
  TIME_SPILL_MISSING: 'SFP-COMPACTLOG-TIME-SPILL-MISSING',
  /** `StringArena.get` 收到非安全整数 id 或越界 id。 */
  ARENA_ID: 'SFP-COMPACTLOG-ARENA-ID',
  /** `StringArenaBuilder.lookup` 查一个没登记过的字符串（会静默错位成 id 0）。 */
  ARENA_LOOKUP: 'SFP-COMPACTLOG-ARENA-LOOKUP',
  /** 事件数组的 `seq` 不等于下标（稠密契约被破坏）。 */
  SEQ_NOT_DENSE: 'SFP-COMPACTLOG-SEQ-NOT-DENSE',
})

/**
 * 造 `compact-log.js` 的错误。
 *
 * 文案固定字段顺序，便于 grep 与日志解析（与 `compact-container.js` 的
 * `compactError` 同款格式）：
 *
 *     session-firstpaint: code=<CODE> id=<id|-> seq=<seq|-> [row=<row>] [key=<key>] at=<文件:函数名>
 *
 * `id=-` / `seq=-` 表示**该位置确实拿不到**（构建期逐槽位编译，尚未绑定具体事件），
 * 用 `-` 显式标出「不可得」而不是编造一个。定位靠 `at=` / `row=` / `key=`。
 *
 * @param {string} code - {@link COMPACT_LOG_CODE} 里的原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {object} [detail] - 细节。
 * @param {number | string | undefined} [detail.id] - 会话 id（拿不到就省略）。
 * @param {number | string | undefined} [detail.seq] - 相关 seq（拿不到就省略）。
 * @param {number | undefined} [detail.row] - 类型内行号。
 * @param {string | undefined} [detail.key] - 出问题的 data 路径。
 * @param {string | undefined} [detail.note] - 补充说明（固定文案，不含可变数据）。
 * @returns {Error} 带 `code` / `sfpSeq` 的错误。
 */
function compactLogError(code, at, { id, seq, row, key, note } = {}) {
  const fields = [`code=${code}`, `id=${id === undefined ? '-' : String(id)}`]
  fields.push(`seq=${seq === undefined ? '-' : String(seq)}`)
  if (row !== undefined) fields.push(`row=${String(row)}`)
  if (key !== undefined) fields.push(`key=${String(key)}`)
  fields.push(`at=${at}`)
  const error = new Error(`session-firstpaint: ${fields.join(' ')}${note === undefined ? '' : ` ${note}`}`)
  error.code = code
  if (seq !== undefined && typeof seq === 'number') error.sfpSeq = seq
  return error
}

/**
 * 「物化出来的事件里带有**占位正文**」的标记属性名。
 *
 * 标在**事件对象自己身上**，不在 `data` 里。
 */
const PLACEHOLDER_BODY_KEY = 'placeholderBody'

/**
 * 给一条**物化出来的**事件打「正文是占位」标记。
 *
 * ## 为什么用「非枚举自有属性」而不是 WeakSet
 *
 * 早先用模块内 `WeakSet` 存标记，结果是**死代码**：全仓没有读取方，
 * 而唯一该读它的 `write-guard.isPlaceholderBody` 在本批不许改，
 * 于是「物化出来的占位」根本没人认得。
 *
 * 改成对象自带的**非枚举**属性后，**消费方不需要 import 任何东西**
 * 就能判：`event.placeholderBody === true`（或 `Object.hasOwn(event, 'placeholderBody')`）。
 * 这正是本项要的证据。
 *
 * ## 为什么必须**非枚举**
 *
 * 物化出来的 `event` 是要交给宿主的对象，`data` 受宿主严格校验。
 * 非枚举意味着：
 *   - `JSON.stringify(event)` **不含**它（序列化/写盘/对拍完全不变）；
 *   - `Object.keys` / `for...in` / 展开 `{...event}` / `Object.assign` 都**跳过**它；
 *   - `structuredClone` 不复制它（克隆件不带标记，属预期：克隆件已不在视图里）；
 *   - 但 `event.placeholderBody` / `Object.hasOwn` / `Reflect.ownKeys` 能看见。
 *
 * 只由 {@link CompactLog#_build} 对 `reduced` / `rewrite` 两种策略调用
 * （这两个策略会在构造期把正文清成 `EMPTY_CONTENT`）。**不**用于
 * `expectedMaterializedData`（探针专用）与 `plannedMessage`（只喂影子价）。
 *
 * @param {object} event - 物化出来的事件对象。
 * @returns {object} 同一个对象（便于链式）。
 */
export function markPlaceholderMaterialized(event) {
  if (event === null || typeof event !== 'object') return event
  if (Object.hasOwn(event, PLACEHOLDER_BODY_KEY)) return event
  Object.defineProperty(event, PLACEHOLDER_BODY_KEY, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return event
}

/**
 * 判断一条事件是否带「正文是占位」标记。
 *
 * 这只是个**便利函数**；消费方不 import 它也能判：
 * `event.placeholderBody === true`。两者判据完全等价。
 *
 * ## 限制：**不跨克隆**
 *
 * `placeholderBody` 是非枚举自有属性，`structuredClone` / `JSON` 往返都不复制它。
 * 而宿主写盘前会 `snapshotJsonValue(events)` 克隆整批 → 写盘钩子拿到的是
 * **克隆件**，永远看不到这个标记。
 *
 * 所以「写盘路径」必须改用**克隆安全**的判据 {@link isPlaceholderSeqOf}
 * （按 `store + seq` 查，不依赖任何对象身份）。
 *
 * @param {object} event - 待判事件。
 * @returns {boolean} 是否是「带占位正文的物化事件」。
 */
export function isPlaceholderMaterialized(event) {
  return event !== null && typeof event === 'object' && event[PLACEHOLDER_BODY_KEY] === true
}

/**
 * **克隆安全**地判断「某条 seq 在列存里是不是占位正文」。
 *
 * ## 为什么需要第二个判据
 *
 * {@link isPlaceholderMaterialized} 依赖对象身份（非枚举属性），而宿主写盘前
 * 会先 `snapshotJsonValue(events)` 克隆整批，克隆件上**没有**那个属性。
 * 写盘钩子因此永远判不出占位 —— 这正是本函数存在的理由。
 *
 * 本判据只看 `(store, seq)` 两样东西：
 *   - `store` 是 `CompactLog`（`windowed-log` 里的 `record.store`），
 *   - `seq` 是事件下标。
 *
 * 二者都**不涉及事件对象身份**，所以哪怕拿到的是克隆批次，
 * 「`seq` 是不是占位」仍然查得出来。
 *
 * ## 为什么按 seq 而不是按内容判
 *
 * 占位是**构造期决定的**（`reduced` / `rewrite` 两种策略清空了正文），
 * 已经记在 `store.placeholderSeqs` 里。按内容判（例如「`content` 是空数组」）
 * 会把宿主**本来就空**的消息误判成占位，两条语义必须分开。
 *
 * @param {object} store - `CompactLog` 实例（`record.store`）。
 * @param {number} seq - 事件 seq。
 * @param {number} [prefixLength] - 若给出，要求 `seq < prefixLength`（列存前缀范围内）。
 * @param {boolean} [switched] - `record.switched === true`（decompact 已切回真数组）。
 * @returns {boolean} 该 seq 是否是列存物化出来的占位正文。
 */
export function isPlaceholderSeqOf(store, seq, prefixLength, switched = false) {
  const validSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0
  // 前缀范围判定：给 `prefixLength` 就用调用方的；否则视为「无法限定范围」（保持旧 fail-closed）。
  const inPrefix = validSeq && (typeof prefixLength !== 'number' || seq < prefixLength)
  // fail-closed 只适用于**未切换**的列存会话：切换后 store 被主动释放，
  // 此时不能把任意 seq 都判成占位（否则写守卫会拒掉所有追加）。
  if (store === null || store === undefined || typeof store !== 'object') {
    return inPrefix && switched !== true
  }
  if (!validSeq) return false
  const placeholders = store.placeholderSeqs
  if (!(placeholders instanceof Set)) return false
  const limit = typeof prefixLength === 'number' ? prefixLength : store.length
  if (typeof limit === 'number' && seq >= limit) return false
  return placeholders.has(seq)
}

/** 条数不超过该值的类型视为「冷类型」，整体保留原始 `data`。 */
export const COLD_THRESHOLD = 64

/** 骨架里的字符串超过该长度就视为「内容」，压成 `''`。 */
export const DEFAULT_MAX_STRING = 96

/** LRU 容量：同一 seq 在这么多条之内命中同一对象（`SurfaceManager` 同一性判定）。 */
export const DEFAULT_LRU_CAPACITY = 2000

/**
 * 无论条数多少都**保留 `data` 结构**的类型（但仍会剥掉未被引用的 `header.tools`）。
 *
 * 逐条依据见 `VALIDATORS.md` §3。
 */
export const FULL_TYPES = new Set([
  'request/header',
  'request/context',
  'session/title',
  'session/title-llm-request',
  'session/end-seed',
  'image/offload',
  // `compaction/prune` **必须**显式列出，不能靠「条数 ≤ COLD_THRESHOLD」侥幸。
  //
  // `contextBreakdown` 的 `apply()`（`dsh-token-meter:212`、`:285`）对它读
  // `data.shadowedRange` / `data.shadowedSeqs` / `data.shadowedTokenCount`，
  // 骨架会把 `shadowedRange` 压成 `{}`；`placeSurfaceEvent` 里
  // `claim.start !== op.startSeq` 的比较随后变成 `undefined !== 8` → 抛
  // `has no adjacent shadow price`，或更糟：`SessionSeq(undefined)` **TypeError**。
  //
  // 实测 c6fe563f 只有 41 条（≤64）所以旧代码靠冷类型阈值进了 `'full'`；
  // 只要某个会话超过 64 条就退化成骨架 —— 这是定时炸弹，不是理论风险。
  'compaction/prune',
  // ## 宿主会读 `data` 的类型：**必须**显式列入，不能靠「条数 ≤ COLD_THRESHOLD」侥幸
  //
  // `planRetention` 的冷类型阈值是 `(counts.get(type) ?? 0) <= 64`（本文件 `:2392`）。
  // 也就是说**同类型第 65 条起，整类型退化成骨架**。下面这些类型的 `data` 宿主
  // 有直接读取路径，条数一过 64 就是定时炸弹（不是理论风险：真实会话里
  // `step/start` 动辄上万条、`todo/write` / `command/*` 过百条很常见）：
  //
  // | 类型 | 宿主要读的 `data` |
  // |---|---|
  // | `todo/write` | `dsh-tool-todo` 读 `data.todos`（骨架的 `todos` 靠 `SEMANTIC_ARRAY_KEYS` 保长度，
  // |  | 但 `data` 里的其它标量组字段一旦被压成 `{}`，待办状态就静默变样） |
  // | `agent/inbox/spliced` | `hasPromptRequest` 直接 `for...of` 迭代 `data.inserted` |
  // | `subagent/catalog` | `dsh-subagent` 读 `data.name` / 目录项，按值匹配 |
  // | `compaction/start` `compaction/end` | `contextBreakdown` 的 `apply()` 读区间/seq 段 |
  // | `turn/start` `turn/end` | 折叠状态机的 turn 关联、`reason.error` 终态判定 |
  // | `step/start` `step/end` | `token-meter` 的 turn/step 匹配（`:545`/`:556`） |
  // | `command/run` `command/done` | 命令面板/历史投影读 `data` 的字段组 |
  // | `llm/retry` `llm/retry-started` | 重试链路读 attempt/原因字段 |
  // | `agent-preset/selected` | 预设投影读选中项（按值分类） |
  // | `plan/mode` | 计划模式投影读 `data.mode` 一类状态 |
  // | `working-directory/change` | 工作目录投影读 `data.cwd`（绝对路径，**极易** >96，
  // |  | 一旦走骨架/列存长度判定就会变空 —— 见 {@link decideContent} 的行级修正） |
  'todo/write',
  'agent/inbox/spliced',
  'subagent/catalog',
  'compaction/start',
  'compaction/end',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'command/run',
  'command/done',
  'llm/retry',
  'llm/retry-started',
  'agent-preset/selected',
  'plan/mode',
  'working-directory/change',
])

/**
 * 保留 `data`、但把列出的内容字段清空的类型。
 *
 * `compaction/summary` 实测 24 KB/条（`summary` 正文 + `rawOutput`），
 * 116 条就是 2.8 MB（28 B/事件）。清掉两个内容数组后只剩 1.6 KB/条，
 * 而 `token-meter` 真正读的 `shadowedSeqs` / `shadowedRange` /
 * `shadowedTokenCount` / `usage` **全部保留**。
 */
export const REDUCED_TYPES = new Map([
  ['compaction/summary', ['summary', 'rawOutput']],
])

/**
 * 即使长度没超限也按「内容」处理的字段名（点分路径末段匹配）。
 *
 * 这些字段的取值是给人看的正文/工具参数，不是状态机输入；留着会按
 * 「每事件一条唯一长串」计价，性价比最差。实测 c6fe563f 里
 * `tool/call.arguments` 一处就占 14.2 M 字符（140 B/事件）、
 * `job/{registered,settled}.label` 合计 5.9 M 字符。
 */
export const CONTENT_KEYS = new Set([
  'arguments',
  'label',
  'detail',
  'text',
  'summary',
  'rawOutput',
  'description',
  'prompt',
  'body',
  'output',
  'message',
  'reasoning',
])

/**
 * 「**类型 + 字段 + 工具名**」三维白名单：这些字段虽然属于 {@link CONTENT_KEYS}，
 * 但对**特定工具**是**结构化语义字段**，清空会让下游插件解析失败。
 *
 * | 事件 | 字段 | 清空后的后果 |
 * |---|---|---|
 * | `tool/call` | `data.arguments` | `JSON.parse('')` 抛 → `action-cards` 不建卡 |
 * | `tool/ptc-dispatch` | `data.content` | `ask_user_question` 不登记；`isPendingResult([])` 恒 false → 问题被当「已结束」丢弃 |
 *
 * 为什么只放这几个名字：`tool/call.arguments` 在 c6fe563f 单处占 14.2 M 字符
 * （140 B/事件），全保留会打穿列存体积目标。
 *
 * @type {ReadonlyMap<string, { key: string, names: ReadonlySet<string> }>}
 */
const CONTENT_KEEP_BY_TOOL = new Map([
  ['tool/call', { key: 'arguments', names: new Set(['ask_user_question', 'propose_action']) }],
  ['tool/ptc-dispatch', { key: 'content', names: new Set(['ask_user_question']) }],
])

/** `surfaceOp` 枚举：无 surfaceOp（用 2 bit 存，见 {@link PackedOps}）。 */
const OP_NONE = 0
/** `surfaceOp` 枚举：`'append'`。 */
const OP_APPEND = 1
/** `surfaceOp` 枚举：replace 对象。 */
const OP_REPLACE = 2

/** `skeletonizeEvent` 给消息造的合成 id 前缀。 */
const SEQUENCE_TEXT_PREFIX = 'skeleton-'

/**
 * 消息类事件「原本有正文」时用的占位块（与 `slim-events.EMPTY_TEXT_BLOCK` 同形）。
 *
 * ## 为什么必须有这个占位块
 *
 * `deriveEventMessage`（`dsh-session/lib/index.js:218-231`）对
 * `system` / `developer` / `assistant` 消息有一条硬编码：
 *
 * ```js
 * if (event.data.message.content.length === 0) return null
 * ```
 *
 * 骨架把 `content` 清成 `[]` 后，**每一条** assistant/system 消息都会被判定为
 * 「不产出消息」→ `deriveMessages()` 静默少掉 12% 历史，**全程不抛异常**。
 * `tools/probe-compact-contract.mjs` 实测 c6fe563f 少 12,419 条、
 * 2f6ffdc8 少 7,121 条（`assistant/message` + `system/message`）。
 *
 * 反过来，**原本就空**的消息必须**保持**空数组（宿主用
 * `content.length === 0` 表示「空节点只占 surface 位置、不进历史」），
 * 给它们塞占位块会让 `derived` 多出消息。
 *
 * 所以需要 1 bit/事件记录「原本有没有正文」，见 {@link CompactLog#contentFilled}。
 */
const FILLED_TEXT_BLOCK = Object.freeze({ type: 'text', text: '' })

/**
 * `timeAt` 的前缀和检查点步长。
 *
 * `timeGaps` 存相邻差值；为了单点查询不用从头累加，每 `stride` 个事件额外存
 * 一个**绝对前缀和**（`Float64Array`，`8/stride B/ev`）。
 * stride=64 → 0.125 B/ev，查询最多 64 步。
 */
const TIME_CHECKPOINT_STRIDE = 64

/**
 * `Uint16` 相邻间隔上限。
 *
 * 实测四个真实会话里 **88~93%** 的相邻间隔 ≤ 65,535 ms
 * （`a84d0598` 31,977/50,517、`c6fe563f` 61,907/100,975、
 * `6e78a916` 72,914/106,736、`2f6ffdc8` 34,030/56,995），
 * 所以主列用 `Uint16Array`（2 B/事件），超出的进旁路 `Map`。
 * 早先用 `Int32Array` 直存，白扔 2 B/事件（200 KB/10 万条）。
 */
const TIME_GAP_LIMIT = 65535

/** 消息类事件类型（与宿主 `isMessageEventType` 一致）。 */
const MESSAGE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

// ---------------------------------------------------------------------------
// 「净影子价」：让宿主 **restore()** 不崩（宿主核心路径，不是插件适配）
// ---------------------------------------------------------------------------
//
// `contextPressure` 状态里 `surfaceTokens` 的算法是
// （`dsh-token-meter:380` 的 `foldSurfaceProjection`）：
//
//     append  : surfaceTokens += price(message)
//     replace : surfaceTokens += price(new) − claim.tokens
//
// 其中 `claim.tokens` 来自 `compaction/{summary,prune}.data.shadowedTokenCount`，
// 是宿主**写盘时按真身价算好的和**（c6fe563f 合计 9,936,059）。
//
// 压缩后，被遮蔽节点的 message 是骨架（price 只有 0~8），而
// `shadowedTokenCount` 仍是真身价 → **加的少、减的多** → `surfaceTokens` 变负
// （实测 −5,191,116 ~ −9,214,140）。
//
// `contextPressureStateSchema` 要求 `surfaceTokens` 是 `nonnegative`
// （`dsh-token-meter:378`），而 `SessionProjectionRegistry.restore()`
// （`dsh-session-projection/lib/index.js:424`）**直接** `stateSchema.parse(row.val)`，
// 该路径**没有 try/catch**（只有 `viewCheckpoint` 有）。
// 于是「把视图写出的 checkpoint 拿去恢复会话」必定抛 →
// **宿主打不开会话**。这是宿主核心路径，不是某个插件的输出偏差。
//
// ## 修法
//
// 构建期按「即将物化的形态」重算每个 compaction 事件的影子和，物化时替换
// `shadowedTokenCount`。这样「加骨架价、减骨架价」精确抵消，
// `surfaceTokens` = 存活节点的价之和，非负且与视图自洽。
//
// 成本：157 个整数（约 0.01 B/事件），**正文一个字节都没留**。

/** 固定文本密度启发式（与宿主 `CHARS_PER_TOKEN` 一致）。 */
const CHARS_PER_TOKEN = 4

/** 每块结构开销（与宿主 `BLOCK_OVERHEAD` 一致）。 */
const BLOCK_OVERHEAD = 4

/**
 * 按宿主 `estimateStructuralBlock`（`dsh-token-meter:26-32`）定价一个非文本块。
 *
 * @param {object} block - 内容块。
 * @returns {number} 启发式 token 数。
 */
function priceStructuralBlock(block) {
  if (block.type === 'image') {
    const reference = { ...block }
    delete reference.offloaded
    return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(reference).length / CHARS_PER_TOKEN)
  }
  return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
}

/**
 * 按宿主 `estimateContent`（`dsh-token-meter:38-51`）定价内容块数组。
 *
 * @param {readonly object[]} blocks - 内容块。
 * @returns {number} 启发式 token 数。
 */
function priceContent(blocks) {
  let tokens = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + Math.ceil(block.arguments.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      default:
        tokens += priceStructuralBlock(block)
    }
  }
  return tokens
}

/**
 * 按宿主 `estimateSystemMessage`（`dsh-token-meter:60-65`）定价 system 消息。
 *
 * @param {object} message - system 角色消息。
 * @returns {number} 启发式 token 数。
 */
function priceSystemMessage(message) {
  const content = message.content
  if (!Array.isArray(content) || content.length === 0) return 0
  let characters = 0
  for (const block of content) characters += block.type === 'text' ? block.text.length : JSON.stringify(block).length
  return Math.ceil(characters / CHARS_PER_TOKEN) + 4
}

/**
 * 按宿主 `estimateMessage`（`dsh-token-meter:72-75`）定价一条模型可见消息。
 *
 * @param {object} message - 消息对象。
 * @returns {number} 启发式 token 数。
 */
function priceMessage(message) {
  if (message.role === 'system') return priceSystemMessage(message)
  const content = message.content
  return priceContent(Array.isArray(content) ? content : []) + 4
}

/**
 * 取一条事件**按保留策略物化后**的模型可见消息（只用于定价，不产生常驻）。
 *
 * @param {object} event - 原始事件。
 * @param {string} plan - 该事件的保留策略。
 * @returns {object | undefined} 消息对象。
 */
function plannedMessage(event, plan) {
  const type = event.type
  if (!MESSAGE_TYPES.has(type)) return undefined
  const original = type === 'user/message' ? event.data : event.data?.message
  // 这些策略**保留正文** → 按真身定价。
  if (plan === 'full' || plan === 'imageTarget' || plan === 'surfaceMessage') return original
  // `rewrite`（`tool/result` replace 对）**清掉**了 `message.content`
  // （见构造函数里的 `'rewrite'` 分支），所以必须按空内容定价，
  // 否则影子价会远大于视图实际加进去的价（实测 a84d0598
  // `adds=342,213` vs `claims=659,648`，差出一个负数）。
  if (plan === 'rewrite') return { role: original?.role, content: EMPTY_CONTENT }
  // 骨架：`content` 是 `[]` 或一个空 text 占位块（`contentFilled`）。
  const filled = Array.isArray(original?.content) && original.content.length > 0
  return { role: original?.role, content: filled ? [FILLED_TEXT_BLOCK] : EMPTY_CONTENT }
}

/** 需要「净影子价」修正的 compaction 类型（宿主读 `shadowedTokenCount` 的两处）。 */
const SHADOW_PRICE_TYPES = new Set(['compaction/summary', 'compaction/prune'])

/**
 * 取一条 `assistant/message` 的 `usage`，包含「只出现在 stream 里」的情况。
 *
 * 宿主 `usageOf`（`dsh-token-meter:370-372`）先看 `data.usage`，没有就取
 * `data.stream` 里最后一个带 `usage` 的 chunk。骨架丢掉 `stream`，
 * 所以构建期必须把 stream 里的 usage **提取出来单独存**，否则那几条会丢用量。
 *
 * 详见构造函数里「`assistant/message.data.usage` 的保真」那段注释。
 *
 * @param {object} event - `assistant/message` 事件。
 * @returns {object | undefined} usage 对象。
 */
function usageOfAssistant(event) {
  const direct = event.data?.usage
  if (direct !== undefined && direct !== null && typeof direct === 'object') return direct
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index--) {
    const record = stream[index]
    if (record === null || typeof record !== 'object') continue
    // 真实 provider 记录是 `{type:'chunk', chunk:{type:'usage', usage}}`
    // （`slim-events` 已按此形态修过；本模块此前只认顶层 `usage` → 用量整条丢失）。
    const chunk = record.chunk
    if (chunk !== null && typeof chunk === 'object' && chunk.type === 'usage') {
      const chunkUsage = chunk.usage
      if (chunkUsage !== undefined && chunkUsage !== null && typeof chunkUsage === 'object') return chunkUsage
    }
    // 兼容旧/合成形态：顶层 `usage`。
    const usage = record.usage
    if (usage !== undefined && usage !== null && typeof usage === 'object') return usage
  }
  return undefined
}

/**
 * 取一条 `assistant/attempt` 的 `usage`（**只能**来自 stream）。
 *
 * 宿主 `usageOf`（`dsh-token-meter/lib/types/usage-projection.js:60-66`）对
 * `assistant/message` 先看 `data.usage`，但 `assistant/attempt` **只**认
 * `lastAssistantStreamChunk(event.data.stream, 'usage')?.usage`
 * （`dsh-llm/lib/index.js`：倒序找 `record.type === 'chunk'` 且
 * `record.chunk.type === 'usage'`，返回 `record.chunk`）。attempt 没有
 * `data.usage` 这条通路，所以骨架把 `stream` 清成 `[]` 之后它的用量就整条丢了
 * （实测 6e78a916 的 3 条 / 2f6ffdc8 的 2 条，见 `TOKEN-USAGE-DIAGNOSIS.md`）。
 *
 * 因此构建期把这一条 usage 提取出来存进 usage 窄整数列，
 * 物化时由 {@link withUsage} 合成单条 stream 记录还给宿主。
 *
 * @param {object} event - `assistant/attempt` 事件。
 * @returns {object | undefined} usage 对象。
 */
function attemptUsageOf(event) {
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index--) {
    const record = stream[index]
    if (record === null || typeof record !== 'object') continue
    if (record.type !== 'chunk') continue
    const chunk = record.chunk
    if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage') continue
    const usage = chunk.usage
    if (usage !== undefined && usage !== null && typeof usage === 'object') return usage
  }
  return undefined
}

/**
 * 一条结算事件（`assistant/message` / `assistant/attempt`）该保真哪个 usage。
 *
 * **实现与 oracle 的唯一来源**：`CompactLog._build` 与导出的
 * {@link expectedMaterializedData} 都只调这一个函数，不各写一套。
 *
 * @param {object} event - 事件。
 * @returns {object | undefined} usage 对象。
 */
function settlementUsageOf(event) {
  const type = event.type
  if (type === 'assistant/message') return usageOfAssistant(event)
  if (type === 'assistant/attempt') return attemptUsageOf(event)
  return undefined
}

/** 数字序列里「看起来是 epoch ms」的阈值（毫秒）。 */
const EPOCH_HINT = 1e11

/**
 * 2 bit/事件的 `surfaceOp` 列。
 *
 * 不用 `Uint8Array`（1 B/ev）而用 2 bit（0.25 B/ev）：10 万条省 75 KB。
 */
export class PackedOps {
  /**
   * @param {number} length - 事件数。
   */
  constructor(length) {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new RangeError(`PackedOps length must be a non-negative safe integer, got ${String(length)}`) //#FSP:07DA4
    }
    /** 记录容量：越界 get/set 必须显式失败，不能静默读到 0 / 写坏相邻位。 */
    this.length = length
    this.bytes = new Uint8Array((length * 2 + 7) >> 3)
  }

  /** @param {number} index - 待校验下标。 */
  assertIndex(index) {
    if (!Number.isInteger(index)) {
      throw new TypeError(`PackedOps index must be an integer, got ${String(index)}`) //#FSP:07F4D
    }
    if (index < 0 || index >= this.length) {
      throw new RangeError(`PackedOps index out of range: ${index} (length=${this.length})`) //#FSP:07FE3
    }
  }

  /**
   * 写入。
   *
   * @param {number} index - 事件下标。
   * @param {number} code - 枚举码（0/1/2；2 bit 列，允许 0..3）。
   * @returns {void}
   */
  set(index, code) {
    this.assertIndex(index)
    if (!Number.isInteger(code) || code < 0 || code > 3) {
      throw new RangeError(`PackedOps code must be an integer in [0,3], got ${String(code)}`) //#FSP:08174
    }
    const bit = index * 2
    const byte = bit >> 3
    const shift = bit & 7
    this.bytes[byte] = (this.bytes[byte] & ~(3 << shift)) | (code << shift)
  }

  /**
   * 读取。
   *
   * @param {number} index - 事件下标。
   * @returns {number} 枚举码。
   */
  get(index) {
    this.assertIndex(index)
    const bit = index * 2
    return (this.bytes[bit >> 3] >> (bit & 7)) & 3
  }

  /**
   * 常驻字节数。
   *
   * @returns {number} 字节数。
   */
  residentBytes() {
    return this.bytes.byteLength
  }
}

/** 位图取位。 */
function bitGet(bitmap, index) {
  return (bitmap[index >> 3] & (1 << (index & 7))) !== 0
}

/** 位图置位。 */
function bitSet(bitmap, index) {
  bitmap[index >> 3] |= 1 << (index & 7)
}

/**
 * 分配一个能装下 `rows` 个位的位图。
 *
 * @param {number} rows - 行数。
 * @returns {Uint8Array} 位图。
 */
function allocBits(rows) {
  return new Uint8Array((rows + 7) >> 3)
}

/**
 * 判断点分路径末段是否属于内容字段。
 *
 * @param {string} path - 点分路径。
 * @returns {boolean} 是否为内容字段。
 */
function isContentPath(path) {
  const dot = path.lastIndexOf('.')
  return CONTENT_KEYS.has(dot === -1 ? path : path.slice(dot + 1))
}

/**
 * 建一个空的形状树节点。
 *
 * @param {string} key - 在父对象里的键名。
 * @param {string} path - 点分路径（用于内容判定）。
 * @returns {object} 树节点。
 */
function createNode(key, path) {
  return {
    key,
    path,
    /** 已确定的种类；`undefined` 表示还没见到值。 */
    kind: undefined,
    /** 值种类冲突次数（>0 → 退回 `raw` 保底）。 */
    conflicts: 0,
    /** 每行的原始值（`undefined` = 该行没有这个键）。 */
    values: [],
    /** `kind === 'object'` 时的子节点，保持首次出现顺序 → 重建键序稳定。 */
    children: new Map(),
    /** 出现位图；`undefined` 表示每行都有。 */
    present: undefined,
    /** 已编译的写入闭包。 */
    write: undefined,
    /** 是否按「内容」处理（只对字符串槽位有效；**只由字段名决定**，见 {@link decideContent}）。 */
    content: false,
    /**
     * 行级内容位图（只对字符串槽位有效）：该行的值属于「超长，不进全局字典」。
     *
     * `undefined` 表示该槽位没有超长行。见 {@link decideContent} 与
     * `compileNode` 的 `'string'` 分支：位为 1 的行按**行级旁路**保留真值。
     */
    contentRows: undefined,
    /**
     * 逐行清空位图（只对字符串槽位有效）：位为 1 的行**清成 `''`**，其余行保留真值。
     *
     * 用于「类型 + 字段 + 工具名」白名单（{@link CONTENT_KEEP_BY_TOOL}）：
     * 同一列里只有少数几个工具的载荷要保留，其余照旧清空。
     * `undefined` 表示该槽位走「整列 `content`」或普通行级规则。
     */
    clearRows: undefined,
  }
}

/**
 * 把一个节点的 `values` 补齐到 `row` 行（缺的都算「该行没有这个键」）。
 *
 * **必须按行号写入**：子节点可能在流的中途才第一次出现（例如某类型只有
 * 部分事件带 `meta`）。若新节点从空数组开始 `push`，它的第 0 项会被当成
 * 第 0 行 → 整个类型错位。所以写入前统一补齐。
 *
 * @param {object} node - 树节点。
 * @param {number} row - 目标行号。
 * @returns {void}
 */
function padToRow(node, row) {
  const values = node.values
  while (values.length < row) values.push(undefined)
}

/**
 * 记录一次种类声明；冲突时降级为 `raw` 保底。
 *
 * @param {object} node - 树节点。
 * @param {string} kind - 观察到的种类。
 * @returns {void}
 */
function claimKind(node, kind) {
  if (node.kind === undefined) {
    node.kind = kind
    return
  }
  if (node.kind === kind) return
  // `seqlist` 与 `constArray` 都是数组，可以共存。
  if ((node.kind === 'seqlist' && kind === 'constArray') || (node.kind === 'constArray' && kind === 'seqlist')) {
    node.kind = 'seqlist'
    return
  }
  if (node.kind !== 'raw') {
    node.conflicts += 1
    node.kind = 'raw'
  }
}

/**
 * 把一个值登记到形状树上。
 *
 * @param {object} node - 当前节点。
 * @param {number} row - 该值所属的行号（同类型事件按 seq 升序）。
 * @param {unknown} value - 要登记的值（`undefined` 表示该行缺席）。
 * @param {number} seq - 事件 seq（识别 `skeleton-<seq>` 派生串）。
 * @returns {void}
 */
function observe(node, row, value, seq) {
  padToRow(node, row)
  if (value === undefined) {
    node.values.push(undefined)
    return
  }
  if (value === null) {
    claimKind(node, 'null')
    node.values.push(null)
    return
  }
  if (Array.isArray(value)) {
    let kind = 'seqlist'
    if (value.length === 0) kind = 'constArray'
    else {
      for (const item of value) {
        if (!Number.isSafeInteger(item) || item < 0) { kind = 'raw'; break }
      }
    }
    claimKind(node, kind)
    // 原始值一律留着：`raw` 保底还需要它。形状树在构建结束后整棵丢弃，
    // 所以这份内存在常驻里不存在（但它确实占用构建期峰值）。
    node.values.push(value)
    return
  }
  if (typeof value === 'object') {
    claimKind(node, 'object')
    const record = /** @type {Record<string, unknown>} */ (value)
    for (const key of Object.keys(record)) {
      let child = node.children.get(key)
      if (child === undefined) {
        child = createNode(key, node.path === '' ? key : `${node.path}.${key}`)
        node.children.set(key, child)
      }
      observe(child, row, record[key], seq)
    }
    node.values.push(value)
    return
  }
  const kind = typeof value
  if (kind === 'string' && value === `${SEQUENCE_TEXT_PREFIX}${seq}`) {
    claimKind(node, 'sequenceText')
    node.values.push(value)
    return
  }
  claimKind(node, kind)
  node.values.push(value)
}
/**
 * 把一个子值登记到父节点的子树里。
 *
 * @param {object} parent - 父节点。
 * @param {string} key - 键名。
 * @param {number} row - 该值所属的行号。
 * @param {unknown} value - 值。
 * @param {number} seq - 事件 seq。
 * @returns {void}
 */
function observeChild(parent, key, row, value, seq) {
  let child = parent.children.get(key)
  if (child === undefined) {
    child = createNode(key, key)
    parent.children.set(key, child)
  }
  observe(child, row, value, seq)
}

/**
 * 计算一个节点的出现位图。
 *
 * @param {object} node - 树节点。
 * @returns {Uint8Array | undefined} 位图；每行都有时返回 `undefined`。
 */
function computePresence(node) {
  const values = node.values
  let missing = 0
  for (let row = 0; row < values.length; row++) if (values[row] === undefined) missing += 1
  if (missing === 0) return undefined
  const bitmap = allocBits(values.length)
  for (let row = 0; row < values.length; row++) if (values[row] !== undefined) bitSet(bitmap, row)
  return bitmap
}

/**
 * 数字列选型：能窄就窄。
 *
 * ## 不建会话级中间数组（红线）
 *
 * 旧实现由调用方先造 `dense = new Array(rows)`，本函数再用 `Float64Array.from(values)`
 * 或 `Int32Array.from(shifted)`——每个数字槽位都要一份长度 = 类型行数的 JS 数组，
 * 外加 epoch 分支的 `shifted`。现在改为**两遍扫 `node.values`**：先选型，再直接
 * 填进目标 typed array（缺席行按旧口径写 0）。临时对象只有最终那一列。
 *
 * @param {readonly unknown[]} values - 逐行数字（`undefined` = 该行缺席）。
 * @param {number} rows - 行数（= 该类型的行数，不是会话总长）。
 * @param {number} timeBase - 时间基准（识别 epoch ms 槽位）。
 * @returns {{ column: import('node:buffer').NonSharedBuffer | Int32Array | Float64Array | Uint8Array | Uint16Array | Int8Array, delta: boolean, timeBase?: number }} 列、是否按时间差分、以及差分用的基准。
 */
function buildNumberColumn(values, rows, timeBase) {
  let min = Infinity
  let max = -Infinity
  let allInteger = true
  let allEpoch = true
  for (let row = 0; row < rows; row++) {
    // 缺席行在旧 `dense` 里就是 0：按同一口径参与选型（否则类型会漂移）。
    const value = values[row] === undefined ? 0 : values[row]
    if (typeof value !== 'number' || !Number.isInteger(value)) { allInteger = false; allEpoch = false }
    if (value < min) min = value
    if (value > max) max = value
    if (value < timeBase - EPOCH_HINT || value > timeBase + EPOCH_HINT) allEpoch = false
  }
  /**
   * 直接分配 + 填充；`map` 只给 epoch 分支做差分。
   * `missing` 是该列缺席行的取值：普通列 = 0（旧 dense 口径）；epoch 差分列 =
   * `-timeBase`（旧实现 dense 写 0 再减 timeBase，读出 `timeBase + column` 仍是 0），
   * 两种都不能漂移。
   */
  const fill = (Ctor, map, missing = 0) => {
    const column = new Ctor(rows)
    for (let row = 0; row < rows; row++) {
      const raw = values[row]
      column[row] = raw === undefined ? missing : (map === undefined ? raw : map(raw))
    }
    return column
  }
  if (!allInteger) return { column: fill(Float64Array), delta: false }
  // epoch 分支只在「相对 `timeBase` 的偏移能装进 Int32」时才可用。
  //
  // `EPOCH_HINT = 1e11`（约 3.17 年），而 Int32 上限只有 2.147e9 —— 两者差 46 倍。
  // 改前只要落在 `timeBase ± 1e11` 就无条件走 `Int32Array`，偏移超出 32 位时
  // **静默回绕**（3e9 → 负数），宿主拿到的时间戳完全错误且不抛错。
  // 用户复现：`events[0].time = 1000.5` 时 `timeBase` 是小数，整数列的差值
  // （1000-1000.5 = -0.5）被 Int32Array **向零截断**成 0 → 读回全是 1000.5。
  // 所以差分分支还要求**差值是安全整数**（timeBase 与 min/max 都整数）。
  const deltaMin = min - timeBase
  const deltaMax = max - timeBase
  const int32Safe = Number.isSafeInteger(timeBase)
    && Number.isSafeInteger(deltaMin) && Number.isSafeInteger(deltaMax)
    && deltaMin >= -2147483648 && deltaMax <= 2147483647
  if (allEpoch && min <= timeBase && max >= timeBase && int32Safe) {
    // epoch ms 槽位（`job.startedAt`/`finishedAt`）：存「相对 timeBase」的 Int32。
    // `timeBase` **必须**一起返回：`compileNode` 的 `'number'` 分支写的是
    // `timeBase + column[row]`。早先这里没返回它 → 解构得到 `undefined` →
    // `undefined + 数字 = NaN` → 整列读出来是 `NaN`（JSON 里是 `null`），
    // 宿主拿到的时间戳全是空值（静默丢值，不抛错）。
    return { column: fill(Int32Array, (value) => value - timeBase, -timeBase), delta: true, timeBase }
  }
  if (min >= 0) {
    if (max <= 255) return { column: fill(Uint8Array), delta: false }
    if (max <= 65535) return { column: fill(Uint16Array), delta: false }
    if (min >= -2147483648 && max <= 2147483647) return { column: fill(Int32Array), delta: false }
  }
  if (min >= -128 && max <= 127) return { column: fill(Int8Array), delta: false }
  if (min >= -2147483648 && max <= 2147483647) return { column: fill(Int32Array), delta: false }
  return { column: fill(Float64Array), delta: false }
}

/**
 * 编码「非负整数数组」槽位（`sourceEventSeqs`）。
 *
 * ## 布局
 *
 * `sourceEventSeqs` 里的 seq **恒小于当前事件 seq**（宿主
 * `assertSourceEventReferences` 强制），所以可以用「相对当前 seq 的负差值」存，
 * 差值通常很小（同 turn 内相邻几条）→ `Uint16Array` 够用。
 *
 *   - `column[row] === 0` → 该行没有 `sourceEventSeqs`
 *   - `column[row] === d + 1`（`d < 0xFFFF`）→ 单元素 `[seq - d]`
 *   - `column[row] === 0xFFFF` → 多元素，偏移在 `pool`：`pool[offset]` 是长度，
 *     随后是**负差值**。
 *
 * 实测单元素占 11,545 / 11,661（99%），差值都 < 65,535，
 * 所以主列用 `Uint16Array`（2 B/事件）而不是 `Int32Array`（4 B/事件）。
 * 早先用 Int32 直存绝对值，单这一项就是 8.56 B/事件。
 *
 * @param {readonly unknown[]} values - 每行的数组（或 `undefined`）。
 * @param {number} rows - 行数。
 * @param {(row: number) => number} seqOfRow - 行号 → 该行的 seq。
 * @returns {{ column: Uint16Array, pool: Int32Array, pooled: number }} 主列、共享池、多元素行数。
 */
function encodeSeqList(values, rows, seqOfRow) {
  const column = new Uint16Array(rows)
  /** 多元素行：`{ offset, length, seq, list }`（实测 < 200 条）。 */
  const chunks = []
  /** 多元素行的行号 → 池偏移。 */
  const offsets = new Map()
  let poolSize = 0
  for (let row = 0; row < rows; row++) {
    const list = values[row]
    if (!Array.isArray(list)) continue
    const seq = seqOfRow(row)
    if (list.length === 0) {
      // 空数组 ≠ 缺席：column=0 的语义是 undefined。空数组用 pool 长度 0 表示。
      column[row] = 0xffff
      offsets.set(row, poolSize)
      chunks.push({ offset: poolSize, length: 0, seq, list })
      poolSize += 1
      continue
    }
    if (list.length === 1) {
      const delta = seq - list[0]
      // 单元素快路径编码成 `delta + 1`，而 `0xffff` 是「多元素 → 查 pool」的
      // **哨兵**。所以可编码的 delta 上限是 `0xfffd`（+1 后最大 `0xfffe`）。
      // 改前判据是 `delta < 0xffff`：`delta === 0xfffe` 会编码成 `0xffff`，
      // 解码时被当成哨兵 → `pool[offsets 缺失]` → `[undefined]`。
      if (delta > 0 && delta <= 0xfffd) { column[row] = delta + 1; continue }
    }
    column[row] = 0xffff
    offsets.set(row, poolSize)
    chunks.push({ offset: poolSize, length: list.length, seq, list })
    poolSize += list.length + 1
  }
  // Float64：seqlist 元素允许任意非负 safe integer（Int32 会静默溢出 >2^31）。
  const pool = new Float64Array(poolSize)
  for (const chunk of chunks) {
    let cursor = chunk.offset
    pool[cursor] = chunk.length
    for (const item of chunk.list) pool[++cursor] = item - chunk.seq
  }
  return { column, pool, offsets }
}

/**
 * 还原一个 `sourceEventSeqs` 槽位。
 *
 * @param {number} value - 主列里的编码值。
 * @param {Int32Array} pool - 多元素共享池。
 * @param {Map<number, number>} offsets - 多元素行的池偏移。
 * @param {number} row - 行号。
 * @param {number} seq - 当前事件的 seq。
 * @returns {number[] | undefined} seq 数组；该行没有时返回 `undefined`。
 */
function decodeSeqList(value, pool, offsets, row, seq) {
  if (value === 0) return undefined
  if (value !== 0xffff) return [seq - (value - 1)]
  let cursor = offsets.get(row)
  const length = pool[cursor]
  const out = new Array(length)
  for (let index = 0; index < length; index++) out[index] = seq + pool[++cursor]
  return out
}

/**
 * 记账一个槽位的列字节，并（可选）记进逐槽位明细。
 *
 * @param {object} context - 构建上下文。
 * @param {object} node - 槽位节点。
 * @param {number} bytes - 该槽位占用的字节数。
 * @returns {void}
 */
function chargeColumn(context, node, bytes) {
  context.columnBytes += bytes
  const detail = context.columnDetail
  if (detail === undefined) return
  const label = node.path === '' ? `(root).${node.key}` : node.path
  detail.set(label, (detail.get(label) ?? 0) + bytes)
}

/**
 * 自底向上编译一棵子树：先算出现位图、先编译子节点，再编译自己。
 *
 * 顺序不能反：`object` 节点编译时要拿到子节点**已就绪**的 `write`。
 * 一棵树只编译一次（重复编译会重复分配列并双计 `columnBytes`）。
 *
 * @param {object} node - 子树根。
 * @param {object} context - 构建上下文。
 * @returns {(row: number, seq: number, parent: Record<string, unknown>) => void} 写入闭包。
 */
function compileTreeNode(node, context) {
  node.present = computePresence(node)
  if (node.present !== undefined) chargeColumn(context, node, node.present.byteLength)
  for (const child of node.children.values()) compileTreeNode(child, context)
  node.write = compileNode(node, context)
  return node.write
}

/**
 * 为一个节点选定列并编译写入闭包。
 *
 * 每个 `(type, path)` 只编译一次，`materialize` 时逐节点调用 →
 * 无反射、无字符串查表。
 *
 * @param {object} node - 树节点。
 * @param {object} context - 构建上下文。
 * @returns {(row: number, seq: number, parent: Record<string, unknown>) => void} 写入闭包。
 */
function compileNode(node, context) {
  const key = node.key
  const present = node.present
  const rows = node.values.length
  const guard = present === undefined ? null : (row) => bitGet(present, row)

  // 该槽位在某类型里**一次都没出现过**（`sourceEventSeqs` 就是这样，
  // 它作为根的子节点为每条事件调用 `observeChild`，但大多数类型从不携带它）。
  //
  // 必须在这里就返回**零字节**的 no-op：否则会掉进 `default` 的 `raw` 保底
  // 分支、按 `rows * 8` 记账（`step/start` 12,425 行就是 99,400 B），
  // 而实际一个字节都不用存。实测这一项虚报 8.3 B/事件（841 KB）。
  if (node.kind === undefined) return NOOP_WRITER

  /** 包一层出现判定（没有位图时直接返回原闭包，不多一层调用）。 */
  const wrap = (write) => (guard === null ? write : (row, seq, parent) => { if (guard(row)) write(row, seq, parent) })

  switch (node.kind) {
    case 'null': {
      return wrap((_row, _seq, parent) => { setOwn(parent, key, null) })
    }
    case 'constArray': {
      return wrap((_row, _seq, parent) => { setOwn(parent, key, EMPTY_CONTENT) })
    }
    case 'boolean': {
      const column = new Uint8Array(rows)
      for (let row = 0; row < rows; row++) if (node.values[row] === true) column[row] = 1
      chargeColumn(context, node, column.byteLength)
      return wrap((row, _seq, parent) => { setOwn(parent, key, column[row] !== 0) })
    }
    case 'number': {
      // ## 缺失的**唯一**表示：`node.present` 位图
      //
      // 数字列必须**稠密**（`buildNumberColumn` 会走 `Float64Array.from` /
      // 整数列选型），所以缺席行只能填一个占位数值。本文件里这个占位数值
      // 恒为 `0`，但**它不是「缺失」的表示** —— 缺失由
      // `node.present`（{@link computePresence}）唯一表示。
      //
      // 强行保证二者绑定：只要出现过缺席行，就必须有位图，否则
      // `wrap` 不会生成 `guard`，那个 0 就会被当成真实数值读出去。
      // 这条不变式之前只是「靠 `computePresence` 恰好总返回位图」的默契，
      // 现在编译期硬校验。
      /** 本槽位的缺席行数（> 0 就必须有位图）。 */
      let missedRows = 0
      for (let row = 0; row < rows; row++) {
        const value = node.values[row]
        if (value === undefined) {
          missedRows += 1
          continue
        }
        if (typeof value !== 'number') {
          // 已定义但不是数字 → 形状树分类错误。改前这里静默写成 `0`，
          // 宿主会拿到**假的数值**且无任何迹象。现在直接抛。
          throw compactLogError(COMPACT_LOG_CODE.NUMBER_SLOT, 'compact-log.js:compileNode', { //#FSP:0CD7F
            row,
            key,
            note: `seen=${value === null ? 'null' : typeof value}`,
          })
        }
      }
      if (missedRows > 0 && node.present === undefined) {
        // 有缺席行却没有位图 → 稠密填充的 0 会被当成真实值读出去。
        // 这是「两套缺失表示并存」的唯一危险组合，直接禁止。
        throw compactLogError(COMPACT_LOG_CODE.NUMBER_MISSING_MASK, 'compact-log.js:compileNode', { //#FSP:0CF5D
          key,
          note: `missedRows=${missedRows} rows=${rows}`,
        })
      }
      // 直接把 `node.values` 交给选型器：不再为每个数字槽位造长度 = rows 的 JS 数组。
      const { column, delta, timeBase } = buildNumberColumn(node.values, rows, context.timeBase)
      chargeColumn(context, node, column.byteLength)
      return delta
        ? wrap((row, _seq, parent) => { setOwn(parent, key, timeBase + column[row]) })
        : wrap((row, _seq, parent) => { setOwn(parent, key, column[row]) })
    }
    case 'string': {
      if (node.content) {
        context.droppedStringSlots += 1
        return wrap((_row, _seq, parent) => { setOwn(parent, key, '') })
      }
      // ## 逐行清空（「类型 + 字段 + 工具名」白名单，见 {@link CONTENT_KEEP_BY_TOOL}）
      //
      // 与下面的 `contentRows` 互补：`clearRows` 位为 1 的行**写 `''`**，
      // 为 0 的行保留真值（走窄整数列 + 全局字典）。
      // 被清空的行**不登记 arena**（`internTree` 同样跳过），所以体积只增加
      // 「白名单那几行的字符串」。
      const clearRows = node.clearRows
      if (clearRows !== undefined) {
        const column = new (context.stringIndexType)(rows)
        const arena = context.arena
        let keptRows = 0
        for (let row = 0; row < rows; row++) {
          if (bitGet(clearRows, row)) continue
          const value = node.values[row]
          if (typeof value !== 'string') continue
          column[row] = arena.lookup(value)
          keptRows += 1
        }
        context.keptByToolRows += keptRows
        chargeColumn(context, node, column.byteLength)
        // 闭包只捕获 arena 与列（不要捕获 `context`：编译后会被置空）。
        const strings = context.strings.arena
        return wrap((row, _seq, parent) => {
          setOwn(parent, key, bitGet(clearRows, row) ? '' : strings.get(column[row]))
        })
      }
      // ## 行级内容：只影响**这一行**，绝不整列清空（见 {@link decideContent}）
      const contentRows = node.contentRows
      /** 行级旁路表：超长行 → 真值（不进全局字典）。 */
      let exceptions
      if (contentRows !== undefined) {
        exceptions = new Map()
        for (let row = 0; row < rows; row += 1) {
          if (!bitGet(contentRows, row)) continue
          const value = node.values[row]
          if (typeof value === 'string') exceptions.set(row, value)
        }
        context.contentStringRows += exceptions.size
        // 旁路表的粗估（只用于 `residentBytes`）：Map 条目 + 字符串本体。
        let exceptionBytes = 48 * exceptions.size
        for (const text of exceptions.values()) exceptionBytes += text.length
        chargeColumn(context, node, exceptionBytes)
      }
      // 常量槽位（每行同一个值）→ 0 字节：闭包直接写常量。
      // 有行级旁路时不走这条快路：被旁路的行要写各自的值。
      if (contentRows === undefined) {
        let constant = null
        let isConstant = true
        for (let row = 0; row < rows; row++) {
          const value = node.values[row]
          if (typeof value !== 'string') continue
          if (constant === null) constant = value
          else if (constant !== value) { isConstant = false; break }
        }
        if (isConstant && constant !== null) {
          context.constantStringSlots += 1
          return wrap((_row, _seq, parent) => { setOwn(parent, key, constant) })
        }
      }
      // 其余槽位用**全日志统一**的索引宽度。不能用「本槽位 distinct 数」定宽：
      // arena 的 id 是全局递增的，一个只有 3 个不同值的槽位也可能拿到 id 9000，
      // 用 Uint8 会静默截断（实测 `source.form` 被解成别的字符串）。
      const column = new (context.stringIndexType)(rows)
      const arena = context.arena
      for (let row = 0; row < rows; row++) {
        if (contentRows !== undefined && bitGet(contentRows, row)) continue
        const value = node.values[row]
        if (typeof value === 'string') column[row] = arena.lookup(value)
      }
      chargeColumn(context, node, column.byteLength)
      // 闭包直接捕获 **arena 对象**（编译期它已 build 好），
      // 不要捕获 `context` 或 `context.strings`：两者在编译结束后都会被置空
      // （为了释放 builder 的 id Map 与构建上下文），闭包在 materialize 时才跑。
      const strings = context.strings.arena
      if (exceptions === undefined) {
        return wrap((row, _seq, parent) => { setOwn(parent, key, strings.get(column[row])) })
      }
      return wrap((row, _seq, parent) => {
        // 行级内容行写**真值**（身份/路径不许被清空），其余走窄列 + 字典。
        setOwn(parent, key, bitGet(contentRows, row) ? exceptions.get(row) : strings.get(column[row]))
      })
    }
    case 'sequenceText': {
      return wrap((_row, seq, parent) => { setOwn(parent, key, `${SEQUENCE_TEXT_PREFIX}${seq}`) })
    }
    case 'seqlist': {
      // 该槽位属于某个类型；行号 → 该行事件的 seq 由 `context.rowSeqs` 提供。
      // **编译期一次取出**，闭包里不再回读 `context`（构建结束后它是 undefined）。
      const rowSeqs = context.rowSeqs.get(context.currentType)
      const { column, pool, offsets } = encodeSeqList(node.values, rows, (row) => rowSeqs[row])
      chargeColumn(context, node, column.byteLength + pool.byteLength + offsets.size * 48)
      return wrap((row, seq, parent) => { setOwn(parent, key, decodeSeqList(column[row], pool, offsets, row, seq)) })
    }
    case 'object': {
      const writers = []
      for (const child of node.children.values()) writers.push(child.write)
      const writer = buildWriter(writers)
      return wrap((row, seq, parent) => {
        const object = {}
        writer(row, seq, object)
        setOwn(parent, key, object)
      })
    }
    default: {
      // 形状不稳定（实测 10 个槽位，都是 `turn: null | number` 这类）：
      // 原样留引用，保底正确性。
      context.rawSlots += 1
      const values = node.values
      chargeColumn(context, node, rows * 8)
      return wrap((row, _seq, parent) => { setOwn(parent, key, cloneRaw(values[row])) })
    }
  }
}

/**
 * 把一组写入闭包合并成一个（0/1/2/n 分别特化，避免空循环开销）。
 *
 * @param {((row: number, seq: number, target: Record<string, unknown>) => void)[]} writers - 子节点写入闭包。
 * @returns {(row: number, seq: number, target: Record<string, unknown>) => void} 合并后的闭包。
 */
function buildWriter(writers) {
  if (writers.length === 0) return NOOP_WRITER
  if (writers.length === 1) return writers[0]
  if (writers.length === 2) {
    const first = writers[0]
    const second = writers[1]
    return (row, seq, target) => {
      first(row, seq, target)
      second(row, seq, target)
    }
  }
  return (row, seq, target) => {
    for (let index = 0; index < writers.length; index++) writers[index](row, seq, target)
  }
}

/** 空对象的写入闭包。 */
function NOOP_WRITER() {}

/**
 * `raw` 保底槽位：**深**拷贝，避免调用方改到内部状态。
 *
 * 改前只做浅拷（`[...value]` / `{...value}`）：嵌套的数组/对象仍与
 * `node.values` 里的构建期原值**共享引用**，一旦宿主或插件改内层字段，
 * 后续 `materialize` 出来的所有副本一起变脏（且不抛错）。
 * `rawSlots` 实测只有 47（`stats.rawSlots`），深拷成本可忽略。
 *
 * @param {unknown} value - 原始值。
 * @returns {unknown} 克隆值。
 */
function setOwn(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  } else {
    target[key] = value
  }
}

function cloneRaw(value) {
  if (Array.isArray(value)) return value.map(cloneRaw)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) setOwn(out, key, cloneRaw(value[key]))
    return out
  }
  return value
}

/**
 * 递归做「内容判定」：命中内容关键字 → **整列**按内容处理；
 * 超长值 → **只在该行**按内容处理（行级位图）。
 *
 * ## 为什么超长值绝不能升级成**列级** `content`（致命缺陷）
 *
 * 早先是：
 *
 * ```js
 * for (const value of node.values)
 *   if (typeof value === 'string' && value.length > maxString) { node.content = true; break }
 * ```
 *
 * `node.content = true` 的后果是**整列**每行都写 `parent[key] = ''`（见 `compileNode`
 * 的 `'string'` 分支）。也就是说**一个**超长值会把这一列**所有行**清空。高危列
 * 全是**身份/路径**类（`slim-events` 的 `IDENTITY_STRING_KEYS` 明确要求「无论多长
 * 都原样保留」）：
 *
 *   - `working-directory/change.data.cwd`（绝对路径极易 > 96）；
 *   - `subagent/catalog.data.name`；
 *   - `message.source.provider` / `.model` / `.rpcId`；
 *   - `tool/call.data.callId`。
 *
 * 这类列被整列清空后，宿主按值匹配的整类判据一起失效（fork 分类、目录归属、
 * 工具调用配对），而且**不抛错**。
 *
 * ## 行级判据怎么落
 *
 * `contentRows` 位图标记「该行的值超长」，编译时：
 *   - 该行**不进**全局字符串字典（唯一长串进 arena 只增不减，且不再有共享收益）；
 *   - 该行保留**真值**（行级旁路表），其余行照旧走窄整数列 + 字典；
 *   - 列级 `content` 只保留给**载荷字段名**（{@link CONTENT_KEYS}），那才是
 *     「回盘链路会补」的真内容。
 *
 * @param {object} node - 子树根。
 * @param {number} maxString - 字符串长度上限。
 * @returns {void}
 */
function decideContent(node, maxString, typeName) {
  // 已被更早的规则定为「整列清空」→ 不许被后面的分支覆盖回去。
  //
  // 改前没有这道短路：`applyContentKeepByTool` 之外的递归可能在 `content`
  // 已为 `true` 的槽位上重新计入 `clearRows`/`contentRows`，让同一个槽位
  // 同时带两种「内容判定」，编译期走哪条分支取决于顺序 —— 一旦顺序变，
  // 物化出来的字段就在「清空」和「保留」之间跳，且不抛错。
  if (node.content === true && node.kind === 'string') return
  if (node.kind === 'string') {
    // 逐行白名单已决定过（见 {@link applyContentKeepByTool}）→ 不走「整列清空」。
    if (node.clearRows !== undefined) return
    // 列级 content **只由字段名决定**。
    node.content = isContentPath(node.path)
    if (!node.content) {
      // 行级：逐行判超长，绝不把整列升级成 content。
      let contentRows
      for (let row = 0; row < node.values.length; row += 1) {
        const value = node.values[row]
        if (typeof value === 'string' && value.length > maxString) {
          contentRows ??= allocBits(node.values.length)
          bitSet(contentRows, row)
        }
      }
      node.contentRows = contentRows
    }
    if (node.content) return
  }
  // 必须在递归**之前**挂 `clearRows`：字符串分支要据此跳过「整列清空」。
  applyContentKeepByTool(node, typeName)
  for (const child of node.children.values()) decideContent(child, maxString, typeName)
}

/**
 * 按「类型 + 字段 + 工具名」白名单给字段挂**逐行**清空掩码 `clearRows`。
 *
 * `clearRows[row] === 1` 表示**这一行清成 `''`**；为 0 的行保留真值
 * （走窄整数列 + 全局字典，因为只有少数几行）。
 *
 * **全行都不命中白名单时退回整列 `content = true`**：绝大多数会话的
 * `tool/call` 就是这样，此时行为与体积**与改前完全一致**，零额外开销。
 *
 * @param {object} node - 当前子树根（`object` 节点）。
 * @param {string | undefined} typeName - 事件类型名。
 * @returns {void}
 */
function applyContentKeepByTool(node, typeName) {
  if (typeName === undefined) return
  const rule = CONTENT_KEEP_BY_TOOL.get(typeName)
  if (rule === undefined) return
  const nameNode = node.children.get('name')
  const target = node.children.get(rule.key)
  if (nameNode === undefined || target === undefined) return
  if (nameNode.kind !== 'string' || target.kind !== 'string') return
  const rows = target.values.length
  if (rows === 0) return
  const clearRows = allocBits(rows)
  let kept = 0
  for (let row = 0; row < rows; row += 1) {
    const name = nameNode.values[row]
    if (typeof name === 'string' && rule.names.has(name)) { kept += 1; continue }
    bitSet(clearRows, row)
  }
  if (kept === 0) {
    // 没有任何白名单行 → 整列清空（与改前一致，且省掉逐行路径）。
    target.content = true
    return
  }
  target.clearRows = clearRows
}

/**
 * 递归把字符串槽位的值登记进 arena。
 *
 * 必须**先全量登记、再建列**：列宽取决于该槽位的 distinct 数，
 * 而 arena 的 id 是全局递增的，先登记再建列只遍历一次值。
 *
 * @param {object} node - 子树根。
 * @param {object} context - 构建上下文。
 * @returns {void}
 */
function internTree(node, context) {
  if (node.kind === 'string' && !node.content) {
    const contentRows = node.contentRows
    const clearRows = node.clearRows
    for (let row = 0; row < node.values.length; row += 1) {
      // 行级内容的行不进字典（真值走行级旁路，见 {@link decideContent}）。
      if (contentRows !== undefined && bitGet(contentRows, row)) continue
      // 被逐行清空的行**也不进字典**：物化出来是 `''`，登记真值只增不减
      // （见 {@link CONTENT_KEEP_BY_TOOL}）。
      if (clearRows !== undefined && bitGet(clearRows, row)) continue
      const value = node.values[row]
      if (typeof value === 'string') context.arena.intern(value)
    }
  }
  for (const child of node.children.values()) internTree(child, context)
}

/**
 * 估算一组 JSON 值的常驻字节数，**按对象身份去重**（只用于 `residentBytes`）。
 *
 * 去重是必需的：`internFullData` 会让多条 `request/header` 共享同一份
 * `header.tools` 数组。不去重会把同一份工具清单重复计入 225 次，
 * 得到的数字高一个数量级（实测 32 B/ev vs 真实 5 B/ev）。
 *
 * @param {Iterable<unknown>} values - 要统计的 JSON 值。
 * @returns {number} 估算字节数。
 */
function measureJsonDeduplicated(values) {
  const seen = new Set()
  let total = 0
  /**
   * 递归累加，跳过已计过的对象。
   *
   * @param {unknown} value - JSON 值。
   * @returns {void}
   */
  const visit = (value) => {
    if (value === null) return
    const kind = typeof value
    if (kind === 'string') { total += value.length + 24; return }
    if (kind === 'number') { total += 8; return }
    if (kind === 'boolean') { total += 4; return }
    if (kind !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      total += 16 + value.length * 8
      for (const item of value) visit(item)
      return
    }
    const record = /** @type {Record<string, unknown>} */ (value)
    const keys = Object.keys(record)
    total += 16 + keys.length * 8
    for (const key of keys) visit(record[key])
  }
  for (const value of values) visit(value)
  return total
}

/**
 * `residentBytes()` 分块测量时每块的条数上限。
 *
 * 为什么必须有：{@link measureJsonDeduplicated} 的 `seen` 是一次性收集**整段**
 * `fullData` 的对象/数组引用的完整集合（红线 1：统计路径不得持有完整对象集合）。
 * 分块后 `seen` 只覆盖一块，测完即释放；代价是**跨块共享的子树会被重复计入**
 * （`internFullData` 共享的 `header.tools` / `usage`），所以 `full` 现在是**上界**，
 * 不是精确值。
 *
 * 512 是权衡：块越小越省瞬时引用、跨块重复越多（最坏把共享工具清单按块数重复计）；
 * 块越大越接近精确，但 `seen` 越大。实测 fullData 条目本身很小（B/ev 个位数），
 * 512 条的引用集合是常数级内存。
 */
const RESIDENT_BYTES_CHUNK_SIZE = 512

/**
 * 分块去重测量（C4）：逐块建 `seen`、测完立刻丢弃，**不持有整段 fullData 引用**。
 *
 * @param {Iterable<unknown>} values - `fullData.values()` 之类的惰性迭代器（不落地成数组）。
 * @param {number} [chunkSize] - 每块条数（默认 {@link RESIDENT_BYTES_CHUNK_SIZE}）。
 * @returns {{ bytes: number, chunks: number }} 估算字节数（跨块共享子树重复计入 → 上界）与块数。
 */
function measureJsonDeduplicatedChunked(values, chunkSize = RESIDENT_BYTES_CHUNK_SIZE) {
  let total = 0
  let chunks = 0
  let buffer = []
  /** 测完一块立即断引用：`seen` 随 measure 返回失效，buffer 也不再持有对象。 */
  const flush = () => {
    if (buffer.length === 0) return
    total += measureJsonDeduplicated(buffer)
    chunks += 1
    buffer = []
  }
  for (const value of values) {
    buffer.push(value)
    if (buffer.length >= chunkSize) flush()
  }
  flush()
  return { bytes: total, chunks }
}

/**
 * 把数组下标夹到合法区间，支持负数从尾部算。
 *
 * @param {unknown} value - 原始下标。
 * @param {number} length - 数组长度。
 * @param {number} fallback - `undefined` 时的取值。
 * @returns {number} 夹取后的下标。
 */
/**
 * `ToIntegerOrInfinity`（Array 方法参数语义）：ToNumber → NaN/±0 → 0，±Infinity 保留，其余截断。
 * 用一元 `+` 而不是 `Number()`：Symbol/BigInt 必须像原生一样抛 TypeError。
 * @param {unknown} value - 原始参数。
 * @returns {number} 整数或 ±Infinity。
 */
function toIntegerOrInfinity(value) {
  const number = +value
  if (Number.isNaN(number) || number === 0) return 0
  if (number === Infinity || number === -Infinity) return number
  return Math.trunc(number)
}

/**
 * 规范数组下标（Canonical Numeric Index）：`'1'` 是下标，`'01'` / `'1e0'` / `'-0'` 不是。
 * 条件：`String(ToUint32(key)) === key` 且 key !== '4294967295'。
 * @param {unknown} key - 属性键。
 * @returns {number | undefined} 下标；不是 canonical index 时 undefined。
 */
function arrayIndexFromKey(key) {
  if (typeof key !== 'string') return undefined
  const number = Number(key)
  if (!Number.isInteger(number) || number < 0 || number > 4294967294) return undefined
  return String(number) === key ? number : undefined
}

/** `splice`/`toSpliced`/`copyWithin` 的起点：ToIntegerOrInfinity + 相对索引，夹到 `[0, length]`。 */
function clampSpliceStartLocal(start, length) {
  const number = toIntegerOrInfinity(start)
  if (number === Infinity) return length
  if (number === -Infinity) return 0
  return number < 0 ? Math.max(0, length + number) : Math.min(length, number)
}

/**
 * 原生 `splice`/`toSpliced` 的删除条数。
 *
 * **只有「实际参数个数 < 2」才删到末尾**；`toSpliced(1, undefined)` 是**显式传入
 * undefined**，走 `ToIntegerOrInfinity(undefined) = 0` ⇒ **删 0 条**（结果长度不变）。
 * 旧实现按 `deleteCount === undefined` 判断，把两者混为一谈。
 *
 * @param {unknown} deleteCount - 第二个实参。
 * @param {number} argCount - **实参个数**（含 start）；< 2 才算省略。
 */
function spliceDeleteCountLocal(deleteCount, argCount, lo, length) {
  if (argCount < 2) return length - lo
  const number = toIntegerOrInfinity(deleteCount)
  if (number === Infinity) return length - lo
  if (number === -Infinity) return 0
  return Math.max(0, Math.min(length - lo, number))
}

function clampIndex(value, length, fallback) {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback
  let resolved = Math.trunc(value)
  if (resolved < 0) resolved = Math.max(0, length + resolved)
  return Math.min(length, Math.max(0, resolved))
}

/**
 * `asView()` 的数组产出计数（真机核对“谁在要整段数组”的唯一入口）。
 *
 * 视图本身是惰性的（`ownKeys` 仅 length、逐条 `materialize`）；但 Array 契约里的
 * `slice/map/filter/flatMap/toReversed/join` 必然会产出数组/字符串，计数只记
 * **调用次数**，不持有任何数组。`views` = `asView()` 调用次数。
 */
const COMPACT_LOG_VIEW_STATS = {
  views: 0,
  slice: 0,
  map: 0,
  filter: 0,
  flatMap: 0,
  toReversed: 0,
  join: 0,
}

/**
 * 读 `asView()` 的数组产出计数（探针 / 汇总行用；返回独立副本）。
 *
 * @returns {{views: number, slice: number, map: number, filter: number, flatMap: number, toReversed: number, join: number}} 计数快照。
 */
export function compactLogViewStats() {
  return { ...COMPACT_LOG_VIEW_STATS }
}

/**
 * `residentBytes()` 的分块测量计数（C4 可观测口径，真机 grep 用）。
 *
 * - `residentBytesChunked`：走分块路径的 `residentBytes()` 调用次数；
 * - `residentBytesChunks`：累计测量块数。
 *
 * 加它是因为分块后 `full` 由「精确去重」变成「上界」：次数/块数让读数可解释。
 */
const COMPACT_LOG_RESIDENT_STATS = {
  residentBytesChunked: 0,
  residentBytesChunks: 0,
}

/**
 * 读分块测量计数快照（返回独立副本）。
 *
 * @returns {{ residentBytesChunked: number, residentBytesChunks: number }} 计数快照。
 */
export function compactLogResidentStats() {
  return { ...COMPACT_LOG_RESIDENT_STATS }
}

/**
 * 列式紧凑会话日志。
 *
 * ## 常驻布局（实测 c6fe563f，100,975 事件）
 *
 * | 列 | 容器 | 成本 |
 * |---|---|---|
 * | `types` | `Uint8Array` | 1 B/ev |
 * | `rowOf`（seq → 该类型的行号） | `Uint16Array` | 2 B/ev |
 * | `timeBase` + `timeGaps`（相邻事件时间差） | `Int32Array` | 4 B/ev |
 * | `ops`（surfaceOp，2 bit） | `Uint8Array` | 0.25 B/ev |
 * | 骨架标量（按 `(type, 路径)` 分列） | 最窄整数列 / 常量 | 见 `residentBytes()` |
 * | 字符串 arena（UTF-8 + 偏移表） | `Uint8Array` + `Uint32Array` | 见 `residentBytes()` |
 * | 整体保留的 `data` | 原对象 | 见 `residentBytes()` |
 *
 * ## 用法
 *
 * ```js
 * const log = CompactLog.fromEvents(events)   // 一次构建 O(n)
 * const view = log.asView()                   // 交给宿主的只读数组形态
 * const title = view.findLast((item) => item.type === 'session/title')
 * ```
 */
export class CompactLog {
  /**
   * 构建列式日志。
   *
   * @param {readonly object[]} events - 原始事件数组（`seq` 必须密集且等于下标）。
   * @param {object} [options] - 选项。
   * @param {number} [options.maxString] - 超过该长度的字符串按内容丢弃。
   * @param {number} [options.lruCapacity] - LRU 容量。
   * @returns {CompactLog} 新实例。
   */
  static fromEvents(events, options = {}) {
    return new CompactLog(events, options)
  }

  /**
   * @param {readonly object[]} events - 原始事件数组。
   * @param {object} [options] - 选项。
   */
  constructor(events, options = {}) {
    const total = events.length
    // ## 稠密 seq 契约（fail-fast）
    //
    // 整个列存都建立在「`seq` 就是下标」这一条上：`timeAt`/`typeAt`/`rowOf`
    // 全部按下标寻址，`materialize(seq)` 直接拿 `seq` 当索引。改前不校验，
    // 一旦传入 `seq` 与下标错位的事件数组（例如切片后未重编号、或中间缺条），
    // 物化出来的**每一条都是错值**且全程不抛错。
    // `O(n)` 一次校验，相对构建成本可忽略。
    for (let index = 0; index < total; index++) {
      const seq = events[index]?.seq
      if (seq !== index) {
        throw compactLogError(COMPACT_LOG_CODE.SEQ_NOT_DENSE, 'compact-log.js:CompactLog.constructor', { //#FSP:12D20
          seq: typeof seq === 'number' ? seq : undefined,
          note: `index=${index} seen=${String(seq)}`,
        })
      }
    }
    const maxString = options.maxString ?? DEFAULT_MAX_STRING
    this.length = total
    this.maxString = maxString
    this.lruCapacity = options.lruCapacity ?? DEFAULT_LRU_CAPACITY
    /** 类型名表：id → 名称。 */
    this.typeNames = []
    /** `seq` → 类型 id。 */
    this.types = new Uint8Array(total)
    /** 首事件时间戳；`time` 列存相对它的**相邻差值**（见 `timeGaps`）。 */
    this.timeBase = total === 0 ? 0 : events[0].time
    /** `seq` → `time[seq] - time[seq-1]`（`seq 0` 存 0），容纳不下的进 `timeGapSpill`。 */
    this.timeGaps = new Uint16Array(total)
    /**
     * 溢出间隔的**有序**旁路表：`seq` 与真实差值两条平行数组。
     *
     * 用 typed array 而不是 `Map`：实测 88~93% 的间隔 ≤ 65,535 ms，
     * 溢出只有 629~3,540 条。`Map` 每条约 64 B（3,540 × 64 = 226 KB ≈ 2.2 B/事件，
     * 比省下来的 2 B/事件还多），两条 `Int32Array`/`Float64Array` 只要 0.28 B/事件。
     */
    this.timeGapSpill = undefined
    /** 前缀和检查点：`timeCheckpoints[i] === time[i * stride]`。 */
    this.timeCheckpoints = new Float64Array(Math.floor((total - 1) / TIME_CHECKPOINT_STRIDE) + 1)
    /** `seq` → `surfaceOp`（2 bit 打包）。 */
    this.ops = new PackedOps(total)
    /**
     * 消息类事件「原本 `content` 非空」的位图（1 bit/事件 → 0.125 B/事件）。
     *
     * 见 {@link FILLED_TEXT_BLOCK}：重建时据此决定 `content` 是
     * `[占位块]`（原本有正文）还是 `[]`（原本就空）。
     * 这是**唯一**能同时满足 `deriveEventMessage` 与
     * 「空节点不进历史」两条语义的编码方式。
     */
    this.contentFilled = allocBits(total)
    /** `seq` → 该类型的行号（同类型事件按 seq 升序）。 */
    this.rowOf = new Uint16Array(total)
    /** 类型 id → 重建闭包（`(seq, event) => void`）。 */
    this.rebuilders = []
    /** 类型 id → 该类型行数。 */
    this.typeRows = []
    /** 整体保留的 `data`：`seq` → data 对象。 */
    this.fullData = new Map()
    /**
     * 「正文被清成占位」的 seq 集合（构造期只登记 `reduced` / `rewrite` 两个站点）。
     *
     * `_build` 用它给物化出来的事件打 {@link PLACEHOLDER_BODIES} 标记。
     * 条数极少（实测 `compaction/summary` + `compaction/prune` + `tool/result`
     * 替换对合计 200 条量级），`Set` 足够。
     *
     * @type {Set<number>}
     */
    this.placeholderSeqs = new Set()
    /**
     * 骨架路径里「真身没有消息 id」的次数（见 {@link applyRealMessageId}）。
     *
     * 这些事件物化出来 `message.id === undefined` —— 不造假是刻意的，
     * 但调用方需要知道有多少条因此无法按 id 去重。
     */
    this.rewriteIdMissing = 0
    /** `ignorable === true` 的 seq 集合。 */
    this.ignorable = new Set()
    /** replace 形态的 `surfaceOp`：`seq` → `[startSeq, endSeq]`。 */
    this.replaceOps = undefined
    /** 稀疏索引（`buildRareIndex` 后可用）：类型名 → seq 数组。 */
    this.rareIndex = null
    /** 事件对象 LRU：`seq` → 事件。 */
    this._cache = new Map()

    /**
     * `assistant/message.data.usage` 的列（按该类型内的行号索引）。
     *
     * 见构造函数里「`usage` 的列」那段注释：三列窄整数 + 非常规字段旁路表。
     * `undefined` 表示这份日志没有 assistant/message。
     */
    this.usageColumns = undefined

    /**
     * `assistant/attempt` 的 usage 列（按该类型内的行号索引）。
     *
     * **为什么单独一份**：`rowOf[seq]` 是「事件在**自身类型**内的行号」，
     * attempt 与 message 的 0 号行互不相同，混进同一列会互相覆盖。
     * 编码/解码与 message 完全共用 {@link encodeUsageColumns} /
     * {@link usageObjectFromColumns}，只是各建一份列。
     *
     * `undefined` 表示这份日志没有 assistant/attempt。
     */
    this.attemptUsageColumns = undefined

    /**
     * compaction 事件的净影子价：`seq` → 重算后的 `shadowedTokenCount`。
     *
     * 物化时用它替换原值，使宿主 `contextPressure.surfaceTokens` 不为负
     * （否则 `SessionProjectionRegistry.restore()` 的 `stateSchema.parse` 抛错）。
     * 只有 100~200 条，`Map` 足够。
     */
    this.shadowPrices = undefined

    if (total === 0) {
      this.arena = new StringArena(new Uint8Array(0), new Uint32Array(1))
      this.stats = emptyStats()
      return
    }

    const startedAt = performance.now()

    // ---- 第 1 遍：定策略（唯一来源：`planRetention`，探针也用同一份） ----
    /**
     * 保留策略的**规则集**（不生成逐事件数组）。
     *
     * 旧实现 `planRetention()` 会分配长度 = total 的策略数组；本构造函数只建规则集，
     * 按需用 {@link strategyAt} 现算（O(1)，无数组）。导出契约不变。
     */
    const retentionRules = buildRetentionRules(events, { coldThreshold: COLD_THRESHOLD })
    /**
     * 整体保留的 `data` 的内部去重表（见 {@link internFullData}）。
     *
     * `request/header.header.tools` 在真实会话里几乎是同一份工具清单的重复：
     * 实测 c6fe563f 的 225 条 header 共 1.14 MB，其中工具定义的**不同版本只有
     * 个位数**。按 JSON 文本去重后整份 `fullData` 从 32 B/事件降到约 5 B/事件。
     */
    const fullDataInterner = new Map()

    /**
     * `assistant/message` 的 `usage` 三列旁路（只对需要它的 seq）。
     *
     * ## 为什么**全部** assistant/message 都要存，不只 surface 的
     *
     * 宿主 `usageOf`（`dsh-token-meter:370-372`）被 `tokenUsage` 与
     * `contextPressure` 两个投影逐事件调用；后者算 `pressureTokens` 时
     * 用的是**最后一条带 usage 的 assistant 消息**，不限于 surface 节点。
     * 只存 surface 的 637 条会让 `tokenUsage.totals` 与
     * `pressureTokens` 与真身不一致（实测 totals 从
     * 158.5M/11.3M/2.32B/0 全变成 0）。
     *
     * ## 为什么拆三列而不是整对象塞 `fullData`
     *
     * 整对象（含 `totalTokens`/`reasoningTokens`/`cacheWriteTokens`）大约
     * 1,043,766 B；只留被读取的 `inputTokens`/`outputTokens`/`cacheReadTokens`
     * 三列并各自选最窄整数列，实测约 **1.0 B/事件**。
     * 其余字段（`totalTokens` 可由三者推出、`reasoningTokens` 与
     * `cacheWriteTokens` 极少）在物化时按需补：`totalTokens` 一定补回，
     * 另外两个用 {@link USAGE_EXTRA_LIMIT} 内的旁路表。
     */
    const usageRows = []

    /** `assistant/attempt` 的 usage（行号 = 该类型内行号），见 {@link attemptUsageOf}。 */
    const attemptUsageRows = []

    /**
     * compaction 事件的**净影子价**：`seq` → 重算后的 `shadowedTokenCount`。
     *
     * 见 {@link SHADOW_PRICE_TYPES} 上方注释：宿主 `restore()` 的直接解析
     * 要求 `contextPressure.surfaceTokens` 非负，而负值来自
     * 「骨架价 − 真身影子价」。
     *
     * ## 精确公式（不是凑数，是代数恒等）
     *
     * 设 `P_V`=视图价、`P_R`=真身价、`C_R`=宿主记录的 `shadowedTokenCount`。
     * 逐事件复刻 `foldSurfaceProjection` 可得缺口
     *
     *     gap = (Σ P_V − Σ P_R) − (Σ claim_V − Σ C_R)
     *
     * 只要 `claim_V = Σ_{被遮蔽} P_V + (C_R − Σ_{被遮蔽} P_R)` 就恒有 `gap = 0`。
     * 括号里那项 `C_R − Σ_{被遮蔽} P_R` 是**宿主自己**的漂移
     * （它记的 claim 与按 `estimateMessage` 复算的影子和之差；
     * 实测四个会话分别只有 −684 / −112 / −600 / +115）。
     * 我们不伪造它 —— 构建期正文还在，把它**原样复现**即可。
     */
    const shadowPrices = new Map()
    for (let seq = 0; seq < total; seq++) {
      const event = events[seq]
      if (!SHADOW_PRICE_TYPES.has(event.type)) continue
      const shadowed = event.data?.shadowedSeqs
      if (!Array.isArray(shadowed)) continue
      let viewTokens = 0
      let realTokens = 0
      for (const shadowedSeq of shadowed) {
        const target = events[shadowedSeq]
        if (target === undefined) continue
        const planned = plannedMessage(target, strategyAt(retentionRules, shadowedSeq))
        if (planned !== undefined) viewTokens += priceMessage(planned)
        const real = plannedMessage(target, 'full')
        if (real !== undefined) realTokens += priceMessage(real)
      }
      const recorded = typeof event.data.shadowedTokenCount === 'number' ? event.data.shadowedTokenCount : realTokens
      // 视图价之和 + 宿主漂移（= 记录的 claim 与真身影子和之差）。
      shadowPrices.set(seq, viewTokens + (recorded - realTokens))
    }

    // ---- 第 2 遍：骨架化 → 拆进类型专属的形状树 ----
    let maxTypeRows = 0
    const typeIndex = new Map()
    /** 类型 id → 形状树根（含 `data`/`surfaceOp`/`sourceEventSeqs` 子树）。 */
    const roots = []
    let previousTime = this.timeBase
    let runningTime = this.timeBase
    /** 溢出间隔的收集缓冲（构建完折成 typed array）。 */
    const spillSeqs = []
    const spillGaps = []
    /**
     * `seq` → 该类型内行号（第 2 遍就地写；`this.rowOf` 的本地别名）。
     *
     * ## 加宽必须在「那一行写进去之前」（缺陷：复制到的是取模值）
     *
     * `this.rowOf` 初始是 `Uint16Array`（2 B/ev，见 `:1193`）。早先是**等第 2 遍
     * 全部写完**才判 `maxTypeRows > 65535` 再 `wide.set(this.rowOf)` —— 那时
     * `this.rowOf[seq] = row` 早已按 Uint16 截断成 `row & 0xFFFF`，复制进
     * Uint32 的仍然是**取模值**：同一类型第 65,536 行会读成第 0 行的列
     * （`materialize` 张冠李戴，宿主拿到别的事件的 `data`）。
     *
     * 所以一旦 `row > 65535` 就**当场**换 `Uint32Array`：此前的行号都 ≤ 65535，
     * `wide.set(rowOf)` 无损，之后的行直接写宽列。
     */
    let rowOf = this.rowOf
    let rowOfWide = false
    for (let seq = 0; seq < total; seq++) {
      const original = events[seq]
      const type = original.type
      let typeId = typeIndex.get(type)
      if (typeId === undefined) {
        typeId = this.typeNames.length
        if (typeId > 255) throw new Error('compact-log: more than 255 event types; Uint8 type column exhausted') //#FSP:1576C
        this.typeNames.push(type)
        typeIndex.set(type, typeId)
        roots.push(createNode('', ''))
        this.typeRows.push(0)
      }
      this.types[seq] = typeId

      // ---- `assistant/message` 的 `usage`：**全部**收集（不只 surface） ----
      //
      // 宿主 `usageOf`（dsh-token-meter:370-372）对每条 assistant/message 读
      // usage，`tokenUsage` 与 `contextPressure` 都依赖它。骨架有意丢
      // `usage`（slim-events:1140-1145），所以这里单独存。
      //
      // 只留被读的三个数值列；`totalTokens` 可由三者推出，其余非常规字段
      // （`cacheWriteTokens`/`reasoningTokens`）进旁路表（实测 19+3 / 991+894 条）。
      if (type === 'assistant/message') {
        const usage = usageOfAssistant(original)
        usageRows.push(usage === undefined ? undefined : usage)
      }
      // ---- `assistant/attempt` 的 `usage`：**只能**来自 stream（全部收集） ----
      //
      // 宿主 `usageOf`（`dsh-token-meter/lib/types/usage-projection.js:60-66`）对
      // attempt 只认 `lastAssistantStreamChunk(stream,'usage')?.usage`，而骨架把
      // `stream` 清成 `[]` → 这类事件的用量整条丢失。实测 6e78a916 丢 3 条、
      // 2f6ffdc8 丢 2 条（`tokenUsage.totals` 残差的**全部**来源）。
      // 这里把那条 usage 存进与 message 同构的窄整数列，物化时由
      // {@link withUsage} 合成单条 stream 记录。
      if (type === 'assistant/attempt') {
        const usage = attemptUsageOf(original)
        attemptUsageRows.push(usage === undefined ? undefined : usage)
      }

      if (typeof original.time !== 'number' || !Number.isFinite(original.time)) {
        // diag 槽位锚点：与 query-fast 的渲染码错开（无运行时作用）
        throw Object.assign(new Error( //#FSP:15F00
          `SFP-COMPACT-TIME-INVALID seq=${seq} type=${String(original.type)} time=${String(original.time)}`,
        ), { code: 'SFP-COMPACT-TIME-INVALID', seq })
      }
      const gap = original.time - previousTime
      // **必须用 `<`，不能用 `<=`**：`TIME_GAP_LIMIT`（65535）本身被主列用作
      // 「本行去旁路表取真值」的**哨兵**。改前接受 `gap === 65535` 直接存进主列，
      // 读取侧看到 65535 就以为是哨兵 → 去旁路表查**别的 seq** 的值，
      // 或查不到 → `spill.gaps[len] === undefined` → 时间变成 `NaN`。
      if (Number.isInteger(gap) && gap >= 0 && gap < TIME_GAP_LIMIT) {
        this.timeGaps[seq] = gap
      } else {
        // 溢出（间隔 > 65,535 ms 或时间倒退）：旁路有序表存真值，主列填哨兵。
        this.timeGaps[seq] = TIME_GAP_LIMIT
        spillSeqs.push(seq)
        spillGaps.push(gap)
      }
      previousTime = original.time
      runningTime += gap
      // 检查点存的是**本 seq 的绝对时间**，必须在累加之后写。
      if (seq % TIME_CHECKPOINT_STRIDE === 0) this.timeCheckpoints[seq / TIME_CHECKPOINT_STRIDE] = runningTime

      const row = this.typeRows[typeId]
      this.typeRows[typeId] = row + 1
      if (row + 1 > maxTypeRows) maxTypeRows = row + 1
      // 加宽时机：**写这一行之前**（见上面 `rowOf` 的说明）。触发条件 `row > 65535`
      // 只会命中一次，此后 `rowOfWide` 直接跳过判断。
      if (!rowOfWide && row > 65535) {
        const wide = new Uint32Array(total)
        wide.set(rowOf)
        this.rowOf = wide
        rowOf = wide
        rowOfWide = true
      }
      rowOf[seq] = row

      if (original.ignorable === true) this.ignorable.add(seq)

      // ---- 信封字段 ----
      //
      // `surfaceOp` 走**打包列**（2 bit/ev + replace 旁路 Map），不进形状树：
      // 它有两种完全不同的形状（`'append'` 字符串 vs `{op,startSeq,endSeq}` 对象），
      // 放进同一棵树会让节点种类冲突 → 整类型退回 `raw` 保底
      // （实测 89 个槽位退化，多占 0.7 MB）。
      //
      // `sourceEventSeqs` 进形状树：它恒为「非负整数数组」，形状稳定，
      // 而 `assertSourceEventReferences`（dsh-session:313）要求**每条** replace
      // 都带上它（覆盖全部被遮蔽节点）。早先把两者都挂在骨架分支里，
      // 导致整条保留的 `tool/result` replace 丢掉 `sourceEventSeqs`，
      // fold 抛 `missing 4524`。
      const root = roots[typeId]
      const opRaw = original.surfaceOp
      const code = opCodeOf(opRaw)
      this.ops.set(seq, code)
      if (code === OP_REPLACE) this._rememberReplace(seq, opRaw)
      observeChild(root, 'sourceEventSeqs', row, original.sourceEventSeqs, seq)

      /** 该事件的保留策略（唯一来源 {@link planRetention}）。 */
      switch (strategyAt(retentionRules, seq)) {
        case 'full': {
          this.fullData.set(seq, internFullData(original.data, type, fullDataInterner))
          break
        }
        case 'imageTarget': {
          // `image/offload` 的 target 消息整体保留：投影按下标取 image 块。
          this.fullData.set(seq, original.data)
          break
        }
        case 'reduced': {
          // `compaction/summary`：保留结构、清内容数组。
          const copy = { ...original.data }
          for (const key of REDUCED_TYPES.get(type)) if (key in copy) copy[key] = EMPTY_CONTENT
          this.fullData.set(seq, copy)
          // 站点 ①：`summary` / `rawOutput` 被清成 `EMPTY_CONTENT` —— 正文是占位。
          this.placeholderSeqs.add(seq)
          break
        }
        case 'rewrite': {
          // `tool/result` replace 对：保留结构、只清 `message.content`。
          const copy = { ...original.data }
          const message = copy.message
          if (message !== null && typeof message === 'object') copy.message = { ...message, content: EMPTY_CONTENT }
          this.fullData.set(seq, copy)
          // 站点 ②：`message.content` 被清成 `EMPTY_CONTENT` —— 正文是占位。
          this.placeholderSeqs.add(seq)
          break
        }
        case 'surfaceMessage': {
          // **路线 B**：最终 surface 上的 message 节点保留完整正文。
          //
          // 只需要让 `deriveEventMessage`（dsh-session:218-231）返回原值：
          //   - `user/message` → 返回 `event.data` **整体**（含 `id`/`source`），
          //     骨架版会把 `id` 换成 `skeleton-<seq>`、`source` 只留标量，
          //     所以必须整份保留；
          //   - `tool/result` → 返回 `event.data.message`，但它的 **replace 对**
          //     还要过 `assertToolResultRewrite`（逐键比较 `data` 去掉 content）。
          //     骨架版 `data` 只有 `message` 一个键，而另一侧（`'rewrite'` 分支）
          //     保留原始键集合（`turn`/`step` 等）→ 键数不等 →
          //     `tool/result surface replacement may change only content`
          //     （实测 2f6ffdc8 `replace@55140→54978`，差键 `turn,step`）。
          //     所以也必须整份保留；
          //   - 其余三类 → 只需那个 message 对象；骨架的
          //     `turn`/`step`/`stream: []`/`interrupted` 照旧
          //     （`deriveEventMessage` 不读它们，流正文照旧省掉）。
          if (type === 'user/message' || type === 'tool/result') {
            this.fullData.set(seq, original.data)
            break
          }
          const skeleton = skeletonizeEvent(original)
          const data = { ...skeleton.data }
          const originalMessage = original.data?.message
          if (originalMessage !== null && typeof originalMessage === 'object') {
            data.message = originalMessage
          }
          this.fullData.set(seq, data)
          break
        }
        default: {
          // 信封里 `surfaceOp` / `sourceEventSeqs` 已单独编码，这里只送 `data`。
          const skeleton = skeletonizeEvent(original)
          // 用**真身 id** 覆盖骨架合成的 `skeleton-<seq>`（见 {@link applyRealMessageId}）：
          // 宿主按 `message.id` 去重、客户端按它展示，合成 id 会让两者都出错。
          if (MESSAGE_TYPES.has(type) && !applyRealMessageId(skeleton.data, original, type)) {
            this.rewriteIdMissing += 1
          }
          observeChild(root, 'data', row, skeleton.data, seq)
          // 记「原本有没有正文」：读**原始事件**，不是骨架
          // （骨架的 `content` 恒为 `[]`，从它取永远是 0）。1 bit/事件。
          if (MESSAGE_TYPES.has(type)) {
            const originalMessage = type === 'user/message' ? original.data : original.data?.message
            const content = originalMessage?.content
            if (Array.isArray(content) && content.length > 0) bitSet(this.contentFilled, seq)
          }
        }
      }
    }

    // ---- `usage` 列：折成按「assistant/message 类型内行号」索引的窄整数列 ----
    //
    // 行号直接用 `rowOf[seq]`（该事件在自身类型内的行号），与形状树的多列布局
    // 同构，所以不需要额外映射表。
    //
    // 存 `inputTokens` / `outputTokens` / `cacheReadTokens` 三列，因为宿主
    // `bucketsFrom`（dsh-token-meter:326-331）只读这三个 + `cacheWriteTokens`；
    // `totalTokens` 没人读（`addReplacing` 自己累加），不存。
    // `cacheWriteTokens` 只有 19/991 条，进旁路表。
    this.usageColumns = encodeUsageColumns(usageRows)
    usageRows.length = 0
    // `assistant/attempt` 共用同一套编解码（见 {@link encodeUsageColumns}）：
    // 行号同样是「该事件在自身类型内的行号」，所以 `rowOf[seq]` 直接可寻址。
    this.attemptUsageColumns = encodeUsageColumns(attemptUsageRows)
    attemptUsageRows.length = 0

    this.shadowPrices = shadowPrices.size === 0 ? undefined : shadowPrices

    // 溢出间隔折成有序平行数组（有序性由构建顺序保证）。
    if (spillSeqs.length > 0) {
      this.timeGapSpill = {
        seqs: Uint32Array.from(spillSeqs),
        gaps: Float64Array.from(spillGaps),
      }
    }

    // `rowOf` 宽度按「**单个类型的最大行数**」定，不按事件总数。
    // 实测最大类型 12,425 行，所以 10 万条会话也只要 Uint16（2 B/ev）。
    // **加宽已在第 2 遍的就地写入处完成**（见上面 `rowOf` 的说明）：
    // 在这里再 `wide.set(this.rowOf)` 只会复制已经被 Uint16 截断的取模值。

    // ---- 第 3 遍：对齐、内容判定、收字典、建列、编译 ----
    const builder = new StringArenaBuilder()
    /** 字符串持有器：闭包只捕获它，`arena` 字段在编译前填好。 */
    const strings = { arena: undefined }
    const context = {
      columnBytes: 0,
      /**
       * 逐槽位列字节明细，只在 `options.columnDetail` 打开时记。
       *
       * 常驻**不**保留这张表（构建结束即丢），因为它的键是路径字符串，
       * 自身就要几百 KB。诊断预算时才开：
       * `CompactLog.fromEvents(events, { columnDetail: true })`。
       */
      columnDetail: options.columnDetail === true ? new Map() : undefined,
      /** 构建期的 arena（只在这一遍里用）。 */
      arena: builder,
      /** 编译后闭包共享的 arena 持有器。 */
      strings,
      timeBase: this.timeBase,
      droppedStringSlots: 0,
      constantStringSlots: 0,
      /** 行级内容的行数（超长值走行级旁路，见 {@link decideContent}）。 */
      contentStringRows: 0,
      /** 因「工具名白名单」而保留真值的行数（见 {@link CONTENT_KEEP_BY_TOOL}）。 */
      keptByToolRows: 0,
      rawSlots: 0,
    }
    for (let typeId = 0; typeId < this.typeNames.length; typeId++) {
      const root = roots[typeId]
      const rows = this.typeRows[typeId]
      // 类型名必须传下去：内容字段的「工具名白名单」是**按类型**定义的
      // （见 {@link CONTENT_KEEP_BY_TOOL}），没有类型就无法判定该按哪条规则处理。
      const typeName = this.typeNames[typeId]
      for (const child of root.children.values()) {
        padTree(child, rows)
        decideContent(child, maxString, typeName)
      }
      // 第一遍只收字符串：列宽取决于 distinct 数，先收齐再建列。
      for (const child of root.children.values()) internTree(child, context)
    }
    // 先 build 出 arena（**保留** id 映射），再编译：编译期要用 `lookup`
    // 把字符串折成列，编译完再 `release()` 丢掉 id 映射。
    const arena = builder.build()
    context.strings.arena = arena
    // 字符串列的索引宽度按**全局** id 数定，不能按槽位 distinct 数定。
    context.stringIndexType = arena.count <= 256
      ? Uint8Array
      : arena.count <= 65536 ? Uint16Array : Uint32Array
    // 编译期需要「类型内行号 → 该行事件的 seq」，用于 `sourceEventSeqs` 的
    // 相对差值编码。只在构建期存在，编译完立即释放。
    context.rowSeqs = new Map()
    for (let seq = 0; seq < total; seq++) {
      const typeId = this.types[seq]
      let rowSeqs = context.rowSeqs.get(typeId)
      if (rowSeqs === undefined) {
        rowSeqs = new Uint32Array(this.typeRows[typeId])
        context.rowSeqs.set(typeId, rowSeqs)
      }
      rowSeqs[this.rowOf[seq]] = seq
    }
    this.arena = arena
    for (let typeId = 0; typeId < this.typeNames.length; typeId++) {
      const writers = []
      // 自底向上编译：`object` 节点编译时要拿到子节点已就绪的 `write`。
      context.currentType = typeId
      for (const child of roots[typeId].children.values()) writers.push(compileTreeNode(child, context))
      const writer = buildWriter(writers)
      this.rebuilders.push((seq, event) => {
        writer(this.rowOf[seq], seq, event)
      })
    }
    builder.release()
    context.arena = undefined
    context.strings = undefined
    context.rowSeqs = undefined

    this.stats = {
      events: total,
      types: this.typeNames.length,
      columnBytes: context.columnBytes,
      dictionaryEntries: this.arena.count,
      dictionaryBytes: this.arena.bytes.byteLength,
      droppedStringSlots: context.droppedStringSlots,
      constantStringSlots: context.constantStringSlots,
      contentStringRows: context.contentStringRows,
      keptByToolRows: context.keptByToolRows,
      rawSlots: context.rawSlots,
      fullEvents: this.fullData.size,
      replaceEvents: this.replaceOps?.size ?? 0,
      /** 骨架路径里真身没有消息 id 的次数（见 {@link applyRealMessageId}）。 */
      rewriteIdMissing: this.rewriteIdMissing,
      /** 逐槽位列字节明细（`type.path` → 字节），用于预算诊断。 */
      columnDetail: context.columnDetail === undefined
        ? undefined
        : [...context.columnDetail].sort((left, right) => right[1] - left[1]),
    }
    this.buildMs = performance.now() - startedAt
  }

  /**
   * 记录一个 replace 形态的 `surfaceOp`。
   *
   * 实测只有 228/100,975 条，用 `Map` 足够（每个 80 B → 0.18 B/事件）。
   *
   * @param {number} seq - 事件 seq。
   * @param {{startSeq: number, endSeq: number}} op - replace 形态。
   * @returns {void}
   */
  _rememberReplace(seq, op) {
    this.replaceOps ??= new Map()
    this.replaceOps.set(seq, [op.startSeq, op.endSeq])
  }

  /**
   * 按需构造一条事件对象（用完即弃）。
   *
   * 同一 seq 在 LRU 窗口内返回**同一对象**，满足
   * `dsh-session/lib/types/surface.js:608` 的 `log[seq] === candidate.event` 判定。
   *
   * @param {number} seq - 下标（= seq）。
   * @returns {object | undefined} 事件对象。
   */
  materialize(seq) {
    // 非整数下标（`1.5` / `NaN` / `'3'`）一律 `undefined`：
    // 改前 `seq >= 0 && seq < length` 对 `1.5` 为真 → `types[1.5]` 是
    // `undefined` → 物化出 `{ type: undefined, seq: 1.5 }` 这种畸形事件，
    // 后续 `JSON.stringify` 里 `type` 变成 `undefined`，宿主拿到坏数据。
    if (!Number.isInteger(seq)) return undefined
    if (!(seq >= 0 && seq < this.length)) return undefined
    const cache = this._cache
    const cached = cache.get(seq)
    if (cached !== undefined) {
      // 命中：移到队尾（Map 保持插入序 → 队首最久未用）。
      cache.delete(seq)
      cache.set(seq, cached)
      return cached
    }
    const event = this._build(seq)
    if (cache.size >= this.lruCapacity) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
    cache.set(seq, event)
    return event
  }

  /**
   * 真正构造一条事件（不走 LRU）。
   *
   * 分工：
   *   - `surfaceOp` 走 2 bit 打包列（+ replace 旁路 Map），这里补；
   *   - `sourceEventSeqs` 由形状树重建（对**每条**事件都编码，见构造函数）；
   *   - `ignorable` 走旁路集合；
   *   - `data` 整体保留时走 `fullData`。
   *
   * @param {number} seq - 下标。
   * @returns {object} 事件对象。
   */
  _build(seq) {
    const typeId = this.types[seq]
    const event = { type: this.typeNames[typeId], seq }
    event.time = this.timeAt(seq)
    this.rebuilders[typeId](seq, event)
    const code = this.ops.get(seq)
    if (code === OP_APPEND) event.surfaceOp = 'append'
    else if (code === OP_REPLACE) event.surfaceOp = this._replaceOp(seq)
    if (this.ignorable.has(seq)) event.ignorable = true
    // 整体保留的 `data` 覆盖形状树重建出来的那份；未保留时形状树已经写好
    // （**不能**无条件写 `EMPTY_DATA`，否则会把它丢掉）。
    //
    // 之后统一过三道**纯函数**补丁，与导出的
    // {@link expectedMaterializedData} 用的是**同一份实现**（探针直接 import 它）：
    //   1. {@link withFilledContent}：原本有正文的骨架消息补占位块；
    //   2. {@link withUsage}：补 `assistant/message.usage`；
    //   3. {@link withShadowPrice}：compaction 换成净影子价。
    const type = this.typeNames[typeId]
    const full = this.fullData.get(seq)
    let data = full !== undefined ? full : event.data
    if (data === undefined) data = EMPTY_DATA
    if (full === undefined && this.contentFilled !== undefined && bitGet(this.contentFilled, seq)) {
      data = withFilledContent(data, type)
    }
    if (this.usageColumns !== undefined && type === 'assistant/message') {
      data = withUsage(data, usageObjectFromColumns(this.usageColumns, this.rowOf[seq]), type)
    }
    if (this.attemptUsageColumns !== undefined && type === 'assistant/attempt') {
      data = withUsage(data, usageObjectFromColumns(this.attemptUsageColumns, this.rowOf[seq]), type)
    }
    data = withShadowPrice(data, this.shadowPrices?.get(seq))
    event.data = data
    // 「正文是占位」标记：只对构造期清过正文的两种策略（`reduced` / `rewrite`）。
    // 纯内存 WeakSet，**不加任何 `data` 字段**、不改事件形状、不影响 JSON/克隆。
    // 消费方是 `write-guard.isPlaceholderBody`（由 `write-guard` 侧接入）。
    if (this.placeholderSeqs.size > 0 && this.placeholderSeqs.has(seq)) markPlaceholderMaterialized(event)
    return event
  }

  /**
   * 取一个 seq 的 replace 形态 `surfaceOp`（每次新建，避免调用方改到共享状态）。
   *
   * @param {number} seq - 事件 seq。
   * @returns {{op: 'replace', startSeq: number, endSeq: number}} replace 形态。
   */
  _replaceOp(seq) {
    const range = this.replaceOps.get(seq)
    return { op: 'replace', startSeq: range[0], endSeq: range[1] }
  }

  /**
   * 该 seq 的类型名（不构造事件对象，O(1)）。
   *
   * @param {number} seq - 下标。
   * @returns {string | undefined} 类型名。
   */
  /**
   * 统一索引校验（typeAt/timeAt/surfaceOpAt/isIgnorableAt 同一判据）：
   * 必须是非负 safe integer，否则抛明确 `RangeError`。
   * @param {unknown} seq - 待校验下标。
   * @param {string} method - 方法名（错误文案）。
   * @returns {void}
   */
  _assertIndex(seq, method) {
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new RangeError(`${method} seq must be a non-negative safe integer: ${String(seq)}`) //#FSP:1A796
    }
  }

  typeAt(seq) {
    this._assertIndex(seq, 'typeAt')
    if (!(seq >= 0 && seq < this.length)) return undefined
    return this.typeNames[this.types[seq]]
  }

  /**
   * 该 seq 的时间（不构造事件对象）。
   *
   * `timeGaps` 只存相邻差值（1 B/ev 级），所以单点查询要给前缀和定点。
   * 用**跳表式检查点**：每 {@link TIME_CHECKPOINT_STRIDE} 个事件存一个绝对
   * 前缀和，查询时从最近检查点向前加最多 `stride` 步。
   *
   * 这样常驻是 `4 B/ev`（差值）+ `4/stride B/ev`（检查点，stride=64 →
   * 0.06 B/ev），而单点查询是 O(stride) 的定长开销。
   *
   * @param {number} seq - 下标。
   * @returns {number | undefined} epoch ms。
   */
  timeAt(seq) {
    this._assertIndex(seq, 'timeAt')
    if (seq >= this.length) return undefined
    const checkpoints = this.timeCheckpoints
    const stride = TIME_CHECKPOINT_STRIDE
    const base = Math.floor(seq / stride) * stride
    let time = checkpoints[base / stride]
    const spill = this.timeGapSpill
    for (let index = base + 1; index <= seq; index++) {
      const gap = this.timeGaps[index]
      if (gap !== TIME_GAP_LIMIT || spill === undefined) { time += gap; continue }
      // 溢出该去旁路表取真值（有序数组 → 二分）。
      const at = lowerBound(spill.seqs, index)
      if (spill.seqs[at] !== index) {
        // 主列是哨兵但旁路表里没有这个 seq：不变式已破（写入侧漏记）。
        // 宁可**响亮失败**也不返回错时间（改前这里 `undefined` 参与加法 → NaN）。
        throw compactLogError(COMPACT_LOG_CODE.TIME_SPILL_MISSING, 'compact-log.js:timeAt', { //#FSP:1AE52
          seq: index,
          note: `at=${at} spillLength=${spill.seqs.length}`,
        })
      }
      time += spill.gaps[at]
    }
    return time
  }

  /**
   * 该 seq 的 `surfaceOp`（**不构造事件对象**，O(1)）。
   *
   * ## 为什么必须有（惰性访问形态的"标量从列取"）
   *
   * 前缀事件在快照里以**惰性包装**出现（`windowed-log.js` 的 `compactLazyOf`）：
   * `data` 是 getter（访问才物化），但 `surfaceOp` / `ignorable` 这类**信封标量**
   * 被宿主 fold（`foldSurface`）与探针信封对拍**逐条**读取。若这些标量也走
   * 物化，那么"只是列表面节点"的读法就会把整段前缀解出来 —— 惰性就白做了。
   *
   * 判据与 {@link _build} 的写法**逐字同源**（`ops` 2 bit 列 + `replaceOps` 旁路），
   * 只是不写进事件对象：
   *   - `OP_APPEND` → `'append'`；
   *   - `OP_REPLACE` → `{ op: 'replace', startSeq, endSeq }`（每次新建，调用方可安全丢弃）；
   *   - `OP_NONE` → `undefined`（真身事件上**没有** `surfaceOp` 键，访问形态也必须没有）。
   *
   * @param {number} seq - 下标（= seq）。
   * @returns {string | { op: 'replace', startSeq: number, endSeq: number } | undefined}
   *   `surfaceOp` 值；该 seq 没有 surfaceOp 时为 `undefined`（不是错误）。
   */
  surfaceOpAt(seq) {
    this._assertIndex(seq, 'surfaceOpAt')
    if (seq >= this.length) return undefined
    const code = this.ops.get(seq)
    if (code === OP_APPEND) return 'append'
    if (code === OP_REPLACE) return this._replaceOp(seq)
    return undefined
  }

  /**
   * 该 seq 的 `ignorable`（**不构造事件对象**，O(1)）。
   *
   * 真身事件只在 `ignorable === true` 时才有这个键，所以这里返回**布尔**，
   * 由调用方决定"为 false 就不加键"（键集合必须与真身逐字一致）。
   *
   * @param {number} seq - 下标（= seq）。
   * @returns {boolean} 是否为 `ignorable === true` 的事件。
   */
  isIgnorableAt(seq) {
    this._assertIndex(seq, 'isIgnorableAt')
    if (seq >= this.length) return false
    return this.ignorable.has(seq)
  }

  /**
   * 建稀疏索引：只索引稀有类型，用于 O(1) 的 `findLast` / `find`。
   *
   * `foldSessionTitle`（`dsh-session-title:188`）在整份日志上做
   * `events.findLast((item) => item.type === 'session/title')`。
   * 自己遍历要实化 10 万条事件（实测 33~35 ms），
   * 而 `session/title` 在真实会话里只有 1 条 —— 索引一次命中，约 1 ms。
   *
   * 注意：只做「类型 → seq 列表」，**不含事件对象**，
   * 所以常驻增量只有 `Uint32Array` 级（实测 5~6 KB / 100,975 条）。
   *
   * @param {number} [threshold] - 条数不超过该值的类型进入索引。
   * @returns {Map<string, Uint32Array>} 类型名 → seq 数组。
   */
  buildRareIndex(threshold = COLD_THRESHOLD) {
    const counts = new Map()
    for (let seq = 0; seq < this.length; seq++) {
      const name = this.typeNames[this.types[seq]]
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    const lists = new Map()
    for (let seq = 0; seq < this.length; seq++) {
      const name = this.typeNames[this.types[seq]]
      if ((counts.get(name) ?? 0) > threshold) continue
      let bucket = lists.get(name)
      if (bucket === undefined) {
        bucket = []
        lists.set(name, bucket)
      }
      bucket.push(seq)
    }
    const index = new Map()
    for (const [name, bucket] of lists) index.set(name, Uint32Array.from(bucket))
    this.rareIndex = index
    this.rareIndexBytes = measureRareIndex(index)
    return index
  }

  /**
   * 该类型的最后一个 seq（优先走稀疏索引，否则从尾部线性找）。
   *
   * @param {string} type - 事件类型名。
   * @returns {number | undefined} 最后一个 seq。
   */
  lastSeqOfType(type) {
    const index = this.rareIndex
    if (index !== null) {
      const bucket = index.get(type)
      if (bucket !== undefined && bucket.length > 0) return bucket[bucket.length - 1]
      // 稀疏索引只覆盖 count<=threshold 的类型；高频类型（如 tool/call）不在索引里，
      // 必须回退尾部线性扫描，不能把「索引没收录」当成「没有该类型」。
    }
    for (let seq = this.length - 1; seq >= 0; seq--) {
      if (this.typeNames[this.types[seq]] === type) return seq
    }
    return undefined
  }

  /**
   * 常驻字节数（**不含** LRU 里那几条瞬时事件对象与字符串解码缓存）。
   *
   * ## C4：`full` 改为**分块测量**（不再持有整段 fullData 的对象引用）
   *
   * 旧实现对整段 `fullData` 建一个 `seen` Set（红线 1：统计路径持有完整对象集合）。
   * 现在每 {@link RESIDENT_BYTES_CHUNK_SIZE} 条建一次 `seen`、测完即释放；
   * 代价是跨块共享子树重复计入 → `full` 是**上界**。块数与调用次数记在
   * {@link compactLogResidentStats}（`residentBytesChunked` / `residentBytesChunks`）。
   *
   * @returns {{ total: number, perEvent: number, columns: number, dictionary: number, full: number, side: number, index: number }} 明细。
   */
  residentBytes() {
    const columns = this.types.byteLength + this.timeGaps.byteLength + this.timeCheckpoints.byteLength
      + this.ops.residentBytes() + this.rowOf.byteLength + this.stats.columnBytes
    const dictionary = this.arena.residentBytes()
    const measured = measureJsonDeduplicatedChunked(this.fullData.values())
    COMPACT_LOG_RESIDENT_STATS.residentBytesChunked += 1
    COMPACT_LOG_RESIDENT_STATS.residentBytesChunks += measured.chunks
    const full = measured.bytes
    const index = this.rareIndexBytes ?? 0
    const spill = this.timeGapSpill
    const side = this.ignorable.size * 40 + (this.replaceOps?.size ?? 0) * 80 + index
      + (spill === undefined ? 0 : spill.seqs.byteLength + spill.gaps.byteLength)
    const total = columns + dictionary + full + side
    return {
      total,
      perEvent: this.length === 0 ? 0 : total / this.length,
      columns,
      dictionary,
      full,
      side,
      index,
    }
  }

  /**
   * 转成宿主可用的**只读数组视图**。
   *
   * 支持宿主实际用到的全部形态（逐条核对过宿主产物源码）：
   * `length` / `[i]` / `.at()` / `.slice()` / `.entries()` / `Symbol.iterator` /
   * `.findLast()` / `.find()` / `.findIndex()` / `.findLastIndex()` /
   * `.toReversed()` / `.map()` / `.filter()` / `.flatMap()` / `.forEach()` /
   * `.some()` / `.every()` / `.reduce()` / `.reduceRight()` / `.includes()` /
   * `.indexOf()` / `.join()` / `.keys()` / `.values()` / `.toString()`。
   *
   * 两条硬约束（都实测踩过，见文件头「三条设计红线」②）：
   *  1. **`ownKeys` 只返回 `['length']`**，数字键一律不暴露；
   *  2. **`getOwnPropertyDescriptor` 对数字键返回 `undefined`**（不 materialize）。
   *
   * @returns {object} 代理对象（`Array.isArray` 为 false，按只读数组使用）。
   */
  asView() {
    COMPACT_LOG_VIEW_STATS.views += 1
    const self = this
    const target = {}
    Object.defineProperty(target, 'length', {
      value: this.length,
      writable: false,
      enumerable: false,
      // ## `configurable: true` 是 **Proxy 不变量**要求
      //
      // 若 target 上的 `length` 不可配置，则 `set` 陷阱**不能**对它返回 true
      // （不变量：不可配置且不可写、值又不同的属性，写操作必须返回 false 才合法）。
      // 两个选项都不可接受：返回 false → 严格模式赋值抛 TypeError；返回 true → 抛不变量错误。
      // 把 target 侧改成可配置后，`set` 陷阱可以按我们的契约返回 true 并**保持长度不变**。
      configurable: true,
    })

    let proxy

    const methods = {
      at(index) {
        // Array.prototype.at：ToIntegerOrInfinity，然后负数才加 length（-0 仍按 0 处理）。
        const number = toIntegerOrInfinity(index)
        if (number === Infinity || number === -Infinity) return undefined
        const resolved = number >= 0 ? number : self.length + number
        if (resolved < 0 || resolved >= self.length) return undefined
        return self.materialize(resolved)
      },
      toJSON() {
        // JSON.stringify(view) 不能退化成 {}；按数组语义一次性产出（仅序列化时）。
        const out = new Array(self.length)
        for (let index = 0; index < self.length; index++) out[index] = self.materialize(index)
        return out
      },
      slice(from, to) {
        COMPACT_LOG_VIEW_STATS.slice += 1
        const rawLo = toIntegerOrInfinity(from)
        // 原生 slice：省略/显式 undefined 的 end === length；其它值 ToIntegerOrInfinity。
        const rawHi = to === undefined ? self.length : toIntegerOrInfinity(to)
        const lo = rawLo === Infinity ? self.length : Math.min(self.length, Math.max(0, rawLo < 0 ? self.length + rawLo : rawLo))
        const hi = rawHi === Infinity ? self.length : Math.min(self.length, Math.max(0, rawHi < 0 ? self.length + rawHi : rawHi))
        const out = new Array(Math.max(0, hi - lo))
        for (let index = lo; index < hi; index++) out[index - lo] = self.materialize(index)
        return out
      },
      *entries() {
        for (let index = 0; index < self.length; index++) yield [index, self.materialize(index)]
      },
      *keys() {
        for (let index = 0; index < self.length; index++) yield index
      },
      *values() {
        for (let index = 0; index < self.length; index++) yield self.materialize(index)
      },
      findLast(predicate, thisArg) {
        for (let index = self.length - 1; index >= 0; index--) {
          const event = self.materialize(index)
          if (predicate.call(thisArg, event, index, proxy)) return event
        }
        return undefined
      },
      find(predicate, thisArg) {
        for (let index = 0; index < self.length; index++) {
          const event = self.materialize(index)
          if (predicate.call(thisArg, event, index, proxy)) return event
        }
        return undefined
      },
      findLastIndex(predicate, thisArg) {
        for (let index = self.length - 1; index >= 0; index--) {
          if (predicate.call(thisArg, self.materialize(index), index, proxy)) return index
        }
        // `-1` 是 **Array 语义**（`Array.prototype.findLastIndex` 未命中返回 -1），
        // 不是失败哨兵。宿主与调用方按 `>= 0` 判定命中，符合语言规范。
        return -1
      },
      findIndex(predicate, thisArg) {
        for (let index = 0; index < self.length; index++) {
          if (predicate.call(thisArg, self.materialize(index), index, proxy)) return index
        }
        // `-1` 是 **Array 语义**（`Array.prototype.findIndex` 规范返回值），不是失败哨兵。
        return -1
      },
      toReversed() {
        COMPACT_LOG_VIEW_STATS.toReversed += 1
        const out = new Array(self.length)
        for (let index = 0; index < self.length; index++) out[index] = self.materialize(self.length - 1 - index)
        return out
      },
      map(callback, thisArg) {
        COMPACT_LOG_VIEW_STATS.map += 1
        const out = new Array(self.length)
        for (let index = 0; index < self.length; index++) out[index] = callback.call(thisArg, self.materialize(index), index, proxy)
        return out
      },
      filter(callback, thisArg) {
        COMPACT_LOG_VIEW_STATS.filter += 1
        const out = []
        for (let index = 0; index < self.length; index++) {
          const event = self.materialize(index)
          if (callback.call(thisArg, event, index, proxy)) out.push(event)
        }
        return out
      },
      flatMap(callback, thisArg) {
        COMPACT_LOG_VIEW_STATS.flatMap += 1
        const out = []
        for (let index = 0; index < self.length; index++) {
          const value = callback.call(thisArg, self.materialize(index), index, proxy)
          if (Array.isArray(value)) out.push(...value)
          else out.push(value)
        }
        return out
      },
      forEach(callback, thisArg) {
        for (let index = 0; index < self.length; index++) callback.call(thisArg, self.materialize(index), index, proxy)
      },
      some(callback, thisArg) {
        for (let index = 0; index < self.length; index++) {
          if (callback.call(thisArg, self.materialize(index), index, proxy)) return true
        }
        return false
      },
      every(callback, thisArg) {
        for (let index = 0; index < self.length; index++) {
          if (!callback.call(thisArg, self.materialize(index), index, proxy)) return false
        }
        return true
      },
      reduce(callback, ...rest) {
        if (self.length === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:1E131
        let index = rest.length > 0 ? 0 : 1
        let accumulator = rest.length > 0 ? rest[0] : self.materialize(0)
        for (; index < self.length; index++) accumulator = callback(accumulator, self.materialize(index), index, proxy)
        return accumulator
      },
      reduceRight(callback, ...rest) {
        if (self.length === 0 && rest.length === 0) throw new TypeError('Reduce of empty log with no initial value') //#FSP:1E2EC
        let index = rest.length > 0 ? self.length - 1 : self.length - 2
        let accumulator = rest.length > 0 ? rest[0] : self.materialize(self.length - 1)
        for (; index >= 0; index--) accumulator = callback(accumulator, self.materialize(index), index, proxy)
        return accumulator
      },
      indexOf(value, from) {
        // Array.prototype.indexOf：`from` 走 ToIntegerOrInfinity（'2' → 2），不是 clampIndex fallback。
        let start = toIntegerOrInfinity(from)
        if (start === Infinity) return -1
        start = start < 0 ? Math.max(0, self.length + start) : Math.min(start, self.length)
        for (let index = start; index < self.length; index++) {
          if (self.materialize(index) === value) return index
        }
        // `-1` 是 **Array 语义**（`Array.prototype.indexOf` 规范返回值），
        // 不是失败哨兵：本文件 `includes` 就按 `indexOf(...) !== -1` 用法依赖它。
        return -1
      },
      lastIndexOf(value, from) {
        // Array.prototype.lastIndexOf：from 省略 → length-1；显式 undefined → ToIntegerOrInfinity(undefined)=0。
        const total = self.length
        if (total === 0) return -1
        let start
        if (arguments.length < 2) start = total - 1
        else {
          const number = toIntegerOrInfinity(from)
          if (number === Infinity) start = total - 1
          else if (number === -Infinity) return -1
          else start = number >= 0 ? Math.min(number, total - 1) : total + number
        }
        if (start < 0) return -1
        for (let index = start; index >= 0; index--) {
          if (self.materialize(index) === value) return index
        }
        return -1
      },
      includes(value, from) {
        // SameValueZero：NaN 命中 NaN（与 indexOf 的严格相等不同）。
        let start = toIntegerOrInfinity(from)
        if (start === Infinity) return false
        start = start < 0 ? Math.max(0, self.length + start) : Math.min(start, self.length)
        for (let index = start; index < self.length; index++) {
          const current = self.materialize(index)
          if (current === value || (current !== current && value !== value)) return true
        }
        return false
      },
      push(..._items) {
        // 只读视图：不能增长；原生 push 返回新长度，这里返回当前长度（no-op 但形状一致）。
        return self.length
      },
      reverse() {
        // 只读视图：不就地改数据；原生返回自身，这里同样返回视图自身。
        return proxy
      },

      join(separator) {
        COMPACT_LOG_VIEW_STATS.join += 1
        // 红线：不为 join 造长度 = 会话条数的 parts 数组；直接增量拼字符串。
        // 与 Array.join 同语义：undefined 分隔符 = ','；其余交给隐式 ToString
        // （Symbol 分隔符同样会抛 TypeError，与原生行为一致）。
        const sep = separator === undefined ? ',' : separator
        // 分隔符只 ToString 一次（原生 Array.join 语义；Symbol 分隔符抛 TypeError）。
        if (typeof sep === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string') //#FSP:1EF8C
        const sepText = String(sep)
        let out = ''
        for (let index = 0; index < self.length; index++) {
          if (index > 0) out += sepText
          out += String(self.materialize(index))
        }
        return out
      },
      toString() {
        return methods.join(',')
      },
      // ## 原生数组方法补齐（与 `lib/seq-view.js` 同一套语义；对拍见
      // `tools/probe-seqview-array-semantics.mjs`）。
      // 读型返回新数组、绝不改 CompactLog；就地型对该视图**整体 no-op**
      // （`asView()` 的 `set` 陷阱恒 false ⇒ 视图只读），返回原生形态的空结果。
      concat(...items) {
        const out = []
        for (let index = 0; index < self.length; index++) out.push(self.materialize(index))
        for (const item of items) {
          if (item === proxy) { for (let index = 0; index < self.length; index++) out.push(self.materialize(index)); continue }
          if (item !== null && typeof item === 'object' && item[Symbol.isConcatSpreadable] === false) { out.push(item); continue }
          if (isLazyEventsView(item) || Array.isArray(item)) {
            for (let index = 0; index < item.length; index++) out.push(item[index])
          } else out.push(item)
        }
        return out
      },
      toSorted(compare) {
        if (compare !== undefined && typeof compare !== 'function') throw new TypeError('The comparison function must be either a function or undefined') //#FSP:1F54E
        const out = new Array(self.length)
        for (let index = 0; index < self.length; index++) out[index] = self.materialize(index)
        out.sort(compare)
        return out
      },
      toSpliced(start, deleteCount, ...items) {
        // 实参个数区分「省略」与「显式 undefined」（见 spliceDeleteCountLocal）。
        const total = self.length
        const lo = clampSpliceStartLocal(start, total)
        const removed = spliceDeleteCountLocal(deleteCount, arguments.length, lo, total)
        const out = []
        for (let index = 0; index < lo; index++) out.push(self.materialize(index))
        for (const item of items) out.push(item)
        for (let index = lo + removed; index < total; index++) out.push(self.materialize(index))
        return out
      },
      with(index, value) {
        const total = self.length
        const number = toIntegerOrInfinity(index)
        const at = number < 0 ? total + number : number
        // diag 槽位锚点：与 write-guard 渲染码错开（无运行时作用）
        if (!Number.isInteger(at) || at < 0 || at >= total) throw new RangeError('Invalid index : ' + String(index)) //#FSP:1FA0B
        const out = new Array(total)
        for (let pos = 0; pos < total; pos++) out[pos] = pos === at ? value : self.materialize(pos)
        return out
      },
      flat(depth) {
        const limit = depth === undefined ? 1 : toIntegerOrInfinity(depth)
        const out = []
        const flatten = (source, level) => {
          for (let pos = 0; pos < source.length; pos++) {
            const value = source[pos]
            if (level > 0 && (Array.isArray(value) || isLazyEventsView(value))) flatten(value, level - 1)
            else out.push(value)
          }
        }
        for (let pos = 0; pos < self.length; pos++) {
          const value = self.materialize(pos)
          if (limit > 0 && (Array.isArray(value) || isLazyEventsView(value))) flatten(value, limit - 1)
          else out.push(value)
        }
        return out
      },
      fill() { return proxy },
      copyWithin() { return proxy },
      sort(compare) {
        if (compare !== undefined && typeof compare !== 'function') throw new TypeError('The comparison function must be either a function or undefined') //#FSP:1FE49
        return proxy
      },
      pop() { return undefined },
      shift() { return undefined },
      splice(start, deleteCount, ...items) {
        // ## 只读视图：**不改** CompactLog，但必须**如实返回原生 splice 的结果**。
        //
        // 原生 `splice` 即使一条都不删也返回**被删除的元素数组**；旧实现无条件返回 `[]`，
        // 调用方会据此以为「没有东西被删」。这里按当前内容算出「本应删掉哪些」并返回。
        // 长度/插入项不生效（视图只读），返回值仍是规范答案。
        const total = self.length
        const lo = clampSpliceStartLocal(start, total)
        const removeCount = spliceDeleteCountLocal(deleteCount, arguments.length, lo, total)
        const removed = []
        for (let index = 0; index < removeCount; index += 1) removed.push(self.materialize(lo + index))
        void items
        return removed
      },
      unshift() { return self.length },
    }

    proxy = new Proxy(target, {
      get(_target, property) {
        if (property === 'length') return self.length
        if (property === Symbol.iterator) return methods.values
        if (property === Symbol.toStringTag) return 'Array'
        if (property === 'constructor') return Array
        if (typeof property === 'string') {
          const index = arrayIndexFromKey(property)
          // 只认 canonical index（'1'）；'01' 不是下标 → 普通属性（没有就是 undefined）。
          if (index !== undefined) return index < self.length ? self.materialize(index) : undefined
          return methods[property]
        }
        return undefined
      },
      has(_target, property) {
        if (property === 'length') return true
        if (property === Symbol.iterator) return true
        if (property === Symbol.toStringTag || property === 'constructor') return true
        if (typeof property === 'string') {
          const index = arrayIndexFromKey(property)
          if (index !== undefined) return index < self.length
          return Object.hasOwn(methods, property)
        }
        return false
      },
      ownKeys() {
        // 只暴露 `length`：目标对象没有数字自有属性，
        // 若这里返回数字键，Proxy 不变量会直接抛 TypeError。
        return ['length']
      },
      getOwnPropertyDescriptor(targetValue, property) {
        if (property === 'length') return Reflect.getOwnPropertyDescriptor(targetValue, 'length')
        // 数字键**必须**返回 undefined：返回描述符 = 声明「目标有该自有属性」，
        // 与 `ownKeys` 不返回它矛盾 → 不变量错误（原型踩过）。
        return undefined
      },
      set(targetValue, property, value) {
        // ## `length` 赋值的契约（与 `lib/seq-view.js` 一致）：**静默 no-op**，不抛 TypeError。
        //
        // 原生数组 `arr.length = 2` 会截断/扩展；视图背后是 CompactLog 的列存，
        // 截断等于替调用方丢数据、扩展等于伪造不存在的元素 —— 都不能做。
        // 但返回 false 会让**任何**按数组惯用法清空/赋长的通用代码直接抛
        // `'set' on proxy: trap returned falsish for property 'length'`（target 上的
        // `length` 是 writable:false，所以返回 falsy 在严格模式下必抛）。
        // 新契约：赋任何值都成功且长度不变；只有「赋不同值」时打一条一次性提示。
        if (property === 'length') {
          if (value !== self.length) {
            try {
              process.emitWarning(
                'compact-log asView: length assignment to ' + String(value) + ' ignored; length stays '
                + String(self.length),
                'SeqViewWarning',
              )
            } catch { /* 非 Node 宿主：静默 */ }
          }
          void targetValue
          return true
        }
        return false
      },
      defineProperty(targetValue, property, descriptor) {
        // `length` 必须放行：目标上的 `length` 是 `writable:false/configurable:false`，
        // `Object.freeze(view)` 会来 defineProperty 一次（同值描述符）。
        // 一律返回 `false` 会让 `freeze` 抛
        // `'defineProperty' on proxy: trap returned falsish for property 'length'`。
        // 其它属性（含数字键）仍然拒绝写入。
        if (property === 'length') return Reflect.defineProperty(targetValue, property, descriptor)
        return false
      },
      deleteProperty() {
        return false
      },
      setPrototypeOf() {
        return false
      },
    })
    return proxy
  }
}

/**
 * 递归把子树的 `values` 补齐到 `rows` 行。
 *
 * 构建期逐行 `observe` 已经按行号写过，这里只处理「该类型的最后几行
 * 没有触及这棵子树」的情况。
 *
 * @param {object} node - 树节点。
 * @param {number} rows - 该类型的总行数。
 * @returns {void}
 */
function padTree(node, rows) {
  padToRow(node, rows)
  for (const child of node.children.values()) padTree(child, rows)
}

/**
 * 对「整体保留」的 `data` 做**内部去重**（不改语义、只共享相同的子结构）。
 *
 * ## 为什么必须去重
 *
 * `request/header` 的 `header.tools` 是一整份工具清单（每条约 5 KB），
 * 而真实会话里 225 条 header 反复带的是**同一份**（工具集只在少数 turn
 * 变化）。实测 c6fe563f：`fullData` 按 JSON 量是 3.23 MB（32 B/事件），
 * 其中 1.14 MB 是 header，而 header 里的 `tools` 只有个位数个不同版本。
 *
 * 按 JSON 文本去重后 `fullData` 降到约 5 B/事件。
 *
 * ## 为什么这是安全的
 *
 * 命中的是**结构完全相同的纯 JSON 值**，而宿主对它们的用法只有：
 *  - `foldRequestHeader` 读字段后**新建**对象（不原地改）；
 *  - `deepFreeze` 冻结（对共享对象幂等）；
 *  - `assertDeveloperHeader` 只 `filter` + 读 `description`/`parameters`。
 *
 * 没有任何路径会原地修改这些子结构。
 *
 * ## 只去重两个字段，不整体去重
 *
 * `data.reason` / `startsSeries` 等逐条不同，整体 `JSON.stringify(data)` 去重
 * 命中率极低且 stringify 成本高。只对大且重复的
 * `header.tools` 与 `data.usage` 做局部去重，收益/成本最好。
 *
 * @param {object} data - 原始 `data`。
 * @param {string} type - 事件类型。
 * @param {Map<string, unknown>} interner - 跨事件共享的去重表。
 * @returns {object} 可安全常驻的 `data`（可能与其它事件**共享子结构**）。
 */
function internFullData(data, type, interner) {
  if (data === null || typeof data !== 'object') return data
  if (type === 'request/header') {
    const header = data.header
    if (header === null || typeof header !== 'object') return data
    const tools = header.tools
    if (!Array.isArray(tools) || tools.length === 0) return data
    const shared = internArray(interner, 'tools', tools)
    if (shared === tools) return data
    return { ...data, header: { ...header, tools: shared } }
  }
  if (type === 'compaction/summary') {
    const usage = data.usage
    if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return data
    const shared = internRecord(interner, 'usage', usage)
    if (shared === usage) return data
    return { ...data, usage: shared }
  }
  return data
}

/**
 * 递归冻结一个**将被多条事件共享**的纯 JSON 子树。
 *
 * ## 为什么必须冻结
 *
 * `internFullData` 让多条 `request/header` 共享**同一个** `header.tools` 数组
 * （以及 `compaction/summary` 共享 `data.usage`）。共享本身是为了省内存，但
 * 改前共享出去的是**可写**引用：任何消费方原地改一下（`tools.push(...)`、
 * `usage.inputTokens = ...`）就会污染**所有**共享它的历史事件，且不抛错。
 *
 * `Object.freeze` 把这种「改一处、脏一片」降级成**显式失败**（严格模式下抛
 * TypeError）。冻结**不新增/不删除任何属性**，所以 `JSON.stringify`、
 * 键集合、深比较结果全部不变。
 *
 * 只冻结会被共享的子树，不冻结整份 `data`（`data` 每条事件都是自己的）。
 *
 * @param {unknown} value - 待冻结的 JSON 值。
 * @returns {unknown} 同一个值（已冻结）。
 */
function deepFreezeShared(value) {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeShared(item)
    return value
  }
  for (const key of Object.keys(value)) deepFreezeShared(value[key])
  return value
}

/**
 * 按 JSON 文本去重一个对象数组。
 *
 * @param {Map<string, unknown>} interner - 去重表。
 * @param {string} kind - 键前缀（区分不同字段）。
 * @param {readonly object[]} value - 数组。
 * @returns {readonly object[]} 共享实例（已冻结）。
 */
function canonicalKey(value) {
  if (value === undefined) return 'u'
  if (value === null) return 'n'
  if (typeof value === 'number') return `d:${String(value)}`
  if (typeof value === 'boolean') return value ? 'b:1' : 'b:0'
  if (typeof value === 'string') return `s:${JSON.stringify(value)}`
  if (Array.isArray(value)) {
    let out = 'a['
    for (let i = 0; i < value.length; i += 1) {
      out += (i > 0 ? ',' : '') + (i in value ? canonicalKey(value[i]) : 'h')
    }
    return out + ']'
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return 'o{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalKey(value[k])).join(',') + '}'
  }
  return String(value)
}

function internArray(interner, kind, value) {
  const key = `${kind}\u0000${canonicalKey(value)}`
  const existing = interner.get(key)
  if (existing !== undefined) return /** @type {readonly object[]} */ (existing)
  const stored = structuredClone(value)
  deepFreezeShared(stored)
  interner.set(key, stored)
  return stored
}

/**
 * 按 JSON 文本去重一个对象。
 *
 * @param {Map<string, unknown>} interner - 去重表。
 * @param {string} kind - 键前缀。
 * @param {Record<string, unknown>} value - 对象。
 * @returns {Record<string, unknown>} 共享实例（已冻结，见 {@link deepFreezeShared}）。
 */
function internRecord(interner, kind, value) {
  const key = `${kind}\u0000${canonicalKey(value)}`
  const existing = interner.get(key)
  if (existing !== undefined) return /** @type {Record<string, unknown>} */ (existing)
  const stored = structuredClone(value)
  deepFreezeShared(stored)
  interner.set(key, stored)
  return stored
}

/**
 * 按宿主 `foldSurface` 的语义算**最终 surface 节点**（只算 seq 集合，不做校验）。
 *
 * ## 为什么需要它
 *
 * `Session.deriveMessages()`（`dsh-session:1762`）**只遍历 `surface.nodes`**，
 * 把每个节点的 `deriveEventMessage` 结果交给下游。所以「模型实际看到的历史」
 * = surface 节点上的消息**正文**。
 *
 * 骨架把 `content` 压成 `[]` 或 `[{type:'text',text:''}]` 后：
 *  - `[]` → `deriveEventMessage` 返回 `null`，消息**整条消失**；
 *  - `[{type:'text',text:''}]` → 非 null，但正文是空串。
 *
 * 后者更危险：`deriveMessages()` 会把**空上下文**发给模型，全程不抛异常
 * （`tools/probe-compact-contract.mjs` 逐字节实测：c6fe563f 1357/1357 条
 * surface 派生消息正文与原始不一致，`seq 94765` 原始 1,551 字符 → 视图 177）。
 *
 * 所以**只有最终 surface 上的 message 节点**保留完整 `content`
 * （路线 B；「所有 message 都保留」是路线 A，实测 518 B/事件，不可接受）。
 *
 * ## 折叠规则（与 `foldSurface` 的 `applySurfacePlan` 同构）
 *
 *   - `surfaceOp === 'append'` → `nodes.push(seq)`
 *   - `surfaceOp === {op:'replace',startSeq,endSeq}` → 把
 *     `[startSeq..endSeq]` 在 `nodes` 里的那一段替换成 `seq`
 *   - 没有 `surfaceOp` 的事件（log-only）不进入 surface
 *
 * 不做校验（`assertSourceEventReferences` / `assertToolResultRewrite` …）：
 * 那是宿主 fold 的职责，这里只需要**同一套位置运算法则**。
 *
 * @param {readonly object[]} events - 完整事件数组。
 * @returns {Set<number>} 最终 surface 节点的 seq 集合。
 */
export function surfaceNodeSeqs(events) {
  // ## 为什么是「双向链表 + Map」而不是 `Array` + `indexOf`
  //
  // 改前每个 `replace` 事件都对 `nodes` 调**两次** `indexOf`：
  //
  //     const startIdx = nodes.indexOf(op.startSeq)   // O(节点数)
  //     const endIdx   = nodes.indexOf(op.endSeq)     // O(节点数)
  //
  // 于是整体复杂度是 **O(事件数 × 节点数)**。真机 66k 事件 / 20k surface 节点
  // 最坏约 **1.3e9 次比较 → 数十秒**（`audit-cache` 实测定位）。
  //
  // 现在：
  //   - `append`   → 链表尾部插入 **O(1)**
  //   - `replace`  → `Map.get` 拿两端 **O(1)**，摘掉 `[startSeq..endSeq]`
  //                  整段的开销正比于**被移除的节点数**；每个节点一生只被
  //                  移除一次，故全部 replace 合计 **O(n)**
  //   - 收尾走一遍链表还原顺序 **O(n)**
  //
  // 总复杂度 **O(n)**，与 replace 的条数无关。
  //
  // ## 语义等价（逐字保留原分支）
  //
  // 原实现：`if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) continue`
  //   - `startIdx === -1`（`startSeq` 不在 nodes 里）→ `Map.get` 为 `undefined` → `continue`
  //   - `endIdx === -1`（`endSeq` 不在 nodes 里）  → 同上
  //   - `startIdx > endIdx`（`endSeq` 在 `startSeq` **前面**）→ 从 `startRec`
  //     向后走**到不了** `endRec` → `continue`，且此时**尚未做任何改动**
  //   - 命中 → `nodes.splice(startIdx, endIdx - startIdx + 1, seq)`
  //     ↔ 摘下整段、原位放入本次事件自己的节点（`seq`）
  //
  // `seq` 每事件唯一，所以链表与 `Map` 天然没有重复键，`Map<seq, node>`
  // 与 `indexOf` 的「取首个下标」完全一致。
  //
  // ## `nodes` 的维护清单（谁改它，这里就同步谁）
  //
  // 本函数内 `nodes` 是**局部**变量（不在任何地方被外部持有），只有三处改它：
  //   1. `append` 分支的 `push`      → `link()` 同时更新 `bySeq` / `head` / `tail`
  //   2. `replace` 分支的 `splice`   → 摘链 + `bySeq.delete` 逐节点、放入 `seq`
  //   3. 收尾 `new Set(nodes)`       → 只读
  // 没有任何别的代码路径能改它（`surfaceNodeSeqs` 不接收外部 `nodes`、不导出它）。
  /** `seq` → 链表节点（节点里带 `prev`/`next`，不存下标，避免 splice 后重编号）。 */
  const bySeq = new Map()
  /** 链表头（surface 第一个节点）。 */
  let head = null
  /** 链表尾（surface 最后一个节点）。 */
  let tail = null
  /** 本次调用中「用 `Map` 命中替代 `indexOf`」的次数（进 {@link foldSurfaceStats}）。 */
  let indexOfAvoided = 0

  /**
   * 在链表尾部插入一个节点，并登记到 `bySeq`。
   *
   * @param {number} seq - 事件 seq。
   * @returns {void}
   */
  const appendNode = (seq) => {
    const node = { seq, prev: tail, next: null }
    if (tail === null) head = node
    else tail.next = node
    tail = node
    bySeq.set(seq, node)
  }

  for (let seq = 0; seq < events.length; seq++) {
    const op = events[seq].surfaceOp
    if (op === undefined) continue
    if (op === 'append') { appendNode(seq); continue }
    if (op === null || typeof op !== 'object' || Array.isArray(op)) continue
    const startRec = bySeq.get(op.startSeq)
    if (startRec === undefined) continue
    const endRec = bySeq.get(op.endSeq)
    if (endRec === undefined) continue
    // 两个端点都命中：等价于原实现两次 `indexOf` 都返回非 -1。
    indexOfAvoided += 2
    // 从 `startRec` 向后找 `endRec`；找不到 = `startIdx > endIdx`（原实现 `continue`）。
    // 这一趟只**读**，不动链表 —— 与「原实现在非法区间上什么都不改」一致。
    let cursor = startRec
    while (cursor !== null && cursor !== endRec) cursor = cursor.next
    if (cursor === null) continue
    // 摘下 `[startRec..endRec]` 整段（含两端），逐节点 `bySeq.delete`。
    const before = startRec.prev
    const after = endRec.next
    for (let node = startRec; ;) {
      bySeq.delete(node.seq)
      if (node === endRec) break
      node = node.next
    }
    // 原位放入本次事件自己的节点（对应 `splice(..., seq)`）。
    const replacement = { seq, prev: before, next: after }
    if (before === null) head = replacement
    else before.next = replacement
    if (after === null) tail = replacement
    else after.prev = replacement
    bySeq.set(seq, replacement)
  }

  // 收尾：走一遍链表还原顺序（替代 `new Set(nodes)` 的读法，语义相同）。
  const nodes = []
  for (let node = head; node !== null; node = node.next) nodes.push(node.seq)
  foldSurfaceCounters.indexOfAvoided += indexOfAvoided
  foldSurfaceCounters.calls += 1
  return new Set(nodes)
}

/**
 * `surfaceNodeSeqs` 的累计计数器（验证「`indexOf` 真的被 `Map` 取代」用）。
 *
 * 这些模块**没有独立 diag 出口**，所以按本批约定统一从导出读。
 *
 * @returns {{ calls: number, indexOfAvoided: number }} 计数器快照。
 */
export function foldSurfaceStats() {
  return { calls: foldSurfaceCounters.calls, indexOfAvoided: foldSurfaceCounters.indexOfAvoided }
}

/** 模块内累计计数（只经 {@link foldSurfaceStats} 读出）。 */
const foldSurfaceCounters = { calls: 0, indexOfAvoided: 0 }

/**
 * 找出「被替换掉、但**没有任何 compaction claim 覆盖**」的 surface 事件。
 *
 * ## 为什么它们必须保留正文（宿主核心数值正确性）
 *
 * `contextPressure` 的 `surfaceTokens`（`dsh-token-meter:380` 的
 * `foldSurfaceProjection`）是**增量**模型：
 *
 *     append  : += price(e)
 *     replace : += price(e) − claim        （claim 来自前一条 compaction 的 shadowedTokenCount）
 *
 * 一个事件进入 surface 时先 `+= price`；离开 surface 时**只有**三种方式
 * 把它减回去：
 *
 *   1. 被 compaction 遮蔽 → 有 claim，`− shadowedTokenCount`；
 *   2. 它是 `system/message` 且被单点替换 → `− replaced.tokens`（宿主只对
 *      `systems` 列表里的 system 节点做这个）；
 *   3. 否则 —— **什么也不做**，它的价永远留在累加器里。
 *
 * 第 3 种就是「孤儿」：被 `user/message` / `developer/message` 的普通 replace
 * 挤出 surface，却没有 claim、也不是 system 节点。宿主对它们**加价不减价**，
 * 所以真身 `surfaceTokens` 里**保留着它们的历史价**。
 *
 * 骨架化它们的 `content` 会让 `price(骨架)` ≪ `price(真身)`，
 * 于是那段历史价凭空缩水 —— 这就是实测缺口的来源：
 *
 * | 会话 | 孤儿条数 | 其中 system | 实测缺口 |
 * |---|---|---|---|
 * | c6fe563f | 71 | 32 | −93,703 |
 * | a84d0598 | 184 | 8 | −181,252 |
 *
 * **实验证据**：只把这 71 / 184 条孤儿换回真身、其余照旧骨架，`fold` 出来的
 * `surfaceTokens` 立刻从 521,159 → **614,750**（真身 614,862，残差 −112）。
 * 残差来自宿主 `shadowedTokenCount` 与按 `estimateMessage` 复算的影子和之间
 * 的固有偏差（同口径复算实测只差 112~684，占比 0.001%），与视图无关。
 *
 * 成本：71~184 条 × 平均几百~几千 token 的正文。c6fe563f 上约 **+1.5 B/事件**，
 * 远小于「保留全部 25,223 条被遮蔽正文」的 +440.5 B/事件（= 退回路线 A）。
 *
 * @param {readonly object[]} events - 完整事件数组。
 * @param {ReadonlySet<number>} finalSurface - 最终 surface 的 seq 集合。
 * @returns {Set<number>} 需要整体保留正文的 seq 集合。
 */
export function orphanSurfaceSeqs(events, finalSurface) {
  /** 被 compaction claim 覆盖过的 seq。 */
  const claimed = new Set()
  for (const event of events) {
    if (event.type !== 'compaction/summary' && event.type !== 'compaction/prune') continue
    const shadowed = event.data?.shadowedSeqs
    if (!Array.isArray(shadowed)) continue
    for (const seq of shadowed) claimed.add(seq)
  }
  const orphans = new Set()
  for (const event of events) {
    if (event.surfaceOp === undefined) continue
    if (!MESSAGE_TYPES.has(event.type)) continue
    if (finalSurface.has(event.seq)) continue
    if (claimed.has(event.seq)) continue
    // `system/message` 由宿主第 2 条规则减回（`− replaced.tokens`），
    // 所以只有**非 system** 的孤儿才是真正「加价不减价」的。
    // 但 system 孤儿的 `− replaced.tokens` 用的是**当前价**，
    // 骨架化同样会让它偏小 —— 两者都要保留。
    orphans.add(event.seq)
  }
  return orphans
}

/**
 * 按保留策略给出**一条事件物化后应有的 `data`**（纯函数，不改任何状态）。
 *
 * ## 为什么导出它
 *
 * `CompactLog` 物化一条事件时要过三道补丁（占位正文块 / `usage` / 净影子价），
 * 见 {@link CompactLog#_build}。逐条验证编码正确性的探针需要**同一套期望形态**
 * 才能比对 —— 早先它在 `tools/probe-compact-log.mjs` 里自己抄了一份
 * （`skeletonizeEvent` + 手写补丁），结果实现每加一道补丁探针就假红一次，
 * 连补三处还没追平。
 *
 * 所以把「按 policy 生成期望形态」只写一次：`_build` 与探针**共用本函数用到的
 * 那三个纯函数**（{@link withFilledContent} / {@link withUsage} /
 * {@link withShadowPrice}），探针直接 import 本函数算基准，不再抄规则。
 *
 * ## 与 `_build` 的对应关系
 *
 * | policy | 本函数的 `data` 来源 | `_build` 的 `data` 来源 |
 * |---|---|---|
 * | `full` / `imageTarget` | 原始 `data` | `fullData`（已是原始 data） |
 * | `reduced` | 原始 data + 内容字段清空 | `fullData`（构建期同样清空） |
 * | `rewrite` | 原始 data + `message.content: []` | 同上 |
 * | `surfaceMessage` | user/tool-result 整份；其余 `{...骨架, message}` | 同上 |
 * | `skeleton` | `skeletonizeEvent` 的 `data` | 形状树按列重建 |
 *
 * 后三道补丁（占位块 / usage / 净影子价）两条路径**都过同一批纯函数**，
 * 只有「`contentFilled` 从哪来」不同：`_build` 读位图，本函数读原始事件。
 *
 * @param {object} original - 原始事件（唯一数据源）。
 * @param {string} plan - 该事件的保留策略（`planRetention` 的返回值）。
 * @param {object} [options] - 选项。
 * @param {ReadonlyMap<number, number>} [options.shadowPrices] - 净影子价表（`log.shadowPrices`）。
 * @returns {object} 期望的 `data`。
 */
export function expectedMaterializedData(original, plan, options = {}) {
  const type = original.type
  const shadowPrices = options.shadowPrices
  /** 该事件该补的 usage（message 取 `data.usage`/stream，attempt **只**取 stream）。 */
  const usage = settlementUsageOf(original)
  /** 该事件该有的净影子价。 */
  const shadowPrice = shadowPrices?.get(original.seq)

  switch (plan) {
    case 'full':
    case 'imageTarget': {
      return withShadowPrice(withUsage(original.data, usage, type), shadowPrice)
    }
    case 'reduced': {
      const copy = { ...original.data }
      for (const key of REDUCED_TYPES.get(type) ?? []) if (key in copy) copy[key] = EMPTY_CONTENT
      return withShadowPrice(withUsage(copy, usage, type), shadowPrice)
    }
    case 'rewrite': {
      const copy = { ...original.data }
      const message = copy.message
      if (message !== null && typeof message === 'object') copy.message = { ...message, content: EMPTY_CONTENT }
      return withShadowPrice(withUsage(copy, usage, type), shadowPrice)
    }
    case 'surfaceMessage': {
      if (type === 'user/message' || type === 'tool/result') {
        return withShadowPrice(withUsage(original.data, usage, type), shadowPrice)
      }
      const data = { ...skeletonizeEvent(original).data }
      const originalMessage = original.data?.message
      if (originalMessage !== null && typeof originalMessage === 'object') data.message = originalMessage
      return withShadowPrice(withUsage(data, usage, type), shadowPrice)
    }
    default: {
      // 骨架：基础形态来自 `skeletonizeEvent`，再补占位正文块 / usage / 影子价。
      const filled = Array.isArray(original.data?.message?.content) && original.data.message.content.length > 0
        || (type === 'user/message' && Array.isArray(original.data?.content) && original.data.content.length > 0)
      let data = skeletonizeEvent(original).data
      // 与 `_build` 的骨架分支同一步：用真身 id 覆盖 `skeleton-<seq>`。
      if (MESSAGE_TYPES.has(type)) applyRealMessageId(data, original, type)
      if (filled) data = withFilledContent(data, type)
      return withShadowPrice(withUsage(data, usage, type), shadowPrice)
    }
  }
}

/**
 * 构建一次策略判定所需的**规则集**（类型计数 / rewrite / image / surface / orphan）。
 *
 * 与 {@link planRetention} 的区别：**不生成**长度 = 会话条数的 `plan` 数组。
 * `events` 只存引用（不复制）；所有 Set 都是 seq 集合（surface 节点 / replace 对），
 * 生命周期 = 本次调用（`CompactLog` 构造结束即随局部变量回收）。
 *
 * @param {readonly object[]} events - 完整事件数组（`seq` 必须等于下标）。
 * @param {object} [options] - 选项。
 * @param {number} [options.coldThreshold] - 冷类型阈值。
 * @returns {{events: readonly object[], total: number, coldThreshold: number, counts: Map<string, number>, rewriteSeqs: Set<number>, imageTargets: Set<number>, surfaceSeqs: Set<number>, orphanSeqs: Set<number>}} 规则集。
 */
function buildRetentionRules(events, options = {}) {
  const coldThreshold = options.coldThreshold ?? COLD_THRESHOLD
  const total = events.length
  // ## C-W2（2026-12-14）：**单遍扫描**（计数 / rewrite / image / claim 合并在一起）
  //
  // 旧实现是 5 遍全量遍历：计数、`tool/result` rewrite 对、`image/offload` target、
  // `surfaceNodeSeqs`、`orphanSurfaceSeqs`（后者自己又扫 2 遍）。
  // 现在前 4 类判据**合并成 1 遍**（`surfaceNodeSeqs` 必须等分析结束才能定最终面，
  // 无法并入这里 —— 它与扫描顺序耦合）；孤儿判定改为**用本遍已收集的数据**做 O(n)
  // 的集合差，不再重复遍历 `events`。
  const counts = new Map()
  /** `tool/result` 的 replace 对（replacement + 被遮蔽节点）：保留结构、清 content。 */
  const rewriteSeqs = new Set()
  /** `image/offload` 的 target 消息：整体保留。 */
  const imageTargets = new Set()
  /** 被 compaction claim 覆盖过的 seq（`shadowedSeqs`），供孤儿判定用。 */
  const claimedSeqs = new Set()
  /** 候选孤儿：带 `surfaceOp` 的消息类事件的 seq（最终面判定后再筛）。 */
  const surfaceMessageSeqs = []
  for (let seq = 0; seq < total; seq++) {
    const event = events[seq]
    const type = event.type
    counts.set(type, (counts.get(type) ?? 0) + 1)
    if (type === 'tool/result') {
      const op = event.surfaceOp
      if (op !== null && typeof op === 'object' && !Array.isArray(op)) {
        if (!Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)
          || op.startSeq < 0 || op.endSeq < op.startSeq || op.endSeq >= total) {
          throw Object.assign(new Error( //#FSP:26B4A
            `SFP-COMPACT-REPLACE-RANGE-INVALID seq=${seq} start=${String(op.startSeq)} end=${String(op.endSeq)} total=${total}`,
          ), { code: 'SFP-COMPACT-REPLACE-RANGE-INVALID', seq })
        }
        rewriteSeqs.add(seq)
        for (let shadowed = op.startSeq; shadowed <= op.endSeq; shadowed++) rewriteSeqs.add(shadowed)
      }
    }
    if (type === 'image/offload') {
      for (const target of event.data?.targets ?? []) {
        if (typeof target?.seq === 'number') imageTargets.add(target.seq)
      }
    }
    if (type === 'compaction/summary' || type === 'compaction/prune') {
      const shadowed = event.data?.shadowedSeqs
      if (Array.isArray(shadowed)) for (const shadowedSeq of shadowed) claimedSeqs.add(shadowedSeq)
    }
    if (event.surfaceOp !== undefined && MESSAGE_TYPES.has(type)) surfaceMessageSeqs.push(seq)
  }

  // 最终 surface 的节点 seq（只算一次）。
  const surfaceSeqs = surfaceNodeSeqs(events)
  /**
   * 「孤儿」surface 事件：被普通 replace 挤出 surface、但没有任何 compaction
   * claim 覆盖（见 {@link orphanSurfaceSeqs}）。它们的正文也必须保留 ——
   * 宿主 `contextPressure` 的增量模型对它们只加价、不减价，
   * 骨架化会让那段历史价凭空缩水。
   */
  // C-W2：孤儿 = 「带 surfaceOp 的消息类」 ∧ 「不在最终面」 ∧ 「未被 claim 覆盖」。
  // 全部用本遍已收集的集合 / 数组做判定，**不再遍历 events**。
  const orphanSeqs = new Set()
  for (const seq of surfaceMessageSeqs) {
    if (surfaceSeqs.has(seq)) continue
    if (claimedSeqs.has(seq)) continue
    orphanSeqs.add(seq)
  }
  return { events, total, coldThreshold, counts, rewriteSeqs, imageTargets, surfaceSeqs, orphanSeqs }
}

/**
 * 单条事件的保留策略（在 {@link buildRetentionRules} 的规则集上做 O(1) 判定）。
 *
 * 判据顺序与旧 `planRetention` 逐条循环**逐字一致**（surfaceMessage 必须排在
 * rewrite 之前，见 planRetention 文档）。
 *
 * @param {ReturnType<typeof buildRetentionRules>} rules - 规则集。
 * @param {number} seq - 事件 seq。
 * @returns {'full'|'reduced'|'rewrite'|'imageTarget'|'surfaceMessage'|'skeleton'} 策略。
 */
function strategyAt(rules, seq) {
  const event = rules.events[seq]
  const type = event.type
  const cold = (rules.counts.get(type) ?? 0) <= rules.coldThreshold
  if (event.ignorable === true) return 'full'
  if (type === 'developer/message' && event.data?.headerSeq !== undefined) return 'full'
  if (!MESSAGE_TYPES.has(type) && (cold || FULL_TYPES.has(type))) return 'full'
  if (rules.imageTargets.has(seq)) return 'imageTarget'
  if (REDUCED_TYPES.has(type)) return 'reduced'
  if (MESSAGE_TYPES.has(type) && (rules.surfaceSeqs.has(seq) || rules.orphanSeqs.has(seq))) return 'surfaceMessage'
  if (rules.rewriteSeqs.has(seq)) return 'rewrite'
  return 'skeleton'
}

/**
 * 逐事件策略数组（**导出契约**：探针 / 诊断要数组形态）。
 *
 * 内部构建（`CompactLog` 构造函数）**不再调用它**：改用 `buildRetentionRules` +
 * `strategyAt`，避免每个会话分配一条长度 = total 的策略数组。本函数保留原签名与
 * 返回值，供外部消费者按需生成（会话级数组，属需求 4 的“必须整段”契约）。
 *
 * 判定一份日志里每条事件的**保留策略**——整个模块唯一的策略来源：`CompactLog`
 * 走 {@link buildRetentionRules} + {@link strategyAt}，`tools/probe-compact-log.mjs`
 * 用本函数构造**独立基准**逐条对照，两者共用同一套判据、不可能悄悄分叉。
 *
 * 五种策略：
 *
 * | 策略 | 含义 |
 * |---|---|
 * | `full` | 整体保留原始 `data`（`request/header` 只做内部去重） |
 * | `reduced` | 保留结构、清掉 `REDUCED_TYPES` 列出的内容字段 |
 * | `rewrite` | `tool/result` 的 replace 对：保留结构、清 `message.content` |
 * | `imageTarget` | `image/offload` 指向的消息：整体保留（投影按下标取 image 块） |
 * | `skeleton` | 走 `skeletonizeEvent` 骨架 + 列式编码 |
 *
 * @param {readonly object[]} events - 完整事件数组（`seq` 必须等于下标）。
 * @param {object} [options] - 选项。
 * @param {number} [options.coldThreshold] - 冷类型阈值。
 * @returns {Array<'full'|'reduced'|'rewrite'|'imageTarget'|'surfaceMessage'|'skeleton'>} 每条事件的策略。
 */
export function planRetention(events, options = {}) {
  const rules = buildRetentionRules(events, options)
  const plan = new Array(rules.total)
  for (let seq = 0; seq < rules.total; seq++) plan[seq] = strategyAt(rules, seq)
  return plan
}

/**
 * 用**真身 id** 覆盖骨架合成出来的 `skeleton-<seq>`（纯函数，就地写新建的骨架对象）。
 *
 * ## 为什么骨架路径不能再造 id
 *
 * `skeletonizeEvent` 会把消息 id 换成 `skeleton-<seq>`。列存物化出来的事件
 * **不是**窗口化骨架（`lib/compact-view.js` 的注释明确写着「列存 Materialize
 * 出来的事件两样都没有（合成 id / provenance）」，判据用 `seq` + 会话 id），
 * 所以这里留着合成 id 只会让宿主看到**不存在的消息 id**：
 *   - 宿主按 `message.id` 去重（`hasPromptRequest`）→ 把不同消息当成同一条；
 *   - 客户端展示直接显示 `skeleton-123`。
 *
 * 因此：真身有 id 就用真身 id；真身**没有** id 就**删掉**合成 id，
 * 宁可 `undefined` 也不造假（调用方据此计入 `rewriteIdMissing`）。
 *
 * @param {object} data - 骨架 `data`（`skeletonizeEvent` 的新建对象）。
 * @param {object} original - 原始事件。
 * @param {string} type - 事件类型。
 * @returns {boolean} 是否成功带回真身 id（`false` = 真身没有 id）。
 */
function applyRealMessageId(data, original, type) {
  if (data === null || typeof data !== 'object') return false
  const isUser = type === 'user/message'
  const target = isUser ? data : data.message
  if (target === null || typeof target !== 'object') return false
  const source = isUser ? original.data : original.data?.message
  const id = typeof source?.id === 'string' && source.id !== '' ? source.id : undefined
  if (id === undefined) {
    // 删掉骨架合成的 `skeleton-<seq>`：不许把「没有 id」伪装成真 id。
    delete target.id
    return false
  }
  target.id = id
  return true
}

/**
 * 给「原本有正文」的骨架消息补一个占位正文块（**纯函数**）。
 *
 * 只对 `content` 是**空数组**的消息生效：`user/message` 的 `content` 在 `data`
 * 上，其余四类在 `data.message` 上。已有内容不动。
 *
 * 见 {@link FILLED_TEXT_BLOCK}：这一步是 `deriveEventMessage` 不丢消息的关键。
 *
 * @param {object} data - 骨架 `data`。
 * @param {string} type - 事件类型。
 * @returns {object} 补好占位块的 `data`（不需要补时原样返回）。
 */
function withFilledContent(data, type) {
  if (data === null || typeof data !== 'object') return data
  const message = type === 'user/message' ? data : data.message
  if (message === null || typeof message !== 'object') return data
  const content = message.content
  if (!Array.isArray(content) || content.length > 0) return data
  const filled = { ...message, content: [FILLED_TEXT_BLOCK] }
  return type === 'user/message' ? filled : { ...data, message: filled }
}

/**
 * 换掉 compaction 事件的 `shadowedTokenCount` 为**净影子价**（纯函数）。
 *
 * 见 {@link SHADOW_PRICE_TYPES} 上方注释：不换的话宿主
 * `contextPressure.surfaceTokens` 会变成负数，`restore()` 直接抛。
 *
 * 只在确实不同时新建对象（共享的 `full` 不能被改）。
 *
 * @param {object} data - 物化出来的 `data`。
 * @param {number | undefined} price - 净影子价。
 * @returns {object} 修正后的 `data`。
 */
function withShadowPrice(data, price) {
  if (price === undefined) return data
  if (data === null || typeof data !== 'object') return data
  if (data.shadowedTokenCount === price) return data
  return { ...data, shadowedTokenCount: price }
}

/**
 * 把 `usage` 补回物化出的 `data`（纯函数）。
 *
 * ## 两类结算事件各有各的还法
 *
 * | 类型 | 宿主从哪里读 usage | 这里怎么还 |
 * |---|---|---|
 * | `assistant/message` | `data.usage` | `{ ...data, usage }` |
 * | `assistant/attempt` | `data.stream` 末个 `{type:'chunk',chunk:{type:'usage'}}` | `{ ...data, stream: [那一条] }` |
 *
 * 骨架把 attempt 的 `stream` 清成 `[]`，但宿主 `usageOf`
 * （`dsh-token-meter/lib/types/usage-projection.js:60-66`）对 attempt
 * **只认 stream** —— 所以只能合成一条只含 usage 的 chunk 记录，
 * 不能改成写 `data.usage`（宿主不会读，等于没修）。
 *
 * ## 为什么必须新建对象
 *
 * `data` 可能是 `fullData` 里**被多条事件共享**的对象（例如
 * `internFullData` 去重后的 header，或 `surfaceMessage` 复用的模板）。
 * 原地写会污染共享对象。所以只在确实要补时才浅拷贝一次。
 *
 * ## 与 oracle 同源
 *
 * `CompactLog._build`（物化）与导出的 {@link expectedMaterializedData}
 * （探针的独立基准）**都只调这一个函数**，规则不会各写一套。
 *
 * @param {object} data - 物化出来的 `data`。
 * @param {object | undefined} usage - usage 对象；`undefined` 表示不补。
 * @param {string} type - 事件类型。
 * @returns {object} 补好 usage 的 `data`（不需要补时原样返回）。
 */
function withUsage(data, usage, type) {
  if (usage === undefined) return data
  if (data === null || typeof data !== 'object') return data
  if (type === 'assistant/attempt') {
    // 已经带 stream 记录（`full` 策略保留了原始 stream）→ 真身原样，不重复补。
    if (Array.isArray(data.stream) && data.stream.length > 0) return data
    return { ...data, stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] }
  }
  if (data.usage !== undefined) return data
  return { ...data, usage }
}

/**
 * 把「按类型内行号索引的 usage 列表」编成窄整数列（纯函数）。
 *
 * **`assistant/message` 与 `assistant/attempt` 共用这一份实现**：
 * 两者的行号都取自 `rowOf[seq]`（事件在自身类型内的行号），
 * 所以同一套列布局可以各建一份、各自寻址，不需要额外映射表。
 *
 * 存 `inputTokens` / `outputTokens` / `cacheReadTokens` 三列，因为宿主
 * `bucketsFrom`（`dsh-token-meter/lib/types/usage-projection.js:14-19`）
 * 只读这三个 + `cacheWriteTokens`；`totalTokens` 没人读（`addReplacing` 自己累加），
 * 物化时按三项之和还原。`cacheWriteTokens` 极少数，进 `extras` 旁路表。
 *
 * 键顺序签名（1 B/行）：`tools/probe-compact-contract.mjs` 对 `usage` 做
 * **逐字节 JSON 比较**，键序不同即判不一致。实测原始数据里有两种常见顺序：
 *
 *   0: inputTokens, outputTokens, totalTokens, cacheReadTokens
 *   1: inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens
 *   2: 其余（按 `extras` 里的原始顺序整体还原）
 *
 * @param {Array<object | undefined>} usageRows - 行号 → usage（缺失为 `undefined`）。
 * @returns {object | undefined} 列对象；无行时 `undefined`。
 */
function encodeUsageColumns(usageRows) {
  const rows = usageRows.length
  if (rows === 0) return undefined
  /** 该行的 usage 是否存在（1 bit/行）。 */
  const present = allocBits(rows)
  const input = new Uint32Array(rows)
  const output = new Uint32Array(rows)
  /** `totalTokens` 数值列（**存真值**，不再按三项之和推算，见下方注释）。 */
  const total = new Uint32Array(rows)
  /** `cacheReadTokens` 数值列；该行是否缺失由 `cacheReadMissing` 位图独立标记。 */
  const cacheRead = new Int32Array(rows)
  /**
   * 每个数值字段**各自**的缺失位图。
   *
   * 改前只有 `cacheReadMissing`，且 `inputTokens`/`outputTokens`/`totalTokens`
   * 一律按「列值」输出 —— 原对象**没有这个键**时会被物化成 `0`（凭空多出字段），
   * `totalTokens` 更是直接用 `input+output+cacheRead` **推算**。
   * 两者都会让 `usage` 与真身**不逐字段相等**：真身 `totalTokens` 含
   * `cacheWriteTokens`（实测 2f6ffdc8 有 991 行非 0），推算值系统性偏小。
   */
  const inputMissing = allocBits(rows)
  const outputMissing = allocBits(rows)
  const totalMissing = allocBits(rows)
  const cacheReadMissing = allocBits(rows)
  /** 非常规字段（`cacheWriteTokens`/`reasoningTokens` 等）→ 整对象补充。 */
  const extras = new Map()
  const order = new Uint8Array(rows)
  /** `order === 2` 时保存完整键序。 */
  const orderKeys = new Map()
  // 用户任务 3：窄整数列必须**只接受可保真**的值。小数/负数/NaN/>2^32 以前会
  // 被 Uint32Array/Int32Array 静默截断。这里把不合格值移进 `extras` 旁路
  //（decode 时 Object.assign 覆盖列值），既不抛错也不丢精度。
  const U32_MAX = 0xFFFFFFFF
  const I32_MAX = 0x7FFFFFFF
  const fitsU32 = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= U32_MAX
  const fitsI32 = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= I32_MAX
  for (let row = 0; row < rows; row++) {
    const usage = usageRows[row]
    if (usage === undefined) continue
    bitSet(present, row)
    const rest = {}
    let hasRest = false
    const putExtra = (key, value) => { rest[key] = value; hasRest = true }
    const takeNumber = (key, column, missingBit, fits) => {
      const value = usage[key]
      if (value === undefined) { bitSet(missingBit, row); return }
      if (fits(value)) { column[row] = value; return }
      // 不可保真：列位标记缺失，真值放旁路（重建时覆盖列值）。
      bitSet(missingBit, row)
      putExtra(key, value)
    }
    takeNumber('inputTokens', input, inputMissing, fitsU32)
    takeNumber('outputTokens', output, outputMissing, fitsU32)
    takeNumber('totalTokens', total, totalMissing, fitsU32)
    takeNumber('cacheReadTokens', cacheRead, cacheReadMissing, fitsI32)
    const keys = Object.keys(usage)
    for (const key of keys) {
      if (key === 'inputTokens' || key === 'outputTokens' || key === 'cacheReadTokens' || key === 'totalTokens') continue
      rest[key] = usage[key]
      hasRest = true
    }
    if (hasRest) extras.set(row, rest)
    const signature = keys.join(',')
    if (signature === 'inputTokens,outputTokens,totalTokens,cacheReadTokens') order[row] = 0
    else if (signature === 'inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens') order[row] = 1
    else {
      order[row] = 2
      orderKeys.set(row, keys)
    }
  }
  return {
    present,
    input,
    output,
    total,
    cacheRead,
    inputMissing,
    outputMissing,
    totalMissing,
    cacheReadMissing,
    extras,
    order,
    orderKeys,
    rows,
  }
}

/**
 * 从 `usage` 三列旁路还原一个 usage 对象（纯函数，键序与原始一致）。
 *
 * ## 为什么 `cacheReadTokens` 缺失时要保持缺失
 *
 * 宿主 `bucketsFrom`（dsh-token-meter:329）读 `usage.cacheReadTokens ?? 0`；
 * `pressureFrom`（:367）同样 `?? 0`。所以「字段不存在」与「值为 0」
 * 在数值上等价，但 `structuredClone` / `JSON.stringify` 的**键集合**不同，
 * 而 `tools/probe-compact-contract.mjs` 对 `usage` 做逐字节比较。
 * 因此这里严格保持原样：原值缺失就不加这个键。
 *
 * @param {object} columns - `usageColumns`。
 * @param {number} row - 该事件在 `assistant/message` 类型内的行号。
 * @returns {object | undefined} usage 对象；该行没有 usage 时返回 `undefined`。
 */
function usageObjectFromColumns(columns, row) {
  if (!bitGet(columns.present, row)) return undefined
  const extras = columns.extras.get(row)
  /**
   * 逐字段取值：**只有原本存在的字段才进结果**。
   *
   * 改前 `inputTokens`/`outputTokens` 无条件输出（原对象没有该键时会凭空
   * 多出 `0`），`totalTokens` 则按 `input+output+cacheRead` **推算**
   * （真值还含 `cacheWriteTokens`，所以对 991 行非 0 的会话系统性偏小）。
   * 现在四个字段各自按缺失位图判定，`totalTokens` 直接用存的真值。
   */
  const values = {}
  if (!bitGet(columns.inputMissing, row)) values.inputTokens = columns.input[row]
  if (!bitGet(columns.outputMissing, row)) values.outputTokens = columns.output[row]
  if (!bitGet(columns.totalMissing, row)) values.totalTokens = columns.total[row]
  if (!bitGet(columns.cacheReadMissing, row)) values.cacheReadTokens = columns.cacheRead[row]
  if (extras !== undefined) Object.assign(values, extras)
  // 按存下来的键顺序重建：`tools/probe-compact-contract.mjs` 做逐字节 JSON 比较，
  // 键序不同即判不一致。
  const signature = columns.order[row]
  let order
  if (signature === 0) order = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens']
  else if (signature === 1) order = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']
  else order = columns.orderKeys.get(row) ?? Object.keys(values)
  const usage = {}
  for (const key of order) if (values[key] !== undefined) usage[key] = values[key]
  for (const key of Object.keys(values)) if (!Object.hasOwn(usage, key)) usage[key] = values[key]
  return usage
}

/**
 * 有序整数数组上的二分：返回第一个 `>= target` 的下标。
 *
 * 溢出间隔表只有几百~几千条，逐个求和路径上最多命中 1 次，二分足够便宜。
 *
 * @param {Uint32Array} values - 升序整数数组。
 * @param {number} target - 目标值。
 * @returns {number} 下标；不存在时返回 `values.length`。
 */
function lowerBound(values, target) {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (values[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * 空会话的统计。
 *
 * @returns {object} 统计对象。
 */
function emptyStats() {
  return {
    events: 0,
    types: 0,
    columnBytes: 0,
    dictionaryEntries: 0,
    dictionaryBytes: 0,
    droppedStringSlots: 0,
    constantStringSlots: 0,
    contentStringRows: 0,
    /** 因「工具名白名单」保留真值的行数（与构建路径 stats 同形，见 {@link CONTENT_KEEP_BY_TOOL}）。 */
    keptByToolRows: 0,
    rawSlots: 0,
    fullEvents: 0,
    replaceEvents: 0,
    /** 骨架路径里真身没有消息 id 的次数（与构建路径 stats 同形）。 */
    rewriteIdMissing: 0,
  }
}

/**
 * 稀疏索引的常驻估算（每个 `Uint32Array` 的 `byteLength` + Map 条目）。
 *
 * @param {Map<string, Uint32Array>} index - 稀疏索引。
 * @returns {number} 估算字节数。
 */
function measureRareIndex(index) {
  let total = 0
  for (const bucket of index.values()) total += bucket.byteLength + 48
  return total
}

/**
 * `surfaceOp` → 枚举码。
 *
 * @param {unknown} op - 原始 `surfaceOp`。
 * @returns {number} 枚举码。
 */
function opCodeOf(op) {
  if (op === undefined) return OP_NONE
  if (op === 'append') return OP_APPEND
  if (op !== null && typeof op === 'object' && !Array.isArray(op)
    && Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq)
    && op.startSeq >= 0 && op.endSeq >= op.startSeq) {
    return OP_REPLACE
  }
  throw Object.assign(new Error(`SFP-COMPACT-SURFACEOP-INVALID value=${JSON.stringify(op)?.slice(0, 120)}`), //#FSP:2B803
    { code: 'SFP-COMPACT-SURFACEOP-INVALID' })
}

export { StringArenaBuilder }
export default CompactLog
