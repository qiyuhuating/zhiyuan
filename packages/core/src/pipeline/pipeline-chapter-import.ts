import { countChapterLength, formatLengthCount, resolveLengthCountingMode, type LengthLanguage } from "../utils/length-metrics.js";
import { compileImportSource, renderCompleteImportSource } from "../agents/import-context.js";
import { join } from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { readPinnedParentCanon } from "../harness/parent-canon.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { WriterAgent, type WriteChapterOutput } from "../agents/writer.js";
import { type ChapterMeta } from "../models/chapter.js";
import { withStorySearchIndexReleased } from "../retrieval/story-search.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { type ImportChaptersInput, type ImportChaptersResult } from "./pipeline-contracts.js";
import { prepareExistingChapterContext } from "./pipeline-chapter-context.js";
import { markBookActiveIfNeeded } from "./pipeline-chapter-write.js";
import { type PipelineExecutionContext } from "./pipeline-execution-context.js";

export function buildImportFoundationSource(
  chapters: ReadonlyArray<{ readonly title: string; readonly content: string }>,
  language: LengthLanguage,
): string {
  return renderCompleteImportSource(chapters, language);
}

// ---------------------------------------------------------------------------
  // Import operations (style imitation + canon for spinoff)
  // ---------------------------------------------------------------------------
export async function generateStyleGuide(runtime: PipelineExecutionContext, bookId: string, referenceText: string, sourceName?: string): Promise<string> {
    const sample = referenceText.trim();
    if (!sample) throw new Error("Reference text is required for style extraction.");

    const bookDir = runtime.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    await mkdir(storyDir, { recursive: true });
    const book = await runtime.state.loadBookConfig(bookId);
    const language = book.language;
    const guide = await (await import("../agents/style-guide.js")).compileStyleGuide({
      client: runtime.config.client,
      model: runtime.config.model,
      projectRoot: runtime.config.projectRoot,
      referenceText: sample,
      sourceName,
      language,
      activeSkills: runtime.currentActivatedSkills("style-guide"),
      signal: runtime.currentAbortSignal(),
    });
    await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:bookId,accept:true,
      writes:[{relativePath:join("works",bookId,"source/story/style_guide.md"),content:guide}]});
    return guide;
  }

/**
   * Import canon from parent book for spinoff writing.
   * Projects the parent's current truth files into parent_canon.md without
   * asking an LLM to reinterpret facts the host already owns.
   */
export async function importCanon(runtime: PipelineExecutionContext, targetBookId: string, parentBookId: string): Promise<string> {
    const source=await readPinnedParentCanon(runtime.config.projectRoot,targetBookId,parentBookId);
    const target=await loadWorkManifest(runtime.config.projectRoot,targetBookId);
    await syncWorkSourceArtifacts({
      projectRoot:runtime.config.projectRoot,workId:targetBookId,accept:true,status:target.status,lineage:source.lineage,
      writes:[
        {relativePath:join("works",targetBookId,"source/story/parent_canon.md"),content:source.canon},
        ...(source.styleGuide?.trim()?[{relativePath:join("works",targetBookId,"source/story/style_guide.md"),content:source.styleGuide}]:[]),
      ],
    });
    return source.canon;
  }

// ---------------------------------------------------------------------------
  // Chapter import (for continuation writing from existing chapters)
  // ---------------------------------------------------------------------------

  /**
   * Import existing chapters into a book. Reverse-engineers all truth files
   * via sequential replay so the Writer and Auditor can continue naturally.
   *
   * Step 1: Generate foundation (story_frame, volume_map, book_rules) from all chapters.
   * Step 2: Sequentially replay each chapter through ChapterAnalyzer to build truth files.
   */
export async function importChapters(runtime: PipelineExecutionContext, input: ImportChaptersInput): Promise<ImportChaptersResult> {
    runtime.throwIfOperationAborted();
    const emptyChapterNumbers = input.chapters.flatMap((chapter, index) => chapter.content.trim() ? [] : [index + 1]);
    if (!input.chapters.length || emptyChapterNumbers.length) {
      throw Object.assign(new Error(`Import requires manuscript text in every source chapter. Empty source chapters: ${JSON.stringify(emptyChapterNumbers)}.`), {
        code: 'CHAPTER_IMPORT_EMPTY_CONTENT', emptyChapterNumbers,
      });
    }
    const releaseLock = await runtime.state.acquireBookLock(input.bookId);
    try {
      const sourceBefore = await captureWorkSourceState(runtime.config.projectRoot, input.bookId);
      const book = await runtime.state.loadBookConfig(input.bookId);
      const bookDir = runtime.state.bookDir(input.bookId);
      const resolvedLanguage = book.language;

      const startFrom = input.resumeFrom ?? 1;
      const directionPath=join(bookDir,'story','import-direction.md');
      let continuationInstruction=input.continuationInstruction?.trim();
      if(continuationInstruction){
        await mkdir(join(bookDir,'story'),{recursive:true});
        await writeFile(directionPath,continuationInstruction+'\n','utf8');
      }else{
        try{continuationInstruction=(await readFile(directionPath,'utf8')).trim();}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      }

      const log = runtime.config.logger?.child("import");

      // Step 1: Generate foundation once. A failed replay preserves the draft
      // foundation, so retry can resume without paying for Architect again.
      const foundationReady = await runtime.state.isCompleteBookDirectory(bookDir);
      if (startFrom === 1 && !foundationReady) {
        log?.info(runtime.localize(resolvedLanguage, {
          zh: `步骤 1：从 ${input.chapters.length} 章生成基础设定...`,
          en: `Step 1: Generating foundation from ${input.chapters.length} chapters...`,
        }));
        const importContext = await compileImportSource({
          client: runtime.config.client,
          model: runtime.config.model,
          projectRoot: runtime.config.projectRoot,
          chapters: input.chapters,
          language: resolvedLanguage,
          activeSkills: runtime.currentActivatedSkills("import-context"),
          signal: runtime.currentAbortSignal(),
        });
        const foundationSource = importContext.markdown;
        if (importContext.compiled) {
          const runtimeDir = join(bookDir, "story", "runtime");
          await mkdir(runtimeDir, { recursive: true });
          await writeFile(join(runtimeDir, "import-context-trace.json"), JSON.stringify({
            mode: "semantic-compilation",
            sourceChapters: input.chapters.length,
            chunkCount: importContext.chunkCount,
          }, null, 2), "utf-8");
        }

        const architect = new (await import("../agents/architect.js")).ArchitectAgent(runtime.agentCtxFor("architect", input.bookId));
        const isSeries = input.importMode === "series";
        const foundation = await architect.generateFoundationFromImport(
          book,
          foundationSource,
          continuationInstruction,
          undefined,
          { importMode: isSeries ? "series" : "continuation" },
        );
        runtime.throwIfOperationAborted();
        await architect.writeFoundationFiles(
          bookDir,
          foundation,
          resolvedLanguage,
        );
        await resetImportReplayTruthFiles(runtime, bookDir, resolvedLanguage);
        await runtime.state.saveChapterIndex(input.bookId, [], { allowEmptyWithChapterFiles: true });
        await runtime.state.snapshotState(input.bookId, 0);

        log?.info(runtime.localize(resolvedLanguage, {
          zh: "基础设定已生成。",
          en: "Foundation generated.",
        }));
      } else if (startFrom === 1) {
        log?.info(runtime.localize(resolvedLanguage, {
          zh: "复用已保存的基础设定候选。",
          en: "Reusing the preserved foundation candidate.",
        }));
      }

      // Step 2: Sequential replay
      log?.info(runtime.localize(resolvedLanguage, {
        zh: `步骤 2：从第 ${startFrom} 章开始顺序回放...`,
        en: `Step 2: Sequential replay from chapter ${startFrom}...`,
      }));
      const writer = new WriterAgent(runtime.agentCtxFor("writer", input.bookId));
      const countingMode = resolveLengthCountingMode(book.language);
      let totalWords = 0;
      let importedCount = 0;

      for (let i = startFrom - 1; i < input.chapters.length; i++) {
        runtime.throwIfOperationAborted();
        const ch = input.chapters[i]!;
        const chapterNumber = i + 1;
        const chapterIntent=resolvedLanguage==='en'
          ? `Reconstruct the established facts and unresolved threads of imported chapter ${chapterNumber}. Preserve the supplied source text.`
          : `重建导入的第${chapterNumber}章已发生的事实和未解决线索，保留输入原文。`;
        const {contextPackage}=await prepareExistingChapterContext(runtime, book,chapterNumber,chapterIntent);

        log?.info(runtime.localize(resolvedLanguage, {
          zh: `分析章节 ${chapterNumber}/${input.chapters.length}：${ch.title}...`,
          en: `Analyzing chapter ${chapterNumber}/${input.chapters.length}: ${ch.title}...`,
        }));

        // Analyze chapter to get truth file updates
        const output = await writer.settleChapterState({
          book,
          bookDir,
          chapterNumber,
          baselineChapter:chapterNumber-1,
          content: ch.content,
          title: ch.title,
          chapterIntent,
          contextPackage,
        });
        runtime.throwIfOperationAborted();

        const chapterWordCount = countChapterLength(ch.content, countingMode);
        const persistedOutput: WriteChapterOutput = {
          ...output,
          content: ch.content,
          wordCount: chapterWordCount,
        };

        const existingIndex = await runtime.state.loadChapterIndex(input.bookId);
        const now = new Date().toISOString();
        const newEntry: ChapterMeta = {
          number: chapterNumber,
          title: output.title,
          wordCount: chapterWordCount,
          createdAt: now,
          updatedAt: now,
          observations: [],
          provenance: "imported",
        };
        // Replace if exists (resume case), otherwise append
        const existingIdx = existingIndex.findIndex((e) => e.number === chapterNumber);
        const updatedIndex = existingIdx >= 0
          ? existingIndex.map((e, idx) => idx === existingIdx ? newEntry : e)
          : [...existingIndex, newEntry];
        await writer.saveChapter(bookDir, persistedOutput, resolvedLanguage, updatedIndex);

        importedCount++;
        totalWords += chapterWordCount;
      }

      if (input.chapters.length > 0) {
        await markBookActiveIfNeeded(runtime, input.bookId);
      }

      const nextChapter = input.chapters.length + 1;
      log?.info(runtime.localize(resolvedLanguage, {
        zh: `完成。已导入 ${importedCount} 章，共 ${formatLengthCount(totalWords, countingMode)}。下一章：${nextChapter}`,
        en: `Done. ${importedCount} chapters imported, ${formatLengthCount(totalWords, countingMode)}. Next chapter: ${nextChapter}`,
      }));

      // A resumed import also completes the preserved foundation and earlier
      // chapters named by this import, even when their bytes need no rewrite.
      const importPaths = [...(await captureWorkSourceState(runtime.config.projectRoot,input.bookId)).keys()].filter(path => {
        if (path === "source/book.json" || path === "source/chapters/index.json" || path.startsWith("source/story/")) return true;
        const chapter = /^source\/chapters\/(\d+)(?:_|\.)/.exec(path);
        return chapter !== null && Number(chapter[1]) >= 1 && Number(chapter[1]) <= input.chapters.length;
      });
      await syncWorkSourceArtifacts({projectRoot:runtime.config.projectRoot,workId:input.bookId,accept:true,
        acceptPaths:[...importPaths,...await changedWorkSourcePaths(runtime.config.projectRoot,input.bookId,sourceBefore)]});

      return {
        bookId: input.bookId,
        importedCount,
        totalWords,
        nextChapter,
      };
    } finally {
      await releaseLock();
    }
  }

export async function resetImportReplayTruthFiles(runtime: PipelineExecutionContext, bookDir: string, language: LengthLanguage): Promise<void> {
    const storyDir = join(bookDir, "story");

    await withStorySearchIndexReleased(join(storyDir,"memory.db"),()=>Promise.all([
      writeFile(
        join(storyDir, "current_state.md"),
        buildImportReplayStateSeed(runtime, language),
        "utf-8",
      ),
      writeFile(
        join(storyDir, "pending_hooks.md"),
        buildImportReplayHooksSeed(runtime, language),
        "utf-8",
      ),
      rm(join(storyDir, "chapter_summaries.md"), { force: true }),
      rm(join(storyDir, "volume_summaries.md"), { force: true }),
      rm(join(storyDir, "memory.db"), { force: true }),
      rm(join(storyDir, "memory.db-shm"), { force: true }),
      rm(join(storyDir, "memory.db-wal"), { force: true }),
      rm(join(storyDir, "state"), { recursive: true, force: true }),
      rm(join(storyDir, "snapshots"), { recursive: true, force: true }),
    ]));
    await createInitialRuntimeState({ bookDir, language, hooks: [] });
  }

export function buildImportReplayStateSeed(runtime: PipelineExecutionContext, language: LengthLanguage): string {
    if (language === "en") {
      return [
        "# Current State",
        "",
        "| Field | Value |",
        "| --- | --- |",
        "| Current Chapter | 0 |",
        "| Current Location | (not set) |",
        "| Protagonist State | (not set) |",
        "| Current Goal | (not set) |",
        "| Current Constraint | (not set) |",
        "| Current Alliances | (not set) |",
        "| Current Conflict | (not set) |",
        "",
      ].join("\n");
    }

    return [
      "# 当前状态",
      "",
      "| 字段 | 值 |",
      "| --- | --- |",
      "| 当前章节 | 0 |",
      "| 当前位置 | （未设定） |",
      "| 主角状态 | （未设定） |",
      "| 当前目标 | （未设定） |",
      "| 当前限制 | （未设定） |",
      "| 当前敌我 | （未设定） |",
      "| 当前冲突 | （未设定） |",
      "",
    ].join("\n");
  }

export function buildImportReplayHooksSeed(runtime: PipelineExecutionContext, language: LengthLanguage): string {
    if (language === "en") {
      return [
        "# Pending Hooks",
        "",
        "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "",
      ].join("\n");
    }

    return [
      "# 伏笔池",
      "",
      "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "",
    ].join("\n");
  }
