/**
 * probe-token-harden.mjs — rc3 真实宿主 tokenMeter + 本插件 token guard 的离线兼容探针。
 *
 * 覆盖：
 *  1) 真实 `@deepseek-ai/dsh-token-meter` (rc3) 上安装 guard；
 *  2) 外部 state loss 时 measure/_sync **不抛**（ACP/compaction 无 catch 的调用点不会中断）；
 *  3) 有 lastMeasurement 时返回缓存；首次则安全空 measurement；
 *  4) HMR 旧 cleanup 删除 marker 后新安装能剥掉旧 wrapper，不叠层。
 *
 * 运行：node tools/probe-token-harden.mjs；exit 0=全过，1=有失败。
 * 依赖工作区 `.tmp/host-modules-rc3`（rc3 解包宿主）；缺失时相关用例 SKIP 但不失败。
 */
import { installTokenMeterShellGuard, uninstallTokenMeterShellGuards } from '../lib/windowed-log.js'
import { installSurfaceBody } from '../lib/surface-body-patch.js'
import { installFrameSplit } from '../lib/frame-split.js'
import { installQueryProbe } from '../lib/profile.js'

let pass = 0
let fail = 0
let skipped = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
function skip(name, reason) { skipped += 1; rows.push('  SKIP ' + name + ' :: ' + reason) }
const TOKEN_STATE = Symbol.for('dsh.sessionFirstpaint.tokenMeterGuardInline')
const SEM_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
const STOP = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
const hostRoot = new URL('../../.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai/', import.meta.url)

let Context
let TokenMeter
try {
  ({ Context } = await import(new URL('cordis/lib/index.js', hostRoot)))
  ;({ default: TokenMeter } = await import(new URL('dsh-token-meter/lib/index.js', hostRoot)))
} catch (error) {
  skip('rc3 host import', String(error?.message ?? error))
}

const events = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } },
  { type: 'request/header', seq: 1, time: 2, data: { header: { config: { provider: 'probe', model: 'probe' } } } },
]
function makeSession(id) {
  return { id, seq: events.length, eventAt: (index) => events[index], requestHeader: () => undefined }
}
function newRealMeter() {
  const ctx = new Context()
  return new TokenMeter(ctx, {})
}

if (TokenMeter !== undefined) {
  // 1) 正常测量 + 缓存 + state loss 不抛。
  {
    const meter = newRealMeter()
    const session = makeSession('real-a')
    meter.measure(session) // 先让真实宿主建立合法 state，再装 guard
    const owner = { name: 'real-owner' }
    check('实时 host: guard 安装', installTokenMeterShellGuard(meter, session, { session }, owner, () => {}))
    const first = meter.measure(session)
    check('实时 host: 正常 measure 可用', typeof first?.totalTokens === 'number', String(first?.totalTokens))
    meter.states.delete(session)
    let lostError
    let fallback
    try { fallback = meter.measure(session) } catch (error) { lostError = error }
    check('实时 host: state loss 不抛', lostError === undefined, String(lostError?.code ?? lostError?.message))
    check('实时 host: state loss 返回上次 measurement', fallback?.totalTokens === first.totalTokens && Array.isArray(fallback?.nodes))
    let syncError
    try { meter._sync(session) } catch (error) { syncError = error }
    check('实时 host: _sync state loss 不抛', syncError === undefined, String(syncError?.code ?? syncError?.message))
    // 无 cache 的首次 state loss 也必须返回安全值。
    const meter2 = newRealMeter()
    const session2 = makeSession('real-b')
    meter2.measure(session2)
    installTokenMeterShellGuard(meter2, session2, { session: session2 }, { name: 'real-owner-2' }, () => {})
    meter2.states.delete(session2)
    let firstLost
    let firstLostError
    try { firstLost = meter2.measure(session2) } catch (error) { firstLostError = error }
    check('实时 host: 首次 state loss 不抛', firstLostError === undefined, String(firstLostError?.code ?? firstLostError?.message))
    check('实时 host: 首次 state loss 返回安全空 measurement', firstLost?.totalTokens === 0 && Array.isArray(firstLost?.nodes))
    uninstallTokenMeterShellGuards(owner)
    uninstallTokenMeterShellGuards({ name: 'real-owner-2' })
  }

  // 2) HMR：旧 cleanup 只删 marker、留 wrapper → 新安装剥掉旧层。
  {
    const meter = newRealMeter()
    const session = makeSession('real-hmr')
    meter.measure(session)
    const owner1 = { name: 'hmr-old' }
    installTokenMeterShellGuard(meter, session, { session }, owner1, () => {})
    const oldWrapper = meter.measure
    const hostMeasure = oldWrapper[SEM_ORIGINAL]
    // 模拟旧版本 cleanup：无条件 delete marker（但 wrapper 仍在）。
    delete meter[TOKEN_STATE]
    const owner2 = { name: 'hmr-new' }
    installTokenMeterShellGuard(meter, session, { session }, owner2, () => {})
    check('HMR: 旧 wrapper 被标记 stopped', oldWrapper[STOP] === true)
    check('HMR: 新 wrapper 直接包宿主（不叠旧层）', meter.measure !== oldWrapper && meter.measure[SEM_ORIGINAL] === hostMeasure)
    check('HMR: marker 已恢复', meter[TOKEN_STATE] !== undefined)
    const measured = meter.measure(session)
    check('HMR: 恢复后 measure 正常', typeof measured?.totalTokens === 'number')
    uninstallTokenMeterShellGuards(owner2)
  }

  // 3) 旧版本 cleanup 把 meter 还原成宿主并删 marker → 新装可正常接管（无叠加）。
  {
    const meter = newRealMeter()
    const session = makeSession('real-torn')
    meter.measure(session)
    const owner1 = { name: 'torn-old' }
    installTokenMeterShellGuard(meter, session, { session }, owner1, () => {})
    const oldWrapper = meter.measure
    const hostMeasure = oldWrapper[SEM_ORIGINAL]
    // 模拟旧 cleanup 已还原宿主并删 marker。
    meter.measure = hostMeasure
    if (typeof meter._sync === 'function' && oldWrapper[STOP] !== true) {
      // _sync original 可由 wrapper 语义宿主取到；这里只恢复 measure 已足够验证新装。
    }
    delete meter[TOKEN_STATE]
    const owner2 = { name: 'torn-new' }
    installTokenMeterShellGuard(meter, session, { session }, owner2, () => {})
    check('旧 cleanup 还原宿主后：新装正常接管', meter.measure !== hostMeasure)
    const measured = meter.measure(session)
    check('旧 cleanup 还原宿主后：measure 正常', typeof measured?.totalTokens === 'number')
    uninstallTokenMeterShellGuards(owner2)
  }
}


// 4) 已知边界：**旧版本闭包**在无 marker 时只 delete marker、不还原 wrapper。
// 新代码没有旧闭包的 owner/identity 信息，无法识别其 wrapper；下一次安装会把它当 original 叠一层。
// 本段把它记录为 pass（证明边界存在），新版本闭包由 probe-hmr-cleanup 覆盖为 no-op。
{
  class HmrSessions { prepare(id) { return { id } } }
  const sessions = new HmrSessions()
  const proto = Object.getPrototypeOf(sessions)
  const host = proto.prepare
  installSurfaceBody({ sessions, loader: { load() { return true }, snapshot() { return { nodes: 0, replaced: 0, ms: 0 } } }, diag: () => {} })
  const wrapper1 = proto.prepare
  delete proto[Symbol.for('dsh.sessionFirstpaint.surfaceBodyPatch')]
  installSurfaceBody({ sessions, loader: { load() { return true }, snapshot() { return { nodes: 0, replaced: 0, ms: 0 } } }, diag: () => {} })
  const wrapper2 = proto.prepare
  check('已知边界(surface): 旧闭包删 marker 后新装叠一层', wrapper2 !== wrapper1 && wrapper2 !== host)
}
{
  class HmrPersistence { async encodeMaterialization() { return Buffer.from('m') } async encodeEventBatch() { return Buffer.from('b') } }
  const p = new HmrPersistence()
  const proto = Object.getPrototypeOf(p)
  const host = proto.encodeMaterialization
  installFrameSplit({ persistence: p, diag: () => {} })
  const wrapper1 = proto.encodeMaterialization
  delete proto[Symbol.for('dsh.sessionFirstpaint.frameSplit')]
  installFrameSplit({ persistence: p, diag: () => {} })
  const wrapper2 = proto.encodeMaterialization
  check('已知边界(frame-split): 旧闭包删 marker 后新装叠一层', wrapper2 !== wrapper1 && wrapper2 !== host)
}
{
  class HmrQuery { readSurface() { return { events: [] } } readSession() { return { events: [] } } }
  const q = new HmrQuery()
  const proto = Object.getPrototypeOf(q)
  const host = proto.readSurface
  installQueryProbe({ sessionQuery: q, diag: () => {}, thresholdMs: 1 })
  const wrapper1 = proto.readSurface
  delete proto[Symbol.for('dsh.sessionFirstpaint.profile')]
  installQueryProbe({ sessionQuery: q, diag: () => {}, thresholdMs: 1 })
  const wrapper2 = proto.readSurface
  check('已知边界(query-probe): 旧闭包删 marker 后新装叠一层', wrapper2 !== wrapper1 && wrapper2 !== host)
}
console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail + ' skip=' + skipped)
process.exit(fail === 0 ? 0 : 1)