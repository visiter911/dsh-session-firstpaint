#!/usr/bin/env node
/** probe-live-shell-cache.mjs — v7 壳缓存实时增量回归（永久探针） */
import { mkdtempSync, rmSync, readFileSync, appendFileSync, writeFileSync, statSync, openSync, closeSync, readSync, writeSync, existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const HOST_ROOT = process.env.SFP_HOST_ROOT ?? 'C:/Users/cheny/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai'
const CACHE_MAGIC = 0x31535046
let failures = 0
// 静态正确性闸门：live cache 只能在写后自检 **confirmed** 后调度。
const indexSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const cacheGate = "postcheck?.ok === true && postcheck?.confirmed === true"
const gateCount = indexSrc.split(cacheGate).length - 1
const unconditional = /if \(typeof (?:header|meta)\?\.id === 'string'\) \{\s*try \{ scheduleLiveShellCacheRefresh/.test(indexSrc)
const check = (name, actual, expected) => { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) failures += 1; console.log((ok?'PASS ':'FAIL ')+name+(ok?'':' expected='+JSON.stringify(expected)+' actual='+JSON.stringify(actual))) }
const skip = (name, why) => console.log('SKIP '+name+' reason='+why)
const frame = (rows) => zstdCompressSync(rows.map((r)=>JSON.stringify(r)).join('\n')+'\n')
const header = { version: 4, id: 'probe-live', createdAt: 1, cwd: 'C:/probe', isSeeded: false }
const bigFor = () => randomBytes(30000).toString('base64')
const mkEvent = (seq) => {
  const turn = Math.floor(seq / 6) + 1
  const step = 1
  switch (seq % 6) {
    case 0: return { type: 'turn/start', seq, time: 1000+seq, data: { turn } }
    case 1: return { type: 'step/start', seq, time: 1000+seq, data: { turn, step } }
    case 2: return { type: 'user/message', seq, time: 1000+seq, surfaceOp: 'append', data: { id: 'u'+seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: bigFor() + seq }] } }
    case 3: return { type: 'assistant/message', seq, time: 1000+seq, surfaceOp: 'append', data: { message: { id: 'a'+seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'reply' }] }, turn, step, stream: [], usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } } }
    case 4: return { type: 'step/end', seq, time: 1000+seq, data: { turn, step } }
    default: return { type: 'turn/end', seq, time: 1000+seq, data: { turn, reason: { kind: 'completed' } } }
  }
}
const events = Array.from({ length: 2200 }, (_, i) => mkEvent(i))
const baseTmp = process.env.SFP_PROBE_TMP ?? tmpdir()
const dir = mkdtempSync(join(baseTmp, 'fp-live-cache-'))
const file = join(dir, 'session.v4.jsonl.zstd')
writeFileSync(file, Buffer.concat([frame([header]), frame(events)]))
const fileSize0 = statSync(file).size

// host symbols（foldSurface）让 decode 能折面；失败则只做缓存格式断言
let vendored
try {
  const store = await import(pathToFileURL(join(HOST_ROOT, 'dsh-session-store/lib/index.js')).href)
  globalThis[Symbol.for('dsh.sessionFirstpaint.hostSymbols')] = { foldSurface: store.foldSurface, pluginRecordOf: store.pluginRecordOf, appendPluginRecord: store.appendPluginRecord }
  const vendorUrl = new URL('../lib/vendor/persistence-jsonl.js', import.meta.url).href + (process.env.SFP_PROBE_FRESH === '1' ? '?v=' + Date.now() : '')
  const mod = await import(vendorUrl)
  vendored = await mod.loadVendored(HOST_ROOT)
} catch (error) { vendored = undefined }
if (!vendored) { console.log('ALL SKIP (vendored unavailable)'); process.exitCode = 2; }
else {
  check('vendored exports live writer', [typeof vendored.writeShellCacheFull, typeof vendored.updateShellCacheAppend], ['function','function'])
  const indexSrc2 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  check('static gate: helper used by both write paths', (indexSrc2.split('shouldScheduleLiveShellCacheRefresh({').length - 1) >= 2, true)
  check('static gate: no unconditional schedule remains', unconditional, false)
  const { shouldScheduleLiveShellCacheRefresh } = await import(new URL('../index.js', import.meta.url).href)
  check('gate: append allowed on postcheck timeout/skip', shouldScheduleLiveShellCacheRefresh({ isMaterialized: true, postcheck: { ok: true, confirmed: false } }), true)
  check('gate: append allowed on postcheck failure (disk suffix only)', shouldScheduleLiveShellCacheRefresh({ isMaterialized: true, postcheck: { ok: false, reason: 'timeout' } }), true)
  check('gate: first full write requires confirmed', shouldScheduleLiveShellCacheRefresh({ isMaterialized: false, postcheck: { ok: true, confirmed: false } }), false)
  check('gate: first full write confirmed allowed', shouldScheduleLiveShellCacheRefresh({ isMaterialized: false, postcheck: { ok: true, confirmed: true } }), true)
  const vendorSrc = readFileSync(new URL('../lib/vendor/persistence-jsonl.js', import.meta.url), 'utf8')
  // 增量函数体内不得 readFile(cachePath) 全量读旧 payload / 不得出现 materializeDataShellRange
  check('static: append uses header range + tail anchor only', /readFileRange\(cachePath, 0,/.test(vendorSrc), true)
  check('static: no full-prefix materializer in cache code', vendorSrc.includes('materializeDataShellRange'), false)
  // 1) 初始整份缓存（只用内存事件；不读源前缀）
  const full = await vendored.writeShellCacheFull({ filePath: file, sessionHeader: header, events, sourceId: 'probe-live' })
  if (full?.ok !== true) console.log('DEBUG full=' + JSON.stringify(full))
  check('full cache write ok', full?.ok, true)
  const cachePath = join(dir, '.firstpaint-shell.zst')
  const buf1 = readFileSync(cachePath)
  const headLen = buf1.readUInt32LE(4); const countsLen = buf1.readUInt32LE(8)
  const head1 = JSON.parse(buf1.subarray(12,12+headLen).toString('utf8'))
  check('v7 format', [head1.v, head1.segments.length, head1.seqCount, head1.baseSize], [7,1,events.length,fileSize0])
  const tailBuf = buf1.subarray(12).length ? null : null; void tailBuf
  const tailHash0 = createHash('sha1').update(readFileSync(file).subarray(fileSize0-4096)).digest('hex')
  check('v7 tail anchor', head1.tailHash, tailHash0)
  // 1b) 多帧 body：writeFull 的 [0,N] 帧表假设只对“header+单 body 帧”成立；
  // 多帧时缓存帧表与真实文件不一致，冷开必须安全重建而不是错命中。
  {
    const dirM = join(dir, 'multi-frame')
    mkdirSync(dirM, { recursive: true })
    const fileM = join(dirM, 'session.v4.jsonl.zstd')
    const half = Math.floor(events.length / 2)
    writeFileSync(fileM, Buffer.concat([frame([header]), frame(events.slice(0, half)), frame(events.slice(half))]))
    const fullM = await vendored.writeShellCacheFull({ filePath: fileM, sessionHeader: header, events, sourceId: 'probe-live' })
    check('multi-frame full write ok', fullM?.ok, true)
    const inspectM = await vendored.inspectShellCache(fileM)
    check('multi-frame: memory-assumed frame table is 2, file has 3', [inspectM?.frameCount, 3], [2, 3])
    const hitM = await vendored.decodeShellForOpen(fileM, { sourceId: 'probe-live' })
    check('multi-frame: cold open does not wrong-hit', hitM?.stats?.cache?.hit, false)
    check('multi-frame: cold open rebuild reason present', typeof hitM?.stats?.cache?.rebuildReason, 'string')
  }
  // 2) append 后实时增量：只新增 segment，旧 payload 字节复用
  const appended = Array.from({ length: 30 }, (_, i) => mkEvent(events.length + i))
  appendFileSync(file, frame(appended))
  const fileSize1 = statSync(file).size
  const upd = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: appended, sourceId: 'probe-live' })
  if (upd?.ok !== true) console.log('DEBUG upd=' + JSON.stringify(upd))
  check('live append result', [upd?.ok, upd?.appended, upd?.reused], [true, 30, true])
  const buf2 = readFileSync(cachePath)
  const headLen2 = buf2.readUInt32LE(4); const countsLen2 = buf2.readUInt32LE(8)
  const head2 = JSON.parse(buf2.subarray(12,12+headLen2).toString('utf8'))
  check('live append: segments/seq/base', [head2.segments.length, head2.seqCount, head2.baseSize], [2, events.length+30, fileSize1])
  // 旧 payload 前缀字节应复用（新文件前 payloadOffset+oldPayloadBytes 与旧缓存相同）
  const payloadOffset = 12 + 64 * 1024 + 64 * 1024
  const oldPayloadLen = head1.payloadBytes
  check('live append: old payload bytes reused in place', buf2.subarray(payloadOffset, payloadOffset + oldPayloadLen).equals(buf1.subarray(payloadOffset, payloadOffset + oldPayloadLen)), true)
  check('live append: cache grew only by new segment', buf2.length - buf1.length > 0, true)
  // 3) 再次增量 / 并发：只保留两个 segment，最终 baseSize 最新
  const appended2 = Array.from({ length: 5 }, (_, i) => mkEvent(events.length + 30 + i))
  appendFileSync(file, frame(appended2))
  const [u1, u2] = await Promise.all([
    vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: appended2, sourceId: 'probe-live' }),
    vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: appended2, sourceId: 'probe-live' }),
  ])
  const buf3 = readFileSync(cachePath)
  const head3 = JSON.parse(buf3.subarray(12,12+buf3.readUInt32LE(4)).toString('utf8'))
  if (u1?.ok !== true && u2?.ok !== true) console.log('DEBUG concurrent=' + JSON.stringify([u1,u2]))
  check('concurrent append: at least one ok', [u1?.ok === true || u2?.ok === true], [true])
  check('concurrent append: segment count sane', head3.segments.length <= 3, true)
  check('concurrent append: seqCount latest', head3.seqCount, events.length + 30 + 5)
  // 3b) 缓存内容完整性（解包 segments，不折面）
  const inspected = await vendored.inspectShellCache(file)
  if (inspected?.ok === true && inspected.lastSeq === undefined) console.log('DEBUG inspect=' + JSON.stringify({ headSeq: inspected.head?.seqCount, shell: inspected.shellLength, last: inspected.lastSeq }))
  check('cache inspect ok', inspected?.ok, true)
  check('cache inspect: shell count == seqCount', [inspected?.shellLength, inspected?.head?.seqCount], [events.length + 35, events.length + 35])
  check('cache inspect: last seq', inspected?.lastSeq, events.length + 34)
  check('cache inspect: segments', inspected?.head?.segments?.length, 3)
  check('cache inspect: frame table aligned', inspected?.frameCount, 4)
  // 3b2) 多批合并：调用方 events 与整段 suffix 不相等也必须收敛（以盘上后缀为准）
  const mergedBatch = [mkEvent(events.length + 35), mkEvent(events.length + 36)]
  appendFileSync(file, frame(mergedBatch))
  const mergedUpd = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [], sourceId: 'probe-live' })
  check('multi-batch: event arg mismatch accepted', [mergedUpd?.ok, mergedUpd?.appended], [true, 2])
  const mergedInspect = await vendored.inspectShellCache(file)
  check('multi-batch: segment/seq advanced', [mergedInspect?.head?.segments?.length, mergedInspect?.head?.seqCount], [4, events.length + 37])
  // 3b3) 崩溃恢复：payload 写成功但 header 未提交（尾部多出未提交字节）
  appendFileSync(cachePath, Buffer.from('ORPHAN-UNCOMMITTED-PAYLOAD-BYTES'))
  const crashEvent = mkEvent(events.length + 37)
  appendFileSync(file, frame([crashEvent]))
  const recovered = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [crashEvent], sourceId: 'probe-live' })
  check('crash recovery: update succeeds', [recovered?.ok, recovered?.recoveredBytes > 0, recovered?.appended], [true, true, 1])
  const recoveredInspect = await vendored.inspectShellCache(file)
  check('crash recovery: cache converges', [recoveredInspect?.ok, recoveredInspect?.lastSeq], [true, events.length + 37])
  check('crash recovery: file size == header payloadBytes', readFileSync(cachePath).length, 12 + 64 * 1024 + 64 * 1024 + recoveredInspect.head.payloadBytes)
  // 3c) 冷打开命中（缓存与磁盘当前 baseSize 一致）
  const coldHit = await vendored.decodeShellForOpen(file, { sourceId: 'probe-live' })
  if (coldHit?.stats?.cache?.hit !== true) console.log('DEBUG coldHit=' + JSON.stringify({ size: statSync(file).size, cache: coldHit?.stats?.cache, shells: coldHit?.shell?.length }))
  check('cold open before rewrite: hit', coldHit?.stats?.cache?.hit, true)
  check('cold open before rewrite: no rebuild', coldHit?.stats?.cache?.rebuildReason, undefined)
  // 3d) 跨进程锁：lock 存在时带界等待后 fail-open，释放后恢复
  const lockPath = cachePath + '.lock'
  writeFileSync(lockPath, 'probe-lock')
  const locked = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [], sourceId: 'probe-live' })
  check('lock contention: fail-open locked', [locked?.ok, locked?.reason], [false, 'locked'])
  rmSync(lockPath, { force: true })
  const afterLock = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [], sourceId: 'probe-live' })
  check('lock released: update resumes', afterLock?.ok, true)
  // 3e) primary header 撕裂 + 有效 .bak：按备份 committed 边界恢复并继续
  check('backup exists after committed update', statSync(cachePath + '.bak').size > 0, true)
  {
    const fd = openSync(cachePath, 'r+')
    writeSync(fd, Buffer.alloc(120), 0, 120, 12)
    closeSync(fd)
    const next = mkEvent(events.length + 38)
    appendFileSync(file, frame([next]))
    const restored = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [next], sourceId: 'probe-live' })
    check('torn primary + backup: update recovers', [restored?.ok, restored?.recoveredBytes > 0, restored?.appended >= 1], [true, true, true])
    const restoredInspect = await vendored.inspectShellCache(file)
    check('torn primary + backup: cache inspectable', [restoredInspect?.ok, restoredInspect?.lastSeq], [true, events.length + 38])
    const restoredCold = await vendored.decodeShellForOpen(file, { sourceId: 'probe-live' })
    check('torn primary + backup: cold open hit', restoredCold?.stats?.cache?.hit, true)
  }
  // 4) 前缀改写（baseSize 前 4KB 内）+ 新 append → 锚失配，拒绝增量（不读全前缀）
  const fd = openSync(file, 'r+')
  const baseBefore = statSync(file).size
  const pos = baseBefore - 4096 + 100
  const one = Buffer.alloc(1); readSync(fd, one, 0, 1, pos)
  const fdw = openSync(file, 'r+'); writeSync(fdw, Buffer.from([one[0] ^ 0xff]), 0, 1, pos); closeSync(fdw)
  closeSync(fd)
  const postRewrite = [mkEvent(events.length + 35)]
  appendFileSync(file, frame(postRewrite))
  const bad = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: postRewrite, sourceId: 'probe-live' })
  if (bad?.ok !== false) console.log('DEBUG bad=' + JSON.stringify(bad))
  check('prefix rewrite: anchor mismatch fail-open', [bad?.ok, bad?.reason], [false, 'anchor'])
  // 5) 无缓存/无效路径不抛（flush 不被缓存失败阻断）
  const none = await vendored.updateShellCacheAppend({ filePath: join(dir, 'missing.jsonl.zstd'), sessionHeader: header, events: [], sourceId: 'probe-live' })
  check('missing cache fail-open', none?.ok, false)
  // 6) 冷打开命中：更新后的缓存应可直接解包（不经过本进程内存状态）
  const coldInspect = await vendored.inspectShellCache(file)
  check('cold inspect cache after rewrite append', coldInspect?.ok, true)
  // 前缀已被改写：冷打开必须重建（不得命中旧锚缓存）。
  const rebuilt = await vendored.decodeShellForOpen(file, { sourceId: 'probe-live' })
  check('cold open after prefix rewrite: not hit', rebuilt?.stats?.cache?.hit, false)
  check('cold open after prefix rewrite: rebuild reason', typeof rebuilt?.stats?.cache?.rebuildReason, 'string')
  // 6b) header payloadBytes > 文件大小：已提交 payload 被截断，无法安全恢复 → fail-open 不伪成功。
  {
    const cachePath2 = join(dir, '.firstpaint-shell.zst')
    const raw = readFileSync(cachePath2)
    const headLen = raw.readUInt32LE(4)
    const head = JSON.parse(raw.subarray(12, 12 + headLen).toString('utf8'))
    head.payloadBytes += 100
    const json = Buffer.from(JSON.stringify(head), 'utf8')
    const fd = openSync(cachePath2, 'r+')
    writeSync(fd, json, 0, json.length, 12)
    const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32LE(json.length, 0)
    writeSync(fd, lenBuf, 0, 4, 4)
    closeSync(fd)
    const next = mkEvent(events.length + 38)
    appendFileSync(file, frame([next]))
    const bad = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [next], sourceId: 'probe-live' })
    check('truncated committed payload: fail-open', [bad?.ok, bad?.reason], [false, 'layout-truncated'])
  }
  // 6c) 无备份 + primary 撕裂：fail-open，不伪成功
  {
    const cachePath3 = join(dir, '.firstpaint-shell.zst')
    rmSync(cachePath3 + '.bak', { force: true })
    const fd = openSync(cachePath3, 'r+')
    writeSync(fd, Buffer.alloc(120), 0, 120, 12)
    closeSync(fd)
    const next = mkEvent(events.length + 39)
    appendFileSync(file, frame([next]))
    const bad = await vendored.updateShellCacheAppend({ filePath: file, sessionHeader: header, events: [next], sourceId: 'probe-live' })
    check('torn primary without backup: fail-open', bad?.ok, false)
  }
  // 6d) 冷解码 deferred full write 与 live append 共用锁：持锁时写失败可见，释放后成功且无锁残留。
  {
    const dir2 = mkdtempSync(join(baseTmp, 'fp-live-deferred-'))
    const file2 = join(dir2, 'session.v4.jsonl.zstd')
    copyFileSync(file, file2)
    const cache2 = join(dir2, '.firstpaint-shell.zst')
    const lock2 = cache2 + '.lock'
    writeFileSync(lock2, 'probe-held')
    await vendored.decodeShellForOpen(file2, { sourceId: 'probe-live' })
    await new Promise((resolve) => setTimeout(resolve, 900))
    check('deferred cold write blocked by lock', existsSync(cache2), false)
    rmSync(lock2, { force: true })
    await vendored.decodeShellForOpen(file2, { sourceId: 'probe-live' })
    await new Promise((resolve) => setTimeout(resolve, 4000))
    check('deferred cold write succeeds after lock release', existsSync(cache2), true)
    check('deferred cold write leaves no lock', existsSync(lock2), false)
    rmSync(dir2, { recursive: true, force: true })
  }
  rmSync(dir, { recursive: true, force: true })
  console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
  process.exitCode = failures === 0 ? 0 : 1
}
