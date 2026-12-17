#!/usr/bin/env node
/**
 * probe-mutate-unsupported：onMutate 后置契约（容器状态已提交后回调抛错不得半状态/外抛）。
 *
 * 运行：node tools/probe-mutate-unsupported.mjs
 */
import { readFileSync } from 'node:fs'
import { createHybridContainer } from '../lib/compact-container.js'

let failed = 0
const check = (ok, name, detail) => {
  if (ok) { console.log('PASS ' + name) } else { failed += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + String(detail))) }
}
const ev = (seq) => ({ type: 'user/message', seq, time: 100 + seq, data: { content: [{ type: 'text', text: 't' + seq }] } })
const store = (prefix) => ({ materialize(seq) { const hit = prefix[seq]; if (hit === undefined) throw new Error('miss'); return hit } })
const prefix = [ev(0), ev(1), ev(2), ev(3)]

// ---- 1. rebaseTail：回调抛错 → 状态已提交、不抛、计数；正常回调收到 'rebase-tail' ----
{
  const kinds = []
  const record = { prefixEnd: -1 }
  const container = createHybridContainer({
    store: store(prefix), prefixEnd: 4, keepEvents: new Map(), tailEvents: [ev(4)], state: { target: null },
    onMutate: (kind) => { kinds.push(kind); record.prefixEnd = container.prefixEnd; throw new Error('callback-refused') },
  })
  let error
  let out
  try { out = container.rebasePrefix(2, [ev(2), ev(3), ev(4)]) } catch (e) { error = e }
  check(error === undefined, '1a rebaseTail 回调抛错不再外抛', String(error))
  check(out?.prefixEnd === 2 && container.prefixEnd === 2, '1b rebase 状态已提交（prefixEnd=2）', JSON.stringify(out))
  check(kinds.includes('rebase-tail'), '1c onMutate 收到 rebase-tail', JSON.stringify(kinds))
  check(container.compactStats.mutateCallbackFails === 1, '1d 回调失败计数可见', String(container.compactStats.mutateCallbackFails))
  check(container.size() === 5 && container[4]?.seq === 4, '1e tail/长度一致（无半状态）', JSON.stringify({ size: container.size(), tail4: container[4]?.seq }))
}

// ---- 2. writeIndex tail / target：回调抛错仍写入成功、无异常、缓存计数 ----
{
  const kinds = []
  const state = { target: null }
  const container = createHybridContainer({
    store: store(prefix), prefixEnd: 2, keepEvents: new Map(), tailEvents: [ev(2), ev(3)], state,
    onMutate: (kind) => { kinds.push(kind); throw new Error('refused') },
  })
  let tailError
  let tailOk = false
  try { tailOk = Reflect.set(container, 4, ev(4)) } catch (e) { tailError = e }
  check(tailError === undefined && tailOk === true, '2a writeIndex tail 写成功且不抛', String(tailError))
  check(container.length === 5 && container[4]?.seq === 4, '2b tail 写后长度/值正确', JSON.stringify({ len: container.length, v: container[4]?.seq }))
  check(kinds.includes('write-index-tail'), '2c onMutate 收到 write-index-tail', JSON.stringify(kinds))
  check(container.compactStats.mutateCallbackFails >= 1, '2d 回调失败计数递增', String(container.compactStats.mutateCallbackFails))
  // 切换到 target 分支
  state.target = [ev(0), ev(1)]
  let targetError
  let targetOk = false
  try { targetOk = Reflect.set(container, 0, ev(0)) } catch (e) { targetError = e }
  check(targetError === undefined && targetOk === true, '2e writeIndex target 写成功且不抛', String(targetError))
  check(kinds.includes('write-index-target'), '2f onMutate 收到 write-index-target', JSON.stringify(kinds))
}

// ---- 3. 源码契约：windowed-log 接受已知 kind 且后置回调不抛；边界分类大小写不敏感 ----
const wg = readFileSync(new URL('../lib/windowed-log.js', import.meta.url), 'utf8')
check(/kind === 'rebase-tail'/u.test(wg), '3a tryCompact.onMutate 接受 rebase-tail', '')
check(/kind === 'write-index-tail' \|\| kind === 'write-index-target'/u.test(wg), '3b tryCompact.onMutate 接受 write-index 两种', '')
check(!/throw new Error\(mutateCode\)/u.test(wg), '3c onMutate 不再后置抛错（无半状态外抛）', '')
check(wg.includes('/REBASE/iu') && wg.includes('kind=rebase-tail'), '3d boundary 错误分类大小写不敏感且识别 rebase-tail', '')
const containerSrc = readFileSync(new URL('../lib/compact-container.js', import.meta.url), 'utf8')
check(containerSrc.includes('function notifyMutate(kind)') && containerSrc.includes('mutateCallbackFails += 1'), '3e 容器吞掉后置回调异常并计数', '')

console.log('RESULT ' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
process.exitCode = failed === 0 ? 0 : 1