import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "../state/state-reducer.js";
import { StoryFactGraph, StoryIdentityIndex, verifyEntityEvidence } from "../state/story-identity.js";
import { loadRuntimeStateSnapshot, saveRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import { validateRuntimeState } from "../state/state-validator.js";
import type { RuntimeStateDelta, StoryEntityInput } from "../models/runtime-state.js";

const snapshot: RuntimeStateSnapshot = {
  manifest:{schemaVersion:2,language:"zh",lastAppliedChapter:0,projectionVersion:1},
  currentState:{chapter:0,facts:[]},hooks:{hooks:[]},chapterSummaries:{rows:[]},
};
const delta = (chapter:number, changes: Partial<RuntimeStateDelta> = {}):RuntimeStateDelta => ({
  chapter,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],...changes,
});
const lin:StoryEntityInput={id:"lin-1",kind:"character",name:"林月",evidence:"林月走进书房。",aliases:[]};
const mentor:StoryEntityInput={id:"mentor",kind:"character",name:"周衍",evidence:"周衍是她的导师。",aliases:[]};
const relation={subject:"林月",subjectId:"lin-1",predicate:"导师",object:"周衍",objectEntityId:"mentor"};
it("persists identity, exact aliases and directional temporal relationships through chapter snapshots",async()=>{
  const root=await mkdtemp(join(tmpdir(),"story-identity-"));
  try {
    const first=applyRuntimeStateDelta({snapshot,delta:delta(1,{entityOps:[lin,mentor],factOps:{upsert:[relation],expire:[]}})});
    const alias={name:"小月",evidence:"林月告诉周衍，她的小名是小月。"};
    const second=applyRuntimeStateDelta({snapshot:first,delta:delta(2,{entityOps:[{...lin,aliases:[alias]}],factOps:{upsert:[{...relation,subject:"小月"}],expire:[]}})});
    expect(second.currentState.facts).toHaveLength(1);
    const third=applyRuntimeStateDelta({snapshot:second,delta:delta(3,{factOps:{upsert:[],expire:[{...relation,subject:"小月"}]}})});
    await saveRuntimeStateSnapshot(root,third);
    const restored=await loadRuntimeStateSnapshot(root);
    expect(restored).toEqual(third);
    const graph=new StoryFactGraph(restored.currentState);
    expect(graph.identities.resolve("小月",1)).toEqual([]);
    expect(graph.identities.resolve("小月",2).map(e=>e.id)).toEqual(["lin-1"]);
    expect(graph.relations("lin-1",1)).toMatchObject([{...relation,sourceChapter:1,validUntilChapter:2}]);
    expect(graph.relations("mentor",2,"incoming")).toHaveLength(1);
    expect(graph.relations("lin-1",3)).toEqual([]);
  }finally{await rm(root,{recursive:true,force:true});}
});
it("rejects ambiguous names and forged identity references without merging homonyms",()=>{
  const other={...lin,id:"lin-2",evidence:"另一位林月来了。"};
  const first=applyRuntimeStateDelta({snapshot,delta:delta(1,{entityOps:[lin,other]})});
  const upsert=(subjectId?:string)=>delta(2,{factOps:{upsert:[{subject:"林月",subjectId,predicate:"位置",object:"书房"}],expire:[]}});
  expect(()=>applyRuntimeStateDelta({snapshot:first,delta:upsert()})).toThrow(/Ambiguous/);
  expect(()=>applyRuntimeStateDelta({snapshot:first,delta:upsert("unknown")})).toThrow(/mismatched/);
  const second=applyRuntimeStateDelta({snapshot:first,delta:upsert("lin-2")});
  expect(second.currentState.facts[0]?.subjectId).toBe("lin-2");
  expect(new StoryIdentityIndex(second.currentState.entities).resolve("林月",2)).toHaveLength(2);
  expect(()=>applyRuntimeStateDelta({snapshot:second,delta:delta(3,{entityOps:[{...lin,name:"他人"}]})})).toThrow(/Cannot replace/);
});
it("does not fabricate alias evidence or retroactively attach legacy name facts",()=>{
  expect(()=>verifyEntityEvidence([lin],[],"没有这个人物")).toThrow(/source passage/);
  expect(()=>verifyEntityEvidence([{...lin,aliases:[{name:"小月",evidence:"没有别名"}]}],[],"林月走进书房。没有别名")).toThrow(/Alias evidence/);
  expect(()=>verifyEntityEvidence([lin],[],lin.evidence)).not.toThrow();
  const first=applyRuntimeStateDelta({snapshot,delta:delta(1,{factOps:{upsert:[{subject:"林月",predicate:"位置",object:"门外"}],expire:[]}})});
  const second=applyRuntimeStateDelta({snapshot:first,delta:delta(2,{entityOps:[lin],factOps:{upsert:[{subject:"林月",predicate:"位置",object:"书房"}],expire:[]}})});
  expect(second.currentState.facts.every(fact=>!fact.subjectId)).toBe(true);
  expect(second.currentState.facts.find(f=>f.object==="门外")?.validUntilChapter).toBe(1);
});
it("replaces multiple same-chapter values without impossible negative validity intervals",()=>{
  const first=applyRuntimeStateDelta({snapshot,delta:delta(1,{factOps:{upsert:[{subject:"Lin",predicate:"location",object:"a"},{subject:"Lin",predicate:"location",object:"b"}],expire:[]}})});
  expect(first.currentState.facts).toMatchObject([{object:"b",validFromChapter:1,validUntilChapter:null}]);
  const next=applyRuntimeStateDelta({snapshot:first,allowReapply:true,delta:delta(1,{factOps:{upsert:[{subject:"Lin",predicate:"location",object:"c"}],expire:[]}})});
  expect(next.currentState.facts).toMatchObject([{object:"c",validFromChapter:1,validUntilChapter:null}]);
});
it("reports dangling graph references when loading a persisted snapshot",()=>{
  const invalid={...snapshot,currentState:{chapter:0,facts:[{subject:"林月",subjectId:"missing",predicate:"位置",object:"家",validFromChapter:0,validUntilChapter:null,sourceChapter:0}]}};
  expect(validateRuntimeState(invalid).map(issue=>issue.code)).toContain("invalid_fact_entity_reference");
});
