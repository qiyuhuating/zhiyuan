import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ChapterSummariesStateSchema,
  HooksStateSchema,
  type ChapterSummaryRow,
  type HookRecord,
  type CurrentStateState,
} from "../models/runtime-state.js";
import {
  type SearchDocument,
  type SearchHit,
} from "../retrieval/local-search.js";
import { StoryCausalGraph } from "../state/causal-graph.js";
import { searchStoryRanks, prepareStoryCorpus, searchPreparedStoryRanksView, type PreparedStoryCorpus } from "../retrieval/story-search.js";
import { isReadOnlyContextSnapshot, getReadOnlyContextVolume } from "../state/runtime-state-store.js";
import { FingerprintFileCache } from "./fingerprint-file-cache.js";
export interface MemorySelection {
  readonly summaries: ReadonlyArray<ChapterSummaryRow>;
  readonly lookupSummaries: ReadonlyArray<ChapterSummaryRow>;
  readonly hooks: ReadonlyArray<HookRecord>;
  readonly lookupHooks: ReadonlyArray<HookRecord>;
  readonly volumeSummaries: ReadonlyArray<VolumeSummarySelection>;
  readonly dbPath: string;
  readonly retrievalTrace: MemoryRetrievalTrace;
}

export interface MemoryRetrievalTrace {
  readonly engine: "sqlite-fts5-bm25" | "sqlite-fts5-rrf";
  readonly query: string;
  readonly selectionMode: "semantic" | "complete";
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly source: string;
    readonly score: number;
  }>;
  readonly semanticSelectedIds: ReadonlyArray<string>;
}

export interface MemorySemanticSelectionRequest {
  readonly chapterNumber: number;
  readonly query: string;
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly source: string;
    readonly title: string;
    readonly excerpt: string;
  }>;
}

export type MemorySemanticSelector = (
  request: MemorySemanticSelectionRequest,
) => Promise<ReadonlyArray<string>>;

export interface VolumeSummarySelection {
  readonly heading: string;
  readonly content: string;
  readonly anchor: string;
}

export async function retrieveMemorySelection(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly goal: string;
  readonly semanticSelector?: MemorySemanticSelector;
}): Promise<MemorySelection> {
  const prepared = await prepareMemorySelection(params);
  return prepared(params.semanticSelector);
}

/** Build one immutable candidate corpus; semantic selection can be repeated without rereading or indexing. */
export async function prepareMemorySelection(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly goal: string;
  readonly state?: { readonly currentState?: CurrentStateState; readonly hooks: { readonly hooks: readonly HookRecord[] }; readonly chapterSummaries: { readonly rows: readonly ChapterSummaryRow[] } };
}): Promise<(selector?: MemorySemanticSelector) => Promise<MemorySelection>> {
  const storyDir = join(params.bookDir, "story");
  const stateDir = join(storyDir, "state");
  const capturedVolume=params.state&&getReadOnlyContextVolume(params.state,params.bookDir);
  const [volumeSummariesMarkdown,structuredHooks,structuredSummaries]=params.state&&capturedVolume!==undefined
    ?[capturedVolume,params.state.hooks,params.state.chapterSummaries] as const
    :await Promise.all([
      readOptionalText(join(storyDir,"volume_summaries.md")),
      params.state?.hooks??readStructuredState(join(stateDir,"hooks.json"),HooksStateSchema),
      params.state?.chapterSummaries??readStructuredState(join(stateDir,"chapter_summaries.json"),ChapterSummariesStateSchema),
    ]);
  const retrievalQuery = params.goal;
  const summaries = structuredSummaries.rows;
  const dbPath = join(storyDir, "memory.db");
  // Reuse only provenance-checked immutable runtime sources. Caller-supplied
  // mutable state always follows the exact original construction path.
  const trusted=params.state!==undefined&&isReadOnlyContextSnapshot(params.state);
  const cached=trusted&&contextCorpus?.dbPath===dbPath&&contextCorpus.hooks===structuredHooks&&
    contextCorpus.summaries===structuredSummaries&&contextCorpus.volume===volumeSummariesMarkdown
    ?contextCorpus:undefined;
  const parsedVolumeSummaries=cached?.parsedVolumeSummaries??parseVolumeSummariesMarkdown(volumeSummariesMarkdown);
  const searchableHooks=cached?.searchableHooks??structuredHooks.hooks.filter(hook=>hook.status!=="resolved"&&hook.status!=="superseded");
  const documents=cached?.documents??buildMemorySearchDocuments({
    summaries,
    hooks: searchableHooks,
    volumeSummaries: parsedVolumeSummaries,
  });
  const byId=cached?.byId??new Map(documents.map(document=>[document.id,document]));
  let corpus=cached?.corpus;
  if(trusted&&!cached){
    // Keep a single bounded prepared corpus; large inputs keep the normal
    // budgeted path instead of retaining a second copy of their manifest.
    let bytes=0;
    for(const doc of documents){
      bytes+=512+2*(doc.id.length+doc.scope.length+doc.kind.length+doc.source.length+doc.title.length+doc.body.length+JSON.stringify(doc.metadata??{}).length);
      if(bytes>4*1024*1024)break;
    }
    contextCorpus=undefined;
    if(bytes<=4*1024*1024){
      corpus=prepareStoryCorpus(documents);
      for(const volume of parsedVolumeSummaries)Object.freeze(volume);
      Object.freeze(parsedVolumeSummaries);
      Object.freeze(searchableHooks);
      contextCorpus={dbPath,hooks:structuredHooks,summaries:structuredSummaries,volume:volumeSummariesMarkdown,documents,byId,corpus,parsedVolumeSummaries,searchableHooks,summaryById:new Map(summaries.map(s=>[summaryDocumentId(s.chapter),s]))};
    }
  }
  const ranks=corpus
    ?await searchPreparedStoryRanksView({path:dbPath,scope:STORY_MEMORY_SCOPE,query:retrievalQuery,corpus})
    :await searchStoryRanks({path:dbPath,scope:STORY_MEMORY_SCOPE,query:retrievalQuery,documents});
  // The rank array is reused only after Rust revalidates the SQLite version.
  // Graph/candidate projections additionally require the identical immutable
  // runtime state and chapter; model selections are never cached.
  const owner=corpus&&contextCorpus?.corpus===corpus?contextCorpus:undefined;
  const state=params.state?.currentState;
  let projection=owner?.projection;
  if(!projection||projection.ranks!==ranks||projection.state!==state||projection.chapter!==params.chapterNumber){
    projection=buildCandidateProjection(ranks,documents,byId,structuredHooks.hooks,state,params.chapterNumber,Boolean(owner));
    if(owner)owner.projection=projection;
  }
  const {allCandidates,allowed,descriptors,trace,engine}=projection;
  return async (selector) => {
    const semanticSelection=await selectSemanticCandidateIds({
      selector,chapterNumber:params.chapterNumber,query:retrievalQuery,hits:allCandidates,allowed,descriptors:owner?descriptors:descriptors.map(entry=>({...entry})),
    });
    const selectedIds=new Set(semanticSelection.selectedIds);
    let selectedSummaries:ChapterSummaryRow[];
    if(owner){
      const ids=new Set(selectedIds);
      ids.add(summaryDocumentId(params.chapterNumber-1));
      selectedSummaries=[];
      for(const id of ids){
        const summary=owner.summaryById.get(id);
        if(summary&&summary.chapter<params.chapterNumber)selectedSummaries.push(summary);
      }
      selectedSummaries.sort((a,b)=>a.chapter-b.chapter);
    }else selectedSummaries=selectSummariesById(summaries,params.chapterNumber,selectedIds);
    return {
      summaries:selectedSummaries,lookupSummaries:summaries,
      hooks:searchableHooks.filter(hook=>selectedIds.has(hookDocumentId(hook.hookId))),
      lookupHooks:searchableHooks,
      volumeSummaries:parsedVolumeSummaries.filter((_,index)=>selectedIds.has(volumeSummaryDocumentId(index))),
      dbPath,
      retrievalTrace:{engine,query:retrievalQuery,selectionMode:"semantic",candidates:owner?trace:trace.map(entry=>({...entry})),semanticSelectedIds:semanticSelection.selectedIds},
    };
  };

}

const STORY_MEMORY_SCOPE = "story-memory";
type LexicalRanks=readonly Readonly<{id:string;score:number}>[];
type CandidateProjection={
  ranks:LexicalRanks;state:CurrentStateState|undefined;chapter:number;
  allCandidates:SearchHit[];allowed:Set<string>;
  descriptors:MemorySemanticSelectionRequest["candidates"];
  trace:MemoryRetrievalTrace["candidates"];engine:MemoryRetrievalTrace["engine"];
};
let contextCorpus: {
  dbPath:string;hooks:object;summaries:object;volume:string;documents:SearchDocument[];
  byId:Map<string,SearchDocument>;corpus:PreparedStoryCorpus;summaryById:Map<string,ChapterSummaryRow>;
  parsedVolumeSummaries:VolumeSummarySelection[];searchableHooks:HookRecord[];projection?:CandidateProjection;
}|undefined;
const volumeTextCache=new FingerprintFileCache(text=>text,16,1024*1024);

function buildCandidateProjection(
  ranks:LexicalRanks,documents:SearchDocument[],byId:ReadonlyMap<string,SearchDocument>,
  hooks:readonly HookRecord[],state:CurrentStateState|undefined,chapter:number,freeze:boolean,
):CandidateProjection{
  let hits:SearchHit[]=ranks.flatMap(({id,score})=>{
    const doc=byId.get(id);
    return doc?[{...doc,score}]:[];
  });
  const graphRanks=hookEvidenceRanks(hits,hooks,byId,chapter);
  const causalRanks:string[]=[];
  if(state?.events?.length){
    const graph=new StoryCausalGraph(state.events,state.entities??[],state.chapter);
    const matchedChapters=new Set(hits.filter(hit=>hit.kind==="chapter-summary").slice(0,12).map(hit=>hit.metadata?.chapter));
    const seeds=state.events.filter(event=>event.sourceChapter<chapter&&matchedChapters.has(event.sourceChapter)).map(event=>event.id);
    for(const event of graph.ancestors(seeds,chapter-1)){
      const id=summaryDocumentId(event.sourceChapter);
      if(byId.has(id))causalRanks.push(id);
    }
  }
  const fused=Boolean(graphRanks.length||causalRanks.length);
  if(fused)hits=reciprocalRankFusion([hits.map(hit=>hit.id),graphRanks,causalRanks]).map(({id,score})=>({...byId.get(id)!,score}));
  const allowed=new Set(hits.map(hit=>hit.id));
  const allCandidates=hits;
  for(const doc of documents){
    if(!allowed.has(doc.id)){allowed.add(doc.id);allCandidates.push({...doc,score:-1_000_000});}
  }
  const descriptors=allCandidates.map(({id,kind,source,title,body})=>({id,kind,source,title,excerpt:body}));
  const trace=allCandidates.map(({id,kind,source,score})=>({id,kind,source,score}));
  if(freeze){
    for(const descriptor of descriptors)Object.freeze(descriptor);
    for(const entry of trace)Object.freeze(entry);
    Object.freeze(descriptors);Object.freeze(trace);
  }
  return {ranks,state,chapter,allCandidates,allowed,descriptors,trace,engine:fused?"sqlite-fts5-rrf":"sqlite-fts5-bm25"};
}

/** Rank only explicit prerequisite links and their recorded source chapters. */
function hookEvidenceRanks(hits: readonly SearchHit[], hooks: readonly HookRecord[], candidates: ReadonlyMap<string, SearchDocument>, chapter: number): string[] {
  const seeds = hits.filter(hit => hit.kind === "hook").map(hit => hit.id.slice("hook:".length));
  if (!seeds.length) return [];
  const byId = new Map(hooks.map(hook => [hook.hookId, hook]));
  const queue = [...seeds], visited = new Set<string>(), ranked = new Set<string>();
  const add = (id: string) => { if (candidates.has(id)) ranked.add(id); };
  for (let i = 0; i < queue.length && visited.size < 200; i++) {
    const id = queue[i]!;
    if (visited.has(id)) continue;
    visited.add(id);
    const hook = byId.get(id);
    if (!hook || hook.startChapter >= chapter) continue;
    add(hookDocumentId(id));
    if (hook.startChapter > 0) add(summaryDocumentId(hook.startChapter));
    for (const prerequisite of hook.dependsOn ?? []) queue.push(prerequisite);
  }
  return [...ranked];
}

/** Combine ranks rather than incompatible BM25 and graph scores. */
function reciprocalRankFusion(rankings: readonly (readonly string[])[]): {id: string; score: number}[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    for (let i = 0; i < ranking.length; i++) {
      const id = ranking[i]!;
      if (seen.has(id)) continue;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i));
    }
  }
  return [...scores].map(([id, score]) => ({id, score})).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

async function selectSemanticCandidateIds(params: {
  readonly selector?: MemorySemanticSelector;
  readonly chapterNumber: number;
  readonly query: string;
  readonly hits: ReadonlyArray<SearchHit>;
  readonly allowed:ReadonlySet<string>;
  readonly descriptors:MemorySemanticSelectionRequest["candidates"];
}): Promise<{ readonly selectedIds: ReadonlyArray<string> }> {
  if (params.hits.length === 0) return { selectedIds: [] };
  if (!params.selector) throw new Error("Story-memory semantic selector is required.");
  const selected = await params.selector({
    chapterNumber: params.chapterNumber,
    query: params.query,
    candidates:params.descriptors,
  });
  const selectedIds = [...new Set(selected)];
  const unknown = selectedIds.filter((id) => !params.allowed.has(id));
  if (unknown.length > 0) throw new Error(`Semantic memory selector returned unknown ids: ${unknown.join(", ")}`);
  return { selectedIds };
}

async function readStructuredState<T>(
  path: string,
  schema: { parse(value: unknown): T },
): Promise<T> {
  const raw = await readFile(path, "utf-8");
  return schema.parse(JSON.parse(raw));
}

async function readOptionalText(path: string): Promise<string> {
  try {
    return await volumeTextCache.read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function buildMemorySearchDocuments(input: {
  readonly summaries: ReadonlyArray<ChapterSummaryRow>;
  readonly hooks: ReadonlyArray<HookRecord>;
  readonly volumeSummaries: ReadonlyArray<VolumeSummarySelection>;
}): SearchDocument[] {
  return [
    ...input.summaries.map((summary) => ({
      id: summaryDocumentId(summary.chapter),
      scope: STORY_MEMORY_SCOPE,
      kind: "chapter-summary",
      source: `story/chapter_summaries.md#${summary.chapter}`,
      title: summary.title || `Chapter ${summary.chapter}`,
      body: [
        summary.characters,
        summary.events,
        summary.stateChanges,
        summary.hookActivity,
        summary.mood,
        summary.chapterType,
        ...(summary.literaryMemory??[]).flatMap(memory=>[memory.note,memory.quote]),
      ].filter(Boolean).join("\n"),
      metadata: { chapter: summary.chapter },
    })),
    ...input.hooks.map((hook) => ({
      id: hookDocumentId(hook.hookId),
      scope: STORY_MEMORY_SCOPE,
      kind: "hook",
      source: `story/pending_hooks.md#${hook.hookId}`,
      title: [hook.hookId, hook.type].filter(Boolean).join(" "),
      body: [hook.status, hook.expectedPayoff, hook.notes, ...(hook.dependsOn ?? []), hook.paysOffInArc].filter(Boolean).join("\n"),
      metadata: { hookId: hook.hookId },
    })),
    ...input.volumeSummaries.map((summary, index) => ({
      id: volumeSummaryDocumentId(index),
      scope: STORY_MEMORY_SCOPE,
      kind: "volume-summary",
      source: `story/volume_summaries.md#${summary.anchor}`,
      title: summary.heading,
      body: summary.content,
      metadata: { index },
    })),
  ];
}

function summaryDocumentId(chapter: number): string {
  return `summary:${chapter}`;
}

function hookDocumentId(hookId: string): string {
  return `hook:${hookId}`;
}

function volumeSummaryDocumentId(index: number): string {
  return `volume-summary:${index}`;
}

function parseVolumeSummariesMarkdown(markdown: string): VolumeSummarySelection[] {
  if (!markdown.trim()) return [];

  const sections = markdown
    .split(/^##\s+/m)
    .map((section) => section.trim())
    .filter(Boolean);

  return sections.map((section) => {
    const [headingLine, ...bodyLines] = section.split("\n");
    const heading = headingLine?.trim() ?? "";
    const content = bodyLines.join("\n").trim();

    return {
      heading,
      content,
      anchor: slugifyAnchor(heading),
    };
  }).filter((section) => section.heading.length > 0 && section.content.length > 0);
}

function selectSummariesById(
  summaries: ReadonlyArray<ChapterSummaryRow>,
  chapterNumber: number,
  selectedIds: ReadonlySet<string>,
): ChapterSummaryRow[] {
  return summaries
    .filter((summary) => summary.chapter < chapterNumber)
    .filter((summary) => summary.chapter === chapterNumber - 1
      || selectedIds.has(summaryDocumentId(summary.chapter)))
    .sort((left, right) => left.chapter - right.chapter);
}

function slugifyAnchor(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "volume-summary";
}