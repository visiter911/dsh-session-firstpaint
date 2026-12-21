#!/usr/bin/env node
/**
 * probe-readsession-yield（根因层）：大会话 `readSession` 的 BODY-REPAIR 不应一次同步占住事件循环。
 *
 * 事故：28208 events、repair 全同步 ⇒ READSESSION 5634ms；同时段有一次会话写，
 *      写的结果投递被推迟 ⇒ 写链 watchdog 误判超时并 invalidate。
 *
 * 判据：
 *  A. repair 期间 1ms 定时器的「最坏推迟」必须远小于 readSession 总时长（旧实现 = 总时长）。
 *  B. readSession 仍返回同一契约（events 真数组、长度一致、seq 连续、壳已回填）。
 *  C. 端到端：repair 与一次会话写重叠时，写不被误判超时、链不被 invalidate。
 *
 * 运行：node tools/probe-readsession-yield.mjs
 */
const queryFastUrl = new URL("../lib/query-fast.js", import.meta.url).href + (process.env.SFP_PROBE_FRESH === "1" ? "?v=" + Date.now() : "");
const { installQueryFastPath } = await import(queryFastUrl);
const { installWriteGuard, resetWriteChain, writeGuardStats } = await import(new URL("../lib/write-guard.js", import.meta.url).href);

let failed = 0;
const check = (ok, name, detail) => {
  if (ok) { console.log("PASS " + name); return; }
  failed += 1;
  console.log("FAIL " + name + (detail === undefined ? "" : " :: " + String(detail)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const msg = (seq, text) => ({ type: "assistant/message", seq, time: 1, data: { message: { id: "m" + seq, role: "assistant", source: { kind: "assistant", provider: "p", model: "m" }, content: [{ type: "text", text }] }, stream: [] } });
const weak = (seq) => msg(seq, "");
const struct = (seq) => ({ type: "step/start", seq, time: 1, data: { turn: 1, step: 1 } });
const real = (seq) => msg(seq, "real-" + seq);

/** 大会话：每 3 条一个弱壳，其余结构事件（规模对齐事故 28208）。 */
function makeEvents(total) {
  const out = [];
  for (let i = 0; i < total; i += 1) out.push(i % 3 === 0 ? weak(i) : struct(i));
  return out;
}

/** 按 seq 区间回填的读面（只读候选区间，不做全前缀扫描）。 */
function makeReader() {
  const ranges = [];
  const reader = (_session, from, to) => {
    ranges.push([from, to]);
    const out = [];
    for (let seq = from; seq < to; seq += 1) out.push(real(seq));
    return out;
  };
  return { reader, ranges };
}

function makeQuery(events) {
  const loaded = { header: { id: "s-big" }, inheritedEventCount: 0, events, snapshot: () => events };
  class Corpus { async load() { return loaded; } }
  class Query {
    constructor() { this._ctx = { sessions: { get: () => undefined } }; this._corpus = new Corpus(); }
    async readSession() { return { original: true }; }
  }
  return new Query();
}

/** 在 readSession 运行期间测量 1ms 定时器的推迟量。 */
async function measureTimerDuring(readFn) {
  const delays = [];
  let running = true;
  let expectAt = performance.now() + 1;
  const startedAt = performance.now();
  const tick = () => {
    if (!running) return;
    delays.push(performance.now() - expectAt);
    expectAt = performance.now() + 1;
    setTimeout(tick, 1);
  };
  setTimeout(tick, 1);
  const result = await readFn();
  const totalMs = performance.now() - startedAt;
  running = false;
  await sleep(20);
  const worst = delays.length === 0 ? Infinity : Math.max(...delays);
  return { totalMs, worst, ticks: delays.length, result };
}

async function withHarness(events, fn) {
  const { reader, ranges } = makeReader();
  const query = makeQuery(events);
  const stop = installQueryFastPath({
    sessionQuery: query,
    persistence: {},
    rangeReader: reader,
    snapshotSessionEvent: (e) => JSON.parse(JSON.stringify(e)),
    diag: () => {},
  });
  await sleep(20);
  try { return await fn(query, { ranges }); } finally { stop(); }
}

// ==================== A. repair 期间事件循环不被整段吞掉 ====================
async function testRepairYields() {
  await withHarness(makeEvents(28208), async (query, { ranges }) => {
    const m = await measureTimerDuring(() => query.readSession("s-big"));
    console.log("   readSession total=" + m.totalMs.toFixed(1) + "ms ticks=" + m.ticks + " worstTimerDelay=" + m.worst.toFixed(1) + "ms ranges=" + ranges.length);
    check(ranges.length > 0, "A0 确实走了 BODY-REPAIR 区间回填", "ranges=" + ranges.length);
    check(m.totalMs > 50, "A0b 规模足以产生可测耗时", m.totalMs.toFixed(1) + "ms");
    check(m.worst < m.totalMs * 0.5, "A1 定时器最坏推迟远小于 repair 总时长", "worst=" + m.worst.toFixed(1) + "ms total=" + m.totalMs.toFixed(1) + "ms");
    check(m.worst < 100, "A1b 最坏推迟 < 100ms（不再出现数百毫秒停摆）", "worst=" + m.worst.toFixed(1) + "ms");
    check(m.ticks >= 2, "A2 repair 期间事件循环至少跑了 2 轮定时器", "ticks=" + m.ticks);
  });
}

// ==================== B. 契约不变 ====================
async function testContract() {
  await withHarness(makeEvents(3000), async (query) => {
    const snapshot = await query.readSession("s-big");
    check(snapshot !== undefined && Array.isArray(snapshot.events), "B1 events 为真数组（契约）", typeof snapshot?.events);
    check(snapshot.events.length === 3000, "B2 events 长度一致", snapshot.events?.length);
    const seqsOk = snapshot.events.every((e, i) => e && e.seq === i);
    check(seqsOk, "B3 seq 连续未错位", seqsOk);
    // 弱壳只出现在 i%3===0 的槽位；其余是结构事件，保持原样。
    const shellSlots = snapshot.events.filter((e, i) => i % 3 === 0);
    const allReal = shellSlots.every((e) => e.type === "assistant/message" && e.data.message.content[0].text !== "");
    check(allReal, "B4 弱壳已回填为真身", shellSlots.length + " 个壳槽位，全部非空=" + allReal);
    const second = await query.readSession("s-big");
    check(second.events === snapshot.events, "B5 重复读命中 memo，返回同一数组", second.events === snapshot.events);
  });
}

// ==================== C. 端到端：repair 与写重叠时写不被误杀 ====================
async function testWriteNotInvalidated() {
  const events = makeEvents(28208);
  const { reader } = makeReader();
  const query = makeQuery(events);
  const stopQ = installQueryFastPath({ sessionQuery: query, persistence: {}, rangeReader: reader, snapshotSessionEvent: (e) => JSON.parse(JSON.stringify(e)), diag: () => {} });
  await sleep(20);
  // 写盘替身：I/O 完成后还要走一层 setImmediate 才 resolve（真实写回调链）。
  const p = new (class {
    async persistBatch() { await new Promise((r) => setImmediate(r)); return undefined; }
    async materialize() { return undefined; }
  })();
  resetWriteChain("s-big");
  const stopW = installWriteGuard({ persistence: p, sessionsRoot: "", diag: () => {} });
  const before = writeGuardStats() ?? {};
  let outcome = "PENDING";
  const write = p.persistBatch({ id: "s-big" }, []).then(
    () => { outcome = "RESOLVED"; },
    (e) => { outcome = "REJECTED:" + (e && e.code); },
  );
  // 写进行中立刻跑大会话 repair（真实事故的重叠形态）。
  await query.readSession("s-big");
  await write;
  const after = writeGuardStats() ?? {};
  const timeouts = (after.writeChainTimeouts ?? 0) - (before.writeChainTimeouts ?? 0);
  check(outcome === "RESOLVED", "C1 repair 期间发起并完成的写没有被误判超时", outcome);
  check(timeouts === 0, "C2 未记写链超时", "delta=" + timeouts);
  stopW();
  stopQ();
}

await testRepairYields();
await testContract();
await testWriteNotInvalidated();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;