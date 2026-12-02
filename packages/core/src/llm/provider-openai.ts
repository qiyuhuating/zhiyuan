import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { createLeadingThinkTagStripper, stripLeadingThinkBlock } from "./think-tag-stripper.js";
import { type LLMClient, type LLMMessage, type LLMResponse, type OnStreamProgress } from "./provider-contracts.js";
import { chatCompletionViaCustomAnthropicCompatible } from "./provider-anthropic.js";
import { buildChatMessages, buildCustomHeaders, buildResponsesInput, defaultOpenAIChatExtra, foldSystemMessagesIntoFirstUser, hasSystemMessages, isSystemRoleUnsupportedErrorText, joinSystemPrompt, parseSseEvents, readErrorResponse, stripReservedKeys } from "./provider-http.js";
import { PartialResponseError, wrapLLMError } from "./provider-errors.js";
import { extractChatContent, extractChatDeltaContent, extractChatDeltaReasoningContent, extractChatReasoningContent, extractResponsesContent } from "./provider-content.js";
import { createStreamMonitor } from "./provider-stream.js";

export async function chatCompletionViaCustomOpenAICompatible(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: { readonly temperature: number; readonly maxTokens: number; readonly extra: Record<string, unknown> },
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal,
  traceHeaders: Record<string, string> = {},
  onStreamActivity?: () => void,
  allowSystemRoleFallback = true,
): Promise<LLMResponse> {
  if (client.provider === "anthropic") {
    return chatCompletionViaCustomAnthropicCompatible(
      client,
      model,
      messages,
      resolved,
      onStreamProgress,
      onTextDelta,
      signal,
      traceHeaders,
      onStreamActivity,
    );
  }
  const baseUrl = client._piModel?.baseUrl ?? "";
  const headers = buildCustomHeaders(client, traceHeaders);
  const errorCtx = { baseUrl, model, service: client.service };
  const extra = stripReservedKeys(resolved.extra);

  if (client.apiFormat === "responses") {
    const payload: Record<string, unknown> = {
      model,
      input: buildResponsesInput(messages),
      stream: client.stream,
      store: false,
      max_output_tokens: resolved.maxTokens,
      temperature: resolved.temperature,
      ...extra,
    };
    const instructions = joinSystemPrompt(messages);
    if (instructions) payload.instructions = instructions;

    const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    }, client.proxyUrl);
    if (!response.ok) {
      throw wrapLLMError(new Error(await readErrorResponse(response)), errorCtx);
    }

    if (!client.stream) {
      const json = await response.json() as any;
      const content = extractResponsesContent(json);
      if (!content) {
        throw wrapLLMError(new Error("LLM returned empty response"), errorCtx);
      }
      return {
        content,
        usage: {
          promptTokens: json?.usage?.input_tokens ?? 0,
          completionTokens: json?.usage?.output_tokens ?? 0,
          totalTokens: json?.usage?.total_tokens ?? 0,
        },
      };
    }

    const reader = response.body?.getReader();
    if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let sawResponseTerminal = false;
    let sawResponseIncomplete = false;
    const monitor = createStreamMonitor(onStreamProgress);

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        onStreamActivity?.();
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          if (!event.data) continue;
          const json = JSON.parse(event.data);
          if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
            content += json.delta;
            monitor.onChunk(json.delta);
            onTextDelta?.(json.delta);
          }
          if (json.type === "response.completed" || json.type === "response.incomplete") {
            sawResponseTerminal = true;
            if (json.type === "response.incomplete") sawResponseIncomplete = true;
            usage = {
              promptTokens: json.response?.usage?.input_tokens ?? 0,
              completionTokens: json.response?.usage?.output_tokens ?? 0,
              totalTokens: json.response?.usage?.total_tokens ?? 0,
            };
            if (!content) {
              content = extractResponsesContent(json.response);
            }
          }
        }
      }
    } finally {
      monitor.stop();
    }

    if (!content) {
      throw wrapLLMError(new Error("LLM returned empty response from stream"), errorCtx);
    }
    if (!sawResponseTerminal) {
      // Responses 协议的正常结束必须有 response.completed/incomplete 终止事件
      throw new PartialResponseError(content, new Error("stream closed without response.completed"));
    }
    if (sawResponseIncomplete) {
      throw new PartialResponseError(content, new Error("response ended before the final answer was complete"));
    }
    return { content, usage };
  }

  const payload: Record<string, unknown> = {
    model,
    messages: [
      ...messages
        .filter((message) => message.role === "system")
        .map((message) => ({ role: "system", content: message.content })),
      ...buildChatMessages(messages),
    ],
    stream: client.stream,
    temperature: resolved.temperature,
    max_tokens: resolved.maxTokens,
    ...defaultOpenAIChatExtra(client, model),
    ...extra,
  };
  if (client.stream) {
    payload.stream_options = { include_usage: true };
  }

  const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  }, client.proxyUrl);
  if (!response.ok) {
    const detail = await readErrorResponse(response);
    if (allowSystemRoleFallback && hasSystemMessages(messages) && isSystemRoleUnsupportedErrorText(detail)) {
      return chatCompletionViaCustomOpenAICompatible(
        client,
        model,
        foldSystemMessagesIntoFirstUser(messages),
        resolved,
        onStreamProgress,
        onTextDelta,
        signal,
        traceHeaders,
        onStreamActivity,
        false,
      );
    }
    throw wrapLLMError(new Error(detail), errorCtx);
  }

  if (!client.stream) {
    const json = await response.json() as any;
    // MiniMax M2.x 等模型可能把思考内容以 <think>...</think> 内联在 content 开头，
    // 剥掉起始处的完整 think 块，防止思考内容混进章节/对话正文（issue #329）。
    const content = stripLeadingThinkBlock(extractChatContent(json));
    const finishReason = json?.choices?.[0]?.finish_reason;
    if (finishReason === "length" || finishReason === "max_tokens") {
      throw new PartialResponseError(
        content || extractChatReasoningContent(json),
        new Error(`model reached the output limit (${finishReason})`),
        "output-limit",
      );
    }
    if (!content) {
      if (extractChatReasoningContent(json)) {
        throw wrapLLMError(new Error("LLM returned reasoning without a final answer"), errorCtx);
      }
      throw wrapLLMError(new Error("LLM returned empty response"), errorCtx);
    }
    return {
      content,
      usage: {
        promptTokens: json?.usage?.prompt_tokens ?? 0,
        completionTokens: json?.usage?.completion_tokens ?? 0,
        totalTokens: json?.usage?.total_tokens ?? 0,
      },
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoningContent = "";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  // OpenAI 协议的正常结束必须出现 [DONE] 哨兵或带 finish_reason 的 chunk。
  // 网关掐断长连接时流会"干净地"关闭但没有任何终止信号——那是截断，不是完成。
  let sawTerminal = false;
  let terminalFinishReason: string | undefined;
  const monitor = createStreamMonitor(onStreamProgress);
  // 内联 <think>...</think> 的模型（如 MiniMax M2.x）：剥掉响应起始处的完整
  // think 块，思考内容既不并入正文也不通过 onTextDelta 发给 UI（issue #329）。
  const thinkStripper = createLeadingThinkTagStripper();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onStreamActivity?.();
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (!event.data) continue;
        if (event.data === "[DONE]") {
          sawTerminal = true;
          continue;
        }
        const json = JSON.parse(event.data);
        if (json?.choices?.[0]?.finish_reason) {
          sawTerminal = true;
          terminalFinishReason = String(json.choices[0].finish_reason);
        }
        const delta = extractChatDeltaContent(json);
        if (delta) {
          monitor.onChunk(delta);
          const emittable = thinkStripper.push(delta);
          if (emittable) {
            content += emittable;
            onTextDelta?.(emittable);
          }
        } else {
          const reasoningDelta = extractChatDeltaReasoningContent(json);
          if (reasoningDelta) {
            reasoningContent += reasoningDelta;
            monitor.onChunk(reasoningDelta);
          }
        }
        if (json?.usage) {
          usage = {
            promptTokens: json.usage.prompt_tokens ?? usage.promptTokens,
            completionTokens: json.usage.completion_tokens ?? usage.completionTokens,
            totalTokens: json.usage.total_tokens ?? usage.totalTokens,
          };
        }
      }
    }
  } finally {
    monitor.stop();
  }

  // 流结束仍缓冲在剥离器里的文本（未闭合的 think 块等）原样并回，避免数据丢失。
  content += thinkStripper.flush();
  if (terminalFinishReason === "length" || terminalFinishReason === "max_tokens") {
    throw new PartialResponseError(
      content || reasoningContent,
      new Error(`model reached the output limit (${terminalFinishReason})`),
      "output-limit",
    );
  }
  if (!content) {
    if (reasoningContent) {
      throw wrapLLMError(new Error("LLM returned reasoning without a final answer"), errorCtx);
    }
    throw wrapLLMError(new Error("LLM returned empty response from stream"), errorCtx);
  }
  if (!sawTerminal) {
    throw new PartialResponseError(content, new Error("stream closed without [DONE]/finish_reason"));
  }
  return { content, usage };
}
