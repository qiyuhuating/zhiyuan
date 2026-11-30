import {describe,it,expect} from "vitest";
import {epistemicAt,localKnowledge,verifyEpistemicEvidence,epistemicIssues,checkPreexistingKnowledge,assertPreexistingKnowledge} from "../state/epistemic-ledger.js";
import {applyRuntimeStateDelta,type RuntimeStateSnapshot} from "../state/state-reducer.js";
import type {EpistemicInput,RuntimeStateDelta,StoryEntity} from "../models/runtime-state.js";

const alice={id:"alice",kind:"character",name:"Alice",evidence:"Alice",sourceChapter:1,aliases:[]} satisfies StoryEntity;
const bob={id:"bob",kind:"character",name:"Bob",evidence:"Bob",sourceChapter:1,aliases:[]} satisfies StoryEntity;
const holder={kind:"character",entityId:"alice"} as const;
const reader={kind:"reader"} as const;
const evidence="Alice had not heard that the key was gone.";
const first={holder,proposition:"The key is gone.",stance:"unaware",evidence} satisfies EpistemicInput;
const second={holder,proposition:first.proposition,stance:"suspects",evidence:"Alice suspected the key was gone."} satisfies EpistemicInput;
const third={holder,proposition:first.proposition,stance:"knows",evidence:"Alice saw the empty hook."} satisfies EpistemicInput;
const other={holder:{kind:"character",entityId:"bob"},proposition:"The key is under the mat.",stance:"believes",evidence:"Bob believed the key was under the mat."} satisfies EpistemicInput;
const disclosed={holder:reader,proposition:first.proposition,stance:"knows",evidence:"The key was gone."} satisfies EpistemicInput;
const baseline:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:"en",lastAppliedChapter:1,projectionVersion:1},
  currentState:{chapter:1,facts:[],entities:[alice,bob]},hooks:{hooks:[]},chapterSummaries:{rows:[]}};
const delta=(chapter:number,epistemicOps?:EpistemicInput[]):RuntimeStateDelta=>({chapter,epistemicOps,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]});

describe("epistemic ledger",()=>{
  it("isolates each holder, hides explicit ignorance and evidence, and preserves temporal changes",()=>{
    const state=applyRuntimeStateDelta({snapshot:baseline,delta:delta(2,[first,other,disclosed])});
    const next=applyRuntimeStateDelta({snapshot:state,delta:delta(3,[second,third])});
    const records=next.currentState.epistemic!;
    expect(localKnowledge(records,holder,2)).toEqual([]);
    expect(localKnowledge(records,holder,3)).toEqual([{proposition:first.proposition,stance:"knows"}]);
    expect(localKnowledge(records,reader,3)).toEqual([{proposition:first.proposition,stance:"knows"}]);
    expect(localKnowledge(records,other.holder,3)).toEqual([{proposition:other.proposition,stance:"believes"}]);
    expect(epistemicAt(records,2).find(r=>r.holder.kind==="character"&&r.holder.entityId==="alice")?.stance).toBe("unaware");
    expect(next.currentState.facts).toEqual([]);
    expect(baseline.currentState.epistemic).toBeUndefined();
    expect(applyRuntimeStateDelta({snapshot:next,delta:delta(4)}).currentState.epistemic).toEqual(records);
    const replay=applyRuntimeStateDelta({snapshot:next,delta:delta(3,[second]),allowReapply:true});
    expect(localKnowledge(replay.currentState.epistemic!,holder,3)).toEqual([{proposition:first.proposition,stance:"suspects"}]);
  });
  it("blocks only exact, explicitly contradicted pre-chapter assumptions",()=>{
    const records=[{...first,sourceChapter:2},{...third,sourceChapter:4},{...other,sourceChapter:2}];
    const assumption={entityId:"alice",proposition:first.proposition};
    expect(checkPreexistingKnowledge(records,3,[assumption])).toEqual([{...assumption,sourceChapter:2,evidence}]);
    expect(()=>assertPreexistingKnowledge(records,3,[assumption])).toThrow(/explicit ignorance/);
    expect(checkPreexistingKnowledge(records,1,[assumption])).toEqual([]);
    expect(checkPreexistingKnowledge(records,4,[assumption])).toEqual([]);
    expect(checkPreexistingKnowledge(records,3,[{...assumption,proposition:"Some unrecorded proposition"}])).toEqual([]);
    expect(checkPreexistingKnowledge(records,3,[{...assumption,entityId:"bob"}])).toEqual([]);
    expect(checkPreexistingKnowledge([{...second,sourceChapter:3}],3,[assumption])).toEqual([]);
  });
  it("resolves registered paraphrases by stable id without merging ambiguous wording or leaking future aliases",()=>{
    const id="missing-key";
    const records=[
      {...first,propositionId:id,sourceChapter:2},
      {...disclosed,propositionId:id,proposition:"The key has disappeared.",sourceChapter:3},
      {...third,propositionId:id,proposition:"The key has disappeared.",sourceChapter:4},
    ];
    const paraphrase={entityId:"alice",proposition:"The key has disappeared.",propositionId:id};
    expect(checkPreexistingKnowledge(records,3,[paraphrase])).toHaveLength(1);
    expect(()=>assertPreexistingKnowledge(records,2,[paraphrase])).toThrow(/documented wordings/);
    expect(()=>assertPreexistingKnowledge(records,3,[paraphrase])).toThrow(/explicit ignorance/);
    expect(checkPreexistingKnowledge(records,4,[paraphrase])).toEqual([]);
    expect(epistemicAt(records,4).filter(r=>r.holder.kind==="character")).toHaveLength(1);
    expect(localKnowledge(records,holder,3)).toEqual([]);
    expect(localKnowledge(records,holder,4)).toEqual([{proposition:paraphrase.proposition,stance:"knows"}]);
    expect(()=>assertPreexistingKnowledge(records,3,[{...paraphrase,propositionId:"invented"}])).toThrow(/documented wordings/);
    const ambiguous=[...records,{...other,proposition:first.proposition,propositionId:"different-key",sourceChapter:2}];
    expect(checkPreexistingKnowledge(ambiguous,3,[{entityId:"alice",proposition:first.proposition}])).toEqual([]);
    expect(checkPreexistingKnowledge(ambiguous,3,[{entityId:"alice",proposition:first.proposition,propositionId:id}])).toHaveLength(1);
  });
  it("preserves acquisition provenance through atomic state application and rejects missing or future sources",()=>{
    const acquired={...third,propositionId:"missing-key",acquisition:{mode:"told" as const,eventId:"conversation",fromEntityId:"bob"}};
    const event={id:"conversation",description:"Bob tells Alice",evidence:"Bob told Alice the key was gone.",participants:["alice","bob"],causes:[]};
    const next=applyRuntimeStateDelta({snapshot:baseline,delta:{...delta(2,[acquired]),eventOps:[event]}});
    expect(next.currentState.epistemic?.[0]?.acquisition).toEqual(acquired.acquisition);
    expect(next.currentState.events?.[0]?.id).toBe("conversation");
    expect(next.currentState.facts).toEqual([]);
    expect(()=>applyRuntimeStateDelta({snapshot:baseline,delta:delta(2,[acquired])})).toThrow(/epistemic_invalid_acquisition_event/);
    expect(epistemicIssues([{...acquired,sourceChapter:2}],[alice,bob],2,[{...event,sourceChapter:3}]).map(i=>i.code)).toContain("epistemic_invalid_acquisition_event");
    expect(()=>applyRuntimeStateDelta({snapshot:baseline,delta:{...delta(2,[{...acquired,acquisition:{...acquired.acquisition,fromEntityId:"unknown"}}]),eventOps:[event]}})).toThrow(/epistemic_invalid_acquisition_source/);
    expect(()=>applyRuntimeStateDelta({snapshot:baseline,delta:{...delta(2,[{...acquired,stance:"unaware"}]),eventOps:[event]}})).toThrow(/epistemic_unaware_acquisition/);
  });
  it("requires exact manuscript evidence and existing character IDs, rejects future entries",()=>{
    expect(()=>verifyEpistemicEvidence([first],[alice,bob],evidence)).not.toThrow();
    expect(()=>verifyEpistemicEvidence([first],[alice,bob],"The key was gone.")).toThrow(/exact passage/);
    expect(()=>verifyEpistemicEvidence([first],[bob],evidence)).toThrow(/character ID/);
    expect(epistemicIssues([{...first,sourceChapter:4}],[alice],3).map(i=>i.code)).toContain("epistemic_future_record");
    expect(()=>applyRuntimeStateDelta({snapshot:baseline,delta:delta(2,[{...first,holder:{kind:"character",entityId:"unknown"}}])})).toThrow(/epistemic_invalid_holder/);
  });
});
