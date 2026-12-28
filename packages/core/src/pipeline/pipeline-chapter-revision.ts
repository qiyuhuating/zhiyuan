import { DEFAULT_REVISE_MODE, type ReviseMode } from "../models/revision-mode.js";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { ContinuityAuditor, type AuditResult } from "../agents/continuity.js";
import { assertChapterLength, buildLengthSpec, chapterLengthDelivery, countChapterLength, resolveLengthCountingMode } from "../utils/length-metrics.js";
import { archiveChapterVersion, readChapterUserBrief } from "../state/chapter-workspace.js";
import { loadRuntimeStateSnapshotAtChapter } from "../state/runtime-state-store.js";
import { renderChapterSummariesProjection, renderCurrentStateProjection, renderHooksProjection } from "../state/state-projections.js";
import { readStoryFrame } from "../utils/outline-paths.js";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { runEditorialGate } from "./editorial-gate.js";
import { LiteraryAuditor, LiteraryBlindAuditor, createLiteraryBrief } from "../agents/literary-editor.js";
import { WriterAgent } from "../agents/writer.js";
import { reconcileChapterStateAfterReview, unresolvedStateObservation } from "./chapter-state-recovery.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { chapterDocumentBody, renderChapterDocument } from "../utils/chapter-document.js";
import { changedSourceRegion } from "../utils/source-text.js";
import { type ReviseResult } from "./pipeline-contracts.js";
import { buildLengthTelemetry, emitWebhook, prepareExistingChapterContext, readChapterContent } from "./pipeline-chapter-context.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

function mergeChapterRevisionInstructions(
  persistedBrief: string,
  currentInstruction?: string,
): string | undefined {
  const persisted = persistedBrief.trim();
  const current = currentInstruction?.trim() ?? "";
  if (!persisted) return current || undefined;
  if (!current || current === persisted) return persisted;
  return [
    "## Persisted chapter brief",
    persisted,
    "",
    "## Current revision instruction",
    current,
  ].join("\n");
}

/** Revise the latest (or specified) chapter from user direction and review observations. */
export async function reviseDraft(runtime: PipelineExecutionContext, bookId: string, chapterNumber?: number, mode: ReviseMode = DEFAULT_REVISE_MODE, externalContext?: string, editScope?:{readonly targetText?:string;readonly editorial?:boolean}): Promise<ReviseResult> {
    const releaseLock = await runtime.state.acquireBookLock(bookId);
    try {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, bookId);
      const book = await runtime.state.loadBookConfig(bookId);
      const bookDir = runtime.state.bookDir(bookId);
      const targetChapter = chapterNumber ?? (await runtime.state.getNextChapterNumber(bookId)) - 1;
      if (targetChapter < 1) {
        throw new Error(`No chapters to revise for "${bookId}"`);
      }

      const stageLanguage = await runtime.resolveBookLanguage(book);
      // Read the current review observations from the index.
      runtime.logStage(stageLanguage, {
        zh: `加载第${targetChapter}章修订上下文`,
        en: `loading revision context for chapter ${targetChapter}`,
      });
      const index = await runtime.state.loadChapterIndex(bookId);
      const chapterMeta = index.find((ch) => ch.number === targetChapter);
      if (!chapterMeta) {
        throw new Error(`Chapter ${targetChapter} not found in index`);
      }
      const latestChapter = index.length > 0
        ? Math.max(...index.map((chapter) => chapter.number))
        : targetChapter;
      const isLatestChapter = targetChapter === latestChapter;

      const content = await readChapterContent(runtime, bookDir, targetChapter);
      const auditor = new ContinuityAuditor(runtime.agentCtxFor("auditor", bookId));
      const language = book.language;
      const countingMode = resolveLengthCountingMode(language);
      const persistedChapterBrief = await readChapterUserBrief(bookDir, targetChapter);
      const effectiveExternalContext = mergeChapterRevisionInstructions(
        persistedChapterBrief,
        externalContext ?? runtime.config.externalContext,
      );
      const revisionIntent=effectiveExternalContext?.trim() || (language==='en'
        ? `Revise the existing chapter ${targetChapter} in ${mode} mode.`
        : `以 ${mode} 模式修订现有第${targetChapter}章。`);
      const reviseControlInput=await prepareExistingChapterContext(runtime, book,targetChapter,revisionIntent);
      const preRevision = {
        observations: effectiveExternalContext?.trim() || editScope?.targetText !== undefined
          ? [] : chapterMeta.observations.filter(observation=>observation.assessment==="issue"),
      };

      const chapterLengthTarget = chapterMeta.lengthTelemetry?.target ?? book.chapterWordCount;
      const lengthLanguage = chapterMeta.lengthTelemetry?.countingMode === "en_words"
        ? "en"
        : language;
      const lengthSpec = buildLengthSpec(
        chapterLengthTarget,
        lengthLanguage,
        book,
      );
      const baselineChapter = targetChapter - 1;
      const baselineSnapshot = await loadRuntimeStateSnapshotAtChapter({
        bookDir,
        chapterNumber: baselineChapter,
        language,
      }).catch((error) => {
        throw new Error(
          `Cannot revise chapter ${targetChapter} safely: baseline snapshot ${baselineChapter} is unavailable (${String(error)})`,
        );
      });
      const baselineState = renderCurrentStateProjection(baselineSnapshot.currentState, language);
      const baselineHooks = renderHooksProjection(baselineSnapshot.hooks, language);
      const [authorityStoryFrame, authorityBookRules] = await Promise.all([
        readStoryFrame(bookDir), readFile(join(bookDir, "story", "book_rules.md"), "utf-8"),
      ]);
      const authorityContext = {storyFrame:authorityStoryFrame,bookRules:authorityBookRules,
        chapterSummaries:renderChapterSummariesProjection(baselineSnapshot.chapterSummaries,language)};

      const reviser = new (await import("../agents/reviser.js")).ReviserAgent(runtime.agentCtxFor("reviser", bookId));
      runtime.logStage(stageLanguage, {
        zh: `修订第${targetChapter}章`,
        en: `revising chapter ${targetChapter}`,
      });
      let editorial:Awaited<ReturnType<typeof runEditorialGate>>|undefined;
      let reviseOutput;
      if(editScope?.editorial){
        if(!isLatestChapter)throw Object.assign(new Error("Automatic editorial adoption is restricted to the latest chapter until downstream state replay is available. Review earlier chapters and revise them explicitly."),{code:"EDITORIAL_UPSTREAM_REPLAY_REQUIRED"});
        if(editScope.targetText!==undefined)throw new Error("Editorial revision is a full-chapter operation; use spot-fix for a bound selection.");
        const styleGuide=await readFile(join(bookDir,"story","style_guide.md"),"utf8").catch(error=>{
          if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;return "";
        });
        const brief=createLiteraryBrief(book.genre,language,reviseControlInput.contextPackage,styleGuide);
        const editor=new LiteraryAuditor(runtime.agentCtxFor("literary-review",bookId));
        const blind=new LiteraryBlindAuditor(runtime.agentCtxFor("literary-blind-review",bookId));
        editorial=await runEditorialGate({
          chapterNumber:targetChapter,content,
          literary:text=>editor.review(targetChapter,text,brief),
          continuity:text=>auditor.auditChapter(bookDir,text,targetChapter,book.genre,{language,contextPackage:reviseControlInput.contextPackage,continuityOnly:true}),
          revise:(text,observations,structural)=>reviser.reviseChapter(bookDir,text,targetChapter,observations,structural?"rework":"spot-fix",book.genre,{language,chapterTitle:chapterMeta.title,contextPackage:reviseControlInput.contextPackage,lengthSpec}),
          compare:(original,revised)=>blind.compare(original,revised,brief),
        });
        assertChapterLength(editorial.content,lengthSpec);
        reviseOutput={revisedContent:editorial.content,tokenUsage:editorial.tokenUsage};
      }else{
        reviseOutput = await reviser.reviseChapter(
        bookDir,
        content,
        targetChapter,
        preRevision.observations,
        mode,
        book.genre,
        {
          language,
          chapterTitle:chapterMeta.title,
          targetText:editScope?.targetText,
          contextPackage: reviseControlInput.contextPackage,
          lengthSpec,
        },
      );

      }

      if (reviseOutput.revisedContent.length === 0) {
        throw new Error("Reviser returned empty content");
      }
      const revisedContent = reviseOutput.revisedContent;
      const changed = revisedContent !== content;
      const revisedCount = countChapterLength(revisedContent, lengthSpec.countingMode);
      const writer = new WriterAgent(runtime.agentCtxFor("writer", bookId));
      const stateValidator = new (await import("../agents/state-validator.js")).StateValidatorAgent(runtime.agentCtxFor("stateValidator", bookId));
      let settledRevision = await writer.settleChapterState({
        book,
        bookDir,
        chapterNumber: targetChapter,
        baselineChapter,
        title: chapterMeta.title,
        content: revisedContent,
        chapterIntent: reviseControlInput.chapterIntent,
        contextPackage: reviseControlInput.contextPackage,
      });
      let stateValidation = await stateValidator.validate(
        revisedContent,
        targetChapter,
        baselineState,
        settledRevision.updatedState,
        baselineHooks,
        settledRevision.updatedHooks,
        language,
        authorityContext,
      );
      if (!stateValidation.consistent || stateValidation.reconciliationRequired) {
        const recovery = await reconcileChapterStateAfterReview({
          writer,
          validator: stateValidator,
          book,
          bookDir,
          chapterNumber: targetChapter,
          baselineChapter,
          title: chapterMeta.title,
          content: revisedContent,
          reducedControlInput: {
            chapterIntent: reviseControlInput.chapterIntent,
            contextPackage: reviseControlInput.contextPackage,
          },
          oldState: baselineState,
          oldHooks: baselineHooks,
          originalValidation: stateValidation,
          authorityContext,
          language,
          logger: runtime.config.logger,
        });
        settledRevision = recovery.output;
        stateValidation = recovery.validation;
      }
      if(editorial&&(!stateValidation.consistent||stateValidation.reconciliationRequired||!settledRevision.runtimeStateApplied))throw Object.assign(new Error("Editorial candidate failed state settlement; original draft preserved."),{code:"CHAPTER_EDITORIAL_STATE_UNRESOLVED"});
      const postRevision:AuditResult = editorial?.review ?? {
        summary: language==="en"?"Revision saved; independent editorial review pending.":"修订已完成；独立审稿尚未进行。",
        observations:[],
      };
      const postRevisionObservations = [
        ...postRevision.observations,
        ...(stateValidation.observations.length > 0
          ? stateValidation.observations
          : !stateValidation.consistent || stateValidation.reconciliationRequired
            ? [unresolvedStateObservation(language)]
            : []),
      ];
      const revisionBaseCount = countChapterLength(content, lengthSpec.countingMode);
      const lengthTelemetry = buildLengthTelemetry(runtime, {
        lengthSpec,
        writerCount: revisionBaseCount,
        postReviseCount: revisedCount,
        finalCount: revisedCount,
        repairApplied: revisedContent !== content,
      });

      const remainingObservations = postRevisionObservations;

      // Save revised chapter file
      runtime.logStage(stageLanguage, {
        zh: `落盘第${targetChapter}章修订结果`,
        en: `persisting revision for chapter ${targetChapter}`,
      });
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const paddedNum = String(targetChapter).padStart(4, "0");
      const existingFile = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
      if (!existingFile) {
        throw new Error(`Chapter ${targetChapter} file not found in ${chaptersDir} (expected filename starting with ${paddedNum})`);
      }
      if (changed) await archiveChapterVersion(bookDir, targetChapter, content, "revision");
      const reviseLang = book.language;

      const downstreamRevisionNotice = language === "en"
        ? `Chapter ${targetChapter} changed; re-review this downstream chapter for continuity.`
        : `第${targetChapter}章已重写，请重新检查本章与前文的连续性。`;
      const updatedIndex = index.map((ch) => {
        if (ch.number === targetChapter) {
          return {
            ...ch,
            wordCount: revisedCount,
            updatedAt: new Date().toISOString(),
            observations: [...postRevisionObservations],
            provenance: "edited" as const,
            editorialStatus: editorial && stateValidation.consistent && !stateValidation.reconciliationRequired ? "passed" as const : "draft" as const,
            lengthTelemetry,
          };
        }
        if (ch.number > targetChapter) {
          return {
            ...ch,
            editorialStatus:"draft" as const,
            updatedAt: new Date().toISOString(),
            observations: [
              ...ch.observations.filter((observation) => observation.code !== "upstream-revision"),
              {
                code: "upstream-revision",
                summary: downstreamRevisionNotice,
                evidence: [],
              },
            ],
          };
        }
        return ch;
      });

      // Only the latest chapter owns current truth. Reworking an older chapter
      // invalidates its descendants, but must not rewind the live story state.
      if (isLatestChapter) {
        await writer.saveChapter(bookDir, settledRevision, reviseLang, updatedIndex);
      } else {
        await commitAtomicFileSet({
          rootDir: bookDir,
          writes: [
            {
              relativePath: join("chapters", existingFile),
              content: renderChapterDocument(targetChapter,chapterMeta.title,revisedContent,reviseLang),
            },
            {
              relativePath: join("chapters", "index.json"),
              content: `${JSON.stringify(updatedIndex, null, 2)}\n`,
            },
          ],
        });
      }

      // Re-snapshot
      runtime.logStage(stageLanguage, {
        zh: `更新第${targetChapter}章索引与快照`,
        en: `updating chapter index and snapshots for chapter ${targetChapter}`,
      });

      await emitWebhook(runtime, "revision-complete", bookId, targetChapter, {
        wordCount: revisedCount,
        observationCount: remainingObservations.length,
      });

      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: bookId, accept: true , acceptPaths: await changedWorkSourcePaths(runtime.config.projectRoot, bookId, sourceBefore) });
      return {
        chapterNumber: targetChapter,
        wordCount: revisedCount,
        changed,
        changedRegion:changedSourceRegion(chapterDocumentBody(content,targetChapter,chapterMeta.title,language),revisedContent),
        observations: remainingObservations,
        lengthTelemetry,
        ...(chapterLengthDelivery(revisedCount,lengthSpec)?{delivery:chapterLengthDelivery(revisedCount,lengthSpec)}:{}),
      };
    } finally {
      await releaseLock();
    }
  }
