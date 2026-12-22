#!/usr/bin/env node
/**
 * probe-snapshotlive-wire.mjs — 宿主 snapshotLive 的消费者分流是否真的接上。
 *
 * 场景：window data shell（data.events 是壳 + data.snapshotEvents(0,total) 返回惰性视图，
 * 元素是带 payload getter 的惰性契约事件）。宿主原 `SessionCorpus.load` 的 live 分支
 * 会 `session.snapshotEvents().map(structuredClone)`（snapshotLive）→ 逐条触发 payload getter
 * → holeRead/fetchSeq 每个前缀事件一次。
 *
 * 接线：`installFastLoad` 接管 `SessionCorpus.load`，data shell 分支只返回 lazy 视图 +
 * dataShell 标记（0 读盘）；`installQueryFastPath` 的 readSession 再按需单点物化。
 * 本探针断言：装了 fast-load 后 snapshotLive 不再被调用；卸掉后它又逐条触发（证明区分确实靠这条线）。
 *
 * 运行：node tools/probe-snapshotlive-wire.mjs
 */
import { pathToFileURL } from 'node:url'

const ROOT = new URL('../', import.meta.url).href
const imp = (rel) => import(new URL(rel, ROOT).href)
const { installWindowedLog, __sfpWindowDataShellSeam } = await imp('lib/windowed-log.js')
const { installFastLoad } = await imp('lib/fast-load.js')
const { installQueryFastPath } = await imp('lib/query-fast.js')
const { skeletonizeEvent, markSkeleton } = await imp('lib/slim-events.js')
const { isLazyEventsView } = await imp('lib/seq-view.js')

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}

const total = 8, start = 4
let reads = 0, rangeCalls = 0, snapshotLiveCalls = 0
const real = Array.from({ length: total }, (_, i) => Object.freeze({
  type: 'user/message', seq: i, time: 100 + i,
  data: { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'body-' + i }] },
}))
const log = real.map((event, i) => (i < start ? markSkeleton(skeletonizeEvent({ ...event })) : event))
const proto = { snapshotEvents() { return this.events }, eventAt(seq) { return this.events[seq] }, readEvents() { return Promise.resolve(this.events) } }
const data = Object.create(proto)
data.events = real.slice()
const st = { start, total, log, ranges: [], boundary: start, keep: new Set() }
const sessionProto = {
  snapshotEvents(from, to) { return data.snapshotEvents(from, to) },
  eventAt(seq) { return data.eventAt(seq) },
}
const session = Object.create(sessionProto)
Object.assign(session, { id: 'window-data-shell', log, data, seq: total, inheritedEventCount: 0, header: { version: 4, id: 'window-data-shell', createdAt: 1 } })
session[Symbol.for('dsh.sessionFirstpaint.windowState')] = st

class FakeStore { prepare() { throw new Error('not used') } }
const fakeStore = new FakeStore()
const meter = { states: new Map(), measure() { return 0 } }
fakeStore.ctx = { get: (name) => (name === 'tokenMeter' ? meter : undefined) }
fakeStore.list = () => []
const stopWin = installWindowedLog({ sessions: fakeStore, enabled: false, rangeRead: (_s, from, to) => { rangeCalls += 1; return real.slice(from, to) }, diag: () => {} })
const seamOk = __sfpWindowDataShellSeam(session, st, { start, total, log, holeRead: (_s, seq) => { reads += 1; return real[seq] } })
check('0 window data shell 已安装（夹具真实）', seamOk, true)

const sessions = { get: (id) => id === session.id ? session : undefined }
class Corpus {
  constructor(ctx) { this._ctx = ctx }
  async load(id) {
    const live = this._ctx.sessions.get(id)
    if (live !== undefined) {
      snapshotLiveCalls += 1
      return { header: structuredClone(live.header), inheritedEventCount: live.inheritedEventCount, events: live.snapshotEvents().map((e) => structuredClone(e)) }
    }
    throw new Error('not found')
  }
}
class Query {
  constructor(ctx) { this._ctx = ctx; this._corpus = new Corpus(ctx) }
  async readSession(id) {
    const loaded = await this._corpus.load(id)
    return { session: structuredClone(loaded.header), inheritedEventCount: loaded.inheritedEventCount, events: loaded.events.map((e) => structuredClone(e)) }
  }
}
const q = new Query({ sessions })
const diagLines = []
const stopFast = installFastLoad({ sessionQuery: q, persistence: undefined, diag: (l) => diagLines.push(l) })
const stopFastPath = installQueryFastPath({ sessionQuery: q, persistence: {}, diag: (l) => diagLines.push(l), snapshotSessionEvent: (e) => e })
await new Promise((r) => setTimeout(r, 10))

// ---- 1) fast-load 接管后：_corpus.load 走 dataShell 惰性分支，snapshotLive 零调用、零读盘 ----
reads = 0; rangeCalls = 0; snapshotLiveCalls = 0
const loaded = await q._corpus.load(session.id)
check('1a dataShell 分支命中', loaded.dataShell, true)
check('1b 返回惰性视图（不是真数组）', [isLazyEventsView(loaded.events), Array.isArray(loaded.events)], [true, false])
check('1c snapshotLive 未被调用（宿主逐条 structuredClone 被绕开）', snapshotLiveCalls, 0)
check('1d load 本身零读盘（lazy 视图不物化）', [reads, rangeCalls], [0, 0])
check('1e 逐条访问类型仍零读盘（标量消费者保持 lazy）', (() => { for (let i = 0; i < loaded.events.length; i += 1) void loaded.events[i]?.type; return reads })(), 0)

// ---- 2) query-fast 的 readSession：dataShell 惰性视图；整段 clone 才按需物化 ----
reads = 0; rangeCalls = 0
const out = await q.readSession(session.id)
check('2a readSession 返回惰性视图', [isLazyEventsView(out.events), out.events.length], [true, total])
check('2b readSession 本身不触发读盘', [reads, rangeCalls], [0, 0])
const cloned = out.events.map((e) => structuredClone(e))
check('2c 消费全部事件正文正确', [cloned.length, cloned[0].data.content[0].text, cloned[start].data.content[0].text], [total, 'body-0', 'body-' + start])
check('2d 整段消费走批量 API（prefix 每个 seq 一次 rangeRead，不是 payload getter/holeRead）', [reads, rangeCalls], [0, start])

// ---- 3) 卸掉 fast-load：原 snapshotLive 重新逐条触发 holeRead（证明接线就在 fast-load）----
stopFastPath()
stopFast()
reads = 0; rangeCalls = 0; snapshotLiveCalls = 0
const raw = await q._corpus.load(session.id)
const rawCloned = raw.events.map((e) => structuredClone(e))
check('3a 无 fast-load 时原 snapshotLive 被调用', snapshotLiveCalls, 1)
check('3b 无 fast-load 时逐条 payload getter 触发 holeRead（每前缀事件一次）', reads, start)
check('3c 结果仍正确（对照）', [rawCloned.length, rawCloned[0].data.content[0].text], [total, 'body-0'])

stopWin.stop()
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)
