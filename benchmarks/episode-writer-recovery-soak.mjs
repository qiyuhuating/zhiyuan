import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {Worker} from "node:worker_threads";
import {performance} from "node:perf_hooks";

const cycles=Number(process.env.ZHIYUAN_RECOVERY_SOAK_CYCLES??120);
assert.ok(Number.isSafeInteger(cycles)&&cycles>0&&cycles<=5000,"Invalid cycle count");
const dist=process.env.ZHIYUAN_BENCH_CORE_DIST
  ?resolve(process.env.ZHIYUAN_BENCH_CORE_DIST)
  :fileURLToPath(new URL("../packages/core/dist/",import.meta.url));
const load=file=>import(pathToFileURL(join(dist,"harness",file)).href);
const {EpisodeWriter}=await load("episode-writer.js");
const {EPISODE_INSERT_SQL}=await load("episode-schema.js");
const {CreativeEpisodeStore}=await load("episode-store.js");
const root=await mkdtemp(join(tmpdir(),"zhiyuan-writer-recovery-"));
const fault=join(root,"exit-at-write-boundary.mjs");
const dbPath=join(root,"ledger.sqlite"),id="episode-recovery-soak";
const store=new CreativeEpisodeStore(dbPath);
const text="Repeatable evidence 证据😀\ud800\n".repeat(650);
const event=marker=>({version:2,seq:0,episodeId:id,workId:null,type:"model-call-started",
  timestamp:"2026-01-01T00:00:00.000Z",payload:{marker,text}});
const expected=[];
const samples=[];
let starts=0;
const writer=new EpisodeWriter(dbPath,EPISODE_INSERT_SQL,(url,options)=>{
  if(++starts>cycles)return new Worker(url,options);
  return new Worker(pathToFileURL(fault),{...options,workerData:{...options.workerData,
    realWorker:url.href,afterCommit:starts%2===0}});
});
try{
  // Fault injection lives outside the shipped Worker. The same compiled
  // product code opens SQLite, encodes rows, commits and posts its receipts.
  await writeFile(fault,`
import {parentPort,workerData} from "node:worker_threads";
let writes=0,replies=0;
if(workerData.afterCommit){
  const send=parentPort.postMessage.bind(parentPort);
  parentPort.postMessage=response=>{
    if(response.timing && !response.error && ++replies===2)process.exit(72);
    send(response);
  };
}else{
  parentPort.on("message",request=>{
    if("rows" in request && ++writes===2)process.exit(71);
  });
}
await import(workerData.realWorker);
`);
  store.start({version:2,id,workId:null,profileId:"workspace-default",status:"running",startedAt:"2026-01-01T00:00:00.000Z",completedAt:null},{});
  const started=performance.now();
  for(let i=1;i<=cycles;i++){
    await writer.append([event("warm-"+i)]);
    expected.push("warm-"+i);
    const active=writer.append([event("fault-"+i)]).catch(error=>error);
    await Promise.resolve(); // first request now posted, second definitely queued
    const queued=writer.append([event("queued-"+i)]).catch(error=>error);
    const [result,unsent]=await Promise.all([active,queued]);
    assert.equal(result?.code,"EPISODE_WRITE_OUTCOME_UNKNOWN");
    assert.equal(unsent?.code,"EPISODE_WRITE_NOT_DISPATCHED");
    if(i%2===0)expected.push("fault-"+i);
    if(i%20===0 || i===cycles)samples.push({cycle:i,rssMiB:process.memoryUsage.rss()/1048576});
  }
  await writer.append([event("fresh")]);
  expected.push("fresh");
  const elapsedMs=performance.now()-started;
  assert.equal(starts,cycles+1);
  await writer.closeAsync();
  store.close();
  const reader=new CreativeEpisodeStore(dbPath);
  try{
    const rows=reader.listEvents(id,"model-call-started");
    assert.deepEqual(rows.map(e=>e.payload.marker),expected);
    for(const row of rows)assert.equal(row.payload.text,text);
  }finally{reader.close();}
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try{
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
  console.log(JSON.stringify({cycles,starts,retainedEvents:expected.length,elapsedMs,rssSamples:samples},null,2));
}finally{
  try{await writer.closeAsync();}
  finally{try{store.close();}finally{await rm(root,{recursive:true,force:true});}}
}
