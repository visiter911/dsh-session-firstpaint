/**
 * 列存紧凑日志的**容器身份**与**写盘判据**（形态 B 的基础设施）。
 *
 * 这个模块只回答四个问题，不碰 `session.log` 的读语义（那在
 * `lib/windowed-log.js` 的 `tryCompact` 里）：
 *
 * 1. 这个对象是不是我们造的列存混合容器？（{@link isCompactLogContainer}）
 * 2. 这个值是不是「稠密事件容器」（数组**或**列存容器）？
 *    —— 宿主/插件里那些 `Array.isArray(...)` 闸必须换成它，
 *    否则 `Array.isArray(proxy) === false` 会让它们**静默跳过**。
 * 3. 某个会话当前有没有列存前缀？前缀到哪个 seq 为止？
 *    （{@link compactWriteHint}，O(1)，**绝不遍历 log**）
 * 4. 写盘要按磁盘回盘时，某个 seq 的来源会话是谁？（克隆安全的 `sourceOf`）
 *
 * ## 为什么判据是「对象同一性 + seq 区间」，而不是「看事件长什么样」
 *
 * 写盘钩子（`dsh-session-persistence:218-222` → `-jsonl:236`）拿到的
 * 永远是 `snapshotJsonValue` 深拷贝：**任何挂在事件上的标记都不过拷贝边界**
 * （`lib/slim-events.js` 的 WeakSet 也一样）。而窗口化骨架还有两个跨克隆
 * 幸存的特征可用：
 *
 *   - 合成 id `skeleton-<seq>`（`hasSyntheticId`）；
 *   - 全局 provenance 表 `provenanceOf(sessionId)`。
 *
 * 列存 Materialize 出来的事件**两样都没有**（`fillContent` 只补占位正文块，
 * 不动 id；它也不经过 `markSkeleton`）。所以写盘守卫如果只沿用旧判据，
 * 列存骨架会被当成合法事件**静默放行** → 空正文写进磁盘 → 重读零报错、
 * 永久损坏（`lib/write-guard.js:8-12`）。
 *
 * 唯一克隆安全的键是 **`seq` + 会话 id**：列存容器只把 `[0, prefixLength)`
 * 这段交出去，而 `seq = log.length` 只增不减（`dsh-session:1553-1556`），
 * 所以「`seq < prefixLength` 的待写事件」必然是列存材料化出来的那份，
 * 绝无可能是本次新追加的事件。这个判据**不猜内容、不看标记**，只问边界。
 *
 * ## 为什么 hint 是 O(1)
 *
 * 旧判据 `liveSkeletonSeqs` 要遍历 `session.log`：列存容器一旦接上，
 * 这次遍历就是对整个前缀的一次**全量物化**，而它发生在**每一次写盘**前
 * （`repairBatch` 无条件先算它）。所以列存会话的 hint 必须是常数时间：
 * 只返回 `prefixLength` 与一个 `sourceOf(seq)` 闭包，不做任何遍历。
 */

/** 列存容器的私有身份表：`container` → 记录（WeakMap，不放 GC）。 */
/**
 * 克隆安全的「这个 seq 在列存里是不是占位正文」判据。
 *
 * 依赖方向是 `compact-view → compact-log`（后者只依赖 `slim-events`，
 * 不反向依赖本文件，无环）。判据只有一份，写在这里调用实现导出的函数，
 * 不在本模块抄第二遍。
 */
import { isPlaceholderSeqOf } from './compact-log.js'

const CONTAINERS = new WeakMap()

/** `Session` 实例 → 记录。 */
const SESSIONS = new WeakMap()

/**
 * `sessionId` → 记录。
 *
 * 主查法仍是 `SESSIONS`（按实例），这张表只在「写盘时只拿得到 id」
 * （`persistBatch(header.id, ...)` 且 `sessions.get(id)` 还没挂上）时兜底。
 * 条目必须在 `session/disposed` / `stop()` 时删掉，否则会像
 * `slim-events` 的 provenance 表那样按会话 id 无限累积。
 */
const BY_ID = new Map()

/**
 * BUG-1：记录被**最终释放**时的外部观察者（见 {@link onCompactRecordReleased}）。
 *
 * 用途：让持有同一 record 的其它模块（windowed-log 的 `compactSessionRecords`）
 * 能一行接上清理，而不需要在 compact-view 里反向 import 它们。
 */
const RELEASE_OBSERVERS = new Set()

/** 低于该条数不建列存（照抄 `lib/windowed-log.js` 的 `MIN_EVENTS` 门槛）。 */
export const COMPACT_MIN_EVENTS = 3000

/** 列存总字节预算默认值（对齐 `memoBudgetMb` 的命名风格，取「十来个大会话」量级）。 */
export const DEFAULT_COMPACT_BUDGET_BYTES = 64 * 1024 * 1024

/** 列存事件 LRU 容量默认值（对齐 `lib/compact-log.js` 的 `DEFAULT_LRU_CAPACITY`）。 */
export const DEFAULT_COMPACT_LRU_CAPACITY = 2000

/**
 * 这个对象是不是列存混合容器？
 *
 * 判据是 **WeakMap 里的对象同一性**，不是鸭子类型：没有 `symbol` 键、
 * 没有 `isCompact` 字段可被伪造，也不会让代理的 `get` trap 多一次
 * 「先问标记」的开销。
 *
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否列存容器。
 */
export function isCompactLogContainer(value) {
  if (value === null || typeof value !== 'object') return false
  return CONTAINERS.has(value)
}

/**
 * 是不是「稠密事件容器」：普通数组，**或**列存混合容器。
 *
 * ## 为什么必须替换掉 `Array.isArray` 闸（缺陷面）
 *
 * 仓库里有四处闸用 `Array.isArray(...)` 判断「这是不是一个事件数组」：
 *
 * | 位置 | 现在做什么 | `Array.isArray(proxy) === false` 的后果 |
 * |---|---|---|
 * | `lib/windowed-log.js` `tryWindow` | 不是数组就不窗口化 | 静默跳过（不抛错） |
 * | `lib/windowed-log.js` `rehydrateSeed` | 不是数组就原样返回 | 静默不回盘 |
 * | `lib/windowed-log.js` `prepare` | 不是数组就不记来源 | 静默不记 provenance |
 * | `lib/surface-body-patch.js` `seedLooksSlim` | 不是数组就当作不瘦 | 静默不补正文 |
 *
 * 四条都**不抛错**，所以漏改不会有任何信号。判据换成「长度是数字 +
 * 每个下标有事件（抽样）+ 可迭代」这种稠密数组似形态。
 *
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否可作为事件容器使用。
 */
export function isDenseEventContainer(value) {
  if (Array.isArray(value)) return true
  if (isCompactLogContainer(value)) return true
  if (value === null || typeof value !== 'object') return false
  // 只认「自己声明了 length 且可迭代」的对象（不猜别的鸭子形状）。
  const length = value.length
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return false
  return typeof value[Symbol.iterator] === 'function'
}

/**
 * 登记一个列存容器（容器造好、`session.log` 换好之后调用）。
 *
 * @param {object} record - 记录（见 `lib/windowed-log.js` 的 `tryCompact`）。
 * @param {object} container - 混合容器代理。
 * @returns {void}
 */
export function registerCompactRecord(record, container) {
  if (record === null || typeof record !== 'object') return
  if (container !== null && typeof container === 'object') CONTAINERS.set(container, record)
  const session = record.session
  if (session !== null && typeof session === 'object') SESSIONS.set(session, record)
  const id = record.sessionId
  if (typeof id === 'string' && id !== '') BY_ID.set(id, record)
}

/**
 * 注销一个记录（会话卸载 / 列存释放 / 插件卸载）。
 *
 * 注意：**不清理** `record.lossyBoundary` 的语义 —— 记录本身没了，
 * 写盘守卫会退回「数组 + 标记」判据。所以注销只允许发生在
 * 「这个会话不会再被写」时（`session/disposed`）或 `stop()`。
 *
 * @param {object} record - 记录。
 * @returns {void}
 */
export function unregisterCompactRecord(record) {
  if (record === null || typeof record !== 'object') return
  const container = record.container
  if (container !== null && typeof container === 'object') CONTAINERS.delete(container)
  const session = record.session
  if (session !== null && typeof session === 'object') SESSIONS.delete(session)
  const id = record.sessionId
  if (typeof id === 'string' && BY_ID.get(id) === record) BY_ID.delete(id)
}

/**
 * 记录被**最终释放**时通知外部（BUG-1 的挂点）。
 *
 * 为什么需要：本模块的 `BY_ID` 能自己删，但 `lib/windowed-log.js` 内部还有一份
 * `compactSessionRecords: Set<record>`（不在本模块作用域）。按约束不能改那个文件，
 * 所以这里留一个**单行可接线**的观察口：
 *
 *     const off = onCompactRecordReleased((record) => compactSessionRecords.delete(record))
 *
 * 不接线也不会漏数据：{@link dropReleasedRecordRefs} 会把 record 上的重量级引用
 * （session / container / store / keepEvents / tailEvents）全部清空，Set 里只剩
 * 一个几十字节的标量壳（坏处只是集合本身按会话数增长，不是容器级常驻）。
 *
 * @param {(record: object) => void} observer - 释放回调（在引用清空前调用）。
 * @returns {() => void} 取消订阅。
 */
export function onCompactRecordReleased(observer) {
  if (typeof observer !== 'function') return () => {}
  RELEASE_OBSERVERS.add(observer)
  return () => { RELEASE_OBSERVERS.delete(observer) }
}

/**
 * 释放一条记录：先 `release()`（windowed-log 提供，清 store / keepEvents / tailEvents），
 * 再通知观察者，最后**清空 record 上的强引用**（BUG-1）。
 *
 * ## 为什么第 3 步不可省
 *
 * `record.release()` 只清 `store` / `keepEvents` / `tailEvents`，**不清**
 * `record.session` 与 `record.container`。只要还有别处持有 record（windowed-log 的
 * `compactSessionRecords`、闭包、探针），`record.session.log`（列存容器）与
 * `record.container` 就把整份容器图钉在内存里。被 dispose 的会话不应再被写，
 * 所以这里把引用一并断开；之后即使有人按 id 拿到死 record，也只会看到
 * `prefixLength`/标量（写盘守卫会退回数组判据，见 `unregisterCompactRecord` 的说明）。
 *
 * @param {object} record - 记录。
 * @returns {void}
 */
function dropReleasedRecordRefs(record) {
  if (record === null || typeof record !== 'object') return
  try {
    record.release?.()
  } catch (error) {
    noteSuppressed('compactview.record-release', error)
  }
  for (const observer of RELEASE_OBSERVERS) {
    try {
      observer(record)
    } catch (error) {
      noteSuppressed('compactview.release-observer', error)
    }
  }
  record.session = undefined
  record.container = undefined
  record.state = undefined
  record.keepEvents = undefined
  record.tailEvents = undefined
  record.fetchBlocks = undefined
  record.store = undefined
}

/**
 * 按会话 id 注销并**最终释放**（`session/disposed` 用；拿不到实例时走这条）。
 *
 * BUG-1：早先只删 `BY_ID` 并调 `record.release()`，但 `record.session` /
 * `record.container` 仍然被其它持有者（`windowed-log.compactSessionRecords`）
 * 钉住 → 每个被打开过再关掉的列存会话都留下整份容器。现在统一走
 * {@link dropReleasedRecordRefs}。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {boolean} 是否真的释放了一条记录（没登记过返回 false）。
 */
export function releaseCompactForId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const record = BY_ID.get(sessionId)
  if (record === undefined) return false
  unregisterCompactRecord(record)
  dropReleasedRecordRefs(record)
  return true
}

/**
 * 按 `Session` 实例注销并最终释放（`session/disposed` 的监听器直接拿得到实例）。
 *
 * 与 {@link releaseCompactForId} 的区别只是查表键（`SESSIONS` 弱表），
 * 适用于 `session?.id` 缺失/为空但仍持有对象的情形；两者都幂等。
 *
 * @param {object} session - Session 实例（可为 undefined/null）。
 * @returns {boolean} 是否真的释放了一条记录。
 */
export function releaseCompactForSession(session) {
  const record = compactRecordOfSession(session)
  if (record === undefined) return false
  unregisterCompactRecord(record)
  dropReleasedRecordRefs(record)
  return true
}

/**
 * 按 `Session` 实例取记录。
 *
 * @param {unknown} session - Session 实例。
 * @returns {object | undefined} 记录。
 */
export function compactRecordOfSession(session) {
  if (session === null || typeof session !== 'object') return undefined
  return SESSIONS.get(session)
}

/**
 * 按会话 id 取记录（只在 `SESSIONS` 查不到时兜底）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {object | undefined} 记录。
 */
export function compactRecordForId(sessionId) {
  if (typeof sessionId !== 'string') return undefined
  return BY_ID.get(sessionId)
}

/**
 * 写盘守卫用的列存判据（**O(1)，不遍历 log**）。
 *
 * 返回 `undefined` 表示「这个会话没有列存前缀」，调用方应退回原有判据
 * （`isSkeletonEvent` / 合成 id / `liveSkeletons`）。
 *
 * 返回对象的字段：
 *  - `prefixLength`：列存前缀长度（`[0, prefixLength)` 是列存材料化区间，
 *    **切换回真数组之后仍然有效**，因为那批事件在内存里依然是有损的）；
 *  - `sourceOf(seq)`：该 seq 在磁盘上的归属会话 id（克隆安全，替代
 *    `provenanceOf` 的逐 seq 大 Map，避免每个大会话多 5~6 MB）；
 *  - `decompact()`：把会话切回真事件数组（幂等，已切换则立即返回）；失败记 `compactview.decompact` 并返回 false；
 *  - `switched`：是否已经切换过（诊断用）。
 *
 * @param {string} sessionId - 写盘 header 上的会话 id。
 * @param {((id: string) => object | undefined) | undefined} sessionOf - 取活动会话。
 * @returns {{ prefixLength: number, sourceOf: (seq: number) => string | undefined, isPlaceholderSeq: (seq: number) => boolean, decompact: () => boolean, switched: boolean } | undefined} 判据。
 */
export function compactWriteHint(sessionId, sessionOf, diag) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let session
  if (typeof sessionOf === 'function') {
    try {
      session = sessionOf(sessionId)
    } catch (error) {
      // ## 判据缺席 = 放行（最危险方向）
      //
      // 取不到活动会话 → 退化到 `compactRecordForId` 兜底；兜底也失败就返回
      // undefined（= 本会话没有列存前缀）。写盘守卫因此整段列存判据缺席 →
      // 列存有损前缀的空正文被静默放行、不可逆落盘。
      // 第 3 个参数是调用方的诊断出口（可缺，缺了也照记本模块 + 全局计数）。
      noteSuppressed('compactview.write-hint-session', error, diag)
      session = undefined
    }
  }
  const record = compactRecordOfSession(session) ?? compactRecordForId(sessionId)
  if (record === undefined) return undefined
  return {
    get prefixLength() { return record.prefixLength ?? 0 },
    get switched() { return record.switched === true },
    sourceOf: (seq) => sourceOfSeq(record, seq),
    /**
     * 这个 seq 在列存里是不是**占位正文**（克隆安全）。
     *
     * ## 为什么必须按 `sessionId` 重新查，而不是闭包捕获 `record`
     *
     * 宿主写盘前会 `snapshotJsonValue(events)` **克隆整批事件**，
     * 挂在事件对象上的标记（含非枚举的 `placeholderBody`）过不了克隆边界。
     * 唯一克隆安全的键是 **`(sessionId, seq)`**：`seq` 从批次拿、`sessionId`
     * 从 header 拿，都不依赖对象身份。
     *
     * 所以这里每次调用都**按 id 重查一次记录**（`BY_ID` 是 O(1) Map），
     * 捕获的 `record` 只作为 id 表被清理后的兜底。查询**不复制集合**
     * （大前缀复制成数组会炸内存），只暴露这个查询函数。
     *
     * @param {number} seq - 事件 seq。
     * @returns {boolean} 是否占位；未接管 / 非列存 / seq 越界一律 `false`，不抛。
     */
    isPlaceholderSeq: (seq) => {
      const current = typeof sessionId === 'string' ? (compactRecordForId(sessionId) ?? record) : record
      // 用户 P0：`decompact()` 之后 `record.store=undefined、switched=true`，store 已主动释放。
      // 若仍走 isPlaceholderSeqOf 的 fail-closed，会把**任意 seq** 判成占位 → 写守卫拒掉所有追加。
      // 切换后前缀事件已经是真数组（真占位由事件上的 `placeholderBody` 标记识别），seq 级查询返回 false。
      if (current.switched === true) return false
      return isPlaceholderSeqOf(current.store, seq, current.prefixLength, false)
    },
    decompact: () => {
      // 用户 bug：`record.decompact?.()` 在方法不存在时是空调用，仍 return true（假阳性）。
      // 区分「不存在 / 失败 / 成功」：不存在与失败都返回 false 并留码/计数。
      if (record === null || typeof record !== 'object' || typeof record.decompact !== 'function') {
        noteSuppressed('compactview.decompact-missing', compactViewError(
          COMPACT_VIEW_CODE.NO_DECOMPACT, 'compact-view.js:decompact',
          { id: typeof sessionId === 'string' ? sessionId : undefined },
        ), diag)
        return false
      }
      try {
        const result = record.decompact()
        if (result === false) {
          // 方法自己报告失败（例如容器已 release / 无法切换）→ 不得伪装成功。
          noteSuppressed('compactview.decompact-refused', compactViewError(
            COMPACT_VIEW_CODE.NO_DECOMPACT, 'compact-view.js:decompact',
            { id: typeof sessionId === 'string' ? sessionId : undefined },
          ), diag)
          return false
        }
        return true
      } catch (error) {
        // 切换失败=后续仍可能读到有损前缀 → 留唯一码 + 计数，返回 false 让调用方显式降级。
        noteSuppressed('compactview.decompact', error, diag)
        return false
      }
    },
  }
}

/**
 * `compact-view.js` 的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * 与 `compact-container.js` 的 `SFP-COMPACT-*`、`compact-log.js` 的
 * `SFP-COMPACTLOG-*` 前缀互不重叠。
 *
 * @type {Readonly<Record<string, string>>}
 */
const COMPACT_VIEW_CODE = Object.freeze({
  /**
   * 列存记录缺 `inheritedCount`（不是数字），无法判定某个 seq 的磁盘归属。
   *
   * 改前这里缺省成 `0`，含义是「没有继承前缀」→ fork 子会话的继承段会被
   * **静默记到子会话名下**（归错会话就是坏归属）。缺值必须显式失败。
   */
  NO_INHERITED_COUNT: 'SFP-COMPACTVIEW-NO-INHERIT',
  /** 记录没有 `decompact` 方法 → 无法实际切换，`decompact()` 必须返回 false。 */
  NO_DECOMPACT: 'SFP-COMPACTVIEW-NO-DECOMPACT',
})

/**
 * 造 `compact-view.js` 的错误。
 *
 * 文案固定字段顺序（与 `compact-container.js` 的 `compactError` 同款）：
 *
 *     session-firstpaint: code=<CODE> id=<id|-> seq=<seq|-> at=<文件:函数名>
 *
 * @param {string} code - {@link COMPACT_VIEW_CODE} 里的原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {object} [detail] - 细节。
 * @param {string | undefined} [detail.id] - 会话 id（拿不到就省略）。
 * @param {number | undefined} [detail.seq] - 相关 seq。
 * @param {string | undefined} [detail.note] - 补充说明（固定文案）。
 * @returns {Error} 带 `code` 的错误。
 */
function compactViewError(code, at, { id, seq, note } = {}) {
  const fields = [`code=${code}`, `id=${id === undefined ? '-' : String(id)}`]
  fields.push(`seq=${seq === undefined ? '-' : String(seq)}`)
  fields.push(`at=${at}`)
  const error = new Error(`session-firstpaint: ${fields.join(' ')}${note === undefined ? '' : ` ${note}`}`)
  error.code = code
  return error
}

/**
 * 某个 seq 的磁盘归属会话。
 *
 * 与 `lib/windowed-log.js` 的 `sourceIdOfSeq` 同语义，但**不建整张 Map**：
 * fork 子会话的继承段按 `inheritedSources`（prepare 回盘时确知的来源）查，
 * 其余一律归本会话（冷读时本会话文件里就有全部事件）。
 *
 * @param {object} record - 列存记录。
 * @param {number} seq - 事件 seq。
 * @returns {string | undefined} 会话 id。
 * @throws 当 `record.inheritedCount` 不是数字时（缺值即抛，见 {@link COMPACT_VIEW_CODE.NO_INHERITED_COUNT}）。
 */
function sourceOfSeq(record, seq) {
  const ownId = typeof record.sessionId === 'string' ? record.sessionId : undefined
  if (typeof seq !== 'number') return ownId
  // 缺值即抛：`inheritedCount` 缺失时无法判定 seq 归属。
  // 改前 `?? 0` 会把「不知道」说成「没有继承前缀」，于是 fork 子会话的
  // 继承段被静默归到子会话名下 —— 归错会话是坏数据，必须响亮失败。
  if (typeof record.inheritedCount !== 'number') {
    throw compactViewError(COMPACT_VIEW_CODE.NO_INHERITED_COUNT, 'compact-view.js:sourceOfSeq', { //#FSP:04EE6
      id: typeof record.sessionId === 'string' ? record.sessionId : undefined,
      seq,
    })
  }
  const inherited = record.inheritedCount
  if (inherited <= 0 || seq >= inherited) return ownId
  const sources = record.inheritedSources
  if (sources !== undefined && typeof sources.get === 'function') {
    const hit = sources.get(seq)
    if (typeof hit === 'string' && hit !== '') return hit
  }
  return ownId
}

/** 当前登记的记录数（诊断/探针用）。 */
export function compactRecordCount() {
  return BY_ID.size
}

// ==================== 被吞异常的显式记录（SFP-CATCH-SUPPRESSED） ====================
//
// ## 为什么必须有
//
// `compactWriteHint` 的判据是「按 id 取活动 Session → 拿到列存记录 →
// `prefixLength` / `sourceOf` / `decompact()`」。取 Session 那一步抛错时旧写法
// `catch { session = undefined }` 让它**退化到按 id 兜底**（`compactRecordForId`），
// 兜底再失败就返回 `undefined` = 「本会话没有列存前缀」→ 写盘守卫整段列存判据
// **缺席** → 列存有损前缀事件（空正文）原样落盘，不可逆。
//
// 行格式与 `lib/profile.js` 的 `noteSuppressed` 一致：
//
//     SFP-CATCH-SUPPRESSED code=<模块>.<语义> total=<本模块该码次数> global=<全仓次数> detail=<msg>
//
// ## 诊断出口是**可选**的
//
// 本模块不持 diag（纯逻辑模块）。调用方有诊断出口就传第 3 个参数
// （`write-guard.js` 传自己的 `diag`），没有（如 `windowed-log.js` 的既有调用）
// 就只计数：本模块 `CATCH_SUPPRESSED` + 全局共享表都照记，探针可通过
// `catchSuppressedStats()` / `suppressedErrorStats()` 读到 —— **不会**因为
// 没有 diag 就变成无记录。
const CATCH_SUPPRESSED = new Map()
const SFP_SUPPRESSED_KEY = Symbol.for('dsh.sessionFirstpaint.suppressedErrors')

/** 记录通道自身失败次数（全局表写不动）——可见计数，不是静默。 */
let catchRecordFailures = 0

/** 取（或懒建）全仓共享的被吞错误计数表。 */
function suppressedTable() {
  let table = globalThis[SFP_SUPPRESSED_KEY]
  if (table === undefined || table === null || typeof table !== 'object') {
    table = Object.create(null)
    Object.defineProperty(globalThis, SFP_SUPPRESSED_KEY, {
      value: table,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  }
  return table
}

/**
 * 记录一次被吞的异常（只留痕，不改变业务控制流）。
 *
 * @param {string} code - 唯一码 `<模块>.<语义>`。
 * @param {unknown} error - 被吞的异常。
 * @param {((line: string) => void) | undefined} [emit] - 调用方的诊断出口（可缺）。
 * @returns {void}
 */
function noteSuppressed(code, error, emit) {
  const total = (CATCH_SUPPRESSED.get(code) ?? 0) + 1
  CATCH_SUPPRESSED.set(code, total)
  let global = 0
  try {
    const table = suppressedTable()
    table[code] = (table[code] ?? 0) + 1
    global = table[code]
  } catch {
    // 全局表写不动（globalThis 被锁）：本模块计数已记上，`catchRecordFailures` 可见。
    catchRecordFailures += 1
  }
  if (typeof emit !== 'function') return
  if (total !== 1 && total % 100 !== 0) return
  const detail = String(error?.message ?? error).slice(0, 160)
  try {
    emit(`SFP-CATCH-SUPPRESSED code=${code} total=${total} global=${global} detail=${detail}`)
  } catch {
    // 诊断出口本身抛错：行计数已在 `CATCH_SUPPRESSED`，失败进 `catchRecordFailures`。
    catchRecordFailures += 1
  }
}

/**
 * 本模块被吞异常计数快照（探针 / 汇总行用）。
 *
 * @returns {{ total: number, failures: number, codes: Record<string, number> }} 快照。
 */
export function catchSuppressedStats() {
  let total = 0
  for (const count of CATCH_SUPPRESSED.values()) total += count
  return { total, failures: catchRecordFailures, codes: Object.fromEntries(CATCH_SUPPRESSED) }
}
