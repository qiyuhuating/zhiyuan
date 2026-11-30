import { describe, it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTextTokens } from "../llm/provider.js";
import { collectProseMemory, proseTail, recallPassage } from "../utils/prose-memory.js";
import { type ContextSource } from "../models/input-governance.js";
import { literalManuscriptQuote } from "../utils/manuscript-quote.js";
import { groundedLiteraryMemory } from "../utils/literary-memory.js";

describe("original prose memory",()=>{
  it("preserves a substantial Unicode-safe tail rather than a tiny last chunk",()=>{
    const body=("林月看着窗外。🐉".repeat(110)+"\n\n").repeat(5)+"最后一句。";
    const tail=proseTail(body,400);
    expect(body.endsWith(tail)).toBe(true);
    expect(tail).toContain("最后一句。");
    expect(estimateTextTokens(tail)).toBeGreaterThan(250);
    expect(estimateTextTokens(tail)).toBeLessThanOrEqual(400);
    expect(tail.charCodeAt(0)).not.toBe(0xdc09);
  });
  it("recovers an exact earlier dialogue passage from causal evidence instead of a summary",()=>{
    const anchor="‘别叫我老师，叫我老周。’";
    const prose=("雨落在窗边。".repeat(120)+"\n\n").repeat(2)+anchor+"\n\n"+("他把围巾放在椅背上。".repeat(150)+"\n\n").repeat(3);
    const recalled=recallPassage(prose,"林月想起老周", [anchor],350);
    expect(recalled).toContain(anchor);
    expect(prose.includes(recalled)).toBe(true);
    expect(estimateTextTokens(recalled)).toBeLessThanOrEqual(350);
  });
  it("retains the context around a distinctive exchange rather than only the quoted line",()=>{
    const before="林月把茶杯推给老周，说自己要走了。";
    const anchor="‘别叫我老师，叫我老周。’";
    const after="她没应声，把车票从口袋里拿出来。";
    const body="雨落窗边。".repeat(160)+"\n\n"+before+"\n\n"+anchor+"\n\n"+after+"\n\n"+"门外的人声远了。".repeat(160);
    const passage=recallPassage(body,"老周", [anchor],240);
    expect(passage).toContain(before);
    expect(passage).toContain(anchor);
    expect(passage).toContain(after);
    expect(body).toContain(passage);
    expect(estimateTextTokens(passage)).toBeLessThanOrEqual(240);
  });
  it("finds distant human context from the preceding scene even for an open continuation",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"zhiyuan-scene-recall-"));
    try{
      await mkdir(join(dir,"chapters"));
      const first="Nell set her mother's ivory comb on the windowsill. It smelled of lavender.";
      const bodies=[first,"An accountant counted a stack of ledgers.","The captain dismissed the crew.","A stranger bought a loaf.","The railway clock stopped.","Nell picked up the ivory comb and remembered lavender."];
      await Promise.all(bodies.map((body,i)=>writeFile(join(dir,"chapters",String(i+1).padStart(4,"0")+"_scene.md"),"# Chapter "+(i+1)+"\n\n"+body)));
      const entries=bodies.slice(0,-1).map((excerpt,i)=>({source:"story/chapter_summaries.md#"+(i+1),excerpt,reason:"Historical summary",protection:"compressible" as const}));
      const result=await collectProseMemory({bookDir:dir,chapterNumber:7,query:"Continue the story.",entries,budgetTokens:2000});
      expect(result.find(e=>e.source==="runtime/prose_memory#1")?.excerpt).toBe(first);
      expect(result[0]?.source).toBe("runtime/previous_chapter#6");
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  it("prioritizes a requested viewpoint over repeated vocabulary in the preceding scene",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"zhiyuan-viewpoint-recall-"));
    try{
      await mkdir(join(dir,"chapters"));
      const bodies=[
        "Celia thought the violet ink tasted of salt. She never mentioned the violin.",
        "Arthur inspected the harbor and counted the ropes and boats.",
        "Arthur went to the harbor and watched the ropes and boats.",
        "Arthur described the harbor and its ropes and boats.",
        "Arthur returned to the harbor to count ropes and boats.",
      ];
      await Promise.all(bodies.map((body,i)=>writeFile(join(dir,"chapters",String(i+1).padStart(4,"0")+"_scene.md"),"# Chapter "+(i+1)+"\n\n"+body)));
      const entries=bodies.slice(0,-1).map((excerpt,i)=>({source:"story/chapter_summaries.md#"+(i+1),excerpt,reason:"Historical summary",protection:"compressible" as const}));
      const result=await collectProseMemory({bookDir:dir,chapterNumber:6,query:"harbor ropes boats",authorRequest:"Celia violet ink salt violin",entries,budgetTokens:2000});
      expect(result[0]?.source).toBe("runtime/previous_chapter#5");
      expect(result[1]?.source).toBe("runtime/prose_memory#1");
      expect(result[1]?.excerpt).toBe(bodies[0]);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  it("keeps separate early prose and immediate transition within the same chapter without duplicating text",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"zhiyuan-narrative-texture-"));
    try{
      await mkdir(join(dir,"chapters"));
      const opening="Celia heard the violet violin in the station. It smelled of varnish.";
      const final="Arthur stood on the breakwater. The sea was calm.";
      const body=opening+"\n\n"+("船头的浪在他的眼前不断涌来。\n\n".repeat(220))+final;
      await writeFile(join(dir,"chapters","0001_scene.md"),"# Chapter 1\n\n"+body);
      const entries=[{source:"runtime/literary_memory#1-0",excerpt:JSON.stringify({note:"Celia notices a violet violin",quote:opening}),reason:"Literary recollection",protection:"compressible" as const}];
      const result=await collectProseMemory({bookDir:dir,chapterNumber:2,query:"Continue the story",authorRequest:"Celia violet violin varnish",entries,budgetTokens:2000});
      const end=result.find(e=>e.source==="runtime/previous_chapter#1")?.excerpt??"";
      const earlier=result.find(e=>e.source==="runtime/prose_memory#1")?.excerpt??"";
      expect(end).toContain(final);
      expect(earlier).toContain(opening);
      expect(body.endsWith(end)).toBe(true);
      expect(body.slice(0,body.lastIndexOf(end))).toContain(earlier);
      expect(result.some(e=>e.source==="runtime/literary_memory#1-0")).toBe(true);
      expect(result.reduce((n,e)=>n+estimateTextTokens(e.excerpt??"")+64,0)).toBeLessThanOrEqual(2000);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  it("uses only selected past chapters, leaves future and irrelevant prose out, and bounds context",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"zhiyuan-original-prose-"));
    try{
      await mkdir(join(dir,"chapters"));
      const first="老周把茶杯转了半圈。‘别叫我老师，叫我老周。’";
      const previous="林月收起伞。\n\n她没有回头。";
      const docs=[first,"UNSELECTED",previous,"FUTURE"];
      await Promise.all(docs.map((body,i)=>writeFile(join(dir,"chapters",String(i+1).padStart(4,"0")+"_scene.md"),"# Chapter "+(i+1)+": Scene\n\n"+body)));
      const entry=(source:string,excerpt:string):ContextSource=>({source,excerpt,reason:"fixture",protection:"protected"});
      const entries=[entry("runtime/current_state#event-voice",JSON.stringify({sourceChapter:1,evidence:"别叫我老师"})),entry("story/chapter_summaries.md#4","future")];
      const result=await collectProseMemory({bookDir:dir,chapterNumber:4,query:"老周",entries,budgetTokens:1000});
      expect(result.map(e=>e.source)).toEqual(["runtime/previous_chapter#3","runtime/prose_memory#1"]);
      expect(result.map(e=>e.excerpt)).toEqual([previous,first]);
      const notes=[
        entry("runtime/literary_memory#1-0",JSON.stringify({note:"老周希望林月把他当朋友",quote:"别叫我老师"})),
        entry("runtime/literary_memory#1-1",JSON.stringify({note:"STALE",quote:"已经被删除的句子"})),
        entry("runtime/literary_memory#4-0",JSON.stringify({note:"FUTURE",quote:"FUTURE"})),
      ];
      const recalled=await collectProseMemory({bookDir:dir,chapterNumber:4,query:"老周",entries:notes,budgetTokens:1200});
      expect(recalled.map(e=>e.source)).toEqual(["runtime/previous_chapter#3","runtime/prose_memory#1","runtime/literary_memory#1-0"]);
      expect(recalled.reduce((n,e)=>n+estimateTextTokens(e.excerpt??"")+64,0)).toBeLessThanOrEqual(1200);
      expect(result.reduce((n,e)=>n+estimateTextTokens(e.excerpt??"")+64,0)).toBeLessThanOrEqual(1000);
      expect(await collectProseMemory({bookDir:dir,chapterNumber:4,query:"老周",entries,budgetTokens:64})).toEqual([]);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
});

describe('manuscript-quote',()=>{
describe("literal manuscript quotations",()=>{
  const body="她说：‘我不去了。’\n\n门外下着雨。";
  it("keeps literal speech punctuation and unwraps only presentation quotation marks",()=>{
    expect(literalManuscriptQuote(body,"‘我不去了。’")).toBe("‘我不去了。’");
    expect(literalManuscriptQuote(body,"“门外下着雨。”")).toBe("门外下着雨。");
    expect(literalManuscriptQuote(body,"“‘我不去了。’”")).toBe("‘我不去了。’");
    expect(literalManuscriptQuote(body,"“门外正在下雨。”")).toBeUndefined();
    expect(literalManuscriptQuote(body,"“门外下着雨！”")).toBeUndefined();
    expect(literalManuscriptQuote(body,"“”")).toBeUndefined();
  });
  it("stores only literal excerpts and deduplicates wrapped and unwrapped memories",()=>{
    expect(groundedLiteraryMemory([
      {note:"Weather",quote:"“门外下着雨。”"},
      {note:"Duplicate",quote:"门外下着雨。"},
      {note:"False",quote:"窗外下着雨。"},
    ],body)).toEqual([{note:"Weather",quote:"门外下着雨。"}]);
  });
});
});
