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

// ---- E. 已知限制（残留 1）：首轮枚举/克隆只覆盖壳 + 已知 payload/extra 键；壳外顶层字段要等物化后才补齐 ----
{
  const ev = { type: 'tool/result', seq: 5, time: 105, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r5', role: 'tool', source: { kind: 'tool', callId: 'c4' }, content: [{ type: 'text', text: 'RESULT' }], toolCallId: 'c4' }, callId: 'c4', toolCallId: 'c4', isError: true, durationMs: 33 } }
  const { shell } = makeShell(ev, new Set(['message', 'callId', 'toolCallId']))
  const fresh = () => { let calls = 0; return { lazy: withLazyContractPayload(shell, () => { calls += 1; return structuredClone(ev) }, new Set(['message', 'callId', 'toolCallId'])), calls: () => calls } }
  const s1 = fresh(); const spreadObj = { ...s1.lazy.data }
  check('E1 首次 spread 触发 payload 物化（calls>0）', s1.calls() > 0, true)
  check('E2 首次 spread 漏掉壳外顶层字段 isError/durationMs（已知限制）', ['isError' in spreadObj, 'durationMs' in spreadObj], [false, false])
  check('E3 spread 后视图已补齐（后续 keys 含壳外字段）', ['isError', 'durationMs'].every((k) => Object.keys(s1.lazy.data).includes(k)), true)
  const s2 = fresh(); const jsonStr = JSON.stringify(s2.lazy.data)
  check('E4 首次 JSON.stringify 同样漏掉壳外字段（已知限制）', ['isError', 'durationMs'].every((k) => !jsonStr.includes('"' + k + '"')), true)
  const s3 = fresh(); const cloned = structuredClone(s3.lazy.data)
  check('E5 首次 structuredClone 同样漏掉壳外字段（已知限制）', ['isError' in cloned, 'durationMs' in cloned], [false, false])
  const s4 = fresh(); void s4.lazy.data.message
  check('E6 先读 payload 再 Object.keys → 含壳外字段', ['isError', 'durationMs'].every((k) => Object.keys(s4.lazy.data).includes(k)), true)
}

// ---- F. 残留 2（接受为 SOFT 损失）：turn/end 在真实 payload 表里没有条目 → 无 accessor → 永不物化 ----
{
  const longMsg = 'boom-' + 'x'.repeat(120)
  const ev = { type: 'turn/end', seq: 6, time: 106, data: { turn: 1, reason: { kind: 'error', error: { name: 'E', code: 'X', message: longMsg } } } }
  const { shell } = makeShell(ev, new Set())
  let calls = 0
  // 生产表里 turn/end 没有 payload/extra 键：makePackedLazyEvent / makeWindowLazyEvent 传的就是空集合。
  const lazy = withLazyContractPayload(shell, () => { calls += 1; return structuredClone(ev) }, new Set())
  const before = lazy.data.reason
  check('F1 壳上 reason 是归一化后的对象（无 name、message 被截断/丢失）', [before.error.name, String(before.error.message ?? '').length < longMsg.length], [undefined, true])
  check('F2 读 reason 零物化（无 payload accessor 可触发）', [calls, lazy.data.reason === before], [0, true])
  const cloned = structuredClone(lazy)
  check('F3 structuredClone 后仍是壳归一化值（SOFT 损失，已接受）', [cloned.data.reason.error.name, cloned.data.reason.error.message === longMsg, calls], [undefined, false, 0])
  check('F4 没有 accessor 就没有 completeLazyData：键集合仍是壳的键', Object.keys(cloned.data).sort(), Object.keys(shell.data).sort())
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)
