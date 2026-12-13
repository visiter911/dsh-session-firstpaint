/**
 * 一次性 CPU 采样：只采一段、只停一次、绝不循环。
 *
 * 上一版采样器的设计有严重缺陷，实测把自己变成了卡顿源：
 * 日志里卡顿变成严格的 3.1 s 周期（`STALL 3190ms` → `CPU STALL` → `STALL 3195ms` …），
 * 这是采样器「start → 卡住 → stop → 再 start」自激的典型特征。
 * 而且 `Profiler.stop` 的代价随累计样本数增长，反复循环只会越来越慢。
 *
 * 本版改成：
 *   1. **一次性**：整个进程生命周期只采一次，采完就 `Profiler.disable` 并断开，
 *      不再重开，因此不存在自激循环；
 *   2. **粗间隔**：默认 10 ms 一个样本。要找的是秒级热点，
 *      10 ms 分辨率完全够用，样本数比 1 ms 少一个数量级，`stop` 也就便宜一个数量级；
 *   3. **有界窗口**：最多采 `windowMs`，到点自动停，不会无限累积；
 *   4. **自报开销**：明确测出 `Profiler.stop` 自己花了多久，
 *      如果它又很贵，日志会直接写出来，不用再猜。
 *
 * ============================================================================
 * ## 2026-12-12（issue #9.1）：**宁可放弃采样，不可二次卡顿**
 * ============================================================================
 *
 * 实机日志：`stack=post @ node:inspector:1663ms` —— inspector 的
 * enable/start/stop/disable **每一次都是一次同步主线程阻塞**（实测 1.2–1.9 s），
 * 而造成它的正是"卡顿归因"本身。所以本模块现在的硬约束是：
 *
 *   - **每个步骤各自计费**：enable / setSamplingInterval / start / stop 逐个计时，
 *     总量写进 SAMPLE 行（`cost=…`），不再只报 `stopCost`（那是上一版的盲点：
 *     贵的不止 stop）；
 *   - **同步卡超预算即放弃**：任一 `session.post` 单次超过 `SYNC_BUDGET_MS`（默认
 *     400 ms）就**立刻放弃**后续步骤（能 stop 就 stop、能 disable 就 disable，
 *     全部放在 `finally` 且各自带预算），绝不"为了把报告补全再多卡一次"；
 *   - **看门狗**：`Profiler.start` 之后挂一个自愈定时器，若 `windowMs` 之外
 *     还没走到 stop（异步链路卡住 / 宿主队列堵死），强制走放弃路径；
 *   - **冷却回执**：返回 `{ line, costMs }` 之类的结果给调用方（`index.js` 的
 *     `sampleForStall` → `gc-watch.noteSampleCost`），冷却由此推进到分钟级。
 *
 * 结论：本模块**允许**在任何一步返回"放弃"，代价是这一轮没有栈归因；
 * 但绝不允许因为它自己再制造一次超过预算的卡顿。
 */

import { performance } from 'node:perf_hooks'
import inspector from 'node:inspector'

/** 默认采样间隔（微秒）。10 ms 足够定位秒级热点，样本数只有 1 ms 的 1/10。 */
const DEFAULT_INTERVAL_US = 10_000

/** 默认最长采样时长（毫秒）。 */
const DEFAULT_WINDOW_MS = 30_000

/**
 * 单个 inspector 调用允许的**同步**主线程时间（毫秒）。
 *
 * 实机一次 `post` 可以卡 1.2–1.9 s；超过这个预算就说明宿主/探针环境已经不在
 * "采样是便宜的"这个前提下了 —— 立刻放弃，把主线程还给用户。
 * 400 ms 是 STALL 默认门槛（500 ms）之下最贵的一步预算：只要一步超预算，
 * 说明"这一次采样的总价"已经逼近/超过它想诊断的东西。
 */
const DEFAULT_SYNC_BUDGET_MS = 400

/**
 * 采样后多久之内必须已经结束（相对窗口的上限，毫秒）。
 *
 * 看门狗：`Profiler.start` 之后若过了 `windowMs + WATCHDOG_SLACK_MS` 仍未走到
 * stop（异步链路被堵 / 宿主队列停摆），强制放弃（带预算地 stop/disable），
 * 防止"profiler 一直开着"把后续每一次分配都变贵。
 */
const WATCHDOG_SLACK_MS = 1_000

/**
 * 建立节点 id → 父节点 id 的映射。
 *
 * profile 只给了每个节点的 children，要反查「谁调用了它」必须自己建反向表。
 * @param {Array<object>} nodes - profile.nodes。
 * @returns {Map<number, number>} 子 → 父。
 */
function buildParentMap(nodes) {
  const parent = new Map()
  for (const node of nodes) {
    for (const child of node.children ?? []) parent.set(child, node.id)
  }
  return parent
}

/**
 * 取某个节点的可读名字。
 * @param {Map<number, object>} byId - id → 节点。
 * @param {number} id - 节点 id。
 * @returns {string} `函数名 @ 路径`。
 */
function nameOf(byId, id) {
  const frame = byId.get(id)?.callFrame
  if (frame === undefined) return '(unknown)'
  const name = frame.functionName === '' ? '(anonymous)' : frame.functionName
  const url = typeof frame.url === 'string' && frame.url !== ''
    ? frame.url.split(/[\\/]/).filter(Boolean).slice(-3).join('/')
    : ''
  return url === '' ? name : `${name} @ ${url}`
}

/** 原生克隆/遍历函数的样本必须归因到它的调用者，否则永远只看到它自己。 */
const OPAQUE = /\bstructuredClone\b|\bwalkJsonValue\b|\bassign\b|\bhasIntrinsicConstructor\b|\bdeepFreeze\b/

/**
 * 从聚合表里取**有界** Top-K（不物化完整数组）。
 *
 * 红线条（2026-12-14）：插件侧不得新建/缓存完整数组。旧实现是
 * `[...map.entries()].map(...).sort()` —— 一次性物化整个函数排行（30 s profile
 * 可达数千个节点）再截前 8/6。现在直接在有界数组里插入，内存上限 = K 项，
 * 复杂度 O(节点数 × K)（K=8/6，低于旧 sort）。
 *
 * @param {Map<string, number>} table - 名称 → 微秒。
 * @param {number} limit - 最多保留几条。
 * @param {(name: string, ms: number) => boolean} accept - 过滤条件。
 * @returns {Array<{ name: string, ms: number }>} 降序 Top-K。
 */
function topByMs(table, limit, accept) {
  const top = []
  if (limit <= 0) return top
  for (const [name, micros] of table) {
    const ms = micros / 1000
    if (!accept(name, ms)) continue
    // 已满且不如末位：直接丢，避免为每条候选分配对象。
    if (top.length === limit && ms <= top[top.length - 1].ms) continue
    let index = top.length
    while (index > 0 && top[index - 1].ms < ms) index -= 1
    top.splice(index, 0, { name, ms })
    if (top.length > limit) top.pop()
  }
  return top
}

/**
 * 把指定热点的样本按「第一个非原生祖先」再聚合一次。
 *
 * `structuredClone` 是原生函数，profile 只会把耗时记在它名下，
 * 完全看不出是哪一行代码在克隆。顺着 parent 链往上找到第一个业务函数，
 * 就能定位真正的调用点。
 * @param {object} profile - `Profiler.stop` 的 profile。
 * @param {string} targetName - 要归因的热点函数名（如 structuredClone）。
 * @param {number} [limit] - 最多返回几条（默认 6；有界 Top-K）。
 * @returns {Array<{ name: string, ms: number }>} 调用者排行（≤ limit）。
 */
function callerBreakdown(profile, targetName, limit = 6) {
  const byId = new Map()
  for (const node of profile.nodes) byId.set(node.id, node)
  const parent = buildParentMap(profile.nodes)

  const deltas = profile.timeDeltas ?? []
  const perCaller = new Map()
  for (let index = 0; index < profile.samples.length; index += 1) {
    const id = profile.samples[index]
    const frame = byId.get(id)?.callFrame
    if (frame === undefined) continue
    if (!(frame.functionName === targetName)) continue
    // 沿父链跳过所有原生/纯工具函数，落到第一个业务函数。
    let cursor = parent.get(id)
    let guard = 0
    while (cursor !== undefined && guard < 40) {
      const name = nameOf(byId, cursor)
      if (!OPAQUE.test(name)) break
      cursor = parent.get(cursor)
      guard += 1
    }
    const key = cursor === undefined ? '(top-level)' : nameOf(byId, cursor)
    perCaller.set(key, (perCaller.get(key) ?? 0) + (deltas[index] ?? 0))
  }

  return topByMs(perCaller, limit, (_name, ms) => ms >= 10)
}

/**
 * 整份 profile 里各函数按自身耗时聚合后的排行（有界 Top-K）。
 * @param {object} profile - `Profiler.stop` 的 profile。
 * @param {number} [limit] - 最多返回几条（默认 8）。
 * @returns {Array<{ name: string, ms: number }>} 排行（≤ limit）。
 */
function rankSelfTime(profile, limit = 8) {
  const byId = new Map()
  for (const node of profile.nodes) byId.set(node.id, node)

  const self = new Map()
  const deltas = profile.timeDeltas ?? []
  for (let index = 0; index < profile.samples.length; index += 1) {
    const node = byId.get(profile.samples[index])
    const frame = node?.callFrame
    if (frame === undefined) continue
    const name = frame.functionName === '' ? '(anonymous)' : frame.functionName
    // 保留最后 3 段：`包名/lib/index.js` 才能区分不同包的同名文件。
    // 只留 2 段会退化成 `lib/index.js`，多个包撞在一起就没法归因了。
    const url = typeof frame.url === 'string' && frame.url !== ''
      ? frame.url.split(/[\\/]/).filter(Boolean).slice(-3).join('/')
      : ''
    const key = url === '' ? name : `${name} @ ${url}`
    self.set(key, (self.get(key) ?? 0) + (deltas[index] ?? 0))
  }

  // 空闲与调度器不是热点；GC 单独标注，不混进函数榜。
  return topByMs(self, limit, (name, ms) => ms >= 10
    && !name.startsWith('(idle)')
    && !name.startsWith('(program)'))
}

/**
 * 带预算地执行一个 inspector 调用，并**记录它的同步开销**。
 *
 * ## 为什么"预算"不等于"中止"（诚实说明）
 *
 * `session.post` 是**同步**的：调用进去就出不来，没法中途打断。所以这里的
 * `budgetMs` 只能做两件事：
 *   1. **事后判超支**：这一步花了多久 → 记为 `over`，调用方**不再做后续步骤**
 *      （后续步骤才是"二次卡顿"的来源）；
 *   2. 把这个开销写进 `cost` 账，由调用方回执给 `gc-watch` 的冷却。
 *
 * 绝不为了"把流程走完"而在超支之后继续 enable/start/stop。
 *
 * @param {object} session - inspector.Session。
 * @param {string} method - 协议方法名。
 * @param {object} [params] - 参数。
 * @param {number} budgetMs - 本步预算（毫秒）；超过即记 `over`。
 * @param {object} ledger - 开销账：`steps`（逐步毫秒）、`total`（合计）。
 * @returns {Promise<{ ok: boolean, result?: object, error?: unknown, over: boolean }>}
 *   结果；`over` 表示本步超支（调用方必须放弃后续步骤）。
 */
function postWithinBudget(session, method, params, budgetMs, ledger) {
  const startedAt = performance.now()
  return new Promise((resolve) => {
    try {
      session.post(method, params ?? {}, (error, result) => {
        const ms = performance.now() - startedAt
        ledger.steps.push({ method, ms })
        ledger.total += ms
        const over = ms > budgetMs
        if (over) ledger.overBy ??= { method, ms }
        if (error) resolve({ ok: false, error, over })
        else resolve({ ok: true, result, over })
      })
    } catch (error) {
      // `session.post` 抛错（未连接 / 协议不可用）：同样计费，同样算失败。
      const ms = performance.now() - startedAt
      ledger.steps.push({ method, ms })
      ledger.total += ms
      resolve({ ok: false, error, over: ms > budgetMs })
    }
  })
}

/**
 * 采样一次并输出热点排行。采完即禁用，不会再次启动。
 *
 * **宁可放弃采样，不可二次卡顿**（issue #9.1）：任一步超预算、看门狗触发、
 * 或链路抛错，都立刻走"有预算的收尾"并返回（`abandoned` 字段说明原因）。
 *
 * @param {object} options - 采样参数。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {string} options.label - 日志里标注这次采样的触发原因。
 * @param {number | undefined} options.windowMs - 最长采样时长。
 * @param {number | undefined} options.intervalUs - 采样间隔（微秒）。
 * @param {number | undefined} options.syncBudgetMs - 单步同步预算（默认 400 ms）。
 * @returns {Promise<{ ok: boolean, costMs: number, abandoned: string | undefined }>}
 *   `ok` = 采到了一段有效 profile；`costMs` = **本模块同步占用主线程的总毫秒**
 *   （调用方必须用它推进冷却）；`abandoned` = 放弃原因（`undefined` 表示正常完成）。
 */
export async function sampleOnce({ diag, label, windowMs, intervalUs, syncBudgetMs }) {
  const limit = typeof windowMs === 'number' && windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS
  const interval = typeof intervalUs === 'number' && intervalUs > 0 ? intervalUs : DEFAULT_INTERVAL_US
  const budget = typeof syncBudgetMs === 'number' && syncBudgetMs > 0 ? syncBudgetMs : DEFAULT_SYNC_BUDGET_MS
  // 每次调用可注入输出；未注入时退回 console（老调用方零改动）。
  const emit = typeof diag === 'function' ? diag : (line) => console.log(line)
  /** SAMPLE 行的 wall：从函数进入到 stop 返回（含有界窗口的等待）。 */
  const callStart = performance.now()

  /** 同步开销账（**只有 `post*` 步骤进账**；`setTimeout` 等待不算占用）。 */
  const ledger = { steps: [], total: 0, overBy: undefined }
  /** 放弃原因（`undefined` = 走完了）。 */
  let abandoned
  /** 是否已经 `Profiler.start`（决定 finally 里要不要 stop）。 */
  let started = false
  let session
  let watchdog
  /**
   * 放弃路径的统一出口。
   *
   * ## 为什么不能是裸 `return`（issue #9.1 自测暴露）
   *
   * 旧实现里 enable/interval/start/watchdog/stop 五条放弃路径都写裸 `return`：
   * `finally` 里还有 await（stop/disable 收尾），于是"立即放弃"会先等收尾；
   * 更要紧的是调用方（`index.js` 的 `sampleForStall`）**拿不到结果对象**，
   * 冷却回执（`noteSampleCost`）被跳过 —— 放弃得越多，冷却越失效。
   * 现在每条放弃路径都返回同一个结果对象（`costMs` = 到那一刻的同步开销），
   * 收尾交给 finally（仍带单步预算），冷却一定拿得到账。
   *
   * @returns {{ ok: boolean, costMs: number, abandoned: string }} 结果。
   */
  function abandonResult() {
    return { ok: false, costMs: ledger.total, abandoned }
  }
  try {
    session = new inspector.Session()
    session.connect()

    const enable = await postWithinBudget(session, 'Profiler.enable', {}, budget, ledger)
    if (!enable.ok || enable.over) {
      abandoned = !enable.ok ? 'enable-failed' : 'enable-over-budget'
      return abandonResult()
    }
    const sampling = await postWithinBudget(session, 'Profiler.setSamplingInterval', { interval }, budget, ledger)
    if (!sampling.ok || sampling.over) {
      abandoned = !sampling.ok ? 'interval-failed' : 'interval-over-budget'
      return abandonResult()
    }
    const start = await postWithinBudget(session, 'Profiler.start', {}, budget, ledger)
    if (!start.ok || start.over) {
      abandoned = !start.ok ? 'start-failed' : 'start-over-budget'
      // start 报错但可能已经生效：标记 started，交给 finally 收尾（带预算）。
      started = true
      return abandonResult()
    }
    started = true

    // ---- 有界窗口：采够 windowMs 就停；到点前一直让出主线程，不产生额外负载 ----
    //
    // 不加 unref：这个定时器必须保证触发，否则采样会永远不结束、
    // profiler 也永远不被停掉（正是上一版把自己拖住的根因之一）。
    // **看门狗**：窗口之外再留 WATCHDOG_SLACK_MS，若那时还没走到 stop（异步链路被堵），
    // 直接放弃 —— 绝不"为了报告再卡一次"。
    const timedOut = await new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        if (watchdog !== undefined) clearTimeout(watchdog)
        resolve(value)
      }
      setTimeout(() => finish(false), limit)
      watchdog = setTimeout(() => finish(true), limit + WATCHDOG_SLACK_MS)
      if (typeof watchdog.unref === 'function') watchdog.unref()
    })
    if (timedOut) {
      abandoned = 'watchdog'
      return abandonResult()
    }

    const stop = await postWithinBudget(session, 'Profiler.stop', {}, budget, ledger)
    if (!stop.ok) {
      abandoned = 'stop-failed'
      return abandonResult()
    }
    // stop 成功 → profiler 已关；finally 只做 disable/disconnect。
    started = false
    const profile = stop.result?.profile
    if (profile === null || typeof profile !== 'object' || !Array.isArray(profile.samples)) {
      abandoned = 'profile-missing'
      return abandonResult()
    }
    if (stop.over) {
      // stop 本身超预算：**这一步已经卡完了**，但后续还有 disable。
      // 有 profile 就不用再付出"放弃"的代价：直接报结果、跳过后续诊断步骤，
      // 把剩下的预算留给调用方（冷却会按 costMs 推进）。
      abandoned = 'stop-over-budget'
    }

    const stopStep = ledger.steps[ledger.steps.length - 1]
    const cost = ledger.total.toFixed(0)
    const top = rankSelfTime(profile, 8)
    const rendered = top.length === 0
      ? 'none'
      : top.map(item => `${item.name}:${item.ms.toFixed(0)}ms`).join(', ')
    emit(
      `SAMPLE ${label} wall=${(performance.now() - callStart).toFixed(0)}ms samples=${profile.samples.length}`
      + ` stopCost=${(stopStep?.ms ?? 0).toFixed(0)}ms cost=${cost}ms`
      + ` over=${ledger.overBy === undefined ? 'none' : `${ledger.overBy.method}:${ledger.overBy.ms.toFixed(0)}ms`}`
      + ` interval=${interval / 1000}ms top=${rendered}`,
    )

    // 原生热点必须单独归因：只看自身耗时永远定位不到调用它的是哪一行。
    for (const target of ['structuredClone', 'walkJsonValue', 'deepFreeze']) {
      const callers = callerBreakdown(profile, target, 6)
      if (callers.length === 0) continue
      emit(
        `CALLERS ${target} `
        + callers.map(item => `${item.name}:${item.ms.toFixed(0)}ms`).join(', '),
      )
    }
  } catch (error) {
    abandoned ??= 'threw'
    emit(`SAMPLE failed ${String(error)}`)
  } finally {
    if (session !== undefined) {
      // ---- 收尾：**每一步都带预算**，且不因为失败而重试 ----
      //
      // 放弃路径下 profiler 可能还开着（`started`）：先带预算 stop，再带预算 disable。
      if (started) {
        await postWithinBudget(session, 'Profiler.stop', {}, budget, ledger)
      }
      await postWithinBudget(session, 'Profiler.disable', {}, budget, ledger)
      try {
        session.disconnect()
      } catch {
        // 断开失败无关紧要。
      }
    }
    if (abandoned !== undefined) {
      emit(
        `SAMPLE-ABANDONED ${label} reason=${abandoned} cost=${ledger.total.toFixed(0)}ms`
        + ` steps=${ledger.steps.map(step => `${step.method.replace('Profiler.', '')}:${step.ms.toFixed(0)}`).join(',') || 'none'}`
        + ' at=lib/sample.js:sampleOnce（宁可放弃采样，不可二次卡顿）',
      )
    }
  }
  return { ok: abandoned === undefined || abandoned === 'stop-over-budget', costMs: ledger.total, abandoned }
}
