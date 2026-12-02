import { PipelineRunner, createBuiltInWorkProfileRegistry, createTranslationCreateTool, createTranslationExportTool, createTranslationRunTool, executeExplicitCapabilityTool, listWorkManifests, loadAvailableAgentSkills, loadTranslationChapter, loadTranslationManifest, resolveProfileSkillActivations, translationProjectDir } from "@actalk/inkos-core";
import { isSafeBookId } from "./safety.js";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { ApiError } from "./errors.js";
import { storeTranslationUpload } from "./studio-uploads.js";
import type { Hono } from "hono";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerTranslationRoutes(app:Hono,root:string,pipeline:StudioPipelineContext) {
  const {buildPipelineConfig}=pipeline;

  app.get("/api/v1/translations", async (c) => {
    const translations: Array<{ projectId: string; title: string; sourceLanguage: string; targetLanguage: string; chapters: number }> = [];
    for (const work of await listWorkManifests(root, "translation")) {
      try {
        const manifest = await loadTranslationManifest(root, work.id);
        translations.push({
          projectId: work.id,
          title: manifest.title,
          sourceLanguage: manifest.sourceLanguage,
          targetLanguage: manifest.targetLanguage,
          chapters: manifest.chapters.length,
        });
      } catch {
        // Skip dirs without a valid translation manifest.
      }
    }
    translations.sort((a, b) => b.projectId.localeCompare(a.projectId));
    return c.json({ translations });
  });

  app.post("/api/v1/translations/upload", async (c) => {
    const body: { filename?: string; dataUrl?: string } = await c.req.json().catch(() => ({}));
    const result = await storeTranslationUpload(root, body);
    return c.json(result);
  });

  app.post("/api/v1/translations/create", async (c) => {
    const body: {
      filePath?: string;
      sourceLanguage?: string;
      targetLanguage?: string;
      title?: string;
      segmentMaxChars?: number;
    } = await c.req.json().catch(() => ({}));
    if (!body.filePath?.trim()) {
      return c.json({ error: { code: "MISSING_FILE_PATH", message: "filePath is required" } }, 400);
    }
    if (!body.sourceLanguage?.trim() || !body.targetLanguage?.trim()) {
      return c.json({ error: { code: "MISSING_LANGUAGES", message: "sourceLanguage and targetLanguage are required" } }, 400);
    }
    const result = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: { capabilityId: "translation", actionId: "translation_create", profileId: "translation", risk: "recoverable-write" },
      tool: createTranslationCreateTool(root),
      parameters: {
        filePath: body.filePath,
        sourceLanguage: body.sourceLanguage,
        targetLanguage: body.targetLanguage,
        title: body.title,
        segmentMaxChars: body.segmentMaxChars,
      },
    });
    const details = result.data as {
      manifest: { id: string; title: string };
      manifestPath: string;
      sourcePath: string;
    };
    return c.json({
      ...details,
      projectId: details.manifest.id,
      title: details.manifest.title,
    });
  });

  app.get("/api/v1/translations/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    try {
      const manifest = await loadTranslationManifest(root, id);
      const reportPath = join(translationProjectDir(root, id), "review-report.md");
      const report = await readFile(reportPath, "utf-8").catch(() => "");
      const chapters = await Promise.all(manifest.chapters.map(async (chapter) => {
        const source = await loadTranslationChapter(root, chapter.sourcePath);
        const translated = await loadTranslationChapter(root, chapter.translatedPath).catch(() => ({
          ...source,
          segments: [],
        }));
        const targets = new Map(translated.segments.map((segment) => [segment.index, segment]));
        return {
          number: chapter.number,
          title: chapter.title,
          translatedSegments: chapter.translatedSegments,
          reviewSummary: chapter.reviewSummary,
          observations: chapter.observations,
          segments: source.segments.map((segment) => ({
            index: segment.index,
            source: segment.source,
            target: targets.get(segment.index)?.target ?? "",
            notes: targets.get(segment.index)?.notes ?? "",
          })),
        };
      }));
      return c.json({ manifest, report, chapters });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `translation project not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.post("/api/v1/translations/:id/run", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { batchSize?: number; maxTokens?: number } = await c.req.json().catch(() => ({}));
    try {
      const configuredSkills = await loadAvailableAgentSkills({ projectRoot: root });
      const activatedSkills = resolveProfileSkillActivations(
        configuredSkills.skills,
        createBuiltInWorkProfileRegistry(root).require("translation"),
      );
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const result = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "translation", actionId: "translation_run", profileId: "translation", risk: "recoverable-write" },
        tool: createTranslationRunTool(pipeline, root, id, { defaultSkills: activatedSkills }),
        workId: id,
        parameters: { batchSize: body.batchSize, maxTokens: body.maxTokens },
        signal: c.req.raw.signal,
      });
      return c.json(result.data);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(
        500,
        "INKOS_TRANSLATION_ACTION_FAILED",
        message || "Translation run failed.",
      );
    }
  });

  app.post("/api/v1/translations/:id/export", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { format?: "txt" | "md" | "epub"; outputPath?: string } = await c.req.json().catch(() => ({}));
    const result = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: { capabilityId: "translation", actionId: "translation_export", profileId: "translation", risk: "recoverable-write" },
      tool: createTranslationExportTool(root, id),
      workId: id,
      parameters: { format: body.format ?? "md", outputPath: body.outputPath },
    });
    return c.json(result.data);
  });
}
