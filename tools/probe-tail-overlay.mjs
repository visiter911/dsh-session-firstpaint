#!/usr/bin/env node
/** probe-tail-overlay.mjs — makeTailOverlay 数值键/at/length/写入/数组方法回归。 */
import { makeTailOverlay } from '../lib/windowed-log.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const base = ['a', 'b', 'c']
const make = () => makeTailOverlay({ baseGet: (index) => base[index], baseLength: base.length, stats: {} })
const tail = make()

check('canonical [1] 读 base', tail[1], 'b')
check('[01] 不是索引', tail['01'], undefined)
check('[01] in false', '01' in tail, false)
check('set [01] 普通属性', Reflect.set(tail, '01', 'x'), true)
check('[01] 普通属性可读且不写槽位1', [tail['01'], tail[1]], ['x', 'b'])
check('[01] in true', '01' in tail, true)

check('at(Infinity) undefined（不 32 位截断）', tail.at(Infinity), undefined)
check('at(2**31) undefined', tail.at(2 ** 31), undefined)
check('at(1.9) 取 index1', tail.at(1.9), 'b')
check('at(-1) 取末项', tail.at(-1), 'c')
check('at(-Infinity) undefined', tail.at(-Infinity), undefined)

tail.length = 2 ** 31
check('length=2**31 不被 32 位截断/清空', tail.length, 2 ** 31)
tail.length = 3
check('length 恢复 3 后 base 仍可读', [tail.length, tail[1]], [3, 'b'])
let invalid
try { tail.length = Infinity } catch (error) { invalid = error }
check('length=Infinity 显式 RangeError', invalid?.name, 'RangeError')
invalid = undefined
try { tail.length = 2 ** 32 } catch (error) { invalid = error }
check('length=2**32 显式 RangeError', invalid?.name, 'RangeError')
invalid = undefined
try { tail.length = 1.5 } catch (error) { invalid = error }
check('length=1.5 显式 RangeError', invalid?.name, 'RangeError')

let sparse
try { Reflect.set(tail, 10, 'z') } catch (error) { sparse = error }
check('越界写 10 显式 RangeError（不造空洞）', [sparse?.name, tail.length], ['RangeError', 3])
check('末尾追加 3 成功', [Reflect.set(tail, 3, 'd'), tail.length, tail[3]], [true, 4, 'd'])

tail[0] = NaN
check('includes(NaN) 为 true（SameValueZero）', tail.includes(NaN), true)
check('indexOf(NaN) 为 -1（严格 ===）', tail.indexOf(NaN), -1)
check('findLast 从尾部找', tail.findLast((value) => typeof value === 'string'), 'd')
check('findLastIndex', tail.findLastIndex((value) => value === 'b'), 1)
check('reduce 求和', tail.reduce((sum, value) => sum + (typeof value === 'number' ? 1 : 0), 0), 1)
check('indexOf d', tail.indexOf('d'), 3)
check('keys/values 长度一致', [[...tail.keys()].length, [...tail.values()].length], [4, 4])

tail.length = 0
check('length=0 清空且后续读 undefined', [tail.length, tail[0]], [0, undefined])

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)