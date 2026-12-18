#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('shared boundary helper exists',/matchesInheritedBoundary = \(candidate\)/.test(w),true)
check('sessions single candidate must pass boundary',/if \(!matchesInheritedBoundary\(liveId\)\) continue/.test(w),true)
check('parent-file uses shared boundary',/if \(!matchesInheritedBoundary\(candidate\)\) continue/.test(w),true)
check('boundary compares seed type/time',/seedEnd\.type !== endEvent\.type \|\| seedEnd\.time !== endEvent\.time/.test(w),true)
check('selfComplete cleanup in early return',/sessionSource\.delete\(sessionId\)[\s\S]{0,200}selfCompleteSessions\.delete\(sessionId\)[\s\S]{0,200}return \{ ok: true/.test(w),true)
check('selfComplete cleanup normal path',/sessionSource\.delete\(sessionId\)[\s\S]{0,120}selfCompleteSessions\.delete\(sessionId\)/.test(w),true)
check('stop clears selfCompleteSessions',/selfCompleteSessions\.clear\(\)/.test(w),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1