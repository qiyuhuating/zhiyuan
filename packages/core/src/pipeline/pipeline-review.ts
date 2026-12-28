import { simulateCharacter as simulateCharacterCandidate, type CharacterSimulationInput } from "../agents/character-simulation.js";
import { loadRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import { blindReadManuscript, compareDisclosure, type DisclosureExpectation } from "../agents/blind-reader.js";
import { ContinuityAuditor, type AuditResult } from "../agents/continuity.js";
import { buildLengthSpec, chapterLengthDelivery, countChapterLength } from "../utils/length-metrics.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ContextPackageSchema, type ContextPackage } from "../models/input-governance.js";
import { LiteraryAuditor, createLiteraryBrief } from "../agents/literary-editor.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { emitWebhook, prepareExistingChapterContext, readChapterContent, withPreviousChapterContext } from "./pipeline-chapter-context.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

/** Optional candidate generation; never settles state or edits the manuscript. */
export async function simulateCharacter(runtime: PipelineExecutionContext, bookId:string, input:CharacterSimulationInput) {
    runtime.throwIfOperationAborted();
    const book=await runtime.state.loadBookConfig(bookId);
    const snapshot=await loadRuntimeStateSnapshot(runtime.state.bookDir(bookId));
    return simulateCharacterCandidate(runtime.agentCtxFor("character-simulation",bookId),snapshot.currentState,input,book.language);
  }

/** Read-only interpretation, isolated from all author plans and private state. */
export async function blindReadChapters(runtime: PipelineExecutionContext, bookId:string, start:number|undefined, chapterCount:number, expectations:readonly DisclosureExpectation[]=[]) {
    const startChapterNumber=start??(await runtime.state.getNextChapterNumber(bookId))-1;
    if(!Number.isSafeInteger(startChapterNumber)||startChapterNumber<1||!Number.isSafeInteger(chapterCount)||chapterCount<1)throw Error("Invalid blind reading range.");
    const releaseLock=await runtime.state.acquireBookLock(bookId);
    try{
      runtime.throwIfOperationAborted();
      const book=await runtime.state.loadBookConfig(bookId),bookDir=runtime.state.bookDir(bookId);
      const index=await runtime.state.loadChapterIndex(bookId);
      const targets=index.filter(ch=>ch.number>=startChapterNumber&&ch.number<startChapterNumber+chapterCount).sort((a,b)=>a.number-b.number);
      if(targets.length!==chapterCount||targets.some((ch,i)=>ch.number!==startChapterNumber+i))throw Object.assign(Error("Finish drafting the requested range before blind reading."),{code:"MANUSCRIPT_RANGE_INCOMPLETE"});
      const drafts=await Promise.all(targets.map(async ch=>({chapterNumber:ch.number,content:await readChapterContent(runtime, bookDir,ch.number)})));
      const readerContext=runtime.agentCtxFor("literary-review",bookId);
      const reading=await blindReadManuscript(readerContext,drafts,book.language);
      const disclosureComparison=expectations.length?await compareDisclosure(readerContext,reading,expectations,book.language):undefined;
      for(const draft of drafts)if(await readChapterContent(runtime, bookDir,draft.chapterNumber)!==draft.content)throw Object.assign(Error("Manuscript changed during blind reading."),{code:"MANUSCRIPT_REVIEW_STALE"});
      return {startChapterNumber,chapterCount,...reading,...(disclosureComparison?{expectations,disclosureComparison}: {})};
    }finally{await releaseLock();}
  }

/** Explicit editorial stage. All requested manuscript text is read before any review or revision. */
export async function reviewChapters(runtime: PipelineExecutionContext, bookId:string, startChapterNumber:number, chapterCount:number) {
    const releaseLock=await runtime.state.acquireBookLock(bookId);
    try{return await reviewChaptersLocked(runtime, bookId,startChapterNumber,chapterCount);}
    finally{await releaseLock();}
  }

export async function reviewChapter(runtime: PipelineExecutionContext, bookId:string, chapterNumber?:number): Promise<AuditResult & {readonly chapterNumber:number;readonly delivery?:ReturnType<typeof chapterLengthDelivery>;readonly editorialStatus?:"passed"|"needs_revision"|"unavailable"}> {
    const target=chapterNumber??(await runtime.state.getNextChapterNumber(bookId))-1;
    const result=await reviewChapters(runtime, bookId,target,1);
    return result.chapters[0]!;
  }

export async function reviewChaptersLocked(runtime: PipelineExecutionContext, bookId:string, startChapterNumber:number, chapterCount:number) {
    if(!Number.isSafeInteger(startChapterNumber)||startChapterNumber<1||!Number.isSafeInteger(chapterCount)||chapterCount<1)throw new Error("Invalid chapter review range.");
    runtime.throwIfOperationAborted();
    const book=await runtime.state.loadBookConfig(bookId),bookDir=runtime.state.bookDir(bookId),language=book.language;
    const index=await runtime.state.loadChapterIndex(bookId);
    const targets=index.filter(ch=>ch.number>=startChapterNumber&&ch.number<startChapterNumber+chapterCount).sort((a,b)=>a.number-b.number);
    if(targets.length!==chapterCount||targets.some((ch,i)=>ch.number!==startChapterNumber+i))throw Object.assign(new Error("Finish drafting the entire requested range before reviewing it."),{code:"MANUSCRIPT_RANGE_INCOMPLETE"});
    const drafts=await Promise.all(targets.map(async ch=>({chapterNumber:ch.number,content:await readChapterContent(runtime, bookDir,ch.number)})));
    const styleGuide=await readFile(join(bookDir,"story","style_guide.md"),"utf8").catch(error=>{
      if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      return "";
    });
    const contexts=await Promise.all(drafts.map(async draft=>{
      // Generated chapters have a contemporaneous input snapshot. Never compare
      // an early chapter with the final chapter's mutable state as if both were current.
      const path=join(bookDir,"story","runtime","chapter-"+String(draft.chapterNumber).padStart(4,"0")+".context.json");
      let snapshot: ContextPackage | undefined;
      try{snapshot=ContextPackageSchema.parse(JSON.parse(await readFile(path,"utf8")));}
      catch(error){
        if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      }
      const {contextPackage} = await prepareExistingChapterContext(runtime, book, draft.chapterNumber, "Review the existing manuscript.", snapshot);
      return {...contextPackage,selectedContext:contextPackage.selectedContext.filter(entry=>(snapshot || !entry.source.startsWith("runtime/current_state#")) && entry.source!=="runtime/chapter_memo"&&!entry.source.startsWith("runtime/previous_chapter")&&!entry.source.startsWith("runtime/prose_memory#")&&!entry.source.startsWith("runtime/literary_memory#"))};
    }));
    const canon=new Map<string,ContextPackage["selectedContext"][number]>();
    for(const context of contexts)for(const entry of context.selectedContext)if(entry.source.startsWith("story/roles/")||entry.source.startsWith("story/fanfic_canon")||entry.source.startsWith("story/parent_canon")||entry.source==="story/book_rules.md"||entry.source==="story/author_intent.md"||entry.source==="story/current_focus.md")canon.set(entry.source,entry);
    const brief=createLiteraryBrief(book.genre,language,{chapter:startChapterNumber,selectedContext:[...canon.values()]},styleGuide);
    if(startChapterNumber>1)brief.previousProse=await readChapterContent(runtime, bookDir,startChapterNumber-1);
    const editor=new LiteraryAuditor(runtime.agentCtxFor("literary-review",bookId));
    const literary=await editor.reviewManuscript(drafts,brief);
    const continuity=new ContinuityAuditor(runtime.agentCtxFor("auditor",bookId));
    const logical:AuditResult[]=[];
    for(let i=0;i<drafts.length;i++){
      runtime.throwIfOperationAborted();
      const draft=drafts[i]!;
      const context=await withPreviousChapterContext(runtime, bookDir,draft.chapterNumber,contexts[i]!);
      logical.push(await continuity.auditChapter(bookDir,draft.content,draft.chapterNumber,book.genre,{language,contextPackage:context,continuityOnly:true}));
    }
    const unavailable=literary.decision==="insufficient"||logical.some(result=>result.unavailable||result.observations.some(o=>o.assessment==="unavailable"));
    const status=unavailable?"unavailable" as const:literary.decision==="revise"||logical.some(result=>result.observations.some(o=>o.assessment==="issue"))?"needs_revision" as const:"passed" as const;
    const chapters=drafts.map((draft,i)=>{
      const logic=logical[i]!;
      const observations=[...literary.observations.filter(o=>o.sourceRefs?.some(ref=>ref.sourceId==="chapter-"+draft.chapterNumber)).map(o=>({...o,code:"literary/"+o.code})),...logic.observations];
      const spec=buildLengthSpec(targets[i]!.lengthTelemetry?.target??book.chapterWordCount,language,book);
      return {...logic,chapterNumber:draft.chapterNumber,editorialStatus:status,summary:literary.summary+"\n"+logic.summary,observations,delivery:chapterLengthDelivery(countChapterLength(draft.content,spec.countingMode),spec)};
    });
    // No manuscript writes here; verify the reviewed version has not changed.
    for(const draft of drafts)if(await readChapterContent(runtime, bookDir,draft.chapterNumber)!==draft.content)throw Object.assign(new Error("Manuscript changed during review."),{code:"MANUSCRIPT_REVIEW_STALE"});
    await runtime.state.saveChapterIndex(bookId,index.map(ch=>{
      const reviewed=chapters.find(result=>result.chapterNumber===ch.number);
      return reviewed?{...ch,updatedAt:new Date().toISOString(),observations:[...ch.observations.filter(o=>o.code==="upstream-revision"||o.code==="state-sync-required"),...reviewed.observations],editorialStatus:status}:ch;
    }));
    await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:bookId,accept:true,acceptPaths:["source/chapters/index.json"]});
    await emitWebhook(runtime, "review-complete",bookId,startChapterNumber,{summary:literary.summary,observationCount:chapters.reduce((n,ch)=>n+ch.observations.length,0)});
    return {startChapterNumber,chapterCount,editorialStatus:status,summary:literary.summary,observations:[...literary.observations,...logical.flatMap(result=>result.observations)],chapters};
  }
