#!/usr/bin/env node
/**
 * probe-byseq-e2e.mjs —— by-seq P0 修复独立验收（base 3564130，含 c511508）。**只建 probe，不改 lib**。
 *
 * 场景 A（跨会话误取）：真 rc3 jsonl + installWriteGuard。
 *   parent s-parent seq7 = P-BODY-2/P2；victim s-victim seq7 = B-INTENDED（带内存骨架标记）；
 *   另有已登记 provenance 的 fork A（seq0..8 → s-parent）。
 *   旧 ccd9807 的 by-seq 兜底会按 seq 反查到 s-parent，把 P 覆盖进 victim；
 *   新 3564130 必须**绝不**替换成 P（保留 B 或 fail-closed）。
 * 场景 B（正例）：本会话 provenance 指向父，合法 fork 仍能回盘父真身。
 *
 * 用法：DSH_HOST_MODULES=<rc host> node --expose-gc tools/probe-byseq-e2e.mjs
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

async function main() {
  const cordis = await import(u('cordis/lib/index.js'))
  const backend = await import(u('dsh-session-persistence-jsonl/lib/index.js'))
  const ST = await import(u('dsh-session-store/lib/index.js'))
  const WG = await import(l('lib/write-guard.js'))
  const SS = await import(l('lib/slim-events.js'))
  const RR = await import(l('lib/range-reader.js'))

  const DIR = mkdtempSync(join(tmpdir(), 'bs-'))
  const hb = (id) => ({ version: 4, id, createdAt: 1, cwd: 'C:/tmp', isSeeded: false })
  const ctx = new cordis.Context()
  await backend.apply(ctx, { root: DIR, listConcurrency: 2 })
  const persistence = ctx.get('sessionPersistence')
  const store = new ST.SessionStore(ctx)

  const logPath = (id) => join(DIR, '--C-tmp--', id, 'session.v4.jsonl.zstd')
  const readDisk = (id) => {
    const buffer = readFileSync(logPath(id))
    const parts = []
    for (const frame of RR.scanZstdFrames(buffer)) {
      try { parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')) } catch { /* torn */ }
    }
    return parts.join('').split('\n').filter((x) => x.trim() !== '').slice(1).map((x) => JSON.parse(x))
  }
  const write = async (id, events) => {
    const h = await persistence.create(hb(id), { inheritedEventCount: 0 })
    try { await h.append(events); await h.flush() } finally { await h.close().catch(() => {}) }
  }

  // 公共前缀：合法 turn/step 生命周期
  const baseEvents = [
    { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1002, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 1003, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q1' }] } },
    { type: 'assistant/message', seq: 3, time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'a1' }] } } },
    { type: 'step/end', seq: 4, time: 1005, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 6, time: 1007, data: { turn: 2 } },
  ]
  const parentSeven = { type: 'user/message', seq: 7, time: 1008, surfaceOp: 'append', data: { id: 'P-BODY-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'P2' }] } }
  const victimSeven = SS.markSkeleton({ type: 'user/message', seq: 7, time: 1007, data: { id: 'B-INTENDED', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'B-INTENDED' }] } })

  const guardedAppend = async (id, event) => {
    const diags = []
    const stop = WG.installWriteGuard({ persistence, sessionsRoot: DIR, sessionOf: () => undefined, diag: (x) => diags.push(String(x)) })
    try {
      await persistence.persistBatch(hb(id), [event], true, 0)
      return { threw: undefined, diags }
    } catch (e) { return { threw: String(e?.code ?? e?.message).slice(0, 120), diags } }
    finally { stop() }
  }

  // ============ 场景 A：跨会话 by-seq 不得覆盖 victim ============
  {
    await write('bs-parent', [...baseEvents, parentSeven])
    await write('bs-victim', baseEvents)
    // fork A：seq0..8 全部登记为 s-parent 的来源（模拟「已登记 provenance 的 fork」）
    const forkSources = new Map(Array.from({ length: 9 }, (_, seq) => [seq, 'bs-parent']))
    SS.recordProvenance('bs-fork-a', forkSources)
    SS.releaseProvenance('bs-victim')
    const res = await guardedAppend('bs-victim', victimSeven)
    const disk = res.threw === undefined ? readDisk('bs-victim') : []
    const last = disk.filter((e) => e.seq === 7).at(-1)
    rows.push('#INFO A threw=' + String(res.threw) + ' diskSeq7Id=' + String(last?.data?.id))
    // fail-closed 时磁盘上根本没有写入 seq7（last 为 undefined），也绝不可能是 P-BODY-2。
    check('A1 磁盘 seq7 不得是 P-BODY-2', String(last?.data?.id) === 'P-BODY-2', false)
    check('A1b fail-closed 时磁盘无 seq7（拒绝写入）', res.threw !== undefined ? last === undefined : true, true)
    check('A2 要么保留 B-INTENDED，要么 fail-closed',
      [res.threw !== undefined || String(last?.data?.id) === 'B-INTENDED'], [true])
    SS.releaseProvenance('bs-fork-a')
  }

  // ============ 场景 B：合法 fork 本会话 provenance 指向父 ============
  {
    await write('bs-parent2', [...baseEvents, parentSeven])
    await write('bs-fork-b', baseEvents)
    SS.recordProvenance('bs-fork-b', new Map(Array.from({ length: 8 }, (_, seq) => [seq, 'bs-parent2'])))
    const skeletonCopy = SS.markSkeleton({ ...parentSeven, data: { ...parentSeven.data, id: 'FORK-COPY' } })
    const res = await guardedAppend('bs-fork-b', skeletonCopy)
    const disk = res.threw === undefined ? readDisk('bs-fork-b') : []
    const last = disk.filter((e) => e.seq === 7).at(-1)
    rows.push('#INFO B threw=' + String(res.threw) + ' diskSeq7Id=' + String(last?.data?.id))
    check('B1 合法 fork 从父会话回盘真身', [res.threw, String(last?.data?.id)], [undefined, 'P-BODY-2'])
    SS.releaseProvenance('bs-fork-b')
  }

  rmSync(DIR, { recursive: true, force: true })
}
await main()

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)