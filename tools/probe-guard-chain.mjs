#!/usr/bin/env node
/**
 * probe-guard-chain（用户问题 3/4）：load-flight 同 key 重入不自等 + write-guard 写链重入直通。
 *
 * 运行：node tools/probe-guard-chain.mjs
 */
import { installLoadFlight, loadFlightStatsOf, installLoadDedupe } from '../lib/load-flight.js'
import { installWriteGuard, resetWriteChain, writeGuardStats } from '../lib/write-guard.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 若 promise 在 ms 内不 settle，返回 TIMEOUT（用于检测「等自己」的挂起）。 */
async function within(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('TIMEOUT'), ms) })
  try { return await Promise.race([promise, timeout]) } finally { clearTimeout(timer) }
}

// ==================== A. load-flight：loadSource 单飞重入 ====================
async function testLoadSourceReentry() {
  class FakeObservations {
    constructor() {
      this.inner = 0
      this.outerCalls = 0
      this.pendingNested = 0
      this.nestedSignal = undefined
      this.mode = 'ok'
      this.gate = null
      this.innerResult = undefined
    }
    async read() { return [] }
    async loadSource(sessionId, signal) {
      // 嵌套进入：真正的 loader 内层工作（由原始实现承担）
      if (this.pendingNested > 0) {
        this.pendingNested -= 1
        this.inner += 1
        if (this.mode === 'inner-fail') throw new Error('inner-fail')
        return { inner: this.inner, sessionId }
      }
      this.outerCalls += 1
      if (this.nestedCount > 0) {
        const count = this.nestedCount
        this.nestedCount = 0
        this.pendingNested = count
        this.innerResult = await this.loadSource(sessionId, this.nestedSignal)
      }
      if (this.gate !== null) await this.gate
      if (this.mode === 'throw') { this.mode = 'ok'; throw new Error('lead-fail') }
      return { outer: true, sessionId, innerResult: this.innerResult }
    }
  }
  const obs = new FakeObservations()
  const statsBefore = loadFlightStatsOf()
  const stop = installLoadFlight({ sessionQuery: { _observations: obs }, diag: () => {} })
  // A1：loader 内同 key 重入（无 signal）不得挂起
  obs.nestedCount = 1
  obs.nestedSignal = undefined
  const r1 = await within(obs.loadSource('s1', undefined), 2000)
  check(r1 !== 'TIMEOUT' && r1?.outer === true && obs.inner === 1, 'A1 lead 内同 key 重入（无 signal）不挂', JSON.stringify({ r1, inner: obs.inner }))
  // A2：带 signal（未中止）同样不挂
  obs.nestedCount = 1
  obs.nestedSignal = new AbortController().signal
  obs.inner = 0
  const r2 = await within(obs.loadSource('s2', new AbortController().signal), 2000)
  check(r2 !== 'TIMEOUT' && r2?.outer === true && obs.inner === 1, 'A2 lead 内同 key 重入（有 signal）不挂', JSON.stringify({ r2, inner: obs.inner }))
  // A3：嵌套 signal 已中止：内层调用按入口语义抛 AbortError；外层可捕获后正常完成
  obs.nestedCount = 1
  const aborted = new AbortController(); aborted.abort()
  obs.nestedSignal = aborted.signal
  obs.mode = 'ok'
  const outer = await within(obs.loadSource('s3', undefined).catch((error) => ({ abortedNested: error?.name === 'AbortError' })), 2000)
  check(outer !== 'TIMEOUT' && outer?.abortedNested === true, 'A3 嵌套 signal 已中止 → 内层 AbortError、外层不挂', JSON.stringify(outer))
  // A4：外部并发仍共享单飞（lead 等待 gate；外部 join 拿同一结果）
  let release
  obs.gate = new Promise((resolve) => { release = resolve })
  obs.mode = 'ok'
  obs.inner = 0
  obs.pendingNested = 0
  obs.nestedCount = 0
  const joinBase = loadFlightStatsOf()
  const lead = obs.loadSource('s4', undefined)
  await sleep(10)
  const joined = obs.loadSource('s4', undefined)
  release()
  obs.gate = null
  const [leadResult, joinResult] = await within(Promise.all([lead, joined]), 2000)
  const joinsDelta = loadFlightStatsOf().joins - joinBase.joins
  check(leadResult !== 'TIMEOUT' && leadResult?.outer === true && joinResult?.outer === true && joinsDelta >= 1, 'A4 外部并发 join 正常（共享单飞）', JSON.stringify({ joinsDelta }))
  // A5：失败后可重试（失败清理 pending）
  obs.mode = 'throw'
  const failResult = await within(obs.loadSource('s5', undefined).then(() => 'RESOLVED', (error) => 'REJECT:' + String(error?.message)), 2000)
  const retryResult = await within(obs.loadSource('s5', undefined), 2000)
  check(String(failResult).startsWith('REJECT:lead-fail') && retryResult !== 'TIMEOUT' && retryResult?.outer === true, 'A5 失败清理 pending，下次重试成功', JSON.stringify({ failResult, retryResult }))
  const stats = loadFlightStatsOf()
  check((stats.reentries ?? 0) - statsBefore.reentries >= 2, 'A6 reentries 计数可见', JSON.stringify({ reentries: stats.reentries }))
  stop()
}
await testLoadSourceReentry()

// ==================== B. load-dedupe：run 重入 ====================
async function testLoadDedupeReentry() {
  const d = installLoadDedupe({ diag: () => {} })
  const base = d.stats()
  // B1：loader 内同 key 重入（无 signal）不挂
  const r1 = await within(d.run('d1', 'read', async () => {
    const inner = await d.run('d1', 'read', async () => ({ inner: true }))
    return { outer: true, inner }
  }), 2000)
  check(r1 !== 'TIMEOUT' && r1?.outer === true && r1?.inner?.inner === true, 'B1 dedupe loader 同 key 重入不挂', JSON.stringify(r1))
  // B2：带 signal（未中止）
  const r2 = await within(d.run('d2', 'read', async () => {
    const inner = await d.run('d2', 'read', async () => ({ inner: true }), new AbortController().signal)
    return { outer: true, inner }
  }, new AbortController().signal), 2000)
  check(r2 !== 'TIMEOUT' && r2?.outer === true, 'B2 dedupe 重入（有 signal）不挂', JSON.stringify(r2))
  // B3：外部 join
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let leadInside = 0
  const lead = d.run('d3', 'read', async () => { leadInside += 1; await gate; return { value: 42 } })
  await sleep(10)
  const join = d.run('d3', 'read', async () => ({ value: 'should-not-run' }))
  release()
  const [leadRes, joinRes] = await within(Promise.all([lead, join]), 2000)
  check(leadRes !== 'TIMEOUT' && leadRes?.value === 42 && joinRes?.value === 42 && leadInside === 1, 'B3 外部 join 共享单飞', JSON.stringify({ leadRes, joinRes, leadInside }))
  // B4：失败后重试
  let first = true
  const fail = await within(d.run('d4', 'read', async () => { if (first) { first = false; throw new Error('boom') } return { ok: true } }).then(() => 'RESOLVED', () => 'REJECT'), 2000)
  const retry = await within(d.run('d4', 'read', async () => ({ ok: true })), 2000)
  check(fail === 'REJECT' && retry !== 'TIMEOUT' && retry?.ok === true, 'B4 失败清理，重试成功', JSON.stringify({ fail, retry }))
  const st = d.stats()
  check((st.loadDedupReentries ?? 0) - base.loadDedupReentries >= 2, 'B5 reentries 计数可见', JSON.stringify({ reentries: st.loadDedupReentries }))
  d.stop()
}
await testLoadDedupeReentry()

// ==================== C. write-guard：写链重入直通 ====================
function makePersistence() {
  return new (class {
    constructor() { this.events = []; this.mode = 'ok'; this.firstCall = true; this.gate = null; this.nested = 0 }
    async persistBatch(header, events, isMaterialized, inheritedEventCount) {
      this.events.push('persistBatch:' + String(header?.id))
      if (this.mode === 'timeout' && header?.id === 'timeout') return new Promise(() => {})
      if (this.nested > 0) { this.nested -= 1; return undefined }
      if (this.persistNested) {
        this.persistNested = false
        this.nested = 0
        await this.persistBatch(header, events, isMaterialized, inheritedEventCount)
        return undefined
      }
      if (this.toMaterialize) {
        this.toMaterialize = false
        await this.materialize({ id: header?.id }, 0, [])
        return undefined
      }
      if (this.gate !== null && this.gateId === header?.id) await this.gate
      return undefined
    }
    async materialize(meta, inheritedEventCount, events) {
      this.events.push('materialize:' + String(meta?.id))
      if (this.mode === 'timeout' && meta?.id === 'timeout') return new Promise(() => {})
      if (this.toPersistBatch) {
        this.toPersistBatch = false
        await this.persistBatch({ id: meta?.id }, [], true, 0)
        return undefined
      }
      return undefined
    }
  })()
}
async function testWriteChainReentry() {
  // C1：persistBatch → materialize 仍直通（既有合法方向）
  {
    const p = makePersistence()
    p.toMaterialize = true
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const r = await within(p.persistBatch({ id: 'c1' }, [], true, 0), 1500)
    check(r !== 'TIMEOUT' && p.events.join(',') === 'persistBatch:c1,materialize:c1', 'C1 persistBatch→materialize 直通不自等', p.events.join(','))
    stop()
  }
  // C2：materialize → persistBatch 不自等（旧实现会等自己 5s 后 invalidated）
  {
    const p = makePersistence()
    p.toPersistBatch = true
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const r = await within(p.materialize({ id: 'c2' }, 0, []), 1500)
    check(r !== 'TIMEOUT' && p.events.join(',') === 'materialize:c2,persistBatch:c2', 'C2 materialize→persistBatch 直通不自等', p.events.join(','))
    const stats = writeGuardStats()
    check((stats.writeChainReentrant ?? 0) >= 1, 'C2 重入计数可见', JSON.stringify({ reentrant: stats.writeChainReentrant }))
    stop()
  }
  // C3：persistBatch → persistBatch 不自等
  {
    const p = makePersistence()
    p.persistNested = true
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const r = await within(p.persistBatch({ id: 'c3' }, [], true, 0), 1500)
    check(r !== 'TIMEOUT' && p.events.filter((x) => x === 'persistBatch:c3').length === 2, 'C3 persistBatch→persistBatch 直通不自等', p.events.join(','))
    stop()
  }
  // C4：外部独立写仍排队（不同调用链 → 不直通）
  {
    const p = makePersistence()
    let release
    p.gate = new Promise((resolve) => { release = resolve })
    p.gateId = 'c4'
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const first = p.persistBatch({ id: 'c4' }, [], true, 0)
    await sleep(20)
    const second = p.persistBatch({ id: 'c4' }, [], true, 0)
    let secondDone = false
    second.then(() => { secondDone = true }, () => { secondDone = true })
    await sleep(50)
    check(secondDone === false && p.events.length === 1, 'C4 外部同 id 写仍排队', JSON.stringify({ done: secondDone, events: p.events }))
    release()
    p.gate = null
    await within(Promise.all([first, second]), 1500)
    check(secondDone === true && p.events.length === 2, 'C4 释放后排队写完成', JSON.stringify({ events: p.events }))
    stop()
  }
  // C5：不同 id 并发不受影响（不互相等）
  {
    const p = makePersistence()
    let release
    p.gate = new Promise((resolve) => { release = resolve })
    p.gateId = 'c5a'
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const a = p.persistBatch({ id: 'c5a' }, [], true, 0)
    await sleep(10)
    const b = await within(p.persistBatch({ id: 'c5b' }, [], true, 0), 500)
    check(b !== 'TIMEOUT', 'C5 不同 id 并发不互等', JSON.stringify({ b }))
    release()
    p.gate = null
    await within(a, 1500)
    stop()
  }
  // C6：超时 → invalidated 仍生效（内层直通不放松外层 watchdog）
  {
    const p = makePersistence()
    p.mode = 'timeout'
    const stop = installWriteGuard({ persistence: p, sessionsRoot: '', diag: () => {} })
    const timedOut = await within(p.persistBatch({ id: 'timeout' }, [], true, 0).then(() => 'RESOLVED', (error) => error), 7000)
    const code = timedOut !== 'TIMEOUT' && timedOut !== 'RESOLVED' ? timedOut?.code : 'TIMEOUT:' + String(timedOut)
    check(code === 'SFP-WRITEGUARD-CHAIN-TIMEOUT', 'C6 写链超时码正确', String(code))
    const blocked = await within(p.persistBatch({ id: 'timeout' }, [], true, 0).then(() => 'RESOLVED', (error) => error), 1000)
    check(blocked !== 'TIMEOUT' && blocked?.code === 'SFP-WRITEGUARD-CHAIN-INVALIDATED', 'C6 超时后新写 fail-closed invalidated', String(blocked?.code ?? blocked))
    const matBlocked = await within(p.materialize({ id: 'timeout' }, 0, []).then(() => 'RESOLVED', (error) => error), 1000)
    check(matBlocked !== 'TIMEOUT' && matBlocked?.code === 'SFP-WRITEGUARD-MATERIALIZE-CHAIN-INVALIDATED', 'C6 超时后 materialize 同样 fail-closed', String(matBlocked?.code ?? matBlocked))
    stop()
  }
}
await testWriteChainReentry()

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1