#!/usr/bin/env node
/** probe-byseq-session.mjs — 跨会话 by-seq 不得把 A 的父事件写进 B；合法 fork 仍可回盘。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
if (HOST === '') { console.log('SKIP 需要 DSH_HOST_MODULES'); process.exit(0) }
process.env.DSH_HOST_MODULES = HOST
const H = `file:///${HOST.replace(/^\/+/, '')}`
const { Context } = await import(`${H}/cordis/lib/index.js`)
const backend = await import(`${H}/dsh-session-persistence-jsonl/lib/index.js`)
const { SessionStore } = await import(`${H}/dsh-session-store/lib/index.js`)
const { installWriteGuard } = await import('../lib/write-guard.js')
const { markSkeleton } = await import('../lib/slim-events.js')
const { recordProvenance, releaseProvenance } = await import('../lib/slim-events.js')
const { scanZstdFrames } = await import('../lib/range-reader.js')
const dirs = []
const header = (id) => ({ version: 4, id, createdAt: 1, cwd: 'C:/tmp', isSeeded: false })
async function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `fp-byseq-${tag}-`)); dirs.push(root)
  const ctx = new Context()
  await backend.apply(ctx, { root, listConcurrency: 2 })
  return { root, ctx, persistence: ctx.get('sessionPersistence'), store: new SessionStore(ctx) }
}
async function writeEvents(env, id, events) {
  const handle = await env.persistence.create(header(id), { inheritedEventCount: 0 })
  try { await handle.append(events); await handle.flush() } finally { await handle.close().catch(() => {}) }
}
function logPath(root, id) { return join(root, '--C-tmp--', id, 'session.v4.jsonl.zstd') }
function readDisk(root, id) {
  const buffer = readFileSync(logPath(root, id)); const parts = []
  for (const frame of scanZstdFrames(buffer)) { try { parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')) } catch {} }
  return parts.join('').split('\n').filter((line) => line.trim() !== '').slice(1).map((line) => JSON.parse(line))
}
async function appendGuarded(env, id, event) {
  const diagLines = []
  const stop = installWriteGuard({ persistence: env.persistence, sessionsRoot: env.root, sessionOf: () => undefined, diag: (line) => diagLines.push(String(line)) })
  try {
    await env.persistence.persistBatch(header(id), [event], true, 0)
    return { threw: undefined, diagLines }
  } catch (error) { return { threw: error, diagLines } }
  finally { stop() }
}
const baseEvents = [
  { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1002, data: { turn: 1, step: 1 } },
  { type: 'user/message', seq: 2, time: 1003, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q1' }] } },
  { type: 'assistant/message', seq: 3, time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'a1' }] } } },
  { type: 'step/end', seq: 4, time: 1005, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 6, time: 1007, data: { turn: 2 } },
]
const parentSeven = { type: 'user/message', seq: 7, time: 1008, surfaceOp: 'append', data: { id: 'P-BODY-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'P2' }] } }
const victimSeven = markSkeleton({ type: 'user/message', seq: 7, time: 1007, data: { id: 'B-INTENDED', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'B-INTENDED' }] } })

// 1) xsession-byseq：fork A 登记 7→parent，B 自身无 provenance。
{
  const env = await makeEnv('xsession')
  await writeEvents(env, 's-parent', [...baseEvents, parentSeven])
  await writeEvents(env, 's-victim', baseEvents)
  const forkSources = new Map(Array.from({ length: 9 }, (_, seq) => [seq, 's-parent']))
  recordProvenance('s-fork-a', forkSources)
  releaseProvenance('s-victim')
  const result = await appendGuarded(env, 's-victim', victimSeven)
  const disk = result.threw === undefined ? readDisk(env.root, 's-victim') : []
  const last = disk.filter((event) => event.seq === 7).at(-1)
  check('B seq7 绝不变成 P 的事件', last?.data?.id === 'P-BODY-2', false)
  check('B seq7 要么保留 B-INTENDED，要么 fail-closed', [result.threw !== undefined || last?.data?.id === 'B-INTENDED'], [true])
  releaseProvenance('s-fork-a')
}

// 2) 合法 fork：本会话 provenance 指向父，应回盘父真身。
{
  const env = await makeEnv('fork')
  await writeEvents(env, 's-parent2', [...baseEvents, parentSeven])
  await writeEvents(env, 's-fork-b', baseEvents)
  recordProvenance('s-fork-b', new Map(Array.from({ length: 8 }, (_, seq) => [seq, 's-parent2'])))
  const result = await appendGuarded(env, 's-fork-b', markSkeleton({ ...parentSeven, data: { ...parentSeven.data, id: 'FORK-COPY' } }))
  const disk = result.threw === undefined ? readDisk(env.root, 's-fork-b') : []
  const last = disk.filter((event) => event.seq === 7).at(-1)
  check('合法 fork 从父会话回盘真身', [result.threw !== undefined, last?.data?.id], [false, 'P-BODY-2'])
  releaseProvenance('s-fork-b')
}

for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)