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
 * 安装两阶段正文补全。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`。
 * @param {object} options.loader - `SurfaceBodyLoader` 实例。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installSurfaceBody({ sessions, loader, diag }) {
  const storeProto = prototypeWith(sessions, 'prepare')
  if (storeProto === undefined) {
    diag('SURFACEBODY-SKIP prepare-not-found') //#FSP:01398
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
  if (existing !== undefined) {
    if (existing.holder !== undefined) existing.holder.loader = loader
    else existing.loader = loader
    return () => {}
  }

  const originalPrepare = storeProto.prepare
  const holder = { loader }
  const stats = { prepared: 0, slimSeeds: 0, loaded: 0, failed: 0 }

  function prepare(id, options) {
    const session = originalPrepare.call(this, id, options)
    stats.prepared += 1
    try {
      if (seedLooksSlim(options?.seed)) {
        stats.slimSeeds += 1
        const ok = holder.loader.load(session)
        if (ok) stats.loaded += 1
      }
    } catch (error) {
      stats.failed += 1
      diag(`SURFACEBODY-ERROR ${String(error)}`) //#FSP:018DC
    }
    return session
  }

  Object.defineProperty(storeProto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  Object.defineProperty(storeProto, PATCHED, {
    value: { originalPrepare, prepare, holder },
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.prepared === 0) return
    const snap = holder.loader.snapshot()
    diag( //#FSP:01ADF
      `SURFACEBODY prepared=${stats.prepared} slimSeeds=${stats.slimSeeds}`
      + ` loaded=${stats.loaded} failed=${stats.failed}`
      + ` | nodes=${snap.nodes} replaced=${snap.replaced} cost=${snap.ms}ms`,
    )
    stats.prepared = 0
    stats.slimSeeds = 0
    stats.loaded = 0
    stats.failed = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  diag('SURFACEBODY-ARMED prepare（只给 surface 节点补正文，尾部跨度回盘）') //#FSP:01C77

  return () => {
    clearInterval(timer)
    const marker = storeProto[PATCHED]
    if (marker !== undefined && marker.prepare === storeProto.prepare) {
      Object.defineProperty(storeProto, 'prepare', {
        value: marker.originalPrepare,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    delete storeProto[PATCHED]
    diag('SURFACEBODY stopped') //#FSP:01E65
  }
}

export { SURFACE_LOADED, seedLooksSlim }
