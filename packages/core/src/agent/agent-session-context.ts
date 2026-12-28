import { type Api, type Context as PiContext, type Model } from "@earendil-works/pi-ai";
import { estimatePiContextTokens, estimateTextTokens } from "../llm/context-budget.js";
import { reduceSemanticText } from "../llm/semantic-reduction.js";
import { resolvePiApiKey } from "../llm/pi-runtime.js";
import { guardedPiNonStreaming, guardedPiStream } from "./pi-stream.js";

export async function compileHarnessContextText(input: {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly stream: boolean;
  readonly proxyUrl?: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly contextPrefix?: string;
  readonly maxTokens: number;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const contextWindow = Number.isFinite(input.model.contextWindow) && input.model.contextWindow > 0
    ? input.model.contextWindow : 32_000;
  const prefix = input.contextPrefix ? input.contextPrefix + "\n\n" : "";
  const available = contextWindow - estimateTextTokens(input.systemPrompt) - estimateTextTokens(prefix) - 2048;
  if (available < 256) throw new Error("Context compilation has insufficient input budget.");
  const modelLimit = input.model.maxTokens > 0 ? input.model.maxTokens : 4096;
  const outputBudget = Math.min(input.maxTokens, 4096, modelLimit, Math.floor(available/2));
  return reduceSemanticText({ text: input.userPrompt, inputBudget: available-outputBudget, outputBudget,
    signal: input.signal,
    compile: (text, maxTokens) => compileContextSegment({...input,userPrompt:prefix+text,maxTokens}),
  });
}

async function compileContextSegment(input: Parameters<typeof compileHarnessContextText>[0]): Promise<string> {
  // Compilation consumes quoted history as data. It is a single Pi model call,
  // not an action loop that may execute or retry tools found in that history.
  const context: PiContext = {systemPrompt:input.systemPrompt,tools:[],messages:[
    {role:'user',content:input.userPrompt,timestamp:Date.now()},
  ]};
  const options = {maxTokens:input.maxTokens,signal:input.signal,toolChoice:'none' as const,
    apiKey:input.apiKey ?? await resolvePiApiKey(input.model.provider)};
  const stream = input.stream ? guardedPiStream(input.model,context,options)
    : guardedPiNonStreaming(input.model,context,options,input.proxyUrl);
  const final = await stream.result();
  if(final.stopReason==='error'||final.stopReason==='aborted')throw new Error(final.errorMessage??'Context compilation failed');
  if(final.stopReason==='toolUse'||final.content.some(part=>part.type==='toolCall')) {
    throw Object.assign(new Error('Context compilation returned an unexpected tool call'),{code:'CONTEXT_UNEXPECTED_TOOL_CALL'});
  }
  const text = final.content.filter((part):part is Extract<(typeof final.content)[number],{type:'text'}>=>part.type==='text')
    .map(part=>part.text).join('').trim();
  if(!text)throw Object.assign(new Error('Context compilation returned no text'),{code:'CONTEXT_EMPTY_RESULT'});
  return text;
}

export function agentOutputBudget(model: Model<Api>): number {
  return Math.min(8192, typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : 4096);
}

export function agentContextBudget(model: Model<Api>, systemPrompt: string, tools: PiContext["tools"]): number {
  const contextWindow = typeof model.contextWindow === "number" && model.contextWindow > 0
    ? model.contextWindow
    : 32_000;
  const reservedOutput = agentOutputBudget(model);
  const transportOverhead = estimatePiContextTokens({systemPrompt, tools, messages: []});
  const budget = Math.floor(contextWindow - reservedOutput - transportOverhead - Math.max(256, contextWindow * 0.02));
  if (budget <= 0) throw new Error("The model context window cannot fit the active system prompt and tools.");
  return budget;
}
