import { ApiError } from "./errors.js";
import { broadcast } from "./studio-event-bus.js";
import { capabilityActionId, confirmedRequestInstruction, readTranscriptEvents, runAgentSession, transitionSessionToWork, workDirectory } from "@actalk/inkos-core";
import { workSessionResponseMetadata } from "./work-session.js";
import { join } from "node:path";
import { loadStudioBookListSummary } from "./startup-read-routes.js";
import { summarizeToolResult } from "../shared/tool-result.js";
import { ConfirmedActionExecutionError, extractToolError, formatAgentActionFailure, hasDomainOwnedResult, manualToolAppendOptions, manualToolAssistantMessage, type CollectedToolExec } from "./studio-action-results.js";
import { bookCreateStatus, completeBookExists, deriveBookIdFromTitle, resolveCreatedBookIdFromToolExecs, resolveCreatedWorkIdFromToolExec } from "./studio-book-runtime.js";
import { pick } from "./studio-language.js";
import { executeConfirmedProductionAction } from "./studio-confirmed-action.js";
import { resolveToolLabel } from "./studio-tool-labels.js";
import type { Context } from "hono";
import type { ConfirmedStudioExecution } from "./studio-agent-execution-context.js";

export async function executeStudioConfirmedRequest(c:Context,input:ConfirmedStudioExecution){
  const {root,state,instruction,agentBookId,streamSessionId,sessionKind,model,agentApiKey,pipelineClient,pipeline,surfaceLanguage,actionPayload,requestedSkills,disabledSkills,playMode,session,sessionRuntime,confirmedIntent,confirmedTaskId,sourceRequestId,configuredEntry,reqService,config,reqModel}=input;
  const {reservedProductionSessions,activeConfirmedTasks,findActiveRunningTask,appendSessionMessagesUnlessDeleted,persistConfirmedTask}=sessionRuntime;
  const {publishExecutionTarget,refreshBookSessionFromTranscript}=session;

        const productionTaskBusyResponse = () => {
          const message = pick(
            surfaceLanguage,
            "当前会话已有一个生产任务在运行，请等它完成，或先用停止按钮结束它，再发起新任务。",
            "A production task is already running in this session. Wait for it to finish, or stop it first, then start a new task.",
          );
          return c.json({
            error: { code: "PRODUCTION_TASK_ALREADY_RUNNING", message },
            response: message,
          }, 409);
        };

        // task-store 每会话只有一个任务快照，不支持并发生产任务。
        // 名额必须在任何 await 之前同步预留：并发的第二个确认请求在这里 409，
        // 不会与第一个请求一起通过后面的快照检查（check-then-act 竞态）。
        // 预留键固定为此刻的 sessionId：后面 session.current 可能因建书迁移被重新
        // 赋值，finally 释放的必须是当初预留的那个键。
        const reservedSessionId = session.current.sessionId;
        if (reservedProductionSessions.has(reservedSessionId)) {
          return productionTaskBusyResponse();
        }
        reservedProductionSessions.set(reservedSessionId, confirmedTaskId);

        const taskId = confirmedTaskId;
        const taskController = new AbortController();
        activeConfirmedTasks.set(taskId, taskController);
        let pendingBookId: string | null = null;
        try {
          // 预留成功后再走快照检查：本进程的任务都会占预留名额，这里防的是
          // 旧进程遗留的运行中快照（loadReconciledTaskSnapshot 会把它对账成
          // 终态）等边界情况，保证不覆盖一个仍被认为在运行的任务。
          const runningTask = await findActiveRunningTask(session.current.sessionId);
          if (runningTask) {
            return productionTaskBusyResponse();
          }

          pendingBookId = confirmedIntent === "create_book" && actionPayload?.createBook?.title
            ? deriveBookIdFromTitle(actionPayload.createBook.title)
            : null;
          if (pendingBookId) {
            bookCreateStatus.set(pendingBookId, { status: "creating" });
            broadcast("book:creating", {
              bookId: pendingBookId,
              title: actionPayload?.createBook?.title ?? pendingBookId,
              sessionId: streamSessionId,
            });
          }

          // 任务开始前先把用户指令作为 user 消息写进 transcript：任务运行期间
          // 刷新页面时，用户气泡能从 transcript 恢复；并行聊天随后写入的消息
          // 也会按真实时间排在指令之后。完成/失败路径只追加助手工具消息
          //（instruction 传空字符串），指令不会写第二遍。
          const originalInstruction = confirmedRequestInstruction(
            await readTranscriptEvents(root, session.current.sessionId), confirmedIntent, instruction,
          );
          await appendSessionMessagesUnlessDeleted(root, session.current.sessionId, [{
            role: "user",
            content: instruction,
            timestamp: Date.now(),
          }], instruction, { sessionKind });

          const confirmedOutcome = await executeConfirmedProductionAction({
            pipeline,
            root,
            sessionId: session.current.sessionId,
            bookId: agentBookId,
            streamSessionId,
            instruction,
            requestedIntent: confirmedIntent,
            actionPayload,
            requestedSkills,
            disabledSkills,
            language: surfaceLanguage,
            taskId,
            sourceRequestId,
            signal: taskController.signal,
            onTaskChange: (taskExec) => persistConfirmedTask(
              session.current.sessionId,
              confirmedIntent,
              taskExec,
              sourceRequestId,
            ),
            ...(playMode ? { playMode } : {}),
          });
          const exec = confirmedOutcome.execution;

          let createdBookId: string | null = null;
          if (exec.status === "completed") {
            createdBookId = resolveCreatedBookIdFromToolExecs([exec]);
            if (createdBookId) {
              if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
                const message = pick(surfaceLanguage, "创作工具返回了建书结果，但磁盘上的书籍工件不完整。", "The creation tool returned a book result, but the on-disk book artifact is incomplete.");
                bookCreateStatus.set(createdBookId, { status: "error", error: message });
                broadcast("book:error", { bookId: createdBookId, sessionId: session.current.sessionId, error: message });
                throw new ApiError(500, "BOOK_CREATION_INCOMPLETE", message);
              }
              publishExecutionTarget(await transitionSessionToWork(root, session.current.sessionId, session.current.workId ?? session.current.bookId, createdBookId));
              const book = await loadStudioBookListSummary(state, createdBookId);
              bookCreateStatus.delete(createdBookId);
              broadcast("book:created", {
                bookId: createdBookId,
                sessionId: session.current.sessionId,
                ...(book ? { book } : {}),
              });
            }

            if (!createdBookId) {
              const createdWorkId = resolveCreatedWorkIdFromToolExec(exec);
              if (createdWorkId) publishExecutionTarget(await transitionSessionToWork(root, session.current.sessionId, session.current.workId ?? session.current.bookId, createdWorkId));
            }
          }

          const continuedToolExecs: CollectedToolExec[] = [];
          const executionsById = new Map<string, CollectedToolExec>();
          taskController.signal.throwIfAborted();
          exec.status = "running";
          exec.completedAt = undefined;
          exec.logs = [...(exec.logs ?? []), pick(surfaceLanguage, "继续完成确认请求中的剩余动作…", "Continuing the remaining confirmed request...")].slice(-80);
          await persistConfirmedTask(session.current.sessionId, confirmedIntent, exec, sourceRequestId);
          const continuation = await runAgentSession({
            historyScope: "window",
            onWorkTransition: publishExecutionTarget,
            signal: taskController.signal,
            model,
            apiKey: agentApiKey,
            stream: pipelineClient.stream,
            proxyUrl: pipelineClient.proxyUrl,
            pipeline,
            projectRoot: root,
            bookId: session.current.bookId,
            sessionKind: session.current.sessionKind,
            profileId: session.current.profileId ?? confirmedOutcome.binding.profileId,
            workId: session.current.workId,
            playMode: session.current.playMode,
            actionSource: "free-text",
            requestedSkills,
            disabledSkills,
            attachments: [],
            sessionId: session.current.sessionId,
            language: surfaceLanguage,
            resumeAction: {
              toolCallId: exec.id,
              capabilityId: confirmedOutcome.binding.capabilityId,
              actionId: confirmedOutcome.binding.actionId,
              parameters: exec.args ?? {},
              result: confirmedOutcome.actionResult,
            },
            onContextCompression: (event) => {
              broadcast("context:compression", { sessionId: streamSessionId, ...event });
            },
            onEvent: (event) => {
              if (event.type === "message_update") {
                const update = event.assistantMessageEvent;
                if (update.type === "text_delta") {
                  broadcast("draft:delta", { sessionId: streamSessionId, text: update.delta });
                } else if (update.type === "thinking_delta") {
                  broadcast("thinking:delta", { sessionId: streamSessionId, text: (update as { delta?: string }).delta ?? "" });
                } else if (update.type === "thinking_start") {
                  broadcast("thinking:start", { sessionId: streamSessionId });
                } else if (update.type === "thinking_end") {
                  broadcast("thinking:end", { sessionId: streamSessionId });
                }
              }
              if (event.type === "tool_execution_start") {
                const actionId = capabilityActionId(event.toolName);
                const toolExec: CollectedToolExec = {
                  id: event.toolCallId,
                  tool: actionId,
                  label: resolveToolLabel(actionId, undefined, surfaceLanguage),
                  status: "running",
                  args: event.args as Record<string, unknown> | undefined,
                  startedAt: Date.now(),
                };
                continuedToolExecs.push(toolExec);
                if (!executionsById.has(toolExec.id)) executionsById.set(toolExec.id, toolExec);
                exec.logs = [...(exec.logs ?? []), `${toolExec.label}…`].slice(-80);
                void persistConfirmedTask(session.current.sessionId, confirmedIntent, exec, sourceRequestId).catch(() => undefined);
                broadcast("tool:start", {
                  sessionId: streamSessionId,
                  id: event.toolCallId,
                  tool: event.toolName,
                  args: event.args,
                  stages: [],
                  background: true,
                  ...(sourceRequestId ? { sourceRequestId } : {}),
                });
              }
              if (event.type === "tool_execution_end") {
                const toolExec = executionsById.get(event.toolCallId);
                if (toolExec) {
                  toolExec.status = event.isError ? "error" : "completed";
                  toolExec.completedAt = Date.now();
                  if (event.isError) toolExec.error = extractToolError(event.result);
                  else toolExec.result = summarizeToolResult(event.result);
                  toolExec.details = (event.result as { details?: unknown } | undefined)?.details;
                  exec.logs = [...(exec.logs ?? []), `${toolExec.label}: ${toolExec.status}`].slice(-80);
                  void persistConfirmedTask(session.current.sessionId, confirmedIntent, exec, sourceRequestId).catch(() => undefined);
                }
                broadcast("tool:end", {
                  sessionId: streamSessionId,
                  id: event.toolCallId,
                  tool: event.toolName,
                  result: event.result,
                  details: toolExec?.details,
                  isError: event.isError,
                });
              }
            },
          }, originalInstruction === instruction ? instruction : `${originalInstruction}\n\nConfirmed action instruction:\n${instruction}`);
          exec.status = "completed";
          exec.completedAt = Date.now();
          if (continuation.errorMessage) {
            exec.logs = [
              ...(exec.logs ?? []),
              pick(surfaceLanguage, `后续对话不可用：${continuation.errorMessage}`, `Follow-up response unavailable: ${continuation.errorMessage}`),
            ].slice(-80);
            exec.details = {
              ...(exec.details && typeof exec.details === "object" ? exec.details as Record<string, unknown> : {}),
              continuationError: continuation.errorMessage,
            };
          }
          await persistConfirmedTask(session.current.sessionId, confirmedIntent, exec, sourceRequestId);
          const responseText = continuation.responseText
            || exec.result
            || pick(surfaceLanguage, "已完成。", "Done.");
          const responseForUser = continuation.responseText
            ? continuation.responseText
            : hasDomainOwnedResult(exec.details) ? "" : responseText;
          await refreshBookSessionFromTranscript();
          broadcast("agent:complete", { instruction, activeBookId: session.current.bookId, sessionId: session.current.sessionId, sessionKind: session.current.sessionKind });
          return c.json({
            response: responseForUser,
            details: { toolExecutions: [exec, ...continuedToolExecs] },
            session: {
              ...workSessionResponseMetadata(session.current),
              ...(session.current.bookId ? { activeBookId: session.current.bookId } : {}),
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = formatAgentActionFailure(error, surfaceLanguage);
          if (pendingBookId) {
            bookCreateStatus.set(pendingBookId, { status: "error", error: message });
            broadcast("book:error", { bookId: pendingBookId, sessionId: streamSessionId, error: message });
          }
          if (error instanceof ApiError) {
            broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: session.current.sessionId, sessionKind, error: message });
            return c.json({
              error: { code: error.code, message: error.message },
              response: error.message,
            }, error.status as 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503);
          }
          if (error instanceof ConfirmedActionExecutionError) {
            // 指令已在任务开始时写入 transcript，失败时同样只补助手工具消息。
            await appendSessionMessagesUnlessDeleted(root, session.current.sessionId, [
              manualToolAssistantMessage(
                message,
                error.exec,
                configuredEntry?.service ?? reqService ?? config.llm.provider,
                reqModel ?? config.llm.model,
              ),
            ], "", manualToolAppendOptions(sessionKind, error.exec)).catch(() => undefined);
            await refreshBookSessionFromTranscript().catch(() => undefined);
          }
          broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: session.current.sessionId, sessionKind, error: message });
          return c.json({
            error: { code: failure.code, message: failure.message },
            response: failure.message,
          }, failure.status);
        } finally {
          activeConfirmedTasks.delete(taskId);
          reservedProductionSessions.delete(reservedSessionId);
        }

}
