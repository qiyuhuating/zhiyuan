import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {performance} from "node:perf_hooks";
import {createHash} from "node:crypto";

const [studioDist,coreDist,countArg="64"]=process.argv.slice(2);
// This benchmark only talks to its own synthetic loopback provider.
for(const key of ["INKOS_LLM_PROXY_URL","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"])
  delete process.env[key];
process.env.NO_PROXY=process.env.no_proxy="127.0.0.1";
const count=Number(countArg);
assert.ok(Number.isSafeInteger(count)&&count>=0&&count<=512);
const {createStudioServer}=await import(pathToFileURL(resolve(studioDist,"api/server.js")).href);
const {evictAgentCache}=await import(pathToFileURL(resolve(coreDist,"agent/agent-session.js")).href);
const root=await mkdtemp(join(tmpdir(),"studio-long-history-"));
const id="1000-fixtur";
let calls=0,providerBytes=0;
const upstream=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  providerBytes+=Buffer.concat(chunks).byteLength;
  calls++;
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[{
    id:"finish-fixture",type:"function",function:{name:"finish_turn",arguments:JSON.stringify({status:"answered",message:"Answer preserved."})},
  }]}}]}));
});
try{
  upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  const base=`http://127.0.0.1:${upstream.address().port}/v1`;
  await mkdir(join(root,".inkos","sessions"),{recursive:true});
  await writeFile(join(root,"inkos.json"),JSON.stringify({name:"fixture",version:"0.1.0",language:"en",llm:{
    defaultModel:"fixture",services:[{service:"custom",name:"fixture",baseUrl:base,apiFormat:"chat",stream:false,models:["fixture"]}],
  }}));
  await writeFile(join(root,".inkos","secrets.json"),JSON.stringify({services:{"custom:fixture":{apiKey:"fixture"}}}));
  const transcript=join(root,".inkos","sessions",id+".jsonl");
  const history=["〔retained history only〕", "Not in the model prompt.", "完整证据😀"].join(" ").repeat(1050);
  let seq=1;
  const next=(type,fields)=>JSON.stringify({version:1,sessionId:id,seq:seq++,timestamp:123,type,...fields})+"\n";
  const header=next("session_created",{bookId:null,workId:null,profileId:"workspace-default",sessionKind:"chat",title:"Fixture",createdAt:123,updatedAt:123});
  await writeFile(transcript,header);
  // Failed model-only data contributes to disk parsing, but not to the new
  // model's token budget; the pair measures the same one-call user request.
  let bytes=Buffer.byteLength(header);
  const {appendFile}=await import("node:fs/promises");
  for(let i=0;i<count;i++){
    const requestId="old-"+i;
    const chunk=next("request_started",{requestId,sessionKind:"chat",input:"prior"})+
      next("message",{requestId,role:"assistant",uuid:"old-msg-"+i,parentUuid:null,visibility:"model",
        message:{role:"assistant",content:[{type:"text",text:history}],provider:"openai",api:"openai-completions",model:"fixture",timestamp:123}})+
      next("request_failed",{requestId,error:"earlier request was interrupted"});
    bytes+=Buffer.byteLength(chunk);
    await appendFile(transcript,chunk);
  }
  const app=createStudioServer({} ,root);
  const request={sessionId:id,clientRequestId:"fixture-live",instruction:"Give the fixture answer.",model:"fixture",service:"custom:fixture"};
  const started=performance.now();
  const response=await app.request("/api/v1/agent",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(request)});
  const result=await response.json();
  const elapsedMs=performance.now()-started;
  const peakRssMiB=process.resourceUsage().maxRSS/1024;
  assert.equal(response.status,200,JSON.stringify(result));
  assert.equal(result.response,"Answer preserved.");
  assert.equal(result.completionStatus,"answered");
  assert.equal(result.session.sessionId,id);
  const detail=await (await app.request("/api/v1/sessions/"+id)).json();
  assert.equal(detail.session.title,"Fixture");
  assert.equal(calls,1);
  const digest=createHash("sha256").update(JSON.stringify([result.response,result.completionStatus,detail.session.title])).digest("hex");
  console.log(JSON.stringify({count,bytes,elapsedMs,peakRssMiB,calls,providerBytes,digest}));
}finally{
  evictAgentCache(id);
  upstream.closeAllConnections();
  if(upstream.listening)await new Promise((done,reject)=>upstream.close(err=>err?reject(err):done()));
  await rm(root,{recursive:true,force:true});
}
