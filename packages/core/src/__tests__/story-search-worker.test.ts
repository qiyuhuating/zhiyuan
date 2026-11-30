import { closeStorySearchWorker, withStorySearchIndexReleased, searchStoryRanks } from "../retrieval/story-search.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSearchIndex, type SearchDocument } from "../retrieval/local-search.js";
import { prepareMemorySelection } from "../utils/memory-retrieval.js";
import { type ChapterSummaryRow, type HookRecord } from "../models/runtime-state.js";

it("matches the original lexical index across updates and concurrent independent scopes", async () => {
  const root = await mkdtemp(join(tmpdir(), "story-worker-"));
  const path = join(root,"memory.db");
  const document = (scope: string, id: string, body: string): SearchDocument => ({id,scope,kind:"chapter-summary",source:id,title:id,body});
  const a = {path,scope:"one",query:"compass",documents:[document("one","a","amber compass"),document("one","b","amber map")]};
  const b = {path,scope:"two",query:"compass",documents:[document("two","c","silver compass")]};
  try {
    const [actualA, actualB] = await Promise.all([searchStoryRanks(a),searchStoryRanks(b)]);
    const index = new LocalSearchIndex(path);
    try {
      expect(actualA).toEqual(index.searchRanks(a.query,{scope:a.scope,limit:200}));
      expect(actualB).toEqual(index.searchRanks(b.query,{scope:b.scope,limit:200}));
    } finally { index.close(); }
    const changed = await searchStoryRanks({...a,documents:[document("one","a","amber map")]});
    expect(changed).toEqual([]);
    expect(await searchStoryRanks(b)).toEqual(actualB);
    await expect(searchStoryRanks({...a,path:root})).rejects.toThrow();
    expect(await searchStoryRanks(b)).toEqual(actualB);
    await expect(searchStoryRanks({...a,documents:[document("one","huge","x".repeat(17*1024*1024))]})).rejects.toMatchObject({code:"STORY_SEARCH_BACKPRESSURE"});
    const external=new LocalSearchIndex(path);
    try { external.replaceScope("two",[document("two","other","wrong")]); } finally { external.close(); }
    expect(await searchStoryRanks(b)).toEqual(actualB);
  } finally { await closeStorySearchWorker(); await rm(root,{recursive:true,force:true}); }
});

it("releases Windows file handles during reset and rebuilds the corpus",async()=>{
  const root=await mkdtemp(join(tmpdir(),"story-reset-"));
  const path=join(root,"memory.db");
  const req={path,scope:"book",query:"compass",documents:[{id:"one",scope:"book",kind:"fact",source:"one",title:"Compass",body:"amber compass",metadata:{}}]};
  try{
    expect(await searchStoryRanks(req)).toHaveLength(1);
    await withStorySearchIndexReleased(path,async()=>{
      await expect(searchStoryRanks(req)).rejects.toMatchObject({code:"STORY_SEARCH_RESET"});
      await rm(path,{force:true});
    });
    expect(await searchStoryRanks(req)).toHaveLength(1);
  }finally{await closeStorySearchWorker();await rm(root,{recursive:true,force:true});}
});

it("reopens an idle retired worker against the exact persisted revision",async()=>{
  const root=await mkdtemp(join(tmpdir(),"story-idle-"));
  const req={path:join(root,"memory.db"),scope:"book",query:"compass",documents:[{id:"one",scope:"book",kind:"fact",source:"one",title:"Compass",body:"amber compass"}]};
  try{
    const before=await searchStoryRanks(req);
    await new Promise(resolve=>setTimeout(resolve,5300));
    const after=await searchStoryRanks(req);
    expect(after).toEqual(before);
  }finally{await closeStorySearchWorker();await rm(root,{recursive:true,force:true});}
},12000);

describe('memory-rank-fusion',()=>{
it("fuses lexical ranks with explicit prerequisite evidence without losing candidates", async () => {
  const bookDir = await mkdtemp(join(tmpdir(), "story-rrf-"));
  const summary = (chapter: number): ChapterSummaryRow => ({ chapter, title: "Chapter "+chapter, characters: "", events: "Unrelated passage", stateChanges: "", hookActivity: "", mood: "", chapterType: "" });
  const hook = (hookId: string, startChapter: number, expectedPayoff: string, dependsOn: string[] = [], status: HookRecord["status"] = "open"): HookRecord =>
    ({ hookId, startChapter, lastAdvancedChapter: startChapter, type: "mystery", status, expectedPayoff, notes: "", dependsOn });
  try {
    const pick = await prepareMemorySelection({ bookDir, chapterNumber: 5, goal: "amber compass", state: {
      hooks: {hooks: [hook("current", 3, "amber compass", ["prior"]), hook("prior", 1, "distant clue", [], "resolved"), hook("other", 2, "different mystery")]},
      chapterSummaries: {rows: [summary(1), summary(2), summary(3), summary(4)]},
    }});
    const result = await pick(async ({candidates}) => candidates.filter(c => c.id === "summary:1" || c.id === "hook:current").map(c => c.id));
    expect(result.retrievalTrace.engine).toBe("sqlite-fts5-rrf");
    const scores = new Map(result.retrievalTrace.candidates.map(c => [c.id,c.score]));
    expect(scores.get("summary:1")).toBeGreaterThan(scores.get("summary:2")!);
    expect(scores.get("hook:current")).toBeGreaterThan(scores.get("summary:1")!);
    expect(result.retrievalTrace.candidates).toHaveLength(6);
    expect(result.summaries.map(s=>s.chapter)).toEqual([1,4]);
    expect(result.hooks.map(h=>h.hookId)).toEqual(["current"]);
  } finally { await closeStorySearchWorker(); await rm(bookDir,{recursive:true,force:true}); }
});
});
