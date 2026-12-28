import { Type, type Static } from "@sinclair/typebox";
import { CreationSourceReference, bindCreationSource, loadCreationSource } from "./creation-source.js";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type AgentTool } from "@earendil-works/pi-agent-core";
import { assertSafeBookId, deriveBookIdFromTitle } from "../utils/book-id.js";
import { loadWorkManifest, mergeWorkMetadata, saveWorkManifest } from "../harness/work-store.js";
import { activatedSkillIds } from "../skills/activations.js";
import { StateManager } from "../state/manager.js";
import { isAbsolute } from "node:path";
import { safeChildPath } from "../utils/path-safety.js";
import { loadChapterSource } from "./chapter-import-source.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { resolveProductionToolSkills, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";
import { assertBookCreatable, buildAgentBookConfig, resolveToolBookId, textResult } from "./tool-common.js";

const FanficCreateParams = Type.Object({
  title: Type.String({ description: "Fanfiction book title." }),
  source: Type.Optional(CreationSourceReference),
  sourceText: Type.Optional(Type.String({ description: "Verbatim source supplied by the author. For existing Works use source, never a summary." })),
  sourcePath: Type.Optional(Type.String({ description: "Project-relative uploaded canon/source path." })),
  sourceName: Type.Optional(Type.String({ description: "Human-readable source work name." })),
  mode: Type.Optional(Type.String({ description: "Fanfiction boundary in the user's own terms." })),
  genre: Type.Optional(Type.String()),
  platform: Type.Optional(Type.String({ minLength: 1 })),
  language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
  targetChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum per chapter from the author."})),
  maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum per chapter from the author."})),
});

type FanficCreateParamsType = Static<typeof FanficCreateParams>;

export function createFanficBookTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof FanficCreateParams> {
  return {
    name: "fanfic_create",
    description: "Create a fanfiction Work from an exact registered source or author-supplied material. Use source for existing Works; do not summarize them into sourceText.",
    label: "Create Fanfiction",
    parameters: FanficCreateParams,
    async execute(_toolCallId, params: FanficCreateParamsType, signal, onUpdate) {
      const source = await loadCreationSource({
        projectRoot,
        targetWorkId: deriveBookIdFromTitle(params.title),
        source: params.source,
        sourceText: params.sourceText,
        sourcePath: params.sourcePath,
        sourceName: params.sourceName,
        purpose: "reference",
      });
      const mode = params.mode ?? "canon";
      const book = buildAgentBookConfig({
        ...params,
        fanficMode: mode,
      }, { targetChapters: 100 });
      await assertBookCreatable(projectRoot, book.id);
      await pipeline.prepareDraftBook(book);
      await bindCreationSource(projectRoot,book.id,source);
      const activatedSkills = resolveProductionToolSkills(options);
      onUpdate?.(textResult(`Creating fanfiction book "${book.title}" from ${source.name}...`));
      await runPipelineWithAgentContext(pipeline, signal, activatedSkills, () => (
        pipeline.initFanficBook(book, source.text, source.name, mode)
      ));
      await mergeWorkMetadata(projectRoot, book.id, { creationKind: "fanfic" });
      return textResult(
        `Created fanfiction book "${book.title}" (${book.id}) in ${mode} mode.`,
        {
          kind: "book_created",
          creationKind: "fanfic",
          workId: book.id,
          bookId: book.id,
          title: book.title,
          fanficMode: mode,
          sourceName: source.name,
          sourceReferences: source.lineage,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}

const SpinoffCreateParams = Type.Object({
  title: Type.String({ description: "Standalone side-story title." }),
  parentBookId: Type.String({ description: "Existing InkOS parent book id." }),
  source: Type.Optional(CreationSourceReference),
  direction: Type.Optional(Type.String({ description: "Side-story direction that must not advance the parent mainline." })),
  genre: Type.Optional(Type.String()),
  platform: Type.Optional(Type.String({ minLength: 1 })),
  language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
  targetChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum per chapter from the author."})),
  maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum per chapter from the author."})),
});

type SpinoffCreateParamsType = Static<typeof SpinoffCreateParams>;

export function createSpinoffBookTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof SpinoffCreateParams> {
  return {
    name: "spinoff_create",
    description: "Create a standalone side story that inherits canon from an existing InkOS parent book.",
    label: "Create Side Story",
    parameters: SpinoffCreateParams,
    async execute(_toolCallId, params: SpinoffCreateParamsType, signal, onUpdate) {
      const parentBookId = assertSafeBookId(params.parentBookId, "spinoff_create.parentBookId");
      const state = new StateManager(projectRoot);
      const parent = await state.loadBookConfig(parentBookId);
      const book = buildAgentBookConfig({
        ...params,
        parentBookId,
        genre: params.genre ?? parent.genre,
        platform: params.platform ?? parent.platform,
        language: params.language ?? parent.language,
        targetChapters: params.targetChapters ?? parent.targetChapters,
        chapterWordCount: params.chapterWordCount ?? parent.chapterWordCount,
        minChapterLength:params.minChapterLength??parent.minChapterLength,maxChapterLength:params.maxChapterLength??parent.maxChapterLength,
      });
      await assertBookCreatable(projectRoot, book.id);
      if(params.source){
        if(params.source.workId!==parentBookId)throw Object.assign(new Error('The selected source must belong to the parent Work.'),{code:'CREATION_SOURCE_CONFLICT'});
        const source=await loadCreationSource({projectRoot,targetWorkId:book.id,source:params.source,purpose:'reference'});
        await pipeline.prepareDraftBook(book);
        await bindCreationSource(projectRoot,book.id,source);
      }
      const activatedSkills = resolveProductionToolSkills(options);
      onUpdate?.(textResult(`Creating side story "${book.title}" from parent book "${parent.title}"...`));
      await runPipelineWithAgentContext(pipeline, signal, activatedSkills, () => (
        pipeline.initSpinoffBook(book, parentBookId, params.direction)
      ));
      await mergeWorkMetadata(projectRoot, book.id, { creationKind: "spinoff" });
      return textResult(
        `Created side-story book "${book.title}" (${book.id}) from "${parent.title}".`,
        {
          kind: "book_created",
          creationKind: "spinoff",
          workId: book.id,
          bookId: book.id,
          title: book.title,
          parentBookId,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}

const ImitationCreateParams = Type.Object({
  title: Type.String({ description: "Original imitation-project title." }),
  source: Type.Optional(CreationSourceReference),
  referenceText: Type.Optional(Type.String({ description: "Verbatim reference supplied by the author. For existing Works use source, never a summary." })),
  referencePath: Type.Optional(Type.String({ description: "Project-relative uploaded reference-work path." })),
  storyIdea: Type.String({ description: "Original story idea. The reference contributes prose style, not plot or characters." }),
  sourceName: Type.Optional(Type.String({ description: "Human-readable reference work name." })),
  genre: Type.Optional(Type.String()),
  platform: Type.Optional(Type.String({ minLength: 1 })),
  language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
  targetChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum per chapter from the author."})),
  maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum per chapter from the author."})),
});

type ImitationCreateParamsType = Static<typeof ImitationCreateParams>;

export function createImitationBookTool(
  pipeline: PipelineRunner,
  projectRoot: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof ImitationCreateParams> {
  return {
    name: "imitation_create",
    description: "Create an original InkOS book and derive its prose style guide from supplied reference writing.",
    label: "Create Style Imitation",
    parameters: ImitationCreateParams,
    async execute(_toolCallId, params: ImitationCreateParamsType, signal, onUpdate) {
      const reference = await loadCreationSource({
        projectRoot,
        targetWorkId: deriveBookIdFromTitle(params.title),
        source: params.source,
        sourceText: params.referenceText,
        sourcePath: params.referencePath,
        sourceName: params.sourceName,
        purpose: "reference",
      });
      const book = buildAgentBookConfig(params);
      await assertBookCreatable(projectRoot, book.id);
      await pipeline.prepareDraftBook(book);
      await bindCreationSource(projectRoot,book.id,reference);
      const activatedSkills = resolveProductionToolSkills(options);
      onUpdate?.(textResult(`Creating original book "${book.title}" with style reference ${reference.name}...`));
      await runPipelineWithAgentContext(pipeline, signal, activatedSkills, () => (
        pipeline.initImitationBook(book, reference.text, params.storyIdea, reference.name)
      ));
      await mergeWorkMetadata(projectRoot, book.id, { creationKind: "imitation" });
      return textResult(
        `Created imitation book "${book.title}" (${book.id}) with a persisted style guide.`,
        {
          kind: "book_created",
          creationKind: "imitation",
          workId: book.id,
          bookId: book.id,
          title: book.title,
          sourceName: reference.name,
          sourceReferences: reference.lineage,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}

const ContinuationImportParams = Type.Object({
  instruction: Type.Optional(Type.String({minLength:1,description:"Preserve the user's explicit future story direction, required ending and continuation constraints. These govern the new outline; do not replace them with a plot inferred from the source."})),
  bookId: Type.Optional(Type.String({ description: "Existing target book id. Omit to create a new continuation book." })),
  title: Type.Optional(Type.String({ description: "New book title when bookId is omitted." })),
  sourcePath: Type.String({ description: "Project-relative uploaded novel file or chapter directory." }),
  splitPattern: Type.Optional(Type.String({ description: "Optional custom chapter-heading regex source." })),
  resumeFrom: Type.Optional(Type.Integer({
    minimum: 1,
    description: "Existing Work only: resume an interrupted import from this 1-based source chapter. Omit for a new continuation Work.",
  })),
  genre: Type.Optional(Type.String()),
  platform: Type.Optional(Type.String({ minLength: 1 })),
  language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
  targetChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum per chapter from the author."})),
  maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum per chapter from the author."})),
});

type ContinuationImportParamsType = Static<typeof ContinuationImportParams>;

export function createContinuationImportTool(
  pipeline: PipelineRunner,
  activeBookId: string | null,
  projectRoot: string,
  options: SkillAwareProductionOptions = {},
): AgentTool<typeof ContinuationImportParams> {
  return {
    name: "continuation_import",
    description: "Import an uploaded novel into an existing or newly created InkOS book, rebuild story state, and prepare it for continuation.",
    label: "Import for Continuation",
    parameters: ContinuationImportParams,
    async execute(_toolCallId, params: ContinuationImportParamsType, signal, onUpdate) {
      if (isAbsolute(params.sourcePath)) {
        throw new Error("continuation_import.sourcePath must be project-relative. Upload the source first.");
      }
      const sourcePath = safeChildPath(projectRoot, params.sourcePath);
      const state = new StateManager(projectRoot);
      const requestedBookId = params.bookId ?? activeBookId ?? undefined;
      let bookId: string;
      let created = false;
      if (requestedBookId) {
        bookId = resolveToolBookId("continuation_import", requestedBookId, activeBookId);
        await state.loadBookConfig(bookId);
      } else {
        if (!params.title?.trim()) {
          throw new Error("continuation_import requires title when no existing bookId is selected.");
        }
        const book = buildAgentBookConfig({ ...params, title: params.title.trim() });
        const resumingDraft = await assertBookCreatable(projectRoot, book.id);
        await pipeline.prepareDraftBook(book);
        bookId = book.id;
        created = true;
        if (resumingDraft) {
          onUpdate?.(textResult(`Resuming continuation import for draft Work "${bookId}"...`));
        }
      }

      const existingChapterCount = (await state.getNextChapterNumber(bookId)) - 1;
      const draftWork = created ? await loadWorkManifest(projectRoot, bookId) : null;
      if (existingChapterCount > 0 && params.resumeFrom === undefined && draftWork?.status !== "draft") {
        throw new Error(`Book "${bookId}" already has ${existingChapterCount} chapter(s); resumeFrom is required.`);
      }
      const targetWork=await loadWorkManifest(projectRoot,bookId);
      const source=await loadChapterSource(projectRoot,sourcePath,params.splitPattern,targetWork.lineage);
      const chapters=source.chapters;
      if(source.lineage.length){
        const lineage=[...targetWork.lineage];
        for(const reference of source.lineage)if(!lineage.some(item=>item.sourceWorkId===reference.sourceWorkId&&item.sourceArtifactId===reference.sourceArtifactId&&item.sourceRevisionId===reference.sourceRevisionId))lineage.push(reference);
        await saveWorkManifest(projectRoot,{...targetWork,lineage});
      }
      const resumeFrom = existingChapterCount > 0 && draftWork?.status === "draft"
        ? params.resumeFrom ?? existingChapterCount + 1
        : created ? undefined : params.resumeFrom;
      const activatedSkills = resolveProductionToolSkills(options);
      onUpdate?.(textResult(`Importing ${chapters.length} chapter(s) into "${bookId}" and rebuilding story state...`));
      let result: Awaited<ReturnType<PipelineRunner["importChapters"]>>;
      try {
        result = await runPipelineWithAgentContext(pipeline, signal, activatedSkills, () => (
          pipeline.importChapters({
            bookId,
            chapters,
            resumeFrom,
            importMode: "continuation",
            continuationInstruction:params.instruction,
          })
        ));
        if (result.importedCount < 1) {
          throw new Error(`Continuation import produced no persisted chapters for "${bookId}".`);
        }
      } catch (error) {
        if (created) await syncWorkSourceArtifacts({ projectRoot, workId: bookId, accept: false });
        const nextChapter = await state.getNextChapterNumber(bookId);
        const failure = error as {code?:string;resultTool?:string;emptyChapterNumbers?:number[]};
        const sourceReference=source.lineage[0];
        throw Object.assign(new Error(
          `Continuation import is incomplete; Work "${bookId}" and completed chapters were preserved. ${error instanceof Error ? error.message : String(error)}`,
          {cause:error},
        ),{
          code:failure?.code ?? 'CONTINUATION_IMPORT_INCOMPLETE',
          resultTool:failure?.resultTool,
          recovery:failure.code==='CHAPTER_IMPORT_EMPTY_CONTENT'?{
            action:'workspace__read',workId:bookId,
            parameters:sourceReference?{workId:sourceReference.sourceWorkId,artifactId:sourceReference.sourceArtifactId,revisionId:sourceReference.sourceRevisionId}:{path:params.sourcePath},
            emptyChapterNumbers:failure.emptyChapterNumbers,sourceReferences:source.lineage,
            reason:'Inspect the source chapter boundaries before importing. Empty source chapters cannot be treated as completed manuscript.',
          }:{action:'adaptation__continuation_import',workId:bookId,
            parameters:{...params,bookId,resumeFrom:nextChapter},
            completedChapterCount:nextChapter-1,sourceChapterCount:chapters.length,
            sourceReferences:source.lineage},
        });
      }
      await mergeWorkMetadata(projectRoot, bookId, { creationKind: "continuation" });
      return textResult(
        `Imported ${result.importedCount} chapter(s) into "${bookId}". Next chapter: ${result.nextChapter}.`,
        {
          kind: created ? "book_created" : "chapters_imported",
          creationKind: "continuation",
          workId: bookId,
          bookId,
          importedCount: result.importedCount,
          totalWords: result.totalWords,
          nextChapter: result.nextChapter,
          sourceReferences:source.lineage,
          skillIds: activatedSkillIds(activatedSkills),
        },
      );
    },
  };
}
