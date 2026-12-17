#!/usr/bin/env node
import { createHybridContainer } from '../lib/compact-container.js'
import { CompactLog } from '../lib/compact-log.js'
import { markSkeleton } from '../lib/slim-events.js'
const events=Array.from({length:10},(_,i)=>({type:'step/start',seq:i,time:i,data:{i}}))
const store=CompactLog.fromEvents(events)
const state={target:null}; const keep=new Map(); const tail=[]; const kinds=[]
const container=createHybridContainer({store,prefixEnd:10,keepEvents:keep,tailEvents:tail,markPrefix:(seq,event)=>markSkeleton(event,undefined),state,onMutate:(k)=>kinds.push(k)})
container.sort((a,b)=>b.seq-a.seq)
const target=state.target
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('replaceVisible notifies in-place',kinds.includes('in-place'),true)
check('shared.target becomes real array',[Array.isArray(target),target.length],[true,10])
check('container still reports old prefixEnd (record must switch)',container.prefixEnd,10)
check('container reads target after switch (seq rebound to index)',container[0].seq,0)
check('target seq rebased to index',target[0].seq,0)
container.fill(events[0]); check('fill after target keeps array contract',[Array.isArray(state.target),state.target[0].seq,state.target[0].type],[true,0,'step/start'])
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1