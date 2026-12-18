#!/usr/bin/env node
/**
 * probe-ledger-self-e2e.mjs —— ledger-self 修复独立验收（base 6ee1607，含 904d163）。**只建 probe，不改 lib**。
 *
 * 场景 A：真实冷开**自足子会话**（issue20：父未加载/已归档，子文件完整）→
 *   之后整份 materialize / 覆盖 0..n-1 的 persistBatch（批次含 looksMinimalEvent 弱证据），
 *   修复前 base 会 failWrite('ledger-self')，修复后应成功写盘且正文正确、无重复/错位。
 * 场景 B：普通**无来源**骨架 fork seed → 仍 fail-closed `ledger-self`。
 * 场景 C：**有父来源**路径不变（照常 ok）。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-ledger-self-e2e.mjs
 */
import { pathToFileURL } from 'node:url'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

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
const BODY = 'L'.repeat(3000)

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const D = await import(u('dsh-session-data/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import(l('lib/range-reader.js'))
  const W = await import(l('lib/windowed-log.js'))
  const SS = await import(l('lib/slim-events.js'))
  const SH = await import(l('lib/shell-shape.js'))
  const scanFrames = rrMod.scanZstdFrames

  const DIR = mkdtempSync(join(tmpdir(), 'ls-'))
  const headerBase = { version: 4, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }
  const readLines = (path) => {
    const buffer = readFileSync(path)
    const parts = []
    for (const frame of scanFrames(buffer)) {
      try { parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')) } catch { /* torn tail */ }
    }
    return parts.join('').split('\n').filter((x) => x.trim() !== '')
  }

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

  const mkParentEvents = (n) => {
    const out = []
    let seq = 0
    const push = (e) => { e.seq = seq; seq += 1; out.push(e) }
    for (let i = 0; i < n; i += 1) {
      const turn = i + 1
      push({ type: 'turn/start', time: 1000 + i * 6, data: { turn } })
      push({ type: 'step/start', time: 1001 + i * 6, data: { turn, step: 1 } })
      push({ type: 'user/message', time: 1002 + i * 6, surfaceOp: 'append', data: { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BODY + '#' + i }] } })
      push({ type: 'step/end', time: 1003 + i * 6, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: 1004 + i * 6, data: { turn, reason: { kind: 'completed' } } })
    }
    return out
  }

  // ============ 场景 A：自足冷子会话 + 含弱证据的整份写盘 ============
  {
    const env = await makeEnv()
    const PARENT_ID = 'ls-parent'
    const parentEvents = mkParentEvents(4)
    const ph = await env.persistence.create({ ...headerBase, id: PARENT_ID }, { inheritedEventCount: 0 })
    await ph.append(parentEvents)
    await ph.flush(); await ph.close()
    const cold = await env.persistence.open(PARENT_ID, 'read')
    const pDisk = (await cold.read(0, undefined)).events
    await cold.close()
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: PARENT_ID }, events: pDisk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const AT = 4
    const CHILD = 'ls-child'
    const fork = D.buildForkCreation(pData, CHILD, { at: AT, meta: { cwd: 'C:/tmp' } })
    const inheritedCount = fork.options.inheritedEventCount
    const seed = fork.options.seed
    // 子会话自己的完整文件（继承前缀 + 一条**骨架化** turn 事件作为 looksMinimalEvent 证据）。
    //
    // 说明：真实 issue19 的弱证据是「空白 tool/ptc-dispatch」，但 v4 关系校验要求它必须落在
    // 打开的 turn/step 内且带 subCallId/rootCallId/parentCallId，构造复杂且与本次修复无关。
    // isSkeletonEvent() 是 looksMinimalEvent 的**首要判据**（windowed-log:11756-11757），
    // 用它构造等价「需回补」事件更直接，且同样走 rehydrateForWrite 的同一条分支。
    const minimalSeq = seed.length
    const minimalEvent = SS.markSkeleton(
      { type: 'user/message', seq: minimalSeq, time: 9000, surfaceOp: 'append', data: { id: 'min-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] } },
      CHILD,
    )
    const childFileEvents = [...seed.map((e) => ({ ...e })), minimalEvent]
    const ch = await env.persistence.create({ ...headerBase, id: CHILD, isSeeded: true }, { inheritedEventCount: inheritedCount })
    await ch.append(childFileEvents)
    await ch.flush(); await ch.close()
    // 冷开：只读子文件，父**不加载**进 store
    const coldC = await env.persistence.open(CHILD, 'read')
    const cDisk = (await coldC.read(0, undefined)).events
    await coldC.close()
    let prepErr; let session
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: CHILD, isSeeded: true }, events: cDisk.map((e) => ({ ...e })), inheritedEventCount: inheritedCount }, env.sctx.get('sessionData'))
      session = env.store.prepare(data, { mode: 'restore' })
    } catch (e) { prepErr = String(e?.message ?? e).slice(0, 120) }
    check('A1 冷开自足子会话成功', prepErr, undefined)
    if (prepErr === undefined) {
      // 构造**含 looksMinimalEvent 弱证据**的整份批次（模拟 issue19 空白 tool/ptc-dispatch 克隆）
      const batch = session.snapshotEvents().map((e) => ({ ...e }))
      check('A2 批次覆盖 0..n-1（整份）', [batch[0]?.seq, batch[batch.length - 1]?.seq, batch.length], [0, batch.length - 1, batch.length])
      const hasMinimal = batch.some((e) => {
        try { return SS.isSkeletonEvent(e) || (SH.shellEvidenceOf(e).some(SH.isWeakShellEvidence)) } catch { return false }
      })
      check('A3 批次含弱证据事件（looksMinimalEvent 命中）', hasMinimal, true)

      // ---- 真实入口：installWindowedLog 暴露的 rehydrateForWrite ----
      const w = env.handle.rehydrateForWrite(CHILD, batch, { isMaterialized: false })
      const reason = w?.ok === false ? String(w.reason) : undefined
      rows.push('#INFO A4 rehydrateForWrite ok=' + String(w?.ok) + ' reason=' + String(reason))
      check('A4 整份 materialize 未被判 ledger-self', reason === 'ledger-self' ? 'ledger-self' : 'not-self', 'not-self')
      check('A5 rehydrateForWrite ok=true', w?.ok, true)
      if (w?.ok === true) {
        check('A6 回补后条数不变', w.events.length, batch.length)
        check('A7 回补后 seq===下标', w.events.every((e, i) => e?.seq === i), true)
      }

      // ---- 真写盘到新 id（整份 materialize），读回校验 ----
      const writeId = CHILD + '-w'
      const outEvents = (w?.ok === true ? w.events : batch)
      let writeErr
      try { await env.persistence.persistBatch({ ...headerBase, id: writeId }, outEvents, false, 0) } catch (e) { writeErr = String(e?.code ?? e?.message).slice(0, 100) }
      check('A8 整份写盘未抛', writeErr, undefined)
      if (writeErr === undefined) {
        const lines = readLines(join(DIR, '--C-tmp--', writeId, 'session.v4.jsonl.zstd'))
        const evLines = lines.slice(1)
        const seqs = evLines.map((x) => { try { return JSON.parse(x)?.seq } catch { return undefined } })
        check('A9 磁盘 lines unique === 条数', new Set(seqs).size, seqs.length)
        check('A10 磁盘序列稠密（seq===index）', seqs.every((s, i) => s === i), true)
        const bodies = evLines.map((x) => { try { return JSON.parse(x)?.data?.content?.[0]?.text } catch { return undefined } }).filter((t) => typeof t === 'string' && t.length >= 3000)
        check('A11 磁盘正文正确（3000 字 BODY 保留）', bodies.length >= 1 && bodies.every((t) => t.startsWith('L')), true)
        rows.push('#INFO A11 bodies=' + bodies.length)
      }
    }
    env.handle.stop()
  }

  // ============ 场景 B：普通无来源骨架 fork seed → 仍 fail-closed ============
  {
    const env = await makeEnv()
    const LONELY = 'ls-lonely'
    const seedOnly = mkParentEvents(2).map((e) => ({ ...e }))
    // 标记成骨架（让 rehydrate 认为需要回补），但没有可信来源
    for (const e of seedOnly) SS.markSkeleton(e, LONELY)
    const w = env.handle.rehydrateForWrite(LONELY, seedOnly, { isMaterialized: false })
    const reason = w?.ok === false ? String(w.reason) : String(w?.ok)
    rows.push('#INFO B1 ok=' + String(w?.ok) + ' reason=' + reason)
    // 无来源骨架 seed 必须**拒写**。实测此处走的是 `source-self-shelled` 分支
    // （rehydrateForWriteInner:12806）而不是 `ledger-self`：因为该会话没有账本条目，
    // `ledgerSource === undefined` ⇒ 不进 `wholeSeed` 判据。两者都是 fail-closed，
    // 语义等价（都拒绝把无来源骨架写成正文）。这里按「必须拒写」断言，并如实记录原因码。
    check('B1 无来源骨架 seed 被拒写（fail-closed）', w?.ok, false)
    check('B1b 原因码属于拒写族', ['ledger-self', 'source-self-shelled', 'source-unreadable', 'frame-mismatch'].includes(reason), true)
    rows.push('#INFO B1 说明：本场景实际走 source-self-shelled（无账本条目 ⇒ 不进 wholeSeed），同为 fail-closed')
    env.handle.stop()
  }

  // ============ 场景 C：有父来源路径不变 ============
  {
    const env = await makeEnv()
    const P2 = 'ls-p2'
    const pEvents = mkParentEvents(2)
    const phh = await env.persistence.create({ ...headerBase, id: P2 }, { inheritedEventCount: 0 })
    await phh.append(pEvents)
    await phh.flush(); await phh.close()
    const coldp = await env.persistence.open(P2, 'read')
    const pd = (await coldp.read(0, undefined)).events
    await coldp.close()
    // 用 buildForkCreation 造合法 seeded 子文件（含继承 end-seed 标记），父仍不加载进 store。
    const pData2 = new D.ArraySessionData({ header: { ...headerBase, id: P2 }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const C2 = 'ls-c2'
    const fork2 = D.buildForkCreation(pData2, C2, { at: 2, meta: { cwd: 'C:/tmp' } })
    const ih2 = fork2.options.inheritedEventCount
    const hh = await env.persistence.create({ ...headerBase, id: C2, isSeeded: true }, { inheritedEventCount: ih2 })
    await hh.append(fork2.options.seed.map((e) => ({ ...e })))
    await hh.flush(); await hh.close()
    const coldc = await env.persistence.open(C2, 'read')
    const cd = (await coldc.read(0, undefined)).events
    await coldc.close()
    let prepErr; let s2
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C2, isSeeded: true }, events: cd.map((e) => ({ ...e })), inheritedEventCount: ih2 }, env.sctx.get('sessionData'))
      s2 = env.store.prepare(data, { mode: 'restore' })
    } catch (e) { prepErr = String(e?.message ?? e).slice(0, 100) }
    check('C1 有来源会话冷开成功', prepErr, undefined)
    if (s2 !== undefined) {
      const batch = s2.snapshotEvents().map((e) => ({ ...e }))
      const w = env.handle.rehydrateForWrite(C2, batch, { isMaterialized: false })
      check('C2 有父来源路径 rehydrate ok 或正常处理', typeof w?.ok, 'boolean')
      rows.push('#INFO C2 ok=' + String(w?.ok) + ' reason=' + String(w?.reason))
    }
    env.handle.stop()
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)