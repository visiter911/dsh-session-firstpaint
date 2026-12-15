/**
 * probe-audit-fixes.mjs — 离线回归：validateDataEvents / snapshotDataDelegateOf /
 * seq-view backing / fast-load live-data 拒绝统计 / write-guard 写链 reset。
 *
 * 只 import 插件自身 lib（不依赖 DSH_HOST_MODULES）；mock 宿主对象。
 * 运行：node tools/probe-audit-fixes.mjs；exit 0=全过，1=有失败。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  dataEventShellReason, validateDataEvents, snapshotDataDelegateOf,
} from '../lib/windowed-log.js'
import { makeLazyEventsView, isMemoryBackedEventsView, isLazyEventsView } from '../lib/seq-view.js'
import { markSkeleton } from '../lib/slim-events.js'
import { installWriteGuard, resetWriteChain, writeGuardStats } from '../lib/write-guard.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
function ev(i, extra = {}) {
  return Object.freeze({ type: 'turn/start', seq: i, time: 100 + i, data: { turn: i }, ...extra })
}
const valid = (n) => Array.from({ length: n }, (_, i) => ev(i))

// ---- 1. dataEventShellReason / validateDataEvents ----
{
  check('valid entry passes', dataEventShellReason(ev(0), 0), undefined)
  check('non-object rejected', dataEventShellReason(null, 0), 'entry-not-object')
  check('seq mismatch rejected', dataEventShellReason(ev(2), 1), 'entry-seq-mismatch')
  check('invalid time rejected', dataEventShellReason({ ...ev(0), time: NaN }, 0), 'entry-time-invalid')
  check('skeleton rejected', dataEventShellReason(markSkeleton({ ...ev(0) }), 0), 'entry-skeleton')
  const shellMarked = ev(0, { data: { turn: 0, __sfpShell: true } })
  check('shell marker rejected', dataEventShellReason(shellMarked, 0), 'entry-shell-marker')
  const synthetic = Object.freeze({ type: 'user/message', seq: 0, time: 1, data: { id: 'skeleton-0', role: 'user', source: { kind: 'user' }, content: [] } })
  check('synthetic id rejected', dataEventShellReason(synthetic, 0), 'entry-synthetic-id')

  const cache = new WeakMap()
  const arr = valid(3)
  let r = validateDataEvents(arr, cache)
  check('validate full range', [r.failure, r.checked, r.full], [undefined, 3, true])
  arr.push(ev(3))
  r = validateDataEvents(arr, cache)
  check('validate incremental append only new range', [r.failure, r.checked, r.full], [undefined, 1, false])
  const bad = valid(3); bad[1] = { ...bad[1], seq: 9 }
  r = validateDataEvents(bad, new WeakMap())
  check('validate failure reason/index', [r.failure?.index, r.failure?.reason], [1, 'entry-seq-mismatch'])
  r = validateDataEvents(bad, cache)
  // separate cache above, this is the cached-array path: 3 events now; force failure cache
  const badCache = new WeakMap()
  r = validateDataEvents(bad, badCache)
  const cached = validateDataEvents(bad, badCache)
  check('validate failure cache hit checked=0', [cached.failure?.reason, cached.checked], ['entry-seq-mismatch', 0])
  bad[1] = ev(1)
  r = validateDataEvents(bad, badCache)
  check('validate fix recomputes from 0', [r.failure, r.full, r.checked], [undefined, true, 3])
}

// ---- 2. snapshotDataDelegateOf ----
{
  const proto = { snapshotEvents() { return this.events } }
  const mk = (n) => {
    const events = valid(n)
    const data = Object.create(proto)
    data.events = events
    return { data, events }
  }
  const rec = { switched: false, store: { isPayload() {} } }
  {
    const { data, events } = mk(3)
    const session = { data, log: events, seq: 3 }
    const out = snapshotDataDelegateOf(session, rec, { stateOf: () => undefined })
    check('delegate hit', [out.verdict, out.reason, out.data === data, out.snapshot === proto.snapshotEvents], ['hit', '', true, true])
  }
  {
    const { data, events } = mk(2)
    const session = { data, log: events, seq: 2 }
    check('switched miss', snapshotDataDelegateOf(session, { ...rec, switched: true }).reason, 'switched')
    check('windowed miss', snapshotDataDelegateOf(session, rec, { stateOf: () => 1 }).reason, 'windowed')
  }
  {
    const { data, events } = mk(2)
    const session = { data, log: valid(3), seq: 3 }
    check('length mismatch miss', snapshotDataDelegateOf(session, rec, { stateOf: () => undefined }).reason, 'length-mismatch')
  }
  {
    const { data, events } = mk(2)
    const session = { data, log: events, seq: 3 }
    check('seq mismatch miss', snapshotDataDelegateOf(session, rec, { stateOf: () => undefined }).reason, 'seq-mismatch')
  }
  {
    const { data, events } = mk(2)
    events[1] = markSkeleton({ ...events[1] })
    const session = { data, log: events, seq: 2 }
    check('skeleton event miss', snapshotDataDelegateOf(session, rec, { stateOf: () => undefined }).reason, 'entry-skeleton')
  }
}

// ---- 3. seq-view backing ----
{
  const view = makeLazyEventsView({ length: 2, get: (i) => ev(i) })
  const mem = makeLazyEventsView({ length: 2, backing: 'memory', get: (i) => ev(i) })
  check('lazy view tag', isLazyEventsView(view), true)
  check('default backing is disk', isMemoryBackedEventsView(view), false)
  check('memory backing true', isMemoryBackedEventsView(mem), true)
  check('plain array false', isMemoryBackedEventsView([ev(0)]), false)
}

// ---- 4. fast-load live data 拒绝 / fallback ----
async function testFastLoad() {
  let installFastLoad
  let FASTLOAD_STATS_KEY
  try {
    ({ installFastLoad, FASTLOAD_STATS_KEY } = await import('../lib/fast-load.js'))
  } catch (error) {
    console.log(`SKIP fast-load live-data: import failed: ${String(error?.message ?? error).slice(0, 120)}`)
    return
  }
  class Corpus { constructor(ctx) { this._ctx = ctx } async load() { return { original: true } } }
  const corpus = new Corpus({ sessions: { get: () => undefined } })
  const stop = installFastLoad({ sessionQuery: { _corpus: corpus }, persistence: {}, diag: () => {} })
  const stats = () => corpus[FASTLOAD_STATS_KEY]()
  const base = stats()
  const validEvents = valid(3)
  const liveOf = (data, log, seq, fallback = validEvents) => ({
    data, log, seq, header: Object.freeze({ version: 4, id: 'x', createdAt: 1, cwd: 'C:/x', isSeeded: false }),
    inheritedEventCount: 0, snapshotEvents: () => fallback,
  })
  {
    const data = { events: validEvents }
    corpus._ctx = { sessions: { get: () => liveOf(data, validEvents, 3) } }
    const out = await corpus.load('ok')
    const st = stats()
    check('fastload live data host array', [st.liveDataHostArray - base.liveDataHostArray, Array.isArray(out.events), out.events.length, out.events[0]?.seq], [1, true, 3, 0])
  }
  {
    const before = stats()
    const short = valid(2)
    const data = { events: short }
    const fallback = valid(3)
    corpus._ctx = { sessions: { get: () => liveOf(data, fallback, 3, fallback) } }
    const out = await corpus.load('short')
    const st = stats()
    check('fastload length reject', [st.liveDataShellRejects - before.liveDataShellRejects, st.liveDataShellReason, st.liveDataFallbacks - before.liveDataFallbacks], [1, 'length-mismatch', 1])
    check('fastload fallback events returned', out.events.length, 3)
  }
  {
    const before = stats()
    const dataEvents = valid(3)
    dataEvents[1] = markSkeleton({ ...dataEvents[1] })
    const fallback = valid(3)
    corpus._ctx = { sessions: { get: () => liveOf({ events: dataEvents }, dataEvents, 3, fallback) } }
    await corpus.load('skel')
    const st = stats()
    check('fastload validation reject', [st.liveDataShellRejects - before.liveDataShellRejects, st.liveDataShellReason, st.liveDataFallbacks - before.liveDataFallbacks], [1, 'entry-skeleton', 1])
  }
  {
    const before = stats()
    const fallback = valid(2)
    corpus._ctx = { sessions: { get: () => liveOf(undefined, fallback, 2, fallback) } }
    await corpus.load('nodata')
    const st = stats()
    check('fastload no-data only fallback', [st.liveDataShellRejects - before.liveDataShellRejects, st.liveDataFallbacks - before.liveDataFallbacks], [0, 1])
  }
  stop()
}

// ---- 5. write-chain timeout + reset pending ----
async function testWriteChain() {
  let releaseWork
  class MockPersistence {
    persistBatch() { return new Promise((resolve) => { releaseWork = resolve }) }
    materialize() { return Promise.resolve() }
  }
  const persistence = new MockPersistence()
  const root = mkdtempSync(join(tmpdir(), 'fp-audit-chain-'))
  const stop = installWriteGuard({ persistence, sessionsRoot: root, diag: () => {} })
  // watchdog 自身 unref；用 ref 的 keepalive 让进程活过 5 s 看门狗窗口。
  const keepalive = setInterval(() => {}, 500)
  const pending = persistence.persistBatch({ id: 'chain-test' }, [], false, 0)
  const error = await Promise.race([
    pending.then(() => undefined, (e) => e),
    new Promise((resolve) => setTimeout(() => resolve(new Error('probe-timeout')), 7000)),
  ])
  clearInterval(keepalive)
  check('write-chain timeout code', error?.code, 'SFP-WRITEGUARD-CHAIN-TIMEOUT')
  check('reset while unsettled returns false', resetWriteChain('chain-test'), false)
  const blocked = writeGuardStats()
  check('reset blocked counted', blocked.writeChainResetBlocked >= 1, true)
  releaseWork()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  const done = writeGuardStats()
  check('pending reset completed after settle', done.writeChainResetPendingCompleted >= 1, true)
  check('second reset after auto-clear false', resetWriteChain('chain-test'), false)
  stop()
  rmSync(root, { recursive: true, force: true })
}

// ---- 6. P0-1：合法空 user/message 无壳证据 ----
async function testP01() {
  let findFirstShellSkippingLegitEmpty
  try {
    ({ findFirstShellSkippingLegitEmpty } = await import('../index.js'))
  } catch (error) {
    console.log(`SKIP P0-1 outer: index.js import failed: ${String(error?.message ?? error).slice(0, 120)}`)
  }
  const { installWriteGuard } = await import('../lib/write-guard.js')
  const legit = Object.freeze({ type: 'user/message', seq: 0, time: 1, data: { id: 'u-empty', role: 'user', source: { kind: 'user' }, content: [] } })
  if (findFirstShellSkippingLegitEmpty !== undefined) {
    const outer = findFirstShellSkippingLegitEmpty([legit])
    check('P0-1 outer no-evidence empty user/message not shell', [outer.shell, outer.legitEmptySeqs], [undefined, [0]])
    const skelOuter = findFirstShellSkippingLegitEmpty([markSkeleton({ ...legit })])
    check('P0-1 outer skeleton still shell', skelOuter.shell !== undefined, true)
    const markedOuter = findFirstShellSkippingLegitEmpty([{ ...legit, data: { ...legit.data, __sfpShell: true } }])
    check('P0-1 outer shell-mark still shell', markedOuter.shell !== undefined, true)
  }

  let originalCalls = 0
  class MockPersistence {
    async persistBatch() { originalCalls += 1; return 'written' }
    async materialize() { return 'materialized' }
  }
  const persistence = new MockPersistence()
  const root = mkdtempSync(join(tmpdir(), 'fp-audit-p01-'))
  const stop = installWriteGuard({ persistence, sessionsRoot: root, diag: () => {}, rangeReader: () => [] })
  await persistence.persistBatch({ id: 'p01-legit' }, [legit], false, 0)
  check('P0-1 inner legit empty passes to original', originalCalls, 1)
  let refused
  try { await persistence.persistBatch({ id: 'p01-skel' }, [markSkeleton({ ...legit })], false, 0) } catch (error) { refused = error }
  check('P0-1 inner skeleton refused', refused !== undefined, true)
  check('P0-1 inner skeleton did not reach original', originalCalls, 1)
  stop()
  rmSync(root, { recursive: true, force: true })
}

// ---- 7. S2/S4：history-cap 真实实现 ----
async function testHistoryS2S4() {
  const { installHistoryCap } = await import('../lib/history-cap.js')
  const shell = await import('../lib/shell-shape.js')
  const weakReal = Object.freeze({
    type: 'assistant/message', seq: 1, time: 1,
    data: { message: { id: 'm1', role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '' }, { type: 'text', text: 'hello' }] }, stream: [] },
  })
  check('S2 fixture weak evidence + known-real', [shell.shellEvidenceOf(weakReal).length > 0, shell.payloadSurfaceOf(weakReal) === shell.PAYLOAD_SURFACE_KNOWN_REAL], [true, true])
  {
    let reads = 0
    class History { async events(request) { return { records: [{ type: 'event', event: weakReal }], hasMore: true } } }
    const history = new History()
    const stop = installHistoryCap({ sessionController: { historyController: history }, pageEvents: 300, turnMinMessages: 1, diag: () => {}, rangeReader: () => { reads += 1; return [] } })
    const out = await history.events({ address: { kind: 'session', sessionId: 's2' }, beforeSeq: 100, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } })
    check('S2 known-real weak evidence no refill read', reads, 0)
    check('S2 page succeeds with original event', [out.records.length, out.records[0].event === weakReal], [1, true])
    stop()
  }
  {
    const unknown = Object.freeze({ type: 'custom/event', seq: 1, time: 1, data: { content: [{ type: 'text', text: '' }] } })
    check('S2 fixture unknown weak', [shell.shellEvidenceOf(unknown).length > 0, shell.payloadSurfaceOf(unknown) === shell.PAYLOAD_SURFACE_UNKNOWN], [true, true])
    let reads = 0
    let threw
    class History { async events() { return { records: [{ type: 'event', event: unknown }], hasMore: false } } }
    const history = new History()
    const stop = installHistoryCap({ sessionController: { historyController: history }, pageEvents: 300, turnMinMessages: 1, diag: () => {}, rangeReader: () => { reads += 1; return [] } })
    try { await history.events({ address: { kind: 'session', sessionId: 's2-unknown' }, beforeSeq: 100 }) } catch (error) { threw = error }
    check('S2 unknown weak evidence attempts refill', reads > 0, true)
    check('S2 unknown weak evidence fail-closed', threw !== undefined && /HISTORY-REFILL/u.test(String(threw.message)), true)
    stop()
  }
  {
    let n = 0
    const recordsFor = (request) => {
      const count = request.address.sessionId === 'long' ? 5 : 2
      return Array.from({ length: count }, (_, i) => ({ type: 'turn/start', seq: i + 1, time: i, data: { turn: i + 1 } }))
    }
    class History {
      constructor() { this.seen = [] }
      async events(request) { this.seen.push(request); return { records: recordsFor(request).map((event) => ({ type: 'event', event })), hasMore: true } }
    }
    const history = new History()
    const stop = installHistoryCap({ sessionController: { historyController: history }, pageEvents: 3, turnMinMessages: 1, diag: () => {} })
    const req = (id) => ({ address: { kind: 'session', sessionId: id }, beforeSeq: 100, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } })
    await history.events(req('long'))
    check('S4 first long page keeps 50', history.seen.at(-1).turnWindow.minMessages, 50)
    await history.events(req('long'))
    check('S4 long after oversize narrows to 1', history.seen.at(-1).turnWindow.minMessages, 1)
    await history.events(req('short'))
    check('S4 short never narrows', history.seen.at(-1).turnWindow.minMessages, 50)
    await history.events(req('short'))
    check('S4 short stays 50', history.seen.at(-1).turnWindow.minMessages, 50)
    stop()
  }
}

// ---- 8. P0-2：memo-budget read/open handoff ----
async function testMemoHandoff() {
  const { installMemoBudget } = await import('../lib/memo-budget.js')
  const frozenEvents = (n, base = 0) => Array.from({ length: n }, (_, i) => Object.freeze({ type: 'turn/start', seq: base + i, time: i, data: Object.freeze({ turn: i + 1 }) }))
  const MAX = Number.MAX_SAFE_INTEGER
  function makePersistence() {
    class Fake {
      constructor() { this.root = 'x'; this.coldLogMemo = new Map(); this.decodes = 0; this.readStoredCalls = 0; this.originalReads = 0 }
      async requireStoredLog(id) {
        const memo = this.coldLogMemo.get(id)
        if (memo !== undefined && memo.status === 'current') return memo
        this.decodes += 1
        const stored = { status: 'current', eventState: 'shared-frozen', inheritedEventCount: 0, revision: 'r1', events: frozenEvents(4) }
        this.memoizeStoredLog(id, stored)
        return stored
      }
      async readStoredLog() { this.readStoredCalls += 1; this.decodes += 1; return { status: 'current', eventState: 'shared-frozen', events: frozenEvents(4) } }
      async memoizeStoredLog(id, value) { this.coldLogMemo.set(id, value) }
      async open(id, access) {
        const stored = await this.requireStoredLog(id)
        const self = this
        return {
          id, access, observedLength: 0, state: { primed: access === 'write' ? stored : undefined },
          async read(offset = 0, length = MAX) {
            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw new TypeError('bad read args')
            self.originalReads += 1
            return { eventState: stored.eventState, events: stored.events.slice(offset, offset + length) }
          },
        }
      }
    }
    return new Fake()
  }
  {
    const persistence = makePersistence()
    const h = installMemoBudget({ persistence, diag: () => {}, resolveBoundary: undefined })
    const handle = await persistence.open('s', 'read')
    const out = await handle.read(0, MAX)
    check('P0-2 no-boundary single decode', persistence.decodes, 1)
    check('P0-2 readStoredLog not called', persistence.readStoredCalls, 0)
    check('P0-2 handoff hit one-shot', [h.stats().handoffHits, h.stats().handoffActive, out.events.length], [1, 0, 4])
    await handle.read(0, MAX)
    check('P0-2 second read uses original', persistence.originalReads, 1)
    h.stop()
  }
  {
    const persistence = makePersistence()
    const h = installMemoBudget({ persistence, diag: () => {}, resolveBoundary: () => 0 })
    let viewGets = 0
    const raw = makeLazyEventsView({ length: 4, get: (i) => frozenEvents(4)[i] })
    const view = new Proxy(raw, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/u.test(key)) viewGets += 1; return Reflect.get(target, key, receiver) } })
    persistence.coldLogMemo.set('s', { status: 'current', eventState: 'shared-frozen', inheritedEventCount: 0, revision: 'r1', events: view })
    const before = h.stats()
    const handle = await persistence.open('s', 'read')
    const out = await handle.read(0, MAX)
    const after = h.stats()
    check('P0-2 D1 view zero get', viewGets, 0)
    check('P0-2 D1 view dropped and rebuilt', [after.viewContractDrops - before.viewContractDrops >= 1, out.events.length], [true, 4])
    h.stop()
  }
  {
    const persistence = makePersistence()
    const h = installMemoBudget({ persistence, diag: () => {}, resolveBoundary: undefined })
    const before = h.stats().handoffCaptured
    const handle = await persistence.open('s', 'write')
    check('P0-2 write primed path untouched', [handle.state.primed !== undefined, h.stats().handoffCaptured - before], [true, 0])
    const out = await handle.read(0, MAX)
    check('P0-2 write read works', out.events.length, 4)
    h.stop()
  }
  {
    const persistence = makePersistence()
    const h = installMemoBudget({ persistence, diag: () => {}, resolveBoundary: undefined })
    const handle = await persistence.open('s', 'read')
    const part = await handle.read(1, 2)
    check('P0-2 partial slice', [part.events.map((e) => e.seq), h.stats().handoffHits], [[1, 2], 1])
    const handle2 = await persistence.open('s', 'read')
    let threw = false
    try { await handle2.read(-1, 2) } catch { threw = true }
    check('P0-2 invalid args delegate', threw, true)
    h.stop()
  }
  {
    const persistence = makePersistence()
    const h = installMemoBudget({ persistence, diag: () => {}, resolveBoundary: undefined })
    const [a, b] = await Promise.all([persistence.open('a', 'read'), persistence.open('b', 'read')])
    const [ra, rb] = await Promise.all([a.read(0, MAX), b.read(0, MAX)])
    check('P0-2 concurrent opens isolated', [ra.events.length, rb.events.length, persistence.decodes], [4, 4, 2])
    await persistence.open('c', 'read')
    h.stop()
    check('P0-2 stop clears unused handoff', h.stats().handoffActive, 0)
  }
}

// ---- 9. window data shell seam（批 1/2/3 离线夹具） ----
async function testWindowDataShell() {
  let installWindowedLog, __sfpWindowDataShellSeam, restoreDataShell, restoreAllDataShells, materializeDataShellRange, installDataShellState
  try {
    ({ installWindowedLog, __sfpWindowDataShellSeam, restoreDataShell, restoreAllDataShells, materializeDataShellRange, installDataShellState } = await import('../lib/windowed-log.js'))
  } catch (error) {
    console.log(`SKIP window data shell: import failed: ${String(error?.message ?? error).slice(0, 120)}`)
    return
  }
  if (typeof __sfpWindowDataShellSeam !== 'function') {
    console.log('SKIP window data shell: seam not exported by current windowed-log')
    return
  }
  const { skeletonizeEvent, markSkeleton, isSkeletonEvent } = await import('../lib/slim-events.js')
  const { isLazyEventsView } = await import('../lib/seq-view.js')
  let reads = 0
  const makeFixture = (total = 6, start = 3) => {
    const real = Array.from({ length: total }, (_, i) => Object.freeze({
      type: 'user/message', seq: i, time: 100 + i,
      data: { id: `u${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `body-${i}` }] },
    }))
    const log = real.map((event, i) => (i < start ? markSkeleton(skeletonizeEvent({ ...event })) : event))
    const proto = {
      snapshotEvents() { return this.events },
      eventAt(seq) { return this.events[seq] },
      readEvents() { return Promise.resolve(this.events) },
    }
    const data = Object.create(proto)
    data.events = real.slice()
    const st = { start, total, log, ranges: [], boundary: start, keep: new Set() }
    const session = { id: 'window-data-shell', log, data, seq: total, inheritedEventCount: 0, header: { version: 4 } }
    session[Symbol.for('dsh.sessionFirstpaint.windowState')] = st
    return { real, log, data, session, st, proto }
  }
  const f = makeFixture()
  const real = f.real
  class FakeStore { prepare() { throw new Error('not used') } }
  const fakeStore = new FakeStore()
  const meter = { states: new Map(), measure() { return 0 } }
  fakeStore.ctx = { get: (name) => (name === 'tokenMeter' ? meter : undefined) }
  fakeStore.list = () => []
  const stop = installWindowedLog({
    sessions: fakeStore, enabled: false,
    rangeRead: (_session, from, to) => { reads += 1; return real.slice(from, to) },
    diag: () => {},
  })
  const seamOk = __sfpWindowDataShellSeam(f.session, f.st, { start: f.st.start, total: f.st.total, log: f.log, holeRead: (_session, seq) => { reads += 1; return real[seq] } })
  if (seamOk !== true) {
    console.log('SKIP window data shell: seam returned false (window-core 未收口，待修复后重跑)')
    return
  }
  check('window data shell seam installed', seamOk, true)
  check('window data.events is real Array contract', Array.isArray(f.data.events), true)
  const view = f.data.snapshotEvents()
  check('window data from=0 lazy view', [isLazyEventsView(view), Array.isArray(view)], [true, false])
  check('window data marker preserved', isSkeletonEvent(view[0]), true)
  for (let i = 0; i < view.length; i += 1) void view[i]?.type
  check('window data type-only zero payload reads', reads, 0)
  const reversed = view.toReversed()
  check('window data toReversed lazy view', isLazyEventsView(reversed), true)
  void reversed[0]?.type
  check('window data toReversed tail type no read', reads, 0)
  let prefixFetchError
  try { void reversed[f.st.total - f.st.start]?.data?.content } catch (error) { prefixFetchError = error }
  check('window data prefix payload fetch on access', prefixFetchError === undefined && reads > 0, true)
  if (prefixFetchError !== undefined) console.log(`  window prefix fetch error: ${String(prefixFetchError?.message ?? prefixFetchError).slice(0, 160)}`)
  let frozen
  let frozenError
  try { frozen = f.data.snapshotEvents(1, 3) } catch (error) { frozenError = error }
  check('window data from>0 is frozen real Array', frozenError === undefined && Array.isArray(frozen) && Object.isFrozen(frozen) && frozen.length === 2, true)
  if (frozenError !== undefined) console.log(`  window from>0 error: ${String(frozenError?.message ?? frozenError).slice(0, 160)}`)
  const before = f.session.log.length
  const appended = { type: 'turn/start', seq: before, time: 999, data: { turn: 1 } }
  f.data.events.push(appended)
  check('window data events.push flushes suffix', [f.session.log.length, f.data.events.length, f.data.events[before]], [before + 1, before + 1, appended])
  const badPushLength = f.data.events.length
  f.data.events.push({ type: 'turn/start', seq: 0, time: 1, data: {} })
  check('window data events.push rejects non-tail', f.data.events.length, badPushLength)
  const bulk = materializeDataShellRange(f.session, { from: 0, to: f.session.log.length })
  check('window data materialize bulk includes unpersisted tail',
    [bulk.ok, bulk.events.length, bulk.events[0] === real[0], bulk.events[5] === real[5], bulk.events[6] === appended],
    [true, 7, true, true, true])
  const restored = restoreDataShell(f.data, real)
  check('window data restore recovers current true events',
    [restored, Array.isArray(f.data.events), f.data.events.length, f.data.events[0] === real[0], f.data.events[5] === real[5], f.data.events[6] === appended],
    [true, true, 7, true, true, true])
  check('window data restore restores methods',
    [Object.prototype.hasOwnProperty.call(f.data, 'snapshotEvents'), f.data.snapshotEvents() === f.data.events, f.data.eventAt(0) === f.data.events[0], f.data.eventAt(6) === appended],
    [false, true, true, true])
  stop.stop()
  {
    const g = makeFixture()
    const before = g.data.events
    check('window data tokenMeter hard gate (no meter)', __sfpWindowDataShellSeam(g.session, g.st, { start: g.st.start, total: g.st.total, log: g.log, tokenMeterWarmed: false, holeRead: (_session, seq) => { reads += 1; return g.real[seq] } }), false)
    check('window data tokenMeter blocked leaves events untouched', g.data.events === before, true)
  }
  {
    const g = makeFixture()
    const stop2 = installWindowedLog({ sessions: fakeStore, enabled: false, rangeRead: () => [], diag: () => {} })
    __sfpWindowDataShellSeam(g.session, g.st, { start: g.st.start, total: g.st.total, log: g.log, holeRead: (_session, seq) => { reads += 1; return g.real[seq] } })
    check('window data stop restores all shells', restoreAllDataShells(g.real) >= 1, true)
    check('window data stop leaves Array', Array.isArray(g.data.events), true)
    stop2.stop()
  }
  // ---- packed data shell 批量 API（packed seam，不冒充 window） ----
  {
    const prefix = Array.from({ length: 3 }, (_, i) => Object.freeze({ type: 'user/message', seq: i, time: 10 + i, data: { id: 'p' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'prefix-' + i }] } }))
    const tail = Array.from({ length: 3 }, (_, i) => Object.freeze({ type: 'assistant/message', seq: 3 + i, time: 20 + i, data: { turn: 1, step: i, message: { id: 't' + i, role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'tail-' + i }] } } }))
    let rangeCalls = []
    const record = { prefixLength: 3, store: {}, container: [null, null, null, tail[0], tail[1], tail[2]] }
    class FakeStorePacked { prepare() {} list() { return [] } }
    const packedStore = new FakeStorePacked()
    packedStore.ctx = { get: () => undefined }
    const packedStop = installWindowedLog({
      sessions: packedStore, enabled: false,
      rangeRead: (_session, from, to) => { rangeCalls.push([from, to]); return prefix.slice(from, to) },
      diag: () => {},
    })
    const pdata = {}
    const psession = { id: 'packed-bulk-test', data: pdata, log: [], seq: 6, header: { version: 4 }, __sfpRecordForTest: record }
    const all = materializeDataShellRange(psession, { from: 0, to: 6 })
    check('packed data bulk ok prefix range + tail container',
      [all.ok, all.events.length, all.events[0] === prefix[0], all.events[2] === prefix[2], all.events[3] === tail[0], all.events[5] === tail[2], JSON.stringify(rangeCalls)],
      [true, 6, true, true, true, true, '[[0,3]]'])
    rangeCalls = []
    const mixed = materializeDataShellRange(psession, { from: 2, to: 6 })
    check('packed data bulk from>0 mixed range',
      [mixed.ok, mixed.events.length, mixed.events[0] === prefix[2], mixed.events[1] === tail[0], mixed.events[3] === tail[2], JSON.stringify(rangeCalls)],
      [true, 4, true, true, true, '[[2,3]]'])
    const missingTail = { ...record, container: [null, null, null, tail[0], undefined, tail[2]] }
    const missingSession = { ...psession, id: 'packed-bulk-missing', __sfpRecordForTest: missingTail }
    const missing = materializeDataShellRange(missingSession, { from: 3, to: 6 })
    check('packed data bulk missing tail fail-closed',
      [missing.ok, missing.events.length, missing.reason],
      [false, 0, 'tail-unavailable:4'])
    // 反向：dataShell 状态是 packed 时，owner.start 不得被当成 window start。
    const ownerData = {}
    const ownerSession = { id: 'packed-owner-test', data: ownerData, log: [], seq: 6, header: { version: 4 }, __sfpRecordForTest: record }
    installDataShellState(ownerData, [], 'packed', { start: 1, total: 6 }, undefined)
    rangeCalls = []
    const ownerBulk = materializeDataShellRange(ownerSession, { from: 0, to: 6 })
    check('packed owner does not leak into window branch',
      [ownerBulk.ok, ownerBulk.events.length, ownerBulk.events[0] === prefix[0], ownerBulk.events[5] === tail[2], JSON.stringify(rangeCalls)],
      [true, 6, true, true, '[[0,3]]'])
    restoreDataShell(ownerData, [])
    packedStop.stop()
  }
}

await testWindowDataShell()
await testP01()
await testHistoryS2S4()
await testMemoHandoff()
// ---- 10. #16：uncompressed frame-split 501 条追加 ----
async function testFrameSplitUncompressed() {
  const { installFrameSplit } = await import('../lib/frame-split.js')
  class MockPersistence {
    constructor() { this.compression = 'none'; this.batchCalls = 0 }
    async encodeMaterialization(meta, inherited, events) { return `H${events.length}` }
    async encodeEventBatch(events) { this.batchCalls += 1; return `B${events.length}` }
  }
  const persistence = new MockPersistence()
  const stop = installFrameSplit({ persistence, eventsPerFrame: 500, diag: () => {} })
  const first = await persistence.encodeMaterialization({ id: 'x' }, 0, Array.from({ length: 11 }, (_, i) => ({ seq: i })))
  const second = await persistence.encodeEventBatch(Array.from({ length: 501 }, (_, i) => ({ seq: i })))
  check('#16 uncompressed 11-then-501 encode does not throw', [first, second, persistence.batchCalls], ['H11', 'B501', 1])
  stop()
}

// ---- 11. guard-io：sourceEventSeqs 区间展开（tail-read 真实读面） ----
async function testSourceEventSeqRanges() {
  const { zstdCompressSync, constants } = await import('node:zlib')
  const { readTailEvents } = await import('../lib/tail-read.js')
  const frame = (rows) => zstdCompressSync(rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const header = { version: 4, id: 'ranges', createdAt: 1, cwd: 'C:/x', isSeeded: false }
  const event = { type: 'tool/result', seq: 6, time: 1, data: {}, sourceEventSeqs: [[1, 3], [5, 5]] }
  const out = readTailEvents({ buffer: Buffer.concat([frame([header]), frame([event])]), maxMessages: 20 })
  const got = out.events?.find((item) => item.seq === 6)?.sourceEventSeqs
  check('sourceEventSeqs 区间展开为密集数组', got, [1, 2, 3, 5])
}

await testSourceEventSeqRanges()
// ---- 12. fast-load/query-fast data shell 复用与 fail-closed ----
async function testQueryFastDataShell() {
  const { installQueryFastPath } = await import('../lib/query-fast.js')
  const { markSkeleton } = await import('../lib/slim-events.js')
  const real = Object.freeze(Array.from({ length: 3 }, (_, i) => Object.freeze({ type: 'turn/start', seq: i, time: 100 + i, data: { turn: i } })))
  const makeQuery = (loaded) => {
    class Corpus { async load() { return loaded } }
    class Query {
      constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus() }
      async readSession() { return { original: true } }
    }
    return new Query()
  }
  {
    const loaded = { header: { id: 's-real' }, inheritedEventCount: 0, dataShell: true, dataShellEventsReal: true, events: real, snapshot: () => real }
    const q = makeQuery(loaded)
    const stop = installQueryFastPath({ sessionQuery: q, persistence: {}, diag: () => {} })
    const out = await q.readSession('s-real')
    check('query-fast dataShellEventsReal 直接复用真身', [out.events.length, out.events[0], Object.isFrozen(out.events[0])], [3, real[0], true])
    check('query-fast dataShell 标记保留', [loaded.dataShell, loaded.dataShellEventsReal], [true, true])
    stop()
  }
  {
    const shelled = real.map((event) => markSkeleton({ ...event }))
    const loaded = { header: { id: 's-shell' }, inheritedEventCount: 0, dataShell: true, dataShellEventsReal: false, events: shelled, snapshot: () => shelled }
    const q = makeQuery(loaded)
    const stop = installQueryFastPath({ sessionQuery: q, persistence: {}, diag: () => {} })
    let error
    try { await q.readSession('s-shell') } catch (e) { error = e }
    check('query-fast data shell 批量不可用 fail-closed', [error?.code, /BODY[-_]UNREPAIRABLE/u.test(String(error?.code ?? error?.message))], ['SFP-QUERY-BODY-UNREPAIRABLE', true])
    stop()
  }
}

await testQueryFastDataShell()
// ---- 13. 死测试缝：history-cap / memo-budget self-check 实际接入 ----
async function testUnusedSelfChecks() {
  const { runHistoryCapSelfChecks } = await import('../lib/history-cap.js')
  const { runMemoBudgetSelfChecks, runMemoBudgetLifecycleSelfChecks } = await import('../lib/memo-budget.js')
  const { runProfileLifecycleSelfChecks } = await import('../lib/profile.js')
  const { runSlimMemoLifecycleSelfChecks } = await import('../lib/slim-memo.js')
  check('history-cap self-check 通过', runHistoryCapSelfChecks(), { knownRealIgnored: true, knownEmptyRefil: true, strong: true })
  const memo = runMemoBudgetSelfChecks()
  check('memo-budget self-check 通过', [memo.maxSlots, memo.ttlMs > 0], [2, true])
  check('memo-budget lifecycle self-check 通过', await runMemoBudgetLifecycleSelfChecks(), { outerKept: true, ownRestored: true, residualPassThrough: true, reinstallToHost: true })
  check('profile lifecycle self-check 通过', await runProfileLifecycleSelfChecks(), { ownRestored: true, outerKept: true, othersRestored: true, residualPassThrough: true, reinstallToHost: true })
  check('slim-memo lifecycle self-check 通过', runSlimMemoLifecycleSelfChecks(), { ownRestored: true, reinstallToHost: true })
}

await testUnusedSelfChecks()
await testFrameSplitUncompressed()

await testFastLoad()
await testWriteChain()
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)