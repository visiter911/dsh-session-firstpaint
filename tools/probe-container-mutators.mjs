#!/usr/bin/env node
/** probe-container-mutators.mjs — 容器就地方法 seq/原子性/逻辑截断复活回归。 */
import { createHybridContainer } from '../lib/compact-container.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq, time = 1000 + seq) => ({ type: 'user/message', seq, time, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const make = (prefixEnd = 0, tail = [ev(0), ev(1), ev(2), ev(3), ev(4)]) => createHybridContainer({
  store: { materialize(seq) { throw new Error('unexpected materialize:' + seq) } },
  prefixEnd, keepEvents: new Map(), tailEvents: tail, state: { target: null }, onMutate: () => {}, diag: () => {},
})
const seqOk = (c) => Array.from({ length: c.length }, (_, i) => c[i]?.seq === i).every(Boolean)

// 1) 纯 tail 的五个就地操作
{
  const c = make()
  const out = c.shift()
  check('纯 tail shift 返回 seq0 且 seq=下标', [out?.seq, c.length, seqOk(c)], [0, 4, true])
  c.unshift(ev(99))
  check('纯 tail unshift 后 seq=下标', [c.length, seqOk(c), c[0]?.seq], [5, true, 0])
  c.fill(ev(77), 1, 3)
  check('纯 tail fill 后 seq=下标', [seqOk(c), c[1]?.seq, c[2]?.seq], [true, 1, 2])
  c.copyWithin(0, 2, 4)
  check('纯 tail copyWithin 后 seq=下标', [seqOk(c), c[0]?.seq, c[1]?.seq], [true, 0, 1])
  c.sort((a, b) => a.time - b.time)
  check('纯 tail sort 后 seq=下标', [seqOk(c), c.length], [true, 5])
  c.splice(1, 0, ev(88))
  check('纯 tail splice 净增长后 seq=下标', [c.length, seqOk(c)], [6, true])
}

// 2) splice 显式 undefined 删除 0 条（不是删到尾）
{
  const c = make()
  c.splice(1, undefined)
  check('splice(1, undefined) 删 0 条', c.length, 5)
  c.splice(1)
  check('splice(1) 删到尾部', c.length, 1)
}

// 3) 前缀区选项 seq 一致
{
  const p = createHybridContainer({
    store: { materialize(seq) { return ev(seq) } },
    prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {},
  })
  p.copyWithin(0, 1, 4)
  check('前缀区 copyWithin 后 seq=下标', [p.length, seqOk(p)], [5, true])
  p.fill(ev(9), 1, 3)
  check('前缀区 fill 后 seq=下标', [p.length, seqOk(p)], [5, true])
  p.shift()
  check('前缀区 shift 后 seq=下标', [p.length, seqOk(p)], [4, true])
}

// 4) logicalLength 后 length 扩回不复活旧事件
{
  const c = make(5, [ev(5), ev(6)])
  c.length = 3
  c.push(ev(3))
  c.push(ev(4))
  let expandError
  try { c.length = 7 } catch (error) { expandError = error }
  check('跨隐藏区扩长显式拒绝且不复活旧 5/6', [expandError?.name, c.length, c[5], c[6]], ['RangeError', 5, undefined, undefined])
  check('重新 push 后 5 才可见', [Reflect.set(c, '5', ev(5)), c.length, c[5]?.seq], [true, 6, 5])
}

// 5) sort 遇到 evicted/不可读前缀：原子失败，不半改
{
  const c = createHybridContainer({
    store: { materialize(seq) { if (seq === 1) throw new Error('evicted'); return ev(seq) } },
    prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {},
  })
  const before = [c.length, c[0]?.seq, c[4]?.seq]
  let error
  try { c.sort((a, b) => a.time - b.time) } catch (e) { error = e }
  check('不可读前缀 sort 显式失败', error !== undefined, true)
  check('失败后状态未半改', [c.length, c[0]?.seq, c[4]?.seq], before)
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)