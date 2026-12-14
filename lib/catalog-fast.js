/**
 * 子智能体目录快捷路径：命中投影缓存时不再整份解码父会话。
 *
 * ## 问题（2026-12-04 实测）
 *
 * `dsh-subagent/lib/types/list-children.js` 的 `listChildren` 只做一件事：
 *
 *     const parent = await query.observeSession(parentSessionId, { signal })
 *     const entries = parent.projections?.values.subagentCatalog
 *
 * 它只读 `projections`，一个事件都不碰。但 `observeSession` 的路径是
 *
 *     acquire() → cachedEntry() 未命中 → loadSource()   ← 整份解码
 *               → sessions.prepare(seed)                ← 建完整 Session
 *               → preparedProjections(entry)            ← 再 fold 出投影
 *
 * `listDescendants` 对每个后代节点都要 `readChildren(entry.id)`，所以一棵
 * 240 个后代的树 = 240 次完整解码。实测父会话 `6e78a916`：
 *
 *   43.5 MB 压缩 / 82,444 行 / 解压 156 MB / 解压 3.6 s + parse 1.6 s
 *   峰值堆 +342 MB，其中真正需要的 `subagent/catalog` 事件只有 240 条（0.291%）
 *
 * ## 已验证的事实
 *
 * 1. 磁盘投影缓存 `session_projcache/sessions/session-<id>.json` 的
 *    `record.rows.subagentCatalog.val` 就是宿主折叠好的 `{head, inheritedEventCount}`，
 *    `head` 是 chunkedList（每块 64 条）。
 * 2. 独立进程按宿主语义重算 `6e78a916` 得到 240 条，与缓存**逐条对比 240/240 完全一致**。
 * 3. `subagentCatalog` 有 `wire` 定义（`catalog.js` 末尾 `wire: { viewSchema, view }`），
 *    所以它不会被 `viewCheckpoint` 的 `def.wire === undefined` 过滤掉。
 *
 * ## 注入点选择（两次失败后的结论）
 *
 * - 第一次替换 `SessionObservationReader.read()`：13 个调用方共用，失败。
 * - 第二次包装导出的 `listChildren` 函数：ESM 命名空间只读，且同文件内是词法绑定，无效。
 *
 * 本次选 `SessionQueryEngine.prototype.observeSession`：宿主全部以
 * `ctx.sessionQuery.observeSession(...)` 这种**属性访问**调用（10 处已核对），
 * 所以替换原型方法必然生效。
 *
 * 且只在**调用栈里出现 list-children 模块**时走快捷路径，其余调用方拿到的一律是
 * 原实现 —— 这与前两次「替换公共入口」有本质区别。
 *
 * ## 返回对象的形状
 *
 * `listChildren` 只用 `parent.projections?.values.subagentCatalog`，所以命中时返回
 * 一个**只有 projections 的对象**。为了不让形状差异变成隐患，同时提供：
 *   - `projections`：与宿主 view 完全一致的结果
 *   - `header` / `inheritedEventCount` / `cursor` / `revision`：从 stat 与缓存行填
 *   - `events`：getter，读到就抛错（白名单外拿不到这个对象，读到说明有新的调用点）
 *   - `retain()` / `[Symbol.dispose]()`：与宿主 lease 同名，no-op
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** 打补丁标记。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.catalogFastPath')

/** chunkedList 每块容量，与 `@deepseek-ai/dsh-chunked-list` 一致。 */
const CHUNK_CAPACITY = 64

// ==================== 被吞异常的显式记录（SFP-CATCH-SUPPRESSED） ====================
//
// ## 为什么必须有
//
// `observeSession` 包装里「按 id 取活动 Session」那一步抛错时，旧写法
// `catch { liveSession = undefined }` 与「确实没有活动会话」完全同形。后果不是崩溃
// 而是**静默用旧数据**：
//
//   - 取不到 live 会话 → 直接读磁盘投影缓存 → 缓存里是**上一次落盘时**的
//     `subagentCatalog`，刚新增、还没刷进缓存的子代理会被漏掉（列表静默变短）；
//   - 反过来，如果 live 会话其实存在而取值抛错，本应"保守退回原实现"的那条
//     分支也永远不会走到。
//
// 行格式与 `lib/profile.js` 的 `noteSuppressed` 一致：
//
//     SFP-CATCH-SUPPRESSED code=<模块>.<语义> total=<本模块该码次数> global=<全仓次数> detail=<msg>
//
// 计数进两处：本模块 `CATCH_SUPPRESSED`（汇总行 `supp=` 用）+ `lib/profile.js`
// 定义的全局共享表（`Symbol.for('dsh.sessionFirstpaint.suppressedErrors')`）。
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

/**
 * 展开宿主的 chunkedList（`{values, previous}` 链）。
 *
 * 与 `dsh-chunked-list` 的 `iterateChunkedList` 同语义：
 * 沿 `previous` 回溯收集各块，再反转成插入顺序。
 *
 * @param {object | undefined} head - 链头。
 * @returns {object[]} 按插入顺序的值。
 */
function iterateChunkedList(head) {
  if (head === null || typeof head !== 'object') return []
  const chunks = []
  for (let chunk = head; chunk !== undefined && chunk !== null; chunk = chunk.previous) {
    chunks.push(chunk)
  }
  const out = []
  for (const chunk of chunks.reverse()) {
    if (Array.isArray(chunk.values)) out.push(...chunk.values)
  }
  return out
}

/**
 * 把缓存里的状态转成宿主 `view` 的输出形状。
 *
 * 宿主 `subagentCatalogEntries`：
 *   `{ version, childId, childCreatedAt, ...descriptor }` → `{ id, createdAt, ...descriptor }`
 *
 * @param {object | undefined} state - `{ head, inheritedEventCount }`。
 * @returns {object[]} entries。
 */
function toEntries(state) {
  const entries = []
  for (const data of iterateChunkedList(state?.head)) {
    if (data === null || typeof data !== 'object') continue
    const { version: _version, childId, childCreatedAt, ...descriptor } = data
    entries.push({ id: childId, createdAt: childCreatedAt, ...descriptor })
  }
  return entries
}

/**
 * 默认投影缓存目录。
 * @returns {string} 目录路径。
 */
function defaultCacheDir() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'session_projcache', 'sessions')
}

/**
 * 判断当前调用栈是否来自 `list-children`（唯一只需要 catalog 的调用方）。
 * @returns {boolean} 命中时 true。
 */
function fromListChildren() {
  const stack = new Error().stack
  if (typeof stack !== 'string') return false
  // 宿主有两份等价实现：
  //   dsh-subagent/lib/index.js               ← 打包后的主入口，运行时通常走这里
  //   dsh-subagent/lib/types/list-children.js ← 源码形态
  // 两者都只读 `projections.values.subagentCatalog`，需要同时匹配。
  if (stack.includes('list-children.js')) return true
  // index.js 里的实现：V8 的调用栈会带函数名，形如
  //   `at listChildren (node_modules/@deepseek-ai/dsh-subagent/lib/index.js:2453:...)`
  // 所以「栈里有 listChildren 且来自 dsh-subagent」即可精确命中，
  // 不会误判成同文件里的其他函数。
  return /at\s+(?:async\s+)?listChildren\b/.test(stack) && stack.includes('dsh-subagent')
}

/**
 * 安装子智能体目录快捷路径。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery`（`SessionQueryEngine` 实例）。
 * @param {object | undefined} [options.sessions] - `ctx.sessions`（可选，用于在 live 态退回原实现）。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {string | undefined} options.cacheDir - 覆盖缓存目录（测试用）。
 * @returns {() => void} 卸载函数。
 */
export function installCatalogFastPath({ sessionQuery, sessions, diag, cacheDir }) {
  if (sessionQuery === undefined || sessionQuery === null) {
    diag('CATFAST-SKIP sessionQuery 不可用') //#FSP:02672
    return () => {}
  }
  let proto = Object.getPrototypeOf(sessionQuery)
  while (proto !== null && typeof proto.observeSession !== 'function') {
    proto = Object.getPrototypeOf(proto)
  }
  if (proto === null) {
    diag('CATFAST-SKIP observeSession-not-found') //#FSP:02787
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.observeSession
  const stats = { hits: 0, passes: 0, missNoFile: 0, missShape: 0, missNoCatalog: 0, errors: 0 }
  let dirCache
  let dirAt = 0
  /**
   * 取缓存目录（60 秒内复用）。
   * @returns {string} 目录。
   */
  function dir() {
    const now = Date.now()
    if (dirCache === undefined || now - dirAt > 60_000) {
      dirCache = typeof cacheDir === 'string' && cacheDir !== '' ? cacheDir : defaultCacheDir()
      dirAt = now
    }
    return dirCache
  }

  /**
   * 读缓存文件里的 catalog 状态。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {{state: object, ver: number, seq: number} | undefined} 可用时返回。
   */
  function readCached(sessionId) {
    // 缓存文件名就是 session id 原样（storage-domain 的 per-record 规则是
    // `<table>/<key>.json`）。而 DSH 的 session id 有两种形态：
    //   `0048592f-417d-...`         不带前缀
    //   `session-<redacted>-63ad-...`  带前缀（磁盘目录名也是这个）
    // 实测两种同时存在（1,888 个不带 / 184 个带），所以两种都要试。
    const candidates = sessionId.startsWith('session-')
      ? [sessionId]
      : [sessionId, `session-${sessionId}`]
    let raw
    for (const name of candidates) {
      try {
        raw = readFileSync(join(dir(), `${name}.json`), 'utf8')
        break
      } catch {
        // 试下一个候选名
      }
    }
    if (raw === undefined) return undefined
    try {
      const parsed = JSON.parse(raw)
      const row = parsed?.record?.rows?.subagentCatalog
      if (row === undefined || row === null) return undefined
      // 版本必须与宿主的 stateVersion 一致（catalog 的 stateVersion 为 6）。
      if (row.ver !== 6) return undefined
      const state = row.val
      if (state === null || typeof state !== 'object') return undefined
      return { state, ver: row.ver, seq: typeof row.seq === 'number' ? row.seq : -1 }
    } catch {
      return undefined
    }
  }

  /**
   * 包装后的 observeSession：只在 list-children 调用且缓存命中时短路。
   *
   * @param {string} sessionId - 会话 id。
   * @param {object | undefined} options - 原参数。
   * @returns {Promise<object>} 观察结果。
   */
  async function observeSession(sessionId, options) {
    if (!fromListChildren()) {
      stats.passes += 1
      return original.call(this, sessionId, options)
    }
    // live 会话内存中可能刚新增尚未刷新到磁盘 projcache 的子代理，
    // 磁盘缓存对它是过期的，保守退回原实现读内存态。
    let liveSession
    try {
      const store = sessions ?? this?.ctx?.sessions ?? this?._ctx?.sessions
      liveSession = store?.get?.(sessionId)
    } catch (error) {
      // ## 静默用旧数据（最危险方向）
      //
      // 取不到 live 会话 → 继续读磁盘投影缓存。缓存是**上一次落盘时**的快照，
      // 刚新增、尚未刷进缓存的子代理会从列表里**静默消失**；而"取值抛错"与
      // "确实没有活动会话"从此不可区分。
      noteSuppressed('catalogfast.live-session-probe', error, diag)
      liveSession = undefined
    }
    if (liveSession !== undefined) {
      stats.passes += 1
      return original.call(this, sessionId, options)
    }
    const signal = options?.signal
    signal?.throwIfAborted()
    try {
      const cached = readCached(sessionId)
      if (cached === undefined) {
        stats.missNoFile += 1
        return original.call(this, sessionId, options)
      }
      const entries = toEntries(cached.state)
      // 空目录说明这个会话没有派生子会话；这与宿主结果一致，但为了不误判
      // 「缓存为空」和「缓存损坏」，只有 head 存在时才短路。
      if (cached.state.head === undefined || cached.state.head === null) {
        if (entries.length === 0) {
          stats.hits += 1
          return makeLease(sessionId, cached, entries)
        }
        stats.missShape += 1
        return original.call(this, sessionId, options)
      }
      stats.hits += 1
      return makeLease(sessionId, cached, entries)
    } catch (error) {
      stats.errors += 1
      diag(`CATFAST-ERROR ${sessionId} ${String(error)}`) //#FSP:03916
      return original.call(this, sessionId, options)
    }
  }

  /**
   * 构造只带 projections 的观察结果。
   *
   * @param {string} sessionId - 会话 id。
   * @param {{state: object, ver: number, seq: number}} cached - 缓存。
   * @param {object[]} entries - catalog 条目。
   * @returns {object} 结果对象。
   */
  function makeLease(sessionId, cached, entries) {
    let disposed = false
    return {
      source: 'prepared',
      header: { id: sessionId },
      inheritedEventCount: typeof cached.state.inheritedEventCount === 'number'
        ? cached.state.inheritedEventCount
        : 0,
      /** 白名单外的调用方拿不到这个对象；读到说明有新的调用点，必须报错。 */
      get events() {
        throw new Error( //#FSP:03C53
          `catalog-only observation of "${sessionId}" has no events;`
          + ' this caller is not list-children — remove it from the fast path',
        )
      },
      cursor: cached.seq,
      projections: { asOfSeq: cached.seq, values: { subagentCatalog: entries } },
      retain: () => makeLease(sessionId, cached, entries),
      [Symbol.dispose]: () => {
        disposed = true
      },
      /** 供诊断读取，不影响宿主语义。 */
      get __catalogFastPathDisposed() {
        return disposed
      },
    }
  }

  Object.defineProperty(proto, 'observeSession', {
    value: observeSession,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.hits === 0 && stats.errors === 0 && stats.missNoFile === 0 && stats.missShape === 0) return
    diag( //#FSP:03FB9
      `CATFAST hits=${stats.hits} pass=${stats.passes} noFile=${stats.missNoFile}`
      + ` shape=${stats.missShape} err=${stats.errors}`
      // 被吞异常（live session 取值失败等）：>0 说明本窗口有过"用旧数据"的时刻。
      + ` supp=${suppressedTotal()}`,
    )
    // 输出后清零，否则 60 秒窗口内的累计值会一直重复打印同一个数字。
    stats.hits = 0
    stats.passes = 0
    stats.missNoFile = 0
    stats.missShape = 0
    stats.errors = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  const restore = () => {
    clearInterval(timer)
    if (proto.observeSession !== observeSession) return
    Object.defineProperty(proto, 'observeSession', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
  }
  proto[PATCHED] = restore
  diag('CATFAST-ARMED subagent catalog fast path') //#FSP:04348
  return restore
}
