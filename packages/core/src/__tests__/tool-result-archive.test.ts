import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { ToolResultArchive } from "../agent/tool-result-archive.js";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";

describe("session tool result archive", () => {
  it("offloads exact large observations and details with UTF-8 pages and session isolation", async () => {
    const root=await mkdtemp(join(tmpdir(),"inkos-archived-read-"));
    try{
      const archive=new ToolResultArchive(root,"session-a");
      const text="Start! "+"文档📚与原文\uFEFF".repeat(4000);
      const original:AgentToolResult<unknown>={content:[{type:"text",text}],details:{
        kind:"artifact_read",artifactId:"artifact-1",revisionId:"revision-1",
        displayText:text,hostExecution:{risk:"read",status:"success",artifacts:[]},
      }};
      const projected=await archive.project(original);
      const details=projected.details as {archivedResult:{id:string;contentHash:string;bytes:number;nextOffset:number};artifactId:string;revisionId:string;hostExecution:unknown};
      const ref=details.archivedResult;
      expect(details.artifactId).toBe("artifact-1");
      expect(details.revisionId).toBe("revision-1");
      expect(details.hostExecution).toEqual({risk:"read",status:"success",artifacts:[]});
      expect(ref.contentHash).toBe(createHash("sha256").update(JSON.stringify(original.content)).digest("hex"));
      expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(original).length/3);
      const {adaptRestoredAgentMessagesForModel}=await import("../interaction/session-transcript-restore.js");
      const observation={role:"toolResult",toolCallId:"historical-read",toolName:"workspace__read",isError:false,timestamp:1,...projected} as any;
      const historical=adaptRestoredAgentMessagesForModel([observation],{},true);
      const full=adaptRestoredAgentMessagesForModel([observation],{});
      expect(JSON.stringify(historical)).toContain(ref.id);
      expect(JSON.stringify(historical)).toContain(ref.contentHash);
      expect(JSON.stringify(historical)).toContain("from offset 0");
      expect(JSON.stringify(historical).length).toBeLessThan(JSON.stringify(full).length/2);
      expect(JSON.stringify(historical)).not.toContain("nextOffset");
      let recovered="",offset:number|null=0;
      do{
        const page=await archive.read(ref.id,offset);
        recovered+=page.text;
        offset=page.nextOffset;
        expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(8192);
      }while(offset!==null);
      expect(recovered).toBe(text);
      const scope=createHash("sha256").update("session-a").digest("hex");
      const directory=join(root,".inkos","tool-results",scope);
      expect(JSON.parse(await readFile(join(directory,ref.id+".json"),"utf8"))).toEqual(original);
      expect(await archive.restoreResult(ref.id)).toEqual(original);
      expect(await archive.project(original)).toEqual(projected);
      const receiptArchive=new ToolResultArchive(root,"host-receipt");
      expect(await receiptArchive.project(original,false,true)).toEqual(projected);
      expect(await receiptArchive.restoreResult(ref.id)).toEqual(original);
      const receiptDir=join(root,".inkos","tool-results",createHash("sha256").update("host-receipt").digest("hex"));
      expect(await readFile(join(receiptDir,ref.id+".json"))).toEqual(Buffer.from(JSON.stringify(original)));
      await expect(archive.read(ref.id,1)).rejects.toThrow("verified page boundary");
      const pagePath=join(directory,ref.id+".txt");
      const textBytes=await readFile(pagePath);
      const changed=Buffer.from(textBytes);changed[1]=changed[1]!^1;
      await writeFile(pagePath,changed);
      await expect(archive.read(ref.id,0)).rejects.toThrow("page integrity mismatch");
      expect(await archive.project(original)).toEqual(projected);
      expect(await readFile(pagePath)).toEqual(textBytes);
      const manifestPath=join(directory,ref.id+".manifest");
      const manifest=await readFile(manifestPath);
      const changedManifest=Buffer.from(manifest);changedManifest[0]=changedManifest[0]!^1;
      await writeFile(manifestPath,changedManifest);
      await expect(archive.read(ref.id,0)).rejects.toThrow("manifest integrity mismatch");
      await rm(manifestPath);
      await expect(archive.read(ref.id,0)).rejects.toThrow("result integrity mismatch");
      await writeFile(manifestPath,manifest);
      const legacy=JSON.stringify(original),legacyId=createHash("sha256").update(legacy).digest("hex");
      await writeFile(join(directory,legacyId+".json"),legacy);
      await writeFile(join(directory,legacyId+".txt"),"corrupted sidecar");
      expect((await archive.read(legacyId,0)).text).toBe((await archive.read(ref.id,0)).text);
      expect(await archive.restoreResult(legacyId)).toEqual(original);
      await expect(new ToolResultArchive(root,"session-b").read(ref.id,0)).rejects.toMatchObject({code:"ENOENT"});
      await expect(archive.read("../outside",0)).rejects.toThrow("Invalid archived");
      const small:AgentToolResult<unknown>={content:[{type:"text",text:"small"}],details:{}};
      expect(await archive.project(small)).toBe(small);
      const page=await archive.tool().execute("read",{id:ref.id,offset:0});
      expect(JSON.parse((page.content[0] as {text:string}).text)).toEqual(await archive.read(ref.id,0));
      const {deleteBookSession}=await import("../interaction/book-session-store.js");
      await deleteBookSession(root,"session-a");
      await expect(archive.read(ref.id,0)).rejects.toMatchObject({code:"ENOENT"});
    }finally{await rm(root,{recursive:true,force:true});}
  });
});

it("keeps the host receipt byte boundary exact for escaped delimiters and Unicode",async()=>{
  const {archiveExcerpt}=await import("../agent/archived-observation.js");
  const text=('\\",],"details":\u4e2d\ud83d\ude00\ud800\uFEFF\n').repeat(4000);
  expect(archiveExcerpt(text)).toBe(Array.from(text).slice(0,512).join(""));
  const root=await mkdtemp(join(tmpdir(),"zhiyuan-receipt-bytes-"));
  try{
    const generic=new ToolResultArchive(root,"generic");
    const owned=new ToolResultArchive(root,"owned");
    const original:AgentToolResult<unknown>={content:[{type:"text",text}],details:undefined};
    const expected=await generic.project(original);
    const actual=await owned.project(original,false,true);
    expect(actual).toEqual(expected);
    expect(await owned.project(original,false,true)).toEqual(actual);
    const id=(actual.details as {archivedResult:{id:string}}).archivedResult.id;
    expect(await owned.restoreResult(id)).toEqual(JSON.parse(JSON.stringify(original)));
    const directory=join(root,".inkos","tool-results",createHash("sha256").update("owned").digest("hex"));
    await writeFile(join(directory,id+".txt"),"damaged");
    expect(await owned.project(original,false,true)).toEqual(actual);
    expect(await readFile(join(directory,id+".txt"))).toEqual(Buffer.from(text,"utf8"));
  }finally{await rm(root,{recursive:true,force:true});}
});
