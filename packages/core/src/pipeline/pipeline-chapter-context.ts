import { type BookConfig } from "../models/book.js";
import { type WriteChapterInput } from "../agents/writer.js";
import { createDiscoveryPlan, loadPersistedPlan, relativeToBookDir, savePersistedPlan } from "./persisted-governed-plan.js";
import { type LengthSpec, type LengthTelemetry } from "../models/length-governance.js";
import { ContinuityAuditor, type AuditResult } from "../agents/continuity.js";
import { type LengthLanguage } from "../utils/length-metrics.js";
import { type ContextPackage } from "../models/input-governance.js";
import { ComposerAgent, contextBudgetFromClient, type ComposeChapterOutput } from "../agents/composer.js";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PlannerAgent, type PlanChapterOutput } from "../agents/planner.js";
import { selectBookReferenceContext } from "../references/reference-context.js";
import { type WebhookEvent } from "../notify/webhook.js";
import { dispatchWebhookEvent } from "../notify/dispatcher.js";
import { type ChapterContextTraceSummary } from "./pipeline-contracts.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

// ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
export async function prepareWriteInput(runtime: PipelineExecutionContext, book: BookConfig, bookDir: string, chapterNumber: number, externalContext?: string, planningMode?:"memo"|"discovery"): Promise<Pick<WriteChapterInput, "externalContext" | "chapterIntent" | "chapterMemo" | "chapterIntentData" | "contextPackage"> & {
    readonly contextTrace?: ChapterContextTraceSummary;
  }> {
    const { plan, composed } = await createGovernedArtifacts(runtime,
      book,
      bookDir,
      chapterNumber,
      externalContext,
      { reuseExistingIntentWhenContextMissing: true,planningMode },
    );

    return {
      externalContext,
      chapterIntent: plan.intentMarkdown,
      chapterMemo: plan.memo,
      chapterIntentData: plan.intent,
      contextPackage: composed.contextPackage,
      contextTrace: {
        tracePath: relativeToBookDir(bookDir, composed.tracePath),
        selectedSources: [...composed.trace.selectedSources],
        protectedSources: [...composed.trace.contextTiers.protectedSources],
        compressibleSources: [...composed.trace.contextTiers.compressibleSources],
        tokenBudget: { ...composed.trace.tokenBudget },
        ...(composed.trace.retrieval ? {
          retrieval: {
            ...composed.trace.retrieval,
            candidates: composed.trace.retrieval.candidates.map((candidate) => ({ ...candidate })),
            ...(composed.trace.retrieval.semanticSelectedIds
              ? { semanticSelectedIds: [...composed.trace.retrieval.semanticSelectedIds] }
              : {}),
          },
        } : {}),
        ...(composed.trace.compression ? {
          compression: {
            ...composed.trace.compression,
            protectedSources: [...composed.trace.compression.protectedSources],
            compressedSources: [...composed.trace.compression.compressedSources],
          },
        } : {}),
      },
    };
  }

export function buildLengthTelemetry(runtime: PipelineExecutionContext, params: {
    lengthSpec: LengthSpec;
    writerCount: number;
    postReviseCount: number;
    finalCount: number;
    repairApplied: boolean;
  }): LengthTelemetry {
    return {
      target: params.lengthSpec.target,
      countingMode: params.lengthSpec.countingMode,
      writerCount: params.writerCount,
      postReviseCount: params.postReviseCount,
      finalCount: params.finalCount,
      repairApplied: params.repairApplied,
    };
  }

export async function collectReviewObservations(runtime: PipelineExecutionContext, params: {
    auditor: ContinuityAuditor;
    book: BookConfig;
    bookDir: string;
    chapterContent: string;
    chapterNumber: number;
    language: LengthLanguage;
    auditOptions: {
      temperature?: number;
      contextPackage: ContextPackage;
    };
  }): Promise<AuditResult> {
    const contextPackage = await withPreviousChapterContext(runtime,
      params.bookDir,
      params.chapterNumber,
      params.auditOptions.contextPackage,
    );
    const llmAudit = await params.auditor.auditChapter(
      params.bookDir,
      params.chapterContent,
      params.chapterNumber,
      params.book.genre,
      {
        language: params.language,
        contextPackage,
        ...(params.auditOptions.temperature === undefined ? {} : { temperature: params.auditOptions.temperature }),
      },
    );
    return {
      ...llmAudit,
      observations: llmAudit.observations,
      summary: llmAudit.summary,
      tokenUsage: llmAudit.tokenUsage,
    };
  }

export async function withPreviousChapterContext(runtime: PipelineExecutionContext, bookDir: string, chapterNumber: number, contextPackage: ContextPackage): Promise<ContextPackage> {
    if (chapterNumber <= 1) return contextPackage;
    const previousContent = await readChapterContent(runtime, bookDir, chapterNumber - 1);
    return {
      ...contextPackage,
      selectedContext: [
        ...contextPackage.selectedContext,
        {
          source: `runtime/previous_chapter#${chapterNumber - 1}`,
          reason: "Previous chapter text required for transition review.",
          excerpt: previousContent,
          protection: "protected",
        },
      ],
    };
  }

export async function prepareExistingChapterContext(runtime: PipelineExecutionContext, book:BookConfig, chapterNumber:number, chapterIntent:string, snapshot?:ContextPackage) {
    const contextPackage=snapshot ?? await new ComposerAgent(runtime.agentCtxFor('composer',book.id)).selectTaskContext({
      bookDir:runtime.state.bookDir(book.id),chapterNumber,goal:chapterIntent,language:book.language,
    });
    const rules=await readFile(join(runtime.state.bookDir(book.id),'story/book_rules.md'),'utf8');
    return {chapterIntent,contextPackage:{...contextPackage,selectedContext:[...contextPackage.selectedContext.filter(entry => entry.source !== "story/book_rules.md"),
      {source:'story/book_rules.md',reason:'Author constraints for the existing chapter.',excerpt:rules,protection:'protected' as const},
    ]}};
  }

export async function createGovernedArtifacts(runtime: PipelineExecutionContext, book: BookConfig, bookDir: string, chapterNumber: number, externalContext?: string, options?: {
      readonly reuseExistingIntentWhenContextMissing?: boolean;
      readonly planningMode?:"memo"|"discovery";
    }): Promise<{
    plan: PlanChapterOutput;
    composed: ComposeChapterOutput;
  }> {
    const plan = await resolveGovernedPlan(runtime, book, bookDir, chapterNumber, externalContext, options);
    const composerCtx = runtime.agentCtxFor("composer", book.id);
    const composer = new ComposerAgent(composerCtx);
    const composed = await composer.composeChapter({
      book,
      bookDir,
      chapterNumber,
      plan,
      authorRequest:externalContext,
      contextBudget: contextBudgetFromClient(runtime.resolveOverride("writer").client),
      referenceContextProvider: (request) => selectBookReferenceContext(
        runtime.config.projectRoot,
        book.id,
        request,
        (selectionRequest) => composer.selectReferenceSections(selectionRequest),
      ),
      onContextCompression: runtime.config.onContextCompression,
    });

    return { plan, composed };
  }

export async function resolveGovernedPlan(runtime: PipelineExecutionContext, book: BookConfig, bookDir: string, chapterNumber: number, externalContext?: string, options?: {
      readonly reuseExistingIntentWhenContextMissing?: boolean;
      readonly planningMode?:"memo"|"discovery";
    }): Promise<PlanChapterOutput> {
    if(options?.planningMode==="discovery"){
      return createDiscoveryPlan({bookDir,chapterNumber,language:book.language,instruction:externalContext});
    }
    if (
      options?.reuseExistingIntentWhenContextMissing &&
      (!externalContext || externalContext.trim().length === 0)
    ) {
      const persisted = await loadPersistedPlan(bookDir, chapterNumber);
      if (persisted && (options?.planningMode!=='memo'||persisted.memo.mode!=='discovery')) return persisted;
    }

    const planner = new PlannerAgent(runtime.agentCtxFor("planner", book.id));
    const plan = await planner.planChapter({
      book,
      bookDir,
      chapterNumber,
      externalContext,
    });
    // Persist in the new memo format so subsequent compose/write phases can
    // skip the planner LLM call when no new context is supplied.
    await savePersistedPlan(bookDir, plan);
    return plan;
  }

export async function emitWebhook(runtime: PipelineExecutionContext, event: WebhookEvent, bookId: string, chapterNumber?: number, data?: Record<string, unknown>): Promise<void> {
    if (!runtime.config.notifyChannels || runtime.config.notifyChannels.length === 0) return;
    await dispatchWebhookEvent(runtime.config.notifyChannels, {
      event,
      bookId,
      chapterNumber,
      timestamp: new Date().toISOString(),
      data,
    });
  }

export async function readChapterContent(runtime: PipelineExecutionContext, bookDir: string, chapterNumber: number): Promise<string> {
    const chaptersDir = join(bookDir, "chapters");
    const files = await readdir(chaptersDir);
    const paddedNum = String(chapterNumber).padStart(4, "0");
    const chapterFile = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
    if (!chapterFile) {
      throw new Error(`Chapter ${chapterNumber} file not found in ${chaptersDir}`);
    }
    const raw = await readFile(join(chaptersDir, chapterFile), "utf-8");
    // Strip the title line
    const lines = raw.split("\n");
    const contentStart = lines.findIndex((l, i) => i > 0 && l.trim().length > 0);
    return contentStart >= 0 ? lines.slice(contentStart).join("\n") : raw;
  }
