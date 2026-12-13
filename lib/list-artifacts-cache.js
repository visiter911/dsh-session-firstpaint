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
 * 形状摘要（C5）：**字段名集合 + 类型**，不是只看 12 个标量值。
 *
 * 早先是 `sortKeysDeep` 深拷贝整份 artifact 再 `JSON.stringify`（整份快照）；后来
 * 收窄成 12 个标量字段（新增/缺失字段不可见）。现在只递归形状：对象取排序后的键名
 * 与各值类型，数组取长度与首元素类型，深度上限 3；不复制元素、不字符串化整份对象。
 * @param {unknown} value - 待摘要的值。
 * @param {number} [depth] - 当前深度。
 * @returns {string} 形状摘要。
 */
function shapeDigest(value, depth = 0) {
  if (value === null) return 'null'
  const type = typeof value
  if (type !== 'object') return type
  if (Array.isArray(value)) {
    return `[${value.length}|${value.length === 0 ? '' : shapeDigest(value[0], depth + 1)}]`
  }
  if (depth >= 3) return 'object'
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${key}:${shapeDigest(value[key], depth + 1)}`).join(',')}}`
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
 * 浅层判断 metadata/header 是否带**数组**值（红线 1：数组不进缓存）。
 * 只扫一层；真有数组就放弃该条缓存，不做深拷贝。
 * @param {object | undefined} metadata - `readGenerationHeader` 返回值。
 * @returns {boolean} 是否含数组值。
 */
function metadataHasArray(metadata) {
  if (metadata === null || typeof metadata !== 'object') return false
  for (const holder of [metadata, metadata.header]) {
    if (holder === null || typeof holder !== 'object') continue
    for (const value of Object.values(holder)) if (Array.isArray(value)) return true
  }
  return false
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
    diag('SFP-LISTCACHE-SKIP reason=listArtifacts-not-found（0.3.0 若改为 private 则在此显式跳过）') //#FSP:01275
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
  /** 自检状态：数组形状下首次调用逐条对拍，只有完全一致才启用缓存。 */
  const verify = { enabled: false }
  // 原 readGenerationHeader 在哪个原型上，就在这里解析一次
  const headerProto = prototypeWith(persistence, 'readGenerationHeader')
  if (headerProto === undefined) {
    diag('SFP-LISTCACHE-SKIP reason=readGenerationHeader-not-found') //#FSP:01517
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
    diag('SFP-LISTCACHE-SKIP reason=statSync-unavailable') //#FSP:0166F
    return () => {}
  }

  /** sourcePath → { key, metadata }（只存 header 级元数据，不存数组；见 setCache guard）。 */
  const cache = new Map()
  /** 计数：命中/未命中/异常/跳过/形状透传。 */
  const stats = { hits: 0, misses: 0, errors: 0, skips: 0, delegations: 0, shapeProbeReads: 0 }
  /** 宿主返回值形状（O-030-1）：未判定 / array（0.2.x）/ object（0.3.0）/ unknown。 */
  const shapes = { decided: false, kind: 'unknown' }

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
      // 红线 1：缓存**不得 pin 数组**。header 正常是标量小对象；一旦出现数组
      // （或 metadata 本身带数组），该条**不缓存**并计数，绝不把数组存进 Map。
      if (metadataHasArray(metadata)) {
        stats.skips += 1
      } else {
        cache.set(selected.sourcePath, { key, metadata })
        while (cache.size > MAX_ENTRIES) {
          const oldest = cache.keys().next().value
          if (oldest === undefined) break
          cache.delete(oldest)
        }
      }
    }
    stats.misses += 1
    return metadata
  }

  /**
   * 判定宿主 `listArtifacts` 返回值形状（O-030-1）。
   * 0.2.x 是 `Array<artifact>`；0.3.0 是 `{ artifacts, revisions }`。
   * @param {unknown} value - 原实现返回值。
   * @returns {'array' | 'object' | 'unknown'} 形状。
   */
  function detectShape(value) {
    if (Array.isArray(value)) return 'array'
    if (value !== null && typeof value === 'object' && Array.isArray(value.artifacts)) return 'object'
    return 'unknown'
  }

  /**
   * 逐块（≤ 8）按序产出 artifact。
   *
   * 红线 1：不再建 `new Array(generations.length)` 的 outcome 全表；任何时刻只保留
   * 一块（≤8）的结果 + 返回数组本身（宿主契约的返回值）。
   *
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @param {((artifact: object, index: number) => void) | undefined} sink - 逐条回调（验证用）。
   * @param {boolean} keep - 是否收进返回数组（验证路径 false，避免第二份全量）。
   * @returns {Promise<object[]>} artifacts（keep=false 时为空数组）。
   */
  async function collectArtifacts(signal, sink, keep) {
    signal?.throwIfAborted()
    if (typeof this.ensureRootEncoding === 'function') await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const generations = await this.listGenerations(signal)
    const artifacts = []
    const ids = new Set()
    const CONCURRENCY = 8
    let produced = 0
    for (let start = 0; start < generations.length; start += CONCURRENCY) {
      const end = Math.min(generations.length, start + CONCURRENCY)
      const pending = []
      for (let index = start; index < end; index += 1) {
        pending.push(readOneArtifact.call(this, generations[index], signal))
      }
      const outcomes = await Promise.all(pending)
      for (const outcome of outcomes) {
        if (outcome.error !== undefined) throw outcome.error //#FSP:028FB
        const artifact = outcome.artifact
        if (artifact === undefined) continue
        const id = artifact.header.id
        if (ids.has(id)) {
          throw new Error(`duplicate JSONL session id "${id}" appears in multiple project directories`) //#FSP:029BE
        }
        ids.add(id)
        if (keep) artifacts.push(artifact)
        if (sink !== undefined) sink(artifact, produced)
        produced += 1
      }
    }
    signal?.throwIfAborted()
    return artifacts
  }

  /**
   * 读一条 generation 的 artifact；可跳过错误（unsupported/corruption）按宿主语义跳过。
   * @param {object} selected - `listGenerations` 的元素。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<{artifact?: object, error?: unknown}>} 结果。
   */
  async function readOneArtifact(selected, signal) {
    try {
      const metadata = await cachedHeader.call(this, selected, undefined, signal)
      if (metadata === undefined) return { artifact: undefined }
      return { artifact: { ...metadata, path: selected.sourcePath, sourceVersion: selected.sourceVersion } }
    } catch (error) {
      if (error != null && (error.name === 'SessionFormatUnsupportedError'
        || error.name === 'SessionPersistenceCorruptionError')) {
        return { artifact: undefined }
      }
      return { error }
    }
  }

  /**
   * 首次调用：探测返回值形状；数组形状**只探 1 条**做形状对拍（C5：不走第二遍全量
   * list/header 读取）。对象形状（0.3.0 `{artifacts,revisions}`）原样透传、不缓存。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<unknown>} 原实现的返回值（与宿主同形状）。
   */
  async function detectAndVerify(signal) {
    let theirs
    try {
      theirs = await original.call(this, signal)
    } catch (error) {
      stats.errors += 1
      diag(`SFP-LISTCACHE-SKIP reason=probe-throw type=${typeof error}（形状未知：本次原样冒泡，下次重试）` //#FSP:0309B
        + ' at=lib/list-artifacts-cache.js:detectAndVerify')
      throw error //#FSP:03163
    }
    const kind = detectShape(theirs)
    shapes.kind = kind
    shapes.decided = true
    if (kind !== 'array') {
      stats.skips += 1
      const detail = kind === 'object'
        ? 'object-shape（0.3.0 返回 {artifacts,revisions}：原样透传，不缓存）'
        : `unexpected-shape type=${theirs === null ? 'null' : typeof theirs}（原样透传，不缓存）`
      diag(`SFP-LISTCACHE-SKIP reason=${detail}` + ' at=lib/list-artifacts-cache.js:detectAndVerify') //#FSP:03300
      return theirs
    }
    verify.enabled = await probeArrayShape.call(this, theirs, signal)
    diag(`LISTCACHE-VERIFY ${verify.enabled ? 'ok' : 'MISMATCH'}` //#FSP:033D1
      + ` list=${theirs.length} shapeProbeReads=${stats.shapeProbeReads}`)
    if (!verify.enabled) {
      stats.skips += 1
      diag('SFP-LISTCACHE-SKIP reason=shape-mismatch（全部走原实现）') //#FSP:0349F
    }
    return theirs
  }

  /**
   * 数组形状自检（C5）：**只探 1 条**。
   *
   * 用宿主结果第一条的 `path/sourceVersion` 走本模块 `readOneArtifact`（= `cachedHeader`
   * = 宿主 `readGenerationHeader` 一次），重建 1 条 artifact 与同一条做形状摘要对拍。
   * 不再调用 `collectArtifacts`（那会再读一遍全部 header）。
   * @param {object[]} theirs - 宿主 `listArtifacts` 的数组结果。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<boolean>} 形状是否一致。
   */
  async function probeArrayShape(theirs, signal) {
    const sample = theirs.find((item) => item !== null && typeof item === 'object' && typeof item.path === 'string')
    if (sample === undefined) return theirs.length === 0
    const selected = { sourcePath: sample.path, sourceVersion: sample.sourceVersion }
    stats.shapeProbeReads += 1
    let outcome
    try {
      outcome = await readOneArtifact.call(this, selected, signal)
    } catch (error) {
      stats.errors += 1
      diag(`SFP-LISTCACHE-SKIP reason=shape-probe-throw ${String(error?.message ?? error).replace(/\s+/gu, ' ').slice(0, 120)}（降级为原样透传）` //#FSP:03921
        + ' at=lib/list-artifacts-cache.js:probeArrayShape')
      return false
    }
    if (outcome.error !== undefined) {
      stats.errors += 1
      diag(`SFP-LISTCACHE-SKIP reason=shape-probe-error ${String(outcome.error?.message ?? outcome.error).replace(/\s+/gu, ' ').slice(0, 120)}（降级为原样透传）` //#FSP:03A5E
        + ' at=lib/list-artifacts-cache.js:probeArrayShape')
      return false
    }
    const ours = outcome.artifact
    if (ours === undefined) return false
    if (ours.path !== sample.path || ours.sourceVersion !== sample.sourceVersion) return false
    return shapeDigest(ours) === shapeDigest(sample)
  }

  /**
   * `listArtifacts` 入口：形状未判定先探测；数组形状走快路径，其余原样透传。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<unknown>} 与宿主同形状。
   */
  async function listArtifacts(signal) {
    if (!shapes.decided) return detectAndVerify.call(this, signal)
    if (shapes.kind !== 'array' || verify.enabled !== true) {
      stats.delegations += 1
      return original.call(this, signal)
    }
    return collectArtifacts.call(this, signal, undefined, true)
  }

  Object.defineProperty(proto, 'listArtifacts', {
    value: listArtifacts,
    writable: true,
    configurable: true,
    enumerable: false,
  })

  const timer = setInterval(() => {
    if (stats.hits === 0 && stats.misses === 0 && stats.skips === 0
      && stats.delegations === 0 && stats.errors === 0 && stats.shapeProbeReads === 0) return
    diag(`LISTCACHE hits=${stats.hits} miss=${stats.misses} size=${cache.size} err=${stats.errors}` //#FSP:03FD0
      + ` skip=${stats.skips} shape=${shapes.kind} delegations=${stats.delegations}`
      + ` shapeProbeReads=${stats.shapeProbeReads}`)
    stats.hits = 0
    stats.misses = 0
    stats.errors = 0
    stats.skips = 0
    stats.delegations = 0
    stats.shapeProbeReads = 0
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
  diag('LISTCACHE-ARMED listArtifacts header cache') //#FSP:042E6
  return restore
}
