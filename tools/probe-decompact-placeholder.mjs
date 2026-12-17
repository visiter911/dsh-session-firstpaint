#!/usr/bin/env node
/**
 * probe-decompact-placeholder：decompact 后 store 释放不能被 fail-closed 当成“全是占位”。
 *
 * 运行：node tools/probe-decompact-placeholder.mjs
 */
import { isPlaceholderSeqOf } from '../lib/compact-log.js'
import { registerCompactRecord, compactWriteHint } from '../lib/compact-view.js'
import { installWriteGuard } from '../lib/write-guard.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't' + seq }] } })

// ---- 1. isPlaceholderSeqOf 的 fail-closed 只覆盖「未切换 + 前缀内」 ----
check(isPlaceholderSeqOf(undefined, 1, 5, false) === true, '1a 未切换 + 前缀内 + store 缺失 → fail-closed true', '')
check(isPlaceholderSeqOf(undefined, 5, 5, false) === false, '1b 未切换 + seq >= prefixLength → false', '')
check(isPlaceholderSeqOf(undefined, 1, 5, true) === false, '1c switched=true + store 缺失 → false（不再全占位）', '')
check(isPlaceholderSeqOf({ placeholderSeqs: new Set([1]), length: 5 }, 1, 5, false) === true, '1d 真占位仍识别', '')
check(isPlaceholderSeqOf({ placeholderSeqs: new Set([1]), length: 5 }, 2, 5, false) === false, '1e 非占位 seq false', '')
check(isPlaceholderSeqOf({ placeholderSeqs: new Set([1]), length: 5 }, 1, 1, false) === false, '1f seq >= prefixLength 不进占位', '')

// ---- 2. compactWriteHint().isPlaceholderSeq ----
registerCompactRecord({ sessionId: 's-switched', switched: true, store: undefined, prefixLength: 5, inheritedCount: 0 }, undefined)
const switchedHint = compactWriteHint('s-switched', () => undefined, () => {})
check(switchedHint?.isPlaceholderSeq(0) === false && switchedHint?.isPlaceholderSeq(4) === false && switchedHint?.isPlaceholderSeq(5) === false,
  '2a switched 后 seq 级查询一律 false（不向已释放 store 查询）', JSON.stringify([0, 4, 5].map((s) => switchedHint?.isPlaceholderSeq(s))))
registerCompactRecord({ sessionId: 's-unswitched', switched: false, store: undefined, prefixLength: 5, inheritedCount: 0 }, undefined)
const unswitchedHint = compactWriteHint('s-unswitched', () => undefined, () => {})
check(unswitchedHint?.isPlaceholderSeq(0) === true && unswitchedHint?.isPlaceholderSeq(5) === false,
  '2b 未切换 + store 缺失仍 fail-closed（前缀内 true，越界 false）', JSON.stringify([0, 5].map((s) => unswitchedHint?.isPlaceholderSeq(s))))
registerCompactRecord({ sessionId: 's-store', switched: false, store: { placeholderSeqs: new Set([0]), length: 5 }, prefixLength: 5, inheritedCount: 0 }, undefined)
const storeHint = compactWriteHint('s-store', () => undefined, () => {})
check(storeHint?.isPlaceholderSeq(0) === true && storeHint?.isPlaceholderSeq(1) === false,
  '2c 未切换有 store：真占位仍识别（fail-closed 保持）', JSON.stringify([0, 1].map((s) => storeHint?.isPlaceholderSeq(s))))

// ---- 3. 真实 installWriteGuard：decompact 后追加必须 ACCEPTED ----
function makeGuard(sessionId) {
  const persistence = new (class {
    constructor() { this.persisted = 0 }
    async persistBatch() { this.persisted += 1 }
    async materialize() {}
  })()
  const diags = []
  const stop = installWriteGuard({
    persistence, sessionsRoot: '',
    sessionOf: (id) => ({ id, log: [] }),
    diag: (line) => diags.push(String(line)),
    rangeReader: () => [],
  })
  return { persistence, diags, stop, sessionId }
}
{
  const g = makeGuard('s-after')
  registerCompactRecord({ sessionId: 's-after', switched: true, store: undefined, prefixLength: 5, inheritedCount: 0, decompact() {} }, undefined)
  let error
  try { await g.persistence.persistBatch({ id: 's-after' }, [ev(5)], true, 0) } catch (e) { error = e }
  check(error === undefined && g.persistence.persisted === 1, '3a switched/store=undefined 的 record：新追加 ACCEPTED', String(error))
  check(!g.diags.some((line) => line.includes('unrepaired-seq-5')), '3b 不再被 unrepaired-seq-5 拒写', JSON.stringify(g.diags.slice(0, 3)))
  g.stop()
}
{
  const g = makeGuard('s-unsw')
  registerCompactRecord({ sessionId: 's-unsw', switched: false, store: undefined, prefixLength: 5, inheritedCount: 0, decompact() {} }, undefined)
  let error
  try { await g.persistence.persistBatch({ id: 's-unsw' }, [ev(0)], true, 0) } catch (e) { error = e }
  check(error !== undefined, '3c 未切换 + store 缺失：前缀内事件仍 fail-closed 拒写', String(error?.message ?? error))
  g.stop()
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1