#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('imports INPLACE symbols',/INPLACE_ORIGINAL_SEQ, INPLACE_NEEDS_REAL/.test(w),true)
check('resolves by originalSeq',/INPLACE_ORIGINAL_SEQ[\s\S]{0,500}compactRealEventOf\(\{ \.\.\.record, container: undefined, store: undefined \}, originalSeq/.test(w),true)
check('disk-forced record disables container/store channels',/container: undefined, store: undefined/.test(w),true)
check('unresolved still marked skeleton',/unresolved \+= 1[\s\S]{0,600}markSkeleton/.test(w),true)
check('resolved original counter',w.includes('compactInPlaceResolvedOriginal'),true)
check('does not call materialize by new seq',/compactRealEventOf\(record, seq\)/.test(w),false)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1