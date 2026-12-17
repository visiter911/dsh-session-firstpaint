#!/usr/bin/env node
/**
 * probe-seqview-methods：惰性视图/asView 数组方法补齐与原生语义回归。
 *
 * 运行：node tools/probe-seqview-methods.mjs
 */
import { makeLazyEventsView } from '../lib/seq-view.js'
import { CompactLog } from '../lib/compact-log.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const data = [10, 20, 30, 20]
const view = makeLazyEventsView({ length: data.length, get: (index) => data[index] })

// ---- 1. lastIndexOf：显式 undefined -> 0；省略 -> length-1；-Infinity -> -1 ----
check(view.lastIndexOf(20) === 3, '1a lastIndexOf 省略 from === 3', String(view.lastIndexOf(20)))
check(view.lastIndexOf(20, undefined) === -1, '1b lastIndexOf 显式 undefined 从 0 起（原生 -1）', String(view.lastIndexOf(20, undefined)))
check(view.lastIndexOf(view[1], 0) === -1, '1c lastIndexOf(arr[1],0) === -1', String(view.lastIndexOf(view[1], 0)))
check(view.lastIndexOf(view[1], -Infinity) === -1, '1d lastIndexOf(arr[1],-Infinity) === -1', String(view.lastIndexOf(view[1], -Infinity)))
check(view.lastIndexOf(20, -2) === 1, '1e lastIndexOf(20,-2) === 1', String(view.lastIndexOf(20, -2)))

// ---- 2. 方法补齐（存在 + 原生语义） ----
for (const name of ['join', 'reduce', 'reduceRight', 'findIndex', 'findLastIndex', 'flatMap', 'push', 'reverse', 'toLocaleString', 'toString']) {
  check(typeof view[name] === 'function', '2 缺少方法 ' + name, typeof view[name])
}
// join：分隔符一次 ToString；null/undefined -> ''；Symbol TypeError
{
  let conversions = 0
  const sep = { toString() { conversions += 1; return '|' } }
  check(view.join(sep) === '10|20|30|20' && conversions === 1, '2a join 分隔符只转换一次', JSON.stringify({ out: view.join(sep), conversions }))
  let symbolError
  try { view.join(Symbol('s')) } catch (e) { symbolError = e }
  check(symbolError instanceof TypeError, '2b join(Symbol) TypeError', String(symbolError))
  const nulls = makeLazyEventsView({ length: 3, get: (i) => [1, null, undefined][i] })
  check(nulls.join('|') === '1||', "2c join null/undefined -> ''", nulls.join('|'))
  check(view.toString() === view.join(','), '2d toString === join(",")', '')
}
// reduce / reduceRight
check(view.reduce((acc, value) => acc + value, 0) === 80, '2e reduce 求和', '')
check(view.reduceRight((acc, value) => acc + String(value), '') === '20302010', '2f reduceRight 逆序', String(view.reduceRight((acc, value) => acc + String(value), '')))
{
  let error
  try { makeLazyEventsView({ length: 0, get: () => undefined }).reduce((a, b) => a + b) } catch (e) { error = e }
  check(error instanceof TypeError, '2g 空视图 reduce 无初值 TypeError', String(error))
}
// findIndex / findLastIndex
check(view.findIndex((value) => value === 20) === 1 && view.findLastIndex((value) => value === 20) === 3, '2h findIndex/findLastIndex', JSON.stringify([view.findIndex((v) => v === 20), view.findLastIndex((v) => v === 20)]))
check(view.findIndex((value) => value === 999) === -1 && view.findLastIndex((value) => value === 999) === -1, '2i findIndex 未命中 -1', '')
// flatMap
check(JSON.stringify(view.flatMap((value) => [value, value])) === JSON.stringify([10, 10, 20, 20, 30, 30, 20, 20]), '2j flatMap', JSON.stringify(view.flatMap((v) => [v, v])))
// push / reverse 只读 no-op，但不抛 TypeError
{
  let pushResult, reverseResult, pushError, reverseError
  try { pushResult = view.push(99) } catch (e) { pushError = e }
  try { reverseResult = view.reverse() } catch (e) { reverseError = e }
  check(pushError === undefined && pushResult === 4 && view.length === 4, '2k push 只读 no-op 返回原长度', JSON.stringify({ pushResult, error: String(pushError) }))
  check(reverseError === undefined && reverseResult === view && view[0] === 10, '2l reverse 只读 no-op 返回视图自身', JSON.stringify({ same: reverseResult === view, error: String(reverseError) }))
}

// ---- 3. splice 只读返回应删元素（不改视图） ----
{
  const removed = view.splice(1, 2)
  check(JSON.stringify(removed) === JSON.stringify([20, 30]) && view.length === 4 && view[1] === 20, '3a splice 只读返回删除元素且不改视图', JSON.stringify({ removed, len: view.length }))
}

// ---- 4. asView 缺 push/reverse（以及 lastIndexOf 语义） ----
const events = [0, 1, 2, 3].map((seq) => ({ type: 'user/message', seq, time: 1, data: { content: [{ type: 'text', text: 't' + seq }] } }))
const av = CompactLog.fromEvents(events).asView()
{
  let pushResult, reverseResult, pushError, reverseError
  try { pushResult = av.push({ type: 'x' }) } catch (e) { pushError = e }
  try { reverseResult = av.reverse() } catch (e) { reverseError = e }
  check(pushError === undefined && pushResult === 4 && av.length === 4, '4a asView push 只读 no-op 返回原长度', JSON.stringify({ pushResult, error: String(pushError) }))
  check(reverseError === undefined && reverseResult === av && av[0]?.seq === 0, '4b asView reverse 只读 no-op 返回自身', JSON.stringify({ same: reverseResult === av, error: String(reverseError) }))
  check(av.lastIndexOf(av[1], 0) === -1 && av.lastIndexOf(av[0], undefined) === 0, '4c asView lastIndexOf 原生语义', JSON.stringify([av.lastIndexOf(av[1], 0), av.lastIndexOf(av[0], undefined)]))
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1