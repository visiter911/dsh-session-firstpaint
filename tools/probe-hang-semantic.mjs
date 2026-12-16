/**
 * probe-hang-semantic.mjs — 离线探针：语义链收敛 + profile require/deep 并发去重。
 *
 * 覆盖 issue #21 的卡点：
 *  1) live*Target 自指/成环/超深不得返回 stopped 节点（host 回退或唯一错误码）；
 *  2) profile requireStoredLog/readStoredLog 兜底并发只解一次，失败/取消后清理；
 *  3) 正常串行路径与 shell 关闭路径不受去重影响。
 *
 * 运行：node tools/probe-hang-semantic.mjs；exit 0=全过，1=有失败。
 */
import { liveMemoTarget } from '../lib/memo-budget.js'
import { installProfile, liveProfileTarget } from '../lib/profile.js'
import { liveSlimMemoTarget } from '../lib/slim-memo.js'
import { installLoadDedupe } from '../lib/load-flight.js'

const STOP = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
const SEM = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
const MEMO_KEY = Symbol.for('dsh.sessionFirstpaint.memoContractOriginal')
const PROFILE_KEY = Symbol.for('dsh.sessionFirstpaint.profileOriginal')
const SLIM_KEY = Symbol.for('dsh.sessionFirstpaint.slimMemoOriginal')
const HOST = Symbol.for('dsh.sessionFirstpaint.semanticHost')

let pass = 0
let fail = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const host = function hostTarget() { return 'host' }

// ---------- 1) live target：自指/环/超深/无 host ----------
function makeWrapper(moduleKey) {
  const node = function stoppedWrapper() {}
  node[STOP] = true
  if (moduleKey !== undefined) node[moduleKey] = undefined
  return node
}
function testLiveTarget(name, fn, moduleKey) {
  const self = makeWrapper(moduleKey)
  self[SEM] = self
  self[HOST] = host
  check(name + ': 自指回退 host', fn(self) === host)
  const a = makeWrapper(moduleKey)
  const b = makeWrapper(moduleKey)
  a[STOP] = true; b[STOP] = true
  a[HOST] = host; b[HOST] = host
  a[SEM] = b; b[SEM] = a
  check(name + ': 二节点环回退 host', fn(a) === host)
  const chain = []
  for (let index = 0; index < 70; index += 1) {
    const node = makeWrapper(moduleKey)
    node[STOP] = true
    node[HOST] = host
    node[SEM] = index === 0 ? host : chain[index - 1]
    chain.push(node)
  }
  check(name + ': 70 层链不返回 stopped 节点', fn(chain[69]) === host)
  const dead = makeWrapper(moduleKey)
  dead[STOP] = true
  let code
  try { fn(dead) } catch (error) { code = error?.code }
  check(name + ': 无 host 唯一错误码', code === 'SFP-LIVE-TARGET-UNRESOLVED', String(code))
  const live = function activeTarget() { return 'active' }
  check(name + ': 活跃层原样返回', fn(live) === live)
}
testLiveTarget('memo', liveMemoTarget, MEMO_KEY)
testLiveTarget('profile', liveProfileTarget, PROFILE_KEY)
testLiveTarget('slim', liveSlimMemoTarget, SLIM_KEY)

// ---------- 2) profile require/deep 并发去重 ----------
class FakePersistence {
  constructor() {
    this.requireCalls = 0
    this.deepCalls = 0
    this.gates = new Map()
    this.failNext = new Set()
  }
  gate(id) {
    let release
    const promise = new Promise((resolve) => { release = resolve })
    this.gates.set(id, { promise, release })
    return this.gates.get(id)
  }
  async open() { return { read() { return { events: [] } }, close() {} } }
  async requireStoredLog(id, signal) {
    this.requireCalls += 1
    const gate = this.gates.get(id)
    if (gate !== undefined) await gate.promise
    signal?.throwIfAborted?.()
    if (this.failNext.delete(id)) throw new Error('fake require failure')
    return { status: 'current', events: [], revision: 'r', id }
  }
  async readStoredLog(path, expectedId, signal) {
    this.deepCalls += 1
    const gate = this.gates.get('deep:' + expectedId)
    if (gate !== undefined) await gate.promise
    signal?.throwIfAborted?.()
    if (this.failNext.delete('deep:' + expectedId)) throw new Error('fake deep failure')
    return { status: 'current', events: [], revision: 'r', id: expectedId, path }
  }
}
const persistence = new FakePersistence()
const loadDedupe = installLoadDedupe({ diag: () => {} })
const stopProfile = installProfile({ persistence, diag: () => {}, thresholdMs: 1, loadDedupe })

// 正常并发：2 个 require 只解一次，join 拿到同一对象。
{
  const gate = persistence.gate('req-join')
  const p1 = persistence.requireStoredLog('req-join')
  const p2 = persistence.requireStoredLog('req-join')
  await tick()
  check('require 并发 lead 只调用一次宿主', persistence.requireCalls === 1, 'calls=' + persistence.requireCalls)
  gate.release()
  const [r1, r2] = await Promise.all([p1, p2])
  check('require join 得到同一 stored', r1 === r2)
}
// 取消：join 方 abort 只影响自己，lead 仍完成。
{
  const gate = persistence.gate('req-abort')
  const lead = persistence.requireStoredLog('req-abort')
  const controller = new AbortController()
  const joiner = persistence.requireStoredLog('req-abort', controller.signal)
  await tick()
  controller.abort()
  let joinerError
  try { await joiner } catch (error) { joinerError = error }
  check('require join 取消快速返回', joinerError !== undefined)
  gate.release()
  const stored = await lead
  check('require lead 不受 join 取消影响', stored?.id === 'req-abort')
  check('取消后 require 仍只解一次', persistence.requireCalls === 2, 'calls=' + persistence.requireCalls)
}
// 失败清理：失败后下一次重新发起加载。
{
  persistence.failNext.add('req-fail')
  let firstError
  try { await persistence.requireStoredLog('req-fail') } catch (error) { firstError = error }
  check('require 失败透传', firstError !== undefined)
  const before = persistence.requireCalls
  const recovered = await persistence.requireStoredLog('req-fail')
  check('require 失败后重新加载', persistence.requireCalls === before + 1, 'calls=' + (persistence.requireCalls - before))
  check('require 恢复成功', recovered?.id === 'req-fail')
}
// deep 并发同样只读一次。
{
  const gate = persistence.gate('deep:deep-join')
  const p1 = persistence.readStoredLog('/fake/deep-join', 'deep-join')
  const p2 = persistence.readStoredLog('/fake/deep-join', 'deep-join')
  await tick()
  check('deep 并发 lead 只调用一次宿主', persistence.deepCalls === 1, 'calls=' + persistence.deepCalls)
  gate.release()
  const [r1, r2] = await Promise.all([p1, p2])
  check('deep join 得到同一 stored', r1 === r2)
}
// require 与 deep 同 id 不共用 key（不同操作不合并）。
{
  const rg = persistence.gate('same-id')
  const dg = persistence.gate('deep:same-id')
  const beforeRequire = persistence.requireCalls
  const beforeDeep = persistence.deepCalls
  const pr = persistence.requireStoredLog('same-id')
  const pd = persistence.readStoredLog('/fake/same-id', 'same-id')
  await tick()
  check('require/deep 同 id 各自解一次', persistence.requireCalls === beforeRequire + 1 && persistence.deepCalls === beforeDeep + 1, 'require=' + (persistence.requireCalls - beforeRequire) + ' deep=' + (persistence.deepCalls - beforeDeep))
  rg.release(); dg.release()
  const [rr, dd] = await Promise.all([pr, pd])
  check('require/deep 各自完成', rr?.id === 'same-id' && dd?.id === 'same-id')
}

stopProfile?.()
loadDedupe.stop()
console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)