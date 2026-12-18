#!/usr/bin/env node
/**
 * probe-issue20-e2e.mjs —— issue #20 独立验收（base ec3c4a7，含 0f7c658）。**只建 probe，不改 lib**。
 *
 * 场景：真实 SessionStore + 真 jsonl persistence + installWindowedLog 的**冷开 fork**：
 *   子会话 isSeeded:true、inheritedEventCount>0、**子会话自己的完整磁盘文件**（继承前缀已写进去），
 *   父会话文件仍在磁盘但未加载进内存（模拟 0.6.0 冷启动 / 已归档）。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-issue20-e2e.mjs
 */
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.FP_ROOT
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
const u = (rel) => pathToFileURL(HOST + '/' + rel).href
const l = (rel) => pathToFileURL(ROOT + '/' + rel).href

let failures = 0
const rows = []
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  rows.push((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const D = await import(u('dsh-session-data/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import(l('lib/range-reader.js'))
  const W = await import(l('lib/windowed-log.js'))
  const CV = await import(l('lib/compact-view.js'))

  const DIR = mkdtempSync(join(tmpdir(), 'i20-'))
  const headerBase = { version: 4, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }

  /** 起一套 env：真 persistence(root) + store + rangeRead + installWindowedLog。 */
  async function makeEnv() {
    const ctx = new cordis.Context()
    await backend.apply(ctx, { root: DIR, listConcurrency: 2 })
    const persistence = ctx.get('sessionPersistence')
    const sctx = new cordis.Context()
    new D.SessionDataService(sctx)
    const store = new ST.SessionStore(sctx)
    await tick(50)
    const rangeRead = rrMod.createRangeReader({ sessionsRoot: DIR, diag: () => {} })
    const diags = []
    const handle = W.installWindowedLog({
      sessions: store, windowEvents: 50, enabled: false, fastRestore: false,
      rangeRead, diag: (x) => diags.push(String(x)), compact: false,
    })
    return { ctx, persistence, store, sctx, rangeRead, diags, handle }
  }

  /** 造 parent：N 条 user/message + 合法 turn/step 生命周期。 */
  const PARENT_ID = 'i20-parent'
  const mkParentEvents = (n) => {
    const out = []
    let seq = 0
    const push = (e) => { e.seq = seq; seq += 1; out.push(e) }
    for (let i = 0; i < n; i += 1) {
      const turn = i + 1
      push({ type: 'turn/start', time: 1000 + i * 6, data: { turn } })
      push({ type: 'step/start', time: 1001 + i * 6, data: { turn, step: 1 } })
      push({ type: 'user/message', time: 1002 + i * 6, surfaceOp: 'append', data: { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'PARENT-' + i + '-BODY' }] } })
      push({ type: 'step/end', time: 1003 + i * 6, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: 1004 + i * 6, data: { turn, reason: { kind: 'completed' } } })
    }
    return out
  }

  const env = await makeEnv()
  const parentEvents = mkParentEvents(4)
  const ph = await env.persistence.create({ ...headerBase, id: PARENT_ID }, { inheritedEventCount: 0 })
  await ph.append(parentEvents)
  await ph.flush()
  await ph.close()

  // ---- 构造真实 fork 的子会话 seed（同时落成子会话自己的完整磁盘文件） ----
  const cold = await env.persistence.open(PARENT_ID, 'read')
  const parentDisk = (await cold.read(0, undefined)).events
  await cold.close()
  const parentData = new D.ArraySessionData({ header: { ...headerBase, id: PARENT_ID }, events: parentDisk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
  const AT = 2                                  // fork 边界：继承 seq 0..2（3 条）
  const CHILD_ID = 'i20-child'
  const fork = D.buildForkCreation(parentData, CHILD_ID, { at: AT, meta: { cwd: 'C:/tmp' } })
  const inheritedCount = fork.options.inheritedEventCount
  const seed = fork.options.seed
  // 说明：buildForkSeed 不只回放 [0, at]，还会把 fork 点之前的 turn/step 上下文一起追加上来，
  // 因此 seed.length 可能 > inheritedCount；seed 的 seq 是**连续 0..len-1**（子会话自有编号）。
  rows.push('#INFO at=' + AT + ' inheritedEventCount=' + inheritedCount + ' seedLen=' + seed.length + ' childIsSeeded=' + fork.header.isSeeded)
  check('I0 fork 产出 isSeeded=true', fork.header.isSeeded, true)
  check('I0b inheritedEventCount = at+1', inheritedCount, AT + 1)
  check('I0c seed seq 连续 0..len-1', seed.every((e, i) => e.seq === i), true)

  // 子会话自己的完整磁盘文件：继承前缀 + 子会话自有事件
  // 子会话自有事件接在 seed 之后（seq 由 seed 长度决定，保持连续）
  const ownSeq = seed.length
  const childOwn = { type: 'user/message', seq: ownSeq, time: 9000, surfaceOp: 'append', data: { id: 'c-own', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CHILD-OWN-BODY' }] } }
  const childFileEvents = [...seed.map((e) => ({ ...e })), childOwn]
  const ch = await env.persistence.create({ ...headerBase, id: CHILD_ID, isSeeded: true }, { inheritedEventCount: inheritedCount })
  await ch.append(childFileEvents)
  await ch.flush()
  await ch.close()

  // ---- 冷开：只读子文件，**不把父会话加载进 store** ----
  const coldChild = await env.persistence.open(CHILD_ID, 'read')
  const childDisk = (await coldChild.read(0, undefined)).events
  await coldChild.close()
  let prepErr
  let session
  try {
    const data = new D.ArraySessionData({ header: { ...headerBase, id: CHILD_ID, isSeeded: true }, events: childDisk.map((e) => ({ ...e })), inheritedEventCount: inheritedCount }, env.sctx.get('sessionData'))
    session = env.store.prepare(data, { mode: 'restore' })
  } catch (e) { prepErr = String(e?.message ?? e).slice(0, 160) }
  check('i20-1 冷开子会话不报 inherited-source-unknown', prepErr, undefined)
  rows.push('#INFO prepErr=' + String(prepErr))
  if (prepErr === undefined) {
    check('i20-2 会话可 snapshot', typeof session.snapshotEvents(), 'object')
    check('i20-3 继承段正文正确', session.snapshotEvents(0, inheritedCount).map((e) => e?.data?.content?.[0]?.text ?? e?.type).length, inheritedCount)
    const bodyTexts = session.snapshotEvents(0, inheritedCount).map((e) => e?.data?.content?.[0]?.text).filter((t) => typeof t === 'string')
    check('i20-4 继承段 message 正文为 PARENT-*', bodyTexts.every((t) => t.startsWith('PARENT-')), true)
  }

  env.handle.stop()

  // ================= 场景 B：无关候选会话文件不得被 parent-file 兜底误认 =================
  //
  // 子会话**没有**自己的磁盘文件（rangeRead 子 [0,..) 为空 ⇒ selfComplete=false），
  // 而磁盘上有多个候选会话。兜底必须校验 inheritedCount-1 的边界 seq/type/time，
  // 因此「只有 seq0 对得上、边界对不上」的无关会话不得被选中。
  {
    const env2 = await makeEnv()
    const LONELY_ID = 'i20-b-child'
    // 诱饵 U：与 seed 同 type/time（同 timeBase），但正文是 U-BODY；且**作为 live 会话**进入 sessions.list。
    const decoyFork = D.buildForkCreation(parentData, 'i20-b-decoy', { at: AT, meta: { cwd: 'C:/tmp' } })
    const decoyInherited = decoyFork.options.inheritedEventCount
    const decoy = decoyFork.options.seed.map((event) => {
      const copy = structuredClone(event)
      if (copy.data?.content) copy.data.content = [{ type: 'text', text: 'U-0-BODY' }]
      if (copy.data?.message?.content) copy.data.message.content = [{ type: 'text', text: 'U-0-BODY' }]
      return copy
    })
    const bg = await env2.persistence.create({ ...headerBase, id: 'i20-b-decoy', isSeeded: true }, { inheritedEventCount: decoyInherited })
    await bg.append(decoy)
    await bg.flush()
    await bg.close()
    const coldDecoy = await env2.persistence.open('i20-b-decoy', 'read')
    const decoyDisk = (await coldDecoy.read(0, undefined)).events
    await coldDecoy.close()
    const decoyData = new D.ArraySessionData({ header: { ...headerBase, id: 'i20-b-decoy', isSeeded: true }, events: decoyDisk.map((e) => ({ ...e })), inheritedEventCount: decoyInherited }, env2.sctx.get('sessionData'))
    const decoySession = env2.store.prepare(decoyData, { mode: 'restore' })
    env2.store.enter(decoySession)
    env2.store.announce(decoySession)

    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: LONELY_ID, isSeeded: true }, events: seed.map((e) => ({ ...e })), inheritedEventCount: inheritedCount }, env2.sctx.get('sessionData'))
      env2.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 120) }
    check('B1 无关候选不被误认（仍 fail-closed）', typeof err === 'string' && /inherited-source-unknown/u.test(err), true)
    rows.push('#INFO B1 err=' + String(err))
    env2.handle.stop()
  }

  // ================= 场景 C：真正缺父来源的内存骨架 fork seed → 仍 fail-closed =================
  {
    const env3 = await makeEnv()
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: 'i20-c-lonely', isSeeded: true }, events: seed.map((e) => ({ ...e })), inheritedEventCount: inheritedCount }, env3.sctx.get('sessionData'))
      env3.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 120) }
    check('C1 无父来源/无自有文件 → fail-closed', typeof err === 'string' && /inherited-source-unknown/u.test(err), true)
    rows.push('#INFO C1 err=' + String(err))
    env3.handle.stop()
  }

  // ================= 场景 D：父会话文件被删除/归档后，子会话自足仍可冷开 =================
  {
    const env4 = await makeEnv()
    // 父 + 子各写一份；随后删除父文件
    const ph2 = await env4.persistence.create({ ...headerBase, id: 'i20-d-parent' }, { inheritedEventCount: 0 })
    await ph2.append(parentEvents)
    await ph2.flush(); await ph2.close()
    const cold2 = await env4.persistence.open('i20-d-parent', 'read')
    const pDisk = (await cold2.read(0, undefined)).events
    await cold2.close()
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: 'i20-d-parent' }, events: pDisk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env4.sctx.get('sessionData'))
    const fk2 = D.buildForkCreation(pData, 'i20-d-child', { at: AT, meta: { cwd: 'C:/tmp' } })
    const ih2 = fk2.options.inheritedEventCount
    const ch2 = await env4.persistence.create({ ...headerBase, id: 'i20-d-child', isSeeded: true }, { inheritedEventCount: ih2 })
    await ch2.append([...fk2.options.seed.map((e) => ({ ...e }))])
    await ch2.flush(); await ch2.close()
    // 删除父文件（模拟归档/清理）
    const parentPath = join(DIR, '--C-tmp--', 'i20-d-parent', 'session.v4.jsonl.zstd')
    rmSync(join(DIR, '--C-tmp--', 'i20-d-parent'), { recursive: true, force: true })
    check('D1 父文件已删除', existsSync(parentPath), false)
    const cold3 = await env4.persistence.open('i20-d-child', 'read')
    const cDisk = (await cold3.read(0, undefined)).events
    await cold3.close()
    let err2
    let s2
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: 'i20-d-child', isSeeded: true }, events: cDisk.map((e) => ({ ...e })), inheritedEventCount: ih2 }, env4.sctx.get('sessionData'))
      s2 = env4.store.prepare(data, { mode: 'restore' })
    } catch (e) { err2 = String(e?.message ?? e).slice(0, 120) }
    check('D2 父已删除时子会话仍可冷开（selfComplete）', err2, undefined)
    rows.push('#INFO D2 err=' + String(err2))
    if (s2 !== undefined) check('D3 继承段仍可读', s2.snapshotEvents(0, ih2).length, ih2)
    env4.handle.stop()
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)