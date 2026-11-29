import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GoalStore, type GoalPlan, type GoalNode } from "../harness/goal-store.js";

const node = (id: string, dependsOn: string[] = []): GoalNode => ({
  id,dependsOn,capabilityId:"workspace",actionId:"inspect_work",risk:"read",parameters:{workId:"story"},
  inputs:[],acceptance:"Evidence verified",maxAttempts:2,timeoutMs:30_000,
});
const plan = (nodes = [node("research"),node("review",["research"])]): GoalPlan => ({
  id:"goal-1",goal:"Inspect and review story",profileId:"workspace-default",workId:"story",maxDurationMs:600_000,nodes,
});

it("persists approval, dependencies, attempts and receipts across connections", async () => {
  const root = await mkdtemp(join(tmpdir(),"goal-store-"));
  const path = join(root,"goals.db");
  let store = new GoalStore(path);
  try {
    expect(store.create(plan()).status).toBe("draft");
    expect(store.claimNext("goal-1")).toBeUndefined();
    store.approve("goal-1");
    const first=store.claimNext("goal-1")!;
    expect(first.node.id).toBe("research");
    const other=new GoalStore(path);
    try { expect(other.claimNext("goal-1")).toBeUndefined(); } finally { other.close(); }
    store.close();
    store=new GoalStore(path);
    expect(store.claimNext("goal-1")).toBeUndefined();
    expect(()=>store.commit("goal-1","research",first.attemptId,"no receipt")).toThrow();
    const receipt={episodeId:first.episodeId,actionExecutionId:"action-1",summary:"Evidence retained",artifacts:[]};
    store.recordReceipt("goal-1","research",first.attemptId,receipt);
    store.close();
    store=new GoalStore(path);
    expect(store.require("goal-1").tasks[0]?.receipt).toEqual(receipt);
    store.commit("goal-1","research",first.attemptId,"Verified original evidence");
    const second=store.claimNext("goal-1")!;
    expect(second.node.id).toBe("review");
    store.recordReceipt("goal-1","review",second.attemptId,{...receipt,episodeId:second.episodeId});
    store.commit("goal-1","review",second.attemptId,"Review accepted");
    expect(store.require("goal-1").status).toBe("completed");
    expect(store.claimNext("goal-1")).toBeUndefined();
  } finally {store.close();await rm(root,{recursive:true,force:true});}
});

it("rejects cycles, unknown dependencies and stale attempt receipts; never retries ambiguously",()=>{
  const store=new GoalStore(":memory:");
  try {
    expect(()=>store.create(plan([node("a",["b"]),node("b",["a"])]))).toThrow(/cycle/);
    expect(()=>store.create(plan([node("a",["missing"])]))).toThrow(/Dependencies/);
    store.create(plan([node("a")]));
    store.approve("goal-1");
    const attempt=store.claimNext("goal-1")!;
    store.pause("goal-1","a",attempt.attemptId,"Unknown outcome");
    expect(store.claimNext("goal-1")).toBeUndefined();
    expect(()=>store.resume("goal-1")).toThrow();
    store.retryReconciled("goal-1","a",attempt.attemptId,"Host confirmed the operation never committed");
    const retry=store.claimNext("goal-1")!;
    expect(retry.attemptId).not.toBe(attempt.attemptId);
    expect(()=>store.recordReceipt("goal-1","a",attempt.attemptId,{episodeId:attempt.episodeId,actionExecutionId:"old",summary:"stale",artifacts:[]})).toThrow();
    store.recordReceipt("goal-1","a",retry.attemptId,{episodeId:retry.episodeId,actionExecutionId:"new",summary:"retained",artifacts:[]});
    store.pause("goal-1","a",retry.attemptId,"Verification interrupted");
    expect(()=>store.retryReconciled("goal-1","a",retry.attemptId,"Retry")).toThrow();
    store.commit("goal-1","a",retry.attemptId,"Recovered and verified receipt");
    expect(store.require("goal-1").status).toBe("completed");
  } finally {store.close();}
});

it("enforces the goal deadline and rejects cancellation of an unresolved in-flight task",()=>{
  const store=new GoalStore(":memory:");
  try {
    store.create(plan());
    store.approve("goal-1",100);
    expect(store.claimNext("goal-1",600_100)).toBeUndefined();
    expect(store.require("goal-1").status).toBe("paused");
    store.cancel("goal-1");
    expect(store.require("goal-1").status).toBe("cancelled");
    const other={...plan(),id:"goal-2"};
    store.create(other);
    store.approve(other.id);
    store.claimNext(other.id);
    expect(()=>store.cancel(other.id)).toThrow();
  } finally {store.close();}
});
