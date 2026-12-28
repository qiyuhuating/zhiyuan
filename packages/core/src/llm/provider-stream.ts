import { createAssistantMessageEventStream, type Api as PiApi, type AssistantMessage, type AssistantMessageEventStream, type Model as PiModel } from "@earendil-works/pi-ai";
import { LLMStreamInactivityError, createStreamActivityDeadline, type StreamDeadlineOptions } from "./request-deadline.js";
import { TRANSIENT_LLM_RETRIES, abortableDelay, isTransientLLMHttpError, isTransientLLMTransportError } from "./provider-errors.js";
import { type OnStreamProgress } from "./provider-contracts.js";

export function guardAssistantMessageStream<TApi extends PiApi>(
  model: PiModel<TApi>,
  start: (signal: AbortSignal) => AssistantMessageEventStream,
  callerSignal?: AbortSignal,
  deadlineOptions?: StreamDeadlineOptions,
): AssistantMessageEventStream {
  const guarded = createAssistantMessageEventStream();

  void (async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= TRANSIENT_LLM_RETRIES; attempt += 1) {
      const deadline = createStreamActivityDeadline(callerSignal, undefined, deadlineOptions);
      let terminalSeen = false;
      let externallyVisibleEvents = 0;
      try {
        const upstream = start(deadline.signal);
        const iterator = upstream[Symbol.asyncIterator]();
        while (true) {
          const next = await nextWithAbort(iterator, deadline.signal);
          if (next.done) break;
          const event = next.value;
          if (("delta" in event && event.delta.length > 0)
            || event.type === "toolcall_start" || event.type === "toolcall_end"
            || event.type === "done" || event.type === "error") deadline.activity();
          if (event.type === "error" && externallyVisibleEvents === 0
            && isTransientLLMHttpError(new Error(event.error.errorMessage ?? ""))) {
            throw new Error(event.error.errorMessage);
          }
          if (((event.type === "text_delta" || event.type === "toolcall_delta") && event.delta.length > 0)
            || event.type === "toolcall_start" || event.type === "toolcall_end") {
            externallyVisibleEvents += 1;
          }
          terminalSeen ||= event.type === "done" || event.type === "error";
          guarded.push(event.type === "done" && event.reason === "length"
            ? { ...event, message: { ...event.message, content: event.message.content.filter((part) => part.type !== "toolCall") } }
            : event);
        }
        if (!terminalSeen) throw new Error("LLM stream ended without a terminal event");
        return;
      } catch (error) {
        lastError = deadline.timeoutError() ?? error;
        const retryableZeroEventFailure = externallyVisibleEvents === 0
          && !(lastError instanceof LLMStreamInactivityError)
          && (isTransientLLMHttpError(lastError) || isTransientLLMTransportError(lastError))
          && !callerSignal?.aborted
          && attempt < TRANSIENT_LLM_RETRIES;
        if (!retryableZeroEventFailure) break;
        deadline.stop();
        if (!(lastError instanceof LLMStreamInactivityError)) {
          try { await abortableDelay(800 * (attempt + 1), callerSignal); }
          catch (error) { lastError = error; break; }
        }
      } finally {
        deadline.stop();
      }
    }
    const message: AssistantMessage & {errorCode?: string} = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: callerSignal?.aborted ? "aborted" : "error",
      errorMessage: lastError instanceof Error ? lastError.message : String(lastError),
      ...(lastError instanceof LLMStreamInactivityError ? {errorCode:"MODEL_STREAM_INACTIVITY"} : {}),
      timestamp: Date.now(),
    };
    guarded.push({ type: "error", reason: message.stopReason === "aborted" ? "aborted" : "error", error: message });
  })();

  return guarded;
}

export async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  if (signal.aborted) throw signal.reason;
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("LLM stream aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void iterator.next().then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export function createStreamMonitor(
  onProgress?: OnStreamProgress,
  intervalMs: number = 30000,
): { readonly onChunk: (text: string) => void; readonly stop: () => void } {
  let totalChars = 0;
  let chineseChars = 0;
  const startTime = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;

  if (onProgress) {
    timer = setInterval(() => {
      onProgress({
        elapsedMs: Date.now() - startTime,
        totalChars,
        chineseChars,
        status: "streaming",
      });
    }, intervalMs);
  }

  return {
    onChunk(text: string): void {
      if(!onProgress)return;
      totalChars += text.length;
      for(let i=0;i<text.length;i++){const code=text.charCodeAt(i);if(code>=0x4e00&&code<=0x9fff)chineseChars++;}
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      onProgress?.({
        elapsedMs: Date.now() - startTime,
        totalChars,
        chineseChars,
        status: "done",
      });
    },
  };
}
