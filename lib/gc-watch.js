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
 */

import { PerformanceObserver } from 'node:perf_hooks'

/** 安装标记，避免热重载重复安装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.gcwatch')

/** 采样间隔（毫秒）：略大于一帧，能区分正常调度与主线程被占。 */
const SAMPLE_MS = 20

/** 主线程阻塞超过这个时长才报告。 */
const DEFAULT_STALL_MS = 120

/** 单次 GC 超过这个时长也单独报告。 */
const DEFAULT_GC_MS = 150

/** 两次报告之间的最小间隔，避免一次长卡刷出几十行。 */
const REPORT_COOLDOWN_MS = 1000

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
 * 安装常驻观测。
 * @param {object} options - 安装参数。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.stallMs - 阻塞报告阈值。
 * @param {number | undefined} options.gcMs - GC 报告阈值。
 * @param {((stallMs: number) => void) | undefined} options.onStall - 检测到卡顿时的回调，
 *   用来触发 CPU 热点采样。
 * @returns {() => void} 停止函数。
 */
export function installGcWatch({ diag, stallMs, gcMs, onStall, trail }) {
  const globalObject = globalThis
  const previous = globalObject[PATCHED]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      // 旧观测停止失败不阻止新观测安装。
    }
  }

  const stallThreshold = typeof stallMs === 'number' && stallMs > 0 ? stallMs : DEFAULT_STALL_MS
  const gcThreshold = typeof gcMs === 'number' && gcMs > 0 ? gcMs : DEFAULT_GC_MS
  const stallHook = typeof onStall === 'function' ? onStall : undefined
  /**
   * 取最近一段时间的业务事件轨迹，用来回答「卡顿时正在干什么」。
   *
   * 只靠 heap 数字无法区分「解码在分配」与「列表在分配」；
   * 把卡顿前的最后几条业务日志附在 STALL 行上，就能直接对上。
   */
  const trailFn = typeof trail === 'function' ? trail : undefined

  const startedAt = Date.now()
  let stopped = false
  let lastReportAt = 0
  let observer

  /**
   * 最近发生的慢 GC，用于把紧随其后的阻塞归因为 GC。
   * 只保留最近 4 条，够覆盖「GC 结束 → 定时器才被调度」这类延迟。
   */
  const recentGc = []

  /** 同一时刻只报告一次。 */
  function report(line) {
    const now = Date.now()
    if (now - lastReportAt < REPORT_COOLDOWN_MS) return false
    lastReportAt = now
    diag(line) //#FSP:01685
    return true
  }

  function heapMb() {
    return (process.memoryUsage().heapUsed / 1048576).toFixed(0)
  }

  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const duration = entry.duration
        const kind = gcName(entry.detail?.kind ?? 0)
        const at = Date.now() - startedAt
        // 无论大小都记入时间轴：增量 GC 由许多小步骤组成，
        // 单步都很短，但累计起来同样会占住主线程。
        recentGc.push({ at, duration, kind })
        if (recentGc.length > 400) recentGc.shift()
        if (duration >= gcThreshold) {
          report(`GC ${duration.toFixed(0)}ms ${kind} heap=${heapMb()}MB at=+${at}ms`)
        }
      }
    })
    observer.observe({ entryTypes: ['gc'] })
  } catch (error) {
    diag(`GCWATCH observer-unavailable ${String(error)}`) //#FSP:019D7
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
    // 让 CPU profiler 先把这段阻塞的样本单独归纳出来，作为主责证据。
    // 钩子可以返回 Promise<string>（一次性采样是异步的）：这里只**启动**它，
    // 结果在下面延后一个宏任务时报进 STALL 行（`stack=…`）。
    let stallHookResult
    if (stallHook !== undefined) {
      try {
        stallHookResult = stallHook(stall)
      } catch {
        // 归因失败不影响卡顿报告。
      }
    }
    // 关键：GC 的 PerformanceObserver 条目是在 GC 结束后才投递的，
    // 而定时器回调可能先于它执行。若此刻就判定，长 GC 会被误判成 not-gc。
    // 所以延后一个宏任务再归因，让本轮已排队的 GC 条目先排干。
    setTimeout(async () => {
      if (stopped) return
      // 阻塞区间大致是 [at - stall, at]；前后各留 500 ms 余量吸收时钟误差。
      const from = at - stall - 500
      const to = at + 500
      const overlapping = recentGc.filter(item => item.at >= from && item.at <= to)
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
      let hookText = ''
      if (stallHookResult !== undefined) {
        try {
          const produced = typeof stallHookResult?.then === 'function'
            ? await stallHookResult
            : stallHookResult
          if (typeof produced === 'string') hookText = produced
        } catch {
          // 采样失败不影响卡顿报告。
        }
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
      const printed = report(
        `STALL ${stall}ms heap=${heapMb()}MB at=+${at}ms`
        + ` syncInWindow=${syncMs.toFixed(0)}ms cause=${cause} ${gcText}${trailText}${hookText}`,
      )
      // 本窗口的同步段累计到此为止；下一个窗口从零开始。
      // 被冷却压掉的 STALL 不报，因此也不清账（留给下一条真正打出来的 STALL 行）。
      if (printed) clearSyncWindow()
    }, 0)
  }, SAMPLE_MS)
  if (typeof timer.unref === 'function') timer.unref()

  /** 停止观测。 */
  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    try {
      observer?.disconnect()
    } catch {
      // 断开失败无所谓。
    }
    delete globalObject[PATCHED]
  }

  globalObject[PATCHED] = stop
  // 成功安装必须留证：这个观测此前既无成功也无失败输出，
  // 一旦 PerformanceObserver 在某版宿主里失效，就只能靠「STALL 行消失」去猜。
  diag( //#FSP:029F9
    `GCWATCH-ARMED sampler=${SAMPLE_MS}ms stall=${stallThreshold}ms gc=${gcThreshold}ms`
    + ` observer=${observer === undefined ? 'none' : 'gc'}`
    + ` trail=${trailFn === undefined ? 'off' : 'on'}`,
  )
  return stop
}
