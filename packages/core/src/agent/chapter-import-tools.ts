import { Type, type Static } from "@sinclair/typebox";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { StateManager } from "../state/manager.js";
import { loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { loadChapterArtifactSource, loadChapterSource } from "./chapter-import-source.js";
import { splitChapters } from "../utils/chapter-splitter.js";
import { isAbsolute, resolve } from "node:path";
import { activatedSkillIds } from "../skills/activations.js";
import { assertSafeBookId } from "../utils/book-id.js";
import { loadCreationSource } from "./creation-source.js";
import { resolveProductionToolSkills, runPipelineWithAbortSignal, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";
import { resolveToolBookId, textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 5. Chapter Import Tool (import_chapters)
// ---------------------------------------------------------------------------

const ImportChaptersParams = Type.Object({
  source:Type.Optional(Type.Object({workId:Type.String(),artifactId:Type.String(),revisionId:Type.Optional(Type.String())},{additionalProperties:false,description:'For a registered Work source, pass its exact artifact reference from read/inspect_work or the current Work lineage. The host reads its verified bytes and preserves the pinned version on resume; do not transcribe the manuscript.'})),
  bookId: Type.Optional(Type.String({
    description: "Target book ID to import into. In active-book sessions, omit it to use the current active book; if provided, it must match the active book. In general chat there is no active book, so it is required and must be an existing book.",
  })),
  sourcePath: Type.Optional(Type.String({
    description: "Local path of the chapter source: either the stored_path from the Uploaded Files block (project-relative, e.g. .inkos/uploads/<session>/novel.txt) or an absolute path on this machine that the user provided. A directory imports each .md/.txt file as one chapter in filename order; a single file is split into chapters automatically by heading lines.",
  })),
  sourceText: Type.Optional(Type.String({
    description: "Complete source text supplied by a deterministic host surface. Agent callers should prefer sourcePath for uploaded or long material.",
  })),
  sourceName: Type.Optional(Type.String({ description: "Human-readable source name used in progress output." })),
  splitPattern: Type.Optional(Type.String({
    description: "Single-file mode only: custom JavaScript regex source matching chapter heading lines. Omit to use the default pattern, which matches \"第X章/第X回\" and \"Chapter N\" headings.",
  })),
  resumeFrom: Type.Optional(Type.Number({
    description: "Resume an interrupted import from chapter N (1-based). Required when the book already has chapters: replay starts at chapter N and earlier chapters are kept. Omit for a fresh import into an empty book.",
  })),
  importMode: Type.Optional(Type.Union([
    Type.Literal("continuation"),
    Type.Literal("series"),
  ], {
    description: "continuation (default): the book picks up exactly where the imported text left off, no new spacetime. series: shared universe but an independent new story, so a new spacetime is generated.",
  })),
});

type ImportChaptersParamsType = Static<typeof ImportChaptersParams>;

export function createImportChaptersTool(
  pipeline: PipelineRunner,
  activeBookId: string | null,
  projectRoot: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof ImportChaptersParams> {
  return {
    name: "import_chapters",
    description:
      "Import an existing novel's chapters from a local file or directory into an InkOS book as real chapters (not reference material). " +
      "InkOS reverse-engineers foundation/truth files from the imported text and replays every chapter to rebuild story state, so the book can be continued afterwards. " +
      "Use ingest_material instead when the user only wants to archive reference material without touching book chapters.",
    label: "Import Chapters",
    parameters: ImportChaptersParams,
    async execute(
      _toolCallId: string,
      params: ImportChaptersParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const targetBookId = resolveToolBookId("import_chapters", params.bookId, activeBookId);

      const state = new StateManager(projectRoot);
      const existingChapterCount = (await state.getNextChapterNumber(targetBookId)) - 1;
      if (existingChapterCount > 0 && params.resumeFrom === undefined) {
        throw new Error(
          `Book "${targetBookId}" already has ${existingChapterCount} chapter(s). ` +
          `Pass resumeFrom=<n> to resume/append from chapter n, or ask the user to clear the existing chapters first.`,
        );
      }

      const sourceText = params.sourceText?.trim();
      const sourcePath = params.sourcePath?.trim();
      if ([params.source,sourceText,sourcePath].filter(Boolean).length!==1)throw Object.assign(new Error('Supply exactly one registered source reference, sourcePath or host-supplied sourceText.'),{code:'IMPORT_SOURCE_INVALID'});
      const targetWork=await loadWorkManifest(projectRoot,targetBookId);
      let sourceReferences:Awaited<ReturnType<typeof loadChapterSource>>['lineage']=[];
      let chapters;
      if(params.source){
        const source=await loadChapterArtifactSource(projectRoot,params.source,params.splitPattern,targetWork.lineage);
        chapters=source.chapters;sourceReferences=source.lineage;
      } else if (sourceText) {
        onUpdate?.(textResult(`Reading chapters from ${params.sourceName?.trim() || "inline source"}...`));
        chapters = [...splitChapters(sourceText, params.splitPattern)];
      } else {
        const resolvedSourcePath = isAbsolute(sourcePath!)
          ? sourcePath!
          : resolve(projectRoot, sourcePath!);
        onUpdate?.(textResult(`Reading chapters from ${resolvedSourcePath}...`));
        const source=await loadChapterSource(projectRoot,resolvedSourcePath,params.splitPattern,targetWork.lineage);
        chapters=source.chapters;sourceReferences=source.lineage;
      }
      if(sourceReferences.length){
        const lineage=[...targetWork.lineage];
        for(const reference of sourceReferences)if(!lineage.some(item=>item.sourceWorkId===reference.sourceWorkId&&item.sourceArtifactId===reference.sourceArtifactId&&item.sourceRevisionId===reference.sourceRevisionId))lineage.push(reference);
        await saveWorkManifest(projectRoot,{...targetWork,lineage});
      }

      onUpdate?.(textResult(`Found ${chapters.length} chapter(s); importing into "${targetBookId}"...`));
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(
        pipeline,
        _signal,
        activatedSkills,
        () => pipeline.importChapters({
          bookId: targetBookId,
          chapters,
          resumeFrom: params.resumeFrom,
          importMode: params.importMode,
        }),
      );

      const regeneratedFoundation = (params.resumeFrom ?? 1) === 1;
      return textResult(
        [
          `Imported ${result.importedCount} chapter(s) into book "${result.bookId}".`,
          `Total imported length: ${result.totalWords}. Next chapter to write: ${result.nextChapter}.`,
          regeneratedFoundation
            ? "Foundation and truth files were reverse-engineered from the imported text; chapter files and the chapter index were rebuilt by sequential replay."
            : `Resumed replay from chapter ${params.resumeFrom}; earlier chapters and the existing foundation were kept.`,
          `The book can now be continued with write_chapters in the book session.`,
        ].join("\n"),
        {
          kind: "chapters_imported",
          bookId: result.bookId,
          importedCount: result.importedCount,
          totalWords: result.totalWords,
          nextChapter: result.nextChapter,
          importMode: params.importMode ?? "continuation",
          sourceReferences,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}

const ImportCanonParams = Type.Object({
  parentBookId: Type.String({ minLength: 1, description: "Existing parent Work whose canon should be projected into the active Work." }),
});

export function createImportCanonTool(
  pipeline: PipelineRunner,
  activeBookId: string,
): AgentTool<typeof ImportCanonParams> {
  const bookId = assertSafeBookId(activeBookId, "import_canon.bookId");
  return {
    name: "import_canon",
    label: "Import parent canon",
    description: "Project an existing parent Work's canonical foundation, state, hooks, summaries, and style into the active derived Work without changing the parent.",
    parameters: ImportCanonParams,
    async execute(_toolCallId, params, signal) {
      signal?.throwIfAborted();
      const parentBookId = assertSafeBookId(params.parentBookId, "import_canon.parentBookId");
      const canon = await runPipelineWithAbortSignal(
        pipeline,
        signal,
        () => pipeline.importCanon(bookId, parentBookId),
      );
      return textResult(`Imported canon from "${parentBookId}" into "${bookId}".`, {
        kind: "parent_canon_imported",
        workId: bookId,
        bookId,
        parentBookId,
        canonLength: canon.length,
      });
    },
  };
}

const RefreshFanficCanonParams = Type.Object({
  sourceText: Type.Optional(Type.String({ description: "Source/canon text supplied directly by the user or deterministic host surface." })),
  sourcePath: Type.Optional(Type.String({ description: "Project-relative uploaded source/canon path." })),
  sourceName: Type.Optional(Type.String({ description: "Human-readable source title." })),
  mode: Type.Optional(Type.String({ description: "Fan-fiction boundary in the user's own terms." })),
});

export function createRefreshFanficCanonTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  activeBookId: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof RefreshFanficCanonParams> {
  const bookId = assertSafeBookId(activeBookId, "refresh_fanfic_canon.bookId");
  return {
    name: "refresh_fanfic_canon",
    label: "Refresh fan-fiction canon",
    description: "Recompile the active fan-fiction Work's source-grounded canon from user-provided material while preserving the existing Work and chapters.",
    parameters: RefreshFanficCanonParams,
    async execute(_toolCallId, params, signal) {
      const source = await loadCreationSource({
        projectRoot,
        sourceText: params.sourceText,
        sourcePath: params.sourcePath,
        sourceName: params.sourceName,
        purpose: "reference",
      });
      const book = await new StateManager(projectRoot).loadBookConfig(bookId);
      const mode = params.mode?.trim() || book.fanficMode || "canon";
      const activatedSkills = resolveProductionToolSkills(options);
      await runPipelineWithAgentContext(
        pipeline,
        signal,
        activatedSkills,
        () => pipeline.importFanficCanon(bookId, source.text, source.name, mode),
      );
      return textResult(`Refreshed fan-fiction canon for "${bookId}" from "${source.name}".`, {
        kind: "fanfic_canon_refreshed",
        workId: bookId,
        bookId,
        sourceName: source.name,
        mode,
        skillIds: activatedSkillIds(activatedSkills),
      });
    },
  };
}
