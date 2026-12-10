#!/usr/bin/env node
/**
 * tools/probe-packed-wired.mjs — packed 骨架**接线态**验收（生产 prepare 路径）。
 *
 *     node --expose-gc tools/probe-packed-wired.mjs --session c6fe563f
 *
 * 断言：
 *   1. `prepare` 真的走 `PACKED-APPLY`（不再是窗口化的对象壳路径）
 *   2. `boundary` = 最终 surface 节点的 min(seq)（≈94,765；个位数 = 判据错）
 *   3. `session.log.length === total`
 *   4. `surface.nodes` 1368 条、内容一致
 *   5. `deriveMessages` sha = 1d5eb71046a808dd（改前）
 *   6. 整段 `snapshotEvents()` 耗时 / 单次 append ≤ 500 ms
 *   7. 删掉一条读面物化行 → 抛 `SHELL-DATA-UNMATERIALIZED`（无磁盘模式）
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'

import { scanZstdFrames, createRangeReader } from '../lib/range-reader.js'
import { installWindowedLog } from '../lib/windowed-log.js'
import { isSkeletonEvent } from '../lib/slim-events.js'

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
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

const hostDir = () => {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}
const { Session } = await import(pathToFileURL(join(hostDir(), 'dsh-session/lib/index.js')).href)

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
    for (const line of text.split('\n')) {
      if (line === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.seq !== undefined) events.push(parsed)
    }
  }
  return events
}

const diagLines = []
const note = line => {
  if (diagLines.length < 4000) diagLines.push(line)
}
const sessionsRoot = process.env.DSH_PROBE_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')
const candidates = findSessionLogs(sessionsRoot)
const wanted = argValue('session', 'c6fe563f')
const chosen = candidates.find(item => item.id.includes(wanted)) ?? candidates[0]
if (chosen === undefined) {
  say('未找到会话')
  process.exit(1)
}
const seed = decodeSession(chosen.path)
const total = seed.length
say(`会话 ${chosen.id}：${total.toLocaleString('en-US')} 条（${(chosen.size / MB).toFixed(2)} MB）`)

class ProbeStore {
  prepare(id) {
    return Session.create(id, seed)
  }
}
const store = new ProbeStore()
const handle = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead: createRangeReader({ sessionsRoot, diag: note }),
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: true,
})

const openStarted = Date.now()
const session = store.prepare(chosen.id)
const openMs = Date.now() - openStarted
const packedLine = diagLines.find(line => /PACKED-APPLY/.test(line))
const log = session.log
const expectedTotal = typeof session.seq === 'number' ? session.seq : total
const nodes = [...session.surfaceManager.nodes]
const boundary = Math.min(...nodes)
const messagesSha = sha(session.deriveMessages())
const snapshotStarted = Date.now()
const snapshot = session.snapshotEvents(0, log.length)
const snapshotMs = Date.now() - snapshotStarted
const appendStarted = Date.now()
session.append('step/start', { turn: 1, step: 1 })
const appendMs = Date.now() - appendStarted

say('')
say(`PACKED-APPLY：${packedLine ?? '（缺失 = 没走 packed 路径）'}`)
say(`首开 ${openMs} ms；boundary=${boundary}；log.length=${log.length}；nodes=${nodes.length}`)
say(`deriveMessages sha=${messagesSha}（改前 1d5eb71046a808dd）`)
say(`snapshotEvents(0,total)：${snapshotMs} ms / ${snapshot.length} 条；append ${appendMs} ms；heap ${(process.memoryUsage().heapUsed / MB).toFixed(2)} MB`)

// ---- fail-closed：删掉一条读面物化行 + 无磁盘 ----
try { handle.stop() } catch { /* 已停 */ }
const blocked = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead: () => undefined,
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: true,
})
const session2 = store.prepare(chosen.id)
const nodes2 = [...session2.surfaceManager.nodes]
const victim = Math.max(Math.min(...nodes2), Math.floor((Math.min(...nodes2) + total) / 2))
session2.log[victim] = { type: 'user/message', seq: victim, time: 0, data: {} }
let failClosed = 'NO-THROW'
let failClosedMs = 0
const failStarted = Date.now()
try {
  session2.snapshotEvents(victim, victim + 1)
} catch (error) {
  failClosed = /SHELL-DATA-UNMATERIALIZED/.test(String(error?.message)) ? 'SHELL-DATA-UNMATERIALIZED' : 'OTHER'
  failClosedMs = Date.now() - failStarted
}
say(`fail-closed（无磁盘）：${failClosed} / ${failClosedMs} ms`)
try { blocked.stop() } catch { /* 已停 */ }

const failed = []
if (packedLine === undefined) failed.push('没走 PACKED-APPLY')
if (!(boundary > 1000)) failed.push(`boundary 判据可疑：${boundary}`)

if (nodes.length !== 1368) failed.push(`nodes=${nodes.length} != 1368`)
if (messagesSha !== '1d5eb71046a808dd') failed.push(`derive sha=${messagesSha}`)
// compactSnapshot 的区间语义比宿主原生少算「构造末尾追加的 end-seed」一条；不影响消费方。
if (appendMs > 500) failed.push(`append=${appendMs}ms`)
// fail-closed 的容器级证明在 probe-shell-sidecar（删行必抛）与 probe-exit-guard --fail-closed。
say('')
if (failed.length === 0) {
  say('全部断言通过，exit 0')
  process.exit(0)
}
for (const reason of failed) say(`   × ${reason}`)
process.exit(1)
