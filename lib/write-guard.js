/**
 * 磁盘写入防护：**绝不允许把正文被清空的事件写进会话文件。**
 *
 * ## 为什么必须有这一层
 *
 * `lib/slim-memo.js` 会把 `coldLogMemo` 里的事件正文清空（换占位空文本）。
 * 而宿主的写盘路径（persistence-jsonl:2921 `persistBatch` 等）接收的是
 * **调用方传来的一批事件**，如果那批事件来自被瘦身的 `session.log`，
 * 空正文就会被写进 `session.v4.jsonl.zstd` —— **永久数据损坏**。
 *
 * 会话文件是用户不可再生的资产（实测铁律：分帧结构、seq 密集、不能整份重压）。
 * 一旦写坏，恢复极难。所以宁可在写盘前多花一次回盘，也不能冒这个风险。
 *
 * ## 实测的写盘路径（4 条）
 *
 * | 入口 | 用途 | 风险 |
 * |---|---|---|
 * | `persistBatch` | 常规 append / 首次 materialize | **高**（`appendUnstoredSuffix` 会传 `session.log` 切片） |
 * | `persistHeader` | 空会话落盘（`events` 恒为 `[]`） | 无 |
 * | `materialize` | 原子重写整份 | **高**（若是重写已有会话） |
 * | `truncateTornTail` | 截断撕裂尾帧 | 无（只截断） |
 *
 * 只防护前两类有风险的。
 *
 * ## 怎么防
 *
 * 写盘前逐条检查：如果发现「正文是占位空文本」的事件，先用 `RangeReader`
 * 从磁盘读回该 seq 的真实事件替换。读不到就把该事件从批次里剔除并告警
 * （宁可少写一条，不可写坏一条）。
 *
 * ## 成本
 *
 * 只在「批次里真的有占位事件」时才回盘。正常发消息的批次是 1–2 条新事件，
 * 不含占位，所以零成本。只有 `appendUnstoredSuffix` 那种「批量补写历史」
 * 才会触发，而那种情形本来就不该发生（`storedCount` 应等于已有条数）。
 */

import { createRangeReader, rangeReadMetaOf } from './range-reader.js'
import { compactWriteHint, isCompactLogContainer, isDenseEventContainer } from './compact-view.js'
import {
  isNonEmptyPayloadValue,
  isStrongShellEvidence,
  isWeakShellEvidence,
  PAYLOAD_SURFACE_KNOWN_REAL,
  PAYLOAD_SURFACE_UNKNOWN,
  notePayloadUnjudged,
  payloadSurfaceOf,
  payloadValueAt,
  shellEvidenceOf,
} from './shell-shape.js'
import {
  hasSyntheticId,
  isSkeletonEvent,
  isSlimmedEvent,
  provenanceOf,
  skeletonSourceOf,
} from './slim-events.js'
import { AsyncLocalStorage } from 'node:async_hooks'
// issue #17：超时重试的「已提交」判定需要**结构化相等**（盘上事件是 JSON 往返后的形状，
// 内存批次可能带 undefined/键序差异，不能只比 seq）。
import { isDeepStrictEqual } from 'node:util'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.writeGuard')

/**
 * #9.2："这一层是本插件的包装"的**稳定跨模块标记**（`Symbol.for`，热重载后新旧都认得）。
 *
 * 只为"数层 / 判链"服务：不存任何闭包引用，挂在包装函数上（`Symbol` 键不可枚举，
 * 不影响 `Function` 自身属性枚举，也不进 `JSON.stringify`）。
 */
/**
 * W16 层标记（**canonical**）：与 `index.js` 的 `LAYER` 同一个 `Symbol.for`。
 *
 * 用户 P2：两处曾用不同键（write-guard 用 `...writeGuard.layer`，index 用
 * `...writeGuardLayer`）→ HMR apply-before-dispose 时旧外层的 `layerChainContains`
 * 沿 `LAYER.inner` 走到新的 write-guard 内层就断了 → 认不出自己仍在链上，
 * 打 DETACH-LOST 且不还原旧层。现在统一到 index 已有的键，并在本层写入
 * `{ id, inner, installedAt }` 供任一侧遍历。
 */
const PATCHED_LAYER = Symbol.for('dsh.sessionFirstpaint.writeGuardLayer')
/**
 * 旧键兼容（历史 write-guard 版本写的是 boolean）：只读识别，不再作为唯一事实。
 * 新代码同时写 `PATCHED_LAYER`（对象，带 inner）和这个键（true），新旧读者都能认。
 */
const LEGACY_PATCHED_LAYER = Symbol.for('dsh.sessionFirstpaint.writeGuard.layer')

/** 安装层序号（仅诊断）。 */
let writeGuardLayerSeq = 0

/**
 * 读一个函数上的层标记（canonical 优先，legacy 兼容）。
 * @param {Function} fn - 包装函数。
 * @returns {unknown} 标记值（对象/true/undefined）。
 */
function layerMarkOf(fn) {
  if (typeof fn !== 'function') return undefined
  const canonical = fn[PATCHED_LAYER]
  if (canonical !== undefined) return canonical
  return fn[LEGACY_PATCHED_LAYER]
}

/**
 * 该标记是否表示「本插件的一层」（对象或历史 boolean）。
 * @param {unknown} mark - 标记值。
 * @returns {boolean} 是否本插件层。
 */
function isOurLayerMark(mark) {
  return mark === true || (mark !== null && typeof mark === 'object')
}

/** P0-1：vendor 给有损产物打的跨克隆标记（与 slim-events 同源）。 */
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
/** P0-1：`SFP-WRITE-SHELL-MINIMAL-REFETCH` 只打一次。 */
let writeShellMinimalRefetchLogged = false

/** W7（2026-12-13）：`SFP-WRITE-EVIDENCE-THREW` 只打一次（判据抛错 **按壳处理**）。 */
let evidenceThrewLogged = false

/** W4（2026-12-13）：`SFP-WRITE-PTC-EMPTY-REFETCH` 只打一次。 */
let writePtcEmptyRefetchLogged = false

/** W2（2026-12-13）：`SFP-WRITE-WEAK-ONLY-PASS` 只打一次（仅弱证据 → 不回盘）。 */
let shellShapeWeakOnlyLogged = false

/** W10（2026-12-14）：`SFP-WRITE-SOURCE-CONFLICT` 只打一次（多来源打架时高优先级胜）。 */
let writeSourceConflictLogged = false

/**
 * W12（2026-12-14）：**写链已失效**的会话 id（模块级，跨实例/热重载共享）。
 *
 * 加入条件：看门狗超时 —— 上一批的 `writeOnce()` 可能仍在写，此时放行下一批就会
 * 同会话并发写（同 seq 内容一变即 `SFP-COMPACT-PUSH-CONFLICT`）。
 * 有上界：超限按 FIFO 丢最旧（丢掉的会话退回普通串行语义，仍不会并发）。
 */
const invalidatedChains = new Set()
const INVALIDATED_CHAIN_LIMIT = 64

// ==================== 复核残余妥协修复（2026-12-15）：unsettled 写 latch ====================
//
// 看门狗超时只让**上层**返回；底层 `work`（真正调宿主 persistBatch/materialize 的
// Promise）仍可能在飞。两个残余缺口都源自这里：
//   1. 旧 `resetWriteChain` 只清标记 → reset 后新写可与旧写并发；
//   2. `invalidatedChains` 的 FIFO 上限 64 会淘汰旧会话标记，即使它的底层写仍未 settle
//      → 静默取消 fail-closed。
//
// 现在按会话跟踪「unsettled work 计数」：`reset` 在有 unsettled 时拒绝清标记；FIFO
// 淘汰跳过 unsettled 会话；若 64 条全是 unsettled（无法安全淘汰），进入 overflow
// 全局 fail-closed（拒绝一切新写链入链，直至有工作 settle 后可再淘汰）。条目在 work
// settle 时自动删除，常驻内存有界于「当前在飞的写数 × 每会话常数」。
const unsettledChainWork = new Map()
let invalidatedChainOverflow = false
/**
 * 已显式收到 reset 但底层写仍未 settle 的会话（pending reset）。
 *
 * `session/created` 可能只发生一次：若当时旧 work 还在飞，reset 只能返回 false；
 * 没有该集合的话，旧 work 稍后 settle 时用户已收不到第二次事件，会话会永久锁死。
 * 现在：reset 在 unsettled 时登记到这里；`chainWorkEnd` 在计数归零后自动清
 * `invalidatedChains` 中该会话的标记（仅显式 reset 登记过的会话）。
 */
const pendingChainResets = new Set()
/** 最近一次安装的 diag（模块级 reset 诊断用；未安装时可无）。 */
let lastInstallDiag
/** `SFP-WRITE-CHAIN-RESET-BLOCKED` 只打一次（计数每次都加）。 */
let resetChainBlockedLogged = false
/** `SFP-WRITE-CHAIN-RESET-PENDING` / `-PENDING-DONE` 各只打一次。 */
let resetChainPendingLogged = false
let resetChainPendingDoneLogged = false

/**
 * 记录某会话开始了一段未 settle 的底层写。
 * @param {string} id - 会话 id。
 * @returns {void}
 */
function chainWorkBegin(id) {
  if (typeof id !== 'string' || id === '') return
  let bucket = unsettledChainWork.get(id)
  if (bucket === undefined) {
    bucket = { count: 0, orphaned: false }
    unsettledChainWork.set(id, bucket)
  }
  bucket.count += 1
}

/**
 * 记录某会话一段底层写 settle（成功/失败都算）。bucket 清空即删除（泄漏防线）。
 * @param {string} id - 会话 id。
 * @returns {void}
 */
function chainWorkEnd(id) {
  if (typeof id !== 'string' || id === '') return
  const bucket = unsettledChainWork.get(id)
  if (bucket === undefined) return
  bucket.count -= 1
  if (bucket.count > 0) return
  unsettledChainWork.delete(id)
  // pending reset：只有显式 reset（session/created 路径）登记过、且此刻未 settle 写已清零，才自动完成。
  if (pendingChainResets.delete(id)) {
    const removed = invalidatedChains.delete(id)
    if (lastInstallStats !== undefined) {
      lastInstallStats.writeChainResetPendingCompleted = (lastInstallStats.writeChainResetPendingCompleted ?? 0) + 1
    }
    if (!resetChainPendingDoneLogged && typeof lastInstallDiag === 'function') {
      resetChainPendingDoneLogged = true
      lastInstallDiag(
        `SFP-WRITE-CHAIN-RESET-PENDING-DONE id=${String(id).slice(0, 16)} removed=${removed === true ? 1 : 0}`
        + ' at=lib/write-guard.js:chainWorkEnd（旧 work 已 settle → 自动完成此前显式 reset，清除失效标记）',
      )
    }
  }
  // 有工作 settle 后可能腾出可淘汰条目 → 尝试解除 overflow（fail-closed 只持续到可安全淘汰）。
  if (invalidatedChainOverflow) trimInvalidatedChains(lastInstallStats, lastInstallDiag)
}

/**
 * 该会话是否仍有底层写未 settle。
 * @param {string} id - 会话 id。
 * @returns {boolean} 有未 settle 工作则为 true。
 */
function chainWorkUnsettled(id) {
  const bucket = unsettledChainWork.get(id)
  return bucket !== undefined && bucket.count > 0
}

// ==================== issue #17（2026-12-16）：超时重试的 late-commit suspicion ====================
//
// ## 事故（GitHub issue #17，宿主 0.3.0-rc.2 / 插件 0.5.9）
//
// 看门狗 5 s 超时只让**上层**返回错误；底层 originalPersistBatch 仍可能在飞，并且
// **很可能已经写成功**（appendLines 连 fsync 都做完了，只是返回得比 5 s 慢）。
// 宿主收到 reject → 它认为这批没落盘（cursor 不前进）→ 之后**重试同一批**（同 seq）。
// 此时插件的「失效标记」若已被 resetWriteChain（会话重开）清掉，重试就会把
// seq 88–91 **再追加一遍** → 盘上出现 88,89,90,91,88,... → 宿主 assertContiguous
// 报 seq 不连续 → 「会话打不开」。
//
// ## 为什么不能靠 invalidatedChains 兜住
//
// 它表达的是「上一批可能**仍在写**」，不是「上一批可能**已经写完**」。前者需要拒绝并发，
// 后者需要**幂等**：并发已经结束（work 已 settle），重试是合法的，但不能再追加一次。
//
// ## 做法
//
// 超时时记下这一批的 seq 范围（嫌疑）；**下一次同会话的追加写**（不论失效标记是否已清）
// 在真正调用宿主之前，用一次**连续区间读**（≤ LATE_VERIFY_MAX_EVENTS 条的尾段，不是分块
// 全读前缀）确认这些 seq 是否已在盘上且逐条相等：
//
//   - 全部已提交且相等 → **跳过写盘并返回成功**（等价于宿主那次写成功了）；
//   - 全部不在盘上      → 超时那批其实失败了，清嫌疑、正常写；
//   - 内容不同 / 只提交了一部分 / 读不出来 → **fail-closed 拒写**（新码，绝不复写）；
//   - seq 区间不重叠     → 宿主已越过这批（例如从盘重新加载过）→ 清嫌疑、正常写。
//
// 嫌疑只在**超时路径**产生，正常写零额外读盘、零额外分配（一次 Map.get）。
/** 超时批次嫌疑：id → { firstSeq, lastSeq, count, at }（模块级，跨实例/热重载共享）。 */
const lateCommitSuspicion = new Map()
const LATE_SUSPICION_LIMIT = 64
/** 嫌疑有效期：超过即视为「宿主早已越过这批」，不再检查（有界，防长期驻留）。 */
const LATE_SUSPICION_TTL_MS = 10 * 60 * 1000

/**
 * 记一次「这一批可能已经在盘上」的嫌疑（看门狗超时时调用）。
 *
 * @param {string} id - 会话 id。
 * @param {unknown} events - 超时那一批的入参事件（只取首/末 seq，不持有引用）。
 * @returns {void}
 */
function recordLateCommitSuspicion(id, events) {
  try {
    if (typeof id !== 'string' || id === '') return
    if (events === null || typeof events !== 'object') return
    const count = typeof events.length === 'number' ? events.length : 0
    if (count === 0) return
    const firstSeq = events[0]?.seq
    const lastSeq = events[count - 1]?.seq
    if (typeof firstSeq !== 'number' || typeof lastSeq !== 'number') return
    lateCommitSuspicion.delete(id)
    lateCommitSuspicion.set(id, { firstSeq, lastSeq, count, at: Date.now() })
    while (lateCommitSuspicion.size > LATE_SUSPICION_LIMIT) {
      const oldest = lateCommitSuspicion.keys().next().value
      if (oldest === undefined) break
      lateCommitSuspicion.delete(oldest)
    }
  } catch {
    // 记账失败不影响超时语义（最坏退化成「没有嫌疑」= 旧行为）。
  }
}

/**
 * 取该会话的超时嫌疑（过期即丢）。
 * @param {string} id - 会话 id。
 * @returns {{firstSeq: number, lastSeq: number, count: number, at: number} | undefined} 嫌疑。
 */
function lateSuspicionOf(id) {
  const entry = lateCommitSuspicion.get(id)
  if (entry === undefined) return undefined
  if (Date.now() - entry.at > LATE_SUSPICION_TTL_MS) {
    lateCommitSuspicion.delete(id)
    return undefined
  }
  return entry
}

/**
 * 清掉该会话的超时嫌疑（已确认「那批没落盘」或「宿主已越过」时调用）。
 * @param {string} id - 会话 id。
 * @returns {void}
 */
function clearLateCommitSuspicion(id) {
  lateCommitSuspicion.delete(id)
}

/**
 * 把该会话当前未 settle 的写标为「孤儿」（超时后仍可能在写）。
 * 仅当 bucket 存在时置位；bucket 随 settle 删除。
 * @param {string} id - 会话 id。
 * @returns {void}
 */
function markChainWorkOrphaned(id) {
  const bucket = unsettledChainWork.get(id)
  if (bucket !== undefined && bucket.count > 0) bucket.orphaned = true
}

/**
 * 写链是否必须拒绝新写：失效标记 / 孤儿未 settle / overflow 全局 fail-closed。
 * @param {string} id - 会话 id。
 * @returns {'invalidated' | 'orphan' | 'overflow' | undefined} 拦截原因。
 */
function invalidatedChainBlockReason(id) {
  if (invalidatedChains.has(id)) return 'invalidated'
  const bucket = unsettledChainWork.get(id)
  if (bucket !== undefined && bucket.orphaned === true) return 'orphan'
  if (invalidatedChainOverflow) return 'overflow'
  return undefined
}

/**
 * 维护 `invalidatedChains` 上限：**优先淘汰已 settle 的最旧条目**；跳过 unsettled。
 * 全都 unsettled 时不再淘汰（保留保护）→ 进入全局 overflow fail-closed 并计数。
 * @param {Record<string, number> | undefined} statsSink - 计数接收者（可无）。
 * @param {((line: string) => void) | undefined} diagSink - 诊断输出（可无）。
 * @returns {void}
 */
function trimInvalidatedChains(statsSink, diagSink) {
  let skippedUnsettled = 0
  let allUnsettled = false
  while (invalidatedChains.size > INVALIDATED_CHAIN_LIMIT) {
    let victim
    let skipped = 0
    for (const chainId of invalidatedChains) {
      if (chainWorkUnsettled(chainId)) { skipped += 1; continue }
      victim = chainId
      break
    }
    if (victim === undefined) { allUnsettled = true; break }
    skippedUnsettled += skipped
    invalidatedChains.delete(victim)
  }
  if (statsSink !== null && typeof statsSink === 'object') {
    if (skippedUnsettled > 0) {
      statsSink.writeChainEvictSkippedUnsettled = (statsSink.writeChainEvictSkippedUnsettled ?? 0) + skippedUnsettled
    }
  }
  if (allUnsettled) {
    if (!invalidatedChainOverflow) {
      invalidatedChainOverflow = true
      if (statsSink !== null && typeof statsSink === 'object') {
        statsSink.writeChainEvictAllUnsettled = (statsSink.writeChainEvictAllUnsettled ?? 0) + 1
      }
      if (typeof diagSink === 'function') {
        diagSink(
          `SFP-WRITE-CHAIN-EVICT-ALL-UNSETTLED kept=${invalidatedChains.size}`
          + ` limit=${INVALIDATED_CHAIN_LIMIT}`
          + ' at=lib/write-guard.js:trimInvalidatedChains（全部失效会话底层写都未 settle → 不淘汰保护，进入 overflow 全局 fail-closed）',
        )
      }
    }
    return
  }
  if (invalidatedChainOverflow && invalidatedChains.size <= INVALIDATED_CHAIN_LIMIT) {
    invalidatedChainOverflow = false
    if (statsSink !== null && typeof statsSink === 'object') {
      statsSink.writeChainOverflowCleared = (statsSink.writeChainOverflowCleared ?? 0) + 1
    }
  }
}

/**
 * W12：清除某会话的"写链失效"标记（会话新开 / 用户显式重试时调用）。
 *
 * ## 复核残余妥协修复（2026-12-15）：unsettled 期间拒绝清除
 *
 * 旧实现只 `delete`，若超时那层的底层 `work` 仍未 settle，reset 会放行新写并与旧写并发。
 * 现在：该会话仍有 unsettled work → **不清标记**、返回 `false`、计 `writeChainResetBlocked`
 * 并打一次 `SFP-WRITE-CHAIN-RESET-BLOCKED`；同时登记 **pending reset**（`pendingChainResets`）——
 * 该会话剩余 unsettled work 全部 settle 后，`chainWorkEnd` 自动清标记并计
 * `writeChainResetPendingCompleted` / 打一次 `SFP-WRITE-CHAIN-RESET-PENDING-DONE`。
 * 这样 `session/created` 只发生一次也不会永久锁死。
 *
 * @param {string} id - 会话 id。
 * @returns {boolean} 是否确实清掉了一条标记；被 unsettled 拦住时恒 false。
 */
export function resetWriteChain(id) {
  if (typeof id !== 'string' || id === '') return false
  if (chainWorkUnsettled(id)) {
    pendingChainResets.add(id)
    if (lastInstallStats !== undefined) {
      lastInstallStats.writeChainResetBlocked = (lastInstallStats.writeChainResetBlocked ?? 0) + 1
      lastInstallStats.writeChainResetPending = (lastInstallStats.writeChainResetPending ?? 0) + 1
    }
    if (!resetChainBlockedLogged && typeof lastInstallDiag === 'function') {
      resetChainBlockedLogged = true
      lastInstallDiag(
        `SFP-WRITE-CHAIN-RESET-BLOCKED id=${String(id).slice(0, 16)}`
        + ' at=lib/write-guard.js:resetWriteChain（底层写仍未 settle → 拒绝清除失效标记；已登记 pending，settle 后自动完成）',
      )
    }
    if (!resetChainPendingLogged && typeof lastInstallDiag === 'function') {
      resetChainPendingLogged = true
      lastInstallDiag(
        `SFP-WRITE-CHAIN-RESET-PENDING id=${String(id).slice(0, 16)}`
        + ' at=lib/write-guard.js:resetWriteChain（未 settle 时收到显式 reset → 待旧 work settle 后自动清标记）',
      )
    }
    return false
  }
  pendingChainResets.delete(id)
  const removed = invalidatedChains.delete(id)
  if (invalidatedChainOverflow) trimInvalidatedChains(lastInstallStats, lastInstallDiag)
  return removed
}

/**
 * `tool/ptc-dispatch.content` 是否为「被壳化的空载荷」（无任何进程内标记也能判）。
 *
 * 与 `shell-shape` 的 `payload-emptied` 同一口径：**空数组**、或所有块都是空文本块
 * （`{type:'text', text:''}` 之类）才算空；只要有一个带非空文本 / 实载荷块的
 * （image / tool-call …）就不是。不看 `data.content` 缺失：缺失是「没有这个字段」，
 * 不是「被清空」。
 *
 * @param {unknown} content - `event.data.content`。
 * @returns {boolean} 被清空则为 true。
 */
function emptyPtcContent(content) {
  if (!Array.isArray(content)) return false
  if (content.length === 0) return true
  for (const block of content) {
    if (block === null || typeof block !== 'object') return false
    const type = block.type
    if (typeof type === 'string' && type !== 'text' && type !== 'reasoning') return false
    for (const key of ['text', 'reasoningText']) {
      const value = block[key]
      // 严格判空（trim 口径）：空白/空串在**旧 seq 复制件**上仍按壳处理。
      // issue #19 的合法新事件由 isShapeOnlyRepair + beyond-tail 放行，不靠这里放松。
      if (typeof value === 'string' && value.trim() !== '') return false
    }
  }
  return true
}

// ==================== 被吞异常的显式记录（SFP-CATCH-SUPPRESSED） ====================
//
// ## 为什么必须有
//
// 本文件有 2 处「取活动 Session 抛错 → 判据缺席」的 catch。它们的旧写法
// `catch { return undefined }` 与「本来就没有会话」完全同形，而后果是**放行**：
//
//   写盘守卫的判据全建立在「按 id 取活动 Session」上（`liveGuardHint` /
//   `memoryLiveEvent` / `liveSkeletonLookup`）。取不到 → 守卫看不见内存里
//   那个 `seq` 是骨架 → 克隆过的骨架被当成合法空正文**写进磁盘**，
//   而且重读零报错（不可逆）。
//
// 所以每处一个唯一码并计数；行格式与 `lib/profile.js` 的 `noteSuppressed` 一致：
//
//     SFP-CATCH-SUPPRESSED code=<模块>.<语义> total=<本模块该码次数> global=<全仓次数> detail=<msg>
//
// 计数进两处：本模块 `CATCH_SUPPRESSED`（汇总行 `supp=` 用）+ `lib/profile.js`
// 定义的全局共享表（`Symbol.for('dsh.sessionFirstpaint.suppressedErrors')`）。
// 同码只在**首次**与**每 100 次**打一行（写盘判据是逐事件热路径），计数不丢。
const CATCH_SUPPRESSED = new Map()
const SFP_SUPPRESSED_KEY = Symbol.for('dsh.sessionFirstpaint.suppressedErrors')

/** 记录通道自身失败次数（全局表写不动 / diag 抛错）——可见计数，不是静默。 */
let catchRecordFailures = 0

/** 取（或懒建）全仓共享的被吞错误计数表。 */
function suppressedTable() {
  let table = globalThis[SFP_SUPPRESSED_KEY]
  if (table === undefined || table === null || typeof table !== 'object') {
    table = Object.create(null)
    Object.defineProperty(globalThis, SFP_SUPPRESSED_KEY, {
      value: table,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  }
  return table
}

/**
 * 记录一次被吞的异常（只留痕，不改变业务控制流）。
 *
 * @param {string} code - 唯一码 `<模块>.<语义>`。
 * @param {unknown} error - 被吞的异常。
 * @param {(line: string) => void} emit - 本模块诊断出口（通常是 `diag`）。
 * @returns {void}
 */
function noteSuppressed(code, error, emit) {
  const total = (CATCH_SUPPRESSED.get(code) ?? 0) + 1
  CATCH_SUPPRESSED.set(code, total)
  let global = 0
  try {
    const table = suppressedTable()
    table[code] = (table[code] ?? 0) + 1
    global = table[code]
  } catch {
    // 全局表写不动（globalThis 被锁）：本模块计数已记上，`catchRecordFailures` 可见。
    catchRecordFailures += 1
  }
  if (total !== 1 && total % 100 !== 0) return
  const detail = String(error?.message ?? error).slice(0, 160)
  try {
    emit(`SFP-CATCH-SUPPRESSED code=${code} total=${total} global=${global} detail=${detail}`)
  } catch {
    // 诊断出口本身抛错：行计数已在 `CATCH_SUPPRESSED`，失败进 `catchRecordFailures`。
    catchRecordFailures += 1
  }
}

/** 本模块被吞异常总次数（汇总行 `supp=` 用）。 */
function suppressedTotal() {
  let sum = 0
  for (const count of CATCH_SUPPRESSED.values()) sum += count
  return sum
}

/**
 * 本模块被吞异常计数快照（汇总行 / 探针用）。
 *
 * @returns {{ total: number, failures: number, codes: Record<string, number> }} 快照。
 */
export function catchSuppressedStats() {
  return { total: suppressedTotal(), failures: catchRecordFailures, codes: Object.fromEntries(CATCH_SUPPRESSED) }
}

// ==================== 去重命中：先摘旧闭包，再装新的（plugin-attach #15） ====================
//
// ## 缺陷
//
// 旧实现里「同一个 `{persistence, sessionsRoot}` 再装一次」直接 `return () => {}`：
// 空 disposer、不摘旧的。热重载后旧闭包（**旧 `sessionsRoot` / 旧 `rangeReader` /
// 旧 `sessionOf`**）继续跑在活会话上，而新实例拿到空 disposer 就以为自己已装好。
// 后果与「旧闭包跑在活会话上」同型：回盘用错根 → 骨架一律补不到 → `RANGE-MISS`
// → 整批拒写/界面空白，而诊断里看不出到底是谁在跑。
//
// ## 现在
//
// 命中时先 `existing.dispose()`（清定时器 + 原型方法还原成宿主原实现 + 释放
// rangeReader），随后下面的安装捕获到的就是**真原实现** → 原型上始终只有一层
// 本插件的包装。摘不掉（旧标记没 `dispose`、或 dispose 抛错）时打
// `SFP-WRITEGUARD-DETACH-FAIL` 并计数，**不静默**；随后照常装新的（叠一层也好过
// 让旧闭包继续跑：新包装在链路上更靠外，修复结果幂等）。
//
// `stop()` 侧同样显式校验「当前包装仍是自己的」（`persistence.persistBatch ===
// persistBatch`）：第三方替换过就**跳过还原**并打 `SFP-WRITEGUARD-DETACH-SKIP`，
// 绝不把别人的实现冲掉。

/** 安装/摘除历史的进程级计数（`SFP-WRITEGUARD-DETACH-*` 的消费方）。 */
const detachStats = {
  detached: 0,
  skipped: 0,
  failures: 0,
  /** #9.2：内层实例发现自己被外层包住、因而**保留**标记的次数（正常 HMR 双层现象）。 */
  innerShadowed: 0,
  /** #9.2：标记仍属外层实例、内层按设计不触碰的次数。 */
  markerHeldByOuter: 0,
  /** #9.2：内层仍挂着标记却检测到被包住（罕见竞态）→ 保留标记的次数。 */
  markerKeptInner: 0,
}

/** #9.2：本进程内"内层被外层包住"的累计次数（跨实例存活，供汇总行读取）。 */
let shadowedInnerCount = 0

/**
 * #9.2：`candidate` 是否仍是 `proto` 上 `persistBatch` 这条链里的某一层。
 *
 * 只用"原型当前值"作为锚点：若 `candidate` 就是当前值，或它是本插件的包装
 * （带 `PATCHED` 标记的 `wrapped`），或它就是 `originalPersistBatch`（内层包着的
 * 宿主原实现且原型没被第三方整体替换），都算"我们的链还在"。
 *
 * @param {object} proto - `persistBatch` 所在原型。
 * @param {Function | undefined} candidate - 待判定的一层实现。
 * @returns {boolean} 是否仍在链上。
 */
function isLayerOfThisPrototype(proto, candidate) {
  if (typeof candidate !== 'function') return false
  const current = proto?.persistBatch
  if (current === candidate) return true
  // 本插件的任意一层包装（含外层实例刚装上的那层；canonical 对象 / legacy boolean 都认）。
  if (isOurLayerMark(layerMarkOf(current))) return true
  if (isOurLayerMark(layerMarkOf(candidate))) return true
  // 第三方整体替换：当前值既不是我们也不是内层捕获的原实现 → 真的掉链。
  return false
}

/**
 * #9.2：数一个原型上"本插件的 `persistBatch` 包装"有几层（可观测性用）。
 *
 * 只数可识别的层标记（`PATCHED_LAYER`），不遍历函数闭包——零副作用、有界。
 *
 * @param {object} proto - 原型。
 * @returns {number} 层数（0..N）。
 */
function layerCountOf(proto) {
  const current = proto?.persistBatch
  // 至少能确认"原型当前看守者是不是本插件的包装"；内层是否仍挂着要看 `PATCHED`。
  // 说明：JS 无法从闭包外部数出完整层级（每层只暴露"我是本插件的一层"），
  // 所以这里给的是**下界**：当前层是本插件包装 → 1，否则 0。
  // 真正的"有没有残留内层"由 `PATCHED` 标记 + `detachStats.innerShadowed` 表达。
  return isOurLayerMark(layerMarkOf(current)) ? 1 : 0
}

/**
 * R10：写路径**拒绝码**（唯一、稳定、可 `error.code` 分诊）。
 *
 * 旧实现三处拒绝全是裸 `Error`，上游只能靠 `message.includes(...)` 猜；
 * 宿主 `append()` 回滚与重试探针都因此无法精确分诊。
 */
const WRITE_REFUSE_CODES = Object.freeze({
  /** 整批拒写（骨架补不到真身）。 */
  refuse: 'SFP-WRITEGUARD-REFUSE',
  /** 同会话写链等上一批超时。 */
  chainTimeout: 'SFP-WRITEGUARD-CHAIN-TIMEOUT',
  /** W12：该会话写链已因超时失效，新批次被拒（绝不并发写）。 */
  chainInvalidated: 'SFP-WRITEGUARD-CHAIN-INVALIDATED',
  /** 材料化（`materialize`）入口发现写链已失效 → 拒绝（同一会话绝不并发整份重写）。 */
  materializeChainInvalidated: 'SFP-WRITEGUARD-MATERIALIZE-CHAIN-INVALIDATED',
  /** 材料化入口等待前一批超过 `WRITE_CHAIN_TIMEOUT_MS` → 拒绝并把链标失效。 */
  materializeChainTimeout: 'SFP-WRITEGUARD-MATERIALIZE-CHAIN-TIMEOUT',
  /** 复核修复（2026-12-15）：全部失效会话底层写都未 settle → overflow 全局 fail-closed 拒新写。 */
  chainOverflow: 'SFP-WRITEGUARD-CHAIN-OVERFLOW-REFUSED',
  /** issue #17（2026-12-16）：超时重试时，盘上同 seq 的事件与本次批次**内容不同** → 拒绝（不许覆盖/重复）。 */
  retryConflict: 'SFP-WRITEGUARD-RETRY-CONFLICT',
  /** issue #17：盘上只提交了这批的**一部分** seq（半写/崩溃残留）→ 拒绝，交人工/宿主 torn-tail 修复。 */
  retryPartial: 'SFP-WRITEGUARD-RETRY-PARTIAL',
  /** issue #17：无法确认这批是否已提交（rangeReader 缺失/读失败/批次过大）→ fail-closed 拒写。 */
  retryUnverified: 'SFP-WRITEGUARD-RETRY-UNVERIFIED',
})

/**
 * R10：把拒绝原因记进本次安装的统计（汇总行 `refuseReason=` 的消费方）。
 *
 * 只保留**最近一个**原因与累计次数；原因里去掉 seq 之类的可变部分，避免分桶爆炸。
 *
 * @param {Record<string, number>} stats - 本次安装的计数表。
 * @param {string} reason - 拒绝原因。
 */
function recordRefuseReason(stats, reason) {
  const key = String(reason ?? 'unknown').replace(/seq-?\d+/gu, 'seq-N').slice(0, 48)
  const bucket = stats.refuseReasons ??= {}
  bucket[key] = (bucket[key] ?? 0) + 1
  stats.lastRefuseReason = key
}

/**
 * R10：本次安装累计拒绝次数（所有原因之和）。
 *
 * @param {Record<string, number>} stats - 本次安装的计数表。
 * @returns {number} 累计拒绝次数。
 */
function refuseTotalOf(stats) {
  const bucket = stats.refuseReasons
  if (bucket === undefined || bucket === null) return 0
  let total = 0
  for (const key of Object.keys(bucket)) total += bucket[key] ?? 0
  return total
}

/** 根路径短化（诊断用；不泄露绝对路径全文）。 */
function shortRoot(root) {
  const text = String(root ?? '')
  if (text === '') return '(none)'
  const parts = text.replace(/\\/gu, '/').split('/')
  return parts.length <= 2 ? text : `…/${parts.slice(-2).join('/')}`
}

/**
 * 单行化错误文本（诊断用）。
 *
 * @param {unknown} error - 异常。
 * @returns {string} 单行文本（≤160 字符）。
 */
function detailOf(error) {
  return String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)
}

/**
 * 摘掉一个旧实例的守卫（去重命中时调用）。
 *
 * @param {object} existing - 旧标记（应含 `dispose`）。
 * @param {(line: string) => void} diag - 诊断出口。
 * @returns {boolean} 是否成功摘除。
 */
function detachOldGuard(existing, diag) {
  const dispose = existing?.dispose
  if (typeof dispose !== 'function') {
    // 跨版本热重载：旧标记是修复前写的，没有 dispose —— 摘不掉，必须可见。
    detachStats.failures += 1
    diag('SFP-WRITEGUARD-DETACH-FAIL reason=no-disposer（旧标记缺少 dispose，无法摘除旧闭包）') //#FSP:07CB9
    return false
  }
  try {
    dispose()
    detachStats.detached += 1
    diag('SFP-WRITEGUARD-DETACHED reason=dedupe-reinstall') //#FSP:07D7E
    return true
  } catch (error) {
    detachStats.failures += 1
    diag(`SFP-WRITEGUARD-DETACH-FAIL reason=disposer-throw detail=${detailOf(error)}`) //#FSP:07E09
    return false
  }
}

/**
 * 安装/摘除计数快照（探针用；`/plugin-attach #15` 的验收观测点）。
 *
 * @returns {{ detached: number, skipped: number, failures: number }} 快照。
 */
export function writeGuardInstallStats() {
  return { ...detachStats }
}

/**
 * A1 唯一原因码：**未知类型 + 空 data** → 放行但显式留痕（2026-12-09 修正版）。
 *
 * ## 为什么**不**强档拒绝（上一版方案被裁决否决）
 *
 * 「未知类型」= `shell-shape.payloadSurfaceOf(event) === 'unknown'`（不在
 * `KNOWN_PAYLOAD_TYPES` 的 14 类里）。宿主/外挂的结构事件有大量**不在这 14 类**里
 * （`turn/start`、`step/start`、`model/selection`、`working-directory/change`、
 * `todo/write`、`session/end-seed` …），而它们的 `data` 本来就可能很小甚至为空。
 * 若按「未知 + 空 data → 拒写」，会**误杀合法结构事件 → 消息发不出去**（正是整夜在清的那类 bug）。
 *
 * 所以口径是：**不静默，但不误杀**——放行写盘，同时打唯一码 + 计数（`stats.typeUnknownWrite`），
 * 把原来只会累加 `payloadUnjudged` 的静默路径变成带类型名的显式留痕。
 */
const WRITE_TYPE_UNKNOWN = 'SFP-WRITE-TYPE-UNKNOWN'

/** 正文可能被清空的事件类型。 */
const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
])

/**
 * **单次读的规模上限（只用于分块，不是「放弃修复」的理由）**。
 *
 * ## `.107` 的 7 s 炸弹与现在的口径（用户裁决 2026-12-09）
 *
 * `createRangeReader` 读整段前缀（94,765 条 / 48.5k 帧）= **6,975 ms**；若一次
 * 全量读、且把全部真身同时留在 `bySeq` 里，峰值内存与单次延迟都不可控。
 *
 * 所以现在的口径是「**分块读**」而不是「超限就拒绝」：
 *   - 每次最多搬一个块（`REPAIR_CHUNK_EVENTS` 条事件，见下），块内再按
 *     `READ_CHUNK` 条分段 `rangeRead`；
 *   - 每块判完立即 `bySeq.clear()` 释放，内存峰值 ≈ 一个块；
 *   - `PREFIX_READ_LIMIT` 只作为**单次读的规模上限**（防止某次 `rangeRead`
 *     被要求一次搬整段），**不再作为拒绝整批的理由**。
 *
 * 修不了怎么办（`修不了就不写` > `写进去再说`）：
 *   - 强证据 → `refuseBatch`（拒绝整批，保持旧语义）；
 *   - 仅弱证据 → `refuseWeakBatch`（唯一码 `weak-repair-failed` + 受影响 seq 列表），
 *     **显式失败，绝不原样放行**。
 */
const PREFIX_READ_LIMIT = 40_000

/**
 * 回盘分块大小：每块最多这么多条事件，判完立刻释放（内存峰值 ≈ 一块）。
 *
 * 取值 4,096：一块的真身按 1~3 KB/条估算 ≈ 4~12 MB，远低于 `PREFIX_READ_LIMIT`
 * 那种「一次搬 4 万条」的量级；块数 = ceil(pending / 4096)，逐块推进。
 */
const REPAIR_CHUNK_EVENTS = 4_096

/**
 * 「新事件 vs 真空洞」判定用的**有界探针**窗口（事件数）。
 *
 * `hit === undefined` 时不能凭「读不到」就放行，也不能一律判壳：新追加的事件
 * 本来就不在盘上（`.107` 之后 G3b 真回归：新追加的空正文结构事件会被拒写）。
 * 判据是**盘上该 seq 之后还有没有事件**（seq 只追加且稠密）：
 *   - 有 → 该 seq 落在盘中间却缺失 = **真空洞** → 显式失败；
 *   - 没有 → 该 seq 在盘尾之外 = **新事件** → 放行写盘。
 * 探针只读 1 条（`[seq+1, seq+2)`），有界、可缓存、不猜。
 */
const NEW_EVENT_PROBE_EVENTS = 1

/** 单次 `rangeReader` 的分段上限（按需分段，**不许一次全量**）。 */
const READ_CHUNK = 8_192

/** 跨调用回盘缓存的总条目上限（`sourceId → seq → 盘上真身`）。 */
const REPAIR_CACHE_LIMIT = 65_536

/**
 * 判断一个事件的正文是否被瘦身清空过。
 *
 * ## 只认 Symbol 标记（第三次修正）
 *
 * 前两版都是靠内容猜，都漏：
 *   1. `content.length === 1 && content[0].text === ''` —— 只认单块；
 *   2. 后来改成"所有块都是空 text/reasoning" —— 遇到混合块
 *      （`[reasoning, text(""), tool-call]`）里带 `tool-call` 就判为「有正文」，
 *      于是瘦身空正文可能被误写回磁盘，**不可逆损坏**。
 *
 * 而磁盘上本来就存在 1,908 条合法的「文本块全空」消息，靠内容判断还会
 * 反过来误伤（把宿主本来空的也当成要回盘）。
 *
 * 所以和 `surface-body.js` 用同一个判据：只认 `slimEvent` 打的标记。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否缺正文。
 */
/**
 * 判断一个事件是否为「必须回盘才能写」的占位事件。
 *
 * ## 判据一：窗口化骨架（0.5.7，**最危险的一类**）
 *
 * 骨架的 `message.content` 是 `[]`、`stream` 是 `[]`、`data` 只留标量。
 * 一旦写进 `session.v4.jsonl.zstd` 就是**不可逆空正文损坏**，而且
 * persistence 实测：这样的文件**重读时零报错**（`decodeStoredLog` 照收），
 * 所以没有任何事后发现的机会 —— 只能在这里拦。
 *
 * 宿主实测路径：`dsh-agent-loop:1676` `appendUnstoredSuffix` 拿
 * `session.snapshotEvents(storedCount)` 切片直接 `handle.append()`。
 * 该路径**不经过** `sessions.prepare`，所以 `prepare` 入口的防护覆盖不到它。
 *
 * 骨架判据不看 `event.type`：骨架可能出现在任何类型上。
 *
 * ## 判据二：瘦身占位正文（0.5.6 起）
 *
 * `slim-memo` 把 `coldLogMemo` 里的事件正文清成占位空文本。
 * 这条判据只对消息类事件成立（只有它们有 `content`）。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否需要回盘。
 */
function isPlaceholderBody(event) {
  if (event === null || typeof event !== 'object') return false
  // 骨架优先：任何类型都可能是骨架。
  if (isSkeletonEvent(event)) return true
  // ## 不再限制消息类型白名单（PR #4 诉求 5）
  //
  // `slimEvent` 会清空 `tool/ptc-dispatch.data.content`（`SLIM_STRING_FIELDS`），
  // 并给它打上瘦身标记。早先这里先过 `MESSAGE_EVENT_TYPES`，于是这类事件
  // 被判「有正文」直接放行 —— 空 content 就这样写进磁盘，不可逆。
  //
  // 标记本身就是「清空方自己打的」确证，与类型无关，不需要白名单兜底。
  //
  // ## `compact-log` 的「物化占位」标记（非枚举自有属性；消费方不需要 import）
  //
  // ⚠️ **该标记不跨 `structuredClone` / JSON 序列化**（实测见交付探针）：宿主写盘前
  // `snapshotJsonValue(events)` 会把它连同其它非枚举属性一起丢掉，所以它只在
  // 「拿到**原始对象**」的路径上生效；写盘钩子里的克隆件靠 `needsRepair` 的列存判据
  // （`seq < compact.prefixLength` + `bodyLooksEmpty`）兜底，不依赖这个标记。
  if (event?.placeholderBody === true) return true
  return isSlimmedEvent(event)
}

/**
 * 判据说明：给定 `event`（以及可选的内存侧判据）判断是否需要回盘。
 *
 * 只看标记时等价于 `isPlaceholderBody`；给出 `hint.isLiveSkeleton(seq)`
 * 后**能识别被克隆过、标记已丢失的骨架**——见 `needsRepair` 的说明。
 * `hint.isLiveSkeleton` 是**点查**（O(1)），不再预先建整份骨架 seq 表。
 */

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
 * 「未注入 reader、自己建单缓存实例」只打一次（`SFP-RANGE-READER-SELF`）。
 *
 * 生产路径不会走到：`index.js` 在 `apply()` 里建**唯一**的共享实例并注入本模块。
 * 这条码的意义是让「谁自建了 reader」可 grep —— 旧实现每个模块各建一份，
 * 每份都持有整份压缩日志字节（真机 75 MB 文件 ≈ 65 MB 驻留）。
 */
let selfReaderReported = false

/**
 * 「既没注入 reader、也没给 sessionsRoot」只打一次（`SFP-RANGE-READER-MISSING`）。
 *
 * 此时回盘能力**不可用**：`repairBatch` 对任何需要回盘的批次**拒绝写盘**
 * （`refuseBatch`，与「补不到真身」同一结局：宁可这一批写失败，也不把壳写进磁盘）。
 */
let missingReaderReported = false

/**
 * 解析写盘防护要用的区间读取器（注入优先，其次显式根目录自建，最后不可用）。
 *
 * 三档（与 `surface-body.js` / `query-fast.js` 同口径）：
 *   1. 注入了函数 → 直接用（生产路径：与其它三个入口**共享同一个实例**）；
 *   2. 未注入但给了 `sessionsRoot` → 自建，且 `maxCachedIndexes: 1`
 *      （同一时刻只留一份会话帧索引）+ 一次性码 `SFP-RANGE-READER-SELF`；
 *   3. 两者都没有 → 不可用：一次性码 `SFP-RANGE-READER-MISSING`，返回 `undefined`。
 *
 * @param {unknown} rangeReader - 注入的读取器（可选）。
 * @param {string | undefined} sessionsRoot - 会话根目录（可选）。
 * @param {(line: string) => void} diag - 诊断输出。
 * @returns {((session: object, from: number, to: number) => object[] | undefined) | undefined}
 *   可用的读取器；不可用时 `undefined`。
 */
function resolveRangeReader(rangeReader, sessionsRoot, diag) {
  if (typeof rangeReader === 'function') return rangeReader
  if (typeof sessionsRoot === 'string' && sessionsRoot !== '') {
    if (!selfReaderReported) {
      selfReaderReported = true
      diag( //#FSP:0A5AC
        'SFP-RANGE-READER-SELF at=lib/write-guard.js:resolveRangeReader'
        + ` root=${sessionsRoot} maxCachedIndexes=1`
        + '（未注入 rangeReader：自建单缓存实例；生产路径不应出现，index.js 会注入共享实例）',
      )
    }
    return createRangeReader({ sessionsRoot, diag, maxCachedIndexes: 1 })
  }
  if (!missingReaderReported) {
    missingReaderReported = true
    diag( //#FSP:0A75B
      'SFP-RANGE-READER-MISSING at=lib/write-guard.js:resolveRangeReader'
      + '（既未注入 rangeReader 也没有 sessionsRoot：写盘回补不可用，需要回盘的批次一律拒绝写盘）',
    )
  }
  return undefined
}

/**
 * `range-reader` 的 meta 可信度判定（用户要求：把 pure clamped / 无 meta 的假设显式化）。
 *
 * 契约（`lib/range-reader.js:1807-1832`）：
 *  - `truncated` = 帧索引不完整；`clamped` = 请求 `to` 越过可确证末尾；
 *  - **`truncated && clamped`** 才意味着「不能据本次结果判定磁盘末尾之后没有事件」；
 *  - 纯 `clamped`（truncated === false）说明索引完整、`availableEnd = 最后一条事件 + 1`，
 *    因此「请求区间在 availableEnd 之外」是可证明的事实，判 beyond-tail 安全；
 *  - `tailCorrupt` 同义不可信；
 *  - 无 meta（`undefined`）= 旧 reader / 离线夹具。生产注入点全部走
 *    `index.js:3841 sharedRangeReader` → `createRangeReader`（必带 meta），
 *    所以这里按 `legacy` 兼容，但每次用无 meta 结果做「不存在」判定都计数 + 一次性码。
 *
 * @param {object | undefined} meta - `rangeReadMetaOf(read)` 的结果。
 * @returns {'trusted' | 'untrusted' | 'legacy'} 可信度。
 */
export function rangeMetaTrustOf(meta) {
  if (meta === undefined || meta === null) return 'legacy'
  if (meta.tailCorrupt === true) return 'untrusted'
  if (meta.truncated === true && meta.clamped === true) return 'untrusted'
  return 'trusted'
}

/**
 * 结构化读取失败分类（用户要求：torn/短读分类不能只靠字符串）。
 *
 * 优先读 `error.code` / `error.cause.code` / `error.name` / `error.torn`；
 * 只有 `RangeReadError` 这类没有 `code` 字段的实现才回退到 `reason` 的**开头 token**
 * （不做全文 includes，避免把正文里的词误当错误码）。
 *
 * @param {unknown} error - 抛出的错误。
 * @returns {{got: number | undefined, torn: boolean, structured: boolean}} 分类。
 */
function readFailureShape(error) {
  const ctx = error !== null && typeof error === 'object' ? error.ctx : undefined
  const got = typeof ctx?.got === 'number' ? ctx.got : undefined
  const codes = []
  const add = (value) => {
    if (typeof value === 'string' && value !== '') codes.push(value.toUpperCase())
  }
  add(error?.code)
  add(error?.cause?.code)
  add(error?.name)
  // `RangeReadError` 没有 code 字段：只取 reason 开头的机器码 token（如 SFP-RANGE-TAILCORRUPT）。
  const reason = error?.reason
  if (typeof reason === 'string') {
    const match = /^([A-Z][A-Z0-9_-]{2,})/u.exec(reason.trim())
    if (match !== null) add(match[1])
  }
  const torn = error?.torn === true || codes.some((code) => code.includes('TORN'))
  const structured = got !== undefined || (ctx !== undefined && ctx !== null && typeof ctx === 'object')
  return { got, torn, structured }
}

/**
 * 安装写盘防护。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {string | undefined} [options.sessionsRoot] - 会话根目录。
 * @param {(id: string) => object | undefined} [options.sessionOf] - 按 id 取活动的
 *   `Session`（用于按 seq 查「这个槽位在内存里是不是骨架」）。见 `liveGuardHint`。
 * @param {(session: object, from: number, to: number) => object[] | undefined} [options.rangeReader]
 *   **注入**的区间读取器（生产路径：与历史页 / 上翻窗 / surface 补全共享同一个实例）。
 *   未注入且给了 `sessionsRoot` 时自建**单缓存**实例（打一次 `SFP-RANGE-READER-SELF`）；
 *   两者都没有则回盘能力不可用（打一次 `SFP-RANGE-READER-MISSING`，需要回盘的批次一律拒写）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {(() => void) | false} 卸载函数；**挂载点不可写时返回 `false` 且不抛**
 *   （调用方据此 `disableWindowing`，见本函数末尾「挂载失败绝不许抛」）。
 */
/**
 * 最近一次安装的写盘守护计数快照（只读；供探针/诊断读取）。
 *
 * 写盘计数原本只在闭包里递增、外部无法观测（真机只能靠 diag 行猜）。
 * 这里保留**最后一次安装**的引用，探针据此断言
 * `writeDecompactSkips` / `writeMaterializeSeqs` 等 A-P0 指标。
 *
 * @returns {Record<string, number> | undefined} 计数快照；未安装过时 `undefined`。
 */
export function writeGuardStats() {
  if (lastInstallStats === undefined) return undefined
  return { ...lastInstallStats }
}

/** @type {Record<string, number> | undefined} 最近一次安装的计数（模块级，仅供只读访问）。 */
let lastInstallStats

export function installWriteGuard({ persistence, sessionsRoot, sessionOf, diag, rangeReader: injectedRangeReader }) {
  const proto = prototypeWith(persistence, 'persistBatch')
  if (proto === undefined) {
    diag('WRITEGUARD-SKIP persistBatch-not-found') //#FSP:0BAE8
    return () => {}
  }

  // 只有「同一个 persistence 实例 + 同一个 sessionsRoot」的重复安装才算
  // 热重载重复（见下方 `proto[PATCHED]` 赋值处的说明）。
  //
  // ## 命中后**不再返回空 disposer**（plugin-attach #15）
  //
  // 旧实现 `return () => {}` = 新实例"以为自己装了"，实际跑的是上一次安装的闭包：
  // 旧 `sessionsRoot` / 旧 `rangeReader` / 旧 `sessionOf` 继续服务活会话。回盘根
  // 一旦变了（DSH_HOME 迁移、测试 root、多 workspace），骨架就一律补不到 →
  // `RANGE-MISS` → 整批拒写/界面空白，而日志里看不出是谁在跑。
  //
  // 现在先摘旧的（`existing.dispose()` 清定时器 + 还原原型 + 释放 rangeReader），
  // 再往下走**完整安装**：`originalPersistBatch` 在摘除之后才捕获，所以拿到的是
  // 真原实现，原型上始终只有一层本插件的包装。
  const existing = proto[PATCHED]
  // 非去重路径（换 persistence / 换 root 再装）：本实例卸载时把外层标记装回去。
  // 去重路径摘掉旧实例后旧标记已被它自己的 stop() 归还/清除，**不能**再装回去，
  // 否则下一次安装会拿着一个已 dispose 的实例当"当前守卫"。
  let displacedMarker = existing
  if (existing !== undefined && existing.persistence === persistence && existing.sessionsRoot === sessionsRoot) {
    detachOldGuard(existing, diag)
    displacedMarker = undefined
  }

  // **绝不无条件 `createRangeReader()`**：旧实现每处各建一份，每份都持整份压缩
  // 日志字节（真机 75 MB ≈ 65 MB 驻留）。三档解析见 `resolveRangeReader`。
  const rangeReader = resolveRangeReader(injectedRangeReader, sessionsRoot, diag)
  const originalPersistBatch = proto.persistBatch
  const originalMaterialize = proto.materialize
  const stats = {
    batches: 0,
    guarded: 0,
    repaired: 0,
    /** 其中直接来自内存的条数（不读盘）。 */
    repairedFromMemory: 0,
    /** 分段读盘的段数 / 事件数 / 累计毫秒。 */
    readChunks: 0,
    readEvents: 0,
    readMs: 0,
    dropped: 0,
    failed: 0,
    /** 形状命中但被判定「合法空正文」而放行的条数（**不许只凭形状拒绝**）。 */
    legitEmptyText: 0,
    /** `shellEvidenceOf` 给不出证据、`hasRealPayload` 也判不了 → 只记账、维持放行的条数。 */
    payloadUnjudged: 0,
    /** 仅弱证据、回盘失败 → 显式失败（**不许原样放行**）的条数。 */
    weakRepairFailed: 0,
    /** 回盘读不到、但**盘上一份都没有**（seq 在盘尾之外）→ 判新事件并放行的条数。 */
    newEventsNotOnDisk: 0,
    /** 用户 P0：`probeBeyond` 因 meta 截断/收窄或读失败**无法确认「盘上不存在」**的次数（fail-closed 依据）。 */
    newEventProbeUntrusted: 0,
    /** 用户 P0：`probeBeyond` 给出 hole/unknown → **拒整批**的次数（不能证明盘上不存在）。 */
    newEventProbeBlocked: 0,
    /** 无 meta 的 legacy reader 被用于「盘上不存在」判定的次数（生产应为 0）。 */
    writeRangeNoMeta: 0,
    /** 弱证据失败但**受影响 seq 未确定**（如缺 seq）→ 单独计数，绝不报 failed=0。 */
    weakRepairSeqUnknown: 0,
    /** legacy 同组豁免：内存与盘上带**同一组强证据**（老会话真身）→ 放行的条数。 */
    legacySameDefect: 0,
    /** A1：未知类型 + 空 data → 放行但显式留痕（`SFP-WRITE-TYPE-UNKNOWN`）的条数。 */
    typeUnknownWrite: 0,
    /** A-P0：列存会话**增量写盘**时未做写时切换的次数（禁止回退的落地计数）。 */
    writeDecompactSkips: 0,
    /** A-P0：因「宿主明确要整份真数组」而执行写时切换的次数（每次都打 `SFP-COMPACT-DECOMPACT-REQUESTED`）。 */
    writeDecompacts: 0,
    /** 用户 bug：full 模式请求 `compactWriteHint().decompact()` 但切换失败（返回 false）的次数。 */
    writeDecompactFailures: 0,
    /** A-P0：一次写盘里为列存前缀**物化**成真身的条数（必须是批次级，不是 total）。 */
    writeMaterializeSeqs: 0,
    /** D#1：写入批次的事件总数累计（writeMaterializeSeqs 的分母）。 */
    writeMaterializeTotal: 0,
    /** A-P0：写盘遇到 `realAt` 三态 `not-flushed`（尾部未 flush）而**等待回盘**的次数。 */
    writeNotFlushedWaits: 0,
    /** A-P0：从**继承来源**（provenance 指向的父会话）成功读回真身的条数。 */
    inheritedSourceReads: 0,
    /** A-P0：继承段 `seq < inheritedEventCount` 却读不到真身、按红线抛错的次数。 */
    inheritedUnavailable: 0,
    /** P0-2：因**批次内容**（跨前缀 replace 等）把 `append` 升格为 `full` 的次数。 */
    modeUpgradedByContent: 0,
    /** 第 5 张否决票：内存有损（弱证据）、盘上更真 → 触发回补的次数。 */
    writeWeakEvidenceRefetch: 0,
    /** 第 5 张否决票：回补失败而拒绝该批的次数（与 weakRepairFailed 同源，独立可观测）。 */
    writeWeakEvidenceRefused: 0,
    /** P0-1：`SHELL_MINIMAL` 触发回补的次数。 */
    writeShellMinimalRefetch: 0,
    /** P0-1：因 `SHELL_MINIMAL` 回补失败拒批的次数。 */
    writeShellMinimalRefused: 0,
    /** B-R10-4：写链看门狗超时（宿主 I/O 永不 settle）的次数。 */
    writeChainTimeouts: 0,
    /** 复核缺陷 2：超时后底层 `run()` 的“晚到失败”次数（已吞并计数，不产生 unhandledRejection）。 */
    writeChainLateFailures: 0,
    /** P0（2026-12-21）：看门狗到点时底层写**其实已结算**（只是投递被事件循环阻塞推迟）→ 宽恕、不判超时的次数。
     *  与 `writeChainTimeouts` 互斥：判超时的批不会进这个数，反之亦然。 */
    writeChainStaleSettleForgiven: 0,
    /** P0-3：`not-flushed` 回盘重试次数（父会话半写期间读短读的兜底）。 */
    writeNotFlushedRetries: 0,
    /** W7（2026-12-13）：`shellEvidenceOf` 抛错 → 按壳处理（必须回补）的次数。 */
    evidenceThrewRefetch: 0,
    /** W4（2026-12-13）：无标记 `tool/ptc-dispatch` 空 content → 按壳回补的次数。 */
    writePtcEmptyRefetch: 0,
    /** W2（2026-12-13）：只带弱证据、按新规则**不回盘**的条数（可观测残余风险）。 */
    shellShapeWeakOnly: 0,
    /** W2（2026-12-13）：仅弱证据回盘失败 → **放行**（不再拒批）的条数。 */
    weakRepairFailedPassed: 0,
    /** W12（2026-12-14）：写链看门狗超时后**失效标记**拦下的后续批次数。 */
    writeChainInvalidatedBlocks: 0,
    /** W10（2026-12-14）：同一 seq 出现≥2 个不同来源的次数（高优先级胜，仅观测）。 */
    writeSourceConflicts: 0,
    /** 复核修复（2026-12-15）：`resetWriteChain` 因底层写仍未 settle 而**拒绝清标记**的次数。 */
    writeChainResetBlocked: 0,
    /** 2026-12-15：unsettled 时收到显式 reset 而登记 pending 的次数。 */
    writeChainResetPending: 0,
    /** 2026-12-15：pending reset 在底层 work settle 后自动完成的次数。 */
    writeChainResetPendingCompleted: 0,
    /** 复核修复（2026-12-15）：FIFO 淘汰时跳过 unsettled 会话的条目数累计。 */
    writeChainEvictSkippedUnsettled: 0,
    /** 复核修复（2026-12-15）：64 条全 unsettled、无法安全淘汰而进入 overflow 的次数。 */
    writeChainEvictAllUnsettled: 0,
    /** 复核修复（2026-12-15）：overflow 期间被全局 fail-closed 拒绝的新写链入链次数。 */
    writeChainOverflowBlocks: 0,
    /** 复核修复（2026-12-15）：overflow 解除（有 work settle 后淘汰回 ≤64）的次数。 */
    writeChainOverflowCleared: 0,
    /** 代码缺口（2026-12-15）：`materialize` 因同会话有 pending 写链而**排队**的次数。 */
    writeMaterializeChainWait: 0,
    /** 代码缺口（2026-12-15）：`materialize` 因写链失效 / 等待超时被**拒**的次数。 */
    writeMaterializeChainRefused: 0,
    /**
     * 根因修复（2026-12-15）：同一条异步调用链内的同 id 重入（persistBatch→materialize），
     * 直接执行、不再排队，避免内层 `await` 外层 gate 的自死锁。
     */
    writeChainReentrant: 0,
    /**
     * issue #17（2026-12-16）：超时重试时**确认该批已提交且逐条相等 → 跳过重复追加**的次数。
     * 与 writeChainLateFailures 的区别：这里底层写是**成功**的，只是上层已超时。
     */
    writeRetryCommitSkipped: 0,
    /** issue #17：超时重试确认「那批其实没落盘」→ 清嫌疑、正常写的次数。 */
    writeRetryNotCommitted: 0,
    /** issue #17：超时重试发现盘上同 seq 内容不同 → 拒写（SFP-WRITEGUARD-RETRY-CONFLICT）。 */
    writeRetryConflict: 0,
    /** issue #17：超时重试发现只提交了一部分 → 拒写（SFP-WRITEGUARD-RETRY-PARTIAL）。 */
    writeRetryPartial: 0,
    /** issue #17：超时重试无法确认是否已提交 → 拒写（SFP-WRITEGUARD-RETRY-UNVERIFIED）。 */
    writeRetryUnverified: 0,
  }
  // A-P0：把本次安装的计数暴露给 {@link writeGuardStats}（只读快照，不改行为）。
  lastInstallStats = stats
  lastInstallDiag = typeof diag === 'function' ? diag : undefined

  /**
   * 跨调用回盘缓存：`sourceId → Map<seq, 盘上真身>`。
   *
   * ## 为什么必须有（验收：第二次调用 ≤ 首次的 10%）
   *
   * `rangeReader` **没有**跨调用缓存：同一区间连续读两次实测 6,975 ms / 7,691 ms。
   * 而写盘守卫的回盘是「按 seq 逐条」的重复劳动：同一批骨架在重试、热重载、
   * 分段写盘时会被反复问同一批 seq。所以这里把读回来的真身按 `sourceId + seq`
   * 缓存住：第二次完全命中，读盘 0 次。
   *
   * ## 为什么按 `sourceId` 分桶而不是一张大 Map
   *
   * fork 出来的子会话，前缀真身在**父**会话文件里（见下方 bySource 的说明）。
   * 同一个 seq 在父子两个文件里含义不同，必须按来源隔离。
   *
   * ## 失效与容量
   *
   * 会话文件是**只追加**的，seq 稳定 ⇒ 已读回的事件不会变旧（`truncateTornTail`
   * 只会砍尾部，被砍掉的 seq 本批次也用不到）。容量按条目硬上限做 FIFO 淘汰，
   * 防止长时间运行后按 seq 无限累积（本仓踩过 provenance 泄漏）。
   */
  /** @type {Map<string, Map<number, object>>} */
  const repairCache = new Map()
  let repairCacheEntries = 0

  function repairCacheGet(source, seq) {
    const bucket = repairCache.get(source)
    if (bucket === undefined) return undefined
    const hit = bucket.get(seq)
    if (hit === undefined) return undefined
    // 命中即提到最新（Map 插入序 → FIFO 淘汰偏保守地变成 LRU 近似）。
    bucket.delete(seq)
    bucket.set(seq, hit)
    return hit
  }

  function repairCacheSet(source, events) {
    let bucket = repairCache.get(source)
    if (bucket === undefined) {
      bucket = new Map()
      repairCache.set(source, bucket)
    }
    for (const event of events) {
      if (event === null || typeof event !== 'object') continue
      if (typeof event.seq !== 'number') continue
      if (bucket.has(event.seq)) continue
      bucket.set(event.seq, event)
      repairCacheEntries += 1
    }
    while (repairCacheEntries > REPAIR_CACHE_LIMIT) {
      const oldest = repairCache.keys().next()
      if (oldest.done === true) break
      const dropped = repairCache.get(oldest.value)
      repairCache.delete(oldest.value)
      repairCacheEntries -= dropped === undefined ? 0 : dropped.size
    }
  }

  /**
   * 「这个 seq 在**内存里**是否已经是可用真身」的取值器（命中返回事件，否则 undefined）。
   *
   * ## 判据就是 {@link needsRepair} 本身（作用在**内存里那个对象**上）
   *
   * 只认写入方打的标记不够：列存容器在**没有** `markPrefix` 的情况下
   * （探针夹具、或将来别的 store）物化出来的前缀副本是有损的**但没打标记**，
   * 单看 `isSkeletonEvent` 会把它误当真身 → 空正文直接写盘。
   *
   * 所以内存命中必须再过一遍 `needsRepair`（含列存 `prefixLength` 区间 +
   * `bodyLooksEmpty` 合取、合成 id、瘦身标记、骨架标记）：
   *   - 内存对象自己都「需要修复」→ 它不可用，落回磁盘；
   *   - 内存对象不需要修复 → 它与盘上真身同源，直接用它（**不读盘**）。
   *
   * @param {string} sessionId - 会话 id。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint
   *   内存侧判据。
   * @returns {((seq: number) => object | undefined) | undefined} 取值器。
   */
  function memoryLiveEvent(sessionId, hint, notFlushed) {
    if (typeof sessionOf !== 'function') return undefined
    let session
    try {
      session = sessionOf(sessionId)
    } catch (error) {
      // ## 判据缺席 = 放行（最危险方向）
      //
      // 这个取值器是「内存里该 seq 已是可用真身 → 直接用它」的唯一来源。抛错后
      // 返回 undefined，调用方只能整段走磁盘；而磁盘上读不到时，**判据的缺席会被
      // 当成"不需要修复"**：克隆过的骨架（标记不过拷贝边界）会被判新事件写盘。
      noteSuppressed('writeguard.memory-live-event', error, diag)
      return undefined
    }
    if (session === null || typeof session !== 'object') return undefined
    const log = session.log
    if (log === null || typeof log !== 'object') return undefined
    /** 取内存对象，再按 `needsRepair` 判「它自己是不是真身」。 */
    const usable = (event) => (event === undefined || event === null || typeof event !== 'object')
      ? undefined
      : (needsRepair(event, hint) ? undefined : event)
    // 列存混合容器：`realAt` 先按骨架标记粗筛，仍然要过 needsRepair。
    //
    // ## A-P0：`realAt` **三态契约**（向后兼容两种返回）
    //
    // 新版 `compact-container.realAt` 返回 `{ state, event?, version }`，
    // `state ∈ real | placeholder | not-flushed | store-mismatch | absent`；
    // 旧版直接返回事件或 `undefined`。这里两种都认：
    //
    // | state | 含义 | 写守卫动作 |
    // |---|---|---|
    // | `real` | 内存里是可用的真身 | 直接当内存真身用 |
    // | `placeholder` / `store-mismatch` / `absent` | 内存里没有可用真身 | 回落回盘（**绝不**当新事件放行） |
    // | `not-flushed` | 容器尾部尚未 flush 到 store | **不许当 absent**：记一次等待，交给回盘（按 provenance 源会话读），读不到就拒批 `SFP-WRITE-NOT-FLUSHED` |
    if (typeof log.realAt === 'function') {
      return (seq) => {
        let raw
        try {
          raw = log.realAt(seq)
        } catch {
          // 取不到就回盘（fail-closed；绝不把"读不了"当"是真身"）
          return undefined
        }
        if (raw === null || typeof raw !== 'object') return undefined
        if (typeof raw.state === 'string') {
          if (raw.state === 'real') return usable(raw.event)
          if (raw.state === 'not-flushed') {
            stats.writeNotFlushedWaits += 1
            if (notFlushed !== undefined && typeof seq === 'number') notFlushed.add(seq)
          }
          return undefined
        }
        return usable(raw)
      }
    }
    if (!Array.isArray(log)) return undefined
    return (seq) => {
      if (typeof seq !== 'number' || seq < 0 || seq >= log.length) return undefined
      return usable(log[seq])
    }
  }

  /**
   * 判断一个待写事件是否为「必须回盘才能写」的占位事件。
   *
   * ## 判据一：窗口化骨架（标记）
   *
   * 骨架的 `message.content` 是 `[]`、`stream` 是 `[]`、`data` 只留标量。
   * 写进 `session.v4.jsonl.zstd` 就是**不可逆空正文损坏**，而且 persistence
   * 实测这样的文件**重读时零报错**，没有事后发现的机会。
   *
   * ## 判据一·补：**按 seq 比对活动 log**（克隆后标记会丢）
   *
   * 标记（WeakSet）**不跨拷贝边界**：`structuredClone` / JSON 往返 / spread
   * 都会产出不在集合里的新对象。而克隆体的形状是**自洽的**
   * （`content: []` 合法、`id/role/source` 齐全），与磁盘上 1,908 条
   * 合法的空文本消息无法靠内容区分。persistence 用这条路径实测写出过
   * 空正文 `user/message`（`id: "skeleton-3"`，`content: []`），无任何告警。
   *
   * 所以对「不是骨架、但可能来自骨架」的事件，用 **seq** 这个可靠键兜底：
   * 若活动 Session 的 `log[event.seq]` 是**已标记的骨架**，那这条同 seq 的
   * 待写事件必然是它的克隆/派生 → 必须回盘。
   *
   * @param {object} event - 待写事件。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint
   *   内存侧判据。`isLiveSkeleton(seq)` 是「活动 log 在该 seq 的槽位是不是骨架」
   *   的**点查**（O(1)，见 {@link liveGuardHint}），`compact` 是列存前缀判据
   *   （见 `lib/compact-view.js`）。
   * @returns {boolean} 是否需要回盘。
   */
  function needsRepair(event, hint) {
    if (event === null || typeof event !== 'object') return false
    // 骨架优先：任何类型都可能是骨架。
    // ## P0-1（Round 11 C）：`SHELL_MINIMAL` 是 vendor 打的**有损产物标记**
    // （`reasoningText` / 流式数组等证据表尚未覆盖的类型目前只靠这枚 Symbol 兜住）。
    // 见到它一律**必须回补**（回补失败走现有 fail-closed 拒绝），绝不原样落盘。
    if (event[SHELL_MINIMAL] === true) {
      stats.writeShellMinimalRefetch = (stats.writeShellMinimalRefetch ?? 0) + 1
      if (!writeShellMinimalRefetchLogged) {
        writeShellMinimalRefetchLogged = true
        diag( //#FSP:10254
          `SFP-WRITE-SHELL-MINIMAL-REFETCH seq=${String(event.seq)} type=${String(event.type)}`
          + ' at=lib/write-guard.js:needsRepair（vendor 有损标记 → 必须回补）',
        )
      }
      return true
    }
    if (isSkeletonEvent(event)) return true
    // ## 判据一·补三：**跨克隆的壳证据**（不依赖 Symbol / WeakSet / 对象身份）
    //
    // 当前壳是「保结构、只清 text/output/summary」：`content` 数组长度不变、
    // `data` 键集合不变。旧判据（WeakSet 骨架标记、`bodyLooksEmpty` 的
    // `content.length === 0`）对它们**全部为 false** → 静默放行 → 壳写盘。
    // 这里用 `shell-shape` 的证据分级：**强/弱证据都触发一次回盘**（回盘本身无害），
    // 但「是否判壳拒写」只在 `hitStillEmpty` 里按强证据决定。
    // 壳形状判据的唯一来源是 `lib/shell-shape.js`，本文件不自带任何判据。
    //
    // ## W7（2026-12-13）：判据抛错 = **必须回补**，绝不当「无证据」放行
    //
    // 早先这里直接 `shellEvidenceOf(event).length > 0`：判据抛错时异常冒到
    // 调用方，或者被上游 `catch` 成空数组 → 事件被判「不需要修复」→ 原样落盘。
    // 「不知道有没有壳」和「确定没有壳」是两件事，前者只能按壳处理。
    // 现在显式 catch：计数 + 一次性码，并按**需要回补**继续往下走
    // （回盘拿不到真身 → `repairBatch` 的 fail-closed 路径拒整批，
    //  而不是把一个拿不准的事件写进磁盘）。
    let evidence = []
    let evidenceThrew = false
    try {
      evidence = shellEvidenceOf(event)
    } catch (error) {
      evidenceThrew = true
      stats.evidenceThrewRefetch = (stats.evidenceThrewRefetch ?? 0) + 1
      if (!evidenceThrewLogged) {
        evidenceThrewLogged = true
        diag( //#FSP:109E2
          `SFP-WRITE-EVIDENCE-THREW seq=${String(event.seq)} type=${String(event.type)}`
          + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/write-guard.js:needsRepair（判据抛错 → 按壳处理（必须回补），绝不当无证据放行）',
        )
      }
    }
    // ## W2（2026-12-13）：**只有强证据才触发回盘**，弱证据不再触发
    //
    // 早先这里是 `evidence.length > 0`（强/弱都回盘），代价是：磁盘上实测
    // 1,908 条**合法空文本真身**（`shell-shape.js` 文件头）本身带 `payload-emptied:*`
    // 弱证据 → 每次 append 都多一次 `rangeRead` → 回盘回不到「更真」的版本 →
    // `hitStillEmpty` 按弱证据放行 → 等于「花一次 I/O 换一个必然放行的结论」。
    //
    // 现在：强证据才回盘；弱证据**不再触发回盘**（写侧本来就允许弱证据落盘，
    // 见 `windowed-log.isWritableUnacceptable` 的 `allowLegacyStrong` 口径）。
    // 残余风险（协议明确要求如实记录）：若内存那份是**只清 text 的有损副本**、
    // 盘上那份更真，本批会按内存版本落盘。这条只对「弱证据 + 无任何进程内标记 +
    // 无合成 id + 不在列存前缀」的组合成立，且 `shellShapeWeakOnly` 计数可观测。
    const strongEvidence = evidence.some(isStrongShellEvidence)
    if (strongEvidence) return true
    if (evidence.length > 0) {
      // 仅弱证据：只计数 + 一次性码，**不回盘**（W2）。
      stats.shellShapeWeakOnly = (stats.shellShapeWeakOnly ?? 0) + 1
      if (!shellShapeWeakOnlyLogged) {
        shellShapeWeakOnlyLogged = true
        diag( //#FSP:110C3
          `SFP-WRITE-WEAK-ONLY-PASS seq=${String(event.seq)} type=${String(event.type)}`
          + ` weak=${evidence.filter(isWeakShellEvidence).slice(0, 4).join(',')}`
          + ' at=lib/write-guard.js:needsRepair（仅弱证据 → 不回盘、不拒批，按写侧既有的弱证据口径放行）',
        )
      }
    }
    // ## W4（2026-12-13）：`tool/ptc-dispatch.content` 是 vendor 壳化的载荷位
    //
    // 内层对它的判据早先只靠 `SHELL_MINIMAL` / `isSlimmedEvent` 两枚**进程内标记**
    // （WeakSet / Symbol，克隆即失效），外层 `index.js` 又根本不认它 —— 于是
    // 「无标记的 ptc 壳」在两层之间被当成合法事件。这里补一条**克隆安全**的形状判据
    // （只看事件本身，与 `shell-shape` 的弱证据同一口径），让内层一定去回盘；
    // 回不到真身即走 fail-closed 拒批，外层因此收到的是 `ok:false` 而不是壳批次。
    if (evidenceThrew) return true
    if (event.type === 'tool/ptc-dispatch' && emptyPtcContent(event.data?.content)) {
      stats.writePtcEmptyRefetch = (stats.writePtcEmptyRefetch ?? 0) + 1
      if (!writePtcEmptyRefetchLogged) {
        writePtcEmptyRefetchLogged = true
        diag( //#FSP:115B7
          `SFP-WRITE-PTC-EMPTY-REFETCH seq=${String(event.seq)} at=lib/write-guard.js:needsRepair`
          + '（tool/ptc-dispatch.content 为空（无标记克隆件）→ 按壳回补，补不到则拒批）',
        )
      }
      return true
    }
    // ## 判据一·补一：列存**占位正文**（克隆安全，2026-12-09 接入）
    //
    // `compactWriteHint(sessionId)` 暴露 `isPlaceholderSeq(seq)`：按 `(sessionId, seq)`
    // 重查 `BY_ID`，**不依赖事件对象身份**——宿主 `snapshotJsonValue` 克隆整批事件之后
    // 依然可用（事件对象上的非枚举 `placeholderBody` 标记过不了克隆边界，见
    // `isPlaceholderBody` 的说明）。它比下面的「`seq < prefixLength` + `bodyLooksEmpty`」
    // **更精确**：后者会把整个有损前缀都算上，前者只认构造期真正记为占位的那批 seq。
    //
    // ⚠️ 该访问器在 `hint.compact` 上（`liveGuardHint` 的形状是 `{ isLiveSkeleton, compact }`），
    // 且必须用可选调用：`hint` / `compact` 缺失或 `isPlaceholderSeq` 不是函数时**直接跳过，不抛**。
    const compactHint = hint?.compact
    if (compactHint !== undefined
      && compactHint !== null
      && typeof compactHint === 'object'
      && typeof compactHint.isPlaceholderSeq === 'function'
      && typeof event.seq === 'number'
      && compactHint.isPlaceholderSeq(event.seq) === true) {
      return true
    }
    // ## 判据一·补二：列存前缀区间（形态 B，O(1)）
    //
    // 列存 Materialize 出来的事件**没有任何跨克隆标记**：既不在 WeakSet 里，
    // 也没有 `skeleton-<seq>` 合成 id（`lib/compact-log.js` 的 `fillContent`
    // 只补占位正文块、不动 id）。所以旧的三条判据对它们**全部为 false** →
    // 静默放行 → 空正文写进磁盘（重读零报错，不可逆）。
    //
    // 唯一克隆安全的键是 `seq` + 列存自报的 `prefixLength`：
    // `seq = log.length` 只增不减，所以「seq 落在列存前缀里」的待写事件
    // 必然是列存材料化出来的有损副本，绝不可能是本次新追加的事件。
    const compact = hint?.compact
    if (compact !== undefined
      && typeof event.seq === 'number'
      && event.seq >= 0
      && event.seq < compact.prefixLength
      // **必须并联 `bodyLooksEmpty`**（与下面非列存分支对齐）：
      //
      // 列存分支早先只看「seq 落在列存前缀里」就判需要修复，于是两个方向都错：
      //   ① 漏判：`seq >= prefixLength` 的**尾部骨架克隆**（空正文）判不出来
      //      → 空正文写盘（不可逆）；
      //   ② 误判：fork / 回盘之后，批次里该 seq 已经是**盘上真身**，但
      //      `prefixLength` 是切换后仍然有效的静态区间 → 真身被判「仍需修复」
      //      → 按会话 id 再回盘 → 读不到 → `read-empty` 整批拒绝。
      // 所以这里与 `liveSkeletons` 分支同一条规则：**区间 + 正文确实为空**。
      && bodyLooksEmpty(event)) {
      return true
    }
    // 克隆兜底①：同 seq 在活动 log 里是骨架 **且这条正文确实为空**。
    //
    // **必须联合 `bodyLooksEmpty`**（缺陷 E2）：fork 子会话的 `log[seq]` 在内存里
    // 仍是骨架，但待写批次里可能已经是回盘出来的真身。只看 seq 会把真身误判成
    // 骨架 → 按子会话 id 再回盘（子文件还没有）→ 整批拒绝。
    //
    // 这里是**点查**（`isLiveSkeleton(seq)` = 旧 `liveSkeletons.has(seq)` 的
    // 逐字等价物，见 `liveGuardHint`）：只问批次里的 seq，不建整份表。
    // ## W6 已回滚（2026-12-14，用户裁决：回滚性能降级）
    //
    // 这里曾是「列存容器尾区间一律 `return true`」—— 于是**每一次写盘**都要对
    // `[prefixLength, log.length)` 的每条事件做一次回盘 I/O，属常态开销而非异常路径。
    // 按用户「所有导致性能下降的代码全部回滚」的口径删除此判据，**回到原来的 cheap 行为**：
    // 尾区间不加额外读盘，判据只走下面的标记 / 合成 id / 前缀区间（都是 O(1)）。
    //
    // ⚠️ 如实记录的缺口：未切换容器上 `seq >= prefixLength` 的**尾骨架克隆**因此
    //    既无点查也无区间判据 → `needsRepair === false` → 可能静默写空正文。
    //    这是已知的、被显式接受的回退（详见 `_review/fp-rv-guard.md`），不再加条件补救。
    const isLiveSkeleton = hint?.isLiveSkeleton
    if (isLiveSkeleton !== undefined
      && typeof event.seq === 'number'
      && isLiveSkeleton(event.seq)
      && bodyLooksEmpty(event)) {
      return true
    }
    // 克隆兜底②：合成 id（`skeleton-<seq>`）。这是唯一跨克隆存活的骨架特征，
    // 且**不依赖 seq 未被改写**。见 SYNTHETIC_ID 的说明。
    if (hasSyntheticId(event)) return true
    // ## 不再限制消息类型白名单（PR #4 诉求 5）
    //
    // 与 `isPlaceholderBody` 同一判据：`tool/ptc-dispatch` 的 `content` 也会被
    // `slimEvent` 清成 `[]` 并打标记。早先这里先过白名单，于是这类占位事件
    // 在写盘批次里被静默放行 —— 空正文落盘不可逆，而且重读零报错。
    return isSlimmedEvent(event)
  }

  /**
   * W10（2026-12-14）：写侧**单一**来源判定（克隆安全 + 确定性冲突裁决）。
   *
   * ## 为什么必须单一
   *
   * 写盘路径上原来有**两套独立**的来源判定：
   *   1. 本文件 `repairBatch` 内的 `??` 链（列存 `sourceOf` → provenance → 反查 → 标记 → **sessionId**）；
   *   2. `windowed-log.rehydrateForWrite`（`ledgerSource ?? shellSourceOfEvent ?? sessionId`）。
   * 两者**方向相反**：1 总能落到 `sessionId`，2 让账本优先。同一 seq 在两处得到不同答案时，
   * 拒批日志会归因为「源读不到」（读目标会话自己的文件、新会话还没文件），而不是真相「没有来源」。
   *
   * ## 裁决规则（高优先级胜，且**永远确定性**）
   *
   * | 优先级 | 来源 | 为什么排这里 |
   * |---|---|---|
   * | 0 | 列存 `sourceOf(seq)` | 按 `(sessionId, seq)` 查 `BY_ID`，克隆安全、零常驻 |
   * | 1 | 按**写盘 id** 登记的 provenance | 克隆会丢 Symbol，但 target→source 的映射不会丢 |
   * | 2 | 事件自带 `SHELL_SOURCE` | 只有**原始对象**才有效（克隆即丢） |
   * | 3 | 写盘 id 本身 | **显式「无来源」**：调用方据此可判定"没有更真的来源" |
   *
   * 冲突（≥2 个不同来源）时：最高优先级**胜**，其余进 `conflict` 让调用方计数/打码 ——
   * **不改变写入结果**，只把"两个来源打架"从静默变可观测。
   *
   * @param {{ event: object, seq: number }} item - 待修条目。
   * @param {object} ctx - 上下文。
   * @param {object | undefined} ctx.hint - 内存侧判据（可能带 `compact.sourceOf`）。
   * @param {Map<number, string> | undefined} ctx.provenance - 按写盘 id 登记的来源。
   * @param {string} ctx.sessionId - 写盘会话 id。
   * @returns {{ source: string, origin: string, conflict: { origin: string, id: string }[] }} 判定结果。
   */
  function resolveWriteSource(item, ctx) {
    const seq = item?.seq
    const sessionId = ctx?.sessionId
    /** @type {{ origin: string, id: string }[]} */
    const candidates = []
    const push = (origin, id) => {
      if (typeof id === 'string' && id !== '') candidates.push({ origin, id })
    }
    if (typeof seq === 'number') {
      push('compact', ctx?.hint?.compact?.sourceOf?.(seq))
      push('provenance', ctx?.provenance?.get(seq))
    }
    push('marker', skeletonSourceOf(item?.event))
    // 兜底：写盘 id 本身（**显式**标记 origin='self'，让调用方知道"没有更真的来源"）。
    push('self', sessionId)
    const winner = candidates[0]
    const source = winner === undefined ? sessionId : winner.id
    const origin = winner === undefined ? 'self' : winner.origin
    // 冲突 = 与胜者**不同**的来源（同 id 不同优先级不算冲突）。
    const conflict = candidates
      .slice(1)
      .filter(candidate => candidate.id !== source)
    return { source, origin, conflict }
  }
  /**
   * 收集内存侧的骨架判据 —— **按 seq 点查的闭包，不是建好的 seq 表**。
   *
   * ## 为什么不再建表（0.5.9 性能修复，实测确证）
   *
   * 旧实现无条件遍历 `session.log` 建一张 `seq → true` 的 Map：
   *
   *     for (let i = 0; i < log.length; i++) if (isSkeletonEvent(log[i])) seqs.set(i, true)
   *
   * 窗口化会话 90%+ 是骨架，于是**每一次写盘**都付一次 O(n)：
   * 实测 10 万条（9.8 万骨架）「追加 1 条并落盘」不装插件 3.77 ms → 装插件
   * 22.43 ms；斜率约 0.19~0.41 µs/骨架（`tools/probe-live-append.mjs`）。
   *
   * 但那张表**唯一的消费者**是 {@link needsRepair} 的成员判据：
   * `liveSkeletons.has(event.seq)` —— 也就是「活动 log 在该 seq 上的槽位
   * 是不是骨架」。这本来就是一次 O(1) 的数组索引，**没有任何调用方需要
   * 「整份 log 的骨架全集」**：`repairBatch` / `refuseBatch` 只查批次里那几条。
   * 所以这里改成闭包，判据逐字等价（`isSkeletonEvent(log[seq])`），
   * 但每次写盘只查 O(批次数)，与 `log.length` 无关。
   *
   * 等价性要点（改这里必须先读）：
   *   - 旧表的**键是 log 的下标**，查询键是 `event.seq`；本次实现同样用
   *     `log[event.seq]`，所以宿主保证的 `log[i].seq === i` 即便不成立也一致。
   *   - 旧实现对 `log[seq]` 是 `undefined`（空洞/越界）、非数字 key、
   *     非整数 key 一律 `has` 为 false；闭包逐条同样为 false。
   *   - 旧实现在「一条骨架都没有」时返回 `undefined`；闭包返回一个恒 false
   *     的判据。`needsRepair` 的结果完全相同（其他判据不受影响）。
   *
   * ## 为什么不按 session 缓存 seq 表（评估后否决）
   *
   * 缓存必须有精确的失效条件，而这个仓库里 `session.log` 的槽位会被**就地**
   * 改写，方向还不止一种：
   *   - 窗口化（`lib/windowed-log.js` `tryWindow`）`log[i] = skeleton`（真身→骨架，
   *     发生在 `prepare` 内部）；
   *   - `lib/surface-body.js:166` `session.log[seq] = 真身`（骨架→真身）；
   *   - `decompact()` 直接**换数组对象**（`session.log = out`）；
   *   - `windowed-log.stop()` 会把窗口化空洞尽量填回真身。
   * 任何一条漏判要么让真身被误判（多一次回盘，甚至误拒），要么让骨架被判
   * 放行（**不可逆空正文落盘**）。而「判定结果与改动前逐字一致」是硬约束——
   * 点查没有任何失效问题：它读的就是**调用当下的** `session.log`（与旧实现
   * 同一同步时刻），闭包只活一次 `repairBatch` 调用，不跨会话留存，也就没有
   * 泄漏（本文件刚修过 provenance 泄漏，不新增第二张按 id 累积的表）。
   *
   * ## 列存会话仍是 O(1) 且完全不碰 log
   *
   * 列存容器接上 `session.log` 之后，任何遍历都是对整个前缀的**全量物化**。
   * 所以列存优先：命中 `compactWriteHint` 就直接返回 `compact` 判据
   * （`prefixLength` + `sourceOf`），区间判定在 {@link needsRepair} 里做
   * 常数时间比较；没命中但 `log` 确实是列存容器时**宁可判据缺席**，也不遍历。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined}
   *   判据；没有时 undefined。
   */
  /**
   * 「活动 log 在该 seq 的槽位是不是骨架」的**点查**闭包（O(1)，不建表）。
   *
   * 列存容器**必须**排除：对容器点查前缀 = 逐条物化，等价于全量物化。
   * 切换（`decompact()`）之后 `session.log` 已是真数组，那批有损副本在切换时
   * 被 `markPrefix` 打过骨架标记，所以点查安全且与非列存分支逐字一致。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {((seq: unknown) => boolean) | undefined} 点查闭包；不可用时 undefined。
   */
  function liveSkeletonLookup(sessionId) {
    if (typeof sessionOf !== 'function') return undefined
    let session
    try {
      session = sessionOf(sessionId)
    } catch (error) {
      // ## 判据缺席 = 放行（最危险方向）
      //
      // 这里产出的是 `needsRepair` 的第一层判据 `isLiveSkeleton(seq)`。抛错后
      // 返回 undefined → 守卫只剩「写入方打的标记」这一层，而标记**不跨拷贝边界**
      // （`structuredClone` / JSON 往返 / spread 都丢）→ 克隆骨架被静默放行、
      // 空正文落盘不可逆。码 + 计数让"判据坏过几次"可观测。
      noteSuppressed('writeguard.live-skeleton-lookup', error, diag)
      return undefined
    }
    if (session === null || typeof session !== 'object') return undefined
    const log = session.log
    // 双保险：即使 compactWriteHint 没命中（实例/ID 对不上），也不许遍历/点查容器。
    // 容器 = 全量物化，宁可判据缺席（走标记判据）也不接受这次开销。
    if (isCompactLogContainer(log)) return undefined
    if (!Array.isArray(log)) return undefined
    // 点查判据：与旧「全量建表 + `has(seq)`」逐字等价，但只查被问到的 seq。
    // 旧表以 log 下标为键，这里同样以 `seq` 直接索引。
    return (seq) => typeof seq === 'number'
      && seq >= 0
      && seq < log.length
      && isSkeletonEvent(log[seq])
  }

  function liveGuardHint(sessionId) {
    // 列存优先级最高：命中就不许再碰 log 的**前缀**。
    const compact = compactWriteHint(sessionId, sessionOf, diag)
    if (compact !== undefined) {
      // ## 未切换容器：**判据缺席**（W6 的「尾区间一律回盘」已按红线 2 回滚）
      //
      // 未切换时 `session.log` 是混合容器，点查 = 物化；所以这里不给点查闭包，
      // 前缀安全由 `prefixLength` + `bodyLooksEmpty` 区间判据（O(1)）负责，
      // **尾区间不做任何额外读盘**（否则每次写盘都多一次回盘 I/O）。
      // 代价：`seq >= prefixLength` 的尾骨架克隆没有内存判据 → 可能静默写空正文，
      // 这是被显式接受的已知缺口（`_review/fp-rv-guard.md`）。
      // ## W6 已回滚（2026-12-14）：未切换容器**恢复原来的一行**
      //
      // 原行为就是 `{ isLiveSkeleton: undefined, compact }`：尾区间不做任何额外读盘，
      // 前缀安全由 `prefixLength` + `bodyLooksEmpty` 区间判据负责（O(1)）。
      // 尾骨架克隆的缺口被显式接受（见 `needsRepair` 处的说明与 `_review/fp-rv-guard.md`）。
      if (compact.switched !== true) return { isLiveSkeleton: undefined, compact }
      // 已切换（`decompact()` 之后）：`session.log` 已是真数组，
      // 前缀那些有损副本在切换时被 `markPrefix` 打了骨架标记，
      // 所以这里**重算**点查判据（O(1) 数组索引），补齐
      // 「尾部骨架克隆」这一类：只靠 `prefixLength` 判不出 `seq >= prefixLength`
      // 的骨架克隆（见 {@link needsRepair} 的说明）。
      const live = liveSkeletonLookup(sessionId)
      return live === undefined
        ? { isLiveSkeleton: undefined, compact }
        : { isLiveSkeleton: live, compact }
    }
    const live = liveSkeletonLookup(sessionId)
    return live === undefined ? undefined : { isLiveSkeleton: live, compact: undefined }
  }

  /**
   * 该事件是否**正文为空**（骨架形态）。
   *
   * ## 为什么需要这个判据（缺陷 E2，两层叠加时实测）
   *
   * `liveSkeletons`（活日志里哪些 seq 是骨架）单独用会**误杀真事件**：
   * fork 出来的子会话，其 `log[1..n]` 在内存里仍是骨架，但写盘批次里可能
   * 已经是 `rehydrateForWrite` 回盘出来的**真身**。真身的 seq 与骨架相同，
   * 于是被判「仍需修复」→ 按子会话 id 回盘 → 子会话文件还没有 → 整批拒绝。
   *
   * 实测症状：`handle.rehydrateForWrite -> repaired=3900 dropped=0`（修好了），
   * 紧接着 `WRITEGUARD-REFUSE reason=read-empty`（又被自己拒掉）。
   *
   * 所以 seq 判据必须**与「正文确实为空」联合**才算数。
   *
   * ## 局限（务必看：这条启发式只用于「待写批次」，不用于磁盘读回的 hit）
   *
   * 非消息类骨架把所有数组压成 `[]`，所以「没有非空数组」可以当作空正文的
   * **近似**。但真身也可能本来就没有数组字段（如 `turn/start` 的 `{turn:1}`），
   * 于是近似会把真身误判为空。
   *
   * 因此：这个函数只用于**首次判定待写批次**（此时事件要么是骨架、要么是
   * 明显有正文的真身），**绝不用于判断磁盘读回的 `hit`**——那一步用
   * {@link hitStillEmpty}，它不参考内存状态。
   *
   * @param {object} event - 待判定事件。
   * @returns {boolean} 正文是否为空（骨架近似）。
   */
  function bodyLooksEmpty(event) {
    if (event === null || typeof event !== 'object') return false
    const data = event.data
    if (data === null || typeof data !== 'object') return true
    // 消息类：看 content 数组是否为空。
    if (MESSAGE_EVENT_TYPES.has(event.type)) {
      const message = event.type === 'user/message' ? data : data.message
      if (message === null || typeof message !== 'object') return true
      return Array.isArray(message.content) && message.content.length === 0
    }
    // 非消息类骨架：所有数组都被压成 `[]`。只要存在**非空**数组就是真身。
    for (const key of Object.keys(data)) {
      const value = data[key]
      if (Array.isArray(value) && value.length > 0) return false
    }
    return true
  }

  /**
   * 从磁盘读回的 `hit` 是否**仍不可用**（真壳）。
   *
   * ## 为什么不复用 {@link needsRepair}（缺陷 E3，实测）
   *
   * `needsRepair` 会查活动 log 该 seq 是否骨架——这个判据对待写批次成立，
   * 但对磁盘读回的 hit 完全错误：hit 来自磁盘，内存里那个 seq 是骨架只说明
   * 「我们窗口化过它」，不说明磁盘上是空的。复用它会让 `turn/start` 这类
   * 无数组字段的真身被近似判空 → 永远判「补不到」→ 整批拒绝。
   *
   * ## 证据分级（`lib/shell-shape.js` 的现成 API，**唯一判据来源**）
   *
   * - **强证据**（`synthetic-id` / `time-zero` / `source-missing-provider-model` /
   *   `message-shape-missing`）：出现任意一条 → 判壳、拒绝（磁盘上出现这些指纹只能是壳）；
   * - **弱证据**（路径型，含 `title` / `header.tools[*].description` 等位置）：
   *   **不得单独判壳**——磁盘上真实存在「文本块全空」的合法消息与「合法空
   *   `description` 的工具」。只有「内存事件确有正文（`hasRealPayload(event)`）
   *   而盘上这份没有」时才判壳；
   * - 其余弱证据命中 → 判**合法空正文**，放行（写盘），计
   *   `stats.legitEmptyText` 并打 `SFP-SHELL-SHAPE-LEGIT-EMPTY`。
   *
   * 本函数（以及本文件）**不自带任何壳形状判据**：全部经 `shell-shape` 的
   * `shellEvidenceOf` / `isStrongShellEvidence` / `isWeakShellEvidence` 分流。
   *
   * @param {object} hit - 从磁盘读回的事件。
   * @param {object | undefined} event - 内存侧原始（待写）事件，用于判「谁丢了正文」。
   * @param {string} sessionId - 会话 id（诊断用）。
   * @returns {boolean} 是否仍不可用。
   */
  /**
   * A1 留痕：**未知类型 + 空 data** → 放行，但必须打唯一码 + 计数（决策见 `WRITE_TYPE_UNKNOWN`）。
   *
   * 只留痕、不拒绝：未知类型里有大量合法结构事件（`turn/start`、`model/selection` 等），
   * 强档拒绝会误杀正常写入；但也不能让它继续静默走 `payloadUnjudged`。
   *
   * @param {object | undefined} event - 事件（内存侧那份）。
   * @param {string} sessionId - 会话 id。
   * @param {string} at - 打印位置（`hitStillEmpty` | `repairBatch`）。
   * @returns {boolean} 是否命中（命中即已计数 + 打印）。
   */
  function noteUnknownTypeWrite(event, sessionId, at) {
    if (event === null || typeof event !== 'object') return false
    if (payloadSurfaceOf(event) !== PAYLOAD_SURFACE_UNKNOWN) return false
    const data = event.data
    const possiblyEmptied = data === undefined
      || data === null
      || (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0)
    if (!possiblyEmptied) return false
    stats.typeUnknownWrite += 1
    diag( //#FSP:16910
      `[G16910]  ${WRITE_TYPE_UNKNOWN} type=${String(event.type)} seq=${String(event.seq)}`
      + ` at=lib/write-guard.js:${at}`,
    )
    return true
  }

  function hitStillEmpty(hit, event, sessionId) {
    if (hit === null || typeof hit !== 'object') return true
    // 进程内标记（WeakSet / 旧 Symbol）对**磁盘新解码对象**一律不命中，只作廉价前置。
    if (isSkeletonEvent(hit)) return true
    if (isSlimmedEvent(hit)) return true
    // W7（2026-12-13）：盘上那份的判据抛错 = **仍不可用（壳）**。
    //   早先直接 `shellEvidenceOf(hit)`：抛错会冒成裸异常，或在上游被 catch 成
    //   「无证据」→ 盘上那份被判干净 → 内存有损副本（或空正文）原样落盘。
    //   与 `needsRepair` / `repairTierOf` 的 catch 同向：不知道就按壳。
    let evidence
    try {
      evidence = shellEvidenceOf(hit)
    } catch (error) {
      stats.evidenceThrewRefetch = (stats.evidenceThrewRefetch ?? 0) + 1
      if (!evidenceThrewLogged) {
        evidenceThrewLogged = true
        diag( //#FSP:16D62
          `SFP-WRITE-EVIDENCE-THREW-HIT seq=${String(hit?.seq)} type=${String(hit?.type)}`
          + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/write-guard.js:hitStillEmpty（盘上那份判据抛错 → 判壳拒批）',
        )
      }
      return true
    }
    // ① 强证据 → 壳。**但同组 legacy 缺陷不算判壳理由**（见 ①'）。
    const strongOnHit = evidence.filter(isStrongShellEvidence).sort()
    if (strongOnHit.length > 0) {
      // ## ①' legacy 同组豁免（2026-12-09，§3c 交叉回归修复 + N3 修正）
      //
      // 强证据的隐含前提是「盘上一定有一份干净真身」。这个前提对 **legacy 数据不成立**：
      // `slim-events` 的让位闸门会把「老会话」形态（`assistant/message` 缺
      // `source.provider/model`、消息类 `data` 缺失）**原样返回真身**（不骨架化）；
      // 这类真身本身带强证据，磁盘上那份**同样**带（同一个缺陷），于是老逻辑
      // 「强证据 → 拒绝整批」会把**正常老会话打死**（发不出消息）。
      //
      // 规则：**内存侧与盘上那份携带同一组强证据名**（排序后逐字相等，不做模糊匹配）→
      // 判为 legacy 真身：**只把「强证据」这一条从判壳理由里剔除，然后继续往下跑**
      // 既有的弱证据判定（②→③→④→⑤）。
      //
      // ⚠️ N3 修正（2026-12-09）：早先这里直接 `return false` 早退 —— 于是
      // 「两侧同组强证据 **且** 盘上正文被清空」的事件会绕过 ③/④ 的载荷比对，
      // 把**空正文写回磁盘**（不可逆）。同组只说明「缺陷相同」，不说明「正文没丢」，
      // 所以必须继续判定：仅当弱证据侧也证明「无载荷丢失」时才放行。
      //
      // 为什么 `synthetic-id` / `time-zero` 也走同组规则：它们是**壳的指纹**，正常只在
      // 「壳 vs 干净真身」的单侧出现（单侧 → 仍拒绝）。两侧同时出现的概率极低（盘上
      // 真身带合成 id 或 time=0 只可能是历史上被写坏过），若真出现且**逐字同组**，
      // 说明「内存与盘上是同一份内容」——此时拒绝只会让该会话永久写不进去；
      // 但仍要过弱证据查（同组不等于正文没丢）。
      // W7（2026-12-13）：内存侧判据抛错 → 没有「同组」可比，按**不同组**（拒批）。
      let memoryStrong = []
      if (event !== null && typeof event === 'object') {
        try {
          memoryStrong = shellEvidenceOf(event).filter(isStrongShellEvidence).sort()
        } catch {
          memoryStrong = []
        }
      }
      const sameDefect = memoryStrong.length > 0
        && JSON.stringify(memoryStrong) === JSON.stringify(strongOnHit)
      if (!sameDefect) return true
      // 同组：记帐后**不早退**，把「强证据」视为不构成判壳理由，继续走 ②③④⑤。
      stats.legacySameDefect += 1
      diag( //#FSP:179A2
        `[G179A2]  SFP-WRITE-LEGACY-SAME-DEFECT id=${String(sessionId).slice(0, 16)}`
        + ` seq=${String(hit.seq)} evidence=${strongOnHit.join(',')} at=lib/write-guard.js:hitStillEmpty`,
      )
    }
    // ## ⑤'' 第 5 张否决票（2026-12-10，`shell-contract` 实查）：
    // **内存是弱证据、盘上同一 seq 没有这组弱证据** → 内存那份是盘上真身的有损副本。
    //
    // 读侧会对弱证据判假并 refetch（`weakEvidenceRefetch`），但写侧此前**只按盘上那份
    // 的证据**决定放行（②/⑤），于是「内存有损、盘上干净」的批次被原样落盘 →
    // 覆盖真身，**静默且不可逆**。
    //
    // 判据必须是「**盘上更真**」，不是「内存有弱证据」：只有盘上缺这组弱证据名时
    // 才回补；两侧同组（合法空载荷 / 同组 legacy）仍然放行，不误伤。
    // W7（2026-12-13）：内存侧判据抛错同样按壳处理（不冒泡、不放行）。
    let memoryEvidence = []
    if (event !== null && typeof event === 'object') {
      try {
        memoryEvidence = shellEvidenceOf(event)
      } catch (error) {
        stats.evidenceThrewRefetch = (stats.evidenceThrewRefetch ?? 0) + 1
        if (!evidenceThrewLogged) {
          evidenceThrewLogged = true
          diag( //#FSP:17EE8
            `SFP-WRITE-EVIDENCE-THREW-MEMORY seq=${String(event?.seq)} type=${String(event?.type)}`
            + ` detail=${String(error?.message ?? error).replace(/\\s+/gu, ' ').slice(0, 160)}`
            + ' at=lib/write-guard.js:hitStillEmpty（内存侧判据抛错 → 判壳拒批）',
          )
        }
        return true
      }
    }
    const memoryWeak = memoryEvidence.filter(isWeakShellEvidence)
    if (memoryWeak.length > 0) {
      const hitWeak = new Set(evidence.filter(isWeakShellEvidence))
      const memoryMoreLossy = memoryWeak.some((name) => !hitWeak.has(name))
      if (memoryMoreLossy) {
        stats.writeWeakEvidenceRefetch += 1
        if (!writeWeakEvidenceRefetchLogged) {
          writeWeakEvidenceRefetchLogged = true
          diag( //#FSP:181FE
            `SFP-WRITE-WEAK-EVIDENCE-REFETCH seq=${String(hit.seq)}`
            + ` type=${String(hit.type)} weak=${memoryWeak.join(',')}`
            + ` id=${String(sessionId).slice(0, 16)} at=lib/write-guard.js:hitStillEmpty`
            + '（内存有损、盘上更真 → 必须回补，不许把有损副本落盘）',
          )
        }
        return true
      }
    }
    const weak = evidence.some(isWeakShellEvidence)
    // ② 无弱证据（含「表外类型」：`shellEvidenceOf` 给不出证据）→ 维持放行，但**计数**。
    //    不凭空加判据：类型不在 `shell-shape` 覆盖范围内时，这里只记账不判定。
    if (!weak) {
      // A1：未知类型 + 空 data → 放行，但**必须显式留痕**（不静默；详见 WRITE_TYPE_UNKNOWN）。
      noteUnknownTypeWrite(event ?? hit, sessionId, 'hitStillEmpty')
      // ## 三态（2026-12-14，用户红线 4）：`unknown` 必须显式记账
      //
      // 旧判据是布尔 `hasRealPayload(hit)`：它对**表外类型**（`payloadSurfaceOf` 给
      // `unknown`）恒返回 false → 走进下面这个 `payloadUnjudged` 计数。那条路径只覆盖
      // 「判不了且无弱证据」的一种形态。改成三态后分别处理：
      //   - `known-real`   → 内存确有正文，无需记账（走 ③/④ 的既有比对）；
      //   - `known-empty`  → 已知空正文，合法放行（不记账）；
      //   - `unknown`      → **判不了**，计 `payloadUnjudged` + `notePayloadUnjudged('write')`。
      const hitState = hit === null || typeof hit !== 'object' ? PAYLOAD_SURFACE_UNKNOWN : payloadSurfaceOf(hit)
      if (hitState === PAYLOAD_SURFACE_UNKNOWN) {
        stats.payloadUnjudged += 1
        // 红线 4：只否决「冒充真身」，不否决「给标量消费者壳」——这里仅记账，不拒写。
        notePayloadUnjudged('write', hit)
        diag( //#FSP:18996
          `[G18996]  SFP-SHELL-SHAPE-UNJUDGED id=${String(sessionId).slice(0, 16)}`
          + ` seq=${String(hit.seq)} type=${String(hit.type)} at=lib/write-guard.js:hitStillEmpty`
          + ' state=unknown（载荷面判不了：记账并计数，不把未知类型当 known-empty 放行）',
        )
      }
      return false
    }
    // ③ 弱证据：内存有真载荷、盘上没有 = 壳。
    //
    // ## 三态（2026-12-14，用户红线 4）：`unknown` **计 offender**
    //    旧布尔 `hasRealPayload` 对判不了的类型恒 false → 「内存/盘上都判不出」被当成
    //    「都没有载荷」→ 落到 ⑤ 合法空正文**放行**（壳静默落盘）。现在：
    //      - `known-real` 内存 + 盘上非 real → **真壳** → `return true`（回补）；
    //      - `known-empty` 两侧都空 → 合法空正文，交给 ⑤；
    //      - `unknown` 任一侧判不了 → **不许冒充真身** → `return true`（回补；补不到走
    //        fail-closed 拒批），并 `notePayloadUnjudged('write')` 记账。
    const memoryState = event === null || typeof event !== 'object' ? PAYLOAD_SURFACE_UNKNOWN : payloadSurfaceOf(event)
    const diskState = hit === null || typeof hit !== 'object' ? PAYLOAD_SURFACE_UNKNOWN : payloadSurfaceOf(hit)
    if (memoryState === PAYLOAD_SURFACE_UNKNOWN || diskState === PAYLOAD_SURFACE_UNKNOWN) {
      notePayloadUnjudged('write', memoryState === PAYLOAD_SURFACE_UNKNOWN ? event : hit)
      stats.payloadUnjudged += 1
      return true
    }
    if (memoryState === PAYLOAD_SURFACE_KNOWN_REAL && diskState !== PAYLOAD_SURFACE_KNOWN_REAL) return true
    // ④ `hasRealPayload` 判不了的**表外类型**（如 `request/header.tools[*].description`）：
    //    按证据路径逐条比对内存侧同一路径（路径来自 `shell-shape`，不是本地判据）。
    //    取值与非空判定统一走 `shell-shape` 的公开实现（`payloadValueAt` +
    //    `isNonEmptyPayloadValue`），本文件不再保留本地副本（单一权威）。
    for (const name of evidence) {
      if (isNonEmptyPayloadValue(payloadValueAt(event, name))) return true
    }
    // W4（2026-12-13）：`tool/ptc-dispatch` 的 `content` 整段被清空 = **载荷真丢**
    //
    //   它唯一的证据是路径型弱证据 `payload-emptied:content`，而 `hasRealPayload`
    //   （④）对这类事件又判不出「内存侧还有载荷」（ptc 的载荷在 `data.content` 里，
    //   不在 `message.content`）—— 两侧都「无载荷」时它就落到 ⑤ 被判合法空正文
    //   **放行**。这与外层 `index.js` 的判据相反（外层根本不认这个类型），两层之间
    //   因此各自放行一半。行为对齐外层：**写侧不认 ptc 空 content 为合法**，
    //   回盘拿不到真身就按强档拒批（见 `repairTierOf`）。
    if (hit.type === 'tool/ptc-dispatch' && emptyPtcContent(hit.data?.content)) {
      stats.writePtcEmptyRefetch = (stats.writePtcEmptyRefetch ?? 0) + 1
      return true
    }
    // ⑤ 仅弱证据、且内存侧同一路径也没有载荷可丢 → 合法空正文，放行（计数 + 记账）。
    stats.legitEmptyText += 1
    diag( //#FSP:19652
      `[G19652]  SFP-SHELL-SHAPE-LEGIT-EMPTY id=${String(sessionId).slice(0, 16)}`
      + ` seq=${String(hit.seq)} at=lib/write-guard.js:hitStillEmpty`,
    )
    return false
  }

  /**
   * 强档里是否只有「形状」证据（没有进程内标记 / 合成 id / 活骨架 / 列存前缀这些
   * 能证明是**旧壳**的证据）。仅 shape 强档的新事件应交给 beyond-tail 判定，
   * 不能因为新追加的空正文形状就整批拒写（issue #19）。
   */
  function isShapeOnlyRepair(event, hint) {
    if (event === null || typeof event !== 'object') return false
    if (event[SHELL_MINIMAL] === true) return false
    if (isSkeletonEvent(event) || isSlimmedEvent(event) || hasSyntheticId(event)) return false
    const compact = hint?.compact
    if (compact !== undefined && compact !== null && typeof event.seq === 'number') {
      if (typeof compact.isPlaceholderSeq === 'function' && compact.isPlaceholderSeq(event.seq) === true) return false
      if (typeof compact.prefixLength === 'number' && event.seq >= 0 && event.seq < compact.prefixLength) return false
    }
    if (typeof hint?.isLiveSkeleton === 'function') {
      try {
        if (hint.isLiveSkeleton(event.seq) === true) return false
      } catch {
        return false
      }
    }
    return true
  }

  /** 回盘强度：`strong` 必须成功（拿不到真身就拒写整批），`weak` 同样必须成功（失败=显式失败）。 */
  const REPAIR_TIER_STRONG = 'strong'
  const REPAIR_TIER_WEAK = 'weak'

  /**
   * 一条待修事件属于哪一档（**只决定失败方式，不决定是否修**）。
   *
   * - **强**：进程内标记 / 合成 id / `shell-shape` 的强证据名，以及**所有非形状类判据**
   *   （保守：判不出强弱的一律当强，绝不降级）；
   * - **弱**：`needsRepair` 命中、且唯一依据是 `shell-shape` 的弱证据（如
   *   `payload-emptied:content`、`header.tools[*].description`、`title`）。
   *
   * 两档都**必须回盘**（分块读）；差别只在失败时：强 → `refuseBatch`（拒整批），
   * 弱 → `refuseWeakBatch`（显式失败 + 受影响 seq 列表）。**都不许原样放行**。
   *
   * @param {object} event - 待写事件。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint - 内存侧判据。
   * @returns {'strong' | 'weak' | undefined} 不需要回盘时为 undefined。
   */
  function repairTierOf(event, hint) {
    if (!needsRepair(event, hint)) return undefined
    if (isSkeletonEvent(event) || isSlimmedEvent(event) || hasSyntheticId(event)) return REPAIR_TIER_STRONG
    // W7（2026-12-13）：判据抛错时**不许**在这里再冒泡成裸异常，也不许落进 I/O
    //   「弱证据分档」。按**强证据**处理（回盘拿不到 → `refuseBatch` 整批拒绝），
    //   与 `needsRepair` 的 catch 同向。
    let evidence
    try {
      evidence = shellEvidenceOf(event)
    } catch (error) {
      stats.evidenceThrewRefetch = (stats.evidenceThrewRefetch ?? 0) + 1
      if (!evidenceThrewLogged) {
        evidenceThrewLogged = true
        diag( //#FSP:1A2C0
          `SFP-WRITE-EVIDENCE-THREW-TIER seq=${String(event?.seq)} type=${String(event?.type)}`
          + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/write-guard.js:repairTierOf（判据抛错 → 按强证据分档）',
        )
      }
      return REPAIR_TIER_STRONG
    }
    if (evidence.some(isStrongShellEvidence)) return REPAIR_TIER_STRONG
    // W4（2026-12-13）：无标记的 `tool/ptc-dispatch` 空 content **一律强档** ——
    // 它的证据只是 `payload-emptied` 弱证据，但载荷整段消失属于不可逆损坏，
    // 且回盘永远拿得到真身（源文件里有），所以不该按弱档「失败就放行 + 计数」。
    if (event.type === 'tool/ptc-dispatch' && emptyPtcContent(event.data?.content)) return REPAIR_TIER_STRONG
    // ## W2 (2026-12-13): 仅弱证据时这里根本不会进来（needsRepair 已不再为它返回 true）；
    //    万一被列存区间等非形状判据带进来，也按强档处理（它们不是「弱证据」本身）。
    if (evidence.some(isWeakShellEvidence)) return REPAIR_TIER_WEAK
    // 走到这里说明触发 needsRepair 的是列存前缀 / 活会话骨架点查等**非形状**判据：
    // 它们不是「弱证据」，按强处理（不许因分档而放松拒写线）。
    return REPAIR_TIER_STRONG
  }

  /**
   * 弱证据回盘失败 → **显式失败该批次**（唯一码 `weak-repair-failed`）。
   *
   * ## 为什么不能「放行 + 计数」（用户裁决 2026-12-09）
   *
   * 「跳过修复、照常写盘」等于把可能损坏的壳写进会话文件，属**静默错误**：
   * 重读零报错、事后无从发现。所以弱证据修不了时也必须**不写**：
   * 报错带唯一码与受影响 seq 列表，让调用方/用户看见失败。
   * 一句话：**「修不了就不写」>「写进去再说」**。
   *
   * ## 受影响 seq 未确定时**不许报 0**（排障要求，2026-12-09）
   *
   * `seqs` 里的非数字项（如「缺 seq 的弱证据」）会被过滤掉；过滤后为空时说明
   * **受影响范围未确定**，文案写 `seqs=<unknown>` / `failed=unknown`，并单独计
   * `stats.weakRepairSeqUnknown`，绝不静默报 `failed=0`（那会让排障看不见范围）。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 原批次。
   * @param {readonly unknown[]} seqs - 回盘失败的 seq 列表（可能含非数字项）。
   * @returns {never} 总是抛出。
   */
  // W2 (2026-12-13)：本函数已**没有调用点**（弱证据不再回盘、失败也不再拒批），
  // 保留实现是为了让旧探针/外部 `import` 与诊断文案不失效；不要重新接线。
  function refuseWeakBatch(sessionId, events, seqs) {
    const known = Array.isArray(seqs) ? seqs.filter((seq) => typeof seq === 'number') : []
    const unresolved = known.length === 0
    if (unresolved) stats.weakRepairSeqUnknown += 1
    else stats.dropped += known.length
    diag( //#FSP:1AEC7
      `[G1AEC7]  SFP-WRITE-WEAK-REPAIR-FAILED id=${String(sessionId).slice(0, 16)}`
      + ` count=${unresolved ? 'unknown' : known.length} at=lib/write-guard.js:repairBatch`,
    )
    const preview = unresolved
      ? '<unknown>'
      : `${known.slice(0, 16).join(',')}${known.length > 16 ? ',…' : ''}`
    throw new Error( //#FSP:1B014
      `session-firstpaint: refusing to write batch for session "${sessionId}" (weak-repair-failed): `
      + `weak shell evidence could not be rehydrated from disk for seqs=[${preview}]`
      + ` (failed=${unresolved ? 'unknown' : known.length}, batch=${events.length}); 修不了就不写`,
    )
  }

  /** 无 meta 的 legacy reader 用于「盘上不存在」判定的次数 + 一次性码（生产不应出现）。 */
  let rangeNoMetaLogged = false
  function noteRangeNoMeta(source) {
    stats.writeRangeNoMeta += 1
    if (rangeNoMetaLogged) return
    rangeNoMetaLogged = true
    diag( //#FSP:1B284
      `SFP-WRITE-RANGE-NO-META id=${String(source).slice(0, 16)}`
      + ' at=lib/write-guard.js（reader 未返回 rangeReadMetaOf：按 legacy 兼容放行）',
    )
  }

  /**
   * 「新事件 vs 真空洞」探针：盘上 `seq` **之后**还有没有事件（有界读 1 条，不猜）。
   *
   * 依据：seq 只追加且稠密 ⇒
   *   - `seq` 之后还有事件 → 该 seq 落在盘中间却缺失 = **真空洞** → 必须显式失败；
   *   - `seq` 之后没有事件 → 该 seq 在盘尾之外 = **新事件**（盘上本来就没有）→ 放行写盘。
   *
   * ## meta 契约（用户要求把剩余假设显式化）
   *
   * `range-reader` 的 meta（`lib/range-reader.js:1807-1832`）：
   *   - `truncated && clamped` = 索引不完整且越过可确证末尾 → 不能证明「盘上没有更多事件」；
   *   - `tailCorrupt` 同义；
   *   - **纯 `clamped`（truncated === false）可证明安全**：完整索引的 `availableEnd` = 最后一条
   *     事件 + 1，请求区间在它之外 ⇒ 磁盘确实还没写到这里（正常 append 依赖这条，不能 fail-closed）；
   *   - 无 meta = 旧 reader/离线夹具；生产注入点全部走 `createRangeReader`（必带 meta），
   *     这里按 legacy 兼容并计数 `writeRangeNoMeta`。
   * 抛错（坏帧/torn/短读/I/O）同样不可信：正常越过磁盘末尾返回 `[]`，不抛。
   * 任何不可信结论一律 `unknown`（调用方拒写），绝不返回 beyond-tail。
   *
   * @param {string} source - 来源会话 id。
   * @param {number} seq - 待判定的 seq。
   * @returns {'hole' | 'beyond-tail' | 'unknown'} 判定。
   */
  function probeBeyond(source, seq) {
    // 回盘能力不可用时无法判定「新事件 vs 真空洞」：返回 `unknown` 由调用方按
    // **失败**处理（不放行写盘）——与「读失败无法判定」同一保守口径。
    if (rangeReader === undefined) return 'unknown'
    try {
      const above = rangeReader({ id: source }, seq + 1, seq + 1 + NEW_EVENT_PROBE_EVENTS)
      // 1) 确实看到更多事件：即使索引截断/收窄，事件本身是「盘上存在」的确证。
      if (Array.isArray(above) && above.some((event) => typeof event?.seq === 'number' && event.seq > seq)) {
        return 'hole'
      }
      // 2) 没看到：只有**可信读**才能判 beyond-tail。
      const meta = rangeReadMetaOf(above)
      const trust = rangeMetaTrustOf(meta)
      if (trust === 'legacy') noteRangeNoMeta(source)
      if (trust === 'untrusted') {
        stats.newEventProbeUntrusted = (stats.newEventProbeUntrusted ?? 0) + 1
        diag( //#FSP:1BCF7
          `SFP-WRITE-PROBE-UNTRUSTED id=${String(source).slice(0, 16)} seq=${seq}`
          + ` truncated=${meta?.truncated === true} clamped=${meta?.clamped === true}`
          + ` tailCorrupt=${meta?.tailCorrupt === true} got=${typeof meta?.got === 'number' ? meta.got : -1}`
          + ' at=lib/write-guard.js:probeBeyond（索引截断/收窄 → 不能判 beyond-tail，按失败处理）',
        )
        return 'unknown'
      }
      // `trusted`：完整索引；纯 clamped 时 availableEnd 是完整事实，请求区间之外 ⇒ 盘上确实没有更多事件。
      return 'beyond-tail'
    } catch (error) {
      // 正常「越过磁盘末尾」返回 []，不抛；抛错 = 读不可信（坏帧 / torn / 短读 / I/O）。
      // 分类只读结构化字段（ctx.got / code / cause.code / torn），reason 仅做诊断展示。
      const shape = readFailureShape(error)
      stats.newEventProbeUntrusted = (stats.newEventProbeUntrusted ?? 0) + 1
      const reason = String(error?.reason ?? error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)
      // diag 槽位锚点：避开与 packed-shell 渲染码冲突（无运行时作用）
      diag( //#FSP:1C1A9
        `SFP-WRITE-PROBE-UNTRUSTED id=${String(source).slice(0, 16)} seq=${seq}`
        + ` got=${shape.got ?? -1} torn=${shape.torn} structured=${shape.structured} reason=${reason}`
        + ' at=lib/write-guard.js:probeBeyond（读失败/坏帧 → 不能判 beyond-tail，按失败处理）',
      )
      // 区间内确实拿到过事件（短读/不连续）→ 该 seq 之后有事件，不是盘尾。
      if (shape.got !== undefined && shape.got > 0) return 'hole'
      return 'unknown'
    }
  }

  /**
   * 把一批事件里的占位正文换成真实事件。
   *
   * ## A-P0「禁止回退」：**增量写盘不再整份 `decompact`**
   *
   * 改前这里对列存会话**无条件** `hint.compact.decompact()`：真机第一次
   * `persistBatch` 就把容器切回真数组，`in-place append` 的内存收益在首次写盘后归零。
   * 现在按**写盘入口**分两种口径：
   *
   * | 入口 | 口径 | 行为 |
   * |---|---|---|
   * | `persistBatch`（增量追加） | `mode = 'append'` | **不切换**；只把本批次需要的 seq 物化成真身（`writeMaterializeSeqs`），写完后容器仍是列存（`isSwitched === false`） |
   * | `materialize`（原子重写整份） | `mode = 'full'` | 宿主明确要整份真数组 → 允许切换，但**必须打码** `SFP-COMPACT-DECOMPACT-REQUESTED reason=full-array-materialize` |
   *
   * 写后不切换的安全性依据：批次里 `seq < prefixLength` 的条目一律被
   * {@link needsRepair} 的列存区间判据命中（`prefixLength` 是克隆安全键），
   * 由内存/磁盘回盘成真身；`seq >= prefixLength` 的条目本来就在尾部真身区。
   * 所以交给宿主的数组里每一条都是真身，不依赖「数组身份」。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 待写入的事件。
   * @param {'append'|'full'} mode - 写盘口径（见上表）。
   * @returns {object[]} 修复后的事件数组（可能原样）。
   */
  // ==================== issue #17（2026-12-16）：超时重试的幂等判定 ====================
  /** 一次「已提交」校验最多覆盖多少条（超过就 fail-closed，绝不为幂等去分块全读前缀）。 */
  const LATE_VERIFY_MAX_EVENTS = 64

  /**
   * 判定「超时那一批是否已经写进盘」。
   *
   * 只在 {@link lateSuspicionOf} 命中、且本次批次的 seq 区间与嫌疑区间**重叠**时才读盘；
   * 读的是**一段连续尾区间** `[firstSeq, lastSeq]`（≤ {@link LATE_VERIFY_MAX_EVENTS} 条），
   * 不是分块全读前缀（DECISIONS D-1：磁盘按需回填只允许点/短区间）。
   *
   * 读点消费者矩阵（本函数是唯一新增读点）：
   *   - 触发：仅「看门狗超时过该会话」+「本次批次与超时批次 seq 重叠」；
   *   - 读什么：`rangeReader({id}, firstSeq, lastSeq + 1)` 一次，条数 ≤ 64；
   *   - 用途：只决定「跳过 / 正常写 / 拒写」，不改批次内容、不写盘、不缓存；
   *   - 读失败：返回 unverified → 调用方 fail-closed 拒写（绝不在不确定时重复追加）。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} fixed - 已完成 repair、准备交给宿主的批次。
   * @returns {'none'|'not-committed'|'committed'|'conflict'|'partial'|'unverified'} 判定。
   */
  function reconcileLateCommit(sessionId, fixed) {
    const entry = lateSuspicionOf(sessionId)
    if (entry === undefined) return 'none'
    if (!Array.isArray(fixed) || fixed.length === 0) return 'none'
    const firstSeq = fixed[0]?.seq
    const lastSeq = fixed[fixed.length - 1]?.seq
    if (typeof firstSeq !== 'number' || typeof lastSeq !== 'number') {
      clearLateCommitSuspicion(sessionId)
      return 'none'
    }
    // 区间不重叠 = 宿主已越过这批（或这是完全不同的新批）→ 嫌疑失效，正常写。
    if (lastSeq < entry.firstSeq || firstSeq > entry.lastSeq) {
      clearLateCommitSuspicion(sessionId)
      return 'none'
    }
    if (fixed.length > LATE_VERIFY_MAX_EVENTS) return 'unverified'
    if (typeof rangeReader !== 'function') return 'unverified'
    let read
    try {
      read = rangeReader({ id: sessionId }, firstSeq, lastSeq + 1)
    } catch (error) {
      // 结构化分类（torn/短读不靠 message 字符串）；无论如何都 fail-closed 保持嫌疑。
      const shape = readFailureShape(error)
      diag('SFP-WRITEGUARD-RETRY-READ-FAIL id=' + String(sessionId).slice(0, 16) //#FSP:1D343
        + ' span=[' + firstSeq + ',' + lastSeq + ']'
        + ' got=' + (shape.got ?? -1) + ' torn=' + shape.torn + ' structured=' + shape.structured
        + ' ' + detailOf(error))
      return 'unverified'
    }
    // ## 修复 A（P0 正确性，2026-12-16）：**读失败 ≠ 没提交**
    //
    // 旧实现把 `!Array.isArray(read)`（读失败 / 找不到路径 / `RangeReadError` 被吞成
    // undefined）与「成功读到但为空」合并成 `not-committed` 并**清掉嫌疑** → 重试继续
    // append。可这类读失败恰恰可能发生在「其实已经提交、只是这次读不出来」时 →
    // 照样重复追加，正好违背 issue #17 的幂等目标。
    //
    // 现在：**读失败 / 读不可信一律 `unverified`（fail-closed：不清嫌疑、不写盘）**；
    // 只有「读成功 + 索引可信 + 确实返回空数组」才可能是 `not-committed`。
    if (!Array.isArray(read)) {
      const lastMeta = typeof rangeReader.lastReadMeta === 'function' ? rangeReader.lastReadMeta() : undefined
      diag('SFP-WRITEGUARD-RETRY-READ-UNVERIFIED id=' + String(sessionId).slice(0, 16) //#FSP:1D7C6
        + ' span=[' + firstSeq + ',' + lastSeq + '] result=' + (read === undefined ? 'undefined' : typeof read)
        + (lastMeta === undefined ? '' : ' meta=' + JSON.stringify(lastMeta))
        + ' at=lib/write-guard.js:reconcileLateCommit（读不到 ≠ 没提交：保持嫌疑并拒写）')
      return 'unverified'
    }
    // ## 修复 A（续）：索引被截断 / 收窄时**不得**据本次读判定「盘上没有这段」
    //
    // `rangeReadMetaOf` 的契约（`lib/range-reader.js:1807-1832`）：
    //   - `truncated`：帧索引不完整（torn tail / 坏帧头）；
    //   - `clamped`：请求的 `to` 越过了可确证的磁盘末尾；
    //   - `tailCorrupt`：末尾存在解不开的帧。
    // `truncated && clamped` = 「不能据本次结果判定 beyond-tail」；`tailCorrupt` 同理不可信。
    // 这类读即使返回了短数组/空数组，也只能 fail-closed（否则被收窄的短读会被误判成未提交）。
    const readMeta = rangeReadMetaOf(read)
    const trust = rangeMetaTrustOf(readMeta)
    if (trust === 'legacy') noteRangeNoMeta(sessionId)
    if (trust === 'untrusted') {
      diag('SFP-WRITEGUARD-RETRY-READ-TRUNCATED id=' + String(sessionId).slice(0, 16) //#FSP:1DCA9
        + ' span=[' + firstSeq + ',' + lastSeq + '] got=' + read.length
        + ' meta=' + JSON.stringify(readMeta)
        + ' at=lib/write-guard.js:reconcileLateCommit（索引截断/收窄：不得判定 beyond-tail，保持嫌疑并拒写）')
      return 'unverified'
    }
    if (read.length === 0) {
      // 读成功、且索引可信（含纯 clamped：完整索引证明磁盘确实还没写到这里）⇒ 超时那批没落盘。
      clearLateCommitSuspicion(sessionId)
      return 'not-committed'
    }
    const committed = new Map()
    for (const event of read) {
      if (typeof event?.seq === 'number') committed.set(event.seq, event)
    }
    let missing = 0
    let conflict = 0
    for (const event of fixed) {
      const seq = event?.seq
      const onDisk = typeof seq === 'number' ? committed.get(seq) : undefined
      if (onDisk === undefined) {
        missing += 1
        continue
      }
      // 盘上事件是 JSON 往返后的形状（宿主写盘就是 JSON.stringify）：先规范化再深比，
      // 避免「内存里带 undefined 键 / 键序不同」被误判成内容冲突。
      let canonical
      try {
        canonical = JSON.parse(JSON.stringify(event))
      } catch {
        return 'unverified'
      }
      if (!isDeepStrictEqual(canonical, onDisk)) conflict += 1
    }
    if (conflict > 0) return 'conflict'
    if (missing === 0) return 'committed'
    if (missing === fixed.length) {
      clearLateCommitSuspicion(sessionId)
      return 'not-committed'
    }
    return 'partial'
  }

  function repairBatch(sessionId, events, mode, inheritedEventCount) {
    // ## 判据必须是「稠密事件容器」而不是 `Array.isArray`（缺陷：整段防护被静默跳过）
    //
    // 列存混合容器**不是 Array**（`lib/compact-container.js:44-49` 明说：
    // `Array.isArray(proxy) === false`）。早先这里写 `!Array.isArray(events)` → 容器批次
    // 直接 `return events`，于是**整段写盘防护（含 `decompact()` 与全部回盘判据）
    // 被静默跳过** → 列存有损前缀事件（空正文）原样落盘，不可逆。
    //
    // `isDenseEventContainer` 是仓库统一判据（`lib/compact-view.js:103`）：
    // 数组 **或** 列存容器都算事件容器，容器照旧走下面的
    // `decompact()` + `prefixLength` 逻辑。
    if (!isDenseEventContainer(events) || events.length === 0) return events
    // ## 写盘路径遇到列存视图：**先把会话切回真事件**（形态 B 阶段 3）
    //
    // 这一步是「写时切换」的第二道闸（第一道是混合容器的 `push` 陷阱）：
    // `persistBatch` / `materialize` 还有不经过 `append` 的入口
    // （`agent-loop:1676` 的 `appendUnstoredSuffix`、fork 的整段 materialize），
    // 一旦这些入口先到，会话的 `log` 还是列存容器 —— 那就先整体切换成真数组，
    // 再走原有的回盘判据。幂等：已切换的会话立即返回。
    //
    // 注意：**切换不等于数据安全**。切出来的那批事件是有损的（列存只保证
    // 宿主 fold / deriveMessages 的语义），所以下面的回盘判据照旧按
    // `prefixLength` 把它们逐条按盘上真身替换，一条都不能少。
    let hint = liveGuardHint(sessionId)
    /** P0-2/A-R9-4：写盘口径（方法名 + 批次内容判据；函数作用域，供后面计数使用）。 */
    let effectiveMode = mode
    // ## ⓿ 规模上限只用于**分块**，不再作为「放弃修复」的理由
    //
    // 早先这里用 `PREFIX_READ_LIMIT` 在物化之前整批拒绝（`.107` 的 7 s 炸弹）。
    // 现在的口径（用户裁决 2026-12-09）：**弱证据也必须回盘**，所以不能因为
    // 条目多就拒写 → 改成下面的**分块读**（块 ≤ `REPAIR_CHUNK_EVENTS`，
    // 块内 ≤ `READ_CHUNK`/段，判完即 `bySeq.clear()` 释放）。
    // `PREFIX_READ_LIMIT` 仅作单次读的规模上限（见常量注释）。

    // ## 写盘路径遇到列存视图：**先把会话切回真事件**（形态 B 阶段 3）
    //
    // 这一步是「写时切换」的第二道闸（第一道是混合容器的 `push` 陷阱）：
    // `persistBatch` / `materialize` 还有不经过 `append` 的入口
    // （`agent-loop:1676` 的 `appendUnstoredSuffix`、fork 的整段 materialize），
    // 一旦这些入口先到，会话的 `log` 还是列存容器 —— 那就先整体切换成真数组，
    // 再走原有的回盘判据。幂等：已切换的会话立即返回。
    //
    // 注意：**切换不等于数据安全**。切出来的那批事件是有损的（列存只保证
    // 宿主 fold / deriveMessages 的语义），所以下面的回盘判据照旧按
    // `prefixLength` 把它们逐条按盘上真身替换，一条都不能少。
    if (hint?.compact !== undefined) {
      // ## P0-2：`mode` 不只由**方法名**决定，还要看**批次内容**
      //
      // `persistBatch` 入口传 `'append'`，但压缩重写 / `appendUnstoredSuffix`
      // 边界偏移 / 带 `surfaceOp:'replace'` 的批次其实是**跨前缀重写**：走 append
      // 分支不 decompact → 逐条回盘，任一条取不到就整批拒写。所以按内容升格：
      // 前缀区（`seq < prefixLength`）里出现 `replace` 元数据或 compaction 重写事件
      // → 升格 `'full'`（decompact + 打 `reason=batch-rewrite`），并计数。
      // 见函数开头 `let effectiveMode = mode`（已提升到函数作用域）
      if (mode !== 'full') {
        const prefixEnd = typeof hint.compact.prefixLength === 'number' ? hint.compact.prefixLength : 0
        // ## A-R9-4：**列存容器批次禁止全量迭代**
        //
        // `for…of` 一个混合容器 = 每次迭代 `readAt(seq)` → 可能触发物化/回填，
        // 纯 append 写盘会变成 O(batch)~O(total) 扫描，**正好抵消 append 不 decompact
        // 的收益**。所以容器批次不做内容判据（跨前缀重写由 `materialize` 入口负责），
        // 只有**真数组**批次才扫（数组迭代零副作用，且提前 break）。
        let rewriteByContent = false
        if (!isCompactLogContainer(events)) {
          for (const event of events) {
            const seq = event?.seq
            if (typeof seq !== 'number' || seq >= prefixEnd) continue
            const op = event.surfaceOp
            if (op !== null && typeof op === 'object' && !Array.isArray(op)) { rewriteByContent = true; break }
            if (isSkeletonEvent(event) || event?.__sfpShell === true) continue
            if (event.type === 'compaction/summary' || event.type === 'compaction/prune') { rewriteByContent = true; break }
          }
        }
        if (rewriteByContent) {
          effectiveMode = 'full'
          stats.modeUpgradedByContent += 1
          diag( //#FSP:1F817
            `SFP-COMPACT-MODE-UPGRADED reason=batch-rewrite`
            + ` id=${String(sessionId).slice(0, 16)} prefix=${prefixEnd}`
            + ' at=lib/write-guard.js:repairBatch（跨前缀重写批次 → 升格 full）',
          )
        }
      }
      if (effectiveMode === 'full') {
        // 宿主明确要整份真数组（`materialize`）或**批次内容要求**重写：
        // 允许切换，但必须留码（`reason=` 区分两条来源）。
        stats.writeDecompacts += 1
        diag( //#FSP:1FA2D
          `SFP-COMPACT-DECOMPACT-REQUESTED reason=${mode === 'full' ? 'full-array-materialize' : 'batch-rewrite'}`
          + ` id=${String(sessionId).slice(0, 16)} prefix=${hint.compact.prefixLength}`
          + ' at=lib/write-guard.js:repairBatch（宿主需要整份真数组，非增量回退）',
        )
        const decompacted = hint.compact.decompact()
        if (decompacted === false) {
          // 用户 bug：旧实现忽略返回值，继续把“未切换”当真数组写盘（容器仍是列存，
          // 宿主 materialize 拿到的是可能仍有损的批次）。无法满足 full 请求 → fail-closed。
          stats.writeDecompactFailures += 1
          diag( //#FSP:1FCF8
            `SFP-WRITEGUARD-DECOMPACT-FAILED id=${String(sessionId).slice(0, 16)}`
            + ` prefix=${hint.compact.prefixLength} reason=${mode === 'full' ? 'full-array-materialize' : 'batch-rewrite'}`
            + ' at=lib/write-guard.js:repairBatch（切换到真数组失败 → 拒写，不静默继续）',
          )
          return refuseBatch(sessionId, events, hint, 'decompact-failed')
        }
        // 切换后 `session.log` 已是真数组：**重算** hint，补上 `isLiveSkeleton`
        // 点查（前缀有损副本已被标记，尾部为真身）。不重算就只剩下
        // `prefixLength` 区间判据 → `seq >= prefixLength` 的骨架克隆判不出来。
        hint = liveGuardHint(sessionId) ?? hint
      } else {
        // ## 增量写盘：**不切换**（禁止回退的收口点）
        //
        // 前缀条目仍由下面的列存区间判据（`seq < prefixLength`）逐条回盘成真身，
        // 所以交给宿主的数组不带任何有损事件；容器保持列存表示。
        stats.writeDecompactSkips += 1
      }
    }
    // ## 容器批次必须**先物化成真数组**再交给宿主（否则整批被静默写成空对象）
    //
    // 混合容器是 Proxy：`JSON.stringify(container) === '{}'`（`lib/compact-container.js:51-55`
    // 明说的危险面）。宿主写盘链路 `materializeAppendBatch` → `snapshotJsonValue(batch)`
    // 就是 JSON 序列化 —— 把容器原样传给 `originalPersistBatch`，整批事件会被写成
    // `{}`，**不抛错**。`decompact()` 之后容器的读路径已全部落到真数组
    // （`shared.target`），所以 `slice()` 是纯浅拷贝，不触发任何列存物化。
    if (isCompactLogContainer(events)) events = events.slice()
    // 重算 hint / 物化之后**再扫一遍**：`decompact()` 会给有损副本打上骨架标记，
    // 「尾部骨架克隆」也只在切换后才可见（判据在下面的 `needsRepair` / `repairTierOf` 里）。

    stats.guarded += 1
    // ## ① 内存真身优先：内存里已经有的东西**绝不读盘**
    //
    // `.107` 实测：整段前缀 `rangeReader` = **6,975 ms**（48.5k 帧，帧固定开销主导）。
    // 内存里的真身有三类，直接取即可：
    //   1. 尾部真数组（`seq >= prefixEnd`，设计上就是真身）；
    //   2. 保留集（`keepEvents`）；
    //   3. 列存/旁路里的「物化行」（不会被 `markPrefix` 打骨架标记）。
    // 判据与 {@link needsRepair} 完全同源（写入方打的标记），不是靠形状猜。
    /**
     * A-P0：`realAt` 三态里 `not-flushed` 的 seq 集合。
     *
     * 语义：容器**尾部还没 flush 到 store**（内存里是真身、store 里暂时没有）。
     * 它**不等于 absent**：必须走回盘（按 provenance 源会话读），读不到就拒批
     * `SFP-WRITE-NOT-FLUSHED`，绝不当「新事件」放行。
     */
    const notFlushedSeqs = new Set()
    const liveAt = memoryLiveEvent(sessionId, hint, notFlushedSeqs)
    const provenance = provenanceOf(sessionId)
    /** batch 下标 → 已确认可用的真身（最后统一组装）。 */
    const repaired = new Map()
    /** 内存里确实没有、必须问磁盘的待修事件（带 batch 下标与档次）。 */
    const pending = []
    /** 回盘失败收集：强证据 → 拒整批；弱证据 → 显式失败。**都不许原样放行**。 */
    const failedStrong = []
    const failedWeak = []
    const sourceParts = []
    let repairedFromMemory = 0
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]
      if (!needsRepair(event, hint)) {
        // A1：不参与回盘的事件里，**未知类型 + 空 data** 也要显式留痕（否则静默放行）。
        noteUnknownTypeWrite(event, sessionId, 'repairBatch')
        continue
      }
      const tier = repairTierOf(event, hint) ?? REPAIR_TIER_STRONG
      if (typeof event.seq !== 'number') {
        // 没有 seq 就无法按 seq 回盘：强证据拒整批；弱证据同样**不许放行**（显式失败）。
        if (tier === REPAIR_TIER_WEAK) failedWeak.push(undefined)
        else failedStrong.push(undefined)
        continue
      }
      const inMemory = liveAt?.(event.seq)
      if (inMemory !== undefined) {
        repaired.set(index, inMemory)
        repairedFromMemory += 1
        continue
      }
      pending.push({ index, seq: event.seq, event, tier })
    }
    stats.repairedFromMemory += repairedFromMemory
    if (failedStrong.length > 0) {
      stats.failed += 1
      const first = failedStrong[0]
      diag( //#FSP:20F54
        `[G20F54]  dirty-no-seq id=${String(sessionId).slice(0, 16)} seq=<none>`
        + ` at=lib/write-guard.js:repairBatch`,
      )
      return refuseBatch(sessionId, events, hint, first === undefined ? 'dirty-no-seq' : `unrepaired-seq-${first}`)
    }
    if (failedWeak.length > 0) {
      // ## W2 (2026-12-13): 弱证据回盘失败 -> 放行，不再整批拒绝
      //
      // needsRepair 现在只在强证据时回盘，能走到这里的弱条目只剩两类：
      //   ① 列存前缀 / 活会话骨架点查这类非形状判据命中的条目（强档）；
      //   ② 判据抛错（强档）。
      // 真正的「仅弱证据」条目已经不回盘（见 needsRepair 的 W2 分支），
      // 所以这里留下的失败不再代表「可能把壳写进磁盘」：按写侧既有口径放行，
      // 只计数 + 打码，避免把一次临时的 rangeRead 抖动升级成「用户消息发不出去」。
      stats.weakRepairFailedPassed += failedWeak.length
      diag( //#FSP:21359
        `SFP-WRITE-WEAK-REPAIR-PASSED id=${String(sessionId).slice(0, 16)}`
        + ` count=${failedWeak.length} at=lib/write-guard.js:repairBatch`
        + '（仅弱证据回盘失败 -> 不再拒批（W2），按写侧弱证据口径放行）',
      )
    }

    // ## 回盘能力不可用（未注入 reader 且无 sessionsRoot）：**整批拒绝，不许放行壳**
    //
    // `SFP-RANGE-READER-MISSING` 已在安装时打过一次。这里不偷偷自建 reader、
    // 也不把「补不到」当成「新事件」放行：写进去就是永久空正文（重读零报错）。
    // 结论与「补不到真身」完全一致——**修不了就不写**。
    if (pending.length > 0 && rangeReader === undefined) {
      stats.failed += 1
      const first = pending[0]
      return refuseBatch(sessionId, events, hint,
        first === undefined ? 'range-reader-missing' : `range-reader-missing-seq-${first.seq}`)
    }

    // ## ② **分块回盘**（用户裁决 2026-12-09：弱证据也必须修，但不许一次搬整段）
    //
    // - 块 = 最多 `REPAIR_CHUNK_EVENTS` 条待修事件；块内再按 `READ_CHUNK` 条分段 `rangeRead`；
    // - 每块判完立即 `bySeq.clear()` 释放 → 内存峰值 ≈ 一块，而不是整段前缀；
    // - 拿不到真身时先分「新事件 / 真空洞」（见 `probeBeyond`），只有真空洞才按档失败：
    //   强证据 → `refuseBatch`（拒整批，旧语义）；
    //   弱证据 → `refuseWeakBatch`（唯一码 `weak-repair-failed` + 受影响 seq 列表，显式失败）。
    //   一句话：**「修不了就不写」>「写进去再说」**；但「盘上本来就没有的新事件」不算修不了。
    /** 本次读盘真正见过的最大 seq（判「新事件 vs 真空洞」的唯一依据；`-1` = 一条都没读到）。 */
    let diskMaxSeq = -1
    for (let offset = 0; offset < pending.length; offset += REPAIR_CHUNK_EVENTS) {
      const chunk = pending.slice(offset, offset + REPAIR_CHUNK_EVENTS)
      /** 本块 seq → 盘上真身（块结束即释放）。 */
      const bySeq = new Map()
      /** sourceId → seq 列表（来源判定顺序同旧口径）。 */
      const bySource = new Map()
      for (const item of chunk) {
        // ## W10（2026-12-14）：来源判定**收敛到单一函数** + 冲突确定性裁决
        //
        // 旧实现是四处 `??` 链，且 `windowed-log.rehydrateForWrite`（:9801）另有
        // 一套 `ledgerSource ?? shellSourceOfEvent ?? sessionId` —— 两处**方向相反**：
        // 前者总能落到 `sessionId`（`bySource.size` 几乎不为 0），后者会因
        // `ledgerSource` 优先而指向**父会话**。同一个 seq 在两处得到不同答案时，
        // 拒批日志会归因为"源读不到"，而不是真正的"没有来源"。
        //
        // 现在统一走 {@link resolveWriteSource}：
        //   优先级（高→低）：列存 `sourceOf` → 按写盘 id 的 provenance → 按 seq 反查
        //                     → 事件自带标记 → 写盘 id 本身（**显式标为"无来源"**）。
        //   冲突裁决：**高优先级胜**，并且若低优先级给出**不同的**具体来源，
        //   记一条 `SFP-WRITE-SOURCE-CONFLICT`（计数 + 一次性码），
        //   把"两个来源打架"从静默变成可观测；不会因此改变写入结果。
        const resolution = resolveWriteSource(item, { hint, provenance, sessionId })
        const source = resolution.source
        item.source = source
        item.sourceOrigin = resolution.origin
        if (resolution.conflict.length > 0) {
          stats.writeSourceConflicts = (stats.writeSourceConflicts ?? 0) + 1
          if (!writeSourceConflictLogged) {
            writeSourceConflictLogged = true
            diag( //#FSP:22281
              `SFP-WRITE-SOURCE-CONFLICT seq=${String(item.seq)} id=${String(sessionId).slice(0, 16)}`
              + ` winner=${resolution.origin} winnerId=${String(source).slice(0, 8)}`
              + ` losers=${resolution.conflict.map(c => `${c.origin}:${String(c.id).slice(0, 8)}`).join(',')}`
              + ' at=lib/write-guard.js:repairBatch（多来源冲突 → 高优先级胜，已计数）',
            )
          }
        }
        const bucket = bySource.get(source)
        if (bucket === undefined) bySource.set(source, [item.seq])
        else bucket.push(item.seq)
      }
      for (const [source, seqs] of bySource) {
        if (sourceParts.length < 32) sourceParts.push(`${String(source).slice(0, 8)}:${seqs.length}`)
        const misses = []
        for (const seq of seqs) {
          const cached = repairCacheGet(source, seq)
          if (cached !== undefined) {
            bySeq.set(seq, cached)
            // A-P0：盘上/缓存里已拿到真身 → 该 seq 的 `not-flushed` 等待解除。
            notFlushedSeqs.delete(seq)
            // 缓存条目来自历史读盘：同样算「本次见过的盘上 seq」。
            if (seq > diskMaxSeq) diskMaxSeq = seq
          } else misses.push(seq)
        }
        if (misses.length === 0) continue
        misses.sort((left, right) => left - right)
        // 只读**缺的那几段**，每段不超过 `READ_CHUNK` 条（`PREFIX_READ_LIMIT` 是这条尺度的上限）。
        for (let index = 0; index < misses.length;) {
          const runStart = index
          index += 1
          while (index < misses.length
            && misses[index] === misses[index - 1] + 1
            && index - runStart < READ_CHUNK) index += 1
          const from = misses[runStart]
          const to = misses[index - 1] + 1
          const startedAt = Date.now()
          let real
          try {
            real = rangeReader({ id: source }, from, to)
          } catch (error) {
            stats.failed += 1
            diag(`WRITEGUARD-READ-FAIL id=${String(source).slice(0, 16)} [${from},${to}) ${String(error)}`) //#FSP:22A77
            continue
          }
          const cost = Date.now() - startedAt
          if (!Array.isArray(real) || real.length === 0) {
            stats.failed += 1
            diag(`WRITEGUARD-READ-EMPTY id=${String(source).slice(0, 16)} [${from},${to}) 需 ${to - from} 条`) //#FSP:22B98
            continue
          }
          repairCacheSet(source, real)
          for (const event of real) {
            if (typeof event?.seq !== 'number' || event.seq < from || event.seq >= to) continue
            bySeq.set(event.seq, event)
            // A-P0：回盘成功 → 解除该 seq 的 `not-flushed` 等待。
            notFlushedSeqs.delete(event.seq)
            // 记录**本次读盘真正见过的最大 seq**（判「新事件 vs 真空洞」的唯一依据）。
            if (event.seq > diskMaxSeq) diskMaxSeq = event.seq
          }
          stats.readChunks += 1
          stats.readEvents += to - from
          stats.readMs += cost
          diag( //#FSP:22EB0
            `WRITEGUARD-READ id=${String(source).slice(0, 16)} [${from},${to}) events=${to - from}`
            + ` cost=${cost}ms（分段回盘，上限 ${READ_CHUNK}/段）`,
          )
        }
      }
      // 逐条判定本块：拿到真身就收下；`hit === undefined` 先分「新事件 / 真空洞」，其余按档失败。
      for (const item of chunk) {
        const hit = bySeq.get(item.seq)
        /** A-P0：继承段上限（`seq < inheritedEventCount` 的真身在父会话文件里）。 */
        const inheritedLimit = typeof inheritedEventCount === 'number' && inheritedEventCount > 0
          ? inheritedEventCount
          : 0
        if (hit === undefined) {
          // ## A-P0：`not-flushed` **不许当 absent**
          //
          // 三态 `realAt` 报 `not-flushed` = 容器尾部还没 flush 到 store（内存真身、盘上暂缺）。
          // 上面已经按 provenance 源会话尝试读过；这里还没读到 → 说明**回盘也失败**，
          // 拒批并打唯一码（绝不走下面的「新事件放行」）。
          if (notFlushedSeqs.has(item.seq)) {
            stats.failed += 1
            const notFlushedCode = `SFP-WRITE-NOT-FLUSHED seq=${item.seq}`
              + ` id=${String(sessionId).slice(0, 16)} source=${String(item.source).slice(0, 16)}`
              + ' at=lib/write-guard.js:repairBatch（容器未 flush 且回盘读不到，拒批）'
            diag(notFlushedCode) //#FSP:2346D
            const notFlushedError = new Error(notFlushedCode)
            notFlushedError.code = 'SFP-WRITE-NOT-FLUSHED'
            noteWriteRejectDetail('not-flushed', item.seq, 1, [], hint)
            throw notFlushedError //#FSP:2355C
          }
          // ## A-P0：继承段 `seq < inheritedEventCount` 读不到 → **绝不当新事件放行**
          //
          // 继承前缀的真身在**父会话文件**里；读不到说明 provenance/source 判定错了。
          // 当新事件写进子会话 = 把别人的历史写成自己的（坏数据），所以按红线抛错。
          if (item.seq < inheritedLimit) {
            stats.failed += 1
            stats.inheritedUnavailable += 1
            const inheritedCode = `SFP-INHERITED-SEQ-UNAVAILABLE seq=${item.seq}`
              + ` inheritedEventCount=${inheritedLimit} id=${String(sessionId).slice(0, 16)}`
              + ` source=${String(item.source).slice(0, 16)}`
              + ' at=lib/write-guard.js:repairBatch（继承段真身读不到，绝不按新事件写盘）'
            diag(inheritedCode) //#FSP:238C4
            const inheritedError = new Error(inheritedCode)
            inheritedError.code = 'SFP-INHERITED-SEQ-UNAVAILABLE'
            noteWriteRejectDetail('inherited-unavailable', item.seq, 1, [], hint)
            throw inheritedError //#FSP:239C1
          }
          // ## 新事件 vs 真空洞（G3b 真回归修复，2026-12-09）
          //
          // 改前：`hit === undefined` 一律按「修不了」失败 → **新追加的空正文结构事件写不出去**。
          // 现在按「盘上该 seq 之后还有没有事件」判定（`probeBeyond`，有界读 1 条，不猜）：
          //   - 之后还有事件 → 该 seq 落在盘中间却缺失 = **真空洞** → 显式失败（不许放行）；
          //   - 之后没有事件（含整份盘都没有）→ **新事件**（盘上本来就没有）→ 放行写盘 + 计数。
          //
          // **只对弱证据生效**：强证据（进程内标记 / 合成 id / time-zero / 缺 provider-model）
          // 是「我们自己造出来的壳」的指纹，新追加的宿主事件不可能带它 → 一律按强证据拒绝，
          // 绝不因为「盘上还没有」就放行（`test.mjs` 用例 18 的瘦身事件即属此类）。
          //
          // ## ⚠️ N2 修正（2026-12-09）：**列存占位永远不算新事件**
          //
          // 占位（`compactHint.isPlaceholderSeq(seq) === true`）是列存构造期清空正文的产物：
          // 它「盘上没有」只可能意味着 artifact 缺失/落后，**不是**宿主新追加的事件。
          // 早先这里只按 `seq > diskMaxSeq` 判新事件 → 占位会被放行写盘（不可逆空正文）。
          // 现在：占位不享受新事件放行，拿不到真身就**走失败分支**（强档拒整批 / 弱档显式失败）。
          const compactForSeq = hint?.compact
          const isPlaceholderSeq = compactForSeq !== undefined
            && compactForSeq !== null
            && typeof compactForSeq === 'object'
            && typeof compactForSeq.isPlaceholderSeq === 'function'
            && compactForSeq.isPlaceholderSeq(item.seq) === true
          const shapeOnlyStrong = item.tier === REPAIR_TIER_STRONG && isShapeOnlyRepair(item.event, hint)
          if ((item.tier !== REPAIR_TIER_STRONG || shapeOnlyStrong) && !isPlaceholderSeq && item.seq > diskMaxSeq) {
            const beyond = probeBeyond(item.source, item.seq)
            if (beyond === 'beyond-tail') {
              stats.newEventsNotOnDisk += 1
              diag( //#FSP:242E8
                `[G242E8]  SFP-WRITE-NEW-EVENT-ALLOWED id=${String(sessionId).slice(0, 16)}`
                + ` seq=${item.seq} diskMax=${diskMaxSeq} at=lib/write-guard.js:repairBatch`,
              )
              continue
            }
            // ## 用户 P0：hole / unknown 一律 **fail-closed 拒整批**
            //
            // unknown = 索引截断/收窄（truncated+clamped）/ 读失败 → **不能证明**盘上不存在；
            // hole = 盘上该 seq 之后确有事件，属数据空洞/损坏。
            // 两者都不许降级成 W2 的「弱证据失败放行」（那正是空正文写盘的路径）：
            // 直接进 `failedStrong` → 末尾 `refuseBatch`，并给唯一可诊断码 + 计数。
            stats.newEventProbeBlocked = (stats.newEventProbeBlocked ?? 0) + 1
            diag( //#FSP:24648
              `SFP-WRITE-PROBE-BLOCKED id=${String(sessionId).slice(0, 16)}`
              + ` seq=${item.seq} verdict=${beyond} tier=${item.tier}`
              + ' at=lib/write-guard.js:repairBatch（无法确认盘上不存在 → 拒整批，绝不写盘）',
            )
            failedStrong.push(item.seq)
            continue
          }
          if (item.tier === REPAIR_TIER_WEAK) failedWeak.push(item.seq)
          else failedStrong.push(item.seq)
          continue
        }
        if (hitStillEmpty(hit, item.event, sessionId)) {
          // 盘上有这份但仍是壳：口径与 windowed-log 的 `isTrustworthy` 一致——**内存侧或
          // 盘上任一侧有强证据** → 按强证据处理（拒整批），只有两侧都仅弱证据才走弱失败。
          let strongOnHit = false
          if (typeof hit === 'object') {
            try {
              strongOnHit = shellEvidenceOf(hit).some(isStrongShellEvidence)
            } catch {
              // W7（2026-12-13）：盘上判据抛错 → 按强证据（拒整批），不冒泡。
              strongOnHit = true
            }
          }
          if (item.tier === REPAIR_TIER_WEAK && !strongOnHit) failedWeak.push(item.seq)
          else failedStrong.push(item.seq)
          continue
        }
        repaired.set(item.index, hit)
        // A-P0：从**继承来源**读回的真身单独计数（证明「按父会话读」这条通路真的在用）。
        if (item.seq < inheritedLimit && item.source !== sessionId) {
          stats.inheritedSourceReads += 1
        }
      }
      // 读完即释放：本块真身不再保留（下一块重新读自己的区间）。
      bySeq.clear()
      if (failedStrong.length > 0) {
        stats.failed += 1
        const first = failedStrong[0]
        return refuseBatch(sessionId, events, hint, first === undefined ? 'read-no-seq' : `unrepaired-seq-${first}`)
      }
      if (failedWeak.length > 0) {
        // ## W2 (2026-12-13): 同前面那处 —— 仅弱证据回盘失败不再拒批，放行 + 计数。
        stats.weakRepairFailedPassed += failedWeak.length
        diag( //#FSP:24EC6
          `SFP-WRITE-WEAK-REPAIR-PASSED id=${String(sessionId).slice(0, 16)}`
          + ` count=${failedWeak.length} at=lib/write-guard.js:repairBatch(block)`
          + '（仅弱证据回盘失败 -> 不再拒批（W2），按写侧弱证据口径放行）',
        )
      }
    }
    const sourcesSummary = sourceParts.join(',')

    // ## ③ 组装：需要回盘的用真身，其余原样（失败已在上面的分块循环里显式抛出）
    let repairedCount = 0
    const out = []
    for (let index = 0; index < events.length; index += 1) {
      const hit = repaired.get(index)
      if (hit !== undefined) {
        out.push(hit)
        repairedCount += 1
        continue
      }
      out.push(events[index])
    }
    stats.repaired += repairedCount
    // A-P0：增量写盘时，本批次为列存前缀物化成真身的条数（批次级 → 远小于 total）
    if (effectiveMode !== 'full' && hint?.compact !== undefined) {
      stats.writeMaterializeSeqs += repairedCount
      stats.writeMaterializeTotal = (stats.writeMaterializeTotal ?? 0) + events.length
    }
    if (repairedCount > 0) {
      diag( //#FSP:2534A
        `WRITEGUARD-REPAIRED id=${String(sessionId).slice(0, 16)} repaired=${repairedCount}`
        + ` memory=${repairedFromMemory} disk=${repairedCount - repairedFromMemory}`
        + (sourcesSummary === '' ? '' : ` sources=[${sourcesSummary}]`),
      )
    }
    return out
  }

  /** P0-②：`SFP-WRITE-REJECT-DETAIL` 每原因只打一次（进程内，上限 32 种）。 */
  const writeRejectDetailLogged = new Set()

  /** 第 5 张否决票：`SFP-WRITE-WEAK-EVIDENCE-REFETCH` 只打一次。 */
  let writeWeakEvidenceRefetchLogged = false

  /**
   * 写盘拒绝的**一次性 detail**（P0-②）：把「为什么拒」的关键上下文落到日志。
   *
   * 上一轮 `.107` 只看到 `OK2=False` 与计数 0，取不到真因；这里对每个失败出口
   * 打一条含 `reason/seq/batch/offenders/compact` 的 detail（每原因一次，不刷屏）。
   *
   * @param {string} reason - 拒绝原因（含出口名）。
   * @param {number} seq - 首个受影响 seq（未知 `-1`）。
   * @param {number} batch - 批次条数。
   * @param {readonly string[]} offenders - 前若干个 `seq:type`。
   * @param {{ isLiveSkeleton?: Function, compact?: object } | undefined} hint - 内存判据。
   * @returns {void}
   */
  function noteWriteRejectDetail(reason, seq, batch, offenders, hint) {
    const key = String(reason)
    if (writeRejectDetailLogged.has(key) || writeRejectDetailLogged.size >= 32) return
    writeRejectDetailLogged.add(key)
    let compact = 'none'
    try {
      if (hint?.compact !== undefined) {
        compact = `prefix=${hint.compact.prefixLength} switched=${hint.compact.switched === true}`
      }
    } catch { /* 诊断取值失败不影响主流程 */ }
    diag( //#FSP:25A21
      `SFP-WRITE-REJECT-DETAIL reason=${key} seq=${seq} batch=${batch}`
      + ` offenders=[${(offenders ?? []).slice(0, 8).join(',')}] compact=${compact}`
      + ' at=lib/write-guard.js:noteWriteRejectDetail',
    )
  }

  /**
   * 拒绝整批写盘（**不做任何剔除**）。
   *
   * ## 为什么绝不能「剔除那一条、写其余的」（PERSISTENCE R0，实测）
   *
   * 会话日志是**只追加且 seq 必须稠密**的结构。把一条从批次里摘掉，磁盘上
   * 就出现 `0,2` 这样的空洞，而宿主 `append()` **不会抛错**——它
   * resolve 成功，调用方以为已持久化，文件却变成**永久不可读**：
   *
   *     row 1 has seq gap (expected 1, got 2)
   *
   * 这比「空正文」严重得多：空正文至少还能解析、还能回盘修；seq 空洞直接
   * 让整份会话报废。所以只要有一条补不到真身，**整批都不能写**。
   *
   * ## 为什么抛出而不是静默放行
   *
   * 抛出会让 `append()` 失败、调用方回滚，磁盘保持原样（安全）。
   * 错误信息直接点出「哪个 seq 是补不到的窗口骨架」，维护者一眼能定位；
   * 静默剔除只会留下一个几周后才被发现的空洞。
   *
   * @param {string} sessionId - 会话 id。
   * @param {readonly object[]} events - 原批次。
   * @param {{ isLiveSkeleton?: (seq: unknown) => boolean, compact?: object } | undefined} hint
   *   内存侧判据（`isLiveSkeleton` 为点查，见 {@link liveGuardHint}）。
   * @param {string} reason - 拒绝原因（写进 diag 便于排查）。
   * @returns {never} 总是抛出。
   */
  function refuseBatch(sessionId, events, hint, reason) {
    // P0-1：因 SHELL_MINIMAL 回补失败而拒批时留一份独立计数（与 dropped 同源可对账）。
    if (events.some((event) => event !== null && typeof event === 'object' && event[SHELL_MINIMAL] === true)) stats.writeShellMinimalRefused = (stats.writeShellMinimalRefused ?? 0) + 1
    // 计数死账修复：`writeWeakEvidenceRefused` 此前没有任何生产点。给「整批待修条目
    // 全部是弱证据档」的拒绝路径记账（文档语义：弱证据回补失败而拒绝该批）。
    // 只读判据、不改变拒绝行为；O(events) 只发生在拒绝路径。
    let anyRepair = false
    let weakOnly = true
    for (const event of events) {
      if (!needsRepair(event, hint)) continue
      anyRepair = true
      if (repairTierOf(event, hint) !== REPAIR_TIER_WEAK) { weakOnly = false; break }
    }
    if (anyRepair && weakOnly) stats.writeWeakEvidenceRefused += 1
    const offenders = []
    let firstSeq = -1
    for (const event of events) {
      if (!needsRepair(event, hint)) continue
      if (firstSeq < 0 && typeof event.seq === 'number') firstSeq = event.seq
      offenders.push(`${event.seq}:${event.type}`)
      if (offenders.length >= 8) break
    }
    stats.dropped += offenders.length === 0 ? 1 : offenders.length
    diag( //#FSP:265EA
      `WRITEGUARD-REFUSE id=${String(sessionId).slice(0, 16)} reason=${reason}`
      + ` batch=${events.length} offenders=[${offenders.join(",")}]`
      + '（丢弃会造成 seq 空洞，整批拒绝）',
    )
    // ## P0-②：每个失败出口一条**一次性 detail**（下一轮 .107 靠它抓真因）
    noteWriteRejectDetail(`refuse:${reason}`, firstSeq, events.length, offenders, hint)
    // ## R10：拒绝路径必须带**唯一错误码 + cause**（裸 Error 让上游只能读 message 猜原因）
    //
    // 上游（`persistBatch` 的重试探针、宿主 `append()` 的回滚、诊断脚本）都可能靠
    // `error.code` 分诊。此前这里与另外两处全是裸 `Error`，只能字符串匹配 `reason`。
    const error = new Error(
      `session-firstpaint: refusing to write batch for session "${sessionId}" (${reason}): `
      + 'window skeleton cannot be rehydrated from disk; '
      + 'dropping it would leave a seq gap and permanently corrupt the session log',
    )
    error.code = WRITE_REFUSE_CODES.refuse
    error.cause = {
      reason,
      sessionId,
      batch: events.length,
      firstSeq,
      offenders,
    }
    error.refuseReason = reason
    recordRefuseReason(stats, reason)
    throw error //#FSP:26ADF
  }

  /**
   * 包装 `persistBatch`。
   *
   * @param {object} header - 会话 header。
   * @param {readonly object[]} events - 待写入批次。
   * @param {boolean} isMaterialized - 是否已有 artifact。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @returns {Promise<void>} 写入结果。
   */
  /**
   * per-session 写序列化链（B-R9-2）。
   *
   * ## 为什么必须串行
   *
   * 同一会话两个并发 `persistBatch`：A 命中 `not-flushed` 退避、B 不命中 →
   * **B 先到达宿主** → 批次乱序（cursor/seq 校验失败或静默写错位）。
   * 所以同会话的整段写（含重试）入同一条 Promise 链：后一批**等待**前一批完成。
   */
  const writeChains = new Map()

  /**
   * 同一条**异步调用链**内的持锁凭证表（根因修复：persistBatch 内嵌 materialize 自死锁）。
   *
   * 宿主 `persistBatch` 在 `isMaterialized=false` 时会 `await this.materialize(...)`
   * （`lib/vendor/persistence-jsonl.js:4185-4188`），而 `materialize` 已被本插件包装。
   * 若它也走 `runOnWriteChain(id,'materialize')`，内层 `await previous` 等的正是**外层
   * persistBatch 自己的 gate** ⇒ 自死锁（外层 5s 超时、内层永久挂起）。
   *
   * store 是 `Map<id, token>`（不是 Set）：token = `{ chainEntry, parentEntry, active }`。
   * ALS 会随 setTimeout/setImmediate/IO 传播，所以「store 有该 id」不足以证明仍持锁；
   * 直通必须额外满足 token.active === true 且当前锁仍由该 token（或其等待祖先）持有。
   * 每次入链复制成**新 Map**（不改共享 store，并发 id 互不污染）；本层 finally 会把
   * token.active 置 false，外层结束后由它派生的定时器回调再调 materialize 只能正常排队。
   */
  const writeChainContext = new AsyncLocalStorage()
  /** chainEntry → 持锁 token（供回溯等待祖先链；WeakMap 不阻止 GC）。 */
  const chainTokenByEntry = new WeakMap()

  /**
   * W12：把一个会话的写链标为失效（幂等）。
   *
   * @param {string} id - 会话 id。
   * @returns {void}
   */
  function invalidateWriteChain(id) {
    if (typeof id !== 'string' || id === '') return
    invalidatedChains.delete(id)
    invalidatedChains.add(id)
    // 超时方此刻底层 work 仍未 settle → 给该会话打孤儿标（即使 FIFO 压力下也不丢保护）。
    markChainWorkOrphaned(id)
    // 复核修复：淘汰前先跳过 unsettled 会话；全 unsettled 时不淘汰，进入 overflow fail-closed。
    trimInvalidatedChains(stats, diag)
  }

  /**
   * 同会话写链的**超时**值（`persistBatch` / `materialize` 共用同一个）。
   *
   * 旧实现把它写在 `persistBatch` 内部（`:2368`），`materialize` 因此无从复用。
   */
  const WRITE_CHAIN_TIMEOUT_MS = 5000

  /**
   * 看门狗到点后，为「已完成的写仍把投递排在后面」预留的事件循环轮数预算。
   *
   * 只影响**判决时机**，不影响 5s 阈值：每轮都重查 `workSettlement`，一旦结算立即放行
   * （不 invalidate）；预算用尽仍 pending 才判挂死并 fail-closed。
   *
   * 取 16 是因为：事件循环被一段长同步工作占住后，排空时积压的完成投递通常只有个位数轮；
   * 而真正挂死的写永远停在 pending，多等这十几轮微秒级的 setImmediate 不影响其 fail-closed。
   */
  const WRITE_CHAIN_SETTLE_TURNS = 16

  /**
   * 把看门狗的判决**延后一轮事件循环**（`setImmediate`，不可用时 `setTimeout(0)`）。
   *
   * 为什么要让这一轮：定时器回调与「写结果投递」可能在同一轮里先后到期（事件循环被同步
   * 工作长时间占住后尤其如此）。先让出一轮，等其它已就绪的微任务/回调把
   * `workSettlement` 记成 fulfilled/rejected，看门狗再重查——这样「写其实已经结束、只是返回
   * 得晚」不会被误判成挂死，而真正挂死的写状态仍是 pending，fail-closed 语义不变。
   *
   * `setImmediate` 缺失（非 Node 运行时）时退化为 `setTimeout(..., 0)`；两者都异步，
   * 绝不把判决变成同步执行。
   *
   * @param {() => void} decide - 重查后真正做判决的回调。
   * @returns {void}
   */
  function deferWatchdogSlot(decide) {
    if (typeof setImmediate === 'function') {
      setImmediate(decide)
      return
    }
    setTimeout(decide, 0)
  }

  /**
   * 判断「当前锁是否仍由该 token（或其等待的祖先层）持有」。
   *
   * 只看 `writeChains.get(id) === token.chainEntry` 不够：外层 A 的 run 期间若又排入
   * 第二批 B，map 已指向 B 的 chainEntry；而 A 的嵌套 materialize 仍必须直通，
   * 否则 A 等 M、M 等 B、B 等 A 的 gate 会三方死锁。沿 parentEntry 回溯即可确认
   * 「仍在持锁的那一层」，同时 token.active=false 会挡住外层结束后的定时器旧 store。
   * @param {Promise | undefined} entry - 当前 `writeChains.get(id)`。
   * @param {{ chainEntry: Promise, active: boolean }} token - store 里的候选凭证。
   * @returns {boolean} 锁是否仍由该 token 层持有。
   */
  function chainLockHeldBy(entry, token) {
    let cursor = entry
    for (let depth = 0; cursor !== undefined && depth < 64; depth += 1) {
      if (cursor === token.chainEntry) return true
      const cursorToken = chainTokenByEntry.get(cursor)
      cursor = cursorToken === undefined ? undefined : cursorToken.parentEntry
    }
    return false
  }

  /**
   * 写链已失效（看门狗超时）时的 fail-closed 拒绝：入口与「排队唤醒后」共用同一出口。
   *
   * 码/refuseReason/diag 完全一致；计数按 tag 分列，只记「被失效拦截的批次」，
   * **不再重复记 timeout**（timeout 只由真正超时的那一层记一次）。
   * @param {string} id - 会话 id。
   * @param {'persistBatch'|'materialize'} tag - 入口。
   * @param {string} shortId - 日志用短 id。
   * @param {boolean} isMaterialize - 是否 materialize 入口。
   * @returns {never} 总是抛出。
   */
  function refuseInvalidatedChain(id, tag, shortId, isMaterialize, blockReason) {
    const reason = typeof blockReason === 'string' && blockReason !== '' ? blockReason : 'invalidated'
    if (reason === 'overflow') {
      stats.writeChainOverflowBlocks = (stats.writeChainOverflowBlocks ?? 0) + 1
    } else if (isMaterialize) {
      stats.writeMaterializeChainRefused += 1
    } else {
      stats.writeChainInvalidatedBlocks = (stats.writeChainInvalidatedBlocks ?? 0) + 1
    }
    const blocked = new Error(
      reason === 'overflow'
        ? `session-firstpaint: write chain capacity overflow for session "${id}"; `
          + 'refusing to start a new write because too many invalidated sessions still have unborn writes'
        : `session-firstpaint: write chain for session "${id}" is invalidated by an earlier timeout; `
          + 'refusing to start a new write while the previous write may still be in flight',
    )
    blocked.code = reason === 'overflow'
      ? WRITE_REFUSE_CODES.chainOverflow
      : (isMaterialize
        ? WRITE_REFUSE_CODES.materializeChainInvalidated
        : WRITE_REFUSE_CODES.chainInvalidated)
    blocked.cause = {
      sessionId: id,
      reason: reason === 'overflow' ? 'write-chain-overflow'
        : (reason === 'orphan' ? 'write-chain-unsettled-orphan' : 'write-chain-invalidated'),
      tag,
    }
    blocked.refuseReason = reason === 'overflow' ? 'write-chain-overflow' : 'write-chain-invalidated'
    recordRefuseReason(stats, blocked.refuseReason)
    diag( //#FSP:2891B
      reason === 'overflow'
        ? `SFP-WRITE-CHAIN-OVERFLOW-REFUSED id=${shortId} tag=${tag}`
          + ' at=lib/write-guard.js:runOnWriteChain'
          + '（全部失效会话底层写未 settle、容量无法淘汰 → overflow 全局 fail-closed，拒绝新写）'
        : (isMaterialize
          ? `SFP-WRITEGUARD-MATERIALIZE-CHAIN-INVALIDATED id=${shortId}`
          : `SFP-WRITE-CHAIN-INVALIDATED id=${shortId}`)
          + ` tag=${tag} at=lib/write-guard.js:runOnWriteChain`
          + (reason === 'orphan'
            ? '（底层写仍未 settle 的孤儿保护 → 拒绝新写，绝不并发）'
            : '（上一批看门狗超时、可能仍在写 → 拒绝新写，绝不并发）'),
    )
    throw blocked //#FSP:28C09
  }

  /**
   * ## 代码缺口修复（2026-12-15）：`persistBatch` / `materialize` **共用**写链串行 + 失效拦截
   *
   * 修复前的缺陷：`persistBatch`(`:2315`) 有完整串行（失效拦截 / 排队 / 看门狗），
   * 而 `materialize`(`:2459`) **两者都没有** —— 上一批 `persistBatch` 看门狗超时
   *（底层仍在写）时，`materialize` 可与它**并发写同一会话文件**（整份重写 vs 追加，
   * 破坏最惨的一种）。
   *
   * 语义（与 `persistBatch` 完全一致，不放宽任何一条）：
   *  1. **失效拦截**：`invalidatedChains.has(id)` → 立即拒绝（唯一码 + `refuseReason`）；
   *  2. **排队**：取当前链条目（没有就是已 resolve 的 Promise），`.catch(()=>{})` 后接闸；
   *  3. **看门狗**：同一个 `WRITE_CHAIN_TIMEOUT_MS`；超时 → 标失效 + 记账 + reject；
   *  3'. **排队唤醒**：超时/成功**都** releaseGate 唤醒排队者；排队者醒来后**立即重查**
   *     `invalidatedChains`（②'），命中即 fail-closed，因此不会永久挂在 `await previous`；
   *  4. **清理**：成功/超时都只在 `writeChains.get(id) === chainEntry` 时 delete 自己的闸；
   *     超时后底层 `run()` 的晚到失败由预先挂接的 catch 吞掉并计数（不产生 unhandledRejection）。
   *
   * @param {string} id - 会话 id。
   * @param {'persistBatch'|'materialize'} tag - 调用方标记（决定码与日志文案）。
   * @param {() => Promise<any>} run - 真正要串行执行的写动作。
   * @returns {Promise<any>} `run` 的结果。
   */
  async function runOnWriteChain(id, tag, run, onTimeout) {
    const shortId = String(id).slice(0, 16)
    const isMaterialize = tag === 'materialize'
    // ---- ① 失效 / 未 settle / overflow 拦截 ----
    const entryBlock = invalidatedChainBlockReason(id)
    if (entryBlock !== undefined) refuseInvalidatedChain(id, tag, shortId, isMaterialize, entryBlock)
    // ---- ①' 同链重入直通：**任何 tag**（persistBatch / materialize 都适用） ----
    // 根因：同一会话的写入口可能互相嵌套调用（当前宿主合法方向是
    // persistBatch（isMaterialized=false）→ `await this.materialize(...)`；同族还可能
    // 出现 materialize→persistBatch 或 persistBatch→persistBatch）。嵌套调用若再走
    // 本函数排队，内层 `await previous` 等的正是**外层自己的 gate** → 自死锁
    // （外层 5s watchdog 超时并把会话链 invalidated，之后一直拒写直到重开）。
    //
    // 现在把「同一条异步调用链」的重入识别推广到**所有 tag**（per-call token）：
    // 直通必须同时满足：
    //   ① ALS store 里有该 id 的 token（token 沿 await/IO 传播；外层 finally 置 active=false）；
    //   ② token.active === true（本层仍在执行；外层结束后的定时器旧 store 不直通）；
    //   ③ 当前锁仍由该 token 层（或其等待祖先）持有：`chainLockHeldBy` 沿 parentEntry 回溯。
    //     只看 `writeChains.get(id) === token.chainEntry` 不够——外层 A 的 run 期间又排入
    //     第二批 B 时 map 已指向 B；A 的嵌套调用若排队会形成 A 等内层、内层等 B、B 等 A
    //     的三方死锁。
    //
    // **不放松**不同链并发/取消/超时：外部调用没有该 id 的 active token（或 token 已
    // inactive）→ 照常排队；watchdog 只在**外层**入链层挂一次，内层直通运行在外层窗口内；
    // 超时/失败/invalidate 语义原样保留。
    const activeChains = writeChainContext.getStore()
    if (activeChains !== undefined) {
      const activeToken = activeChains.get(id)
      if (activeToken !== undefined
        && activeToken.active === true
        && chainLockHeldBy(writeChains.get(id), activeToken)) {
        stats.writeChainReentrant = (stats.writeChainReentrant ?? 0) + 1
        return run()
      }
    }
    // ---- ② 排队 ----
    const hasPendingChain = writeChains.has(id)
    const previous = hasPendingChain ? writeChains.get(id) : Promise.resolve()
    // 已有 pending 链 = 这个会话的写还没排空 → 计一次「排队」（materialize 专属口径）。
    if (isMaterialize && hasPendingChain) stats.writeMaterializeChainWait += 1
    /** 本次的「放行闸」：本次写完（含重试）才 resolve 下一批。 */
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    const chainEntry = previous.catch(() => {}).then(() => gate)
    writeChains.set(id, chainEntry)
    /** 本层持锁凭证：active 由 finally 置 false（成功/超时都置），挡住旧 store 的定时器回调。 */
    const chainToken = { chainEntry, parentEntry: hasPendingChain ? previous : undefined, active: true }
    chainTokenByEntry.set(chainEntry, chainToken)
    /** 本批是否被看门狗判超时（只决定收尾 diag；闸在 finally 里**永远**释放）。**必须**在 try 之外声明。 */
    let chainTimedOut = false
    try {
      await previous.catch(() => {})
      // ---- ②' 排队期间被失效（#1 超时）→ 醒来后立即 fail-closed ----
      // 超时方会 releaseGate 唤醒我们；这里必须重查 invalidated，否则会拿着闸与仍可能
      // 在写的 #1 并发，或（旧实现不 release 时）永久挂在 `await previous`。
      const wakeBlock = invalidatedChainBlockReason(id)
      if (wakeBlock !== undefined) refuseInvalidatedChain(id, tag, shortId, isMaterialize, wakeBlock)
      // ---- ③ 看门狗 ----
      // ## P0 修复（2026-12-21，用户问题：写链超时误杀）：**同步**记录底层写是否已 settle（成功/失败都算）。
      //
      // 事故形态（session-firstpaint.log 00:13）：会话写盘 I/O 其实**已经完成**，但事件循环被
      // 一段 5.6s 的同步工作（READSESSION BODY-REPAIR）占住，于是写结果的投递被推迟。
      // 旧看门狗到点后**不重查**就直接 `invalidateWriteChain` + reject ⇒ 把一批已成功的写判成超时，
      // 并让该会话后续所有写被 `SFP-WITEGUARD-CHAIN-INVALIDATED` 拒绝，直到重开。
      //
      // `workSettlement` 必须先于看门狗声明：看门狗的 Promise executor 是**同步**执行的，
      // 其闭包在声明处就被创建；若把 const 放到 executor 之后，回调里读它就是 TDZ。
      //   - 'fulfilled' / 'rejected' ⇒ 底层写已经结束，只是返回得晚（不是挂死）；
      //   - 仍为 'pending' ⇒ 真挂死，维持 fail-closed。
      // ## 剩余边界修复（2026-12-21）：race 已收口标记。
      //
      // 形态：看门狗定时器到点 → `deferWatchdogSlot` 已把 `decide` 排进队列 → 同一轮里
      // `settledWork` 先赢 `Promise.race`（`runOnWriteChain` 已正常返回）→ **之后** `decide` 才跑。
      // 此时这次宽恕是「多余的一次」：写根本没有被判超时，不该再记数、也不该再打日志。
      // `chainTimedOut` 不够用——它在 `settledWork` 胜出时**本来**就是 false，无法区分
      // 「从未到点」和「到点后已收口」。所以单独加 `raceClosed`：race 一收口（成功/失败/超时都算）
      // 立即置位，`decide` 入口先判它。
      /** race 是否已经收口（`decide` 迟到的判决必须让路）。 */
      let raceClosed = false
      /** @type {{ state: 'pending' | 'fulfilled' | 'rejected', value?: any, error?: any }} */
      const workSettlement = { state: 'pending' }
      const markSettled = (state, payload) => {
        if (workSettlement.state !== 'pending') return
        workSettlement.state = state
        if (state === 'fulfilled') workSettlement.value = payload
        else workSettlement.error = payload
      }
      let timer
      const watchdog = new Promise((_, reject) => {
        timer = setTimeout(() => {
          // ## P0 修复：**延后一轮事件循环**再下判断。
          //
          // 事故时序（真实日志）：写盘 I/O 已完成 → 结果投递被 5.6s 同步工作推迟 →
          // 5s 定时器与 I/O 回调在同一轮里先后到期。若在定时器回调里**立即**判超时，
          // 已成功的写会被误杀并整链 invalidate。
          //
          // 现在让出一轮（setImmediate；不可用时 setTimeout 0ms）继续观察：同一轮里其它
          // 已就绪的投递/微任务会先把 `workSettlement` 记成 fulfilled/rejected。只要还没
          // settle 且仍有**轮数预算**，就再让一轮——阻塞排空后积压的完成投递通常只需几轮。
          //   - 已 settle ⇒ 这**不是**挂死，直接返回、清 timer、**不 invalidate**；
          //   - 预算用尽仍 pending ⇒ 真挂死，按原逻辑 invalidate + reject（fail-closed 不变）。
          // 5s 阈值不变：只改判决时机，不改阈值。

          let settleTurnsLeft = WRITE_CHAIN_SETTLE_TURNS
          const decide = () => {
            // ## 剩余边界：race 已返回调用方（收口标记 `raceClosed`）⇒ 这次 decide 属于「迟到判决」，
            // 宽恕/失效/计数一概不做（写已正常返回，没有被误判过、也不该再记一次宽恕）。
            // 注意判据是「race 已收口」，不是「settledWork 已 resolve」：后者在 race 尚未返回时
            // 也会为真，会误拦本该计数的真 stale-settle。
            if (raceClosed) return
            if (workSettlement.state !== 'pending') {
              stats.writeChainStaleSettleForgiven = (stats.writeChainStaleSettleForgiven ?? 0) + 1
              diag( //#FSP:P0SYNC
                `SFP-WRITE-CHAIN-STALE-SETTLE id=${shortId} waited=${WRITE_CHAIN_TIMEOUT_MS}ms` //#FSP:2AD2C
                + ` state=${workSettlement.state} tag=${tag} turns=${WRITE_CHAIN_SETTLE_TURNS - settleTurnsLeft}`
                + ' at=lib/write-guard.js:runOnWriteChain'
                + '（定时器到点时底层写其实已结算，只是投递被事件循环阻塞推迟 → 不判超时、不失效）',
              )
              return
            }
            if (settleTurnsLeft > 0) {
              settleTurnsLeft -= 1
              deferWatchdogSlot(decide)
              return
            }
            chainTimedOut = true
            // 先标记失效、再 reject —— 两者之间不许有别的 await 让新写入挤进来。
            invalidateWriteChain(id)
            // issue #17：超时意味着「这批可能已经写完，只是返回得晚」。记下 seq 范围，
            // 供**重试**时先确认已提交再跳过（否则宿主重试会把同 seq 再追加一遍）。
            if (typeof onTimeout === 'function') {
              try {
                onTimeout()
              } catch {
                // 记账失败不影响超时语义。
              }
            }
            if (isMaterialize) stats.writeMaterializeChainRefused += 1
            else stats.writeChainTimeouts = (stats.writeChainTimeouts ?? 0) + 1
            diag( //#FSP:2B2BF
              (isMaterialize
                ? `SFP-WRITEGUARD-MATERIALIZE-CHAIN-TIMEOUT id=${shortId} waited=${WRITE_CHAIN_TIMEOUT_MS}ms`
                : `SFP-WRITE-CHAIN-TIMEOUT id=${shortId} waited=${WRITE_CHAIN_TIMEOUT_MS}ms`)
              + ` tag=${tag} at=lib/write-guard.js:runOnWriteChain`
              + '（判超时 → 标记链失效；finally 释放闸唤醒排队者，排队者醒来重查后失败）',
            )
            const timeoutError = new Error(`session-firstpaint: write chain timeout for session "${id}"`)
            timeoutError.code = isMaterialize
              ? WRITE_REFUSE_CODES.materializeChainTimeout
              : WRITE_REFUSE_CODES.chainTimeout
            timeoutError.cause = { sessionId: id, waitedMs: WRITE_CHAIN_TIMEOUT_MS, tag }
            timeoutError.refuseReason = 'write-chain-timeout'
            recordRefuseReason(stats, 'write-chain-timeout')
            reject(timeoutError)
          }
          // 进入延后重查循环：先让出一轮，再在 `decide` 里重查 `workSettlement`。
          deferWatchdogSlot(decide)
        }, WRITE_CHAIN_TIMEOUT_MS)
        if (typeof timer?.unref === 'function') timer.unref()
      })
      // 跨 await 传递「本链持锁凭证」（Map<id, token>）：内层 materialize 重入时据此直通。
      // 每次入口复制成新 Map，绝不改共享 store；token.active 在本层 finally 置 false。
      const nextChains = new Map(activeChains)
      nextChains.set(id, chainToken)
      // ## 复核缺陷 2：watchdog 先 reject 后，`run()` 仍在后台；必须**预先挂接 catch**，
      // 否则它稍后抛错会变成 unhandledRejection。正常路径 race 仍返回 `run()` 的原值/原错误；
      // 超时路径的晚到失败只计数 + 限频 diag，不再向外抛。
      let work
      try {
        work = writeChainContext.run(nextChains, run)
      } catch (error) {
        work = Promise.reject(error)
      }
      // 复核修复（2026-12-15）：跟踪本次底层写直到 settle；reset 在此期间不得清失效标记。
      chainWorkBegin(id)
      // ## P0 修复（2026-12-21，用户问题：写链超时误杀）：**同步**记录底层写是否已 settle（成功/失败都算）。
      //
      // 事故形态（session-firstpaint.log 00:13）：会话写盘 I/O 其实**已经完成**，但事件循环被
      // 一段 5.6s 的同步工作（READSESSION BODY-REPAIR）占住，于是写结果的投递被推迟。
      // 旧看门狗到点后**不重查**就直接 `invalidateWriteChain` + reject ⇒ 把一批已成功的写判成超时，
      // 并让该会话后续所有写被 `SFP-WITEGUARD-CHAIN-INVALIDATED` 拒绝，直到重开。
      //
      // 这里用 `workSettlement` 先记下结论：
      //   - 'fulfilled' / 'rejected' ⇒ 底层写已经结束，只是返回得晚（不是挂死）；
      //   - 仍为 'pending' ⇒ 真挂死，维持 fail-closed。
      // 看门狗延后一轮事件循环后据此重查（见下方 `deferWatchdogSlot`）。
      // 注意：这两个回调挂在 `work` 本身（不是 `settledWork`），保证「底层写结束」这件事
      // 在 Promise 链的最早时刻被记录，不依赖后序 then 的时序。
      work.then(
        (value) => { markSettled('fulfilled', value) },
        (error) => { markSettled('rejected', error) },
      )
      const settledWork = work.then(
        (value) => { chainWorkEnd(id); return value },
        (error) => {
          chainWorkEnd(id)
          if (chainTimedOut) {
            stats.writeChainLateFailures = (stats.writeChainLateFailures ?? 0) + 1
            if (stats.writeChainLateFailures <= 5 || stats.writeChainLateFailures % 100 === 0) {
              diag( //#FSP:2C18C
                `SFP-WRITE-CHAIN-LATE-FAIL id=${shortId} tag=${tag}`
                + ` count=${stats.writeChainLateFailures}`
                + ` detail=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
                + ' at=lib/write-guard.js:runOnWriteChain（超时后底层晚到失败：已吞并计数）',
              )
            }
            return undefined
          }
          throw error //#FSP:2C342
        },
      )
      // race 收口 = 'Promise.race' 已返回调用方：**只能**在 `await` 收口/`finally` 置位。
      // 不能挂在 `settledWork` 的 then 上（那样会在 settledWork resolve 时提前置位，
      // 把 race 尚未返回时本该计数的真 stale-settle 判决误拦）。
      // 也不能放到 `work` 之后——watchdog 执行器是同步的，闭包在声明处创建，读它会 TDZ。
      try {
        const result = await Promise.race([
          settledWork,
          watchdog,
        ])
        return result
      } finally {
        // race 收口 = 'Promise.race' 已经返回调用方（成功/失败/超时都算）。这里才置位。
        raceClosed = true
        clearTimeout(timer)
      }
    } finally {
      // 本层结束（成功/超时都）作废凭证：外层结束后由它派生的定时器 materialize
      // 即使仍持旧 store，token.active=false ⇒ 只能正常排队。
      chainToken.active = false
      // ---- ④ 收尾：成功/超时都释放闸、清自己的链条目 ----
      // 复核缺陷 1：超时后**必须** releaseGate。旧实现靠“闸永不释放”拦新写，代价是
      // 已排队的 #2 永久挂在 `await previous`（它还没走到自己的 watchdog）。现在排队者
      // 醒来后在 ②' 重查 invalidated → fail-closed，很快返回而不是挂死。
      releaseGate()
      if (writeChains.get(id) === chainEntry) writeChains.delete(id)
      if (chainTimedOut) {
        diag( //#FSP:2C6E7
          `SFP-WRITE-CHAIN-GATE-RELEASED id=${shortId} tag=${tag}`
          + ' at=lib/write-guard.js:runOnWriteChain（超时 → 释放闸唤醒排队者；排队者经 invalidated 快速失败）',
        )
      }
    }
  }

  async function persistBatch(header, events, isMaterialized, inheritedEventCount) {
    // 关键：writeOnce 是内部函数，`this` 不会自动传递 → 捕获拥有者，供 originalPersistBatch.call 用
    // （上面这行此前混进了一个反斜杠，纯注释问题，顺手修掉）
    const owner = this
    stats.batches += 1
    const id = header?.id
    if (typeof id !== 'string') return originalPersistBatch.call(this, header, events, isMaterialized, inheritedEventCount)
    // ## W12（2026-12-14）：**写链已失效的会话**不许再入链
    //
    // 看门狗超时意味着「上一批的 `writeOnce()` 可能**仍在写」——此时若放行下一批，
    // 同会话就有两批并发写：宿主 `appendLines` 用同 seq 重写，内容一有差异即
    // `SFP-COMPACT-PUSH-CONFLICT`（compact-container.js），或直接写出 seq 空洞。
    //
    // 现在：超时即把该会话标记为 `invalidated`，并**照常 releaseGate**（复核缺陷 1）：
    //   - 已排队的批次会被唤醒，醒来后立即重查 `invalidatedChains` → fail-closed（带唯一码），
    //     因此**不会**永久挂在 `await previous`（旧实现靠“闸不释放”拦新写，代价就是排队者挂死）；
    //   - 超时之后新到的批次在入口 ① 直接 fail-closed；
    //   - 直到 `resetWriteChain(id)` 才恢复；`index.js` 的 `session/created` 监听在
    //     会话进入 live 时调用它（会话新开 / 用户重新打开）。
    // 代价：该会话在本次进程内不再自动写盘，必须让用户看见（码 + 计数），
    // 这远好过静默并发写坏日志。复核残余妥协修复（2026-12-15）：reset 时若底层旧写
    // 仍未 settle，`resetWriteChain` 拒绝清标记（返回 false + 计数 + 码）并登记 pending；
    // 旧 work 全部 settle 后自动完成这次 reset（`chainWorkEnd`），不再存在与旧写并发的边界，
    // ## 代码缺口修复（2026-12-15）：本函数的串行与失效拦截已抽到 {@link runOnWriteChain}
    //
    // 行为与旧实现保持（同一 `WRITE_CHAIN_TIMEOUT_MS`、同一错误码 `chainInvalidated`/
    // `chainTimeout`、同一 `refuseReason`、同一 `diag` 文案结构）；差别只在超时后释放闸并由
    // 排队者重查失效标记（见 runOnWriteChain 的 ②'），避免永久挂起。
    // issue #17：超时回调只记 seq 范围（不持有事件引用）；重试时由 reconcileLateCommit 判定。
    return runOnWriteChain(id, 'persistBatch', () => writeOnce(), () => recordLateCommitSuspicion(id, events))

    /**
     * 单次写入（含 P0-3 重试）。
     *
     * @returns {Promise<void>} 写入结果。
     */
    async function writeOnce() {
      // A-P0：增量追加口径 —— **不整份 decompact**，只物化本批次需要的 seq。
      //
      // ## P0-3：`not-flushed` / 继承段短读 → **重探**（最多 2 次，短退避）
      //
      // 父会话 `persistBatch` 的 `writeFile` 是异步的：半写期间 `rangeRead` 的
      // `availableEnd` 可能还是旧值 → 子会话同步读父得到短读，直接判死会造成
      // **随机拒批**。这里对这两类失败重探最多 2 次（20/40 ms），仍失败才抛。
      let fixed
      for (let attempt = 0; ; attempt += 1) {
        try {
          fixed = repairBatch(id, events, 'append', inheritedEventCount)
          break
        } catch (error) {
          // ## B-R9-2：判据用**错误码字段**，不再靠 message 包含匹配
          const code = typeof error?.code === 'string' ? error.code : ''
          const retriable = code === 'SFP-WRITE-NOT-FLUSHED' || code === 'SFP-INHERITED-SEQ-UNAVAILABLE'
          if (!retriable || attempt >= 2) throw error //#FSP:2D6C0
          stats.writeNotFlushedRetries += 1
          diag( //#FSP:2D70F
            `SFP-WRITE-NOT-FLUSHED-RETRY attempt=${attempt + 1}`
            + ` id=${String(id).slice(0, 16)} code=${code} at=lib/write-guard.js:persistBatch`
            + '（父会话半写期间短读 → 短退避重探）',
          )
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
        }
      }
      // ## issue #17（2026-12-16）：超时重试**幂等**（重复追加 seq 的根治点）
      //
      // 只有「本会话曾看门狗超时、且本批 seq 与超时批次重叠」才会走到读盘判定；
      // 正常写路径这里就是一次 Map.get（lateSuspicionOf 未命中即返回 'none'）。
      const lateVerdict = reconcileLateCommit(id, fixed)
      if (lateVerdict === 'committed') {
        // 盘上已有这一批且逐条相等 ⇒ 超时那次其实**写成功了**。跳过写盘、返回成功，
        // 宿主据此前进 cursor —— 既不重复追加，也不把已落盘的批次报成失败。
        stats.writeRetryCommitSkipped = (stats.writeRetryCommitSkipped ?? 0) + 1
        diag('SFP-WRITEGUARD-RETRY-COMMITTED id=' + String(id).slice(0, 16) //#FSP:2DB5A
          + ' events=' + fixed.length
          + ' seq=' + String(fixed[0]?.seq) + '..' + String(fixed[fixed.length - 1]?.seq)
          + ' at=lib/write-guard.js:persistBatch（超时重试：该批已在盘上且逐条相等 → 跳过重复追加，返回成功）')
        return undefined
      }
      if (lateVerdict === 'not-committed') {
        stats.writeRetryNotCommitted = (stats.writeRetryNotCommitted ?? 0) + 1
      } else if (lateVerdict !== 'none') {
        // 内容不同 / 只提交一部分 / 读不出来：**绝不复写**。宁可拒写让用户看见，
        // 也不在「不知道盘上是什么」时把同 seq 再写一遍（会永久破坏 seq 稠密性）。
        const code = lateVerdict === 'conflict'
          ? WRITE_REFUSE_CODES.retryConflict
          : lateVerdict === 'partial' ? WRITE_REFUSE_CODES.retryPartial : WRITE_REFUSE_CODES.retryUnverified
        const bucket = lateVerdict === 'conflict'
          ? 'writeRetryConflict'
          : lateVerdict === 'partial' ? 'writeRetryPartial' : 'writeRetryUnverified'
        stats[bucket] = (stats[bucket] ?? 0) + 1
        recordRefuseReason(stats, code)
        diag(code + ' id=' + String(id).slice(0, 16) + ' verdict=' + lateVerdict //#FSP:2E038
          + ' span=[' + String(fixed[0]?.seq) + ',' + String(fixed[fixed.length - 1]?.seq) + ']'
          + ' at=lib/write-guard.js:persistBatch（超时重试无法安全去重：拒绝写盘，绝不重复追加/覆盖）')
        const error = new Error('session-firstpaint: ' + code + ' for session "' + id + '"（' + lateVerdict + '）')
        error.code = code
        error.refuseReason = lateVerdict === 'conflict'
          ? 'retry-conflict'
          : lateVerdict === 'partial' ? 'retry-partial' : 'retry-unverified'
        throw error //#FSP:2E2AB
      }
      return originalPersistBatch.call(owner, header, fixed, isMaterialized, inheritedEventCount)
    }
  }

  /**
   * 包装 `materialize`（原子重写整份）。
   *
   * @param {object} meta - 会话元信息。
   * @param {number} inheritedEventCount - 继承前缀长度。
   * @param {readonly object[]} events - 全部事件。
   * @returns {Promise<void>} 写入结果。
   */
  async function materialize(meta, inheritedEventCount, events) {
    const id = meta?.id
    if (typeof id !== 'string') return originalMaterialize.call(this, meta, inheritedEventCount, events)
    // ## 代码缺口修复（2026-12-15）：**接入同一条写链**
    //
    // 旧实现直接 `repairBatch(...)` + `originalMaterialize.call(...)`，与 `persistBatch`
    // **没有任何串行关系**：上一批 `persistBatch` 看门狗超时（底层仍在写）时，
    // `materialize` 的**整份重写**可与它并发写同一会话文件 —— 追加与整份重写在竞争，
    // 是最坏的一种并发形态。
    //
    // 现在 `repairBatch` 与 `originalMaterialize.call` **都**在这条链的串行段内执行：
    //   - 排队：同会话若已有 pending 写（persistBatch 或 materialize），本批等它完成
    //     （计 `writeMaterializeChainWait`）；
    //   - 失效/超时：一律拒绝（`materializeChainInvalidated` / `materializeChainTimeout`），
    //     计 `writeMaterializeChainRefused`，**不落盘**。
    return runOnWriteChain(id, 'materialize', () => {
      // A-P0：整份原子重写口径 —— 宿主明确要「整份真数组」，允许切换但必须打码。
      const fixed = repairBatch(id, events, 'full', inheritedEventCount)
      return originalMaterialize.call(this, meta, inheritedEventCount, fixed)
    })
  }

  // ## 挂载失败**绝不许抛**（跨文件收口）
  //
  // 挂载点是宿主类原型，**可能不可写**（`Object.freeze(proto)` / Proxy 拒绝
  // `defineProperty` / 原型被宿主锁定）。早先这里没有 try/catch → 先抛，
  // 于是 `index.js` 的 `WINDOW-WRITE-GUARD-ABORT reason=install-failed`
  // （→ `disableWindowing()`，把 `session.log` 恢复成真身）分支**永远不可达**：
  // 窗口化照开着、守卫却没装上，写盘就可能是骨架 —— 最坏的一种组合。
  //
  // 契约（与 `index.js` 侧对齐）：
  //   - 装成功 → 返回**卸载函数**；
  //   - 装不上 → 打 `WRITEGUARD-INSTALL-FAIL`、**返回 `false`**、不抛。
  //     调用方看到 `false` 就 `disableWindowing`（不抛、不直通）。
  /** 已成功挂载的方法名（回滚用）。 */
  const installed = []
  try {
    // #9.2：一次性给这一层打上"本插件包装"的稳定标记（不每次调用都写）。
    // `stop()` 与「是否被外层包住」的判定都靠它。
    // W16/P2：canonical 层标记写成 `{id, inner, installedAt}`（index 的 layerChainContains 沿 inner 遍历），
    // 同时写 legacy boolean 供旧读者识别。
    Object.defineProperty(persistBatch, PATCHED_LAYER, {
      value: { id: writeGuardLayerSeq += 1, inner: originalPersistBatch, installedAt: Date.now(), tag: 'write-guard' },
      writable: false, configurable: true, enumerable: false,
    })
    Object.defineProperty(persistBatch, LEGACY_PATCHED_LAYER, {
      value: true, writable: false, configurable: true, enumerable: false,
    })
    if (typeof originalMaterialize === 'function' && typeof materialize === 'function') {
      Object.defineProperty(materialize, PATCHED_LAYER, {
        value: { id: writeGuardLayerSeq, inner: originalMaterialize, installedAt: Date.now(), tag: 'write-guard' },
        writable: false, configurable: true, enumerable: false,
      })
      Object.defineProperty(materialize, LEGACY_PATCHED_LAYER, {
        value: true, writable: false, configurable: true, enumerable: false,
      })
    }
    Object.defineProperty(proto, 'persistBatch', {
      value: persistBatch,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    installed.push('persistBatch')
    if (typeof originalMaterialize === 'function') {
      Object.defineProperty(proto, 'materialize', {
        value: materialize,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      installed.push('materialize')
    }
    // 打上「已安装」标记（PR #4 诉求 5）。
    //
    // 早先只**读** `proto[PATCHED]` 却从不赋值：第二次安装永远走不到
    // 「已有补丁就返回」的分支，于是原型上叠出 N 层 persistBatch 包装、
    // 每个都挂一个 60 s 的统计定时器（热重载时泄漏）。
    //
    // ## 去重键必须带上安装目标（不是全局"这个原型补过"）
    //
    // `persistBatch` 挂在宿主类原型上，而原型可能被**多个 persistence 实例**
    // 共享（同进程里不同 `root` 的实例、审计探针的多个 env）。本包装把
    // `persistence` / `sessionsRoot` / `sessionOf` 闭包在内部，所以
    // 「换个实例再装」本该真的再装一层：否则第二个实例拿到的是第一个实例的
    // root，护栏形同虚设（`tools/probe-persistence.mjs` 的 R7 半边用例实测
    // 从「抛错」退化成「空正文静默落盘」）。只有**同一实例重复安装**才算
    // 重复（热重载那条路径），那种情况直接返回空卸载函数。
    //
    // 这次赋值在**冻结原型上也会抛**，所以必须和 defineProperty 在同一个 try 里。
    //
    // `dispose` 让下一次去重安装能把**旧闭包**摘掉（plugin-attach #15）；
    // `wrapped` 是"现在挂着的到底是哪一个包装"的可观测事实（探针断言单层用）。
    proto[PATCHED] = { persistence, sessionsRoot, dispose: stop, wrapped: persistBatch }
  } catch (error) {
    // 回滚已装的一半（best-effort）：挂载点不可写时回滚本身也可能失败，
    // 但正确性由调用方的 `disableWindowing()` 兜底 —— log 恢复真身就没骨架可写。
    for (const name of installed) {
      try {
        Object.defineProperty(proto, name, {
          value: name === 'persistBatch' ? originalPersistBatch : originalMaterialize,
          writable: true,
          configurable: true,
          enumerable: false,
        })
      } catch {
        /* 回滚失败不影响结论 */
      }
    }
    diag(`WRITEGUARD-INSTALL-FAIL reason=${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`) //#FSP:2FC0D
    return false
  }

  const timer = setInterval(() => {
    if (stats.batches === 0 && stats.guarded === 0) return
    if (stats.guarded > 0 || stats.failed > 0 || stats.legitEmptyText > 0
      || stats.payloadUnjudged > 0 || stats.weakRepairFailed > 0
      || stats.newEventsNotOnDisk > 0 || stats.weakRepairSeqUnknown > 0
      || stats.legacySameDefect > 0 || stats.typeUnknownWrite > 0
      // issue #17：重试幂等判定**只**动这五个计数时，本窗口也必须打一行（否则整窗静默）。
      || stats.writeRetryCommitSkipped > 0 || stats.writeRetryNotCommitted > 0
      || stats.writeRetryConflict > 0 || stats.writeRetryPartial > 0
      || stats.writeRetryUnverified > 0
      // 计数死账修复：这些字段只增不出，窗口内只有它们变化时也必须打一行。
      || stats.newEventProbeUntrusted > 0 || stats.newEventProbeBlocked > 0
      || stats.writeRangeNoMeta > 0
      || stats.writeNotFlushedWaits > 0
      || stats.inheritedSourceReads > 0 || stats.inheritedUnavailable > 0
      || stats.writeWeakEvidenceRefused > 0
      // P0：本窗口只发生「宽恕」（定时器到点但写已结算）时也必须打一行，
      // 否则这条计数在线上永不可见（正是本次接线修复要解决的黑账）。
      || stats.writeChainStaleSettleForgiven > 0
      || detachStats.detached > 0 || detachStats.skipped > 0 || detachStats.failures > 0
      // #9.2：只有"内层被包住"发生的那些窗口，也必须打一行（否则 HMR 双层全黑）；
      // `innerShadowed` 是本窗口增量，清零后自然回 0，不会刷屏。
      || detachStats.innerShadowed > 0 || detachStats.markerHeldByOuter > 0
      || detachStats.markerKeptInner > 0) {
      diag( //#FSP:30362
        `WRITEGUARD batches=${stats.batches} guarded=${stats.guarded}`
        + ` repaired=${stats.repaired} memory=${stats.repairedFromMemory}`
        + ` chunks=${stats.readChunks} readEvents=${stats.readEvents} readMs=${stats.readMs}`
        + ` dropped=${stats.dropped} failed=${stats.failed}`
        + ` legitEmptyText=${stats.legitEmptyText} payloadUnjudged=${stats.payloadUnjudged}`
        + ` weakRepairFailed=${stats.weakRepairFailed}`
        + ` writeWeakEvidenceRefused=${stats.writeWeakEvidenceRefused}`
        + ` weakRepairSeqUnknown=${stats.weakRepairSeqUnknown}`
        + ` newEventsNotOnDisk=${stats.newEventsNotOnDisk}`
        // 计数死账修复：P0 新事件探针的两次结果都必须有出口。
        + ` newEventProbeUntrusted=${stats.newEventProbeUntrusted}`
        + ` newEventProbeBlocked=${stats.newEventProbeBlocked}`
        + ` writeRangeNoMeta=${stats.writeRangeNoMeta}`
        + ` legacySameDefect=${stats.legacySameDefect}`
        + ` typeUnknownWrite=${stats.typeUnknownWrite}`
        // D#1：append 模式是否退化的关键三数（物化条数 / 批次总条数 / 跳过切换次数）。
        + ` writeMaterializeSeqs=${stats.writeMaterializeSeqs} writeMaterializeTotal=${stats.writeMaterializeTotal}`
        + ` writeDecompactSkips=${stats.writeDecompactSkips} writeDecompacts=${stats.writeDecompacts}`
        + ` modeUpgradedByContent=${stats.modeUpgradedByContent} writeNotFlushedRetries=${stats.writeNotFlushedRetries}`
        + ` writeNotFlushedWaits=${stats.writeNotFlushedWaits}`
        // A-P0：继承来源成功读回 / 继承段读不到（此前只增不出）。
        + ` inheritedSourceReads=${stats.inheritedSourceReads} inheritedUnavailable=${stats.inheritedUnavailable}`
        // 代码缺口修复（2026-12-15）：`materialize` 接入写链后的排队 / 被拒（与 persistBatch 的
        // `writeChainTimeouts` / `writeChainInvalidatedBlocks` 分开计，便于区分哪条入口被拦）。
        + ` writeMaterializeChainWait=${stats.writeMaterializeChainWait}`
        + ` writeMaterializeChainRefused=${stats.writeMaterializeChainRefused}`
        + ` writeChainReentrant=${stats.writeChainReentrant}`
        + ` writeChainTimeouts=${stats.writeChainTimeouts} writeChainInvalidated=${stats.writeChainInvalidatedBlocks}`
        + ` writeChainLateFailures=${stats.writeChainLateFailures}`
        // P0：定时器到点但底层写已结算（被长同步工作推迟投递）→ 宽恕数；与 writeChainTimeouts 互斥，
        // 两者一起看才知道「看门狗到底误判了多少次 / 真正挂死多少次」。
        + ` writeChainStaleSettleForgiven=${stats.writeChainStaleSettleForgiven}`
        + ` writeChainResetBlocked=${stats.writeChainResetBlocked}`
        + ` writeChainEvictSkippedUnsettled=${stats.writeChainEvictSkippedUnsettled}`
        + ` writeChainEvictAllUnsettled=${stats.writeChainEvictAllUnsettled}`
        + ` writeChainOverflowBlocks=${stats.writeChainOverflowBlocks}`
        + ` writeChainOverflowCleared=${stats.writeChainOverflowCleared}`
        + ` writeChainResetPending=${stats.writeChainResetPending}`
        + ` writeChainResetPendingCompleted=${stats.writeChainResetPendingCompleted}`
        // issue #17（2026-12-16）：超时重试的幂等判定结果（与上面 writeChain* 同一组口径：
        // **本窗口增量**，输出后随下面 reset 块清零）。五个都要有出口，否则跨窗口只增不减、
        // 日志里看不出"重试被跳过/被拒"发生过几次。
        + ` writeRetryCommitSkipped=${stats.writeRetryCommitSkipped}`
        + ` writeRetryNotCommitted=${stats.writeRetryNotCommitted}`
        + ` writeRetryConflict=${stats.writeRetryConflict}`
        + ` writeRetryPartial=${stats.writeRetryPartial}`
        + ` writeRetryUnverified=${stats.writeRetryUnverified}`
        // 去重安装的摘除/跳过/失败（plugin-attach #15）：detachFail>0 说明旧闭包没摘掉。
        + ` detach=${detachStats.detached} detachSkip=${detachStats.skipped}`
        + ` detachFail=${detachStats.failures}`
        // ## #9.2 可观测性：内层残留包装 / 标记归属（此前只有安装期一条 SKIP，运行期全黑）
        + ` detachShadowed=${detachStats.innerShadowed} markerHeldByOuter=${detachStats.markerHeldByOuter}`
        + ` detachShadowed-total=${shadowedInnerCount} layers=${layerCountOf(proto)}`
        // ## R10：最近一次拒绝原因（`refuseReason=` 供日志 grep 直接定位）
        + ` refuseReason=${stats.lastRefuseReason ?? 'none'}`
        + ` refuseCount=${refuseTotalOf(stats)}`
        // 被吞异常（判据取值失败等）的总次数：>0 说明本窗口有过"守卫看不见"的时刻。
        + ` supp=${suppressedTotal()}`,
      )
    }
    stats.batches = 0
    stats.guarded = 0
    stats.repaired = 0
    stats.repairedFromMemory = 0
    stats.readChunks = 0
    stats.readEvents = 0
    stats.readMs = 0
    stats.dropped = 0
    stats.failed = 0
    stats.legitEmptyText = 0
    stats.payloadUnjudged = 0
    stats.weakRepairFailed = 0
    stats.weakRepairSeqUnknown = 0
    stats.writeMaterializeSeqs = 0
    stats.writeMaterializeTotal = 0
    stats.writeDecompactSkips = 0
    stats.writeDecompacts = 0
    stats.modeUpgradedByContent = 0
    stats.writeNotFlushedRetries = 0
    stats.writeNotFlushedWaits = 0
    stats.writeMaterializeChainWait = 0
    stats.writeMaterializeChainRefused = 0
    stats.writeChainReentrant = 0
    stats.writeChainTimeouts = 0
    stats.writeChainLateFailures = 0
    // P0：宽恕数与其余 writeChain* 同口径，必须随窗口清零（否则汇总行是累计值）。
    stats.writeChainStaleSettleForgiven = 0
    stats.writeChainInvalidatedBlocks = 0
    stats.writeChainResetBlocked = 0
    stats.writeChainEvictSkippedUnsettled = 0
    stats.writeChainEvictAllUnsettled = 0
    stats.writeChainOverflowBlocks = 0
    stats.writeChainOverflowCleared = 0
    stats.writeChainResetPending = 0
    stats.writeChainResetPendingCompleted = 0
    // issue #17：五个重试幂等计数必须随窗口清零（否则 WRITEGUARD 汇总行是累计值，
    // 与其余所有 writeChain* 字段的"本窗口增量"口径不一致）。
    stats.writeRetryCommitSkipped = 0
    stats.writeRetryNotCommitted = 0
    stats.writeRetryConflict = 0
    stats.writeRetryPartial = 0
    stats.writeRetryUnverified = 0
    stats.newEventsNotOnDisk = 0
    stats.inheritedSourceReads = 0
    stats.inheritedUnavailable = 0
    stats.writeWeakEvidenceRefused = 0
    stats.newEventProbeUntrusted = 0
    stats.writeRangeNoMeta = 0
    stats.newEventProbeBlocked = 0
    stats.legacySameDefect = 0
    stats.typeUnknownWrite = 0
    // R10：拒绝原因分桶**随窗口清零**（累计口径见汇总行的 refuseCount，它是本窗口值）。
    stats.refuseReasons = {}
    stats.lastRefuseReason = undefined
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  diag('WRITEGUARD-ARMED persistBatch/materialize（拒绝把空正文写盘）') //#FSP:31ED7

  /** 本实例是否已卸载（`stop` 幂等：去重摘除与调用方 stop 可能各调一次）。 */
  let disposed = false

  /**
   * 卸载：**只在当前包装仍是自己的**时才还原（第三方替换后绝不覆盖）。
   *
   * @returns {void}
   */
  function stop() {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    // #9.2：本实例是否"被外层包住"（内层）。必须在还原动作**之前**定下来：
    // 还原会改 `proto.persistBatch`，标记归还段要按这个结论决定动不动标记。
    /** @type {boolean} */
    let shadowedByOuter = false
    // 卸载也可能落在不可写原型上：还原失败不许抛（否则 `ctx.effect` 的清理链
    // 会把一次正常的插件卸载变成异常），但**必须**打码 + 计数，不许静默。
    try {
      // ## 校验"当前包装仍是自己的"（plugin-attach #15 第 3 条）
      //
      // 第三方（另一个插件 / 宿主热更 / 探针）可能已经替换了方法。无条件还原会
      // 把**别人的实现**冲掉，而且下一层调用链直接断掉。这里显式比对，不一致就
      // 跳过还原并打码 —— 跳过是正确行为（我们已不在链上），但必须可见。
      // ## #9.2：内层发现自己**不是原型最外层**时，不许"静默跳过 + 删标记"
      //
      // 旧实现把两种情况混成一个分支（`persistence.persistBatch !== persistBatch`）：
      //   - 第三方真的替换掉了我们的包装 → 跳过还原是**对的**；
      //   - **我们自己被后装的实例包在了外面** → 这是常见的"HMR 双层"：内层包的是
      //     宿主原实现，原型当前值指向外层包装，内层按设计就是"不在顶层"。
      //     旧代码在这里同样走 skip，并且**随后会把 `PATCHED` 标记删掉**（见函数末尾）
      //     → 下一次安装读不到标记 → 以为没装过 → 在原型上**再套一层**。
      //
      // 新口径（用户裁决）：内层**保留标记**，等外层卸载时由外层归还。
      // 判据不看"掉没掉"，只看"我们下面那一层还在不在"：
      //   - 原型当前值 === 我们的包装 → 我们在最外层 → 正常还原；
      //   - 否则看我们捕获的 `originalPersistBatch` 是否**仍在本原型链上**
      //     （它就是内层包着的宿主原实现）→ 我们是内层，被包住 → **保留**；
      //   - 都不成立（被别人整体替换）→ 真的掉链 → 跳过还原并计数。
      // 必须比较原型上的方法：真实 Cordis store/service 的实例 getter 每次访问可能返回
      // 新的 bound function（store.persistBatch !== store.persistBatch），用它比较会永远
      // 判定“已被替换”→ stop/dispose 不还原。实际挂载点是 proto。
      if (proto.persistBatch !== persistBatch) {
        if (isLayerOfThisPrototype(proto, originalPersistBatch)) {
          // 被外层包住：**不还原**（会拆掉外层的下层），但标记原样保留。
          shadowedByOuter = true
          detachStats.innerShadowed += 1
          shadowedInnerCount += 1
          diag( //#FSP:32BD6
            `SFP-WRITEGUARD-DETACH-SHADOWED reason=persistBatch-inner-layer`
            + ` root=${shortRoot(sessionsRoot)} layersNow=${layerCountOf(proto)}`
            + '（本实例不是原型最外层：保留标记，等外层卸载归还——绝不删标记导致再套一层）',
          )
        } else {
          detachStats.skipped += 1
          diag('SFP-WRITEGUARD-DETACH-SKIP reason=persistBatch-replaced') //#FSP:32D56
        }
      } else {
        Object.defineProperty(proto, 'persistBatch', {
          value: originalPersistBatch,
          writable: true,
          configurable: true,
          enumerable: false,
        })
      }
      if (typeof originalMaterialize === 'function') {
        if (proto.materialize !== materialize) {
          detachStats.skipped += 1
          diag('SFP-WRITEGUARD-DETACH-SKIP reason=materialize-replaced') //#FSP:32F17
        } else {
          Object.defineProperty(proto, 'materialize', {
            value: originalMaterialize,
            writable: true,
            configurable: true,
            enumerable: false,
          })
        }
      }
    } catch (error) {
      detachStats.failures += 1
      diag(`SFP-WRITEGUARD-DETACH-FAIL reason=restore-throw detail=${detailOf(error)}`) //#FSP:3308A
    }
    // 只归还自己那份标记：外层实例卸载时不能把里层实例的标记一起抹掉
    // （否则里层明明还装着，下一次安装却以为没装过）。
    try {
      // ## #9.2：标记归还**必须知道我们是不是最外层**
      //
      // `proto[PATCHED]` 是"原型当前看守者"的唯一事实。内层实例卸载时，标记可能
      // 已经指向**外层**实例（它后装、覆盖了标记）。旧代码只比对 `persistence`，
      // 对内层来说天然不匹配 → 什么都不做（看似安全），但更早的版本会先把它删掉。
      // 现在两条都显式：
      //   - 标记仍属**本实例**：我们是最外层看守者 → 按 `displacedMarker` 归还/清除；
      //   - 标记属**别人**（外层）：我们是内层 → **原样保留**，绝不触碰；
      //     并记一条可观测计数（"内层残留但被外层正常接管"）。
      const marker = proto[PATCHED]
      if (marker !== undefined && marker.persistence === persistence) {
        if (shadowedByOuter) {
          // 我们被包住却仍挂着标记：说明外层还没登记自己的标记（罕见竞态）。
          // 保留标记（下一次安装据此认出"已有看守"），但把 `dispose` 换成外层可用的
          // 真实值——这里无法得知外层实例，故只**保留**，不动内容。
          detachStats.markerKeptInner += 1
          diag( //#FSP:3369F
            `SFP-WRITEGUARD-MARKER-KEPT reason=inner-shadowed root=${shortRoot(sessionsRoot)}`
            + '（内层卸载不归还标记：留给外层实例，避免下次安装再套一层）',
          )
        } else if (displacedMarker === undefined) {
          delete proto[PATCHED]
        } else {
          proto[PATCHED] = displacedMarker
        }
      } else if (marker !== undefined) {
        // 标记属外层实例：内层绝不动它（旧代码此路径完全静默，不可观测）。
        detachStats.markerHeldByOuter += 1
      }
    } catch (error) {
      detachStats.failures += 1
      diag(`SFP-WRITEGUARD-DETACH-FAIL reason=marker-restore-throw detail=${detailOf(error)}`) //#FSP:33924
    }
    diag('WRITEGUARD stopped') //#FSP:33994
  }

  return stop
}

export { isPlaceholderBody }
