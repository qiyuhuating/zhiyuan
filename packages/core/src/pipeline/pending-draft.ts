import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {ContextPackageSchema,ChapterMemoSchema,ChapterIntentSchema} from "../models/input-governance.js";
import {LengthSpecSchema} from "../models/length-governance.js";
import {commitAtomicFileSet} from "../utils/atomic-file-set.js";
import {renderChapterDocument} from "../utils/chapter-document.js";
import type {RuntimeStateSnapshot} from "../state/state-reducer.js";

const usage=z.object({promptTokens:z.number(),completionTokens:z.number(),totalTokens:z.number()});
const schema=z.object({
  version:z.literal(1),chapterNumber:z.number().int().positive(),
  baselineHash:z.string().length(64),language:z.enum(["zh","en"]),
  title:z.string(),content:z.string().trim().min(1),
  externalContext:z.string().optional(),chapterIntent:z.string(),chapterMemo:ChapterMemoSchema,
  chapterIntentData:ChapterIntentSchema.optional(),contextPackage:ContextPackageSchema,
  lengthSpec:LengthSpecSchema,tokenUsage:usage,
});
export type PendingDraft=z.infer<typeof schema>;
export const draftBaselineHash=(snapshot:RuntimeStateSnapshot)=>createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
export function pendingDraftPaths(chapter:number){
  const name="chapter-"+String(chapter).padStart(4,"0");
  return {record:join("story","runtime",name+".pending-draft.json"),manuscript:join("drafts",name+".md")};
}
export async function readPendingDraft(bookDir:string,chapter:number):Promise<PendingDraft|undefined>{
  const paths=pendingDraftPaths(chapter);
  let raw:string;
  try{raw=await readFile(join(bookDir,paths.record),"utf8");}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
  const draft=schema.parse(JSON.parse(raw));
  if(draft.chapterNumber!==chapter||draft.contextPackage.chapter!==chapter||draft.chapterMemo.chapter!==chapter||
      (draft.chapterIntentData&&draft.chapterIntentData.chapter!==chapter))throw Error("Pending draft chapter identity mismatch.");
  const manuscript=await readFile(join(bookDir,paths.manuscript),"utf8");
  if(manuscript!==renderChapterDocument(chapter,draft.title,draft.content,draft.language))
    throw Object.assign(Error("Pending draft manuscript was changed outside its checkpoint. Preserve both files and resolve the conflict before resuming."),{code:"PENDING_DRAFT_CONFLICT",draftPath:paths.manuscript});
  return draft;
}
export async function savePendingDraft(bookDir:string,draft:PendingDraft):Promise<void>{
  const value=schema.parse(draft),paths=pendingDraftPaths(value.chapterNumber);
  await commitAtomicFileSet({rootDir:bookDir,writes:[
    {relativePath:paths.record,content:JSON.stringify(value,null,2)+"\n"},
    {relativePath:paths.manuscript,content:renderChapterDocument(value.chapterNumber,value.title,value.content,value.language)},
  ]});
}
