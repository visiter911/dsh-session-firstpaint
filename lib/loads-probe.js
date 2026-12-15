// diag-offset-spacer (avoid 0x01DE0 render-code collision)
/**
 * 纯观测：记录 `loadSource`（整份解码）的调用方，不改变任何行为。
 *
 * ## 为什么
 *
 * 实测同一会话（3.4 MB / 2,663 行）在独立进程解码只要 **284 ms**，
 * 在宿主里 `PROFILE-READ read=56348ms` —— 相差 **198 倍**。
 *
 * 说明解码本身不慢，是主线程被抢占。日志里同时有：
 *
 *   HEAPGUARD gc before=2802MB cost=1394ms     ← 每 3 秒一次，每次 1.4 秒
 *   MEMO-MISS size=11.7MB events=2662 entries=4 used=31MB
 *
 * `entries=4` / `used=31MB` 说明 500 MB 预算只用了 31 MB，缓存没有留住东西。
 *
 * 在动手改之前必须确认：这些解码是谁要的？
 *   - `follow`（打开会话看历史）→ 必须要 events，投影缓存救不了
 *   - 列表/摘要类 → 只要投影，应该走 `cachedSnapshot`（零 I/O）
 *
 * ## 记录内容
 *
 *   LOADS-PROBE <会话id> caller=<第一帧业务代码> depth=<栈深> stack=<前5帧>
 *   LOADS-STAT 每 60 秒汇总：按调用方分组计数、平均耗时
 *
 * 采样上限 {@link SAMPLE_LIMIT} 条，避免刷屏；之后只统计不打印。
 */

import { shortId } from './utils.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.loadsProbe')

/** 明细打印上限。 */
const SAMPLE_LIMIT = 40

/**
 * 把一行栈帧格式化成 `函数@末两段路径:行号`（**Windows 安全**）。
 *
 * 不能对整行用 `([^():]+)` 抓路径：`C:\` 与 `file:///C:/…` 里的冒号会提前截断
 * （真机 `LOADS-STAT callers` 因此把三个不同调用方压成同一个 `file:///C:/User`）。
 * 这里从**尾部**剥 `:line:col`，再去 `file://` scheme，最后按 `[/\\]` 取末两段。
 *
 * @param {string} line - 原始栈帧行（已 trim）。
 * @returns {string} 归一后的标签。
 */
function formatFrameLabel(line) {
  const text = line.replace(/^at\s+(?:async\s+)?/u, '').trim()
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  const fn = open > 0 ? text.slice(0, open).trim() : ''
  const loc = open > 0 && close > open ? text.slice(open + 1, close).trim() : text
  const matched = /^(.*):(\d+):(\d+)$/u.exec(loc)
  const filePart = matched === null ? loc : matched[1]
  const lineNo = matched === null ? '' : `:${matched[2]}`
  const clean = filePart
    .replace(/^file:\/\//u, '')
    .replace(/^\/+(?=[A-Za-z]:)/u, '')
  const base = clean.split(/[/\\]/u).slice(-2).join('/')
  return `${fn === '' ? '(anon)' : fn}@${base === '' ? '?' : base}${lineNo}`
}

/**
 * 从调用栈里提取有意义的信息。
 *
 * 跳过：本插件、node 内部、cordis 代理、session-query 自身。
 *
 * @returns {{ caller: string, depth: number, frames: string[] }} 栈信息。
 */
function inspectStack() {
  const stack = new Error().stack
  if (typeof stack !== 'string') return { caller: 'unknown', depth: 0, frames: [] }
  const raw = stack.split('\n').slice(1).map((s) => s.trim()).filter(Boolean)
  const frames = []
  let caller = 'unknown'
  for (const line of raw) {
    if (line.includes('dsh-session-firstpaint')) continue
    if (line.includes('node:internal')) continue
    if (line.includes('cordis/lib/index.js')) continue
    // ## Windows 安全：**不能**直接用 `([^():]+)` 抓路径
    //
    // `C:\` 与 `file:///C:/…` 里的冒号会让它提前截断。真机证据（2026-12-10 05:54 日志）：
    // `LOADS-STAT … callers=3 :: at async HistoryController.usingObservation (file:///C:/User=3次/…`
    // —— 三个不同调用方被同一个 `file:///C:/User` 前缀压成一组。
    //
    // 做法：从**尾部**剥 `:line:col`，再去 `file://` scheme，最后按 `[/\\]` 取末两段。
    const label = formatFrameLabel(line)
    frames.push(label)
    if (caller === 'unknown' && !line.includes('dsh-session-query')) caller = label
  }
  return { caller, depth: raw.length, frames: frames.slice(0, 5) }
}

/**
 * 安装 loadSource 观测。
 *
 * 只读：包一层计时 + 抓栈，**返回值原样透传**，不构造任何对象，
 * 任何异常都不影响调用方。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery`。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installLoadsProbe({ sessionQuery, diag }) {
  const reader = sessionQuery?._observations
  if (reader === undefined || reader === null) {
    diag('LOADS-PROBE-SKIP sessionQuery._observations 不可见') //#FSP:011A8
    return () => {}
  }
  let proto = Object.getPrototypeOf(reader)
  while (proto !== null && typeof proto.loadSource !== 'function') {
    proto = Object.getPrototypeOf(proto)
  }
  if (proto === null) {
    diag('LOADS-PROBE-SKIP loadSource-not-found') //#FSP:012C5
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.loadSource
  const stats = new Map()
  let samples = 0
  let total = 0
  let totalMs = 0

  /**
   * 包装后的 loadSource：只计时与记录，返回值原样透传。
   *
   * @param {object} persistence - 持久化实例。
   * @param {string} sessionId - 会话 id。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<object>} 原实现的返回值。
   */
  async function loadSource(persistence, sessionId, signal) {
    const startedAt = Date.now()
    // 在 await 之前抓栈：这时调用方还在栈上
    const info = inspectStack()
    try {
      return await original.call(this, persistence, sessionId, signal)
    } finally {
      const cost = Date.now() - startedAt
      const key = info?.caller ?? 'sampled-out'
      total += 1
      totalMs += cost
      const slot = stats.get(key) ?? { count: 0, ms: 0, slow: 0, maxMs: 0 }
      slot.count += 1
      slot.ms += cost
      if (cost > 5000) slot.slow += 1
      if (cost > slot.maxMs) slot.maxMs = cost
      stats.set(key, slot)
      if (info !== undefined && samples < SAMPLE_LIMIT) {
        // 明细只打前 N 条，但**统计从未限流**：每次调用都进 stats 分组。
        // 之前 `inspectStack()` 被 samples 上限挡住，导致 60 条之后 caller
        // 恒为 'sampled-out'，看不到真实调用方 —— 已修正为每次都抓栈。
        samples += 1
        diag( //#FSP:0195F
          `LOADS-PROBE ${shortId(sessionId)} cost=${cost}ms`
          + ` caller=${info.caller} depth=${info.depth}`
          + ` frames=${info.frames.join(' <- ')}`,
        )
      }
    }
  }

  Object.defineProperty(proto, 'loadSource', {
    value: loadSource,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (total === 0) return
    const rows = [...stats.entries()]
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, 8)
      .map(([k, v]) => `${k}=${v.count}次/${Math.round(v.ms / v.count)}ms均/慢${v.slow}/峰${v.maxMs}`)
    diag( //#FSP:01BD8
      `LOADS-STAT total=${total} avgMs=${Math.round(totalMs / total)}`
      + ` callers=${stats.size} :: ${rows.join(' | ')}`,
    )
    total = 0
    totalMs = 0
    stats.clear()
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  const restore = () => {
    clearInterval(timer)
    if (proto.loadSource !== loadSource) return
    Object.defineProperty(proto, 'loadSource', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }
  proto[PATCHED] = restore
  diag('LOADS-PROBE-ARMED loadSource caller probe (no behavior change)') //#FSP:01E1C
  return restore
}
