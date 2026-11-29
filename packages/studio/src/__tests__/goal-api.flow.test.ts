import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {GoalStore,createInitialWorkManifestWrite,commitAtomicFileSet,loadWorkManifest,saveSecrets,type GoalPlan} from "@actalk/inkos-core";
import {createStudioServer} from "../api/server.js";

it("exercises desktop approval, automatic stale-read replanning, semantic rejection and receipt recovery through Studio HTTP",async()=>{
  const root=await mkdtemp(join(tmpdir(),"studio-goals-"));
  let mode="fail",calls=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const request=JSON.parse(Buffer.concat(chunks).toString("utf8")),tool=request.tools[0].function.name;
    const payload=JSON.parse(request.messages.findLast((m:{role:string})=>m.role==="user").content);
    let answer;
    if(tool==="submit_goal_replan"){
      const r=payload.inventory[0];
      answer={reason:"Refresh the exact registered input revision.",revisions:[{id:"read",parameters:{artifactId:r.artifactId,revisionId:r.revisionId},inputs:[{workId:r.workId,artifactId:r.artifactId,revisionId:r.revisionId}],dependsOn:[]}]};
    }else if(tool==="submit_goal_verdict"){
      answer={verdict:mode,rationale:"Inspect the registered manuscript evidence.",evidence:[{sourceId:"action-output",quote:"The sealed receipt belongs to Ivo."}]};
    }else {res.writeHead(400);res.end("Unexpected tool "+tool);return;}
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{id:"goal-"+ ++calls,type:"function",function:{name:tool,arguments:JSON.stringify(answer)}}]}}]}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    const baseUrl="http://127.0.0.1:"+(server.address() as {port:number}).port+"/v1";
    await writeFile(join(root,"inkos.json"),JSON.stringify({name:"Goal fixture",version:"0.1.0",language:"en",llm:{service:"custom",provider:"openai",configSource:"studio",model:"fixture",services:[{service:"custom",name:"Custom",models:["fixture"],baseUrl,apiFormat:"chat",stream:false}],baseUrl,apiFormat:"chat",stream:false},notify:[]}));
    await saveSecrets(root,{services:{"custom:Custom":{apiKey:"fixture"}}});
    const writes=[{relativePath:"works/script/source/script.md",content:"The sealed receipt belongs to Ivo."}];
    const initial=createInitialWorkManifestWrite({workId:"script",title:"Receipt",profileId:"script",language:"en",writes});
    await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
    const artifact=(await loadWorkManifest(root,"script")).artifacts[0]!;
    const plan:GoalPlan={id:"goal-http",sessionId:"session-http",profileId:"script",workId:"script",goal:"Read the receipt ownership.",maxDurationMs:60000,nodes:[{id:"read",dependsOn:[],capabilityId:"workspace",actionId:"read",risk:"read",parameters:{artifactId:artifact.id,revisionId:"stale-revision"},inputs:[{workId:"script",artifactId:artifact.id,revisionId:"stale-revision"}],acceptance:"Identify the owner of the sealed receipt.",maxAttempts:3,timeoutMs:15000}]};
    const store=new GoalStore(join(root,".inkos/goals.sqlite"));
    try{store.create(plan);}finally{store.close();}
    const app=createStudioServer({} as never,root);
    const request=(path:string,body?:unknown)=>app.request("/api/v1/goals"+path,{method:"POST",headers:{"Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
    expect((await request("/goal-http/run")).status).toBe(409);
    expect((await request("/goal-http/approve",plan)).status).toBe(200);
    const replanned=await request("/goal-http/run");
    expect(replanned.status).toBe(200);
    const draft=await replanned.json();
    expect(draft.status).toBe("draft");
    expect(draft.plan.nodes[0].inputs[0].revisionId).toBe(artifact.currentRevisionId);
    expect((await request("/goal-http/approve",plan)).status).toBe(409);
    expect((await request("/goal-http/approve",draft.plan)).status).toBe(200);
    const rejected=await (await request("/goal-http/run")).json();
    expect(rejected.status).toBe("paused");
    expect(rejected.tasks[0].receipt).toBeTruthy();
    mode="pass";
    const recovery=await request("/goal-http/recover/read");
    expect(recovery.status).toBe(200);
    const final=await recovery.json();
    expect(final.status).toBe("completed");
    expect(final.tasks[0].attemptId).toBe(rejected.tasks[0].attemptId);
    expect(final.tasks[0].attempts).toBe(2);
    expect((await (await app.request("/api/v1/goals?sessionId=session-http")).json()).goals[0].status).toBe("completed");
    expect(calls).toBe(3);
  }finally{
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});
  }
},20000);
