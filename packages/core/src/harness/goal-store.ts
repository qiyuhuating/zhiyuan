import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { z } from "zod";
import { ActionArtifactRefSchema, ActionRiskSchema, HarnessIdSchema, WorkResourceIdSchema } from "./contracts.js";

export const GoalInputVersionSchema = z.object({
  workId: WorkResourceIdSchema, artifactId: WorkResourceIdSchema, revisionId: HarnessIdSchema,
}).strict();

const GoalNodeSchema = z.object({
  id: HarnessIdSchema,
  dependsOn: z.array(HarnessIdSchema),
  priority: z.number().int().min(-100).max(100).optional(),
  capabilityId: HarnessIdSchema,
  actionId: HarnessIdSchema,
  risk: ActionRiskSchema,
  parameters: z.record(z.string(), z.unknown()),
  inputs: z.array(GoalInputVersionSchema),
  acceptance: z.string().trim().min(1),
  maxAttempts: z.number().int().min(1).max(10),
  timeoutMs: z.number().int().min(1).max(2_147_483_647),
}).strict();

export const GoalPlanSchema = z.object({
  id: HarnessIdSchema,
  goal: z.string().trim().min(1),
  sessionId: HarnessIdSchema.optional(),
  profileId: HarnessIdSchema,
  workId: WorkResourceIdSchema.nullable(),
  maxDurationMs: z.number().int().min(1).max(2_147_483_647),
  nodes: z.array(GoalNodeSchema).min(1).max(1024),
}).strict().superRefine((plan, ctx) => {
  const ids = new Set(plan.nodes.map(node => node.id));
  if (ids.size !== plan.nodes.length) {
    ctx.addIssue({ code: "custom", path: ["nodes"], message: "Task IDs must be unique." });
    return;
  }
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of plan.nodes) {
    if (new Set(node.dependsOn).size !== node.dependsOn.length || node.dependsOn.some(id => !ids.has(id))) {
      ctx.addIssue({ code:"custom", path:["nodes",node.id,"dependsOn"], message:"Dependencies must be unique known tasks." });
      return;
    }
    indegree.set(node.id,node.dependsOn.length);
    for (const dependency of node.dependsOn) {
      const next = dependents.get(dependency) ?? [];
      next.push(node.id);
      dependents.set(dependency,next);
    }
  }
  const ready = plan.nodes.filter(node => indegree.get(node.id) === 0).map(node => node.id);
  for (let i=0; i<ready.length; i++) {
    for (const id of dependents.get(ready[i]!) ?? []) {
      const remaining = indegree.get(id)!-1;
      indegree.set(id,remaining);
      if (!remaining) ready.push(id);
    }
  }
  if (ready.length !== plan.nodes.length) ctx.addIssue({code:"custom",path:["nodes"],message:"Task dependencies contain a cycle."});
});

export const GoalReceiptSchema = z.object({
  episodeId: HarnessIdSchema,
  actionExecutionId: HarnessIdSchema,
  summary: z.string().min(1),
  artifacts: z.array(ActionArtifactRefSchema),
}).strict();

export type GoalPlan = z.infer<typeof GoalPlanSchema>;
export type GoalNode = z.infer<typeof GoalNodeSchema>;
export type GoalInputVersion = z.infer<typeof GoalInputVersionSchema>;
export type GoalReceipt = z.infer<typeof GoalReceiptSchema>;
export type GoalStatus = "draft" | "approved" | "paused" | "completed" | "cancelled";
export type GoalTaskStatus = "pending" | "running" | "verifying" | "committed" | "paused" | "cancelled";

export interface GoalTask {
  id: string;
  status: GoalTaskStatus;
  attempts: number;
  attemptId: string | null;
  episodeId: string | null;
  receipt: GoalReceipt | null;
  evidence: string | null;
}
export interface GoalSnapshot {
  plan: GoalPlan;
  status: GoalStatus;
  deadline: number | null;
  tasks: GoalTask[];
}
export interface GoalClaim {
  plan: GoalPlan;
  node: GoalNode;
  attemptId: string;
  episodeId: string;
  deadline: number;
}

function conflict(message: string): never {
  throw Object.assign(new Error(message), {code:"GOAL_STATE_CONFLICT"});
}

/** Durable host-owned DAG. Approval is immutable; an uncertain write is never replayed automatically. */
export class GoalStore {
  private readonly db: DatabaseSync;
  private readonly statements=new Map<string,StatementSync>();
  private readonly plans=new Map<string,{raw:string;canonical:string;bytes:number}>();
  private planBytes=0;

  private prepare(sql:string):StatementSync {
    let stmt=this.statements.get(sql);
    if(!stmt){stmt=this.db.prepare(sql);this.statements.set(sql,stmt);}
    return stmt;
  }
  // Exact stored JSON, not object identity, guards the validated DAG cache.
  // Always return an independent plan, including to mutation-capable callers.
  private parsePlan(id:string,raw:string):GoalPlan {
    const cached=this.plans.get(id);
    if(cached?.raw===raw)return JSON.parse(cached.canonical) as GoalPlan;
    const plan=GoalPlanSchema.parse(JSON.parse(raw));
    const canonical=JSON.stringify(plan),bytes=2*(raw.length+canonical.length)+128;
    if(cached){this.planBytes-=cached.bytes;this.plans.delete(id);}
    if(bytes<=2*1024*1024){
      while(this.plans.size>=8||this.planBytes+bytes>2*1024*1024){const key=this.plans.keys().next().value!;this.planBytes-=this.plans.get(key)!.bytes;this.plans.delete(key);}
      this.plans.set(id,{raw,canonical,bytes});this.planBytes+=bytes;
    }
    return plan;
  }

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path),{recursive:true});
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_goals (
        id TEXT PRIMARY KEY, plan_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('draft','approved','paused','completed','cancelled')),
        deadline INTEGER, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_goal_tasks (
        goal_id TEXT NOT NULL REFERENCES runtime_goals(id) ON DELETE CASCADE,
        id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','verifying','committed','paused','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        attempt_id TEXT, episode_id TEXT, receipt_json TEXT, evidence TEXT,
        PRIMARY KEY(goal_id,id)
      );
      CREATE TABLE IF NOT EXISTS runtime_goal_events (
        seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES runtime_goals(id),
        node_id TEXT, attempt_id TEXT, kind TEXT NOT NULL, timestamp INTEGER NOT NULL, evidence TEXT
      );
      CREATE INDEX IF NOT EXISTS runtime_goal_events_goal ON runtime_goal_events(goal_id,seq);
      CREATE INDEX IF NOT EXISTS runtime_goals_session_created ON runtime_goals(json_extract(plan_json,'$.sessionId'),created_at DESC);
    `);
  }

  private transaction<T>(operation: () => T, begin = "BEGIN IMMEDIATE"): T {
    this.db.exec(begin);
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(input: GoalPlan): GoalSnapshot {
    const plan = GoalPlanSchema.parse(JSON.parse(JSON.stringify(input)));
    return this.transaction(() => {
      this.prepare("INSERT INTO runtime_goals(id,plan_json,status,created_at) VALUES(?,?,'draft',?)").run(plan.id,JSON.stringify(plan),Date.now());
      const insert = this.prepare("INSERT INTO runtime_goal_tasks(goal_id,id,status) VALUES(?,?,'pending')");
      for (const node of plan.nodes) insert.run(plan.id,node.id);
      this.event(plan.id,"created");
      return this.snapshot(plan.id);
    });
  }

  require(id: string): GoalSnapshot { return this.transaction(() => this.snapshot(id), "BEGIN"); }

  private snapshot(id: string): GoalSnapshot {
    const row = this.prepare("SELECT plan_json,status,deadline FROM runtime_goals WHERE id=?").get(id) as {plan_json:string;status:GoalStatus;deadline:number|null}|undefined;
    if (!row) return conflict("Unknown goal.");
    const plan = this.parsePlan(id,row.plan_json);
    const rows = this.prepare("SELECT id,status,attempts,attempt_id,episode_id,receipt_json,evidence FROM runtime_goal_tasks WHERE goal_id=?").all(id) as unknown as Array<{id:string;status:GoalTaskStatus;attempts:number;attempt_id:string|null;episode_id:string|null;receipt_json:string|null;evidence:string|null}>;
    const tasks = new Map(rows.map(task => [task.id, {
      id:task.id,status:task.status,attempts:task.attempts,attemptId:task.attempt_id,episodeId:task.episode_id,
      receipt:task.receipt_json ? GoalReceiptSchema.parse(JSON.parse(task.receipt_json)) : null,evidence:task.evidence,
    }]));
    return {plan,status:row.status,deadline:row.deadline,tasks:plan.nodes.map(node => tasks.get(node.id) ?? conflict("Goal task inventory is incomplete."))};
  }

  list(sessionId: string, limit = 20): GoalSnapshot[] {
    return this.transaction(() => {
      const rows = this.prepare("SELECT id FROM runtime_goals WHERE json_extract(plan_json,'$.sessionId')=? ORDER BY created_at DESC LIMIT ?").all(sessionId,Math.min(100,Math.max(1,limit))) as {id:string}[];
      return rows.map(row=>this.snapshot(row.id));
    }, "BEGIN");
  }

  appendDraftNodes(id: string, nodes: GoalNode[], sessionId: string, scope?: Pick<GoalPlan,"profileId"|"workId">): GoalSnapshot {
    return this.transaction(() => {
      const snapshot = this.snapshot(id);
      if (!nodes.length || snapshot.plan.sessionId !== sessionId || (scope && (scope.profileId!==snapshot.plan.profileId || scope.workId!==snapshot.plan.workId)) || !["draft","paused"].includes(snapshot.status) ||
        snapshot.tasks.some(task=>["running","verifying","paused"].includes(task.status)))
        return conflict("Only a quiescent draft or paused goal may be extended.");
      const plan = GoalPlanSchema.parse({...snapshot.plan,nodes:[...snapshot.plan.nodes,...nodes]});
      const insert = this.prepare("INSERT INTO runtime_goal_tasks(goal_id,id,status) VALUES(?,?,'pending')");
      for (const node of nodes) insert.run(id,node.id);
      this.prepare("UPDATE runtime_goals SET plan_json=?,status='draft' WHERE id=?").run(JSON.stringify(plan),id);
      this.event(id,"extended-reapproval-required");
      return this.snapshot(id);
    });
  }

  requestPause(id: string): GoalSnapshot {
    return this.transaction(() => {
      if (this.snapshot(id).status !== "approved") return conflict("Only approved goals may be paused.");
      this.prepare("UPDATE runtime_goals SET status='paused' WHERE id=?").run(id);
      this.event(id,"pause-requested");
      return this.snapshot(id);
    });
  }

  approve(id: string, now = Date.now(), expectedPlan?: GoalPlan): GoalSnapshot {
    return this.transaction(() => {
      const snapshot = this.snapshot(id);
      if (snapshot.status !== "draft") return conflict("Only a draft plan can be approved.");
      if (expectedPlan && JSON.stringify(GoalPlanSchema.parse(expectedPlan)) !== JSON.stringify(snapshot.plan)) return conflict("Plan changed; review it again.");
      const deadline = snapshot.deadline ?? now+snapshot.plan.maxDurationMs;
      if (deadline <= now) return conflict("Goal duration exhausted.");
      this.prepare("UPDATE runtime_goals SET status='approved',deadline=? WHERE id=?").run(deadline,id);
      this.event(id,"approved");
      return this.snapshot(id);
    });
  }

  claimNext(id: string, now = Date.now(), concurrency = 1): GoalClaim | undefined {
    return this.transaction(() => {
      const snapshot = this.snapshot(id);
      if (snapshot.status !== "approved") return undefined;
      const active = snapshot.tasks.filter(task=>task.status==="running" || task.status==="verifying");
      if (active.length >= Math.min(4,Math.max(1,concurrency))) return undefined;
      if (active.some(task=>snapshot.plan.nodes.find(node=>node.id===task.id)!.risk!=="read")) return undefined;
      if (snapshot.deadline === null || snapshot.deadline <= now) {
        this.prepare("UPDATE runtime_goals SET status='paused' WHERE id=?").run(id);
        return undefined;
      }
      const committed = new Set(snapshot.tasks.filter(task=>task.status==="committed").map(task=>task.id));
      let node: GoalNode | undefined;
      for (let i=0;i<snapshot.plan.nodes.length;i++) {
        const candidate=snapshot.plan.nodes[i]!;
        if (snapshot.tasks[i]!.status!=="pending" || !candidate.dependsOn.every(dep=>committed.has(dep))) continue;
        if (!node || (candidate.priority??0)>(node.priority??0)) node=candidate;
      }
      if (!node || (active.length && node.risk!=="read")) return undefined;
      const task = snapshot.tasks.find(t=>t.id===node.id)!;
      if (task.attempts >= node.maxAttempts) return conflict("Task attempt budget exhausted.");
      const attemptId = randomUUID(), episodeId = "goal-"+attemptId;
      this.prepare("UPDATE runtime_goal_tasks SET status='running',attempts=attempts+1,attempt_id=?,episode_id=?,receipt_json=NULL,evidence=NULL WHERE goal_id=? AND id=?").run(attemptId,episodeId,id,node.id);
      this.event(id,"claimed",node.id,attemptId);
      return {plan:snapshot.plan,node,attemptId,episodeId,deadline:Math.min(snapshot.deadline,now+node.timeoutMs)};
    });
  }

  recordReceipt(goalId: string, nodeId: string, attemptId: string, input: GoalReceipt): void {
    const receipt = GoalReceiptSchema.parse(input);
    this.transaction(() => {
      const changed = this.prepare(`UPDATE runtime_goal_tasks SET status='verifying',receipt_json=?
        WHERE goal_id=? AND id=? AND attempt_id=? AND episode_id=? AND status IN ('running','paused') AND receipt_json IS NULL`).run(JSON.stringify(receipt),goalId,nodeId,attemptId,receipt.episodeId);
      if (Number(changed.changes)!==1) return conflict("Receipt does not match the pending attempt.");
      this.event(goalId,"receipt",nodeId,attemptId,receipt.actionExecutionId);
    });
  }

  commit(goalId: string, nodeId: string, attemptId: string, evidence: string): void {
    const proof = z.string().trim().min(1).parse(evidence);
    this.transaction(() => {
      const changed = this.prepare(`UPDATE runtime_goal_tasks SET status='committed',evidence=?
        WHERE goal_id=? AND id=? AND attempt_id=? AND status IN ('verifying','paused') AND receipt_json IS NOT NULL`).run(proof,goalId,nodeId,attemptId);
      if (Number(changed.changes)!==1) return conflict("Only a receipt-bearing, verified attempt can commit.");
      this.event(goalId,"committed",nodeId,attemptId,proof);
      const remaining = this.prepare("SELECT 1 FROM runtime_goal_tasks WHERE goal_id=? AND status!='committed' LIMIT 1").get(goalId);
      if (!remaining) this.prepare("UPDATE runtime_goals SET status='completed' WHERE id=?").run(goalId);
    });
  }

  pause(goalId: string, nodeId: string, attemptId: string, reason: string): void {
    const evidence = z.string().trim().min(1).parse(reason);
    this.transaction(() => {
      const changed = this.prepare(`UPDATE runtime_goal_tasks SET status='paused',evidence=?
        WHERE goal_id=? AND id=? AND attempt_id=? AND status IN ('running','verifying')`).run(evidence,goalId,nodeId,attemptId);
      if (Number(changed.changes)!==1) return conflict("Task is no longer in flight.");
      this.event(goalId,"paused",nodeId,attemptId,evidence);
      this.prepare("UPDATE runtime_goals SET status='paused' WHERE id=? AND status='approved'").run(goalId);
    });
  }

  /** Only the trusted host may release a failed attempt after checking that no mutation committed. */
  retryReconciled(goalId: string, nodeId: string, attemptId: string, reconciliation: string): void {
    const evidence = z.string().trim().min(1).parse(reconciliation);
    this.transaction(() => {
      const snapshot = this.snapshot(goalId);
      const node = snapshot.plan.nodes.find(n=>n.id===nodeId);
      const task = snapshot.tasks.find(t=>t.id===nodeId);
      if (snapshot.status!=="paused" || !node || !task || task.status!=="paused" || task.attemptId!==attemptId || task.receipt || task.attempts>=node.maxAttempts)
        return conflict("Cannot replay a receipt-bearing, exhausted or unreconciled attempt.");
      if (snapshot.deadline===null || snapshot.deadline<=Date.now()) return conflict("Goal duration exhausted; approve a new plan.");
      this.prepare("UPDATE runtime_goal_tasks SET status='pending',evidence=? WHERE goal_id=? AND id=?").run(evidence,goalId,nodeId);
      this.event(goalId,"reconciled-retry",nodeId,attemptId,evidence);
      this.prepare("UPDATE runtime_goals SET status='approved' WHERE id=?").run(goalId);
    });
  }

  /** A failed read with no authoritative receipt can be reset without replaying a mutation. */
  resetInterruptedRead(goalId: string, nodeId: string, attemptId: string): GoalSnapshot {
    return this.transaction(() => {
      const snapshot=this.snapshot(goalId);
      const node=snapshot.plan.nodes.find(n=>n.id===nodeId);
      const task=snapshot.tasks.find(t=>t.id===nodeId);
      if (!node || node.risk!=="read" || !task || task.attemptId!==attemptId || task.receipt ||
          !["paused","running"].includes(task.status) || !["approved","paused"].includes(snapshot.status) ||
          task.attempts>=node.maxAttempts || snapshot.deadline===null || snapshot.deadline<=Date.now())
        return conflict("Interrupted read cannot be reset within its approved budget.");
      this.prepare("UPDATE runtime_goal_tasks SET status='pending',attempt_id=NULL,episode_id=NULL WHERE goal_id=? AND id=?").run(goalId,nodeId);
      this.prepare("UPDATE runtime_goals SET status='paused' WHERE id=?").run(goalId);
      this.event(goalId,"read-reset",nodeId,attemptId,"No completed read receipt; retry within original approval.");
      return this.snapshot(goalId);
    });
  }

  /** Replan unstarted tasks, retaining committed tasks and every previous attempt in the audit log. */
  revisePending(id: string, nodes: GoalNode[], scope: {sessionId:string;profileId:string;workId:string|null}, expected?: GoalSnapshot, reason?:string): GoalSnapshot {
    return this.transaction(() => {
      const snapshot=this.snapshot(id);
      if (snapshot.plan.sessionId!==scope.sessionId || snapshot.plan.profileId!==scope.profileId || snapshot.plan.workId!==scope.workId ||
          !["draft","paused"].includes(snapshot.status) || snapshot.tasks.some(task=>["running","verifying","paused"].includes(task.status)))
        return conflict("Replanning requires a quiescent goal in the same scope.");
      if(expected&&JSON.stringify(snapshot)!==JSON.stringify(expected)) return conflict("Goal changed during replanning.");
      const pending=new Map(snapshot.tasks.filter(task=>task.status==="pending").map(task=>[task.id,task]));
      const replacements=new Map(nodes.map(node=>[node.id,node]));
      if (!nodes.length || replacements.size!==nodes.length || nodes.some(node=>!pending.has(node.id) || pending.get(node.id)!.attempts>=node.maxAttempts))
        return conflict("Only pending tasks within their attempt budgets may be revised.");
      const plan=GoalPlanSchema.parse({...snapshot.plan,nodes:snapshot.plan.nodes.map(node=>replacements.get(node.id)??node)});
      this.prepare("UPDATE runtime_goals SET plan_json=?,status='draft' WHERE id=?").run(JSON.stringify(plan),id);
      this.event(id,"replanned-reapproval-required",undefined,undefined,JSON.stringify({nodes:nodes.map(node=>node.id),reason}));
      return this.snapshot(id);
    });
  }

  resume(id: string): void {
    this.transaction(() => {
      const snapshot = this.snapshot(id);
      if (snapshot.status !== "paused" || snapshot.deadline === null || snapshot.deadline <= Date.now() ||
        snapshot.tasks.some(task => ["paused","running","verifying"].includes(task.status))) return conflict("Resolve interrupted tasks before resuming.");
      this.prepare("UPDATE runtime_goals SET status='approved' WHERE id=?").run(id);
    });
  }

  cancel(id: string, abandonUnresolved = false): void {
    this.transaction(() => {
      const snapshot = this.snapshot(id);
      if (snapshot.status==="completed" || snapshot.status==="cancelled" || snapshot.tasks.some(task=>task.status==="running" || task.status==="verifying"))
        return conflict("Resolve in-flight attempts before cancellation.");
      const unresolved = snapshot.tasks.filter(task=>task.status==="paused");
      if (unresolved.length && !abandonUnresolved)
        return conflict("Explicit acknowledgement is required to abandon unresolved attempts; their effects are not rolled back.");
      for (const task of unresolved) {
        this.event(id,"abandoned-unresolved",task.id,task.attemptId??undefined,task.evidence??undefined);
      }
      this.prepare("UPDATE runtime_goal_tasks SET status='cancelled' WHERE goal_id=? AND status IN ('pending','paused')").run(id);
      this.prepare("UPDATE runtime_goals SET status='cancelled' WHERE id=?").run(id);
      this.event(id,"cancelled");
    });
  }

  private event(goalId: string, kind: string, nodeId?: string, attemptId?: string, evidence?: string): void {
    this.prepare("INSERT INTO runtime_goal_events(goal_id,node_id,attempt_id,kind,timestamp,evidence) VALUES(?,?,?,?,?,?)").run(goalId,nodeId??null,attemptId??null,kind,Date.now(),evidence??null);
  }

  close(): void { this.db.close();this.statements.clear();this.plans.clear();this.planBytes=0; }
}