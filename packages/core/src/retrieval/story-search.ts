import { Worker } from "node:worker_threads";
import { hash, createHash } from "node:crypto";
import { resolve } from "node:path";
import type { SearchDocument } from "./local-search.js";

export interface StorySearchRequest {
  readonly path: string;
  readonly scope: string;
  readonly query: string;
  readonly documents: readonly SearchDocument[];
}
export type StorySearchMessage = StorySearchRequest & {
  id: number; revision: string; baseRevision?: string; removed?: readonly string[];
};
export type StorySearchControl = { id:number; releasePath:string };
type Rank = { id: string; score: number };
type Response = { id:number; released:true } | { id: number; ranks: Rank[] } | { id: number; needsFull: true } | { id: number; error: string; code?: string };
type Manifest = { revision: string; hashes: Map<string,string>; bytes: number };
type SearchJob = { kind:"search"; id:number; request:StorySearchRequest; bytes:number; resolve:(ranks:Rank[])=>void; reject:(error:unknown)=>void; manifest?:Manifest; key?:string; full?:boolean };

type ReleaseJob = {kind:"release";id:number;path:string;resolve:()=>void;reject:(error:unknown)=>void};
type Job=SearchJob|ReleaseJob;
const blockedPaths=new Set<string>();
let worker: Worker | undefined;
let idleTimer:ReturnType<typeof setTimeout>|undefined;
let retiring:Promise<number>|undefined;
let active: Job | undefined;
let nextId=0;
const queued:Job[]=[];
const manifests=new Map<string,Manifest>();
const CACHE_BYTES=512*1024;
const REQUEST_BYTES=32*1024*1024;
let manifestBytes=0;

function fingerprint(documents:readonly SearchDocument[]): Manifest {
  const hashes=new Map<string,string>();
  const revision=createHash("sha256");
  let bytes=0;
  for(const document of documents){
    if(hashes.has(document.id)) throw new Error("Duplicate story search document ID: "+document.id);
    const digest=hash("sha256",JSON.stringify([document.kind,document.source,document.title,hash("sha256",document.body,"base64url"),document.metadata??{}]),"base64url");
    hashes.set(document.id,digest);
    revision.update(JSON.stringify([document.id,digest]));
    bytes+=160+2*(document.id.length+digest.length);
  }
  return {revision:"story-delta-v2:"+revision.digest("hex"),hashes,bytes};
}
function remember(key:string,manifest:Manifest){
  const old=manifests.get(key);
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
  if(error!==undefined)job.reject(error);else job.resolve(ranks!);
  pump();
}
function send(job:SearchJob,forceFull=false){
  const {request,manifest,key}=job;
  const previous=!forceFull&&key?manifests.get(key):undefined;
  let documents=request.documents;
  let removed:string[]|undefined;
  if(previous){
    documents=request.documents.filter(doc=>previous.hashes.get(doc.id)!==manifest!.hashes.get(doc.id));
    removed=[...previous.hashes.keys()].filter(id=>!manifest!.hashes.has(id));
  }
  job.full=!previous;
  const message:StorySearchMessage={id:job.id,path:request.path,scope:request.scope,query:request.query,revision:manifest!.revision,documents,...(previous?{baseRevision:previous.revision,removed}: {})};
  worker!.postMessage(message);
}
function retireIdleWorker(){
  if(active||queued.length||!worker)return;
  const instance=worker;
  worker=undefined;
  // Manifests are a bounded cache of persisted revisions, not Worker state.
  retiring=instance.terminate();
  void retiring.then(()=>{retiring=undefined;pump();},error=>{retiring=undefined;clearManifests();for(const job of queued.splice(0))job.reject(error);});
}
function pump(){
  clearTimeout(idleTimer);idleTimer=undefined;
  if(active||retiring)return;
  const job=queued.shift();
  if(!job){
    worker?.unref();
    if(worker){idleTimer=setTimeout(retireIdleWorker,5000);idleTimer.unref();}
    return;
  }
  active=job;
  try{
    if(job.kind==="release"){
      if(!worker){active=undefined;job.resolve();pump();return;}
      worker.ref();
      worker.postMessage({id:job.id,releasePath:job.path} satisfies StorySearchControl);
      return;
    }
    job.manifest=fingerprint(job.request.documents);
    job.key=job.request.path===":memory:"?undefined:JSON.stringify([resolve(job.request.path),job.request.scope]);
    const instance=worker??=startWorker();
    instance.ref();
    send(job);
  }catch(error){active=undefined;job.reject(error);pump();}
}

/** Serialize corpus updates in submission order; transmit only changed payloads. */
export function searchStoryRanks(request: StorySearchRequest): Promise<Rank[]> {
  if(request.path!==":memory:"&&blockedPaths.has(resolve(request.path)))return Promise.reject(Object.assign(new Error("Story index is being reset"),{code:"STORY_SEARCH_RESET"}));
  if(queued.length+Number(!!active)>=16)return Promise.reject(Object.assign(new Error("Story search queue is full"),{code:"STORY_SEARCH_BACKPRESSURE"}));
  let bytes=256+2*(request.path.length+request.scope.length+request.query.length);
  for(const doc of request.documents) {
    bytes+=256+2*(doc.id.length+doc.scope.length+doc.kind.length+doc.source.length+doc.title.length+doc.body.length+JSON.stringify(doc.metadata??{}).length);
    if(bytes>REQUEST_BYTES)break;
  }
  const retained=queued.reduce((sum,job)=>sum+(job.kind==="search"?job.bytes:0),active?.kind==="search"?active.bytes:0);
  if(bytes+retained>REQUEST_BYTES)return Promise.reject(Object.assign(new Error("Story search byte budget exceeded"),{code:"STORY_SEARCH_BACKPRESSURE"}));
  return new Promise((resolve,reject)=>{
    queued.push({kind:"search",id:++nextId,request,bytes,resolve,reject});
    pump();
  });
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
  if(instance)await instance.terminate();
}
