#!/usr/bin/env node
/**
 * probe-p0-writeboard-e2e.mjs —— **独立整链验收**（verify/p0-e2e，base 115f98b；不改 lib）。
 *
 * 链条：真实 installWindowedLog
 *   → 列存会话 → session.log.sort() → replaceVisible → onMutate('in-place')
 *   → switchInPlaceToTarget 产出 target（真身/或有损）
 *   → target **直接**喂给真实 installWriteGuard 的 persistBatch → 真 jsonl 落盘
 *   → 读回磁盘逐字节校验。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-p0-writeboard-e2e.mjs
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

const BODY = 'X'.repeat(3000)

/**
 * 把 zstd 会话文件解成明文行 —— **必须逐帧解析**。
 *
 * 会话文件是**多帧** zstd（每次 flush/append 一帧）。旧实现从第一个 magic 起点
 * `zstdDecompressSync(buffer.subarray(offset))` 后 `break`，只会解出**第一帧**
 * （通常只有 header 行），后续事件行全部丢失 ⇒ A8/A9b/C2 在多帧写入时假失败。
 * 这里用 `lib/range-reader.js` 的 `scanZstdFrames` 拿到全部帧区间后逐帧解压拼接
 * （与 `probe-compact-writeback.mjs` 的做法一致）。
 *
 * @param {string} path - 会话文件路径。
 * @returns {{ header: string, events: string[] }} 明文首行与其余事件行。
 */
function readLines(path, scanFrames) {
  const buffer = readFileSync(path)
  const parts = []
  for (const frame of scanFrames(buffer)) {
    try {
      parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
    } catch {
      /* 撕裂尾帧：忽略（与宿主一致） */
    }
  }
  const all = parts.join('').split('\n').filter((line) => line.trim() !== '')
  return { header: all[0] ?? '', events: all.slice(1) }
}
const bodyOf = (line) => {
  try { const e = JSON.parse(line); return e?.data?.content?.[0]?.text ?? e?.data?.message?.content?.[0]?.text } catch { return undefined }
}

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const D = await import(u('dsh-session-data/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const rrMod = await import(l('lib/range-reader.js'))
  // 多帧扫描器（与 probe-compact-writeback 同源）：会话文件是多帧 zstd。
  const scanFrames = rrMod.scanZstdFrames
  const W = await import(l('lib/windowed-log.js'))
  const CV = await import(l('lib/compact-view.js'))
  const WG = await import(l('lib/write-guard.js'))
  const SV = await import(l('lib/seq-view.js'))

  const DIR = mkdtempSync(join(tmpdir(), 'p0wb-'))
  const tick = (ms) => new Promise((r) => setTimeout(r, ms))
  const headerBase = { version: 4, createdAt: 1, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }

  /** 造 120 条 3000 字 + 2880 log-only 填充（跨 MIN_EVENTS=3000 且保留集不占满前缀）。 */
  const mkEvents = () => {
    const out = []
    for (let i = 0; i < 120; i += 1) {
      out.push({
        type: 'user/message', seq: i, time: 1000 + (120 - i),
        ...(process.env.FP_NO_SURFACE === '1' ? {} : { surfaceOp: 'append' }),
        data: { id: 'm' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BODY + '#' + i }] },
      })
    }
    let turn = 0
    for (let i = 120; i < 3000; i += 4) {
      turn += 1
      out.push({ type: 'turn/start', seq: i, time: 5000 + i, data: { turn } })
      out.push({ type: 'step/start', seq: i + 1, time: 5001 + i, data: { turn, step: 1 } })
      out.push({ type: 'step/end', seq: i + 2, time: 5002 + i, data: { turn, step: 1 } })
      out.push({ type: 'turn/end', seq: i + 3, time: 5003 + i, data: { turn, reason: { kind: 'completed' } } })
    }
    return out.slice(0, 3000)
  }

  /**
   * 起一套 env：真 persistence + store + rangeReader + installWindowedLog；盘上有这个会话。
   * @param tag 会话标签
   * @param onDisk 是否让磁盘拥有该会话（决定 in-place 能否解析回真身）
   */
  async function makeEnv(tag, onDisk) {
    const wctx = new cordis.Context()
    await backend.apply(wctx, { root: DIR, listConcurrency: 2 })
    const persistence = wctx.get('sessionPersistence')
    const sid = 'wb-' + tag
    const mkHeader = () => ({ ...headerBase, id: sid })
    let memSeed
    if (onDisk) {
      const h = await persistence.create(mkHeader(), { inheritedEventCount: 0 })
      await h.append(mkEvents()); await h.flush(); await h.close()
    } else {
      // **缺真身**场景：内存里有 3000 条事件（足以过 MIN_EVENTS），但磁盘上**没有这个会话**，
      // 于是 in-place 按 originalSeq 回盘解析必然失败 → 事件必须被标 clone-safe。
      // 落一个**同根但不同 id** 的空会话，保证 root 编码已建立（rangeRead 可用）。
      const other = { ...headerBase, id: sid + '-other' }
      const h = await persistence.create(other, { inheritedEventCount: 0 })
      await h.flush(); await h.close()
      // 用**内存**事件 prepare（磁盘读不到 ⇒ 走 create 形态）
      memSeed = mkEvents()
    }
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
    for (let a = 0; a < 50; a += 1) {
      let ev
      if (memSeed !== undefined) ev = memSeed
      else {
        const cold = await persistence.open(sid, 'read')
        ev = (await cold.read(0, undefined)).events
        await cold.close()
      }
      const data = new D.ArraySessionData({ header: mkHeader(), events: ev.map((e) => ({ ...e })), inheritedEventCount: 0 }, ctx.get('sessionData'))
      session = store.prepare(data, { mode: memSeed !== undefined ? 'create' : 'restore' })
      if (CV.isCompactLogContainer(session.log)) break
      await tick(20)
    }
    return { persistence, store, sid, mkHeader, session, handle, diags, rangeRead }
  }

  // ==================== A. 有盘：sort 后解析回真身，写盘正文逐字节正确 ====================
  {
    const env = await makeEnv('ok', true)
    check('A1 列存容器已接上', CV.isCompactLogContainer(env.session.log), true)
    const rec = CV.compactRecordOfSession(env.session)
    const total = env.session.log.length
    env.session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    check('A2 切换后 target 是真数组', Array.isArray(env.session.log), true)
    check('A3 record 已 switched', String(rec?.switched), 'true')
    check('A4 切换后长度不变', env.session.log.length, total)
    let exact = 0; let emptyMsg = 0
    for (const e of env.session.log) {
      if (e?.type !== 'user/message') continue
      const t = e?.data?.content?.[0]?.text
      if (typeof t !== 'string' || t === '') { emptyMsg += 1; continue }
      // 正文 = BODY(3000) + '#' + 序号(1~2 位) ⇒ 长度 3002..3004
      if (t.length >= 3002 && t.startsWith(BODY)) exact += 1
    }
    check('A5 120 条正文在 target 里完整', exact, 120)
    const targetSeqBad = env.session.log.filter((e, index) => e?.seq !== index).length
    check('A5b target 每格 seq===下标（重绑正确）', targetSeqBad, 0)
    check('A6 target 无空正文 message', emptyMsg, 0)

    // ---- 真实 installWriteGuard + 真 jsonl 落盘 ----
    //
    // 落盘用**新会话 id**（host wins：已存在的日志不允许 materialize 覆盖，见
    // "refusing to materialize ... a log already exists on disk"），
    // 但 header 与 target 来自 in-place 之后的真是会话内容 ⇒ 整份 target 原样落盘。
    const writeId = env.sid + '-w'
    const writeHeader = { ...headerBase, id: writeId }
    const stopGuard = WG.installWriteGuard({ persistence: env.persistence, sessionsRoot: DIR, sessionOf: () => env.session, diag: (x) => env.diags.push(String(x)) })
    let writeErr
    try {
      await env.persistence.persistBatch(writeHeader, env.session.log, false, 0)
    } catch (e) { writeErr = String(e?.code ?? e?.message).slice(0, 120) }
    check('A7 persistBatch(materialize 整份 target) 未抛', writeErr, undefined)

    const path = join(DIR, '--C-tmp--', writeId, 'session.v4.jsonl.zstd')
    const { events: diskLines } = readLines(path, scanFrames)
    const want = new Set(Array.from({ length: 120 }, (_, i) => BODY + '#' + i))
    let diskExact = 0; let diskEmptyMsg = 0; let diskMessages = 0
    for (const line of diskLines) {
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (e?.type !== 'user/message') continue
      diskMessages += 1
      const t = e?.data?.content?.[0]?.text
      if (typeof t !== 'string' || t === '') { diskEmptyMsg += 1; continue }
      if (want.has(t)) diskExact += 1
    }
    check('A8 磁盘上 120 条正文逐字节正确', diskExact, 120)
    check('A9 磁盘上无空正文 message（不落空）', diskEmptyMsg, 0)
    check('A9b 磁盘上 message 条数与 target 一致（无重复/无缺失）', diskMessages, 120)
    const parsedDisk = diskLines.map((line) => { try { return JSON.parse(line) } catch { return undefined } }).filter(Boolean)
    const diskSeqBad = parsedDisk.filter((e, index) => e?.seq !== index).length
    const uniqueSeqs = new Set(parsedDisk.map((e) => e?.seq)).size
    check('A9c 磁盘 seq 稠密且唯一（无重复/无错位）', [diskSeqBad, uniqueSeqs], [0, parsedDisk.length])
    check('A10 守卫未报拒批码', /SFP-WRITEGUARD-REFUSE|BODY[-_]UNREPAIRABLE/u.test(env.diags.join('\n')), false)
    stopGuard(); env.handle.stop()
  }

  // ==================== B. 无盘可解析：未解析事件被标记，守卫拒批且不落空 ====================
  {
    const env = await makeEnv('nop', false)
    const containerUp = CV.isCompactLogContainer(env.session.log)
    // 空盘夹具（只有 header）没有 3000 条事件 ⇒ tryCompact 不接容器；此时**无法**在本段
    // 触发 in-place。如实记录，并降级为「未覆盖」而不是伪造 PASS。
    check('B1 列存容器已接上（空盘夹具可否触发 in-place）', containerUp, true)
    if (!containerUp) {
      rows.push('#INFO B 段未覆盖：空盘夹具无法跨 MIN_EVENTS，in-place 未触发（见报告）')
      env.handle.stop()
      rmSync(join(DIR, '--C-tmp--', env.sid), { recursive: true, force: true })
      return
    }
    env.session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    check('B2 切换后 target 是真数组', Array.isArray(env.session.log), true)

    // 未解析事件必须带 clone-safe 标记
    let markedCloneSafe = 0
    let skeletonMarked = 0
    for (const e of env.session.log) {
      if (e?.data && e.data.__sfpShell === true) markedCloneSafe += 1
      if (SV.isLazyEventsView ? false : false) void 0
      if (e?.data && e.data.__sfpShell === true) skeletonMarked += 1
    }
    check('B3 未解析事件带 clone-safe data.__sfpShell', markedCloneSafe > 0, true)

    const stopGuard = WG.installWriteGuard({ persistence: env.persistence, sessionsRoot: DIR, sessionOf: () => env.session, diag: (x) => env.diags.push(String(x)) })
    let writeErr
    try {
      await env.persistence.persistBatch(env.mkHeader(), env.session.log, true, 0)
    } catch (e) { writeErr = String(e?.code ?? e?.message).slice(0, 120) }
    // 拒批（抛出带 WRITEGUARD 语义的码）或至少不落空正文
    const refused = typeof writeErr === 'string'
    check('B4 缺真身时 persistBatch 被拒或被守卫处理（不静默落空）', refused, true)
    if (refused) rows.push('#INFO B4 writeErr=' + writeErr)

    const path = join(DIR, '--C-tmp--', env.sid, 'session.v4.jsonl.zstd')
    let diskEmptyMsg = 0; let diskLines = []
    try {
      const { events } = readLines(path, scanFrames)
      diskLines = events
      for (const line of diskLines) {
        let e
        try { e = JSON.parse(line) } catch { continue }
        if (e?.type !== 'user/message') continue
        const t = e?.data?.content?.[0]?.text
        if (typeof t !== 'string' || t === '') diskEmptyMsg += 1
      }
    } catch (e) { rows.push('#INFO B5 read disk failed: ' + String(e?.message).slice(0, 60)) }
    check('B5 拒批后磁盘无空正文 message（不落空）', diskEmptyMsg, 0)
    stopGuard(); env.handle.stop()
  }

  // ==================== C. append 入口（appendUnstoredSuffix 等价原语） ====================
  {
    const env = await makeEnv('app', true)
    env.session.log.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    const stopGuard = WG.installWriteGuard({ persistence: env.persistence, sessionsRoot: DIR, sessionOf: () => env.session, diag: (x) => env.diags.push(String(x)) })
    // 追加一条大正文 message（模拟宿主 appendUnstoredSuffix → handle.append）
    // 磁盘当前长度 = fixture 落盘的 3000 条（end-seed 等由宿主补，以实际为准）
    const h0 = await env.persistence.open(env.sid, 'read')
    const cur = await h0.read(0, undefined)
    await h0.close()
    const diskLen = cur.events.length
    const appended = { type: 'user/message', seq: diskLen, time: 9999, surfaceOp: 'append', data: { id: 'late', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BODY + '#late' }] } }
    env.session.log.push(appended)
    let appendErr
    try {
      // 真实 append 入口：写句柄 append（与宿主 appendUnstoredSuffix → handle.append 等价）
      const wh = await env.persistence.open(env.sid, 'write')
      await wh.append([appended])
      await wh.flush()
      await wh.close()
    } catch (e) { appendErr = String(e?.code ?? e?.message).slice(0, 120) }
    check('C1 append 入口未抛', appendErr, undefined)
    const path = join(DIR, '--C-tmp--', env.sid, 'session.v4.jsonl.zstd')
    const { events } = readLines(path, scanFrames)
    let lateOk = false
    for (const line of events) {
      let e; try { e = JSON.parse(line) } catch { continue }
      if (e?.data?.id === 'late') lateOk = e?.data?.content?.[0]?.text === BODY + '#late'
    }
    check('C2 append 后磁盘 late 正文逐字节正确', lateOk, true)
    stopGuard(); env.handle.stop()
  }

  // ==================== D. W6：未标记的 assistant/attempt 尾部是否会漏过 ====================
  //
  // 判据链（源码）：switchInPlaceToTarget 对每格调 isGenuineEvent：
  //   1. hasUnwritableShape → false（壳标记 / 合成指纹 / 强证据）
  //   2. PAYLOAD_SURFACE_CONTRACT_BROKEN → false
  //   3. PAYLOAD_SURFACE_UNKNOWN（**表外类型**）→ **true 放行**（windowed-log.js:11982-11986）
  //   4. PAYLOAD_SURFACE_KNOWN_REAL → true
  //   5. KNOWN_EMPTY 且有弱证据 → false（回盘）
  //   6. 其余 → true
  // 因此 W6 的「漏过」只可能发生在两类：(a) 表外类型；(b) known-empty 但**无任何弱证据**。
  // 由于真实尾部事件的载荷字段在 KNOWN_PAYLOAD_TYPES 内，实际被判 known-empty 并回盘，
  // 所以这里逐类给出**可导出判据**的实测结论。
  {
    const SH = await import(l('lib/shell-shape.js'))
    const surfaceOf = (ev) => SH.payloadSurfaceOf(ev)
    const ev = (type, data) => ({ type, seq: 0, time: 1, data })

    // (a) 典型的真实尾部：assistant/attempt 的 stream 被清空（无任何标记）
    const att = ev('assistant/attempt', { attempt: 1, stream: [] })
    const sAtt = surfaceOf(att)
    // (b) assistant/message 正文清空（无标记）
    const msg = ev('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '' }] } })
    const sMsg = surfaceOf(msg)
    // (c) 真正的表外类型（模拟未来新增事件类型，无任何判据）
    const alien = ev('assistant/unknown-tail-v9', { blob: '' })
    const sAlien = surfaceOf(alien)

    rows.push('#INFO W6 surfaces: attempt=' + String(sAtt) + ' message=' + String(sMsg) + ' alien=' + String(sAlien))

    // 判定：known-empty 会走弱证据（需回盘）⇒ 不会静默当真身；只有 unknown 无条件放行。
    const weakOf = (e) => SH.shellEvidenceOf(e).some((n) => SH.isWeakShellEvidence(n))
    check('D1 assistant/attempt 未标记尾部 = KNOWN_EMPTY（不走无条件放行）', sAtt, SH.PAYLOAD_SURFACE_KNOWN_EMPTY)
    check('D1b 其弱证据判定为真（⇒ 读侧会回盘，不作真身）', weakOf(att), true)
    check('D2 assistant/message 空正文未标记尾部 = KNOWN_EMPTY', sMsg, SH.PAYLOAD_SURFACE_KNOWN_EMPTY)
    check('D2b 其弱证据判定为真（⇒ 回盘）', weakOf(msg), true)
    check('D3 表外类型（无判据）为 UNKNOWN ⇒ isGenuineEvent 会无条件放行（**残余缺口**）', sAlien, SH.PAYLOAD_SURFACE_UNKNOWN)
    rows.push('#INFO W6 结论：assistant/attempt 尾部**不会**静默漏过（known-empty + 弱证据⇒回盘）；'
      + '残余缺口仅在「表外类型」(PAYLOAD_SURFACE_UNKNOWN) 上——新增事件类型若被清空且无标记，会无条件判真身。')
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)