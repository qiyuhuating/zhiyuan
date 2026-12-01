import { describe, expect, it } from "vitest";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "../state/state-reducer.js";
import { StoryCausalGraph, verifyCausalEvidence } from "../state/causal-graph.js";
import { type CausalEventInput, type RuntimeStateDelta, type EpistemicInput, type StoryEntity, type HookRecord } from "../models/runtime-state.js";
import { epistemicAt, localKnowledge, verifyEpistemicEvidence, epistemicIssues, checkPreexistingKnowledge, assertPreexistingKnowledge } from "../state/epistemic-ledger.js";
import { HookDependencyIndex } from "../state/hook-graph.js";
import { arbitrateRuntimeStateDeltaHooks } from "../utils/hook-arbiter.js";
import { buildGovernedHookWorkingSet } from "../utils/governed-working-set.js";

describe("runtime state reducer contract", () => {
  it("keeps advancement history when a hook is deferred and advances it on resolution", () => {
    const operations={chapter:1,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:["ledger"]},newHookCandidates:[]};
    const deferred=applyRuntimeStateDelta({snapshot:snapshot(),delta:operations});
    expect(deferred.hooks.hooks[0]).toMatchObject({status:"deferred",lastAdvancedChapter:0});
    const repeated=applyRuntimeStateDelta({snapshot:deferred,delta:{...operations,chapter:2}});
    expect(repeated.hooks).toEqual(deferred.hooks);
    const resolved=applyRuntimeStateDelta({snapshot:repeated,delta:{...operations,chapter:3,hookOps:{upsert:[],mention:[],resolve:["ledger"],defer:[]}}});
    expect(resolved.hooks.hooks[0]).toMatchObject({status:"resolved",lastAdvancedChapter:3});
  });

  it("applies facts, exact hook operations, and one chapter summary", () => {
    const next = applyRuntimeStateDelta({
      snapshot: snapshot(),
      delta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "Lin", predicate: "location", object: "archive" }], expire: [] },
        hookOps: { upsert: [], mention: ["ledger"], resolve: [], defer: [] },
        newHookCandidates: [],
        chapterSummary: {
          chapter: 1,
          title: "Archive",
          characters: "Lin",
          events: "Lin enters the archive.",
          stateChanges: "location changed",
          hookActivity: "ledger mentioned",
          mood: "tense",
          chapterType: "investigation",
        },
      },
    });

    expect({
      chapter: next.manifest.lastAppliedChapter,
      fact: next.currentState.facts[0]?.object,
      hookStatus: next.hooks.hooks[0]?.status,
      summaries: next.chapterSummaries.rows.map((row) => row.chapter),
    }).toEqual({ chapter: 1, fact: "archive", hookStatus: "open", summaries: [1] });
  });

  it("rejects replay unless the caller explicitly re-applies the chapter", () => {
    const current = { ...snapshot(), manifest: { ...snapshot().manifest, lastAppliedChapter: 1 } };
    const delta = {
      chapter: 1,
      factOps: { upsert: [], expire: [] },
      hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
      newHookCandidates: [],
    };
    expect(() => applyRuntimeStateDelta({ snapshot: current, delta })).toThrow(/goes backwards/);
    expect(applyRuntimeStateDelta({ snapshot: current, delta, allowReapply: true }).manifest.lastAppliedChapter).toBe(1);
  });

  it("rejects hook operations that do not name an existing canonical id", () => {
    expect(() => applyRuntimeStateDelta({
      snapshot: snapshot(),
      delta: {
        chapter: 1,
        factOps: { upsert: [], expire: [] },
        hookOps: { upsert: [], mention: [], resolve: ["unknown"], defer: [] },
        newHookCandidates: [],
      },
    })).toThrow(/unknown hook/);
  });
  it("preserves the input snapshot and validates newly normalized facts", () => {
    const initial = snapshot();
    const operations = {
      chapter: 1,
      factOps: { upsert: [{subject:"Lin",predicate:"location",object:"archive"}], expire: [] },
      hookOps: {upsert:[],mention:[],resolve:[],defer:[]},
      newHookCandidates: [],
    };
    const first = applyRuntimeStateDelta({snapshot:initial,delta:operations});
    const before = structuredClone(first);
    const second = applyRuntimeStateDelta({snapshot:first,delta:{...operations,chapter:2,factOps:{upsert:[{subject:"Lin",predicate:"location",object:"garden"}],expire:[]}}});
    expect(first).toEqual(before);
    expect(second.currentState.facts.find(f=>f.object==="archive")?.validUntilChapter).toBe(1);
    expect(()=>applyRuntimeStateDelta({snapshot:first,delta:{...operations,chapter:2,factOps:{upsert:[{subject:"Lin",predicate:"location",object:"   "}],expire:[]}}})).toThrow();
  });

});

function snapshot(): RuntimeStateSnapshot {
  return {
    manifest: { schemaVersion: 2, language: "en", lastAppliedChapter: 0, projectionVersion: 1 },
    currentState: { chapter: 0, facts: [] },
    hooks: { hooks: [{
      hookId: "ledger",
      startChapter: 0,
      type: "mystery",
      status: "open",
      lastAdvancedChapter: 0,
      expectedPayoff: "Reveal the ledger origin.",
      notes: "Unresolved.",
    }] },
    chapterSummaries: { rows: [] },
  };
}

describe('causal-graph',()=>{
const empty:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:"en",lastAppliedChapter:0,projectionVersion:1},currentState:{chapter:0,facts:[]},hooks:{hooks:[]},chapterSummaries:{rows:[]}};
const event=(id:string,causes:string[]=[]):CausalEventInput=>({id,description:id,evidence:id,participants:[],causes:causes.map(eventId=>({eventId,evidence:"because "+eventId}))});
const delta=(chapter:number,eventOps:CausalEventInput[]):RuntimeStateDelta=>({chapter,eventOps,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]});
it("retains evidence and resolves a multi-chapter causal chain without inventing edges",()=>{
  const first=applyRuntimeStateDelta({snapshot:empty,delta:delta(1,[event("storm")])});
  const second=applyRuntimeStateDelta({snapshot:first,delta:delta(2,[event("flood",["storm"])])});
  const third=applyRuntimeStateDelta({snapshot:second,delta:delta(3,[event("escape",["flood"])])});
  const graph=new StoryCausalGraph(third.currentState.events!,[],3);
  expect(graph.issues).toEqual([]);
  expect(graph.ancestors(["escape"],3).map(e=>e.id)).toEqual(["escape","flood","storm"]);
  expect(graph.ancestors(["escape"],2)).toEqual([]);
  expect(()=>verifyCausalEvidence([event("flood",["storm"])],"flood occurred because storm")).not.toThrow();
  expect(()=>verifyCausalEvidence([event("flood",["storm"])],"flood occurred")).toThrow(/Missing causal evidence/);
  expect(()=>applyRuntimeStateDelta({snapshot:third,allowReapply:true,delta:delta(3,[event("escape",["missing"])])})).toThrow(/invalid_causal_edge/);
  expect(()=>applyRuntimeStateDelta({snapshot:empty,delta:delta(1,[event("a",["b"]),event("b",["a"])])})).toThrow(/causal_cycle/);
});
});

describe('epistemic-ledger',()=>{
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
    const corrected=applyRuntimeStateDelta({snapshot:baseline,delta:delta(2,[{...third,stance:"believes",propositionId:id}])});
    const revised=applyRuntimeStateDelta({snapshot:corrected,delta:delta(3,[{...third,stance:"disbelieves",propositionId:id,evidence:"Alice discovered the key was still there."}])});
    expect(localKnowledge(revised.currentState.epistemic!,holder,2)).toEqual([{proposition:first.proposition,stance:"believes"}]);
    expect(localKnowledge(revised.currentState.epistemic!,holder,3)).toEqual([{proposition:first.proposition,stance:"disbelieves"}]);
    expect(revised.currentState.facts).toEqual([]);
    expect(checkPreexistingKnowledge(revised.currentState.epistemic!,3,[{entityId:"alice",proposition:first.proposition,propositionId:id}])).toEqual([]);
    expect(()=>assertPreexistingKnowledge(records,3,[{...paraphrase,propositionId:"invented"}])).toThrow(/documented wordings/);
    const ambiguous=[...records,{...other,proposition:first.proposition,propositionId:"different-key",sourceChapter:2}];
    expect(checkPreexistingKnowledge(ambiguous,3,[{entityId:"alice",proposition:first.proposition}])).toEqual([]);
    const ambiguousUntagged=[...ambiguous,{...first,sourceChapter:3}];
    expect(checkPreexistingKnowledge(ambiguousUntagged,3,[{entityId:"alice",proposition:first.proposition}])).toEqual([]);
    expect(checkPreexistingKnowledge(ambiguous,3,[{entityId:"alice",proposition:first.proposition,propositionId:id}])).toHaveLength(1);
    // A later ID registration must not reinterpret previously unidentified evidence.
    const historical=[{...first,sourceChapter:1},{...disclosed,propositionId:id,sourceChapter:2}];
    expect(checkPreexistingKnowledge(historical,2,[{entityId:"alice",proposition:first.proposition,propositionId:id}])).toEqual([]);
    expect(epistemicAt(historical,1)).toEqual([historical[0]]);
    // Once unambiguously bound, a later collision must not detach that record.
    const bound=[{...disclosed,propositionId:id,sourceChapter:1},{...first,sourceChapter:2},{...other,proposition:first.proposition,propositionId:"other-key",sourceChapter:3}];
    expect(checkPreexistingKnowledge(bound,3,[{entityId:"alice",proposition:first.proposition,propositionId:id}])).toHaveLength(1);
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
});

describe('hook-graph',()=>{
const hook=(hookId:string,dependsOn:string[]=[]):HookRecord=>({hookId,startChapter:1,lastAdvancedChapter:1,type:"mystery",status:"open",expectedPayoff:hookId,notes:"Evidence "+hookId,...(dependsOn.length?{dependsOn}: {})});
const snap=(hooks:HookRecord[]):RuntimeStateSnapshot=>({manifest:{schemaVersion:2,language:"en",lastAppliedChapter:1,projectionVersion:1},currentState:{chapter:1,facts:[]},hooks:{hooks},chapterSummaries:{rows:[]}});
const delta=(hookOps:Partial<RuntimeStateDelta["hookOps"]>):RuntimeStateDelta=>({chapter:2,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[],...hookOps},newHookCandidates:[]});

it("keeps explicit prerequisite order and rejects dangling and cyclic dependencies",()=>{
  const graph=new HookDependencyIndex([hook("payoff",["middle"]),hook("middle",["seed"]),hook("seed"),hook("unrelated")]);
  expect(graph.issues).toEqual([]);
  expect(graph.dependencyClosure(["payoff"]).map(h=>h.hookId)).toEqual(["seed","middle","payoff"]);
  expect(graph.blockedBy("payoff").map(h=>h.hookId)).toEqual(["middle"]);
  expect(new HookDependencyIndex([hook("a",["b"])]).issues[0]?.code).toBe("unknown_hook_dependency");
  expect(new HookDependencyIndex([hook("a",["b"]),hook("b",["a"])]).issues[0]?.code).toBe("hook_dependency_cycle");
});

it("blocks premature payoff, allows same-chapter prerequisite resolution and protects terminal history",()=>{
  const initial=snap([hook("seed"),hook("payoff",["seed"])]);
  expect(()=>applyRuntimeStateDelta({snapshot:initial,delta:delta({resolve:["payoff"]})})).toThrow(/Unresolved prerequisites/);
  const done=applyRuntimeStateDelta({snapshot:initial,delta:delta({resolve:["payoff","seed"]})});
  expect(done.hooks.hooks.every(h=>h.status==="resolved")).toBe(true);
  expect(()=>applyRuntimeStateDelta({snapshot:done,delta:{...delta({defer:["seed"]}),chapter:3}})).toThrow(/Cannot defer resolved/);
  expect(()=>applyRuntimeStateDelta({snapshot:initial,delta:delta({resolve:["seed"],defer:["seed"]})})).toThrow(/resolve and defer/);
  expect(()=>applyRuntimeStateDelta({snapshot:initial,delta:delta({mention:["missing"]})})).toThrow(/unknown hook/);
});

it("retains dependency fields and host-owned origin chapter across updates",()=>{
  const initial=snap([hook("seed"),{...hook("payoff",["seed"]),paysOffInArc:"Arc III"}]);
  const next=applyRuntimeStateDelta({snapshot:initial,delta:delta({upsert:[{...hook("payoff"),startChapter:0,status:"progressing",lastAdvancedChapter:2}]})});
  expect(next.hooks.hooks.find(h=>h.hookId==="payoff")).toMatchObject({startChapter:1,dependsOn:["seed"],paysOffInArc:"Arc III"});
  const result=arbitrateRuntimeStateDeltaHooks({hooks:initial.hooks.hooks,delta:{...delta({}),newHookCandidates:[{type:"mystery",expectedPayoff:"New question",notes:"Evidence",dependsOn:["seed"],paysOffInArc:"Arc IV"}]}});
  expect(result.resolvedDelta.hookOps.upsert[0]).toMatchObject({dependsOn:["seed"],paysOffInArc:"Arc IV"});
});

it("carries resolved prerequisites into the selected working set without unrelated hooks",()=>{
  const text=buildGovernedHookWorkingSet({hooks:[{...hook("seed"),status:"resolved"},hook("payoff",["seed"]),hook("unrelated")],language:"en",contextPackage:{chapter:2,selectedContext:[{source:"runtime/referenced_hook#payoff",reason:"Plan reference",excerpt:"payoff",protection:"protected"}]}});
  expect(text).toContain("seed");
  expect(text).toContain("resolved");
  expect(text).toContain("Prerequisites: seed");
  expect(text).not.toContain("unrelated");
});
});