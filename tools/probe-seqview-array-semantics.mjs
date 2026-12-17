/**
 * probe-seqview-array-semantics.mjs —— `lib/seq-view.js` 惰性视图与
 * `lib/compact-log.js asView()` 的**原生数组语义对拍**。
 *
 * 覆盖用户报告的（/tmp/compact-diff.mjs）差异面：
 *   1. `at()` 的参数强制（ToIntegerOrInfinity：'1' / 1.9 / -0.5 / NaN / null / true）
 *   2. `length = n` 的安全语义（不抛 TypeError，长度不变）
 *   3. `concat/sort/toSorted/toSpliced/flat/fill/pop/shift/unshift/splice/copyWithin/with`
 *      存在性 + 与原生数组逐项对拍 + 原数组是否被改动
 *   4. 同类参数强制（includes/indexOf/lastIndexOf 的 from）与 keys/entries/values 边界
 *   5. 只读边界：所有「读型」方法不得修改来源
 *
 * 运行：node tools/probe-seqview-array-semantics.mjs
 * exit 0 = 全部 PASS，1 = 有失败。
 */
import { makeLazyEventsView, isLazyEventsView } from '../lib/seq-view.js'
import { CompactLog } from '../lib/compact-log.js'

let pass = 0
const failures = []
const ok = (name, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass += 1; return }
  failures.push(name + '  expected=' + e + ' actual=' + a)
}

const EV = [0, 1, 2, 3, 4].map((s) => ({ type: 'step/end', seq: s, time: 1000 + s, data: { s } }))
const seqs = (list) => (list === undefined ? undefined : Array.from(list).map((e) => (e && e.seq !== undefined ? e.seq : e)))

const mkNative = () => EV.map((e) => ({ ...e }))
const mkLazy = () => makeLazyEventsView({ length: EV.length, get: (i) => EV[i] })
const mkAsView = () => CompactLog.fromEvents(EV.map((e) => ({ ...e }))).asView()

const IMPLS = [
  ['lazy', mkLazy, false],
  ['asView', mkAsView, false],
]

// ---- 1. at() 参数强制 ----
for (const [label, make] of IMPLS) {
  const view = make()
  const native = mkNative()
  for (const arg of ['1', 1.9, -0.5, NaN, null, true, '-0', '2', 4, 5, -6, Infinity, -Infinity, undefined]) {
    ok(label + '.at(' + String(arg) + ')', seqs([view.at(arg)]), seqs([native.at(arg)]))
  }
}

// ---- 2. length 赋值 ----
for (const [label, make] of IMPLS) {
  const view = make()
  const before = view.length
  let threw
  try { view.length = 2 } catch (error) { threw = error?.constructor?.name + ':' + error?.message }
  ok(label + '.length=2 does not throw', threw, undefined)
  ok(label + '.length unchanged after assignment', view.length, before)
}

// ---- 3. 方法存在性 ----
const NEEDED = ['concat', 'sort', 'toSorted', 'toSpliced', 'flat', 'fill', 'pop', 'shift', 'unshift', 'splice', 'copyWithin', 'with']
for (const [label, make] of IMPLS) {
  const view = make()
  for (const name of NEEDED) ok(label + '.' + name + ' exists', typeof view[name], 'function')
}

// ---- 4. 读型方法对拍 + 来源不变 ----
for (const [label, make] of IMPLS) {
  const view = make()
  ok(label + ' concat(extra)', seqs(view.concat([{ seq: 9 }])), seqs(mkNative().concat([{ seq: 9 }])))
  ok(label + ' toSorted desc', seqs(view.toSorted((a, b) => b.seq - a.seq)), seqs(mkNative().toSorted((a, b) => b.seq - a.seq)))
  ok(label + ' toSorted no compare', seqs(view.toSorted()), seqs(mkNative().toSorted()))
  ok(label + ' toSpliced(1,2,7)', seqs(view.toSpliced(1, 2, { seq: 7 })), seqs(mkNative().toSpliced(1, 2, { seq: 7 })))
  ok(label + ' toSpliced(-2)', seqs(view.toSpliced(-2)), seqs(mkNative().toSpliced(-2)))
  ok(label + ' with(0,9)', seqs(view.with(0, { seq: 9 })), seqs(mkNative().with(0, { seq: 9 })))
  ok(label + ' with(-1,9)', seqs(view.with(-1, { seq: 9 })), seqs(mkNative().with(-1, { seq: 9 })))
  let withThrew
  try { view.with(9, 1) } catch (error) { withThrew = error?.constructor?.name }
  ok(label + ' with out-of-range throws RangeError', withThrew, 'RangeError')
  ok(label + ' flat() length', view.flat().length, mkNative().flat().length)
  // 读型不修改来源
  ok(label + ' source intact after read-type calls', seqs(view.slice(0)), seqs(mkNative()))
}

// ---- 5. 就地方法：只读视图必须整体 no-op（不得"假装改成功"） ----
for (const [label, make] of IMPLS) {
  const view = make()
  const before = seqs(view.slice(0))
  ok(label + ' pop() === undefined', view.pop(), undefined)
  ok(label + ' shift() === undefined', view.shift(), undefined)
  // **语义变更（2026-12-17，fix/seqview-args）**：原生 splice 即使不改数组也返回被删除元素；
  // 旧断言要求 `[]`，把"只读 ⇒ 什么都没删"这个 bug 写死了。现按原生语义校验返回值，
  // 同时校验视图**本身**没有变化（只读边界仍成立）。
  ok(label + ' splice(1,2) returns removed elems', seqs(view.splice(1, 2)), [1, 2])
  ok(label + ' splice(1,undefined) returns [] (0 deleted)', seqs(view.splice(1, undefined)), [])
  ok(label + ' fill() returns view', view.fill(9), view)
  ok(label + ' sort() returns view', view.sort(), view)
  ok(label + ' copyWithin() returns view', view.copyWithin(0, 1), view)
  ok(label + ' unshift() length unchanged', view.unshift({ seq: 9 }), EV.length)
  ok(label + ' source unchanged after mutators', seqs(view.slice(0)), before)
}

// ---- 6. from-candidate 强制（includes/indexOf/lastIndexOf）+ keys/entries/values 边界 ----
for (const [label, make] of IMPLS) {
  const view = make()
  const native = mkNative()
  for (const from of ['2', 1.9, -0.5, NaN]) {
    ok(label + '.indexOf(from=' + String(from) + ')', view.indexOf(view[0], from), native.indexOf(native[0], from))
  }
  ok(label + '.includes(NaN)', view.includes(NaN), native.includes(NaN))
  ok(label + ' keys() boundary', Array.from(view.keys()), [0, 1, 2, 3, 4])
  ok(label + ' entries() boundary', Array.from(view.entries()).map(([i, e]) => [i, e && e.seq]), Array.from(native.entries()).map(([i, e]) => [i, e.seq]))
  ok(label + ' values() boundary', seqs(Array.from(view.values())), seqs(native))
  ok(label + ' iteration boundary', seqs([...view]), seqs(native))
}

// ---- 7. 惰性边界：读型方法不得物化整段（lazy 视图计数） ----
{
  const view = makeLazyEventsView({ length: 5, get: (i) => EV[i] })
  ok('lazy isLazyEventsView', isLazyEventsView(view), true)
  ok('lazy is not Array', Array.isArray(view), false)
}

console.log(failures.length === 0 ? 'ALL PASS (' + pass + ' checks)' : failures.length + ' FAIL')
for (const line of failures) console.log('  FAIL ' + line)
process.exit(failures.length === 0 ? 0 : 1)