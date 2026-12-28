const DEFAULT_FIRST_STREAM_EVENT_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_PIPELINE_FIRST_STREAM_EVENT_TIMEOUT_MS = 300_000;
export const DEFAULT_PIPELINE_STREAM_IDLE_TIMEOUT_MS = 180_000;

export interface StreamDeadlineOptions {
  readonly firstEventTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

export class LLMStreamInactivityError extends Error {
  constructor(
    readonly stage: "first-event" | "idle",
    readonly timeoutMs: number,
  ) {
    super(stage === "first-event"
      ? `LLM stream produced no event within ${timeoutMs}ms`
      : `LLM stream produced no new event for ${timeoutMs}ms`);
    this.name = "LLMStreamInactivityError";
  }
}

export class LLMRequestTimeoutError extends Error {
  readonly code = "LLM_REQUEST_TIMEOUT";
  constructor(readonly timeoutMs: number) {
    super(`LLM request did not complete within ${timeoutMs}ms`);
    this.name = "LLMRequestTimeoutError";
  }
}

/** Buffered responses have a total request deadline, not a stream inactivity clock. */
export function createRequestDeadline(callerSignal?: AbortSignal) {
  const timeoutMs = readPositiveTimeout(process.env.INKOS_LLM_REQUEST_TIMEOUT_MS, 300_000);
  const controller = new AbortController();
  let error: LLMRequestTimeoutError | undefined;
  const timer = setTimeout(() => {
    error = new LLMRequestTimeoutError(timeoutMs);
    controller.abort(error);
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal,
    timeoutError: () => error,
    stop: () => clearTimeout(timer),
  };
}

export interface StreamActivityDeadline {
  readonly signal: AbortSignal;
  readonly activity: () => void;
  readonly stop: () => void;
  readonly timeoutError: () => LLMStreamInactivityError | undefined;
}

export function createStreamActivityDeadline(
  callerSignal?: AbortSignal,
  defaults: Required<StreamDeadlineOptions> = {
    firstEventTimeoutMs: DEFAULT_FIRST_STREAM_EVENT_TIMEOUT_MS,
    idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  },
  overrides?: StreamDeadlineOptions,
): StreamActivityDeadline {
  const firstEventTimeoutMs = readPositiveTimeout(
    process.env.INKOS_LLM_FIRST_EVENT_TIMEOUT_MS,
    readPositiveTimeout(overrides?.firstEventTimeoutMs, defaults.firstEventTimeoutMs),
  );
  const idleTimeoutMs = readPositiveTimeout(
    process.env.INKOS_LLM_STREAM_IDLE_TIMEOUT_MS,
    readPositiveTimeout(overrides?.idleTimeoutMs, defaults.idleTimeoutMs),
  );
  const controller = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let timeoutError: LLMStreamInactivityError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (stage: "first-event" | "idle", timeoutMs: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timeoutError = new LLMStreamInactivityError(stage, timeoutMs);
      controller.abort(timeoutError);
    }, timeoutMs);
    timer.unref?.();
  };
  arm("first-event", firstEventTimeoutMs);

  return {
    signal,
    activity: () => {
      if (!signal.aborted) arm("idle", idleTimeoutMs);
    },
    stop: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    timeoutError: () => timeoutError,
  };
}

function readPositiveTimeout(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
