#!/usr/bin/env node
/** probe-title-minimal — title view contract (correctness-first full lazy view) */
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('title caller detected',w.includes('snapshotCameFromTitle()'),true)
check('title view is makeLazyEventsView',/label: 'title-full-lazy'/.test(w),true)
check('title view length is total',/totalTitle[\s\S]{0,300}length: totalTitle/.test(w),true)
check('title view no hand-written Proxy view',/new Proxy\(view/.test(w),false)
check('title view no fake skip events',w.includes('__title-minimal-skip__'),false)
check('title view no O(match) titleSet',w.includes('titleSet'),false)
check('title view no typeAt scan for title',/titleCaller[\s\S]{0,500}store\.typeAt/.test(w),false)
console.log(failures===0?'ALL PASS':failures+' FAIL');process.exitCode=failures===0?0:1