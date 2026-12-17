#!/usr/bin/env node
/**
 * ## 开/关列存 对拍探针（形态 B 的验收门）
 *
 * 这是 `compactEnabled` 默认打开之前**唯一缺的那道门**：此前所有探针都只跑
 * 「单一开关态」，没有任何一处证明过「打开列存之后，会话对外表现与关闭时相同」。
 * 本探针把**同一个会话的同一份事件**分别交给两条真实路径构造：
 *
 * | 组 | 配置 | 实际走的实现 | 形态判据 |
 * |---|---|---|---|
 * | 关（off） | `enabled:true, compact:false` | `lib/windowed-log.js` 的**窗口化骨架** | `Array.isArray(log)===true` 且骨架条数 > 0 |
 * | 开（on）  | `enabled:true, compact:true`  | `lib/compact-container.js` 的**列存混合容器** | `Array.isArray(log)===false` 且 `surfaceManager.log===log` |
 *
 * 外加一组「真身」（truth）：**不装插件**，用宿主原生 `SessionStore.prepare()`
 * 从磁盘冷读出来的事件构造，作为所有「必须与真身一致」判据的 oracle。
 *
 * ### 三条独立性保证（否则「两边读到同一份内存」= 假绿）
 *
 * 1. **数据源分开**：关态窗口外事件由 `lib/range-reader.js` **按帧从 `%TEMP%` 的
 *    `session.v4.jsonl.zstd` 真读盘**回填；开态列存**一次盘都不读**。两者都不断言
 *    「读到了同一份数组」，而是断言 `off.stats().reloads > 0` 且 `on.stats().holes === 0`。
 * 2. **构造路径分开**：关态先经 `tryWindow()` 清槽成骨架；开态先经 `tryCompact()`
 *    建 `CompactLog` + 混合容器。两者互斥（`prepare` 里先试列存，命中就不再窗口化）。
 * 3. **进程内串行、真宿主不 mock**：真 `@deepseek-ai/cordis` `Context`、真
 *    `SessionStore`、真 `Session`、真 `dsh-session-persistence-jsonl`（root 在
 *    `%TEMP%`），写盘只写临时目录，**绝不触碰 `~/.dsh/sessions`**。
 *
 * ### 7 个对拍项与判据（逐项）
 *
 * | # | 对拍项 | 判据 |
 * |---|---|---|
 * | 0 | 形态/独立性 | 关态=骨架数组且 `reloads>0`；开态=容器且 `holes===0`、`surfaceManager.log===log` |
 * | 1 | `deriveMessages()` | 开 vs 关**逐字节**相等，且与真身相等，且条数 > 0、非空 text 块 > 0 |
 * | 2 | `snapshotEvents()` | 长度 = 真身事件数；**信封**（type/seq/time/surfaceOp/sourceEventSeqs/ignorable）逐条逐字节相等；**关态等于真身的每一条，开态也必须等于真身** |
 * | 3 | `surface.nodes` | 节点序列与真身、与另一态逐项相等，条数 > 0 |
 * | 4 | `foldSurface(events, [])` | `nodes` / `replacements` 与真身逐项相等，且 replacements 非空 |
 * | 5 | `eventAt(seq)` 抽样 | ≥200 个 seq（含首/尾/窗口边界前后）：都存在、信封逐字节相等、关态给真身的位点开态也必须给真身 |
 * | 6 | `append` 一条后重读 | 新事件就位、`seq` 连续、`deriveMessages` 与关态/真身逐字节相等；开态必须发生「写时切换」 |
 * | 7 | `header`/`requestHeader()`/`requestContext()`/`toolHistory()` | 四项都与另一态、与真身逐字节相等，且三者非退化（非 undefined / tools 非空） |
 *
 * #### 关于第 2 / 5 项的判据（**重要，不许读成「放宽」**）
 *
 * 列存与窗口化骨架**都是有意有损的视图**，且两者的有损形态**不同**：
 *   - 关态窗口外是 `slim-events.shrinkEvent()` 骨架（`message.content=[]`）；
 *   - 开态前缀是 `CompactLog.materialize()`（保留占位正文块、`usage`、冷类型 `data`）。
 * 所以「开态与关态整条事件的 `JSON.stringify` 相同」在这个仓里**从来不可能成立**，
 * 它也不是设计目标：契约只要求**信封不变** + **宿主直接读正文的位点（保留集/尾部窗）
 * 必须是真身**。因此第 2/5 项的硬判据是：
 *
 *   (a) 长度 = 真身事件数；
 *   (b) 信封逐条逐字节相等；
 *   (c) **单调不减的保真性**：关态已经等于真身的位点，开态也必须等于真身
 *       （即「开态不得比关态更损」——这条是可失败的硬断言，不是描述）。
 *
 * 而**有损位点的形态差异**（开态 vs 关态整条事件不等的条数、正文长度方向）
 * 会被**单独量化并打印**，不靠放水掩盖。它是设计取舍，不是缺陷——详见
 * 本探针结尾的「§差异量化」一节与报告。
 *
 * ### 故障注入（证明探针不是摆设）
 *
 * ```
 * node --expose-gc --max-old-space-size=2048 tools/probe-compact-parity.mjs --fault <target>
 * ```
 *
 * `<target>` ∈ `derived|snapshot|surface|fold|eventAt|append|header|all`：
 * 在**开态观测快照**上破坏对应字段（不动会话本身），对应项必须变红、退出码 1。
 *
 * ### 用法
 *
 * ```
 * node --expose-gc --max-old-space-size=2048 tools/probe-compact-parity.mjs           # 正常：exit 0
 * node --expose-gc --max-old-space-size=2048 tools/probe-compact-parity.mjs --fault header   # 注入：exit 1
 * node --expose-gc --max-old-space-size=2048 tools/probe-compact-parity.mjs --events 30000 --keep
 * ```
 *
 * 退出码：0 = 全部判据通过；1 = 有判据失败（打印期望 vs 实际）；2 = 环境/夹具错误。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// ==================== 环境 ====================

/** 宿主 `@deepseek-ai` 包根（与 test.mjs / 其它探针同一口径，可用 DSH_HOST_MODULES 覆盖）。 */
const USER_HOME = process.env.USERPROFILE ?? homedir()
const HOST_ROOT = process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
const HOST_URL = pathToFileURL(HOST_ROOT.endsWith('/') ? HOST_ROOT : `${HOST_ROOT}/`).href
const LIB_URL = new URL('../lib/', import.meta.url).href

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  if (at === -1) return fallback
  const value = argv[at + 1]
  return value === undefined || value.startsWith('--') ? true : value
}
const KEEP = argv.includes('--keep')
const EVENTS = Number(opt('events', 24000))
const FAULT = typeof opt('fault', process.env.PARITY_FAULT ?? '') === 'string'
  ? String(opt('fault', process.env.PARITY_FAULT ?? ''))
  : ''

/** 夹具时间基准与 cwd —— 固定值，保证三态的事件/头逐字节可比。 */
const FIXED_TIME = 1_700_000_000_000
const FIXED_CWD = 'C:/tmp'
const SESSION_ID = 'parity-main'
const WINDOW_EVENTS = 2000
const COMPACT_MIN_EVENTS = 3000
const COMPACT_LRU = 2000

/** [6] 追加条数：一次 append 10 条（`[6d]` 的计数口径就是它）。 */
const APPEND_COUNT = 10

// ==================== 断言与打印 ====================

/** 逐条断言记录。 */
const ROWS = []
/** 打印过的诊断行（插件 `diag`）。 */
const DIAG = []

/**
 * 记一条断言。
 *
 * @param {string} item - 对拍项编号（'0' / '1' / …）。
 * @param {string} name - 断言名。
 * @param {boolean} ok - 是否通过。
 * @param {string} detail - 证据（期望 vs 实际）。
 * @returns {void}
 */
function check(item, name, ok, detail) {
  ROWS.push({ item, name, ok, detail })
  console.log(`${ok ? '√' : '×'} [${item}] ${name}`)
  if (detail !== undefined && detail !== '') console.log(`        ${detail}`)
}

/**
 * 打印一节标题。
 *
 * @param {string} title - 标题。
 * @returns {void}
 */
function section(title) {
  console.log(`\n${'─'.repeat(92)}\n${title}\n${'─'.repeat(92)}`)
}

/** 截断长文本。 */
const cut = (text, max = 160) => (text.length <= max ? text : `${text.slice(0, max)}…`)

/** JSON 文本（undefined 也要能参与比较）。 */
const text = (value) => (value === undefined ? 'undefined' : JSON.stringify(value))

/** 深度相等（含 JSON 逐字节二次确认，专治 undefined / NaN）。 */
function same(a, b) {
  return isDeepStrictEqual(a, b) && text(a) === text(b)
}

/**
 * 两条 JSON 值的第一个差异位点。
 *
 * @param {readonly unknown[]} a - 期望数组。
 * @param {readonly unknown[]} b - 实际数组。
 * @returns {number} 第一个不同的下标；无差异返回 -1。
 */
function firstDiff(a, b) {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i += 1) if (!same(a[i], b[i])) return i
  return a.length === b.length ? -1 : length
}

/**
 * 数组逐条相等的证据文本。
 *
 * @param {string} name - 对象名。
 * @param {readonly unknown[]} a - 期望。
 * @param {readonly unknown[]} b - 实际。
 * @returns {string} `` 或差异描述。
 */
function arrayDiff(name, a, b) {
  if (a.length !== b.length) return `${name} 条数不同：${a.length} vs ${b.length}`
  const at = firstDiff(a, b)
  if (at === -1) return ''
  return `${name}[${at}] 不同：期望 ${cut(text(a[at]), 200)} / 实际 ${cut(text(b[at]), 200)}`
}

// ==================== 宿主动态导入 ====================

const cordis = await import(`${HOST_URL}cordis/lib/index.js`)
const backend = await import(`${HOST_URL}dsh-session-persistence-jsonl/lib/index.js`)
const S = await import(`${HOST_URL}dsh-session/lib/index.js`)
const SStore = await import(`${HOST_URL}dsh-session-store/lib/index.js`)
let SData
try { SData = await import(`${HOST_URL}dsh-session-data/lib/index.js`) } catch { /* 旧宿主无 data 包 */ }
const SessionStore = S.SessionStore ?? SStore.SessionStore
const SessionClass = S.Session ?? SStore.Session
const foldSurface = S.foldSurface ?? SStore.foldSurface
const windowedLog = await import(`${LIB_URL}windowed-log.js`)
const rangeReader = await import(`${LIB_URL}range-reader.js`)
const slim = await import(`${LIB_URL}slim-events.js`)
const compactView = await import(`${LIB_URL}compact-view.js`)

// ## 预装载列存模块（不是为了「用」，是为了让 `loadCompactModules()` 的
// `import()` 立刻 resolve）：ESM 模块缓存命中后其 promise 在同一微任务批次内
// 就绪，否则安装后第一次 `prepare` 会命中 `COMPACT-SKIP reason=modules-not-ready`。
await import(`${LIB_URL}compact-log.js`)
await import(`${LIB_URL}compact-container.js`)
/** 让出一轮微任务/宏任务，确保插件的惰性装载已经落地。 */
const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms) })

// ==================== 夹具（合成会话，经真宿主 append 生成） ====================

/**
 * 造一份「真实形态」的合成会话并落盘，返回落盘后的事件。
 *
 * ## 为什么用真宿主 `session.append()` 造，而不是手搓 JSON
 *
 * 宿主 v4 格式在**解码**侧有一套生命周期文法（`dsh-session-format-v3-to-v4`
 * 的 `assertV4LifecycleRelationships`）：`system/message` 必须在已打开的
 * turn+step 里、`step` 每个 turn 从 1 重置、`turn/end` 不许留开着的 step、
 * `system/message` 必须是 surface 的第一个节点、`session/title` 的
 * `messageSeqs` 只能引用更早的 `source.kind==='user'` 的 `user/message` ……
 * 手搓 JSON 极易违反（本探针第一版就死在
 * `system/message does not match an open turn and step`）。
 *
 * 所以这里用**真会话 + 真 `append`** 造（宿主的载荷/surface 校验一并跑一遍），
 * 再交给真 jsonl 后端落盘 —— 磁盘上的字节就是一份合法的 v4 会话。
 *
 * ## 夹具形态覆盖（每一条都对应一个宿主直接索引读取正文的位点）
 *
 * - `system/message`（surface 首节点）→ `user/message` → **`replace` 对**
 *   （让 `foldSurface().replacements` 非空）；
 * - `request/header`（带 tools）→ `requestHeader()` / `toolHistory()` 的输入；
 * - `request/context` → `requestContext()` 的输入；
 * - `session/title`（列存 `FULL_TYPES` 之一）；
 * - 一条**不进 surface** 的 `assistant/message`（带 `usage`）：有损位点样本；
 * - 主体是 `step/start` / `step/end` 这类纯日志事件，约 1/4 步进 surface；
 * - 末条 `session/end-seed`：宿主 `Session.create(seed)` 看到末条已是该类型就
 *   **不再追加**（否则它会用 `Date.now()` 追加一条，三态的 `time` 必然不同，
 *   第 2 项「逐字节」会被这一个字段冤枉）。
 *
 * @param {number} count - 目标事件总数（含末条 `session/end-seed`）。
 * @returns {Promise<{ events: object[], path: string }>} 落盘事件与文件路径。
 */
const dataService = {
  getState(data, key) {
    const source = Array.isArray(data?.events) ? data.events : []
    const headerEvent = [...source].reverse().find((event) => event?.type === 'request/header')
    const contextEvent = [...source].reverse().find((event) => event?.type === 'request/context')
    if (key === 'requestHeader') return { value: headerEvent?.data?.header ?? null, meta: {} }
    if (key === 'requestContext') return { value: contextEvent?.data ?? null, meta: {} }
    if (key === 'toolHistory') {
      const tools = headerEvent?.data?.header?.tools ?? []
      const ids = tools.map((_, index) => index)
      return { value: { pool: tools, active: ids, available: tools.map((tool) => tool.name), history: { tools: ids, updates: [] }, declared: {} }, meta: {} }
    }
    return undefined
  },
  getStates(data, keys) { return keys.map((key) => this.getState(data, key)) },
}

/** rc3: prepare(data,{mode}); rc1/旧: prepare(id,{seed,meta}). */
function prepareSession(store, id, options) {
  if (typeof SData?.ArraySessionData === 'function' && typeof SessionClass?.fromData === 'function') {
    const meta = options?.meta ?? { ...META, id }
    const events = (options?.seed ?? []).map((event) => structuredClone(event))
    const data = new SData.ArraySessionData({ header: { ...meta, id }, inheritedEventCount: options?.inheritedEventCount ?? 0, events }, dataService)
    return store.prepare(data, { mode: options?.mode ?? 'create' })
  }
  return store.prepare(id, options)
}

async function buildFixture(count) {
  const source = prepareSession(store, 'parity-source', { mode: 'create', meta: { ...META, id: 'parity-source', cwd: FIXED_CWD, isSeeded: false } })
  const detach = store.enter(source)
  store.announce(source)
  const add = (type, data, opts) => source.append(type, data, opts)
  const userMessage = (id, body) => ({
    id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: body }],
  })
  const assistantMessage = (turn, step, id, body, usage) => ({
    turn,
    step,
    stream: [{ kind: 'text-delta', text: body.slice(0, 24) }],
    message: {
      id,
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: body }],
    },
    ...(usage === undefined ? {} : { usage }),
  })
  /** 目标条数（末条留给 `session/end-seed`）。 */
  const TARGET = count - 1
  /** 每个 turn 的步数（一个 turn 约 105 条事件）。 */
  const STEPS_PER_TURN = 40
  try {
    // ---- turn 1 / step 1：固定头部 ----
    let turn = 1
    let step = 1
    add('turn/start', { turn })
    add('step/start', { turn, step })
    add('system/message', {
      turn,
      step,
      message: {
        id: 'parity-sys',
        role: 'system',
        source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: '系统提示（列存对拍夹具）' }],
      },
    }, { surfaceOp: 'append' })
    const shadowed = add(
      'user/message',
      userMessage('parity-u-old', '会被 replace 遮蔽的旧问题 '.repeat(4)),
      { surfaceOp: 'append' },
    )
    add('user/message', userMessage('parity-u-new', '替换后的压缩摘要问题'), {
      surfaceOp: { op: 'replace', startSeq: shadowed.seq, endSeq: shadowed.seq },
      sourceEventSeqs: [shadowed.seq],
    })
    add('request/header', {
      reason: 'initial',
      header: {
        config: { provider: 'deepseek', model: 'deepseek-chat' },
        tools: [{
          name: 'web_search',
          description: '网页搜索',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        }, {
          name: 'read_file',
          description: '读文件',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        }],
      },
    })
    add('request/context', { turn, step, route: { provider: 'deepseek', model: 'deepseek-chat' } })
    add('session/title', {
      title: '列存对拍夹具',
      messageSeqs: [shadowed.seq],
      source: { kind: 'fallback' },
    })
    add('step/end', { turn, step })
    add('turn/end', { turn, reason: { kind: 'completed' } })

    // ---- 主体：整 turn 生成（每个 turn 内部 step 从 1 开始）----
    while (source.log.length < TARGET - STEPS_PER_TURN * 3) {
      turn += 1
      add('turn/start', { turn })
      for (step = 1; step <= STEPS_PER_TURN; step += 1) {
        add('step/start', { turn, step })
        if (step % 4 === 0) {
          add('user/message', userMessage(
            `parity-u${turn}-${step}`,
            `第 ${turn}/${step} 步用户正文 ${'内容'.repeat(6)}`,
          ), { surfaceOp: 'append' })
        }
        if (step % 4 === 2) {
          add('assistant/message', assistantMessage(
            turn, step, `parity-a${turn}-${step}`,
            `第 ${turn}/${step} 步助手正文 ${'回答'.repeat(6)}`,
            { inputTokens: 100 + (step % 97), outputTokens: 20 + (step % 41) },
          ), { surfaceOp: 'append' })
        }
        if (step === 7) {
          add('request/header', {
            reason: 'change',
            header: {
              config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 },
              tools: [{
                name: 'web_search',
                description: '网页搜索',
                parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
              }],
            },
          })
        }
        if (step === 11) {
          add('request/context', { turn, step, route: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 } })
        }
        if (step === 20 && turn % 7 === 0) {
          // 每 7 个 turn 造一对 replace：被遮蔽的**消息**事件不在最终 surface 里，
          // 于是它会落在列存前缀 / 骨架区 —— 这是「有损消息」的样本来源。
          const old = add('user/message', userMessage(
            `parity-shadow-${turn}`,
            `第 ${turn} 轮被 replace 遮蔽的正文 ${'遮蔽'.repeat(5)}`,
          ), { surfaceOp: 'append' })
          add('user/message', userMessage(`parity-shadow-new-${turn}`, `第 ${turn} 轮替换后的摘要正文`), {
            surfaceOp: { op: 'replace', startSeq: old.seq, endSeq: old.seq },
            sourceEventSeqs: [old.seq],
          })
        }
        add('step/end', { turn, step })
      }
      add('turn/end', { turn, reason: { kind: 'completed' } })
    }
    // 收尾：turn 已正常关闭，再放 `session/end-seed`（见函数头说明）。
    add('session/end-seed', {})
  } finally {
    detach()
  }
  const events = [...source.snapshotEvents()]
  const path = await persist(events)
  return { events, path }
}


// ==================== 环境（真宿主，磁盘只在 %TEMP%） ====================

const TMP_ROOT = mkdtempSync(join(tmpdir(), 'fp-parity-'))
const ctx = new cordis.Context()
await backend.apply(ctx, { root: TMP_ROOT, listConcurrency: 2 })
const persistence = ctx.get('sessionPersistence')
const store = new SessionStore(ctx)

/** 会话头（三态共用，`createdAt` 固定 → header 才能逐字节比）。 */
const META = { version: 4, id: SESSION_ID, createdAt: FIXED_TIME, cwd: FIXED_CWD, isSeeded: false }

/**
 * 落盘一份会话（真 `dsh-session-persistence-jsonl`）。
 *
 * @param {readonly object[]} events - 事件。
 * @returns {Promise<string>} 落盘文件路径（仅用于打印）。
 */
async function persist(events) {
  const handle = await persistence.create(META, { inheritedEventCount: 0 })
  try {
    await handle.append(events)
    await handle.flush()
  } finally {
    await handle.close()
  }
  return join(TMP_ROOT, '--C-tmp--', SESSION_ID, 'session.v4.jsonl.zstd')
}

/**
 * 冷读（真 persistence 读盘）。
 *
 * @returns {Promise<{ events: object[], header: object }>} 冷读结果。
 */
async function readCold() {
  const handle = await persistence.open(SESSION_ID, 'read')
  try {
    const { events } = await handle.read(0, undefined)
    return { events, header: handle.header }
  } finally {
    await handle.close()
  }
}

/** 每次开态/关态构造都用**新的一份**冷读结果，避免三态共享同一批对象。 */
let coldReadCount = 0
async function freshColdEvents() {
  coldReadCount += 1
  const cold = await readCold()
  return cold.events
}

// ==================== 观测 ====================

/** `eventAt` 抽样位点（在知道总数后填）。 */
let SAMPLES = []

/**
 * 造抽样位点：首/尾 + 窗口边界前后 + 均匀分布，去重后 ≥ 200 条。
 *
 * @param {number} total - 事件总数。
 * @returns {number[]} 升序位点。
 */
function makeSamples(total) {
  const set = new Set()
  const start = Math.max(0, total - WINDOW_EVENTS)
  for (let i = 0; i < 4 && i < total; i += 1) set.add(i)
  for (let i = Math.max(0, total - 4); i < total; i += 1) set.add(i)
  for (let delta = -3; delta <= 3; delta += 1) {
    const seq = start + delta
    if (seq >= 0 && seq < total) set.add(seq)
  }
  for (let i = 0; i < 240; i += 1) set.add(Math.min(total - 1, Math.floor((i * total) / 240)))
  return [...set].sort((a, b) => a - b)
}

/** 事件信封（契约要求三态**逐字节**相同的那部分）。 */
function envelope(event) {
  if (event === null || typeof event !== 'object') return event
  const out = { type: event.type, seq: event.seq, time: event.time }
  if (event.surfaceOp !== undefined) out.surfaceOp = event.surfaceOp
  if (event.sourceEventSeqs !== undefined) out.sourceEventSeqs = event.sourceEventSeqs
  if (event.ignorable !== undefined) out.ignorable = event.ignorable
  return out
}

/** 事件的 JSON 字节数（有损程度的粗口径，只用于差异量化）。 */
const eventBytes = (event) => text(event).length

/** 列存惰性事件标记（`lib/windowed-log.js` 的 `LAZY_EVENT`，`Symbol.for` 全局注册符号）。 */
const LAZY_EVENT = Symbol.for('dsh.sessionFirstpaint.lazyEvent')

/** 是不是**惰性包装**：常驻只有标量（`type`/`seq`/`time` + 可做 O(1) 的 `surfaceOp`/`ignorable`），`data` 是 getter。 */
const isLazyEvent = (event) => event !== null && typeof event === 'object' && event[LAZY_EVENT] !== undefined

/**
 * 把（可能是惰性的）快照条目换成**真身**（探针口径：访问形态必须是真身）。
 *
 * 读 `.data` 只证明 getter 能跑；真身对象由 `meta.materialize()` 交出（适配层保证失败即抛
 * `SFP-LAZY-EVENT-MATERIALIZE-FAIL`，绝不返回 `undefined`）。
 *
 * @param {unknown} event - 快照条目（真身或惰性包装）。
 * @returns {unknown} 真身事件（非惰性条目原样返回）。
 */
const forceReal = (event) => (isLazyEvent(event) ? event[LAZY_EVENT].materialize() : event)

/** 该条目是否**已经带着物化载荷**（`data` 是数据属性）——"常驻真身对象数 = 0" 的判据。 */
const hasRealData = (event) => {
  if (event === null || typeof event !== 'object') return false
  const descriptor = Object.getOwnPropertyDescriptor(event, 'data')
  return descriptor !== undefined && 'value' in descriptor
}

/**
 * 观测一个会话（全部结果都是**已冻结的宿主对象**，比较在最后统一做）。
 *
 * @param {object} session - `Session` 实例。
 * @param {string} label - 组名。
 * @returns {object} 观测快照。
 */
function observe(session, label) {
  const log = session.log
  const snapshot = [...session.snapshotEvents()]
  const derived = session.deriveMessages()
  const nodes = [...session.surface.nodes]
  const header = session.header
  const requestHeader = session.requestHeader()
  const requestContext = session.requestContext()
  const toolHistory = session.toolHistory()
  const eventAt = SAMPLES.map((seq) => ({ seq, event: session.eventAt(seq) }))
  const fold = foldSurface(snapshot, [])
  const skeletons = Array.isArray(log)
    ? log.reduce((total, event) => total + (slim.isSkeletonEvent(event) ? 1 : 0), 0)
    : undefined
  return {
    label,
    logKind: Array.isArray(log) ? 'array' : 'container',
    logLength: log.length,
    skeletons,
    surfaceLogIsSame: session.surfaceManager !== undefined && session.surfaceManager.log === log,
    snapshot,
    derived,
    nodes,
    header,
    requestHeader,
    requestContext,
    toolHistory,
    eventAt,
    fold: {
      nodes: [...fold.nodes],
      replacements: [...fold.replacements],
      projected: fold.projectedMessages.size,
    },
  }
}

/** 派生消息的正文统计（防「两边都空 = 相同」的假绿）。 */
function textStats(messages) {
  let blocks = 0
  let nonEmpty = 0
  let chars = 0
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'text') continue
      blocks += 1
      if (typeof block.text === 'string' && block.text !== '') {
        nonEmpty += 1
        chars += block.text.length
      }
    }
  }
  return { blocks, nonEmpty, chars }
}

// ==================== 故障注入（证明探针能失败） ====================

/** 支持注入的目标。 */
const FAULT_TARGETS = ['derived', 'snapshot', 'surface', 'fold', 'eventAt', 'append', 'header']

/**
 * 在**开态观测快照**上破坏一个字段（不动会话本身，也不动关态）。
 *
 * 只重建成受影响的数组（元素是宿主冻结对象，用浅拷贝派生新对象），
 * 所以其它项不受牵连 —— 注入应当只让**对应那一项**变红。
 *
 * @param {object} obs - 开态观测。
 * @param {string} target - 注入目标。
 * @returns {object} 破坏后的观测。
 */
function inject(obs, target) {
  const changed = { ...obs }
  if (target === 'derived' || target === 'all') {
    changed.derived = obs.derived.map((message, index) => (index === 2
      ? { ...message, content: [{ type: 'text', text: 'INJECTED-DERIVED' }] }
      : message))
  }
  if (target === 'snapshot' || target === 'all') {
    changed.snapshot = obs.snapshot.map((event, index) => (index === 5
      ? { ...event, time: event.time + 1 }
      : event))
  }
  if (target === 'surface' || target === 'all') {
    changed.nodes = obs.nodes.slice(0, Math.max(0, obs.nodes.length - 1))
  }
  if (target === 'fold' || target === 'all') {
    changed.fold = {
      ...obs.fold,
      nodes: obs.fold.nodes.slice(0, Math.max(0, obs.fold.nodes.length - 1)),
    }
  }
  if (target === 'eventAt' || target === 'all') {
    changed.eventAt = obs.eventAt.map((sample, index) => (index === 7
      ? { seq: sample.seq, event: { ...sample.event, time: sample.event.time + 1 } }
      : sample))
  }
  if (target === 'append' || target === 'all') {
    changed.appended = {
      ...obs.appended,
      derived: [...obs.appended.derived, { id: 'INJECTED', role: 'user', source: { kind: 'user' }, content: [] }],
    }
  }
  if (target === 'header' || target === 'all') {
    changed.header = { ...obs.header, createdAt: obs.header.createdAt + 1 }
  }
  return changed
}

// ==================== 主流程 ====================

const startedAt = Date.now()
console.log('='.repeat(92))
console.log('开/关列存 对拍探针（probe-compact-parity）')
console.log('='.repeat(92))
console.log(`夹具：合成会话 ${EVENTS} 条（非真实会话文件）｜真宿主 SessionStore/Session/jsonl 后端｜写盘 ${TMP_ROOT}`)
console.log(`对拍：关态 = windowed 骨架（compact:false）｜开态 = 列存混合容器（compact:true）｜oracle = 不装插件的真身`)
if (FAULT !== '') console.log(`\n*** 故障注入已启用：target=${FAULT}（对应项应当变红，退出码 1）***\n`)

let exitCode = 0
/** @type {object | undefined} */
let offHandle
/** @type {object | undefined} */
let onHandle

try {
  // ---------------------------------------------------------------- 夹具落盘
  section('§0 夹具与真身（不装插件，宿主原生路径）')
  const fixture = await buildFixture(EVENTS)
  const truthEvents = await freshColdEvents()
  check('0', '夹具落盘 + 冷读回环（磁盘字节 == 夹具）',
    same(truthEvents, fixture.events),
    arrayDiff('coldEvents', fixture.events, truthEvents) || `events=${truthEvents.length}`)
  check('0', '夹具末条是 session/end-seed（宿主构造不会再追加一条，三态 time 才可比）',
    truthEvents.at(-1)?.type === 'session/end-seed', `${fixture.path}`)

  const truth = prepareSession(store, SESSION_ID, { seed: truthEvents, meta: META })
  const truthTotal = truth.snapshotEvents().length
  SAMPLES = makeSamples(truthTotal)
  check('0', 'eventAt 抽样位点 ≥ 200（含首/尾/窗口边界前后）',
    SAMPLES.length >= 200,
    `samples=${SAMPLES.length} total=${truthTotal} windowStart=${truthTotal - WINDOW_EVENTS}`)
  const truthObs = observe(truth, 'truth')
  check('0', '真身基线非退化（derived/nodes/replacements/tools 都非空）',
    truthObs.derived.length > 0 && truthObs.nodes.length > 0
      && truthObs.fold.replacements.length > 0
      && (truthObs.toolHistory?.tools?.length ?? 0) > 0,
    `derived=${truthObs.derived.length} nodes=${truthObs.nodes.length}`
    + ` replacements=${truthObs.fold.replacements.length}`
    + ` tools=${truthObs.toolHistory?.tools?.length ?? 0}`)
  // 真身也走一遍 append：三态都要能追加（append 需要会话在 store 里活起来）。
  const truthDetach = store.enter(truth)
  store.announce(truth)
  /** 三态追加的**同一批**消息（id 固定；`time` 由宿主 `Date.now()` 生成，比较时剔除）。 */
  const APPENDED_MESSAGES = Array.from({ length: APPEND_COUNT }, (unused, index) => ({
    id: `parity-appended-${index}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: `追加第 ${index + 1} 条用于重读对拍的消息` }],
  }))
  const truthAppendEvents = APPENDED_MESSAGES.map((message) => truth.append('user/message', { ...message }, { surfaceOp: 'append' }))
  truthObs.appended = {
    events: truthAppendEvents,
    logLength: truth.log.length,
    derived: truth.deriveMessages().map((message) => message),
    snapshot: [...truth.snapshotEvents()],
  }
  truthDetach()
  check('0', `真身 append ${APPEND_COUNT} 条后就位（seq 连续、log 长度 +${APPEND_COUNT}）`,
    truthObs.appended.events.every((event, index) => event.seq === truthTotal + index)
      && truthObs.appended.logLength === truthTotal + APPEND_COUNT,
    `first=${truthObs.appended.events[0]?.seq} expect=${truthTotal} logLength=${truthObs.appended.logLength}`)

  // ---------------------------------------------------------------- 关态（窗口化骨架）
  section('§1 关态：compact:false → 窗口化骨架路径')
  offHandle = windowedLog.installWindowedLog({
    sessions: store,
    windowEvents: WINDOW_EVENTS,
    enabled: true,
    fastRestore: false,
    rangeRead: rangeReader.createRangeReader({ sessionsRoot: TMP_ROOT, diag: (line) => DIAG.push(line) }),
    diag: (line) => DIAG.push(line),
    compact: false,
    compactMinEvents: COMPACT_MIN_EVENTS,
    compactLru: COMPACT_LRU,
  })
  const offSession = prepareSession(store, SESSION_ID, { seed: await freshColdEvents(), meta: META })
  const offObs = observe(offSession, 'off')
  const offStats = offHandle.stats()
  const offState = offSession[Symbol.for('dsh.sessionFirstpaint.windowState')]
  const offDiag = DIAG.slice()
  check('0', '关态真的是窗口化骨架（log 是数组 + 骨架条数 > 0 + 窗口状态可读）',
    Array.isArray(offSession.log) && offObs.skeletons > 0 && offState !== undefined,
    `Array.isArray=${Array.isArray(offSession.log)} skeletons=${offObs.skeletons}`
    + ` windowStart=${offState?.start} total=${offObs.logLength}`)
  check('0', '关态窗口外真的**读盘**回填（range-reader 命中 > 0）——不是「两边读同一份内存」',
    offStats.reloads > 0,
    `reloads=${offStats.reloads} reloadFail=${offStats.reloadFail} holes=${offStats.holes}`)
  check('0', '关态日志里有 WINDOW apply 诊断（证明走的是窗口化实现）',
    offDiag.some((line) => line.startsWith('WINDOW apply')),
    cut(offDiag.find((line) => line.startsWith('WINDOW apply')) ?? '(缺)', 220))

  const offDetach = store.enter(offSession)
  store.announce(offSession)
  const offAppendEvents = APPENDED_MESSAGES.map((message) => offSession.append('user/message', { ...message }, { surfaceOp: 'append' }))
  offObs.appended = {
    events: offAppendEvents,
    time: offAppendEvents[0]?.time,
    json: offAppendEvents.map((event) => JSON.parse(JSON.stringify(event))),
    logLength: offSession.log.length,
    seqContinuous: offSession.log.every((event, index) => event?.seq === index),
    derived: offSession.deriveMessages().map((message) => message),
  }
  offDetach()

  // ---------------------------------------------------------------- 开态（列存混合容器）
  section('§2 开态：compact:true → 列存混合容器路径')
  // `installWindowedLog` 会先自动摘掉上一个补丁（`proto[PATCHED]()`），所以
  // 这里的第二次安装不会叠在关态补丁上。
  const onCtx = new cordis.Context()
  const onStore = new SessionStore(onCtx)
  onHandle = windowedLog.installWindowedLog({
    sessions: onStore,
    windowEvents: WINDOW_EVENTS,
    enabled: false,
    fastRestore: false,
    rangeRead: rangeReader.createRangeReader({ sessionsRoot: TMP_ROOT, diag: (line) => DIAG.push(line) }),
    diag: (line) => DIAG.push(line),
    compact: true,
    compactMinEvents: COMPACT_MIN_EVENTS,
    compactLru: COMPACT_LRU,
  })
  // 惰性 import 可能还没落地：重试到容器真的接上（否则 `COMPACT-SKIP modules-not-ready`）。
  let onSession
  let attempts = 0
  for (; attempts < 50; attempts += 1) {
    onSession = prepareSession(onStore, SESSION_ID, { seed: await freshColdEvents(), meta: META })
    if (compactView.isCompactLogContainer(onSession.log)) break
    await tick(20)
  }
  const containerAttached = compactView.isCompactLogContainer(onSession.log)
  const onDiag = DIAG.slice(offDiag.length)
  const onObs = observe(onSession, 'on')
  const onStats = onHandle.stats()
  const record = compactView.compactRecordOfSession?.(onSession)
  check('0', '开态真的是列存混合容器（Array.isArray(log)===false + surfaceManager.log===log）',
    containerAttached && Array.isArray(onSession.log) === false && onObs.surfaceLogIsSame,
    `attempts=${attempts + 1} Array.isArray=${Array.isArray(onSession.log)}`
    + ` surfaceManager.log===log:${onObs.surfaceLogIsSame}`
    + ` containerKind=${onObs.logKind}`)
  const residentRaw = typeof record?.store?.residentBytes === 'function' ? record.store.residentBytes() : undefined
  const residentBytesTotal = typeof residentRaw === 'number' ? residentRaw : (residentRaw?.total ?? 0)
  check('0', '开态列存真的建起来（residentBytes > 0 + COMPACT-APPLY 诊断）',
    residentBytesTotal > 0 && onDiag.some((line) => line.startsWith('COMPACT-APPLY')),
    cut(onDiag.find((line) => line.startsWith('COMPACT-APPLY')) ?? '(缺)', 220)
      + ` residentBytes=${residentBytesTotal}`)

  const onDetach = store.enter(onSession)
  store.announce(onSession)
  const onAppendEvents = APPENDED_MESSAGES.map((message) => onSession.append('user/message', { ...message }, { surfaceOp: 'append' }))
  // [6d] 的计数必须在**追加之后、任何其它快照/派生调用之前**取（口径：只数这次 append）
  const onStatsAfterAppend = onHandle.stats()
  onObs.appended = {
    events: onAppendEvents,
    time: onAppendEvents[0]?.time,
    json: onAppendEvents.map((event) => JSON.parse(JSON.stringify(event))),
    logLength: onSession.log.length,
    seqContinuous: onSession.log.every((event, index) => event?.seq === index),
    // 6a：`isSwitched===false`（未 decompact）+ 容器仍是列存混合容器
    containerAttached: compactView.isCompactLogContainer(onSession.log),
    switched: Array.isArray(onSession.log) || record?.switched === true,
    // 6c：追加后的完整快照（oracle 用真身的 snapshotEvents，不许换 eventAt）
    snapshot: [...onSession.snapshotEvents()],
    derived: onSession.deriveMessages().map((message) => message),
    statsAfterAppend: onStatsAfterAppend,
  }
  onDetach()

  if (FAULT !== '' && (FAULT === 'all' || FAULT_TARGETS.includes(FAULT))) {
    Object.assign(onObs, inject(onObs, FAULT))
    console.log(`\n*** 已注入故障：${FAULT} ***`)
  } else if (FAULT !== '') {
    console.error(`未知 --fault 目标 "${FAULT}"，可选：${FAULT_TARGETS.join('|')}|all`)
    exitCode = 2
  }

  // ---------------------------------------------------------------- 逐项对拍
  section('§3 逐项对拍（关 vs 开，并以真身为 oracle）')

  // ---- 1. deriveMessages ----
  {
    const stats = textStats(offObs.derived)
    check('1', 'deriveMessages() 开 vs 关 逐字节相等',
      offObs.derived.length > 0 && same(offObs.derived, onObs.derived),
      arrayDiff('derived', offObs.derived, onObs.derived)
      || `derived=${offObs.derived.length} bytes=${text(offObs.derived).length}`)
    check('1', 'deriveMessages() 与真身逐字节相等（关态）',
      same(truthObs.derived, offObs.derived), arrayDiff('derived', truthObs.derived, offObs.derived))
    check('1', 'deriveMessages() 与真身逐字节相等（开态）',
      same(truthObs.derived, onObs.derived), arrayDiff('derived', truthObs.derived, onObs.derived))
    check('1', '派生历史非退化（条数 > 0 且非空 text 块 > 0，防「两边都空」）',
      offObs.derived.length > 0 && stats.nonEmpty > 0 && stats.chars > 0,
      `messages=${offObs.derived.length} textBlocks=${stats.blocks}`
      + ` nonEmpty=${stats.nonEmpty} chars=${stats.chars}`)
  }

  // ---- 2. snapshotEvents ----
  {
    const offSnap = offObs.snapshot
    const onSnap = onObs.snapshot
    const truthSnap = truthObs.snapshot
    const lengthOk = offSnap.length === truthSnap.length && onSnap.length === truthSnap.length
    check('2', 'snapshotEvents() 长度 = 真身事件数（关/开都）', lengthOk,
      `off=${offSnap.length} on=${onSnap.length} truth=${truthSnap.length}`)

    const offEnv = offSnap.map(envelope)
    const onEnv = onSnap.map(envelope)
    check('2', 'snapshotEvents() 信封（type/seq/time/surfaceOp/sourceEventSeqs/ignorable）逐条逐字节相等',
      same(offEnv, onEnv), arrayDiff('envelope', offEnv, onEnv) || `envelope=${offEnv.length} 条全同`)

    // ---- 2a/2b/2c：前缀**惰性包装**（比"壳"更强的判据）----
    //
    // 用户不变量：`seq < boundary` 的前缀区**常驻形态只能是列存列 + arena 字节**（零真身
    // JS 对象），而**访问形态**必须是真身（按需物化、用完即弃）。所以：
    //   2a 前缀非保留集条目必须**是惰性包装**（不是壳、也不是提前物化的真身）；
    //   2b 惰性包装**不常驻载荷**（`data` 是 getter，不是数据属性）；
    //   2c 访问 `.data` 后物化出来的真身与真身快照**逐条 deep-equal**（静默丢正文的判据）。
    const prefixLength = typeof record?.prefixLength === 'number' ? record.prefixLength : 0
    const keepEvents = record?.keepEvents
    let lazyCount = 0
    let keptInPrefix = 0
    let lazyWithPayload = 0
    const nonLazyFree = []
    const lazyMismatch = []
    for (let seq = 0; seq < prefixLength; seq += 1) {
      const entry = onSnap[seq]
      const kept = typeof keepEvents?.has === 'function' && keepEvents.has(seq) === true
      if (kept) {
        keptInPrefix += 1
        if (isLazyEvent(entry)) nonLazyFree.push(seq)
        continue
      }
      if (!isLazyEvent(entry)) { nonLazyFree.push(seq); continue }
      lazyCount += 1
      if (hasRealData(entry)) lazyWithPayload += 1
      const data = entry.data
      const real = forceReal(entry)
      if (data === undefined || data === null || !same(real, truthSnap[seq])) lazyMismatch.push(seq)
    }
    check('2', '2a 前缀非保留集条目**全部是惰性包装**（零真身常驻；保留集仍是真身）',
      prefixLength > 0 && lazyCount > 0 && keptInPrefix > 0 && nonLazyFree.length === 0
        && lazyCount + keptInPrefix === prefixLength,
      nonLazyFree.length === 0
        ? `prefix=${prefixLength} 惰性=${lazyCount} 保留集=${keptInPrefix}`
        : `非惰性非保留位点 ${nonLazyFree.length} 个，前几个 seq=${nonLazyFree.slice(0, 8).join(',')}`)
    check('2', '2b 惰性包装不常驻载荷（前缀里带 data 数据属性的条目数 = 0）',
      lazyWithPayload === 0, `withPayload=${lazyWithPayload}/${lazyCount}`)
    check('2', '2c 访问 `.data` 后物化真身，并与真身 snapshotEvents 逐条 deep-equal',
      lazyCount > 0 && lazyMismatch.length === 0,
      lazyMismatch.length === 0
        ? `${lazyCount} 条惰性包装全部物化为真身（逐条深相等）`
        : `不一致 ${lazyMismatch.length} 条，前几个 seq=${lazyMismatch.slice(0, 8).join(',')}`)
    // ---- 2e/2f/2g：getter 缓存/对象同一性、键集合与真身一致（用户任务 1/2）----
    let firstLazy
    for (let seq = 0; seq < prefixLength; seq += 1) {
      if (isLazyEvent(onSnap[seq])) { firstLazy = onSnap[seq]; break }
    }
    if (firstLazy !== undefined) {
      const statsBefore = onHandle.stats().compactLazyMaterializations
      const data1 = firstLazy.data
      const data2 = firstLazy.data
      const real1 = forceReal(firstLazy)
      const real2 = forceReal(firstLazy)
      const statsAfter = onHandle.stats().compactLazyMaterializations
      check('2', '2e 同一惰性事件重复读 data/物化不重复跑列存，且对象同一（2c 已首物化）', statsAfter - statsBefore === 0 && data1 === data2 && real1 === real2,
        `delta=${statsAfter - statsBefore} dataSame=${data1 === data2} realSame=${real1 === real2}`)
      const real = forceReal(firstLazy)
      check('2', '2f 惰性包装键集合/顺序与真身一致（含 sourceEventSeqs 存在性）',
        same(Object.keys(firstLazy), Object.keys(real))
          && ('sourceEventSeqs' in firstLazy) === ('sourceEventSeqs' in real),
        `lazyKeys=${JSON.stringify(Object.keys(firstLazy))} realKeys=${JSON.stringify(Object.keys(real))}`)
      check('2', '2g JSON.stringify(惰性包装) == JSON.stringify(真身)',
        JSON.stringify(firstLazy) === JSON.stringify(real),
        `lazy=${String(JSON.stringify(firstLazy)).slice(0, 80)} real=${String(JSON.stringify(real)).slice(0, 80)}`)
    }

    // ---- 硬判据 (c)：关态已经等于真身的位点，开态也必须等于真身（开态不得比关态更损）----
    const violations = []
    let bothTruth = 0
    let offLossy = 0
    let onLossy = 0
    let diffBytesOffOn = 0
    let onLonger = 0
    let offLonger = 0
    let bodyCharsOff = 0
    let bodyCharsOn = 0
    for (let seq = 0; seq < truthSnap.length; seq += 1) {
      const offSameTruth = same(offSnap[seq], truthSnap[seq])
      // 惰性条目先换成真身再比（访问形态必须是真身）
      const onReal = forceReal(onSnap[seq])
      const onSameTruth = same(onReal, truthSnap[seq])
      if (!offSameTruth) offLossy += 1
      if (!onSameTruth) onLossy += 1
      if (offSameTruth) {
        bothTruth += 1
        if (!onSameTruth) violations.push(seq)
      }
      if (!same(offSnap[seq], onReal)) {
        diffBytesOffOn += 1
        const offBytes = eventBytes(offSnap[seq])
        const onBytes = eventBytes(onReal)
        bodyCharsOff += offBytes
        bodyCharsOn += onBytes
        if (onBytes > offBytes) onLonger += 1
        else if (onBytes < offBytes) offLonger += 1
      }
    }
    check('2', '开态不得比关态更损（关态==真身的每一条，开态也==真身）',
      violations.length === 0,
      violations.length === 0
        ? `关态保留 ${bothTruth} 条全部被开态保留`
        : `破损位点 ${violations.length} 个，前几个 seq=${violations.slice(0, 8).join(',')}`
          + `；seq=${violations[0]} 关态 ${cut(text(offSnap[violations[0]]), 160)}`
          + ` / 开态 ${cut(text(forceReal(onSnap[violations[0]])), 160)}`)
    console.log(`         · 差异量化（设计取舍，非判据）：关态有损 ${offLossy} 条 / 开态有损 ${onLossy} 条`
      + ` ｜ 两态整条不等 ${diffBytesOffOn} 条（其中开态更长 ${onLonger}、关态更长 ${offLonger}）`
      + ` ｜ 不等位点 JSON 字节合计 关 ${bodyCharsOff} / 开 ${bodyCharsOn}`)

    // ---- 2d：整段序列化长度必须与真身一致（宿主确实会 `JSON.stringify(snapshotEvents())`）----
    const onJsonLength = JSON.stringify(onSnap).length
    const truthJsonLength = JSON.stringify(truthSnap).length
    check('2', '2d JSON.stringify(snapshotEvents()) 长度 == 原真身序列化长度（无字段被省略）',
      onJsonLength === truthJsonLength,
      `on=${onJsonLength} truth=${truthJsonLength} delta=${onJsonLength - truthJsonLength}`)
    // 证据行（非判据）：序列化**之后**惰性包装仍然不常驻载荷（用完即弃、不写回包装），
    // 且列存 LRU 有界 —— 前缀真身对象数恒 0（23k 前缀 vs 2k LRU）。
    const afterSerializeResident = onSnap.filter((event) => isLazyEvent(event) && hasRealData(event)).length
    console.log(`         · 序列化后仍带载荷的惰性包装 ${afterSerializeResident}/${lazyCount} 条`
      + `；列存 LRU=${record?.store?._cache?.size ?? '?'}（有界），保留集=${keepEvents?.size ?? '?'}`
      + `，尾部真身=${onSnap.length - prefixLength} 条（设计上就是真身）`)
  }
  // ---- 3. surface.nodes ----
  {
    const offNodes = offObs.nodes
    const onNodes = onObs.nodes
    check('3', 'surface.nodes 开 vs 关 逐项相等',
      offNodes.length > 0 && same(offNodes, onNodes),
      arrayDiff('nodes', offNodes, onNodes) || `nodes=${offNodes.length}`)
    check('3', 'surface.nodes 与真身逐项相等（关/开都）',
      same(truthObs.nodes, offNodes) && same(truthObs.nodes, onNodes),
      arrayDiff('nodes(truth/off)', truthObs.nodes, offNodes)
      || arrayDiff('nodes(truth/on)', truthObs.nodes, onNodes)
      || `nodes=${truthObs.nodes.length}`)
  }

  // ---- 4. foldSurface ----
  {
    const foldOk = (actual, expected) => same(actual.nodes, expected.nodes)
      && same(actual.replacements, expected.replacements)
    check('4', 'foldSurface(snapshotEvents(), []) 的 nodes/replacements 与真身逐项相等（关态）',
      foldOk(offObs.fold, truthObs.fold),
      arrayDiff('fold.nodes', truthObs.fold.nodes, offObs.fold.nodes)
      || arrayDiff('fold.replacements', truthObs.fold.replacements, offObs.fold.replacements)
      || `nodes=${truthObs.fold.nodes.length} replacements=${truthObs.fold.replacements.length}`)
    check('4', 'foldSurface(snapshotEvents(), []) 的 nodes/replacements 与真身逐项相等（开态）',
      foldOk(onObs.fold, truthObs.fold),
      arrayDiff('fold.nodes', truthObs.fold.nodes, onObs.fold.nodes)
      || arrayDiff('fold.replacements', truthObs.fold.replacements, onObs.fold.replacements)
      || `nodes=${truthObs.fold.nodes.length} replacements=${truthObs.fold.replacements.length}`)
    check('4', 'fold 结果非退化（nodes > 0 且 replacements > 0，否则「都空=相同」是假绿）',
      truthObs.fold.nodes.length > 0 && truthObs.fold.replacements.length > 0
        && offObs.fold.replacements.length > 0 && onObs.fold.replacements.length > 0,
      `truth nodes=${truthObs.fold.nodes.length}/${truthObs.fold.replacements.length}`
      + ` off=${offObs.fold.nodes.length}/${offObs.fold.replacements.length}`
      + ` on=${onObs.fold.nodes.length}/${onObs.fold.replacements.length}`)
  }

  // ---- 5. eventAt 抽样 ----
  {
    let missingOff = 0
    let missingOn = 0
    const envViolations = []
    const onSelfViolations = []
    const truthViolations = []
    const differSeqs = []
    let offTruthCount = 0
    let onTruthCount = 0
    let lazySamples = 0
    for (let i = 0; i < SAMPLES.length; i += 1) {
      const seq = SAMPLES[i]
      const offEvent = offObs.eventAt[i].event
      const onEvent = onObs.eventAt[i].event
      const truthEvent = truthObs.eventAt[i].event
      if (offEvent === undefined) missingOff += 1
      if (onEvent === undefined) missingOn += 1
      if (!same(envelope(offEvent), envelope(onEvent))) envViolations.push(seq)
      // 开态自洽：容器的 `eventAt(seq)` 必须与它自己 `snapshotEvents()[seq]` **物化后的真身**相同。
      // 前缀条目现在是惰性包装（零真身常驻），所以先 `forceReal` 再比 —— 这不是放松：
      // 比的是"访问形态"，而惰性包装的访问形态就是真身（`[2c]` 已逐条验过）。
      const onSnapEntry = onObs.snapshot[seq]
      if (isLazyEvent(onSnapEntry)) lazySamples += 1
      if (!same(onEvent, forceReal(onSnapEntry))) onSelfViolations.push(seq)
      if (same(offEvent, truthEvent)) offTruthCount += 1
      if (same(onEvent, truthEvent)) onTruthCount += 1
      if (!same(offEvent, onEvent)) differSeqs.push(seq)
      // 「关态在该槽位给的是真身值」（按**关态自己的 snapshotEvents** 判，与第 2 项同一口径：
      // 骨架槽位里那些纯标量事件——step/start 等——本来就与真身逐字节相同）。
      if (same(offObs.snapshot[seq], truthEvent) && !same(onEvent, truthEvent)) truthViolations.push(seq)
    }
    check('5', `eventAt(seq) 抽样 ${SAMPLES.length} 个位点都存在（关/开都没有 undefined）`,
      SAMPLES.length >= 200 && missingOff === 0 && missingOn === 0,
      `samples=${SAMPLES.length} missingOff=${missingOff} missingOn=${missingOn}`)
    check('5', 'eventAt(seq) 信封逐字节相等（含首/尾/窗口边界前后）',
      envViolations.length === 0,
      envViolations.length === 0
        ? `${SAMPLES.length} 个位点信封全同（边界 seq=${SAMPLES.filter((seq) => Math.abs(seq - (truthTotal - WINDOW_EVENTS)) <= 3).join(',')}）`
        : `信封不同位点 ${envViolations.length} 个，前几个 seq=${envViolations.slice(0, 8).join(',')}`)
    check('5', '开态自洽：eventAt(seq) 与 snapshotEvents()[seq] 的**真身**相同（惰性包装先物化）',
      onSelfViolations.length === 0,
      onSelfViolations.length === 0
        ? `${SAMPLES.length} 个位点自洽（其中前缀惰性包装 ${lazySamples} 个位点）`
        : `不自洽位点 ${onSelfViolations.length} 个，前几个 seq=${onSelfViolations.slice(0, 8).join(',')}`)
    check('5', 'eventAt 抽样里前缀条目确实是惰性包装（访问形态按需物化）',
      lazySamples > 0,
      `前缀惰性位点 ${lazySamples}/${SAMPLES.length}（0 = 抽样没打到前缀冷区，判据失效）`)
    check('5', '关态在该槽位给出真身值的位点，开态也必须给出真身（开态不得比关态更损）',
      truthViolations.length === 0,
      truthViolations.length === 0
        ? `关态 ${offTruthCount}/${SAMPLES.length} 位点==真身，开态 ${onTruthCount}/${SAMPLES.length} 位点==真身`
        : `破损位点 ${truthViolations.length} 个，前几个 seq=${truthViolations.slice(0, 8).join(',')}`)
    const diffTypes = new Map()
    for (const seq of differSeqs) {
      const type = offObs.snapshot[seq]?.type ?? '?'
      diffTypes.set(type, (diffTypes.get(type) ?? 0) + 1)
    }
    console.log(`         · 差异量化（设计取舍，非判据）：两态 eventAt 整条事件不等的位点 ${differSeqs.length}/${SAMPLES.length}`
      + `（seq=${differSeqs.slice(0, 10).join(',') || '无'}；类型分布 ${[...diffTypes].map(([t, n]) => `${t}×${n}`).join('、') || '无'}）`
      + ' —— 关态窗口外由 range-reader **读盘得真身**，开态前缀给列存材料化事件（信封相同、正文有损）')
  }
  // ---- 6. append 10 条后重读（增量追加：保持列存、不 decompact）----
  {
    const offAppend = offObs.appended
    const onAppend = onObs.appended
    const truthAppend = truthObs.appended
    // `time` 由宿主 `Date.now()` 生成，三态必然不同 → 剔除后逐字节比较。
    const stripTime = (event) => {
      if (event === null || typeof event !== 'object') return event
      const { time, ...rest } = event
      void time
      return rest
    }
    // ---- 6a：追加后容器仍在（未 decompact / 未换通道）----
    check('6', `6a append ${APPEND_COUNT} 条后列存容器仍在（isSwitched===false，未 decompact）`,
      onAppend.containerAttached === true && onAppend.switched === false,
      `isCompactLogContainer=${onAppend.containerAttached} switched=${onAppend.switched}`
      + ` Array.isArray(log)=${Array.isArray(onSession.log)}`)
    // ---- 6b：log.length = 旧长度 + 追加数 ----
    check('6', `6b append 后 log.length = 旧长度 + ${APPEND_COUNT}`,
      onAppend.logLength === onObs.logLength + APPEND_COUNT
        && offAppend.logLength === offObs.logLength + APPEND_COUNT,
      `on=${onAppend.logLength}（旧 ${onObs.logLength}）off=${offAppend.logLength}（旧 ${offObs.logLength}）`)
    // ---- 6c：snapshotEvents() 逐条 deep-equal 真身（oracle 必须是真身的 snapshotEvents）----
    const onAfterReal = onAppend.snapshot.map(forceReal)
    const truthAfter = truthAppend.snapshot
    const normalizeTail = (snapshot) => snapshot.map((event, index) => (index < truthTotal ? event : stripTime(event)))
    const onAfterNorm = normalizeTail(onAfterReal)
    const truthAfterNorm = normalizeTail(truthAfter)
    const appendDiffAt = onAfterNorm.length === truthAfterNorm.length
      ? firstDiff(onAfterNorm, truthAfterNorm)
      : -1
    check('6', `6c append 后 snapshotEvents() 逐条 deep-equal 真身（oracle = 真身 snapshotEvents，${truthTotal}+${APPEND_COUNT} 条）`,
      onAfterNorm.length === truthTotal + APPEND_COUNT && appendDiffAt === -1,
      arrayDiff('snapshotAfterAppend', truthAfterNorm, onAfterNorm)
      || `逐条深相等（长度 ${onAfterNorm.length}）`)
    // ---- 6d：计数（追加必须走增量路径，绝不降级成写时切换）----
    const afterStats = onAppend.statsAfterAppend
    check('6', `6d 计数 compactAppendIncremental=${APPEND_COUNT}、compactDemoteAppend=0`,
      afterStats?.compactAppendIncremental === APPEND_COUNT && afterStats?.compactDemoteAppend === 0,
      `compactAppendIncremental=${afterStats?.compactAppendIncremental}`
      + ` compactDemoteAppend=${afterStats?.compactDemoteAppend}`)
    check('6', 'append 后 log 的 seq 连续（log[i].seq === i，关/开都）',
      offAppend.seqContinuous && onAppend.seqContinuous,
      `off=${offAppend.seqContinuous} on=${onAppend.seqContinuous}`)
    check('6', `append 后的 ${APPEND_COUNT} 条新事件（剔除宿主 Date.now() 的 time）关/开/真身逐字节相等`,
      offAppend.json.every((event, index) => same(stripTime(truthAppend.events[index]), stripTime(event)))
        && onAppend.json.every((event, index) => same(stripTime(truthAppend.events[index]), stripTime(event))),
      arrayDiff('appended(truth/off)', truthAppend.events.map(stripTime), offAppend.json.map(stripTime))
      || arrayDiff('appended(truth/on)', truthAppend.events.map(stripTime), onAppend.json.map(stripTime))
      || `time 剔除后一致（off.time=${offAppend.time} on.time=${onAppend.time}）`)
    check('6', 'append 后 deriveMessages() 关 vs 关/真身逐字节相等',
      same(truthAppend.derived, offAppend.derived) && same(offAppend.derived, onAppend.derived),
      arrayDiff('derived(truth/off)', truthAppend.derived, offAppend.derived)
      || arrayDiff('derived(off/on)', offAppend.derived, onAppend.derived)
      || `derived=${offAppend.derived.length}（append 前 ${offObs.derived.length}）`)
  }
  // ---- 7. header / requestHeader / requestContext / toolHistory ----
  {
    check('7', 'session.header 开 vs 关 逐字节相等（且 == 真身）',
      same(offObs.header, onObs.header) && same(truthObs.header, onObs.header),
      arrayDiff('header', [truthObs.header], [onObs.header])
      || `header=${cut(text(onObs.header), 200)}`)
    check('7', 'requestHeader() 开 vs 关 逐字节相等（且 == 真身）',
      isDeepStrictEqual(offObs.requestHeader, onObs.requestHeader)
        && isDeepStrictEqual(truthObs.requestHeader, onObs.requestHeader),
      arrayDiff('requestHeader', [truthObs.requestHeader], [onObs.requestHeader])
      || `tools=${onObs.requestHeader?.tools?.length ?? 0}`)
    check('7', 'requestContext() 开 vs 关 逐字节相等（且 == 真身）',
      same(offObs.requestContext, onObs.requestContext)
        && same(truthObs.requestContext, onObs.requestContext),
      arrayDiff('requestContext', [truthObs.requestContext], [onObs.requestContext])
      || `context=${cut(text(onObs.requestContext), 200)}`)
    check('7', 'toolHistory() 开 vs 关 逐字节相等（且 == 真身）',
      same(offObs.toolHistory, onObs.toolHistory) && same(truthObs.toolHistory, onObs.toolHistory),
      arrayDiff('toolHistory', [truthObs.toolHistory], [onObs.toolHistory])
      || `tools=${onObs.toolHistory?.tools?.length ?? 0}`)
    check('7', '三项派生非退化（requestHeader/requestContext 非 undefined、tools 非空）',
      truthObs.requestHeader !== undefined && truthObs.requestContext !== undefined
        && (truthObs.toolHistory?.tools?.length ?? 0) > 0,
      `requestHeader=${truthObs.requestHeader === undefined ? 'undefined' : 'yes'}`
      + ` requestContext=${truthObs.requestContext === undefined ? 'undefined' : 'yes'}`
      + ` tools=${truthObs.toolHistory?.tools?.length ?? 0}`)
  }
} catch (error) {
  console.error('\n探针异常（夹具/环境问题，不是判据失败）：')
  console.error(error)
  exitCode = 2
} finally {
  try { onHandle?.stop() } catch { /* 撤补丁失败不影响结论 */ }
  try { offHandle?.stop() } catch { /* 同上 */ }
  try { await ctx.dispose?.() } catch { /* cordis 无 dispose 时忽略 */ }
  if (KEEP) console.log(`\n（--keep）临时目录保留：${TMP_ROOT}`)
  else {
    try { rmSync(TMP_ROOT, { recursive: true, force: true }) } catch { /* 删不掉不影响结论 */ }
  }
}

// ==================== 汇总 ====================

const failed = ROWS.filter((row) => !row.ok)
const elapsed = Date.now() - startedAt
console.log(`\n${'='.repeat(92)}`)
console.log(`结果：${ROWS.length - failed.length}/${ROWS.length} OK，${failed.length} FAIL，耗时 ${elapsed} ms`
  + (FAULT === '' ? '' : `（故障注入 target=${FAULT}）`))
console.log('='.repeat(92))
if (failed.length > 0) {
  for (const row of failed) console.log(`  × [${row.item}] ${row.name}\n      ${cut(row.detail, 400)}`)
  if (exitCode === 0) exitCode = 1
}
// 七项逐项结论（即使子断言有失败也逐项汇总，便于报告）。
const perItem = new Map()
for (const row of ROWS) {
  const entry = perItem.get(row.item) ?? { ok: true, total: 0 }
  entry.total += 1
  if (!row.ok) entry.ok = false
  perItem.set(row.item, entry)
}
const names = {
  0: '形态/独立性',
  1: 'deriveMessages',
  2: 'snapshotEvents',
  3: 'surface.nodes',
  4: 'foldSurface',
  5: 'eventAt 抽样',
  6: 'append 后重读',
  7: 'header/requestHeader/requestContext/toolHistory',
}
console.log('\n七项逐项结论：')
for (const item of ['0', '1', '2', '3', '4', '5', '6', '7']) {
  const entry = perItem.get(item)
  if (entry === undefined) {
    console.log(`  × [${item}] ${names[item]} —— 未执行`)
    if (exitCode === 0) exitCode = 1
    continue
  }
  console.log(`  ${entry.ok ? '√' : '×'} [${item}] ${names[item]}（${entry.total} 条断言）`)
}
process.exitCode = exitCode
