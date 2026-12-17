#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { shellEvidenceOf, isStrongShellEvidence, SHELL_MARKER_FIELD } from '../lib/shell-shape.js'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('unresolved sets clone-safe __sfpShell',w.includes('SHELL_MARKER_FIELD]: true'),true)
check('unresolved still markSkeleton',/markSkeleton\(shell,[\s\S]{0,400}SHELL_MARKER_FIELD/.test(w),true)
const evidence=shellEvidenceOf({type:'user/message',seq:0,time:1,data:{__sfpShell:true,content:[{type:'text',text:''}]}})
check('clone-safe marker is strong shell evidence',[evidence.includes('shell-marker'),evidence.some(isStrongShellEvidence)],[true,true])
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1