#!/usr/bin/env node
/** probe-readsession-repair-memo.mjs — 重复/并发 readSession 不重复全量 repair（离线） */
const queryFastUrl = new URL('../lib/query-fast.js', import.meta.url).href + (process.env.SFP_PROBE_FRESH === '1' ? '?v=' + Date.now() : '')
const { installQueryFastPath } = await import(queryFastUrl)

const msg = (seq, text) => ({ type: 'assistant/message', seq, time: 1, data: { message: { id: 'm' + seq, role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] }, stream: [] } })
const weak = (seq) => msg(seq, '')
const real = (seq) => msg(seq, 'real-' + seq)
const events = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  weak(1),
  { type: 'step/start', seq: 2, time: 1, data: { turn: 1, step: 1 } },
  weak(3),
  { type: 'turn/end', seq: 4, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
]
const replacement = (seq) => real(seq)

let reads = 0
let readRanges = []
const rangeReader = (_session, from, to) => {
  reads += 1
  readRanges.push([from, to])
  const out = []
  for (let seq = from; seq <= to; seq += 1) {
    if (seq % 2 === 1) out.push(replacement(seq))
  }
  return out
}

const diags = []
const header = { id: 's-repair-memo', createdAt: 1, cwd: 'C:/x', isSeeded: false }
const loaded = { header, inheritedEventCount: 0, events, snapshot: () => events }
class Corpus { async load() { return loaded } }
class Query {
  constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus() }
  async readSession() { return { original: true } }
}
const query = new Query()
const originalReadSession = query.readSession
const stop = installQueryFastPath({
  sessionQuery: query,
  persistence: {},
  rangeReader,
  // 离线 probe 不依赖宿主包解析：显式注入 snapshotSessionEvent（生产不传，走宿主解析）。
  snapshotSessionEvent: (event) => event,
  diag: (line) => diags.push(line),
})
await new Promise((resolve) => setTimeout(resolve, 20))

let failures = 0
const check = (name, actual, expected) => { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) failures += 1; console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual))) }
check('readSession wrapper actually installed', query.readSession !== originalReadSession, true)
check('install armed diag visible', diags.some((line) => line.includes('QUERYFAST-ARMED readSession')), true)
const first = await query.readSession('s-repair-memo')
const readsAfterFirst = reads
check('first repair reads ranges', readsAfterFirst > 0, true)
check('first output repaired seq1/3', [first.events[1].data.message.content[0].text, first.events[3].data.message.content[0].text], ['real-1', 'real-3'])

const second = await query.readSession('s-repair-memo')
const third = await query.readSession('s-repair-memo')
check('repeat readSession adds no range reads', reads, readsAfterFirst)
check('repeat returns memoized output', [second.events === first.events, third.events === first.events], [true, true])
check('memo diag emitted once', diags.filter((line) => line.includes('READSESSION-BODY-REPAIR-MEMO')).length, 1)

// 并发：同一语料同时 4 个 readSession，不得再新增盘读，输出仍为真身。
reads = 0; readRanges = []
const beforeConcurrent = reads
const concurrent = await Promise.all([1,2,3,4].map(() => query.readSession('s-repair-memo')))
check('concurrent repeat adds no range reads', reads, beforeConcurrent)
check('concurrent output repaired', concurrent.every((r) => r.events[1].data.message.content[0].text === 'real-1'), true)

// 新长度（append）→ 失效一次 memo，只对新增弱证据再读一次前缀区间。
events.push(weak(5))
const readsBeforeAppend = reads
const appended = await query.readSession('s-repair-memo')
check('append invalidates memo and repairs new weak', [reads > readsBeforeAppend, appended.events[5].data.message.content[0].text], [true, 'real-5'])
if (readRanges.filter(([from, to]) => from <= 3 && to >= 3).length > 0) console.log('DEBUG_RANGES ' + JSON.stringify(readRanges))
check('append does not re-read already repaired seqs', readRanges.filter(([from, to]) => from <= 3 && to >= 3).length, 0)

stop()
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
if (process.env.SFP_PROBE_NO_EXIT !== '1') process.exit(failures === 0 ? 0 : 1)
else process.exitCode = failures === 0 ? 0 : 1
