/**
 * 会话日志的**帧索引**：把「哪个 seq 落在哪些帧」变成可持久化的查询表。
 *
 * ## 为什么需要
 *
 * 宿主的 `readZstdPrefix`（`dsh-session-persistence-jsonl:2989`）是无条件全量循环：
 *
 *     const decodedFrames = decoder.decode(buffer, frames)   // 全部帧
 *     for (const plaintext of decodedFrames) scanner.write(plaintext)
 *
 * 实测 31 MB / 36,582 条事件要 **3,359 ms**，而首屏只需要尾部 1,500 条（**84 ms**）。
 * 但 `decoder.decode(buffer, frames)` 本身接受帧子集，所以只要知道「要哪些帧」，
 * 就能只解那一小段。
 *
 * 本模块回答「要哪些帧」。
 *
 * ## 索引形态
 *
 * 每帧一条 `{ start, end, lo, hi, count }`：
 *   - `start/end`：文件内字节区间（扫描得出，无需解压）
 *   - `lo/hi`：该帧覆盖的 seq 范围（需解压出来才知道，但建一次可复用）
 *   - `count`：该帧内事件条数
 *
 * 索引本身 613 KB / 19,632 帧（每帧约 32 B），随文件增长线性增长。
 *
 * ## 为什么要持久化
 *
 * 建索引需要全量解压一次（实测 2,784 ms）。若不持久化，每次打开会话都要付这个代价，
 * 那就完全失去意义。索引与 `fileRevision` 一起落盘，文件不变就复用。
 *
 * ## 失效判定
 *
 * 索引的有效性只需保证「帧边界正确」。文件只追加时，已有帧的边界不会变，
 * 所以**追加场景可以增量更新**：重扫时从已索引的字节末尾继续。
 */

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fsPath as sharedFsPath } from './utils.js'

/** 索引格式版本。结构变化时改这个值，旧索引自动失效。 */
const INDEX_VERSION = 1

/**
 * `scan-index.js` 的原因码（**一个码 = 一个原因，全局唯一**）。
 *
 * 原因码是**纯码名**（不带占位）；位移定位靠该语句行尾 `//#FSP:XXXXX` 槽位（码由工具回填，不手填）。
 *
 * @type {Readonly<Record<string, string>>}
 */
const INDEX_CODES = Object.freeze({
  /** 索引文件存在但读不出来（权限 / IO）。 */
  READ_FAIL: 'FSP-IDX-READ-FAIL',
  /** 索引文件内容不是合法 JSON（损坏）。 */
  PARSE_FAIL: 'FSP-IDX-PARSE-FAIL',
  /** 取日志文件指纹失败（stat/hash），无法判断索引是否仍有效。 */
  REVISION_FAIL: 'FSP-IDX-REVISION-FAIL',
})

/**
 * 本模块的运行统计（这些模块**没有 diag 出口**，失败只能靠导出观察）。
 *
 * @returns {{ loads: number, loadHits: number, readFails: number, parseFails: number, revisionFails: number,
 *   builds: number, buildOk: number, buildFails: number, headerFrames: number, longPathEscalated: number,
 *   lastFailure: { code: string, at: string, detail: string } | undefined }} 统计快照。
 */
export function scanIndexStats() {
  return {
    loads: stats.loads,
    loadHits: stats.loadHits,
    readFails: stats.readFails,
    parseFails: stats.parseFails,
    revisionFails: stats.revisionFails,
    builds: stats.builds,
    buildOk: stats.buildOk,
    buildFails: stats.buildFails,
    headerFrames: stats.headerFrames,
    longPathEscalated: stats.longPathEscalated,
    lastFailure: stats.lastFailure === undefined ? undefined : { ...stats.lastFailure },
  }
}

/** 模块内可变统计（只经 {@link scanIndexStats} 读出）。 */
const stats = {
  loads: 0,
  /** `load()` 命中磁盘索引的次数（`'unchanged'`）——索引**真的被用上**的证据。 */
  loadHits: 0,
  readFails: 0,
  parseFails: 0,
  revisionFails: 0,
  /** `build()` 调用次数（进入即计，成功/失败都算）。 */
  builds: 0,
  /** `build()` 成功次数（失败见 {@link buildFails}）。 */
  buildOk: 0,
  buildFails: 0,
  /** 被当作合法 header 帧跳过的 frame 0 次数（v4 日志的 frame 0 只有 header 行）。 */
  headerFrames: 0,
  /** 走 `\\?\` 长路径形式的 fs 调用次数（F9；恒为 0 = 本机没触发）。 */
  longPathEscalated: 0,
  lastFailure: undefined,
}

/**
 * Windows **长路径兜底**（F9，实现在 `lib/utils.js:fsPath`）。
 *
 * 索引文件与日志文件都在会话目录下：越过 Win32 `MAX_PATH=260` 后 `statSync` 恒
 * `ENOENT` ⇒ `revisionOf` 每次判「变了」⇒ 帧索引**永远 rebuild、永不命中磁盘**。
 * 短路径原样返回（零行为变化）。
 *
 * @param {string} p - 文件/目录路径。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样。
 */
function fsPath(p) {
  return sharedFsPath(p, () => { stats.longPathEscalated += 1 })
}

/**
 * 记录一次 `load()` 失败并返回显式失败对象。
 *
 * @param {string} reason - 原因码。
 * @param {string} at - 位置（`文件:函数名`）。
 * @param {unknown} cause - 原始异常。
 * @returns {{ ok: false, reason: string, at: string, cause: unknown }} 失败对象。
 */
function loadFail(reason, at, cause) {
  if (reason === INDEX_CODES.READ_FAIL) stats.readFails += 1
  else if (reason === INDEX_CODES.PARSE_FAIL) stats.parseFails += 1
  else stats.revisionFails += 1
  stats.lastFailure = { code: reason, at, detail: cause instanceof Error ? cause.message : String(cause) }
  return { ok: false, reason, at, cause }
}

/** 持久化目录名（相对会话目录）。 */
const INDEX_DIR = '.firstpaint'

/** 索引文件名。 */
const INDEX_FILE = 'frames.json'

/**
 * 扫描 zstd 帧边界（RFC 8878 线性解析）。
 *
 * 与 `lib/range-reader.js` 里的 `scanZstdFrames` 语义一致，但这里只返回边界，
 * 不建对象，便于大批量。
 *
 * @param {Buffer} buffer - 文件字节。
 * @returns {{ start: number, end: number }[]} 帧边界（按文件顺序）。
 */
function scanFrameBounds(buffer) {
  const frames = []
  let pos = 0
  const len = buffer.length
  while (pos + 4 <= len) {
    // zstd 帧魔数 0xFD2FB528（小端读为 0x28B52FFD）
    if (buffer[pos] !== 0x28 || buffer[pos + 1] !== 0xB5 || buffer[pos + 2] !== 0x2F || buffer[pos + 3] !== 0xFD) {
      // 不是帧头：可能尾部有残余字节，结束扫描
      break
    }
    const start = pos
    pos += 4
    if (pos >= len) break
    const descriptor = buffer[pos]
    pos += 1
    const fcsFlag = descriptor >>> 6
    const singleSegment = (descriptor >>> 5) & 1
    const checksumFlag = (descriptor >>> 2) & 1
    const dictIdFlag = descriptor & 3
    if (singleSegment === 0) pos += 1 // window descriptor
    pos += [0, 1, 2, 4][dictIdFlag]
    pos += [singleSegment === 1 ? 1 : 0, 2, 4, 8][fcsFlag]
    if (pos > len) break
    // 块序列
    let ok = true
    for (;;) {
      if (pos + 3 > len) { ok = false; break }
      const blockHeader = buffer[pos] | (buffer[pos + 1] << 8) | (buffer[pos + 2] << 16)
      pos += 3
      const lastBlock = blockHeader & 1
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) { ok = false; break } // reserved
      pos += blockType === 1 ? 1 : blockSize   // RLE 块只占 1 字节
      if (pos > len) { ok = false; break }
      if (lastBlock === 1) break
    }
    if (!ok) break
    if (checksumFlag === 1) pos += 4
    if (pos > len) break
    frames.push({ start, end: pos })
  }
  return frames
}

/**
 * 用 `fileRevision` 同款口径算出文件变更令牌。
 *
 * 与宿主 `persistence-jsonl:2331` 保持一致，避免两套口径打架。
 *
 * @param {string} path - 文件路径。
 * @returns {{ token: string, size: number, mtimeNs: string }} 令牌与尺寸。
 */
function revisionOf(path) {
  // 长路径兜底（F9）：stat 必须与后面的读用同一个 `\\?\` 形式。
  const st = statSync(fsPath(path), { bigint: true })
  return {
    token: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'),
    size: Number(st.size),
    mtimeNs: String(st.mtimeNs),
  }
}

/**
 * `frame 0` 是不是「只有一行 session header」的合法帧。
 *
 * ## 为什么要准许 frame 0 是 0 事件帧（真机 bug）
 *
 * 宿主 v4 日志的格式是「**第 0 帧恰好一行 session header**」（`{version,id,…}\n`），
 * 事件从第 1 帧开始。而 `build()` 原先对**任何** 0 事件帧都判 `summarize-empty`
 * 失败 ⇒ 真实会话上 `build()` **必然失败** ⇒ `lazy-session.js:140` 抛
 * `index-build-failed` ⇒ 每次打开会话都退回全量解压，磁盘索引从未被用上。
 *
 * ## 判据（严格，不放宽其它帧）
 *
 * 1. 明文**恰好一行**（去掉结尾 `\n` 后不再含换行）；
 * 2. 以 `\n` 结尾（宿主写 header 帧必然带行尾）；
 * 3. 能 `JSON.parse` 成**非数组对象**，且 `version` 是数字、`id` 是非空字符串
 *    （v4 header 的必填字段；随手一行 JSON 或半截行过不了）。
 *
 * @param {Buffer} plain - 该帧解压后的明文。
 * @returns {boolean} 是合法 header 帧则为 true。
 */
function isHeaderOnlyFrame(plain) {
  if (!Buffer.isBuffer(plain)) return false
  const text = plain.toString('utf8')
  if (text.length === 0 || !text.endsWith('\n')) return false
  const lines = text.slice(0, -1).split('\n')
  if (lines.length !== 1) return false
  let parsed
  try {
    parsed = JSON.parse(lines[0])
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  return typeof parsed.version === 'number' && typeof parsed.id === 'string' && parsed.id !== ''
}

/**
 * 帧索引：可持久化的 seq → 帧查询表。
 */
export class FrameIndex {
  /**
   * @param {string} logPath - 会话日志文件路径。
   * @param {object | undefined} options - 选项。
   * @param {(line: string) => void} [options.diag] - 诊断输出。
   */
  constructor(logPath, { diag } = {}) {
    this.logPath = logPath
    this.diag = diag ?? (() => {})
    /** @type {{ start: number, end: number, lo: number, hi: number, count: number }[]} */
    this.frames = []
    /** 事件总数（sum of count）。 */
    this.eventCount = 0
    /** 索引对应的文件版本令牌。 */
    this.revision = ''
    /** 索引文件路径。 */
    this.indexPath = join(dirname(logPath), INDEX_DIR, INDEX_FILE)
    /** 是否已加载（避免重复建）。 */
    this.ready = false
    /** 建索引耗时（诊断）。 */
    this.buildMs = 0
  }

  /**
   * 尝试从磁盘加载已持久化的索引。
   *
   * ## 返回形态（三态，**不允许把失败折叠成「未变化」**）
   *
   * | 情况 | 改前 | 改后 |
   * |---|---|---|
   * | 命中且有效 | `true` | `'unchanged'` |
   * | 没命中（无文件 / 版本不符 / 指纹变了）→ 需要重建 | `false` | `'changed'` |
   * | **读/解析/取指纹失败** → 也是 `false` | `false` | `{ ok: false, reason, at, cause }` |
   *
   * 改前三种情况混在两个布尔值里：读失败、文件损坏、指纹算不出来**都长得像
   * 「文件没变、只是没索引」**，于是静默走重建，异常被完全吞掉。
   * 现在失败有唯一码，调用方可以上报而不是当正常重建。
   *
   * **原调用方会看到什么**：唯一调用方是同批的 `lazy-session.js:99`
   * （已同步改成三态判定）。本模块对外没有别的调用方。
   *
   * @returns {'unchanged' | 'changed' | { ok: false, reason: string, at: string, cause: unknown }} 三态结果。
   */
  load() {
    const at = 'scan-index.js:FrameIndex.load'
    stats.loads += 1
    let text
    try {
      text = readFileSync(fsPath(this.indexPath), 'utf8')
    } catch (error) {
      // 文件不存在 = 还没建过索引，属**正常**的「需要重建」，不是失败。
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return 'changed'
      return loadFail(INDEX_CODES.READ_FAIL, at, error)
    }
    let saved
    try {
      saved = JSON.parse(text)
    } catch (error) {
      return loadFail(INDEX_CODES.PARSE_FAIL, at, error)
    }
    if (saved?.v !== INDEX_VERSION) return 'changed'
    if (saved.logPath !== this.logPath) return 'changed'
    if (!Array.isArray(saved.frames) || saved.frames.length === 0) return 'changed'

    // 文件版本必须一致，否则边界可能已经变了
    let rev
    try {
      rev = revisionOf(this.logPath)
    } catch (error) {
      return loadFail(INDEX_CODES.REVISION_FAIL, at, error)
    }
    if (rev.token !== saved.revision) return 'changed'

    this.frames = saved.frames
    this.eventCount = saved.eventCount
    this.revision = saved.revision
    this.ready = true
    stats.loadHits += 1
    return 'unchanged'
  }

  /**
   * 落盘当前索引。失败不影响功能（只是下次要重建）。
   *
   * ## `ready !== true` 时**拒绝落盘**（静默丢 seq，2026-12-08 修）
   *
   * `load()` 只校验 `revision` 令牌：文件没变就永远复用落盘的这份。所以
   * 一份「建到一半 / 有帧解压失败」的索引一旦落盘，**那批帧的 seq 就永久
   * 缺失**（`framesFor` 会跳过它们，解出来的事件里整段没有 seq），而且
   * 因为 revision 没变，`load()` 每次都会说「命中且有效」→ 永不重建。
   *
   * 这里加一道兜底闸：`build()` 已经保证失败时不置 `ready`，本闸只防
   * 「调用方拿到失败结果后仍照旧 `save()`」的写法。
   *
   * @returns {boolean} 是否真的落盘。
   */
  save() {
    if (this.ready !== true) {
      this.diag('LAZYIDX save-skip reason=not-ready') //#FSP:034F3
      return false
    }
    const payload = {
      v: INDEX_VERSION,
      logPath: this.logPath,
      revision: this.revision,
      eventCount: this.eventCount,
      frames: this.frames,
    }
    try {
      // 长路径兜底（F9）：mkdir/写/改名三处用同一个 `\\?\` 形式。
      const target = fsPath(this.indexPath)
      mkdirSync(fsPath(dirname(this.indexPath)), { recursive: true })
      const tmp = `${target}.tmp`
      writeFileSync(tmp, JSON.stringify(payload))
      renameSync(tmp, target)
      return true
    } catch {
      // 索引落盘失败只影响下次速度，不影响正确性
      return false
    }
  }

  /**
   * 建立索引（全量解压一次）。
   *
   * 这是唯一会解压全部帧的入口，因此**只在没有有效索引时调用**。
   *
   * ## 任何一帧解压失败 → 整次 build 失败（不落盘、`ready=false`、下次重试）
   *
   * 早先在失败帧上写 `{ lo: -1, hi: -1, count: 0 }` 然后照常 `save()`。
   * `framesFor` / `frameOf` 会跳过 `count === 0` 的帧，于是那批帧里的
   * **全部 seq 永久缺失**（读窗口时整段没有事件，`snapshotEvents` 得到
   * 长度对、内容缺的结果）。更糟的是 `load()` 只认 `revision` 令牌：
   * 文件没变就永远复用这份残索引，**永不重建** —— 一次瞬时 I/O 错误就把
   * 这个会话的索引永久打成残废。
   *
   * 所以现在把失败当**显式失败**处理：立刻返回 false，调用方不 `save()`，
   * 本次打开会话退回全量路径（正确性优先），下次再建。
   *
   * @param {(start: number, end: number) => Buffer | undefined} decompress - 解压单帧。
   * @param {(plaintext: Buffer) => { lo: number, hi: number, count: number } | undefined} summarize - 从明文提取 seq 范围。
   * @returns {boolean} 是否建索引成功（只有 true 才允许 `save()`）。
   */
  build(decompress, summarize) {
    const startedAt = Date.now()
    stats.builds += 1
    /** 本次 build 失败（**不保存、不 ready**）。 */
    const fail = (reason) => {
      this.ready = false
      this.frames = []
      this.eventCount = 0
      this.revision = ''
      this.buildMs = Date.now() - startedAt
      stats.buildFails += 1
      stats.lastFailure = { code: 'FSP-IDX-BUILD-FAIL', at: 'scan-index.js:FrameIndex.build', detail: reason }
      this.diag(`LAZYIDX build-failed ${reason} cost=${this.buildMs}ms（不落盘，下次重试）`) //#FSP:03E95
      return false
    }
    let buffer
    try {
      buffer = readFileSync(fsPath(this.logPath))
    } catch (error) {
      return fail(`read ${String(error)}`)
    }
    const bounds = scanFrameBounds(buffer)
    const frames = []
    let total = 0
    /** 当前帧下标（**必须保留槽位**：`framesFor` 返回的是下标，跳过一帧会让后面全错位）。 */
    let frameOrdinal = -1
    for (const { start, end } of bounds) {
      frameOrdinal += 1
      let plain
      try {
        plain = decompress(start, end)
      } catch (error) {
        return fail(`decompress-throw frame=${frameOrdinal} [${start},${end}) ${String(error)}`)
      }
      if (plain === undefined) return fail(`decompress-undefined frame=${frameOrdinal} [${start},${end})`)
      let info
      try {
        info = summarize(plain)
      } catch (error) {
        return fail(`summarize-throw frame=${frameOrdinal} [${start},${end}) ${String(error)}`)
      }
      // `summarize` 的契约已改成「显式结果」：`ok:false` 表示该帧有坏行，
      // 算出来的边界**不可信**（改前它直接 `continue`，边界被静默算小）。
      if (info === undefined || info.ok !== true) {
        return fail(`summarize-badline frame=${frameOrdinal} [${start},${end}) ${String(info?.reason ?? 'undefined')}`)
      }
      // ---- 0 事件帧 ----
      //
      // **frame 0 例外**（真机：索引永远退回全量）：v4 会话日志的**第 0 帧只有一行
      // session header**（`{version,id,createdAt,…}\n`，没有任何事件）。旧实现一律
      // `summarize-empty` → `build()` 在真实会话上**必然失败** → `lazy-session.js:140`
      // 抛 `index-build-failed` → 每次都退回全量路径，索引从未生效。
      //
      // 所以：frame 0 若是**合法 header 行**（单行 + 以 `\n` 结尾 + 可解析出 header），
      // 保留槽位（`lo=-1,hi=-1,count=0`；`framesFor` 本来就会跳过 count===0）并继续。
      // 其它帧 0 事件仍然**严格失败**，错误里带帧下标。
      if (info.count === 0) {
        if (frameOrdinal === 0 && isHeaderOnlyFrame(plain)) {
          stats.headerFrames += 1
          frames.push({ start, end, lo: -1, hi: -1, count: 0 })
          continue
        }
        return fail(`summarize-empty frame=${frameOrdinal} [${start},${end})`)
      }
      frames.push({ start, end, lo: info.lo, hi: info.hi, count: info.count })
      total += info.count
    }
    this.frames = frames
    this.eventCount = total
    // 只有 header、**一个事件帧都没有**的会话（刚创建还没 append）：索引没有意义。
    // 不留 header 槽位，让下游的 `frames.length === 0 ? … : frames.at(-1).hi` 继续
    // 得到 `undefined`（与改前的退化语义逐字节一致），且 `load()` 因 frames 为空
    // 判 `'changed'` —— 这种会话重建代价 = 解 1 帧，可忽略。
    if (total === 0) this.frames = []
    try {
      this.revision = revisionOf(this.logPath).token
    } catch {
      this.revision = ''
    }
    this.ready = true
    this.buildMs = Date.now() - startedAt
    stats.buildOk += 1
    this.diag(`LAZYIDX build frames=${frames.length} events=${total} cost=${this.buildMs}ms`) //#FSP:04B75
    return true
  }

  /**
   * 找出覆盖 `[from, to)` 的帧下标。
   *
   * @param {number} from - 起始 seq（含）。
   * @param {number} to - 结束 seq（不含）。
   * @returns {number[]} 帧下标（升序）。
   */
  framesFor(from, to) {
    const out = []
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i]
      if (f.count === 0) continue
      if (f.hi < from || f.lo >= to) continue
      out.push(i)
    }
    return out
  }

  /**
   * 找出**包含**某个 seq 的帧下标（用于读指针定位）。
   *
   * @param {number} seq - 目标 seq。
   * @returns {number} 帧下标，找不到为 -1。
   */
  frameOf(seq) {
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i]
      if (f.count === 0) continue
      if (seq >= f.lo && seq <= f.hi) return i
    }
    return -1
  }

  /**
   * 事件总数。
   *
   * @returns {number} 总条数。
   */
  total() {
    return this.eventCount
  }
}

export { scanFrameBounds, revisionOf, INDEX_VERSION }
