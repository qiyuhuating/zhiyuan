import { Type, type Static } from "@sinclair/typebox";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type ActionPayload } from "../interaction/action-envelope.js";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { type ScriptTargetFormat } from "../agents/script-storyboard.js";
import { activatedSkillIds } from "../skills/activations.js";
import { FilmRequirementsSchema } from "../interactive-film/delivery-requirements.js";
import { resolveProductionToolSkills, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";
import { textResult } from "./tool-common.js";

const ScriptCreateParams = Type.Object({
  title: Type.String({
    description: "Required script project title.",
  }),
  instruction: Type.String({
    description: "Confirmed script creation instruction, including format, source, and user preferences.",
  }),
  sourceKind: Type.Optional(Type.String({
    description: "Source type, e.g. novel excerpt, original idea, outline, existing script.",
  })),
  targetFormat: Type.Optional(Type.String({ description: "Confirmed script output format in the user's own terms." })),
  sourceText: Type.Optional(Type.String({
    description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing.",
  })),
  sourcePath: Type.Optional(Type.String({
    description: "Optional project-relative source file path.",
  })),
  requirements: Type.Optional(Type.String({
    description: "Confirmed script format, production constraints, tone, episode structure, or user preferences.",
  })),
  episodeCount: Type.Optional(Type.Number({
    description: "Optional target episode/segment count.",
  })),
  episodeDuration: Type.Optional(Type.String({
    description: "Optional per-episode/per-segment duration.",
  })),
  projectId: Type.Optional(Type.String({
    description: "Optional stable Script Work ID.",
  })),
});

type ScriptCreateParamsType = Static<typeof ScriptCreateParams>;

export function createScriptCreationTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: {
    readonly actionPayload?: ActionPayload;
    readonly language?: "zh" | "en";
  } & SkillAwareProductionOptions = {},
): AgentTool<typeof ScriptCreateParams> {
  return {
    name: "script_create",
    description:
      "Create a script project from a novel excerpt, idea, outline, or existing script. " +
      "Writes human-readable Markdown spec and script artifacts into a Script Work.",
    label: "Script Creation",
    parameters: ScriptCreateParams,
    async execute(
      _toolCallId: string,
      params: ScriptCreateParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { runScriptCreation } = await import("../pipeline/script-storyboard-runner.js");
      const progress = (message: string) => onUpdate?.(textResult(message));
      const payload = options.actionPayload?.scriptCreate;
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(pipeline, _signal, activatedSkills, () => runScriptCreation({
        projectRoot,
        runtime: pipeline.createAgentContext("script-creation"),
        title: payload?.title ?? params.title,
        instruction: params.instruction,
        sourceKind: payload?.sourceKind ?? params.sourceKind,
        targetFormat: (payload?.targetFormat ?? params.targetFormat) as ScriptTargetFormat | undefined,
        sourceText: payload?.sourceText ?? params.sourceText,
        sourcePath: payload?.sourcePath ?? params.sourcePath,
        requirements: payload?.requirements ?? params.requirements,
        episodeCount: payload?.episodeCount ?? params.episodeCount,
        episodeDuration: payload?.episodeDuration ?? params.episodeDuration,
        language: options.language,
        projectId: payload?.projectId ?? params.projectId,
        onProgress: progress,
      }));

      return textResult(
        [
          `Script "${result.projectId}" completed.`,
          `Spec: ${result.specPath}`,
          `Script: ${result.scriptPath}`,
        ].join("\n"),
        { kind: "script_created", workId: result.projectId, ...result, skillIds: activatedSkillIds(activatedSkills) },
      );
    },
  };
}

const StoryboardCreateParams = Type.Object({
  title: Type.String({
    description: "Required storyboard project title.",
  }),
  instruction: Type.String({
    description: "Confirmed storyboard creation instruction, including source, style, aspect ratio, and shot granularity.",
  }),
  sourceKind: Type.Optional(Type.String({
    description: "Source type, e.g. script, novel excerpt, idea, scene list.",
  })),
  sourceText: Type.Optional(Type.String({
    description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing.",
  })),
  sourcePath: Type.Optional(Type.String({
    description: "Optional project-relative source file path.",
  })),
  requirements: Type.Optional(Type.String({
    description: "Confirmed shot/storyboard requirements.",
  })),
  visualStyle: Type.Optional(Type.String({
    description: "Confirmed visual style, if the user specified one.",
  })),
  aspectRatio: Type.Optional(Type.String({
    description: "Confirmed aspect ratio, e.g. 9:16, 16:9, 1:1.",
  })),
  granularity: Type.Optional(Type.String({
    description: "Confirmed storyboard granularity.",
  })),
  maxShots: Type.Optional(Type.Number({
    description: "Optional max shot count.",
  })),
  projectId: Type.Optional(Type.String({
    description: "Optional stable Work ID.",
  })),
});

type StoryboardCreateParamsType = Static<typeof StoryboardCreateParams>;

export function createStoryboardCreationTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: {
    readonly actionPayload?: ActionPayload;
    readonly language?: "zh" | "en";
  } & SkillAwareProductionOptions = {},
): AgentTool<typeof StoryboardCreateParams> {
  return {
    name: "storyboard_create",
    description:
      "Create a storyboard project and image prompts from a script, novel excerpt, idea, or scene list. " +
      "Writes human-readable Markdown spec, storyboard, and image prompt artifacts into a Storyboard Work.",
    label: "Storyboard Creation",
    parameters: StoryboardCreateParams,
    async execute(
      _toolCallId: string,
      params: StoryboardCreateParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { runStoryboardCreation } = await import("../pipeline/script-storyboard-runner.js");
      const progress = (message: string) => onUpdate?.(textResult(message));
      const payload = options.actionPayload?.storyboardCreate;
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(pipeline, _signal, activatedSkills, () => runStoryboardCreation({
        projectRoot,
        runtime: pipeline.createAgentContext("storyboard-creation"),
        title: payload?.title ?? params.title,
        instruction: params.instruction,
        sourceKind: payload?.sourceKind ?? params.sourceKind,
        sourceText: payload?.sourceText ?? params.sourceText,
        sourcePath: payload?.sourcePath ?? params.sourcePath,
        requirements: payload?.requirements ?? params.requirements,
        visualStyle: payload?.visualStyle ?? params.visualStyle,
        aspectRatio: payload?.aspectRatio ?? params.aspectRatio,
        granularity: payload?.granularity ?? params.granularity,
        maxShots: payload?.maxShots ?? params.maxShots,
        language: options.language,
        projectId: payload?.projectId ?? params.projectId,
        onProgress: progress,
      }));

      return textResult(
        [
          `Storyboard "${result.projectId}" completed.`,
          `Spec: ${result.specPath}`,
          `Storyboard: ${result.storyboardPath}`,
          `Image prompts: ${result.imagePromptsPath}`,
          `Image assets: ${result.assetsManifestPath}`,
        ].join("\n"),
        { kind: "storyboard_created", workId: result.projectId, ...result, skillIds: activatedSkillIds(activatedSkills) },
      );
    },
  };
}

const InteractiveFilmCreateParams = Type.Object({
  deliveryRequirements:Type.Optional(FilmRequirementsSchema),
  title: Type.String({
    description: "Required interactive-film project title.",
  }),
  instruction: Type.String({
    description: "Confirmed interactive-film creation instruction, including branching, variables/flags, endings, source, and user preferences.",
  }),
  sourceKind: Type.Optional(Type.String({
    description: "Source type, e.g. novel excerpt, script, outline, original idea.",
  })),
  sourceText: Type.Optional(Type.String({
    description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing.",
  })),
  sourcePath: Type.Optional(Type.String({
    description: "Optional project-relative source file path.",
  })),
  requirements: Type.Optional(Type.String({
    description: "Confirmed branching, variable/flag, ending, production, visual, or market requirements.",
  })),
  targetAudience: Type.Optional(Type.String({
    description: "Optional confirmed target audience or market.",
  })),
  episodeCount: Type.Optional(Type.Number({
    description: "Optional target episode/segment count.",
  })),
  episodeDuration: Type.Optional(Type.String({
    description: "Optional per-episode/per-segment duration.",
  })),
  budget: Type.Optional(Type.String({
    description: "Optional budget or production constraints.",
  })),
  referenceMode: Type.Optional(Type.String({
    description: "Optional reference mode, e.g. 盛世天下-style multi-ending interactive drama.",
  })),
  projectId: Type.Optional(Type.String({
    description: "Optional stable Work ID.",
  })),
});

type InteractiveFilmCreateParamsType = Static<typeof InteractiveFilmCreateParams>;

export function createInteractiveFilmCreationTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: {
    readonly actionPayload?: ActionPayload;
    readonly language?: "zh" | "en";
  } & SkillAwareProductionOptions = {},
): AgentTool<typeof InteractiveFilmCreateParams> {
  return {
    name: "interactive_film_create",
    description:
      "Create an interactive film/game script package with story tree, variables/flags, endings, script, storyboard, and image prompts. " +
      "Writes human-readable artifacts into an interactive-film Work.",
    label: "Interactive Film Creation",
    parameters: InteractiveFilmCreateParams,
    async execute(
      _toolCallId: string,
      params: InteractiveFilmCreateParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { runInteractiveFilmCreation } = await import("../pipeline/script-storyboard-runner.js");
      const progress = (message: string) => onUpdate?.(textResult(message));
      const payload = options.actionPayload?.interactiveFilmCreate;
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(pipeline, _signal, activatedSkills, () => runInteractiveFilmCreation({
        projectRoot,
        runtime: pipeline.createAgentContext("interactive-film-creation"),
        deliveryRequirements:params.deliveryRequirements,
        title: payload?.title ?? params.title,
        instruction: params.instruction,
        sourceKind: payload?.sourceKind ?? params.sourceKind,
        sourceText: payload?.sourceText ?? params.sourceText,
        sourcePath: payload?.sourcePath ?? params.sourcePath,
        requirements: payload?.requirements ?? params.requirements,
        targetAudience: payload?.targetAudience ?? params.targetAudience,
        episodeCount: payload?.episodeCount ?? params.episodeCount,
        episodeDuration: payload?.episodeDuration ?? params.episodeDuration,
        budget: payload?.budget ?? params.budget,
        referenceMode: payload?.referenceMode ?? params.referenceMode,
        language: options.language,
        projectId: payload?.projectId ?? params.projectId,
        onProgress: progress,
      }));

      return textResult(
        [
          `Interactive film "${result.projectId}" artifacts saved. Delivery checks: ${result.delivery.status}.`,
          `Spec: ${result.specPath}`,
          `Story graph: ${result.storyGraphPath}`,
          `Story tree: ${result.storyTreePath}`,
          `Flags: ${result.flagsPath}`,
          `Script: ${result.scriptPath}`,
          `Storyboard: ${result.storyboardPath}`,
          `Image prompts: ${result.imagePromptsPath}`,
          `Image assets: ${result.assetsManifestPath}`,
        ].join("\n"),
        { kind: "interactive_film_created", workId: result.projectId, ...result, skillIds: activatedSkillIds(activatedSkills) },
      );
    },
  };
}
