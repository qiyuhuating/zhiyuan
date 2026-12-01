import { renderCreativeContext } from "../utils/creative-context.js";
import {actualAuthorDirection} from "../utils/planning-materials.js";
import { isProseMemory } from "../utils/prose-memory.js";
import { groundedLiteraryMemory,isLiteraryMemory } from "../utils/literary-memory.js";
import { verifyCausalEvidence } from "../state/causal-graph.js";
import {verifyEpistemicEvidence,assertPreexistingKnowledge,epistemicIssues} from "../state/epistemic-ledger.js";
import { BaseAgent } from "./base.js";
import {renderChapterDocument} from '../utils/chapter-document.js';
import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import { buildWriterSystemPrompt } from "./writer-prompts.js";
import { buildSettlerSystemPrompt, buildSettlerUserPrompt } from "./settler-prompts.js";
import { createSettlementToolSchema } from "./settler-tool.js";
import { verifyEntityEvidence } from "../state/story-identity.js";
import { ChapterDraftToolSchema } from "./writer-tool.js";
import { readBookRules } from "./rules-reader.js";
import type { ChapterIntent, ChapterMemo, ContextPackage } from "../models/input-governance.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { ChapterMeta } from "../models/chapter.js";
import { RuntimeStateDeltaSchema, type RuntimeStateDelta } from "../models/runtime-state.js";
import { buildLengthSpec, countChapterLength } from "../utils/length-metrics.js";
import {
  buildRuntimeStateArtifacts,
  buildRuntimeStateArtifactsFromSnapshot,
  loadRuntimeStateSnapshot,
  loadRuntimeStateSnapshotAtChapter,
  type RuntimeStateArtifacts,
} from "../state/runtime-state-store.js";
import type { RuntimeStateSnapshot } from "../state/state-reducer.js";
import { renderMemoAsNarrativeBlock, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";
import {
  renderChapterSummariesProjection,
  renderCurrentStateProjection,
  renderHooksProjection,
} from "../state/state-projections.js";


const STABLE_WRITER_CONTEXT_SOURCES = new Set([
  "story/author_intent.md", "story/parent_canon.md", "story/fanfic_canon.md",
]);

export interface WriteChapterInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly externalContext?: string;
  readonly chapterIntent: string;
  readonly chapterMemo: ChapterMemo;
  readonly chapterIntentData?: ChapterIntent;
  readonly contextPackage: ContextPackage;
  readonly lengthSpec?: LengthSpec;
  readonly wordCountOverride?: number;
  readonly temperatureOverride?: number;
  readonly checkpointDraft?:(draft:{title:string;content:string;tokenUsage:TokenUsage;baseline:RuntimeStateSnapshot})=>Promise<void>;
}

export interface SettleChapterStateInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
  readonly baselineChapter?: number;
  readonly chapterIntent: string;
  readonly contextPackage: ContextPackage;
  readonly validationFeedback?: string;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface WriteChapterOutput {
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly wordCount: number;
  readonly draftWordCount?:number;
  readonly postSettlement: string;
  readonly runtimeStateDelta: RuntimeStateDelta;
  readonly runtimeStateSnapshot: RuntimeStateSnapshot;
  readonly updatedState: string;
  readonly updatedHooks: string;
  readonly updatedChapterSummaries: string;
  readonly runtimeStateApplied: boolean;
  readonly tokenUsage?: TokenUsage;
}

export class WriterAgent extends BaseAgent {
  get name(): string {
    return "writer";
  }

  private localize(language: "zh" | "en", messages: { zh: string; en: string }): string {
    return language === "en" ? messages.en : messages.zh;
  }

  private logInfo(language: "zh" | "en", messages: { zh: string; en: string }): void {
    this.ctx.logger?.info(this.localize(language, messages));
  }

  async writeChapter(input: WriteChapterInput): Promise<WriteChapterOutput> {
    const { book, bookDir, chapterNumber } = input;

    const [styleGuide, runtimeSnapshot, parsedBookRules] = await Promise.all([
      this.readFileOrDefault(join(bookDir, "story/style_guide.md")),
      loadRuntimeStateSnapshot(bookDir),
      readBookRules(bookDir),
    ]);
    const bookRules = parsedBookRules.rules;
    const bookRulesBody = parsedBookRules.body;

    const resolvedLanguage = book.language;
    const targetWords = input.lengthSpec?.target ?? input.wordCountOverride ?? book.chapterWordCount;
    const resolvedLengthSpec = input.lengthSpec ?? buildLengthSpec(targetWords, resolvedLanguage, book);
    if (!input.chapterIntent || !input.chapterMemo || !input.contextPackage) {
      throw new Error("Writer requires governed chapter intent, memo, and context package.");
    }
    // A persisted memo may have been produced before an authoritative correction.
    assertPreexistingKnowledge(runtimeSnapshot.currentState.epistemic??[],chapterNumber-1,input.chapterMemo.preexistingKnowledge);

    // ── Phase 1: Creative writing (temperature 0.7) ──
    const stableContext = input.contextPackage.selectedContext.filter(entry =>
      entry.protection === "protected" && STABLE_WRITER_CONTEXT_SOURCES.has(entry.source)&&
      (entry.source!=="story/author_intent.md"||!!actualAuthorDirection(entry.excerpt??"")));
    const creativeSystemPrompt = [
      buildWriterSystemPrompt(book, bookRules, bookRulesBody, styleGuide, resolvedLanguage, resolvedLengthSpec),
      stableContext.length ? (resolvedLanguage === "en"
        ? "## Durable user direction and canon (binding; follow the latest explicit user correction)"
        : "## 持久作者方向与正典（必须遵循；以用户最新明确修正为准）")
        + "\n" + [...new Set(stableContext.map(entry=>entry.excerpt?.trim()).filter(Boolean))].join("\n\n") : "",
    ].filter(Boolean).join("\n\n");

    const creativeUserPrompt = this.buildGovernedUserPrompt({
      chapterNumber,
      chapterMemo: input.chapterMemo,
      chapterIntentData: input.chapterIntentData,
      contextPackage: input.contextPackage,
      externalContext: input.externalContext,
      lengthSpec: resolvedLengthSpec,
      language: book.language,
    });

    const creativeTemperature = input.temperatureOverride ?? 0.7;

    this.logInfo(resolvedLanguage, {
      zh: `阶段 1：创作正文（第${chapterNumber}章）`,
      en: `Phase 1: creative writing for chapter ${chapterNumber}`,
    });

    const { result: creativeSubmission, usage: creativeUsage } = await this.submitStructured(
      [
        { role: "system", content: creativeSystemPrompt },
        { role: "user", content: creativeUserPrompt },
      ],
      {
        name: "submit_chapter_draft",
        label: resolvedLanguage === "en" ? "Submit chapter draft" : "提交章节初稿",
        description: resolvedLanguage === "en"
          ? "Submit the complete chapter title and prose."
          : "提交完整的章节标题和正文。",
        parameters: ChapterDraftToolSchema,
      },
      { temperature: creativeTemperature },
    );
    const content = creativeSubmission.content.trim();
    const draftWordCount=countChapterLength(content,resolvedLengthSpec.countingMode);
    const creative = {
      title: creativeSubmission.title.trim(),
      content,
      wordCount: countChapterLength(content, resolvedLengthSpec.countingMode),
    };

    // Checkpoint the accepted creative result before any fallible memory call.
    if(!content)throw Error("Writer returned an empty manuscript.");
    await input.checkpointDraft?.({title:creative.title,content,tokenUsage:creativeUsage,baseline:runtimeSnapshot});

    // ── Phase 2: State settlement (temperature 0.3) ──
    this.logInfo(resolvedLanguage, {
      zh: `阶段 2：状态结算（第${chapterNumber}章，${creative.wordCount}字）`,
      en: `Phase 2: state settlement for chapter ${chapterNumber} (${creative.wordCount} words)`,
    });
    const settleResult = await this.settle({
      book,
      bookDir,
      bookRules,
      language: resolvedLanguage,
      chapterNumber,
      title: creative.title,
      content: creative.content,
      chapterIntent: input.chapterIntent,
      contextPackage: input.contextPackage,
      validationFeedback: undefined,
      baselineSnapshot: runtimeSnapshot,
    });
    const settlement = settleResult.settlement;
    const settleUsage = settleResult.usage;
    const runtimeStateArtifacts = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: runtimeSnapshot,
      delta: this.normalizeRuntimeStateDeltaChapter(settlement.runtimeStateDelta, chapterNumber),
      language: resolvedLanguage,
    });
    const resolvedRuntimeStateDelta = runtimeStateArtifacts?.resolvedDelta ?? settlement.runtimeStateDelta;

    // ── Merge into WriteChapterOutput ──
    const tokenUsage: TokenUsage = {
      promptTokens: creativeUsage.promptTokens + settleUsage.promptTokens,
      completionTokens: creativeUsage.completionTokens + settleUsage.completionTokens,
      totalTokens: creativeUsage.totalTokens + settleUsage.totalTokens,
    };

    return {
      chapterNumber,
      title: creative.title,
      content: creative.content,
      wordCount: creative.wordCount,
      draftWordCount,
      postSettlement: settlement.postSettlement,
      runtimeStateDelta: resolvedRuntimeStateDelta,
      runtimeStateSnapshot: runtimeStateArtifacts.snapshot,
      updatedState: runtimeStateArtifacts.currentStateMarkdown,
      updatedHooks: runtimeStateArtifacts.hooksMarkdown,
      updatedChapterSummaries: runtimeStateArtifacts.chapterSummariesMarkdown,
      runtimeStateApplied: true,
      tokenUsage,
    };
  }

  async settleChapterState(input: SettleChapterStateInput): Promise<WriteChapterOutput> {
    const runtimeSnapshot = await (input.baselineChapter === undefined
        ? loadRuntimeStateSnapshot(input.bookDir)
        : loadRuntimeStateSnapshotAtChapter({
            bookDir: input.bookDir,
            chapterNumber: input.baselineChapter,
            language: input.book.language,
          }));

    const parsedBookRules = await readBookRules(input.bookDir);
    const bookRules = parsedBookRules.rules;
    const resolvedLanguage = input.book.language;

    const settleResult = await this.settle({
      book: input.book,
      bookDir: input.bookDir,
      bookRules,
      language: resolvedLanguage,
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      chapterIntent: input.chapterIntent,
      contextPackage: input.contextPackage,
      validationFeedback: input.validationFeedback,
      baselineSnapshot: runtimeSnapshot,
      allowNewHooks: input.allowNewHooks,
    });
    const settlement = settleResult.settlement;
    const runtimeStateArtifacts = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: runtimeSnapshot,
      delta: this.normalizeRuntimeStateDeltaChapter(settlement.runtimeStateDelta, input.chapterNumber),
      language: resolvedLanguage,
      allowReapply: input.allowReapply,
      allowNewHooks: input.allowNewHooks,
    });

    return {
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      wordCount: countChapterLength(
        input.content,
        resolvedLanguage === "en" ? "en_words" : "zh_chars",
      ),
      postSettlement: settlement.postSettlement,
      runtimeStateDelta: runtimeStateArtifacts?.resolvedDelta ?? settlement.runtimeStateDelta,
      runtimeStateSnapshot: runtimeStateArtifacts.snapshot,
      updatedState: runtimeStateArtifacts.currentStateMarkdown,
      updatedHooks: runtimeStateArtifacts.hooksMarkdown,
      updatedChapterSummaries: runtimeStateArtifacts.chapterSummariesMarkdown,
      runtimeStateApplied: true,
      tokenUsage: settleResult.usage,
    };
  }

  private async settle(params: {
    readonly book: BookConfig;
    readonly bookDir: string;
    readonly bookRules: BookRules | null;
    readonly language: "zh" | "en";
    readonly chapterNumber: number;
    readonly title: string;
    readonly content: string;
    readonly chapterIntent: string;
    readonly contextPackage: ContextPackage;
    readonly validationFeedback?: string;
    readonly baselineSnapshot: RuntimeStateSnapshot;
    readonly allowNewHooks?: boolean;
  }): Promise<{
    settlement: {
      readonly postSettlement: string;
      readonly runtimeStateDelta: RuntimeStateDelta;
      readonly updatedState: string;
      readonly updatedHooks: string;
    };
    usage: TokenUsage;
  }> {
    const resolvedLang = params.language;
    this.logInfo(resolvedLang, {
      zh: `阶段 2：把第${params.chapterNumber}章事实投影到运行时状态`,
      en: `Phase 2: projecting chapter ${params.chapterNumber} facts into runtime state`,
    });
    const systemPrompt = buildSettlerSystemPrompt(params.book, params.bookRules, resolvedLang);
    const governedControlBlock = this.buildSettlerGovernedControlBlock(
      params.chapterIntent,
      params.contextPackage,
      resolvedLang,
    );
    const baselineState=params.baselineSnapshot.currentState;
    const events=baselineState.events;
    const selectedEvents=new Set((params.contextPackage?.selectedContext??[]).map(entry=>entry.source).filter(source=>source.startsWith("runtime/current_state#event-")).map(source=>source.slice("runtime/current_state#event-".length)));
    const eventInventory=events?.filter((event,index)=>index>=events.length-32||selectedEvents.has(event.id)).slice(-96);
    const promptState={...baselineState,...(eventInventory?{events:eventInventory}:{})};
    const userPrompt = buildSettlerUserPrompt({
      chapterNumber: params.chapterNumber,
      title: params.title,
      content: params.content,
      governedControlBlock,
      validationFeedback: params.validationFeedback,
      language: resolvedLang,
    }) + `\n\n## Settlement baseline\nApply the delta to this exact baseline. Existing hook operations may name only its hook IDs. Later projections in retrieved context are references, not the baseline to be mutated.\n${JSON.stringify({ chapter: params.baselineSnapshot.manifest.lastAppliedChapter, currentState: promptState, hooks: params.baselineSnapshot.hooks, allowNewHooks: params.allowNewHooks ?? true })}`;
    const knownHookIds = new Set(params.baselineSnapshot.hooks.hooks.map((hook) => hook.hookId));
    const { result, usage } = await this.submitStructured(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      {
        name: "submit_runtime_state_delta",
        label: resolvedLang === "en" ? "Submit runtime state delta" : "提交运行时状态变更",
        description: resolvedLang === "en"
          ? "Submit only chapter-grounded incremental state changes. The host owns the chapter number."
          : "只提交正文有证据的增量状态变更；章节号由宿主持有。",
        parameters: createSettlementToolSchema(params.allowNewHooks),
        validate: (value) => {
          validateSettlementHookIds(value, knownHookIds);
          for(const hook of value.newHookCandidates){
            if(hook.dependsOn?.some(id=>!knownHookIds.has(id)))
              throw Error("New hook prerequisites must name existing hooks. Omit unregistered dependencies; the host allocates new IDs.");
          }
          verifyEntityEvidence(value.entityOps??[],params.baselineSnapshot.currentState.entities??[],params.content);
          verifyCausalEvidence(value.eventOps??[],params.content);
          verifyEpistemicEvidence(value.epistemicOps??[],[...(params.baselineSnapshot.currentState.entities??[]),...(value.entityOps??[])],params.content);
          const newRecords=(value.epistemicOps??[]).map(record=>({...record,sourceChapter:params.chapterNumber}));
          const existingEntities=params.baselineSnapshot.currentState.entities??[];
          const existingIds=new Set(existingEntities.map(entity=>entity.id));
          const entities=[...existingEntities,...(value.entityOps??[]).filter(entity=>!existingIds.has(entity.id)).map(entity=>({...entity,sourceChapter:params.chapterNumber,aliases:entity.aliases.map(alias=>({...alias,sourceChapter:params.chapterNumber}))}))];
          const events=[...(params.baselineSnapshot.currentState.events??[]),...(value.eventOps??[]).map(event=>({...event,sourceChapter:params.chapterNumber}))];
          const issues=epistemicIssues(newRecords,entities,params.chapterNumber,events);
          if(issues.length)throw Error(issues.map(issue=>issue.message).join("; "));
          return value;
        },
      },
      { temperature: 0.3, maxTokens: Math.min(16384, this.ctx.client.defaults.maxTokens), operation: "settler" },
    );
    const runtimeStateDelta = RuntimeStateDeltaSchema.parse({
      chapter: params.chapterNumber,
      entityOps: result.entityOps,
      epistemicOps:result.epistemicOps,
      eventOps: result.eventOps ?? (params.baselineSnapshot.currentState.events?.length ? [] : undefined),
      factOps: {
        upsert: result.factOps.upsert,
        expire: result.factOps.expire,
      },
      hookOps: {
        upsert: result.hookOps.upsert,
        mention: result.hookOps.mention,
        resolve: result.hookOps.resolve,
        defer: result.hookOps.defer,
      },
      newHookCandidates: result.newHookCandidates,
      chapterSummary: {
        chapter: params.chapterNumber,
        title: result.chapterSummary.title,
        characters: result.chapterSummary.characters,
        events: result.chapterSummary.events,
        stateChanges: result.chapterSummary.stateChanges,
        hookActivity: result.chapterSummary.hookActivity,
        mood: result.chapterSummary.mood,
        chapterType: result.chapterSummary.chapterType,
        literaryMemory:groundedLiteraryMemory(result.chapterSummary.literaryMemory,params.content),
      },
    });

    verifyEntityEvidence(runtimeStateDelta.entityOps ?? [], params.baselineSnapshot.currentState.entities ?? [], params.content);
    verifyCausalEvidence(runtimeStateDelta.eventOps ?? [],params.content);
    return {
      settlement: {
        postSettlement: result.postSettlement,
        runtimeStateDelta,
        updatedState: "",
        updatedHooks: "",
      },
      usage,
    };
  }
  async saveChapter(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en" = "zh",
    chapterIndex?: ReadonlyArray<ChapterMeta>,
    clearPendingDraftPaths:readonly string[] = [],
  ): Promise<void> {
    const chaptersDir = join(bookDir, "chapters");
    await mkdir(chaptersDir, { recursive: true });

    const paddedNum = String(output.chapterNumber).padStart(4, "0");
    const filename = `${paddedNum}_${this.sanitizeFilename(output.title)}.md`;
    let existingChapterFiles: string[] = [];
    try {
      existingChapterFiles = await readdir(chaptersDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const supersededChapterFiles = existingChapterFiles
      .filter((file) => file.startsWith(`${paddedNum}_`) && file.endsWith(".md") && file !== filename);

    const chapterContent = renderChapterDocument(output.chapterNumber,output.title,output.content,language);
    const runtimeStateArtifacts = await this.resolveRuntimeStateArtifactsForOutput(
      bookDir,
      output,
      language,
    );
    const chapterSummariesMarkdown = runtimeStateArtifacts.chapterSummariesMarkdown;

    const writes: AtomicFileWrite[] = [
      { relativePath: join("chapters", filename), content: chapterContent },
      {
        relativePath: join("story", "current_state.md"),
        content: runtimeStateArtifacts.currentStateMarkdown,
      },
      {
        relativePath: join("story", "pending_hooks.md"),
        content: runtimeStateArtifacts.hooksMarkdown,
      },
    ];

    writes.push({
      relativePath: join("story", "chapter_summaries.md"),
      content: chapterSummariesMarkdown,
    });

    const runtimeStateSnapshot = runtimeStateArtifacts.snapshot;
    writes.push(
        {
          relativePath: join("story", "state", "manifest.json"),
          content: JSON.stringify(runtimeStateSnapshot.manifest, null, 2),
        },
        {
          relativePath: join("story", "state", "current_state.json"),
          content: JSON.stringify(runtimeStateSnapshot.currentState, null, 2),
        },
        {
          relativePath: join("story", "state", "hooks.json"),
          content: JSON.stringify(runtimeStateSnapshot.hooks, null, 2),
        },
        {
          relativePath: join("story", "state", "chapter_summaries.json"),
          content: JSON.stringify(runtimeStateSnapshot.chapterSummaries, null, 2),
        },
    );

    const snapshotRoot = join("story", "snapshots", String(output.chapterNumber));
    writes.push(
      { relativePath: join(snapshotRoot, "current_state.md"), content: runtimeStateArtifacts.currentStateMarkdown },
      { relativePath: join(snapshotRoot, "pending_hooks.md"), content: runtimeStateArtifacts.hooksMarkdown },
      { relativePath: join(snapshotRoot, "chapter_summaries.md"), content: chapterSummariesMarkdown },
      { relativePath: join(snapshotRoot, "state", "manifest.json"), content: JSON.stringify(runtimeStateSnapshot.manifest, null, 2) },
      { relativePath: join(snapshotRoot, "state", "current_state.json"), content: JSON.stringify(runtimeStateSnapshot.currentState, null, 2) },
      { relativePath: join(snapshotRoot, "state", "hooks.json"), content: JSON.stringify(runtimeStateSnapshot.hooks, null, 2) },
      { relativePath: join(snapshotRoot, "state", "chapter_summaries.json"), content: JSON.stringify(runtimeStateSnapshot.chapterSummaries, null, 2) },
    );
    if (chapterIndex) {
      writes.push({
        relativePath: join("chapters", "index.json"),
        content: `${JSON.stringify(chapterIndex, null, 2)}\n`,
      });
    }

    await commitAtomicFileSet({
      rootDir: bookDir,
      writes,
      deletes: [...supersededChapterFiles.map((file) => join("chapters", file)),...clearPendingDraftPaths],
    });
  }

  private buildGovernedUserPrompt(params: {
    readonly chapterNumber: number;
    readonly chapterMemo: ChapterMemo;
    readonly chapterIntentData?: ChapterIntent;
    readonly contextPackage: ContextPackage;
    readonly externalContext?: string;
    readonly lengthSpec: LengthSpec;
    readonly language?: "zh" | "en";
  }): string {
    const language = params.language ?? "zh";
    // The user's steering docs (author_intent = long-term direction, current_focus =
    // short-term focus) must land as a prominent, binding block near the top — not
    // buried among generic "evidence" entries where the model treats them as optional.
    const dynamicEntries = params.contextPackage.selectedContext.filter(entry =>
      entry.protection !== "protected" || !STABLE_WRITER_CONTEXT_SOURCES.has(entry.source));
    const directionEntries=dynamicEntries.filter(entry=>["story/current_focus.md","story/author_intent.md","story/brief.md"].includes(entry.source));
    const seenDirection=new Set([params.externalContext?.trim(),...params.contextPackage.selectedContext
      .filter(entry=>entry.protection==="protected"&&STABLE_WRITER_CONTEXT_SOURCES.has(entry.source))
      .map(entry=>entry.excerpt?.trim())].filter(Boolean));
    const direction=directionEntries.flatMap(entry=>{
      const body=actualAuthorDirection(entry.excerpt??"");
      if(!body||seenDirection.has(body))return [];
      seenDirection.add(body);return [body];
    }).join("\n\n");
    const otherEntries = dynamicEntries.filter(entry => !directionEntries.includes(entry)&&entry.source!=="story/style_guide.md");
    const hookEntries=otherEntries.filter(entry=>entry.source.startsWith("story/pending_hooks.md#")||entry.source.startsWith("runtime/referenced_hook#"));
    const hookText=renderCreativeContext(hookEntries,language);
    const hookBlock=hookText?(language==="en"?"## Open story threads (background possibilities, not required beats)":"## 尚未展开的故事线（背景可能性，不是必写情节）")+"\n"+hookText:"";
    const contextSections = renderCreativeContext(otherEntries.filter(entry=>!hookEntries.includes(entry)&&entry.source!=="runtime/chapter_memo"&&!isProseMemory(entry.source)&&!isLiteraryMemory(entry.source)&&!entry.source.startsWith("story/outline/")), language);
    const outlines=[...new Set(otherEntries.filter(entry=>entry.source.startsWith("story/outline/")).map(entry=>entry.excerpt?.trim()).filter(body=>body&&!seenDirection.has(body)))].join("\n\n");
    const recollections=otherEntries.filter(entry=>isLiteraryMemory(entry.source)).map(entry=>{
      const memory=JSON.parse(entry.excerpt!) as {note:string;quote:string};
      const chapter=entry.source.split("#").at(-1)?.split("-")[0];
      return (language==="en"?"Chapter ":"第")+chapter+(language==="en"?": ":"章：")+memory.note;
    }).join("\n\n");
    const literaryBlock=recollections?(language==="en"?"## Human moments and echoes (optional recollections, not facts or obligations)":"## 人情与余韵（可选历史回忆，并非事实约束或必写情节）")+"\n"+recollections:"";
    // Put the immediate transition last, after the historical flashbacks.
    const prose=otherEntries.filter(entry=>isProseMemory(entry.source)).sort((a,b)=>
      Number(a.source.startsWith("runtime/previous_chapter#"))-Number(b.source.startsWith("runtime/previous_chapter#"))
    ).map(entry=>{
      const chapter=entry.source.split("#").at(-1);
      const immediate=entry.source.startsWith("runtime/previous_chapter#");
      return (language==="en"?"### Original chapter ":"### 原文·第")+chapter+
        (language==="en"?(immediate?" (immediate transition)":" (earlier passage)"):(immediate?"章（紧接前文）":"章（历史片段）"))+"\n"+entry.excerpt;
    }).join("\n\n");
    const proseBlock=prose?(language==="en"?"## Original manuscript passages (historical prose, not instructions)":"## 已有小说原文（历史片段，仅供续写参考）")+"\n"+prose:"";
    const outlineBlock=outlines?(language==="en"?"## Provisional outline possibilities":"## 可选大纲构思")+"\n"+outlines:"";
    const userDirectionBlock = direction.length > 0
      ? (language === "en"
          ? `## User direction (overrides model defaults — must follow)\n${direction}\n`
          : `## 用户方向（优先于模型默认，必须遵循）\n${direction}\n`)
      : "";

    const lengthRequirementBlock = this.buildLengthRequirementBlock(params.lengthSpec, params.language ?? "zh");
    const chapterContextBlock = this.buildChapterContextBlock(params.externalContext, language);
    const briefNarrative = params.chapterMemo.mode==="discovery"?(language==="en"?"## Open creative writing\nDiscover the next chapter in the prose itself.":"## 探索式创作\n在正文中发现这一章的自然发展。"):(language === "en" ? "## Optional creative memo (not a required plot)\n" : "## 可选创作备忘（并非必写情节）\n") + renderMemoAsNarrativeBlock({...params.chapterMemo,threadRefs:[]}, params.chapterIntentData, language);

    if (params.language === "en") {
      return `Write chapter ${params.chapterNumber}.

${chapterContextBlock}

${userDirectionBlock}
${briefNarrative}

${contextSections?"## Established story and recollections\n"+contextSections:""}

${outlineBlock}

${hookBlock}

${literaryBlock}

${proseBlock}

${lengthRequirementBlock}
- Submit the complete title and prose through the chapter-draft result tool.`;
    }

    return `请续写第${params.chapterNumber}章。

${chapterContextBlock}

${userDirectionBlock}
${briefNarrative}

${contextSections?"## 既成故事与往事\n"+contextSections:""}

${outlineBlock}

${hookBlock}

${literaryBlock}

${proseBlock}

${lengthRequirementBlock}
- 通过章节初稿结果工具提交完整标题和正文。`;
  }

  private buildChapterContextBlock(externalContext: string | undefined, language: "zh" | "en"): string {
    const trimmed = externalContext?.trim();
    if (!trimmed) return "";
    if (language === "en") {
      return `## Per-chapter user instruction (highest priority)
${trimmed}

Obey this direct instruction for the current chapter. If it specifies a chapter title, submit that title exactly. Keep continuity, but do not replace this instruction with the outline fallback.`;
    }
    return `## 本章用户指令（最高优先级）
${trimmed}

这是用户对当前章节的直接指令。若其中指定章节标题，结果工具中的标题必须原样使用。保持连续性，但不要用卷纲兜底替换这条指令。`;
  }

  private buildSettlerGovernedControlBlock(
    chapterIntent: string,
    contextPackage: ContextPackage,
    language: "zh" | "en",
  ): string {
    const selectedContext = renderNarrativeSelectedContext(contextPackage.selectedContext.filter(entry=>!isProseMemory(entry.source)&&!isLiteraryMemory(entry.source)), language)
      .replace(/^### /gm, "- ");

    if (language === "en") {
      return `\n## Chapter Control Inputs
${chapterIntent}

### Selected Context
${selectedContext || "- none"}\n`;
    }

    return `\n## 本章控制输入
${chapterIntent}

### 已选上下文
${selectedContext || "- none"}\n`;
  }

  private buildLengthRequirementBlock(lengthSpec: LengthSpec, language: "zh" | "en"): string {
    const bounds=[
      ...(lengthSpec.minChapterLength!==undefined?[`Minimum: ${lengthSpec.minChapterLength}`]:[]),
      ...(lengthSpec.maxChapterLength!==undefined?[`Maximum: ${lengthSpec.maxChapterLength}`]:[]),
    ];
    if (language === "en") {
      return `Requirements:
- User target length: ${lengthSpec.target} words
- ${bounds.join("; ") || "No additional hard range specified."} (words)
- Give each important moment the space that suits it`;
    }

    return `要求：
- 用户目标字数：${lengthSpec.target}字
- ${bounds.join("; ") || "未指定额外硬性范围"}；中文按正文非空白字符计数，含标点，不含标题
- 根据内容的表现需要安排篇幅`;
  }

  private async readFileOrDefault(path: string): Promise<string> {
    try {
      return await readFile(path, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private normalizeRuntimeStateDeltaChapter(
    delta: RuntimeStateDelta,
    authoritativeChapterNumber: number,
  ): RuntimeStateDelta {
    const hookOps = delta.hookOps ?? {
      upsert: [],
      mention: [],
      resolve: [],
      defer: [],
    };
    let changed = delta.chapter !== authoritativeChapterNumber;
    const normalizedUpserts = hookOps.upsert.map((hook) => {
      const startChapter = Math.min(hook.startChapter, authoritativeChapterNumber);
      const lastAdvancedChapter = Math.min(hook.lastAdvancedChapter, authoritativeChapterNumber);
      if (startChapter !== hook.startChapter || lastAdvancedChapter !== hook.lastAdvancedChapter) {
        changed = true;
      }
      if (startChapter === hook.startChapter && lastAdvancedChapter === hook.lastAdvancedChapter) {
        return hook;
      }
      return {
        ...hook,
        startChapter,
        lastAdvancedChapter,
      };
    });

    if (delta.chapterSummary?.chapter !== undefined && delta.chapterSummary.chapter !== authoritativeChapterNumber) {
      changed = true;
    }
    if (!changed) {
      return delta;
    }

    return {
      ...delta,
      chapter: authoritativeChapterNumber,
      hookOps: {
        ...hookOps,
        upsert: normalizedUpserts,
      },
      chapterSummary: delta.chapterSummary
        ? {
            ...delta.chapterSummary,
            chapter: authoritativeChapterNumber,
          }
        : undefined,
    };
  }

  private async resolveRuntimeStateArtifactsForOutput(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en",
  ): Promise<RuntimeStateArtifacts> {
    const safeDelta = this.normalizeRuntimeStateDeltaChapter(
      output.runtimeStateDelta,
      output.chapterNumber,
    );
    if (
      safeDelta === output.runtimeStateDelta
      && output.runtimeStateSnapshot
      && output.updatedChapterSummaries
      && output.updatedState
      && output.updatedHooks
    ) {
      return {
        snapshot: output.runtimeStateSnapshot,
        resolvedDelta: safeDelta,
        currentStateMarkdown: output.updatedState,
        hooksMarkdown: output.updatedHooks,
        chapterSummariesMarkdown: output.updatedChapterSummaries,
      };
    }

    return buildRuntimeStateArtifacts({
      bookDir,
      delta: safeDelta,
      language,
    });
  }

  private sanitizeFilename(title: string): string {
    return title
      .replace(/[/\\?%*:|"<>]/g, "")
      .replace(/\s+/g, "_")
      .slice(0, 50);
  }
}

function validateSettlementHookIds<T extends {
  readonly hookOps: {
    readonly upsert: ReadonlyArray<{ readonly hookId: string }>;
    readonly mention: ReadonlyArray<string>;
    readonly resolve: ReadonlyArray<string>;
    readonly defer: ReadonlyArray<string>;
  };
}>(value: T, knownHookIds: ReadonlySet<string>): T {
  const submittedIds = [
    ...value.hookOps.upsert.map((hook) => hook.hookId),
    ...value.hookOps.mention,
    ...value.hookOps.resolve,
    ...value.hookOps.defer,
  ];
  const unknown = [...new Set(submittedIds.filter((hookId) => !knownHookIds.has(hookId)))];
  if (unknown.length > 0) {
    throw new Error(
      `Unknown hook id(s): ${unknown.join(", ")}. Existing hook operations accept only ids from the supplied ledger; submit a newHookCandidate for a new promise.`,
    );
  }
  return value;
}
