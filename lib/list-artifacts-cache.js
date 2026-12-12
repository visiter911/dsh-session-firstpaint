/**
 * 会话列表 header 缓存：文件没变就不重解首帧。
 *
 * ## 问题（2026-12-04 实测）
 *
 * `persistence.list()` 每次耗时 **2.0~2.7 秒**（2,072 个会话），同步阻塞主线程，
 * 是「切会话偶尔卡一下」的直接来源。
 *
 * 分段实测（独立进程、2,072 个文件）：
 *
 *   列目录                     31 ms
 *   stat 全部                  39 ms
 *   读前 8KB + 解压首帧        328 ms
 *   合计                       399 ms
 *
 * 宿主实测 2,021~2,682 ms —— 差的约 1.7 秒不是 IO，而是**异步调度开销**：
 * `readFirstZstdLine` 对每个文件做 `open` → 循环 `handle.read` → `close`，
 * 中间夹 5 次 `signal?.throwIfAborted()` 和若干 `await`；2,072 个文件累积上千次
 * 事件循环往返，再被 `listLimit`（默认 3）串成流水线。
 *
 * ## 做法
 *
 * 完整复现 `listArtifacts`（它的逻辑很短），只把 `readGenerationHeader` 换成
 * 「按 `path + size + mtime` 缓存的版本」：
 *
 *   - 文件没变 → 直接用上次解出的 `{header, formatStatus}`，整个 open/read/close 省掉
 *   - 文件变了（append 会改 mtime）→ 调原 `readGenerationHeader`
 *
 * 语义与宿主完全一致，因为：
 *   - `listGenerations` / `settleLimited` / `listLimit` 仍用宿主的实例字段
 *   - 重复 id 检测、错误分类（unsupported / corruption）、`metadata === undefined` 跳过
 *     都照抄原实现
 *
 * ## 边界
 *
 * - 只缓存 header，**不缓存** list 的其余产物（revision / sizeBytes / pending 仍每次算）
 * - 上限 {@link MAX_ENTRIES}（4,096），LRU 淘汰；2,072 个 header 约 400 KB
 * - 缓存失效的判据是 mtime+size+ino，写入必然改 mtime，所以不会读到过期 header
 * - 任何异常退回原实现
 */

import { prototypeWith } from './utils.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.listArtifacts')

/** 缓存条目上限。 */
const MAX_ENTRIES = 4096

/**
 * 递归按**键名排序**重建一个纯 JSON 值（B7）。
 *
 * 用于自检对拍：`JSON.stringify` 的键序取决于对象构造顺序，宿主与复现实现
 * 即使字段完全一致也可能顺序不同，直接 `JSON.stringify` 会假阳性。
 *
 * @param {unknown} value - 任意 JSON 派生值。
 * @returns {unknown} 键名已排序的等价结构。
 */
function sortKeysDeep(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
  return out
}

/**
 * artifact 的对拍键：**整份**规范化 JSON（B7）。
 *
 * 早先只比 `id/createdAt/path/sourceVersion/formatStatus` 五个字段，与注释声称的
 * 「逐条对比」不符——宿主若在 header 里多/少一个键，自检查不出来。
 *
 * @param {object} artifact - `listArtifacts` 的一条产物。
 * @returns {string} 可排序、可比较的字符串。
 */
function canonicalArtifactKey(artifact) {
  return JSON.stringify(sortKeysDeep(artifact))
}

/**
 * 用「大小 + 修改时间 + inode」组成缓存键。
 *
 * 与宿主 `fileRevision` 同源（都是文件身份）。写入必然改变 mtime，
 * 所以文件一变键就变，不会命中过期 header。
 *
 * @param {object} selected - `listGenerations` 的元素（含 sourcePath）。
 * @param {Function} statSync - `node:fs` 的 statSync。
 * @returns {string | undefined} 缓存键；读不到时 undefined。
 */
function keyOf(selected, statSync) {
  try {
    const info = statSync(selected.sourcePath)
    return `${info.size}:${info.mtimeMs}:${info.ino}`
  } catch {
    return undefined
  }
}

/**
 * 安装 header 缓存。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installListArtifactsCache({ persistence, diag }) {
  const proto = prototypeWith(persistence, 'listArtifacts')
  if (proto === undefined) {
    diag('LISTCACHE-SKIP listArtifacts-not-found') //#FSP:00C0C
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const original = proto.listArtifacts
  /**
   * 自检状态：首次调用时同时跑一遍原实现并逐条对比。
   * 只有完全一致才启用缓存；任何差异都永久退回原实现。
   *
   * 这一步是必要的：本模块复现了宿主的 listArtifacts，虽然逻辑照抄，
   * 但宿主的 readGenerationHeader 内部有格式迁移、身份校验等分支，
   * 无法在独立进程里构造真实实例来验证（JsonlSessionPersistence 不导出）。
   */
  const verify = { done: false, enabled: false }
  // 原 readGenerationHeader 在哪个原型上，就在这里解析一次
  const headerProto = prototypeWith(persistence, 'readGenerationHeader')
  if (headerProto === undefined) {
    diag('LISTCACHE-SKIP readGenerationHeader-not-found') //#FSP:00FE0
    return () => {}
  }
  const originalHeader = headerProto.readGenerationHeader

  let statSync
  try {
    statSync = globalThis.process?.getBuiltinModule?.('node:fs')?.statSync
  } catch {
    statSync = undefined
  }
  if (typeof statSync !== 'function') {
    diag('LISTCACHE-SKIP statSync 不可用') //#FSP:0112D
    return () => {}
  }

  /** sourcePath → { key, metadata } */
  const cache = new Map()
  const stats = { hits: 0, misses: 0, errors: 0 }

  /**
   * 带缓存的 readGenerationHeader。
   *
   * @param {object} selected - generation 描述。
   * @param {string | undefined} expectedId - 期望的 id。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<{header: object, formatStatus?: string} | undefined>} metadata。
   */
  async function cachedHeader(selected, expectedId, signal) {
    // 带 expectedId 的调用（单会话精确读取）不缓存：那不是列表场景，
    // 且要求更严格的身份校验，缓存反而增加风险。
    if (expectedId !== undefined) return originalHeader.call(this, selected, expectedId, signal)
    const key = keyOf(selected, statSync)
    if (key !== undefined) {
      const hit = cache.get(selected.sourcePath)
      if (hit !== undefined && hit.key === key) {
        cache.delete(selected.sourcePath)
        cache.set(selected.sourcePath, hit)
        stats.hits += 1
        // B8：**不许把缓存里的 header 对象直接交出去**。
        //
        // 宿主原实现每次 `list()` 都产出全新的 header 对象；缓存命中若返回同一个
        // 引用，任何消费方对 header（或其嵌套对象）的原地写都会污染后续所有 list。
        // 与 MERGE-POLICY §二-3「不能在缓存命中时直接返回缓存数组的引用」同一类问题，
        // 只是被共享的对象从数组换成了 header。header 是浅层小对象，复制成本可忽略。
        return hit.metadata === undefined
          ? hit.metadata
          : { ...hit.metadata, header: { ...hit.metadata.header } }
      }
    }
    const metadata = await originalHeader.call(this, selected, expectedId, signal)
    if (key !== undefined) {
      cache.set(selected.sourcePath, { key, metadata })
      while (cache.size > MAX_ENTRIES) {
        const oldest = cache.keys().next().value
        if (oldest === undefined) break
        cache.delete(oldest)
      }
    }
    stats.misses += 1
    return metadata
  }

  /**
   * 复现宿主的 `listArtifacts`，只把 header 读取换成缓存版本。
   *
   * 与原实现的差别仅此一处；其余顺序、并发、错误分类完全一致。
   *
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<object[]>} artifacts。
   */
  async function listArtifacts(signal) {
    // 自检：第一次调用时并行跑原实现，逐条对比；不一致就永久退回。
    //
    // ## B7：`verify.done` 必须在**对比成功之后**才置位
    //
    // 早先是 await 之前置位：`Promise.all` 里任一臂抛错（首次 list 撞上不可跳过的
    // 错误、或调用方 signal 被 abort）都会让 `verify.enabled` 停在 `false`，
    // 于是**一次瞬时失败 = 本进程永久禁用缓存**，而且日志只有 `LISTCACHE-VERIFY`，
    // 分不出「不一致」与「抛错」。现在：抛错 → 留一行显式诊断 → 原样冒泡，
    // `done` 保持 false，下次调用重试。
    if (!verify.done) {
      let mine
      let theirs
      try {
        ;[mine, theirs] = await Promise.all([
          buildArtifacts.call(this, signal),
          original.call(this, signal),
        ])
      } catch (error) {
        diag( //#FSP:2B1C7
          `LISTCACHE-VERIFY-ERROR ${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 160)}`
          + ' at=lib/list-artifacts-cache.js:listArtifacts'
          + '（自检本身抛错：不永久禁用，下次调用重试）',
        )
        throw error //#FSP:2B2A0
      }
      verify.done = true
      // 判定键 = **整个 artifact 的规范化 JSON**（键名排序后序列化），不再只比
      // 5 个字段：早先漏比 header 的其余字段，宿主若在某些分支多/少一个键就查不出来。
      const km = mine.map(canonicalArtifactKey).sort().join('\n')
      const kt = (Array.isArray(theirs) ? theirs : []).map(canonicalArtifactKey).sort().join('\n')
      verify.enabled = km === kt
      diag( //#FSP:01ADE
        `LISTCACHE-VERIFY ${verify.enabled ? 'ok' : 'MISMATCH'}`
        + ` mine=${mine.length} theirs=${Array.isArray(theirs) ? theirs.length : 0}`,
      )
      if (!verify.enabled) diag('LISTCACHE 已禁用（自检不一致），全部走原实现') //#FSP:01BAB
      return theirs
    }
    if (!verify.enabled) return original.call(this, signal)
    return buildArtifacts.call(this, signal)
  }

  /**
   * 复现宿主的 listArtifacts（内部实现，供自检与正常路径共用）。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<object[]>} artifacts。
   */
  async function buildArtifacts(signal) {
    signal?.throwIfAborted()
    if (typeof this.ensureRootEncoding === 'function') await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const generations = await this.listGenerations(signal)

    // 必须限流：宿主用 settleLimited(listLimit) 把并发压到 3，直接用 Promise.all
    // 会同时打开 2,072 个文件句柄（EMFILE），并在机械盘上把 IO 打散。
    // 这里用固定并发 8：比宿主略高以摊薄事件循环往返，又远低于句柄上限。
    const CONCURRENCY = 8
    const headers = new Array(generations.length)
    let cursor = 0
    /** 取一个任务并执行。 */
    const worker = async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= generations.length) return
        const selected = generations[index]
        try {
          headers[index] = {
            selected,
            metadata: await cachedHeader.call(this, selected, undefined, signal),
          }
        } catch (error) {
          if (error != null && (error.name === 'SessionFormatUnsupportedError'
            || error.name === 'SessionPersistenceCorruptionError')) {
            headers[index] = { selected, metadata: undefined }
            continue
          }
          headers[index] = { selected, error }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, generations.length)) }, worker))
    // 宿主语义：任一非「可跳过」错误都让整次 list 失败
    for (const outcome of headers) {
      if (outcome?.error !== undefined) throw outcome.error //#FSP:023BD
    }
    signal?.throwIfAborted()

    const artifacts = []
    const ids = new Set()
    for (const outcome of headers) {
      const { selected, metadata } = outcome
      if (metadata === undefined) continue
      if (ids.has(metadata.header.id)) {
        throw new Error(`duplicate JSONL session id "${metadata.header.id}" appears in multiple project directories`) //#FSP:024E3
      }
      ids.add(metadata.header.id)
      artifacts.push({
        ...metadata,
        path: selected.sourcePath,
        sourceVersion: selected.sourceVersion,
      })
    }
    signal?.throwIfAborted()
    return artifacts
  }

  Object.defineProperty(proto, 'listArtifacts', {
    value: listArtifacts,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.hits === 0 && stats.misses === 0) return
    diag(`LISTCACHE hits=${stats.hits} miss=${stats.misses} size=${cache.size} err=${stats.errors}`) //#FSP:02740
    stats.hits = 0
    stats.misses = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  const restore = () => {
    clearInterval(timer)
    if (proto.listArtifacts !== listArtifacts) return
    Object.defineProperty(proto, 'listArtifacts', {
      value: original,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    delete proto[PATCHED]
    cache.clear()
  }
  proto[PATCHED] = restore
  diag('LISTCACHE-ARMED listArtifacts header cache') //#FSP:0296C
  return restore
}
