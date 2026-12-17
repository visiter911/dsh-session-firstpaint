#!/usr/bin/env node
/**
 * probe-container-proxy.mjs — compact-container Proxy 数值键/统计副本/旧项回归。
 * 运行：node tools/probe-container-proxy.mjs
 */
import { createHybridContainer } from '../lib/compact-container.js'
import { isPlaceholderSeqOf } from '../lib/compact-log.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const container = createHybridContainer({
  store: { materialize(seq) { const hit = [ev(0), ev(1), ev(2)][seq]; if (hit === undefined) throw new Error('no:' + seq); return hit } },
  prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {},
})

// 1) canonical array index only
check('canonical [1] 读取 seq1', container[1]?.seq, 1)
check('前导零 [01] 不当索引', container['01'], undefined)
check('前导零 [001] 不当索引', container['001'], undefined)
check('非整数串 [1.0] 不当索引', container['1.0'], undefined)
check('canonical in 为 true', '1' in container, true)
check('前导零 in 为 false', '01' in container, false)
check('非整数 in 为 false', '1.0' in container, false)
check('ownKeys 只暴露 length', Object.keys(container), [])
check('getOwnPropertyDescriptor(01) undefined', Object.getOwnPropertyDescriptor(container, '01'), undefined)
check('Reflect.set [01] 作为普通属性写入', Reflect.set(container, '01', { hacked: true }), true)
check('[01] 可读回，且没有写槽位1', [container['01']?.hacked, container[1]?.seq], [true, 1])
check('[01] 自己成为普通自有属性', ['01' in container, Object.keys(container)], [true, ['01']])
check('2^32-2 是索引（越界返回 undefined）', container[String(2 ** 32 - 2)], undefined)
check('2^32-1 不是数组索引', ['4294967295' in container, container['4294967295']], [false, undefined])
check('delete 非索引 [01] 成功且不删槽位1', [Reflect.deleteProperty(container, '01'), container[1]?.seq], [true, 1])
check('delete 后 [01] 不再存在', '01' in container, false)
check('delete canonical [1] 显式失败', Reflect.deleteProperty(container, '1'), false)
check('delete 后 [1] 仍存在', container[1]?.seq, 1)

// 2) compactStats 深拷贝
{
  const before = container.compactStats
  const beforeReal = before.realAtByState.real
  const beforeEvictKeys = Object.keys(before.evictedByType).length
  const copy = container.compactStats
  copy.reads = 999999
  copy.evictedByType.hack = 999
  copy.realAtByState.real = 999
  const after = container.compactStats
  check('compactStats 顶层副本不污染内部', after.reads !== 999999, true)
  check('compactStats evictedByType 深拷贝不污染内部', after.evictedByType.hack, undefined)
  check('compactStats realAtByState 深拷贝不污染内部', after.realAtByState.real, beforeReal)
  check('compactStats 内部 evictedByType 仅原键', Object.keys(after.evictedByType).length, beforeEvictKeys)
}

// 3) 旧项现状
check('isPlaceholderSeqOf(undefined) fail-closed=true', isPlaceholderSeqOf(undefined, 0), true)
check('rebaseTail 仍可收缩且新 tail 可读', (() => { container.rebaseTail(2, [ev(2), ev(3), ev(4)]); return container[2]?.seq })(), 2)

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)