#!/usr/bin/env node
/**
 * probe-lazy-scalar-read.mjs — P2 回归：读 lazy.data 的壳内标量不得触发整条事件物化。
 *
 * 2fe04c3 把 data 做成「一访问就整条物化」的 getter：lazy.data.turn（turn/start 壳里本来
 * 就有 turn）也会调用 materialize()（packed 下 = 同步 fetchSeq/rangeRead）。物化失败时，
 * 过去仍可读的壳内标量也会抛 SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL。
 * 现在：壳内标量是普通数据属性（零物化）；只有 payload accessor 才按需物化。
 *
 * 运行：node tools/probe-lazy-scalar-read.mjs
 */
import { ShellSidecar, materializedSetOf } from '../lib/packed-shell.js'
import { withLazyContractPayload } from '../lib/windowed-log.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}
function makeShell(ev, payloadKeys) {
  const sc = ShellSidecar.fromEvents([ev], { materialized: materializedSetOf([ev], { tailStart: 1 }), tailEvents: [] })
  return { shell: sc.shellAt(0, { allowPayload: true }), payloadKeys }
}

// ---- A. turn/start：读 data 本身 + data.turn 零物化 ----
{
  const ev = { type: 'turn/start', seq: 0, time: 100, data: { turn: 7 } }
  const { shell } = makeShell(ev, new Set())
  let calls = 0
  const lazy = withLazyContractPayload(shell, () => { calls += 1; return structuredClone(ev) }, new Set())
  check('A1 构造后零物化', calls, 0)
  void lazy.data
  check('A2 读 data 对象本身零物化', calls, 0)
  check('A3 data.turn 读壳内标量正确', lazy.data.turn, 7)
  check('A4 data.turn 零物化', calls, 0)
  const cloned = structuredClone(lazy)
  check('A5 structuredClone(turn/start) 数据正确', cloned.data, { turn: 7 })
  check('A6 turn/start 的 clone 不需要物化（无 payload 字段）', calls, 0)
}

// ---- B. step/start / 多标量壳：读 turn/step 零物化 ----
{
  const ev = { type: 'step/start', seq: 1, time: 101, data: { turn: 2, step: 3 } }
  const { shell } = makeShell(ev, new Set())
  let calls = 0
  const lazy = withLazyContractPayload(shell, () => { calls += 1; return structuredClone(ev) }, new Set())
  check('B1 data.turn + data.step 都正确', [lazy.data.turn, lazy.data.step], [2, 3])
  check('B2 读 turn/step 零物化', calls, 0)
}

// ---- C. payload 字段才触发物化（且只触发一次）----
{
  const ev = { type: 'user/message', seq: 2, time: 102, surfaceOp: 'append', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } }
  const { shell } = makeShell(ev, new Set(['content', 'source']))
  let calls = 0
  const lazy = withLazyContractPayload(shell, () => { calls += 1; return structuredClone(ev) }, new Set(['content', 'source']))
  check('C1 data.id / data.role 零物化', [lazy.data.id, lazy.data.role, calls], ['u2', 'user', 0])
  check('C2 读 payload content 得到真身', lazy.data.content[0].text, 'hello')
  check('C3 读 payload 才物化一次', calls, 1)
  check('C4 之后再读标量仍零额外物化', [lazy.data.id, calls], ['u2', 1])
  check('C5 structuredClone 数据与真身一致', structuredClone(lazy).data, ev.data)
}

// ---- D. 物化失败：壳内标量仍可读，payload 才抛统一错误码 ----
{
  const ev = { type: 'user/message', seq: 3, time: 103, surfaceOp: 'append', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] } }
  const { shell } = makeShell(ev, new Set(['content', 'source']))
  let calls = 0
  const lazy = withLazyContractPayload(shell, () => { calls += 1; throw new Error('disk down') }, new Set(['content', 'source']))
  let scalarThrew = false
  try { if (lazy.data.id !== 'u3' || lazy.data.role !== 'user') scalarThrew = true } catch { scalarThrew = true }
  check('D1 物化失败时壳内标量仍可读（不抛）', [scalarThrew, lazy.data.id, calls], [false, 'u3', 0])
  let code = ''
  try { void lazy.data.content } catch (error) { code = String(error.code) }
  check('D2 读 payload 才抛 SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL', code, 'SFP-LAZY-PAYLOAD-MATERIALIZE-FAIL')
  check('D3 失败后壳内标量仍可读', [lazy.data.id, lazy.data.role], ['u3', 'user'])
  check('D4 失败计数为 1（payload 尝试一次）', calls, 1)
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)
