/**
 * 稀疏会话的装配与拆装：把「帧索引 + 按区间解码 + checkpoint」合成一条加载路径。
 *
 * ## 它解决什么（复审后的真实成本分布）
 *
 * 31 MB / 36,635 条会话，打开首屏的实耗：
 *
 * | 阶段 | 全量路径 | 本模块 |
 * |---|---|---|
 * | 全量解压 + parse | **3,359 ms** | 92 ms（尾 1500 条） |
 * | 构造 `Session` | 82 ms | 82 ms（宿主构造，无法省） |
 * | `toolHistory` 重算 | **351 ms** | 0 ms（checkpoint 注入） |
 * | 其余 fold | 4 ms | 4 ms |
 * | 合计 | **约 3,800 ms** | **约 180 ms** |
 *
 * 内存：`log` 从 36,635 槽全驻留（约 190 MB 堆）降到 2,000 槽（约 10 MB）。
 *
 * ## 关键约束（实测，不是推测）
 *
 * 1. **不能把稀疏数组当 seed 传给 `new Session()`**
 *    抛 `seed event at index 0 is not losslessly JSON-serializable`。
 *    必须先用空 seed 构造，再把 `log` 改成稀疏。
 *
 * 2. **稀疏数组不能用 `structuredClone`**
 *    空洞会被保留，下游 `cloned[0]` 拿 `undefined` 直接崩。所以本模块产出的
 *    `events` 只允许给「按 seq 索引读取」的消费者，不能进 `structuredClone`。
 *
 * 3. **`log.length` 比文件事件数可能多 1**
 *    宿主构造会补一条 `session/end-seed`。加载时必须以 `session.seq` 为准，
 *    不能用文件事件数。
 *
 * 4. **`_lastProcessedSeq` 是惰性的**
 *    `append` 后不立即推进，只有访问 `surface.nodes` 才 fold。自检不能要求它
 *    等于 `log.length - 1`。
 *
 * 5. **`derivedGeneration` 必须一起注入**
 *    否则 `deriveMessages` 重置 `derivedNodes = 0` 并从 0 遍历全部节点读窗口外
 *    `log[seq]` → `reading 'seq'` 崩溃。
 *
 * ## 降级策略
 *
 * 任何一步不符合预期（索引缺失、checkpoint 失效、自检不过），都**退回原实现**，
 * 绝不给半对的结果。降级都有诊断行，便于统计触发率。
 */

import { join, dirname } from 'node:path'
import { FrameIndex } from './scan-index.js'
import { LazyDecoder } from './lazy-decode.js'
import {
  captureCheckpoint,
  applyCheckpoint,
  selfCheck,
  readCheckpoint,
  writeCheckpoint,
  dropCheckpoint,
  fingerprintFile,
  validateCheckpoint,
  deepFreeze,
} from './checkpoint.js'

/** 默认尾部窗口事件数。 */
const DEFAULT_WINDOW = 2000

/**
 * 稀疏会话装配器。
 */
export class LazySessionLoader {
  /**
   * @param {object} options - 选项。
   * @param {number} [options.window] - 尾部窗口事件数。
   * @param {(line: string) => void} [options.diag] - 诊断输出。
   */
  constructor({ window: windowSize = DEFAULT_WINDOW, diag } = {}) {
    this.windowSize = windowSize
    this.diag = diag ?? (() => {})
    /** @type {Map<string, { index: FrameIndex, decoder: LazyDecoder }>} */
    this.entries = new Map()
    this.stats = {
      attempts: 0,
      sparseHits: 0,
      fallbacks: 0,
      checkpointsWritten: 0,
      selfCheckFailures: 0,
      /** `FrameIndex.load()` 返回显式失败的次数（改前与「需重建」混在一起）。 */
      indexLoadFailures: 0,
      /** `readCheckpoint` 返回失败的次数（改前 `undefined`，分不清「没有」与「坏了」）。 */
      checkpointReadFailures: 0,
      /** `writeCheckpoint` 返回失败的次数。 */
      checkpointWriteFailures: 0,
      /** `saveCheckpointFor` 内部失败（保持 boolean 契约，原因记在这里）。 */
      saveCheckpointFailures: 0,
    }
    /**
     * 最近一次显式失败（本模块没有独立 diag 出口时的兜底观察点）。
     *
     * `saveCheckpointFor` 的返回值**必须保持 boolean**：它的唯一调用方
     * `checkpoint-scheduler.js:119` 用 `if (ok)` 计数（那份文件不在本批范围）。
     * 所以失败原因改由这里暴露，见 {@link lazySessionStats}。
     *
     * @type {{ code: string, at: string, detail: string } | undefined}
     */
    this.lastFailure = undefined
  }

  /**
   * 取（或创建）某个会话的索引与解码器。
   *
   * @param {string} logPath - 会话日志路径。
   * @returns {{ index: FrameIndex, decoder: LazyDecoder }} 条目。
   */
  entryFor(logPath) {
    const hit = this.entries.get(logPath)
    if (hit !== undefined) return hit
    const decoder = new LazyDecoder(logPath, { diag: this.diag })
    const index = new FrameIndex(logPath, { diag: this.diag })
    const helpers = decoder.indexHelpers()
    // `FrameIndex.load()` 已改成**三态**（见 `scan-index.js`）：
    //   `'unchanged'` = 命中且有效；`'changed'` = 需要重建（正常）；
    //   `{ ok:false, reason }` = 读/解析/取指纹失败 —— 改前它与「需要重建」
    //   都是 `false`，异常被静默吞掉并当成正常重建。
    const loaded = index.load()
    if (loaded !== 'unchanged') {
      if (typeof loaded === 'object' && loaded !== null && loaded.ok === false) {
        // 失败也要重建（正确性优先），但**必须记账**，不许当成正常命中。
        this.stats.indexLoadFailures += 1
        this.lastFailure = { code: loaded.reason, at: loaded.at ?? 'scan-index.js:FrameIndex.load', detail: String(loaded.cause) }
        this.diag(`LAZY index-load-failed ${loaded.reason} ${String(loaded.cause)}`) //#FSP:01487
      }
      // ## 建索引失败必须**显式失败**（静默丢 seq，2026-12-08 修）
      //
      // 早先无条件 `index.save()`。而 `build()` 在解压失败的帧上写
      // `{ lo: -1, hi: -1, count: 0 }`，这份残索引落盘后，`load()` 只校验
      // `revision` 令牌 —— 文件没变就永远复用它 → 那批帧的 seq **永久
      // 缺失**（`framesFor` 跳过 count===0 的帧，读窗口里整段没有事件），
      // 而且**永不重建**。
      //
      // 现在 `build()` 失败返回 false 且 `ready === false`：这里不落盘、
      // 不缓存 entry，并**抛错**让调用方明确降级（`tryLoad` → 退回原实现，
      // 下次打开会话再试）。绝不用残索引冒充有效索引。
      if (!index.build(helpers.decompress, helpers.summarize)) {
        throw new Error(`index-build-failed ${logPath}`) //#FSP:0182D
      }
      index.save()
    }
    if (index.ready !== true) throw new Error(`index-not-ready ${logPath}`) //#FSP:018AA
    const entry = { index, decoder }
    this.entries.set(logPath, entry)
    return entry
  }

  /**
   * 尝试以稀疏方式装配一个会话。
   *
   * @param {object} options - 参数。
   * @param {string} options.sessionId - 会话 id。
   * @param {string} options.logPath - 会话日志路径。
   * @param {object} options.header - 会话 header。
   * @param {Function} options.Session - 宿主 `Session` 构造器。
   * @param {number} options.inheritedEventCount - 继承前缀长度。
   * @param {object} options.toolHistoryProto - `ToolHistoryProjection` 原型。
   * @returns {{ ok: true, session: object, tailEvents: object[] } | { ok: false, reason: string }} 结果。
   */
  tryLoad({ sessionId, logPath, header, Session, inheritedEventCount, toolHistoryProto }) {
    this.stats.attempts += 1

    let entry
    try {
      entry = this.entryFor(logPath)
    } catch (error) {
      this.stats.fallbacks += 1
      return { ok: false, reason: `index-unavailable ${String(error)}` }
    }
    const { index, decoder } = entry

    const total = index.total()
    if (total < this.windowSize * 2) {
      // 会话太小，窗口化没有意义且风险不值得
      return { ok: false, reason: `too-small events=${total}` }
    }

    // `readCheckpoint` 已改成显式结果：改前「文件不存在 / 读失败 / 内容损坏」
    // 全是 `undefined`，这里一律当成「没有 checkpoint」静默重建。
    // 现在只有**读/解析失败**才算异常并记账；「确实没有」仍是正常的 no-checkpoint。
    const read = readCheckpoint(logPath)
    if (read.ok !== true) {
      // 「文件不存在」是正常状态，沿用改前的 `no-checkpoint` 语义；
      // 读/解析失败才是异常，必须记账并显式返回。
      if (read.reason === 'FSP-CKPT-ABSENT') {
        return { ok: false, reason: 'no-checkpoint' }
      }
      this.stats.checkpointReadFailures += 1
      this.stats.fallbacks += 1
      this.lastFailure = { code: read.reason, at: read.at ?? 'checkpoint.js:readCheckpoint', detail: String(read.cause) }
      this.diag(`LAZY checkpoint-read-failed ${read.reason} ${String(read.cause)}`) //#FSP:0212C
      return { ok: false, reason: `checkpoint-${read.reason}` }
    }
    const state = read.value

    // 失效检测：四层
    let tailFrame
    try {
      const bounds = decoder.frameBounds()
      tailFrame = bounds[bounds.length - 1]
    } catch (error) {
      this.stats.fallbacks += 1
      return { ok: false, reason: `bounds-unavailable ${String(error)}` }
    }
    const lastSeq = index.frames.length > 0 ? index.frames[index.frames.length - 1].hi : undefined
    let current
    try {
      current = fingerprintFile(logPath, tailFrame, index.frames.length, lastSeq)
    } catch (error) {
      this.stats.fallbacks += 1
      return { ok: false, reason: `fingerprint-failed ${String(error)}` }
    }
    const verdict = validateCheckpoint(state, current)
    if (!verdict.valid) {
      this.diag(`LAZY checkpoint-stale id=${state.sessionId ?? sessionId} ${verdict.reasons.join(',')}`) //#FSP:024AD
      return { ok: false, reason: `stale ${verdict.reasons.join(',')}` }
    }

    const logLength = state.logLength
    const keepFrom = Math.max(0, logLength - this.windowSize)

    // 只解尾部窗。
    //
    // 注意上界用 `logLength`：宿主构造可能补过一条 `session/end-seed`，
    // 使 `logLength` 比文件事件数多 1。多解这一条不会出错（索引里没有它，
    // 解出来也只是空），少解则会漏掉窗口内真实事件。
    let tailEvents
    try {
      const frameIdxs = index.framesFor(keepFrom, logLength)
      tailEvents = decoder.readRange(keepFrom, logLength, frameIdxs)
    } catch (error) {
      this.stats.fallbacks += 1
      return { ok: false, reason: `tail-decode-failed ${String(error)}` }
    }
    if (tailEvents.length === 0) {
      this.stats.fallbacks += 1
      return { ok: false, reason: 'tail-empty' }
    }

    // 空构造 → 改稀疏 log → 注入状态
    let session
    try {
      // 继承前缀长度以 checkpoint 记录的真实值为准（它来自上一次全量 fold），
      // 调用方传进来的值只作兜底。fork 会话这个值非 0，用错会让
      // isOwnSeq / ownEvents 全部错位。
      const inherited = typeof state.life?.inheritedEventCount === 'number'
        ? state.life.inheritedEventCount
        : inheritedEventCount
      session = new Session(sessionId, [], header, 'snapshot', inherited, [])
      session.log.length = logLength
      for (let i = 0; i < logLength; i++) session.log[i] = undefined
      for (const event of tailEvents) {
        if (event.seq >= 0 && event.seq < logLength) session.log[event.seq] = event
      }
      session.eventsSnapshot = undefined
      applyCheckpoint(session, state, { proto: toolHistoryProto })

      // 补回宿主构造时自动追加的 `session/end-seed`。
      //
      // 空 seed 构造（`new Session(id, [], ...)`）会在 `types/index.js:571`
      // 追加一条未继承的 `session/end-seed`；我们把 log 改成稀疏时把它清掉了。
      // 它不是文件里的事件（索引里没有），但 `logLength` 已包含它，
      // 所以必须补回去，否则尾窗会留一个空洞。
      //
      // 注意 seq 必须写成它真实的槽位号：直接用探针事件的话 `seq` 是 0，
      // 会让快照末条 seq 错位（实测差异就出在这里）。
      //
      // `time` 用探针构造时刻（`Date.now()`）。**这必然与参照不同**，且不可消除：
      // 实测拿同一份输入连续构造两次 Session，`session/end-seed.time` 每次都不同
      // （宿主在构造时取 `Date.now()`）。除 `time` 外两次构造逐字节相同，
      // 而这条事件的 `time` 没有语义（`data: {}`，只标记 seed 边界）。
      //
      // ## 只填**空洞**（`undefined`）槽位（静默丢数据，2026-12-08 修）
      //
      // 早先的循环无条件写 `session.log[seq] = 伪 end-seed`。只要有
      // `lastIndexedSeq < logLength - 1`，**每一个**槽位都被覆写 —— 包括
      // 已经从磁盘解出来的真事件（尾窗解码会覆盖 `[keepFrom, logLength)`，
      // 索引尾部则覆盖到 `lastIndexedSeq`，两者之间/之后可能已有真身）。
      // 覆写后真事件变成 `{type:'session/end-seed', data:{}}`，正文**永久
      // 消失**，而且 seq 仍然密集，`selfCheck` / `seq-mismatch` 全都不抛，
      // 没有任何信号。
      //
      // 补 `end-seed` 的唯一目的是「别让尾窗留一个空洞」。所以判据就是
      // 空洞本身：已有值的槽位**一律不动**（它要么是磁盘真身，要么是索引
      // 尾部之后真实存在的 `session/end-seed`）。
      const lastIndexedSeq = index.frames.length > 0
        ? index.frames[index.frames.length - 1].hi
        : -1
      if (lastIndexedSeq >= 0 && lastIndexedSeq < logLength - 1) {
        const probe = new Session(sessionId, [], header, 'snapshot', inherited, [])
        const template = probe.log[probe.log.length - 1]
        if (template !== undefined && template.type === 'session/end-seed') {
          for (let seq = lastIndexedSeq + 1; seq < logLength; seq++) {
            if (session.log[seq] !== undefined) continue
            session.log[seq] = deepFreeze({
              type: template.type,
              seq,
              time: template.time,
              data: template.data,
            })
          }
        }
      }
    } catch (error) {
      this.stats.fallbacks += 1
      return { ok: false, reason: `assemble-failed ${String(error)}` }
    }

    // 自检：注入必须真的生效
    const check = selfCheck(session, keepFrom)
    if (!check.ok) {
      this.stats.selfCheckFailures += 1
      this.diag(`LAZY selfcheck-failed id=${sessionId} ${check.problems.join(' | ')}`) //#FSP:037D2
      return { ok: false, reason: `selfcheck ${check.problems.join(',')}` }
    }

    // seq 必须与 checkpoint 一致，否则说明整个装配错位
    if (session.seq !== state.seq) {
      this.stats.selfCheckFailures += 1
      this.diag(`LAZY seq-mismatch id=${sessionId} got=${session.seq} expect=${state.seq}`) //#FSP:0391E
      return { ok: false, reason: `seq-mismatch ${session.seq}!=${state.seq}` }
    }

    this.stats.sparseHits += 1
    this.diag( //#FSP:039FB
      `LAZY sparse id=${sessionId.slice(0, 16)} total=${logLength}`
      + ` keep=${logLength - keepFrom} cleared=${logLength - tailEvents.length}`,
    )

    // 装兜底读取：稀疏 log 的窗口外槽位是 undefined，
    // 必须让 eventAt / snapshotEvents 能按需从磁盘补。
    const fallback = installHoleFallback(Session, {
      decoder,
      index,
      keepFrom,
      windowSize: this.windowSize,
      diag: this.diag,
    })
    if (fallback !== undefined) fallback.attach(session)

    return { ok: true, session, tailEvents, entry }
  }

  /**
   * 为某个已 fold 到末尾的会话写 checkpoint。
   *
   * ## 返回形态：**保持 boolean**（唯一例外，理由见下）
   *
   * 改前 4 处 `return false` 把四种不同失败折叠成同一个「没写成」：
   * 取条目失败 / 帧边界不可用 / 指纹失败 / 捕获或写盘失败。
   *
   * 改后仍然返回 boolean，但**每次失败都带唯一码进 {@link lazySessionStats}
   * 与 `this.lastFailure`**（并在有 diag 时打一行）。
   *
   * ⚠️ 为什么不改成对象：唯一调用方 `checkpoint-scheduler.js:119-121` 用
   * `const ok = ...; if (ok) written++ else failed++`。返回对象会让 `if (ok)`
   * **恒真**，把失败静默计成成功 —— 那是比现在更坏的静默错误，而那份文件
   * 不在本批可改范围。所以显式化走统计出口，而不是改返回类型。
   *
   * @param {object} options - 参数。
   * @param {object} options.session - `Session` 实例（fold 必须已推进）。
   * @param {string} options.logPath - 会话日志路径。
   * @returns {boolean} 是否写入成功。
   */
  saveCheckpointFor({ session, logPath }) {
    let entry
    try {
      entry = this.entryFor(logPath)
    } catch (error) {
      return this.#saveFailed('FSP-LAZY-SAVE-ENTRY', 'lazy-session.js:saveCheckpointFor', error)
    }
    const { index, decoder } = entry
    const keepFrom = Math.max(0, session.log.length - this.windowSize)
    let tailFrame
    try {
      const bounds = decoder.frameBounds()
      tailFrame = bounds[bounds.length - 1]
    } catch (error) {
      return this.#saveFailed('FSP-LAZY-SAVE-BOUNDS', 'lazy-session.js:saveCheckpointFor', error)
    }
    const lastSeq = index.frames.length > 0 ? index.frames[index.frames.length - 1].hi : undefined
    let current
    try {
      current = fingerprintFile(logPath, tailFrame, index.frames.length, lastSeq)
    } catch (error) {
      return this.#saveFailed('FSP-LAZY-SAVE-FINGERPRINT', 'lazy-session.js:saveCheckpointFor', error)
    }
    let state
    try {
      state = captureCheckpoint(session, {
        keepFrom,
        identity: current.identity,
        frameCount: current.frameCount,
        tailHash: current.tailHash,
      })
    } catch (error) {
      return this.#saveFailed('FSP-LAZY-SAVE-CAPTURE', 'lazy-session.js:saveCheckpointFor', error)
    }
    state.lastSeq = current.lastSeq
    const written = writeCheckpoint(logPath, state)
    if (written.ok !== true) {
      // `writeCheckpoint` 已改成显式结果；改前这里是 `if (ok)`，
      // 新形态下对象恒 truthy —— 必须判 `.ok`，否则失败会被计成成功。
      return this.#saveFailed(written.reason, written.at ?? 'checkpoint.js:writeCheckpoint', written.cause)
    }
    this.stats.checkpointsWritten += 1
    return true
  }

  /**
   * 记一次 `saveCheckpointFor` 失败（本模块**唯一**的失败记账入口）。
   *
   * 保持返回 `false` 是为了不破坏 `checkpoint-scheduler.js` 的 boolean 契约；
   * 失败原因由 `stats.saveCheckpointFailures` + `lastFailure` 暴露。
   *
   * @param {string} code - 原因码。
   * @param {string} at - 位置（`文件:函数名`）。
   * @param {unknown} cause - 原始异常 / 上游失败结果。
   * @returns {false} 恒为 `false`。
   */
  #saveFailed(code, at, cause) {
    this.stats.saveCheckpointFailures += 1
    this.stats.fallbacks += 1
    this.lastFailure = { code, at, detail: cause instanceof Error ? cause.message : String(cause) }
    this.diag(`LAZY save-checkpoint-failed ${code} ${cause instanceof Error ? cause.message : String(cause)}`) //#FSP:04A24
    return false
  }

  /**
   * 丢弃某个会话的 checkpoint。
   *
   * @param {string} logPath - 会话日志路径。
   * @returns {void}
   */
  invalidate(logPath) {
    dropCheckpoint(logPath)
  }

  /**
   * 释放某个会话占用的文件字节与窗口（会话关闭时调用）。
   *
   * @param {string} logPath - 会话日志路径。
   * @returns {void}
   */
  release(logPath) {
    const entry = this.entries.get(logPath)
    if (entry === undefined) return
    entry.decoder.release()
    this.entries.delete(logPath)
  }

  /**
   * 清空所有条目（插件卸载时）。
   *
   * @returns {void}
   */
  releaseAll() {
    for (const entry of this.entries.values()) entry.decoder.release()
    this.entries.clear()
  }

  /**
   * 统计快照。
   *
   * @returns {object} 计数。
   */
  snapshot() {
    return { ...this.stats }
  }

  /**
   * 重置统计（定时器输出后调用）。
   *
   * @returns {void}
   */
  resetStats() {
    this.stats.attempts = 0
    this.stats.sparseHits = 0
    this.stats.fallbacks = 0
    this.stats.selfCheckFailures = 0
    this.stats.checkpointsWritten = 0
  }
}

/**
 * 「这条 seq 读不出来」的**显式**哨兵（`undefined` 不够，见下）。
 *
 * ## 为什么必须与 `undefined` 区分（静默丢数据，2026-12-08 修）
 *
 * 窗口外槽位按需回盘有三条失败路径，早先全部返回 `undefined`：
 *   1. 块解码抛错（`decoder.readRange` 抛，原样 `catch { return undefined }`）；
 *   2. 解码"成功"但目标 seq 不在解出的块里（`cache.get(seq)` 为 undefined）；
 *   3. `seq >= keepFrom` 但那个槽位本来就是洞（宿主补的 `session/end-seed`
 *      之外的空槽）。
 *
 * `snapshotEvents` 拿到 `undefined` 后**直接塞进结果数组**再
 * `Object.freeze(out)`。下游两条路都出事：
 *   - 直接读 `event.type` → `TypeError: Cannot read properties of undefined`；
 *   - 逐条判空跳过 → **静默少事件**（数组长度对、内容缺，最难发现）。
 *
 * 所以失败必须显式化：`read` 返回这个哨兵，`snapshotEvents` 见到它就
 * **整段退回宿主原始实现**（`originalSnapshot`），绝不把自己造的
 * `undefined` 冻进结果。`eventAt` 单独读一条时没有「整段」可退，退回
 * `undefined` 是宿主原生语义（宿主 `eventAt` 本来就可能返回 undefined），
 * 但**不是**本模块伪造的空洞。
 *
 * @type {Readonly<{ missing: true }>}
 */
export const LAZY_MISSING = Object.freeze({ missing: true })

/**
 * 给 `Session` 原型装「空洞兜底」读取。
 *
 * ## 为什么必须有
 *
 * 稀疏 `log` 在窗口外是 `undefined`。宿主有两处直接按 seq 索引：
 *
 * | 位置 | 宿主写法 |
 * |---|---|
 * | `eventAt(seq)` | `return this.log[seq]` |
 * | `snapshotEvents(from,to)` | `this.log.slice(from,to)` |
 *
 * 此外 `SurfaceManager.planSurfaceEvent` 还有四处闭包直读 `events[index]`
 * （`assertDeveloperHeader` / `assertToolResultRewrite` /
 * `assertSystemHeadRewrite` / `deriveMessages`），这些**绕不过**，所以
 * 窗口下界必须覆盖它们引用的 seq（由 `computeKeep` 在捕获侧保证）。
 *
 * ## 为什么用原型
 *
 * 稀疏会话可能同时有多个实例（同一会话被重开）。装原型只做一次，
 * 未窗口化的会话走 `stateOf === undefined` 的快速透传，零影响。
 *
 * @param {Function} Session - 宿主 `Session` 构造器。
 * @param {object} deps - 依赖。
 * @param {object} deps.decoder - `LazyDecoder`。
 * @param {object} deps.index - `FrameIndex`。
 * @param {number} deps.keepFrom - 尾部窗起点（该 seq 及之后都在内存里）。
 * @param {number} deps.windowSize - 窗口大小。
 * @param {function} [deps.diag] - 诊断输出。
 * @returns {void}
 */
function installHoleFallback(Session, { decoder, index, keepFrom, windowSize, diag }) {
  const proto = Session.prototype
  const PATCHED = Symbol.for('dsh.sessionFirstpaint.lazyHoleFallback')
  const STATE = Symbol.for('dsh.sessionFirstpaint.lazyWindow')

  // 幂等：原型只装一次；keepFrom 通过实例上的 STATE 读，避免多会话互相覆盖
  if (proto[PATCHED] === undefined) {
    const originalEventAt = proto.eventAt
    const originalSnapshot = proto.snapshotEvents
    if (typeof originalEventAt !== 'function' || typeof originalSnapshot !== 'function') {
      diag?.('LAZYHOLE skip eventAt/snapshotEvents-not-found')
      return
    }

    proto.eventAt = function eventAt(seq) {
      const hit = originalEventAt.call(this, seq)
      if (hit !== undefined) return hit
      const st = this[STATE]
      if (st === undefined) return hit
      if (typeof seq !== 'number' || seq < 0 || seq >= this.log.length) return hit
      if (seq >= st.keepFrom) return hit
      const read = st.read(seq)
      // 读不出来 → 退回宿主语义（undefined），不把哨兵对象漏给调用方。
      return read === LAZY_MISSING ? undefined : read
    }

    proto.snapshotEvents = function snapshotEvents(fromSeq, toSeqExclusive) {
      const st = this[STATE]
      if (st === undefined) return originalSnapshot.call(this, fromSeq, toSeqExclusive)
      const total = this.log.length
      const from = fromSeq ?? 0
      const to = toSeqExclusive ?? total
      // 快速路径：整段都在尾部窗内
      if (from >= st.keepFrom) return originalSnapshot.call(this, fromSeq, toSeqExclusive)
      // 需要窗口外：把缺失区间按块补齐（每块 windowSize，避免一次解太多）
      const out = new Array(Math.max(0, to - from))
      for (let seq = from; seq < to; seq++) {
        const direct = this.log[seq]
        if (direct !== undefined) { out[seq - from] = direct; continue }
        const read = st.read(seq)
        // ## 任何一条补不到就**整段退回宿主原始实现**（静默丢数据，2026-12-08 修）
        //
        // 早先这里写 `out[seq - from] = st.read(seq)`，而 `read` 在三条失败
        // 路径上返回 `undefined` → 结果数组里被**冻进** undefined（长度还是
        // 对的，所以看着"成功"）。下游读 `event.type` 直接 TypeError，或者
        // 逐条判空时**静默少事件**。
        //
        // 本模块的契约是「绝不给半对的结果」（见文件头「降级策略」）。所以
        // 一条补不到就整段回退到宿主原生 `snapshotEvents`：慢一次、
        // 但语义就是宿主自己的（含空洞也是宿主既有行为），绝不伪造。
        if (read === LAZY_MISSING) return originalSnapshot.call(this, fromSeq, toSeqExclusive)
        out[seq - from] = read
      }
      return Object.freeze(out)
    }

    Object.defineProperty(proto, PATCHED, { value: true, configurable: true, enumerable: false })
  }

  // 实例上挂窗口状态（每个稀疏会话各自的 keepFrom 与解码器）
  return {
    /**
     * 把状态挂到某个稀疏 Session 实例上。
     *
     * @param {object} session - 稀疏 Session。
     * @returns {void}
     */
    attach(session) {
      const cache = new Map()
      Object.defineProperty(session, STATE, {
        value: {
          keepFrom,
          /**
           * 按 seq 读一条（带块缓存）。
           *
           * **读不出来返回 {@link LAZY_MISSING}，不是 `undefined`**：
           * `undefined` 会被 `snapshotEvents` 冻进结果数组，下游要么
           * `event.type` TypeError，要么逐条判空时静默少事件。
           *
           * @param {number} seq - 事件 seq。
           * @returns {object | typeof LAZY_MISSING} 事件或显式缺失哨兵。
           */
          read(seq) {
            const hit = cache.get(seq)
            if (hit !== undefined) return hit
            // 找块起点：按 windowSize 对齐，避免逐条解压
            const blockFrom = Math.max(0, seq - (seq % Math.max(1, windowSize)))
            const blockTo = Math.min(keepFrom, blockFrom + Math.max(1, windowSize))
            let events
            try {
              events = decoder.readRange(blockFrom, blockTo, index.framesFor(blockFrom, blockTo))
            } catch {
              // 块解码失败：显式缺失（调用方决定回退/回落，绝不静默当"没有"）。
              return LAZY_MISSING
            }
            // 解码"成功"但形状不对同样是失败（下面 `for...of` 会抛，必须挡在这里）。
            if (!Array.isArray(events)) return LAZY_MISSING
            for (const event of events) {
              if (typeof event?.seq === 'number') cache.set(event.seq, event)
            }
            // 缓存不无限增长
            if (cache.size > windowSize * 4) {
              const keys = [...cache.keys()]
              for (let i = 0; i < keys.length - windowSize * 2; i++) cache.delete(keys[i])
            }
            const found = cache.get(seq)
            // seq 不在解出的块里（或该槽位本来就是洞）：显式缺失，不是 `undefined`。
            return found === undefined ? LAZY_MISSING : found
          },
        },
        writable: false,
        configurable: true,
        enumerable: false,
      })
    },
  }
}

/**
 * 从会话日志路径推导出「会话目录」。
 *
 * @param {string} logPath - 日志文件路径。
 * @returns {string} 会话目录。
 */
export function sessionDirOf(logPath) {
  return dirname(logPath)
}

/**
 * 读一个 `LazySessionLoader` 的统计快照。
 *
 * 本模块**没有独立 diag 出口**（`diag` 由构造方注入，可能被关掉），
 * 所以显式失败必须能从函数导出里读到：
 *   - `stats.*Failures`：各类失败次数；
 *   - `lastFailure`：最近一次的 `{ code, at, detail }`。
 *
 * `saveCheckpointFor` 的返回值仍是 boolean（唯一调用方
 * `checkpoint-scheduler.js` 依赖），失败原因只能从这里看。
 *
 * @param {LazySessionLoader} loader - 加载器实例。
 * @returns {{ stats: object, lastFailure: { code: string, at: string, detail: string } | undefined }} 统计快照。
 */
export function lazySessionStats(loader) {
  if (loader === null || typeof loader !== 'object' || loader.stats === undefined) {
    return { stats: undefined, lastFailure: undefined }
  }
  const last = loader.lastFailure
  return {
    stats: { ...loader.stats },
    lastFailure: last === undefined ? undefined : { ...last },
  }
}

export { DEFAULT_WINDOW }
