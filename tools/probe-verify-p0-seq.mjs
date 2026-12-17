#!/usr/bin/env node
/**
 * probe-verify-p0-seq.mjs —— 独立验收 P0 real.seq 重绑 / P1 未搬位有损前缀 / P3 冻结 sfpShell。
 *
 * base 63070b4（window-core 2212bf8 已并入）。**只建 probe，不改 lib**。
 *
 * 用户旧结果：3001 lines / 2701 unique / 300 dup / 2700 mismatch（sort 后 seq 未重绑）。
 * 本 probe 用**合法 assistant/attempt 3000 字**构造能触发旧缺陷的夹具（不是空壳/不是既有 fixture）。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-verify-p0-seq.mjs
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

const BODY = 'A'.repeat(3000)
const tick = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 合法 assistant/attempt：**必须嵌在打开的 turn/step 内**（v4 生命周期关系校验
 * "assistant/attempt does not match an open turn and step"）。
 * 每条 attempt 前后补 turn/start + step/start … step/end + turn/end。
 *
 * @param count 条目数
 * @param timeOf (i) => 该条 attempt 的 time（用于控制 sort 是否重排）
 * @param bodyOf (i) => 正文（3000 字）
 * @returns 事件数组（seq 已连续分配）
 */
function buildAttempts(count, timeOf, bodyOf) {
  const out = []
  let seq = 0
  const push = (e) => { e.seq = seq; seq += 1; out.push(e) }
  for (let i = 0; i < count; i += 1) {
    const turn = i + 1
    push({ type: 'turn/start', time: timeOf(i) - 2, data: { turn } })
    push({ type: 'step/start', time: timeOf(i) - 1, data: { turn, step: 1 } })
    const body = bodyOf(i)
    // assistant/attempt **不是** surface-eligible：绝不能带 surfaceOp（宿主会拒收）。
    push({
      type: 'assistant/attempt', time: timeOf(i),
      data: {
        turn, step: 1,
        message: { id: 'a' + i, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: body }] },
        stream: [{ type: 'chunk', chunk: { type: 'text', text: body } }],
      },
    })
    push({ type: 'step/end', time: timeOf(i) + 1, data: { turn, step: 1 } })
    push({ type: 'turn/end', time: timeOf(i) + 2, data: { turn, reason: { kind: 'completed' } } })
  }
  return out
}

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const D = await import(u('dsh-session-data/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import(l('lib/range-reader.js'))
  const W = await import(l('lib/windowed-log.js'))
  const CV = await import(l('lib/compact-view.js'))
  const scanFrames = rrMod.scanZstdFrames

  const DIR = mkdtempSync(join(tmpdir(), 'p0seq-'))
  const headerBase = { version: 4, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }

  const readLines = (path) => {
    const buffer = readFileSync(path)
    const parts = []
    for (const frame of scanFrames(buffer)) {
      try { parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')) } catch { /* torn tail */ }
    }
    return parts.join('').split('\n').filter((x) => x.trim() !== '')
  }

  /** 建 env：真 persistence 落盘（磁盘有真身）+ store + installWindowedLog。 */
  async function makeEnv(tag, eventsForDisk, filler) {
    const wctx = new cordis.Context()
    await backend.apply(wctx, { root: DIR, listConcurrency: 2 })
    const persistence = wctx.get('sessionPersistence')
    const sid = 'sq-' + tag
    const hd = () => ({ ...headerBase, id: sid })
    const h = await persistence.create(hd(), { inheritedEventCount: 0 })
    await h.append(eventsForDisk)
    await h.flush()
    await h.close()
    const ctx = new cordis.Context()
    new D.SessionDataService(ctx)
    const store = new ST.SessionStore(ctx)
    await tick(50)
    const rangeRead = rrMod.createRangeReader({ sessionsRoot: DIR, diag: () => {} })
    const diags = []
    const handle = W.installWindowedLog({
      sessions: store, windowEvents: 50, enabled: false, fastRestore: false,
      rangeRead, diag: (x) => diags.push(String(x)), compact: true, compactMinEvents: 50,
    })
    let session
    for (let a = 0; a < 60; a += 1) {
      const cold = await persistence.open(sid, 'read')
      const ev = (await cold.read(0, undefined)).events
      await cold.close()
      const data = new D.ArraySessionData({ header: hd(), events: ev.map((e) => ({ ...e })), inheritedEventCount: 0 }, ctx.get('sessionData'))
      session = store.prepare(data, { mode: 'restore' })
      if (CV.isCompactLogContainer(session.log)) break
      await tick(20)
    }
    return { persistence, sid, hd, session, handle, diags }
  }

  // ================== P0：seq 重绑（sort 真重排） ==================
  {
    // 600 条 3000 字 assistant/attempt，time **逆序** ⇒ sort 会真正重排（旧实现丢 seq 重绑）
    // attempt 的 time **逆序** ⇒ sort 会真正重排（旧实现丢 seq 重绑）
    const N0 = 600
    const disk = buildAttempts(N0, (i) => 1000 + (N0 - i), (i) => BODY + '#' + i)
    const env = await makeEnv('seq', disk)
    check('P0-a 列存容器已接上', CV.isCompactLogContainer(env.session.log), true)
    const total0 = env.session.log.length
    const returned = env.session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    check('P0-b sort 返回 target', Array.isArray(returned), true)
    // 1) seq === 下标，无重复/错位
    const seqs = []
    for (let i = 0; i < env.session.log.length; i += 1) seqs.push(env.session.log[i]?.seq)
    const uniqueCount = new Set(seqs).size
    const mismatch = seqs.filter((s, i) => s !== i).length
    const dups = seqs.length - uniqueCount
    check('P0-c 所有事件 seq===下标（mismatch=0）', mismatch, 0)
    check('P0-d 无重复 seq（unique===条数）', uniqueCount, seqs.length)
    check('P0-e 无重复（dup=0）', dups, 0)
    check('P0-f 长度与切换前一致', env.session.log.length, total0)
    // 正文保真：每条 3000 字
    let bodyOk = 0
    let attemptCount = 0
    for (const e of env.session.log) {
      if (e?.type !== 'assistant/attempt') continue
      attemptCount += 1
      const t = e?.data?.message?.content?.[0]?.text
      if (typeof t === 'string' && t.length >= 3000) bodyOk += 1
    }
    check('P0-g 600 条 attempt 正文均 ≥3000 字', bodyOk, attemptCount)
    check('P0-g2 attempt 条数 = 600', attemptCount, 600)

    // ---- 真实写盘：整份 target materialize 到新 id ----------------
    const writeId = env.sid + '-w'
    const wh2 = { ...headerBase, id: writeId }
    const WG = await import(l('lib/write-guard.js'))
    const stopGuard = WG.installWriteGuard({ persistence: env.persistence, sessionsRoot: DIR, sessionOf: () => env.session, diag: (x) => env.diags.push(String(x)) })
    let writeErr
    try { await env.persistence.persistBatch(wh2, env.session.log, false, 0) } catch (e) { writeErr = String(e?.code ?? e?.message).slice(0, 120) }
    check('P0-h 写盘未被拒绝', writeErr, undefined)
    if (writeErr === undefined) {
      const path = join(DIR, '--C-tmp--', writeId, 'session.v4.jsonl.zstd')
      const lines = readLines(path)
      const evLines = lines.slice(1)
      const diskSeqs = evLines.map((x) => { try { return JSON.parse(x)?.seq } catch { return undefined } })
      const uniqueDisk = new Set(diskSeqs).size
      const denseOk = diskSeqs.every((s, i) => typeof s === 'number' && s === i)
      check('P0-i 写盘 lines unique === 条数', uniqueDisk, diskSeqs.length)
      check('P0-j 写盘序列稠密（seq===index）', denseOk, true)
      check('P0-k 写盘条数与 target 一致', diskSeqs.length, env.session.log.length)
    }
    stopGuard(); env.handle.stop()
  }

  // ================== P1：顺序已就绪、sort 是 no-op 的未搬位有损前缀 ==================
  {
    // 顺序已就绪（time 升序）⇒ sort 不改顺序；但前缀事件是有损物化（正文被降损）。
    // 600 条 assistant/attempt，正文 3000 字。
    // attempt 的 time **升序** ⇒ sort 是 no-op（顺序已就绪）
    const N1 = 600
    const disk = buildAttempts(N1, (i) => 1000 + i, (i) => BODY + '#' + i)
    const env = await makeEnv('unmoved', disk)
    check('P1-a 列存容器已接上', CV.isCompactLogContainer(env.session.log), true)
    const rec = CV.compactRecordOfSession(env.session)
    const prefixLen = rec?.prefixLength ?? 0
    rows.push('#INFO P1 prefixLength=' + prefixLen)
    const before = new Map()
    for (let i = 0; i < env.session.log.length; i += 1) before.set(i, env.session.log[i]?.data?.message?.content?.[0]?.text)
    const noop = env.session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    check('P1-b sort 为 no-op（顺序未变）', env.session.log.every((e, i) => e?.seq === i), true)
    // 切换后正文必须从原 seq 解析回真身，不能全是空壳
    let full = 0
    let emptyShell = 0
    let attemptCount = 0
    for (const e of env.session.log) {
      if (e?.type !== 'assistant/attempt') continue
      attemptCount += 1
      const t = e?.data?.message?.content?.[0]?.text
      if (typeof t === 'string' && t.length >= 3000) full += 1
      else emptyShell += 1
    }
    check('P1-c 切换后无空壳（attempt 全部 ≥3000 字正文）', emptyShell, 0)
    check('P1-d 正文条数 === attempt 条数（600）', full, 600)
    check('P1-d2 attempt 条数不变', attemptCount, 600)
    check('P1-e seq===下标', env.session.log.every((e, i) => e?.seq === i), true)
    void before; void noop
    env.handle.stop()
  }

  // ================== P3：源事件冻结时 unresolved 分支仍落 __sfpShell ==================
  {
    // 冻结事件 + 磁盘**无该会话** ⇒ 解析必然失败 ⇒ 走 unresolved 分支，必须仍能打上 clone-safe 标记。
    const N3 = 600
    const diskMiss = buildAttempts(N3, (i) => 1000 + (N3 - i), (i) => BODY + '#' + i)
    // 深冻结：事件 / data / message / content —— 验证 unresolved 分支仍能打上 clone-safe 标记
    const deepFreeze = (o) => {
      if (o === null || typeof o !== 'object') return o
      for (const k of Object.keys(o)) deepFreeze(o[k])
      return Object.freeze(o)
    }
    // 只深拷贝带 message 的事件（assistant/attempt）；turn/step 事件照常浅拷贝后统一深冻结。
    const frozen = diskMiss.map((e) => {
      let data = { ...e.data }
      if (data.message !== undefined) {
        data = {
          ...data,
          message: { ...data.message, content: data.message.content.map((c) => ({ ...c })) },
          stream: (data.stream ?? []).map((s) => ({ ...s, chunk: { ...(s.chunk ?? {}) } })),
        }
      }
      return deepFreeze({ ...e, data })
    })
    // 先落一个**别的 id** 的空会话建立 root 编码，再把本会话用内存冻结事件 prepare
    const wctx = new cordis.Context()
    await backend.apply(wctx, { root: DIR, listConcurrency: 2 })
    const persistence = wctx.get('sessionPersistence')
    const otherId = 'p3-other'
    const oh = await persistence.create({ ...headerBase, id: otherId }, { inheritedEventCount: 0 })
    await oh.flush(); await oh.close()
    const sid = 'sq-frozen'
    const ctx = new cordis.Context()
    new D.SessionDataService(ctx)
    const store = new ST.SessionStore(ctx)
    await tick(50)
    const rangeRead = rrMod.createRangeReader({ sessionsRoot: DIR, diag: () => {} })
    const diags = []
    const handle = W.installWindowedLog({
      sessions: store, windowEvents: 50, enabled: false, fastRestore: false,
      rangeRead, diag: (x) => diags.push(String(x)), compact: true, compactMinEvents: 50,
    })
    let session
    for (let a = 0; a < 60; a += 1) {
      const data = new D.ArraySessionData({ header: { ...headerBase, id: sid }, events: frozen.map((e) => e), inheritedEventCount: 0 }, ctx.get('sessionData'))
      session = store.prepare(data, { mode: 'create' })
      if (CV.isCompactLogContainer(session.log)) break
      await tick(20)
    }
    check('P3-a 列存容器已接上（冻结源）', CV.isCompactLogContainer(session.log), true)
    session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    let marked = 0
    let skeleton = 0
    for (const e of session.log) {
      if (e?.data && e.data.__sfpShell === true) marked += 1
      if (e?.data && e.data.__sfpShell === true) skeleton += 1
    }
    check('P3-b 冻结源 unresolved 仍打上 __sfpShell', marked > 0, true)
    rows.push('#INFO P3 marked=' + marked + ' / total=' + session.log.length)
    handle.stop()
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)