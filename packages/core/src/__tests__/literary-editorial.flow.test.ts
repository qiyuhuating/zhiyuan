import {describe,it,expect,afterEach} from "vitest";
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {once} from "node:events";
import {StateManager} from "../state/manager.js";
import {createWorkManifest,saveWorkManifest,loadWorkManifest} from "../harness/work-store.js";
import {createInitialRuntimeState,loadRuntimeStateSnapshot} from "../state/runtime-state-store.js";
import {PipelineRunner} from "../pipeline/runner.js";
import {createLLMClient} from "../llm/provider.js";
import {syncWorkSourceArtifacts} from "../harness/source-sync.js";
import {renderCreativeContext} from "../utils/creative-context.js";
import {createCharacterSimulationTool} from "../harness/tools/longform-production.js";
import {runEditorialGate} from "../pipeline/editorial-gate.js";
import {requiredWorkSkillIds} from "../skills/activations.js";
import type {Observation} from "../models/observation.js";

const old="Mara completed the transaction. The objective was successfully achieved.";
const improved="Mara left the key on the sill.\n\nThe kettle went on whistling after she shut the door.";
const usage={promptTokens:1,completionTokens:2,totalTokens:3};
const issue:Observation={code:"report-voice",summary:"The narration replaces an observable choice with an abstract success report.",assessment:"issue",category:"quality",evidence:[],sourceRefs:[{sourceId:"chapter-1",quote:old}]};
const positive:Observation={code:"gesture",summary:"The abandoned key and the kettle convey departure without explanation.",assessment:"observation",category:"quality",evidence:[],sourceRefs:[{sourceId:"chapter-1",quote:improved.split("\n")[0]!}]};
const roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})));});

async function fixture(rejectRevision:boolean,planningMode?:"memo"|"discovery",recovery=false){
  const root=await mkdtemp(join(tmpdir(),"zhiyuan-literary-flow-"));roots.push(root);
  const id="novel",state=new StateManager(root),bookDir=state.bookDir(id),now=new Date().toISOString();
  await saveWorkManifest(root,createWorkManifest({id,title:"The Key",profileId:"longform-novel",language:"en",metadata:{fanficMode:"au"}}));
  await state.saveBookConfig(id,{id,title:"The Key",genre:"general",platform:"other",status:"active",targetChapters:2,chapterWordCount:20,language:"en",fanficMode:"au",createdAt:now,updatedAt:now});
  await mkdir(join(bookDir,"story/outline"),{recursive:true});
  for(const [name,body] of Object.entries({"outline/story_frame.md":"Mara and the key.","outline/volume_map.md":"A departure.","book_rules.md":"# Rules\nMara has the key.","book_rules.json":JSON.stringify({version:"2",prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]}),"style_guide.md":"Concrete gestures, unsentimental prose."}))await writeFile(join(bookDir,"story",name),body);
  await createInitialRuntimeState({bookDir,language:"en"});await state.saveChapterIndex(id,[]);await state.snapshotState(id,0);
  await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true});
  let chapter=0, rejectSettlement=recovery, rejectHook=false;
  const calls:Array<{tool:string;messages:Array<{role:string;content:string}>}>=[];
  const server=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const request=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const tool=request.tools[0].function.name,messages=request.messages;
      calls.push({tool,messages});
      const user=messages.findLast((m:{role:string})=>m.role==="user").content;
      let value:unknown;
      switch(tool){
        case "submit_chapter_memo":{
          const conflict=chapter===1&&calls.filter(c=>c.tool==="submit_chapter_memo").length===2;
          value={goal:"Mara leaves.",body:"PLAN_ONLY: departure with a cost; leave scene details to the author.",threadRefs:[],
            ...(conflict?{preexistingKnowledge:[{entityId:"mara",proposition:"The key was sold.",propositionId:"key-sale"}]}:{})};break;
        }
        case "submit_character_candidate":value={action:"Wait beside the door.",motivation:"Mara suspects someone moved the key.",uncertainty:"She does not know who."};break;
        case "submit_blind_reading":{
          const data=JSON.parse(user);
          const first=calls.filter(c=>c.tool==="submit_blind_reading").length===1;
          value={readings:[{kind:"suspense",subject:"Mara",interpretation:"The nature of the transaction is not yet clear.",certainty:"open",evidence:[{sourceId:data.sources[0].sourceId,quote:first?"Invented line.":"“Mara completed the transaction.”"}]}]};break;
        }
        case "submit_disclosure_comparison":{
          const data=JSON.parse(user);
          const first=calls.filter(c=>c.tool==="submit_disclosure_comparison").length===1;
          value={comparisons:data.expectations.map((e:{index:number})=>({expectationIndex:e.index,outcome:e.index===0?"consistent":"inconclusive",readingIndices:e.index===0?[first?99:0]:[],explanation:e.index===0?"The transaction remains an open question.":"No reading addresses this expectation."}))};break;
        }
        case "submit_chapter_draft":chapter++;value={title:"Departure",content:chapter===1?old+"\n\nMara had not heard that the key was sold.\n\nThe blue kettle sang a peculiar note.\n\nAnother Mara waited at the station.":old};break;
        case "submit_literary_review":{
          const data=JSON.parse(user),bad=data.sources[0].numberedLines.includes(old)||rejectRevision;
          value={decision:bad?"revise":"pass",repairScope:"structural",summary:bad?"The prose reads as an operations report.":"The scene uses concrete action and meaningful silence.",observations:bad?[{code:"report-voice",summary:issue.summary,assessment:"issue",category:"quality",sourceRefs:[{sourceId:data.sources[0].sourceId,startLine:1,endLine:1}]}]:[]};break;
        }
        case "submit_chapter_review":value={summary:"The established key and chronology are consistent.",observations:[]};break;
        case "submit_revised_chapter":value={revisedContent:improved};break;
        case "submit_literary_comparison":{
          const data=JSON.parse(user),preferred=data.candidates.A===improved?"A":"B";
          value={preferred,rationale:"Concrete action and silence are more evocative than an abstract transaction report.",evidence:[{candidate:"A",quote:"“"+data.candidates.A.split("\n")[0]+"”"},{candidate:"B",quote:"“"+data.candidates.B.split("\n")[0]+"”"}]};break;
        }
        case "submit_runtime_state_delta":value={...(rejectSettlement?{entityOps:[{id:"mara",kind:"character",name:"Mara (key holder)",evidence:"Mara completed the transaction.",aliases:[]}]}:chapter===1?{
          entityOps:[{id:"mara",kind:"character",name:"Mara",evidence:"Mara completed the transaction.",aliases:[]},{id:"mara-station",kind:"character",name:"Mara",evidence:"Another Mara waited at the station.",aliases:[]}],
          eventOps:[{id:"transaction",description:"Mara completed a transaction",evidence:"Mara completed the transaction.",participants:["mara"],causes:[]}],
          epistemicOps:[{holder:{kind:"character",entityId:"mara"},proposition:"The key was sold.",propositionId:"key-sale",stance:"unaware",evidence:"Mara had not heard that the key was sold."},{holder:{kind:"character",entityId:"mara"},proposition:"The key was moved.",stance:"suspects",evidence:"Mara completed the transaction."},{holder:{kind:"reader"},proposition:"Mara completed the transaction.",stance:"knows",evidence:"Mara completed the transaction.",acquisition:{mode:"disclosed",eventId:"transaction"}}]
        }:{}),postSettlement:"Mara leaves the key and departs.",factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:rejectHook?[{type:"mystery",expectedPayoff:"later",notes:"A promise",dependsOn:["unregistered"]}]:[],chapterSummary:{title:"Departure",characters:"Mara",events:"Mara leaves",stateChanges:"Key on sill",hookActivity:"",mood:"restrained",chapterType:"action",literaryMemory:[{note:"Mara hears the kettle as a companion in an empty house.",quote:"The blue kettle sang a peculiar note."},{note:"Unsupported invention.",quote:"She found a red dragon."}]}};break;
        case "submit_state_validation":value={reconciliationRequired:false,reportMarkdown:""};break;
        default:throw Error("Unexpected model tool "+tool);
      }
      res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{id:"call-"+calls.length,type:"function",function:{name:tool,arguments:JSON.stringify(value)}}]}}]}));
    }catch(error){res.writeHead(400,{"Content-Type":"application/json"});res.end(JSON.stringify({error:{message:String(error)}}));}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const client=createLLMClient({service:"custom",provider:"openai",configSource:"studio",model:"editor-fixture",apiKey:"local-fixture",baseUrl:"http://127.0.0.1:"+(server.address() as {port:number}).port+"/v1",apiFormat:"chat",stream:false,temperature:0,thinkingBudget:0});
  const pipeline=new PipelineRunner({projectRoot:root,client,model:"editor-fixture"});
  try{
    await expect(pipeline.reviewChapters(id,1,2)).rejects.toMatchObject({code:"MANUSCRIPT_RANGE_INCOMPLETE"});
    expect(calls).toHaveLength(0);
    if(recovery){
      const opts={startChapterNumber:1,externalContext:"Write two compelling chapters.",planningMode};
      await expect(pipeline.writeChapters(id,2,opts)).rejects.toMatchObject({code:"CHAPTER_DRAFT_SETTLEMENT_PENDING"});
      const draftPath=join(bookDir,"drafts","chapter-0001.md");
      const pending=await readFile(draftPath,"utf8");
      expect(pending).toContain(old);
      expect(await state.loadChapterIndex(id)).toEqual([]);
      expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(0);
      expect((await loadWorkManifest(root,id)).artifacts.some(a=>a.kind==="pending-draft"&&a.currentRevisionId)).toBe(true);
      expect(calls.filter(c=>c.tool==="submit_chapter_draft")).toHaveLength(1);
      expect(calls.filter(c=>c.tool==="submit_runtime_state_delta").length).toBeGreaterThan(1);
      const beforeConflict=calls.length;
      await expect(pipeline.writeChapters(id,1,{...opts,externalContext:"A different instruction."})).rejects.toMatchObject({code:"PENDING_DRAFT_CONFLICT"});
      expect(calls).toHaveLength(beforeConflict);
      expect(await readFile(draftPath,"utf8")).toBe(pending);
      rejectSettlement=false;rejectHook=true;
      const before=calls.length;
      const resumed=new PipelineRunner({projectRoot:root,client,model:"editor-fixture"});
      await expect(resumed.writeChapters(id,1,opts)).rejects.toMatchObject({code:"CHAPTER_DRAFT_SETTLEMENT_PENDING"});
      expect(calls.slice(before).every(c=>c.tool==="submit_runtime_state_delta")).toBe(true);
      expect(await readFile(draftPath,"utf8")).toBe(pending);
      rejectHook=false;
      await resumed.writeChapters(id,2,opts);
      expect(calls.filter(c=>c.tool==="submit_chapter_draft")).toHaveLength(2);
      const committed=(await readdir(join(bookDir,"chapters"))).filter(name=>name.endsWith(".md")).sort();
      expect(committed).toHaveLength(2);
      expect(await readFile(join(bookDir,"chapters",committed[0]!),"utf8")).toBe(pending);
      await expect(readFile(draftPath,"utf8")).rejects.toMatchObject({code:"ENOENT"});
      expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(2);
      expect((await loadWorkManifest(root,id)).artifacts.filter(a=>a.kind==="pending-draft"&&a.currentRevisionId)).toHaveLength(0);
      return calls.map(c=>c.tool);
    }
    await writeFile(join(bookDir,"story","brief.md"),"Write two compelling chapters.");
    await pipeline.writeChapters(id,2,{startChapterNumber:1,externalContext:"Write two compelling chapters.",planningMode});
    const draftCalls=calls.map(c=>c.tool);
    expect(draftCalls.filter(name=>name==="submit_chapter_draft")).toHaveLength(2);
    expect(draftCalls.filter(name=>name==="submit_chapter_memo")).toHaveLength(planningMode==="discovery"?0:3);
    if(planningMode==="discovery"){
      const savedPlan=JSON.parse(await readFile(join(bookDir,"story/runtime/chapter-0002.plan.json"),"utf8"));
      expect(savedPlan.memo.mode).toBe("discovery");
      expect(savedPlan.memo.goal).toBe("Write two compelling chapters.");
      expect(savedPlan.plannerInputs).toEqual([]);
    }
    expect(draftCalls.filter(name=>name==="submit_runtime_state_delta")).toHaveLength(2);
    expect(draftCalls.some(name=>/literary|chapter_review|revised_chapter|style_repairs/.test(name))).toBe(false);
    const secondWriter=calls.filter(c=>c.tool==="submit_chapter_draft")[1]!;
    const creativeMessages=secondWriter.messages.map(m=>m.content).join("\n");
    expect(creativeMessages).not.toContain("Describe the long-horizon vision");
    expect(creativeMessages).not.toContain("Describe what the next 1-3 chapters");
    expect(creativeMessages.match(/Concrete gestures, unsentimental prose\./g)).toHaveLength(1);
    const creativeRequest=secondWriter.messages.filter(m=>m.role==="user").map(m=>m.content).join("\n");
    expect(creativeRequest.match(/Write two compelling chapters\./g)).toHaveLength(1);
    const secondSettler=calls.filter(c=>c.tool==="submit_runtime_state_delta")[1]!;
    const priorVoice="The blue kettle sang a peculiar note.";
    expect(secondWriter.messages.some(m=>m.role==="user"&&m.content.includes("Original manuscript passages")&&m.content.includes(priorVoice))).toBe(true);
    expect(secondWriter.messages.some(m=>m.role==="user"&&m.content.includes("Provisional outline possibilities"))).toBe(true);
    expect(secondSettler.messages.some(m=>m.content.includes(priorVoice))).toBe(false);
    expect(secondWriter.messages.some(m=>m.content.includes("Human moments and echoes")&&m.content.includes("a companion in an empty house"))).toBe(true);
    expect(JSON.stringify(secondWriter.messages)).not.toContain("Unsupported invention.");
    expect(JSON.stringify(secondSettler.messages)).not.toContain("a companion in an empty house");
    const savedMemory=(await loadRuntimeStateSnapshot(bookDir)).chapterSummaries.rows;
    expect(savedMemory[0]?.literaryMemory).toEqual([{note:"Mara hears the kettle as a companion in an empty house.",quote:priorVoice}]);
    expect(savedMemory[1]?.literaryMemory).toBeUndefined();
    expect((await loadRuntimeStateSnapshot(bookDir)).currentState.epistemic?.map(record=>record.stance)).toEqual(["unaware","suspects","knows"]);
    expect(creativeRequest).toContain("Epistemic record (not a world fact): Mara [mara] / suspects / The key was moved.");
    expect(creativeRequest).toContain("Mara [mara-station]");
    expect(creativeRequest).toContain("Epistemic record (not a world fact): Reader / knows / Mara completed the transaction.");
    expect((await loadRuntimeStateSnapshot(bookDir)).currentState.epistemic?.find(record=>record.holder.kind==="reader")?.acquisition).toEqual({mode:"disclosed",eventId:"transaction"});
    expect((await state.loadChapterIndex(id)).map(c=>c.editorialStatus)).toEqual(["draft","draft"]);
    const files=(await readdir(join(bookDir,"chapters"))).filter(name=>name.endsWith(".md")).sort();
    expect(files).toHaveLength(2);
    const before=await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")));
    expect(before.every(text=>text.includes(old))).toBe(true);
    expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(2);
    if(planningMode==="discovery"){
      const snapshot=await loadRuntimeStateSnapshot(bookDir),manifest=await loadWorkManifest(root,id);
      const start=calls.length;
      const simulation=createCharacterSimulationTool(pipeline,id);
      await expect(simulation.execute("unknown",{entityId:"absent",perceivedSituation:"A door."},undefined as never,undefined)).rejects.toMatchObject({code:"CHARACTER_SIMULATION_UNKNOWN"});
      expect(calls).toHaveLength(start);
      const result=await simulation.execute("local",{entityId:"mara",perceivedSituation:"A closed door.",privateContext:"She wants to leave without an argument."},undefined as never,undefined);
      expect(result.details).toMatchObject({kind:"character_simulation",entityId:"mara",candidate:{action:"Wait beside the door."}});
      expect(calls.slice(start).map(c=>c.tool)).toEqual(["submit_character_candidate"]);
      const request=JSON.stringify(calls[start]!.messages);
      expect(request).toContain("The key was moved.");
      expect(request).toContain("A closed door.");
      for(const secret of ["The key was sold.","Mara completed the transaction.","PLAN_ONLY","Concrete gestures, unsentimental prose.","Write two compelling chapters.","a companion in an empty house"])expect(request).not.toContain(secret);
      expect(await loadRuntimeStateSnapshot(bookDir)).toEqual(snapshot);
      expect(await loadWorkManifest(root,id)).toEqual(manifest);
    }
    const beforeBlind=await state.loadChapterIndex(id);
    const blindStart=calls.length;
    const expectations=[{subject:"Transaction",intention:"SECRET_DISCLOSURE_INTENT: keep its exact purpose unresolved.",exposure:"withheld" as const},{subject:"Unknown person",intention:"Another secret beyond the supplied text.",exposure:"explicit" as const}];
    const blind=await pipeline.blindReadChapters(id,1,2,expectations);
    expect(blind.disclosureComparison?.comparisons.map(c=>c.outcome)).toEqual(["consistent","inconclusive"]);
    expect(blind.readings[0]?.evidence[0]?.quote).toBe("Mara completed the transaction.");
    expect(blind.sourceRevisions).toHaveLength(2);
    const blindCalls=calls.slice(blindStart);
    expect(blindCalls.map(c=>c.tool)).toEqual(["submit_blind_reading","submit_blind_reading","submit_disclosure_comparison","submit_disclosure_comparison"]);
    expect(blindCalls.filter(c=>c.tool==="submit_blind_reading").every(c=>!JSON.stringify(c.messages).includes("SECRET_DISCLOSURE_INTENT"))).toBe(true);
    expect(JSON.stringify(blindCalls[2]?.messages)).toContain("SECRET_DISCLOSURE_INTENT");
    const prompt=JSON.stringify(blindCalls[0]?.messages);
    for(const secret of ["PLAN_ONLY","Concrete gestures, unsentimental prose.","Write two compelling chapters.","a companion in an empty house","Epistemic record"])expect(prompt).not.toContain(secret);
    expect(await state.loadChapterIndex(id)).toEqual(beforeBlind);
    expect(await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")))).toEqual(before);
    if(planningMode!=="discovery"){
      const secondMemo=calls.filter(c=>c.tool==="submit_chapter_memo")[2]!;
      expect(JSON.stringify(secondMemo.messages)).toContain("Declared pre-chapter knowledge conflicts");
      const secondWriter=calls.filter(c=>c.tool==="submit_chapter_draft")[1]!;
      expect(calls.indexOf(secondWriter)).toBeGreaterThan(calls.indexOf(secondMemo));
    }
    const bindingRule = "Mara must never reveal the safe combination.";
    await writeFile(join(bookDir, "story", "book_rules.md"), bindingRule);
    const reviewStart = calls.length;
    const range=await pipeline.reviewChapters(id,1,2);
    const continuityReviews = calls.slice(reviewStart).filter(call => call.tool === "submit_chapter_review");
    expect(continuityReviews).toHaveLength(2);
    for (const review of continuityReviews) expect(JSON.stringify(review.messages)).toContain(bindingRule);
    expect(range.editorialStatus).toBe("needs_revision");
    expect((await state.loadChapterIndex(id)).map(c=>c.editorialStatus)).toEqual(["needs_revision","needs_revision"]);
    expect(await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")))).toEqual(before);
    const literary=calls.find(c=>c.tool==="submit_literary_review")!;
    const rangeInput=JSON.parse(literary.messages.filter(m=>m.role==="user").at(-1)!.content);
    expect(rangeInput.brief.authorDirection).toContain(bindingRule);
    expect(rangeInput.sources.map((x:{sourceId:string})=>x.sourceId)).toEqual(["chapter-1","chapter-2"]);
    const writer=calls.find(c=>c.tool==="submit_chapter_draft")!;
    const settler=calls.find(c=>c.tool==="submit_runtime_state_delta")!;
    const sys=(c:typeof writer)=>c.messages.filter(m=>m.role==="system").map(m=>m.content).join("\\n");
    expect(sys(writer)).toContain("inkos-fanfic-writing");
    expect(sys(writer)).toContain("scene-dialogue-and-length-budget.md");
    expect(writer.messages.some(m=>m.role==="user"&&m.content.includes(planningMode==="discovery"?"Open creative writing":"Optional creative memo (not a required plot)"))).toBe(true);
    expect(sys(writer)).not.toContain("#### Reference: references/state-projection.md");
    expect(sys(literary)).toContain("inkos-story-review");
    expect(sys(literary)).toContain("inkos-story-deslop");
    expect(sys(literary)).not.toContain("### inkos-long-writing");
    expect(JSON.stringify(literary.messages)).not.toContain("PLAN_ONLY");
    expect(sys(settler)).toContain("#### Reference: references/state-projection.md");
    expect(sys(settler)).not.toContain("#### Reference: references/scene-dialogue-and-length-budget.md");
    await expect(pipeline.reviseDraft(id,1,"rework",undefined,{editorial:true})).rejects.toMatchObject({code:"EDITORIAL_UPSTREAM_REPLAY_REQUIRED"});
    const revisionStart=calls.length;
    if(rejectRevision){
      await expect(pipeline.reviseDraft(id,2,"rework",undefined,{editorial:true})).rejects.toMatchObject({code:"CHAPTER_EDITORIAL_REVIEW_REQUIRED"});
      expect(await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")))).toEqual(before);
      expect(calls.slice(revisionStart).some(c=>c.tool==="submit_runtime_state_delta")).toBe(false);
    }else{
      const result=await pipeline.reviseDraft(id,2,"rework",undefined,{editorial:true});
      expect(result.changed).toBe(true);
      expect(await readFile(join(bookDir,"chapters",files[1]!),"utf8")).toContain(improved);
      expect(await readFile(join(bookDir,"chapters",files[0]!),"utf8")).toEqual(before[0]);
      const revisionCalls=calls.slice(revisionStart);
      expect(revisionCalls.some(c=>c.tool==="submit_literary_comparison")).toBe(true);
      const acceptedSettler=revisionCalls.find(c=>c.tool==="submit_runtime_state_delta")!;
      expect(acceptedSettler.messages.some(m=>m.content.includes(improved))).toBe(true);
      expect((await state.loadChapterIndex(id))[1]!.editorialStatus).toBe("passed");
    }
    expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(2);
    expect((await loadWorkManifest(root,id)).artifacts.filter(a=>a.kind==="chapter"&&a.currentRevisionId)).toHaveLength(2);
    return calls.map(c=>c.tool);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}
describe("editorial production gate",()=>{
  it("drafts the whole range before reviewing it, then explicitly repairs and blind-compares",async()=>{await fixture(false)},30000);
  it("drafts in discovery mode without a planner or inline editor and preserves the draft when a later editorial candidate fails",async()=>{await fixture(true,"discovery")},30000);
  it("retains and resumes exact drafts after entity and hook settlement failures across runner instances",async()=>{await fixture(false,"discovery",true)},30000);
  it("passes a clean manuscript without generating a revision or a comparison",async()=>{
    let reviews=0;
    const result=await runEditorialGate({chapterNumber:1,content:improved,
      literary:async()=>{reviews++;return {decision:"pass",repairScope:"local",summary:"No material issues.",observations:[],tokenUsage:usage}},
      continuity:async()=>({summary:"Consistent",observations:[]}),
      revise:async()=>{throw Error("A clean manuscript must not be revised");},
      compare:async()=>{throw Error("An unchanged manuscript needs no comparison");},
    });
    expect(reviews).toBe(1);
    expect(result.content).toBe(improved);
    expect(result.revised).toBe(false);
    expect(result.review.observations).toEqual([]);
  });
  it("does not adopt a revision disfavored by an independent comparison",async()=>{
    let n=0;
    await expect(runEditorialGate({chapterNumber:1,content:old,
      literary:async()=>++n===1?{decision:"revise",repairScope:"local",summary:"Weak",observations:[issue],tokenUsage:usage}:{decision:"pass",repairScope:"local",summary:"Better",observations:[positive],tokenUsage:usage},
      continuity:async()=>({summary:"Consistent",observations:[]}),
      revise:async()=>({revisedContent:improved}),
      compare:async()=>({preference:"original",rationale:"Original is better."}),
    })).rejects.toMatchObject({code:"CHAPTER_EDITORIAL_REVIEW_REQUIRED"});
  });
  it("projects facts and cause names without ids or schema labels, preserving historic validity and raw canon",()=>{
    const entry=(source:string,excerpt:string)=>({source,excerpt,reason:"fixture",protection:"protected" as const});
    const text=renderCreativeContext([
      entry("runtime/chapter_memo","DUPLICATE"),
      entry("runtime/current_state#1-key","subject: key\nsubjectId: internal-key\npredicate: holder\nobject: Mara\nsourceChapter: 1\nvalidFromChapter: 1\nvalidUntilChapter: 2"),
      entry("runtime/current_state#event-first",JSON.stringify({id:"first",description:"Mara takes the key",sourceChapter:1,causes:[]})),
      entry("runtime/current_state#event-second",JSON.stringify({id:"second",description:"Mara opens the door",sourceChapter:2,causes:[{eventId:"first"}]})),
      entry("story/fanfic_canon.md","Canon: only Mara knows the key exists."),
    ],"en");
    expect(text).toContain("Ch. 1–2 (historical): key / holder： Mara");
    expect(text).toContain("Mara opens the door (causes: Mara takes the key)");
    expect(text).toContain("Canon: only Mara knows the key exists.");
    expect(text).not.toMatch(/subjectId|eventId|internal-key|DUPLICATE/);
    expect(requiredWorkSkillIds(createWorkManifest({id:"a",title:"A",profileId:"longform-novel",language:"en",metadata:{fanficMode:"au"}}))).toEqual(["inkos-fanfic-writing"]);
  });
});