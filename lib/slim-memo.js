/**
 * 让 `coldLogMemo` 存**瘦身事件**，而不是全量事件。
 *
 * ## 解决什么（实测）
 *
 * 窗口化只清 `Session.log` 的槽位，**降不下内存**，因为事件对象同时被
 * `coldLogMemo` 持有（同一批对象，零拷贝）。实测 63.6 MB / 73,186 条会话：
 *
 * | 状态 | 堆 |
 * |---|---|
 * | `memo` 存全量 + `Session` | **409.5 MB** |
 * | `memo` 存瘦身 + `Session` | **27.1 MB** |
 *
 * 节省 **382.4 MB（93%）**，而 `foldSurface` 的 `nodes` / `replacements`
 * 逐字节相同，`Session` 构造、`append`、四个 fold 全部正常。
 *
 * ## 为什么挂在 `memoizeStoredLog` 上
 *
 * 宿主 `decodeStoredLog`（persistence-jsonl:2847）的顺序是：
 *
 *     readZstdPrefix          ← 全量解码
 *     validateStoredEvents    ← 用**完整**事件校验（此处还没瘦身，正确）
 *     freezeStoredEvents      ← 深冻结
 *     memoizeStoredLog        ← 存入 coldLogMemo  ← 挂这里
 *
 * 在 `memoizeStoredLog` 处瘦身，前面的校验全部针对完整事件，不受影响；
 * 之后所有从 memo 取数据的路径拿到的都是瘦身事件。
 *
 * `lib/memo-budget.js` 已经 patch 了同一个方法（换淘汰策略），两者通过
 * 不同的 Symbol 独立装卸，实测可共存（各自检查「当前实现是否是自己装的」）。
 *
 * ## 瘦身事件够不够用（逐项实测）
 *
 * | 消费方 | 需要什么 | 瘦身后 |
 * |---|---|---|
 * | `foldSurface` | type/seq/surfaceOp/sourceEventSeqs | √ 结果逐字节一致 |
 * | `analyzeEventLog` | 同上 + `event.seq/type/time` | √ |
 * | `Session` 构造 | 全部构造校验字段 | √ 构造成功 |
 * | `append` | `log.length` | √ seq 正确 |
 * | `toolHistory` | `header.tools`（仅被引用的） | √ |
 * | `deriveMessages` | `message` 形状 | ⚠ 正文为空 |
 * | 用户看的历史 | 真实正文 | **需要回盘** |
 *
 * 最后两项是**明确的取舍**：瘦身丢了正文，展示时必须从磁盘按区间补。
 * 所以本模块只负责「省内存」，正文补全由 `lib/range-reader.js` 负责。
 *
 * ## 安全设计
 *
 * - 只在 `stored.events` 是数组且非空时动手，否则原样透传。
 * - 每个 memo 条目带 `slim: true` 标记，消费方可据此判断要不要回盘。
 * - 瘦身失败（任何异常）退回原实现，绝不半途而废。
 * - `restore()` 还原到被包装前的实现。
 *
 * ## 红线 1：这里持有的是**瘦身表示**，不是真身副本
 *
 * `slimmed.events` 的长度仍等于事件条数（Θ(n)），但每条事件的字节只有真身
 * 的约 20%（正文清空、容器保留）。这是 `coldLogMemo` 的**替代表示**，不是
 * 完整数组的快照：
 *   - 原 `stored.events`（完整真身数组）在本函数返回后不再被本模块引用 ——
 *     `{ ...stored, events: result.events }` 已覆盖该键，由 GC 回收；
 *   - 本模块**不新建**额外数组/快照：`freezeStoredEvents` 原地冻结不复制，
 *     统计只累加数字，不缓存事件；
 *   - `...stored` 会保留宿主自己的契约字段（`status` / `eventState` / `revision` /
 *     `validateRelatedSources`，以及 prepared-migration 流程的 `publication`）。
 *     其中 `publication.value.artifact` 可能引用宿主解码出的完整数组 —— 那是
 *     **宿主为后续 `publishStoredMigration` 必须保留的引用**（丢掉会让 publish
 *     直接失败），不是本模块新增的缓存；publish 完成后宿主改存无 `publication`
 *     的 `published` 条目，该引用随之释放。
 */

import { slimEvents } from './slim-events.js'
import { freezeStoredEvents } from './utils.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.slimMemo')
/** M3：memo-budget 在它的 memoizeStoredLog 包装上挂的策略探针（跨热重载 stable symbol）。 */
const D1_POLICY = Symbol.for('dsh.sessionFirstpaint.memoD1Policy')
/** issue #18：本模块包装上挂的「语义 original」标记（安装时沿它解包到宿主）。 */
const SLIM_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.slimMemoOriginal')
/** 跨模块统一语义键（issue #19）：所有 firstpaint 包装共享。 */
const SEMANTIC_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
/** 包装是否已 stop（层可能仍在外层下面）：true 的层可被下一次安装安全剥掉。 */
const WRAPPER_STOPPED = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
/** 语义宿主（unwrap 链尾），仅用于确认陈旧层/还原目标。 */
const SEMANTIC_HOST = Symbol.for('dsh.sessionFirstpaint.semanticHost')

/**
 * 沿 firstpaint 统一语义键解包到**真正的宿主函数**（issue #18/#19）。
 * 旧 stop 在方法被外层包住时按身份跳过，外层之后恢复回来的是旧包装；新实例若直接
 * 捕获会把它当 original，最终还原到陈旧包装。优先沿跨模块 `SEMANTIC_ORIGINAL` 迭代，
 * 兼容本模块 `SLIM_ORIGINAL`；无 key 的第三方包装不动；循环/异常保护。
 * @param {Function | undefined} fn - 当前方法值。
 * @returns {Function | undefined} 剥到宿主后的方法值。
 */
function unwrapSlimMemoOriginal(fn) {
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
        : (typeof current[SLIM_ORIGINAL] === 'function'
          ? current[SLIM_ORIGINAL]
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
 * 正式顺序 memo→slim 时，slim 捕获到的是仍活跃的 memo 包装（D1/预算必须继续生效）；
 * 只有带 stopped 元数据的陈旧层才继续剥。
 * @param {Function | undefined} fn - 当前方法值。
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
export function liveSlimMemoTarget(fn) {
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
        : (typeof current[SLIM_ORIGINAL] === 'function'
          ? current[SLIM_ORIGINAL]
          : (typeof current[SEMANTIC_HOST] === 'function'
            ? current[SEMANTIC_HOST]
            : undefined))
    } catch {
      next = undefined
    }
    if (typeof next !== 'function' || next === current) break
    current = next
  }
  if (typeof current === 'function' && current[WRAPPER_STOPPED] === true) {
    let host
    try { host = current[SEMANTIC_HOST] } catch { host = undefined }
    if (typeof host === 'function' && host !== current && host[WRAPPER_STOPPED] !== true) return host
    const error = new Error('session-firstpaint: live target unresolved (cycle/depth)')
    error.code = LIVE_TARGET_UNRESOLVED
    throw error //#FSP:01EF7
  }
  return current
}

/**
 * 判断 `memoizeStoredLog` 所在的原型。
 *
 * @param {object} persistence - `ctx.sessionPersistence` 实例。
 * @returns {object | undefined} 拥有该方法的原型。
 */
function prototypeWithMemoize(persistence) {
  if (persistence === null || persistence === undefined) return undefined
  for (let proto = Object.getPrototypeOf(persistence); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, 'memoizeStoredLog')?.value === 'function') return proto
  }
  return undefined
}

/**
 * 安装「memo 存瘦身事件」。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {{ stop: () => void, stats: () => object }} 控制句柄。
 */
export function installSlimMemo({ persistence, diag }) {
  const proto = prototypeWithMemoize(persistence)
  if (proto === undefined) {
    diag('SLIMMEMO-SKIP memoizeStoredLog-not-found') //#FSP:02306
    return { stop() {}, stats() { return {} } }
  }

  // 摘掉旧补丁（热重载时旧 fiber 可能没还原）
  const previous = proto[PATCHED]
  if (typeof previous === 'function') {
    try { previous() } catch { /* 旧补丁摘除失败不阻止新补丁 */ }
  }

  // 运行期下层（可能含活跃 memo 包装，必须调用它保住 D1/预算链）与语义宿主。
  const currentMemo = proto.memoizeStoredLog
  const runtimeOriginal = liveSlimMemoTarget(currentMemo)
  const hostOriginal = unwrapSlimMemoOriginal(currentMemo)
  /** 生命周期：restore 后本层只做直通（即使因外层挡住而留在链里）。 */
  let stopped = false
  // `savedBytesSampled`：本 60 s 窗口内是否**至少一次**用了抽样估算
  // （`slimEvents` 返回的 `savedBytesInfo.sampled`），诊断行据此标 `sampled=true`。
  const stats = { stored: 0, slimmed: 0, skipped: 0, skippedByD1: 0, savedBytes: 0, savedBytesSampled: false, failed: 0 }

  /**
   * 包装 `memoizeStoredLog`：把 `stored.events` 换成瘦身版本再交给原实现。
   *
   * @param {string} id - 会话 id。
   * @param {object} stored - 待缓存的解码结果。
   * @returns {void}
   */
  function memoizeStoredLog(id, stored) {
    // stop 后（可能仍压在外层下面）：动态解析活跃下层/宿主后直通，不再瘦身/统计。
    if (stopped) return liveSlimMemoTarget(runtimeOriginal).call(this, id, stored)
    stats.stored += 1
    // ## M3：D1 已接管 memo 表示时，整份瘦身+冻结是白做
    //
    // 安装顺序是 memo-budget 先、slim-memo 后，所以本函数是**外层**：旧实现在
    // 委托 memo-budget 之前就 `slimEvents()` 全量拷贝+`freezeStoredEvents()`；
    // 但 memo-budget 的 D1 分支要么用磁盘视图替换 events（瘦身数组随即被丢弃），
    // 要么在无 boundary 时直接 `return undefined`（memo 仍为空）。两种情况下
    // 100k 级瘦身都是纯浪费。这里直接透传；只有 D1 关闭/`SFP_D1_FORCE_FULL=1`
    // （memo 真的存完整/瘦身数组）时才继续瘦身。
    const policyOf = typeof runtimeOriginal === 'function' ? runtimeOriginal[D1_POLICY] : undefined
    if (typeof policyOf === 'function') {
      try {
        const policy = policyOf()
        if (policy?.d1 === true && policy.forceFull !== true) {
          stats.skippedByD1 += 1
          return runtimeOriginal.call(this, id, stored)
        }
      } catch { /* 探针失败按旧路径走，绝不因诊断影响缓存 */ }
    }
    // ## 已经瘦身过的条目直接透传（PR #4 诉求 6）
    //
    // `stored.slim === true` 说明这份解码结果已经由本模块瘦身过。再瘦一次
    // 只会产出**又一层新拷贝**：
    //   - `slimEvents` 对已空文本判 `clearedText = false`，新拷贝不带瘦身标记
    //     （标记在 0.5.7 起不跨拷贝边界，见 slim-events 的说明）；
    //   - 新拷贝未被冻结，`fast-load` 的 `Object.isFrozen` 分流会走
    //     `structuredClone`，省下的内存被深拷贝抵掉（性能事故模式）；
    //   - 统计里还会重复累加 `slimmed` / `savedBytes`，把诊断数字带歪。
    // 所以判据里直接跳过。`stored.slim` 的通传是幂等的。
    if (stored === null || typeof stored !== 'object'
      || !Array.isArray(stored.events) || stored.events.length === 0
      || stored.slim === true) {
      stats.skipped += 1
      return runtimeOriginal.call(this, id, stored)
    }
    let slimmed
    try {
      // `result.events` 是**瘦身表示**（不是真身副本）：本函数返回后不再引用
      // `stored.events`，完整数组由 GC 回收（见文件头「红线 1」）。
      const result = slimEvents(stored.events)
      // ## 必须深冻结，否则省下的内存被深拷贝抵掉（性能事故）
      //
      // `fast-load` 复用 memo 条目时按 `Object.isFrozen(event)` 分流：
      // 冻结的零拷贝共享，未冻结的走 `structuredClone`。`slimEvents` 产出
      // 全新对象，天生未冻结 —— 只冻结外层数组不够，判定看的是**每个事件**。
      //
      // 实测（c6fe563f 20:12）：只冻结数组时 `shared=7756 cloned=766844`，
      // 766,844 次深拷贝把堆从 2,085 MB 顶到 2,375 MB 再回落 763 MB。
      // 深冻结后同一路径应走 shared 分支。
      freezeStoredEvents(result.events)
      slimmed = {
        ...stored,
        events: result.events,
        slim: true,
      }
      stats.slimmed += 1
      // `savedBytes` 默认是**抽样估算**（见 slim-events 的 `savedBytesInfo`）：
      // 记录本窗口内是否出现过估算，让诊断行能标 `sampled=true`。
      if (result.savedBytesInfo?.sampled === true) stats.savedBytesSampled = true
      stats.savedBytes += result.savedBytes
    } catch (error) {
      stats.failed += 1
      diag(`SLIMMEMO-FALLBACK id=${String(id).slice(0, 16)} ${String(error)}`) //#FSP:03683
      return runtimeOriginal.call(this, id, stored)
    }
    return runtimeOriginal.call(this, id, slimmed)
  }

  // issue #18：包装挂语义 original 标记，下一次安装沿它剥到宿主。
  memoizeStoredLog[SLIM_ORIGINAL] = runtimeOriginal
  memoizeStoredLog[SEMANTIC_ORIGINAL] = runtimeOriginal
  memoizeStoredLog[SEMANTIC_HOST] = hostOriginal
  memoizeStoredLog[WRAPPER_STOPPED] = false
  Object.defineProperty(proto, 'memoizeStoredLog', {
    value: memoizeStoredLog,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** 还原。 */
  function restore() {
    stopped = true
    // 停用元数据：即使当前被外层包住、无法立刻摘除，下一次安装也能安全剥掉本层。
    memoizeStoredLog[WRAPPER_STOPPED] = true
    if (proto.memoizeStoredLog !== memoizeStoredLog) return
    // 写回运行期下层：若下层仍活跃（memo）必须保留；只有 stopped 陈旧层才跳过。
    const target = liveSlimMemoTarget(runtimeOriginal)
    Object.defineProperty(proto, 'memoizeStoredLog', {
      value: target,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  proto[PATCHED] = restore

  diag('SLIMMEMO-ARMED coldLogMemo 存瘦身事件（省正文，展示时按需回盘）') //#FSP:03BA3

  const timer = setInterval(() => {
    if (stats.stored === 0) return
    diag( //#FSP:03C56
      `SLIMMEMO stored=${stats.stored} slimmed=${stats.slimmed}`
      + ` skipped=${stats.skipped} skippedD1=${stats.skippedByD1} failed=${stats.failed}`
      + ` saved=${(stats.savedBytes / 1048576).toFixed(1)}MB`
      + ` sampled=${stats.savedBytesSampled}`,
    )
    stats.stored = 0
    stats.slimmed = 0
    stats.skipped = 0
    stats.skippedByD1 = 0
    stats.failed = 0
    stats.savedBytes = 0
    stats.savedBytesSampled = false
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    stop() {
      clearInterval(timer)
      restore()
    },
    stats() { return { ...stats } },
  }
}

/**
 * 离线生命周期断言（issue #18；不跑宿主、不读盘；失败 throw）。
 *
 * 覆盖：正常停止回到宿主；旧实例 stop 因外层跳过、PATCHED 丢失后，新实例沿
 * `SLIM_ORIGINAL` 标记解包旧包装，最终 restore-to-host。
 * @returns {{ownRestored: boolean, reinstallToHost: boolean}} 通过的结论。
 * @throws {Error} 任一条不符。
 */
export function runSlimMemoLifecycleSelfChecks() {
  const make = () => {
    const proto = { memoizeStoredLog(id, stored) { return stored } }
    const persistence = Object.create(proto)
    return { proto, persistence }
  }
  // A：无外层 → stop 后回到宿主。
  {
    const { proto, persistence } = make()
    const hostMemo = proto.memoizeStoredLog
    const h = installSlimMemo({ persistence, diag: () => {} })
    if (proto.memoizeStoredLog === hostMemo) throw new Error('SLIM-LIFECYCLE install did not patch') //#FSP:0423F
    h.stop()
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('SLIM-LIFECYCLE stop did not restore host') //#FSP:042BE
  }
  // B：旧实例 stop 跳过外层、PATCHED 被删 → 新实例解包旧包装并最终回宿主。
  {
    const { proto, persistence } = make()
    const hostMemo = proto.memoizeStoredLog
    const h1 = installSlimMemo({ persistence, diag: () => {} })
    const staleMemo = proto.memoizeStoredLog
    const outer = function outerMemo() { return { via: 'outer' } }
    proto.memoizeStoredLog = outer
    h1.stop()
    if (proto.memoizeStoredLog !== outer) throw new Error('SLIM-LIFECYCLE stop removed outer layer') //#FSP:044D8
    // 外层撤掉 → 旧包装暴露；模拟旧登记已丢失（PATCHED 删）。
    proto.memoizeStoredLog = staleMemo
    delete proto[Symbol.for('dsh.sessionFirstpaint.slimMemo')]
    const h2 = installSlimMemo({ persistence, diag: () => {} })
    h2.stop()
    if (proto.memoizeStoredLog !== hostMemo) throw new Error('SLIM-LIFECYCLE reinstall did not restore host') //#FSP:04658
  }
  // D（issue #21）：liveSlimMemoTarget 自指/成环/超深 → host 或唯一错误码。
  {
    const host = function hostTarget() { return 'host' }
    const self = function stoppedSelf() {}
    self[WRAPPER_STOPPED] = true
    self[SEMANTIC_ORIGINAL] = self
    self[SEMANTIC_HOST] = host
    if (liveSlimMemoTarget(self) !== host) throw new Error('SLIM-LIFECYCLE self-cycle did not fall back to host') //#FSP:047FF
    const a = function stoppedA() {}
    const b = function stoppedB() {}
    for (const node of [a, b]) { node[WRAPPER_STOPPED] = true; node[SEMANTIC_HOST] = host }
    a[SEMANTIC_ORIGINAL] = b
    b[SEMANTIC_ORIGINAL] = a
    if (liveSlimMemoTarget(a) !== host) throw new Error('SLIM-LIFECYCLE two-node cycle did not fall back to host') //#FSP:0495B
    const dead = function stoppedDead() {}
    dead[WRAPPER_STOPPED] = true
    let deadCode
    try { liveSlimMemoTarget(dead) } catch (error) { deadCode = error?.code }
    if (deadCode !== 'SFP-LIVE-TARGET-UNRESOLVED') throw new Error('SLIM-LIFECYCLE unresolved node did not fail closed: ' + String(deadCode)) //#FSP:04A91
  }
  return { ownRestored: true, reinstallToHost: true }
}
