import { Type, type Static } from "@sinclair/typebox";
import { type ActionPayload } from "../interaction/action-envelope.js";
import { type AgentContext } from "../agents/base.js";
import { type PlayGraphDB } from "../play/play-db-factory.js";
import { type PlayOpeningSeedResult, type PlayReplayResult, type PlayStepResult, type PlayVariantRestoreResult } from "../play/play-runner.js";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { activatedSkillIds } from "../skills/activations.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { SuggestedActionParam, closePlayDB, closePlayRunner, safePlayId, validateSuggestedActions } from "./play-tool-common.js";
import { resolveProductionToolSkills, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 4. Interactive Play tools
// ---------------------------------------------------------------------------

const PlayStartParams = Type.Object({
  language:Type.Optional(Type.Union([Type.Literal('zh'),Type.Literal('en')],{description:'Language requested for the new world and its future narration. Omit to use the project language.'})),
  choiceCount:Type.Optional(Type.Integer({minimum:1,description:'Exact guided choice count. New guided worlds default to two; preserve a different user request.'})),
  title: Type.String({
    description: "Interactive world title. Use the user's natural direction as a short playable world title.",
  }),
  premise: Type.Optional(Type.String({
    description: "Playable premise: player role, location, pressure, and core conflict. Keep it concise.",
  })),
  worldContract: Type.Optional(Type.String({
    description: "Durable world contract in natural language. Preserve only user-defined long-lived rules: semantic time, role autonomy, object/clue/relationship systems, taboos, or setting laws. Leave empty when the user did not define rules; do not invent RPG/level systems.",
  })),
  visualContract: Type.Optional(Type.String({
    description: "Visual contract for Play illustrations. Preserve only user-defined visual rules; leave empty when unspecified. Do not invent game frames, colored tiers, UI, or stats.",
  })),
  mode: Type.Optional(Type.Union([
    Type.Literal("open"),
    Type.Literal("guided"),
  ], { description: "open = free actions; guided = emphasize suggested actions. Default open." })),
  initialScene: Type.Optional(Type.String({
    description: "Opening scene shown to the player. Write pure narrative prose for the first playable moment, not a config summary, not a question prompt, and not an action/options list.",
  })),
  suggestedActions: Type.Optional(Type.Array(SuggestedActionParam)),
});

type PlayStartParamsType = Static<typeof PlayStartParams>;

export interface PlayStartToolOptions extends SkillAwareProductionOptions {
  readonly actionPayload?: ActionPayload;
  readonly language?: "zh" | "en";
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
    readonly db: PlayGraphDB;
  }) => { seedOpening(input: { sceneText: string; suggestedActions?: readonly string[] }): Promise<PlayOpeningSeedResult | null> };
}

export function createPlayStartTool(
  pipeline: PipelineRunner | null,
  projectRoot: string,
  sessionId: string,
  playMode?: "open" | "guided",
  options: PlayStartToolOptions = {},
): AgentTool<typeof PlayStartParams> {
  return {
    name: "play_start",
    description:
      "Start an interactive InkOS Play world directly from chat. " +
      "Use when the user asks to play, roleplay, run an open-world interactive story, or start a Tavern-like scene.",
    label: "Start Play",
    parameters: PlayStartParams,
    async execute(
      _toolCallId: string,
      params: PlayStartParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { PlayStore } = await import("../play/play-store.js");
      const { createPlayDB } = await import("../play/play-db-factory.js");
      const { PlayRunner } = await import("../play/play-runner.js");
      const { createPlayPresentation } = await import("../play/play-presentation.js");
      _signal?.throwIfAborted();
      onUpdate?.(textResult("Starting interactive world..."));
      if (!pipeline) {
        throw new Error("play_start requires an initialized InkOS pipeline to create authoritative world state.");
      }
      const playPayload = options.actionPayload?.playStart;
      const activatedSkills = resolveProductionToolSkills(options);
      const store = new PlayStore(projectRoot);
      // The play world is bound 1:1 to the chat session: worldId IS the
      // sessionId. This removes any "which world?" ambiguity, so two play
      // sessions never advance each other's world.
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const title = playPayload?.title ?? params.title;
      const premise = playPayload?.premise ?? params.premise;
      const worldContract = playPayload?.worldContract ?? params.worldContract;
      const visualContract = playPayload?.visualContract ?? params.visualContract;
      const initialScene = playPayload?.initialScene?.trim() || params.initialScene;
      const playLanguage = playPayload?.language ?? params.language ?? options.language ?? "zh";
      const existingWorld = await store.loadWorld(worldId);
      const world = existingWorld
        ? await store.updateWorld(worldId, {
            premise: premise?.trim() ?? existingWorld.premise,
            worldContract: worldContract?.trim() ?? existingWorld.worldContract,
            visualContract: visualContract?.trim() ?? existingWorld.visualContract,
            mode: playMode ?? params.mode ?? existingWorld.mode,
            choiceCount:playPayload?.choiceCount??params.choiceCount??existingWorld.choiceCount,
          }, { accept: false })
        : await store.createWorld({
            id: worldId,
            title: title.trim(),
            premise: premise?.trim() ?? "",
            worldContract: worldContract?.trim() ?? "",
            visualContract: visualContract?.trim() ?? "",
            mode: playMode ?? params.mode ?? "open",
            choiceCount:playPayload?.choiceCount??params.choiceCount??((playMode??params.mode)==='guided'?2:undefined),
            language: playLanguage,
          });
      await store.ensureRun(world.id, runId);

      const existingTranscript = await store.readTranscript(world.id, runId);
      const sceneText = (initialScene?.trim() || (world.language === "en"
        ? [`You enter "${world.title}".`, world.premise || "The scene is set. Make your first move."].join("\n")
        : [`你进入「${world.title}」。`, world.premise || "场景已经就位，等待你的第一个动作。"].join("\n"))).trim();
      const suggestedActions = world.mode === "guided"
        ? validateSuggestedActions(playPayload?.suggestedActions ?? params.suggestedActions)
        : [];
      if(world.mode==='guided'&&world.choiceCount!==undefined&&suggestedActions.length!==world.choiceCount)throw Object.assign(new Error(`Opening requires ${world.choiceCount} choices; received ${suggestedActions.length}`),{code:'PLAY_CHOICE_COUNT_MISMATCH',expected:world.choiceCount,actual:suggestedActions.length});
      let seed: PlayOpeningSeedResult | null = null;
      let graph;
      try {
        const db = createPlayDB(store.runDir(world.id, runId));
        try {
          seed = await runPipelineWithAgentContext(
            pipeline,
            _signal,
            activatedSkills,
            () => {
              const ctx = pipeline.createAgentContext("play");
              const runner = options.runnerFactory?.({
                projectRoot,
                worldId: world.id,
                runId,
                ctx,
                db,
              }) ?? new PlayRunner({
                projectRoot,
                worldId: world.id,
                runId,
                ctx,
                db,
              });
              return runner.seedOpening({ sceneText, suggestedActions });
            },
          );
          _signal?.throwIfAborted();
          graph = db.snapshot();
        } finally {
          closePlayDB(db);
        }

        if (!graph?.entities?.some((entity) => entity.id === "actor_player")
          || !graph.entities.some((entity) => entity.id !== "actor_player")) {
          throw new Error(world.language === "en"
            ? "Play opening state is incomplete: no usable player/world graph was created."
            : "互动世界开场状态不完整：没有生成可用的玩家与世界图谱。");
        }

        if (existingTranscript.length === 0) {
          await store.savePresentation(world.id, runId, createPlayPresentation(0, sceneText, suggestedActions));
          await store.saveCurrentState(world.id, runId, {
            turn: 0,
            worldId: world.id,
            runId,
            mode: world.mode,
            premise: world.premise,
            worldContract: world.worldContract,
            visualContract: world.visualContract,
          });
          await store.appendTranscriptTurn(world.id, runId, {
            role: "assistant",
            content: sceneText,
            suggestedActions: [...suggestedActions],
            timestamp: Date.now(),
          });
        }
      } catch (error) {
        _signal?.throwIfAborted();
        await syncWorkSourceArtifacts({ projectRoot, workId: world.id, accept: false });
        throw error;
      }

      return textResult(
        sceneText,
        {
          kind: "play_world_started",
          presentation: "immersive-scene",
          workId: world.id,
          worldId: world.id,
          runId,
          title: world.title,
          mode: world.mode,
          premise: world.premise,
          worldContract: world.worldContract,
          visualContract: world.visualContract,
          sceneText,
          suggestedActions,
          skillIds: activatedSkillIds(activatedSkills),
          ...(seed ? { seedMutation: seed.mutation } : {}),
          ...(graph ? { graph } : {}),
        },
      );
    },
  };
}

const PlayStepParams = Type.Object({
  input: Type.String({
    description:
      "Copy the player's actual next action or chosen option here. Preserve its meaning and scope; " +
      "do not invent the outcome, scene prose, discoveries, or extra actions for the player.",
  }),
});

type PlayStepParamsType = Static<typeof PlayStepParams>;

export interface PlayStepToolOptions extends SkillAwareProductionOptions {
  readonly language?: "zh" | "en";
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
  }) => { step(input: string): Promise<PlayStepResult> };
}

const PlayReviseParams = Type.Object({
  action: Type.Union([
    Type.Literal("rewrite_scene"),
    Type.Literal("regenerate_last"),
    Type.Literal("edit_last_input"),
    Type.Literal("restore_variant"),
  ], {
    description: "rewrite_scene changes only prose and preserves the exact current choices, turn, events and graph. regenerate_last also generates new choices. edit_last_input changes the player's previous action and recalculates it. restore_variant restores a saved version.",
  }),
  instruction: Type.Optional(Type.String({ description: "Prose/style instruction for rewriting or regenerating the current scene. This is not a new player action." })),
  input: Type.Optional(Type.String({
    description: "Replacement player input when action=edit_last_input.",
  })),
  turn: Type.Optional(Type.Number({
    description: "Turn number when restoring a saved variant.",
  })),
  variantId: Type.Optional(Type.String({
    description: "Saved variant id when action=restore_variant.",
  })),
});

type PlayReviseParamsType = Static<typeof PlayReviseParams>;

export interface PlayReviseToolOptions extends SkillAwareProductionOptions {
  readonly language?: "zh" | "en";
  readonly runnerFactory?: (input: {
    readonly projectRoot: string;
    readonly worldId: string;
    readonly runId: string;
    readonly ctx: AgentContext;
  }) => {
    regenerateLastTurn(input?: string, instruction?: string, options?: { readonly preserveChoices?: boolean }): Promise<PlayReplayResult>;
    restoreVariant(input: { readonly turn: number; readonly variantId: string }): Promise<PlayVariantRestoreResult>;
  };
}

export function createPlayStepTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  sessionId: string,
  options: PlayStepToolOptions = {},
): AgentTool<typeof PlayStepParams> {
  return {
    name: "play_step",
    description:
      "Advance the current InkOS Play world by one player action. " +
      "Only use for an actual in-world player action. For rewriting/rephrasing/shortening the current scene without changing choices or advancing time, use play_revise with action=rewrite_scene. " +
      "Use after play_start when the user keeps acting in the interactive scene. " +
      "Pass through what the player chose; the Play runtime, not this outer agent, resolves the outcome.",
    label: "Play Step",
    parameters: PlayStepParams,
    async execute(
      _toolCallId: string,
      params: PlayStepParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { PlayStore } = await import("../play/play-store.js");
      const { createPlayDB } = await import("../play/play-db-factory.js");
      const { PlayRunner } = await import("../play/play-runner.js");
      const input = (currentExecutionAuthorRequest() ?? params.input).trim();
      if (!input) throw new Error("Play input is empty.");
      const store = new PlayStore(projectRoot);
      // The play world is bound to this chat session (worldId === sessionId).
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        throw new Error(options.language === "en"
          ? "There is no interactive world to advance yet. Start one with play_start first."
          : "还没有可推进的互动世界。先用 play_start 开一局。");
      }
      const target = { worldId, runId, world };
      const activatedSkills = resolveProductionToolSkills(options);
      onUpdate?.(textResult(`Advancing "${target.worldId}" / "${target.runId}"...`));
      const db = createPlayDB(store.runDir(target.worldId, target.runId));
      let runner: ({ step(input: string): Promise<PlayStepResult> } & { close?: () => void }) | undefined;
      try {
        const step = await runPipelineWithAgentContext(pipeline, _signal, activatedSkills, () => {
          const ctx = pipeline.createAgentContext("play");
          const activeRunner = options.runnerFactory?.({
            projectRoot,
            worldId: target.worldId,
            runId: target.runId,
            ctx,
          }) ?? new PlayRunner({
            projectRoot,
            worldId: target.worldId,
            runId: target.runId,
            ctx,
            db,
          });
          runner = activeRunner;
          return activeRunner.step(input);
        });
        const graph = db.snapshot();
        const currentState = await store.loadCurrentState(target.worldId, target.runId);

        return textResult(
          step.sceneText,
          {
            kind: "play_turn_advanced",
            presentation: "immersive-scene",
            workId: target.worldId,
            worldId: target.worldId,
            runId: target.runId,
            title: target.world?.title,
            sceneText: step.sceneText,
            suggestedActions: step.suggestedActions,
            action: step.action,
            mutation: step.mutation,
            observations: step.mutation.blocked
              ? [{
                  code: "play-action-blocked",
                  summary: step.mutation.blockedReason || step.mutation.summary,
                  evidence: [],
                }]
              : [],
            currentState,
            graph,
            skillIds: activatedSkillIds(activatedSkills),
          },
        );
      } finally {
        closePlayRunner(runner);
        closePlayDB(db);
      }
    },
  };
}

export function createPlayReviseTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  sessionId: string,
  options: PlayReviseToolOptions = {},
): AgentTool<typeof PlayReviseParams> {
  return {
    name: "play_revise",
    description:
      "Regenerate, edit, or restore the latest InkOS Play turn using saved turn checkpoints. " +
      "Use rewrite_scene for prose-only edits which must keep current choices, facts and time. Use regenerate_last only when new choices are also wanted. Use edit_last_input only when they change their previous in-world action.",
    label: "Revise Play Turn",
    parameters: PlayReviseParams,
    async execute(
      _toolCallId: string,
      params: PlayReviseParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { PlayStore } = await import("../play/play-store.js");
      const { createPlayDB } = await import("../play/play-db-factory.js");
      const { PlayRunner } = await import("../play/play-runner.js");
      const store = new PlayStore(projectRoot);
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        throw new Error(options.language === "en"
          ? "There is no interactive world to redo yet. Start one with play_start first."
          : "还没有可重做的互动世界。先用 play_start 开一局。");
      }
      const isZh = (world.language ?? "zh") !== "en";
      const activatedSkills = resolveProductionToolSkills(options);
      const db = createPlayDB(store.runDir(worldId, runId));
      let runner: ({
        regenerateLastTurn(input?: string, instruction?: string, options?: { readonly preserveChoices?: boolean }): Promise<PlayReplayResult>;
        restoreVariant(input: { readonly turn: number; readonly variantId: string }): Promise<PlayVariantRestoreResult>;
      } & { close?: () => void }) | undefined;
      const runWithPlayRunner = <T>(
        task: (activeRunner: NonNullable<typeof runner>) => Promise<T>,
      ): Promise<T> => runPipelineWithAgentContext(pipeline, _signal, activatedSkills, () => {
        const ctx = pipeline.createAgentContext("play");
        const activeRunner = options.runnerFactory?.({ projectRoot, worldId, runId, ctx }) ?? new PlayRunner({
          projectRoot,
          worldId,
          runId,
          ctx,
          db,
        });
        runner = activeRunner;
        return task(activeRunner);
      });

      let replay: PlayReplayResult;
      // finally 关闭 runner 自建的 play.db 连接：句柄不关闭时 Windows 上无法删除数据库文件。
      try {
        if (params.action === "restore_variant") {
          const turn = params.turn;
          const variantId = params.variantId?.trim();
          if (typeof turn !== "number" || !Number.isFinite(turn) || !variantId) {
            throw new Error(isZh
              ? "恢复版本需要 turn 和 variantId。"
              : "Restoring a variant requires both turn and variantId.");
          }
          onUpdate?.(textResult(`Restoring play variant "${variantId}"...`));
          const restored = await runWithPlayRunner((activeRunner) => activeRunner.restoreVariant({
            turn: Math.trunc(turn),
            variantId,
          }));
          return textResult(
            restored.sceneText || (isZh ? "已切换到指定互动回合版本。" : "Switched to the requested play turn variant."),
            {
              kind: "play_variant_restored",
              presentation: "immersive-scene",
              workId: worldId,
              worldId,
              runId,
              title: world.title,
              turn: restored.turn,
              variantId: restored.variantId,
              sceneText: restored.sceneText,
              suggestedActions: restored.suggestedActions,
              skillIds: activatedSkillIds(activatedSkills),
            },
          );
        }

        const replacement = params.action === "edit_last_input" ? params.input?.trim() : undefined;
        if (params.action === "edit_last_input" && !replacement) {
          throw new Error(isZh
            ? "编辑上一条玩家动作需要提供新的 input。"
            : "Editing the previous player action requires a new input.");
        }
        onUpdate?.(textResult(params.action === "edit_last_input" ? "Replaying edited play turn..." : "Regenerating last play turn..."));
        replay = await runWithPlayRunner((activeRunner) => params.action === "rewrite_scene"
          ? activeRunner.regenerateLastTurn(undefined, params.instruction, { preserveChoices: true })
          : activeRunner.regenerateLastTurn(replacement, params.instruction));
        const graph = db.snapshot();
        const currentState = await store.loadCurrentState(worldId, runId);

        return textResult(
          replay.sceneText,
          {
            kind: "play_turn_revised",
            presentation: "immersive-scene",
            workId: worldId,
            worldId,
            runId,
            title: world.title,
            sceneText: replay.sceneText,
            suggestedActions: replay.suggestedActions,
            action: replay.action,
            mutation: replay.mutation,
            replayedInput: replay.replayedInput,
            previousVariantId: replay.previousVariantId,
            variantId: replay.variantId,
            currentState,
            graph,
            skillIds: activatedSkillIds(activatedSkills),
          },
        );
      } finally {
        closePlayRunner(runner);
        closePlayDB(db);
      }
    },
  };
}
