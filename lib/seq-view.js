/**
 * lib/seq-view.js - 惰性事件视图原语（feat/seq-view，纯 ESM / 零依赖 / 不 import 宿主包）。
 *
 * 用户红线 1：宿主/插件不得在任何位置持有完整真身数组，也不得用展开/slice/
 * Object.freeze([...]) 做全量拷贝。本模块只提供按需取值原语，自身不保存任何元素：
 *
 * - makeLazyEventsView 只闭合 { length, get, set } 三个引用，不建数组；
 * - makeShellView 在惰性视图上再叠一层按 seq 判断/物化，同样不建数组；
 * - materializeRange 是唯一允许产生数组的出口，且只对请求区间取值，
 *   返回数组长度恒等于 to - from；
 * - viewStats 提供 views / rangeMaterializations / peakRangeLength，
 *   用来在汇总行核对「没有整段拷贝」；
 * - assertNoFullArray 是导出但不自动执行的开发期自检。
 *
 * 为什么不用 Array（也不做伪数组陷阱）：
 * Array.isArray(view) === false 是硬要求：任何把视图当数组的代码路径都必须显式
 * 走 materializeRange，从而在 review 中可见。这里用显式对象 + length，只给 Proxy
 * 装 get/set 两个陷阱；不实现 ownKeys（枚举索引键会诱使 V8 物化），也不提供
 * slice/map/flat 等会隐式整段拷贝的方法。
 * 代价（有意）：Object.keys(view) 为空、JSON.stringify(view) 只得到 { length }；
 * 视图不能直接进持久化/序列化路径（会响亮失败，而不是静默拷贝）。
 *
 * 常驻成本：每个视图 = 一个 target 对象 + 一个 Proxy + 三个闭包引用；无元素缓存、
 * 无注册表、无模块级 Map。模块级只有三个整数计数器。
 */

/** 视图身份标记（Symbol，不挂自有字符串键）。 */
const VIEW_TAG = Symbol.for('dsh.sessionFirstpaint.seqView')
/** C/A：视图来源标记（'memory' = 内存支承，读它不会触发磁盘 IO；'disk' = D1 边界视图）。 */
const BACKING_TAG = Symbol.for('dsh.sessionFirstpaint.seqViewBacking')

let viewsCreated = 0

/** `splice`/`copyWithin` 的起点：ToIntegerOrInfinity + 相对索引，夹到 `[0, length]`。 */
function clampSpliceStart(start, length) {
  const number = toIntegerOrInfinity(start)
  if (number === Infinity) return length
  if (number === -Infinity) return 0
  return number < 0 ? Math.max(0, length + number) : Math.min(length, number)
}

/**
 * 原生 `splice`/`toSpliced` 的删除条数。
 *
 * **只有「实际参数个数 < 2」才删到末尾**；`splice(1, undefined)` 是**显式传入 undefined**，
 * 走 `ToIntegerOrInfinity(undefined) = 0` ⇒ **删 0 条**。
 *
 * 旧实现用 `deleteCount === undefined` 判断，把显式 undefined 和「没传」混为一谈，
 * 于是 `[1,2,3].splice(1, undefined)` 会删到末尾（应为返回 `[]`、长度不变）。
 * 调用方必须用 `arguments.length`（或 rest）把「传了几个实参」传进来。
 *
 * @param {unknown} deleteCount - 第二个实参。
 * @param {number} argCount - **实参个数**（含 start）；< 2 才算省略。
 * @param {number} lo - 归一化后的起点。
 * @param {number} length - 当前长度。
 * @returns {number} 删除条数，夹到 [0, length - lo]。
 */
function spliceDeleteCount(deleteCount, argCount, lo, length) {
  if (argCount < 2) return length - lo
  const number = toIntegerOrInfinity(deleteCount)
  if (number === Infinity) return length - lo
  if (number === -Infinity) return 0
  return Math.max(0, Math.min(length - lo, number))
}

/**
 * `length` 赋值被忽略时的提示（**不抛**；调用方看到的仍是 no-op 语义）。
 *
 * `perViewWarned` 是**每个视图一份**的 WeakSet（见下方工厂内的调用点），负责
 * **按 (view, 赋值, 实际长度) 去重**：同一个视图反复赋同一个错误长度只提示一次，
 * 换视图或换长度值才会再提示。这样既不会刷屏，也不会漏掉真实的行为偏差。
 */
function warnLengthIgnored(name, assigned, actual) {
  try {
    process.emitWarning(
      'seq-view: length assignment to ' + String(assigned) + ' ignored; view length stays '
      + String(actual) + ' (' + name + ')',
      'SeqViewWarning',
    )
  } catch {
    // 非 Node 宿主（没有 process）：静默；no-op 语义不变。
  }
}

let rangeMaterializations = 0
let peakRangeLength = 0

/**
 * `ToIntegerOrInfinity`（Array 方法参数语义）：ToNumber → NaN/±0 → 0，±Infinity 保留，其余截断。
 * 用一元 `+` 而不是 `Number()`：Symbol/BigInt 必须像原生一样抛 TypeError。
 * 与 `lib/compact-log.js:toIntegerOrInfinity` 实现一致（两处都不允许 import 对方）。
 * @param {unknown} value - 原始参数。
 * @returns {number} 整数或 ±Infinity。
 */
function toIntegerOrInfinity(value) {
  const number = +value
  if (Number.isNaN(number) || number === 0) return 0
  if (number === Infinity || number === -Infinity) return number
  return Math.trunc(number)
}

function indexOfKey(key) {
  if (typeof key !== 'string' || key.length === 0) return undefined
  if (key.length > 1 && key.charCodeAt(0) === 48) return undefined
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 48 || code > 57) return undefined
  }
  const index = Number(key)
  return Number.isSafeInteger(index) ? index : undefined
}

/**
 * 建一个惰性、类数组、非 Array 的事件视图。
 * 内存保证：元素只存在于调用方的 get 背后；本函数只保存 length 与回调引用。
 * 迭代器逐条 get(i)，任何时刻堆上最多一条临时事件。
 *
 * @param {object} options - { length, get, set, label }。
 * @returns {object} 类数组视图（Array.isArray 为 false）。
 */
/**
 * **共享的 slice 边界归一化**（2026-12-14，审计 #3a/#3c）。
 *
 * 语义对齐 ECMAScript 的 `Array.prototype.slice`（ToIntegerOrInfinity + 相对索引）：
 *   - 负值从末尾算：`v < 0 → length + v`；
 *   - 结果夹到 `[0, length]`（**上界也夹**，不再分配超长数组）；
 *   - `±Infinity` 按规范处理：`-Infinity → 0`，`+Infinity → length`；
 *   - `undefined` → 缺省值（start 缺省 0 / end 缺省 length）。
 *
 * 早先的 `Number(v) | 0` 会把 `Infinity` 变成 **0**（`Infinity | 0 === 0`），
 * 于是 `slice(0, Infinity)` 返回 `[]`；`tail.slice(-5)` 也退化成 `0`（整段拷贝）。
 *
 * @param {unknown} start - 起点（含）。
 * @param {unknown} end - 终点（不含）。
 * @param {number} length - 目标长度（非负安全整数）。
 * @returns {{ from: number, to: number }} 归一化后的 `[from, to)`。
 */
export function normalizeSliceBounds(start, end, length) {
  const len = Number.isSafeInteger(length) && length > 0 ? length : 0
  /** ToIntegerOrInfinity（简化：非数字/NaN → 0；保留 ±Infinity）。 */
  const toInt = (value, fallback) => {
    if (value === undefined) return fallback
    const number = Number(value)
    if (Number.isNaN(number)) return 0
    if (number === Infinity) return Infinity
    if (number === -Infinity) return -Infinity
    return Math.trunc(number)
  }
  const clamp = (value) => {
    if (value === Infinity) return len
    if (value === -Infinity) return 0
    if (value < 0) return Math.max(0, len + value)
    return Math.min(len, value)
  }
  const from = clamp(toInt(start, 0))
  const to = clamp(toInt(end, len))
  return { from, to }
}

export function makeLazyEventsView(options = {}) {
  const { get, set, label, backing, lazyToReversed, resize } = options
  // ## 动态长度（P2）
  //
  // 视图闭包里的 `length` 若取创建时的快照，一旦背衬通过 `resize` 增删元素
  // （`pop`/`shift`/`unshift`/`splice`），后续所有以它为准的读写都会算错。
  // 这里把它变成**函数**：背衬提供了 `options.lengthOf()` 就实时读，否则退回创建时的
  // `options.length`（纯只读/无 resize 的视图行为与之前**完全相同**）。
  const lengthOf = typeof options.lengthOf === 'function'
    ? () => {
      const live = options.lengthOf()
      return Number.isSafeInteger(live) && live >= 0 ? live : options.length
    }
    : () => options.length
  // ## 每视图去重（P3）：同一个视图反复赋同一个错误 length 只提示一次。
  // 换视图（各自一个 Set）或长度值变化时才会再提示。
  const warnedLengthAssignments = new Set()
  // 入参校验仍以**创建时**的 length 为准（它是惰性窗口的静态上限声明）。
  if (!Number.isSafeInteger(options.length) || options.length < 0) {
    throw new RangeError('makeLazyEventsView: lengthOf() must be a non-negative safe integer') //#FSP:02195
  }
  if (typeof get !== 'function') throw new TypeError('makeLazyEventsView: get must be a function') //#FSP:02222
  if (set !== undefined && typeof set !== 'function') {
    throw new TypeError('makeLazyEventsView: set must be a function when provided') //#FSP:022AD
  }
  const name = typeof label === 'string' && label !== '' ? label : 'seq-view'
  // target 用 null 原型：不继承 slice/map 等任何会触发整段拷贝的 Array 方法。
  const target = Object.create(null)
  // `configurable: true` 是 **Proxy 不变量**要求：target 上不可配置又不可写的属性，
  // `set` 陷阱不能对它返回 true（否则抛不变量错误）；返回 false 则严格模式赋值抛
  // `'set' on proxy: trap returned falsish`。两者都会让「把视图当数组」的代码崩掉。
  Object.defineProperty(target, 'length', { value: lengthOf(), enumerable: true, writable: false, configurable: true })
  Object.defineProperty(target, 'at', {
    value: (index) => {
      // ## Array.prototype.at 规范：`ToIntegerOrInfinity(index)` 后再判相对位置。
      //
      // 早先写 `Number.isSafeInteger(index)` → `at('1')` / `at(1.9)` / `at(-0.5)` /
      // `at(NaN)` 全部返回 undefined，而原生分别返回元素 1 / 1 / 0 / 0（对拍见
      // `tools/probe-seqview-array-semantics.mjs`）。这里与 `compact-log.asView()` 同款：
      // 一元 `+` 实现 ToNumber（Symbol/BigInt 像原生一样抛 TypeError），NaN → 0，±Infinity 保留。
      const number = toIntegerOrInfinity(index)
      // `at(±Infinity)` 越界 ⇒ undefined（原生一致）。
      if (number === Infinity || number === -Infinity) return undefined
      const at = number < 0 ? lengthOf() + number : number
      if (at < 0 || at >= lengthOf()) return undefined
      return get(at)
    },
    enumerable: false,
  })
  Object.defineProperty(target, Symbol.iterator, {
    value: function* iterate() {
      for (let index = 0; index < lengthOf(); index += 1) yield get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, VIEW_TAG, { value: true, enumerable: false })
  Object.defineProperty(target, BACKING_TAG, { value: backing === 'memory' ? 'memory' : 'disk', enumerable: false })
  // ## W1（2026-12-14）：补齐**数组消费者**用到的方法
  //
  // 宿主/插件里有 `events.map(...)`（`fast-load.js:361→370`）、`findLast`（title）、
  // `slice`/`forEach`/`entries`。视图原先只有 `length`/`[i]`/`iterator`/`at`，
  // 这些消费者会直接 `TypeError`。这里全部实现为**惰性/按需**：
  //   - `forEach`/`some`/`every`/`find`/`findLast`/`entries`：逐条 `get`，**不建数组**；
  //   - `map`/`filter`/`slice`：消费者明确要一个新数组（契约内），**只读它要的条数**；
  //   - 不提供 `sort`/`reverse`/`splice`（会就地改视图或语义不清）；
  //   - **不提供 `concat`**（审计 #3c：注释曾声称提供，但实际**从未挂载** —— 注释已删；
  //     若将来要加，必须同样走 `normalizeSliceBounds` 语义）。
  /** 归一化 slice 边界（共享实现，见 {@link normalizeSliceBounds}）。 */
  const lc = (start, end) => normalizeSliceBounds(start, end, lengthOf())
  Object.defineProperty(target, 'forEach', {
    value: (callback, thisArg) => {
      for (let index = 0; index < lengthOf(); index += 1) callback.call(thisArg, get(index), index, view)
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'entries', {
    value: function* entries() {
      for (let index = 0; index < lengthOf(); index += 1) yield [index, get(index)]
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'keys', {
    value: function* keys() {
      for (let index = 0; index < lengthOf(); index += 1) yield index
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'values', {
    value: function* values() {
      for (let index = 0; index < lengthOf(); index += 1) yield get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'some', {
    value: (callback, thisArg) => {
      for (let index = 0; index < lengthOf(); index += 1) if (callback.call(thisArg, get(index), index, view)) return true
      return false
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'every', {
    value: (callback, thisArg) => {
      for (let index = 0; index < lengthOf(); index += 1) if (!callback.call(thisArg, get(index), index, view)) return false
      return true
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'find', {
    value: (callback, thisArg) => {
      for (let index = 0; index < lengthOf(); index += 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'findLast', {
    value: (callback, thisArg) => {
      for (let index = lengthOf() - 1; index >= 0; index -= 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) return value
      }
      return undefined
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'findIndex', {
    value: (callback, thisArg) => {
      for (let index = 0; index < lengthOf(); index += 1) {
        if (callback.call(thisArg, get(index), index, view)) return index
      }
      return -1
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'findLastIndex', {
    value: (callback, thisArg) => {
      for (let index = lengthOf() - 1; index >= 0; index -= 1) {
        if (callback.call(thisArg, get(index), index, view)) return index
      }
      return -1
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'map', {
    value: (callback, thisArg) => {
      const out = new Array(lengthOf())
      for (let index = 0; index < lengthOf(); index += 1) out[index] = callback.call(thisArg, get(index), index, view)
      return out
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'filter', {
    value: (callback, thisArg) => {
      const out = []
      for (let index = 0; index < lengthOf(); index += 1) {
        const value = get(index)
        if (callback.call(thisArg, value, index, view)) out.push(value)
      }
      return out
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'flatMap', {
    value: (callback, thisArg) => {
      const out = []
      for (let index = 0; index < lengthOf(); index += 1) {
        const mapped = callback.call(thisArg, get(index), index, view)
        if (Array.isArray(mapped) || isLazyEventsView(mapped)) {
          for (let pos = 0; pos < mapped.length; pos += 1) out.push(mapped[pos])
        } else out.push(mapped)
      }
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'slice', {
    value: (start, end) => {
      const { from, to } = lc(start, end)
      // 上界已夹到 `length`（`normalizeSliceBounds`）⇒ 不会再分配超长数组/填 undefined。
      const out = new Array(Math.max(0, to - from))
      for (let index = from; index < to; index += 1) out[index - from] = get(index)
      return out
    },
    enumerable: false,
  })
  // ## 补 `toReversed`（宿主全部 `snapshotEvents()` 调用点里唯一缺的方法）
  //
  // `dsh-agent-loop/lib/index.js:326`：
  //
  //     return session.snapshotEvents().toReversed();
  //
  // 视图原先没有该方法 → 该路径 TypeError。语义按 `Array.prototype.toReversed`：
  // **返回新真数组**（消费者本来就要数组，属契约内），不修改视图；逐条 `get` 反向填，
  // 只读 length 条，不复制元素本体。
  Object.defineProperty(target, 'toReversed', {
    value: lazyToReversed === true
      ? () => makeLazyEventsView({ length: lengthOf(), label: name + ':reversed', get: (index) => get(lengthOf() - 1 - index) })
      : () => {
      const out = new Array(lengthOf())
      for (let index = 0; index < lengthOf(); index += 1) out[index] = get(lengthOf() - 1 - index)
      return out
    },
    enumerable: false,
  })

  // ## 原生数组方法补齐（只读/惰性边界内；对拍见 `tools/probe-seqview-array-semantics.mjs`）
  //
  // 视图是**只读窗口**，所以分两类处理：
  //   - **读型**（`concat`/`flat`/`flatMap`/`toSorted`/`toSpliced`/`with`）：按原生语义
  //     返回新数组，绝不修改视图；只 `get` 它需要的下标。
  //   - **就地型**（`fill`/`pop`/`shift`/`unshift`/`splice`/`copyWithin`/`sort`）：
  //     - 视图有 `set`（可写背衬）⇒ 按原生语义真改，返回原生结果；
  //     - 视图只读（无 `set`）⇒ **整体 no-op**：`pop`/`shift` 返回 undefined、`splice` 返回 []、
  //       `fill`/`copyWithin`/`sort` 返回视图自身；**绝不**「假装改成功」再丢掉改动。
  const isWritable = () => set !== undefined

  /**
   * **当前**长度（动态读，不缓存创建时的常量）。
   *
   * 视图闭包里的 `length` 是**创建时**的快照；一旦背衬通过 `resize` 增删元素
   * （`pop`/`shift`/`unshift`/`splice`），闭包常量就会过期，导致后续
   * `length` / `slice` / `at` / `splice` 全部算错。这里优先读背衬的
   * `options.lengthOf()`（若提供），否则退回闭包常量（纯只读视图的行为不变）。
   */
  const currentLength = () => {
    if (typeof options.lengthOf === 'function') {
      const live = options.lengthOf()
      if (Number.isSafeInteger(live) && live >= 0) return live
    }
    return lengthOf()
  }

  Object.defineProperty(target, 'reduce', {
    value: (...args) => {
      const callback = args[0]
      if (typeof callback !== 'function') throw new TypeError('callback is not a function') //#FSP:04825
      const total = lengthOf()
      if (total === 0 && args.length < 2) throw new TypeError('Reduce of empty array with no initial value') //#FSP:048AD
      let index = args.length >= 2 ? 0 : 1
      let accumulator = args.length >= 2 ? args[1] : get(0)
      for (; index < total; index += 1) accumulator = callback(accumulator, get(index), index, view)
      return accumulator
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'reduceRight', {
    value: (...args) => {
      const callback = args[0]
      if (typeof callback !== 'function') throw new TypeError('callback is not a function') //#FSP:04A99
      const total = lengthOf()
      if (total === 0 && args.length < 2) throw new TypeError('Reduce of empty array with no initial value') //#FSP:04B21
      let index = args.length >= 2 ? total - 1 : total - 2
      let accumulator = args.length >= 2 ? args[1] : get(total - 1)
      for (; index >= 0; index -= 1) accumulator = callback(accumulator, get(index), index, view)
      return accumulator
    },
    enumerable: false,
  })

  // ## 查找类（`indexOf`/`lastIndexOf`/`includes`）：`from` 走 ToIntegerOrInfinity，
  // 与原生一致（`'2'` → 2、`1.9` → 1、`-0.5` → 0、`NaN` → 0）。
  Object.defineProperty(target, 'indexOf', {
    value: (searchValue, from) => {
      const total = lengthOf()
      let start = toIntegerOrInfinity(from)
      if (start === Infinity) return -1
      start = start < 0 ? Math.max(0, total + start) : Math.min(start, total)
      // 严格相等（与原生 indexOf 一致：不认 NaN）。
      for (let index = start; index < total; index += 1) if (get(index) === searchValue) return index
      return -1
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'lastIndexOf', {
    // 必须是普通函数：箭头函数里的 `arguments` 会取到外层 `makeLazyEventsView(options)`
    // 的 arguments（恒 1）→ 显式 undefined/整数 from 全被当成“省略”，永远从 length-1 开始。
    value: function lastIndexOfImpl(searchValue, from) {
      const total = lengthOf()
      if (total === 0) return -1
      // 原生 lastIndexOf：**显式** undefined 会走 ToIntegerOrInfinity(undefined) = 0；
      // 只有「参数个数 < 2」才是 total - 1。
      let start
      if (arguments.length < 2) start = total - 1
      else {
        const number = toIntegerOrInfinity(from)
        if (number === Infinity) start = total - 1
        else if (number === -Infinity) return -1
        else start = number >= 0 ? Math.min(number, total - 1) : total + number
      }
      if (start < 0) return -1
      for (let index = start; index >= 0; index -= 1) if (get(index) === searchValue) return index
      return -1
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'includes', {
    value: (searchValue, from) => {
      const total = lengthOf()
      let start = toIntegerOrInfinity(from)
      if (start === Infinity) return false
      start = start < 0 ? Math.max(0, total + start) : Math.min(start, total)
      // SameValueZero：NaN 命中 NaN（与 indexOf 的严格相等不同）。
      for (let index = start; index < total; index += 1) {
        const value = get(index)
        if (value === searchValue || (value !== value && searchValue !== searchValue)) return true
      }
      return false
    },
    enumerable: false,
  })

  /** 把任意值按 native `concat` 的摊平规则追加进 `out`（数组/视图展开一层，其它原样）。 */
  const appendConcat = (out, source) => {
    if (isLazyEventsView(source) || Array.isArray(source)) {
      const len = source.length
      for (let index = 0; index < len; index += 1) out.push(source[index])
      return
    }
    out.push(source)
  }
  /** 视图自身摊平（`Symbol.isConcatSpreadable` 默认使数组/视图可展开）。 */
  const appendSelf = (out) => { for (let index = 0; index < lengthOf(); index += 1) out.push(get(index)) }

  Object.defineProperty(target, 'concat', {
    value: (...items) => {
      const out = []
      appendSelf(out)
      for (const item of items) {
        if (item === view) appendSelf(out)
        else if (item !== null && typeof item === 'object' && item[Symbol.isConcatSpreadable] === false) out.push(item)
        else appendConcat(out, item)
      }
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'toSorted', {
    value: (compare) => {
      // 原生 `toSorted`：复制一份再排序，**不修改原数组**。
      const out = new Array(lengthOf())
      for (let index = 0; index < lengthOf(); index += 1) out[index] = get(index)
      // 比较函数为 undefined 时走默认排序（`Array.prototype.sort` 同一套）；显式传非函数抛 TypeError。
      if (compare !== undefined && typeof compare !== 'function') {
        throw new TypeError('The comparison function must be either a function or undefined') //#FSP:05B6A
      }
      out.sort(compare)
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'toSpliced', {
    value: function toSplicedImpl(start, deleteCount, ...items) {
      // 先按 splice 语义算区间（与原生同一套 ToIntegerOrInfinity + 相对索引），再拼新数组。
      // **实参个数**决定 deleteCount 是否省略：`toSpliced(1)` 删到末尾，`toSpliced(1, undefined)` 删 0 条。
      const total = currentLength()
      const lo = clampSpliceStart(start, total)
      const removeCount = spliceDeleteCount(deleteCount, arguments.length, lo, total)
      const out = []
      for (let index = 0; index < lo; index += 1) out.push(get(index))
      for (const item of items) out.push(item)
      for (let index = lo + removeCount; index < total; index += 1) out.push(get(index))
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'with', {
    value: (index, value) => {
      // 原生 `Array.prototype.with`：越界抛 RangeError（不是返回 undefined），**不改原数组**。
      const total = lengthOf()
      const number = toIntegerOrInfinity(index)
      const at = number < 0 ? total + number : number
      if (!Number.isInteger(at) || at < 0 || at >= total) {
        throw new RangeError('Invalid index : ' + String(index)) //#FSP:060D2
      }
      const out = new Array(total)
      for (let pos = 0; pos < total; pos += 1) out[pos] = pos === at ? value : get(pos)
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'flat', {
    value: (depth) => {
      const depthNumber = toIntegerOrInfinity(depth)
      const limit = depth === undefined ? 1 : depthNumber
      const out = []
      const flatten = (source, level) => {
        const len = source.length
        for (let pos = 0; pos < len; pos += 1) {
          const value = source[pos]
          if (level > 0 && (Array.isArray(value) || isLazyEventsView(value))) flatten(value, level - 1)
          else out.push(value)
        }
      }
      // 顶层：视图自身的元素逐条取；depth > 0 且元素本身是数组/视图时递归摊平。
      for (let pos = 0; pos < lengthOf(); pos += 1) {
        const value = get(pos)
        if (limit > 0 && (Array.isArray(value) || isLazyEventsView(value))) flatten(value, limit - 1)
        else out.push(value)
      }
      return out
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'fill', {
    value: (value, start, end) => {
      if (!isWritable()) return view
      const { from, to } = lc(start, end)
      for (let index = from; index < to; index += 1) set(index, value)
      return view
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'copyWithin', {
    value: (target_, start, end) => {
      if (!isWritable()) return view
      // 原生语义：target/start/end 全部 ToIntegerOrInfinity 并按相对索引解析。
      const total = lengthOf()
      const targetIndex = clampSpliceStart(target_, total)
      const { from, to } = lc(start, end)
      const count = Math.min(to - from, total - targetIndex)
      // 复制到临时数组再写回：避免重叠区间互相覆盖（原生是顺序复制，这里等价且更安全）。
      if (count <= 0) return view
      const copied = new Array(count)
      for (let index = 0; index < count; index += 1) copied[index] = get(from + index)
      for (let index = 0; index < count; index += 1) set(targetIndex + index, copied[index])
      return view
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'sort', {
    value: (compare) => {
      if (compare !== undefined && typeof compare !== 'function') {
        throw new TypeError('The comparison function must be either a function or undefined') //#FSP:06A4F
      }
      if (!isWritable()) return view
      const out = new Array(lengthOf())
      for (let index = 0; index < lengthOf(); index += 1) out[index] = get(index)
      out.sort(compare)
      for (let index = 0; index < lengthOf(); index += 1) set(index, out[index])
      return view
    },
    enumerable: false,
  })

  // 长度变化类（`pop`/`shift`/`unshift`/`splice`）：视图长度由**背衬**决定，视图本身没有
  // 「缩/扩 length」的权限（`length` 是 `writable:false` 的只读属性）。因此：
  //   - 只读视图：整体 no-op（`pop`/`shift` → undefined，`splice` → []，`unshift` → 原 length）；
  //   - 可写视图：按原生语义改**元素**并交给背衬缩扩；背衬没提供该能力时同样 no-op，
  //     绝不「返回成功但长度没变」地骗调用方。
  //     背衬能力通过 `options.resize` 显式声明（`{ remove(from, count), insert(at, items) }`）。
  Object.defineProperty(target, 'pop', {
    value: () => {
      if (!isWritable() || lengthOf() === 0) return undefined
      if (typeof resize?.remove !== 'function') return undefined
      const last = get(lengthOf() - 1)
      resize.remove(lengthOf() - 1, 1)
      return last
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'shift', {
    value: () => {
      if (!isWritable() || lengthOf() === 0) return undefined
      if (typeof resize?.remove !== 'function') return undefined
      const first = get(0)
      resize.remove(0, 1)
      return first
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'unshift', {
    value: (...items) => {
      // 没有 resize 能力 ⇒ no-op，返回当前长度（原生 unshift 返回新长度）。
      if (!isWritable() || typeof resize?.insert !== 'function') return lengthOf()
      resize.insert(0, items)
      // **不能**再加 items.length：背衬已经变更，lengthOf() 读到的就是新长度。
      // （旧实现 `lengthOf() + items.length` 在动态长度下会重复计数。）
      return lengthOf()
    },
    enumerable: false,
  })

  Object.defineProperty(target, 'splice', {
    value: function splice(start, deleteCount, ...rest) {
      const total = currentLength()
      const lo = clampSpliceStart(start, total)
      // **实参个数**：`splice(1)` = 1（删到末尾）；`splice(1, undefined)` = 2（删 0 条）。
      const removeCount = spliceDeleteCount(deleteCount, arguments.length, lo, total)
      // 原生 splice **总是**返回被删除的元素数组——即使不改数组也一样。
      // 只读视图不改数据，但必须如实回报「本应删掉哪些」，否则调用方会以为没东西被删。
      const removed = []
      for (let index = 0; index < removeCount; index += 1) removed.push(get(lo + index))
      if (!isWritable()) return removed
      if (typeof resize?.remove !== 'function' || typeof resize?.insert !== 'function') return removed
      if (removeCount > 0) resize.remove(lo, removeCount)
      if (rest.length > 0) resize.insert(lo, rest)
      return removed
    },
    enumerable: false,
  })

  // ## join / toString / toLocaleString（只读、逐条 get，不建中间数组）
  const joinImpl = function join(separator) {
    const sep = separator === undefined ? ',' : separator
    if (typeof sep === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string') //#FSP:077D2
    const sepText = String(sep)
    let out = ''
    for (let index = 0; index < lengthOf(); index += 1) {
      if (index > 0) out += sepText
      const value = get(index)
      if (value === null || value === undefined) continue
      if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string') //#FSP:0792D
      out += String(value)
    }
    return out
  }
  Object.defineProperty(target, 'join', { value: joinImpl, enumerable: false })
  Object.defineProperty(target, 'toString', { value: function toString() { return joinImpl(',') }, enumerable: false })
  Object.defineProperty(target, 'toLocaleString', {
    value: function toLocaleString(...args) {
      let out = ''
      for (let index = 0; index < lengthOf(); index += 1) {
        if (index > 0) out += ','
        const value = get(index)
        if (value === null || value === undefined) continue
        out += typeof value.toLocaleString === 'function' ? value.toLocaleString(...args) : String(value)
      }
      return out
    },
    enumerable: false,
  })

  // ## 只读 mutator：no-op 但返回原生形状（绝不抛 TypeError/破坏迭代/length/toJSON）
  // - push：原生返回**新长度**；只读视图不能增长，返回当前 length（不假装插入成功）；
  // - reverse：原生就地反转并返回自身；只读视图不改数据，返回视图自身。
  Object.defineProperty(target, 'push', {
    value: (...items) => {
      if (isWritable() && typeof resize?.insert === 'function') {
        resize.insert(lengthOf(), items)
        return lengthOf()
      }
      return lengthOf()
    },
    enumerable: false,
  })
  Object.defineProperty(target, 'reverse', {
    value: () => view,
    enumerable: false,
  })

  // ## 语义出口：`toJSON`（只在**真正被序列化时**物化，不是常驻结构）
  //
  // 视图是 null 原型 Proxy + 非自有下标，直接 `JSON.stringify(view)` 不会得到事件数组。
  // 追踪到的两个数组接力点（`dsh-api-session-controller:1424`/`history/listener:109` 的
  // `{events}` 返回、`session-query` 的 `lease.events`）若被下游序列化，需要真数组。
  // 这里提供标准 `toJSON`：序列化触发时才 `new Array(length)` + 逐条 `get`，
  // 返回**真数组**交调用方持有；构造/遍历路径不受影响、不预物化。
  //
  // **不**解决的（已知限制，见报告）：`Object.keys(view)` 只含 `length`；
  // `structuredClone(view)` 对 Proxy 会抛 DataCloneError —— 这两类调用点不在本方法职责内。
  Object.defineProperty(target, 'toJSON', {
    value: () => {
      const out = new Array(lengthOf())
      for (let index = 0; index < lengthOf(); index += 1) out[index] = get(index)
      return out
    },
    enumerable: false,
  })
  const view = new Proxy(target, {
    // 只代理 get/set：不做 ownKeys，也不做 getOwnPropertyDescriptor。
    get(t, key, receiver) {
      if (key === 'length') return lengthOf()
      const index = indexOfKey(key)
      if (index !== undefined) return index < lengthOf() ? get(index) : undefined
      return Reflect.get(t, key, receiver)
    },
    set(t, key, value) {
      // ## `length` 赋值：按「只读视图」契约**静默拒绝**，不再抛 TypeError。
      //
      // 原生数组 `arr.length = 2` 会截断/扩展；视图背后是调用方的惰性存储，
      // 截断等于替调用方丢数据、扩展等于伪造不存在的元素 —— 两种都不能做。
      // 旧实现抛 `TypeError: view length is immutable`，代价是**任何**把视图当数组用的
      // 通用代码（`arr.length = 0` 这类清空惯用法）都会直接崩。新契约：
      //   - 赋 `=== length` 的任何值：no-op 成功（`Object.freeze(view)` 也可能走到这里）；
      //   - 赋其它值：静默 no-op（与只读代理一致，`length` 保持不变）；
      //   - 返回 `true`：目标上的 `length` 是 `writable:false`，若这里返回 falsy，
      //     严格模式下赋值会抛 `TypeError: 'set' on proxy: trap returned falsish`（
      //     旧 `asView()` 就是这样抛的，见 `probe-seqview-array-semantics` 对拍）。
      if (key === 'length') {
        if (value !== lengthOf()) {
          const warnKey = String(value) + '->' + String(lengthOf())
          if (!warnedLengthAssignments.has(warnKey)) {
            warnedLengthAssignments.add(warnKey)
            warnLengthIgnored(name, value, lengthOf())
          }
        }
        return true
      }
      const index = indexOfKey(key)
      if (index === undefined) return Reflect.set(t, key, value)
      if (index >= lengthOf()) throw new RangeError(name + ': index ' + index + ' outside view length ' + lengthOf()) //#FSP:08A7A
      // diag 槽位锚点：与 memo-budget 渲染码错开（无运行时作用）
      if (set === undefined) throw new TypeError(name + ': view is read-only') //#FSP:08B50
      set(index, value)
      return true
    },
  })
  viewsCreated += 1
  return view
}

/**
 * 在惰性视图上叠一层「壳判定 + 按需物化」。
 * 内存保证：不遍历 base，不保存元素；只有被读取的下标才调用 isShellAt(i)，
 * 壳命中时才调用 materialize(i)。写操作原样转发给 base。
 *
 * @param {object} base - 带数字 length 的类数组对象（数组或惰性视图）。
 * @param {object} options - { isShellAt, materialize, label }。
 * @returns {object} 新的惰性视图。
 */
export function makeShellView(base, options = {}) {
  const { isShellAt, materialize, label } = options
  if (base === null || typeof base !== 'object') throw new TypeError('makeShellView: base must be an object') //#FSP:08E49
  const length = base.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('makeShellView: base.length must be a non-negative safe integer') //#FSP:08EE9
  }
  if (typeof isShellAt !== 'function') throw new TypeError('makeShellView: isShellAt must be a function') //#FSP:08F78
  if (typeof materialize !== 'function') throw new TypeError('makeShellView: materialize must be a function') //#FSP:08FF1
  return makeLazyEventsView({
    length,
    label: typeof label === 'string' && label !== '' ? label : 'seq-shell-view',
    get: (index) => (isShellAt(index) ? materialize(index) : base[index]),
    set: (index, value) => { base[index] = value },
  })
}

/**
 * 对 [from, to) 取值并返回定长数组 - 唯一允许产生数组的出口。
 * 内存保证：只读 to - from 条，返回长度恒等于 to - from；绝不读取区间外下标。
 *
 * @param {object} view - 惰性视图或类数组对象。
 * @param {number} from - 起点（含）。
 * @param {number} to - 终点（不含）。
 * @returns {unknown[]} 长度恰为 to - from 的数组。
 */
export function materializeRange(view, from, to) {
  if (view === null || typeof view !== 'object') throw new TypeError('materializeRange: view must be an object') //#FSP:09346
  const length = view.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('materializeRange: view.length must be a non-negative safe integer') //#FSP:093E9
  }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
    throw new RangeError('materializeRange: from/to must be safe integers') //#FSP:0949A
  }
  if (from < 0 || to < from || to > length) {
    throw new RangeError('materializeRange: invalid range [' + from + ',' + to + ') for length ' + length) //#FSP:09525
  }
  const size = to - from
  const out = new Array(size)
  for (let index = 0; index < size; index += 1) out[index] = view[from + index]
  rangeMaterializations += 1
  if (size > peakRangeLength) peakRangeLength = size
  return out
}

/** 供汇总行核对的计数快照（普通对象副本）。 */
export function viewStats() {
  return {
    views: viewsCreated,
    rangeMaterializations,
    peakRangeLength,
  }
}

/**
 * 开发期自检（只导出，不自动执行）：值不得是「长度等于 total 的真数组」。
 * 用法：assertNoFullArray(out, total, 'snapshotEvents')。
 */
export function assertNoFullArray(value, total, label) {
  const where = typeof label === 'string' && label !== '' ? label : 'assertNoFullArray'
  if (value === null || typeof value !== 'object') return true
  if (Array.isArray(value) && value.length === total && total > 0) {
    throw new Error(where + ': full-length array of ' + total //#FSP:0990E
      + ' events detected; use makeLazyEventsView/materializeRange instead of copying the whole log')
  }
  return true
}

/** 判断一个值是否是本模块产出的惰性视图（不触发任何取值）。 */
export function isLazyEventsView(value) {
  return value !== null && typeof value === 'object' && value[VIEW_TAG] === true
}

/**
 * 判断视图是否**内存支承**（读它不会触发磁盘 IO）。
 *
 * `makeLazyEventsView({ backing: 'memory' })` 才为 true；D1 边界视图（默认 'disk'）为 false。
 * 消费者用它区分「可以直接内存遍历」与「必须走一次完整解码」的视图。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean}
 */
export function isMemoryBackedEventsView(value) {
  return value !== null && typeof value === 'object' && value[VIEW_TAG] === true && value[BACKING_TAG] === 'memory'
}