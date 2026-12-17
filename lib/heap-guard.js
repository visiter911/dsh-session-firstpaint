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
 * 只在超过阈值时发一次 collect。阈值取得比上限低很多（默认上限的 2/3），
 * 正常态（实测空闲 982 MB）永不触发。
 *
 * ## 阈值必须跟随 V8 上限（2026-12-13，issue O-09）
 *
 * 早先 2800 MB / 3600 MB 是**硬编码绝对值**，隐含假设 heap_size_limit = 4192 MB。
 * 这个假设不归本插件管：宿主/Electron 换一个 --max-old-space-size，两个后果都很难看——
 *
 *   - 上限被抬到 8192 MB：护栏在 34% 用量就强制 GC，3600 与 2800 之间只差 800 MB
 *     的「无差别 GC 区」，正是 2026-12-05「每 3 s 一次 1.7 s GC、只回收 36 MB」的场景；
 *   - 上限被压到 2048 MB：2800 MB **永远不可达**，reset 与整个护栏永不触发，
 *     OOM 之前没有任何保护。
 *
 * 所以默认阈值改为由 v8.getHeapStatistics().heap_size_limit 推导：
 * 触发线 = 2/3 上限，硬线 = 上限留 HARD_WATER_HEADROOM_BYTES 余量；
 * config.heapGuardMb 仍可显式覆盖触发线，但**硬线永远按上限推导**（那是 OOM 前的最后一道闸）。
 * 显式的 MB 触发线若 ≥ 硬线，则钳到硬线以下（ARMED 行带 clamp=，不许静默生效）。
 * 4192 MB 上限下推导值 = 2794 MB / 3592 MB，与旧常量（2800/3600）只差几 MB。
 *
 * ## 边界
 *
 * - 护栏只能收「本该回收但没回收」的部分；如果临界时的对象都可达，它收不掉，
 *   只把撞上限的时间往后推。真正定位仍要看 `PROFILE-OPEN … by=` 那批日志。
 * - 拿不到 inspector（被禁用/连不上）时整体降级为空操作，只留一条 SKIP 日志。
 * - 与外部调试器（9230 那个前端）互不影响：这里连的是本进程后端，不是开端口。
 */

import { Session } from 'node:inspector'
import { getHeapStatistics } from 'node:v8'

/**
 * 触发线占 V8 上限的比例：堆用到上限的 2/3 就开始主动收。
 *
 * 4192 MB 上限下 = 2794 MB（旧硬编码是 2800 MB，实测空闲 982 MB 永不触发）。
 */
const HIGH_WATER_RATIO = 2 / 3

/**
 * **兜底默认**：只在 v8.getHeapStatistics() 不可用/返回 0 时才用。
 *
 * 取 2800 是「4192 MB 上限的 2/3」的取整值，与历史实测口径一致；
 * 正常路径一律走 heapLimitOf() 推导，不走这个常数。
 */
const FALLBACK_HIGH_WATER_MB = 2800

/** 两次强制 GC 的最小间隔：避免连续触发把主线程按住。 */
const DEFAULT_COOLDOWN_MS = 3000

/** 检查周期：1.5 s 一次，开销只有一次 memoryUsage()。 */
const DEFAULT_INTERVAL_MS = 1500

/** 单次 inspector collectGarbage 回调等待上限：回调丢失时不能让 tick/inFlight 永久挂起。 */
const DEFAULT_COLLECT_TIMEOUT_MS = 5000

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
 * 硬线相对上限的余量：硬线 = 上限 − 600 MB。
 *
 * 4192 MB 上限下 = 3592 MB（旧硬编码 HARD_WATER_BYTES 是 3600 MB，只差 8 MB）。
 * 语义不变：越过这里说明真的接近危险，此时宁可付 GC 代价也不能等到 OOM。
 */
const HARD_WATER_HEADROOM_BYTES = 600 * 1024 * 1024

/** 上限不可知时（getHeapStatistics 抛错/返回 0）的硬线兜底。 */
const FALLBACK_HARD_WATER_BYTES = 3600 * 1024 * 1024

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
 * 当前进程的 V8 堆上限（字节）。
 *
 * 惰性读取：同一进程里上限不会变，但离线自测会先调它，所以不在模块顶层冻结成常量。
 * 取不到就返回 0，由调用方回退到 FALLBACK_* 并把 ARMED 行写成 limit=unknown。
 *
 * @returns {number} 字节数；不可用时 0。
 */
function heapLimitOf() {
  try {
    const stats = getHeapStatistics()
    const limit = stats?.heap_size_limit
    return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : 0
  } catch {
    return 0
  }
}

/**
 * 安装护栏。
 *
 * @param {object} options - 安装参数。
 * @param {number | undefined} options.highWaterMb - 触发阈值（MB）。**显式值**优先；
 *   不传时按 V8 上限的 2/3 推导（见文件头「阈值必须跟随 V8 上限」）。
 * @param {number | undefined} options.cooldownMs - 两次强制 GC 最小间隔。
 * @param {number | undefined} options.intervalMs - 检查周期。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.heapLimitBytes - 堆上限（字节）。缺省读
 *   v8.getHeapStatistics().heap_size_limit；离线自测可显式注入。
 * @returns {() => void} 卸载函数。
 */
export function installHeapGuard({ highWaterMb, cooldownMs, intervalMs, diag, heapLimitBytes, inspectorFactory, collectTimeoutMs }) {
  const limitInjected = typeof heapLimitBytes === 'number' && Number.isFinite(heapLimitBytes) && heapLimitBytes > 0
  const limit = limitInjected ? heapLimitBytes : heapLimitOf()
  const limitKnown = limit > 0
  const hardWater = limitKnown
    ? Math.max(limit - HARD_WATER_HEADROOM_BYTES, Math.floor(limit / 2))
    : FALLBACK_HARD_WATER_BYTES
  const derivedHighWater = limitKnown
    ? Math.floor(limit * HIGH_WATER_RATIO)
    : FALLBACK_HIGH_WATER_MB * 1048576
  const explicit = typeof highWaterMb === 'number' && Number.isFinite(highWaterMb) && highWaterMb > 0
    ? highWaterMb * 1048576
    : undefined
  // 显式触发线顶到硬线以上时钳住：越过硬线就必然 GC，那样 cooldown 语义被绕过，
  // 等于「每 1.5 s 一次全量 GC」。钳 + 打进 ARMED 行，不让它静默生效。
  const clamped = explicit !== undefined && explicit >= hardWater
  const highWater = clamped ? Math.floor(hardWater * 0.95) : (explicit ?? derivedHighWater)
  /** 触发线来源（ARMED 行 rail= 口径）。 */
  const highWaterSource = clamped ? 'config-clamped' : (explicit !== undefined ? 'config' : (limitKnown ? 'limit-ratio' : 'fallback'))
  const cooldown = typeof cooldownMs === 'number' && cooldownMs > 0 ? cooldownMs : DEFAULT_COOLDOWN_MS
  const period = typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS
  const collectTimeout = typeof collectTimeoutMs === 'number' && Number.isFinite(collectTimeoutMs) && collectTimeoutMs > 0
    ? collectTimeoutMs
    : DEFAULT_COLLECT_TIMEOUT_MS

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
      const instance = typeof inspectorFactory === 'function' ? inspectorFactory() : new Session()
      instance.connect()
      session = instance
      connected = true
      return true
    } catch (error) {
      unavailable = true
      diag(`HEAPGUARD-SKIP inspector 不可用：${String(error)}`) //#FSP:02627
      return false
    }
  }

  /** collectGarbage 回调丢失/迟到/报错的计数（只用于诊断，不阻断后续 tick）。 */
  let collectTimeouts = 0
  let collectErrors = 0
  let lateCallbacks = 0
  /**
   * 当前在飞的 collect 收尾句柄（用户要求：stop 时必须清掉超时 timer，不能多活 5s）。
   * `{ finish }`：幂等结束本次 collect；stop() 会以 reason='stopped' 调用它，
   * 清 timer + resolve 等待者，让 tick 在 finally 后看到 stopped 直接返回。
   */
  let pendingCollect

  /**
   * 发一次 collectGarbage 并等回调；**有界等待**：inspector 回调丢失时按超时返回，
   * 迟到/重复回调只计数，不再 resolve/破坏状态。
   * @returns {Promise<{ok: boolean, reason: string}>} 结束原因。
   */
  function collect() {
    return new Promise((resolve) => {
      let done = false
      let timeoutTimer
      const finish = (ok, reason) => {
        if (done) return
        done = true
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        timeoutTimer = undefined
        if (pendingCollect !== undefined && pendingCollect.finish === finish) pendingCollect = undefined
        resolve({ ok, reason })
      }
      pendingCollect = { finish }
      timeoutTimer = setTimeout(() => {
        collectTimeouts += 1
        diag(`HEAPGUARD-COLLECT-TIMEOUT timeout=${collectTimeout}ms timeouts=${collectTimeouts}（inspector 回调未返回；已复位 inFlight，后续 tick 继续）`) //#FSP:02BB9
        finish(false, 'timeout')
      }, collectTimeout)
      try {
        session.post('HeapProfiler.collectGarbage', (error) => {
          if (done) {
            // stop 已经收尾（或超时已收尾）：停止后不再计数/打日志，避免「停都停了还响」。
            if (stopped) return
            lateCallbacks += 1
            if (lateCallbacks === 1) diag(`HEAPGUARD-COLLECT-LATE-CALLBACK（超时/结束后迟到或重复回调；已忽略）`) //#FSP:02DE9
            return
          }
          if (error !== undefined && error !== null) {
            collectErrors += 1
            diag(`HEAPGUARD-COLLECT-CALLBACK-ERROR error=${String(error?.message ?? error).slice(0, 160)} errors=${collectErrors}（已复位 inFlight）`) //#FSP:02ED6
            finish(false, 'callback-error')
            return
          }
          finish(true, 'ok')
        })
      } catch (error) {
        collectErrors += 1
        diag(`HEAPGUARD-COLLECT-POST-ERROR error=${String(error?.message ?? error).slice(0, 160)} errors=${collectErrors}（已复位 inFlight，后续 tick 继续）`) //#FSP:03021
        finish(false, 'post-error')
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
      diag(`HEAPGUARD reset heap=${(used / 1048576).toFixed(0)}MB cooldown=${cooldownNow}ms`) //#FSP:03273
    }
    if (used <= highWater) return
    // 硬阈值兜底：退避期间堆继续涨到这里，必须无视冷却立即 GC。
    // 否则退避会把「回收不动」变成「真 OOM」。
    if (used >= hardWater) {
      if (backoff !== 0) {
        diag(`HEAPGUARD hard-water heap=${(used / 1048576).toFixed(0)}MB 越过硬阈值，无视退避`) //#FSP:033DE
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
    let outcome
    try {
      outcome = await collect()
    } finally {
      // 回调丢失/超时/抛错都必须复位；否则本会话 tick 永久 pending。
      inFlight = false
    }
    // 没有真正完成 GC（超时/回调错误/post 抛错）→ 不把本次当作有效 hits，
    // 也不更新退避；下一次 tick 在冷却后继续尝试。
    if (!outcome?.ok || stopped) return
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
    // 独立槽位：避免与本地 lazy-session 的 LA037D2 在消费侧 5 位渲染上撞码。
    diag( //#FSP:03ACF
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
    // 关键：正在等 collectGarbage 的 5s 超时 timer 必须立刻收掉，否则 stop 后还会多活
    // 最多 5s 并打 HEAPGUARD-COLLECT-TIMEOUT（迟到的 inspector 回调同样被 stopped 静默）。
    const pending = pendingCollect
    pendingCollect = undefined
    if (pending !== undefined) pending.finish(false, 'stopped')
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
    diag(`HEAPGUARD-DISABLED highWater=${(highWater / 1048576).toFixed(0)}MB limit=${limitKnown ? `${(limit / 1048576).toFixed(0)}MB` : 'unknown'}（inspector 不可用）`) //#FSP:03F6D
    return () => {}
  }
  diag( //#FSP:0403E
    `HEAPGUARD-ARMED ok highWater=${(highWater / 1048576).toFixed(0)}MB`
    + ` cooldown=${cooldown}ms interval=${period}ms`
    + ` limit=${limitKnown ? `${(limit / 1048576).toFixed(0)}MB` : 'unknown'}`
    + ` hard=${(hardWater / 1048576).toFixed(0)}MB rail=${highWaterSource}`
    + (limitInjected ? ' limitSrc=injected' : '')
    + (clamped ? ' clamp=config>=hard' : ''),
  )
  timer = setInterval(() => { void tick() }, period)
  if (typeof timer.unref === 'function') timer.unref()

  return stop
}
