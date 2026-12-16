#!/usr/bin/env node
/**
 * probe-wg-meta：用户 P0（range-read meta 不可当「盘上不存在」）与 P2（层标记符号统一）。
 *
 * 运行：node tools/probe-wg-meta.mjs
 */
import { readFileSync } from 'node:fs'
import { installWriteGuard, writeGuardStats } from '../lib/write-guard.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const META = Symbol.for('dsh.sessionFirstpaint.rangeReadMeta')
const withMeta = (events, meta) => {
  if (meta !== undefined) Object.defineProperty(events, META, { value: meta, writable: false, configurable: true, enumerable: false })
  return events
}
const shellEvent = () => {
  const event = {
    type: 'user/message', seq: 5, time: 10,
    data: { id: 'u5', role: 'user', source: { kind: 'user' }, content: [] },
  }
  // 触发 needsRepair（SHELL_MINIMAL），但 tier 仍是弱证据档 → 才会走 probeBeyond 的
  // 「新事件 vs 真空洞」判定（用户 P0 的复现路径）。
  Object.defineProperty(event, Symbol.for('dsh.sessionFirstpaint.shellMinimal'), { value: true, enumerable: false })
  return event
}
function makePersistence() {
  return new (class {
    constructor() { this.persisted = 0; this.calls = [] }
    async persistBatch(header, events) { this.persisted += 1; this.calls.push(['persistBatch', header?.id, events.length]) }
    async materialize() {}
  })()
}

/** 构造 fake rangeReader：按 kind 返回不同 meta/异常。 */
function makeReader(kind) {
  return (_session, from, to) => {
    if (kind === 'throw') {
      const error = new Error('range-reader: SFP-RANGE-INTERNAL injected failure')
      error.reason = 'SFP-RANGE-INTERNAL injected failure'
      error.ctx = { from, to, got: 0 }
      throw error
    }
    if (kind === 'tailCorrupt') {
      const error = new Error('range-reader: SFP-RANGE-TAILCORRUPT 请求越过可读末尾且末尾帧坏')
      error.reason = 'SFP-RANGE-TAILCORRUPT 请求越过可读末尾且末尾帧坏'
      error.ctx = { from, to, got: 0 }
      throw error
    }
    if (kind === 'hole' && from >= 6) {
      return withMeta([{ type: 'turn/start', seq: 7, time: 1, data: { turn: 1 } }], {
        truncated: false, clamped: false, tailCorrupt: false, availableEnd: 8, trailingBytes: 0, requestedTo: to, got: 1,
      })
    }
    if (kind === 'truncated') {
      return withMeta([], { truncated: true, clamped: true, tailCorrupt: false, availableEnd: 5, trailingBytes: 16, requestedTo: to, got: 0 })
    }
    if (kind === 'plain') return []
    // normal：完整索引 + 越过磁盘末尾（clamped 但未 truncated）→ 可信 beyond-tail
    return withMeta([], { truncated: false, clamped: true, tailCorrupt: false, availableEnd: 5, trailingBytes: 0, requestedTo: to, got: 0 })
  }
}
async function runCase(kind) {
  const p = makePersistence()
  const diags = []
  const stop = installWriteGuard({
    persistence: p, sessionsRoot: '',
    sessionOf: (id) => ({ id, log: [] }),
    diag: (line) => diags.push(String(line)),
    rangeReader: makeReader(kind),
  })
  let error
  let result
  try { result = await p.persistBatch({ id: 's-meta' }, [shellEvent()], true, 0) } catch (e) { error = e }
  const stats = writeGuardStats() ?? {}
  stop()
  return { result, error, diags, stats, p }
}

// ---- P0-1：正常 beyond-tail（完整索引 + clamped）仍允许新事件 ----
{
  const r = await runCase('normal')
  check(r.error === undefined && r.p.persisted === 1, 'P0-1 正常 beyond-tail 仍放行新事件', String(r.error))
  check(r.diags.some((l) => l.includes('SFP-WRITE-NEW-EVENT-ALLOWED')), 'P0-1 有 NEW-EVENT-ALLOWED 收据', '')
  check((r.stats.newEventsNotOnDisk ?? 0) >= 1 && (r.stats.newEventProbeUntrusted ?? 0) === 0, 'P0-1 计数：newEventsNotOnDisk>0 / untrusted=0', JSON.stringify({ newEvents: r.stats.newEventsNotOnDisk, untrusted: r.stats.newEventProbeUntrusted }))
}
// ---- P0-2：truncated + clamped 不得判 beyond-tail → 拒写 ----
{
  const r = await runCase('truncated')
  check(r.error !== undefined, 'P0-2 truncated+clamped → 拒写', r.error === undefined ? 'RESOLVED' : '')
  check(r.diags.some((l) => l.includes('SFP-WRITE-PROBE-UNTRUSTED')), 'P0-2 有 SFP-WRITE-PROBE-UNTRUSTED 唯一码', '')
  check(!r.diags.some((l) => l.includes('SFP-WRITE-NEW-EVENT-ALLOWED')), 'P0-2 不得出现 NEW-EVENT-ALLOWED', '')
  check((r.stats.newEventProbeUntrusted ?? 0) >= 1 && r.p.persisted === 0, 'P0-2 计数与未写盘', JSON.stringify({ untrusted: r.stats.newEventProbeUntrusted, persisted: r.p.persisted }))
}
// ---- P0-3：读失败不得判 beyond-tail ----
{
  const r = await runCase('throw')
  check(r.error !== undefined && r.p.persisted === 0, 'P0-3 读失败 → 拒写', String(r.error))
  check(r.diags.some((l) => l.includes('SFP-WRITE-PROBE-UNTRUSTED')), 'P0-3 有 untrusted 码', '')
}
// ---- P0-4：尾部坏帧（TAILCORRUPT）不得判 beyond-tail ----
{
  const r = await runCase('tailCorrupt')
  check(r.error !== undefined && r.p.persisted === 0, 'P0-4 tailCorrupt → 拒写', String(r.error))
  check(r.diags.some((l) => l.includes('SFP-WRITE-PROBE-UNTRUSTED')), 'P0-4 有 untrusted 码', '')
}
// ---- P0-5：真空洞（盘上 seq 之后确有事件）必须失败，不能当新事件 ----
{
  const r = await runCase('hole')
  check(r.error !== undefined && r.p.persisted === 0, 'P0-5 真空洞 → 拒写', String(r.error))
  check(!r.diags.some((l) => l.includes('SFP-WRITE-NEW-EVENT-ALLOWED')), 'P0-5 不得 NEW-EVENT-ALLOWED', '')
}
// ---- P0-6：meta 缺失（旧 reader/夹具）保持原有 beyond-tail 语义（向后兼容） ----
{
  const r = await runCase('plain')
  check(r.error === undefined && r.p.persisted === 1, 'P0-6 无 meta 的 [] 仍按 beyond-tail（兼容）', String(r.error))
}

// ==================== P2：层标记符号统一 ====================
const wgSrc = readFileSync(new URL('../lib/write-guard.js', import.meta.url), 'utf8')
const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const CANON = 'dsh.sessionFirstpaint.writeGuardLayer'
const LEGACY = 'dsh.sessionFirstpaint.writeGuard.layer'
check(wgSrc.includes(`Symbol.for('${CANON}')`) && idxSrc.includes(`Symbol.for('${CANON}')`), 'P2-1 两侧 canonical 符号一致', '')
check(wgSrc.includes(`Symbol.for('${LEGACY}')`) && idxSrc.includes(`Symbol.for('${LEGACY}')`), 'P2-2 两侧都能读 legacy 符号（新旧兼容）', '')

// 真实 write-guard 安装：包装函数必须带 canonical {inner} + legacy true。
{
  const p = makePersistence()
  const stop = installWriteGuard({ persistence: p, sessionsRoot: '', sessionOf: () => undefined, diag: () => {} })
  const proto = Object.getPrototypeOf(p)
  const wrapper = proto.persistBatch
  const canonical = wrapper?.[Symbol.for(CANON)]
  const legacy = wrapper?.[Symbol.for(LEGACY)]
  check(canonical !== null && typeof canonical === 'object' && typeof canonical.inner === 'function', 'P2-3 新 write-guard 层写 canonical {inner}', JSON.stringify({ hasInner: typeof canonical?.inner }))
  check(legacy === true, 'P2-4 同时写 legacy boolean（旧读者兼容）', String(legacy))
  stop()
}

// 提取 index 的真实 layerChainContains，按当前符号运行（apply-before-dispose 模拟）。
function extractIndexLayerChain() {
  const start = idxSrc.indexOf('function layerChainContains(')
  if (start < 0) throw new Error('layerChainContains not found in index.js')
  let i = idxSrc.indexOf('{', start)
  let depth = 0
  let end = -1
  for (; i < idxSrc.length; i += 1) {
    if (idxSrc[i] === '{') depth += 1
    else if (idxSrc[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break } }
  }
  if (end < 0) throw new Error('layerChainContains brace mismatch')
  const fnSrc = idxSrc.slice(start, end)
  return new Function('LAYER', 'LEGACY_LAYER', fnSrc + '\nreturn layerChainContains')(Symbol.for(CANON), Symbol.for(LEGACY))
}
const layerChainContains = extractIndexLayerChain()
const mark = (fn, inner) => {
  Object.defineProperty(fn, Symbol.for(CANON), { value: { id: ++mark.seq, inner, installedAt: Date.now() }, configurable: true })
  return fn
}
mark.seq = 0

// 链条：newInner → oldOuter → host
{
  const host = function hostPersist() {}
  const oldOuter = mark(function oldOuterPersist() {}, host)
  const newInner = mark(function newInnerPersist() {}, oldOuter)
  const proto = { persistBatch: newInner }
  check(layerChainContains(proto.persistBatch, oldOuter) === true, 'P2-5 旧外层在新内层链条里（不再 DETACH-LOST）', '')
  check(layerChainContains(proto.persistBatch, host) === true, 'P2-5b 链尾仍可达', '')
  // 旧外层 dispose 的判定：被埋 → 不回写（proto 保持新内层）
  const buried = layerChainContains(proto.persistBatch, oldOuter)
  if (!buried) proto.persistBatch = oldOuter
  check(buried === true && proto.persistBatch === newInner, 'P2-6 apply-before-dispose：旧层判 buried、不覆盖新层', '')
}
// 正常卸载：原型当前值就是本层 → 走还原分支
{
  const host = function hostPersist() {}
  const only = mark(function onlyPersist() {}, host)
  const proto = { persistBatch: only }
  const inChain = layerChainContains(proto.persistBatch, only)
  if (inChain) proto.persistBatch = host
  check(inChain === true && proto.persistBatch === host, 'P2-7 正常卸载还原到内层', '')
}
// legacy 旧内层（boolean 标记）+ 新外层：首跳必须可达
{
  const host = function hostPersist() {}
  const legacyInner = function legacyInnerPersist() {}
  Object.defineProperty(legacyInner, Symbol.for(LEGACY), { value: true, configurable: true })
  const newOuter = mark(function newOuterPersist() {}, legacyInner)
  check(layerChainContains(newOuter, legacyInner) === true, 'P2-8 新外层可识别 legacy 旧内层', '')
}
// 掉链仍可识别（链条里找不到目标）
{
  const unrelated = function unrelated() {}
  const newOuter = mark(function newOuterPersist() {}, function hostPersist() {})
  check(layerChainContains(newOuter, unrelated) === false, 'P2-9 真掉链仍判 false（不误报 buried）', '')
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1