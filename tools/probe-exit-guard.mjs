#!/usr/bin/env node
/**
 * tools/probe-exit-guard.mjs — `.107` 出口断言事故的本地等价复现 + 修复验收。
 *
 *     node --expose-gc tools/probe-exit-guard.mjs --session c6fe563f
 *
 * 复现现场（`.107` 原文）：
 *     SHELL-EXIT-UNREAL id=c6fe563f seq=32756 span=[0,100975)
 *     STALL 17096ms heap=1154MB  trail=…+RANGE ×10 …+SHELL-EXIT-UNREAL
 *
 * 断言：见文件末尾 `check()` 的 6 条。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

import { scanZstdFrames, createRangeReader } from '../lib/range-reader.js'
import { installWindowedLog } from '../lib/windowed-log.js'
import { isSkeletonEvent, markSkeleton } from '../lib/slim-events.js'
import { prefixShell } from '../lib/shell-sidecar.js'

const MB = 1024 * 1024
const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  if (index !== -1 && argv[index + 1] !== undefined) return argv[index + 1]
  const hitting = argv.find(item => item.startsWith(`--${name}=`))
  return hitting !== undefined ? hitting.slice(name.length + 3) : fallback
}
const say = text => console.log(text ?? '')
const fixed = (value, digits = 1) => Number(value).toFixed(digits)
const mb = bytes => `${(bytes / MB).toFixed(2)} MB`
const now = () => Date.now()

const hostModulesDir = () => {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}
const importHost = relative => import(pathToFileURL(join(hostModulesDir(), relative)).href)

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

function decodeSession(path) {
  const buffer = readFileSync(path)
  const events = []
  for (const frame of scanZstdFrames(buffer)) {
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
        if (parsed !== null && typeof parsed === 'object' && parsed.seq !== undefined) events.push(parsed)
        continue
      }
      cursor = newline + 1
    }
  }
  return events
}

const diagLines = []
const note = line => {
  if (diagLines.length < 6000) diagLines.push(line)
}
const fullSpanRepairs = () => diagLines.filter(line => /SHELL-EXIT-REPAIRED/.test(line) && /span=\[0,/.test(line))

const results = []
const check = (label, ok, detail) => {
  results.push({ label, ok })
  say(`   ${ok ? '✓' : '×'} ${label}${detail === undefined ? '' : `（${detail}）`}`)
}

const { Session } = await importHost('dsh-session/lib/index.js')
const sessionsRoot = process.env.DSH_PROBE_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')
const candidates = findSessionLogs(sessionsRoot)
const wanted = argValue('session', 'c6fe563f')
const chosen = candidates.find(item => item.id.includes(wanted)) ?? candidates[0]
if (chosen === undefined) {
  say('未找到会话日志')
  process.exit(1)
}
say(`会话：${chosen.id}（${mb(chosen.size)}）`)
const decodeStarted = now()
const seed = decodeSession(chosen.path)
say(`解码：${seed.length.toLocaleString('en-US')} 条 / ${now() - decodeStarted} ms`)
const total = seed.length

class ProbeStore {
  prepare(id) {
    return Session.create(id, seed)
  }
}
const FAIL_CLOSED_ONLY = argv.includes('--fail-closed')
if (FAIL_CLOSED_ONLY) {
  const store = new ProbeStore()
  let boundary = -1
  const handle = installWindowedLog({
    sessions: store, enabled: true, diag: note, rangeRead: () => undefined,
    keepFloorEvents: 300, fastRestore: false,
  })
  const session = store.prepare(chosen.id)
  const log = session.log
  for (const symbol of Object.getOwnPropertySymbols(session)) {
    const value = session[symbol]
    if (value !== null && typeof value === 'object' && Array.isArray(value.ranges)
      && typeof value.boundary === 'number') boundary = value.boundary
  }
  const victim = Math.max(boundary, Math.min(total - 1, boundary + 10))
  log[victim] = markSkeleton(prefixShell(log[victim]), 'probe')
  const started = now()
  let result = 'NO-THROW'
  try {
    session.snapshotEvents(victim, victim + 1)
  } catch (error) {
    const message = String(error?.message ?? error)
    result = /SHELL-DATA-UNMATERIALIZED/.test(message) ? 'SHELL-DATA-UNMATERIALIZED' : `OTHER:${message.slice(0, 120)}`
  }
  const cost = now() - started
  say(`fail-closed（无磁盘）：${result} / ${fixed(cost)} ms / boundary=${boundary} victim=${victim}`)
  try { handle.stop() } catch { /* 已停 */ }
  const ok = result === 'SHELL-DATA-UNMATERIALIZED' && cost < 2000
  say(ok ? 'exit 0' : 'exit 1')
  process.exit(ok ? 0 : 1)
}
const store = new ProbeStore()
/** 读窗口状态（Symbol 不可枚举，按描述符找）。 */
function stateOf(session) {
  for (const symbol of Object.getOwnPropertySymbols(session)) {
    const value = session[symbol]
    if (value !== null && typeof value === 'object' && Array.isArray(value.ranges)
      && typeof value.start === 'number') return value
  }
  return undefined
}

// ==================== 阶段 1：正常开 + 整段出口 ====================

const handle = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead: createRangeReader({ sessionsRoot, diag: note }),
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: false,
})

const openStarted = now()
const session = store.prepare(chosen.id)
const openMs = now() - openStarted
const log = session.log
const st = stateOf(session)
const boundary = typeof st?.boundary === 'number' ? st.boundary : -1
say(`窗口化：log=${log.length} start=${st?.start} boundary=${boundary} 首开=${openMs} ms`)

diagLines.length = 0
const fullStarted = now()
const snapshot = session.snapshotEvents(0, total)
const fullMs = now() - fullStarted
const fullSpan = fullSpanRepairs()
let prefixShells = 0
for (let seq = 0; seq < Math.min(boundary, total); seq += 1) if (isSkeletonEvent(log[seq])) prefixShells += 1
say('')
say(`1. 整段 snapshotEvents(0,total)：${fixed(fullMs)} ms，返回 ${snapshot.length} 条，前缀壳 ${prefixShells} 条，heap ${mb(process.memoryUsage().heapUsed)}`)
check('没有 span=[0,…) 的整段回盘', fullSpan.length === 0, fullSpan[0] ?? 'none')
check('整段出口耗时有界（不再 17 s）', fullMs < 5000, `${fixed(fullMs)} ms`)

// ==================== 阶段 2：单次 append ====================

diagLines.length = 0
const appendStarted = now()
session.append('step/start', { turn: 1, step: 1 })
const appendMs = now() - appendStarted
say('')
say(`2. 单次 append：${fixed(appendMs)} ms（log=${log.length}）`)
check('单次 append ≤ 500 ms', appendMs <= 500, `${fixed(appendMs)} ms`)
check('append 不触发 span=[0,…) 回盘', fullSpanRepairs().length === 0)

// ==================== 阶段 3：读面壳 → 单点物化 ====================

const victim = Math.min(total - 1, Math.max(boundary, Math.floor((boundary + total) / 2)))
const realVictim = log[victim]
log[victim] = markSkeleton(prefixShell(realVictim), 'probe')
diagLines.length = 0
const pointStarted = now()
const window = session.snapshotEvents(victim, victim + 1)
const pointMs = now() - pointStarted
const repairedLines = diagLines.filter(line => /SHELL-EXIT-REPAIRED/.test(line))
say('')
say(`3. 读面单点物化 seq=${victim}：${fixed(pointMs)} ms，返回 ${window.length} 条`)
check('单点物化成功', window.length === 1 && !isSkeletonEvent(window[0]), repairedLines[0] ?? 'no-repair-line')
check('没有 span=[0,…) 回读', diagLines.filter(line => /span=\[0,/.test(line)).length === 0)
log[victim] = realVictim

// ==================== 阶段 4：读面物化不到 → fail-closed ====================

try { handle.stop() } catch { /* 已停 */ }
const handleNoDisk = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead: () => undefined,
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: false,
})
const session2 = store.prepare(chosen.id)
const log2 = session2.log
const st2 = stateOf(session2)
const victim2 = Math.min(total - 1, Math.max(st2?.boundary ?? 0, Math.floor(((st2?.boundary ?? 0) + total) / 2)))
log2[victim2] = markSkeleton(prefixShell(log2[victim2]), 'probe')
let failClosed = 'NO-THROW'
let failClosedMs = 0
const failStarted = now()
try {
  session2.snapshotEvents(victim2, victim2 + 1)
} catch (error) {
  failClosed = /SHELL-DATA-UNMATERIALIZED/.test(String(error?.message)) ? 'SHELL-DATA-UNMATERIALIZED' : 'OTHER'
  failClosedMs = now() - failStarted
}
say('')
say(`4. 读面物化不到（无磁盘）：${failClosed}，${fixed(failClosedMs)} ms`)
check('fail-closed 抛出 SHELL-DATA-UNMATERIALIZED', failClosed === 'SHELL-DATA-UNMATERIALIZED')
check('fail-closed 不卡（< 2000 ms）', failClosedMs < 2000, `${fixed(failClosedMs)} ms`)

// ==================== 汇总 ====================

try { handleNoDisk.stop() } catch { /* 已停 */ }
say('')
const failed = results.filter(item => !item.ok)
say(`断言：${results.length - failed.length}/${results.length} 通过；heap ${mb(process.memoryUsage().heapUsed)}`)
if (failed.length === 0) {
  say('exit 0')
  process.exit(0)
}
for (const item of failed) say(`   × ${item.label}`)
process.exit(1)
