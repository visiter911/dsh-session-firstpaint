/**
 * checkpoint 的后台写入调度：把「建索引 + 捕获状态 + 落盘」从关键路径挪走。
 *
 * ## 为什么必须挪（实测）
 *
 * 首次为某个会话写 checkpoint 要 **3.6 秒**，构成：
 *
 * | 步骤 | 耗时 | 原因 |
 * |---|---|---|
 * | 建帧索引 | 3,219 ms | 必须全量解压一次才知道每帧的 seq 范围 |
 * | 捕获状态 | 90 ms | 遍历 nodes + 序列化 |
 * | 落盘 | 少量 | 1,073 KB |
 *
 * 如果在会话打开时同步做，等于把省下的时间又赔回去。所以：
 *
 * - **帧索引**：建立一次后持久化，之后文件不变就直接复用（实测 `load()` 命中 0 ms）
 * - **状态捕获**：只在会话 fold 已推进到末尾时做，且延迟到空闲
 * - **写入时机**：会话空闲 N 秒后才写，避免每轮对话都写
 *
 * ## 何时该写
 *
 * - 会话刚被打开并 fold 完（首次没有 checkpoint，必须先建）
 * - 会话有新的 append 且空闲超过阈值（checkpoint 变旧了）
 * - 插件卸载前（尽力而为）
 *
 * ## 何时不该写
 *
 * - 会话还在流式输出（fold 正在变）
 * - 已经有一个写入任务在排队（合并需求）
 * - heap 压力高（写 1 MB JSON 会加剧 GC）
 */

/** 默认空闲多久后写 checkpoint。 */
const DEFAULT_IDLE_MS = 20_000

/**
 * 后台 checkpoint 写入器。
 */
export class CheckpointScheduler {
  /**
   * @param {object} options - 选项。
   * @param {import('./lazy-session.js').LazySessionLoader} options.loader - 装配器。
   * @param {(line: string) => void} [options.diag] - 诊断输出。
   * @param {number} [options.idleMs] - 空闲阈值。
   * @param {() => number} [options.heapMb] - 取当前 heap（用于压力保护）。
   * @param {number} [options.heapCeilingMb] - 超过则不写。
   */
  constructor({ loader, diag, idleMs = DEFAULT_IDLE_MS, heapMb, heapCeilingMb = 3000 }) {
    this.loader = loader
    this.diag = diag ?? (() => {})
    this.idleMs = idleMs
    this.heapMb = heapMb ?? (() => 0)
    this.heapCeilingMb = heapCeilingMb
    /** @type {Map<string, { timer: NodeJS.Timeout, session: object }>} */
    this.pending = new Map()
    this.stats = { scheduled: 0, written: 0, skippedHeap: 0, skippedGone: 0, failed: 0 }
    this.stopped = false
  }

  /**
   * 安排一次 checkpoint 写入（同一会话的多次请求合并成一次）。
   *
   * @param {object} options - 参数。
   * @param {string} options.logPath - 会话日志路径。
   * @param {object} options.session - `Session` 实例（fold 必须已推进到末尾）。
   * @returns {void}
   */
  schedule({ logPath, session }) {
    if (this.stopped) return
    const existing = this.pending.get(logPath)
    if (existing !== undefined) {
      // 合并：更新 session 引用，重置计时器
      existing.session = session
      clearTimeout(existing.timer)
      existing.timer = this.arm(logPath)
      this.stats.scheduled += 1
      return
    }
    const entry = { session, timer: this.arm(logPath) }
    this.pending.set(logPath, entry)
    this.stats.scheduled += 1
  }

  /**
   * 装一个延迟器。
   *
   * 定时器回调里直接持有 session 引用（不从 pending 反查，因为 pending 已被删除）。
   *
   * @param {string} logPath - 会话日志路径。
   * @returns {NodeJS.Timeout} 定时器。
   */
  arm(logPath) {
    const timer = setTimeout(() => {
      const entry = this.pending.get(logPath)
      if (entry === undefined) return
      this.pending.delete(logPath)
      this.runWrite(logPath, entry.session)
    }, this.idleMs)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  }

  /**
   * 真正执行写入。
   *
   * @param {string} logPath - 会话日志路径。
   * @param {object} session - `Session` 实例。
   * @returns {void}
   */
  runWrite(logPath, session) {
    if (this.stopped) return
    const heap = this.heapMb()
    if (heap > this.heapCeilingMb) {
      this.stats.skippedHeap += 1
      this.diag(`LAZYCP skip-heap ${Math.round(heap)}MB > ${this.heapCeilingMb}MB`) //#FSP:00FB2
      return
    }
    try {
      const ok = this.loader.saveCheckpointFor({ session, logPath })
      if (ok) this.stats.written += 1
      else this.stats.failed += 1
    } catch (error) {
      this.stats.failed += 1
      this.diag(`LAZYCP write-failed ${String(error)}`) //#FSP:010F0
    }
  }

  /**
   * 把「立即写」暴露给「插件卸载前尽力而为」的场景。
   *
   * @param {object} options - 参数。
   * @param {string} options.logPath - 会话日志路径。
   * @param {object} options.session - `Session` 实例。
   * @returns {void}
   */
  writeNow({ logPath, session }) {
    if (this.stopped) return
    this.runWrite(logPath, session)
  }

  /**
   * 取消某个会话的待写任务。
   *
   * @param {string} logPath - 会话日志路径。
   * @returns {void}
   */
  cancel(logPath) {
    const entry = this.pending.get(logPath)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    this.pending.delete(logPath)
  }

  /**
   * 全部取消并停止。
   *
   * @returns {void}
   */
  stop() {
    this.stopped = true
    for (const entry of this.pending.values()) clearTimeout(entry.timer)
    this.pending.clear()
  }

  /**
   * 统计快照。
   *
   * @returns {object} 计数。
   */
  snapshot() {
    return { ...this.stats, pending: this.pending.size }
  }

  /**
   * 重置统计。
   *
   * @returns {void}
   */
  resetStats() {
    this.stats.scheduled = 0
    this.stats.written = 0
    this.stats.skippedHeap = 0
    this.stats.skippedGone = 0
    this.stats.failed = 0
  }
}

export { DEFAULT_IDLE_MS }
