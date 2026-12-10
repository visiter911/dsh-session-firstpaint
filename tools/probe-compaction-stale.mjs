#!/usr/bin/env node
/**
 * tools/probe-compaction-stale.mjs — **压缩改写前缀事件 → packed 列壳失效**验收探针
 *
 *     node tools/probe-compaction-stale.mjs            # 正常跑（4 条断言）
 *     node tools/probe-compaction-stale.mjs --dump     # 额外打印前缀壳/真身抽样（排查用）
 *
 * ## 要覆盖的真实风险
 *
 * packed 模式把前缀事件壳化，壳的标量（`turn/step`、`source.kind`、`provider/model`、
 * `tool/result.callId`、`compaction.*.shadowedRange` …）来自**建列那一刻**的列存
 * （`lib/packed-shell.js#ShellSidecar.fromEvents`）。而宿主压缩（compaction）会在
 * **不改变 `log.length`** 的情况下改写前缀事件：
 *
 *   - `surfaceOp: { op: 'replace', … }`（改写替换元数据）；
 *   - surface-body 回填（正文补全 → `log[seq] = 真身`，见
 *     `lib/compact-container.js#writeIndex` 的「前缀里的槽位」分支）；
 *
 * 并且可能让 surface 节点前移（`min(surfaceManager.nodes)` 变小 → packed 的
 * `boundary/prefixLength` 必须跟着前移，`[新,旧)` 那几条要由「壳」改判「真身」）。
 *
 * **若失效机制缺失**：`snapshotEvents()` 会命中只按 `total` 失效的快照缓存
 * （`lib/windowed-log.js#compactSnapshot`），或继续用旧列合成壳 → **静默返回旧内容**。
 *
 * ## 本探针断言的四条（= 最终契约，**不放宽**）
 *
 * | # | 断言 | 契约 |
 * |---|---|---|
 * | 1 | `stale-snapshot` | 同长度改写某条**前缀**事件的 `data`（`log.length` 与序列化长度都不变）后，第二次 `snapshotEvents()` 的该条必须**反映改写后内容**；返回旧内容 → `FAIL: stale-snapshot` |
 * | 2 | `columns-stale-shell-refused` | 改写后列存必须被标记失效（`record.store.columnsStale === true`），且**失效期间** `shellEventAt(record.store, seq, { allowPayload: true })` 对受影响 seq 必须返回 `undefined`（**不许给旧标量壳**） |
 * | 3 | `boundary-shrink-genuine` | 把 `min(surfaceManager.nodes)` 人为减小 10 → `[新,旧)` 这 10 条在快照里必须是**真身**（`isSkeletonEvent === false` 且与真身逐键相等），且 `boundaryShrunk` 计数 +1（插件未提供该计数时，以「10 条都不是骨架」作为等价断言） |
 * | 4 | `snapshot-equals-log` | 以上两次变化后，`snapshotEvents()` 与 `[...session.log]` 逐条满足**契约路径口径**：① `type/seq/time` 完全相等；② `REQUIRED_PATHS_BY_TYPE[type]` 每条路径上，真身有值 ⇒ 快照同路径 **deep-equal**（不许缺、不许不同）；③ payload 路径**允许快照缺失**（壳化的目的），但真身有 payload 而快照同路径为空时，该条快照必须带 `data.__sfpShell === true`（证明「这是壳，不是数据丢了」），且 payload 路径**不许给不同值**；④ 标记不变量：快照侧只有壳带标记、真身一条不带，`[...session.log]` 侧真身同样一条不带 |
 *
 * ## 裁定 1A 的壳标记（为什么 ② 不能退化成「逐字节相等」）
 *
 * 1A 之后壳的 `data` 上带**跨克隆标记** `__sfpShell: true`（`lib/packed-shell.js#freezeShellData`、
 * `lib/shell-sidecar.js` 同）。真 `message.id` 已按 1A 原样保留，所以「这条是不是壳」不能再靠
 * `skeleton-<seq>` 猜 —— 标记成了跨克隆唯一凭据。
 *
 * 但它**也不能**被简单「剔除后逐字节比」：**壳天然丢 payload**（`tool/call` 的壳只有
 * `callId/name`，`arguments` 是 payload；`request/context` 的壳只有 `contextWindow`，
 * `provider/model` 被丢），所以逐字节相等对**任何**壳都不成立。真机代价有记录：按
 * 「物化集合也必须有真身」去收壳，一次把 **46,151** 条物化集合条目的壳全拒了
 * （`skipped` 3,859 → 230,755、解压 47 万条），已撤回。
 *
 * 所以断言 4 的判据是：**契约路径必须真、payload 路径允许缺（但要有壳标记作证）**。
 * 实测口径补充（`--dump` 可复核）：packed 前缀的冷条目在 `[...session.log]` 上**本来就是壳**
 * （`readAt` → `store.materialize` → 骨架 → `markPrefix` 打标记），所以「log 里没有任何一条
 * 带标记」在 packed 下恒不成立；④ 的实质是「**真身**永不带」（带标记的必须是壳），
 * 原始计数照原样打出以便复核。
 *
 * ## 夹具（最小 packed 会话，全部走生产路径）
 *
 * 不读真实会话文件、不 mock 宿主：用宿主自己的消息工厂 + 宿主自己的 `Session.create`
 * 校验造一份 3000+ 条事件（`MIN_EVENTS = 3000` 是 packed 的闸门），再交给生产入口
 * `installWindowedLog({ packedShell: true })` + `prepare()` 走 `PACKED-APPLY`。
 * 布局刻意做成「前 3110 条全是**非 surface** 事件」→ `boundary = min(surface nodes)`
 * 落在 3113 附近，于是：
 *
 *   - `[0, boundary)` 有整段**可壳化、非物化**的前缀槽位（快照里是真壳 → 断言 1/2 有靶子）；
 *   - `[boundary-10, boundary)` 正好是 10 条 `step/start`（壳）→ 断言 3 有靶子；
 *   - 读面（surface 节点）全在尾部，`tryPackedShell` 的「读面不许是壳」断言能过。
 *
 * ## 为什么用**两个** packed 会话（同一夹具、不同 id）
 *
 * 失效标记 `columnsStale` 在实现里是**整份列存一个开关**（一旦压缩路径把它置位，
 * 随后所有前缀壳都拒绝）。如果四条断言都压在同一个会话上，先跑的「边界前移」
 * 会替「改写」把列标记成过期，断言 1/2 就会因为**别人的**失效而变绿（归因错）。
 * 所以：
 *
 *   - 会话 A = `stale-rewrite`：只做「同长度改写」→ 断言 1、2（归因干净）；
 *   - 会话 B = `boundary-shrink`：先「surface 节点前移 10」→ 断言 3；
 *     再在同一个会话上做「同长度改写」→ 断言 4（**两次变化都发生**后的不变量）。
 *
 * ## 磁盘（`rangeRead`）
 *
 * 用夹具事件数组模拟：这是插件**唯一的真身来源**，探针里它就是「盘上已经落好的那份」。
 * 改写那条事件时同步改写这份数据（模拟压缩已写回磁盘），免得「列失效」与
 * 「盘上还是旧值」两种原因混在一起。
 *
 * ## 断言 4 的粒度（先说明白，免得误判它「没用」）
 *
 * 前缀里**非 surface** 的壳化类型只有 `turn/start|end`、`step/start|end`，它们的
 * `data` 本来就**只有数字标量**（`{turn}` / `{turn,step}`），列壳是**无损**的
 * （壳的 `data` 与真身逐字节相同）。所以「壳 vs 真身」的差异**不会**出现在这类前缀条目上：
 * 断言 4 的判别力来自**被改写的那条**——真身（保留集/盘上新值）与旧列壳（旧标量）
 * 必然不同，只要两条读面有一边还在读旧列，逐条比较就会当场炸出来。
 * （真实会话里前缀还有被 `compaction` replace 遮蔽过的**消息**事件，那种壳是有损的；
 * 本夹具不造 replace 链，是为了不把「压缩语义是否正确」混进这四条断言。）
 *
 * ## 运行成本
 *
 * 两个 packed 会话各约 10~20 ms 建列；整轮 < 1 s，退出码即结论。
 *
 * ## 输出约定
 *
 *   - 成功：逐条 `PASS <断言> 期望=… 实际=…`，最后 `===== ALL PASS =====`，`exit 0`
 *   - 失败：`FAIL: <断言> 期望=… 实际=…`，`exit 1`
 *
 * ## 当前状态（本轮实测 2026-12-10 03:0x：**4/4 PASS，exit 0**）
 *
 * 失效机制（`lib/packed-shell.js` 的 `columnsStale` / `markColumnsStale`、
 * `lib/windowed-log.js` 的 `refreshBoundary` / 快照失效）已落地；本探针表达的是
 * **最终契约**，机制回退时它会重新变红，**不许为了让探针变绿而放宽断言**。
 *
 * 断言 4 里那处「快照有壳、真身有 payload」的样本是**契约允许**的形态，打出来做证据：
 *
 *     seq=3101 type=request/context
 *       快照(剔除标记) = {"contextWindow":262144}          ← 契约壳，只填 REQUIRED 路径
 *       真身           = {"provider","model","contextWindow"} ← [...session.log] 按需读真身
 *       payload 丢失路径 = provider, model → 该条快照必须带 __sfpShell=true（实测 ✓）
 *
 * 这正是 ③ 存在的意义：**缺失必须是壳、且被标记证明**；真身里的 payload 不会因为
 * 快照交壳而被当成「数据丢了」。真实会话 `c6fe563f` 的 `request/context`
 * （seq=15 / seq=32699）就是 `{provider, model, contextWindow}` 这个形状。
 */

import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { installWindowedLog } from '../lib/windowed-log.js'
import { isSkeletonEvent } from '../lib/slim-events.js'
import { shellEventAt } from '../lib/packed-shell.js'
import { compactRecordOfSession } from '../lib/compact-view.js'
import { PAYLOAD_PATHS_BY_TYPE, REQUIRED_PATHS_BY_TYPE } from '../lib/shell-contract.js'

// ==================== 0. 外壳（输出 / 摘要 / 结果账本） ====================

const argv = process.argv.slice(2)
const DUMP = argv.includes('--dump')
const say = (text) => console.log(text ?? '')
const reasonOf = (error) => String(error?.message ?? error).slice(0, 300)
const sha = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
const trunc = (text, limit = 200) => {
  const value = String(text)
  return value.length > limit ? `${value.slice(0, limit)}…(${value.length}B)` : value
}
/** 事件的 `data` 全量 JSON（`undefined` 序列化成 `null`）。 */
const jsonOf = (event) => JSON.stringify(event?.data ?? null)

/**
 * 壳的**跨克隆标记**字段（裁定 1A 之后壳的 `data` 上必带；真身永不带）。
 *
 * 它**不是内容**：`message.id` 已按 1A 原样保留，所以「这条是不是壳」不能再靠
 * `skeleton-<seq>` 区分，标记是跨克隆唯一凭据。断言 4 用它做两件事：证明
 * 「payload 缺失是壳化、不是数据丢了」（③），以及「只有壳带、真身永不带」（④）。
 */
const SHELL_MARKER = '__sfpShell'
/** 该事件 `data` 上有没有壳标记（只判顶层自有键）。 */
const hasShellMarker = (event) => event?.data !== null && typeof event?.data === 'object'
  && !Array.isArray(event.data) && Object.hasOwn(event.data, SHELL_MARKER)
/** 该事件 `data.__sfpShell === true`（严格等于 true，别把 `false`/`1` 当标记）。 */
const shellMarkedTrue = (event) => hasShellMarker(event) && event.data[SHELL_MARKER] === true
/**
 * 剔除壳标记后的 `data` JSON（只用于**打证据**：断言 4 里「payload 缺失但有标记」的样本，
 * 让人一眼看清「快照缺了什么、真身有什么」）。断言判定本身走契约路径，不做整段 JSON 比较。
 * @param {unknown} event - 事件。
 * @returns {string} 剔除 `__sfpShell` 后的 `data` JSON。
 */
const contentJsonOf = (event) => {
  const data = event?.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return JSON.stringify(data ?? null)
  if (!Object.hasOwn(data, SHELL_MARKER)) return JSON.stringify(data)
  const stripped = {}
  for (const key of Object.keys(data)) {
    if (key !== SHELL_MARKER) stripped[key] = data[key]
  }
  return JSON.stringify(stripped)
}
/**
 * 逐条 deep-equal：**只**比较 `type/seq/time` 与 `JSON.stringify(data)`。
 * （壳上的非枚举 Symbol 标记不参与比较，与 `snapshotJsonValue` 的克隆口径一致。）
 * @param {unknown} left - 事件 A。
 * @param {unknown} right - 事件 B。
 * @returns {boolean} 是否逐条相等。
 */
const sameEvent = (left, right) => {
  if (left === right) return true
  if (left === null || typeof left !== 'object') return false
  if (right === null || typeof right !== 'object') return false
  return left.type === right.type && left.seq === right.seq && left.time === right.time
    && jsonOf(left) === jsonOf(right)
}
/** 一眼可读的事件描述（期望值/实际值都靠它打印）。 */
const brief = (event) => {
  if (event === undefined) return 'undefined'
  if (event === null) return 'null'
  if (typeof event !== 'object') return String(event)
  const mark = isSkeletonEvent(event) ? 'marked壳' : '未标记'
  const marker = shellMarkedTrue(event) ? ' __sfpShell=true' : ''
  return `${mark}${marker} type=${String(event.type)} seq=${String(event.seq)} time=${String(event.time)}`
    + ` data=${trunc(jsonOf(event), 120)} dataSha=${sha(jsonOf(event))}`
}

// ==================== 1.5 契约**路径**口径（断言 4 的核心） ====================
//
// 壳天然会丢 payload（这正是壳化的目的：`tool/call` 的壳只有 `callId/name`，真身还有
// `arguments`；`request/context` 的壳只有 `contextWindow`，真身还有 `provider/model`）。
// 所以「快照 vs `[...log]` 剔除标记后逐字节相等」对任何壳都**不可能**成立 —— 断言 4
// 因此改成**逐条按契约路径**判：
//
//   ① 信封：`type/seq/time` 完全相等；
//   ② **契约路径相等**：`REQUIRED_PATHS_BY_TYPE[type]` 里每条路径，只要 `[...log]` 的真身
//      在该路径上有值，快照同路径就必须 **deep-equal**（不许缺、不许不同）；
//   ③ **payload 路径允许缺失**：真身有 payload 而快照同路径为空 → 该条快照必须带
//      `data.__sfpShell === true`（证明「这是壳，不是数据丢了」）；payload 路径**不许给
//      不同值**（只允许缺失）。
//   ④ 标记不变量：快照里只有壳带标记、真身一条都不带；`[...session.log]` 侧真身同样一条都不带。
//
// 路径语法：`lib/shell-contract.js` 的表里用 `a.b.c` 与 `content[].type`（数组元素展开）；
// `'*'` 出现在 `REQUIRED_PATHS_BY_TYPE` 时表示「未枚举」（跳过 ②，交给 ③ 兜底），
// 出现在 `PAYLOAD_PATHS_BY_TYPE` 时表示「该类型所有顶层路径都可能被壳丢掉」（③ 用真身
// 的顶层键逐个核对）。

/**
 * 解析契约路径，返回该路径上的**全部**候选值（`[]` 会展开数组元素；空数组 = 该路径无值）。
 * @param {object | undefined} event - 事件。
 * @param {string} path - 契约路径（`a.b` / `content[].type`）。
 * @returns {unknown[]} 候选值列表。
 */
function valuesAtPath(event, path) {
  let cursors = [event?.data]
  for (const raw of String(path).split('.')) {
    const list = raw.endsWith('[]')
    const key = list ? raw.slice(0, -2) : raw
    const next = []
    for (const cursor of cursors) {
      if (cursor === null || cursor === undefined || typeof cursor !== 'object') continue
      const value = Array.isArray(cursor) ? undefined : cursor[key]
      if (list) {
        if (!Array.isArray(value)) continue
        for (const item of value) next.push(item)
        continue
      }
      if (value !== undefined) next.push(value)
    }
    cursors = next
    if (cursors.length === 0) return []
  }
  return cursors
}

/**
 * 契约路径上的「合并值」：0 个候选 = `undefined`，1 个 = 该值，多个 = 值数组。
 * @param {object | undefined} event - 事件。
 * @param {string} path - 契约路径。
 * @returns {unknown} 合并值。
 */
function pathValueOf(event, path) {
  const values = valuesAtPath(event, path)
  if (values.length === 0) return undefined
  return values.length === 1 ? values[0] : values
}

/** 「为空」的三种形态：缺失 / `null` / 空数组或空对象（壳化的典型表现是 `content: []`）。 */
const isEmptyValue = (value) => value === undefined || value === null
  || (Array.isArray(value) && value.length === 0)
  || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)

/** 路径的根段（`header.tools` → `header`，`content[]` → `content`）。 */
const pathRootOf = (path) => String(path).split('.')[0].replace(/\[\]$/u, '')

/**
 * 该类型的 payload 根集合；`'*'` 返回 `null` 表示「所有顶层路径都可能被丢」。
 * @param {string} type - 事件类型。
 * @returns {Set<string> | null} payload 根集合（`null` = 通配）。
 */
function payloadRootsOf(type) {
  const paths = PAYLOAD_PATHS_BY_TYPE[type] ?? []
  if (paths.includes('*')) return null
  const roots = new Set()
  for (const path of paths) roots.add(pathRootOf(path))
  return roots
}

/**
 * 逐条审计「快照条目 vs 同一 seq 的 `[...session.log]` 条目」是否满足 ①②③。
 *
 * 额外返回**实测计数**（`requiredChecks` / `payloadChecks`）：这是防「空转绿」的护栏 ——
 * 若将来契约表改了、或夹具里没有可比较的路径，计数会掉到 0，输出里一眼能看见。
 *
 * @param {object | undefined} snapshotEntry - 快照里的事件。
 * @param {object | undefined} logEntry - `[...session.log]` 里的事件。
 * @returns {{ violation: string | null, payloadLosses: string[], requiredChecks: number, payloadChecks: number }}
 *   违规描述 / payload 丢失路径 / 实际比较过的契约路径数 / 实际比较过的 payload 路径数。
 */
function auditByContractPaths(snapshotEntry, logEntry) {
  if (snapshotEntry === undefined || snapshotEntry === null) {
    return { violation: '快照缺该条', payloadLosses: [], requiredChecks: 0, payloadChecks: 0 }
  }
  if (logEntry === undefined || logEntry === null) {
    return { violation: 'log 缺该条', payloadLosses: [], requiredChecks: 0, payloadChecks: 0 }
  }
  if (snapshotEntry.type !== logEntry.type || snapshotEntry.seq !== logEntry.seq || snapshotEntry.time !== logEntry.time) {
    return {
      violation: `①信封不等 snapshot=(${String(snapshotEntry.type)}/${String(snapshotEntry.seq)}/${String(snapshotEntry.time)})`
        + ` log=(${String(logEntry.type)}/${String(logEntry.seq)}/${String(logEntry.time)})`,
      payloadLosses: [],
      requiredChecks: 0,
      payloadChecks: 0,
    }
  }
  const type = logEntry.type
  const requiredPaths = REQUIRED_PATHS_BY_TYPE[type] ?? []
  const payloadRoots = payloadRootsOf(type)
  const isPayloadPath = (path) => payloadRoots === null || payloadRoots.has(pathRootOf(path))
  const payloadLosses = []
  let requiredChecks = 0
  let payloadChecks = 0
  // ---- ② 契约路径相等（payload 根下的路径由 ③ 兜底：壳化的目的就是丢它们）----
  for (const path of requiredPaths) {
    if (path === '*') continue
    const genuineValues = valuesAtPath(logEntry, path)
    if (genuineValues.length === 0) continue
    requiredChecks += 1
    const snapshotValues = valuesAtPath(snapshotEntry, path)
    if (isDeepStrictEqual(snapshotValues, genuineValues)) continue
    if (isPayloadPath(path)) {
      // ② 不裁 payload：只登记「真身有、快照空」的丢失，交给 ③ 的标记断言
      if (snapshotValues.length === 0) payloadLosses.push(path)
      continue
    }
    return {
      violation: `②契约路径不等 ${path}：snapshot=${trunc(JSON.stringify(snapshotValues), 120)}`
        + ` vs log=${trunc(JSON.stringify(genuineValues), 120)}`,
      payloadLosses,
      requiredChecks,
      payloadChecks,
    }
  }
  // ---- ③ payload 路径：允许缺失（但要能证明是壳），不许给不同值 ----
  const candidates = payloadRoots === null
    ? Object.keys(logEntry.data ?? {}).filter((key) => key !== SHELL_MARKER)
    : [...payloadRoots]
  for (const path of candidates) {
    const genuineValue = pathValueOf(logEntry, path)
    if (isEmptyValue(genuineValue)) continue
    payloadChecks += 1
    const snapshotValue = pathValueOf(snapshotEntry, path)
    if (isEmptyValue(snapshotValue)) {
      payloadLosses.push(path)
      continue
    }
    if (!isDeepStrictEqual(snapshotValue, genuineValue)) {
      return {
        violation: `③payload 路径给了不同值 ${path}：snapshot=${trunc(JSON.stringify(snapshotValue), 120)}`
          + ` vs log=${trunc(JSON.stringify(genuineValue), 120)}`,
        payloadLosses,
        requiredChecks,
        payloadChecks,
      }
    }
  }
  return { violation: null, payloadLosses, requiredChecks, payloadChecks }
}

const results = []
/**
 * 记录一条断言并立刻打印（期望值与实际值**一律**打印）。
 * @param {string} name - 断言名（失败行固定 `FAIL: <name>`）。
 * @param {boolean} ok - 是否通过。
 * @param {string} expected - 期望值描述。
 * @param {string} actual - 实际值描述。
 * @returns {boolean} `ok` 原样返回。
 */
function check(name, ok, expected, actual) {
  results.push({ name, ok })
  if (ok) say(`PASS ${name}  期望=${expected} 实际=${actual}`)
  else say(`FAIL: ${name}  期望=${expected} 实际=${actual}`)
  return ok
}

const noteLines = []
const note = (line) => {
  if (noteLines.length < 800) noteLines.push(String(line))
}

// ==================== 1. 宿主模块（真宿主，不 mock） ====================

/**
 * 宿主 `@deepseek-ai` 目录解析（与 `tools/probe-*.mjs` 同口径，可用环境变量覆盖）。
 * @returns {string} 目录绝对路径。
 */
function hostModulesDir() {
  if (process.env.DSH_PROBE_HOST_DIR) return process.env.DSH_PROBE_HOST_DIR
  const resources = process.env.DSH_PROBE_RESOURCES_DIR
    ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources')
  return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
}
const hostUrl = (relative) => pathToFileURL(join(hostModulesDir(), relative)).href
const { Session } = await import(hostUrl('dsh-session/lib/index.js'))
const LLM = await import(hostUrl('dsh-llm/lib/index.js'))

// ==================== 2. 合成 seed（宿主工厂 + 宿主 seed 校验） ====================

const PROVIDER = 'probe-provider'
const MODEL = 'probe-model'
const TOOL = {
  name: 'probe_tool',
  description: 'probe tool for the compaction-stale matrix',
  parameters: { type: 'object', properties: { x: { type: 'string' } } },
}
/** 宿主 seed 校验要求无损 JSON（`dsh-session/lib/index.js:1480` 附近）：先过一遍 JSON 往返。 */
const jsonSafe = (value) => JSON.parse(JSON.stringify(value))
/** 独立深拷贝（绝不让宿主的 `deepFreeze` 冻到探针自己那份「磁盘」数据）。 */
const deepCopy = (value) => JSON.parse(JSON.stringify(value))

/** 前缀填充轮数：5 条/轮 × 620 = 3100 条**非 surface** 前缀事件。 */
const FILLER_TURNS = 620
/** 读面轮数：7 条/轮 × 60 = 420 条（含 surface 节点）。 */
const HEAD_TURNS = 60
/** 边界前区条数：断言 3 要「surface 节点前移 10」。 */
const SHRINK_BY = 10
/** 边界前区起始 seq（= `FILLER_TURNS × 5 + 3`：request/header + request/context + turn/start 之后）。 */
const PRELUDE_START = FILLER_TURNS * 5 + 3

/**
 * 用宿主自己的装配器让 `message.content` 与 `data.stream` 严格自洽。
 * @param {string} text - 文本。
 * @param {{id: string, name: string, arguments: string}[]} calls - 工具调用。
 * @returns {{stream: object[], content: object[]}} 结算结果。
 */
function settlement(text, calls) {
  const stream = []
  let t = 1_000_000
  if (text.length > 0) {
    stream.push({ type: 'text-chunks', time0: t, index: 0, dt: [], texts: [text] })
    t += 1
  }
  for (const [i, call] of calls.entries()) {
    stream.push({
      type: 'tool-call-chunks',
      time0: t,
      index: text.length > 0 ? i + 1 : i,
      dt: [],
      id: call.id,
      name: call.name,
      args: [call.arguments],
    })
    t += 1
  }
  return { stream, content: LLM.assembleAssistantStream(stream).blocks() }
}

/**
 * 造一份覆盖真实事件词表的合成会话（seq 连续、末条 `session/end-seed`）。
 *
 * 布局（关键：**前 3100 条一个 surface 节点都没有**，所以 `boundary = min(nodes)`
 * 由读面区第一条消息决定，前缀才有整段可壳化槽位）：
 *
 *     [0, 3100)          turn/start + step/start|end —— 全部可壳化、非物化 → 前缀壳
 *     3100 request/header（构造期类型：必真身）
 *     3101 request/context（同上）
 *     3102 turn/start
 *     3103..3112         10 × step/start   ← 断言 3 的靶子（[boundary-10, boundary)）
 *     3113 system/message（第一条 surface 节点 → boundary）
 *     3114..             读面区真实消息（surface 节点 + 尾部真身）
 *
 * @returns {object[]} 事件数组（`seq === 下标`）。
 */
function buildSyntheticSession() {
  const events = []
  /**
   * 追加一条事件。
   * @param {string} type - 事件类型。
   * @param {object} data - `data`。
   * @param {object} [extra] - 信封额外字段（`surfaceOp` / `sourceEventSeqs`）。
   * @returns {number} 该事件的 seq。
   */
  const push = (type, data, extra) => {
    events.push(jsonSafe({ type, seq: events.length, time: 1_760_000_000_000 + events.length, data, ...(extra ?? {}) }))
    return events.length - 1
  }

  // ---- A. 前缀填充：非 surface（无 surfaceOp → 不进 surface nodes），且全部可壳化 ----
  for (let turn = 1; turn <= FILLER_TURNS; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('step/end', { turn, step: 1 })
    push('step/start', { turn, step: 2 })
    push('step/end', { turn, step: 2 })
  }

  // ---- B. 读面 ----
  const firstTurn = FILLER_TURNS + 1
  push('request/header', {
    header: { config: { provider: PROVIDER, model: MODEL }, tools: [TOOL] },
    reason: 'initial',
  })
  push('request/context', { provider: PROVIDER, model: MODEL, contextWindow: 262144 })
  push('turn/start', { turn: firstTurn })
  if (events.length !== PRELUDE_START) {
    throw new Error(`fixture layout drifted: prelude starts at ${events.length}, expected ${PRELUDE_START}`)
  }
  // 边界前区：**紧贴第一条 surface 节点**的 10 条可壳化事件（断言 3 的靶子）。
  for (let index = 0; index < SHRINK_BY; index += 1) {
    push('step/start', { turn: firstTurn, step: 10 + index })
  }
  // 第一条 surface 节点：`boundary = min(surfaceManager.nodes)` = 这条的 seq。
  push(
    'system/message',
    { turn: firstTurn, step: 20, message: LLM.createSystemMessage('probe system prompt for the compaction-stale matrix') },
    { surfaceOp: 'append' },
  )

  const headerSeq = 3100
  for (let index = 0; index < HEAD_TURNS; index += 1) {
    const turn = firstTurn + index
    push('turn/start', { turn })
    push('step/start', { turn, step: 30 })
    // `user/message` 的 `data` **就是消息本身**（宿主 `assertMessageEventShape`：
    // `type === 'user/message' ? record : record.message`），不能包一层 `message`。
    push(
      'user/message',
      LLM.createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `probe prompt for turn ${turn}` }],
      }),
      { surfaceOp: 'append' },
    )
    const callId = LLM.ToolCallId(`call-${turn}-1`)
    const settle = settlement(`probe reasoning for turn ${turn}`, [
      { id: callId, name: TOOL.name, arguments: JSON.stringify({ x: String(turn) }) },
    ])
    push(
      'assistant/message',
      {
        turn,
        step: 30,
        message: LLM.createAssistantMessage({
          content: settle.content,
          source: { provider: PROVIDER, model: MODEL },
        }),
        stream: settle.stream,
        usage: { inputTokens: 100 + index, outputTokens: 40, totalTokens: 140 + index },
      },
      { surfaceOp: 'append' },
    )
    push(
      'developer/message',
      {
        turn,
        step: 30,
        message: LLM.createDeveloperMessage({
          source: { kind: 'tool-registry' },
          content: [{ type: 'tool-addition', toolName: TOOL.name }],
        }),
        headerSeq,
      },
      { surfaceOp: 'append', sourceEventSeqs: [headerSeq] },
    )
    push('step/end', { turn, step: 30 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  push('session/end-seed', {})
  return events
}

// ==================== 3. 夹具注册表（每个会话一份「盘」） ====================

const SESSION_A = 'compaction-stale-probe-A'
const SESSION_B = 'compaction-stale-probe-B'
/** 合成会话模板（只造一次；每个会话各自深拷贝一份，宿主 `deepFreeze` 不会互相污染）。 */
const SESSION_TEMPLATE = buildSyntheticSession()
if (SESSION_TEMPLATE.length < 3200) {
  say(`FIXTURE-BROKEN 合成会话只有 ${SESSION_TEMPLATE.length} 条（packed 闸门 MIN_EVENTS=3000，夹具要求 3200+）`)
  process.exit(1)
}

/** sessionId → { seed, disk }：`seed` 交给宿主，`disk` 是 `rangeRead` 的唯一数据源。 */
const fixtures = new Map()
/**
 * 注册一个会话夹具。
 * @param {string} id - 会话 id。
 * @returns {{seed: object[], disk: object[]}} 夹具。
 */
function registerFixture(id) {
  const fixture = { seed: deepCopy(SESSION_TEMPLATE), disk: deepCopy(SESSION_TEMPLATE) }
  fixtures.set(id, fixture)
  return fixture
}
registerFixture(SESSION_A)
registerFixture(SESSION_B)

/**
 * 模拟磁盘按区间读真身（插件唯一真身来源）。
 * 调用方可能是 `Session` 实例，也可能是 `{ id }` 引用（`refreshBoundary` / 合并读）。
 * @param {unknown} sessionLike - 会话或 `{ id }`。
 * @param {number} lo - 起点（含）。
 * @param {number} hi - 终点（不含）。
 * @returns {object[]} 事件数组（**独立副本**，不让插件的标记/冻结反噬探针数据）。
 */
function rangeRead(sessionLike, lo, hi) {
  const fixture = fixtures.get(sessionLike?.id)
  if (fixture === undefined) return []
  const from = Math.max(0, Math.trunc(Number(lo)) || 0)
  const to = Math.min(fixture.disk.length, Math.trunc(Number(hi)) || 0)
  if (to <= from) return []
  return deepCopy(fixture.disk.slice(from, to))
}

// ==================== 4. 装 packed 会话（生产 `prepare` 路径） ====================

/** 只实现 `prepare`：与 `tools/probe-packed-wired.mjs` 同口径（`sessions.get` 缺省 → 视为只读会话）。 */
class ProbeStore {
  /**
   * @param {string} id - 会话 id。
   * @returns {object} 宿主 `Session` 实例（seed 会被 `deepFreeze`）。
   */
  prepare(id) {
    const fixture = fixtures.get(id)
    if (fixture === undefined) throw new Error(`no fixture for session ${id}`)
    return Session.create(id, deepCopy(fixture.seed))
  }
}

const store = new ProbeStore()
const handle = installWindowedLog({
  sessions: store,
  enabled: true,
  diag: note,
  rangeRead,
  keepFloorEvents: 300,
  fastRestore: false,
  packedShell: true,
})

/**
 * 打开一个 packed 会话，并把「断言要先看见的东西」一次性取出来。
 * @param {string} id - 会话 id。
 * @returns {object} `{ id, session, record, sidecar, fixture, total, boundary, nodes, snapshot }`。
 */
function openPackedSession(id) {
  let session
  try {
    session = store.prepare(id)
  } catch (error) {
    say(`FIXTURE-BROKEN 宿主 Session.create 拒绝了合成 seed（${id}）：${reasonOf(error)}`)
    process.exit(1)
  }
  const logIsContainer = !Array.isArray(session.log) && typeof session.log?.realAt === 'function'
  const record = compactRecordOfSession(session)
  const total = session.log.length
  const packedLine = noteLines.filter((line) => /PACKED-APPLY/.test(line)).slice(-1)[0]
  say(`[${id}] total=${total}；PACKED-APPLY=${packedLine === undefined ? '（缺失）' : trunc(packedLine, 240)}`)
  if (!logIsContainer || record === undefined || record.store === undefined) {
    say(`FIXTURE-BROKEN 没装上 packed 容器（${id}）：logIsContainer=${logIsContainer}`
      + ` record=${record !== undefined} store=${record?.store !== undefined}`
      + `；PACKED 失败行=${noteLines.filter((line) => /PACKED/.test(line)).slice(-2).join(' | ') || '无'}`)
    process.exit(1)
  }
  const nodes = session.surfaceManager?.nodes
  const boundary = typeof record.prefixLength === 'number' ? record.prefixLength : -1
  say(`[${id}] boundary(prefixLength)=${boundary}；min(surface nodes)=${Array.isArray(nodes) ? Math.min(...nodes) : 'n/a'}`
    + `；nodes=${Array.isArray(nodes) ? nodes.length : 'n/a'}；tail=${Array.isArray(record.tailEvents) ? record.tailEvents.length : 'n/a'}`)
  return { id, session, record, sidecar: record.store, fixture: fixtures.get(id), total, boundary, nodes }
}

/**
 * 选一条「断言 1/2」的改写靶子：**前缀**（`seq < prefixLength`）、快照里是壳、
 * `data` 里带 1 位十进制数字（改一位数字 → `log.length` 与 JSON 序列化长度都不变）。
 * @param {object} context - `openPackedSession` 的返回值。
 * @param {readonly object[]} snapshot - 改写前的全量快照。
 * @returns {number} 目标 seq（找不到返回 -1）。
 */
function pickRewriteTarget(context, snapshot) {
  const { sidecar, boundary, total, fixture } = context
  const limit = Math.min(boundary > 0 ? boundary : total, total)
  for (let seq = 0; seq < limit; seq += 1) {
    const shot = snapshot[seq]
    if (!isSkeletonEvent(shot)) continue
    const genuine = fixture.disk[seq]
    if (genuine === undefined) continue
    if (typeof sidecar.shellAt !== 'function') continue
    if (shellEventAt(sidecar, seq, { allowPayload: true }) === undefined) continue
    const json = JSON.stringify(jsonSafe(genuine.data ?? {}))
    if (!/"turn":\d/u.test(json) && !/"step":\d/u.test(json)) continue
    return seq
  }
  return -1
}

/**
 * 同长度改写：把 `data` 里**第一个** `turn`/`step` 数字改成另一个**同位数**数字。
 * 约束（缺一不可）：`log.length` 不变；`JSON.stringify(event)` 长度不变（同位数）；
 * 形状不变（还是 `{turn,step}` 这类标量对象）。
 * @param {object} event - 原事件（不会被修改）。
 * @returns {{event: object, field: string, from: number, to: number} | undefined} 改写结果。
 */
function rewriteSameLength(event) {
  const rewritten = jsonSafe(event)
  for (const field of ['turn', 'step']) {
    const value = rewritten?.data?.[field]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) continue
    const text = String(value)
    const next = text.endsWith('9') ? null : `${text.slice(0, -1)}${Number(text.slice(-1)) + 1}`
    if (next === null || next.length !== text.length) continue
    rewritten.data[field] = Number(next)
    return { event: rewritten, field, from: value, to: Number(next) }
  }
  return undefined
}

/**
 * 「列失效」观测：当前 `columnsStale` + 受影响 seq 的壳。
 * @param {object} context - `openPackedSession` 的返回值。
 * @param {number} seq - 受影响 seq。
 * @returns {{stale: boolean, shell: object | undefined}} 观测点。
 */
function staleProbe(context, seq) {
  return {
    stale: context.sidecar.columnsStale === true,
    shell: shellEventAt(context.sidecar, seq, { allowPayload: true }),
  }
}

/**
 * 观测点摘要（期望值/实际值都靠它打印）。
 * @param {{stale: boolean, shell: object | undefined}} point - 观测点。
 * @returns {string} 摘要。
 */
const pointBrief = (point) => `columnsStale=${String(point.stale)}`
  + ` shellEventAt=${point.shell === undefined ? 'undefined' : brief(point.shell)}`

// ==================== 5. 会话 A：同长度改写（断言 1、2） ====================

const contextA = openPackedSession(SESSION_A)
const snapshotA1 = contextA.session.snapshotEvents()
const shellsA1 = snapshotA1.reduce((count, event) => count + (isSkeletonEvent(event) ? 1 : 0), 0)
say(`[${SESSION_A}] 第一次全量快照：${snapshotA1.length} 条，其中壳 ${shellsA1} 条`)
if (DUMP) {
  for (const seq of [0, 1, 2, contextA.boundary - 1, contextA.boundary]) {
    say(`  dump seq=${seq} snapshot=${brief(snapshotA1[seq])}`
      + ` shellEventAt=${brief(shellEventAt(contextA.sidecar, seq, { allowPayload: true }))}`
      + ` log=${brief(contextA.session.log[seq])}`)
  }
}

const target = pickRewriteTarget(contextA, snapshotA1)
if (target < 0) {
  say(`FIXTURE-BROKEN [${SESSION_A}] 前缀里找不到「快照是壳 + data 含数字标量」的改写靶子（断言 1/2 无法表达）`)
  process.exit(1)
}
const targetBefore = contextA.fixture.disk[target]
const shellBefore = shellEventAt(contextA.sidecar, target, { allowPayload: true })
const rewrite = rewriteSameLength(targetBefore)
if (rewrite === undefined) {
  say(`FIXTURE-BROKEN 靶子 seq=${target} 的 data 里没有可同位数改写的数字标量：${brief(targetBefore)}`)
  process.exit(1)
}
const rewrittenEvent = rewrite.event
say(`[${SESSION_A}] 改写靶子：seq=${target}（前缀，快照里是壳=${String(isSkeletonEvent(snapshotA1[target]))}）`
  + ` ${rewrite.field}: ${rewrite.from} → ${rewrite.to}；JSON 长度 ${JSON.stringify(targetBefore).length} → ${JSON.stringify(rewrittenEvent).length}`)
say(`  改写前（真身）：${brief(targetBefore)}`)
say(`  改写后（真身）：${brief(rewrittenEvent)}`)
say(`  改写前列壳：${brief(shellBefore)}`)

// 走 surface-body 回填路径：`log[seq] = 真身`，长度不变（容器收进保留集）。
const lengthBeforeWrite = contextA.session.log.length
contextA.session.log[target] = rewrittenEvent
const lengthAfterWrite = contextA.session.log.length
// 同步落到「磁盘」：模拟压缩把改写写回持久层（否则按需读盘会合法地取到旧正文，
// 会把「列失效」与「盘上旧值」两种原因混在一起）。
contextA.fixture.disk[target] = deepCopy(rewrittenEvent)

const staleAtWrite = staleProbe(contextA, target)
const snapshotB1 = contextA.session.snapshotEvents()
const staleAfterSnapshot = staleProbe(contextA, target)
say(`[${SESSION_A}] 写后立刻：${pointBrief(staleAtWrite)}`)
say(`[${SESSION_A}] 消费方取过快照后：${pointBrief(staleAfterSnapshot)}`)

// ---- 断言 1：stale-snapshot ----
check(
  'stale-snapshot',
  sameEvent(snapshotB1[target], rewrittenEvent),
  `第二次 snapshotEvents() 第 ${target} 条 = 改写后真身（${brief(rewrittenEvent)}）`,
  `${brief(snapshotB1[target])}`
  + `；与第一次快照同位同对象=${snapshotB1[target] === snapshotA1[target]}`
  + `；与改写前相等=${sameEvent(snapshotB1[target], targetBefore)}`
  + `；log.length ${lengthBeforeWrite}→${lengthAfterWrite}（必须不变）`,
)

// ---- 断言 2：columns-stale-shell-refused ----
const stalePoints = [staleAtWrite, staleAfterSnapshot].filter((point) => point.stale)
const staleSeen = stalePoints.length > 0
const allStaleShellsRefused = stalePoints.every((point) => point.shell === undefined)
check(
  'columns-stale-shell-refused',
  staleSeen && allStaleShellsRefused,
  `改写后必须观测到 record.store.columnsStale===true，且 columnsStale===true 的每个观测点上`
  + ` shellEventAt(record.store, ${target}, {allowPayload:true})===undefined（不给旧标量壳）`,
  `观测到 stale 的观测点 ${stalePoints.length}/2`
  + `；写后立刻[${pointBrief(staleAtWrite)}]`
  + `；取快照后[${pointBrief(staleAfterSnapshot)}]`
  + `；旧标量壳 dataSha=${sha(jsonOf(shellBefore))}`
  + `；列存声明原因=${JSON.stringify(contextA.sidecar.columnsStaleReason ?? '(未实现该字段)')}`,
)

// ==================== 6. 会话 B：surface 节点前移 10（断言 3）→ 再改写（断言 4） ====================

const contextB = openPackedSession(SESSION_B)
const snapshotB1Stale = contextB.session.snapshotEvents()
const shellsB1 = snapshotB1Stale.reduce((count, event) => count + (isSkeletonEvent(event) ? 1 : 0), 0)
say(`[${SESSION_B}] 第一次全量快照：${snapshotB1Stale.length} 条，其中壳 ${shellsB1} 条`)

const nodesArray = contextB.session.surfaceManager?.nodes
if (!Array.isArray(nodesArray) || nodesArray.length === 0) {
  say(`FIXTURE-BROKEN [${SESSION_B}] surfaceManager.nodes 不是数组/为空（断言 3 无法表达）`)
  process.exit(1)
}
const boundaryBeforeShrink = typeof contextB.record.prefixLength === 'number' ? contextB.record.prefixLength : -1
const minBeforeShrink = Math.min(...nodesArray)
const shrinkSeqs = []
for (let seq = minBeforeShrink - SHRINK_BY; seq < minBeforeShrink; seq += 1) {
  if (seq >= 0 && seq < contextB.total) shrinkSeqs.push(seq)
}
// 先记证据：这 10 条**移动前**在快照里是不是壳（是壳，断言才真的咬得住「必须改判真身」）。
const shellsBeforeShrink = shrinkSeqs.filter((seq) => isSkeletonEvent(snapshotB1Stale[seq])).length
const boundaryShrunkBefore = handle.stats()?.boundaryShrunk
const supportsBoundaryCounter = typeof boundaryShrunkBefore === 'number'
say(`[${SESSION_B}] 节点前移 ${SHRINK_BY}：min(nodes) ${minBeforeShrink} → ${shrinkSeqs[0]}`
  + `（靶子 [${shrinkSeqs[0]},${minBeforeShrink})，当前是壳的 ${shellsBeforeShrink}/${shrinkSeqs.length} 条）`)

// **人为让 surface 节点前移 10**：宿主压缩后节点集合会变，`min(nodes)` 可能变小。
for (const seq of shrinkSeqs) nodesArray.push(seq)

const snapshotB2 = contextB.session.snapshotEvents()
const boundaryShrunkAfter = handle.stats()?.boundaryShrunk
const boundaryShrunkDelta = supportsBoundaryCounter && typeof boundaryShrunkAfter === 'number'
  ? boundaryShrunkAfter - boundaryShrunkBefore
  : Number.NaN
const shrinkGenuine = shrinkSeqs.filter((seq) => !isSkeletonEvent(snapshotB2[seq])
  && sameEvent(snapshotB2[seq], contextB.fixture.disk[seq]))
const shrinkReport = shrinkSeqs
  .map((seq) => `${seq}:${isSkeletonEvent(snapshotB2[seq])
    ? '壳'
    : (sameEvent(snapshotB2[seq], contextB.fixture.disk[seq]) ? '真身' : '内容不符')}`)
  .join(' ')
say(`[${SESSION_B}] 节点前移后：prefixLength ${boundaryBeforeShrink} → ${contextB.record.prefixLength}`
  + `；boundaryShrunk ${String(boundaryShrunkBefore)} → ${String(boundaryShrunkAfter)}`)

// ---- 断言 3：boundary-shrink-genuine ----
check(
  'boundary-shrink-genuine',
  shrinkSeqs.length === SHRINK_BY
  && shrinkGenuine.length === SHRINK_BY
  && (supportsBoundaryCounter ? boundaryShrunkDelta === 1 : true),
  `[${minBeforeShrink - SHRINK_BY},${minBeforeShrink}) 共 ${SHRINK_BY} 条全部为真身`
  + `（isSkeletonEvent===false 且逐键等于真身）且 boundaryShrunk +1`
  + `（插件提供该计数=${String(supportsBoundaryCounter)}；未提供时以「10 条都不是壳」为等价判据）`,
  `真身 ${shrinkGenuine.length}/${SHRINK_BY}；boundaryShrunk delta=${supportsBoundaryCounter ? String(boundaryShrunkDelta) : 'n/a（未提供该计数）'}`
  + `；prefixLength ${boundaryBeforeShrink}→${contextB.record.prefixLength}`
  + `；移动前是壳 ${shellsBeforeShrink}/${shrinkSeqs.length} 条；逐条 ${shrinkReport}`,
)

// ---- 断言 4 的前置：**第二次变化**（在同一个会话上再做一次同长度改写） ----
const targetB = pickRewriteTarget(contextB, snapshotB1Stale)
if (targetB < 0) {
  say(`FIXTURE-BROKEN [${SESSION_B}] 找不到第二处改写靶子（断言 4 无法表达「两次变化后」）`)
  process.exit(1)
}
const rewriteB = rewriteSameLength(contextB.fixture.disk[targetB])
if (rewriteB === undefined) {
  say(`FIXTURE-BROKEN [${SESSION_B}] 靶子 seq=${targetB} 不可同长度改写：${brief(contextB.fixture.disk[targetB])}`)
  process.exit(1)
}
contextB.session.log[targetB] = rewriteB.event
contextB.fixture.disk[targetB] = deepCopy(rewriteB.event)
say(`[${SESSION_B}] 第二次变化：seq=${targetB} ${rewriteB.field} ${rewriteB.from} → ${rewriteB.to}`
  + `（log.length=${contextB.session.log.length}，不变）`)

// ==================== 7. 断言 4：snapshotEvents() ≡ [...session.log]（契约**路径**口径） ====================
//
// 口径修正（这一版才是可满足的）：**壳天然丢 payload**（`tool/call` 的壳只有
// `callId/name`，`arguments` 是 payload；`request/context` 的壳只有 `contextWindow`，
// `provider/model` 被丢），所以「剔除标记后逐字节相等」对任何壳都不可能成立。
// 改成逐条按契约路径判（详见本文件 §1.5 的 ①~④）：
//
//   ① `type/seq/time` 完全相等；
//   ② `REQUIRED_PATHS_BY_TYPE[type]` 每条路径：真身有值 ⇒ 快照同路径 deep-equal；
//   ③ payload 路径允许快照缺失，但真身有、快照为空时该条快照必须带 `__sfpShell === true`；
//      （payload 路径不许给不同值 —— 只允许缺失）
//   ④ 标记不变量：快照侧只有壳带标记、真身一条不带；`[...session.log]` 侧真身一条不带。

const finalSnapshot = contextB.session.snapshotEvents()
let logEvents
let logError
try {
  logEvents = [...contextB.session.log]
} catch (error) {
  logError = error
}

/** 快照侧：壳（`isSkeletonEvent`）条数 / 其中带标记的条数 / 真身里带标记的条数。 */
const snapShells = finalSnapshot.filter((event) => isSkeletonEvent(event))
const snapShellsMarked = snapShells.filter((event) => shellMarkedTrue(event)).length
const snapGenuineMarked = finalSnapshot.filter((event) => !isSkeletonEvent(event) && hasShellMarker(event)).length
/** log 侧：带标记总条数 / 其中是壳的条数 / 其中是**真身**的条数。 */
const logMarkedEvents = logError === undefined ? logEvents.filter((event) => hasShellMarker(event)) : []
const logMarkedShells = logMarkedEvents.filter((event) => isSkeletonEvent(event)).length
const logMarkedGenuine = logMarkedEvents.filter((event) => !isSkeletonEvent(event))

/** 逐条审计结果：①②③ 的违规、payload 丢失但**没有**壳标记的条目、payload 丢失总数。 */
const audit = {
  violations: [],
  payloadLosses: 0,
  unmarkedPayloadLosses: [],
  entries: 0,
  markedWithPayloadLoss: 0,
  requiredChecks: 0,
  payloadChecks: 0,
}
if (logError === undefined) {
  const limit = Math.max(finalSnapshot.length, logEvents.length)
  for (let index = 0; index < limit; index += 1) {
    audit.entries += 1
    const result = auditByContractPaths(finalSnapshot[index], logEvents[index])
    audit.requiredChecks += result.requiredChecks
    audit.payloadChecks += result.payloadChecks
    if (result.violation !== null) audit.violations.push({ seq: index, violation: result.violation })
    if (result.payloadLosses.length === 0) continue
    audit.payloadLosses += result.payloadLosses.length
    const marked = shellMarkedTrue(finalSnapshot[index])
    if (marked) audit.markedWithPayloadLoss += 1
    else audit.unmarkedPayloadLosses.push({ seq: index, type: finalSnapshot[index]?.type, paths: result.payloadLosses })
  }
}
const rewrittenKeptInSync = logError === undefined
  && auditByContractPaths(finalSnapshot[targetB], logEvents[targetB]).violation === null
const firstViolation = audit.violations[0]
const firstViolationDetail = firstViolation === undefined
  ? ''
  : `；首条违规 seq=${firstViolation.seq}（isPayload=${String(contextB.sidecar.isPayload?.(firstViolation.seq))}）`
    + `：${firstViolation.violation}｜snapshot=${brief(finalSnapshot[firstViolation.seq])}`
    + `｜log=${brief(logEvents[firstViolation.seq])}`
const firstUnmarkedDetail = audit.unmarkedPayloadLosses.length === 0
  ? ''
  : `；未带标记的 payload 丢失 seq=${audit.unmarkedPayloadLosses[0].seq}`
    + ` type=${String(audit.unmarkedPayloadLosses[0].type)} paths=${audit.unmarkedPayloadLosses[0].paths.join('|')}`
    + `（snapshot 是否壳=${String(isSkeletonEvent(finalSnapshot[audit.unmarkedPayloadLosses[0].seq]))}）`
// payload 丢失但**带标记**的样本（正常形态，打出来给复核：证明「这是壳，不是数据丢了」）
const markedLossSample = audit.markedWithPayloadLoss === 0
  ? ''
  : (() => {
      const seq = finalSnapshot.findIndex((event) => {
        if (!shellMarkedTrue(event)) return false
        return auditByContractPaths(event, logEvents?.[event.seq]).payloadLosses.length > 0
      })
      if (seq < 0) return ''
      return `；带标记的 payload 丢失样本 seq=${seq} type=${String(finalSnapshot[seq]?.type)}`
        + ` __sfpShell=${String(finalSnapshot[seq]?.data?.[SHELL_MARKER])}`
        + `：快照(剔除标记)=${trunc(contentJsonOf(finalSnapshot[seq]), 100)}`
        + ` vs 真身=${trunc(contentJsonOf(logEvents?.[seq]), 100)}`
    })()

// ---- 断言 4：snapshot-equals-log（①信封 ②契约路径 ③payload 缺失须有壳标记 ④标记不变量） ----
check(
  'snapshot-equals-log',
  logError === undefined
  && finalSnapshot.length === (logEvents?.length ?? -1)
  && audit.violations.length === 0
  && audit.unmarkedPayloadLosses.length === 0
  && snapShellsMarked === snapShells.length
  && snapGenuineMarked === 0
  && logMarkedGenuine.length === 0,
  '①type/seq/time 完全相等 ②每个事件的 REQUIRED_PATHS_BY_TYPE 路径上，真身有值则快照同路径 deep-equal'
  + ' ③真身有 payload 而快照同路径为空时，该条快照必须带 data.__sfpShell===true（且 payload 不许给不同值）'
  + ' ④快照侧只有壳带标记、真身带标记数=0；[...session.log] 侧真身带标记数=0'
  + '（含被改写的那条 targetB）',
  logError !== undefined
    ? `[...session.log] 抛错：${reasonOf(logError)}`
    : `①长度 ${finalSnapshot.length} vs ${logEvents.length}；被改写那条 seq=${targetB} 合规=${String(rewrittenKeptInSync)}`
      + ` ②③逐条审计 ${audit.entries} 条：实测比较契约路径 ${audit.requiredChecks} 条、payload 路径 ${audit.payloadChecks} 条`
      + `（计数为 0 = 空转，说明契约表或夹具失效）`
      + `；信封/契约路径/payload 不同值违规 ${audit.violations.length} 条`
      + `；payload 丢失 ${audit.payloadLosses} 处（带壳标记 ${audit.markedWithPayloadLoss} 条、未带标记 ${audit.unmarkedPayloadLosses.length} 条）`
      + ` ④快照壳 ${snapShells.length} 条，带标记 ${snapShellsMarked}/${snapShells.length}；快照真身带标记 ${snapGenuineMarked} 条；`
      + `log 带标记 ${logMarkedEvents.length} 条（壳 ${logMarkedShells} 条、真身 ${logMarkedGenuine.length} 条）`
      + firstViolationDetail
      + firstUnmarkedDetail
      + markedLossSample,
)

// ==================== 8. 汇总 ====================

const finalStats = handle.stats() ?? {}
say('')
say(`统计：snapshotCacheHits=${String(finalStats.snapshotCacheHits)}`
  + ` snapshotCacheInvalidations=${String(finalStats.snapshotCacheInvalidations)}`
  + ` boundaryRecomputes=${String(finalStats.boundaryRecomputes)}`
  + ` boundaryShrunk=${String(finalStats.boundaryShrunk)}`
  + ` snapshotPrefixShells=${String(finalStats.snapshotPrefixShells)}`
  + ` snapshotMergedEvents=${String(finalStats.snapshotMergedEvents)}`)
try {
  handle.stop()
} catch {
  // 停不下来不影响断言结论（进程马上退出）。
}

const failed = results.filter((item) => !item.ok)
say('')
if (failed.length === 0) {
  say('===== ALL PASS =====')
  process.exit(0)
}
say(`失败断言：${failed.map((item) => item.name).join(', ')}（共 ${failed.length}/${results.length} 条）`)
say('（本探针表达的是**最终契约**；失效机制未落地时它就是红的，不许放宽断言）')
process.exit(1)
