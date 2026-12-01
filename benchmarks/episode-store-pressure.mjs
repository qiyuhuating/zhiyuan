import assert from 'node:assert/strict';
import {Worker,isMainThread,workerData} from 'node:worker_threads';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {CreativeEpisodeStore} from '../packages/core/dist/harness/episode-store.js';
if(!isMainThread){
 const store=new CreativeEpisodeStore(workerData.path);
 try{for(let i=0;i<2500;i++)store.append({episodeId:'pressure',workId:'fixture',type:'action-evidence',payload:{worker:workerData.id,i}});}
 finally{store.close();}
}else{
 const dir=mkdtempSync(join(tmpdir(),'zhiyuan-sqlite-round6-')),path=join(dir,'harness.sqlite');
 const store=new CreativeEpisodeStore(path);
 try{
 store.start({version:2,id:'pressure',workId:'fixture',profileId:'longform-novel',status:'running',startedAt:new Date().toISOString(),completedAt:null},{});
 const started=performance.now();
 const outcomes=await Promise.allSettled(Array.from({length:4},(_,id)=>new Promise((resolve,reject)=>{const w=new Worker(new URL(import.meta.url),{workerData:{path,id}});let failure;w.once('error',error=>{failure=error;console.error('worker',id,error);});w.once('exit',code=>code===0?resolve():reject(failure??Error('worker exited '+code)));})));
 const rejected=outcomes.filter(o=>o.status==='rejected');if(rejected.length)throw new AggregateError(rejected.map(o=>o.reason),'Pressure writers failed');
 store.finishWithEvent('pressure','completed');
 const rows=store.listEvents('pressure');
 assert.equal(rows.length,10002);assert.deepEqual(rows.map(e=>e.seq),Array.from({length:10002},(_,i)=>i));
 assert.equal(new Set(rows.slice(1,-1).map(e=>e.payload.worker+':'+e.payload.i)).size,10000);
 const db=new DatabaseSync(path);try{assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');}finally{db.close();}
 console.log(JSON.stringify({writers:4,writes:10000,elapsedMs:performance.now()-started,sequence:'contiguous',duplicates:0,integrity:'ok'}));
 }finally{store.close();rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}