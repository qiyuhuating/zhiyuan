import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {spawn} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {performance,monitorEventLoopDelay,PerformanceObserver} from "node:perf_hooks";

const count=Number(process.env.INKOS_REPLAY_TOOL_CALLS??48), sessionId="active-tool-loop";
const repetitions=Number(process.env.ZHIYUAN_REPLAY_REPETITIONS??1);
const verifyWire=process.env.ZHIYUAN_REPLAY_WIRE_DIGESTS==="1";
const diskMetrics=process.env.ZHIYUAN_AUDIT_DISK_METRICS==="1";
if(!Number.isSafeInteger(count)||count<2||!Number.isSafeInteger(repetitions)||repetitions<1)
  throw new Error("Invalid tool count or replay repetitions");
const p95=values=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]??null;
if(process.argv[2]==="worker"){
  const [, , ,root,baseUrl,scope]=process.argv;
  const dist=process.env.ZHIYUAN_BENCH_CORE_DIST
    ? pathToFileURL(resolve(process.env.ZHIYUAN_BENCH_CORE_DIST)+"/")
    : new URL("../packages/core/dist/",import.meta.url);
  // Optional transport measurement, outside production. Count bytes produced by
  // the actual snapshot encoder, not estimates from reconstructed SQL rows.
  let auditTransportBytes=0,auditTransportSnapshots=0,auditDeltaFrames=0,auditDeltaMessages=0;
  if(process.env.ZHIYUAN_AUDIT_WIRE_METRICS==="1"){
    const {default:v8}=await import("node:v8");
    const {syncBuiltinESMExports}=await import("node:module");
    const original=v8.serialize;
    v8.serialize=function(value){
      const bytes=original(value);
      if(value?.context?.messages||value?.payload?.context?.messages){
        auditTransportBytes+=bytes.byteLength;auditTransportSnapshots++;
        if(value?.context?.base){auditDeltaFrames++;auditDeltaMessages+=value.context.base.length;}
      }
      return bytes;
    };
    syncBuiltinESMExports();
  }
  const {runAgentSession,evictAgentCache}=await import(new URL("agent/agent-session.js",dist).href);
  const {readTranscriptEvents}=await import(new URL("interaction/session-transcript.js",dist).href);
  const model={id:"fixture",name:"fixture",api:"openai-completions",provider:"openai",baseUrl,reasoning:false,input:["text"],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:262144,maxTokens:1024};
  let liveResultBytes=0,liveMessages=0,liveHeapMiB=0,liveRssMiB=0;
  const loop=monitorEventLoopDelay({resolution:1});
  const gcEvents=[],stallSamples=[];
  const observer=new PerformanceObserver(list=>{
    for(const event of list.getEntries())gcEvents.push({start:event.startTime,duration:event.duration,kind:event.detail.kind});
  });
  observer.observe({entryTypes:["gc"]});
  // A bounded setImmediate probe measures actual runnable-loop gaps without
  // relying on the Windows timer granularity. It is opt-in because it changes
  // CPU wakeups, and its percentiles are not comparable to timer histograms.
  const probeEnabled=process.env.ZHIYUAN_LOOP_PROBE==="1";
  let probeActive=probeEnabled,previous=performance.now();
  const probe=()=>{
    if(!probeActive)return;
    const now=performance.now(),gap=now-previous;
    if(gap>=1)stallSamples.push({start:previous,duration:gap});
    previous=now;
    setImmediate(probe);
  };
  const profileDir=process.env.ZHIYUAN_V8_PROFILE_DIR;
  let profiler;
  if(profileDir){
    await mkdir(profileDir,{recursive:true});
    const {Session}=await import("node:inspector/promises");
    profiler=new Session();profiler.connect();
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.setSamplingInterval",{interval:100});
    await profiler.post("HeapProfiler.startSampling",{samplingInterval:16384,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});
    await profiler.post("Profiler.start");
  }
  const initial=process.memoryUsage();
  loop.enable();
  await new Promise(resolve=>setImmediate(resolve));
  const started=performance.now();
  previous=started;
  if(probeEnabled)setImmediate(probe);
  const result=await runAgentSession({projectRoot:root,sessionId,bookId:null,workId:null,profileId:"workspace-default",
    sessionKind:"chat",language:"zh",model,apiKey:"fixture",stream:false,historyScope:scope,pipeline:{},
    onEvent:event=>{
      if(event.type!=="agent_end")return;
      const reads=event.messages.filter(m=>m.role==="toolResult"&&["workspace__read","read_archived_tool_result"].includes(m.toolName));
      liveMessages=reads.length;
      liveResultBytes=Buffer.byteLength(JSON.stringify(reads));
      // Measure natural GC and live heap; do not force a full GC inside the timed workload.
      const mem=process.memoryUsage();
      liveHeapMiB=mem.heapUsed/1048576;liveRssMiB=mem.rss/1048576;
    }},
    "Read evidence.txt, then retrieve archive pages; report only after all "+count+" reads.");
  assert.equal(result.errorMessage,undefined);
  assert.equal(result.responseText,"All reads completed.");
  assert.equal(liveMessages,count);
  const ended=performance.now(),elapsedMs=ended-started;
  probeActive=false;
  await new Promise(resolve=>setImmediate(resolve));
  loop.disable();
  observer.disconnect();
  const naturalGc=gcEvents.filter(event=>event.start>=started&&event.start<ended);
  const naturalGcMs=naturalGc.reduce((sum,event)=>sum+event.duration,0);
  const gcMaxMs=Math.max(0,...naturalGc.map(event=>event.duration));
  const stalls=stallSamples.filter(event=>event.start>=started&&event.start<ended);
  const stallMaxMs=Math.max(0,...stalls.map(event=>event.duration));
  const gcOverlappingStalls=stalls.filter(stall=>naturalGc.some(gc=>gc.start<stall.start+stall.duration&&gc.start+gc.duration>stall.start)).length;
  const peakRssMiB=process.resourceUsage().maxRSS/1024;
  const naturalHeapMiB=liveHeapMiB;
  if(profiler){
    const prefix=join(profileDir,scope+"-"+process.pid);
    const {profile:cpu}=await profiler.post("Profiler.stop");
    const {profile:heap}=await profiler.post("HeapProfiler.stopSampling");
    profiler.disconnect();
    await writeFile(prefix+".cpuprofile",JSON.stringify(cpu));
    await writeFile(prefix+".heapprofile",JSON.stringify(heap));
    if(process.env.ZHIYUAN_V8_HEAP_SNAPSHOT==="1"){
      const {writeHeapSnapshot}=await import("node:v8");
      writeHeapSnapshot(prefix+".heapsnapshot");
    }
  }
  global.gc?.();
  liveHeapMiB=process.memoryUsage().heapUsed/1048576;
  const loopP99Ms=loop.percentile(99)/1e6,loopMaxMs=loop.max/1e6;
  const events=await readTranscriptEvents(root,sessionId);
  const raw=events.filter(e=>e.type==="message"&&e.role==="toolResult"&&["workspace__read","read_archived_tool_result"].includes(e.message.toolName)).map(e=>e.message);
  assert.equal(raw.length,count);
  assert.equal(events.filter(e=>e.type==="request_committed").length,1);
  const diskResultBytes=Buffer.byteLength(JSON.stringify(raw));
  const payloadDigest=createHash("sha256").update(JSON.stringify(raw.map(m=>({toolCallId:m.toolCallId,toolName:m.toolName,content:m.content,isError:m.isError})))).digest("hex");
  assert.ok(raw.every(m=>m.content[0].type==="text"&&("preview" in JSON.parse(m.content[0].text)||"text" in JSON.parse(m.content[0].text))));
  assert.ok(scope==="window"?liveResultBytes<diskResultBytes/2:liveResultBytes===diskResultBytes);
  const output={scope,elapsedMs,loopP99Ms,loopMaxMs,liveMessages,liveResultBytes,diskResultBytes,payloadDigest,liveHeapMiB,liveRssMiB,peakRssMiB,naturalHeapMiB,initialHeapMiB:initial.heapUsed/1048576,gcCount:naturalGc.length,naturalGcMs,gcMaxMs,stallMaxMs,stallCount:stalls.length,gcOverlappingStalls};
  // Measure persisted audit payload separately, outside elapsed/heap/RSS sampling.
  const {DatabaseSync}=await import("node:sqlite");
  const ledgerPath=join(root,".inkos","harness.sqlite");
  const db=new DatabaseSync(ledgerPath,{readOnly:true});
  try{
    const row=db.prepare("SELECT count(*) AS events,COALESCE(sum(length(CAST(payload_json AS BLOB))),0) AS bytes FROM creative_episode_events WHERE type IN ('model-call-started','model-call-completed')").get();
    const fragments=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='creative_episode_audit_fragments'").get()
      ? db.prepare("SELECT count(*) AS n,COALESCE(sum(length(CAST(json AS BLOB))),0) AS bytes FROM creative_episode_audit_fragments").get()
      : {n:0,bytes:0};
    output.auditPayloadBytes=row.bytes+fragments.bytes;
    output.auditEvents=row.events;
    if(diskMetrics)output.sqlitePageBytes=db.prepare("PRAGMA page_count").get().page_count*
      db.prepare("PRAGMA page_size").get().page_size;
    output.auditFragments=fragments.n;
    const {CreativeEpisodeStore}=await import(new URL("harness/episode-store.js",dist).href);
    const ledger=new CreativeEpisodeStore(ledgerPath);
    try{
      let logical=0, count=0;
      for(const episode of ledger.listEpisodes()){
        const readAt=diskMetrics?performance.now():0;
        const events=ledger.listEvents(episode.id);
        if(diskMetrics){
          output.auditReadAllMs=(output.auditReadAllMs??0)+performance.now()-readAt;
          let after=-1,pageCount=0;
          const pageAt=performance.now();
          do{
            const page=ledger.listEventPage(episode.id,after,32);
            pageCount+=page.events.length;
            after=page.nextAfter;
          }while(after!==null);
          output.auditPagedReadMs=(output.auditPagedReadMs??0)+performance.now()-pageAt;
          assert.equal(pageCount,events.length);
        }
        for(const event of events){
          if(event.type!=="model-call-started"&&event.type!=="model-call-completed")continue;
          logical+=Buffer.byteLength(JSON.stringify(event.payload));count++;
          if(event.type==="model-call-started")assert.ok(Array.isArray(event.payload.context.messages));
        }
      }
      assert.equal(count,row.events);
      output.auditLogicalBytes=logical;
      assert.ok(logical>=row.bytes);
    }finally{ledger.close();}
  }finally{db.close();}
  if(process.env.ZHIYUAN_AUDIT_WIRE_METRICS==="1")Object.assign(output,{auditTransportBytes,auditTransportSnapshots,auditDeltaFrames,auditDeltaMessages});
  evictAgentCache(sessionId);
  console.log(JSON.stringify(output));
}else{
  const root=await mkdtemp(join(tmpdir(),"inkos-loop-replay-"));
  let requests=0,mainCalls=0,summaryCalls=0,summaryBytes=0,requestBytes=0,archiveId="";
  let arrivals=[],wireDigests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const raw=Buffer.concat(chunks),body=JSON.parse(raw.toString("utf8"));requests++;requestBytes+=raw.length;
    if(verifyWire)wireDigests.push(createHash("sha256").update(raw).digest("hex"));
    if(requests>count+20){res.writeHead(400);res.end("Fixture request limit exceeded");return;}
    let message,finishReason="tool_calls";
    if(body.tool_choice==="none"){
      summaryCalls++;summaryBytes+=raw.length;finishReason="stop";message={content:"Recorded reads; exact bytes are available in the session archive."};
    }else{
      mainCalls++;arrivals.push(performance.now());
      if(mainCalls===2){
        const latest=body.messages.find(m=>m.role==="tool"&&m.tool_call_id==="call-1");
        archiveId=JSON.parse(latest.content).archivedResult.id;
      }
      const name=mainCalls>count?"finish_turn":mainCalls%2?"workspace__read":"read_archived_tool_result";
      const args=name==="finish_turn"?{status:"answered",message:"All reads completed."}:name==="workspace__read"?{path:"evidence.txt"}:{id:archiveId,offset:0};
      message={tool_calls:[{id:"call-"+mainCalls,type:"function",function:{name,arguments:JSON.stringify(args)}}]};
    }
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({id:"fixture-"+requests,object:"chat.completion",choices:[{index:0,finish_reason:finishReason,message}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port+"/v1";
  // This fixture has no external endpoint. Keep host proxy configuration
  // intact and give the loopback-only child a direct model transport.
  const fixtureEnv={...process.env,NO_PROXY:"127.0.0.1",no_proxy:"127.0.0.1"};
  for(const key of ["INKOS_LLM_PROXY_URL","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"])
    delete fixtureEnv[key];
  try{
    const samples=[];
    for(const scope of Array.from({length:repetitions},()=>["full","window","window","full"]).flat()){
      requests=mainCalls=summaryCalls=summaryBytes=requestBytes=0;archiveId="";arrivals=[];wireDigests=[];
      const dir=join(root,"run-"+samples.length);await mkdir(dir,{recursive:true});
      await writeFile(join(dir,"evidence.txt"),"证据：完整正文与记录。".repeat(4000));
      const child=spawn(process.execPath,["--expose-gc",fileURLToPath(import.meta.url),"worker",dir,url,scope],{stdio:["ignore","pipe","pipe"],env:fixtureEnv});
      let stdout="",stderr="";child.stdout.on("data",b=>stdout+=b);child.stderr.on("data",b=>stderr+=b);
      const [code]=await once(child,"close");assert.equal(code,0,stderr+"\n"+stdout);
      assert.equal(mainCalls,count+1);
      const auditTimings=stderr.split(/\r?\n/).filter(line=>line.startsWith("ZHIYUAN_AUDIT_TIMING ")).map(line=>JSON.parse(line.slice("ZHIYUAN_AUDIT_TIMING ".length)));
      const roundTrips=arrivals.slice(1).map((at,i)=>at-arrivals[i]);
      samples.push({...JSON.parse(stdout.trim()),requests,summaryCalls,summaryBytes,requestBytes,
        final32ToolRoundTripP95Ms:p95(roundTrips.slice(-32)),
        ...(verifyWire?{wireDigests}:{}),...(auditTimings.length?{auditTimings}:{})});
    }
    // Pi 1.7 records durationMs; compare exact tool payload rather than variable timing metadata.
    for(const sample of samples)assert.equal(sample.payloadDigest,samples[0].payloadDigest);
    console.log(JSON.stringify(samples,null,2));
  }finally{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});
  }
}
