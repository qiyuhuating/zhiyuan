import { isUnconfirmedActionFailure } from "../shared/session-request.js";
import { summarizeToolResult } from "../shared/tool-result.js";
import { confirmedCapabilityBinding, type RequestedIntent, type SessionKind } from "@actalk/inkos-core";
import { ApiError } from "./errors.js";
import { pick, type StudioLanguage } from "./studio-language.js";

export function nonTextModelMessage(modelId: string, lang: StudioLanguage = "zh"): string {
  return pick(
    lang,
    `模型 ${modelId} 不适合文本聊天/写作。请在模型选择器中改用文本模型，例如 gemini-2.5-flash、gemini-2.5-pro 或对应服务的 chat 模型。`,
    `Model ${modelId} is not suitable for text chat/writing. Pick a text model in the model selector, e.g. gemini-2.5-flash, gemini-2.5-pro, or the service's chat model.`,
  );
}

export function extractToolError(result: unknown): string {
  return summarizeToolResult(result);
}

export function hasSuccessfulToolExec(
  execs: ReadonlyArray<CollectedToolExec>,
  tool: string,
): boolean {
  return execs.some((exec) =>
    exec.tool.split("__").at(-1) === tool.split("__").at(-1)
    && exec.status === "completed"
  );
}

export function validateAgentActionExecution(args: {
  readonly instruction: string;
  readonly agentBookId: string | null | undefined;
  readonly requestedIntent?: RequestedIntent;
  readonly collectedToolExecs: ReadonlyArray<CollectedToolExec>;
  readonly language?: StudioLanguage;
}): string | undefined {
  const lang = args.language ?? "zh";
  const binding = args.requestedIntent
    ? confirmedCapabilityBinding(args.requestedIntent)
    : undefined;
  if (binding && !hasSuccessfulToolExec(args.collectedToolExecs, binding.actionId)) {
    return pick(
      lang,
      `已确认动作 ${binding.actionId}，但模型没有执行对应 capability action。请重试或检查模型工具调用支持。`,
      `Action ${binding.actionId} was confirmed, but the model did not execute the matching capability action. Retry or check model tool-call support.`,
    );
  }

  return undefined;
}

function unconfirmedCause(error:unknown):"ACTION_EFFECT_UNCONFIRMED"|"EPISODE_WRITE_OUTCOME_UNKNOWN"|undefined{
  // A confirmed production action wraps its error with the task card.
  // Preserve the host's uncertainty without trusting arbitrary cause chains.
  for(let depth=0;depth<5;depth++){
    if(!error||typeof error!=="object")return undefined;
    const code=(error as {code?:unknown}).code;
    if(isUnconfirmedActionFailure(code))return code;
    if(!(error instanceof Error))return undefined;
    error=error.cause;
  }
}

export function formatAgentFailure(
  error: unknown,
  lang: StudioLanguage = "zh",
  origin: "model" | "host" = "host",
): { readonly code: string; readonly message: string; readonly status: 409 | 500 | 502 } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "BookWriteLockError") {
    return { code: "BOOK_BUSY", message, status: 409 };
  }
  const code=unconfirmedCause(error);
  if(code){
    return {code,status:409,message:pick(lang,
      "无法确认这次操作的回执。请先刷新会话并核对已保存的作品，避免重复执行。",
      "The operation could not be confirmed. Reload this session and check the saved Work before trying again.")};
  }
  if (origin === "model") {
    return { code: "AGENT_LLM_ERROR", message, status: 502 };
  }
  return {
    code: "INKOS_ACTION_ERROR",
    message: pick(lang, `InkOS 动作失败：${message}`, `InkOS action failed: ${message}`),
    status: 500,
  };
}

export function formatAgentActionFailure(
  error: unknown,
  lang: StudioLanguage,
): { readonly code: string; readonly message: string; readonly status: 409 | 500 } {
  const failure = formatAgentFailure(error, lang, "host");
  return failure.status===409
    ? { code: failure.code, message: failure.message, status: 409 }
    : { code: failure.code, message: failure.message, status: 500 };
}

export interface CollectedToolExec {
  id: string;
  tool: string;
  agent?: string;
  label: string;
  status: "running" | "completed" | "error";
  args?: Record<string, unknown>;
  result?: string;
  details?: unknown;
  error?: string;
  stages?: Array<{ label: string; status: "pending" | "completed" }>;
  logs?: string[];
  startedAt: number;
  completedAt?: number;
}

export class ConfirmedActionExecutionError extends Error {
  readonly exec: CollectedToolExec;

  constructor(message: string, exec: CollectedToolExec, cause?: unknown) {
    super(message);
    this.name = "ConfirmedActionExecutionError";
    this.exec = exec;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export function hasSuccessfulToolOwnedResponse(execs: ReadonlyArray<CollectedToolExec>): boolean {
  return execs.some((exec) =>
    exec.status === "completed"
    && hasDomainOwnedResult(exec.details)
  );
}

export function hasDomainOwnedResult(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const record = details as Record<string, unknown>;
  return record.kind === "proposed_action" || record.presentation === "immersive-scene";
}

export function manualToolAssistantMessage(
  responseText: string,
  exec: CollectedToolExec,
  provider: string,
  model: string,
): any {
  return {
    role: "assistant",
    content: [{ type: "text", text: hasDomainOwnedResult(exec.details) ? "" : responseText }],
    api: "anthropic-messages",
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

export function manualToolAppendOptions(sessionKind: SessionKind, exec: CollectedToolExec): {
  readonly sessionKind: SessionKind;
  readonly display: { readonly toolExecutions: readonly CollectedToolExec[] };
} {
  return {
    sessionKind,
    display: { toolExecutions: [exec] },
  };
}

export function requirePayloadText(value: string | undefined, message: string): string {
  const text = value?.trim();
  if (!text) {
    throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", message);
  }
  return text;
}

export function toolResultText(result: unknown, lang: StudioLanguage = "zh"): string {
  const text = extractToolError(result).trim();
  return text || pick(lang, "已完成。", "Done.");
}
