#!/usr/bin/env node
/** probe-title-real — title consumer最小视图语义对拍（真实 host title + 087d） */
import { readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { CompactLog } from '../lib/compact-log.js'
const HOST=process.env.DSH_HOST_MODULES ?? 'G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai'
const titleMod=await import(pathToFileURL(HOST+'/dsh-session-title/lib/index.js').href)
const sessionsRoot=process.env.DSH_SESSIONS_ROOT ?? 'C:/Users/cheny/.dsh/sessions'
function find(prefix){const stack=[sessionsRoot];while(stack.length){const d=stack.pop();let es;try{es=readdirSync(d,{withFileTypes:true})}catch{continue}for(const e of es){const p=d+'/'+e.name;if(e.isDirectory()){if(!e.name.startsWith('.'))stack.push(p)}else if(e.name==='session.v4.jsonl.zstd'&&p.includes(prefix))return p}}return undefined}
const path=find('087d8b7f'); if(!path) throw new Error('087d not found')
const buf=readFileSync(path); const frames=[]; let s=0; for(let i=0;i+3<buf.length;i++){if(buf[i]===0x28&&buf[i+1]===0xb5&&buf[i+2]===0x2f&&buf[i+3]===0xfd){if(i>s)frames.push([s,i]);s=i}} frames.push([s,buf.length]); const events=[]; for(const [a,b] of frames){try{for(const line of zstdDecompressSync(buf.subarray(a,b)).toString('utf8').split('\n')){if(!line.trim())continue;try{const e=JSON.parse(line);if(e&&e.type&&typeof e.seq==='number')events.push(e)}catch{}}}catch{}} events.sort((a,b)=>a.seq-b.seq);
const log=CompactLog.fromEvents(events); const view=log.asView();
let titleSeqs=[]; for(let seq=0;seq<events.length;seq++){const t=log.typeAt(seq); if(t==='user/message'||t==='session/title') titleSeqs.push(seq)}
const titleEvents=titleSeqs.map((seq)=>view[seq]);
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
const throughSeq=titleSeqs.filter((seq)=>log.typeAt(seq)==='user/message').at(-3) ?? events.length-1
const fullTitle=titleMod.foldSessionTitle(view); const miniTitle=titleMod.foldSessionTitle(titleEvents)
check('title fold identical', miniTitle, fullTitle)
console.log('SKIP collectSessionTitleMessages：rc3 title 模块未导出该私有函数；title fold 已由真实导出函数对拍')
const t0=performance.now(); for(let i=0;i<10;i++) titleMod.foldSessionTitle(titleEvents); const ms=(performance.now()-t0)/10
console.log(`STAT total=${events.length} titleSeqs=${titleSeqs.length} skipped=${events.length-titleSeqs.length} foldMs=${ms.toFixed(3)}`);
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1