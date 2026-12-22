#!/usr/bin/env node
/**
 * probe-subagent-descriptor-window：UNSHELLABLE 类型（尤其 subagent/descriptor）永不被
 * slim/windowed skeletonize；窗口化前缀后 host foldSubagentDescriptor 仍得到 identity。
 *
 * 运行：node tools/probe-subagent-descriptor-window.mjs
 */
import { pathToFileURL } from 'node:url'
import { skeletonizeEvent, slimEvent, skeletonDeclineStats, resetSkeletonDeclineStats } from '../lib/slim-events.js'
import { UNSHELLABLE_REASON_BY_TYPE } from '../lib/shell-contract.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const HOST = process.env.DSH_HOST_MODULES ?? 'G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai'
const descriptorMod = await import(pathToFileURL(HOST + '/dsh-subagent/lib/types/descriptor.js').href)
const foldSubagentDescriptor = descriptorMod.foldSubagentDescriptor

const descriptor = {
  type: 'subagent/descriptor', seq: 0, time: 1000,
  data: {
    version: 3, mode: 'continuable', provider: 'deepseek', label: 'canary',
    agentProvider: 'deepseek', agentModel: 'deepseek-chat', agentReasoningEffort: 'low',
    persona: 'canary: be careful',
    toolFilter: { allow: ['bash', 'read_file'], deny: ['write_file'] },
  },
}
const baseline = foldSubagentDescriptor([descriptor])
check(baseline !== undefined && baseline.label === 'canary', '0 真实 host fold 原始 descriptor 得到 identity', JSON.stringify(baseline))

// ---- 1. skeletonizeEvent 对 descriptor 让位，host fold 仍得到 identity ----
resetSkeletonDeclineStats()
{
  const shrunk = skeletonizeEvent(descriptor)
  check(shrunk === descriptor, '1a skeletonizeEvent(subagent/descriptor) 原样返回（不让位成壳）', '')
  const folded = foldSubagentDescriptor([shrunk])
  check(JSON.stringify(folded) === JSON.stringify(baseline), '1b 窗口化 shrink 后 host fold 仍得到 identity', JSON.stringify(folded))
  const stats = skeletonDeclineStats()
  check((stats.byCode['SFP-SLIM-UNSHELLABLE-TYPE'] ?? 0) >= 1, '1c 让位计数可见', JSON.stringify(stats.byCode))
}

// ---- 2. 所有 UNSHELLABLE 类型：skeletonizeEvent / slimEvent 都原样返回 ----
for (const type of Object.keys(UNSHELLABLE_REASON_BY_TYPE)) {
  const event = { type, seq: 1, time: 1001, data: { version: 3, nested: { a: 1 }, list: ['x'] } }
  const skeleton = skeletonizeEvent(event)
  const slim = slimEvent(event)
  check(skeleton === event && slim === event, '2 ' + type + ' 永不被 slim/skeletonize', JSON.stringify({ skeletonSame: skeleton === event, slimSame: slim === event }))
}

// ---- 3. 窗口化前缀混合场景：descriptor 在 seq0（会被清槽的前缀内），fold 仍 identity ----
{
  const events = [
    descriptor,
    { type: 'turn/start', seq: 1, time: 1002, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1003, data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
  ]
  const shrunk = events.map((event) => skeletonizeEvent(event))
  check(shrunk[0] === descriptor, '3a 前缀 seq0 descriptor 未被 skeletonize', '')
  const folded = foldSubagentDescriptor(shrunk)
  check(JSON.stringify(folded) === JSON.stringify(baseline), '3b 混合窗口化后 host fold 仍 identity', JSON.stringify(folded))
  check(shrunk[2] !== events[2], '3c 普通 user/message 仍被骨架化（非空转）', JSON.stringify(shrunk[2] === events[2]))
}

// ---- 4. 回归：普通可骨架化事件不被误伤 ----
{
  const normal = { type: 'user/message', seq: 3, time: 1004, data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'body' }] } }
  const shrunk = skeletonizeEvent(normal)
  check(shrunk !== normal && shrunk.data?.content?.[0]?.text !== 'body', '4 普通消息仍正常骨架化', JSON.stringify(shrunk.data?.content?.[0]?.text))
}

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1