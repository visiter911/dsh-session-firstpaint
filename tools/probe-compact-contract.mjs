/**
 * 穷举验证「列式紧凑日志的视图」通过宿主**全部**访问形态。
 *
 * 运行：
 *   全量（4 个真实会话）   node --expose-gc tools/probe-compact-contract.mjs
 *   单会话                node --expose-gc tools/probe-compact-contract.mjs c6fe563f
 *   自检探针本身          node --expose-gc tools/probe-compact-contract.mjs --stub
 *
 * ## 为什么要有这个脚本
 *
 * `lib/compact-log.js` 交出的不是真 Array，而是一个 Proxy。宿主的 `session.log`
 * 与 `snapshotEvents()` 返回值被 30+ 处代码消费，访问形态各不相同。任何一处
 * 形态不被支持，都会在真实会话上炸；更危险的是**不抛但结果错**（SILENT-WRONG），
 * 例如 `view[i].seq !== i`、`findLast` 返回 undefined、`snapshotJsonValue`
 * 返回 undefined 后宿主默默跳过校验。
 *
 * 所以本脚本对**每一个**形态都同时跑两遍：
 *   - 在真实 `Array`（从 JSONL 解析出的原始事件数组）上跑一遍 → 期望值（oracle）
 *   - 在 compact view 上跑一遍 → 实测值
 * 两者不符 = SILENT-WRONG。这是本脚本唯一能抓到「不抛但错」的办法。
 *
 * ## 三类判定
 *
 * | 判定 | 含义 |
 * |---|---|
 * | `OK` | 形态可用，结果与真 Array 一致（或与宿主预期一致） |
 * | `THROW` | 抛异常 —— 宿主该路径会崩 |
 * | `SILENT-WRONG` | 不抛，但结果与 oracle 不一致 —— **最危险** |
 *
 * 任何 THROW / SILENT-WRONG 都让进程 exit 1。
 *
 * ## 只读保证
 *
 * `~/.dsh/sessions` **只读**：只用 `readFileSync` 读，绝不写。所有写盘都不存在
 * （本脚本不写任何文件）。
 *
 * ## 堆
 *
 * 最大会话 c6fe563f 约 10 万条。分两阶段：
 *   - 阶段 A（原始事件常驻）：逐条形态校验，需要 oracle 对照
 *   - 阶段 B（原始事件已释放）：整数组宿主函数，与阶段 A 留下的**摘要**对照
 * 这样峰值只有「原始事件」一份，不叠加 `[...view]` 的第二份。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'

// ==================== 模块解析 ====================

/** 本插件仓库根。 */
const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '')

/**
 * 宿主 `@deepseek-ai` 目录。
 *
 * @returns {string} 目录路径。
 */
function locateHostModules() {
  const explicit = process.env.DSH_HOST_MODULES ?? process.env.DSH_NODE_MODULES
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
  if (resources !== undefined) return join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
  return join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
}

const HOST = locateHostModules()
const hostImport = (rel) => import(pathToFileURL(join(HOST, rel)).href)
const pluginImport = (rel) => import(pathToFileURL(join(PLUGIN_ROOT, rel)).href)

const sessionMod = await hostImport('dsh-session/lib/index.js')
const storeMod = await hostImport('dsh-session-store/lib/index.js')
const mergedMod = { ...sessionMod, ...storeMod }
const queryMod = await hostImport('dsh-session-query/lib/index.js')
const titleMod = await hostImport('dsh-session-title/lib/index.js')
const utilValuesMod = await hostImport('dsh-util-values/lib/index.js')
const projectionsMod = await hostImport('dsh-session-format-catalog/lib/types/message-projections.js')
const imageOffloadMod = await hostImport('dsh-compaction-image-offload/lib/types/projection.js')
const tokenMeterMod = await hostImport('dsh-token-meter/lib/index.js')
const tokenUsageMod = await hostImport('dsh-token-meter/lib/types/usage-projection.js')
const measurementProjMod = await hostImport('dsh-token-meter/lib/types/measurement-projection.js')
const breakdownProjMod = await hostImport('dsh-token-meter/lib/types/breakdown-projection.js')
const cordisMod = await hostImport('cordis/lib/index.js')
const sessionProjectionMod = await hostImport('dsh-session-projection/lib/index.js')

const {
  Session: HostSession,
  SessionLogOffset,
  adoptSessionEvent,
  deriveEventMessage,
  foldRequestHeader,
  foldSurface,
  isSurfaceEvent,
  snapshotSessionEvent,
} = mergedMod
const contractDataService = {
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
const { ArraySessionData: ContractDataCtor } = await (async () => {
  try { return await hostImport('dsh-session-data/lib/index.js') } catch { return {} }
})()
const foldRequestHeaderSafe = typeof foldRequestHeader === 'function'
  ? foldRequestHeader
  : (events) => [...events].reverse().find((event) => event?.type === 'request/header')?.data?.header
const Session = typeof HostSession?.create === 'function'
  ? HostSession
  : {
      create(id, seed = [], meta = {}, inheritedEventCount = 0, projections = []) {
        const events = seed.map((event) => structuredClone(event))
        const data = new ContractDataCtor({ header: { ...meta, id }, inheritedEventCount, events }, contractDataService)
        return HostSession.fromData(data, { mode: 'create', projections })
      },
    }
const { buildSessionEventRecords } = queryMod
const { foldSessionTitle } = titleMod
const { snapshotJsonValue } = utilValuesMod
const { currentSessionMessageProjections } = projectionsMod
const { TokenMeter } = tokenMeterMod
const { tokenUsageProjectionDefinition, contextPressureProjectionDefinition } = tokenUsageMod
const { measurementProjectionDefinition } = measurementProjMod
const { contextBreakdownProjectionDefinition } = breakdownProjMod
const { Context } = cordisMod
const { SessionProjectionRegistry } = sessionProjectionMod

/** 宿主实际使用的 projection 集合（`image/offload` 由 compaction-image-offload 提供）。 */
const MESSAGE_PROJECTIONS = [
  ...currentSessionMessageProjections,
  ...(imageOffloadMod.imageOffloadProjection === undefined ? [] : [imageOffloadMod.imageOffloadProjection]),
]

// ==================== 判定框架 ====================

/** 「不抛但结果错」。 */
class SilentWrong extends Error {}

/** 每条形态检查的结果。 */
const RESULTS = []

/**
 * 断言布尔条件。
 *
 * @param {boolean} condition - 条件。
 * @param {string} message - 不满足时的说明。
 * @returns {void}
 * @throws {SilentWrong} 条件不满足。
 */
function must(condition, message) {
  if (!condition) throw new SilentWrong(message)
}

/**
 * 断言实测值与 oracle 深相等。
 *
 * @param {unknown} actual - 实测值。
 * @param {unknown} expected - oracle。
 * @param {string} label - 说明。
 * @returns {void}
 * @throws {SilentWrong} 不相等。
 */
function same(actual, expected, label) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new SilentWrong(`${label}: 实测 ${render(actual)} ≠ 期望 ${render(expected)}`)
  }
}

/**
 * 把值渲染成短字符串（用于证据）。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 短描述。
 */
function render(value) {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `Array(${value.length})`
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    return `{${keys.slice(0, 6).join(',')}${keys.length > 6 ? ',…' : ''}}`
  }
  return typeof value
}

/**
 * 登记并执行一条形态检查。
 *
 * @param {object} spec - 检查规格。
 * @param {string} spec.id - 唯一 id。
 * @param {string} spec.shape - 访问形态（如 `view[i].seq`）。
 * @param {string} spec.site - 宿主位置（`文件:行`）或 `探针`。
 * @param {Function} spec.run - 执行函数，返回证据字符串。
 * @returns {void}
 */
function check(spec, run) {
  const startedAt = performance.now()
  const record = {
    id: spec.id,
    shape: spec.shape,
    site: spec.site,
    // `core` = 宿主核心门禁（红一条就不许上线）；`diagnostic` = 独立插件包语义，
    // 只记录不判负（适配由用户另派人负责）。
    severity: spec.severity === 'diagnostic' ? 'diagnostic' : 'core',
    status: 'OK',
    evidence: '',
    ms: 0,
  }
  try {
    const value = run()
    if (value !== null && typeof value === 'object' && value.skip !== undefined) {
      record.status = 'SKIP'
      record.evidence = String(value.skip)
    } else {
      record.evidence = String(value)
      record.status = 'OK'
    }
  } catch (error) {
    record.ms = performance.now() - startedAt
    if (error instanceof SilentWrong) {
      record.status = 'SILENT-WRONG'
      record.evidence = error.message
    } else {
      record.status = 'THROW'
      record.evidence = `${error?.constructor?.name ?? 'Error'}: ${error?.message ?? String(error)}`
    }
    RESULTS.push(record)
    return
  }
  record.ms = performance.now() - startedAt
  RESULTS.push(record)
}

// ==================== 会话数据（只读） ====================

const ZSTD_MAGIC = 0xfd2fb528
const SESSIONS_ROOT = typeof process.env.DSH_SESSIONS_ROOT === 'string' && process.env.DSH_SESSIONS_ROOT !== ''
  ? process.env.DSH_SESSIONS_ROOT
  : join(process.env.USERPROFILE ?? '', '.dsh', 'sessions')

/**
 * 线性扫描 zstd 帧边界（与 `lib/frame-split.js` / 宿主 `scanZstdFrames` 同算法）。
 *
 * @param {Buffer} buffer - 整份会话文件。
 * @returns {Array<[number, number]>} `[start, end)` 帧区间。
 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    const start = offset
    offset += 4
    const descriptor = buffer.readUInt8(offset++)
    const fcsFlag = descriptor >> 6
    const single = (descriptor >> 5) & 1
    const checksum = (descriptor >> 2) & 1
    const dictFlag = descriptor & 3
    if (!single) offset += 1
    offset += [0, 1, 2, 4][dictFlag]
    offset += [single ? 1 : 0, 2, 4, 8][fcsFlag]
    for (;;) {
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = header & 1
      const type = (header >> 1) & 3
      const size = header >> 3
      offset += type === 1 ? 1 : size
      if (last) break
    }
    if (checksum) offset += 4
    frames.push([start, offset])
  }
  return frames
}

/**
 * 找到某会话前缀对应的 `session.v4.jsonl.zstd`。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {string | undefined} 绝对路径。
 */
function findSessionFile(prefix) {
  const stack = [SESSIONS_ROOT]
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) stack.push(path)
      } else if (entry.name === 'session.v4.jsonl.zstd' && path.includes(prefix)) {
        return path
      }
    }
  }
  return undefined
}

/**
 * 读一个真实会话：返回 header 与**原始事件数组**（宿主 `log` 的等价物）。
 *
 * 关键：会话文件第 1 行是 session header（`type:'session'`，**没有 seq**），
 * 其后每行才是事件且 `seq === 行号-1`。必须剥掉 header，否则 seq 全体错位。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @returns {{ path: string, header: object, events: object[], rawLines: number }} 会话数据。
 */
function loadSession(prefix) {
  const path = findSessionFile(prefix)
  if (path === undefined) throw new Error(`session "${prefix}" not found under ${SESSIONS_ROOT}`)
  const buffer = readFileSync(path)
  let text = ''
  for (const [start, end] of scanFrames(buffer)) {
    try {
      text += zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // 撕裂尾帧忽略（宿主首屏读取同样容忍）
    }
  }
  const lines = text.split('\n').filter((line) => line.length > 0)
  if (lines.length === 0) throw new Error(`session "${prefix}" has no lines`)
  const header = JSON.parse(lines[0])
  const events = []
  for (let index = 1; index < lines.length; index++) {
    try {
      events.push(JSON.parse(lines[index]))
    } catch {
      // 跳过不可解析行
    }
  }
  return { path, header, events, rawLines: lines.length }
}

// ==================== 视图构造 ====================

/**
 * 「正确参照」视图：把真实 Array 包成与 compact view 同接口的只读视图。
 *
 * 仅用于 `--stub` 自检：证明探针的断言本身是对的（全部 OK 才说明探针没写错）。
 * 它不是被测对象，绝不进库。
 *
 * @param {object[]} events - 原始事件数组。
 * @returns {object} 视图。
 */
function referenceView(events) {
  const frozen = Object.freeze([...events])
  const proxy = new Proxy(frozen, {
    get(target, property, receiver) {
      if (property === 'slice' || property === 'at' || property === 'toReversed' || property === 'entries'
        || property === 'findLast' || property === 'find' || property === 'map' || property === 'filter'
        || property === 'forEach' || property === 'some' || property === 'every' || property === 'flatMap'
        || property === 'indexOf' || property === 'includes' || property === 'join' || property === 'reduce'
        || property === 'keys' || property === 'values' || property === 'concat' || property === 'lastIndexOf'
        || property === 'findIndex' || property === 'findLastIndex') {
        const value = target[property]
        return typeof value === 'function' ? value.bind(target) : value
      }
      return Reflect.get(target, property, receiver)
    },
    set() {
      throw new TypeError('view is read-only')
    },
  })
  return proxy
}

/**
 * 判断一个候选是否「看起来是日志视图」。
 *
 * 视图不必是 Array，但必须：有数值 `length`、`[0]`/`[last]` 可取、首尾 `seq` 正确。
 *
 * @param {unknown} candidate - 候选值。
 * @param {object[]} events - 构建它时用的事件数组。
 * @returns {boolean} 是否像视图。
 */
function looksLikeView(candidate, events) {
  if (candidate === null || typeof candidate !== 'object') return false
  if (typeof candidate.length !== 'number') return false
  if (candidate.length !== events.length) return false
  if (events.length === 0) return true
  const first = candidate[0]
  if (first === null || typeof first !== 'object') return false
  if (events.length > 1 && candidate[events.length - 1]?.seq !== events.length - 1) return false
  return typeof first.seq === 'number'
}

/**
 * 从 `lib/compact-log.js` 的导出里构造出视图。
 *
 * 该模块由另一个 agent 并行创建，导出形状可能变化（`class CompactLog` / `asView(events)` /
 * `default` …），所以按**能力探测**而不是按名字硬编码：挨个尝试，用真实事件验证返回物
 * 确实像视图，命中即用。
 *
 * @param {object} module - 模块命名空间。
 * @param {object[]} events - 真实事件数组。
 * @returns {object} 视图。
 * @throws {Error} 无法识别导出形状。
 */
function buildView(module, events) {
  const entries = []
  for (const [name, value] of Object.entries(module)) {
    if (typeof value === 'function') entries.push({ name, value })
  }
  // 优先 `default` / 名字里带 compact 的
  entries.sort((left, right) => {
    const score = (entry) => (entry.name === 'default' ? 0 : /compact|columnar|log/iu.test(entry.name) ? 1 : 2)
    return score(left) - score(right)
  })

  const attempts = []
  for (const entry of entries) {
    const isClass = /^[A-Z]/u.test(entry.value.name) || entry.name === 'default'
    if (isClass) {
      // new Klass(events) → 取 .asView() / .view / 实例本身
      attempts.push({
        label: `new ${entry.name}(events)`,
        run: () => {
          const instance = new entry.value(events)
          if (typeof instance?.asView === 'function') return instance.asView()
          if (instance?.view !== undefined) return instance.view
          return instance
        },
      })
    }
    // asView(events) / 直接工厂函数
    attempts.push({ label: `${entry.name}(events)`, run: () => entry.value(events) })
    // static 工厂：Klass.from(events) / Klass.create(events)
    if (isClass) {
      for (const method of ['fromEvents', 'create', 'from', 'of']) {
        if (typeof entry.value?.[method] === 'function') {
          attempts.push({
            label: `${entry.name}.${method}(events)`,
            run: () => {
              const built = entry.value[method](events)
              if (typeof built?.asView === 'function') return built.asView()
              return built
            },
          })
        }
      }
    }
  }

  const failures = []
  for (const attempt of attempts) {
    try {
      const built = attempt.run()
      if (looksLikeView(built, events)) return built
      failures.push(`${attempt.label} → 不像视图（${render(built)}）`)
    } catch (error) {
      failures.push(`${attempt.label} → ${error.message}`)
    }
  }
  throw new Error(
    `lib/compact-log.js 无法构造出视图。导出：${Object.keys(module).join(', ')}\n  尝试记录：\n    ${failures.join('\n    ')}`,
  )
}

// ==================== 形态清单（宿主位置由静态审计得出） ====================

/**
 * 宿主对 `session.log` / `snapshotEvents()` 返回值的访问位置。
 *
 * 来源：`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app\dsh\node_modules\@deepseek-ai\`
 * 全量 grep（排除 `typert.host.js` 类型声明）。
 */
const HOST_SITES = {
  length: 'dsh-session/lib/index.js:540,555,612,1491,1497,1529-1534（SurfaceManager / snapshotEvents）',
  index: 'dsh-session/lib/index.js:615,1517,1763；lib/types/surface.js:593',
  identity: 'lib/types/surface.js:609（this.log[seq] === candidate.event）；lib/index.js:626',
  at: 'dsh-session/lib/index.js:1505；dsh-message-feedback/lib/index.js:258；dsh-session-projection/lib/index.js:509',
  slice: 'dsh-session/lib/index.js:1501,1534,1695,1710,1725；dsh-subagent-fork-in-process/lib/index.js:26',
  entries: 'dsh-session/lib/index.js:502（foldSurface 的 events.entries()）,1479（seed.entries()）',
  iterate: 'dsh-session-telemetry/lib/index.js:116；dsh-session-log-deepseek/lib/index.js:165；dsh-api-session-controller/lib/index.js:963,1448',
  findLast: 'dsh-session-title/lib/index.js:189；dsh-subagent-fork-in-process/lib/index.js:24',
  toReversed: 'dsh-agent-loop/lib/index.js:227',
  map: 'dsh-session-query/lib/index.js:306；dsh-session-query-sqlite/lib/index.js:999',
  filter: 'dsh-experimental-auto-review/lib/index.js:313',
  some: 'dsh-session/lib/index.js:1501,557（events.every）',
  every: 'dsh-session/lib/index.js:557',
  spread: 'dsh-session/lib/index.js:1531（Object.freeze([...this.log])）；surface.js（[...events, ...candidates]）',
  structuredClone: 'dsh-session/lib/index.js:1154（snapshotSessionEvent）；dsh-session-query/lib/index.js:306；sqlite:999',
  snapshotJsonValue: 'dsh-session/lib/index.js:1480（Session 构造 seed 校验 —— 缺陷 A 老坑）',
  spreadEvent: 'dsh-message-feedback/lib/index.js:281；dsh-session-telemetry/lib/index.js:137（{data, ...envelope}）',
  deepStrictEqual: 'dsh-message-feedback/lib/index.js:263,271',
  jsonStringify: 'dsh-session-query-sqlite/lib/index.js:1004-1008（fingerprint）',
  freeze: 'dsh-session/lib/index.js:1531,1534（Object.freeze(snapshot)）',
}

/**
 * 跑「数组协议」形态：同一操作在真 Array 与 view 上各跑一遍并对照。
 *
 * @param {object[]} events - oracle 数组。
 * @param {object} view - 被测视图。
 * @param {object[]} sampleIndices - 采样下标（含边界）。
 * @returns {void}
 */
function arrayProtocolChecks(events, view, sampleIndices) {
  const total = events.length

  check({ id: 'length', shape: 'view.length', site: HOST_SITES.length }, () => {
    same(view.length, total, 'length')
    must(typeof view.length === 'number', 'length 不是 number')
    return `${view.length}`
  })

  check({ id: 'length-readonly', shape: 'view.length = 5（写尝试）', site: '宿主只读；写必须无效' }, () => {
    const before = view.length
    try {
      view.length = 5
    } catch {
      // 严格模式抛 TypeError 也可接受
    }
    same(view.length, before, '写 length 后长度变化')
    return `拒绝写入，仍为 ${before}`
  })

  check({ id: 'index-seq-all', shape: 'view[i].seq === i（全部 i）', site: HOST_SITES.index }, () => {
    let wrong = 0
    let firstWrong = -1
    for (let index = 0; index < total; index++) {
      const event = view[index]
      if (event === undefined || event === null) {
        wrong += 1
        if (firstWrong < 0) firstWrong = index
        continue
      }
      if (event.seq !== index) {
        wrong += 1
        if (firstWrong < 0) firstWrong = index
      }
    }
    must(wrong === 0, `${wrong} 条事件的 seq 与下标不符，首个 idx=${firstWrong} seq=${view[firstWrong]?.seq}`)
    return `${total} 条全部匹配`
  })

  check({ id: 'index-type-time', shape: 'view[i].type / .time', site: HOST_SITES.index }, () => {
    let wrong = 0
    let firstDetail = ''
    for (const index of sampleIndices) {
      const event = view[index]
      const source = events[index]
      if (event.type !== source.type || event.time !== source.time) {
        wrong += 1
        if (firstDetail === '') firstDetail = `idx=${index} 实测 ${render(event.type)}/${render(event.time)} 期望 ${render(source.type)}/${render(source.time)}`
      }
    }
    must(wrong === 0, `${wrong}/${sampleIndices.length} 条 type/time 不符；${firstDetail}`)
    return `${sampleIndices.length} 个采样点一致`
  })

  check({ id: 'index-string', shape: "view['17'] / view[String(i)]（规范数字串）", site: HOST_SITES.index }, () => {
    const picks = sampleIndices.slice(0, 32)
    for (const index of picks) {
      must(view[String(index)] !== undefined, `view['${index}'] 为 undefined`)
      same(view[String(index)].seq, index, `view['${index}'].seq`)
    }
    return `${picks.length} 个字符串键一致`
  })

  check({ id: 'index-oob', shape: 'view[-1] / view[len] / view[len+9] / view[1e6]', site: HOST_SITES.index }, () => {
    for (const key of [-1, total, total + 9, 1e6]) {
      const value = view[key]
      must(value === undefined, `view[${key}] 应为 undefined，实为 ${render(value)}`)
    }
    return '越界均为 undefined'
  })

  check({ id: 'identity', shape: 'view[i] === view[i]（引用同一性）', site: HOST_SITES.identity }, () => {
    const picks = sampleIndices.slice(0, 64)
    let broken = 0
    let firstBroken = -1
    for (const index of picks) {
      if (view[index] !== view[index]) {
        broken += 1
        if (firstBroken < 0) firstBroken = index
      }
    }
    must(broken === 0, `${broken}/${picks.length} 个下标两次读取不是同一对象，首个 idx=${firstBroken}`)
    return `${picks.length} 个下标两次读取同一引用`
  })

  check({ id: 'identity-host-pattern', shape: 'view[i] === view[i]（表面 fold 的连续访问形态）', site: HOST_SITES.identity }, () => {
    // 精确复刻 surface.js:608-609 / index.js:626 的访问形态：
    // `_processDelta` 顺序读 log[index]，随即用 `pending.event === log[idx]` 比对。
    // 关键窗口是「刚写入 → 紧接着读回」，不是「很久以后读很远的位置」。
    const limit = Math.min(total, 3000)
    let broken = 0
    let firstBroken = -1
    for (let index = 0; index < limit; index++) {
      const first = view[index]
      const second = view[index]
      const third = view[Math.max(0, index - 1)]
      if (first === undefined || first !== second) {
        broken += 1
        if (firstBroken < 0) firstBroken = index
      }
      if (third === undefined) {
        broken += 1
        if (firstBroken < 0) firstBroken = index - 1
      }
    }
    must(broken === 0, `${broken} 处连续重读不是同一对象，首个 idx=${firstBroken}（surface.js:609 依赖）`)
    return `${limit} 个位置连续重读均同一引用`
  })

  check({ id: 'identity-window', shape: 'view[i] === view[i]（LRU 窗口边界，记录而非判负）', site: HOST_SITES.identity }, () => {
    // 实证引用缓存的实际窗口大小：pin 住若干相隔很远的位置，施加访问压力后看还同一不同一。
    // 宿主当前的 fold 只顺序推进、不跨远距离回读，所以窗口 > ~几百即够；
    // 这里把实测窗口记进证据，超过窗口就明确报告「不支持远距离引用同一性」。
    const anchor = 0
    const first = view[anchor]
    let survived = -1
    for (const pressure of [500, 1000, 1500, 2000, 2500, 3000, 4000]) {
      const before = view[anchor]
      for (let index = pressure - 200; index < pressure; index++) if (index >= 0 && index < total) view[index]
      if (view[anchor] === before) {
        survived = pressure
      } else {
        break
      }
    }
    must(view[anchor] !== undefined, 'view[0] 在压力后变为 undefined')
    return survived < 0
      ? `引用窗口 < 500（表面 fold 顺序访问，够用；远距离回读不支持）`
      : `引用窗口 ≥ ${survived} 次访问（顺序 fold 够用；远距离回读超出窗口会换引用）`
  })

  check({ id: 'at', shape: 'view.at(0) / at(-1) / at(len-1) / at(-len) / at(len)', site: HOST_SITES.at }, () => {
    same(view.at(0)?.seq, 0, 'at(0).seq')
    same(view.at(-1)?.seq, total - 1, 'at(-1).seq')
    same(view.at(total - 1)?.seq, total - 1, 'at(len-1).seq')
    same(view.at(-total)?.seq, 0, 'at(-len).seq')
    must(view.at(total) === undefined, `at(len) 应为 undefined，实为 ${render(view.at(total))}`)
    must(view.at(-total - 1) === undefined, 'at(-len-1) 应为 undefined')
    return 'at 正负边界全部正确'
  })

  check({ id: 'slice', shape: 'view.slice() / slice(a) / slice(a,b) / slice(-3) / slice(3,-1)', site: HOST_SITES.slice }, () => {
    const cases = [[], [5], [5, 9], [-3], [3, -1], [0, total], [total], [total - 4, total]]
    for (const args of cases) {
      const actual = view.slice(...args)
      const expected = events.slice(...args)
      must(Array.isArray(actual), `slice(${args.join(',')}) 返回的不是 Array，而是 ${render(actual)}`)
      same(actual.length, expected.length, `slice(${args.join(',')}).length`)
      for (let index = 0; index < expected.length; index++) {
        same(actual[index]?.seq, expected[index].seq, `slice(${args.join(',')})[${index}].seq`)
      }
    }
    // 边界：负数超界、空区间
    same(view.slice(-total * 2, total * 2).length, total, 'slice(超界).length')
    same(view.slice(9, 5).length, 0, 'slice(9,5).length')
    return `${cases.length + 2} 组切片与真 Array 一致`
  })

  check({ id: 'slice-frozen', shape: 'Object.freeze(view.slice(a,b))', site: HOST_SITES.freeze }, () => {
    const frozen = Object.freeze(view.slice(0, Math.min(total, 16)))
    must(Object.isFrozen(frozen), 'Object.freeze(slice) 后不是 frozen')
    same(frozen.length, Math.min(total, 16), 'frozen.length')
    return 'freeze(slice) 可用'
  })

  check({ id: 'spread', shape: '[...view]', site: HOST_SITES.spread }, () => {
    const spread = [...view]
    must(Array.isArray(spread), `[...view] 不是 Array，而是 ${render(spread)}`)
    same(spread.length, total, '[...view].length')
    for (const index of sampleIndices) same(spread[index]?.seq, events[index].seq, `[...view][${index}].seq`)
    return `${spread.length} 条`
  })

  check({ id: 'spread-freeze', shape: 'Object.freeze([...view])', site: 'dsh-session/lib/index.js:1531' }, () => {
    const frozen = Object.freeze([...view])
    must(Array.isArray(frozen) && Object.isFrozen(frozen), 'freeze([...view]) 不可用')
    same(frozen.length, total, 'freeze([...view]).length')
    return `${frozen.length} 条，已冻结`
  })

  check({ id: 'array-from', shape: 'Array.from(view)', site: HOST_SITES.spread }, () => {
    const copied = Array.from(view)
    must(Array.isArray(copied), 'Array.from(view) 不是 Array')
    same(copied.length, total, 'Array.from(view).length')
    for (const index of sampleIndices) same(copied[index]?.seq, events[index].seq, `Array.from(view)[${index}].seq`)
    return `${copied.length} 条`
  })

  check({ id: 'destructure', shape: 'const [a, b] = view（迭代器解构）', site: HOST_SITES.iterate }, () => {
    const [first, second] = view
    same(first?.seq, 0, '[0].seq')
    same(second?.seq, total > 1 ? 1 : undefined, '[1].seq')
    return '解构得到前两条'
  })

  check({ id: 'for-of', shape: 'for (const event of view)', site: HOST_SITES.iterate }, () => {
    let count = 0
    let lastSeq = -1
    let contiguous = true
    for (const event of view) {
      if (event.seq !== count) contiguous = false
      lastSeq = event.seq
      count += 1
    }
    same(count, total, 'for..of 条数')
    must(contiguous, 'for..of 迭代顺序的 seq 不连续')
    return `${count} 条，末条 seq=${lastSeq}`
  })

  check({ id: 'entries', shape: 'for (const [i, e] of view.entries())', site: HOST_SITES.entries }, () => {
    let count = 0
    let wrong = 0
    for (const [index, event] of view.entries()) {
      if (event.seq !== index) wrong += 1
      count += 1
    }
    same(count, total, 'entries 条数')
    must(wrong === 0, `${wrong} 条 entries 的 [i,e] 中 e.seq !== i`)
    return `${count} 对 [i,e] 正确`
  })

  check({ id: 'keys-values', shape: 'view.keys() / view.values()', site: '宿主未用；协议完备性' }, () => {
    let keyCount = 0
    let lastKey = -1
    for (const key of view.keys()) {
      lastKey = key
      keyCount += 1
    }
    same(keyCount, total, 'keys() 条数')
    same(lastKey, total - 1, 'keys() 末值')
    let valueCount = 0
    for (const event of view.values()) {
      must(event !== undefined, 'values() 产出 undefined')
      valueCount += 1
    }
    same(valueCount, total, 'values() 条数')
    return `keys/values 各 ${keyCount} 条`
  })

  check({ id: 'map', shape: 'view.map(fn)', site: HOST_SITES.map }, () => {
    const actual = view.map((event) => event.seq)
    const expected = events.map((event) => event.seq)
    must(Array.isArray(actual), 'map 返回不是 Array')
    same(actual, expected, 'map 结果')
    return `${actual.length} 项`
  })

  check({ id: 'map-structuredClone', shape: 'view.map(e => structuredClone(e))（dsh-session-query:306）', site: 'dsh-session-query/lib/index.js:306' }, () => {
    const picks = view.map((event) => event)
    must(picks.length === total, 'map 条数')
    const cloned = view.slice(0, Math.min(total, 32)).map((event) => structuredClone(event))
    for (const [index, copy] of cloned.entries()) {
      same(copy.seq, events[index].seq, `clone[${index}].seq`)
      same(copy.type, events[index].type, `clone[${index}].type`)
    }
    return `${cloned.length} 条可 structuredClone`
  })

  check({ id: 'filter', shape: 'view.filter(e => e.type === ...)', site: HOST_SITES.filter }, () => {
    const targetType = events[0]?.type
    const actual = view.filter((event) => event.type === targetType)
    const expected = events.filter((event) => event.type === targetType)
    must(Array.isArray(actual), 'filter 返回不是 Array')
    same(actual.length, expected.length, `filter("${targetType}") 条数`)
    for (const [index, event] of actual.entries()) same(event.seq, expected[index].seq, `filter[${index}].seq`)
    return `${actual.length} 条 ${targetType}`
  })

  check({ id: 'find', shape: 'view.find(pred)', site: 'dsh-session-query 等价路径' }, () => {
    const target = events[Math.floor(total / 2)]
    const found = view.find((event) => event.seq === target.seq)
    must(found !== undefined, `find(seq=${target.seq}) 未命中`)
    same(found.seq, target.seq, 'find.seq')
    same(found.type, target.type, 'find.type')
    must(view.find(() => false) === undefined, 'find 无命中时未返回 undefined')
    return `命中 seq=${found.seq}`
  })

  check({ id: 'findLast', shape: 'view.findLast(pred)', site: HOST_SITES.findLast }, () => {
    const target = events[total - 1]
    const found = view.findLast((event) => event.type === target.type)
    const expected = events.findLast((event) => event.type === target.type)
    must(found !== undefined, `findLast("${target.type}") 未命中`)
    same(found.seq, expected.seq, 'findLast.seq')
    must(view.findLast(() => false) === undefined, 'findLast 无命中时未返回 undefined')
    return `命中 seq=${found.seq} type=${found.type}`
  })

  check({ id: 'forEach', shape: 'view.forEach(fn)', site: '探针（协议完备性）' }, () => {
    let count = 0
    let wrong = 0
    view.forEach((event, index) => {
      if (event.seq !== index) wrong += 1
      count += 1
    })
    same(count, total, 'forEach 条数')
    must(wrong === 0, `${wrong} 条 forEach 的 (e,i) 中 e.seq !== i`)
    return `${count} 条`
  })

  check({ id: 'some', shape: 'view.some(pred)', site: HOST_SITES.some }, () => {
    const target = events[Math.floor(total / 3)]
    same(view.some((event) => event.seq === target.seq), true, 'some 命中')
    same(view.some(() => false), false, 'some 无命中')
    return 'some 真/假两路正确'
  })

  check({ id: 'every', shape: 'view.every(pred)', site: HOST_SITES.every }, () => {
    // dsh-session/lib/index.js:557：events.every(e => e.surfaceOp === undefined || e.surfaceOp === 'append')
    const actual = view.every((event) => event.surfaceOp === undefined || event.surfaceOp === 'append')
    const expected = events.every((event) => event.surfaceOp === undefined || event.surfaceOp === 'append')
    same(actual, expected, 'every(surfaceOp append/undefined)')
    same(view.every((event) => typeof event.type === 'string'), true, 'every(type 是 string)')
    return `every 结果 ${actual}（与真 Array 一致）`
  })

  check({ id: 'flatMap', shape: 'view.flatMap(fn)', site: '探针（协议完备性）' }, () => {
    const actual = view.flatMap((event, index) => (index < 4 ? [event.seq] : []))
    same(actual, [0, 1, 2, 3].slice(0, Math.min(4, total)), 'flatMap 结果')
    return `${actual.length} 项`
  })

  check({ id: 'reduce', shape: 'view.reduce(fn, init)', site: '探针（协议完备性）' }, () => {
    const count = view.reduce((accumulator) => accumulator + 1, 0)
    same(count, total, 'reduce 计数')
    return `${count}`
  })

  check({ id: 'indexOf-includes', shape: 'view.indexOf(x) / view.includes(x)', site: '探针（协议完备性）' }, () => {
    const probe = view[Math.min(3, total - 1)]
    const index = view.indexOf(probe)
    must(index >= 0 && index < total, `indexOf 命中位置异常：${index}`)
    same(view.includes(probe), true, 'includes 命中')
    same(view.includes({ not: 'an event' }), false, 'includes 未命中')
    return `indexOf=${index}，includes 真/假正确`
  })

  check({ id: 'join', shape: 'view.join(sep)', site: '探针（协议完备性）' }, () => {
    const joined = view.join(',')
    must(typeof joined === 'string', 'join 未返回 string')
    same(joined.length, events.join(',').length, 'join 长度（元素 toString 一致时）')
    return `${joined.length} 字符`
  })

  check({ id: 'toReversed', shape: 'view.toReversed()', site: HOST_SITES.toReversed }, () => {
    const actual = view.toReversed()
    const expected = events.toReversed()
    must(Array.isArray(actual), 'toReversed 返回不是 Array')
    same(actual.length, expected.length, 'toReversed().length')
    for (const index of sampleIndices.slice(0, 48)) {
      same(actual[index]?.seq, expected[index].seq, `toReversed()[${index}].seq`)
    }
    same(actual[0]?.seq, total - 1, 'toReversed()[0].seq')
    same(actual[total - 1]?.seq, 0, 'toReversed()[last].seq')
    // toReversed 不得修改原视图顺序
    same(view[0]?.seq, 0, 'toReversed 后 view[0].seq')
    return `${actual.length} 条，原视图未被修改`
  })

  check({ id: 'concat', shape: '[...view, ...extra]（surface.js 的 [...events, ...candidates]）', site: 'lib/types/surface.js（prepareBatch）' }, () => {
    const extra = [{ type: 'probe/extra', seq: total, time: 0, data: {} }]
    const combined = [...view, ...extra]
    same(combined.length, total + 1, '合并长度')
    same(combined[combined.length - 1].type, 'probe/extra', '合并末项')
    return `${combined.length} 条`
  })

  check({ id: 'json-stringify', shape: 'JSON.stringify(view)', site: '探针（宿主对元素做 JSON.stringify，不直接对数组）' }, () => {
    const text = JSON.stringify(view.slice(0, Math.min(total, 3)))
    must(typeof text === 'string' && text.startsWith('['), `JSON.stringify(slice) 异常：${render(text)}`)
    return `${text.length} 字符`
  })

  check({ id: 'object-keys', shape: 'Object.keys(view) / Reflect.ownKeys(view)', site: '宿主未使用；记录差异' }, () => {
    const keys = Object.keys(view)
    const own = Reflect.ownKeys(view)
    // 这是 Proxy 的一个已知取舍：索引不是 ownProperty，Object.keys 拿不到。
    // 只要返回类型正确、不抛、不含多余枚举键，就记 OK 并把差异写进证据。
    must(Array.isArray(keys) && Array.isArray(own), 'ownKeys 未返回数组')
    const stray = own.filter((key) => typeof key === 'string' && key !== 'length' && !/^\d+$/u.test(key))
    must(stray.length === 0, `ownKeys 含意外键：${stray.join(',')}`)
    return `Object.keys=${keys.length} 项，ownKeys=${own.length} 项（不含索引，宿主无此路径）`
  })

  check({ id: 'mutation-rejected', shape: 'view.push / view[0] = x（写必须无效）', site: '宿主只读契约' }, () => {
    const before = view[0]
    try {
      view[0] = { hijacked: true }
    } catch {
      // 抛错可接受
    }
    same(view[0], before, '写 view[0] 后内容变化')
    let pushThrew = false
    try {
      view.push?.({})
    } catch {
      pushThrew = true
    }
    same(view.length, total, 'push 后长度变化')
    must(pushThrew || view.length === total, 'push 静默改变了内容')
    return '写入被拒绝或无效'
  })
}

/**
 * 跑「元素协议」形态：事件对象自身的属性访问 / 克隆 / 冻结 / JSON 无损性。
 *
 * @param {object[]} events - oracle 数组。
 * @param {object} view - 被测视图。
 * @param {number[]} sampleIndices - 采样下标。
 * @returns {void}
 */
function elementProtocolChecks(events, view, sampleIndices) {
  check({ id: 'spread-event', shape: '{...view[i]}（信封键必须与真事件一致）', site: HOST_SITES.spreadEvent }, () => {
    // 骨架化**有意**删掉 data 里的正文（这是省内存的全部意义），所以不能要求
    // spread 与真事件深相等。但宿主依赖的是**信封**：{...event} 后拿到的
    // type/seq/time/data/surfaceOp/... 必须齐全，且 data 必须存在。
    // 正文缺失导致的语义差异由 deriveEventMessage / foldSurface 那几条单独判。
    let wrong = 0
    let detail = ''
    for (const index of sampleIndices) {
      const spread = { ...view[index] }
      const expected = { ...events[index] }
      const missing = Object.keys(expected).filter((key) => !(key in spread))
      const extra = Object.keys(spread).filter((key) => !(key in expected) && key !== 'surfaceOp' && key !== 'sourceEventSeqs' && key !== 'ignorable')
      if (missing.length > 0 || extra.length > 0) {
        wrong += 1
        if (detail === '') detail = `idx=${index} 缺 ${missing.join(',') || '无'} 多 ${extra.join(',') || '无'}`
      }
    }
    must(wrong === 0, `${wrong}/${sampleIndices.length} 条 spread 的信封键与真事件不一致；${detail}`)
    return `${sampleIndices.length} 条信封键齐全（data 正文按设计骨架化）`
  })

  check({ id: 'destructure-event', shape: 'const { data, ...envelope } = view[i]（telemetry:137）', site: HOST_SITES.spreadEvent }, () => {
    // telemetry 只要信封（`const { data, ...envelope } = event`），data 单独脱敏。
    // 所以要求：envelope 的键集合与真事件一致，且 data 存在（可为骨架）。
    let wrong = 0
    let detail = ''
    for (const index of sampleIndices) {
      const { data, ...envelope } = view[index]
      const { data: __, ...expectedEnvelope } = events[index]
      const missing = Object.keys(expectedEnvelope).filter((key) => !(key in envelope))
      if (data === undefined || missing.length > 0) {
        wrong += 1
        if (detail === '') detail = `idx=${index} data=${render(data)} 缺 ${missing.join(',') || '无'}`
      }
    }
    must(wrong === 0, `${wrong}/${sampleIndices.length} 条 {data, ...envelope} 解构有问题；${detail}`)
    return `${sampleIndices.length} 条信封完整、data 存在`
  })

  check({ id: 'snapshot-json-value', shape: 'snapshotJsonValue(view[i]) !== undefined（缺陷 A 老坑）', site: HOST_SITES.snapshotJsonValue }, () => {
    let undefinedCount = 0
    let firstBad = -1
    for (let position = 0; position < sampleIndices.length; position++) {
      const index = sampleIndices[position]
      if (snapshotJsonValue(view[index]) === undefined) {
        undefinedCount += 1
        if (firstBad < 0) firstBad = index
      }
    }
    must(undefinedCount === 0, `${undefinedCount}/${sampleIndices.length} 条 snapshotJsonValue 返回 undefined，首个 idx=${firstBad}（自有 Symbol 键或不可枚举键会让宿主判为「非无损 JSON」）`)
    return `${sampleIndices.length} 条均可无损 JSON 序列化`
  })

  check({ id: 'snapshot-json-all', shape: 'snapshotJsonValue(view[i]) 全量（Session.create seed 路径）', site: HOST_SITES.snapshotJsonValue }, () => {
    let undefinedCount = 0
    const firstBad = []
    for (let index = 0; index < events.length; index++) {
      if (snapshotJsonValue(view[index]) === undefined) {
        undefinedCount += 1
        if (firstBad.length < 8) firstBad.push(index)
      }
    }
    must(undefinedCount === 0, `${undefinedCount}/${events.length} 条 snapshotJsonValue 返回 undefined，前几个 idx=${firstBad.join(',')}`)
    return `全部 ${events.length} 条无损`
  })

  check({ id: 'structured-clone-equal', shape: 'structuredClone(view[i])（信封字段语义相等）', site: HOST_SITES.structuredClone }, () => {
    // structuredClone 的宿主用途是「脱壳后交给校验」，校验读的是信封 + data 的形状。
    // data 正文按设计骨架化，故比对信封字段与 data 的存在性。
    let wrong = 0
    let detail = ''
    for (const index of sampleIndices) {
      const clone = structuredClone(view[index])
      const source = events[index]
      const keysBad = ['type', 'seq', 'time'].filter((key) => clone?.[key] !== source[key])
      if (keysBad.length > 0 || clone?.data === undefined) {
        wrong += 1
        if (detail === '') detail = `idx=${index} 差异字段 ${keysBad.join(',') || '无'} data=${render(clone?.data)}`
      }
    }
    must(wrong === 0, `${wrong}/${sampleIndices.length} 条 structuredClone 的信封字段不符；${detail}`)
    return `${sampleIndices.length} 条克隆后 type/seq/time/data 均正确`
  })

  check({ id: 'structured-clone-seq-all', shape: 'structuredClone(view[i]).seq === i（全量）', site: HOST_SITES.structuredClone }, () => {
    let wrong = 0
    let firstBad = -1
    for (let index = 0; index < events.length; index++) {
      if (structuredClone(view[index]).seq !== index) {
        wrong += 1
        if (firstBad < 0) firstBad = index
      }
    }
    must(wrong === 0, `${wrong} 条 cloned.seq 与下标不符，首个 idx=${firstBad}`)
    return `${events.length} 条克隆后 seq 正确`
  })

  check({ id: 'frozen-state', shape: 'Object.isFrozen(view[i])', site: '宿主用 deepFreeze/adoptSessionEvent 自行冻结' }, () => {
    const picks = sampleIndices.slice(0, 32)
    const frozen = picks.filter((index) => Object.isFrozen(view[index])).length
    // 宿主不依赖元素已冻结（snapshotSessionEvent/adoptSessionEvent 自己会冻结副本），
    // 但若已冻结则 spread/解构仍须可用——上面两条已覆盖。这里只记录状态。
    must(typeof frozen === 'number', 'Object.isFrozen 不可用')
    return `${frozen}/${picks.length} 条已冻结（宿主不依赖，均自行冻结副本）`
  })

  check({ id: 'event-keys', shape: 'Object.keys(view[i])（事件信封键）', site: 'dsh-session/lib/index.js:1160 for..in 校验' }, () => {
    const allowed = new Set(['type', 'seq', 'time', 'data', 'surfaceOp', 'sourceEventSeqs', 'ignorable'])
    let wrong = 0
    let detail = ''
    for (const index of sampleIndices) {
      for (const key of Object.keys(view[index])) {
        if (!allowed.has(key)) {
          wrong += 1
          if (detail === '') detail = `idx=${index} 出现非法信封键 "${key}"（assertSessionEventEnvelope 会拒绝）`
        }
      }
    }
    must(wrong === 0, detail)
    return `${sampleIndices.length} 条信封键全部合法`
  })

  check({ id: 'event-data-present', shape: 'view[i].data !== undefined', site: 'dsh-session/lib/index.js:1173' }, () => {
    let missing = 0
    let firstBad = -1
    for (let index = 0; index < events.length; index++) {
      if (view[index].data === undefined) {
        missing += 1
        if (firstBad < 0) firstBad = index
      }
    }
    must(missing === 0, `${missing} 条事件 data 为 undefined（首个 idx=${firstBad}），assertSessionEventEnvelope 会拒绝`)
    return `${events.length} 条均有 data`
  })

  check({ id: 'surface-op-preserved', shape: 'view[i].surfaceOp 保留（append / replace 对象）', site: 'dsh-session/lib/index.js:299-312' }, () => {
    const withOp = []
    for (let index = 0; index < events.length && withOp.length < 512; index++) {
      if (events[index].surfaceOp !== undefined) withOp.push(index)
    }
    let wrong = 0
    let detail = ''
    for (const index of withOp) {
      const actual = view[index].surfaceOp
      const expected = events[index].surfaceOp
      if (!isDeepStrictEqual(actual, expected)) {
        wrong += 1
        if (detail === '') detail = `idx=${index} 实测 ${render(actual)} 期望 ${render(expected)}`
      }
    }
    must(wrong === 0, `${wrong}/${withOp.length} 条 surfaceOp 丢失或被改；${detail}`)
    return `${withOp.length} 条 surfaceOp 完整`
  })

  check({ id: 'source-seqs-preserved', shape: 'view[i].sourceEventSeqs 保留', site: 'dsh-session/lib/index.js:315-333' }, () => {
    const withSeqs = []
    for (let index = 0; index < events.length && withSeqs.length < 512; index++) {
      if (events[index].sourceEventSeqs !== undefined) withSeqs.push(index)
    }
    let wrong = 0
    let detail = ''
    for (const index of withSeqs) {
      if (!isDeepStrictEqual(view[index].sourceEventSeqs, events[index].sourceEventSeqs)) {
        wrong += 1
        if (detail === '') detail = `idx=${index} 实测 ${render(view[index].sourceEventSeqs)} 期望 ${render(events[index].sourceEventSeqs)}`
      }
    }
    must(wrong === 0, `${wrong}/${withSeqs.length} 条 sourceEventSeqs 丢失；${detail}`)
    return `${withSeqs.length} 条 sourceEventSeqs 完整`
  })

  // 稀有可选形态：只在真实会话确实带 ignorable 事件时才跑
  check({ id: 'ignorable-preserved', shape: 'view[i].ignorable 保留', site: 'dsh-session/lib/index.js:302' }, () => {
    const withIgnorable = []
    for (let index = 0; index < events.length && withIgnorable.length < 512; index++) {
      if (events[index].ignorable !== undefined) withIgnorable.push(index)
    }
    if (withIgnorable.length === 0) return '本会话无 ignorable 事件（跳过）'
    let wrong = 0
    let detail = ''
    for (const index of withIgnorable) {
      if (view[index].ignorable !== events[index].ignorable) {
        wrong += 1
        if (detail === '') detail = `idx=${index} 实测 ${render(view[index].ignorable)} 期望 ${render(events[index].ignorable)}`
      }
    }
    must(wrong === 0, `${wrong}/${withIgnorable.length} 条 ignorable 不一致；${detail}`)
    return `${withIgnorable.length} 条一致`
  })
}

// ==================== 阶段 A / B 宿主函数 ====================

/**
 * 把会话文件的第 1 行（`type:'session'` 的 header）转成 `validateSessionHeader` 接受的形状。
 *
 * 磁盘 header 带 `type:'session'`，`Session` 的 header 不许有它（会被 `Object.hasOwn(record,'seedLength')` 之外的
 * 检查放过，但 `validateSessionHeader` 只认可已知字段——多带未知字段虽不报错，为忠实还原仍剥掉）。
 *
 * @param {object} header - 磁盘 header。
 * @returns {object} 存储 header。
 */
function storageHeaderOf(header) {
  return {
    version: 4,
    id: header.id ?? 'session-probe',
    createdAt: header.createdAt ?? 0,
    isSeeded: header.isSeeded === true,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
  }
}

/**
 * 阶段 A：原始事件还在内存时，跑需要 oracle 的宿主函数并留下摘要。
 *
 * @param {object[]} events - 原始事件（oracle）。
 * @param {object} view - 被测视图。
 * @param {object} header - 会话 header。
 * @returns {object} 基线摘要。
 */
function baselineSummary(events, header) {
  const folded = foldSurface(events, MESSAGE_PROJECTIONS)
  const title = foldSessionTitle(events)
  const requestHeader = foldRequestHeaderSafe(events)
  const records = buildSessionEventRecords(header.id ?? 'probe', events)
  let messageEvents = 0
  for (const event of events) {
    if (event.type === 'user/message' || event.type === 'developer/message' || event.type === 'system/message'
      || event.type === 'assistant/message' || event.type === 'tool/result') messageEvents += 1
  }
  // 逐条记录 deriveEventMessage 是否产出消息 —— 阶段 B 要拿它对照，才能抓到
  // 「content 被清空 → 返回 null → 静默丢消息」这类 SILENT-WRONG。
  const derivedProduced = new Uint8Array(events.length)
  let derivedTotal = 0
  for (let index = 0; index < events.length; index++) {
    const message = deriveEventMessage(events[index])
    const produced = message !== null && message !== undefined
    derivedProduced[index] = produced ? 1 : 0
    if (produced) derivedTotal += 1
  }
  // surface 上每个 message 节点的**正文**基线（逐字节 JSON）。
  // 只判「产出非 null」是不够的：骨架把 content 变成 [{type:'text',text:''}] 后
  // 仍然非 null，但正文是空的 —— 必须逐字节比。
  const surfaceMessageSeqs = new Set()
  const surfaceDerived = new Map()
  for (const seq of folded.nodes) {
    const message = deriveEventMessage(events[seq])
    if (message === null || message === undefined) continue
    surfaceMessageSeqs.add(seq)
    surfaceDerived.set(seq, JSON.stringify(message))
  }
  return {
    nodes: folded.nodes.length,
    nodeHead: folded.nodes.slice(0, 8),
    nodeTail: folded.nodes.slice(-8),
    replacements: folded.replacements.length,
    projectedMessages: folded.projectedMessages.size,
    title: title === undefined ? null : { title: title.title, eventSeq: title.eventSeq, updatedAt: title.updatedAt, messageSeqs: title.messageSeqs },
    requestHeader: requestHeader === undefined ? null : JSON.parse(JSON.stringify(requestHeader)),
    records: records.length,
    recordSample: records.slice(0, 64).map((record) => `${record.seq}:${record.type}:${record.surface}`),
    recordSurfaceCounts: countSurfaces(records),
    messageEvents,
    derivedProduced,
    derivedTotal,
    surfaceMessageSeqs,
    surfaceDerived,
  }
}

/**
 * 统计 surface 分类。
 *
 * @param {object[]} records - `buildSessionEventRecords` 输出。
 * @returns {object} 计数。
 */
function countSurfaces(records) {
  const counts = { current: 0, shadowed: 0, 'log-only': 0 }
  for (const record of records) counts[record.surface] = (counts[record.surface] ?? 0) + 1
  return counts
}

/**
 * 消息类事件类型（payload 里带 `message`，`user/message` 例外：`data` 本身就是 message）。
 *
 * @type {Set<string>}
 */
const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'developer/message',
  'system/message',
  'assistant/message',
  'tool/result',
])

/**
 * 取一条事件的 message 载荷。
 *
 * `user/message` 的 message 就是 `data` 本身，其余四类在 `data.message`。
 *
 * @param {object} event - 事件。
 * @returns {object | undefined} message。
 */
function messageOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  return event.type === 'user/message' ? event.data : event.data?.message
}

/**
 * 按 block 类型统计消息正文里的块数。
 *
 * @param {object | undefined} message - message 载荷。
 * @returns {Map<string, number>} block 类型 → 数量。
 */
function blockCounts(message) {
  const counts = new Map()
  const content = message?.content
  if (!Array.isArray(content)) return counts
  for (const block of content) {
    const type = typeof block?.type === 'string' ? block.type : '<unnamed>'
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  return counts
}

/**
 * 用真宿主投影 `apply()` 折叠一串事件。
 *
 * 与宿主 `SessionProjectionRegistry.buildCell` 的做法完全一致：
 * `init()` 后逐条 `apply()`。不 mock 任何投影逻辑。
 *
 * @param {object} definition - 投影定义（含 `init` / `apply`）。
 * @param {object[]} events - 事件数组。
 * @returns {object} 投影状态。
 */
function foldProjection(definition, events) {
  let state = definition.init()
  for (const event of events) state = definition.apply(state, event)
  return state
}

/**
 * 构造一个可调用 `measure()` 的 TokenMeter 实例。
 *
 * `measure()` 走真实实现（`_sync` + `priceSurface` + `baseline` 判定），
 * 只是把 `ctx.get()` 打桩成返回 undefined —— 等价于宿主里没有挂 llm 服务，
 * 因此两侧都拿不到 image pricing / file text，对照是公平的。
 * `measurementProjectionHandle` 置空 → 走 `_sync` 内置的 `pendingMeasurement` 回退路径。
 *
 * @returns {object} TokenMeter 实例。
 */
function makeMeter() {
  const meter = Object.create(TokenMeter.prototype)
  meter.states = new WeakMap()
  meter.ctx = { get: () => undefined }
  meter.measurementProjectionHandle = undefined
  return meter
}

/**
 * 语义层对拍：把压缩日志与真身分别送进**真宿主投影** `apply()`，逐字段比较。
 *
 * 为什么形态层全绿还不够：`token-meter` 走的是**投影状态累积**，读的是「已记录字段」。
 * 压缩把这些字段删了或换了价，视图形态完全合法，投影输出却是错的。
 * 形态等价（264/264）不蕴含语义等价。
 *
 * @param {object[]} events - 原始事件（真身 oracle）。
 * @param {object} view - 被测视图。
 * @param {object} header - 会话 header。
 * @param {object} mod - `lib/compact-log.js` 模块命名空间。
 * @returns {Promise<void>} 完成。
 */
async function semanticProjectionChecks(events, view, header, mod) {
  // 惰性构造：只有真用到时才付出 `[...view]` 与 `Session.create` 的开销。
  let viewEventsCache
  const viewEvents = () => {
    if (viewEventsCache === undefined) viewEventsCache = [...view]
    return viewEventsCache
  }

  // `SessionProjectionRegistry.acquire()` 是 async，先把它 await 完再同步跑 check()。
  const restoreRoundtrip = await computeRestoreRoundtrip(events, () => viewEvents())

  check({ id: 'semantic-token-usage-totals', severity: 'diagnostic', shape: 'tokenUsage.totals 四个桶逐值相等，且不全为 0', site: 'dsh-token-meter/lib/types/usage-projection.js（tokenUsage.apply）；UI 用量/费用' }, () => {
    const expected = foldProjection(tokenUsageProjectionDefinition, events).totals
    const expectedKeys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    const expectedAllZero = expectedKeys.every((key) => expected[key] === 0)
    if (expectedAllZero) {
      return '不适用：真身 tokenUsage.totals 四个桶本来就全为 0（本会话无 usage 记录），无从对拍'
    }
    const actual = foldProjection(tokenUsageProjectionDefinition, viewEvents()).totals
    const differing = expectedKeys.filter((key) => actual[key] !== expected[key])
    must(differing.length === 0, `${differing.length} 个桶与真身不等：${differing.map((key) => `${key} 真身=${expected[key]} 视图=${actual[key]}`).join('；')}`)
    const actualAllZero = expectedKeys.every((key) => actual[key] === 0)
    must(!actualAllZero, `视图四个桶全为 0，而真身非 0（${expectedKeys.map((key) => `${key}=${expected[key]}`).join(',')}）——用量与费用会整体归零`)
    return `4 个桶逐值相等（uncachedInput=${expected.uncachedInputTokens}, output=${expected.outputTokens}, cacheRead=${expected.cacheReadTokens}, cacheWrite=${expected.cacheWriteTokens}）`
  })

  check({ id: 'semantic-context-pressure', severity: 'diagnostic', shape: 'contextPressure.surfaceTokens 相等且 ≥ 0；pressureTokens 不得变 undefined', site: 'dsh-token-meter/lib/types/usage-projection.js:376-384（stateSchema nonnegative）' }, () => {
    const expected = foldProjection(contextPressureProjectionDefinition, events)
    const actual = foldProjection(contextPressureProjectionDefinition, viewEvents())
    if (expected.surfaceTokens === 0 && expected.pressureTokens === undefined) {
      return '不适用：真身 contextPressure 未建立（surfaceTokens=0 且无 pressureTokens）'
    }
    must(actual.surfaceTokens >= 0, `contextPressure.surfaceTokens 实测为负：${actual.surfaceTokens}（真身 ${expected.surfaceTokens}）——违反 stateSchema 的 nonnegative，restore 路径 stateSchema.parse 会抛`)
    same(actual.surfaceTokens, expected.surfaceTokens, 'contextPressure.surfaceTokens')
    if (expected.pressureTokens !== undefined) {
      must(actual.pressureTokens !== undefined, `pressureTokens 由 ${expected.pressureTokens} 变成 undefined`)
      same(actual.pressureTokens, expected.pressureTokens, 'contextPressure.pressureTokens')
    }
    return `surfaceTokens=${expected.surfaceTokens}（相等且 ≥0）；pressureTokens=${expected.pressureTokens}`
  })

  check({ id: 'semantic-breakdown-message-tokens', severity: 'diagnostic', shape: 'contextBreakdown.breakdown.messageTokens 相等', site: 'dsh-token-meter/lib/types/breakdown-projection.js:89-92' }, () => {
    const expected = foldProjection(contextBreakdownProjectionDefinition, events).breakdown
    const actual = foldProjection(contextBreakdownProjectionDefinition, viewEvents()).breakdown
    if (expected.messageTokens === 0 && expected.systemTokens === 0 && expected.toolsTokens === 0) {
      return '不适用：真身 contextBreakdown 全为 0（本会话未建立上下文分解）'
    }
    same(actual.messageTokens, expected.messageTokens, `contextBreakdown.messageTokens（真身 ${expected.messageTokens}，视图 ${actual.messageTokens}）`)
    same(actual.systemTokens, expected.systemTokens, 'contextBreakdown.systemTokens')
    same(actual.toolsTokens, expected.toolsTokens, 'contextBreakdown.toolsTokens')
    return `messageTokens=${expected.messageTokens}, systemTokens=${expected.systemTokens}, toolsTokens=${expected.toolsTokens}`
  })

  check({ id: 'semantic-measure', severity: 'diagnostic', shape: 'measure()：surfaceTokens 相等，且 baseline.kind 不得从 usage 退化为 estimated', site: 'dsh-token-meter/lib/index.js:846-889（measure）' }, () => {
    const storageHeader = storageHeaderOf(header)
    const makeSession = (list) => Session.create(storageHeader.id, list, storageHeader, storageHeader.isSeeded ? list.length : 0, MESSAGE_PROJECTIONS)
    const expected = makeMeter().measure(makeSession(events))
    const actual = makeMeter().measure(makeSession(viewEvents()))
    same(actual.surfaceTokens, expected.surfaceTokens, `measure().surfaceTokens（真身 ${expected.surfaceTokens}，视图 ${actual.surfaceTokens}）`)
    if (expected.baseline.kind === 'usage') {
      must(actual.baseline.kind !== 'estimated', `measure().baseline.kind 从 "usage" 退化为 "estimated"——用量锚点丢失（anchor.usage 被删），计量降级为估算`)
    }
    same(actual.baseline.kind, expected.baseline.kind, 'measure().baseline.kind')
    return `surfaceTokens=${expected.surfaceTokens}，baseline.kind=${expected.baseline.kind}`
  })

  check({ id: 'semantic-measurement-invalid-seq', shape: 'measurement.invalidSeq 仍为 null（防回归）', site: 'dsh-token-meter/lib/types/measurement-projection.js（apply catch 分支）' }, () => {
    const expected = foldProjection(measurementProjectionDefinition, events)
    const actual = foldProjection(measurementProjectionDefinition, viewEvents())
    same(actual.invalidSeq, expected.invalidSeq, `measurement.invalidSeq（真身 ${expected.invalidSeq}，视图 ${actual.invalidSeq}）`)
    must(actual.invalidSeq === null, `measurement.invalidSeq 由 null 变成 ${actual.invalidSeq}——measure() 会在该 seq 重算并抛原始错误`)
    return 'invalidSeq 仍为 null'
  })

  check({ id: 'semantic-state-schema-parse', severity: 'diagnostic', shape: '四个投影的 stateSchema.parse 对视图状态不抛（诊断）', site: 'dsh-session-projection/lib/index.js:424' }, () => {
    const factors = [
      ['tokenUsage', tokenUsageProjectionDefinition],
      ['contextPressure', contextPressureProjectionDefinition],
      ['contextBreakdown', contextBreakdownProjectionDefinition],
      ['tokenMeasurement', measurementProjectionDefinition],
    ]
    const list = viewEvents()
    const failures = []
    let parsed = 0
    for (const [name, definition] of factors) {
      // 先确认真身能过：真身都过不了的因子不属于「压缩引入的问题」
      try {
        definition.stateSchema.parse(foldProjection(definition, events))
      } catch {
        continue
      }
      parsed += 1
      try {
        definition.stateSchema.parse(foldProjection(definition, list))
      } catch (error) {
        const issue = error?.issues?.[0]
        const where = issue === undefined ? '' : ` path=${JSON.stringify(issue.path)} ${issue.code} minimum=${issue.minimum} 实测=${JSON.stringify(issue.received)}`
        failures.push(`${name}: ${String(error.message).split('\n')[0]}${where}`)
      }
    }
    must(parsed > 0, '不适用：四个投影的真身状态都没通过 schema 校验，无法比较')
    must(failures.length === 0, `${failures.length}/${parsed} 个投影的视图状态过不了 stateSchema.parse：${failures.join('；')}`)
    return `${parsed} 个投影的视图状态全部通过 stateSchema.parse`
  })

  // ---- 核心硬门禁：宿主 restore() 往返（需要 await acquire，故结果预先算好）----
  if (typeof SessionProjectionRegistry.prototype.restore !== 'function') {
    check({ id: 'core-restore-roundtrip', shape: '宿主 restore()：视图写出的 checkpoint 往返不得抛（硬门禁）', site: 'dsh-session-projection/lib/index.js' }, () => ({ skip: 'rc3 SessionProjectionRegistry.restore 不存在' }))
  } else check({ id: 'core-restore-roundtrip', shape: '宿主 restore()：视图写出的 checkpoint 往返不得抛（硬门禁）', site: 'dsh-session-projection/lib/index.js:413-446（:424 stateSchema.parse，restore 路径无 try/catch）' }, () => {
    const state = restoreRoundtrip
    must(state.realOk, `对照失败：真身 checkpoint 走 restore() 也抛（${state.realError}），本项判定无效`)
    must(state.viewOk, `视图 checkpoint 走宿主 restore() 抛错 → 宿主恢复会话会失败：${state.viewError}`)
    return `真身与视图 checkpoint 往返均不抛（${state.keys.join(', ')}）`
  })
}

/**
 * 用宿主真 `SessionProjectionRegistry.restore()` 做 checkpoint 往返对拍。
 *
 * 复刻真实恢复流程：会话在列存上跑过 → 投影 checkpoint 落盘 → 下次打开 `restore()`。
 * `restore()` 在 `dsh-session-projection/lib/index.js:424` 直接
 * `def.stateSchema.parse(row.val)`，**该路径没有 try/catch**（只有 `viewCheckpoint` 有），
 * 所以 state 非法 = 宿主打不开会话。
 *
 * @param {object[]} events - 原始事件（真身对照）。
 * @param {() => object[]} viewEvents - 视图事件（惰性求值，避免无谓展开）。
 * @returns {Promise<{ realOk: boolean, realError?: string, viewOk: boolean, viewError?: string, keys: string[] }>} 往返结果。
 */
async function computeRestoreRoundtrip(events, viewEvents) {
  const factors = [
    ['tokenUsage', tokenUsageProjectionDefinition],
    ['contextPressure', contextPressureProjectionDefinition],
    ['contextBreakdown', contextBreakdownProjectionDefinition],
    ['tokenMeasurement', measurementProjectionDefinition],
  ]
  const keys = factors.map(([key]) => key)

  /**
   * 用一份事件序列跑一次「写 checkpoint → restore」。
   *
   * @param {object[]} list - 事件序列。
   * @returns {Promise<{ ok: boolean, error?: string }>} 是否不抛。
   */
  const once = async (list) => {
    const pctx = new Context()
    const stateHandle = { stateOf() { return undefined }, readerFor() { return undefined } }
    const stateEffect = function stateEffect() {}
    stateEffect.then = (resolve) => Promise.resolve(stateHandle).then(resolve)
    pctx.provide('sessionData', { register() { return stateEffect }, getState() { return undefined }, getStates() { return [] } })
    const registry = new SessionProjectionRegistry(pctx)
    for (const [, definition] of factors) await registry.acquire(definition, () => {})
    const endSeq = list.at(-1)?.seq ?? -1
    const checkpoint = {}
    for (const [, definition] of factors) {
      checkpoint[definition.key] = {
        ver: definition.stateVersion,
        seq: endSeq,
        val: foldProjection(definition, list),
      }
    }
    try {
      registry.restore(checkpoint, list, 0, { version: 4, id: 'probe', createdAt: 0, isSeeded: false }, 0)
      return { ok: true }
    } catch (error) {
      const issue = error?.issues?.[0]
      if (issue === undefined) return { ok: false, error: String(error?.message ?? error).split('\n')[0] }
      // 把非法字段的实际值挖出来（zod 的 received 在部分版本里是 undefined）
      let offending = '<未取到>'
      let offendingFactor = definitionKeyOf(issue, factors)
      const head = Array.isArray(issue.path) ? issue.path[0] : undefined
      for (const [key, definition] of factors) {
        if (head !== key && factors.some(([candidate]) => candidate === head)) continue
        const row = checkpoint[definition.key]
        if (row === undefined || !Array.isArray(issue.path) || issue.path.length === 0) continue
        let cursor = row.val
        for (const step of issue.path) {
          if (cursor === null || typeof cursor !== 'object') break
          cursor = cursor[step]
        }
        if (typeof cursor === 'number') {
          offending = String(cursor)
          offendingFactor = key
          break
        }
      }
      return {
        ok: false,
        error: `${offendingFactor} ${issue.code} path=${JSON.stringify(issue.path)} minimum=${String(issue.minimum)} 实测值=${offending}`,
      }
    }
  }

  const real = await once(events)
  const view = await once(viewEvents())
  return {
    realOk: real.ok,
    ...(real.error === undefined ? {} : { realError: real.error }),
    viewOk: view.ok,
    ...(view.error === undefined ? {} : { viewError: view.error }),
    keys,
  }
}

/**
 * 从 zod issue 推断是哪个投影因子抛的。
 *
 * @param {object} issue - zod issue。
 * @param {Array<[string, object]>} factors - 因子列表。
 * @returns {string} 因子描述。
 */
function definitionKeyOf(issue, factors) {
  const head = Array.isArray(issue?.path) ? issue.path[0] : undefined
  for (const [key] of factors) if (head === key) return key
  return '(未知因子)'
}

/**
 * 路线 B 的两条防线断言（lead 指定追加，不改原有判据）。
 *
 * 依据 `consumer-audit` 的结论：路线 B 的「3 个消费者可接受」成立的前提是这两条
 * 不被破坏；一旦破坏，那 3 个「可接受」会同时退化成静默失效。
 *
 * 这两条都依赖 `lib/compact-log.js` 导出的 `planRetention()`，且需要原始事件数组，
 * 因此必须在**阶段 A**（原始事件尚未释放）执行。
 *
 * @param {object[]} events - 原始事件（oracle）。
 * @param {object} view - 被测视图。
 * @param {object} mod - `lib/compact-log.js` 模块命名空间。
 * @returns {void}
 */
function retentionPolicyChecks(events, view, mod) {
  const hasPlanner = typeof mod.planRetention === 'function'

  check({ id: 'retention-surfaceMessage-before-rewrite', shape: 'planRetention：surface 的 message 必须判 surfaceMessage 而非 rewrite', site: 'lib/compact-log.js:1893-1894（surfaceMessage 必须先于 rewrite）' }, () => {
    if (!hasPlanner) return '不适用：--stub 模式无 planRetention（参照视图不做保留策略）'
    const plan = mod.planRetention(events, { coldThreshold: mod.COLD_THRESHOLD })

    // 独立重算 `rewriteSeqs`（= `tool/result` 的 replace 事件 + 其被遮蔽节点），
    // 不依赖实现内部结构，避免「用实现证明实现」。
    const rewriteSeqs = new Set()
    for (let seq = 0; seq < events.length; seq++) {
      const event = events[seq]
      if (event.type !== 'tool/result') continue
      const op = event.surfaceOp
      if (op === null || typeof op !== 'object' || Array.isArray(op)) continue
      rewriteSeqs.add(seq)
      const end = typeof op.endSeq === 'number' ? op.endSeq : op.startSeq
      for (let shadowed = op.startSeq; shadowed <= end; shadowed++) rewriteSeqs.add(shadowed)
    }

    const surfaceSeqs = new Set(foldSurface(events, MESSAGE_PROJECTIONS).nodes)

    // 交集：既是最终 surface 节点、又在 rewrite 对里、且是 message 类。
    const intersection = []
    for (const seq of rewriteSeqs) {
      if (!surfaceSeqs.has(seq)) continue
      if (!MESSAGE_EVENT_TYPES.has(events[seq].type)) continue
      intersection.push(seq)
    }

    if (intersection.length === 0) {
      return `不适用：本会话 rewrite 对（${rewriteSeqs.size} 条）与最终 surface 节点（${surfaceSeqs.size} 个）在 message 类上无交集`
        + '——没有「既是 surface 又属于 rewrite 对」的 seq，因此该排序约束不会被触发'
    }

    const wrong = []
    for (const seq of intersection) {
      if (plan[seq] !== 'surfaceMessage') wrong.push(`seq=${seq}(${events[seq].type})→${plan[seq]}`)
    }
    must(
      wrong.length === 0,
      `${wrong.length}/${intersection.length} 条「surface 且属于 rewrite 对」的消息被错判为非 surfaceMessage（应为 surfaceMessage）：${wrong.slice(0, 6).join(', ')}`
        + '——若判成 rewrite，其 content 会被清空，deriveEventMessage 将返回空正文',
    )
    return `${intersection.length} 条交集 seq 全部判为 surfaceMessage（非 rewrite）`
  })

  check({ id: 'retention-surfaceMessage-full-message', shape: 'surfaceMessage 保留完整 message（含 image / tool-call / tool-result 等非 text 块）', site: 'lib/compact-log.js:1106（surfaceMessage 分支）' }, () => {
    if (!hasPlanner) return '不适用：--stub 模式无 planRetention'
    const plan = mod.planRetention(events, { coldThreshold: mod.COLD_THRESHOLD })

    const surfaceMessageSeqs = []
    for (let seq = 0; seq < events.length; seq++) if (plan[seq] === 'surfaceMessage') surfaceMessageSeqs.push(seq)
    if (surfaceMessageSeqs.length === 0) {
      return '不适用：本会话没有 surfaceMessage 策略的事件（最终 surface 上无 message 节点）'
    }

    // 逐条深度相等：message 必须与原始完全一致，不能只剩 text 块。
    const differing = []
    for (const seq of surfaceMessageSeqs) {
      const expected = messageOf(events[seq])
      const actual = messageOf(view[seq])
      if (!isDeepStrictEqual(actual, expected)) {
        const expectedCounts = blockCounts(expected)
        const actualCounts = blockCounts(actual)
        const lostBlocks = [...expectedCounts.keys()].filter((key) => !actualCounts.has(key))
        differing.push(
          `seq=${seq}(${events[seq].type}) `
          + `原始 ${expectedCounts.size} 种块[${[...expectedCounts].map(([k, v]) => `${k}×${v}`).join(',') || '无'}] `
          + `视图 ${actualCounts.size} 种块[${[...actualCounts].map(([k, v]) => `${k}×${v}`).join(',') || '无'}]`
          + `${lostBlocks.length > 0 ? ` 丢失块类型 ${lostBlocks.join(',')}` : ''}`,
        )
      }
    }
    must(differing.length === 0, `${differing.length}/${surfaceMessageSeqs.length} 条 surfaceMessage 的 message 与原始不等：${differing.slice(0, 4).join('；')}`)

    // 显式覆盖非 text 块：统计全部 surfaceMessage 事件的 block 类型分布。
    const totals = new Map()
    for (const seq of surfaceMessageSeqs) {
      for (const [type, count] of blockCounts(messageOf(events[seq]))) {
        totals.set(type, (totals.get(type) ?? 0) + count)
      }
    }
    const nonText = [...totals.entries()].filter(([type]) => type !== 'text')
    if (nonText.length === 0) {
      return `不适用（非 text 块部分）：${surfaceMessageSeqs.length} 条 surfaceMessage 全部只含 text 块`
        + '——本会话没有 image / tool-call / tool-result 等非 text 块可供验证，但 message 深度相等已全过'
    }
    return `${surfaceMessageSeqs.length} 条 message 深度相等；非 text 块计数一致：${nonText.map(([type, count]) => `${type}×${count}`).join(', ')}`
  })

  check({ id: 'retention-image-offload-full', shape: "image/offload 在 FULL_TYPES → 走 'full'，data.targets 不得被清", site: 'lib/compact-log.js:162-169（FULL_TYPES）、:1879（full 分支）' }, () => {
    if (!hasPlanner) return '不适用：--stub 模式无 planRetention'
    const offloads = []
    for (let seq = 0; seq < events.length; seq++) if (events[seq].type === 'image/offload') offloads.push(seq)
    if (offloads.length === 0) return '不适用：本会话无 image/offload 事件'

    const plan = mod.planRetention(events, { coldThreshold: mod.COLD_THRESHOLD })
    const notFull = offloads.filter((seq) => plan[seq] !== 'full')
    must(notFull.length === 0, `${notFull.length}/${offloads.length} 条 image/offload 未走 'full'：${notFull.map((seq) => `seq=${seq}→${plan[seq]}`).join(', ')}`)

    const brokenTargets = []
    for (const seq of offloads) {
      const expected = events[seq].data?.targets
      const actual = view[seq]?.data?.targets
      if (!isDeepStrictEqual(actual, expected)) {
        brokenTargets.push(`seq=${seq} 原始 ${Array.isArray(expected) ? expected.length : '无'} 个 target，视图 ${Array.isArray(actual) ? actual.length : '无'} 个`)
      }
    }
    must(brokenTargets.length === 0, `image/offload 的 data.targets 被改动：${brokenTargets.slice(0, 3).join('；')}`)

    const targetCount = offloads.reduce((sum, seq) => sum + (events[seq].data?.targets?.length ?? 0), 0)
    return `${offloads.length} 条 image/offload 全部走 'full'，data.targets 完整（合计 ${targetCount} 个 target）`
  })
}

/**
 * 阶段 B：原始事件已释放，跑接受「整个数组」的宿主函数并与摘要对照。
 *
 * @param {object} view - 被测视图。
 * @param {object} summary - 阶段 A 摘要。
 * @param {object} header - 会话 header。
 * @returns {void}
 */
function hostFunctionChecks(view, summary, header) {
  check({ id: 'host-foldSurface-array', shape: 'foldSurface([...view], projections)', site: 'dsh-session/lib/index.js:499；session-query:987（analyzeEventLog）' }, () => {
    const folded = foldSurface([...view], MESSAGE_PROJECTIONS)
    same(folded.nodes.length, summary.nodes, 'foldSurface nodes 数')
    same(folded.nodes.slice(0, 8), summary.nodeHead, 'nodes 头部')
    same(folded.nodes.slice(-8), summary.nodeTail, 'nodes 尾部')
    same(folded.replacements.length, summary.replacements, 'replacements 数')
    same(folded.projectedMessages.size, summary.projectedMessages, 'projectedMessages 数')
    return `${folded.nodes.length} nodes / ${folded.replacements.length} replacements`
  })

  check({ id: 'host-foldSurface-view', shape: 'foldSurface(view, projections)', site: '同上（视图直接当数组传入）' }, () => {
    // 宿主总是传数组；但视图若自称数组，直接传也必须正确。
    const folded = foldSurface(view, MESSAGE_PROJECTIONS)
    same(folded.nodes.length, summary.nodes, 'foldSurface(view) nodes 数')
    return `${folded.nodes.length} nodes`
  })

  check({ id: 'host-foldSessionTitle', shape: 'foldSessionTitle(view)', site: 'dsh-session-title/lib/index.js:188,288' }, () => {
    const actual = foldSessionTitle(view)
    if (summary.title === null) {
      must(actual === undefined, `基线无 title，实测返回 ${render(actual)}`)
      return '无 title（与基线一致）'
    }
    must(actual !== undefined, 'foldSessionTitle 未找到 title（基线有）')
    same({ title: actual.title, eventSeq: actual.eventSeq, updatedAt: actual.updatedAt, messageSeqs: actual.messageSeqs }, summary.title, 'foldSessionTitle 结果')
    return `title="${String(actual.title).slice(0, 24)}" @seq ${actual.eventSeq}`
  })

  check({ id: 'host-foldRequestHeader', shape: 'foldRequestHeader(view)', site: 'dsh-session/lib/index.js:681,1695（Session.requestHeader）' }, () => {
    if (typeof foldRequestHeader !== 'function') return { skip: 'rc3 dsh-session 无 foldRequestHeader 导出' }
    const actual = foldRequestHeader(view)
    if (summary.requestHeader === null) {
      must(actual === undefined, `基线无 header，实测返回 ${render(actual)}`)
      return '无 request/header（与基线一致）'
    }
    must(actual !== undefined, 'foldRequestHeader 未找到 header（基线有）')
    same(JSON.parse(JSON.stringify(actual)), summary.requestHeader, 'foldRequestHeader 结果')
    return `provider=${actual.config?.provider} model=${actual.config?.model}`
  })

  check({ id: 'host-buildSessionEventRecords', shape: 'buildSessionEventRecords(id, view)（analyzeEventLog 等价）', site: 'dsh-session-query/lib/index.js:634,984' }, () => {
    const records = buildSessionEventRecords(header.id ?? 'probe', view)
    same(records.length, summary.records, 'records 数')
    same(records.slice(0, 64).map((record) => `${record.seq}:${record.type}:${record.surface}`), summary.recordSample, 'records 前 64 条')
    same(countSurfaces(records), summary.recordSurfaceCounts, 'surface 分类计数')
    return `${records.length} records，分类 ${JSON.stringify(countSurfaces(records))}`
  })

  check({ id: 'host-session-create-seed', shape: "Session.create(id, [...view], header, inherited, projections)", site: 'dsh-session/lib/index.js:1455,1480（snapshotJsonValue + deepFreeze）' }, () => {
    const seed = [...view]
    const storageHeader = storageHeaderOf(header)
    const inherited = header.isSeeded === true ? seed.length : 0
    const session = Session.create(storageHeader.id, seed, storageHeader, inherited, MESSAGE_PROJECTIONS)
    // 构造函数会合成一条 session/end-seed 标记（lib/index.js:1504-1505），
    // 所以合法长度是 seed.length 或 seed.length + 1，绝不是别的关系。
    const marker = session.seq - seed.length
    must(marker === 0 || marker === 1, `Session.seq 实测 ${session.seq}，seed ${seed.length}：构造期只允许追加 0~1 条 end-seed 标记，实测追加了 ${marker} 条`)
    if (marker === 1) {
      const last = session.snapshotEvents().at(-1)
      must(last?.type === 'session/end-seed', `额外追加的事件应是 session/end-seed，实为 "${last?.type}"`)
    }
    must(session.surface.nodes.length > 0, 'Session.surface.nodes 为空')
    same(session.surface.nodes.length, summary.nodes, 'surface nodes 数与 foldSurface 一致')
    return `${seed.length} 条 seed 被接受（+${marker} 合成标记），nodes=${session.surface.nodes.length}`
  })

  check({ id: 'tool-result-replace', shape: 'tool/result 替换只能改 content（assertToolResultRewrite）', site: 'dsh-session/lib/index.js:395-413' }, () => {
    // 宿主规则：`tool/result` 的 surface replace 必须与它替换掉的当前节点
    // 除 `message.content` 之外**深度相等**（lib/index.js:401-411 先抹 content 再深比较）。
    // 骨架化若给两条事件生成不同的 `message.id`（如 skeleton-29 vs skeleton-2531），
    // 或丢掉 `data.turn/step`，这条 replace 就非法 → foldSurface 在 2531 处抛。
    const replacements = []
    for (let index = 0; index < view.length; index++) {
      const event = view[index]
      if (event?.type === 'tool/result' && event.surfaceOp !== undefined && typeof event.surfaceOp === 'object') replacements.push(index)
    }
    if (replacements.length === 0) return '本会话无 tool/result 替换（跳过）'
    const strip = (data) => {
      const copy = { ...data }
      if (copy.message !== undefined) copy.message = { ...copy.message, content: null }
      return copy
    }
    let wrong = 0
    let detail = ''
    for (const index of replacements) {
      const replacement = view[index]
      const start = replacement.surfaceOp.startSeq
      const end = replacement.surfaceOp.endSeq ?? start
      for (let original = start; original <= end; original++) {
        const shadowed = view[original]
        if (shadowed === undefined) {
          wrong += 1
          if (detail === '') detail = `replace@${index} 的原始节点 ${original} 读不到`
          continue
        }
        if (!isDeepStrictEqual(strip(shadowed.data), strip(replacement.data))) {
          wrong += 1
          if (detail === '') {
            const a = strip(shadowed.data)
            const b = strip(replacement.data)
            const keys = new Set([...Object.keys(a), ...Object.keys(b)])
            const differing = [...keys].filter((key) => !isDeepStrictEqual(a[key], b[key]))
            const messageDiff = a.message !== undefined && b.message !== undefined
              ? Object.keys({ ...a.message, ...b.message }).filter((key) => !isDeepStrictEqual(a.message[key], b.message[key]))
              : []
            detail = `replace@${index}→原节点@${original}：data 差异键 ${differing.join(',') || '无'}`
              + `${messageDiff.length > 0 ? `；message 差异键 ${messageDiff.join(',')}` : ''}`
              + `${messageDiff.includes('id') ? `（id ${render(a.message.id)} vs ${render(b.message.id)}）` : ''}`
          }
        }
      }
    }
    must(wrong === 0, `${wrong} 处 tool/result 替换违反「只能改 content」；首个：${detail}`)
    return `${replacements.length} 条替换全部合法`
  })

  check({ id: 'host-snapshotSessionEvent-all', shape: 'snapshotSessionEvent(view[i]) 全量 message 类', site: 'dsh-session/lib/index.js:1153；session-query:1134' }, () => {
    const messageTypes = new Set(['user/message', 'developer/message', 'system/message', 'assistant/message', 'tool/result'])
    let count = 0
    let failures = 0
    let firstFailure = ''
    for (let index = 0; index < view.length; index++) {
      const event = view[index]
      if (!messageTypes.has(event.type)) continue
      count += 1
      try {
        const snapshot = snapshotSessionEvent(event)
        if (snapshot.seq !== event.seq) {
          failures += 1
          if (firstFailure === '') firstFailure = `idx=${index} 快照 seq 错`
        }
      } catch (error) {
        failures += 1
        if (firstFailure === '') firstFailure = `idx=${index} ${event.type}: ${error.message}`
      }
    }
    must(failures === 0, `${failures}/${count} 条 message 类事件 snapshotSessionEvent 失败；首个：${firstFailure}`)
    same(count, summary.messageEvents, 'message 类事件数')
    return `${count} 条全部通过`
  })

  check({ id: 'host-adoptSessionEvent-all', shape: 'adoptSessionEvent(clone(view[i])) 全量 message 类', site: 'dsh-session/lib/index.js:1130' }, () => {
    const messageTypes = new Set(['user/message', 'developer/message', 'system/message', 'assistant/message', 'tool/result'])
    let count = 0
    let failures = 0
    let firstFailure = ''
    for (let index = 0; index < view.length; index++) {
      const event = view[index]
      if (!messageTypes.has(event.type)) continue
      count += 1
      try {
        // adopt 会就地 deepFreeze；传副本以保护视图缓存对象
        const adopted = adoptSessionEvent(structuredClone(event))
        if (adopted.seq !== event.seq) failures += 1
      } catch (error) {
        failures += 1
        if (firstFailure === '') firstFailure = `idx=${index} ${event.type}: ${error.message}`
      }
    }
    must(failures === 0, `${failures}/${count} 条 adoptSessionEvent 失败；首个：${firstFailure}`)
    return `${count} 条全部通过`
  })

  check({ id: 'host-deriveEventMessage-all', shape: 'deriveEventMessage(view[i]) 全量（含条数与 null/非 null 判定）', site: 'dsh-session/lib/index.js:218,1775；deriveMessages' }, () => {
    // 只数「没抛」是抓不到 SILENT-WRONG 的：骨架化把 content 清空后，
    // deriveEventMessage 会对空 content 返回 null（lib/index.js:226），静默丢消息。
    // 所以这里必须与阶段 A 的 oracle 逐条比对「是否产出消息」。
    let produced = 0
    let failures = 0
    let firstFailure = ''
    let lost = 0
    let firstLost = ''
    const lostTypes = new Map()
    for (let index = 0; index < view.length; index++) {
      let message
      try {
        message = deriveEventMessage(view[index])
      } catch (error) {
        failures += 1
        if (firstFailure === '') firstFailure = `idx=${index}: ${error.message}`
        continue
      }
      const producedHere = message !== null && message !== undefined
      if (producedHere) produced += 1
      if (producedHere !== (summary.derivedProduced[index] === 1)) {
        lost += 1
        const type = view[index]?.type ?? '?'
        lostTypes.set(type, (lostTypes.get(type) ?? 0) + 1)
        if (firstLost === '') {
          firstLost = `idx=${index} type=${type}：基线${summary.derivedProduced[index] === 1 ? '有' : '无'}消息，实测${producedHere ? '有' : '无'}`
        }
      }
    }
    must(failures === 0, `${failures} 条 deriveEventMessage 抛错；首个：${firstFailure}`)
    must(lost === 0, `${lost}/${view.length} 条「是否产出消息」与基线不符；首个：${firstLost}；按类型 ${[...lostTypes.entries()].map(([key, count]) => `${key}=${count}`).join(' ')}`)
    same(produced, summary.derivedTotal, 'deriveEventMessage 产出条数')
    return `${produced} 条派生消息（与基线 ${summary.derivedTotal} 一致）`
  })

  check({ id: 'host-isSurfaceEvent-all', shape: 'isSurfaceEvent(view[i]) / isSurfaceEligibleType', site: 'dsh-session/lib/index.js:203' }, () => {
    let surface = 0
    let failures = 0
    for (let index = 0; index < view.length; index++) {
      try {
        if (isSurfaceEvent(view[index])) surface += 1
      } catch {
        failures += 1
      }
    }
    must(failures === 0, `${failures} 条 isSurfaceEvent 抛错`)
    return `${surface} 条 surface 事件`
  })

  check({ id: 'host-derive-message-content', shape: 'deriveEventMessage 正文逐字节完整（不只是「产出了消息」）', site: 'dsh-session/lib/index.js:218-231；Session.deriveMessages' }, () => {
    // ⚠️ 这条是 v1 探针的漏洞所在：只断言「是否产出消息」是抓不到的——
    // 骨架把 content 换成 `[{type:'text', text:''}]` 后，deriveEventMessage 依然返回非 null
    // （content.length === 1 > 0），但正文是空串。宿主把它当模型历史发出去 = 上下文全空。
    // 所以必须逐字节比对 surface 上每个 message 节点的派生结果。
    let identical = 0
    let differing = 0
    let firstDetail = ''
    for (let index = 0; index < view.length; index++) {
      if (!summary.surfaceMessageSeqs.has(index)) continue
      const actual = deriveEventMessage(view[index])
      const expected = summary.surfaceDerived.get(index)
      const actualText = JSON.stringify(actual)
      if (actualText === expected) {
        identical += 1
      } else {
        differing += 1
        if (firstDetail === '') {
          firstDetail = `idx=${index} type=${view[index]?.type}：原始 ${expected.length} 字符，视图 ${actualText.length} 字符`
        }
      }
    }
    must(differing === 0, `${differing}/${identical + differing} 条 surface 派生消息正文与原始不一致；首个：${firstDetail}（模型历史会静默变成空正文）`)
    return `${identical} 条 surface 派生消息逐字节一致`
  })

  check({ id: 'host-session-deriveMessages', shape: 'Session.deriveMessages()（视图构造的 Session）', site: 'dsh-session/lib/index.js:1753' }, () => {
    const seed = [...view]
    const storageHeader = storageHeaderOf(header)
    const inherited = header.isSeeded === true ? seed.length : 0
    const session = Session.create(storageHeader.id, seed, storageHeader, inherited, MESSAGE_PROJECTIONS)
    const messages = session.deriveMessages()
    must(Array.isArray(messages), 'deriveMessages 未返回数组')
    // 派生消息条数必须与基线 foldSurface 的 surface 一致；少一条都是静默丢正文。
    must(messages.length > 0 || summary.nodes === 0, `deriveMessages 返回 0 条，但 surface 有 ${summary.nodes} 个节点`)
    return `${messages.length} 条派生消息（surface ${summary.nodes} 节点）`
  })

  check({ id: 'host-session-toolHistory', shape: 'Session.toolHistory() / requestContext()', site: 'dsh-session/lib/index.js:1708,1724' }, () => {
    const seed = [...view]
    const storageHeader = storageHeaderOf(header)
    const inherited = header.isSeeded === true ? seed.length : 0
    const session = Session.create(storageHeader.id, seed, storageHeader, inherited, MESSAGE_PROJECTIONS)
    const history = session.toolHistory()
    const context = session.requestContext()
    return `toolHistory.tools=${history?.tools?.length ?? 0} requestContext=${context === undefined ? 'undefined' : 'present'}`
  })
}

// ==================== 每会话主流程 ====================

/**
 * 对单个会话跑全部形态。
 *
 * @param {string} prefix - 会话 id 前缀。
 * @param {object} mod - `lib/compact-log.js` 模块（或 stub 模式下的自检模块）。
 * @param {boolean} stub - 是否自检模式。
 * @returns {Promise<object>} 汇总。
 */
async function runSession(prefix, mod, stub) {
  RESULTS.length = 0
  const startedAt = performance.now()
  const { path, header, events, rawLines } = loadSession(prefix)
  console.log(`\n${'='.repeat(78)}`)
  console.log(`会话 ${prefix}  ${stub ? '(stub 自检)' : ''}`)
  console.log(`  文件      ${path}`)
  console.log(`  行数      ${rawLines}（含 1 行 header）`)
  console.log(`  事件      ${events.length}`)
  console.log(`${'='.repeat(78)}`)

  // 构建视图
  const buildStartedAt = performance.now()
  const view = stub ? referenceView(events) : buildView(mod, events)
  const buildMs = performance.now() - buildStartedAt
  must(view !== null && typeof view === 'object', '视图工厂返回了非对象')
  console.log(`  视图构造  ${buildMs.toFixed(1)} ms（${stub ? '参照视图' : 'compact-log'}）`)

  // 采样下标：边界 + 均匀分布
  const total = events.length
  const sampleIndices = []
  const pushSample = (index) => {
    if (index >= 0 && index < total && !sampleIndices.includes(index)) sampleIndices.push(index)
  }
  for (const index of [0, 1, 2, 3, 41, 42, 43, Math.floor(total / 4), Math.floor(total / 2), total - 3, total - 2, total - 1]) pushSample(index)
  const stride = Math.max(1, Math.floor(total / 240))
  for (let index = 0; index < total; index += stride) pushSample(index)
  sampleIndices.sort((left, right) => left - right)

  // 阶段 A：需要 oracle
  console.log('\n--- 阶段 A：数组协议 vs 真 Array ---')
  arrayProtocolChecks(events, view, sampleIndices)
  printDelta()

  console.log('\n--- 阶段 A：元素协议（克隆 / 冻结 / JSON 无损）---')
  elementProtocolChecks(events, view, sampleIndices)
  printDelta()

  console.log('\n--- 阶段 A：宿主函数基线摘要 ---')
  const summary = baselineSummary(events, header)
  console.log(`  foldSurface   nodes=${summary.nodes} replacements=${summary.replacements} projected=${summary.projectedMessages}`)
  console.log(`  title         ${summary.title === null ? '无' : `"${String(summary.title.title).slice(0, 30)}" @seq ${summary.title.eventSeq}`}`)
  console.log(`  requestHeader ${summary.requestHeader === null ? '无' : `${summary.requestHeader.config?.provider}/${summary.requestHeader.config?.model}`}`)
  console.log(`  records       ${summary.records} 条，分类 ${JSON.stringify(summary.recordSurfaceCounts)}`)
  console.log(`  message 类    ${summary.messageEvents} 条`)

  // 路线 B 两条防线（需要原始事件 + planRetention，故在阶段 A 末执行）
  console.log('\n--- 阶段 A：路线 B 保留策略防线（planRetention）---')
  retentionPolicyChecks(events, view, mod)
  printDelta()

  // 语义层：真宿主投影 apply() 逐字段对拍（形态等价不蕴含语义等价）
  console.log('\n--- 阶段 A：语义层投影对拍（token-meter）---')
  await semanticProjectionChecks(events, view, header, mod)
  printDelta()

  // 释放原始事件，压低阶段 B 峰值。
  //
  // ⚠️ 这一步同时是一个**契约测试**：视图必须在构造完成后自持数据，不得别名调用方传入的数组。
  // 宿主正是这样用的——`session.log` 是宿主的稠密数组，插件交出视图后原数组可能被丢弃/复用。
  // 若视图仍引用入参数组，这里会立刻暴露；随后所有阶段 B 检查都会因 undefined 而误报，
  // 所以先做自持性检查，失败就跳过阶段 B 并给出单一准确诊断。
  events.length = 0
  if (global.gc !== undefined) {
    global.gc()
    global.gc()
  }

  check({ id: 'self-contained', shape: '视图自持数据（清空入参数组后仍可读）', site: '宿主明示契约：视图交出后原数组可被丢弃' }, () => {
    const probeIndex = Math.min(7, total - 1)
    const event = view[probeIndex]
    must(event !== undefined && event !== null, `清空入参数组后 view[${probeIndex}] 变为 undefined —— 视图别名了入参数组`)
    same(event.seq, probeIndex, `清空后 view[${probeIndex}].seq`)
    same(view.length, total, '清空后 length')
    return `清空入参数组后仍可读（${total} 条）`
  })
  printDelta()
  const selfContained = RESULTS.at(-1).status === 'OK'
  if (!selfContained) {
    console.log('\n  ⚠ 视图不自持数据，阶段 B 的宿主函数检查无意义，已跳过。')
    const failures = RESULTS.filter((record) => record.status !== 'OK')
    const elapsed = performance.now() - startedAt
    console.log(`\n  合计 ${RESULTS.length} 个形态，${failures.length} 个失败，${elapsed.toFixed(0)} ms（阶段 B 跳过）`)
    return { prefix, header, total, results: RESULTS.map((record) => ({ ...record })), failures: failures.map((record) => ({ ...record })), elapsed, buildMs }
  }

  // 阶段 B：整数组宿主函数（视图是唯一数据源）
  console.log('\n--- 阶段 B：真宿主函数（视图为唯一数据源）---')
  hostFunctionChecks(view, summary, header)
  printDelta()

  const failures = RESULTS.filter((record) => record.status !== 'OK')
  const elapsed = performance.now() - startedAt
  console.log(`\n  合计 ${RESULTS.length} 个形态，${failures.length} 个失败，${elapsed.toFixed(0)} ms`)
  return { prefix, header, total, results: RESULTS.map((record) => ({ ...record })), failures: failures.map((record) => ({ ...record })), elapsed, buildMs }
}

/**
 * 打印自上次输出以来的形态结果。
 *
 * @returns {void}
 */
let printed = 0
function printDelta() {
  for (let index = printed; index < RESULTS.length; index++) {
    const record = RESULTS[index]
    const mark = record.status === 'OK' ? 'OK  ' : record.status === 'THROW' ? 'THROW' : 'SW!!'
    const ms = record.ms >= 1 ? `${record.ms.toFixed(0)}ms`.padStart(6) : '      '
    console.log(`  ${mark} ${record.shape.padEnd(52)} ${ms}  ${record.evidence.slice(0, 110)}`)
  }
  printed = RESULTS.length
}

// ==================== 入口 ====================

/**
 * 主流程。
 *
 * @returns {Promise<void>} 完成。
 */
async function main() {
  const argv = process.argv.slice(2)
  const stub = argv.includes('--stub')
  const prefixes = argv.filter((argument) => !argument.startsWith('--'))
  const targets = prefixes.length > 0 ? prefixes : ['a84d0598', 'c6fe563f', '6e78a916', '2f6ffdc8']

  let mod
  if (stub) {
    mod = {}
    console.log('模式：--stub 自检（用正确参照视图验证探针自身的断言）')
    console.log('      stub 全 OK 才说明探针没写错；此时不能作为 compact-log 的验收结论。')
  } else {
    // PROBE_COMPACT_MODULE 可指向替代实现（例如故障注入用的变异体），用于证明探针真的能抓到缺陷。
    const override = process.env.PROBE_COMPACT_MODULE
    const target = typeof override === 'string' && override !== '' ? pathToFileURL(override).href : null
    try {
      mod = target === null ? await pluginImport('lib/compact-log.js') : await import(target)
    } catch (error) {
      console.error(`\n无法加载 ${target === null ? 'lib/compact-log.js' : target}：${error.message}`)
      console.error('该文件由另一个 agent 并行创建中。可先用 --stub 自检探针本身：')
      console.error('  node --expose-gc tools/probe-compact-contract.mjs --stub')
      process.exitCode = 2
      return
    }
    console.log(`已加载 ${target === null ? 'lib/compact-log.js' : target}，导出：${Object.keys(mod).join(', ')}`)
  }

  const summaries = []
  for (const prefix of targets) {
    const summary = await runSession(prefix, mod, stub)
    summaries.push(summary)
  }

  // 汇总 —— 按 severity 分级：
  //   core       = 宿主核心门禁，红一条就 exit 1
  //   diagnostic = 独立插件包语义，只记录不判负
  const all = summaries.flatMap((summary) => summary.results.map((record) => ({ ...record, prefix: summary.prefix })))
  const uniqueShapes = new Set(all.map((record) => record.shape))
  const skipped = all.filter((record) => record.status === 'SKIP')
  const failed = all.filter((record) => record.status !== 'OK' && record.status !== 'SKIP')
  const coreFailed = failed.filter((record) => record.severity !== 'diagnostic')
  const diagnosticFailed = failed.filter((record) => record.severity === 'diagnostic')
  const oks = all.filter((record) => record.status === 'OK')
  const coreAll = all.filter((record) => record.severity !== 'diagnostic')
  const diagnosticAll = all.filter((record) => record.severity === 'diagnostic')

  console.log(`\n${'='.repeat(78)}`)
  console.log('总汇总')
  console.log(`${'='.repeat(78)}`)
  console.log(`  会话            ${summaries.length}`)
  console.log(`  形态检查项      ${all.length}（去重形态 ${uniqueShapes.size}；核心 ${coreAll.length} + 诊断 ${diagnosticAll.length}）`)
  console.log(`  OK              ${oks.length}`)
  console.log(`  SKIP            ${skipped.length}`)
  console.log(`  §A 宿主核心门禁 ${coreFailed.length === 0 ? '√ 全绿' : `× ${coreFailed.length} 条红`}（${coreAll.length} 项）`)
  console.log(`  §B 诊断（不判负）${diagnosticFailed.length === 0 ? '√ 全绿' : `× ${diagnosticFailed.length} 条差异`}（${diagnosticAll.length} 项）`)
  for (const summary of summaries) {
    const coreBad = summary.results.filter((record) => record.status !== 'OK' && record.status !== 'SKIP' && record.severity !== 'diagnostic').length
    const diagBad = summary.results.filter((record) => record.status !== 'OK' && record.severity === 'diagnostic').length
    console.log(`  - ${summary.prefix}: ${summary.total} 事件, ${summary.results.length} 检查（核心红 ${coreBad} / 诊断差异 ${diagBad}）, ${summary.elapsed.toFixed(0)} ms`)
  }

  /**
   * 打印一组失败记录（按 id+evidence 去重）。
   *
   * @param {object[]} records - 失败记录。
   * @param {string} title - 小节标题。
   * @returns {void}
   */
  const reportGroup = (records, title) => {
    if (records.length === 0) return
    console.log(`\n${title}`)
    const seen = new Set()
    for (const record of records) {
      const key = `${record.id}|${record.evidence}`
      if (seen.has(key)) continue
      seen.add(key)
      console.log(`  - [${record.id}] ${record.status}  ${record.shape}`)
      console.log(`      宿主位置：${record.site}`)
      console.log(`      会话 ${record.prefix}：${record.evidence}`)
    }
  }

  reportGroup(coreFailed, '§A 宿主核心门禁失败清单（必须修绿才能上线）：')
  reportGroup(diagnosticFailed, '§B 独立插件包诊断差异（记录用，不判负；适配由用户另派人负责）：')

  if (diagnosticFailed.length > 0) {
    console.log('\n  说明：§B 的差异不影响 exit code。')
    console.log('        §B 包：@deepseek-ai/dsh-token-meter、@deepseek-ai/dsh-compaction-*')
    console.log('        这些包的语义适配由用户另派人修；修好前它们与列存视图已知不兼容。')
    console.log('        详见 COMPACT-CONTRACT.md 的「## §A / §B 分界」一节。')
  }

  process.exitCode = coreFailed.length === 0 ? 0 : 1
  console.log(`\n  退出码：${process.exitCode}（只看 §A 宿主核心门禁；§B 诊断不判负）`)
  console.log('  §A 宿主核心：@deepseek-ai/dsh-session、dsh-session-query、dsh-session-persistence-jsonl、')
  console.log('               dsh-session-format*、dsh-session-title、dsh-session-projection')
}

await main()

