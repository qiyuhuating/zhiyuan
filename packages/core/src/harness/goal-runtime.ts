import { Value } from "@sinclair/typebox/value";
import { ActionResultSchema, type ActionResult } from "./contracts.js";
import { GoalStore, GoalReceiptSchema, type GoalClaim, type GoalNode, type GoalPlan, type GoalSnapshot } from "./goal-store.js";
import { CreativeHarnessRuntime, assertGoalInputVersions, type HarnessEpisodeHandle } from "./runtime.js";
import { loadWorkManifest } from "./work-store.js";

export type GoalVerifier = (input: {
  plan: GoalPlan; node: GoalNode; result: ActionResult; signal?: AbortSignal;
}) => Promise<string>;

function goalError(message: string, code = "GOAL_EXECUTION_CONFLICT"): never {
  throw Object.assign(new Error(message), {code});
}

/** Executes only a host-approved, persisted task, with the ordinary capability and Work locks. */
export class GoalRuntime {
  constructor(readonly store: GoalStore, readonly runtime: CreativeHarnessRuntime) {}

  private validate(plan: GoalPlan, node: GoalNode): void {
    const profile = this.runtime.profiles.require(plan.profileId);
    if (!profile.capabilityIds.includes(node.capabilityId)) goalError("Capability is not available to the goal profile.");
    const {action} = this.runtime.capabilities.resolve(node.capabilityId,node.actionId);
    if (action.risk !== node.risk) goalError("Capability risk changed after planning.");
    Value.Decode(action.parameters,node.parameters);
    // A goal must not bypass the per-tool snapshot/commit contract. Until
    // those contracts are integrated, admit only same-Work locked writes.
    if (action.risk !== "read" && (action.risk === "destructive-write" || action.managesWorkLock ||
      !plan.workId || !node.inputs.length || node.inputs.some(input=>input.workId!==plan.workId))) {
      goalError("Goal action lacks a supported pinned Work mutation contract.","GOAL_MUTATION_CONTRACT_REQUIRED");
    }
  }

  /** A model may propose repairs to pending nodes; only the host can approve them. */
  async replan(id:string, propose:(snapshot:GoalSnapshot)=>Promise<{nodes:GoalNode[];reason:string}>,signal?:AbortSignal):Promise<GoalSnapshot> {
    const snapshot=this.store.require(id);
    if(snapshot.status!=="paused"||!snapshot.plan.sessionId||snapshot.tasks.some(task=>["running","verifying","paused"].includes(task.status)))
      return goalError("Replanning requires quiescent pending tasks; reconcile uncertain writes or receipts first.");
    signal?.throwIfAborted();
    const proposal=await propose(snapshot);
    signal?.throwIfAborted();
    for(const node of proposal.nodes) {
      const original=snapshot.plan.nodes.find(n=>n.id===node.id);
      if(!original||node.capabilityId!==original.capabilityId||node.actionId!==original.actionId||node.risk!==original.risk||
        node.maxAttempts!==original.maxAttempts||node.timeoutMs!==original.timeoutMs||node.acceptance!==original.acceptance)
        return goalError("Automatic replanning cannot expand the approved action or acceptance contract.");
      this.validate(snapshot.plan,node);
    }
    return this.store.revisePending(id,proposal.nodes,{sessionId:snapshot.plan.sessionId,profileId:snapshot.plan.profileId,workId:snapshot.plan.workId},snapshot,proposal.reason);
  }

  approve(id: string, expectedPlan?: GoalPlan): GoalSnapshot {
    const snapshot = this.store.require(id);
    for (const node of snapshot.plan.nodes) this.validate(snapshot.plan,node);
    return this.store.approve(id,Date.now(),expectedPlan??snapshot.plan);
  }

  async runNext(id: string, verify: GoalVerifier, signal?: AbortSignal, concurrency = 1): Promise<GoalSnapshot> {
    signal?.throwIfAborted();
    const claim = this.store.claimNext(id,Date.now(),concurrency);
    if (!claim) return this.store.require(id);
    const {plan,node,attemptId,episodeId} = claim;
    const timeout = AbortSignal.timeout(Math.max(1,claim.deadline-Date.now()));
    const taskSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
    let handle: HarnessEpisodeHandle | undefined;
    try {
      this.validate(plan,node);
      const work = plan.workId ? await loadWorkManifest(this.runtime.projectRoot,plan.workId) : null;
      handle = await this.runtime.startEpisodeAsync({profileId:plan.profileId,work,episodeId,mode:"goal",authorRequest:plan.goal});
      const result = await this.runtime.executeAction({
        handle,capabilityId:node.capabilityId,actionId:node.actionId,parameters:node.parameters,
        source:"explicit",confirmed:true,signal:taskSignal,expectedInputs:node.inputs,
      });
      const event = this.completedAction(claim);
      this.store.recordReceipt(id,node.id,attemptId,event.receipt);
      await this.runtime.finishEpisodeAsync(handle,"completed");
      handle = undefined;
      taskSignal.throwIfAborted();
      if (node.risk==="read") await assertGoalInputVersions(this.runtime.projectRoot,node.inputs);
      const evidence = await verify({plan,node,result,signal:taskSignal});
      taskSignal.throwIfAborted();
      this.store.commit(id,node.id,attemptId,evidence);
    } catch (error) {
      try {
        if (handle) await this.runtime.finishEpisodeAsync(handle,taskSignal.aborted?"cancelled":"failed");
      } finally {
        this.store.pause(id,node.id,attemptId,error instanceof Error?error.message:String(error));
      }
    }
    return this.store.require(id);
  }

  /** Refill each lane as it becomes free. The shared project admission queue
   * controls actual tool concurrency, including foreground and background work. */
  async run(id: string, verify: GoalVerifier, signal: AbortSignal, concurrency = 2): Promise<GoalSnapshot> {
    const lanes = Math.min(4,Math.max(1,concurrency));
    const worker = async () => {
      let snapshot = this.store.require(id);
      while (snapshot.status==="approved" && !signal.aborted) {
        const before = snapshot.tasks.filter(task=>task.status==="committed").length;
        snapshot = await this.runNext(id,verify,signal,lanes);
        if (snapshot.tasks.filter(task=>task.status==="committed").length===before) break;
      }
    };
    const settled = await Promise.allSettled(Array.from({length:lanes},worker));
    const failure = settled.find(result=>result.status==="rejected" && (!signal.aborted || result.reason!==signal.reason));
    if (failure?.status==="rejected") throw failure.reason;
    const snapshot = this.store.require(id);
    return signal.aborted && snapshot.status==="approved" ? this.store.requestPause(id) : snapshot;
  }

  private completedAction(input: Pick<GoalClaim,"episodeId"|"node">) {
    const events = this.runtime.episodes.listEvents(input.episodeId,"action-completed");
    const completed = events.filter(event=>event.type==="action-completed" && event.capabilityId===input.node.capabilityId && event.actionId===input.node.actionId);
    if (completed.length!==1) return goalError("No unique completed action receipt; reconcile without replay.","GOAL_RECEIPT_UNAVAILABLE");
    const event = completed[0]!;
    const actionExecutionId = event.payload.actionExecutionId;
    const result = ActionResultSchema.parse(event.payload.result);
    return {result,receipt:GoalReceiptSchema.parse({episodeId:input.episodeId,actionExecutionId,summary:result.summary,artifacts:result.artifacts})};
  }

  /** Recover the authoritative action result, never execute the action again. */
  async recover(id: string, nodeId: string, verify: GoalVerifier, signal?: AbortSignal): Promise<GoalSnapshot> {
    signal?.throwIfAborted();
    const snapshot = this.store.require(id);
    const task = snapshot.tasks.find(item=>item.id===nodeId);
    const node = snapshot.plan.nodes.find(item=>item.id===nodeId);
    if (!node || !task?.episodeId || !task.attemptId || !["running","verifying","paused"].includes(task.status)) return goalError("Task has no recoverable attempt.");
    this.runtime.episodes.recoverInterruptedEpisodes();
    const episode = this.runtime.episodes.getEpisode(task.episodeId);
    if (episode?.status==="running") return goalError("Task episode is still running.");
    const completed = this.runtime.episodes.listEvents(task.episodeId,"action-completed");
    if (!task.receipt && completed.length===0) {
      // Only reads within their original budget may be replayed.
      if (node.risk==="read" && task.attempts<node.maxAttempts && snapshot.deadline!==null && snapshot.deadline>Date.now()) {
        return this.store.resetInterruptedRead(id,nodeId,task.attemptId);
      }
      // Dead-owner attempts without a receipt must remain explicitly unresolved.
      if (task.status!=="paused") this.store.pause(id,nodeId,task.attemptId,"No authoritative receipt; abandon or reconcile the attempt without replay.");
      return this.store.require(id);
    }
    const {result,receipt} = this.completedAction({episodeId:task.episodeId,node});
    if (!task.receipt) this.store.recordReceipt(id,nodeId,task.attemptId,receipt);
    else if (task.receipt.actionExecutionId!==receipt.actionExecutionId) return goalError("Stored and authoritative receipts disagree.");
    // Receipt reconciliation is permitted after the original execution deadline,
    // but receives a fresh bounded verification budget and never reruns the action.
    const timeout = AbortSignal.timeout(node.timeoutMs);
    const recoverySignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
    try {
      if (node.risk==="read") await assertGoalInputVersions(this.runtime.projectRoot,node.inputs);
      recoverySignal.throwIfAborted();
      const evidence = await verify({plan:snapshot.plan,node,result,signal:recoverySignal});
      recoverySignal.throwIfAborted();
      this.store.commit(id,nodeId,task.attemptId,evidence);
    } catch (error) {
      const current=this.store.require(id).tasks.find(item=>item.id===nodeId);
      if (current?.status==="verifying") this.store.pause(id,nodeId,task.attemptId,error instanceof Error?error.message:String(error));
      throw error;
    }
    return this.store.require(id);
  }
}
