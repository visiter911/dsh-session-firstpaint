/**
 * 宿主必需字段权威表 —— host-required `event.data` contract for session events.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * A "shell" (壳) is a logged session event whose `data` body has been replaced
 * by the fields a host consumer actually reads, with payload fields reduced to
 * EMPTY PLACEHOLDERS. Whether that substitution is legal is a property of the
 * HOST, not of this plugin. Four shelling exits in this plugin used to
 * hand-write that判断 separately and drifted apart; this module is the single
 * authoritative table. Pure data plus pure functions: no host import, no
 * environment variable, no fallback policy beyond 缺就让位 (a shell that fails
 * the contract is replaced by the real event — that decision belongs to the
 * caller; this module only reports).
 *
 * THE JUDGEMENT (the only one that produces the numbers below)
 * ------------------------------------------------------------
 * A payload path is HARD when a consumer THROWS or takes a WRONG BRANCH on a
 * missing or empty value. It is SOFT when the empty placeholder is tolerated and
 * the only cost is a number becoming 0 or a display going blank. Each row cites
 * its evidence:
 *   HARD  basis 'throw'   an unprotected chain read / non-iterable spread /
 *                         `for..of` over the value / index into it;
 *         basis 'assert'  a validator rejects it (`throw`, zod parse, SessionSeq);
 *         basis 'branch'  a control-flow or state-machine branch flips;
 *         basis 'semantic' no throw, but the model-visible request changes.
 *   SOFT  the tolerance line: `?? 0`, `=== null ? 0`, `.length === 0` guard,
 *         `Array.isArray` rejection, `try/catch` returning false.
 * Empirical anchor for SOFT: with `assistant/message.message.content = []` the
 * surface yields `null` and `breakdown-projection.js:143` prices it 0 — no throw.
 *
 * TWO CONSUMER KINDS (scope of a HARD row)
 * ----------------------------------------
 * P  投影 — a fold registered in `ctx.sessionProjections`, fed only by
 *          `session.snapshotEvents()`. A P HARD row is what forces a payload
 *          read when the SNAPSHOT itself is shelled.
 * L  活日志折叠 — a fold over `session.log` (dsh-session surface / repair /
 *          request-header / tool-history, session-query extraction, subagent
 *          descriptor, format migrations, client transports). Shelling the
 *          snapshot never reaches it.
 * Every HARD row therefore declares `hardScopes`: the consumer kinds that
 * actually throw or branch on it.
 * Consequence: `assistant/message.message.content` is SOFT for P (the token
 * meter just counts 0) yet HARD for L (the surface would drop the reply from the
 * model transcript) — the two numbers in the report follow this split, and
 * `snapshotPayloadPathsOf(type)` lists exactly the rows a shelled snapshot
 * cannot satisfy.
 *
 * PORTABILITY (what decides `isShellableType`)
 * --------------------------------------------
 * A HARD row also carries `portable`:
 *   'payload' the value is bulk body — it cannot come from a column or a cheap
 *             shell, so the type must keep its real event;
 *   'shell'   the value is small/structural (a pair of sequence numbers, a
 *             boolean, a short title, an index list) that a shell can carry
 *             itself, so the type stays shellable while these paths stay
 *             REQUIRED.
 *
 * HOW THE TABLE WAS BUILT (机械核对, not enumeration from scratch)
 * ---------------------------------------------------------------
 * Rows were extracted by scanning the running host tree
 * `…/node_modules/@deepseek-ai/<pkg>/lib/**\/*.js` for property reads on
 * `event.data`, its destructuring form (`{ a, b } = event.data`) and whole-value
 * aliases (`const data = event.data; data.x`), attributed to a type through the
 * nearest `case '<type>':` / `event.type === '<type>'` guard, then judged
 * HARD/SOFT by reading the consuming function. Mandated coverage:
 * dsh-session-projection, dsh-api-session-controller, dsh-subagent, dsh-agent,
 * dsh-session, dsh-session-query, dsh-session-telemetry, dsh-token-meter,
 * dsh-compaction-image-offload, dsh-session-title, dsh-agent-instructions,
 * dsh-agent-loop. Further host packages cited where they add a path:
 * dsh-acp, dsh-sdk-jsonrpc-server, dsh-user-questions, dsh-goal, dsh-agent-team,
 * dsh-experimental-auto-review, dsh-experimental-translator, dsh-plan-mode,
 * dsh-working-directory, dsh-permission-presets, dsh-agent-preset-registry.
 * Only a plugin loaded by the active profile bundles (`dsh-base`, `dsh-web-app`)
 * may make a row HARD, with one exception: an out-of-vocabulary event type whose
 * ONLY reader is the plugin that owns it (`plugin:translator/*`) stays HARD,
 * because no other consumer can interpret that body at all. A read that exists
 * only in an unloaded experimental plugin on an in-vocabulary type is recorded
 * as SOFT with that note (`tool/ptc-dispatch-start.arguments`, read only by
 * dsh-experimental-auto-review's ledger assertion).
 *
 * PROVENANCE FORMAT
 * -----------------
 * `'<P|L> <package>/<file>:<line>'` with the `@deepseek-ai/` scope dropped,
 * e.g. `'P api-session-controller/lib/types/continuation.js:29'`. Line numbers
 * are audit anchors into the shipped build, not an ABI.
 *
 * PATH SYNTAX
 * -----------
 *   `a.b`     object property
 *   `a[]`     every element of the array at `a` (the array itself must exist)
 *   `a[].b`   property `b` of every element
 *   `*`       the whole `data` object (a spread or whole-object parse)
 * A path is PRESENT when descent succeeds and the leaf is not `undefined`
 * (`null` counts as present: several folds compare against `null`).
 *
 * @module dsh-session-firstpaint/lib/shell-contract
 */

/** Freeze every array/object member of a plain descriptor in place. */
function deepFreeze(value) {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return Object.freeze(value);
}

/**
 * Payload rows: `type -> path -> { sev, portable, basis, evidence }`.
 * `sev` is `'HARD'` or `'SOFT'`; `evidence[].code` is the verbatim statement
 * that either throws/branches (HARD) or proves tolerance (SOFT).
 */
const PAYLOAD_ROWS = {
    'user/message': {
        content: {
            sev: 'HARD', portable: 'payload', basis: 'branch', hardScopes: ['P', 'L'],
            evidence: [
                { scope: 'P', where: 'api-session-controller/lib/types/continuation.js:29', code: "(event.data.source.kind === 'user' && event.data.content.length > 0)" },
                { scope: 'L', where: 'session/lib/types/surface.js:86', code: 'return event.data;' },
                { scope: 'L', where: 'agent-instructions/lib/index.js:1425', code: 'sameContextPayload(event.data, desired)' },
            ],
        },
        source: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'agent-instructions/lib/index.js:985', code: 'typeof source === "object" && source !== null && "kind" in source && source.kind === "agent-instructions" && "changes" in source && Array.isArray(source.changes)' },
            ],
        },
    },
    'system/message': {
        message: {
            sev: 'HARD', portable: 'payload', basis: 'semantic', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:96', code: 'return event.data.message;' },
            ],
        },
        'message.content': {
            sev: 'HARD', portable: 'payload', basis: 'throw', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:94', code: 'if (event.data.message.content.length === 0)' },
            ],
        },
    },
    'developer/message': {
        message: {
            sev: 'HARD', portable: 'payload', basis: 'throw', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/tool-history.js:40', code: 'const { message, headerSeq } = event.data;' },
            ],
        },
        'message.content': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/tool-history.js:42', code: 'const additions = message.content.flatMap((block) => {' },
                { scope: 'L', where: 'session/lib/types/tool-history.js:47', code: 'throw new Error(`tool history: missing definition for ${block.toolName}`);' },
            ],
        },
    },
    'assistant/message': {
        message: {
            sev: 'HARD', portable: 'payload', basis: 'semantic', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:96', code: 'return event.data.message;' },
            ],
        },
        'message.content': {
            sev: 'HARD', portable: 'payload', basis: 'throw', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:94', code: 'if (event.data.message.content.length === 0)' },
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:143', code: 'const message = deriveEventMessage(event); const tokens = message === null ? 0 : estimateMessage(message);' },
            ],
        },
        stream: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/measurement-projection.js:61', code: 'assembleAssistantStream(event.data.stream).blocks()' },
                { scope: 'P', where: 'dsh-llm/lib/index.js:1502', code: 'for (let index = stream.length - 1; index >= 0; index -= 1)' },
            ],
        },
    },
    'assistant/attempt': {
        stream: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/turn-usage.js:18', code: 'function streamUsage(stream) { return lastAssistantStreamChunk(stream, \'usage\')?.usage; }' },
                { scope: 'P', where: 'dsh-llm/lib/index.js:1502', code: 'for (let index = stream.length - 1; index >= 0; index -= 1)' },
            ],
        },
    },
    'tool/result': {
        message: {
            sev: 'HARD', portable: 'payload', basis: 'semantic', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:99', code: 'return event.data.message;' },
            ],
        },
        'message.content': {
            sev: 'HARD', portable: 'payload', basis: 'semantic', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/surface.js:99', code: 'return event.data.message;' },
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:143', code: 'const message = deriveEventMessage(event); const tokens = message === null ? 0 : estimateMessage(message);' },
            ],
        },
    },
    'tool/call': {
        arguments: {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session-query/lib/index.js:602', code: 'return parts.map((part) => part.trim()).filter(Boolean).join("\\n");' },
            ],
        },
    },
    'todo/write': {
        // 2026-12-10 P0 裁定：`todo/write` **不许壳化**（真身保留）。
        // `data.todos[]` 是对象数组 → 壳只能给 `{}`/丢字段；宿主/投影按 `todos[].status/content`
        // 读（见下 SOFT 行）→ 壳化即静默丢任务板内容。故在 HARD 侧标一条 `*` payload 行，
        // 使 `shellClassOf('todo/write') === 'B'`（= 只有真身能满足）。
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'token-meter-audit（2026-12-10 只读核对）', code: "todo/write 的 data.todos 是对象数组，壳化后为 {} → 任务板静默丢内容" },
            ],
        },
        todos: {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session-query/lib/index.js:591', code: 'case "todo/write": return joinText(event.data.todos.flatMap((todo) => [todo.status, todo.content]));' },
            ],
        },
    },
    'turn/end': {
        'reason.error.message': {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session-query/lib/index.js:603', code: 'case "error": return joinText(["error", reason.error.message]);' },
            ],
        },
    },
    'request/header': {
        header: {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/tool-history.js:47', code: 'throw new Error(`tool history: missing definition for ${block.toolName}`);' },
                { scope: 'P', where: 'token-meter/lib/types/estimate.js:91', code: 'if (header?.tools === undefined || header.tools.length === 0) return 0;' },
            ],
        },
        'header.tools': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'session/lib/types/tool-history.js:23', code: 'const tools = event.data.header.tools ?? [];' },
                { scope: 'L', where: 'session/lib/types/tool-history.js:47', code: 'throw new Error(`tool history: missing definition for ${block.toolName}`);' },
            ],
        },
    },
    'request/context': {
        '*': {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session/lib/index.js:1710', code: 'this.contextFold = deepFreeze({ ...event.data });' },
                { scope: 'P', where: 'token-meter/lib/types/usage-projection.js:150', code: 'const contextWindow = event.data.contextWindow;' },
            ],
        },
    },
    'compaction/summary': {
        shadowedSeqs: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:122', code: 'const shadowed = new Set(event.data.shadowedSeqs);' },
            ],
        },
        shadowedRange: {
            sev: 'HARD', portable: 'shell', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:126', code: 'start: SessionSeq(event.data.shadowedRange.start),' },
                { scope: 'P', where: 'session/lib/types/types.js', code: 'if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) throw new TypeError(`SessionSeq must be a non-negative safe integer, got ${String(value)}`);' },
            ],
        },
    },
    'compaction/prune': {
        shadowedSeqs: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:121', code: "if (event.type === 'compaction/summary' || event.type === 'compaction/prune')" },
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:122', code: 'const shadowed = new Set(event.data.shadowedSeqs);' },
            ],
        },
        shadowedRange: {
            sev: 'HARD', portable: 'shell', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'token-meter/lib/types/breakdown-projection.js:126', code: 'start: SessionSeq(event.data.shadowedRange.start),' },
                { scope: 'P', where: 'session/lib/types/types.js', code: 'if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) throw new TypeError(...)' },
            ],
        },
    },
    // 2026-12-10 最终口径（中间方案）：`image/offload` **可壳化**，但壳的 `data` **只能有
    // `targets` 一个键**（宿主 `dsh-compaction-image-offload/lib/types/projection.js:16`
    // 要求 `Object.keys(data).length === 1`）。壳标记（`__sfpShell`/Symbol）因此**不许进 data**，
    // 改由 `packed-shell` 的 `shellMarkerSeqs` 旁路 + `Symbol.for('dsh.sessionFirstpaint.shellMarker')`
    // 承载（见 `packed-shell.js` 的 `applyShellMarker/restoreShellMarker`）。
    // 历史：曾一度把 `portable` 降为 `'payload'`（整类不壳化）——那是逃避，已撤销。
    'image/offload': {
        targets: {
            sev: 'HARD', portable: 'shell', basis: 'throw', hardScopes: ['L', 'P'],
            evidence: [
                { scope: 'L', where: 'token-meter/lib/types/index.js:218', code: 'const offloaded = new Map(event.data.targets.map((target) => [target.seq, new Set(target.imageIndexes)]));' },
                { scope: 'P', where: 'compaction-image-offload/lib/types/projection.js:16', code: "if (!isRecord(data) || Object.keys(data).length !== 1 || !Array.isArray(data['targets']) || data['targets'].length === 0) throw new Error('image/offload: data must contain a nonempty targets array');" },
                { scope: 'P', where: 'compaction-image-offload/lib/types/projection.js:17', code: "throw new Error('image/offload: data must contain a nonempty targets array');" },
            ],
        },
    },
    'agent/inbox/spliced': {
        inserted: {
            sev: 'HARD', portable: 'payload', basis: 'throw', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'agent-loop/lib/index.js:40', code: 'const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted);' },
                { scope: 'P', where: 'agent-loop/lib/index.js:39', code: 'throw new Error("invalid inbox splice");' },
                { scope: 'P', where: 'agent-loop/lib/index.js:43', code: 'if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);' },
            ],
        },
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'throw', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'agent-loop/lib/index.js:35', code: 'const splice = event.data;' },
                { scope: 'P', where: 'agent-loop/lib/index.js:37', code: 'const inbox = state[splice.target];' },
            ],
        },
    },
    'tool/ptc-dispatch': {
        content: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'user-questions/lib/types/projection.js:247', code: 'if (event.data.name !== ASK_USER_QUESTION_TOOL || event.data.isError || !isPendingResult(event.data.content))' },
                { scope: 'P', where: 'user-questions/lib/index.js:124', code: 'const text = content.find((block) => block.type === "text");' },
            ],
        },
        arguments: {
            sev: 'SOFT',
            evidence: [
                { scope: 'P', where: 'user-questions/lib/types/projection.js:249', code: 'const questions = questionsOf(JSON.stringify(event.data.arguments));' },
                { scope: 'L', where: 'session-query/lib/index.js:602', code: 'return parts.map((part) => part.trim()).filter(Boolean).join("\\n");' },
            ],
        },
    },
    'tool/ptc-dispatch-start': {
        arguments: {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'experimental-auto-review/lib/index.js:397', code: 'pushCall("ptc-inner", ..., json(start.event.data.arguments));' },
                { scope: 'L', where: 'experimental-auto-review/lib/index.js:291', code: '!sameJson(event.data.arguments, exec.arguments)' },
            ],
        },
    },
    'goal/change': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'goal/lib/types/fold.js:285', code: 'const change = decodeGoalChange(event.data);' },
                { scope: 'P', where: 'goal/lib/types/fold.js:288', code: 'if (change === undefined) throw new Error(`goal change at session event ${event.seq} has an invalid kind`);' },
            ],
        },
    },
    'team/task': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'agent-team/lib/types/projection.js:85', code: 'return applyTask(state, parsePersisted(event.type, teamTaskEventSchema, event.data).task);' },
                { scope: 'P', where: 'agent-team/lib/types/projection.js:29', code: 'throw new Error(`persisted Agent Teams ${type} payload is invalid`, { cause: error });' },
            ],
        },
    },
    'team/mode': {
        '*': {
            sev: 'HARD', portable: 'shell', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'agent-team/lib/types/projection.js:75', code: 'return { ...state, ...parsePersisted(event.type, teamModeSchema, event.data) };' },
            ],
        },
    },
    'session/title': {
        title: {
            sev: 'HARD', portable: 'shell', basis: 'assert', hardScopes: ['P'],
            evidence: [
                { scope: 'P', where: 'session-title/lib/types/index.js:127', code: "apply: (state, event) => (event.type === 'session/title' ? event.data.title : state)," },
                { scope: 'P', where: 'session-title/lib/types/index.js:119', code: 'const titleViewSchema = zod.string().min(1).nullable();' },
            ],
        },
        messageSeqs: {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session-title/lib/types/index.js:145', code: 'messageSeqs: event.data.messageSeqs,' },
            ],
        },
        source: {
            sev: 'SOFT',
            evidence: [
                { scope: 'L', where: 'session-title/lib/types/index.js:146', code: 'source: event.data.source,' },
            ],
        },
    },
    'subagent/descriptor': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'subagent/lib/types/descriptor.js:190', code: 'return parseSubagentDescriptor(event.data);' },
            ],
        },
    },
    'plugin:translator/request': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'experimental-translator/lib/types/storage.js:200', code: 'requests.set(record.seq, requestData(record.data));' },
                { scope: 'L', where: 'experimental-translator/lib/types/storage.js:4', code: 'if (!object(value) || ![\'provider\', \'text\', ...].every(key => typeof value[key] === \'string\')) throw invalid();' },
            ],
        },
    },
    'plugin:translator/result': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['L'],
            evidence: [
                { scope: 'L', where: 'experimental-translator/lib/types/storage.js:203', code: 'const data = record.data;' },
                { scope: 'L', where: 'experimental-translator/lib/types/storage.js:204', code: "if (!object(data) || typeof data.requestSeq !== 'number' ... || typeof data.text !== 'string') throw invalid();" },
            ],
        },
    },
    // 0.3.0 additions whose `data` shape cannot be verified from the staged packages.
    // A HARD `'*'` payload row makes `shellClassOf` = 'B' (requires the real body);
    // the explicit `UNJUDGED_TYPES` check in `checkShellContract` keeps the verdict
    // fail-closed even when `data` merely happens to be an object.
    'action-cards/decision': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['P', 'L'],
            evidence: [
                { scope: 'P', where: 'dsh-session/src/known-event-types.ts:23 (0.3.0 vocabulary)', code: "type is KNOWN but its data shape is declaration-merged outside the staged packages; no read point can be audited here" },
            ],
        },
    },
    'workspace-root/change': {
        '*': {
            sev: 'HARD', portable: 'payload', basis: 'assert', hardScopes: ['P', 'L'],
            evidence: [
                { scope: 'P', where: 'dsh-session/src/known-event-types.ts:86 (0.3.0 vocabulary)', code: "type is KNOWN but its data shape is declaration-merged outside the staged packages; no read point can be audited here" },
            ],
        },
    },
};

/**
 * Scalar read sources, by type, by path; `P`/`L` prefix as above. Scalars are
 * the shell's columns: always required, never payload, never HARD/SOFT.
 */
const SCALAR_SOURCES = {
    'user/message': {
        'source.kind': [
            'P api-session-controller/lib/index.js:2746', // 真机崩溃点 (applySessionListMetadata)
            'P api-session-controller/lib/types/list.js:31',
            'P api-session-controller/lib/types/index.js:328',
            'P session-title/lib/types/index.js:32',
            'P agent-instructions/lib/index.js:1276',
            'L api-session-controller/lib/index.js:492', // conversationContinuation
        ],
        'source.baseline': ['P agent-instructions/lib/index.js:1276'],
        'content[].type': ['P session-title/lib/types/index.js:34', 'L session-query/lib/index.js:614'],
    },
    'turn/end': {
        turn: [
            'P agent/lib/types/consumed-work.js:77', // const { turn, reason } = event.data
            'P token-meter/lib/types/turn-usage.js:145',
        ],
        'reason.kind': [
            'P api-session-controller/lib/index.js:501', // conversationContinuation
            'P api-session-controller/lib/types/continuation.js:35',
            'P subagent/lib/types/projection.js:72',
            'P session-query/lib/index.js:592', // turnEndText: reason.kind
            'P session-telemetry/lib/index.js:224',
            'L subagent/lib/index.js:2646',
        ],
        'reason.error.code': [
            'P api-session-controller/lib/types/continuation.js:35', // CONTINUABLE_FAILURES.has(reason.error.code)
        ],
    },
    'turn/start': {
        turn: [
            'P agent/lib/types/projection.js:30',
            'P agent/lib/types/consumed-work.js:58',
            'P token-meter/lib/types/turn-usage.js:137',
            'L session/lib/types/repair.js:43',
        ],
    },
    'step/start': {
        turn: ['P agent/lib/types/consumed-work.js:61', 'P token-meter/lib/types/turn-usage.js:156'],
        step: ['P token-meter/lib/index.js:546', 'L session/lib/types/repair.js:51'],
    },
    'step/end': {
        turn: ['P token-meter/lib/index.js:550', 'P token-meter/lib/types/turn-usage.js:216'],
        step: ['P token-meter/lib/index.js:550', 'P token-meter/lib/types/turn-usage.js:217'],
    },
    'assistant/message': {
        turn: ['P token-meter/lib/index.js:556', 'L session/lib/types/repair.js:107'],
        step: ['P token-meter/lib/index.js:556', 'L session/lib/types/repair.js:107'],
        usage: ['P token-meter/lib/index.js:371', 'P token-meter/lib/types/measurement-projection.js:60'],
    },
    'tool/call': {
        callId: ['L session/lib/types/repair.js:112'],
        name: ['L session-query/lib/index.js:585'],
    },
    'tool/result': {
        'message.source.callId': ['L session/lib/types/repair.js:118', 'L session/lib/index.js:883'],
        'message.isError': ['P session-telemetry/lib/index.js:223'],
        'error.name': ['L session-query/lib/index.js:588'],
        'error.code': ['L session-query/lib/index.js:589'],
        turn: ['L session/lib/types/repair.js:121'],
        step: ['L session/lib/types/repair.js:121'],
    },
    'system/message': {
        'message.role': ['L session/lib/types/surface.js:123'],
    },
    'developer/message': {
        'message.role': ['L session/lib/types/surface.js:123'],
        headerSeq: ['L session/lib/types/surface.js:269'],
    },
    'request/header': {
        'header.config.provider': ['L session-title/lib/types/index.js:401'],
        'header.config.model': ['L session-title/lib/types/index.js:402'],
        reason: ['L session/lib/types/tool-history.js:31'],
        startsSeries: ['L session/lib/types/tool-history.js:31'],
    },
    // C-R4 ②：`compaction/start|end` 的 REQUIRED 标量来源（宿主格式迁移会**抛错**校验）。
    'compaction/start': {
        compactionId: ['P session-format-v0-to-v1/lib/index.js:328', 'P session-format-v0-to-v1/lib/index.js:60'],
        turn: ['P session-format-v0-to-v1/lib/index.js:330', 'P session-format-v0-to-v1/lib/index.js:60'],
        sourceCommandId: ['P session-format-v0-to-v1/lib/index.js:329'],
    },
    'compaction/end': {
        compactionId: ['P session-format-v0-to-v1/lib/index.js:328', 'P session-format-v0-to-v1/lib/index.js:54'],
        turn: ['P session-format-v0-to-v1/lib/index.js:330', 'P session-format-v0-to-v1/lib/index.js:54'],
        sourceCommandId: ['P session-format-v0-to-v1/lib/index.js:329'],
    },
    'compaction/summary': {
        compactionId: ['P session-format-v0-to-v1/lib/index.js:338'],
        sourceCommandId: ['P session-format-v0-to-v1/lib/index.js:339'],
        'shadowedRange.start': ['P token-meter/lib/types/breakdown-projection.js:126'],
        'shadowedRange.end': ['P token-meter/lib/types/breakdown-projection.js:127'],
        shadowedTokenCount: ['P token-meter/lib/types/breakdown-projection.js:128'],
    },
    // C-R4 ②：交付确认事件（宿主 v3→v4 迁移会校验 throughSeq < seq、sessionId 非空）。
    'session-log-deepseek/delivery-accepted': {
        sessionId: ['P session-format-v3-to-v4/lib/index.js:1015', 'P session-format-v1-to-v2/lib/index.js:21'],
        throughSeq: ['P session-format-v3-to-v4/lib/index.js:1014', 'P session-format-v1-to-v2/lib/index.js:21'],
        sessionFormatVersion: ['P session-format-v3-to-v4/lib/index.js:1013', 'P session-format-v3-to-v4/lib/index.js:1492'],
    },
    'compaction/prune': {
        'shadowedRange.start': ['P token-meter/lib/types/breakdown-projection.js:126'],
        'shadowedRange.end': ['P token-meter/lib/types/breakdown-projection.js:127'],
        shadowedTokenCount: ['P token-meter/lib/types/breakdown-projection.js:128'],
    },
    'image/offload': {
        'targets[].seq': ['L compaction-image-offload/lib/types/projection.js:26'],
        'targets[].imageIndexes': ['L compaction-image-offload/lib/types/projection.js:36'],
    },
    'agent/inbox/spliced': {
        target: ['P agent-loop/lib/index.js:37'],
        start: ['P agent-loop/lib/index.js:39'],
        removedCount: ['P agent-loop/lib/index.js:38'],
    },
    'todo/write': {},
    'tool/ptc-dispatch': {
        name: ['P user-questions/lib/types/projection.js:247'],
        isError: ['P user-questions/lib/types/projection.js:247'],
        subCallId: ['P user-questions/lib/types/index.js:243'],
    },
    'tool/ptc-dispatch-start': {
        rootCallId: ['L experimental-auto-review/lib/index.js:326'],
        parentCallId: ['L experimental-auto-review/lib/index.js:329'],
        subCallId: ['L experimental-auto-review/lib/index.js:326'],
        name: ['L experimental-auto-review/lib/index.js:397'],
    },
    'request/context': {
        contextWindow: ['P token-meter/lib/types/usage-projection.js:150'],
    },
    'llm/retry': {
        turn: ['P token-meter/lib/types/turn-usage.js:204'],
        step: ['P token-meter/lib/types/turn-usage.js:205'],
    },
    'llm/retry-started': {
        turn: ['P token-meter/lib/types/turn-usage.js:163'],
        step: ['P token-meter/lib/types/turn-usage.js:166'],
    },
    'session/end-seed': {
        inherited: ['L session/lib/types/index.js:560'],
    },
    'command/run': {
        commandId: ['L sdk-jsonrpc-server/lib/index.js:46'],
        name: ['L plan-mode/lib/types/index.js:105'],
        args: ['L plan-mode/lib/types/index.js:105'],
    },
    'working-directory/change': {
        cwd: ['L working-directory/lib/index.js:57'],
    },
    'agent-preset/selected': {
        agentPreset: ['P agent-preset-registry/lib/types/session.js:24'],
    },
    'permission/preset': {
        preset: ['P permission-presets/lib/types/index.js:80'],
    },
    'sandbox/mode': {
        mode: ['P permission-presets/lib/types/index.js:82'],
    },
    'approval/policy': {
        policy: ['P permission-presets/lib/types/index.js:84'],
    },
    'model/selection': {
        '*': ['P agent/lib/types/model-selection.js:53'], // sameModelSelection(pending, event.data)
    },
    'subagent/catalog': {
        '*': ['P subagent/lib/types/catalog.js:84'], // eventDataSchema.parse(event.data)
    },
    'plan/mode': {
        active: ['P plan-mode/lib/types/index.js:106'],
    },
};

/** Host event vocabulary (`KNOWN_SESSION_EVENT_TYPES`) plus every observed type. */
const ALL_TYPES = [
    'agent-preset/selected', 'agent/inbox/spliced', 'approval/asked', 'approval/decided', 'approval/policy',
    'assistant/attempt', 'assistant/message', 'command/done', 'command/run', 'compaction/end',
    'compaction/prune', 'compaction/start', 'compaction/summary', 'deliverables/presented',
    'developer/message', 'feedback/message-delete', 'feedback/message-put', 'feedback/record', 'goal/change',
    'hook/invoked', 'hook/result', 'image/offload', 'job/registered', 'job/settled', 'llm/retry',
    'llm/retry-started', 'model/selection', 'permission/preset', 'plan/mode', 'request/context',
    'request/header', 'sandbox/mode', 'schedule/change', 'session-log-deepseek/delivery-accepted',
    'session/end-seed', 'session/title', 'session/title-llm-request', 'step/end', 'step/start',
    'subagent/catalog', 'subagent/descriptor', 'subagent/model-selection-policy', 'system/message',
    'team/member', 'team/message/delivered', 'team/message/queued', 'team/mode', 'team/task', 'todo/write',
    'tool-workflow/agent-end', 'tool-workflow/agent-start', 'tool-workflow/run-end', 'tool-workflow/run-start',
    'tool/call', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start', 'tool/result', 'turn/end', 'turn/start',
    'user/message', 'web/deepseek-search-llm-request', 'working-directory/change', 'workspace/changes',
    // 0.3.0 host vocabulary additions (`dsh-session/src/known-event-types.ts:23,86-87`).
    // Their `data` shapes are declaration-merged outside the staged 0.3.0 packages, so
    // this table cannot judge them → listed in {@link UNJUDGED_TYPES} (fail-closed).
    'action-cards/decision', 'workspace-root/change',
    // Out-of-vocabulary declaration-merged events observed in this installation.
    'plugin:translator/request', 'plugin:translator/result',
];

/**
 * Types this table **deliberately refuses to judge** (0.3.0 additions).
 *
 * Why fail-closed instead of "assume class A": `action-cards/decision` and
 * `workspace-root/change` are part of the 0.3.0 vocabulary, but their `data` shapes
 * are declared by out-of-package (declaration-merged) modules that are not part of
 * the eight staged 0.3.0 packages. Inventing payload rows from the type name would
 * be exactly the "guess by shape" the project forbids, and assuming they carry no
 * payload would let a shell drop model-visible content silently.
 *
 * Consequences (all fail-closed):
 * - `shellClassOf` → `'B'` (a HARD `'*'` payload row), so `requiresPayload` is true;
 * - `isShellableType` → false;
 * - `checkShellContract` → `{ ok: false, reason: 'unjudged-type' }`;
 * - `lib/shell-shape.js` `payloadSurfaceOf` → `unknown` (never `known-empty`).
 *
 * @type {Readonly<Record<string, string>>}
 */
export function isUnjudgedType(type) {
    return typeof type === 'string' && hasOwn(UNJUDGED_TYPES, type);
}

export const UNJUDGED_TYPES = Object.freeze({
    'action-cards/decision': '0.3.0 type; data shape not verifiable from staged host sources (declaration-merged) — keep the real event',
    'workspace-root/change': '0.3.0 type; data shape not verifiable from staged host sources (declaration-merged) — keep the real event',
});

/**
 * Scalar (column) paths per type — always REQUIRED, always shellable. A type
 * with no rows here has no host reader at all.
 */
const SCALAR_PATHS = {
    'user/message': ['source', 'source.kind', 'content[].type'],
    'system/message': ['message', 'message.role'],
    'developer/message': ['message', 'message.role', 'headerSeq'],
    'assistant/message': ['message', 'turn', 'step', 'usage'],
    'assistant/attempt': ['turn', 'step'],
    'tool/result': ['message', 'message.source.callId', 'message.isError', 'error', 'error.name', 'error.code', 'turn', 'step'],
    'tool/call': ['callId', 'name', 'turn', 'step'],
    'turn/start': ['turn'],
    'turn/end': ['turn', 'reason', 'reason.kind', 'reason.error.code'],
    'step/start': ['turn', 'step'],
    'step/end': ['turn', 'step'],
    'request/header': ['header', 'header.config', 'header.config.provider', 'header.config.model', 'header.adapterDefaults', 'reason', 'startsSeries'],
    'request/context': ['contextWindow'],
    // C-R4 ②：宿主 `session-format-v0-to-v1:326-330` 读 `compactionId`（非空字符串必填）、
    // `turn`（可空计数）、`sourceCommandId`（可选）；这里把它们补成 REQUIRED 标量，
    // 空 `data` 壳不再合法（`windowed-log.emptyDataShellAllowed` 的放行口径随之收紧）。
    'compaction/start': ['compactionId', 'turn', 'sourceCommandId'],
    'compaction/end': ['compactionId', 'turn', 'sourceCommandId'],
    'compaction/summary': ['compactionId', 'sourceCommandId', 'shadowedRange.start', 'shadowedRange.end', 'shadowedTokenCount'],
    'compaction/prune': ['shadowedRange.start', 'shadowedRange.end', 'shadowedTokenCount'],
    // C-R4 ②：`session-format-v1-to-v2:21` + `v3-to-v4:1010-1016` 读 `sessionId`/`throughSeq`/
    // `sessionFormatVersion`（前两个必填，版本号可缺省）。
    'session-log-deepseek/delivery-accepted': ['sessionId', 'throughSeq', 'sessionFormatVersion'],
    'image/offload': ['targets[].seq', 'targets[].imageIndexes'],
    'session/title': [],
    'agent/inbox/spliced': ['target', 'start', 'removedCount', 'inserted[].id', 'inserted[].source'],
    'todo/write': [],
    'tool/ptc-dispatch': ['name', 'isError', 'subCallId'],
    'tool/ptc-dispatch-start': ['rootCallId', 'parentCallId', 'subCallId', 'name'],
    'goal/change': [],
    'team/task': [],
    'team/mode': [],
    'model/selection': ['*'],
    'subagent/catalog': ['*'],
    'session/end-seed': ['inherited'],
    'llm/retry': ['turn', 'step'],
    'llm/retry-started': ['turn', 'step'],
    'command/run': ['commandId', 'name', 'args'],
    'working-directory/change': ['cwd'],
    'agent-preset/selected': ['agentPreset'],
    'permission/preset': ['preset'],
    'sandbox/mode': ['mode'],
    'approval/policy': ['policy'],
    'plan/mode': ['active'],
};

/** Expected runtime shape of one REQUIRED path; `any` = presence is enough. */
const expectations = {
    'user/message': { source: 'object', 'source.kind': 'nonempty-string', 'content[].type': 'nonempty-string', content: 'array' },
    'system/message': { message: 'object', 'message.role': 'nonempty-string', 'message.content': 'array' },
    'developer/message': { message: 'object', 'message.role': 'nonempty-string', 'message.content': 'array', headerSeq: 'seq-or-absent' },
    'assistant/message': { message: 'object', 'message.content': 'array', turn: 'seq', step: 'int', usage: 'object-or-absent' },
    'assistant/attempt': { turn: 'seq', step: 'int' },
    'tool/result': { message: 'object', 'message.content': 'array-or-null', 'message.source.callId': 'nonempty-string', 'message.isError': 'boolean-or-absent', error: 'object-or-absent', 'error.name': 'string-or-absent', 'error.code': 'string-or-absent', turn: 'seq', step: 'int' },
    'tool/call': { callId: 'nonempty-string', name: 'nonempty-string', turn: 'seq', step: 'int' },
    'turn/start': { turn: 'seq' },
    'turn/end': { turn: 'seq', reason: 'object', 'reason.kind': 'nonempty-string', 'reason.error.code': 'string-or-absent' },
    'step/start': { turn: 'seq', step: 'int' },
    'step/end': { turn: 'seq', step: 'int' },
    // 0.3.0 seed/load boundary (`dsh-session/src/validation.ts:144-161,190-209` +
    // `surface.ts:200-211`): `reason` is a REQUIRED enum, `startsSeries` may only be
    // `true`, `reasoningEffort` must be non-empty when present, `tools` must be
    // non-empty when present, `adapterDefaults` must be non-empty when present, and
    // `header.system` is forbidden. The old 0.2.2 row let every one of those pass.
    // Note: no shell path exists for `request/header` (class B + FULL_EVENT_TYPES),
    // so tightening this row cannot reject real 0.2.2 events at runtime; it only
    // stops a future caller from using this table to justify a shell the 0.3.0 host
    // would reject at seed time.
    'request/header': { header: 'object', 'header.config': 'object', 'header.config.provider': 'string-or-absent', 'header.config.model': 'string-or-absent', 'header.config.reasoningEffort': 'nonempty-string', 'header.adapterDefaults': 'nonempty-object-or-absent', reason: 'request-reason', startsSeries: 'boolean-or-absent', 'header.tools': 'nonempty-array-or-absent' },
    'request/context': { contextWindow: 'number-or-absent' },
    'compaction/start': { compactionId: 'nonempty-string', turn: 'seq-or-null', sourceCommandId: 'string-or-absent' },
    'compaction/end': { compactionId: 'nonempty-string', turn: 'seq-or-null', sourceCommandId: 'string-or-absent' },
    'compaction/summary': { compactionId: 'nonempty-string', sourceCommandId: 'string-or-absent', 'shadowedRange.start': 'seq', 'shadowedRange.end': 'seq', shadowedTokenCount: 'number-or-absent', shadowedRange: 'object' },
    'compaction/prune': { 'shadowedRange.start': 'seq', 'shadowedRange.end': 'seq', shadowedTokenCount: 'number-or-absent', shadowedRange: 'object' },
    'session-log-deepseek/delivery-accepted': { sessionId: 'nonempty-string', throughSeq: 'seq', sessionFormatVersion: 'number-or-absent' },
    'image/offload': { targets: 'nonempty-array', 'targets[].seq': 'seq', 'targets[].imageIndexes': 'nonempty-array' },
    'session/title': { title: 'nonempty-string' },
    'agent/inbox/spliced': { target: 'nonempty-string', start: 'int', removedCount: 'int-or-absent', 'inserted[].id': 'nonempty-string', 'inserted[].source': 'object-or-absent', inserted: 'array' },
    'tool/ptc-dispatch': { name: 'nonempty-string', isError: 'boolean-or-absent', subCallId: 'string-or-absent' },
    'tool/ptc-dispatch-start': { rootCallId: 'string-or-absent', parentCallId: 'string-or-absent', subCallId: 'string-or-absent', name: 'string-or-absent' },
    'goal/change': { '*': 'object' },
    'team/task': { '*': 'object' },
    'team/mode': { '*': 'object' },
    'model/selection': { '*': 'object' },
    'subagent/catalog': { '*': 'object' },
    'subagent/descriptor': { '*': 'object' },
    'plugin:translator/request': { '*': 'object' },
    'plugin:translator/result': { '*': 'object' },
    'session/end-seed': { inherited: 'boolean-or-absent' },
    'llm/retry': { turn: 'seq', step: 'int' },
    'llm/retry-started': { turn: 'seq', step: 'int' },
    'command/run': { commandId: 'string-or-absent', name: 'string', args: 'any' },
    'working-directory/change': { cwd: 'nonempty-string' },
    'agent-preset/selected': { agentPreset: 'string' },
    'permission/preset': { preset: 'string' },
    'sandbox/mode': { mode: 'string' },
    'approval/policy': { policy: 'string' },
    'plan/mode': { active: 'boolean' },
    'todo/write': {},
};

/** Paths required only when the producer used the optional branch. */
const conditionalPaths = {
    'user/message': [
        { when: (e) => e?.data?.source?.baseline === true, paths: ['source.baseline'] },
    ],
    'turn/end': [
        { when: (e) => e?.data?.reason?.kind === 'error', paths: ['reason.error.code'] },
    ],
    // 0.3.0: a present `reasoningEffort` must be a non-empty string
    // (`validation.ts:149-153`). Conditional so an absent key stays legal.
    'request/header': [
        { when: (e) => typeof e?.data?.header?.config?.reasoningEffort === 'string', paths: ['header.config.reasoningEffort'] },
    ],
};

/**
 * Paths that must be ABSENT for a shell to be legal (0.3.0 seed rules).
 * `readPath(...).present === true` is a violation.
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
const FORBIDDEN_PATHS_BY_TYPE = deepFreeze({
    // `surface.ts:204`: "must omit header.system; use system/message".
    'request/header': ['header.system'],
});

/**
 * Per-type invariants over REQUIRED (HARD+scalar) fields only; SOFT fields are
 * deliberately absent from this map.
 * @type {Readonly<Record<string, (event: unknown) => boolean>>}
 */
export const REQUIRED_INVARIANTS = Object.freeze({
    'turn/end': (e) => typeof e?.data?.reason?.kind === 'string' && e.data.reason.kind !== '',
    'user/message': (e) => Array.isArray(e?.data?.content),
    'system/message': (e) => Array.isArray(e?.data?.message?.content),
    'developer/message': (e) => Array.isArray(e?.data?.message?.content),
    'assistant/message': (e) => Array.isArray(e?.data?.message?.content),
    'tool/result': (e) => typeof e?.data?.message === 'object' && e.data.message !== null,
    'image/offload': (e) => Array.isArray(e?.data?.targets) && e.data.targets.length > 0,
    'session/title': (e) => typeof e?.data?.title === 'string' && e.data.title !== '',
    'compaction/summary': (e) => isSeq(e?.data?.shadowedRange?.start) && isSeq(e.data.shadowedRange.end),
    'compaction/prune': (e) => isSeq(e?.data?.shadowedRange?.start) && isSeq(e.data.shadowedRange.end),
    'agent/inbox/spliced': (e) => Array.isArray(e?.data?.inserted),
    'request/header': (e) => typeof e?.data?.header === 'object' && e.data.header !== null,
    'turn/start': (e) => isSeq(e?.data?.turn),
    'step/start': (e) => isSeq(e?.data?.turn) && isSeq(e.data.step),
    'step/end': (e) => isSeq(e?.data?.turn) && isSeq(e.data.step),
    'assistant/attempt': (e) => isSeq(e?.data?.turn) && isSeq(e.data.step),
    'llm/retry': (e) => isSeq(e?.data?.turn) && isSeq(e.data.step),
    'llm/retry-started': (e) => isSeq(e?.data?.turn) && isSeq(e.data.step),
});

/** Paths reported when the matching {@link REQUIRED_INVARIANTS} predicate fails. */
export const INVARIANT_PATHS_BY_TYPE = deepFreeze({
    'turn/end': ['reason.kind'],
    'user/message': ['content'],
    'system/message': ['message.content'],
    'developer/message': ['message.content'],
    'assistant/message': ['message.content'],
    'tool/result': ['message'],
    'image/offload': ['targets'],
    'session/title': ['title'],
    'compaction/summary': ['shadowedRange.start', 'shadowedRange.end'],
    'compaction/prune': ['shadowedRange.start', 'shadowedRange.end'],
    'agent/inbox/spliced': ['inserted'],
    'request/header': ['header'],
    'turn/start': ['turn'],
    'step/start': ['turn', 'step'],
    'step/end': ['turn', 'step'],
    'assistant/attempt': ['turn', 'step'],
    'llm/retry': ['turn', 'step'],
    'llm/retry-started': ['turn', 'step'],
});

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

/** Whether a value is a non-negative safe integer (host `SessionSeq`). */
function isSeq(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/** HARD payload paths of a type. */
function hardPathsOf(type) {
    const rows = PAYLOAD_ROWS[type] ?? {};
    return Object.keys(rows).filter((path) => rows[path].sev === 'HARD');
}

/** SOFT payload paths of a type. */
function softPathsOf(type) {
    const rows = PAYLOAD_ROWS[type] ?? {};
    return Object.keys(rows).filter((path) => rows[path].sev === 'SOFT');
}

/**
 * Every REQUIRED path: the scalar columns plus the HARD payload rows. A shell
 * must carry these; SOFT payload rows are allowed to be empty.
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const REQUIRED_PATHS_BY_TYPE = deepFreeze(Object.fromEntries(ALL_TYPES.map((type) => [
    type,
    [...new Set([...(SCALAR_PATHS[type] ?? []), ...hardPathsOf(type)])],
])));

/**
 * Paths a shell MAY leave empty (SOFT): the cost is a 0 count or a blank
 * display, never a throw and never a flipped branch.
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const TOLERANT_PATHS_BY_TYPE = deepFreeze(Object.fromEntries(
    ALL_TYPES.map((type) => [type, softPathsOf(type)]),
));

/**
 * HARD payload paths only — the rows that forbid a payload-less shell whenever
 * they cannot be produced from a column.
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const HARD_PATHS_BY_TYPE = deepFreeze(Object.fromEntries(
    ALL_TYPES.map((type) => [type, hardPathsOf(type)]),
));

/** Severity of every payload path: `'HARD'` or `'SOFT'`. */
export const PAYLOAD_SEVERITY_BY_TYPE = deepFreeze(Object.fromEntries(ALL_TYPES.map((type) => [
    type,
    Object.fromEntries(Object.entries(PAYLOAD_ROWS[type] ?? {}).map(([path, row]) => [path, row.sev])),
])));

/** All payload paths of a type, HARD and SOFT. */
export const PAYLOAD_PATHS_BY_TYPE = deepFreeze(Object.fromEntries(ALL_TYPES.map((type) => [
    type,
    Object.keys(PAYLOAD_ROWS[type] ?? {}),
])));

/**
 * Evidence per payload path: `{ sev, portable, basis, evidence }`, where
 * `portable` (`'payload'` | `'shell'`) exists only on HARD rows and decides
 * whether the shell can satisfy it.
 * @type {Readonly<Record<string, Readonly<Record<string, object>>>>}
 */
export const PATH_EVIDENCE_BY_TYPE = deepFreeze(Object.fromEntries(
    ALL_TYPES.map((type) => [type, PAYLOAD_ROWS[type] ?? {}]),
));

/** Provenance for every REQUIRED path (scalars + HARD payload rows). */
export const REQUIRED_PATH_SOURCES = deepFreeze(Object.fromEntries(ALL_TYPES.map((type) => {
    const merged = {};
    for (const [path, lines] of Object.entries(SCALAR_SOURCES[type] ?? {})) merged[path] = [...lines];
    for (const [path, row] of Object.entries(PAYLOAD_ROWS[type] ?? {})) {
        if (row.sev !== 'HARD') continue;
        merged[path] = [...new Set([...(merged[path] ?? []), ...row.evidence.map((item) => `${item.scope} ${item.where}`)])];
    }
    return [type, merged];
})));

/**
 * Shell class: `'B'` when a HARD row needs bulk body (the type must keep its
 * real event), `'A'` when every HARD row is scalar-portable.
 * @type {Readonly<Record<string, 'A' | 'B'>>}
 */
export const SHELL_CLASS_BY_TYPE = deepFreeze(Object.fromEntries(ALL_TYPES.map((type) => {
    const unportable = Object.entries(PAYLOAD_ROWS[type] ?? {})
        .filter(([, row]) => row.sev === 'HARD' && row.portable === 'payload');
    return [type, unportable.length > 0 ? 'B' : 'A'];
})));

/**
 * 为什么某些类型**永远不许壳化**（P0 裁定 2026-12-10，源自 `token-meter-audit` 只读核对）。
 *
 * 这些类型的 `data` 里有**嵌套对象/数组**（`goal`、`task`、`toolFilter`/`persona`、
 * `inserted`、`todos`），壳化只能给 `{}` 或丢字段 → 投影侧 schema/`decodeSnapshot` 失败，
 * 而且失败后往往**永久短路**（goal 静默死亡 / 任务板冻结 / identity 变 null）。
 * 所以不看 payload 严重度，一律保留真身；`shellClassOf` 里它们必须是 `'B'`。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const UNSHELLABLE_REASON_BY_TYPE = Object.freeze({
    // 历史：`image/offload` 曾在此（整类不壳化）。2026-12-10 中间方案撤销：宿主只要求
    // `data` 恰一个键，壳标记走 `shellMarkerSeqs` 旁路后可正常壳化 → 该类型已移出本表。
    'goal/change': 'data.goal 是嵌套对象；壳化成 {} → 宿主 decodeSnapshot 抛错并永久短路（goal 静默死亡）',
    'team/task': 'data.task 是嵌套对象；壳化成 {} → task 投影 schema 失败（任务板永久冻结）',
    'subagent/descriptor': 'toolFilter/persona 是嵌套对象；壳化成 {} → identity 变 null（客户端取不到子代理）',
    'agent/inbox/spliced': 'data.inserted 是对象数组；壳化成 {} → 消息拼接投影失败',
    'todo/write': 'data.todos 是对象数组；壳化成 {} → 任务板静默丢内容',
});

/**
 * 该类型为什么**不许壳化**（空串/`undefined` = 允许壳化）。
 *
 * @param type - session event type.
 * @returns reason string or undefined.
 */
export function unshellableReasonOf(type) {
    return typeof type === 'string' && hasOwn(UNSHELLABLE_REASON_BY_TYPE, type)
        ? UNSHELLABLE_REASON_BY_TYPE[type]
        : undefined;
}

/** Types whose inclusion rests on "未找到读取点" rather than a cited read. */
export const UNVERIFIED_TYPES = Object.freeze(ALL_TYPES.filter(
    (type) => (SCALAR_PATHS[type] ?? []).length === 0 && Object.keys(PAYLOAD_ROWS[type] ?? {}).length === 0,
));

/**
 * Descend one path expression. Element wildcards project the remaining path onto
 * every array element.
 * @param event - candidate event.
 * @param path - `a.b`, `a[]`, `a[].b`, or `*`.
 * @returns `{ present, value, brokenAt }`; `brokenAt` names the deepest chain
 *   that existed, so a missing subtree reports its container.
 */
function readPath(event, path) {
    const data = event?.data;
    if (path === '*') {
        if (data === undefined) return { present: false, value: undefined, brokenAt: '*' };
        return { present: true, value: data, brokenAt: '' };
    }
    if (data === undefined) return { present: false, value: undefined, brokenAt: path.split('.')[0] };
    let nodes = [data];
    let walked = '';
    let hitWildcard = false;
    for (const raw of path.split('.')) {
        const wildcard = raw.endsWith('[]');
        const key = wildcard ? raw.slice(0, -2) : raw;
        const where = walked === '' ? key : `${walked}.${key}`;
        const next = [];
        for (const node of nodes) {
            if (node === null || typeof node !== 'object' || !hasOwn(node, key)) {
                return { present: false, value: undefined, brokenAt: walked === '' ? key : walked };
            }
            const value = node[key];
            if (value === undefined) return { present: false, value: undefined, brokenAt: where };
            if (!wildcard) {
                next.push(value);
                continue;
            }
            if (!Array.isArray(value)) return { present: false, value, brokenAt: where };
            hitWildcard = true;
            for (let index = 0; index < value.length; index++) {
                const item = value[index];
                if (item === null || typeof item !== 'object') {
                    return { present: false, value, brokenAt: `${where}[${index}]` };
                }
                next.push(item);
            }
        }
        nodes = next;
        walked = wildcard ? `${where}[]` : where;
        if (nodes.length === 0) return { present: true, value: [], brokenAt: '' };
    }
    return { present: true, value: hitWildcard ? nodes : nodes[0], brokenAt: '' };
}

/**
 * 0.3.0 `request/header.data.reason` enum (`dsh-session/src/validation.ts:155-158`).
 * 0.2.2 rows treated the whole field as optional; under the current host an absent
 * or out-of-enum value is rejected at the seed/load boundary.
 * @type {ReadonlyArray<string>}
 */
export const REQUEST_REASON_VALUES = Object.freeze(['initial', 'resume', 'change', 'series']);

/**
 * 事件信封 `time` 的**单一判据**（0.3.0 契约）。
 *
 * 官方契约（`_stage/030/x-dsh-session/package/src/validation.ts:117-123`）：
 * `typeof time === 'number' && Number.isSafeInteger(time)` —— **没有**正数、
 * 非零或单调要求；`types.ts:504` 也只声明 `time: number`。因此 **`time: 0`
 * 合法**（不是"缺失/非法时间"）。
 *
 * 用户裁定（2026-12-14）：判据统一为 `typeof === 'number' && Number.isFinite`，
 * **不排除 0**（`Number.isFinite` 负责挡掉 `NaN`/`Infinity`/`±Infinity`；
 * 宿主 seed 边界更严的 safe-integer 由宿主自己把关，插件不重复收紧）。
 *
 * @param {unknown} time - 事件 `time`。
 * @returns {boolean} 是有限数字（含 0）则为 true。
 */
export function isValidEventTime(time) {
    return typeof time === 'number' && Number.isFinite(time);
}

/** Whether an expectation tolerates an absent path. */
function isOptionalKind(kind) {
    return kind === 'any' || kind.endsWith('-or-absent');
}

/** Whether a value satisfies one expectation name. */
function satisfies(kind, value) {
    switch (kind) {
        case 'any': return true;
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'int': return isSeq(value);
        case 'seq': return isSeq(value);
        case 'string': return typeof value === 'string';
        case 'nonempty-string': return typeof value === 'string' && value.length > 0;
        case 'boolean': return typeof value === 'boolean';
        case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
        case 'array': return Array.isArray(value);
        case 'nonempty-array': return Array.isArray(value) && value.length > 0;
        case 'array-or-null': return value === null || Array.isArray(value);
        case 'array-or-absent': return value === undefined || Array.isArray(value);
        case 'nonempty-array-or-absent': return value === undefined || (Array.isArray(value) && value.length > 0);
        case 'object-or-absent': return value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value));
        case 'nonempty-object-or-absent': return value === undefined
            || (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0);
        // 0.3.0 `request/header.data.reason` enum (`dsh-session/src/validation.ts:155-158`).
        case 'request-reason': return typeof value === 'string' && REQUEST_REASON_VALUES.includes(value);
        case 'number-or-absent': return value === undefined || (typeof value === 'number' && Number.isFinite(value));
        case 'boolean-or-absent': return value === undefined || typeof value === 'boolean';
        case 'string-or-absent': return value === undefined || typeof value === 'string';
        case 'seq-or-absent': return value === undefined || isSeq(value);
        case 'int-or-absent': return value === undefined || isSeq(value);
        // 宿主 `session-format-v0-to-v1:330` 用 `nullableValue(turn, countValue)` 校验：
        // `compaction/start|end.turn` **可以显式为 null**（真机有 5+5 条）。补这个 kind 才能
        // 既要求键存在、又不把 `null` 判成违约。
        case 'seq-or-null': return value === null || isSeq(value);
        default: return true;
    }
}

/**
 * Whether a payload-less shell may stand in for this type: true when every HARD
 * row is scalar-portable (`portable === 'shell'`), false when one HARD row needs
 * bulk body, and true for a type the table does not list (nothing reads it).
 * @param type - session event type.
 * @returns true when the shell can satisfy every HARD consumer.
 */
export function isShellableType(type) {
    if (typeof type !== 'string' || type === '') return false;
    // Fail-closed default (audit C-01): a type this table does not list is a type
    // whose consumers were never audited. "Nothing reads it" is an assumption the
    // 0.3.0 vocabulary additions already falsified once; never shell on it.
    if (!hasOwn(SHELL_CLASS_BY_TYPE, type)) return false;
    if (hasOwn(UNJUDGED_TYPES, type)) return false;
    return SHELL_CLASS_BY_TYPE[type] === 'A';
}

/**
 * Shell class of a type.
 * @param type - session event type.
 * @returns `'A'`, `'B'`, or `undefined` for a type outside the table.
 */
export function shellClassOf(type) {
    return typeof type === 'string' && hasOwn(SHELL_CLASS_BY_TYPE, type) ? SHELL_CLASS_BY_TYPE[type] : undefined;
}

/**
 * Whether a type has a HARD row that only the real body can satisfy.
 * @param type - session event type.
 * @returns true for class B.
 */
export function requiresPayload(type) {
    return shellClassOf(type) === 'B';
}

/**
 * Whether a HARD row of this type is consumed by a registered projection, i.e.
 * whether shelling the SNAPSHOT must read the payload back from disk.
 * @param type - session event type.
 * @returns true when a HARD row has P scope.
 */
export function projectionNeedsPayload(type) {
    const rows = PATH_EVIDENCE_BY_TYPE[type] ?? {};
    return Object.values(rows).some((row) => row.sev === 'HARD'
        && (row.hardScopes ?? []).includes('P'));
}

/**
 * HARD payload paths a registered projection reads — the exact set a shelled
 * `snapshotEvents()` cannot supply from a column.
 * @param type - session event type.
 * @returns frozen path list (empty for class A or an unknown type).
 */
export function snapshotPayloadPathsOf(type) {
    const rows = PATH_EVIDENCE_BY_TYPE[type] ?? {};
    const paths = Object.keys(rows).filter((path) => {
        const row = rows[path];
        return row.sev === 'HARD' && row.portable === 'payload' && (row.hardScopes ?? []).includes('P');
    });
    return Object.freeze(paths);
}

/** Required (HARD + scalar) paths of a type. */
export function requiredPathsOf(type) {
    return typeof type === 'string' && hasOwn(REQUIRED_PATHS_BY_TYPE, type)
        ? REQUIRED_PATHS_BY_TYPE[type]
        : Object.freeze([]);
}

/** SOFT (tolerant) payload paths of a type. */
export function tolerantPathsOf(type) {
    return typeof type === 'string' && hasOwn(TOLERANT_PATHS_BY_TYPE, type)
        ? TOLERANT_PATHS_BY_TYPE[type]
        : Object.freeze([]);
}

/**
 * 双滑窗**区间判据**（2026-12-10 不变量，packed 与 shell 共用同一份判定）：
 *
 * - `seq <  boundary` → `'prefix'`（surface 之前）：**必须合成数据**（壳），不许保留真实 payload；
 * - `seq >= boundary` → `'surface'`（surface 及之后）：**必须真实数据**，任何字段不许清空/合成；
 * - 参数非法 → `'invalid'` / `'unknown'`（调用方不得据此合成，只许失败闭锁）。
 *
 * `boundary` 的来源：`ShellSidecar.fromEvents(events)` 的 `events.length`
 * （`windowed-log` 用 `log.slice(0, prefixLength)` 建 store；`record.prefixLength` 即该值）。
 *
 * @param seq - 绝对 seq。
 * @param boundary - 前缀长度（= min(final surface seq)）。
 * @returns `'prefix' | 'surface' | 'invalid' | 'unknown'`。
 */
export function shellRegionOf(seq, boundary) {
    if (!Number.isInteger(seq) || seq < 0) return 'invalid';
    if (!Number.isInteger(boundary) || boundary < 0) return 'unknown';
    return seq < boundary ? 'prefix' : 'surface';
}

/**
 * Check whether an event — real or shelled — satisfies the host contract.
 * Only REQUIRED (scalar + HARD) paths are enforced; a SOFT path that is empty is
 * listed in `tolerant`, never in `missing`, because the host tolerance shown in
 * `PATH_EVIDENCE_BY_TYPE` accepts it.
 * @param event - candidate session event (`{ type, data, ... }`).
 * @returns `{ ok, type, missing, tolerant }`; `missing` lists every unsatisfied
 *   REQUIRED path, `tolerant` the SOFT paths currently empty.
 */
export function checkShellContract(event) {
    const type = event === null || typeof event !== 'object' ? undefined : event.type;
    if (typeof type !== 'string' || type === '') {
        return { ok: false, type: type ?? null, missing: Object.freeze(['type']), tolerant: Object.freeze([]), reason: 'no-type' };
    }
    // Fail-closed (audit C-01): a 0.3.0 vocabulary addition whose data shape is not
    // auditable is never "contract-ok". Callers must keep the real event.
    if (hasOwn(UNJUDGED_TYPES, type)) {
        return { ok: false, type, missing: Object.freeze(['*']), tolerant: Object.freeze([]), reason: 'unjudged-type' };
    }
    const required = REQUIRED_PATHS_BY_TYPE[type] ?? [];
    const tolerant = [];
    for (const path of TOLERANT_PATHS_BY_TYPE[type] ?? []) {
        if (!readPath(event, path).present) tolerant.push(path);
    }
    if (required.length === 0) {
        return { ok: true, type, missing: Object.freeze([]), tolerant: Object.freeze(tolerant), reason: 'no-required-paths' };
    }
    const missing = [];
    const note = (path) => { if (!missing.includes(path)) missing.push(path); };
    if (typeof event.data !== 'object' || event.data === null) {
        note('data');
        for (const path of required) note(path.split('.')[0].replace(/\[\]$/, ''));
        return { ok: false, type, missing: Object.freeze(missing), tolerant: Object.freeze(tolerant), reason: 'no-data' };
    }
    const expected = expectations[type] ?? {};
    const checkOne = (path) => {
        const got = readPath(event, path);
        const kind = expected[path] ?? 'any';
        if (!got.present) {
            if (isOptionalKind(kind)) return;
            note(got.brokenAt || path);
            if (got.brokenAt !== path) note(path);
            return;
        }
        const values = path.includes('[]') && Array.isArray(got.value) ? got.value : [got.value];
        for (const value of values) {
            if (!satisfies(kind, value)) { note(path); return; }
        }
    };
    for (const path of required) checkOne(path);
    for (const probe of conditionalPaths[type] ?? []) {
        let active = false;
        try { active = probe.when(event) === true; } catch { active = false; }
        if (active) for (const path of probe.paths) checkOne(path);
    }
    // 0.3.0: fields that must be ABSENT (e.g. `request/header.data.header.system`).
    for (const path of FORBIDDEN_PATHS_BY_TYPE[type] ?? []) {
        if (readPath(event, path).present) note(path);
    }
    const invariant = REQUIRED_INVARIANTS[type];
    if (invariant !== undefined) {
        let held = false;
        try { held = invariant(event) === true; } catch { held = false; }
        if (!held) for (const path of INVARIANT_PATHS_BY_TYPE[type] ?? []) note(path);
    }
    return { ok: missing.length === 0, type, missing: Object.freeze(missing), tolerant: Object.freeze(tolerant) };
}

export default {
    REQUIRED_PATHS_BY_TYPE,
    TOLERANT_PATHS_BY_TYPE,
    HARD_PATHS_BY_TYPE,
    PAYLOAD_PATHS_BY_TYPE,
    PAYLOAD_SEVERITY_BY_TYPE,
    PATH_EVIDENCE_BY_TYPE,
    REQUIRED_PATH_SOURCES,
    SHELL_CLASS_BY_TYPE,
    UNSHELLABLE_REASON_BY_TYPE,
    UNJUDGED_TYPES,
    FORBIDDEN_PATHS_BY_TYPE,
    REQUEST_REASON_VALUES,
    isValidEventTime,
    REQUIRED_INVARIANTS,
    INVARIANT_PATHS_BY_TYPE,
    UNVERIFIED_TYPES,
    checkShellContract,
    isShellableType,
    shellClassOf,
    requiresPayload,
    projectionNeedsPayload,
    snapshotPayloadPathsOf,
    requiredPathsOf,
    tolerantPathsOf,
    shellRegionOf,
};
