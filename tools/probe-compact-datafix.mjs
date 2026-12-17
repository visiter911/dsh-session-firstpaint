#!/usr/bin/env node
/** probe-compact-datafix — 数据正确性批次回归（离线） */
import { CompactLog } from '../lib/compact-log.js'
let failures = 0
const check = (name, actual, expected, note='') => { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) failures += 1; console.log((ok?'PASS ':'FAIL ')+name+(ok?'':' expected='+JSON.stringify(expected)+' actual='+JSON.stringify(actual))+(note?' '+note:'')) }
const mk = (i, extra={}) => ({ type:'tool/result', seq:i, time:1000 + i, data:{ message:{ id:'m'+i, role:'tool', content:[] }, ...(extra.data||{}) }, ...extra })
const base = Array.from({ length: 70 }, (_, i) => mk(i, { sourceEventSeqs: i === 0 ? [] : [i % 2 ? 1 : 3000000000] }))
const log = CompactLog.fromEvents(base)
check('empty seqlist preserved', log.materialize(0).sourceEventSeqs, [])
check('large seqlist preserved', log.materialize(1).sourceEventSeqs, [1])
check('large seqlist preserved 3e9', log.materialize(2).sourceEventSeqs, [3000000000])
const frac = Array.from({ length: 70 }, (_, i) => mk(i, { time: 1000.5 + i * 1.2 }))
const flog = CompactLog.fromEvents(frac)
check('fractional timeAt exact seq1', flog.timeAt(1), 1001.7)
check('fractional materialize time seq10', flog.materialize(10).time, 1012.5)
let nanCode; try { CompactLog.fromEvents([mk(0,{time:NaN})]) } catch(e){ nanCode=e.code }
check('NaN time explicit fail', nanCode, 'SFP-COMPACT-TIME-INVALID')
let opCode; try { CompactLog.fromEvents([mk(0,{surfaceOp:null})]) } catch(e){ opCode=e.code }
check('null surfaceOp explicit fail', opCode, 'SFP-COMPACT-SURFACEOP-INVALID')
let rangeCode; try { CompactLog.fromEvents(Array.from({length:70},(_,i)=>mk(i,{type:'tool/result',surfaceOp:{op:'replace',startSeq:0,endSeq:Infinity}}))) } catch(e){ rangeCode=e.code }
check('infinite replace range explicit fail', rangeCode, 'SFP-COMPACT-REPLACE-RANGE-INVALID')
let typeErr; try { log.typeAt('0') } catch(e){ typeErr=e.name }
check('typeAt string rejected', typeErr, 'RangeError')
// __proto__ own property survives (cold full path / cloneRaw)
const protoEvent = mk(0)
protoEvent.data = JSON.parse('{"__proto__":{"polluted":true},"safe":1}')
const protoLog = CompactLog.fromEvents([protoEvent])
const protoOut = protoLog.materialize(0).data
check('__proto__ own property preserved', Object.hasOwn(protoOut,'__proto__'), true)
check('__proto__ does not pollute Object.prototype', ({}).polluted, undefined)
// intern collision: [undefined] vs [null] must not share/lose values
const internEvents = [
  mk(0,{type:'session/title',data:{title:'a',tools:[undefined]}}),
  mk(1,{type:'session/title',data:{title:'b',tools:[null]}}),
]
const internLog = CompactLog.fromEvents(internEvents)
check('intern does not alias [undefined] with [null]', [internLog.materialize(0).data.tools[0], internLog.materialize(1).data.tools[0]], [undefined,null])
// lastSeqOfType high-frequency fallback after rare index
const many = Array.from({length:100},(_,i)=>mk(i,{type:'tool/call'}))
for(let i=100;i<105;i++) many.push(mk(i,{type:'session/title',data:{title:'t'+i}}))
const rareLog = CompactLog.fromEvents(many); rareLog.buildRareIndex(64)
check('lastSeqOfType high-frequency fallback', rareLog.lastSeqOfType('tool/call'), 99)
check('isPlaceholderSeqOf released store fail-closed', (await import('../lib/compact-log.js')).isPlaceholderSeqOf(undefined, 0), true)
const v = log.asView()
check('at(-0.5) native semantics', v.at(-0.5) === v.at(0), true)
check('at(0.5) native semantics', v.at(0.5) === v.at(0), true)
check('at("1") native semantics', v.at('1') === v.at(1), true)
check('JSON.stringify(view) not empty', JSON.parse(JSON.stringify(v)).length, base.length)
console.log(failures===0?'ALL PASS':failures+' FAIL')
process.exitCode = failures===0?0:1