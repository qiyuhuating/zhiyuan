import { SHORT_FICTION_DEFAULT_CHAPTERS, SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER, SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER, findIncompleteShortFictionChapters, type ShortFictionDraftReview, type ShortFictionLanguage, validateShortFictionDraftForFinal } from "../agents/short-fiction.js";
import { join } from "node:path";
import { toPosixPath as projectPath } from "../utils/posix-path.js";
import { readShortProductionState, shortInputHash, type ShortProductionState } from "./short-production-state.js";
import { type Observation } from "../models/observation.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { type ShortFictionRunOptions, type ShortFictionRunResult } from "./short-fiction-contracts.js";
import { projectFileExists, shortWorkBaseDir, tryReadProjectText, tryReadShortFictionDraft } from "./short-fiction-artifacts.js";

export const SHORT_DELIVERY_CONTRACT_CODES=new Set(["SHORT_CHAPTER_CONTRACT","SHORT_TITLE_MISMATCH","SHORT_OPENING_HOOK_CONTRACT"]);

export function shortDraftMinimum(options: ShortFictionRunOptions) {
  const language = options.language ?? "zh";
  const ratio = options.minChapterLengthRatio;
  const identity={title:options.title,openingHookChars:options.openingHookChars};
  if (ratio === undefined) return { ...identity,language, minChapterLength: options.minChapterLength??1, maxChapterLength: options.maxChapterLength };
  if (!(ratio > 0 && ratio <= 1)) throw new Error("minChapterLengthRatio must be greater than 0 and at most 1");
  const target = options.charsPerChapter ?? (language === "en" ? SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER : SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER);
  return { ...identity,language, minChapterLength: options.minChapterLength??Math.max(1, Math.ceil(target * ratio)), maxChapterLength: options.maxChapterLength };
}

export async function loadCompletedShortRun(
  root: string,
  storyId: string,
  options: ShortFictionRunOptions,
): Promise<ShortFictionRunResult | null> {
  const baseDir = shortWorkBaseDir(storyId);
  const required = [
    join(baseDir, "outline", "v001.md"),
    join(baseDir, "drafts", "v001", "draft.json"),
    join(baseDir, "final", "full.md"),
    join(baseDir, "final", "short-story.json"),
    join(baseDir, "final", "sales-package.json"),
    join(baseDir, "final", "sales-package.md"),
    join(baseDir, "final", "cover-prompt.md"),
  ];
  if (!(await Promise.all(required.map((path) => projectFileExists(root, path)))).every(Boolean)) return null;
  const draft = await tryReadShortFictionDraft(root, join(baseDir, "final", "short-story.json"));
  if (!draft) return null;
  try { validateShortFictionDraftForFinal(draft, {
    expectedChapters: options.chapterCount ?? SHORT_FICTION_DEFAULT_CHAPTERS,
    ...shortDraftMinimum(options),
  }); } catch { return null; }
  if (await projectFileExists(root, join(baseDir, "reviews", "package-warning.md"))) return null;
  const png = join(baseDir, "final", "cover.png");
  const jpg = join(baseDir, "final", "cover.jpg");
  const coverImagePath = await projectFileExists(root, png)
    ? projectPath(png)
    : await projectFileExists(root, jpg)
      ? projectPath(jpg)
      : undefined;
  if (options.cover !== false && !coverImagePath) return null;
  if (options.retryStages?.length) return null;
  const state = await readShortProductionState(root, baseDir);
  const outline = await tryReadProjectText(root, join(baseDir, "outline", "v001.md"));
  const inputHash = shortInputHash({ draft, outline, intent: state?.intent ?? "" });
  if (state && state.stages.package?.inputHash !== inputHash) return null;
  if (options.reviewScope!==undefined && state?.stages.review?.inputHash!==inputHash) return null;
  if (options.reviewScope!==undefined && state?.stages.review?.status === "completed" && state.stages.review.requestHash !== shortReviewRequestHash({
    ...options,
    chapterCount: options.chapterCount ?? state.target?.chapterCount,
    charsPerChapter: options.charsPerChapter ?? state.target?.charsPerChapter,
    language: options.language ?? state.target?.language,
  })) return null;
  if(state?.delivery&&state.stages.package?.reviewHash!==shortInputHash(state.delivery))return null;
  const observations: Observation[] = state
    ? Object.values(state.stages).flatMap(stage => stage?.observations ?? [])
    : [{ code: "production-history-unavailable", category: "execution", assessment: "unavailable", summary: "This manuscript predates persisted stage results. Review status requires verification.", evidence: [projectPath(join(baseDir, "reviews", "draft-v001.md"))] }];
  return buildShortRunResult(storyId, baseDir, observations, { coverImagePath,
    packageError: state?.stages.package?.error, coverError: state?.stages.cover?.error, stageResults: state?.stages,delivery:state?.delivery });
}

/** Source identity alone cannot establish that a different review request ran. */
export function shortReviewRequestHash(options: ShortFictionRunOptions): string {
  return shortInputHash({
    authorRequest: currentExecutionAuthorRequest(),
    revisionRequest: options.revisionRequest,
    reviewScope: options.reviewScope ?? "whole-story",
    chapterCount: options.chapterCount,
    charsPerChapter: options.charsPerChapter,
    language: options.language ?? "zh",
    model: options.runtimes.draftReview.model,
    activatedSkills: options.runtimes.draftReview.activatedSkills,
  });
}

export async function shortDraftRecoveryError(error:unknown,options:ShortFictionRunOptions & {storyId:string}):Promise<unknown>{
  const base=shortWorkBaseDir(options.storyId);
  const path=join(base,"drafts","v001-partial","draft.json");
  const partial=await tryReadShortFictionDraft(options.projectRoot,path);
  if(!partial)return error;
  const state=await readShortProductionState(options.projectRoot,base);
  const target={...state?.target,...Object.fromEntries(Object.entries(options).filter(([,value])=>value!==undefined))};
  const incompleteChapterNumbers=findIncompleteShortFictionChapters(partial,shortDraftMinimum(target as ShortFictionRunOptions));
  const recovery={action:"short-fiction__draft_short_fiction",parameters:{workId:options.storyId},workId:options.storyId,path:projectPath(path),persistedChapterNumbers:partial.chapters.filter(chapter=>chapter.title.trim()&&chapter.content.trim()).map(chapter=>chapter.number),validChapterNumbers:partial.chapters.filter(chapter=>!incompleteChapterNumbers.includes(chapter.number)).map(chapter=>chapter.number),incompleteChapterNumbers,requestedChapterCount:target.chapterCount};
  return Object.assign(new Error(`${error instanceof Error?error.message:String(error)}\nPersisted draft checkpoint: ${JSON.stringify(recovery)}`,{cause:error}),{code:(error as {code?:string})?.code??"SHORT_DRAFT_FAILED",recovery});
}

export function renderShortFictionReview(
  review: ShortFictionDraftReview,
  language: ShortFictionLanguage,
): string {
  const observations = review.observations.length > 0
    ? review.observations.flatMap((observation) => [
        `### ${observation.code}`,
        observation.summary,
        ...(observation.evidence.length > 0
          ? [
              "",
              language === "en" ? "Evidence:" : "证据：",
              ...observation.evidence.map((item) => `- ${item}`),
            ]
          : []),
        "",
      ])
    : [language === "en" ? "No evidence-backed observations." : "没有有证据的审稿观察。"];
  return [
    language === "en" ? "# Draft review" : "# 成稿审查",
    "",
    review.summary,
    "",
    language === "en" ? "## Observations" : "## 审稿观察",
    "",
    ...observations,
  ].join("\n").trim();
}

export function buildShortRunResult(
  storyId: string,
  baseDir: string,
  observations: ReadonlyArray<Observation>,
  coverArtifacts: {
    readonly coverImagePath?: string;
    readonly coverError?: string;
    readonly packageError?: string;
    readonly stageResults?: ShortProductionState["stages"];
    readonly delivery?: ShortProductionState['delivery'];
  },
): ShortFictionRunResult {
  return {
    storyId,
    stageResults: coverArtifacts.stageResults,
    delivery:coverArtifacts.delivery,
    observations,
    outlinePath: projectPath(join(baseDir, "outline", "v001.md")),
    draftReviewPath: projectPath(join(baseDir, "reviews", "draft-v001.md")),
    finalMarkdownPath: projectPath(join(baseDir, "final", "full.md")),
    finalJsonPath: projectPath(join(baseDir, "final", "short-story.json")),
    salesPackagePath: projectPath(join(baseDir, "final", "sales-package.md")),
    coverPromptPath: projectPath(join(baseDir, "final", "cover-prompt.md")),
    coverImagePath: coverArtifacts.coverImagePath,
    coverError: coverArtifacts.coverError,
    packageError: coverArtifacts.packageError,
  };
}
