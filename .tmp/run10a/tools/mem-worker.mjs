#!/usr/bin/env node
/**
 * mem-worker — 在**全新子进程**里量一个 n 的窗口化骨架常驻堆。
 *
 * 为什么必须独立进程：同进程里连续量多个 n 时，上一轮的 `Session.create`
 * 深拷贝/冻结产物不会立刻被 GC 掉，`base` 被污染（实测把 100k 压到 0.49 MB，
 * 斜率变成负数）。`tools/host-contract.mjs` 早就记过这条：同一形态从 64 B/ev
 * 抬到 80 B/ev，纯净进程里才是真值。
 *
 * 用法：node --expose-gc tools/mem-worker.mjs <n>
 * 输出：最后一行 JSON `{ n, resident, skels, logLen, before, after }`
 *
 * 口径实测（2026-12-08，本机）：
 *   n=10000  → resident 2.59 MB, skels 8000,  logLen 10001
 *   n=50000  → resident 13.94 MB, skels 48000, logLen 50001
 *   n=100000 → resident 27.68 MB, skels 98000, logLen 100001
 * `logLen` 恒为 `n + 1`：宿主 `Session.create` 会在 seed 末尾追加一条
 * `session/end-seed` 哨兵事件（已单独核实，不是漏算/多算）。
 */
import { installWindowedLog } from '../lib/windowed-log.js'
import { isSkeletonEvent } from '../lib/slim-events.js'

const HOST_ROOT = process.env.DSH_HOST_MODULES
  ?? 'C:/Users/cheny/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai'

const n = Number(process.argv[2])
if (!Number.isInteger(n) || n <= 0) {
  console.error('用法：node --expose-gc tools/mem-worker.mjs <n>')
  process.exit(2)
}

const base = `file:///${HOST_ROOT.replace(/^\/+/, '')}`
const { Session } = await import(`${base}/dsh-session/lib/index.js`)

const gc3 = () => {
  for (let i = 0; i < 3; i++) globalThis.gc()
  return process.memoryUsage().heapUsed
}

/** 造一个「真实形态」会话：绝大多数是 log-only，约 10% 是 surface 消息。 */
function makeLive(count, tag) {
  const out = []
  let s = 0
  const push = (e) => { e.seq = s++; out.push(e) }
  push({
    type: 'system/message', time: 1, surfaceOp: 'append',
    data: { message: { id: `${tag}-sys`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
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

class MemStore {
  constructor(events) {
    this.map = new Map()
    this.src = events
  }
  prepare(id, options) {
    const meta = options?.meta ?? { version: 4, id, createdAt: 1, cwd: 'C:\\x', isSeeded: false }
    const session = Session.create(id, options?.seed, meta, options?.inheritedEventCount, [])
    session.header = meta
    session.__src = this.src
    this.map.set(id, session)
    return session
  }
}

const header = { version: 4, id: 'session-mem', createdAt: 1, cwd: 'C:\\x', isSeeded: false }

const before = gc3()
let events = makeLive(n, `s${n}`)
const store = new MemStore(events)
const handle = installWindowedLog({
  sessions: store,
  windowEvents: 2000,
  enabled: true,
  rangeRead: (session, from, to) => (session.__src ?? []).slice(from, to).map((e) => structuredClone(e)),
  diag: () => {},
})
const live = store.prepare('session-mem', { seed: events, meta: header })
let skels = 0
for (const e of live.log) if (isSkeletonEvent(e)) skels += 1
const logLen = live.log.length

// 切断全部指向「原始完整事件数组」的引用，否则量到的是两份数据。
events = null
store.src = null
live.__src = null
handle.stop()

const after = gc3()
console.log(JSON.stringify({ n, resident: after - before, skels, logLen, before, after }))
