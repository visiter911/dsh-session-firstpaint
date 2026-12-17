#!/usr/bin/env node
/**
 * probe-active-memo-stop：query-fast stop() 必须释放 repair memo（activeRepairMemo/Map 引用）。
 *
 * 运行：node --expose-gc tools/probe-active-memo-stop.mjs
 */
const { installQueryFastPath, readSessionRepairMemoSnapshot } = await import('../lib/query-fast.js')

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const msg = (seq, text) => ({ type: 'assistant/message', seq, time: 1, data: { message: { id: 'm' + seq, role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] }, stream: [] } })
const eventsFor = (count) => Array.from({ length: count }, (_, seq) => (seq % 2 === 1 ? msg(seq, '') : { type: 'turn/start', seq, time: 1, data: { turn: seq } }))
const realFor = (count) => Array.from({ length: count }, (_, seq) => (seq % 2 === 1 ? msg(seq, 'real-' + seq) : { type: 'turn/start', seq, time: 1, data: { turn: seq } }))

function makeQuery() {
  const loads = new Map()
  for (let index = 0; index < 8; index += 1) loads.set('s-stop-' + index, eventsFor(100))
  const rangeReader = (_session, from, to) => realFor(Math.max(to, 1)).slice(from, to)
  class Corpus { async load(id) { const events = loads.get(id); return { header: { id, createdAt: 1, cwd: 'C:/x', isSeeded: false }, inheritedEventCount: 0, events, snapshot: () => events } } }
  class Query {
    constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus(); this.originalCalls = 0 }
    async readSession() { this.originalCalls += 1; return { original: true } }
  }
  const query = new Query()
  const stop = installQueryFastPath({ sessionQuery: query, persistence: {}, rangeReader, snapshotSessionEvent: (event) => event, diag: () => {} })
  return { query, stop, loads }
}

// ---- 1. stop 后 memo 清空 + readSession 回原实现 ----
let weakRepaired
// 隔离到独立 async 函数：避免顶层栈帧残留 first/query，WeakRef 才能真正观察回收。
async function runStopLifecycle() {
  const { query, stop } = makeQuery()
  await tick()
  const first = await query.readSession('s-stop-0')
  check(readSessionRepairMemoSnapshot().entries === 1, '1a 安装并读取后 memo 有条目', String(readSessionRepairMemoSnapshot().entries))
  const weak = new WeakRef(first.events)
  stop()
  const snap = readSessionRepairMemoSnapshot()
  check(snap.entries === 0 && snap.bytes === 0, '1b stop 后 memo 条目/字节归零', JSON.stringify({ entries: snap.entries, bytes: snap.bytes }))
  const original = await query.readSession('s-stop-0')
  check(original?.original === true && query.originalCalls === 1, '1c stop 后 readSession 走原实现（不读旧 memo）', JSON.stringify(original))
  return weak
}
weakRepaired = await runStopLifecycle()

// ---- 2. GC：memo 释放后 repaired.events 可回收 ----
async function gcCheck() {
  if (typeof global.gc !== 'function') { console.log('SKIP 2 GC（无 --expose-gc）'); return }
  for (let i = 0; i < 5; i += 1) { await tick(); global.gc() }
  check(weakRepaired.deref() === undefined, '2a stop 后 repaired.events 可被 GC（activeRepairMemo 不再强引用）', String(weakRepaired.deref()))
}
await gcCheck()

// ---- 3. 重复 install/stop 不泄漏 ----
{
  const stops = []
  for (let round = 0; round < 5; round += 1) {
    const { query, stop } = makeQuery()
    await tick()
    await query.readSession('s-stop-' + (round % 8))
    stops.push(stop)
  }
  const during = readSessionRepairMemoSnapshot().entries
  for (const stop of stops) stop()
  const after = readSessionRepairMemoSnapshot()
  check(during >= 1 && after.entries === 0, '3a 5 次 install/stop 后 memo 归零', JSON.stringify({ during, after: after.entries }))
}

// ---- 4. 多实例：旧实例 stop 不清新实例 active memo；新实例 stop 后归零 ----
{
  const first = makeQuery()
  await tick()
  await first.query.readSession('s-stop-1')
  const second = makeQuery()
  await tick()
  const secondResult = await second.query.readSession('s-stop-2')
  const beforeOldStop = readSessionRepairMemoSnapshot().entries
  first.stop()
  const afterOldStop = readSessionRepairMemoSnapshot()
  check(beforeOldStop >= 1 && afterOldStop.entries >= 1, '4a 旧实例 stop 不刷新实例的 active memo', JSON.stringify({ before: beforeOldStop, after: afterOldStop.entries }))
  const repeated = await second.query.readSession('s-stop-2')
  check(repeated.events === secondResult.events, '4b 新实例仍命中自己的 memo', JSON.stringify({ same: repeated.events === secondResult.events }))
  second.stop()
  check(readSessionRepairMemoSnapshot().entries === 0, '4c 新实例 stop 后归零', String(readSessionRepairMemoSnapshot().entries))
  const oldAfter = await first.query.readSession('s-stop-1')
  check(oldAfter?.original === true, '4d 旧实例 stop 后走原实现', JSON.stringify(oldAfter))
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1