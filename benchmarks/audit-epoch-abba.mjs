import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const episodes=6,calls=16;
if(process.argv[2]==="worker"){
  const dist=resolve(process.argv[3]);
  const {default:v8}=await import("node:v8");
  const {syncBuiltinESMExports}=await import("node:module");
  const serialize=v8.serialize;
  let transportBytes=0;
  v8.serialize=function(value){
    const buffer=serialize(value);
    if(value?.payload?.context?.messages||value?.context?.messages)transportBytes+=buffer.byteLength;
    return buffer;
  };
  syncBuiltinESMExports();
  const {CreativeEpisodeStore}=await import(pathToFileURL(join(dist,"harness/episode-store.js")).href);
  const root=await mkdtemp(join(tmpdir(),"zhiyuan-audit-epochs-"));
  const store=CreativeEpisodeStore.forAsyncWrites(join(root,"episodes.db"));
  const expected=createHash("sha256"),actual=createHash("sha256");
  const perEpisode=[];
  try{
    const start=performance.now();
    for(let e=0;e<episodes;e++){
      const episodeId="episode-"+e;
      const begin=performance.now(),before=transportBytes;
      await store.startAsync({version:2,id:episodeId,workId:null,profileId:"workspace-default",status:"running",startedAt:"2026-01-01T00:00:00.000Z",completedAt:null},{});
      const messages=[];
      for(let i=0;i<calls;i++){
        const text=("evidence "+e+" "+i+" \u4e2d\u6587\u8bc1\u636e ").repeat(1000);
        messages.push({role:"toolResult",toolName:"read",toolCallId:"call-"+i,content:[{type:"text",text}],timestamp:i});
        const payload={context:{messages:messages.slice()}};
        expected.update(JSON.stringify(payload));
        await store.appendAsync({episodeId,workId:null,type:"model-call-started",payload});
      }
      await store.finishWithEventAsync(episodeId,"completed");
      perEpisode.push({episode:e,elapsedMs:performance.now()-begin,transportBytes:transportBytes-before});
    }
    const elapsedMs=performance.now()-start;
    const peakRssMiB=process.resourceUsage().maxRSS/1024;
    const heapMiB=process.memoryUsage().heapUsed/1048576;
    for(let e=0;e<episodes;e++){
      const rows=store.listEvents("episode-"+e,"model-call-started");
      assert.equal(rows.length,calls);
      for(const row of rows)actual.update(JSON.stringify(row.payload));
    }
    const digest=actual.digest("hex");
    assert.equal(digest,expected.digest("hex"));
    console.log(JSON.stringify({elapsedMs,transportBytes,peakRssMiB,heapMiB,digest,perEpisode}));
  }finally{await store.closeAsync();await rm(root,{recursive:true,force:true});}
}else{
  if(!process.argv[2])throw Error("Usage: node benchmarks/audit-epoch-abba.mjs <baseline core dist>");
  const baseline=resolve(process.argv[2]);
  const candidate=fileURLToPath(new URL("../packages/core/dist/",import.meta.url));
  let digest;
  for(const variant of ["A","B","B","A"]){
    const result=spawnSync(process.execPath,[fileURLToPath(import.meta.url),"worker",variant==="A"?baseline:candidate],{encoding:"utf8"});
    assert.equal(result.status,0,result.stderr+result.stdout);
    const row=JSON.parse(result.stdout);
    digest??=row.digest;
    assert.equal(row.digest,digest);
    console.log(JSON.stringify({variant,...row}));
  }
}
