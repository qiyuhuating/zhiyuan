import { estimatedTokenUnits } from "../llm/provider.js";
import { prefixByEstimatedTokens } from "../llm/semantic-input.js";
import type { WorkManifest, WorkProfile } from "./contracts.js";

export type ContextProtection = "protected" | "compressible";

export interface ContextFragment {
  readonly id: string;
  readonly source: string;
  readonly content: string;
  readonly protection: ContextProtection;
  readonly priority: number;
  readonly relevance?: number;
  readonly pointer?: string;
}

export interface ContextRecipe {
  readonly id: string;
  readonly sourceIds: ReadonlyArray<string>;
}

export interface ContextLoadRequest {
  readonly projectRoot: string;
  readonly work: WorkManifest | null;
  readonly profile: WorkProfile;
  readonly actionId: string;
  readonly intent: string;
  readonly signal?: AbortSignal;
}

export interface ContextSourceProvider {
  readonly id: string;
  load(request: ContextLoadRequest): Promise<ReadonlyArray<ContextFragment>>;
}

export interface SemanticContextCompileRequest {
  readonly recipeId: string;
  readonly intent: string;
  readonly maxTokens: number;
  readonly maxBytes: number;
  readonly fragments: ReadonlyArray<ContextFragment>;
  readonly signal?: AbortSignal;
}

export interface SemanticContextCompileResult {
  readonly content: string;
  readonly sourceIds: ReadonlyArray<string>;
}

export type SemanticContextCompiler = (
  request: SemanticContextCompileRequest,
) => Promise<SemanticContextCompileResult>;

export interface CompiledContextTrace {
  readonly recipeId: string;
  readonly budgetTokens: number;
  readonly protectedTokens: number;
  readonly compressibleTokens: number;
  readonly finalTokens: number;
  readonly budgetBytes: number;
  readonly finalBytes: number;
  readonly protectedSourceIds: ReadonlyArray<string>;
  readonly compressibleSourceIds: ReadonlyArray<string>;
  readonly compiledSourceIds: ReadonlyArray<string>;
  readonly compressionTriggered: boolean;
  readonly fallbackReason?: "no-compiler" | "summary-over-budget" | "no-room";
  readonly reducedSources?: ReadonlyArray<Pick<ContextFragment, "id" | "pointer">>;
}

export interface CompiledContext {
  readonly markdown: string;
  readonly fragments: ReadonlyArray<ContextFragment>;
  readonly trace: CompiledContextTrace;
}

export class ProtectedContextOverflowError extends Error {
  constructor(readonly protectedTokens: number, readonly budgetTokens: number) {
    super(`Protected context exceeds budget: ${protectedTokens}/${budgetTokens} tokens`);
    this.name = "ProtectedContextOverflowError";
  }
}

export function contextByteBudget(tokens: number, bytes = Math.min(tokens * 8, 1024 * 1024)): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Context byte budget must be a positive safe integer");
  return bytes;
}

export class ContextByteOverflowError extends Error {
  constructor(readonly bytes: number, readonly budgetBytes: number) {
    super("Context exceeds byte budget: " + bytes + "/" + budgetBytes + " UTF-8 bytes");
    this.name = "ContextByteOverflowError";
  }
}

export class ContextCompilationRequiredError extends Error {
  constructor(readonly totalTokens: number, readonly budgetTokens: number) {
    super(`Context requires semantic compilation: ${totalTokens}/${budgetTokens} tokens`);
    this.name = "ContextCompilationRequiredError";
  }
}

/** Raised after the semantic worker exhausts its bounded reduction attempts. */
export class SemanticSummaryOverflowError extends Error {}

export class ContextSourceRegistry {
  private readonly providers = new Map<string, ContextSourceProvider>();

  register(provider: ContextSourceProvider): void {
    if (this.providers.has(provider.id)) throw new Error(`Context source already registered: ${provider.id}`);
    this.providers.set(provider.id, provider);
  }

  require(id: string): ContextSourceProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Unknown context source: ${id}`);
    return provider;
  }
}

export async function compileContext(input: {
  readonly recipe: ContextRecipe;
  readonly sources: ContextSourceRegistry;
  readonly request: ContextLoadRequest;
  readonly budgetTokens: number;
  readonly budgetBytes?: number;
  readonly compiler?: SemanticContextCompiler;
}): Promise<CompiledContext> {
  if (!Number.isInteger(input.budgetTokens) || input.budgetTokens <= 0) {
    throw new Error(`Context budget must be a positive integer: ${input.budgetTokens}`);
  }
  const budgetBytes = contextByteBudget(input.budgetTokens, input.budgetBytes);
  if (input.request.signal?.aborted) throw input.request.signal.reason;
  const loaded = await Promise.all(input.recipe.sourceIds.map((id) => input.sources.require(id).load(input.request)));
  input.request.signal?.throwIfAborted();
  const fragments = dedupeFragments(loaded.flat());
  const protectedFragments = sortFragments(fragments.filter((fragment) => fragment.protection === "protected"));
  const compressibleFragments = sortFragments(fragments.filter((fragment) => fragment.protection === "compressible"));
  const render = (fragment: ContextFragment) => {
    const markdown = renderFragment(fragment);
    return { fragment, markdown, units: estimatedTokenUnits(markdown), bytes: Buffer.byteLength(markdown) };
  };
  const required = protectedFragments.map(render);
  const optional = compressibleFragments.map(render);
  const sum = (frames: typeof required, key: "bytes" | "units") =>
    frames.reduce((total, frame) => total + frame[key], 2 * Math.max(0, frames.length - 1));
  const capacity = input.budgetTokens * 4;
  const protectedUnits = sum(required, "units");
  const protectedBytes = sum(required, "bytes");
  const protectedTokens = Math.ceil(protectedUnits / 4);
  if (protectedUnits > capacity) throw new ProtectedContextOverflowError(protectedTokens, input.budgetTokens);
  if (protectedBytes > budgetBytes) throw new ContextByteOverflowError(protectedBytes, budgetBytes);

  const result = (frames: typeof required, compiledSourceIds: string[], compressionTriggered: boolean,
    fallback?: Pick<CompiledContextTrace, "fallbackReason" | "reducedSources">): CompiledContext => ({
    markdown: frames.map(frame => frame.markdown).join("\n\n"),
    fragments: frames.map(frame => frame.fragment),
    trace: {
      recipeId: input.recipe.id, budgetTokens: input.budgetTokens, budgetBytes,
      protectedTokens, compressibleTokens: Math.ceil(sum(optional, "units") / 4),
      finalTokens: Math.ceil(sum(frames, "units") / 4), finalBytes: sum(frames, "bytes"),
      protectedSourceIds: protectedFragments.map(f => f.id), compressibleSourceIds: compressibleFragments.map(f => f.id),
      compiledSourceIds, compressionTriggered, ...fallback,
    },
  });
  const all = [...required, ...optional];
  if (sum(all, "units") <= capacity && sum(all, "bytes") <= budgetBytes) return result(all, [], false);

  const fallback = (reason: NonNullable<CompiledContextTrace["fallbackReason"]>) => {
    const frames = [...required];
    const reducedSources: Pick<ContextFragment, "id" | "pointer">[] = [];
    const excerpts: { index: number; original: ContextFragment }[] = [];
    let usedUnits = protectedUnits, usedBytes = protectedBytes;
    for (const frame of optional) {
      const separator = frames.length ? 2 : 0;
      const units = capacity - usedUnits - separator, bytes = budgetBytes - usedBytes - separator;
      let selected = frame;
      if (frame.units > units || frame.bytes > bytes) {
        reducedSources.push({ id: frame.fragment.id, pointer: frame.fragment.pointer });
        // Reserve source references before spending spare capacity on excerpts.
        selected = render({ ...frame.fragment, content: "[Partial source]" });
        if (selected.units > units || selected.bytes > bytes) continue;
        excerpts.push({ index: frames.length, original: frame.fragment });
      }
      frames.push(selected);
      usedUnits += separator + selected.units;
      usedBytes += separator + selected.bytes;
    }
    for (const { index, original } of excerpts) {
      const bytes = budgetBytes - usedBytes - 1;
      const tokens = Math.floor((capacity - usedUnits - 1) / 4);
      if (bytes <= 0 || tokens <= 0) break;
      // A UTF-8 byte covers at most one estimated token. Bound the scan
      // by the tighter budget even for multi-megabyte histories.
      const prefix = prefixByEstimatedTokens(original.content, Math.min(tokens, bytes));
      let excerpt = prefix;
      if (Buffer.byteLength(prefix) > bytes) {
        const buffer = Buffer.allocUnsafe(bytes);
        const written = buffer.write(prefix, "utf8");
        excerpt = buffer.toString("utf8", 0, written);
      }
      if (!excerpt) continue;
      const placeholder = frames[index]!;
      const expanded = render({ ...original, content: placeholder.fragment.content + "\n" + excerpt });
      frames[index] = expanded;
      usedUnits += expanded.units - placeholder.units;
      usedBytes += expanded.bytes - placeholder.bytes;
    }
    return result(frames, [], true, { fallbackReason: reason, reducedSources });
  };

  if (!input.compiler) return fallback("no-compiler");
  const separator = required.length ? 2 : 0;
  const summarySource = `compiled:${input.recipe.id}`;
  const heading = `## ${summarySource}\n`;
  const maxTokens = Math.floor((capacity - protectedUnits - separator - estimatedTokenUnits(heading)) / 4);
  const maxBytes = budgetBytes - protectedBytes - separator - Buffer.byteLength(heading);
  if (maxTokens < 1 || maxBytes < 1) return fallback("no-room");
  let compiled: SemanticContextCompileResult;
  try {
    compiled = await input.compiler({ recipeId: input.recipe.id, intent: input.request.intent,
      maxTokens, maxBytes, fragments: compressibleFragments, signal: input.request.signal });
  } catch (error) {
    input.request.signal?.throwIfAborted();
    if (error instanceof SemanticSummaryOverflowError) return fallback("summary-over-budget");
    throw error;
  }
  input.request.signal?.throwIfAborted();
  const content = compiled.content.trim();
  if (!content) throw new Error("Semantic context compiler returned empty content");
  const knownIds = new Set(compressibleFragments.map(f => f.id));
  const sourceIds = [...new Set(compiled.sourceIds)];
  if (sourceIds.some(id => !knownIds.has(id))) throw new Error("Semantic context compiler returned an unknown source id");
  const summary = render({ id: `compiled-${input.recipe.id}`, source: summarySource,
    content, protection: "compressible", priority: 0, pointer: sourceIds.join(", ") });
  if (summary.units + protectedUnits + separator > capacity || summary.bytes + protectedBytes + separator > budgetBytes) {
    return fallback("summary-over-budget");
  }
  return result([...required, summary], sourceIds, true);
}

function renderFragment(fragment: ContextFragment): string {
  return [
    `## ${fragment.source}`,
    fragment.pointer ? `Source pointer: ${fragment.pointer}` : "",
    fragment.content,
  ].filter(Boolean).join("\n");
}


function sortFragments(fragments: ReadonlyArray<ContextFragment>): ContextFragment[] {
  return [...fragments].sort((left, right) => (
    (right.priority - left.priority)
    || ((right.relevance ?? 0) - (left.relevance ?? 0))
    || left.id.localeCompare(right.id)
  ));
}

function dedupeFragments(fragments: ReadonlyArray<ContextFragment>): ContextFragment[] {
  const byId = new Map<string, ContextFragment>();
  for (const fragment of fragments) {
    if (!fragment.id.trim()) throw new Error("Context fragment id cannot be empty");
    if (byId.has(fragment.id)) throw new Error(`Duplicate context fragment id: ${fragment.id}`);
    byId.set(fragment.id, fragment);
  }
  return [...byId.values()];
}
