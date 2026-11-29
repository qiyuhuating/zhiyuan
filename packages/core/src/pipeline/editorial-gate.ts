import type { LiteraryReview } from "../agents/literary-editor.js";
import type { AuditResult } from "../agents/continuity.js";
import type { TokenUsage } from "../agents/writer.js";
import type { Observation } from "../models/observation.js";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";

type Comparison={preference:"original"|"revised"|"tie"|"insufficient";rationale:string;tokenUsage?:TokenUsage};
type Revision={revisedContent:string;tokenUsage?:TokenUsage};
const issues=(items:readonly Observation[])=>items.filter(item=>item.assessment==="issue");

/** No rejected prose is settled or committed. At most one automatic candidate is generated. */
export async function runEditorialGate(input:{
  chapterNumber:number;content:string;
  literary:(content:string)=>Promise<LiteraryReview>;
  continuity:(content:string)=>Promise<AuditResult>;
  revise:(content:string,observations:readonly Observation[],structural:boolean)=>Promise<Revision>;
  compare:(original:string,revised:string)=>Promise<Comparison>;
}):Promise<{content:string;review:AuditResult;tokenUsage:TokenUsage;revised:boolean}>{
  let usage={promptTokens:0,completionTokens:0,totalTokens:0};
  const add=(value?:TokenUsage)=>{if(value)usage={promptTokens:usage.promptTokens+value.promptTokens,completionTokens:usage.completionTokens+value.completionTokens,totalTokens:usage.totalTokens+value.totalTokens};};
  const reject=(reason:string,observations:readonly Observation[]=[])=>{throw Object.assign(new Error("Chapter "+input.chapterNumber+" not accepted: "+reason),{code:"CHAPTER_EDITORIAL_REVIEW_REQUIRED",observations});};
  const inspect=async(content:string,stage:string)=>{
    const literary=await input.literary(content);add(literary.tokenUsage);
    const logic=await input.continuity(content);add(logic.tokenUsage);
    recordExecutionEvidence("chapter-editorial-review",{chapter:input.chapterNumber,stage,literary:{decision:literary.decision,summary:literary.summary,observations:literary.observations},continuity:{summary:logic.summary,observations:logic.observations,unavailable:logic.unavailable}});
    if(literary.decision==="insufficient"||logic.unavailable||logic.observations.some(o=>o.assessment==="unavailable"))reject("review unavailable", [...literary.observations,...logic.observations]);
    return {literary,logic};
  };
  const original=await inspect(input.content,"draft");
  let accepted=original,content=input.content,revised=false;
  const originalIssues=[...issues(original.literary.observations),...issues(original.logic.observations)];
  if(original.literary.decision!=="pass"||originalIssues.length){
    const candidate=await input.revise(content,originalIssues,original.literary.repairScope==="structural"||issues(original.logic.observations).length>0);
    add(candidate.tokenUsage);
    if(!candidate.revisedContent.trim()||candidate.revisedContent===content)reject("revision did not improve the draft",originalIssues);
    accepted=await inspect(candidate.revisedContent,"revision");
    const unresolved=[...issues(accepted.literary.observations),...issues(accepted.logic.observations)];
    if(accepted.literary.decision!=="pass"||unresolved.length)reject("revision still has material issues",unresolved);
    const comparison=await input.compare(content,candidate.revisedContent);add(comparison.tokenUsage);
    recordExecutionEvidence("chapter-editorial-comparison",{chapter:input.chapterNumber,preference:comparison.preference,rationale:comparison.rationale});
    if(comparison.preference==="original"||comparison.preference==="insufficient"||(comparison.preference==="tie"&&original.literary.decision!=="pass"))reject("revision has not demonstrated a literary improvement",originalIssues);
    content=candidate.revisedContent;revised=true;
  }
  return {content,revised,tokenUsage:usage,review:{
    summary:accepted.literary.summary+"\n"+accepted.logic.summary,
    observations:[...accepted.literary.observations.map(o=>({...o,code:"literary/"+o.code})),...accepted.logic.observations],
  }};
}
