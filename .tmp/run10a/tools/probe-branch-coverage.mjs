#!/usr/bin/env node
/**
 * tools/probe-branch-coverage.mjs — 「拒绝 / 降级」分支的**点着**探针（一期：3 组 9 条）。
 *
 *     node tools/probe-branch-coverage.mjs
 *
 * ## 为什么要有它
 *
 * 上一轮同类探针想一口气覆盖 20+ 条分支，结果一处失败就整场崩、既看不出哪条没实现、
 * 也分不清「功能没写」和「夹具没造对」。这一期只做 **3 组**，每组都**独立可跑**：
 * 任何一条失败只影响它自己那一行，其余照常出结论。
 *
 * ## 覆盖表（本文件只做这 9 条）
 *
 * | # | 分支 | 触发 | 断言（码原文） |
 * |---|---|---|---|
 * | 1a | deny 路由：session-sync 放行口 | 栈含 `readSession`(deny) + `session-sync`(allow) | `SFP-SHELL-ROUTE-OVERRIDE … reason=session-sync`，且宿主 open **未被调用** |
 * | 1b | deny 路由：导出仍 deny | 栈含 `readSession` + `session-sync` + `session-log-export` | `SHELLDECODE-DENY …`，**无** OVERRIDE，宿主 open 被调用 1 次 |
 * | 1c | deny 路由：skillActivity 仍 deny | 栈含 `readSession` + `session-sync` + `skillActivity` | 同 1b（skillActivity 不给例外口） |
 * | 2a | 弱证据 + `seq < prefixLength` | `registerCompactRecord({prefixLength})` + 空正文 | `isLegitEmptyWithoutShellEvidence=false` + `SFP-WRITE-WEAK-SHELL-GUARD` |
 * | 2b | 尾部真身 + 空正文（index 侧收据） | 同 2a 但 seq 落在前缀外 | `SFP-WRITE-LEGIT-EMPTY-INDEX`（index.js 的 repair 内） |
 * | 2c | 尾部真身 + 空正文（拍在写盘口） | `rehydrateForWrite` + 盘上同样为空 | 不拒批（`dropped=0`）+ `SFP-WRITE-LEGIT-EMPTY` |
 * | 2d | `data.__sfpShell` 壳 | `rehydrateForWrite` | 拒批（`ok:false`）+ `SFP-WRITE-SHELL-REFUSED` |
 * | 3a | 惰性事件：只读 `.type` | packed 前缀列 stale → snapshot 里是惰性事件 | 遍历 `.type/.seq` 后 `rangeRead` 调用数 = **0** |
 * | 3b | 惰性事件：访问 `.data` | 同上，读第 1 个惰性事件的 `.data` | `rangeRead` **恰好 1 次**且覆盖多个 seq（批量，不是 N 次单条） |
 * | 3c | 惰性事件：物化失败 | `rangeRead` 全部失败 | `.data` getter **抛错**且 `error.code = SFP-LAZY-EVENT-MATERIALIZE-FAIL`（不是返回 undefined） |
 *
 * ## 硬规矩
 *
 * 1. **不许放宽断言**：期望写的是哪个码，就必须看到那个码；看不到 → FAIL，
 *    并在实测栏写清原因（「功能未实现」/「离线不可达」/「夹具没造出来」）。
 * 2. 未实现 / 离线不可达的分支**如实 FAIL**，不拿相近的码冒充。
 * 3. 全部状态进程内构造：`DSH_HOME` 强制指向临时目录（index.js 的 diag 文件落到那里），
 *    `USERPROFILE`/`HOME` 也指到临时目录 —— 不读 `~/.dsh`、不启动 DSH、不碰真会话。
 * 4. 退出码：全 PASS → 0；任何 FAIL → 1。
 *
 * ## 输出格式（每条一行）
 *
 *     PASS 分支名 | 期望=… | 实测=…（含码/警告原文）
 *     ===== PASS n/m =====
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ==================== 模块解析 + 隔离 ====================

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(HERE, '..')
const libUrl = (rel) => pathToFileURL(join(PLUGIN_ROOT, rel)).href

/** 隔离根：`DSH_HOME`（index.js 的 diag 文件）也落在里面。 */
const TMP = mkdtempSync(join(tmpdir(), 'sfp-branch-probe-'))
const DSH_HOME = join(TMP, 'dsh-home')
mkdirSync(DSH_HOME, { recursive: true })
process.env.DSH_HOME = DSH_HOME
// 绝不让探针任何路径解析到真实 ~/.dsh（除非显式要求）。
if (process.env.SFP_PROBE_REAL_HOME !== '1') {
  process.env.USERPROFILE = join(TMP, 'home')
  process.env.HOME = join(TMP, 'home')
  mkdirSync(join(TMP, 'home'), { recursive: true })
}
const INDEX_DIAG_FILE = join(DSH_HOME, 'session-firstpaint.log')

/** 宿主 `@deepseek-ai` 目录（第 3 组要真 Session / LLM 消息工厂）。 */
const HOST_ROOT = (process.env.DSH_HOST_MODULES ?? join(
  process.env.LOCALAPPDATA ?? '',
  'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh',
  'node_modules', '@deepseek-ai',
)).replace(/\\/gu, '/')
const hostUrl = (rel) => pathToFileURL(join(HOST_ROOT, rel)).href

// ==================== 输出 / 断言 ====================

const say = (text = '') => console.log(text)
const oneLine = (value, limit = 320) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit)

const results = []
function section(title) {
  say('')
  say(`=== ${title} ===`)
}

/**
 * 记录一条分支并打印 `PASS/FAIL 分支名 | 期望 | 实测 | 证据`。
 *
 * @param {string} name - 分支名。
 * @param {boolean} ok - 是否通过。
 * @param {string} expect - 期望（含码原文）。
 * @param {string} actual - 实测（含码原文）。
 * @param {string} [evidence] - 附加证据（首行 diag / 计数）。
 * @returns {boolean} `ok`。
 */
function check(name, ok, expect, actual, evidence) {
  results.push({ name, ok })
  say(`  ${ok ? 'PASS' : 'FAIL'} ${name} | 期望=${expect} | 实测=${actual}${evidence === undefined ? '' : ` | ${evidence}`}`)
  return ok
}

/** 从一段文本里挑出命中 `pattern` 的原文行。 */
function lineWith(text, pattern) {
  const line = String(text ?? '').split('\n').find((item) => pattern.test(item))
  return line === undefined ? '（无）' : oneLine(line)
}

/** 轮询 index.js 的 diag 文件直到出现 `pattern`（或超时）。 */
async function waitIndexDiag(pattern, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let text = ''
    try {
      text = readFileSync(INDEX_DIAG_FILE, 'utf8')
    } catch {
      text = ''
    }
    if (pattern.test(text) || Date.now() >= deadline) return text
    await new Promise((resolve) => { setTimeout(resolve, 50) })
  }
}

/** 读 index.js 的 diag 文件（不存在返回空串）。 */
function readIndexDiag() {
  try {
    return readFileSync(INDEX_DIAG_FILE, 'utf8')
  } catch {
    return ''
  }
}

// ==========================================================================
// 组 1：deny 路由三分支（lib/profile.js：timedOpen → routeOf → logRouteOnce）
//
// 判定输入是**整条调用栈的文本**（`routeTextOf` 只剥 cordis 帧）。所以按用户给的
// 构造方式：在 %TEMP% 下建**对应名字的模块**，让栈里出现该 token。
//
// 三层链：`readSession/mod.mjs`（DENY）→ `<token>/mod.mjs` → `<token2>/mod.mjs` → `host.open`。
// 每个模块文件路径本身就带 token，最稳（不依赖 V8 怎么给对象字面量方法命名）。
// ==========================================================================

/** 累计写入的临时模块个数（每次用例用独立路径，避免 ESM 缓存串味）。 */
let stackModuleSeq = 0

/**
 * 造一条「栈上带 token」的调用链：`tokens` 依次调用，最后一层调 `host.open(id,'read')`。
 *
 * @param {string[]} tokens - 需要出现在栈里的 token（按调用顺序，最外层在前）。
 * @returns {Promise<(host: object, id: string) => Promise<unknown>>} 调用入口。
 */
async function makeStackChain(tokens) {
  const build = join(TMP, 'stack-modules', `case-${(stackModuleSeq += 1)}`)
  /** 第 i 层模块的导出函数名与它要调的下一层。 */
  const modules = []
  for (let index = 0; index < tokens.length; index += 1) {
    const dir = join(build, tokens[index])
    mkdirSync(dir, { recursive: true })
    const next = index + 1 < tokens.length
      ? `import { call as nextCall } from ${JSON.stringify(pathToFileURL(join(build, tokens[index + 1], 'mod.mjs')).href)}`
      : ''
    const body = index + 1 < tokens.length
      ? `export async function call(host, id) { return await nextCall(host, id) }`
      : `export async function call(host, id) { return await host.open(id, 'read') }`
    const file = join(dir, 'mod.mjs')
    writeFileSync(file, `${next}\n${body}\n`, 'utf8')
    modules.push(file)
  }
  const entry = await import(pathToFileURL(modules[0]).href)
  return async (host, id) => await entry.call(host, id)
}

/**
 * 跑一个路由用例（每个用例一份全新 profile 模块实例：routeLog/routeCache 都是模块级）。
 *
 * @param {string} label - 用例标签。
 * @param {string[]} tokens - 栈上要出现的 token。
 * @returns {Promise<{ diagText: string, hostOpenCalls: number, shellDecodeCalls: number, error: string }>}
 */
async function runRouteCase(label, tokens) {
  const profile = await import(`${libUrl('lib/profile.js')}?route=${label}`)
  const lines = []
  let hostOpenCalls = 0
  let shellDecodeCalls = 0
  const id = `route-${label}`

  class FakePersistence {
    async open(sessionId, access) {
      hostOpenCalls += 1
      return { id: sessionId, access, async read() { return { eventState: 'shared-frozen', events: [] } }, async close() {} }
    }

    findLog(sessionId) {
      // 壳路由只需要一个「存在的路径」；真解码由下面的 shellDecode 桩提供。
      return { sourcePath: join(TMP, `${id}.v4.jsonl.zstd`), currentPath: join(TMP, `${id}.v4.jsonl.zstd`), sourceVersion: 4, id: sessionId }
    }
  }

  const persistence = new FakePersistence()
  const stop = profile.installProfile({
    persistence,
    diag: (line) => { lines.push(String(line)) },
    // 阈值给极大值：PROFILE-OPEN 不刷屏，本组只看路由码。
    thresholdMs: 10_000_000,
    shellDecode: async () => {
      shellDecodeCalls += 1
      return {
        shell: [{ type: 'user/message', seq: 0, time: 1, data: { id: 'shell-0', role: 'user', source: { kind: 'user' }, content: [] } }],
        header: { version: 4, id, createdAt: 1, cwd: 'C:\\probe', isSeeded: false },
        inherited: 0,
      }
    },
  })

  let error = ''
  try {
    const invoke = await makeStackChain(tokens)
    await invoke(persistence, id)
  } catch (thrown) {
    error = oneLine(thrown?.message ?? thrown, 200)
  } finally {
    try {
      stop()
    } catch {
      // 已卸载
    }
  }
  return { diagText: lines.join('\n'), hostOpenCalls, shellDecodeCalls, error }
}

async function probeDenyRoutes() {
  section('组 1：deny 路由三分支（profile.js shellRouteOf / timedOpen）')

  // 1a. DENY(readSession) + ALLOW(session-sync)，无导出、无 skillActivity → 例外口放行壳
  const sync = await runRouteCase('1a-sync', ['readSession', 'session-sync'])
  check(
    '1a 栈含 session-sync → 放行壳',
    /SFP-SHELL-ROUTE-OVERRIDE/u.test(sync.diagText)
      && /reason=session-sync/u.test(sync.diagText)
      && sync.hostOpenCalls === 0
      && sync.shellDecodeCalls === 1,
    'SFP-SHELL-ROUTE-OVERRIDE … reason=session-sync；宿主 open 0 次；shellDecode 1 次',
    `宿主open=${sync.hostOpenCalls} 次；shellDecode=${sync.shellDecodeCalls} 次；${lineWith(sync.diagText, /SFP-SHELL-ROUTE-OVERRIDE/u)}`,
    sync.error === '' ? undefined : `抛错=${sync.error}`,
  )

  // 1b. DENY + ALLOW + TRUE_EXPORT(session-log-export) → 导出优先，仍 deny
  const exported = await runRouteCase('1b-export', ['readSession', 'session-sync', 'session-log-export'])
  check(
    '1b 栈含 session-log-export → 仍 deny（TRUE_EXPORT 压过 session-sync）',
    /SHELLDECODE-DENY/u.test(exported.diagText)
      && !/SFP-SHELL-ROUTE-OVERRIDE/u.test(exported.diagText)
      && exported.hostOpenCalls === 1
      && exported.shellDecodeCalls === 0,
    'SHELLDECODE-DENY …；无 OVERRIDE；宿主 open 1 次；shellDecode 0 次',
    `宿主open=${exported.hostOpenCalls} 次；shellDecode=${exported.shellDecodeCalls} 次；`
    + `${lineWith(exported.diagText, /SHELLDECODE-DENY/u)}`,
    exported.error === '' ? undefined : `抛错=${exported.error}`,
  )

  // 1c. DENY + ALLOW + skillActivity → mnemon 要读正文，保持 deny
  const skill = await runRouteCase('1c-skill', ['readSession', 'session-sync', 'skillActivity'])
  check(
    '1c 栈含 skillActivity → 仍 deny（例外口不覆盖读正文的调用方）',
    /SHELLDECODE-DENY/u.test(skill.diagText)
      && !/SFP-SHELL-ROUTE-OVERRIDE/u.test(skill.diagText)
      && skill.hostOpenCalls === 1
      && skill.shellDecodeCalls === 0,
    'SHELLDECODE-DENY …；无 OVERRIDE；宿主 open 1 次；shellDecode 0 次',
    `宿主open=${skill.hostOpenCalls} 次；shellDecode=${skill.shellDecodeCalls} 次；`
    + `${lineWith(skill.diagText, /SHELLDECODE-DENY/u)}`,
    skill.error === '' ? undefined : `抛错=${skill.error}`,
  )
}

// ==========================================================================
// 组 2：写盘三态（合法空正文 / 弱证据前缀 / __sfpShell 壳）
// ==========================================================================

/** 一条「尾部真身 + 合法空正文」的用户消息（无标记、无合成 id、无壳证据以外的形状）。 */
function legitEmptyEvent(seq) {
  return {
    type: 'user/message',
    seq,
    time: 1_760_000_000_000 + seq,
    data: { id: `real-empty-${seq}`, role: 'user', source: { kind: 'user' }, content: [] },
  }
}

/** 一条带 `data.__sfpShell` 的壳（packed-shell 的跨克隆壳标记）。 */
function markedShellEvent(seq) {
  return {
    type: 'user/message',
    seq,
    time: 1_760_000_000_000 + seq,
    data: { id: `shell-${seq}`, role: 'user', source: { kind: 'user' }, content: [], __sfpShell: true },
  }
}

async function probeWritePath() {
  section('组 2：写盘三态（弱证据前缀 / 合法空正文 / __sfpShell 壳）')

  const indexMod = await import(libUrl('index.js'))
  const { registerCompactRecord, releaseCompactForId } = await import(libUrl('lib/compact-view.js'))

  // ---- 2a 弱证据 + seq < prefixLength → 仍判壳（index.js 导出函数 + 真 diag 文件）----
  //
  // 弱证据来自「空 content」（`payload-emptied:data.content`）。`prefixLength` 来自
  // `compactWriteHint`，用 `registerCompactRecord` 注册一条列存记录即可（生产里由
  // windowed-log 的列存接管登记）。seq=3 < prefixLength=10 ⇒ 落在「可能被壳化的前缀」。
  const weakId = 'probe-weak-prefix'
  registerCompactRecord({ sessionId: weakId, prefixLength: 10, inheritedCount: 0, session: {} }, undefined)
  const weakVerdict = indexMod.isLegitEmptyWithoutShellEvidence(legitEmptyEvent(3), weakId)
  const weakScan = indexMod.findFirstShellSkippingLegitEmpty([legitEmptyEvent(3)], weakId)
  const weakDiagText = await waitIndexDiag(/SFP-WRITE-WEAK-SHELL-GUARD/u)
  check(
    '2a 弱证据 + seq<prefixLength → 仍判壳（拒批口径）',
    weakVerdict === false
      && weakScan.shell !== undefined
      && /SFP-WRITE-WEAK-SHELL-GUARD/u.test(weakDiagText),
    'isLegitEmptyWithoutShellEvidence=false；整批复检找到壳；SFP-WRITE-WEAK-SHELL-GUARD',
    `返回=${String(weakVerdict)}；批检shell=${weakScan.shell === undefined ? 'none' : weakScan.shell.reason}；`
    + lineWith(weakDiagText, /SFP-WRITE-WEAK-SHELL-GUARD/u),
  )

  // ---- 2b 尾部真身 + 空正文 → index.js 侧收据 SFP-WRITE-LEGIT-EMPTY-INDEX ----
  //
  // 决策层先确认「同样一条事件，seq 落到前缀外就判合法空正文」；然后看收据码。
  // 收据码只在 index.js 的 persistBatch/materialize guard（`repair`，apply 内、未导出）
  // 里由 `logLegitEmptyIndex` 打出 —— 离线探针不加载全插件时**触达不到**。
  const tailVerdict = indexMod.isLegitEmptyWithoutShellEvidence(legitEmptyEvent(99), weakId)
  const tailScan = indexMod.findFirstShellSkippingLegitEmpty([legitEmptyEvent(99)], weakId)
  const indexDiag = readIndexDiag()
  check(
    '2b 尾部真身 + 空正文 → 判合法空正文（index.js 决策层）',
    tailVerdict === true && tailScan.shell === undefined
      && tailScan.legitEmptySeqs.length === 1 && tailScan.legitEmptySeqs[0] === 99,
    'isLegitEmptyWithoutShellEvidence=true；legitEmptySeqs=[99]；无 shell',
    `返回=${String(tailVerdict)}；legitEmptySeqs=[${tailScan.legitEmptySeqs.join(',')}]；`
    + `shell=${tailScan.shell === undefined ? 'none' : tailScan.shell.reason}`,
  )
  check(
    '2b2 收据码 SFP-WRITE-LEGIT-EMPTY-INDEX',
    /SFP-WRITE-LEGIT-EMPTY-INDEX/u.test(indexDiag),
    'SFP-WRITE-LEGIT-EMPTY-INDEX 出现在 diag',
    lineWith(indexDiag, /SFP-WRITE-LEGIT-EMPTY-INDEX/u),
    '功能已实现（index.js:logLegitEmptyIndex），但唯一调用点在 index.js 的 persistBatch guard（apply() 内、未导出）；'
    + '离线探针不加载全插件 → 触达不到。同一分支拍在写盘口的等价证据见 2c（SFP-WRITE-LEGIT-EMPTY）',
  )
  releaseCompactForId(weakId)

  // ---- 2c/2d windowed-log.rehydrateForWrite（index.js 生产写盘 guard 的直接调用点）----
  const { installWindowedLog } = await import(libUrl('lib/windowed-log.js'))
  const { markSkeleton } = await import(libUrl('lib/slim-events.js'))
  const writeLines = []
  /** 盘上真身：rangeRead 用的表（sourceId → seq → 事件）。 */
  const diskBySession = new Map()
  const rangeRead = (sessionLike, from, to) => {
    const table = diskBySession.get(sessionLike?.id)
    if (table === undefined) return []
    const out = []
    for (let seq = from; seq < to; seq += 1) {
      const hit = table.get(seq)
      if (hit !== undefined) out.push(JSON.parse(JSON.stringify(hit)))
    }
    return out
  }
  class FakeStore {
    prepare() {
      throw new Error('probe 不调用 prepare（写盘分支只需要 rehydrateForWrite）')
    }
  }
  const handle = installWindowedLog({
    sessions: new FakeStore(),
    enabled: true,
    diag: (line) => { writeLines.push(String(line)) },
    rangeRead,
    keepFloorEvents: 300,
    fastRestore: false,
    packedShell: false,
  })

  // 2c 合法空正文：盘上同样为空 ⇒ 放行，不拒批。
  const legitSeq = 7
  const legitSource = 'probe-src-legit'
  diskBySession.set(legitSource, new Map([[legitSeq, legitEmptyEvent(legitSeq)]]))
  const legitResult = handle.rehydrateForWrite(
    'probe-dst-legit',
    [markSkeleton(legitEmptyEvent(legitSeq), legitSource)],
    {},
  )
  const writeDiag1 = writeLines.join('\n')
  check(
    '2c 尾部真身 + 空正文 → 写盘成功（不拒批）',
    legitResult !== undefined && legitResult.ok !== false && legitResult.dropped === 0
      && /SFP-WRITE-LEGIT-EMPTY/u.test(writeDiag1),
    'rehydrateForWrite 返回 dropped=0（ok!==false）且 SFP-WRITE-LEGIT-EMPTY',
    `返回=${oneLine(JSON.stringify(legitResult), 200)}；${lineWith(writeDiag1, /SFP-WRITE-LEGIT-EMPTY/u)}`,
  )

  // 2d `__sfpShell` 壳：强证据（跨克隆壳标记）**应当**整批拒绝。
  //
  // 注意本基线（14eca4b）的分层：`SFP-WRITE-SHELL-REFUSED` 只由
  // `lib/windowed-log.js:rehydrateForWrite` 在 `isWritableUnacceptable` 判不可接受时打；
  // 而写侧允许「legacy 强证据」（`allowLegacyStrong:true`），`shell-marker` 不属于
  // 合成指纹（`synthetic-id`/`time-zero`）→ 当盘上那份**同组同缺陷**时不构成拒批理由。
  // 真正的 `__sfpShell` 拒批在 `index.js` 的 persistBatch guard（apply 内、未导出）。
  writeLines.length = 0
  const shellSeq = 9
  const shellSource = 'probe-src-shell'
  diskBySession.set(shellSource, new Map([[shellSeq, markedShellEvent(shellSeq)]]))
  const shellResult = handle.rehydrateForWrite(
    'probe-dst-shell',
    [markSkeleton(markedShellEvent(shellSeq), shellSource)],
    {},
  )
  const writeDiag2 = writeLines.join('\n')
  check(
    '2d data.__sfpShell 壳 → 拒批',
    shellResult !== undefined && shellResult.ok === false
      && /SFP-WRITE-SHELL-REFUSED/u.test(writeDiag2),
    'rehydrateForWrite 返回 {ok:false} 且 SFP-WRITE-SHELL-REFUSED（或 WRITEGUARD-REJECT）',
    `返回=${oneLine(JSON.stringify(shellResult), 240)}；${lineWith(writeDiag2, /SFP-WRITE-SHELL-REFUSED/u)}`,
    '该层（windowed-log 写侧）把 `__sfpShell` 当 legacy 强证据放行；'
    + '`__sfpShell` 的拒批判定在 index.js 的 persistBatch guard（apply() 内、未导出）→ 离线触达不到。'
    + '不是夹具问题：同一事件在 index.js 决策层 isLegitEmptyWithoutShellEvidence 返回 false（见 2a 同判据）',
  )
  try {
    handle.stop()
  } catch {
    // 已停
  }
}

// ==========================================================================
// 组 3：惰性事件两态（lib/windowed-log.js：packed 前缀 + data getter）
// ==========================================================================

/**
 * 合成一个 packed 夹具：前缀全是可壳化的 turn/step（≥MIN_EVENTS=3000），
 * 尾部是真实消息（surface 节点 → boundary）。
 *
 * @returns {Promise<{ Session: object, events: object[] }>} 宿主 Session 类与事件数组。
 */
async function buildPackedFixture() {
  const { Session } = await import(hostUrl('dsh-session/lib/index.js'))
  const LLM = await import(hostUrl('dsh-llm/lib/index.js'))
  const events = []
  const push = (type, data, extra) => {
    events.push(JSON.parse(JSON.stringify({
      type, seq: events.length, time: 1_760_000_000_000 + events.length, data, ...(extra ?? {}),
    })))
    return events.length - 1
  }
  // 前缀：620 轮 × 5 条 = 3100 条，全部可壳化。
  //
  // 其中**故意插入 4 条不可壳化的 `turn/end`（缺 `reason`）**：`packed-shell.shellAt`
  // 对「turn/end 缺 reasonKind」返回 `undefined`（宁可回退真身也不造 `{}`），于是这几个
  // 前缀 seq 在快照里走**惰性事件**（`type`/`time` 零读盘来自列，`data` 是 getter）。
  // 4 条连续 ⇒ 一次合并读就能覆盖，用来验证「不是 N 次单条读」。
  let lazyAnchor = -1
  for (let turn = 1; turn <= 620; turn += 1) {
    push('turn/start', { turn })
    if (turn === 1) {
      for (let index = 0; index < 4; index += 1) {
        // 缺 reason 的 turn/end：壳化不了（不可忠实表达），但列里仍有 type/time。
        if (lazyAnchor === -1) lazyAnchor = events.length
        push('turn/end', { turn })
      }
    }
    push('step/start', { turn, step: 1 })
    push('step/end', { turn, step: 1 })
    push('step/start', { turn, step: 2 })
    push('step/end', { turn, step: 2 })
    if (turn > 1) push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  // 读面：40 轮真实消息（surface 节点决定 boundary）。
  for (let index = 0; index < 40; index += 1) {
    const turn = 621 + index
    push('turn/start', { turn })
    push('step/start', { turn, step: 30 })
    push('user/message', LLM.createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `probe prompt ${turn}` }],
    }), { surfaceOp: 'append' })
    push('assistant/message', {
      turn,
      step: 30,
      message: LLM.createAssistantMessage({
        content: [{ type: 'text', text: `probe answer ${turn}` }],
        source: { provider: 'probe-provider', model: 'probe-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 30 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  push('session/end-seed', {})
  return { Session, events }
}

/**
 * 造一个「前缀是惰性事件」的会话：packed 列壳判据打成 stale ⇒ 前缀 seq 走惰性事件。
 *
 * @param {object} options - `{ fixture, failReads, spans }` 读盘开关与调用记录。
 * @returns {{ session: object, handle: object, total: number, lazySeqs: number[], snapshot: object[] }}
 */
async function buildLazySession({ fixture, failReads, spans }) {
  const { Session, events } = fixture
  const { compactRecordOfSession } = await import(libUrl('lib/compact-view.js'))
  const { installWindowedLog } = await import(libUrl('lib/windowed-log.js'))
  const diagLines = []
  const rangeRead = (sessionLike, from, to) => {
    spans.push({ from, to, id: sessionLike?.id })
    if (failReads() === true) throw new Error('probe: rangeRead 强制失败')
    const out = []
    for (let seq = from; seq < to; seq += 1) {
      const hit = events[seq]
      if (hit !== undefined) out.push(JSON.parse(JSON.stringify(hit)))
    }
    return out
  }
  class PackedStore {
    prepare(id) {
      return Session.create(id, JSON.parse(JSON.stringify(events)))
    }
  }
  const store = new PackedStore()
  const handle = installWindowedLog({
    sessions: store,
    enabled: true,
    diag: (line) => { diagLines.push(String(line)) },
    rangeRead,
    keepFloorEvents: 300,
    fastRestore: false,
    packedShell: true,
  })
  const session = store.prepare('probe-lazy')
  const total = session.log.length
  const record = compactRecordOfSession(session)
  // 列壳判据 stale：`columnShellOf` 立刻返回 undefined → 前缀 seq 造惰性事件。
  if (record?.store !== undefined) {
    if (typeof record.store.markColumnsStale === 'function') record.store.markColumnsStale()
    else record.store.columnsStale = true
  }
  const snapshot = session.snapshotEvents(0, total)
  const LAZY_EVENT = Symbol.for('dsh.sessionFirstpaint.lazyEvent')
  const lazySeqs = []
  for (let seq = 0; seq < snapshot.length; seq += 1) {
    const event = snapshot[seq]
    if (event !== null && typeof event === 'object' && event[LAZY_EVENT] !== undefined) lazySeqs.push(seq)
  }
  return { session, handle, total, lazySeqs, snapshot, diagLines }
}

async function probeLazyEvents() {
  section('组 3：惰性事件两态（只读 .type 不读盘 / 访问 .data 一次批量读 / 物化失败必须抛）')

  let fixture
  try {
    fixture = await buildPackedFixture()
  } catch (thrown) {
    check('3 惰性事件夹具', false, '合成 packed 会话', `夹具构造失败：${oneLine(thrown?.message ?? thrown, 240)}`)
    return
  }

  // ---- 3a/3b 正常态：只读 .type 零读盘；访问 .data 触发**一次批量读** ----
  {
    const spans = []
    let failing = false
    let built
    try {
      built = await buildLazySession({ fixture, failReads: () => failing, spans })
    } catch (thrown) {
      check('3a 惰性事件构造', false, 'packed prepare + 惰性事件',
        `准备失败：${oneLine(thrown?.message ?? thrown, 240)}`)
      check('3b 惰性事件批量读', false, 'rangeRead 恰好 1 次', '未执行（夹具失败）')
      return
    }
    const { session, handle, lazySeqs, snapshot } = built
    if (lazySeqs.length === 0) {
      check('3a 只读 .type 不读盘', false, 'rangeRead=0', '夹具没造出惰性事件')
      check('3b 访问 .data 一次批量读', false, 'rangeRead 恰好 1 次', '夹具没造出惰性事件')
      try { handle.stop() } catch { /* 已停 */ }
      return
    }

    // 3a：只遍历 .type / .seq / .time —— **不许**读盘。
    spans.length = 0
    let typeWalk = 0
    for (const event of snapshot) {
      void event.type
      void event.seq
      void event.time
      typeWalk += 1
    }
    check(
      '3a 只遍历 .type → rangeRead = 0',
      spans.length === 0,
      'rangeRead 调用 0 次',
      `rangeRead 调用 ${spans.length} 次（遍历 ${typeWalk} 条，惰性 ${lazySeqs.length} 条）`,
    )

    // 3b：读第一条惰性事件的 .data —— 应当触发**一次**覆盖多 seq 的批量读。
    spans.length = 0
    const firstSeq = lazySeqs[0]
    let dataError = ''
    let dataRead = false
    try {
      const data = session.log[firstSeq].data
      dataRead = data !== undefined
    } catch (thrown) {
      dataError = oneLine(thrown?.message ?? thrown, 240)
    }
    const batchSpan = spans.length === 1 ? spans[0].to - spans[0].from : 0
    check(
      '3b 访问 .data → 触发一次批量读（不是 N 次单条）',
      dataError === '' && dataRead && spans.length === 1 && batchSpan > 1,
      `rangeRead 恰好 1 次且跨度 > 1（惰性 ${lazySeqs.length} 条）`,
      `rangeRead ${spans.length} 次；span=${spans.length === 1 ? `[${spans[0].from},${spans[0].to})` : JSON.stringify(spans)}；`
      + `读 seq=${firstSeq}${dataError === '' ? '' : `；抛错=${dataError}`}`,
      `惰性事件数=${lazySeqs.length}，前缀已全部覆盖在一段里`,
    )
    try { handle.stop() } catch { /* 已停 */ }
  }

  // ---- 3c 失败态：区间读全失败 → .data getter 必须**抛**带码错误（不是返回 undefined） ----
  {
    const spans = []
    let failing = true // 从第一次读就失败
    let built
    try {
      built = await buildLazySession({ fixture, failReads: () => failing, spans })
    } catch (thrown) {
      check('3c 惰性事件物化失败必须抛', false, '抛 SFP-LAZY-EVENT-MATERIALIZE-FAIL',
        `准备失败：${oneLine(thrown?.message ?? thrown, 240)}`)
      return
    }
    const { session, handle, lazySeqs } = built
    if (lazySeqs.length === 0) {
      check('3c 惰性事件物化失败必须抛', false, '抛 SFP-LAZY-EVENT-MATERIALIZE-FAIL', '夹具没造出惰性事件')
      try { handle.stop() } catch { /* 已停 */ }
      return
    }
    spans.length = 0
    // 把容器读也打断：惰性事件的物化有「批量读 → 单条区间读 → 容器 log[seq]」三层兜底，
    // 只让 rangeRead 失败时容器仍可能给出真身（那就没有「物化失败」可测）。这里把容器侧
    // 的 prefix 读也弄成不可用，模拟「区间读与容器都读不到」的真实故障。
    const containerReads = []
    const proxyLog = new Proxy(session.log, {
      get(target, prop, receiver) {
        const numeric = typeof prop === 'string' && /^\\d+$/u.test(prop)
        if (numeric) { containerReads.push(Number(prop)); throw new Error('probe: container unreadable') }
        return Reflect.get(target, prop, receiver)
      },
    })
    session.log = proxyLog
    let thrownValue
    let returnedUndefined = false
    try {
      const data = session.log[lazySeqs[0]].data
      returnedUndefined = data === undefined
    } catch (thrown) {
      thrownValue = thrown
    }
    const code = thrownValue?.code ?? ''
    const message = oneLine(thrownValue?.message ?? '', 260)
    check(
      '3c 强制物化失败 → throw SFP-LAZY-EVENT-MATERIALIZE-FAIL（不是返回 undefined）',
      thrownValue !== undefined
        && code === 'SFP-LAZY-EVENT-MATERIALIZE-FAIL'
        && /SFP-LAZY-EVENT-MATERIALIZE-FAIL/u.test(message),
      'error.code === SFP-LAZY-EVENT-MATERIALIZE-FAIL 且 message 含该码（data getter 抛错）',
      thrownValue === undefined
        ? `未抛错（返回 undefined=${String(returnedUndefined)}）`
        : `code=${code}；${message}`,
      `rangeRead 尝试 ${spans.length} 次（全失败）；惰性事件数=${lazySeqs.length}`,
    )
    try { handle.stop() } catch { /* 已停 */ }
  }
}

// ==========================================================================
// 主流程
// ==========================================================================

async function main() {
  say('=== dsh-session-firstpaint 分支覆盖探针（一期：3 组 / 9 条）===')
  say(`插件根 ${PLUGIN_ROOT}`)
  say(`宿主根 ${HOST_ROOT}`)
  say(`隔离根 ${TMP}（DSH_HOME 指到这里，不碰真 ~/.dsh）`)
  if (!existsSync(HOST_ROOT)) {
    say(`\n宿主模块根不存在：${HOST_ROOT}`)
    say('用 DSH_HOST_MODULES=<DSH>/resources/app/dsh/node_modules/@deepseek-ai 指定')
    check('环境预检：宿主模块根', false, '存在', '不存在')
    return finish()
  }

  await probeDenyRoutes()
  await probeWritePath()
  await probeLazyEvents()
  return finish()

  /** 汇总。 */
  function finish() {
    const passed = results.filter((item) => item.ok).length
    const failed = results.filter((item) => !item.ok)
    say('')
    if (failed.length > 0) {
      say('失败分支：')
      for (const item of failed) say(`  - ${item.name}`)
    }
    say(`===== PASS ${passed}/${results.length} =====`)
    return failed.length === 0 && results.length > 0 ? 0 : 1
  }
}

try {
  process.exitCode = await main()
} finally {
  // 临时目录（含 stack-modules / dsh-home / 各种副本）一律清掉。
  try {
    rmSync(TMP, { recursive: true, force: true })
  } catch {
    // 清理失败不影响判定
  }
}


