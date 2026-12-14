#!/usr/bin/env node
/**
 * probe-frame-io — 测「磁盘按需回填」方案的 I/O 成本（只读，不写任何文件）。
 *
 * 目的：用实测数字裁决代理视图的 backing 该走磁盘还是内存列存。
 *
 * 测四件事：
 *   1. 帧结构：帧数、每帧事件数、压缩/解压尺寸
 *   2. 一次完整冷全量遍历（顺序解压全部帧 + JSON.parse）需要多少 ms
 *   3. 单帧冷读（随机点读未命中）的耗时分布
 *   4. 宿主最大回读跨度（13468 条）会跨多少帧 → 决定按帧 LRU 要多大
 *
 * 用法：
 *   node --expose-gc tools/probe-frame-io.mjs [sessionIdPrefix]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const USER_HOME = process.env.USERPROFILE ?? homedir()
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT
  ?? join(process.env.DSH_HOME ?? join(USER_HOME, '.dsh'), 'sessions')
const MAX_READBACK_SPAN = 13468

/**
 * 被吞异常的计数表（本探针只有 stdout 一个记录通道）。
 *
 * ## 为什么必须有（字面 `catch {}` 清零）
 *
 * 本文件原有 3 处 `catch {}`：`statSync` 探测候选、全量遍历的 `JSON.parse`、
 * 随机冷点读的 `JSON.parse`。空体 catch 等于「报错去哪了」没有答案 ——
 * 探针可能因为**权限/竞态/坏行**而报告"文件不存在 / 解析失败 0 行"，
 * 读数却看不出原因。现在每处一个独立码，逐次计数，末尾打聚合行。
 *
 * 热循环（逐行 parse，实测十万行级）不能逐次打印，所以同码**只在首次**打行。
 *
 * @param {string} code - 唯一码（`probe.<区域>.<语义>`）。
 * @param {unknown} error - 被吞的异常。
 * @returns {void}
 */
const SUPPRESSED = new Map()

function noteSuppressed(code, error) {
  const total = (SUPPRESSED.get(code) ?? 0) + 1
  SUPPRESSED.set(code, total)
  if (total !== 1) return
  const detail = String(error?.message ?? error).slice(0, 160)
  console.log(`SFP-CATCH-SUPPRESSED code=${code} total=${total} detail=${detail}（同码后续只计数）`)
}

/** 打被吞异常的聚合行（探针结束前调用；没有命中就不打）。 */
function reportSuppressed() {
  if (SUPPRESSED.size === 0) return
  const total = [...SUPPRESSED.values()].reduce((sum, n) => sum + n, 0)
  const top = [...SUPPRESSED].sort((a, b) => b[1] - a[1]).map(([code, n]) => `${code}×${n}`).join(',')
  console.log(`SFP-CATCH-SUPPRESSED-STATS total=${total} top=${top} trigger=probe-end`)
}

/** 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法）。 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    const start = offset
    offset += 4
    const descriptor = buffer.readUInt8(offset++)
    const fcsFlag = descriptor >> 6
    const single = (descriptor >> 5) & 1
    const checksum = (descriptor >> 2) & 1
    const dictFlag = descriptor & 3
    if (!single) offset += 1
    offset += [0, 1, 2, 4][dictFlag]
    offset += [single ? 1 : 0, 2, 4, 8][fcsFlag]
    for (;;) {
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = header & 1
      const type = (header >> 1) & 3
      const size = header >> 3
      offset += type === 1 ? 1 : size
      if (last) break
    }
    if (checksum) offset += 4
    frames.push([start, offset])
  }
  return frames
}

/** 按前缀找会话日志文件。 */
function findSessionFile(prefix) {
  const stack = [SESSIONS_ROOT]
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.replace(/^session-/, '').startsWith(prefix)) {
          const candidate = join(full, 'session.v4.jsonl.zstd')
          try {
            if (statSync(candidate).isFile()) return candidate
          } catch (error) {
            // 候选 stat 不了（权限 / 竞态删除）：旧实现空体吞掉 → 探针报"找不到
            // 会话文件"却看不出是权限问题还是真没有。码 + 计数（END 出聚合行）。
            noteSuppressed('probe.find-session-file.stat', error)
          }
        }
        stack.push(full)
      }
    }
  }
  return undefined
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
const fmt = (n) => Number(n).toFixed(2)

const prefix = process.argv[2] ?? 'c6fe563f'
const file = findSessionFile(prefix)
if (!file) {
  console.error(`× 找不到会话 ${prefix}`)
  process.exit(2)
}
console.log(`会话文件 ${file}`)
const buffer = readFileSync(file)
const fileMb = buffer.length / 1024 / 1024
console.log(`文件大小 ${fmt(fileMb)} MB`)

const frames = scanFrames(buffer)
console.log(`帧数 ${frames.length}`)

// ---- 第 1 遍：逐帧解压，统计事件数 / 尺寸 / 耗时 ----
const perFrame = []
let totalEvents = 0
let totalDecompressed = 0
const passStart = performance.now()
for (let i = 0; i < frames.length; i++) {
  const [start, end] = frames[i]
  const t0 = performance.now()
  const plain = zstdDecompressSync(buffer.subarray(start, end))
  const t1 = performance.now()
  const text = plain.toString('utf8')
  let lines = 0
  for (let p = 0; p < text.length; p++) if (text.charCodeAt(p) === 10) lines++
  const isLast = i === frames.length - 1
  // 首个事件之前还有一行 header；只有第一帧含它
  const events = isLast && text.length > 0 && !text.endsWith('\n') ? lines + 1 : lines
  perFrame.push({ start, end, events, compressed: end - start, plain: plain.length, ms: t1 - t0 })
  totalEvents += events
  totalDecompressed += plain.length
}
const decompressAllMs = performance.now() - passStart
const firstFrameEvents = perFrame[0]?.events ?? 0
console.log(`事件数(含 header 行) ${totalEvents}  → 实际事件约 ${totalEvents - 1}`)
console.log(`解压后总字节 ${fmt(totalDecompressed / 1024 / 1024)} MB`)
console.log(`顺序解压全部帧 ${fmt(decompressAllMs)} ms  (${fmt(decompressAllMs / frames.length)} ms/帧)`)

const msSorted = perFrame.map((f) => f.ms).sort((a, b) => a - b)
const evSorted = perFrame.map((f) => f.events).sort((a, b) => a - b)
const compSorted = perFrame.map((f) => f.compressed).sort((a, b) => a - b)
const plainMax = Math.max(...perFrame.map((f) => f.plain))
console.log(
  `单帧解压 ms: p50=${fmt(pct(msSorted, 0.5))} p90=${fmt(pct(msSorted, 0.9))} max=${fmt(msSorted.at(-1))}`,
)
console.log(
  `每帧事件数: p50=${pct(evSorted, 0.5)} p90=${pct(evSorted, 0.9)} max=${evSorted.at(-1)}  (首帧 ${firstFrameEvents})`,
)
console.log(
  `每帧压缩字节: p50=${pct(compSorted, 0.5)} p90=${pct(compSorted, 0.9)} max=${compSorted.at(-1)}`,
)
console.log(`单帧解压后最大 ${fmt(plainMax / 1024)} KB`)

// ---- 第 2 遍：完整冷全量遍历 = 每帧 解压 + JSON.parse 全部行 ----
let parsed = 0
let bad = 0
const fullStart = performance.now()
for (const [start, end] of frames) {
  const text = zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
  const lines = text.split('\n')
  for (const line of lines) {
    if (line.length === 0) continue
    let ok = false
    try {
      JSON.parse(line)
      ok = true
    } catch (error) {
      // 坏行：旧实现 `catch {}` 只让 ok 保持 false → 行数对得上，但**为什么坏**
      // （半行截断 / 非法 UTF-8 / 真的是 JSON 语法错）完全不可见。
      noteSuppressed('probe.full-traversal.parse', error)
    }
    if (ok) parsed++
    else bad++
  }
}
const fullTraversalMs = performance.now() - fullStart
console.log(
  `\n完整冷全量遍历（解压+parse 全部）${fmt(fullTraversalMs)} ms   解析 ${parsed} 行, 失败 ${bad} 行`,
)

// ---- 第 3 遍：随机点读未命中（随机帧解压）----
const coldRuns = []
const coldCount = 200
for (let i = 0; i < coldCount; i++) {
  const [start, end] = frames[Math.floor(Math.random() * frames.length)]
  const t0 = performance.now()
  const text = zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
  const lines = text.split('\n')
  let hit = 0
  for (const line of lines) {
    if (line.length === 0) continue
    try {
      JSON.parse(line)
      hit++
    } catch (error) {
      // 随机冷点读里的坏行：旧实现空体吞掉 → 平均顺带 parse 行数偏低，
      // 但看不出是"帧里坏行"还是"扫描把帧边界算错"。
      noteSuppressed('probe.cold-point-parse', error)
    }
  }
  coldRuns.push({ ms: performance.now() - t0, hit })
}
coldRuns.sort((a, b) => a.ms - b.ms)
console.log(
  `随机冷点读（解压+parse 整帧）p50=${fmt(pct(coldRuns, 0.5))} ms p90=${fmt(pct(coldRuns, 0.9))} ms ` +
    `avg=${fmt(coldRuns.reduce((s, r) => s + r.ms, 0) / coldRuns.length)} ms` +
    `  平均顺带 parse ${(coldRuns.reduce((s, r) => s + r.hit, 0) / coldRuns.length).toFixed(0)} 行`,
)

// ---- 第 4 遍：回读跨度 13468 条会跨多少帧 ----
const cumulative = []
{
  let acc = 0
  for (const f of perFrame) {
    acc += f.events
    cumulative.push(acc)
  }
}
function frameOfSeq(seq) {
  // 二分：第一个累计事件数 > seq 的帧
  let lo = 0
  let hi = cumulative.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (cumulative[mid] > seq) hi = mid
    else lo = mid + 1
  }
  return lo
}
const spanFrames = []
for (let i = 0; i < 200; i++) {
  const end = Math.floor(totalEvents / 2 + Math.random() * (totalEvents / 2))
  const begin = Math.max(0, end - MAX_READBACK_SPAN)
  spanFrames.push(frameOfSeq(end) - frameOfSeq(begin) + 1)
}
spanFrames.sort((a, b) => a - b)
console.log(
  `回读跨度 ${MAX_READBACK_SPAN} 条 → 跨帧数 p50=${pct(spanFrames, 0.5)} p90=${pct(spanFrames, 0.9)} max=${spanFrames.at(-1)}`,
)

// ---- 汇总：把"每轮对话一次全量遍历"的成本和内存账放在一起 ----
const eventsPerFrame = totalEvents / frames.length
console.log('\n--- 磁盘回填方案的成本账 ---')
console.log(`按帧 LRU 覆盖 ${MAX_READBACK_SPAN} 条回读需 ~${pct(spanFrames, 0.9)} 帧`)
console.log(
  `若 LRU 存 512 帧 ≈ ${Math.round(512 * eventsPerFrame)} 条事件，解压后约 ` +
    `${fmt((512 * (totalDecompressed / frames.length)) / 1024 / 1024)} MB（未含 JS 对象）`,
)
console.log(`一次全量遍历 ${fmt(fullTraversalMs)} ms；顺序解压 ${fmt(decompressAllMs)} ms`)
// 被吞异常的聚合出口（3 处 catch 各自的码与次数；没有命中就不打）。
reportSuppressed()
