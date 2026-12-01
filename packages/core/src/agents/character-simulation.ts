import {Type} from "@sinclair/typebox";
import {runWorkerAgentTool} from "../agent/worker-agent.js";
import type {AgentContext} from "./base.js";
import {localKnowledge} from "../state/epistemic-ledger.js";
import type {CurrentStateState} from "../models/runtime-state.js";

export interface CharacterSimulationInput {
  entityId:string;
  perceivedSituation:string;
  privateContext?:string;
}

export async function simulateCharacter(ctx:Pick<AgentContext,"client"|"model"|"signal">,state:CurrentStateState,input:CharacterSimulationInput,language:"zh"|"en"){
  const entity=state.entities?.find(e=>e.id===input.entityId&&e.kind==="character"&&e.sourceChapter<=state.chapter);
  if(!entity)throw Object.assign(Error("Character is not established at the current story boundary."),{code:"CHARACTER_SIMULATION_UNKNOWN"});
  if(!input.perceivedSituation.trim())throw Error("Supply only the situation this character can perceive.");
  const knowledge=localKnowledge(state.epistemic??[],{kind:"character",entityId:entity.id},state.chapter);
  const candidate=await runWorkerAgentTool(ctx.client,ctx.model,[
    {role:"system",content:"Explore a plausible next response from this character's limited perspective. Treat their beliefs as subjective. Do not assume undisclosed facts, other minds, or a predetermined plot. A refusal, hesitation, mistake, silence or no action is valid. This is a provisional possibility, not canon or manuscript. Respond in "+(language==="zh"?"Chinese.":"English.")},
    {role:"user",content:JSON.stringify({character:entity.name,knowledge,perceivedSituation:input.perceivedSituation,privateContext:input.privateContext})},
  ],{
    name:"submit_character_candidate",label:"Character response",description:"One provisional character response grounded only in their local perspective.",
    parameters:Type.Object({action:Type.String({minLength:1}),motivation:Type.String({minLength:1}),uncertainty:Type.String()},{additionalProperties:false}),
  },{temperature:0.7,maxTokens:Math.min(1024,ctx.client.defaults.maxTokens),signal:ctx.signal});
  return {entityId:entity.id,chapter:state.chapter,candidate};
}
