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
console.log(failures===0?'ALL PASS':failures+' FAIL')
process.exitCode = failures===0?0:1