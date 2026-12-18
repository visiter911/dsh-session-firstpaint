#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('self-complete probe uses child file',/probeSelf = rangeRead\(\{ id \}, 0,/.test(w),true)
check('self-complete bypasses parent lookup',/parentId = selfComplete \? id/.test(w),true)
check('self-complete bypasses fail-closed',/parentId === id && !selfComplete/.test(w),true)
check('shared helper checks inherited boundary',/matchesInheritedBoundary = \(candidate\)/.test(w) && /rangeRead\(\{ id: candidate \}, inheritedCount - 1/.test(w),true)
check('boundary compares type/time',/seedEnd\.type !== endEvent\.type \|\| seedEnd\.time !== endEvent\.time/.test(w),true)
check('boundary requires content proof',/isDeepStrictEqual\(seedEnd\.data, endEvent\.data\)/.test(w),true)
check('sessions candidate uses shared helper',/matchesInheritedBoundary\(liveId\)/.test(w),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1