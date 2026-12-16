/**
 * 单飞合并：同一个会话同一时刻只做一次「整份冷日志解码」。
 *
 * ## 问题（2026-12-01 实测，session-<redacted>）
 *
 * 打开一个 20 MB / 19,347 事件的会话，宿主在同一时刻发起了 **4 次** 整份解码：
 *
 *   WebController.follow → HistoryController.usingObservation   open=4614ms
 *   ApiSessionAgentController.resume                            open=6198ms
 *   Proxy.list（网关 RPC）                                       open=9976ms
 *   dsh-agent-loop（raceAbort）                                 open=15331ms
 *   另加 PROFILE-READ read=9112ms / 5799ms / 2107ms（events=19347）
 *
 * 原因在 `dsh-session-query` 的 `SessionObservationReader.acquire()`：它先查
 * `cachedEntry()`，查不到就直接 `await this.loadSource(...)`——**没有 in-flight 合并**。
 * 所以并发进来时每个调用方都看到空缓存，各自整份解码一遍，谁最后写完谁覆盖缓存。
 *
 * 这些解码是同步切片，占满主线程，首屏的尾部读被排在后面：
 * `EMIT … firstpaint=11391ms`（正常 139 ms），整次打开 38.3 s。
 *
 * ## 做法
 *
 * 在 `SessionObservationReader.prototype.loadSource` 上做单飞：
 *
 * - 第一个调用方成为 lead，真正解码；其余调用方 join，等同一个结果；
 * - 共享的解码**不带调用方的 signal**（一个调用方取消不应该带走其他人的结果），
 *   但每个调用方仍然用自己的 signal 决定「要不要继续等」；
 * - 解码成功后 `acquire()` 会照常把结果 store 进缓存，所以后续调用直接命中。
 *
 * 不增加任何缓存，只增加一个 Map 和共享 Promise；额外开销可忽略。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { prototypeWith } from './utils.js'
import { beginLoad, endLoad } from './load-activity.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.loadFlight')

/** 造一个与 signal.aborted 语义一致的 AbortError。 */
function abortError() {
  const error = new Error('observation aborted while joining a shared load')
  error.name = 'AbortError'
  return error
}

/**
 * 让单个等待者可以中止等待，但**不影响**底层共享解码。
 *
 * 语义说明（这是 0.4.2 的原始语义，也是本插件唯一接受的语义）：
 *   - 共享解码不带任何调用方的 signal，一旦开始就跑完
 *   - 某个调用方 abort 时，只是它自己停止等待（reject），其他等待者照常拿到结果
 *
 * 为什么不用「引用计数取消」（即所有等待者都中止才 abort 底层解码）：
 * 那会改变解码路径的 abort 语义，且 `raceAbort` 下单个调用方的取消不会中断
 * 正在进行的解码——这对共享解码是必须的，否则一个调用方取消会让其他等待者失败。
 *
 * @param {Promise} promise - 共享解码。
 * @param {AbortSignal | undefined} signal - 调用方信号。
 * @returns {Promise} 结果或 AbortError。
 */
function raceAbort(promise, signal) {
  if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') {
    return promise
  }
  if (signal.aborted === true) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * 同一次 lead 加载的**异步调用链**标记（用户问题 3 的根因修复）。
 *
 * loader 内部可能再次进入同一 key（profile open read → decodeShellArtifactDeduped
 * → loadDedupeRun.run，或 loader 内再调 loadSource）：若把它当成普通并发 join，
 * lead 会 `await` **自己的** shared promise —— 不带 signal 时永久挂起。
 *
 * 语义：`store` 是 `Map<key, slot>`（沿异步链传播，每次 lead 复制成新 Map）；
 * 嵌套调用命中 `pending.get(key) === slot` 且 slot 仍 active 时**直接执行 loader**，
 * 既不等待自己，也不污染外部并发（外部调用没有该 key 的 store token → 照常 join）。
 */
const LOAD_SOURCE_LEAD = new AsyncLocalStorage()
const LOAD_DEDUPE_LEAD = new AsyncLocalStorage()

/**
 * 把当前 lead 的槽位登记进子 scope（Map 复制：并发 key 互不污染）。
 * @param {AsyncLocalStorage} als - 目标 ALS。
 * @param {string} key - 去重键。
 * @param {object} slot - 槽位对象。
 * @returns {Map<string, object>} 子 scope。
 */
function childLeadScope(als, key, slot) {
  const parent = als.getStore()
  const scope = parent instanceof Map ? new Map(parent) : new Map()
  scope.set(key, slot)
  return scope
}

/**
 * 运行时探针结论（R-1）。
 *
 * ## 为什么必须探测而不是「按已知签名装一次」
 *
 * `SessionObservationReader.loadSource` 是**宿主私有方法**，签名在 0.2.2 → 0.3.0 之间变了：
 *
 * | 版本 | loadSource 形参 | 入口 |
 * |---|---|---|
 * | 0.2.2 | `(persistence, sessionId, signal)` | `acquire()` 直接 await loadSource |
 * | 0.3.0 | `(sessionId, signal)` | `read()` 内 `this.loadSource(sessionId, signal)`；persistence 由 `ctx.get('sessionPersistence')` 就地取、`ctx.get('sessionData').open` 打开 |
 *
 * 旧实现把包装写成 `(persistence, sessionId, signal)` 并 `original.call(this, persistence, sessionId, undefined)`：
 * 在 0.3.0 上**形参整体右移一位** —— `sessionId` 实得 persistence 对象、真正的 signal 被丢弃，
 * 且 `undefined` 会被当成 sessionId 传下去。这条补丁装上了但**语义完全错**，比没装更危险。
 *
 * 所以先探测、再决定装哪版；探测不出结论就**不装**并留唯一原因码 + 计数。
 */

/** R-2：SKIP 的唯一原因码（一个码 = 一个原因；真机日志里与「正常工作」严格可分）。 */
const SKIP_REASONS = Object.freeze({
  NO_QUERY: 'no-sessionquery',
  NO_READER: 'no-observations',
  NO_LOADSOURCE: 'no-loadsource',
  ARITY_MISMATCH: 'arity-mismatch',
  HOST_CHANGED: 'host-changed',
})

/** R-2：计数表（跨热重载不丢；挂在 globalThis 的 Symbol 上）。 */
const STATS_KEY = Symbol.for('dsh.sessionFirstpaint.loadFlightStats')

/** 取（或建）计数表。热重载后新旧模块要认同一份。 */
function flightStatsTable() {
  let table = globalThis[STATS_KEY]
  if (table === undefined || table === null || typeof table !== 'object') {
    table = { armed: 0, armedV022: 0, armedV030: 0, skip: Object.create(null), leads: 0, joins: 0, reentries: 0, shape: undefined }
    globalThis[STATS_KEY] = table
  }
  return table
}

/**
 * 给一次 SKIP 记账并打唯一码行。
 *
 * 文案固定为 `LOAD-FLIGHT-SKIP reason=<code> count=N …`，**每行都带累计计数**，
 * 这样即便只看到一行也能判断「第一次还是第 N 次」（与 `SFP-CATCH-SUPPRESSED` 同一口径）。
 *
 * @param {(line: string) => void} diag - 输出。
 * @param {string} reason - {@link SKIP_REASONS} 之一。
 * @param {string} detail - 额外事实（形状 / 形参个数 / 可见性）。
 * @returns {void}
 */
function reportSkip(diag, reason, detail) {
  const stats = flightStatsTable()
  const count = (stats.skip[reason] ?? 0) + 1
  stats.skip[reason] = count
  diag('LOAD-FLIGHT-SKIP reason=' + reason + ' count=' + count + ' ' + detail //#FSP:01DB6
    + ' at=lib/load-flight.js:probeObservationReader（单飞未安装：本条与「已安装且低并发」严格可分）') //#FSP:LOADFLIGHTSKIP
}

/**
 * 探测 `SessionObservationReader` 的形状。
 *
 * 判据顺序（任一不满足即给出对应原因，**不再往下猜**）：
 *   1. 没有 `sessionQuery` → `no-sessionquery`；
 *   2. 没有 `_observations` → `no-observations`；
 *   3. 原型上没有 `loadSource` → `no-loadsource`；
 *   4. 有 `read` 入口（0.3.0）→ 期望 `loadSource.length === 2`；没有（0.2.2）→ 期望 `=== 3`；
 *      形参个数不符 → `arity-mismatch`（**0.2.2→0.3.0 迁移最可能的踩点**）；
 *   5. 形参既不是 2 也不是 3 → `host-changed`（未来版本又改了签名）。
 *
 * `Function.prototype.length` 数的是「第一个默认值/rest 之前的形参个数」，所以
 * `loadSource(sessionId, signal)` = 2、`loadSource(persistence, sessionId, signal)` = 3，判定可靠。
 *
 * @param {object | undefined} sessionQuery - `ctx.sessionQuery`。
 * @returns {{ shape: 'v022' | 'v030', proto: object, detail: string } | { skip: string, detail: string }}
 */
function probeObservationReader(sessionQuery) {
  if (sessionQuery === undefined || sessionQuery === null) {
    return { skip: SKIP_REASONS.NO_QUERY, detail: 'ctx.sessionQuery 为空' }
  }
  const reader = sessionQuery._observations
  if (reader === undefined || reader === null) {
    return { skip: SKIP_REASONS.NO_READER, detail: 'sessionQuery._observations 不可见（宿主换了持有字段名）' }
  }
  const proto = prototypeWith(reader, 'loadSource')
  if (proto === undefined) {
    return { skip: SKIP_REASONS.NO_LOADSOURCE, detail: '原型上没有 loadSource（已改名或挪走）' }
  }
  const arity = proto.loadSource.length
  const hasReadEntry = typeof proto.read === 'function'
  const detail = 'loadSource.length=' + arity + ' read=' + (hasReadEntry ? 'yes' : 'no')
  if (hasReadEntry) {
    // 0.3.0：read() → this.loadSource(sessionId, signal)
    if (arity === 2) return { shape: 'v030', proto, detail }
    if (arity === 3) return { skip: SKIP_REASONS.ARITY_MISMATCH, detail: detail + '（0.3.0 期望 2 参；3 参会让包装右移一位）' }
    return { skip: SKIP_REASONS.HOST_CHANGED, detail: detail + '（0.3.0 期望 2 参）' }
  }
  // 0.2.2：acquire() → this.loadSource(persistence, sessionId, signal)
  if (arity === 3) return { shape: 'v022', proto, detail }
  if (arity === 2) return { skip: SKIP_REASONS.ARITY_MISMATCH, detail: detail + '（0.2.2 期望 3 参；2 参说明宿主已迁移但 read() 未就位）' }
  return { skip: SKIP_REASONS.HOST_CHANGED, detail: detail + '（既无 read 入口、形参也不是 2/3）' }
}

/**
 * 安装单飞合并（双版本挂载，R-1）。
 *
 * - **v022**（0.2.2）：`loadSource(persistence, sessionId, signal)` —— persistence 照传，只丢弃 signal；
 * - **v030**（0.3.0）：`loadSource(sessionId, signal)` —— **不再有 persistence 参数**，所以
 *   **绝不再把 undefined 当 persistence 传下去**（那正是旧实现右移一位的根因）。
 *
 * 两版都保持「共享解码不传 signal」的语义（见 {@link raceAbort}）。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery`（内部持有 `_observations`）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installLoadFlight({ sessionQuery, diag }) {
  const probe = probeObservationReader(sessionQuery)
  if (probe.shape === undefined) {
    reportSkip(diag, probe.skip, probe.detail)
    return () => {}
  }
  const proto = probe.proto
  const shape = probe.shape
  const stats = flightStatsTable()
  if (typeof proto[PATCHED] === 'function') proto[PATCHED]()

  const original = proto.loadSource
  /** sessionId → { waiters, shared } */
  const pending = new Map()

  /**
   * 单飞主体：两版共用。`invoke` 负责「用本版正确的形参调用宿主原实现」。
   * @param {string} key - 会话 id（已 String()）。
   * @param {AbortSignal | undefined} signal - 调用方信号（只决定「我要不要继续等」）。
   * @param {() => Promise<any>} invoke - 调用宿主原实现（不带 signal）。
   * @returns {Promise<any>} 结果。
   */
  async function singleFlight(key, signal, invoke) {
    if (signal?.aborted === true) throw abortError() //#FSP:02F78
    // ## 用户问题 3：同一次 lead 加载链内的重入 → 直接执行 loader，绝不等自己的 shared
    //
    // 典型路径：loader 内部再次进入同一 key（decode → loadDedupeRun.run，或 loader 内
    // 再调 loadSource）。旧实现把它当 join `await raceAbort(slot.shared, signal)`：
    // 无 signal 时 lead 等自己的 promise → 永久挂起。外部并发没有该 scope token，照常 join。
    const leadScope = LOAD_SOURCE_LEAD.getStore()
    const ownSlot = leadScope instanceof Map ? leadScope.get(key) : undefined
    if (ownSlot !== undefined && ownSlot.settled !== true && pending.get(key) === ownSlot) {
      stats.reentries += 1
      diag('LOAD-FLIGHT reenter ' + key + ' leads=' + stats.leads + ' joins=' + stats.joins) //#FSP:03251
      return await invoke()
    }
    const existing = pending.get(key)
    if (existing !== undefined) {
      existing.waiters += 1
      stats.joins += 1
      diag('LOAD-FLIGHT join ' + key + ' waiters=' + existing.waiters + ' leads=' + stats.leads + ' joins=' + stats.joins) //#FSP:03358
      return await raceAbort(existing.shared, signal)
    }

    const slot = { waiters: 0, shared: undefined, settled: false }
    pending.set(key, slot)
    stats.leads += 1
    const startedAt = Date.now()
    // 解码活动计数：heap-guard 据此让路（详见 lib/load-activity.js）。覆盖整个解码过程。
    beginLoad()
    // 共享解码**不传 signal**：它不是任何单个调用方的财产，一旦开始就跑完。
    const leadRunScope = childLeadScope(LOAD_SOURCE_LEAD, key, slot)
    slot.shared = LOAD_SOURCE_LEAD.run(leadRunScope, () => Promise.resolve()
      .then(() => invoke())
      .finally(() => { endLoad() }))
    void slot.shared.then(
      () => {
        diag('LOAD-FLIGHT lead ' + key + ' done=' + (Date.now() - startedAt) + 'ms waiters=' + slot.waiters + ' leads=' + stats.leads + ' joins=' + stats.joins) //#FSP:0369C
      },
      (error) => {
        diag('LOAD-FLIGHT lead ' + key + ' failed=' + (Date.now() - startedAt) + 'ms waiters=' + slot.waiters + ' ' + String(error)) //#FSP:03766
      },
    ).finally(() => {
      slot.settled = true
      if (pending.get(key) === slot) pending.delete(key)
    })
    return await raceAbort(slot.shared, signal)
  }

  /** v022：`(persistence, sessionId, signal)` —— persistence 照传，signal 由单飞丢弃。 */
  async function loadSourceV022(persistence, sessionId, signal) {
    const self = this
    return await singleFlight(String(sessionId), signal, () => original.call(self, persistence, sessionId, undefined))
  }

  /** v030：`(sessionId, signal)` —— **没有 persistence 参数**，原实现两参调用。 */
  async function loadSourceV030(sessionId, signal) {
    const self = this
    return await singleFlight(String(sessionId), signal, () => original.call(self, sessionId, undefined))
  }

  const installed = shape === 'v030' ? loadSourceV030 : loadSourceV022
  Object.defineProperty(proto, 'loadSource', {
    value: installed, writable: true, configurable: true, enumerable: false,
  })

  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁。
    if (proto.loadSource !== installed) return
    Object.defineProperty(proto, 'loadSource', {
      value: original, writable: true, configurable: true, enumerable: false,
    })
    delete proto[PATCHED]
    pending.clear()
  }

  proto[PATCHED] = restore
  stats.armed += 1
  stats.shape = shape
  if (shape === 'v030') stats.armedV030 += 1
  else stats.armedV022 += 1
  diag('LOAD-FLIGHT-ARMED shape=' + shape + ' loadSource.length=' + original.length //#FSP:03D87
    + ' armed=' + stats.armed + ' v022=' + stats.armedV022 + ' v030=' + stats.armedV030
    + ' at=lib/load-flight.js:installLoadFlight（单飞已装，形参与宿主一致）')
  return restore
}

/** R-2：SKIP / ARMED 汇总（供诊断汇总行与离线自测读；跨热重载不丢）。 */
export function loadFlightStatsOf() {
  const stats = flightStatsTable()
  return { armed: stats.armed, armedV022: stats.armedV022, armedV030: stats.armedV030, shape: stats.shape, leads: stats.leads, joins: stats.joins, reentries: stats.reentries ?? 0, skip: { ...stats.skip } }
}

/** R-2：SKIP 原因码表（供外部按码聚合；与 {@link reportSkip} 同源）。 */
export const LOAD_FLIGHT_SKIP_REASONS = SKIP_REASONS

/**
 * 加载层 in-flight 去重（persistence `open` / `requireStoredLog` 用）。
 *
 * ## 为什么与上面的 `loadSource` 单飞分开
 *
 * `loadSource` 单飞只覆盖 `sessionQuery._observations`（query 链路）。真机 48 秒
 * 故障里，**同一会话 5 次整份解码**发生在 `persistence.open`
 * （`SHELLDECODE-DENY-SUM n=5` + `PROFILE-OPEN open=48,633ms`），那条链路没有合并。
 * 两处挂载层不同、key 不同，所以单列一个可复用的去重器。
 *
 * ## 语义
 *
 * - key = `` `${id}|${access}` ``；**只对 `access === 'read'` 生效**：
 *   写/独占 open 共享会破坏 ownership 语义（handle 生命周期、`SessionAlreadyOwned`、
 *   `close()` 次数），因此非 read 一律直接执行、不共享；
 * - 第一个调用方是 lead（`loadDedupLeads += 1`）真正加载；其余 join（`loadDedupJoins += 1`）
 *   等同一个 promise；
 * - join 方可用自己的 `signal` 放弃等待（不取消共享加载），与 `loadSource` 单飞一致；
 * - 成功/失败**都从 Map 移除**：失败必须让下一次重试，绝不缓存失败。
 *
 * @param {object} options - 安装参数。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {{
 *   run: (id: string, access: string, loader: () => Promise<any>, signal?: AbortSignal) => Promise<any>,
 *   stats: () => {loadDedupLeads: number, loadDedupJoins: number, inFlight: number},
 *   stop: () => void,
 * }} 去重器：`run()` 交给 profile 的 open 包装调用；`stats()` 供汇总/探针；`stop()` 卸载。
 */
export function installLoadDedupe({ diag }) {
  /** `${id}|${access}` → { waiters, shared } */
  const pending = new Map()
  let loadDedupLeads = 0
  let loadDedupJoins = 0
  /** 用户问题 3：loader 同 key 重入（直接执行 loader）的次数。 */
  let loadDedupReentries = 0

  /**
   * 去重执行一次加载。
   *
   * @param {string} id - 会话 id。
   * @param {string} access - 访问类型（只有 `'read'` 参与去重）。
   * @param {() => Promise<any>} loader - 真正加载。
   * @param {AbortSignal} [signal] - 调用方信号：只影响自己是否继续等。
   * @returns {Promise<any>} 加载结果。
   */
  function run(id, access, loader, signal) {
    // 非 read：写/独占访问不共享（ownership 语义）。非法 loader 一律显式报错。
    if (access !== 'read' || typeof id !== 'string' || id === '') {
      if (typeof loader !== 'function') throw new TypeError('installLoadDedupe.run: loader 必须是函数') //#FSP:04A77
      // 真实加载照常计数（它同样是「一次完整加载」，只是没走共享）。
      loadDedupLeads += 1
      return Promise.resolve().then(() => loader())
    }
    if (typeof loader !== 'function') throw new TypeError('installLoadDedupe.run: loader 必须是函数') //#FSP:04BA7
    const key = `${id}|${access}`
    // ## 用户问题 3：loader 同 key 重入 → 直接执行 loader，绝不等自己的 shared
    //
    // 路径：profile open read → decodeShellArtifactDeduped → loadDedupeRun.run。
    // 旧实现当成 join 去 await 自己 → 无 signal 永久挂起。外部并发无 scope token，照常 join。
    const leadScope = LOAD_DEDUPE_LEAD.getStore()
    const ownSlot = leadScope instanceof Map ? leadScope.get(key) : undefined
    if (ownSlot !== undefined && ownSlot.settled !== true && pending.get(key) === ownSlot) {
      loadDedupReentries += 1
      diag(`LOAD-DEDUPE reenter ${id} loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins}`) //#FSP:04E5A
      return Promise.resolve().then(() => loader())
    }
    const existing = pending.get(key)
    if (existing !== undefined) {
      existing.waiters += 1
      loadDedupJoins += 1
      diag( //#FSP:04F89
        `LOAD-DEDUPE join ${id} waiters=${existing.waiters}`
        + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins}`,
      )
      return raceAbort(existing.shared, signal)
    }
    const slot = { waiters: 0, shared: undefined, settled: false }
    pending.set(key, slot)
    loadDedupLeads += 1
    const startedAt = Date.now()
    // 共享加载**不带调用方 signal**：一旦开始就跑完，单个调用方取消不带走别人。
    const leadRunScope = childLeadScope(LOAD_DEDUPE_LEAD, key, slot)
    slot.shared = LOAD_DEDUPE_LEAD.run(leadRunScope, () => Promise.resolve()
      .then(() => loader()))
      .then(
        (value) => {
          diag( //#FSP:05249
            `LOAD-DEDUPE lead ${id} done=${Date.now() - startedAt}ms waiters=${slot.waiters}`
            + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins}`,
          )
          return value
        },
        (error) => {
          diag( //#FSP:0535B
            `LOAD-DEDUPE lead ${id} failed=${Date.now() - startedAt}ms waiters=${slot.waiters}`
            + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins} ${String(error)}`,
          )
          throw error //#FSP:05449
        },
      )
      .finally(() => {
        // 成功/失败都清理：失败必须让下一次重试。
        slot.settled = true
        if (pending.get(key) === slot) pending.delete(key)
      })
    return raceAbort(slot.shared, signal)
  }

  /** 计数快照（供汇总行/离线探针）。 */
  function stats() {
    return { loadDedupLeads, loadDedupJoins, loadDedupReentries, inFlight: pending.size }
  }

  /** 卸载：清空在飞 Map（进行中的 promise 不受影响，只是不再合并新调用）。 */
  function stop() {
    pending.clear()
    diag( //#FSP:056A4
      `LOAD-DEDUPE stopped loadDedupLeads=${loadDedupLeads}`
      + ` loadDedupJoins=${loadDedupJoins} inFlight=${pending.size}`,
    )
  }

  diag('LOAD-DEDUPE-ARMED open read single-flight') //#FSP:05747
  // 返回 `{ run, stats, stop }`（与 fix-vendor 的契约一致：`.run` 是函数）：
  // 接入方只需 `installProfile({ …, loadDedupe: loadDedupe.run })` 一行。
  return { run, stats, stop }
}
