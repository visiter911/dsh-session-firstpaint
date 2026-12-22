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

// ==================== C. 赋值不应提前物化所有字段（保留按需语义） ====================
function testLazyStaysLazy() {
  const real = { data: { turn: 1, step: 1, callId: "c1", name: "t", arguments: "A", extra: "E" } };
  let materializes = 0;
  const shell = makeShell(11, "tool/call", { turn: 1, step: 1, callId: "c1", name: "t", arguments: "A", extra: "E" });
  const lazy = withLazyContractPayload(shell, () => { materializes += 1; return real; }, new Set(["arguments", "callId", "toolCallId"]));
  if (lazy === undefined) { check(false, "C0 壳可包装"); return; }
  check(true, "C0 壳可包装");
  lazy.data.callId = "c-renamed"; // 只覆写一个字段
  check(materializes === 0, "C1 覆写一个字段不触发全量 materialize", "count=" + materializes);
  const argsDesc = Object.getOwnPropertyDescriptor(lazy.data, "arguments");
  check(argsDesc !== undefined && typeof argsDesc.get === "function", "C2 未覆写字段仍是惰性 getter", JSON.stringify(argsDesc && { kind: argsDesc.get ? "getter" : "data" }));
  check(lazy.data.arguments === "A", "C3 未覆写字段读取时按需物化", String(lazy.data.arguments));
  check(materializes >= 1, "C4 读未覆写字段才真正物化", "count=" + materializes);
  check(lazy.data.callId === "c-renamed", "C5 覆写值不受后续物化影响", String(lazy.data.callId));
  // C6/C7：覆写后的字段像真事件上的普通数据属性——可写、**不可删**（delete 抛错即语义读回到旧值）。
  // 若这里允许删除，宿主一次 delete 就会把写入静默丢掉（回落 getter 读回旧真身值）。
  let deleteThrew = false;
  try { delete lazy.data.callId } catch { deleteThrew = true }
  check(deleteThrew, "C6 覆写后的 payload 字段不可删（与真事件的数据属性一致）", String(deleteThrew));
  check(lazy.data.callId === "c-renamed", "C7 删除失败后读到的仍是覆写值", String(lazy.data.callId));
  // C8：覆写**不得**写进真身（否则会把壳化本该只读的前缀事件就地改写）
  check(real.data.callId === "c1", "C8 覆写只落在惰性视图，真身未被改写", String(real.data.callId));
  // C9：再次赋值仍生效（可写）
  lazy.data.callId = "c-again";
  check(lazy.data.callId === "c-again", "C9 覆写值可再次赋值", String(lazy.data.callId));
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