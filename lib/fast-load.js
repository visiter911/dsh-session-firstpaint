/**
 * 消除 `SessionCorpus.load()` 的全量深拷贝（live 与 cold 两条路径都接管）。
 *
 * ## 为什么
 *
 * 采样实测（一次性采样，stopCost 仅 102 ms，数据可信）：
 *   structuredClone 25.3 s / 100 s 窗口 —— 是第二大项 GC(9.5 s) 的 2.7 倍。
 *   最大调用者是 `snapshotSessionEvent`（`dsh-session`，3893 ms）。
 *
 * `load()` 的原实现两条路径都在做无意义克隆：
 *
 *   live 路径   →  snapshotLive(session)
 *                  events: snapshotEvents().map(e => structuredClone(e))
 *   冷路径      →  loaded.events.map(e => structuredClone(e))
 *
 * **原始事件本来就是不可变的**：
 *   - 落盘读取 `freezeStoredEvents()` 会 deepFreeze 每个事件，
 *     并把 eventState 标成 `shared-frozen`；
 *   - 实时追加 `createAppendEvent()` 也 deepFreeze 整个事件图；
 *   - `Session` 构造对 seed 同样 deepFreeze；
 *   - header 经 `validateSessionHeader()` 的 `deepFreeze(record)`。
 *
 * 所以对已经深冻结的值再 `structuredClone` 只是复制不可变数据。本模块对两条
 * 路径都逐事件判断：冻结的共享引用，未冻结的才克隆（未冻结的是
 * `interruptedTurnClosers()` 补的合成 closer，通常只有 1~2 个）。
 *
 * ## 冷路径接管的前提（必须同时成立，否则退回原实现）
 *
 * 冷路径自己 `persistence.open()` 只有在**命中缓存**时才是免费的。两项机制保证这点：
 *
 *   1. `lib/load-flight.js`（index.js:1101）—— 同一会话的并发解码合并成一次，
 *      后续调用者等待同一次 decode，不再各自解码；
 *   2. `lib/memo-budget.js`（index.js:1003）—— 把 `memoizeStoredLog` 的淘汰
 *      策略换成「字节预算 + 条数上限 64 + 空闲过期」，刚解好的结果会留在
 *      memo 里，冷路径的 `open/read` 通常命中缓存，不付解码钱；
 *   3. 宿主 `interruptedTurnClosers` 必须可解析 —— 本模块**不再自带解析器**，
 *      统一复用 `lib/utils.js` 的 `resolveDshSession()`（兼容 Electron asar、
 *      全局 npm `dsh web`、`DSH_HOME/profiles` 与自定义安装目录）。解析不到
 *      就抛 `closers-unavailable` 退回原实现：宁可走慢路径，也不能静默把
 *      未关闭 turn 的合成 `step/end` / `turn/end` 丢掉。
 *
 * 前提不成立时（例如 `coldLogMemo` 回到 2 条上限），冷路径接管会变成净亏：
 * 实测过克隆节省 ~1369 ms 却被 2918~8845 ms 的重复解码吃掉（同一会话 6 秒内
 * `PROFILE-OPEN` 三次），启动时 8 次 open 失败。**改动那两个模块前先回到这里。**
 *
 * ## 安全性
 *
 *   - 只替换 `SessionCorpus.load`，不改事件内容，不删任何缓存；
 *   - 冷路径自带校验与 fallback（`FASTLOAD-COLD-fallback`），失败即用原实现；
 *   - 卸载即还原。
 */

import { resolveDshSession } from './utils.js'
import { isLazyEventsView, isMemoryBackedEventsView, makeLazyEventsView } from './seq-view.js'
import { isSkeletonEvent } from './slim-events.js'
import { isShellMarked } from './packed-shell.js'
import { materializeDataShellRange, validateDataEvents } from './windowed-log.js'
import { dropMemoEntryForContract } from './memo-budget.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.fastload')

/** 只读计数入口（`SessionCorpus.prototype[<symbol>]()`）。 */
export const FASTLOAD_STATS_KEY = Symbol.for('dsh.sessionFirstpaint.fastload.stats')

/**
 * 在对象原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 判断一个值是否已被深冻结（header 这种小对象用，全量遍历代价可忽略）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 整张图是否都冻结。
 */
function isDeeplyFrozen(value) {
  const pending = [value]
  const seen = new Set()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (!Object.isFrozen(node)) return false
    for (const key of Object.keys(node)) pending.push(node[key])
  }
  return true
}

/**
 * 判断事件数组是否**逐条冻结**（共享安全）。
 * 只扫一层、不建数组；未冻结条目才需要 structuredClone。
 * @param {readonly unknown[]} events - 事件数组。
 * @returns {boolean} 全部为冻结值时为 true。
 */
function allEventsFrozen(events) {
  for (const event of events) {
    if (event !== null && typeof event === 'object' && !Object.isFrozen(event)) return false
  }
  return true
}
/** closer 尾窗上限（保守）：反向扫最多 512 条。 */
const CLOSER_TAIL_CAP = 512

/**
 * 计算 `interruptedTurnClosers` 所需的**尾部窗口** K（tail 消费者不再整段）。
 *
 * 从尾部反向扫 `turn/end` / `turn/start`，**反向遇到的第一个 turn 边界**就够：
 *   - 是 `turn/end` ⇒ 最近 turn 已闭合，closers 只需看到这条；
 *   - 是 `turn/start` ⇒ 其后没有 `turn/end`（否则先命中它），即未闭合起点，K = 起点到末尾；
 *   - 扫满 {@link CLOSER_TAIL_CAP} 内无任何 turn 边界 ⇒ 保守返回 cap（宁多勿少）。
 * 只读 `type`，不建数组、不复制事件。
 * @param {readonly object[]} events - 冷路径读到的事件数组。
 * @returns {number} 尾部窗口 K（0..min(length, CLOSER_TAIL_CAP)）。
 */
function closerTailWindow(events) {
  const length = events.length
  if (length === 0) return 0
  const cap = Math.min(length, CLOSER_TAIL_CAP)
  for (let offset = 1; offset <= cap; offset += 1) {
    const event = events[length - offset]
    const type = typeof event?.type === 'string' ? event.type : ''
    if (type === 'turn/end' || type === 'turn/start') return offset
  }
  return cap
}
/**
 * 回滚（2026-12-14）：这里原本是 `makeLoadCallerProbe` —— **每次冷加载**抓一次
 * `Error().stack` 并逐帧匹配 `node_modules/…/dsh-*`，只用于「谁在调 load」的归因。
 * 0.3.0 真机已证明签名白名单不可达（`withSession` 全仓不存在；V8 帧文本不含参数 ⇒ anchor
 * 永不命中），抓栈只有开销、零收益，整段已删除。
 *
 * 保留**同名零开销导出**只因为 `index.js` 仍 `import { makeLoadCallerProbe }` 并作为
 * `loadCaller` 传入；`installFastLoad` 已不再接收/使用它。返回的函数不抓栈、不做判定。
 * @returns {() => undefined} 占位 loadCaller。
 */
export function makeLoadCallerProbe() {
  return () => undefined
}
/**
 * 安装共享式 `load()`。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {object} options.persistence - `ctx.sessionPersistence`，冷路径要自己 open/read。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installFastLoad({ sessionQuery, persistence, diag }) {
  // `SessionCorpus` 挂在 `_corpus` 上（普通字段，非 #private），可直接取得原型。
  const corpus = sessionQuery?._corpus
  const proto = prototypeWith(corpus, 'load')
  if (proto === undefined) {
    diag('FASTLOAD-SKIP SessionCorpus.load-not-found') //#FSP:01E6E
    return () => {}
  }

  const previous = proto[PATCHED]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.load
  // 冷路径重新接管（共享冻结事件），需要 closers 补齐未关闭的轮。

  // 成功安装必须留证：没有这一行，升级后「补丁静默失效」会看起来和正常一样。
  diag(`FASTLOAD-ARMED SessionCorpus.load (live+cold, share-frozen-events)`) //#FSP:0206F

  /** 统计：live 命中次数与逐事件共享/克隆量。 */
  const stats = {
    liveHit: 0,
    coldHit: 0,
    /** `coldLogMemo` 命中并直接复用的次数（零解码、零 IO）。 */
    memoHits: 0,
    /** `coldLogMemo` 未命中/不可用的次数，以及按原因拆分的拒绝次数。 */
    memoMiss: 0,
    memoRejectedRevision: 0,
    memoRejectedState: 0,
    memoRejectedTrimmed: 0,
    /** B：冷 memo 里的 D1 视图条目按“全量契约出口”丢弃并与宿主一次完整解码的次数。 */
    memoViewDroppedForContract: 0,
    /** live 快照是惰性视图且**直接复用/覆盖视图**（不再建 length 数组）的次数。 */
    viewReuseShared: 0,
    /** A：live 优先用宿主 `session.data.events` 且**直接共享**（零 get/零分配）的次数。 */
    liveDataHostArray: 0,
    /** A：live 的 data.events 含未冻结条目 → 只读覆盖视图的次数。 */
    liveDataOverlay: 0,
    /** A：live 没有可用 `data.events`（或非数组）→ 回退 snapshotEvents 的次数。 */
    liveDataFallbacks: 0,
    /** A：data 已被 windowed-log 壳化 → 走 data.snapshotEvents 惰性读面的次数。 */
    liveDataShellViews: 0,
    /** A：data shell 通过批量 materializeDataShellRange 拿到真身数组的次数。 */
    liveDataShellMaterialized: 0,
    /** A：data shell 批量真身失败、回退惰性视图的次数。 */
    liveDataShellMaterializeFailures: 0,
    /** A：data.events 长度/seq 对不齐，或统一校验 `validateDataEvents` 判壳 → 拒绝 data 路径的次数。 */
    liveDataShellRejects: 0,
    /** A：最近一次统一校验失败原因（`validateDataEvents().failure.reason`）。 */
    liveDataShellReason: '',
    /** A：统一校验失败原因计数（固定分类码，数量有界）。 */
    liveDataShellRejectReasons: Object.create(null),
    /**
     * 零解码 load 计数。`headerOnly` 出口已整体回滚（0.3.0 上不可达、纯开销）：
     * 恒为 0，字段保留只为汇总行/探针口径兼容。
     */
    statOnly: 0,
    sharedEvents: 0,
    clonedEvents: 0,
    /** memo 命中时**原样复用**宿主事件数组（零拷贝、不建数组）的次数。 */
    memoReuseViews: 0,
    /** 没有为整份 log 新建数组的次数（live 快照 / memo / 冷路径复用）。 */
    nofullCopies: 0,
    /** closers 非空、必须物化真数组的次数（宿主契约边界；应极少）。 */
    closerAppendArrays: 0,
    /** live 快照是惰性视图、按消费者要求物化引用数组的次数。 */
    viewRefArrays: 0,
    /** closer 尾窗调用次数（每次冷路径 closers 判定）。 */
    closersTailWindows: 0,
    /** closer 尾窗的最大 K（≤ CLOSER_TAIL_CAP）。 */
    closersTailMax: 0,
  }
  /**
   * 冷路径按原实现放行的次数。
   *
   * 这里不是「退回」而只是「不接管」——保留计数，
   * 便于确认冷路径确实没被本模块碰过。
   */
  let coldPassThrough = 0
  /**
   * 冷路径里因「`coldLogMemo` 里是**裁剪过**的条目」而先丢弃它、让宿主重新完整解码的次数。
   *
   * 2026-12-13（R5）：宿主 `open('read')` = `requireStoredLog`，而裁剪只发生在
   * `lib/windowed-log.js` 的 `trimColdMemo`（把 `assistant/attempt.stream` 等载荷清空）。
   * 宿主自己没有「导出/查询不许拿裁剪版」的门 —— 那道门在 `lib/profile.js` 的
   * `timedRequire` / `timedDeep` 里（`dropTrimmedMemo`），而 `corpus.load` 走的是
   * **`open('read')`**，不经过 `requireStoredLog` 的包装。于是本模块会拿到裁剪版事件、
   * 再往上追加 `interruptedTurnClosers`，把「裁剪 + 合成 closer」当成真身交出去。
   *
   * 处置：**先删掉该 memo 条目**（与 `dropTrimmedMemo` 逐字同款判据：只认
   * `entry.trimmed === true`），宿主的下一层 `requireStoredLog` 就会重新完整解码。
   * 删不了（memo 不可读 / 条目形态不对）⇒ 抛错退回原实现，绝不拿裁剪版继续。
   */
  let trimmedMemoDrops = 0
  /**
   * 从宿主 persistence 上取 `coldLogMemo`（普通数据字段，不是 #private）。
   * @param {object} persistence - 宿主 persistence 实例。
   * @returns {Map | undefined} 可用的 memo；宿主换过实现时为 undefined。
   */
  function coldLogMemoOf(persistence) {
    const memo = persistence?.coldLogMemo
    return memo !== null && typeof memo === 'object' && typeof memo.get === 'function' ? memo : undefined
  }
  /**
   * `dropTrimmedMemo` 的同款判据（`lib/profile.js:1381-1391`）：命中裁剪条目就删。
   *
   * 读 memo 抛错**必须上抛**（宿主状态坏了 ≠ 没裁剪），由调用方退回原实现。
   * @param {object} persistence - 宿主 persistence 实例。
   * @param {string} id - 会话 id。
   * @returns {boolean} 是否删掉了一条裁剪过的条目。
   */
  function dropTrimmedMemoFor(persistence, id) {
    const memo = coldLogMemoOf(persistence)
    if (memo === undefined) return false
    const entry = memo.get(id)
    if (entry === null || typeof entry !== 'object' || entry.trimmed !== true) return false
    memo.delete(id)
    trimmedMemoDrops += 1
    diag(`FASTLOAD-TRIMMED-MEMO-DROP id=${String(id).slice(0, 16)}`) //#FSP:0355C
    return true
  }

  /**
   * 冷路径「退回原实现 / 不省这一步」的**唯一原因码**（R10，2026-12-13）。
   *
   * 早先所有回退都折成一句 `FASTLOAD-COLD-fallback <id> <Error>`：没有稳定原因码，
   * 既不能 grep 也不能进汇总行，`cause` 还被压成一行字符串。现在每条可预期失败都带
   * `FASTLOAD-FALLBACK-<REASON>`，外部异常保留宿主 `code`（`EXTERNAL-<CODE>`）
   * 并由 `cause` 携带原错误。
   */
  const FALLBACK_PREFIX = 'FASTLOAD-FALLBACK-'

  /**
   * 造一个带唯一码的回退错误。
   * @param {string} reason - 原因（大写下划线）。
   * @param {string} detail - 细节（进 message）。
   * @param {unknown} [cause] - 原始错误。
   * @returns {Error} 带 `code` / `cause` 的错误。
   */
  function fallbackError(reason, detail, cause) {
    const error = new Error(`fastload fallback: ${detail}`)
    error.code = `${FALLBACK_PREFIX}${reason}`
    if (cause !== undefined) error.cause = cause
    return error
  }

  /**
   * 失败归因：本模块自造的错误直接取 `code`；宿主/运行时错误把它的 code 带进
   * `EXTERNAL-<CODE>`（没有 code 时 `EXTERNAL-UNKNOWN`），信息不丢。
   * @param {unknown} error - 捕获到的错误。
   * @returns {string} 唯一原因码。
   */
  function fallbackReasonOf(error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code.startsWith(FALLBACK_PREFIX)) return code
    if (code !== '') return `${FALLBACK_PREFIX}EXTERNAL-${code.replace(/[^A-Za-z0-9_-]/gu, '_')}`
    return `${FALLBACK_PREFIX}EXTERNAL-UNKNOWN`
  }

  /** 本窗口内各回退原因的次数（进汇总行，随窗口清零）。 */
  const fallbackCounts = new Map()
  /** 最近一次回退的原因码（汇总行 `fallbackReason=`）。 */
  let lastFallbackReason

  /**
   * 汇总行用的短码列表：`STAT-MISMATCH:2,EXTERNAL-ENOENT:1`；本窗口无回退时 `none`。
   * @returns {string} 聚合串。
   */
  function fallbackCodeSummary() {
    if (fallbackCounts.size === 0) return 'none'
    return [...fallbackCounts]
      .map(([code, count]) => `${code.slice(FALLBACK_PREFIX.length)}:${count}`)
      .join(',')
  }


  /** 完整路径 header 对拍的字段表（`delegationDepth` 缺省 0）。 */
  const HEADER_COMPARE_FIELDS = ['id', 'version', 'createdAt', 'cwd', 'parentSession', 'isSeeded', 'delegationDepth']

  /**
   * 两个 header 的逐字段差异（R10：`header-conflict` 必须带**是哪几个字段**）。
   * @param {object | undefined} left - stat 侧 header。
   * @param {object | undefined} right - open 侧 header。
   * @returns {string[]} 不一致的字段名；完全一致时为空数组。
   */
  function headerDiffs(left, right) {
    if (left === null || typeof left !== 'object' || right === null || typeof right !== 'object') return ['header-missing']
    return HEADER_COMPARE_FIELDS.filter((field) => {
      const a = field === 'delegationDepth' ? (left[field] ?? 0) : left[field]
      const b = field === 'delegationDepth' ? (right[field] ?? 0) : right[field]
      return a !== b
    })
  }


  /** 最近一次 memo 复用的返回值（为 `undefined` 表示未复用）。 */
  let lastMemoReuse

  /**
   * 先查宿主 `coldLogMemo`：命中且可用就**原样复用**，不发 `open`、不解码。
   *
   * 判据逐字照抄宿主 `readStoredLog`（`dsh-session-persistence-jsonl/lib/index.js:2836-2842`）：
   *   `memoized.status === 'current' && memoized.revision === <stat 的 revision>`。
   * 另外必须 `eventState === 'shared-frozen'`（宿主 `decodeStoredLog` 的产物）；
   * 其它状态（壳 / 可扩展 / 裁剪条目）一律不复用，交给完整 `open` 读取。
   *
   * **不写 memo**：本模块只读不写，宿主的下一次 `open` 仍按它自己的规则决定。
   *
   * @param {object} persistence - 宿主 persistence 实例。
   * @param {string} sessionId - 会话 id。
   * @param {object} stat - 本次 `persistence.stat()` 结果（revision 的来源）。
   * @param {{signal?: AbortSignal} | undefined} options - 取消信号。
   * @returns {boolean} 是否复用成功（结果压在 `lastMemoReuse`）。
   */
  function reuseColdMemo(persistence, sessionId, stat, options) {
    lastMemoReuse = undefined
    options?.signal?.throwIfAborted()
    const memo = coldLogMemoOf(persistence)
    if (memo === undefined) {
      stats.memoMiss += 1
      return false
    }
    const entry = memo.get(sessionId)
    if (entry === null || typeof entry !== 'object') {
      stats.memoMiss += 1
      return false
    }
    // R5：裁剪条目不是真身（`trimmed === true` 由 `lib/windowed-log.js` 的 trimColdMemo 打）。
    if (entry.trimmed === true) {
      stats.memoMiss += 1
      stats.memoRejectedTrimmed += 1
      return false
    }
    if (entry.status !== 'current' || entry.revision !== stat.revision) {
      stats.memoMiss += 1
      stats.memoRejectedRevision += 1
      return false
    }
    // ## D1 正判据：数组 或 **惰性视图**（不再用 `!Array.isArray` 把 D1 条目一律当坏）
    const memoEvents = entry.events
    const memoIsView = isLazyEventsView(memoEvents)
    if (entry.eventState !== 'shared-frozen' || (!Array.isArray(memoEvents) && !memoIsView)) {
      stats.memoMiss += 1
      stats.memoRejectedState += 1
      return false
    }
    // ## B：D1 视图条目 = **全量契约出口**，不是“拒收”
    //
    // `corpus.load` 的唯一消费者 `query-fast.readSession` 要求完整事件体数组（宿主
    // `SessionLogSnapshot.events`）。D1 视图只能逐 index `get`（前缀=单点 rangeRead，LRU 64），
    // 全量遍历会退化成 O(prefix) 次单读；`memo-budget.js:810-849` 自己对 `requireStoredLog`
    // 这类全量出口也是先丢弃视图再完整解码。这里按**同一契约语义**删除该 memo 条目
    //（释放视图、避免继续占 memo 预算），随后由下面唯一的 `persistence.open('read')`
    // 做一次顺序完整解码——这是全量契约的最佳下界，不是“重读循环”。
    if (memoIsView) {
      // #4：删除必须同步 memo-budget 账本（等价 `delete + reconcile`）；
      // 未安装 helper（或宿主换实现）时退化为本文件直接 delete。
      const droppedByHelper = dropMemoEntryForContract(persistence, sessionId)
      if (droppedByHelper !== true) memo.delete(sessionId)
      if (stats.memoViewDroppedForContract === 0) {
        diag(`FASTLOAD-MEMO-VIEW-CONTRACT id=${String(sessionId).slice(0, 16)} events=${memoEvents.length}` //#FSP:0A2F
          + ' action=drop-view+single-open at=lib/fast-load.js:reuseColdMemo') //#FSP:04F4A
      }
      stats.memoMiss += 1
      stats.memoViewDroppedForContract += 1
      return false
    }
    // 刷新 memo 的 LRU 位置（与宿主 `readStoredLog` 命中时同款：delete + set）。
    memo.delete(sessionId)
    memo.set(sessionId, entry)
    // 红线 1：**不复制整份**。`shared-frozen` 条目本应逐条冻结 → 原样复用宿主数组
    // （零拷贝、零新数组）；一旦混入未冻结条目，就地改写会污染共享 memo，宁可退回
    // 完整 open 重建，也绝不为此新建等长数组。
    if (!allEventsFrozen(memoEvents)) {
      stats.memoMiss += 1
      stats.memoRejectedState += 1
      return false
    }
    // `inheritedEventCount` 用 memo 自己的（宿主 decode 时落下的）。
    stats.memoHits += 1
    stats.memoReuseViews += 1
    stats.nofullCopies += 1
    stats.sharedEvents += memoEvents.length
    lastMemoReuse = {
      header: structuredClone(stat.header),
      inheritedEventCount: entry.inheritedEventCount,
      events: memoEvents,
    }
    return true
  }
  /** P0-3：windowed-log 在自己 data 上打的全局 symbol 标记（不 import 宿主，热重载稳定）。 */
  const PACKED_DATA_SHELL = Symbol.for('dsh.sessionFirstpaint.packedDataShell')
  const WINDOW_DATA_SHELL = Symbol.for('dsh.sessionFirstpaint.windowDataShell')
  /** fast-load 标记：该惰性视图来自 data 壳的 `snapshotEvents(0,total)` 读面（非 D1 磁盘视图）。 */
  const DATA_SHELL_READ = Symbol.for('dsh.sessionFirstpaint.dataShellReadView')

  /** 判断 data 是否已被 windowed-log 壳化（symbol 优先，其次抽样骨架/壳标记）。 */
  function dataLooksLikeShell(data, events) {
    if (data === null || typeof data !== 'object') return false
    if (data[PACKED_DATA_SHELL] === true || data[WINDOW_DATA_SHELL] === true) return true
    if (!Array.isArray(events) || events.length === 0) return false
    const total = events.length
    const step = Math.max(1, Math.floor(total / 8))
    for (let k = 0; k < 8; k += 1) {
      const event = events[Math.min(total - 1, k * step)]
      if (event !== null && typeof event === 'object' && (isSkeletonEvent(event) || isShellMarked(event))) return true
    }
    return false
  }

  async function load(sessionId, signal) {
    signal?.throwIfAborted()

    const live = this._ctx?.sessions?.get(sessionId)

    if (live !== undefined) {
      // ## A（2026-12-15）：0.3.0 活 Session 的 `session.data.events` 保留**全量真身**
      // （packed/窗口化只换 `session.log`；`snapshotEvents` 也将委托 data）。
      // 但 data 可能是 fast-restore 骨架 seed / 混入壳：复用 windowed-log 的**统一完整校验**
      // `validateDataEvents`（含 min/shell-mark/time-invalid 等旧弱判据抓不到的硬壳），
      // 不在本文件维护第二套口径。失败 → 不共享/不覆盖，回退 snapshotEvents 并记原因。
      let dataObject
      let hostEvents
      try {
        dataObject = live.data
        hostEvents = dataObject !== null && typeof dataObject === 'object' ? dataObject.events : undefined
      } catch {
        hostEvents = undefined
      }
      // ## P0-3 / data shell：data.events 仍是 Array，但元素是壳（skeleton/shell-marked）。
      //
      // 正确读面是 windowed-log 的**批量真身 API**：`materializeDataShellRange` 用
      // rangeRead 区间读（packed/window 均批量），**不能**把 `snapshotEvents(0,total)`
      // 的 lazy view 交给未补丁的 SessionQuery 方法（readSurface/filterEvents/readEvent
      // 会逐条 getter → fetchSeq 单条 rangeRead，O(prefix)）。
      if (Array.isArray(hostEvents) && dataLooksLikeShell(dataObject, hostEvents)) {
        const total = hostEvents.length
        let bulk
        try {
          bulk = materializeDataShellRange(live, { from: 0, to: total })
        } catch (error) {
          bulk = { ok: false, events: [], reason: String(error?.message ?? error) }
        }
        if (bulk?.ok === true && Array.isArray(bulk.events) && bulk.events.length === total) {
          const events = bulk.events
          try { Object.defineProperty(events, DATA_SHELL_READ, { value: true, configurable: true, enumerable: false }) } catch { /* frozen array：仍按数组路径 */ }
          stats.liveDataShellMaterialized += 1
          stats.liveHit += 1
          stats.nofullCopies += 1
          return {
            header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
            inheritedEventCount: live.inheritedEventCount,
            events,
            dataShell: true,
            dataShellEventsReal: true,
            snapshot: (from, to) => dataObject.snapshotEvents(from, to),
          }
        }
        // 批量真身不可用：保留安全回退（惰性视图 + dataShell 标记），由 query-fast 走
        // 批量 API 或显式 BODY_UNREPAIRABLE；绝不逐条 structuredClone。
        stats.liveDataShellMaterializeFailures += 1
        let dataView
        try {
          dataView = typeof dataObject.snapshotEvents === 'function'
            ? dataObject.snapshotEvents(0, total)
            : undefined
        } catch {
          dataView = undefined
        }
        if (dataView !== undefined && dataView !== null && typeof dataView === 'object'
          && typeof dataView.length === 'number') {
          try { Object.defineProperty(dataView, DATA_SHELL_READ, { value: true, configurable: true, enumerable: false }) } catch { /* 冻结视图：按原数组/视图路径 */ }
          stats.liveDataShellViews += 1
          stats.liveHit += 1
          stats.nofullCopies += 1
          return {
            header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
            inheritedEventCount: live.inheritedEventCount,
            events: dataView,
            dataShell: true,
            snapshot: (from, to) => dataObject.snapshotEvents(from, to),
          }
        }
      }
      const hadDataArray = Array.isArray(hostEvents)
      let dataUsable = hadDataArray
      let dataRejectReason = ''
      if (dataUsable) {
        const logLength = typeof live.log?.length === 'number' ? live.log.length : undefined
        const liveSeq = typeof live.seq === 'number' ? live.seq : undefined
        if ((logLength !== undefined && hostEvents.length !== logLength)
          || (liveSeq !== undefined && hostEvents.length !== liveSeq)) {
          dataUsable = false
          dataRejectReason = 'length-mismatch'
        } else {
          const verdict = validateDataEvents(hostEvents)
          if (verdict.failure !== undefined) {
            dataUsable = false
            dataRejectReason = String(verdict.failure.reason ?? 'validate-failed')
          }
        }
        if (!dataUsable) {
          // 长度不齐 / 统一校验判壳：**真实累计**拒绝统计（旧实现把它放在恒真分支后 = 死代码）。
          stats.liveDataShellRejects += 1
          stats.liveDataShellReason = dataRejectReason === '' ? 'unknown' : dataRejectReason
          stats.liveDataShellRejectReasons[stats.liveDataShellReason] =
            (stats.liveDataShellRejectReasons[stats.liveDataShellReason] ?? 0) + 1
        }
      }
      if (dataUsable) {
        let dataShared = 0
        let dataCloned = 0
        let dataOverrides
        for (let index = 0; index < hostEvents.length; index += 1) {
          const event = hostEvents[index]
          if (Object.isFrozen(event)) {
            dataShared += 1
            continue
          }
          dataCloned += 1
          if (dataOverrides === undefined) dataOverrides = new Map()
          dataOverrides.set(index, structuredClone(event))
        }
        // 全冻结时也必须交给调用方一个**独立的长度快照**：hostEvents 是活会话的
        // data.events 数组，append 后长度/内容会原地变化，不能把活数组直接做为
        // `_corpus.load` 的返回值（old.events.length 会在 append 后偷偷变大）。
        // 只做浅拷贝引用，不新增读盘/不克隆已冻结事件。
        const eventsFromData = dataOverrides === undefined
          ? hostEvents.slice()
          : makeLazyEventsView({
            length: hostEvents.length,
            label: 'fastload-live-data-overrides',
            backing: 'memory',
            get: (index) => (dataOverrides.has(index) ? dataOverrides.get(index) : hostEvents[index]),
          })
        if (dataOverrides === undefined) stats.liveDataHostArray += 1
        else stats.liveDataOverlay += 1
        stats.liveHit += 1
        stats.nofullCopies += 1
        stats.sharedEvents += dataShared
        stats.clonedEvents += dataCloned
        return {
          header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
          inheritedEventCount: live.inheritedEventCount,
          events: eventsFromData,
        }
      }
      // 所有走到 `snapshotEvents()` 的非 return 路径都计入 fallback（与改前语义一致）；
      // 其中 hadDataArray 被拒（长度/校验）**同时**保留 ShellRejects/reason 计数，两种账各自可核。
      stats.liveDataFallbacks += 1
      let events = live.snapshotEvents()
      // 逐事件判定：冻结的共享，未冻结的克隆。
      // 不能要求全部冻结：live 会话也可能带 1~2 个未冻结的 closer，
      // 那会让整份 5 万事件退回 snapshotLive 的全量克隆（实测 shared=0）。
      let cloned = 0
      let shared = 0
      // 诊断：未冻结事件按 type 归类，定位是哪一类事件漏了冻结。
      // 只在有克隆时统计，正常路径零开销。
      let cloneTypes
      // C1：`windowed-log.js:3936` 的 `snapshotEvents()` 可能返回**惰性视图**
      // （`Array.isArray === false`）。这里**直接迭代视图**判定/克隆，不为遍历
      // 预建整份数组；克隆只进「未冻结条目」的小覆盖集（常态为空）。
      const snapshot = events
      const isArray = Array.isArray(snapshot)
      const length = snapshot.length
      let overrides
      for (let index = 0; index < length; index += 1) {
        const event = snapshot[index]
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          continue
        }
        cloned += 1
        if (cloneTypes === undefined) cloneTypes = new Map()
        const t = typeof event?.type === 'string' ? event.type : 'unknown'
        cloneTypes.set(t, (cloneTypes.get(t) ?? 0) + 1)
        if (isArray) {
          snapshot[index] = structuredClone(event)
        } else {
          // 视图不可写：克隆先收进 O(未冻结条数) 的小覆盖集。
          if (overrides === undefined) overrides = new Map()
          overrides.set(index, structuredClone(event))
        }
      }
      if (!isArray) {
        // ## 2026-12-15：**不再为惰性视图建 length 数组**
        //
        // 旧实现 `events = new Array(length)` 复制全部引用（8B/条，大会话 0.8MB，且与
        // 红线 1「不得完整数组常驻」冲突）。消费方 `query-fast.js:1386-1451` 只做
        // `classify`（按下标/长度）、`loaded.events.map(...)`（seq-view 已实现）、
        // `repairShellBodies`（只读下标，末尾自建**唯一**契约数组）——**不原地改**
        // `loaded.events`。所以：
        //   - 无未冻结覆盖（常态）：直接交出原视图（零分配、共享只读语义）；
        //   - 有 1~2 条未冻结 closer：用同样只读的覆盖视图，也不建全长数组。
        // 覆盖视图必须**继承底层来源**：数组/内存视图 → memory；只有磁盘边界视图 → disk。
        // 否则 query-fast 会把内存覆盖视图误判成磁盘视图去 open（活会话尾部未落盘 → behind-live-log）。
        const snapshotMemory = isMemoryBackedEventsView(snapshot)
        if (overrides === undefined) {
          events = snapshot
        } else {
          events = makeLazyEventsView({
            length,
            label: 'fastload-live-overrides',
            backing: isArray || snapshotMemory ? 'memory' : 'disk',
            get: (index) => (overrides.has(index) ? overrides.get(index) : snapshot[index]),
          })
        }
        stats.viewReuseShared += 1
        stats.nofullCopies += 1
      }
      if (cloned > 0 && cloneTypes !== undefined) {
        const top = [...cloneTypes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6)
        diag(`FASTLOAD-CLONE id=${String(sessionId).slice(0, 16)} cloned=${cloned} by ${top.map(([t, n]) => `${t}:${n}`).join(' ')}`) //#FSP:0815F
      }
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      stats.liveHit += 1
      if (isArray) stats.nofullCopies += 1
      return {
        header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
        inheritedEventCount: live.inheritedEventCount,
        events,
      }
    }

    // ---- 冷路径：接管，但共享已冻结的事件 ----
    //
    // 上一版这里是「直接放行」，理由是：自己 `persistence.open()` 会和宿主并发
    // 重解码，而宿主 `coldLogMemo` 上限只有 2 条，并发窗口里两次 open 都 miss。
    //
    // 2026-12-01 情况变了：`load-flight` 已经把同一会话的并发解码合成一次，
    // 宿主的 memo（我们换成字节预算后）也会保留刚解好的结果，所以在这里
    // open/read 通常是**命中缓存**、不再付解码钱。而原实现接下来那句
    //
    //     loaded.events.map((event) => structuredClone(event))
    //
    // 是 5 万事件的会话 **一份 240 MB 的真副本**，而这些事件本来就被
    // `freezeStoredEvents()` deepFreeze 过——克隆一份不可变数据没有意义。
    //
    // 所以冷路径也接管：逐事件判定，冻结的共享引用，未冻结的（closers 补的
    // 合成事件，通常 1~2 个）才克隆。任何一步不符合预期就退回原实现。
    // ---- 冷路径：接管，但**只有 memo 未命中才付整份解码** ----
    //
    // 2026-12-12（issue #12）：早先这里对**每一次**冷 load 都做
    // `stat() → open(id,'read') → handle.read(0)`。而宿主 `open('read')` 就是
    // `requireStoredLog`（宿主 index.js:2488-2518），memo 未命中时 = 整份
    // `readZstdPrefix` 解压。实测同一 11 MB 会话每 44–47 秒被整份重解一次，
    // `PROFILE-OPEN` 的 `bypassed` 里 loadSource 是主乘数（_review/fp-fix-issue12.md §5）。
    //
    // 现在分两层：
    //
    //   1. **header fence**：`persistence.stat()` 本身就是 header 级观测（宿主
    //      index.js:2570-2600：`findLog` + `readGenerationHeader` + 一次 `fs.stat`），
    //      **只解压文件第一个 zstd 帧**（宿主 :3386-3417 从 8 KB 起增量读，读到
    //      第一个完整帧即停），事件区一个字节都不碰。
    //   2. **events-needed**（唯一出口）：`stat()` 只做 header 级观测；随后先查宿主
    //      `coldLogMemo`（命中即零解码复用），未命中再 `open('read') + read(0)`。
    //      返回**完整真身**（`shared-frozen` 才共享，其余退回原实现）。
    //
    // 放在 `formatStatus === 'current'` 分支里是唯一安全的位置：只有 current 代才保证
    // header 帧**恰好一行**、且 `open` 的 meta 与 `stat` 的 header 同源
    // （宿主 `parseHeaderRecord` 的 meta = `fromHeaderLine(parsed).meta`，
    // `readGenerationHeader` 的 header = `currentHeader(readHeader(parsed).header)`）。
    // 历史代的 `stat` 会把 `sourcePath` 指到迁移源、`open` 返迁移产物，两者尺寸不同，
    // 所以历史代**一律**退回原实现（不猜）。
    try {
      // 实例优先，其次 ctx（与宿主 `SessionCorpus` 的字段名一致）。**两者都没有 `stat`** 时
      // 说明拿到的是另一个服务对象：显式回退（`NO-STAT`），绝不用 `open` 替代「零解码观测」。
      const instancePersistence = this._persistence
      const persistence = (typeof instancePersistence?.stat === 'function'
        ? instancePersistence
        : (typeof this._ctx?.sessionPersistence?.stat === 'function' ? this._ctx.sessionPersistence : instancePersistence ?? this._ctx?.sessionPersistence))
      if (persistence === undefined) throw fallbackError('PERSISTENCE-UNAVAILABLE', 'persistence-unavailable') //#FSP:090BF
      if (typeof persistence.stat !== 'function') throw fallbackError('NO-STAT', `no-stat on ${String(persistence?.name ?? 'persistence')}`) //#FSP:09148
      const options = signal === undefined ? undefined : { signal }
      const stat = await persistence.stat(sessionId, options)
      if (stat === undefined || stat.header?.id !== sessionId) throw fallbackError('STAT-MISMATCH', `stat-mismatch id=${String(stat?.header?.id)}`) //#FSP:09271
      const listed = stat.header
      // headerOnly 闸门已整体回滚（0.3.0 上签名不可达、纯开销）：只保留 stat + memo 复用。
      // ---- memo 复用（#12：先查宿主 `coldLogMemo`，命中就不再 open）----
      //
      // 宿主的命中判据与 `readStoredLog` 完全同源（第二章证据）：
      //   `memoized.status === 'current' && memoized.revision === fileRevision(stat)`。
      // 我们手里恰好有 `stat` 的 revision，所以**不必**再 fs.stat 一次；
      // 判据必须**逐字**照抄（少一个 `status` 判断就会把 prepared 迁移产物当真身）。
      //
      // 命中且 `shared-frozen` ⇒ 事件就是宿主刚要返回的同一份冻结图，直接复用：
      // **零解码、零 IO**，只是本模块多做一次逐事件共享判定（副作用：memo 最近使用顺序）。
      // 任何一条不满足（revision 不符 / 非 current / 事件非数组 / 裁剪条目）都落到下面的
      // `open('read')` —— 只允许「不解」或「完整解」，**没有**「少解一点」。
      if (stat.formatStatus === 'current' && reuseColdMemo(persistence, sessionId, stat, options)) {
        const reused = lastMemoReuse
        if (reused !== undefined) return reused
      }
      // ---- trimmed-memo 门（R5，2026-12-13）：先于 open ----
      //
      // `open('read')` 命中裁剪过的 `coldLogMemo` 时拿到的是壳事件；本模块再把
      // `interruptedTurnClosers` 追加到它上面，等于把「裁剪版 + 合成 closer」当真身。
      // 这里先按 `profile.js` 的同款判据把它删掉，让宿主重新完整解码；删不了就退回。
      dropTrimmedMemoFor(persistence, sessionId)
      const handle = await persistence.open(sessionId, 'read', options)
      let read
      try {
        // C-2 探针结论（本轮保持现状）：宿主 `handle.read(offset, length)` 取尾部窗口需要
        // 总事件数，但 `handle.header` / `stat()`（vendor 3758-3790）都不返回值条数，
        // `read(0,1)` 只给第一条、也拿不到总长；唯一可行的 `read(0,0)`+`handle.observedLength`
        // 依赖实例字段，且本函数**必须返回完整事件**（`query-fast.js:1341 loaded.events.map`），
        // tail-only 读会让 load 少事件。等 load 交付改为惰性视图后再启用。
        read = await handle.read(0, undefined, options)
      } finally {
        try {
          await handle.close()
        } catch {
          // 关闭失败不影响已读到的内容。
        }
      }
      // 只有 shared-frozen 才共享；其它状态说明这份事件不是宿主的冻结产物。
      if (read?.eventState !== 'shared-frozen') throw fallbackError('EVENT-STATE', `eventState=${String(read?.eventState)}`) //#FSP:09D95
      if (!Array.isArray(read.events)) throw fallbackError('EVENTS-NOT-ARRAY', 'events-not-array') //#FSP:09E16
      // 与宿主 `assertSessionHeadersCompatible` 同口径：同一逻辑源的两个 header 必须一致。
      // 字段表见 `HEADER_COMPARE_FIELDS`（R11 把 `version` 补进来：同 path 不同 version
      // 不是本会话）。`origin / agentPreset` 两侧同源、归一化方式未确证，**不**纳入，
      // 免得把正常 header 判成冲突后整条快路径永久退回。
      const loaded = handle.header
      const diffs = headerDiffs(listed, loaded)
      if (diffs.length > 0) {
        throw fallbackError('HEADER-CONFLICT', `header-conflict fields=${diffs.join(',')}`) //#FSP:0A06C
      }
      // 复用 `lib/utils.js` 的宿主解析（比原来自带的候选表多出 `DSH_HOME/profiles`
      // 与 `createRequire(process.argv[1])` 两条，覆盖全局 npm 安装 / junction 链接）。
      // 解析不到时**必须抛错退回原实现**：绝不能像旧版那样静默取 `tail = []`，
      // 那会让未关闭 turn 的合成 `step/end` / `turn/end` 无声消失，
      // 上层看到的就是一个「卡在 step/start」的残缺会话。
      const mod = await resolveDshSession()
      const closers = typeof mod?.interruptedTurnClosers === 'function' ? mod.interruptedTurnClosers : undefined
      if (typeof closers !== 'function') throw fallbackError('CLOSERS-UNAVAILABLE', 'closers-unavailable') //#FSP:0A375
      const closerWindow = closerTailWindow(read.events)
      // tail 消费者不再整段：closers 只拿 ≤512 条的尾部窗口（未闭合 turn 起点之后）；
      // 这里只造 ≤CLOSER_TAIL_CAP 的浅拷贝，绝不复制整份 read.events。
      const tail = closers(read.events.slice(-closerWindow))
      stats.closersTailWindows += 1
      if (closerWindow > stats.closersTailMax) stats.closersTailMax = closerWindow
      let shared = 0
      let cloned = 0
      if (tail.length === 0) {
        // 红线 1：`handle.read` 返回的数组直接复用；shared-frozen 下应逐条冻结，
        // 仅对（契约外的）未冻结条目就地克隆，不建第二份等长数组。
        const events = read.events
        for (let index = 0; index < events.length; index += 1) {
          const event = events[index]
          if (event === null || typeof event !== 'object' || Object.isFrozen(event)) {
            shared += 1
            continue
          }
          cloned += 1
          events[index] = structuredClone(event)
        }
        stats.coldHit += 1
        stats.sharedEvents += shared
        stats.clonedEvents += cloned
        stats.nofullCopies += 1
        return {
          header: structuredClone(loaded),
          inheritedEventCount: handle.inheritedEventCount,
          events,
        }
      }
      // ---- 宿主契约边界：closer 追加 ----
      // 未关闭 turn 的 closer 必须追加到事件尾部；消费方 `query-fast.js:1341`
      // 的 `loaded.events.map(adoptEvent)` 要求真数组（惰性视图会 TypeError）。
      // 因此只复制 `read.events` 的**引用**（8B/条，不复制事件体），再追加 tail；
      // 未冻结条目才 `structuredClone`，且只碰这几个槽位。计数 `closerAppendArrays`。
      const length = read.events.length
      const out = new Array(length + tail.length)
      for (let index = 0; index < length; index += 1) {
        const event = read.events[index]
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          out[index] = event
        } else {
          cloned += 1
          out[index] = structuredClone(event)
        }
      }
      for (let index = 0; index < tail.length; index += 1) {
        const event = tail[index]
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          out[length + index] = event
        } else {
          cloned += 1
          out[length + index] = structuredClone(event)
        }
      }
      stats.coldHit += 1
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      stats.closerAppendArrays += 1
      return {
        header: structuredClone(loaded),
        inheritedEventCount: handle.inheritedEventCount,
        events: out,
      }
    } catch (error) {
      // R10：**每条回退都带唯一原因码 + cause**，不再是无码的字符串拼接。
      const reason = fallbackReasonOf(error)
      coldPassThrough += 1
      fallbackCounts.set(reason, (fallbackCounts.get(reason) ?? 0) + 1)
      lastFallbackReason = reason
      diag(`FASTLOAD-COLD-fallback id=${String(sessionId).slice(0, 16)} reason=${reason}` //#FSP:0B02E
        + ` cause=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`)
      return original.call(this, sessionId, signal)
    }
  }

  Object.defineProperty(proto, 'load', {
    value: load,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** 还原。 */
  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁：只有当前实现仍是自己装的那个时才还原。
    if (proto.load !== load) return
    delete proto[FASTLOAD_STATS_KEY]
    Object.defineProperty(proto, 'load', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  // 命中统计随插件输出，便于确认改动真的走了快路径。
  const timer = setInterval(() => {
    if (stats.liveHit === 0 && stats.coldHit === 0
      && stats.memoHits === 0 && stats.memoMiss === 0
      && stats.memoReuseViews === 0 && stats.memoViewDroppedForContract === 0 && stats.viewReuseShared === 0
      && stats.liveDataHostArray === 0 && stats.liveDataOverlay === 0 && stats.liveDataFallbacks === 0
      && stats.liveDataShellRejects === 0 && stats.nofullCopies === 0 && stats.closerAppendArrays === 0 && stats.viewRefArrays === 0
      && stats.closersTailWindows === 0
      && coldPassThrough === 0 && fallbackCounts.size === 0) return
    diag( //#FSP:0B5E2
      `FASTLOAD live=${stats.liveHit} cold=${stats.coldHit}`
      + ` coldPassThrough=${coldPassThrough}`
      + ` fullDecode=${stats.coldHit} statOnly=${stats.statOnly}`
      + ` memoHits=${stats.memoHits} memoMiss=${stats.memoMiss}`
      + ` memoRejRevision=${stats.memoRejectedRevision} memoRejState=${stats.memoRejectedState} memoRejTrimmed=${stats.memoRejectedTrimmed}`
      + ` memoViewDroppedForContract=${stats.memoViewDroppedForContract} viewReuseShared=${stats.viewReuseShared}`
      + ` liveDataHostArray=${stats.liveDataHostArray} liveDataOverlay=${stats.liveDataOverlay} liveDataFallbacks=${stats.liveDataFallbacks}`
      + ` liveDataShellRejects=${stats.liveDataShellRejects} liveDataShellReason=${stats.liveDataShellReason} liveDataShellRejectReasons=${JSON.stringify(stats.liveDataShellRejectReasons)}`
      + ` memoReuseViews=${stats.memoReuseViews} nofullCopies=${stats.nofullCopies} closerAppendArrays=${stats.closerAppendArrays} viewRefArrays=${stats.viewRefArrays}`
      + ` closersTailWindows=${stats.closersTailWindows} closersTailMax=${stats.closersTailMax}`
      + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`
      + ` trimmedMemoDrops=${trimmedMemoDrops}`
      + ` fallbackReason=${lastFallbackReason ?? 'none'}`
      + ` fallbackCodes=${fallbackCodeSummary()}`,
    )
    stats.liveHit = 0
    stats.coldHit = 0
    coldPassThrough = 0
    stats.memoHits = 0
    stats.memoMiss = 0
    stats.memoRejectedRevision = 0
    stats.memoRejectedState = 0
    stats.memoRejectedTrimmed = 0
    stats.memoViewDroppedForContract = 0
    stats.viewReuseShared = 0
    stats.liveDataHostArray = 0
    stats.liveDataOverlay = 0
    stats.liveDataFallbacks = 0
    stats.liveDataShellRejects = 0
    stats.liveDataShellViews = 0
    stats.liveDataShellMaterialized = 0
    stats.liveDataShellMaterializeFailures = 0
    stats.liveDataShellReason = ''
    stats.liveDataShellRejectReasons = Object.create(null)
    stats.memoReuseViews = 0
    stats.nofullCopies = 0
    stats.closerAppendArrays = 0
    stats.viewRefArrays = 0
    stats.closersTailWindows = 0
    stats.closersTailMax = 0
    stats.sharedEvents = 0
    stats.clonedEvents = 0
    fallbackCounts.clear()
    lastFallbackReason = undefined
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  /**
   * 完整卸载（B5）：**必须连定时器一起清**。
   *
   * 早先 `proto[PATCHED]` 存的是裸 `restore`，只还原 `proto.load`、不
   * `clearInterval`；而本模块 `:104-106` 的 HMR 前提就是「旧 fiber 的 cleanup
   * 可能永远不会跑」。于是每重装一次就泄漏一个 60 s 定时器（`.unref()` 不阻进程
   * 退出，但闭包持有旧 `stats` / `diag` / `ctx`）。
   *
   * 现在与 `lib/frame-split.js:198` 同款：`PATCHED` 存的就是带清理的那个函数。
   * `clearInterval` 幂等，外层返回值再调一次也无害。
   *
   * @returns {void}
   */
  function uninstall() {
    clearInterval(timer)
    restore()
  }

  proto[PATCHED] = uninstall

  /**
   * 只读计数快照（给真机核对用；**不可写**，不会改变任何行为）。
   * @returns {object} 本窗口计数（含 memo 复用；headerOnly 已回滚）。
   */
  function loadStats() {
    return {
      live: stats.liveHit,
      fullDecode: stats.coldHit,
      statOnly: stats.statOnly,
      memoHits: stats.memoHits,
      memoMiss: stats.memoMiss,
      memoReuseViews: stats.memoReuseViews,
      memoViewDroppedForContract: stats.memoViewDroppedForContract,
      liveDataHostArray: stats.liveDataHostArray,
      liveDataOverlay: stats.liveDataOverlay,
      liveDataFallbacks: stats.liveDataFallbacks,
      liveDataShellRejects: stats.liveDataShellRejects,
      liveDataShellViews: stats.liveDataShellViews,
      liveDataShellMaterialized: stats.liveDataShellMaterialized,
      liveDataShellMaterializeFailures: stats.liveDataShellMaterializeFailures,
      liveDataShellReason: stats.liveDataShellReason,
      liveDataShellRejectReasons: { ...stats.liveDataShellRejectReasons },
      viewReuseShared: stats.viewReuseShared,
      nofullCopies: stats.nofullCopies,
      closerAppendArrays: stats.closerAppendArrays,
      viewRefArrays: stats.viewRefArrays,
      closersTailWindows: stats.closersTailWindows,
      closersTailMax: stats.closersTailMax,
    }
  }
  // 只读计数挂在原型上一个**符号键**上（不可枚举、不参与序列化）：index.js / 探针可读，
  // 但没有任何代码路径读它来改变行为。
  Object.defineProperty(proto, FASTLOAD_STATS_KEY, { value: loadStats, configurable: true, writable: true, enumerable: false })

  return uninstall
}
