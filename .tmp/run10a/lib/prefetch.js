/**
 * 首屏预缓存：把「未归档普通会话」的尾部窗口先在内存里备好。
 *
 * 动机（实测数据）：
 *   冷开时 `SessionController.follow` 要先 stat + 尾部读才能出首屏，
 *   线上实测 `stat=12~184ms` + `read=100~1004ms`。
 *   `read` 那一部分完全可以在空闲时预先算好，因为它只依赖文件内容。
 *
 * 范围（实测统计）：
 *   全部 835 个会话里 741 个是 subagent，剩下 94 个普通会话中 65 个已归档，
 *   真正需要缓存的只有 29 个未归档普通会话（合计 354 MB）。
 *
 * 单条代价（实测）：
 *   读 64 KB 尾部窗口 → 平均实际读 43 KB、解码 2 ms、中位拿到 4 条消息，
 *   99% 的会话都能凑出首屏。每条快照中位 5.4 KB、p90 34 KB、最大 520 KB。
 *   29 个合计不到 1 MB。
 *
 * 安全边界：
 *   - 缓存键用 `stat` 的 revision，文件一变就失效，不会给旧内容；
 *   - 只缓存「尾部窗口」，不含 projections，与原尾部读的产物同构；
 *   - 内存上限可配，超出按最近最少使用淘汰；
 *   - 生成过程逐个 await，绝不连续占住主线程。
 */

import { statSync } from 'node:fs'

import { readTailEventsFromFile } from './tail-read.js'

/** 缓存条目的默认内存上限（字节）。与 README 默认 8192 KB 对齐，容纳更多最近活跃会话。 */
const DEFAULT_BUDGET_BYTES = 8 * 1024 * 1024

/** 每个会话默认保留多少条消息的快照。 */
const DEFAULT_MESSAGES = 2

/** 启动后延迟多久开始预热，避开启动高峰。 */
const DEFAULT_DELAY_MS = 30000

/**
 * 单条快照的大小上限。
 *
 * 256 KB 是按「预热只取 5 条消息」估的，但 v68 之后预热改走与冷开一致的
 * 轮次窗口（3 轮），实测这些窗口 384 KB ~ 1.33 MB，于是 42 个目标里
 * 35 个被判 oversized 丢掉，大文件全部落回现场尾部读（73~266 ms）。
 *
 * 放到 3 MB：实测最大的 3 轮窗口约 1.33 MB，留一倍余量；
 * 配合把预算提到 8 MB，仍能放下 4~6 个大会话。
 * 极端会话（单个 tool/call 参数 25000 字符那种，实测 8.5 MB）依旧不缓存。
 */
const ENTRY_MAX_BYTES = 3 * 1024 * 1024

/** 预热期间每处理完一个会话就让出一次，避免连续占住主线程。 */
const YIELD_EVERY = 1

/**
 * 预热链路统一的显式结果形状。
 *
 * 预热是**尽力而为的旁路**：`warm()` 跑在 `setTimeout` 的 `void` 上，抛出就是
 * unhandledRejection，所以这里**不能抛**。但也**不许**再用 `undefined` / `-1`
 * 两种失败哨兵让调用方分不清「文件不可读」与「时间是 0」——统一成
 * `{ok:true,…}` / `{ok:false,reason}`，同一原因一个原因码，并各自计数进
 * `PREFETCH done` 聚合行。
 *
 * @typedef {{ok: true, key: string} | {ok: false, reason: string}} RevisionResult
 * @typedef {{ok: true, mtimeMs: number} | {ok: false, reason: string}} MtimeResult
 * @typedef {{ok: true, placed: boolean} | {ok: false, reason: string}} BuildResult
 */

/**
 * 用「路径 + 大小 + mtime」做缓存键。
 *
 * 与 `sessionPersistence.stat` 的 revision 同源（都是文件身份），
 * 但这里只需要判断「文件变没变」，本地 stat 就够了，不必走服务层。
 * @param {string} path - 日志文件路径。
 * @returns {RevisionResult} 显式结果；读不到时 `{ok:false, reason:'PREFETCH-STAT-REVISION-FAIL'}`。
 */
function revisionOf(path) {
  try {
    const info = statSync(path)
    return { ok: true, key: `${info.size}:${info.mtimeMs}:${info.ino}` }
  } catch {
    return { ok: false, reason: 'PREFETCH-STAT-REVISION-FAIL' }
  }
}

/**
 * 读文件的最后修改时间，用于给预热目标排序。
 *
 * 不用 `persistence.list()` 的顺序：实测它按 session id 升序返回，
 * 照序构建 + 预算淘汰，最后留下的是 id 最大的一批随机会话，
 * 用户常用的那几个反而全被淘汰（实测 42 个目标只驻留 13 个，
 * 30e4ed5c / 67aa8cad / a84d0598 / 6e78a916 全部在中间被挤掉）。
 *
 * @param {string} path - 日志文件路径。
 * @returns {MtimeResult} 显式结果；读不到时 `{ok:false, reason:'PREFETCH-STAT-MTIME-FAIL'}`。
 */
function mtimeOf(path) {
  try {
    return { ok: true, mtimeMs: statSync(path).mtimeMs }
  } catch {
    return { ok: false, reason: 'PREFETCH-STAT-MTIME-FAIL' }
  }
}

/**
 * 让出一次主线程。
 * @returns {Promise<void>} 下一个宏任务。
 */
function yieldOnce() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * 安装首屏预缓存。
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {object | undefined} options.workspaceRegistry - `ctx.workspaceRegistry`，用于排除归档会话。
 * @param {object | undefined} options.projectionCache - `ctx.sessionProjectionCache`，取整份会话的投影基线。
 * @param {() => number} options.maxMessages - 返回每条快照保留的消息条数。
 * @param {() => number} [options.turnWindow] - 返回首屏窗口的轮数（0 表示按消息数截断）。
 * @param {() => number} [options.turnMinMessages] - 窗口消息数不足时再往前多吃一轮的阈值。
 * @param {() => number} [options.turnMaxTurns] - 最多吃到的轮数。
 * @param {(line: string) => void} options.diag - 输出。
 * @param {number | undefined} options.budgetBytes - 内存上限。
 * @param {number | undefined} options.delayMs - 启动后延迟多久预热。
 * @returns {{ lookup: Function, stop: Function, stats: Function }} 缓存接口。
 */
export function installPrefetch({
  persistence,
  workspaceRegistry,
  projectionCache,
  maxMessages,
  turnWindow,
  turnMinMessages,
  turnMaxTurns,
  diag,
  budgetBytes,
  delayMs,
}) {
  /** path → { key, snapshot, bytes, at } */
  const cache = new Map()
  let usedBytes = 0
  let stopped = false
  let timer
  let hits = 0
  let misses = 0
  let built = 0
  let oversized = 0
  let buildMs = 0
  /** 失败/降级计数：按原因分别记，全部进 `PREFETCH done` 聚合行。 */
  let statRevisionFail = 0
  let statMtimeFail = 0
  let readThrow = 0
  let readNoTail = 0
  let listThrow = 0
  let buildThrow = 0
  let projectionThrow = 0
  let archivedUnreadable = 0
  let serveUnverified = 0

  const budget = typeof budgetBytes === 'number' && budgetBytes > 0
    ? budgetBytes
    : DEFAULT_BUDGET_BYTES
  const delay = typeof delayMs === 'number' && delayMs >= 0 ? delayMs : DEFAULT_DELAY_MS

  /**
   * 判断一个会话是否应该被缓存：正常会话且未归档。
   *
   * **只排除 `origin: 'subagent'`**，不排除 `parentSession`：
   * 带 `parentSession` 且 `isSeeded: true` 的是 **fork 出来的会话**
   * （用户从某会话分叉继续），它会出现在侧栏、能被点开，是正常会话。
   * 之前把 `parentSession !== undefined` 也当排除条件，导致 fork 会话
   * 全部漏出预热范围——实测一个 20 MB 的 fork 会话就是这样 MISS 的。
   * @param {object} record - `persistence.list()` 的条目。
   * @returns {boolean} 是否缓存。
   */
  function eligible(record) {
    const header = record?.header
    if (header === undefined || header === null) return false
    if (header.origin === 'subagent') return false
    const location = record.location
    if (typeof location?.path !== 'string') return false
    if (!location.path.endsWith('.jsonl.zstd')) return false
    // 归档会话不预热：用户不常打开它们，留着内存给常用的。
    try {
      const archived = workspaceRegistry?.archivedSessionIds
      if (archived !== undefined && archived !== null) {
        const id = header.id
        for (const entry of archived) {
          if (entry === id) return false
        }
      }
    } catch {
      // 拿不到归档状态 ≠ 未归档：这是降级（可能多缓存几个归档会话），必须计数留痕。
      archivedUnreadable += 1
      diag( //#FSP:01F85
        `PREFETCH-DEGRADED reason=PREFETCH-ARCHIVED-UNREADABLE [PR01F85]`
        + ` id=${typeof header.id === 'string' && header.id !== '' ? header.id : 'unknown'}`
        + ' assume=not-archived at=lib/prefetch.js:eligible',
      )
    }
    return true
  }

  /**
   * 预算内放入一条。
   *
   * 这里是「放不下就**拒绝**」，不是「放不下就淘汰最早插入的那条」。
   *
   * 淘汰式在预热里会做无用功：42 个目标全都构建（实测 5.5 s、`built=42/42`），
   * 然后一条条把先插入的挤出去，最终只剩 11 条。虽然预热现在按 mtime 从新到旧
   * 排序、被挤掉的是最旧的，结果侥幸正确，但代价是白解码 31 个会话。
   * 改成拒绝后，`build()` 返回 false，`warm()` 立刻停，只解码真正要留的那些。
   *
   * 单条大于整份预算时仍允许进（`cache.size === 0`），否则缓存永远是空的。
   *
   * @param {string} path - 缓存键。
   * @param {object} entry - 缓存条目。
   * @returns {boolean} 是否放进了缓存。
   */
  function put(path, entry) {
    const existing = cache.get(path)
    if (existing !== undefined) usedBytes -= existing.bytes
    if (usedBytes + entry.bytes > budget && cache.size > 0) {
      if (existing !== undefined) {
        cache.delete(path)
      }
      return false
    }
    cache.set(path, entry)
    usedBytes += entry.bytes
    while (usedBytes > budget && cache.size > 1) {
      // Map 保持插入顺序，第一条就是最久未使用（lookup 会重新 set）。
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined || oldestKey === path) break
      const oldest = cache.get(oldestKey)
      if (oldest !== undefined) usedBytes -= oldest.bytes
      cache.delete(oldestKey)
    }
    return true
  }

  /**
   * 为一个会话构建首屏快照。
   *
   * 单条体积有上限：实测个别会话的尾部窗口会因为超长的 tool/call 参数
   * 飙到 8.5 MB（一条 tool/call 的参数就有 25000 字符），
   * 那一条就吃掉整个预算、把其余会话全淘汰掉。所以超过上限的会话直接不缓存，
   * 让它走原来的尾部读——只损失那一个会话的加速，不影响其余 28 个。
   * @param {object} record - `persistence.list()` 的条目。
   * @returns {Promise<BuildResult>} 显式结果；`{ok:true, placed:false}` 表示预算已满需停止预热，
   *   `{ok:false, reason}` 表示本会话预热失败（已计数，继续下一个）。
   */
  async function build(record) {
    const path = record.location.path
    const revision = revisionOf(path)
    if (revision.ok !== true) {
      statRevisionFail += 1
      diag( //#FSP:02A40
        `PREFETCH-SKIP reason=${revision.reason}`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} at=lib/prefetch.js:build`,
      )
      return { ok: false, reason: revision.reason }
    }
    const existing = cache.get(path)
    if (existing !== undefined && existing.key === revision.key) return { ok: true, placed: true }

    const start = performance.now()
    let tail
    try {
      // 必须与冷开走同一套窗口参数：之前只传 maxMessages，
      // 于是预取窗口按「消息数硬截」切在某轮中间，冷开命中缓存后
      // 客户端看到的是半轮 + 缺 turn/start 的残片（实测 25 条 vs 应有的 435 条）。
      tail = await readTailEventsFromFile({
        path,
        maxMessages: maxMessages(),
        turnWindow: typeof turnWindow === 'function' ? turnWindow() : 0,
        turnMinMessages: typeof turnMinMessages === 'function' ? turnMinMessages() : 0,
        turnMaxTurns: typeof turnMaxTurns === 'function' ? turnMaxTurns() : 0,
      })
    } catch (error) {
      // 尾部读抛错（含 tail-read 的 `TAIL-FRAME-DECODE-*`）：显式失败，不许当成功。
      readThrow += 1
      diag( //#FSP:02F22
        `PREFETCH-SKIP reason=PREFETCH-READ-THROW [PR02F22]`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:build',
      )
      return { ok: false, reason: 'PREFETCH-READ-THROW [PR02F22]' }
    }
    const elapsedMs = performance.now() - start
    if (tail === undefined) {
      readNoTail += 1
      diag( //#FSP:030FF
        `PREFETCH-SKIP reason=PREFETCH-READ-NO-TAIL`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` path=${path} at=lib/prefetch.js:build`,
      )
      return { ok: false, reason: 'PREFETCH-READ-NO-TAIL' }
    }

    // 整份会话的投影基线（sessionStats 等）。不带它，客户端只能按窗口折叠，
    // 99 轮的会话会显示成 2 轮。取不到（无记录/身份不符）时省略——那是**设计上的
    // 合法缺省**（不是失败）；只有取的过程抛错才算降级，单独计数。
    let projectionBlock
    try {
      const block = projectionCache === undefined || typeof projectionCache.cachedSnapshot !== 'function'
        ? undefined
        : projectionCache.cachedSnapshot(record.header)
      if (block !== null && typeof block === 'object'
          && typeof block.values === 'object' && block.values !== null
          && Object.keys(block.values).length > 0
          && Number.isFinite(block.asOfSeq)) {
        projectionBlock = { asOfSeq: block.asOfSeq, values: block.values }
      }
    } catch (error) {
      projectionThrow += 1
      diag( //#FSP:0359D
        `PREFETCH-DEGRADED reason=PREFETCH-PROJECTION-THROW [PR0359D]`
        + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
        + ` cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:build',
      )
    }

    const snapshot = {
      type: 'snapshot',
      header: record.header,
      cursor: tail.cursor,
      records: tail.events.map(event => ({ type: 'event', event })),
      hasMore: tail.hasMore,
      assistantStream: { revision: 0 },
      // 与冷开快照一致：带上投影缓存的整份会话统计，而不是留空。
      ...projectionBlock === undefined ? {} : { projections: projectionBlock },
    }

    const bytes = Buffer.byteLength(JSON.stringify(snapshot))
    // 单条超过上限就不缓存：它会把预算整块吃掉、挤掉其余会话。
    if (bytes > ENTRY_MAX_BYTES) {
      oversized += 1
      diag(`PREFETCH skip-oversized ${record.header.id} ${(bytes / 1024).toFixed(0)}KB`) //#FSP:03948
      return { ok: true, placed: true }
    }
    // put 放不下（预算已满）时返回 false，预热据此立刻停止，不再白解码后面的会话。
    if (put(path, { key: revision.key, snapshot, bytes, at: Date.now() }) === false) {
      return { ok: true, placed: false }
    }
    built += 1
    buildMs += elapsedMs
    return { ok: true, placed: true }
  }

  /**
   * 预热：列出会话，挑出合格的，按最近修改时间从新到旧逐个构建。
   *
   * 预算满了就**停**，而不是继续构建再让 `put()` 把最早插入的挤出去：
   * 后者会让最终驻留变成「id 最大的一批」，与用户实际会打开的会话无关。
   * 排序后先构建的就是最近用过的会话，预算恰好花在它们身上。
   *
   * @returns {Promise<void>} 全部完成（或预算耗尽）。
   */
  async function warm() {
    if (stopped) return
    let records
    try {
      records = await persistence.list()
    } catch (error) {
      // 列不出会话 = 本次预热整体作废：显式失败 + 聚合出口（不是静默 return）。
      listThrow += 1
      diag( //#FSP:03E15
        `PREFETCH-SKIP reason=PREFETCH-LIST-THROW [PR03E15]`
        + ` cause=${String(error?.message ?? error).slice(0, 160)}`
        + ' at=lib/prefetch.js:warm',
      )
      diag(`PREFETCH done reason=PREFETCH-LIST-THROW [PR03EDD] built=0 skipListFail=${listThrow}`) //#FSP:03EDD
      return
    }
    if (stopped) return
    const eligibleRecords = (Array.isArray(records) ? records : []).filter(eligible)
    // 一次 statSync 换排序键；build() 里 revisionOf() 还会再 stat 一次，
    // 42 个小文件合计不到 1 ms，不值得为此改结构。
    //
    // 排序键取不到（`PREFETCH-STAT-MTIME-FAIL`）时**不参与预热**：这种会话在
    // `build()` 里也必然过不了 `revisionOf`，塞个 -1 假值只是把失败藏起来。
    const targets = []
    for (const record of eligibleRecords) {
      const mtime = mtimeOf(record.location.path)
      if (mtime.ok !== true) {
        statMtimeFail += 1
        diag( //#FSP:041E7
          `PREFETCH-SKIP reason=${mtime.reason}`
          + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
          + ` path=${record.location.path} at=lib/prefetch.js:warm`,
        )
        continue
      }
      targets.push({ record, mtime: mtime.mtimeMs })
    }
    targets.sort((left, right) => right.mtime - left.mtime)
    const ordered = targets.map(item => item.record)
    diag(`PREFETCH begin targets=${ordered.length} skippedStatMtime=${statMtimeFail}`) //#FSP:0439E
    let processed = 0
    let skippedBudget = 0
    for (const record of ordered) {
      if (stopped) return
      let outcome
      try {
        outcome = await build(record)
      } catch (error) {
        // build 内部未预期的抛出（理论上不该有）：显式失败 + 计数，不许当成功。
        buildThrow += 1
        diag( //#FSP:04557
          `PREFETCH-SKIP reason=PREFETCH-BUILD-THROW [PR04557]`
          + ` id=${typeof record?.header?.id === 'string' ? record.header.id : 'unknown'}`
          + ` cause=${String(error?.message ?? error).slice(0, 160)}`
          + ' at=lib/prefetch.js:warm',
        )
        outcome = { ok: false, reason: 'PREFETCH-BUILD-THROW [PR04557]' }
      }
      processed += 1
      if (processed % YIELD_EVERY === 0) await yieldOnce()
      // 预算已满：目标按 mtime 从新到旧排过序，后面只会更旧，直接停。
      if (outcome.ok === true && outcome.placed === false) {
        skippedBudget = ordered.length - processed
        break
      }
    }
    if (stopped) return
    const avg = built === 0 ? 0 : buildMs / built
    diag( //#FSP:0485B
      `PREFETCH done built=${built}/${ordered.length} oversized=${oversized}`
      + ` skippedBudget=${skippedBudget}`
      + ` skipReadThrow=${readThrow} skipNoTail=${readNoTail}`
      + ` skipStatRevision=${statRevisionFail} skipStatMtime=${statMtimeFail}`
      + ` skipListFail=${listThrow} skipBuildThrow=${buildThrow}`
      + ` projectionDegraded=${projectionThrow} archivedUnreadable=${archivedUnreadable}`
      + ` servedUnverified=${serveUnverified}`
      + ` used=${(usedBytes / 1024).toFixed(0)}KB entries=${cache.size}`
      + ` avgBuild=${avg.toFixed(2)}ms`,
    )
  }

  /**
   * 查缓存。
   * @param {string} path - 日志文件路径。
   * @returns {object | undefined} 命中且 revision 一致时返回快照；未命中/无法验证新鲜度时 undefined。
   */
  function lookup(path) {
    const entry = cache.get(path)
    if (entry === undefined) {
      misses += 1
      return undefined
    }
    const revision = revisionOf(path)
    if (revision.ok !== true) {
      // 身份读不出来 ⇒ 无法证明快照仍新鲜：**拒绝**返回旧内容（fail-closed）并留痕。
      // 早先是拿 `undefined !== entry.key` 顺带当"文件变了"处理，失败被混进常规 miss。
      serveUnverified += 1
      cache.delete(path)
      usedBytes -= entry.bytes
      misses += 1
      diag( //#FSP:04DA8
        `PREFETCH-LOOKUP-REJECT reason=${revision.reason}`
        + ` path=${path} entries=${cache.size} at=lib/prefetch.js:lookup`,
      )
      return undefined
    }
    if (revision.key !== entry.key) {
      // 文件变了：立刻作废，绝不返回旧内容。
      cache.delete(path)
      usedBytes -= entry.bytes
      misses += 1
      return undefined
    }
    // 命中后重新插入以维持 LRU 顺序。
    cache.delete(path)
    cache.set(path, entry)
    hits += 1
    return entry.snapshot
  }

  // 启动预热：延迟执行，避开启动高峰。
  timer = setTimeout(() => {
    timer = undefined
    void warm()
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()

  // 成功安装必须留证：`PREFETCH begin/done` 只在真正开始预热后才有，
  // 若 `persistence.list` 在某版宿主里改名，会一条日志都没有。
  diag( //#FSP:05136
    `PREFETCH-ARMED messages=${typeof maxMessages === 'function' ? 'fn' : 'const'}`
    + ` budget=${(budget / 1048576).toFixed(0)}MB delay=${delay}ms`
    + ` list=${typeof persistence?.list === 'function' ? 'ok' : 'MISSING'}`
    + ` archived=${workspaceRegistry === undefined ? 'off' : 'on'}`,
  )

  return {
    lookup,
    /** 丢弃单条缓存：窗口不合格（未对齐到 turn/start）时用。 */
    drop(path) {
      const entry = cache.get(path)
      if (entry === undefined) return
      usedBytes -= entry.bytes
      cache.delete(path)
    },
    /** 仅清空当前预热缓存（保留后续运行能力），供堆压力泄压调用。 */
    clear() {
      if (cache.size === 0) return
      const cleared = cache.size
      const freed = usedBytes
      cache.clear()
      usedBytes = 0
      diag(`PREFETCH-CLEAR entries=${cleared} freed=${(freed / 1048576).toFixed(1)}MB`) //#FSP:0547F
    },
    /** 停掉未开始的预热并清空缓存。 */
    stop() {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      cache.clear()
      usedBytes = 0
    },
    /** 读取统计，供诊断输出。失败/降级分原因计数与 `PREFETCH done` 行同源。 */
    stats() {
      return {
        hits,
        misses,
        built,
        entries: cache.size,
        usedBytes,
        statRevisionFail,
        statMtimeFail,
        readThrow,
        readNoTail,
        listThrow,
        buildThrow,
        projectionThrow,
        archivedUnreadable,
        serveUnverified,
      }
    },
  }
}

/** 供外部读取的默认值，便于文档与配置保持一致。 */
export const PREFETCH_DEFAULTS = {
  messages: DEFAULT_MESSAGES,
  budgetBytes: DEFAULT_BUDGET_BYTES,
  delayMs: DEFAULT_DELAY_MS,
}
