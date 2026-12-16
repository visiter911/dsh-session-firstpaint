/**
 * probe-require-torn.mjs — 离线探针：requireStoredLog 壳路径的 torn-tail 透传/回退。
 *
 * 覆盖：
 *  1) 壳解码返回 artifact 带 tornTruncateTo/recoveredTail → stored 完整透传；
 *  2) 壳解码抛 SHELLSCAN-TORN → 回退宿主完整 require，拿到 torn 字段（不 append 到残帧后）；
 *  3) 正常完整日志：无 torn 字段、recoveredTail=[]，其它 shell 错误仍 fail-closed；
 *  4) 用 stored.tornTruncateTo 做 resume 截断：残帧字节被丢弃、新事件接在有效边界后。
 */
import { installProfile } from '../lib/profile.js'

let pass = 0
let fail = 0
const rows = []
function check(name, ok, detail) {
  if (ok) { pass += 1; rows.push('  OK   ' + name) } else { fail += 1; rows.push('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
const header = { id: 'sess-torn', version: 4, createdAt: 1_760_000_000_000, cwd: 'G:/x' }
const event0 = { type: 'turn/start', seq: 0, time: 1_760_000_000_001, data: { turn: 0 } }
const recovered = { type: 'turn/start', seq: 1, time: 1_760_000_000_002, data: { turn: 1 } }
class FakePersistence {
  constructor() {
    this.hostRequireCalls = 0
    this.hostDeepCalls = 0
    this.mode = 'normal'
    this.hostStored = {
      status: 'current',
      meta: header,
      inheritedEventCount: 0,
      eventState: 'shared-frozen',
      events: [event0],
      revision: 'rev-host',
      tornTruncateTo: 7,
      recoveredTail: [recovered],
    }
  }
  async findLog(id) { return { sourcePath: '/fake/' + id + '.jsonl.zstd', currentPath: '/fake/' + id + '.jsonl.zstd' } }
  async stat(id) { return { header, revision: 'rev-' + id, sizeBytes: 128 } }
  async open(id, access, options) {
    const stored = await this.requireStoredLog(id, options?.signal)
    return { id, access, state: { primed: stored, cursor: 0, materialized: true }, read() { return { eventState: stored.eventState, events: [] } }, close() {} }
  }
  async requireStoredLog(id) {
    this.hostRequireCalls += 1
    return this.hostStored
  }
  async readStoredLog(path, expectedId) {
    this.hostDeepCalls += 1
    return this.hostStored
  }
}
const persistence = new FakePersistence()
const shellResults = new Map()
async function shellDecode(filePath, options) {
  const id = String(options?.sourceId ?? '')
  const mode = persistence.mode
  if (mode === 'throw-torn') {
    const error = new Error('torn tail frame at byte 7')
    error.code = 'SHELLSCAN-TORN'
    throw error
  }
  if (mode === 'throw-other') {
    const error = new Error('shell fold broken')
    error.code = 'SHELLFOLD-BROKEN'
    throw error
  }
  const shell = [event0]
  const artifact = { header, shell, stats: {} , eventState: 'shared-frozen' }
  if (mode === 'success-torn') {
    artifact.tornTruncateTo = 13
    artifact.recoveredTail = [recovered]
    artifact.stats.tornTruncateTo = 13
  }
  shellResults.set(id, artifact)
  return artifact
}
const stop = installProfile({ persistence, diag: () => {}, thresholdMs: 1, shellDecode })
// 让调用栈命中 SHELL_ALLOW（readColdSessionLog）。
async function readColdSessionLog(p, id) { return await p.requireStoredLog(id) }
function resumeAppend(stored, bytes, event) {
  let prefix = bytes
  if (typeof stored.tornTruncateTo === 'number') prefix = prefix.subarray(0, stored.tornTruncateTo)
  return Buffer.concat([prefix, Buffer.from(JSON.stringify(event) + '\n', 'utf8')])
}

// 1) 壳成功返回 torn 字段 → stored 透传（不能写死 recoveredTail:[]）。
{
  persistence.mode = 'success-torn'
  const stored = await readColdSessionLog(persistence, 'sess-success')
  check('success-torn: tornTruncateTo 透传', stored.tornTruncateTo === 13, String(stored.tornTruncateTo))
  check('success-torn: recoveredTail 透传', Array.isArray(stored.recoveredTail) && stored.recoveredTail[0] === recovered)
  const before = Buffer.from('valid-prefix!', 'utf8')
  const after = resumeAppend(stored, Buffer.concat([before, Buffer.from('TORN-GARBAGE', 'utf8')]), event0)
  check('success-torn: resume 截到有效边界', after.subarray(0, before.length).equals(before) && after.length === before.length + Buffer.byteLength(JSON.stringify(event0) + '\n'))
  check('success-torn: 残帧字节不再存在', !after.toString('utf8').includes('TORN-GARBAGE'))
}

// 2) 壳抛 SHELLSCAN-TORN → 回退宿主完整 require，torn 字段来自宿主。
{
  persistence.mode = 'throw-torn'
  const callsBefore = persistence.hostRequireCalls
  const stored = await readColdSessionLog(persistence, 'sess-fallback')
  check('throw-torn: 回退宿主 require 一次', persistence.hostRequireCalls === callsBefore + 1, 'calls=' + (persistence.hostRequireCalls - callsBefore))
  check('throw-torn: 宿主 tornTruncateTo 透传', stored.tornTruncateTo === 7, String(stored.tornTruncateTo))
  check('throw-torn: 宿主 recoveredTail 透传', Array.isArray(stored.recoveredTail) && stored.recoveredTail[0] === recovered)
}

// 3) 正常完整日志：无 torn 字段，recoveredTail 为空数组；其它 shell 错误仍 fail-closed。
{
  persistence.mode = 'normal'
  const stored = await readColdSessionLog(persistence, 'sess-normal')
  check('normal: 无 tornTruncateTo', stored.tornTruncateTo === undefined)
  check('normal: recoveredTail 为空数组', Array.isArray(stored.recoveredTail) && stored.recoveredTail.length === 0)
  persistence.mode = 'throw-other'
  const callsBefore = persistence.hostRequireCalls
  let otherError
  try { await readColdSessionLog(persistence, 'sess-other') } catch (error) { otherError = error }
  check('其它 shell 错误 fail-closed', otherError !== undefined && persistence.hostRequireCalls === callsBefore)
}

// 4) 正常写路径/并发去重不回归：正常 stored 可直接用于 resume append。
{
  persistence.mode = 'normal'
  const stored = await readColdSessionLog(persistence, 'sess-concurrent-1')
  const before = Buffer.from('clean-prefix', 'utf8')
  const after = resumeAppend(stored, before, event0)
  check('normal: resume append 不截断正常前缀', after.subarray(0, before.length).equals(before) && after.length === before.length + Buffer.byteLength(JSON.stringify(event0) + '\n'))
  const [a, b] = await Promise.all([
    readColdSessionLog(persistence, 'sess-concurrent-2'),
    readColdSessionLog(persistence, 'sess-concurrent-2'),
  ])
  check('并发 shell require 均成功', a !== undefined && b !== undefined)
}

stop?.()
console.log(rows.join('\n'))
console.log('\nRESULT pass=' + pass + ' fail=' + fail)
process.exit(fail === 0 ? 0 : 1)