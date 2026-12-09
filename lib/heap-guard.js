/**
 * 堆压力护栏：堆接近上限时主动请求一次全量 GC。
 *
 * ## 为什么
 *
 * 2026-12-01 两次 OOM（0:09、1:05）都是「几十秒内连开十几个大会话」把堆推到
 * 3.8 GB（V8 上限 4192 MB）。日志证据：
 *
 *   17:05:11 heap=2441MB → 17:05:28 heap=2935MB → 17:05:30 heap=3034MB
 *   期间 `GC 164ms incremental` 跑完 heap 反而 2787MB，`GC 188ms` 跑完 3364MB
 *
 * 也就是分配速率超过新生代清理能力，而 major GC 触发时又没把该收的收掉。
 *
 * ## 手段
 *
 * `node:inspector` 的 `HeapProfiler.collectGarbage` 可以在**进程内**强制一次
 * 全量 mark-compact，不需要改启动参数、不需要 `--expose-gc`。实测（独立进程）：
 *
 *   丢弃引用后第一次：230 MB → 4 MB，52 ms
 *   随后两次：8–9 ms
 *
 * 开销：平时每秒只读一次 `process.memoryUsage().heapUsed`（微秒级），
 * 只在超过阈值时发一次 collect。阈值取得比上限低很多（默认 2800 MB），
 * 正常态（实测空闲 982 MB）永不触发。
 *
 * ## 边界
 *
 * - 护栏只能收「本该回收但没回收」的部分；如果临界时的对象都可达，它收不掉，
 *   只把撞上限的时间往后推。真正定位仍要看 `PROFILE-OPEN … by=` 那批日志。
 * - 拿不到 inspector（被禁用/连不上）时整体降级为空操作，只留一条 SKIP 日志。
 * - 与外部调试器（9230 那个前端）互不影响：这里连的是本进程后端，不是开端口。
 */

import { Session } from 'node:inspector'

/** 默认触发阈值：堆用到 2800 MB 就开始主动收。 */
const DEFAULT_HIGH_WATER_MB = 2800

/** 两次强制 GC 的最小间隔：避免连续触发把主线程按住。 */
const DEFAULT_COOLDOWN_MS = 3000

/** 检查周期：1.5 s 一次，开销只有一次 memoryUsage()。 */
const DEFAULT_INTERVAL_MS = 1500

/**
 * 一次 GC 至少回收这么多才算是「有收益」，否则退避。
 *
 * 历史：这个值原本是 32 MB，但实测暴露了一个致命缺陷 —— 它刚好低于实际回收量，
 * 导致退避永不生效。
 *
 * 2026-12-05 崩溃前的日志（进程存活 21.8 小时）：
 *
 *   HEAPGUARD gc before=2804MB after=2767MB reclaimed=37MB cost=1643ms hits=730 backoff=0
 *   HEAPGUARD gc before=2802MB after=2766MB reclaimed=36MB cost=1717ms hits=731 backoff=0
 *
 * 每次回收 36~37 MB，**刚好超过 32 MB 门槛**，于是被判为「有收益」→ backoff 恒为 0 →
 * 冷却恒为 3 秒。731 次 GC、每次 1.7 秒 ≈ **主线程 57% 的时间在 GC**，却每次只回收
 * 36 MB，3 秒后又涨回 2800 MB，净收益接近零。
 *
 * 被占住的主线程把 `persistence.list()` 从 0.4 秒拖到 **30 秒**（日志里的
 * `LIST-SLOW 30179ms`），最终 Electron 判定无响应导致应用重启。
 *
 * 现在改为 128 MB：堆里都是活跃会话对象（实测 GC 只能回收 36 MB），
 * 这个门槛确保「回收不动」时立刻退避，而不是空转。
 */
const USEFUL_RECLAIM_BYTES = 128 * 1024 * 1024

/**
 * 回收率下限：回收量占当前堆的比例低于此值也算「无收益」。
 *
 * 绝对量判据在堆很大时会失效（比如堆 3000 MB 时回收 100 MB 看似不少，
 * 但只占 3.3%，说明绝大部分是活对象）。两条判据满足任一即算有收益。
 */
const USEFUL_RECLAIM_RATIO = 0.05

/**
 * 硬阈值：无论如何退避，堆越过这条线就必须 GC。
 *
 * V8 上限 4192 MB，留 592 MB 余量。越过这里说明真的接近危险，
 * 此时宁可付 GC 代价也不能等到 OOM。
 */
const HARD_WATER_BYTES = 3600 * 1024 * 1024

/** 退避后的冷却上限：饱和态下最多每 5 分钟试一次。 */
const MAX_COOLDOWN_MS = 300000

/**
 * 堆回落到「阈值 − 这个余量」以下时复位退避。
 *
 * 注意：原值是 256 MB，实测堆长期在 2766~2804 MB 之间波动，
 * 永远高于 2544 MB 的复位线，导致复位路径从不执行。现在收窄到 64 MB，
 * 只有真正降下来才复位。
 */
const RESET_MARGIN_BYTES = 64 * 1024 * 1024

/**
 * 安装护栏。
 *
 * @param {object} options - 安装参数。
 * @param {number | undefined} options.highWaterMb - 触发阈值（MB）。
 * @param {number | undefined} options.cooldownMs - 两次强制 GC 最小间隔。
 * @param {number | undefined} options.intervalMs - 检查周期。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installHeapGuard({ highWaterMb, cooldownMs, intervalMs, diag }) {
  const highWater = (typeof highWaterMb === 'number' && highWaterMb > 0 ? highWaterMb : DEFAULT_HIGH_WATER_MB) * 1048576
  const cooldown = typeof cooldownMs === 'number' && cooldownMs > 0 ? cooldownMs : DEFAULT_COOLDOWN_MS
  const period = typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS

  let session
  let connected = false
  let unavailable = false
  let inFlight = false
  let stopped = false
  let lastAt = 0
  let timer
  let hits = 0
  /** 连续「无收益」GC 的次数，用于放大冷却。 */
  let backoff = 0
  /** 当前生效的冷却（基础值，退避后放大）。 */
  let cooldownNow = cooldown

  /** 惰性建立进程内 inspector 会话；失败一次就永久降级。 */
  function ensure() {
    if (connected) return true
    if (unavailable) return false
    try {
      const instance = new Session()
      instance.connect()
      session = instance
      connected = true
      return true
    } catch (error) {
      unavailable = true
      diag(`HEAPGUARD-SKIP inspector 不可用：${String(error)}`) //#FSP:01675
      return false
    }
  }

  /** 发一次 collectGarbage 并等回调。 */
  function collect() {
    return new Promise((resolve) => {
      try {
        session.post('HeapProfiler.collectGarbage', () => resolve())
      } catch (error) {
        unavailable = true
        diag(`HEAPGUARD-SKIP 发送失败：${String(error)}`) //#FSP:017E5
        resolve()
      }
    })
  }

  /** 一次检查。 */
  async function tick() {
    if (stopped || inFlight) return
    const used = process.memoryUsage().heapUsed
    // 堆已经回落到「阈值 − 复位余量」以下：说明压力过去了，恢复基础冷却。
    if (used <= highWater - RESET_MARGIN_BYTES && backoff !== 0) {
      backoff = 0
      cooldownNow = cooldown
      diag(`HEAPGUARD reset heap=${(used / 1048576).toFixed(0)}MB cooldown=${cooldownNow}ms`) //#FSP:019C9
    }
    if (used <= highWater) return
    // 硬阈值兜底：退避期间堆继续涨到这里，必须无视冷却立即 GC。
    // 否则退避会把「回收不动」变成「真 OOM」。
    if (used >= HARD_WATER_BYTES) {
      if (backoff !== 0) {
        diag(`HEAPGUARD hard-water heap=${(used / 1048576).toFixed(0)}MB 越过硬阈值，无视退避`) //#FSP:01B42
        backoff = 0
        cooldownNow = cooldown
      }
    } else if (Date.now() - lastAt < cooldownNow) {
      return
    }
    if (!ensure()) {
      stop()
      return
    }
    inFlight = true
    lastAt = Date.now()
    const startedAt = performance.now()
    await collect()
    inFlight = false
    if (stopped) return
    const after = process.memoryUsage().heapUsed
    hits += 1
    const reclaimed = used - after
    // 退避判据：绝对量 或 占比 任一达标才算「有收益」。
    //
    // 2026-12-05 实测教训：旧判据只有「回收 >= 32 MB」一条，而实际每次回收
    // 36~37 MB 刚好越过门槛，于是退避永不触发 → 731 次 GC × 1.7 s ≈ 主线程
    // 57% 时间在做无用功（3 秒后又涨回 2800 MB），把 list() 拖到 30 秒并导致
    // 应用重启。现在两条判据任一不达标就退避。
    const ratio = used > 0 ? reclaimed / used : 0
    const useful = reclaimed >= USEFUL_RECLAIM_BYTES || ratio >= USEFUL_RECLAIM_RATIO
    if (!useful) {
      backoff = Math.min(backoff + 1, 3)
      cooldownNow = Math.min(cooldown * 10 ** backoff, MAX_COOLDOWN_MS)
    } else {
      backoff = 0
      cooldownNow = cooldown
    }
    diag( //#FSP:0209B
      `HEAPGUARD gc before=${(used / 1048576).toFixed(0)}MB`
      + ` after=${(after / 1048576).toFixed(0)}MB`
      + ` reclaimed=${(reclaimed / 1048576).toFixed(0)}MB`
      + ` ratio=${(ratio * 100).toFixed(1)}%`
      + ` cost=${(performance.now() - startedAt).toFixed(0)}ms`
      + ` hits=${hits}`
      + ` cooldown=${cooldownNow}ms backoff=${backoff}`
      + ` useful=${useful}`,
    )
  }

  function stop() {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    try {
      session?.disconnect()
    } catch {
      // 断开失败不影响卸载。
    }
    session = undefined
    connected = false
  }

  // 自检：装的时候就尝试一次连接，让「装好了但拿不到 inspector」当场可见。
  if (!ensure()) {
    diag(`HEAPGUARD-DISABLED highWater=${(highWater / 1048576).toFixed(0)}MB（inspector 不可用）`) //#FSP:023F8
    return () => {}
  }
  diag( //#FSP:02486
    `HEAPGUARD-ARMED ok highWater=${(highWater / 1048576).toFixed(0)}MB`
    + ` cooldown=${cooldown}ms interval=${period}ms`,
  )
  timer = setInterval(() => { void tick() }, period)
  if (typeof timer.unref === 'function') timer.unref()

  return stop
}
