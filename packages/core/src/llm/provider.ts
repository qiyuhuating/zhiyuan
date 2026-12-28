import { agentTrajectoryHeaders, beginAgentModelCall, modelAdmissionPriority } from "./agent-trajectory.js";
import { admitModelCall } from "../pipeline/runtime-admission.js";
import { DEFAULT_PIPELINE_FIRST_STREAM_EVENT_TIMEOUT_MS, DEFAULT_PIPELINE_STREAM_IDLE_TIMEOUT_MS, createStreamActivityDeadline } from "./request-deadline.js";
import { assertWithinContextWindow, estimateLLMMessagesTokens } from "./context-budget.js";
import { type LLMClient, type LLMMessage, type LLMResponse, type OnStreamProgress } from "./provider-contracts.js";
import { clampTemperatureForModel, shouldUseNativeCustomTransport } from "./provider-client.js";
import { withTransientLLMRetry, wrapLLMError } from "./provider-errors.js";
import { chatCompletionViaPiAi, resolvePiModel } from "./provider-pi.js";
import { chatCompletionViaCustomOpenAICompatible } from "./provider-openai.js";

// === Simple Chat (used by all agents via BaseAgent.chat()) ===
export async function chatCompletion(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  options?: {
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly webSearch?: boolean;
    readonly onStreamProgress?: OnStreamProgress;
    readonly onTextDelta?: (text: string) => void;
    readonly signal?: AbortSignal;
    readonly firstEventTimeoutMs?: number;
    readonly streamIdleTimeoutMs?: number;
    // Diagnostics / connectivity checks want a fast pass-or-fail — set false to
    // skip the transient 502/503/429 retry+backoff (e.g. the doctor probe).
    readonly retry?: boolean;
  },
): Promise<LLMResponse> {
  const resolved = {
    temperature: clampTemperatureForModel(
      client.service,
      model,
      options?.temperature ?? client.defaults.temperature,
    ),
    maxTokens: options?.maxTokens ?? client.defaults.maxTokens,
    extra: client.defaults.extra,
  };
  const onStreamProgress = options?.onStreamProgress;
  const onTextDelta = options?.onTextDelta;
  const signal = options?.signal;
  const errorCtx = { baseUrl: client._piModel?.baseUrl ?? "(unknown)", model, service: client.service };
  const modelCall = beginAgentModelCall();

  try {
    return await admitModelCall(modelAdmissionPriority(),signal,()=>withTransientLLMRetry(
      async (attempt) => {
        signal?.throwIfAborted();
        const traceHeaders = agentTrajectoryHeaders(client._piModel?.baseUrl, modelCall, attempt, {
          effort: client.defaults.thinkingBudget > 0 ? "enabled" : "disabled",
          ...(client.defaults.thinkingBudget > 0
            ? { budgetTokens: client.defaults.thinkingBudget }
            : {}),
        });
        // Pipeline agents often perform long-form generation before yielding the
        // first token. Keep that path bounded, but do not apply the tighter
        // interactive-chat deadline to it.
        const deadline = client.stream
          ? createStreamActivityDeadline(
              signal,
              {
                firstEventTimeoutMs: DEFAULT_PIPELINE_FIRST_STREAM_EVENT_TIMEOUT_MS,
                idleTimeoutMs: DEFAULT_PIPELINE_STREAM_IDLE_TIMEOUT_MS,
              },
              {
                firstEventTimeoutMs: options?.firstEventTimeoutMs,
                idleTimeoutMs: options?.streamIdleTimeoutMs,
              },
            )
          : undefined;
        assertWithinContextWindow({
          piModel: resolvePiModel(client, model),
          model,
          estimatedInputTokens: estimateLLMMessagesTokens(messages),
          reservedOutputTokens: resolved.maxTokens,
        });
        try {
          if (shouldUseNativeCustomTransport(client)) {
            return await chatCompletionViaCustomOpenAICompatible(
              client,
              model,
              messages,
              resolved,
              onStreamProgress,
              onTextDelta,
              deadline?.signal ?? signal,
              traceHeaders,
              deadline?.activity,
            );
          }
          return await chatCompletionViaPiAi(
            client,
            model,
            messages,
            resolved,
            onStreamProgress,
            onTextDelta,
            deadline?.signal ?? signal,
            traceHeaders,
            deadline?.activity,
          );
        } catch (error) {
          throw deadline?.timeoutError() ?? error;
        } finally {
          deadline?.stop();
        }
      },
      // Retrying after UI text deltas have been emitted can duplicate visible
      // text; callers can also opt out (e.g. fast-fail diagnostics).
      { enabled: (options?.retry ?? true) && !onTextDelta, signal },
    ));
  } catch (error) {
    // 注意：中断的流（PartialResponseError）不再"打捞"半截内容当成功返回——
    // 那会产出写到一半就结束的章节/设定文件。重试由 withTransientLLMRetry
    // 负责（完整重新生成）；重试耗尽后如实抛错。
    throw wrapLLMError(error, errorCtx);
  }
}

export { assertWithinContextWindow, estimateTextTokens, estimatePiMessageTokens, estimatePiContextTokens, ContextWindowExceededError } from "./context-budget.js";
export { createStreamActivityDeadline, createRequestDeadline, LLMStreamInactivityError, LLMRequestTimeoutError, type StreamDeadlineOptions, type StreamActivityDeadline } from "./request-deadline.js";
export { type StreamProgress, type OnStreamProgress, type LLMResponse, type LLMMessage, type LLMClient } from "./provider-contracts.js";
export { guardAssistantMessageStream, createStreamMonitor } from "./provider-stream.js";
export { createLLMClient, __resetFixedTemperatureWarnings } from "./provider-client.js";
export { PartialResponseError, isTransientLLMHttpError, withTransientLLMRetry } from "./provider-errors.js";
