#!/usr/bin/env node
/** probe-read-path-minimal.mjs — 读路径红线：无 {0,total} 全前缀批量物化/无全长 rows */
import { readFileSync } from 'node:fs'
const q = readFileSync(new URL('../lib/query-fast.js', import.meta.url), 'utf8')
const w = readFileSync(new URL('../lib/windowed-log.js', import.meta.url), 'utf8')
let failures = 0
const check = (name, actual, expected) => { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) failures += 1; console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual))) }

check('query-fast: no materialize {from:0,to:total}', /materializeDataShellRange\([^\n]*\{ from: 0, to: (?:total|totalOf\()/.test(q), false)
check('query-fast: no readSession raw open+read(0) call', /await readStoredEventsRaw\(/.test(q), false)
check('query-fast: readSession uses lazy view', q.includes("label: 'readsession-data-shell'"), true)
check('query-fast: filterEvents uses lazy view', q.includes("label: 'filter-events-data-shell'"), true)
check('query-fast: readSurface uses lazy view', q.includes("label: 'read-surface-data-shell'"), true)
check('query-fast: no full rows allocation', /const rows = new Array\(total\)/.test(q), false)
check('windowed: no fork full seed materialize', /materializeDataShellRangeInner\(session, \{ from: 0, to: totalOf\(\) \}\)/.test(w), false)

// 正常会话（非 dataShell、无壳）路径仍返回真身数组；结果正确性由 audit/memo probe 覆盖。
const { installQueryFastPath } = await import(new URL('../lib/query-fast.js', import.meta.url).href)
const real = Object.freeze([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }])
const loaded = { header: { id: 's-clean' }, inheritedEventCount: 0, events: real, snapshot: () => real }
class Q { constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = { load: async () => loaded } } async readSession() { return { original: true } } }
const qq = new Q(); const stop = installQueryFastPath({ sessionQuery: qq, persistence: {}, snapshotSessionEvent: (e) => e, diag: () => {} })
await new Promise((r) => setTimeout(r, 10))
const out = await qq.readSession('s-clean')
check('clean session still returns real array', [Array.isArray(out.events), out.events.length, out.events[0] === real[0]], [true, 1, true])
stop()
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exitCode = failures === 0 ? 0 : 1
