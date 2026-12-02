import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { safeChildPath } from "../utils/path-safety.js";
import { ShortFictionBatchDraftSchema, formatShortFictionChapterHeading, renderShortFictionDraftMarkdown, renderShortFictionSalesPackage, type ShortFictionBatchDraft, type ShortFictionLanguage, type ShortFictionSalesPackage } from "../agents/short-fiction.js";
import { dirname, join } from "node:path";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";
import { toPosixPath as projectPath } from "../utils/posix-path.js";
import { Buffer } from "node:buffer";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";

export async function projectFileExists(root: string, path: string): Promise<boolean> {
  try {
    await access(safeChildPath(root, path));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function tryReadProjectText(root: string, path: string): Promise<string | undefined> {
  try {
    return await readFile(safeChildPath(root, path), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function tryReadShortFictionDraft(
  root: string,
  path: string,
): Promise<ShortFictionBatchDraft | undefined> {
  const raw = await tryReadProjectText(root, path);
  if (!raw) return undefined;
  return ShortFictionBatchDraftSchema.parse(JSON.parse(raw));
}

export async function writeDraftArtifacts(
  root: string,
  baseDir: string,
  version: string,
  draft: ShortFictionBatchDraft,
  language: ShortFictionLanguage = "zh",
): Promise<void> {
  const draftDir = join(baseDir, "drafts", version);
  const completedChapters = draft.chapters.filter((chapter) => chapter.title.trim() && chapter.content.trim());
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(draftDir, "full.md"), renderShortFictionDraftMarkdown(draft, language)),
      textWrite(join(draftDir, "draft.json"), JSON.stringify(draft, null, 2)),
      ...completedChapters.map((chapter) => textWrite(
        join(draftDir, "chapters", `${String(chapter.number).padStart(4, "0")}.md`),
        [
      `# ${formatShortFictionChapterHeading(chapter.number, chapter.title, language)}`,
      "",
      chapter.content,
        ].join("\n"),
      )),
    ],
    deletes:await obsoleteChapterFiles(root,join(draftDir,"chapters"),completedChapters),
  });
}

export async function writeFinalArtifacts(
  root: string,
  baseDir: string,
  draft: ShortFictionBatchDraft,
  language: ShortFictionLanguage = "zh",
): Promise<void> {
  const finalDir = join(baseDir, "final");
  const markdown = renderShortFictionDraftMarkdown(draft, language);
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(finalDir, "full.md"), markdown),
      textWrite(join(finalDir, `${safeFileName(draft.storyTitle)}.md`), markdown),
      textWrite(join(finalDir, "short-story.json"), JSON.stringify(draft, null, 2)),
      ...draft.chapters.map((chapter) => textWrite(
        join(finalDir, "chapters", `${String(chapter.number).padStart(4, "0")}.md`),
        [
          `# ${formatShortFictionChapterHeading(chapter.number, chapter.title, language)}`,
          "",
          chapter.content,
        ].join("\n"),
      )),
    ],
    deletes:await obsoleteChapterFiles(root,join(finalDir,"chapters"),draft.chapters),
  });
}

export function shortManuscriptPaths(draft: ShortFictionBatchDraft): string[] {
  return ["source/outline/v001.md", "source/final/full.md", "source/final/short-story.json",
    projectPath(join("source/final", `${safeFileName(draft.storyTitle)}.md`)),
    ...draft.chapters.map(chapter => `source/final/chapters/${String(chapter.number).padStart(4, "0")}.md`),
  ];
}

async function obsoleteChapterFiles(root:string,directory:string,chapters:ReadonlyArray<{number:number}>):Promise<string[]>{
  const current=new Set(chapters.map(chapter=>`${String(chapter.number).padStart(4,"0")}.md`));
  let files:string[];
  try{files=await readdir(safeChildPath(root,directory));}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
  return files.filter(file=>/^\d+\.md$/.test(file)&&!current.has(file)).map(file=>join(directory,file));
}

export async function writePackageArtifacts(
  root: string,
  baseDir: string,
  salesPackage: ShortFictionSalesPackage,
  language: ShortFictionLanguage = "zh",
): Promise<void> {
  const finalDir = join(baseDir, "final");
  const packageMarkdown = renderShortFictionSalesPackage(salesPackage, language);
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      textWrite(join(finalDir, "sales-package.json"), JSON.stringify(salesPackage, null, 2)),
      textWrite(join(finalDir, "sales-package.md"), packageMarkdown),
      textWrite(join(finalDir, "cover-prompt.md"), salesPackage.coverPrompt),
    ],
  });
}

export async function writeBinary(root: string, path: string, value: Buffer): Promise<void> {
  const resolved = safeChildPath(root, path);
  await mkdir(dirname(resolved), { recursive: true });
  await writeFile(resolved, value);
}

export function textWrite(relativePath: string, value: string): AtomicFileWrite {
  return {
    relativePath,
    content: `${value.trimEnd()}\n`,
  };
}

export async function writeText(root: string, path: string, value: string): Promise<void> {
  const resolved = safeChildPath(root, path);
  await mkdir(dirname(resolved), { recursive: true });
  await writeFile(resolved, `${value.trimEnd()}\n`, "utf-8");
}

export function shortWorkBaseDir(storyId: string): string {
  return join("works", safeSegment(storyId), "source");
}

export async function ensureShortWork(
  root: string,
  storyId: string,
  title: string,
  language: ShortFictionLanguage,
): Promise<void> {
  try {
    await loadWorkManifest(root, storyId);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await saveWorkManifest(root, createWorkManifest({
    id: storyId,
    title,
    profileId: "short-fiction",
    language,
  }));
}

export async function ensureVisualWork(
  root: string,
  workId: string,
  title: string,
  language: ShortFictionLanguage,
): Promise<void> {
  try {
    const existing = await loadWorkManifest(root, workId);
    if (!createBuiltInWorkProfileRegistry(root).require(existing.profileId).capabilityIds.includes("visual")) {
      throw new Error(`Work "${workId}" already uses profile "${existing.profileId}".`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await saveWorkManifest(root, createWorkManifest({
    id: workId,
    title,
    profileId: "visual-asset",
    language,
  }));
}

export function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const parsed = value ?? fallback;
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || `short-${Date.now()}`;
}

export function safeSegment(value: string): string {
  const cleaned = value
    .replace(/[\\/:\0*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return `short-${Date.now()}`;
  return cleaned;
}

function safeFileName(value: string): string {
  const cleaned = value
    .replace(/[\\/:\0*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "short-fiction";
}
