import type { DatabaseSync } from "node:sqlite";
import { writeSync } from "node:fs";
import { deserialize } from "node:v8";
import { AuditFragments } from "./audit-fragments.ts";
import { AuditWireDecoder, type AuditWireValue } from "./audit-wire.ts";
import {openEpisodeDatabase,ensureEpisodeSchema,recoverEpisodeOwners} from "./episode-schema.ts";
import { parentPort, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import type { EpisodeReceiptProof, EpisodeRecord, EpisodeWriteRequest, EpisodeWriteResponse } from "./episode-writer.js";

const port=parentPort!;
const {path,sql,shutdown}=workerData as {path:string;sql:string;shutdown:SharedArrayBuffer};
let db:DatabaseSync|undefined=openEpisodeDatabase(path);
function prepareStatements(db:DatabaseSync){
  const insert=db.prepare(sql);
  const putFragment=db.prepare("INSERT OR IGNORE INTO creative_episode_audit_fragments(id,json) VALUES(?,?)");
  const markEncoded=db.prepare("INSERT INTO creative_episode_audit_encoding(episode_id,seq) VALUES(?,?)");
  const linkFragments=db.prepare("INSERT INTO creative_episode_audit_refs(episode_id,seq,fragment_id) SELECT ?,?,value FROM json_each(?)");
  const startEpisode=db.prepare("INSERT INTO creative_episodes(episode_id,work_id,profile_id,status,started_at,completed_at,owner_pid) VALUES(?,?,?,?,?,?,?)");
  const finishEpisode=db.prepare("UPDATE creative_episodes SET status=?,completed_at=? WHERE episode_id=? AND status='running' RETURNING work_id");
  const readBinding=db.prepare("SELECT work_id,status FROM creative_episodes WHERE episode_id=?");
  const bindEpisode=db.prepare("UPDATE creative_episodes SET work_id=? WHERE episode_id=? AND work_id IS NULL AND status='running'");
  const readEpisode=db.prepare("SELECT episode_id AS id,work_id AS workId,profile_id AS profileId,status,started_at AS startedAt,completed_at AS completedAt FROM creative_episodes WHERE episode_id=?");
  return { insert,putFragment,markEncoded,linkFragments,startEpisode,finishEpisode,readBinding,bindEpisode,readEpisode };
}
/** Rare recovery path: one SQLite snapshot proves both the exact receipt
 * and its episode binding. Never treat current status alone as a receipt. */
function readProvenEpisode(db:DatabaseSync,proof:EpisodeReceiptProof):EpisodeRecord|undefined{
  const [timestamp,type,workId,capabilityId,actionId,payload,episodeId]=proof.row;
  return db.prepare(`
    SELECT ep.episode_id AS id,ep.work_id AS workId,ep.profile_id AS profileId,
      ep.status,ep.started_at AS startedAt,ep.completed_at AS completedAt
    FROM creative_episodes ep WHERE ep.episode_id=? AND 1=(
      SELECT count(*) FROM (
        SELECT 1 FROM creative_episode_events e WHERE e.episode_id=ep.episode_id
          AND e.type=? AND e.timestamp=? AND e.capability_id IS ? AND e.action_id IS ?
          AND e.work_id IS (CASE WHEN ? THEN ep.work_id ELSE ? END)
          AND e.payload_json=? LIMIT 2
      )
    )`).get(episodeId,type,timestamp,capabilityId,actionId,Number(proof.useEpisodeWorkId),workId,payload) as
      EpisodeRecord|undefined;
}

let statements:ReturnType<typeof prepareStatements>|undefined;
const audit=new AuditFragments();
const wireDecoder=new AuditWireDecoder();
const timingEnabled=process.env.ZHIYUAN_AUDIT_TIMING==="1";
type Timing={encode:number;begin:number;apply:number;commit:number;rows:number};
const timings:Timing[]=[];
function reportTimings():void{
  if(!timingEnabled||!timings.length)return;
  const summary:Record<string,unknown>={batches:timings.length,rows:timings.reduce((n,t)=>n+t.rows,0)};
  for(const key of ["encode","begin","apply","commit"] as const){
    const samples=timings.map(t=>t[key]).sort((a,b)=>a-b);
    summary[key]={total:samples.reduce((a,b)=>a+b,0),p50:samples[Math.floor(samples.length/2)],p99:samples[Math.min(samples.length-1,Math.ceil(samples.length*0.99)-1)],max:samples.at(-1)};
  }
  writeSync(2,"ZHIYUAN_AUDIT_TIMING "+JSON.stringify(summary)+"\n");
}

function close():void{
  if(db)db.close();
  db=undefined;statements=undefined;
  reportTimings();
}

port.on("message",(request:EpisodeWriteRequest)=>{
  if("resetAudit" in request){
    wireDecoder.clear();audit.clear();return;
  }
  if("close" in request){
    const flag=new Int32Array(shutdown);
    try{close();Atomics.store(flag,0,1);}
    finally{if(Atomics.load(flag,0)===0)Atomics.store(flag,0,-1);Atomics.notify(flag,0);port.close();}
    return;
  }
  const started=performance.now();
  let error:string|undefined;
  let timing:Timing|undefined;
  let episode:EpisodeRecord|undefined,receipts:Record<number,EpisodeRecord>|undefined;
  try{
    if("recover" in request){
      if(!statements){ensureEpisodeSchema(db!);statements=prepareStatements(db!);}
      const {completedAt,reason}=request.recover;
      const recovered=recoverEpisodeOwners(db!,completedAt,reason);
      port.postMessage({elapsedMs:performance.now()-started,recovered} satisfies EpisodeWriteResponse);
      return;
    }
    if("readEpisode" in request){
      if(!statements){ensureEpisodeSchema(db!);statements=prepareStatements(db!);}
      episode=request.proof?readProvenEpisode(db!,request.proof)
        :statements.readEpisode.get(request.readEpisode) as EpisodeRecord|undefined;
      port.postMessage({elapsedMs:performance.now()-started,episode} satisfies EpisodeWriteResponse);
      return;
    }
    const candidates:Parameters<AuditFragments["acknowledge"]>[0][number][]=[];
    const incoming=new Map<number,AuditWireValue>();
    const wireAddresses=new Map<AuditWireValue,string>();
    // Encode before the write lock; only the SQL transaction holds the lock.
    const rows=request.rows.map(({row,lifecycle,wire})=>{
      const payload=typeof row[5]==="string" ? undefined : wire?wireDecoder.open(row[5],incoming):deserialize(row[5]) as Record<string,unknown>;
      const encoded=payload!==undefined&&(row[1]==="model-call-started"||row[1]==="model-call-completed")?audit.encode(payload,wire?value=>wireDecoder.resolveValue(value,incoming):undefined):undefined;
      if(encoded){
        candidates.push(...encoded.candidates);
        for(const [entry,id] of encoded.wireAddresses)wireAddresses.set(entry,id);
      }
      const values:import("./episode-writer.js").EpisodeWriteRow=[row[0],row[1],row[2],row[3],row[4],typeof row[5]==="string"?row[5]:encoded?.json??JSON.stringify(payload),row[6]];
      const fragments=encoded?.fragments;
      const links=fragments?.length?JSON.stringify(fragments.map(fragment=>fragment.id)):undefined;
      return {row:values,lifecycle,fragments,links};
    });
    const encodedAt=performance.now();
    db!.exec("BEGIN IMMEDIATE");
    const lockedAt=performance.now();
    if(!statements)ensureEpisodeSchema(db!);
    const prepared=statements??prepareStatements(db!);
    const {insert,putFragment,markEncoded,linkFragments,startEpisode,finishEpisode,readBinding,bindEpisode,readEpisode}=prepared;
    const insertedFragments=new Set<string>();
    for(let index=0;index<rows.length;index++){
      const {row,fragments,lifecycle,links}=rows[index]!;
      let values=row;
      if(lifecycle){
        if("create" in lifecycle){
          const e=lifecycle.create;
          if(lifecycle.recover)recoverEpisodeOwners(db!,new Date().toISOString(),"studio-process-restarted");
          startEpisode.run(e.id,e.workId,e.profileId,e.status,e.startedAt,e.completedAt,process.pid);
        }else if("bind" in lifecycle){
          const current=readBinding.get(row[6]) as {work_id:string|null;status:string}|undefined;
          if(!current)throw new Error("Unknown creative episode: "+row[6]);
          if(current.work_id===lifecycle.bind){
            (receipts??={})[index]=readEpisode.get(row[6]) as unknown as EpisodeRecord;
            continue;
          }
          if(current.work_id!==null)throw new Error("Creative episode "+row[6]+" is already bound to Work "+current.work_id);
          if(current.status!=="running")throw new Error("Cannot bind terminal creative episode: "+row[6]);
          bindEpisode.run(lifecycle.bind,row[6]);
        }else if("actionReceipt" in lifecycle){
          const current=readBinding.get(row[6]) as {work_id:string|null;status:string}|undefined;
          if(!current)throw new Error("Unknown creative episode: "+row[6]);
          if(current.status!=="running")throw new Error("Cannot append action receipt to terminal episode: "+row[6]);
          let workId=current.work_id;
          if(workId===null&&lifecycle.bindIfUnbound!==undefined){
            workId=lifecycle.bindIfUnbound;
            bindEpisode.run(workId,row[6]);
            if(!insert.get(row[0],"episode-work-bound",workId,null,null,"{}",row[6]))
              throw new Error("Cannot persist Work binding: "+row[6]);
          }
          values=[row[0],row[1],lifecycle.preserveEventWorkId?row[2]:workId,row[3],row[4],row[5],row[6]];
        }else{
          const terminal=finishEpisode.get(lifecycle.finish,row[0],row[6]) as {work_id:string|null}|undefined;
          if(!terminal)throw new Error("Creative episode is missing or already terminal: "+row[6]);
          values=[row[0],row[1],terminal.work_id,row[3],row[4],row[5],row[6]];
        }
      }
      const inserted=insert!.get(...values) as {seq:number}|undefined;
      if(!inserted)throw new Error("Unknown creative episode: "+row[6]);
      if(lifecycle&&!("create" in lifecycle))(receipts??={})[index]=readEpisode.get(row[6]) as unknown as EpisodeRecord;
      if(fragments){
        markEncoded.run(row[6],inserted.seq);
        for(const fragment of fragments){
          if(fragment.json!==undefined&&!insertedFragments.has(fragment.id)){
            putFragment.run(fragment.id,fragment.json);
            insertedFragments.add(fragment.id);
          }
        }
        if(links!==undefined)linkFragments.run(row[6],inserted.seq,links);
      }
    }
    const appliedAt=performance.now();
    db!.exec("COMMIT");
    timing={encode:encodedAt-started,begin:lockedAt-encodedAt,apply:appliedAt-lockedAt,commit:performance.now()-appliedAt,rows:rows.length};
    if(timingEnabled&&timings.length<4096)timings.push(timing);
    statements=prepared;
    audit.acknowledge(candidates);
    for(const [entry,id] of wireAddresses)entry.fragmentId=id;
    wireDecoder.acknowledge(incoming);
  }catch(cause){
    if(db?.isTransaction)db.exec("ROLLBACK");
    error=cause instanceof Error?cause.message:String(cause);
    receipts=undefined;
  }
  const response:EpisodeWriteResponse={elapsedMs:performance.now()-started,timing,...(error!==undefined?{error}:receipts?{receipts}:{})};
  port.postMessage(response);
});
