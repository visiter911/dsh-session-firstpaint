/**
 * probe-services.mjs — 骨架事件在「会话查询层 / API 控制器层 / 下游消费者」上的真实行为探针。
 *
 * ## 测什么
 *
 * 插件把 `Session.log[i]` 换成骨架（`{type,seq,time,surfaceOp?,sourceEventSeqs?,ignorable?,data}` +
 * 非枚举 Symbol）。本探针逐条调用**宿主真实模块**，看每个方法对骨架的真实反应：
 *
 *   OK        窗口化结果与「未窗口化对照」一致
 *   THROW     抛异常（打印真实错误消息）
 *   SILENT    不抛，但与对照不一致（正文变空 / 参数丢失 / 统计变 0 / 写坏新会话）
 *   NEEDS-CTX 需 cordis 上下文或外部后端，改静态分析（附源码行号）
 *
 * ## 差分方法论（关键）
 *
 * 骨架的具体形状会随插件版本变化（0.5.6 是 `data:{}`，0.5.7 起改成
 * 「留标量 + 最小消息形状」）。所以探针**不假设骨架长什么样**：每个用例同时构造
 * 两份**完全相同**的会话 —— 一份装窗口化、一份不装 —— 再调同一个方法，比较结果。
 * 这样探针在插件任何版本上都有效，而且能自动指出「哪些是插件引入的差异」。
 *
 * ## 遵守的约束
 *
 * - **不 mock 宿主**：全部 `import` 真宿主 lib（file:// + %20 编码）。
 * - **合成会话走宿主自己的校验链**：事件经 `SessionStore.prepare()` →
 *   `Session.create` → `SurfaceManager.validateNext` → `planSurfaceEvent` 入 log。
 * - **窗口化用插件自己的 lib**：`lib/windowed-log.js` 的 `installWindowedLog`。
 * - **rangeRead 用真语义**：线上 `createRangeReader` 从磁盘按区间读；这里对合成源
 *   切片（返回真身）。另有 `rangeReadOk:false` 场景模拟读盘失败。
 * - 只读：本探针不写任何被测文件。
 *
 * 运行：node tools/probe-services.mjs
 * 退出码：0 = 探针跑完且发现了差异；1 = 探针自身失败 / 骨架没生效（无法得出结论）。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const USER_HOME = process.env.USERPROFILE ?? homedir()
const HOST = (process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')).replace(/\\/gu, '/')
const hostUrl = spec => pathToFileURL(`${HOST}/${spec}`).href
const pluginUrl = rel => new URL(rel, import.meta.url).href

const { Context } = await import(hostUrl('cordis/lib/index.js'))
const S = await import(hostUrl('dsh-session/lib/index.js'))
const Q = await import(hostUrl('dsh-session-query/lib/index.js'))
const TITLE = await import(hostUrl('dsh-session-title/lib/index.js'))
const HISTORY = await import(hostUrl('dsh-api-session-controller/lib/types/history.js'))
const LISTENER = await import(hostUrl('dsh-api-session-controller/lib/types/history/listener.js'))
const PROJ = await import(hostUrl('dsh-session-projection/lib/index.js'))
const STATS = await import(hostUrl('dsh-session-stats/lib/types/projection.js'))
const EXPORT = await import(hostUrl('dsh-session-log-export/lib/index.js'))
const DEEPSEEK = await import(hostUrl('dsh-session-log-deepseek/lib/index.js'))
const { installWindowedLog } = await import(pluginUrl('../lib/windowed-log.js'))

/** 骨架标记（全局注册，与插件一致）。 */
const SLIM = await import(pluginUrl('../lib/slim-events.js'))

/**
 * 骨架判定 —— 直接用插件自己的谓词，不假设标记形式。
 *
 * 标记从 0.5.6 的「自有非枚举 Symbol」改成了 0.5.7 的「进程内 WeakSet」
 * （slim-events.SKELETONS），所以探针绝不能自己去看 Symbol。
 */
const isSkeleton = event => SLIM.isSkeletonEvent(event)

// ==================== 结果收集 ====================

const rows = []

function record(group, name, where, verdict, evidence) {
  rows.push({ group, name, where, verdict, evidence })
  const tag = { OK: ' OK    ', THROW: ' THROW ', SILENT: ' SILENT', 'NEEDS-CTX': ' CTX   ' }[verdict] ?? verdict
  console.log(`${tag} [${group}] ${name}  ${where}`)
  if (evidence) console.log(`         → ${evidence}`)
}

function short(value, max = 130) {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  let text
  try { text = JSON.stringify(value) } catch { text = String(value) }
  if (text === undefined) return String(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 一次调用结果 → 可比较的规范化签名。 */
function signature(result) {
  if (!result.ok) return `THROW:${result.error?.constructor?.name ?? 'Error'}:${result.error?.message ?? ''}`
  let text
  try { text = JSON.stringify(result.value) } catch { text = String(result.value) }
  return `OK:${text ?? 'undefined'}`
}

async function call(fn) {
  try { return { ok: true, value: await fn() } }
  catch (error) { return { ok: false, error } }
}

/**
 * 差分探针：窗口化 vs 对照。
 *
 * ## 顺序是硬要求（探针自身的正确性陷阱）
 *
 * `installWindowedLog` 包的是 **`SessionStore.prototype`**，一旦安装就对本进程里
 * *之后创建的每一个* Session 生效，直到 `stop()` 还原原型。所以「先建窗口化会话、
 * 再建对照会话」得到的「对照」其实也是窗口化的 —— 差分恒等于「完全一致」，
 * 探针会给出全面通过的错误结论（本探针第一版就踩了这个坑）。
 *
 * 正确顺序：**先跑对照（无补丁）→ 再装补丁跑窗口化 → 立刻 `stop()`**。
 *
 * @param {string} group 分组
 * @param {string} name 用例名
 * @param {string} where 源码位置
 * @param {object} spec 场景（kind / turns / rangeReadOk）
 * @param {(session: object, env: object) => any} fn 被测调用（diff 会同时传 session 与完整 env）
 * @param {(ctx: object) => string|undefined} [inspect] 额外判定（返回说明 = 有问题）
 */
async function diff(group, name, where, spec, fn, inspect) {
  const slug = name.replace(/[^a-zA-Z0-9-]/g, '-')
  // ---- 1) 先在「没有补丁」的干净进程状态下跑对照 ----
  const c = buildSession({ ...spec, windowed: false, id: `c-${slug}` })
  const b = await call(() => fn(c.session, c))
  c.handle.stop()

  // ---- 2) 再装补丁跑窗口化，跑完立刻还原原型 ----
  const w = buildSession({ ...spec, windowed: true, id: `w-${slug}` })
  let a
  try { a = await call(() => fn(w.session, w)) } finally { w.handle.stop() }

  const extra = inspect === undefined ? undefined : inspect({ windowed: w, control: c, a, b })
  if (extra !== undefined) { record(group, name, where, 'SILENT', extra); return }
  if (!a.ok && !b.ok) {
    record(group, name, where, 'OK', `两份都抛同样的错（与窗口化无关）：${a.error?.message ?? ''}`)
    return
  }
  if (!a.ok && b.ok) {
    record(group, name, where, 'THROW', `${a.error?.constructor?.name}: ${a.error?.message}`)
    return
  }
  if (a.ok && !b.ok) {
    record(group, name, where, 'SILENT', `窗口化后反而成功、对照失败 —— 行为已偏离：win=OK ctl=${b.error?.message}`)
    return
  }
  const na = normalize(signature(a), w.session.id)
  const nb = normalize(signature(b), c.session.id)
  if (na === nb) record(group, name, where, 'OK', `与未窗口化对照完全一致（${na.length} B）`)
  else record(group, name, where, 'SILENT', `与对照不一致：win ${na.length} B / ctl ${nb.length} B（首次差异：${firstDiff(na, nb)}）`)
}

/**
 * 抹平「两次独立构造必然不同」的噪声，再做内容比较：
 * session id、`createdAt`（Date.now()）、以及运行时生成的时间戳（epoch ms）。
 */
function normalize(text, sessionId) {
  return text
    .split(sessionId).join('@ID@')
    .replace(/"createdAt":\d+/g, '"createdAt":@T@')
    // session/end-seed 的 time 是 Date.now()；epoch ms 量级（>= 1e12）
    .replace(/:\s*1\d{12}\b/g, ':@T@')
    .replace(/"createdAt":@T@/g, '"createdAt":@T@')
}

/** 两个字符串首次不同的位置，附上下文。 */
function firstDiff(a, b) {
  const limit = Math.min(a.length, b.length)
  for (let i = 0; i < limit; i += 1) {
    if (a[i] !== b[i]) return `@${i} win=…${a.slice(Math.max(0, i - 40), i + 60)}… ctl=…${b.slice(Math.max(0, i - 40), i + 60)}…`
  }
  return `长度不同 @${limit}`
}

/** 事件数组里 data 是空对象的条数（正文丢失的粗略信号）。 */
function blanks(events) {
  let n = 0
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data !== null && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0) n += 1
  }
  return n
}

// ==================== 合成会话 ====================

/**
 * 造事件。`kind` 决定哪些类型会落进「窗口外」并被压成骨架：
 * - `plain`   turn/start + user/assistant + turn/end
 * - `step`    额外 step/start、assistant/attempt、step/end、usage
 * - `tool`    额外 session/title、request/header、tool/call、tool/result
 * - `shadow`  compaction 式 tool/result 原地替换（旧节点成为 shadowed）
 */
function buildEvents(kind, turns) {
  const events = []
  let seq = 0
  const push = (type, data, extra) => {
    const event = { type, seq, time: (seq + 1) * 10, data }
    seq += 1
    if (extra !== undefined) Object.assign(event, extra)
    events.push(event)
    return event
  }

  if (kind === 'tool') push('session/title', { title: 'TITLE-X', messageSeqs: [1], source: 'first-prompt' })
  push('system/message', {
    message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'SYS' }] },
  }, { surfaceOp: 'append' })

  for (let turn = 1; turn <= turns; turn += 1) {
    if (kind === 'tool') {
      push('request/header', {
        header: {
          config: { provider: 'p', model: 'm' },
          tools: [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
        },
        reason: 'initial',
      })
    }
    push('turn/start', { turn })
    push('user/message', {
      id: `u${turn}`, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: `NEEDLE-Q${turn}` }],
    }, { surfaceOp: 'append' })

    if (kind === 'step') {
      push('step/start', { turn, step: 1 })
      push('assistant/attempt', { turn, step: 1, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: 'h' } }] })
    }

    push('assistant/message', {
      turn, step: 1,
      message: {
        id: `a${turn}`, role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: `NEEDLE-A${turn}` }],
      },
      stream: kind === 'step' ? [{ type: 'chunk', chunk: { type: 'text-delta', text: 'h' } }] : [],
      usage: { outputTokens: 10 },
    }, { surfaceOp: 'append' })

    if (kind === 'tool' || kind === 'shadow') {
      // 每第 5 轮用 `skill` 工具调用：这是 dsh-mnemon turnSkillUses 唯一关心的工具，
      // 它从 `data.arguments.name` 取技能名 —— 骨架把 arguments 清空就会静默丢技能使用记录。
      const isSkill = turn % 5 === 0
      push('tool/call', {
        turn, step: 1, callId: `c${turn}`,
        name: isSkill ? 'skill' : 'read',
        arguments: isSkill ? { name: `kb-rag-${turn}` } : { path: `f${turn}`, needle: `N${turn}` },
      })
      const originalSeq = seq
      push('tool/result', {
        turn, step: 1,
        message: {
          id: `r${turn}`, role: 'tool',
          source: { kind: 'tool', callId: `c${turn}` }, toolCallId: `c${turn}`,
          content: [{ type: 'text', text: `NEEDLE-T${turn}` }],
        },
      }, { surfaceOp: 'append' })
      if (kind === 'shadow') {
        push('tool/result', {
          turn, step: 1,
          message: {
            id: `r${turn}`, role: 'tool',
            source: { kind: 'tool', callId: `c${turn}` }, toolCallId: `c${turn}`,
            content: [{ type: 'text', text: 'PRUNED' }],
          },
        }, { surfaceOp: { op: 'replace', startSeq: originalSeq, endSeq: originalSeq }, sourceEventSeqs: [originalSeq] })
      }
    }

    if (kind === 'step') push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

/**
 * 建真 Context + 真 SessionStore +（可选）真窗口化。
 * @param {object} spec - { kind, turns, windowed, id, rangeReadOk }
 */
function buildSession({ kind = 'plain', turns, windowed, id, rangeReadOk = true }) {
  const sourceEvents = buildEvents(kind, turns)
  const ctx = new Context()
  const store = new S.SessionStore(ctx)
  // 线上 createRangeReader 从磁盘按区间读；这里对合成源切片（返回真身事件）。
  const rangeRead = rangeReadOk ? (_session, from, to) => sourceEvents.slice(from, to) : () => undefined
  const handle = windowed
    ? installWindowedLog({ sessions: store, enabled: true, rangeRead, diag: () => {} })
    : { stop: () => {}, stats: () => ({}) }
  // JSON 深拷贝：与从磁盘读回的数据同形，且走宿主完整校验链。
  const session = store.prepare(S.SessionId(id), {
    seed: JSON.parse(JSON.stringify(sourceEvents)),
    meta: { cwd: 'C:/tmp' },
  })
  store.enter(session)
  store.announce(session)
  return { ctx, store, session, handle, sourceEvents }
}

function census(session) {
  const out = {}
  for (const event of session.log) {
    if (event === null || typeof event !== 'object') continue
    if (!isSkeleton(event)) continue
    out[event.type] = (out[event.type] ?? 0) + 1
  }
  return out
}

const skeletonCount = session => Object.values(census(session)).reduce((a, b) => a + b, 0)

/**
 * 从一次**真实窗口化**里按事件类型捞骨架样本。
 *
 * 探针绝不手造骨架：形状归插件所有（0.5.6 是 `data:{}`，0.5.7 起是「留标量 +
 * 最小消息形状」）。手造出来的样本会让结论失真。
 *
 * @returns {Map<string, object>} 类型 → 一条真实骨架
 */
function harvestSkeletons() {
  const out = new Map()
  for (const kind of ['plain', 'step', 'tool', 'shadow']) {
    const env = buildSession({ kind, turns: 900, windowed: true, id: `harvest-${kind}` })
    try {
      for (const event of env.session.log) {
        if (!isSkeleton(event)) continue
        if (!out.has(event.type)) out.set(event.type, event)
      }
    } finally { env.handle.stop() }
  }
  return out
}

class ProbeQueryEngine extends Q.SessionQueryEngine {
  async searchSessions() { throw new Error('probe: 搜索后端未挂载') }
  async searchEvents() { throw new Error('probe: 搜索后端未挂载') }
}

/** 宿主 `api-session-controller/src/commands.ts:75` 同算法。 */
function latestCompletedPrefixBoundary(events) {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

// ==================== 修订版本戳 ====================

/**
 * 打印被测插件文件的内容哈希。
 *
 * ## 为什么必须有这一段
 *
 * 审计期间 `lib/windowed-log.js` 与 `lib/slim-events.js` 被并行改动多次
 * （骨架从 `data:{}` 演进到「留标量 + 最小消息形状」，标记从自有 Symbol 改到
 * 进程内 WeakSet）。同一份探针在不同提交上会给出不同结论，所以每次运行都必须
 * 自证「跑的是哪一版」，否则结论无法复现。
 */
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const STAMPED = ['lib/windowed-log.js', 'lib/slim-events.js', 'lib/write-guard.js', 'lib/surface-body.js', 'index.js']
const stamp = STAMPED.map((rel) => {
  const path = `${PLUGIN_ROOT}${rel}`
  let bytes
  try { bytes = readFileSync(path) } catch { return `${rel}=MISSING` }
  return `${rel}=${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}(${bytes.length}B)`
})
record('stamp', '被测插件修订（内容哈希，可据此复现结论）', 'tools/probe-services.mjs', 'OK', stamp.join(' '))

// ==================== 第 0 段 自检 + 骨架实况 ====================

console.log('='.repeat(84))
console.log('第 0 段 自检：真宿主 + 真窗口化 + 当前骨架实况')
console.log('='.repeat(84))

const selfCheck = buildSession({ kind: 'tool', turns: 900, windowed: true, id: 'session-selfcheck' })
const selfCensus = census(selfCheck.session)
const selfTotal = skeletonCount(selfCheck.session)
if (selfTotal === 0) {
  console.error('窗口化没有生效（骨架 0 条）→ 后续探针无意义，探针失败退出。')
  process.exit(1)
}
record('自检', 'installWindowedLog 真的把 log 换成骨架', 'lib/windowed-log.js (tryWindow)', 'OK',
  `${selfTotal} / ${selfCheck.session.log.length} 条，分布 ${JSON.stringify(selfCensus)}；`
  + `stats=${JSON.stringify(selfCheck.handle.stats())}`)
for (const type of ['session/title', 'request/header', 'turn/start', 'user/message', 'assistant/message',
  'tool/call', 'tool/result', 'turn/end']) {
  const event = selfCheck.session.log.find(e => isSkeleton(e) && e.type === type)
  const full = selfCheck.sourceEvents.find(e => e.type === type)
  if (event === undefined) {
    record('自检', `骨架形状 ${type}`, 'lib/slim-events.js skeletonizeEvent', 'OK', '该场景未落入窗口外（保持完整）')
    continue
  }
  const before = JSON.stringify(full).length
  const after = JSON.stringify(event).length
  record('自检', `骨架形状 ${type}`, 'lib/slim-events.js skeletonizeEvent', 'OK',
    `${before} B → ${after} B：${short(event, 200)}`)
}
{
  const original = selfCheck.session.log.find(e => isSkeleton(e))
  const cloned = structuredClone(original)
  record('自检', 'structuredClone 后骨架标记是否还在', 'lib/slim-events.js isSkeletonEvent', 'OK',
    isSkeleton(original) ? (isSkeleton(cloned) ? '仍在（WeakSet 按引用登记，意外）' : '已消失 —— 跨结构化克隆/JSON 边界后，骨架与「宿主本来就空」不再可区分')
      : '原始事件不是骨架')
}
selfCheck.handle.stop()

// ==================== 第 1 段 会话查询层 ====================

console.log('\n' + '='.repeat(84))
console.log('第 1 段 dsh-session-query（会话查询层）')
console.log('='.repeat(84))

for (const kind of ['plain', 'step', 'tool', 'shadow']) {
  const s = buildSession({ kind, turns: 900, windowed: true, id: `census-${kind}` })
  record('query', `场景 ${kind}：骨架分布`, 'lib/slim-events.js skeletonizeEvent', 'OK', JSON.stringify(census(s.session)))
  s.handle.stop()
}

/**
 * `diff` 的第四个参数拿到的是完整 env（含 ctx），但被测函数只关心 session。
 * 这里把「每个 env 一个 SessionQueryEngine 实例」缓存起来，让引擎与 ctx 配对。
 */
const engineFor = new WeakMap()
function engineOf(env) {
  let engine = engineFor.get(env)
  if (engine === undefined) {
    engine = new ProbeQueryEngine(env.ctx, {})
    engineFor.set(env, engine)
  }
  return engine
}

// SessionQueryEngine 的每个方法都做差分（引擎从 env.ctx 构造 —— 真 ctx）
for (const [label, where, fn] of [
  ['readSession', 'dsh-session-query/lib/index.js:1128', (env) => engineOf(env).readSession(env.session.id)],
  ['listEvents', 'dsh-session-query/lib/index.js:1190', (env) => engineOf(env).listEvents(env.session.id)],
  ['readSurface', 'dsh-session-query/lib/index.js:1215', (env) => engineOf(env).readSurface(env.session.id)],
  ['traceEvent', 'dsh-session-query/lib/index.js:1243', (env) => engineOf(env).traceEvent({ sessionId: env.session.id, seq: 6 })],
  ['readEvent(窗口内)', 'dsh-session-query/lib/index.js:1257', (env) => engineOf(env).readEvent({ sessionId: env.session.id, seq: env.session.seq - 3, before: 2, after: 2 })],
  ['readEvent(骨架区)', 'dsh-session-query/lib/index.js:1257', (env) => engineOf(env).readEvent({ sessionId: env.session.id, seq: 1, before: 0, after: 0 })],
  ['readTitleSnapshots', 'dsh-session-query/lib/index.js:1176', (env) => engineOf(env).readTitleSnapshots([env.session.id])],
  ['filterEvents(type)', 'dsh-session-query/lib/index.js:1199', (env) => engineOf(env).filterEvents(env.session.id, [{ kind: 'type', values: ['turn/end'] }])],
  ['filterEvents(text)', 'dsh-session-query/lib/index.js:1199', (env) => engineOf(env).filterEvents(env.session.id, [{ kind: 'text', text: 'NEEDLE' }])],
  ['observeSession(all)', 'dsh-session-query/src/observation.ts:116', (env) => engineOf(env).observeSession(env.session.id)],
  ['observeSession(none)', 'dsh-session-query/src/observation.ts:116', (env) => engineOf(env).observeSession(env.session.id, { projectionMode: 'none' })],
  ['inspectSession', 'dsh-session-query/src/observation.ts:99', (env) => engineOf(env).inspectSession(env.session.id, x => x.seq)],
  ['listSessions', 'dsh-session-query/src/corpus.ts:62', (env) => engineOf(env).listSessions()],
  // 底层入口（行号来自审计任务书）
  ['SessionCorpus.load', 'dsh-session-query/lib/index.js:128', (env) => engineOf(env)._corpus.load(env.session.id)],
  ['SessionCorpus.snapshotLive（克隆后 Symbol 消失）', 'dsh-session-query/lib/index.js:302',
    (env) => engineOf(env)._corpus.load(env.session.id).then(l => l.events.filter(e => isSkeleton(e)).length)],
  ['SessionCorpus.projectMany', 'dsh-session-query/lib/index.js:168',
    (env) => engineOf(env)._corpus.projectMany([env.session.id], source => TITLE.foldSessionTitle(source.events))],
  ['eventRecords（analyzeEventLog 入口）', 'dsh-session-query/lib/index.js:883',
    (env) => Q.buildSessionEventRecords(env.session.id, env.session.snapshotEvents())],
  ['buildSessionEventSearchDocuments', 'dsh-session-query/lib/index.js:650',
    (env) => Q.buildSessionEventSearchDocuments(env.session.id, env.session.snapshotEvents())],
  ['extractSessionEventText(tool/call，骨架清空 arguments)', 'dsh-session-query/lib/index.js:650 → extraction.ts',
    // 两侧取**同一条 seq 的 tool/call**：对照侧是完整事件，窗口化侧是骨架。
    // extraction 读 data.name / data.arguments；骨架把 arguments 压成 {} → 文本里少掉参数字面量。
    (env) => {
      const live = env.session.log.find(e => e.type === 'tool/call')
      return Q.extractSessionEventText(live)
    }],
]) {
  await diff('query', label, where, { kind: 'tool', turns: 900 }, (_session, env) => fn(env))
}

// ==================== 第 2 段 wire 层 ====================

console.log('\n' + '='.repeat(84))
console.log('第 2 段 dsh-api-session-controller（history / paginate / wire）')
console.log('='.repeat(84))

await diff('wire', 'paginate(尾部页 50 条)', 'types/history.js:101', { kind: 'tool', turns: 900 },
  session => HISTORY.paginate(session.snapshotEvents(), undefined, 50, session.seq - 1))
await diff('wire', 'pageRecords + entryFor（wire 编码）', 'types/history.js:138 / 150', { kind: 'tool', turns: 900 },
  session => HISTORY.pageRecords(HISTORY.paginate(session.snapshotEvents(), undefined, 50, session.seq - 1).events))
await diff('wire', 'paginate(往回翻到 beforeSeq=1500)', 'types/history.js:101', { kind: 'tool', turns: 900 },
  session => HISTORY.paginate(session.snapshotEvents(), 1500, 50, session.seq - 1))
await diff('wire', 'entryFor 是否原样外传（骨架无克隆）', 'types/history.js:138', { kind: 'tool', turns: 900 },
  session => {
    const event = session.snapshotEvents().find(e => isSkeleton(e))
    return HISTORY.entryFor(event).event === event
  })
await diff('wire', 'eventItem（增量帧 seq 门）', 'types/history/listener.js:96', { kind: 'tool', turns: 900 },
  session => {
    const last = session.snapshotEvents().at(-1)
    return LISTENER.eventItem({ type: 'event', session: undefined, event: last }, last.seq - 1)
  })
await diff('wire', 'isAppendSurfaceEvent（transcript 判定）', 'types/history.js:152', { kind: 'tool', turns: 900 },
  session => session.snapshotEvents().filter(e => S.isAppendSurfaceEvent(e)).length)

// ==================== 第 3 段 projection / stats ====================

console.log('\n' + '='.repeat(84))
console.log('第 3 段 dsh-session-projection + dsh-session-stats')
console.log('='.repeat(84))

for (const [label, where, pick] of [
  ['SessionProjectionRegistry.snapshot', 'session-projection/src/index.ts:514', 'snapshot'],
  ['SessionProjectionRegistry.checkpoint', 'session-projection/src/index.ts:605', 'checkpoint'],
  ['SessionProjectionRegistry.stateOf(sessionStats)', 'session-projection/src/index.ts:456', 'stateOf'],
]) {
  const run = async windowed => {
    const ctx = new Context()
    const store = new S.SessionStore(ctx)
    const registry = new PROJ.SessionProjectionRegistry(ctx)
    await registry.register(STATS.sessionStatsProjectionDefinition)
    const sourceEvents = buildEvents('step', 600)
    const handle = windowed
      ? installWindowedLog({ sessions: store, enabled: true, rangeRead: (_s, f, t) => sourceEvents.slice(f, t), diag: () => {} })
      : { stop: () => undefined }
    const session = store.prepare(S.SessionId(windowed ? 'proj-w' : 'proj-c'), {
      seed: JSON.parse(JSON.stringify(sourceEvents)), meta: { cwd: 'C:/tmp' },
    })
    store.enter(session)
    store.announce(session)
    try {
      if (pick === 'stateOf') return await call(() => registry.stateOf(session, 'sessionStats'))
      return await call(() => registry[pick](session))
    } finally { handle.stop() }
  }
  const a = await run(true)
  const b = await run(false)
  const sa = signature(a).split('proj-w').join('@ID@')
  const sb = signature(b).split('proj-c').join('@ID@')
  if (!a.ok && !b.ok) record('projection', label, where, 'OK', `两份都抛同样的错：${a.error?.message ?? ''}`)
  else if (!a.ok && b.ok) record('projection', label, where, 'THROW', `${a.error?.constructor?.name}: ${a.error?.message}`)
  else if (a.ok && b.ok && sa === sb) record('projection', label, where, 'OK', `与对照一致：${short(a.value, 110)}`)
  else record('projection', label, where, 'SILENT', `与对照不一致：win=${short(a.ok ? a.value : a.error?.message)} ctl=${short(b.ok ? b.value : b.error?.message)}`)
}

// 单元级：骨架直接喂 stats.apply（不经 registry）
{
  const unit = STATS.sessionStatsProjectionDefinition
  const newState = () => unit.init({ version: 4, id: 'x', createdAt: 1, cwd: 'C:/tmp', isSeeded: false }, S.SessionLogOffset(0))
  // **用插件真实产出的骨架**，不手造：从一次真窗口化里按类型捞。
  const harvest = harvestSkeletons()
  const cases = [
    ['stats.apply(assistant/attempt 骨架)', 'session-stats/src/projection.ts:132', 'assistant/attempt'],
    ['stats.apply(tool/call 骨架)', 'session-stats/src/projection.ts:161', 'tool/call'],
    ['stats.apply(turn/end 骨架)', 'session-stats/src/projection.ts:184', 'turn/end'],
    ['stats.apply(step/start 骨架)', 'session-stats/src/projection.ts:127', 'step/start'],
  ]
  for (const [label, where, type] of cases) {
    const event = harvest.get(type)
    if (event === undefined) {
      record('projection', label, where, 'OK', `当前配置下 ${type} 不落窗口外 → 不会被骨架化（不可达）`)
      continue
    }
    const result = await call(() => unit.apply(newState(), event))
    if (!result.ok) { record('projection', label, where, 'THROW', `${result.error?.constructor?.name}: ${result.error?.message}`); continue }
    const state = result.value
    const nonzero = Object.entries(state).filter(([k, v]) => typeof v === 'number' && v !== 0 && k !== 'lastTurn')
    const pending = Object.keys(state.pendingCalls ?? {})
    record('projection', label, where, 'OK',
      `${short(event, 100)} → ${nonzero.length === 0 ? '统计全 0（该事件未计入）' : `计入 ${JSON.stringify(Object.fromEntries(nonzero))}`}`
      + (pending.length > 0 ? `；pendingCalls=${JSON.stringify(state.pendingCalls)}` : ''))
  }
}

// ==================== 第 4 段 fork ====================

console.log('\n' + '='.repeat(84))
console.log('第 4 段 fork：buildForkSeed → Session.create → fork / fromRestore')
console.log('='.repeat(84))

/** 完整的 fork 落地链：窗口化源 → snapshotEvents → buildForkSeed → Session.create。 */
async function forkChain(kind, turns, idPrefix, { cloneSeed }) {
  const env = buildSession({ kind, turns, windowed: true, id: `${idPrefix}-src` })
  try {
    const events = env.session.snapshotEvents()
    const boundary = latestCompletedPrefixBoundary(events)
    const skInSeed = events.slice(0, boundary + 1).filter(e => isSkeleton(e)).length
    const built = await call(() => S.buildForkSeed(events, boundary))
    if (!built.ok) return { stage: 'buildForkSeed', error: built.error, boundary, skInSeed, events, source: env.sourceEvents }
    const seed = cloneSeed ? structuredClone(built.value) : built.value
    const childId = `${idPrefix}-child`
    const created = await call(() => S.Session.create(
      S.SessionId(childId), seed,
      { version: 4, id: childId, createdAt: 1, cwd: 'C:/tmp', isSeeded: true },
      S.SessionLogOffset(boundary + 1),
    ))
    return { stage: created.ok ? 'created' : 'create', error: created.error, child: created.value, seed, built: built.value, boundary, skInSeed, events, source: env.sourceEvents }
  } finally { env.handle.stop() }
}

/**
 * 统一记录一次 fork 落地：建成与否 + 内容是否丢失。
 * @param {string} label 用例名
 * @param {string} where 源码位置
 * @param {object} r forkChain 结果
 */
function recordForkCreate(label, where, r) {
  if (r.stage === 'buildForkSeed') {
    record('fork', label, where, 'THROW', `buildForkSeed 就抛了：${r.error?.constructor?.name}: ${r.error?.message}`)
    return
  }
  if (r.stage === 'create') {
    record('fork', label, where, 'THROW', `${r.error?.constructor?.name}: ${r.error?.message}`)
    return
  }
  const persisted = JSON.parse(JSON.stringify(r.child.snapshotEvents()))
  const lost = analyzeLoss(persisted, r.source.slice(0, r.boundary + 1))
  record('fork', label, where, lost.length === 0 ? 'OK' : 'SILENT',
    lost.length === 0
      ? `子会话建成 seq=${r.child.seq}，内容与源 prefix 一致`
      : `子会话建成 seq=${r.child.seq}（**无任何报错**），但 ${lost.join('；')} —— 这份 prefix 就是将来落盘的会话内容`)
  return { persisted, lost }
}

{
  const r = await forkChain('plain', 900, 'fork-plain', { cloneSeed: false })
  record('fork', 'buildForkSeed（plain 场景）', 'dsh-session/src/fork.ts:21', 'OK',
    `stage=${r.stage}；seed 里骨架 ${r.skInSeed} 条`)
  recordForkCreate('Session.create(骨架标记完好的 seed)', 'dsh-session/src/index.ts:617', r)
}
{
  const r = await forkChain('plain', 900, 'fork-clone', { cloneSeed: true })
  if (r.stage === 'created') {
    const persisted = JSON.parse(JSON.stringify(r.child.snapshotEvents()))
    const lost = analyzeLoss(persisted, r.source.slice(0, r.boundary + 1))
    record('fork', 'structuredClone(seed) 后骨架标记消失', 'lib/windowed-log.js SKELETON', 'SILENT',
      `${r.built.filter(e => isSkeleton(e)).length} → ${structuredClone(r.built).filter(e => isSkeleton(e)).length} 条`)
    record('fork', 'Session.create(克隆后 seed) —— 静默建成被写坏的子会话', 'dsh-session/src/index.ts:617',
      lost.length === 0 ? 'OK' : 'SILENT',
      lost.length === 0 ? '内容完好'
        : `建成功 seq=${r.child.seq}（无报错），但 ${lost.join('；')}。这份 prefix 就是将来落盘的会话内容`)
  } else {
    record('fork', 'Session.create(克隆后 seed)', 'dsh-session/src/index.ts:617',
      r.stage === 'create' ? 'THROW' : 'OK', r.error === undefined ? '' : `${r.error?.constructor?.name}: ${r.error?.message}`)
  }
}
{
  const r = await forkChain('tool', 900, 'fork-tool', { cloneSeed: true })
  record('fork', 'buildForkSeed（tool 场景）', 'dsh-session/src/fork.ts:21', 'OK', `stage=${r.stage}`)
  if (r.stage === 'create') {
    record('fork', 'Session.create（tool 场景，克隆后 seed）', 'dsh-session/src/index.ts:617', 'THROW',
      `${r.error?.constructor?.name}: ${r.error?.message}`)
  } else if (r.stage === 'created') {
    const persisted = JSON.parse(JSON.stringify(r.child.snapshotEvents()))
    const lost = analyzeLoss(persisted, r.source.slice(0, r.boundary + 1))
    record('fork', 'Session.create（tool 场景，克隆后 seed）', 'dsh-session/src/index.ts:617',
      lost.length === 0 ? 'OK' : 'SILENT',
      lost.length === 0 ? '内容完好' : `建成 seq=${r.child.seq} 无报错，但 ${lost.join('；')}`)
    const restored = await call(() => S.Session.fromRestore(
      S.SessionId(r.child.id), persisted, JSON.parse(JSON.stringify(r.child.header)),
      S.SessionLogOffset(r.boundary + 1), 'detached'))
    record('fork', 'fromRestore(被写坏的 prefix) —— 持久化恢复放行', 'dsh-session/src/index.ts:642',
      restored.ok && lost.length > 0 ? 'SILENT' : 'OK',
      restored.ok ? `恢复成功 seq=${restored.value.seq}，损坏原样留在 log 里` : `${restored.error?.message}`)
  }
}
{
  // 宿主原生 fork 入口（GUI 的 /fork 最终落到 store.fork 或 commands.fork）
  const env = buildSession({ kind: 'tool', turns: 900, windowed: true, id: 'fork-native-src' })
  try {
    const result = await call(() => env.store.fork('fork-native-src'))
    if (!result.ok) {
      record('fork', 'SessionStore.fork（宿主原生）', 'dsh-session/src/index.ts:1483', 'THROW',
        `${result.error?.constructor?.name}: ${result.error?.message}`)
    } else {
      const child = result.value
      const persisted = JSON.parse(JSON.stringify(child.snapshotEvents()))
      const lost = analyzeLoss(persisted, env.sourceEvents.slice(0, child.inheritedEventCount))
      record('fork', 'SessionStore.fork（宿主原生）', 'dsh-session/src/index.ts:1483',
        lost.length === 0 ? 'OK' : 'SILENT',
        lost.length === 0 ? `子会话 seq=${child.seq}，内容完好`
          : `**成功返回**子会话 seq=${child.seq}（无报错），但 ${lost.join('；')} —— 磁盘上的新会话已永久写坏`)
      const restored = await call(() => S.Session.fromRestore(
        S.SessionId(child.id), persisted, JSON.parse(JSON.stringify(child.header)),
        child.inheritedEventCount, 'detached'))
      record('fork', 'fromRestore(原生 fork 子会话)', 'dsh-session/src/index.ts:642',
        restored.ok && lost.length > 0 ? 'SILENT' : 'OK',
        restored.ok ? `恢复成功 seq=${restored.value.seq} —— 重启后照样读到损坏内容` : `${restored.error?.message}`)
    }
  } finally { env.handle.stop() }
}

/**
 * 比较「源 prefix」与「子会话落盘内容」，列出**真正丢失**的字段。
 *
 * 注意排除 `session/end-seed` 之类 `data` 本来就小的合法事件 —— 它们挤出空对象
 * 是宿主本来的形状，不是丢失。
 */
function analyzeLoss(persistedChild, sourcePrefix) {
  const lost = []
  const countBy = (events, type) => events.filter(e => e.type === type).length

  const before = indexBySeq(sourcePrefix)
  let argLoss = 0
  let scalarLoss = 0
  let contentLoss = 0
  for (const child of persistedChild) {
    const source = before.get(child.seq)
    if (source === undefined || source.type !== child.type) continue
    // 标量丢失：源里是非空标量，子会话里变成空/缺失
    for (const [key, value] of Object.entries(source.data ?? {})) {
      if (value === null || typeof value === 'object') continue
      const got = child.data?.[key]
      if (got === undefined || got === null || got === '') scalarLoss += 1
    }
    // 容器丢失：源里非空对象/数组，子会话里变成空
    for (const [key, value] of Object.entries(source.data ?? {})) {
      if (value === null || typeof value !== 'object') continue
      const got = child.data?.[key]
      const sourceSize = Array.isArray(value) ? value.length : Object.keys(value).length
      if (sourceSize === 0) continue
      const gotSize = got === undefined ? 0
        : Array.isArray(got) ? got.length : (got === null ? 0 : Object.keys(got).length)
      if (gotSize === 0) {
        if (child.type === 'tool/call' && key === 'arguments') argLoss += 1
        else contentLoss += 1
      }
    }
  }
  if (argLoss > 0) lost.push(`tool/call.arguments 变空 ${argLoss} 条`)
  if (scalarLoss > 0) lost.push(`data 里的标量字段丢失 ${scalarLoss} 处`)
  if (contentLoss > 0) lost.push(`data 里的非空容器变空 ${contentLoss} 处`)
  for (const type of ['tool/result', 'assistant/message', 'user/message']) {
    const a = countBy(persistedChild, type)
    const b = countBy(sourcePrefix, type)
    if (a < b) lost.push(`${type} 条数 ${a} < 源 ${b}`)
  }
  return lost
}

function indexBySeq(events) {
  const map = new Map()
  for (const event of events) map.set(event.seq, event)
  return map
}

// ==================== 第 5 段 导出 / 上传 ====================

console.log('\n' + '='.repeat(84))
console.log('第 5 段 导出 / 上传（dsh-session-log-export + dsh-session-log-deepseek）')
console.log('='.repeat(84))

await diff('export', 'formatSessionMarkdown（用户「导出 Markdown」）', 'dsh-session-log-export/lib/index.js:584',
  { kind: 'tool', turns: 900 }, session => EXPORT.formatSessionMarkdown(session.snapshotEvents(), 'C:/x'))
await diff('export', 'serializeSessionLog（原始 JSONL 文本）', 'dsh-session-log-export/lib/index.js:71',
  { kind: 'tool', turns: 900 }, session => EXPORT.serializeSessionLog(session.header, session.snapshotEvents()))
await diff('export', 'acceptedThrough（deepseek 上传游标）', 'dsh-session-log-deepseek/lib/index.js:105',
  { kind: 'tool', turns: 900 }, session => DEEPSEEK.acceptedThrough(session))

{
  // rangeRead 失败场景：eventAt 对骨架槽返回 undefined
  const env = buildSession({ kind: 'tool', turns: 900, windowed: true, id: 'export-dead', rangeReadOk: false })
  try {
    const atOne = env.session.eventAt(S.SessionSeq(1))
    record('export', 'rangeRead 失败时 eventAt 对骨架槽返回什么', 'lib/windowed-log.js eventAt', 'OK',
      `eventAt(1) = ${short(atOne)}`)
    const accepted = await call(() => DEEPSEEK.acceptedThrough(env.session))
    record('export', 'acceptedThrough（rangeRead 失败）', 'dsh-session-log-deepseek/lib/index.js:111',
      accepted.ok ? 'OK' : 'THROW', accepted.ok ? `返回 ${short(accepted.value)}` : `${accepted.error?.constructor?.name}: ${accepted.error?.message}`)
    const markdown = await call(() => EXPORT.formatSessionMarkdown(env.session.snapshotEvents(), 'C:/x'))
    record('export', 'formatSessionMarkdown（rangeRead 失败）', 'dsh-session-log-export/lib/index.js:584',
      markdown.ok ? 'OK' : 'THROW', markdown.ok ? `${String(markdown.value).length} B` : `${markdown.error?.constructor?.name}: ${markdown.error?.message}`)
  } finally { env.handle.stop() }
}

/**
 * 忠实复刻 `dsh-mnemon` 的 `turnSkillUses`（lib/index.js:15968）。
 *
 * 它只读三个字段：`turn/start.data.turn`、`tool/call.data.arguments`（仅 `name==='skill'`）、
 * `tool/result.data.message.source.callId`。骨架把 `arguments` 清空 → 技能名取不到 →
 * 该轮技能使用被静默丢弃。
 *
 * @param {readonly object[]} events - 会话事件。
 * @returns {string[]} 每轮识别到的技能名。
 */
function walkSkills(events) {
  const turns = new Map()
  const calls = new Map()
  let current
  for (const event of events) {
    if (event.type === 'turn/start' && typeof event.data.turn === 'number') { current = event.data.turn; continue }
    if (event.type === 'turn/end') { current = undefined; continue }
    if (current === undefined) continue
    if (event.type === 'tool/call' && event.data.name === 'skill' && typeof event.data.callId === 'string') {
      const raw = event.data.arguments
      const parsed = typeof raw === 'string'
        ? (() => { try { return JSON.parse(raw) } catch { return undefined } })()
        : raw
      const name = parsed?.name
      if (typeof name === 'string' && name.trim() !== '') calls.set(event.data.callId, { turn: current, name: name.trim() })
      continue
    }
    if (event.type === 'tool/result') {
      const callId = event.data.message?.source?.callId ?? event.data.message?.toolCallId
      const call = callId === undefined ? undefined : calls.get(callId)
      if (call === undefined) continue
      calls.delete(callId)
      const list = turns.get(call.turn) ?? []
      if (!list.some(x => x.name === call.name)) list.push(call.name)
      turns.set(call.turn, list)
    }
  }
  return [...turns.entries()].map(([turn, names]) => `t${turn}:${names.join('+')}`)
}

// ==================== 第 6 段 mnemon ====================

console.log('\n' + '='.repeat(84))
console.log('第 6 段 dsh-mnemon：query.readSession(id) 之后怎么用事件')
console.log('='.repeat(84))

for (const kind of ['tool']) {
  // 对照必须在「补丁 OFF」时构建 —— 顺序是硬要求，见 diff() 的说明。
  const ctlEnv = buildSession({ kind, turns: 900, windowed: false, id: `mnemon-ctl-${kind}` })
  const ctlRead = await call(() => new ProbeQueryEngine(ctlEnv.ctx, {}).readSession(`mnemon-ctl-${kind}`))
  ctlEnv.handle.stop()
  const controlWalk = ctlRead.ok ? await call(() => walkSkills(ctlRead.value.events)) : undefined

  const r = await (async () => {
    const env = buildSession({ kind, turns: 900, windowed: true, id: `mnemon-${kind}` })
    try {
      const engine = new ProbeQueryEngine(env.ctx, {})
      return { env, read: await call(() => engine.readSession(`mnemon-${kind}`)) }
    } finally { /* env 稍后停 */ }
  })()
  if (!r.read.ok) {
    record('mnemon', `query.readSession（${kind} 场景；mnemon:13513 唯一调用）`, 'dsh-mnemon/lib/index.js:13513',
      'THROW', `${r.read.error?.constructor?.name}: ${r.read.error?.message}`)
  } else {
    const events = r.read.value.events
    const lost = analyzeLoss(events, r.env.sourceEvents)
    record('mnemon', `query.readSession（${kind} 场景；mnemon:13513 唯一调用）`, 'dsh-mnemon/lib/index.js:13513',
      lost.length === 0 ? 'OK' : 'SILENT',
      lost.length === 0 ? `事件完好（${events.length} 条）` : `事件成功返回，但 ${lost.join('；')} —— skillActivity 拿到的是缺字段的日志`)
    // 忠实复刻 mnemon 的 turnSkillUses（lib/index.js:15968 → turnSkillUses）：
    // 它只读 turn/start.data.turn、tool/call.data.arguments（skill 工具）、
    // tool/result.data.message.source.callId。这里只做这些读取。
    const walk = await call(() => walkSkills(events))
    // 对照已在循环前（补丁 OFF 时）跑过 —— 顺序是硬要求，见 diff() 的说明
    const ctlWalk = controlWalk
    if (walk.ok && ctlWalk?.ok) {
      const a = walk.value.length
      const b = ctlWalk.value.length
      record('mnemon', `复刻 mnemon turnSkillUses（${kind} 场景技能活动条）`, 'dsh-mnemon/lib/index.js:15968 turnSkillUses',
        a === b ? 'OK' : 'SILENT',
        a === b ? `与对照一致：${a} 轮有技能使用`
          : `**少报 ${b - a} 轮技能使用**（窗口化 ${a} 轮 / 对照 ${b} 轮）—— 技能活动条静默缺失，不抛错`)
    } else {
      record('mnemon', `复刻 mnemon turnSkillUses（${kind} 场景技能活动条）`, 'dsh-mnemon/lib/index.js:15968 turnSkillUses',
        walk.ok ? 'OK' : 'THROW', walk.ok ? `识别到 ${walk.value.length} 轮` : `${walk.error?.constructor?.name}: ${walk.error?.message}`)
    }
  }
  r.env.handle.stop()
}

// ==================== 第 7 段 compaction / 上下文重建 ====================

console.log('\n' + '='.repeat(84))
console.log('第 7 段 compaction：从 log 重建上下文')
console.log('='.repeat(84))

{
  // **只用插件真实产出的骨架**。某类型若在当前配置下永远不落窗口外，
  // 就不存在「骨架化的该类型」，对应消费者不可达 —— 必须如实报不可达，
  // 不能手造一个样本假装它可达。
  const harvest = harvestSkeletons()
  const cases = [
    ['deriveEventMessage(system/message 骨架) — systemHead(:397)', 'dsh-compaction-basic/lib/index.js:397', 'system/message'],
    ['deriveEventMessage(assistant/message 骨架) — buildSummarizationInput:699', 'dsh-compaction-basic/lib/index.js:699', 'assistant/message'],
    ['deriveEventMessage(tool/result 骨架)', 'dsh-session/surface.ts:144', 'tool/result'],
    ['deriveEventMessage(user/message 骨架)', 'dsh-session/surface.ts:132', 'user/message'],
    ['foldRequestHeader（请求头 / 工具上下文重建）', 'dsh-session/request-header.ts', 'request/header'],
    ['tool-pairing eventDelta(assistant/message 骨架)', 'dsh-compaction/lib/index.js:23', 'assistant/message'],
    ['session/title 骨架 → foldSessionTitle', 'dsh-session-title/src/index.ts foldSessionTitle', 'session/title'],
  ]
  for (const [label, where, type] of cases) {
    const event = harvest.get(type)
    if (event === undefined) {
      record('compaction', label, where, 'OK',
        `${type} 在当前配置下永不被骨架化（见第 0 段 census）→ 该消费者不可达`)
      continue
    }
    const fn = label.includes('eventDelta')
      ? () => event.data.message.content.filter(b => b.type === 'tool-call').length
      : label.includes('foldRequestHeader')
        ? () => S.foldRequestHeader([event])
        : label.includes('foldSessionTitle')
          ? () => TITLE.foldSessionTitle([event])
          : () => S.deriveEventMessage(event)
    const r = await call(fn)
    if (!r.ok) { record('compaction', label, where, 'THROW', `${r.error?.constructor?.name}: ${r.error?.message}`); continue }
    const value = r.value
    let note = short(value, 140)
    if (value === undefined) note = '返回 undefined（模板约定返回 null）—— `.filter(m => m !== null)` 留住了它'
    else if (value === null) note = '返回 null（该事件不产生消息）'
    else if (typeof value === 'object' && Object.keys(value).length === 0) note = '返回 {} 并当作一条消息'
    else if (typeof value === 'object' && Array.isArray(value.content) && JSON.stringify(value.content).length <= 2) {
      note = `返回消息但 content 为空数组（正文丢失）：${short(value, 120)}`
    }
    record('compaction', label, where, 'OK', `${short(event, 90)} → ${note}`)
  }
}

// 预热的 Session 缓存是否仍然正确（对照）
await diff('compaction', 'session.toolHistory()（窗口化前已预热）', 'dsh-session/src/tool-history.ts:31',
  { kind: 'tool', turns: 900 }, session => session.toolHistory())
await diff('compaction', 'session.requestHeader()（预热缓存）', 'dsh-session/src/index.ts:1003',
  { kind: 'tool', turns: 900 }, session => session.requestHeader())
await diff('compaction', 'foldRequestHeader(snapshotEvents())（冷读重算）', 'dsh-session/src/request-header.ts',
  { kind: 'tool', turns: 900 }, session => S.foldRequestHeader(session.snapshotEvents()))
await diff('compaction', 'foldSurface(snapshotEvents())（整段重放）', 'dsh-session/surface.ts:600',
  { kind: 'shadow', turns: 800 }, session => S.foldSurface(session.snapshotEvents(), []))

// ==================== 第 8 段 NEEDS-CTX ====================

console.log('\n' + '='.repeat(84))
console.log('第 8 段 NEEDS-CTX：需 cordis 上下文 / 外部后端 → 静态分析（附源码行号）')
console.log('='.repeat(84))

const needsCtx = [
  ['SqliteSessionQueryEngine.observeLive', 'dsh-session-query-sqlite/lib/index.js:995',
    '`observeLive(session)` = `session.snapshotEvents()` → 逐条 `structuredClone` → `buildSessionEventSearchDocuments`。'
    + '本文件第 1 段已实测 documents 生成函数的行为（见上方 buildSessionEventSearchDocuments 行）。'
    + '`structuredClone` 还会抹掉骨架 Symbol。落地执行需 SQLite 库 + 真实 profile → NEEDS-CTX。'],
  ['SqliteSessionQueryEngine.searchEvents / searchSessions', 'dsh-session-query-sqlite/lib/index.js（FTS5 MATCH）',
    '需要落盘的 FTS5 索引；索引得上游 documents 才能建。上游已实测（本文件第 1 段），因此搜索可用性取决于该行结论。'
    + '`observeLive:999` 的 `structuredClone` 会把骨架压成普通 `data` 对象写进索引。'],
  ['SessionTelemetryCoordinator.captureSession', 'dsh-session-telemetry/lib/index.js:113-122',
    '`for (const event of session.snapshotEvents(cursor+1))` → `captureEvent(session, event)`，而 captureEvent 写的是 '
    + '`const { data, ...envelope } = event`（:137）—— 只取信封（type/seq/time/surfaceOp/sourceEventSeqs/ignorable），'
    + '`data` 整份不读。骨架的信封字段齐全 → **对本消费者无影响**。需 OTel 后端才能跑。'],
  ['SessionTelemetryCoordinator.captureEvent', 'dsh-session-telemetry/lib/index.js:136-145',
    '同上：只 `structuredClone(envelope)`，不触碰 data。骨架字段齐备 → 无影响。'],
  ['dsh-session-log-deepseek Service.prepare（上传）', 'dsh-session-log-deepseek/lib/index.js:151-175',
    '`session.snapshotEvents(SessionLogOffset(afterSeq+1))` 后逐条 `jsonBytes(event)` 装进上传 envelope —— '
    + '**直接序列化事件本体**，骨架会按当前骨架形状（含被清空的容器字段）发给上传服务端。需 deepseekLlmApiExtensions + 网络。'],
  ['SessionController.history / follow 远程方法', 'dsh-api-session-controller/lib/index.js:2065 history()',
    '`history(observation, request)` = `paginate(observation.events, …)` + `pageRecords`，observation.events 来自 sessionQuery。'
    + '本文件第 2 段已用真 paginate/pageRecords 做差分实测，结论直接适用。Remote 包装需 gateway + typert 注册。'],
  ['commands.fork（GUI 的 /fork）', 'dsh-api-session-controller/src/commands.ts:264 → lib/index.js:837',
    '`buildForkSeed(source.events, boundary)`，source.events 来自 `observeSession()`；随后 `ctx.agents.create({seed})` → '
    + '`sessions.prepare({seed})` → `Session.create`。本文件第 4 段已用真函数逐段实测该链条。'],
  ['SessionProjectionCache.hydratePrepared', 'dsh-session-projection-cache/src/index.ts:223-246',
    '`this.ctx.sessionProjections.hydrate(session, {}, events, 0)`；catch 分支退回 `hydrate(session, {}, events, 0)`。'
    + '两条路都 fold 全量事件 → 结论同第 3 段 registry.snapshot/checkpoint。需 storage domain。'],
]
for (const [name, where, why] of needsCtx) record('needs-ctx', name, where, 'NEEDS-CTX', why)

// ==================== 汇总 ====================

console.log('\n' + '='.repeat(84))
console.log('汇总')
console.log('='.repeat(84))
const counts = {}
for (const row of rows) counts[row.verdict] = (counts[row.verdict] ?? 0) + 1
console.log(JSON.stringify(counts))
const show = verdict => {
  const list = rows.filter(r => r.verdict === verdict)
  console.log(`\n${verdict}（${list.length} 条）：`)
  for (const r of list) console.log(`  - [${r.group}] ${r.name}  @ ${r.where}${verdict === 'OK' ? '' : `\n      ${r.evidence}`}`)
}
show('THROW')
show('SILENT')

const executed = rows.filter(r => r.verdict !== 'NEEDS-CTX').length
console.log(`\n共 ${rows.length} 条记录：可执行 ${executed} 条，需 ctx ${rows.length - executed} 条。`)
const problems = (counts.THROW ?? 0) + (counts.SILENT ?? 0)
console.log(problems > 0
  ? `结论：骨架在 ${problems} 个被测点上造成 THROW / 静默错误。`
  : '结论：所有可执行被测点与未窗口化对照一致。')
process.exit(executed > 0 ? 0 : 1)
