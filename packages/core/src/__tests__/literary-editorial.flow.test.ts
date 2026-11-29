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

async function fixture(rejectRevision:boolean){
  const root=await mkdtemp(join(tmpdir(),"zhiyuan-literary-flow-"));roots.push(root);
  const id="novel",state=new StateManager(root),bookDir=state.bookDir(id),now=new Date().toISOString();
  await saveWorkManifest(root,createWorkManifest({id,title:"The Key",profileId:"longform-novel",language:"en",metadata:{fanficMode:"au"}}));
  await state.saveBookConfig(id,{id,title:"The Key",genre:"general",platform:"other",status:"active",targetChapters:2,chapterWordCount:20,language:"en",fanficMode:"au",createdAt:now,updatedAt:now});
  await mkdir(join(bookDir,"story/outline"),{recursive:true});
  for(const [name,body] of Object.entries({"outline/story_frame.md":"Mara and the key.","outline/volume_map.md":"A departure.","book_rules.md":"# Rules\nMara has the key.","book_rules.json":JSON.stringify({version:"2",prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]}),"style_guide.md":"Concrete gestures, unsentimental prose."}))await writeFile(join(bookDir,"story",name),body);
  await createInitialRuntimeState({bookDir,language:"en"});await state.saveChapterIndex(id,[]);await state.snapshotState(id,0);
  await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true});
  let chapter=0;
  const calls:Array<{tool:string;messages:Array<{role:string;content:string}>}>=[];
  const server=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const request=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const tool=request.tools[0].function.name,messages=request.messages;
      calls.push({tool,messages});
      const user=messages.findLast((m:{role:string})=>m.role==="user").content;
      let value:unknown;
      switch(tool){
        case "submit_chapter_memo":chapter++;value={goal:"Mara leaves.",body:"PLAN_ONLY: departure with a cost; leave scene details to the author.",threadRefs:[]};break;
        case "submit_chapter_draft":value={title:"Departure",content:old};break;
        case "submit_literary_review":{
          const data=JSON.parse(user),bad=data.sources[0].numberedLines.includes(old)||rejectRevision;
          value={decision:bad?"revise":"pass",repairScope:"structural",summary:bad?"The prose reads as an operations report.":"The scene uses concrete action and meaningful silence.",observations:[{code:bad?"report-voice":"gesture",summary:bad?issue.summary:positive.summary,assessment:bad?"issue":"observation",category:"quality",sourceRefs:[{sourceId:data.sources[0].sourceId,startLine:1,endLine:1}]}]};break;
        }
        case "submit_chapter_review":value={summary:"The established key and chronology are consistent.",observations:[]};break;
        case "submit_revised_chapter":value={revisedContent:improved};break;
        case "submit_literary_comparison":{
          const data=JSON.parse(user),preferred=data.candidates.A===improved?"A":"B";
          value={preferred,rationale:"Concrete action and silence are more evocative than an abstract transaction report.",evidence:[{candidate:"A",quote:data.candidates.A.split("\n")[0]},{candidate:"B",quote:data.candidates.B.split("\n")[0]}]};break;
        }
        case "submit_runtime_state_delta":value={postSettlement:"Mara leaves the key and departs.",factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],chapterSummary:{title:"Departure",characters:"Mara",events:"Mara leaves",stateChanges:"Key on sill",hookActivity:"",mood:"restrained",chapterType:"action"}};break;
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
    await pipeline.writeChapters(id,2,{startChapterNumber:1,externalContext:"Write two compelling chapters."});
    const draftCalls=calls.map(c=>c.tool);
    expect(draftCalls.filter(name=>name==="submit_chapter_draft")).toHaveLength(2);
    expect(draftCalls.filter(name=>name==="submit_runtime_state_delta")).toHaveLength(2);
    expect(draftCalls.some(name=>/literary|chapter_review|revised_chapter|style_repairs/.test(name))).toBe(false);
    expect((await state.loadChapterIndex(id)).map(c=>c.editorialStatus)).toEqual(["draft","draft"]);
    const files=(await readdir(join(bookDir,"chapters"))).filter(name=>name.endsWith(".md")).sort();
    expect(files).toHaveLength(2);
    const before=await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")));
    expect(before.every(text=>text.includes(old))).toBe(true);
    expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(2);
    const range=await pipeline.reviewChapters(id,1,2);
    expect(range.editorialStatus).toBe("needs_revision");
    expect((await state.loadChapterIndex(id)).map(c=>c.editorialStatus)).toEqual(["needs_revision","needs_revision"]);
    expect(await Promise.all(files.map(f=>readFile(join(bookDir,"chapters",f),"utf8")))).toEqual(before);
    const literary=calls.find(c=>c.tool==="submit_literary_review")!;
    const rangeInput=JSON.parse(literary.messages.filter(m=>m.role==="user").at(-1)!.content);
    expect(rangeInput.sources.map((x:{sourceId:string})=>x.sourceId)).toEqual(["chapter-1","chapter-2"]);
    const writer=calls.find(c=>c.tool==="submit_chapter_draft")!;
    const settler=calls.find(c=>c.tool==="submit_runtime_state_delta")!;
    const sys=(c:typeof writer)=>c.messages.filter(m=>m.role==="system").map(m=>m.content).join("\\n");
    expect(sys(writer)).toContain("inkos-fanfic-writing");
    expect(sys(writer)).toContain("scene-dialogue-and-length-budget.md");
    expect(sys(writer)).toContain("preferences and sources of inspiration");
    expect(sys(writer)).toContain("sensibility of a novelist");
    expect(sys(writer)).toContain("organic beauty and vitality");
    expect(sys(writer)).toContain("Treat hope and despair as artistic possibilities");
    expect(sys(writer)).toContain("Imagine the speaker");
    expect(sys(writer)).toContain("A powerful sentence may be simple");
    expect(writer.messages.some(m=>m.role==="user"&&m.content.includes("Optional creative memo (not a required plot)"))).toBe(true);
    expect(sys(writer)).not.toContain("Every passage must alter");
    expect(sys(writer)).not.toContain("two to five scenes");
    expect(sys(writer)).not.toContain("#### Reference: references/state-projection.md");
    expect(sys(literary)).toContain("inkos-story-review");
    expect(sys(literary)).toContain("inkos-story-deslop");
    expect(sys(literary)).toContain("Deliberate quiet");
    expect(sys(literary)).toContain("both luminous and dark registers");
    expect(sys(literary)).toContain("rather than rewarding an approved moral position");
    expect(sys(literary)).toContain("help the prose sound more fully like itself");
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
  it("preserves already drafted chapters when a later editorial candidate fails",async()=>{await fixture(true)},30000);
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
