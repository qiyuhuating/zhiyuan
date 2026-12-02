import { type BookConfig } from "../models/book.js";
import { WorkManifestSchema, type WorkManifest } from "../harness/contracts.js";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { join } from "node:path";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readCharacterContext, readStoryFrame, readVolumeMap } from "../utils/outline-paths.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { type InitBookOptions } from "./pipeline-contracts.js";
import { generateStyleGuide } from "./pipeline-chapter-import.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

export async function prepareDraftBook(runtime: PipelineExecutionContext, book: BookConfig): Promise<void> {
    let manifest: WorkManifest;
    try {
      manifest = await loadWorkManifest(runtime.config.projectRoot, book.id);
      if (!createBuiltInWorkProfileRegistry(runtime.config.projectRoot).require(manifest.profileId).capabilityIds.includes("longform")) {
        throw new Error(`Work "${book.id}" does not declare long-form production capability.`);
      }
      if (manifest.status !== "draft" && await runtime.state.isCompleteBookDirectory(runtime.state.bookDir(book.id))) {
        throw new Error(`Book "${book.id}" already exists as a completed Work.`);
      }
      manifest = WorkManifestSchema.parse({
        ...manifest,
        title: book.title,
        language: book.language,
        status: "draft",
        metadata: {
          ...manifest.metadata,
          genre: book.genre,
          platform: book.platform,
          ...(book.fanficMode ? { fanficMode: book.fanficMode } : {}),
        },
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      manifest = createWorkManifest({
        id: book.id,
        title: book.title,
        profileId: "longform-novel",
        language: book.language,
        status: "draft",
        now: book.createdAt,
        lineage: book.parentBookId
          ? [{ relation: "derived-from", sourceWorkId: book.parentBookId }]
          : [],
        metadata: {
          genre: book.genre,
          platform: book.platform,
          ...(book.fanficMode ? { fanficMode: book.fanficMode } : {}),
        },
      });
    }
    await saveWorkManifest(runtime.config.projectRoot, manifest);
    await runtime.state.saveBookConfigAt(runtime.state.bookDir(book.id), book);
    await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: false });
  }

export async function preserveFailedWork(runtime: PipelineExecutionContext, bookId: string, originalError: unknown): Promise<never> {
    try {
      const manifest = await loadWorkManifest(runtime.config.projectRoot, bookId);
      await saveWorkManifest(runtime.config.projectRoot, WorkManifestSchema.parse({
        ...manifest,
        status: "draft",
        updatedAt: new Date().toISOString(),
      }));
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: bookId, accept: false });
    } catch (recordError) {
      if ((recordError as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new AggregateError([originalError, recordError], `Work creation failed and candidate artifacts could not be recorded: ${bookId}`);
      }
    }
    throw new Error(
      `Work creation is incomplete; draft Work "${bookId}" and its candidate artifacts were preserved. ${originalError instanceof Error ? originalError.message : String(originalError)}`,
      { cause: originalError },
    );
  }

export async function initBook(runtime: PipelineExecutionContext, book: BookConfig, options: InitBookOptions = {}): Promise<void> {
    await prepareDraftBook(runtime, book);
    if (await runtime.state.isCompleteBookDirectory(runtime.state.bookDir(book.id))) {
      const saved = await loadWorkManifest(runtime.config.projectRoot, book.id);
      const foundationPaths = saved.artifacts.flatMap(artifact => artifact.revisions.map(revision => revision.path))
        .filter(path => path === "source/book.json" || path === "source/chapters/index.json" || path.startsWith("source/story/"));
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: true, acceptPaths: foundationPaths });
      return;
    }
    const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", book.id));
    const bookDir = runtime.state.bookDir(book.id);
    const stagingBookDir = join(
      runtime.state.booksDir,
      `.tmp-book-create-${book.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    const stageLanguage = await runtime.resolveBookLanguage(book);
    const effectiveExternalContext = options.externalContext ?? runtime.config.externalContext;
    if (effectiveExternalContext?.trim()) {
      await commitAtomicFileSet({ rootDir: bookDir, writes: [
        { relativePath: "story/brief.md", content: effectiveExternalContext },
      ] });
    }

    runtime.logStage(stageLanguage, { zh: "生成基础设定", en: "generating foundation" });
    const foundation = await architect.generateFoundation(book, effectiveExternalContext, undefined, {
        onOutline: (outline) => persistDraftFoundationOutline(runtime, book.id, outline),
      }).catch((error) => preserveFailedWork(runtime, book.id, error));
    try {
      runtime.logStage(stageLanguage, { zh: "保存书籍配置", en: "saving book config" });
      await runtime.state.saveBookConfigAt(stagingBookDir, book);

      runtime.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(
        stagingBookDir,
        foundation,
        book.language,
      );

      if (effectiveExternalContext && effectiveExternalContext.trim().length > 0) {
        const storyDir = join(stagingBookDir, "story");
        await mkdir(storyDir, { recursive: true });
        await writeFile(join(storyDir, "brief.md"), effectiveExternalContext, "utf-8");
      }

      runtime.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await runtime.state.ensureControlDocumentsAt(
        stagingBookDir,
        book.language,
        options.authorIntent ?? effectiveExternalContext,
      );
      if (options.currentFocus?.trim()) {
        await writeFile(
          join(stagingBookDir, "story", "current_focus.md"),
          options.currentFocus.trimEnd() + "\n",
          "utf-8",
        );
      }

      await runtime.state.saveChapterIndexAt(stagingBookDir, []);

      runtime.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await runtime.state.snapshotStateAt(stagingBookDir, 0);

      if (await runtime.pathExists(bookDir)) {
        if (await runtime.state.isCompleteBookDirectory(bookDir)) {
          throw new Error(`Book "${book.id}" already exists as a Work. Use a different title or delete the existing book first.`);
        }
      }
      const writes: Array<{ relativePath: string; content: string }> = [];
      const collect = async (directory: string): Promise<void> => {
        for (const entry of await readdir(join(stagingBookDir, directory), { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) await collect(path);
          else if (entry.isFile()) writes.push({ relativePath: path, content: await readFile(join(stagingBookDir, path), "utf8") });
        }
      };
      await collect("");
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: book.id, accept: true,
        writes: writes.map(write => ({...write,relativePath: join("works", book.id, "source", write.relativePath)})),
      });
      await rm(stagingBookDir, { recursive: true, force: true });
    } catch (error) {
      try {
        await rm(stagingBookDir, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Work creation failed and staging cleanup was incomplete: ${book.id}`,
        );
      }
      await preserveFailedWork(runtime, book.id, error);
    }
  }

export async function persistDraftFoundationOutline(runtime: PipelineExecutionContext, bookId: string, outline: { readonly storyFrame: string; readonly volumeMap: string }): Promise<void> {
    await commitAtomicFileSet({
      rootDir: runtime.state.bookDir(bookId),
      writes: [
        { relativePath: join("story", "outline", "story_frame.md"), content: `${outline.storyFrame.trim()}\n` },
        { relativePath: join("story", "outline", "volume_map.md"), content: `${outline.volumeMap.trim()}\n` },
      ],
    });
    await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: bookId, accept: false });
  }

/** Revise an existing Work foundation without touching runtime chapter state. */
export async function reviseFoundation(runtime: PipelineExecutionContext, bookId: string, feedback: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, bookId);
    const bookDir = runtime.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    // Accepting imported canon can make the Work active before its foundation
    // exists. Recovery depends on persisted readiness, not that coarse status.
    if (!(await runtime.state.isCompleteBookDirectory(bookDir))
      || !(await runtime.pathExists(join(storyDir, "state", "manifest.json")))) {
      await recoverDraftFoundation(runtime, bookId, feedback);
      return;
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = join(storyDir, `.backup-foundation-${timestamp}`);
    await mkdir(backupDir, { recursive: true });
    await copyDirShallow(runtime, join(storyDir, "outline"), join(backupDir, "outline"));
    await copyDirRecursive(runtime, join(storyDir, "roles"), join(backupDir, "roles"));
    await writeFile(
      join(backupDir, "book_rules.md"),
      await readFile(join(storyDir, "book_rules.md"), "utf-8"),
      "utf-8",
    );

    const book = await runtime.state.loadBookConfig(bookId);
    const [oldStoryFrame, oldVolumeMap, oldBookRules, oldRoles] = await Promise.all([
      readStoryFrame(bookDir),
      readVolumeMap(bookDir),
      readFile(join(storyDir, "book_rules.md"), "utf-8"),
      readCharacterContext(bookDir),
    ]);

    const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", bookId));
    const foundation = await architect.generateFoundation(book, undefined, undefined, {
      reviseFrom: {
        storyFrame: oldStoryFrame,
        volumeMap: oldVolumeMap,
        bookRules: oldBookRules,
        roles: oldRoles,
        userFeedback: feedback,
      },
    });

    await architect.writeFoundationFiles(
      bookDir,
      foundation,
      book.language,
      "revise",
    );
    await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: bookId, accept: true , acceptPaths: await changedWorkSourcePaths(runtime.config.projectRoot, bookId, sourceBefore) });
  }

/** Complete a preserved draft without discarding its canon or revision history. */
export async function recoverDraftFoundation(runtime: PipelineExecutionContext, bookId: string, feedback: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, bookId);
    const bookDir = runtime.state.bookDir(bookId);
    const chapters = await runtime.state.loadChapterIndex(bookId);
    if (chapters.length > 0) {
      throw Object.assign(new Error("Cannot initialize draft state over existing chapters."), { code: "DRAFT_HAS_CHAPTERS" });
    }
    const book = await runtime.state.loadBookConfig(bookId);
    const context: string[] = [];
    for (const path of ["brief.md", "author_intent.md", "parent_canon.md", "fanfic_canon.md", "style_guide.md", "outline/story_frame.md", "outline/volume_map.md"]) {
      try { context.push(`## ${path}\n${await readFile(join(bookDir, "story", path), "utf8")}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    context.push(feedback);
    const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", bookId));
    try {
      const foundation = await architect.generateFoundation(book, context.join("\n\n"));
      await architect.writeFoundationFiles(bookDir, foundation, book.language, "revise");
      if (!(await runtime.pathExists(join(bookDir, "story", "state", "manifest.json")))) {
        await createInitialRuntimeState({ bookDir, language: book.language, hooks: foundation.initialHooks });
      }
      await runtime.state.ensureControlDocuments(bookId, feedback);
      await runtime.state.saveChapterIndex(bookId, []);
      await runtime.state.snapshotState(bookId, 0);
      const referencePath = join(bookDir, "story", "imitation_reference.md");
      if (await runtime.pathExists(referencePath)) {
        await generateStyleGuide(runtime, bookId, await readFile(referencePath, "utf8"), "Preserved imitation reference");
      }
      await syncWorkSourceArtifacts({ projectRoot: runtime.config.projectRoot, workId: bookId, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(runtime.config.projectRoot, bookId, sourceBefore)] });
    } catch (error) {
      await preserveFailedWork(runtime, bookId, error);
    }
  }

export async function copyDirShallow(runtime: PipelineExecutionContext, src: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
      const content = await readFile(join(src, entry.name), "utf-8");
      await writeFile(join(dest, entry.name), content, "utf-8");
    }));
  }

export async function copyDirRecursive(runtime: PipelineExecutionContext, src: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      if (entry.isDirectory()) {
        await copyDirRecursive(runtime, srcPath, destPath);
      } else if (entry.isFile()) {
        const content = await readFile(srcPath, "utf-8");
        await writeFile(destPath, content, "utf-8");
      }
    }
  }
