import type {EpistemicInput,EpistemicRecord,StoryEntity,CausalEvent} from "../models/runtime-state.js";
type Holder=EpistemicInput["holder"];
const holderKey=(holder:Holder)=>holder.kind==="reader"?"reader":"character:"+holder.entityId;
type Proposition=Pick<EpistemicInput,"proposition"|"propositionId">;
function propositionKeys(records:readonly EpistemicRecord[],chapter:number){
  const ids=new Map<string,Set<string>>();
  for(const record of records){
    if(record.sourceChapter>chapter||!record.propositionId)continue;
    const known=ids.get(record.proposition)??new Set<string>();
    known.add(record.propositionId);ids.set(record.proposition,known);
  }
  return (record:Proposition)=>{
    if(record.propositionId)return "id:"+record.propositionId;
    const matches=ids.get(record.proposition);
    return matches?.size===1?"id:"+[...matches][0]:"text:"+record.proposition;
  };
}
const recordKey=(holder:Holder,key:string)=>JSON.stringify([holderKey(holder),key]);
type Issue={code:string;message:string;path:string};

/** History is append-only except when the same chapter is explicitly reapplied.
 * Stable IDs express recorded semantic identity. Unidentified wording matches exactly and only unambiguously. */
export function epistemicIssues(records:readonly EpistemicRecord[],entities:readonly StoryEntity[],chapter:number,events:readonly CausalEvent[]=[]):Issue[]{
  const characters=new Map(entities.filter(e=>e.kind==="character").map(e=>[e.id,e]));
  const issues:Issue[]=[];
  const eventIndex=new Map(events.map(event=>[event.id,event]));
  for(const [index,record] of records.entries()){
    const path="currentState.epistemic."+index;
    if(record.sourceChapter>chapter)issues.push({code:"epistemic_future_record",message:"Recognition evidence is from a future chapter.",path});
    if(record.holder.kind==="character"){
      const entity=characters.get(record.holder.entityId);
      if(!entity||entity.sourceChapter>record.sourceChapter)issues.push({code:"epistemic_invalid_holder",message:"Unknown or future character holder "+record.holder.entityId,path});
    }
    if(record.acquisition){
      const event=eventIndex.get(record.acquisition.eventId);
      if(!event||event.sourceChapter>record.sourceChapter)issues.push({code:"epistemic_invalid_acquisition_event",message:"Unknown or future acquisition event "+record.acquisition.eventId,path});
      const sourceId=record.acquisition.fromEntityId;
      if(sourceId){
        const source=characters.get(sourceId);
        if(!source||source.sourceChapter>record.sourceChapter)issues.push({code:"epistemic_invalid_acquisition_source",message:"Unknown or future source character "+sourceId,path});
      }
      if(record.stance==="unaware")issues.push({code:"epistemic_unaware_acquisition",message:"Explicit ignorance cannot be an acquisition of that proposition.",path});
    }
  }
  return issues;
}

export function verifyEpistemicEvidence(records:readonly EpistemicInput[],entities:readonly Pick<StoryEntity,"id"|"kind">[],content:string):void{
  const characters=new Set(entities.filter(e=>e.kind==="character").map(e=>e.id));
  for(const record of records){
    if(!record.evidence.trim()||!content.includes(record.evidence))throw Object.assign(Error("Copy an exact passage establishing this holder's recognition or belief, or omit the optional record."),{code:"EPISTEMIC_EVIDENCE_MISSING"});
    if(record.holder.kind==="character"&&!characters.has(record.holder.entityId))throw Object.assign(Error("Epistemic record requires an existing or newly evidenced character ID."),{code:"EPISTEMIC_HOLDER_UNKNOWN"});
  }
}

/** Latest documented attitude at chapter boundary. Missing means unrecorded,
 * never a proof that the holder is unaware. In-chapter changes preserve order. */
export function epistemicAt(records:readonly EpistemicRecord[],chapter:number):EpistemicRecord[]{
  const latest=new Map<string,EpistemicRecord>(),keyFor=propositionKeys(records,chapter);
  for(const record of records){
    if(record.sourceChapter>chapter)continue;
    const key=recordKey(record.holder,keyFor(record)),prior=latest.get(key);
    if(!prior||prior.sourceChapter<=record.sourceChapter)latest.set(key,record);
  }
  return [...latest.values()];
}

/** Safe for a role-only prompt: no other holders, unaware propositions, raw
 * evidence (which may contain private narration), or global world facts. */
export function localKnowledge(records:readonly EpistemicRecord[],holder:Holder,chapter:number){
  return epistemicAt(records,chapter).filter(r=>holderKey(r.holder)===holderKey(holder)&&r.stance!=="unaware")
    .map(({proposition,stance})=>({proposition,stance}));
}

// Preflight checks only declared assumptions against explicit boundary evidence.
// Unknown or suspected information is not an established contradiction.
export function checkPreexistingKnowledge(records:readonly EpistemicRecord[],chapter:number,
  requirements:readonly ({entityId:string}&Proposition)[]){
  const keyFor=propositionKeys(records,chapter);
  const latest=new Map(epistemicAt(records,chapter).map(record=>[recordKey(record.holder,keyFor(record)),record]));
  return requirements.flatMap(requirement=>{
    const record=latest.get(recordKey({kind:"character",entityId:requirement.entityId},keyFor(requirement)));
    return record?.stance==="unaware"?[{...requirement,sourceChapter:record.sourceChapter,evidence:record.evidence}]:[];
  });
}
export function assertPreexistingKnowledge(records:readonly EpistemicRecord[],chapter:number,
  requirements:readonly ({entityId:string}&Proposition)[]=[]):void{
  const aliases=new Map<string,Set<string>>();
  for(const record of records){
    if(record.sourceChapter>chapter||!record.propositionId)continue;
    const words=aliases.get(record.propositionId)??new Set<string>();
    words.add(record.proposition);aliases.set(record.propositionId,words);
  }
  for(const requirement of requirements){
    if(requirement.propositionId&&!aliases.get(requirement.propositionId)?.has(requirement.proposition)){
      throw Object.assign(Error("Pre-chapter knowledge must reference an existing proposition ID and one of its documented wordings. Use the ledger wording, or omit an unregistered assumption."),{code:"EPISTEMIC_PREFLIGHT_REFERENCE_INVALID",requirement});
    }
  }
  const conflicts=checkPreexistingKnowledge(records,chapter,requirements);
  if(conflicts.length)throw Object.assign(Error("Declared pre-chapter knowledge conflicts with explicit ignorance. Revise the provisional assumption or let the character learn or infer it during the chapter. "+JSON.stringify(conflicts)),{code:"EPISTEMIC_PREFLIGHT_CONFLICT",conflicts});
}
