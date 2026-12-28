import { Type, type Static } from "@sinclair/typebox";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type ActionPayload } from "../interaction/action-envelope.js";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { loadWorkManifest } from "../harness/work-store.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { activatedSkillIds } from "../skills/activations.js";
import { resolveProductionToolSkills, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 3. Standalone Short Fiction Tool
// ---------------------------------------------------------------------------

const ShortFictionRunParams = Type.Object({
  minChapterLength:Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Lower end of the user's requested per-chapter range, including approximate ranges. Use null only when no lower bound was given."}),
  maxChapterLength:Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Upper end of the user's requested per-chapter range, including approximate ranges. Use null only when no upper bound was given."}),
  openingHookChars:Type.Union([Type.Integer({minimum:1}),Type.Null()],{description:"Requested length of the independent opening scene before chapter one; use 200 for an approximately 200-character hook. Use null when no independent opening was requested."}),
  title: Type.Optional(Type.String({
    description: "Confirmed title or working title. When present, the host uses it as the stable project identity instead of guessing from generated outline prose.",
  })),
  direction: Type.String({
    description: "Required short fiction direction, e.g. 女频短篇 婚姻背叛 证据反杀. Include genre, protagonist pressure, conflict, and desired payoff when known.",
  }),
  reference: Type.Optional(Type.String({
    description: "Optional user-provided reference notes or constraints. Do not paste copyrighted source text unless the user explicitly provided it.",
  })),
  storyId: Type.Optional(Type.String({
    description: "Optional short-fiction Work id. Leave empty to derive it from the generated title.",
  })),
  chapters: Type.Optional(Type.Number({
    description: "User-requested complete chapter count. Omit when the user leaves it open.",
  })),
  charsPerChapter: Type.Optional(Type.Number({
    description: "User-requested per-chapter length in the story language's native unit: Chinese characters for zh or words for en. Do not use total story length here.",
  })),
  minChapterLengthRatio: Type.Optional(Type.Number({
    exclusiveMinimum: 0, maximum: 1,
    description: "Explicit minimum chapter length as a fraction of the requested target. Omit to use the Profile delivery policy.",
  })),
  maxChaptersPerCall: Type.Optional(Type.Integer({ minimum: 1, description: "Optional execution batch limit; defaults to the Profile policy and model output budget." })),
  retryStages: Type.Optional(Type.Array(Type.Union([Type.Literal("review"), Type.Literal("package"), Type.Literal("cover")]))),
  cover: Type.Optional(Type.Boolean({
    description: "Whether to attempt cover image generation after synopsis and cover prompt. Default true; use false if the user only wants text assets.",
  })),
  coverModel: Type.Optional(Type.String({
    description: "Optional image model. Usually omit and use the project cover model.",
  })),
  coverSize: Type.Optional(Type.String({
    description: "Optional image size, default 1024x1360.",
  })),
});

type ShortFictionRunParamsType = Static<typeof ShortFictionRunParams>;

export function createShortFictionRunTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: {
    readonly actionPayload?: ActionPayload;
    readonly language?: "zh" | "en";
    readonly activeWorkId?: string;
  } & SkillAwareProductionOptions = {},
): AgentTool<typeof ShortFictionRunParams> {
  return {
    name: "short_fiction_run",
    description:
      (options.activeWorkId ? "Produce or resume short fiction in the current Work. Its ID and title remain authoritative. " : "Create a standalone short fiction project from a direction. ") +
      "Runs outline -> complete unreviewed draft -> synopsis/selling points/cover prompt -> optional cover image. Use the separate review_short_fiction action only when editorial work is requested. " +
      "Uses the user's direction and optional reference notes as input.",
    label: "Short Fiction",
    parameters: ShortFictionRunParams,
    async execute(
      _toolCallId: string,
      params: ShortFictionRunParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { runShortFictionProduction } = await import("../pipeline/short-fiction-runner.js");
      const progress = (message: string) => onUpdate?.(textResult(message));
      const shortPayload = options.actionPayload?.shortRun;
      const requestedStoryId = shortPayload?.storyId ?? params.storyId;
      if (options.activeWorkId && requestedStoryId && requestedStoryId !== options.activeWorkId) {
        throw Object.assign(new Error("Short fiction production must target the active Work"), {
          code: "WORK_SCOPE_MISMATCH",
          recovery: { action: "short-fiction__short_fiction_run", parameters: { storyId: options.activeWorkId } },
        });
      }
      const activeWork = options.activeWorkId ? await loadWorkManifest(projectRoot, options.activeWorkId) : undefined;
      if (activeWork && !createBuiltInWorkProfileRegistry(projectRoot).require(activeWork.profileId).capabilityIds.includes("short-fiction")) {
        throw Object.assign(new Error("The active Work does not support short fiction production"), { code: "WORK_PROFILE_MISMATCH" });
      }
      const language = activeWork ? (activeWork.language === "en" ? "en" : "zh") : shortPayload?.language ?? options.language;
      const charsPerChapter = shortPayload?.charsPerChapter ?? params.charsPerChapter;
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(
        pipeline,
        _signal,
        activatedSkills,
        () => runShortFictionProduction({
          projectRoot,
          title: activeWork?.title ?? shortPayload?.title ?? params.title,
          direction: shortPayload?.direction ?? params.direction,
          runtimes: {
            planner: pipeline.createAgentContext("short-outline"),
            writer: pipeline.createAgentContext("short-writer"),
            draftReview: pipeline.createAgentContext("short-draft-review"),
            package: pipeline.createAgentContext("short-package"),
          },
          ...((shortPayload?.reference ?? params.reference) ? { reference: { text: shortPayload?.reference ?? params.reference! } } : {}),
          storyId: activeWork?.id ?? requestedStoryId,
          chapterCount: shortPayload?.chapters ?? params.chapters,
          charsPerChapter,
          minChapterLength:shortPayload?.minChapterLength??params.minChapterLength??undefined,
          maxChapterLength:shortPayload?.maxChapterLength??params.maxChapterLength??undefined,
          openingHookChars:shortPayload?.openingHookChars??params.openingHookChars??undefined,
          minChapterLengthRatio: shortPayload?.minChapterLengthRatio??params.minChapterLengthRatio ?? createBuiltInWorkProfileRegistry(projectRoot).require("short-fiction").production.minChapterLengthRatio,
          maxChaptersPerCall: params.maxChaptersPerCall ?? createBuiltInWorkProfileRegistry(projectRoot).require("short-fiction").production.maxChaptersPerCall,
          retryStages: params.retryStages,
          language,
          cover: shortPayload?.cover ?? params.cover,
          coverModel: params.coverModel,
          coverSize: params.coverSize,
          signal: _signal,
          onProgress: progress,
        }),
      );

      return textResult(
        [
          `Short fiction manuscript "${result.storyId}" saved with ${result.observations.length} observation(s).`,
          ...(result.delivery?[`Delivery checks: ${result.delivery.status}`]:[]),
          ...(result.delivery?.measurements?[`Measured manuscript: ${JSON.stringify(result.delivery.measurements)}`]:[]),
          ...(result.stageResults ? Object.entries(result.stageResults).map(([stage, result]) => `${stage}: ${result.status}${result.error ? ` — ${result.error}` : ""}`) : []),
          `Final: ${result.finalMarkdownPath}`,
          `Sales package: ${result.salesPackagePath}`,
          `Cover prompt: ${result.coverPromptPath}`,
          result.coverImagePath
            ? `Cover image: ${result.coverImagePath}`
            : [
                "Cover image: not generated.",
                `Cover image reason: ${result.coverError ?? "not generated"}`,
                "The manuscript remains available. See the persisted stage results for review, packaging and cover status.",
              ].join("\n"),
        ].join("\n"),
        {
          kind: "short_fiction_created",
          workId: result.storyId,
          ...result,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Script and Storyboard tools
// ---------------------------------------------------------------------------

const ShortRevisionParams = Type.Object({
  instruction: Type.Optional(Type.String({minLength:1,description:"New revision instruction. Omit when resuming a saved operation."})),
  resumeOperationId: Type.Optional(Type.String({minLength:1,description:"Continue the saved operation returned in recovery. Supply this alone; its instructions, scope and completed chapters are restored."})),
  restartPendingRevision: Type.Optional(Type.Boolean({description:"Explicitly replace a pending revision with new instructions and archive its checkpoint. Omit during recovery."})),chapterCount:Type.Optional(Type.Integer({minimum:1,description:"Set only when the author explicitly changes the final chapter count. Omit to preserve it. Requires whole-manuscript scope."})),charsPerChapter:Type.Optional(Type.Integer({minimum:1})),maxChapterLength:Type.Optional(Type.Integer({minimum:1,description:"Explicit new maximum; omit to preserve the Work's existing length limit."})),chapterNumbers:Type.Optional(Type.Array(Type.Integer({minimum:1}),{description:"Only these chapters may change. Use [] to preserve every chapter while revising the independent opening or outline. Omit for whole-manuscript scope."}))});

export function createShortFictionReviseTool(pipeline:PipelineRunner,projectRoot:string,workId:string,options:SkillAwareProductionOptions={}) {
  return {
    name:"revise_short_fiction",label:"Revise short fiction",
    description:"Revise an existing complete short-fiction Work using the user's direction and any current review evidence, then update its sales package. The revised prose awaits a separate editorial review.",
    parameters:ShortRevisionParams,
    async execute(_id:string,params:Static<typeof ShortRevisionParams>,signal?:AbortSignal,onUpdate?:AgentToolUpdateCallback) {
      const { reviseShortFictionProduction } = await import("../pipeline/short-fiction-runner.js");
      const skills=resolveProductionToolSkills(options);
      const result=await runPipelineWithAgentContext(pipeline,signal,skills,()=>reviseShortFictionProduction({
        projectRoot,storyId:workId,direction:params.instruction ?? "",resumeOperationId:params.resumeOperationId,restartPendingRevision:params.restartPendingRevision,chapterCount:params.chapterCount,charsPerChapter:params.charsPerChapter,maxChapterLength:params.maxChapterLength,revisionChapterNumbers:params.chapterNumbers,cover:false,signal,
        onProgress:(message)=>onUpdate?.(textResult(message)),
        runtimes:{planner:pipeline.createAgentContext("short-outline"),writer:pipeline.createAgentContext("short-reviser"),draftReview:pipeline.createAgentContext("short-draft-review"),package:pipeline.createAgentContext("short-package")},
      }));
      return textResult(`Revised short fiction "${workId}" with ${result.observations.length} observation(s); revised manuscript is not automatically reviewed.`,{kind:"short_fiction_revised",workId,...result,skillIds:activatedSkillIds(skills)});
    },
  };
}
