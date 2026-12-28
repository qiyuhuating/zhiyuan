import { type BookConfig, type FanficMode } from "../models/book.js";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { WorkManifestSchema } from "../harness/contracts.js";
import { initBook, persistDraftFoundationOutline, prepareDraftBook, preserveFailedWork } from "./pipeline-foundation.js";
import { generateStyleGuide, importCanon } from "./pipeline-chapter-import.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

export function buildSpinoffFoundationContext(
  parentCanon: string,
  direction: string | undefined,
  language: "zh" | "en",
): string {
  const dir = direction?.trim();
  if (language === "en") {
    return [
      "## This is a SIDE-STORY (番外)",
      dir ? `\n## Side-story direction\n${dir}` : "",
      `\n## Parent canon\n${parentCanon}`,
    ].filter(Boolean).join("\n");
  }
  return [
    "## 这是一部番外",
    dir ? `\n## 番外方向\n${dir}` : "",
    `\n## 正传正典\n${parentCanon}`,
  ].filter(Boolean).join("\n");
}

/** Import external source material and generate fanfic_canon.md */
export async function importFanficCanon(runtime: PipelineExecutionContext, bookId: string, sourceText: string, sourceName: string, fanficMode: FanficMode, options: { readonly accept?: boolean } = {}): Promise<string> {
    const { FanficCanonImporter } = await import("../agents/fanfic-canon-importer.js");
    const importer = new FanficCanonImporter(runtime.agentCtxFor("fanfic-canon-importer", bookId));
    const language = await runtime.resolveBookLanguageById(bookId);
    const result = await importer.importFromText(sourceText, sourceName, fanficMode, language);

    const bookDir = runtime.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    await mkdir(storyDir, { recursive: true });
    await writeFile(join(storyDir, "fanfic_canon.md"), result.fullDocument, "utf-8");

    await syncWorkSourceArtifacts({
      projectRoot: runtime.config.projectRoot,
      workId: bookId,
      accept: options.accept !== false,
      acceptPaths: ["source/story/fanfic_canon.md"],
    });
    return result.fullDocument;
  }

/** One-step fanfic book creation: create book + import canon + generate foundation */
export async function initFanficBook(runtime: PipelineExecutionContext, book: BookConfig, sourceText: string, sourceName: string, fanficMode: FanficMode): Promise<void> {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, book.id);
    const stageLanguage = await runtime.resolveBookLanguage(book);
    await prepareDraftBook(runtime, book);
    const bookDir = runtime.state.bookDir(book.id);
    try {
      runtime.logStage(stageLanguage, { zh: "导入同人正典", en: "importing fanfic canon" });
      const fanficCanon = await importFanficCanon(runtime, book.id, sourceText, sourceName, fanficMode, { accept: false });

      const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", book.id));
      runtime.logStage(stageLanguage, { zh: "生成同人基础设定", en: "generating fanfic foundation" });
      const foundation = await architect.generateFanficFoundation(book, fanficCanon, fanficMode, undefined, {
        onOutline: (outline) => persistDraftFoundationOutline(runtime, book.id, outline),
      });
      runtime.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(
        bookDir,
        foundation,
        book.language,
      );
      runtime.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await runtime.state.ensureControlDocuments(book.id, runtime.config.externalContext);

      runtime.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await mkdir(join(bookDir, "chapters"), { recursive: true });
      await runtime.state.saveChapterIndex(book.id, []);
      await runtime.state.snapshotState(book.id, 0);
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(runtime.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await preserveFailedWork(runtime, book.id, error);
    }
  }

/**
   * Create a side-story (番外) book: a standalone companion that inherits a
   * parent book's world/characters via parent_canon.md, but tells an INDEPENDENT
   * side plot that does not advance or contradict the parent's main-line state.
   * Reuses importCanon (which already builds the parent-canon reference for
   * side-story writing) + the standard original-foundation architect path.
   */
export async function initSpinoffBook(runtime: PipelineExecutionContext, book: BookConfig, parentBookId: string, direction?: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, book.id);
    const stageLanguage = await runtime.resolveBookLanguage(book);
    await prepareDraftBook(runtime, book);
    const bookDir = runtime.state.bookDir(book.id);
    if (direction?.trim()) await commitAtomicFileSet({ rootDir: bookDir, writes: [{ relativePath: "story/brief.md", content: direction }] });
    try {
      runtime.logStage(stageLanguage, { zh: "导入正传正典参照", en: "importing parent canon" });
      const parentCanon = await importCanon(runtime, book.id, parentBookId);

      const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", book.id));
      const resolvedLanguage = book.language;
      const spinoffContext = buildSpinoffFoundationContext(parentCanon, direction, resolvedLanguage);

      runtime.logStage(stageLanguage, { zh: "生成番外基础设定", en: "generating side-story foundation" });
      const foundation = await architect.generateFoundation(book, spinoffContext, undefined, {
        onOutline: (outline) => persistDraftFoundationOutline(runtime, book.id, outline),
      });

      runtime.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(bookDir, foundation, book.language);

      runtime.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await runtime.state.ensureControlDocuments(book.id, direction?.trim() || runtime.config.externalContext);

      runtime.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await mkdir(join(bookDir, "chapters"), { recursive: true });
      await runtime.state.saveChapterIndex(book.id, []);
      await runtime.state.snapshotState(book.id, 0);
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(runtime.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await preserveFailedWork(runtime, book.id, error);
    }
  }

/**
   * Create an imitation (仿写) book: an ORIGINAL story whose prose imitates the
   * voice of a reference work. The architect builds an original foundation from
   * the user's story idea; the reference text becomes the book's style_guide.md
   * so the writer mimics its style. The style guide is mandatory here (imitation
   * is the whole point), so a failure to generate it surfaces rather than being
   * silently skipped.
   */
export async function initImitationBook(runtime: PipelineExecutionContext, book: BookConfig, referenceText: string, storyIdea: string, sourceName?: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, book.id);
    await prepareDraftBook(runtime, book);
    await commitAtomicFileSet({ rootDir: runtime.state.bookDir(book.id), writes: [
      { relativePath: "story/imitation_reference.md", content: referenceText },
      { relativePath: "story/brief.md", content: storyIdea },
    ] });
    try {
      if (!(await runtime.state.isCompleteBookDirectory(runtime.state.bookDir(book.id)))) {
        await initBook(runtime, book, { externalContext: storyIdea });
      }
      const manifest = await loadWorkManifest(runtime.config.projectRoot, book.id);
      await saveWorkManifest(runtime.config.projectRoot, WorkManifestSchema.parse({
        ...manifest,
        status: "draft",
        updatedAt: new Date().toISOString(),
      }));
      const stageLanguage = await runtime.resolveBookLanguage(book);
      runtime.logStage(stageLanguage, { zh: "提取参考作品风格指纹", en: "extracting reference style fingerprint" });
      await generateStyleGuide(runtime, book.id, referenceText, sourceName?.trim() || "reference");
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(runtime.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await preserveFailedWork(runtime, book.id, error);
    }
  }
