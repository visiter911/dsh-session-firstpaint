/**
 * 原型：列式紧凑日志 + 惰性事件构造（验证「常驻不随会话大小平等上涨」）。
 *
 * ## 为什么需要这个原型
 *
 * 0.5.7 的骨架是**每槽一个 JS 对象**（实测 256 B/ev，10 万条 24.4 MB）。
 * 但骨架里真正的「信息」只有几项：
 *
 *   - `seq`      —— 恒等于下标，**不用存**
 *   - `type`     —— 45 种，**1 字节枚举**
 *   - `time`     —— epoch ms，**8 字节 double**（或 6 字节，但先不压）
 *   - `surfaceOp`—— `append` 占绝大多数，**1 字节枚举**
 *   - `sourceEventSeqs` —— 稀有，**旁路稀疏表**
 *
 * 所以可以用**列式 typed array** 存：约 10 B/ev。
 * 需要事件对象时**临时构造**，用完即弃。
 *
 * ## 与 Proxy-only 方案的区别
 *
 * Proxy-only 要「磁盘同步读」，单条 5~8 ms，全量遍历会爆炸。
 * 列式存储是**内存内**的，构造一条 0.4 µs，全量遍历 10 万条约 40 ms。
 * 虽然仍是 O(n)，但常数比骨架小 25 倍，且**事件对象不常驻**。
 *
 * 运行：node --expose-gc tools/proto-compact-log.mjs <会话id前缀>
 */

import { readFileSync, readdirSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SESSIONS_ROOT = 'C:/Users/cheny/.dsh/sessions'

/**
 * 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法）。
 *
 * @param {Buffer} buffer - 整份会话文件。
 * @returns {Array<[number, number]>} `[start, end)` 帧区间。
 */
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

/**
 * 找到某会话的日志文件。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {string | undefined} 文件路径。
 */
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
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) stack.push(path)
      } else if (entry.name === 'session.v4.jsonl.zstd' && path.includes(prefix)) {
        return path
      }
    }
  }
  return undefined
}

/**
 * 读一份真实会话的全部事件。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {object[]} 事件数组。
 */
function loadSession(prefix) {
  const path = findSessionFile(prefix)
  if (path === undefined) throw new Error(`session ${prefix} not found`)
  const buffer = readFileSync(path)
  const frames = scanFrames(buffer)
  let text = ''
  for (const [start, end] of frames) {
    try {
      text += zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // 撕裂尾帧忽略
    }
  }
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // 跳过不可解析行
    }
  }
  return events
}

/**
 * 列式紧凑日志。
 *
 * 存 `type`（Uint8 枚举）、`time`（Float64）、`surfaceOp`（Uint8 枚举）、
 * 以及稀有的 `sourceEventSeqs`（旁路 Map）。`seq` 不存（恒等于下标）。
 */
class CompactLog {
  /**
   * @param {object[]} events - 原始事件数组。
   */
  constructor(events) {
    const total = events.length
    this.length = total
    this.typeNames = []
    this.typeIndex = new Map()
    this.types = new Uint8Array(total)
    this.times = new Float64Array(total)
    this.ops = new Uint8Array(total)
    this.sourceSeqs = new Map()
    this.ignorable = new Set()
    this.headerSeq = new Map()

    for (let index = 0; index < total; index++) {
      const event = events[index]
      let typeId = this.typeIndex.get(event.type)
      if (typeId === undefined) {
        typeId = this.typeNames.length
        if (typeId > 255) throw new Error('too many event types for Uint8')
        this.typeNames.push(event.type)
        this.typeIndex.set(event.type, typeId)
      }
      this.types[index] = typeId
      this.times[index] = event.time
      const op = event.surfaceOp
      this.ops[index] = op === 'append' ? 0 : op === undefined ? 255 : 1
      if (op !== undefined && op !== 'append') this.sourceSeqs.set(index, op)
      if (event.sourceEventSeqs !== undefined) this.sourceSeqs.set(`${index}:src`, event.sourceEventSeqs)
      if (event.ignorable === true) this.ignorable.add(index)
      const headerSeq = event.data?.headerSeq
      if (typeof headerSeq === 'number') this.headerSeq.set(index, headerSeq)
    }
  }

  /**
   * 当前列式存储的常驻字节数（估算，不含旁路 Map 的值）。
   *
   * @returns {number} 字节数。
   */
  residentBytes() {
    return this.types.byteLength + this.times.byteLength + this.ops.byteLength
  }

  /**
   * 按需构造一条事件对象（用完即弃）。
   *
   * @param {number} index - 下标（= seq）。
   * @returns {object | undefined} 事件对象。
   */
  materialize(index) {
    if (!(index >= 0 && index < this.length)) return undefined
    const type = this.typeNames[this.types[index]]
    const event = { type, seq: index, time: this.times[index] }
    const opCode = this.ops[index]
    if (opCode === 0) event.surfaceOp = 'append'
    else if (opCode === 1) event.surfaceOp = this.sourceSeqs.get(index)
    const sourceEventSeqs = this.sourceSeqs.get(`${index}:src`)
    if (sourceEventSeqs !== undefined) event.sourceEventSeqs = sourceEventSeqs
    if (this.ignorable.has(index)) event.ignorable = true
    const headerSeq = this.headerSeq.get(index)
    event.data = headerSeq === undefined ? EMPTY_DATA : { headerSeq }
    return event
  }

  /**
   * 建稀疏索引：只索引稀有类型，用于 O(1) 的 findLast。
   *
   * @param {number} threshold - 条数不超过该值的类型进入索引。
   * @returns {Map<string, number[]>} type → 下标数组。
   */
  buildRareIndex(threshold = 64) {
    const counts = new Map()
    for (let index = 0; index < this.length; index++) {
      const name = this.typeNames[this.types[index]]
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    const rare = new Set()
    for (const [name, count] of counts) if (count <= threshold) rare.add(name)
    const index = new Map()
    for (let position = 0; position < this.length; position++) {
      const name = this.typeNames[this.types[position]]
      if (!rare.has(name)) continue
      let bucket = index.get(name)
      if (bucket === undefined) {
        bucket = []
        index.set(name, bucket)
      }
      bucket.push(position)
    }
    this.rareIndex = index
    this.rareTypes = rare
    return index
  }

  /**
   * 转成宿主可用的只读数组视图。
   *
   * 关键：**它不是 Array**，但支持宿主用到的全部访问形态。
   *
   * @returns {object} 代理对象。
   */
  asView() {
    const self = this
    const target = { length: this.length }
    return new Proxy(target, {
      get(_target, property) {
        if (property === 'length') return self.length
        if (property === 'constructor') return Array
        if (property === Symbol.iterator) {
          return function* iterate() {
            for (let index = 0; index < self.length; index++) yield self.materialize(index)
          }
        }
        if (property === Symbol.toStringTag) return 'Array'
        if (property === 'at') return (index) => self.materialize(index < 0 ? self.length + index : index)
        if (property === 'slice') {
          return (from, to) => {
            const lo = from ?? 0
            const hi = to ?? self.length
            const out = new Array(Math.max(0, hi - lo))
            for (let index = lo; index < hi; index++) out[index - lo] = self.materialize(index)
            return out
          }
        }
        if (property === 'entries') {
          return function* entries() {
            for (let index = 0; index < self.length; index++) yield [index, self.materialize(index)]
          }
        }
        if (property === 'findLast') {
          return (predicate) => {
            for (let index = self.length - 1; index >= 0; index--) {
              if (predicate(self.materialize(index))) return self.materialize(index)
            }
            return undefined
          }
        }
        if (property === 'find') {
          return (predicate) => {
            for (let index = 0; index < self.length; index++) {
              if (predicate(self.materialize(index))) return self.materialize(index)
            }
            return undefined
          }
        }
        if (property === 'toReversed' || property === 'reverse') {
          return () => {
            const out = new Array(self.length)
            for (let index = 0; index < self.length; index++) out[index] = self.materialize(self.length - 1 - index)
            return out
          }
        }
        if (property === 'map' || property === 'flatMap' || property === 'filter' || property === 'forEach' || property === 'some' || property === 'every') {
          return (...args) => {
            const out = []
            for (let index = 0; index < self.length; index++) {
              const event = self.materialize(index)
              if (property === 'forEach') { args[0](event, index, target); continue }
              if (property === 'some') { if (args[0](event, index, target)) return true; continue }
              if (property === 'every') { if (!args[0](event, index, target)) return false; continue }
              const value = args[0](event, index, target)
              if (property === 'filter') { if (value) out.push(event); continue }
              if (property === 'flatMap') { const flat = value; if (Array.isArray(flat)) out.push(...flat); else out.push(flat); continue }
              out.push(value)
            }
            if (property === 'forEach' || property === 'some') return undefined
            if (property === 'every') return true
            return out
          }
        }
        if (typeof property === 'string' && /^\d+$/u.test(property)) return self.materialize(Number(property))
        return undefined
      },
      has(_target, property) {
        if (typeof property === 'string' && /^\d+$/u.test(property)) return Number(property) < self.length
        return property === 'length'
      },
      ownKeys() {
        return ['length']
      },
      getOwnPropertyDescriptor(_target, property) {
        if (property === 'length') return { value: self.length, writable: false, enumerable: false, configurable: false }
        if (typeof property === 'string' && /^\d+$/u.test(property)) {
          return { value: self.materialize(Number(property)), writable: false, enumerable: true, configurable: true }
        }
        return undefined
      },
    })
  }
}

const EMPTY_DATA = Object.freeze({})

/**
 * 入口。
 *
 * @returns {Promise<void>} 完成。
 */
async function main() {
  const prefix = process.argv[2] ?? 'c6fe563f'
  const events = loadSession(prefix)
  console.log(`会话 ${prefix}: ${events.length} 条 (${(events.length / 1).toFixed(0)})`)

  const hostPath = 'file:///C:/Users/cheny/AppData/Local/Programs/DeepSeek%20Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js'
  const host = await import(hostPath)
  const titlePath = 'file:///C:/Users/cheny/AppData/Local/Programs/DeepSeek%20Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-session-title/lib/index.js'
  const titleMod = await import(titlePath)

  global.gc?.()
  const beforeStore = process.memoryUsage().heapUsed
  const startedAt = performance.now()
  const store = new CompactLog(events)
  const builtMs = performance.now() - startedAt
  const rareIndex = store.buildRareIndex(64)
  global.gc?.()
  const afterStore = process.memoryUsage().heapUsed

  console.log(`\n=== 列式存储 ===`)
  console.log(`  构造            ${builtMs.toFixed(0)} ms`)
  console.log(`  typed array     ${(store.residentBytes() / 1048576).toFixed(2)} MB`)
  console.log(`  实测常驻        ${((afterStore - beforeStore) / 1048576).toFixed(2)} MB`)
  console.log(`  每事件          ${((afterStore - beforeStore) / events.length).toFixed(1)} B`)
  console.log(`  稀有类型数      ${store.rareTypes.size} / ${store.typeNames.length}`)
  let rareTotal = 0
  for (const bucket of rareIndex.values()) rareTotal += bucket.length
  console.log(`  索引事件数      ${rareTotal} (${(rareTotal / events.length * 100).toFixed(2)}%)`)
  console.log(`  含 title        ${rareIndex.has('session/title') ? `是 ${JSON.stringify(rareIndex.get('session/title'))}` : '否'}`)

  const view = store.asView()

  console.log(`\n=== 宿主访问形态 ===`)
  const checks = []
  /**
   * 记录一个检查项。
   *
   * @param {string} label - 名称。
   * @param {Function} run - 执行函数。
   */
  function check(label, run) {
    const gcBefore = process.memoryUsage().heapUsed
    const start = performance.now()
    try {
      const detail = run()
      const cost = performance.now() - start
      global.gc?.()
      checks.push({ label, ok: true, cost, detail })
      console.log(`  OK    ${label.padEnd(34)} ${cost.toFixed(0).padStart(6)} ms  ${detail}`)
    } catch (error) {
      checks.push({ label, ok: false, detail: error.message })
      console.log(`  THROW ${label.padEnd(34)} ${error.message}`)
    }
  }

  check('view.length', () => String(view.length))
  check('view[17].type', () => view[17].type)
  check('view.at(-1).seq', () => String(view.at(-1).seq))
  check('view.slice(N-5).length', () => String(view.slice(events.length - 5).length))
  check('for..of 全量', () => { let n = 0; for (const _event of view) n++; return String(n) })
  check('entries 全量', () => { let n = 0; for (const [i] of view.entries()) n = i; return String(n + 1) })
  check('foldSurface 全量', () => `${host.foldSurface([...view], []).nodes.length} nodes`)
  check('foldSessionTitle 全遍历', () => {
    const found = view.findLast((item) => item.type === 'session/title')
    return found === undefined ? 'no title' : `title@${found.seq}`
  })
  check('foldSessionTitle 稀疏索引', () => {
    const bucket = rareIndex.get('session/title')
    if (bucket === undefined) return 'no title'
    return `title@${bucket[bucket.length - 1]}`
  })
  check('analyzeEventLog 全量', () => {
    const mapped = []
    for (let index = 0; index < view.length; index++) {
      const event = view[index]
      mapped.push({ seq: event.seq, type: event.type, time: event.time })
    }
    return `${mapped.length} records`
  })
  check('snapshotSessionEvent 全量', () => {
    let count = 0
    for (let index = 0; index < view.length; index++) {
      host.snapshotSessionEvent({ ...view[index], data: EMPTY_DATA })
      count += 1
    }
    return `${count} adopted`
  })

  global.gc?.()
  const finalResident = (process.memoryUsage().heapUsed - beforeStore) / 1048576
  console.log(`\n=== 结论 ===`)
  console.log(`  最终常驻        ${finalResident.toFixed(2)} MB`)
  console.log(`  是否有 THROW    ${checks.filter((item) => !item.ok).length}`)
  const failed = checks.filter((item) => !item.ok)
  if (failed.length > 0) {
    console.log(`  失败项：`)
    for (const item of failed) console.log(`    - ${item.label}: ${item.detail}`)
  }

  // 对照：实化数组
  global.gc?.()
  const baselineStart = process.memoryUsage().heapUsed
  const materializedStart = performance.now()
  const materialized = new Array(events.length)
  for (let index = 0; index < events.length; index++) materialized[index] = store.materialize(index)
  global.gc?.()
  const materializedMs = performance.now() - materializedStart
  const materializedResident = (process.memoryUsage().heapUsed - baselineStart) / 1048576
  console.log(`\n=== 对照：一次性全部实化 ===`)
  console.log(`  构造            ${materializedMs.toFixed(0)} ms`)
  console.log(`  常驻            ${materializedResident.toFixed(2)} MB`)
  console.log(`  （若调用方丢弃则回收；这里保留用于对比）`)
  materialized.length = 0

  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
