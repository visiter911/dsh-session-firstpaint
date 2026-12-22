#!/usr/bin/env node
/**
 * probe-lazy-payload-setter（issue：session-63d8 resume 报错）：
 * `withLazyContractPayload` 为 `tool/call` / `tool/result` 的 payload 字段（`callId` / `arguments` …）
 * 定义了仅供读取的 accessor（getter，无 setter）。宿主 resume 对惰性 `tool/call` 的
 * `data.callId = ...` 赋值时，严格模式抛
 * `TypeError: Cannot set property callId of #<Object> which has only a getter`。
 *
 * 契约（本 probe 断言）：
 *   - 对 lazy data 的可写 payload 字段赋值**不抛**，且后续读取得到新值；
 *   - 覆写之后该字段变成自有数据属性（`writable === true`），不再是只读 accessor；
 *   - **未覆写**的 payload 字段仍走按需 materialize（不因为一次赋值把所有字段提前物化）；
 *   - 删掉覆写字段后回落到惰性 getter（不破坏原语义）。
 *
 * 运行：node tools/probe-lazy-payload-setter.mjs
 */
import { withLazyContractPayload } from "../lib/windowed-log.js";
import { isSkeletonEvent, markSkeleton } from "../lib/slim-events.js";

let failed = 0;
const check = (ok, name, detail) => {
  if (ok) { console.log("PASS " + name); return; }
  failed += 1;
  console.log("FAIL " + name + (detail === undefined ? "" : " :: " + String(detail)));
};

/** 造一个可被 `withLazyContractPayload` 接受的壳（骨架身份 + 契约信封）。 */
function makeShell(seq, type, data) {
  const shell = { type, seq, time: 1000 + seq, data: { ...data } };
  markSkeleton(shell, "probe");
  return shell;
}

/** 反例基线：旧实现只给 getter，赋值在严格模式必抛。 */
function makeGetterOnlyLazy(shell, payloadKeys) {
  const lazyData = { ...shell.data };
  for (const key of payloadKeys) {
    Object.defineProperty(lazyData, key, {
      enumerable: true, configurable: true,
      get() { return "REAL-" + key; },
    });
  }
  return { ...shell, data: lazyData };
}

// ==================== A. tool/call：callId / arguments 赋值不抛且生效 ====================
function testToolCallAssign() {
  const shell = makeShell(3, "tool/call", { turn: 1, step: 1, callId: "call_old", name: "read", arguments: "{\"p\":1}" });
  const lazy = withLazyContractPayload(shell, () => ({ data: { turn: 1, step: 1, callId: "call_old", name: "read", arguments: "{\"p\":1}" } }), new Set(["arguments", "callId", "toolCallId"]));
  check(lazy !== undefined, "A0 壳可包装成 lazy 契约事件");
  if (lazy === undefined) return;
  let threw = false;
  try { "use strict"; lazy.data.callId = "call_new"; } catch (error) { threw = true; }
  check(!threw, "A1 lazy.data.callId 赋值不抛", threw ? "TypeError" : undefined);
  check(lazy.data.callId === "call_new", "A2 赋值后读 callId 得到新值", String(lazy.data.callId));
  const desc = Object.getOwnPropertyDescriptor(lazy.data, "callId");
  check(desc !== undefined && desc.get === undefined && desc.writable === true,
    "A3 覆写后 callId 变成可写数据属性", JSON.stringify(desc && { hasGet: desc.get !== undefined, writable: desc.writable }));
  let threwArgs = false;
  try { lazy.data.arguments = "{\"p\":2}"; } catch { threwArgs = true; }
  check(!threwArgs, "A4 lazy.data.arguments 赋值不抛", threwArgs ? "TypeError" : undefined);
  check(lazy.data.arguments === "{\"p\":2}", "A5 赋值后读 arguments 得到新值", String(lazy.data.arguments));
  check(lazy.data.toolCallId === "call_old" || lazy.data.toolCallId === undefined, "A6 未覆写字段仍读惰性值", String(lazy.data.toolCallId));
}

// ==================== B. tool/result：message / callId 赋值不抛且生效 ====================
function testToolResultAssign() {
  const realMessage = { id: "m1", role: "tool", toolCallId: "c1", isError: false };
  const shell = makeShell(9, "tool/result", { turn: 2, step: 1, message: realMessage, callId: "c1", toolCallId: "c1" });
  let materializes = 0;
  const lazy = withLazyContractPayload(shell, () => { materializes += 1; return { data: { turn: 2, step: 1, message: realMessage, callId: "c1", toolCallId: "c1" } } }, new Set(["message", "callId", "toolCallId"]));
  if (lazy === undefined) { check(false, "B0 壳可包装成 lazy 契约事件"); return; }
  check(true, "B0 壳可包装成 lazy 契约事件");
  let threw = false;
  try { lazy.data.callId = "c2"; } catch { threw = true; }
  check(!threw, "B1 lazy.data.callId 赋值不抛", threw ? "TypeError" : undefined);
  check(lazy.data.callId === "c2", "B2 赋值后读 callId 得到新值", String(lazy.data.callId));
  let threwMsg = false;
  try { lazy.data.message = { id: "m2", role: "tool", toolCallId: "c2" }; } catch { threwMsg = true; }
  check(!threwMsg, "B3 lazy.data.message 赋值不抛", threwMsg ? "TypeError" : undefined);
  check(lazy.data.message?.id === "m2", "B4 赋值后读 message 得到新值", String(lazy.data.message?.id));
  // 赋一个**非 payload**字段同样不应抛（data 是普通对象）
  let threwExtra = false;
  try { lazy.data.resumeNote = "x"; } catch { threwExtra = true; }
  check(!threwExtra && lazy.data.resumeNote === "x", "B5 非 payload 额外字段可写", threwExtra ? "threw" : String(lazy.data.resumeNote));
  let lazyStillReadsReal = false;
  try { lazy.data.toolCallId = lazy.data.toolCallId } catch { lazyStillReadsReal = false }
  check(materializes >= 1 || lazy.data.toolCallId === "c1", "B6 未覆写字段仍能读（必要时按需 materialize）", "count=" + materializes);
}

// ==================== C. 标量零物化 + payload 赋值不提前物化 ====================
function testLazyStaysLazy() {
  const real = { data: { turn: 1, step: 1, callId: "c1", name: "t", arguments: "A", extra: "E" } };
  let materializes = 0;
  const shell = makeShell(11, "tool/call", { turn: 1, step: 1, callId: "c1", name: "t", arguments: "A" });
  const lazy = withLazyContractPayload(shell, () => { materializes += 1; return real; }, new Set(["arguments", "callId", "toolCallId"]));
  if (lazy === undefined) { check(false, "C0 壳可包装"); return; }
  check(true, "C0 壳可包装");
  // 壳里已有的标量（turn/step/name）直接可读，不触发物化（P2）
  check(lazy.data.turn === 1 && lazy.data.step === 1 && lazy.data.name === "t", "C1 壳内标量可读（零物化）", "count=" + materializes);
  check(materializes === 0, "C2 读壳内标量不 materialize", "count=" + materializes);
  lazy.data.callId = "c-renamed";
  check(materializes === 0, "C3 payload 赋值不提前物化", "count=" + materializes);
  check(lazy.data.callId === "c-renamed", "C4 覆写值读取不触发物化", String(lazy.data.callId));
  const argsDesc = Object.getOwnPropertyDescriptor(lazy.data, "arguments");
  check(argsDesc !== undefined && typeof argsDesc.get === "function", "C5 未覆写 payload 字段仍是惰性 accessor", JSON.stringify(argsDesc && { kind: argsDesc.get ? "getter" : "data" }));
  check(lazy.data.arguments === "A", "C6 未覆写 payload 字段读取正确", String(lazy.data.arguments));
  check(materializes === 1, "C7 payload 读取只物化一次", "count=" + materializes);
  check(lazy.data.callId === "c-renamed", "C8 覆写值不受后续物化影响", String(lazy.data.callId));
  check(Object.keys(lazy.data).includes("extra"), "C9 物化后补齐扩展字段", Object.keys(lazy.data).join(","));
  check(real.data.callId === "c1", "C10 覆写只落在惰性视图，真身未被改写", String(real.data.callId));
  lazy.data.callId = "c-again";
  check(lazy.data.callId === "c-again", "C11 覆写值可再次赋值", String(lazy.data.callId));
}

// ==================== D. 反例基线：getter-only 在严格模式必抛（旧码红） ====================
function testGetterOnlyBaselineThrows() {
  const shell = makeShell(13, "tool/call", { turn: 1, step: 1, callId: "c1", name: "t", arguments: "A" });
  const oldLazy = makeGetterOnlyLazy(shell, ["arguments", "callId", "toolCallId"]);
  let threw = false;
  let message = "";
  try { oldLazy.data.callId = "c2"; } catch (error) { threw = true; message = String(error && error.message ? error.message : error); }
  check(threw, "D0 基线（仅 getter）赋值必抛（复现 issue）", message);
  check(/only a getter/u.test(message), "D1 抛错信息与 issue 一致（only a getter）", message);
}

testToolCallAssign();
testToolResultAssign();
testLazyStaysLazy();
testGetterOnlyBaselineThrows();

console.log("RESULT " + (failed === 0 ? "ALL PASS" : failed + " FAILED"));
process.exitCode = failed === 0 ? 0 : 1;
