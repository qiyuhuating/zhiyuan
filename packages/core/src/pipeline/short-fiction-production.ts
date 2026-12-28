import { join } from "node:path";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { withWorkMutationScope } from "../utils/work-mutation-scope.js";
import { StateManager } from "../state/manager.js";
import { readShortProductionState, shortInputHash, type ShortProductionState, writeShortProductionState } from "./short-production-state.js";
import { SHORT_FICTION_DEFAULT_CHAPTERS, SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER, ShortFictionDraftReviewerAgent, ShortFictionOutlineAgent, ShortFictionPackagingAgent, ShortFictionWriterAgent, findIncompleteShortFictionChapters, measureShortFictionDraft, type ShortFictionBatchDraft, type ShortFictionSalesPackage, validateShortFictionDraftForFinal } from "../agents/short-fiction.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { readFile, rm } from "node:fs/promises";
import { safeChildPath } from "../utils/path-safety.js";
import { toPosixPath as projectPath } from "../utils/posix-path.js";
import { type Observation } from "../models/observation.js";
import { createHash } from "node:crypto";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { type ShortFictionRunOptions, type ShortFictionRunResult, type ShortProductionStage, type ShortProductionStageResult } from "./short-fiction-contracts.js";
import { ensureShortWork, positiveInteger, projectFileExists, safeSegment, shortManuscriptPaths, shortWorkBaseDir, slugify, tryReadProjectText, tryReadShortFictionDraft, writeDraftArtifacts, writeFinalArtifacts, writePackageArtifacts, writeText } from "./short-fiction-artifacts.js";
import { SHORT_DELIVERY_CONTRACT_CODES, buildShortRunResult, loadCompletedShortRun, renderShortFictionReview, shortDraftMinimum, shortDraftRecoveryError, shortReviewRequestHash } from "./short-fiction-delivery.js";
import { generateCoverArtifact } from "./short-fiction-cover.js";

const SHORT_FICTION_DRAFT_COMPLETION_ATTEMPTS = 3;

export async function runShortFictionProduction(
  options: ShortFictionRunOptions,
): Promise<ShortFictionRunResult> {
  const root = options.projectRoot;
  const providedStoryId = options.storyId
    ? safeSegment(options.storyId)
    : options.title?.trim()
      ? safeSegment(slugify(options.title))
      : undefined;

  const execute = async () => {
  if (providedStoryId) {
    const completed = await loadCompletedShortRun(root, providedStoryId, options);
    if (completed) return completed;
  }

  try {
    return await produceShort(options, root, providedStoryId);
  } catch (error) {
    if (providedStoryId && await projectFileExists(root, join("works", providedStoryId, "work.json"))) {
      try {
        await syncWorkSourceArtifacts({ projectRoot: root, workId: providedStoryId, accept: false });
      } catch (syncError) {
        throw new AggregateError([error, syncError], `Short-fiction production failed and candidate artifacts could not be recorded for ${providedStoryId}`);
      }
    }
    throw providedStoryId&&!options.signal?.aborted
      ? await shortDraftRecoveryError(error,{...options,storyId:providedStoryId}) : error;
  }
  };
  return providedStoryId ? withWorkMutationScope(root, providedStoryId, () => new StateManager(root).acquireBookLock(providedStoryId), execute) : execute();
}

export async function runShortFictionStage(options: ShortFictionRunOptions & { readonly storyId: string; readonly stage: ShortProductionStage }): Promise<ShortProductionStageResult> {
  const base = shortWorkBaseDir(safeSegment(options.storyId));
  if (options.stage !== "outline" && !(await projectFileExists(options.projectRoot, join(base, "outline", "v001.md")))) throw Object.assign(new Error("Create the outline first"), { code: "SHORT_OUTLINE_REQUIRED" });
  if (["review", "package"].includes(options.stage) && !(await projectFileExists(options.projectRoot, join(base, "final", "short-story.json")))) throw Object.assign(new Error("A complete manuscript is required"), { code: "SHORT_MANUSCRIPT_REQUIRED" });
  const state = await readShortProductionState(options.projectRoot, base);
  try {
    return await produceShort({ ...options, chapterCount: options.chapterCount ?? state?.target?.chapterCount, charsPerChapter: options.charsPerChapter ?? state?.target?.charsPerChapter, maxChapterLength: options.maxChapterLength ?? state?.target?.maxChapterLength, language: state?.target?.language ?? options.language, cover: false, retryStages: options.stage === "review" ? ["review"] : options.stage === "package" ? ["package"] : [] }, options.projectRoot, options.storyId, undefined, options.stage);
  } catch (error) {
    if (options.stage !== "draft" || options.signal?.aborted) throw error;
    throw await shortDraftRecoveryError(error,options);
  }
}

export async function produceShort(options: ShortFictionRunOptions, root: string, providedStoryId: string | undefined, revisedDraft?: ShortFictionBatchDraft): Promise<ShortFictionRunResult>;

export async function produceShort(options: ShortFictionRunOptions, root: string, providedStoryId: string | undefined, revisedDraft: ShortFictionBatchDraft | undefined, stopAfter: ShortProductionStage): Promise<ShortProductionStageResult>;

export async function produceShort(
  options: ShortFictionRunOptions,
  root: string,
  providedStoryId: string | undefined,
  revisedDraft?: ShortFictionBatchDraft,
  stopAfter?: ShortProductionStage,
): Promise<ShortFictionRunResult | ShortProductionStageResult> {
  const savedTarget=providedStoryId?(await readShortProductionState(root,shortWorkBaseDir(providedStoryId)))?.target:undefined;
  options={...options,title:options.title??savedTarget?.title,minChapterLength:options.minChapterLength??savedTarget?.minChapterLength,openingHookChars:options.openingHookChars??savedTarget?.openingHookChars,maxChapterLength:options.maxChapterLength??savedTarget?.maxChapterLength,chapterCount:options.chapterCount??savedTarget?.chapterCount,charsPerChapter:options.charsPerChapter??savedTarget?.charsPerChapter};
  const language = options.language ?? "zh";
  let minimum = shortDraftMinimum(options);
  const chapterCount = positiveInteger(options.chapterCount, SHORT_FICTION_DEFAULT_CHAPTERS, "chapterCount");
  const charsPerChapter = language === "en"
    ? positiveInteger(options.charsPerChapter, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER, "charsPerChapter")
    : positiveInteger(options.charsPerChapter, SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, "charsPerChapter");

  // Resume the current outline from disk when this Work already exists.
  const resumedOutline = providedStoryId
    ? await tryReadProjectText(root, join(shortWorkBaseDir(providedStoryId), "outline", "v001.md"))
    : undefined;

  let outlineMarkdown: string;
  let storyId: string;
  let baseDir: string;
  let workTitle: string;
  let sourceBefore: ReadonlyMap<string, string>;
  if (providedStoryId && resumedOutline?.trim()) {
    storyId = providedStoryId;
    baseDir = shortWorkBaseDir(storyId);
    sourceBefore = await captureWorkSourceState(root, storyId);
    outlineMarkdown = resumedOutline;
    await ensureShortWork(root, storyId, options.title?.trim() || storyId, language);
    workTitle = options.title?.trim() || (await loadWorkManifest(root, storyId)).title;
    options.onProgress?.("Resuming from existing outline (skipping outline stages)...");
  } else {
    options.onProgress?.("Creating short fiction outline...");
    const outlineAgent = new ShortFictionOutlineAgent(options.runtimes.planner);
    const outlineV1 = await outlineAgent.createOutline({
      title: options.title,
      direction: options.direction,
      chapterCount,
      charsPerChapter,
      reference: options.reference,
      language,
    });

    storyId = providedStoryId ?? safeSegment(slugify(outlineV1.storyTitle || options.direction));
    baseDir = shortWorkBaseDir(storyId);
    sourceBefore = await captureWorkSourceState(root, storyId);
    workTitle = options.title?.trim() || outlineV1.storyTitle || storyId;
    await ensureShortWork(root, storyId, workTitle, language);
    await writeText(root, join(baseDir, "outline", "v001.md"), outlineV1.rawContent);
    outlineMarkdown = await readFile(safeChildPath(root, join(baseDir, "outline", "v001.md")), "utf8");
  }
  const previousState = await readShortProductionState(root, baseDir);
  options={...options,title:workTitle};
  minimum={...minimum,title:workTitle};
  let productionState: ShortProductionState = {
    version: 2, target: { title:workTitle,chapterCount, charsPerChapter, minChapterLength:minimum.minChapterLength,maxChapterLength: options.maxChapterLength,openingHookChars:options.openingHookChars, language }, intent: previousState?.intent ?? (options.revisionRequest ? "" : options.direction),
    revisionRequest: stopAfter === "package" ? previousState?.revisionRequest : options.revisionRequest,
    reviewScope: stopAfter === "review" || options.reviewScope!==undefined || options.retryStages?.includes("review") ? options.reviewScope ?? "whole-story" : previousState?.reviewScope,
    stages: previousState?.stages ?? {},
  };
  await writeShortProductionState(root, baseDir, productionState);
  await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: false });

  const stageResult = async (stage: ShortProductionStage, paths: string[]): Promise<ShortProductionStageResult> => {
    if(stage!=='outline')await refreshDelivery();
    const acceptPaths = stage === "review"
      ? ["source/reviews/draft-v001.md", "source/reviews/draft-warning.md", "source/production-state.json"]
      : stage === "package"
      ? ["source/final/sales-package.json", "source/final/sales-package.md", "source/final/cover-prompt.md", "source/reviews/package-warning.md", "source/production-state.json"]
      : stage === "draft" ? [...shortManuscriptPaths(finalDraft), ...await changedWorkSourcePaths(root, storyId, sourceBefore)] : [];
    await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: stage !== "outline", acceptPaths, title: stage === "outline" ? workTitle : finalDraft.storyTitle });
    const stageStatus = (stage === "review" || stage === "package") && productionState.stages[stage]?.status === "failed" ? "failed" : "completed";
    return { storyId, stage, stageStatus, delivery:productionState.delivery,observations: [...Object.values(productionState.stages).flatMap(item => item?.observations ?? []),...(productionState.delivery?.observations??[]).filter(o=>SHORT_DELIVERY_CONTRACT_CODES.has(o.code))], artifactPaths: paths.map(path => projectPath(join(baseDir, path))) };
  };
  if (stopAfter === "outline") return stageResult("outline", ["outline/v001.md"]);
  let finalDraft: ShortFictionBatchDraft;
  let draftReviewObservations: ReadonlyArray<Observation> = [];
  let draftReviewWarning: string | undefined;
  let packageWarning: string | undefined;
  let salesPackage: ShortFictionSalesPackage | undefined;
  async function refreshDelivery(){
    const inputHash=shortInputHash({draft:finalDraft,outline:outlineMarkdown,intent:productionState.intent});
    if(productionState.stages.review && productionState.stages.review.inputHash!==inputHash){
      const {review: _stale, ...stages}=productionState.stages;
      productionState={...productionState,stages};
    }
    const review=productionState.stages.review;
    const verified=review?.status==='completed'&&review.inputHash===inputHash;
    const lengthIssues:Observation[]=findIncompleteShortFictionChapters(finalDraft,minimum).map(number=>({
      code:'SHORT_CHAPTER_CONTRACT',category:'quality',assessment:'issue',scope:`chapter:${number}`,targetHash:inputHash,
      summary:`Chapter ${number} does not satisfy the configured manuscript length or text contract.`,evidence:[projectPath(join(baseDir,'final','chapters',String(number).padStart(4,'0')+'.md'))],
    }));
    const measurements=measureShortFictionDraft(finalDraft,language);
    const {openingHookLength}=measurements;
    const contractIssues:Observation[]=[...lengthIssues];
    if(finalDraft.storyTitle!==workTitle)contractIssues.push({code:"SHORT_TITLE_MISMATCH",category:"quality",assessment:"issue",targetHash:inputHash,summary:"The manuscript title differs from the confirmed title.",evidence:[projectPath(join(baseDir,"final","short-story.json"))]});
    if(options.openingHookChars&&(openingHookLength<Math.floor(options.openingHookChars*0.75)||openingHookLength>Math.ceil(options.openingHookChars*1.25)))contractIssues.push({code:"SHORT_OPENING_HOOK_CONTRACT",category:"quality",assessment:"issue",targetHash:inputHash,summary:"The independent opening scene does not satisfy the requested length.",evidence:[projectPath(join(baseDir,"final","short-story.json"))]});
    const editorialStatus=verified?(review.observations.some(o=>o.assessment==='issue')?'needs_revision':'passed'):review?.status==='failed'?'unavailable':'draft';
    productionState={...productionState,delivery:{status:contractIssues.length?'needs_revision':'checks_passed',editorialStatus,inputHash,observations:contractIssues,measurements,target:productionState.target}};
    await writeShortProductionState(root,baseDir,productionState);
  }
  try {
    options.onProgress?.("Writing full short fiction draft...");
    const writer = new ShortFictionWriterAgent(options.runtimes.writer);
    const persistDraftBatch = async (
      draft: ShortFictionBatchDraft,
      completedChapterNumbers: ReadonlyArray<number>,
    ) => {
      await writeDraftArtifacts(root, baseDir, "v001-partial", draft, language);
      await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: false });
      const saved=draft.chapters.filter(chapter=>chapter.title.trim()&&chapter.content.trim()).length;
      options.onProgress?.(language==='en'
        ? `Saved ${saved} candidate chapters; ${completedChapterNumbers.length} currently meet the text and length requirements.`
        : `已保存 ${saved} 章候选正文，${completedChapterNumbers.length} 章已满足篇幅与文本要求。`);
    };
    const reviewOrPackageOnly=stopAfter==='review'||stopAfter==='package';
    const preserveManuscript=reviewOrPackageOnly||revisedDraft!==undefined;
    const currentDraft = revisedDraft ?? (providedStoryId
      ? await tryReadShortFictionDraft(root, (reviewOrPackageOnly||options.retryStages?.length)?join(baseDir,'final','short-story.json'):join(baseDir, "drafts", "v001", "draft.json"))
      : undefined);
    const resumedDraft = currentDraft ?? await tryReadShortFictionDraft(
      root,
      join(baseDir, "drafts", "v001-partial", "draft.json"),
    );
    if(reviewOrPackageOnly&&!resumedDraft)throw Object.assign(new Error('A persisted complete manuscript is required for review or packaging'),{code:'SHORT_MANUSCRIPT_REQUIRED'});
    const draftInput={
      direction: productionState.intent,
      maxChaptersPerCall: options.maxChaptersPerCall,
      outlineMarkdown,
      chapterCount,
      charsPerChapter,
      ...minimum,
      language,
      onBatchComplete:persistDraftBatch,
    };
    const candidateDraft=resumedDraft??await writer.writeDraft(draftInput);
    let draftV1=preserveManuscript?candidateDraft:await writer.continueDraft({...draftInput,draft:candidateDraft});
    let missingFromDraft = preserveManuscript ? [] : findIncompleteShortFictionChapters(draftV1, minimum);
    if (missingFromDraft.length > 0) {
      await writeDraftArtifacts(root, baseDir, "v001-partial", draftV1, language);
      for (let attempt = 1; missingFromDraft.length > 0 && attempt <= SHORT_FICTION_DRAFT_COMPLETION_ATTEMPTS; attempt += 1) {
        options.onProgress?.(`Completing missing short fiction chapters: ${missingFromDraft.join(", ")}...`);
        draftV1 = await writer.continueDraft({
          direction: productionState.intent,
          maxChaptersPerCall: options.maxChaptersPerCall,
          outlineMarkdown,
          chapterCount,
          charsPerChapter,
          ...minimum,
          language,
          draft: draftV1,
          onBatchComplete: persistDraftBatch,
        });
        missingFromDraft = findIncompleteShortFictionChapters(draftV1, minimum);
        if (missingFromDraft.length > 0) {
          await writeDraftArtifacts(root, baseDir, "v001-partial", draftV1, language);
        }
      }
    }
    validateShortFictionDraftForFinal(draftV1, { expectedChapters: chapterCount, ...minimum, ...(preserveManuscript?{minChapterLength:1,maxChapterLength:undefined,title:undefined,openingHookChars:undefined}:{}) });
    await writeDraftArtifacts(root, baseDir, "v001", draftV1, language);

    finalDraft = draftV1;
    const reviewedWork = await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: false });
    const reviewedArtifact = reviewedWork.artifacts.find(artifact => artifact.revisions.some(revision => revision.path === "source/drafts/v001/draft.json"))!;
    const reviewedHash = `sha256:${createHash("sha256").update(await readFile(safeChildPath(root, join(baseDir, "drafts", "v001", "draft.json")))).digest("hex")}`;
    const reviewedRevision = reviewedArtifact.revisions.find(revision => revision.checksum === reviewedHash)!;
    if (!reviewOrPackageOnly) {
      await writeFinalArtifacts(root, baseDir, finalDraft, language);
      const drafted=await stageResult("draft", ["final/short-story.json", "final/full.md"]);
      if(stopAfter==="draft")return drafted;
    }
    const inputHash = shortInputHash({ draft: draftV1, outline: outlineMarkdown, intent: productionState.intent });
    if (stopAfter === "review" || (!stopAfter && (options.reviewScope!==undefined || options.retryStages?.includes("review")))) {
    options.onProgress?.("Reviewing completed short fiction...");
    const draftReviewer = new ShortFictionDraftReviewerAgent(options.runtimes.draftReview);
    const requestHash = shortReviewRequestHash({...options, chapterCount, charsPerChapter, language});
    try {
      const cachedReview = productionState.stages.review;
      const reuseReview = cachedReview?.status === "completed" && cachedReview.inputHash === inputHash
        && cachedReview.requestHash === requestHash && !options.retryStages?.includes("review");
      const draftReview = reuseReview
        ? { summary: "", observations: cachedReview.observations }
        : await draftReviewer.reviewDraft({
        direction: productionState.intent,
        revisionRequest: options.revisionRequest,
        reviewScope: productionState.reviewScope,
        outlineMarkdown,
        draft: draftV1,
        chapterCount,
        charsPerChapter,
        language,
      });
      draftReviewObservations = draftReview.observations.map(observation => ({ ...observation,
        category: "quality", assessment: observation.assessment ?? "observation", scope: productionState.reviewScope, targetHash: reviewedHash, target: { workId: storyId, artifactId: reviewedArtifact.id, revisionId: reviewedRevision.id } }));
      if (!reuseReview) await writeText(
        root,
        join(baseDir, "reviews", "draft-v001.md"),
        renderShortFictionReview(draftReview, language),
      );
      await rm(safeChildPath(root, join(baseDir, "reviews", "draft-warning.md")), { force: true });
    } catch (error) {
      options.signal?.throwIfAborted();
      draftReviewWarning = error instanceof Error ? error.message : String(error);
      await writeText(root, join(baseDir, "reviews", "draft-warning.md"), language === "en"
        ? `# Review unavailable\n\nThe complete draft remains available.\n\n## Reason\n\n${draftReviewWarning}`
        : `# 审稿暂不可用\n\n完整正文已经保留。\n\n## 原因\n\n${draftReviewWarning}`);
    }

    productionState = { ...productionState, stages: { ...productionState.stages, review: {
      status: draftReviewWarning ? "failed" : "completed", inputHash, requestHash, updatedAt: new Date().toISOString(),
      error: draftReviewWarning,
      observations: draftReviewWarning ? [{ code: "draft-review", category: "execution", assessment: "unavailable",
        summary: draftReviewWarning, evidence: [projectPath(join(baseDir, "reviews", "draft-warning.md"))], scope: productionState.reviewScope, targetHash: inputHash }] : [...draftReviewObservations],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
    }
    if (stopAfter === "review") return stageResult("review", [draftReviewWarning ? "reviews/draft-warning.md" : "reviews/draft-v001.md", "production-state.json"]);

    options.onProgress?.("Generating synopsis and cover prompt...");
    await refreshDelivery();
    const packager = new ShortFictionPackagingAgent(options.runtimes.package);
    try {
      const cachedPackage = productionState.stages.package;
      const reviewHash=shortInputHash(productionState.delivery);
      const savedPackage = await tryReadProjectText(root, join(baseDir, "final", "sales-package.json"));
      const packageDirection=stopAfter==="package"&&options.direction.trim()&&options.direction!==productionState.intent
        ? [productionState.intent,language==="en"?"Current packaging request:":"本次包装要求：",options.direction].join("\n\n")
        : productionState.intent;
      salesPackage = cachedPackage?.status === "completed" && cachedPackage.inputHash === inputHash && cachedPackage.reviewHash===reviewHash && savedPackage && !options.retryStages?.includes("package")
        ? JSON.parse(savedPackage) as ShortFictionSalesPackage
        : await packager.generatePackage({
        direction: packageDirection,
        outlineMarkdown,
        draft: finalDraft,
        language,
        reviewContext:JSON.stringify(productionState.delivery),
      });
      await writePackageArtifacts(root, baseDir, salesPackage, language);
      await rm(safeChildPath(root, join(baseDir, "reviews", "package-warning.md")), { force: true });
    } catch (error) {
      options.signal?.throwIfAborted();
      packageWarning = error instanceof Error ? error.message : String(error);
      await writeText(root, join(baseDir, "reviews", "package-warning.md"), language === "en"
        ? `# Packaging requires retry\n\nThe complete story remains available. Synopsis and cover packaging failed without invalidating the prose.\n\n## Reason\n\n${packageWarning}`
        : `# 包装阶段需要重试\n\n完整正文已经保留。简介与封面包装失败不会再把正文标成失败。\n\n## 原因\n\n${packageWarning}`);
    }
    productionState = { ...productionState, stages: { ...productionState.stages, package: {
      status: packageWarning ? "failed" : "completed", inputHash, reviewHash:shortInputHash(productionState.delivery),updatedAt: new Date().toISOString(), error: packageWarning,
      observations: packageWarning ? [{ code: "package-generation", category: "execution", assessment: "unavailable", summary: packageWarning, evidence: [], targetHash: inputHash }] : [],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
  } catch (error) {
    throw error;
  }

  if (stopAfter === "package") return stageResult("package", packageWarning
    ? ["reviews/package-warning.md", "production-state.json"]
    : ["final/sales-package.json", "final/sales-package.md", "final/cover-prompt.md"]);
  const coverArtifacts: { readonly coverImagePath?: string; readonly coverError?: string; readonly coverErrorCode?: string } = options.cover === false
    ? { coverError: "disabled" }
    : packageWarning || !salesPackage?.coverPrompt.trim()
    ? {
        coverErrorCode: "SHORT_COVER_PACKAGE_REQUIRED",
        coverError: "Cover generation requires a completed sales package with a story-grounded visual brief. Retry packaging, then resume cover generation.",
      }
    : await generateCoverArtifact({
        root,
        baseDir,
        salesPackage,
        authorRequest: currentExecutionAuthorRequest() ?? options.direction,
        language,
        coverBaseUrl: options.coverBaseUrl,
        coverEndpoint: options.coverEndpoint,
        coverModel: options.coverModel,
        coverSize: options.coverSize,
        coverApiKeyEnv: options.coverApiKeyEnv,
        signal: options.signal,
      }).catch((error: unknown) => {
        options.signal?.throwIfAborted();
        return { coverError: String(error) };
      });

  if (options.cover !== false) {
    productionState = { ...productionState, stages: { ...productionState.stages, cover: {
      status: coverArtifacts.coverError ? "failed" : "completed", inputHash: shortInputHash(salesPackage ?? null),
      updatedAt: new Date().toISOString(), error: coverArtifacts.coverError,
      observations: coverArtifacts.coverError ? [{ code: coverArtifacts.coverErrorCode ?? "cover-generation", category: "execution", assessment: "unavailable", summary: coverArtifacts.coverError, evidence: [] }] : [],
    } } };
    await writeShortProductionState(root, baseDir, productionState);
  }
  await refreshDelivery();
  const observations = [...Object.values(productionState.stages).flatMap(stage => stage?.observations ?? []),...(productionState.delivery?.observations??[]).filter(o=>SHORT_DELIVERY_CONTRACT_CODES.has(o.code))];
  await syncWorkSourceArtifacts({ projectRoot: root, workId: storyId, accept: true, title: finalDraft.storyTitle,
    acceptPaths: [...shortManuscriptPaths(finalDraft), ...await changedWorkSourcePaths(root, storyId, sourceBefore)],
  });

  return buildShortRunResult(storyId, baseDir, observations, { ...coverArtifacts, packageError: packageWarning, stageResults: productionState.stages,delivery:productionState.delivery });
}
