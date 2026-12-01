import type { CausalEvent, CausalEventInput, StoryEntity } from "../models/runtime-state.js";

type Issue={code:string;message:string;eventId:string};

/** An explicit, evidence-carrying DAG. Similarity never creates a causal edge. */
export class StoryCausalGraph {
  readonly byId=new Map<string,CausalEvent>();
  readonly issues:Issue[]=[];
  private readonly byParticipant=new Map<string,CausalEvent[]>();
  constructor(events:readonly CausalEvent[],entities:readonly StoryEntity[],chapter:number) {
    const known=new Map(entities.map(entity=>[entity.id,entity]));
    const add=(code:string,eventId:string,message:string)=>this.issues.push({code,eventId,message});
    for(const event of events) {
      if(this.byId.has(event.id))add("duplicate_causal_event",event.id,"Duplicate causal event "+event.id);
      this.byId.set(event.id,event);
      if(event.sourceChapter>chapter)add("invalid_event_timeline",event.id,"Event evidence is from a future chapter.");
      if(new Set(event.participants).size!==event.participants.length)add("duplicate_event_participant",event.id,"Duplicate event participant.");
      for(const id of event.participants) {
        const entity=known.get(id);
        if(!entity||entity.sourceChapter>event.sourceChapter)add("unknown_event_participant",event.id,"Unknown or future participant "+id);
        const bucket=this.byParticipant.get(id);
        if(bucket)bucket.push(event);else this.byParticipant.set(id,[event]);
      }
    }
    const indegree=new Map<string,number>(), outgoing=new Map<string,string[]>();
    for(const event of this.byId.values()) {
      const seen=new Set<string>();
      for(const edge of event.causes) {
        if(seen.has(edge.eventId)){add("duplicate_causal_edge",event.id,"Duplicate causal edge.");continue;}
        seen.add(edge.eventId);
        const cause=this.byId.get(edge.eventId);
        if(!cause||cause.sourceChapter>event.sourceChapter){add("invalid_causal_edge",event.id,"Unknown or future cause "+edge.eventId);continue;}
        const children=outgoing.get(edge.eventId);
        if(children)children.push(event.id);else outgoing.set(edge.eventId,[event.id]);
        indegree.set(event.id,(indegree.get(event.id)??0)+1);
      }
    }
    const ready=[...this.byId.keys()].filter(id=>!indegree.get(id));
    for(let i=0;i<ready.length;i++)for(const id of outgoing.get(ready[i]!)??[]) {
      const count=indegree.get(id)!-1;indegree.set(id,count);
      if(!count)ready.push(id);
    }
    if(ready.length!==this.byId.size) add("causal_cycle", [...indegree].find(([,n])=>n>0)![0],"Causal events must form an acyclic graph.");
  }
  participantEvents(id:string,chapter:number):CausalEvent[] {
    return (this.byParticipant.get(id)??[]).filter(event=>event.sourceChapter<=chapter);
  }
  /** Breadth-first, bounded, deterministic traversal of recorded prerequisites. */
  ancestors(ids:readonly string[],chapter:number,limit=100):CausalEvent[] {
    if(this.issues.length)throw new Error(this.issues[0]!.message);
    const queue=[...new Set(ids)],seen=new Set(queue),result:CausalEvent[]=[];
    for(let i=0;i<queue.length&&result.length<limit;i++) {
      const event=this.byId.get(queue[i]!);
      if(!event||event.sourceChapter>chapter)continue;
      result.push(event);
      for(const edge of event.causes)if(!seen.has(edge.eventId)){seen.add(edge.eventId);queue.push(edge.eventId);}
    }
    return result;
  }
}

/** Only exact passages from the authoritative manuscript may establish event/edge evidence. */
export function verifyCausalEvidence(events:readonly CausalEventInput[],content:string):void {
  for(const event of events) {
    if(!content.includes(event.evidence)||event.causes.some(edge=>!content.includes(edge.evidence)))
      throw Object.assign(new Error("Missing causal evidence for "+event.id),{code:"CAUSAL_EVIDENCE_MISSING"});
  }
}
