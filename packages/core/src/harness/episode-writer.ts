import { Worker, type WorkerOptions } from "node:worker_threads";
import { serialize } from "node:v8";
import { types } from "node:util";
import { AuditWireEncoder, type AuditWireSnapshot } from "./audit-wire.js";
import type { CreativeEpisode, CreativeEpisodeEvent, EpisodeStatus } from "./contracts.js";

export type EpisodeWriteRow = readonly [timestamp:string,type:string,workId:string|null,capabilityId:string|null,actionId:string|null,payloadJson:string,episodeId:string];
export type EpisodeLifecycle={create:CreativeEpisode;recover?:boolean}|{finish:Exclude<EpisodeStatus,"running">}|{bind:string}|{actionReceipt:true;bindIfUnbound?:string;preserveEventWorkId?:true};
type PendingRow=readonly [string,string,string|null,string|null,string|null,string|Uint8Array,string];
type WriteRow={row:PendingRow;lifecycle?:EpisodeLifecycle;wire?:true};
export type EpisodeRecord=Omit<CreativeEpisode,"version">;
type RecoveryRequest={recover:{completedAt:string;reason:string}};
export type EpisodeReceiptProof={row:EpisodeWriteRow;useEpisodeWorkId:boolean};
type ControlRequest={readEpisode:string;proof?:EpisodeReceiptProof}|RecoveryRequest;
type WriteResult=EpisodeRecord|number|undefined;
type WireCandidates=AuditWireSnapshot["candidates"];
type WriteJob={rows:WriteRow[];rowCount:number;terminal:boolean;control?:ControlRequest;candidates:WireCandidates;bytes:number;resolve:(result:WriteResult)=>void;reject:(error:Error)=>void};
export type EpisodeWriteRequest={rows:WriteRow[]}|ControlRequest|{resetAudit:true}|{close:true};
export type EpisodeWriteResponse={elapsedMs:number;timing?:{encode:number;begin:number;apply:number;commit:number;rows:number};error?:string;episode?:EpisodeRecord;recovered?:number;receipts?:Record<number,EpisodeRecord>};

const MAX_BYTES=64*1024*1024;
const MAX_GROUPS=256;
const BATCH_BYTES=4*1024*1024;
const MAX_SNAPSHOT_UNITS=8*1024*1024;
const REPLY_DEADLINE_MS=30_000;
// Only ordinary data can cross the structured-clone boundary. Custom JSON
// hooks, proxies, accessor properties, and unusual shapes retain the
// synchronous store's original serialization behavior. Bound the traversal.
export function auditSnapshotUnits(root:unknown):number|undefined{
  const pending=[root];
  let units=0,nodes=0;
  while(pending.length){
    const value=pending.pop();
    if(++nodes>32768)return;
    if(typeof value==="string")units+=value.length;
    else if(value===null||value===undefined||typeof value==="boolean"||typeof value==="number")units+=8;
    else if(typeof value==="object"&&!types.isProxy(value)){
      // Bound every occurrence, including repeated references; cyclic input hits the node cap.
      const proto=Object.getPrototypeOf(value);
      if(proto!==Object.prototype&&proto!==Array.prototype)return;
      if("toJSON" in value)return;
      if(Array.isArray(value)){
        if(proto!==Array.prototype||value.length>32768)return;
        const keys=Object.keys(value);
        if(keys.length!==value.length)return;
        for(let i=0;i<value.length;i++){
          const d=Object.getOwnPropertyDescriptor(value,String(i));
          if(!d?.enumerable||!("value" in d))return;
          pending.push(d.value);
        }
      }else{
        if(proto!==Object.prototype)return;
        for(const key of Object.keys(value)){
          const d=Object.getOwnPropertyDescriptor(value,key);
          if(!d||!("value" in d))return;
          units+=key.length+8;pending.push(d.value);
        }
      }
    }else return;
    if(units>MAX_SNAPSHOT_UNITS||pending.length>32768)return;
  }
  return units;
}


function snapshotPayload(payload:Record<string,unknown>):string|Uint8Array {
  // V8 snapshots the value at admission, avoiding JSON encoding and preserving caller mutation semantics.
  return auditSnapshotUnits(payload)!==undefined ? serialize(payload) : JSON.stringify(payload);
}

/** One FIFO writer per database. Admission and acknowledgement are distinct boundaries. */
export class EpisodeWriter {
  private worker?:Worker;
  private readonly shutdown=new Int32Array(new SharedArrayBuffer(4));
  private queued:WriteJob[]=[];
  private active:WriteJob[]=[];
  private bytes=0;
  private window=8;
  private commitMs=0;
  private resetAuditWhenIdle=false;
  private scheduled=false;
  private closed=false;
  private workerError?:Error;
  private activePosted=false;
  private replyDeadline?:ReturnType<typeof setTimeout>;
  private readonly wire=new AuditWireEncoder();

  constructor(
    private readonly path:string,
    private readonly sql:string,
    private readonly createWorker:(url:URL,options:WorkerOptions)=>Worker=(url,options)=>new Worker(url,options),
    private readonly replyDeadlineMs=REPLY_DEADLINE_MS,
  ){}

  prepare():void{
    if(this.closed||this.worker)return;
    try{
      this.worker=this.startWorker();
      this.worker.unref();
    }catch(error){this.stopWorker(error);}
  }

  append(events:CreativeEpisodeEvent[]):Promise<void>{
    if(this.closed)return Promise.reject(new Error("Episode writer is closed."));
    if(this.queued.length+this.active.length>=MAX_GROUPS)
      return Promise.reject(Object.assign(new Error("Episode persistence queue is full."),{code:"EPISODE_WRITE_BACKPRESSURE"}));
    const candidates:WireCandidates=[];
    try{
      const rows=events.map(event=>{
        const snapshot=event.type==="model-call-started"?this.wire.snapshot(event.payload):undefined;
        if(snapshot)candidates.push(...snapshot.candidates);
        const row:PendingRow=[event.timestamp,event.type,event.workId,event.capabilityId??null,event.actionId??null,snapshot?.buffer??snapshotPayload(event.payload),event.episodeId];
        return snapshot?{row,wire:true as const}:{row};
      });
      return this.enqueue(rows,undefined,candidates).then(()=>undefined);
    }catch(error){this.wire.settle(candidates,false);throw error;}
  }

  lifecycle(event:CreativeEpisodeEvent,lifecycle:EpisodeLifecycle):Promise<EpisodeRecord|undefined>{
    const row:PendingRow=[event.timestamp,event.type,event.workId,event.capabilityId??null,event.actionId??null,snapshotPayload(event.payload),event.episodeId];
    return this.enqueue([{row,lifecycle}]).then(value=>value as EpisodeRecord|undefined);
  }

  readEpisode(id:string,proof?:EpisodeReceiptProof):Promise<EpisodeRecord|undefined>{
    return this.enqueue([],{readEpisode:id,proof}).then(value=>value as EpisodeRecord|undefined);
  }
  recover(completedAt:string,reason:string):Promise<number>{return this.enqueue([],{recover:{completedAt,reason}}).then(value=>value as number);}

  private enqueue(rows:WriteRow[],control?:ControlRequest,candidates:WireCandidates=[]):Promise<WriteResult>{
    const reject=(error:Error)=>{this.wire.settle(candidates,false);return Promise.reject(error);};
    if(this.closed)return reject(new Error("Episode writer is closed."));
    if(!rows.length&&!control)return Promise.resolve(undefined);
    const bytes=rows.reduce((total,{row})=>total+
      row.reduce<number>((n,value)=>n+(value===null?8:typeof value==="string"?Buffer.byteLength(value)+16:value.byteLength+16),0),control?Buffer.byteLength(JSON.stringify(control))+32:0);
    if(this.bytes+bytes>MAX_BYTES||this.queued.length+this.active.length>=MAX_GROUPS)
      return reject(Object.assign(new Error("Episode persistence queue is full."),{code:"EPISODE_WRITE_BACKPRESSURE"}));
    return new Promise<WriteResult>((resolve,reject)=>{
      this.bytes+=bytes;
      this.queued.push({rows,rowCount:rows.length,terminal:rows.some(row=>row.lifecycle!==undefined&&"finish" in row.lifecycle),control,candidates,bytes,resolve,reject});
      this.schedule();
    });
  }

  private schedule():void{
    if(this.scheduled||this.active.length||!this.queued.length)return;
    this.scheduled=true;
    queueMicrotask(()=>{this.scheduled=false;this.pump();});
  }

  private startWorker():Worker{
    const worker=this.createWorker(new URL(import.meta.url.endsWith(".ts")?"./episode-writer-worker.ts":"./episode-writer-worker.js",import.meta.url),{
      workerData:{path:this.path,sql:this.sql,shutdown:this.shutdown.buffer},
    });
    worker.on("message",(response:EpisodeWriteResponse)=>{
      if(this.worker!==worker)return;
      const completed=this.active;
      this.active=[];this.activePosted=false;
      // COMMIT is largely a fixed durability cost. Neither a slow fsync nor
      // contention acquiring BEGIN is evidence that a larger batch is expensive.
      const timing=response.timing;
      if(timing&&timing.rows>0&&response.error===undefined){
        const work=timing.encode+timing.apply;
        this.commitMs=this.commitMs?0.75*this.commitMs+0.25*timing.commit:timing.commit;
        // Bound the observed variable cost of a batch. A singleton is not
        // representative of per-row cost because transaction work has fixed overhead.
        const budget=Math.min(8,Math.max(4,this.commitMs*2));
        if(timing.rows>1&&work>budget){
          this.window=Math.max(1,Math.min(this.window,Math.floor(timing.rows*budget/work)));
        }else if(work<budget/2){
          this.window=Math.min(128,this.window+8);
        }
      }
      let offset=0;
      for(const job of completed){
        this.bytes-=job.bytes;
        this.wire.settle(job.candidates,response.error===undefined);
        if(response.error!==undefined)job.reject(new Error(response.error));
        else job.resolve(job.control?("recover" in job.control?response.recovered:response.episode):response.receipts?.[offset]);
        offset+=job.rowCount;
      }
      if(response.error===undefined&&completed.some(job=>job.terminal))this.resetAuditWhenIdle=true;
      if(this.queued.length)this.schedule();
      else {
        // No admitted snapshot can reference the previous dictionary epoch.
        // FIFO Worker messages order this reset before any future write.
        if(this.resetAuditWhenIdle){
          this.resetAuditWhenIdle=false;
          this.wire.clear();
          try{worker.postMessage({resetAudit:true} satisfies EpisodeWriteRequest);}
          catch(error){this.stopWorker(error);}
        }
        worker.unref();
      }
    });
    // An error is followed by exit. Do not spawn a replacement until
    // the old isolate has released its SQLite connection.
    worker.on("error",error=>{if(this.worker===worker)this.workerError??=error;});
    worker.on("exit",code=>{
      if(this.worker===worker)this.resetEpoch(this.workerError??new Error("Episode persistence worker exited: "+code));
    });
    return worker;
  }

  private pump():void{
    if(this.closed||this.workerError||this.active.length||!this.queued.length)return;
    let count=0,bytes=0,jobs=0;
    for(const job of this.queued){
      if(job.control){if(!jobs)jobs=1;break;}
      if(jobs&&(count+job.rows.length>this.window||bytes+job.bytes>BATCH_BYTES))break;
      count+=job.rows.length;bytes+=job.bytes;jobs++;
    }
    this.active=this.queued.splice(0,jobs);
    try{
      const worker=this.worker??=this.startWorker();
      worker.ref();
      const head=this.active[0]!;
      const request:EpisodeWriteRequest=head.control??{rows:this.active.flatMap(job=>job.rows)};
      // serialize() allocates a dedicated ArrayBuffer; transfer ownership instead
      // of cloning the binary snapshot again. Acknowledgement only needs metadata.
      const transfer: ArrayBuffer[] = [];
      if ("rows" in request) {
        for (const {row} of request.rows) {
          const payload = row[5];
          if (typeof payload !== "string" && payload.buffer instanceof ArrayBuffer)
            transfer.push(payload.buffer);
        }
      }
      // From this boundary onward, never infer rollback from a lost reply.
      this.activePosted=true;
      worker.postMessage(request, transfer);
      // Reuse one unreferenced timer during a write burst. When it fires
      // after an idle period there is no in-flight operation to interrupt.
      this.replyDeadline??=setTimeout(()=>{
        this.replyDeadline=undefined;
        if(this.worker===worker&&this.activePosted&&!this.workerError)this.stopWorker(
          new Error("Episode persistence Worker did not acknowledge the batch within "+this.replyDeadlineMs+" ms."),
        );
      },this.replyDeadlineMs).unref();
      this.replyDeadline.refresh();
      // The worker now owns the payload; retain only receipt metadata and
      // uncommitted dictionary candidates on the main thread.
      for(const job of this.active)job.rows=[];
    }catch(error){this.stopWorker(error);}
  }

  private clearReplyDeadline():void{
    if(this.replyDeadline)clearTimeout(this.replyDeadline);
    this.replyDeadline=undefined;
  }

  private stopWorker(cause:unknown):void{
    this.clearReplyDeadline();
    const error=cause instanceof Error?cause:new Error(String(cause));
    const worker=this.worker;
    if(!worker){this.resetEpoch(error);return;}
    this.workerError??=error;
    void worker.terminate();
  }

  private resetEpoch(cause:Error):void{
    this.clearReplyDeadline();
    const notDispatched=Object.assign(new Error("Episode write was not dispatched.",{cause}),
      {code:"EPISODE_WRITE_NOT_DISPATCHED"});
    const unknown=Object.assign(new Error("Episode write was not acknowledged; inspect the ledger before retrying.",{cause}),
      {code:"EPISODE_WRITE_OUTCOME_UNKNOWN"});
    const readInterrupted=Object.assign(new Error("Episode read was interrupted.",{cause}),
      {code:"EPISODE_READ_INTERRUPTED"});
    const isRead=(job:WriteJob)=>job.control&&"readEpisode" in job.control;
    for(const job of this.active)job.reject(isRead(job)?readInterrupted:this.activePosted?unknown:notDispatched);
    // Queued snapshots may refer to old Worker-local string IDs. They were
    // not submitted, but cannot be sent unchanged into the replacement.
    for(const job of this.queued)job.reject(isRead(job)?readInterrupted:notDispatched);
    this.worker=undefined;this.workerError=undefined;
    this.active=[];this.queued=[];this.activePosted=false;this.bytes=0;
    this.window=8;this.commitMs=0;this.resetAuditWhenIdle=false;this.wire.clear();
  }

  private takeWorkerForClose():Worker|undefined{
    if(this.active.length||this.queued.length)throw new Error("Await episode persistence before closing the store.");
    this.closed=true;
    this.clearReplyDeadline();
    const worker=this.worker;this.worker=undefined;
    return worker;
  }

  close():void{
    const worker=this.takeWorkerForClose();
    if(!worker||worker.threadId===-1)return;
    worker.postMessage({close:true});
    // The synchronous legacy disposal boundary must release SQLite handles on Windows.
    const result=Atomics.wait(this.shutdown,0,0,5000);
    if(result==="timed-out"||Atomics.load(this.shutdown,0)!==1){
      void worker.terminate();
      throw new Error("Episode persistence worker did not close cleanly.");
    }
  }

  async closeAsync():Promise<void>{
    const worker=this.takeWorkerForClose();
    if(!worker||worker.threadId===-1)return;
    worker.ref();
    await new Promise<void>((resolve,reject)=>{
      worker.once("exit",code=>{
        if(code===0&&Atomics.load(this.shutdown,0)===1)resolve();
        else reject(new Error("Episode persistence worker did not close cleanly: "+code));
      });
      worker.postMessage({close:true});
    });
  }
}

export interface EpisodeWriterLease {
  prepare():void;
  append(events:CreativeEpisodeEvent[]):Promise<void>;
  lifecycle(event:CreativeEpisodeEvent,lifecycle:EpisodeLifecycle):Promise<EpisodeRecord|undefined>;
  readEpisode(id:string,proof?:EpisodeReceiptProof):Promise<EpisodeRecord|undefined>;
  recover(completedAt:string,reason:string):Promise<number>;
  close():void;
  closeAsync(beforeClose?:()=>void):Promise<void>;
}

const writers=new Map<string,{writer:EpisodeWriter;refs:number}>();

/** All cached sessions and short-lived runtimes targeting one database share admission. */
export function acquireEpisodeWriter(path:string,sql:string):EpisodeWriterLease{
  let entry=writers.get(path);
  if(!entry){entry={writer:new EpisodeWriter(path,sql),refs:0};writers.set(path,entry);}
  const shared=entry;
  shared.refs++;
  let pending=0,closed=false;
  function release():boolean{
    if(closed)return false;
    if(pending)throw new Error("Await episode persistence before closing the store.");
    closed=true;
    if(--shared.refs)return false;
    writers.delete(path);
    return true;
  }
  return {
    prepare(){if(!closed)shared.writer.prepare();},
    async append(rows){
      if(closed)throw new Error("Episode writer lease is closed.");
      pending++;
      try{await shared.writer.append(rows);}finally{pending--;}
    },
    async lifecycle(event,lifecycle){
      if(closed)throw new Error("Episode writer lease is closed.");
      pending++;
      try{return await shared.writer.lifecycle(event,lifecycle);}finally{pending--;}
    },
    async readEpisode(id,proof){
      if(closed)throw new Error("Episode writer lease is closed.");
      pending++;
      try{return await shared.writer.readEpisode(id,proof);}finally{pending--;}
    },
    async recover(completedAt,reason){
      if(closed)throw new Error("Episode writer lease is closed.");
      pending++;
      try{return await shared.writer.recover(completedAt,reason);}finally{pending--;}
    },
    close(){if(release())shared.writer.close();},
    async closeAsync(beforeClose){
      const last=release();
      try{beforeClose?.();}
      finally{if(last)await shared.writer.closeAsync();}
    },
  };
}
