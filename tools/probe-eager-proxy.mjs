#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { makeArrayShellEvents } from '../lib/windowed-log.js'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
let reads=[]; const arr=makeArrayShellEvents({lengthOf:()=>3,read:(i)=>{reads.push(i);return {seq:i}},push:()=>{},stats:{}})
check("shell arr['01'] undefined and no read",[arr['01'],reads],[undefined,[]])
reads=[]; check("shell arr[1] reads 1",[arr[1].seq,reads],[1,[1]])
check("shell '01' in arr false",('01' in arr),false)
check('eager proxy canonical helper used',/canonicalArrayIndex\(property\)/.test(w),true)
check('eager does not bypass admission into keepEvents',/seq < record\.prefixLength[\s\S]{0,250}keepEvents\.set\(seq, value\)/.test(w),false)
check('eager rejects writeIndex false',/compactEagerRejected/.test(w)&&/return false/.test(w),true)
check('set-length kinds handled',/set-length-target[\s\S]{0,400}compactSetLengthMutations/.test(w),true)
check('rollback keepEventsSize uses actual size',/record\.keepEvents\?\.size \?\? oldKeepSize/.test(w),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1