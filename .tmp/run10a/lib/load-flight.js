/**
 * 单飞合并：同一个会话同一时刻只做一次「整份冷日志解码」。
 *
 * ## 问题（2026-12-01 实测，session-ae64dd0e）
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
 * 安装单飞合并。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery`（内部持有 `_observations`）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installLoadFlight({ sessionQuery, diag }) {
  const reader = sessionQuery?._observations
  if (reader === undefined || reader === null) {
    diag('LOAD-FLIGHT-SKIP sessionQuery._observations 不可见') //#FSP:01026
    return () => {}
  }
  const proto = prototypeWith(reader, 'loadSource')
  if (proto === undefined) {
    diag('LOAD-FLIGHT-SKIP loadSource-not-found') //#FSP:010DE
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') proto[PATCHED]()

  const original = proto.loadSource
  /** sessionId → { waiters, shared } */
  const pending = new Map()
  let leads = 0
  let joins = 0

  async function loadSource(persistence, sessionId, signal) {
    if (signal?.aborted === true) throw abortError() //#FSP:0125B
    const key = String(sessionId)
    const existing = pending.get(key)
    if (existing !== undefined) {
      existing.waiters += 1
      joins += 1
      diag(`LOAD-FLIGHT join ${key} waiters=${existing.waiters} leads=${leads} joins=${joins}`) //#FSP:01318
      return await raceAbort(existing.shared, signal)
    }

    const slot = { waiters: 0, shared: undefined }
    pending.set(key, slot)
    leads += 1
    const startedAt = Date.now()
    // 解码活动计数：heap-guard 据此决定是否让路（详见 lib/load-activity.js）。
    // 必须在启动共享解码之前计数、在它落定之后释放，中间覆盖整个解码过程。
    beginLoad()
    // 共享解码**不传 signal**：它不是任何单个调用方的财产，
    // 一旦开始就跑完，避免一个调用方取消让其他等待者失败。
    slot.shared = Promise.resolve()
      .then(() => original.call(this, persistence, sessionId, undefined))
      .finally(() => { endLoad() })
    void slot.shared.then(
      () => {
        diag(`LOAD-FLIGHT lead ${key} done=${Date.now() - startedAt}ms waiters=${slot.waiters} leads=${leads} joins=${joins}`) //#FSP:01687
      },
      (error) => {
        diag(`LOAD-FLIGHT lead ${key} failed=${Date.now() - startedAt}ms waiters=${slot.waiters} ${String(error)}`) //#FSP:0172F
      },
    ).finally(() => {
      if (pending.get(key) === slot) pending.delete(key)
    })
    return await raceAbort(slot.shared, signal)
  }

  Object.defineProperty(proto, 'loadSource', {
    value: loadSource,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  function restore() {
    // 迟到的旧 restore 不得摘掉新补丁。
    if (proto.loadSource !== loadSource) return
    Object.defineProperty(proto, 'loadSource', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
    pending.clear()
  }

  proto[PATCHED] = restore
  diag('LOAD-FLIGHT-ARMED loadSource single-flight') //#FSP:01A2F
  return restore
}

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
      if (typeof loader !== 'function') throw new TypeError('installLoadDedupe.run: loader 必须是函数') //#FSP:023CA
      // 真实加载照常计数（它同样是「一次完整加载」，只是没走共享）。
      loadDedupLeads += 1
      return Promise.resolve().then(() => loader())
    }
    if (typeof loader !== 'function') throw new TypeError('installLoadDedupe.run: loader 必须是函数') //#FSP:024FA
    const key = `${id}|${access}`
    const existing = pending.get(key)
    if (existing !== undefined) {
      existing.waiters += 1
      loadDedupJoins += 1
      diag( //#FSP:025F2
        `LOAD-DEDUPE join ${id} waiters=${existing.waiters}`
        + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins}`,
      )
      return raceAbort(existing.shared, signal)
    }
    const slot = { waiters: 0, shared: undefined }
    pending.set(key, slot)
    loadDedupLeads += 1
    const startedAt = Date.now()
    // 共享加载**不带调用方 signal**：一旦开始就跑完，单个调用方取消不带走别人。
    slot.shared = Promise.resolve()
      .then(() => loader())
      .then(
        (value) => {
          diag( //#FSP:02833
            `LOAD-DEDUPE lead ${id} done=${Date.now() - startedAt}ms waiters=${slot.waiters}`
            + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins}`,
          )
          return value
        },
        (error) => {
          diag( //#FSP:02945
            `LOAD-DEDUPE lead ${id} failed=${Date.now() - startedAt}ms waiters=${slot.waiters}`
            + ` loadDedupLeads=${loadDedupLeads} loadDedupJoins=${loadDedupJoins} ${String(error)}`,
          )
          throw error //#FSP:02A33
        },
      )
      .finally(() => {
        // 成功/失败都清理：失败必须让下一次重试。
        if (pending.get(key) === slot) pending.delete(key)
      })
    return raceAbort(slot.shared, signal)
  }

  /** 计数快照（供汇总行/离线探针）。 */
  function stats() {
    return { loadDedupLeads, loadDedupJoins, inFlight: pending.size }
  }

  /** 卸载：清空在飞 Map（进行中的 promise 不受影响，只是不再合并新调用）。 */
  function stop() {
    pending.clear()
    diag( //#FSP:02C5E
      `LOAD-DEDUPE stopped loadDedupLeads=${loadDedupLeads}`
      + ` loadDedupJoins=${loadDedupJoins} inFlight=${pending.size}`,
    )
  }

  diag('LOAD-DEDUPE-ARMED open read single-flight') //#FSP:02D01
  // 返回 `{ run, stats, stop }`（与 fix-vendor 的契约一致：`.run` 是函数）：
  // 接入方只需 `installProfile({ …, loadDedupe: loadDedupe.run })` 一行。
  return { run, stats, stop }
}
