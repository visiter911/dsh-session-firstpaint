#!/usr/bin/env node
/**
 * probe-wg-heap-harden：write-guard 剩余假设（pure clamped / 无 meta / torn 分类）
 * + heap-guard stop 时必须清掉 collect 超时 timer。
 *
 * 运行：node tools/probe-wg-heap-harden.mjs
 */
import { readFileSync } from 'node:fs'
import { installWriteGuard, writeGuardStats, rangeMetaTrustOf } from '../lib/write-guard.js'
import { installHeapGuard } from '../lib/heap-guard.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const META = Symbol.for('dsh.sessionFirstpaint.rangeReadMeta')
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
const withMeta = (events, meta) => {
  if (meta !== undefined) Object.defineProperty(events, META, { value: meta, writable: false, configurable: true, enumerable: false })
  return events
}
const shellEvent = (seq = 5) => {
  const event = {
    type: 'user/message', seq, time: 10,
    data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [] },
  }
  Object.defineProperty(event, SHELL_MINIMAL, { value: true, enumerable: false })
  return event
}
function makePersistence() {
  return new (class {
    constructor() { this.persisted = 0 }
    async persistBatch() { this.persisted += 1 }
    async materialize() {}
  })()
}

// ---- A. meta 契约：pure clamped 可证明安全；truncated+clamped/tailCorrupt 不可信 ----
check(rangeMetaTrustOf(undefined) === 'legacy', 'A1 无 meta → legacy（兼容 + 计数）', '')
check(rangeMetaTrustOf({ truncated: false, clamped: true }) === 'trusted', 'A2 pure clamped（truncated=false）可证明安全', '')
check(rangeMetaTrustOf({ truncated: false, clamped: false }) === 'trusted', 'A3 区间内完整读 trusted', '')
check(rangeMetaTrustOf({ truncated: true, clamped: true }) === 'untrusted', 'A4 truncated+clamped untrusted', '')
check(rangeMetaTrustOf({ truncated: false, clamped: true, tailCorrupt: true }) === 'untrusted', 'A5 tailCorrupt untrusted', '')

// ---- B. probeBeyond 行为（真实 installWriteGuard 路径） ----
function makeReader(kind) {
  return (_session, from, to) => {
    if (kind === 'pure-clamped') {
      return withMeta([], { truncated: false, clamped: true, tailCorrupt: false, availableEnd: 5, trailingBytes: 0, requestedTo: to, got: 0 })
    }
    if (kind === 'legacy') return []
    if (kind === 'truncated') {
      return withMeta([], { truncated: true, clamped: true, tailCorrupt: false, availableEnd: 5, trailingBytes: 16, requestedTo: to, got: 0 })
    }
    if (kind === 'torn') {
      // 只有机器码，没有任何可读 message 关键字：分类不能靠字符串。
      const error = new Error('opaque')
      error.code = 'SHELLSCAN-TORN'
      throw error
    }
    if (kind === 'opaque-empty') throw new Error('opaque failure')
    if (kind === 'opaque-got2') {
      const error = new Error('opaque failure')
      error.ctx = { from, to, got: 2 }
      throw error
    }
    throw new Error('unknown kind ' + kind)
  }
}
async function runCase(kind) {
  const persistence = makePersistence()
  const diags = []
  const stop = installWriteGuard({
    persistence, sessionsRoot: '',
    sessionOf: (id) => ({ id, log: [] }),
    diag: (line) => diags.push(String(line)),
    rangeReader: makeReader(kind),
  })
  let error
  try { await persistence.persistBatch({ id: 's-' + kind }, [shellEvent()], true, 0) } catch (e) { error = e }
  const stats = writeGuardStats() ?? {}
  stop()
  return { error, diags, stats, persistence }
}
{
  const r = await runCase('pure-clamped')
  check(r.error === undefined && r.persistence.persisted === 1, 'B1 pure clamped 仍放行正常 append（不误伤）', String(r.error))
  check(r.diags.some((line) => line.includes('SFP-WRITE-NEW-EVENT-ALLOWED')), 'B1 仍打 NEW-EVENT-ALLOWED', '')
  check((r.stats.writeRangeNoMeta ?? 0) === 0, 'B1 有 meta 不计 writeRangeNoMeta', JSON.stringify(r.stats.writeRangeNoMeta))
}
{
  const r = await runCase('legacy')
  check(r.error === undefined && r.persistence.persisted === 1, 'B2 无 meta 的 legacy reader 维持兼容（beyond-tail 放行）', String(r.error))
  check((r.stats.writeRangeNoMeta ?? 0) >= 1, 'B2 writeRangeNoMeta 可见递增', JSON.stringify(r.stats.writeRangeNoMeta))
  check(r.diags.some((line) => line.includes('SFP-WRITE-RANGE-NO-META')), 'B2 有 NO-META 一次性码', '')
}
{
  const r = await runCase('truncated')
  check(r.error !== undefined && r.persistence.persisted === 0, 'B3 truncated+clamped 仍 fail-closed', String(r.error))
  check(r.diags.some((line) => line.includes('SFP-WRITE-PROBE-UNTRUSTED')), 'B3 有 untrusted 码', '')
}
{
  const r = await runCase('torn')
  check(r.error !== undefined && r.persistence.persisted === 0, 'B4 SHELLSCAN-TORN（仅 code）→ 拒写', String(r.error))
  check(r.diags.some((line) => line.includes('SFP-WRITE-PROBE-UNTRUSTED') && line.includes('torn=true')), 'B4 结构化识别 torn=true（不靠 message）', r.diags.find((l) => l.includes('PROBE-UNTRUSTED')) ?? '')
}
{
  const r = await runCase('opaque-empty')
  check(r.error !== undefined && r.persistence.persisted === 0, 'B5 无 ctx/无 code 的抛错 → unknown 拒写', String(r.error))
}
{
  const r = await runCase('opaque-got2')
  check(r.error !== undefined && r.persistence.persisted === 0, 'B6 结构化 ctx.got>0 → hole 拒写（不靠字符串）', String(r.error))
}

// ---- C. 生产 reader 必带 meta（列出调用点结论的静态证据） ----
const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
check(idxSrc.includes('const rangeReader = sharedRangeReader('), 'C1 index 生产 reader 来自 sharedRangeReader', '')
check(idxSrc.includes('rangeReader: bodyRangeReader'), 'C2 installWriteGuard 注入的是同一个 bodyRangeReader', '')
check(idxSrc.includes('bodyRangeReader = rangeReader'), 'C3 bodyRangeReader 即 createRangeReader 实例（必带 meta）', '')

// ---- D. heap-guard：stop 清理 collect 超时 timer；停止后 tick/迟到回调静默 ----
async function testHeapStop() {
  const diags = []
  let posts = 0
  let lastCallback
  const inspector = {
    connect() {},
    disconnect() {},
    post(method, callback) { posts += 1; lastCallback = callback },
  }
  const stop = installHeapGuard({
    highWaterMb: 1, heapLimitBytes: 1 << 30,
    intervalMs: 5, collectTimeoutMs: 30,
    diag: (line) => diags.push(String(line)),
    inspectorFactory: () => inspector,
  })
  // 等到第一次 collect 已 post（tick 在 interval 内触发）。
  for (let i = 0; i < 100 && posts === 0; i += 1) await sleep(2)
  check(posts >= 1, 'D1 触发一次 collectGarbage', String(posts))
  const postsBeforeStop = posts
  stop()
  const diagCountAtStop = diags.length
  // 超过 collectTimeoutMs 后：修复前会多活并打 HEAPGUARD-COLLECT-TIMEOUT。
  await sleep(80)
  check(!diags.slice(diagCountAtStop).some((line) => line.includes('HEAPGUARD-COLLECT-TIMEOUT')), 'D2 stop 后不再有 collect 超时日志（timer 已清）', JSON.stringify(diags.slice(diagCountAtStop)))
  check(posts === postsBeforeStop, 'D3 stop 后 interval 不再 tick（无新 collect）', JSON.stringify({ posts, postsBeforeStop }))
  // 迟到回调：stop 后调用必须静默（不计 LATE-CALLBACK、不抛）。
  let lateThrew
  try { lastCallback?.() } catch (error) { lateThrew = error }
  await sleep(20)
  check(lateThrew === undefined && !diags.some((line) => line.includes('HEAPGUARD-COLLECT-LATE-CALLBACK')), 'D4 stop 后迟到回调静默', String(lateThrew))
}
await testHeapStop()

// ---- E. heap-guard 正常超时路径未被破坏（不 stop 时仍会超时复位） ----
async function testHeapNormalTimeout() {
  const diags = []
  const inspector = { connect() {}, disconnect() {}, post() {} }
  const stop = installHeapGuard({
    highWaterMb: 1, heapLimitBytes: 1 << 30,
    intervalMs: 5, collectTimeoutMs: 20,
    diag: (line) => diags.push(String(line)),
    inspectorFactory: () => inspector,
  })
  await sleep(80)
  stop()
  check(diags.some((line) => line.includes('HEAPGUARD-COLLECT-TIMEOUT')), 'E1 未 stop 时超时仍正常工作', JSON.stringify(diags.filter((l) => l.includes('TIMEOUT')).slice(0, 2)))
}
await testHeapNormalTimeout()

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1