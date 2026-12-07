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
 * - 任何异常都退回原始页，绝不改变语义。
 */

import { isSkeletonEvent, isSlimmedEvent } from './slim-events.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.historyCap')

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
 * - 只替换带标记的事件，其余原样保留（引用不变）；
 * - 不用 `structuredClone`：磁盘读出来的对象本来就是新的；
 * - 任何异常都退回原始页，绝不改变语义；
 * - `rangeReader` 未注入时整体跳过（退回旧行为）。
 *
 * @param {readonly object[]} records - 宿主的页记录 `[{type:'event', event}]`。
 * @param {(session: object, from: number, to: number) => object[] | undefined} reader - 区间读取器。
 * @returns {{ records: readonly object[], refilled: number }} 新记录与被补的条数。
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
 * @param {object} event - 页内事件。
 * @returns {boolean} 是否需要回盘。
 */
function needsBody(event) {
  if (event === null || typeof event !== 'object') return false
  return isSkeletonEvent(event) || isSlimmedEvent(event)
}

function refillPageBodies(records, session, reader) {
  if (reader === undefined || session === undefined) return { records, refilled: 0 }

  // 先看有没有需要补的，没有就直接返回原数组（常见路径零开销）。
  let lo = Infinity
  let hi = -Infinity
  let needCount = 0
  for (const entry of records) {
    const event = entry?.event ?? entry
    if (!needsBody(event)) continue
    const seq = event.seq
    if (typeof seq !== 'number') continue
    needCount += 1
    if (seq < lo) lo = seq
    if (seq > hi) hi = seq
  }
  if (needCount === 0) return { records, refilled: 0 }

  let real
  try {
    real = reader(session, lo, hi + 1)
  } catch {
    return { records, refilled: 0 }
  }
  if (!Array.isArray(real) || real.length === 0) return { records, refilled: 0 }

  const bySeq = new Map()
  for (const event of real) {
    if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
  }
  if (bySeq.size === 0) return { records, refilled: 0 }

  let refilled = 0
  const next = records.map((entry) => {
    const event = entry?.event ?? entry
    if (!needsBody(event)) return entry
    const hit = bySeq.get(event.seq)
    if (hit === undefined) return entry
    refilled += 1
    // 保持宿主记录形状：`{ type: 'event', event }`。
    return entry?.event === undefined ? hit : { ...entry, event: hit }
  })
  return { records: refilled > 0 ? next : records, refilled }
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
    diag('HISTORY-SKIP historyController-not-found')
    return () => {}
  }
  const proto = prototypeWith(history, 'events')
  if (proto === undefined) {
    diag('HISTORY-SKIP events-not-found')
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
  const trimming = trimStream === undefined ? DEFAULT_TRIM_STREAM : trimStream === true

  /** 统计：翻页次数、其中收紧成功的次数、省下的记录数、补回正文的条数。 */
  const stats = { pages: 0, trimmed: 0, recordsBefore: 0, recordsAfter: 0, streamSaved: 0, bodyRefilled: 0 }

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
   * @returns {{ records: readonly object[], savedBytes: number }} 结果与省下的字节。
   */
  function stripStreams(records) {
    let savedBytes = 0
    let changed = false
    const next = records.map((entry) => {
      const event = entry?.event ?? entry
      if (event?.type !== 'assistant/message') return entry
      const data = event.data
      if (data === null || typeof data !== 'object') return entry
      const stream = data.stream
      if (!Array.isArray(stream) || stream.length === 0) return entry
      try {
        savedBytes += Buffer.byteLength(JSON.stringify(stream))
      } catch {
        // 序列化失败就不计体积，仍然要清空。
      }
      changed = true
      const nextEvent = { ...event, data: { ...data, stream: [] } }
      // 客户端记录有两种形态：`{ type: 'event', event }` 与裸事件。
      return entry?.event === undefined ? nextEvent : { ...entry, event: nextEvent }
    })
    return { records: changed ? next : records, savedBytes }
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
    diag(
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
    if (rangeReader !== undefined && Array.isArray(result?.records)) {
      try {
        // ## 必须支持冷会话 / 子代理（PR #4 诉求 6）
        //
        // 早先依赖 `this.ctx.sessions.get(sessionId)` 拿活动 Session，冷会话
        // （不在 store 里）与子代理（id 不在父 store 里）直接 `undefined` →
        // 整页跳过补正文。真机实测 0.54 MB 会话 `beforeSeq=300` 补回 0/11。
        //
        // `rangeReader` 只用 `session.id` 定位文件（见 range-reader 的
        // `locate()`，它按 `<root>/<workspace>/<id>/` 逐个 workspace 找），
        // 所以传 `{ id: sessionId }` 就够，不需要活的 Session 实例。
        const sessionId = addressOf(request)
        if (sessionId !== undefined) {
          const filled = refillPageBodies(result.records, { id: sessionId }, rangeReader)
          if (filled.refilled > 0) {
            stats.bodyRefilled += filled.refilled
            result = { ...result, records: filled.records }
          }
        }
      } catch {
        // 补正文失败就用原页，绝不改变语义。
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
        if (stripped.savedBytes > 0) {
          stats.streamSaved += stripped.savedBytes
          result = { ...result, records: stripped.records }
        }
      } catch {
        // 裁剪出错就原样返回（保留已回填的 result），绝不改变语义。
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
      } catch {
        // 收紧出错就原样返回，绝不改变语义。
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
    Object.defineProperty(proto, 'events', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  proto[PATCHED] = restore
  diag(
    `HISTORY-ARMED historyController.events cap=${cap}`
    + ` minMessages=${minMessages} trimStream=${trimming ? 'on' : 'off'}`
    + ` rewrite=${rewriting ? 'on' : 'off'}`,
  )

  const timer = setInterval(() => {
    if (stats.pages === 0 && stats.streamSaved === 0 && stats.bodyRefilled === 0) return
    const avgBefore = stats.pages === 0 ? 0 : stats.recordsBefore / stats.pages
    const avgAfter = stats.pages === 0 ? 0 : stats.recordsAfter / stats.pages
    diag(
      `HISTORY-PAGE pages=${stats.pages} trimmed=${stats.trimmed}`
      + ` avgBefore=${avgBefore.toFixed(0)} avgAfter=${avgAfter.toFixed(0)}`
      + ` streamSaved=${(stats.streamSaved / 1024).toFixed(0)}KB`
      + ` bodyRefilled=${stats.bodyRefilled}`,
    )
    stats.pages = 0
    stats.trimmed = 0
    stats.recordsBefore = 0
    stats.recordsAfter = 0
    stats.streamSaved = 0
    stats.bodyRefilled = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    restore()
  }
}
