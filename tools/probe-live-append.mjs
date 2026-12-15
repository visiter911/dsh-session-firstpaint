#!/usr/bin/env node
/**
 * probe-live-append — 量「**活会话（已打开）追加对话**」上插件的增量成本。
 *
 * 背景：插件的优化全在**冷开**（tail-read 首屏 + 窗口化骨架）。活会话首帧之后
 * `startInner()` 走回宿主原实现，插件在追加路径上只剩两处可能收费：
 *   1. `index.js` 的写盘守卫：`persistBatch` 包装 → `repair()` →
 *      `handle.rehydrateForWrite()`（`windowed-log.js:1642`）。
 *      它有一条**快路径**：批次里没有骨架就原样返回（`windowed-log.js:1647-1654`），
 *      新追加的事件永远不是骨架 → 理论上零 IO，只剩一次 `isSkeletonEvent` 扫描。
 *   2. 窗口化之后活会话的 `session.log` 里旧事件是骨架：`snapshotEvents` / `eventAt`
 *      被改写（活会话 append 本身不经过它们），`deriveMessages()` 可能受影响。
 *
 * 所以本探针就是去证实/证伪「活会话追加有没有加速」——预期是**没有加速**，
 * 数字由实测给出，慢的地方也照写。
 *
 * ==================== 测量口径（硬要求，别静默改） ====================
 * - **真宿主**：真 `@deepseek-ai/cordis` Context + 真 `SessionStore` + 真
 *   `dsh-session-persistence-jsonl` backend（真 zstd 写盘），真 `Session`。
 *   **不 mock** 这几样。插件用真 `index.js` 的 `apply()` 安装。
 * - **A/B 分组**：A = **根本不 import / 不 apply 插件**（`index.js` 都不加载），
 *   B = 完整 `apply()`（`windowEnabled: true`）。因为插件的补丁打在
 *   `SessionStore.prototype` / `Session.prototype` / persistence 原型的**进程全局**
 *   原型上，同进程内「先装后卸」无法得到干净基线 —— 所以**交替在子进程粒度**做：
 *   A,B,B,A 逐个子进程交替（见 `runDriver`），每个子进程内样本顺序完全相同。
 * - **每档单独一个 n、单独一个子进程**，子进程带 `--max-old-space-size=768`，
 *   绝不在同进程里构造多个长会话。
 * - 每项 **≥5 个保留样本**（每个子进程 N 个，**丢弃首样本** = JIT/冷缓存），
 *   报**中位数 + 最小/最大**，不报平均值。
 * - 长会话用**合成事件**造，不读本机真实会话。
 * - 写盘只落 `%TEMP%`（`mkdtempSync`），结束即 `rmSync`。
 *
 * ==================== 用法 ====================
 *   node --expose-gc tools/probe-live-append.mjs                 # 驱动：全部档位，出表
 *   node --expose-gc tools/probe-live-append.mjs --tiers 20000   # 只跑某档
 *   node --expose-gc tools/probe-live-append.mjs --group B --n 20000 --samples 6
 *                                                               # 单跑一个子进程（调试用）
 *
 * 指标（µs）：
 *   m1_mem   m1_durable             追加 1 条：内存 append / 之后一次落盘
 *   m2_mem   m2_durable             追加 100 条
 *   m3_mem   m3_durable             追加一个完整 turn（user+assistant+2×(tool/call,result)+step/end+turn/end = 8 条）
 *   m4_durable                      = 长会话档（n≥windowEvents）里的 m1_durable，单独成列看窗口化成本
 *   m5_derive                       上面那个 turn 之后 `deriveMessages()` 的耗时
 *   m6_persist_direct               `session.append` + `handle.append([ev])`（直接 persistBatch 写盘，不经 live 缓冲）
 *
 * 只读约束：会话目录 `~/.dsh/sessions` 一次都不碰；写盘 root 全在 `%TEMP%/fp-live-*`。
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const USER_HOME = process.env.USERPROFILE ?? homedir()
const HOST_ROOT = (process.env.DSH_HOST_MODULES
  ?? join(process.env.LOCALAPPDATA ?? join(USER_HOME, 'AppData', 'Local'),
    'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')).replace(/\\/gu, '/')
const HOST_BASE = `file:///${HOST_ROOT.replace(/^\/+/, '')}`

// ==================== 合成事件（与 test.mjs / mem-worker 同一套形态） ====================

/**
 * 造一个「真实形态」会话的 seed：绝大多数是 log-only，约 10% 是 surface 消息。
 *
 * @param {number} count - 事件条数。
 * @param {string} tag - id 前缀。
 * @returns {object[]} seq 连续的事件数组。
 */
function makeSeed(count, tag) {
  const out = []
  let s = 0
  const push = (e) => { e.seq = s++; out.push(e) }
  push({
    type: 'system/message', time: 1, surfaceOp: 'append',
    data: {
      turn: 1, step: 1,
      message: { id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
    },
  })
  while (s < count) {
    push({ type: 'turn/start', time: 2 + s, data: { turn: 1 } })
    push({ type: 'step/start', time: 3 + s, data: { turn: 1, step: s } })
    if (s % 10 === 0) {
      push({
        type: 'user/message', time: 4 + s, surfaceOp: 'append',
        data: { id: `${tag}-u${s}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `正文 ${s} `.repeat(8) }] },
      })
    }
  }
  return out.slice(0, count)
}

/** 一个完整 turn 的 8 条事件（追加用）：[type, data, surfaceOp?]。 */
function makeTurn(tag, turn) {
  return [
    ['turn/start', { turn }],
    ['step/start', { turn, step: 1 }],
    ['user/message', { id: `${tag}-u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `新问题 ${turn}` }] }, { surfaceOp: 'append' }],
    ['request/header', { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'read', parameters: {} }] }, reason: 'change' }],
    ['assistant/message', { turn, step: 1, message: { id: `${tag}-a${turn}`, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: `回答 ${turn} `.repeat(4) }] }, stream: [], usage: { inputTokens: 10, outputTokens: 20 } }, { surfaceOp: 'append' }],
    ['tool/call', { turn, step: 1, callId: `c${turn}`, name: 'read', arguments: { path: 'a' } }],
    ['tool/result', { turn, step: 1, message: { id: `${tag}-tr${turn}`, role: 'tool', toolCallId: `c${turn}`, isError: false, source: { kind: 'tool', callId: `c${turn}` }, content: [{ type: 'text', text: '工具结果正文' }] } }, { surfaceOp: 'append' }],
    ['turn/end', { turn, reason: { kind: 'completed' } }],
  ]
}

// ==================== 计时工具 ====================

/** 高精度现在（BigInt 纳秒）。 */
const now = () => process.hrtime.bigint()
/** 两个 BigInt 纳秒差 → µs（保留 3 位小数）。 */
const us = (a, b) => Number(b - a) / 1000

/**
 * 中位数 / 最小 / 最大。
 *
 * @param {number[]} values - 样本（µs）。
 * @returns {{n: number, median: number, min: number, max: number}} 统计。
 */
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length === 0 ? NaN
    : sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
  return { n: sorted.length, median: round(mid), min: round(sorted[0]), max: round(sorted.at(-1)) }
}

/** 保留 3 位小数。 */
const round = (value) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value)

// ==================== 子进程：单档 × 单组 ====================

/**
 * 在**本进程**里跑一个档位的一组测量，打印一行 JSON。
 *
 * @param {{group: 'A'|'B', n: number, samples: number}} options - 参数。
 * @returns {Promise<number>} 退出码。
 */
async function runChild({ group, n, samples }) {
  const { Context } = await import(`${HOST_BASE}/cordis/lib/index.js`)
  const backend = await import(`${HOST_BASE}/dsh-session-persistence-jsonl/lib/index.js`)
  const sessionMod = await import(`${HOST_BASE}/dsh-session-store/lib/index.js`)
  const { isSkeletonEvent } = await import(new URL('../lib/slim-events.js', import.meta.url))

  const root = mkdtempSync(join(tmpdir(), `fp-live-${group}${n}-`))
  const ctx = new Context()
  await backend.apply(ctx, { root, listConcurrency: 2 })
  const persistence = ctx.get('sessionPersistence')
  const store = new sessionMod.SessionStore(ctx)

  let restored = false
  if (group === 'B') {
    const plugin = await import(new URL('../index.js', import.meta.url))
    const cleaners = []
    class StubController { async *follow() { yield* [] } }
    const controller = new StubController()
    const pluginCtx = {
      logger: { info: () => {}, warn: () => {} },
      sessions: store,
      sessionPersistence: persistence,
      sessionQuery: {},
      sessionProjectionCache: {},
      workspaceRegistry: {},
      on: () => {},
      effect: (fn) => { cleaners.push(fn()) },
      get sessionController() { return controller },
    }
    plugin.apply(pluginCtx, {
      windowEnabled: true,
      windowEvents: 2000,
      sessionsRoot: root,
      fastRestore: true,
    })
    restored = true
  }

  const id = `live-${group}-${n}`
  const seed = makeSeed(n, `s${n}`)
  // 活会话（已打开、继续追加）的 header 是 `isSeeded: false`；带 seed 只是为了让
  // 会话一开始就有 n 条历史（真实长会话的等价物）。
  //
  // 刻意拆成 `prepare` → 首屏落盘 → `enter`+`announce`，而不是 `store.create`：
  // 写盘守卫用 `ctx.sessions.get(id)` 拿活动 Session 判「同 seq 在内存里是不是骨架」，
  // 会话一旦进 store（enter），窗口化会话的 0..windowStart 全是骨架 seq，
  // 首屏整份 seed 里那些**本来就没有正文的** log-only 事件（`step/start` 等）
  // 就会被误判成克隆骨架 → 去磁盘回盘 → 文件还不存在 → 整批拒绝。
  // 先 prepare（拿到窗口化会话）、落完 seed、再 enter，基线同 A 组完全对称。
  const session = store.prepare(id, { seed, meta: { cwd: 'C:\\x', isSeeded: false } })

  // 建会话时宿主会在 seed 末尾追加一条 `session/end-seed` 哨兵（test.mjs 已核实）。
  // 首屏落盘要把「seed + 哨兵」整份写下去，且必须是**真身**（骨架写盘会被守卫拒绝）；
  // 所以这里用原始 seed 数组 + 活 log 末条（哨兵），而不是窗口化后的 log。
  const handle = await persistence.create(session.header)
  // 首屏落盘：把「seed + 宿主追加的 session/end-seed 哨兵」整份写成**真身**。
  // 注意 B 组窗口化后 `session.log` 里旧事件是骨架，直接 append 会被写盘守卫整批拒绝，
  // 所以按 seq 取原始 seed 的真身、哨兵照抄 log 末条。
  await handle.append(session.log.map((event, index) => (
    isSkeletonEvent(event) && index < seed.length ? seed[index] : event
  )))

  // seed 落盘完成后再让会话进 store：此后 `session/event` 路由把每条新事件
  // 自动缓冲进上面这个写句柄（这是宿主的真实活会话通路）——也就是下面 drainLive 量的东西。
  const detachSession = store.enter(session)
  store.announce(session)
  void detachSession

  const skels = session.log.reduce((total, e) => total + (isSkeletonEvent(e) ? 1 : 0), 0)
  const heapAfterBuildMb = round(process.memoryUsage().heapUsed / 1048576)
  const sizeAtBuild = (await persistence.stat(id))?.sizeBytes

  // m6 用它自己的会话 + 句柄，**不经 session.append**（否则 live 路由会写两遍）：
  // 直接对 persistence 的 persistBatch 施加连续 seq 的批次，隔离出写盘成本。
  const persistId = `${id}-persist`
  const persistHandle = await persistence.create({
    version: 4, id: persistId, createdAt: Date.now(), cwd: 'C:\\x', isSeeded: false,
  })
  let persistSeq = 0

  // ---------------- 样本循环 ----------------
  const samplesByMetric = {
    m1_mem: [], m1_durable: [],
    m2_mem: [], m2_durable: [],
    m3_mem: [], m3_durable: [],
    m4_durable: [],
    m5_derive: [],
    m6_persist_direct: [],
  }
  let turn = 1000

  for (let index = 0; index < samples; index += 1) {
    // m1：追加 1 条（内存 append；落盘由宿主的 session/event 路由自动缓冲，drainLive 触发写）
    {
      const t0 = now()
      session.append('user/message', {
        id: `${id}-m1-${index}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: `单个追加 ${index} `.repeat(8) }],
      }, { surfaceOp: 'append' })
      const t1 = now()
      const t2 = now()
      await handle.drainLive()
      const t3 = now()
      samplesByMetric.m1_mem.push(us(t0, t1))
      samplesByMetric.m1_durable.push(us(t2, t3))
      if (n >= 3000) samplesByMetric.m4_durable.push(us(t2, t3))
    }

    // m2：追加 100 条，一次落盘
    {
      const t0 = now()
      for (let k = 0; k < 100; k += 1) {
        session.append('step/start', { turn, step: k })
      }
      const t1 = now()
      const t2 = now()
      await handle.drainLive()
      const t3 = now()
      samplesByMetric.m2_mem.push(us(t0, t1))
      samplesByMetric.m2_durable.push(us(t2, t3))
    }

    // m3 + m5：一个完整 turn（8 条），落盘后重新 deriveMessages()
    {
      const events = makeTurn(id, turn)
      turn += 1
      const t0 = now()
      const appended = events.map(([type, data, opts]) => session.append(type, data, opts))
      const t1 = now()
      const t2 = now()
      await handle.drainLive()
      const t3 = now()
      const d0 = now()
      const messages = session.deriveMessages()
      const d1 = now()
      samplesByMetric.m3_mem.push(us(t0, t1))
      samplesByMetric.m3_durable.push(us(t2, t3))
      samplesByMetric.m5_derive.push(us(d0, d1))
      if (appended.length !== 8 || messages.length === 0) throw new Error('turn/deriveMessages 校验失败')
    }

    // m6：直接 persistBatch 写盘（独立会话，不经 live 缓冲）
    {
      const seq = persistSeq
      persistSeq += 1
      const event = { type: 'step/start', seq, time: Date.now(), data: { turn: 1, step: seq } }
      const t0 = now()
      await persistHandle.append([event])
      const t1 = now()
      samplesByMetric.m6_persist_direct.push(us(t0, t1))
    }
  }

  // 自检：确认「活路由真的把事件写下去了」。
  //
  // 用**文件字节增长**判定，不用 `handle.read()`：本探针的合成事件只保证写入路径
  // 的形态（不读回），而宿主读回时会跑 v4 生命周期校验（`system/message` 必须落在
  // 打开着的 turn/step 里）。那是**夹具的生命周期**问题，不是被测代码的问题，
  // 用读回去做自检只会把夹具缺陷混进结论。
  const stored = await persistence.stat(id)
  const sizeBytes = stored?.sizeBytes
  const routingOk = typeof sizeBytes === 'number' && sizeBytes > sizeAtBuild

  const result = {
    group,
    n,
    samples,
    skels,
    windowed: skels > 0,
    heapAfterBuildMb,
    heapAfterRunMb: round(process.memoryUsage().heapUsed / 1048576),
    metrics: Object.fromEntries(Object.entries(samplesByMetric).map(([k, v]) => [k, v.map(round)])),
    pluginInstalled: restored,
    logLength: session.log.length,
    // deriveMessages() 的**条数**：窗口化会把非 surface 事件压成空正文骨架，
    // 派生出的消息条数会变少 —— 这是 `m5_derive` 变快的真正原因，必须一起报。
    messageCount: session.deriveMessages().length,
    sizeAtBuild,
    sizeBytes,
    routingOk,
  }
  await persistHandle.close()
  await handle.close()
  console.log(JSON.stringify(result))
  rmSync(root, { recursive: true, force: true })
  return 0
}

// ==================== 父进程：交替调度 + 汇总 ====================

/** 各档位（每个档位一个独立子进程，绝不并行）。 */
let childFailures = 0
const TIERS = [
  { n: 1000, samples: 6, note: '普通会话（< 3,000 不窗口化）' },
  { n: 20000, samples: 6, note: '长会话（窗口化：2000 全量 + 18k 骨架）' },
  { n: 100000, samples: 5, note: '长会话（10 万条窗口化；--max-old-space-size=768 上限）' },
]

/**
 * 起一个子进程跑一组，解析它那行 JSON。
 *
 * @param {'A'|'B'} group - 组。
 * @param {number} n - 档位。
 * @param {number} samples - 样本数。
 * @returns {object|undefined} 子进程结果；失败返回 undefined。
 */
function spawnChild(group, n, samples) {
  const self = fileURLToPath(import.meta.url)
  const run = spawnSync(process.execPath, [
    '--expose-gc',
    '--max-old-space-size=768',
    self, '--group', group, '--n', String(n), '--samples', String(samples),
  ], { encoding: 'utf8', timeout: 600000, env: { ...process.env } })
  if (run.error !== undefined) {
    childFailures += 1
    console.error(`  × 子进程 ${group}/n=${n} 无法派生 error=${run.error.code ?? ''} ${String(run.error.message ?? run.error)}`)
    return undefined
  }
  if (run.status !== 0) {
    childFailures += 1
    console.error(`  × 子进程 ${group}/n=${n} 退出码=${String(run.status)} signal=${String(run.signal)}`
      + ` stderr=${(run.stderr ?? '').trim().split('\n').slice(-3).join(' | ')}`)
  }
  const line = (run.stdout ?? '').trim().split('\n').filter((l) => l !== '').at(-1)
  try {
    return JSON.parse(line)
  } catch {
    childFailures += 1
    console.error(`  × 子进程 ${group}/n=${n} 输出不可解析 status=${String(run.status)}`
      + ` stderr=${(run.stderr ?? '').trim().split('\n').slice(-3).join(' | ')}`)
    return undefined
  }
}

/** 驱动：逐档交替 A/B，汇总中位数与极值。 */
async function runDriver() {
  const argv = process.argv.slice(2)
  const pick = (name, dflt) => {
    const at = argv.indexOf(name)
    return at === -1 ? dflt : argv[at + 1]
  }
  const only = pick('--tiers', undefined)
  const tiers = only === undefined
    ? TIERS
    : TIERS.filter((tier) => String(tier.n) === String(only))
  const rounds = Number(pick('--rounds', '2'))
  /** group → tier → metric → 样本（按档位分开，绝不跨档混样本）。 */
  const RAW = { A: {}, B: {} }
  const META = {}

  console.log('活会话追加（live append）实测 — 真 SessionStore / 真 jsonl 写盘到 %TEMP%')
  console.log(`口径：每档 ${rounds} 轮 × 每组 1 子进程 × 子进程内 ${tiers.map((t) => t.samples).join('/')} 样本，丢首样本`)
  console.log('交错：每轮 A→B，下一轮 B→A（A/B 分组在独立子进程里，插件补丁是进程全局的，不能同进程交替）')

  for (const tier of tiers) {
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0 ? ['A', 'B'] : ['B', 'A']
      for (const group of order) {
        const result = spawnChild(group, tier.n, tier.samples)
        if (result === undefined) continue
        META[tier.n] ??= { heap: {}, windowed: {}, skels: {} }
        META[tier.n].heap[group] = Math.max(META[tier.n].heap[group] ?? 0, result.heapAfterBuildMb)
        META[tier.n].skels[group] = result.skels
        META[tier.n].windowed[group] = result.windowed
        META[tier.n].messages ??= {}
        META[tier.n].messages[group] = result.messageCount
        RAW[group][tier.n] ??= {}
        for (const [metric, values] of Object.entries(result.metrics)) {
          // 丢弃每个子进程的第一个样本（JIT / 冷缓存）。
          const kept = values.slice(1)
          RAW[group][tier.n][metric] ??= []
          RAW[group][tier.n][metric].push(...kept)
        }
        console.error(`  · ${group} n=${tier.n} r${round + 1}: heap=${result.heapAfterBuildMb}MB skels=${result.skels}`)
      }
    }
  }

  const METRICS = [
    ['m1_mem', '追加 1 条：内存 append'],
    ['m1_durable', '追加 1 条：一次落盘（enqueueLive+drainLive）'],
    ['m2_mem', '追加 100 条：内存'],
    ['m2_durable', '追加 100 条：一次落盘'],
    ['m3_mem', '一个完整 turn(8 条)：内存'],
    ['m3_durable', '一个完整 turn(8 条)：一次落盘'],
    ['m4_durable', '长会话窗口化下追加 1 条：落盘'],
    ['m5_derive', 'append 后 deriveMessages()'],
    ['m6_persist_direct', 'persistBatch 直写（append+handle.append）'],
  ]

  const rows = []
  for (const tier of tiers) {
    for (const [metric, label] of METRICS) {
      if (metric === 'm4_durable' && tier.n < 3000) continue
      const aRaw = RAW.A[tier.n]?.[metric]
      const bRaw = RAW.B[tier.n]?.[metric]
      const a = aRaw === undefined || aRaw.length === 0 ? undefined : stats(aRaw)
      const b = bRaw === undefined || bRaw.length === 0 ? undefined : stats(bRaw)
      if (a === undefined || b === undefined) continue
      rows.push({
        tier: tier.n, metric, label,
        A: a, B: b,
        deltaUs: round(b.median - a.median),
        deltaPct: round(((b.median - a.median) / a.median) * 100),
      })
    }
  }

  console.log('')
  console.log('| 档位 n | 指标 | 不装 A 中位 (µs) | 装 B 中位 (µs) | Δ 中位 (µs) | Δ% | A min–max | B min–max | A/B 样本数 |')
  console.log('|---|---|---|---|---|---|---|---|---|')
  for (const row of rows) {
    console.log(`| ${row.tier} | ${row.label} | ${row.A.median} | ${row.B.median} | ${row.deltaUs > 0 ? '+' : ''}${row.deltaUs} | ${row.deltaPct > 0 ? '+' : ''}${row.deltaPct}% | ${row.A.min}–${row.A.max} | ${row.B.min}–${row.B.max} | ${row.A.n}/${row.B.n} |`)
  }
  console.log('')
  console.log('每档建完会话后的 heapUsed / 骨架条数（− = 该组没跑）：')
  for (const tier of tiers) {
    const meta = META[tier.n]
    if (meta === undefined) continue
    console.log(`   n=${tier.n}  A: heap ${meta.heap.A ?? '-'} MB, skels ${meta.skels.A ?? '-'}, deriveMessages ${meta.messages?.A ?? '-'} 条`
      + `   |   B: heap ${meta.heap.B ?? '-'} MB, skels ${meta.skels.B ?? '-'}, deriveMessages ${meta.messages?.B ?? '-'} 条`
      + `   （${tier.note}）`)
  }
  console.log('')
  console.log('RAW JSON:')
  console.log(JSON.stringify({ rows, meta: META }, undefined, 1))
  if (childFailures > 0) {
    console.error(`FAIL: ${childFailures} 个子进程失败（rows=${rows.length}）；结果不可作为实测证据`)
    process.exitCode = 1
    return
  }
  if (rows.length === 0) {
    console.error('FAIL: 0 行可汇总指标（子进程可能全部失败/未产出）；拒绝以 exit 0 伪装跑过')
    process.exitCode = 1
  }
}

// ==================== 入口 ====================

const ARGV = process.argv.slice(2)
const argValue = (name) => {
  const at = ARGV.indexOf(name)
  return at === -1 ? undefined : ARGV[at + 1]
}

if (argValue('--group') !== undefined) {
  process.exit(await runChild({
    group: argValue('--group') === 'B' ? 'B' : 'A',
    n: Number(argValue('--n') ?? '1000'),
    samples: Number(argValue('--samples') ?? '6'),
  }))
} else {
  await runDriver()
}
