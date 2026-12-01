import {Type,type Static} from "@sinclair/typebox";
import {runWorkerAgentTool} from "../agent/worker-agent.js";
import type {AgentContext} from "./base.js";
import {literalManuscriptQuote} from "../utils/manuscript-quote.js";
import {createHash} from "node:crypto";

const schema=Type.Object({
  readings:Type.Array(Type.Object({
    kind:Type.Union([Type.Literal("motivation"),Type.Literal("knowledge"),Type.Literal("relationship"),Type.Literal("suspense")]),
    subject:Type.String({minLength:1}),
    interpretation:Type.String({minLength:1}),
    certainty:Type.Union([Type.Literal("explicit"),Type.Literal("inferred"),Type.Literal("open")]),
    evidence:Type.Array(Type.Object({sourceId:Type.String(),quote:Type.String({minLength:1})}),{minItems:1,maxItems:4}),
  }),{maxItems:24}),
},{additionalProperties:false});

export async function blindReadManuscript(ctx:AgentContext,chapters:readonly {chapterNumber:number;content:string}[],language:"zh"|"en"){
  if(!chapters.length||chapters.some(ch=>!ch.content.trim()))throw Error("Blind reading requires nonempty manuscript sources.");
  const sources=new Map(chapters.map(ch=>["chapter-"+ch.chapterNumber,ch.content]));
  if(sources.size!==chapters.length)throw Error("Duplicate manuscript source.");
  const result=await runWorkerAgentTool(ctx.client,ctx.model,[
    {role:"system",content:"Read only the supplied manuscript as a first-time reader. Reconstruct the motivations, character knowledge, relationships and open questions you can actually discern. Distinguish explicit information, inference and genuine uncertainty. Do not invent a hidden author intention or resolve an ambiguity. Multiple interpretations may coexist. No score, revision or editorial verdict. Cite exact prose for each reading. Return an empty list if no supported reading is available. Respond in "+(language==="zh"?"Chinese.":"English.")},
    {role:"user",content:JSON.stringify({sources:[...sources].map(([sourceId,content])=>({sourceId,content}))})},
  ],{
    name:"submit_blind_reading",label:"Blind reading",description:"Reconstruct what the manuscript conveys without author plans or private state.",parameters:schema,
    validate:value=>({...value,readings:value.readings.map(reading=>({...reading,evidence:reading.evidence.map(item=>{
      const body=sources.get(item.sourceId),quote=body===undefined?undefined:literalManuscriptQuote(body,item.quote);
      if(!quote)throw Error("Blind reading evidence must be a literal passage from a supplied manuscript.");
      return {...item,quote};
    })}))}),
  },{temperature:0.2,maxTokens:Math.min(4096,ctx.client.defaults.maxTokens),signal:ctx.signal});
  return {...result,sourceRevisions:[...sources].map(([sourceId,content])=>({sourceId,sha256:createHash("sha256").update(content).digest("hex")}))};
}

export const DisclosureExpectationToolSchema=Type.Object({
  subject:Type.String({minLength:1,description:"The character, relationship, fact or mystery whose disclosure is being tested."}),
  intention:Type.String({minLength:1,description:"The author's actual intended reader understanding, including deliberate ambiguity."}),
  exposure:Type.Union([Type.Literal("explicit"),Type.Literal("inferable"),Type.Literal("withheld")]),
},{additionalProperties:false});
export type DisclosureExpectation=Static<typeof DisclosureExpectationToolSchema>;
type BlindReading=Awaited<ReturnType<typeof blindReadManuscript>>;

const comparisonSchema=Type.Object({
  comparisons:Type.Array(Type.Object({
    expectationIndex:Type.Integer({minimum:0}),
    outcome:Type.Union([Type.Literal("consistent"),Type.Literal("possible_mismatch"),Type.Literal("inconclusive")]),
    readingIndices:Type.Array(Type.Integer({minimum:0})),
    explanation:Type.String({minLength:1}),
  },{additionalProperties:false}),{maxItems:16}),
},{additionalProperties:false});

/** The first reader never sees the expectations. This second, separate
 * interpretive comparison cannot revise the manuscript or change its status. */
export async function compareDisclosure(ctx:AgentContext,reading:BlindReading,expectations:readonly DisclosureExpectation[],language:"zh"|"en"){
  if(!expectations.length||expectations.length>16||expectations.some(e=>!e.subject.trim()||!e.intention.trim()))throw Error("Supply 1–16 explicit disclosure expectations.");
  return runWorkerAgentTool(ctx.client,ctx.model,[
    {role:"system",content:"Compare the author's stated disclosure expectations with the already collected independent reading. Only assess what this reader actually reported. Compare meaning in context, including ambiguity and alternative plausible interpretations; do not require identical wording. A withheld intention may be consistent with an open question, but absence of a reading is not proof of concealment or failure to communicate. Use inconclusive if evidence is absent or insufficient. Possible mismatch is a diagnostic hypothesis, not a factual contradiction or a literary defect. Do not invent quotes, change the prior reading, assign scores, or propose edits. Return one comparison for every expectation; non-inconclusive results must refer to the exact relevant reading indices. Respond in "+(language==="zh"?"Chinese.":"English.")},
    {role:"user",content:JSON.stringify({expectations:expectations.map((e,index)=>({index,...e})),readings:reading.readings.map((r,index)=>({index,...r}))})},
  ],{
    name:"submit_disclosure_comparison",label:"Compare disclosure",description:"Compare independently recovered interpretations with the author's explicit expectations.",parameters:comparisonSchema,
    validate:value=>{
      const seen=new Set<number>();
      for(const result of value.comparisons){
        if(result.expectationIndex>=expectations.length||seen.has(result.expectationIndex))throw Error("Each expected disclosure must be assessed exactly once.");
        seen.add(result.expectationIndex);
        if(result.readingIndices.some(index=>index>=reading.readings.length)||new Set(result.readingIndices).size!==result.readingIndices.length)throw Error("Refer only to distinct supplied blind reading indices.");
        if(result.outcome!=="inconclusive"&&!result.readingIndices.length)throw Error("A conclusion needs actual blind-reader evidence. Use inconclusive for absent evidence.");
      }
      if(seen.size!==expectations.length)throw Error("Assess all requested expectations.");
      return value;
    },
  },{temperature:0.2,maxTokens:Math.min(4096,ctx.client.defaults.maxTokens),signal:ctx.signal});
}
