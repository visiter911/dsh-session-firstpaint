/**
 * 常驻卡顿归因：把「页面卡住」直接归因到 **GC** 或 **同步代码块**。
 *
 * 已有的 `LAG` 埋点只在冷开后 15 秒内采样，而实测显示大卡顿恰好落在这个
 * 窗口边缘甚至之外（`+17546:10136`），而且 1.57 MB 的小会话也能卡 10 秒——
 * 冷读只用了 143 ms，所以卡顿既不在磁盘也不在解压。
 *
 * 本模块改成**常驻**观测，只在真的卡了的时候输出一行，包含：
 *   - 卡了多久；
 *   - 同期是否有 GC，是哪一种、多长；
 *   - 当前堆大小。
 * 这样用户正常用，卡一下就会留一条证据，不需要刻意复现。
 *
 * 只读观测：不改任何行为，不改包不改配置。
 *
 * ============================================================================
 * ## 2026-12-12（issue #9.1，P0 级性能）：**监控自己造卡顿**
 * ============================================================================
 *
 * 现象：`STALL` 行里 `stack=post @ node:inspector:1663ms` 连环出现 —— 卡顿报告的
 * 归因钩子（`index.js` 的 `sampleForStall` → `node:inspector` 的 Profiler
 * enable/start/stop/disable）每次**同步卡住主线程 1.2–1.9 s**。`onStall` 在阈值
 * 120 ms 上触发，且只有 `busy` 防重入、**无冷却** ⇒ 每一次真实卡顿都会再叠一次
 * 1.5 s 的假卡顿，后者又被下一个采样窗口看见 → 自激成"连环 STALL"。
 *
 * 本模块现在的口径（宁可少归因，绝不制造卡顿）：
 *
 *   1. **门槛抬高**：默认 `DEFAULT_STALL_MS = 500`（旧 120 ms）。120 ms 在真实大会话里
 *      随便一次解码/序列化都能达到，拿它换 1.5 s 的采样代价完全不划算。
 *   2. **采样全局冷却**（分钟级，默认 120 s）：`noteSampleCost` 收到「这次采样花了
 *      多久」后，在 `max(下限, 开销 × 100)` 窗口内**一律不再调用** `onStall`。
 *      "花 1.6 s 采一次，至少要安静 160 s" —— 采样开销自限。
 *   3. **显式开关才采样**：`sampleOnStall` 没打开时 `onStall` **一次都不调用**，
 *      STALL 行的 `stack=(off)` 说明原因。默认配置下监控不做任何 inspector 工作。
 *
 * ## 顺带修掉的 S-08（GC 归因错位）
 *
 *   - **投递时刻 ≠ 发生时刻**：`PerformanceObserver` 的 GC 条目在 GC **结束后**
 *     才投递（`entry.startTime` 才是发生时刻）。旧实现用投递时刻 `Date.now()-startedAt`
 *     记 `at`，长 GC 会被算进窗口之外的随意一侧。
 *     现在用 `entry.startTime` 换算（`performanceOrigin` = 安装时刻的 `performance.now()`，
 *     同一时间轴）。
 *   - **窗口延伸到 `at + 500ms`**：旧 `to = at + 500` 把"卡顿之后才发生的 GC"也算进
 *     本次归因（4xx ms 后的一次 GC 与这次卡顿无关）。现在窗口**右端就是 `at`**，
 *     左端留 50 ms 余量吸收投递抖动。
 *   - **STALL 与 GC 共用冷却**：旧实现只有 `report()` 一个 1 s 冷却，于是「GC 150 ms」
 *     这条报告一打，紧随其后的 STALL 行就被吞掉（反之亦然）—— 两类证据互相挤掉。
 *     现在分开冷却：STALL 用 `REPORT_COOLDOWN_MS`，GC 用 `GC_REPORT_COOLDOWN_MS`。
 */

import { PerformanceObserver } from 'node:perf_hooks'

/** 安装标记，避免热重载重复安装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.gcwatch')

/** 采样间隔（毫秒）：略大于一帧，能区分正常调度与主线程被占。 */
const SAMPLE_MS = 20

/**
 * 主线程阻塞超过这个时长才报告（**默认提高**，issue #9.1）。
 *
 * 旧值 120 ms 太低：它不只是"报告"，还是 **CPU 采样的触发门槛**，而一次采样在实机上
 * 要同步卡 1.2–1.9 s（`stack=post @ node:inspector:1663ms`）。门槛提到 500 ms 后，
 * 只有人眼能感知的卡顿才会付采样代价。
 */
const DEFAULT_STALL_MS = 500

/** 单次 GC 超过这个时长也单独报告。 */
const DEFAULT_GC_MS = 150

/** STALL 两次报告之间的最小间隔，避免一次长卡刷出几十行。 */
const REPORT_COOLDOWN_MS = 1000

/**
 * GC 报告的独立冷却（S-08：**不再与 STALL 共用**）。
 *
 * 共用时「GC 150ms」一打，紧随其后的 STALL 行就被同一条 `report()` 的 1 s 冷却吞掉。
 * GC 报告本来就很稀疏（只有 ≥ `gcThreshold` 的 GC 才报），单独给 1 s 冷却足够去重。
 */
const GC_REPORT_COOLDOWN_MS = 1000

/**
 * 采样全局冷却的下限（毫秒）：**分钟级**（issue #9.1）。
 *
 * 触发一次 inspector 采样后，这么久之内**不再**触发第二次——即使又发生了长卡。
 * 这个值同时被 `noteSampleCost` 的「开销 × 100」放大：实测 1.6 s 的采样会让冷却
 * 至少变成 160 s（见 `stallCooldownMsOf`）。
 */
const DEFAULT_SAMPLE_COOLDOWN_MS = 120000

/**
 * GC 归因窗口的左端余量（毫秒）。
 *
 * 阻塞区间大致是 `[at - stall, at]`；左端再往前留一点，吸收「GC 在阻塞期间开始、
 * 但条目在阻塞结束后才投递」的抖动。**右端不留余量**（S-08：卡顿之后的 GC 与本次无关）。
 */
const GC_WINDOW_LEAD_MS = 50

/** GC 时间轴最多保留的条目数（每条约 40 字节，400 条 = 16 KB 上限）。 */
const GC_TIMELINE_MAX = 400

/** V8 GC kind 的可读名称。 */
function gcName(kind) {
  switch (kind) {
    case 1: return 'scavenge'
    case 2: return 'mark-compact'
    case 3: return 'mark-sweep'
    case 4: return 'incremental'
    case 5: return 'weakcb'
    default: return `kind${kind}`
  }
}

// ============================================================
// ## SLO-BLOCK 累积器（模块级）：窗口内同步段分解
// ============================================================
//
// STALL 测的是「20ms 采样定时器的迟到量」= 事件循环被占住的时长，
// **它是窗口内所有同步段 + GC 的总和**，光看 heap 和 trail 无法回答
// 「这 5,227ms 里有多少是同步代码、多少是 GC」。
//
// 调用方（`lib/slo.js` 等）用 `noteSyncBlock(label, ms)` 把同步段的耗时
// 记到「当前 STALL 窗口」；gc-watch 打 STALL 行时读出 `syncInWindow` 并清零，
// 下一个窗口从零开始累计。
const syncBlocks = []
let syncInWindowMs = 0

/**
 * 记录一个同步代码块的耗时（累计到当前 STALL 窗口）。
 *
 * @param {string} label - 块标签（只用于粗归因，不参与判定）。
 * @param {number} ms - 该块占住主线程的毫秒数。
 * @returns {void}
 */
export function noteSyncBlock(label, ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return
  syncInWindowMs += ms
  syncBlocks.push({ label: String(label), ms })
  // 有界：只留最近 32 条标签，防止长窗口里无限增长。
  if (syncBlocks.length > 32) syncBlocks.shift()
}

/**
 * 当前 STALL 窗口已累计的同步段耗时。
 *
 * @returns {number} 毫秒。
 */
export function syncInWindowOf() {
  return syncInWindowMs
}

/**
 * 清空当前 STALL 窗口的累计（gc-watch 打完 STALL 行后调用）。
 *
 * @returns {void}
 */
export function clearSyncWindow() {
  syncInWindowMs = 0
  syncBlocks.length = 0
}

/**
 * 归因判定：同步占比 ≥40% 记 `sync`；GC 占比 ≥60% 记 `gc`；否则 `mixed`。
 *
 * @param {number} syncMs - 窗口内同步段累计耗时。
 * @param {number} gcMs - 窗口内 GC 累计耗时。
 * @param {number} stallMs - 本次观测到的阻塞时长。
 * @returns {'sync' | 'gc' | 'mixed'} 归因。
 */
export function causeOf(syncMs, gcMs, stallMs) {
  const denominator = typeof stallMs === 'number' && stallMs > 0 ? stallMs : 1
  const syncRatio = typeof syncMs === 'number' && syncMs > 0 ? syncMs / denominator : 0
  const gcRatio = typeof gcMs === 'number' && gcMs > 0 ? gcMs / denominator : 0
  if (syncRatio >= 0.4) return 'sync'
  if (gcRatio >= 0.6) return 'gc'
  return 'mixed'
}

/**
 * 采样全局冷却时长（毫秒）：`max(下限, 上次采样开销 × 100)`。
 *
 * 经验式自限：一次采样花 T ms，就要至少安静 100T ms。实测 T ≈ 1.6 s → 160 s。
 * 取 `×100` 的理由：STALL 门槛 500 ms 下，采样要让"监控自己造成的卡顿"占比 < 1%
 * （1.5 s / 160 s ≈ 0.9%）。
 *
 * @param {number | undefined} costMs - 上次采样的实测主线程开销（毫秒）。
 * @param {number | undefined} floorMs - 冷却下限（缺省 {@link DEFAULT_SAMPLE_COOLDOWN_MS}）。
 * @returns {number} 冷却毫秒数。
 */
export function stallCooldownMsOf(costMs, floorMs) {
  const floor = typeof floorMs === 'number' && Number.isFinite(floorMs) && floorMs >= 0
    ? floorMs
    : DEFAULT_SAMPLE_COOLDOWN_MS
  const cost = typeof costMs === 'number' && Number.isFinite(costMs) && costMs > 0 ? costMs : 0
  return Math.max(floor, cost * 100)
}

/**
 * GC 归因窗口判定（S-08 的窗口口径，**唯一实现**）。
 *
 * @param {number} gcAt - GC 的**发生时刻**（相对安装时刻的毫秒）。
 * @param {number} from - 阻塞区间左端（含余量）。
 * @param {number} at - 阻塞结束时刻（= 窗口**右端**；旧实现是 `at + 500`）。
 * @returns {boolean} 落在窗口内为 true。
 */
export function gcInWindow(gcAt, from, at) {
  return gcAt >= from && gcAt <= at
}

/**
 * 安装常驻观测。
 *
 * @param {object} options - 安装参数。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.stallMs - 阻塞报告阈值（默认 {@link DEFAULT_STALL_MS}）。
 * @param {number | undefined} options.gcMs - GC 报告阈值。
 * @param {((stallMs: number) => void | Promise<unknown>) | undefined} options.onStall -
 *   检测到卡顿时触发一次 CPU 采样。**只有** `sampleOnStall === true` 且不在采样冷却
 *   窗口内才会被调用（issue #9.1）；返回 Promise 时本模块会在它落定后释放采样节。
 * @param {boolean | undefined} options.sampleOnStall - 是否允许 STALL 触发 CPU 采样。
 *   **默认 false**：默认配置下监控不做任何 inspector 工作（issue #9.1）。
 * @param {number | undefined} options.sampleCooldownMs - 采样全局冷却下限（默认 120 s）。
 * @param {(reason: string) => void} [options.sampleReason] - 采样跳过原因**变化**时的
 *   一次性说明出口（默认走 `diag`；原因名 `off` / `cooldown` / `busy`）。
 * @param {(() => Array<{at: number, label: string}> | undefined) | undefined} options.trail -
 *   业务事件轨迹。
 * @returns {(() => void) & { noteSampleCost: (costMs: number) => number, sampleStateOf: () => object }}
 *   停止函数。附带的 `noteSampleCost` 是采样开销回执（**冷却的唯一依据**）。
 */
export function installGcWatch({
  diag,
  stallMs,
  gcMs,
  onStall,
  sampleOnStall,
  sampleCooldownMs,
  sampleReason,
  trail,
} = {}) {
  const globalObject = globalThis
  const previous = globalObject[PATCHED]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      // 旧观测停止失败不阻止新观测安装。
    }
  }
  const emit = typeof diag === 'function' ? diag : () => {}

  const stallThreshold = typeof stallMs === 'number' && stallMs > 0 ? stallMs : DEFAULT_STALL_MS
  const gcThreshold = typeof gcMs === 'number' && gcMs > 0 ? gcMs : DEFAULT_GC_MS
  const stallHook = typeof onStall === 'function' ? onStall : undefined
  /** **显式**开关：默认关（issue #9.1：默认配置下不采 inspector）。 */
  const samplingEnabled = stallHook !== undefined && sampleOnStall === true
  const cooldownFloorMs = typeof sampleCooldownMs === 'number' && Number.isFinite(sampleCooldownMs) && sampleCooldownMs >= 0
    ? sampleCooldownMs
    : DEFAULT_SAMPLE_COOLDOWN_MS
  /**
   * 取最近一段时间的业务事件轨迹，用来回答「卡顿时正在干什么」。
   *
   * 只靠 heap 数字无法区分「解码在分配」与「列表在分配」；
   * 把卡顿前的最后几条业务日志附在 STALL 行上，就能直接对上。
   */
  const trailFn = typeof trail === 'function' ? trail : undefined
  /** 采样被跳过的原因出口（只在**改变**原因时打一行，避免刷屏）。 */
  const reasonSink = typeof sampleReason === 'function' ? sampleReason : emit

  const startedAt = Date.now()
  /** 安装时刻的 `performance.now()`：GC 条目的 `startTime` 与它同轴（S-08 换算用）。 */
  const performanceOrigin = performance.now()
  let stopped = false
  /** STALL 报告冷却（独立，S-08）。 */
  let lastStallReportAt = 0
  /** GC 报告冷却（独立，S-08）。 */
  let lastGcReportAt = 0
  let observer
  /**
   * 待归因的宏任务句柄（issue O-03）。
   *
   * 早先这里是裸 `setTimeout(async () => …, 0)`：stop() 只 clearInterval，
   * 卸载后这个归因任务照样跑完，把一条 STALL 写进**旧 fiber 的 diag 闭包**
   * （宿主会看到「已卸载实例」的诊断行）。现在存句柄、并在 stop 里 clearTimeout。
   */
  let attributionTimer

  /**
   * 采样节的**全局冷却**（issue #9.1）。
   *
   * `until` = 冷却结束的绝对时刻（`Date.now()` 轴）；`costMs` = 上次实测开销；
   * `triggered` / `skippedCooldown` / `skippedBusy` = 计数（诊断行与离线自测读它）。
   */
  const sampleState = {
    busy: false,
    until: 0,
    costMs: 0,
    triggered: 0,
    skippedCooldown: 0,
    skippedBusy: 0,
    lastReason: '',
  }

  /**
   * 采样开销回执（issue #9.1 的**核心闸门**）。
   *
   * 采样器（`lib/sample.js` 的 `sampleOnce`）在返回后调用它（或由调用方把返回值
   * 接到 `onSampleCost`）；本模块据此把冷却窗口推到 `max(下限, 开销 × 100)`。
   * 即便采样器不回调，触发时也**已经**按"和上次一样贵"预置了冷却（见 `takeSampleSlot`）。
   *
   * @param {number} costMs - 本次采样实测的主线程开销（毫秒）。
   * @returns {number} 新的冷却结束时刻（`Date.now()` 轴）。
   */
  function noteSampleCost(costMs) {
    const measured = typeof costMs === 'number' && Number.isFinite(costMs) && costMs > 0 ? costMs : 0
    if (measured > 0) sampleState.costMs = measured
    const cooldown = stallCooldownMsOf(sampleState.costMs, cooldownFloorMs)
    sampleState.until = Math.max(sampleState.until, Date.now() + cooldown)
    emit( //#FSP:CODEP
      `GCWATCH-SAMPLE-COST cost=${sampleState.costMs.toFixed(0)}ms cooldown=${(cooldown / 1000).toFixed(0)}s`
      + ` triggered=${sampleState.triggered} skippedCooldown=${sampleState.skippedCooldown}`
      + ' at=lib/gc-watch.js:noteSampleCost（采样开销回执：冷却期内不再触发下一次采样）',
    )
    return sampleState.until
  }

  /**
   * 判定此刻能不能触发一次采样（**唯一闸门**）。
   *
   * @param {number} now - `Date.now()`。
   * @returns {'ok' | 'off' | 'busy' | 'cooldown'} 判定结果。
   */
  function sampleSlotVerdict(now) {
    if (!samplingEnabled) return 'off'
    if (sampleState.busy) return 'busy'
    if (now < sampleState.until) return 'cooldown'
    return 'ok'
  }

  /**
   * 占用采样节：记账 + **预置保守冷却**。
   *
   * 为什么触发时就预置冷却：采样器可能同步卡 1.6 s，也可能**永远不回调**
   * （实现缺陷 / 抛错）。只靠回调设冷却的话，回调缺失就退回"无冷却"的老毛病。
   * 预置值 = `max(下限, 上次实测 × 100)`，即"这次至少和上次一样贵"。
   *
   * @param {number} now - `Date.now()`。
   * @returns {void}
   */
  function takeSampleSlot(now) {
    sampleState.busy = true
    sampleState.triggered += 1
    sampleState.until = Math.max(sampleState.until, now + stallCooldownMsOf(sampleState.costMs, cooldownFloorMs))
  }

  /** 释放采样节（采样落定或抛错后）。 */
  function releaseSampleSlot() {
    sampleState.busy = false
  }

  function heapMb() {
    return (process.memoryUsage().heapUsed / 1048576).toFixed(0)
  }

  /**
   * 最近发生的 GC 时间轴（**按发生时刻**，S-08）。
   *
   * `at` = `entry.startTime` 换算到「相对安装时刻」的毫秒（与 STALL 的
   * `Date.now() - startedAt` 同口径）。增量 GC 由许多小步骤组成，单步都很短，
   * 但累计起来同样会占住主线程，所以**无论大小都记入时间轴**。
   */
  const recentGc = []

  try {
    observer = new PerformanceObserver((list) => {
      const now = Date.now()
      for (const entry of list.getEntries()) {
        const duration = typeof entry.duration === 'number' && Number.isFinite(entry.duration) ? entry.duration : 0
        const kind = gcName(entry.detail?.kind ?? 0)
        // S-08：`entry.startTime` 是 **GC 发生的时刻**（performance timeline 轴），
        // 旧实现用投递时刻（GC 结束后）会让长 GC 归因到错误的窗口。
        // 取不到 `startTime` 时退回投递时刻（保守：至少不会错得比旧实现更远）。
        const at = typeof entry.startTime === 'number' && Number.isFinite(entry.startTime)
          ? entry.startTime - performanceOrigin
          : now - startedAt
        recentGc.push({ at, duration, kind })
        if (recentGc.length > GC_TIMELINE_MAX) recentGc.shift()
        if (duration >= gcThreshold) {
          // S-08：GC 报告用**自己的**冷却（旧实现与 STALL 共用 → 两类证据互相挤掉）。
          if (now - lastGcReportAt < GC_REPORT_COOLDOWN_MS) continue
          lastGcReportAt = now
          emit(`GC ${duration.toFixed(0)}ms ${kind} heap=${heapMb()}MB at=+${at.toFixed(0)}ms`)
        }
      }
    })
    observer.observe({ entryTypes: ['gc'] })
  } catch (error) {
    emit(`GCWATCH observer-unavailable ${String(error)}`) //#FSP:019D7
  }

  let last = Date.now()
  const timer = setInterval(() => {
    if (stopped) return
    const now = Date.now()
    const elapsed = now - last
    last = now
    const stall = elapsed - SAMPLE_MS
    if (stall < stallThreshold) return
    const at = now - startedAt
    // ---- 采样节：先判闸门，再决定要不要付采样代价（issue #9.1）----
    //
    // 旧实现无条件调用 `stallHook`（只有 `busy` 防重入）→ 每次长卡都再叠 1.5 s。
    // 现在：默认不采；开了也只在冷却之外采一次，取到就立刻把冷却推到未来。
    // **顺序不变**：采样仍在本 tick 同步启动（它的同步阻塞本来就发生在"本 tick 的
    // 迟到"之外，先起采样再投递归因宏任务与旧实现同构，不改变 STALL 行内容）。
    let stallHookResult = ' stack=(off)'
    /** 本 tick 实际启动了一次采样（决定归因宏任务里要不要等它的结果）。 */
    let samplePending = false
    const verdict = sampleSlotVerdict(now)
    if (verdict === 'ok') {
      takeSampleSlot(now)
      samplePending = true
      stallHookResult = undefined
      try {
        stallHookResult = stallHook(stall)
      } catch {
        // 归因失败不影响卡顿报告；失败时立刻释放采样节（避免 busy 永久为真）。
        samplePending = false
        releaseSampleSlot()
        stallHookResult = ' stack=(failed)'
      }
      // 采样器返回 Promise → 落定后释放采样节（冷却已在触发时预置，不依赖回调）。
      if (stallHookResult !== undefined && typeof stallHookResult?.then === 'function') {
        Promise.prototype.then.call(
          stallHookResult,
          () => releaseSampleSlot(),
          () => releaseSampleSlot(),
        )
      }
    } else {
      if (verdict === 'cooldown') sampleState.skippedCooldown += 1
      else if (verdict === 'busy') sampleState.skippedBusy += 1
      if (sampleState.lastReason !== verdict) {
        sampleState.lastReason = verdict
        reasonSink(verdict)
      }
      stallHookResult = ` stack=(${verdict})`
    }
    // 关键：GC 的 PerformanceObserver 条目是在 GC 结束后才投递的，
    // 而定时器回调可能先于它执行。若此刻就判定，长 GC 会被误判成 not-gc。
    // 所以延后一个宏任务再归因，让本轮已排队的 GC 条目先排干。
    if (attributionTimer !== undefined) clearTimeout(attributionTimer)
    attributionTimer = setTimeout(async () => {
      attributionTimer = undefined
      if (stopped) return
      // 阻塞区间大致是 [at - stall, at]；左端留 GC_WINDOW_LEAD_MS 余量吸收投递抖动，
      // **右端就是 at**（S-08：旧实现的 `at + 500ms` 会把卡顿之后的 GC 算进来）。
      const from = at - stall - GC_WINDOW_LEAD_MS
      let overlapping
      for (const item of recentGc) {
        if (!gcInWindow(item.at, from, at)) continue
        if (overlapping === undefined) overlapping = []
        overlapping.push(item)
      }
      if (overlapping === undefined) overlapping = []
      const gcTotal = overlapping.reduce((sum, item) => sum + item.duration, 0)
      // 窗口内同步段累计（由 `noteSyncBlock` 记入）：STALL 是「同步段 + GC」的总和，
      // 只有把两者拆开才能说清 5,227ms 落在哪一半。
      const syncMs = syncInWindowOf()
      const cause = causeOf(syncMs, gcTotal, stall)
      // 只列有实质长度的 GC，避免一串 0ms 的 scavenge 淹没日志。
      const notable = overlapping
        .filter(item => item.duration >= 1)
        .sort((left, right) => right.duration - left.duration)
        .slice(0, 4)
      const detail = notable.length === 0
        ? ''
        : `(${notable.map(item => `${item.duration.toFixed(0)}ms/${item.kind}`).join('+')})`
      const gcText = `gcInWindow=${gcTotal.toFixed(0)}ms/${overlapping.length}次${detail}`
      // 采样结果（热点 + 原生调用者）作为 `stack=` 附在 STALL 行上。
      //
      // ## issue #9.1：**只等本次真启动的那次采样**
      //
      // 旧实现无条件 `await stallHookResult`：即使采样被闸门跳过、`hookText` 就是
      // ` stack=(off)`，这个 `await` 也会把本宏任务挂起（微任务边界）—— 归因宏任务
      // 本该立刻跑完，结果多了一次事件循环轮转。现在只有 `samplePending` 才等。
      let hookText = ''
      if (samplePending) {
        try {
          // 采样器可能同步返回字符串（已在下面 `else` 分支用掉），也可能返回 Promise。
          const produced = typeof stallHookResult?.then === 'function'
            ? await stallHookResult
            : ''
          if (typeof produced === 'string') hookText = produced
        } catch {
          // 采样失败不影响卡顿报告。
        }
      } else if (typeof stallHookResult === 'string') {
        hookText = stallHookResult
      }
      // 附上卡顿前的业务轨迹：没有这条，heap 数字涨了也无从知道是谁分配的。
      let trailText = ''
      if (trailFn !== undefined) {
        try {
          const items = trailFn()
          if (items !== undefined && items.length > 0) {
            trailText = ` trail=${items.map(item => `${item.at}+${item.label}`).join('|')}`
          }
        } catch {
          // 轨迹取不到就不附，不影响卡顿报告。
        }
      }
      // S-08：STALL 报告用**自己的**冷却（旧实现与 GC 共用 → 互相挤掉）。
      if (now - lastStallReportAt < REPORT_COOLDOWN_MS) return
      lastStallReportAt = now
      if (stopped) return
      emit(`STALL ${stall}ms heap=${heapMb()}MB at=+${at}ms`
        + ` syncInWindow=${syncMs.toFixed(0)}ms cause=${cause} ${gcText}${trailText}${hookText}`) //#FSP:01685
      // 本窗口的同步段累计到此为止；下一个窗口从零开始。
      // 被冷却压掉的 STALL 不报，因此也不清账（留给下一条真正打出来的 STALL 行）。
      clearSyncWindow()
    }, 0)
  }, SAMPLE_MS)
  if (typeof timer.unref === 'function') timer.unref()

  /**
   * 停止观测。
   *
   * 归因宏任务（STALL 行）是一个**一次性** `setTimeout`，必须一起撤销：
   * 否则卸载后的第一个 tick 还会 emit 一次，成诊断行的「幽灵出口」。
   * `stopped` 同时挡住已在 await 中的归因任务（并在 emit 前再判一次）。
   */
  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    if (attributionTimer !== undefined) {
      clearTimeout(attributionTimer)
      attributionTimer = undefined
    }
    try {
      observer?.disconnect()
    } catch {
      // 断开失败无所谓。
    }
    delete globalObject[PATCHED]
  }

  stop.noteSampleCost = noteSampleCost
  /** 采样节快照（只读；离线自测读它断言"两次采样间隔 ≥ 冷却"）。 */
  stop.sampleStateOf = () => ({ ...sampleState })
  globalObject[PATCHED] = stop
  // 成功安装必须留证：这个观测此前既无成功也无失败输出，
  // 一旦 PerformanceObserver 在某版宿主里失效，就只能靠「STALL 行消失」去猜。
  emit( //#FSP:029F9
    `GCWATCH-ARMED sampler=${SAMPLE_MS}ms stall=${stallThreshold}ms gc=${gcThreshold}ms`
    + ` observer=${observer === undefined ? 'none' : 'gc'}`
    + ` trail=${trailFn === undefined ? 'off' : 'on'}`
    + ` cpuSample=${samplingEnabled ? 'on' : 'off'}`
    + ` sampleCooldown=${(cooldownFloorMs / 1000).toFixed(0)}s`,
  )
  return stop
}
