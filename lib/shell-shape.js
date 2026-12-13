/**
 * **壳事件形状判据 + 证据分级**（克隆安全、只读、不改数据）。
 *
 * ## 为什么需要分级
 *
 * 只看「形状像壳」不够：磁盘上实测有 **1,908 条真身消息的 `content` 就是
 * 「全为空文本块」**（合法空回复）。把「载荷被清空」当唯一判据会让这些真身被
 * 拒写/被骨架化。所以本模块把证据分成两档，调用方自己决定是**拒写**还是
 * **仅计数放行**：
 *
 * | 档 | 证据 | 说明 |
 * |---|---|---|
 * | 强 | `synthetic-id` | `message.id` / `data.id` 形如 `skeleton-<seq>`（壳化合成 id，跨克隆可识别） |
 * | 强 | `time-zero` | `!isValidEventTime(event.time)`（`time` 非法/缺失；**合法 0 不算**，S-06） |
 * | 强 | `source-missing-provider-model` | `assistant/message.data.message.source` 缺 `provider`/`model`（宿主 `assertMessageEventShape` 必填） |
 * | 强 | `message-shape-missing` | 消息类事件的 `data` 缺失 / `{}` / 既无 `message` 也无 `content`（旧式壳克隆把 `data` 整只压成 `{}` 的残余盲区；`content: []` 合法，不算缺失） |
 * | 弱 | `payload-emptied:<路径>` | **确定为载荷**的键被清成空串/纯空白（`text`/`output`/`summary`/`rawOutput`，以及 `header.tools[*].description`） |
 *
 * 「弱」不等于「假」：合法空回复也只能给出弱证据；调用方若把弱证据当强证据
 * 直接拒写，就会误杀 1,908 条真身。
 *
 * ## 扩展判据（2026-12-08）
 *
 * 旧实现只看 `data` **顶层**载荷键，判不出壳化清掉的更深位置
 * （典型：`request/header.data.header.tools[*].description = ''`）。
 * 现在按**已知承载载荷的位置**显式检查（不是「字符串为空就是壳」）：
 *
 * ```
 * data.text / data.output / data.summary / data.rawOutput
 * 5. `data.content[*].text`
 * 6. `data.message.content[*].text`
 * 7. `data.stream[*].chunk.text`
 * 8. `data.header.tools[*].description`
 *
 * 另外按**事件类型限定**的载荷字段（只对该类型生效）：
 * `session/title.data.title`、`job/registered.data.label`、
 * `job/settled.data.label` / `job/settled.data.detail`、
 * `compaction/{summary,prune}.data.summary`（`ContentBlock[]`：`[]` = 没有载荷）、
 * `assistant/attempt.data.stream[*].chunk.text`、
 * `request/header.data.header.tools[*].description`。
 *
 * @module session-firstpaint/shell-shape
 */

import { UNJUDGED_TYPES, isValidEventTime } from './shell-contract.js'

/** 壳化时会被清空的「载荷字符串」键名。
 *
 * 与 `lib/vendor/persistence-jsonl.js` 的 `MIN_PAYLOAD_KEYS` 对齐：
 * `text` / `output` / `rawOutput` / `summary` / **`reasoningText`**（vendor 按**键名**清、任意深度）。
 * 这些键出现且为空串/纯空白 → 弱证据 `payload-emptied:<路径>`。
 */
export const SHELL_PAYLOAD_KEYS = Object.freeze(['text', 'output', 'summary', 'rawOutput', 'reasoningText'])

/**
 * 流式增量三元组：vendor 在 `data.stream[*]` 里把它们清成 `[]`
 * （`MIN_STREAM_DELTA_ARRAY_KEYS`，三组同时为零仍自洽）。
 *
 * 真身也可能出现单个 `dt: []`（实测 507 条），所以证据要**三元组一致为空**才记：
 * 同一 `stream[i]` 里任一数组非空 = 有真载荷 → 该元素不记证据（避免误伤合法空值）。
 */
const STREAM_DELTA_ARRAY_KEYS = Object.freeze(['texts', 'dt', 'args'])

/** 工具定义里的载荷键（只在 `header.tools[*]` 位置才算载荷）。 */
export const SHELL_TOOL_PAYLOAD_KEYS = Object.freeze(['description'])

/** 强证据名（调用方拿它决定「拒写」）。 */
export const SHELL_EVIDENCE_STRONG = Object.freeze([
  'synthetic-id',
  'time-zero',
  'source-missing-provider-model',
  'message-shape-missing',
  'shell-marker',
])

/** 弱证据名（调用方拿它决定「仅计数放行」）。 */
export const SHELL_EVIDENCE_WEAK = Object.freeze(['payload-emptied', 'message-shape-suspect'])

/**
 * 壳标记字段：壳事件在 `data` 上写 `__sfpShell: true`（真身永不加）。
 * 它是**跨 `structuredClone` 存活**的字符串键，替代会被复制打断的合成 id 判据；
 * `shellEvidenceOf` 见到即输出强证据 `shell-marker`。
 */
export const SHELL_MARKER_FIELD = '__sfpShell'

/** 合成壳 id 的形状（`skeleton-<seq>`，跨克隆存活；**保留**给历史事件）。 */
export const SHELL_SYNTHETIC_ID = /^skeleton-\d+$/u

/** 强证据集合。 */
const STRONG_EVIDENCE = new Set(SHELL_EVIDENCE_STRONG)

/**
 * 该值为「被清空的载荷字符串」：空串或纯空白。
 *
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是则为 true。
 */
export function isPayloadEmptyString(value) {
  return typeof value === 'string' && (value === '' || /^\s*$/u.test(value))
}

/**
 * 证据名是否属强证据（`payload-emptied:xxx` 这类路径名也接受）。
 *
 * @param {string} name - `shellEvidenceOf` 返回的证据名。
 * @returns {boolean} 强证据则为 true。
 */
export function isStrongShellEvidence(name) {
  return typeof name === 'string' && STRONG_EVIDENCE.has(name)
}

/**
 * 证据名是否属弱证据。
 *
 * @param {string} name - 证据名。
 * @returns {boolean} 弱证据则为 true。
 */
export function isWeakShellEvidence(name) {
  if (typeof name !== 'string') return false
  return name.startsWith('payload-emptied') || name === 'message-shape-suspect'
}

/** 消息类事件类型（content 为数组的那批）。 */
const MESSAGE_TYPES = new Set([
  'user/message',
  'system/message',
  'developer/message',
  'assistant/message',
  'tool/result',
])

/** 带「实载荷」的块类型：出现任意一个就不是壳（图片/工具调用/工具结果）。 */
const REAL_PAYLOAD_BLOCK_TYPES = new Set([
  'image',
  'image_url',
  'input_image',
  'tool-call',
  'tool_use',
  'tool-call-result',
  'tool_result',
  'tool-use',
])

/** 已知承载载荷的嵌套位置（`*` = 数组通配）。 */
const KNOWN_PAYLOAD_PATHS = Object.freeze([
  Object.freeze(['content', '*', 'text']),
  Object.freeze(['message', 'content', '*', 'text']),
  Object.freeze(['stream', '*', 'chunk', 'text']),
  Object.freeze(['header', 'tools', '*', 'description']),
  // 流式增量三元组（真实形状实测：`data.stream[*].{texts,dt,args}`，assistant/message）。
  // 证据语义见 `streamDeltaTripletEmptied()`：同一条 stream 记录里三组一致为空才算。
  Object.freeze(['stream', '*', 'texts']),
  Object.freeze(['stream', '*', 'dt']),
  Object.freeze(['stream', '*', 'args']),
])

/** 同一 stream 记录里是否**三组一致为空**（任一非空 = 有真载荷，不记证据）。 */
function streamDeltaTripletEmptied(parent) {
  if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) return true
  for (const key of STREAM_DELTA_ARRAY_KEYS) {
    const value = parent[key]
    if (Array.isArray(value) && value.length > 0) return false
  }
  return true
}

/**
 * **按事件类型限定**的「空值即载荷为空」字段（只在该类型上生效）。
 *
 * - `tool/call`：`arguments` 空对象 `{}` / 空串 `''` / `null`，以及 `callId` / `name`
 *   空串 → 弱证据 `payload-emptied:<字段>`（工具参数丢失是不可逆的，必须可见）；
 * - `tool/ptc-dispatch`：同类字段（`arguments` / `callId` / `name`）同样处理。
 *
 * 只对**字段存在且为空**才算证据（字段缺失不算「被清空」，那是另一种结构形态，
 * 不能凭空断言）。仍只作弱证据，不升级强证据，且不影响 `looksLikeShellPayload`
 * （该函数不传 type，不查这张表）。
 */
const SCOPED_EMPTIED_FIELDS = Object.freeze({
  'tool/call': Object.freeze(['arguments', 'callId', 'name']),
  'tool/ptc-dispatch': Object.freeze(['arguments', 'callId', 'name']),
})

/** 该值是否是「被清空的字段值」：空串/纯空白、null、或空普通对象。 */
function isEmptiedScopedValue(value) {
  if (value === null) return true
  if (typeof value === 'string') return isPayloadEmptyString(value)
  if (typeof value === 'object' && !Array.isArray(value)) return Object.keys(value).length === 0
  return false
}

/**
 * 类型限定的「字段被清空」弱证据（`payload-emptied:<字段>`）。
 *
 * @param {object} data - 事件 `data`。
 * @param {string} type - 事件类型。
 * @returns {string[]} 弱证据。
 */
function scopedEmptiedEvidenceOf(data, type) {
  const fields = SCOPED_EMPTIED_FIELDS[type]
  if (fields === undefined) return []
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return []
  const found = []
  for (const field of fields) {
    if (!Object.hasOwn(data, field)) continue
    if (isEmptiedScopedValue(data[field])) found.push(`payload-emptied:${field}`)
  }
  return found
}

/**
 * **按事件类型限定**的载荷字段（只在该类型上才算载荷，避免对所有类型的
 * 同名字段一刀切）。
 *
 * 依据（宿主 `SessionEventMap` 声明，`dsh-session` 的 typert 契约）：
 * - `session/title` → `SessionTitleEventData.title: string`；
 * - `job/registered` → `JobRegisteredData.label: string`；
 * - `job/settled` → `JobSettledData extends JobRegisteredData`，另有 `detail?: string`；
 * - `compaction/summary` / `compaction/prune` → `summary: ContentBlock[]`；
 * - `assistant/attempt` → `stream[*].chunk.text: string`；
 * - `request/header` → `header.tools[*].description: string`。
 *
 * ## 数组终值判法（`summary: ContentBlock[]`，明确结论）
 *
 * 宿主声明 `summary` 是 `ContentBlock[]`，即「**块数组**」。本仓壳化对数组载荷是
 * **整体置 `[]`**（`slim-events` 的载荷键清空规则：数组 → 共享空数组），因此：
 * - `summary: []` → **空数组 = 没有载荷**，记弱证据 `payload-emptied:summary`，
 *   `hasRealPayload=false`；
 * - `summary: [blocks…]` → 只要任一元素是**非空字符串**，或元素对象里任一
 *   {@link SHELL_PAYLOAD_KEYS} 字符串非空，就算有真载荷；
 * - **不猜**「`[]` 是本来为空还是被清空」——弱证据只在与内存真载荷对照时才用于判壳
 *   （写盘守卫的「弱证据 + 内存有正文」规则）。
 * - 已知边角：若壳化不是整体清空、而是把每个块的 `text` 单独清空（本仓当前不产生
 *   这种形态），`summary: [{type:'text',text:''}]` **不**记证据——标注为**存疑不判**。
 */
const TYPE_SCOPED_PAYLOAD_PATHS = Object.freeze({
  'session/title': Object.freeze([Object.freeze(['title'])]),
  'job/registered': Object.freeze([Object.freeze(['label'])]),
  'job/settled': Object.freeze([Object.freeze(['label']), Object.freeze(['detail'])]),
  'compaction/summary': Object.freeze([Object.freeze(['summary'])]),
  'compaction/prune': Object.freeze([Object.freeze(['summary'])]),
  'assistant/attempt': Object.freeze([Object.freeze(['stream', '*', 'chunk', 'text'])]),
  'request/header': Object.freeze([Object.freeze(['header', 'tools', '*', 'description'])]),
  // ② 从 PAYLOADLESS 纠偏的三类（schema 里有模型可见正文）
  'todo/write': Object.freeze([Object.freeze(['todos', '*', 'content'])]),
  'goal/change': Object.freeze([Object.freeze(['goal', 'objective'])]),
  'turn/end': Object.freeze([Object.freeze(['reason', 'error', 'message'])]),
  // ③ 带载荷的类型（validators 逐条依据宿主 schema）
  'agent/inbox/spliced': Object.freeze([Object.freeze(['inserted', '*', 'content', '*', 'text'])]),
  'team/message/queued': Object.freeze([Object.freeze(['message', 'content', '*', 'text'])]),
  'team/task': Object.freeze([Object.freeze(['task', 'subject']), Object.freeze(['task', 'description'])]),
  'team/member': Object.freeze([Object.freeze(['member', 'name']), Object.freeze(['member', 'description']), Object.freeze(['member', 'error'])]),
  'command/run': Object.freeze([Object.freeze(['args'])]),
  'command/done': Object.freeze([Object.freeze(['text'])]),
  'feedback/record': Object.freeze([Object.freeze(['text'])]),
  'feedback/message-put': Object.freeze([Object.freeze(['item', 'note'])]),
  'llm/retry': Object.freeze([Object.freeze(['failure', 'message'])]),
  'tool/ptc-dispatch-start': Object.freeze([Object.freeze(['arguments'])]),
  'session/title-llm-request': Object.freeze([Object.freeze(['messages', '*', 'content', '*', 'text'])]),
  'web/deepseek-search-llm-request': Object.freeze([Object.freeze(['messages', '*', 'content', '*', 'text'])]),
  'subagent/descriptor': Object.freeze([Object.freeze(['persona']), Object.freeze(['label'])]),
  'request/context': Object.freeze([Object.freeze(['systemPromptUpdate', '*', 'text'])]),
  'image/offload': Object.freeze([Object.freeze(['targets'])]),
  'approval/asked': Object.freeze([Object.freeze(['reason'])]),
  // ## 0.3.0（R-3）：`schedule/change` 的 `schedule.prompt` 是用户可见正文
  //
  // 0.3.0 released-v0 校验器（`x-dsh-session-persistence-jsonl/package/lib/worker.cjs`
  // 的 `scheduleChangeValue`，:8654-8690）要求 create 操作**必带** `schedule`，且
  // `scheduleRecordValue` 把 `prompt` 列为必填成员（after/at/every 三种 kind 都要求）。
  // delete/dispatch 操作没有 `schedule` 字段 → 该形态下无载荷（`known-empty`）。
  'schedule/change': Object.freeze([Object.freeze(['schedule', 'prompt'])]),
  // `subagent/catalog`（宿主 schema `{childId, childCreatedAt} & {version, mode, label?, name?}`）：
  // `label` / `name` 是模型可见文本；两者 optional —— 缺失不是被清空，不会出证据。
  'subagent/catalog': Object.freeze([Object.freeze(['label']), Object.freeze(['name'])]),
})

/**
 * 判断一个 content 块是否「只剩空文本」。
 *
 * @param {unknown} block - 内容块。
 * @returns {boolean} 是空文本块则为 true。
 */
function isEmptyTextBlock(block) {
  if (block === null || typeof block !== 'object') return false
  const type = block.type
  if (typeof type === 'string' && REAL_PAYLOAD_BLOCK_TYPES.has(type)) return false
  if (typeof type === 'string' && (type === 'text' || type === 'reasoning')) {
    return isPayloadEmptyString(block.text)
  }
  // 未知块类型：只要它带有任何非空的文本载荷，就不算空块
  for (const key of SHELL_PAYLOAD_KEYS) {
    if (typeof block[key] === 'string' && !isPayloadEmptyString(block[key])) return false
  }
  return type === undefined
}

/**
 * 按一条已知路径模式收集「载荷被清空」的证据。
 *
 * @param {unknown} value - 当前节点。
 * @param {readonly string[]} pattern - 路径模式。
 * @param {number} index - 当前段下标。
 * @param {string} path - 已走过的路径（取证用）。
 * @param {string[]} found - 输出。
 * @returns {void}
 */
function walkPayloadPath(value, pattern, index, path, found) {
  if (index >= pattern.length) return
  const segment = pattern[index]
  const last = index === pattern.length - 1
  if (segment === '*') {
    if (!Array.isArray(value)) return
    // 通配段上的**空数组** = 该位置载荷被整体清空（如 message.content、	odos）
    if (value.length === 0 && path !== '') found.push(`payload-emptied:` + path)
    for (let item = 0; item < value.length; item += 1) {
      const nextPath = `${path}[${item}]`
      if (last) {
        // `*` 作为最后一段没有意义（模式表里不会出现），保守跳过。
        continue
      }
      walkPayloadPath(value[item], pattern, index + 1, nextPath, found)
    }
    return
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const child = value[segment]
  if (child === undefined) return
  const childPath = path === '' ? segment : `${path}.${segment}`
  if (last) {
    if (typeof child === 'string' && isPayloadEmptyString(child)) {
      found.push(`payload-emptied:${childPath}`)
      return
    }
    // 数组终值（`summary: ContentBlock[]`）：整体被清成 `[]` → 空数组 = 没有载荷。
    // 注意：不把「元素内 text 为空」算证据（本仓壳化对数组载荷是整体置 `[]`）。
    // 流式三元组（`texts`/`dt`/`args`）例外：同一条 stream 记录里任一非空 = 有真载荷，
    // 只有三组一致为空才记证据（实测真身会出现单个 `dt: []`）。
    if (Array.isArray(child) && child.length === 0) {
      if (STREAM_DELTA_ARRAY_KEYS.includes(segment) && !streamDeltaTripletEmptied(value)) return
      found.push(`payload-emptied:${childPath}`)
    }
    return
  }
  walkPayloadPath(child, pattern, index + 1, childPath, found)
}

/**
 * 收集「确定的载荷键被清空」的证据（弱证据，带路径）。
 *
 * 只检查 {@link SHELL_PAYLOAD_KEYS}（顶层 + **任意深度的 `reasoningText`**）与
 * {@link KNOWN_PAYLOAD_PATHS}（嵌套已知位置）；传 `type` 时额外检查
 * {@link TYPE_SCOPED_PAYLOAD_PATHS} 里**该类型专属**的载荷字段（如 `session/title.data.title`）。
 * **绝不**按「字符串长度为 0」一刀切。
 *
 * @param {unknown} data - 事件 `data`。
 * @param {string | undefined} [type] - 事件类型（限定类型专属载荷字段用）。
 * @returns {string[]} 弱证据（`payload-emptied:<path>`）。
 */
export function payloadEmptiedEvidenceOf(data, type) {
  if (data === null || typeof data !== 'object') return []
  const found = []
  for (const key of SHELL_PAYLOAD_KEYS) {
    const value = data[key]
    if (typeof value === 'string' && isPayloadEmptyString(value)) found.push(`payload-emptied:${key}`)
  }
  // `reasoningText` 在真机里不出现于固定路径（vendor 按键名清、任意深度），所以按键名
  // 递归兜底：真实会话暂无样本，不能猜层级；只认**这个键名 + 空值**，不扩大成"空串即证据"。
  collectNestedReasoningEmptied(data, '', 0, found)
  for (const pattern of KNOWN_PAYLOAD_PATHS) walkPayloadPath(data, pattern, 0, '', found)
  if (typeof type === 'string') {
    const scoped = TYPE_SCOPED_PAYLOAD_PATHS[type]
    if (scoped !== undefined) {
      for (const pattern of scoped) walkPayloadPath(data, pattern, 0, '', found)
    }
  }
  // 去重（同一路径可能被顶层键与模式表同时命中）。
  return [...new Set(found)]
}

/** 递归深度上限（`reasoningText` 兜底扫描用；正常 JSON 远浅于此）。 */
const NESTED_REASONING_SCAN_DEPTH = 6

/**
 * 递归找**任意深度**的空 `reasoningText`（vendor `MIN_PAYLOAD_KEYS` 按键名清，不限层级）。
 *
 * 只认 `reasoningText` 这一个键名 + 空值；不把其它字符串当载荷（避免"空串即证据"误伤）。
 *
 * @param {unknown} value - 当前节点。
 * @param {string} path - 已走过的路径。
 * @param {number} depth - 当前深度。
 * @param {string[]} found - 输出。
 */
function collectNestedReasoningEmptied(value, path, depth, found) {
  if (depth > NESTED_REASONING_SCAN_DEPTH) return
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectNestedReasoningEmptied(value[index], `${path}[${index}]`, depth + 1, found)
    }
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const key of Object.keys(value)) {
    const childPath = path === '' ? key : `${path}.${key}`
    const child = value[key]
    if (key === 'reasoningText' && typeof child === 'string' && isPayloadEmptyString(child)) {
      found.push(`payload-emptied:${childPath}`)
      continue
    }
    collectNestedReasoningEmptied(child, childPath, depth + 1, found)
  }
}

/**
 * 取事件里的标识 id（消息类：`data.message.id` / `user/message` 的 `data.id`）。
 *
 * @param {object} event - 事件。
 * @param {object} data - `event.data`。
 * @returns {string | undefined} id；取不到为 undefined。
 */
function eventIdOf(event, data) {
  if (event.type === 'user/message') {
    return typeof data.id === 'string' && data.id !== '' ? data.id : undefined
  }
  const message = data.message
  if (message !== null && typeof message === 'object' && typeof message.id === 'string' && message.id !== '') {
    return message.id
  }
  return typeof data.id === 'string' && data.id !== '' ? data.id : undefined
}

/**
 * `source` 是否带非空 provider/model（宿主 `assertMessageEventShape` 必填）。
 *
 * @param {unknown} source - `message.source`。
 * @returns {boolean} 齐全则为 true。
 */
function hasProviderModel(source) {
  if (source === null || typeof source !== 'object') return false
  return typeof source.provider === 'string' && source.provider !== ''
    && typeof source.model === 'string' && source.model !== ''
}

/**
 * `shellEvidenceOf` 的返回：证据名数组（强证据在前，弱证据在后，去重）。
 *
 * @param {object} event - 任意事件（可能是克隆体）。
 * @returns {string[]} 证据名数组（空数组 = 无壳证据）。
 */
export function shellEvidenceOf(event) {
  if (event === null || typeof event !== 'object') return []
  const type = event.type
  if (typeof type !== 'string') return []
  const data = event.data
  const record = data !== null && typeof data === 'object' && !Array.isArray(data) ? data : undefined
  const strong = []
  if (record !== undefined) {
    const id = eventIdOf(event, record)
    if (id !== undefined && SHELL_SYNTHETIC_ID.test(id)) strong.push('synthetic-id')
  }
  // ## S-06：`time-zero` 只对**非法/缺失** time 产出（合法 0 不是壳指纹）
  //
  // 0.3.0 契约（`_stage/030/x-dsh-session/package/src/validation.ts:117-123`）只要求
  // `time` 是 safe integer，`types.ts:504` 也只声明 `time: number` → **0 合法**。
  // 用户裁定（2026-12-14）：统一判据 = shell-contract 的 `isValidEventTime`
  // （有限数字，含 0）。旧实现 `event.time === 0 → 'time-zero'` 把真身 `time:0`
  // 误判成「我们合成的壳」，写盘/翻页/索引侧会按强证据拒写或强制回盘。
  //
  // 现在：合法 time（含 0）不产出；恰为 0（旧实现会误报的唯一形态）计 skipped。
  // 非法/缺失 time 仍产出 `time-zero` —— 那只能是坏数据/旧壳，消费方据此 fail-closed。
  // `synthetic-id` 仍是**唯一**合成指纹；本分支只守卫「非法信封」，不新增指纹。
  if (!isValidEventTime(event.time)) {
    strong.push('time-zero')
  } else if (event.time === 0) {
    timeZeroEvidenceTable().skipped += 1
  }
  // 壳标记字段（强证据，跨 structuredClone 存活）：真身永不带该键。
  if (record !== undefined && record[SHELL_MARKER_FIELD] === true) strong.push('shell-marker')
  if (type === 'assistant/message' && record !== undefined) {
    const message = record.message
    if (message !== null && typeof message === 'object') {
      if (!hasProviderModel(message.source)) strong.push('source-missing-provider-model')
    }
  }
  // `message-shape-missing`（**按类型分档**，2026-12-09 裁决）：
  // 消息类事件的 `data` 缺失 / 空对象 / 既无 `message` 也无 `content`。
  //
  // - `user/message` / `assistant/message`：`content` / `source.provider-model`
  //   是宿主必填，`data:{}` 确实不可能合法 → **强证据** `message-shape-missing`；
  // - `developer/message` / `system/message` / `tool/result`：`windowed-log.js:3472-3474`
  //   与 `index.js:1461` 断言磁盘上真实存在 76 条合法 `data:{}`（end-seed 35、
  //   developer 39、system 2），无法证明它不是合法数据 → **弱证据**
  //   `message-shape-suspect`：触发一次回盘；盘上还是 `{}` 则按合法空正文放行 + 计数，
  //   **绝不用强证据把整批写盘打死**。
  //
  // 注意：`content: []`（空数组）**不算** shape-missing（`hasOwn(record,'content')`
  // 成立即不缺失），但它会记一条弱证据 `payload-emptied:content` /
  // `payload-emptied:message.content`（见下方）：真身消息必然至少一个 block，
  // `[]` 只可能来自最小化/壳化。
  const weakExtras = []
  if (MESSAGE_TYPES.has(type)) {
    let shapeMissing = false
    if (record === undefined) shapeMissing = true
    else if (Object.keys(record).length === 0) shapeMissing = true
    else if (!Object.hasOwn(record, 'message') && !Object.hasOwn(record, 'content')) shapeMissing = true
    if (shapeMissing) {
      if (type === 'user/message' || type === 'assistant/message') strong.push('message-shape-missing')
      else weakExtras.push('message-shape-suspect')
    }
  }
  const weak = record === undefined ? [] : payloadEmptiedEvidenceOf(record, type)
  // `content-empty-array`（弱）：消息类的 `content` 被清成 `[]`。
  //
  // 依据：真身消息必然至少有一个 block —— 真身「空文本」是
  // `[{ type:'text', text:'' }]`，**不是** `[]`；`[]` 只可能来自最小化/壳化
  // （vendor `minimalEvent` 把非 keep 事件的 content 清成 `[]`）。
  // 仍只作弱证据：调用方按既有策略处理（回盘拿不到真身 → 合法空正文 + 计数；
  // 拿得到 → 回填）。不升级成强证据，且**不改变** `looksLikeShellPayload` 语义
  // （该函数对 `content: []` 仍返回 false，见 :287-293 的既有约定）。
  if (MESSAGE_TYPES.has(type) && record !== undefined) {    const message = type === 'user/message' ? record : record.message
    const content = message !== null && typeof message === 'object' ? message.content : undefined
    if (Array.isArray(content) && content.length === 0) {
      // 证据名用**路径形式**（与 `payload-emptied:<data 内路径>` 家族一致），
      // 任何按路径解析的调用方都能解析到真实位置，不需要为它特判：
      //   user/message → ['content']；其余消息类 → ['message','content']。
      weak.push(type === 'user/message' ? 'payload-emptied:content' : 'payload-emptied:message.content')
    }
  }
  const scopedEmptied = record === undefined ? [] : scopedEmptiedEvidenceOf(record, type)
  return [...new Set([...strong, ...weak, ...weakExtras, ...scopedEmptied])]
}

/**
 * 事件是否是「壳 / 最小事件」（正文被清空，但结构还在）。
 *
 * ## 返回值语义（对既有调用方保持不变）
 *
 * `windowed-log.js:3485` / `index.js:1589` / `write-guard.js:390,633` 依赖它。
 * 本函数**不会**把原来判 true 的事件改判 false；唯一新增的 true 来自
 * 扩展的嵌套载荷位置（例如 `header.tools[*].description = ''`），
 * 那是本次明确要求的「新增命中」（旧实现判 false）。需要区分强度请改用
 * {@link shellEvidenceOf}（只有弱证据的「合法空文本消息」不应被当强壳拒写）。
 *
 * 规则：
 * 1. 消息类：`content` 非空数组且**所有块都是空文本**（且没有 image / tool-call 等实载荷）→ true；
 * 2. `compaction/(summary|prune)`：`data.summary` 为空串且存在其它非空字段 → true；
 * 3. 通用：顶层 {@link SHELL_PAYLOAD_KEYS} 或 {@link KNOWN_PAYLOAD_PATHS} 里
 *    **确定为载荷**的键被清空 → true；
 * 4. 其它 → false。
 *
 * @param {object} event - 任意事件（可能是克隆体）。
 * @returns {boolean} 形似壳则为 true。
 */
export function looksLikeShellPayload(event) {
  if (event === null || typeof event !== 'object') return false
  const type = event.type
  if (typeof type !== 'string') return false
  const data = event.data
  if (data === null || data === undefined) return false

  if (MESSAGE_TYPES.has(type)) {
    const content = type === 'user/message' ? data.content : data.message?.content
    if (!Array.isArray(content) || content.length === 0) return false
    // 有任何一个「非空文本」或「实载荷」块 → 不是壳
    for (const block of content) {
      if (!isEmptyTextBlock(block)) return false
    }
    return true
  }

  if (type === 'compaction/summary' || type === 'compaction/prune') {
    const summary = data.summary
    if (!isPayloadEmptyString(summary)) return false
    // 空 summary + 其它非空字段 → 暗示本应有摘要（纯空对象才可能是合法的空 compaction）
    for (const key of Object.keys(data)) {
      if (key === 'summary') continue
      const value = data[key]
      if (value !== undefined && value !== null) return true
    }
    return false
  }

  // 通用：顶层载荷键原判据 + 已知嵌套位置（扩展）。
  return payloadEmptiedEvidenceOf(data).length > 0
}

/**
 * 数组终值是否有真载荷（与证据收集共用同一张路径表）。
 *
 * 判据：任一元素是非空字符串，或元素对象的任一 {@link SHELL_PAYLOAD_KEYS}
 * 是非空字符串（`ContentBlock` 的 `text`）。`[]` → 没有载荷。
 *
 * @param {readonly unknown[]} value - 数组终值。
 * @returns {boolean} 有真载荷则为 true。
 */
function arrayHasPayload(value) {
  for (const item of value) {
    if (typeof item === 'string' && !isPayloadEmptyString(item)) return true
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      for (const key of SHELL_PAYLOAD_KEYS) {
        const child = item[key]
        if (typeof child === 'string' && !isPayloadEmptyString(child)) return true
      }
    }
  }
  return false
}

/**
 * 按一条已知路径模式判断「该位置有没有真载荷」（与证据收集共用同一张表）。
 *
 * @param {unknown} value - 当前节点。
 * @param {readonly string[]} pattern - 路径模式（`*` = 数组通配）。
 * @param {number} index - 当前段下标。
 * @returns {boolean} 有非空载荷则为 true。
 */
function scopedPathHasPayload(value, pattern, index) {
  if (index >= pattern.length) {
    if (typeof value === 'string') return !isPayloadEmptyString(value)
    // 数组终值（`summary: ContentBlock[]`）：`[]` = 没有载荷；有块即有载荷。
    if (Array.isArray(value)) return arrayHasPayload(value)
    return false
  }
  const segment = pattern[index]
  if (segment === '*') {
    if (!Array.isArray(value)) return false
    for (const item of value) {
      if (scopedPathHasPayload(item, pattern, index + 1)) return true
    }
    return false
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return scopedPathHasPayload(value[segment], pattern, index + 1)
}

/**
 * 该事件在**类型限定载荷表**里有没有真载荷（非空字符串 / 非空块数组）。
 *
 * 与 `payloadEmptiedEvidenceOf` 共用 {@link TYPE_SCOPED_PAYLOAD_PATHS}：
 * 同一张表既决定「哪些字段被清空算弱证据」，也决定「哪些字段有值算真载荷」。
 * **未在表里的类型一律 false**（不做「任意非空字符串」泛化）。
 *
 * @param {string} type - 事件类型。
 * @param {object} data - `event.data`。
 * @returns {boolean} 有真载荷则为 true。
 */
function hasScopedRealPayload(type, data) {
  const scoped = TYPE_SCOPED_PAYLOAD_PATHS[type]
  if (scoped === undefined) return false
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  for (const pattern of scoped) {
    if (scopedPathHasPayload(data, pattern, 0)) return true
  }
  return false
}

/** 判断一条事件是否「有实正文」（供写前/写后校验复用）。 */
export function hasRealPayload(event) {
  if (event === null || typeof event !== 'object') return false
  const type = event.type
  const data = event.data
  if (data === null || data === undefined) return false
  if (MESSAGE_TYPES.has(type)) {
    const content = type === 'user/message' ? data.content : data.message?.content
    if (!Array.isArray(content) || content.length === 0) return false
    for (const block of content) {
      if (!isEmptyTextBlock(block)) return true
    }
    return false
  }
  // `tool/call` / `tool/ptc-dispatch`：`undefined`/`null`/`''`/`{}`/`[]` → 无载荷；
  // 非空对象 / 非空数组 / 非空串 → 有载荷。**与 `isNonEmptyPayloadValue` 语义对齐**
  // （N-2：旧实现 `Array.isArray` 跳过了空对象检查，`arguments: []` 被判 true，
  // 与 `isNonEmptyPayloadValue([])===false` 相反）。
  if (type === 'tool/call' || type === 'tool/ptc-dispatch') {
    const args = data.arguments
    if (args === undefined || args === null || args === '') return false
    if (Array.isArray(args)) return args.length > 0
    if (typeof args === 'object' && Object.keys(args).length === 0) return false
    return true
  }
  // 类型限定载荷表（与弱证据同一张表）：session/title、job/registered、
  // job/settled、compaction/{summary,prune}、assistant/attempt、request/header。
  if (typeof type === 'string') return hasScopedRealPayload(type, data)
  return false
}

// ==================== 证据边界（A1 封闭化） ====================

/**
 * **已知载荷类型集合**（证据层的封闭边界，**唯一来源**，write-guard 直接引用）。
 *
 * 不是另写一份清单，而是从本文件既有表**派生**：
 *   - {@link MESSAGE_TYPES}（5 类消息，`hasRealPayload` 有专属分支）；
 *   - {@link TYPE_SCOPED_PAYLOAD_PATHS} 的键（title/job/compaction/attempt/header）；
 *   - {@link SCOPED_EMPTIED_FIELDS} 的键（tool/call、tool/ptc-dispatch，含 arguments/callId/name 判据）。
 *
 * 不在本集合里的类型 = `unknown`（既证不了真、也证不了假）；**禁止**为让它"有证据"临时扩表。
 */
export const KNOWN_PAYLOAD_TYPES = new Set([
  ...MESSAGE_TYPES,
  ...Object.keys(TYPE_SCOPED_PAYLOAD_PATHS),
  ...Object.keys(SCOPED_EMPTIED_FIELDS),
])

/** 三态判定值（导出常量，避免调用方写裸字符串）。 */
export const PAYLOAD_SURFACE_KNOWN_REAL = 'known-real'
export const PAYLOAD_SURFACE_KNOWN_EMPTY = 'known-empty'
export const PAYLOAD_SURFACE_UNKNOWN = 'unknown'
/**
 * 契约被破坏（不可壳化）：已知类型但**缺必填结构**——目前只有 `turn/end` 缺
 * `reason`/`reason.kind`。宿主折叠投影**裸读** `event.data.reason.kind`
 * （真机 resume 的 `TypeError: Cannot read properties of undefined`），
 * 这类事件必须按「必须真身 / 显式失败」处理，**不许**当 known-empty 静默丢键。
 */
export const PAYLOAD_SURFACE_CONTRACT_BROKEN = 'contract-broken'

/**
 * 一条事件的**载荷面三态**（A1 封闭化）：判据只用本文件既有表 + `hasRealPayload`。
 *
 * | 返回 | 含义 | 下游动作 |
 * |---|---|---|
 * | `known-real` | 已知类型且**有真载荷**（`hasRealPayload(event)===true`） | 正常放行 |
 * | `known-empty` | 已知类型但**没有真载荷**（该类型所有登记载荷位都空/缺失；含强/弱证据情形） | 按"已知空正文"策略（回盘/计数/拒写由下游决定） |
 * | `unknown` | 不在 {@link KNOWN_PAYLOAD_TYPES} 的类型（即使 `data` 非空） | 既证不了真也证不了假：下游按未知处理（禁止当 known-real 放行） |
 *
 * @param {object} event - 任意事件（可能是克隆体）。
 * @returns {'known-real' | 'known-empty' | 'unknown'} 三态。
 */
export function payloadSurfaceOf(event) {
  if (event === null || typeof event !== 'object') return PAYLOAD_SURFACE_UNKNOWN
  const type = event.type
  if (typeof type !== 'string') return PAYLOAD_SURFACE_UNKNOWN
  // 0.3.0 vocabulary additions whose data shape is not auditable (audit C-01):
  // never report `known-empty` here. "No evidence" must not become "no payload".
  if (UNJUDGED_TYPES !== null && typeof UNJUDGED_TYPES === 'object'
    && Object.prototype.hasOwnProperty.call(UNJUDGED_TYPES, type)) {
    return PAYLOAD_SURFACE_UNKNOWN
  }
  // `turn/end`：`reason.kind` 是宿主裸读的必填契约；缺失 → 不可壳化（contract-broken），
  // 让所有消费方按「必须真身 / 显式失败」处理，而不是静默丢键。
  if (type === 'turn/end') {
    const turnData = event.data
    const reason = turnData !== null && typeof turnData === 'object' && !Array.isArray(turnData) ? turnData.reason : undefined
    const kind = reason !== null && typeof reason === 'object' && !Array.isArray(reason) ? reason.kind : undefined
    if (typeof kind !== 'string' || kind === '') return PAYLOAD_SURFACE_CONTRACT_BROKEN
  }
  // 契约上无载荷的结构事件（data 天然 {}/纯标量）→ known-empty，**不是 unknown**。
  if (PAYLOADLESS_TYPES.has(type)) return PAYLOAD_SURFACE_KNOWN_EMPTY
  if (!KNOWN_PAYLOAD_TYPES.has(type)) return PAYLOAD_SURFACE_UNKNOWN
  return hasRealPayload(event) ? PAYLOAD_SURFACE_KNOWN_REAL : PAYLOAD_SURFACE_KNOWN_EMPTY
}

// ==================== 表外载荷判定（C-06 三态伴生计数） ====================

/**
 * 唯一诊断码：**判不了载荷面**的事件走了「无载荷放行」分支的相邻代码。
 *
 * 0.3.0 审计 C-06：`hasRealPayload(event) === false` 对**表外类型**恒 false，
 * 而它曾被当成「本来就没有正文」的放行凭据。现在调用方必须用
 * `payloadSurfaceOf(event) === PAYLOAD_SURFACE_KNOWN_EMPTY` 才放行；
 * 判成 `unknown` 时调用本文件的计数器留证（供真机 grep）。
 * @type {string}
 */
export const PAYLOAD_UNJUDGED_CODE = 'SFP-PAYLOAD-UNJUDGED'

/**
 * 跨热重载共享的计数器表（模块重装不丢账）。
 * @returns {{ total: number, bySite: Record<string, number>, first: Record<string, boolean> }}
 */
function payloadUnjudgedTable() {
  const key = Symbol.for('dsh.sessionFirstpaint.payloadUnjudged')
  const existing = globalThis[key]
  if (existing !== null && typeof existing === 'object'
    && typeof existing.total === 'number' && existing.bySite !== null && typeof existing.bySite === 'object') {
    return existing
  }
  const created = { total: 0, bySite: Object.create(null), first: Object.create(null) }
  try { globalThis[key] = created } catch { /* 冻结的 globalThis：退化为本模块内可见 */ }
  return created
}

/**
 * 记一次「载荷面判不了（unknown）但走到了放行分支旁边」。
 *
 * @param {string} site - 调用点标签（`read` / `write`）。
 * @param {object | undefined} event - 判不了的事件。
 * @returns {{ total: number, siteTotal: number, first: boolean, type: string, seq: unknown }} 计数快照。
 */
export function notePayloadUnjudged(site, event) {
  const table = payloadUnjudgedTable()
  const where = typeof site === 'string' && site !== '' ? site : 'unknown-site'
  table.total += 1
  table.bySite[where] = (table.bySite[where] ?? 0) + 1
  const first = table.first[where] !== true
  if (first) table.first[where] = true
  return {
    total: table.total,
    siteTotal: table.bySite[where],
    first,
    type: typeof event?.type === 'string' ? event.type : 'unknown',
    seq: event?.seq,
  }
}

/**
 * 计数器快照（诊断/探针用）。
 * @returns {{ total: number, bySite: Record<string, number> }} 独立副本。
 */
export function payloadUnjudgedStats() {
  const table = payloadUnjudgedTable()
  return { total: table.total, bySite: { ...table.bySite } }
}

// ==================== S-06：合法 `time: 0` 不再作为壳证据 ====================

/**
 * 跨热重载共享的计数表（模块重装不丢账；与 payloadUnjudged 同款）。
 *
 * `skipped`：合法 `time: 0` 的事件**不再**产出 `time-zero` 强证据的次数 ——
 * 即旧实现会误报、现在被 S-06 拦下的条数。真机 grep/探针用。
 *
 * @returns {{ skipped: number }} 计数表。
 */
function timeZeroEvidenceTable() {
  const key = Symbol.for('dsh.sessionFirstpaint.timeZeroEvidence')
  const existing = globalThis[key]
  if (existing !== null && typeof existing === 'object' && typeof existing.skipped === 'number') return existing
  const created = { skipped: 0 }
  try { globalThis[key] = created } catch { /* 冻结的 globalThis：退化为本模块内可见 */ }
  return created
}

/**
 * S-06 计数快照（诊断/探针用）。
 *
 * @returns {{ skipped: number }} 独立副本。
 */
export function timeZeroEvidenceStats() {
  return { skipped: timeZeroEvidenceTable().skipped }
}

// ==================== 证据路径取值（与 write-guard 同语义的公开版） ====================

/** 证据名前缀（`payload-emptied:<data 内路径>`）。 */
export const PAYLOAD_EVIDENCE_PREFIX = 'payload-emptied:'

/**
 * 把证据名解析成 `data` 内的路径段（与 `write-guard` 的 `payloadEvidencePathOf` 同语义）。
 *
 * `payload-emptied:header.tools[0].description` → `['header','tools',0,'description']`
 * `payload-emptied:arguments` → `['arguments']`
 *
 * @param {string} evidenceName - 证据名。
 * @returns {Array<string | number> | undefined} 路径段；非法/无前缀为 undefined。
 */
export function payloadEvidencePathOf(evidenceName) {
  if (typeof evidenceName !== 'string' || !evidenceName.startsWith(PAYLOAD_EVIDENCE_PREFIX)) return undefined
  const raw = evidenceName.slice(PAYLOAD_EVIDENCE_PREFIX.length)
  if (raw === '') return undefined
  const segments = []
  for (const part of raw.split('.')) {
    const match = /^([^[\]]+)((?:\[\d+\])*)$/u.exec(part)
    if (match === null) return undefined
    segments.push(match[1])
    for (const index of match[2].matchAll(/\[(\d+)\]/gu)) segments.push(Number(index[1]))
  }
  return segments
}

/**
 * 取证据路径上的值（`write-guard`/`windowed-log` 共用，避免各写一份）。
 *
 * 路径非法、不存在、中途不是对象 → `undefined`（**不抛**）。
 * 支持不带点路径的形态（`payload-emptied:arguments` → `event.data.arguments`）。
 *
 * @param {object} event - 事件。
 * @param {string} evidenceName - 证据名（`payload-emptied:<路径>`）。
 * @returns {unknown} 该路径上的值；取不到为 undefined。
 */
export function payloadValueAt(event, evidenceName) {
  if (event === null || typeof event !== 'object') return undefined
  const path = payloadEvidencePathOf(evidenceName)
  if (path === undefined) return undefined
  let node = event.data
  for (const segment of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = node[segment]
  }
  return node
}

/**
 * 载荷值是否「非空」（供调用方判断内存侧同一路径还有没有载荷可丢）。
 *
 * `string` 非空白 / 非空数组 / 非空普通对象 → true；
 * `''`、纯空白、`[]`、`{}`、`null`、`undefined`（以及数字/布尔等标量）→ false。
 *
 * @param {unknown} value - 待判值。
 * @returns {boolean} 非空则为 true。
 */
export function isNonEmptyPayloadValue(value) {
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0
  return false
}
// ==================== 无载荷结构类型（避免把"契约无载荷"误判为未知类型） ====================

/**
 * **契约上不携带正文载荷**的结构事件类型。
 *
 * 判断标准：宿主 `SessionEventMap` 契约里该类型**不存在"正文载荷字段"**
 * （不是"这次刚好为空"）。这些类型 `data` 天然是 `{}` 或纯标量结构，
 * 不能因为"没有证据"就落到 `unknown`（真机 v8 实测：`session/end-seed`
 * 每次写盘都打 `SFP-WRITE-TYPE-UNKNOWN`，把真正的未知类型噪音淹没）。
 *
 * 注意：**不要**把它们并进 {@link KNOWN_PAYLOAD_TYPES}——那一套带
 * `hasRealPayload` 语义（`known-real`/`known-empty`），混进来会让判断变形；
 * 本集合只在 {@link payloadSurfaceOf} 里直接返回 `known-empty`。
 *
 * ## 准入收紧（0.3.0 审计 R-3，与 C-06 同根）
 *
 * 本集合是"**明确**无载荷"的白名单，不是"没查到证据"的默认桶：
 * - 只保留有宿主契约证据的类型（`SCALAR_PATHS` 里是纯 id/枚举/seq/布尔/短标量，
 *   且宿主折叠按值消费、不存在 `ContentBlock[]`/`text`/`message` 类字段）；
 * - 0.3.0 新增或 data 形状不可知的类型（`workspace/changes`、
 *   `deliverables/presented`、`team/message/delivered`、`feedback/message-delete`、
 *   `subagent/model-selection-policy` 等）**移出本集合** → 落 `unknown`
 *   （fail-closed）。旧实现把它们当 `known-empty`，配合
 *   `hasRealPayload===false` 的旧谓词就会被当成"无正文"直接放行。
 */
export const PAYLOADLESS_TYPES = new Set([
  'session/end-seed',
  'turn/start',
  'step/start',
  'step/end',
  'model/selection',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'approval/decided',
  'plan/mode',
  'team/mode',
  'agent-preset/selected',
  'working-directory/change',
  'compaction/start',
  'compaction/end',
  'llm/retry-started',
  'session-log-deepseek/delivery-accepted',
  // ---- 0.3.0 新增类型（R-3 闭环）：逐字段证明「无正文载荷」后才准入 ----
  //
  // 依据 = 0.3.0 released-v0 校验器（`x-dsh-session-persistence-jsonl/package/lib/
  // worker.cjs`）的逐类型字段清单：以下类型的所有成员都是枚举/标识/数字，
  // 没有任何 `ContentBlock[]` / `text` / `message` 类正文字段：
  //   hook/invoked            :7796-7801 turn/point/dialect/matcher/handlerId
  //   team/message/delivered  :7905-7908 version/teamId/messageId/targetId（内容在 queued 里）
  //   feedback/message-delete :11083     sessionId/messageId（删除标记）
  //   tool-workflow/agent-end :7929-7936 runId/seq/outcome
  //   tool-workflow/agent-start :7937-7942 runId/seq/label/childId/phase
  //   tool-workflow/run-end   :7943-7950 runId/stopReason
  //   tool-workflow/run-start :7951-7954 runId/name
  //
  // 注意：**没有**把 `schedule/change` / `team/task` 放进来 —— 它们有正文
  // （`schedule.prompt`、`task.subject/description`），已按载荷类型登记。
  'hook/invoked',
  'team/message/delivered',
  'feedback/message-delete',
  'tool-workflow/agent-end',
  'tool-workflow/agent-start',
  'tool-workflow/run-end',
  'tool-workflow/run-start',
])

/**
 * 0.3.0 完整词表（`known-event-types.ts` 共 65 个类型）中**故意保持 `unknown`** 的类型。
 *
 * 判据与 {@link PAYLOADLESS_TYPES} 相反：不是「证明无载荷」或「证明有载荷」，而是
 * **不允许**在证据不足时归入 known-empty（否则 `payloadSurfaceOf` 会把它们当
 * 「本来就没有正文」放行，正是 C-06/R-3 要堵的方向）。没有代码分支——落在两表之外
 * 的类型自然走 {@link PAYLOAD_SURFACE_UNKNOWN}。这里只把**为什么**留在源码里，
 * 便于下次审计逐个复核：
 *
 * | 类型 | 为什么不是 known-empty |
 * |---|---|
 * | `action-cards/decision` / `workspace-root/change` | data 形状由声明合并的外部包定义，
 *   八套 staged 0.3.0 源里没有 schema；见 `shell-contract.UNJUDGED_TYPES` |
 * | `deliverables/presented` / `workspace/changes` | 0.3.0 staged 源只在类型表里出现，
 *   没有字段清单/校验器 → 形状不可知 |
 * | `hook/result` | 字段已核对（worker.cjs:7803-7811），但含 `stderrSummary` 自由文本，
 *   不能证明它不属于载荷 |
 * | `subagent/model-selection-policy` | 字段只有 `allowedModels`（配置而非正文），但壳化会
 *   丢模型白名单（`slim-events` 的 FULL_EVENT_TYPES 同款判据）；载荷面之外还有语义，
 *   在 shell-contract 给出 requiresPayload 口径前不判 known-empty |
 *
 * @type {ReadonlyArray<string>}
 */
export const UNJUDGED_BY_SHAPE_TYPES = Object.freeze([
  'action-cards/decision',
  'workspace-root/change',
  'deliverables/presented',
  'workspace/changes',
  'hook/result',
  'subagent/model-selection-policy',
])
