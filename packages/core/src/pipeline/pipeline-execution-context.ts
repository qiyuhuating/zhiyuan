import { StateManager } from "../state/manager.js";
import { createLLMClient, type LLMClient } from "../llm/provider.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { type ActivatedSkillGuidance } from "../agent/skill-tool.js";
import { mergeActivatedSkillGuidance } from "../skills/index.js";
import { type LengthLanguage } from "../utils/length-metrics.js";
import { type BookConfig } from "../models/book.js";
import { type LengthSpec } from "../models/length-governance.js";
import { type AgentLLMOverride } from "../models/project.js";
import { type AgentContext } from "../agents/base.js";
import { stat } from "node:fs/promises";
import { type PipelineConfig } from "./pipeline-contracts.js";

export class PipelineExecutionContext {
  readonly state: StateManager;

  readonly config: PipelineConfig;

  private readonly agentClients = new Map<string, LLMClient>();

  private readonly operationContext = new AsyncLocalStorage<{
    readonly signal?: AbortSignal;
    readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
    readonly workerSkills?: (agent: string) => ReadonlyArray<ActivatedSkillGuidance>;
  }>();

  constructor(config: PipelineConfig) {
    this.config = config;
    this.state = new StateManager(config.projectRoot);
  }

  async runWithAbortSignal<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.runWithAgentContext({ signal }, task);
  }

  async runWithAgentContext<T>(
    context: {
      readonly signal?: AbortSignal;
      readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
      readonly workerSkills?: (agent: string) => ReadonlyArray<ActivatedSkillGuidance>;
    },
    task: () => Promise<T>,
  ): Promise<T> {
    const current = this.operationContext.getStore();
    const merged = {
      signal: context.signal ?? current?.signal,
      activatedSkills: context.activatedSkills ?? current?.activatedSkills,
      workerSkills: context.workerSkills ?? current?.workerSkills,
    };
    merged.signal?.throwIfAborted();
    return this.operationContext.run(merged, async () => {
      merged.signal?.throwIfAborted();
      return task();
    });
  }

  currentAbortSignal(): AbortSignal | undefined {
    return this.operationContext.getStore()?.signal;
  }

  currentActivatedSkills(agent: string): ReadonlyArray<ActivatedSkillGuidance> | undefined {
    const context = this.operationContext.getStore();
    const selected = context?.workerSkills?.(agent) ?? [];
    return mergeActivatedSkillGuidance(selected, context?.activatedSkills ?? []);
  }

  throwIfOperationAborted(): void {
    this.currentAbortSignal()?.throwIfAborted();
  }

  localize(language: LengthLanguage, messages: { zh: string; en: string }): string {
    return language === "en" ? messages.en : messages.zh;
  }

  async resolveBookLanguage(
    book: Pick<BookConfig, "genre" | "language">,
  ): Promise<LengthLanguage> {
    if (book.language) {
      return book.language;
    }

    return book.language;
  }

  async resolveBookLanguageById(bookId: string): Promise<LengthLanguage> {
    const book = await this.state.loadBookConfig(bookId);
    return this.resolveBookLanguage(book);
  }

  languageFromLengthSpec(lengthSpec: Pick<LengthSpec, "countingMode">): LengthLanguage {
    return lengthSpec.countingMode === "en_words" ? "en" : "zh";
  }

  logStage(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.info(
      `${this.localize(language, { zh: "阶段：", en: "Stage: " })}${this.localize(language, message)}`,
    );
  }

  logInfo(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.info(this.localize(language, message));
  }

  logWarn(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.warn(this.localize(language, message));
  }

  resolveOverride(agentName: string): { model: string; client: LLMClient } {
    const configured = this.config.modelOverrides?.[agentName];
    if (!configured) {
      return { model: this.config.model, client: this.config.client };
    }
    const override: AgentLLMOverride = typeof configured === "string" ? { model: configured } : configured;
    const base = this.config.defaultLLMConfig;
    const baseUrl = override.baseUrl ?? base?.baseUrl;
    if (!baseUrl) {
      return { model: override.model, client: this.config.client };
    }
    const provider = override.provider ?? base?.provider ?? "custom";
    const stream = override.stream ?? base?.stream ?? true;
    const apiFormat = base?.apiFormat ?? "chat";
    const sameEndpoint = baseUrl === base?.baseUrl && provider === base?.provider;
    const cacheKey = JSON.stringify([
      provider, baseUrl, override.model, override.apiKeyEnv ?? null, stream, apiFormat,
    ]);
    let client = this.agentClients.get(cacheKey);
    if (!client) {
      const apiKey = override.apiKeyEnv
        ? process.env[override.apiKeyEnv] ?? ""
        : base?.apiKey ?? "";
      client = createLLMClient({
        ...(sameEndpoint ? base : undefined),
        provider,
        service: base?.service ?? "custom",
        configSource: base?.configSource ?? "env",
        baseUrl,
        apiKey,
        model: override.model,
        temperature: base?.temperature ?? 0.7,
        thinkingBudget: base?.thinkingBudget ?? 0,
        apiFormat,
        stream,
      });
      this.agentClients.set(cacheKey, client);
    }
    return { model: override.model, client };
  }

  agentCtxFor(agent: string, bookId?: string): AgentContext {
    const { model, client } = this.resolveOverride(agent);
    return {
      client,
      model,
      projectRoot: this.config.projectRoot,
      bookId,
      logger: this.config.logger?.child(agent),
      onStreamProgress: this.config.onStreamProgress,
      signal: this.currentAbortSignal(),
      activatedSkills: this.currentActivatedSkills(agent),
    };
  }

  public createAgentContext(agent: string, bookId?: string): AgentContext {
    return this.agentCtxFor(agent, bookId);
  }

  async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}
