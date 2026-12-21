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
import { installWriteGuard, resetWriteChain, writeGuardStats } from "../lib/write-guard.js";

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
  check(outcome === "RESOLVED", "A1 写最终成功（未被误判超时）", outcome);
  check(timeouts === 0, "A2 未记超时", "writeChainTimeouts delta=" + timeouts);
  const forgiven = (after.writeChainStaleSettleForgiven ?? 0) - (before.writeChainStaleSettleForgiven ?? 0);
  check(forgiven >= 1, "A2b 记录了「已结算但投递推迟」的宽恕", "writeChainStaleSettleForgiven delta=" + forgiven);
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

await testSyncBlockDuringWrite();
await testRealHangStillFails();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;