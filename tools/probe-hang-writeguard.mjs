/**
 * probe-hang-writeguard.mjs — 只读离线探针：write-guard 的 persistBatch→materialize 同链重入。
 *
 * 目标：证明宿主 `persistBatch(isMaterialized=false)` 内部 `await this.materialize(...)`
 * 不会与外层写链闸自等；正常追加（isMaterialized=true）不会误走 materialize。
 *
 * 运行：node tools/probe-hang-writeguard.mjs；exit 0=全过，1=有失败。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installWriteGuard, resetWriteChain, writeGuardStats } from '../lib/write-guard.js'

const root = mkdtempSync(join(tmpdir(), 'fp-hang-wg-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let pass = 0
let fail = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms（疑似自等）')), ms)
    promise.then((value) => { clearTimeout(timer); resolve(value) }, (error) => { clearTimeout(timer); reject(error) })
  })
}
const T0 = 1_760_000_000_000
function batchOf(first, count) {
  const out = []
  for (let i = 0; i < count; i += 1) {
    const seq = first + i
    out.push({ type: 'user/message', seq, time: T0 + seq, surfaceOp: 'append', data: { id: 'u-' + seq, content: [{ type: 'text', text: 'hello ' + seq }], source: { kind: 'user' } } })
  }
  return out
}
const headerOf = (id) => ({ id, cwd: 'G:/x', version: 4, createdAt: T0 })
class FakePersistence {
  constructor() {
    this.files = new Map()
    this.materializeCalls = 0
    this.appendCalls = 0
    this.events = []
    this.order = []
    this.slowMaterializeMs = 0
    this.queueSecondFor = null
    this.queuedPromise = null
  }
  async persistBatch(header, events, isMaterialized, inheritedEventCount) {
    this.order.push('start:' + header.id + ':' + String(isMaterialized))
    this.events.push({ id: header.id, isMaterialized, count: events.length })
    if (isMaterialized) {
      this.appendCalls += 1
      await sleep(5)
      this.files.set(header.id, (this.files.get(header.id) ?? []).concat(events))
      this.order.push('end:' + header.id + ':' + String(isMaterialized))
      return
    }
    // 三方场景：A 的 run 期间先排入 B（writeChains 已指向 B），A 再嵌套 materialize。
    if (this.queueSecondFor === header.id) {
      this.queueSecondFor = null
      this.queuedPromise = this.persistBatch(header, batchOf(1000, 1), true, 0)
    }
    // 与 vendor persistence-jsonl.js:4187 同形：首次写内部 await this.materialize。
    await this.materialize(header, inheritedEventCount, events)
    this.order.push('end:' + header.id + ':' + String(isMaterialized))
  }
  async materialize(meta, inheritedEventCount, events) {
    this.materializeCalls += 1
    this.order.push('mat-start:' + meta.id)
    await sleep(this.slowMaterializeMs > 0 ? this.slowMaterializeMs : 10)
    this.files.set(meta.id, events.slice())
    this.order.push('mat-end:' + meta.id)
  }
}
const persistence = new FakePersistence()
const diagLines = []
const dispose = installWriteGuard({ persistence, sessionsRoot: root, sessionOf: () => undefined, diag: (line) => diagLines.push(String(line)), rangeReader: () => [] })
check('install 成功', typeof dispose === 'function')
const header = headerOf('hang-a')
const started = Date.now()
let firstError
try { await withTimeout(persistence.persistBatch(header, batchOf(0, 2), false, 0), 1500, 'persistBatch(false)') } catch (error) { firstError = error }
const elapsed = Date.now() - started
const stats1 = writeGuardStats()
check('persistBatch(false) 不超时完成', firstError === undefined, firstError === undefined ? undefined : String(firstError.message))
check('persistBatch(false) 走一次 materialize', persistence.materializeCalls === 1, 'calls=' + persistence.materializeCalls)
check('persistBatch(false) 不追加', persistence.appendCalls === 0, 'append=' + persistence.appendCalls)
check('同链 materialize 被识别为重入', (stats1?.writeChainReentrant ?? 0) >= 1, 'reentrant=' + String(stats1?.writeChainReentrant))
check('未触发写链超时', (stats1?.writeChainTimeouts ?? 0) === 0, 'timeouts=' + String(stats1?.writeChainTimeouts))
check('完成时间远小于看门狗', elapsed < 1000, 'elapsed=' + elapsed + 'ms')
console.log('METRICS nested-first elapsed=' + elapsed + 'ms materializeCalls=' + persistence.materializeCalls + ' reentrant=' + String(stats1?.writeChainReentrant) + ' timeouts=' + String(stats1?.writeChainTimeouts))
const matBefore = persistence.materializeCalls
let appendError
try { await withTimeout(persistence.persistBatch(headerOf('hang-b'), batchOf(0, 2), true, 0), 1500, 'persistBatch(true)') } catch (error) { appendError = error }
check('persistBatch(true) 正常完成', appendError === undefined, appendError === undefined ? undefined : String(appendError.message))
check('persistBatch(true) 走追加不 materialize', persistence.appendCalls === 1 && persistence.materializeCalls === matBefore, 'append=' + persistence.appendCalls + ' materialize=' + persistence.materializeCalls)
// 正常并发同 id 仍串行：第二次 append 不能在第一次结束前开始。
try { await withTimeout(Promise.all([
  persistence.persistBatch(headerOf('hang-c'), batchOf(0, 1), true, 0),
  persistence.persistBatch(headerOf('hang-c'), batchOf(1, 1), true, 0),
]), 1500, 'concurrent persistBatch(true)') } catch (error) { check('并发 append 正常完成', false, String(error?.message ?? error)) }
const seq = persistence.order.filter((item) => item.includes('hang-c'))
check('并发 append 同日对话串行', seq.length === 4 && seq[1] === 'end:hang-c:true', JSON.stringify(seq))
// 有界兜底：即使内层 materialize 永久不 settle（模拟丢失 ALS 的异常宿主），
// 外层 persistBatch 也必须 5s 看门狗拒绝，而不是无限等待；后续写入 fail-closed。
persistence.slowMaterializeMs = 6000
const slowStarted = Date.now()
let slowError
try { await withTimeout(persistence.persistBatch(headerOf('hang-slow'), batchOf(0, 1), false, 0), 7000, 'persistBatch(false, slow materialize)') } catch (error) { slowError = error }
const slowElapsed = Date.now() - slowStarted
const statsSlow = writeGuardStats()
check('慢 materialize 外层有界超时', slowError !== undefined && String(slowError?.code ?? '').includes('CHAIN-TIMEOUT'), String(slowError?.code))
check('慢 materialize 超时在 5~7s 内返回', slowElapsed >= 4500 && slowElapsed < 7000, 'elapsed=' + slowElapsed + 'ms')
check('慢 materialize 计一次写链超时', (statsSlow?.writeChainTimeouts ?? 0) >= 1, 'timeouts=' + String(statsSlow?.writeChainTimeouts))
console.log('METRICS slow-nested elapsed=' + slowElapsed + 'ms code=' + String(slowError?.code) + ' timeouts=' + String(statsSlow?.writeChainTimeouts))
let blockedError
try { await withTimeout(persistence.persistBatch(headerOf('hang-slow'), batchOf(0, 1), true, 0), 1000, 'post-timeout write') } catch (error) { blockedError = error }
check('超时后同会话新写快速 fail-closed', blockedError !== undefined, String(blockedError?.code))
// 等内层 6s settle，reset 允许恢复；证明没有永久卡住。
await sleep(1200)
const resetOk = resetWriteChain('hang-slow')
check('内层 settle 后 reset 可恢复', resetOk === true, 'reset=' + String(resetOk))
persistence.slowMaterializeMs = 0
// 三方 A/M/B：A 的 run 期间先排入 B，A 再嵌套 materialize；M 不能排到 B 后面自等。
persistence.queueSecondFor = 'hang-three'
let threeError
try { await withTimeout(persistence.persistBatch(headerOf('hang-three'), batchOf(0, 1), false, 0), 2000, 'persistBatch(false) with queued B') } catch (error) { threeError = error }
const statsThree = writeGuardStats()
check('三方 A/M/B 不因 B 排队而自等', threeError === undefined, threeError === undefined ? undefined : String(threeError.message))
check('三方场景 materialize 走了同链直通', (statsThree?.writeChainReentrant ?? 0) >= 1, 'reentrant=' + String(statsThree?.writeChainReentrant))
if (persistence.queuedPromise !== null) { try { await withTimeout(persistence.queuedPromise, 1500, 'queued B') } catch (error) { check('排队 B 完成后台', false, String(error?.message ?? error)) } }
// 非重入 materialize（无外层 token）必须排队而不是并发写。
const queueOrderStart = persistence.order.length
const pendingAppend = persistence.persistBatch(headerOf('hang-queue'), batchOf(0, 1), true, 0)
const pendingMat = persistence.materialize({ id: 'hang-queue' }, 0, batchOf(0, 1))
let queueError
try { await withTimeout(Promise.all([pendingAppend, pendingMat]), 1500, 'queued materialize') } catch (error) { queueError = error }
check('外部 materialize 排队不超时', queueError === undefined, queueError === undefined ? undefined : String(queueError.message))
const queueOrder = persistence.order.slice(queueOrderStart).filter((item) => item.includes('hang-queue'))
check('外部 materialize 在 append 结束后执行', queueOrder.indexOf('mat-start:hang-queue') > queueOrder.indexOf('end:hang-queue:true'), JSON.stringify(queueOrder))
dispose()
rmSync(root, { recursive: true, force: true })
console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)