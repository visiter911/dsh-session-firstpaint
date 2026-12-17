#!/usr/bin/env node
/** probe-container-logical2.mjs — 无洞 length / rebase 隐藏区 / 标记保真 / 非事件写入回归。 */
import { createHybridContainer } from '../lib/compact-container.js'
import { isSkeletonEvent, markSkeleton } from '../lib/slim-events.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq, time = 1000 + seq) => ({ type: 'user/message', seq, time, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const make = (prefixEnd = 0, tailEvents = [ev(0), ev(1)]) => createHybridContainer({
  store: { materialize(seq) { return ev(seq) } },
  prefixEnd, keepEvents: new Map(), tailEvents, state: { target: null }, onMutate: () => {}, diag: () => {},
})

// 1) length 扩长显式拒绝，不留半合法态
{
  const c = make(0, [ev(0), ev(1)])
  c.length = 2
  let error
  try { c.length = 5 } catch (e) { error = e }
  check('length 扩长显式 RangeError', error?.name, 'RangeError')
  check('失败后 length 仍 2、槽位不存在', [c.length, c[2]], [2, undefined])
  check('forEach/map 不出现 undefined 元素', (() => { const seen = []; c.forEach((v) => seen.push(v?.seq)); return [seen, c.map((v) => v?.seq)] })(), [[0,1],[0,1]])
}

// 2) 截断存在时 rebase 显式拒绝（不复活旧 tail、不清 hidden）
{
  const c = make(5, [ev(5), ev(6)])
  c.length = 2
  let error
  try { c.rebasePrefix(3, [ev(3), ev(4)]) } catch (e) { error = e }
  check('截断存在时 rebase 显式 REBASE-TRUNCATED', error?.code, 'SFP-COMPACT-REBASE-TRUNCATED')
  check('拒绝后 length/隐藏状态不变', [c.length, c[2], c[5]], [2, undefined, undefined])
}

// 3) 骨架标记在就地搬位后仍保真
{
  const skeleton = (seq) => markSkeleton({ ...ev(seq, 2000 - seq), data: { ...ev(seq).data, content: [] } })
  const events = [skeleton(0), skeleton(1), skeleton(2)]
  const c = make(0, events)
  c.sort((a, b) => b.time - a.time)
  check('sort 后全部仍 isSkeletonEvent', Array.from({ length: c.length }, (_, i) => isSkeletonEvent(c[i])), [true, true, true])
  c.copyWithin(0, 1, 2)
  check('copyWithin 后骨架标记保真', [isSkeletonEvent(c[0]), c[0]?.seq], [true, 0])
  c.shift()
  check('shift 后骨架标记保真', [isSkeletonEvent(c[0]), c[0]?.seq], [true, 0])
  c.splice(1, 0, skeleton(9))
  check('splice 插入骨架后全部保真', Array.from({ length: c.length }, (_, i) => isSkeletonEvent(c[i])).every(Boolean), true)
}

// 4) fill 非事件值拒绝且状态不变
{
  const c = make(0, [ev(0), ev(1)])
  const before = [c.length, c[0]?.seq, c[1]?.seq]
  let error
  try { c.fill(42) } catch (e) { error = e }
  check('fill(42) 显式拒绝', error?.code, 'SFP-COMPACT-INPLACE-NON-EVENT')
  check('拒绝后状态不变', [c.length, c[0]?.seq, c[1]?.seq], before)
}

// 5) 克隆保留非枚举描述符
{
  const special = ev(0)
  Object.defineProperty(special, 'hidden', { value: 'keep', enumerable: false })
  const c = make(0, [special, ev(1)])
  c.sort((a, b) => 0)
  check('搬位后非枚举属性保留', c[0].hidden, 'keep')
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)