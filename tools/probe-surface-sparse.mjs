#!/usr/bin/env node
/**
 * probe-surface-sparse.mjs — 真实 rc3 宿主 readSurface 稀疏单点路径验证。
 *
 * 用真实 @deepseek-ai/dsh-session-query SessionQueryEngine + 真实 rc3 SessionData
 * + 真实 packed data shell；只把 corpus.load 暴露为 packed data.snapshotEvents() 的壳载荷，
 * 让 query-fast.readSurface 走 data-shell 稀疏物化（与生产 data-shell 载荷同形）。
 *
 * 运行：DSH_HOST_MODULES=<rc3 @deepseek-ai> node tools/probe-surface-sparse.mjs
 * 断言：宿主接受“壳信封 + surface 真身”数组；结果与无插件 baseline 深度一致；
 *       sparseRangeCalls == sparseSeqs == surface 条数；无全前缀读；failures=0。
 */
import { performance } from 'node:perf_hooks'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
if (HOST === '') {
  console.error('SKIP 需要 DSH_HOST_MODULES=<rc3 @deepseek-ai>')
  process.exit(0)
}
process.env.DSH_HOST_MODULES = HOST
const H = `file:///${HOST.replace(/^\/+/, '')}`
const { Context } = await import(`${H}/cordis/lib/index.js`)
const { SessionStore } = await import(`${H}/dsh-session-store/lib/index.js`)
const { ArraySessionData } = await import(`${H}/dsh-session-data/lib/index.js`)
const Q = await import(`${H}/dsh-session-query/lib/index.js`)
const { installWindowedLog } = await import('../lib/windowed-log.js')
const { installQueryFastPath, readSurfaceSparseStats } = await import('../lib/query-fast.js')

const header = { version: 4, id: 'surface-sparse', createdAt: 1, cwd: 'C:/x', isSeeded: false }
const events = []
let seq = 0
const push = (type, data, surfaceOp) => { events.push({ type, seq: seq++, time: seq, data, ...(surfaceOp === undefined ? {} : { surfaceOp }) }) }
push('working-directory/change', { cwd: 'C:/x' })
push('system/message', { message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, 'append')
for (let turn = 1; turn <= 600; turn += 1) {
  push('turn/start', { turn })
  push('step/start', { turn, step: 1 })
  push('user/message', { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `q${turn}` }] }, 'append')
  push('assistant/message', { turn, step: 1, stream: [], message: { id: `a${turn}`, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: `a${turn}` }] } }, 'append')
  push('step/end', { turn, step: 1 })
  push('turn/end', { turn, reason: { kind: 'completed' } })
}
const service = { getState() { return undefined }, getStates() { return [] } }
const makeData = (source) => new ArraySessionData({ header, inheritedEventCount: 0, events: source.map((event) => structuredClone(event)) }, service)
function makeLive(plugin) {
  const ctx = new Context()
  if (plugin) {
    ctx.provide?.('tokenMeter', { _sync() {}, states: { get() { return undefined }, set() {}, delete() {} }, measure() { return 0 } })
  }
  const store = new SessionStore(ctx)
  const handle = plugin ? installWindowedLog({ sessions: store, packedShell: true, enabled: false, diag: () => {} }) : { stop() {}, stats() { return {} } }
  const data = makeData(events)
  const session = store.prepare(data, { mode: 'create' })
  store.enter(session)
  store.announce(session)
  return { ctx, store, handle, session }
}

// baseline：同一份真身事件、无插件 corpus。
const baseCtx = new Context()
const baseEngine = new Q.SessionQueryEngine(baseCtx, {})
baseEngine._corpus.load = async () => ({ header, inheritedEventCount: 0, events: events.map((event) => structuredClone(event)) })
const baseline = await baseEngine.readSurface(header.id)

// 真实 packed data shell + 真实 query engine；只把 corpus 绑定到 data.snapshotEvents 壳视图。
const live = await makeLive(true)
check('packed data shell 已建立', Number(live.handle.stats().packedApplied ?? 0) >= 1, true)
const total = live.session.seq
const shellView = live.session.data.snapshotEvents(0, total)
check('data shell 读面是惰性壳视图（非全量真数组）', Array.isArray(shellView), false)
const engine = new Q.SessionQueryEngine(live.ctx, {})
engine._corpus.load = async () => ({ header: live.session.header, inheritedEventCount: 0, events: shellView, dataShell: true })
const stop = installQueryFastPath({ sessionQuery: engine, persistence: undefined, diag: () => {} })
const before = readSurfaceSparseStats()
const startedAt = performance.now()
const result = await engine.readSurface(header.id)
const elapsedMs = performance.now() - startedAt
const stats = readSurfaceSparseStats()
const sparseCalls = stats.sparseCalls - before.sparseCalls
const sparseRanges = stats.sparseRangeCalls - before.sparseRangeCalls
const sparseSeqs = stats.sparseSeqs - before.sparseSeqs
const sparseFailures = stats.sparseFailures - before.sparseFailures
const surfaceCount = baseline.events.length
check('readSurface 返回与 baseline 深度一致', JSON.stringify(result.events) === JSON.stringify(baseline.events), true)
check('走 data-shell 稀疏路径', sparseCalls >= 1, true)
check('单点 range 调用 = 物化 seq 数', sparseRanges, sparseSeqs)
check('物化 seq 数 = surface 条数（非全前缀）', sparseSeqs, surfaceCount)
check('无稀疏失败（宿主接受壳+真身数组）', sparseFailures, 0)
check('单点耗时有限（< 5000ms）', elapsedMs < 5000, true)
console.log(`SURFACE-SPARSE total=${total} surface=${surfaceCount} singleReads=${sparseRanges} ms=${elapsedMs.toFixed(2)}`)
stop()
live.handle.stop()
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)