import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const baseline=process.argv[2];
if(!baseline)throw Error("Usage: node benchmarks/episode-commit-abba.mjs <baseline core dist>");
const stores={
 A:(await import(pathToFileURL(join(resolve(baseline),"harness/episode-store.js")).href)).CreativeEpisodeStore,
 B:(await import("../packages/core/dist/harness/episode-store.js")).CreativeEpisodeStore,
};
const root=await mkdtemp(join(tmpdir(),"zhiyuan-commit-abba-"));
const samples=[];
const stats=values=>{
 const sorted=[...values].sort((a,b)=>a-b);
 return Object.fromEntries([50,95,99,100].map(p=>["p"+p,sorted[Math.ceil(sorted.length*p/100)-1]]));
};
try{
 for(const concurrency of [1,16,128]){
  for(const variant of ["A","B","B","A"]){
   const path=join(root,`sample-${samples.length}.db`);
   const Store=stores[variant];
   const store=Store.forAsyncWrites(path);
   const count=1024;
   const episode={version:2,id:"test",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null};
   const event={episodeId:"test",workId:null,type:"action-evidence"};
   const times=[];
   const loop=monitorEventLoopDelay({resolution:1});
   try{
    await store.startAsync(episode,{});
    for(let i=0;i<16;i++)await store.appendAsync({...event,payload:{i:-i-1}});
    loop.enable();
    const started=performance.now();
    for(let i=0;i<count;i+=concurrency){
     await Promise.all(Array.from({length:Math.min(concurrency,count-i)},async(_,j)=>{
      const begin=performance.now();
      await store.appendAsync({...event,payload:{i:i+j,text:"narrative evidence ".repeat(48)}});
      times.push(performance.now()-begin);
     }));
    }
    const elapsedMs=performance.now()-started;
    loop.disable();
    const rows=store.listEvents("test");
    assert.equal(rows.length,count+17);
    assert.deepEqual(rows.slice(17).map(e=>e.payload.i),Array.from({length:count},(_,i)=>i));
    const db=new DatabaseSync(path);
    try{
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
      assert.equal(db.prepare("SELECT count(*) AS n FROM creative_episode_events").get().n,count+17);
    }finally{db.close();}
    const sample={variant,concurrency,elapsedMs,ack:stats(times),loopP99Ms:loop.percentile(99)/1e6};
    samples.push(sample);console.log(JSON.stringify(sample));
   }finally{loop.disable();await store.closeAsync();}
  }
 }
}finally{await rm(root,{recursive:true,force:true});}
