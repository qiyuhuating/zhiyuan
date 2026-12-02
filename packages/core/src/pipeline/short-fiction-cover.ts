import { type ShortFictionLanguage, type ShortFictionSalesPackage } from "../agents/short-fiction.js";
import { toPosixPath as projectPath } from "../utils/posix-path.js";
import { basename, isAbsolute, join, relative } from "node:path";
import { loadWorkManifest } from "../harness/work-store.js";
import { readArtifactRevision } from "../harness/artifact-reader.js";
import { Value } from "@sinclair/typebox/value";
import { ShortPackageToolSchema } from "../agents/short-fiction-tool.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { loadAvailableAgentSkills } from "../skills/builtin-loader.js";
import { appendActivatedSkillGuidance } from "../agents/base.js";
import { hydrateActivatedSkillGuidance } from "../agent/skill-tool.js";
import { type ShortFictionCoverOptions, type ShortFictionCoverResult } from "./short-fiction-contracts.js";
import { ensureVisualWork, safeSegment, slugify, writeBinary, writeText } from "./short-fiction-artifacts.js";
import { generateImageFromPrompt, loadImageReference, resolveCoverGenerationRequest } from "./short-fiction-image-transport.js";

interface CoverStorySource {
  readonly artifactId: string;
  readonly revisionId: string;
  readonly checksum: string;
  readonly content: string;
}

/** Reuse the structured context in our saved request, not a new interpretation of its prose. */
function coverContextFromRequest(markdown: string, currentSources: readonly CoverStorySource[]): ShortFictionSalesPackage | undefined {
  const block = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n|$)/mu.exec(markdown)?.[1];
  if (!block) return undefined;
  let request: unknown;
  try { request = JSON.parse(block); } catch { return undefined; }
  if (!request || typeof request !== 'object') return undefined;
  const value = request as { version?: unknown; visualBrief?: unknown; storyReference?: { title?: unknown; synopsis?: unknown; sellingPoints?: unknown; sources?: unknown } };
  if (value.version !== 1 || !value.storyReference) return undefined;
  const priorSources = Array.isArray(value.storyReference.sources) ? value.storyReference.sources : [];
  if (priorSources.length !== currentSources.length || !currentSources.every(current => priorSources.some(prior =>
    prior?.artifactId === current.artifactId && prior.revisionId === current.revisionId && prior.checksum === current.checksum))) return undefined;
  const context = { title: value.storyReference.title, intro: value.storyReference.synopsis,
    sellingPoints: value.storyReference.sellingPoints, coverPrompt: value.visualBrief };
  if (typeof context.title !== 'string' || typeof context.intro !== 'string' || typeof context.coverPrompt !== 'string'
    || !Array.isArray(context.sellingPoints) || !context.sellingPoints.every(point => typeof point === 'string')) return undefined;
  return {title: context.title, intro: context.intro, sellingPoints: context.sellingPoints, coverPrompt: context.coverPrompt, rawContent: ''};
}

export async function generateShortFictionCover(
  options: ShortFictionCoverOptions,
): Promise<ShortFictionCoverResult> {
  options.signal?.throwIfAborted();
  const title = options.title.trim();
  if (!title) {
    throw new Error("title is required for cover generation.");
  }

  const requestedDir = options.outputDir ? projectPath(isAbsolute(options.outputDir) ? relative(options.projectRoot, options.outputDir) : options.outputDir).replace(/\/+$/u, "") : undefined;
  const canonical = requestedDir?.match(/^works\/([^/]+)(?:\/(source(?:\/final)?))?$/u);
  if (requestedDir?.startsWith("works/") && !canonical) throw Object.assign(new Error("Cover output must be a Work source or source/final directory"), {code:"COVER_OUTPUT_INVALID"});
  const requestedWorkId = canonical?.[1] ?? (requestedDir ? safeSegment(basename(requestedDir)) : undefined);
  if (options.workId && requestedWorkId && options.workId !== requestedWorkId) throw Object.assign(new Error("Cover output must target the active Work"), {code:"COVER_WORK_MISMATCH"});
  const workId = options.workId ?? requestedWorkId ?? `cover-${safeSegment(slugify(title))}`;
  if ([".",".."].includes(workId) || /[\\/]/u.test(workId)) throw Object.assign(new Error("Invalid cover Work ID"), {code:"COVER_OUTPUT_INVALID"});
  await ensureVisualWork(options.projectRoot, workId, title, options.language ?? "zh");
  const work=await loadWorkManifest(options.projectRoot,workId);
  const packageArtifact=work.artifacts.find(artifact=>artifact.revisions.some(revision=>revision.id===artifact.currentRevisionId&&revision.path==='source/final/sales-package.json'));
  let persistedPackage:ShortFictionSalesPackage|undefined;
  if(packageArtifact){
    const {bytes}=await readArtifactRevision({projectRoot:options.projectRoot,workId,artifactId:packageArtifact.id});
    const document:unknown=JSON.parse(bytes.toString('utf8'));
    if(!Value.Check(ShortPackageToolSchema,document))throw Object.assign(new Error('The current sales package is invalid'),{code:'COVER_PACKAGE_INVALID'});
    persistedPackage={...document,rawContent:''};
  }
  const sourceDir=canonical?.[2]??(persistedPackage?'source/final':'source');
  const outputDir = join("works", workId, sourceDir);
  let previousRequest: string | undefined;
  const previousPrompt = work.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === `${sourceDir}/cover-prompt.md`));
  if (!persistedPackage && previousPrompt) {
    const {bytes} = await readArtifactRevision({projectRoot: options.projectRoot, workId, artifactId: previousPrompt.id});
    previousRequest = bytes.toString('utf8');
  }
  const storySources: CoverStorySource[] = [];
  const sourceMaterial = work.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === 'source/source-material.md'));
  if (sourceMaterial) {
    const {bytes, revision} = await readArtifactRevision({projectRoot: options.projectRoot, workId, artifactId: sourceMaterial.id});
    storySources.push({artifactId: sourceMaterial.id, revisionId: revision.id, checksum: revision.checksum, content: bytes.toString('utf8')});
  }
  const persistedContext = persistedPackage ?? (previousRequest ? coverContextFromRequest(previousRequest, storySources) : undefined);
  const salesPackage: ShortFictionSalesPackage = {
    title,
    intro: options.intro?.trim() ?? persistedContext?.intro ?? "",
    sellingPoints: normalizeSellingPoints(options.sellingPoints ?? persistedContext?.sellingPoints),
    coverPrompt: options.coverPrompt?.trim() ?? persistedContext?.coverPrompt ?? "",
    rawContent: "",
  };
  const promptPath = join(outputDir, "cover-prompt.md");
  const authorRequest = currentExecutionAuthorRequest() ?? options.authorRequest ?? options.coverPrompt;
  const imagePrompt = buildCoverImagePrompt(salesPackage, options.language, options.includeTitle, authorRequest, storySources);
  await writeText(options.projectRoot, promptPath, imagePrompt);

  const artifact = await generateCoverImageArtifact({
    root: options.projectRoot,
    outputDir,
    includeTitle: options.includeTitle,
    salesPackage,
    authorRequest,
    storySources,
    language: options.language,
    coverBaseUrl: options.coverBaseUrl,
    coverEndpoint: options.coverEndpoint,
    coverModel: options.coverModel,
    coverSize: options.coverSize,
    coverApiKeyEnv: options.coverApiKeyEnv,
    signal: options.signal,
  });
  await syncWorkSourceArtifacts({ projectRoot: options.projectRoot, workId, accept: true,
    acceptPaths: ["cover-prompt.md", "cover-request.md", "cover.png", "cover.jpg"].map(file => projectPath(join(sourceDir, file))) });

  return {
    title,
    workId,
    outputDir: projectPath(outputDir),
    coverPromptPath: projectPath(promptPath),
    coverImagePath: artifact.coverImagePath,
  };
}

export async function generateCoverArtifact(input: {
  readonly root: string;
  readonly baseDir: string;
  readonly salesPackage: ShortFictionSalesPackage;
  readonly authorRequest?: string;
  readonly language?: ShortFictionLanguage;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly coverImagePath: string }> {
  return generateCoverImageArtifact({
    ...input,
    outputDir: join(input.baseDir, "final"),
  });
}

async function generateCoverImageArtifact(input: {
  readonly root: string;
  readonly outputDir: string;
  readonly includeTitle?: boolean;
  readonly salesPackage: ShortFictionSalesPackage;
  readonly authorRequest?: string;
  readonly storySources?: readonly CoverStorySource[];
  readonly language?: ShortFictionLanguage;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly coverImagePath: string }> {
  const request = await resolveCoverGenerationRequest({
    root: input.root,
    coverBaseUrl: input.coverBaseUrl,
    coverEndpoint: input.coverEndpoint,
    coverModel: input.coverModel,
    coverApiKeyEnv: input.coverApiKeyEnv,
  });
  const size = input.coverSize || process.env.INKOS_COVER_SIZE || "1024x1360";
  const available = await loadAvailableAgentSkills({ projectRoot: input.root });
  const skills = new Map(available.skills.map(skill => [skill.id, skill]));
  const skillIds = input.outputDir.endsWith("final") ? ["inkos-story-cover", "inkos-short-writing"] : ["inkos-story-cover"];
  const activations = skillIds.map(id => {
    const skill = skills.get(id);
    if (!skill) throw new Error(`Required cover Skill unavailable: ${id}`);
    return { skill, resources: [] };
  });
  const prompt = appendActivatedSkillGuidance([{ role: "user", content: buildCoverImagePrompt(input.salesPackage, input.language, input.includeTitle, input.authorRequest, input.storySources) }],
    await hydrateActivatedSkillGuidance(activations, JSON.stringify(input.salesPackage)))
    .map(message => message.content).join("\n\n");
  await writeText(input.root, join(input.outputDir, "cover-request.md"), prompt);
  const reference = await loadImageReference(input.root, join(input.outputDir, "cover.png"))
    ?? await loadImageReference(input.root, join(input.outputDir, "cover.jpg"));
  const { buffer, extension } = await generateImageFromPrompt(
    request,
    prompt,
    size,
    input.signal,
    reference,
  );
  const coverPath = join(input.outputDir, extension === "jpg" ? "cover.jpg" : "cover.png");
  await writeBinary(input.root, coverPath, buffer);
  return { coverImagePath: projectPath(coverPath) };
}

function buildCoverImagePrompt(
  salesPackage: ShortFictionSalesPackage,
  language: ShortFictionLanguage = "zh",
  includeTitle = true,
  authorRequest?: string,
  storySources: readonly CoverStorySource[] = [],
): string {
  const request = {
    version: 1,
    authorRequest: authorRequest?.trim() || null,
    printedTitle: includeTitle ? salesPackage.title : null,
    visualBrief: salesPackage.coverPrompt,
    storyReference: { title: salesPackage.title, synopsis: salesPackage.intro, sellingPoints: salesPackage.sellingPoints,
      ...(storySources.length ? {sources: storySources} : {}) },
  };
  return [
    `## Cover request\n\n\`\`\`json\n${JSON.stringify(request, null, 2)}\n\`\`\``,
    language === "en"
      ? "Render printedTitle exactly and legibly when present; null means no main title. Do not defer the requested lettering to a later step. authorRequest is the actual request, not copy to print. Any additional lettering must be explicitly requested there. visualBrief proposes the imagery; it cannot authorize extra text. storyReference supplies story context only: do not print its synopsis, selling points, evaluations or labels on the image."
      : "printedTitle 非空时，将其原样、清晰地排入本张图；为空时不呈现主标题，不把已要求的排字推迟到后续步骤。authorRequest 是作者实际要求，本身不是要印出的文案；其他文字只有在其中明确要求印出时才可添加。visualBrief 是画面方案，不能自行授权额外文字。storyReference 只提供故事背景，不能把其中的简介、卖点、评价或字段标签排到图上。",
  ].join("\n\n");
}

function normalizeSellingPoints(value: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (value ?? []).map((point) => point.trim()).filter(Boolean);
}
