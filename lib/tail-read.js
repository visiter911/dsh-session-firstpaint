/**
 * 尾部优先读取 zstd 会话日志：不依赖 DSH 内部包，只用 node:fs / node:zlib。
 *
 * 目的：冷会话首屏只需要最近若干条消息，不需要把 54 MB / 6 万个事件全解压一遍。
 * zstd 帧是独立可解码的（带 checksum），所以先做纯结构扫描定位帧边界，
 * 再从文件尾部往前逐帧解压，凑够消息数就停。
 *
 * 实测（54 MB / 34949 帧）：结构扫描约 94 ms，全量解压约 3.6 s，
 * 因此尾部读能把首屏从秒级压到百毫秒级。
 */

import { open } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'

/** zstd 帧起始 magic（little-endian 读出的 0xFD2FB528）。 */
const ZSTD_MAGIC = 0xFD2FB528

/** RFC 8878 Skippable Frame magic 范围（0x184D2A50..0x184D2A5F）。 */
const SKIPPABLE_MAGIC_MIN = 0x184D2A50
const SKIPPABLE_MAGIC_MAX = 0x184D2A5F

/**
 * 帧头/块头结构损坏的**唯一原因码**（R5 修复：文案统一）。
 *
 * ## 为什么仍然是"抛"而不是"返回可读部分"
 *
 * 三处调用点都已确认**有回退**（见各调用点注释，锚点写在交付里）：
 *   - `index.js` 首屏：`try { tail = await readTailEventsFromFile(...) } catch (error) { … return undefined }`
 *     → 上层 `undefined` 即"回退原实现完整读取"；
 *   - `index.js` 写盘后自检：`catch (error) { logPostcheckSkip(...) ; return }` → 仅跳过自检；
 *   - `prefetch.js`：`catch (error) { readThrow += 1; … return { ok:false, reason:'PREFETCH-READ-THROW [<SHIFT>]' } }`。
 * 所以"显式失败 + 上层回退"是正确链路；这里的职责只是让错误**可被机器识别**，
 * 不再是一句中文自由文本。
 *
 * 报文格式（统一）：`[<SHIFT>] SFP-TAIL-FRAMEHEAD-CORRUPT offset=… need=… got=… at=lib/tail-read.js:scanZstdFrames`
 * 结构损坏只有**一个原因**（帧头/块头不可信），差异放在 `need/got` 里；
 * 更细的分类放在 `error.detail` 字段（不进报文，保持报文格式单一）。
 *
 * @param {{offset: number, need: string, got: string, detail: string}} evidence - 取证字段。
 * @returns {Error} 带 `code` 与取证字段的错误。
 */
function frameHeadCorrupt({ offset, need, got, detail }) {
  const code = 'SFP-TAIL-FRAMEHEAD-CORRUPT'
  const error = new Error(
    ` ${code} offset=${offset} need=${need} got=${got}`
    + ' at=lib/tail-read.js:scanZstdFrames',
  )
  error.code = code
  error.offset = offset
  error.need = need
  error.got = got
  error.detail = detail
  return error
}

/** 把 u32 格式化成 `0x` + 8 位十六进制（取证用）。 */
function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`
}

/** 计入「消息数」的事件类型；与 host 端 paginate 的口径一致。 */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * 纯结构扫描，不解压任何块，返回每个完整帧的字节范围。
 * 尾部不完整帧（崩溃残留）通过 `tornStart` 报出，调用方可以选择忽略。
 *
 * **帧头/块头结构损坏时抛 `SFP-TAIL-FRAMEHEAD-CORRUPT`**（唯一码 + 取证字段），
 * 三处调用点都有回退/显式收据（见 {@link frameHeadCorrupt} 的说明）。
 *
 * @param {Buffer} buffer - 整个日志文件字节。
 * @returns {{ frames: Array<{start: number, end: number}>, tornStart?: number }}
 * @throws {Error} `SFP-TAIL-FRAMEHEAD-CORRUPT`（`error.code` / `error.offset` / `error.need` / `error.got` / `error.detail`）。
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start, scannedEnd: offset }
    const magic = buffer.readUInt32LE(offset)
    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start, scannedEnd: offset }
      const payloadSize = buffer.readUInt32LE(offset + 4)
      const nextOffset = offset + 8 + payloadSize
      if (nextOffset > buffer.length) return { frames, tornStart: start, scannedEnd: offset }
      offset = nextOffset
      continue
    }
    if (magic !== ZSTD_MAGIC) {
      throw frameHeadCorrupt({ //#FSP:010A2
        offset,
        need: 'magic=0xFD2FB528-or-skippable',
        got: hex32(magic),
        detail: 'magic',
      })
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start, scannedEnd: start }

    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw frameHeadCorrupt({ //#FSP:0121F
        offset: offset - 1,
        need: 'descriptor&0x18==0',
        got: `descriptor=0x${descriptor.toString(16).padStart(2, '0')}`,
        detail: 'reserved-descriptor-bits',
      })
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start, scannedEnd: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw frameHeadCorrupt({ //#FSP:01632
          offset: offset - 3,
          need: 'blockType!=3',
          got: `blockType=3 blockHeader=0x${(blockHeader >>> 0).toString(16).padStart(6, '0')}`,
          detail: 'reserved-block-type',
        })
      }
      // RLE 块只占 1 字节负载，其余按 blockSize 走。
      offset += blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < 0) return { frames, tornStart: start, scannedEnd: start }
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start, scannedEnd: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames, scannedEnd: offset }
}

/**
 * 宿主 v2+ 日志把 `sourceEventSeqs` 压成 `[[start, end], ...]` 区间；本读面直接
 * `JSON.parse`，必须在交付前恢复成宿主 `Session` 需要的密集整数数组。
 *
 * 只改 `sourceEventSeqs`，不改其它信封字段。
 * @param {object} event - 刚解析出的单条 JSON 对象（原地规范）。
 * @returns {object} 同一个 event 对象。
 */
function normalizeSourceEventSeqs(event) {
  if (event === null || typeof event !== 'object' || event.sourceEventSeqs === undefined) return event
  const value = event.sourceEventSeqs
  if (!Array.isArray(value)) return event
  const maxEntries = event.seq
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) return event
  const output = []
  let hasRange = false
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      if (!Number.isSafeInteger(entry) || entry < 0) return event
      output.push(entry)
      continue
    }
    if (entry.length !== 2) return event
    const start = entry[0]
    const end = entry[1]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) return event
    if (start > end || end >= maxEntries || end - start + 1 > maxEntries - output.length) return event
    for (let current = start; current <= end; current += 1) output.push(current)
    hasRange = true
  }
  const seen = new Set()
  for (const source of output) {
    if (!Number.isSafeInteger(source) || source < 0 || source >= maxEntries || seen.has(source)) return event
    seen.add(source)
  }
  if (hasRange && output.some((source, index) => index > 0 && source <= output[index - 1])) return event
  event.sourceEventSeqs = output
  return event
}

/**
 * 解压一帧并切成非空行。
 *
 * **不许静默丢行**（seal-audit 修复）：任何一行 `JSON.parse` 失败都记进
 * `corruptLines`，由 {@link collectWindow} / {@link readHeaderEvent} 判定为硬失败
 * 并抛唯一原因码。早先这里是 `catch {}` 静默跳过 → 首屏窗口「看着 seq 连续、
 * 其实少条」，且 `readTailEventsFromFile` 的调用方无法判定（只能当成功用）。
 *
 * @param {Buffer} buffer - 整份文件或尾部切片。
 * @param {{start: number, end: number}} frame - 帧字节区间。
 * @returns {{ events: object[], corruptLines: {lineIndex: number, bytes: number}[] }} 事件与坏行清单。
 */
function decodeFrame(buffer, frame) {
  const plaintext = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')
  const events = []
  const corruptLines = []
  let lineIndex = -1
  for (const line of plaintext.split('\n')) {
    if (line.trim() === '') continue
    lineIndex += 1
    try {
      const parsed = JSON.parse(line)
      normalizeSourceEventSeqs(parsed)
      events.push(parsed)
    } catch {
      // 坏行必须记账：本帧的事件集合从此不完整，调用方要能判定并回退完整读取。
      corruptLines.push({ lineIndex, bytes: line.length })
    }
  }
  return { events, corruptLines }
}

/**
 * 去掉首屏渲染用不到的冗余字段，只保留正文与折叠行所需的结构。
 *
 * 实测某会话 50 条消息的尾部窗口共 1468 KB，其中：
 * - `assistant/message.data.stream` 525 KB（36%）：与 message.content 重复的
 *   紧凑流记录，客户端只有 trajectory 视图取 firstTokenTime；置空数组即可，
 *   `assistantStreamFirstTokenTime([])` 返回 undefined，调用方有 `??` 兜底。
 * - `request/header.data.header.tools` 405 KB（28%）：140 个工具的完整 schema，
 *   只在「请求详情」面板展示；消费方写的是
 *   `Array.isArray(rawTools) ? rawTools : []`，缺省即空数组，不会抛错。
 * - `job/registered` / `job/settled` 的 `label` 与 `owner`：`label` 是工具命令
 *   原文，与同一轮的 `tool/call.arguments` 逐字重复；`owner` 恒等于本会话 id。
 *   这两个事件在客户端**没有任何渲染节点**（全仓库只有 api-session-controller
 *   的已知类型白名单提到它们），保留只会占用首屏快照。
 *   实测 6 个大会话：窗口 950 KB → 875 KB，省 7.9%。
 *
 * **折叠详情一律不动**——`tool/call.arguments`、`tool/result.content`、
 * `tool/ptc-dispatch.arguments` 全部原样保留，即使它们合计占窗口的一半以上。
 *
 * 原因是它们**没有第二个副本可以补**：本插件为了省掉重复解码，把宿主那份
 * 完整 opening 丢弃了（见 `index.js` 里 `await pending` 之后直接 return），
 * 所以尾部窗口就是客户端拿到的唯一一份数据。裁掉折叠详情 = 用户点开工具
 * 卡片永远是空白，而且滚动到那一屏时也不会自愈。
 *
 * @param {object} event - 解析出来的单个事件（本函数就地修改，调用方独占）。
 * @returns {object} 同一个事件对象。
 */
function trimForFirstPaint(event) {
  if (event.type === 'assistant/message') {
    const data = event.data
    if (data !== null && typeof data === 'object' && data.stream !== undefined) {
      data.stream = []
    }
    return event
  }
  if (event.type === 'request/header') {
    const header = event.data?.header
    if (header !== null && typeof header === 'object' && header.tools !== undefined) {
      delete header.tools
    }
    return event
  }
  if (event.type === 'job/registered' || event.type === 'job/settled') {
    const data = event.data
    if (data !== null && typeof data === 'object') {
      // label 是工具命令原文，同一轮的 tool/call 已经带着它；owner 是常量会话 id。
      delete data.label
      delete data.owner
    }
    return event
  }
  return event
}

/**
 * 从日志尾部往前读，凑够 `maxMessages` 条消息后返回一个连续窗口。
 *
 * 窗口起点会尽量对齐到 `turn/start`，避免首屏从一轮对话中间开始渲染。
 * 返回的事件保持原始顺序与原始 seq，客户端靠 seq 连续性做校验。
 *
 * @param {object} options
 * @param {string} options.path - 当前格式代的日志绝对路径。
 * @param {number} [options.maxMessages] - 目标消息条数，默认 200。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {{events: Array<object>, cursor: number, hasMore: boolean, prefixComplete: boolean,
 *   partialFrom?: number, frames: number, elapsedMs: number} | undefined}
 *   事件列表、末条 seq、是否还有更早历史；无法解析时返回 undefined 让调用方回退。
 *   **前缀语义（R1，2026-12-13）**：`events` 恒为 `[first..cursor]` 的**连续**中段片；
 *   `prefixComplete === true`（且首条 seq 为 0）才代表「从 seq 0 起的合法前缀」，
 *   可直接作为 host opening 快照。否则 `partialFrom === first` 精确指出
 *   `[0, partialFrom)` 缺失 —— 该结果**不得**被当成 opening 前缀交付，
 *   消费方应回退整份读取或显式做中段片处理。
 *   `cursor` 只代表窗口末条 seq，**不代表**前缀已覆盖。
 *   **帧内出现无法解析的 JSON 行时抛 `TAIL-FRAME-DECODE-CORRUPT`**（不返回少条的窗口）。
 */
export function readTailEvents({ path, buffer, maxMessages = 50, turnWindow = 0, turnMinMessages = 0, turnMaxTurns = 0, signal }) {
  return collectWindow(buffer, {
    maxMessages,
    turnWindow,
    turnMinMessages,
    turnMaxTurns,
    signal,
    bufferStartsAtFileStart: true,
  })
}

/** zstd 帧起始 magic 的字节序列（`readUInt32LE` 读出 0xFD2FB528）。 */
const ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 找到缓冲区里第一个**真正**的帧起始偏移。
 *
 * 判定标准：从该偏移结构扫描不报错，且扫描出的完整帧（或未完成的尾帧）
 * 恰好覆盖到缓冲区末尾。这样既排除了压缩数据里偶然出现的 magic，
 * 也自动跳过了因为窗口切分而残缺的首帧。
 *
 * 红线 1：**不建候选偏移数组**——直接 `indexOf` 逐个试（magic 可能出现在
 * 压缩数据内部，所以每个候选都要结构扫描验证）。旧实现先把整个缓冲区的 magic
 * 全收进一个 `number[]`（大 slice 上是数千项），纯属中间数组；这里零数组。
 * @param {Buffer} buffer - 待判定的字节区间。
 * @returns {{ start: number, frames: Array<{start: number, end: number}> } | undefined} 有效起始偏移及帧表，没有则 undefined。
 */
function firstValidFrameStart(buffer) {
  let start = buffer.indexOf(ZSTD_FRAME_MAGIC, 0)
  while (start !== -1) {
    try {
      const { frames, tornStart, scannedEnd } = scanZstdFrames(buffer.subarray(start))
      if (frames.length > 0) {
        // 完整扫描到缓冲区末尾，或扫描出完整帧后仅剩尾部残缺帧（torn tail），均视为有效起点。
        //
        // 原判据要求 `start + scannedEnd === buffer.length`：末尾哪怕只有 3 字节崩溃残留，
        // tornStart 必然严格小于缓冲区长度 → 所有尾部切片被拒 → 退化为从文件头整份重读
        // （实测 10.52 MB 会话：bytesRead 4.00 MB → 14.52 MB，磁盘读放大 3.6×）。
        if (tornStart !== undefined || start + scannedEnd === buffer.length) return { start, frames }
      }
    } catch {
      // 这个候选不是帧起始，继续试下一个。
    }
    start = buffer.indexOf(ZSTD_FRAME_MAGIC, start + 1)
  }
  return undefined
}

/**
 * 把一段尾部字节解成首屏窗口。
 *
 * `bufferStartsAtFileStart` 区分两种输入：整份文件（第一帧是 header，要跳过）
 * 与尾部切片（第一帧就是普通事件帧，不能跳）。这个区别一旦搞错，
 * 窗口就会少一帧或多一帧，seq 连续性校验会失败并整体退回原实现。
 *
 * @param {Buffer} buffer - 整份文件或尾部切片。
 * @param {object} options - 目标条数、取消信号、是否从文件开头开始。
 * @returns {object | undefined} 窗口结果，或 undefined 表示需要更多数据。
 */
function collectWindow(buffer, { maxMessages, turnWindow = 0, turnMinMessages = 0, turnMaxTurns = 0, signal, bufferStartsAtFileStart }) {
  const startedAt = Date.now()
  signal?.throwIfAborted()

  let region = buffer
  let frames
  let skipLeadingFrames = 0
  if (!bufferStartsAtFileStart) {
    const found = firstValidFrameStart(buffer)
    if (found === undefined) return undefined
    region = buffer.subarray(found.start)
    frames = found.frames
  } else {
    // 整份文件：第一帧是 header 帧，不含事件。
    skipLeadingFrames = 1
    frames = scanZstdFrames(region).frames
  }

  /** R1：前缀完整性判据（唯一实现，两个入口共用；见 {@link tailPrefixPartition}）。 */
  function tailPrefixPartition(firstSeq) {
    // 首条 seq 必须是安全非负整数才谈得上"前提"；调用方已在前面的连续性校验里确认过，
    // 这里再判一次是为了让 collectWindow 的失败出口（undefined）不依赖上游顺序。
    if (typeof firstSeq !== 'number' || !Number.isSafeInteger(firstSeq) || firstSeq < 0) {
      return { prefixComplete: false, hasMore: true, partialFrom: undefined }
    }
    // firstSeq === 0 ⇒ 窗口从日志第一条事件开始 ⇒ 这就是完整前缀，前面不可能再有事。
    // firstSeq > 0  ⇒ 丢了 [0, firstSeq)，是中段片：partialFrom 精确指出缺从哪里开始。
    //   注意：缺 [0, firstSeq) 与「窗口是否触到文件开头」无关（fromFileStart 只说明
    //   这次读的字节从 0 起），所以判据只能看 seq，不能看字节偏移。
    return firstSeq === 0
      ? { prefixComplete: true, hasMore: false, partialFrom: undefined }
      : { prefixComplete: false, hasMore: true, partialFrom: firstSeq }
  }

  if (frames.length <= skipLeadingFrames) return undefined

  /** 倒序解压后暂存各帧事件，循环结束一次 reverse().flat() 避免 O(F·N) 展开拷贝。 */
  const chunks = []
  let messageCount = 0
  let turnCount = 0
  let frameCount = 0
  // 按轮次模式要收集到「可能用到的最大轮数」，否则对齐时想多吃一轮却没有数据。
  const turnTarget = turnWindow > 0
    ? Math.max(turnWindow, turnMaxTurns > 0 ? turnMaxTurns : turnWindow)
    : 0
  for (let index = frames.length - 1; index >= skipLeadingFrames; index -= 1) {
    signal?.throwIfAborted()
    let decoded
    try {
      decoded = decodeFrame(region, frames[index])
    } catch (error) {
      // 帧字节本身解不开（zstd 报错）：上游原因重述为独立原因码 `[<SHIFT>]`。
      throw new Error( //#FSP:04A39
        `session-firstpaint: TAIL-FRAME-DECODE-FAIL [T04A39]  frame=${index}`
        + ` frameBytes=${frames[index].end - frames[index].start}`
        + ` at=lib/tail-read.js:collectWindow cause=${String(error?.message ?? error).slice(0, 160)}`,
      )
    }
    // 帧内存在坏行 ⇒ 本窗口的事件集合不可信（静默少条）。首屏路径不允许
    // 「凑出连续 seq 但少条」：抛唯一原因码，由调用方回退整份读取。
    if (decoded.corruptLines.length > 0) {
      throw new Error( //#FSP:04C59
        `session-firstpaint: TAIL-FRAME-DECODE-CORRUPT frame=${index}`
        + ` lineIndex=${decoded.corruptLines[0].lineIndex}`
        + ` corruptLines=${decoded.corruptLines.length}`
        + ` lineBytes=${decoded.corruptLines[0].bytes}`
        + ` at=lib/tail-read.js:decodeFrame`,
      )
    }
    const events = decoded.events
    if (events.length === 0) continue
    chunks.push(events)
    frameCount += 1
    for (const event of events) {
      if (MESSAGE_TYPES.has(event.type)) messageCount += 1
      if (event.type === 'turn/start') turnCount += 1
    }
    if (turnTarget > 0) {
      // 按轮次：凑够目标轮数就停。
      if (turnCount >= turnTarget) break
    } else if (messageCount >= maxMessages) break
  }

  if (chunks.length === 0) return undefined
  // 若当前仅读了尾部切片且未凑够目标轮数/消息数，返回 undefined 触发外层 4x 扩窗。
  if (!bufferStartsAtFileStart) {
    if (turnWindow > 0 && turnCount < turnWindow) return undefined
    if (turnWindow <= 0 && messageCount < maxMessages) return undefined
  }
  // C-4（2026-12-14）：**不再 `chunks.reverse().flat()`**（那会为窗口再合并一份全长引用数组）。
  // 改成原地反向遍历两次（只读，不建任何数组）：
  //   ① 双指针把 chunks 反序**就地**换位（零分配）；
  //   ② 按「第几块 / 块内下标」直接寻址，两趟扫描各按 chunk 边界定位，不做合并。
  for (let left = 0, right = chunks.length - 1; left < right; left += 1, right -= 1) {
    const swap = chunks[left]
    chunks[left] = chunks[right]
    chunks[right] = swap
  }
  /** 事件总数（各块长度之和；不建数组）。 */
  let collectedLength = 0
  for (const chunk of chunks) collectedLength += chunk.length

  // 关键：凑够目标后还要**按边界截断**（原「优先按轮次对齐」的规则不变）。
  // C-4：这里不再对合并数组操作，而是算出「从第几块、块内第几项开始」，
  // 最后**只拼一遍**到返回数组（事件对象全程共享，不做任何逐条拷贝）。
  let firstChunk = 0
  let firstIndex = 0
  {
    const alignAt = alignToTurnStartIndexInChunks(chunks, collectedLength, {
      turnWindow,
      turnMinMessages,
      turnMaxTurns,
      maxMessages,
    })
    if (alignAt !== undefined && alignAt > 0) {
      // 把「绝对下标」换成「第几块 / 块内第几项」：只做 O(块数) 的定位。
      let offset = 0
      for (let c = 0; c < chunks.length; c += 1) {
        const len = chunks[c].length
        if (alignAt < offset + len) { firstChunk = c; firstIndex = alignAt - offset; break }
        offset += len
      }
    }
  }
  // 不做额外的 turn/start 补齐：那会为了补一整轮而多解压若干帧。
  let keptLength = collectedLength - firstIndex
  for (let c = 0; c < firstChunk; c += 1) keptLength -= chunks[c].length
  if (keptLength <= 0) return undefined
  const events = new Array(keptLength)
  {
    let at = 0
    for (let c = firstChunk; c < chunks.length; c += 1) {
      const chunk = chunks[c]
      const start = c === firstChunk ? firstIndex : 0
      for (let i = start; i < chunk.length; i += 1) events[at++] = chunk[i]
    }
  }

  // 统计**最终窗口**里的消息数与轮数（沿用原口径：只统计最终窗口）。
  let windowMessages = 0
  let windowTurns = 0
  for (const event of events) {
    if (MESSAGE_TYPES.has(event.type)) windowMessages += 1
    if (event.type === 'turn/start') windowTurns += 1
  }

  // 首条事件必须有合法 seq，且窗口本身要连续，否则交给调用方回退。
  for (let index = 0; index < events.length; index += 1) {
    const seq = events[index]?.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined
    if (index > 0 && seq !== events[index - 1].seq + 1) return undefined
  }

  const first = events[0].seq
  const cursor = events[events.length - 1].seq
  // R1（2026-12-13）：**窗口是否覆盖完整前缀**——唯一判据在这里（见 {@link tailPrefixPartition}）。
  const parts = tailPrefixPartition(first)
  // 首屏裁剪只在确认窗口连续之后进行，避免影响调用方对 seq 的判断。
  // payload 字节数（rawKB/trimmedKB）是判断裁剪效果的唯一度量，始终统计：
  // 首屏窗口只有几百个事件，两次 stringify 的成本远小于丢失这个信息。
  let rawBytes = 0
  for (const event of events) rawBytes += JSON.stringify(event)?.length ?? 0
  for (const event of events) trimForFirstPaint(event)
  let trimmedBytes = 0
  for (const event of events) trimmedBytes += JSON.stringify(event)?.length ?? 0
  return {
    events,
    cursor,
    hasMore: parts.hasMore,
    prefixComplete: parts.prefixComplete,
    ...parts.prefixComplete ? {} : { partialFrom: parts.partialFrom },
    frames: frames.length,
    decodedFrames: frameCount,
    messages: windowMessages,
    turns: windowTurns,
    rawKB: Math.round(rawBytes / 1024),
    trimmedKB: Math.round(trimmedBytes / 1024),
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * C-4（2026-12-14）：窗口对齐判据（按**块 + 块内下标**寻址，不建合并数组）。
 *
 * 规则与旧 `alignToTurnStartIndex(collected, …)` 逐字一致，只是数据源从「一个合并数组」
 * 换成「chunks（已原地反序）+ 总长」：
 *   1. 先从尾部往前数出 `turnWindow` 个 `turn/start` 作为起点；
 *   2. 若这段消息数 < `turnMinMessages`，再往前多吃一轮，最多 `turnMaxTurns` 轮；
 *   3. 返回「起点绝对下标」（0 = 不动），由调用方换算成 chunk 定位。
 *
 * @param {Array<object[]>} chunks - 已反序的帧事件块。
 * @param {number} total - 事件总数（各块长度之和）。
 * @param {{turnWindow: number, turnMinMessages: number, turnMaxTurns: number, maxMessages: number}} options - 窗口参数。
 * @returns {number | undefined} 起点绝对下标；无需/无法对齐时 undefined。
 */
function alignToTurnStartIndexInChunks(chunks, total, { turnWindow, turnMinMessages, turnMaxTurns, maxMessages }) {
  const kinds = (chunk, i) => chunk[i]?.type
  if (turnWindow <= 0) {
    // 旧行为：按 maxMessages 条消息硬截（从尾部数）。
    let seen = 0
    for (let c = chunks.length - 1; c >= 0; c -= 1) {
      const chunk = chunks[c]
      for (let i = chunk.length - 1; i >= 0; i -= 1) {
        if (MESSAGE_TYPES.has(kinds(chunk, i))) {
          seen += 1
          if (seen >= maxMessages) {
            let absolute = i
            for (let p = 0; p < c; p += 1) absolute += chunks[p].length
            return absolute
          }
        }
      }
    }
    return undefined
  }

  // 列出所有 turn/start 的**绝对下标**（升序；只记下标，不建事件数组）。
  const starts = []
  let absolute = 0
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i]?.type === 'turn/start') starts.push(absolute + i)
    }
    absolute += chunk.length
  }
  if (starts.length === 0) return undefined

  /** 绝对下标 → 事件（两点定位，O(块数)）。 */
  const eventAt = (index) => {
    let offset = 0
    for (const chunk of chunks) {
      if (index < offset + chunk.length) return chunk[index - offset]
      offset += chunk.length
    }
    return undefined
  }
  const countMessages = (from) => {
    let n = 0
    for (let index = from; index < total; index += 1) {
      const type = eventAt(index)?.type
      if (MESSAGE_TYPES.has(type)) n += 1
    }
    return n
  }

  const want = typeof turnMinMessages === 'number' && turnMinMessages > 0 ? turnMinMessages : 0
  const ceiling = turnMaxTurns > 0 ? Math.min(turnMaxTurns, starts.length) : starts.length
  let take = Math.min(turnWindow, starts.length)
  while (want > 0 && take < ceiling) {
    if (countMessages(starts[starts.length - take]) >= want) break
    take += 1
  }
  const chosen = starts.length - take
  return starts[chosen]
}

/** 只解出 header 行（第一帧），用于确认格式代与身份。 */
export function readHeaderEvent(buffer) {
  const { frames } = scanZstdFrames(buffer)
  if (frames.length === 0) return undefined
  const decoded = decodeFrame(buffer, frames[0])
  if (decoded.corruptLines.length > 0) {
    // header 行坏 = 后续一切判定都无从谈起：显式抛，不返回一条"看起来能用"的 header。
    throw new Error( //#FSP:06D81
      `session-firstpaint: TAIL-HEADER-DECODE-CORRUPT corruptLines=${decoded.corruptLines.length}`
      + ` lineIndex=${decoded.corruptLines[0].lineIndex}`
      + ` lineBytes=${decoded.corruptLines[0].bytes} at=lib/tail-read.js:readHeaderEvent`,
    )
  }
  return decoded.events[0]
}

/** 尾部窗口的分段读取起始大小：足够覆盖 50 条消息的常见情形。 */
const INITIAL_TAIL_BYTES = 4 * 1024 * 1024
/** 允许调用方显式指定更小的首窗（只影响首次读取，不足时仍按 TAIL_GROWTH_FACTOR 扩窗）。 */
const MIN_INITIAL_TAIL_BYTES = 64 * 1024

/** 每次不足时往前扩张的步长。 */
const TAIL_GROWTH_FACTOR = 4

/**
 * 只读文件尾部就凑出首屏窗口，绝不把整份日志载入内存。
 *
 * 为什么必须分段：调用方（原实现）紧随其后还要把整份日志读一遍，
 * 如果这里也 `readFile` 整份，一次冷开就要读两倍字节。
 * 54 MB 的日志实测因此从 110 MB 磁盘读降到 ~55 MB。
 *
 * 策略：先读最后 4 MB，切出完整帧后从尾部往前解压；
 * 凑不够目标消息数就往前扩 4 倍再试，直到覆盖整个文件或用尽预算。
 *
 * @param {object} options
 * @param {string} options.path - 日志绝对路径。
 * @param {number} [options.maxMessages] - 目标消息条数。
 * @param {number} [options.initialWindowBytes] - 首窗字节数（缺省 4MB；钳到 [64KB, size]）。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<object | undefined>} 与 {@link readTailEvents} 同形（含 `prefixComplete` / `partialFrom`）；
 *   凑不够窗口/文件为空时返回 undefined（**undefined 只表示"读不到窗口"，不表示"前缀不完整"**——
 *   前缀不完整是有结果的，用 `partialFrom` 表达，见 {@link readTailEvents} 的前缀语义）。
 *   **帧内坏行抛 `TAIL-FRAME-DECODE-CORRUPT`、帧解压失败抛 `TAIL-FRAME-DECODE-FAIL [<SHIFT>]`**，
 *   两类都必须由调用方按"失败"处理（回退整份读取），不许当成功用。
 */
export async function readTailEventsFromFile({ path, maxMessages = 50, turnWindow = 0, turnMinMessages = 0, turnMaxTurns = 0, initialWindowBytes, signal }) {
  const startedAt = Date.now()
  signal?.throwIfAborted()

  let handle
  try {
    handle = await open(path, 'r')
    const { size } = await handle.stat()
    if (size === 0) return undefined

    const requestedWindow = typeof initialWindowBytes === 'number' && Number.isSafeInteger(initialWindowBytes) && initialWindowBytes > 0
      ? Math.max(MIN_INITIAL_TAIL_BYTES, initialWindowBytes)
      : INITIAL_TAIL_BYTES
    let windowBytes = Math.min(requestedWindow, size)
    let bytesReadTotal = 0
    for (;;) {
      signal?.throwIfAborted()
      const startOffset = size - windowBytes
      const buffer = Buffer.allocUnsafe(windowBytes)
      const { bytesRead } = await handle.read(buffer, 0, windowBytes, startOffset)
      bytesReadTotal += bytesRead
      const slice = bytesRead === windowBytes ? buffer : buffer.subarray(0, bytesRead)

      // 只有从文件开头读起时才把第一帧当 header 跳过；
      // 尾部切片的第一帧就是普通事件帧。
      const fromFileStart = startOffset === 0
      const result = collectWindow(slice, {
        maxMessages,
        turnWindow,
        turnMinMessages,
        turnMaxTurns,
        signal,
        bufferStartsAtFileStart: fromFileStart,
      })
      if (result !== undefined) {
        // R1（2026-12-13）：**这一层已经证明了「完整前缀 vs 中段片」**，判据不再复算。
        //
        // 两件事必须分开，早先把它们混成了一个布尔 `hasMore`：
        //   ① `prefixComplete` / `partialFrom` —— 窗口是否从 seq 0 起（**由 collectWindow
        //      按 firstSeq 判定**，与本次读了哪些字节无关）；
        //   ② `fromFileStart` —— 这次读的字节是否从文件 0 偏移开始（诊断/预算用）。
        //
        // `partialFrom` 只在窗口**不是**完整前缀时出现，值是缺失段的起点 seq，
        // 表示「[0, partialFrom) 这一段没在本结果里」。消费方据此可以：
        //   - 直接把本结果当"中段片"，不许当成 opening 前缀交给客户端；
        //   - 或者放弃窗口、回退整份读取（`index.js` 的下一路就是这样消费的）。
        //
        // **不**在这里返回 undefined：`readTailEventsFromFile` 的 undefined 契约是
        // 「读不到 / 凑不够窗口」（调用方一律回退），而中段片是**合法且完整**的窗口，
        // 只是前缀不完整。用 undefined 会让"能给出窗口但不满足 opening 契约"与
        // "读失败"同形，调用方就分不清是不是该重试。R1 要的正是这个区分能力。
        const partialFrom = typeof result.partialFrom === 'number' ? result.partialFrom : undefined
        const prefixComplete = typeof result.prefixComplete === 'boolean'
          ? result.prefixComplete
          : (typeof result.events[0]?.seq === 'number' && result.events[0].seq === 0)
        return {
          ...result,
          prefixComplete,
          ...prefixComplete ? { partialFrom: undefined } : { partialFrom: partialFrom ?? result.events[0]?.seq },
          // C-1（2026-12-14）：`hasMore` **沿用 collectWindow 的判定**（窗口内是否还有更早历史），
          // 只改 `prefixComplete`（前缀完整性）时改这一行会把「窗口内还有更早」误报成 false
          // ——两者是**不同的问题**：`hasMore` 管「本窗口之前还有没有事件」，`prefixComplete`
          // 管「本窗口是不是从 seq 0 起」。消费方（index.js 的 `prefixOk`）只读 `prefixComplete`，
          // 分页（`loadOlder`）读的是 opening 的 `hasMore`，所以必须各自如实。
          hasMore: result.hasMore,
          bytesRead: bytesReadTotal,
          windowBytes: slice.length,
          fromFileStart,
          readMs: Date.now() - startedAt - result.elapsedMs,
        }
      }
      if (fromFileStart) return undefined
      const next = Math.min(windowBytes * TAIL_GROWTH_FACTOR, size)
      if (next === windowBytes) return undefined
      windowBytes = next
    }
  } catch (error) {
    if (signal?.aborted === true) return undefined
    throw error //#FSP:08696
  } finally {
    await handle?.close().catch(() => undefined)
  }
}
