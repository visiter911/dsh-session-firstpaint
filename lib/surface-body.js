/**
 * 两阶段正文补全：只给 surface 节点补真实正文。
 *
 * ## 背景
 *
 * `lib/slim-memo.js` 让 `coldLogMemo` 存瘦身事件（正文清空），但
 * `Session.deriveMessages()`（types/index.js:858）是**直接读 `this.log[seq]`**
 * 的——它绕过 `snapshotEvents`，所以任何挂在 `snapshotEvents` 上的补正文
 * 都对它无效。线上表现为发消息报 400：
 *
 *     {"code":"empty_message_content",
 *      "message":"Message content must contain non-empty text...",
 *      "param":"messages[1].content"}
 *
 * ## 关键观测（13 个大会话实测）
 *
 * `deriveMessages()` 只读 **surface 节点**，而 surface 节点：
 *
 * | 指标 | 实测值 |
 * |---|---|
 * | 数量 | 375–1,626（中位 739） |
 * | 占全部事件 | 0.4%–3.8% |
 * | **seq 位置** | **100% 落在最后 10%–30%**（8/8 会话） |
 * | 正文体积 | 0.4%–1.9% of 全量 |
 *
 * seq 位置这个发现是关键：surface 节点几乎全在尾部，所以按它们的
 * min–max 跨度回盘很便宜。
 *
 * ## 实测回盘成本
 *
 * | 会话 | 全量回盘 | 只回盘 surface 跨度 | 加速 |
 * |---|---|---|---|
 * | c6fe563f（99,529 条 / 72 MB） | 6,673 ms | **541 ms** | 12× |
 * | 8a18bdc6（73,186 条 / 64 MB） | 5,874 ms | **142 ms** | 41× |
 * | 759b2019（63,602 条 / 55 MB） | 4,609 ms | **463 ms** | 10× |
 * | 67aa8cad（72,247 条 / 54 MB） | 4,406 ms | **326 ms** | 14× |
 * | a84d0598（39,846 条 / 33 MB） | 2,649 ms | **140 ms** | 19× |
 *
 * ## 为什么能这样（而不是靠启发式预测 surface）
 *
 * 尝试过「不跑 fold、只看 `shadowedSeqs` 预测 surface」，18 个会话里
 * 15 个精确、3 个各差 1 条。原因是 `replace` 的嵌套语义与
 * `sourceEventSeqs` 的引用关系耦合，启发式无法精确复刻。
 *
 * 所以这里**老老实实跑 fold**——`Session` 构造时本来就会跑，只是拿
 * `surface.nodes` 而已（623–1,626 个节点，fold 本身很快，慢的是解码）。
 *
 * ## 必须重置 derivedGeneration
 *
 * 替换 `log[seq]` 之后，`deriveMessages()` 会因为 `derivedNodes` 已到
 * `nodes.length` 而**跳过重算**，返回旧的（占位）结果。实测：
 *
 *     替换前首条正文长 27（占位）
 *     替换后但未重置 derived → 仍是 27
 *     重置 derivedGeneration 后 → 13198（真实），与全量 613/613 一致
 *
 * 所以必须把 `derived` / `derivedNodes` / `derivedGeneration` 一并重置。
 */

import { createRangeReader } from './range-reader.js'
import { freezeStoredEvent } from './utils.js'
import { isSkeletonEvent, isSlimmedEvent } from './slim-events.js'
import { compactRecordOfSession } from './compact-view.js'

/**
 * 一次 `rangeReader` 调用最多覆盖多少事件（seq 跨度）——**单次读上限 4096**。
 *
 * ## 为什么从 16384 降到 4096（真机 `.107`，100,975 条会话）
 *
 * 真机观测：`RANGE_TOTAL=123 RANGE_MAX_EVENTS=6201 RANGE_OVER_4096=2`
 *
 *     [94765,100966) events=6201 src=surface-body cost=128ms truncatedReads=0 clampedReads=0
 *     [94765,100966) events=6201 src=surface-body cost=89ms   ← 同一区间第二次
 *
 * 补 surface 正文只按「min–max 跨度」分块，`CHUNK=16384` 时一次就读 6,201 条：
 * 单次延迟被放大到 128ms 量级，且同一区间被读两遍。口径与 `windowed-log.js` 的
 * `boundedRuns(…, maxEvents=4096)` / `PROJECTION_PREFIX_CHUNK=4096` 对齐 —— 单次
 * 读的延迟与峰值内存都变成常数，**总解压条数不变**（同样的 span，只是切成更多段）。
 *
 * 语义完全不变：分块仍按 `[cursor, chunkTo)` 覆盖同一段 seq，`bySeq`/替换逻辑逐条相同。
 */
const CHUNK = 4096

/** 单次读上限（对外可读的名字；与 {@link CHUNK} 同值，口径与 windowed-log 一致）。 */
const MAX_RANGE_EVENTS = 4096

/**
 * 「未注入 reader、自己建单缓存实例」只打一次（`SFP-RANGE-READER-SELF`）。
 *
 * 生产路径不会走到：`index.js` 在 `apply()` 里建**唯一**的共享实例并注入本模块。
 * 这条码存在的意义是让「谁自建了 reader」可 grep —— 旧实现每个模块各建一份，
 * 每份都持有整份压缩日志字节（真机 75 MB 文件 ≈ 65 MB 驻留）。
 */
let selfReaderReported = false

/**
 * 「既没注入 reader、也没给 sessionsRoot」只打一次（`SFP-RANGE-READER-MISSING`）。
 *
 * 此时相关能力**不可用**（`load()` 返回 false，绝不假装成功、绝不偷偷自建）。
 */
let missingReaderReported = false

/**
 * 解析本实例要用的区间读取器（注入优先，其次显式根目录自建，最后不可用）。
 *
 * 三档（与 `write-guard.js` / `query-fast.js` 同口径）：
 *   1. 注入了函数 → 直接用（生产路径：与其它三个入口**共享同一个实例**）；
 *   2. 未注入但给了 `sessionsRoot` → 自建，且 `maxCachedIndexes: 1`
 *      （同一时刻只留一份会话帧索引，其余靠重读文件重建）+ 一次性码 `SFP-RANGE-READER-SELF`；
 *   3. 两者都没有 → 不可用：一次性码 `SFP-RANGE-READER-MISSING`，`load()` 返回 false。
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
      diag( //#FSP:01681
        'SFP-RANGE-READER-SELF at=lib/surface-body.js:resolveRangeReader'
        + ` root=${sessionsRoot} maxCachedIndexes=1`
        + '（未注入 rangeReader：自建单缓存实例；生产路径不应出现，index.js 会注入共享实例）',
      )
    }
    return createRangeReader({ sessionsRoot, diag, maxCachedIndexes: 1 })
  }
  if (!missingReaderReported) {
    missingReaderReported = true
    diag( //#FSP:01831
      'SFP-RANGE-READER-MISSING at=lib/surface-body.js:resolveRangeReader'
      + '（既未注入 rangeReader 也没有 sessionsRoot：surface 正文补全不可用，load() 一律返回 false）',
    )
  }
  return undefined
}

/**
 * 两阶段正文补全器。
 */
export class SurfaceBodyLoader {
  /**
   * @param {object} options - 选项。
   * @param {string | undefined} [options.sessionsRoot] - 会话根目录。
   * @param {(session: object, from: number, to: number) => object[] | undefined} [options.rangeReader]
   *   **注入**的区间读取器（生产路径：与历史页 / 上翻窗 / 写盘防护共享同一个实例）。
   *   未注入且给了 `sessionsRoot` 时自建**单缓存**实例（打一次 `SFP-RANGE-READER-SELF`）；
   *   两者都没有则能力不可用（打一次 `SFP-RANGE-READER-MISSING`，`load()` 返回 false）。
   * @param {(line: string) => void} [options.diag] - 诊断输出。
   */
  constructor({ sessionsRoot, diag, rangeReader } = {}) {
    this.diag = diag ?? (() => {})
    // 绝不在这里无条件下 `createRangeReader()`：旧实现每处各建一份，每份都持
    // 整份压缩日志字节（真机 75 MB ≈ 65 MB 驻留）。解析三档见 `resolveRangeReader`。
    this.rangeReader = resolveRangeReader(rangeReader, sessionsRoot, this.diag)
    this.stats = {
      loads: 0,
      nodes: 0,
      replaced: 0,
      ms: 0,
      failed: 0,
      skipped: 0,
      /** 累计发生「跨度 > 单次读上限、被切片」的补正文次数（一次 load 至多 +1）。 */
      surfaceBodyChunked: 0,
      /** 观测到的**单次 rangeReader 调用**最大 seq 跨度（必须恒 ≤ {@link MAX_RANGE_EVENTS}）。 */
      surfaceBodyMaxChunk: 0,
      /** 2026-12-14：need 扫描里取事件体的次数（元数据路径应为 0，可失败断言）。 */
      needScanBodyReads: 0,
      /** 2026-12-14：严格连续 run 的读盘段数（gap=0，段长=请求条数）。 */
      surfaceBodyRuns: 0,
      /** 2026-12-14：按 run 读回的**被请求** seq 条数（应等于 need.length 累计）。 */
      surfaceBodySeqsRead: 0,
      /** BUG-4：写回被列存容器拒绝（返回 false）的条数，非 0 时本会话不打 `SURFACE_LOADED`。 */
      writeBackRejected: 0,
      /** W15（2026-12-14）：部分替换失败而**跳过** `resetDerived` 的次数（保留旧派生，避免局部空白）。 */
      partialNoReset: 0,
    }
  }

  /**
   * 给一个瘦身构造的 Session 补 surface 节点的真实正文。
   *
   * 幂等：已补过的会话（有 `surfaceBodyLoaded` 标记）直接跳过。
   *
   * @param {object} session - 由瘦身事件构造的 `Session`。
   * @returns {boolean} 是否做了补全。
   */
  load(session) {
    if (session === null || typeof session !== 'object') return false
    if (session[SURFACE_LOADED] === true) { this.stats.skipped += 1; return false }
    const id = session.id
    if (typeof id !== 'string') return false

    const startedAt = Date.now()
    // 1. 跑 fold 拿 surface 节点（必要时会触发，通常已是热的）
    let nodes
    try {
      // ## 红线 1（2026-12-14）：**不再复制** `surface.nodes`
      //
      // 早先是 `[...session.surface.nodes]`：拿 fold 结果的一份**全量浅拷贝**。
      // `surface.nodes` 是宿主 fold 产出的 seq 列表（数百到 1,600 个），复制它没有
      // 任何正确性收益 —— 这里只读（`nodes.length` 与 `for…of`），从不写回，
      // 而 fold 结果在 `load()` 期间由宿主持有、不会中途变更。
      // 直接引用即可：少一次 O(节点数) 的分配，也避免多一份数组被 GC 跟踪。
      nodes = session.surface.nodes
      // 只做**引用**校验（不拷贝）：不是可迭代的 seq 列表就直接判失败。
      if (nodes === null || typeof nodes !== 'object' || typeof nodes.length !== 'number') {
        throw new TypeError('surface.nodes is not an array-like seq list') //#FSP:0262E
      }
    } catch (error) {
      this.stats.failed += 1
      this.diag(`SURFACEBODY-FAIL id=${id.slice(0, 16)} fold ${String(error)}`) //#FSP:026C4
      return false
    }
    if (nodes.length === 0) { this.stats.skipped += 1; return false }

    // 2. 找出真正缺正文的节点 seq（surface 里非消息类事件不需要补）
    const need = []
    // ## 2026-12-14：**不取事件体**找缺正文节点。
    //
    // packed 容器：`seq < prefixLength && !keepEvents.has(seq)` 即内存侧是壳（正文已在
    // 盘上/列里）→ 需要补；keep 命中 = 内存真身，不需要。绝不 `session.log[seq]`。
    // 非 packed（数组/窗口化）：内存读无 IO，保留旧判据兜底（计 `needScanBodyReads`）。
    const recordMeta = compactRecordOfSession(session)
    const packedStore = typeof recordMeta?.store?.isPayload === 'function' ? recordMeta.store : undefined
    const keepMeta = recordMeta?.keepEvents instanceof Map ? recordMeta.keepEvents : undefined
    const prefixMeta = typeof recordMeta?.prefixLength === 'number' && recordMeta.prefixLength > 0
      ? recordMeta.prefixLength : 0
    for (const seq of nodes) {
      if (typeof seq !== 'number') continue
      if (packedStore !== undefined && prefixMeta > 0) {
        if (seq >= prefixMeta) continue
        const kept = keepMeta !== undefined && keepMeta.has(seq)
        if (!kept) need.push(seq)
        continue
      }
      this.stats.needScanBodyReads = (this.stats.needScanBodyReads ?? 0) + 1
      const event = session.log[seq]
      if (event === undefined) continue
      if (mayNeedBody(event)) need.push(seq)
    }
    // ## `need.length === 0` **绝不能**标记已补全（静默丢数据，2026-12-08 修）
    //
    // 判据漏判是必然存在的：正文被清空但标记丢失（克隆 / 手工重建 / 旧版本
    // 产物）、或者出现 `tool/ptc-dispatch` 这类被清过 `content` 却不在旧消息
    // 类型白名单里的类型。这时候 `need` 是空的，但**会话其实缺正文**。
    //
    // 早先这里 `markLoaded(session)` → 本会话再也不会被补 → `deriveMessages`
    // 永远拿到空正文 → 界面空白到重启（`SURFACE_LOADED` 是终态，没有任何
    // 撤销路径）。所以这里只记一次 skipped，**不打标记**：下一次 `load()`
    // 会照常重新跑 fold + 判据，文件落盘或判据修好后就能补上。
    //
    // 代价是「真的不缺正文」的会话每次 `prepare` 都会重算一遍 fold 判据
    // （O(surface 节点数)，非 O(全量)），这个成本可以接受；永久锁死不行。
    if (need.length === 0) {
      this.stats.skipped += 1
      return false
    }
    need.sort((a, b) => a - b)

    // ## 能力不可用：**不假装成功、也不偷偷自建**
    //
    // 没有读取器就无法回盘（`SFP-RANGE-READER-MISSING` 已在构造时打过一次）。
    // 这里只记一次 skipped 并返回 false：**不打 `SURFACE_LOADED`**，
    // 将来真的注入 reader 后同一个会话仍能补（重试机会不被永久锁死）。
    if (this.rangeReader === undefined) {
      this.stats.skipped += 1
      return false
    }

    // 3. **严格连续 run**（gap=0）：只合并 need 中相邻的 seq，绝不夹带未请求 seq。
    //
    // 旧实现按 `[need[0], need[last]+1)` 的 min–max 跨度分块：中间的空洞 seq 被一并
    // 读回（`boundedRuns(gap≈192)` 同理），违反「只读被请求 seq」红线。现在每个 run
    // 长度 = 该 run 的请求条数；run 内若超过单次上限 `CHUNK`，只在**已请求的前缀**上
    // 切段（段内仍全是请求 seq），不扩展任何洞。
    const runs = []
    let runFrom = need[0]
    let runPrev = need[0]
    for (let index = 1; index < need.length; index += 1) {
      const seq = need[index]
      if (seq === runPrev + 1) { runPrev = seq; continue }
      runs.push([runFrom, runPrev + 1])
      runFrom = seq
      runPrev = seq
    }
    runs.push([runFrom, runPrev + 1])
    this.stats.surfaceBodyRuns = (this.stats.surfaceBodyRuns ?? 0) + runs.length
    this.stats.surfaceBodySeqsRead = (this.stats.surfaceBodySeqsRead ?? 0) + need.length
    let replaced = 0
    // ## issue #13 第 1 条：`slices` = **实际读盘切段数**（每次 `rangeReader` 调用 +1）。
    // 早先日志行引用它时变量已被删 → ReferenceError（`need` 非空必走该行）。
    // 与 `surfaceBodyChunked` 的关系：切段 > 1 时说明本批被切成多段读，各 +1。
    let slices = 0
    // 是否**全部**目标 seq 都补到了真身（PR #4 诉求 4）。
    //
    // 只有完整成功才允许打 `SURFACE_LOADED`，否则任何一次失败都会把会话
    // 永久锁死在「已补过」状态：后面即使文件落盘、或临时 I/O 错误恢复，
    // 也再没有重试机会 —— 界面就一直空白到重启。
    let complete = true
    try {
      for (const [runStart, runEnd] of runs) {
        for (let cursor = runStart; cursor < runEnd; cursor += CHUNK) {
          const chunkTo = Math.min(runEnd, cursor + CHUNK)
          // 单次读跨度必须 ≤ 上限（真机不达标项：曾出现 6,201 条的一次读）。
          const spanThis = chunkTo - cursor
          if (spanThis > this.stats.surfaceBodyMaxChunk) this.stats.surfaceBodyMaxChunk = spanThis
          if (spanThis > MAX_RANGE_EVENTS) {
            complete = false
            this.stats.failed += 1
            this.diag( //#FSP:035E1
              `SURFACEBODY-OVERSIZE id=${id.slice(0, 16)} span=${spanThis}`
              + ` limit=${MAX_RANGE_EVENTS} at=lib/surface-body.js:load`,
            )
            break
          }
          let real
          try {
            slices += 1
            real = this.rangeReader(session, cursor, chunkTo)
          } catch (error) {
            complete = false
            this.stats.failed += 1
            this.diag(`SURFACEBODY-FAIL id=${id.slice(0, 16)} [${cursor},${chunkTo}) ${String(error)}`) //#FSP:0376C
            continue
          }
          if (!Array.isArray(real) || real.length === 0) {
            complete = false
            this.stats.failed += 1
            continue
          }
          const bySeq = new Map()
          for (const event of real) {
            if (typeof event?.seq === 'number') bySeq.set(event.seq, event)
          }
          for (const seq of need) {
            if (seq < cursor || seq >= chunkTo) continue
            const hit = bySeq.get(seq)
            // ## issue #13 第 1 条（2026-12-14）：**补回判空**
            //
            // `4b61195` 把跨度读改成严格连续 run 读时删掉了这段：`bySeq` 只含**本 chunk 读回**
            // 的事件，缺条是真实现象（截断/索引缺口）。没有这行会导致
            //   `freezeStoredEvent(undefined)` → 或直接把 `undefined` 写进 `session.log[seq]`，
            // 且 `replaced++` 误加 ⇒ 可能凑满 `replaced === need.length` 打上 `SURFACE_LOADED` 终态。
            // 现在：缺条 → `complete = false` + **continue**（不写 `undefined`、不计数）。
            if (hit === undefined) {
              complete = false
              this.stats.failed += 1
              continue
            }
          // ## 必须深冻结，且用 utils 的宿主同款实现（性能事故）
          //
          // 这里早先是个本地 `freezeEvent`：只冻结 event / data / message /
          // content 数组 / 每个 block，**不碰 block 内部的嵌套对象**
          // （tool-call 的 `arguments`、image 的 `source`…）。
          //
          // 而 `fast-load` 的 live 路径按 `Object.isFrozen(event)` 逐事件分流：
          // 冻结的零拷贝共享，未冻结的走 `structuredClone`。补完正文的事件
          // 全部进 live 路径，所以那批事件一直在被深拷贝 —— 实测重载后仍有
          // `cloned=198860`、`cloned=414805`，与「已深冻结」的预期不符。
          //
          // `freezeStoredEvent` 与宿主 `freezeStoredEvents` 同语义（迭代待办栈，
          // 不用递归，深参数不会爆栈），冻结后 `isEventFrozen` 判定才成立。
          // ## BUG-4：写回必须**可失败**
          //
          // 列存容器（`compact-container.js` 的 `set` trap → `writeIndex`）会在
          // 「该 seq 已被 LRU 淘汰过」时跳过写回并返回 false。早先这里直接
          // `session.log[seq] = ...`：要么在严格模式下被 trap 的 false 抛掉（中断整段
          // 补齐），要么成功但值被丢弃却仍计 `replaced++` → `replaced === need.length`
          // 后打上 `SURFACE_LOADED` 终态标记，之后读到的仍是空正文。
          //
          // 现在用 `Reflect.set` 拿**布尔结果**（Proxy 返回 false 时不抛，而是返回 false；
          // 真数组正常写入返回 true），失败按 `complete=false` 处理：不打终态标记，
          // 留着重试机会，并计入 `writeBackRejected`。
          const frozen = freezeStoredEvent(hit)
          const wrote = Reflect.set(session.log, seq, frozen)
          if (wrote !== true) {
            complete = false
            this.stats.writeBackRejected += 1
            this.diag( //#FSP:04357
              `SURFACEBODY-WRITE-REJECTED id=${id.slice(0, 16)} seq=${seq}`
              + '（列存前缀写回被拒：该 seq 已被淘汰/越界，真身没有落进保留集）',
            )
            continue
          }
         replaced += 1
      }
    }
      }
  } catch (error) {

      complete = false
      this.stats.failed += 1
      this.diag(`SURFACEBODY-FAIL id=${id.slice(0, 16)} ${String(error)}`) //#FSP:044D2
    }

    // ## W15（2026-12-14）：**只有全部成功才 reset derived**
    //
    // 旧实现无条件 `resetDerived(session)`：回盘中途失败（catch 置 `complete=false`、
    // 或写回被拒 / 部分 seq 没拿到真身）时，仍把 derived 全部作废重算 ——
    // 于是用户看到的是「正文一半真、一半空的局部空白」，而且下一次重试前
    // 每次都重新折一遍（成本白付）。
    //
    // 现在：
    //   - 全部换成真身（`complete && replaced === need.length`）→ reset + markLoaded；
    //   - 部分成功 → **保留旧派生**（不 reset），让界面继续显示上一次的完整结果，
    //     并计数 `partialNoReset`，下一次重试成功后再一次性生效。
    //     （partial 时已经写进去的真身仍在 `session.log` 里，重试会命中缓存、不再重读。）
    const fullyReplaced = complete && replaced === need.length
    if (fullyReplaced) {
      // 4. 重置 derived，否则 deriveMessages 不会重算
      resetDerived(session)
    } else {
      this.stats.partialNoReset += 1
      this.diag( //#FSP:0498C
        `SURFACEBODY-PARTIAL-KEEP id=${id.slice(0, 16)} complete=${String(complete)}`
        + ` replaced=${replaced}/${need.length}`
        + '（部分失败不做 resetDerived：保留旧派生，避免"一半真一半空"的局部空白）',
      )
    }
    // 只有**全部**目标 seq 都换成真身时才标记已补全（PR #4 诉求 4）。
    // 失败 / 残缺时留着重试机会：文件后来才落盘（fork 子会话）、临时 I/O
    // 错误恢复、以及「窗口化只覆盖了部分节点」都靠这个重试。
    if (fullyReplaced) markLoaded(session)

    if (slices > 1) this.stats.surfaceBodyChunked = (this.stats.surfaceBodyChunked ?? 0) + 1
    const ms = Date.now() - startedAt
    this.stats.loads += 1
    this.stats.nodes += nodes.length
    this.stats.replaced += replaced
    this.stats.ms += ms
    // ## issue #13 第 1 条：`lo`/`hi` **仅用于日志与统计口径**（不恢复跨度读）。
    // 早先这两处在跨度读改造时被删，日志行却没跟着改 → 必然 ReferenceError。
    const lo = need[0]
    const hi = need[need.length - 1] + 1
    this.diag( //#FSP:04C97
      `SURFACEBODY id=${id.slice(0, 16)} nodes=${nodes.length} need=${need.length}`
      + ` replaced=${replaced} span=[${lo},${hi}) cost=${ms}ms`
      // 切片证据：单次读跨度上限 4096（真机不达标项：曾出现 6,201 条的一次读）。
      + ` slices=${slices} maxChunk=${this.stats.surfaceBodyMaxChunk}`
      + ` chunkLimit=${MAX_RANGE_EVENTS} chunked=${this.stats.surfaceBodyChunked}`
      + ` writeRejected=${this.stats.writeBackRejected} partialNoReset=${this.stats.partialNoReset}`,
    )
    return replaced > 0
  }

  /**
   * 统计快照。
   *
   * @returns {object} 计数。
   */
  snapshot() {
    return { ...this.stats }
  }
}

/** 已补全标记。 */
const SURFACE_LOADED = Symbol.for('dsh.sessionFirstpaint.surfaceBodyLoaded')

/**
 * 判断一个事件是否为瘦身产物、需要补回正文。
 *
 * ## 只认标记，不看内容（三次线上事故的结论）
 *
 * 前两版都试图靠内容判断，都错了：
 *
 * **第一版**：`content.length === 1 && content[0].text === ''`。
 * 只认单块，多文本块的消息被判为「有正文」，空正文进请求体 →
 * `400 [code=empty_message_content] param=messages[1].content`。
 *
 * **第二版**：改成「所有块都是空 text/reasoning 才需要补」。
 * 仍然错，而且错得更隐蔽：混合块消息（`[reasoning, text(""), tool-call]`）
 * 因为含 `tool-call` 被判为「有内容」，文本块永远不补。实测 c6fe563f
 * 有 **10,553 条**这种消息，`deriveMessages` 出来的 1,194 个文本块
 * **100% 是空串**——界面上用户文字和助手回复全部消失。
 *
 * 反过来也不成立：磁盘上本来就存在 1,908 条合法的「文本块全空」消息
 * （全部形如 `[reasoning(""), tool-call]`，模型没输出思考内容），
 * 和瘦身产物长得一模一样。任何"看内容"的判据都会把这两类混在一起。
 *
 * 所以最终方案是**由清空方打标记**：`slimEvent` 真的清掉正文时登记进
 * `MARKERS.slimmed`（WeakSet），这里只认标记。
 *
 * `content.length === 0` 也不需要处理：宿主用它表达「空节点只占 surface
 * 位置、不进历史」，`deriveEventMessage` 返回 null 并丢弃。塞占位会把本该
 * 消失的消息救活，反而制造 400。
 *
 * ## 判据与 `write-guard.isPlaceholderBody` 逐字对齐（不设类型白名单）
 *
 * 早先这里多了两道闸：`MESSAGE_EVENT_TYPES` 白名单 + 「`message.content`
 * 必须是数组」。两者都会**静默漏补**，方向相反地丢数据：
 *
 *   - **类型白名单漏判**：`slimEvent` 会清空 `tool/ptc-dispatch.data.content`
 *     并打标记，但该类型不在 5 个消息类型里 → 这里判 false → 该节点的正文
 *     永远不补。写盘侧（`write-guard`）早已去掉白名单，展示侧却没跟上，
 *     于是同一份数据「写盘侧认为缺、展示侧认为不缺」。
 *   - **`content` 形状漏判**：`data.message` 不是对象（宿主某些类型的合法
 *     形状，如部分 `tool/result`）时判 false → 同样永不补。
 *
 * 标记是「清空方自己打的」确证，与类型、与 `data` 形状都无关。判据越窄，
 * 漏判面越大，而漏判的后果是**永久空正文**（`markLoaded` 一打就没救）。
 * 所以这里与 `write-guard` 完全一致：骨架 或 瘦身标记。
 *
 * 代价：极少量的「标了但确实没正文可补」的事件会让 `need` 多几条 →
 * 多一次回盘尝试。**失败不再打 `markLoaded`**（见 `load()` 里的说明），
 * 所以这个代价不会变成数据错误。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否缺正文。
 */
function mayNeedBody(event) {
  if (event === null || typeof event !== 'object') return false
  // ## 窗口化骨架：任何类型都算「需要补」（0.5.7）
  //
  // 骨架的正文被整体压掉（非消息类型连 `data` 容器都只剩标量），
  // 所以判据不能只限消息类。
  //
  // 这条很关键：`surface.nodes` 里如果混进骨架而这里判 false，
  // 该节点就**永远不会**被补正文 → `deriveMessages` 拿到空正文 →
  // 发消息报 `400 empty_message_content`。实测 0.5.6 只在
  // `user/message` 等 5 个类型上判定，骨架化其它类型时整条链会静默漏补。
  if (isSkeletonEvent(event)) return true
  // 瘦身标记：与 `write-guard.isPlaceholderBody` 同一条判据，不看类型、
  // 不看块数、不看 `content` 形状。
  return isSlimmedEvent(event)
}

/**
 * 重置 derived 缓存，让 `deriveMessages()` 重算。
 *
 * 三者必须一起重置：只看 `derived` 清空不够，`derivedNodes` 已等于
 * `nodes.length` 时循环体不会执行。
 *
 * @param {object} session - Session 实例。
 * @returns {void}
 */
function resetDerived(session) {
  try {
    session.derived = []
    session.derivedNodes = 0
    session.derivedGeneration = -1
  } catch {
    // 字段只读时尽力而为
  }
}

/**
 * 标记已补全。
 *
 * @param {object} session - Session 实例。
 * @returns {void}
 */
function markLoaded(session) {
  try {
    Object.defineProperty(session, SURFACE_LOADED, {
      value: true,
      writable: false,
      configurable: true,
      enumerable: false,
    })
  } catch {
    // 标记失败只会导致重复补，不影响正确性
  }
}

export { mayNeedBody, SURFACE_LOADED, CHUNK }
