/**
 * 解码结果缓存扩容：把宿主的「固定 2 条」换成「字节预算 + LRU」。
 *
 * 动机（实测数据，2026-11-20）：
 *   宿主 `dsh-session-persistence-jsonl` 用 `coldLogMemo` 缓存已解码的会话，
 *   容量写死为 `COLD_LOG_MEMO_MAX_ENTRIES = 2`。缓存命中时重复打开只要 7 ms，
 *   未命中要重新走「解压 + 逐行 JSON.parse + 格式解码 + 深冻结」：
 *
 *     A=61.4MB  B=57.8MB  C=43.5MB
 *     1st A = 4374ms    1st B = 3555ms    2nd A = 7ms(命中)
 *     1st C = 2687ms    3rd A = 7ms       2nd B = 3329ms(被挤出)
 *
 *   两个位置在实际使用中不够：用户在 3~4 个长会话之间来回切换时，
 *   每切回来一次就要重新解码 2~4 秒。这是「打开会话要等 2 秒」的直接来源。
 *
 * CPU profile（开 4 个最大会话，采样 19219 ms）说明这段开销花在哪里：
 *   consumeEventLine 7726ms(40.2%) / decodeFrame 2957ms(15.4%)
 *   GC 1464ms(7.6%) / freezeStoredEvent 1144ms(6.0%) / utf8Slice 1049ms(5.5%)
 *   —— 全都是命中缓存时被完全省掉的。
 *
 * 每条缓存的内存代价（实测 heapUsed 差值）：
 *   61.4 MB / 78557 事件 → +356.7 MB
 *   57.8 MB / 66203 事件 → +293.3 MB
 *   约 4.6 KB/事件。
 *
 * 安全边界：
 *   - 只替换 `memoizeStoredLog` 的淘汰策略，不改任何事件内容、不做额外校验；
 *   - 缓存值仍是宿主自己产出的冻结对象，驱逐只是丢弃引用，消费者手上
 *     已有的引用不受影响（最多损失一次命中，不会读到旧内容）；
 *   - 键仍是会话 id，值仍带 `revision`，宿主的 `readStoredLog` 命中前
 *     照旧比对文件身份，文件一变就不复用；
 *   - 堆压力兜底（与 `lib/heap-guard.js` 是**两级不同性质**的手段）：heap-guard 的
 *     `collectGarbage` 只能收**垃圾**，收不掉 `coldLogMemo` 仍持有引用的解码结果；
 *     所以堆超过高水位时由本模块主动 `evictTo(budget/2)` 放弃缓存引用，
 *     让这些对象在下一次 GC 里变成可回收的。详见 {@link relievePressure}。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { callerOf } from './profile.js'
// 红线 1 计数用：判断入缓存值的 events 是否已是惰性视图（只读判定，不触发取值）。
// 注意：本模块**不**用 seq-view 构造视图（视图会逃逸到 session-query/fast-load 的索引与 map 调用）。
// D1：memo 条目改为边界感知惰性视图；契约出口丢弃条目、让宿主完整解码一次。
import { isLazyEventsView, makeLazyEventsView } from './seq-view.js'

/** fast-load 冷路径删除 D1 视图条目的统一入口（挂到 persistence 上的 symbol 方法）。 */
const MEMO_DROP_ENTRY = Symbol.for('dsh.sessionFirstpaint.dropMemoEntry')

/**
 * 删除一条 memo 条目并**同步账本**（等价契约出口的 `delete + reconcile`）。
 *
 * 优先调用安装期挂在 persistence 上的方法（能访问内部 ledger）；未安装/宿主换实现时
 * 退化为直接删宿主 Map（不触碰内部结构），保证 fast-load 在未装 memo-budget 时安全降级。
 *
 * @param {object} persistence - 宿主 persistence（持 `coldLogMemo`）。
 * @param {string} id - 会话 id。
 * @returns {boolean} 是否确实删除了一条。
 */
export function dropMemoEntryForContract(persistence, id) {
  if (persistence === null || typeof persistence !== 'object' || typeof id !== 'string') return false
  const installed = persistence[MEMO_DROP_ENTRY]
  if (typeof installed === 'function') {
    try { return installed(id) === true } catch { return false }
  }
  const memo = persistence.coldLogMemo
  if (memo instanceof Map) {
    const had = memo.has(id)
    if (had) memo.delete(id)
    return had
  }
  return false
}
import { createRangeReader } from './range-reader.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.memoBudget')
/** 本模块包装上挂的「语义 original」标记（模块内兼容键；安装时沿它解包，issue #18）。 */
const CONTRACT_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.memoContractOriginal')
/**
 * 跨模块统一语义键（issue #19）：所有 firstpaint 包装（memo/profile/slim/windowed append guard）
 * 都挂同一个 `Symbol.for(...)`，unwrapping 遇到**任意**带它的第一方包装都继续剥，直到
 * 得到真正宿主函数。没有该 key 的第三方包装一律不动。
 */
const SEMANTIC_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
/** 包装是否已 stop（层可能仍压在外层下面）：true 的层可被下一次安装安全剥掉。 */
const WRAPPER_STOPPED = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
/** 语义宿主（unwrap 链尾），仅用于确认陈旧层/还原目标，不参与运行期链。 */
const SEMANTIC_HOST = Symbol.for('dsh.sessionFirstpaint.semanticHost')

/**
 * 沿 firstpaint 统一语义键解包到**真正的宿主函数**。
 *
 * 旧 stop 在方法被更外层（profile / windowed append guard / slim-memo）包住时会按
 * 身份跳过还原；外层之后恢复回来的是上一实例/别的模块的包装（PATCHED 已删）。新版
 * 安装若把它当 `original`，全部 stop 后会产生无人能摘的陈旧层。这里优先沿跨模块
 * `SEMANTIC_ORIGINAL` 迭代，兼容旧的本模块 `CONTRACT_ORIGINAL`；循环/异常保护。
 * @param {Function | undefined} fn - 当前方法值。
 * @returns {Function | undefined} 剥到宿主后的方法值。
 */
function unwrapMemoOriginal(fn) {
  let current = fn
  let guard = 0
  const seen = new Set()
  while (typeof current === 'function' && guard < 64 && !seen.has(current)) {
    seen.add(current)
    guard += 1
    let next
    try {
      next = typeof current[SEMANTIC_ORIGINAL] === 'function'
        ? current[SEMANTIC_ORIGINAL]
        : (typeof current[CONTRACT_ORIGINAL] === 'function'
          ? current[CONTRACT_ORIGINAL]
          : (current[WRAPPER_STOPPED] === true && typeof current[SEMANTIC_HOST] === 'function'
            ? current[SEMANTIC_HOST]
            : undefined))
    } catch {
      next = undefined
    }
    if (typeof next !== 'function' || next === current) break
    current = next
  }
  return current
}

/**
 * 解析**运行期**下层：跳过已 stop 的陈旧包装，保留仍活跃的第一方包装。
 *
 * 首次安装顺序 memo→slim→profile 时，slim/profile 捕获到的 `proto.xxx` 是仍活跃的
 * memo 包装；必须调用它才能保住 D1/预算/计时链。只有 `WRAPPER_STOPPED === true`
 * 的层（旧实例 stop 时被外层挡住、残留）才继续向下剥。没有该元数据的第三方包装
 * 视为活跃、不剥。
 * @param {Function | undefined} fn - 安装瞬间的当前方法值。
 * @returns {Function | undefined} 运行期应调用的下层。
 */
/** 解析失败（语义链成环/超深且无可用 host）时的唯一错误码。 */
const LIVE_TARGET_UNRESOLVED = 'SFP-LIVE-TARGET-UNRESOLVED'

/**
 * 测试缝 · 非公共 API：外部探针用它验证成环/超深时的收敛行为。
 * @param {Function | undefined} fn - 起点。
 * @returns {Function | undefined} 活跃下层/宿主。
 * @throws {Error} 成环/超深且无安全 host 时，code=`SFP-LIVE-TARGET-UNRESOLVED`。
 */
export function liveMemoTarget(fn) {
  let current = fn
  let guard = 0
  const seen = new Set()
  while (typeof current === 'function' && current[WRAPPER_STOPPED] === true && guard < 64 && !seen.has(current)) {
    seen.add(current)
    guard += 1
    let next
    try {
      next = typeof current[SEMANTIC_ORIGINAL] === 'function'
        ? current[SEMANTIC_ORIGINAL]
        : (typeof current[CONTRACT_ORIGINAL] === 'function'
          ? current[CONTRACT_ORIGINAL]
          : (typeof current[SEMANTIC_HOST] === 'function'
            ? current[SEMANTIC_HOST]
            : undefined))
    } catch {
      next = undefined
    }
    if (typeof next !== 'function' || next === current) break
    current = next
  }
  // 成环/超深退出时 current 可能仍是 stopped 节点：绝不把它交给 stopped 闸门（会自递归）。
  if (typeof current === 'function' && current[WRAPPER_STOPPED] === true) {
    let host
    try { host = current[SEMANTIC_HOST] } catch { host = undefined }
    if (typeof host === 'function' && host !== current && host[WRAPPER_STOPPED] !== true) return host
    const error = new Error('session-firstpaint: live target unresolved (cycle/depth)')
    error.code = LIVE_TARGET_UNRESOLVED
    throw error //#FSP:021B2
  }
  return current
}

/** 默认预算：900 MB。约可容纳 4 个 40 MB 会话，或几十个中等会话。 */
const DEFAULT_BUDGET_BYTES = 900 * 1024 * 1024

/**
 * 默认堆压力高水位：2600 MB。
 *
 * 这是**兜底阀**，不是常规淘汰手段：正常淘汰靠 `budgetBytes`（默认 900 MB，
 * 本机 profile 配 500 MB）。只有当「缓存贪吃 + 运行期分配」一起把堆推上来，
 * 字节预算已经救不了场时才由它出手。
 *
 * 取值依据：
 *   - V8 上限 4192 MB（`heap_size_limit`），留 1592 MB 运行期余量；
 *   - 与默认预算 900 MB 相称：堆里除缓存外还有会话对象与临时解码对象，
 *     实测空闲态 982 MB，缓存填满到 900 MB 时约 1.9 GB，仍在水位之下；
 *     也就是说「缓存自身把堆顶穿」这件事它兜得住，正常态它永不触发；
 *   - 原实现写死在 `memoizeStoredLog` 里的就是 2600 MB，沿用以免同时改两件事。
 */
const DEFAULT_HEAP_HIGH_WATER_BYTES = 2600 * 1024 * 1024

/**
 * 两次堆压力泄压的最小间隔。
 *
 * 泄压要遍历 Map 并读一次 `memoryUsage()`，但更主要的目的**不是省开销，而是防抖动**：
 * 堆在临界点附近来回时，每次插入都砍一次缓存，会把命中率打成碎片 —— 刚填满就被
 * 砍回半预算，下一次访问又 MISS，重新解码（实测 11.7 MB 会话要产生 342 MB 瞬时对象）
 * 又把堆顶回去，形成「越泄压越慢、越慢越占内存」的负反馈。
 *
 * 取 10 秒：比 {@link IDLE_SWEEP_MS}（30 s）短，保证持续高压下 10 秒内必然动作一次；
 * 又远大于单次解码（秒级），不会在一次突发里连续触发。
 */
const PRESSURE_COOLDOWN_MS = 10000

/**
 * 缓存最多驻留几条解码结果。
 *
 * 历史：这个值原本是 3，理由是「单条大会话 100~300 MB，两条就能把 used 顶到
 * 1755 MB，所以要按条数封顶」。但字节预算（{@link DEFAULT_BUDGET_BYTES}，
 * 配置里是 500 MB）**本来就是**用来管这件事的，条数封顶反而把它架空了。
 *
 * 2026-12-04 实测后果（重启前最后一个进程）：
 *
 *   MEMO-MISS ... entries=4 used=14MB misses=3912
 *
 * 500 MB 预算实际只用了 14 MB，缓存恒定只有 4 条（3 条上限 + 1 条在途）。
 * 于是每个请求都 MEMO-MISS，重新解码 11.7 MB 会话会瞬时产生 **342 MB** 临时
 * 对象（实测 perEvent 4,600 B × 数千事件），堆一路被推到 3.1 GB，而真正的
 * 净缓存占用始终只有 14 MB。
 *
 * 为了省 14 MB 常驻，制造了 342 MB 峰值 —— 这是彻底算反的账。
 *
 * 现在改成 64：让「字节预算」成为唯一约束。500 MB / 11.7 MB ≈ 42 条中等会话，
 * 64 只是防止「无数个极小条目把 Map 撑大」的兜底，不再限制大会话。
 */
const MAX_ENTRIES = 64

/**
 * 空闲多久之后整批释放缓存。
 *
 * 实测「老数据赖在内存里」的根源是：条目只在超预算时被挤出，没有「不用了就放」
 * 的语义。日志里两条大会话常驻 1755 MB 达数小时。
 *
 * 取 30 秒的依据是突发窗口的实测长度：同一个 `ea31eafb`（36,040 事件）在
 * 11 秒内被三路请求各解一次（1854 + 6136 + 6136 ms）。30 秒足以覆盖这种
 * 短时重复，过后立刻释放。
 */
const IDLE_SWEEP_MS = 30000

/** 每个事件驻留堆的实测估值（字节）。 */
const PER_EVENT_BYTES = 4600

/** handoff 租约上限：槽数 / 存活毫秒（模块级常量，供离线断言与探针读取）。 */
export const MEMO_HANDOFF_MAX = 2
/**
 * handoff 租约 TTL（毫秒）。
 *
 * 旧实现用 `setImmediate` 在**下一个宏任务**清除租约：open('read') 返回 handle 后，
 * 宿主调用方只要跨一个 await/宏任务再 `read()`，租约必已清 → 100% miss → 走
 * readStoredLog 契约出口（删视图 + 整份重解）。改为短 TTL（50ms）后最多跨 1~2 个
 * 宏任务仍可命中；租约仍受 `MEMO_HANDOFF_MAX=2` 与 stop/open 同 id/命中即清约束，
 * 不会长期 pin 完整数组（失败/过期一律回退原 read）。
 */
export const MEMO_HANDOFF_TTL_MS = 50

/**
 * handoff 的 `read` 是否必须让位宿主原实现（取消语义透传）。
 *
 * 只认**已 aborted**：未 abort 的 signal 不阻止租约命中；已 abort 时**不消费**租约，
 * 交给宿主原 `read` 抛同款 AbortError（同时清槽，避免 abort 后仍 pin 完整数组）。
 * @param {unknown} options - `read(offset,length,options)` 的第三参。
 * @returns {boolean} true = 应直接委托原实现。
 */
export function handoffReadDelegatesOnAbort(options) {
  const signal = options !== null && typeof options === 'object' ? options.signal : undefined
  return signal !== null && signal !== undefined && signal.aborted === true
}

/**
 * 离线断言（不跑宿主、不读盘；失败 throw）。供探针调用；生产 install 不自动执行。
 * @returns {{maxSlots: number, ttlMs: number}} 通过的常量。
 */
export function runMemoBudgetSelfChecks() {
  const cases = [
    [undefined, false],
    [null, false],
    [{}, false],
    [{ signal: undefined }, false],
    [{ signal: {} }, false],
    [{ signal: { aborted: false } }, false],
    [{ signal: { aborted: true } }, true],
  ]
  for (const [input, want] of cases) {
    const got = handoffReadDelegatesOnAbort(input)
    if (got !== want) {
      throw new Error('MEMO-SELFCHECK handoff-abort input=' + String(JSON.stringify(input)) + ' want=' + String(want) + ' got=' + String(got)) //#FSP:03724
    }
  }
  if (MEMO_HANDOFF_MAX !== 2) throw new Error('MEMO-SELFCHECK handoff-max=' + String(MEMO_HANDOFF_MAX)) //#FSP:037E2
  if (!(MEMO_HANDOFF_TTL_MS > 0 && MEMO_HANDOFF_TTL_MS <= 1000)) throw new Error('MEMO-SELFCHECK handoff-ttl=' + String(MEMO_HANDOFF_TTL_MS)) //#FSP:0387A
  return { maxSlots: MEMO_HANDOFF_MAX, ttlMs: MEMO_HANDOFF_TTL_MS }
}

/**
 * 离线生命周期断言（issue #17；不跑宿主、不读盘、不写 memo；失败 throw）。
 *
 * 覆盖两件事：
 *   1. 外层（profile / windowed append guard）在本层之后装了同一方法时，stop **不拆外层**；
 *      自己那层 `requireStoredLog` / `readStoredLog` / `memoizeStoredLog` 仍按原描述符还原；
 *   2. 停用后若外层被撤、暴露出本层的残余包装，它**直通宿主实现**（`stopped` 闸门），
 *      不会继续跑 ALS/handoff/memo 逻辑。
 *
 * @returns {{outerKept: boolean, ownRestored: boolean, residualPassThrough: boolean}} 通过的结论。
 * @throws {Error} 任一条不符。
 */
export async function runMemoBudgetLifecycleSelfChecks() {
  const make = () => {
    const proto = {
      memoizeStoredLog(id, value) { return value },
      open(id) { return { id, via: 'host-open' } },
      requireStoredLog(id) { return { status: 'current', events: [], revision: 'r', id } },
      readStoredLog(path, expectedId) { return { status: 'current', events: [], revision: 'r', id: expectedId } },
    }
    const persistence = Object.create(proto)
    persistence.coldLogMemo = new Map()
    persistence.root = ''
    return { proto, persistence }
  }
  // A：外层存在 → 不拆外层；自己的 require/deep 能还原；残余 open 直通宿主。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const mb = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const memoOpen = proto.open
    const memoMemo = proto.memoizeStoredLog
    if (memoOpen === hostOpen || memoMemo === hostMemo) throw new Error('MEMO-LIFECYCLE install did not patch') //#FSP:0400B
    const outerOpen = async function outerOpen() { return { via: 'outer-open' } }
    const outerMemo = function outerMemo() { return { via: 'outer-memo' } }
    proto.open = outerOpen
    proto.memoizeStoredLog = outerMemo
    mb.stop()
    if (proto.open !== outerOpen) throw new Error('MEMO-LIFECYCLE stop removed outer open') //#FSP:04160
    if (proto.memoizeStoredLog !== outerMemo) throw new Error('MEMO-LIFECYCLE stop removed outer memoizeStoredLog') //#FSP:041D5
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE own requireStoredLog not restored') //#FSP:04258
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE own readStoredLog not restored') //#FSP:042D3
    // 模拟外层被撤、暴露本层残余包装：必须直通宿主（不跑 handoff/ALS）。
    proto.open = memoOpen
    proto.memoizeStoredLog = memoMemo
    const opened = await proto.open.call(persistence, 's1')
    if (opened === null || typeof opened !== 'object' || opened.via !== 'host-open') {
      throw new Error('MEMO-LIFECYCLE residual open did not pass through host implementation') //#FSP:0445F
    }
    const memoValue = proto.memoizeStoredLog.call(persistence, 's1', { events: [] })
    if (memoValue === null || typeof memoValue !== 'object' || !Array.isArray(memoValue.events)) {
      throw new Error('MEMO-LIFECYCLE residual memoizeStoredLog did not pass through host implementation') //#FSP:04589
    }
  }
  // B：无外层 → 自己三层全部还原。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const mb = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    mb.stop()
    if (proto.open !== hostOpen) throw new Error('MEMO-LIFECYCLE own open not restored') //#FSP:04791
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('MEMO-LIFECYCLE own memoizeStoredLog not restored') //#FSP:04803
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE own requireStoredLog not restored') //#FSP:04884
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE own readStoredLog not restored') //#FSP:048FF
  }
  // C：旧实例 stop 跳过外层后，外层被撤、暴露旧 memo 包装（PATCHED 已删）；
  // 新实例必须沿 CONTRACT_ORIGINAL 标记解包到宿主，最终 restore-to-host（issue #18）。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const mb1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const staleOpen = proto.open
    const staleMemo = proto.memoizeStoredLog
    const outerOpen = async function outerOpen() { return { via: 'outer-open' } }
    const outerMemo = function outerMemo() { return { via: 'outer-memo' } }
    proto.open = outerOpen
    proto.memoizeStoredLog = outerMemo
    mb1.stop()
    // 外层撤掉 → 旧 memo 包装被写回（stale，PATCHED 已被删）。
    proto.open = staleOpen
    proto.memoizeStoredLog = staleMemo
    const mb2 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    mb2.stop()
    if (proto.open !== hostOpen) throw new Error('MEMO-LIFECYCLE reinstall did not restore open to host') //#FSP:04DA8
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('MEMO-LIFECYCLE reinstall did not restore memoizeStoredLog to host') //#FSP:04E2B
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE reinstall did not restore requireStoredLog to host') //#FSP:04EBD
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE reinstall did not restore readStoredLog to host') //#FSP:04F49
  }
  // D/E/F（issue #19）：**新 apply → 旧 cleanup → 新 stop** 的跨模块陈旧包装场景。
  // 旧 cleanup 的 stop 会因外层身份不符而跳过；新 apply 必须沿统一语义键把
  // 别的 firstpaint 模块的旧包装一起剥到宿主，否则最终会还原到它。
  const slim = await import('./slim-memo.js')
  const profiler = await import('./profile.js')

  // D：memo-budget + slim-memo。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const s1 = slim.installSlimMemo({ persistence, diag: () => {} })
    const m2 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const s2 = slim.installSlimMemo({ persistence, diag: () => {} })
    m1.stop()
    s1.stop()
    s2.stop()
    m2.stop()
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('MEMO-LIFECYCLE cross slim: memoizeStoredLog not host') //#FSP:053CA
    if (proto.open !== hostOpen) throw new Error('MEMO-LIFECYCLE cross slim: open not host') //#FSP:05440
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE cross slim: requireStoredLog not host') //#FSP:054B9
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE cross slim: readStoredLog not host') //#FSP:05538
  }

  // E：memo-budget + profile。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const p1 = profiler.installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const m2 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const p2 = profiler.installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    m1.stop()
    p1()
    p2()
    m2.stop()
    if (proto.open !== hostOpen) throw new Error('MEMO-LIFECYCLE cross profile: open not host') //#FSP:05836
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('MEMO-LIFECYCLE cross profile: memoizeStoredLog not host') //#FSP:058AF
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE cross profile: requireStoredLog not host') //#FSP:05937
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE cross profile: readStoredLog not host') //#FSP:059B9
  }

  // F：三模块组合（memo → slim → profile）。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const s1 = slim.installSlimMemo({ persistence, diag: () => {} })
    const p1 = profiler.installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const m2 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const s2 = slim.installSlimMemo({ persistence, diag: () => {} })
    const p2 = profiler.installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    m1.stop()
    s1.stop()
    p1()
    p2()
    s2.stop()
    m2.stop()
    if (proto.open !== hostOpen) throw new Error('MEMO-LIFECYCLE three-module: open not host') //#FSP:05D79
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('MEMO-LIFECYCLE three-module: memoizeStoredLog not host') //#FSP:05DF1
    if (proto.requireStoredLog !== hostRequire) throw new Error('MEMO-LIFECYCLE three-module: requireStoredLog not host') //#FSP:05E78
    if (proto.readStoredLog !== hostDeep) throw new Error('MEMO-LIFECYCLE three-module: readStoredLog not host') //#FSP:05EF9
  }

  // G（issue #20）：正式顺序 memo→slim→profile 首次安装，运行期链必须经过 memo-budget：
  // slim/profile 不得用 unwrap 结果绕过仍活跃的 memo 包装；单独 stop slim/profile 后
  // memo 层仍生效；最后全 stop 回宿主。
  {
    const { proto, persistence } = make()
    // D1 视图需要非空 root 才会缓存（本测试只建视图，不读盘）。
    persistence.root = 'C:/fake-sessions'
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20, resolveBoundary: () => 0 })
    const memoOpen = proto.open
    const memoMemo = proto.memoizeStoredLog
    const memoRequire = proto.requireStoredLog
    const memoDeep = proto.readStoredLog
    const s1 = slim.installSlimMemo({ persistence, diag: () => {} })
    if (proto.memoizeStoredLog === memoMemo) throw new Error('MEMO-LIFECYCLE formal: slim did not wrap memo') //#FSP:0633D
    if (proto.memoizeStoredLog[SEMANTIC_ORIGINAL] !== memoMemo) throw new Error('MEMO-LIFECYCLE formal: slim bypassed active memo layer') //#FSP:063CB
    if (typeof memoMemo[Symbol.for('dsh.sessionFirstpaint.memoD1Policy')] !== 'function') throw new Error('MEMO-LIFECYCLE formal: memo D1_POLICY missing on runtime lower') //#FSP:0647C
    const memoBefore = m1.stats().stored
    const slimBefore = s1.stats().stored
    proto.memoizeStoredLog.call(persistence, 'g1', { events: [], eventState: 'frozen', revision: 'r' })
    if (m1.stats().stored !== memoBefore + 1) throw new Error('MEMO-LIFECYCLE formal: memo budget did not record via slim chain') //#FSP:065C3
    if (s1.stats().stored !== slimBefore + 1) throw new Error('MEMO-LIFECYCLE formal: slim wrapper did not run') //#FSP:06652
    const p1 = profiler.installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    if (proto.open === memoOpen) throw new Error('MEMO-LIFECYCLE formal: profile did not wrap open') //#FSP:0671D
    if (proto.open[SEMANTIC_ORIGINAL] !== memoOpen) throw new Error('MEMO-LIFECYCLE formal: profile open bypassed memo layer') //#FSP:067A2
    if (proto.requireStoredLog[SEMANTIC_ORIGINAL] !== memoRequire) throw new Error('MEMO-LIFECYCLE formal: profile require bypassed memo layer') //#FSP:0683D
    if (proto.readStoredLog[SEMANTIC_ORIGINAL] !== memoDeep) throw new Error('MEMO-LIFECYCLE formal: profile read bypassed memo layer') //#FSP:068D5
    s1.stop()
    if (proto.memoizeStoredLog !== memoMemo) throw new Error('MEMO-LIFECYCLE formal: slim stop lost active memo layer') //#FSP:06968
    const memoBefore2 = m1.stats().stored
    proto.memoizeStoredLog.call(persistence, 'g2', { events: [], eventState: 'frozen', revision: 'r' })
    if (m1.stats().stored !== memoBefore2 + 1) throw new Error('MEMO-LIFECYCLE formal: memo inactive after slim stop') //#FSP:06A81
    p1()
    if (proto.open !== memoOpen) throw new Error('MEMO-LIFECYCLE formal: profile stop lost active memo open') //#FSP:06B00
    if (proto.requireStoredLog !== memoRequire) throw new Error('MEMO-LIFECYCLE formal: profile stop lost active memo require') //#FSP:06B8A
    if (proto.readStoredLog !== memoDeep) throw new Error('MEMO-LIFECYCLE formal: profile stop lost active memo read') //#FSP:06C11
    m1.stop()
    if (proto.open !== hostOpen || proto.memoizeStoredLog !== hostMemo
      || proto.requireStoredLog !== hostRequire || proto.readStoredLog !== hostDeep) {
      throw new Error('MEMO-LIFECYCLE formal: final stop not host') //#FSP:06D1D
    }
  }

  // H（issue #21）：旧 memo/slim 已 stop 但仍压在活性层下面时，调用必须**跳过旧逻辑**：
  // 旧 slim 不得瘦身/记 stats，旧 memo 不得写 memo/账本；活性新层照常执行。
  {
    const { proto, persistence } = make()
    persistence.root = 'C:/fake-sessions'
    const hostOpen = proto.open
    const hostMemo = proto.memoizeStoredLog
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20, resolveBoundary: () => 0 })
    const s1 = slim.installSlimMemo({ persistence, diag: () => {} })
    const m2 = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20, resolveBoundary: () => 0 })
    const s2 = slim.installSlimMemo({ persistence, diag: () => {} })
    m1.stop()
    s1.stop()
    const m1Before = m1.stats().stored
    const s1Before = s1.stats().stored
    const m2Before = m2.stats().stored
    const s2Before = s2.stats().stored
    proto.memoizeStoredLog.call(persistence, 'h1', { events: [], eventState: 'frozen', revision: 'r' })
    if (s1.stats().stored !== s1Before) throw new Error('MEMO-LIFECYCLE stale slim executed after stop') //#FSP:071FC
    if (m1.stats().stored !== m1Before) throw new Error('MEMO-LIFECYCLE stale memo executed after stop') //#FSP:07272
    if (s2.stats().stored !== s2Before + 1) throw new Error('MEMO-LIFECYCLE active new slim did not run') //#FSP:072EC
    if (m2.stats().stored !== m2Before + 1) throw new Error('MEMO-LIFECYCLE active new memo did not run') //#FSP:07363
    s2.stop()
    m2.stop()
    if (proto.open !== hostOpen || proto.memoizeStoredLog !== hostMemo
      || proto.requireStoredLog !== hostRequire || proto.readStoredLog !== hostDeep) {
      throw new Error('MEMO-LIFECYCLE stale-chain cleanup not host') //#FSP:0746E
    }
  }

  // I（issue #21）：open 的 await 期间 stop → resolve 后不得 attach handoff/建 slot。
  {
    const proto = {
      memoizeStoredLog(id, value) { return value },
      open(id) { return { id, read: null } },
      requireStoredLog(id) { return { status: 'current', events: [], revision: 'r', id } },
      readStoredLog(path, expectedId) { return { status: 'current', events: [], id: expectedId } },
    }
    const persistence = Object.create(proto)
    persistence.coldLogMemo = new Map()
    persistence.root = ''
    const hostRead = function hostRead() { return { events: [] } }
    let resolveOpen
    proto.open = function openAsync(id) {
      // 在 memo open 的 ALS 上下文里同步触发 requireStoredLog，填充 capture.stored。
      void this.requireStoredLog(id)
      return new Promise((resolve) => { resolveOpen = () => resolve({ id, read: hostRead }) })
    }
    const mb = installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const pending = proto.open.call(persistence, 's1', 'read')
    await new Promise((resolve) => setTimeout(resolve, 0))
    mb.stop()
    resolveOpen()
    const handle = await pending
    if (handle.read !== hostRead) throw new Error('MEMO-LIFECYCLE open stop still attached handoff read') //#FSP:0797C
    if (mb.stats().handoffCaptured !== 0) throw new Error('MEMO-LIFECYCLE handoff captured after stop') //#FSP:079FB
    if (mb.stats().handoffActive !== 0) throw new Error('MEMO-LIFECYCLE handoff slot left active after stop') //#FSP:07A6E
  }

  // J（issue #21）：live target 成环/自指/超深时不得把 stopped 节点交给闸门；
  // 有 SEMANTIC_HOST 回退 host，否则唯一错误码 SFP-LIVE-TARGET-UNRESOLVED。
  {
    const host = function hostTarget() { return 'host' }
    const self = function stoppedSelf() {}
    self[WRAPPER_STOPPED] = true
    self[SEMANTIC_ORIGINAL] = self
    self[SEMANTIC_HOST] = host
    if (liveMemoTarget(self) !== host) throw new Error('MEMO-LIFECYCLE self-cycle did not fall back to host') //#FSP:07C74
    const a = function stoppedA() {}
    const b = function stoppedB() {}
    for (const node of [a, b]) { node[WRAPPER_STOPPED] = true; node[SEMANTIC_HOST] = host }
    a[SEMANTIC_ORIGINAL] = b
    b[SEMANTIC_ORIGINAL] = a
    if (liveMemoTarget(a) !== host) throw new Error('MEMO-LIFECYCLE two-node cycle did not fall back to host') //#FSP:07DCC
    const chain = []
    for (let index = 0; index < 70; index += 1) {
      const node = function stoppedChain() {}
      node[WRAPPER_STOPPED] = true
      node[SEMANTIC_HOST] = host
      node[SEMANTIC_ORIGINAL] = index === 0 ? host : chain[index - 1]
      chain.push(node)
    }
    if (liveMemoTarget(chain[69]) !== host) throw new Error('MEMO-LIFECYCLE deep chain did not stop at host') //#FSP:07F6C
    const dead = function stoppedDead() {}
    dead[WRAPPER_STOPPED] = true
    let deadCode
    try { liveMemoTarget(dead) } catch (error) { deadCode = error?.code }
    if (deadCode !== 'SFP-LIVE-TARGET-UNRESOLVED') throw new Error('MEMO-LIFECYCLE unresolved node did not fail closed: ' + String(deadCode)) //#FSP:08095
  }
  return { outerKept: true, ownRestored: true, residualPassThrough: true, reinstallToHost: true }
}

/**
 * 在原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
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
 * 收集原型链上每一层的「自有方法名」，用于诊断定位失败。
 * @param {object} target - 服务实例。
 * @returns {string[]} 每层一行描述。
 */
function describeChain(target) {
  const out = []
  let depth = 0
  for (let proto = Object.getPrototypeOf(target); proto !== null && depth < 8; proto = Object.getPrototypeOf(proto)) {
    const ctor = proto?.constructor?.name ?? '(anon)'
    const names = Object.getOwnPropertyNames(proto)
      .filter(name => typeof Object.getOwnPropertyDescriptor(proto, name)?.value === 'function')
      .slice(0, 40)
    out.push(`${depth}:${ctor}[${names.join(',')}]`)
    depth += 1
  }
  return out
}

/**
 * 找到可以安全定义 `memoizeStoredLog` 的宿主对象。
 *
 * 热重载后实测出现过一次 `MEMOBUDGET-SKIP`，说明静态猜测原型链不够稳。
 * 这里按四档依次尝试，并且**以 `open` 所在的原型为主锚点**——`profile.js`
 * 用同一条 `prototypeWith(persistence, 'open')` 稳定命中，说明这个锚点是可靠的：
 *
 *   1. `open` 所在原型自己拥有 `memoizeStoredLog`（正常情况）
 *   2. 从 `open` 所在原型继续向上找 `memoizeStoredLog`
 *   3. 全链搜索 `memoizeStoredLog`
 *   4. 实例自身属性（宿主可能用箭头函数字段）
 *
 * @param {object} persistence - `ctx.sessionPersistence`。
 * @returns {{ host: object, how: string } | undefined} 可定义方法的对象与命中方式。
 */
function resolveHost(persistence) {
  if (persistence === null || persistence === undefined) return undefined

  const own = (obj, name) => typeof Object.getOwnPropertyDescriptor(obj, name)?.value === 'function'

  const openProto = prototypeWith(persistence, 'open')
  if (openProto !== undefined) {
    if (own(openProto, 'memoizeStoredLog')) return { host: openProto, how: 'open-proto' }
    for (let proto = Object.getPrototypeOf(openProto); proto !== null; proto = Object.getPrototypeOf(proto)) {
      if (own(proto, 'memoizeStoredLog')) return { host: proto, how: 'open-proto-up' }
    }
  }

  const anywhere = prototypeWith(persistence, 'memoizeStoredLog')
  if (anywhere !== undefined) return { host: anywhere, how: 'chain' }

  if (own(persistence, 'memoizeStoredLog')) return { host: persistence, how: 'own' }

  return undefined
}

/**
 * 瘦身事件的每事件字节数。
 *
 * 由 `lib/slim-memo.js` 标记为 `slim: true` 的条目按这个估算。
 * 实测 63.6 MB / 73,186 条会话：全量 196 MB → 瘦身 13.6 MB，
 * 每条平均约 190 字节（vs 全量 2,670 字节）。
 */
const SLIM_PER_EVENT_BYTES = 200

/** D1：前缀稀疏读的事件 LRU（条数；不是块缓存）。 */
const PREFIX_LRU_EVENTS = 64
/** D1：强制保留完整数组的可失败证据开关。 */
const FORCE_FULL_MEMO = process.env.SFP_D1_FORCE_FULL === '1'

/**
 * 闲置淘汰时保留多大的条目。
 *
 * 大于等于这个估算体积的条目在 `sweepIdle()` 里**不清**。
 *
 * 依据：瘦身后 13.6 MB 的会话重解码要 5.4 秒；而小会话重解码只要几百毫秒。
 * 用户打开大会话看一会儿（31 秒内没开新的）就把缓存整批清掉，切回去又要
 * 5.4 秒——这个代价远大于省下的内存。
 *
 * 取 8 MB：实测大会话瘦身后多在 13–27 MB，小会话多在 1–8 MB。
 */
const KEEP_ON_IDLE_BYTES = 8 * 1024 * 1024

/**
 * 估算一条缓存条目的驻留堆。
 *
 * 必须区分瘦身条目：`slim-memo` 会把 `stored.events` 换成只保留 fold 语义的
 * 版本（体积约 7%）。若仍按 {@link PER_EVENT_BYTES}（4600）估算，
 * 一个大会话会被记成 321 MB 而实际只有 13.6 MB，预算提前打满、
 * 把还能用的小会话挤出去。
 *
 * @param {object} stored - 宿主的已解码对象。
 * @returns {number} 估算字节数。
 */
function estimateBytes(stored) {
  const events = stored?.events
  // D1：视图条目先按 8B/条引用计；tail 数组在首次 tail 读时由闭包永久持有 →
  // #4-① 由 adoptTailBytes 按 (length-boundary)*PER_EVENT_BYTES **增量补记**，不再失明。
  if (isLazyEventsView(events)) {
    const viewLength = typeof events.length === 'number' ? events.length : 0
    return viewLength * 8
  }
  const count = Array.isArray(events) ? events.length : 0
  const perEvent = stored?.slim === true ? SLIM_PER_EVENT_BYTES : PER_EVENT_BYTES
  return count * perEvent
}

/**
 * 安装解码缓存扩容。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.budgetBytes - 缓存字节预算。
 * @param {number | undefined} options.heapHighWaterBytes - 堆压力高水位（兜底阀；
 *   超过就把缓存砍到半预算）。不传用 {@link DEFAULT_HEAP_HIGH_WATER_BYTES}。
 * @returns {{ stop: Function, stats: Function }} 卸载与统计接口。
 */
export function installMemoBudget({
  persistence,
  diag,
  budgetBytes,
  heapHighWaterBytes,
  resolveBoundary,
}) {
  const resolved = resolveHost(persistence)
  if (resolved === undefined) {
    // 定位失败时把整条原型链打出来，下次不用再猜。
    const chain = persistence === null || persistence === undefined
      ? 'none'
      : describeChain(persistence).join(' | ')
    diag(`MEMOBUDGET-SKIP memoizeStoredLog-not-found chain=${chain}`) //#FSP:09896
    return { stop() {}, stats() { return {} } }
  }
  const proto = resolved.host

  // 热重载时先摘掉上一次实例装的包装，否则会形成 proto → 新包装 → 旧包装 → 原实现
  // 的链条：旧实例的账本被冻结在那一刻，`usedBytes` 永远偏小，预算逐渐失效。
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  // 运行期下层（可能含其他活跃 firstpaint 包装，必须调用它保住组合链）与
  // 语义宿主（只用于标记/确认陈旧层跳过）。
  const currentMemo = proto.memoizeStoredLog
  const runtimeOriginal = liveMemoTarget(currentMemo)
  const hostOriginal = unwrapMemoOriginal(currentMemo)
  /** 宿主原属性描述符（停用时原样恢复；宿主若不可配置，保持不变）。 */
  const originalMemoDesc = Object.getOwnPropertyDescriptor(proto, 'memoizeStoredLog')
  /** 生命周期闸门：stop 之后残留的包装一律直通宿主实现（不乱序卸载时也不改变行为）。 */
  let stopped = false
  /** stop 时发现方法已被更外层包装（不是自己那层）→ 跳过、不拆外层的次数。 */
  let stopSkippedOuter = 0
  /** 最近一次 stop 的还原/跳过条数（诊断；幂等重复 stop 不覆盖）。 */
  let stopRestored = 0
  let stopSkipped = 0
  const budget = typeof budgetBytes === 'number' && budgetBytes > 0
    ? budgetBytes
    : DEFAULT_BUDGET_BYTES
  const highWater = typeof heapHighWaterBytes === 'number' && heapHighWaterBytes > 0
    ? heapHighWaterBytes
    : DEFAULT_HEAP_HIGH_WATER_BYTES

  /**
   * 账本桶（B4）：**每份宿主 `coldLogMemo`（= 每个 persistence 实例）一份**。
   *
   * 早先 `sizes` / `usedBytes` / `currentId` 是安装闭包级的**单份**账本，而被补丁
   * 的是**共享原型**：同进程里两个 persistence 实例（不同 root、甚至同 id）会互相
   * 对账、互相扣字节，`usedBytes` 失真 → `evictTo` 按错误账目挤掉有效缓存；
   * `currentId` 只有一个槽，两个实例并发写时「不淘汰刚插入那条」的守卫也会失效。
   *
   * 现在按**宿主 Map 对象本身**分桶（比按 persistence 实例更准：账本天生属于那份 Map，
   * 宿主整份换 Map 时旧账本自然作废，不会串账）。
   *
   * @type {WeakMap<object, {sizes: Map<unknown, number>, usedBytes: number, currentId: unknown, lastWriteAt: number}>}
   */
  let ledgers = new WeakMap()
  /** 非对象 key（异常形态）的兜底账本。 */
  let fallbackLedger
  let evicted = 0
  let stored = 0
  let misses = 0
  let idleSweeps = 0
  /** 红线 1 计数：入缓存值里 `events` 是宿主自有完整数组的次数（每个值 +1）。 */
  let memoFullArrays = 0
  /** 红线 1 计数：入缓存值里 `events` 已是惰性视图（`lib/seq-view.js`）的次数。 */
  let memoViews = 0
  /** D1：视图条目数（主路径）。 */
  let memoViewEntries = 0
  /** D1：取不到 boundary 而放弃缓存的次数（fail-open）。 */
  let memoNoBoundary = 0
  /** D1：前缀稀疏单点读次数。 */
  let sparseSeqReads = 0
  /** D1：surface 之后 tail 区间读次数。 */
  let tailRangeReads = 0
  /** #4-①：tail 首次物化时**增量补记**入 ledger 的字节数。 */
  let memoTailAdoptedBytes = 0
  /** #4-②：tail/sparse 读不匹配时，**先淘汰 memo 条目**再抛错的次数。 */
  let memoTailDropped = 0
  /** D1：契约出口丢弃视图、让宿主完整解码的次数（瞬时数组，不驻留）。 */
  let contractFullDecodes = 0
  /** D：契约出口因事件是惰性视图而按“丢弃视图 + 完整解码”处理的次数（含 pre-drop 与 post-result）。 */
  let viewContractDrops = 0
  /** handoff：挂到 handle 的次数 / 首次 read 消费次数 / 未消费被清（ttl/stop/槽满/abort）。 */
  let handoffCaptured = 0
  let handoffHits = 0
  let handoffClearedUnused = 0
  /** handoff：TTL 到期未消费 / 因 signal.aborted 清槽的次数。 */
  let handoffTtlExpired = 0
  let handoffAborted = 0
  /** D1：无块缓存，恒 0（代码里不存在块缓存，此计数供真机核对）。 */
  let blockCacheEvictions = 0

  /** D1：视图数据源根目录（宿主 persistence 的 sessions root）。 */
  const viewSessionsRoot = typeof persistence?.root === 'string' && persistence.root !== ''
    ? persistence.root
    : undefined
  /** D1：按需创建的区间读取器（帧索引是元数据，受 range-reader 全局预算约束）。 */
  let viewRangeReader
  function rangeReaderForViews() {
    viewRangeReader ??= createRangeReader({
      sessionsRoot: viewSessionsRoot,
      maxCachedIndexes: 2,
      diag: (line) => { try { diag(line) } catch { /* 诊断失败不影响视图 */ } }, //#FSP:0ABB2
    })
    return viewRangeReader
  }

  /** D1：取 boundary（只读注入；非法/缺失 → undefined，调用方不缓存）。 */
  function boundaryOf(id, length) {
    if (typeof resolveBoundary !== 'function') return undefined
    try {
      const value = resolveBoundary(id)
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > length) return undefined
      return value
    } catch { return undefined }
  }

  /**
   * D1：边界感知惰性视图（tail 一次区间读 + 前缀稀疏单点读，前缀 LRU 64 条）。
   *
   * 禁止块读/顺序扫前缀；任一读失败抛唯一码（fail-closed）。
   * 返回的视图只持有 `length` 与回调；tail 数组在**首次** tail 读后才由闭包持有，
   * 长度 = `total - boundary`（有界，surface 之后的真身），不复制、不驻留第二份。
   * @param {string} id - 会话 id。
   * @param {number} length - 总事件数。
   * @param {number} boundary - surface 起点。
   * @param {Map | undefined} memo - 宿主 coldLogMemo（#4：tail 补记/失配淘汰用）。
   * @returns {object} 视图。
   */
  function makeBoundaryView(id, length, boundary, memo) {
    const reader = rangeReaderForViews()
    const prefixLru = new Map()
    let tail
    return makeLazyEventsView({
      length,
      label: `memo:${id}`,
      get: (index) => {
        if (!Number.isSafeInteger(index) || index < 0 || index >= length) return undefined
        if (index >= boundary) {
          if (tail === undefined) {
            tail = reader({ id }, boundary, length)
            if (!Array.isArray(tail) || tail.length !== length - boundary) {
              // #4-②：先淘汰 memo 条目（下一次可重解）再抛显式错误；不返回 undefined。
              dropMemoOnReadMiss(memo, id, 'tail')
              throw new Error(`MEMO-TAIL-MISS id=${id} got=${Array.isArray(tail) ? tail.length : 'none'} want=${length - boundary}`) //#FSP:0B341
            }
            tailRangeReads += 1
            // #4-①：首次物化永久持有 length-boundary 条完整事件 → 增量补记账本。
            adoptTailBytes(memo, id, boundary, length)
          }
          return tail[index - boundary]
        }
        const cached = prefixLru.get(index)
        if (cached !== undefined) { prefixLru.delete(index); prefixLru.set(index, cached); return cached }
        const one = reader({ id }, index, index + 1)
        if (!Array.isArray(one) || one.length !== 1) {
          // #4-②：同 tail 失配——先淘汰 memo 条目再抛（下一次调用重新解码）。
          dropMemoOnReadMiss(memo, id, 'sparse')
          throw new Error(`MEMO-SPARSE-MISS id=${id} seq=${index} got=${Array.isArray(one) ? one.length : 'none'}`) //#FSP:0B67C
        }
        sparseSeqReads += 1
        prefixLru.set(index, one[0])
        while (prefixLru.size > PREFIX_LRU_EVENTS) prefixLru.delete(prefixLru.keys().next().value)
        return one[0]
      },
    })
  }

  /** D1：宿主交来的完整数组 → 边界视图条目；缺 root/boundary → 不缓存（undefined）。 */
  function toColdLogMemoValue(id, value, memo) {
    if (value === null || typeof value !== 'object') return value
    const events = value.events
    if (isLazyEventsView(events)) { memoViews += 1; memoViewEntries += 1; return value }
    if (!Array.isArray(events)) return value
    if (FORCE_FULL_MEMO) { memoFullArrays += 1; return value }
    if (viewSessionsRoot === undefined) { memoNoBoundary += 1; return undefined }
    const boundary = boundaryOf(id, events.length)
    if (boundary === undefined) { memoNoBoundary += 1; return undefined }
    const entry = { ...value, events: makeBoundaryView(id, events.length, boundary, memo) }
    memoViews += 1
    memoViewEntries += 1
    return entry
  }

  /**
   * 取（或建）账本。
   * @param {unknown} key - 账本归属：优先传宿主的 `coldLogMemo`（Map 实例）。
   * @returns {{sizes: Map<unknown, number>, usedBytes: number, currentId: unknown, lastWriteAt: number}} 该归属的账本。
   */
  function ledgerFor(key) {
    if (key === null || typeof key !== 'object') {
      if (fallbackLedger === undefined) {
        fallbackLedger = { sizes: new Map(), usedBytes: 0, currentId: undefined, lastWriteAt: 0 }
      }
      return fallbackLedger
    }
    let ledger = ledgers.get(key)
    if (ledger === undefined) {
      ledger = { sizes: new Map(), usedBytes: 0, currentId: undefined, lastWriteAt: 0 }
      ledgers.set(key, ledger)
    }
    return ledger
  }
  /** 堆压力泄压的触发次数与累计回收量（诊断口径）。 */
  let pressureHits = 0
  let pressureReclaimedBytes = 0
  /** 最近一次泄压时间；0 表示从未泄压。 */
  let lastPressureAt = 0

  /**
   * 接管宿主里**已经存在**的 memo 条目。
   *
   * 热重载不会清空宿主的 `coldLogMemo`，但新装的实例账本是空的：那些条目的
   * 字节数没人记，`usedBytes` 就恒为偏小，预算永远管不到它们——实测重载后
   * 宿主里还留着约 1.3 GB 上一次实例的解码结果，而且不会再被淘汰。
   *
   * 所以安装时先盘点一次，再立刻按当前预算收缩。
   *
   * @param {object} owner - 持有 `coldLogMemo` 的宿主对象。
   */
  function adoptExisting(owner) {
    try {
      const memo = owner?.coldLogMemo
      if (!(memo instanceof Map) || memo.size === 0) return
      const ledger = ledgerFor(memo)
      let adopted = 0
      for (const [id, value] of memo) {
        const converted = toColdLogMemoValue(id, value, memo)
        if (converted === undefined) { memo.delete(id); continue }
        if (converted !== value) memo.set(id, converted)
        const size = estimateBytes(converted)
        ledger.sizes.set(id, size)
        ledger.usedBytes += size
        adopted += 1
      }
      const before = ledger.usedBytes
      const evictedBefore = evicted
      ledger.currentId = undefined
      evictTo(memo, budget)
      diag( //#FSP:0C39E
        `MEMOBUDGET-ADOPT entries=${adopted} used=${(before / 1048576).toFixed(0)}MB`
        + ` evicted=${evicted - evictedBefore} after=${(ledger.usedBytes / 1048576).toFixed(0)}MB`,
      )
    } catch {
      // 盘点失败时按空账本运行，不影响正确性。
    }
  }

  /**
   * 从队首按 LRU 淘汰，直到满足目标预算。
   * @param {Map} memo - 宿主的 coldLogMemo。
   * @param {number} target - 目标预算（字节）。
   */
  function evictTo(memo, target) {
    const ledger = ledgerFor(memo)
    while (ledger.usedBytes > target && memo.size > 1) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      // 跳过刚插入的那一条（它在队尾，正常情况下不会被选到）。
      if (oldest === ledger.currentId) break
      const size = ledger.sizes.get(oldest) ?? 0
      memo.delete(oldest)
      ledger.sizes.delete(oldest)
      ledger.usedBytes -= size
      evicted += 1
    }
  }

  /**
   * 按「条数上限」把队首淘汰到不超过 `maxEntries` 条。
   *
   * 与 {@link evictTo} 的区别：这里不看字节，只看条数，且**允许淘汰到 0 条**。
   * 用于给突发期封顶——连续打开几个大会话时，最多只驻留 {@link MAX_ENTRIES} 份。
   *
   * @param {Map} memo - 宿主的 coldLogMemo。
   */
  function evictToCount(memo) {
    const ledger = ledgerFor(memo)
    while (memo.size > MAX_ENTRIES) {
      const oldest = memo.keys().next().value
      if (oldest === undefined) break
      const size = ledger.sizes.get(oldest) ?? 0
      memo.delete(oldest)
      ledger.sizes.delete(oldest)
      ledger.usedBytes -= size
      evicted += 1
    }
  }

  /**
   * 堆压力兜底阀：堆超过高水位就把缓存主动砍到半预算。
   *
   * ## 为什么它和 `heapGuardMb` 是**两级不同性质**的手段，且允许水位更高
   *
   * 不要在 code review 里再判一次「高水位 3000 > heapGuardMb 2800，所以这级永远不会先触发，
   * 是死代码」——**这是把 GC 当成了回收**：
   *
   *   - `heapGuardMb`（默认 2800 MB，`lib/heap-guard.js`）触发的是
   *     `HeapProfiler.collectGarbage`，即一次 mark-compact。它只能收回**垃圾**；
   *     当堆里那 500~900 MB 是 `coldLogMemo` **仍持有引用**的解码结果时，
   *     它们全都可达，GC 一个字节也收不掉（实测：`HEAPGUARD gc before=2804MB
   *     after=2767MB reclaimed=37MB`，那是活跃会话对象被回收的部分，缓存纹丝不动）。
   *   - 本兜底阀触发的是 `evictTo(memo, budget/2)`，即**主动放弃缓存引用**。
   *     引用一断，那些对象立刻变成垃圾，下一次 GC（顺序的或下一次 heap-guard）就能收。
   *
   * 所以「先便宜的（顺序 GC，不改行为）→ 还不行再贵的（主动驱逐，牺牲命中率）」
   * 才是正确的叠加方式；兜底阀的水位**高于** GC 水位是设计，不是笔误。
   * 反过来说，如果把它压到 2800 以下，就变成了「堆一紧张就牺牲缓存」——
   * 那正是 2026-12-04 之前的表现：反复 MISS、重复解码、堆反而被瞬时对象推得更高。
   *
   * ## 关于那次「泄压是纯负收益」的实测（2026-12-04）
   *
   * 当时的日志是 `MEMOBUDGET-PRESSURE heap=3122MB used=10MB after=10MB`：
   * `used=10MB` 说明缓存几乎空着，`evictTo` 又有「至少留 1 条」的守卫，
   * 砍到半预算当然一个字节都省不出来。**那不是机制无效，是场景退化**——
   * 缓存离 `budgetBytes`（本机 500 MB）很远时，这条路径本来就不该有收益。
   * 现在补上 `reclaimed=` 字段：`reclaimed=0MB` 与 `reclaimed=250MB` 一眼可辨，
   * 不会再被当成「机制没用」。
   *
   * @param {Map} memo - 宿主的 coldLogMemo。
   */
  function relievePressure(memo) {
    // 先判冷却：省掉热路径上不必要的 memoryUsage()，也避免临界点抖动。
    const now = Date.now()
    if (lastPressureAt !== 0 && now - lastPressureAt < PRESSURE_COOLDOWN_MS) return
    const heapUsed = process.memoryUsage().heapUsed
    if (heapUsed <= highWater) return
    lastPressureAt = now
    const ledger = ledgerFor(memo)
    const before = ledger.usedBytes
    evictTo(memo, Math.floor(budget / 2))
    const after = ledger.usedBytes
    const reclaimed = before - after
    pressureHits += 1
    pressureReclaimedBytes += reclaimed
    diag( //#FSP:0D536
      `MEMOBUDGET-PRESSURE heap=${(heapUsed / 1048576).toFixed(0)}MB`
      + ` used=${(before / 1048576).toFixed(0)}MB`
      + ` after=${(after / 1048576).toFixed(0)}MB`
      + ` reclaimed=${(reclaimed / 1048576).toFixed(0)}MB`
      + ` highWater=${(highWater / 1048576).toFixed(0)}MB`
      + ` entries=${memo.size} hits=${pressureHits}`,
    )
  }

  /**
   * 与宿主的 `coldLogMemo` 被动对账。
   *
   * 宿主的写盘路径（`persistBatch` / `persistHeader` / `truncateTornTail`）以及它
   * 自己的条数封顶，都会**直接** `coldLogMemo.delete(id)`，不经过
   * `memoizeStoredLog`。那些条目在 `sizes` / `usedBytes` 里留下僵尸账目：账本虚高
   * 会让 {@link evictTo} 误以为超预算而挤掉有效缓存，`stats()` 也会报大。
   * 所以这里按「宿主里还在不在」清账，扣回字节数。
   *
   * 只读观察：不包装、不替换、不改动宿主的 Map 实例或它的方法。
   *
   * @param {Map | undefined} memo - 宿主的 `coldLogMemo`。
   */
  function reconcile(memo) {
    if (!(memo instanceof Map)) return
    const ledger = ledgerFor(memo)
    for (const [id, size] of ledger.sizes) {
      if (memo.has(id)) continue
      ledger.sizes.delete(id)
      ledger.usedBytes -= size
    }
    if (ledger.usedBytes < 0) ledger.usedBytes = 0
  }

  // 供 fast-load 等**外部消费者**删除条目并同步账本：不暴露账本内部结构。
  try {
    Object.defineProperty(persistence, MEMO_DROP_ENTRY, {
      value: (id) => {
        const memo = persistence?.coldLogMemo
        if (!(memo instanceof Map) || typeof id !== 'string') return false
        const had = memo.has(id)
        if (had) memo.delete(id)
        reconcile(memo)
        return had
      },
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch { /* 冻结/只读 persistence：helper 退化为直接删 Map */ }

  /**
   * #4-①：tail 首次物化时**增量补记**账本（此前只按 viewLength*8 计 → 驱逐对 tail 失明）。
   * 只在该 id 仍在 memo 里时记；已被淘汰的僵尸视图不再虚增账本。
   * @param {Map} memo - 宿主 coldLogMemo。
   * @param {string} id - 会话 id。
   * @param {number} boundary - surface 起点。
   * @param {number} length - 总事件数。
   * @returns {void}
   */
  function adoptTailBytes(memo, id, boundary, length) {
    if (!(memo instanceof Map) || memo.has(id) !== true) return
    const count = Math.max(0, length - boundary)
    if (count === 0) return
    const delta = count * PER_EVENT_BYTES
    const ledger = ledgerFor(memo)
    ledger.sizes.set(id, (ledger.sizes.get(id) ?? 0) + delta)
    ledger.usedBytes += delta
    memoTailAdoptedBytes += delta
  }

  /**
   * #4-②：tail/sparse 读与盘上不符时，**先淘汰该 memo 条目**再抛错。
   * 选「淘汰后抛出」而非「返回 undefined」：undefined 在惰性 get 里等于静默丢事件、
   * 且不会触发重解；淘汰条目 + 保持显式错误，下一次调用可重新解码、错误可归因。
   * @param {Map} memo - 宿主 coldLogMemo。
   * @param {string} id - 会话 id。
   * @param {string} reason - tail / sparse。
   * @returns {void}
   */
  function dropMemoOnReadMiss(memo, id, reason) {
    if (!(memo instanceof Map)) return
    const ledger = ledgerFor(memo)
    const size = ledger.sizes.get(id)
    if (size !== undefined) {
      ledger.sizes.delete(id)
      ledger.usedBytes -= size
      if (ledger.usedBytes < 0) ledger.usedBytes = 0
    }
    const removed = memo.delete(id)
    memoTailDropped += 1
    if (memoTailDropped === 1 || memoTailDropped % 10 === 0) {
      diag('MEMO-TAIL-DROPPED reason=' + reason + ' id=' + id + ' dropped=' + memoTailDropped + ' removed=' + (removed ? 1 : 0) + ' at=lib/memo-budget.js:dropMemoOnReadMiss') //#FSP:0E3B2
    }
  }

  /**
   * 替换宿主的 memoizeStoredLog：同样的 Map 语义，换成「字节预算 + 条数上限 + 空闲过期」。
   *
   * ## 为什么是这三条一起
   *
   * 2026-12-02 两次 OOM 与后续实测把三种单一策略都证伪了：
   *
   *   - **只按字节预算**：`evictTo` 有「至少留 1 条」的守卫，两条 300MB 级大会话
   *     就把 `used` 顶到 1755MB，预算 500MB 形同虚设。
   *   - **按事件数硬拒**（上一版）：超过 2 万事件不入缓存。结果是同一个
   *     `ea31eafb`（36,040 事件）在 11 秒内被三路请求各解一次
   *     （1854 + 6136 + 6136 ms，每次 +100~140MB 堆），
   *     峰值反而比缓存时更高（3042MB vs 2616MB），还额外触发 8 次强 GC。
   *     ——缓存本来就是用来吸收这种短时重复的，硬拒等于自断。
   *
   * 所以改成：**照常缓存**（吸收突发重复），但用「条数上限」给突发封顶，
   * 用「空闲过期」保证不再使用时自动释放。ids 按最近使用排序由宿主维护：
   * 命中时它会 `coldLogMemo.delete(id); set(id, value)`，队尾即最近使用。
   *
   * @param {string} id - 会话 id。
   * @param {object} value - 宿主的已解码对象。
   */
  function memoizeStoredLog(id, value) {
    // 生命周期：stop 之后残留的这一层只做直通（不再写 memo / 触发 adopt 逻辑）。
    if (stopped) return liveMemoTarget(runtimeOriginal).call(this, id, value)
    // ## D1（裁决 A）：memo **不得**持完整事件数组。
    //
    // 入缓存前换成「surface 后 tail 区间读 + surface 前稀疏单点读」的视图；
    // 缺 root/boundary → **不缓存该条目**（memoNoBoundary），绝不退回完整数组。
    // D1（裁决 A）：入缓存前换视图；缺 root/boundary → 不缓存（绝不存完整数组）。
    const memo = this.coldLogMemo
    if (!(memo instanceof Map)) {
      // 宿主内部结构变了：退回原实现，宁可少缓存也不要写坏。
      return runtimeOriginal.call(this, id, value)
    }
    // #4：视图创建时带上 memo —— tail 首次物化要增量补记账本、失配要能淘汰条目。
    const memoValue = toColdLogMemoValue(id, value, memo)
    if (memoValue === undefined) return
    // 宿主可能刚在自己的写盘路径里直接删过条目，先对账再记账。
    reconcile(memo)
    const ledger = ledgerFor(memo)
    const size = estimateBytes(memoValue)
    const eventCount = typeof memoValue?.events?.length === 'number' ? memoValue.events.length : 0

    const previous = ledger.sizes.get(id)
    if (previous !== undefined) ledger.usedBytes -= previous
    memo.delete(id)
    memo.set(id, memoValue)
    ledger.sizes.set(id, size)
    ledger.usedBytes += size
    stored += 1
    // 观测：memoizeStoredLog 只在「宿主解完一份日志」时被调用，
    // 所以每一次写入就等价于一次 memo 未命中。用它来判断那条 3.4 s 的
    // PROFILE-READ 到底是命中了 memo、还是又把整份日志解了一遍。
    misses += 1
    if (size >= 1048576) {
      diag( //#FSP:0F0C0
        `MEMO-MISS ${id} size=${(size / 1048576).toFixed(1)}MB events=${eventCount}`
        + ` misses=${misses} entries=${memo.size} used=${(ledger.usedBytes / 1048576).toFixed(0)}MB`
        + ` by=${callerOf()}`,
      )
    }
    ledger.currentId = id
    ledger.lastWriteAt = Date.now()

    // 先按条数封顶（突发期用），再按字节预算收缩，最后才跑兜底阀。
    //
    // 兜底阀（{@link relievePressure}）放最后：它要判堆、要写 diag，而且**只在
    // 前两步都收不住时才有意义**——缓存还没到预算就被砍是白牺牲命中率。
    //
    // 历史上这里曾经是 `if (heapUsed > 2600MB) evictTo(memo, budget/2)`，2026-12-04
    // 因为「每次都回收 0 MB」被删除；那次日志里 `used=10MB`，是缓存几乎空着的
    // 退化场景，不能用来判机制无效。现在补了 `reclaimed=` 字段，收益多少一眼可见，
    // 并加了 {@link PRESSURE_COOLDOWN_MS} 防抖动。
    evictToCount(memo)
    evictTo(memo, budget)
    relievePressure(memo)
  }

  // M3：把 D1 策略标在包装函数上，供 slim-memo（后装、外层）判断“瘦身会不会被 D1 丢弃”。
  // d1=true 且非 forceFull 时，slim-memo 的整份瘦身/冻结是纯浪费（D1 视图不用该数组；
  // 无 boundary 时 D1 直接拒绝缓存），必须跳过。
  const D1_POLICY = Symbol.for('dsh.sessionFirstpaint.memoD1Policy')
  memoizeStoredLog[D1_POLICY] = () => ({ d1: true, forceFull: FORCE_FULL_MEMO, view: viewSessionsRoot !== undefined })

  /**
   * 空闲过期：连续 {@link IDLE_SWEEP_MS} 毫秒没有被写入/命中，就释放缓存。
   *
   * ## 判据
   *
   * 用「距上次写入的时间」而不是逐条时间戳。原因是宿主命中时会自己
   * `delete + set` 把条目移到队尾，**不经过 `memoizeStoredLog`**，逐条时间戳
   * 无法反映真实命中时刻；而「最近有没有人在写」这个信号是可靠的：
   * 只要有人在开/切会话，`memoizeStoredLog` 就会被调用。
   *
   * ## 为什么只清小条目（2026-12-06 修正）
   *
   * 早先这里**无条件 `memo.clear()`**。与 `lib/slim-memo.js` 配合后暴露了危害：
   * 一个 63.6 MB 会话瘦身后只有 13.6 MB，但重解码要 **5.4 秒**。
   * 用户打开它、看了一会儿（31 秒内没再开新会话），缓存就被整批清掉，
   * 切回去又要 5.4 秒。线上实测 `MEMOBUDGET-IDLE-SWEEP idle=31s entries=1
   * used=11MB after=0MB` 紧接着就是一次 5,449 ms 的 `PROFILE-OPEN`。
   *
   * 闲置淘汰的初衷是「别让老数据赖在内存里不走」，不是「把用户正在用的
   * 大会话也扔掉」。所以现在按 `KEEP_ON_IDLE_BYTES` 分界：
   *
   *   - 小于该阈值的条目照旧清掉（重解码便宜，清了省内存）
   *   - 大于该阈值的保留（重解码昂贵，留着更划算）
   *
   * 大条目仍受**预算淘汰**约束（超 `budget` 时按 LRU 挤掉最旧的），
   * 所以不会无限驻留。
   */
  function sweepIdle() {
    try {
      // 宿主当前实例的 coldLogMemo（persistence 是本函数外层参数）。
      const memo = persistence?.coldLogMemo
      if (!(memo instanceof Map)) return
      const ledger = ledgerFor(memo)
      if (ledger.lastWriteAt === 0) return
      const idle = Date.now() - ledger.lastWriteAt
      if (idle < IDLE_SWEEP_MS) return
      // 先对账再判空：宿主直接删光了 memo 时账本仍虚高，早退会让残留账目永远不归零。
      reconcile(memo)
      if (memo.size === 0) {
        ledger.lastWriteAt = 0
        return
      }
      const before = ledger.usedBytes
      const entriesBefore = memo.size
      let released = 0
      let kept = 0
      // 红线 1（2026-12-14）：**不新建账本数组**。早先这里是
      // `for (const [id, row] of [...ledger.sizes.entries()])` —— 每次清扫都
      // 把整张账本展开成一份 `[id, bytes][]`（条目数随时间增长，属于「非必要分配」）。
      // 就地删会改变正在被 `for...of` 消费的 Map 的迭代顺序，所以分两步：
      // 第一遍只**收集要删的 id**（数组长度 = 被释放的条目数，且只装 id 字符串），
      // 第二遍逐个删。仍然不触碰事件数组（账本里只有字节数）。
      const expired = []
      for (const [id, row] of ledger.sizes) {
        if (row >= KEEP_ON_IDLE_BYTES) { kept += 1; continue }
        if (memo.get(id) !== undefined) expired.push(id)
        // memo 里已没有的条目：账本里也该删，但不计入 released（与旧口径一致）。
        ledger.sizes.delete(id)
        ledger.usedBytes -= row
      }
      for (const id of expired) {
        memo.delete(id)
        released += 1
      }
      ledger.lastWriteAt = 0
      idleSweeps += 1
      // 只在大条目也清掉时才沿用旧的 after=0MB 表述
      const after = kept === 0 ? 0 : ledger.usedBytes
      diag( //#FSP:10461
        `MEMOBUDGET-IDLE-SWEEP idle=${Math.round(idle / 1000)}s`
        + ` entries=${entriesBefore} used=${(before / 1048576).toFixed(0)}MB`
        + ` released=${released} keptBig=${kept}`
        + ` after=${(after / 1048576).toFixed(0)}MB`,
      )
    } catch {
      // 清理想失败不影响正确性，下一轮再试。
    }
  }

  // issue #18：包装挂上语义 original 标记，下一次安装沿它剥到宿主（而不是陈旧包装）。
  memoizeStoredLog[CONTRACT_ORIGINAL] = runtimeOriginal
  memoizeStoredLog[SEMANTIC_ORIGINAL] = runtimeOriginal
  memoizeStoredLog[SEMANTIC_HOST] = hostOriginal
  memoizeStoredLog[WRAPPER_STOPPED] = false
  Object.defineProperty(proto, 'memoizeStoredLog', {
    value: memoizeStoredLog,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  // ## D1 契约出口（requireStoredLog / readStoredLog）+ open→read 瞬时 handoff
  //
  // 1) 契约出口：命中 memo 视图 → 删条目 + reconcile + 计数，再委托原实现完整解码一次。
  //    `readStoredLog(path, expectedId, signal)` 的 id 在 **args[1]**。
  // 2) handoff：open('read') 期间用 AsyncLocalStorage 精准捕获**本次** requireStoredLog 返回的
  //    `stored`（完整数组），只挂到本 handle 的**首次 read**；消费即清，不写 memo、不复制数组。
  // `CONTRACT_ORIGINAL` 已上移到模块级（安装端沿它解包到宿主，issue #18）。
  const contractPatches = []
  const HANDOFF_CAPTURE = new AsyncLocalStorage()
  /** @type {Set<object>} 最多 2 槽（跨 id）；防未消费的完整数组长期驻留。 */
  const handoffSlots = new Set()
  const HANDOFF_MAX = MEMO_HANDOFF_MAX
  function clearHandoff(slot, reason) {
    if (slot === undefined || slot === null || slot.cleared === true) return
    slot.cleared = true
    if (slot.timer !== undefined) {
      if (typeof clearTimeout === 'function') clearTimeout(slot.timer)
      else if (typeof clearImmediate === 'function') clearImmediate(slot.timer)
    }
    if (slot.used !== true) handoffClearedUnused += 1
    if (reason === 'ttl') handoffTtlExpired += 1
    else if (reason === 'aborted') handoffAborted += 1
    slot.events = null
    handoffSlots.delete(slot)
    if (reason === 'evict' || reason === 'ttl' || reason === 'stop') { /* 计数已含，无需日志 */ }
  }
  function clearHandoffById(id) {
    for (const slot of handoffSlots) if (slot.id === id) clearHandoff(slot, 'next-call')
  }
  /** 把一个已解码的 stored 只读引用挂到 handle 的首次 read 上（不复制、不写 memo）。 */
  function attachHandoff(handle, stored) {
    if (handle === null || typeof handle !== 'object' || typeof handle.read !== 'function') return
    const events = stored?.events
    if (!Array.isArray(events)) return
    const state = handle.state
    if (state !== undefined && state !== null && state.primed !== undefined) return // 不破坏 prepared/primed
    const slot = { id: handle.id, events, eventState: stored.eventState, used: false, cleared: false, timer: undefined }
    handoffSlots.add(slot)
    while (handoffSlots.size > HANDOFF_MAX) {
      const oldest = handoffSlots.values().next().value
      clearHandoff(oldest, 'evict')
    }
    // TTL 租约（不是 setImmediate）：跨 1~2 个宏任务仍可命中；TTL 内未消费即清。
    slot.timer = setTimeout(() => { clearHandoff(slot, 'ttl') }, MEMO_HANDOFF_TTL_MS)
    if (typeof slot.timer?.unref === 'function') slot.timer.unref()
    const originalRead = handle.read
    const wrappedRead = async function read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
      if (slot.used === true || slot.cleared === true || !Array.isArray(slot.events)) {
        return originalRead.call(this, offset, length, options)
      }
      // ## 取消语义透传：已 aborted 的 signal **不消费**租约（不返回盘点数据），
      // 清槽后交给宿主原实现抛同款 AbortError；其它情况（无 signal/未 abort）照常命中。
      if (handoffReadDelegatesOnAbort(options)) {
        clearHandoff(slot, 'aborted')
        return originalRead.call(this, offset, length, options)
      }
      // 入参非法：交给原实现抛同款 TypeError（同时释放 lease）
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
        clearHandoff(slot, 'invalid-args')
        return originalRead.call(this, offset, length, options)
      }
      const source = slot.events
      const eventState = slot.eventState
      slot.used = true
      if (slot.timer !== undefined && typeof clearTimeout === 'function') clearTimeout(slot.timer)
      handoffSlots.delete(slot)
      slot.events = null
      handoffHits += 1
      // 与宿主 `readPrimed`/`readCurrent` 对齐：observedLength 取 max；返回 { eventState, events: slice }
      this.observedLength = Math.max(typeof this.observedLength === 'number' ? this.observedLength : 0, source.length)
      return { eventState, events: source.slice(offset, offset + length) }
    }
    try {
      Object.defineProperty(handle, 'read', { value: wrappedRead, writable: true, configurable: true, enumerable: false })
      handoffCaptured += 1
    } catch { /* 冻结 handle：放弃 handoff，read 走原实现 */ }
  }
  function patchContractExit(name, idOf = (args) => args[0]) {
    const host = prototypeWith(persistence, name)
    if (host === undefined) return
    // 运行期下层 vs 语义宿主（见 installMemoBudget 头部注释）。
    const currentFn = host[name]
    const runtimeOriginal = liveMemoTarget(currentFn)
    const hostOriginal = unwrapMemoOriginal(currentFn)
    if (typeof runtimeOriginal !== 'function') return
    const desc = Object.getOwnPropertyDescriptor(host, name)
    const wrapped = async function (...args) {
      // 生命周期：stop 之后残留层直通**运行期下层**（保住活跃的下层链）。
      if (stopped) return liveMemoTarget(runtimeOriginal).apply(this, args)
      const id = idOf(args)
      if (name === 'requireStoredLog' && typeof id === 'string') clearHandoffById(id)
      const memo = this.coldLogMemo
      if (memo instanceof Map) {
        const entry = memo.get(id)
        if (entry !== undefined && isLazyEventsView(entry.events)) {
          memo.delete(id)
          reconcile(memo)
          contractFullDecodes += 1
          viewContractDrops += 1
        }
      }
      const result = await runtimeOriginal.apply(this, args)
      // await 期间 stop：本层已停用，直接返回下层结果（不写 handoff capture/不转视图）。
      if (stopped) return result
      // handoff 精准捕获：只在 open('read') 的 AsyncLocalStorage 上下文内、同一 id。
      if (name === 'requireStoredLog') {
        const capture = HANDOFF_CAPTURE.getStore()
        if (capture !== undefined && capture.id === id && capture.access === 'read'
          && result !== null && typeof result === 'object' && result.status === 'current'
          && Array.isArray(result.events)) capture.stored = result
      }
      const events = result?.events
      if (!isLazyEventsView(events)) return result
      viewContractDrops += 1
      const length = typeof events.length === 'number' ? events.length : 0
      const out = new Array(length)
      for (let index = 0; index < length; index += 1) out[index] = events[index]
      contractFullDecodes += 1
      return { ...result, events: out }
    }
    wrapped[CONTRACT_ORIGINAL] = runtimeOriginal
    wrapped[SEMANTIC_ORIGINAL] = runtimeOriginal
    wrapped[SEMANTIC_HOST] = hostOriginal
    wrapped[WRAPPER_STOPPED] = false
    try {
      Object.defineProperty(host, name, {
        value: wrapped,
        writable: desc?.writable ?? true,
        configurable: true,
        enumerable: desc?.enumerable ?? false,
      })
      contractPatches.push({ host, name, runtimeOriginal, hostOriginal, wrapped, desc })
    } catch { /* 定义失败：该出口保留原实现 */ }
  }
  function patchOpenHandoff() {
    const host = prototypeWith(persistence, 'open')
    if (host === undefined) return
    const currentOpen = host.open
    const runtimeOriginal = liveMemoTarget(currentOpen)
    const hostOriginal = unwrapMemoOriginal(currentOpen)
    if (typeof runtimeOriginal !== 'function') return
    const desc = Object.getOwnPropertyDescriptor(host, 'open')
    const wrapped = async function open(id, access, options) {
      // 生命周期：stop 之后残留层直通**运行期下层**（不再建 ALS 捕获/handoff）。
      if (stopped) return liveMemoTarget(runtimeOriginal).call(this, id, access, options)
      if (typeof id === 'string') clearHandoffById(id)
      const capture = { id, access, stored: undefined }
      const handle = await HANDOFF_CAPTURE.run(capture, () => runtimeOriginal.call(this, id, access, options))
      // 只服务 read current（write 的 host 自身有 primed，prepared/primed 也跳过）。
      // await 期间 stop：不得再建 slot/给 handle 挂读包装（否则 stop 后仍 pin 完整数组）。
      if (!stopped && access === 'read' && capture.stored !== undefined) attachHandoff(handle, capture.stored)
      return handle
    }
    wrapped[CONTRACT_ORIGINAL] = runtimeOriginal
    wrapped[SEMANTIC_ORIGINAL] = runtimeOriginal
    wrapped[SEMANTIC_HOST] = hostOriginal
    wrapped[WRAPPER_STOPPED] = false
    try {
      Object.defineProperty(host, 'open', {
        value: wrapped,
        writable: desc?.writable ?? true,
        configurable: true,
        enumerable: desc?.enumerable ?? false,
      })
      contractPatches.push({ host, name: 'open', runtimeOriginal, hostOriginal, wrapped, desc })
    } catch { /* open 定义失败：无 handoff，功能不受影响 */ }
  }
  patchContractExit('requireStoredLog')
  patchContractExit('readStoredLog', (args) => args[1])
  patchOpenHandoff()

  diag( //#FSP:12B34
    `MEMOBUDGET-ARMED budget=${(budget / 1048576).toFixed(0)}MB`
    + ` maxEntries=${MAX_ENTRIES} idleSweep=${IDLE_SWEEP_MS / 1000}s`
    + ` perEvent=${PER_EVENT_BYTES}B`
    + ' D1: memo=边界视图(tail区间读+前缀稀疏点读,无块缓存) 计数见 stats()'
    + ' handoff: open-read lease (ALS, max=2, ttl=50ms, no memo write)'
    + ` pressureHighWater=${(highWater / 1048576).toFixed(0)}MB`
    + ` pressureCooldown=${PRESSURE_COOLDOWN_MS / 1000}s`
    + ` hostCap=2 via=${resolved.how}`,
  )
  // 接管上一次实例（或宿主自己）留在 coldLogMemo 里的条目，并立刻收缩到预算内。
  adoptExisting(persistence)

  // 空闲过期：5 秒扫一次，只有距上次写入超过 30 秒才真的释放。
  // `unref` 掉，避免这个定时器拖住进程退出。
  const timer = setInterval(sweepIdle, 5000)
  if (typeof timer.unref === 'function') timer.unref()

  const stop = () => {
    // 幂等：HMR/宿主 cleanup 可能调用两次。
    if (stopped) return
    stopped = true
    // 先给本实例所有包装打「已停用」元数据：即使因外层存在而无法立即摘除，
    // 下一次安装也能安全剥掉这些陈旧层（不剥仍活跃的 memo 层）。
    memoizeStoredLog[WRAPPER_STOPPED] = true
    const patches = contractPatches.splice(0)
    for (const patch of patches) patch.wrapped[WRAPPER_STOPPED] = true
    clearInterval(timer)
    for (const slot of handoffSlots) clearHandoff(slot, 'stop')
    let restored = 0
    let skipped = 0
    for (const patch of patches) {
      // ## 生命周期（issue #17/#20）：只还原**仍是自己那层**的方法。
      //
      // profile / windowed-log（append guard）在本层之后装到同一方法上；
      // 当前值不是自己的包装 → 说明有外层，**跳过、不拆外层**；
      // 自己那层还原到「运行期下层」：若下层仍活跃（memo/slim/profile 的顺序安装）
      // 就写回它；若下层已是 stopped 陈旧层，则沿 stopped 语义链跳到活跃层/宿主。
      if (patch.host[patch.name] !== patch.wrapped) {
        skipped += 1
        stopSkippedOuter += 1
        continue
      }
      try {
        const target = liveMemoTarget(patch.runtimeOriginal)
        if (patch.desc !== undefined) Object.defineProperty(patch.host, patch.name, { ...patch.desc, value: target })
        else delete patch.host[patch.name]
        restored += 1
      } catch { /* 复原失败不阻止卸载 */ }
    }
    // memoizeStoredLog 同理：slim-memo 装在本层之后时，当前值不是自己 → 不拆。
    if (proto.memoizeStoredLog === memoizeStoredLog) {
      try {
        const target = liveMemoTarget(runtimeOriginal)
        if (originalMemoDesc !== undefined) Object.defineProperty(proto, 'memoizeStoredLog', { ...originalMemoDesc, value: target })
        else delete proto.memoizeStoredLog
      } catch { /* 复原失败不阻止卸载 */ }
    } else {
      skipped += 1
      stopSkippedOuter += 1
    }
    // PATCHED 是本实例自己的登记；停用即摘（外层不依赖它）。
    if (proto[PATCHED] === stop) delete proto[PATCHED]
    // 账本挂在宿主 Map 上，整份换掉即释放；旧 Map 不可再被记账。
    ledgers = new WeakMap()
    fallbackLedger = undefined
    // 诊断：只计数，不逐次打日志（stop 不是热路径）。
    stopRestored = restored
    stopSkipped = skipped
  }
  // 登记给下一次热重载：新实例据此先摘掉我们这一层包装。
  proto[PATCHED] = stop

  return {
    stop,
    /** 读取统计，供诊断输出。 */
    stats() {
      // 读到就可能已经被宿主直接删过；读之前先对账，报出来的才是真账。
      const statMemo = persistence?.coldLogMemo
      reconcile(statMemo)
      const statLedger = statMemo instanceof Map ? ledgerFor(statMemo) : fallbackLedger
      return {
        stored,
        evicted,
        idleSweeps,
        /** 红线 1：入缓存值里 `events` 是宿主完整数组的次数（= 条目写入次数）。 */
        memoFullArrays,
        /** 红线 1：入缓存值里 `events` 已是惰性视图的次数（期望恒为 0）。 */
        memoViews,
        /** D1：视图条目数。 */
        memoViewEntries,
        /** D1：取不到 boundary 而未缓存的次数（fail-open）。 */
        memoNoBoundary,
        /** D1：前缀稀疏单点读次数。 */
        sparseSeqReads,
        /** D1：surface 之后 tail 区间读次数。 */
        tailRangeReads,
        /** #4-①：tail 首次物化时增量补记的字节数（应随 boundary=0 会话增大）。 */
        memoTailAdoptedBytes,
        /** #4-②：tail/sparse 失配时先淘汰 memo 条目再抛错的次数。 */
        memoTailDropped,
        /** D1：契约出口丢弃视图、宿主完整解码的次数（瞬时数组，不驻留）。 */
        contractFullDecodes,
        /** D：其中事件本身是惰性视图（pre-drop / post-result）的次数，供 fast-load C 对账。 */
        viewContractDrops,
        /** open→read handoff：挂载次数 / 首次 read 命中 / 未消费被清（ttl/stop/槽满/abort）。 */
        handoffCaptured,
        handoffHits,
        handoffClearedUnused,
        handoffTtlExpired,
        handoffAborted,
        handoffActive: handoffSlots.size,
        /** 生命周期：stop 时因外层存在而跳过的层数 / 自己成功还原的层数。 */
        stopSkippedOuter,
        stopRestored,
        stopSkipped,
        /** D1：无块缓存 → 恒 0。 */
        blockCacheEvictions,
        usedBytes: statLedger === undefined ? 0 : statLedger.usedBytes,
        entries: statLedger === undefined ? 0 : statLedger.sizes.size,
        budget,
        /** 生效的堆压力高水位（字节）：不传 config 时应等于默认 2600 MB。 */
        heapHighWaterBytes: highWater,
        /** 兜底阀触发次数与累计回收量（字节）。 */
        pressureHits,
        pressureReclaimedBytes,
      }
    },
  }
}

/** 供外部读取的默认值。 */
export const MEMO_BUDGET_DEFAULTS = {
  budgetBytes: DEFAULT_BUDGET_BYTES,
  perEventBytes: PER_EVENT_BYTES,
  heapHighWaterBytes: DEFAULT_HEAP_HIGH_WATER_BYTES,
}
