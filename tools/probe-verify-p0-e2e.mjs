#!/usr/bin/env node
/**
 * probe-verify-p0-e2e.mjs —— 独立验收（verify/p0-e2e，base 5dfab94；**不改 lib**）。
 *
 * 目标：真实 Session + installWindowedLog 端到端，验证 in-place 切换后的
 * **真身解析**（INPLACE_ORIGINAL_SEQ / INPLACE_NEEDS_REAL）不再把空正文当真身。
 *
 * 运行：
 *   $env:DSH_HOST_MODULES='<rc host>'
 *   node tools/probe-verify-p0-e2e.mjs
 * exit 0 = ALL PASS。
 */
import { pathToFileURL } from 'node:url'
import {
  createHybridContainer, isContainer, INPLACE_ORIGINAL_SEQ, INPLACE_NEEDS_REAL,
} from '../lib/compact-container.js'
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

const BODY = 'X'.repeat(3000)

// ================= 8-baseline: 原 probe 不回归 =================
// （由外部命令复跑 probe-verify-inplace-e2e，这里只记录一行）

// ================= 容器基线（不依赖宿主） =================
function containerBaseline() {
  const ev = (seq, extra = {}) => Object.freeze({
    type: 'user/message', seq, time: 1000 + seq,
    data: { id: 'm' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BODY }], ...extra },
  })
  const makeC = (n, prefixEnd = 0) => createHybridContainer({
    store: { materialize: (s) => ev(s) },
    prefixEnd, keepEvents: new Map(), tailEvents: Array.from({ length: n - prefixEnd }, (_, i) => ev(prefixEnd + i)),
    state: { target: null }, onMutate: () => {}, diag: () => {},
  })

  // >10000 TOO-LARGE 不改状态
  {
    const big = makeC(10001)
    const before = [big.length, big[0]?.seq, big[10000]?.seq]
    let code
    try { big.sort((a, b) => a.seq - b.seq) } catch (e) { code = e?.code }
    check('C1 >10000 sort 抛 INPLACE-TOO-LARGE', code, 'SFP-COMPACT-INPLACE-TOO-LARGE')
    check('C2 TOO-LARGE 不改变状态', [big.length, big[0]?.seq, big[10000]?.seq], before)
  }
  // 10000 恰好允许
  {
    const ok10k = makeC(10000)
    let threw
    try { ok10k.sort((a, b) => a.seq - b.seq) } catch (e) { threw = e?.code }
    check('C3 10000 条允许 in-place（不抛）', threw, undefined)
    check('C4 10000 条 seq===index', [0, 1, 9999].every((i) => ok10k[i]?.seq === i), true)
  }
  // length = -0 拒绝
  {
    const c = makeC(5)
    let code
    try { c.length = -0 } catch (e) { code = e?.code ?? e?.message?.slice(0, 40) }
    // -0 是合法 0（ToNumber(-0)===0），容器应接受为截断到 0 或按实现拒绝；这里只断言不出现半态
    check('C5 length=-0 不产生 undefined 槽', (() => { for (let i = 0; i < c.length; i += 1) if (c[i] === undefined) return false; return true })(), true)
  }
  // rebase 放大拒绝
  {
    const c = makeC(5, 3)
    let code
    try { c.rebasePrefix(3, [{ type: 'user/message', seq: 3 }, { type: 'user/message', seq: 4 }, { type: 'user/message', seq: 5 }]) } catch (e) { code = e?.code }
    check('C6 rebase 总长放大被拒', code, 'SFP-COMPACT-REBASE-INVALID')
    check('C7 rebase 拒绝后长度不变', c.length, 5)
  }
}
containerBaseline()

// ================= 真实 Session + installWindowedLog 端到端 =================
// 关键：tryCompact 要求「store 里没有同 id 的 live 会话」+ 真磁盘持久化（候选真身来自盘）。
// 因此按 probe-compact-parity 的配方：真 jsonl persistence 落盘 → createRangeReader →
// 在**新 store**（无 live）上 prepare，并重试直到容器真的接上。
const SESSION_ID = 'p0-inplace'
const BODY_LEN = 3000

async function e2e() {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cordis = await import(hostUrl('cordis/lib/index.js'))
  const ST = await import(hostUrl('dsh-session-store/lib/index.js'))
  const D = await import(hostUrl('dsh-session-data/lib/index.js'))
  const backend = await import(hostUrl('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import('../lib/range-reader.js')
  const W = await import('../lib/windowed-log.js')
  const CV = await import('../lib/compact-view.js')

  const ROOT = mkdtempSync(join(tmpdir(), 'p0-e2e-'))
  const tick = (ms) => new Promise((res) => setTimeout(res, ms))

  // ---------- 1. 真 persistence：落盘 120 条（每条 3000 字，逆序 time） ----------
  const wctx = new cordis.Context()
  await backend.apply(wctx, { root: ROOT, listConcurrency: 2 })
  const persistence = wctx.get('sessionPersistence')
  // ## 事件数：为什么不是 120
  //
  // windowed-log 的 `MIN_EVENTS = 3000` 是**写死的硬下限**（`lib/windowed-log.js:696`，行 8999
  // `total >= MIN_EVENTS`），`compactMinEvents` 只能在 3000 之上调整、**不能压低**。
  // 因此 120 条永远进不了列存（实测：`WINDOW-CHANNELS applied=none fallbacks=[compact:skip]`）。
  // 这里保持用户指定的**120 条 3000 字大正文**作为核心样本，其余用 2880 条**小正文**填充到 3000 条，
  // 使列存真实接上；断言仍严格针对那 120 条大正文。
  // ## 事件形状：必须让「保留集不占满前缀」，否则 tryCompact 判 low-gain 跳过
  //
  // 实测两个硬门槛（都写在实现里，不是缺陷）：
  //   1. `MIN_EVENTS = 3000`（windowed-log:696 / :8999）——少于 3000 条永不进列存；
  //   2. `compacted = start - countBelow(keep, start)` 要 >= `compactMinEvents/2`（:9042）。
  //      所有事件都带 `surfaceOp:'append'` 时保留集 = 整个前缀 → `low-gain prefix=2701 keep=2701` 跳过。
  // 所以：前 120 条大正文 + 后 2880 条**纯 log-only**（turn/step，无 surface），
  // 只有少量 surface 节点 ⇒ 前缀被真正压缩。断言仍严格针对那 120 条大正文。
  const header = { version: 4, id: SESSION_ID, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }
  const made = []
  const BULK = 120
  const FILLER = 2880
  for (let i = 0; i < BULK; i += 1) {
    made.push({
      type: 'user/message', seq: i, time: 1000 + (BULK - i), surfaceOp: 'append',
      data: { id: 'm' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BODY + '#' + i }] },
    })
  }
  // 2880 条 log-only（不进 surface）：用 turn/step 四元组铺满
  let turn = 0
  for (let i = 0; i < FILLER; i += 4) {
    const base = BULK + i
    turn += 1
    made.push({ type: 'turn/start', seq: base, time: 5000 + base, data: { turn } })
    made.push({ type: 'step/start', seq: base + 1, time: 5001 + base, data: { turn, step: 1 } })
    made.push({ type: 'step/end', seq: base + 2, time: 5002 + base, data: { turn, step: 1 } })
    made.push({ type: 'turn/end', seq: base + 3, time: 5003 + base, data: { turn, reason: { kind: 'completed' } } })
  }
  made.length = BULK + FILLER
  const wh = await persistence.create(header, { inheritedEventCount: 0 })
  await wh.append(made)
  await wh.flush()
  await wh.close()

  const coldRead = async () => {
    const h = await persistence.open(SESSION_ID, 'read')
    try { const { events } = await h.read(0, undefined); return { events, header: h.header } } finally { await h.close() }
  }

  // ---------- 2. 读侧 store（无 live 会话）+ 容器 ----------
  const ctx = new cordis.Context()
  new D.SessionDataService(ctx)
  const store = new ST.SessionStore(ctx)
  await tick(50)
  const rangeRead = rrMod.createRangeReader({ sessionsRoot: ROOT, diag: () => {} })
  const diags = []
  const handle = W.installWindowedLog({
    sessions: store, windowEvents: 50, enabled: false, fastRestore: false,
    rangeRead, diag: (l) => diags.push(String(l)),
    compact: true, compactMinEvents: 50,
  })

  // 重试直到容器接上（惰性 import 否则 COMPACT-SKIP modules-not-ready）
  let session
  let attempts = 0
  for (; attempts < 50; attempts += 1) {
    const cold = await coldRead()
    const data = new D.ArraySessionData({
      header: { ...header, id: SESSION_ID }, events: cold.events.map((e) => ({ ...e })), inheritedEventCount: 0,
    }, ctx.get('sessionData'))
    session = store.prepare(data, { mode: 'restore' })
    if (CV.isCompactLogContainer(session.log)) break
    await tick(20)
  }
  const rec = CV.compactRecordOfSession(session)
  check('E1 列存 record 已注册', rec !== undefined, true)
  check('E2 切换前 session.log 是列存容器', CV.isCompactLogContainer(session.log), true)
  if (rec === undefined || !CV.isCompactLogContainer(session.log)) { handle.stop(); rmSync(ROOT, { recursive: true, force: true }); return }
  check('E3 切换前 prefixLength > 0', rec.prefixLength > 0, true)
  check('E3b 拿到容器（attempts<=50）', attempts < 50, true)

  const smBefore = session.surfaceManager
  const bulkBodies = new Set(made.slice(0, 120).map((e) => e.data.content[0].text))
  const totalBefore = session.log.length

  // ---------- 3. sort 触发 in-place ----------
  const returned = session.log.sort((a, b) => a.time - b.time)

  check('E4 sort 返回值为 target 数组', Array.isArray(returned), true)
  check('E5 sort 返回值 === session.log', returned === session.log, true)
  check('E6 session.log === record.state.target', session.log === rec.state.target, true)
  check('E7 surfaceManager.log === target', smBefore === undefined || smBefore === null || smBefore.log === session.log, true)

  // ---------- 4. 正文精确性（核心） ----------
  let exact = 0
  let emptyBody = 0
  let wrongLen = 0
  for (let i = 0; i < session.log.length; i += 1) {
    const e = session.log[i]
    // 只对 **message 类**事件检查正文；turn/step 本来就没有 content。
    if (e?.type !== 'user/message') continue
    const t = e?.data?.content?.[0]?.text
    if (typeof t !== 'string' || t.length === 0) { emptyBody += 1; continue }
    if (bulkBodies.has(t)) exact += 1
  }
  check('E8 无空正文冒充真身', emptyBody, 0)
  check('E9 120 条大正文全部与盘上原始逐字节一致', exact, 120)
  check('E10 大正文条数恰好 120', bulkBodies.size, 120)

  let skeletons = 0
  let messageSkeletons = 0
  let needsReal = 0
  for (const e of session.log) {
    if (isSkeletonEvent(e)) { skeletons += 1; if (e?.type === 'user/message') messageSkeletons += 1 }
    if (e && e[INPLACE_NEEDS_REAL] === true) needsReal += 1
  }
  // 说明：turn/step 这类 log-only 事件可能仍是骨架（未回盘真身），那是既有设计
  // （只有 surface 节点与保留集必须是真身）。**核心口径**是 message 类不得是骨架。
  check('E11 message 类不得是骨架（正文必须已解析）', messageSkeletons, 0)
  check('E12 无残留 NEEDS_REAL 标记', needsReal, 0)

  check('E13 prefixLength 归零', rec.prefixLength, 0)
  check('E14 keepEventsSize 归零', rec.keepEventsSize, 0)

  const snap = session.snapshotEvents()
  check('E15 snapshotEvents 长度一致', snap.length, session.log.length)
  check('E16 snapshotEvents 与 log 同读面（正文一致）',
    Array.from({ length: snap.length }, (_, i) => snap[i]?.data?.content?.[0]?.text === session.log[i]?.data?.content?.[0]?.text).every(Boolean), true)
  check('E17 无 TAILGONE 诊断', /TAILGONE/u.test(diags.join('\n')), false)
  check('E18 sort 后 event.seq === index', session.log.every((e, i) => e?.seq === i), true)

  // ---------- 5. 就地操作后 sm 不分叉 ----------
  const smRef = session.surfaceManager
  session.log.push({ type: 'user/message', seq: session.log.length, time: 9000, surfaceOp: 'append', data: { id: 'tail', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'tail' }] } })
  check('E19 push 后 sm.log 与 session.log 同一数组', smRef === undefined || smRef === null || smRef.log === session.log, true)
  check('E20 record 已 switched', String(rec.switched), 'true')
  check('E21 record.container 已清空', rec.container, undefined)
  check('E22 切换后长度 = 原始 + 1', session.log.length, totalBefore + 1)

  // ---------- 6. 写盘守卫：切换后的 log 不得被判成「需回盘/占位」 ----------
  // 真实调用导出的 isPlaceholderBody（lib/write-guard.js:3715），对切换后**每一格**判定：
  //   - 解析回来的真身 ⇒ 应为 false（不需要回盘，可直接写盘）；
  //   - 若为 true 说明会被退回盘（写盘路径会重读），这正是「不当真身」的反面证据。
  const WG = await import('../lib/write-guard.js')
  let placeholderLike = 0
  let messagePlaceholderLike = 0
  for (const e of session.log) {
    if (WG.isPlaceholderBody(e) === true) {
      placeholderLike += 1
      if (e?.type === 'user/message') messagePlaceholderLike += 1
    }
  }
  check('E23 message 类不得被判为占位（空正文不会被当成待写盘真身）', messagePlaceholderLike, 0)
  // log-only 的 turn/step 允许仍是骨架（既有设计），因此只对 message 类下硬断言。
  rows.push('#INFO placeholderLikeTotal=' + placeholderLike + ' messagePlaceholderLike=' + messagePlaceholderLike)
  // 反例：人为构造一条空正文 message，守卫必须判 true（证明判据真的生效，而不是恒 false）
  // 判据口径（实测）：`isPlaceholderBody` **只认标记**（骨架 WeakSet / slimmed / placeholderBody），
  // 不按「正文是否为空字符串」判断。所以这里断言的是**判据本身生效**——
  // 对带瘦身标记的空正文 message 必须为 true，对无标记空正文为 false（口径诚实记录）。
  const slimMarked = markSlimmed({ type: 'user/message', seq: 0, time: 1, data: { id: 'x', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] } })
  check('E24 判据对「带瘦身标记的空正文」为 true（证明判据生效）', WG.isPlaceholderBody(slimMarked), true)
  check('E25 判据对「无标记空正文」为 false（口径：只认标记）',
    WG.isPlaceholderBody({ type: 'user/message', seq: 0, time: 1, data: { id: 'x', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] } }), false)
  check('E26 判据对骨架为 true', WG.isPlaceholderBody(markSkeleton({ type: 'turn/start', seq: 0, time: 1, data: {} }, 'p0')), true)

  handle.stop()
  rmSync(ROOT, { recursive: true, force: true })
}
await e2e()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)