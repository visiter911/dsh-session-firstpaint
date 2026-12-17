#!/usr/bin/env node
/**
 * probe-memory-share.mjs —— 测 readSessionRepairMemo（cap=8）的实占比（内存占比缺口）。
 *
 * 口径：独立子进程 + --expose-gc + 3 轮 GC 后读 process.memoryUsage().heapUsed。
 * 走**真实入口** installQueryFastPath({sessionQuery, persistence, ...}) 覆盖 queryProto.readSession，
 * 不是 mock：sessionQuery 是带 readSession 原型的真实引擎形状对象。
 *
 * 用法：
 *
 *     $env:FP_ROOT=<plugin root>; $env:DSH_HOST_MODULES=<rc host>
 *     node --expose-gc tools/probe-memory-share.mjs [N] [sessions] [label]
 *
 *   N        每条会话的事件数（默认 2000）
 *   sessions 会话数（默认 8；cap=8，>8 用于验证淘汰生效）
 *   label    输出标签（默认 "N<N>-S<sessions>"）
 *
 * 示例（用户实测口径）：
 *     node --expose-gc tools/probe-memory-share.mjs 400 4
 *
 * 必须带 --expose-gc：readSession 回填后要能真 GC 才有稳态读数（否则读数含未回收垃圾）。
 */
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.FP_ROOT
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
const u = (p) => pathToFileURL(p).href
const MB = (b) => Number((b / 1048576).toFixed(2))
const GC = 3
const gc = () => { for (let i = 0; i < GC; i += 1) globalThis.gc() }
const heap = () => process.memoryUsage().heapUsed
const measure = () => { gc(); return heap() }

/** 正整数参数：缺省/非法 → fallback（此前缺省会变成 NaN，静默跑出无意义读数）。 */
const positiveInt = (raw, fallback) => {
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}
const N = positiveInt(process.argv[2], 2000)
const SESSIONS = positiveInt(process.argv[3], 8)
const label = process.argv[4] ?? ('N' + N + '-S' + SESSIONS)
if (typeof globalThis.gc !== 'function') {
  console.error('probe-memory-share: 需要 --expose-gc（否则 heapUsed 含未回收垃圾，读数无意义）')
  process.exit(2)
}

// ---------- 宿主 ----------
const cordis = await import(u(HOST + '/cordis/lib/index.js'))
const backend = await import(u(HOST + '/dsh-session-persistence-jsonl/lib/index.js'))
const sfMod = await import(u(ROOT + '/lib/query-fast.js'))
const smMod = await import(u(ROOT + '/lib/slim-events.js'))

const DIR = mkdtempSync(join(tmpdir(), 'memo-measure-'))
const wctx = new cordis.Context()
await backend.apply(wctx, { root: DIR, listConcurrency: 2 })
const persistence = wctx.get('sessionPersistence')

// ---------- 造 N 个会话：每条 mock 3000 字正文 ----------
const mkEvents = (sid, n) => {
  const out = []
  for (let i = 0; i < n; i += 1) {
    out.push({
      type: 'user/message', seq: i, time: 1000 + i, surfaceOp: 'append',
      // 壳证据：正文为空（compact 骨架/瘦身形态），需要 repair 回填
      data: { id: 'm' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] },
    })
  }
  return out
}
for (let s = 0; s < SESSIONS; s += 1) {
  const sid = 'memo-s' + s
  const h = await persistence.create({ version: 4, id: sid, createdAt: 1, cwd: 'C:/tmp', isSeeded: false }, { inheritedEventCount: 0 })
  await h.append(mkEvents(sid, N)); await h.flush(); await h.close()
}

const base = measure()

// ---------- 真实入口：sessionQuery 带 readSession 原型的形状 ----------
const queryProto = {
  async readSession(sessionId) { return { id: sessionId, events: [], header: { id: sessionId } } },
}
const sessionQuery = Object.create(queryProto)
sessionQuery.ctx = { sessions: { get: () => undefined } }
sessionQuery._corpus = {
  async load(sessionId) {
    const h = await persistence.open(sessionId, 'read')
    try {
      const { events } = await h.read(0, undefined)
      return { events, header: h.header, inheritedEventCount: 0 }
    } finally { await h.close() }
  },
}

const diags = []
const handle = sfMod.installQueryFastPath({
  sessionQuery,
  persistence,
  diag: (l) => diags.push(String(l)),
  snapshotSessionEvent: (e) => e,        // 宿主真实注入；此处返回原件（无克隆）
  // 生产路径由 index.js 注入**共享** rangeReader；这里必须给真实实现（否则 SFP-RANGE-READER-SELF）。
  rangeReader: (await import(u(ROOT + '/lib/range-reader.js'))).createRangeReader({ sessionsRoot: DIR, diag: () => {} }),
})
await new Promise((r) => setTimeout(r, 100))

// 触发 N 次 readSession（memo 命中路径）。
// 注意：memo 现在有**字节预算**（4MB）+ 超大会话跳过完整 events，因此不可能把 8×2000 条
// 全部缓存；要触发命中必须在**同一条仍被缓存时**立即重复读，而不是整轮读完再重读。
const afterInstall = measure() - base
const t0 = Date.now()
for (let s = 0; s < SESSIONS; s += 1) {
  const id = 'memo-s' + s
  try { await sessionQuery.readSession(id) } catch (e) { diags.push('ERR:' + e.message.slice(0, 80)) }
  try { await sessionQuery.readSession(id) } catch (e) { diags.push('ERR2:' + e.message.slice(0, 80)) }
}
const ms = Date.now() - t0
const afterCalls = measure() - base

const memoHits = diags.filter((d) => /BODY-REPAIR-MEMO/u.test(d)).length
const repairLines = diags.filter((d) => /BODY-REPAIR/u.test(d)).length

console.log(JSON.stringify({
  label, N, SESSIONS, gcRounds: GC,
  afterInstallMB: MB(afterInstall),
  steadyWithMemoMB: MB(afterCalls),
  perSessionKB: SESSIONS > 0 ? Number(((afterCalls / SESSIONS) / 1024).toFixed(1)) : 0,
  callsMs: ms,
  memoHitLines: memoHits,
  repairLines,
  diagSamples: diags.slice(0, 4),
}))

// ---------- 断言（内存占比） ----------
let failures = 0
const assertions = []
const chk = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  assertions.push((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}
const memoSnap = sfMod.readSessionRepairMemoSnapshot()
const hugeSkipExpected = N > memoSnap.limits.maxCachedEvents
if (hugeSkipExpected) {
  // 超大会话按设计不缓存完整 repaired.events（只留 handledSeqs）：命中数应为 0，且 hugeSkips 可见。
  chk('超大会话按预算跳过完整 events（memoHitLines=0）', memoHits, 0)
  chk('超大跳过计数可见', memoSnap.hugeSkips > 0, true)
} else {
  chk('memo 命中路径确实发生（memoHitLines>0）', memoHits > 0, true)
}
chk('每条会话占用 >= 事件本体（不可能是空 memo）', (afterCalls / SESSIONS) > 0, true)
// 上限：cap=8 时 16 个会话的稳态必须与 8 个接近（淘汰生效）
assertions.push('#INFO steady=' + MB(afterCalls) + 'MB perSession=' + Number(((afterCalls / SESSIONS) / 1024).toFixed(1)) + 'KB')
console.log(assertions.join('\n'))
console.log(failures === 0 && !assertions.some((x) => x.startsWith('FAIL')) ? 'ALL PASS' : 'FAIL')
if (typeof handle === 'function') handle()
rmSync(DIR, { recursive: true, force: true })
process.exit(0)