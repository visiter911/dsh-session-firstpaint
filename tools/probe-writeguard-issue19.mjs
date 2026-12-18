#!/usr/bin/env node
/** probe-writeguard-issue19.mjs — 合法空白 ptc 新事件/beyond-tail，真后续写。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
const dirs = []
const header = (id) => ({ version: 4, id, createdAt: 1, cwd: 'C:/tmp', isSeeded: false })
async function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `fp-i19-${tag}-`)); dirs.push(root)
  const ctx = new Context()
  await backend.apply(ctx, { root, listConcurrency: 2 })
  const persistence = ctx.get('sessionPersistence')
  const store = new SessionStore(ctx)
  return { root, ctx, persistence, store }
}
async function writePrior(env, id, events) {
  const handle = await env.persistence.create(header(id), { inheritedEventCount: 0 })
  try { await handle.append(events); await handle.flush() } finally { await handle.close().catch(() => {}) }
}
async function appendGuarded(env, id, event) {
  const diagLines = []
  const stop = installWriteGuard({ persistence: env.persistence, sessionsRoot: env.root, sessionOf: () => undefined, diag: (line) => diagLines.push(String(line)) })
  try {
    const handle = await env.persistence.open(id, 'append')
    try { await handle.append([event]); await handle.flush(); return { threw: undefined, diagLines } }
    finally { await handle.close().catch(() => {}) }
  } catch (error) { return { threw: error, diagLines } }
  finally { stop() }
}
async function appendGuardedDirect(env, id, event) {
  const diagLines = []
  const stop = installWriteGuard({ persistence: env.persistence, sessionsRoot: env.root, sessionOf: () => undefined, diag: (line) => diagLines.push(String(line)) })
  try {
    await env.persistence.persistBatch(header(id), [event], false, 0)
    return { threw: undefined, diagLines }
  } catch (error) { return { threw: error, diagLines } }
  finally { stop() }
}

async function appendGuardedOld(env, id, event) {
  const diagLines = []
  const stop = installWriteGuard({ persistence: env.persistence, sessionsRoot: env.root, sessionOf: () => undefined, diag: (line) => diagLines.push(String(line)) })
  try {
    await env.persistence.persistBatch(header(id), [event], true, 0)
    return { threw: undefined, diagLines }
  } catch (error) { return { threw: error, diagLines } }
  finally { stop() }
}

const ptc = (seq, content) => ({ type: 'tool/ptc-dispatch', seq, time: 1000 + seq, data: { isError: false, content } })
const text = (value) => [{ type: 'text', text: value }]

for (const [label, content] of [['CRLF', text('\r\n')], ['空格', text('  ')], ['空串', text('')], ['空数组', []]]) {
  const env = await makeEnv('ok-' + label)
  await writePrior(env, 's-i19', [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
  const result = await appendGuarded(env, 's-i19', ptc(1, content))
  check(`合法新事件 ${label} 不被拒写`, [result.threw?.message ?? null, result.diagLines.some((line) => line.includes('unrepaired'))], [null, false])
}

// 带 markSkeleton 的新事件仍是硬证据：不得因 beyond-tail 放行。
{
  const env = await makeEnv('skeleton')
  const { markSkeleton } = await import('../lib/slim-events.js')
  const skeleton = markSkeleton(ptc(0, text('')))
  const result = await appendGuardedDirect(env, 's-i19-sk', skeleton)
  check('markSkeleton 新事件仍被拒写', result.threw !== undefined, true)
}

// 旧 seq 的骨架不能按新事件放行：先写盘 seq0 后再 append 同 seq 壳。
{
  const env = await makeEnv('old')
  await writePrior(env, 's-i19-old', [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
  const { markSkeleton } = await import('../lib/slim-events.js')
  const result = await appendGuarded(env, 's-i19-old', markSkeleton(ptc(0, text(''))))
  check('旧 seq 骨架被回盘/拒绝而非当新事件', result.threw !== undefined || result.diagLines.some((line) => line.includes('REPAIRED')), true)
}

// 旧 seq 无标记空白克隆壳：必须回盘或拒绝，不能被 weak-only pass 写坏。
for (const [label, content] of [['空串', text('')], ['CRLF', text('\r\n')], ['空格', text('  ')], ['空数组', []]]) {
  const env = await makeEnv('old-' + label)
  await writePrior(env, 's-i19-old2', [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const result = await appendGuardedOld(env, 's-i19-old2', ptc(0, content))
  const weakPass = result.diagLines.some((line) => line.includes('WEAK-ONLY-PASS') || line.includes('WEAK-REPAIR-PASSED'))
  check(`旧 seq 无标记空白克隆 ${label} 不被 weak-only pass`, [weakPass, result.threw !== undefined || result.diagLines.some((line) => line.includes('REPAIRED'))], [false, true])
}

for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
