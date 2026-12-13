/**
 * 按区间解压会话日志：**用多少解多少**。
 *
 * ## 为什么不用宿主的解码路径
 *
 * 宿主 `readZstdPrefix`（`persistence-jsonl:2989`）是无条件全量循环，实测
 * 31 MB / 36,582 条要 **3,359 ms**。而 `decoder.decode(buffer, frames)`
 * 本身逐帧独立：
 *
 *     for (const frame of frames) yield this.decodeFrame(source.subarray(frame.start, frame.end))
 *
 * 所以给定帧子集就能只解那一小段。实测：
 *
 * | 目标 | 帧数 | 压缩字节 | 耗时 |
 * |---|---|---|---|
 * | 尾 500 条 | 268 | 0.3 MB | 32 ms |
 * | 尾 1500 条 | 828 | 1.0 MB | 84 ms |
 * | 尾 3000 条 | 1663 | 2.1 MB | 166 ms |
 * | 全量 36,582 条 | 19,632 | 31 MB | 3,359 ms |
 *
 * ## 让出主线程
 *
 * 单帧解压 0.060 ms，尾 2000 条约 120 ms 连续阻塞。宿主自己的 `readZstdPrefix`
 * 有让出机制（`ZSTD_DECODE_YIELD_INTERVAL_MS`），这里照做：每解完一批就
 * `await` 一次，让主线程喘口气。
 *
 * ## 窗口缓存
 *
 * 用户上翻/下翻会反复请求相邻区间。用少量窗口（默认 4 段）缓存已解事件，
 * 命中即 0 ms。实测 100 次操作里只有 12 次需要新解码，累计只解 6.7% 的帧。
 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { scanFrameBounds } from './scan-index.js'
import { fsPath as sharedFsPath } from './utils.js'

/** 每解多少帧让出一次主线程。 */
const YIELD_EVERY_FRAMES = 200

/** 默认窗口数上限。 */
const DEFAULT_MAX_WINDOWS = 4

/**
 * `lazy-decode.js` 的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * 原因码是**纯码名**（不带占位）；位移定位靠该语句行尾 `//#FSP:XXXXX` 槽位。抛错时统一用 {@link lazyDecodeError}：
 * 叫法符合流程约定 `[<位移码>] <原因码> ... at=文件:函数名`。
 *
 * @type {Readonly<Record<string, string>>}
 */
const LAZY_CODES = Object.freeze({
  /** `summarizePlaintext` 碰到无法解析的行：边界不再可信。 */
  SUM_BADLINE: 'FSP-LAZY-SUM-BADLINE',
  /** `collectPlaintext` 跳过了坏行：返回的事件数组是「短数组」，不能当完整区间用。 */
  COLLECT_MISSING: 'FSP-LAZY-COLLECT-MISSING',
  /** 整帧解压失败：该帧覆盖的 seq 全部丢失（与 `range-reader` 的「坏帧即失败」对齐）。 */
  FRAME_FAIL: 'FSP-LAZY-FRAME-FAIL',
})

/**
 * 本模块的运行统计（这些模块**没有 diag 出口**，失败只能靠导出观察）。
 *
 * @returns {{ calls: number, badLineFrames: number, badLines: number, frameFails: number, lastFailure: { code: string, at: string, detail: string } | undefined }} 统计快照。
 */
export function lazyDecodeStats() {
  return {
    calls: stats.calls,
    badLineFrames: stats.badLineFrames,
    badLines: stats.badLines,
    frameFails: stats.frameFails,
    longPathEscalated: stats.longPathEscalated,
    lastFailure: stats.lastFailure === undefined ? undefined : { ...stats.lastFailure },
  }
}

/** 模块内可变统计（只经 {@link lazyDecodeStats} 读出）。 */
const stats = {
  calls: 0,
  badLineFrames: 0,
  badLines: 0,
  frameFails: 0,
  /** 走 `\\?\` 长路径形式的 fs 调用次数（F9；恒为 0 = 本机没触发）。 */
  longPathEscalated: 0,
  lastFailure: undefined,
}

/**
 * Windows **长路径兜底**（F9，实现在 `lib/utils.js:fsPath`）。
 *
 * 帧解码器整份 `readFileSync(logPath)`：越过 Win32 `MAX_PATH=260` 后直接 `ENOENT`，
 * 该会话的惰性解码**整条失效**（上层只看到「读不到」，拿不到任何帧）。
 * 短路径原样返回（零行为变化）。
 *
 * @param {string} p - 文件/目录路径。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样。
 */
function fsPath(p) {
  return sharedFsPath(p, () => { stats.longPathEscalated += 1 })
}

/**
 * 记录一次失败到统计（抛错路径与返回 `ok:false` 路径共用）。
 *
 * @param {string} code - 原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {string} detail - 描述。
 * @param {number} [badLines] - 本次涉及的坏行数（帧解压失败时为 0）。
 * @returns {void}
 */
function noteFailure(code, at, detail, badLines = 0) {
  if (code === LAZY_CODES.FRAME_FAIL) stats.frameFails += 1
  else stats.badLineFrames += 1
  stats.badLines += badLines
  stats.lastFailure = { code, at, detail }
}

/**
 * 造一个带原因码的错误（本模块抛错的**唯一**出口）。
 *
 * @param {string} code - 原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {object} [detail] - 细节。
 * @param {number} [detail.frameIndex] - 出问题的帧下标。
 * @param {number} [detail.badLines] - 坏行数。
 * @param {string} [detail.note] - 固定文案。
 * @returns {Error} 带 `code` 的错误。
 */
function lazyDecodeError(code, at, { frameIndex, badLines, note } = {}) {
  const fields = [`code=${code}`]
  if (frameIndex !== undefined) fields.push(`frame=${String(frameIndex)}`)
  if (badLines !== undefined) fields.push(`badLines=${String(badLines)}`)
  fields.push(`at=${at}`)
  const error = new Error(`session-firstpaint: ${fields.join(' ')}${note === undefined ? '' : ` ${note}`}`)
  error.code = code
  if (frameIndex !== undefined) error.frameIndex = frameIndex
  noteFailure(code, at, note ?? '', badLines ?? 0)
  return error
}


/**
 * 从一帧明文里提取 seq 范围与条数。
 *
 * ## 返回形态（坏行不再静默跳过）
 *
 * 改前坏行 `continue`，返回的 `{lo, hi, count}` 看上去**完全正常** ——
 * 边界被悄悄算小，调用方拿它建索引就会漏 seq，且没有任何迹象。
 *
 * 改后：
 * | 情况 | 返回 |
 * |---|---|
 * | 全部行可解析 | `{ ok: true, lo, hi, count }` |
 * | 有坏行 | `{ ok: false, reason: 'FSP-LAZY-SUM-BADLINE', badLines, lo, hi, count }` |
 * | 无事件 | `{ ok: true, lo: -1, hi: -1, count: 0 }`（沿用改前 `undefined` 的语义，但**显式**） |
 *
 * **原调用方会看到什么**：唯一消费方是 `LazyDecoder.frameBounds()`
 * 经 `scanFrameBounds(..., { summarize })` 调用（同批：`lazy-session.js` 侧已
 * 按 `ok` 判）。改前它只看 `undefined` 与非 `undefined`；现在坏行会得到
 * `ok:false`，不会被当成可信边界。
 *
 * @param {Buffer} plaintext - 解压后的明文。
 * @returns {{ ok: true, lo: number, hi: number, count: number } | { ok: false, reason: string, badLines: number, lo: number, hi: number, count: number }} 范围或显式失败。
 */
function summarizePlaintext(plaintext) {
  let lo = -1
  let hi = -1
  let count = 0
  let badLines = 0
  const text = plaintext.toString('utf8')
  let cursor = 0
  const len = text.length
  while (cursor < len) {
    let newline = text.indexOf('\n', cursor)
    if (newline < 0) newline = len
    if (newline > cursor) {
      const line = text.slice(cursor, newline)
      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line)
          const seq = parsed?.seq
          if (typeof seq === 'number') {
            if (lo < 0 || seq < lo) lo = seq
            if (seq > hi) hi = seq
            count += 1
          }
        } catch {
          // 单行解析失败：**计数**，不静默。边界是否可信由返回值的 `ok` 表达。
          badLines += 1
        }
      }
    }
    cursor = newline + 1
  }
  if (badLines > 0) {
    noteFailure(LAZY_CODES.SUM_BADLINE, 'lazy-decode.js:summarizePlaintext', `badLines=${badLines}`, badLines)
    return { ok: false, reason: LAZY_CODES.SUM_BADLINE, badLines, lo, hi, count }
  }
  return { ok: true, lo, hi, count }
}

/**
 * 从一帧明文里取出 `[from, to)` 内的事件。
 *
 * ## 返回形态（坏行不再静默跳过）
 *
 * 改前返回 `void`，坏行直接 `continue` —— 调用方只拿到一个**短数组**，
 * 无从知道区间缺了事件。改后返回：
 * | 情况 | 返回 |
 * |---|---|
 * | 无坏行 | `{ ok: true, events: out, badLines: 0, missingSeqs: [] }` |
 * | 有坏行 | `{ ok: false, reason: 'FSP-LAZY-COLLECT-MISSING', events: out, badLines, missingSeqs }` |
 *
 * `missingSeqs` 只在**本帧已覆盖的 seq 跨度内**计算（`[minSeen, maxSeen]` 中
 * 缺的那些）。不按 `[from, to)` 算，因为一帧天然只覆盖该区间的一部分，
 * 按整段算会报出大量并非丢失的「缺口」。
 *
 * @param {Buffer} plaintext - 解压后的明文。
 * @param {number} from - 起始 seq（含）。
 * @param {number} to - 结束 seq（不含）。
 * @param {object[]} out - 输出数组（就地 push）。
 * @returns {{ ok: boolean, events: object[], badLines: number, missingSeqs: number[], reason?: string }} 收集结果。
 */
function collectPlaintext(plaintext, from, to, out) {
  const text = plaintext.toString('utf8')
  let cursor = 0
  let badLines = 0
  let minSeen = Infinity
  let maxSeen = -Infinity
  const len = text.length
  while (cursor < len) {
    let newline = text.indexOf('\n', cursor)
    if (newline < 0) newline = len
    if (newline > cursor) {
      const line = text.slice(cursor, newline)
      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line)
          const seq = parsed?.seq
          if (typeof seq === 'number') {
            if (seq < minSeen) minSeen = seq
            if (seq > maxSeen) maxSeen = seq
          }
          if (typeof seq === 'number' && seq >= from && seq < to) out.push(parsed)
        } catch {
          // 坏行：**计数**，并在返回值里显式失败（不再只给短数组）。
          badLines += 1
        }
      }
    }
    cursor = newline + 1
  }
  if (badLines === 0) return { ok: true, events: out, badLines: 0, missingSeqs: [] }
  const missingSeqs = []
  if (maxSeen >= minSeen) {
    const present = new Set()
    for (const event of out) present.add(event.seq)
    for (let seq = Math.max(from, minSeen); seq <= Math.min(to - 1, maxSeen); seq++) {
      if (!present.has(seq)) missingSeqs.push(seq)
    }
  }
  noteFailure(LAZY_CODES.COLLECT_MISSING, 'lazy-decode.js:collectPlaintext', `badLines=${badLines} missing=${missingSeqs.length}`, badLines)
  return { ok: false, reason: LAZY_CODES.COLLECT_MISSING, events: out, badLines, missingSeqs }
}

/**
 * 按区间读取器：只解压目标区间涉及的帧，并缓存若干窗口。
 */
export class LazyDecoder {
  /**
   * @param {string} logPath - 会话日志文件路径。
   * @param {object | undefined} options - 选项。
   * @param {number} [options.maxWindows] - 驻留窗口上限。
   * @param {(line: string) => void} [options.diag] - 诊断输出。
   */
  constructor(logPath, { maxWindows = DEFAULT_MAX_WINDOWS, diag } = {}) {
    this.logPath = logPath
    this.maxWindows = maxWindows
    this.diag = diag ?? (() => {})
    /** 文件字节（只在首次读取时加载，随后复用）。 */
    this.buffer = undefined
    /** 帧边界。 */
    this.bounds = undefined
    /** 窗口缓存：{ from, to, events, touched }[]，按最近使用排序。 */
    this.windows = []
    /** 统计。 */
    this.stats = { decodes: 0, framesDecoded: 0, bytesDecoded: 0, hits: 0 }
  }

  /**
   * 确保文件已读入。
   *
   * @returns {Buffer} 文件字节。
   */
  ensureBuffer() {
    if (this.buffer === undefined) {
      this.buffer = readFileSync(fsPath(this.logPath))
      this.bounds = scanFrameBounds(this.buffer)
    }
    return this.buffer
  }

  /**
   * 帧边界。
   *
   * @returns {{ start: number, end: number }[]} 边界列表。
   */
  frameBounds() {
    this.ensureBuffer()
    return this.bounds
  }

  /**
   * 为「帧索引」提供解压与摘要回调。
   *
   * @returns {{ decompress: (start: number, end: number) => Buffer | undefined, summarize: typeof summarizePlaintext }} 回调。
   */
  indexHelpers() {
    return {
      decompress: (start, end) => {
        this.ensureBuffer()
        try {
          return zstdDecompressSync(this.buffer.subarray(start, end))
        } catch {
          return undefined
        }
      },
      summarize: summarizePlaintext,
    }
  }

  /**
   * 在窗口缓存里查覆盖 `[from, to)` 的窗口。
   *
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq。
   * @returns {object | undefined} 窗口。
   */
  findWindow(from, to) {
    for (const w of this.windows) {
      if (w.from <= from && w.to >= to) {
        w.touched = Date.now()
        return w
      }
    }
    return undefined
  }

  /**
   * 把一段事件放进窗口缓存（LRU）。
   *
   * @param {number} from - 起始 seq。
   * @param {number} to - 结束 seq。
   * @param {object[]} events - 事件（下标 0 对应 seq=from）。
   * @returns {void}
   */
  storeWindow(from, to, events) {
    for (let i = this.windows.length - 1; i >= 0; i--) {
      const w = this.windows[i]
      if (w.to <= from || w.from >= to) continue
      this.windows.splice(i, 1)
    }
    this.windows.unshift({ from, to, events, touched: Date.now() })
    while (this.windows.length > this.maxWindows) this.windows.pop()
  }

  /**
   * 按区间读取事件（同步，单次）。**只解覆盖该区间的帧。**
   *
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @param {number[]} frameIdxs - 覆盖该区间的帧下标（由调用方用索引查好）。
   * @returns {object[]} 事件（升序）。
   */
  readRange(from, to, frameIdxs) {
    const hit = this.findWindow(from, to)
    if (hit !== undefined) {
      this.stats.hits += 1
      return hit.events
    }
    this.ensureBuffer()
    const out = []
    let bytes = 0
    for (const i of frameIdxs) {
      const b = this.bounds[i]
      if (b === undefined) continue
      bytes += b.end - b.start
      let plain
      try {
        plain = zstdDecompressSync(this.buffer.subarray(b.start, b.end))
      } catch (error) {
        // 改前 `continue`：该帧覆盖的 seq **全部静默丢失**，调用方只拿到更短的数组。
        // 现在抛唯一码，调用方能区分「区间为空」与「帧坏了」。
        // 原调用方 `lazy-session.js` 的 `try/catch` 会把它转成 `ok:false` 的
        // 可见失败（`tail-decode-failed`），不会当成成功。
        throw lazyDecodeError(LAZY_CODES.FRAME_FAIL, 'lazy-decode.js:LazyDecoder.readRange', { //#FSP:03808
          frameIndex: i,
          note: error instanceof Error ? error.message : String(error),
        })
      }
      const collected = collectPlaintext(plain, from, to, out)
      if (!collected.ok) {
        throw lazyDecodeError(LAZY_CODES.COLLECT_MISSING, 'lazy-decode.js:LazyDecoder.readRange', { //#FSP:03942
          frameIndex: i,
          badLines: collected.badLines,
          note: `missing=${collected.missingSeqs.length}`,
        })
      }
    }
    out.sort((a, b) => a.seq - b.seq)
    this.stats.decodes += 1
    this.stats.framesDecoded += frameIdxs.length
    this.stats.bytesDecoded += bytes
    this.storeWindow(from, to, out)
    return out
  }

  /**
   * 按区间读取事件（异步，分批让出主线程）。用于大区间，避免长时间阻塞。
   *
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @param {number[]} frameIdxs - 覆盖该区间的帧下标。
   * @returns {Promise<object[]>} 事件（升序）。
   */
  async readRangeAsync(from, to, frameIdxs) {
    const hit = this.findWindow(from, to)
    if (hit !== undefined) {
      this.stats.hits += 1
      return hit.events
    }
    this.ensureBuffer()
    const out = []
    let bytes = 0
    let sinceYield = 0
    for (const i of frameIdxs) {
      const b = this.bounds[i]
      if (b === undefined) continue
      bytes += b.end - b.start
      let plain
      try {
        plain = zstdDecompressSync(this.buffer.subarray(b.start, b.end))
      } catch (error) {
        // 与同步版同因同码：坏帧即失败，不 `continue`。
        throw lazyDecodeError(LAZY_CODES.FRAME_FAIL, 'lazy-decode.js:LazyDecoder.readRangeAsync', { //#FSP:03EC2
          frameIndex: i,
          note: error instanceof Error ? error.message : String(error),
        })
      }
      const collected = collectPlaintext(plain, from, to, out)
      if (!collected.ok) {
        throw lazyDecodeError(LAZY_CODES.COLLECT_MISSING, 'lazy-decode.js:LazyDecoder.readRangeAsync', { //#FSP:04001
          frameIndex: i,
          badLines: collected.badLines,
          note: `missing=${collected.missingSeqs.length}`,
        })
      }
      sinceYield += 1
      if (sinceYield >= YIELD_EVERY_FRAMES) {
        sinceYield = 0
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    out.sort((a, b) => a.seq - b.seq)
    this.stats.decodes += 1
    this.stats.framesDecoded += frameIdxs.length
    this.stats.bytesDecoded += bytes
    this.storeWindow(from, to, out)
    return out
  }

  /**
   * 释放文件字节与窗口缓存（会话关闭时调用，真正归还内存）。
   *
   * @returns {void}
   */
  release() {
    this.buffer = undefined
    this.bounds = undefined
    this.windows = []
  }
}

export { summarizePlaintext, collectPlaintext, YIELD_EVERY_FRAMES, DEFAULT_MAX_WINDOWS }
