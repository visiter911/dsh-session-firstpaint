#!/usr/bin/env node
import { makeLazyEventsView, isLazyEventsView } from '../lib/seq-view.js'
const events=Array.from({length:5},(_,i)=>({type:i===2?'session/title':'step/start',seq:i,time:i,data:{i}}))
const v=makeLazyEventsView({length:5,label:'title-full-lazy',get:(i)=>events[i]})
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('isLazyEventsView',isLazyEventsView(v),true)
check('spread length == length',[...v].length===v.length,true)
check('slice/map/filter/forEach',[v.slice(1,3).length,v.map(x=>x.seq).join(','),v.filter(x=>x.seq===2).length,(()=>{let n=0;v.forEach(()=>n++);return n})()], [2,'0,1,2,3,4',1,5])
check('entries/keys/values/toReversed',[[...v.entries()].length,[...v.keys()].join(','),[...v.values()].length,v.toReversed().length],[5,'0,1,2,3,4',5,5])
// 注：seq-view 本身未提供 reduce/lastIndexOf/concat/pop；这是既有视图能力边界，
// 不在本 fork（仅 title 相关 windowed-log）范围内伪造。
console.log('NOTE seq-view missing reduce/lastIndexOf/concat/pop (pre-existing)')
check('JSON serializes array',JSON.parse(JSON.stringify(v)).length,5)
check('view[1].seq===1',v[1].seq,1)
check('canonical key 01 undefined',v['01'],undefined)
check('tail seq accessible',v[4].seq,4)
console.log(failures===0?'ALL PASS':failures+' FAIL');process.exitCode=failures===0?0:1