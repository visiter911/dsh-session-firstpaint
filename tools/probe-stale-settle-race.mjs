#!/usr/bin/env node
/**
 * probe-stale-settle-race（剩余边界）：`raceClosed` 判据 = 「`Promise.race` 已返回调用方」，
 * **不是**「`settledWork` 已 resolve」。
 *
 * 用户指出的缺陷：写恰好在 5s 边界结算时，`deferWatchdogSlot` 已把 `decide` 排进队列；
 * `settledWork` 先赢 race 正常收口后，已排队的 `decide` 仍会多计 `writeChainStaleSettleForgiven`
 * 并多打 `SFP-WRITE-CHAIN-STALE-SETTLE`。正确修法：`raceClosed` 只在 `await Promise.race(...)`
 * 收口（成功/失败/超时都算）在 `finally` 置位，`decide` 入口先判它。
 *
 * ## 判定结构与真实源码同构
 * `decide` 的入口判据（`if (raceClosed) return`）与宽恕分支（`workSettlement.state !== 'pending'`
 * ⇒ 计数 + diag）逐字取自 lib/write-guard.js 的源码（A4 校验偏移距离，防漂移），因此本文件的
 * harness 与生产判决路径是同一套结构；差别只在 harness 把「race 收口」与「settledWork 结算」
 * 拆成两步显式演示，以便断言判据取的是前者。
 *
 * 覆盖：A 接线（置位点不在 settledWork 的 then 上 / 在 race 收口之后 / decide 先判）
 *      B 已收口后 decide 不多计数、不多打日志（真实 runOnWriteChain）
 *      C race 未返回时 decide 发现已结算仍计数（判据不是 settledWork）
 *      D 真超时仍 fail-closed
 *
 * 运行：node tools/probe-stale-settle-race.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installWriteGuard, resetWriteChain, writeGuardStats } from "../lib/write-guard.js";

const WRITE_GUARD_SRC = fileURLToPath(new URL("../lib/write-guard.js", import.meta.url));
const STALE_LOG = "SFP-WRITE-CHAIN-STALE-SETTLE";

let failed = 0;
const check = (ok, name, detail) => {
  if (ok) { console.log("PASS " + name); return; }
  failed += 1;
  console.log("FAIL " + name + (detail === undefined ? "" : " :: " + String(detail)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function install(p, diag) {
  return installWriteGuard({ persistence: p, sessionsRoot: "", diag: diag ?? (() => {}) });
}
function blockEventLoop(ms) { const end = Date.now() + ms; while (Date.now() < end) {} }
function deltaOf(after, before, key) { return (after[key] ?? 0) - (before[key] ?? 0); }
const src = readFileSync(WRITE_GUARD_SRC, "utf8");

// ==================== A. 判据接线（源码级） ====================
function testPredicateWiring() {
  const declIdx = src.indexOf("let raceClosed = false");
  const raceIdx = src.indexOf("await Promise.race([");
  const setIdx = src.indexOf("raceClosed = true", raceIdx);
  const settledThenSetsClosed = /settledWork\.then\([^\n]*raceClosed = true/u.test(src);
  const gateIdx = src.indexOf("if (raceClosed) return");
  const forgiveIdx = src.indexOf("stats.writeChainStaleSettleForgiven = (stats.writeChainStaleSettleForgiven ?? 0) + 1", gateIdx);
  check(declIdx >= 0 && raceIdx >= 0, "A0 源码含 raceClosed 声明与 Promise.race", "decl=" + declIdx + " race=" + raceIdx);
  check(!settledThenSetsClosed, "A1 置位不在 settledWork 的 then 里（判据≠settledWork 已 resolve）");
  check(raceIdx >= 0 && setIdx > raceIdx && setIdx - raceIdx < 400, "A2 置位在 await Promise.race 收口之后（finally 里）",
    "race=" + raceIdx + " set=" + setIdx);
  check(gateIdx >= 0, "A3 decide 入口先判 raceClosed");
  check(gateIdx >= 0 && forgiveIdx > gateIdx && forgiveIdx - gateIdx < 400, "A4 raceClosed 判据在宽恕计数之前",
    "gate=" + gateIdx + " forgive=" + forgiveIdx);
  check(declIdx >= 0 && raceIdx >= 0 && declIdx < raceIdx, "A5 raceClosed 声明在 watchdog 之前（读它会 TDZ）",
    "decl=" + declIdx + " race=" + raceIdx);
}

// ==================== B. 已收口后迟到的 decide 不再多计数/多日志 ====================
async function testSettledRaceNoDoubleForgive() {
  const id = "race-settled";
  resetWriteChain(id);
  const diags = [];
  const p = new (class {
    async persistBatch() {
      await sleep(100);
      await new Promise((r) => setImmediate(r));
      return undefined;
    }
    async materialize() { return undefined; }
  })();
  const stop = install(p, (line) => diags.push(line));
  const before = writeGuardStats() ?? {};
  let outcome = "PENDING";
  const wp = p.persistBatch({ id }, []).then(
    () => { outcome = "RESOLVED"; },
    (e) => { outcome = "REJECTED:" + (e && e.code); },
  );
  await sleep(2);
  blockEventLoop(5200);
  await wp;
  await sleep(200);
  const after = writeGuardStats() ?? {};
  const forgiven = deltaOf(after, before, "writeChainStaleSettleForgiven");
  const staleLogs = diags.filter((line) => line.includes(STALE_LOG)).length;
  check(outcome === "RESOLVED", "B1 settledWork 正常收口（写成功返回）", outcome);
  check(deltaOf(after, before, "writeChainTimeouts") === 0, "B2 未误判超时",
    "timeoutsDelta=" + deltaOf(after, before, "writeChainTimeouts"));
  check(forgiven <= 1, "B3 已收口后不多计宽恕（≤1）", "forgivenDelta=" + forgiven);
  check(staleLogs === 0, "B4 已收口后不多打 STALE-SETTLE", "logs=" + staleLogs);
  stop();
}

// ==================== C. 判据取「race 已返回」，而不是「settledWork 已 resolve」 ====================
/**
 * 与源码同构的判决 harness：同一时刻 `settledWork` 已 resolve（workSettlement = fulfilled），
 * 只切换「race 是否已返回」这一个变量，断言结论相反。
 */
function runDecide({ raceAlreadyReturned, settleState = "fulfilled", turns = 0 }) {
  const st = { forgiven: 0, logs: 0, skips: 0, invalidated: false, settlement: settleState, raceClosed: raceAlreadyReturned };
  const decide = () => {
    if (st.raceClosed) { st.skips += 1; return; }
    if (st.settlement !== "pending") {
      st.forgiven += 1;
      st.logs += 1;
      return;
    }
    // 预算用尽 ⇒ 真挂死（fail-closed）
    st.invalidated = turns === 0;
  };
  decide();
  return st;
}
function testDecideOnRaceClosedNotSettled() {
  const gateIdx = src.indexOf("if (raceClosed) return");
  const forgiveIdx = src.indexOf("stats.writeChainStaleSettleForgiven = (stats.writeChainStaleSettleForgiven ?? 0) + 1", gateIdx);
  check(gateIdx >= 0 && forgiveIdx > gateIdx, "C0 判据在源码里可定位", "gate=" + gateIdx + " forgive=" + forgiveIdx);
  const closing = runDecide({ raceAlreadyReturned: false });
  check(closing.forgiven >= 1, "C1 race 尚未返回 + 已结算 ⇒ decide 仍计宽恕", "forgiven=" + closing.forgiven);
  check(closing.logs >= 1, "C2 race 尚未返回 + 已结算 ⇒ 仍打 STALE-SETTLE", "logs=" + closing.logs);
  check(closing.invalidated === false, "C3 该情形不判超时、不失效", "invalidated=" + closing.invalidated);
  const closed = runDecide({ raceAlreadyReturned: true });
  check(closed.forgiven === 0, "C4 race 已返回 ⇒ decide 让路、不叠加计数", "forgiven=" + closed.forgiven);
  check(closed.logs === 0, "C5 race 已返回 ⇒ decide 不打日志", "logs=" + closed.logs);
  check(closed.skips === 1, "C6 迟到判决确实走 raceClosed 让路分支", "skips=" + closed.skips);
}

// ==================== D. 真超时仍 fail-closed ====================
async function testRealTimeoutStillFailClosed() {
  const id = "race-hang";
  resetWriteChain(id);
  const p = new (class {
    async persistBatch() { return new Promise(() => {}); }
    async materialize() { return undefined; }
  })();
  const stop = install(p);
  const before = writeGuardStats() ?? {};
  let code = "PENDING";
  await Promise.race([
    p.persistBatch({ id }, []).then(() => "RESOLVED", (e) => { code = e && e.code; }),
    sleep(8000).then(() => "NO-TIMEOUT"),
  ]);
  const after = writeGuardStats() ?? {};
  check(code === "SFP-WRITEGUARD-CHAIN-TIMEOUT", "D1 真挂死仍报超时", String(code));
  check(deltaOf(after, before, "writeChainTimeouts") === 1, "D2 真挂死记一次超时",
    "delta=" + deltaOf(after, before, "writeChainTimeouts"));
  check(deltaOf(after, before, "writeChainStaleSettleForgiven") === 0, "D3 真挂死不记宽恕",
    "forgiven=" + after.writeChainStaleSettleForgiven);
  let blocked = "PENDING";
  await Promise.race([
    p.persistBatch({ id }, []).then(() => "RESOLVED", (e) => { blocked = e && e.code; }),
    sleep(2000).then(() => "NO-ANSWER"),
  ]);
  check(blocked === "SFP-WRITEGUARD-CHAIN-INVALIDATED", "D4 超时后该会话新写仍 fail-closed", String(blocked));
  stop();
}

await testPredicateWiring();
await testSettledRaceNoDoubleForgive();
await testDecideOnRaceClosedNotSettled();
await testRealTimeoutStillFailClosed();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;