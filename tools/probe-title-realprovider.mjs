#!/usr/bin/env node
/**
 * probe-title-realprovider：真实 dsh-session-title SessionTitleService.runProvider
 * 对 compact 会话的端到端验证（title 文本/messageSeqs、过滤、并发 A/B、恢复）。
 *
 * 运行：node tools/probe-title-realprovider.mjs
 */
import { pathToFileURL } from 'node:url'
import { CompactLog } from '../lib/compact-log.js'
import { makeLazyEventsView } from '../lib/seq-view.js'
import { installTitleFast, titleFastSnapshotScopeCount } from '../lib/title-fast.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
const tick = () => new Promise((resolve) => setImmediate(resolve))
const HOST = process.env.DSH_HOST_MODULES ?? 'G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai'
const titleMod = await import(pathToFileURL(HOST + '/dsh-session-title/lib/index.js').href)
const SessionTitleService = titleMod.SessionTitleService

// ---- compact 会话 fixture（真实 CompactLog + 真实 foldSessionTitle） ----
function makeEvents(texts) {
  const events = []
  let seq = 0
  const push = (type, data) => { events.push({ type, seq, time: 1000 + seq, data }); seq += 1 }
  push('turn/start', { turn: 1 })
  for (const text of texts) {
    const event = { type: 'user/message', seq, time: 1000 + seq, surfaceOp: 'append', data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }
    events.push(event); seq += 1
    push('step/start', { turn: 1, step: 1 })
  }
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return events
}
function makeCompactSession(id, events) {
  const log = CompactLog.fromEvents(events)
  const baseLength = events.length
  const appended = []
  const combined = () => makeLazyEventsView({
    length: baseLength + appended.length,
    label: id + ':snapshot',
    get: (index) => index < baseLength ? log.asView()[index] : appended[index - baseLength],
  })
  const session = { id, log: combined(), header: { isSeeded: false } }
  const originalSnapshot = function originalSnapshotEvents() { return session.log }
  session.snapshotEvents = originalSnapshot
  session.append = function append(type, data) {
    const event = { type, seq: baseLength + appended.length, time: 5000 + baseLength + appended.length, data }
    appended.push(event)
    session.log = combined()
    return event
  }
  const record = {
    switched: false, prefixLength: baseLength, session, store: { length: baseLength, typeAt: (seq) => log.typeAt(seq) },
  }
  return { session, record, originalSnapshot, log }
}

// ---- 手工装配真实 SessionTitleService（runProvider 走真实模块代码） ----
function makeService(sessionsById) {
  const service = Object.create(SessionTitleService.prototype)
  service.ctx = {
    sessions: { get: (id) => sessionsById.get(id) },
    logger: { warn: () => {} },
    effect: (factory) => { const iterator = factory(); iterator.next(); return () => { try { iterator.next() } catch { /* done */ } } },
  }
  service.config = { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 200 }
  service.ownerFiber = { uid: 1, state: 2 }
  service.work = new Map()
  service.lifetime = new AbortController()
  service.inFlight = new Set()
  service.registration = undefined
  service.titleInputProjectionHandle = {
    stateOf(session) {
      const first = [...session.snapshotEvents()].find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
      if (first === undefined) return { first: null, count: 0, lastSeq: null }
      const text = first.data.content.map((block) => block.text ?? '').join('\n')
      return { first: { seq: first.seq, text }, count: 1, lastSeq: first.seq }
    },
  }
  // 模拟宿主 titleSnapshot 投影：直接读完整 log，**不经过** provider 的 filtered snapshotEvents。
  service.titleSnapshotProjectionHandle = { stateOf: (session) => titleMod.foldSessionTitle(session.log) }
  return service
}
async function runOnce(service, session, record, route) {
  const state = service.stateFor(session)
  const revision = service.supersede(state, 'probe manual generation')
  const work = service.activate({ registration: service.registration, revision, throughSeq: session.log.length - 1 }, state)
  return await service.runProvider(session, work, route)
}

// ---- baseline：未装 title-fast 的真实 service ----
const baselineEvents = makeEvents(['baseline 第一条用户消息', 'baseline 第二条用户消息'])
const baselineFixture = makeCompactSession('s-baseline', baselineEvents)
const sessions = new Map([[baselineFixture.session.id, baselineFixture.session]])
const service = makeService(sessions)
const captured = []
const makeProvider = (gate) => ({
  id: 'real-provider', automatic: 'all-prompts',
  async generate({ session, messages, route }) {
    const tag = route?.tag ?? 'base'
    const view = session.snapshotEvents()
    captured.push({ tag, sessionId: session.id, messageSeqs: messages.map((m) => m.seq), viewSeqs: [...view].map((e) => e.seq), viewTypes: [...view].map((e) => e.type) })
    if (gate !== undefined) {
      if (tag === 'A') { gate.aStarted.resolve(); await gate.bStarted.promise; await tick() }
      else if (tag === 'B') { gate.bStarted.resolve(); await gate.aDone.promise }
    }
    // title 只由消息内容决定（tag 仅用于捕获/门控），保证与 baseline 可逐字节对拍。
    return { title: 'provider:' + messages.map((m) => m.seq).join(','), messageSeqs: messages.map((m) => m.seq) }
  },
})
service.register(makeProvider(undefined))
const baselineSnapshot = await runOnce(service, baselineFixture.session, baselineFixture.record, { tag: 'base' })
check(baselineSnapshot?.title === 'provider:1,3', '0a 真实 runProvider baseline 产出 title', baselineSnapshot?.title)
check(baselineFixture.session.snapshotEvents === baselineFixture.originalSnapshot, '0b baseline 未装 title-fast，snapshotEvents 未被改', '')

// ---- 安装 title-fast（真实原型补丁）----
const fixtures = new Map()
const aEvents = makeEvents(['A 会话第一条消息', 'A 会话第二条消息'])
const bEvents = makeEvents(['B 会话唯一消息'])
const aFix = makeCompactSession('s-concurrent-a', aEvents)
const bFix = makeCompactSession('s-concurrent-b', bEvents)
fixtures.set(aFix.session.id, aFix.session)
fixtures.set(bFix.session.id, bFix.session)
fixtures.set(baselineFixture.session.id, baselineFixture.session)
for (const fixture of [aFix, bFix]) sessions.set(fixture.session.id, fixture.session)
const recordOf = (session) => session.id === 's-concurrent-a' ? aFix.record : session.id === 's-concurrent-b' ? bFix.record : baselineFixture.record
const gate = { aStarted: deferred(), bStarted: deferred(), aDone: deferred() }
// 重新注册 provider（带并发门）
service.registration = undefined
service.register(makeProvider(gate))
const handle = installTitleFast({ ctx: { get: () => service }, diag: () => {}, recordOf })
check(handle.installed === true, '1 installTitleFast 在真实 service 上安装', '')

// ---- 并发 A/B：真实 runProvider 交叉 ----
const aPromise = runOnce(service, aFix.session, aFix.record, { tag: 'A' })
await gate.aStarted.promise
const bPromise = runOnce(service, bFix.session, bFix.record, { tag: 'B' })
const aSnap = await aPromise
gate.aDone.resolve()
const bSnap = await bPromise
check(aSnap?.title === 'provider:1,3' && bSnap?.title === 'provider:1', '2a A/B 真实 runProvider 各自产出 title', JSON.stringify([aSnap?.title, bSnap?.title]))
check(aFix.session.snapshotEvents === aFix.originalSnapshot && bFix.session.snapshotEvents === bFix.originalSnapshot,
  '2b 并发结束后两个 session 的 snapshotEvents 都恢复原始', '')
check(titleFastSnapshotScopeCount() === 0 && handle.providerOwnedSessions === 0, '2c 无残留稳定 wrapper/owner', JSON.stringify({ scopes: titleFastSnapshotScopeCount(), owned: handle.providerOwnedSessions }))

// ---- 过滤不泄漏 + 各看自己 filtered view ----
{
  const aCaptured = captured.find((item) => item.tag === 'A')
  const bCaptured = captured.find((item) => item.tag === 'B')
  check(aCaptured !== undefined && bCaptured !== undefined && aCaptured.sessionId !== bCaptured.sessionId, '3a 捕获到 A/B 两次真实 provider 回调', JSON.stringify({ a: aCaptured?.sessionId, b: bCaptured?.sessionId }))
  const onlyTitleRelevant = (item) => item.viewTypes.every((type) => type === 'user/message' || type === 'session/title')
  check(onlyTitleRelevant(aCaptured) && onlyTitleRelevant(bCaptured), '3b provider 看到的 view 只含 user/message + session/title（无结构事件泄漏）', JSON.stringify([aCaptured?.viewTypes, bCaptured?.viewTypes]))
  const expectedA = aEvents.filter((event) => event.type === 'user/message' || event.type === 'session/title').length
  const expectedB = bEvents.filter((event) => event.type === 'user/message' || event.type === 'session/title').length
  check(aCaptured.viewSeqs.length <= expectedA + 1 && bCaptured.viewSeqs.length <= expectedB + 1,
    '3c 每个回调的 filtered view 条数与各自会话来源一致（含 fallback title）', JSON.stringify({ a: aCaptured?.viewSeqs.length, b: bCaptured?.viewSeqs.length, expectedA, expectedB }))
  const structuralA = aEvents.filter((event) => event.type !== 'user/message' && event.type !== 'session/title').map((event) => event.seq)
  check(structuralA.every((seq) => !aCaptured.viewSeqs.includes(seq)), '3d A 的 view 不含 turn/start/step 结构 seq', JSON.stringify({ view: aCaptured?.viewSeqs, structuralA }))
}

// ---- 与 baseline 文本/messageSeqs 对拍（同一事件内容） ----
{
  const cloneEvents = makeEvents(['A 会话第一条消息', 'A 会话第二条消息'])
  const cloneFix = makeCompactSession('s-baseline-clone', cloneEvents)
  sessions.set(cloneFix.session.id, cloneFix.session)
  const baselineService = makeService(sessions)
  baselineService.register(makeProvider(undefined))
  const cloneSnapshot = await runOnce(baselineService, cloneFix.session, cloneFix.record, { tag: 'base' })
  check(aSnap?.title === cloneSnapshot?.title && JSON.stringify(aSnap?.messageSeqs) === JSON.stringify(cloneSnapshot?.messageSeqs),
    '4 装 title-fast 的 A 与未装 baseline 的 title/messageSeqs 一致', JSON.stringify({ a: aSnap?.title, base: cloneSnapshot?.title }))
}

handle.restore()

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1