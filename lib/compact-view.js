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
 * 按会话 id 注销（`session/disposed` 用；拿不到实例时走这条）。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {void}
 */
export function releaseCompactForId(sessionId) {
  if (typeof sessionId !== 'string') return
  const record = BY_ID.get(sessionId)
  if (record === undefined) return
  unregisterCompactRecord(record)
  try {
    record.release?.()
  } catch {
    /* 释放失败不影响卸载 */
  }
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
 *  - `decompact()`：把会话切回真事件数组（幂等，已切换则立即返回）；
 *  - `switched`：是否已经切换过（诊断用）。
 *
 * @param {string} sessionId - 写盘 header 上的会话 id。
 * @param {((id: string) => object | undefined) | undefined} sessionOf - 取活动会话。
 * @returns {{ prefixLength: number, sourceOf: (seq: number) => string | undefined, decompact: () => void, switched: boolean } | undefined} 判据。
 */
export function compactWriteHint(sessionId, sessionOf) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let session
  if (typeof sessionOf === 'function') {
    try {
      session = sessionOf(sessionId)
    } catch {
      session = undefined
    }
  }
  const record = compactRecordOfSession(session) ?? compactRecordForId(sessionId)
  if (record === undefined) return undefined
  return {
    get prefixLength() { return record.prefixLength ?? 0 },
    get switched() { return record.switched === true },
    sourceOf: (seq) => sourceOfSeq(record, seq),
    decompact: () => {
      try {
        record.decompact?.()
      } catch {
        /* 切换失败：调用方仍会走磁盘回盘判据，不静默降级 */
      }
    },
  }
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
 */
function sourceOfSeq(record, seq) {
  const ownId = typeof record.sessionId === 'string' ? record.sessionId : undefined
  if (typeof seq !== 'number') return ownId
  const inherited = typeof record.inheritedCount === 'number' ? record.inheritedCount : 0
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
