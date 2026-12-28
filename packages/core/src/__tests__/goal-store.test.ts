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

it("prioritizes ready tasks, isolates writes, and requires fresh approval for dynamic nodes",()=>{
  const store=new GoalStore(":memory:");
  try{
    const original={...plan([
      {...node("low"),priority:0},
      {...node("high"),priority:10},
      {...node("write",["high","low"]),risk:"recoverable-write" as const,priority:20},
    ]),sessionId:"session-one"};
    const draft=store.create(original);
    expect(store.list("session-one")).toHaveLength(1);
    expect(store.list("session-other")).toHaveLength(0);
    expect(store.claimNext(original.id)).toBeUndefined();
    store.approve(original.id,Date.now(),draft.plan);
    const high=store.claimNext(original.id,Date.now(),2)!;
    const low=store.claimNext(original.id,Date.now(),2)!;
    expect([high.node.id,low.node.id]).toEqual(["high","low"]);
    expect(store.claimNext(original.id,Date.now(),2)).toBeUndefined();
    store.requestPause(original.id);
    expect(store.claimNext(original.id,Date.now(),2)).toBeUndefined();
    expect(()=>store.appendDraftNodes(original.id,[node("new",["write"])],"session-one")).toThrow();
    for(const claim of [high,low]){
      store.recordReceipt(original.id,claim.node.id,claim.attemptId,{episodeId:claim.episodeId,actionExecutionId:"action-"+claim.node.id,summary:"Read",artifacts:[]});
      store.commit(original.id,claim.node.id,claim.attemptId,"Verified");
    }
    const extended=store.appendDraftNodes(original.id,[node("new",["write"])],"session-one");
    expect(extended.status).toBe("draft");
    expect(extended.tasks.filter(task=>task.status==="committed")).toHaveLength(2);
    expect(()=>store.approve(original.id,Date.now(),draft.plan)).toThrow(/Plan changed/);
    expect(store.claimNext(original.id)).toBeUndefined();
    store.approve(original.id,Date.now(),extended.plan);
    const write=store.claimNext(original.id,Date.now(),2)!;
    expect(write.node.id).toBe("write");
    expect(store.claimNext(original.id,Date.now(),2)).toBeUndefined();
    store.recordReceipt(original.id,"write",write.attemptId,{episodeId:write.episodeId,actionExecutionId:"action-write",summary:"Write",artifacts:[]});
    store.commit(original.id,"write",write.attemptId,"Verified");
    expect(store.claimNext(original.id,Date.now(),2)?.node.id).toBe("new");
  }finally{store.close();}
});


it("allows explicit abandonment of exhausted attempts without erasing receipts or permitting replay",()=>{
  const store=new GoalStore(":memory:");
  try {
    store.create(plan([{...node("a"),maxAttempts:1},node("b",["a"])]));
    store.approve("goal-1");
    const claim=store.claimNext("goal-1")!;
    store.recordReceipt("goal-1","a",claim.attemptId,{episodeId:claim.episodeId,actionExecutionId:"action-1",summary:"Retained",artifacts:[]});
    store.pause("goal-1","a",claim.attemptId,"Verification failed");
    expect(()=>store.cancel("goal-1")).toThrow(/acknowledgement/);
    store.cancel("goal-1",true);
    const snapshot=store.require("goal-1");
    expect(snapshot.status).toBe("cancelled");
    expect(snapshot.tasks[0]).toMatchObject({status:"cancelled",attempts:1,receipt:{summary:"Retained"},evidence:"Verification failed"});
    expect(snapshot.tasks[1]?.status).toBe("cancelled");
    expect(store.claimNext("goal-1")).toBeUndefined();
    expect(()=>store.commit("goal-1","a",claim.attemptId,"late verification")).toThrow();
  } finally {store.close();}
});
