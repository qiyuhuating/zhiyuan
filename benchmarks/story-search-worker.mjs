import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import * as worker from '../packages/core/dist/retrieval/story-search.js';
const root=await mkdtemp(join(tmpdir(),'zhiyuan-story-bench-'));
const path=join(root,'memory.db'),scope='story-memory';
const docs=Array.from({length:1000},(_,i)=>({id:'summary:'+i,scope,kind:'chapter-summary',source:'story/'+i,title:'Chapter '+i,body:('Chapter '+i+' amber compass river valley. ').repeat(26),metadata:{chapter:i}}));
const query='amber compass';
const run=documents=>worker.searchStoryRanks({path,scope,query,documents});
const stats=times=>{const a=[...times].sort((x,y)=>x-y);return {p50_ms:+a[Math.ceil(a.length*.5)-1].toFixed(3),p95_ms:+a[Math.ceil(a.length*.95)-1].toFixed(3),p99_ms:+a[Math.ceil(a.length*.99)-1].toFixed(3)}};
const measure=async(name,operation,count)=>{const delay=monitorEventLoopDelay({resolution:1});delay.enable();const times=[];let peak=process.memoryUsage().rss;for(let i=0;i<count;i++){const t=performance.now();await operation(i);times.push(performance.now()-t);peak=Math.max(peak,process.memoryUsage().rss);}delay.disable();console.log(JSON.stringify({name,count,...stats(times),event_loop_p99_ms:+(delay.percentile(99)/1e6).toFixed(3),peak_rss_mib:+(peak/1048576).toFixed(2)}));};
try{
  const t=performance.now();await run(docs);console.log(JSON.stringify({cold_ms:+(performance.now()-t).toFixed(3),documents:docs.length,body_bytes:docs.reduce((n,d)=>n+Buffer.byteLength(d.body),0)}));
  for(let i=0;i<10;i++)await run(docs);
  global.gc?.();
  await measure('unchanged',()=>run(docs.map(d=>({...d}))),100);
  await measure('single_update',i=>{const changed=docs.slice();changed[0]={...docs[0],body:docs[0].body+' update '+i};return run(changed)},100);
}finally{
  if(worker.closeStorySearchWorker)await worker.closeStorySearchWorker();
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
