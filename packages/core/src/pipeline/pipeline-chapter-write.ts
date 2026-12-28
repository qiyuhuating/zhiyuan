import { type AuditResult } from "../agents/continuity.js";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { draftBaselineHash, pendingDraftPaths, readPendingDraft, savePendingDraft } from "./pending-draft.js";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { loadRuntimeStateSnapshot, loadRuntimeStateSnapshotAtChapter } from "../state/runtime-state-store.js";
import { buildLengthSpec, chapterLengthDelivery, countChapterLength, formatLengthCount } from "../utils/length-metrics.js";
import { WriterAgent, type WriteChapterOutput } from "../agents/writer.js";
import { readStoryFrame } from "../utils/outline-paths.js";
import { renderChapterSummariesProjection, renderCurrentStateProjection, renderHooksProjection } from "../state/state-projections.js";
import { validateChapterTruthPersistence } from "./chapter-truth-validation.js";
import { reconcileChapterStateAfterReview, unresolvedStateObservation } from "./chapter-state-recovery.js";
import { persistChapterArtifacts } from "./chapter-persistence.js";
import { dispatchNotification } from "../notify/dispatcher.js";
import { type BookConfig } from "../models/book.js";
import { type ContextPackage } from "../models/input-governance.js";
import { type ChapterPipelineResult, type TokenUsageSummary, type WriteChaptersOptions } from "./pipeline-contracts.js";
import { reviewChaptersLocked } from "./pipeline-review.js";
import { buildLengthTelemetry, emitWebhook, prepareExistingChapterContext, prepareWriteInput, readChapterContent } from "./pipeline-chapter-context.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

// ---------------------------------------------------------------------------
  // Long-form production capability
  // ---------------------------------------------------------------------------
export async function writeNextChapter(runtime: PipelineExecutionContext, bookId: string, wordCount?: number, temperatureOverride?: number, externalContext?: string): Promise<ChapterPipelineResult> {
    runtime.throwIfOperationAborted();
    const releaseLock = await runtime.state.acquireBookLock(bookId);
    try {
      const result = await _writeNextChapterLocked(runtime,
        bookId,
        wordCount,
        temperatureOverride,
        externalContext ?? runtime.config.externalContext,
      );
      return result;
    } finally {
      await releaseLock();
    }
  }

export async function writeChapters(runtime: PipelineExecutionContext, bookId: string, chapterCount: number, options: WriteChaptersOptions = {}): Promise<ReadonlyArray<ChapterPipelineResult>> {
    if (!Number.isInteger(chapterCount) || chapterCount < 1) {
      throw new Error(`chapterCount must be a positive integer; received ${chapterCount}.`);
    }

    runtime.throwIfOperationAborted();
    const releaseLock = await runtime.state.acquireBookLock(bookId);
    try {
      if (options.startChapterNumber !== undefined) {
        const startChapterNumber = options.startChapterNumber;
        if (!Number.isInteger(startChapterNumber) || startChapterNumber < 1) {
          throw Object.assign(new Error("startChapterNumber must be a positive integer."), { code: "CHAPTER_WRITE_RANGE_INVALID" });
        }
        const nextChapterNumber = await runtime.state.getNextChapterNumber(bookId);
        if (startChapterNumber !== nextChapterNumber) {
          throw Object.assign(new Error("The requested chapter range does not begin at the next unwritten chapter."), {
            code: "CHAPTER_WRITE_RANGE_CONFLICT", workId: bookId,
            requestedRange: { startChapterNumber, endChapterNumber: startChapterNumber + chapterCount - 1 },
            nextChapterNumber,
            recovery: { action: "workspace__inspect_work", parameters: { workId: bookId },
              requestedRange: { startChapterNumber, endChapterNumber: startChapterNumber + chapterCount - 1 }, nextChapterNumber,
              reason: "Inspect the persisted chapters. Review, revise or export existing targets; write only the still-missing range authorized by the author." },
          });
        }
      }
      const results: ChapterPipelineResult[] = [];
      for (let index = 0; index < chapterCount; index += 1) {
        runtime.throwIfOperationAborted();
        const result = await _writeNextChapterLocked(runtime,
          bookId,
          options.wordCount,
          options.temperatureOverride,
          options.externalContext ?? runtime.config.externalContext,
          options.planningMode,
        );
        results.push(result);
        options.onChapterComplete?.(result, results.length, chapterCount);
      }
      return results;
    } finally {
      await releaseLock();
    }
  }

export async function resyncChapterStateAndAudit(runtime: PipelineExecutionContext, bookId: string, chapterNumber?: number, options: { readonly allowNewHooks?: boolean } = {}): Promise<{
    readonly chapter: ChapterPipelineResult;
    readonly audit: AuditResult & { readonly chapterNumber: number };
  }> {
    const releaseLock = await runtime.state.acquireBookLock(bookId);
    try {
      const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, bookId);
      const chapter = await _resyncChapterArtifactsLocked(runtime, bookId, chapterNumber, options);
      const audit = (await reviewChaptersLocked(runtime, bookId, chapter.chapterNumber, 1)).chapters[0]!;
      await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:bookId,accept:true,
        acceptPaths:await changedWorkSourcePaths(runtime.config.projectRoot,bookId,sourceBefore)});
      return { chapter, audit };
    } finally {
      await releaseLock();
    }
  }

export async function _writeNextChapterLocked(runtime: PipelineExecutionContext, bookId: string, wordCount?: number, temperatureOverride?: number, externalContext?: string, planningMode?:"memo"|"discovery"): Promise<ChapterPipelineResult> {
    const bookDir = runtime.state.bookDir(bookId);
    if (!await runtime.state.isCompleteBookDirectory(bookDir)) {
      throw Object.assign(new Error(`Work "${bookId}" is not ready for chapter writing. Complete or recover its foundation first.`), {
        code: "WORK_NOT_READY", workId: bookId, recoveryAction: "revise_foundation",
      });
    }
    const chapterNumber = await runtime.state.getNextChapterNumber(bookId);
    const paddedChapter = String(chapterNumber).padStart(4, "0");
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, bookId);
    let result:ChapterPipelineResult;
    try{
      result=await _executeNextChapterLocked(runtime, bookId,wordCount,temperatureOverride,externalContext,planningMode);
    }catch(error){
      if(error instanceof Error&&"code" in error&&error.code==="PENDING_DRAFT_CONFLICT")throw error;
      const pending=await readPendingDraft(bookDir,chapterNumber);
      if(!pending)throw error;
      const paths=pendingDraftPaths(chapterNumber);
      // A pending manuscript is a readable artifact, not an accepted chapter
      // or a source of authoritative story state.
      await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:bookId,accept:true,
        acceptPaths:["source/"+paths.manuscript.replaceAll("\\","/")]});
      throw Object.assign(new Error("The manuscript is saved; memory settlement is pending. Retry the same chapter to resume without rewriting. "+String(error),{cause:error}),{
        code:"CHAPTER_DRAFT_SETTLEMENT_PENDING",workId:bookId,chapterNumber,
        draftPath:join(bookDir,paths.manuscript),recoveryAction:"write_chapters",
        ...(error instanceof Error&&"code" in error?{settlementErrorCode:error.code}:{}),
      });
    }
    const chapterFile = (await readdir(join(bookDir, "chapters")))
      .find((file) => file.startsWith(`${paddedChapter}_`) && file.endsWith(".md"));
    if (!chapterFile) {
      throw new Error(`Chapter ${chapterNumber} completed without a persisted chapter artifact.`);
    }
    // Publish at the same chapter boundary as native progress. A later model
    // failure in this batch must not hide already completed chapters from Work readers.
    await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:bookId,accept:true,
      acceptPaths:await changedWorkSourcePaths(runtime.config.projectRoot,bookId,sourceBefore)});
    return result;
  }

export async function _executeNextChapterLocked(runtime: PipelineExecutionContext, bookId: string, wordCount?: number, temperatureOverride?: number, externalContext?: string, planningMode?:"memo"|"discovery"): Promise<ChapterPipelineResult> {
    runtime.throwIfOperationAborted();
    await runtime.state.ensureControlDocuments(bookId);
    const book = await runtime.state.loadBookConfig(bookId);
    const bookDir = runtime.state.bookDir(bookId);
    const chapterNumber = await runtime.state.getNextChapterNumber(bookId);
    const stageLanguage = await runtime.resolveBookLanguage(book);
    runtime.logStage(stageLanguage, { zh: "准备章节输入", en: "preparing chapter inputs" });
    const pending=await readPendingDraft(bookDir,chapterNumber);
    if(pending){
      const baseline=await loadRuntimeStateSnapshot(bookDir);
      if(pending.baselineHash!==draftBaselineHash(baseline)||pending.language!==book.language||
        (externalContext?.trim()&&externalContext.trim()!==pending.externalContext?.trim())||
        (wordCount!==undefined&&wordCount!==pending.lengthSpec.target)){
        throw Object.assign(Error("Pending draft exists. Its original instruction, length and baseline must be preserved when resuming."),{code:"PENDING_DRAFT_CONFLICT"});
      }
    }
    const writeInput = pending?{
      externalContext:pending.externalContext,chapterIntent:pending.chapterIntent,chapterMemo:pending.chapterMemo,
      chapterIntentData:pending.chapterIntentData,contextPackage:pending.contextPackage,contextTrace:undefined,
    }:await prepareWriteInput(runtime, book,bookDir,chapterNumber,externalContext,planningMode);
    const reducedControlInput = {
      chapterIntent: writeInput.chapterIntent,
      chapterMemo: writeInput.chapterMemo,
      chapterIntentData: writeInput.chapterIntentData,
      contextPackage: writeInput.contextPackage,
    };
    const pipelineLang = book.language;
    const lengthSpec = pending?.lengthSpec??buildLengthSpec(wordCount ?? book.chapterWordCount,pipelineLang,book);
    // 1. Write chapter
    const writer = new WriterAgent(runtime.agentCtxFor("writer", bookId));
    runtime.logStage(stageLanguage, { zh: "撰写章节草稿", en: "writing chapter draft" });
    const output = pending?await writer.settleChapterState({
      book,bookDir,chapterNumber,title:pending.title,content:pending.content,
      chapterIntent:pending.chapterIntent,contextPackage:pending.contextPackage,
    }):await writer.writeChapter({
      book,
      bookDir,
      chapterNumber,
      ...writeInput,
      lengthSpec,
      checkpointDraft:async draft=>savePendingDraft(bookDir,{
        version:1,chapterNumber,baselineHash:draftBaselineHash(draft.baseline),language:book.language,
        title:draft.title,content:draft.content,tokenUsage:draft.tokenUsage,
        externalContext:writeInput.externalContext,chapterIntent:writeInput.chapterIntent,
        chapterMemo:writeInput.chapterMemo,chapterIntentData:writeInput.chapterIntentData,
        contextPackage:writeInput.contextPackage,lengthSpec,
      }),
      ...(wordCount ? { wordCountOverride: wordCount } : {}),
      ...(temperatureOverride ? { temperatureOverride } : {}),
    });
    runtime.throwIfOperationAborted();
    const finalDraftCount = countChapterLength(output.content, lengthSpec.countingMode);
    const writerCount=output.draftWordCount??finalDraftCount;

    // Token usage accumulator
    let totalUsage: TokenUsageSummary = addUsage(output.tokenUsage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },pending?.tokenUsage);
    assertChapterContentNotEmpty(runtime, output.content,chapterNumber,"draft generation");
    let finalContent=output.content;
    let finalWordCount=finalDraftCount;
    let auditResult:AuditResult={
      summary:pipelineLang==="en"?"Draft saved; independent literary and continuity review pending.":"初稿已生成；独立文学与连续性审稿尚未进行。",
      observations:[],
    };

    runtime.throwIfOperationAborted();
    // 4. Save the final chapter and truth files from a single persistence source
    runtime.logStage(stageLanguage, { zh: "落盘最终章节", en: "persisting final chapter" });
    runtime.logStage(stageLanguage, { zh: "生成最终真相文件", en: "rebuilding final truth files" });
    let persistenceOutput = await buildPersistenceOutput(runtime,
      bookId,
      book,
      bookDir,
      chapterNumber,
      output,
      finalContent,
      lengthSpec.countingMode,
      reducedControlInput,
    );
    finalWordCount = persistenceOutput.wordCount;
    const lengthTelemetry = buildLengthTelemetry(runtime, {
      lengthSpec,
      writerCount,
      postReviseCount: 0,
      finalCount: finalWordCount,
      repairApplied: false,
    });

    // 4.1 Validate settler output before writing
    runtime.logStage(stageLanguage, { zh: "校验真相文件变更", en: "validating truth file updates" });
    const storyDir = join(bookDir, "story");
    const [runtimeSnapshot, authorityStoryFrame, authorityBookRules] = await Promise.all([
      loadRuntimeStateSnapshot(bookDir),
      readStoryFrame(bookDir),
      readFile(join(storyDir, "book_rules.md"), "utf-8"),
    ]);
    const oldState = renderCurrentStateProjection(runtimeSnapshot.currentState, pipelineLang);
    const oldHooks = renderHooksProjection(runtimeSnapshot.hooks, pipelineLang);
    const authorityChapterSummaries = renderChapterSummariesProjection(runtimeSnapshot.chapterSummaries, pipelineLang);
    const validator = new (await import("../agents/state-validator.js")).StateValidatorAgent(runtime.agentCtxFor("state-validator", bookId));
    const truthValidation = await validateChapterTruthPersistence({
      writer,
      validator,
      book,
      bookDir,
      chapterNumber,
      title: persistenceOutput.title,
      content: finalContent,
      persistenceOutput,
      previousTruth: {
        oldState,
        oldHooks,
      },
      authorityContext: {
        storyFrame: authorityStoryFrame,
        bookRules: authorityBookRules,
        chapterSummaries: authorityChapterSummaries,
      },
      reducedControlInput,
      language: pipelineLang,
      logWarn: (message) => runtime.logWarn(pipelineLang, message),
      logger: runtime.config.logger,
    });
    runtime.throwIfOperationAborted();
    totalUsage = addUsage(totalUsage, truthValidation.tokenUsage);
    persistenceOutput = truthValidation.persistenceOutput;
    if (!truthValidation.validation.consistent || truthValidation.validation.reconciliationRequired || !persistenceOutput.runtimeStateApplied) {
      throw Object.assign(new Error("Draft memory settlement could not be verified; chapter not committed."),{
        code:"CHAPTER_DRAFT_STATE_UNRESOLVED",
        observations:truthValidation.validation.observations.length?truthValidation.validation.observations:[unresolvedStateObservation(pipelineLang)],
      });
    }

    await persistChapterArtifacts({
      chapterNumber,
      chapterTitle: persistenceOutput.title,
      auditResult,
      editorialStatus:"draft",
      finalWordCount,
      lengthTelemetry,
      tokenUsage: totalUsage,
      loadChapterIndex: () => runtime.state.loadChapterIndex(bookId),
      saveChapter: (index) => writer.saveChapter(bookDir, persistenceOutput, pipelineLang, index,Object.values(pendingDraftPaths(chapterNumber))),
      markBookActiveIfNeeded: () => markBookActiveIfNeeded(runtime, bookId),
    });

    // 6. Send notification
    if (runtime.config.notifyChannels && runtime.config.notifyChannels.length > 0) {
      const chapterLength = formatLengthCount(finalWordCount, lengthSpec.countingMode);
      await dispatchNotification(runtime.config.notifyChannels, {
        title: `${book.title} 第${chapterNumber}章`,
        body: [
          `**${persistenceOutput.title}** | ${chapterLength}`,
          auditResult.summary,
          ...auditResult.observations.map((observation) => `- ${observation.code}: ${observation.summary}`),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }

    await emitWebhook(runtime, "pipeline-complete", bookId, chapterNumber, {
      title: persistenceOutput.title,
      wordCount: finalWordCount,
      observationCount: auditResult.observations.length,
    });

    return {
      chapterNumber,
      title: persistenceOutput.title,
      wordCount: finalWordCount,
      review: auditResult,
      editorialStatus:"draft",
      lengthTelemetry,
      ...(chapterLengthDelivery(finalWordCount,lengthSpec)?{delivery:chapterLengthDelivery(finalWordCount,lengthSpec)}:{}),
      tokenUsage: totalUsage,
      ...(writeInput.contextTrace ? { contextTrace: writeInput.contextTrace } : {}),
    };
  }

export async function _resyncChapterArtifactsLocked(runtime: PipelineExecutionContext, bookId: string, chapterNumber?: number, options: { readonly allowNewHooks?: boolean } = {}): Promise<ChapterPipelineResult> {
    const book = await runtime.state.loadBookConfig(bookId);
    const bookDir = runtime.state.bookDir(bookId);
    const stageLanguage = await runtime.resolveBookLanguage(book);
    const index = [...(await runtime.state.loadChapterIndex(bookId))];
    if (index.length === 0) {
      throw new Error(`Book "${bookId}" has no persisted chapters to sync.`);
    }

    const targetChapter = chapterNumber ?? index[index.length - 1]!.number;
    const targetIndex = index.findIndex((chapter) => chapter.number === targetChapter);
    if (targetIndex < 0) {
      throw new Error(`Chapter ${targetChapter} not found in "${bookId}".`);
    }

    const targetMeta = index[targetIndex]!;
    const latestChapter = Math.max(...index.map((chapter) => chapter.number));
    if (targetChapter !== latestChapter) {
      throw new Error(`Only the latest persisted chapter can be synced safely (latest is ${latestChapter}).`);
    }

    runtime.logStage(stageLanguage, { zh: "根据已编辑正文同步真相文件与索引", en: "syncing truth files and indexes from edited chapter body" });
    const pipelineLang = book.language;
    const content = await readChapterContent(runtime, bookDir, targetChapter);
    const baselineChapter = targetChapter - 1;
    const baselineSnapshot = await loadRuntimeStateSnapshotAtChapter({
      bookDir,
      chapterNumber: baselineChapter,
      language: pipelineLang,
    }).catch((error) => {
      throw new Error(
        `Cannot sync chapter ${targetChapter} safely: baseline snapshot ${baselineChapter} is unavailable (${String(error)})`,
      );
    });
    const oldState = renderCurrentStateProjection(baselineSnapshot.currentState, pipelineLang);
    const oldHooks = renderHooksProjection(baselineSnapshot.hooks, pipelineLang);
    const [authorityStoryFrame, authorityBookRules] = await Promise.all([
      readStoryFrame(bookDir), readFile(join(bookDir, "story", "book_rules.md"), "utf-8"),
    ]);
    const authorityContext = {storyFrame:authorityStoryFrame,bookRules:authorityBookRules,
      chapterSummaries:renderChapterSummariesProjection(baselineSnapshot.chapterSummaries,pipelineLang)};

    const reducedControlInput = await prepareExistingChapterContext(runtime, book,targetChapter,
      runtime.config.externalContext ?? (pipelineLang==='en'?`Reconstruct facts from existing chapter ${targetChapter}, preserving its prose.`:`根据现有第${targetChapter}章重建事实，保持正文。`));

    const writer = new WriterAgent(runtime.agentCtxFor("writer", bookId));
    let syncedOutput = await writer.settleChapterState({
      book,
      bookDir,
      chapterNumber: targetChapter,
      baselineChapter,
      allowNewHooks: options.allowNewHooks,
      title: targetMeta.title,
      content,
      chapterIntent: reducedControlInput.chapterIntent,
      contextPackage: reducedControlInput.contextPackage,
      allowReapply: true,
    });
    const validator = new (await import("../agents/state-validator.js")).StateValidatorAgent(runtime.agentCtxFor("state-validator", bookId));
    let validation = await validator.validate(
      content,
      targetChapter,
      oldState,
      syncedOutput.updatedState,
      oldHooks,
      syncedOutput.updatedHooks,
      pipelineLang,
      authorityContext,
    );

    if (!validation.consistent) {
      const recovery = await reconcileChapterStateAfterReview({
        writer,
        validator,
        book,
        bookDir,
        chapterNumber: targetChapter,
        baselineChapter,
        allowNewHooks: options.allowNewHooks,
        title: targetMeta.title,
        content,
        reducedControlInput: {
          chapterIntent: reducedControlInput.chapterIntent,
          contextPackage: reducedControlInput.contextPackage,
        },
        oldState,
        oldHooks,
        originalValidation: validation,
        authorityContext,
        language: pipelineLang,
        logWarn: (message) => runtime.logWarn(pipelineLang, message),
        logger: runtime.config.logger,
      });
      if (recovery.kind !== "reconciled") {
        throw new Error(
          recovery.observations[0]?.summary
            ?? `Chapter sync still failed for chapter ${targetChapter}.`,
        );
      }
      syncedOutput = recovery.output;
      validation = recovery.validation;
    }

    if (!validation.consistent) {
      throw new Error(`Chapter sync still failed for chapter ${targetChapter}.`);
    }

    index[targetIndex] = {
      ...targetMeta,
      updatedAt: new Date().toISOString(),
      observations: targetMeta.observations.filter((observation) => observation.code !== "state-sync-required"),
    };
    await writer.saveChapter(bookDir, syncedOutput, pipelineLang, index);
    return {
      chapterNumber: targetChapter,
      title: targetMeta.title,
      wordCount: targetMeta.wordCount,
      review: {
        observations: [],
        summary: "chapter truth/state resynced from edited body",
      },
      lengthTelemetry: targetMeta.lengthTelemetry,
      tokenUsage: targetMeta.tokenUsage,
    };
  }

export function addUsage(a: TokenUsageSummary, b?: { readonly promptTokens: number; readonly completionTokens: number; readonly totalTokens: number }): TokenUsageSummary {
    if (!b) return a;
    return {
      promptTokens: a.promptTokens + b.promptTokens,
      completionTokens: a.completionTokens + b.completionTokens,
      totalTokens: a.totalTokens + b.totalTokens,
    };
  }

export async function buildPersistenceOutput(runtime: PipelineExecutionContext, bookId: string, book: BookConfig, bookDir: string, chapterNumber: number, output: WriteChapterOutput, finalContent: string, countingMode: Parameters<typeof countChapterLength>[1], reducedControlInput: {
      chapterIntent: string;
      contextPackage: ContextPackage;
    }): Promise<WriteChapterOutput> {
    if (finalContent === output.content) {
      return output;
    }

    const writer = new WriterAgent(runtime.agentCtxFor("writer", bookId));
    const analyzed = await writer.settleChapterState({
      book,
      bookDir,
      chapterNumber,
      content: finalContent,
      title: output.title,
      chapterIntent: reducedControlInput.chapterIntent,
      contextPackage: reducedControlInput.contextPackage,
    });

    return {
      ...analyzed,
      content: finalContent,
      wordCount: countChapterLength(finalContent, countingMode),
      tokenUsage: output.tokenUsage,
    };
  }

export function assertChapterContentNotEmpty(runtime: PipelineExecutionContext, content: string, chapterNumber: number, stage: string): void {
    if (content.trim().length > 0) return;
    throw new Error(`Chapter ${chapterNumber} has empty chapter content after ${stage}`);
  }

export async function markBookActiveIfNeeded(runtime: PipelineExecutionContext, bookId: string): Promise<void> {
    const book = await runtime.state.loadBookConfig(bookId);
    if (book.status !== "outlining") return;

    await runtime.state.saveBookConfig(bookId, {
      ...book,
      status: "active",
      updatedAt: new Date().toISOString(),
    });
  }
