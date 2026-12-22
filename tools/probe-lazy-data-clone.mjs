// Regression: data-layer lazy shells must remain structuredClone-able.
// A Proxy wrapper (even a get trap) throws DataCloneError in host snapshotLive/export/fork.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { ShellSidecar, materializedSetOf } from '../lib/packed-shell.js'
import { withLazyContractPayload } from '../lib/windowed-log.js'

const cases = [
  { type: 'user/message', payloadKeys: ['content'], data: { id: 'u1', role: 'user', source: { kind: 'user', form: { type: 'command' }, sections: [{ text: 'SEC' }] }, content: [{ type: 'text', text: 'hello' }] } },
  { type: 'request/context', payloadKeys: [], data: { turn: 1, contextWindow: 128000, messages: [{ role: 'user', content: 'SECRET-HISTORY' }], system: 'SYS' } },
  { type: 'compaction/summary', payloadKeys: [], data: { compactionId: 'c1', shadowedRange: { start: 0, end: 1 }, shadowedTokenCount: 9, summary: 'SUMMARY-BODY' } },
]
let checks = 0
const ok = (name, cond) => { checks += 1; if (!cond) { console.error('FAIL', name); process.exitCode = 1 } else console.log('PASS', name) }
for (const c of cases) {
  const ev = { type: c.type, seq: 0, time: 100, data: c.data }
  const sc = ShellSidecar.fromEvents([ev], { materialized: materializedSetOf([ev], { tailStart: 1 }), tailEvents: [] })
  const shell = sc.shellAt(0, { allowPayload: true })
  ok(c.type + ' shell exists', shell !== undefined)
  const lazy = withLazyContractPayload(shell, () => ev, c.payloadKeys)
  ok(c.type + ' lazy exists', lazy !== undefined)
  let cloned, clonedData
  try { cloned = structuredClone(lazy); clonedData = structuredClone(lazy.data) } catch (e) { console.error('FAIL', c.type, 'structuredClone threw', e.name, e.message) }
  ok(c.type + ' clone lazy event', cloned !== undefined && cloned.type === ev.type)
  ok(c.type + ' clone lazy data', clonedData !== undefined && isDeepStrictEqual(clonedData, ev.data))
  const snap = [lazy].map((event) => structuredClone(event))
  ok(c.type + ' snapshotEvents().map(structuredClone)', snap.length === 1 && snap[0].type === ev.type)
}
console.log(checks > 0 && process.exitCode !== 1 ? 'ALL PASS' : 'FAILED')