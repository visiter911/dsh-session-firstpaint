#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('selfComplete sessions tracked',w.includes('selfCompleteSessions')&&/if \(selfComplete\) selfCompleteSessions\.add\(id\)/.test(w),true)
check('selfComplete wholeSeed bypasses ledger-self',/selfCompleteSource[\s\S]{0,500}WRITEPATH-SRC-SELF-COMPLETE[\s\S]{0,300}return \{ ok: true/.test(w),true)
check('ordinary self ledger still rejected',/if \(wholeSeed && ledgerSource === sessionId\)[\s\S]{0,900}failWrite\('ledger-self'\)/.test(w),true)
check('self-complete counter observable',w.includes('ledgerSelfSelfComplete'),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1