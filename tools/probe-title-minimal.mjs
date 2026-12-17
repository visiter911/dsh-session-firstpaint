#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
const f=readFileSync(new URL('../lib/title-fast.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('generic snapshotEvents has no title filtering',w.includes('title-full-lazy')||w.includes('titleCaller'),false)
check('provider hook exists',f.includes('runProviderFast') && f.includes("Object.defineProperty(session, 'snapshotEvents'"),true)
check('provider filters user/message + session/title',f.includes("'user/message'")&&f.includes("'session/title'"),true)
check('provider uses typeAt scan',/store\.typeAt\(seq\)/.test(f),true)
check('provider view is makeLazyEventsView',f.includes('label: \'title-provider-filtered\''),true)
check('provider no placeholder events',f.includes('__title-minimal-skip__'),false)
console.log(failures===0?'ALL PASS':failures+' FAIL');process.exitCode=failures===0?0:1