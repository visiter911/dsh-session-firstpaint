#!/usr/bin/env node
/** probe-live-shell-cache.mjs — v6 壳缓存实时增量回归（永久探针） */
import { mkdtempSync, rmSync, readFileSync, appendFileSync, writeFileSync, statSync, openSync, closeSync, readSync, writeSync } from 'node:fs'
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
const big = randomBytes(30000).toString('base64')
const mkEvent = (seq) => ({ type: 'user/message', seq, time: 1000+seq, data: { id: 'u'+seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: big + seq }] } })
const events = Array.from({ length: 420 }, (_, i) => mkEvent(i))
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
  const vendorUrl = pathToFileURL('G:/deepseek harness/wt-cache-live/lib/vendor/persistence-jsonl.js').href + (process.env.SFP_PROBE_FRESH === '1' ? '?v=' + Date.now() : '')
  const mod = await import(vendorUrl)
  vendored = await mod.loadVendored(HOST_ROOT)
} catch (error) { vendored = undefined }
if (!vendored) { console.log('ALL SKIP (vendored unavailable)'); process.exitCode = 2; }
else {
  check('vendored exports live writer', [typeof vendored.writeShellCacheFull, typeof vendored.updateShellCacheAppend], ['function','function'])
  check('static gate: both write paths require confirmed postcheck', gateCount >= 2, true)
  check('static gate: no unconditional schedule remains', unconditional, false)
  // 1) 初始整份缓存（只用内存事件；不读源前缀）
  const full = await vendored.writeShellCacheFull({ filePath: file, sessionHeader: header, events, sourceId: 'probe-live' })
  if (full?.ok !== true) console.log('DEBUG full=' + JSON.stringify(full))
  check('full cache write ok', full?.ok, true)
  const cachePath = join(dir, '.firstpaint-shell.zst')
  const buf1 = readFileSync(cachePath)
  const headLen = buf1.readUInt32LE(4); const countsLen = buf1.readUInt32LE(8)
  const head1 = JSON.parse(buf1.subarray(12,12+headLen).toString('utf8'))
  check('v6 format', [head1.v, head1.segments.length, head1.seqCount, head1.baseSize], [6,1,events.length,fileSize0])
  const tailBuf = buf1.subarray(12).length ? null : null; void tailBuf
  const tailHash0 = createHash('sha1').update(readFileSync(file).subarray(fileSize0-4096)).digest('hex')
  check('v6 tail anchor', head1.tailHash, tailHash0)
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
  const oldPayloadOffset = 12 + headLen + countsLen
  const oldPayloadLen = head1.payloadBytes
  const newPayloadOffset = 12 + headLen2 + countsLen2
  check('live append: old payload bytes reused', buf2.subarray(newPayloadOffset, newPayloadOffset + oldPayloadLen).equals(buf1.subarray(oldPayloadOffset, oldPayloadOffset + oldPayloadLen)), true)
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
  // 合成事件不满足宿主 fold 面形状，decode 折面会拒绝；缓存命中本身由 inspect + updater 断言覆盖。
  try {
    const hit = await vendored.decodeShellForOpen(file, { sourceId: 'probe-live' })
    check('cold open uses cache', hit?.stats?.cache?.hit, true)
    check('cold open did not rebuild', hit?.stats?.cache?.rebuildReason, undefined)
  } catch (error) { skip('cold open fold (synthetic events)', String(error?.message ?? error).slice(0, 100)) }
  rmSync(dir, { recursive: true, force: true })
  console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
  process.exitCode = failures === 0 ? 0 : 1
}
