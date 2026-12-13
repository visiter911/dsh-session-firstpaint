/**
 * `baseSeq` 能力（阶段 A：只加能力，行为零变化）。
 *
 * ## 要解决的问题
 *
 * 实测某会话 54,942 事件占 **169.47 MB** 堆，而 `surface.nodes` 只有 **4 KB**
 * —— 100% 的内存在 `session.log` 那个事件数组上。
 *
 * 但 `Session` 硬性要求 `seq === index` 从 0 连续（`types/index.js:525`），
 * 所以「只加载尾部」会直接抛错：
 *
 *     seed event at index 0 has seq 52000 (expected 0); seed must be contiguous from 0
 *
 * ## 基础设施已经就绪
 *
 * `SurfaceManager` 的 `baseSeq` 参数 **rc.5 就已存在且语义完整**（25 处用法全部
 * 基于 `baseSeq + log.length`），只是 `Session` 构造时硬编码传了 `0`。
 *
 * ## 阶段 A 做什么
 *
 * 给 `Session` 的 `seq` getter 换成「baseSeq + log.length」形态，并给每个实例
 * 挂 `baseSeq = 0`。因为 baseSeq 恒 0，计算结果与 `log.length` 完全相同 ——
 * **行为零变化**。
 *
 * 这一步的价值：把最容易出错的「seq 计算」先改成正确的形态并跑通验证，
 * 阶段 B 只需把 baseSeq 从 0 改成真实窗口起点。
 *
 * ## 安全设计
 *
 * 1. **懒安装**：不主动遍历所有会话（`sessions.get` 只按 id 取）。改为在
 *    `prepare` 返回后给新会话补字段，存量会话在下次被访问时补。
 * 2. **幂等**：原型只替换一次（用 symbol 标记），实例只补一次（`hasOwn`）。
 * 3. **自检**：首次替换原型时，用原 getter 与新 getter 各算一遍，不相等就还原。
 */

import { prototypeWith } from './utils.js'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.baseSeqStageA')

/**
 * 安装 `baseSeq` 能力（阶段 A）。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessions - `ctx.sessions`（`SessionStore`）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installBaseSeq({ sessions, diag }) {
  const proto = prototypeWith(sessions, 'prepare')
  if (proto === undefined) {
    diag('BASESEQ-SKIP prepare-not-found') //#FSP:0083F
    return () => {}
  }

  const originalPrepare = proto.prepare
  const stats = { prepared: 0, seqChecked: 0 }
  let sessionProto
  let originalSeqGetter

  /**
   * 给 session 实例补 `baseSeq = 0`（幂等）。
   *
   * @param {object} session - Session 实例。
   * @returns {void}
   */
  function ensureBaseSeq(session) {
    if (session === null || typeof session !== 'object') return
    if (Object.hasOwn(session, 'baseSeq')) return
    Object.defineProperty(session, 'baseSeq', {
      value: 0,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }

  /**
   * 首次拿到 Session 实例时，把原型上的 `seq` getter 换成 baseSeq 形态。
   *
   * 替换前用原 getter 算一遍、替换后新 getter 算一遍，必须相等才保留。
   * 阶段 A baseSeq=0，两者应当恒等。
   *
   * @param {object} session - 任意 Session 实例（用于定位原型）。
   * @returns {void}
   */
  function patchSeqGetter(session) {
    if (sessionProto !== undefined) return
    const p = Object.getPrototypeOf(session)
    if (p === null) return
    const descriptor = Object.getOwnPropertyDescriptor(p, 'seq')
    if (descriptor?.get === undefined) return

    sessionProto = p
    originalSeqGetter = descriptor.get

    // 替换原型 getter
    Object.defineProperty(p, 'seq', {
      get() {
        const base = Object.hasOwn(this, 'baseSeq') ? this.baseSeq : 0
        return base + this.log.length
      },
      configurable: true,
      enumerable: descriptor.enumerable,
    })

    // 自检：同一个实例上新旧 getter 必须给出相同结果
    ensureBaseSeq(session)
    let ok = true
    try {
      const before = originalSeqGetter.call(session)
      const after = session.seq
      ok = before === after
    } catch {
      ok = false
    }
    if (ok) {
      Object.defineProperty(p, PATCHED, {
        value: { originalGetter: originalSeqGetter },
        configurable: true,
        enumerable: false,
      })
      stats.seqChecked += 1
      diag(`BASESEQ seq-getter 已替换并自检通过（before=after=${session.seq}）`) //#FSP:0106C
    } else {
      // 还原：getter 描述符不能同时带 value 与 get
      Object.defineProperty(p, 'seq', {
        get: originalSeqGetter,
        configurable: true,
        enumerable: descriptor.enumerable,
      })
      sessionProto = undefined
      originalSeqGetter = undefined
      diag('BASESEQ seq-getter 自检不一致，已还原') //#FSP:011FC
    }
  }

  /**
   * 包装 prepare：拿到 Session 后补字段。
   *
   * @param {string | undefined} id - 会话 id。
   * @param {object | undefined} options - 构造选项。
   * @returns {object} Session。
   */
  function prepare(id, options) {
    const session = originalPrepare.call(this, id, options)
    stats.prepared += 1
    ensureBaseSeq(session)
    patchSeqGetter(session)
    return session
  }

  Object.defineProperty(proto, 'prepare', {
    value: prepare,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.prepared === 0) return
    diag(`BASESEQ prepared=${stats.prepared} seqPatched=${stats.seqChecked}`) //#FSP:014BC
    stats.prepared = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  const restore = () => {
    clearInterval(timer)
    if (proto.prepare !== prepare) return
    Object.defineProperty(proto, 'prepare', {
      value: originalPrepare,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    if (sessionProto !== undefined && originalSeqGetter !== undefined) {
      const saved = sessionProto[PATCHED]
      if (saved?.originalGetter !== undefined) {
        Object.defineProperty(sessionProto, 'seq', {
          get: saved.originalGetter,
          configurable: true,
          enumerable: false,
        })
        delete sessionProto[PATCHED]
      }
    }
    diag('BASESEQ restored') //#FSP:017E3
  }
  proto[PATCHED] = restore
  diag('BASESEQ-ARMED baseSeq capability (stage A: baseSeq stays 0)') //#FSP:0182A
  return restore
}
