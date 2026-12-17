#!/usr/bin/env node
/**
 * probe-hang-windowed.mjs — 主线程卡死回归探针（window-core）
 *
 * 覆盖：
 *  A) tokenMeter guard：宿主内部 _sync delete+recurse 不得触发 restore/reinstall；
 *     外部 state 丢失必须**不抛给宿主**（有界回退），且不做同步 restore。
 *  C) restoreAllDataShells：不得分块全前缀读；用 tail 直取 + 前缀懒 accessor 恢复。
 *  E) data.events 全量枚举必须可观测（ownKeys 计数）。
 *  F) token guard entry 可按 session.id 匹配 readonly view。
 *
 * 用法：node tools/probe-hang-windowed.mjs   （exit 0 = 全过）
 */
import {
  installTokenMeterShellGuard,
  installDataShellState,
  restoreAllDataShells,
  restoreDataShell,
  makeArrayShellEvents,
} from '../lib/windowed-log.js'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`))
}
const DATA_SHELL_STATE = Symbol.for('dsh.sessionFirstpaint.dataShellState')

// ---------- A: token guard ----------
{
  const session = { id: 's-token' }
  let restores = 0, reinstalls = 0
  const meter = {
    states: new WeakMap(),
    measure(s) { return this._sync(s) },
    _sync(s, use = true) {
      let state = this.states.get(s)
      if (state === undefined) { state = { consumed: 0 }; this.states.set(s, state) }
      if (use) { this.states.delete(s); return this._sync(s, false) }
      this.states.set(s, { v: 1 })
      return 'ok'
    },
  }
  meter.states.set(session, { v: 0 })
  installTokenMeterShellGuard(meter, session, { session, restore: () => { restores += 1; return true }, reinstall: () => { reinstalls += 1 } })
  const started = Date.now()
  const internal = meter.measure(session)
  const internalMs = Date.now() - started
  check('A internal sync recursion: result', internal, 'ok')
  check('A internal sync recursion: restore/reinstall', [restores, reinstalls], [0, 0])
  check('A internal sync recursion: fast', internalMs < 50, true)

  meter.states.delete(session)
  const restoresBefore = restores
  let code = ''
  let externalFallback
  const started2 = Date.now()
  try { externalFallback = meter.measure(session) } catch (error) { code = error.code }
  const externalMs = Date.now() - started2
  check('A external state loss: no throw', code, '')
  check('A external state loss: bounded fallback', externalFallback?.totalTokens, 0)
  check('A external state loss: no sync restore', restores - restoresBefore, 0)
  check('A external state loss: fast', externalMs < 50, true)

  // F: readonly view (same id, different object) 仍命中 entry 并 fail-closed，不静默绕过
  const view = { id: 's-token' }
  meter.states.delete(view)
  let viewCode = ''
  let viewFallback
  try { viewFallback = meter.measure(view) } catch (error) { viewCode = error.code }
  check('F view key by id: state-lost fallback visible', code, '')
  check('F view key by id: bounded fallback', viewFallback?.totalTokens, 0)
}

// ---------- C: restoreAllDataShells 不整段读前缀 ----------
{
  const mkShell = (length, tailStart, label) => {
    let prefixReads = 0
    const tail = new Array(length - tailStart)
    for (let i = 0; i < tail.length; i += 1) {
      const seq = tailStart + i
      tail[i] = Object.freeze({ type: 'user/message', seq, time: seq + 1, data: { id: `${label}-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] } })
    }
    const data = { events: [] }
    installDataShellState(data, undefined, 'packed', { dataShell: true }, undefined, {
      length: () => length,
      tailStart: () => tailStart,
      getTail: (seq) => tail[seq - tailStart],
      getPrefix: (seq) => { prefixReads += 1; return Object.freeze({ type: 'user/message', seq, time: seq + 1, data: { id: `${label}-${seq}` } }) },
    })
    return { data, tail, tailStart, prefixReads: () => prefixReads }
  }
  const a = mkShell(18980, 17402, 'a')
  const b = mkShell(12800, 9000, 'b')
  const started = Date.now()
  const restored = restoreAllDataShells()
  const ms = Date.now() - started
  check('C restoreAll: restored count', restored, 2)
  check('C restoreAll: no prefix read during stop', [a.prefixReads(), b.prefixReads()], [0, 0])
  check('C restoreAll: bounded time (<200ms)', ms < 200, true)
  check('C restoreAll: events is real Array', [Array.isArray(a.data.events), Array.isArray(b.data.events)], [true, true])
  check('C restoreAll: length', [a.data.events.length, b.data.events.length], [18980, 12800])
  check('C restoreAll: tail identity', [a.data.events[a.tailStart], b.data.events[b.tailStart]], [a.tail[0], b.tail[0]])
  check('C restoreAll: marker cleared', [a.data[DATA_SHELL_STATE], b.data[DATA_SHELL_STATE]], [undefined, undefined])
  const one = a.data.events[3]
  check('C lazy prefix: single access reads one seq', [a.prefixReads(), one?.seq], [1, 3])
  check('C lazy prefix: tail access no prefix read', a.data.events[18979].seq, 18979)
  check('C lazy prefix read count stays 1', a.prefixReads(), 1)
}

// ---------- E: data.events enumeration observability ----------
{
  const stats = {}
  const view = makeArrayShellEvents({ lengthOf: () => 4, read: (i) => ({ seq: i }), push: () => 4, stats })
  const keys = Object.keys(view)
  check('E ownKeys: count', stats.shellArrayOwnKeys, 1)
  check('E ownKeys: enumerated indices', stats.shellArrayOwnKeyIndices, 4)
  check('E ownKeys: keys length', keys.length, 4)
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)