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

// 0) 枚举不物化正文；spread/JSON 显式读取
{
  const beforeReads = container.compactStats.reads
  const keys = Object.keys(container)
  const afterKeys = container.compactStats.reads
  const forIn = []
  for (const key in container) forIn.push(key)
  const afterForIn = container.compactStats.reads
  const spread = { ...container }
  const afterSpread = container.compactStats.reads
  check('Object.keys 返回索引且不 readAt', [keys, afterKeys - beforeReads], [['0','1','2','3','4'], 0])
  check('for...in 不 readAt', [forIn, afterForIn - afterKeys], [['0','1','2','3','4'], 0])
  check('spread 显式逐条读取（size 条）', [Object.keys(spread).length, afterSpread - afterForIn], [5, 5])
  const beforeDesc = container.compactStats.reads
  const desc = Object.getOwnPropertyDescriptor(container, '0')
  check('索引描述符不 readAt（value 可为 undefined）', [desc.value, desc.enumerable, container.compactStats.reads - beforeDesc], [undefined, true, 0])
}

// 1) canonical array index only
check('canonical [1] 读取 seq1', container[1]?.seq, 1)
check('前导零 [01] 不当索引', container['01'], undefined)
check('前导零 [001] 不当索引', container['001'], undefined)
check('非整数串 [1.0] 不当索引', container['1.0'], undefined)
check('canonical in 为 true', '1' in container, true)
check('前导零 in 为 false', '01' in container, false)
check('非整数 in 为 false', '1.0' in container, false)
check('ownKeys 初始暴露 0..4 索引（length 非枚举）', Object.keys(container), ['0','1','2','3','4'])
check('getOwnPropertyDescriptor(01) undefined', Object.getOwnPropertyDescriptor(container, '01'), undefined)
check('Reflect.set [01] 作为普通属性写入', Reflect.set(container, '01', { hacked: true }), true)
check('[01] 可读回，且没有写槽位1', [container['01']?.hacked, container[1]?.seq], [true, 1])
check('[01] 自己成为普通自有属性', ['01' in container, Object.keys(container).includes('01')], [true, true])
check('2^32-2 是索引（越界返回 undefined）', container[String(2 ** 32 - 2)], undefined)
check('2^32-1 不是数组索引', ['4294967295' in container, container['4294967295']], [false, undefined])
check('delete 非索引 [01] 成功且不删槽位1', [Reflect.deleteProperty(container, '01'), container[1]?.seq], [true, 1])
check('delete 后 [01] 不再存在', '01' in container, false)
check('delete canonical [1] 安全 no-op 返回 true', Reflect.deleteProperty(container, '1'), true)
check('delete 后 [1] 仍存在（无洞）', container[1]?.seq, 1)
let deleteThrew = false
try { delete container[1] } catch { deleteThrew = true }
check('strict delete 索引不抛 trap TypeError', deleteThrew, false)
check('delete no-op 计数可见', container.compactStats.deleteIndexNoop >= 1, true)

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

// 2b) includes SameValueZero / 写契约 / 序列化
check('includes 命中已有事件', container.includes(container[2]), true)
check('includes 未命中普通对象', container.includes({}), false)
check('includes NaN 不误伤（容器内无 NaN）', container.includes(NaN), false)
{
  const c = createHybridContainer({ store: { materialize(seq) { const hit = [ev(0), ev(1), ev(2)][seq]; if (hit === undefined) throw new Error('no:' + seq); return hit } }, prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  check('set 追加位 c[5]=event 扩容成功', [Reflect.set(c, '5', ev(5)), c.length, c[5]?.seq], [true, 6, 5])
  let sparseError
  try { Reflect.set(c, '9', ev(9)) } catch (error) { sparseError = error }
  check('set 空洞位 c[9] 明确 RangeError（非 trap falsish）', [sparseError?.constructor?.name, /sparse index/u.test(String(sparseError?.message))], ['RangeError', true])
  check('defineProperty 普通字符串键可用', [Reflect.defineProperty(c, 'meta', { value: 1, configurable: true, writable: true, enumerable: true }), c.meta], [true, 1])
  check('defineProperty Symbol 键可用', (() => { const sym = Symbol('s'); return [Reflect.defineProperty(c, sym, { value: 2, configurable: true }), c[sym]] })(), [true, 2])
  check('普通 Symbol 赋值可用', (() => { const sym = Symbol('t'); c[sym] = 3; return c[sym] })(), 3)
  check('length 截断到 tail 内成功', [Reflect.set(c, 'length', 3), c.length], [true, 3])
  let lengthError
  try { Reflect.set(c, 'length', 3) ; Reflect.set(c, 'length', 7) } catch (error) { lengthError = error }
  check('length 扩容明确 RangeError', [lengthError?.constructor?.name, /array length expansion/u.test(String(lengthError?.message))], ['RangeError', true])
}
{
  const c = createHybridContainer({ store: { materialize(seq) { const hit = [ev(0), ev(1), ev(2)][seq]; if (hit === undefined) throw new Error('no:' + seq); return hit } }, prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  check('JSON.stringify 按数组内容序列化', JSON.stringify(c), JSON.stringify([ev(0), ev(1), ev(2), ev(3), ev(4)]))
  check('Object.keys 包含全部索引且不含 length', Object.keys(c), ['0','1','2','3','4'])
}

// 2c) 长度截断进入 prefix：逻辑隐藏；扩长显式拒绝（不留半合法态）
{
  const c = createHybridContainer({ store: { materialize(seq) { const hit = [ev(0), ev(1), ev(2)][seq]; if (hit === undefined) throw new Error('no:' + seq); return hit } }, prefixEnd: 3, keepEvents: new Map(), tailEvents: [ev(3), ev(4)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  c.length = 1
  check('length 截断进 prefix 不抛且长度=1', [c.length, c[0]?.seq, c[1]], [1, 0, undefined])
  let expandError
  try { c.length = 5 } catch (error) { expandError = error }
  check('跨隐藏区扩长显式 RangeError，状态不变', [expandError?.name, c.length, c[1]], ['RangeError', 1, undefined])
  check('前缀末尾追加推进逻辑长度', [Reflect.set(c, '1', ev(1)), c.length, c[1]?.seq], [true, 2, 1])
}

// 3) 旧项现状
check('isPlaceholderSeqOf(undefined) fail-closed=true', isPlaceholderSeqOf(undefined, 0), true)
check('rebaseTail 仍可收缩且新 tail 可读', (() => { container.rebaseTail(2, [ev(2), ev(3), ev(4)]); return container[2]?.seq })(), 2)

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)