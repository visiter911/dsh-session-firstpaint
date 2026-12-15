/**
 * 首屏预缓存：把「未归档普通会话」的尾部窗口先在内存里备好。
 *
 * 动机（实测数据）：
 *   冷开时 `SessionController.follow` 要先 stat + 尾部读才能出首屏，
 *   线上实测 `stat=12~184ms` + `read=100~1004ms`。
 *   `read` 那一部分完全可以在空闲时预先算好，因为它只依赖文件内容。
 *
 * 范围（实测统计）：
 *   全部 835 个会话里 741 个是 subagent，剩下 94 个普通会话中 65 个已归档，
 *   真正需要缓存的只有 29 个未归档普通会话（合计 354 MB）。
 *
 * 单条代价（实测）：
 *   读 64 KB 尾部窗口 → 平均实际读 43 KB、解码 2 ms、中位拿到 4 条消息，
 *   99% 的会话都能凑出首屏。每条快照中位 5.4 KB、p90 34 KB、最大 520 KB。
 *   29 个合计不到 1 MB。
 *
 * 安全边界：
 *   - 缓存键用 `stat` 的 revision，文件一变就失效，不会给旧内容；
 *   - 只缓存「尾部窗口」，不含 projections，与原尾部读的产物同构；
 *   - 内存上限可配，超出按最近最少使用淘汰；
 *   - 生成过程逐个 await，绝不连续占住主线程。
 */

import { statSync } from 'node:fs'

import { readTailEventsFromFile } from './tail-read.js'

/** 缓存条目的默认内存上限（字节）。与 README 默认 8192 KB 对齐，容纳更多最近活跃会话。 */
const DEFAULT_BUDGET_BYTES = 8 * 1024 * 1024

/**
 * 预热窗口保留多少条消息。
 *
 * ## 必须与冷开**逐字相同**（2026-12-13 修复）
 *
 * 早先这里是 **2**：预热只取最近 2 条消息，而冷开取
 * `DEFAULT_MAX_MESSAGES = 50` + `turnWindow = 3 轮`。两者共用同一个
 * `cursor`（都是文件末条 seq），命中预热的那次打开于是**静默少 48 条消息**
 * ——同一个会话「先点开、切走、再点开」，第二次看到的就比第一次短。
 *
 * 客户端无法分辨这个差别：帧上只有 `records` 与 `cursor`，两者都"合法"，
 * 而 `hasMore` 又不足以说明「本窗口应当有多宽」。所以窄窗口不是「快照的子集」，
 * 而是**首屏内容的第二个来源**，参数必须与冷开收敛到一处。
 *
 * `lib/prefetch.js` 不 import `index.js`（index 依赖本模块，反向会成环），
 * 所以 50 这个数值在这里复述，并由 `test.mjs` 的用例对拍两处口径。
 */
const DEFAULT_MESSAGES = 50

/**
 * 冷开首屏的目标轮数（与 `index.js` 的 `DEFAULT_TURN_WINDOW = 3` 同值）。
 * 预热与冷开共用它；由 `test.mjs` 对拍两处口径。
 */
const DEFAULT_TURN_WINDOW = 3

/**
 * 预取件标签版本。`4` = 宽度 + `prefixComplete` + `assistantStream.revision` 字段齐全
 * （`3` 起已有的字段仍要求存在，`4` 另外要求 assistant 基线可判）。
 * 消费方必须要求**恰好**这个值（不许 `>=`）：缺字段的构建立即被拒，而不是静默放行。
 */
const PREFETCH_TAG = 4

/**
 * 预取件里 `assistantStream.revision` 的取值：= 宿主对「无实时 attempt 的冷会话」
 * 给出的基线（`{ revision: 0 }`）。见 build() 里 R7 的注释。
 */
const PREFETCH_ASSISTANT_REVISION = 0

/** 启动后延迟多久开始预热，避开启动高峰。 */
const DEFAULT_DELAY_MS = 30000

/**
 * 单条快照的大小上限。
 *
 * 256 KB 是按「预热只取 5 条消息」估的，但 v68 之后预热改走与冷开一致的
 * 轮次窗口（3 轮），实测这些窗口 384 KB ~ 1.33 MB，于是 42 个目标里
 * 35 个被判 oversized 丢掉，大文件全部落回现场尾部读（73~266 ms）。
 *
 * 放到 3 MB：实测最大的 3 轮窗口约 1.33 MB，留一倍余量；
 * 配合把预算提到 8 MB，仍能放下 4~6 个大会话。
 * 极端会话（单个 tool/call 参数 25000 字符那种，实测 8.5 MB）依旧不缓存。
 */
const ENTRY_MAX_BYTES = 3 * 1024 * 1024

/** 预热期间每处理完一个会话就让出一次，避免连续占住主线程。 */
const YIELD_EVERY = 1

/**
 * 预热链路统一的显式结果形状。
 *
 * 预热是**尽力而为的旁路**：`warm()` 跑在 `setTimeout` 的 `void` 上，抛出就是
 * unhandledRejection，所以这里**不能抛**。但也**不许**再用 `undefined` / `-1`
 * 两种失败哨兵让调用方分不清「文件不可读」与「时间是 0」——统一成
 * `{ok:true,…}` / `{ok:false,reason}`，同一原因一个原因码，并各自计数进
 * `PREFETCH done` 聚合行。
 *
 * @typedef {{ok: true, key: string} | {ok: false, reason: string}} RevisionResult
 * @typedef {{ok: true, mtimeMs: number} | {ok: false, reason: string}} MtimeResult
 * @typedef {{ok: true, placed: boolean} | {ok: false, reason: string}} BuildResult
 */

/**
 * 预取缓存键：**与宿主 `fileRevision` 同维度的文件身份**（R9，2026-12-13）。
 *
 * 宿主 `stat.revision` = `dev:ino:size:mtimeNs:ctimeNs`
 * （dsh-session-persistence-jsonl `fileRevision`）。早先这里只用
 * `size:mtimeMs:ino`：`mtimeMs` 是浮点毫秒，文件系统时间戳粒度内
 * （NTFS 约 100 ns，但 `statSync` 的 mtimeMs 只保留到 1 ms 附近）**同 size 的
 * 重写**会被判成「没变」，于是 `lookup()` 把上一次的尾部窗口当作新鲜件交出去。
 *
 * 现在用 `bigint:true` 的 `statSync` 取 `mtimeNs`（毫秒与纳秒一并算）与 `ctimeNs`
 * （inode 变更时间：rename/替换/写盘都会推进它，能区分「同一秒内同 size 的重写」），
 * 再加上 `dev/ino/size`。这不是「缩短 TTL」，而是把键升到宿主同一身份维度。
 *
 * `ctimeNs` 在个别文件系统上可能缺失（stat 的 bigint 视图里恒有，但保守起见
 * 用 `?? '0'` 兜底并把该情况计入 `ctimeMissing`，命中仍按别的维度判）。
 *
 * @param {string} path - 日志文件路径。
 * @returns {RevisionResult} 显式结果；读不到时 `{ok:false, reason:'PREFETCH-STAT-REVISION-FAIL'}`。
 */
function revisionOf(path, onCtimeMissing) {
  try {
    const info = statSync(path, { bigint: true })
    const ctime = typeof info.ctimeNs === 'bigint' ? info.ctimeNs : undefined
    if (ctime === undefined && typeof onCtimeMissing === 'function') onCtimeMissing()
    return {
      ok: true,
      key: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs ?? info.mtimeMs}:${ctime ?? '0'}`,
    }
  } catch {
    return { ok: false, reason: 'PREFETCH-STAT-REVISION-FAIL' }
  }
}

/**
 * 读文件的最后修改时间，用于给预热目标排序。
 *
 * 不用 `persistence.list()` 的顺序：实测它按 session id 升序返回，
 * 照序构建 + 预算淘汰，最后留下的是 id 最大的一批随机会话，
 * 用户常用的那几个反而全被淘汰（实测 42 个目标只驻留 13 个，
 * 30e4ed5c / 67aa8cad / a84d0598 / 6e78a916 全部在中间被挤掉）。
 *
 * @param {string} path - 日志文件路径。
 * @returns {MtimeResult} 显式结果；读不到时 `{ok:false, reason:'PREFETCH-STAT-MTIME-FAIL'}`。
 */
function mtimeOf(path) {
  try {
    return { ok: true, mtimeMs: statSync(path).mtimeMs }
  } catch {
    return { ok: false, reason: 'PREFETCH-STAT-MTIME-FAIL' }
  }
}

/**
 * 让出一次主线程。
 * @returns {Promise<void>} 下一个宏任务。
 */
function yieldOnce() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * 从插件配置算出**冷开首屏**的目标宽度。
 *
 * 单一事实来源：`index.js` 的 `resolveMaxMessages` / `resolveTurnWindow` 与
 * `resolvePrefetchMessages`（预热）必须走**同一组默认值**，否则两边各自漂移时
 * 「预热窗口 vs 冷开窗口」的差值又会在无人察觉的情况下重现（2026-12-13 回归：
 * 2 vs 50）。`index.js` 依赖本模块（不能反向 import），所以判据放在这里，
 * 由 `index.js` 在命中时调用。
 *
 * 本函数**只读**配置，不碰缓存、不读盘。
 *
 * @param {object | undefined} config - `apply(ctx, config)` 收到的配置。
 * @returns {{maxMessages: number, turnWindow: number}} 冷开首屏的目标宽度。
 */
export function coldOpenWindowOf(config) {
  const maxMessages = typeof config?.maxMessages === 'number'
    && Number.isSafeInteger(config.maxMessages) && config.maxMessages > 0
    ? config.maxMessages
    : DEFAULT_MESSAGES
  const turnWindow = typeof config?.turnWindow === 'number'
    && Number.isSafeInteger(config.turnWindow) && config.turnWindow >= 0
    ? config.turnWindow
    : DEFAULT_TURN_WINDOW
  return { maxMessages, turnWindow }
}

/**
 * 尾巴对齐模式开关的安装期注册位（见 `installPrefetch.options.resolveTailAlignment`）。
 * 未安装 / 已 `stop()` 时为 `undefined`。
 */
let tailAlignmentResolver

/**
 * 当前安装的尾巴对齐模式（窗口起点必须是 `turn/start`）。
 *
 * 预取件与冷开共用同一宽度之后，`index.js:tryTailFirst` 命中块那条旧判据
 * `alignedOk`（「首事件是 turn/start」）反而成了**多余的门**：带门
 * (`prefetchDeliverableOf`) 的冷开交付**不看首事件类型**，而 `alignToTurnStart`
 * 在 `turnWindow > 0` 时**不保证**窗口从 `turn/start` 开始（最近几轮里没有
 * `turn/start` 时它返回 `undefined`，窗口保持按条数截断）。于是对齐模式的会话里，
 * 命中件会被 `drop` 掉、再现场读一遍——正确，但预热白做（命中率归零）。
 *
 * 注册器抛错按 `true`（保守：宁可多 drop 一次，也不让窄窗口直出）。
 *
 * @returns {boolean} 是否处于尾巴对齐模式。
 */
export function alignsToTurnStart() {
  if (typeof tailAlignmentResolver !== 'function') return true
  try {
    return tailAlignmentResolver() !== false
  } catch {
    return true
  }
}

/**
 * 预取快照能否**直接**当冷开首屏交付（`index.js:tryTailFirst` 的判据）。
 *
 * ## 为什么需要这个判据（2026-12-13，P1 回归）
 *
 * 预取件与冷开首屏共用同一个 `cursor`（文件末条 seq），但**窗口宽度是构建时
 * 的决定**——早先写死 2 条消息，命中预取的那次打开于是静默少 48 条消息。
 * 单靠「宽度相等」不够：`tail.messages` 是**实际**条数，一个 3 条消息的会话
 * 用 2 条窗口和用 50 条窗口截出来完全一样（宽度不同、内容相同）。
 * 所以判据是**构建期目标参数**逐项相容，而不是比较产物。四条，前两条是硬门：
 *
 *   0. `prefixComplete === true`——`fix/opening-prefix` 的契约：只有 true 才是
 *      「从 seq 0 起的合法前缀」；中段片带 `partialFrom = first`，说明
 *      `[0, partialFrom)` 缺失，**任何宽度下都不得当 opening 交付**；
 *   1. 标签恰好为 `prefetchTag === PREFETCH_TAG`（当前 4 = 宽度 + 前缀 + assistant 基线齐全）；
 *      `2`（只有宽度）/ `1` / 缺失 一律拒（合取：合并漏带字段的构建不会放行）；
 *   2. `prefetchMessages ≥ 当前 maxMessages`：窗口只许**更宽**，不许更窄；
 *   3. `prefetchTurns === 当前 turnWindow`：轮次策略必须相同（0 与非 0 是两种
 *      截断方式，不能互换）。
 *
 * 任一不满足 ⇒ `ok=false`，调用方必须 `drop(path)` 并走现场尾部读，
 * 绝不允许「窄窗口 / 中段片 + 同一 cursor」直出。
 *
 * 构建期的对称门在 `build()`：`prefixComplete !== true` 的尾部读结果**不写缓存**；
 * `lookup()` 再兜一次旧版本可能留下的无前缀字段条目。三处共用本条判据的字段语义，
 * 不另立第二套。
 *
 * @param {object | undefined} snapshot - `lookup()` 返回的预取快照。
 * @param {{strict?: boolean, maxMessages: number, turnWindow: number,
 *   assistantRevision?: number}} wants -
 *   本次冷开要用的目标宽度；`strict:true` 是**消费方的授权**（只在尾部优先路径
 *   传）——不传即 `ok=false`，这样「忘了接判据」的消费方会**退回现场读**，
 *   而不是继续直出窄窗口。`assistantRevision` 是宿主同一 opening 的
 *   `assistantStream.revision`（可选；给出时要求预取件与之相等，R7）。
 * @returns {{ok: boolean, reason: string}} 判据结果与原因码（进日志）。
 */
export function prefetchDeliverableOf(snapshot, wants) {
  if (snapshot === null || typeof snapshot !== 'object') return { ok: false, reason: 'not-object' }
  // 前缀完整性先于一切：中段片无论宽度多合适都不是「冷开首屏」。
  if (snapshot.prefixComplete !== true) {
    return {
      ok: false,
      reason: `partial-prefix(partialFrom=${String(snapshot.partialFrom ?? '?')})`,
    }
  }
  if (wants?.strict !== true) {
    return {
      ok: false,
      reason: 'consumer-not-strict(pass {strict:true} to authorize direct delivery)',
    }
  }
  if (snapshot === null || typeof snapshot !== 'object') return { ok: false, reason: 'not-object' }
  if (snapshot.prefetchTag !== PREFETCH_TAG) return { ok: false, reason: `untagged(tag=${String(snapshot.prefetchTag)})` }
  if (snapshot.assistantStream?.revision === undefined) return { ok: false, reason: 'no-assistant-baseline' }
  if (snapshot.type !== 'snapshot' || !Array.isArray(snapshot.records)) {
    return { ok: false, reason: 'shape' }
  }
  const builtMessages = snapshot.prefetchMessages
  const builtTurns = snapshot.prefetchTurns
  if (typeof builtMessages !== 'number' || !Number.isSafeInteger(builtMessages) || builtMessages <= 0) {
    return { ok: false, reason: 'messages-unknown' }
  }
  if (typeof builtTurns !== 'number' || !Number.isSafeInteger(builtTurns) || builtTurns < 0) {
    return { ok: false, reason: 'turns-unknown' }
  }
  const wantMessages = typeof wants?.maxMessages === 'number' ? wants.maxMessages : 0
  const wantTurns = typeof wants?.turnWindow === 'number' ? wants.turnWindow : 0
  if (wantMessages > 0 && builtMessages < wantMessages) {
    return { ok: false, reason: `narrower-than-cold(built=${builtMessages} want=${wantMessages})` }
  }
  if (builtTurns !== wantTurns) {
    return { ok: false, reason: `turn-policy-mismatch(built=${builtTurns} want=${wantTurns})` }
  }
  // 4. assistantStream 基线一致（R7）：客户端的增量校验是「严格 +1」，
  //    起点错 1 就会整条流判载体失败。消费方传宿主同一 opening 的 revision；
  //    不传（旧消费方）则跳过这一条——不改变既有放行面。
  const builtRevision = snapshot.assistantStream?.revision
  const wantRevision = wants?.assistantRevision
  if (typeof wantRevision === 'number' && builtRevision !== wantRevision) {
    return {
      ok: false,
      reason: `assistant-revision-mismatch(built=${String(builtRevision)} want=${String(wantRevision)})`,
    }
  }
  return { ok: true, reason: 'aligned' }
}

/**
 * 安装首屏预缓存。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {object | undefined} options.workspaceRegistry - `ctx.workspaceRegistry`，用于排除归档会话。
 * @param {object | undefined} options.projectionCache - `ctx.sessionProjectionCache`，取整份会话的投影基线。
 * @param {() => number} options.maxMessages - 返回每条快照保留的消息条数。
 * @param {() => number} [options.turnWindow] - 返回首屏窗口的轮数（0 表示按消息数截断）。
 * @param {() => number} [options.turnMinMessages] - 窗口消息数不足时再往前多吃一轮的阈值。
 * @param {() => number} [options.turnMaxTurns] - 最多吃到的轮数。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.budgetBytes - 内存上限。
 * @param {number | undefined} options.delayMs - 启动后延迟多久预热。
 * @param {(() => boolean) | undefined} [options.resolveTailAlignment]
 *   尾巴对齐模式开关（`index.js` 的 `resolveTurnWindow(config) > 0`）。安装期注册到
 *   本模块，供 `alignsToTurnStart` 判定**未挂接判据的旧消费方**：`index.js:tryTailFirst`
 *   的命中块只在 `alignedOk`（首事件是 turn/start）为真时请求服务，而带门
 *   (`prefetchDeliverableOf`) 的消费方**不看首事件类型**也照常交付。
 * @returns {{ lookup: Function, stop: Function, stats: Function }} 缓存接口。
 */
export function installPrefetch({
  persistence,
  workspaceRegistry,
  projectionCache,
  maxMessages,
  turnWindow,
  turnMinMessages,
  turnMaxTurns,
  diag,
  budgetBytes,
  delayMs,
  resolveTailAlignment,
  readTailOverride,
}) {
  // 绑定到本模块级注册表：`alignsToTurnStart` 是模块级导出（它要能在没有被消费方
  // 挂接判据时给出保守答案），只能经由注册表看到安装期配置。`ctx.effect` 的
  // teardown 会重新 install 一次（新的 `resolveTailAlignment`），这里后装覆盖前装。
  tailAlignmentResolver = typeof resolveTailAlignment === 'function' ? resolveTailAlignment : undefined

  /** path → { key, snapshot, bytes, at } */
  const cache = new Map()
  let usedBytes = 0
  let stopped = false
  let timer
  let hits = 0
  let misses = 0
  let built = 0
  let oversized = 0
  let buildMs = 0
  /** 失败/降级计数：按原因分别记，全部进 `PREFETCH done` 聚合行。 */
  let statRevisionFail = 0
  let statMtimeFail = 0
  let readThrow = 0
  let readNoTail = 0
  let listThrow = 0
  let buildThrow = 0
  let projectionThrow = 0
  let archivedUnreadable = 0
  let serveUnverified = 0
  /** `stat.bigint` 视图缺 `ctimeNs` 的次数（键退化成 `ctime=0`，其余维度仍在）。 */
  let ctimeMissing = 0
  /** 供 {@link revisionOf} 回调用：只计数一次原因，不刷日志。 */
  const noteCtimeMissing = () => { ctimeMissing += 1 }
  /** 尾部读返回「中段片」（`prefixComplete !== true`）而被**拒绝入缓存**的次数。 */
  let prefixIncomplete = 0
  /** 命中缓存但条目被判定不可交付（宽度/前缀判据不满足）而丢弃的次数。 */
  let deliverRejected = 0

  /**
   * 尾部读取的**测试缝**：默认就是 `readTailEventsFromFile`。
   *
   * 存在的理由不是「可配置」，而是让**离线探针**能在远端复现「预取件如何组装」
   * 这条链（`build()` → 标签 → `lookup()` → `prefetchDeliverableOf()`），
   * 而不必先生成一份能被 `collectWindow` 完整接受的 zstd 会话文件（那种文件
   * 要满足 header 帧 + 帧边界 + seq 稠密三条，手搓极易造出 `prefixIncomplete`）。
   * 生产路径不传它，行为与直接闭包引用完全一致。
   */
  const readTail = typeof readTailOverride === 'function' ? readTailOverride : readTailEventsFromFile
  const budget = typeof budgetBytes === 'number' && budgetBytes > 0
    ? budgetBytes
    : DEFAULT_BUDGET_BYTES
  const delay = typeof delayMs === 'number' && delayMs >= 0 ? delayMs : DEFAULT_DELAY_MS

  /**
   * 判断一个会话是否应该被缓存：正常会话且未归档。
   *
   * **只排除 `origin: 'subagent'`**，不排除 `parentSession`：
   * 带 `parentSession` 且 `isSeeded: true` 的是 **fork 出来的会话**
   * （用户从某会话分叉继续），它会出现在侧栏、能被点开，是正常会话。
   * 之前把 `parentSession !== undefined` 也当排除条件，导致 fork 会话
   * 全部漏出预热范围——实测一个 20 MB 的 fork 会话就是这样 MISS 的。
   * @param {object} record - `persistence.list()` 的条目。
   * @returns {boolean} 是否缓存。
   */
  function eligible(record) {
    const header = record?.header
    if (header === undefined || header === null) return false
    if (header.origin === 'subagent') return false
    const location = record.location
    if (typeof location?.path !== 'string') return false
    if (!location.path.endsWith('.jsonl.zstd')) return false
    // 归档会话不预热：用户不常打开它们，留着内存给常用的。
    // 注意：这一步必须留在 `try` 之前之后都不改语义——`archivedSessionIds` 抛错
    // 只是「降级多缓存几个」，不阻断预热（见下面的 `catch`）。
    try {
      const archived = workspaceRegistry?.archivedSessionIds
      if (archived !== undefined && archived !== null) {
        const id = header.id
        for (const entry of archived) {
          if (entry === id) return false
        }
      }
    } catch {
      // 拿不到归档状态 ≠ 未归档：这是降级（可能多缓存几个归档会话），必须计数留痕。
      archivedUnreadable += 1
      diag( //#FSP:05082
        `PREFETCH-DEGRADED reason=PREFETCH-ARCHIVED-UNREADABLE [PR05082]`
        + ` id=${typeof header.id === 'string' && header.id !== '' ? header.id : 'unknown'}`
        + ' assume=not-archived at=lib/prefetch.js:eligible',
      )
    }
    return true
  }

  /**
   * 预算内放入一条。
   *
   * 这里是「放不下就**拒绝**」，不是「放不下就淘汰最早插入的那条」。
   *
   * 淘汰式在预热里会做无用功：42 个目标全都构建（实测 5.5 s、`built=42/42`），
   * 然后一条条把先插入的挤出去，最终只剩 11 条。虽然预热现在按 mtime 从新到旧
   * 排序、被挤掉的是最旧的，结果侥幸正确，但代价是白解码 31 个会话。
   * 改成拒绝后，`build()` 返回 false，`warm()` 立刻停，只解码真正要留的那些。
   *
   * 单条大于整份预算时仍允许进（`cache.size === 0`），否则缓存永远是空的。
   *
   * @param {string} path - 缓存键。
   * @param {object} entry - 缓存条目。
   * @returns {boolean} 是否放进了缓存。
   */
  function put(path, entry) {
    const existing = cache.get(path)
    if (existing !== undefined) usedBytes -= existing.bytes
    if (usedBytes + entry.bytes > budget && cache.size > 0) {
      if (existing !== undefined) {
        cache.delete(path)
      }
      return false
    }
    cache.set(path, entry)
    usedBytes += entry.bytes
    while (usedBytes > budget && cache.size > 1) {
      // Map 保持插入顺序，第一条就是最久未使用（lookup 会重新 set）。
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined || oldestKey === path) break
      const oldest = cache.get(oldestKey)
      if (oldest !== undefined) usedBytes -= oldest.bytes
      cache.delete(oldestKey)
    }
    return true
  }

  /**
   * 为一个会话构建首屏快照。
   *
   * 单条体积有上限：实测个别会话的尾部窗口会因为超长的 tool/call 参数
   * 飙到 8.5 MB（一条 tool/call 的参数就有 25000 字符），
   * 那一条就吃掉整个预算、把其余会话全淘汰掉。所以超过上限的会话直接不缓存，
   * 让它走原来的尾部读——只损失那一个会话的加速，不影响其余 28 个。
   * @param {object} record - `persistence.list()` 的条目。
   * @returns {Promise<BuildResult>} 显式结果；`{ok:true, placed:false}` 表示预算已满需停止预热，
   *   `{ok:false, reason}` 表示本会话预热失败（已计数，继续下一个）。
   */
  async function build(record) {
    const path = record.location.path
    const revision = revisionOf(path, noteCtimeMissing)
    if (revision.ok !== true) {
      statRevisionFail += 1
      diag( //#FSP:05B4F
        `PREFETCH-SKIP reason=${revision.reason}`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} at=lib/prefetch.js:build`,
      )
      return { ok: false, reason: revision.reason }
    }
    const existing = cache.get(path)
    if (existing !== undefined && existing.key === revision.key) return { ok: true, placed: true }

    const start = performance.now()
    // 目标宽度在构建时**只读一次**：它既要传给尾部读，又要写进快照标签。
    // 两次调用之间若配置被改写，读出的窗口与标签就会对不上（标签是用来判宽度的，
    // 对不上等于标签失效）。
    const messagesTarget = maxMessages()
    const turnsTarget = typeof turnWindow === 'function' ? turnWindow() : 0
    let tail
    try {
      // 必须与冷开走同一套窗口参数：之前只传 maxMessages，
      // 于是预取窗口按「消息数硬截」切在某轮中间，冷开命中缓存后
      // 客户端看到的是半轮 + 缺 turn/start 的残片（实测 25 条 vs 应有的 435 条）。
      // 2026-12-13：`maxMessages` 本身也必须与冷开同口径（见 DEFAULT_MESSAGES）。
      tail = await readTail({
        path,
        maxMessages: messagesTarget,
        turnWindow: turnsTarget,
        turnMinMessages: typeof turnMinMessages === 'function' ? turnMinMessages() : 0,
        turnMaxTurns: typeof turnMaxTurns === 'function' ? turnMaxTurns() : 0,
      })
    } catch (error) {
      // 尾部读抛错（含 tail-read 的 `TAIL-FRAME-DECODE-*`）：显式失败，不许当成功。
      readThrow += 1
      diag( //#FSP:061DD
        `PREFETCH-SKIP reason=PREFETCH-READ-THROW [PR061DD]`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:build',
      )
      return { ok: false, reason: 'PREFETCH-READ-THROW [PR061DD]' }
    }
    const elapsedMs = performance.now() - start
    if (stopped) return { ok: true, placed: false }
    if (tail === undefined) {
      readNoTail += 1
      diag( //#FSP:063EE
        `PREFETCH-SKIP reason=PREFETCH-READ-NO-TAIL`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} at=lib/prefetch.js:build`,
      )
      return { ok: false, reason: 'PREFETCH-READ-NO-TAIL' }
    }

    // ---- 1) 前缀完整性：`prefixComplete=false` 的窗口**不许进缓存**（2026-12-13）----
    //
    // `readTailEventsFromFile` 在尾部切片模式下返回的是 `[first..cursor]` 的**中段片**
    // （文件大于窗口预算时必然发生）。`fix/opening-prefix` 给它加了显式契约：
    // `prefixComplete === true` 才代表「从 seq 0 起的合法前缀」，否则带
    // `partialFrom = first` 说明 `[0, partialFrom)` 缺失。
    //
    // 缓存是**跨 open 复用**的：一旦把不完整片存进去，之后任何一次冷开命中它，
    // 客户端就拿到一段「看起来像前缀、其实从中间开始」的 opening，且没有任何
    // 字段能分辨。所以判据放在**写缓存之前**，而不是命中时再兜。
    //
    // 只有显式 `true` 放行：undefined/false/拼错 一律按「不完整」处理（fail-closed）。
    if (tail.prefixComplete !== true) {
      prefixIncomplete += 1
      diag( //#FSP:068E7
        `PREFETCH-SKIP reason=PREFETCH-PREFIX-INCOMPLETE [PR068E7]`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` partialFrom=${String(tail.partialFrom ?? tail.events?.[0]?.seq ?? '?')}`
        + ` cursor=${String(tail.cursor)}`
        + ` path=${path} at=lib/prefetch.js:build`,
      )
      return { ok: false, reason: 'PREFETCH-PREFIX-INCOMPLETE [PR068E7]' }
    }

    // 整份会话的投影基线（sessionStats 等）。不带它，客户端只能按窗口折叠，
    // 99 轮的会话会显示成 2 轮。取不到（无记录/身份不符）时省略——那是**设计上的
    // 合法缺省**（不是失败）；只有取的过程抛错才算降级，单独计数。
    let projectionBlock
    try {
      const block = projectionCache === undefined || typeof projectionCache.cachedSnapshot !== 'function'
        ? undefined
        : projectionCache.cachedSnapshot(record.header)
      if (block !== null && typeof block === 'object'
          && typeof block.values === 'object' && block.values !== null
          && Object.keys(block.values).length > 0
          && Number.isFinite(block.asOfSeq)) {
        projectionBlock = { asOfSeq: block.asOfSeq, values: block.values }
      }
    } catch (error) {
      projectionThrow += 1
      diag( //#FSP:06E23
        `PREFETCH-DEGRADED reason=PREFETCH-PROJECTION-THROW [PR06E23]`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:build',
      )
    }

    const snapshot = {
      type: 'snapshot',
      header: record.header,
      cursor: tail.cursor,
      // ## 预取件的**身份标签**（不发给客户端）：`prefetchOnly` + 实际窗口宽度
      // 只供 `index.js:tryTailFirst` 判「能不能当冷开首屏」，与用户面无关。
      // 同一 `cursor` 在不同窗口宽度下代表的内容不同，消费方必须能看见宽度。
      /**
       * 本快照出自预热缓存、宽度只有 `messages/turns` 条。
       * @type {boolean}
       */
      prefetchOnly: true,
      /**
       * 标签版本：消费方据 `4` 判定「宽度 + 前缀 + assistant 基线齐全」；**其它值一律拒绝直出**
       *（`3` = 无 assistant 基线判据、`2` = 只有宽度、`1`/缺失 = 更旧）。版本号是**合取**的一部分：合并进
       * `fix/opening-prefix` 后漏带 `prefixComplete` 的构建不会静默放行。
       */
      prefetchTag: PREFETCH_TAG,
      /** 磁盘前缀是否完整（`prefixComplete===true` 才可能进缓存）。 */
      prefixComplete: true,
      /** 前缀完整时的起点（恒为 `0`；缺失区间用 `partialFrom` 表达）。 */
      partialFrom: undefined,
      /** 构建时的目标消息条数（`maxMessages()` 的返回值）。 */
      prefetchMessages: messagesTarget,
      /** 构建时的目标轮数（`turnWindow()` 的返回值；0 = 按消息数截断）。 */
      prefetchTurns: turnsTarget,
      /** 窗口**实际**装下的消息条数（对齐/截断之后）。 */
      prefetchWindowMessages: tail.messages,
      /** 窗口**实际**装下的轮数。 */
      prefetchWindowTurns: tail.turns,
      records: tail.events.map(event => ({ type: 'event', event })),
      hasMore: tail.hasMore,
      // ## R7（2026-12-13）：`revision` 与宿主语义一致
      //
      // 宿主 `WebController.follow` 的 opening 里 `assistantStream` 是
      // `SessionAssistantStreamAccumulator.snapshot()`：**该会话实时 attempt 的累积器**
      // revision（无 attempt 时为 `{ revision: 0 }`，assistant-stream.ts:39）。
      // 客户端的 `SessionEventStream.follow` 把它记成 `assistantRevision`，之后每来一个
      // `assistant-stream` 帧都要求 `frame.revision === assistantRevision + 1`（严格 +1），
      // 不符即判 `RemoteStreamCarrierError` 并重连——**与具体数值无关，只与起点一致有关**。
      //
      // 预取是**离线**构建的（构建时该会话不可能有实时 attempt：`eligible()` 只收
      // 未归档普通会话，能出首屏的必然是冷会话），所以 0 就是宿主会给出的值；
      // 硬编码 0 与「读宿主值」在无 attempt 时**同值**。为防宿主将来给冷 opening
      // 一个非 0 的起点，判据在 `prefetchDeliverableOf` 的第 4 条里复核：宿主同一
      // opening 的 revision 由消费方传入 `wants.assistantRevision`，不等即拒绝直出
      // （退回现场路径由宿主自己的 opening 决定 revision）。
      assistantStream: { revision: PREFETCH_ASSISTANT_REVISION },
      // 与冷开快照一致：带上投影缓存的整份会话统计，而不是留空。
      ...projectionBlock === undefined ? {} : { projections: projectionBlock },
    }

    // ## 红线 1（2026-12-14）：窗口尺寸闸门**前置**到缓存之前，且不额外复制
    //
    // 这里测的是「这条窗口快照有多大」——用 `tail.trimmedKB/rawKB`（尾部读自己已经
    // 统计过的字节数，`lib/tail-read.js` 在裁剪前后各 stringify 一次得到）**代替**
    // 对整条 snapshot 再 `JSON.stringify` 一遍。后者在 `_fastLoad` 的 8.5 MB 大会话上
    // 要额外产生一份完整字符串（可达数十 MB 的瞬时分配），只是为了拿一个数字。
    // 现在：先用**已有**的 KB 数粗判，只有落在 `ENTRY_MAX_BYTES` 附近（>0.8×）才
    // 精确 stringify 一次确认；否则直接按「可放」处理。判定口径不变（阈值仍是
    // `ENTRY_MAX_BYTES`），分配量与 CPU 只减不增。
    const approxBytes = Math.max(
      Number(tail.trimmedKB) || 0,
      Number(tail.rawKB) || 0,
    ) * 1024 + 2048
    const needExact = approxBytes > ENTRY_MAX_BYTES * 0.8
    const bytes = needExact ? Buffer.byteLength(JSON.stringify(snapshot)) : approxBytes
    // 单条超过上限就不缓存：它会把预算整块吃掉、挤掉其余会话。
    if (bytes > ENTRY_MAX_BYTES) {
      oversized += 1
      diag(`PREFETCH skip-oversized ${record.header.id} ${(bytes / 1024).toFixed(0)}KB`) //#FSP:0810A
      return { ok: true, placed: true }
    }
    // put 放不下（预算已满）时返回 false，预热据此立刻停止，不再白解码后面的会话。
    if (stopped) return { ok: true, placed: false }
    if (put(path, { key: revision.key, snapshot, bytes, at: Date.now() }) === false) {
      return { ok: true, placed: false }
    }
    built += 1
    buildMs += elapsedMs
    return { ok: true, placed: true }
  }

  /**
   * 预热：列出会话，挑出合格的，按最近修改时间从新到旧逐个构建。
   *
   * 预算满了就**停**，而不是继续构建再让 `put()` 把最早插入的挤出去：
   * 后者会让最终驻留变成「id 最大的一批」，与用户实际会打开的会话无关。
   * 排序后先构建的就是最近用过的会话，预算恰好花在它们身上。
   *
   * @returns {Promise<void>} 全部完成（或预算耗尽）。
   */
  async function warm() {
    if (stopped) return
    // 本次预热的目标宽度（进 `PREFETCH done` 回显；取值失败不阻断预热）。
    let windowMessages = '?'
    let windowTurns = '?'
    try {
      windowMessages = typeof maxMessages === 'function' ? maxMessages() : 0
      windowTurns = typeof turnWindow === 'function' ? turnWindow() : 0
    } catch {
      // 诊断字段：拿不到就保持 '?'。
    }
    let records
    try {
      records = await persistence.list()
    } catch (error) {
      // 列不出会话 = 本次预热整体作废：显式失败 + 聚合出口（不是静默 return）。
      listThrow += 1
      diag( //#FSP:0878B
        `PREFETCH-SKIP reason=PREFETCH-LIST-THROW [PR0878B]`
        + ` cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:warm',
      )
      diag(`PREFETCH done reason=PREFETCH-LIST-THROW [PR08853] built=0 skipListFail=${listThrow}`) //#FSP:08853
      return
    }
    if (stopped) return
    const eligibleRecords = (Array.isArray(records) ? records : []).filter(eligible)
    // 一次 statSync 换排序键；build() 里 revisionOf() 还会再 stat 一次，
    // 42 个小文件合计不到 1 ms，不值得为此改结构。
    //
    // 排序键取不到（`PREFETCH-STAT-MTIME-FAIL`）时**不参与预热**：这种会话在
    // `build()` 里也必然过不了 `revisionOf`，塞个 -1 假值只是把失败藏起来。
    const targets = []
    for (const record of eligibleRecords) {
      const mtime = mtimeOf(record.location.path)
      if (mtime.ok !== true) {
        statMtimeFail += 1
        diag( //#FSP:08B5D
          `PREFETCH-SKIP reason=${mtime.reason}`
          + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
          + ` path=${record.location.path} at=lib/prefetch.js:warm`,
        )
        continue
      }
      targets.push({ record, mtime: mtime.mtimeMs })
    }
    targets.sort((left, right) => right.mtime - left.mtime)
    const ordered = targets.map(item => item.record)
    diag(`PREFETCH begin targets=${ordered.length} skippedStatMtime=${statMtimeFail}`) //#FSP:08D14
    let processed = 0
    let skippedBudget = 0
    for (const record of ordered) {
      if (stopped) return
      let outcome
      try {
        outcome = await build(record)
      } catch (error) {
        // build 内部未预期的抛出（理论上不该有）：显式失败 + 计数，不许当成功。
        buildThrow += 1
        diag( //#FSP:08ECD
          `PREFETCH-SKIP reason=PREFETCH-BUILD-THROW [PR08ECD]`
          + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
          + ` cause=${String(error?.message ?? error).slice(0, 160)}`
          + ' at=lib/prefetch.js:warm',
        )
        outcome = { ok: false, reason: 'PREFETCH-BUILD-THROW [PR08ECD]' }
      }
      processed += 1
      if (processed % YIELD_EVERY === 0) await yieldOnce()
      // 预算已满：目标按 mtime 从新到旧排过序，后面只会更旧，直接停。
      if (outcome.ok === true && outcome.placed === false) {
        skippedBudget = ordered.length - processed
        break
      }
    }
    if (stopped) return
    const avg = built === 0 ? 0 : buildMs / built
    diag( //#FSP:091D1
      `PREFETCH done built=${built}/${ordered.length} oversized=${oversized}`
      + ` window={messages:${windowMessages},turns:${windowTurns}}`
      + ` skippedBudget=${skippedBudget}`
      + ` skipReadThrow=${readThrow} skipNoTail=${readNoTail}`
      + ` skipStatRevision=${statRevisionFail} skipStatMtime=${statMtimeFail}`
      + ` skipListFail=${listThrow} skipBuildThrow=${buildThrow}`
      + ` projectionDegraded=${projectionThrow} archivedUnreadable=${archivedUnreadable}`
      + ` servedUnverified=${serveUnverified}`
      + ` prefixIncomplete=${prefixIncomplete} deliverRejected=${deliverRejected}`
      + ` ctimeMissing=${ctimeMissing}`
      + ` used=${(usedBytes / 1024).toFixed(0)}KB entries=${cache.size}`
      + ` avgBuild=${avg.toFixed(2)}ms`,
    )
  }

  /**
   * 查缓存。
   * @param {string} path - 日志文件路径。
   * @returns {object | undefined} 命中且 revision 一致时返回快照；未命中/无法验证新鲜度时 undefined。
   */
  function lookup(path) {
    const entry = cache.get(path)
    if (entry === undefined) {
      misses += 1
      return undefined
    }
    const revision = revisionOf(path, noteCtimeMissing)
    if (revision.ok !== true) {
      // 身份读不出来 ⇒ 无法证明快照仍新鲜：**拒绝**返回旧内容（fail-closed）并留痕。
      // 早先是拿 `undefined !== entry.key` 顺带当"文件变了"处理，失败被混进常规 miss。
      serveUnverified += 1
      cache.delete(path)
      usedBytes -= entry.bytes
      misses += 1
      diag( //#FSP:097EF
        `PREFETCH-LOOKUP-REJECT reason=${revision.reason}`
        + ` path=${path} entries=${cache.size} at=lib/prefetch.js:lookup`,
      )
      return undefined
    }
    if (revision.key !== entry.key) {
      // 文件变了：立刻作废，绝不返回旧内容。
      cache.delete(path)
      usedBytes -= entry.bytes
      misses += 1
      return undefined
    }
    // ## 命中时再验一次前缀完整性（防御深度）：构建期已拒绝 `prefixComplete!==true`，
    // 但缓存条目可能来自**更旧的插件版本**（热重载前写进去的），那时没有这个字段。
    // 这类条目既不能交付也不能留着占预算：丢弃 + 计数，调用方按 miss 处理。
    if (entry.snapshot?.prefixComplete !== true) {
      deliverRejected += 1
      cache.delete(path)
      usedBytes -= entry.bytes
      misses += 1
      diag( //#FSP:09B6C
        `PREFETCH-LOOKUP-REJECT reason=PREFETCH-PARTIAL-ENTRY [PR09B6C]`
        + ` partialFrom=${String(entry.snapshot?.partialFrom ?? '?')}`
        + ` tag=${String(entry.snapshot?.prefetchTag)} path=${path} at=lib/prefetch.js:lookup`,
      )
      return undefined
    }
    // 命中后重新插入以维持 LRU 顺序。
    cache.delete(path)
    cache.set(path, entry)
    hits += 1
    return entry.snapshot
  }

  // 启动预热：延迟执行，避开启动高峰。
  // 安装期就把目标宽度读出来（只做诊断回显）：**没有这一行**时，一个被写成 2 的
  // 窗口与正确的 50 在日志上完全同形，而它们的外观差异（少 48 条消息）又没有
  // 任何其他信号可查（2026-12-13 回归就是这么藏住的）。
  let armedMessages = '?'
  let armedWindow = '?'
  try {
    armedMessages = typeof maxMessages === 'function' ? String(maxMessages()) : 'const'
    armedWindow = typeof turnWindow === 'function'
      ? `turns=${turnWindow()} min=${typeof turnMinMessages === 'function' ? turnMinMessages() : 0} max=${typeof turnMaxTurns === 'function' ? turnMaxTurns() : 0}`
      : '-'
  } catch {
    // 配置读取器抛错不阻止安装：诊断回显只是可观测性，不是功能。
  }
  timer = setTimeout(() => {
    timer = undefined
    void warm()
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()

  // 成功安装必须留证：`PREFETCH begin/done` 只在真正开始预热后才有，
  // 若 `persistence.list` 在某版宿主里改名，会一条日志都没有。
  diag( //#FSP:0A1A9
    `PREFETCH-ARMED messages=${typeof maxMessages === 'function' ? 'fn' : 'const'}`
    + ` targetMessages=${armedMessages} window=${armedWindow}`
    + ` budget=${(budget / 1048576).toFixed(0)}MB delay=${delay}ms`
    + ` list=${typeof persistence?.list === 'function' ? 'ok' : 'MISSING'}`
    + ` archived=${workspaceRegistry === undefined ? 'off' : 'on'}`,
  )

  return {
    lookup,
    /** 丢弃单条缓存：窗口不合格（未对齐到 turn/start）时用。 */
    drop(path) {
      const entry = cache.get(path)
      if (entry === undefined) return
      usedBytes -= entry.bytes
      cache.delete(path)
    },
    /** 仅清空当前预热缓存（保留后续运行能力），供堆压力泄压调用。 */
    clear() {
      if (cache.size === 0) return
      const cleared = cache.size
      const freed = usedBytes
      cache.clear()
      usedBytes = 0
      diag(`PREFETCH-CLEAR entries=${cleared} freed=${(freed / 1048576).toFixed(1)}MB`) //#FSP:0A531
    },
    /** 停掉未开始的预热并清空缓存。 */
    stop() {
      // 卸载时摘掉对齐注册位：否则旧 fiber 的清理晚于新 fiber 安装时，
      // 会留下一个指向上一份配置的注册器（HMR 下常见）。
      tailAlignmentResolver = undefined
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      cache.clear()
      usedBytes = 0
    },
    /** 读取统计，供诊断输出。失败/降级分原因计数与 `PREFETCH done` 行同源。 */
    stats() {
      return {
        hits,
        misses,
        built,
        entries: cache.size,
        usedBytes,
        statRevisionFail,
        statMtimeFail,
        readThrow,
        readNoTail,
        listThrow,
        buildThrow,
        projectionThrow,
        archivedUnreadable,
        serveUnverified,
        prefixIncomplete,
        deliverRejected,
        ctimeMissing,
      }
    },
  }
}

/** 供外部读取的默认值，便于文档与配置保持一致。 */
export const PREFETCH_DEFAULTS = {
  messages: DEFAULT_MESSAGES,
  budgetBytes: DEFAULT_BUDGET_BYTES,
  delayMs: DEFAULT_DELAY_MS,
}
