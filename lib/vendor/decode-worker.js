/**
 * 并行壳解码 worker（方案 A）：只做「解压 + 逐行 JSON.parse + 构造最小壳」。
 *
 * ## 为什么能保证与单线程逐字节一致
 *
 * 最小事件构造器**不在本文件重写**：`import { minimalEvent }` 用的是
 * `persistence-jsonl.js` 里同一份实现（该文件已把它提到模块顶层并 export）。
 * 本文件只负责切帧、解压、切行，然后把 `minimalEvent(parsed, type, localSeq)` 的结果
 * 按分片顺序回传；`seq` 由主线程在**按 index 拼装时重编号**（所以这里用本地序号占位，
 * 不参与任何语义）。
 *
 * ## 协议
 *
 * 主线程 → worker：
 * ```js
 * { index, compression: 'zstd', bytes: ArrayBuffer(transfer),
 *   frameStarts: number[], frameEnds: number[], skipHeaderLine: boolean }
 * ```
 * worker → 主线程：
 * ```js
 * { index, shells, frameLineCounts, header, workerPeakRssBytes }
 * | { index, error }
 * ```
 * `frameLineCounts` 与主线程扫描口径**完全一致**：按 `\n` 切段逐段 +1（含空段），
 * `skipHeaderLine` 的分片其首帧由主线程再减 1（header 行不是事件）。
 */
import { parentPort } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'
import { minimalEvent } from './persistence-jsonl.js'

/**
 * 处理一个分片。
 *
 * @param {{index:number, bytes:ArrayBuffer, frameStarts:number[], frameEnds:number[], skipHeaderLine:boolean}} job - 分片任务。
 * @returns {void} 通过 `parentPort.postMessage` 回传结果。
 */
function handle(job) {
  const startedAt = process.hrtime.bigint()
  const { index, bytes, frameStarts, frameEnds, skipHeaderLine } = job
  const buf = Buffer.from(bytes)
  const typePool = new Map()
  const shells = []
  const frameLineCounts = []
  let header
  let headerPending = skipHeaderLine === true
  let localSeq = 0
  for (let f = 0; f < frameStarts.length; f += 1) {
    const start = frameStarts[f]
    const end = frameEnds[f]
    const plain = zstdDecompressSync(buf.subarray(start, end))
    const text = plain.toString('utf8')
    let frameLines = 0
    let cursor = 0
    while (cursor < text.length) {
      let nl = text.indexOf('\n', cursor)
      if (nl === -1) nl = text.length
      const line = text.slice(cursor, nl)
      cursor = nl + 1
      frameLines += 1
      if (line.length === 0) continue
      if (headerPending) {
        header = JSON.parse(line)
        headerPending = false
        continue
      }
      const parsed = JSON.parse(line)
      const type = typeof parsed.type === 'string' ? parsed.type : ''
      let pooled = typePool.get(type)
      if (pooled === undefined) { pooled = type; typePool.set(type, type) }
      shells.push(minimalEvent(parsed, pooled, localSeq))
      localSeq += 1
    }
    frameLineCounts.push(frameLines)
  }
  return {
    index,
    shells,
    frameLineCounts,
    header,
    workerPeakHeapBytes: process.memoryUsage().heapUsed,
    workerMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
  }
}

parentPort.on('message', (job) => {
  try {
    parentPort.postMessage(handle(job))
  } catch (error) {
    parentPort.postMessage({ index: job?.index, error: String(error?.message ?? error) })
  }
})


