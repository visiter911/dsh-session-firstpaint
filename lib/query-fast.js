/**
 * 消除 sessionQuery 上两处纯浪费（实测合计省 5.6 s + 每次 1.3 s）。
 *
 * ## 一、`readSession` 的两处浪费
 *
 * 原始实现（`dsh-session-query/lib/index.js`）：
 *
 *   async readSession(sessionId) {
 *     const loaded = await this._corpus.load(sessionId)
 *     Session.create(sessionId, loaded.events, loaded.header, ...)   // ← 结果直接丢弃
 *     return {
 *       session: structuredClone(loaded.header),
 *       inheritedEventCount: loaded.inheritedEventCount,
 *       events: loaded.events.map(snapshotSessionEvent)              // ← 每个事件深拷贝
 *     }
 *   }
 *
 * 真实 55.3 MB / 64340 事件会话离线实测：
 *   Session.create（结果没人用）      3087 ms
 *   events.map(snapshotSessionEvent)  2529 ms
 *   直接返回已冻结引用                   0 ms
 *
 * 线上日志同一条会话 `QUERY readSession 8479ms events=48841`，
 * 减去 load 开销正好对上。唯一消费者是 `dsh-session-log-export`，
 * 它只把 events 交给 `formatSessionMarkdown()` 做只读格式化，不修改事件。
 *
 * 事件本身已经深冻结（落盘路径 `freezeStoredEvents` / 追加路径
 * `createAppendEvent` 都做 `deepFreeze`），所以再克隆一遍只是复制不可变数据。
 *
 * ## 二、`readEvent` 每次全量列会话
 *
 * `SessionCorpus.load` 的冷路径里写着：
 *
 *   const listed = (await listPersisted(persistence, signal))
 *     .find(snapshot => snapshot.header.id === sessionId)
 *
 * `listPersisted` 会扫目录并对**每个**会话 `stat` 一次（实测 1327 ms），
 * 只为从里面挑出 1 个。线上连续 5 次 `readEvent` 各花 2～3 秒，正是这个开销。
 *
 * 这里给 `persistence.list()` 加一个很短的 TTL 缓存（默认 2 s）：
 * 连续操作共享同一份列表，稍后自然过期，不改变任何可见语义。
 *
 * 全部是运行时补丁：不改 asar、不改包、不改配置；卸载即还原。
 */

import { watch } from 'node:fs'

import { prototypeWith, isEventFrozen, resolveDshSession } from './utils.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.queries')


/** 单次 persistence.list 超过这个耗时才记录。 */
const LIST_SLOW_MS = 300

/**
 * 推模型缓存的「最大年龄」兜底。
 *
 * `fs.watch` 只看得到文件系统，看不见宿主 `tracker.pendingEntries()` 里那些
 * **尚未落盘**的会话。正常情况下 pending 会话在首次 append 时就会发布并 fsync，
 * 几秒内出现在文件系统里、触发 watch 事件；这个上限只是「万一没写上」时的铺垫。
 *
 * ## 为什么是 180 秒，不是 60 秒
 *
 * 60 秒是拍脑袋定的，实测立刻暴露问题：把上限设成 60 秒后，
 * 两次 `persistence.list` 的间隔是 **91 秒**——每次调用都先被上限判为过期，
 * 于是永远重算、`cacheHits` 恒为 0。
 *
 * 实测调用间隔分布（102 次样本）：
 *
 *   900 秒（15 分钟）  绝大多数——常规刷新节奏
 *   346~809 秒        有活动时提前
 *   91 秒             正在操作时
 *
 * 脏标记收窄到「只认成员变化」之后，间隔已经不是瓶颈了。这个上限只需要
 * 覆盖「pending 会话迟迟没落盘」这一种情况：pending 在首次 append 就会发布
 * 并 fsync，正常几秒内落盘并触发 rename 事件。
 *
 * 取 15 分钟与常规刷新节奏一致：既不额外打断命中，又保证即使
 * `fs.watch` 完全漏掉事件，列表最多滞后 15 分钟。
 */
const LIST_FINGERPRINT_MAX_AGE_MS = 900_000

/**
 * 全进程共享的列表耗时累计，用来在 `listSessions` 内做减法：
 * 「总耗时 − 列表耗时 = 克隆 + 排序」的耗时。
 */
const listStats = { calls: 0, costMs: 0 }

/**
 * 给会话根目录装一个「脏标记」监听器（推模型）。
 *
 * ## 为什么改推模型
 *
 * 上一版是 15 秒 TTL。实测调用方每 **15 分钟**才列一次表（20:10 / 20:25 / 20:40 …），
 * TTL 永远撞不上，`cacheHits` 恒为 0；而宿主 `persistence.list()` 稳定耗时
 * **1.27~1.38 秒**（1,899 个会话，每个都要解压 zstd 帧并校验 header）。
 *
 * 也考虑过「拉模型」：每次进 `list()` 先花 ~200 ms 算内容指纹、一致就复用。
 * 但推模型更省——命中时**完全不碰文件系统**，只在真有变化时才重算。
 *
 * 实测 `fs.watch(root, { recursive: true })`：建立 0.6 ms、1 个句柄、
 * 20 秒内正常收到会话文件的 change 事件。
 *
 * ## 只把「成员集合变化」当作脏（第一性原理）
 *
 * 最初的实现是「任何事件都置脏」。实测 90 秒内收到 **114 个事件**，全部是
 * 正在写的 3 个会话的文件 append（1.3 次/秒）——于是脏标记永远是脏的，
 * `cacheHits` 恒为 0，缓存完全失效。
 *
 * 回到根本：`persistence.list()` 的**成员集合只由目录结构决定**。会话文件被
 * append 确实会改变快照里的 `revision` 与 `sizeBytes`，但这两个字段的消费方
 * （`dsh-api-session-controller` 的 `summarizeCold`）只解构 `header` 与
 * `formatStatus`，从不读取它们：
 *
 *     summarizeCold({ header, formatStatus }) { ... header.id / listFields(header) }
 *
 * 也就是说，内容写入对列表结果**没有任何影响**，让它失效纯属浪费。
 *
 * 所以判据收窄为：只有下面两类路径变化才置脏
 *   - 会话目录本身的出现 / 删除（`dirname` 深度 == 会话目录）
 *   - 日志文件的 create / rename / delete（新会话落盘、格式迁移、删除）
 * 文件 append 触发的 `change` 不算。
 *
 * 代价与兜底：`fs.watch` 的 `rename` 语义在 Windows 上不完全可靠（目录删除
 * 有时只报在父目录上），所以保留时间上限兜底，并且监听器出错时永久置脏。
 *
 * @param {string} root - 持久化根目录。
 * @param {(error: unknown) => void} onError - 监听器自身出错时的回调。
 * @returns {{ generation: Function, isDirty: Function, markClean: Function, close: Function, available: boolean }}
 */
function installDirtyWatcher(root, onError) {
  /**
   * 世代计数器：每收到一个**影响成员集合**的事件就 +1。
   *
   * 不能用布尔标记。「计算前取世代 / 算完再比对」才能不漏事件：
   * 若用 `dirty = true` 再在算完后 `dirty = false`，计算**过程中**到达的事件
   * 会被抹掉，于是返回一份已经过期的列表。
   */
  let generation = 0
  let cleanGeneration = 0
  let closed = false
  let watcher

  try {
    watcher = watch(root, { recursive: true }, (eventType, filename) => {
      const name = String(filename ?? '')
      if (name.length === 0) {
        // 拿不到路径时无法判断，保守置脏。
        generation += 1
        return
      }
      const parts = name.split(/[\\/]+/).filter((part) => part.length > 0)
      // 实测（Windows）事件形态：
      //
      //   会话文件 append
      //     change  depth=2  `项目\会话目录`        ← 目录 mtime 变化
      //     change  depth=3  `项目\会话目录\日志`
      //   新建会话目录
      //     change  depth=1  `项目`
      //     rename  depth=2  `项目\新会话目录`      ← 成员变化
      //     rename  depth=3  `项目\新会话目录\日志`
      //
      // 所以判据是：**rename 一律算成员变化**；深度 ≤1 的 change 也算
      // （项目目录条目增删）。深度 2 的 change 只是会话目录被写入，内容变化，
      // 不改变列表成员——这正是之前 90 秒 114 个事件把缓存打穿的原因。
      if (eventType === 'rename' || parts.length <= 1) {
        generation += 1
      }
    })
    watcher.on('error', (error) => {
      // 监听器失效后必须永远置脏：置 closed=true 防止后续 markClean 误推平世代。
      closed = true
      generation += 1
      cleanGeneration = -1
      try {
        watcher.close()
      } catch {
        // 关闭失败不影响降级。
      }
      onError(error)
    })
  } catch (error) {
    onError(error)
    return {
      generation: () => -1,
      isDirty: () => true,
      markClean: () => {},
      close: () => {},
      available: false,
    }
  }
  return {
    /** 取当前世代；调用 `list()` 前取一次，算完把它交回 `markClean`。 */
    generation: () => (closed ? -1 : generation),
    isDirty: () => closed || generation !== cleanGeneration,
    /** 把「已同步到的世代」推进到 `seen`；期间到达的新事件不会被抹掉。 */
    markClean: (seen) => {
      if (typeof seen !== 'number' || seen <= cleanGeneration) return
      cleanGeneration = seen
    },
    close: () => {
      closed = true
      try {
        watcher.close()
      } catch {
        // 关闭失败不影响卸载。
      }
    },
    available: true,
  }
}

/**
 * 捕获调用栈，认出「是谁在调这个方法」。
 *
 * 这些查询方法被多个包调用，只看总耗时分不清是谁在触发。
 * 取栈里第一个不属于本插件、也不属于 session-query 自身业务的方法名。
 * @param {string[]} skip - 需要跳过的包名片段。
 * @returns {string} 调用者描述，认不出返回 `unknown`。
 */
function callerOf(skip) {
  const start = new Error().stack
  if (typeof start !== 'string') return 'unknown'
  const lines = start.split('\n').slice(1)
  for (const line of lines) {
    if (!line.includes(' at ')) continue
    // 形如 `at methodName (file:///.../dsh-xxx/lib/index.js:123:45)`
    const match = /\s+at\s+(?:async\s+)?([^\s(]+)\s*(?:\((.+)\))?/.exec(line)
    if (match === null) continue
    let name = match[1] ?? ''
    let file = match[2] ?? ''
    // 无括号形式是 `at file:///path:line:col`，名字位置放的就是路径。
    if (file === '' && /[\\/]|\.m?js/.test(name)) {
      file = name
      name = ''
    }
    const haystack = `${name} ${file}`
    if (/session-firstpaint/.test(haystack)) continue
    if (skip.some(part => haystack.includes(part))) continue
    // 文件路径压缩成最后 3 段，便于一眼认出是谁。
    let short = ''
    if (file !== '') {
      const clean = file.replace(/^file:\/\/\/?/, '').replace(/^.*?node_modules[\\/]/, '')
      short = clean.split(/[\\/]/).filter(Boolean).slice(-3).join('/')
    }
    if (short !== '' && name !== '') return `${name}@${short}`
    return short !== '' ? short : name
  }
  return 'unknown'
}

/**
 * 毫秒时钟。
 * @returns {number} 当前毫秒。
 */
function nowMs() {
  return performance.now()
}

/**
 * 取宿主的 `snapshotSessionEvent`。
 * @returns {Promise<((event: object) => object) | undefined>} 快照函数。
 */
async function resolveSnapshotEvent() {
  const mod = await resolveDshSession()
  return typeof mod?.snapshotSessionEvent === 'function' ? mod.snapshotSessionEvent : undefined
}

/**
 * 安装 sessionQuery 的两处优化。
 * @param {object} options - 安装参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery` 服务实例。
 * @param {object} options.persistence - `ctx.sessionPersistence` 服务实例。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 还原函数。
 */
export function installQueryFastPath({ sessionQuery, persistence, diag }) {
  const restores = []

  /** 异步解析宿主的 snapshotSessionEvent；解析完成后补丁才启用共享快路径。 */
  let originalSnapshotEvent
  const ready = resolveSnapshotEvent().then((fn) => {
    originalSnapshotEvent = fn
    if (fn === undefined) diag('QUERYFAST-WARN snapshotSessionEvent 未找到，readSession 将全量克隆')
    else diag('QUERYFAST-READY snapshotSessionEvent 已就绪')
  })

  // ---- 一、readSession：跳过被丢弃的 Session.create 与逐事件克隆 ----
  const queryProto = prototypeWith(sessionQuery, 'readSession')
  if (queryProto === undefined) {
    diag('QUERYFAST-SKIP readSession-not-found')
  } else {
    const previous = queryProto[PATCHED]
    if (typeof previous === 'function') {
      try {
        previous()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }

    const originalReadSession = queryProto.readSession
    /** 统计：共享了多少事件、克隆了多少事件。 */
    const stats = { calls: 0, sharedEvents: 0, clonedEvents: 0, costMs: 0 }

    /**
     * 与 `snapshotSessionEvent(event)` 等价，但对已冻结的事件直接复用。
     *
     * `snapshotSessionEvent` = `adoptSessionEvent(structuredClone(event))`：
     * 先深拷贝，再校验信封 / surface 元数据 / 消息形状，最后 `deepFreeze`
     * 被识别出来的消息。事件进入日志的两条路径（落盘读取的
     * `freezeStoredEvents`、实时追加的 `createAppendEvent`）都已经做过
     * `deepFreeze`，所以对这类事件再拷贝一遍只是复制不可变数据。
     *
     * 判定标准取最保守的一条：**事件本身已冻结**。冻结即意味着这条
     * 不可变事件不可能再被就地修改，共享它不改变任何可见语义。
     * 未冻结的事件（冷读时追加的合成 turn closer 等）仍走完整克隆。
     * @param {object} event - 一个事件。
     * @returns {object} 可直接交给调用方的事件。
     */
    function adoptEvent(event) {
      if (isEventFrozen(event)) {
        stats.sharedEvents += 1
        return event
      }
      stats.clonedEvents += 1
      return originalSnapshotEvent(event)
    }

    async function readSession(sessionId) {
      const start = nowMs()
      // 认调用者：这些方法被多个包共用，只看耗时分不清是谁触发的。
      const caller = callerOf(['dsh-session-query', 'dsh-api-session-controller', 'dsh-typert'])
      // 等解析完成，确保快路径启用时 snapshotSessionEvent 一定可用。
      await ready
      const loaded = await this._corpus.load(sessionId)
      const loadMs = nowMs() - start
      if (originalSnapshotEvent === undefined) {
        // 拿不到 snapshotSessionEvent 就不能安全地跳过校验，原样退回。
        stats.clonedEvents += 1
        return originalReadSession.call(this, sessionId)
      }

      // 只 load 一次：自己完成映射，绝不二次调用原实现（那会再扫一遍全部会话）。
      const events = loaded.events.map(adoptEvent)
      stats.calls += 1
      const totalMs = nowMs() - start
      stats.costMs += totalMs

      if (totalMs >= 300) {
        diag(
          `READSESSION ${totalMs.toFixed(0)}ms load=${loadMs.toFixed(0)}ms`
          + ` events=${events.length} shared=${stats.sharedEvents}`
          + ` by=${caller}`,
        )
      }
      return {
        session: structuredClone(loaded.header),
        inheritedEventCount: loaded.inheritedEventCount,
        events,
      }
    }

    Object.defineProperty(queryProto, 'readSession', {
      value: readSession,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    diag('QUERYFAST-ARMED readSession (single load, shared frozen events)')

    // 每分钟汇总一次：共享/克隆比例是判断补丁是否生效的唯一可靠指标。
    const sessionTimer = setInterval(() => {
      if (stats.calls === 0) return
      diag(
        `READSESSION-STAT calls=${stats.calls}`
        + ` shared=${stats.sharedEvents} cloned=${stats.clonedEvents}`
        + ` avg=${(stats.costMs / stats.calls).toFixed(0)}ms`,
      )
      stats.calls = 0
      stats.sharedEvents = 0
      stats.clonedEvents = 0
      stats.costMs = 0
    }, 60_000)
    if (typeof sessionTimer.unref === 'function') sessionTimer.unref()

    function restoreReadSession() {
      clearInterval(sessionTimer)
      if (queryProto.readSession !== readSession) return
      Object.defineProperty(queryProto, 'readSession', {
        value: originalReadSession,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete queryProto[PATCHED]
    }
    // 必须把还原函数挂到原型上：安装时上面的 `queryProto[PATCHED]` 就是靠它摘旧补丁。
    // 旧版只读只删不写，于是热重载时二次安装读不到上一个还原函数，
    // 旧包装连同它的 `sessionTimer` 一起泄漏（每重载一次多一个 60s 定时器）。
    queryProto[PATCHED] = restoreReadSession
    restores.push(restoreReadSession)
  }

  // ---- 二、persistence.list：推模型缓存（脏标记 + 兜底上限） ----
  //
  // 旧版是 15 秒 TTL，但调用方每 15 分钟才列一次表，TTL 永远撞不上
  // （实测 `cacheHits=0` 恒为 0，每次稳定付 1.27~1.38 秒）。
  // 现在改成推模型：根目录装 fs.watch，任何变化置脏；不脏就直接返回缓存，
  // 命中时完全不碰文件系统。
  const LIST_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastList')
  const listProto = prototypeWith(persistence, 'list')
  if (listProto === undefined) {
    diag('QUERYFAST-SKIP persistence.list-not-found')
  } else {
    const prevList = listProto[LIST_PATCHED]
    if (typeof prevList === 'function') {
      try {
        prevList()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }
    const originalList = listProto.list
    let cached
    let cachedAt = 0
    let cachedGeneration = -1
    let hits = 0
    let calls = 0
    let costMs = 0
    let invalidations = 0

    // 根目录由宿主实例提供；拿不到就退回「永远置脏」，等价于不做缓存。
    const root = typeof persistence?.root === 'string' ? persistence.root : undefined
    /** @type {{ generation: Function, isDirty: Function, markClean: Function, close: Function, available: boolean }} */
    let watcherState = {
      generation: () => 0,
      isDirty: () => true,
      markClean: () => {},
      close: () => {},
      available: false,
    }
    if (root !== undefined) {
      watcherState = installDirtyWatcher(root, (error) => {
        invalidations += 1
        // 监听器出问题只记一次，后续靠「永远置脏」兜住正确性。
        if (invalidations === 1) {
          diag(`LIST-WATCH-ERROR ${String(error)}（列表缓存退化为每次实时计算）`)
        }
      })
    }
    if (watcherState.available) {
      diag(`QUERYFAST-ARMED persistence.list (push-model watch root=${root === undefined ? '-' : 'ok'})`)
    } else {
      diag('QUERYFAST-ARMED persistence.list (push-model unavailable, no cache)')
    }

    async function list(options) {
      const signal = options?.signal
      // 取消语义先照原样传达：已取消的调用绝不能拿到缓存结果。
      signal?.throwIfAborted()
      const now = Date.now()
      const fresh = cached !== undefined
        && !watcherState.isDirty()
        && now - cachedAt < LIST_FINGERPRINT_MAX_AGE_MS
      if (fresh) {
        hits += 1
        return Array.isArray(cached) ? cached.slice() : cached
      }

      calls += 1
      const caller = callerOf([
        'dsh-session-query',
        'dsh-api-session-controller',
        'dsh-typert',
        'dsh-session-persistence',
      ])
      const seenGeneration = watcherState.generation()
      const start = Date.now()
      // 传 undefined 而非 options：缓存值是共享的，不能让某个调用方的
      // signal 取消掉整份计算；各调用方在自己的 await 之后各自检查取消。
      const result = await originalList.call(this, undefined)
      const cost = Date.now() - start
      costMs += cost
      listStats.calls += 1
      listStats.costMs += cost
      if (cost >= LIST_SLOW_MS) {
        diag(
          `LIST-SLOW persistence.list ${cost}ms`
          + ` sessions=${Array.isArray(result) ? result.length : '-'}`
          + ` by=${caller}`,
        )
      }
      // 只在「世代未倒退且监听器有效」时替换缓存：
      //   - 一次迟到的旧计算（seenGeneration < cachedGeneration）绝不能覆盖更新的结果；
      //   - 世代相等时要照常刷新 `cachedAt`：超过 LIST_FINGERPRINT_MAX_AGE_MS 的
      //     兜底重算里 generation 并未变化（期间没有 rename 事件），旧条件
      //     `seenGeneration > cachedGeneration` 会判 false，导致 cachedAt 永不刷新，
      //     此后每次 list() 都穿透缓存直到下一次 rename。
      //   - `generation()` 在监听器失效/出错时返回 -1，必须用 `>= 0` 与
      //     `available` 双重挡住，否则会把「永久脏」的无效世代当成可缓存。
      if (watcherState.available && seenGeneration >= 0 && seenGeneration >= cachedGeneration) {
        cached = result
        cachedAt = Date.now()
        cachedGeneration = seenGeneration
        watcherState.markClean(seenGeneration)
      }
      signal?.throwIfAborted()
      return Array.isArray(result) ? result.slice() : result
    }

    Object.defineProperty(listProto, 'list', {
      value: list,
      writable: true,
      configurable: true,
      enumerable: false,
    })

    const timer = setInterval(() => {
      if (hits === 0 && calls === 0) return
      diag(
        `QUERYFAST list calls=${calls} cacheHits=${hits} sumCost=${costMs}ms`
        + ` invalidationErrors=${invalidations}`,
      )
      calls = 0
      hits = 0
      costMs = 0
    }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()

    function restoreList() {
      clearInterval(timer)
      watcherState.close()
      if (listProto.list !== list) return
      Object.defineProperty(listProto, 'list', {
        value: originalList,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete listProto[LIST_PATCHED]
      cached = undefined
      cachedGeneration = -1
    }
    listProto[LIST_PATCHED] = restoreList
    restores.push(restoreList)
  }

  // ---- 三、listSessions 分段计时：14.5 秒到底花在哪 ----
  const LIST_SESSIONS_PATCHED = Symbol.for('dsh.sessionFirstpaint.queryFastListSessions')
  const listSessionsProto = prototypeWith(sessionQuery, 'listSessions')
  if (listSessionsProto !== undefined && typeof listSessionsProto.listSessions === 'function') {
    const prevListSessions = listSessionsProto[LIST_SESSIONS_PATCHED]
    if (typeof prevListSessions === 'function') {
      try {
        prevListSessions()
      } catch {
        // 旧补丁摘除失败不阻止新补丁安装。
      }
    }
    const originalListSessions = listSessionsProto.listSessions

    async function listSessions(signal) {
      const startTotal = nowMs()
      const callsBefore = listStats.calls
      const costBefore = listStats.costMs
      const result = await originalListSessions.call(this, signal)
      const total = nowMs() - startTotal
      if (total < LIST_SLOW_MS) return result
      // 列表本身的净耗时：总耗时减掉它，剩下的就是克隆 + 排序 + 等主线程。
      const listCost = listStats.costMs - costBefore
      const listCalls = listStats.calls - callsBefore
      void callsBefore
      const count = Array.isArray(result) ? result.length : 0
      diag(
        `LIST-SESSIONS total=${total.toFixed(0)}ms`
        + ` listCalls=${listCalls} listCost=${listCost.toFixed(0)}ms`
        + ` clone+sort=${Math.max(0, total - listCost).toFixed(0)}ms`
        + ` sessions=${count}`,
      )
      return result
    }

    Object.defineProperty(listSessionsProto, 'listSessions', {
      value: listSessions,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    diag('LIST-SESSIONS-ARMED listSessions')

    function restoreListSessions() {
      if (listSessionsProto.listSessions !== listSessions) return
      Object.defineProperty(listSessionsProto, 'listSessions', {
        value: originalListSessions,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      delete listSessionsProto[LIST_SESSIONS_PATCHED]
    }
    listSessionsProto[LIST_SESSIONS_PATCHED] = restoreListSessions
    restores.push(restoreListSessions)
  }

  return () => {
    for (const restore of restores) {
      try {
        restore()
      } catch {
        // 还原失败不影响其它项。
      }
    }
  }
}
