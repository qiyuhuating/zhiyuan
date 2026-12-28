import { isConfirmedProductionAction } from "../shared/confirmed-production.js";
import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import { settledChatStatus } from "./chat-request-store.js";
import { isUnconfirmedActionFailure, type ChatAttachmentPayload, type StudioCompletionStatus } from "../shared/session-request.js";
import { broadcast } from "./studio-event-bus.js";
import { isTextChatModelId, normalizeServiceConfig, serviceConfigKey } from "./service-read.js";
import { PipelineRunner, ServiceApiKeyNotFoundError, SessionAlreadyBoundError, createAndPersistBookSession, createBuiltInWorkProfileRegistry, createLLMClient, listModelsForService, loadBookSession, loadSecrets, resolveServiceModel, resolveSessionHarnessBinding, type ResolvedModel } from "@actalk/inkos-core";
import { recoverSessionAfterAgentFailure, workSessionResponseMetadata } from "./work-session.js";
import { normalizeApiBookId, normalizeStudioActionPayload, normalizeStudioActionSource, normalizeStudioPlayMode, normalizeStudioRequestedIntent, normalizeStudioSessionKind, normalizeStudioSkillIdList } from "./studio-request-normalization.js";
import { formatAgentFailure, nonTextModelMessage, type CollectedToolExec } from "./studio-action-results.js";
import { normalizeAgentAttachments } from "./studio-uploads.js";
import { loadWorkIfExists } from "./studio-book-runtime.js";
import { resolveConfiguredServiceBaseUrl, resolveConfiguredServiceEntry } from "./studio-service-config.js";
import { pick } from "./studio-language.js";
import { filterTextChatModels } from "./studio-service-probe.js";
import type { Hono } from "hono";
import type { StateManager } from "@actalk/inkos-core";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";
import type { StudioSessionRuntime } from "./studio-session-runtime.js";
import { executeStudioConfirmedRequest } from "./studio-agent-confirmed-execution.js";
import { executeStudioChatRequest } from "./studio-agent-chat-execution.js";

export function registerAgentRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext,sessionRuntime:StudioSessionRuntime) {
  const {loadCurrentProjectConfig,currentProjectLanguage,buildPipelineConfig}=pipeline;
  const {activeConfirmedTasks,chatRequests,chatRequestStore,reservedProductionSessions,deletedSessionIds,appendSessionMessagesUnlessDeleted,persistConfirmedTask,loadReconciledTaskSnapshot,findActiveRunningTask}=sessionRuntime;

  app.use("/api/v1/agent", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const body = await c.req.json().catch(() => ({}));
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const confirmed = isConfirmedProductionAction(
      normalizeStudioActionSource(body.actionSource),
      normalizeStudioRequestedIntent(body.requestedIntent),
    );
    if (!sessionId || confirmed) return next();
    const previous = chatRequests.get(sessionId);
    if (previous?.snapshot.status === "running") return c.json({
      error: { code: "CHAT_REQUEST_ALREADY_RUNNING", message: "当前会话仍在运行，请等待完成或先停止。" },
      chatRequest: previous.snapshot,
    }, 409);
    const clientRequestId=typeof body.clientRequestId==="string"?body.clientRequestId.trim().slice(0,128):"";
    const request: NonNullable<ReturnType<typeof chatRequests.get>> = {
      snapshot: {
        sessionId,
        requestId: clientRequestId || randomUUID(),
        startedAt: Date.now(),
        status: "running" as "running" | "completed" | "failed" | "cancelled",
      },
      controller: new AbortController(),
    };
    // Reserve synchronously before loading the durable replay window.
    chatRequests.set(sessionId, request);
    const restorePrevious=()=>{
      if(chatRequests.get(sessionId)!==request)return;
      if(previous)chatRequests.set(sessionId,previous);else chatRequests.delete(sessionId);
    };
    try {
      const saved=previous?.snapshot??await chatRequestStore.load(sessionId);
      const recent=Array.isArray(saved?.recentRequestIds)?saved.recentRequestIds.filter((id):id is string=>
        typeof id==="string" && id.length>0 && id.length<=128):[];
      if(clientRequestId && (saved?.requestId===clientRequestId || recent.includes(clientRequestId))){
        restorePrevious();
        return c.json({
          error:{code:"CHAT_REQUEST_REPLAYED",message:"This request was already accepted. Reload the session instead of sending it again."},
          ...(saved?.requestId===clientRequestId?{chatRequest:saved}:{}),
        },409);
      }
      if (body.retryOfRequestId !== undefined) {
        const interrupted = !previous && saved?.status === 'running';
        if (!saved || typeof body.retryOfRequestId !== 'string' || saved.requestId !== body.retryOfRequestId
          || (saved.status !== 'failed' && !interrupted) || saved.retry?.text !== body.instruction
          || (saved.retry?.options?.executionMode ?? "chat") !== (body.executionMode ?? "chat")) {
          throw new ApiError(409, 'CHAT_RETRY_CONFLICT', 'The failed submission no longer matches this retry. Reload the saved request.');
        }
        if (saved.baselineWork === undefined) throw new ApiError(409, 'CHAT_RETRY_BASELINE_UNAVAILABLE', 'The original revision inventory is unavailable for this older request. Send a new instruction against the current version.');
        request.snapshot = { ...request.snapshot, baselineWork: saved.baselineWork };
      }
      if(saved)request.snapshot={...request.snapshot,recentRequestIds:[...new Set([...recent,saved.requestId])].slice(-32)};
      if(deletedSessionIds.has(sessionId))throw new ApiError(404,"SESSION_NOT_FOUND","This session is no longer available.");
      await chatRequestStore.save(request.snapshot);
    }catch(error){
      restorePrevious();
      throw error;
    }
    try {
      await next();
    } finally {
      const response = await c.res.clone().json().catch(() => null) as { error?: string | { code?: string; message?: string }; completionStatus?: StudioCompletionStatus } | null;
      const failure = response?.error;
      const error = failure ? {
        code: typeof failure === "object" ? failure.code ?? "CHAT_REQUEST_FAILED" : "CHAT_REQUEST_FAILED",
        message: typeof failure === "string" ? failure : failure.message ?? "The request failed.",
      } : c.res.status >= 400 ? { code: "CHAT_REQUEST_FAILED", message: `Request failed (HTTP ${c.res.status}).` } : undefined;
      const { toolExecutions: _completedTools, ...identity } = request.snapshot;
      request.snapshot = { ...identity,
        status:settledChatStatus(request.controller.signal.aborted,error),
        completedAt: Date.now(),
        error,
        completionStatus: response?.completionStatus,
      };
      if (request.snapshot.status!=="failed" || isUnconfirmedActionFailure(error?.code))
        request.snapshot={...request.snapshot,retry:undefined};
      if (!deletedSessionIds.has(sessionId)) {
        try{await chatRequestStore.save(request.snapshot);}
        catch(error){
          // A secondary snapshot write must not change the handler's outcome.
          process.emitWarning("Cannot save terminal Studio request snapshot: "+String(error));
        }
        broadcast("request:snapshot", request.snapshot);
      }
    }
  });

  app.post("/api/v1/agent", async (c) => {
    const {
      instruction,
      activeBookId,
      sessionId: reqSessionId,
      clientRequestId: reqClientRequestId,
      sessionKind: reqSessionKind,
      profileId: reqProfileId,
      workId: reqWorkId,
      actionSource: reqActionSource,
      executionMode: reqExecutionMode,
      requestedIntent: reqRequestedIntent,
      actionPayload: reqActionPayload,
      requestedSkills: reqRequestedSkills,
      disabledSkills: reqDisabledSkills,
      attachments: reqAttachments,
      playMode: reqPlayMode,
      model: reqModel,
      service: reqService,
    } = await c.req.json<{
      instruction: string;
      activeBookId?: string;
      sessionId?: string;
      clientRequestId?: unknown;
      sessionKind?: string;
      profileId?: string;
      workId?: string | null;
      actionSource?: string;
      executionMode?: unknown;
      requestedIntent?: string;
      actionPayload?: unknown;
      requestedSkills?: unknown;
      disabledSkills?: unknown;
      attachments?: unknown;
      playMode?: string;
      model?: string;
      service?: string;
    }>();
    const sessionId = reqSessionId;
    if (!instruction?.trim()) {
      return c.json({ error: "No instruction provided" }, 400);
    }
    if (!sessionId?.trim()) {
      throw new ApiError(400, "SESSION_ID_REQUIRED", "sessionId is required");
    }
    const sourceRequestId = typeof reqClientRequestId === "string" && reqClientRequestId.trim()
      ? reqClientRequestId.trim().slice(0, 128)
      : undefined;
    const language = await currentProjectLanguage();
    if (reqModel && !isTextChatModelId(reqModel)) {
      const message = nonTextModelMessage(reqModel, language);
      return c.json({ error: message, response: message }, 400);
    }

    const actionSource = normalizeStudioActionSource(reqActionSource);
    const requestedIntent = normalizeStudioRequestedIntent(reqRequestedIntent);
    const actionPayload = normalizeStudioActionPayload(reqActionPayload);
    if (reqExecutionMode !== undefined && reqExecutionMode !== "chat" && reqExecutionMode !== "plan") {
      throw new ApiError(400, "INVALID_EXECUTION_MODE", "Execution mode must be chat or plan.");
    }
    const executionMode = reqExecutionMode === "plan" ? "plan" : "chat";
    if (executionMode === "plan" && isConfirmedProductionAction(actionSource, requestedIntent)) {
      throw new ApiError(400, "PLAN_MODE_READ_ONLY", "Plan mode cannot execute a confirmed action.");
    }
    const requestedSkills = normalizeStudioSkillIdList(reqRequestedSkills, "requestedSkills");
    const disabledSkills = normalizeStudioSkillIdList(reqDisabledSkills, "disabledSkills");
    const attachments = await normalizeAgentAttachments(root, sessionId, reqAttachments);
    const playMode = normalizeStudioPlayMode(reqPlayMode);

    broadcast("agent:start", { instruction, activeBookId, sessionId, actionSource, requestedIntent, requestedSkills, attachments: attachments.length });
    const collectedToolExecs: CollectedToolExec[] = [];
    const chatRequest = requestedIntent && isConfirmedProductionAction(actionSource, requestedIntent)
      ? undefined : chatRequests.get(sessionId);
    if (chatRequest?.snapshot.status === "running") {
      chatRequest.snapshot = { ...chatRequest.snapshot, toolExecutions: collectedToolExecs };
    }

    try {
      // Load config + create LLM client (pipeline created after model resolution)
      const config = await loadCurrentProjectConfig({ requireApiKey: false });
      const client = createLLMClient(config.llm);

      const loadedBookSession = await loadBookSession(root, sessionId);
      if (!loadedBookSession) {
        throw new ApiError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
      }
      let bookSession = loadedBookSession;
      const publishExecutionTarget = (session: typeof bookSession) => {
        const previousWorkId = bookSession.workId ?? bookSession.bookId;
        bookSession = session;
        broadcast("session:target", { ...workSessionResponseMetadata(session), previousWorkId });
      };
      const requestedActiveBookId = normalizeApiBookId(activeBookId, "activeBookId");
      const persistedBookId = normalizeApiBookId(bookSession.bookId, "session.bookId");
      if (
        requestedActiveBookId
        && persistedBookId
        && persistedBookId !== requestedActiveBookId
      ) {
        return c.json({ error: { code: "SESSION_BOOK_MISMATCH", message: `Session ${bookSession.sessionId} is bound to ${persistedBookId}, not ${requestedActiveBookId}` },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const agentBookId = requestedActiveBookId ?? persistedBookId;
      const sessionKind = normalizeStudioSessionKind(
        reqSessionKind,
        bookSession.sessionKind ?? (agentBookId ? "book" : "chat"),
      );
      const surfaceBinding = resolveSessionHarnessBinding({
        sessionKind,
        bookId: agentBookId,
        sessionId: bookSession.sessionId,
      });
      const requestedWorkId = reqWorkId === null
        ? null
        : typeof reqWorkId === "string" && reqWorkId.trim()
          ? normalizeApiBookId(reqWorkId, "workId")
          : undefined;
      const persistedWorkId = bookSession.workId ?? bookSession.bookId;
      if (persistedWorkId && ((requestedWorkId !== undefined && requestedWorkId !== persistedWorkId)
        || (requestedActiveBookId && requestedActiveBookId !== persistedWorkId))) {
        return c.json({ error: { code: "SESSION_TARGET_CONFLICT", message: "This session has a different saved execution target." },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const candidateWorkId = reqWorkId === null
        ? null
        : requestedWorkId ?? bookSession.workId ?? surfaceBinding.workId;
      const boundWork = candidateWorkId
        ? await loadWorkIfExists(root, candidateWorkId)
        : null;
      if (candidateWorkId && !boundWork && sessionKind !== "play") {
        throw new ApiError(404, "WORK_NOT_FOUND", `Work not found: ${candidateWorkId}`);
      }
      const requestedProfileId = typeof reqProfileId === "string" && reqProfileId.trim()
        ? reqProfileId.trim()
        : undefined;
      if (boundWork && requestedProfileId && boundWork.profileId !== requestedProfileId) {
        return c.json({ error: { code: "WORK_PROFILE_MISMATCH", message: `Work ${boundWork.id} uses ${boundWork.profileId}, not ${requestedProfileId}` },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const profileId = boundWork?.profileId ?? requestedProfileId ?? bookSession.profileId ?? surfaceBinding.profileId;
      const workId = boundWork?.id ?? candidateWorkId;
      if (chatRequest) {
        // Keep the actual submission, including attachments and selected Skills;
        // reconstructing it from displayed prose loses these execution inputs.
        const retryAttachments: ChatAttachmentPayload[] = attachments.map((attachment, index) => ({
          id: attachment.id, filename: attachment.filename, mediaType: attachment.mimeType,
          size: attachment.size, dataUrl: (reqAttachments as Array<{ dataUrl: string }>)[index]!.dataUrl,
        }));
        chatRequest.snapshot = { ...chatRequest.snapshot,
          baselineWork: chatRequest.snapshot.baselineWork === undefined ? boundWork : chatRequest.snapshot.baselineWork,
          retry: { text: instruction, options: {
          retryOfRequestId: chatRequest.snapshot.requestId,
          activeBookId: agentBookId ?? undefined, sessionKind, profileId, workId,
          actionSource, executionMode, requestedIntent, actionPayload, requestedSkills, disabledSkills,
          attachments: retryAttachments, playMode,
        } } };
        await chatRequestStore.save(chatRequest.snapshot);
      }
      const modelOverride = typeof reqModel === "string" && reqModel.trim()
        ? reqModel.trim()
        : bookSession.modelOverride;
      const serviceOverride = typeof reqService === "string" && reqService.trim() ? reqService.trim() : bookSession.serviceOverride;
      createBuiltInWorkProfileRegistry(root).require(profileId);
      if (
        bookSession.sessionKind !== sessionKind
        || (playMode && bookSession.playMode !== playMode)
        || bookSession.profileId !== profileId
        || bookSession.workId !== workId
        || bookSession.modelOverride !== modelOverride
        || bookSession.serviceOverride !== serviceOverride
      ) {
        const updatedSession = await createAndPersistBookSession(
          root,
          bookSession.bookId,
          bookSession.sessionId,
          sessionKind,
          { ...(playMode ? { playMode } : {}), profileId, workId, ...(modelOverride ? { modelOverride } : {}), ...(serviceOverride ? { serviceOverride } : {}) },
        );
        bookSession = updatedSession;
      }
      let activeBookConfig: { readonly language?: string } | null = null;
      if (boundWork && boundWork.profileId !== "longform-novel") {
        activeBookConfig = { language: boundWork.language };
      } else if (agentBookId && sessionKind !== "interactive-film-authoring") {
        try {
          activeBookConfig = await state.loadBookConfig(agentBookId);
        } catch {
          if (boundWork) activeBookConfig = { language: boundWork.language };
          else throw new ApiError(404, "BOOK_NOT_FOUND", `Book not found: ${agentBookId}`);
        }
      }
      const configLanguage = config.language === "en" ? "en" : "zh";
      const bookLanguage = activeBookConfig?.language === "en" ? "en" : activeBookConfig?.language === "zh" ? "zh" : undefined;
      const requestedLanguage = actionPayload?.shortRun?.language ?? actionPayload?.createBook?.language;
      const surfaceLanguage = agentBookId
        ? (bookLanguage ?? configLanguage)
        : (requestedLanguage ?? configLanguage);
      const streamSessionId = loadedBookSession.sessionId;
      const titleBeforeRun = bookSession.title;
      let sessionTitleBroadcasted = false;
      const publishTitleFromSnapshot=()=>{
        if(!deletedSessionIds.has(bookSession.sessionId)&&!sessionTitleBroadcasted&&titleBeforeRun===null&&bookSession.title){
          broadcast("session:title",{sessionId:bookSession.sessionId,title:bookSession.title});
          sessionTitleBroadcasted=true;
        }
      };
      const refreshBookSessionFromTranscript=async():Promise<void>=>{
        if(deletedSessionIds.has(bookSession.sessionId))return;
        bookSession=await loadBookSession(root,bookSession.sessionId)??bookSession;
        publishTitleFromSnapshot();
      };

      // Resolve model — multi-service resolution
      let resolvedModel: ResolvedModel["model"] | undefined;
      let resolvedApiKey: string | undefined;

      if (reqService && reqModel) {
        // 1. Frontend explicitly selected a service+model — fail loudly if no key
        try {
          const configuredEntry = await resolveConfiguredServiceEntry(root, reqService);
          const resolved = await resolveServiceModel(
            reqService,
            reqModel,
            root,
            await resolveConfiguredServiceBaseUrl(root, reqService),
            configuredEntry?.apiFormat,
          );
          resolvedModel = resolved.model;
          resolvedApiKey = resolved.apiKey;
        } catch (e: unknown) {
          if (e instanceof ServiceApiKeyNotFoundError) {
            return c.json({
              error: pick(language, `请先为 ${reqService} 配置 API Key`, `Configure an API Key for ${reqService} first`),
              response: pick(
                language,
                `请先在模型配置中为 ${reqService} 填写 API Key，然后再试。`,
                `Fill in an API Key for ${reqService} in the model settings, then try again.`,
              ),
            }, 400);
          }
          throw e;
        }
      }

      if (!resolvedModel) {
        // 2. Try defaultModel from new config format
        const rawConfig = config.llm as unknown as Record<string, unknown>;
        const defaultModel = rawConfig.defaultModel as string | undefined;
        const servicesArr = normalizeServiceConfig(rawConfig.services);
        const firstService = servicesArr[0];
        if (firstService?.service && defaultModel && isTextChatModelId(defaultModel)) {
          try {
            const resolved = await resolveServiceModel(
              serviceConfigKey(firstService),
              defaultModel,
              root,
              firstService.baseUrl,
              firstService.apiFormat,
            );
            resolvedModel = resolved.model;
            resolvedApiKey = resolved.apiKey;
          } catch { /* fall through */ }
        }
      }

      if (!resolvedModel) {
        // 3. Try first connected service from secrets
        const secrets = await loadSecrets(root);
        for (const [svcName, svcData] of Object.entries(secrets.services)) {
          if (svcData?.apiKey) {
            try {
              const models = await listModelsForService(svcName, svcData.apiKey);
              const textModels = filterTextChatModels(models);
              if (textModels.length > 0) {
                const configuredEntry = await resolveConfiguredServiceEntry(root, svcName);
                const resolved = await resolveServiceModel(
                  svcName,
                  textModels[0].id,
                  root,
                  await resolveConfiguredServiceBaseUrl(root, svcName),
                  configuredEntry?.apiFormat,
                );
                resolvedModel = resolved.model;
                resolvedApiKey = resolved.apiKey;
                break;
              }
            } catch { /* try next */ }
          }
        }
      }

      if (!resolvedModel) {
        // 4. Use the already resolved effective project client.
        resolvedModel = client._piModel
          ? client._piModel
          : { provider: config.llm.provider ?? "anthropic", modelId: config.llm.model } as any;
        resolvedApiKey = client._apiKey;
      }

      const model = resolvedModel!;
      const agentApiKey = resolvedApiKey;
      const configuredEntry = reqService ? await resolveConfiguredServiceEntry(root, reqService) : undefined;

      // Create pipeline with the frontend-selected model for capability workers.
      // Don't spread config.llm — its baseUrl/provider belong to the old service.
      // Let createLLMClient resolve baseUrl from the service preset.
      const pipelineClient = (reqService && reqModel && resolvedModel)
        ? createLLMClient({
            ...config.llm,
            service: configuredEntry?.service ?? reqService,
            model: reqModel,
            apiKey: resolvedApiKey ?? "",
            ...(configuredEntry?.apiFormat ? { apiFormat: configuredEntry.apiFormat } : {}),
            ...(configuredEntry?.stream !== undefined ? { stream: configuredEntry.stream } : {}),
            baseUrl: configuredEntry?.baseUrl ?? "",
          } as any)
        : client;
      // Only a structured action request can start a production task. Free text
      // always stays in the Pi agent loop; the host never infers intent from prose.
      const confirmedIntent = requestedIntent && isConfirmedProductionAction(actionSource, requestedIntent)
        ? requestedIntent
        : undefined;
      // 任务的 execution id 在构建 pipeline 之前生成并传入 executionIdForSSE：
      // 该 pipeline 广播的进度事件（log / llm:progress / context:compression）
      // 由此带上任务 id。同会话并行聊天轮的 pipeline 是另一次请求单独构建的、
      // 不带这个 id，前端才能把任务日志与聊天轮工具日志分开归属。
      const confirmedTaskId = confirmedIntent ? `direct-${confirmedIntent}-${randomUUID()}` : undefined;

      const pipeline = new PipelineRunner(await buildPipelineConfig({
        client: pipelineClient,
        model: reqModel ?? config.llm.model,
        currentConfig: config,
        sessionIdForSSE: bookSession.sessionId,
        bookIdForSettings: activeBookId ?? undefined,
        ...(confirmedTaskId ? { executionIdForSSE: confirmedTaskId } : {}),
      }));
      const session={get current(){return bookSession;},set current(value){bookSession=value;},publishExecutionTarget,publishTitleFromSnapshot,refreshBookSessionFromTranscript};
      const execution={root,state,instruction,agentBookId,streamSessionId,sessionKind,model,agentApiKey,pipelineClient,pipeline,surfaceLanguage,actionPayload,requestedSkills,disabledSkills,playMode,session,sessionRuntime};
      if(confirmedIntent&&confirmedTaskId)return await executeStudioConfirmedRequest(c,{...execution,confirmedIntent,confirmedTaskId,sourceRequestId,configuredEntry,reqService,config,reqModel});
      return await executeStudioChatRequest(c,{...execution,chatRequest,profileId,workId,actionSource,requestedIntent,executionMode,attachments,collectedToolExecs,language,activeBookId});
    } catch (e) {
      if (e instanceof ApiError) {
        throw e;
      }
      if (e instanceof SessionAlreadyBoundError) {
        const boundMessage = e instanceof Error ? e.message : String(e);
        throw new ApiError(409, "SESSION_ALREADY_BOUND", boundMessage);
      }
      const msg = e instanceof Error ? e.message : String(e);
      broadcast("agent:error", { instruction, activeBookId, sessionId, sessionKind: reqSessionKind, error: msg });

      const failure = formatAgentFailure(e, language, "host");
      let recoveredSession: Awaited<ReturnType<typeof loadBookSession>> = null;
      try {
        recoveredSession = await recoverSessionAfterAgentFailure(root, sessionId);
      } catch {
        // Keep the original failure authoritative when best-effort session
        // recovery cannot be completed.
      }
      return c.json(
        {
          error: { code: failure.code, message: failure.message },
          response: failure.message,
          ...(recoveredSession ? {
            session: {
              ...workSessionResponseMetadata(recoveredSession),
              ...(recoveredSession.bookId ? { activeBookId: recoveredSession.bookId } : {}),
            },
          } : {}),
          ...(collectedToolExecs.length > 0 ? { details: { toolExecutions: collectedToolExecs } } : {}),
        },
        failure.status,
      );
    }
  });
}
