import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {performance} from "node:perf_hooks";
import {createHash} from "node:crypto";

const count=48,sessionId="verified-medium-window";
if(process.argv[2]==="worker"){
  const [, , ,root,baseUrl,scope]=process.argv;
  const {runAgentSession,evictAgentCache}=await import("../packages/core/dist/agent/agent-session.js");
  const {readTranscriptEvents}=await import("../packages/core/dist/interaction/session-transcript.js");
  const {ToolResultArchive}=await import("../packages/core/dist/agent/tool-result-archive.js");
  const model={id:"fixture",name:"fixture",api:"openai-completions",provider:"openai",baseUrl,reasoning:false,input:["text"],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:262144,maxTokens:1024};
  let liveResultBytes=0,liveMessages=0,liveHeapMiB=0,liveRssMiB=0,retired=0;
  const started=performance.now();
  const result=await runAgentSession({projectRoot:root,sessionId,bookId:null,workId:null,profileId:"workspace-default",
    sessionKind:"chat",language:"zh",model,apiKey:"fixture",stream:false,historyScope:scope,pipeline:{},
    onEvent:event=>{
      if(event.type!=="agent_end")return;
      const reads=event.messages.filter(m=>m.role==="toolResult"&&m.toolName==="workspace__read");
      liveMessages=reads.length;
      liveResultBytes=Buffer.byteLength(JSON.stringify(reads));
      retired=reads.filter(m=>JSON.parse(m.content[0].text).archivedResult).length;
      global.gc?.();
      const mem=process.memoryUsage();liveHeapMiB=mem.heapUsed/1048576;liveRssMiB=mem.rss/1048576;
    }},"Read the source "+count+" times; report only after all reads.");
  assert.equal(result.errorMessage,undefined);
  assert.equal(result.responseText,"All reads completed.");
  assert.equal(liveMessages,count);
  const elapsedMs=performance.now()-started;
  const events=await readTranscriptEvents(root,sessionId);
  assert.equal(events.filter(e=>e.type==="request_committed").length,1);
  const raw=events.filter(e=>e.type==="message"&&e.role==="toolResult"&&e.message.toolName==="workspace__read").map(e=>e.message);
  assert.equal(raw.length,count);
  assert.ok(raw.every(m=>m.content[0].type==="text"&&m.content[0].text.includes("MEDIUM-END")));
  const exactContent=raw.map(m=>m.content);
  assert.ok(scope==="window"?retired>=count-1&&retired<=count:retired===0);
  const archive=new ToolResultArchive(root,sessionId);
  const refs=new Set();
  if(scope==="window"){
    for(const item of raw){
      const ref=item.details.windowArchive;
      assert.ok(ref&&ref.bytes>4096&&ref.bytes<=32768);
      if(!refs.has(ref.id)){
        assert.deepEqual((await archive.restoreResult(ref.id)).content,item.content);
        let text="",offset=0;
        do{const page=await archive.read(ref.id,offset);text+=page.text;offset=page.nextOffset;}while(offset!==null);
        assert.equal(text,item.content[0].text);refs.add(ref.id);
      }
    }
  }
  const output={scope,elapsedMs,liveMessages,retired,liveResultBytes,liveHeapMiB,liveRssMiB,peakRssMiB:process.resourceUsage().maxRSS/1024,
    diskResultBytes:Buffer.byteLength(JSON.stringify(raw)),diskContentBytes:Buffer.byteLength(JSON.stringify(exactContent)),
    contentHash:createHash("sha256").update(JSON.stringify(exactContent)).digest("hex"),uniqueArchives:refs.size};
  evictAgentCache(sessionId);console.log(JSON.stringify(output));
}else{
  const root=await mkdtemp(join(tmpdir(),"inkos-medium-replay-"));
  let requests=0,requestBytes=0,summaryCalls=0,main=0;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const raw=Buffer.concat(chunks),body=JSON.parse(raw.toString("utf8"));requests++;requestBytes+=raw.length;
    if(requests>count+20){res.writeHead(400);res.end("Fixture request limit exceeded");return;}
    let message,finishReason="tool_calls";
    if(body.tool_choice==="none"){summaryCalls++;finishReason="stop";message={content:"Recorded evidence."};}
    else{
      main++;const name=main>count?"finish_turn":"workspace__read";
      const args=main>count?{status:"answered",message:"All reads completed."}:{path:"evidence.txt"};
      message={tool_calls:[{id:"call-"+main,type:"function",function:{name,arguments:JSON.stringify(args)}}]};
    }
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({id:"fixture-"+requests,object:"chat.completion",choices:[{index:0,finish_reason:finishReason,message}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port+"/v1";
  try{
    const samples=[];
    for(const scope of ["full","window","window","full"]){
      requests=requestBytes=summaryCalls=main=0;
      const dir=join(root,"run-"+samples.length);await mkdir(dir,{recursive:true});
      await writeFile(join(dir,"evidence.txt"),"Medium source evidence with a unique line. 中文📚\n".repeat(170)+"MEDIUM-END");
      const child=spawn(process.execPath,["--expose-gc",fileURLToPath(import.meta.url),"worker",dir,url,scope],{stdio:["ignore","pipe","pipe"]});
      let stdout="",stderr="";child.stdout.on("data",b=>stdout+=b);child.stderr.on("data",b=>stderr+=b);
      const [code]=await once(child,"close");assert.equal(code,0,stderr+"\n"+stdout);
      assert.equal(main,count+1);assert.equal(summaryCalls,0);
      samples.push({...JSON.parse(stdout.trim()),requests,summaryCalls,requestBytes});
    }
    // Absolute paths are included in receipt content. Compare the two modes
    // within each run against its own source and exact original logged bytes.
    assert.ok(samples[1].liveResultBytes<samples[0].liveResultBytes/2);
    assert.ok(samples[2].liveResultBytes<samples[3].liveResultBytes/2);
    console.log(JSON.stringify(samples,null,2));
  }finally{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});
  }
}
