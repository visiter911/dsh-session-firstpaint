#!/usr/bin/env node
/**
 * probe-host-resolution.mjs — 宿主符号/数据类取源的多候选根 + sessionQuery 延迟安装。
 *
 * 覆盖两个曾让 fast-load / query-fast 静默失效的根因：
 *   A. 纯 Node 离线进程没有 process.resourcesPath → 旧 probeHostSymbols030 直接 return undefined，
 *      SFP-HOSTSYM-UNREACHABLE detail 为空；窗口化/数据类补丁整条 fail-open。
 *      现在候选根来自 resourcesPath / execPath / argv / DSH_INSTALL_DIR / DSH_FIRSTPAINT_HOST_MODULES。
 *   B. apply 期拿不到 sessionQuery 时旧 effect 只跑一次 → SKIP 后永不重试。
 *      现在未就绪且 ctx.inject 可用 → 等 sessionQuery 出现再装。
 *
 * 运行：node tools/probe-host-resolution.mjs
 * 环境：DSH_HOST_MODULES=<rc3 @deepseek-ai>（缺省用 .tmp/host-modules-rc3）
 */
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const HOST = (process.env.DSH_HOST_MODULES ?? 'G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai').replace(/\\/gu, '/')
const hasHost = existsSync(HOST + '/dsh-session-store/package.json')
if (hasHost) process.env.DSH_FIRSTPAINT_HOST_MODULES = HOST

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual)))
}

const mod = await import(pathToFileURL(ROOT + 'index.js').href)

// npm 入口推导不依赖宿主副本。只检查候选，不从样例路径加载任何模块。
const savedArgv = process.argv
try {
  const rootsFor = (...args) => {
    process.argv = [process.execPath, ...args]
    return mod.hostDshRootCandidates()
  }
  for (const prefix of ['C:/npm prefix', '/opt/npm']) {
    const pkg = prefix + '/node_modules/@deepseek-ai/dsh'
    const entry = pkg + '/lib/bin.js'
    const roots = rootsFor(prefix.startsWith('C:') ? entry.replaceAll('/', '\\') : entry, 'web')
    check('npm 包根优先于前缀 ' + prefix, roots.filter(r => r === pkg || r === prefix), [pkg, prefix])
    if (!process.resourcesPath) check('纯 Node 优先于 execPath 推导 ' + prefix, roots[0], pkg)
    check('非入口文件不补包根 ' + prefix, rootsFor(pkg + '/lib/other.js').includes(pkg), false)
    check('普通参数不补包根 ' + prefix, rootsFor('other.js', entry).includes(pkg), false)
  }
  const relative = 'local/node_modules/@deepseek-ai/dsh'
  check('相对路径不补包根', rootsFor(relative + '/lib/bin.js').includes(relative), false)
} finally {
  process.argv = savedArgv
}

if (!hasHost) {
  console.log('SKIP 找不到宿主模块副本：' + HOST + '（设 DSH_HOST_MODULES=<...>/@deepseek-ai）')
  process.exit(failures === 0 ? 0 : 1)
}

// ---- A1：纯 Node（无 resourcesPath）也能从 env/argv 推出 dsh 根 ----
const roots = mod.hostDshRootCandidates()
const hostRoot = HOST.slice(0, HOST.indexOf('/node_modules/'))
check('A1 纯 Node 候选含 DSH_FIRSTPAINT_HOST_MODULES 推导的 dsh 根', roots.includes(hostRoot), true)
check('A2 候选含 execPath 推导的 app.asar/dsh 根（即使不存在）', roots.some((r) => r.endsWith('/resources/app.asar/dsh')), true)

// ---- A3：纯 Node 下 probeHostSymbols030 经 env 推导的根命中三个宿主符号 ----
const sym = mod.probeHostSymbols030()
check('A3 probeHostSymbols030 命中（source=asar-require）', sym?.source, 'asar-require')
check('A4 三个宿主符号齐全', sym === undefined ? [] : Object.keys(sym.store).sort(), ['appendPluginRecord', 'foldSurface', 'pluginRecordOf'])

// ---- A5：asar 布局（Electron run-as-node 的 resourcesPath 通道）在真机上仍能命中 ----
const exe = process.env.DSH_NODE_EXECUTABLE ?? ''
if (exe !== '' && existsSync(exe)) {
  const script = 'import(' + JSON.stringify(pathToFileURL(ROOT + 'index.js').href) + ').then(m=>{const s=m.probeHostSymbols030();console.log(JSON.stringify({rp:typeof process.resourcesPath==="string"&&process.resourcesPath!=="",src:s?.source??null,hits:s?Object.keys(s.store):[],roots:m.hostDshRootCandidates().filter(r=>r.includes("app.asar")).length}))})'
  const r = spawnSync(exe, ['-e', script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_FIRSTPAINT_HOST_MODULES: '' }, encoding: 'utf8', timeout: 60000 })
  let out
  try { out = JSON.parse(String(r.stdout).trim().split(/\r?\n/u).at(-1)) } catch { out = undefined }
  check('A5 Electron run-as-node: resourcesPath + asar 根命中', out === undefined ? String(r.stderr).slice(0, 200) : [out.rp, out.src, out.roots > 0], [true, 'asar-require', true])
} else {
  console.log('SKIP A5 没有 DSH_NODE_EXECUTABLE，跳过 Electron asar 通道')
}

// ---- B：sessionQuery 未就绪 → 订阅 inject，服务出现后再装 ----
{
  let injectCall
  const effects = []
  const ctx1 = {
    get: () => undefined,
    effect: (fn) => { const h = fn(); effects.push(h); return h },
    inject: (deps, cb) => { injectCall = { deps, cb }; return {} },
  }
  let built = 0
  let builtSvc
  mod.installWithSessionQuery(ctx1, 'probe-delayed', (svc) => { built += 1; builtSvc = svc; return () => {} })
  check('B1 服务未就绪时不立即安装（旧行为会 SKIP 后永不重试）', built, 0)
  check('B2 订阅的依赖是 sessionQuery', injectCall?.deps, ['sessionQuery'])
  const service = { marker: 'sessionQuery' }
  const injectedEffects = []
  injectCall?.cb?.({ get: (name) => name === 'sessionQuery' ? service : undefined, effect: (fn) => { const h = fn(); injectedEffects.push(h); return h } })
  check('B3 服务出现后安装一次', [built, builtSvc === service], [1, true])
  check('B4 安装的 effect 挂在 injected 子 fiber 上（随服务卸载释放）', injectedEffects.length, 1)
}

// ---- B5：服务已就绪 → 直接 ctx.effect（与旧行为一致）----
{
  const effects = []
  const service = { marker: 'ready' }
  const ctx2 = { get: () => service, effect: (fn) => { effects.push(fn()) } }
  let built = 0
  mod.installWithSessionQuery(ctx2, 'probe-ready', () => { built += 1; return () => {} })
  check('B5 已就绪直接安装（不绕 inject）', [built, effects.length], [1, 1])
}

// ---- B6：老 ctx 没有 get/inject → 退化为旧行为（build(undefined) 保留 SKIP 诊断）----
{
  const ctx3 = { sessionQuery: undefined, effect: (fn) => fn() }
  let seen = 'unset'
  mod.installWithSessionQuery(ctx3, 'probe-legacy', (svc) => { seen = svc; return () => {} })
  check('B6 无 inject 的老 ctx 退化为 build(undefined)', seen, undefined)
}

// ---- C：边缘布局：DSH_FIRSTPAINT_HOST_MODULES 直接指到 @deepseek-ai 目录（无 /node_modules/ 段）----
{
  const fsm = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = fsm.mkdtempSync(path.join(os.tmpdir(), 'sfp-ai-edge-'))
  const edge = path.join(tmp, '@deepseek-ai')
  let linked = false
  try { fsm.symlinkSync(HOST, edge, 'junction'); linked = true } catch { /* 建不了 junction：跳过 */ }
  if (linked) {
    const prev = process.env.DSH_FIRSTPAINT_HOST_MODULES
    process.env.DSH_FIRSTPAINT_HOST_MODULES = edge
    try {
      const normTmp = tmp.replace(/\\/gu, '/')
      check('C1 边缘布局：根候选推导出 @deepseek-ai 的父目录', mod.hostDshRootCandidates().includes(normTmp), true)
      check('C2 边缘布局：hostModulesDirCandidates 含覆盖目录', mod.hostModulesDirCandidates().includes(edge.replace(/\\/gu, '/')), true)
      const s = mod.probeHostSymbols030()
      check('C3 边缘布局：probeHostSymbols030 经绝对路径 require 仍命中', s?.source, 'asar-require')
    } finally {
      process.env.DSH_FIRSTPAINT_HOST_MODULES = prev
      fsm.rmSync(tmp, { recursive: true, force: true })
    }
  } else {
    console.log('SKIP C 边缘布局：无法创建 junction')
  }
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exit(failures === 0 ? 0 : 1)
