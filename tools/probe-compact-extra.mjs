#!/usr/bin/env node
/**
 * probe-compact-extra：compact-log usage/time 保真回归。
 * 1) 小数 timeBase 不得污染整数列（epoch 差分只在差值是安全整数时启用）；
 * 2) usageOfAssistant 兼容真实 stream chunk 形态；
 * 3) usage 窄整数列对小数/负数/NaN/>2^32 不得截断。
 *
 * 运行：node tools/probe-compact-extra.mjs
 */
import { CompactLog } from '../lib/compact-log.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const equal = (a, b) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b)

// ---- 1. 小数 timeBase + 整数/小数/负数/大数数据列 ----
const N = 100
const BASE = 1000.5
const events = []
for (let i = 0; i < N; i += 1) {
  events.push({
    type: 'custom/event', seq: i, time: BASE + i,
    data: { n: 1000 + i, dec: 1000.25 + i, neg: -i, big: 3000000000 + i },
  })
}
// usage 事件（真实 provider stream chunk）
const chunkUsage = { inputTokens: 11, outputTokens: 22, cacheReadTokens: 33, totalTokens: 66 }
const attemptUsage = { inputTokens: 7, outputTokens: 8, totalTokens: 15 }
events.push({
  type: 'assistant/message', seq: N, time: BASE + N,
  data: {
    message: { id: 'm-chunk', role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'hi' }] },
    stream: [{ type: 'chunk', chunk: { type: 'usage', usage: chunkUsage } }],
  },
})
events.push({
  type: 'assistant/attempt', seq: N + 1, time: BASE + N + 1,
  data: {
    turn: 1, step: 1,
    stream: [{ type: 'chunk', chunk: { type: 'usage', usage: attemptUsage } }],
  },
})
// 非常规 usage：小数/负数/NaN/>2^32/额外字段
const weirdUsage = {
  inputTokens: 1.5, outputTokens: -2, totalTokens: Number.NaN,
  cacheReadTokens: 2 ** 33, cacheWriteTokens: 5,
}
events.push({
  type: 'assistant/message', seq: N + 2, time: BASE + N + 2,
  data: {
    usage: weirdUsage,
    message: { id: 'm-weird', role: 'assistant', source: { kind: 'assistant', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'x' }] },
  },
})
const log = CompactLog.fromEvents(events)
const view = log.asView()

let timeBad = 0
let nBad = 0
let decBad = 0
let negBad = 0
let bigBad = 0
for (let i = 0; i < N; i += 1) {
  const got = view[i]
  if (got?.time !== BASE + i) timeBad += 1
  if (got?.data?.n !== 1000 + i) nBad += 1
  if (got?.data?.dec !== 1000.25 + i) decBad += 1
  if (got?.data?.neg !== -i) negBad += 1
  if (got?.data?.big !== 3000000000 + i) bigBad += 1
}
check(timeBad === 0, '1a 小数 timeBase 下 event.time 全部精确', 'bad=' + timeBad)
check(nBad === 0, '1b 小数 timeBase 下整数数据列全部精确（不再被截断）', 'bad=' + nBad)
check(decBad === 0 && negBad === 0 && bigBad === 0, '1c 小数/负数/大数数据列保真', JSON.stringify({ decBad, negBad, bigBad }))

// ---- 2. usageOfAssistant 真实 chunk 形态 ----
const chunkEvent = view[N]
check(equal(chunkEvent?.data?.usage, chunkUsage), '2a assistant/message 从 stream chunk 提取 usage', JSON.stringify(chunkEvent?.data?.usage))
const attemptEvent = view[N + 1]
const attemptStream = attemptEvent?.data?.stream
check(Array.isArray(attemptStream) && equal(attemptStream[0]?.chunk?.usage, attemptUsage),
  '2b assistant/attempt 从 stream chunk 提取并还原 usage', JSON.stringify(attemptStream))

// ---- 3. 非常规 usage 不被窄列截断 ----
const weirdEvent = view[N + 2]
const gotUsage = weirdEvent?.data?.usage
check(gotUsage !== undefined && Object.is(gotUsage.inputTokens, 1.5) && Object.is(gotUsage.outputTokens, -2),
  '3a 小数/负数 usage 保真', JSON.stringify(gotUsage))
check(Object.is(gotUsage?.totalTokens, Number.NaN) && gotUsage?.cacheReadTokens === 2 ** 33,
  '3b NaN/>2^32 usage 保真', JSON.stringify(gotUsage))
check(gotUsage?.cacheWriteTokens === 5, '3c 额外字段仍在 extras', JSON.stringify(gotUsage))

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1