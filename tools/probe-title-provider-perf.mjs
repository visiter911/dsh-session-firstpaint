#!/usr/bin/env node
import { installTitleFast } from '../lib/title-fast.js'
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
const events=Array.from({length:1000},(_,i)=>({type:i%100===0?'user/message':(i===999?'session/title':'step/start'),seq:i,time:i,data:{i}}))
const record={switched:false,store:{length:1000,typeAt:(seq)=>events[seq]?.type}}
const session={log:events,snapshotEvents(){return events}}
let seen=null; let snapshotCalls=0;
const hostGet=function get(){return 'host'};
const hostRunProvider=async function runProvider(s){snapshotCalls++;const ev=s.snapshotEvents();seen={length:ev.length,iter:[...ev].length,json:JSON.parse(JSON.stringify(ev)).length,slice:ev.slice(0,2).length,map:ev.map(e=>e.seq).length};return 'ok'}
const proto={get:hostGet,runProvider:hostRunProvider}; const service=Object.create(proto);
const ctx={get:()=>service}; const diag=[]; const handle=installTitleFast({ctx,diag:(l)=>diag.push(l),recordOf:()=>record});
const out=await service.runProvider(session,{},{});
const expected=events.filter(e=>e.type==='user/message'||e.type==='session/title').length
check('provider returns original result',out,'ok')
check('provider sees filtered count only',[seen.length,seen.iter,seen.json,seen.slice,seen.map],[expected,expected,expected,2,expected])
check('generic snapshotEvents remains full',await (async()=>session.snapshotEvents())()===events,true)
check('provider counters',[handle.providerFiltered,handle.providerSeqs],[1,expected])
check('no placeholder/skip event',[...session.snapshotEvents()].every(e=>typeof e.type==='string'&&e.type!=='__title-minimal-skip__'),true)
handle.restore(); check('restore host runProvider',proto.runProvider===hostRunProvider,true)
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1