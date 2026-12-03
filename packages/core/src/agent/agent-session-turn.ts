import { readTranscriptRevision, type TranscriptRevision } from "../interaction/session-transcript.js";
import { assistantInvokesSkill, sanitizeSkillTurnMessage } from "./skill-tool.js";
import { randomUUID } from "node:crypto";
import { TURN_COMPLETION_TOOL, TurnArtifactDeliveries } from "./turn-completion.js";
import { advanceConversationIndex } from "../interaction/transcript-recovery-index.js";
import { type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { restoreAgentMessagesFromTranscript } from "../interaction/session-transcript-restore.js";
import { type AssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import { type EvidenceEntry, withExecutionEvidence } from "../harness/execution-evidence.js";
import { opaqueConversationId, runWithAgentTrajectory } from "../llm/agent-trajectory.js";
import { type AgentSessionResult } from "./agent-session-contracts.js";
import { removeCachedAgentAsync } from "./agent-session-cache.js";
import { appendAgentTranscriptEvent, assistantErrorMessage, attachmentImages, buildAttachmentUserBlock, currentTurnCompletion, ensureSessionCreatedEvent, extractTextFromAssistant, isAbortLike, lastAssistantMessage, messageTimestamp, resumedActionMessages, toolCallIdForMessage, transcriptRoleForMessage, turnHasObservableOutcome } from "./agent-session-messages.js";
import type { ResolvedAgentSession } from "./agent-session-resolution.js";
import type { CachedAgent } from "./agent-session-cache.js";
import type { HarnessEpisodeHandle } from "../harness/runtime.js";

async function bestEffortTurnCleanup(label:string,run:()=>Promise<unknown>):Promise<void>{
  try{await run();}
  catch(error){process.emitWarning(label+": "+String(error));}
}
export async function executeCachedAgentTurn(resolved:ResolvedAgentSession,cached:CachedAgent,userMessage:string):Promise<AgentSessionResult>{
  const {config,skillResolution,language,projectRoot,sessionId,bookId,sessionKind,model,executionMode,work,onEvent,cacheKey,currentRevision}=resolved;
  cached.lastActive = Date.now();
  cached.currentAttachmentPaths = (config.attachments ?? [])
    .map((attachment) => attachment.storedPath?.trim())
    .filter((path): path is string => Boolean(path));
  cached.turnSkills.clear();
  for (const skill of skillResolution.usedSkills) {
    cached.turnSkills.set(skill.id, { skill, resources: [] });
  }
  const { agent, historyWindow } = cached;
  historyWindow.beginRequest();
  const compactedHistoryCount = historyWindow.compactedCount();
  const requestMessageStart = agent.state.messages.length;
  const attachmentBlock = buildAttachmentUserBlock(config.attachments, language);
  const promptMessage = attachmentBlock ? `${userMessage}${attachmentBlock}` : userMessage;
  const promptImages = attachmentImages(config.attachments);
  let parentUuid: string | null = null;
  let piTurnIndex = 0;
  let lastAssistantUuid: string | null = null;
  let skillTurnActive = cached.turnSkills.size > 0;

  // ----- Prepare transcript persistence -----
  const requestId = randomUUID();
  await ensureSessionCreatedEvent(projectRoot, sessionId, bookId, sessionKind, cached.profileId, cached.workId);
  await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
    type: "request_started",
    version: 1,
    sessionId,
    requestId,
    seq,
    timestamp: Date.now(),
    sessionKind,
    profileId: cached.profileId,
    workId: cached.workId,
    input: promptMessage,
  }));
  let transcriptTerminal:"failed"|"committed"|undefined;
  let auditWarning:AgentSessionResult["auditWarning"];
  const persistFailure=async (message:string)=>{
    if(transcriptTerminal)return;
    await appendAgentTranscriptEvent(projectRoot,sessionId,seq=>({
      type:"request_failed",version:1,sessionId,requestId,seq,timestamp:Date.now(),error:message,
    }));
    transcriptTerminal="failed";
  };
  let episodeHandle:HarnessEpisodeHandle;
  try{
    if (config.resumeAction) {
      if (promptMessage.trim()) {
        const uuid = randomUUID();
        const message = { role: "user" as const, content: promptMessage, timestamp: Date.now() };
        agent.state.messages = [...agent.state.messages, message];
        await appendAgentTranscriptEvent(projectRoot, sessionId, seq => ({
          type: "message", version: 1, sessionId, requestId, uuid, parentUuid: null,
          seq, role: "user", visibility: "model", timestamp: message.timestamp, piTurnIndex: 0, message,
        }));
        parentUuid = uuid;
      }
      const [actionAssistant, actionResult] = resumedActionMessages(model, config.resumeAction);
      const actionAssistantUuid = randomUUID();
      const actionResultUuid = randomUUID();
      agent.state.messages = [...agent.state.messages, actionAssistant, actionResult];
      await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
        type: "message",
        version: 1,
        sessionId,
        requestId,
        uuid: actionAssistantUuid,
        parentUuid,
        seq,
        role: "assistant",
        ...(config.resumeAction?.replayOnly ? { visibility: "model" as const } : {}),
        timestamp: actionAssistant.timestamp,
        piTurnIndex: 0,
        toolCallId: config.resumeAction!.toolCallId,
        message: actionAssistant,
      }));
      await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
        type: "message",
        version: 1,
        sessionId,
        requestId,
        uuid: actionResultUuid,
        parentUuid: actionAssistantUuid,
        seq,
        role: "toolResult",
        ...(config.resumeAction?.replayOnly ? { visibility: "model" as const } : {}),
        timestamp: actionResult.timestamp,
        piTurnIndex: 0,
        toolCallId: config.resumeAction!.toolCallId,
        sourceToolAssistantUuid: actionAssistantUuid,
        message: actionResult,
      }));
      historyWindow.recordExecutionMessage(actionAssistant);
      historyWindow.recordExecutionMessage(actionResult);
      parentUuid = actionResultUuid;
      lastAssistantUuid = actionAssistantUuid;
    }
    cached.episodeStore.prepareWrites();
    episodeHandle = await cached.harnessRuntime.startEpisodeAsync({
      profileId: cached.profileId,
      mode: executionMode,
      work,
      authorRequest: userMessage,
      baselineWork: config.baselineWork,
      episodeId: `episode-${requestId}`,
    });
  }catch(error){
    await bestEffortTurnCleanup("Cannot persist startup failure",()=>persistFailure(error instanceof Error?error.message:String(error)));
    await bestEffortTurnCleanup("Cannot evict interrupted Agent",()=>removeCachedAgentAsync(cacheKey));
    throw error;
  }
  cached.currentEpisode = episodeHandle;
  cached.completedPlayScene = undefined;
  cached.turnCompletion = undefined;
  cached.hasDelivery = config.resumeAction?.result.status === "success";
  cached.deliveryFailed = false;
  cached.actionPersistenceError=undefined;
  cached.artifactDeliveries = new TurnArtifactDeliveries();
  if (config.resumeAction) cached.artifactDeliveries.observe(config.resumeAction.result, config.resumeAction.parameters);
  let episodeFinished = false;
  const finishEpisode = async (status: "completed" | "failed" | "cancelled") => {
    if (episodeFinished) return;
    await cached!.harnessRuntime.finishEpisodeAsync(episodeHandle, status);
    episodeFinished = true;
    cached!.currentEpisode = null;
  };

  const persistAgentEvent = async (event: AgentEvent): Promise<void> => {
    if (event.type === "turn_start") {
      piTurnIndex += 1;
      return;
    }
    if (event.type !== "message_end") return;

    const role = transcriptRoleForMessage(event.message);
    if (!role) return;

    if (assistantInvokesSkill(event.message)) skillTurnActive = true;
    const persistedMessage = sanitizeSkillTurnMessage(event.message, skillTurnActive);
    const controlMessage = role === "assistant"
      ? (event.message as AssistantMessage).content.some(part => part.type === "toolCall" && part.name === TURN_COMPLETION_TOOL)
      : role === "toolResult" && (event.message as ToolResultMessage).toolName === TURN_COMPLETION_TOOL;
    const completion = role === "assistant" && cached?.turnCompletion
      && (event.message as AssistantMessage).content.length === 0 ? cached.turnCompletion : undefined;
    const uuid = randomUUID();
    const isToolResult = role === "toolResult";
    const toolCallId = toolCallIdForMessage(event.message);
    await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
      type: "message",
      version: 1,
      sessionId,
      requestId,
      uuid,
      parentUuid: isToolResult && lastAssistantUuid ? lastAssistantUuid : parentUuid,
      seq,
      role,
      ...(controlMessage ? { visibility: "model" as const } : {}),
      ...(completion ? { display: { completion } } : {}),
      timestamp: messageTimestamp(event.message),
      piTurnIndex,
      ...(toolCallId ? { toolCallId } : {}),
      ...(isToolResult && lastAssistantUuid
        ? { sourceToolAssistantUuid: lastAssistantUuid }
        : {}),
      ...(role === "user" && config.attachments?.length ? { display: { userInput: {
        text: userMessage, language: language === "en" ? "en" as const : "zh" as const,
        attachments: config.attachments.map(attachment => ({ filename: attachment.filename })),
      } } } : {}),
      message: persistedMessage,
    }));

    historyWindow.recordExecutionMessage(event.message);
    if (role === "toolResult") cached!.persistedObservations.add(event.message);
    if (role === "assistant") lastAssistantUuid = uuid;
    parentUuid = uuid;
  };

  // ----- Subscribe to events (transcript persistence + SSE forwarding) -----
  const unsubscribe = agent.subscribe(async (event: AgentEvent) => {
    await persistAgentEvent(event);
    if ((event.type === "tool_execution_start" || event.type === "tool_execution_end" || event.type === "tool_execution_update")
      && event.toolName === TURN_COMPLETION_TOOL) return;
    if (onEvent) {
      // The window may release a persisted tool payload later. Do not mutate
      // previously delivered message or turn-end event objects.
      if ((event.type === "message_start" || event.type === "message_update" || event.type === "message_end") && event.message.role === "toolResult") {
        onEvent({...event,message:{...event.message}});
      } else if (event.type === "turn_end") {
        onEvent({...event,toolResults:event.toolResults.map(message=>({...message}))});
      } else onEvent(event);
    }
  });

  // ----- Execute the turn -----
  let finalAssistant: AssistantMessage | undefined;
  let errorMessage: string | undefined;
  let committedRevision: TranscriptRevision | undefined;
  const turnMessageStartIndex = agent.state.messages.length;
  const abortContainingWorkflow = () => agent.abort();
  config.signal?.addEventListener("abort", abortContainingWorkflow, { once: true });

  try {
    config.signal?.throwIfAborted();
    const evidence=(type:string,payload:Record<string,unknown>)=>({episodeId:episodeHandle.episode.id,workId:episodeHandle.episode.workId,type,payload});
    await withExecutionEvidence(Object.assign(
      (type:string,payload:Record<string,unknown>)=>cached!.harnessRuntime.episodes.append(evidence(type,payload)),
      {
        batch:(entries:readonly EvidenceEntry[])=>cached!.harnessRuntime.episodes.appendBatch(entries.map(([type,payload])=>evidence(type,payload))),
        writeAsync:(type:string,payload:Record<string,unknown>)=>cached!.harnessRuntime.episodes.appendAsync(evidence(type,payload)),
        batchAsync:(entries:readonly EvidenceEntry[])=>cached!.harnessRuntime.episodes.appendBatchAsync(entries.map(([type,payload])=>evidence(type,payload))),
      },
    ), () => runWithAgentTrajectory({
      conversationId: opaqueConversationId(sessionId),
      runId: requestId,
      agentRole: "main",
    }, async () => {
      if (config.resumeAction) {
        await agent.continue();
      } else if (promptImages.length > 0) {
        await agent.prompt(promptMessage, promptImages);
      } else {
        await agent.prompt(promptMessage);
      }
    }));

    // Pi can coalesce a tool failure into an aborted assistant turn. Keep the
    // host's stronger persistence result rather than reporting generic abort.
    if(cached.actionPersistenceError)throw cached.actionPersistenceError;
    config.signal?.throwIfAborted();
    finalAssistant = lastAssistantMessage(agent.state.messages);
    const messages=agent.state.messages;
    let sanitized:AgentMessage[]|undefined;
    for(let i=0;i<messages.length;i++){
      const original=messages[i]!;
      const next=sanitizeSkillTurnMessage(original,skillTurnActive&&i>=turnMessageStartIndex);
      if(next!==original){sanitized??=messages.slice();sanitized[i]=next;}
    }
    if(sanitized)agent.state.messages=sanitized;
    const turnAborted = finalAssistant?.stopReason === "aborted";
    const completion = currentTurnCompletion(cached);
    const turnMessages = agent.state.messages.slice(turnMessageStartIndex);
    errorMessage = assistantErrorMessage(finalAssistant)
      ?? (turnAborted ? "Agent turn aborted." : undefined)
      ?? (!cached.pendingWorkTransition && cached.completedPlayScene === undefined && !completion
        ? "Agent ended without an explicit completion result." : undefined)
      ?? (!turnHasObservableOutcome(turnMessages) ? "Agent returned no text or tool result." : undefined);
    if (errorMessage) {
      const failedError=errorMessage;
      await bestEffortTurnCleanup("Cannot persist turn failure",()=>persistFailure(failedError));
      await bestEffortTurnCleanup("Cannot finalize failed episode",()=>finishEpisode(turnAborted?"cancelled":"failed"));
      cached.currentEpisode=null;
      await bestEffortTurnCleanup("Cannot evict failed Agent",()=>removeCachedAgentAsync(cacheKey));
    } else {
      const committed = await appendAgentTranscriptEvent(projectRoot, sessionId, (seq) => ({
        type: "request_committed",
        version: 1,
        sessionId,
        requestId,
        seq,
        timestamp: Date.now(),
      }));
      // From here on the transcript owns the outcome. An unavailable audit
      // finalizer or derived revision cannot manufacture a second terminal event.
      transcriptTerminal="committed";
      cached.lastCommittedSeq = committed.seq;
      try{
        committedRevision = await readTranscriptRevision(projectRoot, sessionId);
        cached.transcriptFingerprint = committedRevision.fingerprint;
      }catch(error){
        cached.recoveryIndex=undefined;
        cached.recoveryIndexDisabled=true;
        process.emitWarning("Cannot read committed transcript revision: "+String(error));
      }
      try{await finishEpisode(completion?.status==="blocked"?"failed":"completed");}
      catch(error){
        auditWarning={code:"EPISODE_FINALIZATION_UNCONFIRMED",episodeId:episodeHandle.episode.id};
        process.emitWarning("Committed turn has unconfirmed audit finalization: "+String(error));
      }
    }
  } catch (error) {
    const failure=cached.actionPersistenceError??error;
    await bestEffortTurnCleanup("Cannot persist turn failure",()=>persistFailure(failure instanceof Error?failure.message:String(failure)));
    if(transcriptTerminal!=="committed")
      await bestEffortTurnCleanup("Cannot finalize failed episode",()=>finishEpisode(isAbortLike(failure)?"cancelled":"failed"));
    cached.currentEpisode=null;
    await bestEffortTurnCleanup("Cannot evict failed Agent",()=>removeCachedAgentAsync(cacheKey));
    throw failure;
  } finally {
    config.signal?.removeEventListener("abort", abortContainingWorkflow);
    cached.currentEpisode = null;
    unsubscribe();
  }

  // ----- Extract result -----
  const allMessages = agent.state.messages;
  finalAssistant ??= lastAssistantMessage(allMessages);
  const completion = cached.completedPlayScene !== undefined
    ? { status: "delivered" as const, message: cached.completedPlayScene }
    : currentTurnCompletion(cached);
  errorMessage ??= assistantErrorMessage(finalAssistant);
  const responseText = errorMessage ? "" : cached.completedPlayScene ?? completion?.message ?? (finalAssistant ? extractTextFromAssistant(finalAssistant) : "");

  // Only release committed history after all message events and the commit
  // receipt have been written. The original transcript is never truncated.
  if (!errorMessage) {
    const historyMessages=allMessages.slice(1);
    const candidate=!config.resumeAction && committedRevision ? historyWindow.captureCommittedTask(historyMessages) : undefined;
    agent.state.messages = [allMessages[0]!,...historyWindow.releaseCommittedHistory(historyMessages)];
    const checkpoint=historyWindow.checkpoint();
    // Certify the candidate against the authoritative committed log before
    // publishing it. Keep the current response window unchanged; next request
    // or restart can adopt the already-persisted summary without inference.
    if(candidate && committedRevision){
      try {
        const certified=await advanceConversationIndex({root:projectRoot,sessionId,sessionKind,identity:cached.recoveryIdentity,
          model,canReadArchives:cached.canReadArchives,revision:committedRevision,checkpoint:candidate},cached.recoveryIndex,currentRevision);
        if(certified?.seq===cached.lastCommittedSeq && committedRevision.lastCommittedSeq===cached.lastCommittedSeq
          && await historyWindow.persistCommittedTask(candidate)){
          cached.recoveryIndex=certified;
          cached.recoveryIndexDisabled=false;
        }else historyWindow.discardCommittedTask();
      } catch(error) {
        historyWindow.discardCommittedTask();
        process.emitWarning('Cannot persist committed task summary: '+String(error));
      }
    }
    if (checkpoint && committedRevision && !cached.recoveryIndexDisabled && cached.recoveryIndex?.fingerprint!==committedRevision.fingerprint) {
      try {
        cached.recoveryIndex = await advanceConversationIndex({root:projectRoot,sessionId,sessionKind,identity:cached.recoveryIdentity,
          model,canReadArchives:cached.canReadArchives,revision:committedRevision,checkpoint},cached.recoveryIndex,currentRevision);
        // Legacy layouts may require canonical full recovery. Do not rescan
        // their complete prefix on every successful turn.
        cached.recoveryIndexDisabled = !cached.recoveryIndex;
      } catch (error) {
        // The request is already committed. An optional derived index must
        // not turn a successful request into a failed one.
        cached.recoveryIndex=undefined;
        cached.recoveryIndexDisabled=true;
        process.emitWarning("Cannot advance transcript recovery index: "+String(error));
      }
    }
  }
  const resultMessages = config.historyScope !== "window" && (compactedHistoryCount > 0 || cached.fullHistoryFromDisk)
    ? [...await restoreAgentMessagesFromTranscript(projectRoot, sessionId, sessionKind),
        ...(errorMessage ? allMessages.slice(requestMessageStart) : [])]
    : (config.historyScope === "window" ? agent.state.messages : allMessages).slice(1);
  return {
    responseText,
    messages: resultMessages,
    ...(config.historyScope === "window" && historyWindow.compactedCount() > 0 ? {compactedHistoryCount:historyWindow.compactedCount()} : {}),
    profileId: cached.profileId,
    workId: cached.workId,
    ...(completion ? { completion } : {}),
    ...(cached.pendingWorkTransition ? { workTransition: cached.pendingWorkTransition } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(auditWarning ? { auditWarning } : {}),
  };
}
