#!/usr/bin/env node
/**
 * probe-writechain-syncblock（用户问题 P0）：写期间事件循环被同步阻塞（如 READSESSION
 * BODY-REPAIR 5.6s）不应让 write chain 被误判超时并 invalidate。
 *
 * 真实事故（session-firstpaint.log, UTC）：
 *   00:13:0x  WRITE-PREFLIGHT total=4     ← 写开始
 *   00:13:07  READSESSION 5634ms          ← 同步 BODY-REPAIR 阻塞事件循环
 *   00:13:08  SFP-WRITE-CHAIN-TIMEOUT waited=5000ms → invalidate
 *   00:15:28  SFP-WRITE-CHAIN-INVALIDATED 拒绝新写 ×2
 *
 * 运行：node tools/probe-writechain-syncblock.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installWriteGuard, resetWriteChain, writeGuardStats } from "../lib/write-guard.js";

const WRITE_GUARD_SRC = fileURLToPath(new URL("../lib/write-guard.js", import.meta.url));

/** 断言计数接线四要素在源码里齐备（60s 汇总周期不适合在 probe 里真等）。 */
function checkCounterWiringInSource() {
  const src = readFileSync(WRITE_GUARD_SRC, "utf8");
  const FIELD = "writeChainStaleSettleForgiven";
  return {
    init: new RegExp(FIELD + ": 0,").test(src),
    summary: new RegExp("` writeChainStaleSettleForgiven=\\$\\{stats\\.writeChainStaleSettleForgiven\\}").test(src),
    reset: new RegExp("stats\\." + FIELD + " = 0").test(src),
    gate: new RegExp("\\|\\| stats\\." + FIELD + " > 0").test(src),
  };
}

let failed = 0;
const check = (ok, name, detail) => {
  if (ok) { console.log("PASS " + name); return; }
  failed += 1;
  console.log("FAIL " + name + (detail === undefined ? "" : " :: " + String(detail)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function within(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("TIMEOUT"), ms); });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}
function blockEventLoop(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}
function install(p) {
  return installWriteGuard({ persistence: p, sessionsRoot: "", diag: () => {} });
}

// ==================== A. 事故复现：阻塞跨过看门狗 ====================
/**
 * 写盘 I/O 在同步阻塞**期间**完成，但结果投递要多走一层 setImmediate 才真正 resolve
 *（模拟真实文件写回调 → Promise 层）。看门狗 5s 与之在同一轮先后到期。
 *
 * 旧代码：定时器回调里立即判超时 → 已成功的写被误杀、整链 invalidate（红）。
 * 新代码：延后若干轮重查 `workSettlement` → 认出「已结算、只是返回得晚」→ 不判超时（绿）。
 */
async function testSyncBlockDuringWrite() {
  const id = "syncblock-a";
  resetWriteChain(id);
  const p = new (class {
    async persistBatch() {
      await sleep(100);
      await new Promise((resolve) => setImmediate(resolve));
      return undefined;
    }
    async materialize() { return undefined; }
  })();
  const stop = install(p);
  const before = writeGuardStats() ?? {};
  let outcome = "PENDING";
  const writePromise = p.persistBatch({ id }, []).then(
    () => { outcome = "RESOLVED"; },
    (error) => { outcome = "REJECTED:" + (error && error.code ? error.code : "?"); },
  );
  await sleep(2);
  blockEventLoop(5200);
  await within(writePromise, 3000);
  await sleep(50);
  const after = writeGuardStats() ?? {};
  const timeouts = (after.writeChainTimeouts ?? 0) - (before.writeChainTimeouts ?? 0);
  // 计数接线：初始 stats 里必须**已存在**该字段（而不是首次 ++ 时懒初始化）。
  const hasForgiven = Object.prototype.hasOwnProperty.call(before, "writeChainStaleSettleForgiven");
  check(hasForgiven && before.writeChainStaleSettleForgiven === 0,
    "A0w 初始 stats 含 writeChainStaleSettleForgiven=0（不是懒初始化）",
    "present=" + hasForgiven + " value=" + before.writeChainStaleSettleForgiven);
  check(outcome === "RESOLVED", "A1 写最终成功（未被误判超时）", outcome);
  check(timeouts === 0, "A2 未记超时", "writeChainTimeouts delta=" + timeouts);
  const forgiven = (after.writeChainStaleSettleForgiven ?? 0) - (before.writeChainStaleSettleForgiven ?? 0);
  // 剩余边界（2026-12-21 用户裁决）：正常收口场景**不应**再记宽恕。
  // 本场景里写已在阻塞期间结算，`Promise.race` 由 `settledWork` 正常收口（A1 = 写成功返回），
  // 看门狗从未判超时。按新语义 `raceClosed` 在 race 收口处置位，已排队的 `decide` 一律让路，
  // 既不多计 `writeChainStaleSettleForgiven`，也不多打 `SFP-WRITE-CHAIN-STALE-SETTLE`。
  // 旧期望（delta >= 1）来自上一版把判据错挂在 `settledWork.then` 上的实现，已过时；
  // 「race 尚未返回、`decide` 先发现已结算仍计数」那一支由 probe-stale-settle-race 的 C 覆盖。
  check(forgiven === 0, "A2b 正常 race 收口场景不记宽恕（迟到的 decide 让路）", "writeChainStaleSettleForgiven delta=" + forgiven);
  let next = "PENDING";
  const nextPromise = p.persistBatch({ id }, []).then(
    () => { next = "RESOLVED"; },
    (error) => { next = "REJECTED:" + (error && error.code ? error.code : "?"); },
  );
  await within(nextPromise, 3000);
  check(next === "RESOLVED", "A3 之后的新写不被 invalidated 拒绝", next);
  stop();
}

// ==================== B. 真实挂死仍然 fail-closed ====================
async function testRealHangStillFails() {
  const id = "syncblock-hang";
  resetWriteChain(id);
  const p = new (class {
    async persistBatch() { return new Promise(() => {}); }
    async materialize() { return undefined; }
  })();
  const stop = install(p);
  const before = writeGuardStats() ?? {};
  const result = await within(p.persistBatch({ id }, []).then(() => "RESOLVED", (e) => e), 7000);
  const code = typeof result === "object" && result !== null ? result.code : String(result);
  check(code === "SFP-WRITEGUARD-CHAIN-TIMEOUT", "B1 真实挂死仍报超时", String(code));
  const after = writeGuardStats() ?? {};
  const delta = (after.writeChainTimeouts ?? 0) - (before.writeChainTimeouts ?? 0);
  check(delta === 1, "B2 真实挂死记一次超时", "delta=" + delta);
  const blocked = await within(p.persistBatch({ id }, []).then(() => "RESOLVED", (e) => e), 1000);
  const bcode = typeof blocked === "object" && blocked !== null ? blocked.code : String(blocked);
  check(bcode === "SFP-WRITEGUARD-CHAIN-INVALIDATED", "B3 真实挂死后新写 fail-closed", String(bcode));
  stop();
}

// ==================== C. 计数接线：初始声明 / 汇总行 / reset 清零 ====================
async function testCounterWiring() {
  const id = "counter-wire";
  resetWriteChain(id);
  // 顺序无关设计：**先**在未触发任何宽恕时断言接线，**再**触发宽恕并验证累加。
  const p = new (class {
    async persistBatch() {
      await sleep(100);
      await new Promise((resolve) => setImmediate(resolve));
      return undefined;
    }
    async materialize() { return undefined; }
  })();
  const stop = installWriteGuard({ persistence: p, sessionsRoot: "", diag: () => {} });

  // ---- 阶段 1：宽恕尚未发生，纯静态接线 ----
  const fresh = writeGuardStats() ?? {};
  const hasKey = Object.prototype.hasOwnProperty.call(fresh, "writeChainStaleSettleForgiven");
  check(hasKey, "C0a 初始 stats 含该字段（非懒初始化）", "hasOwnProperty=" + hasKey);
  check(hasKey && fresh.writeChainStaleSettleForgiven === 0, "C0b 初始值为 0", "value=" + fresh.writeChainStaleSettleForgiven);
  const sourceOk = checkCounterWiringInSource();
  check(sourceOk.init && sourceOk.summary && sourceOk.reset && sourceOk.gate,
    "C0c 四要素接线齐全（初始 stats / 汇总行 / reset / 汇总触发条件）", JSON.stringify(sourceOk));

  // ---- 阶段 2：正常收口场景（写成功、未被判超时）⇒ 宽恕**不**累加 ----
  //
  // 与 A 段同一场景：写盘 I/O 在同步阻塞期间完成，race 由 settledWork 正常收口，
  // `decide` 属于迟到判决 ⇒ 必须让路（delta = 0）。旧期望（forgiven >= 1）已过时；
  // 真正的 stale-settle 计数（race 未返回、decide 先发现已结算）见 probe-stale-settle-race 的 C 段。
  let outcome = "PENDING";
  const writePromise = p.persistBatch({ id }, []).then(
    () => { outcome = "RESOLVED"; },
    (error) => { outcome = "REJECTED:" + (error && error.code ? error.code : "?"); },
  );
  await sleep(2);
  blockEventLoop(5200);
  await within(writePromise, 3000);
  await sleep(50);
  const after = writeGuardStats() ?? {};
  const forgiven = after.writeChainStaleSettleForgiven ?? 0;
  check(outcome === "RESOLVED", "C1 宽恕场景下写成功", outcome);
  check(forgiven === 0, "C2 正常收口场景宽恕计数不累加（delta=0）", "forgiven=" + forgiven);
  check((after.writeChainTimeouts ?? 0) === 0, "C2b 宽恕不算超时（两者互斥）", "timeouts=" + after.writeChainTimeouts);
  stop();

  // ---- 阶段 3：新窗口（重新安装）计数归零 ----
  const p2 = new (class {
    async persistBatch() { return undefined; }
    async materialize() { return undefined; }
  })();
  const stop2 = installWriteGuard({ persistence: p2, sessionsRoot: "", diag: () => {} });
  const next = writeGuardStats() ?? {};
  check(next.writeChainStaleSettleForgiven === 0, "C3 新窗口计数从 0 起", "value=" + next.writeChainStaleSettleForgiven);
  stop2();
}

await testSyncBlockDuringWrite();
await testRealHangStillFails();
await testCounterWiring();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;