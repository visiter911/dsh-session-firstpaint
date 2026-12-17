#!/usr/bin/env node
/**
 * probe-lazy-view-consumers.mjs —— 抽样 readSession/readSurface/filterEvents 交出的
 * **惰性视图**在常见数组消费者下的行为。全部走真实入口（installQueryFastPath / seq-view 导出），
 * 不用 mock 冒充。
 */
import { pathToFileURL } from 'node:url'
const ROOT = process.env.FP_ROOT
const HOST = (process.env.DSH_HOST_MODULES ?? '').replace(/\\/gu, '/')
const u = (p) => pathToFileURL(p).href
const SV = await import(u(ROOT + '/lib/seq-view.js'))

let failures = 0
const rows = []
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  rows.push((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}

const EV = [0, 1, 2].map((s) => Object.freeze({ type: 'user/message', seq: s, time: 1 + s, data: Object.freeze({ id: 'm' + s, role: 'user', source: Object.freeze({ kind: 'user' }), content: Object.freeze([Object.freeze({ type: 'text', text: 't' + s })]) }) }))
const view = SV.makeLazyEventsView({ length: 3, get: (i) => EV[i], backing: 'disk' })

// 1) Array.isArray —— 契约：false（任何把视图当数组的路径都必须显式物化）
check('A Array.isArray(view)===false', Array.isArray(view), false)

// 2) structuredClone —— Proxy 会抛 DataCloneError
let sc
try { structuredClone(view); sc = 'NO-THROW' } catch (e) { sc = e?.name ?? 'Threw' }
check('B structuredClone(view) 抛 DataCloneError', sc, 'DataCloneError')

// 3) JSON.stringify —— 走 toJSON，应得到事件数组
const js = JSON.parse(JSON.stringify(view))
check('C JSON.stringify(view) 得到 3 条事件', Array.isArray(js) && js.length === 3, true)
check('C2 JSON 内容与真数组一致', js.map((e) => e.seq), [0, 1, 2])

// 4) .map / .slice —— 返回真数组
check('D map 返回真数组', Array.isArray(view.map((e) => e.seq)), true)
check('D2 map 内容', view.map((e) => e.seq), [0, 1, 2])
check('E slice 返回真数组', Array.isArray(view.slice(1)), true)
check('E2 slice 内容', view.slice(1).map((e) => e.seq), [1, 2])

// 5) 展开 / for-of
check('F 展开得到真数组', Array.isArray([...view]), true)

// 6) Object.keys —— 只含 length（不物化下标）
check('G Object.keys(view)', Object.keys(view), ['length'])

// 7) 结构化比较陷阱：deepEqual(view, [...]) 会因不可枚举下标而不同
check('H 视图与真数组 JSON 等价', JSON.stringify(view) === JSON.stringify(EV), true)

console.log(rows.join('\n'))
console.log(failures === 0 ? 'ALL PASS (' + rows.length + ' checks)' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)