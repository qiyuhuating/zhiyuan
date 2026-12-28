import { hash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { actionResultFacts } from "../harness/action-observation.js";
import { archiveExcerpt } from "./archived-observation.js";
import { z } from "zod";

const ARCHIVE_THRESHOLD = 32 * 1024;
const WINDOW_THRESHOLD = 4 * 1024;
const PAGE_BYTES = 8 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.object({
  version:z.literal(1), resultHash:hex, contentHash:hex, bytes:z.number().int().safe().positive(),
  pages:z.array(z.object({offset:z.number().int().safe().nonnegative(),length:z.number().int().min(1).max(PAGE_BYTES),hash:hex})).min(1),
}).strict();
type Manifest=z.infer<typeof manifestSchema>;
type Reference={id:string;bytes:number;contentHash:string};

function sha256(data: string | Buffer): string {
  return hash("sha256",data);
}

async function publish(path: string, data: string | Buffer): Promise<void> {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, data, {encoding:"utf8",flag:"wx"});
    await rename(temporary, path);
  } catch(error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

const RECEIPT_PREFIX='{"content":';
const DETAILS_BOUNDARY='],"details":';

// The host creates {content:[{type:"text",text}],details}, in that order.
// JSON escapes quotes inside text; the first unescaped boundary therefore
// marks the exact content array. External receipts retain generic JSON semantics.
function receiptContentHash(json:string,result:AgentToolResult<unknown>):string{
  const boundary=json.indexOf(DETAILS_BOUNDARY,RECEIPT_PREFIX.length);
  const end=boundary===-1?json.length-1:boundary+1;
  return json.startsWith(RECEIPT_PREFIX)&&json.charCodeAt(end-1)===0x5d
    ?sha256(json.slice(RECEIPT_PREFIX.length,end))
    :sha256(JSON.stringify(result.content));
}

function buildManifest(bytes:Buffer, resultHash:string, contentHash:string):Manifest {
  const pages:Manifest["pages"]=[];
  for(let offset=0;offset<bytes.length;){
    let end=Math.min(offset+PAGE_BYTES,bytes.length);
    while(end<bytes.length&&(bytes[end]!&0xc0)===0x80)end--;
    pages.push({offset,length:end-offset,hash:sha256(bytes.subarray(offset,end))});
    offset=end;
  }
  return {version:1,resultHash,contentHash,bytes:bytes.length,pages};
}

function boundedFacts(details:unknown) {
  return Object.fromEntries(Object.entries(actionResultFacts(details)).filter(([,value])=>
    typeof value==="string"?value.length<=1024:JSON.stringify(value).length<=4096));
}

export class ToolResultArchive {
  private readonly directory: string;
  // Cache only file identities, never archived text, manifests or results.
  private readonly published = new Map<string,{id:string;identity:string;contentHash:string;textHash:string;ownedReceipt:boolean}>();

  constructor(projectRoot: string, sessionId: string) {
    this.directory = join(projectRoot, ".inkos", "tool-results", sha256(sessionId));
  }

  async remove(): Promise<void> {
    this.published.clear();
    await rm(this.directory, { recursive: true, force: true });
  }

  /** Stage exact evidence before exposing a reference. Medium-sized reads
   * keep their original first-use content; older window messages can then
   * retire it without a semantic summary or another source read. */
  async project(result: AgentToolResult<unknown>, window=false, ownedReceipt=false): Promise<AgentToolResult<unknown>> {
    if (result.content.length !== 1 || result.content[0]?.type !== "text") return result;
    const text = result.content[0].text;
    const bytes = Buffer.byteLength(text);
    if (bytes <= (window?WINDOW_THRESHOLD:ARCHIVE_THRESHOLD)) return result;
    const details = result.details as Record<string, unknown> | undefined;
    const full=JSON.stringify(result);
    const resultHash=sha256(full);

    // A matching result and content digest identifies the same canonical page index.
    // Check all three file identities before reusing it; never cache source bodies.
    const previous=this.published.get(resultHash);
    // A host receipt's exact complete JSON covers its text and content.
    // External receipts may use custom JSON hooks; retain independent checks.
    const contentHash=ownedReceipt
      ? (previous?.ownedReceipt?previous.contentHash:receiptContentHash(full,result))
      : sha256(JSON.stringify(result.content));
    const textHash=ownedReceipt?contentHash:sha256(text);
    let id:string;
    if(previous&&previous.ownedReceipt===ownedReceipt&&previous.contentHash===contentHash&&previous.textHash===textHash&&previous.identity===await this.fileIdentity(previous.id)){
      id=previous.id;
    }else{
      const textBytes=Buffer.from(text,"utf8");
      const manifest=buildManifest(textBytes,resultHash,contentHash);
      const encoded=JSON.stringify(manifest);
      // Oversized observations remain intact rather than publish an incomplete index.
      if(Buffer.byteLength(encoded)>MAX_MANIFEST_BYTES)return result;
      id=sha256(encoded);
      await mkdir(this.directory, { recursive: true });
      // The two data files are independent. Wait for both before publishing
      // the authenticated manifest, including on failure.
      const writes=await Promise.allSettled([publish(join(this.directory,id+".json"),full),publish(join(this.directory,id+".txt"),textBytes)]);
      for(const write of writes)if(write.status==="rejected")throw write.reason;
      // Publish the authenticated page index last. Its digest is the address.
      await publish(join(this.directory,id+".manifest"),encoded);
      const identity=await this.fileIdentity(id);
      if(identity)this.published.set(resultHash,{id,identity,contentHash,textHash,ownedReceipt});
      if(this.published.size>128)this.published.delete(this.published.keys().next().value!);
    }
    const reference:Reference={id,bytes,contentHash};
    const facts=boundedFacts(details);
    if(bytes<=ARCHIVE_THRESHOLD){
      return {...result,details:{...details,windowArchive:{...reference,facts,excerpt:archiveExcerpt(text)}}};
    }
    const preview = await this.read(id, 0);
    const archivedResult = {...reference,nextOffset:preview.nextOffset};
    return {
      content: [{ type: "text", text: JSON.stringify({
        status: "success", archivedResult, facts, preview: preview.text,
        note: "This is a partial preview. Use read_archived_tool_result with the id and nextOffset (UTF-8 byte offset) for the exact remaining result. The preview does not establish that the rest was inspected.",
      }) }],
      details: {
        ...facts, displayText: preview.text, archivedResult,
        recoveredToolCallIds: details?.recoveredToolCallIds,
        hostExecution: details?.hostExecution,
      },
    };
  }

  private async fileIdentity(id:string):Promise<string|undefined> {
    try {
      const files=await Promise.all([".json",".txt",".manifest"].map(suffix=>stat(join(this.directory,id+suffix),{bigint:true})));
      return files.map(file=>[file.dev,file.ino,file.size,file.mtimeNs,file.ctimeNs].join(":")).join(";");
    }catch(error){
      if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;
      throw error;
    }
  }

  private validateId(id:string) {
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error("Invalid archived tool result address.");
  }

  private async manifest(id:string):Promise<Manifest|undefined> {
    const file=await open(join(this.directory,id+".manifest"),"r").catch(error=>{
      if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;
      throw error;
    });
    if(!file)return undefined;
    try {
      const {size}=await file.stat();
      if(size>MAX_MANIFEST_BYTES||size<1)throw Error("Invalid archived page manifest size.");
      const buffer=Buffer.alloc(size);
      let read=0;
      while(read<size){
        const chunk=await file.read(buffer,read,size-read,read);
        if(!chunk.bytesRead)throw Error("Truncated archived page manifest.");
        read+=chunk.bytesRead;
      }
      if(sha256(buffer)!==id)throw Error("Archived page manifest integrity mismatch.");
      const manifest=manifestSchema.parse(JSON.parse(buffer.toString("utf8")));
      let end=0;
      for(const page of manifest.pages){
        if(page.offset!==end)throw Error("Invalid archived page boundary.");
        end+=page.length;
      }
      if(end!==manifest.bytes)throw Error("Invalid archived page size.");
      return manifest;
    }finally{await file.close();}
  }

  /** Explicit full-result recovery, not used on the normal paging path. */
  async restoreResult(id:string):Promise<AgentToolResult<unknown>> {
    this.validateId(id);
    const manifest=await this.manifest(id);
    const raw=await readFile(join(this.directory,id+".json"));
    if(sha256(raw)!==(manifest?.resultHash??id))throw Error("Archived result integrity mismatch.");
    const result=JSON.parse(raw.toString("utf8")) as AgentToolResult<unknown>;
    if(manifest&&sha256(JSON.stringify(result.content))!==manifest.contentHash)throw Error("Archived result content mismatch.");
    return result;
  }

  async read(id: string, offset: number): Promise<{ text: string; bytes: number; nextOffset: number | null }> {
    this.validateId(id);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid archived tool result address.");
    const manifest=await this.manifest(id);
    if(!manifest){
      // Legacy addresses hash the original result, not a page manifest.
      // Never trust an unauthenticated text sidecar or downgrade a new ID.
      const result=await this.restoreResult(id);
      if(result.content.length!==1||result.content[0]?.type!=="text")throw Error("Invalid legacy archived result.");
      const raw=Buffer.from(result.content[0].text,"utf8");
      if(offset>raw.length)throw Error("Archived result offset is past the end.");
      let end=Math.min(offset+PAGE_BYTES,raw.length);
      while(end<raw.length&&end>offset&&(raw[end]!&0xc0)===0x80)end--;
      return {text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(raw.subarray(offset,end)),bytes:raw.length,nextOffset:end<raw.length?end:null};
    }
    if(offset===manifest.bytes)return {text:"",bytes:manifest.bytes,nextOffset:null};
    const page=manifest.pages.find(item=>item.offset===offset);
    if(!page)throw Error("Archived result offset is not a verified page boundary.");
    const file=await open(join(this.directory,id+".txt"),"r");
    try{
      const {size}=await file.stat();
      if(size!==manifest.bytes)throw Error("Archived result size mismatch.");
      const buffer=Buffer.alloc(page.length);
      let read=0;
      while(read<buffer.length){
        const chunk=await file.read(buffer,read,buffer.length-read,offset+read);
        if(!chunk.bytesRead)throw Error("Archived result changed during read.");
        read+=chunk.bytesRead;
      }
      if(sha256(buffer)!==page.hash)throw Error("Archived page integrity mismatch.");
      const end=offset+page.length;
      return {text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(buffer),bytes:manifest.bytes,nextOffset:end<manifest.bytes?end:null};
    }finally{await file.close();}
  }

  tool(): AgentTool<ReturnType<typeof archiveReadParameters>> {
    return {
      name: "read_archived_tool_result",
      label: "Read archived tool result",
      description: "Read a verified page of an exact earlier successful read result from this session. Use only the archive id and byte offsets returned by the host (start at zero, then nextOffset). This reads stored evidence, not a new source revision.",
      parameters: archiveReadParameters(),
      execute: async (_id, params, signal) => {
        signal?.throwIfAborted();
        const offset = params.offset ?? 0;
        const page = await this.read(params.id, offset);
        const content = [{ type: "text" as const, text: JSON.stringify(page) }];
        return { content, details: { archivedResultId: params.id, nextOffset: page.nextOffset,
          archivedPage: { id: params.id, offset, contentHash: sha256(JSON.stringify(content)) } } };
      },
    };
  }
}

function archiveReadParameters() {
  return Type.Object({
    id: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: "Verified UTF-8 page offset returned by host; omit to start at zero." })),
  });
}
