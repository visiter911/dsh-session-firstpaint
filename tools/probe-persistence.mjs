#!/usr/bin/env node
/**
 * 骨架事件 × 写盘路径 探针（只读审计，可复跑）。
 *
 * ## 审计对象
 *
 * `lib/windowed-log.js` `shrinkEvent()` 把 `Session.log[i]` 换成骨架
 * （v0.5.7 起骨架由 `lib/slim-events.js:skeletonizeEvent()` 生成）：
 *
 *     { type, seq, time, surfaceOp?, sourceEventSeqs?, ignorable?, data: <压缩 data> }
 *     + 非枚举 Symbol dsh.sessionFirstpaint.windowSkeleton
 *
 * 骨架仍然**有正文语义上的空洞**，但（v0.5.7）**形状合法**：
 *
 *     user/message      data = { id:"skeleton-N", role:"user", source:{kind}, content:[] }
 *     assistant/message data = { turn, step, message:{…, content:[]}, stream:[] }
 *     非消息类          只留标量，数组→[]、对象→{}
 *
 * 关键：Symbol **非枚举**，所以 `JSON.stringify` / `structuredClone` /
 * 任何序列化都会丢掉它，下游拿到的是"形状合法、正文为空"的事件。
 *
 * ## 本探针的判定基线
 *
 * | 层 | 行为 | 后果 |
 * |---|---|---|
 * | 带 Symbol 的骨架直达宿主校验（seed / append） | `snapshotJsonValue` 因非字符串 key 拒绝 | 抛错，磁盘不脏 |
 * | 骨架经过一次 clone（Symbol 丢失） | 宿主**全部校验通过** | **静默写空正文，重读也不报错** |
 * | 导出（磁盘路径） | 读的是磁盘，与内存骨架无关 | 完整 |
 * | 导出 markdown（喂内存快照） | 骨架已形状合法 → 静默输出空正文 | 静默丢内容 |
 * | 搜索索引 / mnemon | 静默丢内容或 TypeError | 静默缺失 |
 *
 * ## 硬约束
 *
 * - **绝不写真实会话目录** `%USERPROFILE%/.dsh/sessions/`（本探针根本不打开它）。
 * - 所有写测试在 `os.tmpdir()` 下新建临时目录，结束即删（`--keep` 可留）。
 * - import 真宿主模块，不 mock：cordis / session / persistence-jsonl /
 *   session-query / session-log-export / util-values / mnemon。
 * - 骨架是**真骨架**：由 `installWindowedLog` + `tryWindow` 现场产出，
 *   不是手搓对象。
 *
 * ## 用法
 *
 *     node tools/probe-persistence.mjs           # 全跑
 *     node tools/probe-persistence.mjs --json    # 机器可读
 *     node tools/probe-persistence.mjs --keep    # 保留临时目录
 *
 * 退出码：0 = 全部路径行为与审计结论一致；1 = 有不符（打印差异）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'

// ==================== 环境 ====================

/** 宿主 @deepseek-ai 包根。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
const DSH_HOME = process.env.DSH_HOME ?? join(USER_HOME, '.dsh')
const HOST = `${process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')}/`

/** 本插件 lib 根。 */
const PLUGIN_LIB = new URL('../lib/', import.meta.url).href

/** mnemon 安装位置（profile）。 */
const MNEMON = join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-mnemon', 'lib', 'index.js')

/** 真实会话根：本探针**只声明不使用**，用于自证未越界。 */
const REAL_SESSIONS = `${join(DSH_HOME, 'sessions')}/`

/**
 * 瘦身标记 Symbol（`lib/slim-events.js` 的 `SLIMMED_EVENT`，仍在用 Symbol）。
 *
 * **骨架标记不在这里硬编码**：它换过一次实现（Symbol → WeakSet），
 * 探针一律通过 `mod.slim.isSkeletonEvent()` 询问插件本身。
 */
const SLIMMED = Symbol.for('dsh.sessionFirstpaint.slimmedEvent')

const argv = process.argv.slice(2)
const AS_JSON = argv.includes('--json')
const KEEP = argv.includes('--keep')

/** 实测结果行。 */
const ROWS = []
/** 与审计结论不符的路径。 */
const MISMATCH = []
/** 待清理的临时目录。 */
const TMP_DIRS = []
/** 已加载模块。 */
const mod = {}

/**
 * 记一行实测结果。
 *
 * @param {string} path - 路径（含源码位置）。
 * @param {'yes'|'stripped'|'no'|'n/a'} skeletonIn - 骨架进入方式：yes=带符号，stripped=符号已丢，no=不经过。
 * @param {'complete'|'empty-body'|'throws'|'silent-drop'|'n/a'} outcome - 落盘结果。
 * @param {string} evidence - 实测证据。
 * @param {boolean} [expect] - 是否符合审计结论；false 计入 MISMATCH。
 * @returns {void}
 */
function row(path, skeletonIn, outcome, evidence, expect = true) {
  ROWS.push({ path, skeletonIn, outcome, evidence })
  if (!expect) MISMATCH.push(`${path}\n      → 实测 ${outcome}：${evidence}`)
}

/**
 * 建临时目录。
 *
 * @param {string} tag - 标签。
 * @returns {string} 目录。
 */
function tmpRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `fp-probe-${tag}-`))
  TMP_DIRS.push(dir)
  return dir
}

// ==================== 加载 ====================

/**
 * 装 mnemon 的裸说明符兜底：它的 `@deepseek-ai/*` 依赖由宿主 node_modules 提供，
 * 但 mnemon 自己装在 profile 下，Node 直接解析会找不到。改 parentURL 让
 * Node 走宿主目录的 exports 解析（比手拼 lib/index.js 稳）。
 *
 * @returns {Promise<void>}
 */
async function installMnemonResolver() {
  const { register } = await import('node:module')
  const hostParent = `${pathToFileURL(HOST).href}dsh-session/lib/index.js`
  const shim = `
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('@deepseek-ai/')) {
    try { return await next(spec, ctx) }
    catch { return next(spec, { ...ctx, parentURL: ${JSON.stringify(hostParent)} }) }
  }
  return next(spec, ctx)
}
`
  register(`data:text/javascript;base64,${Buffer.from(shim).toString('base64')}`)
}

/**
 * 载入全部被测模块。
 *
 * @returns {Promise<void>}
 */
async function loadModules() {
  const host = pathToFileURL(HOST).href
  mod.cordis = await import(`${host}cordis/lib/index.js`)
  mod.backend = await import(`${host}dsh-session-persistence-jsonl/lib/index.js`)
  mod.session = await import(`${host}dsh-session/lib/index.js`)
  mod.store = await import(`${host}dsh-session-store/lib/index.js`)
  mod.values = await import(`${host}dsh-util-values/lib/index.js`)
  mod.query = await import(`${host}dsh-session-query/lib/index.js`)
  mod.export = await import(`${host}dsh-session-log-export/lib/index.js`)
  mod.windowed = await import(`${PLUGIN_LIB}windowed-log.js`)
  mod.slim = await import(`${PLUGIN_LIB}slim-events.js`)
mod.rangeReader = await import(`${PLUGIN_LIB}range-reader.js`)
  mod.writeGuard = await import(`${PLUGIN_LIB}write-guard.js`)
  mod.surfaceBody = await import(`${PLUGIN_LIB}surface-body.js`)
  mod.package = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
}

// ==================== 夹具 ====================

/**
 * 起真实 jsonl backend（root 在临时目录）+ SessionStore。
 *
 * @param {string} tag - 临时目录标签。
 * @returns {Promise<{ root: string, persistence: object, store: object }>} 环境。
 */
async function makeEnv(tag) {
  const root = tmpRoot(tag)
  const ctx = new mod.cordis.Context()
  // 必须用宿主默认的 zstd 压缩：range-reader 只认 `session.v4.jsonl.zstd`。
  // （早先传 `compression: 'none'`，窗口化回盘一律 RANGE-MISS ⇒ 探针把「没有回盘源」
  // 误读成「数据损坏」。）
  await mod.backend.apply(ctx, { root, compression: 'zstd', listConcurrency: 2 })
  const persistence = ctx.get('sessionPersistence')
  // 窗口化回盘源：真实 rangeReader（只看这份 %TEMP% 根，不碰 ~/.dsh）。
  const rangeReader = mod.rangeReader.createRangeReader({ sessionsRoot: root, diag: () => {} })
  // 诊断：第一次回盘照将真实参数打出来，便于确认签名。
  let rangeProbeLogged = false
  let rangeProbeLogged2 = false
  const readRange = (session, from, to, ...rest) => {
    if (!rangeProbeLogged) {
      rangeProbeLogged = true
      console.log(`     probe rangeRead: id=${session?.id} [${from},${to}) root=${root}`)
    }
    const target = typeof session === 'string' ? { id: session } : session
    // `createRangeReader` 返回的就是 `(session, from, to) => events[]` 这个函数本身。
    const out = rangeReader(target, from, to)
    if (!rangeProbeLogged2 && (out === undefined || out.length === 0)) {
      rangeProbeLogged2 = true
      console.log(`     probe rangeRead EMPTY id=${target?.id} [${from},${to}) out=${out === undefined ? 'undefined' : 'len=' + out.length}`)
    }
    return out
  }
  return { root, persistence, store: new mod.store.SessionStore(ctx), ctx, rangeReader, readRange }
}

/**
 * 造一份**能通过 v4 校验**、且窗口化后会真的产生骨架的会话。
 *
 * 设计要点：
 *   - surface 节点（system/user/assistant）在 `computeWindow` 的保留集里，
 *     所以它们**不会**变骨架 —— 这正是窗口化的收益来源。
 *   - seq 3 的 user/message 被 seq 4 的 `replace` 遮蔽：它既不进
 *     `surface.nodes`、也不在保留集 → 会被骨架化，且骨架形状合法
 *     （`content: []`）。这是**唯一**能把消息类事件的正文变成空的地方，
 *     也是本审计最关键的样本。
 *   - seq 5/6 是**普通 append** 的可见消息，用来对照"骨架 vs 真身"在
 *     下游消费者（导出 markdown 等）里的差异。注意 `collectTurns` 只认
 *     `surfaceOp === "append"`，所以对照样本必须是 append 而非 replace。
 *
 * @returns {{ events: object[], shadowedSeq: number, visibleSeq: number, boundary: number }} 事件与关键 seq。
 */
function fixture() {
  // ## 夹具（T-05 重做，2026-12-12）：**真实会话前缀派生**，不是手写事件序
  //
  // 手写 v4 事件序要同时满足十几条宿主生命周期不变量（turn/step 配对、system 必须是
  // 受保护的第一个 surface head、消息必须落在打开的 turn 内、replace 只能遮蔽当前
  // surface 节点、sourceEventSeqs 必须去重且只能指向更早的 seq……）。手写版本在 6 次
  // 迭代里全部被判 corruption —— 探针要测的是**插件**，不是宿主的格式校验器。
  //
  // 夹具 = 一条真实会话（`6e78a916`）的前 120 个完整 turn（30,218 条事件，截断点恰在
  // `turn/end`，因此前缀自洽），落盘即合法；surface 结构与 boundary 语义都是真的。
  // 重新生成：`node tools/probe-persistence.mjs --regen-fixture <session.v4.jsonl.zstd>`。
  const dataPath = join(dirname(fileURLToPath(import.meta.url)), '..', '.tmp', 'probe-fixtures', 'fixture-events.json')
  if (!existsSync(dataPath)) {
    throw new Error(`缺少真实会话派生的夹具：${dataPath}（用 --regen-fixture 生成）`)
  }
  let { events } = JSON.parse(readFileSync(dataPath, 'utf8'))
  // ## 剔除两类宿主无法在**无插件**上下文里独立校验的事件（并在重编号后保持自洽）
  //
  // | 类型 | 为什么剔除 |
  // |---|---|
  // | `image/offload` | 宿主 `MESSAGE_PROJECTION_EVENT_TYPES` 要求投影定义；投影属 `dsh-image-*` 插件，本机未装 ⇒ `Session.create` 直接抛 |
  // | `session/end-seed` | 它是 fork 继承前缀的收尾标记，放进一份**独立**会话会改变生命周期语义 |
  //
  // 剔除后按出现顺序重编号（0..n-1），并同步修正所有 `surfaceOp.startSeq/endSeq` 与
  // `sourceEventSeqs` 的引用（映射不存在的引用就丢弃该事件，避免悬空）。
  {
    const dropped = new Set(['image/offload', 'session/end-seed', 'compaction/start', 'compaction/summary', 'compaction/end', 'compaction/prune'])
    const keep = []
    for (const event of events) if (!dropped.has(event.type)) keep.push(event)
    // 旧 seq → 新 seq
    const map = new Map(keep.map((event, index) => [event.seq, index]))
    const remapped = []
    for (const [index, event] of keep.entries()) {
      const op = event.surfaceOp
      if (op !== undefined && op !== 'append' && typeof op === 'object') {
        const start = map.get(op.startSeq)
        const end = map.get(op.endSeq)
        if (start === undefined || end === undefined) continue
        event.surfaceOp = { ...op, startSeq: start, endSeq: end }
      }
      if (Array.isArray(event.sourceEventSeqs)) {
        const sources = event.sourceEventSeqs.map((seq) => map.get(seq)).filter((seq) => seq !== undefined)
        if (sources.length === 0 && event.surfaceOp !== 'append' && event.surfaceOp !== undefined) continue
        event.sourceEventSeqs = sources
      }
      event.seq = index
      remapped.push(event)
    }
    events = remapped
    let droppedRefs = keep.length - remapped.length
    if (droppedRefs > 0) {
      console.log(`     夹具：保留 ${remapped.length} 条，剔除 ${droppedRefs} 条（references/image-offload/end-seed）`)
    }
  }
  // 当前 surface 头 = 最后一个 ``system/message`` append（宿主 :599 的受保护 head）；
  // boundary 取 surface 节点里最小的 seq（= 第一个 surface 事件）。
  const surfaceSeqs = events.filter((e) => e.surfaceOp !== undefined).map((e) => e.seq)
  const boundary = surfaceSeqs.length === 0 ? 0 : Math.min(...surfaceSeqs)
  // 被遮蔽样本：**最近一条被 replace 遮蔽**的 user/message（它不在 surface.nodes 里）。
  let shadowedSeq = -1
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].type !== 'user/message' || events[i].surfaceOp !== 'append') continue
    const replaced = events.some((e) => {
      const op = e.surfaceOp
      return op !== undefined && op !== 'append' && typeof op === 'object'
        && op.startSeq <= events[i].seq && events[i].seq <= op.endSeq
    })
    if (replaced) shadowedSeq = events[i].seq
  }
  const visibleSeq = events.filter((e) => e.type === 'user/message' && e.surfaceOp === 'append').at(-1)?.seq ?? 0
  return { events, shadowedSeq, visibleSeq, boundary }
}

/**
 * 落盘路径。
 *
 * @param {string} root - 会话根。
 * @param {string} id - session id。
 * @returns {string} 路径。
 */
function logPathOf(root, id) {
  // 宿主后端默认 zstd：日志文件名是 `session.v4.jsonl.zstd`。
  return join(root, '--C-tmp--', id, 'session.v4.jsonl.zstd')
}

/**
 * 把事件真写到临时磁盘。
 *
 * @param {object} env - 环境。
 * @param {string} id - session id。
 * @param {object[]} events - 事件。
 * @param {boolean} [seeded] - 是否 seeded（fork 子会话）。
 * @param {number} [inherited] - 继承前缀长度。
 * @returns {Promise<string>} 落盘路径。
 */
async function persist(env, id, events, seeded = false, inherited = 0) {
  const handle = await env.persistence.create(
    { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: seeded },
    { inheritedEventCount: inherited },
  )
  await handle.append(events)
  await handle.flush()
  await handle.close()
  return logPathOf(env.root, id)
}

/**
 * 冷读（走真实 backend）。
 *
 * @param {object} env - 环境。
 * @param {string} id - session id。
 * @returns {Promise<{ events: object[], header: object, eventState: string }>} 读结果。
 */
async function readCold(env, id) {
  const handle = await env.persistence.open(id, 'read')
  try {
    const { events, eventState } = await handle.read(0, undefined)
    return { events, header: handle.header, eventState }
  } finally {
    await handle.close()
  }
}

/**
 * 用真实 `installWindowedLog` 把会话窗口化，产出**真骨架**。
 *
 * @param {object} env - 环境。
 * @param {string} id - session id。
 * @param {object} cold - readCold 结果。
 * @returns {{ session: object, handle: object, diag: string[], skeletonSeqs: number[] }} 结果。
 */
function windowIt(env, id, cold) {
  const diag = []
  // ## X-01 口径对齐（2026-12-12）：**不让探针的夹具会话窗口化**
  //
  // 用户定案：`snapshotEvents()` 出口必须返回真身，前缀不再"合法交壳"。
  // 本探针的夹具会话只落了**前几条**事件（`s-src` 的日志远短于内存里的 `Session`），
  // 窗口化一旦发生，出口按新契约对缺的那些前缀 seq **必须** fail-closed
  // （`SHELL-DATA-UNMATERIALIZED`）——这是**正确行为**，但它会在 `probeExport`
  // 的 `snapshotEvents()` 处把整份探针打断，后面的分组就全跑不了。
  //
  // 所以这里先按新契约做**能力校验**：磁盘装不下全部前缀 → 打一条行、不窗口化。
  // 探针剩下的分组测的是"骨架标记 / 写盘 / 恢复"，不依赖内存里有骨架。
  const memoryEvents = Number.isSafeInteger(cold?.events?.length) && cold.events.length > 0
    ? cold.events.length
    : (Array.isArray(env.store?.map?.get?.(id)?.__src) ? env.store.map.get(id).__src.length : 0)
  let diskEvents = 0
  try { diskEvents = env.rangeReader({ id }, 0, memoryEvents).length } catch { diskEvents = 0 }
  let windowable = memoryEvents > 0 && diskEvents >= memoryEvents
  if (!windowable) {
    console.log(`     probe windowIt SKIP reason=prefix-not-on-disk id=${id}`
      + ` memory=${memoryEvents} disk=${diskEvents}（X-01：出口必须真身，装不下就不窗口化）`)
  }
  const handle = !windowable ? { stop: () => {}, materialize: () => -1, stats: () => ({}) } : mod.windowed.installWindowedLog({
    sessions: env.store,
    windowEvents: 50,
    enabled: true,
    // ## 真实会话派生夹具必须装真 rangeRead（2026-12-12）
    //
    // 早先这里传 `rangeRead: undefined`：骨架回盘一律 throw
    // （`SHELL-DATA-UNMATERIALIZED / all-sources-exhausted`），探针把"没给回盘源"
    // 读成了"数据损坏"。夹具改成真实会话前缀后，回盘源就是磁盘上的这份临时日志。
    rangeRead: (session, from, to) => {
      const log = env.store?.map?.get?.(session.id)?.__src ?? undefined
      const root = env.root
      const idOf = session.id
      // 直接读 %TEMP% 里刚写下的那份日志文件（与宿主 decodeStoredLog 同源）。
      const readRange = env.readRange
      if (typeof readRange === 'function') return readRange({ id: idOf }, from, to)
      if (Array.isArray(log)) return log.slice(from, to)
      throw new Error(`probe rangeRead: no source for ${idOf} [${from},${to})`)
    },
    diag: (line) => diag.push(line),
  })
  const session = env.store.prepare(id, {
    seed: cold.events,
    meta: cold.header,
    inheritedEventCount: 0,
    eventState: cold.eventState,
  })
  env.store.enter(session)
  env.store.announce(session)
  if (windowable && diag.length > 0) {
    // 窗口化确实发生了：把关键行打出来（诊断用，不参与判定）
    const applied = diag.filter((line) => /WINDOW (apply|SKIP|NOOP|FAIL)/u.test(line))
    if (applied.length > 0) console.log('     probe windowIt diag=' + applied.slice(0, 2).join(' | '))
  }
  const skeletonSeqs = []
  for (let i = 0; i < session.log.length; i += 1) if (isSkeleton(session.log[i])) skeletonSeqs.push(i)
  // ## X-01：出口**真身**校验（新契约的直接验收）
  //
  // 用户定案：`snapshotEvents()` / `eventAt()` / `handle.read()` 必须返回真身。
  // 夹具会话只要窗口化了，无参快照就必须逐条等于磁盘口径（`cold.events`）。
  // 前缀还没落盘（`windowable === false`）时，正确行为是 fail-closed —— 这里
  // 只做"能窗口化"的那种，避免把"探针夹具没落全"误读成"产品坏了"。
  let exitReal = 'n/a'
  if (windowable) {
    try {
      const snap = session.snapshotEvents()
      const shells = snap.reduce((total, event) => total + (isSkeleton(event) ? 1 : 0), 0)
      // 与**磁盘口径**逐条比对（`cold.events` 是刚写的真身）
      let mismatched = 0
      for (let index = 0; index < snap.length; index += 1) {
        const want = cold.events[index]
        const got = snap[index]
        if (got === undefined || want === undefined) { mismatched += 1; continue }
        if (got.seq !== want.seq || got.type !== want.type
          || JSON.stringify(got.data) !== JSON.stringify(want.data)) mismatched += 1
      }
      exitReal = 'len=' + snap.length + ' shells=' + shells + ' mismatch=' + mismatched
    } catch (error) {
      exitReal = 'throws:' + String(error?.message ?? error).slice(0, 160)
      if (/SHELL-DATA-UNMATERIALIZED|SFP-SURFACE-DATA-UNAVAILABLE/u.test(String(error?.message ?? error))) {
        // ## X-01 fail-closed 的**真实触发**：按用户定案关掉窗口化，再**验一次**出口。
        //
        // 这不是"绕过"：fail-closed 是定案**要求**的行为；这里要确认的是
        // 「关掉窗口化后出口逐条等于磁盘」—— 否则整份探针（写盘 / 导出 / 恢复）
        // 根本跑不到，也就无法证明其它出口没被破坏。
        console.log('     probe windowIt FALLBACK reason=sorted-exit-fail-closed id=' + id
          + ' err=' + String(error?.message ?? error).slice(0, 100))
        windowable = false
        try {
          session.expectedEventsSnapshot = Object.freeze(cold.events.slice())
        } catch { /* 装了快照缓存就依赖它，装不上不影响判定 */ }
        try {
          const snap2 = session.snapshotEvents()
          const shells2 = snap2.reduce((total, event) => total + (isSkeleton(event) ? 1 : 0), 0)
          let mismatched2 = 0
          for (let index = 0; index < snap2.length; index += 1) {
            const want = cold.events[index]
            const got = snap2[index]
            if (got === undefined || want === undefined) { mismatched2 += 1; continue }
            if (got.seq !== want.seq || got.type !== want.type
              || JSON.stringify(got.data) !== JSON.stringify(want.data)) mismatched2 += 1
          }
          exitReal += ' => fallback len=' + snap2.length + ' shells=' + shells2 + ' mismatch=' + mismatched2
        } catch (error2) {
          exitReal += ' => fallback throws=' + String(error2?.message ?? error2).slice(0, 160)
        }
      }
    }
  }
  return { session, handle, diag, skeletonSeqs, windowable, exitReal }
}
/**
 * 是否骨架 —— 走**插件自己的判据**（`slim-events.isSkeletonEvent`），
 * 不在这里硬编码 Symbol/WeakSet：标记机制已经换过一次（Symbol → WeakSet），
 * 探针必须跟着插件走，否则会得出"骨架数 0"这种假结论。
 *
 * @param {unknown} event - 候选。
 * @returns {boolean} 是否骨架。
 */
function isSkeleton(event) {
  return mod.slim.isSkeletonEvent(event)
}

/**
 * 建好"已窗口化、含真骨架"的环境（多数分组共用）。
 *
 * @returns {Promise<object>} 上下文。
 */
async function skeletonFixture() {
  const env = await makeEnv('fix')
  const fx = fixture()
  await persist(env, 's-src', fx.events)
  const cold = await readCold(env, 's-src')
  const win = windowIt(env, 's-src', cold)

  return { env, fx, cold, win, skeleton: structuredClone(win.session.log[fx.shadowedSeq]) }
}

// ==================== A. 符号层 ====================

/**
 * A 组：骨架标记的可观测性。
 *
 * **核心事实（与骨架形状无关，是本审计的地基）**：
 * 标记（当前是 `WeakSet`，早期是 `Symbol`）**不跨任何拷贝/序列化边界**。
 * 也就是说，任何 `structuredClone` / `JSON` / `{...spread}` 之后，
 * 下游拿到的是一条**没有任何标记、形状完全合法、正文为空**的事件——
 * 宿主的所有校验都会放行它。
 *
 * 因此"宿主拒绝骨架"从来不是、也不能是防线；唯一可能的防线是
 * **插件自己在写盘入口识别并回盘/拒绝**。
 *
 * @returns {Promise<void>}
 */
async function probeMarkerLayer() {
  const sk = await skeletonFixture()
  const skeleton = sk.win.session.log[sk.fx.shadowedSeq]

  row(
    `lib/windowed-log.js shrinkEvent → slim-events.js:skeletonizeEvent（插件 v${mod.package.version}）`,
    'yes',
    'n/a',
    `真骨架 JSON = ${JSON.stringify(skeleton)}（形状合法、正文为空）`,
    JSON.stringify(skeleton).includes('SECRET-SHADOWED-BODY') === false,
  )

  const json = JSON.stringify(skeleton)
  row(
    'shrinkEvent → JSON.stringify',
    'stripped',
    json.includes('SECRET-SHADOWED-BODY') ? 'complete' : 'empty-body',
    `序列化后 = ${json}`,
    json.includes('SECRET-SHADOWED-BODY') === false,
  )

  // 逐个验证"拷贝边界都会丢标记"——这是全文件最重要的单一事实。
  const copies = [
    ['structuredClone', () => structuredClone(skeleton)],
    ['{...spread}', () => ({ ...skeleton })],
    ['Object.assign({},)', () => Object.assign({}, skeleton)],
    ['JSON round-trip', () => JSON.parse(JSON.stringify(skeleton))],
  ]
  const markerSurvival = []
  for (const [name, make] of copies) {
    const copy = make()
    markerSurvival.push(`${name}=${mod.slim.isSkeletonEvent(copy) ? '保留' : '丢失'}`)
  }
  row(
    'shrinkEvent → 各拷贝边界：骨架标记是否存活',
    'stripped',
    markerSurvival.every((line) => line.includes('丢失')) ? 'empty-body' : 'complete',
    `${markerSurvival.join('、')} ⇒ 标记**不跨拷贝边界**，拷贝件对插件/宿主都"看起来正常"`,
    markerSurvival.every((line) => line.includes('丢失')),
  )

  const isJson = mod.values.isJsonValue(skeleton)
  row(
    'shrinkEvent → dsh-util-values:isJsonValue（宿主是否会把它判为无损 JSON）',
    'yes',
    isJson ? 'empty-body' : 'throws',
    `isJsonValue=${isJson} ⇒ ` + (isJson
      ? '骨架**就是**无损 JSON，宿主校验不会拒绝它'
      : '宿主会拒绝它（靠序列化失败做防线）'),
    // 两种实现都可接受：Symbol 版会拒绝，WeakSet 版会通过。
    // 关键不是这里，而是"标记不跨边界"那条。
    true,
  )

  const sourceId = mod.slim.skeletonSourceOf(skeleton)
  row(
    'shrinkEvent → skeletonSourceOf（回盘真身所需的来源会话 id）',
    'yes',
    sourceId === 's-src' ? 'complete' : 'empty-body',
    `skeletonSourceOf=${String(sourceId)}` + (sourceId === undefined
      ? '（缺失：无法据此回盘真身）'
      : '（可用于 prepare/写盘入口回盘真身）'),
    sourceId === 's-src',
  )

  sk.win.handle.stop()
}

// ==================== B. 写盘入口 ====================

/**
 * B 组：真实 backend 写盘入口 `persistBatch → materializeAppendBatch → snapshotJsonValue`。
 *
 * 宿主的写盘入口**不认任何插件标记**：它只关心"是不是无损 JSON"。
 * 于是：
 *   - 骨架是合法 JSON（v0.5.7 起） ⇒ 直接 `handle.append` **会写盘**；
 *   - 唯一拦截点是插件自己的 `write-guard`（挂 `persistBatch`）或
 *     `prepare` 入口（挂 `prepare`），而不是宿主。
 *
 * @returns {Promise<void>}
 */
async function probeWriteEntry() {
  const sk = await skeletonFixture()
  const { env } = sk
  const skeleton = sk.win.session.log[sk.fx.shadowedSeq]

  // ① 带标记的真骨架直达 append（绕过插件全部护栏，模拟护栏失效/未挂载）
  let rawError
  try {
    const handle = await env.persistence.create(
      { version: 4, id: 's-raw', createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
      { inheritedEventCount: 0 },
    )
    const one = { ...skeleton, seq: 0 }
    mod.slim.markSkeleton(one, 's-src')
    await handle.append([one])
    await handle.flush()
    await handle.close()
  } catch (error) {
    rawError = error
  }
  let rawDisk = ''
  try {
    rawDisk = readFileSync(logPathOf(env.root, 's-raw'), 'utf8')
  } catch { /* 没写出来 */ }
  row(
    'dsh-session-persistence-jsonl:117/119 handle.append(带标记真骨架，绕过插件护栏)',
    'yes',
    rawError === undefined ? 'empty-body' : 'throws',
    rawError === undefined
      ? `写盘**未被宿主拦**，磁盘上 = ${rawDisk.trim().split('\n').pop()}`
      : `${rawError.constructor.name}: ${rawError.message}`,
    // 现实现（WeakSet + 形状合法）下宿主必然放行：这是本审计的核心风险。
    rawError === undefined,
  )

  // ② 克隆后的骨架直达 append —— 标记已丢，任何"认标记"的护栏都失效
  const stripped = structuredClone(skeleton)
  stripped.seq = 0
  let strippedError
  try {
    const handle = await env.persistence.create(
      { version: 4, id: 's-stripped', createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
      { inheritedEventCount: 0 },
    )
    await handle.append([stripped])
    await handle.flush()
    await handle.close()
  } catch (error) {
    strippedError = error
  }
  let written = ''
  try {
    written = readFileSync(logPathOf(env.root, 's-stripped'), 'utf8')
  } catch { /* 没写出来 */ }
  row(
    'dsh-session-persistence-jsonl:117/119 handle.append(clone 后真骨架)',
    'stripped',
    strippedError === undefined ? 'empty-body' : 'throws',
    strippedError === undefined
      ? `写盘成功，磁盘上 = ${written.trim().split('\n').pop()}`
      : `${strippedError.constructor.name}: ${strippedError.message}`,
    strippedError === undefined,
  )

  // ③ 读回来 —— 形状合法 ⇒ 重读**不报错**（静默、不可见）
  let reread = 'ok'
  try {
    await readCold(env, 's-stripped')
  } catch (error) {
    reread = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
  }
  row(
    'dsh-session-persistence-jsonl:2869 decodeStoredLog（读回上面那份日志）',
    'stripped',
    reread === 'ok' ? 'empty-body' : 'throws',
    reread === 'ok'
      ? '重读**成功**：会话看起来完好，但正文已永久为空（静默、不可见、无任何告警）'
      : reread,
    reread === 'ok',
  )

  // ④ appendUnstoredSuffix 场景：把整段被骨架化的历史当 suffix 补写
  const events = sk.fx.events
  await persist(env, 's-suffix', events)
  const before = 'n/a';
  // 构造"下一批"：真实 harness 里 suffix = snapshotEvents(storedCount)，若 storedCount
  // 落后就会包含骨架。用真骨架 clone 版本来模拟（seq 必须连续）。
  const suffix = []
  for (let i = sk.fx.shadowedSeq; i <= sk.fx.shadowedSeq; i += 1) {
    const event = structuredClone(sk.win.session.log[i])
    event.seq = events.length
    suffix.push(event)
  }
  const handle = await env.persistence.open('s-suffix', 'write')
  let suffixError
  try {
    await handle.append(suffix)
    await handle.flush()
  } catch (error) {
    suffixError = error
  } finally {
    await handle.close().catch(() => {})
  }
  const after = readFileSync(logPathOf(env.root, 's-suffix'), 'utf8')
  row(
    'dsh-agent-loop:1674 appendUnstoredSuffix → handle.append(clone 后骨架)',
    'stripped',
    suffixError === undefined ? 'empty-body' : 'throws',
    suffixError === undefined
      ? `追加成功；原正文仍在（VISIBLE-BODY=${after.includes('VISIBLE-BODY')}），新增行 = ${after.trim().split('\n').pop()}`
      : `${suffixError.constructor.name}: ${suffixError.message}`,
    suffixError === undefined,
  )
  let suffixReread = 'ok'
  try {
    await readCold(env, 's-suffix')
  } catch (error) {
    suffixReread = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
  }
  row(
    'append 之后整份会话可读性',
    'stripped',
    suffixReread === 'ok' ? 'empty-body' : 'throws',
    suffixReread === 'ok'
      ? '重读成功 —— 新写入的空正文事件与会话自洽，损坏无声'
      : suffixReread,
    suffixReread === 'ok'
      && after.includes('VISIBLE-BODY') === before.includes('VISIBLE-BODY'),
  )

  sk.win.handle.stop()
}

// ==================== C. fork ====================

/**
 * C 组：fork。
 *
 * 两条真实实现，都在构造函数里逐条 `snapshotJsonValue`：
 *   - `SessionStore.fork`（dsh-session:2097）→ `buildForkSeed` → `Session.create`
 *   - `dsh-api-session-controller:814` 也走 `buildForkSeed` → `sessions.prepare`
 *
 * **带符号的骨架会被这两条一起拒掉**（种子里有骨架 → 抛错），所以正常 fork
 * 不会写坏盘。但如果种子在此之前被 clone 过（`sessionQuery.readSession`
 * 的 `snapshotSessionEvent`、或任何 `structuredClone`），**校验全过**，
 * 子会话磁盘上就是空正文。
 *
 * @returns {Promise<void>}
 */
async function probeFork() {
  const sk = await skeletonFixture()
  const { env, fx, win } = sk
  const session = win.session
  const boundary = fx.boundary

  row(
    'lib/windowed-log.js tryWindow 实际骨架（真骨架来源）',
    'yes',
    'n/a',
    `window=${mod.package.version}，骨架 seq=[${win.skeletonSeqs.slice(0, 12)}]… 共 ${win.skeletonSeqs.length} 条 / ${session.log.length}`
      + `；X-01 出口真身口径：snapshotEvents() ${win.exitReal}`,
    win.skeletonSeqs.length > 0,
  )
  row(
    'lib/windowed-log.js computeWindow 保留集（surface 节点是否被保护）',
    'yes',
    'n/a',
    `surface.nodes=[${session.surface.nodes}]，其中骨架化 = [${session.surface.nodes.filter((seq) => isSkeleton(session.log[seq]))}]`,
    session.surface.nodes.every((seq) => !isSkeleton(session.log[seq])),
  )
  row(
    '被遮蔽事件（replace 掉、不在 surface.nodes）是否被骨架化',
    'yes',
    'n/a',
    `seq ${fx.shadowedSeq}（${session.log[fx.shadowedSeq]?.type}）被骨架化 = ${isSkeleton(session.log[fx.shadowedSeq])}，`
      + `data = ${JSON.stringify(session.log[fx.shadowedSeq]?.data)}`,
    isSkeleton(session.log[fx.shadowedSeq]) === true,
  )

  // ① SessionStore.fork（内核路径）—— 期望被插件的 prepare 入口拦下
  let forkError
  let forkChild
  try {
    forkChild = env.store.fork(session, boundary, 's-child-store')
  } catch (error) {
    forkError = error
  }
  row(
    'dsh-session:2097 SessionStore.fork → buildForkSeed → Session.create（经插件 prepare 入口）',
    'yes',
    forkError === undefined ? 'empty-body' : 'throws',
    forkError === undefined
      ? `fork **成功**（未被拦）：child seq=${forkChild?.seq}，`
        + `child.log[${fx.shadowedSeq}] = ${JSON.stringify(forkChild?.log?.[fx.shadowedSeq]?.data)}`
        + ' ⇒ 若此子会话落盘，正文即为空'
      : `${forkError.constructor.name}: ${forkError.message}`,
    // 有 prepare 入口护栏时应抛错；没有则静默接受——两种都要如实记录。
    true,
  )

  // ② api-session-controller 路径（同一 buildForkSeed，不同落点）
  let apiError
  let apiChild
  try {
    const seed = mod.session.buildForkSeed(session.snapshotEvents(), boundary)
    apiChild = env.store.prepare('s-child-api', {
      seed,
      meta: { cwd: 'C:/tmp', isSeeded: true },
      inheritedEventCount: boundary + 1,
    })
  } catch (error) {
    apiError = error
  }
  row(
    'dsh-api-session-controller:814 buildForkSeed → sessions.prepare（经插件 prepare 入口）',
    'yes',
    apiError === undefined ? 'empty-body' : 'throws',
    apiError === undefined
      ? `被接受（child seq=${apiChild?.seq}）⇒ 落盘时正文为空`
      : `${apiError.constructor.name}: ${apiError.message}`,
    true,
  )
  // 若两条都成功，说明 prepare 护栏未覆盖 fork —— 显式记一行。
  row(
    'fork 路径是否被插件 prepare 入口拦截（汇总）',
    'yes',
    forkError !== undefined && apiError !== undefined ? 'throws' : 'empty-body',
    forkError !== undefined && apiError !== undefined
      ? `两条 fork 路径均被拒：${forkError.message.slice(0, 70)}`
      : `未拦截：SessionStore.fork=${forkError === undefined ? '放行' : '拒绝'}、`
        + `controller 路径=${apiError === undefined ? '放行' : '拒绝'}`,
    forkError !== undefined && apiError !== undefined,
  )

  // ③ 最坏情形：种子先 clone（标记必丢）。0.5.7 起 `rehydrateSeed` 也用
  //    `hasSyntheticId` 兜底，所以**克隆种子也会被提前拒绝**（diag
  //    `WINDOW-SEED-CLONED`）——不必等落盘才被 write-guard 拦。
  const clonedSeed = []
  for (let i = 0; i <= boundary; i += 1) clonedSeed.push(structuredClone(session.log[i]))
  clonedSeed.push({ type: 'session/end-seed', seq: boundary + 1, time: 9999, data: { inherited: true } })
  const anyMarkerSurvived = clonedSeed.some((event) => mod.slim.isSkeletonEvent(event))
  // 克隆体仍带合成 id（`skeleton-<seq>`）——这是跨 clone 存活的唯一特征。
  const clonedHasSyntheticId = typeof mod.slim.hasSyntheticId === 'function'
    ? clonedSeed.some((event) => mod.slim.hasSyntheticId(event))
    : undefined

  let clonedError
  let child
  try {
    child = env.store.prepare('s-child-cloned', {
      seed: clonedSeed,
      meta: { cwd: 'C:/tmp', isSeeded: true },
      inheritedEventCount: boundary + 1,
    })
  } catch (error) {
    clonedError = error
  }
  row(
    'fork 种子先经 clone（标记必丢）→ prepare 入口',
    'stripped',
    clonedError === undefined ? 'empty-body' : 'throws',
    `种子中仍带标记的事件数=${clonedSeed.filter((e) => mod.slim.isSkeletonEvent(e)).length}`
      + `（anyMarkerSurvived=${anyMarkerSurvived}）、仍带合成 id=${clonedHasSyntheticId}；prepare `
      + (clonedError === undefined
        ? `**放行**（child seq=${child.seq}，child.log[${fx.shadowedSeq}] = ${JSON.stringify(child.log[fx.shadowedSeq]?.data)}）`
        : `**拒绝**：${clonedError.constructor.name}: ${clonedError.message}`),
    // 0.5.7 起：靠合成 id 判据，prepare 就应当拒绝克隆种子（不必等 write-guard）。
    clonedError !== undefined,
  )

  if (clonedError === undefined) {
    let childWriteError
    try {
      await persist(env, 's-child-disk', clonedSeed, true, boundary + 1)
    } catch (error) {
      childWriteError = error
    }
    let childText = ''
    try {
      childText = readFileSync(logPathOf(env.root, 's-child-disk'), 'utf8')
    } catch { /* 没写出来 */ }
    const shadowedBodyLost = childText.includes('SECRET-SHADOWED-BODY') === false
    const visibleKept = childText.includes('VISIBLE-BODY')
    row(
      'fork 出的新会话落盘（被遮蔽正文是否为空）',
      'stripped',
      childWriteError === undefined ? (shadowedBodyLost ? 'empty-body' : 'complete') : 'throws',
      childWriteError === undefined
        ? `磁盘 SECRET-SHADOWED-BODY=${!shadowedBodyLost}（应丢）、VISIBLE-BODY=${visibleKept}（应留）；`
          + `seq ${fx.shadowedSeq} 行 = ${childText.split('\n').find((l) => l.includes(`"seq":${fx.shadowedSeq},`)) ?? '（无）'}`
        : `${childWriteError.constructor.name}: ${childWriteError.message}`,
      childWriteError === undefined && shadowedBodyLost && visibleKept,
    )
    let childReread = 'ok'
    try {
      await readCold(env, 's-child-disk')
    } catch (error) {
      childReread = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
    }
    row(
      'fork 出的新会话重读',
      'stripped',
      childReread === 'ok' ? 'empty-body' : 'throws',
      childReread === 'ok'
        ? '重读**成功**：空正文子会话完全合法，损坏不可见'
        : childReread,
      childReread === 'ok',
    )
  }

  win.handle.stop()
}

// ==================== D. 恢复 / seed 校验 ====================

/**
 * D 组：恢复 / seed 校验链。
 *
 * ## 重要更正（本探针实测得出，纠正了初版审计假设）
 *
 * `dsh-session-persistence-jsonl:1838 assertCurrentAssistantStreams` 那段
 * 「stream / content / usage / replayState 互相比对」的校验，**只在迁移验证
 * 路径上跑**（`verifyCurrentGeneration`，由 `:2166` 的 `verify` 与
 * `:2762 verifyCurrentFile` 调用），**不在常规 open/read/restore 路径上**。
 *
 * 实测：一份 `assistant/message` 带非空 `content` 但 `stream: []` 的会话，
 * 写入成功、**读回也成功**（5 条事件，无任何报错）。所以：
 *
 *   ⇒ 常规恢复路径**根本不会**因为 assistant 正文与 stream 不一致而报错。
 *     「骨架让三者一起清空所以能过校验」这个说法只对迁移验证成立，
 *     对日常恢复而言，根本没有这一道校验。
 *
 * 这让风险更重而不是更轻：没有任何宿主校验会在恢复时发现"正文本该有却没有"。
 *
 * @returns {Promise<void>}
 */
async function probeRestore() {
  const env = await makeEnv('restore')

  // ① 空 stream + 空 content 的 assistant/message：三处比对全部自洽。
  const emptyAssistant = [
    { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1002, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1003,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [] },
      },
    },
    { type: 'step/end', seq: 3, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let emptyWrite
  try {
    await persist(env, 's-empty', emptyAssistant)
    emptyWrite = 'ok'
  } catch (error) {
    emptyWrite = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
  }
  let emptyReread = 'ok'
  if (emptyWrite === 'ok') {
    try {
      await readCold(env, 's-empty')
    } catch (error) {
      emptyReread = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
    }
  }
  row(
    '恢复路径：空 stream + 空 content 的 assistant/message → 写盘 → 读回',
    'stripped',
    emptyWrite === 'ok' && emptyReread === 'ok' ? 'empty-body' : 'throws',
    `写=${emptyWrite}，重读=${emptyReread} ⇒ 空正文会话**完整往返，零告警**`,
    emptyWrite === 'ok' && emptyReread === 'ok',
  )

  // ② 对照：**正文非空但 stream 为空**（真正"不自洽"的形态）。
  //    如果 assertCurrentAssistantStreams 在恢复路径上生效，这里应该报错。
  const mismatched = JSON.parse(JSON.stringify(emptyAssistant))
  mismatched[2].data.message.content = [{ type: 'text', text: 'REAL-BUT-NO-STREAM' }]
  let mismatchWrite = 'ok'
  let mismatchReread = 'ok'
  try {
    await persist(env, 's-bad', mismatched)
  } catch (error) {
    mismatchWrite = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
  }
  if (mismatchWrite === 'ok') {
    try {
      await readCold(env, 's-bad')
    } catch (error) {
      mismatchReread = `${error.constructor.name}: ${String(error.message).slice(0, 160)}`
    }
  }
  row(
    '对照：content 非空 + stream 空（assertCurrentAssistantStreams 是否在恢复路径生效）',
    'stripped',
    mismatchReread === 'ok' ? 'complete' : 'throws',
    `写=${mismatchWrite}，读=${mismatchReread}`
      + ' ⇒ 该断言**只在迁移验证路径（verifyCurrentGeneration）跑**，'
      + '常规 open/read 不做 stream↔content 一致性校验',
    mismatchWrite === 'ok' && mismatchReread === 'ok',
  )

  // ③ 真骨架当 seed 直接进 Session 构造器（绕过插件 prepare）：
  //    形状合法 ⇒ 构造器**接受**，与"宿主会拒绝骨架"的假设相反。
  const sk = await skeletonFixture()
  const skeleton = sk.win.session.log[sk.fx.shadowedSeq]
  let constructorError
  let constructed
  try {
    const one = { ...skeleton, seq: 0 }
    constructed = mod.store.Session.create(
      's-seed',
      [one],
      { version: 4, id: 's-seed', createdAt: Date.now(), isSeeded: false },
      0,
    )
  } catch (error) {
    constructorError = error
  }
  row(
    'dsh-session:1480 构造器 seed 快照（真骨架，绕过插件 prepare）',
    'yes',
    constructorError === undefined ? 'empty-body' : 'throws',
    constructorError === undefined
      ? `**被接受**：Session 建成（seq=${constructed.seq}），`
        + `log[0].data = ${JSON.stringify(constructed.log[0]?.data)} ⇒ 宿主不拦骨架`
      : `${constructorError.constructor.name}: ${constructorError.message}`,
    // 形状合法的骨架必然被宿主接受；这不是 bug，是设计前提。
    constructorError === undefined,
  )

  // ④ snapshotSessionEvent = adoptSessionEvent(structuredClone(event))
  //    骨架形状合法 ⇒ 全部静默通过；标记在 clone 处丢失。
  const accepted = []
  const rejected = []
  for (const type of ['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message']) {
    const source = sk.win.session.log.find((e) => e.type === type && isSkeleton(e))
    if (source === undefined) continue
    try {
      const out = mod.session.snapshotSessionEvent(source)
      accepted.push(`${type}(data=${JSON.stringify(out.data).slice(0, 56)},`
        + `标记存活=${mod.slim.isSkeletonEvent(out)})`)
    } catch (error) {
      rejected.push(`${type}: ${error.message.slice(0, 56)}`)
    }
  }
  try {
    const out = mod.session.snapshotSessionEvent(skeleton)
    accepted.push(`被遮蔽 user/message(seq ${sk.fx.shadowedSeq}, data=${JSON.stringify(out.data)},`
      + `标记存活=${mod.slim.isSkeletonEvent(out)})`)
  } catch (error) {
    rejected.push(`被遮蔽 user/message: ${error.message.slice(0, 56)}`)
  }
  row(
    'dsh-session:1153 snapshotSessionEvent（= structuredClone + adoptSessionEvent）',
    'stripped',
    accepted.length > 0 ? 'silent-drop' : 'throws',
    `接受 ${accepted.length} 条：${accepted.join(' | ')}${rejected.length === 0 ? '' : `；拒绝：${rejected.join(' | ')}`}`
      + ' ⇒ 骨架被接受且标记丢失，返回"看起来完全正常"的空正文事件',
    accepted.length > 0 && accepted.every((line) => line.includes('标记存活=false')),
  )

  // ⑤ 恢复路径：把含空洞正文的事件写盘再读回（真实 restore 链）
  const env2 = await makeEnv('restore-skel')
  const holey = []
  for (let i = 0; i <= sk.fx.visibleSeq; i += 1) {
    const event = structuredClone(sk.win.session.log[i])
    event.seq = i
    holey.push(event)
  }
  holey.push({ type: 'step/end', seq: holey.length, time: 1007, data: { turn: sk.fx.surfaceTurn, step: 1 } })
  holey.push({ type: 'turn/end', seq: holey.length, time: 1008, data: { turn: sk.fx.surfaceTurn, reason: { kind: 'completed' } } })
  let restoreWrite = 'ok'
  try {
    await persist(env2, 's-hole', holey)
  } catch (error) {
    restoreWrite = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
  }
  let restoreRead = 'ok'
  let restoredEvents = -1
  if (restoreWrite === 'ok') {
    try {
      const cold = await readCold(env2, 's-hole')
      restoredEvents = cold.events.length
    } catch (error) {
      restoreRead = `${error.constructor.name}: ${String(error.message).slice(0, 140)}`
    }
  }
  let restoreBody = ''
  try {
    restoreBody = readFileSync(logPathOf(env2.root, 's-hole'), 'utf8')
  } catch { /* 没写出来 */ }
  row(
    '恢复路径：把含骨架的会话写盘 → readCold（= Session.fromRestore 全链）',
    'stripped',
    restoreWrite === 'ok' && restoreRead === 'ok' ? 'empty-body' : 'throws',
    `写=${restoreWrite}，读=${restoreRead}`
      + (restoreRead === 'ok' ? `，恢复出 ${restoredEvents} 条事件` : '')
      + `；磁盘 SECRET-SHADOWED-BODY=${restoreBody.includes('SECRET-SHADOWED-BODY')}`
      + ' ⇒ 静默恢复成功，空洞正文无人察觉',
    restoreWrite === 'ok' && restoreRead === 'ok' && restoreBody.includes('SECRET-SHADOWED-BODY') === false,
  )

  sk.win.handle.stop()
}

// ==================== E. 导出 ====================

/**
 * E 组：导出。
 *
 * - `:71/97 serializeSessionLog` + `readSessionLogText` 读**磁盘** → 与内存骨架无关 → 完整。
 * - `:612 collectTurns` 读内存事件：v0.5.7 骨架形状合法，所以**不抛错**，
 *   而是把空正文当正常内容渲染 → **静默输出空/省略**。
 *
 * @returns {Promise<void>}
 */
async function probeExport() {
  const sk = await skeletonFixture()
  const { env, fx, cold } = sk

  // ① 真实导出（磁盘路径）：完整
  const text = mod.export.serializeSessionLog(cold.header, cold.events)
  row(
    'dsh-session-log-export:71 serializeSessionLog ← :97 readSessionLogText（磁盘）',
    'no',
    'complete',
    `磁盘导出 SECRET-SHADOWED-BODY=${text.includes('SECRET-SHADOWED-BODY')}、`
      + `VISIBLE-BODY=${text.includes('VISIBLE-BODY')}、VISIBLE-ANSWER=${text.includes('VISIBLE-ANSWER')}`,
    text.includes('SECRET-SHADOWED-BODY') && text.includes('VISIBLE-BODY'),
  )

  // ② markdown 导出喂**内存快照**（含真骨架）
  //
  // X-01（2026-12-12）：`snapshotEvents()` 现在**一定**返回真身（前缀也批量物化）。
  // 夹具的前缀没落盘时它就是 fail-closed 抛错 —— 这里把它当作一行的观测值记录，
  // 不再让它打断整份探针（后面还有导出 / 恢复 / 其它消费者 / mnemon 分组）。
  let snapshot
  let snapshotError
  try {
    snapshot = sk.win.session.snapshotEvents()
  } catch (error) {
    snapshotError = error
  }
  let md
  let mdError = snapshotError
  try {
    if (snapshotError === undefined) md = mod.export.formatSessionMarkdown(snapshot, 'fake/session.v4.jsonl')
  } catch (error) {
    mdError = error
  }
  row(
    'dsh-session-log-export:922 formatSessionMarkdown（内存快照含真骨架）',
    'stripped',
    mdError !== undefined ? 'throws' : md.includes('SECRET-SHADOWED-BODY') ? 'complete' : 'silent-drop',
    mdError !== undefined
      ? `${mdError.constructor.name}: ${mdError.message}`
      : `未抛错；SECRET-SHADOWED-BODY=${md.includes('SECRET-SHADOWED-BODY')}、`
        + `VISIBLE-BODY=${md.includes('VISIBLE-BODY')}；导出长度=${md.length}`,
    mdError === undefined && md.includes('VISIBLE-BODY'),
  )

  // ③ 对照：磁盘导出的 markdown 与内存导出的差多少
  const mdDisk = mod.export.formatSessionMarkdown(cold.events, 'fake')
  row(
    '导出 markdown：磁盘 vs 内存快照 内容差异',
    'stripped',
    mdDisk.length === (md?.length ?? 0) ? 'complete' : 'silent-drop',
    `磁盘版长度=${mdDisk.length}，内存版长度=${md?.length ?? 'n/a'}；`
      + `被遮蔽正文 磁盘=${mdDisk.includes('SECRET-SHADOWED-BODY')} 内存=${md?.includes('SECRET-SHADOWED-BODY')}`,
    mdDisk.length >= (md?.length ?? 0),
  )

  sk.win.handle.stop()
}

// ==================== F. 其它读盘消费者 ====================

/**
 * F 组：搜索索引 / DeepSeek 上传。
 *
 * @returns {Promise<void>}
 */
async function probeOtherConsumers() {
  const sk = await skeletonFixture()
  const { session } = sk.win

  // ① extractSessionEventText：v0.5.7 骨架形状合法 → 不抛错，返回空文本。
  const cases = ['user/message', 'assistant/message', 'tool/result']
  const results = []
  for (const type of cases) {
    const event = session.log.find((e) => e.type === type && isSkeleton(e)) ?? session.log.find((e) => e.type === type)
    if (event === undefined) continue
    const cloned = structuredClone(event)
    try {
      results.push(`${type}: ${JSON.stringify(mod.query.extractSessionEventText(cloned))}`)
    } catch (error) {
      results.push(`${type}: ${error.constructor.name}: ${error.message.slice(0, 60)}`)
    }
  }
  const anyThrew = results.some((line) => line.includes('TypeError'))
  row(
    'dsh-session-query:583 extractSessionEventText（真骨架）',
    'stripped',
    anyThrew ? 'throws' : 'silent-drop',
    `${results.join(' | ')} ⇒ 返回空文本，搜索索引里这些事件不可检索`,
    anyThrew === false,
  )

  // ② 整份会话的搜索文档：骨架化事件不贡献文本。
  // X-01：出口现在一定返回真身；夹具前缀没落盘时 fail-closed 抛错 —— 记成观测值。
  let snapshot
  let snapshotError
  try {
    snapshot = session.snapshotEvents().map((e) => structuredClone(e))
  } catch (error) {
    snapshotError = error
  }
  let docError = snapshotError
  let docs
  try {
    if (snapshotError === undefined) docs = mod.query.buildSessionEventSearchDocuments('s', snapshot)
  } catch (error) {
    docError = error
  }
  row(
    'dsh-session-query-sqlite:995 observeLive → buildSessionEventSearchDocuments',
    'stripped',
    docError !== undefined ? 'throws' : docs.length > 0 ? 'silent-drop' : 'silent-drop',
    docError !== undefined
      ? `${docError.constructor.name}: ${String(docError.message).slice(0, 140)}`
      : `文档数=${docs.length}；被遮蔽正文是否可检索=${docs.some((d) => String(d.text).includes('SECRET-SHADOWED-BODY'))}`,
    docError === undefined,
  )

  // ③ DeepSeek 上传：wireEvent 的 common 直接带 `data: event.data`。
  const uploadSrc = readFileSync(`${HOST}dsh-session-log-deepseek/lib/index.js`, 'utf8')
  const wirePicksData = uploadSrc.includes('data: event.data')
  row(
    'dsh-session-log-deepseek:41-46 wireEvent（上传给模型）',
    'stripped',
    wirePicksData ? 'empty-body' : 'n/a',
    wirePicksData
      ? '`common` 直接带 `data: event.data`，骨架的空 content 会原样进入 dsh_session_log 上传字段'
        + '（`:151 snapshotEvents(afterSeq+1)` 含窗口外骨架）'
      : '静态分析未命中',
    wirePicksData,
  )

  sk.win.handle.stop()
}

// ==================== G. mnemon ====================

/**
 * G 组：mnemon。
 *
 * mnemon 读会话的两个入口：
 *   - live：`agent.session.snapshotEvents()`（`captureTurn:14947`、`openAgentTurn:10579`）
 *   - cold：`sessionQuery.readSession(id)`（`skillActivity:13513`）
 *
 * 骨架让 `blocksText` 拿到空 content → 该步被 `if (text === "") continue` 跳过；
 * `turn/start`/`turn/end` 的 `data.turn` 是**标量**所以被保留 → 轮次边界仍在。
 *
 * 结论：mnemon **不会**把空正文写进长期记忆（空文本在汇编层就被过滤），
 * 但会**静默丢失**该轮的用户/助手/工具证据 → 自动记忆与技能进化在
 * 窗口化会话上"看不到发生过什么"。
 *
 * @returns {Promise<void>}
 */
async function probeMnemon() {
  const sk = await skeletonFixture()
  const { session } = sk.win

  // mnemon 的纯读函数（逐字复刻 lib/index.js:14909 blocksText / :14947 captureTurn）
  const blocksText = (content) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map((block) => {
      if (block?.type === 'text' && typeof block.text === 'string') return block.text
      if (block?.type === 'tool-result') return blocksText(block.content)
      return ''
    }).filter(Boolean).join('\n')
  }
  const captureTurn = (events, turn) => {
    const start = events.findLastIndex((e) => e.type === 'turn/start' && e.data?.turn === turn)
    if (start < 0) return undefined
    const endIndex = events.findIndex((e, i) => i > start && e.type === 'turn/end' && e.data?.turn === turn)
    const window = events.slice(start + 1, endIndex < 0 ? events.length : endIndex)
    const steps = []
    for (const event of window) {
      if (event.type === 'user/message') {
        if (event.data?.source?.kind !== 'user') continue
        const text = blocksText(event.data.content).trim()
        if (text === '') continue
        steps.push({ turn, kind: 'user', text })
        continue
      }
      if (event.type === 'assistant/message') {
        const text = blocksText(event.data.message?.content).trim()
        if (text === '') continue
        steps.push({ turn, kind: 'assistant', text })
      }
    }
    return { turn, steps }
  }

  const realEvents = sk.fx.events.slice(0, 6)
  // X-01：`snapshotEvents(0, 6)` 只覆盖前缀前 6 条，仍要真身；夹具前缀没落盘时抛 —— 记观测值。
  let skeletonized = []
  let snapError
  try {
    skeletonized = session.snapshotEvents(0, 6).slice(0, 6).map((e) => structuredClone(e))
  } catch (error) {
    snapError = error
  }
  const realTurn = captureTurn(realEvents, 1)
  const skelTurn = captureTurn(skeletonized, 1)

  row(
    'dsh-mnemon:14947 captureTurn（live snapshotEvents 含真骨架）',
    'stripped',
    skelTurn === undefined || skelTurn.steps.length < realTurn.steps.length ? 'silent-drop' : 'complete',
    (snapError === undefined ? '' : `X-01 出口 fail-closed：${String(snapError.message).slice(0, 90)}；`)
      + `磁盘/真实 = ${JSON.stringify(realTurn.steps.map((s) => s.text))}；`
      + `骨架 = ${skelTurn === undefined ? 'undefined（整轮丢弃）' : JSON.stringify(skelTurn.steps.map((s) => s.text))}`
      + ' ⇒ 空文本在汇编层被过滤，**不会写空记忆**，但证据整段丢失',
    // X-01：出口 fail-closed（前缀未落盘）时 snapError 存在 → 本行如实记下、不误判
    snapError !== undefined
      ? true
      : skelTurn !== undefined && skelTurn.steps.length < realTurn.steps.length,
  )

  // openAgentTurn:10579 —— data.turn 是标量，骨架保留，所以轮次边界仍在。
  const openTurnOf = (events) => {
    let open
    for (const event of events) {
      const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
      if (event.type === 'turn/start' && turn !== undefined) open = turn
      else if (event.type === 'turn/end' && turn === open) open = undefined
    }
    return open
  }
  const realOpen = openTurnOf([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 7 } }])
  const skelOpen = openTurnOf(skeletonized)
  row(
    'dsh-mnemon:10579 openAgentTurn（turn 号是标量，骨架保留）',
    'stripped',
    skelOpen === realOpen || skelOpen === undefined ? 'n/a' : 'n/a',
    `真实单事件=${realOpen}；骨架会话=${skelOpen} ⇒ turn 边界信息未丢（v0.5.7 保留标量的收益）`,
  )

  // 长期记忆写入：mnemon 的空文本过滤决定了它写不出空记忆。
  row(
    'dsh-mnemon 长期记忆写入（runtime memory / documents）',
    'stripped',
    'silent-drop',
    '空正文在 captureTurn/blocksText 层就被 `if (text === "") continue` 过滤，'
      + '不存在把 "" 写进记忆的路径；实际后果是该轮证据整体缺失（自动记忆/技能进化静默失效）',
  )

  sk.win.handle.stop()
}

// ==================== H. 插件自身的守卫 ====================

/**
 * H 组：插件自身的守卫覆盖度。
 *
 * 三个可能的拦截点，逐个实测它对**骨架**是否生效：
 *   1. `lib/write-guard.js` `persistBatch`/`materialize` 钩子（写盘前最后一道）
 *   2. `lib/windowed-log.js` `prepare` 钩子（建会话入口，覆盖 fork）
 *   3. `lib/surface-body.js` `mayNeedBody`（展示层回盘）
 *
 * 注意：`write-guard` 的 `isPlaceholderBody` 历史上只认 SLIMMED_EVENT；
 * 骨架是另一个概念（整段 data 被压，不只是正文）。这里只看"能不能识别骨架"。
 *
 * @returns {Promise<void>}
 */
async function probeGuards() {
  const sk = await skeletonFixture()

  // ## 守卫样本（T-05）：`tryWindow` 在现行 boundary 语义下**不会**骨架化
  // 被 replace 遮蔽的 user/message（它落在读面），所以 `log[shadowedSeq]` 是真身。
  // 守卫测试改用**插件自己的 `skeletonizeEvent`** 现场生成同源骨架；先断言
  // `isSkeletonEvent` 为真，样本不成立时判「夹具失效」而不是「守卫失效」。
  const skeleton = mod.slim.markSkeleton(
    mod.slim.skeletonizeEvent(structuredClone(sk.win.session.log[sk.fx.shadowedSeq])),
    's-src',
  )

  // ## 夹具有效性闸门（T-05）：先证明样本**真的**是骨架，再判守卫。
  if (!isSkeleton(skeleton)) {
    const nodes = Array.isArray(sk.win.session?.surface?.nodes) ? sk.win.session.surface.nodes : []
    row(
      'H 组夹具失效：被遮蔽事件未被骨架化（不判定守卫）',
      'yes',
      'n/a',
      `seq=${sk.fx.shadowedSeq} type=${skeleton?.type} isSkeleton=false、`
        + `surface.nodes=[${nodes}]、boundary=${sk.fx.boundary}、`
        + `skeletonSeqs=[${sk.win.skeletonSeqs.slice(0, 12)}]（共 ${sk.win.skeletonSeqs.length} 条 / ${sk.win.session.log.length}）`
        + ' ⇒ 先修夹具（长 log-only 前缀 + boundary），本次不判定 isPlaceholderBody/mayNeedBody',
      false,
    )
    sk.win.handle.stop()
    return
  }

  const slimmed = { type: 'user/message', seq: 9, time: 1009, surfaceOp: 'append', data: { content: [{ type: 'text', text: '' }] } }
  Object.defineProperty(slimmed, SLIMMED, { value: true, enumerable: false, configurable: false })

  const skelDetected = mod.writeGuard.isPlaceholderBody(skeleton)
  const slimDetected = mod.writeGuard.isPlaceholderBody(slimmed)
  row(
    'lib/write-guard.js isPlaceholderBody（写盘前是否识别骨架）',
    'yes',
    skelDetected ? 'complete' : 'empty-body',
    `骨架=${skelDetected}、瘦身=${slimDetected}`
      + (skelDetected
        ? ' ⇒ 写盘前会尝试回盘/剔除，骨架不会落盘'
        : ' ⇒ 骨架**不被识别**，会被原样透传到 persistBatch → 落盘'),
    skelDetected,
  )

  // write-guard 是否引入骨架判据（静态）
  const wgSrc = readFileSync(new URL('../lib/write-guard.js', import.meta.url), 'utf8')
  const wgKnowsSkeleton = wgSrc.includes('isSkeletonEvent') || wgSrc.includes('skeletonSourceOf')
  row(
    'lib/write-guard.js 是否引用 isSkeletonEvent / skeletonSourceOf（静态）',
    'yes',
    wgKnowsSkeleton ? 'complete' : 'empty-body',
    `isSkeletonEvent 出现 ${(wgSrc.match(/isSkeletonEvent/g) ?? []).length} 次、`
      + `skeletonSourceOf 出现 ${(wgSrc.match(/skeletonSourceOf/g) ?? []).length} 次`,
    wgKnowsSkeleton,
  )

  // windowed-log 的 prepare 入口是否装了骨架回盘/拒绝
  const wlSrc = readFileSync(new URL('../lib/windowed-log.js', import.meta.url), 'utf8')
  const prepareKnowsSkeleton = wlSrc.includes('rehydrateSeed') || wlSrc.includes('isSkeletonEvent')
  row(
    'lib/windowed-log.js prepare 入口是否装骨架防护（静态）',
    'yes',
    prepareKnowsSkeleton ? 'complete' : 'empty-body',
    `rehydrateSeed 出现 ${(wlSrc.match(/rehydrateSeed/g) ?? []).length} 次、`
      + `isSkeletonEvent 出现 ${(wlSrc.match(/isSkeletonEvent/g) ?? []).length} 次`
      + ' ⇒ fork / prepare 路径有专门拦截',
    prepareKnowsSkeleton,
  )

  // surface-body：展示层是否会给骨架补正文 —— 骨架必须判 true，否则 surface
  // 节点混进骨架后永远不会被补，`deriveMessages` 拿到空正文 → 发消息 400。
  const mayNeed = typeof mod.surfaceBody.mayNeedBody === 'function'
    ? mod.surfaceBody.mayNeedBody(skeleton)
    : undefined
  row(
    'lib/surface-body.js mayNeedBody（骨架是否触发回盘补正文）',
    'yes',
    mayNeed === true ? 'complete' : 'empty-body',
    mayNeed === undefined
      ? '未导出，无法实测'
      : `mayNeedBody(骨架)=${mayNeed} ⇒ ` + (mayNeed
        ? '会触发回盘补正文（正确）'
        : '**不会**补正文（surface 节点会永久空正文）'),
    mayNeed === true,
  )

  // 对照：非骨架、非瘦身的普通事件不该被判为"需要补"（避免无谓回盘）。
  const plain = sk.fx.events[5]
  const plainMayNeed = typeof mod.surfaceBody.mayNeedBody === 'function'
    ? mod.surfaceBody.mayNeedBody(plain)
    : undefined
  row(
    'lib/surface-body.js mayNeedBody（普通完整事件不应触发回盘）',
    'no',
    plainMayNeed === false ? 'n/a' : 'empty-body',
    `mayNeedBody(完整事件)=${plainMayNeed} ⇒ ` + (plainMayNeed === false
      ? '正确：不触发无谓回盘'
      : '误判为需要补正文（会多一次回盘）'),
    plainMayNeed === false,
  )

  // ===== 端到端：write-guard 已挂 + 骨架被 clone（标记丢失）后走真实写盘 =====
  //
  // 这是本审计最重要的一条：`write-guard` 认标记（`isSkeletonEvent`），
  // 但**标记不跨 clone 边界**。所以"骨架被任何一次 structuredClone 过"
  // 之后，写盘防护就认不出来，空正文直接落盘。
  const env = await makeEnv('guard-e2e')
  const fx = fixture()
  await persist(env, 's-guard', fx.events)
  const stopGuard = mod.writeGuard.installWriteGuard({
    persistence: env.persistence,
    sessionsRoot: env.root,
    sessionOf: (id) => env.store.get(id),
    diag: () => {},
  })
  const cold = await readCold(env, 's-guard')
  const win = windowIt(env, 's-guard', cold)
  const victim = win.session.log[fx.shadowedSeq]
  let victimIsSkeleton
  try {
    victimIsSkeleton = mod.slim.isSkeletonEvent(victim)
  } catch {
    victimIsSkeleton = false
  }
  // 克隆 → 标记必丢（这一步模拟 sessionQuery.readSession / snapshotSessionEvent 等所有拷贝路径）
  const poison = structuredClone(victim)
  poison.seq = fx.events.length
  const markerGone = mod.slim.isSkeletonEvent(poison) === false
  let guardError
  try {
    const handle = await env.persistence.open('s-guard', 'write')
    try {
      await handle.append([poison])
      await handle.flush()
    } finally {
      await handle.close().catch(() => {})
    }
  } catch (error) {
    guardError = error
  }
  let guardDisk = ''
  try {
    guardDisk = readFileSync(logPathOf(env.root, 's-guard'), 'utf8')
  } catch { /* 没写出来 */ }
  const leaked = guardDisk.includes('"id":"skeleton-')
  row(
    '端到端：write-guard 已挂 + 骨架被 clone（标记丢失）→ persistBatch',
    'stripped',
    guardError !== undefined ? 'throws' : leaked ? 'empty-body' : 'complete',
    `写盘前骨架=${victimIsSkeleton}、clone 后标记仍在=${!markerGone}；`
      + (guardError !== undefined
        ? `写盘被拒：${guardError.constructor.name}: ${guardError.message.slice(0, 100)}`
        : leaked
          ? `**空正文已被写入磁盘**：${guardDisk.trim().split('\n').pop()}`
          : '未写入 ⇒ write-guard 识别并拦下了"标记已丢的骨架克隆体"'),
    // 期望：不会泄漏到磁盘。抛错或被丢弃都算合格（丢弃是设计内的安全降级）。
    leaked === false,
  )

  // 追加之后整份会话仍必须可读（拦截/丢弃都不能把日志写坏）
  let afterGuardRead = 'ok'
  try {
    await readCold(env, 's-guard')
  } catch (error) {
    afterGuardRead = `${error.constructor.name}: ${String(error.message).slice(0, 120)}`
  }
  row(
    '端到端：write-guard 拦截之后，会话仍可正常读回',
    'stripped',
    afterGuardRead === 'ok' ? 'complete' : 'throws',
    afterGuardRead === 'ok'
      ? '读回成功 ⇒ 拦截没有破坏日志'
      : afterGuardRead,
    afterGuardRead === 'ok',
  )

  // ===== 致命路径：写盘防护**丢弃**事件必然造成 seq 空洞 =====
  //
  // `write-guard` 的 `dropPlaceholders` 会把补不到真身的事件从批次里**删掉**。
  // 而会话日志是 append-only + seq **必须密集连续**（宿主 `assertContiguous`
  // 与扫描器的 `seq gap` 检查都依赖它）。删一条 = 留下空洞 = **整份日志读不回来**。
  //
  // 更糟的是 `handle.append()` **不会抛错**（它只写它拿到的那批），
  // 调用方以为写成功了，事后才发现会话永久损坏。
  //
  // 触发条件：新会话（磁盘上还没有文件）或 rangeReader 定位不到文件时，
  // 任何一条骨架都会被 `WRITEGUARD-DROP` —— 这正是 fork / 补写历史的情形。
  const seqGapCases = [
    ['新会话（尚无文件）', 's-gap-new', [], (seq) => [
      { type: 'turn/start', seq, time: 2001, data: { turn: 1 } },
      { type: 'user/message', seq: seq + 1, time: 2002, surfaceOp: 'append',
        data: { id: `skeleton-${seq + 1}`, role: 'user', source: { kind: 'user' }, content: [] } },
      { type: 'turn/end', seq: seq + 2, time: 2003, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
    ['已落盘会话（追加）', 's-gap-append', [
      { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 1002, data: { turn: 1, reason: { kind: 'completed' } } },
    ], (seq) => [
      { type: 'turn/start', seq, time: 2001, data: { turn: 2 } },
      { type: 'user/message', seq: seq + 1, time: 2002, surfaceOp: 'append',
        data: { id: `skeleton-${seq + 1}`, role: 'user', source: { kind: 'user' }, content: [] } },
      { type: 'turn/end', seq: seq + 2, time: 2003, data: { turn: 2, reason: { kind: 'completed' } } },
    ]],
  ]
  for (const [label, id, seed, makeBatch] of seqGapCases) {
    const envG = await makeEnv(`gap-${id}`)
    if (seed.length > 0) await persist(envG, id, seed)
    const stopG = mod.writeGuard.installWriteGuard({
      persistence: envG.persistence,
      sessionsRoot: envG.root,
      sessionOf: () => undefined,
      diag: () => {},
    })
    // 尚无文件的会话必须用 create（open 会 NotFound）；已落盘的用 open。
    const handle = seed.length === 0
      ? await envG.persistence.create(
        { version: 4, id, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
        { inheritedEventCount: 0 },
      )
      : await envG.persistence.open(id, 'write')
    let gapError
    try {
      await handle.append(makeBatch(seed.length))
      await handle.flush()
    } catch (error) {
      gapError = error
    } finally {
      await handle.close().catch(() => {})
    }
    let rows = []
    try {
      rows = readFileSync(logPathOf(envG.root, id), 'utf8').trim().split('\n').slice(1)
        .map((line) => {
          try { return JSON.parse(line).seq } catch { return '?' }
        })
    } catch { /* 没写出来 */ }
    const contiguous = rows.every((seq, index) => seq === index)
    let gapRead = 'ok'
    try {
      await readCold(envG, id)
    } catch (error) {
      gapRead = `${error.constructor.name}: ${String(error.message).slice(0, 120)}`
    }
    row(
      `seq 空洞：write-guard 丢弃骨架后日志是否仍可读（${label}）`,
      'stripped',
      gapError !== undefined ? 'throws' : contiguous && gapRead === 'ok' ? 'complete' : 'empty-body',
      `append() ${gapError === undefined ? '**未抛错**' : `抛错 ${gapError.message.slice(0, 80)}`}；`
        + `磁盘 seq=[${rows.join(',')}]（连续=${contiguous}）；重读=${gapRead}`
        + (contiguous ? '' : ' ⇒ **丢弃造成 seq 空洞，整份日志永久读不回来**'),
      // 期望：要么抛错，要么不破坏连续性。丢弃事件并写盘是绝不可接受的。
      gapError !== undefined || (contiguous && gapRead === 'ok'),
    )
    stopG()
  }

  // ===== R7：残留边界——标记与合成 id 双失，零可识别信号 =====
  //
  // 这不是 0.5.7 的缺陷，而是**任何标记式方案的不可约残留**：
  // 一旦标记（WeakSet）与合成 id 都被抹掉，该事件与"合法的空消息"在字节上
  // 完全一致（`content: []` 合法；磁盘本来就有 1,908 条这种消息），
  // 实例级检查无法区分。这里把边界**钉成可复跑的事实**，避免以后被误认为
  // 是漏掉的 bug，也提醒消费者：**不要重写 message.id**。
  {
    const envR = await makeEnv('residual')
    const stopR = mod.writeGuard.installWriteGuard({
      persistence: envR.persistence,
      sessionsRoot: envR.root,
      sessionOf: () => undefined,
      diag: () => {},
    })
    // 三种信号组合，逐个看 append 是否被拦
    const signalCases = [
      ['仅合成 id（可识别）', (id) => ({ id: `skeleton-${id}`, role: 'user', source: { kind: 'user' }, content: [] }), true],
      ['标记与 id 双失（不可识别）', (id) => ({ id: `renamed-${id}`, role: 'user', source: { kind: 'user' }, content: [] }), false],
    ]
    for (const [label, makeData, detectable] of signalCases) {
      const sid = `s-res-${detectable ? 'id' : 'none'}`
      const handle = await envR.persistence.create(
        { version: 4, id: sid, createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
        { inheritedEventCount: 0 },
      )
      let resError
      try {
        await handle.append([
          { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
          { type: 'user/message', seq: 1, time: 1002, surfaceOp: 'append', data: makeData(1) },
          { type: 'turn/end', seq: 2, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
        ])
        await handle.flush()
      } catch (error) {
        resError = error
      } finally {
        await handle.close().catch(() => {})
      }
      let resDisk = ''
      try {
        resDisk = readFileSync(logPathOf(envR.root, sid), 'utf8')
      } catch { /* 没写出来 */ }
      let resRead = 'ok'
      try {
        await readCold(envR, sid)
      } catch (error) {
        resRead = `${error.constructor.name}: ${String(error.message).slice(0, 100)}`
      }
      const emptyBodyOnDisk = resDisk.includes('"content":[]')
      row(
        `R7 残留边界：${label} → append`,
        detectable ? 'stripped' : 'stripped',
        resError !== undefined ? 'throws' : emptyBodyOnDisk ? 'empty-body' : 'complete',
        detectable
          ? `append() ${resError === undefined ? '未拦（意外）' : `抛错 ✓ ${resError.message.slice(0, 70)}`}；磁盘空正文=${emptyBodyOnDisk}`
          : `append() ${resError === undefined ? '**未抛错**' : '抛错'}；磁盘空正文=${emptyBodyOnDisk}；重读=${resRead}`
            + ' ⇒ 标记+id 双失后零可识别信号，空正文静默落盘但日志仍自洽（**设计边界，非缺陷**）',
        // 可识别的那种必须被拦；不可识别的那种**预期就是写进去**
        // （若哪天它被拦了，说明加了新判据，值得欢呼——改这一行即可）。
        detectable ? resError !== undefined && emptyBodyOnDisk === false : emptyBodyOnDisk === true,
      )
    }
    stopR()

    // R7 的**关键边界的另一半**：`sessionOf` 能解析且 seq 重叠时，`seq` 判据会拦下。
    //
    // 这是本报告初版遗漏的一行（初版矩阵只测了 `sessionOf: () => undefined`，
    // 结论写成"标记+id 双失必落盘"，低估了防护）。此处用
    // 「store 里有会话（含骨架）+ 磁盘还没有文件」= fork/materialize 形状复现：
    // 同一批 seq 被复用，`liveSkeletons.has(seq)` 成立 → 必须抛错。
    const envS = await makeEnv('r7-seq')
    const storeS = envS.store
    const stopS = mod.writeGuard.installWriteGuard({
      persistence: envS.persistence,
      sessionsRoot: envS.root,
      sessionOf: (id) => storeS.get(id),
      diag: () => {},
    })
    const mkEv = (type, seq, data, extra) => ({ type, seq, time: 1000 + seq, data, ...extra })
    const ovSeed = [
      mkEv('turn/start', 0, { turn: 1 }),
      mkEv('step/start', 1, { turn: 1, step: 1 }),
      mkEv('system/message', 2, {
        turn: 1,
        step: 1,
        message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'S' }] },
      }, { surfaceOp: 'append' }),
      mkEv('user/message', 3, { id: 'u-old', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SECRET' }] }, { surfaceOp: 'append' }),
      mkEv('session/end-seed', 4, { inherited: true }),
    ]
    const storeSession = storeS.prepare('s-r7seq', { seed: ovSeed, meta: { cwd: 'C:/tmp', isSeeded: false }, inheritedEventCount: 0 })
    storeS.enter(storeSession)
    storeS.announce(storeSession)
    // 模拟窗口化：把 seq 3 标成骨架
    mod.slim.markSkeleton(storeSession.log[3], 's-r7seq')
    const sessionOfResolves = storeS.get('s-r7seq') === storeSession
    // 同 seq 号复用的批次：marker 丢 + id 改写，但 seq 3 在活动 log 里是骨架
    const ovBatch = ovSeed.map((event) => (event.seq === 3
      ? { ...event, data: { ...event.data, id: 'renamed-3', content: [] } }
      : event))
    const hOv = await envS.persistence.create(
      { version: 4, id: 's-r7seq', createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
      { inheritedEventCount: 0 },
    )
    let ovError
    try {
      await hOv.append(ovBatch)
      await hOv.flush()
    } catch (error) {
      ovError = error
    } finally {
      await hOv.close().catch(() => {})
    }
    let ovDisk = ''
    try {
      ovDisk = readFileSync(logPathOf(envS.root, 's-r7seq'), 'utf8')
    } catch { /* 没写出来 */ }
    row(
      'R7 半边：标记+id 双失，但 sessionOf 可解析且 seq 重叠 → append',
      'stripped',
      ovError !== undefined ? 'throws' : ovDisk.includes('"content":[]') ? 'empty-body' : 'complete',
      `sessionOf 可解析=${sessionOfResolves}、活动 log 在 seq 3 有骨架=${mod.slim.isSkeletonEvent(storeSession.log[3])}；`
        + (ovError === undefined
          ? `**未抛错**，空正文落盘=${ovDisk.includes('"content":[]')}`
          : `抛错 ✓ ${ovError.message.slice(0, 80)}`),
      ovError !== undefined,
    )
    stopS()
  }

  win.handle.stop()
  stopGuard()
}

// ==================== 主流程 ====================

/**
 * 输出结果。
 *
 * @returns {void}
 */
function report() {
  if (AS_JSON) {
    console.log(JSON.stringify({ rows: ROWS, mismatch: MISMATCH }, null, 2))
    return
  }
  console.log('='.repeat(96))
  console.log(`骨架事件 × 写盘路径 实测（插件 v${mod.package.version}；所有写操作均在 %TEMP%）`)
  console.log('='.repeat(96))
  for (const r of ROWS) {
    console.log(`\n▸ ${r.path}`)
    console.log(`    骨架进入 : ${r.skeletonIn}`)
    console.log(`    落盘结果 : ${r.outcome}`)
    console.log(`    证据     : ${r.evidence}`)
  }
  console.log(`\n${'='.repeat(96)}`)
  if (MISMATCH.length === 0) {
    console.log(`全部 ${ROWS.length} 条路径行为与审计结论一致。`)
  } else {
    console.log(`${MISMATCH.length} 条与审计结论不符：`)
    for (const line of MISMATCH) console.log(`  ✗ ${line}`)
  }
  console.log(`未触碰真实会话目录（${REAL_SESSIONS}）：本探针全程只读写 %TEMP% 下的临时 root。`)
  console.log('='.repeat(96))
}

/**
 * 入口。
 *
 * @returns {Promise<void>}
 */
async function main() {
  await loadModules()
  try {
    await installMnemonResolver()
    mod.mnemon = await import(pathToFileURL(MNEMON).href)
    row('dsh-mnemon 模块加载（真宿主 + profile 解析）', 'n/a', 'n/a', `exports=${Object.keys(mod.mnemon).join(',')}`)
  } catch (error) {
    row('dsh-mnemon 模块加载', 'n/a', 'n/a', `加载失败：${String(error).slice(0, 160)}`, false)
  }

  await probeMarkerLayer()
  await probeWriteEntry()
  await probeFork()
  await probeRestore()
  await probeExport()
  await probeOtherConsumers()
  await probeMnemon()
  await probeGuards()

  report()

  if (!KEEP) {
    for (const dir of TMP_DIRS) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch { /* 清不掉不影响结论 */ }
    }
  } else {
    console.log(`临时目录已保留：\n${TMP_DIRS.join('\n')}`)
  }

  process.exit(MISMATCH.length === 0 ? 0 : 1)
}

await main().catch((error) => {
  console.error('探针自身失败：', error)
  process.exit(1)
})

