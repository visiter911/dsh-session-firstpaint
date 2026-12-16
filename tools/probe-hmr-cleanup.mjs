/**
 * probe-hmr-cleanup.mjs — 离线探针：HMR 迟到 cleanup 不得拆新一代补丁/marker。
 *
 * 覆盖 surface-body-patch、frame-split、installQueryProbe 三处：
 *  1) 旧 disposer 晚到：新 marker/wrapper 仍在、旧 cleanup no-op、不会还原宿主；
 *  2) 新 disposer 正常还原并清 marker/timer；
 *  3) 第三次安装不因旧 cleanup 删 marker 而叠 wrapper。
 */
import { installSurfaceBody } from '../lib/surface-body-patch.js'
import { installFrameSplit } from '../lib/frame-split.js'
import { installQueryProbe } from '../lib/profile.js'

let pass = 0
let fail = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
const SURFACE = Symbol.for('dsh.sessionFirstpaint.surfaceBodyPatch')
const FRAME = Symbol.for('dsh.sessionFirstpaint.frameSplit')
const PROFILE = Symbol.for('dsh.sessionFirstpaint.profile')
const diag = () => {}

// ---------- 1) surface-body-patch ----------
class FakeSessions {
  prepare(id, options) { return { id, data: {} } }
}
function fakeLoader(name) {
  return {
    name,
    load() { return true },
    snapshot() { return { nodes: 0, replaced: 0, ms: 0 } },
  }
}
{
  const sessions = new FakeSessions()
  const proto = Object.getPrototypeOf(sessions)
  const hostPrepare = proto.prepare
  const stop1 = installSurfaceBody({ sessions, loader: fakeLoader('l1'), diag, registerDataClasses: null })
  const prepareWrapped = proto.prepare
  const marker1 = proto[SURFACE]
  check('surface: 首装 wrapper 生效', prepareWrapped !== hostPrepare && marker1 !== undefined)
  const stop2 = installSurfaceBody({ sessions, loader: fakeLoader('l2'), diag, registerDataClasses: null })
  check('surface: 二装接管同一 wrapper（不叠层）', proto.prepare === prepareWrapped)
  check('surface: 二装更新 loader', proto[SURFACE]?.holder?.loader?.name === 'l2')
  stop1()
  check('surface: 旧 cleanup 晚到不还原 prepare', proto.prepare === prepareWrapped)
  check('surface: 旧 cleanup 晚到不删新 marker', proto[SURFACE] !== undefined && proto[SURFACE]?.holder?.loader?.name === 'l2')
  stop2()
  check('surface: 新 cleanup 还原宿主 prepare', proto.prepare === hostPrepare)
  check('surface: 新 cleanup 清 marker', proto[SURFACE] === undefined)
}

// 第三次安装：旧 cleanup 先到、新 marker 保留、不叠 wrapper。
{
  const sessions = new FakeSessions()
  const proto = Object.getPrototypeOf(sessions)
  const hostPrepare = proto.prepare
  const stop1 = installSurfaceBody({ sessions, loader: fakeLoader('a'), diag })
  const stop2 = installSurfaceBody({ sessions, loader: fakeLoader('b'), diag })
  const stop3 = installSurfaceBody({ sessions, loader: fakeLoader('c'), diag })
  check('surface3: 三次安装仍是同一层 wrapper', proto.prepare !== hostPrepare && proto[SURFACE]?.holder?.loader?.name === 'c')
  stop1(); stop2()
  check('surface3: 旧 cleanup 不删新 marker', proto[SURFACE] !== undefined && proto[SURFACE]?.holder?.loader?.name === 'c')
  stop3()
  check('surface3: 新 cleanup 回宿主', proto.prepare === hostPrepare && proto[SURFACE] === undefined)
}

// ---------- 2) frame-split ----------
class FakePersistence {
  async encodeMaterialization(meta, inherited, events) { return Buffer.from('host-mat') }
  async encodeEventBatch(events) { return Buffer.from('host-batch') }
}
function frameFixture() {
  const persistence = new FakePersistence()
  const proto = Object.getPrototypeOf(persistence)
  return { persistence, proto, hostMat: proto.encodeMaterialization, hostBatch: proto.encodeEventBatch }
}
{
  const { persistence, proto, hostMat } = frameFixture()
  const stop1 = installFrameSplit({ persistence, eventsPerFrame: 2, diag })
  const wrapped1 = proto.encodeMaterialization
  const stop2 = installFrameSplit({ persistence, eventsPerFrame: 2, diag })
  const wrapped2 = proto.encodeMaterialization
  check('frame: 二装产生新 wrapper', wrapped2 !== wrapped1 && wrapped2 !== hostMat)
  stop1()
  check('frame: 旧 cleanup 晚到不还原新 wrapper', proto.encodeMaterialization === wrapped2)
  check('frame: 旧 cleanup 晚到不删新 marker', proto[FRAME] === stop2)
  stop2()
  check('frame: 新 cleanup 还原宿主', proto.encodeMaterialization === hostMat)
  check('frame: 新 cleanup 清 marker', proto[FRAME] === undefined)
}
{
  const { persistence, proto, hostMat } = frameFixture()
  const stop1 = installFrameSplit({ persistence, eventsPerFrame: 2, diag })
  const stop2 = installFrameSplit({ persistence, eventsPerFrame: 2, diag })
  const stop3 = installFrameSplit({ persistence, eventsPerFrame: 2, diag })
  const wrapped3 = proto.encodeMaterialization
  check('frame3: 三装仍单层', proto[FRAME] === stop3 && wrapped3 !== hostMat)
  stop1(); stop2()
  check('frame3: 旧 cleanup 不删新 marker/不还原', proto.encodeMaterialization === wrapped3 && proto[FRAME] === stop3)
  stop3()
  check('frame3: 新 cleanup 回宿主', proto.encodeMaterialization === hostMat && proto[FRAME] === undefined)
}

// ---------- 3) profile installQueryProbe ----------
class FakeQuery {
  readSurface(id) { return { events: [] } }
  readSession(id) { return { events: [] } }
}
function queryFixture() {
  const q = new FakeQuery()
  const proto = Object.getPrototypeOf(q)
  return { q, proto, hostSurface: proto.readSurface, hostSession: proto.readSession }
}
{
  const { q, proto, hostSurface } = queryFixture()
  const stop1 = installQueryProbe({ sessionQuery: q, diag, thresholdMs: 1 })
  const wrapped1 = proto.readSurface
  const stop2 = installQueryProbe({ sessionQuery: q, diag, thresholdMs: 1 })
  const wrapped2 = proto.readSurface
  check('query: 二装产生新 wrapper', wrapped2 !== wrapped1 && wrapped2 !== hostSurface)
  stop1()
  check('query: 旧 cleanup 晚到不还原新 wrapper', proto.readSurface === wrapped2)
  check('query: 旧 cleanup 晚到不删新 marker', proto[PROFILE] === stop2)
  stop2()
  check('query: 新 cleanup 还原宿主', proto.readSurface === hostSurface)
  check('query: 新 cleanup 清 marker', proto[PROFILE] === undefined)
}
{
  const { q, proto, hostSurface } = queryFixture()
  const stop1 = installQueryProbe({ sessionQuery: q, diag, thresholdMs: 1 })
  const stop2 = installQueryProbe({ sessionQuery: q, diag, thresholdMs: 1 })
  const stop3 = installQueryProbe({ sessionQuery: q, diag, thresholdMs: 1 })
  const wrapped3 = proto.readSurface
  check('query3: 三装仍单层', proto[PROFILE] === stop3 && wrapped3 !== hostSurface)
  stop1(); stop2()
  check('query3: 旧 cleanup 不删新 marker/不还原', proto.readSurface === wrapped3 && proto[PROFILE] === stop3)
  stop3()
  check('query3: 新 cleanup 回宿主', proto.readSurface === hostSurface && proto[PROFILE] === undefined)
}

console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)