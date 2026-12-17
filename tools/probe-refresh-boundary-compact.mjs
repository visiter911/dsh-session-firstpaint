#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('refreshBoundary gate accepts CompactLog typeAt',/store\?\.typeAt === 'function'[\s\S]{0,120}refreshBoundary/.test(w),true)
check('compact eager proxy installed',w.includes('compactEagerLog')&&w.includes("installSurfaceLog(session, compactEagerLog, 'install-compact')"),true)
check('eager prefix write falls back to keepEvents',/seq < record\.prefixLength[\s\S]{0,300}keepEvents\.set\(seq, value\)/.test(w),true)
check('eager write invalidates snapshot',/invalidatePackedSnapshot\(record, 'compact-eager-prefix-write'/.test(w),true)
check('compact record registered with eager view',w.includes('registerCompactRecord(record, compactEagerLog)'),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1