import { closeStorySearchWorker } from "../retrieval/story-search.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepareMemorySelection } from "../utils/memory-retrieval.js";
import type { ChapterSummaryRow, HookRecord } from "../models/runtime-state.js";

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
