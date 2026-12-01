import { describe, expect, it } from "vitest";
import { LocalSearchIndex, splitMarkdownForSearch, tokenizeSearchText, type SearchDocument } from "../retrieval/local-search.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("LocalSearchIndex", () => {
  it("retrieves Chinese and English evidence with FTS5 BM25", () => {
    const index = new LocalSearchIndex(":memory:");
    try {
      index.replaceScope("story", [
        {
          id: "mentor-debt",
          scope: "story",
          kind: "hook",
          source: "pending_hooks.md#mentor-debt",
          title: "师债回响 Mentor Debt",
          body: "林月必须核对誓令碎片，继续追查失踪导师留下的债务。",
        },
        {
          id: "guild-route",
          scope: "story",
          kind: "hook",
          source: "pending_hooks.md#guild-route",
          title: "商会路线 Guild Route",
          body: "商会提出一条安全但偏离主线的运输路线。",
        },
      ]);

      expect(index.search("导师 誓令 师债", { scope: "story" })[0]?.id).toBe("mentor-debt");
      expect(index.search("mentor debt oath", { scope: "story" })[0]?.id).toBe("mentor-debt");
    } finally {
      index.close();
    }
  });

  it("replaces stale projection rows instead of retaining old evidence", () => {
    const index = new LocalSearchIndex(":memory:");
    try {
      index.replaceScope("materials", [{
        id: "old",
        scope: "materials",
        kind: "reference",
        source: "old.md",
        title: "旧账",
        body: "0607 赔偿款",
      }]);
      index.replaceScope("materials", [{
        id: "new",
        scope: "materials",
        kind: "reference",
        source: "new.md",
        title: "新账",
        body: "0812 签收单",
      }]);

      expect(index.search("赔偿款", { scope: "materials" })).toEqual([]);
      expect(index.search("签收单", { scope: "materials" })[0]?.id).toBe("new");
    } finally {
      index.close();
    }
  });

  it("keeps identical document ids isolated across scopes", () => {
    const index = new LocalSearchIndex(":memory:");
    try {
      index.replaceScope("story", [{
        id: "shared",
        scope: "story",
        kind: "hook",
        source: "pending_hooks.md#shared",
        title: "失踪导师",
        body: "导师留下誓令碎片。",
      }]);
      index.replaceScope("materials", [{
        id: "shared",
        scope: "materials",
        kind: "reference",
        source: "sample.md#shared",
        title: "赔偿账页",
        body: "账页记录三笔赔偿款。",
      }]);

      expect(index.search("导师", { scope: "story" })[0]?.source).toBe("pending_hooks.md#shared");
      expect(index.search("赔偿", { scope: "materials" })[0]?.source).toBe("sample.md#shared");
    } finally {
      index.close();
    }
  });

  it("segments Markdown without truncating the selected paragraphs", () => {
    const markdown = "# 证据\n\n赔偿款被拆成三笔。\n\n## 人物\n\n司机拒绝签字。";
    const segments = splitMarkdownForSearch(markdown);

    expect(segments.map((segment) => segment.body)).toEqual([
      "赔偿款被拆成三笔。",
      "司机拒绝签字。",
    ]);
    expect(markdown.slice(segments[1]!.charStart, segments[1]!.charEnd)).toBe("司机拒绝签字。");
    expect(tokenizeSearchText("师债 mentor-debt")).toEqual(expect.arrayContaining(["师债", "mentor-debt"]));
  });

  it("preserves compound tokens on long unbroken prose", () => {
    const prose = "冷库账页签收单".repeat(2000);
    expect(tokenizeSearchText(prose + " mentor-debt").at(-1)).toBe("mentor-debt");
    const compounds = tokenizeSearchText("abc-def ghi_jkl abc--def ＡＢ－ＣＤ 汉字_编号");
    expect(compounds).toEqual(expect.arrayContaining(["abc-def", "ghi_jkl", "ab-cd", "汉字_编号"]));
    expect(compounds).not.toContain("abc--def");
  });

  it("skips unchanged scope builds and invalidates revisions when rows change", () => {
    const index = new LocalSearchIndex(":memory:");
    let builds = 0;
    const document = { id: "a", scope: "story", kind: "hook", source: "a.md", title: "导师", body: "誓令碎片" };
    const build = () => { builds++; return [document]; };
    try {
      index.refreshScope("story", "rev1", build);
      index.refreshScope("story", "rev1", build);
      expect(builds).toBe(1);
      expect(index.search("导师", { scope: "story" })[0]?.id).toBe("a");
      index.replaceScope("story", []);
      index.refreshScope("story", "rev1", build);
      expect(builds).toBe(2);
      index.refreshScope("story", undefined, build);
      index.refreshScope("story", "rev1", build);
      expect(builds).toBe(4);
    } finally {
      index.close();
    }
  });

});

describe('story-memory-index',()=>{
it("reconciles changed and deleted story documents across connections and preserves ranking", async () => {
  const root = await mkdtemp(join(tmpdir(), "story-index-"));
  const path = join(root, "memory.db");
  const scope = "story-memory";
  const a: SearchDocument = {id:"a",scope,kind:"chapter-summary",source:"a.md",title:"旧账册",body:"林月找到了失踪导师的信",metadata:{chapter:1}};
  const b: SearchDocument = {...a,id:"b",source:"b.md",title:"导师",body:"导师留下誓令",metadata:{chapter:2}};
  const options = {scope,limit:200};
  const query = "导师 林月";
  try {
    let index = new LocalSearchIndex(path);
    try {
      index.refreshDocumentScope(scope,[a,b]);
      expect(index.searchRanks(query,options)).toEqual(index.search(query,options).map(({id,score})=>({id,score})));
    } finally { index.close(); }
    index = new LocalSearchIndex(path);
    try {
      const changed = {...a,body:"林月发现蓝色戒指"};
      index.refreshDocumentScope(scope,[changed]);
      expect(index.search("誓令",options)).toEqual([]);
      expect(index.search("戒指",options)[0]?.body).toBe(changed.body);
      index.replaceScope(scope,[b]);
      index.refreshDocumentScope(scope,[changed]);
      expect(index.search("誓令",options)).toEqual([]);
      expect(index.search("戒指",options)[0]?.id).toBe("a");
      index.refreshDocumentScope(scope,[]);
      expect(index.search("戒指",options)).toEqual([]);
    } finally { index.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
});
});
