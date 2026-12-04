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

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.loadFlight')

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

/** 造一个与 signal.aborted 语义一致的 AbortError。 */
function abortError() {
  const error = new Error('observation aborted while joining a shared load')
  error.name = 'AbortError'
  return error
}

/**
 * 让 `promise` 在 `signal` 中止时立刻拒绝，但并不取消底层工作。
 * @param {Promise} promise - 共享解码。
 * @param {AbortSignal | undefined} signal - 调用方信号。
 * @returns {Promise} 结果或 AbortError。
 */
function raceAbort(promise, signal) {
  if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return promise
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
    diag('LOAD-FLIGHT-SKIP sessionQuery._observations 不可见')
    return () => {}
  }
  const proto = prototypeWith(reader, 'loadSource')
  if (proto === undefined) {
    diag('LOAD-FLIGHT-SKIP loadSource-not-found')
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') proto[PATCHED]()

  const original = proto.loadSource
  /** sessionId → { waiters, shared } */
  const pending = new Map()
  let leads = 0
  let joins = 0

  async function loadSource(persistence, sessionId, signal) {
    const key = String(sessionId)
    const existing = pending.get(key)
    if (existing !== undefined) {
      existing.waiters += 1
      joins += 1
      diag(`LOAD-FLIGHT join ${key} waiters=${existing.waiters} leads=${leads} joins=${joins}`)
      return await raceAbort(existing.shared, signal)
    }

    const slot = { waiters: 0, shared: undefined }
    pending.set(key, slot)
    leads += 1
    const startedAt = Date.now()
    // 共享解码不带调用方 signal：一个调用方取消不应带走其他人的结果。
    slot.shared = Promise.resolve().then(() => original.call(this, persistence, sessionId, undefined))
    void slot.shared.then(
      () => {
        diag(`LOAD-FLIGHT lead ${key} done=${Date.now() - startedAt}ms waiters=${slot.waiters} leads=${leads} joins=${joins}`)
      },
      (error) => {
        diag(`LOAD-FLIGHT lead ${key} failed=${Date.now() - startedAt}ms waiters=${slot.waiters} ${String(error)}`)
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
  diag('LOAD-FLIGHT-ARMED loadSource single-flight')
  return restore
}
