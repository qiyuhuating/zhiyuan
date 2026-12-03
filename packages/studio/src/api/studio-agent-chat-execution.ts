import { broadcast } from "./studio-event-bus.js";
import { capabilityActionId, loadBookSession, runAgentSession, workDirectory } from "@actalk/inkos-core";
import { workSessionResponseMetadata } from "./work-session.js";
import { join } from "node:path";
import { loadStudioBookListSummary } from "./startup-read-routes.js";
import { summarizeToolResult } from "../shared/tool-result.js";
import { normalizeStudioProposalAction } from "./studio-request-normalization.js";
import { extractToolError, formatAgentFailure, hasSuccessfulToolExec, hasSuccessfulToolOwnedResponse, validateAgentActionExecution } from "./studio-action-results.js";
import { bookCreateStatus, completeBookExists, resolveCreatedBookIdFromArgs, resolveCreatedBookIdFromToolExecs } from "./studio-book-runtime.js";
import { pick } from "./studio-language.js";
import { buildRunningTaskContextBlock, resolveToolLabel } from "./studio-tool-labels.js";
import type { Context } from "hono";
import type { ChatStudioExecution } from "./studio-agent-execution-context.js";

export async function executeStudioChatRequest(c:Context,input:ChatStudioExecution){
  const {root,state,instruction,agentBookId,streamSessionId,sessionKind,model,agentApiKey,pipelineClient,pipeline,surfaceLanguage,actionPayload,requestedSkills,disabledSkills,playMode,session,sessionRuntime,chatRequest,profileId,workId,actionSource,requestedIntent,executionMode,attachments,collectedToolExecs,language,activeBookId}=input;
  const {findActiveRunningTask}=sessionRuntime;
  const executionsById = new Map(collectedToolExecs.map(execution => [execution.id, execution]));
  const {publishExecutionTarget,publishTitleFromSnapshot}=session;


      // The surface agent should speak the user's language, not just the project default.
      // Pre-commitment surfaces (chat / play / short / book-create, no book yet) infer it
      // from the instruction; committed book/edit sessions keep the configured language.
      // Without this, an English request on a zh-default project gets Chinese replies — and
      // a Chinese play world, because play_start then infers from the rewritten premise.
      // Run pi-agent session
      // 后台生产任务与聊天并行时，把任务状态注入 agent 的系统提示词，
      // 让模型知道任务仍在运行、能回答进度、且不会重复发起同类任务；
      // 同时传 suppressProductionTools 在 host 层剔除会修改书籍/产物的
      // 生产工具（提示词只是软约束）。
      const backgroundTask = await findActiveRunningTask(session.current.sessionId);
      const result = await runAgentSession(
        {
          historyScope: "window",
          signal: chatRequest?.controller.signal,
          baselineWork: chatRequest?.snapshot.baselineWork,
          onWorkTransition: publishExecutionTarget,
          model,
          apiKey: agentApiKey,
          stream: pipelineClient.stream,
          proxyUrl: pipelineClient.proxyUrl,
          pipeline,
          ...(backgroundTask
            ? {
                backgroundTaskContext: buildRunningTaskContextBlock(backgroundTask, surfaceLanguage),
                suppressProductionTools: true,
              }
            : {}),
          projectRoot: root,
          bookId: agentBookId,
          sessionKind,
          profileId,
          workId,
          playMode,
          actionSource,
          requestedIntent,
          proposalAction: normalizeStudioProposalAction(session.current.proposalAction),
          executionMode,
          actionPayload,
          requestedSkills,
          disabledSkills,
          attachments,
          sessionId: session.current.sessionId,
          language: surfaceLanguage,
          onContextCompression: (event) => {
            broadcast("context:compression", {
              sessionId: streamSessionId,
              ...event,
            });
          },
          onEvent: (event) => {
            if (event.type === "message_update") {
              const ame = event.assistantMessageEvent;
              if (ame.type === "text_delta") {
                broadcast("draft:delta", { sessionId: streamSessionId, text: ame.delta });
              } else if (ame.type === "thinking_delta") {
                broadcast("thinking:delta", { sessionId: streamSessionId, text: (ame as any).delta });
              } else if (ame.type === "thinking_start") {
                broadcast("thinking:start", { sessionId: streamSessionId });
              } else if (ame.type === "thinking_end") {
                broadcast("thinking:end", { sessionId: streamSessionId });
              }
            }
            if (event.type === "tool_execution_start") {
              const toolName = capabilityActionId(event.toolName);
              const args = event.args as Record<string, unknown> | undefined;

              const execution = {
                id: event.toolCallId,
                tool: toolName,
                label: resolveToolLabel(toolName, undefined, language),
                status: "running",
                args,
                startedAt: Date.now(),
              } as const;
              collectedToolExecs.push(execution);
              if (!executionsById.has(execution.id)) executionsById.set(execution.id, execution);

              if (!agentBookId && toolName === "create_book") {
                const bookId = resolveCreatedBookIdFromArgs(args);
                if (bookId) {
                  const title = typeof args?.title === "string" && args.title.trim()
                    ? args.title.trim()
                    : bookId;
                  bookCreateStatus.set(bookId, { status: "creating" });
                  broadcast("book:creating", { bookId, title, sessionId: streamSessionId });
                }
              }

              broadcast("tool:start", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: toolName,
                args,
                stages: [],
              });
            }
            if (event.type === "tool_execution_end") {
              const exec = executionsById.get(event.toolCallId);
              if (exec) {
                exec.status = event.isError ? "error" : "completed";
                exec.completedAt = Date.now();
                exec.stages = exec.stages?.map(s => ({ ...s, status: "completed" as const }));
                if (event.isError) exec.error = extractToolError(event.result);
                else exec.result = summarizeToolResult(event.result);
                exec.details = (event.result as { details?: unknown } | undefined)?.details;
                if (
                  event.isError &&
                  !agentBookId &&
                  exec.tool === "create_book"
                ) {
                  const bookId = resolveCreatedBookIdFromArgs(exec.args);
                  if (bookId) {
                    const error = exec.error ?? "Book creation failed";
                    bookCreateStatus.set(bookId, { status: "error", error });
                    broadcast("book:error", { bookId, sessionId: streamSessionId, error });
                  }
                }
              }
              broadcast("tool:end", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: event.toolName,
                result: event.result,
                details: exec?.details,
                isError: event.isError,
              });
            }
          },
        },
        instruction,
      );

      // Read exactly one authoritative post-turn snapshot. The branches
      // below publish metadata but do not mutate the session transcript.
      session.current=await loadBookSession(root,session.current.sessionId)??session.current;

      if (result.responseText && result.completion?.status !== "blocked") {
        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
            session: workSessionResponseMetadata(session.current),
          }, 502);
        }
      }

      let broadcastedCreatedBookId: string | null = null;
      const finalizeCreatedBook = async (): Promise<string | null> => {
        const createdBookId = resolveCreatedBookIdFromToolExecs(collectedToolExecs);
        if (!createdBookId || session.current.workId !== createdBookId) return null;
        if (broadcastedCreatedBookId === createdBookId) return createdBookId;
        if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
          const error = "Book creation artifact is incomplete on disk.";
          bookCreateStatus.set(createdBookId, { status: "error", error });
          broadcast("book:error", { bookId: createdBookId, sessionId: session.current.sessionId, error });
          throw new Error(error);
        }

        const book = await loadStudioBookListSummary(state, createdBookId);
        bookCreateStatus.delete(createdBookId);
        broadcast("book:created", {
          bookId: createdBookId,
          sessionId: session.current.sessionId,
          ...(book ? { book } : {}),
        });
        broadcastedCreatedBookId = createdBookId;
        return createdBookId;
      };

      if (result.completion?.status === "blocked") {
        if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) await finalizeCreatedBook();
        publishTitleFromSnapshot();
        return c.json({
          error: { code: "AGENT_TASK_INCOMPLETE", message: result.completion.message },
          completionStatus: result.completion.status,
          response: result.completion.message,
          session: workSessionResponseMetadata(session.current),
          details: {toolExecutions:collectedToolExecs,...(result.auditWarning?{auditWarning:result.auditWarning}:{})},
        }, 422);
      }

      if (!result.responseText) {
        if (hasSuccessfulToolExec(collectedToolExecs, "propose_action")) {
          publishTitleFromSnapshot();
          broadcast("agent:complete", { instruction, activeBookId, sessionId: session.current.sessionId, sessionKind });
          return c.json({
            response: "",
            session: {
              ...workSessionResponseMetadata(session.current),
              ...(session.current.bookId ? { activeBookId: session.current.bookId } : {}),
            },
            details: { toolExecutions: collectedToolExecs },
          });
        }

        if (result.errorMessage) {
          if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
            await finalizeCreatedBook();
          }
          const failure = formatAgentFailure(result.errorMessage, language, "model");
          return c.json({
            error: { code: failure.code, message: failure.message },
            response: failure.message,
            session: workSessionResponseMetadata(session.current),
            details: { toolExecutions: collectedToolExecs },
          }, failure.status);
        }

        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
          }, 502);
        }

        publishTitleFromSnapshot();
        const createdBookId = await finalizeCreatedBook();
        if (requestedIntent || createdBookId || hasSuccessfulToolOwnedResponse(collectedToolExecs)) {
          const responseSessionKind = session.current.sessionKind ?? sessionKind;
          broadcast("agent:complete", { instruction, activeBookId, sessionId: session.current.sessionId, sessionKind: responseSessionKind });
          return c.json({
            response: "",
            session: {
              ...workSessionResponseMetadata(session.current),
              ...(createdBookId ?? session.current.bookId ? { activeBookId: createdBookId ?? session.current.bookId } : {}),
            },
            details: { toolExecutions: collectedToolExecs },
          });
        }

        const emptyMessage = pick(
          language,
          "模型未返回文本内容。请检查协议类型（chat/responses）、流式开关或上游服务兼容性。",
          "The model returned no text content. Check the protocol type (chat/responses), the streaming switch, or upstream service compatibility.",
        );
        if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
          await finalizeCreatedBook();
        }
        return c.json({
          error: { code: "AGENT_EMPTY_RESPONSE", message: emptyMessage },
          response: emptyMessage,
        }, 502);
      }
      publishTitleFromSnapshot();
      await finalizeCreatedBook();

      const responseSessionKind = session.current.sessionKind ?? sessionKind;
      broadcast("agent:complete", { instruction, activeBookId, sessionId: session.current.sessionId, sessionKind: responseSessionKind });

      return c.json({
        response: hasSuccessfulToolOwnedResponse(collectedToolExecs) ? "" : result.responseText,
        completionStatus: result.completion?.status,
        details: {toolExecutions:collectedToolExecs,...(result.auditWarning?{auditWarning:result.auditWarning}:{})},
        session: {
          ...workSessionResponseMetadata(session.current),
          ...(session.current.bookId ? { activeBookId: session.current.bookId } : {}),
        },
      });

}
