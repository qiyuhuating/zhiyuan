import { mergeActivatedSkillGuidance, resolveProfileSkillActivations, resolveWorkSkillActivations } from "../skills/index.js";
import { createUseSkillTool, type ActivatedSkillGuidance } from "./skill-tool.js";
import { buildProductionCapabilityRegistry, confirmedCapabilityBinding } from "../harness/production-registry.js";
import { CreativeEpisodeStore, EpisodePersistenceError } from "../harness/episode-store.js";
import { join } from "node:path";
import { CreativeHarnessRuntime } from "../harness/runtime.js";
import { ToolResultArchive } from "./tool-result-archive.js";
import { createCapabilityPiTools } from "../harness/pi-tools.js";
import { transitionSessionToWork } from "../interaction/book-session-store.js";
import { createHash, randomUUID } from "node:crypto";
import { buildHarnessSystemPrompt } from "../harness/system-prompt.js";
import { TURN_COMPLETION_GUIDANCE, TurnArtifactDeliveries, createTurnCompletionTool } from "./turn-completion.js";
import { createGoalProposalTool } from "./goal-proposal-tool.js";
import { ConversationCheckpointStore } from "../harness/conversation-checkpoint.js";
import { restoreIndexedConversation } from "../interaction/transcript-recovery-index.js";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { AuditMessageProjection } from "../harness/audit-message-projection.js";
import { createHarnessContextTransform } from "../harness/agent-context.js";
import { adaptRestoredAgentMessagesForModel, restoreAgentMessagesFromTranscript } from "../interaction/session-transcript-restore.js";
import { createInitialSystemMessage, toToolDeclaration } from "@earendil-works/pi-ai";
import { preserveToolArgumentTypes } from "./tool-arguments.js";
import { guardedPiNonStreaming, guardedPiStream } from "./pi-stream.js";
import { resolvePiApiKey } from "../llm/pi-runtime.js";
import { completedInteractiveScene, convertAgentMessagesForModel, isAbortLike, stopForWorkTransition } from "./agent-session-messages.js";
import { isHostConfirmedAction, loadSurfaceWork } from "./agent-session-identity.js";
import { agentContextBudget, agentOutputBudget, compileHarnessContextText } from "./agent-session-context.js";
import type { ResolvedAgentSession } from "./agent-session-resolution.js";
import type { CachedAgent } from "./agent-session-cache.js";
const WORK_CREATION_ACTIONS = new Set([
  "create_work", "create_book", "short_fiction_run", "short_run", "script_create", "storyboard_create",
  "interactive_film_create", "translation_create", "fanfic_create", "fanfic_init", "continuation_import",
  "spinoff_create", "imitation_create", "style_imitation", "play_start",
]);

export async function createCachedAgent(resolved:ResolvedAgentSession):Promise<CachedAgent>{
  const {config,effectiveSkillResolution,skillResolution,profiles,work,actionSource,skillRegistry,profileId,requestedIntent,pipeline,projectRoot,sessionId,proposalAction,language,actionPayload,playMode,playWorldExists,allowSystemFileRead,profile,executionMode,suppressProductionTools,workId,model,sessionKind,currentRevision,onContextCompression,bookId,actionPayloadKey,skillResolutionKey,requestedModelIdentity}=resolved;
  let cached:CachedAgent|undefined;

  const turnSkills = new Map<string, ActivatedSkillGuidance>(
    effectiveSkillResolution.usedSkills.map((skill) => [skill.id, { skill, resources: [] }]),
  );
  const profileSkills = (targetProfileId: string, includeRecommended = false) => (
    resolveProfileSkillActivations(
      skillResolution.availableSkills,
      profiles.require(targetProfileId),
      { includeRecommended },
    )
  );
  const workSkills = resolveWorkSkillActivations(skillResolution.availableSkills, work);
  const allowIntentSkillSelection = actionSource === "free-text"
    && skillResolution.forcedSkillIds.length === 0;
  const intentSkillTool = allowIntentSkillSelection
    ? createUseSkillTool({
        registry: skillRegistry,
        disabledSkillIds: skillResolution.disabledSkillIds,
        onActivate: (activation) => turnSkills.set(activation.skill.id, activation),
      })
    : undefined;
  const filmAuthoring = profileId === "interactive-film" && work !== null
    ? await import("./film-authoring-tools.js") : undefined;
  const capabilities = buildProductionCapabilityRegistry({
    confirmedCreation: isHostConfirmedAction(actionSource, requestedIntent),
    pipeline,
    projectRoot,
    sessionId,
    profileId,
    proposalAction,
    work,
    language,
    actionPayload,
    playMode,
    playWorldExists,
    sameSessionProposal: profileId !== "workspace-default",
    allowSystemFileRead,
    intentSkillTool,
    requestedSkillIds: () => [...turnSkills.keys()],
    attachmentPaths: () => cached?.currentAttachmentPaths ?? [],
    activeSkills: () => [...turnSkills.values()],
    workerSkills: (agent) => {
      if (agent === "architect" || agent === "writer") {
        return mergeActivatedSkillGuidance(profileSkills("longform-novel"), workSkills);
      }
      if (agent === "auditor" || agent === "reviser") {
        return mergeActivatedSkillGuidance(profileSkills("longform-novel", true), workSkills);
      }
      return [];
    },
    profileSkills,
    skillActivations: (...skillIds) => skillIds.flatMap((id) => {
      const skill = skillResolution.availableSkills.find((candidate) => candidate.id === id);
      return skill ? [{ skill, resources: [] }] : [];
    }),
    interactiveFilmAuthoring: profileId === "interactive-film" && work !== null,
  }, filmAuthoring);
  const episodeStore = CreativeEpisodeStore.forAsyncWrites(join(projectRoot, ".inkos", "harness.sqlite"));
  const harnessRuntime = new CreativeHarnessRuntime(projectRoot, capabilities, profiles, episodeStore);
  const confirmedCapabilityAction = isHostConfirmedAction(actionSource, requestedIntent) && requestedIntent
    ? confirmedCapabilityBinding(requestedIntent)
    : undefined;
  const entryCreation = !work && proposalAction ? confirmedCapabilityBinding(proposalAction) : undefined;
  const toolArchive = new ToolResultArchive(projectRoot, sessionId);
  const agentTools = createCapabilityPiTools({
    registry: capabilities,
    profile,
    projectReadResult: (capabilityId, actionId, parameters, result) => {
      const artifactRead = typeof (parameters as { artifactId?: unknown })?.artifactId === "string";
      return capabilityId === "workspace" && (actionId === "retrieve_material" || (actionId === "read" && (!allowSystemFileRead || artifactRead)))
        ? toolArchive.project(result, config.historyScope === "window", true) : Promise.resolve(result);
    },
    includeAction: (capabilityId, action) => {
      if (executionMode === "plan" && action.risk !== "read") return false;
      if (confirmedCapabilityAction) {
        return capabilityId === confirmedCapabilityAction.capabilityId && action.id === confirmedCapabilityAction.actionId;
      }
      if (entryCreation && (WORK_CREATION_ACTIONS.has(action.id) || (capabilityId==="visual" && action.id==="generate_cover"))) {
        return capabilityId===entryCreation.capabilityId && action.id===entryCreation.actionId && action.requiresConfirmation!==true;
      }
      return action.requiresConfirmation !== true;
    },
    executeAction: async (capabilityId, actionId, parameters, signal, onUpdate) => {
      if (!cached) throw new Error("Creative harness session is unavailable.");
      cached.turnCompletion = undefined;
      const ephemeral = cached.currentEpisode === null;
      const handle = cached.currentEpisode ?? await cached.harnessRuntime.startEpisodeAsync({
        profileId: cached.profileId,
        mode: executionMode,
        work,
      });
      cached.activeActions++;
      try {
        const result = await cached.harnessRuntime.executeAction({
          handle,
          capabilityId,
          actionId,
          parameters,
          source: actionSource === "free-text" ? "agent" : "explicit",
          confirmed: isHostConfirmedAction(actionSource, requestedIntent),
          signal,
          onUpdate,
        });
        if (result.artifacts.length > 0 || capabilities.resolve(capabilityId, actionId).action.risk !== "read") {
          cached.hasDelivery = true;
          cached.deliveryFailed = false;
        }
        cached.artifactDeliveries.observe(result, parameters);
        cached.completedPlayScene = completedInteractiveScene(capabilityId, result) ?? cached.completedPlayScene;
        if (result.status === "success" && WORK_CREATION_ACTIONS.has(actionId)) {
          const ids = new Set(result.artifacts.map(artifact => artifact.workId));
          const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : undefined;
          const createdId = typeof data?.workId === "string" ? data.workId : ids.size === 1 ? [...ids][0] : undefined;
          if (createdId && (createdId !== cached.workId || !work)) {
            const createdWork = await loadSurfaceWork(projectRoot, createdId);
            if (createdWork) {
              const targetSession = await transitionSessionToWork(projectRoot, sessionId, cached.workId, createdWork.id);
              cached.pendingWorkTransition = { work: createdWork, action: {
                replayOnly: true,
                toolCallId: `work-transition-${randomUUID()}`, capabilityId, actionId,
                parameters: parameters as Record<string, unknown>, result,
              } };
              config.onWorkTransition?.(targetSession);
            }
          }
        }
        if (ephemeral) await cached.harnessRuntime.finishEpisodeAsync(handle, "completed");
        return result;
      } catch (error) {
        cached.deliveryFailed = true;
        if (error instanceof EpisodePersistenceError) {
          cached.actionPersistenceError??=error;
          cached.agent.abort();
        }
        if (ephemeral) {
          try{await cached.harnessRuntime.finishEpisodeAsync(handle,isAbortLike(error)?"cancelled":"failed");}
          catch(cleanup){process.emitWarning("Cannot finalize interrupted action episode: "+String(cleanup));}
        }
        throw error;
      } finally {
        cached.activeActions--;
      }
    },
  });
  const visibleTools = suppressProductionTools
    ? agentTools.filter((tool) => {
        const [capabilityId, actionId] = tool.name.split("__", 2);
        if (!capabilityId || !actionId) return false;
        return capabilities.resolve(capabilityId, actionId).action.risk === "read";
      })
    : agentTools;
  const baseSystemPrompt = buildHarnessSystemPrompt({
    profile,
    work,
    language,
    skills: effectiveSkillResolution,
    allowIntentSkillSelection,
    ...(isHostConfirmedAction(actionSource, requestedIntent) && requestedIntent
      ? { confirmedAction: requestedIntent }
      : {}),
    ...(config.resumeAction ? { resumeAfterAction: true } : {}),
  });
  const planGuidance = executionMode === "plan"
    ? "PLAN MODE: inspect existing evidence and constraints using read-only tools. Produce a concrete plan with dependencies, input revisions, resource limits, acceptance criteria and required author approval. Do not execute the plan or claim delivery."
    : undefined;
  const systemPrompt = [baseSystemPrompt, TURN_COMPLETION_GUIDANCE, planGuidance, config.backgroundTaskContext]
    .filter(Boolean).join("\n\n");
  const tools = [...visibleTools,
        ...(!confirmedCapabilityAction && !entryCreation && actionSource === "free-text" ? [createGoalProposalTool({projectRoot,sessionId,profileId,workId})] : []),
        ...(visibleTools.some(tool => tool.name === "workspace__read" || tool.name === "workspace__retrieve_material") ? [toolArchive.tool()] : []),
        createTurnCompletionTool({
        state: () => cached ?? { activeActions: 0, hasDelivery: false, deliveryFailed: false },
        complete: result => { if (!cached) throw new Error("Session unavailable"); cached.turnCompletion = result; },
        validateDelivery: () => cached!.artifactDeliveries.validate(projectRoot),
      })];
  const budgetTokens = agentContextBudget(model, systemPrompt, tools);
  const canReadArchives = tools.some(tool => tool.name === 'read_archived_tool_result');
  const historyIdentity = createHash("sha256").update(JSON.stringify({
    model: model.id, provider: model.provider, api: model.api, baseUrl: model.baseUrl,
    profile: profileId, work: workId, sessionKind, language, budget: budgetTokens, executionMode,
    promptVersion: 5,
  })).digest("hex");
  const checkpointStore = new ConversationCheckpointStore(projectRoot,sessionId,historyIdentity);
  const recoveryIdentity = createHash("sha256").update(JSON.stringify({historyIdentity,canReadArchives,compat:model.compat})).digest("hex");
  const savedCheckpoint=await checkpointStore.load();
  const restored= savedCheckpoint ? await restoreIndexedConversation({root:projectRoot,sessionId,sessionKind,identity:recoveryIdentity,
    model,canReadArchives,revision:currentRevision,checkpoint:savedCheckpoint}) : undefined;
  const persistedObservations = new WeakSet<AgentMessage>();
  const auditProjection = new AuditMessageProjection();
  const historyWindow = createHarnessContextTransform({
      projectRoot,
      work,
      profile,
      budgetTokens,
      immutableCompletedMessages: true,
      trackExecutionEvents: true,
      compactActiveArchives: canReadArchives,
      retireArchivedObservation: config.historyScope === "window" ? (message,replacement) => {
        if (!persistedObservations.has(message)
          || message.role !== "toolResult" || replacement.role !== "toolResult") return false;
        auditProjection.invalidate(message);
        message.content = replacement.content;
        message.details = replacement.details;
        return true;
      } : undefined,
      projectCompletedHistory: (messages) => adaptRestoredAgentMessagesForModel(messages, model, canReadArchives),
      checkpoint: checkpointStore,
      semanticCompiler: async (request) => ({
        content: await compileHarnessContextText({
          model,
          apiKey: config.apiKey,
          stream: config.stream !== false,
          proxyUrl: config.proxyUrl,
          systemPrompt: "Compile only the supplied compressible Work context into concise Markdown. Preserve source pointers, names, constraints, current state, and unresolved work. Do not alter protected context.",
          contextPrefix: `Current intent:\n${request.intent}`,
          userPrompt: request.fragments.map((fragment) => `\n## ${fragment.source}\nSource pointer: ${fragment.pointer ?? fragment.id}\n${fragment.content}`).join("\n"),
          maxTokens: request.maxTokens,
          signal: request.signal,
        }),
        sourceIds: request.fragments.map((fragment) => fragment.id),
      }),
      conversationCompactor: async (request) => compileHarnessContextText({
        model,
        apiKey: config.apiKey,
        stream: config.stream !== false,
        proxyUrl: config.proxyUrl,
        systemPrompt: request.scope === "active"
          ? "Summarize only the supplied completed exchanges of the current request. Preserve relevant evidence, exact paths, revisions, archive IDs and offsets, observed errors, and unfinished work. Do not infer completion; host receipts remain authoritative."
          : "Summarize only the supplied committed historical records, not the current task. Preserve durable user constraints, exact paths, revisions, archive IDs and offsets, actual successes/failures, and unfinished work. Distinguish requested actions from executed ones and partial reads from complete reads. Use only recorded evidence; the host receipts remain authoritative.",
        contextPrefix: `Current intent:\n${request.intent}\n\nCompleted history:`,
        userPrompt: request.history,
        maxTokens: request.maxTokens,
        signal: request.signal,
      }),
      onContextCompression,
  });
  const initialAgentMessages = restored && savedCheckpoint
    ? historyWindow.restoreVerifiedWindow(savedCheckpoint,restored.messages)
    : await historyWindow.restoreWindow(adaptRestoredAgentMessagesForModel(
        await restoreAgentMessagesFromTranscript(projectRoot,sessionId,sessionKind),model,canReadArchives));
  // toToolDeclaration owns its JSON parameter graph; constrained sampling
  // can still share a config object with the executable tool, so detach it.
  const declarations=tools.map(tool=>{
    const declaration=toToolDeclaration(tool);
    if(declaration.constrainedSampling&&typeof declaration.constrainedSampling==="object")
      declaration.constrainedSampling=structuredClone(declaration.constrainedSampling);
    Object.defineProperty(declaration,Symbol.for("zhiyuan.immutableToolDeclaration"),{value:true});
    return declaration;
  });
  const hostSystem = auditProjection.adopt(createInitialSystemMessage(systemPrompt,declarations)!);
  const agent = new Agent({
    beforeToolCall: preserveToolArgumentTypes,
    initialState: { model, tools, messages: [hostSystem, ...initialAgentMessages] },
    // The converter alone owns insertion of the trusted system message.
    transformContext: (messages, signal) => historyWindow(messages.slice(1), signal),
    convertToLlm: messages => convertAgentMessagesForModel(messages,hostSystem,auditProjection),
    streamFn: (streamModel, context, options) => {
      // Pi snapshots its tool table per run. Resume with the new Work's actual
      // Profile before another model call, rather than continuing with stale tools.
      if (cached?.pendingWorkTransition) return stopForWorkTransition(streamModel);
      if (cached?.completedPlayScene !== undefined) return stopForWorkTransition(streamModel);
      if (cached?.turnCompletion) return stopForWorkTransition(streamModel);
      const streamOptions = {
        ...options,
        maxTokens: agentOutputBudget(streamModel),
        toolChoice: "required" as const,
      };
      return config.stream === false
        ? guardedPiNonStreaming(streamModel, context, streamOptions, config.proxyUrl)
        : guardedPiStream(streamModel, context, streamOptions);
    },
    getApiKey: (provider: string) => {
      if (config.apiKey) return config.apiKey;
      return resolvePiApiKey(provider);
    },
  });

  cached = {
    activeActions: 0,
    hasDelivery: false,
    deliveryFailed: false,
    artifactDeliveries: new TurnArtifactDeliveries(),
    agent,
    historyWindow,
    auditProjection,
    recoveryIndex: restored?.index,
    recoveryIdentity,
    canReadArchives,
    historyScope: config.historyScope ?? "full",
    fullHistoryFromDisk: currentRevision.lastCommittedSeq > 0,
    persistedObservations,
    sessionId,
    projectRoot,
    bookId,
    sessionKind,
    profileId,
    workId,
    actionSource,
    requestedIntent,
    proposalAction,
    actionPayloadKey,
    skillResolutionKey,
    turnSkills,
    harnessRuntime,
    episodeStore,
    currentEpisode: null,
    playWorldExists,
    language,
    modelIdentity: requestedModelIdentity,
    apiKey: config.apiKey,
    allowSystemFileRead,
    backgroundTaskContext: config.backgroundTaskContext,
    suppressProductionTools,
    executionMode,
    currentAttachmentPaths: (config.attachments ?? [])
      .map((attachment) => attachment.storedPath?.trim())
      .filter((path): path is string => Boolean(path)),
    lastCommittedSeq: currentRevision.lastCommittedSeq,
    transcriptFingerprint: currentRevision.fingerprint,
    historyBytes: 0,
    lastActive: Date.now(),
  };
  return cached;
}
