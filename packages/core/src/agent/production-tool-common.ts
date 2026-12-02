import { type PipelineRunner } from "../pipeline/runner.js";
import { type ActivatedSkillGuidance } from "./skill-tool.js";
import { runAsWorkflowTrajectory } from "../llm/agent-trajectory.js";
import { mergeActivatedSkillGuidance } from "../skills/activations.js";


// ---------------------------------------------------------------------------
// Shared production-tool execution helpers
// ---------------------------------------------------------------------------
export function runPipelineWithAgentContext<T>(
  pipeline: PipelineRunner,
  signal: AbortSignal | undefined,
  activatedSkills: ReadonlyArray<ActivatedSkillGuidance>,
  task: () => Promise<T>,
): Promise<T> {
  return runAsWorkflowTrajectory(() => (
    pipeline.runWithAgentContext({ signal, activatedSkills }, task)
  ));
}

export function runPipelineWithAbortSignal<T>(
  pipeline: PipelineRunner,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  return runPipelineWithAgentContext(pipeline, signal, [], task);
}

export interface SkillAwareProductionOptions {
  readonly defaultSkills?: ReadonlyArray<ActivatedSkillGuidance>;
  readonly activeSkills?: () => ReadonlyArray<ActivatedSkillGuidance>;
}

export function resolveProductionToolSkills(options: SkillAwareProductionOptions): ActivatedSkillGuidance[] {
  return mergeActivatedSkillGuidance(
    options.defaultSkills ?? [],
    options.activeSkills?.() ?? [],
  );
}
