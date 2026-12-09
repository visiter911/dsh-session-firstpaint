/**
 * 会话窗口化 v4-dual（稀疏化 + 双窗 + 按区间读取）：活跃会话只驻留尾部事件。
 *
 * ## 当前状态（2026-12-06 清账后，必须与代码一致）
 *
 * | 项 | 状态 |
 * |---|---|
 * | 尾窗 / 上翻窗 / 区间读 | 已实装，见下文 |
 * | 清宿主 `coldLogMemo` 与观测缓存 | **已移除**，理由见「为什么不再清持有者」 |
 * | 默认 | 关闭（需 config `windowEnabled: true`） |
 *
 * ## 实测依据（2026-12-05，会话 session-c6fe563f，88,499 事件 / 65.92 MB zstd）
 *
 * | 项 | 数值 |
 * |---|---|
 * | `session.log` 序列化 | **208.59 MB** |
 * | `derived`（消息缓存 750 条） | **1.52 MB**（占 log 的 0.7%） |
 * | `surface.nodes`（753 个） | **4 KB** |
 * | 尾部 2000 条 log | **3.15 MB** |
 * | **净可省** | **约 205 MB / 会话** |
 * | 全量解压+解析 | 5,992 ms |
 * | 只读尾部 4 MB 并解压 | 449 ms |
 *
 * 热路径实测（窗口化后不受影响）：
 *   deriveMessages x100 = 2.5 ms  /  eventAt x1000 = 0.2 ms  /  surface.nodes x100 = 0.0 ms
 *
 * ## 为什么不用「重建 SurfaceManager」
 *
 * 早期做法 `new SurfaceManager(log, start, projections)` 实测崩溃：
 *
 *     surface replace: start seq 84959 not found in surface
 *
 * 重建会从窗口起点重放整段窗口，而窗口内的 `replace` 引用了已被截掉的更早节点。
 * 窗口本身不自洽，无法独立重放。
 *
 * ## 为什么不用「截断 + baseSeq 偏移」
 *
 * 截断数组后 `seq = log.length` 会变成窗口长度，必须 patch 八处：
 * `get seq` / `eventAt` / `snapshotEvents` / `append` / `#appendEvents` /
 * `#appendRecord` / `headerFoldSeq` / `contextFoldSeq` / `toolHistorySeq`。
 * 而 `#appendEvents` / `#appendRecord` 是**私有方法，无法从外部 patch**，
 * 一旦走到批量追加就会写错 seq。
 *
 * ## 采用方案：稀疏化（保留数组长度，清空旧槽）
 *
 * 把 `log[0 .. start-1]` 逐槽置为 `undefined`，**数组长度不变**。于是：
 *
 * | 项 | 结果 |
 * |---|---|
 * | `seq = log.length` | 天然等于真实总数，**无需 patch** |
 * | `append` / `#appendEvents` / `#appendRecord` | 宿主原生逻辑就正确 |
 * | `SurfaceManager._processDelta` | `_lastProcessedSeq === baseSeq + len - 1`，恰好取等，不重放 |
 * | `surface.nodes` / `derived` / `toolHistory` | 预热后完全不变 |
 * | 代价 | 保留 N 个数组槽位（88499 × 8B ≈ 697 KB） |
 *
 * 实测（_window-sparse.mjs，10/10 通过）：
 *   heapUsed **531.2 MB → 18.2 MB**，log 序列化 210.29 MB → 4.19 MB，
 *   `seq`/`append`/`SurfaceManager`/`derived`/`toolHistory` 全部原生正确。
 *
 * ## 兜底的两处**不够**（发消息报错的根因）
 *
 * 稀疏化后 `log[i]` 在窗口外是 `undefined`。表面看宿主只有两处按 seq 索引：
 *
 * | 位置 | 宿主写法 | 处理 |
 * |---|---|---|
 * | `eventAt(seq)` | `return this.log[seq]` | 命中空洞时按区间读盘 |
 * | `snapshotEvents(from,to)` | `this.log.slice(from,to)` | 结果含空洞时按区间补 |
 *
 * 但 `SurfaceManager.planSurfaceEvent` 里还有**四处闭包直接读 `events[index]`**，
 * 绕过这两个方法：
 *
 * | 位置 | 读什么 | 空洞后果 |
 * |---|---|---|
 * | `:340` `assertDeveloperHeader` | `read(headerSeq)` | 抛 `headerSeq must reference an earlier request/header` |
 * | `:399` `assertToolResultRewrite` | `read(originalSeq)` | 抛 `must target a current tool/result` |
 * | `:422` `assertSystemHeadRewrite` | `read(state.nodes[0])` | 抛 `node 0 holds the system prompt` |
 * | `:1763` `deriveMessages` | `this.log[seq]` | 抛 `reading 'seq'` |
 *
 * 第一项就是「开启插件后发消息报错」——`developer/message` 带 `tool-addition` 时
 * 追加消息，宿主要回读那条更早的 `request/header` 校验工具定义（已用真实会话复现）。
 *
 * 因此本模块**不是**只保留尾部连续窗，而是「尾部窗 + 额外保留集」
 * （{@link computeWindow}）：`request/header` 与 `surface.nodes` 的每个 seq
 * 即便落在窗口外也留在 `log` 里。真实会话 95,700 条里额外保留 212 条，
 * 清掉 93,500+ 条（97.7%），收益基本不受影响。
 *
 * ## 双滑窗 + 按区间读取（v4）
 *
 * | 窗口 | 位置 | 大小 | 用途 |
 * |---|---|---|---|
 * | **尾部窗**（`Session.log`） | `[seq - windowEvents, seq)` | 固定 2000 | 热路径、首屏、上下文、用量 |
 * | **保留集**（仍在 `Session.log`） | 被直接索引的旧事件 | 约 200 条 | 发消息校验、deriveMessages |
 * | **上翻窗**（`st.ranges`） | 用户翻到哪加载哪 | 每段 4000，最多 2 段 | 用户往回翻历史 |
 *
 * 命中真空洞时从磁盘**按区间**读（`lib/range-reader.js`），只解压涉及的那些帧。
 *
 * 实测（session-c6fe563f，95,700 事件 / 70 MB）：
 *
 * | 场景 | 耗时 | 结果 |
 * |---|---|---|
 * | GUI 首屏 `paginate(maxMessages=50)` | — | 2001 条，空洞 0 |
 * | 用量 `assistantOutput` | — | 尾部 500 条，空洞 0 |
 * | 用户翻一页（1500 条） | **130 ms** | 空洞 0 |
 * | 单条 `eventAt` | **120 ms** | 正确 |
 * | 整段 `snapshotEvents(0,seq)`（fork / 标题） | **8.2 s** | 空洞 0 |
 *
 * 整段读取慢是**明确取舍**：它必须解压整份文件。v3 的做法是一次全量解压并把
 * 235 MB 装回堆里（峰值 1,955→3,428 MB，逼近 4,192 MB 上限后 OOM）；v4 分
 * {@link WIDE_FILL_PASSES} 轮、每轮 {@link RANGE_CHUNK} 条，峰值不升但耗时相近。
 * fork / 标题生成本来就少，宁可慢也不炸。
 *
 * 若未注入 `rangeRead`，打 `WINDOW-HOLES` 并保持降级；整段读取补不满时打
 * `WINDOW-HOLE-WIDE` ——**明确降级，绝不静默给错数据**。
 *
 * ## 不清宿主缓存（硬规则）
 *
 * 事件对象除 `Session.log` 外还被 `persistence.coldLogMemo` 与
 * `sessionQuery._observations.cache` 持有，只清 `Session.log` 降不下内存。
 * 但**不能删这两处**：删掉后没有任何机制持有全量事件，宿主只能反复重解码。
 * 线上实测 `PROFILE-OPEN` 从 22 次/28 分钟涨到 482 次/7.4 分钟，进程在
 * heap 3,865 MB 处 OOM 崩溃。
 *
 * 因此内存收益只依赖尾窗本身，不清任何宿主缓存。
 *
 * ## 安全设计
 *
 * - **默认关闭**：需 config `windowEnabled: true`（或环境变量 `DSH_FIRSTPAINT_WINDOW=1`）
 * - 只对大会话生效（< {@link MIN_EVENTS} 不处理）
 * - 保留集覆盖所有被宿主直接索引的旧事件（见 {@link computeWindow}）
 * - 清槽前先预热全部派生缓存；任何失败立刻全量还原
 * - `stop()` 完整还原（从回盘缓存重建，或直接标记失效）
 *
 * ## fork / restore 快路径（v5，`fastRestore`，默认开）
 *
 * 与窗口化**正交**的一个优化：把 `SessionStore.prepare(seed)` 里「深拷贝 + 深冻结」
 * 那一步整个跳过，`fork` / `create(seed)` 一并受益。
 *
 * ### 为什么可以在 prepare 层做
 *
 * `SessionStore.create` 只是 `prepare` + `enter` + `announce`；
 * `SessionStore.fork` 只是 `buildForkSeed` + `create`。所以只要在 `prepare` 里换成
 * 宿主的 restore 通道即可：
 *
 *     现状：Session.create(id, seed, header, n, projections)
 *           → new Session(..., "snapshot") → 逐条 snapshotJsonValue + deepFreeze
 *     快路径：Session.fromRestore(id, seed, header, n, "shared-frozen", projections)
 *           → 逐条只做 assertSessionEventEnvelope / seq 连续性 / surface 校验
 *
 * `Session.fromRestore` 的 docstring 明确写 **"validated WITHOUT COPYING OR
 * FREEZING events"**，即只跳过拷贝与冻结，其余校验照做（`validateRestoredSessionHeader`
 * 甚至比 `snapshotSessionHeader` 更严）。
 *
 * 实测（100,001 条真实形态事件，见 `tools/probe-fast-restore.mjs`）：
 * `store.fork()` 1,097 ms → **约 55 ms**。
 *
 * ### 为什么不是「只加一个 eventState」
 *
 * `prepare` 的 eventState 分支把 `options.meta` **当成完整 header** 直接交给
 * `validateRestoredSessionHeader`。而 `fork()` 传的 meta 只有 `{cwd, isSeeded}`，
 * 实测立刻抛 `session header version must be 4, got undefined`。
 * 硬要在 prepare 里造 header 就得自己复刻「id 铸造 + header 组装」两段宿主内部逻辑，
 * 宿主一改就静默错位。
 *
 * 所以改成拦截 `Session.create` 静态方法：那里 id、完整 header、
 * `inheritedEventCount`、projections 全都已经由宿主自己算好，插件只决定
 * 「用 create 还是 fromRestore」，不参与任何构造。
 *
 * ### 判定：什么时候可以共享（关键安全条件）
 *
 * `shared-frozen` 的契约是「seed 里每个事件要么由本会话独占，要么其共享部分已深冻结」。
 * fork 的 seed（`buildForkSeed`）恰好是两段：
 *
 *     前缀 [0, n)   父会话 log 里的事件对象引用（共享 → 必须已冻结）
 *     尾部 [n, len) buildForkSeed 现场合成的 session/end-seed + openTurnClosers
 *                   （独占的新对象；实测未冻结：`data.message` 被 repair 深冻结，
 *                    但事件对象与 data 本身没有）
 *
 * 实测尾部就是**连续未冻结后缀**（100,001 条 seed 里只有 tail[100001..100002] 两条）。
 * 于是判定规则：
 *
 * 1. 从头扫到第一个未冻结事件；若全冻结 → 直接用（零额外成本）。
 * 2. 未冻结的必须**恰好是一段后缀**（中间再出现冻结事件就说明来源不明 → SKIP），
 *    且长度 ≤ {@link FAST_RESTORE_TAIL_LIMIT}。
 * 3. 这段后缀**克隆 + 深冻结**（JSON 往返校验 + `freezeStoredEvent`），
 *    绝不原地冻结调用方的对象。
 *
 * 判据用 `isEventFrozen`（顶层 + `data`），与 `lib/fast-load.js` 的零拷贝判据一致：
 * 宿主所有写入路径（`createAppendEvent` 的 `deepFreeze`、
 * `persistence` 的 `freezeStoredEvents`）都是**深**冻结，
 * 所以「顶层 + data 冻结」等价于「整图冻结」。冻结后的图不可能再被改成半冻结
 * （冻结对象无法增删属性、也无法把子节点换成可变对象），因此这个判定是稳定成立的。
 *
 * ### 已知差异（与 snapshot 通道相比，全部无正文影响）
 *
 * | 差异 | 说明 |
 * |---|---|
 * | 尾部多一条 `session/end-seed {}` | restore 通道在「最后一条不是 end-seed」时会补一条 resume 标记；宿主自己恢复任何会话时同样会补，属于宿主既有行为 |
 * | `firstLifecycleSeq` = log.length | 不再等于 inheritedEventCount（宿主注释：「restored Session starts after its complete stored prefix」）。影响 `session-telemetry` 的 handoff 起点：fork 的合成 closer 不再上报 telemetry |
 * | 跳过 `snapshotJsonValue` 的逐值校验 | 只在尾部 ≤64 条上由本模块自己做 JSON 往返校验补上；前缀是父会话已入库事件，本身即 JSON |
 *
 * 两类差异都不落在正文（`deriveMessages`）上——probe 用
 * `isDeepStrictEqual` 逐字节对比过快路径与基线的正文与 surface 节点。
 *
 * 出问题可单独关掉：config `fastRestore: false`（或环境变量
 * `DSH_FIRSTPAINT_FAST_RESTORE=0`），窗口化不受影响。
 */

import { isDeepStrictEqual } from 'node:util'

import { freezeStoredEvent, isEventFrozen, prototypeWith, shortId } from './utils.js'
import {
  COMPACT_MIN_EVENTS,
  DEFAULT_COMPACT_LRU_CAPACITY,
  compactRecordOfSession,
  isCompactLogContainer,
  isDenseEventContainer,
  registerCompactRecord,
  unregisterCompactRecord,
} from './compact-view.js'
import { installTitleFast } from './title-fast.js'
import {
  FULL_EVENT_TYPES,
  hasSyntheticId,
  isSkeletonEvent,
  isSlimmedEvent,
  markSkeleton,
  markSlimmed,
  skeletonizeEvent,
  skeletonSourceOf,
  recordProvenance,
} from './slim-events.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.windowedLog.v3')

/**
 * 会话窗口状态（不可枚举，挂实例上）。
 *
 * 用 `Symbol.for` 而不是模块内 `Symbol`：热重载后新旧模块要认同一份状态，
 * 否则旧会话的窗口状态在新模块里查不到（和 `MARKERS` 是同一个理由）。
 * 顺带让 `test.mjs` / 探针能读到 `ranges`、`rangesBudget` 做硬上限断言。
 */
const STATE = Symbol.for('dsh.sessionFirstpaint.windowState')

/** 低于这个事件数不窗口化（收益不足以抵消风险）。 */
const MIN_EVENTS = 3000

/** 默认窗口大小（事件数）。实测 2000 条约 3.15 MB。 */
const DEFAULT_WINDOW_EVENTS = 2000

/**
 * 上翻窗单段区间大小（事件数）。
 *
 * 用户往回翻一页时，`paginate` 实际扫描约 1,500 条（实测 maxMessages=50 →
 * 1,477 条）。取 4000 让左右各留一半余量，同时保证 `rangeRead` 只解
 * 约 1900 帧（实测 ~100 ms）。
 */
const RANGE_CHUNK = 4000

/**
 * 单条 `eventAt` 命中空洞时读多少条。
 *
 * 单条读拉整块 {@link RANGE_CHUNK} 实测要 589 ms，而绝大多数单条调用只读它自己。
 * 取 256 条：实测 5~20 ms，且相邻 read 能复用同一块。
 */
const EVENT_RANGE_CHUNK = 256

/**
 * 上翻窗最多保留几段。
 *
 * 用户在一次浏览里通常只会来回一两页，保留 2 段（新旧各一）足够；
 * 超出就释放最旧的，保证内存占用是「尾部窗 + 最多 2 段」。
 */
const MAX_RANGES = 2

/**
 * 整段历史回填的最大轮数。
 *
 * `fork` / 标题生成会请求 `snapshotEvents(0, seq)`，即整段历史。单轮只补
 * {@link RANGE_CHUNK} 条，真实会话 95,000 条需要约 24 轮。上限设为 40 轮
 * （≈16 万条）足够覆盖；超出时停止并打 `WINDOW-HOLE-WIDE`，不静默给空洞。
 */
const WIDE_FILL_PASSES = 40

/**
 * 整段回填时允许的上翻窗段数上限。
 *
 * ## 为什么从 32 降到 8（2026-12-07 硬指标）
 *
 * 早先设为 32 且「回填完成后不主动收缩」。代价可以从常量算出来：
 *
 *     32 段 × 4000 条/段 × 2.7 KB/条 ≈ 345 MB
 *
 * 也就是**一次 fork 或标题生成就能把整份历史装回堆里**，而且永不释放——
 * 常驻内存随会话规模持续上涨，正是用户点名禁止的结构。
 *
 * 现在两道保险：
 *   1. 段数上限降到 8（32K 条 ≈ 86 MB 峰值），只覆盖单次调用所需
 *   2. `snapshotEvents` 整段路径在 **finally 里 `releaseRanges(st, true)`**，
 *      用完立刻放掉（见 {@link releaseRanges} 的说明）
 */
const WIDE_MAX_RANGES = 8

/**
 * 上翻窗**总字节**预算（默认 64 MB）。
 *
 * 段数上限挡不住「段少但每段巨大」的情形（一个 4000 条的大事件段可能就 40 MB）。
 * 所以再加一道总字节闸：超出就从最旧的段开始丢，至少保留 1 段保证本次读取有效。
 *
 * 64 MB 的依据：正常上翻一页实测 0.7~2.9 MB，2 段最多 6 MB；
 * 留到 64 MB 已经覆盖 10 倍余量，同时把「意外长期驻留」封顶在 64 MB/会话。
 */
const MAX_RANGES_BYTES = 64 * 1024 * 1024

/** 估算段字节数时首尾各采样多少条（避免 JSON.stringify 整个大段）。 */
const BYTES_SAMPLE = 16

/**
 * fork/restore 快路径允许「自己克隆 + 深冻结」的尾部事件条数上限。
 *
 * fork seed 的合成尾部实测是 2 条（`session/end-seed` + 若干 `openTurnClosers`
 * 的结果，真实会话里最多几十条）。上限设 64 是「确定性余量 + 绝不误伤大段未冻结
 * 事件」的折中：超过就说明这不是「父事件 + 合成尾部」的形态（例如窗口化会话回盘
 * 出来的整段未冻结事件），必须放弃快路径，交给宿主的 snapshot 通道。
 */
const FAST_RESTORE_TAIL_LIMIT = 64

/** `Session.create` 补丁标记（热重载后新旧模块要认得出彼此的补丁）。 */
const CREATE_PATCHED = Symbol.for('dsh.sessionFirstpaint.fastRestore.create')

/** 补丁函数上挂「被它包住的原始 create」，热重载重装时可继续往下传。 */
const CREATE_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.fastRestore.createOriginal')


/**
 * 安装会话窗口化（v4-dual）。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`（`SessionStore`）。
 * @param {number | undefined} options.windowEvents - 窗口大小（事件数）。
 * @param {boolean | undefined} options.enabled - 是否启用；未给时看环境变量。
 * @param {((session: object, from: number, to: number) => readonly object[] | undefined) | undefined} options.rangeRead
 *   按区间读取回调：返回 `[from, to)` 的事件数组，失败返回 undefined。
 *   只解压涉及的 zstd 帧（实测 1500 条约 100 ms），不读全量（见 lib/range-reader.js）。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {boolean | undefined} options.fastRestore - 是否启用 fork/restore 快路径
 *   （默认 true）。与 `enabled` 无关：窗口化关掉时快路径照样生效。
 * @returns {{ stop: () => void, materialize: (session: object) => number, stats: () => object }}
 *   控制句柄。
 */
export function installWindowedLog({
  sessions,
  windowEvents,
  enabled: enabledOption,
  rangeRead,
  diag,
  fastRestore: fastRestoreOption,
  compact: compactOption,
  compactMinEvents: compactMinEventsOption,
  compactLru: compactLruOption,
}) {
  const enabled = enabledOption === true || process.env.DSH_FIRSTPAINT_WINDOW === '1'
  const windowSize = typeof windowEvents === 'number' && windowEvents > 0
    ? windowEvents
    : DEFAULT_WINDOW_EVENTS
  const fastRestore = fastRestoreOption !== false
  // 指向内存的收益通道（形态 B），**与窗口化互相独立**：窗口化把旧槽清成骨架，
  // 列存把旧槽换成列式编码 + 混合容器。同一会话只会命中其中一条（`prepare`
  // 里先试列存，成功就不再窗口化）。
  const compactEnabled = compactOption === true
  const compactMinEvents = typeof compactMinEventsOption === 'number'
    && Number.isSafeInteger(compactMinEventsOption) && compactMinEventsOption > 0
    ? compactMinEventsOption
    : COMPACT_MIN_EVENTS
  const compactLru = typeof compactLruOption === 'number'
    && Number.isSafeInteger(compactLruOption) && compactLruOption > 0
    ? compactLruOption
    : DEFAULT_COMPACT_LRU_CAPACITY

  const proto = prototypeWith(sessions, 'prepare')
  if (proto === undefined) {
    diag('WINDOW-SKIP prepare-not-found')
    return { stop: () => {}, materialize: async () => -1, stats: () => ({}) }
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  /**
   * 标题快取（只对列存会话生效，其余会话原样回退宿主实现）。
   *
   * 宿主 `dsh-session-title:288` 是 `foldSessionTitle(session.snapshotEvents())`：
   * `snapshotEvents()` 先整段物化，然后 `findLast` 只为了找**一条** `session/title`。
   * 列存会话上这次物化就是几百 MB 的瞬时峰值。稀疏索引（`buildRareIndex` /
   * `lastSeqOfType`）本来就是为这个准备的，但之前零调用点 —— 这里把它接上：
   * 只物化命中的那一条，其余全部原样回退。
   *
   * 语义边界：**不改** `snapshotEvents()`，fork / 导出 / surface 折叠全都不受影响。
   */
  const titleFast = installTitleFast({
    ctx: sessions?.ctx,
    diag,
    recordOf: (session) => compactRecordOfSession(session),
  })

  const stats = {
    checked: 0,
    windowed: 0,
    droppedEvents: 0,
    rollbacks: 0,
    reloads: 0,
    reloadMs: 0,
    reloadFail: 0,
    holes: 0,
    wideHoles: 0,
    /** 因总字节预算而被淘汰的上翻窗段数（硬指标②）。 */
    rangeEvicted: 0,
    /** 整段回填结束后主动释放的段数（硬指标②）。 */
    wideReleased: 0,
    /** 窗口化后实际驻留的骨架字节估算（骨架条数 × 每条平均字节）。 */
    skeletonEvents: 0,
    skeletonBytes: 0,
    /** seed 含骨架且成功回盘的次数（fork/create 路径）。 */
    seedRehydrated: 0,
    /** seed 含骨架但回盘失败的次数（会抛错拒绝建会话）。 */
    seedUnfixed: 0,
    /** 写盘批次含骨架且成功回盘的条数。 */
    writeRehydrated: 0,
    /** 写盘批次含骨架且补不到真身、被丢弃的条数。 */
    writeDropped: 0,
    /** 写盘批次含骨架但无法回盘、整批拒绝的次数。 */
    writeUnfixed: 0,
    /** 骨架缺来源标记的条数（标记在拷贝中丢失，无法定位磁盘）。 */
    seedNoSource: 0,
    /** 继承段里无来源标记、因而保持完整的条数（窗口化可能退化的指标）。 */
    skeletonNoProvenance: 0,
    /** 因「刚从骨架回盘建出」而跳过立即窗口化的次数（缺陷 D）。 */
    windowSkippedFresh: 0,
    /** 走 fork/restore 快路径（跳过深拷贝 + 深冻结）的次数。 */
    fastRestore: 0,
    /** 判定过但放弃快路径的次数。 */
    fastRestoreSkip: 0,
    /** 快路径里自己克隆 + 深冻结的合成尾部事件条数。 */
    fastRestoreTail: 0,
    /** 快路径的判定 + 克隆累计耗时。 */
    fastRestoreMs: 0,
    /** 列存接管的只读会话数（形态 B）。 */
    compacted: 0,
    /** 列存前缀里「真正走列式编码」的事件条数（扣掉保留集）。 */
    compactPrefixEvents: 0,
    /** 写时切换次数（每次写入都会请求，真切换一次）。 */
    compactWrites: 0,
    /** 列存会话上触发的整段 `snapshotEvents()` 次数 / 事件数 / 累计耗时。 */
    compactSnapshots: 0,
    compactSnapshotEvents: 0,
    compactSnapshotMs: 0,
  }

  /** 已接上列存容器的会话（WeakSet，不阻止 GC）。 */
  const compactRecords = new WeakSet()

  /**
   * 本实例接管过的列存记录（可迭代，`stop()` 用它还原）。
   *
   * `WeakSet` 不能遍历，而热重载时必须把每一个已换成容器的 `log` 都还原，
   * 否则旧闭包（含 `rangeRead`/列存）会跟着活会话跑到下次重启
   * （`lib/windowed-log.js` 的 `stop()` 注释里记录过同类事故）。
   */
  const compactSessionRecords = new Set()

  /**
   * 列存模块的**惰性**装载位。
   *
   * ## 为什么不能静态 import（发布口径硬约束）
   *
   * `lib/compact-log.js` 与 `lib/compact-container.js` **不在 0.5.8 的发布包**里
   * （列存尚未上线）。静态 `import` 会让发布包一导入 `windowed-log.js` 就
   * `ERR_MODULE_NOT_FOUND`（已用 `npm pack` 解包复现）。
   *
   * 所以改成「开关打开时才 `import()`」：
   *   - 开关默认关 → 这两个文件**从不被加载**，发布包缺它们也完全无影响；
   *   - 开关打开 → `installWindowedLog` 时发起装载，首个会话 prepare 之前
   *     早已就绪；万一还没就绪，该会话**跳过列存**并打 `COMPACT-SKIP`，
   *     绝不半途接一个残缺的容器。
   */
  const compactModules = {
    CompactLog: undefined,
    createHybridContainer: undefined,
    ready: false,
    loading: undefined,
    error: undefined,
  }

  /**
   * 发起列存模块的惰性装载（幂等；只在 `compactEnabled` 为真时调用）。
   *
   * @returns {void}
   */
  function loadCompactModules() {
    if (compactModules.ready || compactModules.loading !== undefined) return
    compactModules.loading = Promise.all([
      import('./compact-log.js'),
      import('./compact-container.js'),
    ]).then(([logModule, containerModule]) => {
      compactModules.CompactLog = logModule.CompactLog
      compactModules.createHybridContainer = containerModule.createHybridContainer
      compactModules.ready = true
      diag('COMPACT modules loaded (compact-log.js + compact-container.js)')
      return true
    }).catch((error) => {
      compactModules.error = String(error)
      diag(`COMPACT-SKIP lazy-import ${String(error)}`)
      return false
    })
  }

  /** 已窗口化会话（WeakSet，不阻止 GC）。 */
  const patched = new WeakSet()

  /**
   * 取窗口状态。
   *
   * @param {object} session - Session 实例。
   * @returns {{ start: number, total: number, ranges: { from: number, to: number, events: readonly object[] }[], warned: boolean } | undefined} 状态。
   */
  function stateOf(session) {
    return session === null || session === undefined ? undefined : session[STATE]
  }

  // ==================== 上翻窗 ====================

  /**
   * 在上翻窗里查一条事件。
   *
   * @param {object} st - 窗口状态。
   * @param {number} seq - 绝对 seq。
   * @returns {object | undefined} 事件。
   */
  function rangeLookup(st, seq) {
    const ranges = st.ranges
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]
      if (seq >= range.from && seq < range.to) {
        const hit = range.events[seq - range.from]
        if (hit !== undefined) {
          // LRU：命中的段移到末尾
          if (i !== ranges.length - 1) {
            ranges.splice(i, 1)
            ranges.push(range)
          }
          return hit
        }
      }
    }
    return undefined
  }

  /**
   * 判断 `[from, to)` 是否还有未覆盖的部分。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq。
   * @returns {boolean} 是否缺。
   */
  function rangeFullMissing(st, from, to) {
    let cursor = from
    const ranges = [...st.ranges].sort((a, b) => a.from - b.from)
    for (const range of ranges) {
      if (range.from > cursor) break
      if (range.to > cursor) cursor = range.to
      if (cursor >= to) return false
    }
    return cursor < to
  }

  /**
   * 把一段事件放进上翻窗，超出 {@link MAX_RANGES} 就释放最旧的。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq（不含）。
   * @param {readonly object[]} events - 事件数组（下标 0 对应 seq=from）。
   * @param {number | undefined} maxRanges - 本次允许的上限，默认 {@link MAX_RANGES}。
   */
  /**
   * 把一段事件放进上翻窗，超出上限就释放最旧的。
   *
   * ## 三道上限（全部必须生效，见「常驻内存硬指标」）
   *
   * | 上限 | 常量 | 目的 |
   * |---|---|---|
   * | 段数 | {@link MAX_RANGES} / {@link WIDE_MAX_RANGES} | 正常浏览 2 段；整段回填临时放宽到 8 段 |
   * | **总字节** | {@link MAX_RANGES_BYTES} | 防止「段数没超但每段很大」 |
   * | **单段字节** | 隐式：整段回填按 {@link RANGE_CHUNK} 切，单段 ≤ chunk×平均事件大小 | — |
   *
   * `WIDE_MAX_RANGES` 从 32 降到 8 是硬指标要求：32 段 × 4000 条 × 平均
   * 2.7 KB ≈ 345 MB，一次 fork/标题生成就能把堆顶回去。整段回填只为**那一次调用**
   * 服务，用完由 `releaseRanges()` 主动释放（见 `snapshotEvents` 的 finally）。
   *
   * @param {object} st - 窗口状态。
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq（不含）。
   * @param {readonly object[]} events - 事件数组（下标 0 对应 seq=from）。
   * @param {number | undefined} maxRanges - 本次允许的段数上限，默认 {@link MAX_RANGES}。
   * @returns {void}
   */
  function rangeStore(st, from, to, events, maxRanges) {
    const limit = typeof maxRanges === 'number' ? maxRanges : MAX_RANGES
    const ranges = st.ranges
    // 与已有段重叠就合并边界（简单起见：直接替换重叠段）
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]
      if (range.to <= from || range.from >= to) continue
      ranges.splice(i, 1)
    }
    ranges.push({ from, to, events, bytes: estimateRangeBytes(events) })
    // 段数上限
    while (ranges.length > limit) {
      ranges.shift()
    }
    // 总字节上限：从最旧的开始丢，直到降到预算内（至少留 1 段，否则本次读取失效）
    while (ranges.length > 1 && rangeBytes(ranges) > st.rangesBudget) {
      ranges.shift()
      stats.rangeEvicted += 1
    }
  }

  /**
   * 估算一段事件的字节数。
   *
   * 不做 `JSON.stringify`（对大数组太贵）：用「事件条数 × 该段平均事件大小」。
   * 平均大小取该段的**采样估计**——只序列化首尾各 {@link BYTES_SAMPLE} 条。
   *
   * @param {readonly object[]} events - 事件数组。
   * @returns {number} 估算字节数。
   */
  function estimateRangeBytes(events) {
    const total = events.length
    if (total === 0) return 0
    const sample = Math.min(BYTES_SAMPLE, total)
    let bytes = 0
    let counted = 0
    for (let i = 0; i < sample; i++) {
      // 首尾各取一半，避免只采样到同质事件（如连续 step/start）
      const index = i % 2 === 0 ? i >> 1 : total - 1 - (i >> 1)
      const event = events[index]
      if (event === null || typeof event !== 'object') continue
      try {
        bytes += JSON.stringify(event).length
        counted += 1
      } catch { /* 循环引用等：忽略该样本 */ }
    }
    if (counted === 0) return total * 256
    return Math.round((bytes / counted) * total)
  }

  /**
   * 上翻窗当前总字节。
   *
   * @param {{ bytes?: number }[]} ranges - 段数组。
   * @returns {number} 总字节。
   */
  function rangeBytes(ranges) {
    let sum = 0
    for (const range of ranges) sum += typeof range.bytes === 'number' ? range.bytes : 0
    return sum
  }

  /**
   * 一条事件的字节数（用于斜率统计；非枚举 Symbol 不计入）。
   *
   * @param {object | undefined} event - 事件。
   * @returns {number} 字节数。
   */
  function estimateEventBytes(event) {
    if (event === null || typeof event !== 'object') return 0
    try {
      return JSON.stringify(event).length
    } catch {
      return 0
    }
  }

  /**
   * 主动释放上翻窗（可全部释放，或只释放整段回填留下的大段）。
   *
   * ## 为什么必须有这个（硬指标②）
   *
   * `snapshotEvents(0, seq)`（fork / 标题生成）会把整段历史按
   * {@link RANGE_CHUNK} 切成几十段塞进 `st.ranges`。早先实现「回填完不主动收缩」，
   * 于是那些段**永久驻留**——一次 fork 就等于把整份历史装回堆里，
   * 常驻内存随会话规模持续上涨（正是用户点名禁止的结构）。
   *
   * 现在改为：整段回填的段只在**那一次调用**内有效，调用结束（finally）立即释放。
   * 用户正常上翻的段（≤{@link MAX_RANGES} 段）不受影响。
   *
   * @param {object} st - 窗口状态。
   * @param {boolean | undefined} onlyWide - 只释放宽回填段（`st.wideFrom` 之后标记的）。
   * @returns {number} 释放的段数。
   */
  function releaseRanges(st, onlyWide) {
    const before = st.ranges.length
    if (onlyWide === true) {
      // 宽回填段统一标了 `wide: true`；用户浏览段没标。
      for (let i = st.ranges.length - 1; i >= 0; i--) {
        if (st.ranges[i].wide === true) st.ranges.splice(i, 1)
      }
    } else {
      st.ranges.length = 0
    }
    return before - st.ranges.length
  }

  // ==================== Session 原型兜底补丁 ====================

  /** Session 原型补丁是否已装。 */
  let sessionProtoPatched = false
  /** 装补丁时的原型与原始方法（stop 时用于完整还原）。 */
  let patchedSessionProto
  let patchedOriginals

  /**
   * 给 Session 原型装「空洞兜底」：只包 eventAt 与 snapshotEvents。
   *
   * 这两个是宿主读取历史事件的**唯一**同步入口，其余消费方都经由它们。
   *
   * @param {object} sessionProto - `Session.prototype`。
   * @returns {boolean} 是否成功。
   */
  function installHoleFallback(sessionProto) {
    if (sessionProtoPatched) return true
    const originals = {}

    const eventAtDesc = Object.getOwnPropertyDescriptor(sessionProto, 'eventAt')
    const snapDesc = Object.getOwnPropertyDescriptor(sessionProto, 'snapshotEvents')
    if (typeof eventAtDesc?.value !== 'function' || typeof snapDesc?.value !== 'function') {
      diag('WINDOW-SKIP eventAt/snapshotEvents-not-found')
      return false
    }
    originals.eventAt = eventAtDesc.value
    originals.snapshotEvents = snapDesc.value

    /**
     * 从磁盘按区间补一个空洞。
     *
     * ## 双滑窗
     *
     * 每个窗口化会话有两个窗：
     *   - **尾部窗**：`Session.log` 保留的最后 `windowSize` 条（热路径全在这）
     *   - **上翻窗**：`st.ranges`，用户翻到哪就加载哪，最多 {@link MAX_RANGES} 段
     *
     * 命中空洞时优先查上翻窗；未命中则**同步按区间读取**（实测 1500 条约
     * 100 ms，单条约 5 ms），结果放进上翻窗，不保留全量数组。
     *
     * 这与旧实现的关键差别：旧版命中空洞就**全量回盘**（65 MB 会话 6 秒、
     * 装回 235 MB 抵消滑窗收益）；现在只读那一小段，峰值不升。
     *
     * @param {object} session - Session 实例。
     * @param {number} seq - 绝对 seq。
     * @returns {object | undefined} 事件。
     */
    function holeRead(session, seq) {
      const st = stateOf(session)
      if (st === undefined) return undefined
      // 1. 上翻窗命中
      const cached = rangeLookup(st, seq)
      if (cached !== undefined) return cached
      // 2. 未命中：按区间同步读取（单条也走这条路，实测 5~8 ms）
      if (rangeRead === undefined) {
        stats.reloadFail += 1
        if (!st.warned) {
          st.warned = true
          diag(
            `WINDOW-HOLES 未注入区间读取，eventAt(${seq}) 返回 undefined`
            + ` id=${shortId(session.id)}`,
          )
        }
        return undefined
      }
      const startedAt = Date.now()
      // 单条读不该拉整块 {@link RANGE_CHUNK}：实测拉 4000 条要 589 ms，
      // 而绝大多数单条调用只读它自己（`dsh-tool-goal:13` 等）。
      // 这里只读一个小块（{@link EVENT_RANGE_CHUNK}），相邻读自然复用同一块。
      const chunk = Math.max(1, Math.min(EVENT_RANGE_CHUNK, st.start - seq + 1))
      const from = Math.max(0, seq - Math.floor(chunk / 2))
      const to = Math.min(st.start, from + chunk)
      const events = rangeRead(session, from, to)
      if (!Array.isArray(events) || events.length === 0) {
        stats.reloadFail += 1
        return undefined
      }
      stats.reloads += 1
      stats.reloadMs += Date.now() - startedAt
      rangeStore(st, from, to, events)
      return rangeLookup(st, seq)
    }

    Object.defineProperty(sessionProto, 'eventAt', {
      value: function eventAt(seq) {
        const hit = originals.eventAt.call(this, seq)
        const st = stateOf(this)
        // 未窗口化的会话：原样返回
        if (st === undefined) return hit
        // 真正越界（超出数组末尾）不是骨架，原样返回
        if (typeof seq !== 'number' || seq < 0 || seq >= this.log.length) return hit
        // 窗口内的事件是完整的，直接用
        if (seq >= st.start) return hit
        // 窗口外：只有骨架才需要回盘。保留集里是完整事件，原样返回。
        if (!isSkeleton(hit)) return hit
        stats.holes += 1
        return holeRead(this, seq)
      },
      writable: true,
      configurable: true,
      enumerable: eventAtDesc.enumerable,
    })

    Object.defineProperty(sessionProto, 'snapshotEvents', {
      value: function snapshotEvents(fromSeq, toSeqExclusive) {
        // ## 列存会话必须**先**短路（形态 B 的最大性能雷）
        //
        // 宿主的原生实现是：
        //
        //     this.eventsSnapshot ??= Object.freeze([...this.log])
        //
        // `[...this.log]` 对混合容器是**逐条 materialize**，更糟的是结果会被
        // **永久**缓存在 `session.eventsSnapshot` 里 —— 一次整段请求就把列存
        // 前缀全部物化并常驻，内存收益当场归零（标题生成每次 open 都会整段请求，
        // `dsh-session-title:288`）。
        //
        // 所以这里自己材料化一份**不缓存**的冻结数组：消费方拿到的东西与原生
        // 逐条相同（真事件对象，有损程度等于列存本身），但不会被 `eventsSnapshot`
        // 长期拉住。成本记在 `compactSnapshots/compactSnapshotEvents/Ms` 上。
        const compactRecord = compactRecordOfSession(this)
        if (compactRecord !== undefined && compactRecord.switched !== true) {
          return compactSnapshot(this, compactRecord, fromSeq, toSeqExclusive)
        }
        const st = stateOf(this)
        if (st === undefined) return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        const total = this.log.length
        const from = fromSeq ?? 0
        const to = toSeqExclusive ?? total
        // 快速路径：区间完全落在尾部窗内
        if (from >= st.start) {
          return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        }

        // ## 整段历史请求：直接返回（log 里是骨架，不是空洞）
        //
        // 早期实现清成 `undefined`，于是整段请求拿到含 98,015 个空洞的数组，
        // 宿主 `foldSessionTitle` / `analyzeEventLog` 一取属性就 TypeError。
        // 后来改成「补齐副本」，又要 8.57 秒同步读盘。
        //
        // 现在 `log[i]` 是**骨架事件**（{@link shrinkEvent}）：`type/seq/time/
        // surfaceOp/sourceEventSeqs` 都在，只是没有正文。所以整段请求可以
        // 直接返回，宿主所有遍历都正常工作，正文由展示链路回盘补。
        //
        // 这里只保留尾部窗的隔离：`from >= st.start` 时走原生实现（快路径），
        // 其余情形仍需按区间回填**正文**（给需要真内容的调用方）。
        const wantsFullHistory = from === 0 && to > st.start
        if (wantsFullHistory) {
          // 无需回盘：骨架已足够让宿主遍历与 fold。
          return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        }

        // 需要窗口外：先看请求区间是否已被上翻窗覆盖，未覆盖就按区间回填。
        //
        // 注意不能「盲目回填尾部」：请求可能是 [20000,21500) 这种很靠前的区间，
        // 回填尾部对它是无用的。正确做法是回填**请求区间本身**。
        //
        // 单次回填受 {@link RANGE_CHUNK} 限制（避免 70 MB 会话一次全解压把堆打回
        // 200 MB+）。但 `fork` / 标题生成会请求**整段历史**，单次补不满 —— 那种
        // 情况下面按 {@link WIDE_FILL_PASSES} 分轮补齐，直到没有空洞或轮数用尽。
        //
        // ## 整段回填必须在 finally 里释放（硬指标②）
        //
        // 早先「回填完不主动收缩」，于是整段历史被切成几十段永久驻留 `st.ranges`
        // ——一次 fork 就把整份历史装回堆，常驻内存随会话规模持续上涨。
        // 现在这些段标 `wide: true`，本函数返回前（finally）立即释放。
        let wideFilled = false
        try {
          if (rangeRead !== undefined) {
            // 从请求区间的**头部**开始补，每轮推进一个 chunk，保证覆盖整段。
            for (let pass = 0; pass < WIDE_FILL_PASSES; pass++) {
              if (!rangeFullMissing(st, from, to)) break
              // 找第一个未覆盖的 seq 作为本轮起点
              let cursor = from
              const sorted = [...st.ranges].sort((a, b) => a.from - b.from)
              for (const range of sorted) {
                if (range.from > cursor) break
                if (range.to > cursor) cursor = range.to
              }
              if (cursor >= to) break
              const lo = cursor
              const hi = Math.min(to, lo + RANGE_CHUNK)
              const startedAt = Date.now()
              const events = rangeRead(this, lo, hi)
              if (Array.isArray(events) && events.length > 0) {
                stats.reloads += 1
                stats.reloadMs += Date.now() - startedAt
                // 整段补齐用放宽的上限，否则每轮都会把刚补的段挤掉、反复重解
                rangeStore(st, lo, hi, events, WIDE_MAX_RANGES)
                // 标记：这些段只为本次调用服务，返回前释放
                const stored = st.ranges[st.ranges.length - 1]
                if (stored !== undefined) stored.wide = true
                wideFilled = true
              } else {
                stats.reloadFail += 1
                break
              }
            }
          }
          // 组装结果：length 必须等于 to-from（读下标的消费者依赖这个）
          //
          // 优先取 `this.log[seq]`：保留集（request/header、surface 节点等）
          // 是完整事件，骨架也能让宿主正常遍历（有 type/seq/time/data）。
          // 只有上翻窗里已回盘的真身才替换骨架——正文更全，但对遍历无损。
          const length = Math.max(0, to - from)
          const out = new Array(length)
          let holes = 0
          for (let seq = from; seq < to; seq++) {
            const direct = this.log[seq]
            const cached = rangeLookup(st, seq)
            // 上翻窗命中真身就优先用（正文更全）；否则用 log 里的（完整件或骨架）。
            if (cached !== undefined) { out[seq - from] = cached; continue }
            if (direct !== undefined) { out[seq - from] = direct; continue }
            holes += 1
            out[seq - from] = undefined
          }
          // 空洞必须留痕：整段历史（fork / 标题生成）超出 {@link RANGE_CHUNK} 时
          // 单次回填补不满。这是已知缺口，**必须打日志**，不许静默给含空洞的结果。
          if (holes > 0) {
            stats.wideHoles += 1
            if (!st.wideWarned) {
              st.wideWarned = true
              diag(
                `WINDOW-HOLE-WIDE id=${shortId(this.id)} [${from},${to})`
                + ` holes=${holes}/${length} span>rangeChunk=${RANGE_CHUNK}`
                + `（该区间需完整回填，当前只会补最近的一段）`,
              )
            }
          }
          return Object.freeze(out)
        } finally {
          // 整段回填的段只为本次调用服务：用完立刻释放，常驻不随会话规模涨。
          if (wideFilled) {
            const released = releaseRanges(st, true)
            if (released > 0) stats.wideReleased += released
          }
        }
      },
      writable: true,
      configurable: true,
      enumerable: snapDesc.enumerable,
    })

    Object.defineProperty(sessionProto, PATCHED, {
      value: { originals },
      configurable: true,
      enumerable: false,
    })
    sessionProtoPatched = true
    patchedSessionProto = sessionProto
    patchedOriginals = originals
    return true
  }

  // ==================== 回盘 ====================

  /**
   * 预热上翻窗：把 `[from, to)` 这段装进上翻窗。
   *
   * 供**已知需要该段全量**的场景主动调用（fork 前、标题生成前）。
   * 不保留全量数组，只保留请求的那一段。
   *
   * @param {object} session - Session 实例。
   * @param {number | undefined} from - 起始 seq，默认 0。
   * @param {number | undefined} to - 结束 seq，默认窗口起点。
   * @returns {number} 装入的事件数，失败 -1；未窗口化的会话返回 -1。
   */
  function materialize(session, from, to) {
    const st = stateOf(session)
    if (st === undefined) return -1
    if (rangeRead === undefined) {
      stats.reloadFail += 1
      return -1
    }
    const lo = typeof from === 'number' ? Math.max(0, from) : 0
    const hi = typeof to === 'number' ? Math.min(st.start, to) : st.start
    if (hi <= lo) return 0
    const startedAt = Date.now()
    const events = rangeRead(session, lo, hi)
    if (!Array.isArray(events) || events.length === 0) {
      stats.reloadFail += 1
      return -1
    }
    stats.reloads += 1
    stats.reloadMs += Date.now() - startedAt
    rangeStore(st, lo, hi, events)
    return events.length
  }

  /**
   * 解除一个会话的窗口化：把清掉的槽位从磁盘读回，恢复成完整数组。
   *
   * ## 为什么必须能解除（线上事故）
   *
   * 宿主的 `snapshotEvents()` **不带参数**时返回整段历史，有三个调用方
   * 直接依赖它拿到**每一条事件**：
   *
   * | 位置 | 调用 | 窗口化后的后果 |
   * |---|---|---|
   * | `dsh-session-title:288` | `foldSessionTitle(session.snapshotEvents())` | `events.findLast(e => e.type === …)` 对 `undefined` 取 `.type` → **TypeError** |
   * | `dsh-session-title:482` | `collectSessionTitleMessages(events, …)` | `event.seq > throughSeq` → **TypeError** |
   * | `dsh-session:2100` | `fork()` → `buildForkSeed(events, …)` | fork 出**缺历史**的子会话 |
   *
   * 而 `snapshotEvents(0, total)` 在窗口化下返回的数组长度正确、内容却是
   * `undefined`（实测 100,970 条里 98,015 个空洞）。宿主这些消费方没有一处
   * 做空值判断——它们假定「数组里是事件」。
   *
   * ## 为什么是「临时补齐」而不是「解除窗口化」
   *
   * 第一版实现是永久解除（把 `log` 填满、删掉窗口状态）。实测
   * `unwindow=1` 立刻出现：**打开大会话后标题生成马上要求整段历史**，
   * 于是该会话永久退出窗口化，接下来整场会话都按全量驻留 —— 窗口化对
   * 每一个新会话都只生效几秒，收益归零。
   *
   * 所以改成：**只在返回值里补齐**，`session.log` 保持窗口化不变。
   * `snapshotEvents` 本来就返回 `Object.freeze([...this.log])` 的新数组，
   * 我们把空洞填进那份副本即可，调用方拿到完整数据，内存不涨。
   *
   * @param {object} session - Session 实例。
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {{ events: object[], filled: number } | undefined} 补齐后的数组；失败 undefined。
   */

  // ==================== 窗口化 ====================

  /** 共享的空 data：所有骨架复用同一个冻结对象。 */
  const EMPTY_DATA = Object.freeze({})

  /**
   * 骨架标记（进程内 `WeakSet`，见 `slim-events.SKELETONS`）。
   *
   * ## 为什么**不是**自有 Symbol 键（0.5.7 缺陷 A，smoke 实测）
   *
   * 早先用 `Object.defineProperty(event, SKELETON, {enumerable:false})` 挂自有
   * Symbol 键。`JSON.stringify` 与 `structuredClone`（丢 Symbol）看着没事，
   * 但宿主 `snapshotJsonValue` 要求 `Reflect.ownKeys` 全是可枚举字符串键，
   * 见到自有 Symbol 键直接返回 `undefined`：
   *
   *     snapshotJsonValue(sk)                        -> undefined
   *     Session.create('x',[sk],header,0,[])
   *       -> Error: seed event at index 0 is not losslessly JSON-serializable
   *
   * 于是 `Session.create(snapshotEvents())` 与 `SessionStore.fork()` 全被炸掉。
   *
   * `WeakSet` 语义等价（只需进程内可见），且**完全不污染事件对象**。
   *
   * ## 为什么仍需显式标记（线上事故）
   *
   * 第一版清成 `undefined`，`eventAt` 靠 `hit !== undefined` 判断空洞。
   * 改成骨架后骨架是**真对象**，原生 `eventAt` 直接返回它，
   * 兜底逻辑认为「非空洞」——正文永远补不回来，
   * `deriveMessages` 的 1,249 个文本块全部是空串。
   *
   * 所以判据从「值是不是 undefined」改成「在不在骨架注册表里」。
   */

  /**
   * 把一条事件压成「骨架」：保留宿主 fold / 分析需要的字段，丢掉正文。
   *
   * ## 为什么不能用 `undefined` 清槽（线上崩溃）
   *
   * 窗口化原实现是 `log[i] = undefined`。这在插件自己的读取路径上没问题
   * （`eventAt` / `snapshotEvents` 有兜底），但**宿主有多个入口直接遍历
   * `session.log` 并对每个元素取属性**，没有一处做空值判断：
   *
   *   - `foldSurface` → `planSurfaceEvent` 第一行就是 `event.seq`
   *   - `analyzeEventLog` → `events.map(e => e.seq)`
   *   - `readSurface` / `readSession` / `traceEvent` / `listEvents` 全走上面两处
   *
   * 实测：
   *
   *     foldSurface([ev, undefined, ev])
   *     → TypeError: Cannot read properties of undefined (reading 'seq')
   *
   * 这不是实现细节，是**设计假设**：宿主认为 `log` 是稠密数组。
   *
   * ## 骨架体积（实测 c6fe563f 100,975 条）
   *
   * | 形态 | JSON 总量 | 平均每条 |
   * |---|---|---|
   * | 原始 | 234.1 MB | 2,431 B |
   * | 骨架 | 7.5 MB | 78 B |
   *
   * 压缩到 3.2%，而宿主所有遍历路径都正常工作。
   *
   * ## 骨架必须仍然「长得像事件」
   *
   * `surfaceOpOf` 会检查：
   *   - surface-eligible 类型**必须**带 `surfaceOp`
   *   - 非 surface-eligible 类型**不能**带 `surfaceOp` / `sourceEventSeqs`
   *   - `ignorable === true` 的未知类型放过
   *
   * 所以按原事件有什么就留什么，不增不减。
   *
   * @param {object} event - 原始事件。
   * @returns {object} 骨架事件（新对象）。
   */
  /**
   * 某个 seq 的事件**在磁盘上的归属会话** —— **兜底推断**，优先用 `inheritedSources`。
   *
   * ## 为什么它只是兜底，不是主判据（lead 实测纠正了我上一版）
   *
   * `SessionStore.fork()`(dsh-session:2097-2110) 建子会话时的 meta 是：
   *
   *     meta: {
   *       ...(cwd !== undefined ? { cwd } : {}),
   *       isSeeded: true,
   *     }                                    // ← **不含 parentSession**
   *
   * 实测：`B.header.parentSession === undefined`，
   * `B.header` 只有 `version,id,createdAt,cwd,isSeeded`。
   *
   * 所以早先这一版按 `header.parentSession` 取父 id 是**事实错误**：
   * fork 场景它永远 undefined，继承段会被标成子会话自己，
   * 落盘时 `rangeRead({id: 子id})` 读不到继承前缀 → 整批拒绝 → fork 失败。
   *
   * ## 真正的主判据
   *
   * `prepare` 里 `rehydrateSeed` **本来就知道**每条骨架的真实来源
   * （它靠 `skeletonSourceOf` 找到了父文件并回盘成功）。那份 seq→来源 映射
   * 会一路传给 {@link tryWindow} 的 `inheritedSources`，那才是主判据。
   *
   * 这里只在「没有 `inheritedSources`」时使用：
   *   - 普通冷读（seed 来自磁盘原文，没有骨架）→ 全部归本会话，正确；
   *   - 某些宿主未来可能真的传 `parentSession` → 那时这里也能对上。
   *
   * @param {object} session - Session 实例。
   * @param {number} seq - 事件 seq。
   * @returns {string | undefined} 推测的归属会话 id。
   */
  function sourceIdOfSeq(session, seq) {
    const ownId = typeof session?.id === 'string' ? session.id : undefined
    const inherited = typeof session?.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    // 自有段：就在本会话文件里。
    if (seq >= inherited) return ownId
    // 继承段：**仅当宿主未来开始传 `parentSession` 时才生效**。
    //
    // 当前 `SessionStore.fork()`（dsh-session:2106-2109）的 meta 只有
    // `cwd` + `isSeeded`，实测 `B.header.parentSession === undefined`，
    // 所以**这个分支当前恒不命中**。留着是为了宿主将来真的开始传；
    // 正常情况下继承段的归属由调用方传入的 `inheritedSources` 决定
    //（`prepare` 回盘时确知的来源），那才是主判据。
    const parent = session?.header?.parentSession
    if (typeof parent === 'string' && parent !== '') return parent
    // 拿不到父 id：退回本会话。子会话文件本身含继承前缀
    //（`encodeMaterialization` 写全部 events），所以这个退回也是可回盘的。
    return ownId
  }

  /**
   * 把一条事件压成**能通过宿主全部校验**的骨架（0.5.7）。
   *
   * ## 为什么 0.5.6 的 `data: {}` 骨架是错的（线上崩溃）
   *
   * 0.5.6 保留 `type/seq/time/surfaceOp/sourceEventSeqs/ignorable`，
   * 但 `data` 一律压成 `{}` 或 `{headerSeq}`。这在「宿主只遍历取值」的路径上
   * 没问题，但宿主有至少 7 条路径会**读 `data` 内部并校验**，实测全部抛错：
   *
   * | 消费者 | 0.5.6 实测错误 |
   * |---|---|
   * | `foldSessionTitle`(dsh-session-title:191) | `TypeError: state.messageSeqs is not iterable` |
   * | `snapshotSessionEvent`(user/message) | `lacks an identified message` |
   * | `snapshotSessionEvent`(assistant/message) | `invalid settlement fields` |
   * | `snapshotSessionEvent`(request/header) | `header must be an object` |
   * | `Session.create(seed)`(dsh-session:1476) | `invalid seed event at index N` |
   * | `foldRequestHeader` / `ToolHistoryProjection` | `Cannot read properties of undefined` |
   * | `token-meter` | `has no matching step/start event` |
   *
   * ## 0.5.7 的两条修正
   *
   * **① 有些类型干脆不压**（{@link FULL_EVENT_TYPES}）：它们的 `data` 被
   * 宿主 fold 直接读取，且条数极少（实测 100,975 条会话里 title 1 条、
   * header 225 条、context 25 条、compaction 282 条），留着只占 <1% 体积。
   *
   * **② 其余类型压成「形状合法骨架」**（`slim-events.skeletonizeEvent`）：
   * 消息类保留 `id/role/source(kind[,callId])/content:[]`，
   * assistant 再加 `turn/step/stream:[]`；非消息类保留**全部标量**，
   * 只把数组压成 `[]`、对象压成 `{}`。
   *
   * ## 为什么标量必须保留
   *
   * 宿主的 fold 大量用标量做**关联判断**，丢标量会把合法事件变成非法事件：
   *   - `token-meter:556` 要 `assistant/message.turn/step` 与 `step/start` 匹配
   *   - `dsh-time-context` 读 `user/message.source.kind` 与 `event.time`
   *   - `dsh-api-session-controller:971` 读 `source.rpcId` 判回执
   *   - `sessionTitleUserMessageOf` 要 `source.kind === "user"`
   *
   * ## 实测（会话 c6fe563f，100,975 条 / 259.5 MB）
   *
   * | 形态 | JSON 总量 | 平均每条 | 压缩比 |
   * |---|---|---|---|
   * | 原始 | 259.5 MB | 2,695 B | — |
   * | 0.5.6 骨架（`data:{}`） | 7.5 MB | 78 B | 3.2%，**宿主崩溃** |
   * | **0.5.7 骨架** | **53.1 MB** | **551 B** | **20.5%，宿主全部校验通过** |
   *
   * 压缩率从 3.2% 退到 20.5% 是**必要代价**：用户已明确压缩率不再是验收线，
   * 真正的验收线是「常驻不随会话规模重扩」。骨架仍是 O(n) 但常数 551 B/条。
   *
   * @param {object} event - 原始事件。
   * @param {string | undefined} sourceId - 来源会话 id（写进骨架旁路表）。
   * @returns {object} 骨架事件（新对象）。
   */
  function shrinkEvent(event, sourceId) {
    if (event === null || typeof event !== 'object') return event
    const out = skeletonizeEvent(event)
    // **必须搬移 `slimmed` 标记**：`surface-body.mayNeedBody` 只认它。
    // 丢了标记，被瘦身过的 surface 节点就不会补正文——
    // 实测 `deriveMessages` 的 1,249 个文本块全部是空串。
    //
    // 标记走 WeakSet（`markSlimmed`），**不挂自有 Symbol 键**：
    // 自有 Symbol 会让 `snapshotJsonValue` 返回 undefined，
    // 炸掉 `Session.create(seed)` 与 fork（缺陷 A/C）。
    if (isSlimmedEvent(event)) markSlimmed(out)
    // 骨架标记走 WeakSet（**不挂自有键**）：自有 Symbol 键会让
    // `snapshotJsonValue` 返回 undefined，从而炸掉 `Session.create` 与 fork。
    // 见 slim-events.js 缺陷 A 的说明。
    // 来源会话 id 也走旁路表：`prepare` 见到含骨架的 seed 时按 seq 回盘真身。
    return markSkeleton(out, sourceId)
  }

  /** 该槽位是否为骨架（需要回盘真身）。 */
  function isSkeleton(event) {
    return isSkeletonEvent(event)
  }

  /**
   * 计算必须保留的事件 seq 集合。
   *
   * ## 为什么不能用连续窗口
   *
   * 宿主的 `planSurfaceEvent` 里有四处**直接读 `log[index]`**，绕过
   * `eventAt` / `snapshotEvents` 兜底：
   *
   *   :340  assertDeveloperHeader    read(headerSeq)
   *         校验 developer/message 的 tool-addition 时回读**任意更早**的
   *         request/header。窗口外读到 undefined 就抛
   *         「headerSeq must reference an earlier request/header」——
   *         这就是「开启插件后发消息报错」的根因（已用真实会话复现）。
   *
   *   :399  assertToolResultRewrite  read(originalSeq)
   *         回读被遮蔽的旧 surface 节点。
   *
   *   :422  assertSystemHeadRewrite  read(state.nodes[0])
   *         回读 surface 节点 0。
   *
   *   :1763 deriveMessages           this.log[seq]（seq 来自 surface.nodes）
   *         节点 seq 落在窗口外就抛 `reading 'seq'`。
   *
   * 真实会话实测：`request/header` 有 213 条，最早在 seq=14。若按「连续窗口」
   * 保护它们，窗口起点会被退到 14，**等于完全没窗口化**（只清 14 条）。
   *
   * 因此窗口改为**保留集合**：尾部窗连续保留，另外把上述被直接索引的 seq
   * 也保留（它们只占少数）。真实会话 95,600 条里保留约 2,400 条，收益仍在 97%。
   *
   * @param {readonly object[]} log - 完整事件数组。
   * @param {number} total - 事件总数。
   * @param {readonly number[] | undefined} nodeSeqs - `surface.nodes` 的 seq 列表。
   * @returns {{ start: number, keep: Set<number> }} 尾部窗起点与额外保留集。
   */
  function computeWindow(log, total, nodeSeqs) {
    const start = Math.max(0, total - windowSize)
    const keep = new Set()
    if (start === 0) return { start, keep }

    const add = (seq) => {
      if (typeof seq !== 'number' || seq < 0 || seq >= total) return
      // 只在尾部窗之外才需要额外保留
      if (seq < start) keep.add(seq)
    }

    // 1. 永远保留完整的类型（`FULL_EVENT_TYPES`）。
    //
    //    `foldSessionTitle` 读 `session/title.data.messageSeqs`（要可迭代）、
    //    `foldRequestHeader`/`ToolHistoryProjection` 读 `request/header.data.header`、
    //    `Session.requestContext` 浅拷贝 `request/context.data`、
    //    `token-meter` 读 `compaction/*` 的 shadow 字段。
    //
    //    实测条数极少（100,975 条会话：title 1、header 225、context 25、
    //    compaction 282），保留成本 <1%。
    //
    //    **`session/end-seed` 也必须留**：`Session` 构造要读
    //    `this.log[inheritedEventCount].data.inherited`（dsh-session:1499），
    //    骨架化后 `data.inherited` 会丢，fork/恢复会判错继承边界。
    for (let i = 0; i < total; i++) {
      const type = log[i]?.type
      if (type === undefined) continue
      if (FULL_EVENT_TYPES.has(type) || type === 'session/end-seed') add(i)
    }

    // 2. `developer/message` 引用的 `request/header`：`assertDeveloperHeader`
    //    按 `data.headerSeq` 回读并校验工具定义（:335）。
    //
    //    早先无条件保留全部 header，实测代价极大：一条 header 可携带
    //    76~83 KB 的 tools 定义，183~327 条就是 13~24 MB。所以只保留
    //    **真正被引用**的那些。
    const referencedHeaders = new Set()
    for (let i = 0; i < total; i++) {
      const event = log[i]
      if (event?.type !== 'developer/message') continue
      const headerSeq = event.data?.headerSeq
      if (typeof headerSeq === 'number') referencedHeaders.add(headerSeq)
    }
    for (const seq of referencedHeaders) add(seq)

    // 3. surface.nodes 的每个 seq：`deriveMessages` 直接读 `this.log[seq]`
    //    并把它交给 `deriveEventMessage`，正文必须是真的。
    if (Array.isArray(nodeSeqs)) {
      for (const seq of nodeSeqs) add(seq)
    }

    // 4. `tool/result` 的 replace 事件**本身**与它覆盖的旧节点都必须完整：
    //    `assertToolResultRewrite`(:395) 用 `isDeepEqualJson` 逐字段比较
    //    「replacement 去掉 content」与「原节点去掉 content」。骨架里
    //    message 的字段集合不同（缺/多 `isError` 等），比较必然不等 →
    //    抛 `tool/result surface replacement may change only content`，
    //    整份日志 fold 失败（实测在 seq 4871 触发）。
    //
    //    实测只有 41 对（100,975 条会话），成本可忽略。
    for (let i = 0; i < total; i++) {
      const event = log[i]
      if (event?.type !== 'tool/result') continue
      const op = event.surfaceOp
      if (op === null || typeof op !== 'object' || Array.isArray(op)) continue
      add(i)
      const lo = op.startSeq
      const hi = op.endSeq
      if (typeof lo !== 'number' || typeof hi !== 'number') continue
      for (let seq = lo; seq <= hi && seq < start; seq++) add(seq)
    }

    // 5. **projection 从 `data` 里指向别的 seq 的引用**（缺陷 B，smoke 实测）。
    //
    //    这是与 `assertDeveloperHeader` 同性质的约束：宿主 projection 在
    //    replay 时会**直接读**这些 seq 的正身。
    //
    //    | 事件 | 引用字段 | 谁读 |
    //    |---|---|---|
    //    | `image/offload` | `data.targets[].seq` | `imageOffloadProjection.project()`：
    //    |                 |                    | `context.events[seq]` 取该消息的 image 块，
    //    |                 |                    | 按 `imageIndexes` 定位；骨架化后
    //    |                 |                    | 报 `image index 0 does not exist` |
    //    | `command/done`  | `data.sourceEventSeq` | 格式迁移 `v3-to-v4:804` 回读 source |
    //
    //    实测（会话 6e78a916，106,736 条）：`image/offload` 43 条，targets 指向的
    //    seq（如 7492/7527/…）**早于尾部窗起点且不是最终 surface 节点**
    //    （被后续 replace 遮蔽，最终节点最小 seq 是 56181），所以全被骨架化成
    //    `content:[]`，`foldSurface` 抛 `image/offload: image index 0 does not exist`，
    //    `analyzeEventLog` 跟着抛 `SESSION_QUERY_INVALID_SURFACE`。
    //
    //    注意 `data.shadowedSeqs` **不需要**保留：`token-meter:214` 只把它装进
    //    `Set` 做成员判定（`shadowed.has(system.seq)`），不读那些事件的正身。
    for (let i = 0; i < total; i++) {
      const event = log[i]
      const type = event?.type
      if (type === 'image/offload') {
        const targets = event.data?.targets
        if (!Array.isArray(targets)) continue
        for (const target of targets) {
          const seq = target?.seq
          if (typeof seq === 'number') add(seq)
        }
        continue
      }
      // `command/done` 的 sourceEventSeq：只有格式迁移读，但保留成本极低
      //（实测 5 条），顺手纳入避免迁移路径踩坑。
      const sourceEventSeq = event?.data?.sourceEventSeq
      if (typeof sourceEventSeq === 'number') add(sourceEventSeq)
    }

    // 6. 最后一条 system/message（surface 节点 0 的锚点）
    for (let i = total - 1; i >= 0; i--) {
      if (log[i]?.type === 'system/message') { add(i); break }
    }

    return { start, keep }
  }

  /**
   * 把 Session 的旧事件槽位清空（保留数组长度）。
   *
   * @param {object} session - Session 实例。
   * @param {Map<number, string> | undefined} inheritedSources - `prepare` 回盘时
   *   记录的「seq → 真实来源会话 id」。fork 场景下继承段的骨架必须标成父 id，
   *   否则子会话落盘时按自己的 id 找不到那些 seq。见 {@link sourceIdOfSeq}。
   * @returns {boolean} 是否成功。
   */
  function tryWindow(session, inheritedSources) {
    if (session === null || typeof session !== 'object') return false
    if (patched.has(session) || session[STATE] !== undefined) return false
    const log = session.log
    if (!Array.isArray(log)) return false
    if (log.length < MIN_EVENTS) return false

    stats.checked += 1
    const total = log.length

    // 预热全部派生缓存：这些必须在清槽前完成，否则之后无法重建
    // （它们只依赖窗口内事件或自身累积状态）。
    try {
      void session.surface.nodes
      void session.deriveMessages()
      void session.toolHistory()
      void session.requestHeader()
      void session.requestContext()
    } catch (error) {
      stats.rollbacks += 1
      diag(`WINDOW-ROLLBACK 预热缓存失败: ${String(error)}`)
      return false
    }

    // 窗口必须等 surface.nodes 预热完才能算准（要覆盖每个节点的 seq）
    const { start, keep } = computeWindow(log, total, session.surfaceManager?._state?.nodes)
    if (start <= 0) return false

    // ## 继承段里「来源不明」的事件**一律不骨架化**（缺陷 D 尾巴，lead 推演）
    //
    // `inheritedSources` 只记录 seed 里**是骨架**的 seq。父会话 `snapshotEvents()`
    // 里还有一批**本来就是真身**的事件（keep 集：surface.nodes、request/header 等），
    // 它们从来没有标记 → 这里查不到来源。
    //
    // 若把这类继承段事件骨架化，只能退化到 `sourceIdOfSeq` 猜归属；而 fork 不传
    // `parentSession`，猜出来的就是**本会话自己**——落盘时按本会话 id 回盘
    // 继承前缀必然失败（本会话文件还没有那些 seq），整批被拒（缺陷 E 的触发源）。
    //
    // **不要试图猜它属于父还是祖父**：猜错就写坏。正确做法是保持完整、放进保留集。
    //
    // ## 只在**确实存在 provenance 映射**时才启用（否则是纯负面）
    //
    // 普通冷读（`seed` 来自磁盘原文，全是真身、没有骨架）时 `inheritedSources`
    // 是 `undefined`。那种情况下本会话文件**本来就含全部事件**
    //（`encodeMaterialization` 写全部 events），归到本会话完全正确，不需要保护。
    // 早先无条件启用，导致每个 isSeeded 会话的继承前缀被判「无来源」全部保留
    // → 窗口化退化、heap 增量涨到 4.13 MB（probe-e2e 2f6ffdc8 实测）。
    const inheritedCount = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    let noProvenance = 0
    if (inheritedCount > 0 && inheritedSources !== undefined) {
      const limit = Math.min(start, inheritedCount)
      for (let i = 0; i < limit; i++) {
        if (keep.has(i)) continue
        if (inheritedSources.get(i) !== undefined) continue
        keep.add(i)
        noProvenance += 1
      }
      if (noProvenance > 0) {
        stats.skeletonNoProvenance += noProvenance
        diag(
          `WINDOW-NO-PROVENANCE id=${shortId(session.id)} inherited=${inheritedCount}`
          + ` keptIntact=${noProvenance}`
          + '（继承段无来源标记 → 保持完整，避免猜错归属）',
        )
      }
    }

    // 装兜底补丁
    const sessionProto = Object.getPrototypeOf(session)
    if (!installHoleFallback(sessionProto)) {
      stats.rollbacks += 1
      diag('WINDOW-ROLLBACK 兜底补丁安装失败')
      return false
    }

    // 校验：SurfaceManager 必须已折叠到末尾，否则清槽会导致重放
    const sm = session.surfaceManager
    const expectedTail = (sm?.baseSeq ?? 0) + log.length - 1
    if (sm === undefined || sm === null || sm._lastProcessedSeq !== expectedTail) {
      stats.rollbacks += 1
      diag(
        'WINDOW-ROLLBACK SurfaceManager 未折叠到末尾'
        + ` last=${sm?._lastProcessedSeq} expect=${expectedTail}`,
      )
      return false
    }

    // 清槽：只清 [0,start) 里**不在保留集**的槽位。
    // 保留集里是被宿主直接索引读取的事件（request/header、surface 节点等），
    // 清掉会让发消息校验失败——见 computeWindow 的说明。
    let cleared = 0
    let skeletonBytes = 0
    let keptBytes = 0
    /**
     * 本次窗口化时，每个骨架 seq 的真实来源会话 id。
     *
     * 这是**唯一**能让 `persistBatch` 正确回盘的凭据：宿主的写盘钩子拿到的是
     * `snapshotJsonValue` 深拷贝，`skeletonSourceOf` 在克隆件上恒为 undefined
     *（见 `slim-events.MARKERS.provenance` 的说明）。
     *
     * 所以这里把「骨架 seq → 来源」记下来，按 sessionId 存进全局注册表，
     * 写盘侧按 id 查回。不记录的话 fork 子会话落盘会一律 `RANGE-MISS`。
     *
     * @type {Map<number, string>}
     */
    const provenance = new Map()
    for (let i = 0; i < start; i++) {
      if (keep.has(i)) {
        // 保留集里的完整事件也是常驻成本，一起计入斜率统计。
        keptBytes += estimateEventBytes(log[i])
        continue
      }
      // **逐条判定磁盘归属**（缺陷 D）：fork 出来的会话里，继承前缀的 seq
      // 只存在于**父会话文件**中。优先用 `prepare` 回盘时记录的真实来源
      //（{@link inheritedSources}），它比任何启发式都准；没有记录才退化到
      // `sourceIdOfSeq` 的兜底推断。
      const sourceId = inheritedSources?.get(i) ?? sourceIdOfSeq(session, i)
      const skeleton = shrinkEvent(log[i], sourceId)
      log[i] = skeleton
      if (typeof sourceId === 'string' && sourceId !== '') provenance.set(i, sourceId)
      skeletonBytes += estimateEventBytes(skeleton)
      cleared += 1
    }
    // 登记 provenance（写盘侧靠它，见上）。
    recordProvenance(typeof session.id === 'string' ? session.id : '', provenance)
    session.eventsSnapshot = undefined
    stats.skeletonEvents += cleared
    stats.skeletonBytes += skeletonBytes
    const perEvent = cleared === 0 ? 0 : Math.round(skeletonBytes / cleared)

    // 硬规则：**不清**宿主缓存。删掉 coldLogMemo / 观测缓存后没有机制持有全量
    // 事件，宿主只能反复重解码（线上实测 PROFILE-OPEN 涨 21 倍后 OOM 崩溃）。
    // 详见文件头「不清宿主缓存」。

    // 校验 seq 不变（稀疏化不改长度，必须仍等于 total）
    if (session.seq !== total) {
      stats.rollbacks += 1
      diag(`WINDOW-ROLLBACK seq 异常 after=${session.seq} expect=${total}`)
      return false
    }

    Object.defineProperty(session, STATE, {
      value: {
        start,
        total,
        keep,
        ranges: [],
        /**
         * 上翻窗总字节预算（硬指标②：所有缓存必须有硬上限）。
         *
         * 存在实例上而不是读模块常量，是为了让 test.mjs 能把预算压到很小
         * 从而在几十条事件上验证「超预算就淘汰」。
         */
        rangesBudget: MAX_RANGES_BYTES,
        warned: false,
        wideWarned: false,
      },
      writable: false,
      configurable: true,
      enumerable: false,
    })

    patched.add(session)
    stats.windowed += 1
    stats.droppedEvents += cleared
    diag(
      `WINDOW apply id=${shortId(session.id)} total=${total} keep=${total - start}`
      + ` keptOutside=${keep.size} cleared=${cleared}`
      + ` skeleton=${perEvent}B/ev (${skeletonBytes}B) keptFull=${keptBytes}B`
      + ` droppedSeqs=[0,${start}) slots=${total}`,
    )
    return true
  }

  // ==================== 列存混合容器（形态 B） ====================

  /**
   * 列存会话的整段快照：自己材料化一份冻结数组，**不写 `eventsSnapshot`**。
   *
   * ## 为什么不复用宿主原生实现
   *
   * 原生实现 `this.eventsSnapshot ??= Object.freeze([...this.log])` 会把结果
   * **永久**缓存在实例上：一次整段请求（标题生成每次 open 都会做，
   * `dsh-session-title:288`）就把列存前缀全部物化并常驻，收益当场归零。
   *
   * ## 为什么不用 `asView()` 直接返回视图
   *
   * 视图的 `ownKeys` 只暴露 `length`、`JSON.stringify` 得到 `{}`（见
   * `lib/compact-log.js` 的视图红线）。`snapshotEvents()` 是宿主与所有插件
   * 的**公共边界**，任何一处 `Array.isArray(events)` / 序列化都会踩坑。
   * 所以这里返回**真数组**（冻结），语义与原生逐条一致。
   *
   * @param {object} session - Session 实例。
   * @param {object} record - 列存记录。
   * @param {number | undefined} fromSeq - 起点（含）。
   * @param {number | undefined} toSeqExclusive - 终点（不含）。
   * @returns {readonly object[]} 冻结的事件数组。
   */
  function compactSnapshot(session, record, fromSeq, toSeqExclusive) {
    const startedAt = Date.now()
    const log = session.log
    const total = log.length
    const from = typeof fromSeq === 'number' ? fromSeq : 0
    const to = typeof toSeqExclusive === 'number' ? toSeqExclusive : total
    const length = Math.max(0, to - from)
    const out = new Array(length)
    for (let seq = from; seq < to; seq += 1) out[seq - from] = log[seq]
    const cost = Date.now() - startedAt
    stats.compactSnapshots += 1
    stats.compactSnapshotEvents += length
    stats.compactSnapshotMs += cost
    {
      const id = shortId(record.sessionId)
      if (length >= 5000 || cost >= 100) {
        diag(
          `COMPACT-SNAPSHOT id=${id} [${from},${to}) events=${length} cost=${cost}ms`
          + '（自己材料化、不写 eventsSnapshot）',
        )
      }
    }
    return Object.freeze(out)
  }

  /**
   * 把只读会话的 `log` 换成「列存前缀 + 保留集真身 + 真尾数组」的混合容器。
   *
   * ## 为什么必须在 `Session` 构造**之后**做
   *
   * 宿主 `Session` 构造（`dsh-session:1476-1506`）会 `seed.entries()` 逐条遍历并
   * `this.log.push(...)`：任何视图喂进构造函数都会被**完整物化**（`asView()`
   * 之所以能过校验，恰恰因为它实现了 `entries()`），收益归零且更慢。
   * 所以唯一合法接入点是「构造完、拿到宿主实例之后」原地改写 `log` 槽位。
   *
   * ## 为什么还要 re-point `surfaceManager.log`
   *
   * `dsh-session:1477` 构造 `SurfaceManager` 时**捕获了当时那个数组引用**
   * （`types/surface.js:496-497 this.log = log`）。只换 `session.log` 改不了
   * 它手里的引用，于是它后续 `validateNext` / `_processDelta` 读的还是旧数组
   * （一个已经没人引用的、装着**真事件**的数组）—— 内存一点没省，而且
   * 新事件推进入新数组后两份日志会分叉。
   *
   * ## 为什么先校验 `_lastProcessedSeq`
   *
   * `SurfaceManager.validateNext`（`surface.js:508-510`）与 `_assertProjections`
   * 都按 `baseSeq + log.length` 推位置。若它没折叠到末尾，换容器后
   * `_processDelta()` 会把 `[0, total)` **当成未处理区间重放一遍**：那是 O(n)
   * 的 fold，且会对已经应用过的 `replace` 再应用一次（surface 节点序列错乱）。
   * 所以对齐校验不通过就**放弃列存**，绝不带病接上。
   *
   * @param {object} session - 宿主 `Session` 实例。
   * @param {Map<number, string> | undefined} inheritedSources - 继承段来源。
   * @returns {boolean} 是否接管成功。
   */
  function tryCompact(session, inheritedSources) {
    if (!compactEnabled) return false
    if (!compactModules.ready) {
      // 装载还没完成（理论上只会出现在「安装后第一个会话立刻 prepare」）：
      // 这个会话跳过列存，绝不用残缺的模块硬接。
      loadCompactModules()
      diag('COMPACT-SKIP reason=modules-not-ready')
      return false
    }
    if (session === null || typeof session !== 'object') return false
    const id = session.id
    if (typeof id !== 'string' || id === '') return false
    if (compactRecords.has(session) || session[STATE] !== undefined) return false
    const log = session.log
    // 必须是「稠密事件容器」而不是 `Array.isArray`：容器接上之后，
    // 重复 prepare / 回盘路径都可能把容器再送进来。
    if (!isDenseEventContainer(log)) return false
    if (isCompactLogContainer(log)) return false
    const total = log.length
    if (!(total >= MIN_EVENTS) || total < compactMinEvents) return false
    // 只对**只读会话**生效：已挂进 store 的活会话不碰（它们随时会 append）。
    let live
    try {
      live = sessions.get(id)
    } catch {
      live = undefined
    }
    if (live !== undefined) return false
    // SurfaceManager 必须已折叠到末尾（理由见上）。
    const sm = session.surfaceManager
    if (sm === null || sm === undefined) return false
    if (sm.baseSeq !== 0) return false
    // ## 必须先取一次 nodes 再做折叠校验（实测：构造完还差一条）
    //
    // `Session` 构造末尾会 `append('session/end-seed')`：`commit` 里
    // `validateNext` 只做**校验 + 记 pendingPlan**，真正 fold 发生在下一次
    // `_processDelta()`（由 `nodes` / `deriveMessages` / `validateNext` 触发）。
    // 所以刚构造完时 `_lastProcessedSeq === total - 2`，直接校验必然误判。
    //
    // `tryWindow` 是靠「预热 `session.surface.nodes`」顺手把这条 fold 掉的；
    // 这里同样先取一次 nodes（与 `computeWindow` 需要的 nodeSeqs 正好同一份）。
    let nodes
    try {
      nodes = [...sm.nodes]
    } catch (error) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=fold ${String(error)}`)
      return false
    }
    if (sm._lastProcessedSeq !== total - 1) {
      diag(
        `COMPACT-SKIP id=${shortId(id)} reason=surface-not-folded`
        + ` last=${sm._lastProcessedSeq} expect=${total - 1}`,
      )
      return false
    }
    // 保留集与窗口化**共用同一套判据**（`computeWindow`）：宿主直接索引读取的
    // seq（surface 节点、被引用的 header、rewrite 对、image targets…）必须是真身，
    // 否则 `deriveMessages` / `foldSurface` 会读到有损正文。
    const { start, keep } = computeWindow(log, total, nodes)
    if (start <= 0) return false
    // 收益太小就不做（保留集占满了前缀 = 白忙）。
    const compacted = start - countBelow(keep, start)
    if (compacted < Math.max(1, Math.floor(compactMinEvents / 2))) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=low-gain prefix=${start} keep=${countBelow(keep, start)}`)
      return false
    }
    const startedAt = Date.now()
    /** @type {Map<number, object>} 保留集：seq → 真身。 */
    const keepEvents = new Map()
    for (const seq of keep) {
      if (seq < start) keepEvents.set(seq, log[seq])
    }
    const tailEvents = log.slice(start)
    const prefixEvents = log.slice(0, start)
    let store
    try {
      store = compactModules.CompactLog.fromEvents(prefixEvents, {
        lruCapacity: compactLru > 0 ? compactLru : DEFAULT_COMPACT_LRU_CAPACITY,
      })
    } catch (error) {
      diag(`COMPACT-SKIP id=${shortId(id)} reason=build ${String(error)}`)
      return false
    }
    // 让出临时数组（列存已经把需要的数据编码进列/字典/fullData）。
    prefixEvents.length = 0
    const resident = typeof store.residentBytes === 'function' ? store.residentBytes() : undefined
    const inheritedCount = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
    /** 共享可变状态：写时切换把真数组写进 `target`。 */
    const state = { target: null }
    /** @type {object} */
    let record
    const container = compactModules.createHybridContainer({
      store,
      prefixEnd: start,
      keepEvents,
      tailEvents,
      state,
      // 列存材料化出来的前缀事件**必须**打「需回盘」标记：
      //   - 写盘守卫靠它把有损事件换回盘上真身；
      //   - fork 的 `rehydrateSeed` 靠它（+ 来源标记）从磁盘重建子会话 seed。
      markPrefix: (seq, event) => markSkeleton(
        event,
        inheritedSources?.get(seq) ?? sourceIdOfSeq(session, seq),
      ),
      onMutate: (kind) => {
        stats.compactWrites += 1
        diag(`COMPACT-WRITE id=${shortId(id)} kind=${kind}（先切回真事件再追加）`)
        decompact(record)
      },
    })
    record = {
      sessionId: id,
      session,
      store,
      container,
      state,
      keepEvents,
      tailEvents,
      /** 列存前缀长度：**切换后依然有效**（那批事件在内存里仍是有损的）。 */
      prefixLength: start,
      inheritedCount,
      inheritedSources,
      switched: false,
      bytes: resident,
      builtMs: Date.now() - startedAt,
      release: () => {
        const shared = record.state
        if (shared !== null && typeof shared === 'object') shared.storeRef && (shared.storeRef.value = undefined)
        record.store = undefined
        record.keepEvents && record.keepEvents.clear()
        record.tailEvents && (record.tailEvents.length = 0)
      },
    }
    // ## 兜底补丁必须先装（stage 4 #13）
    //
    // 列存会话的整段 `snapshotEvents()` 如果走宿主原生实现，会
    // `eventsSnapshot ??= Object.freeze([...this.log])` —— 一次整段请求就把
    // 前缀全部物化并**永久**缓存。补丁里对列存会话短路（见 `compactSnapshot`）。
    const compactProto = Object.getPrototypeOf(session)
    if (!installHoleFallback(compactProto)) {
      stats.rollbacks += 1
      diag(`COMPACT-SKIP id=${shortId(id)} reason=fallback-patch-failed`)
      return false
    }
    // 三处必须同时改（漏一处就会两份日志分叉）：
    session.log = container
    session.surfaceManager.log = container
    session.eventsSnapshot = undefined
    registerCompactRecord(record, container)
    compactRecords.add(session)
    compactSessionRecords.add(record)
    const perEvent = resident === undefined ? 0 : Math.round(resident.total / Math.max(1, start))
    stats.compacted += 1
    stats.compactPrefixEvents += start - countBelow(keep, start)
    const skipped = countBelow(keep, start)
    diag(
      `COMPACT-APPLY id=${shortId(id)} total=${total} prefix=${start}`
      + ` column=${start - skipped} keep=${skipped} tail=${total - start}`
      + ` resident=${resident === undefined ? '?' : `${(resident.total / 1048576).toFixed(2)}MB/${perEvent}B per compacted ev`}`
      + ` build=${Date.now() - startedAt}ms lru=${compactLru}（只读会话接管 log，Array.isArray=false）`,
    )
    return true
  }

  /**
   * 集合里小于 `limit` 的元素个数。
   *
   * @param {Set<number>} set - 集合。
   * @param {number} limit - 上界（不含）。
   * @returns {number} 个数。
   */
  function countBelow(set, limit) {
    let count = 0
    for (const value of set) {
      if (value < limit) count += 1
    }
    return count
  }

  /**
   * 把列存会话**整体切换成真事件数组**（写时切换）。
   *
   * ## 幂等
   *
   * 第一次写入（`push` 陷阱或写盘守卫的 `decompact()` 请求）触发；之后
   * `record.switched === true` 直接返回。**不会**出现「切换两次、日志分叉」。
   *
   * ## 为什么要保留 `record`
   *
   * 切换出来的那批事件是**有损**的（列存只保证宿主 fold / `deriveMessages`
   * 的语义）。所以 `record` 必须留着，让写盘守卫继续按
   * `prefixLength` 把它们逐条换成盘上真身；同时释放列存本身占的内存
   * （typed array 的底层 buffer 才是大头）。
   *
   * @param {object} record - 列存记录。
   * @returns {void}
   */
  function decompact(record) {
    if (record === null || typeof record !== 'object') return
    if (record.switched === true) return
    const startedAt = Date.now()
    const session = record.session
    const container = record.container
    if (container === undefined || container === null) return
    const total = container.length
    const out = new Array(total)
    for (let seq = 0; seq < total; seq += 1) out[seq] = container[seq]
    // 先把目标数组交给容器（`push` 正在穿过它时也要落到这份数组上），
    // 再改 `session.log`：两步之间不能让任何路径读到旧状态。
    record.state.target = out
    session.log = out
    if (session.surfaceManager !== null && session.surfaceManager !== undefined) {
      session.surfaceManager.log = out
    }
    session.eventsSnapshot = undefined
    record.switched = true
    record.container = undefined
    const before = { prefix: record.prefixLength, tail: record.tailEvents.length }
    try {
      record.release?.()
    } catch {
      /* 释放失败不影响正确性 */
    }
    diag(
      `COMPACT-DECOMPACT id=${shortId(record.sessionId)}`
      + ` before=compact(prefix=${before.prefix},tail=${before.tail},total=${total})`
      + ` after=array(len=${out.length}) cost=${Date.now() - startedAt}ms`
      + '（对齐 surfaceManager.log，后续写入与未接入时逐字节相同）',
    )
    // 切换后列存容器不再是 `session.log`：容器身份表可以让位了。
    // **记录本身保留**（写盘守卫还要按 prefixLength 回盘）。
    unregisterCompactRecord(record)
    registerCompactRecord({ ...record, container: undefined }, undefined)
  }

  const originalPrepare = proto.prepare

  /**
   * 若 seed 里含骨架事件，按 seq 从磁盘回盘真身。
   *
   * ## 为什么必须在 prepare 入口做（数据安全硬线）
   *
   * 宿主 `SessionStore.fork()`(dsh-session:2097)：
   *
   *     fork → liveSource.snapshotEvents() → buildForkSeed(events)
   *          → create(seed) → prepare(seed) → persistBatch/materialize
   *
   * `snapshotEvents()` 在窗口化下返回骨架。如果原样当 seed，
   * **子会话文件里写的就是骨架** —— 正文永久丢失，不可逆。
   *
   * `dsh-subagent-fork-in-process:22`（`parent.session.snapshotEvents()`）
   * 走的是同一条路。
   *
   * ## 代价
   *
   * 只有真的 fork 一个**窗口化过**的会话才会走到这里（一次性解压整份日志，
   * 实测 65 MB 会话约 2.6~6 秒）。这是必须付的：宁可慢，不可写坏数据。
   * 没有 rangeRead 注入时保守返回 `undefined` 表示「无法修复」，
   * 由调用方决定回滚——**绝不把骨架当种子用**。
   *
   * @param {readonly object[]} seed - prepare 收到的种子。
   * @returns {readonly object[] | undefined} 修复后的种子；无需修复时原样返回。
   */
  function rehydrateSeed(seed) {
    if (!Array.isArray(seed) || seed.length === 0) return seed
    // 先分类：有骨架吗？有骨架但没有来源标记吗？
    //
    // `无来源标记` 与 `没有骨架` 必须区分开（lead 指出）：前者是**无法修复**的
    // 严重情形（标记在拷贝/重组中丢了），静默跳过只会让后面的
    // 「仍有 N 条补不到真身」看不出原因。所以单独计数并打专属告警。
    //
    // ## 克隆过的骨架也要认出来（persistence 实测）
    //
    // `isSkeletonEvent` 靠 WeakSet，**不跨 `structuredClone` / spread / JSON 往返**。
    // 克隆体没有标记，于是早先这里判「无骨架」直接放行，把克隆骨架当种子用。
    // 靠下游 write-guard 兜住是不该依赖的结构（它一旦出问题就是不可逆损坏）。
    //
    // 所以这里也认合成 id `skeleton-<seq>`：那是唯一跨克隆存活的骨架特征。
    // 但克隆体也**丢了来源标记**（WeakMap 同样不过拷贝边界），因此无法定位磁盘
    // 文件——只能整体拒绝，绝不能当种子用。
    let hasSkeleton = false
    let noSource = 0
    let clonedOnly = 0
    for (const event of seed) {
      if (isSkeletonEvent(event)) {
        hasSkeleton = true
        if (skeletonSourceOf(event) === undefined) noSource += 1
        continue
      }
      // 没有标记但带合成 id → 克隆过的骨架（来源必然也丢了）。
      if (hasSyntheticId(event)) {
        hasSkeleton = true
        clonedOnly += 1
      }
    }
    // 没有骨架：正常的冷读路径，原样返回（零开销）。
    if (!hasSkeleton) return seed
    if (clonedOnly > 0) {
      stats.seedNoSource += clonedOnly
      diag(
        `WINDOW-SEED-CLONED ${clonedOnly} 条骨架被克隆过（合成 id 仍在，标记已丢）`
        + '（无法定位磁盘文件，拒绝当种子用）',
      )
      stats.seedUnfixed += 1
      return undefined
    }
    if (noSource > 0) {
      stats.seedNoSource += noSource
      diag(
        `WINDOW-SEED-NO-SOURCE ${noSource} 条骨架缺来源标记`
        + `（标记在拷贝/重建中丢失，无法定位磁盘文件）`,
      )
      // 有缺标记的就整体拒绝：残缺修复等于写坏数据。
      stats.seedUnfixed += 1
      return undefined
    }
    if (rangeRead === undefined) {
      stats.seedUnfixed += 1
      diag('WINDOW-SEED-SKELETON 种子含骨架但未注入区间读取（拒绝把骨架当种子，返回 undefined）')
      return undefined
    }
    const startedAt = Date.now()
    const total = seed.length
    // ## 必须**按来源分组**回盘（缺陷 D 第二层，lead 指出）
    //
    // fork 出来的会话是混合日志：继承段（`seq < inheritedEventCount`）在**父**
    // 文件里，自有段在本文件里。所以同一份 seed 里的骨架可能指向**多个**会话 id。
    //
    // 早先只取第一条骨架的 sourceId，然后 `[0,total)` 整段用它：
    //   - 孙会话（fork 的 fork）第一条骨架是**祖父** id，
    //     但 `[0,total)` 包含子会话自有事件，那些 seq 在祖父文件里不存在
    //   - → `missing > 0` → 返回 undefined → **孙会话 fork 直接失败**
    //
    // 现在按 sourceId 分组，每组只读自己的区间，再按 seq 合并。
    // 顺带把「整份 `[0,total)` 一次解压」优化成「只读真正需要的区间」。
    const bySource = new Map()
    for (const event of seed) {
      if (!isSkeletonEvent(event)) continue
      const id = skeletonSourceOf(event)
      if (id === undefined || typeof event.seq !== 'number') continue
      const bucket = bySource.get(id)
      if (bucket === undefined) bySource.set(id, [event.seq])
      else bucket.push(event.seq)
    }
    if (bySource.size === 0) return undefined
    const bySeq = new Map()
    for (const [id, seqs] of bySource) {
      let lo = Infinity
      let hi = -Infinity
      for (const seq of seqs) {
        if (seq < lo) lo = seq
        if (seq > hi) hi = seq
      }
      let real
      try {
        real = rangeRead({ id }, lo, hi + 1)
      } catch (error) {
        stats.seedUnfixed += 1
        diag(`WINDOW-SEED-SKELETON 回盘异常 id=${shortId(id)} [${lo},${hi + 1}) ${String(error)}`)
        return undefined
      }
      if (!Array.isArray(real) || real.length === 0) {
        stats.seedUnfixed += 1
        diag(`WINDOW-SEED-SKELETON 回盘失败 id=${shortId(id)} [${lo},${hi + 1}) 需 ${seqs.length} 条`)
        return undefined
      }
      for (const event of real) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
    }
    // 骨架以外的事件（真实事件）优先原样保留；骨架换成回盘真身。
    const fixed = new Array(total)
    let replaced = 0
    let missing = 0
    for (let index = 0; index < total; index++) {
      const event = seed[index]
      if (!isSkeletonEvent(event)) { fixed[index] = event; continue }
      const hit = bySeq.get(event.seq)
      if (hit === undefined) { fixed[index] = event; missing += 1; continue }
      fixed[index] = hit
      replaced += 1
    }
    if (missing > 0) {
      stats.seedUnfixed += 1
      diag(
        `WINDOW-SEED-SKELETON 仍有 ${missing} 条补不到真身 sources=${bySource.size}`
        + ` replaced=${replaced}（拒绝把骨架当种子，返回 undefined）`,
      )
      return undefined
    }
    stats.seedRehydrated += 1
    diag(
      `WINDOW-SEED-REHYDRATE sources=${bySource.size} events=${total}`
      + ` replaced=${replaced} cost=${Date.now() - startedAt}ms`,
    )
    return fixed
  }

  /**
   * 写盘前把一批事件里的骨架回盘成真身（GAP 1）。
   *
   * ## 为什么要单独一个入口（persistence 实测）
   *
   * 写盘有**两条**路，`prepare` 只覆盖其中一条：
   *
   * | 写盘路径 | 经 prepare？ | 谁 |
   * |---|---|---|
   * | `create(seed)` / `fork()` / subagent fork | **是** | 被 `rehydrateSeed` 拦住 |
   * | `persistBatch` / `materialize` | **否** | `agent-loop:1676 appendUnstoredSuffix` |
   *
   * 后者拿 `session.snapshotEvents(storedCount)` 切片直接 `handle.append()`。
   * 当前宿主实现下该切片只含尾部窗新事件（`storedCount` 在 restore 时等于当时
   * 总数，之后只追加），**实测不可达**；但这条依赖是隐式的，
   * 一旦宿主改动就变成「静默空正文落盘」——persistence 已证实这种损坏
   * **重读时零报错**，无法事后发现。
   *
   * 所以提供显式修复入口，由 `index.js` 接到 `persistBatch`/`materialize` 上。
   * 规则与 `write-guard` 一致：**宁可少写一条，不可写坏一条**——补不到真身就丢弃并告警。
   *
   * @param {string} sessionId - 会话 id（骨架缺来源标记时的兜底）。
   * @param {readonly object[]} events - 待写事件。
   * @returns {{ events: readonly object[], repaired: number, dropped: number } | undefined}
   *   结果；无骨架时原样返回 `{events, repaired:0, dropped:0}`；
   *   有骨架但无法回盘（未注入 rangeRead）时返回 `undefined`（调用方应整批拒绝）。
   */
  function rehydrateForWrite(sessionId, events) {
    if (!Array.isArray(events) || events.length === 0) {
      return { events, repaired: 0, dropped: 0 }
    }
    // 快速路径：没有骨架就原样返回（正常发消息走这条，零开销）。
    let hasSkeleton = false
    for (const event of events) {
      if (isSkeletonEvent(event)) { hasSkeleton = true; break }
    }
    if (!hasSkeleton) return { events, repaired: 0, dropped: 0 }
    if (rangeRead === undefined) {
      stats.writeUnfixed += 1
      diag(`WINDOW-WRITE-SKELETON 待写批次含骨架但未注入区间读取 id=${shortId(sessionId)}`)
      return undefined
    }
    // 收集来源：**按 sourceId 分组**（缺陷 D 第二层），每组只读自己的区间。
    //
    // 早先 `sourceId ??= skeletonSourceOf(event)` 只取第一条，然后整批用一个 id：
    // fork 出来的会话里继承段在父文件、自有段在本文件，单一 id 必然读不全。
    const bySource = new Map()
    for (const event of events) {
      if (!isSkeletonEvent(event)) continue
      if (typeof event.seq !== 'number') continue
      const id = skeletonSourceOf(event) ?? sessionId
      const bucket = bySource.get(id)
      if (bucket === undefined) bySource.set(id, [event.seq])
      else bucket.push(event.seq)
    }
    if (bySource.size === 0) return { events, repaired: 0, dropped: 0 }
    const startedAt = Date.now()
    const bySeq = new Map()
    const failedSources = new Set()
    for (const [id, seqs] of bySource) {
      let lo = Infinity
      let hi = -Infinity
      for (const seq of seqs) {
        if (seq < lo) lo = seq
        if (seq > hi) hi = seq
      }
      let real
      try {
        real = rangeRead({ id }, lo, hi + 1)
      } catch (error) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 回盘异常 id=${shortId(id)} [${lo},${hi + 1}) ${String(error)}`)
        continue
      }
      if (!Array.isArray(real) || real.length === 0) {
        stats.writeUnfixed += 1
        failedSources.add(id)
        diag(`WINDOW-WRITE-SKELETON 回盘失败 id=${shortId(id)} [${lo},${hi + 1})`)
        continue
      }
      for (const event of real) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
    }
    // ---- T2：窄区间读没补到的，**整份读该来源文件再解码**（慢一次，但正确）----
    //
    // 生产实测（2026-12-08，会话 a84d0598 / 53,458 条）：窗口化把窗口外清成
    // 骨架后，`persistBatch` 的批次一旦含骨架，窄区间 `rangeRead({id}, lo, hi+1)`
    // 可能整段读空（帧边界 / 区间跨过被清掉的槽），T1 全空 → 下面 `bySeq.size===0`
    // → 返回 undefined → `index.js` 裸抛 → **用户发消息永久静默失败**。
    // 窄区间读是优化，不是正确性依赖：读空了就退回整份读，用正确性兜住。
    const missingSeqsOf = (id) => {
      const bucket = bySource.get(id)
      if (!Array.isArray(bucket)) return []
      const missing = []
      for (const seq of bucket) {
        const hit = bySeq.get(seq)
        if (hit === undefined || isSkeletonEvent(hit)) missing.push(seq)
      }
      return missing
    }
    for (const id of [...bySource.keys()]) {
      const missing = missingSeqsOf(id)
      if (missing.length === 0) continue
      let whole
      try {
        // 上界取 2^31-1：等价于「整份」，由 range-reader 自行截到文件尾。
        whole = rangeRead({ id }, 0, 2147483647)
      } catch (error) {
        diag(
          `WINDOW-WRITE-SKELETON T2整份读异常 id=${shortId(id)} 缺=${missing.length}`
          + ` [${missing[0]}..${missing[missing.length - 1]}] ${String(error)}`,
        )
        continue
      }
      if (!Array.isArray(whole) || whole.length === 0) {
        diag(`WINDOW-WRITE-SKELETON T2整份读为空 id=${shortId(id)} 缺=${missing.length}`)
        continue
      }
      let covered = 0
      for (const event of whole) {
        if (typeof event?.seq !== 'number') continue
        // 真身才收：整份读里同样可能是骨架（内存侧拷出来的），不能拿骨架顶真身。
        if (isSkeletonEvent(event)) continue
        bySeq.set(event.seq, event)
        covered += 1
      }
      diag(
        `WINDOW-WRITE-SKELETON T2整份读 id=${shortId(id)} 读入=${whole.length}`
        + ` 覆盖=${covered} 仍缺=${missingSeqsOf(id).length}`,
      )
    }
    // T1+T2 都读不到 → 整批拒绝（调用方抛错，宁可写失败不可写坏）。
    // **必须留 diag**：这里静默返回 undefined 就是「发消息发不出去且无报错」的根因。
    if (bySeq.size === 0) {
      stats.writeUnfixed += 1
      const detail = [...bySource.keys()]
        .map((id) => `${shortId(id)}:需${bySource.get(id).length}`)
        .join(',')
      diag(
        `WINDOW-WRITE-SKELETON 回盘彻底失败 id=${shortId(sessionId)}`
        + ` batch=${events.length} sources=[${detail}] failedSources=${failedSources.size}`
        + '（T1窄区间+T2整份读均无真身，整批拒绝写盘）',
      )
      return undefined
    }
    const out = []
    let repaired = 0
    let dropped = 0
    const offenders = []
    for (const event of events) {
      if (!isSkeletonEvent(event)) { out.push(event); continue }
      const hit = bySeq.get(event.seq)
      if (hit === undefined || isSkeletonEvent(hit)) {
        // 回盘不到真身 → **整批拒绝**（缺陷 E）。
        //
        // 早先这里是「丢弃该条、继续写其余」。这是错的：宿主
        // `persistence.append()` 要求批次 seq 从 `observedLength` 起**连续**，
        // 少一条立刻抛
        //
        //     append seq mismatch: expected 54996 at index 54996, got 54997
        //
        // 结果是**一条都写不进去**，而错误信息完全暴露不出根因（用户看到的是
        // seq mismatch，真实原因是骨架回盘失败）。比写坏更难查。
        //
        // 所以改成整批拒绝，让 `index.js` 抛
        // `refusing to persist window skeletons`——错误信息直接指向真因，
        // 且绝不产生 seq 空洞。
        //
        // ## 绝对不要重排 seq
        //
        // `session/title.data.messageSeqs`、`image/offload.data.targets[].seq`、
        // `sourceEventSeqs`、`command/done.data.sourceEventSeq`、
        // `compaction.shadowedSeqs` 全部硬引用**绝对 seq**。重排等于让所有引用
        // 指向错误的事件——那种损坏比缺一条隐蔽得多，绝不允许。
        dropped += 1
        stats.writeDropped += 1
        if (offenders.length < 8) offenders.push(`${event.seq}:${event.type}`)
        diag(
          `WINDOW-WRITE-DROP id=${shortId(sessionId)} seq=${event.seq} ${event.type}`
          + ` source=${shortId(skeletonSourceOf(event) ?? sessionId)}`
          + '（整批拒绝，避免 seq 空洞）',
        )
        continue
      }
      out.push(hit)
      repaired += 1
    }
    stats.writeRehydrated += repaired
    // 有任何一条补不到 → 整批拒绝。
    if (dropped > 0) {
      stats.writeUnfixed += 1
      diag(
        `WINDOW-WRITE-ABORT id=${shortId(sessionId)} dropped=${dropped}/${events.length}`
        + ` offenders=[${offenders.join(',')}]`
        + ` sources=${bySource.size} failedSources=${failedSources.size}`
        + '（T1窄区间+T2整份读均补不到真身，拒绝整批写盘）',
      )
      return undefined
    }
    diag(
      `WINDOW-WRITE-REHYDRATE sources=${bySource.size} repaired=${repaired}`
      + ` failedSources=${failedSources.size}`
      + ` cost=${Date.now() - startedAt}ms`,
    )
    return { events: out, repaired, dropped }
  }

  // ==================== fork / restore 快路径（fastRestore）====================
  //
  // 设计见模块头「fork / restore 快路径」。这里只放三块：
  //   1. {@link seedFastPlan} / {@link seedFastCloneTail}：判定 + 克隆尾部
  //   2. {@link ensureCreatePatch}：把 `Session.create` 换成「命中登记就改走 fromRestore」
  //   3. 在 `prepare` 包装里登记 seed（见 prepare 内的 `fastRestore` 段）
  //
  // **为什么登记在 prepare、判断在 Session.create**：prepare 手里只有调用方给的
  // 半成品 meta（没有 version/id），而 create 手里 id / 完整 header /
  // inheritedEventCount / projections 全齐。所以「安全判定」放 prepare（那里能拿到
  // 调用方真正要用的 seed），「换通道」放 create（那里什么都是现成的）。

  /** 宿主 `Session` 类（延迟解析，来自任一活会话的 constructor）。 */
  let sessionClass
  /** 已在 prepare 里判定为「可共享」的 seed 数组；由 create 补丁消费一次。 */
  const fastSeeds = new WeakSet()
  /** 当前安装的 create 补丁（撤销用）。 */
  let createPatch

  /**
   * 判定一份 seed 能否走 `shared-frozen`。
   *
   * @param {readonly object[]} seed - 待建会话的种子事件。
   * @returns {{ kind: 'all' } | { kind: 'tail', first: number } | { kind: 'skip', reason: string }}
   *   `all` = 全部已冻结；`tail` = 前 `first` 条冻结、其后恰好是连续未冻结后缀；
   *   `skip` = 放弃（带原因）。
   */
  function seedFastPlan(seed) {
    const total = seed.length
    let first = -1
    for (let index = 0; index < total; index += 1) {
      if (!isEventFrozen(seed[index])) { first = index; break }
    }
    if (first === -1) return { kind: 'all' }
    // 未冻结的必须**恰好是一段后缀**：中间再出现冻结事件，说明这批事件的来源
    // 不可判定（例如窗口化会话回盘出的整段未冻结事件里混入尾部窗的真身），
    // 一律放弃，交给宿主 snapshot 通道。
    for (let index = first; index < total; index += 1) {
      const event = seed[index]
      if (event === null || typeof event !== 'object') return { kind: 'skip', reason: 'not-object' }
      if (isEventFrozen(event)) return { kind: 'skip', reason: 'unfrozen-hole' }
    }
    const tail = total - first
    if (tail > FAST_RESTORE_TAIL_LIMIT) {
      return { kind: 'skip', reason: `unfrozen-prefix-${tail}` }
    }
    return { kind: 'tail', first }
  }

  /**
   * 克隆 + 深冻结 seed 的未冻结后缀，返回新的 seed 数组（不改动入参）。
   *
   * ## 为什么克隆而不是原地深冻结
   *
   * 原地冻结会改动**调用方持有**的对象（`prepare` 的 seed 是借来的）。宿主自己的
   * snapshot 通道也只冻结拷贝，调用方对象保持可变。这里保持同语义。
   * 尾部最多 {@link FAST_RESTORE_TAIL_LIMIT} 条，克隆成本可忽略。
   *
   * ## 为什么克隆用 JSON 往返而不是 structuredClone
   *
   * snapshot 通道对每条事件做 `snapshotJsonValue`：非 JSON 值（`undefined`、
   * `Date`、函数、Symbol 键…）会让它返回 `undefined` → 抛错。快路径跳过那步，
   * 所以这里用 JSON 往返 + `isDeepStrictEqual` 复刻同一个判定：往返不丢信息才收下，
   * 否则放弃快路径（让宿主的 snapshot 通道照常报错）。
   *
   * @param {readonly object[]} seed - 原始 seed。
   * @param {number} first - 第一个未冻结下标。
   * @returns {object[] | undefined} 新的 seed 数组；任一条不可无损 JSON 往返时 undefined。
   */
  function seedFastCloneTail(seed, first) {
    const out = seed.slice(0, first)
    for (let index = first; index < seed.length; index += 1) {
      const event = seed[index]
      let clone
      try {
        clone = JSON.parse(JSON.stringify(event))
      } catch {
        return undefined
      }
      if (clone === null || typeof clone !== 'object' || !isDeepStrictEqual(clone, event)) {
        return undefined
      }
      out.push(freezeStoredEvent(clone))
    }
    return out
  }

  /**
   * 判断 `Session.create` 收到的是否是宿主 `prepare` 组好的完整 canonical header。
   *
   * 只有完整 header 才能直接交给 `Session.fromRestore`（它会走
   * `validateRestoredSessionHeader`，要求 version/id/createdAt/isSeeded 齐全）。
   * `Session.create` 被别处直接调用时 header 可能省略，那种情况一律不碰。
   *
   * @param {string} id - 会话 id。
   * @param {unknown} header - create 收到的 header。
   * @returns {boolean} 是否可直接交给 fromRestore。
   */
  function validFastHeader(id, header) {
    if (header === null || typeof header !== 'object' || Array.isArray(header)) return false
    const prototype = Reflect.getPrototypeOf(header)
    if (prototype !== Object.prototype && prototype !== null) return false
    return header.version === 4
      && header.id === id
      && typeof header.isSeeded === 'boolean'
      && typeof header.createdAt === 'number'
      && Number.isSafeInteger(header.createdAt)
      && header.createdAt >= 0
  }

  /**
   * 记住宿主 `Session` 类（来自任一活会话）。
   *
   * @param {unknown} candidate - Session 实例或类本身。
   * @returns {Function | undefined} Session 类。
   */
  function captureSessionClass(candidate) {
    if (sessionClass !== undefined) return sessionClass
    if (candidate === null || candidate === undefined) return undefined
    const ctor = typeof candidate === 'function' ? candidate : candidate.constructor
    if (typeof ctor !== 'function') return undefined
    if (typeof ctor.create !== 'function' || typeof ctor.fromRestore !== 'function') return undefined
    sessionClass = ctor
    return sessionClass
  }

  /**
   * 装 `Session.create` 补丁（幂等）。
   *
   * @returns {boolean} 是否可用（拿不到 Session 类 / 类是冻结的 → false，跳过快路径）。
   */
  function ensureCreatePatch() {
    if (createPatch !== undefined) return true
    let target = sessionClass
    if (target === undefined) {
      try {
        if (typeof sessions.list === 'function') {
          for (const live of sessions.list()) {
            target = captureSessionClass(live)
            if (target !== undefined) break
          }
        }
      } catch {
        // 拿不到活会话就放弃：快路径是纯优化，缺了就回退宿主原通道。
      }
    }
    if (target === undefined) return false
    const current = target.create
    if (typeof current !== 'function') return false
    // 热重载：旧补丁还在时接着它下面那一层原始实现，别把链条串成两层。
    const original = current[CREATE_PATCHED] === true
      ? (current[CREATE_ORIGINAL] ?? current)
      : current
    /**
     * `Session.create(id, seed, header, inheritedEventCount, projections)` 的替身。
     *
     * 只对「prepare 里刚刚登记过」的 seed 生效（WeakSet 命中即消费），其余
     * 一律原样转交原始实现 —— 所以直接调用 `Session.create` 的其它宿主代码不受影响。
     */
    function create(id, seed, header, inheritedEventCount, projections) {
      if (fastSeeds.has(seed)) {
        fastSeeds.delete(seed)
        if (validFastHeader(id, header)) {
          stats.fastRestore += 1
          return target.fromRestore(id, seed, header, inheritedEventCount, 'shared-frozen', projections)
        }
        stats.fastRestoreSkip += 1
        diag(`WINDOW-FAST-RESTORE-SKIP reason=header-not-canonical id=${shortId(id)}`)
      }
      return original.call(this, id, seed, header, inheritedEventCount, projections)
    }
    create[CREATE_PATCHED] = true
    create[CREATE_ORIGINAL] = original
    try {
      Object.defineProperty(target, 'create', {
        value: create,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    } catch (error) {
      diag(`WINDOW-FAST-RESTORE-SKIP reason=patch-failed ${String(error)}`)
      return false
    }
    createPatch = { target, original, patched: create }
    diag('WINDOW-FAST-RESTORE-ARMED（fork/create(seed) 走 fromRestore 快路径）')
    return true
  }

  /**
   * 包装 prepare：Session 构造完成后尝试窗口化。
   *
   * @param {string | undefined} id - 会话 id。
   * @param {object | undefined} options - 构造选项。
   * @returns {object} Session。
   */
  function prepare(id, options) {
    /** 本次 prepare 是否从「含骨架的 seed」回盘而来。 */
    let rehydratedFromSeed = false
    /**
     * 「seq → 真实来源会话 id」映射。
     *
     * ## 为什么必须在这里记、并一路传给 tryWindow（缺陷 D 的正确修法）
     *
     * fork 链路：
     *   1. A 窗口化 → `A.snapshotEvents()` 全是骨架，`skeletonSourceOf = A`
     *   2. `fork` → `buildForkSeed` → `create(B, { seed })`
     *   3. **这里** `rehydrateSeed(seed)` 靠 `skeletonSourceOf` 拿到了 A，
     *      从 A 的文件回盘成功 —— **此刻是唯一确知「这批 seq 来自 A」的时刻**
     *   4. `originalPrepare` 建出 B
     *
     * 如果第 4 步之后重新窗口化 B 时只用 `session.id`（或 `header.parentSession`，
     * fork 根本不传它），继承前缀就会被标成 B —— 而那些 seq 只在 A 的文件里，
     * 落盘时读不到 → fork 失败。
     *
     * 所以把第 3 步的知识留存下来传给 `tryWindow`。
     */
    /** @type {Map<number, string> | undefined} */
    let inheritedSources
    if (enabled && options !== null && typeof options === 'object' && Array.isArray(options.seed)) {
      // 回盘**之前**先记下每段骨架的真实来源（回盘后骨架就被替换掉了）。
      for (const event of options.seed) {
        if (!isSkeletonEvent(event)) continue
        const source = skeletonSourceOf(event)
        if (source === undefined || typeof event.seq !== 'number') continue
        inheritedSources ??= new Map()
        inheritedSources.set(event.seq, source)
      }
      const repaired = rehydrateSeed(options.seed)
      // undefined 表示「种子含骨架且补不回来」：绝不能把骨架当种子落盘。
      if (repaired === undefined) {
        throw new Error('session-firstpaint: refusing to build a Session from window skeletons (rehydrate failed)')
      }
      if (repaired !== options.seed) {
        options = { ...options, seed: repaired }
        rehydratedFromSeed = true
      }
    }
    // ---- fork/restore 快路径：判定 + 登记（见模块头「fork / restore 快路径」）----
    //
    // 必须放在 `rehydrateSeed` **之后**：骨架回盘会把 seed 换成真身事件，
    // 判定要看的是最终交给宿主的这批对象。
    if (fastRestore
      && options !== null
      && typeof options === 'object'
      && options.eventState === undefined
      && Array.isArray(options.seed)
      && options.seed.length > 0) {
      const startedAt = Date.now()
      const plan = seedFastPlan(options.seed)
      if (plan.kind === 'skip') {
        stats.fastRestoreSkip += 1
        stats.fastRestoreMs += Date.now() - startedAt
        diag(`WINDOW-FAST-RESTORE-SKIP reason=${plan.reason} events=${options.seed.length}`)
      } else if (!ensureCreatePatch()) {
        stats.fastRestoreSkip += 1
        stats.fastRestoreMs += Date.now() - startedAt
        diag(`WINDOW-FAST-RESTORE-SKIP reason=no-session-class events=${options.seed.length}`)
      } else {
        let fastSeed = options.seed
        let clonedTail = 0
        if (plan.kind === 'tail') {
          const cloned = seedFastCloneTail(options.seed, plan.first)
          if (cloned === undefined) {
            stats.fastRestoreSkip += 1
            stats.fastRestoreMs += Date.now() - startedAt
            diag(`WINDOW-FAST-RESTORE-SKIP reason=tail-not-json events=${options.seed.length}`)
            fastSeed = undefined
          } else {
            fastSeed = cloned
            clonedTail = cloned.length - plan.first
          }
        }
        if (fastSeed !== undefined) {
          if (fastSeed !== options.seed) options = { ...options, seed: fastSeed }
          fastSeeds.add(fastSeed)
          stats.fastRestoreTail += clonedTail
          stats.fastRestoreMs += Date.now() - startedAt
          diag(
            `WINDOW-FAST-RESTORE id=${typeof id === 'string' ? shortId(id) : '(mint)'} events=${fastSeed.length}`
            + ` frozenTail=${clonedTail} cost=${Date.now() - startedAt}ms`,
          )
        }
      }
    }
    const session = originalPrepare.call(this, id, options)
    // 记住宿主 Session 类：之后任何 fork 都能直接装 create 补丁。
    if (sessionClass === undefined) captureSessionClass(session)
    // ## 列存（形态 B）与窗口化**互相独立**
    //
    // 两条都是「把旧事件槽位换掉」的通道，同一会话只能命中一条：
    // 先试列存（只对只读会话生效、收益更大），成功就直接返回，不再窗口化。
    // 注意这一步必须在 `if (!enabled) return session` **之前**：
    // `compactEnabled` 与 `enabled`（窗口化）是两个独立开关。
    if (compactEnabled) {
      try {
        if (tryCompact(session, inheritedSources)) return session
      } catch (error) {
        stats.rollbacks += 1
        diag(`COMPACT-ERROR ${String(error)}`)
      }
    }
    if (!enabled) return session
    // ## 只有在**完全没有来源信息**时才跳过立即窗口化（缺陷 D 第二层）
    //
    // 早先无条件跳过「回盘建出的会话」，把整条 fork 链毁了（lead 推演 + 实测）：
    //
    //   1. B 的 seed（来自已窗口化的 A）含骨架 → 回盘成功 → 跳过窗口化
    //   2. **B 变成全量真身常驻**
    //   3. `B.snapshotEvents()` 返回真事件 → **B 的 provenance 彻底消失**
    //   4. C fork B → C 的 seed 全是真事件 → `inheritedSources` 为空
    //   5. C 窗口化 → `sourceIdOfSeq` 拿不到父 id → 继承段标成 C 自己
    //   6. C 落盘 → 按 C 读继承前缀 → 失败（smoke 的 `骨架来源数=1 [c]`）
    //
    // 有 `inheritedSources` 时重新骨架化是**正确且必需**的：继承段会被标回
    // 真正持有它的会话（A），B 也保住窗口化收益，链可以逐层递归。
    // 没有来源信息时重新骨架化必然标错，才需要跳过。
    const hasProvenance = inheritedSources !== undefined && inheritedSources.size > 0
    if (rehydratedFromSeed && !hasProvenance) {
      stats.windowSkippedFresh += 1
      diag(`WINDOW-SKIP 无来源信息，不立即窗口化 id=${shortId(session?.id)}`)
      return session
    }
    try {
      tryWindow(session, inheritedSources)
    } catch (error) {
      stats.rollbacks += 1
      diag(`WINDOW-ERROR ${String(error)}`)
    }
    return session
  }

  Object.defineProperty(proto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.checked === 0 && stats.reloads === 0 && stats.holes === 0
      && stats.fastRestore === 0 && stats.fastRestoreSkip === 0) return
    const avgReload = stats.reloads === 0 ? 0 : Math.round(stats.reloadMs / stats.reloads)
    // fork/restore 快路径与窗口化是两条独立通道，窗口化关闭时也要单独报出来，
    // 否则线上看不出快路径到底命中没有。
    if (stats.fastRestore !== 0 || stats.fastRestoreSkip !== 0) {
      const avgFast = stats.fastRestore === 0 ? 0 : Math.round(stats.fastRestoreMs / stats.fastRestore)
      diag(
        `WINDOW-FAST-RESTORE-STATS hit=${stats.fastRestore} skip=${stats.fastRestoreSkip}`
        + ` frozenTail=${stats.fastRestoreTail} avg=${avgFast}ms`,
      )
      stats.fastRestore = 0
      stats.fastRestoreSkip = 0
      stats.fastRestoreTail = 0
      stats.fastRestoreMs = 0
    }
    if (stats.checked === 0 && stats.reloads === 0 && stats.holes === 0) return
    diag(
      `WINDOW checked=${stats.checked} windowed=${stats.windowed}`
      + ` droppedEvents=${stats.droppedEvents} rollback=${stats.rollbacks}`
      + ` skeleton=${stats.skeletonEvents}ev/${(stats.skeletonBytes / 1048576).toFixed(1)}MB`
      + ` reloads=${stats.reloads}/${avgReload}ms fail=${stats.reloadFail}`
      + ` holeReads=${stats.holes} wideHoleReads=${stats.wideHoles}`
      + ` rangeEvicted=${stats.rangeEvicted} wideReleased=${stats.wideReleased}`
      + ` noProvenance=${stats.skeletonNoProvenance}`
            + ` window=${windowSize} enabled=${enabled}`,
    )
    stats.checked = 0
    stats.windowed = 0
    stats.droppedEvents = 0
    stats.rollbacks = 0
    stats.reloads = 0
    stats.reloadMs = 0
    stats.reloadFail = 0
    stats.holes = 0
    stats.wideHoles = 0
    stats.rangeEvicted = 0
    stats.wideReleased = 0
    stats.skeletonEvents = 0
    stats.skeletonBytes = 0
    stats.skeletonNoProvenance = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  /**
   * 撤销：尽力还原已窗口化会话，然后**真撤** Session 原型补丁。
   *
   * ## 为什么必须真撤（线上事故）
   *
   * 早先这里只撤 `prepare` 包装，故意留着 `Session.prototype` 的
   * `eventAt` / `snapshotEvents` 补丁，理由是「怕撤掉后活跃窗口化会话读空洞」。
   *
   * 后果是**旧补丁连同它捕获的旧 `rangeRead` 闭包一起活着**，热重载后新装的
   * `range-reader`（带索引失效检测）根本接管不到已窗口化的会话。线上实测：
   *
   *     RANGE id=6e78a916 [104434,105148) events=0 cost=0ms frames=43055
   *
   * `frames=43055` 是旧索引，文件实际已 43,396 帧。于是每次读都从错位的帧
   * 边界出发返回空数组，而新代码才有的 `RANGE-EMPTY` 告警从未出现——
   * 因为跑的是旧实例。这条会一直持续到进程重启。
   *
   * ## 现在怎么做
   *
   * 1. 用 `st.ranges` 把已窗口化会话的 `log` 空洞尽量填回。
   * 2. 无论填没填满，都撤掉原型补丁——填不满的会话读窗口外会得到 `undefined`，
   *    这是**显式缺失**而不是静默错位；新装的 `range-reader` / `surface-body`
   *    会接管后续读取。
   * 3. 清掉每个会话的窗口状态，让它们回到原生实现。
   */
  const stop = () => {
    clearInterval(timer)
    // 撤标题快取（热重载时必须还原宿主原型，否则新实例的包装会套在旧包装外面）。
    try {
      titleFast?.restore?.()
    } catch {
      /* 还原失败不阻止卸载 */
    }
    // ## 先把已接上列存容器的会话还原成真数组（形态 B 的回滚点）
    //
    // 不还原的话，活会话会带着**旧闭包**（旧 `rangeRead`、旧列存）跑到下次重启
    // —— 与文件头记录的热重载事故同性质。`decompact` 是幂等的：
    // 已切换的会话直接返回。
    let compactRestored = 0
    for (const record of compactSessionRecords) {
      try {
        if (record.switched !== true) decompact(record)
        record.release?.()
        compactRestored += 1
      } catch (error) {
        diag(`COMPACT-STOP-FAIL id=${shortId(record.sessionId)} ${String(error)}`)
      }
    }
    compactSessionRecords.clear()
    if (proto.prepare === prepare) {
      Object.defineProperty(proto, 'prepare', {
        value: originalPrepare,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    // 撤 Session 原型补丁（恢复原始实现）
    let restoredProto = false
    if (sessionProtoPatched && patchedSessionProto !== undefined && patchedOriginals !== undefined) {
      try {
        Object.defineProperty(patchedSessionProto, 'eventAt', {
          value: patchedOriginals.eventAt,
          writable: true,
          configurable: true,
          enumerable: false,
        })
        Object.defineProperty(patchedSessionProto, 'snapshotEvents', {
          value: patchedOriginals.snapshotEvents,
          writable: true,
          configurable: true,
          enumerable: false,
        })
        delete patchedSessionProto[PATCHED]
        restoredProto = true
      } catch {
        // 还原失败：补丁留着，但下面的状态清理仍会让读取走显式缺失
      }
      sessionProtoPatched = false
      patchedSessionProto = undefined
      patchedOriginals = undefined
    }
    if (typeof proto[PATCHED] === 'function') delete proto[PATCHED]
    // 撤 `Session.create` 补丁：不撤就会一直留着对旧 fastSeeds 的引用闭包，
    // 热重载后的新模块登记不到它（和上面原型补丁同一个理由）。
    let createRestored = false
    if (createPatch !== undefined) {
      const { target, original, patched } = createPatch
      if (target.create === patched) {
        try {
          Object.defineProperty(target, 'create', {
            value: original,
            writable: true,
            configurable: true,
            enumerable: false,
          })
          createRestored = true
        } catch {
          // 还原失败：补丁留着，但它只对旧 fastSeeds 里的 seed 生效（WeakSet 已空）。
        }
      }
      createPatch = undefined
    }
    diag(
      `WINDOW stopped protoRestored=${restoredProto} createRestored=${createRestored}`
      + ` compactReturned=${compactRestored}`
      + '（原型补丁已撤，已窗口化的会话窗口外读将返回 undefined，由 range-reader 接管）',
    )
  }
  proto[PATCHED] = stop
  // 开关打开时才装载列存模块（默认关 → 这两个文件从不被加载，
  // 发布包不包含它们也完全无影响，见 `compactModules` 的说明）。
  if (compactEnabled) loadCompactModules()
  diag(
    `WINDOW-ARMED v4-dual (enabled=${enabled}, window=${windowSize}, minEvents=${MIN_EVENTS},`
    + ` rangeChunk=${RANGE_CHUNK}, maxRanges=${MAX_RANGES},`
    + ` rangeRead=${typeof rangeRead === 'function' ? 'yes' : 'no'},`
    + ` fastRestore=${fastRestore}`
    // 关闭态**不加任何字段**：保证这条日志行与未接入列存时逐字节相同
    // （开关打开才追加 `, compact=on(...)`）。
    + (compactEnabled ? `, compact=on(minEvents=${compactMinEvents},lru=${compactLru})` : '')
    + ')',
  )

  return {
    stop,
    materialize,
    /**
     * 把一批事件里的骨架按 seq 回盘成真身（写盘前调用）。
     *
     * ## 为什么需要这个独立入口（GAP 1，persistence 实测）
     *
     * 写盘有**两个**入口，`prepare` 只覆盖其中一个：
     *
     * | 入口 | 是否经 prepare |
     * |---|---|
     * | `fork` / `create(seed)` / subagent fork | **是** → 已被 `rehydrateSeed` 拦住 |
     * | `persistBatch` / `materialize`（`agent-loop:1676 appendUnstoredSuffix`） | **否** |
     *
     * 后者拿 `session.snapshotEvents(storedCount)` 切片直接落盘，永远不经过
     * `prepare`。当前宿主代码下该切片只含尾部窗新事件（`storedCount` 在
     * prepare 后等于当时总数，之后只追加），**实测不可达**；但这条依赖是隐式的，
     * 一旦宿主改动就会变成静默空正文落盘。所以提供一个显式修复入口，
     * 由 `index.js` 接到写盘路径上（见 `installWriteRepair`）。
     *
     * @param {string} sessionId - 来源会话 id。
     * @param {readonly object[]} events - 待写事件。
     * @returns {{ events: readonly object[], repaired: number, dropped: number } | undefined}
     *   修复结果；无骨架时原样返回；无法修复且未注入 rangeRead 时 `undefined`。
     */
    rehydrateForWrite: (sessionId, events) => rehydrateForWrite(sessionId, events),
    stats: () => ({ ...stats }),
  }
}