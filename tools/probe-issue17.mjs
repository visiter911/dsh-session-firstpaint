#!/usr/bin/env node
/**
 * tools/probe-issue17.mjs —— issue #17（写盘超时重试 → 重复 seq）的永久回归探针
 * ============================================================================
 *
 * 背景（GitHub issue #17）：看门狗 5 s 超时只让上层返回错误，底层 originalPersistBatch
 * 仍会跑完并可能已经提交；宿主随后重试同一批（同 seq）。修复在
 * lib/write-guard.js 的 runOnWriteChain / reconcileLateCommit：
 *   - 超时记下该批 seq 范围（late-commit suspicion）；
 *   - 重试时用一次连续尾区间读确认「是否已提交」：
 *     已提交且逐条相等 → 跳过写盘并返回成功；没提交 → 正常写；
 *     内容不同 / 只提交一部分 / 读不出来 / 索引不可信 → fail-closed 拒写。
 *
 * 本探针不连真机、不读写 ~/.dsh：用假 persistence + 内存盘 + 可编排的 rangeReader
 * （可返回 undefined / [] / 截断 meta / 冲突 / 部分），真实触发 5 s 看门狗。
 *
 * 覆盖：
 *   A 已提交 → 跳过（不重复追加、返回成功）
 *   B 未提交（读成功且为空）→ 正常写一次
 *   C 读失败（undefined）→ unverified 拒写，且不清嫌疑（再读成功时仍会跳过）
 *   D 索引截断（truncated && clamped，空数组）→ unverified（不得判 beyond-tail）
 *   E 末尾坏帧（tailCorrupt）→ unverified
 *   F 内容冲突 → RETRY-CONFLICT 拒写（不覆盖）
 *   G 只提交一部分 → RETRY-PARTIAL 拒写
 *   H 正常写（无嫌疑）→ 不触发幂等读点
 *
 * 运行：node tools/probe-issue17.mjs
 *   七个超时场景并行（共享 5 s 看门狗），总耗时约 7 s；exit 0 = 全绿。
 *   tools/ 被 .gitignore 忽略，这是本地永久探针。
 */

import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = new URL('.', import.meta.url)
const wg = await import(new URL('../lib/write-guard.js', here).href)
const { RANGE_READ_META } = await import(new URL('../lib/range-reader.js', here).href)

const T0 = 1_760_000_000_000
const WATCHDOG_MS = 5000
const SLOW_MS = 5200
const SETTLE_MS = 700

let pass = 0
let fail = 0
const rows = []
const diagLines = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) }
  else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- 假宿主：可编排「第一次慢 5.2 s 后成功 / 失败」 ----------
const files = new Map()
const slowPlan = new Map()
class FakePersistence {
  constructor() { this.coldLogMemo = new Map() }
  async persistBatch(header, events, isMaterialized, inheritedEventCount) {
    const id = header.id
    const plan = slowPlan.get(id)
    if (plan !== undefined && plan.once === true) {
      plan.once = false
      await sleep(plan.delayMs)
      if (plan.mode === 'slow-fail') throw new Error('probe: fake slow failure')
    }
    appendTo(id, events)
  }
  async materialize(meta, inheritedEventCount, events) {
    files.set(meta.id, events.map((e) => JSON.parse(JSON.stringify(e))))
  }
}
function appendTo(id, events) {
  const file = files.get(id) ?? []
  for (const event of events) file.push(JSON.parse(JSON.stringify(event)))
  files.set(id, file)
}
function makeMeta(fields) {
  return {
    truncated: fields.truncated === true,
    clamped: fields.clamped === true,
    tailCorrupt: fields.tailCorrupt === true,
    availableEnd: fields.availableEnd ?? -1,
    trailingBytes: fields.trailingBytes ?? 0,
    requestedTo: fields.requestedTo ?? -1,
    got: fields.got ?? 0,
  }
}
function withMeta(events, fields) {
  events[RANGE_READ_META] = makeMeta({ ...fields, got: events.length })
  return events
}
/** 每个会话的读编排：按调用顺序消费；用完后回落到「读内存盘」。 */
const readPlans = new Map()
let rangeReads = 0
const rangeReader = (session, from, to) => {
  rangeReads += 1
  const plan = readPlans.get(session.id)
  if (plan !== undefined && plan.length > 0) {
    const step = plan.shift()
    if (step.kind === 'undefined') return undefined
    if (step.kind === 'empty') return withMeta([], step.meta ?? { truncated: false, clamped: true, availableEnd: from })
    if (step.kind === 'empty-truncated') return withMeta([], { truncated: true, clamped: true, trailingBytes: 32 })
    if (step.kind === 'empty-tailcorrupt') return withMeta([], { truncated: true, clamped: true, tailCorrupt: true, trailingBytes: 64 })
    if (step.kind === 'events') return withMeta(step.events, step.meta ?? { clamped: false })
    if (step.kind === 'partial') return withMeta(step.events.slice(0, step.take), { clamped: false })
  }
  const file = files.get(session.id) ?? []
  const out = []
  for (let seq = from; seq < to; seq += 1) {
    const hit = file.find((event) => event.seq === seq)
    if (hit === undefined) return undefined
    out.push(hit)
  }
  return withMeta(out, { clamped: false })
}

const root = mkdtempSync(join(tmpdir(), 'fp-i17-probe-'))
const persistence = new FakePersistence()
const dispose = wg.installWriteGuard({
  persistence,
  sessionsRoot: root,
  sessionOf: () => undefined,
  diag: (line) => diagLines.push(String(line)),
  rangeReader,
})

const headerOf = (id) => ({ id, cwd: 'G:/x', version: 4, createdAt: T0 })
function batchOf(id, first, count, mutate) {
  const out = []
  for (let i = 0; i < count; i += 1) {
    const seq = first + i
    out.push({ type: 'user/message', seq, time: T0 + seq, surfaceOp: 'append',
      data: { id: 'u-' + seq, content: [{ type: 'text', text: 'hello ' + seq }], source: { kind: 'user' } } })
  }
  if (typeof mutate === 'function') mutate(out)
  return out
}
const seqsOf = (id) => (files.get(id) ?? []).map((event) => event.seq)
const contiguous = (arr) => arr.every((seq, i) => i === 0 || seq === arr[i - 1] + 1)
const unique = (arr) => new Set(arr).size === arr.length
const stats = () => wg.writeGuardStats()

/** 让该会话的首写超时（底层 5.2 s 后成功提交），返回首写的错误码。 */
async function timeOutOnce(id, committed) {
  files.set(id, batchOf(id, 0, 88))
  slowPlan.set(id, { mode: 'slow-commit', delayMs: SLOW_MS, once: true })
  let code
  try { await persistence.persistBatch(headerOf(id), committed, true, 0) } catch (error) { code = error?.code }
  await sleep(SETTLE_MS)
  return code
}
async function attempt(id, events) {
  try {
    const value = await persistence.persistBatch(headerOf(id), events, true, 0)
    return { ok: true, value }
  } catch (error) {
    return { ok: false, code: error?.code }
  }
}

const scenarios = []

// ---- A 已提交 → 跳过 ----
scenarios.push((async () => {
  const id = 'probe-committed'
  const events = batchOf(id, 88, 4)
  const first = await timeOutOnce(id, events)
  check('A1 首写确实超时', first === 'SFP-WRITEGUARD-CHAIN-TIMEOUT', String(first))
  check('A2 超时后底层已提交（盘上 88..91）', JSON.stringify(seqsOf(id).slice(88)) === '[88,89,90,91]', JSON.stringify(seqsOf(id).slice(88)))
  wg.resetWriteChain(id)
  const result = await attempt(id, events)
  check('A3 已提交 → 重试返回成功（宿主可前进 cursor）', result.ok === true, JSON.stringify(result))
  check('A4 已提交 → 没有重复追加', unique(seqsOf(id)) && seqsOf(id).length === 92, JSON.stringify(seqsOf(id).slice(88)))
  check('A5 有 RETRY-COMMITTED 收据', diagLines.some((l) => l.includes('SFP-WRITEGUARD-RETRY-COMMITTED') && l.includes(id)))
})())

// ---- B 未提交（读成功且为空）→ 正常写 ----
scenarios.push((async () => {
  const id = 'probe-not-committed'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  files.set(id, batchOf(id, 0, 88))   // 盘退回「未提交」形态
  readPlans.set(id, [{ kind: 'empty', meta: { truncated: false, clamped: true, availableEnd: 88 } }])
  wg.resetWriteChain(id)
  const result = await attempt(id, events)
  check('B1 空数组（读成功）→ 判 not-committed、正常写一次', result.ok === true && JSON.stringify(seqsOf(id).slice(88)) === '[88,89,90,91]', JSON.stringify(result) + ' ' + JSON.stringify(seqsOf(id).slice(88)))
  check('B2 计 writeRetryNotCommitted', stats().writeRetryNotCommitted >= 1, String(stats().writeRetryNotCommitted))
})())

// ---- C 读失败（undefined）→ unverified，且不清嫌疑 ----
scenarios.push((async () => {
  const id = 'probe-undefined'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  wg.resetWriteChain(id)
  readPlans.set(id, [{ kind: 'undefined' }])
  const firstRetry = await attempt(id, events)
  check('C1 undefined → SFP-WRITEGUARD-RETRY-UNVERIFIED 拒写', firstRetry.ok === false && firstRetry.code === 'SFP-WRITEGUARD-RETRY-UNVERIFIED', JSON.stringify(firstRetry))
  check('C2 拒写后盘上仍只有一份 88..91', JSON.stringify(seqsOf(id).slice(88)) === '[88,89,90,91]', JSON.stringify(seqsOf(id).slice(88)))
  const secondRetry = await attempt(id, events)
  check('C3 读失败不清嫌疑：下一次读成功仍判已提交并跳过', secondRetry.ok === true && unique(seqsOf(id)) && seqsOf(id).length === 92, JSON.stringify(secondRetry) + ' ' + JSON.stringify(seqsOf(id).slice(88)))
})())

// ---- D 索引截断（truncated && clamped，空数组）→ unverified ----
scenarios.push((async () => {
  const id = 'probe-truncated'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  wg.resetWriteChain(id)
  readPlans.set(id, [{ kind: 'empty-truncated' }, { kind: 'empty-truncated' }])
  const firstRetry = await attempt(id, events)
  check('D1 truncated&&clamped + 空数组 → UNVERIFIED（不得判 beyond-tail）', firstRetry.ok === false && firstRetry.code === 'SFP-WRITEGUARD-RETRY-UNVERIFIED', JSON.stringify(firstRetry))
  check('D2 没有重复追加', unique(seqsOf(id)) && seqsOf(id).length === 92, JSON.stringify(seqsOf(id).slice(88)))
  const secondRetry = await attempt(id, events)
  check('D3 嫌疑保留（下一次仍 UNVERIFIED，不写）', secondRetry.ok === false && seqsOf(id).length === 92, JSON.stringify(secondRetry))
})())

// ---- E 末尾坏帧（tailCorrupt）→ unverified ----
scenarios.push((async () => {
  const id = 'probe-tailcorrupt'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  wg.resetWriteChain(id)
  readPlans.set(id, [{ kind: 'empty-tailcorrupt' }])
  const retry = await attempt(id, events)
  check('E1 tailCorrupt → UNVERIFIED 拒写', retry.ok === false && retry.code === 'SFP-WRITEGUARD-RETRY-UNVERIFIED', JSON.stringify(retry))
  check('E2 没有重复追加', unique(seqsOf(id)) && seqsOf(id).length === 92, JSON.stringify(seqsOf(id).slice(88)))
})())

// ---- F 内容冲突 → RETRY-CONFLICT ----
scenarios.push((async () => {
  const id = 'probe-conflict'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  wg.resetWriteChain(id)
  const changed = batchOf(id, 88, 4, (list) => { list[0].data.content[0].text = 'DIFFERENT' })
  const retry = await attempt(id, changed)
  check('F1 内容不同 → SFP-WRITEGUARD-RETRY-CONFLICT 拒写', retry.ok === false && retry.code === 'SFP-WRITEGUARD-RETRY-CONFLICT', JSON.stringify(retry))
  check('F2 没有覆盖 / 没有重复', JSON.stringify(seqsOf(id).slice(88)) === '[88,89,90,91]' && unique(seqsOf(id)), JSON.stringify(seqsOf(id).slice(88)))
})())

// ---- G 只提交一部分 → RETRY-PARTIAL ----
scenarios.push((async () => {
  const id = 'probe-partial'
  const events = batchOf(id, 88, 4)
  await timeOutOnce(id, events)
  wg.resetWriteChain(id)
  readPlans.set(id, [{ kind: 'partial', events: (files.get(id) ?? []).slice(88), take: 2 }])
  const retry = await attempt(id, events)
  check('G1 只提交 2/4 → SFP-WRITEGUARD-RETRY-PARTIAL 拒写', retry.ok === false && retry.code === 'SFP-WRITEGUARD-RETRY-PARTIAL', JSON.stringify(retry))
  check('G2 没有重复追加', unique(seqsOf(id)) && seqsOf(id).length === 92, JSON.stringify(seqsOf(id).slice(88)))
})())

await Promise.allSettled(scenarios)

// ---- H 正常写（无嫌疑）→ 不触发幂等读点 ----
{
  const id = 'probe-normal'
  files.set(id, batchOf(id, 0, 10))
  const before = rangeReads
  const result = await attempt(id, batchOf(id, 10, 3))
  check('H1 正常写成功', result.ok === true && JSON.stringify(seqsOf(id).slice(10)) === '[10,11,12]', JSON.stringify(result))
  check('H2 正常写不触发幂等读点', rangeReads === before, 'rangeReads delta=' + (rangeReads - before))
}

// ---- I 统计口径 + 全量 seq 不变量 ----
const finalStats = stats()
// unverified=4：C 一次（undefined）+ D 两次（截断重试两次都被拒）+ E 一次（tailCorrupt）。
const expect = { writeRetryCommitSkipped: 2, writeRetryNotCommitted: 1, writeRetryConflict: 1, writeRetryPartial: 1, writeRetryUnverified: 4 }
check('I1 五个计数与预期一致', Object.entries(expect).every(([k, v]) => finalStats?.[k] === v),
  JSON.stringify(Object.fromEntries(Object.keys(expect).map((k) => [k, finalStats?.[k]]))))
let badSeqSession = ''
let checkedSessions = 0
for (const [id, file] of files) {
  if (!id.startsWith('probe-')) continue
  if (id === 'probe-partial') continue   // 该场景的盘面本身按设计就是「只提交了一部分」，单独由 G2 断言
  const seqs = file.map((e) => e.seq)
  checkedSessions += 1
  if (!contiguous(seqs) || !unique(seqs)) { badSeqSession = id; break }
}
check('I2 其余会话 seq 仍连续且唯一（无重复/无空洞）', badSeqSession === '', 'sessions=' + checkedSessions + ' bad=' + badSeqSession)

try { dispose?.() } catch {}
try { rmSync(root, { recursive: true, force: true }) } catch {}

console.log('probe-issue17：写盘超时重试幂等（lib/write-guard.js）')
console.log('watchdog=' + WATCHDOG_MS + 'ms slowWrite=' + SLOW_MS + 'ms')
console.log(rows.join('\n'))
console.log('PROBE-ISSUE17 pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)
