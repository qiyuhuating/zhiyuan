import { getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import type { Api as PiApi, Model as PiModel, Context as PiContext } from "@earendil-works/pi-ai";
import { certifiedAuditMessage } from "../harness/audit-message-projection.js";
import type { LLMMessage } from "./provider.js";

export class ContextWindowExceededError extends Error {
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly contextWindow: number;

  constructor(params: {
    readonly estimatedInputTokens: number;
    readonly reservedOutputTokens: number;
    readonly contextWindow: number;
    readonly model: string;
  }) {
    super(
      `InkOS context window guard: estimated input ${params.estimatedInputTokens} tokens + ` +
      `reserved output ${params.reservedOutputTokens} tokens exceeds context window ${params.contextWindow} ` +
      `for model "${params.model}". Please compress the active book/session context before retrying; ` +
      `InkOS will not truncate semantic text automatically.`,
    );
    this.name = "ContextWindowExceededError";
    this.estimatedInputTokens = params.estimatedInputTokens;
    this.reservedOutputTokens = params.reservedOutputTokens;
    this.contextWindow = params.contextWindow;
  }
}

// Exact string-value memoization, bounded by both bytes and entry count.
const TOKEN_CACHE_BYTES = 2 * 1024 * 1024;
const TOKEN_CACHE_ENTRIES = 512;
const textTokenCache = new Map<string, number>();
let tokenCacheBytes = 0;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const bytes = text.length * 2 + 128;
  const cacheable = text.length >= 128 && bytes <= TOKEN_CACHE_BYTES / 8;
  if (cacheable) {
    const cached = textTokenCache.get(text);
    if (cached !== undefined) return cached;
  }
  let cjk = 0;
  const runs = /[\u3400-\u9fff]+/g;
  let match: RegExpExecArray | null;
  while ((match = runs.exec(text)) !== null) cjk += match[0].length;
  const tokens = Math.ceil(cjk + (text.length - cjk) / 4);
  if (cacheable) {
    while (textTokenCache.size >= TOKEN_CACHE_ENTRIES || tokenCacheBytes + bytes > TOKEN_CACHE_BYTES) {
      const first = textTokenCache.keys().next().value!;
      tokenCacheBytes -= first.length * 2 + 128;
      textTokenCache.delete(first);
    }
    textTokenCache.set(text, tokens);
    tokenCacheBytes += bytes;
  }
  return tokens;
}

function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTextTokens(JSON.stringify(value) ?? "");
  } catch {
    return estimateTextTokens(String(value));
  }
}

export function estimateLLMMessagesTokens(messages: ReadonlyArray<LLMMessage>): number {
  return messages.reduce((total, message) => total + estimateTextTokens(message.content), 0);
}

type PiMessageContent = PiContext["messages"][number]["content"];

function estimatePiContentTokens(content: PiMessageContent): number {
  if (typeof content === "string") return estimateTextTokens(content);
  let total = 0;
  for (const block of content) {
    if (block.type === "text") {
      total += estimateTextTokens(typeof block.text === "string" ? block.text : "");
      continue;
    }
    if (block.type === "thinking") {
      total += estimateTextTokens(typeof block.thinking === "string" ? block.thinking : "");
      continue;
    }
    if (block.type === "toolCall") {
      total += estimateTextTokens(typeof block.name === "string" ? block.name : "");
      total += estimateTextTokens(typeof block.id === "string" ? block.id : "");
      total += estimateJsonTokens(block.arguments);
      continue;
    }
    if (block.type === "image") {
      total += estimateTextTokens(typeof block.mimeType === "string" ? block.mimeType : "");
      total += estimateTextTokens(typeof block.data === "string" ? block.data : "");
      continue;
    }
    total += estimateJsonTokens(block);
  }
  return total;
}

/** Count one message without reconstructing a transcript or allocating a tool map. */
const certifiedMessageTokens=new WeakMap<object,number>();
const certifiedSystemToolTokens=new WeakMap<object,number>();

export function estimatePiMessageTokens(message: PiContext["messages"][number]): number {
  if(certifiedAuditMessage(message)!==undefined){
    const cached=certifiedMessageTokens.get(message);
    if(cached!==undefined)return cached;
    const tokens=countPiMessageTokens(message);
    certifiedMessageTokens.set(message,tokens);
    return tokens;
  }
  return countPiMessageTokens(message);
}
function countPiMessageTokens(message: PiContext["messages"][number]): number {
  let total = estimateTextTokens(message.role);
  if (message.role === "system" && message.sections) {
    return total + estimateTextTokens(getSystemMessageText(message));
  }
  total += estimatePiContentTokens(message.content);
  if (message.role === "assistant") {
    total += estimateTextTokens(message.model ?? "");
    total += estimateTextTokens(message.provider ?? "");
    total += estimateTextTokens(message.api ?? "");
  } else if (message.role === "toolResult") {
    total += estimateTextTokens(message.toolCallId);
    total += estimateTextTokens(message.toolName);
  }
  return total;
}

export function estimatePiContextTokens(context: PiContext): number {
  let total = estimateTextTokens(context.systemPrompt ?? "");
  let systemCount=0,system:PiContext["messages"][number]|undefined;
  for (const message of context.messages) {
    total += estimatePiMessageTokens(message);
    if (message.role === "system"){system=message;systemCount++;}
  }
  if(context.tools!==undefined){
    if(context.tools.length)total+=estimateJsonTokens(context.tools);
  }else if(systemCount===1&&system&&certifiedAuditMessage(system)!==undefined){
    let tokens=certifiedSystemToolTokens.get(system);
    if(tokens===undefined){
      const tools=getCurrentTools([system]);
      tokens=tools.length?estimateJsonTokens(tools):0;
      certifiedSystemToolTokens.set(system,tokens);
    }
    total+=tokens;
  }else if(systemCount){
    const tools=getCurrentTools(context.messages);
    if(tools.length)total+=estimateJsonTokens(tools);
  }
  return total;
}

export function assertWithinContextWindow(params: {
  readonly piModel: PiModel<PiApi>;
  readonly model: string;
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
}): void {
  const contextWindow = params.piModel.contextWindow;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
  if (params.estimatedInputTokens + params.reservedOutputTokens <= contextWindow) return;
  throw new ContextWindowExceededError({
    estimatedInputTokens: params.estimatedInputTokens,
    reservedOutputTokens: params.reservedOutputTokens,
    contextWindow,
    model: params.model,
  });
}
