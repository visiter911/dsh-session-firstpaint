#!/usr/bin/env node
/** probe-container-mutator3.mjs — in-place 真身/标记/门槛/-0/rebase/返回身份回归。 */
import { createHybridContainer, INPLACE_ORIGINAL_SEQ, INPLACE_NEEDS_REAL } from '../lib/compact-container.js'
import { isSkeletonEvent, isSlimmedEvent, markSkeleton, markSlimmed } from '../lib/slim-events.js'
import { markPlaceholderMaterialized } from '../lib/compact-log.js'
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const ev = (seq, time = 1000 + seq) => ({ type: 'user/message', seq, time, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const makeTail = (tail) => createHybridContainer({ store: { materialize() { throw new Error('no') } }, prefixEnd: 0, keepEvents: new Map(), tailEvents: tail, state: { target: null }, onMutate: () => {}, diag: () => {} })

// 1) sort 保留 skeleton/slim 标记和原 seq
{
  const skel = markSkeleton({ ...ev(2), time: 3000, data: { ...ev(2).data, content: [] } })
  const slim = markSlimmed(ev(1))
  const c = makeTail([ev(0), slim, skel])
  const ret = c.sort((a, b) => b.time - a.time)
  check('sort 返回 target 数组而非 proxy', [Array.isArray(ret), ret === c], [true, false])
  check('sort 后 skeleton/slim 标记与 seq 下标', [isSkeletonEvent(c[0]), isSlimmedEvent(c[1]), c.every((e) => e.seq === c.indexOf(e))], [true, true, true])
  check('搬位骨架保留原 seq 元数据', c[0][INPLACE_ORIGINAL_SEQ], 2)
}

// 2) 裸列存有损事件：切换后保留 originalSeq/NEEDS_REAL，交给 windowed 解析真身
{
  const source = Array.from({ length: 121 }, (_, seq) => ({ ...ev(seq), data: { ...ev(seq).data, content: [{ type: 'text', text: '真身正文'.repeat(750) }] } }))
  const lossy = (seq) => markPlaceholderMaterialized({ ...ev(seq), data: { ...ev(seq).data, content: [{ type: 'text', text: '' }] } })
  const c = createHybridContainer({
    store: { materialize(seq) { return seq < 120 ? lossy(seq) : ev(seq) } },
    prefixEnd: 120, keepEvents: new Map(), tailEvents: [ev(120)], state: { target: null }, onMutate: () => {}, diag: () => {},
  })
  const ret = c.sort((a, b) => b.seq - a.seq)
  check('裸有损 120 条 sort 成功切换', [Array.isArray(ret), ret.length], [true, 121])
  const lossyTargets = ret.filter((e) => e[INPLACE_NEEDS_REAL] === true)
  check('120 个有损事件带 originalSeq + NEEDS_REAL', [lossyTargets.length, lossyTargets.every((e) => Number.isInteger(e[INPLACE_ORIGINAL_SEQ]))], [120, true])
  check('有损正文在容器侧仍为空（待 windowed 解析，不冒充真身）', JSON.stringify(ret.find((e) => e[INPLACE_NEEDS_REAL])?.data?.content), JSON.stringify([{ type: 'text', text: '' }]))
  const resolved = lossyTargets.map((event) => source[event[INPLACE_ORIGINAL_SEQ]])
  check('按 originalSeq 可解析回 120×3000 真身正文', [resolved.length, resolved.every((event) => event.data.content[0].text.length >= 3000)], [120, true])
  check('target 中空正文事件全部带 NEEDS_REAL（无空壳冒充真身）', ret.filter((e) => e.data?.content?.[0]?.text === '').every((e) => e[INPLACE_NEEDS_REAL] === true), true)
}

// 3) 大容器超过门槛：改动前拒绝
{
  const tail = Array.from({ length: 10001 }, (_, i) => ev(i))
  const c = makeTail(tail)
  let error
  try { c.sort((a, b) => a.seq - b.seq) } catch (e) { error = e }
  check('超过 INPLACE_MAX_EVENTS 显式 TOO-LARGE', error?.code, 'SFP-COMPACT-INPLACE-TOO-LARGE')
  check('大容器拒绝后长度不变', c.length, 10001)
}

// 4) length=-0 归一化为 0
{
  const c = makeTail([ev(0), ev(1)])
  c.length = -0
  check('length=-0 归一化为 +0', [c.length, Object.is(c.length, -0)], [0, false])
}

// 5) 截断存在时 rebase 拒绝，旧 tail 不复活
{
  const c = createHybridContainer({ store: { materialize(seq) { return ev(seq) } }, prefixEnd: 5, keepEvents: new Map(), tailEvents: [ev(5), ev(6)], state: { target: null }, onMutate: () => {}, diag: () => {} })
  c.length = 2
  let error
  try { c.rebasePrefix(3, [ev(3), ev(4)]) } catch (e) { error = e }
  check('截断存在时 rebase 显式 REBASE-TRUNCATED', error?.code, 'SFP-COMPACT-REBASE-TRUNCATED')
  check('rebase 拒绝后旧状态不变', [c.length, c[2], c[5]], [2, undefined, undefined])
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)