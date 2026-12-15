/**
 * probe-issue16.mjs — 离线回归：follow 订阅隔离 / cursor gap / 首屏状态修正 /
 * receipts 三态 / 取消 / maxMessages。使用真实 index.js + fake controller。
 * 不依赖 DSH_HOST_MODULES；运行：node tools/probe-issue16.mjs。
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const root = mkdtempSync(join(tmpdir(), 'fp-issue16-'))
process.env.DSH_HOME = root
const { apply, installPromptReceiptFastPath } = await import('../index.js')
const frame = (rows) => zstdCompressSync(rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const event = (seq, type, data) => ({ seq, type, time: seq + 1, data })
const baseRows = [
  event(0, 'turn/start', { turn: 1 }),
  event(1, 'step/start', { turn: 1, step: 1 }),
  { ...event(2, 'user/message', { id: 'm', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }), surfaceOp: 'append' },
  event(3, 'step/end', { turn: 1, step: 1 }),
  event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
]
const entry = (value) => ({ type: 'event', event: value })
const seenRequests = []
const gates = new Map()
const behavior = (id) => {
  if (id === 'case-a') return { opening: [...baseRows], wait: true }
  if (id === 'case-b') return { opening: [...baseRows], wait: false }
  if (id === 'case-gap') return { opening: [...baseRows, event(5, 'step/start', { turn: 2, step: 1 }), event(6, 'step/end', { turn: 2, step: 1 }), event(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } })] }
  if (id === 'case-hole') return { opening: [...baseRows, event(5, 'step/start', { turn: 2, step: 1 }), event(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } })] }
  if (id === 'case-state') return { opening: [...baseRows, event(5, 'step/start', { turn: 2, step: 1 }), event(6, 'step/end', { turn: 2, step: 1 }), event(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } })], state: true }
  if (id === 'case-max') return { opening: [event(0, 'turn/start', { turn: 1 })] }
  if (id === 'case-cancel') return { opening: [...baseRows] }
  return { opening: [...baseRows] }
}
class Controller {
  async *follow(request, signal) {
    const id = request?.address?.sessionId
    seenRequests.push({ id, request, signal })
    const b = behavior(id)
    if (signal?.aborted === true) throw new DOMException('Aborted', 'AbortError')
    const gate = Promise.withResolvers()
    gates.set(id, gate)
    yield {
      type: 'snapshot', cursor: b.opening.at(-1).seq, records: b.opening.map(entry), hasMore: id === 'case-max',
      ...(b.state ? { projections: { asOfSeq: b.opening.at(-1).seq, values: { sessionStats: { turns: 2 } } }, assistantStream: { revision: 1 } } : {}),
    }
    if (b.wait) { await gate.promise; if (!signal.aborted) yield entry(event(5, 'turn/start', { turn: 2 })); return }
    if (id === 'case-cancel') { await new Promise(() => {}) }
  }
}
const controller = new Controller()
const diags = []
const cleanup = []
apply({
  sessionController: controller,
  sessions: { get() {} },
  sessionQuery: {},
  logger: { info() {}, warn() {} },
  effect(fn) { cleanup.push(fn()) },
  sessionPersistence: {
    async stat(id) {
      if (id === 'case-max') throw new Error('no-fast-path')
      const header = { version: 4, id, createdAt: 1, cwd: root, isSeeded: false, delegationDepth: 0 }
      const path = join(root, `${id}.jsonl.zstd`)
      writeFileSync(path, Buffer.concat([frame([header]), frame(baseRows)]))
      return { header, location: { kind: 'jsonl', path } }
    },
  },
}, { sessionsRoot: root, diag: (line) => diags.push(line) })
const open = (id, signal = new AbortController().signal, extra = {}) => controller.follow({
  address: { kind: 'session', sessionId: id }, maxMessages: 500, activate: true, assistantStream: true, turnWindow: { minMessages: 50, minTurns: 2 }, ...extra,
}, signal)

// 1) A pending next 时打开 B：A 不被宿主取消，仍收到后续 seq
{
  const clientA = new AbortController()
  const a = open('case-a', clientA.signal)
  const first = await a.next()
  check('A 首屏 cursor', first.value?.cursor, 4)
  const pending = a.next()
  for (let i = 0; i < 100 && gates.get('case-a') === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  const gateA = gates.get('case-a')
  const b = open('case-b')
  const bFirst = await b.next()
  check('B 首屏独立', bFirst.value?.cursor, 4)
  gateA.resolve()
  const nextA = await pending
  check('A 收到后续 seq 且未被 B 取消', [clientA.signal.aborted, nextA.value?.event?.seq], [false, 5])
  await a.return(); await b.return()
}

// 2) cursor gap：opening 的中间 seq 逐条补齐
{
  const it = open('case-gap')
  const first = await it.next()
  const seqs = []
  for (let i = 0; i < 3; i += 1) seqs.push((await it.next()).value?.event?.seq)
  check('gap entries 补齐 5/6/7', seqs, [5, 6, 7])
  check('gap entries 首屏仍是 4', first.value?.cursor, 4)
  await it.return()
}

// 3) cursor gap 有洞：整份 opening snapshot 重同步
{
  const it = open('case-hole')
  await it.next()
  const resync = await it.next()
  check('gap hole 重同步 snapshot cursor=7', [resync.value?.type, resync.value?.cursor], ['snapshot', 7])
  await it.return()
}

// 4) opening 带 projections/revision：快速首屏后收到修正状态
{
  const it = open('case-state')
  const first = await it.next()
  check('state 首屏无 projections', first.value?.projections, undefined)
  const resync = await it.next()
  check('state 修正帧 asOfSeq/revision', [resync.value?.type, resync.value?.projections?.asOfSeq, resync.value?.assistantStream?.revision], ['snapshot', 7, 1])
  await it.return()
}

// 5) maxMessages:1 原样交给宿主，只发 1 条且 hasMore=true
{
  const it = open('case-max', undefined, { maxMessages: 1 })
  const first = await it.next()
  const req = seenRequests.at(-1)?.request
  check('maxMessages:1 保留', req?.maxMessages, 1)
  check('maxMessages:1 只发 1 条且 hasMore', [first.value?.records?.length, first.value?.hasMore], [1, true])
  await it.return()
}

// 6) 首个 next 前取消：AbortError
{
  const client = new AbortController()
  const it = open('case-cancel', client.signal)
  client.abort()
  let error
  try { await it.next() } catch (e) { error = e }
  check('首个 next 前取消抛 AbortError', error?.name, 'AbortError')
  await it.return()
}

// 7) receipts：读失败抛错；正常 complete 后第二次不全扫
{
  const events = [{ type: 'user/message', seq: 0, time: 1, data: { id: 'm', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'hi' }] } }]
  class C { constructor() { this.promptReceipts = new WeakMap(); this.scans = 0 } hasPromptRequest() { return false } }
  const c = new C()
  installPromptReceiptFastPath({ controller: c, commands: undefined, logger: { info() {}, warn() {} }, diag: () => {} })
  const broken = { id: 'broken', seq: 1, inheritedEventCount: 0, snapshotEvents() { throw new Error('read fail') } }
  let threw = false
  try { c.hasPromptRequest(broken, 'r1') } catch { threw = true }
  check('receipts 读失败抛错', threw, true)
  let calls = 0
  const good = { id: 'good', seq: 1, inheritedEventCount: 0, snapshotEvents() { calls += 1; return events } }
  check('receipts 首次全扫命中', c.hasPromptRequest(good, 'r1'), true)
  check('receipts complete=true', c.promptReceipts.get(good)?.complete, true)
  const afterFirst = calls
  check('receipts 二次仍命中', c.hasPromptRequest(good, 'r1'), true)
  check('receipts 二次不再全扫', calls, afterFirst)
}

for (const dispose of cleanup.reverse()) await dispose?.()
rmSync(root, { recursive: true, force: true })
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)