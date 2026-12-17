#!/usr/bin/env node
/** probe-container-hidden.mjs — 隐藏区间 stale / lastIndexOf 显式 undefined / reverse/toLocaleString。 */
import { createHybridContainer } from '../lib/compact-container.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq, time = 1000 + seq) => ({ type: 'user/message', seq, time, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const make = (prefixEnd = 5, tail = [ev(5), ev(6)]) => createHybridContainer({ store: { materialize(seq) { return ev(seq) } }, prefixEnd, keepEvents: new Map(), tailEvents: tail, state: { target: null }, onMutate: () => {}, diag: () => {} })
const seqOk = (c) => Array.from({ length: c.length }, (_, i) => c[i]?.seq === i).every(Boolean)

// 1) 精确 repro：length=4 → push4 → length=5 → push5 → push6
{
  const c = make()
  c.length = 4
  c.push(ev(4))
  c.length = 5
  c.push(ev(5))
  c.push(ev(6))
  check('repro 后 length=7 且 seq=下标', [c.length, seqOk(c)], [7, true])
  check('repro 后 5/6 可见（不被 hidden 判 undefined）', [c[5]?.seq, c[6]?.seq], [5, 6])
  check('Object.keys 索引对应值全部非 undefined', Object.keys(c).filter((key) => /^\d+$/u.test(key)).every((key) => c[key] !== undefined), true)
}

// 2) 相邻：不经过 setLength，直接 truncate→push 三次
{
  const c = make()
  c.length = 4
  c.push(ev(4)); c.push(ev(5)); c.push(ev(6))
  check('相邻 truncate→push→push→push 全可见', [c.length, seqOk(c), c[5]?.seq, c[6]?.seq], [7, true, 5, 6])
}

// 3) lastIndexOf 显式 undefined 与省略的差别
{
  const shared = ev(1)
  const c = createHybridContainer({ store: { materialize(seq) { return seq === 0 ? ev(0) : shared } }, prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  check('lastIndexOf(value, undefined) 只查 index0', c.lastIndexOf(shared, undefined), -1)
  check('lastIndexOf(value) 省略时查全表', c.lastIndexOf(shared), 2)
}

// 4) reverse 原子 + seq 一致
{
  const c = createHybridContainer({ store: { materialize(seq) { return ev(seq) } }, prefixEnd: 0, keepEvents: new Map(), tailEvents: [ev(0), ev(1), ev(2)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  const ret = c.reverse()
  check('reverse 返回 target 数组、顺序反转且 seq=下标', [Array.isArray(ret), ret.map((e) => e.time), seqOk(c)], [true, [1002,1001,1000], true])
}

// 5) toLocaleString 与原生数组口径
{
  const c = createHybridContainer({ store: { materialize(seq) { return ev(seq) } }, prefixEnd: 0, keepEvents: new Map(), tailEvents: [ev(0), ev(1), ev(2)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  check('toLocaleString 与 Array 一致', c.toLocaleString(), Array.from(c).toLocaleString())
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)