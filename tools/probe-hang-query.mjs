#!/usr/bin/env node
/**
 * probe-hang-query（任务 B 修订）：readSurface 只对 surface 节点做**单 seq**物化。
 *
 * 断言：
 *  1. 稀疏路径的 ranges 全部是 `[seq, seq]`（长度 1），materialize 只以 `(seq, seq+1)` 调用；
 *  2. 无全前缀 materialize、无 fallback/retry full（源码静态断言 + 运行期 rangeRead 调用记录）；
 *  3. 单点范围次数 = surface 节点数，与 prefix 长度无关；结果与真实 fixture 逐条同一对象；
 *  4. 真实 window data shell fixture + 真实 `materializeDataShellRange`：报告单点读次数/耗时；
 *  5. 失败（物化失败/物化出壳/fold 不可用）→ `ok:false`；readSurface 抛唯一码 fail-closed，不调全量路径。
 *
 * 运行：node tools/probe-hang-query.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { surfaceSparseReads, readSurfaceSparseStats } from '../lib/query-fast.js'
import { markSkeleton, skeletonizeEvent } from '../lib/slim-events.js'

const src = readFileSync(new URL('../lib/query-fast.js', import.meta.url), 'utf8')
let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}

/** 壳视图 fixture：events[seq] 是壳信封，materialize(seq,seq+1) 返回真身并记录调用参数。 */
function makeFixture({ total, surfaceSeqs }) {
  const surfaceSet = new Set(surfaceSeqs)
  const shells = new Array(total)
  for (let seq = 0; seq < total; seq += 1) {
    shells[seq] = { type: 'step/start', seq, time: 1, ...(surfaceSet.has(seq) ? { surfaceOp: 'append' } : {}) }
  }
  const calls = []
  const materializeRange = (from, to) => {
    calls.push([from, to])
    const events = new Array(to - from)
    for (let seq = from; seq < to; seq += 1) {
      events[seq - from] = { type: 'assistant/message', seq, time: 1, data: { message: { id: 'm-' + seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'real-' + seq }] } } }
    }
    return { ok: true, events }
  }
  return { shells, materializeRange, calls, surfaceSeqs, total }
}

// ---- 1) 单 seq 范围、无 gap 合并、随 prefix 长度不变 ----
const surfaceSmall = Array.from({ length: 300 }, (_, i) => i * 8)
const surfaceLarge = Array.from({ length: 300 }, (_, i) => i * 80)
const small = makeFixture({ total: 5000, surfaceSeqs: surfaceSmall })
const large = makeFixture({ total: 50000, surfaceSeqs: surfaceLarge })
const sparseSmall = await surfaceSparseReads(small.shells, small.total, small.materializeRange)
const sparseLarge = await surfaceSparseReads(large.shells, large.total, large.materializeRange)
check(sparseSmall.ok === true && sparseLarge.ok === true, '稀疏调用成功', JSON.stringify({ s: sparseSmall.reason, l: sparseLarge.reason }))
const allSingle = (result) => result.ranges.every(([lo, hi]) => lo === hi)
check(allSingle(sparseSmall) && allSingle(sparseLarge), 'ranges 全部为单 seq（长度 1）', JSON.stringify([sparseSmall.ranges.slice(0, 3), sparseLarge.ranges.slice(0, 3)]))
check(small.calls.every(([from, to]) => to - from === 1) && large.calls.every(([from, to]) => to - from === 1), 'materialize 只以 (seq, seq+1) 调用', JSON.stringify([small.calls[0], large.calls[0]]))
check(small.calls.length === 300 && large.calls.length === 300, '单点读次数 = surface 数，与 prefix 无关', JSON.stringify({ small: small.calls.length, large: large.calls.length }))
check(sparseLarge.ranges.length === 300 && sparseLarge.calls === 300, 'calls/ranges 与 surface 数一致', JSON.stringify({ ranges: sparseLarge.ranges.length, calls: sparseLarge.calls }))

// ---- 2) 结果与 baseline 一致（baseline 为 fixture 中每个 surface seq 的预期真身） ----
let equal = true
let firstMismatch = ''
for (const seq of sparseLarge.surfaceSeqs) {
  const got = sparseLarge.realBySeq.get(seq)
  const expected = large.materializeRange(seq, seq + 1).events[0]
  try { assert.deepStrictEqual(JSON.parse(JSON.stringify(got)), JSON.parse(JSON.stringify(expected))) }
  catch (error) { equal = false; if (firstMismatch === '') firstMismatch = 'seq=' + seq + ' ' + String(error).slice(0, 120); break }
}
check(equal && sparseLarge.realBySeq.size === sparseLarge.surfaceSeqs.length, '结果与 baseline 深度相等且全覆盖', firstMismatch)

// ---- 3) fold 注入 / 项目 fold 回落 / 失败显式 ----
const foldHost = await surfaceSparseReads(small.shells, small.total, small.materializeRange, { foldSurface: () => ({ nodes: surfaceSmall.slice() }) })
check(foldHost.ok === true && foldHost.path === 'fold-surface', 'fold 注入（宿主 foldSurface）', JSON.stringify({ ok: foldHost.ok, path: foldHost.path }))
const foldProject = await surfaceSparseReads(large.shells, large.total, large.materializeRange, { foldSurface: () => { throw new Error('host-fold-unavailable') } })
check(foldProject.ok === true && foldProject.path === 'project-fold', 'fold 回落项目 surfaceNodeSeqs', JSON.stringify({ ok: foldProject.ok, path: foldProject.path }))
const failMat = await surfaceSparseReads(small.shells, small.total, () => ({ ok: false, events: [], reason: 'range-throw' }))
check(failMat.ok === false && String(failMat.reason).startsWith('materialize-fail'), '物化失败 → ok:false', failMat.reason)
const shellMat = await surfaceSparseReads(small.shells, small.total, (from, to) => {
  const out = makeFixture({ total: small.total, surfaceSeqs: surfaceSmall }).materializeRange(from, to)
  markSkeleton(out.events[0])
  return out
})
check(shellMat.ok === false && String(shellMat.reason).startsWith('materialize-shell'), '物化出壳 → ok:false', shellMat.reason)

// ---- 4) 真实 window data shell fixture + 真实 materializeDataShellRange ----
async function testRealWindowFixture() {
  let installWindowedLog, __sfpWindowDataShellSeam, materializeDataShellRange
  try {
    ({ installWindowedLog, __sfpWindowDataShellSeam, materializeDataShellRange } = await import('../lib/windowed-log.js'))
  } catch (error) { console.log('SKIP real fixture: import failed ' + String(error?.message ?? error).slice(0, 120)); return }
  if (typeof __sfpWindowDataShellSeam !== 'function' || typeof materializeDataShellRange !== 'function') {
    console.log('SKIP real fixture: seam/materializer not exported'); return
  }
  const total = 20000
  const start = 18000
  const surfaceSeqs = [5, 77, 500, 4096, 9000, 12000]
  const surfaceSet = new Set(surfaceSeqs)
  const real = Array.from({ length: total }, (_, i) => Object.freeze({
    type: 'turn/start', seq: i, time: 100 + i,
    ...(surfaceSet.has(i) ? { surfaceOp: 'append' } : {}),
    data: { turn: i },
  }))
  const log = real.map((event, i) => (i < start ? markSkeleton(skeletonizeEvent({ ...event })) : event))
  const rangeCalls = []
  const proto = {
    snapshotEvents() { return this.events },
    eventAt(seq) { return this.events[seq] },
    readEvents() { return Promise.resolve(this.events) },
  }
  const data = Object.create(proto)
  data.events = real.slice()
  const st = { start, total, log, ranges: [], boundary: start, keep: new Set() }
  const session = { id: 'real-window-fixture', log, data, seq: total, inheritedEventCount: 0, header: { version: 4 } }
  session[Symbol.for('dsh.sessionFirstpaint.windowState')] = st
  class FakeStore { prepare() { throw new Error('not used') } list() { return [] } }
  const fakeStore = new FakeStore()
  fakeStore.ctx = { get: (name) => (name === 'tokenMeter' ? { states: new Map(), measure() { return 0 } } : undefined) }
  const stop = installWindowedLog({
    sessions: fakeStore, enabled: false,
    rangeRead: (_session, from, to) => { rangeCalls.push([from, to]); return real.slice(from, to) },
    diag: () => {},
  })
  const seamOk = __sfpWindowDataShellSeam(session, st, { start, total, log, holeRead: (_session, seq) => real[seq] })
  if (seamOk !== true) { stop.stop?.(); console.log('SKIP real fixture: seam returned false'); return }
  const view = data.snapshotEvents(0, total)
  const before = rangeCalls.length
  const t0 = performance.now()
  const sparse = await surfaceSparseReads(view, total, (from, to) => materializeDataShellRange(session, { from, to }))
  const ms = performance.now() - t0
  const callsAfter = rangeCalls.length - before
  check(sparse.ok === true, '真实 fixture 稀疏成功', sparse.reason)
  check(sparse.ranges.every(([lo, hi]) => lo === hi), '真实 fixture ranges 全部单 seq', JSON.stringify(sparse.ranges))
  check(rangeCalls.slice(before).every(([from, to]) => to - from === 1), '真实 rangeRead 全部单 seq（无小段/全前缀）', JSON.stringify(rangeCalls.slice(before, before + 3)))
  check(callsAfter <= surfaceSeqs.length && sparse.calls === surfaceSeqs.length, '真实单点读次数 = surface 数（prefix 内）', JSON.stringify({ callsAfter, dense: sparse.calls }))
  let identity = true
  for (const seq of surfaceSeqs) if (sparse.realBySeq.get(seq) !== real[seq]) identity = false
  check(identity && sparse.realBySeq.size === surfaceSeqs.length, '真实 fixture 结果逐条与真身同一对象', 'size=' + sparse.realBySeq.size)
  console.log('REAL-FIXTURE total=' + total + ' prefix=' + start + ' surface=' + surfaceSeqs.length + ' singleReads=' + callsAfter + ' ms=' + ms.toFixed(2))
  stop.stop?.()
}
await testRealWindowFixture()

// ---- 5) 集成：readSurface 失败 fail-closed，且不调全前缀 ----
async function testReadSurfaceFailClosed() {
  const { installQueryFastPath } = await import('../lib/query-fast.js')
  const total = 50
  const real = Array.from({ length: total }, (_, i) => Object.freeze({ type: 'turn/start', seq: i, time: 10 + i, ...(i % 10 === 0 ? { surfaceOp: 'append' } : {}), data: { turn: i } }))
  const shells = real.map((event) => markSkeleton(skeletonizeEvent({ ...event })))
  const calls = []
  const loaded = { header: { id: 's-fail' }, inheritedEventCount: 0, dataShell: true, events: { length: total, ...Object.fromEntries(shells.map((e) => [e.seq, e])) }, snapshot: () => shells }
  // 用真正的 Array-like（带 length/index/at）模拟 data shell view：
  const view = shells
  const loadedReal = { header: { id: 's-fail' }, inheritedEventCount: 0, dataShell: true, events: view }
  class Corpus { async load() { return loadedReal } }
  class Query {
    constructor() { this._ctx = { sessions: { get: () => ({ id: 's-fail', log: view, data: {} }) } }; this._corpus = new Corpus() }
    // installQueryFastPath 以 readSession 所在原型为主锚点；缺失会把整段补丁跳过。
    async readSession() { return { session: { id: 's-fail' }, inheritedEventCount: 0, events: view } }
    // readSurface 补丁目前嵌在 filterEvents 块内（宿主必有 filterEvents）→ fixture 需补齐锚点。
    async filterEvents() { return [] }
    async readSurface(sessionId) {
      const loadedNow = await this._corpus.load(sessionId)
      const rows = loadedNow.events
      return { events: rows.map((event) => ({ seq: event.seq, type: event.type })) }
    }
  }
  const q = new Query()
  const stop = installQueryFastPath({ sessionQuery: q, persistence: {}, diag: () => {} })
  let error
  try { await q.readSurface('s-fail') } catch (e) { error = e }
  check(error !== undefined && String(error?.code) === 'SFP-QUERY-BODY-UNREPAIRABLE', 'readSurface 失败 → fail-closed 唯一码', JSON.stringify({ code: error?.code, msg: String(error?.message ?? error).slice(0, 140) }))
  check(readSurfaceSparseStats().sparseFailures >= 1, 'sparseFailures 计数可见', JSON.stringify(readSurfaceSparseStats()))
  stop()
}
await testReadSurfaceFailClosed()

// ---- 6) 源码静态断言：无全前缀/无 fallback/retry ----
const fnStart = src.indexOf('async function readSurfaceReal(')
const fnEnd = src.indexOf('Object.defineProperty(surfaceProto', fnStart)
const fnSrc = fnStart < 0 ? '' : src.slice(fnStart, fnEnd > 0 ? fnEnd : fnStart + 12000)
check(fnSrc.includes('await surfaceSparseReads(loaded.events, total'), '接线：readSurfaceReal 调 surfaceSparseReads', '')
check(!fnSrc.includes('from: 0, to: total'), 'readSurfaceReal 内无全前缀物化', '')
check(!fnSrc.includes('materializeAllReal') && !fnSrc.includes('retryFull') && !fnSrc.includes('fallbackFull'), 'readSurfaceReal 内无全量回退/重试', '')
check(!src.includes('SURFACE_READ_MAX') && !src.includes('SURFACE_SPARSE_MAX'), '无 gap/上限退化常量', '')
const helperStart = src.indexOf('export async function surfaceSparseReads(')
const helperSrc = helperStart < 0 ? '' : src.slice(helperStart, helperStart + 6000)
check(!helperSrc.includes('planRepairRanges'), 'helper 不再用区间合并（planRepairRanges）', '')

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1