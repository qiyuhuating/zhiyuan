import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:http";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {performance} from "node:perf_hooks";

assert.notEqual(process.platform,"win32","This optional smoke requires POSIX SIGKILL semantics");
const [studioDist,coreDist]=process.argv.slice(2);
const rounds=Number(process.env.ZHIYUAN_PROCESS_RECOVERY_ROUNDS??20);
assert.ok(Number.isSafeInteger(rounds)&&rounds>0&&rounds<=80);
for(const key of ["INKOS_LLM_PROXY_URL","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"])delete process.env[key];
process.env.NO_PROXY=process.env.no_proxy="127.0.0.1";
const {readTranscriptEvents}=await import(pathToFileURL(resolve(coreDist,"interaction/session-transcript.js")).href);
const root=await mkdtemp(join(tmpdir(),"studio-process-recovery-"));
const entry=join(root,"studio-child.mjs");
let modelCalls=0;
const model=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks));
  const summary=body.tool_choice==="none";
  const message=summary?{content:"Completed informational fixture requests."}:{role:"assistant",tool_calls:[{
    id:"finish-"+(++modelCalls),type:"function",function:{name:"finish_turn",arguments:JSON.stringify({status:"answered",message:"Result "+modelCalls})},
  }]};
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify({choices:[{finish_reason:summary?"stop":"tool_calls",message}]}));
});
let child,port=0;
async function start(){
  child=fork(entry,[root],{execPath:process.execPath,stdio:["ignore","ignore","inherit","ipc"]});
  const [message]=await once(child,"message",{signal:AbortSignal.timeout(20000)});
  port=message.port;
}
async function kill(){
  const processToStop=child;
  child=undefined;
  if(!processToStop||processToStop.exitCode!==null||processToStop.signalCode!==null)return;
  const exited=once(processToStop,"exit");
  processToStop.kill("SIGKILL");
  const [,signal]=await exited;
  assert.equal(signal,"SIGKILL");
}
const url=path=>`http://127.0.0.1:${port}/api/v1${path}`;
const post=body=>({method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
try{
  await writeFile(entry,`
import {startStudioServer} from ${JSON.stringify(pathToFileURL(resolve(studioDist,"api/server.js")).href)};
const server=await startStudioServer(process.argv[2],0);
process.send({port:server.address().port});
`);
  model.listen(0,"127.0.0.1");await once(model,"listening");
  await mkdir(join(root,".inkos"),{recursive:true});
  await writeFile(join(root,"inkos.json"),JSON.stringify({name:"fixture",version:"0.1.0",language:"en",llm:{
    defaultModel:"fixture",services:[{service:"custom",name:"probe",apiFormat:"chat",stream:false,models:["fixture"],
      baseUrl:`http://127.0.0.1:${model.address().port}/v1`}],
  }}));
  await writeFile(join(root,".inkos","secrets.json"),JSON.stringify({services:{"custom:probe":{apiKey:"fixture"}}}));
  await start();
  const {session}=await (await fetch(url("/sessions"),post({sessionKind:"chat"}))).json();
  const started=performance.now();
  for(let n=1;n<=rounds;n++){
    const submission={sessionId:session.sessionId,clientRequestId:"lost-reply-"+n,instruction:"Give result "+n,model:"fixture",service:"custom:probe"};
    const response=await fetch(url("/agent"),post(submission));
    if(response.status!==200)assert.fail(await response.text());
    await response.body?.cancel(); // The response was deliberately not consumed.
    await kill();
    await start();
    const duplicate=await fetch(url("/agent"),post(submission));
    assert.equal(duplicate.status,409);
    const body=await duplicate.json();
    assert.equal(body.error.code,"CHAT_REQUEST_REPLAYED");
    assert.equal(body.chatRequest.status,"completed");
    const reopened=await (await fetch(url("/sessions/"+session.sessionId))).json();
    assert.equal(reopened.session.messages.filter(m=>m.role==="assistant").at(-1).content,"Result "+n);
    assert.equal(modelCalls,n);
  }
  const events=await readTranscriptEvents(root,session.sessionId);
  assert.equal(events.filter(e=>e.type==="request_started").length,rounds);
  assert.equal(events.filter(e=>e.type==="request_committed").length,rounds);
  assert.equal(events.some(e=>e.type==="request_failed"),false);
  console.log(JSON.stringify({rounds,processRestarts:rounds,modelCalls,exactReplaySuppressed:rounds,
    elapsedMs:performance.now()-started},null,2));
}finally{
  await kill();
  model.closeAllConnections();
  if(model.listening)await new Promise((done,reject)=>model.close(error=>error?reject(error):done()));
  await rm(root,{recursive:true,force:true});
}
