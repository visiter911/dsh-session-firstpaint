#!/usr/bin/env node
/**
 * R8 最小复现：大会话 fork → 子会话**落盘失败**。
 *
 * ## 为什么单独一个脚本（而不是并进 probe-persistence.mjs）
 *
 * `probe-persistence.mjs` 的 44 条路径默认 `compression: "none"` 且不注入
 * `rangeRead`，因此**「回盘成功」这一类路径基本没被覆盖**——任何需要回盘的
 * 场景都会退化成 `read-empty` → 一律拒绝，正好掩盖了本脚本要测的东西。
 *
 * 这个脚本用**真 zstd 后端 + 真 `createRangeReader` + 生产接法 `sessionOf`**，
 * 是唯一能走到 R8 的组合。
 *
 * ## 现状（0.5.7）
 *
 * `prepare` 阶段的回盘**是成功的**（`WINDOW-SEED-REHYDRATE sources=1 replaced=3`），
 * 子会话内容正确；但**子会话落盘**时 `write-guard.repairBatch` 只用子会话 id
 * 回盘（`rangeReader({ id: sessionId })`），而 fork 子会话的骨架真身在**父会话
 * 文件**里 → 读不到 → `refuseBatch` 整批拒绝。
 *
 * `refuseBatch` 本身行为正确（宁拒勿坏，见 R0）；缺的是**按来源分组回盘**
 * （`rehydrateSeed` / `rehydrateForWrite` 都已按 `skeletonSourceOf` 分组，
 * 只有 write-guard 这条漏了）。
 *
 * ## 用法
 *
 *     node tools/repro-r8-fork-write.mjs
 *
 * 退出码（与主探针 probe-persistence.mjs 统一为「健康即 0」）：
 *   0 = R8 已修（落盘成功 + 正文已补回 + 无合成 id 泄漏）
 *   1 = R8 仍在（落盘被拒）或行为与记录不符
 * 所有写操作都在 `os.tmpdir()` 下的临时目录，结束即删。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 宿主 @deepseek-ai 包根。 */
const HOST = 'C:/Users/cheny/AppData/Local/Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/'

/** 本插件 lib 根。 */
const PLUGIN_LIB = new URL('../lib/', import.meta.url).href

/** 触发窗口化所需的最小事件数（与 `windowed-log` 的 MIN_EVENTS 一致）。 */
const MIN_EVENTS = 3000

/**
 * 造一份能通过 v4 校验、窗口化后会产生骨架的事件序列。
 *
 * 关键：seq 3 的 `user/message` 被 seq 4 的 `replace` 遮蔽 → 不进 `surface.nodes`
 * → 在窗口外会被骨架化，且骨架形状合法（`content: []`）。
 *
 * @returns {object[]} 事件（seq 从 0 连续）。
 */
function fixture() {
  let seq = 0
  const ev = (type, data, extra) => ({ type, seq: seq++, time: 1000 + seq, data, ...extra })
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('system/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'sys',
        role: 'system',
        source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'SYS' }],
      },
    }, { surfaceOp: 'append' }),
    // seq 3：会被骨架化的被遮蔽消息
    ev('user/message', {
      id: 'u-old',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'SECRET-SHADOWED' }],
    }, { surfaceOp: 'append' }),
    // seq 4：replace 掉 seq 3
    ev('user/message', {
      id: 'u-new',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'REPLACEMENT' }],
    }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] }),
    ev('user/message', {
      id: 'u-vis',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'VISIBLE' }],
    }, { surfaceOp: 'append' }),
  ]
  for (let i = 0; i < MIN_EVENTS; i += 1) {
    events.push(ev('session/title', { title: `t${i}`, messageSeqs: [5], source: { kind: 'fallback' } }))
  }
  events.push(ev('step/end', { turn: 1, step: 1 }), ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  return events
}

/**
 * 入口。
 *
 * @returns {Promise<void>}
 */
async function main() {
  const host = pathToFileURL(HOST).href
  const { Context } = await import(`${host}cordis/lib/index.js`)
  const backend = await import(`${host}dsh-session-persistence-jsonl/lib/index.js`)
  const { SessionStore, buildForkSeed } = await import(`${host}dsh-session/lib/index.js`)
  const windowed = await import(`${PLUGIN_LIB}windowed-log.js`)
  const slim = await import(`${PLUGIN_LIB}slim-events.js`)
  const writeGuard = await import(`${PLUGIN_LIB}write-guard.js`)
  const rangeReaderMod = await import(`${PLUGIN_LIB}range-reader.js`)

  const root = mkdtempSync(join(tmpdir(), 'fp-r8-'))
  const diag = []
  try {
    // zstd 是必须的：range-reader 的 scanZstdFrames 只认 zstd 帧
    const ctx = new Context()
    await backend.apply(ctx, { root, compression: 'zstd', listConcurrency: 2 })
    const persistence = ctx.get('sessionPersistence')
    const store = new SessionStore(ctx)

    // 生产接法：真 rangeReader + write-guard 的 sessionOf 接 store.get
    const rangeRead = rangeReaderMod.createRangeReader({ sessionsRoot: root, diag: (l) => diag.push(`RR:${l}`) })
    const stopGuard = writeGuard.installWriteGuard({
      persistence,
      sessionsRoot: root,
      sessionOf: (id) => store.get(id),
      diag: (l) => diag.push(`WG:${l}`),
    })
    windowed.installWindowedLog({
      sessions: store,
      windowEvents: 50,
      enabled: true,
      rangeRead,
      diag: (l) => diag.push(`WL:${l}`),
    })

    // 1. 造并落盘一个大会话
    const events = fixture()
    const handle = await persistence.create(
      { version: 4, id: 's-big', createdAt: Date.now(), cwd: 'C:/tmp', isSeeded: false },
      { inheritedEventCount: 0 },
    )
    await handle.append(events)
    await handle.flush()
    await handle.close()

    // 2. 冷读 → 进 store → 触发窗口化
    const readHandle = await persistence.open('s-big', 'read')
    const loaded = await readHandle.read(0, undefined)
    const header = readHandle.header
    await readHandle.close()
    const source = store.prepare('s-big', {
      seed: loaded.events,
      meta: header,
      inheritedEventCount: 0,
      eventState: loaded.eventState,
    })
    store.enter(source)
    store.announce(source)
    const sourceSkeletons = []
    for (let i = 0; i < source.log.length; i += 1) if (slim.isSkeletonEvent(source.log[i])) sourceSkeletons.push(i)

    // 3. fork（api-session-controller:814 的真实形状）
    const boundary = source.seq - 8
    const seed = buildForkSeed(source.snapshotEvents(), boundary)
    const seedSkeletons = seed.filter((event) => slim.isSkeletonEvent(event)).length
    // 生产形态：agent-loop:1662 用 `persistence.create(session.header)`，
    // 内存会话 id 与写盘 header.id 是**同一个**。此处刻意保持同 id，
    // 否则 provenanceOf(写盘 id) 为 undefined，测的就不是生产路径了。
    const childId = 'session-child-repro'
    const child = store.prepare(childId, {
      seed,
      meta: { cwd: 'C:/tmp', isSeeded: true },
      inheritedEventCount: boundary + 1,
    })
    store.enter(child)
    store.announce(child)

    // 4. 子会话落盘（create 路径：storedCount = 0 → 切片 [0,total) 含骨架）
    const suffix = child.snapshotEvents(0)
    const skeletonsInSuffix = suffix.filter((event) => slim.isSkeletonEvent(event)).map((event) => event.seq)
    // 用 child.header（同 id）而不是另造一个 id —— 与生产一致
    const childHandle = await persistence.create(child.header, {
      inheritedEventCount: child.inheritedEventCount,
    })
    let writeError
    try {
      await childHandle.append(suffix)
      await childHandle.flush()
    } catch (error) {
      writeError = error
    } finally {
      await childHandle.close().catch(() => {})
    }

    let childDisk = ''
    try {
      childDisk = readFileSync(join(root, '--C-tmp--', childId, 'session.v4.jsonl.zstd')).length > 0
        ? '(zstd artifact exists)'
        : '(empty artifact)'
    } catch {
      childDisk = '(no artifact — child never materialized)'
    }

    // 正文校验：不只看"写成功"，还要确认被骨架化的正文真的补回来了
    let bodyRestored = false
    let skeletonLeak = false
    if (writeError === undefined) {
      try {
        const back = await persistence.open(childId, 'read')
        const rd = await back.read(0, undefined)
        await back.close()
        const seq3 = rd.events.find((event) => event.seq === 3)
        bodyRestored = JSON.stringify(seq3?.data ?? {}).includes('SECRET-SHADOWED')
        skeletonLeak = JSON.stringify(rd.events).includes('"skeleton-')
      } catch { /* 读不回按未恢复处理 */ }
    }

    const prepareRehydrated = diag.some((line) => /WINDOW-SEED-REHYDRATE/.test(line))
    const refused = diag.some((line) => /WRITEGUARD-REFUSE/.test(line))

    console.log('='.repeat(88))
    console.log('R8 复现：大会话 fork → 子会话落盘')
    console.log('='.repeat(88))
    console.log(`源会话窗口化骨架        : seq=[${sourceSkeletons.slice(0, 10)}] 共 ${sourceSkeletons.length} 条`)
    console.log(`fork 种子里的骨架        : ${seedSkeletons} 条`)
    console.log(`子会话落盘切片里的骨架   : seq=[${skeletonsInSuffix.slice(0, 10)}] 共 ${skeletonsInSuffix.length} 条`)
    console.log(`prepare 阶段回盘成功?    : ${prepareRehydrated}`)
    console.log(`write-guard 整批拒绝?    : ${refused}`)
    console.log(`子会话 append 结果       : ${writeError === undefined ? '写入成功' : `${writeError.constructor.name}: ${writeError.message.slice(0, 120)}`}`)
    console.log(`子会话磁盘产物           : ${childDisk}`)
    console.log(`被骨架化正文已恢复?      : ${bodyRestored}`)
    console.log(`合成 id 泄漏到磁盘?      : ${skeletonLeak}`)
    console.log('')
    console.log('关键 diag：')
    for (const line of diag.filter((l) => /WINDOW-SEED|WRITEGUARD-REFUSE|RANGE-MISS/.test(l))) {
      console.log(`  ${line.slice(0, 150)}`)
    }
    console.log('')

    // 判定：R8 = prepare 能回盘但落盘被拒。
    //   refused && writeError                       -> R8 存在（未修）
    //   !writeError && bodyRestored && !skeletonLeak -> R8 已修（期望状态）
    const reproduced = refused && writeError !== undefined
    const fixed = !writeError && bodyRestored && !skeletonLeak
    if (reproduced) {
      console.log('结论：R8 **仍然存在** —— prepare 能回盘，但子会话落盘被拒。')
      console.log('提示：写盘钩子的判据必须跨拷贝成立（合成 id / seq / provenance 注册表），')
      console.log('      不能用 isSkeletonEvent / skeletonSourceOf —— 钩子拿到的是克隆件（见 R2）。')
    } else if (!writeError && bodyRestored && !skeletonLeak) {
      console.log('结论：R8 **已修复** ✓ —— 子会话落盘成功，且被骨架化的正文已从父会话补回。')
      console.log('根因回顾：宿主的 persistBatch 钩子拿到的永远是克隆件（:119 克隆 → :236 钩子），')
      console.log('          标记与 WeakMap 来源都不过拷贝边界，所以只能靠按 sessionId 登记的 provenance。')
    } else {
      console.log('结论：行为与 R8 记录**不符** —— 落盘仍失败但原因不同。请核对上面的 diag。')
    }
    console.log('')
    // 退出码与主探针统一：**符合当前结论才 0**。
    //   R8 已修 -> 0（健康）
    //   R8 仍在 -> 1（有缺陷，应当报警）
    console.log(`退出码：${fixed ? 0 : 1}（0 = R8 已修/健康 ；1 = R8 仍在或行为不符）`)
    console.log('='.repeat(88))

    stopGuard()
    process.exit(fixed ? 0 : 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await main().catch((error) => {
  console.error('复现脚本自身失败：', error)
  process.exit(1)
})
