/**
 * probe-guard-heap.mjs — 离线回归：inspector collectGarbage 回调丢失/迟到/报错时
 * heap-guard 的有界等待与 inFlight 复位。使用注入的 fake inspector，不触发真实 GC。
 */
import { installHeapGuard } from '../lib/heap-guard.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
class FakeInspector {
  constructor(mode) { this.mode = mode; this.posts = 0; this.disconnected = false; this.callbacks = [] }
  connect() {}
  disconnect() { this.disconnected = true }
  post(_method, callback) {
    this.posts += 1
    this.callbacks.push(callback)
    if (this.mode === 'normal') callback()
    else if (this.mode === 'error') callback(new Error('inspector callback failed'))
    else if (this.mode === 'throw') throw new Error('inspector post failed')
  }
}
function install(mode, extra = {}) {
  const fake = new FakeInspector(mode)
  const diags = []
  const stop = installHeapGuard({
    highWaterMb: 0.001, heapLimitBytes: 1024 * 1024 * 1024,
    cooldownMs: 1, intervalMs: 5, collectTimeoutMs: 20,
    inspectorFactory: () => fake, diag: (line) => diags.push(line), ...extra,
  })
  return { fake, diags, stop }
}

// 1) 回调永不返回：有界超时；inFlight 复位；后续 tick 继续发 collect。
{
  const h = install('never')
  await sleep(120)
  h.stop()
  check('永不回调：collect 有超时收据', h.diags.some((line) => line.includes('HEAPGUARD-COLLECT-TIMEOUT')), true)
  check('永不回调：inFlight 复位后后续 tick 仍触发 collect', h.fake.posts >= 2, true)
  check('永不回调：stop 断开 inspector', h.fake.disconnected, true)
}

// 2) 回调报错：不挂起、后续 tick 继续。
{
  const h = install('error')
  await sleep(80)
  h.stop()
  check('回调报错：有错误收据', h.diags.some((line) => line.includes('HEAPGUARD-COLLECT-CALLBACK-ERROR')), true)
  check('回调报错：后续 tick 仍触发 collect', h.fake.posts >= 2, true)
}

// 3) post 同步抛错：不永久禁用、后续 tick 继续。
{
  const h = install('throw')
  await sleep(80)
  h.stop()
  check('post 抛错：有错误收据', h.diags.some((line) => line.includes('HEAPGUARD-COLLECT-POST-ERROR')), true)
  check('post 抛错：后续 tick 仍触发 collect', h.fake.posts >= 2, true)
}

// 4) 正常回调：collect 仍工作并产出 gc 收据。
{
  const h = install('normal')
  await sleep(40)
  h.stop()
  check('正常回调：collect 被调用', h.fake.posts >= 1, true)
  check('正常回调：产出 HEAPGUARD gc 收据', h.diags.some((line) => line.includes('HEAPGUARD gc')), true)
}

// 5) 超时后迟到/重复回调：不抛、不改状态；后续 tick 仍工作。
{
  const h = install('never')
  await sleep(50)
  const late = h.fake.callbacks[0]
  let threw = false
  try { late?.(); late?.() } catch { threw = true }
  await sleep(40)
  h.stop()
  check('迟到/重复回调不抛出', threw, false)
  check('迟到/重复回调后仍可继续 tick', h.fake.posts >= 2, true)
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)