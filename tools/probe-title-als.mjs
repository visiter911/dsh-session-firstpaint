#!/usr/bin/env node
/**
 * probe-title-als：title provider 并发 A/B 的 ALS 隔离与稳定 wrapper 生命周期。
 *
 * 运行：node tools/probe-title-als.mjs
 */
import { installTitleFast } from '../lib/title-fast.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

// 4 条事件；A/B 两种模式过滤出不同的 2 条（用于证明各看自己的 view）。
const events = [
  { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'a0' }] } },
  { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'b1' }] } },
  { type: 'session/title', seq: 2, time: 3, data: { title: 'a2' } },
  { type: 'session/title', seq: 3, time: 4, data: { title: 'b3' } },
]
let mode = 'A'
const record = {
  switched: false,
  prefixLength: 4,
  store: {
    length: 4,
    typeAt(seq) {
      if (mode === 'A') return seq === 0 ? 'user/message' : seq === 2 ? 'session/title' : 'turn/start'
      return seq === 1 ? 'user/message' : seq === 3 ? 'session/title' : 'turn/start'
    },
  },
}
let originalFull
const session = {
  id: 's-title-als',
  log: events,
  snapshotEvents: function fullSnapshot() { return [...events] },
}
originalFull = session.snapshotEvents

// 父类：get 供 patchService 识别；runProvider 是真实并发被测入口。
const aFirst = deferred()
const bFirstDone = deferred()
const aDone = deferred()
const captured = {}
class TitleService {
  get() { return { hit: false } }
  async runProvider(_session, work) {
    const tag = work.tag
    if (tag === 'A') {
      captured.aFirst = session.snapshotEvents()
      aFirst.resolve()
      await bFirstDone.promise
      captured.aSecond = session.snapshotEvents()
      return captured.aSecond
    }
    captured.bFirst = session.snapshotEvents()
    bFirstDone.resolve()
    await aDone.promise
    captured.bSecond = session.snapshotEvents()
    return captured.bSecond
  }
}
const proto = TitleService.prototype
const originalRunProvider = proto.runProvider
const service = new TitleService()
const ctx = { get: (name) => (name === 'sessionTitle' ? service : undefined) }
const handle = installTitleFast({ ctx, diag: () => {}, recordOf: () => record })
check(handle.installed === true, '0 installTitleFast 安装成功', '')

// ---- 并发 A/B：A 先开始，B 在 A 等待时开始；A 先结束，B 后读 ----
{
  mode = 'A'
  const aPromise = service.runProvider(session, { tag: 'A' })
  await aFirst.promise
  mode = 'B'
  const bPromise = service.runProvider(session, { tag: 'B' })
  // A 的第二次读发生在 B 活跃期间（交叉）
  const aResult = await aPromise
  aDone.resolve()
  const bResult = await bPromise
  const aSeqs = [...aResult].map((event) => event.seq)
  const bSeqs = [...bResult].map((event) => event.seq)
  check(aSeqs.length === 2 && aSeqs[0] === 0 && aSeqs[1] === 2,
    '1a A 两次读都是自己的 filtered（seq 0,2）', JSON.stringify(aSeqs))
  check(bSeqs.length === 2 && bSeqs[0] === 1 && bSeqs[1] === 3,
    '1b B 在 A 结束后仍读到自己的 filtered（seq 1,3）', JSON.stringify(bSeqs))
  check(session.snapshotEvents === originalFull && session.snapshotEvents().length === 4,
    '1c 并发结束后恢复原始 snapshotEvents（无残留 wrapper）', JSON.stringify({ same: session.snapshotEvents === originalFull }))
}

// ---- 单次调用后生命周期 ----
{
  captured.single = undefined
  mode = 'A'
  await service.runProvider(session, { tag: 'A' })
  check(session.snapshotEvents === originalFull, '2a 单次 runProvider 结束后仍恢复原始', '')
  check(Object.getOwnPropertyDescriptor(session, 'snapshotEvents')?.value === originalFull, '2b 恢复的是原描述符值（不叠层）', '')
}

// ---- HMR：重复安装不叠 wrapper；旧 handle restore 不摘新 generation ----
{
  const handle2 = installTitleFast({ ctx, diag: () => {}, recordOf: () => record })
  check(handle2.installed === true, '3a 第二次安装成功', '')
  mode = 'A'
  const out = await service.runProvider(session, { tag: 'A' })
  check(out.length === 2 && session.snapshotEvents === originalFull, '3b 第二 generation 的单次调用无叠层', String(out.length))
  const beforeRestore = Object.getOwnPropertyDescriptor(proto, 'runProvider').value
  handle.restore()
  const afterOldRestore = Object.getOwnPropertyDescriptor(proto, 'runProvider').value
  check(afterOldRestore === beforeRestore, '3c 旧 generation restore 不摘新 generation', String(afterOldRestore === beforeRestore))
  handle2.restore()
  check(Object.getOwnPropertyDescriptor(proto, 'runProvider').value === originalRunProvider, '3d 新 generation restore 还原原实现', '')
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1