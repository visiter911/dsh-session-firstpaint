/**
 * 冷读与 surface 快照的分段计时。
 *
 * 上一版有两个缺陷，本次一并修掉：
 *
 * 1. **量大错位置**：`open()` 内部就已经调用 `requireStoredLog()` 完成了解码，
 *    而我只计了 `handle.read()`；更糟的是 `handle.read` 会把该会话的累计值清零，
 *    所以线上看到的是 `decode=0ms io+verify=426ms`——解码根本没被计到。
 * 2. **漏掉首屏之后的大头**：采样归因显示 `structuredClone` 的最大调用者是
 *    `snapshotSessionEvent`（`dsh-session/lib/index.js`，3893 ms），
 *    它由 session-query 的 surface 读取方法调用，每次深拷贝整个事件。
 *
 * 现在计四个位置：
 *
 *   persistence.open            —— 含解码，冷开的真实入口
 *   persistence.requireStoredLog —— 解码子阶段（解压 + parse + 校验 + 冻结）
 *   persistence.readStoredLog    —— 更深一层（若被调用）
 *   <handle>.read                —— memo 命中后的读取
 *   sessionQuery.readSurface / readSession / readEvent / traceEvent
 *                                —— surface 快照，内部逐个 structuredClone
 *
 * 全部是运行时补丁：不改 asar、不改包、不改配置；卸载即还原。
 */

import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.profile')
/** 本模块包装上挂的「语义 original」标记：热重载安装时沿它解包到宿主函数（issue #18）。 */
const PROFILE_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.profileOriginal')
/** 跨模块统一语义键（issue #19）：所有 firstpaint 包装共享，unwrapping 遇到即继续剥。 */
const SEMANTIC_ORIGINAL = Symbol.for('dsh.sessionFirstpaint.semanticOriginal')
/** 包装是否已 stop（层可能仍在外层下面）：true 的层可被下一次安装安全剥掉。 */
const WRAPPER_STOPPED = Symbol.for('dsh.sessionFirstpaint.wrapperStopped')
/** 语义宿主（unwrap 链尾），仅用于确认陈旧层/还原目标。 */
const SEMANTIC_HOST = Symbol.for('dsh.sessionFirstpaint.semanticHost')

/**
 * `SHELLDECODE-PROGRESS` 的**同步落盘**出口（不经 diag 缓冲）。
 *
 * 为什么必须同步：真机证据是 `phase=enter` 之后 **≈95 秒**才出现 `scan-begin`，
 * 而 `diag` 是「内存缓冲 + `setTimeout(250ms)` 批量 flush + `unref()`」——
 * **同步阻塞期间定时器根本不会跑**，于是黑洞段内的进度行既看不到、进程被杀还会整段丢失。
 * 这里每行立即 `appendFileSync`（失败回退 `stderr`，再不济就丢掉；观测不许影响解码，
 * 所以吞掉时**不再调 diag**，避免递归）。
 *
 * 路径与 `index.js` 的 `diagPath()` 完全一致：`<DSH_HOME|~/.dsh>/session-firstpaint.log`。
 *
 * @param {string} line - 不含时间戳与换行的诊断行。
 * @returns {void}
 */
export function syncProgressLine(line) {
  const stamped = `${new Date().toISOString()} ${line}\n`
  try {
    const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    appendFileSync(join(home, 'session-firstpaint.log'), stamped)
    return
  } catch (error) {
    // 落盘失败：计数 + 退回 stderr（仍是同步、仍然立刻可见）。
    countSuppressed('PROGRESS-FILE-WRITE', error)
  }
  try {
    process.stderr.write(stamped)
  } catch (error) {
    // 纯观测：连 stderr 都不可写就只能丢弃，绝不影响解码；但**必须计数**。
    countSuppressed('PROGRESS-STDERR-WRITE', error)
  }
}

// ============================================================
// ## 静默吞错清理（用户要求：不许 `catch {}` 无声吞掉）
//
// 每个 catch 都必须 (a) 记一个**唯一码**计数、(b) 至少留一条日志。计数表挂在
// `globalThis`（跨热重载共享），热重载不丢账。
// `countSuppressed` 只计数、不调 diag（它被 `syncProgressLine` 的 catch 使用，避免递归）；
// 其余位置用 `noteSuppressed`（计数 + 一行 `SFP-CATCH-SUPPRESSED`）。
// ============================================================
const SUPPRESSED_ERRORS_KEY = Symbol.for('dsh.sessionFirstpaint.suppressedErrors')

/**
 * 取跨热重载共享的「被吞错误」计数表。
 *
 * @returns {Record<string, number>} 唯一码 → 次数。
 */
function suppressedErrors() {
  const existing = globalThis[SUPPRESSED_ERRORS_KEY]
  if (existing !== null && typeof existing === 'object') return existing
  const created = Object.create(null)
  globalThis[SUPPRESSED_ERRORS_KEY] = created
  return created
}

/**
 * 仅计数（给「打日志本身也可能失败」的路径用，避免递归）。
 *
 * @param {string} code - 唯一原因码。
 * @param {unknown} error - 被吞的错误。
 * @returns {void}
 */
function countSuppressed(code, error) {
  try {
    const table = suppressedErrors()
    table[code] = (table[code] ?? 0) + 1
    void error
    // ## 聚合出口（D 方判定：只计数不打印 = 半个闭环）
    // 每 100 次被吞错误打一行 `SFP-CATCH-SUPPRESSED-STATS total=… top=<code×count 前5>`。
    suppressedTotal += 1
    if (suppressedTotal % 100 === 0) emitSuppressedStats('every-100')
  } catch (error) {
    // 最后兜底：计数表写不动时没有任何通道可报（只吞「计数写失败」，不吞业务错误）。
    void error
  }
}

/** 被吞错误总次数（用于触发聚合行）。 */
let suppressedTotal = 0

/**
 * **模块级 → diag 的桥**（P0 修复）。
 *
 * `diag` 只是 `installProfile` 的入参，模块作用域没有绑定；而 `noteSuppressed` /
 * `emitSuppressedStats` 是模块级函数，直接调 `diag(...)` 会抛
 * `ReferenceError: diag is not defined`（探针原文 `reason=unknown: diag is not defined`）。
 *
 * 这里保留一个模块级 sink：`installProfile` 安装时写入闭包里的 `diag`；
 * 两个上报函数把它作为形参默认值 → 计数器仍留在模块级（热重载不丢账），
 * 只有**上报出口**经此绑定，且未安装时退化为 no-op（绝不抛）。
 */
let suppressedDiagSink = null

/** 取当前可用的 diag 出口（未安装时 no-op，绝不抛）。 */
function suppressedDiag() {
  return typeof suppressedDiagSink === 'function' ? suppressedDiagSink : () => {}
}

/**
 * 打一行被吞错误的聚合统计（`SFP-CATCH-SUPPRESSED-STATS`）。
 *
 * @param {string} trigger - 触发点（`every-100` / `stop` / 探针）。
 * @param {(line: string) => void} [diag] - 诊断出口（默认取模块级 sink）。
 * @returns {void}
 */
export function emitSuppressedStats(trigger, diag = suppressedDiag()) {
  const table = suppressedErrors()
  const top = Object.entries(table)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([code, count]) => `${code}×${count}`)
    .join(',')
  const total = Object.values(table).reduce((sum, n) => sum + n, 0)
  if (typeof diag !== 'function') return
  diag(`SFP-CATCH-SUPPRESSED-STATS total=${total} top=${top === '' ? 'none' : top} trigger=${trigger ?? 'manual'}`) //#FSP:01C07
}

/**
 * 计数 + 打一行诊断（`SFP-CATCH-SUPPRESSED code=… total=…`）。
 *
 * @param {string} code - 唯一原因码（一个码 = 一个原因）。
 * @param {unknown} error - 被吞的错误。
 * @param {(line: string) => void} [diag] - 诊断出口（默认取模块级 sink）。
 * @returns {void}
 */
function noteSuppressed(code, error, diag = suppressedDiag()) {
  const table = suppressedErrors()
  table[code] = (table[code] ?? 0) + 1
  if (typeof diag !== 'function') return
  diag(`SFP-CATCH-SUPPRESSED code=${code} total=${table[code]} detail=${String(error?.message ?? error).slice(0, 160)}`) //#FSP:01E7D
}

/**
 * 被吞错误计数快照（探针/诊断用）。
 *
 * @returns {Record<string, number>} 唯一码 → 次数（副本）。
 */
export function suppressedErrorStats() {
  return { ...suppressedErrors() }
}

/** 低于这个耗时就不记录，避免小会话刷屏。 */
const DEFAULT_THRESHOLD_MS = 200

/**
 * 壳事件上的「源会话 id」标记 key（与 vendored 解码器、`windowed-log.js` 共用）。
 *
 * 早先这个标记由 vendored `markShellEvents` 从 `globalThis` 兜底槽读；并发 open 会串味。
 * 现在由 profile 在解码返回后**按参数**打（见 {@link installProfile} 内的解码实现）。
 */
const SHELL_SOURCE = Symbol.for('dsh.sessionFirstpaint.shellSourceId')

/** 壳 seed 数组标记（windowed-log `markShellSeedSkeletons` 用它认出壳 seed；非枚举）。 */
const SHELL_SEED = Symbol.for('dsh.sessionFirstpaint.shellSeed')

/**
 * **惰性载荷壳**的数组标记（`lazyPayload: true` 时打在 events 数组上，非枚举）。
 *
 * 这是给 `windowed-log.js` / `lazy-sidecar` 的**明确入口**：
 * ```
 * events[Symbol.for('dsh.sessionFirstpaint.shellLazyPayload')] === true
 * //   ⇔ 事件本身**未冻结、可写**，`data` 可被 `Object.defineProperty(event,'data',{get,…})` 换掉
 * ```
 * 等价判断可直接调 {@link isExtensibleShellPayload}。
 */
export const SHELL_LAZY_PAYLOAD = Symbol.for('dsh.sessionFirstpaint.shellLazyPayload')

/** 事件状态：seed 与 `data` 全部深冻结（默认行为，宿主契约 `shared-frozen`）。 */
export const EVENT_STATE_SHARED_FROZEN = 'shared-frozen'

/**
 * 事件状态：**可扩展**（惰性载荷模式）。
 *
 * 取值为 `detached` —— 这是宿主 `SessionStore.prepare` 闭合联合里唯一能接受
 * 「独立拥有、不复制不冻结」的取值（`lib/index.js` 的 `case "detached"` →
 * `Session.fromRestore(...)` 直接 adopt，不走 `snapshotJsonValue` 拷贝）。
 * 自己造一个新字符串会被 `prepare` 的 `assertNever` 直接抛。
 */
export const EVENT_STATE_EXTENSIBLE = 'detached'

/**
 * 这份壳 seed 是不是「可扩展（惰性载荷）」的 —— windowed-log / lazy-sidecar 的入口。
 *
 * @param {unknown} events - 壳 seed 事件数组（或任何值）。
 * @returns {boolean} 惰性载荷模式产出则为 true（事件未冻结，可装 enumerable getter）。
 */
export function isExtensibleShellPayload(events) {
  return events !== null && events !== undefined && events[SHELL_LAZY_PAYLOAD] === true
}

/** vendor 的「载荷已最小化」标记（`shellMinimal`，非枚举 Symbol）。 */
const SHELL_MINIMAL = Symbol.for('dsh.sessionFirstpaint.shellMinimal')
/** vendor 的「该事件是从缓存 refill 出来的」标记（`shellRefilled`，非枚举 Symbol）。 */
const SHELL_REFILLED = Symbol.for('dsh.sessionFirstpaint.shellRefilled')

/**
 * 惰性载荷模式下「这条事件被最小化过 / 是 refill 出来的」的**身份表**。
 *
 * 为什么不用 Symbol 标记：惰性模式的事件必须能通过宿主的无损 JSON 校验
 *（`Reflect.ownKeys` 只允许可枚举字符串键），任何 Symbol 自有键都会让
 * `Session.create(seed)` 抛 "not losslessly JSON-serializable"。
 *
 * 这是给 `windowed-log.js` / `write-guard.js` / `lazy-sidecar` 的**明确入口**：
 * 原来它们读 `event[Symbol.for('dsh.sessionFirstpaint.shellMinimal')]` 判「载荷是壳、
 * 写盘/冻结前必须换真身」；惰性载荷模式下改问这两个谓词（按对象身份，克隆后同样丢失，
 * 与 Symbol 标记的语义完全等价）。
 */
const LAZY_MINIMAL_EVENTS = new WeakSet()
const LAZY_REFILLED_EVENTS = new WeakSet()

/**
 * 惰性载荷模式下：这条事件在壳解码时**载荷被最小化过**（写盘前必须先物化真身）。
 *
 * @param {unknown} event - 事件对象。
 * @returns {boolean} 是则 true（仅对同一对象身份有效；克隆后与 Symbol 一样会丢）。
 */
export function isMinimizedShellPayloadEvent(event) {
  const meta = event !== null && typeof event === 'object' ? EVENT_META.get(event) : undefined
  return meta !== undefined && meta.minimized === true
}

/**
 * 惰性载荷模式下：这条事件是从壳缓存 **refill** 出来的（与 `shellRefilled` 同义）。
 *
 * @param {unknown} event - 事件对象。
 * @returns {boolean} 是则 true。
 */
export function isRefilledShellPayloadEvent(event) {
  const meta = event !== null && typeof event === 'object' ? EVENT_META.get(event) : undefined
  return meta !== undefined && meta.refilled === true
}

/**
 * 事件级外部标记注册表：`WeakMap<event, { sourceId?, minimized?, refilled? }>`。
 *
 * ## 为什么不用「在事件对象上打 Symbol + 浅拷贝剥标记」
 *
 * 旧实现为剥掉 vendor 的非枚举 Symbol，对 10 万条事件逐条 `plainEventCopy`
 * （浅拷贝一个壳对象）→ 真机 resume 后 heapUsed 从 505.8MB 涨到 1,522.9MB，
 * 差 ≈617MB（≈再来一份事件对象图）。浅拷贝本身只复制壳对象，但 10 万次
 * 逐条拷贝 + 新旧数组并存会制造同量级垃圾，且 `events` 身份全变。
 *
 * 现在：**事件对象零拷贝**，标记统一记在这张 WeakMap 里；读取方一律走
 * {@link shellEventMetaOf} / 既有谓词查询。查不到 = 旧实现「没有 Symbol」= `undefined`。
 */
const EVENT_META = new WeakMap()

/**
 * 记录（合并）一条事件的外部标记。
 *
 * @param {object} event - 事件对象（**不会被复制或改写**）。
 * @param {{ sourceId?: string, minimized?: boolean, refilled?: boolean }} meta - 要记录/覆盖的标记。
 * @returns {void}
 */
/**
 * 公开的记录入口（供其它模块把旧 Symbol 标记迁到注册表；事件不被复制/改写）。
 *
 * @param {object} event - 事件。
 * @param {{ sourceId?: string, minimized?: boolean, refilled?: boolean }} meta - 标记。
 * @returns {void}
 */
export const markShellEventMeta = recordEventMeta

function recordEventMeta(event, meta) {
  if (event === null || typeof event !== 'object') return
  const current = EVENT_META.get(event)
  const next = current === undefined ? {} : current
  if (meta.sourceId !== undefined) next.sourceId = meta.sourceId
  if (meta.minimized !== undefined) next.minimized = meta.minimized
  if (meta.refilled !== undefined) next.refilled = meta.refilled
  EVENT_META.set(event, next)
}

/**
 * 读一条事件的外部标记（`undefined` 与旧实现「没有 Symbol」逐字对应）。
 *
 * @param {unknown} event - 事件对象。
 * @returns {{ sourceId?: string, minimized?: boolean, refilled?: boolean } | undefined} 标记快照。
 */
export function shellEventMetaOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  return EVENT_META.get(event)
}
/**
 * 给事件数组打上「壳 seed」与（可选）「惰性载荷可扩展」标记。
 *
 * 句柄 `read()` 返回的是 `slice()` 出来的**新数组**（分页契约），数组上的标记会丢，
 * 所以每次切片后要重新打，否则 `lazy-sidecar` / `windowed-log` 拿到的 seed
 * 就认不出「可装 getter」了。
 *
 * @param {object[]} list - 事件数组。
 * @param {boolean} extensible - 是否惰性载荷（可扩展）。
 * @returns {object[]} 同一个数组。
 */
function markShellPayload(list, extensible) {
  if (!Array.isArray(list)) return list
  try {
    Object.defineProperty(list, SHELL_SEED, { value: true, enumerable: false, configurable: true })
    if (extensible) {
      Object.defineProperty(list, SHELL_LAZY_PAYLOAD, { value: true, enumerable: false, configurable: true })
    }
  } catch (error) {
    noteSuppressed('SHELL-PAYLOAD-MARK', error)
    // slice 结果一定是未冻结新数组，正常不会走到这里；真失败就返回未标记数组
    // （不影响事件本身可写这一条契约）。
  }
  return list
}

/**
 * 模块加载类错误的特征。只用于把壳解码失败分档成 `load-error` / `decode-error`，
 * 不参与控制流（两条都显式抛错，不回落原实现）。
 */
const LOAD_ERROR_PATTERN = /(ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_ESM_URL_SCHEME|ERR_INVALID_MODULE_SPECIFIER|Cannot find (?:module|package)|Failed to (?:load|import)|dsh-session-host)/iu

/**
 * 把壳解码失败分档（#5）。
 *
 * 早先所有异常都被吞成 `reason=host-root`，真机上无法区分「模块没加载」与
 * 「解码执行时炸了」。这里只归类并截断 msg，控制流不变。
 *
 * @param {unknown} error - 抛出的错误。
 * @returns {{reason: 'load-error' | 'decode-error', msg: string}} 分档结果。
 */
function classifyShellFailure(error) {
  const message = String(error?.message ?? error ?? '').replace(/\s+/gu, ' ').slice(0, 200)
  const text = `${String(error?.code ?? '')} ${String(error?.name ?? '')} ${message}`
  return {
    reason: LOAD_ERROR_PATTERN.test(text) ? 'load-error' : 'decode-error',
    msg: message === '' ? '(no-message)' : message,
  }
}

/**
 * 壳路径失败：**显式抛错**，绝不回落宿主原实现。
 *
 * 规则（用户定的，不打折）：
 * ① 不许 `return undefined` 让宿主走原实现；
 * ② 不许「降级后继续用不完整数据」；
 * ③ 要么正确完成，要么显式抛错（带**位置**与**原因**）。
 *
 * 消息/字段都带：`profile.js:<步骤>` 位置、会话 id、via（open / requireStoredLog）、
 * reason（no-log-file / host-root / decode-error / load-error / timeout / aborted /
 * stat-error / stat-no-revision / no-artifact / no-findlog / close-error / re-read-failed），
 * 以及原错误的 `message`（截断）。`code` 便于上层按类捕获。
 */
class ProfileShellError extends Error {
  /**
   * @param {string} step - 位置：`函数名:步骤`。
   * @param {object} info - 上下文。
   * @param {string | undefined} info.id - 会话 id。
   * @param {string | undefined} info.via - 路径归属。
   * @param {string} info.reason - 失败原因档位。
   * @param {string | number | undefined} info.detail - 附加细节（截断进消息）。
   * @param {unknown} info.cause - 原错误。
   */
  constructor(step, { id, via, reason, detail, cause } = {}) {
    const where = [`profile.js:${step}`]
    if (id !== undefined) where.push(`id=${String(id)}`)
    if (via !== undefined) where.push(`via=${String(via)}`)
    where.push(`reason=${String(reason ?? 'unknown')}`)
    if (detail !== undefined && detail !== '') where.push(`detail=${String(detail).slice(0, 200)}`)
    const causeMsg = cause === undefined ? '' : `: ${String(cause?.message ?? cause).replace(/\s+/gu, ' ').slice(0, 200)}`
    super(`session-firstpaint shell: ${where.join(' ')}: 拒绝回落宿主原实现${causeMsg}`)
    this.name = 'ProfileShellError'
    this.code = `FSP-SHELL-${String(reason ?? 'unknown').toUpperCase().replace(/[^A-Z0-9]+/gu, '-')}`
    this.step = step
    this.id = id
    this.via = via
    this.reason = reason
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * 把任意错误包成 {@link ProfileShellError}（已在壳语境内就原样重抛，避免二次包裹丢原因）。
 *
 * @param {string} step - 位置。
 * @param {object} info - 同 {@link ProfileShellError}。
 * @param {unknown} error - 原错误。
 * @returns {ProfileShellError} 待抛出的错误。
 */
function shellFail(step, info, error) {
  if (error instanceof ProfileShellError) return error
  const aborted = error?.name === 'AbortError' || error?.name === 'ShellDecodeAbort'
  return new ProfileShellError(step, {
    ...info,
    reason: info?.reason ?? (aborted ? 'aborted' : 'unknown'),
    cause: error,
  })
}

/**
 * 壳解码失败是否由**源日志尾部 torn/truncated** 引起。
 * vendor `decodeMinimalStream` 对残帧尾抛 `SHELLSCAN-TORN`；profile 的 ProfileShellError
 * 会把它放在 cause 链里，这里沿 cause 逐层识别（限深防环）。
 * @param {unknown} error - 捕获到的错误。
 * @returns {boolean} true = 应让宿主完整 require 处理 torn-tail。
 */
function isTornShellError(error) {
  let current = error
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    const code = typeof current.code === 'string' ? current.code : ''
    if (code === 'SHELLSCAN-TORN' || code.includes('SHELLSCAN-TORN')) return true
    if (typeof current.message === 'string' && current.message.includes('SHELLSCAN-TORN')) return true
    current = current.cause
  }
  return false
}

/** 高精度时钟；宿主一定有 performance。 */
function now() {
  return performance.now()
}

/**
 * 抓 `open()` 的调用方归属（最多两帧）。
 *
 * 目的：0:09 与 1:05 两次 OOM 都是「几十次冷开把堆推到 3.8 GB」，
 * 日志只记到会话 id，看不出是哪个调用方在批量枚举。这里把调用栈收窄成
 * 两帧写进 `PROFILE-OPEN`，下次再出现就能直接点名。
 *
 * 必须在 await 之前同步调用——`finally` 里调用已经是 microtask，
 * 调用方栈早就没了。
 *
 * 跳过本插件自身、node 内部帧，以及 cordis 的服务代理帧
 * （`cordis/lib/index.js` 的 `Object.apply` 只是代理调用，真正的业务调用方在它上面）。
 *
 * 实测两帧/三帧都不够：`acquire` 里 `await this.loadSource(...)` 之后，
 * 调用方帧被 async 边界截断，只能看到 `readColdSessionLog <- loadSource <- acquire`。
 * 所以这里保留最多 8 帧（Node 默认会带 async 续帧），并把长路径压成
 * `包名/lib/file:line`，避免一行日志过长。
 *
 * @returns {string} `frame1 <- frame2 <- …`；抓不到时返回空串。
 */
const APP_PREFIX = /file:\/\/\/[^)]*?\/resources\/app\/dsh\//
const APP_PREFIX_SHORT = /file:\/\/\/[^)]*?\/resources\/app\//

/**
 * 插件自身的安装目录（从 `import.meta.url` 推）。
 *
 * 真机上插件目录可能不叫 `session-firstpaint`（实测 `.107` 是 `plugin-shell`
 * 下），所以不能靠名字跳帧，必须用自己的实际路径前缀。
 */
const SELF_ROOT = (() => {
  try {
    const url = import.meta.url
    const cut = url.lastIndexOf('/lib/')
    return cut === -1 ? '' : decodeURIComponent(url.slice(0, cut))
  } catch (error) {
    noteSuppressed('PLUGIN-ROOT-URL', error)
    return ''
  }
})()

/** 插件自身文件的帧（只跳这些；宿主 `@deepseek-ai/*` 帧必须保留）。 */
const SELF_FRAME = /session-firstpaint[^\s)]*\/(?:index\.js|lib\/[^\s)]+)/u

/**
 * 取**原始**栈文本（不做任何过滤）。
 *
 * 白名单匹配必须用原始栈：真机上宿主真实调用方帧（`dsh-api-session-controller` /
 * `WebController` 等）一旦被过滤掉，白名单就永远不命中（实测 `.107`：只剩插件自己的
 * `timedOpen` 帧 → `SHELLDECODE-UNKNOWN-CALLER`）。
 *
 * @returns {string} 栈文本（失败为空串）。
 */
export function rawStackOf() {
  try {
    return new Error().stack ?? ''
  } catch (error) {
    noteSuppressed('RAW-STACK-CAPTURE', error)
    return ''
  }
}

/**
 * 把原始栈格式化成「人类可读的调用方链」：**只跳过插件自己的文件帧**与 node 内部帧，
 * 宿主包帧（`@deepseek-ai/dsh-*`）全部保留。
 *
 * @param {string} stack - {@link rawStackOf} 的结果。
 * @param {number} [limit] - 最多保留几帧。
 * @returns {string} 调用方链。
 */
export function formatCaller(stack, limit = 5) {
  if (typeof stack !== 'string' || stack === '') return ''
  const frames = []
  for (const line of stack.split('\n').slice(1)) {
    const text = line.trim()
    if (text.length === 0) continue
    if (text.includes('node:internal')) continue
    if (text.includes('session-firstpaint')) continue
    if (SELF_FRAME.test(text)) continue
    if (SELF_ROOT !== '' && (text.includes(SELF_ROOT) || text.includes(SELF_ROOT.replace(/%20/g, ' ')))) continue
    let frame = text.replace(/^at /, '')
    frame = frame.replace(APP_PREFIX, '')
    frame = frame.replace(APP_PREFIX_SHORT, '')
    frame = frame.replace(/file:\/\/\/[^)]*?\/node_modules\/@deepseek-ai\//, '')
    frame = frame.replace(/%20/g, ' ')
    frames.push(frame)
    if (frames.length >= limit) break
  }
  return frames.join(' <- ')
}

export function callerOf() {
  try {
    const stack = new Error().stack
    if (typeof stack !== 'string') return ''
    const frames = []
    for (const line of stack.split('\n').slice(1)) {
      const text = line.trim()
      if (text.length === 0) continue
      if (text.includes('dsh-session-firstpaint')) continue
      if (text.includes('node:internal')) continue
      if (text.includes('cordis/lib/index.js')) continue
      let frame = text.replace(/^at /, '')
      frame = frame.replace(APP_PREFIX, '')
      frame = frame.replace(APP_PREFIX_SHORT, '')
      frame = frame.replace(/file:\/\/\/[^)]*?\/node_modules\/@deepseek-ai\//, '')
      frame = frame.replace(/%20/g, ' ')
      frames.push(frame)
      if (frames.length >= 8) break
    }
    return frames.join(' <- ')
  } catch (error) {
    noteSuppressed('CALLER-FORMAT', error)
    return ''
  }
}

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
 * 取一个可读的类型名，用于诊断输出。
 * @param {unknown} value - 任意值。
 * @returns {string} 类型名。
 */
function typeName(value) {
  if (value === null || value === undefined) return String(value)
  try {
    return Object.getPrototypeOf(value)?.constructor?.name ?? typeof value
  } catch (error) {
    noteSuppressed('TYPE-NAME', error)
    return typeof value
  }
}

/**
 * 摘掉上一轮留下的还原函数（HMR 重载时旧 fiber 的 cleanup 可能永远不跑）。
 * @param {object | undefined} proto - 目标原型。
 */
function clearPrevious(proto) {
  const previous = proto?.[PATCHED]
  if (typeof previous !== 'function') return
  try {
    previous()
  } catch (error) {
    noteSuppressed('PATCH-DETACH', error)
    // 旧补丁摘除失败不阻止新补丁安装。
  }
}

/**
 * 沿 firstpaint 统一语义键解包到**真正的宿主函数**（issue #18/#19）。
 *
 * 旧 stop 在 `open` 被更外层包住时会按身份跳过；外层之后恢复回来的是上一实例/
 * 别的 firstpaint 模块的包装（其 PATCHED 已删）。新版安装若直接把它当 `original`，
 * 全部 stop 后会产生无人能摘的陈旧层。这里优先沿跨模块 `SEMANTIC_ORIGINAL` 迭代，
 * 兼容本模块 `PROFILE_ORIGINAL`；没有这两个 key 的第三方包装不动；循环/异常保护。
 * @param {Function | undefined} fn - 当前方法值。
 * @returns {Function | undefined} 剥到宿主后的方法值。
 */
function unwrapProfileOriginal(fn) {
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
        : (typeof current[PROFILE_ORIGINAL] === 'function'
          ? current[PROFILE_ORIGINAL]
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
 * 正式安装顺序 memo→slim→profile 时，profile 捕获到的 open/require/deep 是仍活跃的
 * 下层包装，必须调用它才能保住 memo D1/预算与 slim 链；只有带 stopped 元数据的
 * 层才继续向下剥。无元数据的第三方包装视为活跃、不剥。
 * @param {Function | undefined} fn - 安装瞬间/还原瞬间的当前方法值。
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
export function liveProfileTarget(fn) {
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
        : (typeof current[PROFILE_ORIGINAL] === 'function'
          ? current[PROFILE_ORIGINAL]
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
    throw error //#FSP:07526
  }
  return current
}

/**
 * 定义一个不可枚举的方法。
 * @param {object} proto - 目标原型。
 * @param {string} name - 方法名。
 * @param {Function} value - 新实现。
 */
function define(proto, name, value) {
  Object.defineProperty(proto, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  })
}

// ==================== 壳缓存记账（只记账，不改解码结果） ====================
//
// 判据（本轮硬规则）：只有「拿不出真身 / 会产出坏数据」才抛；纯记账 / 可观测性缺失
// **不许**用崩溃解决，也**不许**静默。一个原因码 = 一个原因，文案与计数同源。
//
// 计数落在 `globalThis` 聚合表上（与本文件 `PEAK_STATE_KEY` 同一模式：热重载后
// 仍指向同一对象）。**profile.js 内没有周期性汇总出口**，所以每条原因行自带
// `count=N`；`profileShellCacheAccounting()` 供上层（或离线探针）读取快照，
// 真正的汇总行要由 `index.js` 侧输出 —— 本轮不改那个文件，属**未接**。

const SHELL_CACHE_ACCT_KEY = Symbol.for('dsh.sessionFirstpaint.shellCacheAccounting')

/** 取（必要时建）壳缓存记账表；空表表示「从未出现过缺失原因」。 */
function shellCacheAccountingTable() {
  const existing = globalThis[SHELL_CACHE_ACCT_KEY]
  if (existing !== undefined && existing !== null && typeof existing === 'object') return existing
  const table = {}
  globalThis[SHELL_CACHE_ACCT_KEY] = table
  return table
}

/**
 * 记一次「壳缓存可观测性缺失」：累加计数 + 打一行带原因码的文案。
 *
 * 文案格式（本轮硬规则）：`[<SHIFT>] <原因码> <细节> at=lib/profile.js:<函数名> count=N`。
 * `[<SHIFT>]` 是**全仓统一占位**（工具只认这一种），照字面写。
 *
 * @param {{ code: string, where: string, detail: string, diag: (line: string) => void }} info - 记账参数。
 * @returns {number} 该原因码的累计次数。
 */
export function noteShellCacheGap({ code, where, detail, diag }) {
  const table = shellCacheAccountingTable()
  if (!Object.prototype.hasOwnProperty.call(table, code)) table[code] = 0
  table[code] += 1
  const count = table[code]
  diag(`[F07E13]  ${code} ${detail} at=lib/profile.js:${where} count=${count}`) //#FSP:07E13
  return count
}

/**
 * 当前壳缓存记账快照（给离线探针 / 上层汇总读；本轮未接汇总行，见上方说明）。
 *
 * @returns {Record<string, number>} 原因码 → 累计次数（只含出现过的原因码）。
 */
export function profileShellCacheAccounting() {
  return { ...shellCacheAccountingTable() }
}

// ==================== 壳缓存命中/重建聚合（D-R4 #2） ====================
//
// ## 问题
//
// 每次重建只打一行 `SHELLCACHE-REBUILD reason=…`，**没有聚合**：于是「缓存永远建不起来」
// 只表现为「打开很慢」，日志里散着 N 行谁也没法一眼看出。本段把 hit/miss/rebuild 原因/
// written/skip 原因累加到模块级单例，并每 60s 与进程退出前各打**一行**累计值。
//
// ## 口径（一个字段一个含义，不做隐式兜底）
//
// - `hit` / `miss`：**一次 open 的结论**。`cache.hit === true` 计 hit；其余一律计 miss
//   （含 `eligible === false` / 写侧 `skipReason` / `deferred` 异步写 —— 它们的结论都是
//   「本次没命中」）。`stats` 或 `stats.cache` 缺失的**未知结论不计**（那是记账缺失，
//   由 `FSP-PROFILE-*` 独立计数，不能混进 hit/miss）。
// - `rebuildByReason`：`cache.rebuildReason` 逐原因累计，**含 `missing`**
//   （首次打开/缓存未建正是「永远建不起来」最常见的形态；原因行按既有契约不打 `missing`，
//   聚合里必须看得见，否则 hit=0 miss=N 而 reasonTop=none 仍然看不出病因）。
// - `skipByReason`：写侧 `skipReason` **与** `eligible=false` 的 `ineligibleReason` 都归这里
//   （两者都是「本可以缓存但这回没有」的明确原因）。
// - `written`：本次 open 的缓存**已落盘**（同步路径）。`deferred`（vendor 的异步缓存写，
//   真机常态）此刻还没落盘、结果在 `setImmediate` 之后才回填，故**不计** written —— 否则
//   会出现 `written=0` 被误读成「从没写过缓存」。deferred 单独计数并进汇总行（内部字段，
//   不进 {@link shellCacheStatsOf} 快照，保持快照结构稳定）。
//
// 计数落在 `globalThis`（与本文件其它记账表同一模式：热重载后仍指向同一对象）。

const SHELL_CACHE_STATS_KEY = Symbol.for('dsh.sessionFirstpaint.shellCacheStats')

/** 汇总行周期。 */
const SHELL_CACHE_STATS_INTERVAL_MS = 60_000

/**
 * 取（必要时建）壳缓存统计单例。
 *
 * **导出仅为测试缝**（单例本身不在公共 API 里）：非公共 API，调用方改它等同于改计数。
 *
 * @returns {{
 *   hit: number, miss: number, rebuildByReason: Record<string, number>, written: number,
 *   skipByReason: Record<string, number>,
 *   deferred: number, diag: ((line: string) => void) | undefined, timer: unknown, exitHooked: boolean,
 *   owner: object | undefined, timerFloorMs: number | undefined, armRevision: number, armed: boolean,
 * }} 统计单例（`deferred`/`diag`/`timer`/`exitHooked`/`owner`/`timerFloorMs`/`armRevision`/`armed`
 * 是实现细节，不进 {@link shellCacheStatsOf} 快照）。
 */
export function shellCacheStatsTable() {
  const existing = globalThis[SHELL_CACHE_STATS_KEY]
  if (existing !== undefined && existing !== null && typeof existing === 'object'
    && existing.rebuildByReason !== null && typeof existing.rebuildByReason === 'object'
    && existing.skipByReason !== null && typeof existing.skipByReason === 'object') return existing
  const table = {
    hit: 0,
    miss: 0,
    rebuildByReason: Object.create(null),
    written: 0,
    skipByReason: Object.create(null),
    deferred: 0,
    diag: undefined,
    timer: undefined,
    exitHooked: false,
    /**
     * 汇总装配的所有者（issue O-04）。
     *
     * 早先 timer / exit 钩子**只装不收**：它们挂在 globalThis 单例上，
     * `installProfile` 的 restore 不碰它们，且每次 arm 都把 `diag` 改绑到
     * **当前** fiber 的闭包 —— 于是 HMR 之后，一个没有 owner 的 60 s 定时器
     * 和一个 `process.once('exit')` 钩子把最新（或已卸载）那一代的 diag 一直钉在进程里。
     * 现在装配时登记 owner（含该 owner 的冷却下限）与版本号，由 `disarmShellCacheStats`
     * 按 owner 身份撤销：迟到的旧 fiber 撤不掉新 fiber 的装配。
     */
    owner: undefined,
    timerFloorMs: undefined,
    armRevision: 0,
    armed: false,
    exitListener: undefined,
  }
  globalThis[SHELL_CACHE_STATS_KEY] = table
  return table
}

/** 模块级单例（`globalThis` 镜像；热重载不丢账）。 */
const shellCacheStats = shellCacheStatsTable()

/**
 * 壳缓存汇总装配的所有者句柄（issue O-04）。
 *
 * 由 `installProfile` 的 restore 句柄担当：只有它能把汇总定时器 / `exit` 钩子
 * 从 globalThis 单例上摘下来。单例本身仍跨 HMR 复用（计数不丢），但**装配**不再
 * 无人看守。
 */
let shellCacheStatsOwner

/**
 * 累加一个原因桶；**空/非字符串原因不计数**（绝不把「没给」印成 `×1`）。
 *
 * @param {Record<string, number>} bucket - 原因桶（`Object.create(null)`）。
 * @param {unknown} reason - 原因字符串。
 * @returns {void}
 */
function bumpShellCacheReason(bucket, reason) {
  if (typeof reason !== 'string' || reason === '') return
  bucket[reason] = (bucket[reason] ?? 0) + 1
}

/**
 * 原因桶 → `a×N,b×M` 文本（次数降序；同次数按字母序，保证同一组数据每次输出稳定）。
 *
 * @param {Record<string, number>} bucket - 原因桶。
 * @param {number} [limit] - 最多几个原因。
 * @returns {string} 形如 `fingerprint×12,missing×3`；空桶返回 `''`。
 */
function shellCacheReasonTop(bucket, limit = 3) {
  return Object.entries(bucket)
    .sort((left, right) => (right[1] - left[1]) || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .slice(0, limit)
    .map(([reason, count]) => `${reason}×${count}`)
    .join(',')
}

/**
 * 打一行**累计**聚合。从未结算过任何一次 open 时**不打**（不打开会话的进程不许刷噪音）。
 *
 * @param {((line: string) => void) | undefined} diag - 输出通道（缺省用最近一次的）。
 * @returns {void}
 */
function emitShellCacheStats(diag) {
  const write = typeof diag === 'function' ? diag : shellCacheStats.diag
  if (typeof write !== 'function') return
  const rebuild = Object.values(shellCacheStats.rebuildByReason).reduce((sum, n) => sum + n, 0)
  const skipped = Object.values(shellCacheStats.skipByReason).reduce((sum, n) => sum + n, 0)
  if (shellCacheStats.hit + shellCacheStats.miss + shellCacheStats.written + rebuild + skipped === 0) return
  const reasonTop = shellCacheReasonTop(shellCacheStats.rebuildByReason) || 'none'
  const skipTop = shellCacheReasonTop(shellCacheStats.skipByReason)
  write(`SHELLCACHE-STATS hit=${shellCacheStats.hit} miss=${shellCacheStats.miss}`
    + ` rebuild=${rebuild} written=${shellCacheStats.written} deferred=${shellCacheStats.deferred}`
    + ` reasonTop=${reasonTop}`
    + (skipTop === '' ? '' : ` skipTop=${skipTop}`))
}

/**
 * 装配「60s 汇总 + 退出前汇总」。
 *
 * ## 所有权（issue O-04）
 *
 * 装配**有 owner**：调用方传入一个 `owner` 句柄（`installProfile` 用自己的 restore 句柄），
 * 装配时登记 `owner` + 冷却下限。释放时调用 {@link disarmShellCacheStats}(owner)，
 * 只有「当前装配仍是我的」才真的撤：迟到的旧 fiber 不会把新 fiber 刚装上的定时器拆掉，
 * 新 fiber 也不会让旧的幽灵定时器继续拿着它那一代的 diag 闭包。
 *
 * 定时器 `unref()`：不拖住进程退出；`exit` 钩子里仍会再打一行（进程退出前的最后一次）。
 * `exit` 钩子登记在 `shellCacheStats.exitListener`，撤销时 `removeListener`。
 *
 * @param {((line: string) => void) | undefined} diag - 输出通道。
 * @param {object | undefined} [owner] - 装配所有者（restore 句柄）。
 * @param {number | undefined} [floorMs] - 本 owner 的汇总周期下限（分钟级）。
 * @returns {void}
 */
function armShellCacheStats(diag, owner, floorMs) {
  if (typeof diag === 'function') shellCacheStats.diag = diag
  if (owner !== undefined) {
    shellCacheStats.owner = owner
    shellCacheStats.timerFloorMs = typeof floorMs === 'number' && Number.isFinite(floorMs) && floorMs >= 0
      ? floorMs
      : (SHELL_CACHE_STATS_INTERVAL_MS * 5)
    shellCacheStats.armRevision += 1
    shellCacheStats.armed = true
  }
  if (shellCacheStats.timer === undefined && typeof setInterval === 'function') {
    const interval = shellCacheStats.armed === true ? shellCacheStats.timerFloorMs : SHELL_CACHE_STATS_INTERVAL_MS
    const timer = setInterval(() => emitShellCacheStats(shellCacheStats.diag), interval)
    if (typeof timer.unref === 'function') timer.unref()
    shellCacheStats.timer = timer
  }
  if (shellCacheStats.exitHooked !== true && typeof process.once === 'function') {
    shellCacheStats.exitHooked = true
    const listener = () => emitShellCacheStats(shellCacheStats.diag)
    shellCacheStats.exitListener = listener
    process.once('exit', listener)
  }
}

/**
 * 撤销「60s 汇总 + 退出前汇总」的装配（issue O-04）。
 *
 * 只撤**自己那一代**：按 owner 身份比对，宿主 HMR 的 cleanup 顺序不保证时，
 * 旧 fiber 的撤销不会误删新 fiber 的装配。
 *
 * @param {object | undefined} owner - 必须是 `armShellCacheStats` 收到的同一个句柄。
 * @returns {boolean} 是否真的撤销了（false = 已被别的 owner 接管，未动）。
 */
export function disarmShellCacheStats(owner) {
  if (owner === undefined || shellCacheStats.owner !== owner) return false
  if (shellCacheStats.timer !== undefined) {
    try { clearInterval(shellCacheStats.timer) } catch { /* 定时器已结束：不是失败 */ }
    shellCacheStats.timer = undefined
  }
  if (shellCacheStats.exitHooked === true && typeof process.removeListener === 'function') {
    const listener = shellCacheStats.exitListener
    if (typeof listener === 'function') process.removeListener('exit', listener)
    shellCacheStats.exitListener = undefined
    shellCacheStats.exitHooked = false
  }
  shellCacheStats.owner = undefined
  shellCacheStats.armed = false
  shellCacheStats.diag = undefined
  return true
}

/**
 * 壳缓存聚合快照（探针用）。
 *
 * **测试缝 · 非公共 API**（与 `profileShellCacheAccounting` 同为观测出口）：返回的是
 * **结构副本**，调用方改它不影响累计。
 *
 * **导出仅为测试缝**（单例本身不在公共 API 里）：非公共 API，调用方改它等同于改计数。
 *
 * @returns {{
 *   hit: number, miss: number, rebuildByReason: Record<string, number>, written: number,
 *   skipByReason: Record<string, number>,
 * }} 累计快照。
 */
export function shellCacheStatsOf() {
  return {
    hit: shellCacheStats.hit,
    miss: shellCacheStats.miss,
    rebuildByReason: { ...shellCacheStats.rebuildByReason },
    written: shellCacheStats.written,
    skipByReason: { ...shellCacheStats.skipByReason },
  }
}

/**
 * 字节 → MB 文本；**缺值打 `?`**，绝不把「没给」印成 `0.0`（原 `?? 0` 已删）。
 *
 * @param {unknown} value - 字节数（未知时可能不是数字）。
 * @param {number} [digits] - 小数位。
 * @returns {string} 形如 `75.9` 或 `?`。
 */
export function mbText(value, digits = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? (value / 1048576).toFixed(digits) : '?'
}

/**
 * 布尔三态文本；**缺值打 `?`**，绝不把「不知道」印成确定的 `false`。
 *
 * 与 {@link mbText} 同一病根：`st?.foldOk === true` 在 `stats` 缺失时会印 `false`，
 * 那是把缺失伪装成一个结论。真 `false` 仍必须是 `false`。
 *
 * **测试缝 · 非公共 API**：导出只为离线探针能逐值验证三态（`true`/`false`/`?`）；
 * 生产链路只在 `SHELLDECODE-ON` 日志行内部使用。外部模块不得引用。
 *
 * @param {unknown} value - 布尔值（未知时可能不是布尔）。
 * @returns {string} `true` / `false` / `?`。
 */
export function boolText(value) {
  return typeof value === 'boolean' ? String(value) : '?'
}

/**
 * 解码器返回值是否为**可用壳形状**：`shell` 必须是数组、`header` 必须是普通对象。
 *
 * ## 契约（本轮修正）
 *
 * - `undefined` / `null` / `shell` 不是数组 → **不是壳**（"没返回壳"，交给 no-shell 修复）；
 * - `shell` 是数组但 `header` 缺失 / `null` / 数组 / 非对象 → 解码器**违反契约**，
 *   **显式抛** {@link ProfileShellError}（`reason: 'shell-header-missing'`）。
 *   早先这里只校验 `Array.isArray(value.shell)`，于是 `header: undefined` 会被当成
 *   "可用壳"收下，一路把 `undefined` header 传进宿主。
 *
 * **测试缝 · 非公共 API**：导出只为离线探针能逐形状验证（含 header 缺失抛错）；
 * 生产链路只在 `decodeShellWithRepair` 内部使用。外部模块不得引用。
 *
 * @param {unknown} value - 解码器返回值。
 * @param {{ id?: string, via?: string }} [context] - 抛出时附带的会话上下文。
 * @returns {boolean} 可用壳返回 true；不是壳返回 false。
 * @throws {ProfileShellError} `shell` 是数组但 `header` 不是普通对象。
 */
export function isShellShape(value, context = {}) {
  if (value === undefined || value === null) return false
  if (!Array.isArray(value.shell)) return false
  const header = value.header
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new ProfileShellError('decodeShellWithRepair:shell-shape', { //#FSP:0B436
      id: context.id,
      via: context.via,
      reason: 'shell-header-missing',
      detail: `decoder returned shell[] without a plain-object header（header=${
        header === null ? 'null' : Array.isArray(header) ? 'array' : typeof header
      }）`,
    })
  }
  return true
}

/**
 * 没有磁盘工件时的**正确结果**（根因②）：pending 会话 = header + 空事件集。
 *
 * 「刚创建、还没落盘」的 pending 会话在 open/read 路径上是**正常**输入：
 * 宿主 `stat(id)` 对它返回 `{ header, revision }`，对应的正确壳 = pending header +
 * 空事件集（宿主 open 对空 log 也是这个语义）。只有 stat 也给不出 header 时，
 * id 才是真的不存在 —— 那才是**非法输入**，这时才抛。
 *
 * ## 契约（本轮修正）
 *
 * 返回对象**必须**带 `eventState`：`openShell` 的 `read()` 直接读
 * `artifact.eventState`（见 `eventState: artifact.eventState`），早先这里漏字段 →
 * `read()` 读出 `undefined`（JSDoc 声称有、实现没有）。现在按同一份常量补上
 * {@link EVENT_STATE_SHARED_FROZEN}（pending 事件集是冻结空数组，语义就是 shared-frozen）。
 *
 * **测试缝 · 非公共 API**：导出只为离线探针验证返回值字段；生产链路只经
 * `decodeShellArtifactImpl` 的 findLog-miss 分支调用。外部模块不得引用。
 *
 * @param {object} host - 宿主 persistence。
 * @param {string} id - 会话 id。
 * @param {object | undefined} options - 调用参数（用 signal）。
 * @param {string} via - 日志归属。
 * @param {(line: string) => void} diag - 诊断输出。
 * @returns {Promise<{header: object, events: readonly object[], inherited: number, stats: {pending: true}, eventState: string}>} 完整 artifact。
 * @throws {ProfileShellError} 宿主没有 `stat` / stat 抛错 / stat 无 header（id 不存在）。
 */
export async function pendingArtifactOf(host, id, options, via, diag) {
  if (typeof host?.stat !== 'function') {
    throw new ProfileShellError('decodeShellArtifactImpl:findLog', { //#FSP:0BC73
      id,
      via,
      reason: 'no-log-file',
      detail: 'findLog 无工件，宿主也没有 stat 可判 pending',
    })
  }
  let snapshot
  try {
    snapshot = await host.stat(id, options?.signal)
  } catch (error) {
    throw shellFail('decodeShellArtifactImpl:stat', { id, via, reason: 'stat-error' }, error) //#FSP:0BDAA
  }
  if (snapshot === undefined || snapshot === null || snapshot.header === undefined) {
    // 磁盘上没有、内存里也没有 → id 不存在（**非法输入**）。
    throw new ProfileShellError('decodeShellArtifactImpl:findLog', { //#FSP:0BEC5
      id,
      via,
      reason: 'session-not-found',
      detail: 'findLog 无工件、stat 无 header（该 id 不存在）',
    })
  }
  diag(`SHELLDECODE-PENDING id=${String(id)} via=${via} events=0`) //#FSP:0BFA3
  return {
    header: snapshot.header,
    events: Object.freeze([]),
    inherited: 0,
    stats: { pending: true },
    eventState: EVENT_STATE_SHARED_FROZEN,
  }
}

/**
 * 壳缓存结果上报（命中 / 重建 / 跳过 / 未写 / 无记账）。
 *
 * 四种「可观测性缺失」各有**独立原因码**，一律「显式文案 + 计数」，不抛错、
 * 不改变解码结果（判据：这些都不产出错误数据，崩溃不是修复）：
 *
 * | 原因码 | 含义 |
 * |---|---|
 * | `FSP-PROFILE-STATS-MISSING` | 解码器没给 `stats` |
 * | `FSP-PROFILE-CACHE-STATS-MISSING` | `stats` 里没有 `cache` |
 * | `FSP-PROFILE-CACHE-INELIGIBLE-REASON-MISSING` | `cache.eligible === false` 但没给 `ineligibleReason`（**禁止猜 `small`**） |
 * | `FSP-PROFILE-CACHE-OUTCOME-UNREPORTED` | 未命中、未写入，且没有 `skipReason` |
 *
 * @param {{ st: object | undefined, id: string, via: string, diag: (line: string) => void }} info - 上报参数。
 * @returns {void}
 */
export function reportShellCacheOutcome({ st, id, via, diag }) {
  const where = 'decodeShellArtifactImpl'
  if (st === undefined) {
    noteShellCacheGap({
      code: 'FSP-PROFILE-STATS-MISSING',
      where,
      detail: `decoder returned no stats（SHELLDECODE-ON 的数值字段改打 ?）id=${String(id)} via=${via}`,
      diag,
    })
    return
  }
  const cache = st.cache
  if (cache === undefined) {
    noteShellCacheGap({
      code: 'FSP-PROFILE-CACHE-STATS-MISSING',
      where,
      detail: `stats.cache absent（本次 open 没有任何缓存结论）id=${String(id)} via=${via}`,
      diag,
    })
    return
  }
  // 聚合出口（D-R4 #2）：先把统计单例/汇总定时器装好，再按下面各分支归位。
  // O-04：装配归属到本次 install 的 restore 句柄；installProfile 的 restore 里撤销。
  armShellCacheStats(diag, shellCacheStatsOwner, SHELL_CACHE_STATS_INTERVAL_MS * 5)
  // 重建原因**先**打（含 frame-mismatch 这种「先命中后发现帧表不符」的路径），
  // 否则会被后面的 SKIP/命中分支盖住。累计**含 `missing`**（见上方口径说明）。
  bumpShellCacheReason(shellCacheStats.rebuildByReason, cache.rebuildReason)
  if (cache.rebuildReason !== undefined && cache.rebuildReason !== 'missing') {
    diag(`SHELLCACHE-REBUILD reason=${cache.rebuildReason} id=${String(id)} via=${via}` //#FSP:0C8F9
      + (cache.frameCountCache !== undefined ? ` framesCache=${cache.frameCountCache} framesLive=${cache.frameCountLive}` : ''))
  }
  if (cache.hit === true) {
    shellCacheStats.hit += 1
    diag( //#FSP:0CA1C
      `SHELLCACHE-HIT id=${String(id)} bytes=${cache.cacheBytes ?? '?'}`
      + ` read=${cache.readMs ?? '?'}ms inflate=${cache.inflateMs ?? '?'}ms offsets=${cache.offsetsMs ?? '?'}ms`
      + ` refill=${st.refillMs ?? '?'}ms total=${cache.hitMs ?? '?'}ms via=${via}`,
    )
    return
  }
  // 走到这里 = 本次 open **没命中**（eligible=false / skip / deferred / written / 漏报都算）。
  shellCacheStats.miss += 1
  if (cache.eligible === false && cache.rebuildReason === undefined) {
    // `eligible === false` 的成因至少有三类（文件小于阈值 / useCache=false / 上游
    // 容量闸门），**任何一类都不许由本文件猜**。旧代码在这里把「文件太小」当默认
    // 原因印出去（`reason=<猜值>`），那是把「不知道」写成「文件太小」—— 比不写更坏；
    // 该字面量已删除，改由上游必填 `ineligibleReason` 表达，缺失则用独立原因码记账。
    const reason = typeof cache.ineligibleReason === 'string' && cache.ineligibleReason !== ''
      ? cache.ineligibleReason
      : undefined
    if (reason === undefined) {
      noteShellCacheGap({
        code: 'FSP-PROFILE-CACHE-INELIGIBLE-REASON-MISSING',
        where,
        detail: `cache.eligible=false 但上游没给 ineligibleReason（fileSize=${cache.fileSize ?? '?'}）id=${String(id)} via=${via}`,
        diag,
      })
      return
    }
    bumpShellCacheReason(shellCacheStats.skipByReason, reason)
    diag(`SHELLCACHE-SKIP reason=${reason} size=${cache.fileSize ?? '?'} id=${String(id)} via=${via}`) //#FSP:0CFF9
    return
  }
  if (cache.skipReason !== undefined) {
    bumpShellCacheReason(shellCacheStats.skipByReason, cache.skipReason)
    diag(`SHELLCACHE-SKIP reason=${cache.skipReason} id=${String(id)}${cache.skipError ? ` detail=${cache.skipError}` : ''} via=${via}`) //#FSP:0D0ED
  }
  if (cache.deferred === true) {
    shellCacheStats.deferred += 1
    // ## 优化 ①：缓存压缩+落盘已**异步化**（vendor `scheduleShellCacheWrite`）
    //
    // 此刻首屏已返回、缓存还没落盘：`written`/`skipReason` 都还没定，所以既不报
    // WRITE 也**不落**下面的 `FSP-PROFILE-CACHE-OUTCOME-UNREPORTED`（那不是漏报）。
    // 最终结果由 vendor 的唯一码 `SHELLCACHE-DEFERRED-OK|-OVERSIZE|-FAILED` 记账。
    diag(`SHELLCACHE-DEFERRED id=${String(id)} size=${cache.fileSize ?? '?'} via=${via}`) //#FSP:0D35F
    return
  }
  if (cache.written === true) {
    // ## 口径说明（真机曾把这一行读成「矛盾」）
    //
    // `writeMs` = **压缩之后的落盘**（packShellCache + writeFile，见 vendor:5444-5467）；
    // `compressMs` = 落盘**之前**的 `compressShellJson`（vendor:5432-5440）。
    // 两者是**串行的两个阶段**，`ms=7 compress=523ms` 表示「压缩 523ms + 落盘 7ms」，
    // 不是同一段计时的两个值。这里把字段名写全并补 `totalMs`，避免再被读成矛盾。
    const writeMs = cache.writeMs ?? 0
    const compressMs = cache.compressMs ?? 0
    shellCacheStats.written += 1
    diag( //#FSP:0D650
      `SHELLCACHE-WRITE bytes=${cache.cacheBytes ?? '?'} writeMs=${cache.writeMs ?? '?'}`
      + ` compressMs=${cache.compressMs ?? '?'} totalMs=${writeMs + compressMs} via=${via}`,
    )
  }
  // 终止校验：未命中、未写入、也没有 skipReason ⇒ 上游漏报，必须出声（不再整块静默）。
  if (cache.skipReason === undefined && cache.written !== true) {
    noteShellCacheGap({
      code: 'FSP-PROFILE-CACHE-OUTCOME-UNREPORTED',
      where,
      detail: `hit=false written=false skipReason=none rebuildReason=${cache.rebuildReason ?? 'none'} id=${String(id)} via=${via}`,
      diag,
    })
  }
}

// ==================== 壳 seed 溯源账本（`shellProvenanceFp`） ====================
//
// 账本是**跨模块共享**的一张 Map：`Symbol.for('dsh.sessionFirstpaint.shellProvenanceFp')`。
//   - 读方：`lib/windowed-log.js` 的 `seedFingerprintOf`(8 点) + `sourceOfSeed`
//   - 写方：本文件 + `lib/vendor/persistence-jsonl.js` 的 `shellSeedFingerprint`(8 点)
// **格式只有一个**：`<事件条数>|<8 点采样 seq:type 逗号串>`，**不取 `time`**
//（壳事件的 time 可能被统一成 0，取它会让同一份壳算出不同指纹）。三份实现必须逐字一致；
// 本文件这份逐字照抄读方，改任何一方都必须三处同步。
//
// 早先本文件另写过一套「3 点 + 含 time」的指纹：**没有任何一方按那个格式读**，
// 白占账本条目，把 64 条上限实际砍半成 32 次登记 → `sourceOfSeed` 静默 miss。

/** 账本 Map 的全局 key（与读方同 key）。 */
const PROVENANCE_FP_KEY = Symbol.for('dsh.sessionFirstpaint.shellProvenanceFp')

/**
 * 取（必要时建）账本表；非 Map 的残留值一律换成新 Map。
 *
 * @returns {Map<string, string>} 指纹 → 源会话 id。
 */
function provenanceFpTable() {
  let table = globalThis[PROVENANCE_FP_KEY]
  if (!(table instanceof Map)) {
    table = new Map()
    globalThis[PROVENANCE_FP_KEY] = table
  }
  return table
}

/**
 * 壳 seed 指纹（**唯一格式**，与读方逐字一致）。
 *
 * **测试缝 · 非公共 API**：导出只为离线探针/诊断能直接比对「本文件算的」与「读方算的」；
 * 生产链路只经 {@link registerShellProvenanceFingerprint} 调用它。外部模块不得引用。
 *
 * @param {unknown} events - 壳事件数组（可能已被 `slice` / 克隆）。
 * @returns {string} 指纹；空输入返回空串。
 */
export function shellSeedFingerprintOf(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  const n = events.length
  const at = n <= 8
    ? Array.from({ length: n }, (_, i) => i)
    : [...new Set([0, 1, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 3, n - 2, n - 1])].sort((a, b) => a - b)
  const parts = []
  for (const i of at) {
    const e = events[i]
    parts.push(`${e?.seq ?? 'x'}:${e?.type ?? 'x'}`)
  }
  // ## 内容哈希（与 vendor 写侧、windowed-log 读侧**逐字一致**）
  //
  // 旧格式只有「事件数 + 采样点 seq:type」→ fork 只继承前缀时两个会话会算出同一个键，
  // 账本互相覆盖 → 回补读错源会话。现在并入「首尾事件 JSON 各前 1KB」的 sha1[:16]。
  // 字段顺序/分隔符/截断必须与另外两份实现完全相同，否则写进去的键读侧查不到。
  const contentSig = (event) => {
    try { return JSON.stringify(event).slice(0, 1024) } catch { return '' }
  }
  const digest = createHash('sha1')
    .update(contentSig(events[0]))
    .update('\u0000')
    .update(contentSig(events[n - 1]))
    .digest('hex')
    .slice(0, 16)
  return `${n}|${digest}|${parts.join(',')}`
}

/**
 * 上限：**单位 = 登记次数**（不是账本条目数，也不是事件条数）。
 *
 * 取值 **64 次登记** = 64 条可读条目（一次登记只写 1 条）。账本里还有 vendor 写的条目，
 * 按「条目数」淘汰会把别人的条目挤掉；所以淘汰只数**本模块的登记次数**、只摘**本模块的键**。
 * 唯一口径就是这里：64 次登记。不要再回到「32 条 / 64 条」那种歧义讨论。
 */
const PROVENANCE_FP_MAX_REGISTRATIONS = 64

/** 本模块登记过的键（FIFO；同一 key 重复登记不重复占位，避免自我淘汰）。 */
const provenanceRegistrations = []

/**
 * 登记「壳 seed 指纹 → 源会话 id」（本文件**唯一**写方入口）。
 *
 * **测试缝 · 非公共 API**：生产调用点在 `decodeShellArtifact` 内部，导出只为离线探针
 * 能验证「写进去的条目读方算得出同一个 key」「上限按登记次数生效」。外部模块不得引用。
 *
 * @param {unknown} events - 壳 seed 事件数组。
 * @param {string} sourceId - 源会话 id。
 * @param {(line: string) => void} diag - 诊断输出。
 * @returns {boolean} 是否写入账本。
 */
export function registerShellProvenanceFingerprint(events, sourceId, diag) {
  if (typeof sourceId !== 'string' || sourceId === '') return false
  const key = shellSeedFingerprintOf(events)
  if (key === '') return false
  const table = provenanceFpTable()
  table.set(key, sourceId)
  const seenAt = provenanceRegistrations.indexOf(key)
  if (seenAt >= 0) provenanceRegistrations.splice(seenAt, 1)
  provenanceRegistrations.push(key)
  // 按**登记次数**淘汰：只摘本模块自己登记的键，不动 vendor 写的条目。
  while (provenanceRegistrations.length > PROVENANCE_FP_MAX_REGISTRATIONS) {
    const oldest = provenanceRegistrations.shift()
    table.delete(oldest)
  }
  diag(`PROVENANCE-REG key=${key.slice(0, 48)} source=${sourceId} by=fingerprint n=${provenanceRegistrations.length}`) //#FSP:0EC35
  return true
}

/**
 * 安装冷读分段计时。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence` 服务实例。
 * @param {(line: string) => void} options.diag - 诊断行输出（内存缓冲，不阻塞）。
 * @param {number | undefined} options.thresholdMs - 超过多少毫秒才记录。
 * @param {Function | undefined} options.shellDecode - 壳解码器（`(file, {sourceId, signal}) => Promise`）。
 * @param {string | undefined} options.shellSkipReason - 安装期「壳能力不可用」的原因。
 * @param {boolean | undefined} options.lazyPayload - 惰性载荷模式（默认关闭）：
 *   事件与 `data` **不冻结**、可装 `enumerable: true` 的 getter，`eventState` 用
 *   {@link EVENT_STATE_EXTENSIBLE}（`detached`）；events 数组带
 *   {@link SHELL_LAZY_PAYLOAD} 标记，供 `lazy-sidecar` 在 prepare 之后装 getter。
 * @returns {() => void} 还原函数。
 */
export function installProfile({ persistence, diag, thresholdMs, shellDecode, shellSkipReason, lazyPayload, loadDedupe }) {
  const openProto = prototypeWith(persistence, 'open')
  if (openProto === undefined) {
    diag(`PROFILE-SKIP open-not-found on ${typeName(persistence)}`) //#FSP:0F160
    return () => {}
  }

  clearPrevious(openProto)
  const storeProto = prototypeWith(persistence, 'requireStoredLog')
  clearPrevious(storeProto)
  const deepProto = prototypeWith(persistence, 'readStoredLog')
  clearPrevious(deepProto)

  // ============================================================
  // ## in-flight 去重接线（48.6 秒的根因修复）
  //
  // 真机定量：`48,633ms ÷ 5 次 = 9,727ms/次` 完整解码，同一会话 5 个并发调用方
  // （`MnemonLifecycle.skillActivity` / `live-tps-engine/session-sync`）。
  // 根因：`timedOpen` 的 `access === 'read'` 路径**没有 in-flight 去重**——
  // 去重器 `installLoadDedupe`（`lib/load-flight.js:201`）早就实现了，只是没接线。
  //
  // ## 语义边界（不许破坏所有权）
  //
  // 去重器把**同一个返回值**同时给 lead 与 join 方。`open('read')` 的返回值是**有状态
  // 句柄**（cursor / close），共享同一句柄会让一个调用方的 close 杀掉别人 → 所以这里
  // **只共享「壳 artifact 解码」**（`openShell` 里的 `decodeShellArtifact`，只读、冻结、
  // 幂等），随后每个调用方**各自**构造自己的句柄。完整 open 路径（deny/unknown/
  // 无去重器）不共享，计 `openDedupeBypassed`。
  //
  // 计数：`openDedupedLeads/Joins/Bypassed`，进 `PROFILE-OPEN` 行。
  //
  // 2026-12-12（issue #12）：`openDedupeBypassed` 拆成 `bypassedShell` / `bypassedFull`
  // 两个分量（见 `timedOpen` 里 `originalOpen` 之前那段）；旧口径保留为两者之和，
  // 老日志聚合脚本的 `bypassed=` 因此继续可读。
  // ============================================================
  const loadDedupeRunner = loadDedupe !== null && typeof loadDedupe === 'object' && typeof loadDedupe.run === 'function'
    ? loadDedupe
    : undefined
  if (loadDedupeRunner === undefined) {
    // 一次性码：没接线不许静默（真机将看不到任何去重收益，必须能从日志看出来）。
    diag(`SFP-LOAD-DEDUPE-MISSING provided=${typeof loadDedupe} note=open(read) 将不去重（每次各解一遍）`) //#FSP:0F9A2
  }
  let openDedupedLeads = 0
  let openDedupedJoins = 0
  let openDedupeBypassed = 0
  /** 生命周期闸门：restore 之后残留层（被外层包住、无法安全摘除）一律直通宿主实现。 */
  let stopped = false
  /** restore 时发现某方法已被更外层包装而跳过的层数（诊断/离线断言用）。 */
  let restoreSkippedOuter = 0
  /** 非壳完整 open 的次数（壳关时的默认路，或访问不是 read）。 */
  let openBypassedFull = 0
  /** 请求了壳、但壳路由没给壳（deny/unknown/full）的次数。 */
  let openBypassedShell = 0
  /**
   * `write` 访问的抓栈采样：壳关时 write 不需要走白名单判定，抓栈只为 `by=` 归因，
   * 所以不是每句都抓，而是**每第 8 个**（恰好一次计入计数器的 `open('write')`）抓一次。
   * 慢 open（≥threshold）在 finally 里会补抓，采样只影响**快** open 的 `by=`。
   * @returns 本次是否抓栈。
   */
  let openCallerTick = 0
  const openCallerSample = () => (openCallerTick += 1) % 8 === 1
  /** issue #13 4.1：**成功拿到**调用方栈的次数（captureStack 返回非空串）。 */
  let callerSampled = 0
  /** issue #13 4.1：**想抓但没抓到**（captureStack 抛错/返回空串）的次数。 */
  let callerSampleMiss = 0
  /** 当前正在解码的会话 id 集合（用于区分 lead / join 并计数）。 */
  const openDecodeInFlight = new Set()

  // ============================================================
  // ## 优化 ⑤（本文件能做的部分）：vendored 模块**预热**
  //
  // 旧行为：vendored 模块在**首次 open** 时才被 `index.js` 的 `shellDecodeForOpen`
  // 惰性 import —— ESM 编译/链接的 ~90ms 直接落在首屏关键路径上。
  // 现在 apply（= 安装 profile）时就在后台 `import()` 一次：Node 会缓存这个模块实例，
  // 首次 open 时只剩取缓存。
  //
  // **未完成的一半（如实上报）**：`loadVendored(hostRoot)`（宿主依赖解析 + 10 个
  // `@deepseek-ai/*` 模块 import）需要 `SHELL_HOST_ROOT`，它由 `index.js` 计算并封装在
  // `shellDecode` 闭包里，本文件拿不到 → 那半段仍需在 `index.js` 的 `apply()` 里预热。
  // 预热失败不影响主流程，打唯一码 `SHELLDECODE-WARM-FAILED`。
  // ============================================================
  void (async () => {
    try {
      await import('./vendor/persistence-jsonl.js')
      diag('SHELLDECODE-WARM ok=module') //#FSP:103D5
    } catch (error) {
      diag(`SHELLDECODE-WARM-FAILED phase=module msg=${String(error?.message ?? error).slice(0, 160)}`) //#FSP:10421
    }
  })()

  // 模块级上报出口绑定到本次安装的 diag（noteSuppressed / emitSuppressedStats 用）。
  suppressedDiagSink = diag
  const threshold = typeof thresholdMs === 'number' && thresholdMs > 0
    ? thresholdMs
    : DEFAULT_THRESHOLD_MS

  /**
   * 惰性载荷模式的**安装期默认值**（默认关，保持既有行为）。
   *
   * 关闭时行为与改造前逐字节相同：事件与 `data` 深冻结、`eventState: 'shared-frozen'`。
   * 打开时见 {@link decodeShellArtifactImpl} 的 `lazyPayload` 分支。
   */
  const lazyPayloadDefault = lazyPayload === true

  /**
   * 正在进行的 open 周期，按会话 id 关联。
   * 解码发生在 open 内部，所以只有 open 知道这次解码属于哪一轮。
   */
  /**
   * `id -> cycle[]`：同 id 并发 open 各自一份，`finally` 只删自己。
   *
   * 旧实现 `Map<id, cycle>` 单值：同 id 并发 open 互相覆盖，前一个的 `decode/io`
   * 计时被后一个冲掉（`PROFILE-OPEN` 归因错，B 方未闭合项）。
   */
  const cycles = new Map()
  /** 取该 id 的全部活跃 cycle（0..n 个）。 */
  const cyclesOf = (id) => cycles.get(String(id)) ?? []
  /** 推入一个 cycle（同 id 并发各自占一格）。 */
  const pushCycle = (id, cycle) => {
    const key = String(id)
    const list = cycles.get(key)
    if (list === undefined) cycles.set(key, [cycle])
    else list.push(cycle)
    return cycle
  }
  /** 只移除**自己**那个 cycle；该 id 无活跃 cycle 时删键。 */
  const dropCycle = (id, cycle) => {
    const key = String(id)
    const list = cycles.get(key)
    if (list === undefined) return
    const at = list.indexOf(cycle)
    if (at >= 0) list.splice(at, 1)
    if (list.length === 0) cycles.delete(key)
  }

  // 运行期下层（可能含活跃 firstpaint 包装）与语义宿主（只用于标记/陈旧层判断）。
  const runtimeOpenOriginal = liveProfileTarget(openProto.open)
  const hostOpenOriginal = unwrapProfileOriginal(openProto.open)
  /** 安装前属性描述符：撤销时原样恢复（不伪造 writable/enumerable）。 */
  const originalOpenDesc = Object.getOwnPropertyDescriptor(openProto, 'open')
  /**
   * 导出/查询不能拿到裁剪版：命中裁剪过的 memo 条目时**先删掉它**，
   * 让原实现重新完整解码一次（导出/查询是低频路径，重解代价可接受）。
   * 裁剪只在 `lib/windowed-log.js` 的 `trimColdMemo` 里发生。
   */
  const dropTrimmedMemo = (persistence, id) => {
    const memo = persistence?.coldLogMemo
    if (memo === null || memo === undefined || typeof memo.get !== 'function') return false
    // 根因：早先这里 `catch { return false }` 把「**读不了 memo**」当成「**没被裁剪**」，
    // 于是可能把裁剪版喂给导出/查询（静默丢正文）。`memo` 是宿主的 Map，正常读不 throw；
    // 真 throw 就是宿主状态坏了 —— 那必须上抛（显式），不能猜一个「没裁剪」继续。
    const entry = memo.get(id)
    if (entry === null || typeof entry !== 'object' || entry.trimmed !== true) return false
    memo.delete(id)
    return true
  }

  // ---- 壳解码能力门禁（**安装期**判断，不是运行期回退）----
  //
  // 早先这里把两件完全不同的事混成一件，再用「return undefined 回落宿主」兜住：
  //   (a) 插件**这个能力没装上**：配置关闭 / 宿主模块根推不出（index 已明确告知）/
  //       宿主 persistence 根本没有 `findLog`；
  //   (b) 一次**已发起**的壳解码失败（路径错、壳缓存坏、文件轮换、超时）。
  // (a) 是安装期状态：能力没装时，完整实现就是**主路由**（不是降级、不是回退）；
  // (b) 是运行期失败：按根因修好（`decodeShellArtifactImpl` 里的 RETRY / REPAIR），
  //     只有真正的非法输入（id 不存在）或彻底坏件才显式抛错。
  //
  // 这样「拿不到壳 → 回落」在**能力不可用**这种情况下从设计上就不存在：
  // 一旦 shellEnabled=true，任何一次壳解码都必须拿到壳，否则抛错。
  const shellRequested = typeof shellDecode === 'function'
  const shellGateReason = !shellRequested
    ? (shellSkipReason ?? 'disabled')
    : (typeof shellSkipReason === 'string' && shellSkipReason !== '')
      ? shellSkipReason
      : (typeof persistence?.findLog !== 'function' ? 'no-findlog' : undefined)
  const shellEnabled = shellRequested && shellGateReason === undefined
  if (!shellEnabled) {
    // 安装期就明说能力不可用（以及为什么）。这不是「解码失败后的降级」：一次都没尝试过。
    diag(`SHELLDECODE-SKIP reason=${shellGateReason} phase=install`) //#FSP:116F9
  } else if (lazyPayloadDefault) {
    // 惰性载荷模式：事件不冻结、可装 enumerable getter；`eventState` 用 `detached`。
    diag(`SHELLDECODE-LAZY-ARMED eventState=${EVENT_STATE_EXTENSIBLE} payload=extensible`) //#FSP:117D6
  }
  /**
   * 壳解码**白名单**：只有「已知的、把会话打开用于显示」的调用方才能拿壳 seed。
   *
   * 反向（黑名单）不行：任何没列进去的新消费者都会静默拿到壳 → 丢正文。
   * 白名单的失效模式是「未知消费者慢但正确」，可以接受。
   *
   * 目前只列实测确认过的链路：会话控制器 / GUI 首屏 follow。以后确认新的链路再往里加。
   */
  const SHELL_ALLOW = /(readColdSessionLog|SessionObservationReader|dsh-api-session-controller|session-controller|web-controller|WebController|raceAbortCall)/u
  /**
   * resume 识别标记：`dsh-agent-loop` 的 `raceAbortCall`（`.107` 栈：`raceAbortCall <- raceAbort <- dsh-agent-loop:1750`）。
   *
   * 为什么只认 `raceAbortCall` 而不是整个 `dsh-agent-loop`：它是 agent-loop 里**唯一**
   * 包住 `persistence.open(id,'write')` 的薄封装名，其他 agent-loop 路径（导出、批量扫描、
   * fork 快照）不会经过它，误伤面最小。命中后只在 `requireStoredLog` 这条路上放行，
   * 且 `SHELL_DENY` 仍然优先（导出/查询依旧完整解码）。
   */
  const SHELL_RESUME = /(raceAbortCall)/u
  /**
   * 拒绝名单：导出/查询链路必须完整真身。**deny 优先级高于 allow**。
   *
   * 判据来自 `.107` 真机栈：导出走 `readSessionLogText` / session-log-export，
   * 查询走 `readSession` / `listEvents` 等；这些名字出现在栈里就一律完整解码。
   */
  const SHELL_DENY = /(readSessionLogText|session-log-export|readSession|listSessions|listEvents|readEvent|readSurface)/u
  /**
   * **只读计数**型统计链路：**只**放行这一个（`live-tps-engine/session-sync`，仅做 TPS 计数）。
   *
   * 真机证据：它每次开机 `open(read)` 一批会话、上游链路里出现 `readSession` 等词 →
   * 被 `SHELL_DENY` 误判「必须完整真身」，每次整份解码 60MB（`PROFILE-OPEN open=48,633ms decode=0` ×53）。
   */
  const ALLOW_SHELL_ROUTE = /session-sync/u
  /**
   * **显式排除**：`MnemonLifecycle.skillActivity` 虽然也出现在同类调用栈上，但它在
   * `dsh-mnemon/lib/index.js:13513` 用 `query.readSession(id)` 拿到 log 后**读正文**
   * 组装 `{turns, reviews}`——放行壳等于给它空正文 → **保持 deny**（本轮收窄的边界）。
   */
  const SKILL_ACTIVITY = /skillActivity/u
  /**
   * **真正的导出/查询链路**（红线）：命中即 deny，不受上面的放行影响。
   *
   * 只列导出/查询**入口**——`readSession`/`readEvent` 这类**方法名**在统计调用链上也会
   * 出现，不能当「是导出」的判据。
   */
  const TRUE_EXPORT = /(session-log-export|readSessionLogText|listEvents|readSurface|exportConversation)/u

  /**
   * 取**判定实际读的那份文本**：剥掉 Cordis 服务代理帧。
   *
   * `.107` 真机栈第一条永远是 `Object.apply (cordis/lib/index.js:122:36)`（服务代理层），
   * 它只是转发，不是真实调用方；留在文本里会干扰比对。
   *
   * 注意：这份文本就是 {@link shellRouteOf} 的**全部**输入。缓存键必须用它
   * （而不是前 3 帧签名），见 {@link routeOf}。
   *
   * @param {string} rawStack - {@link rawStackOf} / {@link captureStack} 的原始栈。
   * @returns {string} 判定文本；空栈返回空串。
   */
  function routeTextOf(rawStack) {
    if (typeof rawStack !== 'string' || rawStack === '') return ''
    return rawStack
      .split('\n')
      .filter((line) => !line.includes('cordis/lib/index.js'))
      .join('\n')
  }

  /**
   * 判断一次 open 该走壳还是完整（deny 优先）。
   *
   * @param {string} rawStack - {@link rawStackOf} / {@link captureStack} 的原始栈。
   * @returns {{ route: 'shell' | 'full', reason: 'allow' | 'deny' | 'unknown' }} 路由与原因。
   */
  function shellRouteOf(rawStack) {
    const relevant = routeTextOf(rawStack)
    if (relevant === '') return { route: 'full', reason: 'unknown' }
    if (SHELL_DENY.test(relevant)) {
      if (ALLOW_SHELL_ROUTE.test(relevant) && !TRUE_EXPORT.test(relevant) && !SKILL_ACTIVITY.test(relevant)) {
        // 只有「只读计数」链路（session-sync）放行；mnemon 的 skillActivity 要读正文 → 保持 deny。
        logRouteOnce('OVERRIDE', 'session-sync', rawStack, ' reason=session-sync')
        return { route: 'shell', reason: 'allow' }
      }
      return { route: 'full', reason: 'deny' }
    }
    if (SHELL_ALLOW.test(relevant)) return { route: 'shell', reason: 'allow' }
    return { route: 'full', reason: 'unknown' }
  }

  // ==================== 调用点签名缓存（降抓栈/日志开销） ====================
  //
  // 启动期 `live-tps-engine` 会逐个开会话（.107 boot：**665 次** open 全 deny），
  // 每次 `rawStackOf()`（`Error().stack`）+ 正则 + 打日志是纯开销。三招：
  // 1. **只在需要时抓栈**：`shellDecode` 关闭 / 非 `read` 访问 → 完全不抓；
  // 2. 抓也只抓前 6 帧（临时压 `Error.stackTraceLimit`），按「前 3 个宿主帧」签名缓存判定；
  // 3. deny/unknown 日志按签名去重，60 秒聚合一次，单次 boot 明细上限 20 条。
  const ROUTE_CACHE_MAX = 256
  const ROUTE_LOG_DETAIL_MAX = 20
  const ROUTE_LOG_INTERVAL_MS = 60_000
  const routeCache = new Map()
  const routeLog = new Map()
  let routeDetailLines = 0

  /**
   * 抓栈：只保留前 `limit` 帧，抓完恢复 `Error.stackTraceLimit`。
   *
   * **必须用 `Error.captureStackTrace(err, captureStack)` 跳过插件自己的 3 帧**
   * （`captureStack` / `rawStackOf` / `signatureOf`）：否则 6 帧预算里有 4 帧是本插件，
   * 真正的宿主调用方会被截掉 → 白名单永远不命中（一度把 resume 的 allow 判成 UNKNOWN）。
   */
  function captureStack(limit = 8) {
    const saved = Error.stackTraceLimit
    try {
      Error.stackTraceLimit = limit
      const err = new Error()
      if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(err, captureStack)
      return err.stack ?? ''
    } catch (error) {
      noteSuppressed('STACK-CAPTURE-LIMIT', error)
      return ''
    } finally {
      Error.stackTraceLimit = saved
    }
  }

  /** 调用点签名：栈里前 3 个「非本插件」帧的原始文本（跨调用稳定、足够窄）。 */
  function signatureOf(stack) {
    if (typeof stack !== 'string' || stack === '') return '(none)'
    const frames = []
    for (const line of stack.split('\n').slice(1)) {
      const text = line.trim()
      if (text === '' || text.includes('node:internal')) continue
      if (text.includes('session-firstpaint')) continue
      if (SELF_FRAME.test(text)) continue
      if (SELF_ROOT !== '' && (text.includes(SELF_ROOT) || text.includes(SELF_ROOT.replace(/%20/g, ' ')))) continue
      frames.push(text)
      if (frames.length >= 3) break
    }
    return frames.length === 0 ? '(none)' : frames.join(' | ')
  }

  /**
   * 带缓存的 route 判定。
   *
   * ## 缓存键**不能**只取前 3 个宿主帧（#2）
   *
   * 判定看整条栈（最多 8 帧），但早先的缓存键只取前 3 个宿主帧。签名相撞时
   * **allow 结论会被复用到 deny 调用点** → 导出/查询拿到壳（静默丢正文）。
   * 现在两条一起收口：
   * 1. **deny 永不进缓存**：每次都用整条栈重新跑 deny 正则（deny 优先，代价只是一次正则）；
   * 2. 只有非 deny 结论才缓存，且键用「判定实际读的那份文本」的**完整内容**，
   *    而不是前 3 帧签名——完整文本不同就不可能撞键。
   *
   * `sig` 仍然只用窄签名：它只服务日志归并（{@link logRouteOnce}），不参与判定。
   */
  function routeOf(access, rawStack) {
    const sig = signatureOf(rawStack)
    const text = routeTextOf(rawStack)
    if (text !== '' && SHELL_DENY.test(text)) {
      if (ALLOW_SHELL_ROUTE.test(text) && !TRUE_EXPORT.test(text) && !SKILL_ACTIVITY.test(text)) {
        // 只读计数链路（session-sync）且无导出/查询帧、无 skillActivity → 允许走壳。
        logRouteOnce('OVERRIDE', sig, rawStack, ' reason=session-sync')
        return { route: 'shell', reason: 'allow', sig }
      }
      return { route: 'full', reason: 'deny', sig }
    }
    const key = `${access}|${text === '' ? '(empty)' : text}`
    const cached = routeCache.get(key)
    if (cached !== undefined) return { ...cached, sig }
    const info = text === ''
      ? { route: 'full', reason: 'unknown' }
      : (SHELL_ALLOW.test(text) ? { route: 'shell', reason: 'allow' } : { route: 'full', reason: 'unknown' })
    if (routeCache.size >= ROUTE_CACHE_MAX) {
      const oldest = routeCache.keys().next()
      if (oldest.done !== true) routeCache.delete(oldest.value)
    }
    routeCache.set(key, info)
    return { ...info, sig }
  }

  /** deny/unknown 日志：按签名去重 + 60 秒聚合，单次 boot 明细 ≤ ROUTE_LOG_DETAIL_MAX 条。 */
  function logRouteOnce(kind, sig, rawStack, extra, detail) {
    const key = `${kind}|${sig}`
    const nowMs = Date.now()
    // ## DENY：**永不折叠**、**不受 20 条上限**，且每行必带 id + 耗时
    //
    // 真机事故：5 次 deny 只剩 `DENY-SUM n=5`，没有 id/耗时/reason，根本无法归因
    // （48.6 秒就是靠 id 串起来的）。UNKNOWN 仍折叠（避免噪音）。
    if (kind === 'DENY') {
      const row = routeLog.get(key) ?? { count: 0, lastLoggedAt: nowMs, by: formatCaller(rawStack, 5) }
      row.count += 1
      row.lastLoggedAt = nowMs
      routeLog.set(key, row)
      const idPart = detail?.id === undefined ? 'id=?' : `id=${String(detail.id)}`
      const msPart = detail?.totalMs === undefined ? 'totalMs=?' : `totalMs=${detail.totalMs.toFixed(0)}`
      diag(`SHELLDECODE-DENY ${idPart} ${msPart} by=${row.by === '' ? 'unknown' : row.by}${extra ?? ''}`) //#FSP:13EED
      return
    }
    const row = routeLog.get(key)
    if (row === undefined) {
      const by = formatCaller(rawStack, 5)
      routeLog.set(key, { count: 1, lastLoggedAt: nowMs, by })
      if (kind === 'OVERRIDE') {
        // 统计/标题类调用点被**放行**（不再 deny）：一次性码，便于真机核对。
        diag(`SFP-SHELL-ROUTE-OVERRIDE by=${by === '' ? 'unknown' : by}${extra ?? ''}`) //#FSP:140AD
        return
      }
      if (routeDetailLines < ROUTE_LOG_DETAIL_MAX) {
        routeDetailLines += 1
        diag(`SHELLDECODE-${kind}-CALLER by=${by === '' ? 'unknown' : by} n=1${extra ?? ''}`) //#FSP:1417C
      } else if (routeDetailLines === ROUTE_LOG_DETAIL_MAX) {
        routeDetailLines += 1
        diag(`SHELLDECODE-ROUTE-LOG-CAP 明细上限 ${ROUTE_LOG_DETAIL_MAX} 条已到，其余签名只入 SUM`) //#FSP:14243
      }
      return
    }
    row.count += 1
    if (nowMs - row.lastLoggedAt >= ROUTE_LOG_INTERVAL_MS) {
      row.lastLoggedAt = nowMs
      diag(`SHELLDECODE-${kind}-SUM by=${row.by === '' ? 'unknown' : row.by} n=${row.count}`) //#FSP:1434A
    }
  }

  /** 卸载/停止时把还没汇总的计数打出来（否则进程退出就丢了）。 */
  function flushRouteSummaries() {
    for (const [key, row] of routeLog) {
      if (row.count <= 1) continue
      const kind = key.startsWith('DENY') ? 'DENY' : (key.startsWith('OVERRIDE') ? 'OVERRIDE' : 'UNKNOWN')
      diag(`SHELLDECODE-${kind}-SUM by=${row.by === '' ? 'unknown' : row.by} n=${row.count}`) //#FSP:144F9
    }
    routeLog.clear()
    routeCache.clear()
    // 壳缓存记账也在这里汇总（**profile.js 内唯一的汇总出口**）：一个原因码一行。
    // 表**不清空**：它是跨热重载共享的累计表（与 `PEAK_STATE_KEY` 同语义），
    // 清掉就丢掉 reload 之前的计数；重复汇总只是重复打印同一份累计值。
    const acct = shellCacheAccountingTable()
    for (const code of Object.keys(acct)) {
      if (acct[code] <= 0) continue
      diag(`[F1474E]  ${code} total=${acct[code]} at=lib/profile.js:flushRouteSummaries`) //#FSP:1474E
    }
  }
  /**
   * `open(id,'read')` 的壳替代：只解 header + 壳 seed，**不调用宿主 open**。
   *
   * @param {object} host - 宿主 persistence 实例（`this`）。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数。
   * @returns {Promise<object>} 完整壳句柄；拿不到壳就**抛 ProfileShellError**（不回落原实现）。
   */
  // ==================== 分段内存水位（只打点，不改语义） ====================
  const PEAK_STATE_KEY = Symbol.for('dsh.sessionFirstpaint.peak')
  /**
   * 打一条分段 Memory 水位：`SHELLPEAK phase=… heap=… rss=… total=…`
   *
   * - `heap`  = 当前 `heapUsed`（MB）
   * - `rss`   = 相对**本轮 open 基线**的 RSS 增量（MB）
   * - `total` = 本轮 open 到目前为止见过的最大 `heapUsed`（MB，整条 open 的总峰值）
   */
  function peakMark(phase) {
    const now = process.memoryUsage()
    let state = globalThis[PEAK_STATE_KEY]
    if (state === undefined) {
      state = { baseRss: now.rss, maxHeap: now.heapUsed, serial: 0 }
      globalThis[PEAK_STATE_KEY] = state
    }
    if (now.heapUsed > state.maxHeap) state.maxHeap = now.heapUsed
    const mb = (bytes) => (bytes / 1048576).toFixed(1)
    state.serial += 1
    diag(`SHELLPEAK phase=${phase} heap=${mb(now.heapUsed)}MB rss=+${mb(now.rss - state.baseRss)}MB total=${mb(state.maxHeap)}MB`) //#FSP:14CBB
  }

// 壳 seed 溯源账本（写方入口 / 指纹格式 / 登记次数上限）已上移到**模块作用域**，见
// `shellSeedFingerprintOf` / `registerShellProvenanceFingerprint`。
// 早先这里留着两套指纹：一套「3 点 + 含 time」（模块级 `seedFingerprintOf`，无任何读方
// 认这个格式，白占账本条目把上限砍半）与一套 vendor 逐字副本；另有一次登记写 2 条、
// 按**条目数**淘汰（会把 vendor 写的条目挤掉）。三处问题已一并收口，本处不再保留实现。

  // ==================== 壳解码软预算 / 硬上限 ====================
  //
  // 软预算（默认 30s）**只告警**（`SHELLDECODE-SLOW … action=wait`），然后继续等正确结果：
  // 「解码慢」不是失败，拿超时代替结果才是早先「回落宿主」的根因。
  // 硬上限（默认 0=不设）只兜「解码器真卡死」这种基础设施故障，抛 `FSP-SHELL-HUNG`。
  // **惰性读取**：宿主的 `process.env` 可能在插件加载之后才被设置/覆盖，
  // 顶层常量会永久冻结旧值（.107 实测：设成 1000 后从未触发超时）。
  const SHELL_DECODE_TIMEOUT_MS = () => {
    const raw = Number(process.env.DSH_FIRSTPAINT_SHELL_TIMEOUT_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : 30000
  }
  /**
   * 壳解码**硬**上限（#根因修法）：只在解析器真卡死时才生效，默认 0 = 不设。
   *
   * 软预算（上面那个）只告警继续等；硬上限是「基础设施故障」的最后一道闸，
   * 超时抛 `FSP-SHELL-HUNG`（带 id/via/soft/hard），绝不换成宿主实现。
   */
  const SHELL_HARD_TIMEOUT_MS = () => {
    const raw = Number(process.env.DSH_FIRSTPAINT_SHELL_HARD_TIMEOUT_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : 0
  }
  /** 软预算哨兵：`Promise.race` 用它区分「到点了」与「artifacts」。 */
  const SOFT_BUDGET = Symbol('fsp.softBudget')
  /**
   * `close()` 排水宽限（#3）：默认 5s。同样是**惰性读取**，方便测试把它压到几十毫秒；
   * 超时不再报成功（见 `timedClose`）。
   */
  const CLOSE_DRAIN_TIMEOUT_MS = () => {
    const raw = Number(process.env.DSH_FIRSTPAINT_CLOSE_TIMEOUT_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : 5000
  }
  /** 把 vendor 侧（无 diag 通道）攒下的告警打成日志（CLOSE-DRAIN-TIMEOUT 等，#3）。 */
  function flushVendorWarnings() {
    const key = Symbol.for('dsh.sessionFirstpaint.vendorWarnings')
    const list = globalThis[key]
    if (!Array.isArray(list) || list.length === 0) return
    for (const line of list.splice(0, list.length)) diag(String(line)) //#FSP:157B3
  }

  /** 重置本轮 open 的水位基线（profile 的 openShell 入口调用）。 */
  function peakReset() {
    const now = process.memoryUsage()
    globalThis[PEAK_STATE_KEY] = { baseRss: now.rss, maxHeap: now.heapUsed, serial: 0 }
  }

  let firstReadPeak = false
  /**
   * 解码 + 冻结一份壳 artifact：`open` 与 `requireStoredLog` 两条路径**共用同一份缓存/同一套规则**。
   *
   * @param {object} host - 宿主 persistence 实例（`this`）。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数（只用 `signal`）。
   * @param {string} via - 日志归属：`open` | `requireStoredLog`。
   * @returns {Promise<{header: object, events: readonly object[], inherited: number, stats: object}>}
   *   完整 artifact；任何失败都抛 {@link ProfileShellError}（绝不返回 undefined 回落）。
   */
  /**
   * 壳解码入口（带**错误自诊断**）：只会「返回完整 artifact」或「显式抛错」。
   *
   * ## 软预算 = 只告警，不再当作失败（根因修法）
   *
   * 早先超时就把这次壳解码判死，然后 `return undefined` 回落宿主全量解码 ——
   * 于是「大会话解码慢」变成「静默换实现 + 两份解码同时在堆」。
   * 根因不是「超时」本身，而是**用超时代替结果**：壳解码是本地读盘，慢也终会出结果，
   * 所以现在软预算（`DSH_FIRSTPAINT_SHELL_TIMEOUT_MS`，默认 30s）只打
   * `SHELLDECODE-SLOW … action=wait`，然后**继续等正确结果**。
   * 只有显式配置的硬上限（`DSH_FIRSTPAINT_SHELL_HARD_TIMEOUT_MS`，默认 0=不设）
   * 才 abort + 抛 `FSP-SHELL-HUNG`——那是「解码器真卡死」的基础设施故障，不是输入非法，
   * 属于必须报出来、而不是回退的情况。
   *
   * ## 取消信号与源会话 id 走**参数**，绝不走 globalThis 单槽（#1）
   *
   * 早先这里把 `signal` / `id` 写进 `globalThis[Symbol.for(...)]` 让 vendored 解码器读，
   * 并发 open 会互相覆盖：A 先写 id、B 后写 id，A 的异步解码在 await 之后才打标 →
   * **A 的壳事件被盖上 B 的 sourceId**，create/fork 回补时读错会话；signal 同理。
   * 现在两者都作为第二参数 `{ sourceId, signal }` 往下传（index.js 的
   * `shellDecodeForOpen(filePath, options)` 已原样转发给 vendor）。
   *
   * ## `lazyPayload`（B 路线：前缀列存 + 惰性物化）
   *
   * 第 6 个参数支持 `{ lazyPayload: true }` 或直接 `true`：事件与 `data` **不冻结**，
   * `eventState` 用 {@link EVENT_STATE_EXTENSIBLE}，events 数组带
   * {@link SHELL_LAZY_PAYLOAD} 标记，供 `lazy-sidecar` 在 prepare 之后装
   * `enumerable: true` 的 getter。默认走安装期默认值（关闭）。
   *
   * @param {object} host - 宿主 persistence 实例（`this`）。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数（只用 `signal`）。
   * @param {string} via - 日志归属：`open` | `requireStoredLog`。
   * @param {string | undefined} route - 路由标签（日志用）。
   * @param {boolean | { lazyPayload?: boolean } | undefined} shellOptions - 惰性载荷开关。
   * @returns {Promise<object>} artifact（含 `eventState`）。
   */
  async function decodeShellArtifact(host, id, options, via, route, shellOptions) {
    const lazyPayload = typeof shellOptions === 'boolean'
      ? shellOptions
      : (shellOptions?.lazyPayload === undefined ? lazyPayloadDefault : shellOptions.lazyPayload === true)
    flushVendorWarnings()
    const controller = new AbortController()
    const work = decodeShellArtifactImpl(host, id, options, via, route, controller.signal, lazyPayload)
    let softTimer
    let hardTimer
    try {
      // 软预算：到点只告警，**继续等**（不换实现、不返回半成品）。
      const softMs = SHELL_DECODE_TIMEOUT_MS()
      const soft = new Promise((resolve) => {
        softTimer = setTimeout(() => resolve(SOFT_BUDGET), softMs)
      })
      let artifact = await Promise.race([work, soft])
      if (artifact === SOFT_BUDGET) {
        diag(`SHELLDECODE-SLOW phase=decode via=${via} id=${String(id)} ms=${softMs} action=wait`) //#FSP:1683B
        clearTimeout(softTimer)
        softTimer = undefined
        const hardMs = SHELL_HARD_TIMEOUT_MS()
        if (hardMs > 0) {
          const hard = new Promise((_, reject) => {
            hardTimer = setTimeout(() => {
              controller.abort()
              reject(new ProfileShellError('decodeShellArtifact:timeout', {
                id,
                via,
                reason: 'hung',
                detail: `soft=${softMs}ms hard=${hardMs}ms`,
              }))
            }, hardMs)
          })
          artifact = await Promise.race([work, hard])
        } else {
          artifact = await work
        }
      }
      // 解码成功 → 登记指纹（供 create/fork 时把 target 映射回 source）
      if (artifact !== undefined && artifact !== null && Array.isArray(artifact.events)) {
        registerShellProvenanceFingerprint(artifact.events, String(id), diag)
      }
      return artifact
    } catch (error) {
      const frames = String(error?.stack ?? '').split('\n').slice(0, 6).join(' | ')
      diag( //#FSP:16CBD
        `SHELLDECODE-ERROR phase=decode via=${via} id=${String(id)}`
        + ` name=${error?.name ?? 'Error'} msg=${String(error?.message ?? error).slice(0, 300)}`
        + ` stack=${frames}`,
      )
      throw shellFail('decodeShellArtifact:decode', { id, via }, error) //#FSP:16DA2
    } finally {
      if (softTimer !== undefined) clearTimeout(softTimer)
      if (hardTimer !== undefined) clearTimeout(hardTimer)
    }
  }

  /**
   * 从 `findLog()` 结果里挑**实际存在的那一代**日志路径。
   *
   * `sourcePath` 是权威文件（目录里真实存在的那一代）；`currentPath` 只是
   * 「下一次写要去哪」。当前格式的会话两者相同；**旧格式**会话只有 sourcePath 存在
   * （vendor `resolveCurrentLog` 对旧代返回 undefined）——读盘必须用 sourcePath。
   *
   * @param {{ sourcePath?: string, currentPath?: string } | undefined} resolved - `findLog` 结果。
   * @returns {string | undefined} 可读路径。
   */
  function pickLogFile(resolved) {
    if (typeof resolved?.sourcePath === 'string' && resolved.sourcePath !== '') return resolved.sourcePath
    if (typeof resolved?.currentPath === 'string' && resolved.currentPath !== '') return resolved.currentPath
    return undefined
  }

  /**
   * 是否「文件不存在」类错误。这种错误说明路径/代际在 `findLog` 与读盘之间变过，
   * 重新解析路径就能拿到正确结果（不是非法输入，不该直接抛）。
   *
   * @param {unknown} error - 解码抛出的错误。
   * @returns {boolean} ENOENT 类返回 true。
   */
  function isMissingFileError(error) {
    if (error?.code === 'ENOENT') return true
    return /ENOENT|no such file/iu.test(String(error?.message ?? error))
  }

  // `pendingArtifactOf` 已上移到模块作用域（测试缝），见文件头部的同名导出。
  // 这里不再保留第二份实现：契约（含 `eventState`）只有一个来源。

  /**
   * 壳解码（带**根因修复**的重试）：只会「返回可用壳」或「显式抛错」。
   *
   * 三个根因各有一个修复动作，都不依赖「回落宿主」：
   * ③ 解码器返回空壳（vendored 壳缓存命中路径 fold 失败，vendor:4865-4871）
   *    → 跳过壳缓存（`useCache:false`）重跑一次完整流式扫描；
   * ④ ENOENT（`findLog` 与读盘之间发生**代际轮换/删除**）
   *    → 重新 `findLog` 解析路径，再读一次。
   *
   * @param {object} host - 宿主 persistence。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数（用 signal）。
   * @param {string} via - 日志归属。
   * @param {AbortSignal} signal - 取消信号（透传解码器）。
   * @param {string} file - 首轮读盘路径。
   * @param {string | undefined} sourceId - 源会话 id。
   * @returns {Promise<{header: object, shell: object[], stats: object}>} 可用壳。
   */
  async function decodeShellWithRepair(host, id, options, via, signal, file, sourceId, progress) {
    const call = (target, useCache) => shellDecode(
      target,
      useCache === false
        ? { sourceId, signal, useCache: false, onProgress: progress }
        : { sourceId, signal, onProgress: progress },
    )
    let target = file
    let lastError
    for (let round = 0; round < 2; round += 1) {
      try {
        const first = await call(target, true)
        if (isShellShape(first, { id, via })) return first
        // 根因③：解码器**正常返回但没有壳**。正确结果仍拿得到：跳过壳缓存重扫。
        diag(`SHELLDECODE-REPAIR reason=no-shell useCache=false id=${String(id)} via=${via}`) //#FSP:17AE8
        const second = await call(target, false)
        if (isShellShape(second, { id, via })) return second
        throw new ProfileShellError('decodeShellArtifactImpl:decode', { //#FSP:17BC1
          id,
          via,
          reason: 'no-shell',
          detail: 'useCache=true / false 两次都没返回壳（解码器彻底坏件）',
        })
      } catch (error) {
        lastError = error
        if (error instanceof ProfileShellError) throw error //#FSP:17D12
        const failure = classifyShellFailure(error)
        diag( //#FSP:17D67
          `SHELLDECODE-SKIP reason=${failure.reason} id=${String(id)} via=${via} msg=${failure.msg}`
          + (round > 0 ? ' attempt=2' : ''),
        )
        if (round === 0 && isMissingFileError(error)) {
          // 根因④：代际轮换/删除。重解析路径（写路径会切新代）后重读一次。
          const again = await host.findLog(id, options?.signal)
          const next = pickLogFile(again)
          if (next !== undefined && next !== target) {
            diag(`SHELLDECODE-RETRY reason=path-rotated id=${String(id)} via=${via} path=${String(next).slice(0, 160)}`) //#FSP:17F67
            target = next
            continue
          }
        }
        throw new ProfileShellError('decodeShellArtifactImpl:decode', { //#FSP:1802E
          id,
          via,
          reason: failure.reason,
          detail: failure.msg,
          cause: error,
        })
      }
    }
    throw new ProfileShellError('decodeShellArtifactImpl:decode', { //#FSP:1810E
      id,
      via,
      reason: 'decode-error',
      detail: '重试耗尽',
      cause: lastError,
    })
  }

  async function decodeShellArtifactImpl(host, id, options, via, route, signal, lazyPayload) {
    // ## `requireStoredLog` 路径的分段计时（resume 链路专用可观测性）
    //
    // 真机 A 组（100,975 事件）：`SHELLDECODE-REQUIRE-START … route=resume` 之后
    // **60 秒零 diag**，heap 369MB → 2.7GB；而 `open` 路由那条有 `SHELLDECODE-ON
    // … cost=1929ms` 完成行。没有分段就只能猜，所以这里每段**进入前**打 begin、
    // **完成时**打 ms（begin 保证「卡在哪一段」在超时后仍可见）。
    const requirePhase = via === 'requireStoredLog'
    const phaseT0 = now()
    const phaseMark = (phase, extra = '') => {
      if (!requirePhase) return
      diag( //#FSP:184B2
        `SHELLDECODE-REQUIRE-PHASE id=${String(id)} phase=${phase}`
        + ` ms=${(now() - phaseT0).toFixed(0)}${extra}`,
      )
    }
    peakReset()
    peakMark('open-in')
    const resolved = await host.findLog(id, options?.signal)
    phaseMark('load', ` found=${resolved !== undefined && resolved !== null ? 1 : 0}`)
    // ## 根因①：读盘路径必须用「**实际存在的那一代**」（sourcePath）
    //
    // `findLog()` 返回 `{ sourcePath, sourceVersion, currentPath }`：
    //   - `sourcePath` = 目录里**真实存在**的那一代日志（findLog 选中的权威文件）；
    //   - `currentPath` = 「下一次写要去哪」的目标路径（当前格式的文件名）。
    // 旧格式会话（sourceVersion < 当前版本）只有 sourcePath 存在，currentPath 还没生成
    // ——vendor 的 `resolveCurrentLog` 对这种会话直接返回 undefined。
    // 早先这里读 `currentPath`，于是这类会话必然 ENOENT：「拿不到壳」的真正根因之一。
    const file = pickLogFile(resolved)
    if (file === undefined) {
      // ## 根因②：没有磁盘工件时，「刚创建、还没落盘」的 pending 会话是**正常**情况
      //
      // 宿主 `stat(id)` 对 pending 会话返回 `{ header, revision }`（vendor stat:2667-2674）。
      // 正确结果 = 用 pending header + 空事件集（宿主 open 对空 log 也是这个语义），
      // 而不是抛错、更不是回落宿主。只有 stat 也给不出 header 时，id 才是真的不存在
      // （=**非法输入**），这时才抛 `session-not-found`。
      return await pendingArtifactOf(host, id, options, via, diag)
    }
    const started = now()
    // 源会话 id：**按参数**下传（并发 open 各带各的），解码器会把非枚举标记挂到
    // 每个壳事件上，供 create/fork 的回补读源盘。空 id 不发，避免打上无意义标记。
    const sourceId = typeof id === 'string' && id !== '' ? id : undefined
    // 惰性载荷模式下**不把 sourceId 交给解码器**：vendor 的 `markShellEvents` 会给
    // 每条事件打非枚举 Symbol（`shellSourceId` / `shellMinimal`），而宿主的无损 JSON
    // 校验（`snapshotJsonValue` → `Reflect.ownKeys`）见到任何 Symbol 自有键就判失败，
    // `Session.create(seed)` 会直接抛 "seed event at index N is not losslessly
    // JSON-serializable"。溯源改由 profile 按 vendor 同一格式写指纹账本（见
    // `registerShellProvenanceFingerprint`，模块作用域）。
    const decoderSourceId = lazyPayload ? undefined : sourceId
    // ## 渐进式观测：把解码内部的 scan/fold/refill/freeze 逐段打出来
    //
    // 真机：requireStoredLog 路由在 phase=decode ms=1 begin 之后 95 秒零输出，
    // 而 open 路由同一会话只要 1929ms。阶段回调由 vendor decodeMinimalStream 提供：
    // 每段**开始前**也回调（发现卡死时最后一行就是卡点）。只在 require 路径开，避免刷屏。
    const requireProgress = requirePhase
      ? (phase, info) => {
          const msPart = typeof info?.ms === 'number' ? ` ms=${info.ms}` : ''
          const extras = Object.entries(info ?? {})
            .filter(([key]) => key !== 'sourceId' && key !== 'ms')
            .map(([key, value]) => ` ${key}=${String(value)}`)
            .join('')
          // **同步落盘**（不经 diag 缓冲）：同步阻塞期间 flush 定时器不跑，缓冲行会被丢。
          syncProgressLine(`SHELLDECODE-PROGRESS id=${String(id)} phase=${phase}${msPart}${extras}`)
        }
      : undefined
    phaseMark('decode', ' begin')
    const shell = await decodeShellWithRepair(host, id, options, via, signal, file, decoderSourceId, requireProgress)
    phaseMark('decode', ` done events=${Array.isArray(shell?.shell) ? shell.shell.length : '?'}`)
    phaseMark('verify', ' begin')
    const eventState = lazyPayload ? EVENT_STATE_EXTENSIBLE : EVENT_STATE_SHARED_FROZEN
    let events
    if (lazyPayload) {
      // ## 惰性载荷（B 路线）+「可扩展」契约
      //
      // 事件与 `data` **一律不冻结**，并且换成**纯字符串键**的浅拷贝：
      //   - `data` 仍是指向同一份数据的引用（未冻结）→ lazy-sidecar 之后可以
      //     `Object.defineProperty(event, 'data', { get, enumerable: true, configurable: true })`
      //     把正文换成「按需物化」的 getter；
      //   - 浅拷贝只保留 `Object.keys` 里的**可枚举字符串键**，于是 vendor 打的所有
      //     Symbol 标记都不会带过去（宿主 `prepare`/`create` 的无损 JSON 校验要求
      //     每个自有键都是可枚举字符串）。
      // 为什么用浅拷贝而不是 `delete event[symbol]`：实测 20 万条 delete 会把对象转成
      // dictionary mode（heap +71.8 MB / 132 ms），浅拷贝反而更快（57 ms）且旧对象可回收。
      const list = shell.shell
      // **零拷贝**：事件对象原样保留（`before[i] === after[i]`）。
      // vendor 的两个非枚举语义 Symbol 在这里**就地删除**（只删这两个键，不复制对象；
      // 宿主的 `for..in`/`Object.keys` 本来就不看非枚举 Symbol，删除只为满足
      // `Reflect.ownKeys` 的无损 JSON 契约）。删除前把语义记进外部注册表。
      for (const event of list) {
        if (event === null || typeof event !== 'object') continue
        const minimized = event[SHELL_MINIMAL] === true
        const refilled = event[SHELL_REFILLED] === true
        if (minimized || refilled) recordEventMeta(event, { minimized, refilled })
        const minimalDesc = minimized ? Object.getOwnPropertyDescriptor(event, SHELL_MINIMAL) : undefined
        const refilledDesc = refilled ? Object.getOwnPropertyDescriptor(event, SHELL_REFILLED) : undefined
        if (minimalDesc !== undefined && minimalDesc.configurable === true) delete event[SHELL_MINIMAL]
        if (refilledDesc !== undefined && refilledDesc.configurable === true) delete event[SHELL_REFILLED]
      }
      events = list
      // canary：拷贝后第一条仍带 Symbol 就说明解码器加了我们不认识的标记 —— 显式失败，
      // 不能把「带 Symbol 的种子」交出去（宿主会在 create/fork 时才炸，更难定位）。
      const head = events[0]
      if (head !== null && typeof head === 'object' && Object.getOwnPropertySymbols(head).length > 0) {
        throw new ProfileShellError('decodeShellArtifactImpl:lazy', { //#FSP:19E35
          id,
          via,
          reason: 'lazy-symbols',
          detail: '惰性载荷壳的第一条事件仍带 Symbol 自有键（宿主无损 JSON 校验会失败）',
        })
      }
    } else {
      // ## 优化 ④ 的结论：**不做（已实测并回退为原写法）**
      //
      // 字面要求是「每条壳两个 defineProperty 合成一次」。但本循环里的一次
      // `defineProperty`（`SHELL_SOURCE`）与 vendor 侧打的 `SHELL_MINIMAL` 是**两个不同的
      // 跨模块 Symbol 契约**（windowed-log/write-guard 读前者，vendor/write-guard 读后者），
      // 合并成一个 Symbol 属于改契约，不是低风险项。
      // 零语义风险的替代（不变量外提 + 局部化属性访问）已实测：100k 事件同进程微基准
      // old≈121ms / new≈139ms（Δ 落在噪声与 GC 抖动内且方向为负），故**回退**，
      // 不把无收益改动留在生产路径。
      for (const event of shell.shell) {
        if (event?.data !== null && typeof event?.data === 'object' && !Object.isFrozen(event.data)) Object.freeze(event.data)
        // 源会话 id 标记：原本由 vendored `markShellEvents` 从 globalThis 兜底槽取，
        // 现在由 profile **按参数**打，天然并发安全（克隆丢 Symbol，指纹表另行登记）。
        // 已经打过标记的事件不重复定义（避免在非可配置属性上抛错，也避免覆盖上游的值）。
        if (sourceId !== undefined && event !== null && typeof event === 'object') {
          recordEventMeta(event, { sourceId })
          if (!Object.isFrozen(event) && event[SHELL_SOURCE] === undefined) {
            Object.defineProperty(event, SHELL_SOURCE, { value: sourceId, enumerable: false, configurable: true })
          }
        }
        if (!Object.isFrozen(event)) Object.freeze(event)
      }
      events = shell.shell
    }
    // 数组标记：`shellSeed` 两种模式都打（windowed-log 靠它认出壳 seed）；
    // 惰性模式**额外**打 `shellLazyPayload` —— 这是 lazy-sidecar 的明确入口。
    // （必须在冻结数组**之前**打标记，否则 defineProperty 会失败。）
    markShellPayload(shell.shell, lazyPayload)
    if (lazyPayload) {
      diag(`SHELLDECODE-LAZY id=${String(id)} via=${via} events=${events.length} eventState=${eventState} payload=extensible`) //#FSP:1A76E
    } else {
      // 默认模式：数组也冻结（与改造前完全一致）。
      events = Object.freeze(shell.shell)
    }
    // fork 子会话：继承前缀长度在 header 里（宿主 `prepare` 要它才能建会话）
    // 继承边界：优先用 `session/end-seed{inherited:true}` 的下标（与宿主
    // `artifact.inheritedEventCount` 同义），否则退回 header 字段 / 0。
    let inherited = 0
    for (let index = 0; index < shell.shell.length; index += 1) {
      const event = shell.shell[index]
      // 宿主要求 `inheritedEventCount` 指向**最后一个** inherited 标记。
      if (event?.type === 'session/end-seed' && event.data?.inherited === true) inherited = index
    }
    if (inherited === 0) {
      inherited = typeof shell.header?.inheritedEventCount === 'number' ? shell.header.inheritedEventCount : 0
    }
    phaseMark('verify', ` done events=${events.length} inherited=${inherited}`)
    peakMark('decode-out')
    // `shell.stats` 缺失**不再兜成 `{}`**：那会把「没给」印成 `0.0MB` 假数字，并让
    // 下游 `st.cache` 的缺失静默。**不抛**：这是可观测性缺失、不是坏数据，由
    // `reportShellCacheOutcome` 用独立原因码记账并计数。
    const st = shell.stats
    // 架构不变量 I1：surface 节点必须全部是真身（keep 覆盖）；missing 必须恒为 0。
    const cover = st?.surfaceCover
    if (cover !== undefined) diag(`SURFACE-COVER nodes=${cover.nodes} covered=${cover.covered} missing=${cover.missing}`) //#FSP:1ADA6
    diag( //#FSP:1AE14
      `SHELLDECODE-ON id=${String(id)} via=${via} route=${route ?? ''} events=${events.length} eventState=${eventState} lazy=${lazyPayload ? 'yes' : 'no'} cost=${(now() - started).toFixed(0)}ms`
      + ` scan=${st?.scanMs ?? '?'}ms fold=${st?.foldMs ?? '?'}ms refill=${st?.refillMs ?? '?'}ms`
      + ` nodes=${st?.nodes ?? '?'} foldOk=${boolText(st?.foldOk)} keep=${st?.keep ?? '?'} refilled=${st?.refilled ?? '?'}`
      + ` minimal=${st?.shellMinimal ?? '?'} realKept=${st?.realKept ?? '?'}`
      + ` peakHeap=${mbText(st?.peakHeap)}MB peakRss=${mbText(st?.peakRss)}MB base=${mbText(st?.baseRss, 0)}MB`
      + ` scanPeak=${mbText(st?.scanPeakHeap)}MB foldPeak=${mbText(st?.foldPeakHeap)}MB refillPeak=${mbText(st?.refillPeakHeap)}MB`,
    )
    // ## 并行壳解码（方案 A）：用没用 / 回退了几次 —— 必须可见
    //
    // 回退的**一次性码**由 vendor 打（`SFP-DECODE-PARALLEL-FALLBACK reason=…`），
    // 这里补一条每次 open 都能看到的账目行；同时把回退当**用户可见警告**再打一次
    // （`logger.warn` 语义：diag 通道 + WARN 前缀），不许只在 vendor 侧静默。
    if (st?.parallelDecodeUsed === true) {
      diag( //#FSP:1B2D8
        `SHELLDECODE-PARALLEL ok=yes workers=${st.parallelDecodeWorkers ?? '?'} shards=${st.parallelDecodeShards ?? '?'}`
        + ` parallelMs=${st.parallelDecodeMs ?? '?'} workerPeakHeapBytes=${st.workerPeakHeapBytes ?? '?'}`
        + ` (${mbText(st.workerPeakHeapBytes)}MB) id=${String(id)} via=${via}`,
      )
    } else if (typeof st?.parallelDecodeSkipped === 'string' && st.parallelDecodeSkipped !== '') {
      // 正常对照（默认 `N=1` / 显式 `SFP_DECODE_PARALLEL=0`）：**不是故障**，不打 WARN。
      diag( //#FSP:1B4FE
        `SHELLDECODE-PARALLEL ok=no used=false workers=${st.parallelDecodeWorkers ?? 1}`
        + ` shards=0 parallelMs=0 workerPeakHeapBytes=0 skipped=${st.parallelDecodeSkipped}`
        + ` id=${String(id)} via=${via}`,
      )
    } else if (typeof st?.parallelDecodeFallbacks === 'number' && st.parallelDecodeFallbacks > 0) {
      diag( //#FSP:1B663
        `SHELLDECODE-PARALLEL-WARN ok=no fallbacks=${st.parallelDecodeFallbacks}`
        + ` warn=parallel-shell-decode-fell-back-to-single-thread id=${String(id)} via=${via}`,
      )
    }
    // 壳缓存：命中 / 重建 / 跳过 / 写入 / 记账缺失 —— 统一交给 `reportShellCacheOutcome`。
    // 不变量：**任何降级都必须打出来**，且「没给原因」不许猜（该函数有四个独立原因码）。
    reportShellCacheOutcome({ st, id, via, diag })
    // torn-tail 元数据（若解码器提供）必须带出 artifact，否则 requireShellStored 只能写死空数组。
    const tornTruncateTo = shell.tornTruncateTo ?? st?.tornTruncateTo
    const recoveredTail = Array.isArray(shell.recoveredTail)
      ? shell.recoveredTail
      : (Array.isArray(st?.recoveredTail) ? st.recoveredTail : undefined)
    return {
      header: shell.header,
      events,
      inherited,
      stats: st,
      eventState,
      ...(tornTruncateTo !== undefined ? { tornTruncateTo } : {}),
      ...(recoveredTail !== undefined ? { recoveredTail } : {}),
    }
  }

  /**
   * `open(id,'read')` 的壳替代：只解 header + 壳 seed，**不调用宿主 open**。
   *
   * @param {object} host - 宿主 persistence 实例（`this`）。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数。
   * @param {boolean | undefined} lazyPayload - 惰性载荷模式（事件不冻结、可装 getter）。
   * @returns {Promise<object>} 完整壳句柄；拿不到壳就**抛 ProfileShellError**（不回落原实现）。
   */
  /**
   * in-flight 去重的**壳 artifact 解码**：同一 id 的并发 `open('read')` 只真正解码一次。
   *
   * - 只共享 artifact（只读、冻结、幂等）；**句柄不共享**——每个调用方在 `openShell`
   *   里各自构造自己的句柄，所有权语义不变；
   * - lead/join 计数用 `openDecodeInFlight`（同步判定，无竞态）；
   * - 没有去重器 → 各自解码，计 `openDedupeBypassed`（不静默）。
   *
   * @param {object} host - 宿主 persistence。
   * @param {string} id - 会话 id。
   * @param {object | undefined} options - 调用参数（用 signal）。
   * @param {boolean} lazyPayload - 惰性载荷模式。
   * @returns {Promise<object>} 完整 artifact。
   */
  async function decodeShellArtifactDeduped(host, id, options, lazyPayload) {
    const key = String(id)
    // 共享解码**不带调用方 signal**：lead 取消不能带走 join 方（load-flight.js:240-241 契约）。
    const decodeOnce = () => decodeShellArtifact(host, id, { ...options, signal: undefined }, 'open', 'open', lazyPayload)
    if (loadDedupeRunner === undefined) {
      openDedupeBypassed += 1
      return await decodeOnce()
    }
    const isJoin = openDecodeInFlight.has(key)
    if (isJoin) {
      openDedupedJoins += 1
    } else {
      openDedupedLeads += 1
      openDecodeInFlight.add(key)
    }
    for (const cycle of cyclesOf(key)) cycle.dedupe = isJoin ? 'join' : 'lead'
    try {
      return await loadDedupeRunner.run(key, 'read', decodeOnce, options?.signal)
    } finally {
      if (!isJoin) openDecodeInFlight.delete(key)
    }
  }

  async function openShell(host, id, options, lazyPayload) {
    let shimClosed = false
    // decodeShellArtifact 的契约已经是「返回完整 artifact 或抛错」，这里不再做
    // `artifact === undefined` 的兜底断言（兜底断言本身就是被禁止的降级型分支）。
    let artifact = await decodeShellArtifactDeduped(host, id, options, lazyPayload)
    let servedOnce = false
    return {
      id,
      header: artifact.header,
      access: 'read',
      state: { cursor: 0, materialized: true, inheritedEventCount: artifact.inherited },
      inheritedEventCount: artifact.inherited,
      async read(offset = 0, length = Number.MAX_SAFE_INTEGER, readOptions) {
        // #4：按**宿主契约**校验参数，非法就 TypeError。
        // 早先把非法 offset/length 静默当 0 → 调用方拿到整份/错位数据却毫不知情。
        // 错误文案与宿主 `read()`（vendor persistence-jsonl.js:125-126）保持一致。
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw new TypeError(`read offset must be a non-negative safe integer, got ${String(offset)}`) //#FSP:1C72A
        }
        if (!Number.isSafeInteger(length) || length < 0) {
          throw new TypeError(`read length must be a non-negative safe integer, got ${String(length)}`) //#FSP:1C7E4
        }
        readOptions?.signal?.throwIfAborted()
        // close() 已释放 artifact（红线 1：不再 pin 完整事件数组）→ 显式失败，
        // 不返回过期快照。宿主 contract：closed 句柄本身就不允许再读。
        if (artifact === null) {
          throw new Error('session-firstpaint: read() called after close() on the shell handle（句柄已关闭，事件数组已释放）') //#FSP:1C977
        }
        if (firstReadPeak !== true) {
          firstReadPeak = true
          peakMark('first-read')
        }
        let events = artifact.events
        if (servedOnce) {
          // #4：同一句柄第二次 read **不许**再返回同一份快照（宿主语义是「读当前盘上内容」，
          // 过期前缀会让调用方以为没有新事件）。重新解码一次（走同一套根因修复），
          // 拿到的是**当前**壳；不允许「拿不到就沿用旧前缀」。
          const signal = readOptions?.signal ?? options?.signal
          // 二次读也走去重：N 个句柄共享一次重解（旧实现绕过去重 → 最坏 2N 次解码）。
          const fresh = await decodeShellArtifactDeduped(host, id, { signal }, lazyPayload)
          // ## B-R4 #3：**整份替换 artifact**
          //
          // 旧实现只换 `events`，`header` / `inheritedEventCount` / `eventState` 仍是首次
          // 解码值 → fork/seed 按 inherited 切段会错位（头与事件集不是同一份快照）。
          // 现在四者一起换：artifact 本体、句柄自述字段、state 里的 inherited。
          artifact = fresh
          events = fresh.events
          this.header = fresh.header
          this.inheritedEventCount = fresh.inherited
          this.state.inheritedEventCount = fresh.inherited
        }
        servedOnce = true
        // 与宿主契约一致（vendor `readPrimed`/`readCurrent` 都是 `slice(offset, offset + length)`）。
        // `eventState` 由 artifact 决定：默认 `shared-frozen`，惰性载荷模式是 `detached`（可扩展）。
        // 切片产生的是新数组 → 重新打壳标记，保证 lazy-sidecar 在 read 之后仍认得出「可装 getter」。
        //
        // ## 红线 1（2026-12-14）：全窗口读**不得复制完整数组**
        //
        // 旧实现无条件 `events.slice(offset, offset + length)`：宿主 `read()` 的默认
        // `length = Number.MAX_SAFE_INTEGER`（见上方签名）→ 一次全量读就**新建一份完整
        // 事件数组**（与已验证的 "首屏峰值 574MB" 同源）。现在窗口覆盖整段时直接返回
        // artifact 自己的数组（非惰性模式它已冻结；惰性模式它本就是 detached 自有对象，
        // 与宿主 `read` 的 `shared-frozen`/`detached` 语义一致），分页读仍走 slice。
        const sliceEnd = Number.isSafeInteger(offset + length) ? offset + length : events.length
        const fullWindow = offset === 0 && sliceEnd >= events.length
        // 非惰性模式 artifact 数组已在解码时冻结并打过标记（:2090/:2095）→ 不再重复
        // defineProperty（冻结对象会抛，只会白白触发一次 noteSuppressed 诊断）。
        const out = fullWindow
          ? (Object.isExtensible(events) ? markShellPayload(events, lazyPayload === true) : events)
          : markShellPayload(events.slice(offset, sliceEnd), lazyPayload === true)
        return { eventState: artifact.eventState, events: out }
      },
      // 只读壳句柄：写调用必须显式失败并说清原因（早先是 "append is not a function"）。
      async append() {
        throw new Error('session-firstpaint: read-only shell handle does not support append（壳 seed 句柄只读）') //#FSP:1D6BC
      },
      async flush() {
        throw new Error('session-firstpaint: read-only shell handle does not support flush（壳 seed 句柄只读）') //#FSP:1D761
      },
      async close() {
        if (shimClosed) return
        shimClosed = true
        // 红线 1（2026-12-14）：句柄关闭即**释放** pin 的完整事件数组。
        // 旧实现把 artifact 闭包留到句柄被 GC 才释放；调用方若长期持有 handle 对象，
        // 整份解码数组就被一起钉住（`close()` 的宿主语义之后不允许再 read）。
        // 置空后 read() 显式失败（见上），不再返回过期快照。
        artifact = null
        // 壳 shim 没有走宿主 open → **没有 lease / 文件锁可放**，也没有任何要排水的资源。
        // （早先这里向 `artifact.close` 转发——但 artifact 是本文件自己造的
        //  `{header, events, inherited, stats}`，永远没有 close：那段是死代码，
        //   还带一个 `catch` 把失败吞成 forwarded=false。）
        // 所以壳句柄的 close 就是「正确完成」，不需要任何兜底，也不吞任何错误。
        diag(`WRITEPATH-CLOSE id=${String(id)} shim=yes forwarded=no lease=none`) //#FSP:1DBCD
      },
      async dispose() {
        await this.close()
      },
    }
  }

  /**
   * 取 stat 快照（带**竞态重试**）。
   *
   * 写路径 append 时会 rename 到新代，`stat` 在这个窗口里可能瞬间返回 undefined
   * （vendor stat 对 ENOENT 返回 undefined）。让出一轮事件循环后重试，通常第二次
   * 就落到新代上——这是「拿不到 revision」最常见的**根因**，不需要回退也不需要报错。
   * stat 抛出的 IO 错误不重试（重试也还是错），直接上抛。
   *
   * @param {object} host - 宿主 persistence。
   * @param {string} id - 会话 id。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<{ revision?: string, header?: object } | undefined>} 快照。
   */
  async function statWithRevision(host, id, signal) {
    let snapshot
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => { setTimeout(resolve, 5) })
      }
      snapshot = await host.stat(id, { signal })
      if (snapshot !== undefined && snapshot !== null && typeof snapshot.revision === 'string') return snapshot
    }
    return snapshot
  }

  /**
   * `requireStoredLog(id, signal)` 的壳形态：**按宿主 `stored` 契约**返回。
   *
   * 宿主 `decodeStoredLog()` 的返回形状（本文件 vendor 副本 2907-2945 行）：
   * `{ status:'current', meta, inheritedEventCount, eventState:'shared-frozen', events, revision, recoveredTail }`。
   * 调用方 `open()`（2553-2578）：read 用 `stored.meta` / `inheritedEventCount` / `status`；
   * 观测与查询用 `revision`；`readStoredLog` 之外的地方还会读 `recoveredTail`（写路径）。
   * 所以这里必须**字段齐全**，不能只塞 events。
   *
   * @param {object} host - 宿主 persistence 实例（`this`）。
   * @param {string} id - 会话 id。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @param {{ route?: string, lazyPayload?: boolean } | undefined} options - 路由标签 + 惰性载荷开关。
   * @returns {Promise<object>} 字段齐全的 stored；任何一步拿不到就**抛 ProfileShellError**（不回落完整实现）。
   */
  /**
   * `requireStoredLog` 路径的分段计时出口（模块级：`requireShellStored` 与
   * `decodeShellArtifactImpl` 两处共用，避免各写一份格式）。
   *
   * 真机 A 组（100,975 事件）：`SHELLDECODE-REQUIRE-START … route=resume` 之后
   * **60 秒零 diag**、heap 369MB→2.7GB；`open` 路由有完成行，resume 没有。
   * 每段**进入前**打 begin、完成时打 ms —— begin 保证超时/卡死时仍能看出停在哪段。
   *
   * @param {string} id - 会话 id（已 `String()` 过）。
   * @param {string} phase - `decode` | `verify` | `load` | `refill` | `install`。
   * @param {string} extra - 附加字段（` begin` / ` done events=N` 等，自带头空格）。
   * @returns {void}
   */
  function phaseReq(id, phase, startedAt, extra) {
    diag(`SHELLDECODE-REQUIRE-PHASE id=${id} phase=${phase} ms=${(now() - startedAt).toFixed(0)}${extra}`) //#FSP:1E813
  }

  async function requireShellStored(host, id, signal, options) {
    const tRequire = now()
    const dbgId = String(id)
    const hb0 = process.memoryUsage().heapUsed
    phaseReq(dbgId, 'decode', tRequire, ' begin')
    diag(`SHELLDECODE-REQUIRE-START id=${dbgId} via=requireStoredLog route=${options?.route ?? 'allow'}`) //#FSP:1E96A
    // 契约：返回完整 artifact 或抛错（没有 undefined 分支）。
    const artifact = await decodeShellArtifact(
      host,
      id,
      { signal },
      'requireStoredLog',
      options?.route ?? 'allow',
      { lazyPayload: options?.lazyPayload === true ? true : lazyPayloadDefault },
    )
    phaseReq(dbgId, 'verify', tRequire, ' begin')
    if (artifact.stats?.pending === true) {
      // pending 会话（刚创建、还没落盘）在 `open(id,'read')` 上是正常输入（返回空壳），
      // 但 `requireStoredLog` 要求**持久化工件**：宿主对同一输入也是抛
      // `SessionPersistenceNotFoundError`（vendor requireStoredLog:2745-2747）。
      // 这里照同样是显式错误——绝不凭空造一个 `status:'current'` + 空事件 + pending revision
      // 的 stored 交给写路径（那会让写路径以为磁盘上已经有工件）。
      throw new ProfileShellError('requireShellStored:pending', { //#FSP:1ED71
        id,
        via: 'requireStoredLog',
        reason: 'no-durable-artifact',
        detail: 'pending 会话没有持久化工件（宿主 requireStoredLog 同样抛 SessionPersistenceNotFoundError）',
      })
    }
    // ## revision 必须拿到（根因⑤：`stat` 的 undefined 被误当成「壳解码失败」）
    //
    // `stat(id)` 返回 undefined 的真实原因只有三种（vendor stat:2663-2690）：
    //   (i) id 不存在（findLog 也 undefined）→ **非法输入**；
    //   (ii) 工件头不可读（文件在但 readGenerationHeader 返回 undefined）→ 彻底坏件；
    //   (iii) findLog 与 stat 之间文件被 rename/删除（写路径切代）→ 竞态，重试即可。
    // 所以这里不再「拿不到 revision 就回落完整实现」，而是：先重试一次（治 (iii)），
    // 再按 findLog 结果区分 (i)/(ii) 并给出不同 reason 的显式错误。
    let snapshot
    try {
      snapshot = await statWithRevision(host, id, signal)
    } catch (error) {
      diag(`SHELLDECODE-SKIP reason=stat id=${String(id)} ${String(error?.message ?? error).slice(0, 120)}`) //#FSP:1F1CA
      throw new ProfileShellError('requireShellStored:stat', { //#FSP:1F244
        id,
        via: 'requireStoredLog',
        reason: 'stat-error',
        cause: error,
      })
    }
    if (snapshot === undefined || snapshot === null || typeof snapshot.revision !== 'string') {
      const resolved = await host.findLog(id, signal)
      const file = pickLogFile(resolved)
      if (file === undefined) {
        // (i) 磁盘与内存都没有这个会话 → 非法输入。
        throw new ProfileShellError('requireShellStored:stat', { //#FSP:1F429
          id,
          via: 'requireStoredLog',
          reason: 'session-not-found',
          detail: 'findLog 无工件，stat 也无 revision（该 id 不存在）',
        })
      }
      // (ii)/(iii) 重试后仍读不到：工件存在但头不可读 = 坏件（不是输入非法）。
      diag(`SHELLDECODE-SKIP reason=artifact-unreadable id=${String(id)} path=${String(file).slice(0, 160)}`) //#FSP:1F5A0
      throw new ProfileShellError('requireShellStored:stat', { //#FSP:1F61B
        id,
        via: 'requireStoredLog',
        reason: 'artifact-unreadable',
        detail: `path=${String(file).slice(0, 160)}`,
      })
    }
    diag( //#FSP:1F6FE
      `SHELLDECODE-REQUIRE id=${String(id)} events=${artifact.events.length}`
      + ` nodes=${artifact.stats?.nodes ?? '?'} inherited=${artifact.inherited}`
      + ` took=${(now() - tRequire).toFixed(0)}ms`,
    )
    // 完成行：一次 requireStoredLog 的总耗时 + 事件数 + 堆变化（真机 60s 定位用）。
    phaseReq(dbgId, 'install', tRequire, ' done')
    diag( //#FSP:1F88D
      `SHELLDECODE-REQUIRE-DONE id=${dbgId}`
      + ` total=${(now() - tRequire).toFixed(0)}ms events=${artifact.events.length}`
      + ` heapDelta=${Math.round((process.memoryUsage().heapUsed - hb0) / 1048576)}MB`
      + ` route=requireStoredLog`,
    )
    // torn-tail 信息必须从 artifact **原样透传**（宿主写路径按 tornTruncateTo 先截断、
    // 再把 recoveredTail 重新落盘）；不能写死 `recoveredTail: []`，否则残帧后的 append
    // 会永久不可见。允许顶层或 `stats` 携带（兼容不同的壳解码器实现）。
    const tornTruncateTo = artifact.tornTruncateTo ?? artifact.stats?.tornTruncateTo
    const recoveredTail = Array.isArray(artifact.recoveredTail)
      ? artifact.recoveredTail
      : (Array.isArray(artifact.stats?.recoveredTail) ? artifact.stats.recoveredTail : [])
    return {
      status: 'current',
      meta: artifact.header,
      inheritedEventCount: artifact.inherited,
      // 默认 `shared-frozen`（深冻结）；惰性载荷模式是 `detached`（可扩展，宿主
      // `SessionStore.prepare` 闭合联合里唯一接受「不复制不冻结」的值）。
      eventState: artifact.eventState,
      events: artifact.events,
      revision: snapshot?.revision,
      tornTruncateTo,
      recoveredTail,
    }
  }

  const runtimeRequireOriginal = liveProfileTarget(storeProto?.requireStoredLog)
  const hostRequireOriginal = unwrapProfileOriginal(storeProto?.requireStoredLog)
  const originalRequireDesc = storeProto === undefined ? undefined : Object.getOwnPropertyDescriptor(storeProto, 'requireStoredLog')
  const deepReadable = typeof deepProto?.readStoredLog === 'function'
  const runtimeDeepOriginal = liveProfileTarget(deepProto?.readStoredLog)
  const hostDeepOriginal = unwrapProfileOriginal(deepProto?.readStoredLog)
  const originalDeepDesc = deepProto === undefined ? undefined : Object.getOwnPropertyDescriptor(deepProto, 'readStoredLog')

  // ---- 解码子阶段：requireStoredLog ----
  //
  // resume 链路（`dsh-agent-loop:1750` → `persistence.open(id,'write')` → `handle.read()`
  // → 这里）不会走 `timedOpen` 的壳分支（那是 `access==='read'` 才走），
  // 之前在 `.107` 上就退化成了全量解码（+435MB）。所以壳也接到这条路上：
  // **规则与 `timedOpen` 完全一致**（同一个 `shellRouteOf`：deny 优先、allow 才用壳），
  // 返回形态按宿主 `stored` 契约给全（`meta/inheritedEventCount/revision/eventState/events`）。
  async function timedRequire(id, signal) {
    // 生命周期：restore 后若本层仍在外层链里，直通宿主实现（不再计时/走壳）。
    if (stopped) return liveProfileTarget(runtimeRequireOriginal).call(this, id, signal)
    const start = now()
    try {
      // 裁剪过的 memo 不能给导出/查询：先删除，原实现会重新完整解码。
      dropTrimmedMemo(this, id)
      if (shellEnabled) {
        const rawStack = captureStack()
        const routeInfo = routeOf('require', rawStack)
        if (routeInfo.route === 'shell') {
          // 宿主没有 findLog 的情况在**安装期**门禁里已经判成「能力不可用」
          // （shellEnabled=false，主路由就是完整实现），这里不必再判、也不必抛。
          const routeLabel = SHELL_RESUME.test(rawStack) ? 'resume' : 'allow'
          let stored
          try {
            stored = await requireShellStored(this, String(id), signal, { route: routeLabel, lazyPayload: lazyPayloadDefault })
          } catch (error) {
            // 源日志尾部 torn/truncated：壳解码按规则必须拒绝发布半份壳，但 resume 写路径
            // 不能因此直接 append 到残帧之后。交给宿主完整 requireStoredLog：它会按
            // readZstdPrefix 的 tornTruncateTo/recoveredTail 契约返回，写 handle 会先截断
            // 再追加；宿主也失败则原错误 fail-closed 上抛。
            if (!isTornShellError(error) || typeof runtimeRequireOriginal !== 'function') throw error //#FSP:20886
            stored = await runtimeRequireOriginal.call(this, id, signal)
          }
          // await 期间 stop：直接返回结果，不再记账/走壳后处理。
          if (stopped) return stored
          peakMark('require-shell-out')
          return stored
        }
        logRouteOnce(routeInfo.reason === 'deny' ? 'DENY' : 'UNKNOWN', routeInfo.sig, rawStack, ' via=requireStoredLog', { id: String(id), totalMs: now() - start })
      }
      // 并发 require 兜底去重（openShell 之外的整份解码入口）；共享加载不带调用方
      // signal，join 方取消只影响自己（load-flight 契约），成功/失败均由其 finally 清理。
      const load = () => runtimeRequireOriginal.call(this, id, signal)
      const dedupeKey = String(id) + '\u0000requireStoredLog'
      const stored = loadDedupeRunner === undefined
        ? await load()
        : await loadDedupeRunner.run(dedupeKey, 'read', () => runtimeRequireOriginal.call(this, id, undefined), signal)
      if (stopped) return stored
      return stored
    } finally {
      // await 期间 stop：不再向旧 cycle 记账（旧计时闭包不得继续累积）。
      if (!stopped) {
        for (const cycle of cyclesOf(id)) cycle.decodeMs += now() - start
      }
    }
  }

  // ---- 更深一层：readStoredLog（可能被 requireStoredLog 调用）----
  async function timedDeep(path, expectedId, signal) {
    if (stopped) return liveProfileTarget(runtimeDeepOriginal).call(this, path, expectedId, signal)
    const start = now()
    try {
      dropTrimmedMemo(this, expectedId)
      const load = () => runtimeDeepOriginal.call(this, path, expectedId, signal)
      const dedupeKey = String(expectedId) + '\u0000readStoredLog'
      const stored = loadDedupeRunner === undefined
        ? await load()
        : await loadDedupeRunner.run(dedupeKey, 'read', () => runtimeDeepOriginal.call(this, path, expectedId, undefined), signal)
      if (stopped) return stored
      return stored
    } finally {
      if (!stopped) {
        for (const cycle of cyclesOf(expectedId)) cycle.deepMs += now() - start
      }
    }
  }

  /**
   * 这一次 open 的调用方归属（日志里的 `by=`），**保证不是空串**。
   *
   * 取值：
   *   - `<调用方链>`：采到栈时由 {@link formatCaller} 给出（宿主帧全保留、只跳本插件帧）；
   *   - `full#unbs`：没采样、且这次 open 很快（没到 threshold）——明说「采样没抓到」，
   *     而不是像旧代码那样一律退化成 `unknown`（那等于告诉读者「不知道谁开的」）；
   *   - `probe`：采到栈但 5 帧全被过滤（栈里没有非本插件帧）。
   * @param stack - 本次 open 的原始栈（可能为空串：未采样）。
   * @param openRoute - 本次 open 实际走的路（`shell` / `full` / deny / unknown）。
   * @returns 非空归属串。
   */
  const callerOfOpen = (stack, openRoute) => {
    if (stack === '') return `${openRoute === 'shell' ? 'shell' : 'full'}#unbs`
    const human = formatCaller(stack, 5)
    return human === '' ? 'probe' : human
  }

  // ---- 主阶段：open ----
  async function timedOpen(id, access, options) {
    // 生命周期：restore 后若本层仍在外层链里，直通宿主实现。
    if (stopped) return liveProfileTarget(runtimeOpenOriginal).call(this, id, access, options)
    const key = String(id)
    const start = now()
    // 白名单匹配用**原始栈**（含宿主帧），日志用只跳插件帧的格式化结果。
    //
    // ## 抓栈的采样策略（issue #12：`by=unknown` 的根因）
    //
    // 旧条件 `routeNeeded = shellEnabled && access==='read'` 把「要不要抓栈」和
    // 「要不要走壳」绑在一起：壳默认关（`SHELLDECODE-SKIP reason=disabled`）时
    // `rawStack` 恒空 ⇒ `by=` 恒 `unknown`，而恰恰是这条路（**full-open**）
    // 才是生产里唯一在跑的路。现在抓栈只看**调用方是谁**，不看壳：
    //
    //   - `read` 访问：**每句都抓**（fix(8)，本来就要每次判定白名单，开销是既有成本）；
    //   - `write` 访问：**采样抓**（壳关时 write 不需要判定，只为 `by=` 服务）。
    //     仍然慢（≥threshold）的 write open 在 finally 里**补抓一次**（那时已经慢，
    //     多抓一次无感），所以「慢 open 一定有调用方」；
    //   - 快且未采样的 write open：`by=full#unbs`（`unbs` = unsampled），**明说是采样没抓到**，
    //     既不是 `unknown` 也不是假调用方。
    // ## issue #13 4.1（2026-12-14）：默认配置（shellDecode=false）下 **read 也要采样**
    //
    // 旧条件把抓栈绑在壳路由上：`routeNeeded = shellEnabled && access==='read'`，
    // 而 `stackWanted` 的另一支要求 `access !== 'read'`、finally 的补抓又写死
    // `access !== 'read'` —— 三处都对 read 关着门。于是默认配置下：
    //   - 快 read open → `rawStack=''` → `by=full#unbs`（只说「没采样」，不说谁开的）；
    //   - **慢** read open → finally 也不补抓 → 同样是 `unbs`。
    // 而 `open('read')` 恰恰是生产里唯一在跑的路，`PROFILE-OPEN` 因此永远点不出调用方。
    //
    // 现在：read 访问在**壳关**时也采样（与 write 同一档：每第 8 个 / 慢则必抓）。
    // 壳开时 read 本来就每句抓（白名单判定要用原始栈，属既有成本），行为不变。
    const routeNeeded = shellEnabled && access === 'read'
    const stackWanted = routeNeeded || openCallerSample()
    let rawStack = ''
    let sampled = false
    if (stackWanted) {
      rawStack = captureStack()
      sampled = true
      // 采样成败都记账（issue #13 4.1）：拿到非空串算 sampled，否则算 miss。
      if (rawStack === '') callerSampleMiss += 1
      else callerSampled += 1
    }
    const heapBefore = process.memoryUsage().heapUsed
    const cycle = { decodeMs: 0, deepMs: 0, readMs: 0 }
    pushCycle(key, cycle)
    try {
      const routeInfo = routeNeeded ? routeOf('read', rawStack) : { route: 'full', reason: 'disabled', sig: '(none)' }
      const route = routeInfo.route
      // 供 `PROFILE-OPEN`/`SFP-OPEN-SLOW` 归因：这次 open 到底走了壳还是完整读。
      cycle.route = route
      cycle.reason = routeInfo.reason
      if (route === 'shell') {
        // 宿主没有 findLog 的情况在**安装期**门禁里已经判成「能力不可用」
        // （shellEnabled=false，主路由就是完整实现），这里不必再判、也不必抛。
        // 不 catch：openShell 只会「返回完整壳句柄」或「抛 ProfileShellError」。
        // （早先这里 catch 后回落宿主全量 open —— 那正是被禁止的回退。）
        const tShell = now()
        const shellHandle = await openShell(this, key, options, lazyPayloadDefault)
        // await 期间 stop：直接返回句柄，不再 instrumentHandle/记旧 cycle。
        if (stopped) return shellHandle
        // 旧缺陷：open 路由的壳解码**从未**累加进 `cycle.decodeMs`（只有 require 路由累加），
        // 于是真机 `PROFILE-OPEN decode=0` 把 `SHELLDECODE-ON cost=4,688ms` 全藏进 `io+verify`。
        cycle.decodeMs += now() - tShell
        return instrumentHandle(shellHandle, key)
      }
      if (routeNeeded) {
        // deny/unknown 按**调用点签名**去重：首次带完整 5 帧，之后只累计计数。
        logRouteOnce(routeInfo.reason === 'deny' ? 'DENY' : 'UNKNOWN', routeInfo.sig, rawStack, '', { id: String(id), totalMs: now() - start })
      }
      // ## `bypassed` 拆分（issue #12）
      //
      // 旧口径 `access==='read'` 即 `openDedupeBypassed += 1`：把「壳路由被白名单拒绝」和
      // 「每一次非壳完整 open」混进同一个计数器，issue 里 `bypassed=139589 by=unknown` 因此
      // 无法归因。现在拆成两个分量（**只加统计，不改行为**）：
      //   - `bypassedShell`：请求了壳、但壳路由判成 deny/unknown/full（白名单拦截）；
      //   - `bypassedFull`：非壳的完整 open（壳关时的默认路，或访问不是 read）。
      // 两者之和 = 旧的 `bypassed`，口径向后兼容；`by=` 同时印出 full/shell 两个分量，
      // 无论壳开还是壳关都能读出「这次是谁开的、整条链路各走多少次」。
      if (access === 'read') openDedupeBypassed += 1
      if (access !== 'read') openBypassedFull += 1
      else if (routeNeeded) openBypassedShell += 1
      else openBypassedFull += 1
      const handle = await runtimeOpenOriginal.call(this, id, access, options)
      // await 期间 stop：不得给句柄重新挂旧计时闭包。
      if (stopped) return handle
      return instrumentHandle(handle, key)
    } finally {
      dropCycle(key, cycle)
      const totalMs = now() - start
      if (totalMs >= threshold) {
        // 慢 open 一定有调用方：write 访问若当时没采样到栈，这里**补抓一次**（此刻已慢，
        // 抓栈（≤8 帧）的代价对 200 ms+ 的子阶段无感）。read 访问本来就每句都抓，不会进这里。
        // issue #13 4.1：**read 慢开也要补抓**。此刻已经慢（≥threshold），抓栈（≤8 帧、
        // 只覆盖 8 帧的 Error.stackTraceLimit）对这一段的 200 ms+ 无感；fail-open 在
        // captureStack 内部（抛错/空串一律只计数，不影响主流程）。
        if (!sampled) {
          rawStack = captureStack()
          sampled = true
          if (rawStack === '') callerSampleMiss += 1
          else callerSampled += 1
        }
        const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / 1048576
        // 解码之外的都算「读文件 + 身份校验 + 组装」
        const ioMs = Math.max(0, totalMs - cycle.decodeMs)
        diag( //#FSP:22F95
          `PROFILE-OPEN ${key}`
          + ` open=${totalMs.toFixed(0)}ms`
          // issue #13 4.1：补 `route=` / `reason=`。口径：
          //   - route  = 本次 open **实际走的路**（shell/full/deny/unknown；来源 `cycle.route`，
          //              即 `routeOf('read', rawStack)` 的判定结果，壳关时恒 `full`）；
          //   - reason = 该判定的**原因码**（来源 `cycle.reason`：allow/deny/unknown/full/disabled…）。
          // 旧行两者都不打，读日志时只能靠 `decode=` 是否为 0 反推走没走壳。
          + ` route=${cycle.route ?? 'unknown'}`
          + ` reason=${cycle.reason ?? 'none'}`
          + ` decode=${cycle.decodeMs.toFixed(0)}ms`
          + ` io+verify=${ioMs.toFixed(0)}ms`
          + (cycle.deepMs > 0 ? ` [readStoredLog=${cycle.deepMs.toFixed(0)}ms]` : '')
          + ` heap=${heapDeltaMb >= 0 ? '+' : ''}${heapDeltaMb.toFixed(0)}MB`
          // in-flight 去重账目：lead/join 归属 + 累计 lead/join/bypass（真机看这个判是否生效）。
          // bypass 账目：`bypassed` = 旧口径（两分量之和，向后兼容老聚合）；
          // `bypassShell` / `bypassFull` = 新拆分（issue #12：139589 到底来自哪条路）。
          + ` cycles=${cyclesOf(key).length + 1} dedupe=${cycle.dedupe ?? 'none'} leads=${openDedupedLeads} joins=${openDedupedJoins}`
          + ` bypassed=${openDedupeBypassed} bypassShell=${openBypassedShell} bypassFull=${openBypassedFull}`
          // 调用方归属：一次性定位「谁在批量开会话」——0:09 与 1:05 那两次 OOM
          // 都是几十次冷开把堆顶到 3.8 GB，但日志只记了会话 id，看不出来源。
          // 旧版壳关时恒 `by=unknown`（抓栈条件被绑在壳路由上）；采样策略见 `timedOpen` 顶部。
          + ` by=${callerOfOpen(rawStack, cycle.route ?? 'full')}`,
        )
        // ## 用户可见的慢开警告（真机 48 秒毫无提示，不可接受）
        //
        // 单次 open ≥5s 必须在**两个通道**留痕：
        // - `diag`：常规日志/聚合；
        // - `syncProgressLine`：同步落盘（缓冲定时器在阻塞期间不跑，diag 可能延迟或丢失）。
        // 字段：id / ms / phase(=route) / decode / io。
        if (totalMs >= 5000) {
          // 原因码与槽位都在这条 diag 上：diag-codes 工具按语句行的 `//#FSP:` 关联（同一行出现两个锚点会被拒绝）。
          diag(`SFP-OPEN-SLOW id=${key} ms=${totalMs.toFixed(0)} phase=${cycle.route ?? 'unknown'} decode=${cycle.decodeMs.toFixed(0)} io=${ioMs.toFixed(0)} by=${callerOfOpen(rawStack, cycle.route ?? 'full')}`) //#FSP:2396F
          const slowLine = `SFP-OPEN-SLOW id=${key} ms=${totalMs.toFixed(0)} phase=${cycle.route ?? 'unknown'}`
            + ` decode=${cycle.decodeMs.toFixed(0)} io=${ioMs.toFixed(0)} by=${callerOfOpen(rawStack, cycle.route ?? 'full')}`
          try {
            syncProgressLine(slowLine)
          } catch (error) {
            countSuppressed('OPEN-SLOW-WARN-WRITE', error)
          }
        }
      }
    }
  }

  /**
   * 给一个 handle 的 read 装计时；解码已计入 open，这里只报 memo 读取。
   * @param {object} handle - `open()` 返回的会话句柄。
   * @param {string} key - 会话 id。
   * @returns {object} 同一个 handle。
   */
  function instrumentHandle(handle, key) {
    if (handle === null || typeof handle !== 'object') return handle
    if (typeof handle[PATCHED] === 'function') return handle
    const originalRead = handle.read
    if (typeof originalRead !== 'function') return handle

    function timedRead(offset, length, options) {
      const start = now()
      const isFullRead = (offset ?? 0) === 0
        && (length === undefined || length === Number.MAX_SAFE_INTEGER)
      let result
      try {
        result = originalRead.call(this, offset, length, options)
      } catch (error) {
        throw error //#FSP:23F35
      }
      if (result === null || typeof result !== 'object' || typeof result.then !== 'function') return result
      return result.then(async (value) => {
        if (isFullRead) {
          const totalMs = now() - start
          if (totalMs >= threshold) {
            diag( //#FSP:24062
              `PROFILE-READ ${key}`
              + ` read=${totalMs.toFixed(0)}ms`
              + ` events=${value?.events?.length ?? 0}`
              + ` state=${value?.eventState ?? '-'}`,
            )
          }
        }
        return value
      })
    }

    try {
      Object.defineProperty(handle, 'read', {
        value: timedRead,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      // `close` 必须显式转发：任何包装层漏掉它就等于泄漏宿主 lease / 文件锁。
      const originalClose = handle.close
      if (typeof originalClose === 'function') {
        Object.defineProperty(handle, 'close', {
          value: async function timedClose(...args) {
            let forwarded = false
            let timedOut = false
            let timer
            try {
              // 宿主的 close() 内部是**无上限排水循环**（vendor:212-221 同形）：
              // drainLive 若挂住，close 就永不返回（写锁/lease 泄漏 → 后续写盘挂起）。
              // 这里用 5 秒竞速兜底：超时**不能再报成功**（#3：早先 resolve(undefined) 且
              // forwarded=true，调用方以为已正常关闭 → 写锁/lease 泄漏被彻底掩盖）。
              // 现在超时返回 `{ timedOut: true, reason: 'CLOSE-DRAIN-TIMEOUT' }`，
              // `forwarded` 保持 false，调用方拿得到「没正常关闭」这个事实。
              const budget = CLOSE_DRAIN_TIMEOUT_MS()
              const result = await Promise.race([
                originalClose.apply(this, args),
                new Promise((resolve) => {
                  timer = setTimeout(() => { timedOut = true; resolve(undefined) }, budget)
                }),
              ])
              if (timedOut) {
                return { timedOut: true, reason: 'CLOSE-DRAIN-TIMEOUT', id: String(key), ms: budget }
              }
              forwarded = true
              return result
            } finally {
              if (timer !== undefined) clearTimeout(timer)
              diag( //#FSP:248A5
                `WRITEPATH-CLOSE id=${key} shim=no forwarded=${forwarded ? 'yes' : 'no'}`
                + (timedOut ? ' timedOut=yes CLOSE-DRAIN-TIMEOUT' : ''),
              )
            }
          },
          writable: true,
          configurable: true,
          enumerable: false,
        })
      }
      Object.defineProperty(handle, PATCHED, { value: () => {}, configurable: true })
    } catch (error) {
      noteSuppressed('HANDLE-PATCH', error)
      // 句柄不可写时放弃：计时失败不影响读取。
    }
    return handle
  }

  /** 三层补丁的**单一还原句柄**（issue O-02）。
   *
   * 早先 `PATCHED` 只写在 `openProto` 上，而 `storeProto` / `deepProto` 的
   * `clearPrevious(...)` 永远读到 undefined —— 那是**死调用**：一旦这次 install 没走到
   * 收尾的 `delete openProto[PATCHED]`（early return / open 被第三方覆盖后 restore 直接
   * return），下一次 install 捕获的 `originalRequire` 就是**上一层的 timed 包装**，于是
   * `requireStoredLog` / `readStoredLog` 叠成两层：双层计时、两份 `cycles` 表、旧 diag
   * 闭包随层数累积（#9.2 形态）。
   *
   * 现在三个 proto 各挂**同一份**还原逻辑，逐项 `===` 身份比对：某一层还是本次 install
   * 的包装就撤掉，不属于自己的不动。撤销是**幂等**的（HMR 下宿主 cleanup 可能调用两次）。
   */
  // issue #18：每个包装挂上自己的「语义 original」标记，供下一次安装解包到宿主。
  // 语义链指向**运行期下层**（保住活跃组合链）；SEMANTIC_HOST 只用于陈旧层确认。
  timedOpen[PROFILE_ORIGINAL] = runtimeOpenOriginal
  timedOpen[SEMANTIC_ORIGINAL] = runtimeOpenOriginal
  timedOpen[SEMANTIC_HOST] = hostOpenOriginal
  timedOpen[WRAPPER_STOPPED] = false
  if (typeof runtimeRequireOriginal === 'function') {
    timedRequire[PROFILE_ORIGINAL] = runtimeRequireOriginal
    timedRequire[SEMANTIC_ORIGINAL] = runtimeRequireOriginal
    timedRequire[SEMANTIC_HOST] = hostRequireOriginal
    timedRequire[WRAPPER_STOPPED] = false
  }
  if (deepReadable) {
    timedDeep[PROFILE_ORIGINAL] = runtimeDeepOriginal
    timedDeep[SEMANTIC_ORIGINAL] = runtimeDeepOriginal
    timedDeep[SEMANTIC_HOST] = hostDeepOriginal
    timedDeep[WRAPPER_STOPPED] = false
  }
  define(openProto, 'open', timedOpen)
  function restore() {
    // ## 幂等：HMR/宿主 cleanup 可能调用两次；第二次不得把已还原的层记成 skippedOuter，
    // 也不得二次触发 `SHELLCACHE-STATS-DISARM-SKIP`（旧版靠 open!==timedOpen 早退的副作用）。
    if (stopped) return
    // ## 生命周期（issue #17）：**逐层独立还原**，不因某一层被更外层包住而整段早退。
    //
    // 旧实现 `if (openProto.open !== timedOpen) return` 是总闸：windowed-log 的
    // append guard 在 profile 之后装了 `open`（正常情况下由它的 stop 还原），
    // 若它先/后于本层停用而 `open` 仍指向外层，这里会直接 return →
    // `requireStoredLog` / `readStoredLog` / 三个 `PATCHED` 全都不撤 → 热重载叠层。
    // 现在：每一层只做自己的 `===` 身份比对；不是自己那层就跳过并计数（不拆外层）；
    // 已停用的残余层由 `stopped` 闸门直通宿主实现（见三个 timed* 开头）。
    stopped = true
    // 打停用元数据：即使当前被外层包住、无法立刻摘除，下一次安装也能安全剥掉本层。
    timedOpen[WRAPPER_STOPPED] = true
    if (typeof runtimeRequireOriginal === 'function') timedRequire[WRAPPER_STOPPED] = true
    if (deepReadable) timedDeep[WRAPPER_STOPPED] = true
    restoreSkippedOuter = 0
    // 描述符里的 value 可能指向**被解包掉的旧包装**（安装端 unwrap 过）：恢复时必须把
    // value 换成解包后的宿主函数，否则 restore-to-host 仍会落回旧包装（issue #18）。
    const restoreDesc = (proto, name, desc, value) => {
      if (desc !== undefined) Object.defineProperty(proto, name, { ...desc, value })
      else Object.defineProperty(proto, name, { value, writable: true, configurable: true, enumerable: false })
    }
    if (openProto.open === timedOpen) {
      try { restoreDesc(openProto, 'open', originalOpenDesc, liveProfileTarget(runtimeOpenOriginal)) } catch { /* best effort */ }
    } else {
      restoreSkippedOuter += 1
    }
    if (typeof runtimeRequireOriginal === 'function') {
      if (storeProto.requireStoredLog === timedRequire) {
        try { restoreDesc(storeProto, 'requireStoredLog', originalRequireDesc, liveProfileTarget(runtimeRequireOriginal)) } catch { /* best effort */ }
      } else {
        restoreSkippedOuter += 1
      }
    }
    if (deepReadable) {
      if (deepProto.readStoredLog === timedDeep) {
        try { restoreDesc(deepProto, 'readStoredLog', originalDeepDesc, liveProfileTarget(runtimeDeepOriginal)) } catch { /* best effort */ }
      } else {
        restoreSkippedOuter += 1
      }
    }
    if (openProto[PATCHED] === restore) delete openProto[PATCHED]
    if (storeProto !== undefined && storeProto[PATCHED] === restore) delete storeProto[PATCHED]
    if (deepProto !== undefined && deepProto[PATCHED] === restore) delete deepProto[PATCHED]
    cycles.clear()
    flushRouteSummaries()
    // issue O-04：汇总装配有 owner，卸载必须一起撤（用 owner 身份比对，迟到 cleanup 不误伤新款）。
    if (disarmShellCacheStats(restore) !== true) {
      diag('SHELLCACHE-STATS-DISARM-SKIP owner 已被新一代接管（旧装配不动）') //#FSP:25E4F
    }
  }
  // 三层装完才登记还原句柄：任何一层没装上，下一次 clearPrevious 仍能认出自己那一层。
  if (typeof runtimeRequireOriginal === 'function') define(storeProto, 'requireStoredLog', timedRequire)
  if (deepReadable) define(deepProto, 'readStoredLog', timedDeep)
  define(openProto, PATCHED, restore)
  if (storeProto !== undefined) define(storeProto, PATCHED, restore)
  if (deepProto !== undefined) define(deepProto, PATCHED, restore)
  /** 汇总装配的所有者句柄就是它自己（见 {@link shellCacheStatsOwner}）。 */
  shellCacheStatsOwner = restore

  diag( //#FSP:26111
    `PROFILE-ARMED open${typeof runtimeRequireOriginal === 'function' ? ' + requireStoredLog' : ''}`
    + `${deepReadable ? ' + readStoredLog' : ''} on ${typeName(persistence)}`
    // issue O-02：三个 proto 是否都挂上了还原句柄（缺一个就是下一轮叠层的入口）。
    + ` restore=${[openProto, storeProto, deepProto].filter(proto => proto?.[PATCHED] === restore).length}/3`,
  )
  // issue #13 4.1：把抓栈采样计数挂到还原句柄上（测试缝/诊断用，snapshot 读取，无副作用）。
  // 生命周期测试缝（离线断言用）：各层当前是否仍由本 restore 持有 + 跳过了几层外层。
  Object.defineProperty(restore, 'lifecycleStatsOf', {
    value: () => ({
      stopped,
      skippedOuter: restoreSkippedOuter,
      openOwned: openProto.open === timedOpen,
      requireOwned: typeof runtimeRequireOriginal === 'function' && storeProto !== undefined && storeProto.requireStoredLog === timedRequire,
      deepOwned: deepReadable && deepProto !== undefined && deepProto.readStoredLog === timedDeep,
      patched: {
        open: openProto[PATCHED] === restore,
        require: storeProto !== undefined && storeProto[PATCHED] === restore,
        deep: deepProto !== undefined && deepProto[PATCHED] === restore,
      },
    }),
    configurable: true,
    enumerable: false,
  })
  Object.defineProperty(restore, 'callerSampleStatsOf', {
    value: () => ({ callerSampled, callerSampleMiss, openCallerTick }),
    configurable: true,
    enumerable: false,
  })
  return restore
}

/**
 * 离线生命周期断言（issue #17；不跑宿主、不读盘；失败 throw）。
 *
 * 覆盖两条：
 *   1. 无外层：restore 后三个方法都回到宿主原实现、PATCHED 全摘；
 *   2. `open` 被 windowed append guard 包住时：**不只还原 requireStoredLog/readStoredLog**，
 *      且不拆外层；外层撤掉后暴露的 profile 残余层由 `stopped` 闸门直通宿主。
 *
 * @returns {{ownRestored: boolean, outerKept: boolean, othersRestored: boolean, residualPassThrough: boolean}} 通过的结论。
 * @throws {Error} 任一条不符。
 */
export async function runProfileLifecycleSelfChecks() {
  const make = () => {
    const proto = {
      open(id, access) { return { id, access, via: 'host-open' } },
      requireStoredLog(id) { return { status: 'current', events: [], revision: 'r', id } },
      readStoredLog(path, expectedId) { return { status: 'current', events: [], revision: 'r', id: expectedId } },
    }
    const persistence = Object.create(proto)
    return { proto, persistence }
  }
  // A：无外层——三个方法与 PATCHED 全部还原。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const restore = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    if (typeof restore !== 'function') throw new Error('PROFILE-LIFECYCLE install returned no restore') //#FSP:26CB3
    restore()
    const stats = restore.lifecycleStatsOf()
    if (stats.openOwned || stats.requireOwned || stats.deepOwned) throw new Error('PROFILE-LIFECYCLE own layers not restored') //#FSP:26D7E
    if (stats.patched.open || stats.patched.require || stats.patched.deep) throw new Error('PROFILE-LIFECYCLE PATCHED not cleared') //#FSP:26E13
    if (proto.open !== hostOpen) throw new Error('PROFILE-LIFECYCLE open not host implementation') //#FSP:26E7A
    if (proto.requireStoredLog !== hostRequire) throw new Error('PROFILE-LIFECYCLE requireStoredLog not host implementation') //#FSP:26EF9
    if (proto.readStoredLog !== hostDeep) throw new Error('PROFILE-LIFECYCLE readStoredLog not host implementation') //#FSP:26F7E
    // ## 幂等（issue #18）：第二次 restore 必须是 no-op，不能把已还原层记成 skippedOuter，
    // 也不能二次触发 SHELLCACHE-STATS-DISARM-SKIP（disarm 第二次会返回 false）。
    const skippedAfterFirst = stats.skippedOuter
    restore()
    const statsSecond = restore.lifecycleStatsOf()
    if (statsSecond.skippedOuter !== skippedAfterFirst) {
      throw new Error('PROFILE-LIFECYCLE second restore changed skippedOuter ' + String(skippedAfterFirst) + '->' + String(statsSecond.skippedOuter)) //#FSP:2715C
    }
    if (statsSecond.openOwned || statsSecond.requireOwned || statsSecond.deepOwned) throw new Error('PROFILE-LIFECYCLE second restore re-claimed a layer') //#FSP:27253
  }
  // B：open 被外层（append guard）包住——不早退、不拆外层，其它两层仍可还原。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const restore = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const profileOpen = proto.open
    const outerOpen = async function outerOpen() { return { via: 'outer-open' } }
    proto.open = outerOpen
    restore()
    const stats = restore.lifecycleStatsOf()
    if (proto.open !== outerOpen) throw new Error('PROFILE-LIFECYCLE restore removed outer open') //#FSP:27500
    if (proto.requireStoredLog !== hostRequire) throw new Error('PROFILE-LIFECYCLE requireStoredLog skipped due to outer open') //#FSP:2757D
    if (proto.readStoredLog !== hostDeep) throw new Error('PROFILE-LIFECYCLE readStoredLog skipped due to outer open') //#FSP:27604
    if (stats.patched.open || stats.patched.require || stats.patched.deep) throw new Error('PROFILE-LIFECYCLE PATCHED not cleared with outer open') //#FSP:276A9
    if (stats.skippedOuter < 1) throw new Error('PROFILE-LIFECYCLE skippedOuter not counted') //#FSP:2771F
    // 外层撤掉 → 暴露 profile 残余层：必须直通宿主（不再计时/走壳）。
    const revealed = proto.open
    proto.open = profileOpen
    const out = await proto.open.call(persistence, 's1', 'read')
    if (out === null || typeof out !== 'object' || out.via !== 'host-open') {
      throw new Error('PROFILE-LIFECYCLE residual open did not pass through host implementation') //#FSP:2789E
    }
    void revealed
  }
  // C：旧实例 stop 跳过外层后，外层被撤、暴露出旧 profile 包装（PATCHED 已删）；
  // 新实例必须沿 PROFILE_ORIGINAL 标记解包到宿主，最终 restore-to-host（issue #18）。
  {
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const restore1 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const staleOpen = proto.open
    const outerOpen = async function outerOpen() { return { via: 'outer-open' } }
    proto.open = outerOpen
    restore1()
    // append guard 撤掉后，profile 旧包装被写回（stale，PATCHED 已被删）。
    proto.open = staleOpen
    const restore2 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    restore2()
    if (proto.open !== hostOpen) throw new Error('PROFILE-LIFECYCLE reinstall did not restore open to host') //#FSP:27C92
    if (proto.requireStoredLog !== hostRequire) throw new Error('PROFILE-LIFECYCLE reinstall did not restore requireStoredLog to host') //#FSP:27D1B
    if (proto.readStoredLog !== hostDeep) throw new Error('PROFILE-LIFECYCLE reinstall did not restore readStoredLog to host') //#FSP:27DAA
  }
  // D（issue #19）：memo-budget + profile，「新 apply → 旧 cleanup → 新 stop」；
  // 新 profile 安装必须沿统一语义键剥掉旧 memo/profile 包装，最终各方法回宿主。
  {
    const memo = await import('./memo-budget.js')
    const { proto, persistence } = make()
    const hostOpen = proto.open
    const hostRequire = proto.requireStoredLog
    const hostDeep = proto.readStoredLog
    const m1 = memo.installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const p1 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const m2 = memo.installMemoBudget({ persistence, diag: () => {}, budgetBytes: 1 << 20 })
    const p2 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    m1.stop()
    p1()
    p2()
    m2.stop()
    if (proto.open !== hostOpen) throw new Error('PROFILE-LIFECYCLE cross memo: open not host') //#FSP:2815E
    if (proto.requireStoredLog !== hostRequire) throw new Error('PROFILE-LIFECYCLE cross memo: requireStoredLog not host') //#FSP:281DA
    if (proto.readStoredLog !== hostDeep) throw new Error('PROFILE-LIFECYCLE cross memo: readStoredLog not host') //#FSP:2825C
  }
  // E（issue #21）：open/require 的 await 期间 stop → resolve 后不得再 instrumentHandle/
  // 记旧 cycle；结果必须原样返回。
  {
    const originalRead = function hostRead() { return 'read' }
    const handle = { id: 's1', read: originalRead }
    let resolveOpen
    const proto = {
      open() { return new Promise((resolve) => { resolveOpen = () => resolve(handle) }) },
      requireStoredLog() { return { status: 'current', events: [], revision: 'r' } },
      readStoredLog() { return { status: 'current', events: [], revision: 'r' } },
    }
    const persistence = Object.create(proto)
    const restore1 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const pendingOpen = proto.open.call(persistence, 's1', 'write')
    restore1()
    resolveOpen()
    const opened = await pendingOpen
    if (opened !== handle) throw new Error('PROFILE-LIFECYCLE open await stop changed result') //#FSP:2861D
    const readDesc = Object.getOwnPropertyDescriptor(handle, 'read')
    if (readDesc !== undefined && readDesc.value !== originalRead) {
      throw new Error('PROFILE-LIFECYCLE open instrumented after stop') //#FSP:286FE
    }
    let resolveRequire
    const stored = { status: 'current', events: [], revision: 'r' }
    proto.requireStoredLog = function requireAsync() { return new Promise((resolve) => { resolveRequire = () => resolve(stored) }) }
    const restore2 = installProfile({ persistence, diag: () => {}, thresholdMs: 200 })
    const pendingRequire = proto.requireStoredLog.call(persistence, 's1')
    restore2()
    resolveRequire()
    const required = await pendingRequire
    if (required !== stored) throw new Error('PROFILE-LIFECYCLE require await stop changed result') //#FSP:2893F
  }
  // F（issue #21）：liveProfileTarget 自指/成环/超深 → host 或唯一错误码，绝不返回 stopped 节点。
  {
    const host = function hostTarget() { return 'host' }
    const self = function stoppedSelf() {}
    self[WRAPPER_STOPPED] = true
    self[SEMANTIC_ORIGINAL] = self
    self[SEMANTIC_HOST] = host
    if (liveProfileTarget(self) !== host) throw new Error('PROFILE-LIFECYCLE self-cycle did not fall back to host') //#FSP:28B08
    const a = function stoppedA() {}
    const b = function stoppedB() {}
    for (const node of [a, b]) { node[WRAPPER_STOPPED] = true; node[SEMANTIC_HOST] = host }
    a[SEMANTIC_ORIGINAL] = b
    b[SEMANTIC_ORIGINAL] = a
    if (liveProfileTarget(a) !== host) throw new Error('PROFILE-LIFECYCLE two-node cycle did not fall back to host') //#FSP:28C66
    const chain = []
    for (let index = 0; index < 70; index += 1) {
      const node = function stoppedChain() {}
      node[WRAPPER_STOPPED] = true
      node[SEMANTIC_HOST] = host
      node[SEMANTIC_ORIGINAL] = index === 0 ? host : chain[index - 1]
      chain.push(node)
    }
    if (liveProfileTarget(chain[69]) !== host) throw new Error('PROFILE-LIFECYCLE deep chain did not stop at host') //#FSP:28E0C
    const dead = function stoppedDead() {}
    dead[WRAPPER_STOPPED] = true
    let deadCode
    try { liveProfileTarget(dead) } catch (error) { deadCode = error?.code }
    if (deadCode !== 'SFP-LIVE-TARGET-UNRESOLVED') throw new Error('PROFILE-LIFECYCLE unresolved node did not fail closed: ' + String(deadCode)) //#FSP:28F3B
  }
  return { ownRestored: true, outerKept: true, othersRestored: true, residualPassThrough: true, reinstallToHost: true }
}

/**
 * 给 session-query 的 surface 读取装计时。
 *
 * 这些方法内部逐个调用 `snapshotSessionEvent()`，而它的实现是
 * `adoptSessionEvent(structuredClone(event))`——每个事件一次深拷贝。
 * 采样显示这一项累计 3893 ms，是首屏之后卡顿的主要嫌疑。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {(line: string) => void} options.diag - 诊断行输出。
 * @param {number | undefined} options.thresholdMs - 超过多少毫秒才记录。
 * @returns {() => void} 还原函数。
 */
export function installQueryProbe({ sessionQuery, diag, thresholdMs }) {
  const proto = prototypeWith(sessionQuery, 'readSurface')
    ?? prototypeWith(sessionQuery, 'readSession')
  if (proto === undefined) {
    diag(`QUERY-SKIP readSurface/readSession not found on ${typeName(sessionQuery)}`) //#FSP:2936E
    return () => {}
  }

  clearPrevious(proto)

  // 模块级上报出口绑定到本次安装的 diag（noteSuppressed / emitSuppressedStats 用）。
  suppressedDiagSink = diag
  const threshold = typeof thresholdMs === 'number' && thresholdMs > 0
    ? thresholdMs
    : DEFAULT_THRESHOLD_MS

  /** 待包装的方法名：都会走 snapshotSessionEvent 的逐个克隆。 */
  const METHODS = ['readSurface', 'readSession', 'readEvent', 'traceEvent', 'listEvents', 'listSessions']
  const installed = []

  for (const method of METHODS) {
    const own = prototypeWith(sessionQuery, method)
    if (own === undefined || typeof own[method] !== 'function') continue
    const original = own[method]

    function timed(...args) {
      const start = now()
      const result = original.apply(this, args)
      if (result === null || typeof result !== 'object' || typeof result.then !== 'function') {
        report(method, start, undefined, threshold, diag)
        return result
      }
      return result.then(
        (value) => {
          report(method, start, value, threshold, diag)
          return value
        },
        (error) => {
          report(method, start, undefined, threshold, diag, true)
          throw error //#FSP:29898
        },
      )
    }

    define(own, method, timed)
    installed.push({ proto: own, method, original, timed })
  }

  if (installed.length === 0) {
    diag(`QUERY-SKIP no methods installed on ${typeName(sessionQuery)}`) //#FSP:2994F
    return () => {}
  }

  diag(`QUERY-ARMED ${installed.map(item => item.method).join('/')}`) //#FSP:299BC

  /** 还原。 */
  function restore() {
    for (const item of installed) {
      // 只有当前方法仍是自己装上去的那层包装时才还原：外层若又包了一层
      // （如 query-fast），直接写回 original 会把它拆掉。
      if (item.proto[item.method] !== item.timed) continue
      define(item.proto, item.method, item.original)
    }
    // HMR 迟到 cleanup：只清自己那一代的 marker；新实例接管后这里不得删新 marker。
    if (proto[PATCHED] === restore) delete proto[PATCHED]
  }

  proto[PATCHED] = restore
  return restore
}

/**
 * 输出一次 query 方法调用的耗时。
 * @param {string} method - 方法名。
 * @param {number} start - 起始时刻。
 * @param {unknown} value - 返回值。
 * @param {number} threshold - 阈值。
 * @param {(line: string) => void} diag - 输出。
 * @param {boolean | undefined} failed - 是否以异常结束。
 */
function report(method, start, value, threshold, diag, failed) {
  try {
    const totalMs = now() - start
    if (totalMs < threshold) return
    const count = Array.isArray(value?.events) ? value.events.length : undefined
    diag( //#FSP:29E94
      `QUERY ${method} ${totalMs.toFixed(0)}ms`
      + (count === undefined ? '' : ` events=${count}`)
      + (failed === true ? ' failed' : ''),
    )
  } catch (error) {
    noteSuppressed('QUERY-PROBE-PATCH', error)
    // 诊断失败不影响读取。
  }
}
