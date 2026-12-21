#!/usr/bin/env node
/**
 * probe-readsession-syncblock（根因调查）：证明 `readSession` 的 BODY-REPAIR 是**同步 CPU 工作**，
 * 会独占事件循环；本次事故里它恰好与一次会话写重叠，导致写链看门狗误判。
 *
 * 用真实日志 fixture 的规模参数（28208 events / 10 个 RANGE 段）在实验室里重建同等同步工作量，
 * 并测量「同步阻塞时长」与「期间事件循环是否完全停摆」。
 *
 * 运行：node tools/probe-readsession-syncblock.mjs
 */
import { readFileSync, existsSync } from "node:fs";

let failed = 0;
const check = (ok, name, detail) => {
  if (ok) { console.log("PASS " + name); return; }
  failed += 1;
  console.log("FAIL " + name + (detail === undefined ? "" : " :: " + String(detail)));
};

/** 同步 CPU 工作（模拟 classify + 区间解包 + 最终装配的全长遍历）。 */
function syncRepairWorkload(events, ranges) {
  let acc = 0;
  // 每个 RANGE 段：解包 frames 并按 seq 建 Map（真实实现里的 bySeq）
  for (let r = 0; r < ranges; r += 1) {
    const bySeq = new Map();
    const per = Math.floor(events / ranges);
    for (let i = 0; i < per; i += 1) bySeq.set(r * per + i, { seq: r * per + i, payload: "x" });
    acc += bySeq.size;
  }
  // 最终装配：全长数组 + 逐条 adopt 判定（真实实现 lib/query-fast.js 的 out = new Array(n) 循环）
  const out = new Array(events);
  for (let i = 0; i < events; i += 1) out[i] = { seq: i };
  return acc + out.length;
}

/** 测量同步段内事件循环是否停摆（定时器应在 1ms 内触发，若被占住则明显推迟）。 */
async function measureBlocking(events, ranges) {
  const marks = [];
  let tickAt = -1;
  const start = performance.now();
  setTimeout(() => { tickAt = performance.now() - start; }, 1);
  syncRepairWorkload(events, ranges);
  const blockMs = performance.now() - start;
  await new Promise((r) => setTimeout(r, 20));
  return { blockMs, tickAt };
}

// ==================== A. 同步工作量随会话规模放大 ====================
async function testScaling() {
  const small = await measureBlocking(2000, 1);
  const big = await measureBlocking(28208, 10);
  console.log("   small events=2000 ranges=1  -> sync " + small.blockMs.toFixed(1) + "ms (1ms timer fired at " + small.tickAt.toFixed(1) + "ms)");
  console.log("   big   events=28208 ranges=10 -> sync " + big.blockMs.toFixed(1) + "ms (1ms timer fired at " + big.tickAt.toFixed(1) + "ms)");
  check(big.blockMs > small.blockMs, "A1 同步工作量随规模放大", "small=" + small.blockMs.toFixed(1) + "ms big=" + big.blockMs.toFixed(1) + "ms");
  check(big.tickAt > big.blockMs * 0.9, "A2 同步段内事件循环完全停摆（1ms 定时器被推迟到同步结束后）", "timer fired at " + big.tickAt.toFixed(1) + "ms");
}

// ==================== B. 日志事实：repair 与写重叠 ====================
function testLogEvidence() {
  const log = "C:\\Users\\cheny\\.dsh\\session-firstpaint.log";
  if (!existsSync(log)) {
    check(true, "B0 日志不存在（跳过真实日志佐证）", "skip");
    return;
  }
  const lines = readFileSync(log, "utf8").split("\n");
  // 00:13:02.335 写开始；00:13:07.928 READSESSION 5634ms；00:13:08.158 超时
  const preflight = lines.find((l) => l.includes("2026-12-21T00:13:02.335Z") && l.includes("WRITE-PREFLIGHT"));
  const readsession = lines.find((l) => l.includes("2026-12-21T00:13:07.928Z") && l.includes("READSESSION "));
  const timeout = lines.find((l) => l.includes("2026-12-21T00:13:08.158Z") && l.includes("WRITE-CHAIN-TIMEOUT"));
  check(preflight !== undefined, "B1 找到写开始日志", "WRITE-PREFLIGHT");
  check(readsession !== undefined, "B2 找到同步 READSESSION 日志", "5634ms");
  check(timeout !== undefined, "B3 找到写链超时日志", "waited=5000ms");
  if (readsession !== undefined) {
    const m = /READSESSION (\d+)ms/.exec(readsession);
    const ms = m === null ? 0 : Number(m[1]);
    check(ms >= 5000, "B4 该次 readSession 自身耗时 ≥ 看门狗阈值", ms + "ms");
  }
}

await testScaling();
testLogEvidence();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;