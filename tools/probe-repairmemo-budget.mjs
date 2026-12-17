#!/usr/bin/env node
/**
 * probe-repairmemo-budget：readSession repair memo 的字节预算 / 真 LRU / 超大跳过 / 正确性。
 *
 * 运行：node tools/probe-repairmemo-budget.mjs
 */
const { installQueryFastPath, readSessionRepairMemoSnapshot } = await import('../lib/query-fast.js')

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const msg = (seq, text) => ({ type: 'assistant/message', seq, time: 1, data: { message: { id: 'm' + seq, role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] }, stream: [] } })
const eventsFor = (count) => Array.from({ length: count }, (_, seq) => (seq % 2 === 1 ? msg(seq, '') : { type: 'turn/start', seq, time: 1, data: { turn: seq } }))
const realEventsFor = (count) => Array.from({ length: count }, (_, seq) => (seq % 2 === 1 ? msg(seq, 'real-' + seq) : { type: 'turn/start', seq, time: 1, data: { turn: seq } }))

const loads = new Map()
const reads = { count: 0 }
const rangeReader = (_session, from, to) => {
  reads.count += 1
  return realEventsFor(Math.max(to, 1)).slice(from, to)
}
class Corpus { async load(id) { const entry = loads.get(id); return { header: { id, createdAt: 1, cwd: 'C:/x', isSeeded: false }, inheritedEventCount: 0, events: entry.events, snapshot: () => entry.events } } }
class Query { constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus() } async readSession() { return { original: true } } }
const query = new Query()
const stop = installQueryFastPath({ sessionQuery: query, persistence: {}, rangeReader, snapshotSessionEvent: (event) => event, diag: () => {} })
await new Promise((resolve) => setTimeout(resolve, 20))
function addSession(id, count) { loads.set(id, { events: eventsFor(count) }); return id }

// ---- 1. 正确性：小会话重复命中 memo，不再 RANGE ----
{
  const id = addSession('s-small', 100)
  const first = await query.readSession(id)
  const repaired = first.events[1]?.data?.message?.content?.[0]?.text
  check(repaired === 'real-1', '1a 小会话首次 repair 正确', repaired)
  const before = reads.count
  const second = await query.readSession(id)
  check(second.events === first.events && reads.count === before, '1b 重复命中 memo（同数组、零新 RANGE）', JSON.stringify({ same: second.events === first.events, delta: reads.count - before }))
  const snap = readSessionRepairMemoSnapshot()
  const entry = snap.keys.find((item) => item.id === id)
  check(entry !== undefined && entry.repaired === true, '1c 小会话缓存完整 repaired.events', JSON.stringify(entry))
}

// ---- 2. 超大跳过：>maxCachedEvents 不缓存完整 events，只留 handledSeqs ----
{
  const id = addSession('s-huge', 5000)
  const first = await query.readSession(id)
  const snap = readSessionRepairMemoSnapshot()
  const entry = snap.keys.find((item) => item.id === id)
  check(entry !== undefined && entry.repaired === false && entry.events === 0, '2a 超大会话不缓存完整 events', JSON.stringify(entry))
  check(entry !== undefined && entry.handled > 0 && snap.hugeSkips >= 1, '2b 仅保留 handledSeqs + hugeSkips 计数', JSON.stringify({ handled: entry?.handled, hugeSkips: snap.hugeSkips }))
  const before = reads.count
  const second = await query.readSession(id)
  check(second.events[1].data.message.content[0].text === 'real-1' && reads.count > before, '2c 超大跳过仅退化性能，correctness 不变', JSON.stringify({ delta: reads.count - before }))
}

// ---- 3. 字节预算：总权重不超过 maxBytes，条目不超过 maxEntries ----
{
  reads.count = 0
  for (let index = 0; index < 8; index += 1) {
    const id = addSession('s-budget-' + index, 2000)
    await query.readSession(id)
  }
  const snap = readSessionRepairMemoSnapshot()
  check(snap.entries <= snap.limits.maxEntries, '3a 条目数 <= maxEntries', JSON.stringify({ entries: snap.entries, max: snap.limits.maxEntries }))
  check(snap.bytes <= snap.limits.maxBytes, '3b 总估算字节 <= maxBytes', JSON.stringify({ bytes: snap.bytes, max: snap.limits.maxBytes }))
  check(snap.evictions > 0, '3c 超预算触发淘汰', String(snap.evictions))
}

// ---- 4. 真 LRU：命中移动到最近使用，淘汰最久未用（不是插入序） ----
{
  // 用新的 install 隔离 memo（同一模块全局快照指向最后一次安装）。
  const loads2 = new Map()
  class Corpus2 { async load(id) { const entry = loads2.get(id); return { header: { id, createdAt: 1, cwd: 'C:/x', isSeeded: false }, inheritedEventCount: 0, events: entry.events, snapshot: () => entry.events } } }
  class Query2 { constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus2() } async readSession() { return { original: true } } }
  const q2 = new Query2()
  const stop2 = installQueryFastPath({ sessionQuery: q2, persistence: {}, rangeReader, snapshotSessionEvent: (event) => event, diag: () => {} })
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let index = 0; index < 8; index += 1) {
    const id = 's-lru-' + index
    loads2.set(id, { events: eventsFor(100) })
    await q2.readSession(id)
  }
  const beforeTouch = readSessionRepairMemoSnapshot().keys.map((item) => item.id)
  await q2.readSession('s-lru-0') // 命中 → 移到最近使用
  const id9 = 's-lru-8'
  loads2.set(id9, { events: eventsFor(100) })
  await q2.readSession(id9) // 触发按条数淘汰
  const keys = readSessionRepairMemoSnapshot().keys.map((item) => item.id)
  check(beforeTouch.length === 8 && beforeTouch[0] === 's-lru-0', '4a 初始插入序', JSON.stringify(beforeTouch))
  check(keys.includes('s-lru-0') && keys.includes(id9), '4b 命中后的热会话与新增会话都在', JSON.stringify(keys))
  check(!keys.includes('s-lru-1'), '4c 淘汰最久未用 s-lru-1（真 LRU，不是插入序）', JSON.stringify(keys))
  stop2()
}

stop()
console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1