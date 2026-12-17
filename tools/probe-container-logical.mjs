#!/usr/bin/env node
/** probe-container-logical.mjs — logicalLength 后 push/rebase/descriptor 回归。 */
import { createHybridContainer } from '../lib/compact-container.js'
let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const make = (prefixEnd = 5) => createHybridContainer({
  store: { materialize(seq) { if (seq < prefixEnd) return ev(seq); throw new Error('no:' + seq) } },
  prefixEnd, keepEvents: new Map(), tailEvents: Array.from({ length: 3 }, (_, i) => ev(prefixEnd + i)),
  state: { target: null }, onMutate: () => {}, diag: () => {},
})

// 1) logicalLength 后 push 必须可见并推进 logicalLength
{
  const c = make(5)
  c.length = 3
  check('截断后初始 length/读', [c.length, c[3]], [3, undefined])
  c.push(ev(3))
  check('push(seq=3) 后 length=4 且事件可见', [c.length, c[3]?.seq], [4, 3])
  c.push(ev(4))
  check('push(seq=4) 后 length=5 且事件可见', [c.length, c[4]?.seq], [5, 4])
  check('push 后越界读仍为 undefined', [c.length, c[5]], [5, undefined])
}

// 2) logicalLength 后越界索引写必须显式 RangeError（避免 eager Proxy 静默吞）
{
  const c = make(5)
  c.length = 3
  let error
  try { Reflect.set(c, '4', ev(4)) } catch (e) { error = e }
  check('log[4] 在 logicalLength=3 时显式 RangeError', error?.name, 'RangeError')
  check('拒绝后 length 仍 3、槽位不可见', [c.length, c[4]], [3, undefined])
  check('log[3] 末尾追加成功', [Reflect.set(c, '3', ev(3)), c.length, c[3]?.seq], [true, 4, 3])
}

// 3) push 跨 prefix/tail 边界
{
  const c = make(2)
  c.length = 1
  c.push(ev(1))
  c.push(ev(2))
  c.push(ev(3))
  check('跨 prefix/tail push 全部可见且连续', [c.length, c[1]?.seq, c[2]?.seq, c[3]?.seq], [4, 1, 2, 3])
}

// 3) rebase 保留 logicalLength，不静默恢复截断
{
  const c = make(5)
  c.length = 3
  c.rebaseTail(2, [ev(2), ev(3), ev(4)])
  check('rebase 后仍保留逻辑截断', c.length, 3)
  check('rebase 后隐藏前缀仍不可见', c[3], undefined)
  c.length = 5
  check('扩回物理长度不复活被截断旧事件', [c.length, c[3]], [5, undefined])
}

// 4) descriptor: 枚举不 readAt，但 get() 能拿到值
{
  const c = make(5)
  const before = c.compactStats.reads
  const keys = Object.keys(c)
  const desc = Object.getOwnPropertyDescriptor(c, '0')
  const afterEnum = c.compactStats.reads
  check('Object.keys 不 readAt', keys.length > 0 && afterEnum === before, true)
  check('descriptor 是 accessor 且 get() 返回事件', [typeof desc.get, desc.get?.()?.seq], ['function', 0])
  check('descriptor.value 可能 undefined 但 get 可取值', desc.get?.()?.seq, 0)
  const spread = { ...c }
  check('spread 得到真实事件', spread[0]?.seq, 0)
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)