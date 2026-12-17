#!/usr/bin/env node
/**
 * probe-title-ownsessions：ownedSnapshotSessions 生命周期（不永久 pin Session）与并发/HMR 回归。
 *
 * 运行：node --expose-gc tools/probe-title-ownsessions.mjs
 */
import { installTitleFast, titleFastSnapshotScopeCount } from '../lib/title-fast.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
const tick = () => new Promise((resolve) => setImmediate(resolve))

const makeSession = (id, modeRef) => ({
  id,
  snapshotEvents: function fullSnapshot() { return [...this.log] },
  log: [
    { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'a0' }] } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'b1' }] } },
    { type: 'session/title', seq: 2, time: 3, data: { title: 'a2' } },
    { type: 'session/title', seq: 3, time: 4, data: { title: 'b3' } },
  ],
  ...modeRef,
})
const mode = { value: 'A' }
const recordOfSession = (session) => ({
  switched: false, prefixLength: 4,
  store: {
    length: 4,
    typeAt(seq) {
      if (mode.value === 'A') return seq === 0 ? 'user/message' : seq === 2 ? 'session/title' : 'turn/start'
      return seq === 1 ? 'user/message' : seq === 3 ? 'session/title' : 'turn/start'
    },
  },
})

const aFirst = deferred()
const bFirstDone = deferred()
const aDone = deferred()
const serviceProto = {
  async runProvider(session, work) {
    if (work.tag !== 'A' && work.tag !== 'B') return session.snapshotEvents()
    if (work.tag === 'A') {
      this.aFirst = session.snapshotEvents()
      aFirst.resolve()
      await bFirstDone.promise
      this.aSecond = session.snapshotEvents()
      return this.aSecond
    }
    this.bFirst = session.snapshotEvents()
    bFirstDone.resolve()
    await aDone.promise
    this.bSecond = session.snapshotEvents()
    return this.bSecond
  },
  get() { return { hit: false } },
}
const service = Object.create(serviceProto)
const ctx = { get: (name) => (name === 'sessionTitle' ? service : undefined) }
const handle = installTitleFast({ ctx, diag: () => {}, recordOf: recordOfSession })
check(handle.installed === true, '0 installTitleFast 成功', '')

// ---- 1. 重复 acquire/release：owner Set 不增长、scope 计数归零 ----
{
  const session = makeSession('s-repeat')
  mode.value = 'A'
  let maxOwned = 0
  let maxScopes = 0
  for (let i = 0; i < 50; i += 1) {
    await service.runProvider(session, { tag: 'seq' })
    maxOwned = Math.max(maxOwned, handle.providerOwnedSessions)
    maxScopes = Math.max(maxScopes, handle.providerSnapshotScopes)
  }
  check(maxOwned <= 1, '1a 活跃期间 owner Set 最多 1 个 session（重复不增长）', String(maxOwned))
  check(handle.providerOwnedSessions === 0 && handle.providerSnapshotScopes === 0,
    '1b 50 次 acquire/release 后 owner Set/scope 计数归零', JSON.stringify({ owned: handle.providerOwnedSessions, scopes: handle.providerSnapshotScopes }))
  check(titleFastSnapshotScopeCount() === 0, '1c 模块级稳定 wrapper 计数归零', String(titleFastSnapshotScopeCount()))
}

// ---- 2. 多 Session 顺序调用后不残留 ----
{
  mode.value = 'B'
  const sessions = Array.from({ length: 30 }, (unused, i) => makeSession('s-many-' + i))
  for (const session of sessions) await service.runProvider(session, { tag: 'seq' })
  check(handle.providerOwnedSessions === 0 && handle.providerSnapshotScopes === 0,
    '2a 30 个不同 Session 顺序跑完不残留强引用', JSON.stringify({ owned: handle.providerOwnedSessions, scopes: handle.providerSnapshotScopes }))
}

// ---- 3. 并发 A/B：活跃期间只 1 个 owner，A 结束不清 B，最后归零 ----
{
  const session = makeSession('s-concurrent')
  mode.value = 'A'
  const aPromise = service.runProvider(session, { tag: 'A' })
  await aFirst.promise
  mode.value = 'B'
  const bPromise = service.runProvider(session, { tag: 'B' })
  await tick()
  check(handle.providerOwnedSessions === 1 && handle.providerSnapshotScopes === 1,
    '3a A/B 同时活跃：owner Set=1、scope=1', JSON.stringify({ owned: handle.providerOwnedSessions, scopes: handle.providerSnapshotScopes }))
  const aResult = await aPromise
  check(handle.providerOwnedSessions === 1, '3b A 先结束不清除仍活跃的 B', String(handle.providerOwnedSessions))
  aDone.resolve()
  const bResult = await bPromise
  check([...aResult].map((e) => e.seq).join(',') === '0,2' && [...bResult].map((e) => e.seq).join(',') === '1,3',
    '3c A/B 各自 filtered 未被串扰', JSON.stringify({ a: [...aResult].map((e) => e.seq), b: [...bResult].map((e) => e.seq) }))
  check(handle.providerOwnedSessions === 0 && handle.providerSnapshotScopes === 0 && session.snapshotEvents === session.snapshotEvents,
    '3d 最后 release 后 owner/scope 归零', JSON.stringify({ owned: handle.providerOwnedSessions, scopes: handle.providerSnapshotScopes }))
  check(session.snapshotEvents().length === 4, '3e 并发结束后 snapshotEvents 恢复完整', String(session.snapshotEvents().length))
}

// ---- 4. WeakRef/GC：跑过 provider 的 Session 不再被强引用 ----
async function gcTest() {
  if (typeof global.gc !== 'function') { console.log('SKIP 4 GC（无 --expose-gc）'); return }
  let weak
  {
    let session = makeSession('s-gc')
    mode.value = 'A'
    await service.runProvider(session, { tag: 'seq' })
    weak = new WeakRef(session)
    session = null
  }
  for (let i = 0; i < 5; i += 1) { await tick(); global.gc() }
  check(weak.deref() === undefined, '4a provider 结束后 Session 可被 GC（Set 不再强引用）', String(weak.deref()))
}
await gcTest()

// ---- 5. HMR：第二 generation 不增加 owner/scope，旧 restore 不摘新 ----
{
  const handle2 = installTitleFast({ ctx, diag: () => {}, recordOf: recordOfSession })
  const session = makeSession('s-hmr')
  mode.value = 'A'
  await service.runProvider(session, { tag: 'seq' })
  check(handle.providerOwnedSessions === 0 && handle2.providerOwnedSessions === 0 && titleFastSnapshotScopeCount() === 0,
    '5a 第二 generation 单次调用后无残留', JSON.stringify({ g1: handle.providerOwnedSessions, g2: handle2.providerOwnedSessions }))
  const before = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'runProvider').value
  handle.restore()
  check(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'runProvider').value === before, '5b 旧 generation restore 不摘新', '')
  handle2.restore()
  check(handle2.providerOwnedSessions === 0, '5c 新 generation restore 后 owner 为空', String(handle2.providerOwnedSessions))
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1