import { CreativeEpisodeStore, CreativeHarnessRuntime, GoalPlanSchema, GoalRuntime, GoalStore, PipelineRunner, buildProductionCapabilityRegistry, createBuiltInWorkProfileRegistry, createGoalSemanticVerifier, loadWorkManifest, proposeGoalReplan, type GoalPlan, type PipelineConfig } from "@actalk/inkos-core";
import { join } from "node:path";
import { ApiError } from "./errors.js";
import type { Hono } from "hono";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerGoalRoutes(app:Hono,root:string,pipeline:StudioPipelineContext) {
  const {loadCurrentProjectConfig,buildPipelineConfig}=pipeline;

  // Goals are proposed by Pi, but only the trusted Studio HTTP surface may approve or run them.
  const activeGoals = new Map<string, AbortController>();
  const openGoals = () => new GoalStore(join(root, ".inkos", "goals.sqlite"));
  async function withGoals<T>(operation: (store: GoalStore) => T | Promise<T>): Promise<T> {
    const store = openGoals();
    try { return await operation(store); } finally { store.close(); }
  }
  async function withGoalRuntime<T>(store: GoalStore, plan: GoalPlan, operation: (runtime: GoalRuntime, config:PipelineConfig) => T | Promise<T>,requireApiKey=true): Promise<T> {
    const work = plan.workId ? await loadWorkManifest(root, plan.workId) : null;
    const profiles = createBuiltInWorkProfileRegistry(root);
    if (work && work.profileId !== plan.profileId) throw new ApiError(409,"GOAL_PROFILE_CHANGED","Work profile changed.");
    const projectConfig=await loadCurrentProjectConfig({requireApiKey});
    const config=await buildPipelineConfig({bookIdForSettings:plan.workId ?? undefined,currentConfig:projectConfig});
    const pipeline = new PipelineRunner(config);
    const registry = buildProductionCapabilityRegistry({
      pipeline, projectRoot: root, sessionId: plan.sessionId ?? plan.id, profileId: plan.profileId,
      work, language: projectConfig.language, playWorldExists:false,
      sameSessionProposal:false, allowSystemFileRead:false,
    });
    const episodes = new CreativeEpisodeStore(join(root,".inkos","harness.sqlite"));
    try { return await operation(new GoalRuntime(store,new CreativeHarnessRuntime(root,registry,profiles,episodes)),config); }
    finally { episodes.close(); }
  }
  app.get("/api/v1/goals", async c => {
    const sessionId=c.req.query("sessionId");
    if (!sessionId) throw new ApiError(400,"GOAL_SESSION_REQUIRED","Session required.");
    return c.json({goals:await withGoals(store=>store.list(sessionId))});
  });
  app.post("/api/v1/goals/:id/approve", async c => {
    const id=c.req.param("id");
    const parsed=GoalPlanSchema.safeParse(await c.req.json());
    if(!parsed.success)throw new ApiError(400,"GOAL_INVALID_PLAN","Invalid goal approval payload.");
    const expectedPlan=parsed.data;
    if (expectedPlan.id!==id) throw new ApiError(409,"GOAL_PLAN_MISMATCH","Review the current plan.");
    return c.json(await withGoals(store=>withGoalRuntime(store,store.require(id).plan,runtime=>runtime.approve(id,expectedPlan),false)));
  });
  app.post("/api/v1/goals/:id/run", async c => {
    const id=c.req.param("id");
    if (activeGoals.has(id)) throw new ApiError(409,"GOAL_ALREADY_RUNNING","Goal is already running.");
    const controller = new AbortController();
    activeGoals.set(id, controller);
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
    try {
      return c.json(await withGoals(async store=>{
        const initial=store.require(id);
        if (initial.status!=="approved") throw new ApiError(409,"GOAL_NOT_APPROVED","Approve or resume this goal first.");
        return withGoalRuntime(store,initial.plan,async (runtime,config)=>{
          const verifyGoal=createGoalSemanticVerifier(root,config.client,config.model);
          let snapshot=await runtime.run(id,verifyGoal,signal);
          // Automatically propose a new plan only after safe read recovery.
          // Receipt-bearing or ambiguous writes remain paused for reconciliation.
          if(snapshot.status==="paused" && !signal.aborted){
            const interrupted=snapshot.tasks.filter(t=>t.status==="paused");
            const safe=interrupted.length>0&&interrupted.every(t=>!t.receipt&&snapshot.plan.nodes.some(n=>n.id===t.id&&n.risk==="read"&&t.attempts<n.maxAttempts));
            if(safe&&snapshot.plan.sessionId&&snapshot.deadline!==null&&snapshot.deadline>Date.now()){
              try {
                for(const task of interrupted) await runtime.recover(id,task.id,verifyGoal,signal);
                snapshot=await runtime.replan(id,s=>proposeGoalReplan(root,config.client,config.model,s,signal),signal);
              } catch(error) { console.warn("Goal replan unavailable",id,error instanceof Error?error.message:String(error));snapshot=store.require(id); }
            }
          }
          return snapshot;
        });
      }));
    } finally { activeGoals.delete(id); }
  });
  app.post("/api/v1/goals/:id/pause", async c=>c.json(await withGoals(store=>{
    const id=c.req.param("id");
    const snapshot=store.requestPause(id);
    activeGoals.get(id)?.abort(new Error("Goal paused by the host"));
    return snapshot;
  })));
  app.post("/api/v1/goals/:id/resume", async c=>c.json(await withGoals(store=>{
    const id=c.req.param("id");
    if (activeGoals.has(id)) throw new ApiError(409,"GOAL_ACTIVE","Wait for active goal execution.");
    store.resume(id); return store.require(id);
  })));
  app.post("/api/v1/goals/:id/replan",async c=>{
    const id=c.req.param("id");
    if(activeGoals.has(id))throw new ApiError(409,"GOAL_ACTIVE","Wait for active goal execution.");
    const controller = new AbortController();
    activeGoals.set(id, controller);
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
    try{return c.json(await withGoals(store=>withGoalRuntime(store,store.require(id).plan,(runtime,config)=>runtime.replan(id,s=>proposeGoalReplan(root,config.client,config.model,s,signal),signal))));}
    finally{activeGoals.delete(id);}
  });
  app.post("/api/v1/goals/:id/cancel", async c=>{
    const id=c.req.param("id");
    const body=await c.req.text();
    let abandonUnresolved=false;
    if (body) {
      let parsed:unknown;
      try { parsed=JSON.parse(body); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new ApiError(400,"GOAL_INVALID_CANCEL","Invalid cancellation acknowledgement.");
      }
      if (!parsed || typeof parsed!=="object" || !("abandonUnresolved" in parsed) || typeof parsed.abandonUnresolved!=="boolean") throw new ApiError(400,"GOAL_INVALID_CANCEL","Invalid cancellation acknowledgement.");
      abandonUnresolved=parsed.abandonUnresolved;
    }
    return c.json(await withGoals(store=>{
      if (activeGoals.has(id)) throw new ApiError(409,"GOAL_ACTIVE","Pause the goal and wait for active tasks before cancelling.");
      store.cancel(id,abandonUnresolved); return store.require(id);
    }));
  });
  app.post("/api/v1/goals/:id/recover/:nodeId", async c=>{
    const id=c.req.param("id"), nodeId=c.req.param("nodeId");
    if (activeGoals.has(id)) throw new ApiError(409,"GOAL_ACTIVE","Goal has active execution.");
    const controller = new AbortController();
    activeGoals.set(id, controller);
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
    try { return c.json(await withGoals(store=>withGoalRuntime(store,store.require(id).plan,(runtime,config)=>runtime.recover(id,nodeId,createGoalSemanticVerifier(root,config.client,config.model),signal)))); }
    finally { activeGoals.delete(id); }
  });
}
