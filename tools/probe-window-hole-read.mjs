#!/usr/bin/env node
/** probe-window-hole-read：大前缀载荷会话跳过窗口化，避免 holeRead 放大。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const HOST=(process.env.DSH_HOST_MODULES??'').replace(/\\/gu,'/')
const u=(r)=>pathToFileURL(HOST+'/'+r).href
const cordis=await import(u('cordis/lib/index.js'))
const ST=await import(u('dsh-session-store/lib/index.js'))
const D=await import(u('dsh-session-data/lib/index.js'))
const backend=await import(u('dsh-session-persistence-jsonl/lib/index.js'))
const RR=await import(pathToFileURL('G:/deepseek harness/wt-window-hole-read/lib/range-reader.js').href)
const W=await import(pathToFileURL('G:/deepseek harness/wt-window-hole-read/lib/windowed-log.js').href)
const { isSkeletonEvent }=await import(pathToFileURL('G:/deepseek harness/wt-window-hole-read/lib/slim-events.js').href)
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
const DIR=mkdtempSync(join(tmpdir(),'i52228-')); const header={version:4,createdAt:1,cwd:'C:/tmp',isSeeded:false,delegationDepth:0}
const mkTurns=(turns)=>{const out=[];let seq=0;for(let i=0;i<turns;i++){const turn=i+1;const base=1000+i*10;const push=(type,time,data,extra={})=>out.push({type,seq:seq++,time,data,...extra});push('turn/start',base,{turn});push('step/start',base+1,{turn,step:1});push('user/message',base+2,{id:'u'+i,role:'user',source:{kind:'user'},content:[{type:'text',text:'BODY-'+i+'-'+('X'.repeat(300))}]},{surfaceOp:'append'});push('step/end',base+3,{turn,step:1});push('turn/end',base+4,{turn,reason:{kind:'completed'}})}return out}
async function makeEnv(){const ctx=new cordis.Context();await backend.apply(ctx,{root:DIR,listConcurrency:2});const persistence=ctx.get('sessionPersistence');const sctx=new cordis.Context();new D.SessionDataService(sctx);const store=new ST.SessionStore(sctx);await new Promise(r=>setTimeout(r,20));const diags=[];const rangeRead=RR.createRangeReader({sessionsRoot:DIR,diag:()=>{}});const handle=W.installWindowedLog({sessions:store,windowEvents:500,enabled:true,fastRestore:false,rangeRead,diag:(x)=>diags.push(String(x)),compact:false});return{ctx,store,sctx,diags,handle}}
const filler=Array.from({length:9000},(_,i)=>({type:'job/registered',seq:i,time:100+i,data:{id:'j'+i,label:'JOB-LABEL-'+i}}))
const bigTurns=mkTurns(1000).map((e)=>({...e,seq:e.seq+9000}))
const big=await makeEnv(); const bigEvents=[...filler,...bigTurns]; const bigData=new D.ArraySessionData({header:{...header,id:'i52228-big'},events:bigEvents,inheritedEventCount:0},big.sctx.get('sessionData')); let bigSession; let bigErr; try{bigSession=big.store.prepare(bigData,{mode:'create'})}catch(e){bigErr=String(e?.message??e).slice(0,200)}
check('big prepare ok',bigErr,undefined)
const skipLine=big.diags.find((d)=>d.includes('WINDOW-SKIP')&&d.includes('prefix-payload-large'))??''
check('big session skipped windowing',skipLine!=='',true)
check('big log remains real array',Array.isArray(bigSession?.log),true)
check('big prefix not skeletonized',isSkeletonEvent(bigSession?.log?.[0]),false)
rows: console.log('#INFO skip='+skipLine.slice(0,160))
const small=await makeEnv(); const smallEvents=mkTurns(700); const smallData=new D.ArraySessionData({header:{...header,id:'i52228-small'},events:smallEvents,inheritedEventCount:0},small.sctx.get('sessionData')); let smallSession; let smallErr; try{smallSession=small.store.prepare(smallData,{mode:'create'})}catch(e){smallErr=String(e?.message??e).slice(0,200)}
check('small prepare ok',smallErr,undefined)
check('small session still windowed',small.diags.some((d)=>d.includes('WINDOW apply')),true)
big.handle.stop(); small.handle.stop(); rmSync(DIR,{recursive:true,force:true})
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1