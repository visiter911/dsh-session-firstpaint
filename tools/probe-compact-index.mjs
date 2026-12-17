#!/usr/bin/env node
/**
 * probe-compact-index：CompactLog 索引校验 / decompact hint 返回值 / write-guard 失败处理。
 *
 * 运行：node tools/probe-compact-index.mjs
 */
import { CompactLog } from '../lib/compact-log.js'
import { registerCompactRecord, compactWriteHint, catchSuppressedStats } from '../lib/compact-view.js'
import { installWriteGuard, writeGuardStats } from '../lib/write-guard.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })
const log = CompactLog.fromEvents([ev(0), ev(1), ev(2)])

// ---- 1. 四个索引访问器统一 safe non-negative integer 校验 ----
const INVALID = [1.5, -1, '1', Number.NaN, Number.POSITIVE_INFINITY]
for (const method of ['typeAt', 'timeAt', 'surfaceOpAt', 'isIgnorableAt']) {
  const misses = []
  for (const value of INVALID) {
    let error
    try { log[method](value) } catch (e) { error = e }
    if (!(error instanceof RangeError)) misses.push(`${String(value)}:${error === undefined ? 'no-throw' : String(error?.name)}`)
  }
  check(misses.length === 0, '1 ' + method + ' 对非法下标抛 RangeError', misses.join(','))
}
check(log.timeAt(1) === 1001 && log.typeAt(1) === 'user/message', '1e 合法下标仍正常返回', JSON.stringify({ time: log.timeAt(1), type: log.typeAt(1) }))

// ---- 2. compactWriteHint().decompact 区分 不存在/返回 false/抛错/成功 ----
{
  registerCompactRecord({ sessionId: 's-none', inheritedCount: 0 }, undefined)
  const before = catchSuppressedStats().codes['compactview.decompact-missing'] ?? 0
  const hint = compactWriteHint('s-none', () => undefined, () => {})
  const ok = hint?.decompact()
  const after = catchSuppressedStats().codes['compactview.decompact-missing'] ?? 0
  check(ok === false && after === before + 1, '2a 无 decompact 方法 → false + 计数（不再假阳性 true）', JSON.stringify({ ok, before, after }))
}
{
  registerCompactRecord({ sessionId: 's-false', inheritedCount: 0, decompact() { return false } }, undefined)
  const before = catchSuppressedStats().codes['compactview.decompact-refused'] ?? 0
  const ok = compactWriteHint('s-false', () => undefined)?.decompact()
  const after = catchSuppressedStats().codes['compactview.decompact-refused'] ?? 0
  check(ok === false && after === before + 1, '2b decompact 返回 false → false + 计数', JSON.stringify({ ok }))
}
{
  registerCompactRecord({ sessionId: 's-throw', inheritedCount: 0, decompact() { throw new Error('boom') } }, undefined)
  const before = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  const ok = compactWriteHint('s-throw', () => undefined)?.decompact()
  const after = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  check(ok === false && after === before + 1, '2c decompact 抛错 → false + 计数', JSON.stringify({ ok }))
}
{
  registerCompactRecord({ sessionId: 's-ok', inheritedCount: 0, decompact() {} }, undefined)
  check(compactWriteHint('s-ok', () => undefined)?.decompact() === true, '2d decompact 成功 → true', '')
}

// ---- 3. write-guard：full 模式 decompact false → fail-closed 拒写，不静默继续 ----
class FakePersistence {
  constructor() { this.materialized = 0 }
  async persistBatch() {}
  async materialize() { this.materialized += 1 }
}
function runGuard(decompactImpl) {
  const persistence = new FakePersistence()
  const diags = []
  const stop = installWriteGuard({
    persistence, sessionsRoot: '',
    sessionOf: (id) => ({ id, log: [] }),
    diag: (line) => diags.push(String(line)),
    rangeReader: () => [],
  })
  registerCompactRecord({
    sessionId: 's-guard', inheritedCount: 0, prefixLength: 1,
    store: { typeAt: () => 'user/message' },
    decompact: decompactImpl,
  }, undefined)
  return { persistence, diags, stop }
}
{
  const { persistence, diags, stop } = runGuard(() => false)
  let error
  try { await persistence.materialize({ id: 's-guard' }, 0, [ev(0)]) } catch (e) { error = e }
  const stats = writeGuardStats() ?? {}
  check(error !== undefined && String(error?.code) === 'SFP-WRITEGUARD-REFUSE' && error?.refuseReason === 'decompact-failed',
    '3a full 模式 decompact 失败 → 明确拒写（SFP-WRITEGUARD-REFUSE/decompact-failed）', JSON.stringify({ code: error?.code, reason: error?.refuseReason }))
  check((stats.writeDecompactFailures ?? 0) >= 1, '3b writeDecompactFailures 计数可见', JSON.stringify(stats.writeDecompactFailures))
  check(diags.some((line) => line.includes('SFP-WRITEGUARD-DECOMPACT-FAILED')), '3c 有唯一可诊断码', JSON.stringify(diags.slice(0, 3)))
  stop()
}
{
  const { persistence, stop } = runGuard(() => {})
  let error
  try { await persistence.materialize({ id: 's-guard-ok' }, 0, [ev(0)]) } catch (e) { error = e }
  check(error === undefined && persistence.materialized === 1, '3d decompact 成功时正常路径不受影响', String(error))
  stop()
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1