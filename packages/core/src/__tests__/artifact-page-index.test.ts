import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readIndexedArtifactPage } from "../harness/artifact-page-index.js";
import { measureJsonStructure, measureSourceText, numberSourceLines, splitSourceLines } from "../utils/source-text.js";

describe("verified artifact page index", () => {
  it("matches full reads across sparse checkpoints, UTF-8 blocks and physical line endings", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-page-"));
    const path = join(root, "document");
    try {
      for (const source of [
        "", "\n", "final line", "a'b'c\r\n\n最后一行𠀀😀\n",
        " ".repeat(65534) + "𠀀a'b'c\n" + "汉字𠀀😀\r\n".repeat(400) + "end",
        " ".repeat(65535) + "a'b'c\n" + "x".repeat(65529) + "abc'def",
        JSON.stringify({segments: [{text:"汉字😀"}, {text:"end"}]}, null, 2),
      ]) {
        await writeFile(path, source);
        const checksum = "sha256:" + createHash("sha256").update(source).digest("hex");
        const lines = splitSourceLines(source);
        const json = source.startsWith("{");
        const read = (startLine: number, lineCount: number) => readIndexedArtifactPage({ path, checksum, json, startLine, lineCount, conflict: () => { throw new Error("conflict"); } });
        for (const start of [1, 2, 127, 128, 129, 256, 257, lines.length].filter(n => n >= 1 && n <= Math.max(1,lines.length))) {
          const page = await read(start, 3);
          expect(page.text).toBe(numberSourceLines(lines.slice(start-1,start+2).join(""), start));
          expect(page.measurements).toEqual(measureSourceText(source));
          expect(page.totalLines).toBe(lines.length);
          expect(page.endLine).toBe(Math.min(lines.length,start+2));
          expect(page.structure).toEqual(json ? measureJsonStructure(source) : undefined);
        }
        await expect(read(Math.max(1,lines.length)+1,1)).rejects.toMatchObject({code:"ARTIFACT_LINE_OUT_OF_RANGE"});
      }
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  it("rejects a same-size mutation after the verified index is cached", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-conflict-"));
    const path = join(root, "document");
    try {
      await writeFile(path, "a\nb");
      const read = () => readIndexedArtifactPage({
        path, checksum:"sha256:"+createHash("sha256").update("a\nb").digest("hex"), json:false, startLine:2,lineCount:1,
        conflict: () => { throw Object.assign(new Error("conflict"),{code:"ARTIFACT_REVISION_CONFLICT"}); },
      });
      expect((await read()).text).toBe("2\tb");
      await writeFile(path,"a\nc");
      await expect(read()).rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
    } finally { await rm(root,{recursive:true,force:true}); }
  });
});

it("checks stable indexed pages and detects changes outside a recent requested range", async () => {
  const root = await mkdtemp(join(tmpdir(), "artifact-stable-"));
  const path = join(root, "document");
  try {
    const lines = Array.from({length:1400},(_,i)=>"Line "+i+" 林月 "+ "x".repeat(150)+"\n");
    const source=lines.join("");
    const checksum="sha256:"+createHash("sha256").update(source).digest("hex");
    const read=(startLine:number,lineCount:number)=>readIndexedArtifactPage({
      path,checksum,json:false,startLine,lineCount,
      conflict:()=>{throw Object.assign(new Error("conflict"),{code:"ARTIFACT_REVISION_CONFLICT"});}
    });
    await writeFile(path,source);
    // Emulate a stable timestamp without introducing wall-clock waits into the test.
    const {vi}=await import("vitest");
    const now=Date.now();
    const clock=vi.spyOn(Date,"now").mockReturnValue(now+3000);
    try {
      expect((await read(500,100)).text).toBe(numberSourceLines(lines.slice(499,599).join(""),500));
      expect((await read(900,200)).text).toBe(numberSourceLines(lines.slice(899,1099).join(""),900));
      expect((await read(1,5)).text).toBe(numberSourceLines(lines.slice(0,5).join("")));
    }finally{clock.mockRestore();}
    await writeFile(path,source.slice(0,-2)+"y\n");
    await expect(read(1,5)).rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
    await expect(read(0,5)).rejects.toMatchObject({code:"ARTIFACT_LINE_OUT_OF_RANGE"});
  }finally{await rm(root,{recursive:true,force:true});}
});
