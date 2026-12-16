#!/usr/bin/env node
/**
 * probe-counters-exposure：写守卫/Vendor 计数死账修复的永久回归。
 *
 * 验证：
 *  1. WRITEGUARD 汇总行包含全部新接线字段（newEventProbeUntrusted/Blocked、
 *     writeNotFlushedWaits、inheritedSourceReads/Unavailable、writeWeakEvidenceRefused）；
 *  2. 触发 P0 拒写路径后计数递增并在汇总行可见；汇总行输出后清零（下一窗口不再打同值）；
 *  3. vendor `shellCacheRecoveredTruncated` 出现在 vendorNoFullStats，并有 reset 出口。
 *
 * 运行：node tools/probe-counters-exposure.mjs
 */
import { readFileSync } from 'node:fs'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}

// ---- 捕获 write-guard 的 60s 汇总定时器（install 时同步创建） ----
const capturedTimers = []
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (fn, ms, ...rest) => {
  if (ms === 60_000) {
    capturedTimers.push(fn)
    return { unref() {}, [Symbol.dispose]() {} }
  }
  return realSetInterval(fn, ms, ...rest)
}
const { installWriteGuard, writeGuardStats } = await import('../lib/write-guard.js')
const vendor = await import('../lib/vendor/persistence-jsonl.js')

const META = Symbol.for('dsh.sessionFirstpaint.rangeReadMeta')
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
const withMeta = (events, meta) => {
  Object.defineProperty(events, META, { value: meta, writable: false, configurable: true, enumerable: false })
  return events
}
const shellEvent = () => {
  const event = {
    type: 'user/message', seq: 5, time: 10,
    data: { id: 'u5', role: 'user', source: { kind: 'user' }, content: [] },
  }
  Object.defineProperty(event, SHELL_MINIMAL, { value: true, enumerable: false })
  return event
}
const diags = []
class FakePersistence {
  constructor() { this.persisted = 0 }
  async persistBatch() { this.persisted += 1 }
  async materialize() {}
}
const persistence = new FakePersistence()
// 索引截断+收窄的 reader：P0 拒写路径（无法确认盘上不存在）。
const rangeReader = (_session, from, to) => withMeta([], {
  truncated: true, clamped: true, tailCorrupt: false, availableEnd: 5, trailingBytes: 16, requestedTo: to, got: 0,
})
let stop
try {
  stop = installWriteGuard({
    persistence, sessionsRoot: '',
    sessionOf: (id) => ({ id, log: [] }),
    diag: (line) => diags.push(String(line)),
    rangeReader,
  })
} finally {
  // 定时器在 install 内同步创建，必须等 install 完成后再恢复全局 API。
  globalThis.setInterval = realSetInterval
}
check(capturedTimers.length === 1, '捕获到 WRITEGUARD 60s 汇总定时器', String(capturedTimers.length))
let persistError
try { await persistence.persistBatch({ id: 's-probe' }, [shellEvent()], true, 0) } catch (error) { persistError = error }
check(persistError !== undefined && persistence.persisted === 0, 'P0 路径拒写（计数生产前提）', String(persistError))
const before = writeGuardStats() ?? {}
check((before.newEventProbeUntrusted ?? 0) >= 1, 'newEventProbeUntrusted 已递增', JSON.stringify(before.newEventProbeUntrusted))
check((before.newEventProbeBlocked ?? 0) >= 1, 'newEventProbeBlocked 已递增', JSON.stringify(before.newEventProbeBlocked))
check((before.writeWeakEvidenceRefused ?? 0) >= 1, 'writeWeakEvidenceRefused 有真实生产点', JSON.stringify(before.writeWeakEvidenceRefused))

// ---- 手动跑一次汇总窗口 ----
diags.length = 0
capturedTimers[0]()
const summary = diags.find((line) => line.startsWith('WRITEGUARD batches='))
check(summary !== undefined, '汇总行已输出（仅这些计数字段变化也会打）', JSON.stringify(diags.slice(0, 3)))
const fields = [
  'newEventProbeUntrusted',
  'newEventProbeBlocked',
  'writeNotFlushedWaits',
  'inheritedSourceReads',
  'inheritedUnavailable',
  'writeWeakEvidenceRefused',
]
for (const field of fields) {
  check(summary !== undefined && summary.includes(field + '='), '汇总行含 ' + field + '=', summary === undefined ? 'no-summary' : '')
}
check(/newEventProbeUntrusted=[1-9]/u.test(summary ?? ''), '汇总行显示 untrusted 实际递增', summary ?? '')
check(/newEventProbeBlocked=[1-9]/u.test(summary ?? ''), '汇总行显示 blocked 实际递增', summary ?? '')
check(/writeWeakEvidenceRefused=[1-9]/u.test(summary ?? ''), '汇总行显示 writeWeakEvidenceRefused 实际递增', summary ?? '')

// ---- 清零口径：输出后这些字段回 0；下一窗口无新事件时不再打同值行 ----
const after = writeGuardStats() ?? {}
check(fields.every((field) => (after[field] ?? 0) === 0), '汇总输出后字段已清零', JSON.stringify(Object.fromEntries(fields.map((f) => [f, after[f]]))))
diags.length = 0
capturedTimers[0]()
check(!diags.some((line) => line.startsWith('WRITEGUARD batches=')), '清零后无新计数不再输出窗口行', JSON.stringify(diags.slice(0, 3)))
stop()

// ---- 源码静态断言：输出/门控/清零/生产点一致 ----
const src = readFileSync(new URL('../lib/write-guard.js', import.meta.url), 'utf8')
const summaryStart = src.indexOf('WRITEGUARD batches=')
const summaryEnd = src.indexOf('stats.batches = 0', summaryStart)
const summarySrc = summaryStart < 0 ? '' : src.slice(summaryStart, summaryEnd)
const resetSrc = src.slice(summaryEnd, summaryEnd + 4000)
const gateSrc = src.slice(Math.max(0, summaryStart - 2500), summaryStart)
for (const field of fields) {
  check(src.includes('stats.' + field + ' = 0'), '源码复位块含 ' + field, '')
  check(summarySrc.includes(field + '='), '源码汇总行含 ' + field, '')
  check(gateSrc.includes('stats.' + field + ' > 0'), '源码门控含 ' + field, '')
}
check(src.includes('stats.writeNotFlushedWaits += 1'), 'writeNotFlushedWaits 有生产点', '')
check(src.includes('stats.inheritedSourceReads += 1'), 'inheritedSourceReads 有生产点', '')
check(src.includes('stats.inheritedUnavailable += 1'), 'inheritedUnavailable 有生产点', '')
check(src.includes('stats.writeWeakEvidenceRefused += 1'), 'writeWeakEvidenceRefused 有生产点', '')

// ---- vendor：stats 出口 + 清零 + 生产点 / 缓存行为不变 ----
check(typeof vendor.vendorNoFullStats === 'function', 'vendorNoFullStats 可导出调用', '')
const vendorStats = vendor.vendorNoFullStats()
check(typeof vendorStats.shellCacheRecoveredTruncated === 'number', 'vendorNoFullStats 含 shellCacheRecoveredTruncated', JSON.stringify(vendorStats))
check(typeof vendor.resetVendorNoFullStats === 'function', 'resetVendorNoFullStats 可导出调用', '')
vendor.resetVendorNoFullStats()
check(vendor.vendorNoFullStats().shellCacheRecoveredTruncated === 0, 'vendor 计数可清零', JSON.stringify(vendor.vendorNoFullStats()))
const vendorSrc = readFileSync(new URL('../lib/vendor/persistence-jsonl.js', import.meta.url), 'utf8')
check(vendorSrc.includes('shellCacheRecoveredTruncated += 1'), 'vendor 生产点仍在（缓存行为不变）', '')
check(vendorSrc.includes('shellCacheRecoveredTruncated,'), 'vendor 统计出口仍带该字段', '')
check(/export function resetVendorNoFullStats/u.test(vendorSrc), 'vendor 清零函数仍在源码', '')

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1