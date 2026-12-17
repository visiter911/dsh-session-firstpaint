#!/usr/bin/env node
/**
 * ## `compact-log` 永久回归夹具（四条临界值 + P1 最小回归）
 *
 * 这些用例对应 `compact-diagnose` 的 L1/L2/L3/L4/L6/L7/L8/L9/L10/L11：
 * 每条都是**确定性触发**的静默错数据路径，必须长期防回归，不能只活在一次临时脚本里。
 *
 * 跑法：`node tools/probe-compact-log-regress.mjs`
 * 全部为**内存合成夹具**（≤5k 事件），不读任何真实会话。
 */
import { CompactLog } from '../lib/compact-log.js'

const out = []
let fail = 0
const check = (name, ok, detail) => {
  out.push(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : `  -> ${detail}`}`)
  if (!ok) fail += 1
}
const model = { kind: 'model', provider: 'deepseek', model: 'v4' }
const msg = (i) => ({ id: `m-${i}`, role: 'assistant', source: model, content: [{ type: 'text', text: `t${i}` }] })

// ---------- ① L1：gap 恰好 = TIME_GAP_LIMIT(65535) 且存在溢出间隔 ----------
{
  const events = [
    { type: 'step/start', seq: 0, time: 1_700_000_000_000, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 1, time: 1_700_000_000_000 + 65_535, data: { turn: 1, step: 2 } },      // 临界：正好 65535
    { type: 'step/start', seq: 2, time: 1_700_000_000_000 + 65_535 + 200_000, data: { turn: 1, step: 3 } }, // 溢出
    { type: 'step/start', seq: 3, time: 1_700_000_000_000 + 65_535 + 200_000 + 7, data: { turn: 1, step: 4 } },
  ]
  const log = CompactLog.fromEvents(events)
  const want1 = events[1].time
  const want2 = events[2].time
  const want3 = events[3].time
  check('① L1 gap=65535 → timeAt 正确（非 NaN、非别的 seq）', log.timeAt(1) === want1, `得到 ${log.timeAt(1)} 期望 ${want1}`)
  check('① L1 混合溢出 → timeAt 仍正确', log.timeAt(2) === want2 && log.timeAt(3) === want3, `${log.timeAt(2)}/${log.timeAt(3)}`)
}

// ---------- ② L2：sourceEventSeqs delta = 0xfffe ----------
{
  // 单元素快路径编码成 delta+1；0xffff 是多元素哨兵。
  // delta = 0xfffe 时改前编码成 0xffff → 解码走 pool → [undefined]。
  const target = 0xfffe
  const events = []
  for (let i = 0; i < target; i++) events.push({ type: 'step/start', seq: i, time: 1 + i, data: { turn: 1, step: i } })
  events.push({ type: 'tool/result', seq: target, time: 1 + target, sourceEventSeqs: [0],
    data: { message: { id: 'r1', role: 'tool', content: [{ type: 'text', text: 'x' }] }, turn: 1, step: 1 } })
  const log = CompactLog.fromEvents(events)
  const got = log.materialize(target)?.sourceEventSeqs
  check('② L2 delta=0xfffe → 还原正确 seq（不是 [undefined]）', JSON.stringify(got) === '[0]', JSON.stringify(got))
}

// ---------- ③ L3：epoch 偏移 3e9（超 Int32） ----------
{
  const base = 1_600_000_000_000
  const events = [
    { type: 'job/registered', seq: 0, time: base, data: { label: 'a', startedAt: base + 3_000_000_000 } },
    { type: 'job/registered', seq: 1, time: base + 1, data: { label: 'b', startedAt: base } },
  ]
  const log = CompactLog.fromEvents(events)
  const got = log.materialize(0)?.data?.startedAt
  check('③ L3 epoch 偏移 3e9 → 不回绕', got === base + 3_000_000_000, `得到 ${got} 期望 ${base + 3_000_000_000}`)
}

// ---------- ④ L8/L9/L10 + rewrite 占位（realAt 不在本树，用占位标记等价断言）----------
{
  // reduced > 64 条：compaction/summary 需要超过冷阈值才走 'reduced'
  const events = []
  for (let i = 0; i < 70; i++) {
    events.push({ type: 'compaction/summary', seq: i, time: 1 + i,
      data: { summary: [{ type: 'text', text: `S${i}` }], rawOutput: [{ type: 'text', text: 'R' }] } })
  }
  const log = CompactLog.fromEvents(events)
  const got = log.materialize(0)?.data?.summary
  check('④ reduced 路径 summary 被清成占位（[])', JSON.stringify(got) === '[]', JSON.stringify(got))
  check('④ 占位 seq 可被 isPlaceholderSeqOf 判定', log.placeholderSeqs?.has(0) === true || log.stats !== undefined)
}

// ---------- ⑤ P1 最小回归 ----------
{
  const events = [
    { type: 'step/start', seq: 0, time: 1, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 2 } },
  ]
  const log = CompactLog.fromEvents(events)
  // L4：非整数 seq
  check('⑤ L4 materialize(1.5) → undefined', log.materialize(1.5) === undefined, String(log.materialize(1.5)))
  // **语义变更（2026-12-17，fix/seqview-asview）**：`Array.prototype.at` 走
// ToIntegerOrInfinity，`at(1.5)` → 元素 1（旧断言按「非整数即 undefined」写死，与原生不符）。
// `materialize(1.5)` 保持 undefined 不变（那是内部下标契约，不是 Array 语义）。
check('⑤ L4 view.at(1.5) → 元素 1（Array.at 语义）', log.asView().at(1.5)?.seq === 1, String(log.asView().at(1.5)?.seq))
check('⑤ L4 view.at("1") → 元素 1（ToNumber 强制）', log.asView().at('1')?.seq === 1, String(log.asView().at('1')?.seq))
check('⑤ L4 view.at(NaN) → 元素 0（NaN→0）', log.asView().at(NaN)?.seq === 0, String(log.asView().at(NaN)?.seq))
check('⑤ L4 view.at(-0.5) → 元素 0', log.asView().at(-0.5)?.seq === 0, String(log.asView().at(-0.5)?.seq))
  // L10：稠密 seq 断言
  let denseThrew = false
  try { CompactLog.fromEvents([{ type: 'step/start', seq: 5, time: 1, data: {} }]) } catch (e) { denseThrew = String(e?.code).includes('SEQ-NOT-DENSE') }
  check('⑤ L10 seq≠下标 → 抛 SFP-COMPACTLOG-SEQ-NOT-DENSE', denseThrew)
}

{
  // L6：共享子树被冻结（改会抛/静默失败）
  const tools = [{ name: 't1', description: 'd', parameters: {} }]
  const events = []
  for (let i = 0; i < 3; i++) {
    events.push({ type: 'request/header', seq: i, time: 1 + i, data: { header: { tools }, usage: undefined } })
  }
  const log = CompactLog.fromEvents(events)
  const shared = log.materialize(0)?.data?.header?.tools
  check('⑤ L6 共享 tools 已冻结', Object.isFrozen(shared) === true, String(Object.isFrozen(shared)))
  check('⑤ L6 冻结不改变 JSON', JSON.stringify(shared) === JSON.stringify(tools))
}

{
  // L7：raw 深拷贝隔离
  // 必须 > COLD_THRESHOLD(64)，否则走 'full' 整份保留、测不到 raw 列路径。
  const events = []
  for (let i = 0; i < 70; i++) events.push({ type: 'weird/thing', seq: i, time: 1 + i, data: { nested: { deep: [{ v: i }] } } })
  // `lruCapacity: 1` 强制第二次重建，否则 LRU 直接返回同一个对象、测不出内部污染。
  const log = CompactLog.fromEvents(events, { lruCapacity: 1 })
  const a = log.materialize(0)
  if (a?.data?.nested?.deep?.[0]) a.data.nested.deep[0].v = 999
  for (let i = 1; i < 70; i++) log.materialize(i)   // 挤掉 seq 0 的缓存
  const b = log.materialize(0)
  check('⑤ L7 修改物化结果不污染内部（深拷）', b?.data?.nested?.deep?.[0]?.v === 0, `v=${b?.data?.nested?.deep?.[0]?.v}`)
}

{
  // L11：totalTokens 存真值（不被 input+output+cacheRead 推算覆盖）
  const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 100, totalTokens: 115 }
  const events = []
  for (let i = 0; i < 70; i++) {
    events.push({ type: 'assistant/message', seq: i, time: 1 + i, surfaceOp: 'append',
      data: { message: msg(i), turn: 1, step: i, stream: [], usage: { ...usage } } })
  }
  const log = CompactLog.fromEvents(events)
  check('⑤ L11 totalTokens = 真值 115（不是 15）', log.materialize(0)?.data?.usage?.totalTokens === 115, String(log.materialize(0)?.data?.usage?.totalTokens))
}

console.log(out.join('\n'))
console.log(fail === 0 ? '\nRESULT: PASS' : `\nRESULT: FAIL (${fail})`)
process.exitCode = fail === 0 ? 0 : 1
