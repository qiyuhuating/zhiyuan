import { buildStudioBookConfig, normalizeStudioPlatform } from "./book-create.js";
import { broadcast } from "./studio-event-bus.js";
import { PipelineRunner, computeAnalytics, confirmedCapabilityBinding, createBookFoundationTool, createFoundationRevisionTool, createResyncChapterStateTool, createReviseChapterTool, createWriteChaptersTool, executeExplicitCapabilityTool, saveChapterUserBrief, type ActionPayload, withStorySearchIndexReleased, workDirectory } from "@actalk/inkos-core";
import { join } from "node:path";
import { loadStudioBookListSummary } from "./startup-read-routes.js";
import { bookCreateStatus, completeBookExists, resolveCreatedBookIdFromDetails } from "./studio-book-runtime.js";
import { resolveStudioProfileSkills } from "./studio-language.js";
import type { Hono } from "hono";
import type { StateManager } from "@actalk/inkos-core";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerBookCreateRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  app.get("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const book = await state.loadBookConfig(id);
      const chapters = await state.loadChapterIndex(id);
      const nextChapter = await state.getNextChapterNumber(id);
      return c.json({ book, chapters, nextChapter });
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Book Create ---

  app.post("/api/v1/books/create", async (c) => {
    const body = await c.req.json<{
      title: string;
      genre: string;
      language?: string;
      platform?: string;
      chapterWordCount?: number;
      targetChapters?: number;
      blurb?: string;
    }>();

    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig(body, now);
    const bookId = bookConfig.id;
    const bookDir = state.bookDir(bookId);

    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(bookDir)) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }

    broadcast("book:creating", { bookId, title: body.title });
    bookCreateStatus.set(bookId, { status: "creating" });

    const pipeline = new PipelineRunner(await buildPipelineConfig());
    const foundationSkills = await resolveStudioProfileSkills(root, "longform-novel");
    const actionPayload: ActionPayload = {
      createBook: {
        title: body.title,
        ...(body.genre ? { genre: body.genre } : {}),
        ...(body.language === "en" || body.language === "zh" ? { language: body.language } : {}),
        ...(body.platform ? { platform: normalizeStudioPlatform(body.platform) } : {}),
        ...(body.chapterWordCount ? { chapterWordCount: body.chapterWordCount } : {}),
        ...(body.targetChapters ? { targetChapters: body.targetChapters } : {}),
      },
    };
    const tool = createBookFoundationTool(pipeline, {
      actionPayload,
      language: body.language === "en" ? "en" : "zh",
      workerSkills: () => foundationSkills,
    });
    const binding = confirmedCapabilityBinding("create_book")!;
    executeExplicitCapabilityTool({
      projectRoot: root,
      binding,
      tool,
      parameters: {
        instruction: body.blurb?.trim() || `Create ${body.title}`,
        title: body.title,
        ...(body.genre ? { genre: body.genre } : {}),
        ...(body.platform ? { platform: normalizeStudioPlatform(body.platform) } : {}),
        ...(body.language === "en" || body.language === "zh" ? { language: body.language } : {}),
        ...(body.targetChapters ? { targetChapters: body.targetChapters } : {}),
        ...(body.chapterWordCount ? { chapterWordCount: body.chapterWordCount } : {}),
      },
    }).then(
      async (result) => {
        const details = result.data as Readonly<Record<string, unknown>> | undefined;
        const createdBookId = resolveCreatedBookIdFromDetails(details);
        if (!createdBookId) {
          const error = "Book creation did not produce a completed book artifact.";
          bookCreateStatus.set(bookId, { status: "error", error });
          broadcast("book:error", { bookId, error });
          return;
        }
        if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
          const error = "Book creation artifact is incomplete on disk.";
          bookCreateStatus.set(createdBookId, { status: "error", error });
          broadcast("book:error", { bookId: createdBookId, error });
          return;
        }
        const book = await loadStudioBookListSummary(state, createdBookId);
        bookCreateStatus.delete(createdBookId);
        broadcast("book:created", { bookId: createdBookId, ...(book ? { book } : {}) });
      },
      (e: unknown) => {
        const error = e instanceof Error ? e.message : String(e);
        bookCreateStatus.set(bookId, { status: "error", error });
        broadcast("book:error", { bookId, error });
      },
    );

    return c.json({ status: "creating", bookId });
  });

  app.get("/api/v1/books/:id/create-status", async (c) => {
    const id = c.req.param("id");
    const status = bookCreateStatus.get(id);
    if (status) {
      return c.json(status);
    }
    // No in-memory entry. On success the entry is deleted, and a long architect
    // run (or a server restart) can also drop it — so a bare 404 is ambiguous
    // ("done" vs "never existed"). Check disk: if the foundation is fully
    // written, the book really is ready; report that truthfully.
    const { isBookFoundationComplete } = await import("@actalk/inkos-core");
    if (await isBookFoundationComplete(state.bookDir(id))) {
      return c.json({ status: "ready" });
    }
    return c.json({ status: "missing" }, 404);
  });
}

export function registerBookGenerationRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  // --- Analytics ---

  app.get("/api/v1/books/:id/analytics", async (c) => {
    const id = c.req.param("id");
    try {
      const chapters = await state.loadChapterIndex(id);
      return c.json(computeAnalytics(id, chapters));
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Actions ---

  app.post("/api/v1/books/:id/write-next", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ wordCount?: number }>().catch(() => ({ wordCount: undefined }));

    broadcast("write:start", { bookId: id });

    const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
    const [writingSkills, reviewSkills] = await Promise.all([
      resolveStudioProfileSkills(root, "longform-novel"),
      resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true }),
    ]);
    const tool = createWriteChaptersTool(pipeline, id, {
      workerSkills: (worker) => worker === "auditor" || worker === "reviser" ? reviewSkills : writingSkills,
    });
    executeExplicitCapabilityTool({
      projectRoot: root,
      binding: confirmedCapabilityBinding("write_next")!,
      tool,
      parameters: {
        instruction: "Write the next chapter for the active Work.",
        bookId: id,
        chapterCount: 1,
        ...(body.wordCount ? { chapterWordCount: body.wordCount } : {}),
      },
      workId: id,
    }).then(
      (result) => {
        const data = result.data as { chapters?: ReadonlyArray<{ chapterNumber: number; title: string; wordCount: number; observations?: unknown[] }> } | undefined;
        const chapter = data?.chapters?.at(-1);
        broadcast("write:complete", {
          bookId: id,
          ...(chapter ? { chapterNumber: chapter.chapterNumber, title: chapter.title, wordCount: chapter.wordCount, observationCount: chapter.observations?.length ?? 0 } : {}),
        });
      },
      (e) => {
        broadcast("write:error", { bookId: id, error: e instanceof Error ? e.message : String(e) });
      },
    );

    return c.json({ status: "writing", bookId: id });
  });

  app.post("/api/v1/books/:id/foundation/revise", async (c) => {
    const id = c.req.param("id");
    const { feedback } = await c.req.json<{ feedback?: string }>().catch(() => ({ feedback: undefined }));
    if (!feedback?.trim()) {
      return c.json({ error: "feedback is required" }, 400);
    }
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel");
      await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_foundation", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createFoundationRevisionTool(pipeline, id, { workerSkills: () => skills }),
        parameters: { instruction: feedback.trim(), bookId: id },
        workId: id,
      });
      broadcast("foundation:revised", { bookId: id });
      return c.json({ ok: true });
    } catch (e) {
      broadcast("foundation:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });
}

export function registerBookMaintenanceRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  // =============================================
  // NEW ENDPOINTS — CLI parity
  // =============================================

  // --- Book Delete ---

  app.delete("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);
    try {
      const { rm } = await import("node:fs/promises");
      await withStorySearchIndexReleased(join(bookDir,"story","memory.db"),()=>rm(bookDir, { recursive: true, force: true }));
      broadcast("book:deleted", { bookId: id });
      return c.json({ ok: true, bookId: id });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Book Update ---

  app.put("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    const updates = await c.req.json<{
      chapterWordCount?: number;
      targetChapters?: number;
      status?: string;
      language?: string;
    }>();
    try {
      const book = await state.loadBookConfig(id);
      const updated = {
        ...book,
        ...(updates.chapterWordCount !== undefined ? { chapterWordCount: Number(updates.chapterWordCount) } : {}),
        ...(updates.targetChapters !== undefined ? { targetChapters: Number(updates.targetChapters) } : {}),
        ...(updates.status !== undefined ? { status: updates.status as typeof book.status } : {}),
        ...(updates.language !== undefined ? { language: updates.language as "zh" | "en" } : {}),
        updatedAt: new Date().toISOString(),
      };
      await state.saveBookConfig(id, updated);
      return c.json({ ok: true, book: updated });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Write Rewrite (specific chapter) ---

  app.post("/api/v1/books/:id/rewrite/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body: { brief?: string } = await c.req
      .json<{ brief?: string }>()
      .catch(() => ({}));

    broadcast("rewrite:start", { bookId: id, chapter: chapterNum });
    try {
      if (Object.prototype.hasOwnProperty.call(body, "brief")) {
        await saveChapterUserBrief(state.bookDir(id), chapterNum, body.brief ?? "");
      }
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviseChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: {
          instruction: body.brief?.trim() || "Rework this chapter while preserving current Work authority.",
          bookId: id,
          chapterNumber: chapterNum,
          mode: "rework",
        },
        workId: id,
      });
      const result = action.data as { chapterNumber?: number; wordCount?: number; changed?: boolean } | undefined;
      broadcast("rewrite:complete", {
        bookId: id,
        chapterNumber: result?.chapterNumber ?? chapterNum,
        wordCount: result?.wordCount,
        changed: result?.changed,
      });
      return c.json({ status: "complete", bookId: id, chapter: chapterNum, result: action.data ?? action });
    } catch (e) {
      broadcast("rewrite:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/resync/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body: { brief?: string } = await c.req
      .json<{ brief?: string }>()
      .catch(() => ({}));

    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "resync_chapter_state", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createResyncChapterStateTool(pipeline, id),
        parameters: { bookId: id, chapterNumber: chapterNum },
        workId: id,
      });
      return c.json(action.data ?? action);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Detect Stats ---

  app.get("/api/v1/books/:id/detect/stats", async (c) => {
    const id = c.req.param("id");
    try {
      const { loadDetectionHistory, analyzeDetectionInsights } = await import("@actalk/inkos-core");
      const bookDir = state.bookDir(id);
      const history = await loadDetectionHistory(bookDir);
      const insights = analyzeDetectionInsights(history);
      return c.json(insights);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });
}
