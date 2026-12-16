/**
 * 把 `surface-body` 接到 `SessionStore.prepare`。
 *
 * ## 为什么挂 prepare
 *
 * 瘦身事件经 `prepare(id, { seed })` 构造出 `Session`。这时候：
 *   - `session.log` 里是瘦身事件（正文占位）
 *   - `surface.nodes` 可以立刻算（fold 不需要正文）
 *   - 但 `deriveMessages()` 尚未被调用
 *
 * 所以 `prepare` 返回前是**唯一**能安全补正文的时机：此时还没有人读过
 * `derived`，补完再重置缓存不会影响任何消费者。
 *
 * ## 为什么不挂在 snapshotEvents（上一版的做法，已废弃）
 *
 * `deriveMessages()`（types/index.js:858）直接读 `this.log[seq]`，**绕过**
 * `snapshotEvents`。挂在那里的补丁对发消息路径完全无效，导致线上 400：
 *
 *     {"code":"empty_message_content","param":"messages[1].content"}
 *
 * 挂在 `prepare` 是唯一的正确位置。
 *
 * ## 幂等
 *
 * 用 Session 实例上的 Symbol 标记。热重载时 `prepare` 会重新包装，但
 * `loader.load()` 内部有 `SURFACE_LOADED` 判断，不会重复回盘。
 */

import { isSlimmedEvent } from './slim-events.js'
import { isDenseEventContainer } from './compact-view.js'
import { SURFACE_LOADED } from './surface-body.js'

/** 打补丁标记（挂在 store 原型上）。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.surfaceBodyPatch')

/**
 * 在原型链上找「自己拥有」指定方法的原型。
 *
 * @param {object} target - 实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 原型。
 */
function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * 判断一份 seed 是否含瘦身产物。
 *
 * ## 为什么必须改成只认标记（PR #4 诉求 3）
 *
 * 早先是内容启发式：只看前 200 条，且只认「单块空文本」
 * （`content.length === 1 && content[0].text === ''`）。它有两个方向的漏判：
 *   1. **漏补**：多块 / 混合块（`[reasoning(""), text(""), tool-call]`）
 *      被瘦身时至少两块，长度不是 1，启发式判 false → 整份 seed 不回盘
 *      → 整屏正文空白（issue #3 的**根因链之一**）；
 *   2. **漏看**：占位落在第 200 条之后时同样判 false。
 *
 * 而标记是「清空方自己打的」，与块数、位置都无关。`isSlimmedEvent` 在
 * 0.5.7 起是全局 `WeakSet` 查表（事件对象零自有键），成本实测（Node 26.7，
 * 本机）：命中第一个瘦身事件 0.02~0.06 ms；未命中的全量扫描 1 万条 ≈ 1.4 ms、
 * 10 万条 ≈ 7.2 ms。只有 `prepare` 走一次，相对冷开（百毫秒~秒级）可忽略。
 * 若将来 profile 显示它显眼，再按 sessionId 登记瘦身缓存 id 做 O(1) 判据
 * （需要生命周期管理，收益只有几毫秒，当前不做）。
 *
 * 注意这里**只认瘦身标记**，不认窗口化骨架：骨架的补正文由
 * `windowed-log.js` 的 `rehydrateSeed` 负责，两套入口分工不同。
 *
 * ## 判据必须是「稠密事件容器」而不是 `Array.isArray`（静默丢数据，2026-12-08 修）
 *
 * `compact-view.js:86-99` 的缺陷表里**逐字点名过这里**：早先写
 * `!Array.isArray(seed)` → 列存混合容器（`lib/compact-container.js:44-49`：
 * `Array.isArray(proxy) === false`）直接被判「不是 seed」→ 返回 false →
 * **整份 seed 的补正文静默跳过**，不抛错、不告警、不重试。列存前缀那批
 * 有损事件的正文于是永远不补，界面按 seq 物化出来全是占位空文本。
 *
 * `isDenseEventContainer` 是仓库统一判据（数组 **或** 列存容器 **或** 自报
 * `length` 且可迭代的稠密容器）。容器按下标 `seed[i]` 取值会走它自己的
 * `get` trap（返回物化事件），与数组路径语义一致，所以下面的循环不用改。
 *
 * @param {unknown} seed - `prepare` 的 seed 参数。
 * @returns {boolean} 是否含瘦身事件。
 */
function seedLooksSlim(seed) {
  if (!isDenseEventContainer(seed) || seed.length === 0) return false
  for (let i = 0; i < seed.length; i++) {
    if (isSlimmedEvent(seed[i])) return true
  }
  return false
}

/**
 * 0.3.0：从 prepare 的两种调用形状里取**最终 seed**。
 *
 * `windowed-log.prepare` 在调 `originalPrepare`（本补丁的 prepare）之前会
 * `delete opts.seed / __sfpSessionData`，且首参换成了宿主 `SessionData`；
 * 0.2.2 则仍是 `(id, { seed })`。所以判据必须同时看：
 *   1. `options.seed`（0.2.2 直传）；
 *   2. 首参是 SessionData 时的 `events`（宿主原始事件；瘦身标记在对象上）；
 *   3. 最后退回 `data.snapshotEvents()`（windowed-log 可能用修复后的 seed 覆盖它）。
 * 任一可判稠密即返回；都没有 → undefined（不触发 loader）。
 *
 * @param {unknown} id - prepare 首参（sessionId 或 SessionData）。
 * @param {object | undefined} options - prepare 第二参。
 * @returns {unknown} 稠密事件容器或 undefined。
 */
function seedOfPrepareArgs(id, options) {
  const direct = options !== null && typeof options === 'object' ? options.seed : undefined
  if (isDenseEventContainer(direct) && direct.length > 0) return direct
  const data = options !== null && typeof options === 'object' && options.__sfpSessionData !== undefined
    ? options.__sfpSessionData
    : (id !== null && typeof id === 'object' ? id : undefined)
  if (data === undefined || data === null) return undefined
  const events = data.events
  if (isDenseEventContainer(events) && events.length > 0) return events
  if (typeof data.snapshotEvents === 'function') {
    try {
      const snapshot = data.snapshotEvents()
      if (isDenseEventContainer(snapshot) && snapshot.length > 0) return snapshot
    } catch { /* 取不到 snapshot 就当作没有 seed */ }
  }
  return undefined
}

/**
 * 安装两阶段正文补全。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`。
 * @param {object} options.loader - `SurfaceBodyLoader` 实例。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installSurfaceBody({ sessions, loader, diag, registerDataClasses }) {
  const storeProto = prototypeWith(sessions, 'prepare')
  if (storeProto === undefined) {
    diag('SURFACEBODY-SKIP prepare-not-found') //#FSP:019D9
    return () => {}
  }

  // 幂等：原型上已有补丁就**只更新真正的持有者** `holder.loader`
  //
  // PR #4 诉求 3：早先写的是 `existing.loader = loader`，但闭包里读的是
  // `holder.loader`（`holder` 是每次安装新建的局部对象），而标记里挂的
  // `existing` 只带 `{ originalPrepare, prepare, holder }` —— `existing.loader`
  // 是个新属性，谁都不读。于是热重载后新装的 `SurfaceBodyLoader` 永远不生效，
  // 旧 loader 继续用旧 `rangeReader`（旧 sessionsRoot / 旧诊断出口）。
  const existing = storeProto[PATCHED]
  /** 本次安装的 owner：HMR 迟到 cleanup 只允许撤自己那一代。 */
  const owner = {}
  if (existing !== undefined && typeof existing === 'object' && typeof existing.prepare === 'function') {
    if (existing.holder !== undefined) existing.holder.loader = loader
    else existing.loader = loader
    // C6（2026-12-14）：热重载时**连注入的注册闭包一起更新**（否则旧 prepare 包仍握着
    // 旧 `diag` / 旧 `registerDataClassesOnce`）。未尝试过注册时，新闭包照样会被首次 prepare 调用。
    if (existing.holder !== undefined && typeof registerDataClasses === 'function') {
      existing.holder.registerDataClasses = registerDataClasses
    }
    // 接管：旧 disposer 之后看到的 owner 已不是自己 → no-op；新 disposer 负责最终还原。
    existing.owner = owner
    return () => {
      const marker = storeProto[PATCHED]
      if (marker !== existing || existing.owner !== owner) return
      clearInterval(existing.timer)
      if (existing.prepare === storeProto.prepare) {
        Object.defineProperty(storeProto, 'prepare', {
          value: existing.originalPrepare,
          writable: true,
          configurable: true,
          enumerable: false,
        })
      }
      delete storeProto[PATCHED]
      diag('SURFACEBODY stopped') //#FSP:02DA9
    }
  }

  const originalPrepare = storeProto.prepare
  const holder = { loader, registerDataClasses }
  const stats = { prepared: 0, slimSeeds: 0, loaded: 0, failed: 0, prepareHookRegistrations: 0 }

  /**
   * ## C6（2026-12-14）：数据面类注册的**正确挂点**在这里
   *
   * `registerDataClassesOnce` 早先挂在「窗口化装上后补一次」（`index.js` 的安装段）：
   * 那时宿主 `dsh-session-data` 可能仍未就绪，而且窗口化**关掉时那条路径根本不跑**。
   *
   * `prepare` 是唯一必然发生的时机：会话首次 prepare 时宿主类**必然已存在**
   * （`Session` 构造本身就依赖 `dsh-session-data`）。所以这里做一次**一次性**尝试：
   *   - 已 `registered === true` → 直接返回（幂等，零开销）；
   *   - 否则调注入的 `registerDataClasses(diag)` 一次 —— 其内部已按
   *     `DATA_CLASSES_MAX_ATTEMPTS` 封顶尝试次数（调用方不自挂定时器）；
   *   - 本包装只**尝试一次**（`hookAttempted` 闩锁），之后所有 prepare 零开销。
   *
   * 不挂定时器、不进热路径：一个布尔判断 + 一次同步调用（仅首个会话）。
   */
  let hookAttempted = false
  function tryRegisterDataClassesOnFirstPrepare() {
    if (hookAttempted) return
    hookAttempted = true
    const fresh = typeof holder.registerDataClasses === 'function' ? holder.registerDataClasses : registerDataClasses
    if (typeof fresh !== 'function') return
    try {
      stats.prepareHookRegistrations += 1
      fresh(diag)
    } catch (error) {
      // 注册失败只是「数据面补丁不生效」（可降级）：绝不把会话打不开。
      diag(`SURFACEBODY-DATA-CLASSES-ERROR ${String(error)}`) //#FSP:0253E
    }
  }

  function prepare(id, options) {
    const session = originalPrepare.call(this, id, options)
    stats.prepared += 1
    // 宿主会话已构造成功 ⇒ `dsh-session-data` 必然已就绪 ⇒ 这是最可靠的注册时机。
    tryRegisterDataClassesOnFirstPrepare()
    try {
      // 0.3.0：seed 可能只在 SessionData（首参）里；否则瘦身补全永不触发。
      const seed = seedOfPrepareArgs(id, options)
      if (seedLooksSlim(seed)) {
        stats.slimSeeds += 1
        const ok = holder.loader.load(session)
        if (ok) stats.loaded += 1
      }
    } catch (error) {
      stats.failed += 1
      diag(`SURFACEBODY-ERROR ${String(error)}`) //#FSP:02808
    }
    return session
  }

  Object.defineProperty(storeProto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  const timer = setInterval(() => {
    if (stats.prepared === 0) return
    const snap = holder.loader.snapshot()
    diag( //#FSP:029F7
      `SURFACEBODY prepared=${stats.prepared} slimSeeds=${stats.slimSeeds}`
      + ` loaded=${stats.loaded} failed=${stats.failed}`
      + ` | nodes=${snap.nodes} replaced=${snap.replaced} cost=${snap.ms}ms`
      + ` prepareHookRegistrations=${stats.prepareHookRegistrations}`,
    )
    stats.prepared = 0
    stats.slimSeeds = 0
    stats.loaded = 0
    stats.failed = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()
  const marker = { originalPrepare, prepare, holder, owner, timer }
  Object.defineProperty(storeProto, PATCHED, {
    value: marker,
    configurable: true,
    enumerable: false,
  })

  diag('SURFACEBODY-ARMED prepare（只给 surface 节点补正文，尾部跨度回盘）') //#FSP:02BC9

  return () => {
    // 只有仍是本次安装的 marker、且 ownership 未被新一代接管时才还原/清 marker。
    if (storeProto[PATCHED] !== marker || marker.owner !== owner) return
    clearInterval(timer)
    if (marker.prepare === storeProto.prepare) {
      Object.defineProperty(storeProto, 'prepare', {
        value: marker.originalPrepare,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    delete storeProto[PATCHED]
    diag('SURFACEBODY stopped') //#FSP:02DA9
  }
}

export { SURFACE_LOADED, seedLooksSlim, seedOfPrepareArgs }
