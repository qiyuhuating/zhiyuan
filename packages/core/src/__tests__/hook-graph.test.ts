import { expect,it } from "vitest";
import type { HookRecord,RuntimeStateDelta } from "../models/runtime-state.js";
import { HookDependencyIndex } from "../state/hook-graph.js";
import { applyRuntimeStateDelta,type RuntimeStateSnapshot } from "../state/state-reducer.js";
import { arbitrateRuntimeStateDeltaHooks } from "../utils/hook-arbiter.js";
import { buildGovernedHookWorkingSet } from "../utils/governed-working-set.js";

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
