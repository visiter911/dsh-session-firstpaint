#!/usr/bin/env node
/** probe-boundary-e2e.mjs — 真实 compact Session 的 refreshBoundary/rebasePrefix 路径。 */
import { performance } from 'node:perf_hooks'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
if (HOST === '') { console.log('SKIP 需要 DSH_HOST_MODULES=<rc3 @deepseek-ai>'); process.exit(0) }
process.env.DSH_HOST_MODULES = HOST
const H = `file:///${HOST.replace(/^\/+/, '')}`
const { Context } = await import(`${H}/cordis/lib/index.js`)
const { SessionStore } = await import(`${H}/dsh-session-store/lib/index.js`)
const { ArraySessionData } = await import(`${H}/dsh-session-data/lib/index.js`)
const { installWindowedLog } = await import('../lib/windowed-log.js')
const { compactRecordOfSession } = await import('../lib/compact-view.js')
const header = { version: 4, id: 'boundary-e2e', createdAt: 1, cwd: 'C:/x', isSeeded: false }
const events = []
let seq = 0
const push = (type, data, op) => events.push({ type, seq: seq++, time: seq, data, ...(op ? { surfaceOp: op } : {}) })
push('working-directory/change', { cwd: 'C:/x' })
push('system/message', { message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, 'append')
for (let turn = 1; turn <= 600; turn += 1) {
  push('turn/start', { turn }); push('step/start', { turn, step: 1 })
  push('user/message', { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `q${turn}` }] }, 'append')
  push('assistant/message', { turn, step: 1, stream: [], message: { id: `a${turn}`, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: `a${turn}` }] } }, 'append')
  push('step/end', { turn, step: 1 }); push('turn/end', { turn, reason: { kind: 'completed' } })
}
const state = { getState() { return undefined }, getStates() { return [] } }
const makeData = (source) => new ArraySessionData({ header, inheritedEventCount: 0, events: source.map((e) => structuredClone(e)) }, state)
const makeLive = async (rangeRead) => {
  const ctx = new Context()
  const store = new SessionStore(ctx)
  const handle = installWindowedLog({ sessions: store, compact: true, compactMinEvents: 50, enabled: false, rangeRead, diag: () => {} })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const data = makeData(events)
  const session = store.prepare(data, { mode: 'create' })
  return { ctx, store, handle, session }
}

// 1) 合法 boundary shrink：真实 compact Session + 移除最早 surface 节点触发 refreshBoundary。
const live = await makeLive((_session, from, to) => events.slice(from, to).map((e) => structuredClone(e)))
const rec = compactRecordOfSession(live.session)
check('真实 compact Session 建立', rec !== undefined && live.session.log.prefixEnd > 0, true)
const oldPrefix = live.session.log.prefixEnd
const rebasesBefore = live.session.log.compactStats.containerRebases
const totalBefore = live.session.log.length
const nodes = live.session.surfaceManager.nodes
const oldMin = Math.min(...nodes)
const newMin = nodes.slice(2).reduce((min, seq) => Math.min(min, seq), Infinity)
// 直接移除最早两个 surface 节点（真实 Session 的 surfaceManager 数据）。
if (Array.isArray(nodes)) nodes.splice(0, 2)
else if (typeof live.session.surfaceManager.nodes?.splice === 'function') live.session.surfaceManager.nodes.splice(0, 2)
check('测试确实抬高 surface min', newMin > oldMin, true)
const snap = live.session.snapshotEvents()
const recAfter = compactRecordOfSession(live.session)
check('refreshBoundary 执行且 record/container 边界一致',
  [recAfter.prefixLength, live.session.log.prefixEnd, newMin], [newMin, newMin, newMin])
check('真实 container.rebasePrefix 被执行', live.session.log.compactStats.containerRebases > rebasesBefore, true)
check('收缩后 snapshot/tail/seq 一致', [snap.length, live.session.log.length, Array.from({ length: live.session.log.length }, (_, i) => live.session.log[i]?.seq === i).every(Boolean)], [totalBefore, totalBefore, true])
live.handle.stop()

// 2) 截断隐藏区存在时：rebase 被显式拒绝，无半状态。
const live2 = await makeLive((_session, from, to) => events.slice(from, to).map((e) => structuredClone(e)))
const rec2 = compactRecordOfSession(live2.session)
const old2 = live2.session.log.prefixEnd
live2.session.log.length = Math.max(1, old2 - 2)
const hiddenLen = live2.session.log.length
const truncatedBefore = live2.session.log.compactStats.rebaseTruncated
const nodes2 = live2.session.surfaceManager.nodes
if (Array.isArray(nodes2)) nodes2.splice(0, 2)
const before2 = [rec2.prefixLength, live2.session.log.prefixEnd, hiddenLen]
live2.session.snapshotEvents()
const after2 = [rec2.prefixLength, live2.session.log.prefixEnd, live2.session.log.length]
check('截断隐藏区时 rebase 拒绝且无半状态', after2, before2)
check('REBASE-TRUNCATED 计数可见', live2.session.log.compactStats.rebaseTruncated >= truncatedBefore + 1, true)
live2.handle.stop()

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)