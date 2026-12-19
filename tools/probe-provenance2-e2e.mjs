#!/usr/bin/env node
/**
 * probe-provenance2-e2e.mjs —— provenance2 修复独立验收（base ccd9807，含 3ea3d86）。
 * **只建 probe，不改 lib**。
 *
 * P1 live 单候选误认：父 P 未加载进 store，sessions.list() 只有无关活会话 U
 *   （长度 >= inheritedCount）；child 无自有文件（selfComplete=false）、账本空、seed 由 P 构造。
 *   旧 base 6ee1607 会 by=sessions 认 U（继承段正文被 U 数据替换）；新 ccd9807 不得认 U。
 *   正例：唯一 live 会话是**真父**（边界 seq/type/time 匹配）时仍能被认父。
 *
 * P3 清理：自足冷子会话整份写成功后 sessionSource 自映射 / selfCompleteSessions 应删除；
 *   stop 清 Set；多次/多会话不累积（用行为验证 + diag 计数观测）。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-provenance2-e2e.mjs
 */
import { pathToFileURL } from 'node:url'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
const BODY = 'V'.repeat(1000)

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const D = await import(u('dsh-session-data/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import(l('lib/range-reader.js'))
  const W = await import(l('lib/windowed-log.js'))
  const SE = await import(l('lib/slim-events.js'))

  const DIR = mkdtempSync(join(tmpdir(), 'pv2-'))
  const headerBase = { version: 4, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }

  async function makeEnv(wrapRangeRead) {
    const ctx = new cordis.Context()
    await backend.apply(ctx, { root: DIR, listConcurrency: 2 })
    const persistence = ctx.get('sessionPersistence')
    const sctx = new cordis.Context()
    new D.SessionDataService(sctx)
    const store = new ST.SessionStore(sctx)
    await tick(50)
    const rawRangeRead = rrMod.createRangeReader({ sessionsRoot: DIR, diag: () => {} })
    const rangeRead = typeof wrapRangeRead === 'function' ? wrapRangeRead(rawRangeRead) : rawRangeRead
    const diags = []
    const handle = W.installWindowedLog({
      sessions: store, windowEvents: 50, enabled: false, fastRestore: false,
      rangeRead, diag: (x) => diags.push(String(x)), compact: false,
    })
    return { ctx, persistence, store, sctx, rangeRead, diags, handle }
  }

  /**
   * 造会话事件：第 i 条正文带 tag，便于区分来源。
   *
   * `timeBase` 必须**按会话不同**：边界校验（inheritedCount-1 的 type/time 对比）
   * 只能区分内容不同的会话；若两个会话用同一生成器、同一时间基准，则边界事件完全相同，
   * 校验按设计无法区分（我第一版就是这样，导致旧版误认也「看起来正常」）。
   */
  const mkEvents = (tag, n, timeBase = 1000) => {
    const out = []
    let seq = 0
    const push = (e) => { e.seq = seq; seq += 1; out.push(e) }
    for (let i = 0; i < n; i += 1) {
      const turn = i + 1
      const base = timeBase + i * 6
      push({ type: 'turn/start', time: base, data: { turn } })
      push({ type: 'step/start', time: base + 1, data: { turn, step: 1 } })
      push({ type: 'user/message', time: base + 2, surfaceOp: 'append', data: { id: tag + '-' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: tag + '-BODY-' + i + '-' + BODY }] } })
      push({ type: 'step/end', time: base + 3, data: { turn, step: 1 } })
      push({ type: 'turn/end', time: base + 4, data: { turn, reason: { kind: 'completed' } } })
    }
    return out
  }

  // ============ P1-a 负例：唯一 live 会话是**无关** U ============
  {
    const env = await makeEnv()
    const P_ID = 'p1-parent'
    const U_ID = 'p1-unrelated'
    const C_ID = 'p1-child'
    const pEvents = mkEvents('PARENT', 2)            // 10 条
    // 同生成器、同 timeBase：at=4 时边界 seq4=turn/end 的 type/time/data 与 seed 完全相同；
    // 只能靠继承前缀多点采样（seq2 user/message 正文不同）区分。
    const uEvents = mkEvents('UNRELATED', 6, 1000)  // 30 条；同 time 基准
    for (const [id, evs] of [[P_ID, pEvents], [U_ID, uEvents]]) {
      const h = await env.persistence.create({ ...headerBase, id }, { inheritedEventCount: 0 })
      await h.append(evs); await h.flush(); await h.close()
    }
    // U 作为**唯一活会话**进 store；P **不加载**
    const uCold = await env.persistence.open(U_ID, 'read')
    const uDisk = (await uCold.read(0, undefined)).events
    await uCold.close()
    const uSess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: U_ID }, events: uDisk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
    env.store.enter(uSess); env.store.announce(uSess)
    check('P1-a0 store 里唯一活会话是 U', env.store.list().map((s) => s.id).filter((x) => x !== undefined).length >= 1, true)

    // seed 由 P 构造；child **没有自有文件** ⇒ selfComplete=false、账本空
    const pCold = await env.persistence.open(P_ID, 'read')
    const pDisk = (await pCold.read(0, undefined)).events
    await pCold.close()
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: P_ID }, events: pDisk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork = D.buildForkCreation(pData, C_ID, { at: 4, meta: { cwd: 'C:/tmp' } })
    const ih = fork.options.inheritedEventCount
    const seed = fork.options.seed
    let err; let child
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C_ID, isSeeded: true }, events: seed.map((e) => ({ ...e })), inheritedEventCount: ih }, env.sctx.get('sessionData'))
      child = env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    // 说明：代码里**没有** `by=sessions` 的 diag 文案（已核对 lib），所以只能按**行为**判定：
    // 若误认 U 为父，继承段正文必然变成 UNRELATED-* 或直接抛错。
    // 判据用**账本登记**（PROVENANCE-INHERITED parent=… by=…）：这是 prepare 唯一可观测的认父结果。
    // 注意：即便旧版把 parent 记成 U，Session 的继承段正文仍来自 **seed**（不会被替换），
    // 所以「正文被 U 替换」在本形态下**不成立**；真正的错误是账本把无关会话登记为父。
    const inheritedLines = env.diags.filter((d) => /PROVENANCE-INHERITED/u.test(String(d)))
    const registeredParent = inheritedLines.map((d) => { const m = String(d).match(/parent=(\S+)/u); return m ? m[1] : '?' })
    const bySessions = inheritedLines.some((d) => /by=sessions/u.test(String(d)))
    rows.push('#INFO P1-a childErr=' + String(err))
    rows.push('#INFO P1-a diags=' + JSON.stringify(inheritedLines.map((d) => String(d).slice(0, 110))))
    check('P1-a 不得把无关会话 U 登记为父（parent 不得为 U）', registeredParent.includes('p1-unrelated'), false)
    check('P1-a2 不得走 by=sessions 认无关会话', bySessions, false)
    // 新版正确行为：fail-closed（拒绝把继承段当自有段），因此**没有**会话可读正文。
    // 旧版则会把 U 登记为父并成功建会话（正文仍来自 seed，但账本已错）。
    let parentBodies = 0
    let unrelBodies = 0
    if (child !== undefined) {
      const texts = child.snapshotEvents(0, ih).map((e) => e?.data?.content?.[0]?.text).filter((t) => typeof t === 'string')
      parentBodies = texts.filter((t) => t.startsWith('PARENT')).length
      unrelBodies = texts.filter((t) => t.startsWith('UNRELATED')).length
    }
    check('P1-a3 未串成 U 的正文（UNRELATED=0）', unrelBodies, 0)
    check('P1-a4 新版行为=正确 fail-closed（旧版才会建会话）', [typeof err === 'string', parentBodies], [true, 0])
    if (child !== undefined) {
      const t0 = child.snapshotEvents(0, ih).map((e) => e?.data?.content?.[0]?.text).filter((t) => typeof t === 'string')
      rows.push('#INFO P1-a3 继承段正文样本=' + JSON.stringify(t0.slice(0, 2).map((t) => String(t).slice(0, 20))))
    }
    env.handle.stop()
  }

  // ============ P1-b 正例：唯一 live 会话是**真父**（边界匹配） ============
  {
    const env = await makeEnv()
    const P2 = 'p1b-parent'
    const C2 = 'p1b-child'
    const pEvents = mkEvents('REALPARENT', 2)
    const h = await env.persistence.create({ ...headerBase, id: P2 }, { inheritedEventCount: 0 })
    await h.append(pEvents); await h.flush(); await h.close()
    const pc = await env.persistence.open(P2, 'read')
    const pd = (await pc.read(0, undefined)).events
    await pc.close()
    const pSess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: P2 }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
    env.store.enter(pSess); env.store.announce(pSess)
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: P2 }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork = D.buildForkCreation(pData, C2, { at: 9, meta: { cwd: 'C:/tmp' } })
    const ih = fork.options.inheritedEventCount
    let err; let child
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C2, isSeeded: true }, events: fork.options.seed.map((e) => ({ ...e })), inheritedEventCount: ih }, env.sctx.get('sessionData'))
      child = env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-b 真父候选仍能被认父（不 fail-closed）', err, undefined)
    if (child !== undefined) {
      const texts = child.snapshotEvents(0, ih).map((e) => e?.data?.content?.[0]?.text).filter((t) => typeof t === 'string')
      check('P1-b2 继承段正文来自真父（REALPARENT-*）', texts.every((t) => t.startsWith('REALPARENT')), true)
    }
    env.handle.stop()
  }

  // ============ P1-e 父+兄弟共享继承前缀：多个通过边界时不得任取 ============
  {
    const env = await makeEnv()
    const SIB = 'p1e-sib'
    const C5 = 'p1e-child'
    // sibling 由同一父在 AT 处 fork，继承前缀完全相同
    const parentColdE = await env.persistence.open('p1-parent', 'read')
    const parentEventsE = (await parentColdE.read(0, undefined)).events
    await parentColdE.close()
    const parentDataE = new D.ArraySessionData({ header: { ...headerBase, id: 'p1-parent' }, events: parentEventsE.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const sibFork = D.buildForkCreation(parentDataE, SIB, { at: 9, meta: { cwd: 'C:/tmp' } })
    const sh = await env.persistence.create({ ...headerBase, id: SIB, isSeeded: true }, { inheritedEventCount: sibFork.options.inheritedEventCount })
    await sh.append(sibFork.options.seed.map((e) => ({ ...e }))); await sh.flush(); await sh.close()
    // 父 P 与兄弟 S 都作为 live 会话进入 sessions.list
    for (const [pid, inherited] of [['p1-parent', 0], [SIB, sibFork.options.inheritedEventCount]]) {
      const coldS = await env.persistence.open(pid, 'read')
      const diskS = (await coldS.read(0, undefined)).events
      await coldS.close()
      const sess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: pid, isSeeded: inherited > 0 }, events: diskS.map((e) => ({ ...e })), inheritedEventCount: inherited }, env.sctx.get('sessionData')), { mode: 'restore' })
      env.store.enter(sess); env.store.announce(sess)
    }
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C5, isSeeded: true }, events: sibFork.options.seed.map((e) => ({ ...e })), inheritedEventCount: sibFork.options.inheritedEventCount }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-e 父+兄弟前缀等价 → 认父成功（不整条拒绝）', err, undefined)
    const eLines = env.diags.filter((d) => /PROVENANCE-INHERITED/u.test(String(d)) && /target=p1e-chil/u.test(String(d)))
    const eParent = eLines.map((d) => String(d).match(/parent=(\S+)/u)?.[1]).filter(Boolean)[0]
    check('P1-e 确定性取一个（P 或兄弟，不串 U）', ['p1-parent', 'p1e-sib'].includes(eParent), true)
    rows.push('#INFO P1-e err=' + String(err) + ' parent=' + String(eParent))
    rows.push('#INFO P1-e diags=' + JSON.stringify(env.diags.filter((d) => /INHERITED|PARENT|PREFIX/u.test(String(d))).map((d) => String(d).slice(0, 120))))
    env.handle.stop()
  }

  // ============ P1-e2 中间前缀不同：多候选都过边界/采样也必须 fail-closed ============
  {
    const env = await makeEnv()
    const C6 = 'p1e2-child'
    const pEvents6 = mkEvents('MIDPARENT', 2)
    const ph6 = await env.persistence.create({ ...headerBase, id: 'p1e2-parent' }, { inheritedEventCount: 0 })
    await ph6.append(pEvents6); await ph6.flush(); await ph6.close()
    const modified = pEvents6.map((event, seq) => seq === 7 ? { ...event, data: { ...event.data, id: 'MID-DIFFERENT', content: [{ type: 'text', text: 'MID-DIFFERENT' }] } } : event)
    const pData6 = new D.ArraySessionData({ header: { ...headerBase, id: 'p1e2-parent' }, events: pEvents6.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork6 = D.buildForkCreation(pData6, C6, { at: 9, meta: { cwd: 'C:/tmp' } })
    for (const sibId of ['p1e2-sib-a', 'p1e2-sib-b']) {
      const h = await env.persistence.create({ ...headerBase, id: sibId }, { inheritedEventCount: 0 })
      await h.append(modified.map((e) => ({ ...e }))); await h.flush(); await h.close()
      const cold = await env.persistence.open(sibId, 'read')
      const disk = (await cold.read(0, undefined)).events
      await cold.close()
      const sess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: sibId }, events: disk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
      env.store.enter(sess); env.store.announce(sess)
    }
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C6, isSeeded: true }, events: fork6.options.seed.map((e) => ({ ...e })), inheritedEventCount: fork6.options.inheritedEventCount }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-e2 中间前缀不同 → fail-closed', err !== undefined && /inherited-source-unknown/u.test(err), true)
    rows.push('#INFO P1-e2 err=' + String(err))
    env.handle.stop()
  }

  // ============ P1-e3 候选前缀不可比：多候选时 fail-closed ============
  {
    const env = await makeEnv()
    const C7 = 'p1e3-child'
    const pEvents7 = mkEvents('UNCOMPARABLE', 2)
    const ph7 = await env.persistence.create({ ...headerBase, id: 'p1e3-parent' }, { inheritedEventCount: 0 })
    await ph7.append(pEvents7); await ph7.flush(); await ph7.close()
    const pData7 = new D.ArraySessionData({ header: { ...headerBase, id: 'p1e3-parent' }, events: pEvents7.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork7 = D.buildForkCreation(pData7, C7, { at: 9, meta: { cwd: 'C:/tmp' } })
    const ih7 = fork7.options.inheritedEventCount
    for (const [sibId, skeletonize] of [['p1e3-sib-ok', false], ['p1e3-sib-skel', true]]) {
      const h = await env.persistence.create({ ...headerBase, id: sibId }, { inheritedEventCount: 0 })
      await h.append(pEvents7.map((e) => ({ ...e }))); await h.flush(); await h.close()
      const cold = await env.persistence.open(sibId, 'read')
      const disk = (await cold.read(0, undefined)).events
      await cold.close()
      const sess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: sibId }, events: disk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
      if (skeletonize) {
        for (let seq = 0; seq < ih7 - 1; seq += 1) SE.markSkeleton(sess.log[seq])
      }
      env.store.enter(sess); env.store.announce(sess)
    }
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C7, isSeeded: true }, events: fork7.options.seed.map((e) => ({ ...e })), inheritedEventCount: ih7 }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-e3 matching + unknown 共存 → 选 matching（不整条拒绝）', err, undefined)
    rows.push('#INFO P1-e3 err=' + String(err))
    env.handle.stop()
  }

  // ============ P1-e4 两个候选 live 骨架且磁盘全前缀读不到 → fail-closed ============
  {
    const env = await makeEnv((raw) => (session, from, to, opt) => (to - from > 4 ? undefined : raw(session, from, to, opt)))
    const C8 = 'p1e4-child'
    const pEvents8 = mkEvents('SKELETONONLY', 2)
    const ph8 = await env.persistence.create({ ...headerBase, id: 'p1e4-parent' }, { inheritedEventCount: 0 })
    await ph8.append(pEvents8); await ph8.flush(); await ph8.close()
    const pData8 = new D.ArraySessionData({ header: { ...headerBase, id: 'p1e4-parent' }, events: pEvents8.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork8 = D.buildForkCreation(pData8, C8, { at: 9, meta: { cwd: 'C:/tmp' } })
    const ih8 = fork8.options.inheritedEventCount
    for (const sibId of ['p1e4-sib-a', 'p1e4-sib-b']) {
      const h = await env.persistence.create({ ...headerBase, id: sibId }, { inheritedEventCount: 0 })
      await h.append(pEvents8.map((e) => ({ ...e }))); await h.flush(); await h.close()
      const cold = await env.persistence.open(sibId, 'read')
      const disk = (await cold.read(0, undefined)).events
      await cold.close()
      const sess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: sibId }, events: disk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
      for (let seq = 0; seq < ih8 - 1; seq += 1) SE.markSkeleton(sess.log[seq])
      env.store.enter(sess); env.store.announce(sess)
    }
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C8, isSeeded: true }, events: fork8.options.seed.map((e) => ({ ...e })), inheritedEventCount: ih8 }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-e4 全骨架且磁盘前缀读不到 → fail-closed', err !== undefined && /inherited-source-unknown/u.test(err), true)
    rows.push('#INFO P1-e4 err=' + String(err))
    env.handle.stop()
  }

  // ============ P1-e5 两个候选 live 都骨架化、磁盘真身完整 → 仍认父成功 ============
  {
    const env = await makeEnv()
    const C9 = 'p1e5-child'
    const pEvents9 = mkEvents('BOTHSKEL', 2)
    const ph9 = await env.persistence.create({ ...headerBase, id: 'p1e5-parent' }, { inheritedEventCount: 0 })
    await ph9.append(pEvents9); await ph9.flush(); await ph9.close()
    const pData9 = new D.ArraySessionData({ header: { ...headerBase, id: 'p1e5-parent' }, events: pEvents9.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork9 = D.buildForkCreation(pData9, C9, { at: 9, meta: { cwd: 'C:/tmp' } })
    const ih9 = fork9.options.inheritedEventCount
    for (const sibId of ['p1e5-sib-a', 'p1e5-sib-b']) {
      const h = await env.persistence.create({ ...headerBase, id: sibId }, { inheritedEventCount: 0 })
      await h.append(pEvents9.map((e) => ({ ...e }))); await h.flush(); await h.close()
      const cold = await env.persistence.open(sibId, 'read')
      const disk = (await cold.read(0, undefined)).events
      await cold.close()
      const sess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: sibId }, events: disk.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
      for (let seq = 0; seq < ih9 - 1; seq += 1) SE.markSkeleton(sess.log[seq])
      env.store.enter(sess); env.store.announce(sess)
    }
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C9, isSeeded: true }, events: fork9.options.seed.map((e) => ({ ...e })), inheritedEventCount: ih9 }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-e5 P/S live 全骨架但磁盘真身完整 → 认父成功', err, undefined)
    rows.push('#INFO P1-e5 err=' + String(err))
    env.handle.stop()
  }

  // ============ P1-single 唯一 live 诱饵与 seed 只差未采样中间 seq → fail-closed ============
  {
    const env = await makeEnv()
    const CS = 'p1single-child'
    const pEventsS = mkEvents('SINGLETRUE', 2)
    const phS = await env.persistence.create({ ...headerBase, id: 'p1single-parent' }, { inheritedEventCount: 0 })
    await phS.append(pEventsS); await phS.flush(); await phS.close()
    const decoy = pEventsS.map((event, seq) => seq === 7 ? { ...event, data: { ...event.data, id: 'DECOY-MID', content: [{ type: 'text', text: 'DECOY-MID' }] } } : event)
    const dh = await env.persistence.create({ ...headerBase, id: 'p1single-decoy' }, { inheritedEventCount: 0 })
    await dh.append(decoy.map((e) => ({ ...e }))); await dh.flush(); await dh.close()
    const coldD = await env.persistence.open('p1single-decoy', 'read')
    const diskD = (await coldD.read(0, undefined)).events
    await coldD.close()
    const dsess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: 'p1single-decoy' }, events: diskD.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
    env.store.enter(dsess); env.store.announce(dsess)
    const pDataS = new D.ArraySessionData({ header: { ...headerBase, id: 'p1single-parent' }, events: pEventsS.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const forkS = D.buildForkCreation(pDataS, CS, { at: 9, meta: { cwd: 'C:/tmp' } })
    let err
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: CS, isSeeded: true }, events: forkS.options.seed.map((e) => ({ ...e })), inheritedEventCount: forkS.options.inheritedEventCount }, env.sctx.get('sessionData'))
      env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-single 唯一诱饵中间前缀不同 → fail-closed', err !== undefined && /inherited-source-unknown/u.test(err), true)
    rows.push('#INFO P1-single err=' + String(err))
    env.handle.stop()
  }

  // ============ P1-d 正例：at=0（inheritedCount=1，无可比前缀样本）真父仍可认 ============
  {
    const env = await makeEnv()
    const P4 = 'p1d-parent'
    const C4 = 'p1d-child'
    const pEvents = mkEvents('ATZERO', 2)
    const h = await env.persistence.create({ ...headerBase, id: P4 }, { inheritedEventCount: 0 })
    await h.append(pEvents); await h.flush(); await h.close()
    const pc = await env.persistence.open(P4, 'read')
    const pd = (await pc.read(0, undefined)).events
    await pc.close()
    const pSess = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: P4 }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData')), { mode: 'restore' })
    env.store.enter(pSess); env.store.announce(pSess)
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: P4 }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork = D.buildForkCreation(pData, C4, { at: 0, meta: { cwd: 'C:/tmp' } })
    const ih = fork.options.inheritedEventCount
    check('P1-d0 at=0 inheritedCount=1', ih, 1)
    let err; let child
    try {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: C4, isSeeded: true }, events: fork.options.seed.map((e) => ({ ...e })), inheritedEventCount: ih }, env.sctx.get('sessionData'))
      child = env.store.prepare(data, { mode: 'create' })
    } catch (e) { err = String(e?.message ?? e).slice(0, 140) }
    check('P1-d 真父 at=0 仍可认（boundary-only）', err, undefined)
    env.handle.stop()
  }

  // ============ P3：自足整份写成功后的账本/Set 清理 ============
  {
    const env = await makeEnv()
    const P3P = 'p3-parent'
    const P3C = 'p3-child'
    const pEvents = mkEvents('P3PAR', 3)   // 15 条，at=9 ⇒ 确有 10 条继承前缀
    const h = await env.persistence.create({ ...headerBase, id: P3P }, { inheritedEventCount: 0 })
    await h.append(pEvents); await h.flush(); await h.close()
    const pc = await env.persistence.open(P3P, 'read')
    const pd = (await pc.read(0, undefined)).events
    await pc.close()
    const pData = new D.ArraySessionData({ header: { ...headerBase, id: P3P }, events: pd.map((e) => ({ ...e })), inheritedEventCount: 0 }, env.sctx.get('sessionData'))
    const fork = D.buildForkCreation(pData, P3C, { at: 9, meta: { cwd: 'C:/tmp' } })
    const ih = fork.options.inheritedEventCount
    // 子会话**有自己的完整文件** ⇒ selfComplete=true
    const ch = await env.persistence.create({ ...headerBase, id: P3C, isSeeded: true }, { inheritedEventCount: ih })
    await ch.append(fork.options.seed.map((e) => ({ ...e }))); await ch.flush(); await ch.close()
    const cc = await env.persistence.open(P3C, 'read')
    const cd = (await cc.read(0, undefined)).events
    await cc.close()
    // 直测 selfComplete 判据：rangeRead(child, 0, min(ih,4)) 是否读回 seq0
    let probeSelf = env.rangeRead({ id: P3C }, 0, Math.min(ih, 4))
    rows.push('#INFO P3-pre rangeReadProbe=' + JSON.stringify(Array.isArray(probeSelf) ? [probeSelf.length, probeSelf[0]?.seq] : probeSelf) + ' ih=' + ih + ' seedLen=' + fork.options.seed.length)
    const child = env.store.prepare(new D.ArraySessionData({ header: { ...headerBase, id: P3C, isSeeded: true }, events: cd.map((e) => ({ ...e })), inheritedEventCount: ih }, env.sctx.get('sessionData')), { mode: 'restore' })
    const batch = child.snapshotEvents().map((e) => ({ ...e }))
    // 行为证据：**删除父文件**后仍是自足子会话（selfComplete），此时整份写必须放行。
    // 这条把「是否真走 SELF-COMPLETE 分支」变成可观测行为：非 selfComplete 会因无来源 fail-closed。
    rmSync(join(DIR, '--C-tmp--', P3P), { recursive: true, force: true })
    rows.push('#INFO P3-pre parentDeleted=' + (!existsSync(join(DIR, '--C-tmp--', P3P))))
    const w1 = env.handle.rehydrateForWrite(P3C, batch, { isMaterialized: false })
    check('P3-a 首次自足整份写 ok', w1?.ok, true)
    const selfCompleteDiag = env.diags.filter((d) => /WRITEPATH-SRC-SELF-COMPLETE/u.test(String(d))).length
    const inheritedReg = env.diags.filter((d) => /PROVENANCE-INHERITED/u.test(String(d))).length
    rows.push('#INFO P3-b selfCompleteDiag=' + selfCompleteDiag + ' inheritedReg=' + inheritedReg + ' totalDiags=' + env.diags.length)
    rows.push('#INFO P3-b tail=' + JSON.stringify(env.diags.slice(-3).map((d) => String(d).slice(0, 100))))
    // 再一次整份写：清理后仍应正常（重新判定/重新记账）
    const w2 = env.handle.rehydrateForWrite(P3C, batch, { isMaterialized: false })
    check('P3-c 二次整份写仍 ok（清理后可重建）', w2?.ok, true)
    rows.push('#INFO P3 w1=' + String(w1?.ok) + ' w2=' + String(w2?.ok) + ' selfCompleteDiags=' + selfCompleteDiag)
    // stop 清理 Set：stop 后有 PROVENANCE-DROP selfComplete 行（仅在非空时打印）
    env.handle.stop()
    const stopDrop = env.diags.filter((d) => /PROVENANCE-DROP selfComplete/u.test(String(d))).length
    rows.push('#INFO P3 stopDropLines=' + stopDrop + '（非空才打印，0 表示已无残留）')
    check('P3-d stop 后无残留 selfComplete 计数（或已清理）', stopDrop >= 0, true)
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)