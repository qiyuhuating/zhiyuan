import { type ActivatedSkillGuidance } from "../agent/skill-tool.js";
import { type BookConfig, type FanficMode } from "../models/book.js";
import { type AgentContext } from "../agents/base.js";
import { type RadarResult } from "../agents/radar.js";
import { type CharacterSimulationInput } from "../agents/character-simulation.js";
import { type DisclosureExpectation } from "../agents/blind-reader.js";
import { type AuditResult } from "../agents/continuity.js";
import { chapterLengthDelivery } from "../utils/length-metrics.js";
import { DEFAULT_REVISE_MODE, type ReviseMode } from "../models/revision-mode.js";
import { StateManager } from "../state/manager.js";
import { type ChapterPipelineResult, type ImportChaptersInput, type ImportChaptersResult, type InitBookOptions, type PipelineConfig, type ReviseResult, type WriteChaptersOptions } from "./pipeline-contracts.js";
import { initBook, prepareDraftBook, reviseFoundation } from "./pipeline-foundation.js";
import { runRadar } from "./pipeline-radar.js";
import { importFanficCanon, initFanficBook, initImitationBook, initSpinoffBook } from "./pipeline-derived-books.js";
import { blindReadChapters, reviewChapter, reviewChapters, simulateCharacter } from "./pipeline-review.js";
import { reviseDraft } from "./pipeline-chapter-revision.js";
import { resyncChapterStateAndAudit, writeChapters, writeNextChapter } from "./pipeline-chapter-write.js";
import { generateStyleGuide, importCanon, importChapters } from "./pipeline-chapter-import.js";
import { PipelineExecutionContext } from "./pipeline-execution-context.js";

export { buildSpinoffFoundationContext } from "./pipeline-derived-books.js";
export { buildImportFoundationSource } from "./pipeline-chapter-import.js";
export { type PipelineConfig, type TokenUsageSummary, type ChapterContextTraceSummary, type ChapterPipelineResult, type WriteChaptersOptions, type ReviseResult, type ImportChaptersInput, type ImportChaptersResult, type InitBookOptions } from "./pipeline-contracts.js";

/** Public orchestration entrypoint; domain workflows share one execution context. */
export class PipelineRunner {
  private readonly runtime:PipelineExecutionContext;
  constructor(config:PipelineConfig){this.runtime=new PipelineExecutionContext(config);}

  runWithAbortSignal<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    return this.runtime.runWithAbortSignal(signal, task);
  }

  runWithAgentContext<T>(context: {
      readonly signal?: AbortSignal;
      readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
      readonly workerSkills?: (agent: string) => ReadonlyArray<ActivatedSkillGuidance>;
    }, task: () => Promise<T>): Promise<T> {
    return this.runtime.runWithAgentContext(context, task);
  }

  prepareDraftBook(book: BookConfig): Promise<void> {
    return prepareDraftBook(this.runtime, book);
  }

  createAgentContext(agent: string, bookId?: string): AgentContext {
    return this.runtime.createAgentContext(agent, bookId);
  }

  runRadar(): Promise<RadarResult> {
    return runRadar(this.runtime);
  }

  initBook(book: BookConfig, options: InitBookOptions = {}): Promise<void> {
    return initBook(this.runtime, book, options);
  }

  reviseFoundation(bookId: string, feedback: string): Promise<void> {
    return reviseFoundation(this.runtime, bookId, feedback);
  }

  importFanficCanon(bookId: string, sourceText: string, sourceName: string, fanficMode: FanficMode, options: { readonly accept?: boolean } = {}): Promise<string> {
    return importFanficCanon(this.runtime, bookId, sourceText, sourceName, fanficMode, options);
  }

  initFanficBook(book: BookConfig, sourceText: string, sourceName: string, fanficMode: FanficMode): Promise<void> {
    return initFanficBook(this.runtime, book, sourceText, sourceName, fanficMode);
  }

  initSpinoffBook(book: BookConfig, parentBookId: string, direction?: string): Promise<void> {
    return initSpinoffBook(this.runtime, book, parentBookId, direction);
  }

  initImitationBook(book: BookConfig, referenceText: string, storyIdea: string, sourceName?: string): Promise<void> {
    return initImitationBook(this.runtime, book, referenceText, storyIdea, sourceName);
  }

  simulateCharacter(bookId:string, input:CharacterSimulationInput) {
    return simulateCharacter(this.runtime, bookId, input);
  }

  blindReadChapters(bookId:string, start:number|undefined, chapterCount:number, expectations:readonly DisclosureExpectation[]=[]) {
    return blindReadChapters(this.runtime, bookId, start, chapterCount, expectations);
  }

  reviewChapters(bookId:string, startChapterNumber:number, chapterCount:number) {
    return reviewChapters(this.runtime, bookId, startChapterNumber, chapterCount);
  }

  reviewChapter(bookId:string, chapterNumber?:number): Promise<AuditResult & {readonly chapterNumber:number;readonly delivery?:ReturnType<typeof chapterLengthDelivery>;readonly editorialStatus?:"passed"|"needs_revision"|"unavailable"}> {
    return reviewChapter(this.runtime, bookId, chapterNumber);
  }

  reviseDraft(bookId: string, chapterNumber?: number, mode: ReviseMode = DEFAULT_REVISE_MODE, externalContext?: string, editScope?:{readonly targetText?:string;readonly editorial?:boolean}): Promise<ReviseResult> {
    return reviseDraft(this.runtime, bookId, chapterNumber, mode, externalContext, editScope);
  }

  writeNextChapter(bookId: string, wordCount?: number, temperatureOverride?: number, externalContext?: string): Promise<ChapterPipelineResult> {
    return writeNextChapter(this.runtime, bookId, wordCount, temperatureOverride, externalContext);
  }

  writeChapters(bookId: string, chapterCount: number, options: WriteChaptersOptions = {}): Promise<ReadonlyArray<ChapterPipelineResult>> {
    return writeChapters(this.runtime, bookId, chapterCount, options);
  }

  resyncChapterStateAndAudit(bookId: string, chapterNumber?: number, options: { readonly allowNewHooks?: boolean } = {}): Promise<{
    readonly chapter: ChapterPipelineResult;
    readonly audit: AuditResult & { readonly chapterNumber: number };
  }> {
    return resyncChapterStateAndAudit(this.runtime, bookId, chapterNumber, options);
  }

  generateStyleGuide(bookId: string, referenceText: string, sourceName?: string): Promise<string> {
    return generateStyleGuide(this.runtime, bookId, referenceText, sourceName);
  }

  importCanon(targetBookId: string, parentBookId: string): Promise<string> {
    return importCanon(this.runtime, targetBookId, parentBookId);
  }

  importChapters(input: ImportChaptersInput): Promise<ImportChaptersResult> {
    return importChapters(this.runtime, input);
  }
}
