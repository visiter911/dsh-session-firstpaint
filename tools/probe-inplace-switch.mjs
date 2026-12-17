#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('in-place handled before unknown',/kind === 'in-place'[\s\S]{0,300}switchInPlaceToTarget/.test(w),true)
check('in-place no longer unsupported',/kind === 'in-place'[\s\S]{0,300}compactMutateUnsupported/.test(w),false)
check('switch marks switched',/switchInPlaceToTarget[\s\S]{0,1200}record\.switched = true/.test(w),true)
check('switch unregisters + clears container',/switchInPlaceToTarget[\s\S]{0,1800}unregisterCompactRecord\(record\)[\s\S]{0,200}record\.container = undefined/.test(w),true)
check('switch releases store/keep',/switchInPlaceToTarget[\s\S]{0,1800}record\.release\?\.\(\)/.test(w),true)
check('switch clears snapshot/lazy caches',/switchInPlaceToTarget[\s\S]{0,2200}snapshotCache\.delete[\s\S]{0,120}retireLazyBatches/.test(w),true)
check('snapshot no rebase after switched',/delegateRecord\.switched !== true/.test(w) && /compactRecord\.switched !== true/.test(w),true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1