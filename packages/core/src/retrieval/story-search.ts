import { Worker } from "node:worker_threads";
import { hash, createHash } from "node:crypto";
import { resolve } from "node:path";
import type { SearchDocument } from "./local-search.js";
import { supportsNativeSearch, runNativeSearch, releaseNativeSearch, confirmRetainedNativeRanks } from "./native-story-search.js";

export interface StorySearchRequest {
  readonly path: string;
  readonly scope: string;
  readonly query: string;
  readonly documents: readonly SearchDocument[];
}
export type StorySearchMessage = StorySearchRequest & {
  id: number; revision: string; baseRevision?: string; removed?: readonly string[]; readOnlyRanks?:boolean;
};
export type StorySearchControl = { id:number; releasePath:string };
type Rank = { id: string; score: number };
type Response = { id:number; released:true } | { id: number; ranks: Rank[] } | { id: number; needsFull: true } | { id: number; error: string; code?: string };
type SourceSnapshot = { kind:string;source:string;title:string;body:string;metadataJson:string };
type Manifest = { revision: string; hashes: Map<string,string>; sources?:Map<string,SourceSnapshot>; bytes: number };
type SearchJob = { kind:"search"; id:number; request:StorySearchRequest; bytes:number; resolve:(ranks:Rank[])=>void; reject:(error:unknown)=>void; manifest?:Manifest; key?:string; full?:boolean; native?:boolean; admittedManifest?:Manifest; preparedNativeEligible?:boolean; readOnlyRanks?:boolean };

type ReleaseJob = {kind:"release";id:number;path:string;resolve:()=>void;reject:(error:unknown)=>void;workerRelease?:boolean};
type Job=SearchJob|ReleaseJob;
const blockedPaths=new Set<string>();
let worker: Worker | undefined;
let idleTimer:ReturnType<typeof setTimeout>|undefined;
let idleDeadline=0;
let retiring:Promise<number|void>|undefined;
let nativeOpen=false;
let active: Job | undefined;
let nextId=0;
const queued:Job[]=[];
const manifests=new Map<string,Manifest>();
const CACHE_BYTES=4*1024*1024;
const REQUEST_BYTES=32*1024*1024;
let manifestBytes=0;

// Admission always checks the live document fields. Only an immediately
// dispatched request may reuse that check as its corpus fingerprint.
function exactMatch(documents:readonly SearchDocument[],previous?:Manifest): boolean {
  if(previous?.sources && previous.hashes.size===documents.length){
    const order=previous.hashes.keys();
    let same=true;
    for(const document of documents){
      const old=previous.sources.get(document.id);
      if(order.next().value!==document.id||!old||old.kind!==document.kind||old.source!==document.source||
         old.title!==document.title||old.body!==document.body||old.metadataJson!==JSON.stringify(document.metadata??{})){
        same=false;break;
      }
    }
    return same;
  }
  return false;
}
function fingerprint(documents:readonly SearchDocument[],previous?:Manifest): Manifest {
  if(exactMatch(documents,previous))return previous!;
  const hashes=new Map<string,string>();
  let sources:Map<string,SourceSnapshot>|undefined=new Map();
  const oldOrder=previous?.hashes.keys();
  let same=previous?.hashes.size===documents.length;
  let hashBytes=0,sourceBytes=0;
  for(const document of documents){
    if(hashes.has(document.id)) throw new Error("Duplicate story search document ID: "+document.id);
    const metadataJson=JSON.stringify(document.metadata??{});
    const old=previous?.sources?.get(document.id);
    // Do not trust object identity or mtime: callers may mutate or recreate
    // documents. Compare every field that participates in the content digest.
    const exact=old&&old.kind===document.kind&&old.source===document.source&&old.title===document.title&&old.body===document.body&&old.metadataJson===metadataJson;
    const digest=exact?previous!.hashes.get(document.id)!:hash("sha256",JSON.stringify([document.kind,document.source,document.title,hash("sha256",document.body,"base64url"),metadataJson]),"base64url");
    hashes.set(document.id,digest);
    const oldId=oldOrder?.next().value;
    if(same&&(oldId!==document.id||previous!.hashes.get(document.id)!==digest))same=false;
    hashBytes+=160+2*(document.id.length+digest.length);
    if(sources){
      sourceBytes+=128+2*(document.kind.length+document.source.length+document.title.length+document.body.length+metadataJson.length);
      if(hashBytes+sourceBytes>CACHE_BYTES){sources=undefined;sourceBytes=0;}
      else sources.set(document.id,exact?old:{kind:document.kind,source:document.source,title:document.title,body:document.body,metadataJson});
    }
  }
  // A persisted revision changes format once; SQLite content hashes still
  // permit the full refresh to skip unchanged rows.
  const revision=same&&previous?previous.revision:"story-delta-v3:"+(()=>{const h=createHash("sha256");for(const pair of hashes)h.update(JSON.stringify(pair));return h.digest("hex");})();
  if(same&&previous?.sources&&sources)return previous;
  return {revision,hashes,sources,bytes:hashBytes+sourceBytes};
}
function remember(key:string,manifest:Manifest){
  const old=manifests.get(key);
  if(old===manifest)return;
  if(old){manifestBytes-=old.bytes;manifests.delete(key);}
  if(manifest.bytes>CACHE_BYTES)return;
  while(manifests.size>=32||manifestBytes+manifest.bytes>CACHE_BYTES){
    const first=manifests.keys().next().value!;
    manifestBytes-=manifests.get(first)!.bytes;
    manifests.delete(first);
  }
  manifests.set(key,manifest);
  manifestBytes+=manifest.bytes;
}
function clearManifests(){manifests.clear();manifestBytes=0;}

function startWorker(): Worker {
  const instance = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./story-search-worker.ts" : "./story-search-worker.js", import.meta.url),{resourceLimits:{maxYoungGenerationSizeMb:4}});
  const fail = (error: Error) => {
    if (worker !== instance) return;
    worker = undefined;
    clearManifests();
    // An idle fallback worker can fail while a native task owns the queue.
    // Do not detach that in-flight native task or admit a destructive reset.
    if(active?.kind==="search"&&active.native || active?.kind==="release"&&!active.workerRelease)return;
    const failed=active;
    active=undefined;
    failed?.reject(error);
    for(const job of queued.splice(0)) job.reject(error);
  };
  instance.on("error", fail);
  instance.on("exit", code => fail(new Error("Story search worker exited: " + code)));
  instance.on("message", (response: Response) => {
    if(worker!==instance||active?.id!==response.id)return;
    const job=active;
    if(job.kind==="release"){
      active=undefined;
      if("released" in response)job.resolve();
      else job.reject(new Error("Failed to release story index"));
      pump();
      return;
    }
    if("released" in response){complete(job,new Error("Unexpected story index release"));return;}
    if("needsFull" in response){
      if(job.full){complete(job,new Error("Story search full refresh was rejected"));return;}
      try{send(job,true);}catch(error){complete(job,error);}
      return;
    }
    if("error" in response)complete(job,Object.assign(new Error(response.error),{code:response.code}));
    else {
      if(job.key&&job.manifest)remember(job.key,job.manifest);
      complete(job,undefined,response.ranks);
    }
  });
  instance.unref();
  return instance;
}
function complete(job:SearchJob,error?:unknown,ranks?:Rank[]){
  active=undefined;
  if(error!==undefined)job.reject(error);else {
    if(job.readOnlyRanks&&!Object.isFrozen(ranks)){for(const rank of ranks!)Object.freeze(rank);Object.freeze(ranks);}
    job.resolve(ranks!);
  }
  pump();
}
function send(job:SearchJob,forceFull=false,skipConfirm=false){
  const {request,manifest,key}=job;
  const previous=!forceFull&&key?manifests.get(key):undefined;
  if(!skipConfirm&&previous===manifest&&job.readOnlyRanks&&job.native){
    const dispatched=confirmRetainedNativeRanks(request.path,request.scope,manifest!.revision,request.query,ranks=>{
      if(active!==job)return;
      if(ranks){complete(job,undefined,ranks);return;}
      try{send(job,forceFull,true);}catch(error){complete(job,error);}
    },error=>{if(active===job)complete(job,error);});
    if(dispatched){nativeOpen=true;return;}
  }
  let documents=request.documents;
  let removed:string[]|undefined;
  if(previous===manifest){
    documents=[];
    removed=[];
  }else if(previous){
    documents=request.documents.filter(doc=>previous.hashes.get(doc.id)!==manifest!.hashes.get(doc.id));
    removed=[...previous.hashes.keys()].filter(id=>!manifest!.hashes.has(id));
  }
  job.full=!previous;
  const message:StorySearchMessage={id:job.id,path:request.path,scope:request.scope,query:request.query,revision:manifest!.revision,documents,readOnlyRanks:job.readOnlyRanks,...(previous?{baseRevision:previous.revision,removed}: {})};
  if(job.native){
    nativeOpen=true;
    void runNativeSearch(message).then(response=>{
      if(active!==job)return;
      if(response.needsFull){
        if(job.full){complete(job,new Error("Native story search full refresh was rejected"));return;}
        try{send(job,true);}catch(error){complete(job,error);}
        return;
      }
      if(!response.ranks){complete(job,new Error("Invalid native search response"));return;}
      if(job.key&&job.manifest)remember(job.key,job.manifest);
      complete(job,undefined,response.ranks);
    },error=>{if(active===job)complete(job,error);});
  }else worker!.postMessage(message);
}
function retireIdleWorker(){
  idleTimer=undefined;
  if(active||queued.length||(!worker&&!nativeOpen))return;
  const remaining=idleDeadline-performance.now();
  if(remaining>0){idleTimer=setTimeout(retireIdleWorker,remaining);idleTimer.unref();return;}
  const instance=worker;
  worker=undefined;
  const closeNative=nativeOpen;
  nativeOpen=false;
  // Manifests are a bounded cache of persisted revisions, not Worker state.
  retiring=Promise.all([instance?.terminate(),closeNative?releaseNativeSearch():undefined]).then(()=>{});
  void retiring.then(()=>{retiring=undefined;pump();},error=>{retiring=undefined;clearManifests();for(const job of queued.splice(0))job.reject(error);});
}
function pump(){
  if(active||retiring)return;
  const job=queued.shift();
  if(!job){
    worker?.unref();
    if(worker||nativeOpen){const delay=nativeOpen?1000:5000;idleDeadline=performance.now()+delay;if(!idleTimer){idleTimer=setTimeout(retireIdleWorker,delay);idleTimer.unref();}}
    return;
  }
  active=job;
  try{
    if(job.kind==="release"){
      const releaseWorker=()=>{
        if(!worker){active=undefined;job.resolve();pump();return;}
        job.workerRelease=true;
        worker.ref();
        worker.postMessage({id:job.id,releasePath:job.path} satisfies StorySearchControl);
      };
      if(nativeOpen)void releaseNativeSearch(job.path).then(releaseWorker).catch(error=>{if(active===job){active=undefined;job.reject(error);pump();}});
      else releaseWorker();
      return;
    }
    job.key=job.request.path===":memory:"?undefined:JSON.stringify([resolve(job.request.path),job.request.scope]);
    job.manifest=job.admittedManifest??fingerprint(job.request.documents,job.key?manifests.get(job.key):undefined);
    job.native=job.preparedNativeEligible===undefined
      ?supportsNativeSearch(job.request.documents,job.request.query,job.bytes)
      :job.preparedNativeEligible&&supportsNativeSearch([],job.request.query,job.bytes);
    if(!job.native){const instance=worker??=startWorker();instance.ref();}
    send(job);
  }catch(error){active=undefined;job.reject(error);pump();}
}

declare const preparedBrand: unique symbol;
export type PreparedStoryCorpus = { readonly [preparedBrand]: true };
const preparedCorpora = new WeakMap<PreparedStoryCorpus, {
  documents: readonly SearchDocument[]; manifest: Manifest; bytes: number; nativeEligible: boolean;
}>();

/** Capture a private immutable corpus. Repeated queries need not rescan or
 * hash it. Mutable callers continue to use searchStoryRanks. */
export function prepareStoryCorpus(documents: readonly SearchDocument[]): PreparedStoryCorpus {
  let bytes=0, nativeEligible=true;
  const snapshot:SearchDocument[]=[];
  for(const doc of documents){
    const metadataJson=JSON.stringify(doc.metadata??{});
    bytes+=256+2*(doc.id.length+doc.scope.length+doc.kind.length+doc.source.length+doc.title.length+doc.body.length+metadataJson.length);
    if(bytes>REQUEST_BYTES)throw backpressure("Story search byte budget exceeded");
    nativeEligible&&=doc.body.length<=8192&&doc.title.length<=8192;
    snapshot.push({id:doc.id,scope:doc.scope,kind:doc.kind,source:doc.source,title:doc.title,body:doc.body,metadata:JSON.parse(metadataJson)});
  }
  const handle=Object.freeze({}) as PreparedStoryCorpus;
  preparedCorpora.set(handle,{documents:snapshot,manifest:fingerprint(snapshot),bytes,nativeEligible});
  return handle;
}
function backpressure(message:string){return Object.assign(new Error(message),{code:"STORY_SEARCH_BACKPRESSURE"});}
function admissionError(path:string):Error|undefined{
  if(path!==":memory:"&&blockedPaths.has(resolve(path)))return Object.assign(new Error("Story index is being reset"),{code:"STORY_SEARCH_RESET"});
  if(queued.length+Number(!!active)>=16)return backpressure("Story search queue is full");
}
function enqueue(request:StorySearchRequest,bytes:number,admittedManifest?:Manifest,preparedNativeEligible?:boolean,readOnlyRanks?:boolean):Promise<Rank[]>{
  const retained=queued.reduce((sum,job)=>sum+(job.kind==="search"?job.bytes:0),active?.kind==="search"?active.bytes:0);
  if(bytes+retained>REQUEST_BYTES)return Promise.reject(backpressure("Story search byte budget exceeded"));
  return new Promise((resolve,reject)=>{
    queued.push({kind:"search",id:++nextId,request,bytes,resolve,reject,admittedManifest,preparedNativeEligible,readOnlyRanks});
    pump();
  });
}
type PreparedRequest=Omit<StorySearchRequest,"documents"> & {corpus:PreparedStoryCorpus};
export function searchPreparedStoryRanks(request:PreparedRequest):Promise<Rank[]>{
  return searchPrepared(request,false);
}
export function searchPreparedStoryRanksView(request:PreparedRequest):Promise<readonly Readonly<Rank>[]>{
  return searchPrepared(request,true);
}
function searchPrepared(request:PreparedRequest,readOnlyRanks:boolean):Promise<Rank[]> {
  const error=admissionError(request.path);
  if(error)return Promise.reject(error);
  const prepared=preparedCorpora.get(request.corpus);
  if(!prepared)return Promise.reject(new Error("Unknown prepared story corpus"));
  const {path,scope,query}=request;
  const bytes=prepared.bytes+256+2*(path.length+scope.length+query.length);
  return enqueue({path,scope,query,documents:prepared.documents},bytes,prepared.manifest,prepared.nativeEligible,readOnlyRanks);
}

/** Serialize corpus updates in submission order; transmit only changed payloads. */
export function searchStoryRanks(request: StorySearchRequest): Promise<Rank[]> {
  const error=admissionError(request.path);
  if(error)return Promise.reject(error);
  let bytes=256+2*(request.path.length+request.scope.length+request.query.length);
  // No await or queued work between validation and dispatch on this path.
  const immediate=!active&&!retiring&&!queued.length;
  const previous=immediate&&request.path!==":memory:"?manifests.get(JSON.stringify([resolve(request.path),request.scope])):undefined;
  const order=previous?.hashes.keys();
  let exact=!!previous?.sources&&previous.hashes.size===request.documents.length;
  let nativeEligible=true;
  for(const doc of request.documents) {
    const metadataJson=JSON.stringify(doc.metadata??{});
    nativeEligible&&=doc.body.length<=8192&&doc.title.length<=8192;
    bytes+=256+2*(doc.id.length+doc.scope.length+doc.kind.length+doc.source.length+doc.title.length+doc.body.length+metadataJson.length);
    if(exact){
      const old=previous!.sources!.get(doc.id);
      if(order!.next().value!==doc.id||!old||old.kind!==doc.kind||old.source!==doc.source||
         old.title!==doc.title||old.body!==doc.body||old.metadataJson!==metadataJson)exact=false;
    }
    if(bytes>REQUEST_BYTES)break;
  }
  return enqueue(request,bytes,exact?previous:undefined,immediate?nativeEligible:undefined);
}

/** Drain earlier searches, close the database, and hold admission until destructive filesystem work finishes. */
export async function withStorySearchIndexReleased<T>(path:string,operation:()=>Promise<T>):Promise<T>{
  const key=resolve(path);
  if(blockedPaths.has(key))throw new Error("Story index reset is already in progress.");
  blockedPaths.add(key);
  try{
    await new Promise<void>((resolve,reject)=>{queued.push({kind:"release",id:++nextId,path:key,resolve,reject});pump();});
    for(const [manifestKey,manifest] of manifests){
      if(JSON.parse(manifestKey)[0]===key){manifestBytes-=manifest.bytes;manifests.delete(manifestKey);}
    }
    return await operation();
  }finally{blockedPaths.delete(key);}
}

/** Explicit lifecycle boundary for project shutdown and tests. */
export async function closeStorySearchWorker():Promise<void>{
  if(active||queued.length)throw new Error("Cannot close a busy story search worker.");
  clearTimeout(idleTimer);idleTimer=undefined;
  if(retiring)await retiring;
  if(active||queued.length)throw new Error("Cannot close a busy story search worker.");
  const instance=worker;
  worker=undefined;
  clearManifests();
  const closeNative=nativeOpen;
  nativeOpen=false;
  await Promise.all([instance?.terminate(),closeNative?releaseNativeSearch():undefined]);
}