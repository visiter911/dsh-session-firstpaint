import { pathToFileURL } from 'node:url'
const u = (p) => pathToFileURL(p).href
const ROOT = process.env.FP_ROOT
const lib = u(ROOT + '/lib/')
const host = pathToFileURL((process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/') + '/').href
const cordis = await import(host + 'cordis/lib/index.js')
const backend = await import(host + 'dsh-session-persistence-jsonl/lib/index.js')
const session = await import(host + 'dsh-session/lib/index.js')
const rangeReaderMod = await import(lib + 'range-reader.js')
const windowed = await import(lib + 'windowed-log.js')
import { mkdtempSync } from 'node:fs'
const ROOTDIR = mkdtempSync(process.env.TEMP + '/probe-fork-')
const ctx = new cordis.Context()
await backend.apply(ctx, { root: ROOTDIR, compression: 'zstd', listConcurrency: 2 })
const persistence = ctx.get('sessionPersistence')
const store = new session.SessionStore(ctx)
const rr = rangeReaderMod.createRangeReader({ sessionsRoot: ROOTDIR, diag: () => {} })
const reads = []
const rangeRead = (s, from, to) => {
  const id = typeof s === 'string' ? s : (s?.id ?? '?')
  try { const r = rr({ id }, from, to); reads.push('id=' + id + ' [' + from + ',' + to + ') -> ' + (r ? r.length : 0)); return r } catch (e) { reads.push('id=' + id + ' ERR ' + e.message.slice(0, 60)); return undefined }
}
const SRC = 'p-src'
const events = []
let seq = 0, time = 1000
const push = (e) => { e.seq = seq++; e.time = time++; events.push(e) }
for (let t = 1; t <= 60; t++) {
  push({ type: 'turn/start', data: { turn: t } })
  push({ type: 'step/start', data: { turn: t, step: 1 } })
  push({ type: 'user/message', surfaceOp: 'append', data: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'BODY' + t }] } })
  push({ type: 'assistant/message', surfaceOp: 'append', data: { turn: t, step: 1, stream: [], message: { id: 'a' + t, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'RE' + t }] } } })
  push({ type: 'step/end', data: { turn: t, step: 1 } })
  push({ type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
}
const h = await persistence.create({ version: 4, id: SRC, createdAt: events[0].time, cwd: 'C:/tmp', isSeeded: false }, { inheritedEventCount: 0 })
await h.append(events); await h.flush(); await h.close()
const diags = []
const handle = windowed.installWindowedLog({ sessions: store, windowEvents: 50, enabled: true, packedShell: true, fastRestore: false, rangeRead, diag: (l) => diags.push(l) })
const cold = await persistence.open(SRC, 'read')
const headerSrc = cold.header?.header ?? cold.header
const src = store.prepare(SRC, { seed: cold.events, meta: { ...headerSrc, id: SRC }, inheritedEventCount: 0 })
console.log('SRC prepared log=' + src.log.length + ' boundary?')
const child = store.fork(src, src.log.length - 1, 'p-child')
console.log('child.id=' + child.id + ' inherited=' + child.inheritedEventCount)
let ok = 0, bad = 0
for (let i = 0; i < child.log.length; i++) { try { if (child.eventAt(i) != null) ok++ } catch { bad++ } }
console.log('CHILD ok=' + ok + ' bad=' + bad)
console.log('READS: ' + reads.filter((r) => r.includes('p-child')).slice(0, 8).join(' | '))
handle.stop()
