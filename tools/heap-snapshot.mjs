// Heap snapshot of a board with N strokes: JS memory per stroke and the biggest object kinds.
// Usage: node tools/heap-snapshot.mjs <built dist dir>
import { chromium } from 'playwright'; import {serveDist} from '../lib/serve.mjs';
import { PROBE_SOURCE } from '../lib/runner.mjs';
const s=await serveDist(process.argv[2]); const b=await chromium.launch({args:['--enable-precise-memory-info','--js-flags=--expose-gc']});
const pg=await b.newPage({viewport:{width:1600,height:900}}); await pg.addInitScript({content:PROBE_SOURCE});
await pg.goto(s.url); await pg.evaluate(()=>__mbperf.waitForBoard());
const cdp=await pg.context().newCDPSession(pg);
const heap=async()=>{await cdp.send('HeapProfiler.collectGarbage');return (await cdp.send('Runtime.getHeapUsage')).usedSize/1048576};
const h0=await heap(); await pg.evaluate(()=>__mbperf.fill(1500,{seed:5})); await pg.evaluate(()=>__mbperf.pan()); const h1=await heap();
console.log('heap MB empty',h0.toFixed(1),'1500',h1.toFixed(1),'per stroke KB',((h1-h0)*1024/1500).toFixed(1));
// snapshot
let chunks=[]; cdp.on('HeapProfiler.addHeapSnapshotChunk',e=>chunks.push(e.chunk));
await cdp.send('HeapProfiler.takeHeapSnapshot',{reportProgress:false}); const snap=JSON.parse(chunks.join(''));
const m=snap.snapshot.meta, nf=m.node_fields, F=nf.length, types=m.node_types[0], N=snap.nodes, S=snap.strings;
const it=nf.indexOf('type'), iname=nf.indexOf('name'), isz=nf.indexOf('self_size');
const agg=new Map(); for(let i=0;i<N.length;i+=F){const t=types[N[i+it]]; let k=t==='object'||t==='closure'?S[N[i+iname]]:'('+t+')'; const a=agg.get(k)||[0,0]; a[0]+=N[i+isz]; a[1]++; agg.set(k,a)}
console.log([...agg].sort((a,b)=>b[1][0]-a[1][0]).slice(0,22).map(([k,[sz,c]])=>`${(sz/1048576).toFixed(2)} MB  ${c}  ${k}`).join('\n'));
await b.close(); s.close();
