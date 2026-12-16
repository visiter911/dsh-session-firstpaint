#!/usr/bin/env node
/**
 * probe-hang-query（任务 B）：readSurface 的 surface 稀疏化回归。
 *
 * 断言（不依赖 DSH 进程/真实盘）：
 *  1. 相同 surface 节点数、不同前缀长度 → rangeRead/materialize 调用次数**不变**；
 *  2. 稀疏路径物化的条数 ≤ surface 节点数 × (SURFACE_READ_MAX_GAP+1)，不随 prefix 线性；
 *  3. 稀疏结果与「全前缀 baseline 物化」逐条深度相等；
 *  4. 物化失败 / 宿主拒绝折面 / 物化出壳 → 显式失败（由 readSurface 回退并计数），不静默；
 *  5. fold 注入（宿主 foldSurface）与项目 fold（surfaceNodeSeqs）两条路径都可用。
 *
 * 运行：node tools/probe-hang-query.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { surfaceSparseReads, readSurfaceSparseStats } from '../lib/query-fast.js'
import { markSkeleton } from '../lib/slim-events.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}

/** 造一个 data shell fixture：events 是壳信封（带 surfaceOp），materializeRange 返回真身并计数。 */
function makeFixture({ total, surfaceSeqs, kind }) {
  const surfaceSet = new Set(surfaceSeqs)
  const shells = new Array(total)
  for (let seq = 0; seq < total; seq += 1) {
    shells[seq] = { type: 'step/start', seq, time: 1, ...(surfaceSet.has(seq) ? { surfaceOp: 'append' } : {}) }
  }
  const stats = { calls: 0, decoded: 0 }
  const realAt = (seq) => ({
    type: 'assistant/message', seq, time: 1,
    data: { message: { id: 'm-' + kind + '-' + seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: kind + '-' + seq }] } },
  })
  const materializeRange = (from, to) => {
    stats.calls += 1
    const events = new Array(to - from)
    for (let seq = from; seq < to; seq += 1) {
      stats.decoded += 1
      events[seq - from] = realAt(seq)
    }
    return { ok: true, events }
  }
  return { shells, materializeRange, stats, surfaceSeqs, total, realAt }
}

const clone = (value) => JSON.parse(JSON.stringify(value))

// ---- 1) window fixture：前缀 10k vs 100k，surface 节点数相同（400），间隔 60 ----
// 两种前缀长度、**相同 surface 节点数**；间隔 60/240 都 > SURFACE_READ_MAX_GAP(32) → 各自单点读。
const surfaceSmall = Array.from({ length: 400 }, (_, i) => i * 60)
const surfaceLarge = Array.from({ length: 400 }, (_, i) => i * 240)
const small = makeFixture({ total: 25000, surfaceSeqs: surfaceSmall, kind: 'w' })
const large = makeFixture({ total: 100000, surfaceSeqs: surfaceLarge, kind: 'w' })
const sparseSmall = await surfaceSparseReads(small.shells, small.total, small.materializeRange)
const sparseLarge = await surfaceSparseReads(large.shells, large.total, large.materializeRange)
check(sparseSmall.ok === true, 'window 10k 稀疏成功', sparseSmall.reason)
check(sparseLarge.ok === true, 'window 100k 稀疏成功', sparseLarge.reason)
check(sparseSmall.calls === sparseLarge.calls && sparseSmall.calls === 400, 'rangeRead 次数与 prefix 无关', JSON.stringify({ small: sparseSmall.calls, large: sparseLarge.calls }))
check(sparseLarge.calls < large.total / 100, 'rangeRead 次数远小于前缀（非线性）', sparseLarge.calls + '/' + large.total)
check(small.stats.decoded === 400 && large.stats.decoded === 400, '物化条数 = surface 条数（单点读，不夹带前缀）', JSON.stringify({ small: small.stats.decoded, large: large.stats.decoded }))

// ---- 2) 与 baseline 深度相等：baseline 走一次全前缀物化，取 surface seqs ----
const baseline = makeFixture({ total: large.total, surfaceSeqs: surfaceLarge, kind: 'w' })
const baselineBulk = baseline.materializeRange(0, baseline.total)
let equal = true
let firstMismatch = ''
for (const seq of sparseLarge.surfaceSeqs) {
  try { assert.deepStrictEqual(clone(sparseLarge.realBySeq.get(seq)), clone(baselineBulk.events[seq])) }
  catch (error) { equal = false; if (firstMismatch === '') firstMismatch = 'seq=' + seq + ' ' + String(error).slice(0, 120); break }
}
check(equal && sparseLarge.realBySeq.size === surfaceLarge.length, '稀疏结果与全前缀 baseline 深度相等', firstMismatch)
check(sparseLarge.realBySeq.size === surfaceLarge.length, 'surface seqs 全覆盖', sparseLarge.realBySeq.size + '/' + surfaceLarge.length)

// ---- 3) packed fixture：相邻簇（每簇 10 条连续，簇间 500），总长 50k ----
const clusters = []
for (let c = 0; c < 20; c += 1) for (let k = 0; k < 10; k += 1) clusters.push(c * 500 + k)
const packed = makeFixture({ total: 50000, surfaceSeqs: clusters, kind: 'p' })
const sparsePacked = await surfaceSparseReads(packed.shells, packed.total, packed.materializeRange)
check(sparsePacked.ok === true, 'packed 簇稀疏成功', sparsePacked.reason)
check(sparsePacked.calls === 20, '每簇合并成 1 段（20 次 rangeRead）', sparsePacked.calls)
check(packed.stats.decoded <= clusters.length * 33, '物化条数 ≤ surface×(gap+1)', packed.stats.decoded + ' vs ' + (clusters.length * 33))
check(sparsePacked.realBySeq.size === clusters.length, 'packed surface 全覆盖', sparsePacked.realBySeq.size + '/' + clusters.length)

// ---- 4) fold 注入：宿主 foldSurface 路径 / 项目 surfaceNodeSeqs 路径 ----
const foldHost = await surfaceSparseReads(small.shells, small.total, small.materializeRange, {
  foldSurface: () => ({ nodes: surfaceSmall.slice() }),
})
check(foldHost.ok === true && foldHost.path === 'fold-surface', 'fold 注入（宿主 foldSurface）', JSON.stringify({ ok: foldHost.ok, path: foldHost.path }))
const foldProject = await surfaceSparseReads(packed.shells, packed.total, packed.materializeRange, {
  foldSurface: () => { throw new Error('host-fold-unavailable') },
})
check(foldProject.ok === true && foldProject.path === 'project-fold', 'fold 回落项目 surfaceNodeSeqs', JSON.stringify({ ok: foldProject.ok, path: foldProject.path }))

// ---- 5) 失败必须显式（readSurface 外层据此回退并计数） ----
const broken = makeFixture({ total: 1000, surfaceSeqs: [10, 20], kind: 'x' })
const failMat = await surfaceSparseReads(broken.shells, broken.total, () => ({ ok: false, events: [], reason: 'range-throw' }))
check(failMat.ok === false && String(failMat.reason).startsWith('materialize-fail'), '物化失败 → ok:false', failMat.reason)
const shellOut = makeFixture({ total: 1000, surfaceSeqs: [10, 20], kind: 'x' })
const shellMat = await surfaceSparseReads(shellOut.shells, shellOut.total, (from, to) => {
  const { events } = shellOut.materializeRange(from, to)
  markSkeleton(events[0])
  return { ok: true, events }
})
check(shellMat.ok === false && String(shellMat.reason).startsWith('materialize-shell'), '物化出壳 → ok:false（不静默交付）', shellMat.reason)

// ---- 6) 接线静态断言：readSurfaceReal 必须调 sparse，全前缀物化只留在回退闭包 ----
const src = readFileSync(new URL('../lib/query-fast.js', import.meta.url), 'utf8')
check(src.includes('await surfaceSparseReads(loaded.events, total'), '接线：readSurfaceReal 调 surfaceSparseReads', '')
const fnStart = src.indexOf('async function readSurfaceReal(')
const fnEnd = src.indexOf('Object.defineProperty(surfaceProto', fnStart)
const fnSrc = fnStart < 0 ? '' : src.slice(fnStart, fnEnd > 0 ? fnEnd : fnStart + 12000)
const zeroCount = (fnSrc.match(/from: 0, to: total/g) ?? []).length
check(zeroCount === 1, 'readSurfaceReal 内全前缀物化只剩回退闭包 1 处', 'count=' + zeroCount)

// ---- 6) 计数导出（module 级）与未改动路径说明 ----
const statsSnapshot = readSurfaceSparseStats()
check(typeof statsSnapshot.sparseCalls === 'number' && typeof statsSnapshot.fallbackFull === 'number', 'readSurfaceSparseStats 可读', JSON.stringify(statsSnapshot))
console.log('INFO 未改动：readSession/export（显式全文读取，需完整数组）、filterEvents（全量文本抽取）仍走全前缀物化——见报告剩余风险。')

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1