#!/usr/bin/env node
/**
 * tools/probe-shell-sidecar.mjs — 极小骨架（packed shell）与物化旁路的 A/B/C 实测。
 *
 *     node --expose-gc tools/probe-shell-sidecar.mjs
 *     node --expose-gc tools/probe-shell-sidecar.mjs --session c6fe563f
 *     node --expose-gc tools/probe-shell-sidecar.mjs --json
 *
 * 退出码 0 = 全部断言通过；1 = 任一断言失败（明细见输出）。
 *
 * ## 测什么
 *
 * - **A**：骨架本体（packed 列）的字节总量 / B per ev / 逐列构成；
 *        物化集合（surface 节点 / 引用闭包 / replace 对 / 尾部 / 构造期类型）的
 *        实际条数与正文字节；
 *        骨架事件的 JSON 序列化里**没有长度 > 64 的字符串**（验收断言）。
 * - **B**：换装容器后的真实堆（对比「完整事件全驻留」），以及容器构造耗时。
 * - **C**：正确性 —— `surface.nodes` 条数与内容、`deriveMessages` 的 sha、
 *        `snapshotSessionEvent` 对物化集合的通过率、fail-closed（删行后必抛
 *        `SHELL-DATA-UNMATERIALIZED`）。
 *
 * ## 口径（必须带口径引用数字）
 *
 * - 骨架字节 = `ShellSidecar.residentBytes()`（typed array byteLength + 稀疏旁路粗估），
 *   与 `windowed-log.js` 的 `WINDOW apply skeleton=…B/ev`（JSON 求和）**不是同一口径**，
 *   两者都报，禁止混比。
 * - 正文字节 = `payloadBytes()`（`JSON.stringify` 求和 + 对象头），单独一列。
 * - 堆 = `heapUsed`，gc 后取值。
 *
 * ## 数据
 *
 * 默认取 `~/.dsh/sessions/**` 下最大的 `session.v4.jsonl.zstd`（可 `--session` 前缀匹配）。
 * 事件用宿主 `Session.create` 真正建一遍（不 mock），surface / deriveMessages 都走宿主实现。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'

import { scanZstdFrames } from '../lib/range-reader.js'
import { createHybridContainer } from '../lib/compact-container.js'
import {
  CONSTRUCT_TYPES,
  SHELL_DATA_UNMATERIALIZED,
  ShellSidecar,
  materializedSetOf,
} from '../lib/packed-shell.js'
import { isSkeletonEvent } from '../lib/slim-events.js'

const MB = 1024 * 1024
const argv = process.argv.slice(2)
const WANT_JSON = argv.includes('--json')

/** 取 `--name value`。 */
function argValue(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index !== -1 && argv[index + 1] !== undefined) return argv[index + 1]
  const hitting = argv.find(item => item.startsWith(`--${name}=`))
  if (hitting !== undefined) return hitting.slice(name.length + 3)
  return fallback
}

/** 解析宿主管包目录。 */
function hostModulesDir() {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}

const HOST_MODULES = hostModulesDir()

/** 导入宿主管包。 */
function importHost(relative) {
  return import(pathToFileURL(join(HOST_MODULES, relative)).href)
}

const say = text => console.log(text ?? '')
const mb = bytes => `${(bytes / MB).toFixed(2)} MB`
const fixed = (value, digits = 1) => Number(value).toFixed(digits)

/** gc（--expose-gc 不可用时退化为 no-op，但判定会标注）。 */
function collect() {
  if (typeof globalThis.gc === 'function') globalThis.gc()
}

/** gc 后取堆。 */
function settledHeap() {
  for (let round = 0; round < 4; round += 1) collect()
  return process.memoryUsage().heapUsed
}

// ==================== 会话读取 ====================

/** 列出会话日志（按体积降序）。 */
function findSessionLogs(root) {
  const out = []
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const dir = join(root, workspace.name)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = join(dir, entry.name, 'session.v4.jsonl.zstd')
      try {
        const stat = statSync(path)
        if (stat.isFile() && stat.size > 0) out.push({ id: entry.name, path, size: stat.size })
      } catch {
        // 没有该会话。
      }
    }
  }
  return out.sort((left, right) => right.size - left.size)
}

/** 解码整份会话到事件数组。 */
function decodeSession(path) {
  const buffer = readFileSync(path)
  const frames = scanZstdFrames(buffer)
  const events = []
  let jsonBytes = 0
  for (const frame of frames) {
    let text
    try {
      text = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')
    } catch {
      continue
    }
    let cursor = 0
    while (cursor < text.length) {
      let newline = text.indexOf('\n', cursor)
      if (newline === -1) newline = text.length
      if (newline > cursor) {
        const line = text.slice(cursor, newline)
        cursor = newline + 1
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (parsed === null || typeof parsed !== 'object' || parsed.seq === undefined) continue
        jsonBytes += Buffer.byteLength(line, 'utf8')
        events.push(parsed)
        continue
      }
      cursor = newline + 1
    }
  }
  return { events, jsonBytes, frames: frames.length, fileBytes: buffer.length }
}

// ==================== 测量 ====================

/** sha256（前 16 位，够对拍）。 */
function sha(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16)
}

/** JSON 求和。 */
function jsonBytesOf(event) {
  try {
    return Buffer.byteLength(JSON.stringify(event), 'utf8')
  } catch {
    return 0
  }
}

/**
 * 找出 JSON 序列化里长度 > 64 的字符串（返回样本）。
 *
 * ## 为什么排除 `callId` / `toolCallId`
 *
 * 前缀零驻留后，`tool/result` 的骨架**必须**保留真实 `callId`（宿主
 * `assertMessageEventShape` 要求 `source.callId === message.toolCallId`，缺了整条不可用）。
 * 真实 callId 形如 `call_00_tyigbuyd28nhjj753st8aj7m…`（>64 字符），它是**协议字段**、
 * 不是「被骨架化漏下来的正文载荷」，所以这里只看「除 callId 外的长字符串」。
 */
function longStringsOf(value, out = [], depth = 0, key = '') {
  if (out.length >= 5 || depth > 8) return out
  if (typeof value === 'string') {
    if (value.length > 64 && key !== 'callId' && key !== 'toolCallId') out.push(value.slice(0, 80))
    return out
  }
  if (value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) longStringsOf(item, out, depth + 1, key)
    return out
  }
  for (const childKey of Object.keys(value)) longStringsOf(value[childKey], out, depth + 1, childKey)
  return out
}

/** 主流程。 */
async function main() {
  const { Session } = await importHost('dsh-session/lib/index.js')
  const { adoptSessionEvent } = await importHost('dsh-session/lib/index.js')

  const sessionsRoot = process.env.DSH_PROBE_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')
  const candidates = findSessionLogs(sessionsRoot)
  const wanted = argValue('session', 'c6fe563f')
  const chosen = wanted === ''
    ? candidates[0]
    : (candidates.find(item => item.id.includes(wanted)) ?? candidates[0])
  if (chosen === undefined) {
    say(`未在 ${sessionsRoot} 找到会话日志`)
    process.exit(1)
  }
  say(`会话：${chosen.id}（${mb(chosen.size)} zstd）`)
  const decodeStarted = Date.now()
  const decoded = decodeSession(chosen.path)
  say(`解码：${decoded.events.length.toLocaleString('en-US')} 条 / ${Date.now() - decodeStarted} ms`)
  // 真宿主构造（不 mock）：先拿到 surface.nodes 与基线正文。
  // 宿主的 `create` 会深拷贝 seed —— 之后只认 `session.log`，解码数组立刻放掉。
  let peakHeap = 0
  let peakRss = 0
  const sampler = setInterval(() => {
    const usage = process.memoryUsage()
    if (usage.heapUsed > peakHeap) peakHeap = usage.heapUsed
    if (usage.rss > peakRss) peakRss = usage.rss
  }, 20)
  const createStarted = Date.now()
  const session = Session.create(chosen.id, decoded.events)
  const createMs = Date.now() - createStarted
  decoded.events.length = 0
  let events = session.log
  const total = events.length
  let surfaceSeqs
  try {
    surfaceSeqs = [...session.surfaceManager.nodes]
  } catch {
    // nodes 是迭代器，取一次 fold 到末尾
    surfaceSeqs = [...session.surface.nodes]
  }
  say(`session.log：${total.toLocaleString('en-US')} 条；surface.nodes：${surfaceSeqs.length} 条`)

  // ---- 边界：读面 = [boundary, total)（surface 起点），前缀 = [0, boundary) 打包 ----
  // 与 `surface-boundary` 的接线架构一致：读面整段真身（数组），前缀走 packed 列，
  // 由 `createHybridContainer` 承载 `session.log`。
  const boundary = surfaceSeqs.length > 0 ? Math.min(...surfaceSeqs) : Math.max(0, total - 300)
  const prefixEnd = Math.max(0, Math.min(boundary, total))
  const prefixEvents = events.slice(0, prefixEnd)
  say(`boundary（读面起点）：${prefixEnd}；前缀 ${prefixEnd} 条，读面 ${total - prefixEnd} 条`)
  const materialized = materializedSetOf(prefixEvents, { surfaceSeqs: [], tailStart: prefixEnd })

  // ---- 分类计数（验收 A 的「物化集合实际条数」；各类独立计数，允许重叠） ----
  const surfaceSet = new Set(surfaceSeqs)
  const surfaceCount = surfaceSeqs.length
  const tailCount = total - prefixEnd
  let constructCount = 0
  let replacePairCount = 0
  const replaceSeqs = new Set()
  for (let seq = 0; seq < prefixEnd; seq += 1) {
    const type = prefixEvents[seq]?.type
    if (typeof type === 'string' && CONSTRUCT_TYPES.has(type)) constructCount += 1
    const op = prefixEvents[seq]?.surfaceOp
    if (op !== null && typeof op === 'object' && !Array.isArray(op) && op.op === 'replace'
      && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
      replaceSeqs.add(seq)
      for (let shadowed = op.startSeq; shadowed <= op.endSeq; shadowed += 1) replaceSeqs.add(shadowed)
    }
  }
  replacePairCount = replaceSeqs.size
  // 引用闭包：物化集合里、不属于上面四类的「祖先」条数
  let closureExtra = 0
  for (const seq of materialized) {
    if (seq >= prefixEnd || surfaceSet.has(seq) || replaceSeqs.has(seq)) continue
    if (CONSTRUCT_TYPES.has(prefixEvents[seq]?.type)) continue
    closureExtra += 1
  }

  // ---- B 组基线：完整事件全驻留 ----
  collect()
  const baselineHeap = settledHeap()

  // ---- 建骨架 + 旁路（只覆盖前缀 [0, prefixEnd)） ----
  const buildStarted = Date.now()
  const sidecar = ShellSidecar.fromEvents(prefixEvents, { materialized, tailEvents: events.slice(prefixEnd) })
  const buildMs = Date.now() - buildStarted
  const coldCount = prefixEnd - materialized.size
  const packedBytes = sidecar.residentBytes()
  const packedPer = packedBytes / Math.max(1, coldCount)
  const columns = sidecar.columnBytes()
  const payload = sidecar.payloadBytes()

  // ---- JSON 断言：骨架事件的 JSON 序列化里没有 >64 的字符串 ----
  let jsonColdBytes = 0
  let jsonColdCount = 0
  let offendingStrings = 0
  const violatingSeqs = []
  for (let seq = 0; seq < prefixEnd; seq += 1) {
    if (materialized.has(seq)) continue
    let event
    try {
      event = sidecar.materialize(seq)
    } catch (error) {
      violatingSeqs.push(`${seq}:materialize:${String(error).slice(0, 60)}`)
      continue
    }
    if (event === undefined) continue
    jsonColdBytes += jsonBytesOf(event)
    jsonColdCount += 1
    const longs = longStringsOf(event)
    if (longs.length > 0) {
      offendingStrings += longs.length
      if (violatingSeqs.length < 8) violatingSeqs.push(`${seq}:${longs[0].slice(0, 40)}`)
    }
  }
  const jsonPer = jsonColdBytes / Math.max(1, jsonColdCount)

  // ---- 对照：同集合上的「逐条对象壳」（lib/shell-sidecar.js 的 prefixShell） ----
  // 只量 JSON 口径（对象壳的常驻一定 ≥ JSON 量级，且构建会额外吃堆）。
  let objectShellPer = 0
  let objectShellNote = 'n/a'
  try {
    const { prefixShell } = await import('../lib/shell-sidecar.js')
    let objectBytes = 0
    let objectCount = 0
    let objectLongs = 0
    for (let seq = 0; seq < prefixEnd; seq += 1) {
      if (materialized.has(seq)) continue
      const shell = prefixShell(prefixEvents[seq])
      objectBytes += jsonBytesOf(shell)
      objectCount += 1
      if (longStringsOf(shell).length > 0) objectLongs += 1
    }
    objectShellPer = objectBytes / Math.max(1, objectCount)
    objectShellNote = `JSON ${fixed(objectShellPer)} B/ev，总 ${mb(objectBytes)}，长字符串违规 ${objectLongs} 条`
  } catch (error) {
    objectShellNote = `不可用：${String(error?.message ?? error).slice(0, 100)}`
  }

  // ---- 换装容器：session.log → 混合容器 ----
  /** 探针的「盘」：前缀真身按需读（真实接线由 `windowed-log` 注入 `rangeRead`）。 */
  const onDemandGet = (seq) => prefixEvents[seq]
  const tailEvents = events.slice(prefixEnd)
  const state = { target: null }
  const container = createHybridContainer({
    store: sidecar,
    prefixEnd,
    keepEvents: new Map(),
    tailEvents,
    state,
    markPrefix: (seq, event) => (sidecar.isPayload(seq) ? event : event),
    // 前缀真身**零驻留**：`materialize` 抛 `SHELL-NEEDS-FETCH`，这里注入按需读取
    //（探针的“盘”就是 `prefixEvents` 的副本；真实接线由 `windowed-log` 注入 rangeRead）。
    fetch: (seq) => onDemandGet(seq),
  })
  let readSurfaceBytes = 0
  for (let seq = prefixEnd; seq < total; seq += 1) readSurfaceBytes += jsonBytesOf(events[seq])
  const containerLength = container.length
  const baselineMessages = session.deriveMessages()
  const beforeSwap = {
    nodes: [...session.surfaceManager.nodes],
    messagesSha: sha(baselineMessages),
    messagesCount: baselineMessages.length,
  }
  session.log = container
  session.surfaceManager.log = container
  session.eventsSnapshot = undefined
  // 丢掉完整事件池（模拟真实窗口化：只留骨架 + 旁路；行里只留住物化集合的引用）
  events = undefined
  collect()
  const shellHeap = settledHeap()
  clearInterval(sampler)
  {
    const usage = process.memoryUsage()
    if (usage.heapUsed > peakHeap) peakHeap = usage.heapUsed
    if (usage.rss > peakRss) peakRss = usage.rss
  }

  // ---- 换装后正确性 ----
  // 清掉宿主派生缓存，强制从**容器**重新 derive（否则比较的是换装前的缓存）。
  session.derived = []
  session.derivedNodes = 0
  session.derivedGeneration = -1
  const afterSwap = {
    nodes: [...session.surfaceManager.nodes],
    messages: session.deriveMessages(),
  }
  const messagesSha = sha(afterSwap.messages)
  const nodesEqual = sha(beforeSwap.nodes) === sha(afterSwap.nodes)
  const deriveEqual = beforeSwap.messagesSha === messagesSha

  // ---- snapshotSessionEvent 对物化集合 ----
  let adoptPassed = 0
  let adoptChecked = 0
  const adoptFailures = new Map()
  for (const seq of materialized) {
    let event
    try {
      event = container[seq]
    } catch (error) {
      adoptChecked += 1
      adoptFailures.set(`materialize: ${String(error?.message ?? error).slice(0, 80)}`, 1)
      continue
    }
    try {
      adoptSessionEvent(structuredClone(event))
      adoptPassed += 1
    } catch (error) {
      const type = event?.type ?? '?'
      const key = `${type}: ${String(error?.message ?? error).slice(0, 80)}`
      adoptFailures.set(key, (adoptFailures.get(key) ?? 0) + 1)
    }
    adoptChecked += 1
  }

  // ---- fail-closed：前缀真身**按需读拿不到**时必须显式失败（不返回骨架冒充）----
  let failClosed = 'not-run'
  let failClosedCode
  const victim = [...sidecar.payloadSeqs].find(seq => seq < prefixEnd)
  if (victim !== undefined) {
    try {
      // 读盘给不出事件 → `materializeFrom` 必须 fail-closed（`SHELL-DATA-UNMATERIALIZED`）
      sidecar.materializeFrom(victim, () => undefined)
      failClosed = 'NO-THROW'
    } catch (error) {
      failClosedCode = error?.code
      failClosed = error?.code === SHELL_DATA_UNMATERIALIZED ? 'THROW' : 'WRONG-CODE'
    }
  }

  // ---- 骨架事件对宿主 envelope 的抽检（冷区样本） ----
  let envelopeChecked = 0
  const envelopeFailures = new Map()
  for (let seq = 0; seq < prefixEnd && envelopeChecked < 2000; seq += 1) {
    if (materialized.has(seq)) continue
    const event = sidecar.materialize(seq)
    envelopeChecked += 1
    for (const key of ['type', 'seq', 'time', 'data']) {
      if (event?.[key] === undefined) {
        const type = event?.type ?? '?'
        envelopeFailures.set(`${type}: missing ${key}`, 1)
      }
    }
  }
  const skeletonMarked = container[0] === undefined ? 'n/a' : String(isSkeletonEvent(container[0]))

  // ==================== 输出 ====================
  const lines = []
  lines.push('============================================================')
  lines.push('A. 骨架本体（packed 列）+ 物化集合（正文旁路）')
  lines.push('============================================================')
  lines.push(`   总事件           ${total.toLocaleString('en-US')}`)
  lines.push(`   物化集合条数     ${materialized.size.toLocaleString('en-US')}`)
  lines.push(`     surface 节点   ${surfaceCount.toLocaleString('en-US')}`)
  lines.push(`     引用闭包额外   ${closureExtra.toLocaleString('en-US')}`)
  lines.push(`     replace 对     ${replacePairCount.toLocaleString('en-US')}`)
  lines.push(`     构造期类型     ${constructCount.toLocaleString('en-US')}`)
  lines.push(`     读面(真身)     ${tailCount.toLocaleString('en-US')}`)
  lines.push(`   前缀冷区（骨架）  ${coldCount.toLocaleString('en-US')}`)
  lines.push('')
  lines.push(`   骨架字节（packed）${mb(packedBytes)}  = ${fixed(packedPer)} B/ev（前缀冷区 ${coldCount} 条）`)
  lines.push(`     10 万条换算     ${mb(packedPer * 100_000)}`)
  lines.push('   逐列：')
  for (const [key, bytes] of Object.entries(columns)) {
    if (bytes === 0) continue
    lines.push(`     ${key.padEnd(16)} ${String(bytes).padStart(10)} B  ${fixed(bytes / Math.max(1, coldCount), 2)} B/ev`)
  }
  lines.push('')
  lines.push(`   正文旁路（物化集合）${mb(payload.bytes)}（${payload.rows} 行）`)
  lines.push(`   读面真身字节    ${mb(readSurfaceBytes)}（${tailCount} 条）`)
  lines.push(`   容器 length     ${containerLength}（应 = ${total}）`)
  lines.push(`   骨架事件 JSON 口径  ${fixed(jsonPer)} B/ev（对照：0.5.7 骨架 551 B/ev）`)
  lines.push(`   对照·逐条对象壳     ${objectShellNote}`)
  lines.push(`   JSON 里长度 >64 的字符串：${offendingStrings === 0 ? '0 个 ✓' : `${offendingStrings} 个 ✗`}`)
  if (violatingSeqs.length > 0) lines.push(`     样本：${violatingSeqs.join(' | ')}`)
  lines.push('')
  lines.push('============================================================')
  lines.push('B. 成本（真 heap，gc 后）')
  lines.push('============================================================')
  lines.push(`   完整事件全驻留    ${mb(baselineHeap)}`)
  lines.push(`   peakHeap / peakRss ${mb(peakHeap)} / ${mb(peakRss)}`)
  lines.push(`   Session.create    ${createMs} ms`)
  lines.push(`   换装后（骨架+旁路）${mb(shellHeap)}`)
  lines.push(`   降幅              ${mb(baselineHeap - shellHeap)}（${fixed((baselineHeap - shellHeap) / baselineHeap * 100, 1)}%）`)
  lines.push(`   骨架构造耗时      ${buildMs} ms`)
  lines.push('')
  lines.push('============================================================')
  lines.push('C. 正确性')
  lines.push('============================================================')
  lines.push(`   surface.nodes     ${afterSwap.nodes.length} 条，内容一致：${nodesEqual ? '✓' : '✗'}`)
  lines.push(`   deriveMessages    ${afterSwap.messages.length} 条，sha 一致：${deriveEqual ? '✓' : '✗'}（${beforeSwap.messagesSha} → ${messagesSha}）`)
  lines.push(`   adoptSessionEvent ${adoptPassed}/${adoptChecked} 通过（物化集合）`)
  for (const [key, count] of adoptFailures) lines.push(`     × ${key}（×${count}）`)
  lines.push(`   fail-closed       ${failClosed}${failClosedCode === undefined ? '' : `（code=${failClosedCode}）`}`)
  lines.push(`   骨架 envelope 抽检 ${envelopeChecked} 条，缺失字段：${envelopeFailures.size === 0 ? '0 ✓' : `${envelopeFailures.size} ✗`}`)
  lines.push(`   第 0 条已打骨架标记：${skeletonMarked}`)

  say('')
  say(lines.join('\n'))

  const summary = {
    session: chosen.id,
    total,
    materialized: {
      total: materialized.size,
      surface: surfaceCount,
      closure: closureExtra,
      replacePairs: replacePairCount,
      construct: constructCount,
      tail: tailCount,
    },
    skeleton: { bytes: packedBytes, per: packedPer, columns, hundredK: packedPer * 100_000 },
    payload: { bytes: payload.bytes, rows: payload.rows },
    jsonPer,
    longStrings: offendingStrings,
    heap: { baseline: baselineHeap, shell: shellHeap, saved: baselineHeap - shellHeap },
    buildMs,
    correct: { nodesEqual, deriveEqual, adoptPassed, adoptChecked, failClosed, failClosedCode },
  }
  if (WANT_JSON) {
    say('---- JSON ----')
    say(JSON.stringify(summary, null, 2))
  }

  const failed = []
  if (!nodesEqual) failed.push('surface.nodes 内容不一致')
  if (!deriveEqual) failed.push('deriveMessages sha 不一致')
  if (offendingStrings > 0) failed.push(`骨架 JSON 里有 ${offendingStrings} 个 >64 字符串`)
  if (failClosed !== 'THROW') failed.push(`fail-closed 断言失败：${failClosed}`)
  if (adoptPassed !== adoptChecked) failed.push(`adoptSessionEvent 失败 ${adoptChecked - adoptPassed} 条`)
  if (envelopeFailures.size > 0) failed.push('骨架 envelope 缺字段')
  if (failClosed !== 'THROW') failed.push(`fail-closed 断言失败：${failClosed}`)
  say('')
  if (failed.length === 0) {
    say('全部断言通过，exit 0')
    process.exit(0)
  }
  for (const reason of failed) say(`   × ${reason}`)
  process.exit(1)
}

await main()
