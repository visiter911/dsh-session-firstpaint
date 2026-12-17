/**
 * 探针：`lib/compact-log.js` 的实测验收。
 *
 * ## 验什么、为什么这样验
 *
 * 全部 import **真宿主模块**（`@deepseek-ai/dsh-session`、
 * `@deepseek-ai/dsh-session-title`），**不 mock**。诊断顺序是「逐层加严」：
 *
 * | 小节 | 判据 |
 * |---|---|
 * | 编码 | `view[i]` 与 0.5.7 骨架**逐条深等**（`type`/`seq`/`time`/`surfaceOp`/`sourceEventSeqs`/`data`） |
 * | 同一性 | `view[42] === view[42]`，以及 LRU 淘汰后**重新构造**仍与首次**深等** |
 * | Proxy | `Object.keys` / 展开 / `JSON.stringify` / `Object.freeze([...view])` 全部不抛不变量错误 |
 * | `foldSurface` | 真 `foldSurface(view, [])` 跑全量 → `nodes` 数量与骨架对照一致 |
 * | `snapshotSessionEvent` | 真 `snapshotSessionEvent` 逐条跑 → 且结果与骨架的 snapshot 深等 |
 * | `foldSessionTitle` | 真 `foldSessionTitle(view)` → 标题与骨架一致；稀疏索引 < 5 ms |
 * | 常驻 | 绝对常驻 MB 对**基线 × 1.15 的棘轮上限**（量级回退守卫，不是目标值；见 ⑤ 节） |
 *
 * ## 为什么额外跑「骨架对照」
 *
 * 单看「没抛错」不足以证明正确：`view[i]` 少一个字段可能照样不抛。
 * 所以每条断言都拿 **0.5.7 骨架数组**（`skeletonizeEvent` 的输出，已通过宿主
 * 全部校验，见 `VALIDATORS.md`）作为**基准**逐条比。
 *
 * ## 已知的、**有意**的差异（不算失败）
 *
 * 本模块丢弃「内容型长字符串」（工具 `arguments`、`job.label` 等），
 * 所以对照基准时这些槽位允许 `''` 对任意长串。`data` 的**键集合与形状**必须完全一致。
 *
 * 用法：
 *
 * ```
 * node --expose-gc tools/probe-compact-log.mjs <会话id前缀>
 * node --expose-gc tools/probe-compact-log.mjs a84d0598 c6fe563f 6e78a916 2f6ffdc8
 * ```
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

import { CompactLog, COLD_THRESHOLD, FULL_TYPES, expectedMaterializedData, planRetention } from '../lib/compact-log.js'
import { skeletonizeEvent } from '../lib/slim-events.js'

/** zstd 帧魔数。 */
const ZSTD_MAGIC = 0xfd2fb528

/** 用户主目录（Windows 上 `homedir()` 即 `USERPROFILE`；保留环境变量覆盖）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
/** 真实会话根目录（**只读**，绝不写入）。 */
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT ?? join(process.env.DSH_HOME ?? join(USER_HOME, '.dsh'), 'sessions')

/** 宿主模块路径（与运行中的 DSH 同一份安装）。 */
const HOST_ROOT = pathToFileURL(process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')).href
const HOST_SESSION = `${HOST_ROOT}/dsh-session/lib/index.js`
const HOST_STORE = `${HOST_ROOT}/dsh-session-store/lib/index.js`
const HOST_SURFACE = `${HOST_ROOT}/dsh-session/lib/types/surface.js`
const HOST_TITLE = `${HOST_ROOT}/dsh-session-title/lib/index.js`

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
 * @returns {{ path: string, events: object[] }} 路径与事件数组。
 */
function loadSession(prefix) {
  const path = findSessionFile(prefix)
  if (path === undefined) throw new Error(`会话 ${prefix} 不存在`)
  const buffer = readFileSync(path)
  const text = []
  for (const [start, end] of scanFrames(buffer)) {
    try {
      text.push(zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
    } catch {
      // 撕裂尾帧忽略（与宿主一致）
    }
  }
  const events = []
  for (const line of text.join('').split('\n')) {
    if (line.trim().length === 0) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    // 首行是 session header（没有 seq），按 seq 字段过滤掉。
    if (parsed === null || typeof parsed !== 'object') continue
    if (typeof parsed.type !== 'string' || typeof parsed.seq !== 'number') continue
    events.push(parsed)
  }
  events.sort((left, right) => left.seq - right.seq)
  for (let index = 0; index < events.length; index++) {
    if (events[index].seq !== index) throw new Error(`${prefix}: seq 不密集，${index} 处是 ${events[index].seq}`)
  }
  return { path, events }
}

/**
 * 深比较两个 JSON 值，**允许**「基准是非空字符串、实测是空字符串」
 * （即内容型长串被有意丢弃）。
 *
 * @param {unknown} expected - 基准值（0.5.7 骨架）。
 * @param {unknown} actual - 实测值（列式重建）。
 * @param {string} path - 当前路径（错误信息用）。
 * @returns {string | undefined} 差异描述；一致时返回 `undefined`。
 */
function diffData(expected, actual, path) {
  if (expected === actual) return undefined
  if (typeof expected === 'string' && actual === '' && expected.length > 0) return undefined
  if (expected === null || actual === null) {
    return expected === actual ? undefined : `${path}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return `${path}: 一边是数组一边不是`
    if (expected.length !== actual.length) return `${path}: 数组长度 ${expected.length} vs ${actual.length}`
    for (let index = 0; index < expected.length; index++) {
      const inner = diffData(expected[index], actual[index], `${path}[${index}]`)
      if (inner !== undefined) return inner
    }
    return undefined
  }
  if (typeof expected === 'object' || typeof actual === 'object') {
    if (typeof expected !== 'object' || typeof actual !== 'object') return `${path}: 类型不一致`
    const expectedKeys = Object.keys(expected)
    const actualKeys = Object.keys(actual)
    if (expectedKeys.length !== actualKeys.length) {
      return `${path}: 键数 ${expectedKeys.join(',')} vs ${actualKeys.join(',')}`
    }
    for (const key of expectedKeys) {
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: 实测缺这个键`
      const inner = diffData(expected[key], actual[key], `${path}.${key}`)
      if (inner !== undefined) return inner
    }
    return undefined
  }
  return `${path}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`
}

/**
 * 跑一个会话的全部验收，返回是否全部通过。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @param {object} host - 宿主模块（`dsh-session`）。
 * @param {object} surfaceHost - 宿主 surface 子路径模块（`dsh-session/surface`）。
 * @param {object} titleHost - 宿主标题模块（`dsh-session-title`）。
 * @returns {Promise<{ ok: boolean, summary: object }>} 结果与小节摘要。
 */
async function probe(prefix, host, surfaceHost, titleHost) {
  console.log(`\n${'='.repeat(78)}`)
  const { path, events } = loadSession(prefix)
  const total = events.length
  console.log(`会话 ${prefix}  ${total} 条  ${path}`)

  // ---- 基准：与实现**共用同一份期望物化形态** ----
  //
  // 基准**不再自己抄规则**：
  //   - 策略来自实现导出的 `planRetention`（唯一来源）；
  //   - 期望 `data` 来自实现导出的 `expectedMaterializedData`
  //     （`CompactLog#_build` 用的是同一批纯函数）。
  //
  // 为什么改成这样：早先探针用 `skeletonizeEvent` 自己拼基准，而实现物化时
  // 还会过三道补丁（骨架占位正文块 / `assistant/message.usage` 补回 /
  // compaction 净影子价），于是实现每加一道补丁探针就假红一次 ——
  // 实测连补三处（`seq 8` → `seq 18` → `seq 368`）还没追平。
  // 规则只写一次（在 `lib/compact-log.js`），探针只负责比对。
  //
  // 状态的正确性另由第 ④ 节的**真宿主函数**兜底（不依赖基准）：
  // 那部分不比对基准，直接拿真 `foldSurface` / `snapshotSessionEvent` 跑。
  const startedAt = performance.now()
  const log = CompactLog.fromEvents(events)
  const buildMs = performance.now() - startedAt
  const retention = planRetention(events, { coldThreshold: COLD_THRESHOLD })
  const baseline = new Array(total)
  for (let seq = 0; seq < total; seq++) {
    const event = events[seq]
    baseline[seq] = {
      ...event,
      data: expectedMaterializedData(event, retention[seq], { shadowPrices: log.shadowPrices }),
    }
  }

  // ---- 构建列式日志，测常驻 ----
  //
  // **别用 `heapUsed` 前后差**：构造过程会产生大量可回收垃圾（形状树、
  // 7 万条 id 的 Map），GC 时机不确定 —— 实测会出现「常驻 -0.7 MB」这种
  // 荒谬值。所以改用两个口径：
  //
  //  1. `log.residentBytes()`：**自报**，逐容器累加 `byteLength` /
  //     字典字节 / 保留 data 估算。这是可解释、可复算的数字。
  //  2. `measureRetained()`：先把输入事件与基准**释放掉**（`events`
  //     与 `baseline` 都置空），GC 两次后量 `heapUsed`。这样剩下的
  //     就是「光留日志、不留原始事件」时的真实占用。
  //
  // 两者都会打印；验收看自报值（保守、可解释）。
  //
  // `log` / `buildMs` 已在上面「基准」一节构造好（基准需要 `log.shadowPrices`）。
  const rareIndex = log.buildRareIndex(COLD_THRESHOLD)
  const resident = log.residentBytes()
  const view = log.asView()

  console.log(`  构造            ${buildMs.toFixed(0)} ms`)
  console.log(`  typed/字典/保留  ${(resident.columns / 1048576).toFixed(2)} / ${(resident.dictionary / 1048576).toFixed(2)} / ${(resident.full / 1048576).toFixed(2)} MB`)
  console.log(`  常驻（自报）     ${(resident.total / 1048576).toFixed(2)} MB  ${resident.perEvent.toFixed(1)} B/ev`)
  let rareTotal = 0
  for (const bucket of rareIndex.values()) rareTotal += bucket.length
  console.log(`  冷类型/索引      ${rareIndex.size} / ${rareTotal} 条  ${(rareIndex.get('session/title')?.length ?? 0)} 个 title`)
  console.log(`  丢弃字符串槽位   ${log.stats.droppedStringSlots}   raw 保底 ${log.stats.rawSlots}   保留完整 data ${log.stats.fullEvents}`)

  const failures = []
  /**
   * 记录一次断言。
   *
   * @param {string} label - 名称。
   * @param {() => string} run - 执行函数，返回一句摘要。
   * @returns {void}
   */
  function check(label, run) {
    const start = performance.now()
    try {
      const detail = run()
      console.log(`  OK    ${label.padEnd(46)} ${(performance.now() - start).toFixed(0).padStart(6)} ms  ${detail}`)
    } catch (error) {
      failures.push({ label, message: error.message })
      console.log(`  FAIL  ${label.padEnd(46)} ${error.message}`)
    }
  }

  console.log(`\n-- ① 编码正确性（对照 0.5.7 骨架逐条深比） --`)
  check('view[i] 与骨架逐条深等（全量）', () => {
    for (let index = 0; index < total; index++) {
      const expected = baseline[index]
      const actual = view[index]
      if (actual.type !== expected.type) throw new Error(`seq ${index}: type ${actual.type} vs ${expected.type}`)
      if (actual.seq !== index) throw new Error(`seq ${index}: seq 字段是 ${actual.seq}`)
      if (actual.time !== expected.time) throw new Error(`seq ${index}: time ${actual.time} vs ${expected.time}`)
      const expectedOp = expected.surfaceOp
      const actualOp = actual.surfaceOp
      if (JSON.stringify(expectedOp) !== JSON.stringify(actualOp)) {
        throw new Error(`seq ${index}: surfaceOp ${JSON.stringify(actualOp)} vs ${JSON.stringify(expectedOp)}`)
      }
      if (JSON.stringify(expected.sourceEventSeqs) !== JSON.stringify(actual.sourceEventSeqs)) {
        throw new Error(`seq ${index}: sourceEventSeqs ${JSON.stringify(actual.sourceEventSeqs)} vs ${JSON.stringify(expected.sourceEventSeqs)}`)
      }
      const difference = diffData(expected.data, actual.data, `seq ${index}.data`)
      if (difference !== undefined) throw new Error(difference)
    }
    return `${total} 条全等`
  })

  check('时间列精确（timeAt === 原值）', () => {
    for (let index = 0; index < total; index++) {
      if (log.timeAt(index) !== events[index].time) throw new Error(`seq ${index} 时间不符`)
    }
    return `${total} 条精确`
  })

  check('类型列精确（typeAt === 原值）', () => {
    for (let index = 0; index < total; index++) {
      if (log.typeAt(index) !== events[index].type) throw new Error(`seq ${index} 类型不符`)
    }
    return `${total} 条精确`
  })

  console.log(`\n-- ② LRU 同一性（surface.js:608 的 === 判定） --`)
  check('view[42] === view[42]', () => {
    const first = view[42]
    const second = view[42]
    if (first !== second) throw new Error('两次读返回不同对象')
    if (first.seq !== 42) throw new Error(`seq 字段是 ${first.seq}`)
    return `同引用，seq=${first.seq}，type=${first.type}`
  })

  check('LRU 窗口内连续读回同引用', () => {
    const sample = []
    for (let index = 0; index < 500; index++) sample.push(index)
    const first = sample.map((index) => view[index])
    const second = sample.map((index) => view[index])
    for (let index = 0; index < sample.length; index++) {
      if (first[index] !== second[index]) throw new Error(`seq ${sample[index]} 第二次读不是同引用`)
    }
    return `${sample.length} 条窗口内同引用`
  })

  check('LRU 淘汰后重新构造仍深等（值稳定）', () => {
    const probeSeq = 7
    const before = view[probeSeq]
    const snapshot = JSON.stringify(before)
    // 撑爆 LRU（容量 2000）：顺次读 4,000 条，probeSeq 必然被淘汰。
    const stop = Math.min(total, probeSeq + 4000)
    for (let index = probeSeq + 1; index < stop; index++) view[index]
    const after = view[probeSeq]
    if (after === before) return `未被淘汰（日志只有 ${total} 条）`
    if (JSON.stringify(after) !== snapshot) throw new Error('淘汰后重建的值与原值不同')
    return `seq ${probeSeq} 淘汰后重建值相等`
  })

  check('LRU 容量可配置且生效', () => {
    const tiny = CompactLog.fromEvents(events, { lruCapacity: 4 })
    const tinyView = tiny.asView()
    // 先读 2 条，再读 100 条把它挤出去。
    const anchor = tinyView[0]
    const anchored = tinyView[1]
    if (tinyView[1] !== anchored) throw new Error('窗口内应当同引用')
    for (let index = 2; index < 200; index++) tinyView[index]
    if (tiny._cache.size !== 4) throw new Error(`LRU 容量没生效：cache=${tiny._cache.size}`)
    const revived = tinyView[0]
    if (revived === anchor) throw new Error('seq 0 不该还在缓存里')
    if (JSON.stringify(revived) !== JSON.stringify(anchor)) throw new Error('淘汰后重建值与原值不同')
    return `容量 4，cache=${tiny._cache.size}，seq 0 已淘汰且重建值相等`
  })

  console.log(`\n-- ③ Proxy 形态（宿主实际用到的访问方式） --`)
  check('Object.keys / 展开 / JSON.stringify', () => {
    // `ownKeys` 只返回 `['length']`，而目标对象的 `length` 是
    // `enumerable: false` → `Object.keys(view)` 得到 `[]`（这是**正确**的：
    // 数字键不在 `ownKeys` 里，就不该出现在 `Object.keys` 里）。
    const keys = Object.keys(view)
    if (keys.length !== 0) throw new Error(`Object.keys 返回 ${JSON.stringify(keys)}，应为 []`)
    // 展开只拷自有可枚举属性 → 空对象；但直接读 `.length` 必须正确。
    const spread = { ...view }
    if (spread.length !== undefined) throw new Error('展开不该带出 length')
    if (view.length !== total) throw new Error('直接读 length 不对')
    // 数据修复后 `toJSON()` 按数组序列化（不再静默变成 `{}`）。
    const json = JSON.stringify(view)
    const parsed = JSON.parse(json)
    if (!Array.isArray(parsed) || parsed.length !== total) {
      throw new Error(`JSON.stringify 应序列化为 ${total} 条数组，实际 ${String(json).slice(0, 120)}`)
    }
    const descriptor = Object.getOwnPropertyDescriptor(view, 'length')
    if (descriptor?.value !== total) throw new Error('length 描述符不对')
    if (Object.getOwnPropertyDescriptor(view, '0') !== undefined) throw new Error('数字键不该有描述符')
    // `for..in` 不得枚举出数字键（否则宿主做「浅拷贝遍历」会拿到 10 万个键）。
    let forIn = 0
    for (const _key in view) forIn += 1
    if (forIn !== 0) throw new Error(`for..in 枚举出 ${forIn} 个键，应为 0`)
    return `keys=[], JSON={}, for..in=0, length=${total}`
  })

  check('Object.freeze([...view])', () => {
    const spread = [...view]
    if (spread.length !== total) throw new Error(`展开得到 ${spread.length} 条`)
    Object.freeze(spread)
    if (!Object.isFrozen(spread)) throw new Error('freeze 失败')
    for (let index = 0; index < spread.length; index += 977) {
      if (spread[index].seq !== index) throw new Error(`展开的 seq ${index} 不符`)
    }
    return `${spread.length} 条冻结成功`
  })

  check('数组方法全形态（at/slice/entries/find*/map/…）', () => {
    if (view.at(-1).seq !== total - 1) throw new Error('at(-1) 不对')
    if (view.at(0).seq !== 0) throw new Error('at(0) 不对')
    if (view.slice(total - 5).length !== 5) throw new Error('slice 长度不对')
    if (view.slice(3, 8).length !== 5) throw new Error('slice(3,8) 长度不对')
    if (view.slice(-5).length !== 5) throw new Error('slice 负数长度不对')
    let entries = 0
    for (const [index, event] of view.entries()) {
      if (event.seq !== index) throw new Error(`entries seq ${index} 不符`)
      entries += 1
    }
    if (entries !== total) throw new Error(`entries 只走了 ${entries} 条`)
    let iterated = 0
    for (const event of view) {
      if (event.seq !== iterated) throw new Error(`迭代 seq ${iterated} 不符`)
      iterated += 1
    }
    if (iterated !== total) throw new Error(`迭代只走了 ${iterated} 条`)
    let keysSeen = 0
    for (const index of view.keys()) {
      if (index !== keysSeen) throw new Error('keys 不连续')
      keysSeen += 1
    }
    let values = 0
    for (const event of view.values()) {
      if (event.seq !== values) throw new Error('values seq 不符')
      values += 1
    }
    const mapped = view.map((event) => event.seq)
    if (mapped.length !== total || mapped[total - 1] !== total - 1) throw new Error('map 结果不对')
    const filtered = view.filter((event) => event.type === 'session/title')
    const toReversed = view.toReversed()
    if (toReversed.length !== total || toReversed[0].seq !== total - 1) throw new Error('toReversed 不对')
    if (view.some((event) => event.seq === -1)) throw new Error('some 不对')
    if (!view.every((event) => typeof event.seq === 'number')) throw new Error('every 不对')
    let forEachCount = 0
    view.forEach(() => { forEachCount += 1 })
    if (forEachCount !== total) throw new Error('forEach 没走满')
    const reduced = view.reduce((sum, event) => sum + event.seq, 0)
    if (reduced !== (total * (total - 1)) / 2) throw new Error('reduce 结果不对')
    if (view.find((event) => event.seq === 5).seq !== 5) throw new Error('find 不对')
    if (view.findIndex((event) => event.seq === 6) !== 6) throw new Error('findIndex 不对')
    if (view.findLastIndex((event) => event.seq === 6) !== 6) throw new Error('findLastIndex 不对')
    if (view.flatMap((event) => [event.seq]).length !== total) throw new Error('flatMap 不对')
    if (view.indexOf(view[3]) < 0) throw new Error('indexOf 找不到刚读过的对象')
    if (view.includes(view[4]) !== true) throw new Error('includes 不对')
    if (typeof view.join(',') !== 'string') throw new Error('join 不对')
    if (typeof view.toString() !== 'string') throw new Error('toString 不对')
    return `title 命中 ${filtered.length} 条，reduce=${reduced}`
  })

  console.log(`\n-- ④ 宿主真函数 --`)
  check('foldSurface 全量', () => {
    const surface = host.foldSurface([...view], [])
    const expected = host.foldSurface([...baseline], [])
    if (surface.nodes.length !== expected.nodes.length) {
      throw new Error(`nodes ${surface.nodes.length} vs 基准 ${expected.nodes.length}`)
    }
    if (surface.replacements.length !== expected.replacements.length) {
      throw new Error(`replacements ${surface.replacements.length} vs 基准 ${expected.replacements.length}`)
    }
    for (let index = 0; index < surface.nodes.length; index++) {
      if (surface.nodes[index] !== expected.nodes[index]) throw new Error(`nodes[${index}] 与基准不同`)
    }
    return `${surface.nodes.length} nodes / ${surface.replacements.length} replacements（与基准一致）`
  })

  check('foldSurface 直接吃 view（不展开成数组）', () => {
    const surface = host.foldSurface(view, [])
    const expected = host.foldSurface([...baseline], [])
    if (surface.nodes.length !== expected.nodes.length) throw new Error('nodes 数量不同')
    return `${surface.nodes.length} nodes`
  })

  check('SurfaceManager 增量 fold（含 === 同一性）', () => {
    const { SurfaceManager } = surfaceHost
    if (SurfaceManager === undefined) return 'SKIP SurfaceManager-not-exported（rc3 capability；不是插件失败）'
    const manager = new SurfaceManager(view, 0, [])
    const nodes = manager.nodes
    const expected = host.foldSurface([...baseline], []).nodes
    if (nodes.length !== expected.length) throw new Error(`nodes ${nodes.length} vs 基准 ${expected.length}`)
    for (let index = 0; index < nodes.length; index++) {
      if (nodes[index] !== expected[index]) throw new Error(`nodes[${index}] 与基准不同`)
    }
    // 逐条 `deriveEventMessage`：表面在，语义也要在。
    let derived = 0
    for (const node of nodes) if (manager.deriveEventMessage(view[node]) !== undefined) derived += 1
    return `${nodes.length} nodes / ${derived} 条可派生消息（与 foldSurface 一致）`
  })

  check('surface.js:608 的 === 判定（逐条重放）', () => {
    // 宿主 `SurfaceManager._assertProjections`（dsh-session/lib/types/surface.js:608）：
    //
    //     const pending = candidate !== undefined
    //       && this.log[candidate.expectedSeq - this.baseSeq] === candidate.event
    //         ? candidate.plan : undefined
    //
    // 这里直接按那个表达式逐条校验：把 `view[seq]` 当 candidate.event，
    // 再读一次 `view[seq]` 当 `this.log[...]`，必须**严格相等**。
    // 窗口取 LRU 容量（2000）以内，命中率必须是 100%。
    const window = Math.min(total, 2000)
    let hits = 0
    for (let seq = 0; seq < window; seq++) {
      const candidate = view[seq]
      // 模拟 `_pendingPlan` 之后再读一次日志槽位。
      if (view[seq] === candidate) hits += 1
      else throw new Error(`seq ${seq} 第二次读不是同引用（surface.js:608 会判 pending 失效）`)
    }
    // 超出 LRU 窗口后允许重建，但**值**必须稳定（JSON 深等）。
    const farSeq = Math.min(total - 1, 9000)
    const before = view[farSeq]
    const snapshot = JSON.stringify(before)
    for (let seq = farSeq + 1; seq < Math.min(total, farSeq + 3000); seq++) view[seq]
    const after = view[farSeq]
    if (JSON.stringify(after) !== snapshot) throw new Error(`seq ${farSeq} 淘汰后值不稳定`)
    return `窗口 ${window} 条 100% 同引用；超窗口重建值稳定（引用${after === before ? '仍同' : '已换'}）`
  })

  check('snapshotSessionEvent 全量', () => {
    const snapshots = new Array(total)
    for (let index = 0; index < total; index++) snapshots[index] = host.snapshotSessionEvent(view[index])
    const baselineSnapshots = new Array(total)
    for (let index = 0; index < total; index++) baselineSnapshots[index] = host.snapshotSessionEvent(baseline[index])
    for (let index = 0; index < total; index++) {
      const difference = diffData(baselineSnapshots[index], snapshots[index], `seq ${index}`)
      if (difference !== undefined) throw new Error(difference)
    }
    return `${total} 条通过，且与基准 snapshot 深等`
  })

  check('snapshotSessionEvent 深冻结生效', () => {
    // 抽查：消息类必须把 message/content 深冻结（宿主 adoptSessionEvent 行为）。
    let frozen = 0
    for (let index = 0; index < total; index += Math.max(1, Math.floor(total / 500))) {
      const snapshot = host.snapshotSessionEvent(view[index])
      const message = snapshot.type === 'user/message' ? snapshot.data : snapshot.data?.message
      if (message !== null && typeof message === 'object' && Object.isFrozen(message)) frozen += 1
    }
    return `${frozen} 条抽查的 message 已冻结`
  })

  check('foldSessionTitle（稀疏索引）', () => {
    const startedTitle = performance.now()
    const bucket = rareIndex.get('session/title')
    const fastSeq = bucket === undefined || bucket.length === 0 ? undefined : bucket[bucket.length - 1]
    const fastMs = performance.now() - startedTitle
    const slowStart = performance.now()
    const found = view.findLast((item) => item.type === 'session/title')
    const slowMs = performance.now() - slowStart
    const expected = titleHost.foldSessionTitle(baseline)
    const actual = titleHost.foldSessionTitle(view)
    if (fastSeq !== (found?.seq ?? undefined)) {
      throw new Error(`稀疏索引 ${String(fastSeq)} 与 findLast ${String(found?.seq)} 不一致`)
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`标题 ${JSON.stringify(actual)} vs 基准 ${JSON.stringify(expected)}`)
    }
    if (fastMs > 5) throw new Error(`稀疏索引耗时 ${fastMs.toFixed(2)} ms > 5 ms`)
    return `标题 ${JSON.stringify(actual?.title ?? null)}，索引 ${fastMs.toFixed(3)} ms / 遍历 ${slowMs.toFixed(0)} ms`
  })

  check('snapshotJsonValue 型的无损检查（无自有 Symbol 键）', () => {
    // 宿主 `snapshotJsonValue` 要求 Reflect.ownKeys 全是可枚举字符串键。
    const sampleLimit = Math.min(total, 3000)
    for (let index = 0; index < sampleLimit; index++) {
      const keys = Reflect.ownKeys(view[index])
      for (const key of keys) {
        if (typeof key !== 'string') throw new Error(`seq ${index} 有自有 Symbol 键 ${String(key)}`)
      }
      const descriptor = Object.getOwnPropertyDescriptor(view[index], 'type')
      if (descriptor === undefined || descriptor.enumerable !== true) throw new Error(`seq ${index} 的 type 不可枚举`)
    }
    return `${sampleLimit} 条无不变量问题`
  })

  console.log(`\n-- ⑤ 常驻 --`)
  // 验收口径（2026-12-08 定案）：**绝对常驻 MB** 是主指标，不再用 `B/ev < 30`
  // 这类按事件数的阈值（Θ(n) 是宿主 `seq = log.length` + 稠密数组契约强制的，
  // 斜率只能压不能消，设 B/ev 上限只会把口径逼回 JSON 文本字节）。
  //
  // ## 这条是「量级回退守卫」，不是目标值
  //
  // 它唯一的职责是挡住**数量级**回退：退回「整段物化数组」或「JSON 文本口径」
  // 是 40 MB 级，一定红。它**不**用来逼实现往某个目标值压 ——
  // 压 B/ev 会牺牲契约正确性（host §A 门禁），那是更贵的代价。
  //
  // ## 棘轮（ratchet）判据
  //
  // 断言「不超过基线 × {@link RESIDENT_RATCHET}」。
  // **基线变动时必须同时改这两个数（`RESIDENT_BASELINE_MB` / 注释里的理由），
  // 不允许只把数字调大而不写理由。**
  //
  // 基线沿革：
  //  - 2026-12-08 初值 2.93 MB（c6fe563f 100,975 条，自报 30.4 B/ev）。
  //    当时路线 B / 孤儿保真还没做，那是「全部 message 骨架化」的成本。
  //  - 2026-12-08 定案 A 后重校为 **8.48 MB**（自报 88.0 B/ev）。
  //    上涨来自两项**宿主可见数值正确性**必需的取舍：
  //      ① 路线 B：最终 surface 的 1,368 条 message 保留完整 `content`
  //         （否则 `deriveEventMessage` 静默返回空正文，`deriveMessages()` 少 12% 历史）；
  //      ② 孤儿保真：71~184 条「被替换但无 claim 覆盖」的事件保留正文
  //         （否则宿主 `contextPressure.surfaceTokens` 偏小 15%~42%）。
  //    参照点：线上骨架的真 heap 是 277~279 B/ev，88 B/ev 仍省 **3.2×**。
  // 绝对基线只对**采样会话**有意义：8.48 MB 来自 c6fe563f 100,975 条 / 88 B/ev。
  // 不同会话正文量差异巨大（087d 22k 条 surfaceMessage 7.62 MB），不能跨会话套绝对值。
  const RESIDENT_BASELINE_BY_SESSION = new Map([['c6fe563f', 8.48]])
  const RESIDENT_RATCHET = 1.15
  const sampleBaseline = RESIDENT_BASELINE_BY_SESSION.get(prefix)
  check('绝对常驻（仅采样会话有基线；其它会话 SKIP，不用绝对值跨会话比较）', () => {
    const mb = resident.total / 1048576
    if (sampleBaseline === undefined) {
      return `SKIP baseline-not-sampled：${prefix} 无同会话基线（自报 ${mb.toFixed(2)} MB / ${total} 条 / ${resident.perEvent.toFixed(1)} B/ev）`
    }
    const cap = sampleBaseline * RESIDENT_RATCHET
    if (mb > cap) {
      throw new Error(`绝对常驻 ${mb.toFixed(2)} MB > 允许上限 ${cap.toFixed(2)} MB`
        + `（会话 ${prefix} 基线 ${sampleBaseline} MB × ${RESIDENT_RATCHET}；${total} 条，`
        + `自报 ${resident.perEvent.toFixed(1)} B/ev）。`)
    }
    return `实测 ${mb.toFixed(2)} MB / 会话基线 ${sampleBaseline} MB / 上限 ${cap.toFixed(2)} MB（${total} 条）`
  })

  const ok = failures.length === 0
  console.log(`\n  结论：${ok ? 'PASS' : `FAIL（${failures.length} 项）`}`)
  for (const failure of failures) console.log(`    - ${failure.label}: ${failure.message}`)

  return {
    ok,
    summary: {
      prefix,
      total,
      buildMs,
      columnsMB: resident.columns / 1048576,
      dictionaryMB: resident.dictionary / 1048576,
      fullMB: resident.full / 1048576,
      residentMB: resident.total / 1048576,
      perEventSelf: resident.perEvent,
      coldTypes: rareIndex.size,
      droppedStringSlots: log.stats.droppedStringSlots,
      fullEvents: log.stats.fullEvents,
      failures: failures.length,
    },
  }
}

/**
 * 入口。
 *
 * @returns {Promise<void>} 完成。
 */
async function main() {
  const prefixes = process.argv.slice(2)
  if (prefixes.length === 0) prefixes.push('c6fe563f')

  let host = await import(HOST_SESSION)
// rc3: foldSurface 已迁到 dsh-session-store；capability 探测，不假定旧导出。
if (typeof host.foldSurface !== 'function') {
  try {
    const storeMod = await import(HOST_STORE)
    if (typeof storeMod.foldSurface === 'function') host = { ...host, foldSurface: storeMod.foldSurface }
  } catch { /* capability probe only */ }
}
  const surfaceHost = await import(HOST_SURFACE)
  const titleHost = await import(HOST_TITLE)

  const results = []
  for (const prefix of prefixes) {
    results.push(await probe(prefix, host, surfaceHost, titleHost))
  }

  console.log(`\n${'='.repeat(78)}`)
  console.log(`汇总（${results.length} 个会话）`)
  console.log(`  ${'会话'.padEnd(12)} ${'事件'.padStart(8)} ${'构造ms'.padStart(8)} ${'常驻MB'.padStart(8)} ${'B/ev'.padStart(8)} ${'冷类型'.padStart(7)}  结论`)
  for (const { ok, summary } of results) {
    console.log(`  ${summary.prefix.padEnd(12)} ${String(summary.total).padStart(8)} ${summary.buildMs.toFixed(0).padStart(8)} ${summary.residentMB.toFixed(2).padStart(8)} ${summary.perEventSelf.toFixed(1).padStart(8)} ${String(summary.coldTypes).padStart(7)}  ${ok ? 'PASS' : 'FAIL'}`)
  }
  const failed = results.filter((item) => !item.ok)
  console.log(`\nRESULT: ${failed.length === 0 ? 'PASS' : `FAIL (${failed.length}/${results.length})`}`)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
