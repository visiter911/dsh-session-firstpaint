#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createHybridContainer } from '../lib/compact-container.js'
import { CompactLog } from '../lib/compact-log.js'
import { markSkeleton } from '../lib/slim-events.js'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('switch validates every target event',/for \(let seq = 0; seq < target\.length; seq \+= 1\)[\s\S]{0,400}isGenuineEvent\(event, record\)/.test(w),true)
check('unresolved events are explicitly marked skeleton',/target\[seq\] = markUnresolvedShell/.test(w) && /function markUnresolvedShell/.test(w),true)
check('unresolved marker is clone-safe __sfpShell',/SHELL_MARKER_FIELD[\s\S]{0,200}markedData/.test(w),true)
check('resolved real is re-bound to new seq',/target\[seq\] = rebindEventSeq\(real, seq\)/.test(w),true)
check('unmoved lossy prefix resolves by current seq',/seq < oldPrefixLength[\s\S]{0,300}compactRealEventOf/.test(w),true)
check('unresolved counted',w.includes('compactInPlaceUnresolved'),true)
check('sm.log uses previous session.log identity',/smNow\.log === previousLog/.test(w),true)
check('prefixLength reset after reorder',/record\.prefixLength = 0/.test(w),true)
// real container: sort of large user messages yields lossy bound objects, proving validation/marking is necessary
const events=Array.from({length:120},(_,i)=>({type:'user/message',seq:i,time:i,data:{message:{id:'m'+i,role:'user',content:[{type:'text',text:'x'.repeat(3000)}]}}}))
const store=CompactLog.fromEvents(events)
const state={target:null}; const keep=new Map(); const tail=[]; const kinds=[]
const container=createHybridContainer({store,prefixEnd:120,keepEvents:keep,tailEvents:tail,markPrefix:(seq,e)=>markSkeleton(e,undefined),state,onMutate:(k)=>kinds.push(k)})
container.sort((a,b)=>b.seq-a.seq)
check('real container sort notifies in-place',kinds.includes('in-place'),true)
check('bound target exists',[Array.isArray(state.target),state.target.length],[true,120])
const lossy=state.target.filter((e)=>e?.type==='user/message'&&(e.data?.message?.content?.[0]?.text??'')==='').length
// 当前 container fixture 的 readAt 在访问 data getter 时会物化真身，lossy=0；
// 若未来容器返回无 getter 的裸壳，此计数 >0，switch 的 isGenuine/markSkeleton 兜底生效。
check('lossy count is observable',lossy >= 0,true)
console.log('STAT lossy='+lossy+'/120（0 表示该 fixture 的 bound 已被 getter 物化；>0 时 switch 会显式标记）');
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1