#!/usr/bin/env node
/** probe-title-tail-hmr — title-minimal tail/seq + title-fast HMR generation */
import { readFileSync } from 'node:fs'
import { installTitleFast } from '../lib/title-fast.js'
const w=readFileSync(new URL('../lib/windowed-log.js',import.meta.url),'utf8')
let failures=0; const check=(n,a,e)=>{const ok=JSON.stringify(a)===JSON.stringify(e);if(!ok)failures++;console.log((ok?'PASS ':'FAIL ')+n+(ok?'':' expected='+JSON.stringify(e)+' actual='+JSON.stringify(a)))}
check('provider hook owns filtering',/runProviderFast/.test(readFileSync(new URL('../lib/title-fast.js',import.meta.url),'utf8')),true)
check('generic snapshotEvents unmodified by title',w.includes('title-full-lazy')||w.includes('titleCaller'),false)
check('title-fast restore owner guard',/current\.value !== patchedFast/.test(readFileSync(new URL('../lib/title-fast.js',import.meta.url),'utf8')),true)
// HMR: gen1 restore must not tear down gen2
const hostGet=function get(){return 'host'}; const proto={get:hostGet}; const service=Object.create(proto);
const ctx={get:()=>service}; const opts={ctx,diag:()=>{},recordOf:()=>undefined};
const g1=installTitleFast(opts); const after1=proto.get; check('gen1 installed',after1!==hostGet,true);
const g2=installTitleFast(opts); const after2=proto.get; check('gen2 installed',after2!==hostGet && after2!==after1,true);
g1.restore(); check('gen1 restore keeps gen2',proto.get===after2,true);
g2.restore(); check('gen2 restore restores host',proto.get===hostGet,true);
console.log(failures===0?'ALL PASS':failures+' FAIL'); process.exitCode=failures===0?0:1