import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CapabilityRegistry, CreativeEpisodeStore, CreativeHarnessRuntime, createBuiltInWorkProfileRegistry, createInitialWorkManifestWrite, createReplaceWorkArtifactTool, loadWorkManifest } from "../harness/index.js";
import { GoalStore, type GoalPlan } from "../harness/goal-store.js";
import { GoalRuntime } from "../harness/goal-runtime.js";
import { actionTool, registerToolCapability } from "../harness/tool-capability.js";
import { createReadTool } from "../agent/agent-tools.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { readArtifactRevision } from "../harness/artifact-reader.js";

it("executes an approved dependency graph and recovers a committed write without replay", async () => {
  const root=await mkdtemp(join(tmpdir(),"goal-runtime-"));
  const path=join(root,".inkos","harness.sqlite");
  let goals:GoalStore|undefined;
  let episodes:CreativeEpisodeStore|undefined;
  try {
    const writes=[{relativePath:"works/script/source/script.md",content:"# Original\n"}];
    const initial=createInitialWorkManifestWrite({workId:"script",title:"Script",profileId:"script",language:"en",writes});
    await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
    const work=await loadWorkManifest(root,"script");
    const artifact=work.artifacts[0]!;
    const revisionId=artifact.currentRevisionId!;
    const input={workId:"script",artifactId:artifact.id,revisionId};
    const registry=new CapabilityRegistry();
    registerToolCapability(registry,"workspace","Workspace",[
      actionTool(createReadTool(root,{workId:"script"}),"read"),
      actionTool(createReplaceWorkArtifactTool(root,"script"),"recoverable-write"),
    ]);
    goals=new GoalStore(path);
    episodes=new CreativeEpisodeStore(path);
    const makeRuntime=()=>new GoalRuntime(goals!,new CreativeHarnessRuntime(root,registry,createBuiltInWorkProfileRegistry(),episodes!));
    const base={capabilityId:"workspace",inputs:[input],acceptance:"Verify registered evidence",maxAttempts:2,timeoutMs:30_000};
    const plan:GoalPlan={
      id:"goal-flow",goal:"Read and revise the manuscript",profileId:"script",workId:"script",maxDurationMs:60_000,
      nodes:[
        {...base,id:"read",dependsOn:[],actionId:"read",risk:"read",parameters:{artifactId:artifact.id,revisionId}},
        {...base,id:"revise",dependsOn:["read"],actionId:"replace_work_artifact",risk:"recoverable-write",parameters:{artifactId:artifact.id,expectedRevisionId:revisionId,content:"# Revised\n"}},
      ],
    };
    goals.create(plan);
    let runtime=makeRuntime();
    runtime.approve(plan.id);
    await runtime.runNext(plan.id,async ({result})=>{
      expect(result.content).toContain("Original");
      return "Original registered source observed";
    });
    const failed=await runtime.runNext(plan.id,async ()=>{throw new Error("Verification interrupted");});
    expect(failed.status).toBe("paused");
    expect(failed.tasks[1]).toMatchObject({status:"paused",attempts:1,receipt:{artifacts:expect.any(Array)}});
    const committed=await loadWorkManifest(root,"script");
    const revisionCount=committed.artifacts[0]!.revisions.length;
    expect(revisionCount).toBe(2);
    goals.close();episodes.close();
    goals=new GoalStore(path);episodes=new CreativeEpisodeStore(path);runtime=makeRuntime();
    const recovered=await runtime.recover(plan.id,"revise",async ({result})=>{
      expect(result.artifacts).toHaveLength(1);
      const source=await readArtifactRevision({projectRoot:root,workId:"script",artifactId:artifact.id,revisionId:result.artifacts[0]!.revisionId});
      expect(source.bytes.toString("utf8")).toBe("# Revised\n");
      return "Committed revision checksum and text verified";
    });
    expect(recovered.status).toBe("completed");
    expect(recovered.tasks[1]?.attempts).toBe(1);
    expect((await loadWorkManifest(root,"script")).artifacts[0]!.revisions.length).toBe(revisionCount);
    const stale:GoalPlan={...plan,id:"goal-stale",nodes:[{...plan.nodes[1]!,dependsOn:[]}]};
    goals.create(stale);runtime.approve(stale.id);
    const rejected=await runtime.runNext(stale.id,async ()=>"Unexpected success");
    expect(rejected.status).toBe("paused");
    expect(rejected.tasks[0]?.receipt).toBeNull();
    expect(rejected.tasks[0]?.evidence).toContain("Goal input revision changed");
    expect((await loadWorkManifest(root,"script")).artifacts[0]!.revisions.length).toBe(revisionCount);
    const current=(await loadWorkManifest(root,"script")).artifacts[0]!.currentRevisionId!;
    const interrupted:GoalPlan={...plan,id:"goal-interrupted-read",sessionId:"session-replan",nodes:[plan.nodes[0]!]};
    goals.create(interrupted);runtime.approve(interrupted.id);
    const attempt=goals.claimNext(interrupted.id)!;
    const reset=await runtime.recover(interrupted.id,"read",async()=>"Unexpected receipt");
    expect(reset.status).toBe("paused");
    expect(reset.tasks[0]).toMatchObject({status:"pending",attempts:1,attemptId:null});
    const scope={sessionId:"session-replan",profileId:"script",workId:"script"};
    const revised={...interrupted.nodes[0]!,parameters:{artifactId:artifact.id,revisionId:current},inputs:[{...input,revisionId:current}]};
    expect(()=>goals!.revisePending(interrupted.id,[revised],{...scope,workId:"other"})).toThrow();
    const replan=goals.revisePending(interrupted.id,[revised],scope);
    expect(replan.status).toBe("draft");
    expect(goals.claimNext(interrupted.id)).toBeUndefined();
    expect(()=>runtime.approve(interrupted.id,interrupted)).toThrow(/Plan changed/);
    runtime.approve(interrupted.id,replan.plan);
    const done=await runtime.runNext(interrupted.id,async({result})=>{
      expect(result.content).toContain("Revised");
      return "Updated source verified";
    });
    expect(done.status).toBe("completed");
    expect(done.tasks[0]).toMatchObject({attempts:2,status:"committed"});
    expect(done.tasks[0]!.attemptId).not.toBe(attempt.attemptId);
    // A ready dependent must run as soon as a lane frees, not wait for a slow sibling.
    const parallel:GoalPlan={...interrupted,id:"goal-refill",nodes:[
      {...revised,id:"slow",dependsOn:[]},
      {...revised,id:"fast",dependsOn:[]},
      {...revised,id:"next",dependsOn:["fast"]},
    ]};
    goals.create(parallel);runtime.approve(parallel.id);
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const controller=new AbortController();
    const timeout=setTimeout(()=>{controller.abort(new Error("Refill stalled"));release();},3000);
    try {
      const result=await runtime.run(parallel.id,async({node})=>{
        if(node.id==="slow")await gate;
        if(node.id==="next")release();
        return "Verified";
      },controller.signal);
      expect(result.status).toBe("completed");
    } finally {clearTimeout(timeout);}

    const cancelled:GoalPlan={...interrupted,id:"goal-cancel",nodes:[{...revised,dependsOn:[]}]};
    goals.create(cancelled);runtime.approve(cancelled.id);
    const stop=new AbortController();
    const paused=await runtime.run(cancelled.id,async({signal})=>{
      stop.abort(new Error("Host pause"));
      expect(signal?.aborted).toBe(true);
      return "Must not commit after pause";
    },stop.signal);
    expect(paused.status).toBe("paused");
    expect(paused.tasks[0]).toMatchObject({status:"paused",attempts:1,receipt:{artifacts:expect.any(Array)}});
    const restored=await runtime.recover(cancelled.id,revised.id,async({signal})=>{
      expect(signal?.aborted).toBe(false);
      return "Reconciled retained receipt";
    });
    expect(restored.status).toBe("completed");
    expect(restored.tasks[0]?.attemptId).toBe(paused.tasks[0]?.attemptId);

  } finally { goals?.close();episodes?.close();await rm(root,{recursive:true,force:true}); }
});
