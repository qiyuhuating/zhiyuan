import { type RadarResult } from "../agents/radar.js";
import { loadAvailableAgentSkills, mergeActivatedSkillGuidance } from "../skills/index.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

// ---------------------------------------------------------------------------
  // Atomic operations (composable by OpenClaw or agent mode)
  // ---------------------------------------------------------------------------
export async function runRadar(runtime: PipelineExecutionContext): Promise<RadarResult> {
    const available = await loadAvailableAgentSkills({ projectRoot: runtime.config.projectRoot });
    const marketSkill = [...available.skills].reverse().find((skill) => skill.id === "inkos-long-market-research");
    if (!marketSkill) throw new Error("Radar requires unavailable skill: inkos-long-market-research");
    const baseContext = runtime.agentCtxFor("radar");
    const radar = new (await import("../agents/radar.js")).RadarAgent({
      ...baseContext,
      activatedSkills: mergeActivatedSkillGuidance(
        baseContext.activatedSkills ?? [],
        [{ skill: marketSkill, resources: [] }],
      ),
    }, runtime.config.radarSources);
    return radar.scan();
  }
