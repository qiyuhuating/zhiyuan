import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import type { StorySearchMessage } from "./story-search.js";

type NativeDocument = {id:string;kind:string;source:string;title:string;body:string;titleTokens:string;bodyTokens:string;metadataJson:string;contentHash:string};
type Rank = {id:string;score:number};
type NativeRequest = {
  path:string;scope:string;revision:string;baseRevision?:string;matchQuery:string;
  documents?:NativeDocument[];removed:string[];schema:string;upsert:string;knownResult?:string;reuseTerms?:boolean;reuseRaw?:boolean;adaptiveRaw?:boolean;
};
type NativeResult = {ranks?:Rank[];needsFull:boolean;resultId?:string};
type Addon = {
  searchNative(request:NativeRequest):Promise<NativeResult>;
  releaseNative(path?:string):Promise<void>;
  sqliteVersion():string;
  confirmNativeResult?(token:string):Promise<boolean>;
  readContextFiles?(requests:readonly {path:string;known?:string;optional:boolean}[]):Promise<{fingerprint?:string;text?:string}[]|null>;
  readMarkdownFile?(path:string):Promise<{revision:string;bytes:number;segments:import('./local-search.js').MarkdownSearchSegment[]}|null>;
  checkpointNative?(path:string):Promise<{frames:number;checkpointed:number;busy:boolean}>;
};

// Only the native engine can confirm a token is still valid. Never return
// cached ranks without checking the current database version in Rust.
let previousResult: { key:string; requestPath:string; scope:string; revision:string; query:string; id:string; ranks:Rank[] } | undefined;
let addon: Addon | undefined;
let kernelPromise: Promise<typeof import("./local-search.js")> | undefined;
let lastMatch: {query:string; match:string} | undefined;
let loadFailed=false;
const path=fileURLToPath(new URL("../../native/story-search-"+process.platform+"-"+process.arch+".node",import.meta.url));
const enabled=process.env.ZHIYUAN_NATIVE_SEARCH!=="0" && process.platform==="win32" && process.arch==="x64";
export const nativeSearchAvailable=enabled&&existsSync(path);
function loadAddon():Addon|undefined{
  if(!nativeSearchAvailable||loadFailed)return undefined;
  if(addon)return addon;
  try{addon=createRequire(import.meta.url)(path) as Addon;return addon;}
  catch(error){
    if(process.env.ZHIYUAN_NATIVE_SEARCH==="1")throw error;
    loadFailed=true;
    process.emitWarning("Native story search unavailable; using Worker: "+String(error));
    return undefined;
  }
}
export function supportsNativeSearch(documents:readonly {body:string;title:string}[],query:string,bytes:number):boolean{
  // Keep large, indivisible ICU operations and large N-API conversions off the
  // agent's event loop. Never truncate a corpus to make the fast path eligible.
  return bytes<=8*1024*1024 && query.length<=8192 && documents.every(d=>d.body.length<=8192&&d.title.length<=8192) && Boolean(loadAddon());
}
// Experimental scheduler: no timer or polling, at most one outstanding
// maintenance task. Release/reset drains it before closing the database.
type Pressure = { count:number; threshold:number; last:number };
const writePressure=new Map<string,Pressure>();
let checkpointTask:Promise<void>|undefined;
function scheduleCheckpoint(engine:Addon,path:string,changed:number):void {
  if(process.env.ZHIYUAN_BACKGROUND_CHECKPOINT!=="1"||!engine.checkpointNative||path===":memory:"||changed===0)return;
  const now=performance.now();
  let pressure=writePressure.get(path);
  if(!pressure){
    if(writePressure.size>=2)writePressure.delete(writePressure.keys().next().value!);
    pressure={count:0,threshold:128,last:now};
    writePressure.set(path,pressure);
  }
  pressure.count+=Math.min(changed,512);
  if(checkpointTask||pressure.count<pressure.threshold||now-pressure.last<50)return;
  pressure.count=0;
  pressure.last=now;
  const state=pressure;
  checkpointTask=engine.checkpointNative(path).then(report=>{
    state.threshold=report.busy||report.frames<0||report.checkpointed<report.frames
      ?Math.min(512,state.threshold*2):Math.max(128,state.threshold/2);
  },error=>{
    state.threshold=512;
    process.emitWarning("Native retrieval checkpoint failed: "+String(error));
  }).finally(()=>{checkpointTask=undefined;});
}

/** The queue owns the request while this exact-version check is outstanding. */
export function confirmRetainedNativeRanks(path:string,scope:string,revision:string,query:string,complete:(ranks:Rank[]|undefined)=>void,fail:(error:unknown)=>void):boolean{
  const retained=previousResult;
  if(!retained||retained.requestPath!==path||retained.scope!==scope||retained.revision!==revision||retained.query!==query||!addon?.confirmNativeResult)return false;
  void addon.confirmNativeResult(retained.id).then(valid=>{
    if(valid){complete(retained.ranks);return;}
    if(previousResult===retained)previousResult=undefined;
    complete(undefined);
  },fail);
  return true;
}
export async function runNativeSearch(request:StorySearchMessage):Promise<NativeResult>{
  const engine=loadAddon();
  if(!engine)throw new Error("Native story search is unavailable");
  const {path,scope,revision,baseRevision,query,documents,removed}=request;
  const requestView=request.readOnlyRanks===true;
  const resolvedPath=path===":memory:"?path:resolve(path);
  const {buildMatchQuery,normalizeDocument,tokenizeSearchTextForIndex,RETRIEVAL_SCHEMA,RETRIEVAL_UPSERT}=await (kernelPromise??=import("./local-search.js"));
  const matchQuery=lastMatch?.query===query?lastMatch.match:buildMatchQuery(query);
  lastMatch=query.length<=8192?{query,match:matchQuery}:undefined;
  const nativeRequest:NativeRequest={path:resolvedPath,scope,revision,baseRevision,matchQuery,removed:[...(removed??[])],schema:RETRIEVAL_SCHEMA,upsert:RETRIEVAL_UPSERT,reuseTerms:process.env.ZHIYUAN_BM25_TERM_CACHE==="1",reuseRaw:process.env.ZHIYUAN_BM25_RAW_CACHE==="1",adaptiveRaw:process.env.ZHIYUAN_BM25_RAW_CACHE==="adaptive"};
  const key=JSON.stringify([nativeRequest.path,scope,revision,nativeRequest.matchQuery]);
  const previous=previousResult?.key===key?previousResult:undefined;
  if(previous)nativeRequest.knownResult=previous.id;
  const invoke=async (request:NativeRequest):Promise<NativeResult>=>{
    const result=await engine.searchNative(request);
    if(result.needsFull){previousResult=undefined;return result;}
    if(result.ranks===undefined){
      if(!previous||previous.id!==result.resultId)throw new Error("Unknown native search result token");
      return {...result,ranks:requestView?previous.ranks:previous.ranks.map(rank=>({...rank}))};
    }
    if(result.resultId&&result.ranks.length<=200&&result.ranks.reduce((n,r)=>n+r.id.length,0)<=32768){
      const ranks=result.ranks.map(rank=>Object.freeze({...rank}));
      Object.freeze(ranks);
      previousResult={key,requestPath:resolvedPath,scope,revision,query,id:result.resultId,ranks};
      if(requestView)return {...result,ranks};
    }else previousResult=undefined;
    return result;
  };
  if(path!==":memory:" && (baseRevision===undefined || (!documents.length && !(removed?.length)))){
    const cached=await invoke(nativeRequest);
    if(!cached.needsFull||baseRevision!==undefined)return cached;
  }
  const prepared:NativeDocument[]=[];
  let start=performance.now();
  for(const doc of documents){
    const normalized=normalizeDocument(doc,scope);
    prepared.push({id:doc.id,kind:doc.kind,source:doc.source,title:doc.title,body:doc.body,
      metadataJson:normalized.metadataJson,contentHash:normalized.contentHash,
      titleTokens:tokenizeSearchTextForIndex(doc.title),bodyTokens:tokenizeSearchTextForIndex(doc.body)});
    if(performance.now()-start>=2){await yieldToLoop();start=performance.now();}
  }
  const result=await invoke({...nativeRequest,documents:prepared});
  if(!result.needsFull)scheduleCheckpoint(engine,nativeRequest.path,prepared.length+(removed?.length??0));
  return result;
}
export async function releaseNativeSearch(path?:string):Promise<void>{
  previousResult=undefined;
  if(checkpointTask)await checkpointTask;
  if(path===undefined)writePressure.clear();
  else writePressure.delete(resolve(path));
  await addon?.releaseNative(path);
}
/** Native file ingestion keeps Node's ICU tokenizer as the canonical path. */
export async function readNativeMarkdownSegments(path:string){
  if(process.env.ZHIYUAN_NATIVE_MARKDOWN!=="1")return undefined;
  const result=await loadAddon()?.readMarkdownFile?.(path);
  return result?{revision:result.revision,bytes:result.bytes,value:result.segments}:undefined;
}
export function readNativeContextFiles(requests:readonly {path:string;known?:string;optional:boolean}[]){
  if(process.env.ZHIYUAN_NATIVE_CONTEXT!=="1")return undefined;
  return loadAddon()?.readContextFiles?.(requests);
}