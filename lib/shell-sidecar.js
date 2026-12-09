/**
 * 前缀极简壳（`seq < boundary`）—— 载荷**全部丢弃**，只留「宿主折叠不会抛」的极简结构。
 *
 * ## 边界规则（用户定案，不许重新设计）
 *
 * ```
 * boundary = 当前 surface 的起点 = surfaceManager.nodes 里**最终节点**的 min(seq)
 * seq >= boundary ：随时可能被消费 → 必须随时可拿到真身
 * seq <  boundary ：几乎永远不会被消费 → 载荷完全可以不留
 * ```
 *
 * **判据只能来自 `session.surfaceManager.nodes`**：`isSurfaceEvent()` 是
 * 「类型 ∈ SURFACE_EVENT_TYPES 且 surfaceOp 存在」，而压缩日志**必须**保留
 * `surfaceOp`（否则 `planSurfaceEvent` 重放直接抛），所以「有 surfaceOp」
 * ≠「在最终 surface 里」。实测用错判据会把 boundary 算成 9（真值 94,765）。
 *
 * ## 壳里留什么、为什么
 *
 * | 部分 | 留不留 | 依据 |
 * |---|---|---|
 * | 信封 `type/seq` | **留** | 宿主稠密数组契约 + `planSurfaceEvent` 的 seq 连续性 |
 * | 信封 `surfaceOp` | **留** | surface 型事件缺它 → `validateSurfaceMetadata` 直接抛 |
 * | 信封 `sourceEventSeqs` | **留** | replace 型必须覆盖全部被遮蔽节点，否则重放抛 |
 * | 信封 `ignorable` | **留** | 未知类型的宽容标记 |
 * | 信封 `time` | **丢** | 实测量级：94,765 条约 1.9 MB；载荷口径允许不留 |
 * | `data` 正文（text/output/arguments/summary/rawOutput/content 块） | **丢** | 用户规则：载荷完全可以不留 |
 * | `data` 标量（turn/step/callId/name…） | **留极少数** | 宿主状态机/token-meter 按标量关联 |
 * | 消息形状（id/role/source/content） | **留最小形状** | `assertMessageEventShape` / `assertAssistantSettlementShape` |
 *
 * 消息 `id` 按 seq 生成 `skeleton-<seq>`（与 `lib/packed-shell.js` 一致）：
 * - 满足「非空字符串」的形状校验；
 * - 命中宿主的合成骨架特征 `^skeleton-\d+$`（`slim-events.hasSyntheticId`），
 *   所以**被克隆后依然可识别**为壳（WeakSet 标记不跨克隆）；
 * - **每条不同 seq 的 id 唯一**（旧实现全前缀共用 `skeleton-0`，破坏 id 唯一性）。
 *
 * @module session-firstpaint/shell-sidecar
 */

/** 唯一原因码：不能安全壳化（缺 provider/model），**不抛**，改返回真身 + 计数。 */
export const SHELL_CODE_SOURCE_MISSING = 'SFP-SHELL-SOURCE-MISSING'

/** 模块级计数（壳生产路径的「未壳化」原因出口）。 */
const SHELL_STATS = { sourceMissing: 0, sourceKindMissing: 0, toolCallIdMissing: 0, turnEndReasonMissing: 0, shellsMissingId: 0, lastSourceMissing: null, lastSourceKindMissing: null, lastToolCallIdMissing: null, lastTurnEndReasonMissing: null, lastShellMissingId: null }

/**
 * 读壳生产路径的统计/原因出口（供 windowed-log 侧接入 diag）。
 *
 * @returns {{ sourceMissing: number, lastSourceMissing: { code: string, type: string, seq: number, message: string } | null }} 只读快照。
 */
export function shellSidecarStats() {
  return {
    sourceMissing: SHELL_STATS.sourceMissing,
    sourceKindMissing: SHELL_STATS.sourceKindMissing,
    toolCallIdMissing: SHELL_STATS.toolCallIdMissing,
    turnEndReasonMissing: SHELL_STATS.turnEndReasonMissing,
    shellsMissingId: SHELL_STATS.shellsMissingId,
    lastSourceMissing: SHELL_STATS.lastSourceMissing === null ? null : { ...SHELL_STATS.lastSourceMissing },
    lastSourceKindMissing: SHELL_STATS.lastSourceKindMissing === null ? null : { ...SHELL_STATS.lastSourceKindMissing },
    lastToolCallIdMissing: SHELL_STATS.lastToolCallIdMissing === null ? null : { ...SHELL_STATS.lastToolCallIdMissing },
    lastTurnEndReasonMissing: SHELL_STATS.lastTurnEndReasonMissing === null ? null : { ...SHELL_STATS.lastTurnEndReasonMissing },
    lastShellMissingId: SHELL_STATS.lastShellMissingId === null ? null : { ...SHELL_STATS.lastShellMissingId },
  }
}

/** 共享的空数组（所有壳复用，冻结）。 */
export /** 壳标记字段：写在**壳**的 `data` 上（真身永不加）。与 `lib/shell-shape.js` 的
 * `SHELL_MARKER_FIELD` 逐字一致；它是跨 `structuredClone` 存活的强证据。 */
const SHELL_MARKER_FIELD = '__sfpShell'

const SHARED_CONTENT = Object.freeze([])

/** 共享的空对象（`data` 没有可留字段时复用）。 */
export const EMPTY_DATA = Object.freeze({})

/**
 * 造一个带原因码的错误（一个原因码一个原因）。
 *
 * @param {string} code - 原因码。
 * @param {string} message - 说明。
 * @param {object} detail - 定位字段。
 * @returns {Error} 错误（带 `code` 与 detail 字段）。
 */
function shellFailure(code, message, detail) {
  const error = new Error(`session-firstpaint: ${code} ${message}`)
  error.code = code
  for (const key of Object.keys(detail)) error[key] = detail[key]
  return error
}

/** 共享 `source` 池（按 kind / provider / model / callId 归一）。 */
const SOURCES = new Map()

/**
 * 取一个共享 `source` 对象。
 *
 * @param {string} kind - `source.kind`。
 * @param {object | undefined} [original] - 原 `message.source`（可带 provider/model/callId）。
 * @returns {object} 冻结的共享 source。
 */
export function sharedSource(kind, original) {
  const provider = typeof original?.provider === 'string' ? original.provider : ''
  const model = typeof original?.model === 'string' ? original.model : ''
  const callId = typeof original?.callId === 'string' ? original.callId : ''
  const key = `${kind}\u0000${provider}\u0000${model}\u0000${callId}`
  const hit = SOURCES.get(key)
  if (hit !== undefined) return hit
  const built = { kind }
  if (provider !== '') built.provider = provider
  if (model !== '') built.model = model
  if (callId !== '') built.callId = callId
  const frozen = Object.freeze(built)
  SOURCES.set(key, frozen)
  return frozen
}

/** 载荷字符串键：一律清空（正文）。 */
const PAYLOAD_KEYS = new Set([
  'text', 'output', 'summary', 'rawOutput', 'arguments', 'thinking', 'reasoning',
  'description', 'label', 'message', 'detail', 'error', 'prompt', 'plan',
])

/**
 * 允许保留的标量键（其余字符串一律丢）。
 *
 * 依据 = 宿主状态机 / token-meter 按这些**标量**做关联判断
 *（`dsh-token-meter` 的 turn/step、`dsh-session` 的 ToolCallRecovery 的 callId/name）。
 */
const SCALAR_KEYS = new Set([
  'turn', 'step', 'callId', 'toolCallId', 'toolName', 'name', 'kind', 'role', 'type',
  'provider', 'model', 'active', 'mode', 'preset', 'policy', 'retryId', 'retry',
  'compactionId', 'isError', 'optional', 'seq', 'messageSeqs',
])

/** 消息类事件类型 → 该类型的 `role` / `source.kind`。 */
/** 语义字段：宿主直接读 data 的这些键，**原样保留**（不看长度、不许丢）。 */
const SEMANTIC_VALUE_KEYS = new Set([
  'cwd', 'todos', 'goal', 'arguments', 'objective', 'compactionId',
  'content', 'sections', 'steps', 'policy', 'mode', 'preset',
])

const MESSAGE_SHAPE = Object.freeze({
  'system/message': { role: 'system', kind: 'system-prompt', wrap: 'message' },
  'developer/message': { role: 'developer', kind: 'developer', wrap: 'message' },
  'user/message': { role: 'user', kind: 'user', wrap: 'plain' },
  'assistant/message': { role: 'assistant', kind: 'model', wrap: 'message' },
  'tool/result': { role: 'tool', kind: 'tool', wrap: 'message' },
})

/** 消息类事件类型集合。 */
export const MESSAGE_TYPES = new Set(Object.keys(MESSAGE_SHAPE))

/**
 * 造消息类事件的最小形状（`assertMessageEventShape` + `assertAssistantSettlementShape` 够用）。
 *
 * @param {object} event - 真身事件。
 * @param {{ role: string, kind: string, wrap: string }} shape - 该类型的形状描述。
 * @returns {object} 冻结的最小 `data`。
 */
function messageShellData(event, shape, realId) {
  const data = event.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    // `data` 形态异常：不拿共享空对象顶替（会把坏数据包装成"合法壳"）。
    throw shellFailure( //#FSP:01F81
      'SFP-SHELL-DATA-INVALID',
      `message shell requires object data, got ${data === null ? 'null' : typeof data}`,
      { type: event.type, seq: event.seq },
    )
  }
  const source = shape.wrap === 'plain' ? data : data.message
  const original = source !== null && typeof source === 'object' ? source : undefined
  // **用真身 kind，不许用表驱动常量编造**；prefixShell 已前置校验，这里只做防御。
  const realKind = original !== undefined && original.source !== null && typeof original.source === 'object'
    && typeof original.source.kind === 'string' && original.source.kind !== ''
    ? original.source.kind
    : undefined
  if (realKind === undefined) {
    throw shellFailure('SFP-SHELL-SOURCE-KIND-MISSING', 'message source kind missing at shell build', { type: event.type, seq: event.seq }) //#FSP:0225F
  }
  // `tool/result` 的 callId：**缺失就不写该键**（空 callId 会断掉 tool 关联）。
  const originalCallId = typeof original?.source?.callId === 'string' && original.source.callId !== ''
    ? original.source.callId
    : undefined
  const message = {
    id: realId,
    role: shape.role,
    source: shape.kind === 'tool'
      ? sharedSource(realKind, originalCallId === undefined ? {} : { callId: originalCallId })
      : sharedSource(realKind, original?.source),
    content: SHARED_CONTENT,
  }
  if (shape.kind === 'tool') {
    if (originalCallId !== undefined) message.toolCallId = originalCallId
    if (original?.isError === true) message.isError = true
  }
  const frozenMessage = Object.freeze(message)
  // 壳标记字段（真身永不加）：跨 `structuredClone` 存活，供 `shell-shape` 的强证据 `shell-marker`。
  const out = shape.wrap === 'plain'
    ? { ...frozenMessage, [SHELL_MARKER_FIELD]: true }
    : { message: frozenMessage, [SHELL_MARKER_FIELD]: true }
  // `assistant/message` 的 settlement 形状：turn / step / stream（缺一即抛）。
  if (event.type === 'assistant/message') {
    if (typeof data.turn === 'number') out.turn = data.turn
    if (typeof data.step === 'number') out.step = data.step
    // ## 壳**无法**提供合法的「首 token 时间」→ 固定 `stream: []`（不可换其它形状）
    //
    // 宿主 `dsh-llm` 的 `assistantStreamFirstTokenTime(stream)` 对非 `chunk` 记录走
    // `runFirstTokenTime(record)` → 读 `run.texts`/`run.args`；而我们能给的只有
    // `{type:'usage'}` 这类标量块 → 会 `TypeError`。`isTokenDelta` 又要求
    // `text-delta/reasoning-delta/tool-call-delta` 且**正文非空**，所以「不给正文
    // 还能给合法首 token 时间」在宿主语义下不存在。
    //
    // 代价（**壳化固有**，不是 bug）：前缀轮的 `ttftMs` / `ttftSteps` / `decodeTokens`
    // 会少算；要精确就必须有正文，即不能壳化。`data.usage` 仍按现状保留（`tokenUsage` 靠它）。
    out.stream = SHARED_CONTENT
    // token-meter 的累计用量完全依赖它（CONSUMER-CONTENT-TOKENMETER.md §1 ⑤）。
    if (data.usage !== null && typeof data.usage === 'object') out.usage = data.usage
  }
  return Object.freeze(out)
}

/**
 * 造一条前缀极简壳。
 *
 * @param {object} event - 真身事件。
 * @returns {object} 壳事件（未打骨架标记；调用方负责 `markSkeleton`）。
 */
export function prefixShell(event) {
  const type = event.type
  // `time` **必须留**：宿主 `assertSessionEventEnvelope`（dsh-session:1173）要求
  // `typeof time === 'number' && Number.isSafeInteger(time)`，缺了 `Session.create(seed)`
  // 直接抛 `seed event at index N has an invalid event envelope`（实测）。
  // `data` 同理不许是 `undefined`（`event.data === void 0` 直接抛）。
  const out = { type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  // `bare` 变体已移除（结论：**不可进写盘批次**）。
  // 它只留信封、`data` 用共享 `{}`，没有任何"载荷被清空"的形状证据，
  // 写盘守卫按形状判不出来；而生产 `lib/windowed-log.js:2282` 从未传 `bare`，
  // 保留它等于给未来留一个静默写盘入口 —— 直接删除，调用方若需要信封请显式构造并拒写。
  const shape = MESSAGE_SHAPE[type]
  if (shape !== undefined) {
    // ## 真身 kind 校验（**不许编造**）：真身没有 `source.kind` → 整条不壳化，
    // 原样返回真身 + 计数 + 唯一码（不造 'user'/'developer' 这种表驱动常量）。
    const kindData = event.data
    const kindMessage = shape.wrap === 'plain'
      ? kindData
      : (kindData !== null && typeof kindData === 'object' ? kindData.message : undefined)
    const kindSource = kindMessage !== null && typeof kindMessage === 'object' ? kindMessage.source : undefined
    const realKind = kindSource !== null && typeof kindSource === 'object' && typeof kindSource.kind === 'string'
      ? kindSource.kind
      : undefined
    // ## 真 `message.id`：`skeleton-<seq>` 会打断反馈定位（`dsh-message-feedback:197`）
    // 与 developer 消息↔toolHistory 配对（`dsh-llm:868`）。拿不到真 id → 整条不壳化。
    const idOwner = shape.wrap === 'plain' ? kindData : kindMessage
    const realId = idOwner !== null && typeof idOwner === 'object'
      && typeof idOwner.id === 'string' && idOwner.id !== ''
      ? idOwner.id
      : undefined
    if (realId === undefined) {
      SHELL_STATS.shellsMissingId += 1
      SHELL_STATS.lastShellMissingId = {
        code: 'SFP-SHELL-ID-MISSING',
        type: String(type),
        seq: typeof event.seq === 'number' ? event.seq : -1,
        message: `SFP-SHELL-ID-MISSING type=${String(type)} seq=${String(event.seq)}`
          + ' at=lib/shell-sidecar.js:prefixShell（真身缺 message.id，不能安全壳化 → 返回真身）',
      }
      return event
    }

    if (realKind === undefined || realKind === '') {
      SHELL_STATS.sourceKindMissing += 1
      SHELL_STATS.lastSourceKindMissing = {
        code: 'SFP-SHELL-SOURCE-KIND-MISSING',
        type: String(type),
        seq: typeof event.seq === 'number' ? event.seq : -1,
        // 不带位移码：多原因共用模板（码在 `code` 字段），填任何单码都是错归因；定位靠各调用点行尾 `//#FSP` 槽位。
        message: `SFP-SHELL-SOURCE-KIND-MISSING type=${String(type)} seq=${String(event.seq)}`
          + ' at=lib/shell-sidecar.js:prefixShell（真身缺 source.kind，不能安全壳化 → 返回真身）',
      }
      return event
    }
        // `tool/result` 的 callId：真身缺（source.callId / message.toolCallId 任一缺失或不等）
    // → 整条不壳化、原样返回真身（宿主 assertMessageEventShape 要求两者存在且相等）。
    if (type === 'tool/result') {
      const toolCallId = kindSource !== null && typeof kindSource === 'object' && typeof kindSource.callId === 'string'
        ? kindSource.callId
        : ''
      const messageCallId = kindMessage !== null && typeof kindMessage === 'object' && typeof kindMessage.toolCallId === 'string'
        ? kindMessage.toolCallId
        : ''
      if (toolCallId === '' || messageCallId === '' || toolCallId !== messageCallId) {
        SHELL_STATS.toolCallIdMissing += 1
        SHELL_STATS.lastToolCallIdMissing = {
          code: 'SFP-SHELL-TOOLCALLID-MISSING',
          type: 'tool/result',
          seq: typeof event.seq === 'number' ? event.seq : -1,
          // 不带位移码：多原因共用模板（码在 `code` 字段），填任何单码都是错归因；定位靠各调用点行尾 `//#FSP` 槽位。
          message: `SFP-SHELL-TOOLCALLID-MISSING type=tool/result seq=${String(event.seq)}`
            + ' at=lib/shell-sidecar.js:messageShellData（真身缺 callId，不能安全壳化 → 返回真身）',
        }
        return event
      }
    }
    // R4：ssistant/message 缺真实 provider/model 时**不能安全壳化**——
    // 不抛、不编造，整条不壳化：原样返回真身，并用唯一码 + 计数留痕。
    if (type === 'assistant/message') {
      const rawData = event.data
      const rawMessage = rawData !== null && typeof rawData === 'object' ? rawData.message : undefined
      const rawSource = rawMessage !== null && typeof rawMessage === 'object' ? rawMessage.source : undefined
      const providerOk = rawSource !== null && typeof rawSource === 'object'
        && typeof rawSource.provider === 'string' && rawSource.provider !== ''
      const modelOk = rawSource !== null && typeof rawSource === 'object'
        && typeof rawSource.model === 'string' && rawSource.model !== ''
      if (!providerOk || !modelOk) {
        SHELL_STATS.sourceMissing += 1
        SHELL_STATS.lastSourceMissing = {
          code: SHELL_CODE_SOURCE_MISSING,
          type: String(event.type),
          seq: typeof event.seq === 'number' ? event.seq : -1,
          // 不带位移码：多原因共用模板（码在 `code` 字段），填任何单码都是错归因；定位靠各调用点行尾 `//#FSP` 槽位。
          message: `${SHELL_CODE_SOURCE_MISSING} type=assistant/message seq=${String(event.seq)}`
            + ' at=lib/shell-sidecar.js:prefixShell（缺 provider/model，不能安全壳化 → 返回真身）',
        }
        return event
      }
    }
    out.data = messageShellData(event, shape, realId)
    return out
  }
  const data = event.data
  if (data === undefined) {
    throw shellFailure('SFP-SHELL-DATA-INVALID', 'event.data is undefined', { type, seq: event.seq }) //#FSP:0456B
  }
  // 标量 `data`（字符串/数字/布尔/null）**原样保留**（复制基本类型不是合成数据）。
  if (data === null || typeof data !== 'object') {
    out.data = data
    return out
  }
  if (Array.isArray(data)) {
    throw shellFailure('SFP-SHELL-DATA-INVALID', 'non-message event carries array data', { type, seq: event.seq }) //#FSP:046CB
  }
  const scalars = {}
  // sk_user_question 豁免（与 slim-events.js:1600-1614 对齐）：宿主
  // dsh-user-questions.isPendingResult(event.data.content) 直接 content.find，
  // 丢了 content 会 TypeError。
  if (data.name === 'ask_user_question' && data.content !== undefined) scalars.content = data.content
  for (const [key, value] of Object.entries(data)) {
    // 语义字段：**原样保留**（不看长度、不进可丢名单）。
    if (SEMANTIC_VALUE_KEYS.has(key)) { scalars[key] = value; continue }
    if (PAYLOAD_KEYS.has(key)) continue
    if (typeof value === 'number' || typeof value === 'boolean') { scalars[key] = value; continue }
    if (typeof value === 'string' && SCALAR_KEYS.has(key)) scalars[key] = value
  }
  // `assistant/attempt` 必须保留 `stream` 键（值 `[]`，与 `assistant/message` 的
  // `data.stream = SHARED_CONTENT` 对齐）。否则宿主投影会 `for (const record of
  // event.data.stream)` / `assistantStreamFirstTokenTime(undefined)` **TypeError**：
  //   - `dsh-session-stats/lib/types/projection.js:95`
  //   - `dsh-token-meter/lib/types/usage-projection.js`（`usageOf`）
  // 只补这一个键（不是保留整条真身），崩溃面降级为「ttft 少算」。
  if (type === 'assistant/attempt') scalars.stream = SHARED_CONTENT
  // `turn/end` 保留 `reason`（**原值**，不造值）：宿主两处读 `event.data.reason.kind`
  // 只保护了外层对象、没保护 `data.reason`：
  //   - `dsh-subagent/lib/...:2646` `lastTurnCompleted: event.data.reason.kind === "completed"`
  //   - 同模块 `:172` `switch (end?.data.reason.kind)`（`end?` 不覆盖 `data.reason`）
  // 真身没有 `reason` / 不是非空对象 → **不写该键**（不造值）。注意：那种情况下
  // 上述宿主读取仍会 TypeError —— 这是**有意不造假**的已知风险，需宿主侧加保护；
  // 本模块只保证「有真值就原样保留」，不补假 `{kind:'completed'}`。
  if (type === 'turn/end') {
    // ## 违约事件不许产出：缺 `reason` / `reason.kind` 的 `turn/end` 一律走真身
    //
    // 宿主折叠投影**裸读** `event.data.reason.kind`（真机 resume：
    // `TypeError: Cannot read properties of undefined (reading 'kind')`），
    // `turn/end.reason` 是必填契约。壳里丢键 = 产出违约事件 → 整条不壳化、原样
    // 返回真身 + 计数 + 唯一码；**不补任何假 kind**（尤其 `completed`）。
    const reason = data.reason
    const kind = reason !== null && typeof reason === 'object' && !Array.isArray(reason) ? reason.kind : undefined
    if (reason === null || typeof reason !== 'object' || Array.isArray(reason)
      || typeof kind !== 'string' || kind === '') {
      SHELL_STATS.turnEndReasonMissing += 1
      SHELL_STATS.lastTurnEndReasonMissing = {
        code: 'SFP-SHELL-TURNEND-REASON-MISSING',
        type: 'turn/end',
        seq: typeof event.seq === 'number' ? event.seq : -1,
        // 不带位移码：本记录是**统计快照**（原因码在 `code` 字段），没有属于自己的独立语句锚点，
        // 填任何单码都是错归因（同 `packedNote` / `modelSelectionLine` 的裁定）。位移定位靠
        // **产生该记录的调用点自己**的行尾 `//#FSP` 槽位（本文件 `prefixShell` 的 throw/diag）。
        message: `SFP-SHELL-TURNEND-REASON-MISSING type=turn/end seq=${String(event.seq)}`
          + ' at=lib/shell-sidecar.js:prefixShell（缺 reason/kind，违约事件不产出 → 返回真身）',
      }
      return event
    }
    scalars.reason = reason
  }
  out.data = Object.keys(scalars).length === 0 ? EMPTY_DATA : Object.freeze(scalars)
  return out
}
