import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
if(isMainThread&&!process.argv[2])throw Error('Usage: node benchmarks/episode-store-abba.mjs <compiled baseline episode-store.js>');
const load=async variant=>(await import(variant==='A'?pathToFileURL(resolve(process.argv[2])).href:'../packages/core/dist/harness/episode-store.js')).CreativeEpisodeStore;
const entry={version:2,id:'episode-abba',workId:'fixture',profileId:'longform-novel',status:'running',startedAt:new Date().toISOString(),completedAt:null};
const event={episodeId:entry.id,workId:entry.workId,type:'action-evidence',capabilityId:'longform',actionId:'write_chapters',payload:{actionExecutionId:'action-fixture',evidence:'A passage of narrative evidence. '.repeat(12)}};
if(!isMainThread){
 const Store=await load('B'),store=new Store(workerData.path);
 try{for(let i=0;i<workerData.count;i++)store.append({...event,payload:{worker:workerData.id,i}});}finally{store.close();}
 parentPort.postMessage('done');
}else{
 const root=mkdtempSync(join(tmpdir(),'zhiyuan-episode-abba-'));
 try{
 const samples={A:[],B:[]};let run=0;
 for(let k=0;k<5;k++)for(const variant of ['A','B','B','A']){
  const Store=await load(variant),store=new Store(join(root,++run+'.db'));
  try{store.create(entry);for(let i=0;i<30;i++)store.append(event);for(let i=0;i<100;i++){const start=performance.now();store.append(event);samples[variant].push(performance.now()-start);}assert.equal(store.listEvents(entry.id).length,130);}finally{store.close();}
 }
 const stats=xs=>{xs.sort((a,b)=>a-b);return Object.fromEntries([50,95,99].map(p=>['p'+p,+xs[Math.ceil(xs.length*p/100)-1].toFixed(4)]));};
 console.log(JSON.stringify({samples:samples.A.length,baseline:stats(samples.A),candidate:stats(samples.B)}));
 const Store=await load('B'),path=join(root,'shared.db'),store=new Store(path);
 try{store.create(entry);assert.throws(()=>store.append({...event,episodeId:'unknown'}),/Unknown creative episode/);
 await Promise.all(Array.from({length:4},(_,id)=>new Promise((resolve,reject)=>{const worker=new Worker(new URL(import.meta.url),{workerData:{path,id,count:250}});worker.on('error',reject);worker.on('exit',code=>code===0?resolve():reject(Error('worker exit '+code)));})));
 const rows=store.listEvents(entry.id);assert.equal(rows.length,1000);assert.deepEqual(rows.map(e=>e.seq),Array.from({length:1000},(_,i)=>i));assert.equal(new Set(rows.map(e=>e.payload.worker+':'+e.payload.i)).size,1000);
 console.log(JSON.stringify({parallelWriters:4,events:rows.length,sequence:'contiguous',uniquePayloads:1000,missingEpisode:'rejected'}));
 }finally{store.close();}
 }finally{rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}