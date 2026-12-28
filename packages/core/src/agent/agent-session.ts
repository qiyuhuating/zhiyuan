import { type AgentSessionConfig, type AgentSessionResult } from "./agent-session-contracts.js";
import { agentCache, agentCacheKey, ensureCleanupTimer, removeCachedAgentAsync, runInAgentSessionQueue } from "./agent-session-cache.js";
import { completedInteractiveScene, convertAgentMessagesForModel, turnHasObservableOutcome } from "./agent-session-messages.js";
import { compileHarnessContextText } from "./agent-session-context.js";
import { resolveAgentSession } from "./agent-session-resolution.js";
import { createCachedAgent } from "./agent-session-create.js";
import { executeCachedAgentTurn } from "./agent-session-turn.js";
/**
 * Run a single conversation turn within a cached Agent session.
 *
 * Cached Agents retain a validated summary prefix and recent messages.
 * The full committed conversation remains available from the transcript.
 */
export async function runAgentSession(
  config: AgentSessionConfig,
  userMessage: string,
): Promise<AgentSessionResult> {
  return runInAgentSessionQueue(config.projectRoot, config.sessionId, async () => {
    let currentConfig = config;
    const visited = new Set<string>();
    let result = await runAgentSessionUnlocked(currentConfig, userMessage);
    while (result.workTransition && !result.errorMessage) {
      const transition = result.workTransition;
      const scene = completedInteractiveScene(transition.action.capabilityId, transition.action.result);
      if (scene !== undefined) {
        await removeCachedAgentAsync(agentCacheKey(config.projectRoot, config.sessionId));
        return {...result,workTransition:undefined,workId:transition.work.id,profileId:transition.work.profileId,responseText:scene};
      }
      if (visited.has(transition.work.id)) throw Object.assign(new Error("Repeated Work binding transition"), { code: "WORK_BINDING_CYCLE" });
      visited.add(transition.work.id);
      await removeCachedAgentAsync(agentCacheKey(config.projectRoot, config.sessionId));
      currentConfig = {
        ...currentConfig,
        workId: transition.work.id,
        profileId: transition.work.profileId,
        bookId: transition.work.profileId === "longform-novel" ? transition.work.id : null,
        sessionKind: "work", actionSource: "free-text", requestedIntent: undefined,
        proposalAction: undefined, actionPayload: undefined,
        resumeAction: transition.action,
      };
      result = await runAgentSessionUnlocked(currentConfig, userMessage);
    }
    return result;
  });
}

export { type AgentSessionConfig, type AgentSessionResult, type AgentSessionAttachment } from "./agent-session-contracts.js";

export { turnHasObservableOutcome, convertAgentMessagesForModel } from "./agent-session-messages.js";

export { compileHarnessContextText } from "./agent-session-context.js";

export { evictAgentCache, abortAgentSession } from "./agent-session-cache.js";

async function runAgentSessionUnlocked(config:AgentSessionConfig,userMessage:string):Promise<AgentSessionResult>{
  const resolved=await resolveAgentSession(config);
  const {requestedModelIdentity,projectRoot,bookId,sessionKind,profileId,workId,actionSource,requestedIntent,proposalAction,actionPayloadKey,skillResolutionKey,language,allowSystemFileRead,playWorldExists,suppressProductionTools,executionMode,cacheKey,currentRevision}=resolved;
  // ----- Resolve or create Agent -----
  let cached = agentCache.get(cacheKey);

  if (cached) {

    // Evict and rebuild if model protocol identity OR bookId changed. Both are
    // captured into the Agent at construction time (model via initialState,
    // bookId via closures in systemPrompt / tools / transformContext), so a
    // mismatch means the cached Agent would keep using stale context.
    const modelChanged = cached.modelIdentity !== requestedModelIdentity;
    const projectRootChanged = cached.projectRoot !== projectRoot;
    const bookChanged = cached.bookId !== bookId;
    const sessionKindChanged = cached.sessionKind !== sessionKind;
    const profileChanged = cached.profileId !== profileId || cached.workId !== workId;
    const actionSourceChanged = cached.actionSource !== actionSource;
    const requestedIntentChanged = cached.requestedIntent !== requestedIntent;
    const proposalActionChanged = cached.proposalAction !== proposalAction;
    const actionPayloadChanged = cached.actionPayloadKey !== actionPayloadKey;
    const skillResolutionChanged = cached.skillResolutionKey !== skillResolutionKey;
    const languageChanged = cached.language !== language;
    const apiKeyChanged = cached.apiKey !== config.apiKey;
    const readPermissionChanged = cached.allowSystemFileRead !== allowSystemFileRead;
    const playWorldChanged = cached.playWorldExists !== playWorldExists;
    const backgroundTaskContextChanged = cached.backgroundTaskContext !== config.backgroundTaskContext;
    const suppressProductionToolsChanged = cached.suppressProductionTools !== suppressProductionTools || cached.executionMode !== executionMode;
    const historyScopeChanged = cached.historyScope !== (config.historyScope ?? "full");
    const transcriptChanged = cached.lastCommittedSeq !== currentRevision.lastCommittedSeq || cached.transcriptFingerprint !== currentRevision.fingerprint;

    if (
      modelChanged ||
      projectRootChanged ||
      bookChanged ||
      sessionKindChanged ||
      profileChanged ||
      actionSourceChanged ||
      requestedIntentChanged ||
      proposalActionChanged ||
      actionPayloadChanged ||
      skillResolutionChanged ||
      languageChanged ||
      apiKeyChanged ||
      readPermissionChanged ||
      playWorldChanged ||
      backgroundTaskContextChanged ||
      suppressProductionToolsChanged ||
      historyScopeChanged ||
      transcriptChanged
    ) {
      await removeCachedAgentAsync(cacheKey);
      cached = undefined;
    }
  }  if(!cached){
    cached=await createCachedAgent(resolved);
    agentCache.set(cacheKey,cached);
    ensureCleanupTimer();
  }
  return executeCachedAgentTurn(resolved,cached,userMessage);
}
