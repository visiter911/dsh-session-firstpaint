#!/usr/bin/env node
/**
 * tools/probe-message-id-shape.mjs — **消息 id 保真**探针（真实会话，只读）
 *
 *     node tools/probe-message-id-shape.mjs                 # 默认会话 c6fe563f
 *     node tools/probe-message-id-shape.mjs --session <id>  # 指定会话 id 前缀
 *     node tools/probe-message-id-shape.mjs --boundary 94765
 *
 * ## 为什么验这个
 *
 * 裁定 1A 之前，壳里的消息 id 是**合成的** `skeleton-<seq>`。宿主有按消息 id 做去重/幂等的
 * 路径，一旦有哪条壳化/惰性/快照路径仍在用合成 id，同一进程里「同一条消息」就会出现两个 id
 * ⇒ 去重失效 / 幂等失效 / 消息被当成新增。1A 的契约是：**壳保留真实 `message.id`**。
 *
 * ## 统计口径
 *
 * 1. 全量事件里**消息类事件**的 id 按形状分类：`UUID` / `skeleton-<seq>` / 其它；
 *    id 的取法按类型区分：
 *      - `user/message` → `data.id`（宿主：`user/message` 的 `data` 就是消息本身）
 *      - `system/developer/assistant/message`、`tool/result` → `data.message.id`
 *      - `agent/inbox/spliced` → `data.inserted[].id`（可能多条）
 * 2. **前缀 / 尾部**分开统计（尾部 = `seq >= boundary`，默认取真机 boundary `94765`）。
 * 3. **快照侧**：用真实事件建一个 packed 容器，取 `snapshotEvents()` 全量，
 *    统计其中的 `skeleton-` id 条数（期望 **0**）。
 *
 * ## 判定
 *
 *   PASS ⇔ 真实日志里 `skeleton-` 计数 = 0 且 快照里 `skeleton-` 计数 = 0
 *          且 尾部真身 id 的 UUID 占比 = 100%
 *
 * 否则 `FAIL`，并给出首个反例的 `type/seq/id`。
 *
 * ## 只读保证
 *
 * 只用 `readFileSync` 读 `session.v4.jsonl.zstd`；不写任何文件、不改会话目录。
 * 「磁盘」在本探针里就是解压出来的事件数组（`rangeRead` 从内存切片），不再回写。
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

import { scanZstdFrames } from '../lib/range-reader.js'
import { installWindowedLog } from '../lib/windowed-log.js'
import { compactRecordOfSession } from '../lib/compact-view.js'
import { isSkeletonEvent } from '../lib/slim-events.js'

// ==================== 0. 外壳 ====================

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  if (index !== -1 && argv[index + 1] !== undefined) return argv[index + 1]
  const inline = argv.find((item) => item.startsWith(`--${name}=`))
  return inline === undefined ? fallback : inline.slice(name.length + 3)
}
const say = (text) => console.log(text ?? '')
const num = (value) => Number(value).toLocaleString('en-US')
const pct = (part, total) => (total === 0 ? 'n/a' : `${((part / total) * 100).toFixed(1)}%`)
const trunc = (text, limit = 120) => {
  const value = String(text)
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

// ==================== 1. 定位并解压真实会话（只读） ====================

/** id 形状判据。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
/** 1A 之前的合成 id。 */
const SKELETON_RE = /^skeleton-\d+$/u

/** 消息类事件：id 在 `data.id` / `data.message.id` / `data.inserted[].id`。 */
const MESSAGE_ID_TYPES = [
  'user/message',
  'system/message',
  'developer/message',
  'assistant/message',
  'tool/result',
  'agent/inbox/spliced',
]

/**
 * 取一个事件里的全部消息 id（按类型取正确位置）。
 * @param {object} event - 会话事件。
 * @returns {string[]} id 列表（可能为空；`agent/inbox/spliced` 有多条）。
 */
function idsOf(event) {
  const type = event?.type
  const data = event?.data
  if (type === 'user/message') return typeof data?.id === 'string' ? [data.id] : []
  if (type === 'agent/inbox/spliced') {
    if (!Array.isArray(data?.inserted)) return []
    return data.inserted.map((item) => item?.id).filter((id) => typeof id === 'string')
  }
  if (typeof data?.message?.id === 'string') return [data.message.id]
  return []
}

/**
 * 按形状分类一个 id。
 * @param {string} id - 消息 id。
 * @returns {'uuid' | 'skeleton' | 'other'} 形状。
 */
function shapeOf(id) {
  if (SKELETON_RE.test(id)) return 'skeleton'
  if (UUID_RE.test(id)) return 'uuid'
  return 'other'
}

/**
 * 递归找会话日志文件（`~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd`）。
 * @param {string} root - 会话根目录。
 * @param {string} wanted - 会话 id 前缀。
 * @returns {{ id: string, path: string, size: number }[]} 命中的日志（按大小降序）。
 */
function findSessionLogs(root, wanted) {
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
      if (wanted !== undefined && !entry.name.includes(wanted)) continue
      const path = join(dir, entry.name, 'session.v4.jsonl.zstd')
      try {
        const stat = statSync(path)
        if (stat.isFile() && stat.size > 0) out.push({ id: entry.name, path, size: stat.size })
      } catch {
        // 该会话没有 zstd 日志（可能是别的格式 / 已归档）
      }
    }
  }
  return out.sort((left, right) => right.size - left.size)
}

/**
 * 逐帧解压会话日志并解析事件（只读）。
 * @param {string} path - `session.v4.jsonl.zstd` 路径。
 * @returns {{ events: object[], frames: number }} 事件数组 + 帧数。
 */
function decodeSessionLog(path) {
  const buffer = readFileSync(path)
  const frames = scanZstdFrames(buffer)
  const events = []
  let failedFrames = 0
  for (const frame of frames) {
    let text
    try {
      text = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')
    } catch {
      failedFrames += 1
      continue
    }
    for (const line of text.split('\n')) {
      if (line === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.seq === 'number') events.push(parsed)
    }
  }
  events.sort((left, right) => left.seq - right.seq)
  if (failedFrames > 0) say(`注意：${failedFrames} 个帧解压失败（已跳过，不影响其余统计）`)
  return { events, frames: frames.length }
}

const sessionsRoot = process.env.DSH_PROBE_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')
const wanted = argOf('session', 'c6fe563f')
const declaredBoundary = Number(argOf('boundary', '94765'))
const candidates = findSessionLogs(sessionsRoot, wanted)
if (candidates.length === 0) {
  say(`未找到会话（root=${sessionsRoot} wanted=${wanted}）`)
  process.exit(1)
}
const chosen = candidates[0]
say(`会话：${chosen.id}（${(chosen.size / 1048576).toFixed(2)} MB，${chosen.path}）`)
const decodeStarted = Date.now()
const { events, frames } = decodeSessionLog(chosen.path)
const decodeMs = Date.now() - decodeStarted
const boundary = Number.isFinite(declaredBoundary) && declaredBoundary > 0 ? declaredBoundary : 94765
say(`解压：${num(events.length)} 条事件 / ${num(frames)} 帧 / ${decodeMs} ms；尾部判据 seq >= ${num(boundary)}`)
if (events.length < 3000) {
  say(`事件太少（${events.length} < 3000），无法构造 packed 容器`)
  process.exit(1)
}

// ==================== 2. 真实日志：按「类型 × 位置 × 形状」统计 ====================

/**
 * 统计桶：`prefix`/`tail` × `uuid`/`skeleton`/`other`/`missing`。
 * @returns {object} 空桶。
 */
const emptyBucket = () => ({
  events: 0,
  ids: 0,
  uuid: 0,
  skeleton: 0,
  other: 0,
  missing: 0,
  samples: [],
})
/** 类型 → 位置 → 桶。 */
const logStats = new Map()
for (const type of MESSAGE_ID_TYPES) logStats.set(type, { prefix: emptyBucket(), tail: emptyBucket() })
/** `skeleton-` / `other` 的首批反例（诊断用）。 */
const logSuspects = []

for (const event of events) {
  const type = event.type
  if (!MESSAGE_ID_TYPES.includes(type)) continue
  const position = event.seq >= boundary ? 'tail' : 'prefix'
  const bucket = logStats.get(type)[position]
  bucket.events += 1
  const ids = idsOf(event)
  if (ids.length === 0) {
    bucket.missing += 1
    if (logSuspects.length < 20) logSuspects.push({ kind: 'missing', type, seq: event.seq, id: '(无 id)' })
    continue
  }
  for (const id of ids) {
    bucket.ids += 1
    const shape = shapeOf(id)
    bucket[shape] += 1
    if (shape !== 'uuid' && logSuspects.length < 20) {
      logSuspects.push({ kind: shape, type, seq: event.seq, id })
    }
    if (shape !== 'uuid' && bucket.samples.length < 3) bucket.samples.push(id)
  }
}

const totalOf = (bucket) => bucket.uuid + bucket.skeleton + bucket.other
const rowOf = (type, position) => {
  const bucket = logStats.get(type)[position]
  return [type, position === 'tail' ? '尾部' : '前缀', num(totalOf(bucket)), num(bucket.uuid), num(bucket.skeleton), num(bucket.other),
    num(bucket.missing), bucket.samples.length === 0 ? '—' : trunc(bucket.samples.join(' , '), 60)]
}

say('')
say('## 真实日志：消息类事件 id 形状（按类型 × 位置）')
say('| 类型 | 位置 | id 总数 | UUID | skeleton- | 其它 | 无 id 的事件 | 其它样例 |')
say('|---|---|---|---|---|---|---|---|')
for (const type of MESSAGE_ID_TYPES) {
  for (const position of ['prefix', 'tail']) {
    const row = rowOf(type, position)
    say(`| ${row[0]} | ${row[1]} | ${row[2]} | ${row[3]} | ${row[4]} | ${row[5]} | ${row[6]} | ${row[7]} |`)
  }
}
const logTotals = { ids: 0, uuid: 0, skeleton: 0, other: 0, missing: 0 }
for (const type of MESSAGE_ID_TYPES) {
  for (const position of ['prefix', 'tail']) {
    const bucket = logStats.get(type)[position]
    logTotals.ids += totalOf(bucket)
    logTotals.uuid += bucket.uuid
    logTotals.skeleton += bucket.skeleton
    logTotals.other += bucket.other
    logTotals.missing += bucket.missing
  }
}
const tailTotals = { ids: 0, uuid: 0, skeleton: 0, other: 0, missing: 0 }
for (const type of MESSAGE_ID_TYPES) {
  const bucket = logStats.get(type).tail
  tailTotals.ids += totalOf(bucket)
  tailTotals.uuid += bucket.uuid
  tailTotals.skeleton += bucket.skeleton
  tailTotals.other += bucket.other
  tailTotals.missing += bucket.missing
}
say('')
say(`合计：id ${num(logTotals.ids)} 条 → UUID ${num(logTotals.uuid)} / skeleton- ${num(logTotals.skeleton)}`
  + ` / 其它 ${num(logTotals.other)}；无 id 事件 ${num(logTotals.missing)}`)
say(`尾部（seq >= ${num(boundary)}）：id ${num(tailTotals.ids)} 条 → UUID ${num(tailTotals.uuid)}（${pct(tailTotals.uuid, tailTotals.ids)}）`
  + ` / skeleton- ${num(tailTotals.skeleton)} / 其它 ${num(tailTotals.other)}`)
if (logSuspects.length > 0) {
  say(`反例（最多 5 条）：${logSuspects.slice(0, 5).map((item) => `[${item.kind}] ${item.type} seq=${item.seq} id=${trunc(item.id, 40)}`).join(' ｜ ')}`)
}

// ==================== 3. 快照侧：packed 容器 → snapshotEvents() 全量 ====================

/**
 * 宿主 `@deepseek-ai` 目录。
 * @returns {string} 绝对路径。
 */
function hostModulesDir() {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}
const { Session } = await import(pathToFileURL(join(hostModulesDir(), 'dsh-session', 'lib', 'index.js')).href)

/** 「磁盘」= 本探针解压出来的事件数组（只读；`rangeRead` 只切片，不回写）。 */
const diskEvents = events
/** 只实现 `prepare`（`sessions.get` 缺省 → 只读会话，packed 才会接管）。 */
class ProbeStore {
  /**
   * @param {string} id - 会话 id。
   * @returns {object} 宿主 `Session`。
   */
  prepare(id) {
    return Session.create(id, diskEvents.map((event) => JSON.parse(JSON.stringify(event))))
  }
}
/**
 * 内存「磁盘」按区间读。
 * @param {unknown} _sessionLike - 会话或 `{ id }`（忽略：本探针只有一个会话）。
 * @param {number} lo - 起点（含）。
 * @param {number} hi - 终点（不含）。
 * @returns {object[]} 事件数组（副本）。
 */
function rangeRead(_sessionLike, lo, hi) {
  const from = Math.max(0, Math.trunc(Number(lo)) || 0)
  const to = Math.min(diskEvents.length, Math.trunc(Number(hi)) || 0)
  if (to <= from) return []
  return diskEvents.slice(from, to).map((event) => JSON.parse(JSON.stringify(event)))
}

const diagLines = []
const store = new ProbeStore()
const handle = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: (line) => { if (diagLines.length < 4000) diagLines.push(String(line)) },
  rangeRead,
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: true,
})
const sessionStarted = Date.now()
let session
try {
  session = store.prepare(chosen.id)
} catch (error) {
  say(`FIXTURE-BROKEN 宿主 Session.create 拒绝了解压出来的事件：${String(error?.message ?? error).slice(0, 240)}`)
  process.exit(1)
}
const openMs = Date.now() - sessionStarted
const record = compactRecordOfSession(session)
const packedLine = diagLines.filter((line) => /PACKED-APPLY/.test(line)).slice(-1)[0]
say('')
say(`## 快照侧：packed 容器（open ${openMs} ms）`)
if (record === undefined || Array.isArray(session.log)) {
  say(`FIXTURE-BROKEN 没装上 packed 容器（record=${record !== undefined} isArray=${Array.isArray(session.log)}）`
    + `；PACKED 行=${diagLines.filter((line) => /PACKED/.test(line)).slice(-2).join(' | ') || '无'}`)
  process.exit(1)
}
const snapshotStarted = Date.now()
const snapshot = session.snapshotEvents()
const snapshotMs = Date.now() - snapshotStarted
const computedBoundary = typeof record.prefixLength === 'number' ? record.prefixLength : -1
say(`PACKED-APPLY boundary=${computedBoundary}（探针判据用 ${num(boundary)}）；`
  + `snapshotEvents() ${num(snapshot.length)} 条 / ${snapshotMs} ms`)

/**
 * 快照统计桶。
 * @returns {object} 空桶。
 */
const emptySnapshotBucket = () => ({ events: 0, ids: 0, uuid: 0, skeleton: 0, other: 0, missing: 0, samples: [] })
const snapshotStats = new Map()
for (const type of MESSAGE_ID_TYPES) snapshotStats.set(type, { prefix: emptySnapshotBucket(), tail: emptySnapshotBucket() })
const snapshotSuspects = []
for (const event of snapshot) {
  const type = event?.type
  if (!MESSAGE_ID_TYPES.includes(type)) continue
  const position = event.seq >= boundary ? 'tail' : 'prefix'
  const bucket = snapshotStats.get(type)[position]
  bucket.events += 1
  const ids = idsOf(event)
  if (ids.length === 0) {
    bucket.missing += 1
    if (snapshotSuspects.length < 20) snapshotSuspects.push({ kind: 'missing', type, seq: event.seq, id: '(无 id)', isShell: isSkeletonEvent(event) })
    continue
  }
  for (const id of ids) {
    bucket.ids += 1
    const shape = shapeOf(id)
    bucket[shape] += 1
    if (shape !== 'uuid' && snapshotSuspects.length < 20) {
      snapshotSuspects.push({ kind: shape, type, seq: event.seq, id, isShell: isSkeletonEvent(event) })
    }
    if (shape !== 'uuid' && bucket.samples.length < 3) bucket.samples.push(id)
  }
}

say('')
say('## 快照侧：消息类事件 id 形状（按类型 × 位置）')
say('| 类型 | 位置 | id 总数 | UUID | skeleton- | 其它 | 无 id 的事件 | 其它样例 |')
say('|---|---|---|---|---|---|---|---|')
for (const type of MESSAGE_ID_TYPES) {
  for (const position of ['prefix', 'tail']) {
    const bucket = snapshotStats.get(type)[position]
    const total = totalOf(bucket)
    const samples = bucket.samples.length === 0 ? '—' : trunc(bucket.samples.join(' , '), 60)
    say(`| ${type} | ${position === 'tail' ? '尾部' : '前缀'} | ${num(total)} | ${num(bucket.uuid)} | ${num(bucket.skeleton)} | ${num(bucket.other)} | ${num(bucket.missing)} | ${samples} |`)
  }
}
const snapshotTotals = { ids: 0, uuid: 0, skeleton: 0, other: 0, missing: 0 }
for (const type of MESSAGE_ID_TYPES) {
  for (const position of ['prefix', 'tail']) {
    const bucket = snapshotStats.get(type)[position]
    snapshotTotals.ids += totalOf(bucket)
    snapshotTotals.uuid += bucket.uuid
    snapshotTotals.skeleton += bucket.skeleton
    snapshotTotals.other += bucket.other
    snapshotTotals.missing += bucket.missing
  }
}
const snapshotShellCount = snapshot.filter((event) => isSkeletonEvent(event)).length
say('')
say(`快照合计：id ${num(snapshotTotals.ids)} 条 → UUID ${num(snapshotTotals.uuid)} / skeleton- ${num(snapshotTotals.skeleton)}`
  + ` / 其它 ${num(snapshotTotals.other)}；无 id 事件 ${num(snapshotTotals.missing)}`
  + `；快照内壳 ${num(snapshotShellCount)} 条`)
if (snapshotSuspects.length > 0) {
  say(`快照反例（最多 5 条）：${snapshotSuspects.slice(0, 5).map((item) => `[${item.kind}] ${item.type} seq=${item.seq} id=${trunc(item.id, 40)}${item.isShell ? '（壳）' : ''}`).join(' ｜ ')}`)
}

/**
 * 形状判定 + **id 保真**判定（快照里每个 seq 的 id 必须与真实日志逐字一致）。
 *
 * ## 为什么「尾部 UUID 占比 100%」不能当门禁
 *
 * 实测（本会话）：尾部 1,405 个 id 里 **1,404 个 UUID**，唯一的例外是宿主为「中断的工具结果」
 * 生成的原生 id `interrupted-tool-result-call_<…>-<seq>`（它**不是** `skeleton-<seq>`，
 * 而是宿主自己写进会话的原生 id，1A 要求**逐字保留**）。所以「100% UUID」对任何含中断
 * 工具结果的真实会话都**不可能**成立；把它当门禁等于让探针恒红。
 *
 * 1A 真正要保的契约是：**合成 id（`skeleton-<seq>`）一条都不许有，且快照里的 id 与
 * 真实日志逐字相同**。所以门禁取这三条（更严格，且可满足）：
 *
 *   1. 真实日志 `skeleton-` = 0；
 *   2. `snapshotEvents()` 里 `skeleton-` = 0；
 *   3. **id 保真率 = 100%**：每个含消息 id 的 seq，快照侧的 id 集合与真实日志**逐个相等**；
 *      尾部额外要求 `skeleton-` = 0（尾部是真身区，连"合成 id"都不该有机会出现）。
 *
 * 尾部 UUID 占比作为**观测值**打印（含唯一非 UUID 的来历），不单独当门禁。
 */

/**
 * 计算 id 保真率：逐 seq 比对「真实日志 id 集合」与「快照 id 集合」。
 * @param {readonly object[]} logEvents - 真实日志事件（seq === 下标）。
 * @param {readonly object[]} snapshot - 快照数组（seq === 下标）。
 * @param {number} tailStart - 尾部起点（含）。
 * @returns {{ compared: number, mismatches: object[], tailNonUuid: object[] }} 比对结果。
 */
function auditIdPreservation(logEvents, snapshot, tailStart) {
  const compared = []
  const mismatches = []
  const tailNonUuid = []
  const limit = Math.max(logEvents.length, snapshot.length)
  for (let seq = 0; seq < limit; seq += 1) {
    const logEvent = logEvents[seq]
    const snapEvent = snapshot[seq]
    const logIds = logEvent === undefined ? [] : idsOf(logEvent)
    if (logIds.length === 0) continue
    const snapIds = snapEvent === undefined ? [] : idsOf(snapEvent)
    compared.push(seq)
    if (JSON.stringify(logIds) !== JSON.stringify(snapIds)) {
      mismatches.push({ seq, type: logEvent?.type, logIds, snapIds })
    }
    if (seq >= tailStart) {
      for (const id of logIds) {
        if (shapeOf(id) !== 'uuid') {
          tailNonUuid.push({ seq, type: logEvent?.type, id, preserved: snapIds.includes(id) })
        }
      }
    }
  }
  return { compared: compared.length, mismatches, tailNonUuid }
}

// ==================== 4. 判定 ====================

const preservation = auditIdPreservation(events, snapshot, boundary)
const preservationOk = preservation.compared > 0 && preservation.mismatches.length === 0
const tailUuidRatio = tailTotals.ids === 0 ? 0 : tailTotals.uuid / tailTotals.ids
const nonUuidTailIds = preservation.tailNonUuid
const tailNonUuidExplained = nonUuidTailIds.every((item) => item.preserved)
const conditions = [
  {
    name: 'log-no-skeleton-id',
    ok: logTotals.skeleton === 0,
    expected: '真实日志里消息类事件的 skeleton-<seq> id 计数 = 0',
    actual: `skeleton- ${num(logTotals.skeleton)} 条`
      + (logTotals.skeleton === 0 ? '' : `；首个反例 ${trunc(JSON.stringify(logSuspects.find((item) => item.kind === 'skeleton') ?? null), 140)}`),
  },
  {
    name: 'snapshot-no-skeleton-id',
    ok: snapshotTotals.skeleton === 0,
    expected: 'snapshotEvents() 全量里 id 为 skeleton-<seq> 的条数 = 0（1A：壳保留真实 message.id）',
    actual: `skeleton- ${num(snapshotTotals.skeleton)} 条`
      + (snapshotTotals.skeleton === 0 ? '' : `；首个反例 ${trunc(JSON.stringify(snapshotSuspects.find((item) => item.kind === 'skeleton') ?? null), 140)}`),
  },
  {
    name: 'snapshot-id-preservation',
    ok: preservationOk,
    expected: '每个含消息 id 的 seq：快照侧 id 与真实日志**逐字相等**（1A 的「id 保真」，比 UUID 占比更严）',
    actual: `逐 seq 比对 ${num(preservation.compared)} 条；不一致 ${num(preservation.mismatches.length)} 条`
      + `（保真率 ${preservation.compared === 0 ? 'n/a' : `${(((preservation.compared - preservation.mismatches.length) / preservation.compared) * 100).toFixed(2)}%`}）`
      + (preservation.mismatches.length === 0
        ? ''
        : `；首个不一致 ${trunc(JSON.stringify(preservation.mismatches[0]), 200)}`),
  },
  {
    name: 'tail-no-skeleton-and-non-uuid-explained',
    ok: tailTotals.skeleton === 0 && tailNonUuidExplained,
    expected: `尾部（seq >= ${num(boundary)}）skeleton- = 0，且非 UUID 的 id 全部是**宿主原生、逐字保留**的 id`
      + '（「尾部 100% UUID」实测不成立：宿主会为中断的工具结果生成 interrupted-tool-result-call_* 原生 id）',
    actual: `尾部 id ${num(tailTotals.ids)} 条 → UUID ${num(tailTotals.uuid)}（${pct(tailTotals.uuid, tailTotals.ids)}）`
      + `、skeleton- ${num(tailTotals.skeleton)}、其它 ${num(tailTotals.other)}`
      + (nonUuidTailIds.length === 0
        ? ''
        : `；非 UUID ${nonUuidTailIds.length} 条全部逐字保留=${String(tailNonUuidExplained)}：`
          + trunc(nonUuidTailIds.slice(0, 3).map((item) => `${item.type} seq=${item.seq} id=${trunc(item.id, 48)}`).join(' ｜ '), 200)),
  },
]

say('')
say('## 判定')
let allOk = true
for (const condition of conditions) {
  allOk = allOk && condition.ok
  say(`${condition.ok ? 'PASS' : 'FAIL'} ${condition.name}  期望=${condition.expected} 实际=${condition.actual}`)
}
say('')
if (allOk) {
  say(`结论：PASS —— 消息 id 保真（真实日志与快照里 skeleton- 均为 0；${num(preservation.compared)} 条含 id 的事件`
    + ` **逐字保真**；尾部 UUID 占比 ${pct(tailTotals.uuid, tailTotals.ids)}，非 UUID 的 ${num(nonUuidTailIds.length)} 条全是宿主原生 id`
    + `且逐字保留；快照壳 ${num(snapshotShellCount)} 条也都保留真实 id）。`)
} else {
  say(`结论：FAIL —— 仍有路径在使用合成 id 或改写了真实 id（见上面 FAIL 行；真实日志 skeleton- ${num(logTotals.skeleton)} 条、`
    + `快照 skeleton- ${num(snapshotTotals.skeleton)} 条、id 不一致 ${num(preservation.mismatches.length)} 条）。`)
}
try {
  handle.stop()
} catch {
  // 停不下来不影响判定。
}
const digest = createHash('sha256').update(String(session?.id ?? '')).digest('hex').slice(0, 12)
say(`（只读：会话文件未改动；会话 id 摘要=${digest}）`)
process.exit(allOk ? 0 : 1)
