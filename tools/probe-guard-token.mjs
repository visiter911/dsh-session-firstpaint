/**
 * probe-guard-token.mjs — 离线探针：tokenMeter shell guard 的 entry 生命周期与 owner/代际。
 *
 * 覆盖：
 *  1) 同 session 重装替换 entry（g2 保留，不丢新 guard）；
 *  2) decompact/restoreDataShell 清 entry，不复活已还原会话；
 *  3) uninstall(owner) 只清本代，旧 stop 不拆新 wrapper；
 *  4) per-entry reentrant/insideOriginal：A 的递归窗口不影响 B 的 state-loss 判定；
 *  5) stopped 旧 wrapper 直通宿主；entry 用 WeakRef，不持有 session/guard 强引用。
 *
 * 运行：node tools/probe-guard-token.mjs；exit 0=全过，1=有失败。
 */
import {
  installDataShellState,
  installTokenMeterShellGuard,
  restoreDataShell,
  uninstallTokenMeterShellGuards,
} from '../lib/windowed-log.js'

const STATE_KEY = Symbol.for('dsh.sessionFirstpaint.tokenMeterGuardInline')
const STOP = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
let pass = 0
let fail = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
const T0 = 1_760_000_000_000
function eventsOf(count) {
  const out = []
  for (let index = 0; index < count; index += 1) out.push({ type: 'turn/start', seq: index, time: T0 + index, data: { turn: index } })
  return out
}
class FakeMeter {
  constructor() {
    this.states = new Map()
    this.measureCalls = 0
    this.syncCalls = 0
    this.measure = (session) => { this.measureCalls += 1; return 'host-measure' }
    this._sync = (session) => { this.syncCalls += 1; return 'host-sync' }
  }
}
function makeSession(id) { return { id, data: { events: valuesOf(1) } } }
function valuesOf(count) { return eventsOf(count) }
function stateOf(meter) { return meter[STATE_KEY] }

// 1) 同 session 重装：g2 保留，entry 只一条，warmState 更新；state loss 不调用旧 guard。
{
  const meter = new FakeMeter()
  const session = makeSession('s-g1')
  const owner1 = { name: 'owner-1' }
  const owner2 = { name: 'owner-2' }
  meter.states.set(session, { generation: 1 })
  const g1 = { session, restore() {}, reinstall() {} }
  const g2 = { session, restore() {}, reinstall() {} }
  check('g1 安装', installTokenMeterShellGuard(meter, session, g1, owner1))
  meter.states.set(session, { generation: 2 })
  check('g2 重装', installTokenMeterShellGuard(meter, session, g2, owner2))
  const state = stateOf(meter)
  check('同 session entries 只有一条', state.entries.length === 1, 'len=' + state.entries.length)
  check('entry 保留 g2', state.entries[0].guardRef?.deref?.() === g2)
  check('entry 刷新 warmState', state.entries[0].warmState?.generation === 2)
  check('entry 不持有 session 强引用', state.entries[0].session === undefined && state.entries[0].guard === undefined)
  meter.states.delete(session)
  let lossFallback
  let lossError
  try { lossFallback = meter.measure(session) } catch (error) { lossError = error }
  check('state loss 不抛、走有界回退', lossError === undefined && lossFallback?.totalTokens === 0, String(lossError?.code ?? lossError?.message))
  meter.states.set(session, { generation: 3 })
  uninstallTokenMeterShellGuards(owner1)
  check('旧 owner 迟到 stop 不拆新 wrapper', meter.measure !== undefined && meter[STATE_KEY] !== undefined)
  uninstallTokenMeterShellGuards(owner2)
  check('新 owner stop 后 entries 清空', state.entries.length === 0)
  check('最后一 entry 卸载还原本代 meter', meter[STATE_KEY] === undefined)
}

// 2) restoreDataShell / decompact 路径清 entry，且不再触发旧 guard。
{
  const meter = new FakeMeter()
  const hostMeasure = meter.measure
  const data = { events: valuesOf(2) }
  const session = { id: 's-restore', data }
  meter.states.set(session, { generation: 1 })
  installDataShellState(data, valuesOf(2), 'probe', undefined, undefined, undefined)
  installTokenMeterShellGuard(meter, session, { session, restore() {}, reinstall() {} }, { name: 'restore-owner' })
  const state = stateOf(meter)
  check('restore 前 entry 存在', state.entries.length === 1)
  const restored = restoreDataShell(data, valuesOf(2))
  check('restoreDataShell 成功', restored === true)
  check('restore 后 entry 被清除', state.entries.length === 0, 'len=' + state.entries.length)
  check('restore 后 meter 回宿主', meter.measure === hostMeasure)
  check('restore 后 state loss 不会调旧 guard（wrapper 已还原）', typeof meter[STATE_KEY] === 'undefined')
}

// 3) owner 隔离：A stop 只清 A；B 仍在时 wrapper 保留。
{
  const meter = new FakeMeter()
  const sessionA = makeSession('s-owner-a')
  const sessionB = makeSession('s-owner-b')
  meter.states.set(sessionA, { a: 1 }); meter.states.set(sessionB, { b: 1 })
  const ownerA = { name: 'A' }
  const ownerB = { name: 'B' }
  installTokenMeterShellGuard(meter, sessionA, { session: sessionA }, ownerA)
  installTokenMeterShellGuard(meter, sessionB, { session: sessionB }, ownerB)
  const state = stateOf(meter)
  check('两代 entries 都在', state.entries.length === 2)
  uninstallTokenMeterShellGuards(ownerA)
  check('A stop 后只剩 B', state.entries.length === 1 && state.entries[0].owner === ownerB, 'len=' + state.entries.length)
  check('A stop 不拆 B 的 wrapper', meter[STATE_KEY] !== undefined && typeof meter.measure === 'function')
  uninstallTokenMeterShellGuards(ownerB)
  check('B stop 后 entries 为空', state.entries.length === 0)
  check('B stop 后 meter 回宿主', meter[STATE_KEY] === undefined)
}

// 4) per-entry reentrant：A 的递归窗口内 B state loss 仍必须 fail-closed。
{
  const meter = new FakeMeter()
  const A = makeSession('s-reentrant-a')
  const B = makeSession('s-reentrant-b')
  meter.states.set(A, { a: 1 }); meter.states.set(B, { b: 1 })
  let nestedFallback
  const original = function originalMeasure(sessionArg) {
    if (sessionArg === A) {
      try { nestedFallback = meter.measure(B) } catch { nestedFallback = undefined }
    }
    return 'ok'
  }
  meter.measure = original
  installTokenMeterShellGuard(meter, A, { session: A })
  installTokenMeterShellGuard(meter, B, { session: B })
  meter.states.delete(B)
  const result = meter.measure(A)
  check('A 正常完成（递归窗口不误伤自身）', result === 'ok')
  check('B 的 state loss 走自己的有界回退', nestedFallback?.totalTokens === 0, String(nestedFallback))
  uninstallTokenMeterShellGuards()
}

// 5) stopped wrapper 直通宿主；旧 wrapper 不继续执行 guard。
{
  const meter = new FakeMeter()
  const hostMeasure = meter.measure
  const session = makeSession('s-stopped')
  meter.states.set(session, { generation: 1 })
  installTokenMeterShellGuard(meter, session, { session })
  const wrapped = meter.measure
  uninstallTokenMeterShellGuards()
  check('uninstall 后 wrapper 标记 stopped', wrapped[STOP] === true)
  check('uninstall 后 meter 回宿主', meter.measure === hostMeasure)
  const viaOld = wrapped.call(meter, session)
  check('stopped 旧 wrapper 直通宿主', viaOld === 'host-measure')
  // 全卸载后再次安装：旧 state 已停止，不能复用（新会话必须拿到新 guard）。
  const session2 = makeSession('s-restart')
  meter.states.set(session2, { generation: 'restart' })
  installTokenMeterShellGuard(meter, session2, { session: session2 })
  const restarted = stateOf(meter)
  check('全卸载后重装获得新 state/wrapper', restarted !== undefined && restarted.wrappedMeasure !== wrapped && restarted.entries.length === 1)
  uninstallTokenMeterShellGuards()
}

console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)