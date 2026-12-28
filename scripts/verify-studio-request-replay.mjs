import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import {mkdir,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";

const [consumer,installed]=process.argv.slice(2);
const root=resolve(consumer,"replay-workspace");
const {startStudioServer}=await import(pathToFileURL(join(installed,"inkos-studio","dist","api","server.js")).href);
let calls=0;
const upstream=createServer(async(req,res)=>{
  for await(const _ of req) { /* Read the real model request. */ }
  calls++;
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[{
    id:"finish-"+calls,type:"function",function:{name:"finish_turn",arguments:JSON.stringify({
      status:"answered",message:"Answer survives a lost reply.",
    })},
  }]}}]}));
});
const close=async server=>{
  server.closeAllConnections();
  await new Promise((done,reject)=>server.close(error=>error?reject(error):done()));
};
const post=body=>({method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
const read=async response=>({status:response.status,body:await response.json()});
const opts={staticDir:join(installed,"inkos-studio","dist")};
let studio;
try{
  upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  await mkdir(join(root,".inkos"),{recursive:true});
  await writeFile(join(root,"inkos.json"),JSON.stringify({name:"fixture",version:"0.1.0",language:"en",llm:{
    defaultModel:"fixture",services:[{service:"custom",name:"receipt",baseUrl:`http://127.0.0.1:${upstream.address().port}/v1`,apiFormat:"chat",stream:false,models:["fixture"]}],
  }}));
  await writeFile(join(root,".inkos","secrets.json"),JSON.stringify({services:{"custom:receipt":{apiKey:"fixture"}}}));
  studio=await startStudioServer(root,0,opts);
  const api=path=>"http://127.0.0.1:"+studio.address().port+"/api/v1"+path;
  const created=await read(await fetch(api("/sessions"),post({sessionKind:"chat"})));
  assert.ok([200,201].includes(created.status),JSON.stringify(created.body));
  const sessionId=created.body.session.sessionId;
  const request={sessionId,clientRequestId:"receipt-lost-at-http",instruction:"Return the fixture answer.",model:"fixture",service:"custom:receipt"};
  const first=await read(await fetch(api("/agent"),post(request)));
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.response,"Answer survives a lost reply.");
  await close(studio);studio=undefined;
  studio=await startStudioServer(root,0,opts);
  const replay=await read(await fetch(api("/agent"),post(request)));
  assert.equal(replay.status,409,JSON.stringify(replay.body));
  assert.equal(replay.body.error.code,"CHAT_REQUEST_REPLAYED");
  const restored=await read(await fetch(api("/sessions/"+encodeURIComponent(sessionId))));
  assert.equal(restored.body.chatRequest.status,"completed");
  assert.equal(restored.body.session.messages.filter(m=>m.content==="Answer survives a lost reply.").length,1);
  assert.equal(calls,1);
  console.log("Installed Studio did not rerun an accepted chat after response loss and server recreation");
}finally{
  if(studio)await close(studio);
  if(upstream.listening)await close(upstream);
}
