/**
 * probe-seqview-args.mjs —— `splice`/`toSpliced` 的**实参个数**语义 + 只读视图返回值 + 动态 length。
 *
 * 覆盖用户报告的 P2/P3：
 *   1. `splice(start, undefined)` / `toSpliced(start, undefined)`：显式 undefined 是
 *      ToIntegerOrInfinity(undefined)=0 ⇒ **删 0 条**；只有实参个数 < 2 才删到末尾。
 *   2. 只读视图的 `splice` 必须**返回将被删除的元素**（原生即使不改也返回删除数组）。
 *   3. `pop/shift/unshift/splice` 走 resize 时，视图 length 必须**动态读取**当前值。
 *   4. `length` 赋值 warning **按视图去重**（同视图同值只提示一次）。
 *   5. toSpliced/concat/flat 等新方法仍保真。
 *
 * 运行：node tools/probe-seqview-args.mjs
 * exit 0 = 全部 PASS，1 = 有失败。
 */
import { makeLazyEventsView } from '../lib/seq-view.js'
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
const nums = (list) => (list === undefined ? undefined : Array.from(list).map((e) => (e && e.seq !== undefined ? e.seq : e)))

// ---------- 1. 实参个数语义（与原生对拍） ----------
// 原生基准（用纯数字数组，避免事件对象干扰）
const NAT = [1, 2, 3]
ok('native splice(1, undefined) returns []', NAT.splice(1, undefined), [])
ok('native [1,2,3,4].toSpliced(1, undefined).length', [1, 2, 3, 4].toSpliced(1, undefined).length, 4)

for (const [label, make] of [
  ['lazy', () => makeLazyEventsView({ length: EV.length, get: (i) => EV[i] })],
  ['asView', () => CompactLog.fromEvents(EV.map((e) => ({ ...e }))).asView()],
]) {
  // tee: 让视图长度与 [1,2,3] 对齐更直观 → 用 5 元素，验算与原生同口径
  const view = make()
  const total = view.length

  // (a) 显式 undefined ⇒ 删 0 条
  ok(label + ' toSpliced(1, undefined) keeps length', view.toSpliced(1, undefined).length, total)
  // (b) 完全省略 ⇒ 删到末尾
  ok(label + ' toSpliced(1) drops to end', view.toSpliced(1).length, 1)
  // (c) 显式 0 与显式 undefined 等价
  ok(label + ' toSpliced(1,0) keeps length', view.toSpliced(1, 0).length, total)
  // (d) 只读 splice 返回值 = 本应删除的元素
  ok(label + ' splice(1,2) returns removed elems', nums(view.splice(1, 2)), [1, 2])
  ok(label + ' splice(1, undefined) returns []', nums(view.splice(1, undefined)), [])
  ok(label + ' splice(1) returns tail', nums(view.splice(1)), [1, 2, 3, 4])
  // (e) splice 不改只读视图
  ok(label + ' splice does not shrink readonly view', view.length, total)
}

// ---------- 2. 读型方法保真 ----------
{
  const view = makeLazyEventsView({ length: EV.length, get: (i) => EV[i] })
  ok('toSpliced(1,2,{seq:9})', nums(view.toSpliced(1, 2, { seq: 9 })), [0, 9, 3, 4])
  ok('toSpliced(-2)', nums(view.toSpliced(-2)), [0, 1, 2])
  ok('concat([{seq:9}]) length', view.concat([{ seq: 9 }]).length, 6)
  ok('flat() length', view.flat().length, 5)
  ok('toSorted desc', nums(view.toSorted((a, b) => b.seq - a.seq)), [4, 3, 2, 1, 0])
  ok('with(-1,{seq:9})', nums(view.with(-1, { seq: 9 })), [0, 1, 2, 3, 9])
  ok('source intact', nums([...view]), [0, 1, 2, 3, 4])
}

// ---------- 3. resize ⇒ 动态 length ----------
{
  const backing = EV.slice()
  let warned = 0
  const view = makeLazyEventsView({
    length: backing.length,
    lengthOf: () => backing.length,
    get: (i) => backing[i],
    set: (i, v) => { backing[i] = v },
    resize: {
      remove: (from, count) => { backing.splice(from, count) },
      insert: (at, items) => { backing.splice(at, 0, ...items) },
    },
  })
  ok('resize: initial length', view.length, 5)
  ok('resize: pop returns last', view.pop()?.seq, 4)
  ok('resize: length follows backing after pop', view.length, 4)
  ok('resize: shift returns first', view.shift()?.seq, 0)
  ok('resize: length after shift', view.length, 3)
  ok('resize: unshift length', view.unshift({ seq: 9 }), 4)
  ok('resize: view[0] is unshifted', view[0]?.seq, 9)
  ok('resize: splice removes', nums(view.splice(1, 1)), [1])
  ok('resize: length after splice', view.length, 3)
  ok('resize: splice(start, undefined) removes 0', nums(view.splice(1, undefined)), [])
  ok('resize: length after splice(undefined)', view.length, 3)
  ok('resize: slice respects live length', view.slice(0).length, 3)
  void warned
}

// ---------- 4. warning 去重 ----------
{
  const seen = []
  const orig = process.emitWarning
  process.emitWarning = (msg, type) => { seen.push(String(msg)); }
  try {
    const view = makeLazyEventsView({ length: 5, get: (i) => EV[i] })
    for (let i = 0; i < 5; i += 1) { try { view.length = 2 } catch {} }
    ok('warning emitted at most once for same offender', seen.length <= 1, true)
    ok('warning mentions seq-view', seen.length > 0 && /seq-view/u.test(seen[0]), true)
    const other = makeLazyEventsView({ length: 5, get: (i) => EV[i] })
    other.length = 2
    ok('a different view warns again', seen.length, 2)
    try { view.length = 5 } catch {}
    try { view.length = 3 } catch {}
    ok('new different value warns once more', seen.length, 3)
  } finally {
    process.emitWarning = orig
  }
}

console.log(failures.length === 0 ? 'ALL PASS (' + pass + ' checks)' : failures.length + ' FAIL')
for (const line of failures) console.log('  FAIL ' + line)
process.exit(failures.length === 0 ? 0 : 1)