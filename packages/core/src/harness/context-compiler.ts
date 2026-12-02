import { estimateTextTokens } from "../llm/context-budget.js";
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
  readonly omittedSourceIds: ReadonlyArray<string>;
  readonly degradation?: "selection";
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
  const rendered = new Map<ContextFragment, { markdown: string; tokens: number; bytes: number }>();
  const measure = (fragment: ContextFragment) => {
    let result = rendered.get(fragment);
    if (!result) {
      const markdown = renderFragment(fragment);
      result = { markdown, tokens: estimateTextTokens(markdown), bytes: Buffer.byteLength(markdown) };
      rendered.set(fragment, result);
    }
    return result;
  };
  const estimate = (items: ReadonlyArray<ContextFragment>) => items.reduce((total, fragment) => total + measure(fragment).tokens, Math.max(0, items.length - 1));
  const bytes = (items: ReadonlyArray<ContextFragment>) => items.reduce((total, fragment) => total + measure(fragment).bytes, Math.max(0, items.length - 1) * 2);
  const protectedBytes = bytes(protectedFragments);
  const allFragments = [...protectedFragments, ...compressibleFragments];
  const totalBytes = bytes(allFragments);
  const protectedTokens = estimate(protectedFragments);
  const compressibleTokens = estimate(compressibleFragments);
  const totalTokens = estimate(allFragments);
  if (protectedTokens > input.budgetTokens) {
    throw new ProtectedContextOverflowError(protectedTokens, input.budgetTokens);
  }
  if (protectedBytes > budgetBytes) throw new ContextByteOverflowError(protectedBytes, budgetBytes);
  if (totalTokens <= input.budgetTokens && totalBytes <= budgetBytes) {
    return buildResult({
      recipeId: input.recipe.id,
      budgetTokens: input.budgetTokens,
      protectedFragments,
      compressibleFragments,
      protectedTokens,
      compressibleTokens,
      finalFragments: allFragments,
      budgetBytes, finalBytes: totalBytes,
      finalTokens: totalTokens,
      render: fragment => measure(fragment).markdown,
      compiledSourceIds: [],
      compressionTriggered: false,
    });
  }
  const finish = (finalFragments: ContextFragment[], compiledSourceIds: string[], omittedSourceIds: string[], degradation?: "selection") => buildResult({
    recipeId: input.recipe.id,
    budgetTokens: input.budgetTokens,
    budgetBytes,
    protectedFragments,
    compressibleFragments,
    protectedTokens,
    compressibleTokens,
    finalFragments,
    finalTokens: estimate(finalFragments),
    finalBytes: bytes(finalFragments),
    render: fragment => measure(fragment).markdown,
    compiledSourceIds,
    omittedSourceIds,
    degradation,
    compressionTriggered: true,
  });
  const availableTokens = input.budgetTokens - protectedTokens - (protectedFragments.length ? 1 : 0);
  const availableBytes = budgetBytes - protectedBytes - (protectedFragments.length ? 2 : 0);
  if (input.compiler && availableTokens > 0 && availableBytes > 0) {
    const knownIds = new Set(compressibleFragments.map(fragment => fragment.id));
    let maxTokens = availableTokens, maxBytes = availableBytes;
    for (let attempt = 0; attempt < 2 && maxTokens > 0 && maxBytes > 0; attempt++) {
      let compiled: SemanticContextCompileResult;
      try {
        compiled = await input.compiler({
          recipeId: input.recipe.id, intent: input.request.intent, maxTokens, maxBytes,
          fragments: compressibleFragments, signal: input.request.signal,
        });
      } catch (error) {
        input.request.signal?.throwIfAborted();
        const code = (error as {code?: string}|null)?.code;
        if (code === "CONTEXT_OUTPUT_OVER_BUDGET" || code === "CONTEXT_EMPTY_RESULT" ||
            code === "CONTEXT_REDUCTION_LIMIT" || code === "CONTEXT_REDUCTION_NO_PROGRESS") break;
        throw error;
      }
      input.request.signal?.throwIfAborted();
      const sourceIds = [...new Set(compiled.sourceIds)];
      if (sourceIds.some(id => !knownIds.has(id))) {
        throw new Error("Semantic context compiler returned an unknown source id");
      }
      const content = compiled.content.trim();
      if (!content || !sourceIds.length) break;
      const fragment: ContextFragment = {
        id: `compiled-${input.recipe.id}`, source: `compiled:${input.recipe.id}`,
        content, protection: "compressible", priority: 0, pointer: sourceIds.join(", "),
      };
      const final = [...protectedFragments, fragment];
      if (estimate(final) <= input.budgetTokens && bytes(final) <= budgetBytes) {
        const covered = new Set(sourceIds);
        return finish(final, sourceIds, compressibleFragments.filter(f => !covered.has(f.id)).map(f => f.id));
      }
      // Retry once with room for the actual source attribution and rendering overhead.
      maxTokens = Math.min(Math.floor(maxTokens / 2), availableTokens - (measure(fragment).tokens - estimateTextTokens(content)));
      maxBytes = Math.min(Math.floor(maxBytes / 2), availableBytes - (measure(fragment).bytes - Buffer.byteLength(content)));
    }
  }
  // Select complete optional fragments in deterministic priority/relevance order.
  // Never cut protected content or manufacture a semantic summary.
  const selected = [...protectedFragments];
  const omitted: string[] = [];
  let usedTokens = protectedTokens, usedBytes = protectedBytes;
  for (const fragment of compressibleFragments) {
    const size = measure(fragment);
    const nextBytes = usedBytes + size.bytes + (selected.length ? 2 : 0);
    const nextTokens = usedTokens + size.tokens + (selected.length ? 1 : 0);
    if (nextTokens > input.budgetTokens || nextBytes > budgetBytes) {
      omitted.push(fragment.id);
      continue;
    }
    selected.push(fragment);
    usedTokens = nextTokens;
    usedBytes = nextBytes;
  }
  return finish(selected, [], omitted, "selection");
}

function buildResult(input: {
  readonly recipeId: string;
  readonly budgetTokens: number;
  readonly protectedFragments: ReadonlyArray<ContextFragment>;
  readonly compressibleFragments: ReadonlyArray<ContextFragment>;
  readonly protectedTokens: number;
  readonly compressibleTokens: number;
  readonly finalFragments: ReadonlyArray<ContextFragment>;
  readonly finalTokens: number;
  readonly budgetBytes: number;
  readonly finalBytes: number;
  readonly render: (fragment: ContextFragment) => string;
  readonly compiledSourceIds: ReadonlyArray<string>;
  readonly compressionTriggered: boolean;
  readonly omittedSourceIds?: ReadonlyArray<string>;
  readonly degradation?: "selection";
}): CompiledContext {
  return {
    markdown: input.finalFragments.map(input.render).join("\n\n"),
    fragments: input.finalFragments,
    trace: {
      recipeId: input.recipeId,
      budgetTokens: input.budgetTokens,
      protectedTokens: input.protectedTokens,
      compressibleTokens: input.compressibleTokens,
      finalTokens: input.finalTokens,
      budgetBytes: input.budgetBytes,
      finalBytes: input.finalBytes,
      protectedSourceIds: input.protectedFragments.map((fragment) => fragment.id),
      compressibleSourceIds: input.compressibleFragments.map((fragment) => fragment.id),
      compiledSourceIds: input.compiledSourceIds,
      compressionTriggered: input.compressionTriggered,
      omittedSourceIds: input.omittedSourceIds ?? [],
      ...(input.degradation ? { degradation: input.degradation } : {}),
    },
  };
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
