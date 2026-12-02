import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { ChapterExportSourceError, DEFAULT_REVISE_MODE, PipelineRunner, appendActivatedSkillGuidance, buildExportArtifact, createExportBookTool, createGenerateStyleGuideTool, createLLMClient, createReviewChapterTool, createReviseChapterTool, deleteLatestChapter, executeEditTransaction, executeExplicitCapabilityTool, hydrateActivatedSkillGuidance, listChapterVersions, readChapterPlanDocument, readChapterUserBrief, readChapterVersion, runWorkerAgent, saveChapterUserBrief } from "@actalk/inkos-core";
import { broadcast } from "./studio-event-bus.js";
import { resolveStudioProfileSkills } from "./studio-language.js";
import type { Hono } from "hono";
import type { StateManager } from "@actalk/inkos-core";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerChapterRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  // --- Chapters ---

  app.get("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const bookDir = state.bookDir(id);
    const chaptersDir = join(bookDir, "chapters");

    try {
      const files = await readdir(chaptersDir);
      const paddedNum = String(num).padStart(4, "0");
      const match = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
      if (!match) return c.json({ error: "Chapter not found" }, 404);
      const content = await readFile(join(chaptersDir, match), "utf-8");
      return c.json({ chapterNumber: num, filename: match, content });
    } catch {
      return c.json({ error: "Chapter not found" }, 404);
    }
  });

  app.get("/api/v1/books/:id/chapters/:num/workspace", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: "Invalid chapter number" }, 400);
    }
    try {
      const bookDir = state.bookDir(id);
      const [brief, plan, versions, index] = await Promise.all([
        readChapterUserBrief(bookDir, num),
        readChapterPlanDocument(bookDir, num),
        listChapterVersions(bookDir, num),
        state.loadChapterIndex(id),
      ]);
      const latestChapter = index.reduce((latest, chapter) => Math.max(latest, chapter.number), 0);
      return c.json({
        chapterNumber: num,
        brief,
        plan,
        versions,
        canDelete: num === latestChapter,
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.put("/api/v1/books/:id/chapters/:num/workspace/brief", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body: { brief?: unknown } = await c.req.json<{ brief?: unknown }>().catch(() => ({}));
    if (!Number.isInteger(num) || num < 1 || typeof body.brief !== "string") {
      return c.json({ error: "A valid chapter number and brief string are required" }, 400);
    }
    try {
      await saveChapterUserBrief(state.bookDir(id), num, body.brief);
      return c.json({ ok: true, chapterNumber: num, brief: body.brief.trim() });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/workspace/inspiration", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body: { brief?: unknown } = await c.req.json<{ brief?: unknown }>().catch(() => ({}));
    if (!Number.isInteger(num) || num < 1 || (body.brief !== undefined && typeof body.brief !== "string")) {
      return c.json({ error: "A valid chapter number and optional brief string are required" }, 400);
    }
    try {
      const bookDir = state.bookDir(id);
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const paddedNum = String(num).padStart(4, "0");
      const chapterFile = files.find((file) => file.startsWith(paddedNum) && file.endsWith(".md"));
      if (!chapterFile) {
        return c.json({ error: "Chapter not found" }, 404);
      }
      const [chapter, persistedBrief, plan, book, pipelineConfig] = await Promise.all([
        readFile(join(chaptersDir, chapterFile), "utf-8"),
        readChapterUserBrief(bookDir, num),
        readChapterPlanDocument(bookDir, num),
        state.loadBookConfig(id),
        buildPipelineConfig({ bookIdForSettings: id }),
      ]);
      const language = book.language === "en" ? "en" : "zh";
      const requestedBrief = typeof body.brief === "string" ? body.brief.trim() : "";
      const inspirationSkills = await hydrateActivatedSkillGuidance(
        await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true }),
        [requestedBrief || persistedBrief, plan, chapter].filter(Boolean).join("\n\n"),
      );
      const response = await runWorkerAgent(
        pipelineConfig.client,
        pipelineConfig.model,
        appendActivatedSkillGuidance([
          {
            role: "system",
            content: language === "en"
              ? "Generate one optional Markdown inspiration card for revising the supplied chapter with the activated Skills. This is read-only advice: do not rewrite the chapter, alter canon, or claim persistence."
              : "按已激活的 Skills，为所给章节生成一张可选的 Markdown 修订灵感卡。这是只读建议：不要代写整章、改变正典或声称已经落盘。",
          },
          {
            role: "user",
            content: [
              language === "en" ? `Book: ${book.title}` : `书名：${book.title}`,
              language === "en" ? `Chapter: ${num}` : `章节：第${num}章`,
              requestedBrief || persistedBrief
                ? `${language === "en" ? "Current user brief" : "当前用户提示"}:\n${requestedBrief || persistedBrief}`
                : "",
              plan ? `${language === "en" ? "Generated chapter plan" : "系统章节计划"}:\n${plan}` : "",
              `${language === "en" ? "Current chapter" : "当前章节"}:\n${chapter}`,
            ].filter(Boolean).join("\n\n"),
          },
        ], inspirationSkills),
        { temperature: 0.9, maxTokens: 600, signal: c.req.raw.signal },
      );
      const card = response.content.trim();
      if (!card) {
        throw new Error("The model returned an empty inspiration card");
      }
      return c.json({ chapterNumber: num, card });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/chapters/:num/versions/:versionId", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    try {
      const content = await readChapterVersion(
        state.bookDir(id),
        num,
        c.req.param("versionId"),
      );
      return c.json({ chapterNumber: num, versionId: c.req.param("versionId"), content });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 404);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/versions/:versionId/restore", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const fullText = await readChapterVersion(
        state.bookDir(id),
        num,
        c.req.param("versionId"),
      );
      const result = await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        {
          kind: "chapter-replace",
          bookId: id,
          chapterNumber: num,
          fullText,
          versionSource: "restore",
        },
      );
      broadcast("chapter:restored", { bookId: id, chapterNumber: num });
      return c.json({ ok: true, chapterNumber: num, versionId: c.req.param("versionId"), result });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  app.delete("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const result = await deleteLatestChapter(state, id, { chapterNumber: num });
      broadcast("chapter:deleted", { bookId: id, chapterNumber: result.deletedChapter });
      return c.json({ ok: true, ...result });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    } finally {
      await releaseLock();
    }
  });

  // --- Chapter Save ---

  app.put("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const { content } = await c.req.json<{ content: string }>();

    const releaseLock = await state.acquireBookLock(id);
    try {
      const result = await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        {
          kind: "chapter-replace",
          bookId: id,
          chapterNumber: num,
          fullText: content,
          versionSource: "manual",
        },
      );
      return c.json({ ok: true, chapterNumber: num, result });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });
}

export function registerChapterReviewRoutes(app:Hono,root:string,state:StateManager,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  // --- Audit ---

  app.post("/api/v1/books/:id/audit/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    broadcast("audit:start", { bookId: id, chapter: chapterNum });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "review_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviewChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: { bookId: id, chapterNumber: chapterNum },
        workId: id,
      });
      const result = action.data as { summary?: string; observations?: unknown[] } | undefined;
      broadcast("review:complete", { bookId: id, chapter: chapterNum, observationCount: result?.observations?.length ?? 0 });
      return c.json({ summary: result?.summary ?? action.summary, observations: result?.observations ?? [] });
    } catch (e) {
      broadcast("audit:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Revise ---

  app.post("/api/v1/books/:id/revise/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body = await c.req.json<{ mode?: string; brief?: string }>();

    broadcast("revise:start", { bookId: id, chapter: chapterNum });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const normalizedMode = body.mode ?? DEFAULT_REVISE_MODE;
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviseChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: {
          instruction: body.brief?.trim() || "Revise the chapter using its current review observations.",
          bookId: id,
          chapterNumber: chapterNum,
          mode: normalizedMode,
        },
        workId: id,
      });
      broadcast("revise:complete", { bookId: id, chapter: chapterNum });
      return c.json(action.data ?? action);
    } catch (e) {
      broadcast("revise:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Export ---

  app.get("/api/v1/books/:id/export", async (c) => {
    const id = c.req.param("id");
    const format = (c.req.query("format") ?? "txt") as string;

    try {
      const artifact = await buildExportArtifact(state, id, {
        format: format as "txt" | "md" | "epub",
      });
      const responseBody = typeof artifact.payload === "string"
        ? artifact.payload
        : new Uint8Array(artifact.payload);
      return new Response(responseBody, {
        headers: {
          "Content-Type": artifact.contentType,
          "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
        },
      });
    } catch (error) {
      if (error instanceof ChapterExportSourceError) return c.json({error:error.message,code:error.code,details:error.details},409);
      return c.json({ error: "Export failed" }, 500);
    }
  });

  // --- Export to file (save to project dir) ---

  app.post("/api/v1/books/:id/export-save", async (c) => {
    const id = c.req.param("id");
    const { format } = await c.req.json<{ format?: string }>().catch(() => ({ format: "txt" }));
    const fmt = format ?? "txt";

    try {
      const bookDir = state.bookDir(id);
      const outputPath = join(bookDir, `${id}.${fmt === "epub" ? "epub" : fmt}`);
      const tool = createExportBookTool(state, id, { outputPath });
      const result = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "export_book",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool,
        workId: id,
        parameters: {
          format: fmt,
        },
      });
      const details = result.data as Readonly<Record<string, unknown>> | undefined;
      return c.json({
        ok: true,
        path: (details?.outputPath as string | undefined) ?? outputPath,
        format: fmt,
        chapters: (details?.chaptersExported as number | undefined) ?? 0,
      });
    } catch (e) {
      if (e instanceof ChapterExportSourceError) return c.json({error:e.message,code:e.code,details:e.details},409);
      return c.json({ error: String(e) }, 500);
    }
  });
}

export function registerStyleRoutes(app:Hono,root:string,pipeline:StudioPipelineContext) {
  const {loadCurrentProjectConfig,buildPipelineConfig}=pipeline;

  // --- Style Analyze ---

  app.post("/api/v1/style/analyze", async (c) => {
    const { text, sourceName, language } = await c.req.json<{ text: string; sourceName: string; language?: "zh" | "en" }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    try {
      const { compileStyleGuide } = await import("@actalk/inkos-core");
      const config = await loadCurrentProjectConfig();
      const guide = await compileStyleGuide({
        client: createLLMClient(config.llm),
        model: config.llm.model,
        projectRoot: root,
        referenceText: text,
        sourceName: sourceName ?? "unknown",
        language: language ?? (config.language === "en" ? "en" : "zh"),
      });
      return c.json({ guide });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Style Import to Book ---

  app.post("/api/v1/books/:id/style/import", async (c) => {
    const id = c.req.param("id");
    const { text, sourceName } = await c.req.json<{ text: string; sourceName: string }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    broadcast("style:start", { bookId: id });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-long-story-analysis", "inkos-imitation-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "generate_style_guide", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createGenerateStyleGuideTool(pipeline, id, { activeSkills: () => skills }),
        workId: id,
        parameters: { referenceText: text, sourceName: sourceName ?? "unknown" },
        signal: c.req.raw.signal,
      });
      broadcast("style:complete", { bookId: id });
      return c.json({ ok: true, result: action.data });
    } catch (e) {
      broadcast("style:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });
}
