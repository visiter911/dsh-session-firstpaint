/**
 * 解码活动计数：供 `load-flight` 与 `heap-guard` 共享。
 *
 * ## 为什么需要
 *
 * 2026-12-04 实测：31 个会话在 9 秒内同时开始解码，每个 `LOAD-FLIGHT done`
 * 累计到 100~110 秒。而同一会话在独立进程里解码只要 **284 ms** —— 相差 198 倍。
 *
 * 原因不是解码慢，是**主线程被 GC 反复抢占**。同一窗口的日志：
 *
 *   HEAPGUARD gc before=2802MB after=2432MB cost=1394ms   ← 每 3 秒一次
 *   MEMO-MISS size=11.7MB events=2662 entries=4 used=31MB
 *   PROFILE-READ read=56348ms
 *
 * 解码会把临时对象推高堆（单个大会话 11.7 MB 对象树），刚好越过 2800 MB 软阈值，
 * 于是强制 GC 每 3 秒来一次、每次停 1.4 秒。解码越久 → 堆越高 → GC 越频繁 →
 * 解码更久，形成活锁。
 *
 * ## 做法
 *
 * 解码期间 `heap-guard` **让路**（不主动 GC），除非堆已经越过**硬阈值**
 * （默认 3400 MB，留 792 MB 余量到 V8 的 4192 MB 上限）。越过硬阈值就不让路，
 * 宁可暂停解码也要回收——避免真的 OOM。
 *
 * 本模块只是一个计数器，不持有任何对象，开销可忽略。
 */

/** 当前正在进行的解码数。 */
let active = 0

/** 历史峰值（用于日志）。 */
let peak = 0

/** 因解码让路而被跳过的 GC 次数（供 heap-guard 写日志）。 */
let deferred = 0

/**
 * 标记一次解码开始。
 * @returns {void}
 */
export function beginLoad() {
  active += 1
  if (active > peak) peak = active
}

/**
 * 标记一次解码结束。
 * @returns {void}
 */
export function endLoad() {
  if (active > 0) active -= 1
}

/**
 * 当前正在解码的数量。
 * @returns {number} 活跃解码数。
 */
export function activeLoads() {
  return active
}

/**
 * 记录一次「因解码让路而跳过 GC」。
 * @returns {void}
 */
export function noteDeferredGc() {
  deferred += 1
}

/**
 * 取出并清零让路计数。
 * @returns {{ deferred: number, peak: number, active: number }} 统计快照。
 */
export function takeDrainStats() {
  const out = { deferred, peak, active }
  deferred = 0
  peak = active
  return out
}
