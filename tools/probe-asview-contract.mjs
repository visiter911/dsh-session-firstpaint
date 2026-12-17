#!/usr/bin/env node
/**
 * probe-asview-contract：CompactLog.asView() 原生数组语义回归。
 *
 * 运行：node tools/probe-asview-contract.mjs
 */
import { CompactLog } from '../lib/compact-log.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const log = CompactLog.fromEvents([ev(0), ev(1), ev(2), ev(3)])
const v = log.asView()

// ---- 1. canonical array index：'01' 不是下标 ----
check(v['1'] === v[1] && v[1]?.seq === 1, '1a canonical 下标可读', '')
check(v['01'] === undefined && !('01' in v), "1b '01' 是普通属性（undefined / in=false）", JSON.stringify({ value: v['01'], has: '01' in v }))
check(v['00'] === undefined && !('00' in v) && v['1e0'] === undefined && !('1e0' in v), '1c 00/1e0 均非下标', '')
check(v['99'] === undefined && !('99' in v), '1d 越界 canonical 下标 undefined / in=false', '')
check(v['-1'] === undefined && v['4294967295'] === undefined, '1e 负数/2^32-1 非数组下标', '')

// ---- 2. slice/indexOf 的 ToIntegerOrInfinity ----
check(v.slice('1').length === 3, "2a slice('1').length===3", String(v.slice('1').length))
check(v.slice(undefined, '2').length === 2, "2b slice(undefined,'2').length===2", String(v.slice(undefined, '2').length))
check(v.slice('1', undefined).length === 3, '2c slice(1, undefined) 到末尾', String(v.slice('1', undefined).length))
check(v.slice(-2).length === 2 && v.slice(-2)[0] === v[2], '2d slice 负下标', String(v.slice(-2).length))
check(v.slice(1.9, 3.9).length === 2, '2e slice 小数截断', String(v.slice(1.9, 3.9).length))
// 原生语义：indexOf(value, from) 从 from 起找；v[0] 在 0，from=2 时 -1。
check(v.indexOf(v[0], '2') === -1 && v.indexOf(v[1], '2') === -1, "2f indexOf 从 '2' 起（恰好反映原生）", String(v.indexOf(v[0], '2')))
check(v.indexOf(v[1], '1') === 1, "2g indexOf(v[1],'1')===1", String(v.indexOf(v[1], '1')))
check(v.lastIndexOf(v[0]) === 0 && v.lastIndexOf(v[0], '2') === 0 && v.lastIndexOf(v[3], Infinity) === 3, '2h lastIndexOf 省略/字符串/Infinity', JSON.stringify([v.lastIndexOf(v[0]), v.lastIndexOf(v[0], '2'), v.lastIndexOf(v[3], Infinity)]))
check(v.lastIndexOf(v[0], undefined) === 0, '2i lastIndexOf 显式 undefined 从 0 起（原生语义）', String(v.lastIndexOf(v[0], undefined)))
// 与用户复现同形：重复值 + from='2' 必须从 2 起命中。
const dup = Object.create(CompactLog.prototype)
const A = { type: 'a' }
const B = { type: 'b' }
dup.length = 4
dup.materialize = (index) => [A, B, A, B][index]
const dv = dup.asView()
check(dv.indexOf(A, '2') === 2, "2j indexOf(重复值,'2')===2（用户复现）", String(dv.indexOf(A, '2')))

// ---- 3. join 分隔符只 ToString 一次 ----
{
  let conversions = 0
  const sep = { toString() { conversions += 1; return '|' } }
  const joined = v.join(sep)
  check(conversions === 1, '3a 分隔符 ToString 只发生一次', String(conversions))
  check(joined.split('|').length === 4, '3b join 结果条数正确', joined.slice(0, 40))
  let symbolError
  try { v.join(Symbol('s')) } catch (e) { symbolError = e }
  check(symbolError instanceof TypeError, '3c Symbol 分隔符 TypeError', String(symbolError))
}

// ---- 4. includes 的 SameValueZero（用可返回 NaN 的 fake view 直接测方法） ----
const fake = Object.create(CompactLog.prototype)
fake.length = 3
fake.materialize = (index) => [1, Number.NaN, 3][index]
const fv = fake.asView()
check(fv.includes(Number.NaN) === true, '4a includes(NaN)===true（SameValueZero）', String(fv.includes(Number.NaN)))
check(fv.indexOf(Number.NaN) === -1, '4b indexOf(NaN)===-1（严格相等）', String(fv.indexOf(Number.NaN)))
check(fv.includes(3, 2) === true && fv.includes(1, '1') === false, '4c includes 的 from 走 ToIntegerOrInfinity', JSON.stringify({ a: fv.includes(3, 2), b: fv.includes(1, '1') }))

// ---- 5. at/entries/keys/values 一致性 ----
check(v.at('1') === v[1] && v.at(1.9) === v[1], "5a at('1')/at(1.9)", '')
check(v.at(-1) === v[3] && v.at(-5) === undefined && v.at(Infinity) === undefined, '5b at 负数/越界/Infinity', '')
const keys = [...v.keys()]
const entries = [...v.entries()]
const values = [...v.values()]
check(keys.length === 4 && keys.every((key, index) => key === index), '5c keys 0..length-1', JSON.stringify(keys))
check(entries.length === 4 && entries[2][0] === 2 && entries[2][1] === v[2], '5d entries 与下标一致', '')
check(values.length === 4 && values[2] === v[2], '5e values/Symbol.iterator 一致', '')

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1