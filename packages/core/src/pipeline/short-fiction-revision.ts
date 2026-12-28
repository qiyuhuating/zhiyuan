import { SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER, ShortFictionBatchDraftSchema, ShortFictionWriterAgent, type ShortFictionBatchDraft, type ShortRevisionProgress } from "../agents/short-fiction.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { StateManager } from "../state/manager.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { join } from "node:path";
import { readShortProductionState, shortInputHash } from "./short-production-state.js";
import { readFile, rm } from "node:fs/promises";
import { safeChildPath } from "../utils/path-safety.js";
import { createHash, randomUUID } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import { ShortRevisionPlanSchema } from "../agents/short-fiction-tool.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { type ShortFictionRunOptions, type ShortFictionRunResult } from "./short-fiction-contracts.js";
import { positiveInteger, shortWorkBaseDir, textWrite, tryReadProjectText, tryReadShortFictionDraft } from "./short-fiction-artifacts.js";
import { shortDraftMinimum } from "./short-fiction-delivery.js";
import { produceShort } from "./short-fiction-production.js";

interface ShortRevisionCheckpoint {
  readonly operationId?: string;
  readonly inputHash: string;
  readonly sourceHash?: string;
  readonly review?: string;
  readonly request?: Pick<ShortFictionRunOptions, "direction" | "chapterCount" | "charsPerChapter" |
    "minChapterLength" | "maxChapterLength" | "openingHookChars" | "revisionChapterNumbers">;
  readonly progress?: ShortRevisionProgress;
  readonly finalization?: {
    readonly baseline: { readonly draft: ShortFictionBatchDraft; readonly outlineMarkdown: string };
    readonly result: { readonly draft: ShortFictionBatchDraft; readonly outlineMarkdown: string };
  };
}

export async function reviseShortFictionProduction(options: ShortFictionRunOptions & { readonly storyId: string }): Promise<ShortFictionRunResult> {
  await loadWorkManifest(options.projectRoot, options.storyId);
  const release=await new StateManager(options.projectRoot).acquireBookLock(options.storyId);
  try { return await reviseShortFictionWithLock(options); }
  finally { await release(); }
}

async function reviseShortFictionWithLock(options: ShortFictionRunOptions & { readonly storyId: string }): Promise<ShortFictionRunResult> {
  const work = await loadWorkManifest(options.projectRoot, options.storyId);
  if(!createBuiltInWorkProfileRegistry(options.projectRoot).require(work.profileId).capabilityIds.includes("short-fiction")) throw new Error("Short revision requires a short-fiction Work");
  const base = shortWorkBaseDir(options.storyId);
  let draft = await tryReadShortFictionDraft(options.projectRoot,join(base,"final","short-story.json"));
  if(!draft) throw Object.assign(new Error("Complete the saved draft before revising the accepted manuscript."),{
    code:"SHORT_MANUSCRIPT_NOT_READY",
    recovery:{action:"short-fiction__draft_short_fiction",parameters:{workId:work.id},
      reason:"The saved draft checkpoint is not an accepted manuscript. Complete and repair it through the draft stage while preserving the existing Work contract."},
  });
  const language = work.language === "en" ? "en" : "zh";
  const state=await readShortProductionState(options.projectRoot,base);
  const checkpointPath = join(".inkos", "short-revisions", `${work.id}.json`);
  const savedText = await tryReadProjectText(options.projectRoot, checkpointPath);
  const saved = savedText ? JSON.parse(savedText) as ShortRevisionCheckpoint : undefined;
  let outlineMarkdown = await readFile(safeChildPath(options.projectRoot, join(base, "outline", "v001.md")), "utf8");
  let sourceHash = shortInputHash({ draft, outlineMarkdown });
  let review = state?.stages.review?.status==="completed" && state.stages.review.inputHash===shortInputHash({draft,outline:outlineMarkdown,intent:state.intent})
    ? await tryReadProjectText(options.projectRoot, join(base, "reviews", "draft-v001.md")) ?? "" : "";
  const recovery = (checkpoint: ShortRevisionCheckpoint) => ({
    action: "short-fiction__revise_short_fiction",
    parameters: checkpoint.operationId ? { resumeOperationId: checkpoint.operationId } : undefined,
    workId: work.id, checkpointPath,
    completedChapterNumbers: checkpoint.progress?.completed ?? [],
    pendingChapterNumbers: checkpoint.progress?.plan.chapters.map(chapter => chapter.number)
      .filter(number => !checkpoint.progress?.completed.includes(number)) ?? [],
    reason: "Continue the saved revision by its operation ID. To replace its instructions or scope, start an explicit new revision with restartPendingRevision=true; the previous checkpoint will be archived.",
  });
  if (options.resumeOperationId) {
    if (options.direction.trim() || options.restartPendingRevision || [options.chapterCount, options.charsPerChapter,
      options.maxChapterLength, options.minChapterLength, options.minChapterLengthRatio,
      options.openingHookChars, options.revisionChapterNumbers].some(value => value !== undefined)) {
      throw Object.assign(new Error("A revision resume accepts only its operation ID, not new instructions or constraints."), { code: "SHORT_REVISION_RESUME_CONFLICT" });
    }
    if (!saved?.request || saved.operationId !== options.resumeOperationId) {
      throw Object.assign(new Error("The requested revision operation is not the pending operation for this Work."), { code: "SHORT_REVISION_NOT_FOUND" });
    }
    const finalization = saved.finalization;
    const ownedSources = finalization ? [
      shortInputHash({ draft: finalization.baseline.draft, outlineMarkdown: finalization.result.outlineMarkdown }),
      shortInputHash(finalization.result),
    ] : [];
    if (saved.sourceHash !== sourceHash && !ownedSources.includes(sourceHash)) {
      throw Object.assign(new Error("The manuscript or outline changed after this revision began. Start an explicit new revision from the current source."), { code: "SHORT_REVISION_SOURCE_CHANGED" });
    }
    if (finalization) {
      // Completing review/packaging must not rewrite chapters or reset the change baseline.
      draft = ShortFictionBatchDraftSchema.parse(finalization.baseline.draft);
      outlineMarkdown = finalization.baseline.outlineMarkdown;
      sourceHash = shortInputHash({ draft, outlineMarkdown });
    }
    // Persist only creative inputs. Runtime contexts can contain credentials and are never serialized.
    options = { ...options, ...saved.request };
    review = saved.review ?? "";
  } else if (!options.direction.trim()) {
    throw Object.assign(new Error("Supply a new revision instruction or the pending operation ID."), { code: "SHORT_REVISION_REQUEST_REQUIRED" });
  }
  const chapterCount=options.chapterCount===undefined?draft.chapters.length:positiveInteger(options.chapterCount,draft.chapters.length,"chapterCount");
  if(options.revisionChapterNumbers&&chapterCount!==draft.chapters.length)throw Object.assign(new Error("A chapter-count change requires whole-manuscript scope; describe which source chapters to retain in the instruction."),{code:"SHORT_REVISION_SCOPE_CONFLICT"});
  const revisionOptions: ShortFictionRunOptions = {...options,revisionRequest:options.direction,language,chapterCount,
    title:state?.target?.title??draft.storyTitle,minChapterLength:options.minChapterLength??state?.target?.minChapterLength,openingHookChars:options.openingHookChars??state?.target?.openingHookChars,
    charsPerChapter:options.charsPerChapter ?? (options.maxChapterLength!==undefined?Math.min(state?.target?.charsPerChapter??options.maxChapterLength,options.maxChapterLength):state?.target?.charsPerChapter),
    minChapterLengthRatio:options.minChapterLengthRatio??createBuiltInWorkProfileRegistry(options.projectRoot).require(work.profileId).production.minChapterLengthRatio,
    maxChapterLength:options.maxChapterLength ?? state?.target?.maxChapterLength,cover:false};
  const minimum = shortDraftMinimum(revisionOptions);
  const chapterNumbers=options.revisionChapterNumbers;
  if(chapterNumbers?.some(number=>!Number.isInteger(number)||number<1||number>draft.chapters.length)) throw new Error("Invalid revision chapter scope");
  const inputHash=createHash("sha256").update(JSON.stringify({revisionPlanVersion:6,draft,outlineMarkdown,review,direction:options.direction,target:revisionOptions.charsPerChapter,chapterCount,chapterNumbers,minimum})).digest("hex");
  const reuse = saved && !options.restartPendingRevision && (options.resumeOperationId || saved.inputHash === inputHash);
  if (saved && !reuse && !options.restartPendingRevision) {
    throw Object.assign(new Error("A revision is already pending. Resume it by ID or explicitly replace it; changed retry wording does not discard its progress."), {
      code: "SHORT_REVISION_PENDING", recovery: recovery(saved),
    });
  }
  let resume: ShortRevisionProgress | undefined;
  if (reuse && saved.progress) {
    const plan = Value.Parse(ShortRevisionPlanSchema, saved.progress.plan);
    const checkpointDraft = ShortFictionBatchDraftSchema.parse(saved.progress.draft);
    const completed: unknown = saved.progress.completed;
    if (!Array.isArray(completed) || completed.some(number => !Number.isInteger(number) || !plan.chapters.some(chapter => chapter.number === number))) throw new Error("Invalid short revision checkpoint");
    resume = { plan, draft: checkpointDraft, completed: completed as number[] };
  }
  let checkpoint: ShortRevisionCheckpoint = {
    operationId: reuse && saved.operationId ? saved.operationId : randomUUID(), inputHash, sourceHash, review,
    request: {
      direction: revisionOptions.direction, chapterCount, charsPerChapter: revisionOptions.charsPerChapter,
      minChapterLength: minimum.minChapterLength, maxChapterLength: minimum.maxChapterLength,
      openingHookChars: minimum.openingHookChars, revisionChapterNumbers: chapterNumbers,
    },
    progress: resume,
    finalization: reuse ? saved.finalization : undefined,
  };
  await commitAtomicFileSet({ rootDir: options.projectRoot, writes: [
    ...(savedText && options.restartPendingRevision ? [textWrite(join(".inkos", "short-revisions", "archive", `${randomUUID()}.json`), savedText)] : []),
    textWrite(checkpointPath, JSON.stringify(checkpoint, null, 2)),
  ] });
  const revised = checkpoint.finalization?.result ?? await new ShortFictionWriterAgent(options.runtimes.writer).reviseDraft({
    direction:options.direction,language,chapterCount,
    charsPerChapter: revisionOptions.charsPerChapter ?? (language==="en"?SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER:SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER),
    minChapterLength:minimum.minChapterLength,maxChapterLength:minimum.maxChapterLength,openingHookChars:minimum.openingHookChars,draft,chapterNumbers,
    outlineMarkdown,review,resume,
    onRevisionProgress:async(progress)=>{
      checkpoint = { ...checkpoint, progress };
      await commitAtomicFileSet({rootDir:options.projectRoot,writes:[textWrite(checkpointPath,JSON.stringify(checkpoint,null,2))]});
      options.onProgress?.(`Short revision progress: ${progress.completed.length}/${progress.plan.chapters.length} chapters`);
    },
  }).catch(error => {
    const failure = error instanceof Error ? error : new Error(String(error));
    throw Object.assign(failure, { recovery: recovery(checkpoint) });
  });
  const outlineWrite = textWrite(join(base, "outline", "v001.md"), revised.outlineMarkdown);
  checkpoint = { ...checkpoint, finalization: {
    baseline: { draft, outlineMarkdown },
    result: { draft: revised.draft, outlineMarkdown: String(outlineWrite.content) },
  } };
  await commitAtomicFileSet({rootDir:options.projectRoot,writes:[
    outlineWrite,
    textWrite(join(base,"drafts","v001","draft.json"),JSON.stringify(revised.draft,null,2)),
    textWrite(checkpointPath, JSON.stringify(checkpoint, null, 2)),
  ]});
  try {
    const result=await produceShort(revisionOptions,options.projectRoot,options.storyId,revised.draft);
    const committedDraft=ShortFictionBatchDraftSchema.parse(JSON.parse(await readFile(safeChildPath(options.projectRoot,join(base,"final","short-story.json")),"utf8")));
    const beforeChapters=new Map(draft.chapters.map(chapter=>[chapter.number,chapter]));
    const afterChapters=new Map(committedDraft.chapters.map(chapter=>[chapter.number,chapter]));
    const changedChapterNumbers=[...new Set([...beforeChapters.keys(),...afterChapters.keys()])].filter(number=>{
      const before=beforeChapters.get(number),after=afterChapters.get(number);
      return before?.title!==after?.title||before?.content!==after?.content;
    }).sort((a,b)=>a-b);
    const revisionChanges={chapterNumbers:changedChapterNumbers,
      openingChanged:(draft.openingHook??"")!==(committedDraft.openingHook??""),
      titleChanged:draft.storyTitle!==committedDraft.storyTitle,
      outlineChanged:outlineMarkdown!==await readFile(safeChildPath(options.projectRoot,join(base,"outline","v001.md")),"utf8"),
    };
    await rm(safeChildPath(options.projectRoot,checkpointPath),{force:true});
    return {...result,revisionChanges};
  }
  catch(error) {
    await syncWorkSourceArtifacts({projectRoot:options.projectRoot,workId:options.storyId,accept:false});
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { recovery: recovery(checkpoint) });
  }
}
