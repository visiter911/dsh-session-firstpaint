/**
 * 按区间读取会话事件：只解压目标区间涉及的 zstd 帧。
 *
 * ## 为什么需要这个（而不是全量回盘）
 *
 * 全量回盘实测 65 MB 会话要 **6,093 ms**，并把 235 MB 装回堆里，抵消滑窗收益。
 * 但真实读取只需要一小段：
 *
 * | 场景 | 实际读取 | 占比 |
 * |---|---|---|
 * | GUI 首屏（`paginate` maxMessages=50） | 尾部 1,477 条 | **1.56%** |
 * | 用量显示（`assistantOutput`） | 尾部数百条 | <1% |
 * | 用户翻一页 | 约 1,500 条 | 1.6% |
 *
 * `frame-split` 已把日志切成大量小帧（实测 46,044 帧 / 平均 2.1 行），
 * 因此定位任意区间只需解压少数帧：实测 **729 帧 / 72 ms**（对比全量 6,093 ms，
 * 快 85 倍）。
 *
 * ## 双滑窗
 *
 * 会话本地有两个窗口，互不干扰：
 *
 * | 窗口 | 位置 | 大小 | 用途 |
 * |---|---|---|---|
 * | **尾部窗** | `[seq - windowEvents, seq)` | 固定 2000 | 热路径、首屏、上下文、用量 |
 * | **上翻窗** | 用户翻到哪加载哪 | 按需约 4000 | 用户往回翻历史 |
 *
 * 关键：上翻窗只保留**用户实际翻到的区间**，最多同时驻留
 * {@link MAX_RANGES} 个（新近优先，超出释放最旧）。所以内存占用是
 * 「尾部窗 + 一两段」，不是全量。
 *
 * `snapshotEvents(from, to)` 的语义就是由这两个窗拼出来：
 *   - `from >= 尾部窗起点` → 尾部窗直接给
 *   - `from < 尾部窗起点` → 上翻窗命中则给；未命中则**同步按区间加载**
 *
 * ## 实现要点
 *
 * 帧与 seq 的对应关系靠 `scanZstdFrames` + 逐帧解压首行得到。
 * 首次需要建一次完整帧索引（实测 5,122 ms——这与宿主打开会话时全量解码
 * 的成本同量级，所以必须懒建：只在真的需要跨窗口读取时付这一次）。
 *
 * 但为了不重复付出，索引只记录 **每帧起始 seq**（int32），不保留明文：
 *   46,044 帧 × 4 B ≈ 180 KB，可忽略。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { shortId } from './utils.js'

/** zstd 帧魔数（小端 u32 读取值）。 */
const ZSTD_MAGIC = 0xfd2fb528

/** 会话日志文件名。 */
const LOG_FILENAME = 'session.v4.jsonl.zstd'

/**
 * checkpoint 间隔（帧）。
 *
 * 每多少帧解压一次取 seq 作锚点。取 500 的依据：
 *   - 索引成本 = 逐帧的 1/500（46,125 帧 → 93 次解压，约 16 ms）
 *   - 定位后最多多扫 500 帧（约 60 ms）
 *   - 帧平均 2.06 条事件，500 帧 ≈ 1,030 条事件，正好覆盖一页的量级
 */
const CHECKPOINT_STRIDE = 500

/**
 * 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法）。
 *
 * 不能靠「扫魔数 + 逐个试解压」——压缩数据里的假魔数会导致
 * O(n × candidates)，实测 65 MB 文件要 10~15 秒。这里按 RFC 8878
 * 逐帧解析帧头与块序列，纯 O(n) 偏移计算。
 *
 * @param {Buffer} buffer - 整个文件内容。
 * @returns {{ start: number, end: number }[]} 完整帧的字节区间。
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) break
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) break
    offset += remainingHeaderBytes
    let complete = true
    for (;;) {
      if (buffer.length - offset < 3) { complete = false; break }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) { complete = false; break }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!complete) break
    if (checksum) {
      if (buffer.length - offset < 4) break
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/**
 * 帧索引：把 zstd 帧映射到 seq 区间。
 *
 * ## 为什么用 checkpoint 而不是逐帧索引
 *
 * 逐帧解压取 seq 要 7,917 ms（46,125 帧），比全量回盘（6,093 ms）还慢。
 * 实测 seq 与帧下标近似线性（seq ≈ 1.96 × frame），但残差 3,605 条 = 1,752 帧，
 * 纯插值不够。
 *
 * 所以采用 **checkpoint 稀疏索引**：每 {@link CHECKPOINT_STRIDE} 帧解压一次
 * 取 seq，记录成锚点。定位时：
 *   1. 二分锚点，确定目标 seq 落在哪两个锚点之间
 *   2. 从较近的锚点开始线性扫描解压，直到覆盖目标区间
 *
 * 索引成本降到逐帧的 1/500（约 16 ms），而区间读取的额外扫描最多
 * {@link CHECKPOINT_STRIDE} 帧（实测约 60 ms）。
 */
class FrameIndex {
  /**
   * @param {string} path - 会话日志文件路径。
   */
  constructor(path) {
    this.path = path
    /** @type {Buffer | undefined} */
    this.buffer = undefined
    /** @type {{ start: number, end: number }[]} */
    this.frames = []
    /** @type {{ frame: number, seq: number }[]} checkpoint 锚点（frame 升序、seq 升序）。 */
    this.checkpoints = []
    /** @type {number | undefined} */
    this.eventCount = undefined
    /** @type {number} */
    this.builtAt = 0
    /** @type {number} */
    this.indexCostMs = 0
    /**
     * 建立索引时的文件字节数。
     *
     * 用于缓存失效判定：会话在运行中持续追加，文件变大后旧索引不再覆盖新事件。
     * `-1` 表示尚未建立（懒建索引，首帧边界还没算出来）。
     *
     * @type {number}
     */
    this.sizeAt = -1
  }

  /** 确保帧边界与 checkpoint 已建。 */
  ensureFrames() {
    if (this.frames.length > 0) return
    this.buffer = readFileSync(this.path)
    this.frames = scanZstdFrames(this.buffer)
    this.sizeAt = this.buffer.length
    this.builtAt = Date.now()
  }

  /**
   * 若文件自建索引后变大了，就地重建索引。
   *
   * ## 为什么必须在 readRange 内部做（线上事故）
   *
   * 索引失效原先只在 `indexOf()`（区间读取器的入口）里检查。但活跃会话
   * 一直在追加：`Session.append` 把新事件写进内存后立刻落盘，而窗口化的
   * 会话里这些新 seq **不在 `Session.log`**（被清成 undefined 了吗？不是——
   * 新 seq 在尾部窗内，但 `eventAt` 对它们的读取路径仍可能走到空洞兜底）。
   *
   * 实际故障：窗口化开启后 51 次
   *
   *     RANGE-EMPTY id=a84d0598 [46250,46252) 请求 2 条却读到 0 条
   *
   * 该会话正在追加，索引停留在 46236 条（`WINDOW apply total=46236`），
   * 而请求的是 46250 —— 超出索引覆盖范围，`readRange` 从锚点往后走到底
   * 也没有那些帧，静默返回空数组。于是空洞读失败（`fail=12`）、上翻窗永远
   * 补不上，堆从 1,135 MB 一路涨到 2,090 MB。
   *
   * @returns {boolean} 是否重建过。
   */
  refreshIfGrown() {
    let size
    try {
      size = statSync(this.path).size
    } catch {
      return false
    }
    if (this.sizeAt < 0) return false
    if (size === this.sizeAt) return false
    // 变小或不变都不可能是追加；变大才重建（追加只会变大）。
    if (size < this.sizeAt) return false
    try {
      this.buffer = readFileSync(this.path)
      this.frames = scanZstdFrames(this.buffer)
      this.checkpoints = []
      this.eventCount = undefined
      this.sizeAt = this.buffer.length
      this.builtAt = Date.now()
    } catch {
      return false
    }
    return true
  }

  /**
   * 解压一帧并返回其事件（不含 header 行）。
   *
   * @param {number} index - 帧下标。
   * @returns {object[]} 事件数组。
   */
  decodeFrame(index) {
    const frame = this.frames[index]
    if (frame === undefined) return []
    let plain
    try {
      plain = zstdDecompressSync(this.buffer.subarray(frame.start, frame.end))
    } catch {
      return []
    }
    const text = plain.toString('utf8')
    const events = []
    let cursor = 0
    while (cursor < text.length) {
      let newline = text.indexOf('\n', cursor)
      if (newline === -1) newline = text.length
      if (newline > cursor) {
        try {
          const parsed = JSON.parse(text.slice(cursor, newline))
          if (parsed !== null && typeof parsed === 'object' && parsed.seq !== undefined) {
            events.push(parsed)
          }
        } catch { /* 半截行，跳过 */ }
      }
      cursor = newline + 1
    }
    return events
  }

  /**
   * 建稀疏 checkpoint 索引：每 CHECKPOINT_STRIDE 帧解一次取首条 seq。
   *
   * @returns {number} 总事件数。
   */
  buildCheckpoints() {
    if (this.checkpoints.length > 0) return this.eventCount ?? 0
    this.ensureFrames()
    const startedAt = Date.now()
    const points = []
    // 头部的 header 帧没有 seq，必须保证锚点覆盖到第一个有事件的位置。
    // 先从前 3 帧里找出第一个有事件的帧作为起始锚点。
    for (let i = 0; i < Math.min(3, this.frames.length); i++) {
      const events = this.decodeFrame(i)
      if (events.length > 0) {
        points.push({ frame: i, seq: events[0].seq })
        break
      }
    }
    // 然后按 CHECKPOINT_STRIDE 铺锚点
    for (let i = 0; i < this.frames.length; i += CHECKPOINT_STRIDE) {
      const events = this.decodeFrame(i)
      if (events.length === 0) continue
      const seq = events[0].seq
      const last = points[points.length - 1]
      if (last !== undefined && (seq <= last.seq || i <= last.frame)) continue
      points.push({ frame: i, seq })
    }
    // 补末尾锚点，便于确定上界
    const tailEvents = this.decodeFrame(this.frames.length - 1)
    const tailSeq = tailEvents.length > 0 ? tailEvents[tailEvents.length - 1].seq : -1
    if (tailSeq >= 0 && (points.length === 0 || points[points.length - 1].seq < tailSeq)) {
      points.push({ frame: this.frames.length - 1, seq: tailSeq })
    }
    this.checkpoints = points
    this.eventCount = tailSeq >= 0 ? tailSeq + 1 : (points.at(-1)?.seq ?? 0)
    this.indexCostMs = Date.now() - startedAt
    return this.eventCount
  }

  /**
   * 找「seq <= target 的最大锚点」。
   *
   * 若 target 在第一个锚点之前（例如读 seq=0 附近），回退到 frame 0，
   * 保证从头扫起而不是直接判定「找不到」。
   *
   * @param {number} target - 目标 seq。
   * @returns {{ frame: number, seq: number }} 锚点。
   */
  checkpointFor(target) {
    if (this.checkpoints.length === 0) return { frame: 0, seq: -1 }
    const first = this.checkpoints[0]
    if (target < first.seq) return { frame: 0, seq: -1 }
    let lo = 0
    let hi = this.checkpoints.length - 1
    let answer = first
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.checkpoints[mid].seq <= target) {
        answer = this.checkpoints[mid]
        lo = mid + 1
      } else hi = mid - 1
    }
    return answer
  }

  /**
   * 按 seq 区间读取事件。
   *
   * 从目标 seq 对应的 checkpoint 开始向前解压，只解与区间相交的帧。
   *
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {object[]} 事件数组。
   */
  readRange(from, to) {
    if (to <= from) return []
    this.ensureFrames()
    // 活跃会话在追加：索引可能落后于文件。不刷新就会「请求 2 条读到 0 条」。
    this.refreshIfGrown()
    this.buildCheckpoints()
    const anchor = this.checkpointFor(from)
    if (anchor === undefined) return []
    const out = []
    // 从锚点前一帧开始（锚点的 seq 可能略大于 from，也可能正好是区间起点附近）
    for (let i = Math.max(0, anchor.frame); i < this.frames.length; i++) {
      const events = this.decodeFrame(i)
      if (events.length === 0) continue
      const first = events[0].seq
      const last = events[events.length - 1].seq
      // 这帧整体在区间之前：跳过
      if (last < from) continue
      // 这帧整体在区间之后：可以停
      if (first >= to) break
      for (const event of events) {
        if (event.seq >= from && event.seq < to) out.push(event)
      }
      if (last >= to - 1) break
    }
    return out
  }

  /**
   * 读取单条事件。
   *
   * @param {number} seq - 事件 seq。
   * @returns {object | undefined} 事件。
   */
  readOne(seq) {
    const events = this.readRange(seq, seq + 1)
    return events[0]
  }

  /** 释放明文缓冲（保留索引）。 */
  release() {
    this.buffer = undefined
    this.frames = []
    this.checkpoints = []
    this.eventCount = undefined
  }
}

/**
 * 默认会话持久化根目录（优先尊重 `DSH_HOME`，否则回退 `~/.dsh/sessions`）。
 *
 * 必须**懒解析**（每次 `locate` 时算），而不是在 `createRangeReader` 时算：
 * 与 `index.js` 的 `sessionsRootPath()` 保持同一口径，`DSH_HOME` 被覆盖后
 * 默认根跟着走；否则每次回盘都是 `RANGE-MISS`。
 *
 * @returns {string} 目录路径。
 */
function defaultSessionsRoot() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 构造按区间读取器。
 *
 * @param {object} options - 参数。
 * @param {string | undefined} options.sessionsRoot - 会话根目录，默认 `$DSH_HOME/sessions` 或 `~/.dsh/sessions`。
 * @param {number | undefined} options.maxCachedIndexes - 最多保留多少个会话的帧索引。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {(session: object, from: number, to: number) => object[] | undefined}
 *   按区间读取函数。
 */
export function createRangeReader({ sessionsRoot, maxCachedIndexes = 4, diag }) {
  const explicitRoot = typeof sessionsRoot === 'string' && sessionsRoot !== ''
    ? sessionsRoot
    : undefined

  /** sessionId → 文件路径。 */
  const pathCache = new Map()
  /** sessionId → FrameIndex（LRU）。 */
  const indexCache = new Map()

  /**
   * 定位会话日志文件。
   *
   * 找不到时**不写入负缓存**：新建或延迟落盘的会话（先 MISS、稍后才有文件）
   * 必须能被同一个 reader 再次发现，否则该会话此后再也读不到。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {string | undefined} 路径。
   */
  function locate(sessionId) {
    if (pathCache.has(sessionId)) return pathCache.get(sessionId)
    const root = explicitRoot ?? defaultSessionsRoot()
    let found
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const candidate = join(root, entry.name, sessionId, LOG_FILENAME)
        try {
          const st = statSync(candidate)
          if (st.isFile() && st.size > 0) { found = candidate; break }
        } catch { /* 这个 workspace 下没有 */ }
      }
    } catch (error) {
      diag(`RANGE-SKIP 无法读会话根目录: ${String(error)}`)
    }
    if (found !== undefined) pathCache.set(sessionId, found)
    return found
  }

  /**
   * 取（或新建）一个会话的帧索引，维护 LRU。
   *
   * ## 为什么每次都要检查文件大小
   *
   * 帧索引记录的是「某个 seq 落在哪个字节区间」。会话在运行中持续追加，
   * 文件变大后旧索引就**不再覆盖**新事件。实测线上症状：
   *
   *     RANGE id=6e78a916 [104434,104574) events=0 cost=0ms frames=43055
   *
   * 日志里 `frames=43055` 而实际已是 `43119` 帧：用旧索引定位到了一个
   * 当时还不存在事件的字节区间，于是**静默返回 0 条**——调用方拿到空数组，
   * 既不是报错也不是 undefined，界面表现为「这段历史加载不出来」。
   *
   * 因此缓存命中时必须校验文件尺寸；只要变了就重建索引。
   * `statSync` 是一次 syscall（实测 0.02 ms），相比解压 100+ ms 可忽略。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {FrameIndex | undefined} 索引。
   */
  function indexOf(sessionId) {
    const hit = indexCache.get(sessionId)
    if (hit !== undefined) {
      // 首次访问时 sizeAt 还是 -1（索引是懒建的），先补上再比
      let size
      try {
        size = statSync(hit.path).size
      } catch {
        // 文件消失或迁移：同时清掉路径缓存与帧索引，重新定位。
        pathCache.delete(sessionId)
        indexCache.delete(sessionId)
        try { hit.release() } catch { /* 已释放 */ }
        return indexOf(sessionId)
      }
      if (hit.sizeAt < 0) {
        hit.sizeAt = size
        indexCache.delete(sessionId)
        indexCache.set(sessionId, hit)
        return hit
      }
      if (size === hit.sizeAt) {
        // LRU：移到末尾
        indexCache.delete(sessionId)
        indexCache.set(sessionId, hit)
        return hit
      }
      // 尺寸变化：旧索引失效
      indexCache.delete(sessionId)
      try { hit.release() } catch { /* 已释放 */ }
      diag(
        `RANGE-REINDEX id=${shortId(sessionId)}`
        + ` size=${hit.sizeAt}→${size}（会话在追加，旧索引已失效）`,
      )
      const rebuilt = new FrameIndex(hit.path)
      indexCache.set(sessionId, rebuilt)
      while (indexCache.size > maxCachedIndexes) {
        const oldest = indexCache.keys().next().value
        if (oldest === undefined) break
        indexCache.get(oldest)?.release()
        indexCache.delete(oldest)
      }
      return rebuilt
    }
    const path = locate(sessionId)
    if (path === undefined) return undefined
    const index = new FrameIndex(path)
    indexCache.set(sessionId, index)
    while (indexCache.size > maxCachedIndexes) {
      const oldest = indexCache.keys().next().value
      if (oldest === undefined) break
      indexCache.get(oldest)?.release()
      indexCache.delete(oldest)
    }
    return index
  }

  /**
   * 按区间读取。
   *
   * @param {object} session - Session 实例。
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {object[] | undefined} 事件数组，失败 undefined。
   */
  return function readRange(session, from, to) {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return undefined
    const index = indexOf(sessionId)
    if (index === undefined) {
      diag(`RANGE-MISS 找不到会话文件 id=${shortId(sessionId)}`)
      return undefined
    }
    const startedAt = Date.now()
    try {
      const events = index.readRange(from, to)
      diag(
        `RANGE id=${shortId(sessionId)} [${from},${to}) events=${events.length}`
        + ` cost=${Date.now() - startedAt}ms frames=${index.frames.length}`,
      )
      // 请求了一段非空区间却一条都没读到：这一定是错的。
      //
      // 线上就发生过（`events=0 cost=0ms frames=43055`）——旧索引定位到了
      // 当时还不存在事件的字节区间，静默返回空数组，界面表现为「这段历史
      // 加载不出来」。宁可打一行告警，也不要让它继续静默。
      if (events.length === 0 && to > from) {
        diag(
          `RANGE-EMPTY id=${shortId(sessionId)} [${from},${to}) 请求 ${to - from} 条却读到 0 条`
          + ` frames=${index.frames.length} sizeAt=${index.sizeAt}`,
        )
      }
      return events
    } catch (error) {
      diag(`RANGE-ERROR id=${shortId(sessionId)} ${String(error)}`)
      return undefined
    }
  }
}
