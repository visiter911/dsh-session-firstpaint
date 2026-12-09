/**
 * 消除 `SessionCorpus.load()` 的全量深拷贝（live 与 cold 两条路径都接管）。
 *
 * ## 为什么
 *
 * 采样实测（一次性采样，stopCost 仅 102 ms，数据可信）：
 *   structuredClone 25.3 s / 100 s 窗口 —— 是第二大项 GC(9.5 s) 的 2.7 倍。
 *   最大调用者是 `snapshotSessionEvent`（`dsh-session`，3893 ms）。
 *
 * `load()` 的原实现两条路径都在做无意义克隆：
 *
 *   live 路径   →  snapshotLive(session)
 *                  events: snapshotEvents().map(e => structuredClone(e))
 *   冷路径      →  loaded.events.map(e => structuredClone(e))
 *
 * **原始事件本来就是不可变的**：
 *   - 落盘读取 `freezeStoredEvents()` 会 deepFreeze 每个事件，
 *     并把 eventState 标成 `shared-frozen`；
 *   - 实时追加 `createAppendEvent()` 也 deepFreeze 整个事件图；
 *   - `Session` 构造对 seed 同样 deepFreeze；
 *   - header 经 `validateSessionHeader()` 的 `deepFreeze(record)`。
 *
 * 所以对已经深冻结的值再 `structuredClone` 只是复制不可变数据。本模块对两条
 * 路径都逐事件判断：冻结的共享引用，未冻结的才克隆（未冻结的是
 * `interruptedTurnClosers()` 补的合成 closer，通常只有 1~2 个）。
 *
 * ## 冷路径接管的前提（必须同时成立，否则退回原实现）
 *
 * 冷路径自己 `persistence.open()` 只有在**命中缓存**时才是免费的。两项机制保证这点：
 *
 *   1. `lib/load-flight.js`（index.js:1101）—— 同一会话的并发解码合并成一次，
 *      后续调用者等待同一次 decode，不再各自解码；
 *   2. `lib/memo-budget.js`（index.js:1003）—— 把 `memoizeStoredLog` 的淘汰
 *      策略换成「字节预算 + 条数上限 64 + 空闲过期」，刚解好的结果会留在
 *      memo 里，冷路径的 `open/read` 通常命中缓存，不付解码钱；
 *   3. 宿主 `interruptedTurnClosers` 必须可解析 —— 本模块**不再自带解析器**，
 *      统一复用 `lib/utils.js` 的 `resolveDshSession()`（兼容 Electron asar、
 *      全局 npm `dsh web`、`DSH_HOME/profiles` 与自定义安装目录）。解析不到
 *      就抛 `closers-unavailable` 退回原实现：宁可走慢路径，也不能静默把
 *      未关闭 turn 的合成 `step/end` / `turn/end` 丢掉。
 *
 * 前提不成立时（例如 `coldLogMemo` 回到 2 条上限），冷路径接管会变成净亏：
 * 实测过克隆节省 ~1369 ms 却被 2918~8845 ms 的重复解码吃掉（同一会话 6 秒内
 * `PROFILE-OPEN` 三次），启动时 8 次 open 失败。**改动那两个模块前先回到这里。**
 *
 * ## 安全性
 *
 *   - 只替换 `SessionCorpus.load`，不改事件内容，不删任何缓存；
 *   - 冷路径自带校验与 fallback（`FASTLOAD-COLD-fallback`），失败即用原实现；
 *   - 卸载即还原。
 */

import { resolveDshSession } from './utils.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.fastload')

/**
 * 在对象原型链上找到「自己拥有」指定方法的原型。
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
 * 判断一个值是否已被深冻结（header 这种小对象用，全量遍历代价可忽略）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 整张图是否都冻结。
 */
function isDeeplyFrozen(value) {
  const pending = [value]
  const seen = new Set()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (!Object.isFrozen(node)) return false
    for (const key of Object.keys(node)) pending.push(node[key])
  }
  return true
}

/**
 * 安装共享式 `load()`。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {object} options.persistence - `ctx.sessionPersistence`，冷路径要自己 open/read。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installFastLoad({ sessionQuery, persistence, diag }) {
  // `SessionCorpus` 挂在 `_corpus` 上（普通字段，非 #private），可直接取得原型。
  const corpus = sessionQuery?._corpus
  const proto = prototypeWith(corpus, 'load')
  if (proto === undefined) {
    diag('FASTLOAD-SKIP SessionCorpus.load-not-found') //#FSP:0138D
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

  const original = proto.load
  // 冷路径重新接管（共享冻结事件），需要 closers 补齐未关闭的轮。

  // 成功安装必须留证：没有这一行，升级后「补丁静默失效」会看起来和正常一样。
  diag(`FASTLOAD-ARMED SessionCorpus.load (live+cold, share-frozen-events)`) //#FSP:0159F

  /** 统计：live 命中次数与逐事件共享/克隆量。 */
  const stats = {
    liveHit: 0,
    coldHit: 0,
    sharedEvents: 0,
    clonedEvents: 0,
  }
  /**
   * 冷路径按原实现放行的次数。
   *
   * 这里不是「退回」而只是「不接管」——保留计数，
   * 便于确认冷路径确实没被本模块碰过。
   */
  let coldPassThrough = 0

  async function load(sessionId, signal) {
    signal?.throwIfAborted()
    const live = this._ctx?.sessions?.get(sessionId)

    if (live !== undefined) {
      const events = live.snapshotEvents()
      // 逐事件判定：冻结的共享，未冻结的克隆。
      // 不能要求全部冻结：live 会话也可能带 1~2 个未冻结的 closer，
      // 那会让整份 5 万事件退回 snapshotLive 的全量克隆（实测 shared=0）。
      let cloned = 0
      let shared = 0
      // 诊断：未冻结事件按 type 归类，定位是哪一类事件漏了冻结。
      // 只在有克隆时统计，正常路径零开销。
      let cloneTypes
      const mapped = events.map((event) => {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          return event
        }
        cloned += 1
        if (cloneTypes === undefined) cloneTypes = new Map()
        const t = typeof event?.type === 'string' ? event.type : 'unknown'
        cloneTypes.set(t, (cloneTypes.get(t) ?? 0) + 1)
        return structuredClone(event)
      })
      if (cloned > 0 && cloneTypes !== undefined) {
        const top = [...cloneTypes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6)
        diag(`FASTLOAD-CLONE id=${String(sessionId).slice(0, 16)} cloned=${cloned} by ${top.map(([t, n]) => `${t}:${n}`).join(' ')}`) //#FSP:01C8D
      }
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      stats.liveHit += 1
      return {
        header: isDeeplyFrozen(live.header) ? live.header : structuredClone(live.header),
        inheritedEventCount: live.inheritedEventCount,
        events: mapped,
      }
    }

    // ---- 冷路径：接管，但共享已冻结的事件 ----
    //
    // 上一版这里是「直接放行」，理由是：自己 `persistence.open()` 会和宿主并发
    // 重解码，而宿主 `coldLogMemo` 上限只有 2 条，并发窗口里两次 open 都 miss。
    //
    // 2026-12-01 情况变了：`load-flight` 已经把同一会话的并发解码合成一次，
    // 宿主的 memo（我们换成字节预算后）也会保留刚解好的结果，所以在这里
    // open/read 通常是**命中缓存**、不再付解码钱。而原实现接下来那句
    //
    //     loaded.events.map((event) => structuredClone(event))
    //
    // 是 5 万事件的会话 **一份 240 MB 的真副本**，而这些事件本来就被
    // `freezeStoredEvents()` deepFreeze 过——克隆一份不可变数据没有意义。
    //
    // 所以冷路径也接管：逐事件判定，冻结的共享引用，未冻结的（closers 补的
    // 合成事件，通常 1~2 个）才克隆。任何一步不符合预期就退回原实现。
    try {
      const persistence = this._persistence ?? this._ctx?.sessionPersistence
      if (persistence === undefined) throw new Error('persistence-unavailable') //#FSP:02305
      const options = signal === undefined ? undefined : { signal }
      const stat = await persistence.stat(sessionId, options)
      if (stat === undefined || stat.header?.id !== sessionId) throw new Error('stat-mismatch') //#FSP:02401
      const handle = await persistence.open(sessionId, 'read', options)
      let read
      try {
        read = await handle.read(0, undefined, options)
      } finally {
        try {
          await handle.close()
        } catch {
          // 关闭失败不影响已读到的内容。
        }
      }
      // 只有 shared-frozen 才共享；其它状态说明这份事件不是宿主的冻结产物。
      if (read?.eventState !== 'shared-frozen') throw new Error(`eventState=${String(read?.eventState)}`) //#FSP:02609
      if (!Array.isArray(read.events)) throw new Error('events-not-array') //#FSP:02678
      // 与宿主 `assertSessionHeadersCompatible` 同口径：同一逻辑源的两个 header 必须一致。
      const listed = stat.header
      const loaded = handle.header
      if (listed === undefined || loaded === undefined
        || listed.id !== loaded.id
        || listed.createdAt !== loaded.createdAt
        || listed.cwd !== loaded.cwd
        || listed.parentSession !== loaded.parentSession
        || listed.isSeeded !== loaded.isSeeded
        || (listed.delegationDepth ?? 0) !== (loaded.delegationDepth ?? 0)) {
        throw new Error('header-conflict') //#FSP:028D6
      }
      // 复用 `lib/utils.js` 的宿主解析（比原来自带的候选表多出 `DSH_HOME/profiles`
      // 与 `createRequire(process.argv[1])` 两条，覆盖全局 npm 安装 / junction 链接）。
      // 解析不到时**必须抛错退回原实现**：绝不能像旧版那样静默取 `tail = []`，
      // 那会让未关闭 turn 的合成 `step/end` / `turn/end` 无声消失，
      // 上层看到的就是一个「卡在 step/start」的残缺会话。
      const mod = await resolveDshSession()
      const closers = typeof mod?.interruptedTurnClosers === 'function' ? mod.interruptedTurnClosers : undefined
      if (typeof closers !== 'function') throw new Error('closers-unavailable') //#FSP:02BB7
      const tail = closers(read.events)
      let shared = 0
      let cloned = 0
      const mapped = []
      for (const event of read.events) {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      for (const event of tail) {
        if (event !== null && typeof event === 'object' && Object.isFrozen(event)) {
          shared += 1
          mapped.push(event)
        } else {
          cloned += 1
          mapped.push(structuredClone(event))
        }
      }
      stats.coldHit += 1
      stats.sharedEvents += shared
      stats.clonedEvents += cloned
      return {
        header: structuredClone(loaded),
        inheritedEventCount: handle.inheritedEventCount,
        events: mapped,
      }
    } catch (error) {
      coldPassThrough += 1
      diag(`FASTLOAD-COLD-fallback ${sessionId} ${String(error)}`) //#FSP:02FC6
      return original.call(this, sessionId, signal)
    }
  }

  Object.defineProperty(proto, 'load', {
    value: load,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  /** 还原。 */
  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁：只有当前实现仍是自己装的那个时才还原。
    if (proto.load !== load) return
    Object.defineProperty(proto, 'load', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }

  proto[PATCHED] = restore
  // 命中统计随插件输出，便于确认改动真的走了快路径。
  const timer = setInterval(() => {
    if (stats.liveHit === 0 && stats.coldHit === 0 && coldPassThrough === 0) return
    diag( //#FSP:03341
      `FASTLOAD live=${stats.liveHit} cold=${stats.coldHit}`
      + ` coldPassThrough=${coldPassThrough}`
      + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`,
    )
    stats.liveHit = 0
    stats.coldHit = 0
    coldPassThrough = 0
    stats.sharedEvents = 0
    stats.clonedEvents = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    restore()
  }
}
