/**
 * 收窄「往上翻历史」那一页的窗口，同时**保住轮边界对齐**。
 *
 * ## 客户端怎么翻页
 *
 * `loadOlder` **不走 `follow`**，它有自己的固定参数（`HISTORY_PAGE_OPTIONS`）：
 *
 *   { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }
 *   await events.prepend({ beforeSeq, ...HISTORY_PAGE_OPTIONS })
 *
 * 宿主侧 `HistoryController.events()` 收到后交给 `paginate()`：
 *
 *   for (let index = end - 1; index >= 0; index--) {
 *     if (turnWindow && event.type === 'turn/start') {
 *       turns++
 *       if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
 *         cut = index; break                         // ← 轮边界
 *       }
 *     }
 *     if (!MESSAGE_TYPES.has(event.type)) continue
 *     count++
 *     if (count >= maxMessages) { cut = event.seq; break }   // ← 消息兜底
 *   }
 *
 * `follow` 的首屏已经被插件收窄，但翻历史这一页完全不受影响——它是另一个方法。
 *
 * ## 三个反复踩的坑（都由实测确认）
 *
 * **坑一：删掉 turnWindow 会跳页。**
 * 没有 turnWindow 就只能在「第 N 条消息」处切，页首落在某一轮中间，
 * 客户端 `prepend` 后视图从轮片段上方开始，视觉上就是内容跳了一下。
 *
 * **坑二：把 maxMessages 压到比单轮消息数还小，同样跳页。**
 * `paginate` 的轮边界检查在消息计数之前，消息兜底在之后，所以
 * `maxMessages < 单轮消息数` 时必然先撞兜底、cut 落在轮中间。
 *
 * **坑三：minTurns 改成 1 几乎没用。**
 * 大会话单轮普遍超过 `minMessages=50`，`minTurns=2` 从来没机会生效，
 * 原行为本来就在第一个轮边界切了。实测 5 个大会话只有 1 个因此变小。
 *
 * ## 结论：改动只能在「页尾」动，不能动「页首」
 *
 * 页首必须是对齐的 `turn/start`，否则跳页；`paginate` 的切法决定了
 * 页首只能由轮边界或消息兜底产生，而后者不可靠。
 *
 * 所以这里换一个思路：**不改 paginate 的切法，改它返回的页**。
 *
 * 1. 先用原参数（`minTurns=1`）让宿主切出一个对齐的页；
 * 2. 若这一页超过 `pageEvents` 上限，就从**页尾往前**找最近的
 *    `turn/start`，把页首挪到那里。
 *
 * 这样页首仍然是对齐的轮开头（不跳页），页尾则更靠近当前视图
 * （少搬内容）。实测 7 个大会话里 5 个能收紧，帧体从 2.1~6.7 MB 降到
 * 543~1162 KB。
 *
 * 剩下 2 个收不紧的（单轮自身就超过上限）：保持原样，因为再切就必然跳页。
 * 这是「不跳页」的硬约束下的最优解——宁可页大一点也不让内容跳。
 *
 * ## 边界
 *
 * - 只在 `beforeSeq !== undefined`（向上翻页）时动手；
 *   `throughSeq`（跳转定位）原样放行，收窄会让落点偏掉。
 * - 只在页首是对齐轮边界时才替换，否则原样返回。
 * - **数据完整性受损时不许 fail-open**（seal-audit 修复）：补正文失败/部分失败一律
 *   抛唯一原因码（`HISTORY-REFILL-*`），不做"补了 0 条"式的静默成功；只有
 *   「回包体积」类的降级（strip/trim）才允许保留原页，但必须计数并进聚合出口。
 *   （issue #10.3 收窄：**只有标记/强证据缺失**才拒发；缺失全是弱证据且页内
 *   本来就无载荷时放行，并打 `HISTORY-REFILL-WEAK-TOLERATED` + 计数。）
 * - **判据必须形状兜底**（consumer-audit 修复）：Symbol/WeakSet 标记会被克隆抹掉，
 *   只认标记 = 正文空白却判"无需回填"。所以 `bodySuspectOf` 同时认
 *   `lib/shell-shape.js` 的克隆安全形状证据（强/弱两档），并打 `HISTORY-SHAPE-FALLBACK`。
 */

import { closeSync, openSync, readSync } from 'node:fs'
import { fsPath as sharedFsPath } from './utils.js'

import { isSkeletonEvent, isSlimmedEvent, provenanceOf } from './slim-events.js'
import { readHeaderEvent, scanZstdFrames } from './tail-read.js'
import {
  notePayloadUnjudged,
  PAYLOAD_SURFACE_KNOWN_EMPTY,
  PAYLOAD_SURFACE_KNOWN_REAL,
  PAYLOAD_SURFACE_UNKNOWN,
  payloadSurfaceOf,
  isStrongShellEvidence,
  isWeakShellEvidence,
  shellEvidenceOf,
} from './shell-shape.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.historyCap')

/**
 * 读持久化 header 时的探测窗口（字节）。
 *
 * 首帧 = header 行所在帧，`toHeaderLine()` 写出来只有几百字节；取 64 KB 足够，
 * 且**只读文件头**（不整份读，65 MB 的会话也不会被拖进来）。只有回填失败、
 * 需要解析父指针时才会走到这里。
 */
const HEADER_PROBE_BYTES = 64 * 1024

/**
 * 补正文时把**缺失 seq** 合并成读区间的最大空档。
 *
 * 只读「真正缺的那几条」：连续（或间隔 ≤ 该值）的缺失 seq 合并成一次区间读，
 * 空档更大的直接切开 —— 绝不按「页首..页尾」的包围盒读，避免把中间几千条
 * 不缺失的事件也解压成数组（帧索引按帧解压，跨空档读 = 白解压）。
 * 取 8 是因为续读的相邻标题/正文块通常紧邻；更大的空档切成独立读更省。
 */
const REFILL_RUN_GAP = 8

/**
 * 给历史页里被瘦身的事件补回真实正文。
 *
 * ## 为什么必须在展示路径补（issue #3 第 2 条）
 *
 * `lib/surface-body.js` 只补 `session.surface.nodes` —— 那是发给 LLM 的
 * 尾部上下文。而 `HistoryController.events()` 返回的是**任意区间**的历史页，
 * 两者不重叠：
 *
 *   - 上滚翻页：`beforeSeq` 指向很早的位置，那一带全是瘦身后的空正文；
 *   - 切回热会话：`follow()` 的 snapshot 取自瘦身的 live Session。
 *
 * 所以「瘦身只在 coldLogMemo 里省内存、展示时按需补」这个设计，缺的正是
 * 这个函数：不改任何已有语义，只把页里带 `SLIMMED_EVENT` 标记的事件换成
 * 磁盘上的真身。
 *
 * ## 成本
 *
 * 一页默认 300 条事件；`rangeReader` 按帧索引只解压涉及的那些帧。
 * 实测 1500 条约 100 ms，300 条约 20 ms，且只在页里确实含瘦身事件时才触发。
 *
 * ## 安全性
 *
 * - 只替换**可疑**的事件（标记可疑 或 形状可疑），其余原样保留（引用不变）；
 * - 不用 `structuredClone`：磁盘读出来的对象本来就是新的；
 * - **标记会丢，形状兜底**：见 {@link bodySuspectOf}；只靠 Symbol 判据时，任何克隆
 *   都会让一页「无需回填」——正文空白却 `ok:true`，这正是 consumer-audit 定位的静默点；
 * - **数据完整性受损必须可判定**：读区间失败/只补到一部分 → 返回 `{ok:false,reason}`
 *   收据，由调用方（`events()`）抛唯一原因码，绝不返回「补了 0 条」的假成功；
 * - **合法空正文不是失败**：回填到了真身、且**两侧 `payloadSurfaceOf` 都是
 *   `known-empty`** → 计数 `bodiesEmptyInReal` 并放行；`known-real` 不算空，
 *   `unknown`（表外类型）不冒充空正文、只记 `notePayloadUnjudged('read')`；
 * - **fork 继承前缀按 provenance 读父会话**：继承前缀的 seq 只存在于父会话文件
 *   （`windowed-log.js:2270-2273`），按 `MARKERS.provenance`
 *   （`slim-events.provenanceOf`）把可疑 seq 分组，用**源会话 id** 读区间；
 *   解析不出源、或源里也没有 → 显式失败（`missingSeqs` 列表进唯一原因码），
 *   **绝不**把空正文页当正常结果返回；
 * - `rangeReader` 未注入时不是"没有正文"，而是能力缺失 → `HISTORY-REFILL-NOT-WIRED`。
 *
 * @param {readonly object[]} records - 宿主的页记录 `[{type:'event', event}]`。
 * @param {(session: object, from: number, to: number) => object[] | undefined} reader - 区间读取器。
 * @returns {{ok: true, records: readonly object[], needed: number, refilled: number,
 *   bodiesEmptyInReal: number, inheritedRefilled: number, headerParentRefilled: number,
 *   marker: number, strong: number, weak: number,
 *   shapeOnly: boolean, shapeOnlyRefilled: number}
 *   | {ok: false, reason: string, needed: number, refilled: number, missing?: number,
 *     strongMissing?: number, weakMissing?: number, weakTolerated?: number, missingSeqs: number[],
 *     sources: {id: string, from: number, to: number, reason: string, returned?: number}[],
 *     inheritedRefilled: number, headerParentRefilled: number,
 *     parentId: string | undefined, parentMissing: number, ownMissing: number,
 *     marker: number, strong: number, weak: number,
 *     from?: number, to?: number, cause?: string}}
 *   显式收据：`ok:true` 表示页已完整（含「标记与形状都不可疑」needed=0）；
 *   `ok:false` 表示正文缺失（`missingSeqs` + `sources` 说明试过哪些源）。
 *   `parentMissing/ownMissing` = 缺失按「父会话段 / 本会话段」拆分，供调用方细分原因码。
 */

/**
 * 该页事件是否需要补正文。
 *
 * ## 必须同时认窗口化骨架（0.5.7，consumer-audit 实测）
 *
 * 早先只认 `isSlimmedEvent`（`slim-memo` 的瘦身标记）。窗口化把**任何**类型
 * 压成骨架（非消息类型连 `data` 容器都只剩标量），骨架没有瘦身标记，
 * 于是整页被判「无需补」→ **上滚超过尾窗（2000 条）永久空白**。
 *
 * 这与 `surface-body.mayNeedBody` 是同一个判据缺口，两处都要认。
 *
 * ## 标记判据会失效，必须再加**形状兜底**（consumer-audit 定位）
 *
 * `isSkeletonEvent` / `isSlimmedEvent` 是 **Symbol / WeakSet** 判据：任何在本模块
 * 之前发生的克隆、JSON 往返、宿主重构都会让标记消失，于是整页被判「无需回填」
 * → 正文空白却是 `ok:true`，完全静默。
 *
 * 所以判据分三档（{@link bodySuspectOf}）：
 * - `marker`       —— 标记命中（可能丢失，但命中就一定可疑）；
 * - `shape-strong` —— 克隆安全的**强**形状证据（`synthetic-id` / `time-zero` /
 *   `source-missing-provider-model` / `message-shape-missing`）；
 * - `shape-weak`   —— 克隆安全的**弱**形状证据（`payload-emptied:<路径>`，合法空
 *   回复也只能给出弱证据，所以不能据此拒写，但**回填一次是无害的**）。
 *
 * 三档都要回填；只有「标记与形状都不可疑」才允许判定为数据完整。
 *
 * @param {object} event - 页内事件。
 * @returns {boolean} 是否需要回盘（标记或形状任一可疑）。
 */
function needsBody(event) {
  return bodySuspectOf(event) !== undefined
}

/** S2：弱证据但载荷面可判（known-real/known-empty）→ 不疑（跳过回填）的计数。 */
let weakEvidenceIgnoredReal = 0
/** S2 安全兜底：弱证据 + known-empty（与合法空回复同形）→ **重新回填一次**的计数。 */
let weakEvidenceRefillEmpty = 0

/**
 * 回填嫌疑分级（判据的唯一来源）。
 *
 * @param {object} event - 页内事件（可能是克隆体）。
 * @returns {{ strength: 'marker' | 'shape-strong' | 'shape-weak', evidence: string[] } | undefined}
 *   `undefined` = 标记与形状都不可疑（数据完整）。
 */
function bodySuspectOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (isSkeletonEvent(event) || isSlimmedEvent(event)) return { strength: 'marker', evidence: [] }
  const evidence = shellEvidenceOf(event)
  if (evidence.length === 0) return undefined
  let strong = false
  for (const name of evidence) if (isStrongShellEvidence(name)) strong = true
  // 强证据优先：同一事件既有强又有弱时按强处理（回填行为相同，只是收据分级不同）。
  if (strong) return { strength: 'shape-strong', evidence }
  // ## S2（保持）：**known-real 的弱证据不疑**。
  //
  // `payload-emptied:*` 在合法真身上很常见；内存侧 `payloadSurfaceOf` 判成 known-real
  // 说明正文就在内存里（活会话 200ms 缓冲/未落盘亦然）。此时回盘既读不到更真的版本，
  // 读到缓冲前状态还可能整页 fail-closed —— 一律不触发 reader。
  const surface = payloadSurfaceOf(event)
  if (surface === PAYLOAD_SURFACE_KNOWN_REAL) {
    weakEvidenceIgnoredReal += 1
    return undefined
  }
  // ## S2 安全兜底：**known-empty 的弱证据重新回填一次**。
  //
  // 合法空回复与「标记丢失的纯弱证据空壳」形状同形（都 known-empty）：直接信它，
  // 空壳就会静默返回空正文页。回填是安全方向：
  //   - 命中 → 用盘上真身；两侧都空 → `bodiesEmptyInReal` 放行（不是失败）；
  //   - 补不到 → 下方 issue #10.3 的 weakTolerated 只在**页内 known-empty** 时放行，
  //     unknown / contract-broken 不进该分支 → fail-closed 口径不变。
  if (surface === PAYLOAD_SURFACE_KNOWN_EMPTY) {
    for (const name of evidence) {
      if (isWeakShellEvidence(name)) {
        weakEvidenceRefillEmpty += 1
        return { strength: 'shape-weak', evidence }
      }
    }
    return undefined
  }
  for (const name of evidence) if (isWeakShellEvidence(name)) return { strength: 'shape-weak', evidence }
  // `shellEvidenceOf` 只产出上面两类证据；到了这里说明新增了未分类证据名，
  // 保守按强处理（宁可多回填一次，也不静默留空）。
  return { strength: 'shape-strong', evidence }
}

/**
 * 测试缝 · 非公共 API：形状判据的**离线断言**（不跑宿主、不读盘；生产 install 不自动调用）。
 *
 * 锁定三条口径，防止后续“优化”回退：
 *   1. known-real + 弱证据 → 不可疑（S2：不触发 reader）；
 *   2. known-empty + 弱证据 → `shape-weak`（安全兜底：空壳也会回填一次）；
 *   3. 合成 id 强证据 → `shape-strong`。
 *
 * 断言会推进模块级计数（weakEvidenceIgnoredReal / weakEvidenceRefillEmpty），仅用于离线验证。
 *
 * @returns {{knownRealIgnored: boolean, knownEmptyRefil: boolean, strong: boolean}} 通过的结论。
 * @throws {Error} 任一口径不符。
 */
export function runHistoryCapSelfChecks() {
  const assistant = (content, id = 'm1') => ({
    type: 'assistant/message',
    seq: 1,
    time: 1,
    data: {
      turn: 1,
      step: 1,
      stream: [],
      message: { id, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content },
    },
  })
  const realWeak = assistant([{ type: 'text', text: 'real body' }])
  if (bodySuspectOf(realWeak) !== undefined) {
    throw new Error('HISTORY-SELFCHECK known-real+weak must not be suspect (S2)') //#FSP:03957
  }
  const emptyCls = bodySuspectOf(assistant([{ type: 'text', text: '' }]))
  if (emptyCls === undefined || emptyCls.strength !== 'shape-weak') {
    throw new Error('HISTORY-SELFCHECK known-empty+weak must be shape-weak (safe refill)') //#FSP:03A4A
  }
  const strongCls = bodySuspectOf(assistant([{ type: 'text', text: '' }], 'skeleton-9'))
  if (strongCls === undefined || strongCls.strength !== 'shape-strong') {
    throw new Error('HISTORY-SELFCHECK synthetic-id must be shape-strong') //#FSP:03B59
  }
  const userEmpty = bodySuspectOf({ type: 'user/message', seq: 2, time: 1, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] } })
  if (userEmpty === undefined || userEmpty.strength !== 'shape-weak') {
    throw new Error('HISTORY-SELFCHECK user empty text must be shape-weak') //#FSP:03CAD
  }
  return { knownRealIgnored: true, knownEmptyRefil: true, strong: true }
}

function refillPageBodies(records, session, reader) {
  if (reader === undefined || session === undefined) {
    // 区间读取器未注入 = 能力缺失（不是"这一页没有正文"）：必须可判定。
    return { ok: false, reason: 'HISTORY-REFILL-NOT-WIRED', needed: 0, refilled: 0 }
  }

  // 先看有没有需要补的，没有就直接返回原数组（常见路径零开销）。
  let lo = Infinity
  let hi = -Infinity
  let needCount = 0
  let markerCount = 0
  let strongCount = 0
  let weakCount = 0
  /** seq → 嫌疑分级（回填后按它区分「缺的是强证据还是弱证据」）。 */
  const suspects = new Map()
  /** seq → 页内那条可疑事件本身（回填时必须**同号同类型**才替换）。 */
  const shellsBySeq = new Map()
  for (const entry of records) {
    const event = entry?.event ?? entry
    const suspect = bodySuspectOf(event)
    if (suspect === undefined) continue
    const seq = event.seq
    if (typeof seq !== 'number') continue
    needCount += 1
    if (suspect.strength === 'marker') markerCount += 1
    else if (suspect.strength === 'shape-strong') strongCount += 1
    else weakCount += 1
    suspects.set(seq, suspect)
    shellsBySeq.set(seq, event)
    if (seq < lo) lo = seq
    if (seq > hi) hi = seq
  }
  // 只有「标记与形状都不可疑」才算数据完整（形状判据已在上面的扫描里跑过）。
  // 这不是"跳过"：`bodySuspectOf` 返回 undefined 意味着连克隆安全的形状特征都没有。
  if (needCount === 0) {
    return {
      ok: true,
      records,
      needed: 0,
      refilled: 0,
      bodiesEmptyInReal: 0,
      marker: 0,
      strong: 0,
      weak: 0,
      shapeOnly: false,
      shapeOnlyRefilled: 0,
    }
  }
  /** 页内**没有任何**标记命中、全靠形状判据发现的可疑（= 标记已丢失）。 */
  const shapeOnly = markerCount === 0
  const counts = { marker: markerCount, strong: strongCount, weak: weakCount }

  // ## 继承前缀归属解析（fork 子会话，consumer-audit 第三轮）
  //
  // fork 子会话的**继承前缀 seq 只存在于父会话文件里** —— 见
  // `lib/windowed-log.js:2270-2273`（「fork 出来的会话里，继承前缀的 seq 只存在于
  // **父会话文件**中」）。所以只按 `session.id` 读区间必然 RANGE-MISS。
  //
  // 账本是 `lib/slim-events.js` 的 `MARKERS.provenance`（挂在 globalThis、
  // 热重载安全）：`sessionId → Map<seq, 真实来源会话 id>`，
  // 由 `windowed-log.prepare` 在还持有原始 seed 时 `recordProvenance()` 登记
  // （`windowed-log.js:2290-2295`）。读侧 API：`provenanceOf(sessionId)`
  // （`slim-events.js:464`）。
  //
  // **只用本会话自己的条目**，**不**用 `provenanceSourceBySeq` 反查：它会在
  // 「多个会话登记了同一 seq」时返回**别的会话**的来源（fork 链父子共享 seq 空间），
  // 读侧拿它去读区间就可能把别人的正文当成本页正文（探针 ②a 实测：未登记
  // provenance 的会话被别处登记的父 id 命中）。读侧宁缺毋滥。
  //
  // 解析不出源、或源里也没有 → 该 seq 记入 `missingSeqs`，最终**显式失败**，
  // 绝不把空正文页当成正常结果返回。
  const selfId = typeof session.id === 'string' ? session.id : ''
  const provenance = provenanceOf(selfId)
  // ## 第二条通道：持久化 header 的父指针（账本没登记时用）
  //
  // 账本只在**本进程内 `prepare`/窗口化过**的会话上才有条目。fork 子会话若是冷
  // 启动后才打开的，账本为空 → 只靠第一条通道必然显式失败（= 用户往上翻就报错）。
  // 这里接受调用方从 header 解析出的父指针：
  //   - `inheritedSource` = `parentSession`（宿主持久化 header 的字段）
  //   - `inheritedEventCount` = 继承前缀长度（**必须**，用它把「继承前缀」与
  //     「子会话自己真缺的事件」分开：只有 `seq < inheritedEventCount` 才归父会话；
  //      否则会把父会话里同号的**别的**事件当成本会话正文）。
  const inheritedSource = typeof session.inheritedSource === 'string' && session.inheritedSource !== ''
    ? session.inheritedSource
    : undefined
  const inheritedEventCount = typeof session.inheritedEventCount === 'number'
    && Number.isInteger(session.inheritedEventCount) && session.inheritedEventCount > 0
    ? session.inheritedEventCount
    : 0
  /** 该 seq 的真实来源会话 id；`undefined` = 应该在本会话文件里。 */
  const sourceOfSeq = (seq) => {
    const mapped = provenance === undefined ? undefined : provenance.get(seq)
    if (typeof mapped === 'string' && mapped !== '' && mapped !== selfId) return { source: mapped, via: 'provenance' }
    if (inheritedSource !== undefined && seq < inheritedEventCount) return { source: inheritedSource, via: 'header' }
    return undefined
  }

  /** seq → 归属（来源会话 id 或本会话），供失败收据统计"缺的是哪一段"。 */
  const assign = new Map()
  /** 按来源分组的**缺失 run**（`''` = 本会话）；只覆盖真正要读的 seq。 */
  const groups = new Map()
  const suspectSeqs = [...suspects.keys()].sort((left, right) => left - right)
  for (const seq of suspectSeqs) {
    const owned = sourceOfSeq(seq)
    const key = owned === undefined ? '' : owned.source
    assign.set(seq, { via: owned === undefined ? 'self' : owned.via })
    let group = groups.get(key)
    if (group === undefined) {
      group = { runs: [], seqs: new Set() }
      groups.set(key, group)
    }
    group.seqs.add(seq)
    // 空档 ≤ {@link REFILL_RUN_GAP} 就并进上一条 run；否则另起一条。
    const lastRun = group.runs[group.runs.length - 1]
    if (lastRun !== undefined && seq - lastRun.to <= REFILL_RUN_GAP) lastRun.to = seq
    else group.runs.push({ from: seq, to: seq })
  }

  const bySeq = new Map()
  /** 读过的来源与结果（失败收据要能说清"试过哪些源"）。 */
  const sourcesTried = []
  let inheritedRefilled = 0
  let headerParentRefilled = 0
  // 本会话优先：同一 seq 若两边都有，以自身文件为准（继承前缀正常不在子文件里）。
  const orderedKeys = [...groups.keys()].sort((left, right) => (left === '' ? -1 : right === '' ? 1 : left.localeCompare(right)))
  for (const key of orderedKeys) {
    const group = groups.get(key)
    const target = key === '' ? session : { id: key }
    // 逐 run 读：每次只解压「缺的那几条」所在的帧，不构造成整页/整段数组。
    for (const run of group.runs) {
      let events
      try {
        events = reader(target, run.from, run.to + 1)
      } catch (error) {
        sourcesTried.push({
          id: key === '' ? selfId : key,
          from: run.from,
          to: run.to,
          reason: 'HISTORY-REFILL-THROW',
          cause: String(error?.message ?? error).slice(0, 160),
        })
        continue
      }
      if (!Array.isArray(events) || events.length === 0) {
        sourcesTried.push({ id: key === '' ? selfId : key, from: run.from, to: run.to, reason: 'HISTORY-REFILL-UNAVAILABLE' })
        continue
      }
      sourcesTried.push({ id: key === '' ? selfId : key, from: run.from, to: run.to, reason: 'ok', returned: events.length })
      for (const event of events) {
        if (typeof event?.seq !== 'number') continue
        if (!group.seqs.has(event.seq)) continue
        if (bySeq.has(event.seq)) continue
        // **同号同类型**才替换：读区间可能返回同号的**另一个**事件（父会话与子会话
        // 共享 seq 空间；探针实测过 child 文件 seq2 是 turn/start、页面 seq2 是
        // assistant/message）。错替换比显式失败更糟，所以不匹配就不采信。
        const shell = shellsBySeq.get(event.seq)
        if (shell !== undefined && event.type !== shell.type) {
          sourcesTried.push({ id: key === '' ? selfId : key, from: event.seq, to: event.seq, reason: 'HISTORY-REFILL-TYPE-MISMATCH' })
          continue
        }
        bySeq.set(event.seq, event)
        if (key !== '') {
          inheritedRefilled += 1
          if (assign.get(event.seq)?.via === 'header') headerParentRefilled += 1
        }
      }
    }
  }
  const missingSeqs = [...suspects.keys()].filter((seq) => !bySeq.has(seq)).sort((left, right) => left - right)
  /** 缺失按归属拆分：父会话段 vs 本会话段（失败收据据此细分原因码）。 */
  let parentMissing = 0
  let ownMissing = 0
  for (const seq of missingSeqs) {
    if (assign.get(seq)?.via === 'self') ownMissing += 1
    else parentMissing += 1
  }

  /** 页内真正要替换的条目（seq → 盘上真身）；只含命中的那几条，不含整页。 */
  const replacements = new Map()
  for (const seq of bySeq.keys()) {
    if (suspects.has(seq)) replacements.set(seq, bySeq.get(seq))
  }
  let refilled = replacements.size
  /** 回填到了、且**两侧三态都是 known-empty**（合法空正文）→ 放行 + 计数，不是失败。 */
  let bodiesEmptyInReal = 0
  /** 靠形状判据（标记已丢失）救回来的条数。 */
  let shapeOnlyRefilled = 0
  for (const [seq, hit] of replacements) {
    const suspect = suspects.get(seq)
    if (suspect.strength !== 'marker') shapeOnlyRefilled += 1
    const pageEvent = shellsBySeq.get(seq)
    // ## 三态（C-06）：`hasRealPayload===false` 对**表外类型**恒 false，不能当“空正文”
    // 凭据（unknown 会被误判成空）。只有两侧都 `known-empty` 才计入合法空正文；
    // `known-real` 不算；`unknown` 不冒充，只记 notePayloadUnjudged('read') 留证。
    const hitSurface = payloadSurfaceOf(hit)
    const pageSurface = payloadSurfaceOf(pageEvent)
    if (hitSurface === PAYLOAD_SURFACE_KNOWN_EMPTY && pageSurface === PAYLOAD_SURFACE_KNOWN_EMPTY) {
      bodiesEmptyInReal += 1
    } else if (hitSurface === PAYLOAD_SURFACE_UNKNOWN || pageSurface === PAYLOAD_SURFACE_UNKNOWN) {
      notePayloadUnjudged('read', hitSurface === PAYLOAD_SURFACE_UNKNOWN ? hit : pageEvent)
    }
  }
  let strongMissing = 0
  let weakMissing = 0
  for (const [seq, suspect] of suspects) {
    if (replacements.has(seq)) continue
    // 弱证据补不到也按缺失上报（consumer-audit：形状可疑却无盘上真身 = 数据不完整）。
    if (suspect.strength === 'shape-weak') weakMissing += 1
    else strongMissing += 1
  }
  // ## 红线 1：**只有真的替换了**才分配页长数组（长度 = 本页条数，不是会话总长）。
  // 一条都没命中（例如 #10.3 的纯弱证据容忍页）→ 直接返回宿主原数组，零分配。
  const next = replacements.size === 0 ? records : records.map((entry) => {
    const seq = (entry?.event ?? entry)?.seq
    if (typeof seq !== 'number') return entry
    const hit = replacements.get(seq)
    if (hit === undefined) return entry
    // 保持宿主记录形状：`{ type: 'event', event }`。
    return entry?.event === undefined ? hit : { ...entry, event: hit }
  })
  const missing = strongMissing + weakMissing
  // ## issue #10.3：弱证据缺失的容忍（只对「页内本来就空」的事件）
  //
  // 弱证据（payload-emptied:<路径>）在**合法空结构事件**上本来就会出现：空的
  // 思考/文本块、只删不插的 agent/inbox/spliced 等。它们一旦被判可疑、回读又
  // 拿不到（盘上同样为空，或区间读抛错），旧实现就按 missing > 0 **整页拒发**
  // （真机：HISTORY-REFILL-THROW … needed=7 refilled=0 missing=7 marker=0
  // strong=0 weak=7）。
  //
  // 这里收窄 fail-closed 的边界：**只有标记 / 强证据缺失必须拒发**。若缺失全是
  // 弱证据、且页内事件三态为 **known-empty**（盘上本来也是空），
  // 保留原事件放行，并单独计数 + 打唯一码（不是静默）。
  let weakMissingTolerated = 0
  /** S2：弱证据缺失但内存侧 known-real（真实载荷）→ 保留内存事件放行的条数。 */
  let weakMissingKeptReal = 0
  if (missing > 0 && strongMissing === 0) {
    for (const seq of missingSeqs) {
      const suspect = suspects.get(seq)
      if (suspect?.strength !== 'shape-weak') continue
      const pageEvent = shellsBySeq.get(seq)
      // ## 三态：known-empty = 本来就空；known-real = 内存里已有真实载荷（例如活会话
      // 200ms 缓冲/未落盘，盘上暂时读不到）→ 保留内存真身放行；unknown 不冒充，
      // 记 unjudged 后仍 fail-closed。
      const surface = pageEvent === undefined ? PAYLOAD_SURFACE_UNKNOWN : payloadSurfaceOf(pageEvent)
      if (surface === PAYLOAD_SURFACE_KNOWN_EMPTY) {
        weakMissingTolerated += 1
        continue
      }
      if (surface === PAYLOAD_SURFACE_KNOWN_REAL) {
        weakMissingTolerated += 1
        weakMissingKeptReal += 1
        continue
      }
      if (surface === PAYLOAD_SURFACE_UNKNOWN) notePayloadUnjudged('read', pageEvent)
    }
  }
  /** 失败原因：按"到底试过什么"选，一个原因一个码。 */
  const failureReason = () => {
    if (sourcesTried.some((item) => item.reason === 'HISTORY-REFILL-THROW')) return 'HISTORY-REFILL-THROW'
    if (bySeq.size === 0) {
      const returnedWithData = sourcesTried.some((item) => item.reason === 'ok' && typeof item.returned === 'number' && item.returned > 0)
      return returnedWithData ? 'HISTORY-REFILL-NO-SEQ' : 'HISTORY-REFILL-UNAVAILABLE'
    }
    return 'HISTORY-REFILL-PARTIAL'
  }
  if (missing > 0) {
    // 部分/全部补不到：默认仍按失败返回（调用方会先试 header 通道，再决定抛/放行）。
    // `weakTolerated` 只在「缺失全是本来就空正文的弱证据」时才等于 `weakMissing`，
    // 由调用方在两次补正文都失败后据此放行（见 events() 的 issue #10.3 分支）。
    return {
      ok: false,
      reason: failureReason(),
      needed: needCount,
      refilled,
      // 调用方仍会先试「父会话 header 通道」；两次都失败后，只有
      // `weakTolerated === weakMissing`（缺失全是本来就空正文的弱证据）
      // 才允许放行整页。
      records: next,
      weakTolerated: weakMissingTolerated,
      weakKeptReal: weakMissingKeptReal,
      missing,
      strongMissing,
      weakMissing,
      missingSeqs,
      sources: sourcesTried,
      inheritedRefilled,
      headerParentRefilled,
      parentId: inheritedSource,
      parentMissing,
      ownMissing,
      ...counts,
      from: lo,
      to: hi,
    }
  }
  return {
    ok: true,
    records: next,
    needed: needCount,
    refilled,
    bodiesEmptyInReal,
    inheritedRefilled,
    headerParentRefilled,
    ...counts,
    shapeOnly,
    shapeOnlyRefilled,
  }
}

/**
 * Windows **长路径兜底**（F9，实现在 `lib/utils.js:fsPath`）。
 *
 * `readPersistedHeader` 直接 `openSync` 会话日志：越过 Win32 `MAX_PATH=260` 后
 * `ENOENT` ⇒ 恒 `PARENT-UNKNOWN` ⇒ fork 继承前缀的正文**静默补不上**（页里只剩骨架）。
 * 短路径原样返回（零行为变化）。
 *
 * @param {string} p - 文件/目录路径。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样。
 */
function fsPath(p) {
  return sharedFsPath(p, () => { longPathEscalated += 1 })
}

/** 走 `\\?\` 的次数（进 `HISTORY-PAGE` 汇总行的 `longPath=`）。 */
let longPathEscalated = 0

/**
 * 读持久化 header 行（首帧明文），拿到 `isSeeded / parentSession / inheritedEventCount`。
 *
 * ## 为什么不能只用 `persistence.stat(id).header`
 *
 * 宿主的 `currentHeader()`（`lib/vendor/persistence-jsonl.js:3489-3500`）只保留
 * `version/id/createdAt/cwd/parentSession/isSeeded/origin/delegationDepth/agentPreset`，
 * **把 `inheritedEventCount` 丢掉了**。而判定「哪些 seq 属于继承前缀」必须用它
 * （否则会拿父会话里同号的**别的**事件当本会话正文）。所以直接读首帧明文。
 *
 * 首帧（header 行）由 `toHeaderLine()` 写入（`lib/vendor/persistence-jsonl.js:987-995`、
 * `:3582`），v4 头允许 `parentSession`（宿主 schema：
 * `dsh-session-format-v3-to-v4/lib/index.js:946-972`）。
 *
 * @param {string} path - 会话日志绝对路径。
 * @param {string} expectedId - 期望的会话 id（身份校验）。
 * @returns {{ok: true, id: string, seeded: boolean, parentSession: string | undefined, inheritedEventCount: number}
 *   | {ok: false, reason: string, detail: string}}
 */
function readPersistedHeader(path, expectedId) {
  let fd
  try {
    fd = openSync(fsPath(path), 'r')
    const buffer = Buffer.allocUnsafe(HEADER_PROBE_BYTES)
    const bytesRead = readSync(fd, buffer, 0, HEADER_PROBE_BYTES, 0)
    const slice = bytesRead === HEADER_PROBE_BYTES ? buffer : buffer.subarray(0, bytesRead)
    const { frames } = scanZstdFrames(slice)
    const first = frames[0]
    if (first === undefined || first.end > slice.length) {
      return { ok: false, reason: 'HISTORY-REFILL-PARENT-UNKNOWN', detail: `header-frame-missing bytes=${bytesRead}` }
    }
    const header = readHeaderEvent(slice.subarray(0, first.end))
    if (header === null || typeof header !== 'object' || Array.isArray(header)) {
      return { ok: false, reason: 'HISTORY-REFILL-PARENT-UNKNOWN', detail: 'header-not-object' }
    }
    // 身份校验：header 里的 id 必须就是请求的会话（不做"差不多就行"的猜测）。
    if (typeof header.id === 'string' && header.id !== expectedId) {
      return { ok: false, reason: 'HISTORY-REFILL-PARENT-UNKNOWN', detail: `header-id-mismatch id=${header.id}` }
    }
    const parentSession = typeof header.parentSession === 'string' && header.parentSession !== ''
      ? header.parentSession
      : undefined
    const count = header.inheritedEventCount
    const inheritedEventCount = typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
    return {
      ok: true,
      id: typeof header.id === 'string' ? header.id : expectedId,
      seeded: header.isSeeded === true,
      parentSession,
      inheritedEventCount,
    }
  } catch (error) {
    // 读不出来 = 无法定位继承段（显式失败，不猜）。
    return {
      ok: false,
      reason: 'HISTORY-REFILL-PARENT-UNKNOWN',
      detail: `header-read-failed ${String(error?.message ?? error).slice(0, 120)}`,
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * 解析「继承前缀在哪个会话文件里」的兜底通道：持久化 header 的 `parentSession`。
 *
 * 前提（宿主契约）：`isSeeded === true` 的会话是 **fork 出来的**，其继承前缀的
 * seq 只在父会话文件里（`lib/windowed-log.js:2270-2273`）。所以只有
 * `isSeeded && parentSession && inheritedEventCount > 0` 时才给父指针；
 * 其它情况（未 seeded / 无父指针）返回 `parentSession: undefined`，
 * 由调用方按「无法定位继承段」显式失败，绝不拿别的会话去猜。
 *
 * @param {object} history - `HistoryController` 实例（`this`）。
 * @param {string} sessionId - 子会话 id。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @returns {Promise<{ok: true, seeded: boolean, parentSession: string | undefined, inheritedEventCount: number, detail?: string}
 *   | {ok: false, reason: string, detail: string, seeded: boolean, parentSession: undefined, inheritedEventCount: 0}>}
 */
async function resolveInheritedDescriptor(history, sessionId, signal) {
  const ctx = history?.ctx
  const persistence = typeof ctx?.get === 'function' ? ctx.get('sessionPersistence') : ctx?.sessionPersistence
  const unresolved = (detail) => ({
    ok: false,
    reason: 'HISTORY-REFILL-PARENT-UNKNOWN',
    detail,
    seeded: false,
    parentSession: undefined,
    inheritedEventCount: 0,
  })
  if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') {
    return unresolved('persistence-missing')
  }
  let snapshot
  try {
    snapshot = await persistence.stat(sessionId, { signal })
  } catch (error) {
    return unresolved(`stat-throw ${String(error?.message ?? error).slice(0, 120)}`)
  }
  if (snapshot === undefined || snapshot === null) return unresolved('no-stat')
  const path = snapshot.location?.path
  if (typeof path !== 'string' || path === '') return unresolved('no-path')
  const header = readPersistedHeader(path, sessionId)
  if (header.ok !== true) {
    return { ok: false, reason: header.reason, detail: header.detail, seeded: false, parentSession: undefined, inheritedEventCount: 0 }
  }
  if (header.seeded !== true) {
    // 未 seeded ⇒ 没有继承前缀，缺的 seq 就是真缺（走原失败码，不冒充"父指针未知"）。
    return { ok: true, seeded: false, parentSession: undefined, inheritedEventCount: 0, detail: 'not-seeded' }
  }
  if (header.parentSession === undefined || header.inheritedEventCount <= 0) {
    return {
      ok: false,
      reason: 'HISTORY-REFILL-PARENT-UNKNOWN',
      detail: `seeded-without-pointer parentSession=${String(header.parentSession)} inheritedEventCount=${header.inheritedEventCount}`,
      seeded: true,
      parentSession: undefined,
      inheritedEventCount: 0,
    }
  }
  return { ok: true, seeded: true, parentSession: header.parentSession, inheritedEventCount: header.inheritedEventCount }
}


/** 一页事件数的目标上限。超过就从页尾往前找轮边界收紧。 */
const DEFAULT_PAGE_EVENTS = 300

/**
 * 客户端没给 `maxMessages` 时，宿主校验用的兜底值。
 *
 * 宿主 `validateHistoryWindow()` 里的判据是
 * `window.minMessages > (request.maxMessages ?? 50)` —— 注意是 **50 不是 500**：
 * 校验发生在 `resolveHistoryRequest()` 把 `maxMessages` 填成 50 之前，
 * 所以此刻 undefined 的兜底就是 50。写 500 会让「客户端未给 maxMessages」的
 * 请求带着 400 这样的 minMessages 过去，直接被判 bad-request。
 */
const HOST_WINDOW_FALLBACK_MAX_MESSAGES = 50

/**
 * 翻页请求里 `turnWindow.minMessages` 的替换值，默认 **1**。
 *
 * 客户端硬编码 `{ maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }`。
 * `minMessages: 50` 要求「先凑满 50 条消息」再去看轮边界，两个条件是 AND，
 * 所以它才是页膨胀的主因：实测 5 个大会话，连续 4 次上滚的累计传输量分别是
 * 4841 / 4716 / 4593 / 7230 / 3807 KB。
 *
 * 降到 1 后仍保留 `minTurns: 2`，页首依然由宿主 `paginate` 在 `turn/start` 处切出，
 * 天然对齐、不会跳页（这正是改回包会跳页而改请求不会的原因）。
 * 同样 4 次的累计量降到 3052 / 1710 / 4593 / 3107 / 163 KB。
 *
 * **不能取 0**：宿主 `validateHistoryWindow()` 要求
 * `minMessages` 是「正的安全整数且不大于 maxMessages」，
 * 传 0 会抛 `gateway/bad-request`，客户端会一直停在「重新加载」。
 * 这里是请求前最容易被忽略的一层校验——`paginate()` 本身并不拒绝 0，
 * 所以只读 paginate 的代码是看不出这个约束的。
 */
const DEFAULT_TURN_MIN_MESSAGES = 1

/**
 * 各类事件的平均 JSON 字节数（实测，见 `reportCost` 的说明）。
 *
 * 只列体积显著的类型；未列出的走 {@link DEFAULT_EVENT_BYTES}。
 * 数值来自 404 条真实翻页样本的逐条测量。
 */
const EVENT_BYTES_BY_TYPE = {
  'assistant/message': 8600,
  'request/header': 72800,
  'tool/call': 2300,
  'tool/result': 1900,
  'job/settled': 1500,
  'job/registered': 1400,
  'user/message': 1300,
  'developer/message': 300,
  'agent/inbox/spliced': 200,
  'system/message': 200,
  'step/start': 100,
  'step/end': 100,
  'turn/start': 100,
  'turn/end': 100,
  'workspace/changes': 100,
  'image/offload': 400,
  'session/end-seed': 100,
}

/** 未列出类型的默认估算字节数。 */
const DEFAULT_EVENT_BYTES = 300

/**
 * 估算一条事件的 JSON 字节数（按类型查表，不做序列化）。
 *
 * @param {object} event - 会话事件。
 * @returns {number} 估算字节数。
 */
export function estimatedEventBytes(event) {
  const estimate = EVENT_BYTES_BY_TYPE[event.type]
  if (estimate !== undefined) return estimate
  return DEFAULT_EVENT_BYTES
}

/**
 * 是否在翻页回包里清空 `assistant/message.data.stream`，默认 **true**。
 *
 * `data.stream` 是流式重放的 token 碎片，占一页的 26~56%
 * （实测 c6fe 1016/1807 KB、759b 740/1854 KB）。客户端对它的唯一用途是
 *
 *   firstTokenTime: state.firstTokenTime ?? assistantStreamFirstTokenTime(event.data.stream)
 *
 * 有 `??` 兜底，空数组返回 undefined 不会抛错；首屏那边的
 * `trimForFirstPaint()` 早就在做同一件事。
 *
 * 注意这里**只删字段、不动事件集合**：页首、页尾、事件条数、`hasMore` 全部不变，
 * 所以不存在「锚点位置和内容量对不上」的跳页问题——那是挪页首才有的。
 */
const DEFAULT_TRIM_STREAM = true

/**
 * 默认是否改写翻页请求/回包。
 *
 * 2026-11-20 起默认 **false**：这两处改写都会改变返回给客户端的事件集合，
 * 而客户端在 `historyConsumption() === 'native'` 分支（用户正在滚动、
 * scrollTop > 0、`overflow-anchor` 可用）**不做任何锚点补偿**，完全依赖
 * 浏览器 `overflow-anchor`；而该属性在滚动动效激活时被置为 `none`。
 * 两者叠加时页面内容量与浏览器锚点不一致，就表现为上翻跳页。
 *
 * 因此改写默认关闭，`history-cap` 只保留计时与统计。
 * 需要重新启用时把 `historyRewrite: true` 写进插件配置。
 */
const DEFAULT_REWRITE = false

/**
 * 在原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 把页首收紧到 `cap` 条以内最近的 `turn/start`。
 *
 * 从「倒数第 cap 条」往后扫，第一个 `turn/start` 就是新的页首：
 * 它到页尾不足 cap 条，且是对齐的轮开头。
 *
 * @param {readonly object[]} events - 宿主返回的页事件。
 * @param {number} cap - 目标事件数上限。
 * @returns {{ events: readonly object[], trimmed: boolean }} 收紧结果。
 */
function trimToTurnStart(events, cap) {
  if (events.length <= cap) return { events, trimmed: false }
  const from = events.length - cap
  for (let index = from; index < events.length; index += 1) {
    const entry = events[index]
    // 客户端记录是 `{ type: 'event', event }` 或裸事件，两种都认。
    const type = entry?.event?.type ?? entry?.type
    if (type === 'turn/start') {
      return { events: events.slice(index), trimmed: true }
    }
  }
  return { events, trimmed: false }
}

/**
 * 安装历史页收窄。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionController - `ctx.sessionController`。
 * @param {number | undefined} options.pageEvents - 一页事件数上限。
 * @param {boolean | undefined} options.rewrite - 是否改写回包的页首（默认关，它会跳页）。
 * @param {number | undefined} options.turnMinMessages - 请求里 minMessages 的替换值（默认 0）。
 * @param {boolean | undefined} options.trimStream - 回包是否清空 data.stream（默认开）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installHistoryCap({ sessionController, pageEvents, rewrite, turnMinMessages, trimStream, rangeReader, diag }) {
  const history = sessionController?.historyController
  if (history === undefined) {
    diag('HISTORY-SKIP historyController-not-found') //#FSP:0AB58
    return () => {}
  }
  const proto = prototypeWith(history, 'events')
  if (proto === undefined) {
    diag('HISTORY-SKIP events-not-found') //#FSP:0AC00
    return () => {}
  }

  const previous = proto[PATCHED]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.events
  const cap = typeof pageEvents === 'number' && Number.isSafeInteger(pageEvents) && pageEvents > 0
    ? pageEvents
    : DEFAULT_PAGE_EVENTS
  const rewriting = rewrite === true
  const minMessages = typeof turnMinMessages === 'number' && Number.isSafeInteger(turnMinMessages) && turnMinMessages > 0
    ? turnMinMessages
    : DEFAULT_TURN_MIN_MESSAGES
  /**
   * S4：只在「该会话的上一页**确实超过** pageEvents」后才收紧 minMessages。
   *
   * 旧实现对所有 beforeSeq 请求都把 minMessages 压到 1：长轮次页变小，但短轮次聊天
   * 每页只剩 ~2 轮/4 条 → 上滑 RPC 放大。现在按会话记住“上一页超限”事实：
   * 首屏/正常小页保持客户端原 minMessages；只有长页会话的后续翻页才收窄。
   * 只降不升（narrow 只改小），因此不存在“曾经长页后短页恢复 50”的抖动。
   */
  const oversizeSessions = new Set()
  /** 只保留最近 256 个“出现过超限页”的会话，防长进程 Set 无界增长。 */
  const OVERSIZE_SESSIONS_MAX = 256
  const trimming = trimStream === undefined ? DEFAULT_TRIM_STREAM : trimStream === true

  /**
   * 统计（60 s 聚合出口，见文件末尾的 timer）。
   *
   * `pagesNoBody` = 合法无正文（页里没有需要补的事件，数据完整）；
   * 其余 `*Fail` / `*Fallback` 全部是**降级**，必须逐类计数并打印，
   * 不允许只体现在某次 diag 里。
   */
  const stats = {
    pages: 0,
    trimmed: 0,
    recordsBefore: 0,
    recordsAfter: 0,
    streamSaved: 0,
    bodyRefilled: 0,
    /** 页里没有任何需要补正文的事件（合法路径，不是失败）。 */
    pagesNoBody: 0,
    /** S2：弱证据缺失但内存 known-real → 保留内存真身放行的条数。 */
    weakKeptReal: 0,
    /** 标记全丢、靠**形状判据**才发现可疑的页数（形状兜底真的生效了）。 */
    shapeFallbackPages: 0,
    /** 靠形状判据（无标记）救回来的事件条数。 */
    shapeFallbackRefilled: 0,
    /** 回填到的真身本来也没有载荷（合法空正文）的条数（放行路径）。 */
    bodiesEmptyInReal: 0,
    /** 从**源会话（父会话）**读回真身的条数（fork 继承前缀的 provenance 通道）。 */
    inheritedRefilled: 0,
    /** 其中通过「持久化 header 的 parentSession」通道读回的条数（账本没登记时的兜底）。 */
    headerParentRefilled: 0,
    /** 补正文失败（抛错中止该页）的次数。 */
    refillFailures: 0,
    /** 补正文失败时缺失的正文条数累计。 */
    refillMissingBodies: 0,
    /** issue #10.3：弱证据缺失但页内本来就没正文 → 容忍放行的**条数**。 */
    weakTolerated: 0,
    /** issue #10.3：发生过弱证据容忍的**页数**。 */
    pagesWeakTolerated: 0,
    /** 回包流裁剪出错、保留原页的次数（数据完整，仅体积变大）。 */
    stripFallbacks: 0,
    /** 流体积统计不可量化的次数（序列化失败，仅影响 savedBytes 精度）。 */
    streamBytesUnknown: 0,
    /** 页首收紧出错、保留原页的次数（数据完整，仅页更大）。 */
    trimFallbacks: 0,
  }

  /**
   * 从请求里取会话 id。
   *
   * 宿主地址形如 `{ kind: 'session', sessionId }` 或
   * `{ kind: 'subagent', childSessionId }`（`addressId` 同语义）。
   *
   * @param {object} request - 客户端请求。
   * @returns {string | undefined} 会话 id。
   */
  function addressOf(request) {
    const address = request?.address
    if (address === null || typeof address !== 'object') return undefined
    const id = address.kind === 'session' ? address.sessionId : address.childSessionId
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  /**
   * 把 `turnWindow.minMessages` 收窄到目标值，保留 `minTurns`。
   *
   * 只动 `minMessages`：页首仍由宿主按 `turn/start` 切，天然对齐不跳页。
   * `maxMessages` 保持客户端原值 500——压低它会撞消息兜底、页首落进轮中间。
   * @param {object} request - 客户端原始请求。
   * @returns {object} 改写后的请求，或原对象。
   */
  function narrow(request) {
    if (request === null || typeof request !== 'object') return request
    if (request.beforeSeq === undefined) return request
    const sessionId = addressOf(request)
    // S4：该会话还没有“上一页超限”的证据 → 保持客户端 minMessages（短轮次页不缩成 4 条）。
    if (typeof sessionId !== 'string' || !oversizeSessions.has(sessionId)) return request
    const window = request.turnWindow
    if (window === undefined) return request
    if (window.minMessages === minMessages) return request
    // 兜底：宿主校验要求 minMessages ≤ maxMessages，否则抛 gateway/bad-request。
    // 这里的兜底必须和宿主一致（都是 50），否则「客户端没给 maxMessages」的场景会漏过去。
    const ceiling = typeof request.maxMessages === 'number' && request.maxMessages > 0
      ? request.maxMessages
      : HOST_WINDOW_FALLBACK_MAX_MESSAGES
    const next = Math.min(minMessages, ceiling)
    if (window.minMessages === next) return request
    return { ...request, turnWindow: { ...window, minMessages: next } }
  }

  /**
   * 清空这一页里 `assistant/message.data.stream`，并返回省下的字节数。
   *
   * 只删字段、不改事件数组：条数、顺序、seq、hasMore 全部不动。
   * 事件是宿主 deepFreeze 过的只读对象，所以这里返回浅拷贝的副本。
   * @param {readonly object[]} records - 宿主返回的页记录。
   * @returns {{ records: readonly object[], savedBytes: number, changed: boolean }} 结果、省下的字节、是否改过。
   */
  function stripStreams(records) {
    let savedBytes = 0
    let changed = false
    let streamBytesUnknown = 0
    // ## 红线 1/2：**懒分配**——页里没有 stream 要清时零数组分配；
    // 真需要改时才拷一份**页长**引用数组（长度 = 本页条数，不碰整段历史）。
    let next = records
    for (let index = 0; index < records.length; index += 1) {
      const entry = records[index]
      const event = entry?.event ?? entry
      if (event?.type !== 'assistant/message') continue
      const data = event.data
      if (data === null || typeof data !== 'object') continue
      const stream = data.stream
      if (!Array.isArray(stream) || stream.length === 0) continue
      try {
        savedBytes += Buffer.byteLength(JSON.stringify(stream))
      } catch {
        // 体积统计不可量化，但**清空必须照做**：外层按 `changed` 采纳，不按 `savedBytes`。
        streamBytesUnknown += 1
      }
      changed = true
      if (next === records) next = records.slice()
      const nextEvent = { ...event, data: { ...data, stream: [] } }
      // 客户端记录有两种形态：`{ type: 'event', event }` 与裸事件。
      next[index] = entry?.event === undefined ? nextEvent : { ...entry, event: nextEvent }
    }
    return { records: next, savedBytes, changed, streamBytesUnknown }
  }

  /**
   * 记录一次翻页的耗时与体积。
   *
   * 分开量「宿主算页」与「序列化体积」：实测 host 恒为 0~1 ms，
   * 说明 500 ms 的等待几乎全在传输与客户端渲染，而不是 `paginate`。
   *
   * ## 为什么不整页 `JSON.stringify`
   *
   * 早先这里对整页做 `JSON.stringify` 只为算字节，实测 443 条 1.36 MB 要 10 ms、
   * 368 条 1.97 MB 要 16 ms，纯诊断开销却压在滚动手势里。
   *
   * ## 为什么早先的估算误差 81%
   *
   * 旧公式是 `chars = Σ(type.length + 12 + 64)`，再 `estKB = chars / 1024 * 6`。
   * 那个 `* 6` 是硬凑的常数，等于假设每条事件约 480 字节。实测一页 404 条
   * 真实 **1002 KB（平均 2.48 KB/条）**，估算却是 189 KB，**低估 81%**。
   *
   * 真实分布极不均匀（同一页实测）：
   *
   * | 类型 | 条数 | 平均 |
   * |---|---|---|
   * | `assistant/message` | 64 | **8.6 KB** |
   * | `request/header` | 1 | **72.8 KB** |
   * | `tool/call` | 62 | 2.3 KB |
   * | `tool/result` | 62 | 1.9 KB |
   * | `job/*` | 71 | 1.5 KB |
   * | `step/*`、`turn/*` | 132 | 0.1 KB |
   *
   * 所以按类型查表估算：大体积类型用实测均值，小事件用固定值。
   * 误差能压到 ±30% 内，成本仍是一次 `type` 读取。
   *
   * @param {object} request - 原始请求。
   * @param {object} page - 最终返回的页。
   * @param {number} hostMs - 宿主耗时。
   */
  function reportCost(request, page, hostMs) {
    if (page === null || typeof page !== 'object') return
    if (request?.beforeSeq === undefined) return
    const records = Array.isArray(page.records) ? page.records.length : 0
    let bytes = 0
    try {
      const list = Array.isArray(page.records) ? page.records : []
      for (const entry of list) {
        const event = entry?.event ?? entry
        if (event === null || typeof event !== 'object') continue
        bytes += estimatedEventBytes(event)
      }
    } catch {
      // 估算失败就报 0。
    }
    diag( //#FSP:0D13B
      `HISTORY-COST beforeSeq=${request.beforeSeq}`
      + ` records=${records} estKB=${Math.round(bytes / 1024)} host=${hostMs}ms`,
    )
  }

  async function events(request, signal) {
    // 请求参数始终收窄：只改 minMessages，页首仍由宿主的 turn/start 决定。
    const narrowedRequest = narrow(request)
    const t0 = Date.now()
    const page = await original.call(this, narrowedRequest, signal)
    const hostMs = Date.now() - t0

    let result = page

    // 正文补全：页里带瘦身标记的事件换回磁盘真身（issue #3 第 2 条）。
    //
    // 必须在 `stripStreams` 之前做：先补真身，再裁 stream，顺序反了会让
    // 补回来的事件带着完整 `stream` 又白白占体积。
    //
    // **数据完整性受损不许 fail-open**（seal-audit）：补不到 / 只补到一部分时，
    // 页面上就是一片空正文，静默返回原页 = 用户看不出错、日志里也没有。
    // 所以这里按显式收据分支：`ok:true`（含合法无正文）才继续，`ok:false` 一律抛
    // 唯一原因码并先计数，让 60 s 聚合出口能看见它。
    if (rangeReader !== undefined && Array.isArray(result?.records)) {
      // ## 必须支持冷会话 / 子代理（PR #4 诉求 6）
      //
      // 早先依赖 `this.ctx.sessions.get(sessionId)` 拿活动 Session，冷会话
      // （不在 store 里）与子代理（id 不在父 store 里）直接 `undefined` →
      // 整页跳过补正文。真机实测 0.54 MB 会话 `beforeSeq=300` 补回 0/11。
      //
      // `rangeReader` 只用 `session.id` 定位文件（见 range-reader 的
      // `locate()`，它按 `<root>/<workspace>/<id>/` 逐个 workspace 找），
      // 所以传 `{ id: sessionId }` 就够，不需要活的 Session 实例。
      //
      // ## fork 继承前缀两条通道（consumer-audit 第三轮）
      //
      // 继承前缀的 seq 只存在于**父会话文件**（`windowed-log.js:2270-2273`），
      // 只按 `sessionId` 读必然 RANGE-MISS。两条通道按可靠性排序：
      //   ① `MARKERS.provenance`（本进程内 prepare/窗口化时登记的精确账本）；
      //   ② 持久化 header 的 `parentSession` + `inheritedEventCount`
      //      （账本没登记时用，比如冷启动后才打开的 fork 子会话）。
      // 两条都拿不到 → **显式失败**（`HISTORY-REFILL-PARENT-UNKNOWN`），绝不返回空正文页。
      const sessionId = addressOf(request)
      if (sessionId !== undefined) {
        // 第一遍：只查 provenance 账本（常见页零额外 I/O）。
        let filled = refillPageBodies(result.records, { id: sessionId }, rangeReader)
        let headerChannel
        if (filled.ok !== true && Array.isArray(filled.missingSeqs) && filled.missingSeqs.length > 0) {
          // 第二遍：账本没解决 → 读 header 的父指针，用**父会话 id** 读继承前缀。
          headerChannel = await resolveInheritedDescriptor(this, sessionId, signal)
          if (headerChannel.ok === true && headerChannel.parentSession !== undefined && headerChannel.inheritedEventCount > 0) {
            const retried = refillPageBodies(result.records, {
              id: sessionId,
              inheritedSource: headerChannel.parentSession,
              inheritedEventCount: headerChannel.inheritedEventCount,
            }, rangeReader)
            filled = retried
            if (retried.ok === true && retried.headerParentRefilled > 0) {
              stats.headerParentRefilled += retried.headerParentRefilled
              diag( //#FSP:0DF6E
                `HISTORY-REFILL-PROVENANCE-HEADER reason=HISTORY-REFILL-PROVENANCE-HEADER id=${sessionId}`
                + ` parent=${headerChannel.parentSession} inherited=${headerChannel.inheritedEventCount}`
                + ` headerRefilled=${retried.headerParentRefilled} refilled=${retried.refilled}`
                + ' at=lib/history-cap.js:refillPageBodies',
              )
            }
          }
        }
        // issue #10.3：`ok:false` 也可能被判为「可容忍」（缺失全是本来就没正文的弱证据）。
        const weakTolerable = filled.ok !== true
          && typeof filled.weakTolerated === 'number'
          && filled.weakTolerated > 0
          && filled.weakTolerated === filled.weakMissing
        if (filled.ok === true || weakTolerable) {
          // issue #10.3：两次补正文（provenance → header）都失败，但缺失**全是**
          // 「页内本来就没正文」的弱证据 → 放行整页（不再制造 HISTORY-REFILL-* 抛错）。
          // 唯一码 + 计数保证它仍然可复现，不是静默。
          if (weakTolerable) {
            stats.weakTolerated += filled.weakTolerated
            if (typeof filled.weakKeptReal === 'number') stats.weakKeptReal += filled.weakKeptReal
            stats.pagesWeakTolerated += 1
            diag( //#FSP:0E4AF
              `HISTORY-REFILL-WEAK-TOLERATED reason=HISTORY-REFILL-WEAK-TOLERATED id=${sessionId}`
              + ` tolerated=${filled.weakTolerated} needed=${filled.needed} refilled=${filled.refilled}`
              + ` marker=${filled.marker} strong=${filled.strong} weak=${filled.weak}`
              + ' at=lib/history-cap.js:refillPageBodies',
            )
          }
          if (filled.refilled > 0) {
            stats.bodyRefilled += filled.refilled
            if (filled.bodiesEmptyInReal > 0) stats.bodiesEmptyInReal += filled.bodiesEmptyInReal
            if (filled.inheritedRefilled > 0) {
              stats.inheritedRefilled += filled.inheritedRefilled
              // 证据：这批正文是从**父会话**读回来的，不是子会话文件里读到的。
              // header 通道已在上面单独打过 `HISTORY-REFILL-PROVENANCE-HEADER`；
              // 这里只报「账本通道」那部分，避免同一页两行重复。
              const ledgerRefilled = filled.inheritedRefilled - (filled.headerParentRefilled ?? 0)
              if (ledgerRefilled > 0) {
                diag( //#FSP:0E924
                  `HISTORY-REFILL-PROVENANCE reason=HISTORY-REFILL-PROVENANCE id=${sessionId}`
                  + ` inheritedRefilled=${ledgerRefilled} refilled=${filled.refilled}`
                  + ' at=lib/history-cap.js:refillPageBodies',
                )
              }
            }
            if (filled.shapeOnlyRefilled > 0) {
              stats.shapeFallbackRefilled += filled.shapeOnlyRefilled
              if (filled.shapeOnly === true) stats.shapeFallbackPages += 1
              // 这一行就是「标记丢失但形状可疑 → 仍然回填」的证据。
              diag( //#FSP:0EB8A
                `HISTORY-SHAPE-FALLBACK reason=HISTORY-SHAPE-FALLBACK id=${sessionId}`
                + ` needed=${filled.needed} refilled=${filled.refilled}`
                + ` shapeRefilled=${filled.shapeOnlyRefilled}`
                + ` marker=${filled.marker} strong=${filled.strong} weak=${filled.weak}`
                + ` bodiesEmptyInReal=${filled.bodiesEmptyInReal}`
                + ' at=lib/history-cap.js:refillPageBodies',
              )
            }
            result = { ...result, records: filled.records }
          } else {
            // 合法无正文：页里标记与形状都不可疑，数据完整；
            // 或者缺失全是「本来就没正文」的弱证据（已被容忍）。
            if (!weakTolerable) stats.pagesNoBody += 1
          }
        } else {
          stats.refillFailures += 1
          stats.refillMissingBodies += filled.needed - filled.refilled
          // 失败原因细分（一个原因一个码）：
          //   - 已用父会话读过、父里也没有 → PARENT-UNREADABLE（父指针有效但数据不在）
          //   - seeded 但没有父指针 / header 读不出 → PARENT-UNKNOWN（无法定位继承段）
          //   - 其它（未 seeded 会话真缺数据）→ 保留 refillPageBodies 的粗码
          const failureCode = (() => {
            if (typeof filled.parentMissing === 'number' && filled.parentMissing > 0) return 'HISTORY-REFILL-PARENT-UNREADABLE'
            if (headerChannel !== undefined && headerChannel.ok === false) return headerChannel.reason
            return filled.reason
          })()
          const parentText = filled.parentId === undefined
            ? 'parent=unknown'
            : `parent=${filled.parentId}`
          const channelText = headerChannel === undefined
            ? 'channel=provenance'
            : headerChannel.ok === true
              ? `channel=header parent=${String(headerChannel.parentSession)} inherited=${headerChannel.inheritedEventCount}`
              : `channel=header detail=${headerChannel.detail}`
          // 失败必须能定位到**协议层事实**：试过哪些源（本会话/父会话）、缺哪些 seq。
          const sourcesText = (Array.isArray(filled.sources) ? filled.sources : [])
            .map((item) => `${item.id}[${item.from},${item.to}]=${item.reason}${typeof item.returned === 'number' ? `/${item.returned}` : ''}`)
            .join(' ')
          diag( //#FSP:0F52F
            `HISTORY-REFILL-FAILED reason=${failureCode} id=${sessionId}`
            + (typeof filled.from === 'number' ? ` from=${filled.from} to=${filled.to}` : '')
            + ` needed=${filled.needed} refilled=${filled.refilled}`
            + (typeof filled.missing === 'number' ? ` missing=${filled.missing}` : '')
            + (typeof filled.parentMissing === 'number' ? ` parentMissing=${filled.parentMissing} ownMissing=${filled.ownMissing}` : '')
            + ` ${parentText} ${channelText}`
            + (typeof filled.strongMissing === 'number' ? ` strongMissing=${filled.strongMissing}` : '')
            + (typeof filled.weakMissing === 'number' ? ` weakMissing=${filled.weakMissing}` : '')
            + ` missingSeqs=[${(filled.missingSeqs ?? []).join(',')}]`
            + ` sources={${sourcesText}}`
            + ` marker=${filled.marker} strong=${filled.strong} weak=${filled.weak}`
            + (filled.cause === undefined ? '' : ` cause=${filled.cause}`)
            + ' at=lib/history-cap.js:refillPageBodies',
          )
          const error = new Error(
            `session-firstpaint: ${failureCode} id=${sessionId}`
            + ` from=${String(filled.from)} to=${String(filled.to)}`
            + ` needed=${filled.needed} refilled=${filled.refilled}`
            + ` ${parentText} ${channelText}`
            + ` missingSeqs=[${(filled.missingSeqs ?? []).join(',')}]`
            + ` sources={${sourcesText}}`
            + ' at=lib/history-cap.js:refillPageBodies'
            + '（翻页正文补不齐，拒绝返回空正文的页）',
          )
          error.code = failureCode
          error.refill = filled
          throw error //#FSP:0FBC8
        }
      }
    }

    // 回包：只清 data.stream，不动事件集合（默认开）。
    //
    // **必须作用在 `result.records` 上，不能是 `page.records`**：上面回填块已经把
    // 页里的骨架换成了磁盘真身，`page` 仍然指向宿主那份含骨架的原始页。早先这里
    // 读 `page.records` 并把 `result` 覆盖成 `{ ...page, records }`，于是刚付过
    // 100~250 ms 盘读代价的回填结果被整段丢掉——实测跨窗口边界那页 1,315 条里
    // 1,194 条仍是骨架、125 条 assistant 正文本空（`historyTrimStream:false` 时
    // 0 骨架恰好印证了这一点）。回退分支同理：出错时保留已回填的 `result`。
    if (trimming && request?.beforeSeq !== undefined && Array.isArray(result?.records)) {
      try {
        const stripped = stripStreams(result.records)
        if (stripped.streamBytesUnknown > 0) stats.streamBytesUnknown += stripped.streamBytesUnknown
        // **按 `changed` 采纳，不按 `savedBytes`**：字节统计失败时 savedBytes 为 0，
        // 用 `savedBytes > 0` 判定会把已经裁好的页丢掉（=静默不裁剪）。
        if (stripped.changed === true) {
          if (stripped.savedBytes > 0) stats.streamSaved += stripped.savedBytes
          result = { ...result, records: stripped.records }
        }
      } catch (error) {
        // 裁剪失败 = 回包体积退化，**事件集合与正文完整**：保留已回填的 result，
        // 但必须计数 + 进聚合出口（不许当成"什么都没发生"）。
        stats.stripFallbacks += 1
        const sid = addressOf(request)
        diag( //#FSP:10264
          `HISTORY-STRIP-FALLBACK reason=HISTORY-STRIP-FALLBACK`
          + ` id=${typeof sid === 'string' && sid !== '' ? sid : 'unknown'}`
          + ` records=${result.records.length}`
          + ` cause=${String(error?.message ?? error).slice(0, 160)}`
          + ' at=lib/history-cap.js:stripStreams',
        )
      }
    }

    // 回包：挪页首（默认关）。这一段才会跳页，保留给需要极端收紧的场景。
    if (rewriting && request?.beforeSeq !== undefined && Array.isArray(result?.records) && result.records.length > cap) {
      stats.pages += 1
      stats.recordsBefore += result.records.length
      try {
        const trimmed = trimToTurnStart(result.records, cap)
        if (trimmed.trimmed) {
          // 页尾不变（仍然是游标处），只把页首往后挪。
          // `hasMore` 保持宿主给的值：更早的历史仍然存在。
          result = { ...result, records: trimmed.events }
          stats.trimmed += 1
          stats.recordsAfter += trimmed.events.length
        } else {
          stats.recordsAfter += result.records.length
        }
      } catch (error) {
        // 收紧失败 = 页更大，**事件集合完整**：保留原页，但计数 + 进聚合出口。
        stats.trimFallbacks += 1
        const sid = addressOf(request)
        diag( //#FSP:107AC
          `HISTORY-TRIM-FALLBACK reason=HISTORY-TRIM-FALLBACK`
          + ` id=${typeof sid === 'string' && sid !== '' ? sid : 'unknown'}`
          + ` records=${result.records.length} cap=${cap}`
          + ` cause=${String(error?.message ?? error).slice(0, 160)}`
          + ' at=lib/history-cap.js:trimToTurnStart',
        )
      }
    }

    // S4：记录“这个会话的上一页是否超过 pageEvents”，作为下一次 beforeSeq 是否收窄 minMessages 的依据。
    if (request?.beforeSeq !== undefined && Array.isArray(result?.records)) {
      const sid = addressOf(request)
      if (typeof sid === 'string' && sid !== '' && result.records.length > cap) {
        oversizeSessions.delete(sid)
        oversizeSessions.add(sid)
        while (oversizeSessions.size > OVERSIZE_SESSIONS_MAX) oversizeSessions.delete(oversizeSessions.values().next().value)
      }
    }
    reportCost(request, result, hostMs)
    return result
  }

  Object.defineProperty(proto, 'events', {
    value: events,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** 还原。 */
  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁：只有当前实现仍是自己装的那个时才还原。
    if (proto.events !== events) return
    oversizeSessions.clear()
    Object.defineProperty(proto, 'events', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  proto[PATCHED] = restore
  diag( //#FSP:10DB0
    `HISTORY-ARMED historyController.events cap=${cap}`
    + ` minMessages=${minMessages} trimStream=${trimming ? 'on' : 'off'}`
    + ` rewrite=${rewriting ? 'on' : 'off'}`,
  )

  const timer = setInterval(() => {
    if (stats.pages === 0
      && stats.streamSaved === 0
      && stats.bodyRefilled === 0
      && stats.pagesNoBody === 0
      && stats.refillFailures === 0
      && stats.stripFallbacks === 0
      && stats.trimFallbacks === 0
      && stats.streamBytesUnknown === 0
      && stats.shapeFallbackPages === 0
      && stats.shapeFallbackRefilled === 0
      && stats.bodiesEmptyInReal === 0
      && stats.inheritedRefilled === 0
      && stats.headerParentRefilled === 0
      && stats.weakTolerated === 0
      && stats.pagesWeakTolerated === 0) return
    const avgBefore = stats.pages === 0 ? 0 : stats.recordsBefore / stats.pages
    const avgAfter = stats.pages === 0 ? 0 : stats.recordsAfter / stats.pages
    // **失败与降级必须出现在这里**：早先它们只消失在三个 catch 里。
    diag( //#FSP:111CB
      `HISTORY-PAGE pages=${stats.pages} trimmed=${stats.trimmed}`
      + ` avgBefore=${avgBefore.toFixed(0)} avgAfter=${avgAfter.toFixed(0)}`
      + ` streamSaved=${(stats.streamSaved / 1024).toFixed(0)}KB`
      + ` bodyRefilled=${stats.bodyRefilled}`
      + ` noBody=${stats.pagesNoBody}`
      + ` shapeFallback=${stats.shapeFallbackRefilled}/${stats.shapeFallbackPages}p`
      + ` inheritedRefilled=${stats.inheritedRefilled}`
      + ` headerParent=${stats.headerParentRefilled}`
      + ` bodiesEmptyInReal=${stats.bodiesEmptyInReal}`
      + ` refillFail=${stats.refillFailures} refillMissing=${stats.refillMissingBodies}`
      + ` stripFallback=${stats.stripFallbacks} trimFallback=${stats.trimFallbacks}`
      + ` longPath=${longPathEscalated}`
      + ` weakTolerated=${stats.weakTolerated}/${stats.pagesWeakTolerated}p`
      + ` weakKeptReal=${stats.weakKeptReal}`
      + ` weakIgnoredReal=${weakEvidenceIgnoredReal} weakRefillEmpty=${weakEvidenceRefillEmpty}`
      + ` streamBytesUnknown=${stats.streamBytesUnknown}`,
    )
    stats.pages = 0
    stats.trimmed = 0
    stats.recordsBefore = 0
    stats.recordsAfter = 0
    stats.streamSaved = 0
    stats.bodyRefilled = 0
    stats.pagesNoBody = 0
    stats.refillFailures = 0
    stats.refillMissingBodies = 0
    stats.stripFallbacks = 0
    stats.trimFallbacks = 0
    stats.streamBytesUnknown = 0
    stats.shapeFallbackPages = 0
    stats.shapeFallbackRefilled = 0
    stats.bodiesEmptyInReal = 0
    stats.inheritedRefilled = 0
    stats.headerParentRefilled = 0
    stats.weakTolerated = 0
    stats.pagesWeakTolerated = 0
    stats.weakKeptReal = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    restore()
  }
}
