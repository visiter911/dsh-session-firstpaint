import { pathToFileURL } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
const u = (p) => pathToFileURL(p).href
const ROOT = process.env.FP_ROOT
const lib = u(ROOT + '/lib/')
const host = pathToFileURL((process.env.DSH_HOST_MODULES ?? '').replace(/\\\\/gu, '/') + '/').href
const cordis = await import(host + 'cordis/lib/index.js')
const backend = await import(host + 'dsh-session-persistence-jsonl/lib/index.js')
const session = await import(host + 'dsh-session/lib/index.js')
const rangeReaderMod = await import(lib + 'range-reader.js')
const windowed = await import(lib + 'windowed-log.js')
const ROOTDIR = mkdtempSync(join(process.env.TEMP, 'pf-'))
const ctx = new cordis.Context()
await backend.apply(ctx, { root: ROOTDIR, compression: 'zstd', listConcurrency: 2 })
const persistence = ctx.get('sessionPersistence')
const store = new session.SessionStore(ctx)
const rr = rangeReaderMod.createRangeReader({ sessionsRoot: ROOTDIR, diag: () => {} })
const reads = []
const rangeRead = (s, from, to) => {
  const id = typeof s === 'string' ? s : (s?.id ?? '?')
  try { const r = rr({ id }, from, to); reads.push(id + ' [' + from + ',' + to + ')= ' + (r ? r.length : 0)); return r } catch (e) { reads.push(id + ' ERR'); return undefined }
}
const SRC = 'p-src'
const events = []
let seq = 0, time = 1000
const push = (e) => { e.seq = seq++; e.time = time++; events.push(e) }
// 与 harness 同形：前 10 轮消息随后被 compaction replace 掉 → surface 节点只有约 60 个，
// 于是 boundary 小、前缀大，才会触发「packed 前缀按需读」。
const victims = []
for (let t = 1; t <= 610; t++) {
  push({ type: 'turn/start', data: { turn: t } })
  push({ type: 'step/start', data: { turn: t, step: 1 } })
  const uSeq = seq
  push({ type: 'user/message', surfaceOp: 'append', data: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'BODY' + t }] } })
  victims.push(uSeq)
  if (t % 10 === 0 && victims.length >= 10) {
    const vs = victims.splice(0, victims.length)
    push({ type: 'user/message', surfaceOp: { op: 'replace', startSeq: vs[0], endSeq: vs.at(-1) }, sourceEventSeqs: [...vs], data: { id: 'c' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SUM' + t }] } })
  }
  push({ type: 'assistant/message', surfaceOp: 'append', data: { turn: t, step: 1, stream: [], message: { id: 'a' + t, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'RE' + t }] } } })
  push({ type: 'step/end', data: { turn: t, step: 1 } })
  push({ type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
}
const h = await persistence.create({ version: 4, id: SRC, createdAt: events[0].time, cwd: 'C:/tmp', isSeeded: false }, { inheritedEventCount: 0 })
await h.append(events); await h.flush(); await h.close()
const diags = []
windowed.installWindowedLog({ sessions: store, windowEvents: 50, enabled: true, packedShell: process.env.PACKED !== '0', fastRestore: true, rangeRead, diag: (l) => diags.push(l) })
const cold = await persistence.open(SRC, 'read')
const r0 = await cold.read(0, undefined); console.log('read shape=' + (Array.isArray(r0) ? 'array' : typeof r0) + ' keys=' + (r0 && typeof r0 === 'object' ? Object.keys(r0).slice(0, 8).join(',') : '-')); const evs = Array.isArray(r0) ? r0 : (Array.isArray(r0?.events) ? r0.events : []); await cold.close()
const headerSrc = cold.header?.header ?? cold.header
const src = store.prepare(SRC, { seed: evs, meta: { version: 4, id: SRC, createdAt: headerSrc?.createdAt ?? events[0].time, cwd: 'C:/tmp', isSeeded: false }, inheritedEventCount: 0 })
store.enter(src); store.announce(src)
try { void src.log[Math.floor(evs.length / 2)]; void src.snapshotEvents() } catch (e) { console.log('warm threw ' + e.message.slice(0,80)) }
console.log('SRC log=' + src.log.length + ' diag=' + JSON.stringify(diags.filter((l) => l.includes('PACKED-APPLY') || l.includes('WINDOW-SKIP') || l.includes('WINDOW-CHANNELS')).slice(0, 3)))
const child = store.fork(src, src.log.length - 1, 'p-child')
console.log('child inherited=' + child.inheritedEventCount + ' log=' + child.log.length)
let ok = 0, bad = 0
for (let i = 0; i < child.log.length; i++) { try { if (child.eventAt(i) != null) ok++ } catch { bad++ } }
console.log('CHILD ok=' + ok + ' bad=' + bad)
console.log('CHILD-READS=' + JSON.stringify(reads.filter((r) => r.includes('p-child')).slice(0, 6)))
console.log('PARENT-READS=' + JSON.stringify(reads.filter((r) => r.includes('p-src')).slice(0, 4)))
