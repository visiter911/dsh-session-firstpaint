#!/usr/bin/env node
import { installTitleFast } from '../lib/title-fast.js'
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
const events=Array.from({length:1000},(_,i)=>({type:i%100===0?'user/message':(i===999?'session/title':'step/start'),seq:i,time:i,data:{i}}))
const record={switched:false,store:{length:1000,typeAt:(seq)=>events[seq]?.type}}
const session={log:events,snapshotEvents(){return events}}
let seen=null; let snapshotCalls=0; let release; const gate=new Promise((resolve)=>{release=resolve});
const hostGet=function get(){return 'host'};
const hostRunProvider=async function runProvider(s){snapshotCalls++;const ev=s.snapshotEvents();seen={length:ev.length,iter:[...ev].length,json:JSON.parse(JSON.stringify(ev)).length,slice:ev.slice(0,2).length,map:ev.map(e=>e.seq).length};await gate;return 'ok'}
const proto={get:hostGet,runProvider:hostRunProvider}; const service=Object.create(proto);
const ctx={get:()=>service}; const diag=[]; const handle=installTitleFast({ctx,diag:(l)=>diag.push(l),recordOf:()=>record});
const pending=service.runProvider(session,{},{});
await new Promise((resolve)=>setTimeout(resolve,0));
// 并发外部调用者：不在 title ALS 作用域内，必须看到完整数组。
const concurrent=session.snapshotEvents();
check('concurrent caller outside title scope gets full view',[concurrent.length,[...concurrent].length,concurrent[999].seq],[events.length,events.length,999]);
release();
const out=await pending;
const expected=events.filter(e=>e.type==='user/message'||e.type==='session/title').length
check('provider returns original result',out,'ok')
check('provider sees filtered count only',[seen.length,seen.iter,seen.json,seen.slice,seen.map],[expected,expected,expected,2,expected])
check('generic snapshotEvents remains full after provider',await (async()=>session.snapshotEvents())()===events,true)
check('provider counters',[handle.providerFiltered,handle.providerSeqs],[1,expected])
check('no placeholder/skip event',[...session.snapshotEvents()].every(e=>typeof e.type==='string'&&e.type!=='__title-minimal-skip__'),true)
handle.restore(); check('restore host runProvider',proto.runProvider===hostRunProvider,true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1