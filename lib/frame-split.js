/**
 * 分帧写入补丁：把「一次性写入的全部事件」切成多个小帧。
 *
 * ## 问题（2026-12-04 实测）
 *
 * 某 fork 会话文件 16.25 MB / 108 帧，但事件分布极度畸形：
 *
 * ```
 * 帧 0:      1 条   header
 * 帧 1:  54,721 条  压缩 16.1 MB → 解压 131.90 MB   ← 99.9% 全在这一帧
 * 帧 2-107: 各 1-7 条
 * ```
 *
 * 读一条 seq 30000 的事件要解压 **131.90 MB / 404.5 ms**，因为尾部事件
 * 和它挤在同一个 zstd 帧里。
 *
 * 根因是 `encodeMaterialization` 把 fork 的全部 seed 一次性压成一帧：
 *
 * ```js
 * const body = eventLines(events) + '\n'
 * const eventFrame = await compressZstdFrame(body)   // 54,721 条 → 一帧
 * ```
 *
 * ## 验证过的改造（外部验证，用宿主真实实现）
 *
 * 按 500 条/帧重新分帧后：
 *
 * | 项 | 结果 |
 * |---|---|
 * | 逐行内容（54,943 行） | **完全一致** |
 * | 宿主 `JsonlSessionPersistence.open()` | **读到 54,942 事件，seq 连续** |
 * | 只解压尾帧 | 111 KB / **1.03 ms**（原 16.1 MB / 404.5 ms） |
 * | **提速** | **393 倍** |
 * | 峰值内存 | **131.90 MB → 0.63 MB** |
 * | 文件体积 | 16.25 → 17.20 MB（+5.8%，小帧压缩率略降） |
 *
 * ## 为什么这个改动安全
 *
 * - zstd 多帧格式**本来就是合法的**：现状 108 帧里 107 个都小于 34 KB
 * - 宿主读侧 `scanZstdFrames` 已支持任意多帧
 * - 唯一变化是帧边界变密，**字节内容与事件顺序完全不变**
 *
 * ## 补的是什么
 *
 * `encodeMaterialization`（fork/seed 路径）是唯一会产生巨帧的地方；
 * `encodeEventBatch`（正常 append）每次只有几条事件，本来就不会大。
 * 但为了防御「一次 append 大批量」，两条路径都按同一上限切分。
 */

import { prototypeWith } from './utils.js'

/** 打补丁标记，避免热重载重复包装。 */
const PATCHED = Symbol.for('dsh.sessionFirstpaint.frameSplit')

/**
 * 每帧最多包含多少个事件。
 *
 * 500 条的选择依据：实测该会话平均每事件约 2.4 KB（解压后），
 * 500 条 ≈ 1.2 MB 解压量 ≈ 单帧解压 1 ms 量级。再小则帧数过多、
 * 压缩率下降更明显；再大则单帧解压超过几 ms，失去「按需读」的意义。
 */
const EVENTS_PER_FRAME = 500

/**
 * 按需产出每帧至多 `perFrame` 条（**生成器**，不建「全部块」数组）。
 *
 * 内存：任意时刻只有当前一块（≤ `perFrame` 条引用）；不把整份事件复制成
 * `chunks[]`（旧实现会新建 length = ceil(n/perFrame) 的数组并把全部 slice 都留在堆上）。
 *
 * @param {readonly object[]} events - 事件。
 * @param {number} [perFrame] - 每帧最大事件数。
 * @yields {object[]} 当前块（长度 ≤ perFrame）。
 */
function* chunkEvents(events, perFrame = EVENTS_PER_FRAME) {
  for (let i = 0; i < events.length; i += perFrame) {
    yield events.slice(i, i + perFrame)
  }
}

/**
 * 安装分帧补丁。
 *
 * @param {object} options - 安装参数。
 * @param {object} options.persistence - `ctx.sessionPersistence`。
 * @param {number | undefined} options.eventsPerFrame - 覆盖每帧事件上限（测试用）。
 * @param {(line: string) => void} options.diag - 输出。
 * @returns {() => void} 卸载函数。
 */
export function installFrameSplit({ persistence, eventsPerFrame, diag }) {
  const limit = typeof eventsPerFrame === 'number' && eventsPerFrame > 0
    ? eventsPerFrame
    : EVENTS_PER_FRAME

  const proto = prototypeWith(persistence, 'encodeMaterialization')
  if (proto === undefined) {
    diag('FRAMESPLIT-SKIP encodeMaterialization-not-found') //#FSP:00E2C
    return () => {}
  }
  if (typeof proto[PATCHED] === 'function') {
    try {
      proto[PATCHED]()
    } catch {
      // 旧补丁摘除失败不阻止新补丁安装。
    }
  }

  const originalMaterialization = proto.encodeMaterialization
  const originalBatch = proto.encodeEventBatch
  const stats = { split: 0, frames: 0, passthrough: 0 }

  /**
   * 分帧版 encodeMaterialization：header 单独一帧 + 每 N 条事件一帧。
   *
   * 签名与返回值必须与原实现一致（返回 Buffer）。
   *
   * @param {object} meta - 会话元信息。
   * @param {number} inheritedEventCount - fork 继承前缀长度。
   * @param {readonly object[]} events - 要写入的事件。
   * @returns {Promise<Buffer | string>} 编码后的字节（`'none'` 透传宿主实现时是**字符串**，zstd 为 Buffer）。
   */
  async function encodeMaterialization(meta, inheritedEventCount, events) {
    // 事件数在阈值内时完全走原实现，避免任何行为差异。
    if (!Array.isArray(events) || events.length <= limit || this.compression === 'none') {
      stats.passthrough += 1
      return originalMaterialization.call(this, meta, inheritedEventCount, events)
    }

    // 复用原实现的 header 序列化方式：借一次「空事件」调用拿到 header 帧。
    const headerOnly = await originalMaterialization.call(this, meta, inheritedEventCount, [])
    // 只累加**压缩后的 Buffer**（总字节 = 输出文件大小，不是事件数组）；
    // 事件块由生成器逐块产出，任何时刻只有当前一块（≤ limit 条引用）。
    const parts = [headerOnly]
    let frames = 1
    for (const chunk of chunkEvents(events, limit)) {
      parts.push(await originalBatch.call(this, chunk))
      frames += 1
    }
    stats.split += 1
    stats.frames += frames
    return Buffer.concat(parts)
  }

  /**
   * 分帧版 encodeEventBatch：一次 append 事件过多时也切开。
   *
   * @param {readonly object[]} events - 要写入的事件。
   * @returns {Promise<Buffer | string>} 编码后的字节（`compression:'none'` 时宿主返回**字符串**，zstd 时为 Buffer）。
   */
  async function encodeEventBatch(events) {
    // ## #16：`compression: 'none'` 必须**整体透传**（与 encodeMaterialization 同口径）
    //
    // 未压缩时宿主 `encodeEventBatch`（vendor persistence-jsonl:4560-4563）返回的是
    // **字符串** `body`（eventLines + '\n'），只有 zstd 才返回 Buffer。而分帧路径在
    // 末尾 `Buffer.concat(parts)` 对「字符串列表」调用 → `ERR_INVALID_ARG_TYPE`：
    // 501 条 append 实测报错并丢掉整批（先写 11 条时只剩 11 条）。
    //
    // 未压缩文件本来就是逐行文本、没有「帧」可切；切开再拼也只是字符串拼接，
    // 既无读侧收益，又引入类型错误。所以与 encodeMaterialization 的 `'none'` 分支
    // 一样：不切分、原样交给宿主实现。
    if (!Array.isArray(events) || events.length <= limit || this.compression === 'none') {
      return originalBatch.call(this, events)
    }
    // 同 encodeMaterialization：块按需产出，`parts` 只装压缩 Buffer（= 输出字节）。
    const parts = []
    let frames = 0
    for (const chunk of chunkEvents(events, limit)) {
      parts.push(await originalBatch.call(this, chunk))
      frames += 1
    }
    stats.split += 1
    stats.frames += frames
    return Buffer.concat(parts)
  }

  Object.defineProperty(proto, 'encodeMaterialization', {
    value: encodeMaterialization,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  if (typeof originalBatch === 'function') {
    Object.defineProperty(proto, 'encodeEventBatch', {
      value: encodeEventBatch,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }

  const timer = setInterval(() => {
    if (stats.split === 0) return
    diag(`FRAMESPLIT split=${stats.split} frames=${stats.frames} passthrough=${stats.passthrough} limit=${limit}`) //#FSP:01DE0
    stats.split = 0
    stats.frames = 0
    stats.passthrough = 0
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  const restore = () => {
    clearInterval(timer)
    if (proto.encodeMaterialization === encodeMaterialization) {
      Object.defineProperty(proto, 'encodeMaterialization', {
        value: originalMaterialization,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    if (typeof originalBatch === 'function' && proto.encodeEventBatch === encodeEventBatch) {
      Object.defineProperty(proto, 'encodeEventBatch', {
        value: originalBatch,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    }
    // HMR 迟到 cleanup：只清自己那一代的 marker；新实例接管后这里不得删新 marker。
    if (proto[PATCHED] === restore) delete proto[PATCHED]
  }
  proto[PATCHED] = restore
  diag(`FRAMESPLIT-ARMED eventsPerFrame=${limit}`) //#FSP:021F7
  return restore
}
