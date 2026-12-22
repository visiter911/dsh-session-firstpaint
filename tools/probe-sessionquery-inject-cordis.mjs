#!/usr/bin/env node
/**
 * probe-sessionquery-inject-cordis.mjs — installWithSessionQuery 的真实 Cordis Context e2e。
 *
 * P3 遗留：之前的探针用普通对象 mock 了 ctx.inject / ctx.effect，没有验证真 Cordis 下
 * `inject(['sessionQuery'], cb)` 创建子 fiber、延迟 provide 后 cb 被调用、injected.get/effect 可用。
 * 这里用真 Context + 延迟 ctx.provide('sessionQuery', svc) 验证：
 *   - 服务未提供时不安装；
 *   - provide 之后 cb 触发、build 拿到同一服务实例；
 *   - dispose 时 build 返回的 cleanup 被调用。
 *
 * 运行：node tools/probe-sessionquery-inject-cordis.mjs
 * 环境：DSH_HOST_MODULES=<...>/@deepseek-ai（缺省用 .tmp/host-modules-rc3）
 */
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
const HOST = (process.env.DSH_HOST_MODULES ?? 'G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai').replace(/\\/gu, '/')
if (!existsSync(HOST + '/cordis/lib/index.js')) {
  console.log('SKIP 找不到 cordis：' + HOST + '/cordis/lib/index.js')
  process.exit(0)
}
let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}
const { Context } = await import(pathToFileURL(HOST + '/cordis/lib/index.js').href)
const mod = await import(new URL('../index.js', import.meta.url).href)
const ctx = new Context()
let built = 0; let svcSeen; let cleaned = 0
mod.installWithSessionQuery(ctx, 'probe-cordis-inject', (svc) => { built += 1; svcSeen = svc; return () => { cleaned += 1 } })
check('A1 服务未提供时不安装', built, 0)
const svc = { marker: 'sessionQuery' }
ctx.provide('sessionQuery', svc)
await new Promise((r) => setTimeout(r, 30))
check('A2 provide 后 cb 触发并拿到同一服务实例', [built, svcSeen === svc], [1, true])
await ctx.fiber.dispose?.()
await new Promise((r) => setTimeout(r, 30))
check('A3 卸载时 build 的 cleanup 被调用', cleaned, 1)
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)
