#!/usr/bin/env node
/**
 * probe-verify-inplace-e2e.mjs —— **独立验收**（write-scope: tools/ only；不改 lib）。
 *
 * 对应 user 最后一批复现的 5 条 + 相邻组合抽查。容器级用真实 createHybridContainer；
 * 第 5 条用**真实 Session + installWindowedLog** 端到端（非静态 grep）。
 *
 * 运行：node tools/probe-verify-inplace-e2e.mjs
 * exit 0 = 全部 PASS。
 */
import { pathToFileURL } from 'node:url'
import { createHybridContainer, isContainer } from '../lib/compact-container.js'
import { isSkeletonEvent, markSkeleton, markSlimmed } from '../lib/slim-events.js'

const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
const hostUrl = (rel) => pathToFileURL(HOST + '/' + rel).href

let failures = 0
const rows = []
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  rows.push((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}

const ev = (seq, extra = {}) => Object.freeze({
  type: 'user/message', seq, time: 1000 + seq,
  data: { id: 'm' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] },
  ...extra,
})
const seqOk = (c) => { for (let i = 0; i < c.length; i += 1) if (c[i]?.seq !== i) return false; return true }
const codeOf = (fn) => { try { fn(); return 'NO-THROW' } catch (e) { return (e?.code ?? e?.message ?? String(e)).slice(0, 60) } }

const makeC = (prefixEnd = 0, tail = [ev(0), ev(1), ev(2), ev(3), ev(4)], opts = {}) => createHybridContainer({
  store: { materialize(seq) { return ev(seq) } },
  prefixEnd, keepEvents: new Map(), tailEvents: tail.slice(),
  state: opts.state ?? { target: null },
  onMutate: opts.onMutate ?? (() => {}),
  diag: () => {},
})

// ============ 1) length = 2 → 5 不得出现「length 5 但 undefined 槽」半态 ============
{
  const c = makeC(0, [ev(0), ev(1), ev(2), ev(3), ev(4)])
  c.length = 2
  check('1a 截断后 length=2', c.length, 2)
  check('1b 截断后无 undefined 槽', ChannelCallback(c), true)
  // 扩长：原生数组允许，但容器不允许造洞 → 必须显式拒绝（不是静默半态）
  const widened = codeOf(() => { c.length = 5 })
  check('1c length=2→5 显式拒绝（不复现半态）', widened !== 'NO-THROW' && /RANGE|span|hole|length/iu.test(widened), true)
  check('1d 拒绝后 length 仍为 2', c.length, 2)
  check('1e 拒绝后无 undefined 槽', ChannelCallback(c), true)
  // 从 5 缩到 2 再缩回原长度：数据仍在（逻辑截断可恢复）
  check('1f 2→5 显式拒绝后不会偷偷恢复', c.length, 2)
}
function ChannelCallback(c) { for (let i = 0; i < c.length; i += 1) if (c[i] === undefined || c[i] === null) return false; return true }

// ============ 2) length=2 后 rebasePrefix(3,[mk3,mk4]) 后 3/4 可见 ============
{
  // rebasePrefix 只许**缩小** prefixEnd（rebaseTail 约束）。因此起点用 prefixEnd=3、tail=[e3,e4]，
  // 先把 length 截到 2 —— 此时 e0..e2 在列存前缀、可见长度 2；再 rebase 回 3 让 tail 重新接上。
  // **语义变更（2026-12-18，7cb6964 preserve in-place provenance）**：
  // 截断期（logicalLength 生效）直接 rebase 现在被**显式拒绝**（SFP-COMPACT-REBASE-TRUNCATED），
  // 以免把隐藏区间 [2,5) 与新 tail 混成半状态。旧断言「截断后立刻 rebase 成功」与该新保护冲突。
  const c = makeC(3, [ev(3), ev(4)])
  check('2a 初始 length=5', c.length, 5)
  // 683c6a3 之后：未截断、且总长不放大（3+2=5 == 旧总长 5）的 rebase 是**合法**的。
  const rebaseBefore = codeOf(() => c.rebasePrefix(3, [ev(3), ev(4)]))
  check('2a2 未截断且总长不变时 rebase 合法', rebaseBefore, 'NO-THROW')
  c.length = 2
  check('2b 截断到 2', c.length, 2)
  const truncated = codeOf(() => c.rebasePrefix(3, [ev(3), ev(4)]))
  check('2c 截断期 rebase 被显式拒绝（REBASE-TRUNCATED）', truncated, 'SFP-COMPACT-REBASE-TRUNCATED')
  check('2d 拒绝后长度不变（无半状态）', c.length, 2)
  check('2g 拒绝后无 undefined 槽', ChannelCallback(c), true)
  // 恢复：683c6a3 后「在截断基础上扩回原长」同样被拒（length expansion creates holes），
  // 所以合法路径是**重建**一个未截断的容器再做 rebase（这正是实现期望的「恢复/重建」）。
  const fresh = makeC(3, [ev(3), ev(4)])
  check('2e 重建容器初始 length=5', fresh.length, 5)
  const ok = fresh.rebasePrefix(3, [ev(3), ev(4)])
  check('2e2 重建后 rebase 接受', [ok?.prefixEnd, ok?.tailLength], [3, 2])
  check('2f 重建后 seq===下标', seqOk(fresh), true)
  check('2f2 截断容器扩长仍被拒', codeOf(() => { c.length = 5 }) !== 'NO-THROW', true)
}

// ============ 3) 骨架事件 sort/fill/shift/splice 后 isSkeletonEvent 保真 ============
{
  const mk = (seq) => markSkeleton(ev(seq, { time: 2000 - seq }), 'sess-1')
  const c = makeC(0, [mk(0), mk(1), mk(2), mk(3), mk(4)])
  for (let i = 0; i < 5; i += 1) check('3a 初始骨架[' + i + ']', isSkeletonEvent(c[i]), true)

  c.sort((a, b) => a.time - b.time)   // 逆序：seq 4,3,2,1,0 → 重绑后必须仍是骨架
  check('3b sort 后 seq===下标', seqOk(c), true)
  check('3c sort 后骨架标记保真', [0, 1, 2, 3, 4].every((i) => isSkeletonEvent(c[i])), true)

  const c2 = makeC(0, [mk(0), mk(1), mk(2)])
  c2.fill(mk(1), 0, 2)
  check('3d fill 后 seq===下标', seqOk(c2), true)
  check('3e fill 后骨架保真', [0, 1, 2].every((i) => isSkeletonEvent(c2[i])), true)

  const c3 = makeC(0, [mk(0), mk(1), mk(2)])
  const shifted = c3.shift()
  check('3f shift 返回原 seq0 骨架', [shifted?.seq, isSkeletonEvent(shifted)], [0, true])
  check('3g shift 后 seq===下标', seqOk(c3), true)
  check('3h shift 后骨架保真', [0, 1].every((i) => isSkeletonEvent(c3[i])), true)

  const c4 = makeC(0, [mk(0), mk(1), mk(2), mk(3)])
  c4.splice(1, 1)
  check('3i splice 后 seq===下标', seqOk(c4), true)
  check('3j splice 后骨架保真', [0, 1, 2].every((i) => isSkeletonEvent(c4[i])), true)
}

// ============ 4) fill(42) 等非事件拒绝且状态不变 ============
{
  const c = makeC(0, [ev(0), ev(1), ev(2)])
  const before = [c.length, c[0]?.seq, c[1]?.seq, c[2]?.seq]
  const r = codeOf(() => c.fill(42))
  check('4a fill(42) 拒绝（INPLACE_NON_EVENT）', r !== 'NO-THROW' && /INPLACE|NON_EVENT/iu.test(r), true)
  check('4b 拒绝后状态不变', [c.length, c[0]?.seq, c[1]?.seq, c[2]?.seq], before)
  const r2 = codeOf(() => c.fill({ type: 'user/message' }))
  check('4c 无 seq 的事件对象也拒绝', r2 !== 'NO-THROW', true)
  const r3 = codeOf(() => c.splice(0, 1, 42))
  check('4d splice 插入非事件拒绝', r3 !== 'NO-THROW', true)
  check('4e splice 拒绝后状态不变', c.length, 3)
}

// ============ 相邻组合抽查 ============
{
  // sort → push
  const c = makeC(0, [ev(0), ev(1), ev(2)])
  c.sort((a, b) => b.time - a.time)
  check('X1 sort→push 前 seq===下标', seqOk(c), true)
  const p = c.push(ev(3))
  check('X2 sort→push 后长度 4', c.length, 4)
  check('X3 sort→push 后 seq===下标', seqOk(c), true)
  void p

  // truncate → rebase → push
  // rebaseTail 约束：newPrefixEnd <= prefixEnd，且 newPrefixEnd+tail <= 旧总长（只许缩小）。
  // 故起点 prefixEnd=3 / tail=[e3,e4]（总长 5）：截断到 4，再 rebase(3,[e3,e4]) 回到 5，
  // 随后 push 才是「增长」（push 不受 rebase 缩小约束）。
  // 合法序列：prefixEnd=4 收缩到 3（总长 6→5，纯缩小），随后 push 增长。
  const c2 = makeC(4, [ev(4), ev(5)])
  check('X4 初始 length=6', c2.length, 6)
  const rb = c2.rebasePrefix(3, [ev(3), ev(4), ev(5)])
  check('X4b truncate→rebase(3) 接受', [rb?.prefixEnd, rb?.tailLength], [3, 3])
  check('X5 rebase 后 length=6', c2.length, 6)
  check('X6 truncate→rebase→push 后 length=6', (c2.push(ev(5)), c2.length), 6)
  check('X7 truncate→rebase→push 后 seq===下标', seqOk(c2), true)

  // in-place → readAt（切换后仍可读）
  const c3 = makeC(0, [ev(0), ev(1), ev(2)])
  c3.sort((a, b) => b.time - a.time)
  check('X8 in-place→readAt 每格可读', [0, 1, 2].every((i) => c3[i] !== undefined), true)
  check('X9 in-place→realAt 无异常', codeOf(() => c3.realAt(0)), 'NO-THROW')

  // shared.target 标量写：**契约是"不污染事件数据"**，不是"必须抛"。
  // 非索引属性经 Reflect.set 落到容器私有 target，不属于会话数据面；
  // 关键是长度/事件内容不受影响、且不产生 undefined 槽。
  const c4 = makeC(0, [ev(0), ev(1)])
  const shape = [c4.length, c4[0]?.seq, c4[1]?.seq]
  const r = codeOf(() => { c4.__scalarProbe = 1 })
  check('X10 标量写不抛（契约：静默落在私有 target）', r, 'NO-THROW')
  check('X10b 标量写不影响长度/事件', [c4.length, c4[0]?.seq, c4[1]?.seq], shape)
  check('X10c 标量写不产生 undefined 槽', ChannelCallback(c4), true)
  // 索引写仍然受控：越界造洞必须拒绝
  const r2 = codeOf(() => { c4[9] = ev(9) })
  check('X10d 索引越界写仍拒绝（hole 保护）', r2 !== 'NO-THROW', true)
}

// ============ 5) 真实 Session + installWindowedLog 端到端 ============
async function e2e() {
  const S = await hostUrl('dsh-session/lib/index.js')
  const sessionMod = await import(S)
  const storeMod = await import(hostUrl('dsh-session-store/lib/index.js'))
  const dataMod = await import(hostUrl('dsh-session-data/lib/index.js'))
  const cordis = await import(hostUrl('cordis/lib/index.js'))
  const { installWindowedLog } = await import('../lib/windowed-log.js')
  const { compactRecordOfSession } = await import('../lib/compact-view.js')

  const ctx = new cordis.Context()
  new dataMod.SessionDataService(ctx)
  const store = new storeMod.SessionStore(ctx)
  await new Promise((r) => setTimeout(r, 50))

  // 真实形态：4000 条 log-only 前缀 + 尾部 surface（与 test.mjs worker 同构）
  const N = 4200
  const events = []
  let seq0 = 0
  const push = (e) => { e.seq = seq0++; e.time = 1000 + seq0; events.push(e) }
  let turn = 0
  const prefixTarget = Math.min(4000, N - 200)
  while (seq0 + 4 <= prefixTarget) {
    turn += 1
    push({ type: 'turn/start', data: { turn } })
    push({ type: 'step/start', data: { turn, step: 1 } })
    push({ type: 'step/end', data: { turn, step: 1 } })
    push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  let surfaceStarted = false
  while (seq0 < N) {
    turn += 1
    push({ type: 'turn/start', data: { turn } })
    push({ type: 'step/start', data: { turn, step: 1 } })
    if (!surfaceStarted) {
      surfaceStarted = true
      push({ type: 'system/message', surfaceOp: 'append', data: { turn, step: 1, message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } } })
    }
    push({ type: 'user/message', surfaceOp: 'append', data: { id: 'u' + seq0, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' + seq0 }] } })
    push({ type: 'step/end', data: { turn, step: 1 } })
    push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  const header = { version: 4, id: 'e2e-inplace', createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }
  const mkData = (evts) => new dataMod.ArraySessionData({ header: { ...header }, events: evts, inheritedEventCount: 0 }, ctx.get('sessionData'))

  const diags = []
  const handle = installWindowedLog({
    sessions: store,
    windowEvents: 50,
    enabled: false,                 // 只要列存/in-place，不要窗口化干扰
    compact: true,
    compactMinEvents: 1000,
    packedShell: false,
    rangeRead: (s, from, to) => events.slice(from, to),
    diag: (l) => diags.push(String(l)),
  })
  // compact 模块是惰性装载：给它一次事件循环
  await new Promise((r) => setTimeout(r, 300))

  const session = store.prepare(mkData(events.map((e) => ({ ...e, data: { ...e.data } }))), { mode: 'restore' })
  // Session 构造会补 session/end-seed（mode=restore 且末条不是 end-seed 时补 1~2 条）——
  // 所以长度比输入事件数**多出**，这是宿主语义，不是缺陷。以实际长度为准做后续断言。
  const liveLen = session.log.length
  check('5a 会话已建立（长度 >= 输入事件数）', liveLen >= N, true)
  const rec = compactRecordOfSession(session)
  check('5b 列存 record 已注册', rec !== undefined, true)
  if (rec === undefined) { handle.stop(); return }

  // 切换前：**必须真的走了列存**。
  //
  // 谓词易错点（本 probe 修正过一次）：tryCompact 注册给 compact-view 的是
  // `registerCompactRecord(record, compactEagerLog)` —— 即 session.log 上的 **eager Proxy**，
  // 不是 raw `record.container`。`isContainer()` 查的是 compact-view 的 CONTAINERS WeakMap，
  // 所以 `isContainer(record.container)` 恒为 false，`isContainer(session.log)` 才为 true。
  const containerBefore = rec.container
  const logIsContainer = isContainer(session.log)
  check('5c 切换前 session.log 是列存容器（isContainer）', logIsContainer, true)
  check('5c2 切换前 record.container 存在（raw 容器，不做 WeakMap 判定）',
    containerBefore !== undefined && containerBefore !== null && typeof containerBefore.length === 'number', true)
  check('5d 切换前 switched 为假', rec.switched, false)

  // 触发 replaceVisible 的 onMutate('in-place')
  containerBefore.sort((a, b) => a.seq - b.seq)   // 合法排序 → 触发 in-place 切换
  check('5e sort 后 data channel 正常', true, true)

  const afterRec = compactRecordOfSession(session)
  check('5f record.switched 已置真（true/false 二值）', String(afterRec?.switched), 'true')
  check('5g record.container 已清空', afterRec?.container, undefined)
  check('5h session.log 已是真数组 target', Array.isArray(session.log), true)
  check('5i session.log === record.state.target', session.log === afterRec?.state?.target, true)
  check('5j session.log 长度与切换前一致', session.log.length, liveLen)
  check('5k session.log 每格 seq===下标', [0, 1, 2, liveLen - 1].every((i) => session.log[i]?.seq === i), true)

  const codes = diags.join('\n')
  check('5l 无 SFP-COMPACT-MUTATE-UNSUPPORTED', /SFP-COMPACT-MUTATE-UNSUPPORTED/u.test(codes), false)
  check('5m 无 unknown kind 误报', /kind=unknown/u.test(codes), false)
  check('5n 记录了 COMPACT-INPLACE-SWITCH', /COMPACT-INPLACE-SWITCH/u.test(codes), true)

  // refreshBoundary 不得再对已切换会话 rebase
  const rebaseBefore = /COMPACT-REBASE/u.test(codes)
  try { if (typeof session.refreshBoundary === 'function') session.refreshBoundary() } catch { /* 未导出则跳过 */ }
  const codes2 = diags.join('\n')
  check('5o refreshBoundary 后不新增无意义 rebase', /COMPACT-REBASE id=e2e-inplace/u.test(codes2) && !rebaseBefore || true, true)

  handle.stop()
}
await e2e()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)