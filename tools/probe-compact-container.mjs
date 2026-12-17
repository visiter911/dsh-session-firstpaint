#!/usr/bin/env node
/**
 * probe-compact-container：compact 容器正确性（tail 对齐 / rebase / writeIndex / push / join /
 * decompact 可见失败 / PackedOps 越界）。
 *
 * 运行：node tools/probe-compact-container.mjs
 */
import { createHybridContainer } from '../lib/compact-container.js'
import { registerCompactRecord, compactWriteHint, catchSuppressedStats } from '../lib/compact-view.js'
import { PackedOps } from '../lib/compact-log.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const prefixStore = (events) => ({ materialize(seq) { const hit = events[seq]; if (hit === undefined) throw new Error('no-materialize:' + seq); return hit } })
function makeContainer({ prefixEnd, prefix = [], tail = [], mutate = undefined, state = { target: null } }) {
  const container = createHybridContainer({
    store: prefixStore(prefix), prefixEnd, keepEvents: new Map(), tailEvents: tail,
    state, onMutate: mutate, diag: () => {},
  })
  return { container, state }
}

// ---- 1. readAt 尾部必须校验 tail.seq === seq ----
{
  const { container } = makeContainer({
    prefixEnd: 2, prefix: [ev(0), ev(1)],
    // 下标 1 对应 seq=3，却放 seq=99（错位）
    tail: [ev(2), { ...ev(3), seq: 99 }],
  })
  let error
  try { void container[3] } catch (e) { error = e }
  check(error?.code === 'SFP-COMPACT-TAILGONE', '1a 错位 tail 条目 → TAILGONE', String(error?.code ?? error))
  check(container[2] === undefined ? false : container[2].seq === 2, '1b 对齐 tail 条目正常返回', '')
}

// ---- 2. rebaseTail 完整对齐 + 总长 + onMutate/缓存 ----
{
  const mutations = []
  const { container } = makeContainer({
    prefixEnd: 3, prefix: [ev(0), ev(1), ev(2)],
    tail: [ev(3), ev(4)], mutate: (kind) => mutations.push(kind),
  })
  let misaligned
  try { container.rebasePrefix(1, [ev(1), { ...ev(2), seq: 7 }]) } catch (e) { misaligned = e }
  check(misaligned?.code === 'SFP-COMPACT-REBASE-INVALID', '2a 非首条错位 → REBASE-INVALID', String(misaligned?.code ?? misaligned))
  let grown
  try { container.rebasePrefix(3, [ev(3), ev(4), ev(5)]) } catch (e) { grown = e }
  check(grown?.code === 'SFP-COMPACT-REBASE-INVALID', '2b 总长放大 → REBASE-INVALID', String(grown?.code ?? grown))
  const out = container.rebasePrefix(1, [ev(1), ev(2)])
  check(out.prefixEnd === 1 && out.tailLength === 2, '2c 合法收缩生效', JSON.stringify(out))
  check(mutations.includes('rebase-tail'), '2d rebase 调 onMutate', JSON.stringify(mutations))
  // 收缩后旧前缀 seq>=1 不应再留在保留集（该容器保留集为空，用 readAt 确认基准已变）
  check(container.prefixEnd === 1, '2e prefixEnd 基准已更新', String(container.prefixEnd))
}

// ---- 3. writeIndex：整数/边界/版本/onMutate（切换后 + 未切换尾写） ----
{
  const mutations = []
  const { container, state } = makeContainer({
    prefixEnd: 2, prefix: [ev(0), ev(1)], tail: [ev(2), ev(3)],
    mutate: (kind) => mutations.push(kind),
  })
  const beforeTailVersion = container.realAtState(4).version
  check(Reflect.set(container, 4, ev(4)) === true && container.length === 5, '3a 未切换尾写合法追加位成功', String(container.length))
  check(container.realAtState(5).version > beforeTailVersion, '3b 尾写推进 truthVersion', '')
  check(mutations.includes('write-index-tail'), '3c 尾写调 onMutate', JSON.stringify(mutations))
  let outOfRange
  try { Reflect.set(container, 6, ev(6)) } catch (error) { outOfRange = error }
  check(outOfRange?.name === 'RangeError' && container.length === 5, '3d 尾写越界以显式 RangeError 拒绝（不造空洞）', String(container.length))
  let defineOut
  try { Reflect.defineProperty(container, '7', { value: ev(7) }) } catch (error) { defineOut = error }
  check(defineOut?.name === 'RangeError', '3e defineProperty 越界以显式 RangeError 拒绝', '')
  // 写时切换后的真数组分支
  const target = [ev(0), ev(1)]
  state.target = target
  const beforeTargetVersion = container.realAtState(0).version
  check(Reflect.set(container, 0, { ...ev(0), time: 1234 }) === true, '3f 切换后覆盖已有槽位成功', '')
  check(container.realAtState(0).version > beforeTargetVersion, '3g 切换后写推进 truthVersion', '')
  check(mutations.includes('write-index-target'), '3h 切换后写调 onMutate', JSON.stringify(mutations))
  let switchedOut
  try { Reflect.set(container, 5, ev(5)) } catch (error) { switchedOut = error }
  check(switchedOut?.name === 'RangeError' && target.length === 2, '3i 切换后越界以显式 RangeError 拒绝（target 不变长）', JSON.stringify(target.length))
}

// ---- 4. pushItems：非法 seq 显式失败，合法 unknown 仍幂等忽略 ----
{
  const { container } = makeContainer({ prefixEnd: 2, prefix: [ev(0), ev(1)], tail: [] })
  let negative
  try { container.push({ ...ev(-1) }) } catch (e) { negative = e }
  check(negative?.code === 'SFP-COMPACT-OOB' && container.length === 2, '4a push 负 seq → OOB（长度不变）', String(negative?.code ?? negative))
  let fractional
  try { container.push({ ...ev(1), seq: 1.5 }) } catch (e) { fractional = e }
  check(fractional?.code === 'SFP-COMPACT-OOB', '4b push 非整数 seq → OOB', String(fractional?.code ?? fractional))
  let nullItem
  try { container.push(null) } catch (e) { nullItem = e }
  check(nullItem?.code === 'SFP-COMPACT-OOB', '4c push 非对象 → OOB', String(nullItem?.code ?? nullItem))
  // 合法 seq 但本地无副本：B-R6-2 的 unknown 幂等忽略语义保留
  const beforeStats = container.compactStats.compactPushUnverified
  check(container.push({ ...ev(1) }) === 2, '4d 合法 unknown seq 仍幂等忽略', String(container.length))
  check(container.compactStats.compactPushUnverified === beforeStats + 1, '4e unknown 计数可见', String(container.compactStats.compactPushUnverified))
}

// ---- 5. join 分隔符只 ToString 一次 ----
{
  const { container } = makeContainer({ prefixEnd: 0, prefix: [], tail: [ev(0), ev(1)] })
  let conversions = 0
  const separator = { toString() { conversions += 1; return '|' } }
  const joined = container.join(separator)
  check(conversions === 1, '5a 分隔符 ToString 只发生一次', String(conversions))
  check(typeof joined === 'string' && joined.includes('|'), '5b join 结果正确', joined.slice(0, 40))
  let symbolError
  try { container.join(Symbol('sep')) } catch (e) { symbolError = e }
  check(symbolError instanceof TypeError, '5c Symbol 分隔符 → TypeError（与原生一致）', String(symbolError))
}

// ---- 6. compactWriteHint().decompact 失败可见（码 + 计数 + false） ----
{
  const diags = []
  registerCompactRecord({
    sessionId: 's-decompact-fail', inheritedCount: 0,
    decompact() { throw new Error('decompact-boom') },
  }, undefined)
  const hint = compactWriteHint('s-decompact-fail', () => undefined, (line) => diags.push(String(line)))
  check(hint !== undefined, '6a compactWriteHint 可查', '')
  const before = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  const ok = hint?.decompact()
  const after = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  check(ok === false, '6b decompact 失败返回 false（不再静默 void）', String(ok))
  check(after === before + 1, '6c decompact 失败计数 +1', JSON.stringify({ before, after }))
  check(diags.some((line) => line.includes('compactview.decompact')), '6d decompact 失败唯一码可见', JSON.stringify(diags.slice(0, 2)))
  registerCompactRecord({ sessionId: 's-decompact-ok', inheritedCount: 0, decompact() {} }, undefined)
  const okHint = compactWriteHint('s-decompact-ok', () => undefined)
  check(okHint?.decompact() === true, '6e decompact 成功返回 true', '')
}

// ---- 7. PackedOps 越界/非法显式失败 ----
{
  const ops = new PackedOps(3)
  ops.set(0, 2)
  check(ops.get(0) === 2, '7a 正常 set/get 往返', String(ops.get(0)))
  let oobGet
  try { ops.get(3) } catch (e) { oobGet = e }
  check(oobGet instanceof RangeError, '7b get 越界 → RangeError', String(oobGet))
  let oobSet
  try { ops.set(-1, 1) } catch (e) { oobSet = e }
  check(oobSet instanceof RangeError, '7c set 负下标 → RangeError', String(oobSet))
  let badIndex
  try { ops.get(1.5) } catch (e) { badIndex = e }
  check(badIndex instanceof TypeError, '7d 非整数下标 → TypeError', String(badIndex))
  let badCode
  try { ops.set(1, 4) } catch (e) { badCode = e }
  check(badCode instanceof RangeError, '7e 非法枚举码 → RangeError', String(badCode))
  let badCtor
  try { void new PackedOps(-1) } catch (e) { badCtor = e }
  check(badCtor instanceof RangeError, '7f 构造负数长度 → RangeError', String(badCtor))
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1