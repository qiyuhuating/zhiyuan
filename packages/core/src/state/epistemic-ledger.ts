import type {EpistemicInput,EpistemicRecord,StoryEntity,CausalEvent} from "../models/runtime-state.js";
type Holder=EpistemicInput["holder"];
const holderKey=(holder:Holder)=>holder.kind==="reader"?"reader":"character:"+holder.entityId;
type Proposition=Pick<EpistemicInput,"proposition"|"propositionId">;
function propositionKeys(records:readonly EpistemicRecord[],chapter:number,validateAliases=false){
  const ids=new Map<string,{id:string;first:number;ambiguousFrom:number}>();
  const aliases=new Map<string,Set<string>>();
  for(const record of records){
    const id=record.propositionId,at=record.sourceChapter;
    if(at>chapter||!id)continue;
    if(validateAliases){
      const words=aliases.get(id)??new Set<string>();
      words.add(record.proposition);aliases.set(id,words);
    }
    const known=ids.get(record.proposition);
    if(!known)ids.set(record.proposition,{id,first:at,ambiguousFrom:Infinity});
    else if(known.id===id)known.first=Math.min(known.first,at);
    else if(at<known.first){known.ambiguousFrom=Math.min(known.ambiguousFrom,known.first);known.id=id;known.first=at;}
    else known.ambiguousFrom=Math.min(known.ambiguousFrom,at);
  }
  // Untagged evidence binds only to an identity known at its chapter boundary.
  const keyFor=(record:Proposition,at=chapter)=>{
    if(record.propositionId)return "id:"+record.propositionId;
    const known=ids.get(record.proposition);
    return known&&known.first<=at&&at<known.ambiguousFrom?"id:"+known.id:"text:"+record.proposition;
  };
  return {keyFor,aliases,isAmbiguous:(record:Proposition)=>!record.propositionId&&(ids.get(record.proposition)?.ambiguousFrom??Infinity)<=chapter};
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
function latestRecords(records:readonly EpistemicRecord[],chapter:number,keyFor:ReturnType<typeof propositionKeys>["keyFor"],onlyHolder?:string){
  const latest=new Map<string,EpistemicRecord>();
  for(const record of records){
    if(record.sourceChapter>chapter)continue;
    if(onlyHolder!==undefined&&holderKey(record.holder)!==onlyHolder)continue;
    const key=recordKey(record.holder,keyFor(record,record.sourceChapter)),prior=latest.get(key);
    if(!prior||prior.sourceChapter<=record.sourceChapter)latest.set(key,record);
  }
  return latest;
}

export function epistemicAt(records:readonly EpistemicRecord[],chapter:number):EpistemicRecord[]{
  return [...latestRecords(records,chapter,propositionKeys(records,chapter).keyFor).values()];
}

/** Safe for a role-only prompt: no other holders, unaware propositions, raw
 * evidence (which may contain private narration), or global world facts. */
export function localKnowledge(records:readonly EpistemicRecord[],holder:Holder,chapter:number){
  const latest=latestRecords(records,chapter,propositionKeys(records,chapter).keyFor,holderKey(holder));
  return [...latest.values()].filter(r=>r.stance!=="unaware").map(({proposition,stance})=>({proposition,stance}));
}

// Preflight checks only declared assumptions against explicit boundary evidence.
// Unknown or suspected information is not an established contradiction.
export function checkPreexistingKnowledge(records:readonly EpistemicRecord[],chapter:number,
  requirements:readonly ({entityId:string}&Proposition)[]){
  return knowledgeConflicts(records,chapter,requirements,propositionKeys(records,chapter));
}
function knowledgeConflicts(records:readonly EpistemicRecord[],chapter:number,requirements:readonly ({entityId:string}&Proposition)[],{keyFor,isAmbiguous}:ReturnType<typeof propositionKeys>){
  const targets=new Map<string,Map<string,EpistemicRecord|undefined>>();
  for(const requirement of requirements){
    if(isAmbiguous(requirement))continue;
    let byProposition=targets.get(requirement.entityId);
    if(!byProposition){byProposition=new Map();targets.set(requirement.entityId,byProposition);}
    byProposition.set(keyFor(requirement),undefined);
  }
  if(!targets.size)return [];
  for(const record of records){
    if(record.sourceChapter>chapter||record.holder.kind!=="character")continue;
    const byProposition=targets.get(record.holder.entityId);
    if(!byProposition)continue;
    const key=keyFor(record,record.sourceChapter);
    if(!byProposition.has(key))continue;
    const prior=byProposition.get(key);
    if(!prior||prior.sourceChapter<=record.sourceChapter)byProposition.set(key,record);
  }
  return requirements.flatMap(requirement=>{
    if(isAmbiguous(requirement))return [];
    const record=targets.get(requirement.entityId)?.get(keyFor(requirement));
    return record?.stance==="unaware"?[{...requirement,sourceChapter:record.sourceChapter,evidence:record.evidence}]:[];
  });
}
export function assertPreexistingKnowledge(records:readonly EpistemicRecord[],chapter:number,
  requirements:readonly ({entityId:string}&Proposition)[]=[]):void{
  if(!requirements.length)return;
  const index=propositionKeys(records,chapter,requirements.some(r=>r.propositionId!==undefined)),{aliases}=index;
  for(const requirement of requirements){
    if(requirement.propositionId&&!aliases.get(requirement.propositionId)?.has(requirement.proposition)){
      throw Object.assign(Error("Pre-chapter knowledge must reference an existing proposition ID and one of its documented wordings. Use the ledger wording, or omit an unregistered assumption."),{code:"EPISTEMIC_PREFLIGHT_REFERENCE_INVALID",requirement});
    }
  }
  const conflicts=knowledgeConflicts(records,chapter,requirements,index);
  if(conflicts.length)throw Object.assign(Error("Declared pre-chapter knowledge conflicts with explicit ignorance. Revise the provisional assumption or let the character learn or infer it during the chapter. "+JSON.stringify(conflicts)),{code:"EPISTEMIC_PREFLIGHT_CONFLICT",conflicts});
}