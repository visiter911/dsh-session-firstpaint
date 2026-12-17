#!/usr/bin/env node
/** probe-hidden-restore2.mjs — 隐藏区全部恢复后 settle + rebase 可正常。 */
import { createHybridContainer } from '../lib/compact-container.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const make = () => createHybridContainer({ store: { materialize(seq) { return ev(seq) } }, prefixEnd: 5, keepEvents: new Map(), tailEvents: [ev(5), ev(6)], state: { target: null }, onMutate: () => {}, diag: () => {} })

// 1) 精确 repro：push 补满前缀后 rebasePrefix 成功
{
  const c = make()
  c.length = 3
  c.push(ev(3))
  c.push(ev(4))
  check('push 补满后 length=5、seq 正确', [c.length, c[3]?.seq, c[4]?.seq], [5, 3, 4])
  const ok = c.rebasePrefix(4, [ev(4)])
  check('隐藏区全部恢复后 rebasePrefix 成功', [ok?.prefixEnd, c.prefixEnd, c.length, c[4]?.seq], [4, 4, 5, 4])
}

// 2) writeIndex (Reflect.set) 路径同样 settle
{
  const c = make()
  c.length = 3
  Reflect.set(c, '3', ev(3))
  Reflect.set(c, '4', ev(4))
  const ok = c.rebasePrefix(4, [ev(4)])
  check('writeIndex 补满后 rebasePrefix 成功', [c.length, ok?.prefixEnd, c.prefixEnd], [5, 4, 4])
}

// 3) 只恢复部分隐藏：仍拒绝 rebase
{
  const c = make()
  c.length = 3
  c.push(ev(3))
  let error
  try { c.rebasePrefix(4, [ev(4)]) } catch (e) { error = e }
  check('部分恢复不得误清 hidden', error?.code, 'SFP-COMPACT-REBASE-TRUNCATED')
  check('部分恢复后 length 仍 4', c.length, 4)
}

// 4) settle 后旧 tail 不复活，且追加正常
{
  const c = make()
  c.length = 3
  c.push(ev(3)); c.push(ev(4))
  check('settle 后旧 tail 5/6 不可见', [c[5], c[6]], [undefined, undefined])
  c.push(ev(5))
  check('settle 后 push5 正常', [c.length, c[5]?.seq], [6, 5])
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)