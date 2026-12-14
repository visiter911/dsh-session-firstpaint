/**
 * 公共运行时补丁工具与冻结判定辅助。
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Windows **长路径阈值**：路径超过这么多字符就走 `\\?\` 命名空间形式（F9）。
 *
 * 取 240 而不是 260：留给调用方拼接、临时文件后缀（`.tmp`）与扩展名，避免
 * 「父目录刚好 259 → 拼上文件名就爆」这种边界。
 */
export const LONG_PATH_THRESHOLD = 240

/**
 * Windows **长路径兜底**：超过 {@link LONG_PATH_THRESHOLD} 的路径转 `toNamespacedPath`。
 *
 * ## 为什么必须自己转（真机 F9）
 *
 * Node 在 Windows 上**不会**自动加 `\\?\` 前缀，而 Win32 默认 `MAX_PATH = 260`。
 * 会话日志全路径是 `<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd`
 * （workspace 名是 cwd 的转义形式，长 cwd 会很长；sessionId 36 字符）：一旦越过 260，
 * 所有 `readFileSync`/`statSync`/`openSync` 都返回 `ENOENT`/`ENAMETOOLONG`：
 *
 *   - 区间读 → 全 `RANGE-MISS`（正文补不上）；
 *   - 帧索引 / checkpoint → 静默失效（永远 rebuild、写不进）；
 *   - 历史页 → `PARENT-UNKNOWN`（正文不补）。
 *
 * 短路径**原样返回**（同一字符串，不产生新对象语义差异），所以现有行为零变化。
 *
 * @param {string} p - 文件/目录路径。
 * @param {((path: string) => void) | undefined} [onLongPath] - 走命名空间时回调（供各模块做 `longPathEscalated` 计数）。
 * @returns {string} 需要时是 `\\?\` 形式，否则原样返回 `p`。
 */
export function fsPath(p, onLongPath) {
  if (typeof p !== 'string' || p.length <= LONG_PATH_THRESHOLD) return p
  if (typeof onLongPath === 'function') onLongPath(p)
  return toNamespacedPath(p)
}

/**
 * 诊断用短 id。
 *
 * 会话 id 形如 `session-<redacted>-66b2-44ca-...`，直接 `slice(0, 8)` 会得到
 * 恒定的 `"session-"`，让所有会话在日志里无法区分。这里跳过 `session-` 前缀。
 *
 * @param {unknown} id - 会话 id。
 * @returns {string} 8 字符的可区分短 id。
 */
export function shortId(id) {
  const text = String(id ?? '')
  const stripped = text.startsWith('session-') ? text.slice('session-'.length) : text
  return stripped.slice(0, 8)
}

/**
 * 在对象原型链上找到「自己拥有」指定方法的原型。
 * @param {object} target - 服务实例。
 * @param {string} method - 方法名。
 * @returns {object | undefined} 拥有该方法的原型对象。
 */
export function prototypeWith(target, method) {
  if (target === null || target === undefined) return undefined
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    if (typeof Object.getOwnPropertyDescriptor(proto, method)?.value === 'function') return proto
  }
  return undefined
}

/**
 * O(1) 判定事件是否可安全共享（顶层与 data 均已冻结）。
 * @param {unknown} event - 待判定事件。
 * @returns {boolean} 是否冻结。
 */
export function isEventFrozen(event) {
  return event !== null
    && typeof event === 'object'
    && Object.isFrozen(event)
    && (event.data === null || typeof event.data !== 'object' || Object.isFrozen(event.data))
}

/**
 * 判断一个值是否已被深冻结（header 等小对象用）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 整张图是否都冻结。
 */
export function isDeeplyFrozen(value) {
  const pending = [value]
  const seen = new Set()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (!Object.isFrozen(node)) return false
    for (const key of Object.keys(node)) pending.push(node[key])
  }
  return true
}

/**
 * 深冻结一张事件图（顶层 + 所有嵌套对象/数组）。
 *
 * ## 必须与宿主 `freezeStoredEvent` 同语义（性能事故）
 *
 * `lib/fast-load.js` 复用 `coldLogMemo` 里的解码结果时有这条判定：
 *
 *     if (Object.isFrozen(event)) { shared += 1; mapped.push(event) }
 *     else { cloned += 1; mapped.push(structuredClone(event)) }
 *
 * 一个未冻结的事件就会触发整份 `structuredClone`。`lib/slim-events.js`
 * 产出的是**新对象**，天然未冻结，于是瘦身让这条零拷贝路径整条失效。
 * 实测（c6fe563f，20:12）：`shared=7756 cloned=766844` —— 766,844 次深拷贝
 * 把堆在 5 秒内从 2,085 MB 顶到 2,375 MB，再被 GC 清回 763 MB。省下的
 * 302 MB 常驻内存被这波垃圾潮基本抵掉。
 *
 * 所以瘦身结果在交给 `coldLogMemo` 之前必须深冻结。
 *
 * ## 为什么照抄宿主的迭代写法
 *
 * 递归会在超长嵌套（工具参数的深层对象）上爆栈。宿主用的是待办栈：
 *
 *     while (pending.length > 0) { pop → freeze → 把子对象压回栈 }
 *
 * 这里保持同样形状，语义与 `freezeStoredEvents` 逐字节一致，下游的
 * `isEventFrozen` 判定才成立。
 *
 * @param {object} event - 待冻结事件（原地冻结，返回同一引用）。
 * @returns {object} 已冻结的事件。
 */
export function freezeStoredEvent(event) {
  const pending = [event]
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === null || typeof current !== 'object') continue
    Object.freeze(current)
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        const child = current[index]
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    } else {
      for (const key in current) {
        const child = current[key]
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    }
  }
  return event
}

/**
 * 深冻结一组事件并冻结数组本身（宿主 `freezeStoredEvents` 的等价物）。
 *
 * @param {object[]} events - 事件数组。
 * @returns {object[]} 同一个数组，已冻结。
 */
export function freezeStoredEvents(events) {
  for (const event of events) freezeStoredEvent(event)
  return Object.freeze(events)
}

let dshSessionPromise

/**
 * 解析宿主 `@deepseek-ai/dsh-session` 模块（兼容 Electron asar、全局 npm `dsh web` 及自定义安装目录）。
 * @returns {Promise<object | undefined>} 模块命名空间或 undefined。
 */
export function resolveDshSession() {
  if (dshSessionPromise !== undefined) return dshSessionPromise
  dshSessionPromise = (async () => {
    try {
      const mod = await import('@deepseek-ai/dsh-session')
      if (mod !== null && typeof mod === 'object') return mod
    } catch {
      // 裸包名解析不到（如插件经 Junction 链接在仓库目录），继续尝试宿主入口解析。
    }

    const candidates = []
    if (typeof process.argv[1] === 'string' && process.argv[1] !== '') {
      try {
        const req = createRequire(process.argv[1])
        candidates.push(req.resolve('@deepseek-ai/dsh-session'))
      } catch {
        // 入口脚本路径下未找到，继续试其它候选。
      }
    }

    const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    candidates.push(join(dshHome, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))

    const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
    if (resources !== undefined) {
      candidates.push(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
      candidates.push(join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
    }

    const install = process.env.DSH_INSTALL_DIR
    if (typeof install === 'string' && install !== '') {
      candidates.push(join(install, 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
      candidates.push(join(install, '..', 'node_modules', '@deepseek-ai', 'dsh-session', 'lib', 'index.js'))
    }

    for (const candidate of candidates) {
      try {
        const url = candidate.startsWith('file:') ? candidate : pathToFileURL(candidate).href
        const mod = await import(url)
        if (mod !== null && typeof mod === 'object') return mod
      } catch {
        // 这个候选不可用，试下一个。
      }
    }
    return undefined
  })()
  return dshSessionPromise
}
