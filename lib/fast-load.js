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
 * 造一个 `loadCaller`：**报告**谁在调 `SessionCorpus.load`，并明确返回 `full`。
 *
 * ## 为什么它不返回 `headerOnly`（这是本轮的核心判断，写在这里免得后人再猜）
 *
 * `headerOnly` 出口要求「这次 load 只需要 header/revision」。宿主的调用面只有一处
 * (`dsh-session-query`)，6 个调用点**全部**在事件上做文章（见 index.js 的注释与报告 §证据）；
 * 没有**已被证明**只要 header 的生产调用方。按验收约束「凡不确定一律完整解码」，
 * 这里**不**声明 `headerOnly` —— 出口保持关闭，但每一条 load 都留下调用方指纹，
 * 真机日志可以直接回答「谁在 44–47 s 的节奏上整份重解」。
 *
 * ## 计数（60 s 汇总行，`loadCallerProbeStats()` 可直接读）
 *
 *   - `probeCalls`：本窗口被判定过多少次（= 冷路径 load 次数）；
 *   - `unknown`：栈里找不到可归因的宿主帧（**诚实记录**，不是静默）；
 *   - `byCaller`：每个调用方指纹的次数（keys 上限 64，防病态增长）。
 *
 * @param {object} options - 安装参数。
 * @param {(line: string) => void} options.diag - 输出（首次见到某个调用方时打一行）。
 * @returns {() => 'signature'} `loadCaller`；每次调用都会更新计数并返回 `'signature'`。
 *   **它本身不开闸**：开闸与否只由 `eventsFreeRequested()` 里的签名白名单决定（拿不准一律完整解码）。
 */
export function makeLoadCallerProbe({ diag }) {
  const stats = { probeCalls: 0, unknown: 0 }
  /** @type {Map<string, number>} 调用方指纹计数（上限 64）。 */
  const byCaller = new Map()
  const seen = new Set()
  /** 归因用：取栈里第一个**非本插件、非 fast-load 自身**的宿主帧。 */
  // 只认**宿主包**：路径里必须出现 `node_modules/@deepseek-ai/dsh-` 或 `node_modules\…\dsh-`，
  // 且**不能**是本插件自己的目录（插件目录名里也含 `dsh-`，例如 `dsh-verify\…\plugin`）。
  const HOST_FRAME = /\bat\s+(?:async\s+)?([^\s(]+)\s*\(([^)]*[\\/]node_modules[\\/][^)]*[\\/]dsh-[^)]*):(\d+):(\d+)\)/u
  /**
   * 抓一次栈并归因。
   * @returns {string} `name@pkg/file:line` 或 `unknown`。
   */
  function callerFingerprint() {
    let stack
    try {
      stack = new Error().stack ?? ''
    } catch {
      return 'unknown'
    }
    for (const line of stack.split('\n')) {
      if (!line.includes('dsh-')) continue
      if (line.includes('session-firstpaint')) continue
      if (line.includes('fast-load.js')) continue
      // 只认宿主包（`node_modules/@deepseek-ai/dsh-*`）；本插件目录名不匹配 `dsh-`。
      const m = HOST_FRAME.exec(line)
      if (m === null) continue
      const file = m[2].replace(/^file:\/\/\/?/, '').replace(/^.*?node_modules[\\/]/, '')
      return `${m[1]}@${file}:${m[3]}`
    }
    return 'unknown'
  }
  return function loadCaller() {
    const fingerprint = callerFingerprint()
    stats.probeCalls += 1
    if (fingerprint === 'unknown') {
      stats.unknown += 1
    } else {
      if (byCaller.size >= 64 && !byCaller.has(fingerprint)) byCaller.delete(byCaller.keys().next().value)
      byCaller.set(fingerprint, (byCaller.get(fingerprint) ?? 0) + 1)
    }
    // 每个调用方**首次**出现打一行（不是每次：热路径不许刷日志）。
    if (!seen.has(fingerprint)) {
      seen.add(fingerprint)
      if (seen.size <= 64) diag(`FASTLOAD-CALLER ${fingerprint} verdict=signature（实际放行由签名白名单判定）`) //#FSP:0A6F2
    }
    // 更正轮：声明为 `'signature'`（白名单核对在 `eventsFreeRequested` 里做，这里不做判定）。
    return 'signature'
  }
}
/**
 * 安装共享式 `load()`。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {object} options.persistence - `ctx.sessionPersistence`，冷路径要自己 open/read。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {((sessionId: string) => string) | undefined} [options.loadCaller] - **可选的调用方声明**。
 *   由 `index.js` 注入：它在**调用点**（`SessionCorpus.load` 的调用方那一层）判定“这次要不要 events”，
 *   与本层的 `headerOnly` 出口是**两件不同的事**（见 §“谁在声明”）。**不注入 = 永不开闸**。
 * @returns {() => void} 还原函数。
 */
export function installFastLoad({ sessionQuery, persistence, diag, loadCaller }) {
  // `SessionCorpus` 挂在 `_corpus` 上（普通字段，非 #private），可直接取得原型。
  const corpus = sessionQuery?._corpus
  const proto = prototypeWith(corpus, 'load')
  if (proto === undefined) {
    diag('FASTLOAD-SKIP SessionCorpus.load-not-found') //#FSP:01326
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
  diag(`FASTLOAD-ARMED SessionCorpus.load (live+cold, share-frozen-events)`) //#FSP:01527

  /** 统计：live 命中次数与逐事件共享/克隆量。 */
  const stats = {
    liveHit: 0,
    coldHit: 0,
    /** headerOnly 命中次数：这些冷 load **没有**发 open，只做了 header 级 stat（调用方声明 `headerOnly` 且栈栅栏通过）。 */
    headerOnlyDenied: 0,
    /** 调用方声明 `headerOnly` 且被白名单**接受**的次数（真机应据此判断「有没有真的少解」）。 */
    headerOnlyAllowed: 0,
    /** 判定为 `signature` 且真的命中已知短读签名的次数（⊆ allowed）。 */
    headerOnlySignatureHit: 0,
    /** 签名拒绝的 diag 已打次数（上限 20，避免热路径刷屏）。 */
    headerOnlyDenyLogged: 0,
    /** `coldLogMemo` 命中并直接复用的次数（零解码、零 IO）。 */
    memoHits: 0,
    /** `coldLogMemo` 未命中/不可用的次数，以及按原因拆分的拒绝次数。 */
    memoMiss: 0,
    memoRejectedRevision: 0,
    memoRejectedState: 0,
    memoRejectedTrimmed: 0,
    headerOnlyHit: 0,
    /** headerOnly 因一致性子校验（R11）不通过而改走完整读取的次数。 */
    headerOnlyFallbacks: 0,
    sharedEvents: 0,
    clonedEvents: 0,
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
    diag(`FASTLOAD-TRIMMED-MEMO-DROP id=${String(id).slice(0, 16)}`) //#FSP:020C1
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

  /**
   * 每个会话最近一次**完整读取成功**时的 header 指纹（R11）。
   *
   * headerOnly 只做 header 级 stat，从不与 `handle.header` 对拍；这里存最后一次
   * 完整 open 确认过的 header，headerOnly 用 stat header 与它比，变了就回退完整
   * 读取，而不是把「同 path 不同 version」的 header 当本会话交出去。
   */
  const confirmedHeaders = new Map()

  /**
   * header 指纹：字段与完整路径的 header 对拍同源，另加 `version`。
   * @param {object | undefined} header - 宿主 header。
   * @returns {string | undefined} 指纹。
   */
  function headerFingerprint(header) {
    if (header === null || typeof header !== 'object') return undefined
    return JSON.stringify([
      header.version,
      header.id,
      header.createdAt,
      header.cwd,
      header.parentSession ?? null,
      header.isSeeded === true,
      header.delegationDepth ?? 0,
    ])
  }

  /**
   * headerOnly 的一致性子校验（R11）：通过才允许「只读 header、不发 open」。
   *
   * @param {string} sessionId - 会话 id。
   * @param {object | undefined} header - `stat.header`。
   * @returns {string} `'ok'` 或原因。
   */
  function headerOnlyFence(sessionId, header) {
    if (header === null || typeof header !== 'object') return 'header-missing'
    if (typeof header.version !== 'number' || !Number.isSafeInteger(header.version) || header.version <= 0) return 'version-invalid'
    if (typeof header.createdAt !== 'number' || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0) return 'createdAt-invalid'
    if (header.isSeeded !== undefined && typeof header.isSeeded !== 'boolean') return 'isSeeded-invalid'
    // seeded 会话的 `inheritedEventCount` 只有完整 open 拿得到（宿主 currentHeader
    // 丢弃该字段，见 lib/history-cap.js:472-477）；headerOnly 恒报 0 会把继承前缀
    // 当成本会话正文，宁可回退完整读取。
    if (header.isSeeded === true) return 'seeded-inherited-count-unknown'
    const confirmed = confirmedHeaders.get(sessionId)
    if (confirmed !== undefined && confirmed !== headerFingerprint(header)) return 'header-changed'
    return 'ok'
  }

  /** 完整路径 header 对拍的字段表（与 headerFingerprint 同源，`delegationDepth` 缺省 0）。 */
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

  /**
   * 「这一次 `load` 要不要 events」的**唯一判定入口**。
   *
   * ## 谁在声明（这是 #12 最后一块，别把它和 `headerOnly` 出口搞混）
   *
   * `headerOnly` 出口（下方冷路径第 2 层）已经会做 header 级 stat + R11 一致性栅栏；它缺的是
   * 「**这一次调用**只需要 header」这个事实 —— 那个事实只有调用方知道，本层不许猜。
   *
   * 声明链是**两段**，必须同时成立：
   *   1. `index.js` 在 `SessionCorpus.load` 的调用点外面包一层 scope 声明 `{ headerOnly: true }`
   *      （`installFastLoad` 的 `loadCaller` 注入：按栈帧/调用点判「这次是谁在调」）；
   *   2. 声明作用域的**栈帧里确实有一个** `load` 调用（`calledFromOwnLoad`），
   *      否则任何**异步续帧**（microtask / timer 回调里引用同一 scope）都能借这个声明白拿 header ——
   *      这正是 issue #12 想堵的「静默丢正文」形态。
   *
   * 两段都成立才返回 `true`；否则一律完整解码（默认路径）。`loadCaller` 未注入 ⇒ 永不开闸。
   *
   * @returns {boolean} 本次 load 是否只需要 header/revision。
   */
  /**
   * `headerOnly` 的**短读签名白名单**（远端实扫宿主 `node_modules/@deepseek-ai` 得出的）。
   *
   * 判据是「这条栈确实来自一个**只读 header / 只读 1 条 / 只读区间**的调用点」。
   * 只收**已确证**的三类：
   *
   *   1. `dsh-message-feedback/lib/(types/)?index.js` 的**前缀持久性核对**（open@L255 / read@L257）：
   *      只比对 `handle.header.id/createdAt/cwd` 三字段；1 条读是它自己的核对、不在 `load` 里；
   *      同一个 `withSession` 里还有全量 `open`+`read()`（L280）⇒ **必须**用 `anchor` 指纹区分。
   *   2. `dsh-experimental-translator/...` 的 **`read(id, …, seq, 1)`**：只取 1 条；但同文件的
   *      `lookup` 会 `read(id, …)`（count 缺省 = 全量）—— 两者同文件同函数，**分不开** ⇒ 不进白名单。
   *   3. `dsh-session-query`：`readSession/listEvents/filterEvents/readSurface/traceEvent/readEvent`
   *      **全部**消费 events ⇒ 不进白名单。
   *
   * 结论：白名单**只有第 1 类**。其余一律 `full`（安全侧）。拿不准的一律 `full`。
   */
  const HEADER_ONLY_SIGNATURES = [
    {
      id: 'message-feedback-prefix',
      file: /dsh-message-feedback[\\/]+lib[\\/]+(?:types[\\/]+)?index[.]js/u,
      // **必须三样同时命中**（只认文件名 + 方法名是不够的：同一方法里有全量 `read()` 那条路）：
      //   ① 文件；② 方法名 `withSession`（闭包所在作用域）；③ 栈里出现**前缀持久性核对**那一行的
      //   指纹 —— `isDeepStrictEqual([handle.header.id, handle.header.createdAt, handle.header.cwd]`。
      // V8 会把调用帧的参数/表达式压进帧文本，那一行恰好含有 `handle.header` 三个字段名；
      // 若运行时把帧压短、指纹不出现，则**不命中**（安全侧：回退完整解码）。
      symbol: /withSession/u,
      anchor: /isDeepStrictEqual|handle[.]header[.]createdAt/u,
    },
  ]

  /**
   * 在栈里找**已知短读签名**（见 {@link HEADER_ONLY_SIGNATURES}）。
   * @param {string} stack - `load` 时的原始栈。
   * @returns {string} 命中的签名 id；未命中为空串。
   */
  function shortReadSignature(stack) {
    for (const entry of HEADER_ONLY_SIGNATURES) {
      if (!entry.file.test(stack) || !entry.symbol.test(stack)) continue
      if (entry.anchor !== undefined && !entry.anchor.test(stack)) continue
      return entry.id
    }
    return ''
  }
  function eventsFreeRequested() {
    if (typeof loadCaller !== 'function') return false
    let verdict
    try {
      verdict = loadCaller()
    } catch (error) {
      // 判定本身出错**不许**当成「不要 events」：静默丢正文比慢一个数量级更糟。
      diag(`FASTLOAD-CALLEE-PROBE-FAIL cause=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 120)}`) //#FSP:08A1D
      return false
    }
    if (verdict !== 'headerOnly' && verdict !== 'signature') return false
    const stack = new Error().stack ?? ''
    // 第二段：栈里**确实**有本模块 `load` 帧（挡住异步续帧借壳）。
    if (!calledFromOwnLoad(stack)) {
      stats.headerOnlyDenied += 1
      return false
    }
    // 第三段：`signature` 判定必须命中**已知短读签名**；只声明不打名的调用方不予采信。
    if (verdict === 'signature') {
      const id = shortReadSignature(stack)
      if (id === '') {
        stats.headerOnlyDenied += 1
        // 只打一次签名拒绝（热路径不刷日志；计数在汇总行）。
        stats.headerOnlyDenyLogged += 1
        if (stats.headerOnlyDenyLogged <= 20) diag(`FASTLOAD-HEADER-ONLY-DENY reason=no-signature n=${stats.headerOnlyDenyLogged}`) //#FSP:0B1C4
        return false
      }
      stats.headerOnlySignatureHit += 1
    }
    stats.headerOnlyAllowed += 1
    return true
  }

  /**
   * 本模块 `load` 自身的栈帧（`at load (file:///…/lib/fast-load.js:NNN:CC)`）。
   *
   * 只认**本文件里的** `load`：宿主 `SessionCorpus.load` 的帧形如
   * `at SessionCorpus.load (…dsh-session-query/lib/index.js:…)`，**不算**本帧。
   */
  const OWN_LOAD_FRAME = /\bat\s+(?:Object\.)?load\s*\(\s*file:\/\/\/[^)]*\/lib\/fast-load[.]js/u
  /**
   * 判定「声明是否来自一次真实的 `load` 调用」（而不是异步续帧借壳）。
   * @param {string} stack - 当前栈。
   * @returns {boolean} 栈里是否有本模块 `load` 自身的帧。
   */
  function calledFromOwnLoad(stack) {
    return OWN_LOAD_FRAME.test(stack)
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
    if (entry.eventState !== 'shared-frozen' || !Array.isArray(entry.events)) {
      stats.memoMiss += 1
      stats.memoRejectedState += 1
      return false
    }
    // 刷新 memo 的 LRU 位置（与宿主 `readStoredLog` 命中时同款：delete + set）。
    memo.delete(sessionId)
    memo.set(sessionId, entry)
    let shared = 0
    let cloned = 0
    const mapped = []
    for (const event of entry.events) {
      if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
        shared += 1
        mapped.push(event)
      } else {
        cloned += 1
        mapped.push(structuredClone(event))
      }
    }
    // `inheritedEventCount` 用 memo 自己的（宿主 decode 时落下的），比 headerOnly 的 0 更准。
    stats.memoHits += 1
    stats.sharedEvents += shared
    stats.clonedEvents += cloned
    lastMemoReuse = {
      header: structuredClone(stat.header),
      inheritedEventCount: entry.inheritedEventCount,
      events: mapped,
    }
    return true
  }
  async function load(sessionId, signal) {
    signal?.throwIfAborted()
    // 只在冷路径用；热路径零成本（这里只算一个布尔，不发 IO）。
    const eventsFree = eventsFreeRequested()
    const live = this._ctx?.sessions?.get(sessionId)

    if (live !== undefined) {
      const events = live.snapshotEvents()
      // 逐事件判定：冻结的共享，未冻结的克隆。
      // 不能要求全部冻结：live 会话也可能带 1~2 个未冻结的 closer，
      // 那会让整份 5 万事件退回 snapshotLive 的全量克隆（实测 shared=0）。
      let cloned = 0
      let shared = 0
      // 诊断：未冻结事件按 type 归类，定位是哪一类事件漏了冻结。
      // 只在有克隆时统计，正常路径零开销。
      let cloneTypes
      const mapped = events.map((event) => {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          return event
        }
        cloned += 1
        if (cloneTypes === undefined) cloneTypes = new Map()
        const t = typeof event?.type === 'string' ? event.type : 'unknown'
        cloneTypes.set(t, (cloneTypes.get(t) ?? 0) + 1)
        return structuredClone(event)
      })
      if (cloned > 0 && cloneTypes !== undefined) {
        const top = [...cloneTypes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6)
        diag(`FASTLOAD-CLONE id=${String(sessionId).slice(0, 16)} cloned=${cloned} by ${top.map(([t, n]) => `${t}:${n}`).join(' ')}`) //#FSP:03B34
      }
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      stats.liveHit += 1
      return {
        header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
        inheritedEventCount: live.inheritedEventCount,
        events: mapped,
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
    // ---- 冷路径：接管，但**只为真的需要事件**的调用方付整份解码 ----
    //
    // 2026-12-12（issue #12）：早先这里对**每一次**冷 load 都做
    // `stat() → open(id,'read') → handle.read(0)`。而宿主 `open('read')` 就是
    // `requireStoredLog`（宿主 index.js:2488-2518），memo 未命中时 = 整份
    // `readZstdPrefix` 解压。实测同一 11 MB 会话每 44–47 秒被整份重解一次，
    // `PROFILE-OPEN` 的 `bypassed` 里 loadSource 是主乘数（_review/fp-fix-issue12.md §5）。
    //
    // 现在分三层：
    //
    //   1. **header fence**：`persistence.stat()` 本身就是 header 级观测（宿主
    //      index.js:2570-2600：`findLog` + `readGenerationHeader` + 一次 `fs.stat`），
    //      **只解压文件第一个 zstd 帧**（宿主 :3386-3417 从 8 KB 起增量读，读到
    //      第一个完整帧即停），事件区一个字节都不碰。
    //   2. **eventsFree**：**由调用方在调用点声明**（`installFastLoad({ loadCaller })` →
    //      `eventsFreeRequested()`，两段式：声明 + 「栈里确有本模块 load 帧」）。命中时
    //      只返回 `{ header, inheritedEventCount: 0, events: [] }`，**一次 open 都不发**。
    //      不读实例/宿主上的任何字段（旧版 `this._fastLoadEventsFree` 已删除：全树无人置位，
    //      留着它只会让人以为「有地方开过闸」）。任何**不声明**的调用方都落到第 3 层，完整解码。
    //   3. **events-needed**（默认）：维持原样——`open('read') + read(0)`，返回
    //      **完整真身**（`shared-frozen` 才共享，其余退回原实现）。白名单不扩大。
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
      if (persistence === undefined) throw fallbackError('PERSISTENCE-UNAVAILABLE', 'persistence-unavailable') //#FSP:04A80
      if (typeof persistence.stat !== 'function') throw fallbackError('NO-STAT', `no-stat on ${String(persistence?.name ?? 'persistence')}`) //#FSP:0C2E1
      const options = signal === undefined ? undefined : { signal }
      const stat = await persistence.stat(sessionId, options)
      if (stat === undefined || stat.header?.id !== sessionId) throw fallbackError('STAT-MISMATCH', `stat-mismatch id=${String(stat?.header?.id)}`) //#FSP:04B98
      const listed = stat.header
      // 闸门来自**调用方声明**（`eventsFreeRequested`，见其注释）：不再读宿主/实例上的任何字段，
      // 也绝不因为「有人随手设置了某个标记」就开闸。
      if (stat.formatStatus === 'current' && eventsFree === true) {
        // R11：headerOnly 只拿 `stat` 的 header，从不与 `handle.header` 对拍，必须
        // 自己过一道一致性栅栏；不通过就**不省这一步**，继续走下面的完整 open + 对拍
        // （宁可多读一次，也不把「同 path 不同 version」的 header 当本会话交出去）。
        const fence = headerOnlyFence(sessionId, listed)
        if (fence !== 'ok') {
          stats.headerOnlyFallbacks += 1
          diag(`FASTLOAD-HEADER-ONLY-FALLBACK reason=${fence} id=${String(sessionId).slice(0, 16)} version=${String(listed?.version)}`) //#FSP:04E3D
        } else {
          stats.headerOnlyHit += 1
          // 事件区为空：这是 header 级观测的返回值，**不是**会话正文。
          // 只有**声明了** `headerOnly` 的调用方会看到这一形状（见 `eventsFreeRequested`）。
          return {
            header: structuredClone(listed),
            // header 帧与当前代同名：log 第一行不自带 cut（宿主 fromHeaderLine 恒取
            // SessionLogOffset(0)，cut 来自带修改时间的会话内容，header 里没有这个字段）。
            inheritedEventCount: 0,
            events: [],
          }
        }
      }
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
        read = await handle.read(0, undefined, options)
      } finally {
        try {
          await handle.close()
        } catch {
          // 关闭失败不影响已读到的内容。
        }
      }
      // 只有 shared-frozen 才共享；其它状态说明这份事件不是宿主的冻结产物。
      if (read?.eventState !== 'shared-frozen') throw fallbackError('EVENT-STATE', `eventState=${String(read?.eventState)}`) //#FSP:054B2
      if (!Array.isArray(read.events)) throw fallbackError('EVENTS-NOT-ARRAY', 'events-not-array') //#FSP:05533
      // 与宿主 `assertSessionHeadersCompatible` 同口径：同一逻辑源的两个 header 必须一致。
      // 字段表见 `HEADER_COMPARE_FIELDS`（R11 把 `version` 补进来：同 path 不同 version
      // 不是本会话）。`origin / agentPreset` 两侧同源、归一化方式未确证，**不**纳入，
      // 免得把正常 header 判成冲突后整条快路径永久退回。
      const loaded = handle.header
      const diffs = headerDiffs(listed, loaded)
      if (diffs.length > 0) {
        throw fallbackError('HEADER-CONFLICT', `header-conflict fields=${diffs.join(',')}`) //#FSP:05789
      }
      // 复用 `lib/utils.js` 的宿主解析（比原来自带的候选表多出 `DSH_HOME/profiles`
      // 与 `createRequire(process.argv[1])` 两条，覆盖全局 npm 安装 / junction 链接）。
      // 解析不到时**必须抛错退回原实现**：绝不能像旧版那样静默取 `tail = []`，
      // 那会让未关闭 turn 的合成 `step/end` / `turn/end` 无声消失，
      // 上层看到的就是一个「卡在 step/start」的残缺会话。
      const mod = await resolveDshSession()
      const closers = typeof mod?.interruptedTurnClosers === 'function' ? mod.interruptedTurnClosers : undefined
      if (typeof closers !== 'function') throw fallbackError('CLOSERS-UNAVAILABLE', 'closers-unavailable') //#FSP:05A92
      const tail = closers(read.events)
      let shared = 0
      let cloned = 0
      const mapped = []
      for (const event of read.events) {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      for (const event of tail) {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      stats.coldHit += 1
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      // R11：记下「完整读取确认过的 header」，供后续 headerOnly 对拍。
      const fingerprint = headerFingerprint(loaded)
      if (fingerprint !== undefined) {
        confirmedHeaders.set(sessionId, fingerprint)
        if (confirmedHeaders.size > 256) confirmedHeaders.delete(confirmedHeaders.keys().next().value)
      }
      return {
        header: structuredClone(loaded),
        inheritedEventCount: handle.inheritedEventCount,
        events: mapped,
      }
    } catch (error) {
      // R10：**每条回退都带唯一原因码 + cause**，不再是无码的字符串拼接。
      const reason = fallbackReasonOf(error)
      coldPassThrough += 1
      fallbackCounts.set(reason, (fallbackCounts.get(reason) ?? 0) + 1)
      lastFallbackReason = reason
      diag(`FASTLOAD-COLD-fallback id=${String(sessionId).slice(0, 16)} reason=${reason}` //#FSP:060F1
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
    if (stats.liveHit === 0 && stats.coldHit === 0 && stats.headerOnlyHit === 0
      && stats.headerOnlyFallbacks === 0 && stats.headerOnlyDenied === 0
      && stats.memoHits === 0 && stats.memoMiss === 0
      && coldPassThrough === 0 && fallbackCounts.size === 0) return
    diag( //#FSP:06509
      `FASTLOAD live=${stats.liveHit} cold=${stats.coldHit}`
      + ` coldPassThrough=${coldPassThrough}`
      + ` headerOnly=${stats.headerOnlyHit}`
      + ` headerOnlyFallback=${stats.headerOnlyFallbacks}`
      // 声明了 headerOnly 但**栈栅栏挡住**（异步续帧借壳 / 栈里没有模块 load 帧）的次数。
      // 非 0 = 有人想「白拿 header」，必须能被真机日志看见。
      + ` headerOnlyDenied=${stats.headerOnlyDenied}`
      // 与 query-fast 的口径对齐：`cold` = 完整解码的 load，`headerOnly` = 零解码的 load。
      + ` fullDecode=${stats.coldHit} statOnly=${stats.headerOnlyHit}`
      // #12 更正轮：闸门与 memo 的**分开计数**（真机按这四个数判断「有没有真的少解 / 少解多少」）。
      + ` headerOnlyAllowed=${stats.headerOnlyAllowed} headerOnlySignature=${stats.headerOnlySignatureHit}`
      + ` memoHits=${stats.memoHits} memoMiss=${stats.memoMiss}`
      + ` memoRejRevision=${stats.memoRejectedRevision} memoRejState=${stats.memoRejectedState} memoRejTrimmed=${stats.memoRejectedTrimmed}`
      + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`
      + ` trimmedMemoDrops=${trimmedMemoDrops}`
      + ` fallbackReason=${lastFallbackReason ?? 'none'}`
      + ` fallbackCodes=${fallbackCodeSummary()}`,
    )
    stats.liveHit = 0
    stats.coldHit = 0
    coldPassThrough = 0
    stats.headerOnlyHit = 0
    stats.headerOnlyAllowed = 0
    stats.headerOnlySignatureHit = 0
    stats.headerOnlyDenyLogged = 0
    stats.memoHits = 0
    stats.memoMiss = 0
    stats.memoRejectedRevision = 0
    stats.memoRejectedState = 0
    stats.memoRejectedTrimmed = 0
    stats.headerOnlyFallbacks = 0
    stats.headerOnlyDenied = 0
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
   * @returns {object} 本窗口计数（含 memo 复用与闸门放行/拒绝）。
   */
  function loadStats() {
    return {
      live: stats.liveHit,
      fullDecode: stats.coldHit,
      statOnly: stats.headerOnlyHit,
      headerOnlyAllowed: stats.headerOnlyAllowed,
      headerOnlyDenied: stats.headerOnlyDenied,
      memoHits: stats.memoHits,
      memoMiss: stats.memoMiss,
    }
  }
  // 只读计数挂在原型上一个**符号键**上（不可枚举、不参与序列化）：index.js / 探针可读，
  // 但没有任何代码路径读它来改变行为。
  Object.defineProperty(proto, FASTLOAD_STATS_KEY, { value: loadStats, configurable: true, writable: true, enumerable: false })

  return uninstall
}
