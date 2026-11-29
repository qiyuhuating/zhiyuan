import {createServer} from "node:http";
import {once} from "node:events";
import {mkdir,mkdtemp,readFile,writeFile,rm,readdir} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {performance,monitorEventLoopDelay} from "node:perf_hooks";
import assert from "node:assert/strict";
import {PipelineRunner} from "../packages/core/dist/pipeline/runner.js";
import {StateManager} from "../packages/core/dist/state/manager.js";
import {createInitialRuntimeState,loadRuntimeStateSnapshot,loadRuntimeStateSnapshotAtChapter} from "../packages/core/dist/state/runtime-state-store.js";
import {createLLMClient} from "../packages/core/dist/llm/provider.js";
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from "../packages/core/dist/harness/work-store.js";
import {syncWorkSourceArtifacts} from "../packages/core/dist/harness/source-sync.js";
import {GoalStore} from "../packages/core/dist/harness/goal-store.js";
import {createGoalSemanticVerifier,proposeGoalReplan} from "../packages/core/dist/harness/goal-model.js";
import {GoalRuntime} from "../packages/core/dist/harness/goal-runtime.js";
import {CreativeHarnessRuntime} from "../packages/core/dist/harness/runtime.js";
import {CreativeEpisodeStore} from "../packages/core/dist/harness/episode-store.js";
import {createBuiltInWorkProfileRegistry} from "../packages/core/dist/harness/builtin-profiles.js";
import {buildProductionCapabilityRegistry} from "../packages/core/dist/harness/production-registry.js";
import {verifyArtifactRevision} from "../packages/core/dist/harness/artifact-reader.js";
import {StoryCausalGraph} from "../packages/core/dist/state/causal-graph.js";
import {StoryFactGraph} from "../packages/core/dist/state/story-identity.js";
import {closeStorySearchWorker} from "../packages/core/dist/retrieval/story-search.js";
const corpus=JSON.parse(await readFile(new URL("./model-replay-corpus.json",import.meta.url),"utf8"));
const root=await mkdtemp(join(tmpdir(),"zhiyuan-model-replay-"));
const id="sluice",sessionId="replay-session",state=new StateManager(root);
let chapter=0,goals,episodes,verdictMode="pass";
const calls=[],draftTimings=[],results=[];
const loop=monitorEventLoopDelay({resolution:1});
const server=createServer(async(req,res)=>{
 try{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const request=JSON.parse(Buffer.concat(chunks).toString("utf8")),tool=request.tools?.[0]?.function?.name;
  const prompt=JSON.stringify(request.messages);
  if(tool==="submit_chapter_memo")chapter++;
  const row=corpus[chapter-1];
  if(!row)throw Error("Unexpected chapter "+chapter+" for "+tool);
  let output;
  switch(tool){
   case "submit_chapter_memo":output={goal:row.goal,body:row.goal+" Preserve all previously established identities, injuries and possessions.",threadRefs:[]};break;
   case "submit_chapter_draft":output={title:row.title,content:row.content};break;
   case "submit_runtime_state_delta":output={postSettlement:row.summary,entityOps:row.entities,eventOps:row.events,factOps:{upsert:row.facts,expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],chapterSummary:{title:row.title,characters:"Mara; Ivo",events:row.summary,stateChanges:row.summary,hookActivity:"",mood:"restrained",chapterType:"action"}};break;
   case "submit_state_validation":output={reconciliationRequired:false,reportMarkdown:""};break;
   case "submit_literary_review":output={decision:"pass",repairScope:"local",summary:"Fixture only: the authored passage is present.",observations:[{code:"replay-evidence",summary:"Fixture evidence, not an independent literary judgment.",assessment:"observation",category:"quality",sourceRefs:[{sourceId:"chapter-"+chapter,startLine:1,endLine:1}]}]};break;
   case "submit_chapter_review":output={summary:"The chapter preserves the established timeline and item custody.",observations:[]};break;
   case "submit_goal_verdict":{
    const task=JSON.parse(request.messages.findLast(m=>m.role==="user").content);
    const source=task.sources.find(s=>s.path?.endsWith(".md")&&s.path.includes("/chapters/")&&s.text.includes(row.events[0].evidence))??task.sources.find(s=>s.sourceId==="action-output");
    if(!source)throw Error("Missing verifier source");
    const quote=source.text.includes("Preserve evidence, identity, item custody and injuries across chapters.")?"Preserve evidence, identity, item custody and injuries across chapters.":row.events[0].evidence;
    if(!quote||!source.text.includes(quote))throw Error("Missing replay quote");
    output={verdict:verdictMode,rationale:verdictMode==="pass"?"The cited registered text supports this narrow acceptance criterion.":"The reviewer rejects acceptance for this attempt.",evidence:[{sourceId:source.sourceId,quote}]};break;
   }
   case "submit_goal_replan":{
    const task=JSON.parse(request.messages.findLast(m=>m.role==="user").content);
    const current=task.inventory.find(a=>a.path==="source/story/book_rules.md");
    if(!current)throw Error("Missing current rules");
    output={reason:"The pinned rules revision is stale. Use the current registered revision without changing the action or acceptance scope.",revisions:[{id:task.pending[0].id,parameters:{artifactId:current.artifactId,revisionId:current.revisionId},inputs:[{workId:current.workId,artifactId:current.artifactId,revisionId:current.revisionId}],dependsOn:[]}]};break;
   }
   default:throw Error("Unimplemented model replay tool "+tool+" schema="+JSON.stringify(request.tools?.[0]?.function?.parameters));
  }
  calls.push({chapter,tool,promptBytes:Buffer.byteLength(prompt),responseBytes:Buffer.byteLength(JSON.stringify(output)),previousEventVisible:chapter>1&&prompt.includes(corpus[chapter-2].events[0].id)});
  res.writeHead(200,{"Content-Type":"application/json"});
  res.end(JSON.stringify({id:"replay-"+calls.length,object:"chat.completion",model:"gpt-6.2-transcript-replay",choices:[{index:0,finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[{id:"call-"+calls.length,type:"function",function:{name:tool,arguments:JSON.stringify(output)}}]}}]}));
 }catch(error){console.error(String(error));res.writeHead(400,{"Content-Type":"application/json"});res.end(JSON.stringify({error:{message:String(error)}}));}
});
server.listen(0,"127.0.0.1");await once(server,"listening");
try{
 const now=new Date().toISOString();
 await saveWorkManifest(root,createWorkManifest({id,title:"The Western Sluice",profileId:"longform-novel",language:"en"}));
 const bookDir=state.bookDir(id);
 await state.saveBookConfig(id,{id,title:"The Western Sluice",genre:"general",platform:"other",status:"active",targetChapters:corpus.length,chapterWordCount:160,language:"en",createdAt:now,updatedAt:now});
 await mkdir(join(bookDir,"story/outline"),{recursive:true});
 for(const [name,content] of Object.entries({"outline/story_frame.md":"A flooded town. Mara receives Ivo's brass key, waits for evacuation, opens the sluice, injures her left hand, returns the key, and is vindicated.","outline/volume_map.md":"# Volume 1\n"+corpus.map((row,i)=>(i+1)+". "+row.goal).join("\n"),"book_rules.md":"# Rules\nPreserve evidence, identity, item custody and injuries across chapters.","book_rules.json":JSON.stringify({version:"2",prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]})}))await writeFile(join(bookDir,"story",name),content);
 await createInitialRuntimeState({bookDir,language:"en"});await state.saveChapterIndex(id,[]);await state.snapshotState(id,0);
 await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true});
 const work=await loadWorkManifest(root,id);
 const rules=work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path==="source/story/book_rules.md"));
 assert.ok(rules?.currentRevisionId,"registered rules");
 const client=createLLMClient({service:"custom",provider:"openai",configSource:"studio",model:"gpt-6.2-transcript-replay",apiKey:"local-replay-only",baseUrl:"http://127.0.0.1:"+server.address().port+"/v1",apiFormat:"chat",stream:false,thinkingBudget:0,temperature:0});
 const verify=createGoalSemanticVerifier(root,client,client._piModel.id);
 const pipeline=new PipelineRunner({projectRoot:root,client,model:client._piModel.id});
 const registry=buildProductionCapabilityRegistry({pipeline,projectRoot:root,sessionId,profileId:"longform-novel",work,language:"en",playWorldExists:false,sameSessionProposal:false,allowSystemFileRead:false});
 goals=new GoalStore(join(root,".inkos/goals.sqlite"));episodes=new CreativeEpisodeStore(join(root,".inkos/harness.sqlite"));
 const runtime=new GoalRuntime(goals,new CreativeHarnessRuntime(root,registry,createBuiltInWorkProfileRegistry(root),episodes));
 const input={workId:id,artifactId:rules.id,revisionId:rules.currentRevisionId};
 const plan={id:"goal-replay",sessionId,goal:"Write five chapters following the author-approved outline, preserving the evacuation, key custody, identity and injury.",profileId:"longform-novel",workId:id,maxDurationMs:300000,nodes:corpus.map((row,i)=>({id:"chapter-"+(i+1),dependsOn:i?["chapter-"+i]:[],capabilityId:"longform",actionId:"write_chapters",risk:"recoverable-write",parameters:{instruction:row.goal,startChapterNumber:i+1,chapterCount:1},inputs:[input],acceptance:"A registered chapter "+(i+1)+" contains the manuscript for the planned scene. Host checks state and evidence separately.",maxAttempts:1,timeoutMs:60000}))};
 goals.create(plan);assert.equal(goals.claimNext(plan.id),undefined);runtime.approve(plan.id,plan);
 loop.enable();
 for(let i=0;i<corpus.length;i++){
  const t=performance.now();
  const snapshot=await runtime.runNext(plan.id,async({plan,node,result,signal})=>{
   const chapterNo=node.parameters.startChapterNumber;
   const refs=result.artifacts.filter(a=>a.revisionId);
   const current=await loadWorkManifest(root,id);
   const artifact=current.artifacts.find(a=>a.kind==="chapter"&&a.revisions.some(r=>r.id===a.currentRevisionId&&r.path.startsWith("source/chapters/"+String(chapterNo).padStart(4,"0")+"_")));
   assert.ok(artifact?.currentRevisionId,"published chapter");
   await verifyArtifactRevision({projectRoot:root,workId:id,artifactId:artifact.id,revisionId:artifact.currentRevisionId,signal});
   for(const ref of refs)await verifyArtifactRevision({projectRoot:root,...ref,signal});
   const truth=await loadRuntimeStateSnapshot(bookDir);
   assert.equal(truth.manifest.lastAppliedChapter,chapterNo);
   assert.ok(truth.currentState.events.some(e=>e.id===corpus[chapterNo-1].events[0].id));
   return verify({plan,node,result,signal});
  });
  results.push({chapter:i+1,status:snapshot.status,ms:+(performance.now()-t).toFixed(2),task:snapshot.tasks[i].status,evidence:snapshot.tasks[i].evidence});
  console.log(JSON.stringify(results.at(-1)));
  if(snapshot.tasks[i].status!=="committed")throw Error("Paused: "+snapshot.tasks[i].evidence);
 }
 loop.disable();
 const snapshot=await loadRuntimeStateSnapshot(bookDir);
 const graph=new StoryCausalGraph(snapshot.currentState.events,snapshot.currentState.entities,5);
 const facts=new StoryFactGraph(snapshot.currentState);
 assert.deepEqual(graph.issues,[]);
 assert.equal(facts.identities.resolve("Wren",1).length,0);
 assert.equal(facts.identities.resolve("Wren",2)[0].id,"mara");
 for(const [n,owner] of [[1,"mara"],[3,"mara"],[4,"ivo"],[5,"ivo"]])assert.equal(facts.relations("key",n).find(f=>f.predicate==="holder").objectEntityId,owner);
 assert.equal(facts.relations("mara",5).find(f=>f.predicate==="left hand").object,"injured");
 const ancestors=graph.ancestors(["vindication"],5).map(e=>e.id);
 for(const x of ["evacuation","key-return","key-transfer","gate-open"])assert.ok(ancestors.includes(x));
 const historic=await loadRuntimeStateSnapshotAtChapter({bookDir,chapterNumber:2,language:"en"});
 assert.equal(historic.currentState.events.length,2);
 assert.equal(goals.require(plan.id).status,"completed");
 const readPlan={id:"goal-replan",sessionId,goal:"Read the registered book rules.",profileId:"longform-novel",workId:id,maxDurationMs:120000,nodes:[{id:"read",dependsOn:[],capabilityId:"workspace",actionId:"read",risk:"read",parameters:{artifactId:rules.id,revisionId:"stale-revision"},inputs:[{...input,revisionId:"stale-revision"}],acceptance:"The rules require preserving evidence and continuity.",maxAttempts:3,timeoutMs:30000}]};
 goals.create(readPlan);runtime.approve(readPlan.id,readPlan);
 const failed=await runtime.runNext(readPlan.id,verify);
 assert.equal(failed.status,"paused");assert.equal(failed.tasks[0].receipt,null);
 await runtime.recover(readPlan.id,"read",verify);
 const revised=await runtime.replan(readPlan.id,s=>proposeGoalReplan(root,client,client._piModel.id,s));
 assert.equal(revised.status,"draft");assert.equal(goals.claimNext(readPlan.id),undefined);
 assert.throws(()=>runtime.approve(readPlan.id,readPlan));
 runtime.approve(readPlan.id,revised.plan);
 verdictMode="fail";
 const rejected=await runtime.runNext(readPlan.id,verify);
 assert.equal(rejected.status,"paused");assert.ok(rejected.tasks[0].receipt);
 const attempt=rejected.tasks[0].attemptId;
 verdictMode="pass";
 const recovered=await runtime.recover(readPlan.id,"read",verify);
 assert.equal(recovered.status,"completed");assert.equal(recovered.tasks[0].attemptId,attempt);assert.equal(recovered.tasks[0].attempts,2);
 const files=(await readdir(join(bookDir,"chapters"))).filter(f=>f.endsWith(".md"));
 assert.equal(files.length,corpus.length);
 console.log(JSON.stringify({chapters:files.length,modelCalls:calls.length,toolCalls:calls.map(c=>c.tool),events:graph.byId.size,ancestors,identityTemporal:true,custodyTemporal:true,injuryPersistent:true,goal:"completed",replan:"draft then reapproved",semanticRejection:"paused with receipt",semanticRecovery:"same attempt committed",loopP99Ms:+(loop.percentile(99)/1e6).toFixed(3),rssMiB:+(process.memoryUsage().rss/1048576).toFixed(2),promptBytes:calls.reduce((a,b)=>a+b.promptBytes,0),contextEvidenceCalls:calls.filter(c=>c.previousEventVisible).length,transport:"locally replayed GPT-6.2 authored outputs; no live inference latency"}));
}finally{
 loop.disable();goals?.close();episodes?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await closeStorySearchWorker();await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
