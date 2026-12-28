import { broadcast } from "./studio-event-bus.js";
import { PipelineRunner, createFanficBookTool, createImitationBookTool, createImportCanonTool, createImportChaptersTool, createRefreshFanficCanonTool, createSpinoffBookTool, executeExplicitCapabilityTool, ingestMaterial } from "@actalk/inkos-core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildStudioBookConfig } from "./book-create.js";
import { loadStudioBookListSummary } from "./startup-read-routes.js";
import { resolveStudioProfileSkills } from "./studio-language.js";
import { MAX_CANON_UPLOAD_BYTES, storeProjectUpload } from "./studio-uploads.js";
import { bookCreateStatus, completeBookExists } from "./studio-book-runtime.js";
import type { Hono } from "hono";
import type { StateManager } from "@actalk/inkos-core";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerImportRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  // --- Import Chapters ---

  app.post("/api/v1/books/:id/import/chapters", async (c) => {
    const id = c.req.param("id");
    const { text, splitRegex } = await c.req.json<{ text: string; splitRegex?: string }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    broadcast("import:start", { bookId: id, type: "chapters" });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "import_chapters", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createImportChaptersTool(pipeline, id, root, { defaultSkills: skills }),
        workId: id,
        parameters: { bookId: id, sourceText: text, sourceName: "Studio import", splitPattern: splitRegex },
        signal: c.req.raw.signal,
      });
      const result = action.data as { readonly importedCount: number };
      broadcast("import:complete", { bookId: id, type: "chapters", count: result.importedCount });
      return c.json(result);
    } catch (e) {
      broadcast("import:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Import Canon ---

  app.post("/api/v1/books/:id/import/canon", async (c) => {
    const id = c.req.param("id");
    const { fromBookId } = await c.req.json<{ fromBookId: string }>();
    if (!fromBookId) return c.json({ error: "fromBookId is required" }, 400);

    broadcast("import:start", { bookId: id, type: "canon" });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "import_canon", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createImportCanonTool(pipeline, id),
        workId: id,
        parameters: { parentBookId: fromBookId },
        signal: c.req.raw.signal,
      });
      broadcast("import:complete", { bookId: id, type: "canon" });
      return c.json({ ok: true, result: action.data });
    } catch (e) {
      broadcast("import:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/import/canon/upload", async (c) => {
    const body: { filename?: string; dataUrl?: string } = await c.req.json().catch(() => ({}));
    const result = await storeProjectUpload(root, body, {
      scope: "canon",
      fallbackName: "canon-source",
      maxBytes: MAX_CANON_UPLOAD_BYTES,
      errorCode: "INVALID_CANON_UPLOAD",
    });
    return c.json(result);
  });

  app.post("/api/v1/books/:id/import/canon-file", async (c) => {
    const id = c.req.param("id");
    const body: { filePath?: string; filename?: string } = await c.req.json().catch(() => ({}));
    if (!body.filePath?.trim()) return c.json({ error: "filePath is required" }, 400);

    broadcast("import:start", { bookId: id, type: "canon-file" });
    try {
      await state.loadBookConfig(id);
      const material = await ingestMaterial(root, {
        sourceKind: "file",
        filePath: body.filePath,
        filename: body.filename,
        title: body.filename?.replace(/\.[^.]+$/u, ""),
        purpose: "reference",
      });
      const sourceText = await readFile(join(root, material.markdownPath), "utf-8");
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import", "inkos-fanfic-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "refresh_fanfic_canon", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createRefreshFanficCanonTool(pipeline, root, id, { defaultSkills: skills }),
        workId: id,
        parameters: { sourceText, sourceName: material.title, mode: "canon" },
        signal: c.req.raw.signal,
      });
      broadcast("import:complete", { bookId: id, type: "canon-file", materialId: material.id });
      return c.json({ ok: true, material, result: action.data });
    } catch (error) {
      broadcast("import:error", { bookId: id, type: "canon-file", error: String(error) });
      return c.json({ error: String(error) }, 500);
    }
  });

  // --- Fanfic Init ---

  app.post("/api/v1/fanfic/init", async (c) => {
    const body = await c.req.json<{
      title: string; sourceText: string; sourceName?: string;
      mode?: string; genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title || !body.sourceText) {
      return c.json({ error: "title and sourceText are required" }, 400);
    }

    const now = new Date().toISOString();
    const bookId = body.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "-").replace(/-+/g, "-").slice(0, 30);

    const bookConfig = {
      id: bookId,
      title: body.title,
      platform: (body.platform ?? "other") as "other",
      genre: (body.genre ?? "other") as "xuanhuan",
      status: "outlining" as const,
      targetChapters: body.targetChapters ?? 100,
      chapterWordCount: body.chapterWordCount ?? 3000,
      fanficMode: body.mode?.trim() || "canon",
      ...(body.language ? { language: body.language as "zh" | "en" } : {}),
      createdAt: now,
      updatedAt: now,
    };

    broadcast("fanfic:start", { bookId, title: body.title });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import", "inkos-fanfic-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "adaptation", actionId: "fanfic_create", profileId: "workspace-default", risk: "recoverable-write" },
        tool: createFanficBookTool(pipeline, root, { defaultSkills: skills }),
        parameters: {
          title: bookConfig.title,
          sourceText: body.sourceText,
          sourceName: body.sourceName ?? "source",
          mode: body.mode ?? "canon",
          genre: bookConfig.genre,
          platform: bookConfig.platform,
          language: bookConfig.language,
          targetChapters: bookConfig.targetChapters,
          chapterWordCount: bookConfig.chapterWordCount,
        },
      });
      const createdBookId = (action.data as { bookId?: string } | undefined)?.bookId ?? bookId;
      broadcast("fanfic:complete", { bookId });
      return c.json({ ok: true, bookId: createdBookId });
    } catch (e) {
      broadcast("fanfic:error", { bookId, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Fanfic Show (read canon) ---

  app.get("/api/v1/books/:id/fanfic", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);
    try {
      const content = await readFile(join(bookDir, "story", "fanfic_canon.md"), "utf-8");
      return c.json({ bookId: id, content });
    } catch {
      return c.json({ bookId: id, content: null });
    }
  });

  // --- Side-story (番外) init: companion book inheriting a parent's canon ---

  app.post("/api/v1/spinoff/init", async (c) => {
    const body = await c.req.json<{
      title: string; parentBookId: string; direction?: string;
      genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title?.trim() || !body.parentBookId?.trim()) {
      return c.json({ error: "title and parentBookId are required" }, 400);
    }
    let parent;
    try {
      parent = await state.loadBookConfig(body.parentBookId);
    } catch {
      return c.json({ error: `Parent book "${body.parentBookId}" not found` }, 404);
    }
    const language = (body.language ?? parent.language) as "zh" | "en" | undefined;
    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig({
      title: body.title,
      genre: body.genre ?? parent.genre ?? "other",
      platform: body.platform ?? parent.platform,
      targetChapters: body.targetChapters ?? parent.targetChapters,
      chapterWordCount: body.chapterWordCount ?? parent.chapterWordCount,
      ...(language ? { language } : {}),
    }, now);
    const bookId = bookConfig.id;
    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(state.bookDir(bookId))) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }
    broadcast("spinoff:start", { bookId, title: body.title, parentBookId: body.parentBookId });
    bookCreateStatus.set(bookId, { status: "creating" });
    void (async () => {
      try {
        const pipeline = new PipelineRunner(await buildPipelineConfig());
        const skills = await resolveStudioProfileSkills(root, "longform-novel", {
          extraSkillIds: ["inkos-spinoff-writing"],
        });
        await executeExplicitCapabilityTool({
          projectRoot: root,
          binding: { capabilityId: "adaptation", actionId: "spinoff_create", profileId: "workspace-default", risk: "recoverable-write" },
          tool: createSpinoffBookTool(pipeline, root, { defaultSkills: skills }),
          parameters: {
            title: bookConfig.title,
            parentBookId: body.parentBookId,
            direction: body.direction,
            genre: bookConfig.genre,
            platform: bookConfig.platform,
            language: bookConfig.language,
            targetChapters: bookConfig.targetChapters,
            chapterWordCount: bookConfig.chapterWordCount,
          },
        });
        const book = await loadStudioBookListSummary(state, bookId);
        bookCreateStatus.delete(bookId);
        broadcast("spinoff:complete", { bookId });
        broadcast("book:created", { bookId, ...(book ? { book } : {}) });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        bookCreateStatus.set(bookId, { status: "error", error });
        broadcast("spinoff:error", { bookId, error });
        broadcast("book:error", { bookId, error });
      }
    })();
    return c.json({ status: "creating", bookId });
  });

  // --- Imitation (仿写) init: original story imitating a reference work's style ---

  app.post("/api/v1/imitation/init", async (c) => {
    const body = await c.req.json<{
      title: string; referenceText: string; storyIdea: string; sourceName?: string;
      genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title?.trim() || !body.referenceText?.trim() || !body.storyIdea?.trim()) {
      return c.json({ error: "title, referenceText and storyIdea are required" }, 400);
    }
    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig({
      title: body.title,
      genre: body.genre ?? "other",
      platform: body.platform,
      targetChapters: body.targetChapters,
      chapterWordCount: body.chapterWordCount,
      ...(body.language ? { language: body.language as "zh" | "en" } : {}),
    }, now);
    const bookId = bookConfig.id;
    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(state.bookDir(bookId))) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }
    broadcast("imitation:start", { bookId, title: body.title });
    bookCreateStatus.set(bookId, { status: "creating" });
    void (async () => {
      try {
        const pipeline = new PipelineRunner(await buildPipelineConfig());
        const skills = await resolveStudioProfileSkills(root, "longform-novel", {
          extraSkillIds: ["inkos-imitation-writing"],
        });
        await executeExplicitCapabilityTool({
          projectRoot: root,
          binding: { capabilityId: "adaptation", actionId: "imitation_create", profileId: "workspace-default", risk: "recoverable-write" },
          tool: createImitationBookTool(pipeline, root, { defaultSkills: skills }),
          parameters: {
            title: bookConfig.title,
            referenceText: body.referenceText,
            storyIdea: body.storyIdea,
            sourceName: body.sourceName,
            genre: bookConfig.genre,
            platform: bookConfig.platform,
            language: bookConfig.language,
            targetChapters: bookConfig.targetChapters,
            chapterWordCount: bookConfig.chapterWordCount,
          },
        });
        const book = await loadStudioBookListSummary(state, bookId);
        bookCreateStatus.delete(bookId);
        broadcast("imitation:complete", { bookId });
        broadcast("book:created", { bookId, ...(book ? { book } : {}) });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        bookCreateStatus.set(bookId, { status: "error", error });
        broadcast("imitation:error", { bookId, error });
        broadcast("book:error", { bookId, error });
      }
    })();
    return c.json({ status: "creating", bookId });
  });
}
