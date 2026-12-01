import { createHash } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { BaseAgent } from "./base.js";
import { SourcedReviewIndexToolSchema } from "./review-tool.js";
import { numberReviewSource, resolveObservationSources, type Observation } from "../models/observation.js";
import type { ContextPackage } from "../models/input-governance.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import type { TokenUsage } from "./writer.js";
import {literalManuscriptQuote} from "../utils/manuscript-quote.js";

export interface LiteraryBrief {
  genre: string;
  language: "zh"|"en";
  authorDirection: string;
  voiceAndCanon: string;
  previousProse: string;
}
export function createLiteraryBrief(genre:string,language:"zh"|"en",context:ContextPackage,styleGuide:string):LiteraryBrief {
  const entries=context.selectedContext;
  const authorDirection=[currentExecutionAuthorRequest(),...entries.filter(e=>e.source==="story/book_rules.md"||e.source==="story/author_intent.md"||e.source==="story/current_focus.md").map(e=>e.excerpt)].filter(Boolean).join("\n\n");
  const voiceAndCanon=[styleGuide,...entries.filter(e=>e.source.startsWith("story/roles/")||e.source.startsWith("story/fanfic_canon")||e.source.startsWith("story/parent_canon")).map(e=>e.excerpt)].filter(Boolean).join("\n\n");
  const previousProse=entries.filter(e=>e.source.startsWith("runtime/previous_chapter")).map(e=>e.excerpt).filter(Boolean).join("\n\n");
  return {genre,language,authorDirection,voiceAndCanon,previousProse};
}

export interface LiteraryReview {
  decision:"pass"|"revise"|"insufficient";
  repairScope:"local"|"structural";
  summary:string;
  observations:Observation[];
  tokenUsage:TokenUsage;
}

const reviewSchema=Type.Object({
  ...SourcedReviewIndexToolSchema.properties,
  decision:Type.Union([Type.Literal("pass"),Type.Literal("revise"),Type.Literal("insufficient")]),
  repairScope:Type.Union([Type.Literal("local"),Type.Literal("structural")]),
},{additionalProperties:false});

const reviewProtocol=`Read the complete manuscript as an attentive independent literary editor. Begin with the author's intended experience and the actual qualities of the prose. Seek particularity of voice, living characters, psychological credibility, language that gives pleasure, a world worth inhabiting, emotional resonance, curiosity and a convincing narrative movement in the chosen form. Consider where a different emphasis, a more precise perception, a fuller moment or a more trusting treatment of the reader might help. Respect the work's individual pace and artistic choices. Recognize imaginative daring, organic beauty and vitality in both luminous and dark registers. Evaluate tragedy, moral ambiguity, unsettling or bleak outcomes by their intended artistic effect, with the same care as joy and tenderness. Deliberate quiet, direct exposition, ambiguity, digression or lack of a twist may be strengths. Listen for individual language and dialogue in context. When a recurring rhetorical shape or an explanatory ending flattens emotion, cite the relevant passages and explain the actual reader effect; do not treat a phrase, metaphor, rhetorical contrast, or explicit emotion as inherently defective. Explain concrete reader effects and proportionate repairs, recognizing the passages that already work. Distinguish a local craft issue from a structural problem or personal preference. The verdict concerns the prose, not a generated plan or task completion. Return pass when the prose meets the author's standard; a source-supported strength is welcome but not mandatory, and an empty findings list is valid. Revise only when a material issue remains, identifying exact source lines and a proportionate suggestion. For a local issue, keep the suggested intervention within the cited passage when practical. Return insufficient when evidence is inadequate. Use the work's language.`;

export class LiteraryAuditor extends BaseAgent {
  get name(){return "literary-review";}
  async review(chapterNumber:number,content:string,brief:LiteraryBrief):Promise<LiteraryReview>{
    return this.reviewManuscript([{chapterNumber,content}],brief);
  }
  async reviewManuscript(chapters:readonly {chapterNumber:number;content:string}[],brief:LiteraryBrief):Promise<LiteraryReview>{
    if(!chapters.length)throw new Error("No manuscript to review.");
    const sources=new Map(chapters.map(ch=>["chapter-"+ch.chapterNumber,ch.content]));
    const resolve=(value: {observations: Parameters<typeof resolveObservationSources>[0]})=>resolveObservationSources(value.observations,sources);
    const {result,usage}=await this.submitStructured([
      {role:"system",content:reviewProtocol+" For a multi-chapter manuscript, read every chapter before judging. Evaluate the work's particular narrative and emotional movement across chapters. Do not demand constant escalation, payoff or character change. Assess characters at the depth appropriate to their narrative purpose: a deliberate flat or emblematic figure can succeed, and a richly developed person can remain stable. Shared habits or voices can be natural; distinguish meaningful individuality from accidental interchangeability, not by counting traits, backstories or quirks. Distinguish intended repetition, stillness and open questions from unintentional stagnation. Cross-chapter findings must cite the relevant source chapters; do not assume a story is complete beyond the requested range."},
      {role:"user",content:JSON.stringify({brief,sources:[...sources].map(([sourceId,content])=>({sourceId,numberedLines:numberReviewSource(content)}))})},
    ],{name:"submit_literary_review",label:"Literary review",description:"Independent evidence-based literary judgment",parameters:reviewSchema,
      validate:value=>{
        const observations=resolve({...value,observations:value.observations.map(item=>({...item,evidence:[]}))});
        const issues=observations.filter(item=>item.assessment==="issue");
        if(value.decision==="pass"&&issues.length)throw new Error("A literary pass cannot contain a material issue.");
        if(value.decision==="revise"&&!issues.length)throw new Error("A revise verdict needs an evidence-backed material issue.");
        if(!value.summary.trim())throw new Error("A literary decision needs a rationale.");
        return value;
      },
    },{temperature:0.3,maxTokens:Math.min(4096,this.ctx.client.defaults.maxTokens)});
    const observations=resolveObservationSources(result.observations.map(item=>({...item,evidence:[],category:"quality" as const})),sources);
    return {decision:result.decision,repairScope:result.repairScope,summary:result.summary,observations,tokenUsage:usage};
  }
}

const comparisonSchema=Type.Object({
  preferred:Type.Union([Type.Literal("A"),Type.Literal("B"),Type.Literal("tie"),Type.Literal("insufficient")]),
  rationale:Type.String({minLength:1,maxLength:2000}),
  evidence:Type.Array(Type.Object({candidate:Type.Union([Type.Literal("A"),Type.Literal("B")]),quote:Type.String({minLength:1,maxLength:1500})}),{maxItems:8}),
},{additionalProperties:false});

export class LiteraryBlindAuditor extends BaseAgent {
  get name(){return "literary-blind-review";}
  async compare(original:string,revised:string,brief:LiteraryBrief){
    // Labels depend on content hashes, not which version was generated last.
    const order=createHash("sha256").update(original).digest("hex")<createHash("sha256").update(revised).digest("hex");
    const result=await this.compareAnonymous({A:order?original:revised,B:order?revised:original},brief);
    const preference=result.preferred==="A"||result.preferred==="B"?(result.preferred===(order?"B":"A")?"revised":"original"):result.preferred;
    return {preference,rationale:result.rationale,tokenUsage:result.tokenUsage} as const;
  }
  /** Benchmark readers receive anonymous candidates only, never the allocation. */
  async compareAnonymous(candidates:{A:string;B:string},brief:LiteraryBrief){
    if(!candidates.A.trim()||!candidates.B.trim())throw new Error("Both anonymous manuscripts are required.");
    const {result,usage}=await this.submitStructured([
      {role:"system",content:"Compare two anonymous full versions of a literary chapter against the same author brief. You are not told which is the revision; do not infer that either is preferred. Read for the intended experience, imaginative originality, particularity of voice, natural beauty, vitality, emotional credibility, language, atmosphere and rhythm. Give dark and luminous artistic registers equal consideration; a tragic or unsettling version may be the stronger work. Do not prefer the version merely for being faster, more explicit, more dramatic or closer to a conventional structure. Compare distinctive perception, the voices and intentions of speakers, and how much a reflection or image genuinely contributes to the scene. Do not reward verbosity, superficial polish or checklist completion. A tie is legitimate. Cite exact prose from both candidates for a preference or tie. Return insufficient if comparison is not possible. Use the author's language."},
      {role:"user",content:JSON.stringify({brief,candidates})},
    ],{name:"submit_literary_comparison",label:"Blind literary comparison",description:"Compare two anonymous versions",parameters:comparisonSchema,
      validate:value=>{
        const evidence=value.evidence.map(e=>{
          const quote=literalManuscriptQuote(candidates[e.candidate],e.quote);
          if(!quote)throw new Error("Comparison cites nonexistent text.");
          return {...e,quote};
        });
        if(value.preferred!=="insufficient"&&new Set(evidence.map(e=>e.candidate)).size!==2)throw new Error("Comparison needs evidence from both candidates.");
        return {...value,evidence};
      }},{temperature:0.2,maxTokens:Math.min(2048,this.ctx.client.defaults.maxTokens)});
    return {...result,tokenUsage:usage};
  }
}
