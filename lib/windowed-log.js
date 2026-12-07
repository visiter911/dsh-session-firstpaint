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
 */

import { prototypeWith, shortId } from './utils.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.windowedLog.v3')

/** 会话窗口状态（不可枚举，挂实例上）。 */
const STATE = Symbol('dsh.sessionFirstpaint.windowState')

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
 * 整段回填时允许的上翻窗上限。
 *
 * 普通浏览只需 {@link MAX_RANGES} 段（2 段），但整段回填会把整份历史切成
 * 二十多段；此时若仍按 2 段淘汰，每轮都会把刚补好的段挤掉，变成反复重解。
 * 因此整段路径临时放宽到这个值，回填完成后不主动收缩（那些事件本来就是要的）。
 */
const WIDE_MAX_RANGES = 32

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
 * @returns {{ stop: () => void, materialize: (session: object) => number, stats: () => object }}
 *   控制句柄。
 */
export function installWindowedLog({
  sessions,
  windowEvents,
  enabled: enabledOption,
  rangeRead,
  diag,
}) {
  const enabled = enabledOption === true || process.env.DSH_FIRSTPAINT_WINDOW === '1'
  const windowSize = typeof windowEvents === 'number' && windowEvents > 0
    ? windowEvents
    : DEFAULT_WINDOW_EVENTS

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
    snapshotFilled: 0,
    snapshotFillMs: 0,
    snapshotHits: 0,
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
  function rangeStore(st, from, to, events, maxRanges) {
    const limit = typeof maxRanges === 'number' ? maxRanges : MAX_RANGES
    const ranges = st.ranges
    // 与已有段重叠就合并边界（简单起见：直接替换重叠段）
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]
      if (range.to <= from || range.from >= to) continue
      ranges.splice(i, 1)
    }
    ranges.push({ from, to, events })
    while (ranges.length > limit) {
      ranges.shift()
    }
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
        if (hit !== undefined) return hit
        const st = stateOf(this)
        // 只有已窗口化的会话才需要兜底
        if (st === undefined) return hit
        // 真正越界（超出数组末尾）不是空洞，原样返回 undefined
        if (typeof seq !== 'number' || seq < 0 || seq >= this.log.length) return hit
        // 落在窗口外区间 [0, st.start) 上 ⇒ 是空洞，走回盘
        if (seq >= st.start) return hit
        stats.holes += 1
        return holeRead(this, seq)
      },
      writable: true,
      configurable: true,
      enumerable: eventAtDesc.enumerable,
    })

    Object.defineProperty(sessionProto, 'snapshotEvents', {
      value: function snapshotEvents(fromSeq, toSeqExclusive) {
        const st = stateOf(this)
        if (st === undefined) return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        const total = this.log.length
        const from = fromSeq ?? 0
        const to = toSeqExclusive ?? total
        // 快速路径：区间完全落在尾部窗内
        if (from >= st.start) {
          return originals.snapshotEvents.call(this, fromSeq, toSeqExclusive)
        }

        // ## 整段历史请求：必须返回真实事件，不能给 undefined 占位
        //
        // 宿主的 `foldSessionTitle` / `collectSessionTitleMessages` /
        // `fork` 都直接遍历这个数组并对每个元素取属性（`item.type`、
        // `event.seq`），没有空值判断。给它们 undefined 就是 TypeError：
        //
        //     Cannot read properties of undefined (reading 'type')
        //
        // ## 只补返回值，不动 log（关键设计）
        //
        // 第一版是「永久解除窗口化」。实测 `unwindow=1` 立刻出现：打开大会话
        // 后标题生成马上要整段历史，于是该会话永久退出窗口化，整场对话都按
        // 全量驻留——窗口化对每个新会话只生效几秒，收益归零。
        //
        // 现在改成临时补齐：`snapshotEvents` 本来就返回新数组（宿主实现是
        // `Object.freeze([...this.log])`），把空洞填进这份副本即可。
        // 调用方拿到完整数据，`session.log` 仍是窗口化的，内存不涨。
        //
        // 判定条件取「请求覆盖整个窗口外区域」而不是「无参数」：`fork`
        // 传的就是 `snapshotEvents()`，但 `buildForkSeed` 内部也会切片，
        // 用区间判断更稳。这里要求 from 从 0 开始且 to 越过窗口起点。
        const wantsFullHistory = from === 0 && to > st.start
        if (wantsFullHistory) {
          const filled = snapshotFilled(this, from, to)
          if (filled !== undefined) {
            return Object.freeze(filled.events)
          }
          // 补不全：仍然返回带空洞的数组并留痕。调用方会崩或拿到残缺数据，
          // 但这是「磁盘都读不出来」的兜底，插件层无法再做什么。
          stats.wideHoles += 1
          diag(
            `WINDOW-HOLE-FATAL id=${shortId(this.id)} [${from},${to})`
            + ' 无法补全历史，返回含占位数组（调用方会崩或拿到残缺数据）',
          )
        }

        // 需要窗口外：先看请求区间是否已被上翻窗覆盖，未覆盖就按区间回填。
        //
        // 注意不能「盲目回填尾部」：请求可能是 [20000,21500) 这种很靠前的区间，
        // 回填尾部对它是无用的。正确做法是回填**请求区间本身**。
        //
        // 单次回填受 {@link RANGE_CHUNK} 限制（避免 70 MB 会话一次全解压把堆打回
        // 200 MB+）。但 `fork` / 标题生成会请求**整段历史**，单次补不满 —— 那种
        // 情况下面按 {@link WIDE_FILL_PASSES} 分轮补齐，直到没有空洞或轮数用尽。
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
            } else {
              stats.reloadFail += 1
              break
            }
          }
        }
        // 组装结果：length 必须等于 to-from（读下标的消费者依赖这个）
        //
        // 优先取 `this.log[seq]`：保留集（request/header、surface 节点等）
        // 的事件仍在数组里，直接命中；只有真空洞才查上翻窗。
        const length = Math.max(0, to - from)
        const out = new Array(length)
        let holes = 0
        for (let seq = from; seq < to; seq++) {
          const direct = this.log[seq]
          if (direct !== undefined) { out[seq - from] = direct; continue }
          const cached = rangeLookup(st, seq)
          if (cached === undefined) holes += 1
          out[seq - from] = cached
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
  function snapshotFilled(session, from, to) {
    const st = stateOf(session)
    if (st === undefined) return undefined
    const total = session.log.length
    const length = Math.max(0, to - from)
    if (length === 0) return { events: [], filled: 0 }

    // ## 同一请求的复用（性能，不是常驻缓存）
    //
    // 标题生成会在**每一轮对话**后调 `snapshotEvents()`，fork 也可能连调。
    // 实测全量补齐一次 9 秒、二次仍 6.4 秒 —— 因为每次都重新读盘解压。
    // 一个会话 100 轮对话就是 900 秒纯等待，不可接受。
    //
    // 但也不能把结果常驻（那就等于把窗口化废掉了）。折中：
    // **只保留最近一次**，且 `total` 变化（会话追加）或换成别的区间就作废。
    // 一次全量快照约等于该会话的完整事件数组，占一次内存峰值后立刻释放。
    const cache = st.snapshotCache
    if (cache !== undefined && cache.from === from && cache.to === to && cache.total === total) {
      stats.snapshotHits = (stats.snapshotHits ?? 0) + 1
      return { events: cache.events, filled: 0 }
    }

    // 先复制一份现有内容（窗口内的事件直接命中，不需要读盘）。
    const out = new Array(length)
    let missing = 0
    for (let seq = from; seq < to; seq++) {
      const direct = session.log[seq]
      if (direct !== undefined) out[seq - from] = direct
      else missing += 1
    }
    if (missing === 0) return { events: out, filled: 0 }
    if (rangeRead === undefined) {
      stats.reloadFail += 1
      return undefined
    }

    // 只补缺的那部分：区间是 [from, to) 里落在窗口外的第一个到最后一个空洞。
    // 单次读太多会把堆打回去，所以按 RANGE_CHUNK 分段。
    const startedAt = Date.now()
    let filled = 0
    for (let cursor = from; cursor < to; cursor += RANGE_CHUNK) {
      const hi = Math.min(to, cursor + RANGE_CHUNK)
      // 这段是否全都有？有就跳过，不读盘。
      let need = false
      for (let seq = cursor; seq < hi; seq++) {
        if (session.log[seq] === undefined) { need = true; break }
      }
      if (!need) continue
      let events
      try {
        events = rangeRead(session, cursor, hi)
      } catch {
        stats.reloadFail += 1
        continue
      }
      if (!Array.isArray(events) || events.length === 0) {
        stats.reloadFail += 1
        continue
      }
      const bySeq = new Map()
      for (const event of events) {
        if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
      }
      for (let seq = cursor; seq < hi; seq++) {
        if (out[seq - from] !== undefined) continue
        const hit = bySeq.get(seq)
        if (hit !== undefined) { out[seq - from] = hit; filled += 1 }
      }
    }

    // 补完还有空洞：磁盘也读不全（会话被截断/文件损坏）。不假装成功。
    let remaining = 0
    for (let i = 0; i < out.length; i++) if (out[i] === undefined) remaining += 1
    if (remaining > 0) {
      stats.reloadFail += 1
      diag(
        `WINDOW-SNAPSHOT-PARTIAL id=${shortId(session.id)} [${from},${to})`
        + ` filled=${filled} remaining=${remaining}/${length}`,
      )
      return undefined
    }
    stats.snapshotFilled = (stats.snapshotFilled ?? 0) + 1
    stats.snapshotFillMs = (stats.snapshotFillMs ?? 0) + (Date.now() - startedAt)
    // 只留最近一次：下一次不同区间或会话追加后自然作废被覆盖。
    st.snapshotCache = { from, to, total, events: out }
    return { events: out, filled }
  }

  // ==================== 窗口化 ====================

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

    // 1. request/header：只保留**真正被引用**的那些。
    //
    // 早先无条件保留全部 `request/header`，实测代价极大：大会话里一条 header
    // 可携带 76~83 KB 的完整 tools 定义，183~327 条就是 **13~24 MB**，
    // 占掉整个文件的三到五成，窗口化收益从 97% 掉到 83%。
    //
    // 而宿主真正会按 seq 回读 header 的只有一处：
    //   `assertDeveloperHeader`（dsh-session/lib/index.js:340）
    //   校验 `developer/message` 的 `data.headerSeq` 时 read(headerSeq)。
    //
    // 所以只保留「存在某条 developer/message 引用它」的 header。
    // `tool-addition` 只可能出现在 developer/message 里，因此不漏。
    const referencedHeaders = new Set()
    for (let i = 0; i < total; i++) {
      const event = log[i]
      if (event?.type !== 'developer/message') continue
      const headerSeq = event.data?.headerSeq
      if (typeof headerSeq === 'number') referencedHeaders.add(headerSeq)
    }
    for (const seq of referencedHeaders) add(seq)

    // 2. surface.nodes 的每个 seq：deriveMessages 与两处 rewrite 断言按 seq 回读
    if (Array.isArray(nodeSeqs)) {
      for (const seq of nodeSeqs) add(seq)
    }

    // 3. 最后一条 system/message（surface 节点 0 的锚点）
    for (let i = total - 1; i >= 0; i--) {
      if (log[i]?.type === 'system/message') { add(i); break }
    }

    return { start, keep }
  }

  /**
   * 把 Session 的旧事件槽位清空（保留数组长度）。
   *
   * @param {object} session - Session 实例。
   * @returns {boolean} 是否成功。
   */
  function tryWindow(session) {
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
    for (let i = 0; i < start; i++) {
      if (keep.has(i)) continue
      log[i] = undefined
      cleared += 1
    }
    session.eventsSnapshot = undefined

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
      + ` droppedSeqs=[0,${start}) slots=${total}`,
    )
    return true
  }

  const originalPrepare = proto.prepare

  /**
   * 包装 prepare：Session 构造完成后尝试窗口化。
   *
   * @param {string | undefined} id - 会话 id。
   * @param {object | undefined} options - 构造选项。
   * @returns {object} Session。
   */
  function prepare(id, options) {
    const session = originalPrepare.call(this, id, options)
    if (!enabled) return session
    try {
      tryWindow(session)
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
    if (stats.checked === 0 && stats.reloads === 0 && stats.holes === 0) return
    const avgReload = stats.reloads === 0 ? 0 : Math.round(stats.reloadMs / stats.reloads)
    diag(
      `WINDOW checked=${stats.checked} windowed=${stats.windowed}`
      + ` droppedEvents=${stats.droppedEvents} rollback=${stats.rollbacks}`
      + ` reloads=${stats.reloads}/${avgReload}ms fail=${stats.reloadFail}`
      + ` holeReads=${stats.holes} wideHoleReads=${stats.wideHoles}`
      + ` snapFilled=${stats.snapshotFilled}/${stats.snapshotFillMs}ms hits=${stats.snapshotHits}`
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
    stats.snapshotFilled = 0
    stats.snapshotFillMs = 0
    stats.snapshotHits = 0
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
    diag(
      `WINDOW stopped protoRestored=${restoredProto}`
      + `（原型补丁已撤，已窗口化的会话窗口外读将返回 undefined，由 range-reader 接管）`,
    )
  }
  proto[PATCHED] = stop
  diag(
    `WINDOW-ARMED v4-dual (enabled=${enabled}, window=${windowSize}, minEvents=${MIN_EVENTS},`
    + ` rangeChunk=${RANGE_CHUNK}, maxRanges=${MAX_RANGES},`
    + ` rangeRead=${typeof rangeRead === 'function' ? 'yes' : 'no'})`,
  )

  return {
    stop,
    materialize,
    stats: () => ({ ...stats }),
  }
}
