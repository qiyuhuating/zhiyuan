import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LocalSearchIndex, type SearchDocument } from "../retrieval/local-search.js";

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
