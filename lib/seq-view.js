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
 *
 * 边界（硬约束）：本模块是**插件内部**原语，只服务插件自己产生的数组/快照/缓存/批次；
 * 不替换宿主持有的 session.log / session.data.events，不 patch 任何宿主原型/类，
 * 不 import 宿主包，也没有任何副作用（创建视图不读取元素）。
 */

/** 视图身份标记（Symbol，不挂自有字符串键）。 */
const VIEW_TAG = Symbol.for('dsh.sessionFirstpaint.seqView')

let viewsCreated = 0
let rangeMaterializations = 0
let peakRangeLength = 0

/** 把属性键解析成规范非负整数下标；不是下标返回 undefined。 */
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
export function makeLazyEventsView(options = {}) {
  const { length, get, set, label } = options
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('makeLazyEventsView: length must be a non-negative safe integer')
  }
  if (typeof get !== 'function') throw new TypeError('makeLazyEventsView: get must be a function')
  if (set !== undefined && typeof set !== 'function') {
    throw new TypeError('makeLazyEventsView: set must be a function when provided')
  }
  const name = typeof label === 'string' && label !== '' ? label : 'seq-view'
  // target 用 null 原型：不继承 slice/map 等任何会触发整段拷贝的 Array 方法。
  const target = Object.create(null)
  Object.defineProperty(target, 'length', { value: length, enumerable: true, writable: false })
  Object.defineProperty(target, 'at', {
    value: (index) => {
      if (!Number.isSafeInteger(index) || index < 0 || index >= length) return undefined
      return get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, Symbol.iterator, {
    value: function* iterate() {
      for (let index = 0; index < length; index += 1) yield get(index)
    },
    enumerable: false,
  })
  Object.defineProperty(target, VIEW_TAG, { value: true, enumerable: false })
  const view = new Proxy(target, {
    // 只代理 get/set：不做 ownKeys，也不做 getOwnPropertyDescriptor。
    get(t, key, receiver) {
      if (key === 'length') return length
      const index = indexOfKey(key)
      if (index !== undefined) return index < length ? get(index) : undefined
      return Reflect.get(t, key, receiver)
    },
    set(t, key, value) {
      if (key === 'length') throw new TypeError(name + ': view length is immutable')
      const index = indexOfKey(key)
      if (index === undefined) return Reflect.set(t, key, value)
      if (index >= length) throw new RangeError(name + ': index ' + index + ' outside view length ' + length)
      if (set === undefined) throw new TypeError(name + ': view is read-only')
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
  if (base === null || typeof base !== 'object') throw new TypeError('makeShellView: base must be an object')
  const length = base.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('makeShellView: base.length must be a non-negative safe integer')
  }
  if (typeof isShellAt !== 'function') throw new TypeError('makeShellView: isShellAt must be a function')
  if (typeof materialize !== 'function') throw new TypeError('makeShellView: materialize must be a function')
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
  if (view === null || typeof view !== 'object') throw new TypeError('materializeRange: view must be an object')
  const length = view.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('materializeRange: view.length must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
    throw new RangeError('materializeRange: from/to must be safe integers')
  }
  if (from < 0 || to < from || to > length) {
    throw new RangeError('materializeRange: invalid range [' + from + ',' + to + ') for length ' + length)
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
    throw new Error(where + ': full-length array of ' + total
      + ' events detected; use makeLazyEventsView/materializeRange instead of copying the whole log')
  }
  return true
}

/** 判断一个值是否是本模块产出的惰性视图（不触发任何取值）。 */
export function isLazyEventsView(value) {
  return value !== null && typeof value === 'object' && value[VIEW_TAG] === true
}
