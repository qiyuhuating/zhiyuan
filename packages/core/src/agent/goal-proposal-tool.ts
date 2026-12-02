import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { GoalStore, GoalPlanSchema } from "../harness/goal-store.js";

const Node = Type.Object({
  id: Type.String(), dependsOn: Type.Array(Type.String()),
  priority: Type.Optional(Type.Integer({minimum:-100,maximum:100})),
  capabilityId: Type.String(), actionId: Type.String(),
  risk: Type.Union([Type.Literal("read"),Type.Literal("recoverable-write")]),
  parameters: Type.Record(Type.String(),Type.Unknown()),
  inputs: Type.Array(Type.Object({workId:Type.String(),artifactId:Type.String(),revisionId:Type.String()})),
  acceptance: Type.String({minLength:1}), maxAttempts: Type.Integer({minimum:1,maximum:10}),
  timeoutMs: Type.Integer({minimum:1,maximum:2147483647})
});
const Parameters = Type.Object({
  goal: Type.String({minLength:1}), maxDurationMs: Type.Integer({minimum:1,maximum:2147483647}),
  extendGoalId: Type.Optional(Type.String()), reviseGoalId: Type.Optional(Type.String()), nodes: Type.Array(Node,{minItems:1,maxItems:1024})
});

export function createGoalProposalTool(scope: {projectRoot:string;sessionId:string;profileId:string;workId:string|null}): AgentTool<typeof Parameters,unknown> {
  return {
    name:"propose_goal", label:"Propose goal",
    description:"Persist a draft DAG for desktop approval. Use real capability/action IDs from your available tools, explicit parameters, input revisions and acceptance criteria. For a quiescent paused goal, extendGoalId adds tasks or reviseGoalId revises pending tasks for a new approval. Preserve committed work. This never approves or executes tasks.",
    parameters:Parameters,
    execute:async (_id, params:Static<typeof Parameters>) => {
      const store = new GoalStore(join(scope.projectRoot,".inkos","goals.sqlite"));
      try {
        const plan={id:"goal-"+randomUUID(),sessionId:scope.sessionId,goal:params.goal,profileId:scope.profileId,workId:scope.workId,maxDurationMs:params.maxDurationMs,nodes:params.nodes};
        // Extensions may depend on existing nodes, so validate the merged DAG in the store.
        if(params.extendGoalId && params.reviseGoalId) throw new Error("Choose either extension or revision.");
        const snapshot=params.reviseGoalId
          ? store.revisePending(params.reviseGoalId,params.nodes,scope)
          : params.extendGoalId
            ? store.appendDraftNodes(params.extendGoalId,params.nodes,scope.sessionId,scope)
            : store.create(GoalPlanSchema.parse(plan));
        return {content:[{type:"text",text:JSON.stringify({goalId:snapshot.plan.id,status:snapshot.status,taskCount:snapshot.tasks.length,message:"Await explicit desktop approval; no task has been executed."})}],details:{goalId:snapshot.plan.id,status:snapshot.status}};
      } finally {store.close();}
    }
  };
}
