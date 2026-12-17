#!/usr/bin/env node
/**
 * probe-compact-windowview：core-shell 未完成任务的永久回归（惰性缓存/键集、前缀惰性循环、
 * 出口 detach、原型补丁还原登记、ensureColumnsFresh 长短输入、compactSnapshot keep 校验、
 * decompact 有损壳/真数组兜底与失败可见）。
 *
 * rc3 对拍（真实宿主）由 tools/probe-compact-parity.mjs 覆盖；本探针是无宿主依赖的快检。
 *
 * 运行：node tools/probe-compact-windowview.mjs
 */
import { readFileSync } from 'node:fs'
import { registerCompactRecord, compactWriteHint, catchSuppressedStats } from '../lib/compact-view.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const src = readFileSync(new URL('../lib/windowed-log.js', import.meta.url), 'utf8')

// ---- 1/2. 惰性包装：缓存/对象同一性、键集与真身一致 ----
check(/function resolveReal\(failuresIn\)/u.test(src) && /realCache = materializeNow\(failuresIn\)/u.test(src), '1a 惰性事件有共享物化缓存 resolveReal', '')
check(/materialize\(failuresIn\) \{\n\s+return resolveReal\(failuresIn\)/u.test(src), '1b meta.materialize 复用同一缓存（对象同一性）', '')
check(/has\(target, key\) \{[\s\S]{0,200}Reflect\.has\(resolveReal\(\), key\)/u.test(src), '2a proxy has 以真身为准（sourceEventSeqs 键集一致）', '')
check(/sourceEventSeqs: \{\n\s+configurable: true,\n\s+enumerable: false/u.test(src), '2b sourceEventSeqs 初始非枚举（无该键时不暴露）', '')
check(/ownKeys\(target\) \{[\s\S]{0,160}Reflect\.ownKeys\(real\)/u.test(src), '2c ownKeys 返回真身键序', '')

// ---- 4. compactSnapshot keep 全部真身校验 + 前缀惰性循环 ----
check(/keptEvent !== undefined && isGenuineEvent\(keptEvent, record\)/u.test(src), '4a keep 条目（含 seq<prefixLength）统一过 isGenuineEvent', '')
check(/if \(compactColumns !== undefined && prefixLength > 0\)/u.test(src), '4b compactSnapshot 有独立前缀惰性循环', '')
check(/overrides\.set\(seq, lazyPrefix\)[\s\S]{0,120}compactLazyBuilt/u.test(src), '4c 前缀惰性包装计入 compactLazyBuilt', '')

// ---- 5. decompact 有损壳/真数组兜底 ----
check(/if \(!isGenuineEvent\(event, record\)\)[\s\S]{0,600}compactRealEventOf\(record, seq, \[\]\)/u.test(src), '5a decompact 对非真身先取真身兜底', '')
check(/decompactUnavailable/u.test(src), '5b decompact 取不到真身计数 decompactUnavailable', '')

// ---- 6. ensureColumnsFresh short-input 条件/文案 ----
check(/if \(cursor >= prefix\) \{ skip\('long-input'\); return \}/u.test(src), '6a 超长输入 reason=long-input', '')
check(/if \(cursor !== prefix \|\| events\[0\]\?\.seq !== 0\) \{ skip\('short-input'\); return \}/u.test(src), '6b 短读/未对齐 reason=short-input', '')

// ---- 出口：惰性包装不被 detach 克隆（否则标记丢失）+ 原型补丁还原登记 ----
check(/if \(event\[COMPACT_LAZY_EVENT\] !== undefined\) return event/u.test(src), '7a detachAt 原样返回惰性包装', '')
check(/patchedProtos\.delete\(patchedProto\)/u.test(src), '7b 原型补丁还原后从 patchedProtos 注销（否则重装失效）', '')

// ---- 运行时：decompact 失败可见（码+计数+false），成功 true ----
{
  const diags = []
  registerCompactRecord({ sessionId: 's-wv-fail', inheritedCount: 0, decompact() { throw new Error('boom') } }, undefined)
  const hint = compactWriteHint('s-wv-fail', () => undefined, (line) => diags.push(String(line)))
  const before = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  const ok = hint?.decompact()
  const after = catchSuppressedStats().codes['compactview.decompact'] ?? 0
  check(ok === false && after === before + 1 && diags.some((line) => line.includes('compactview.decompact')), '8a decompact 失败返回 false + 计数 + 码', JSON.stringify({ ok, before, after }))
  registerCompactRecord({ sessionId: 's-wv-ok', inheritedCount: 0, decompact() {} }, undefined)
  check(compactWriteHint('s-wv-ok', () => undefined)?.decompact() === true, '8b decompact 成功返回 true', '')
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1