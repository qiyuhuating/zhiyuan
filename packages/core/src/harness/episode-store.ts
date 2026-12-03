import {channel} from "node:diagnostics_channel";
import {performance} from "node:perf_hooks";
import { resolve } from "node:path";
import { EPISODE_INSERT_SQL, openEpisodeDatabase, ensureEpisodeSchema, recoverEpisodeOwners } from "./episode-schema.js";
import { acquireEpisodeWriter, type EpisodeLifecycle, type EpisodeRecord, type EpisodeWriterLease, type EpisodeWriteRow } from "./episode-writer.js";
import { decodeAudit, verifyAuditFragment } from "./audit-fragments.js";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  HARNESS_VERSION,
  CreativeEpisodeEventSchema,
  CreativeEpisodeSchema,
  EpisodeStatusSchema,
  HarnessIdSchema,
  WorkResourceIdSchema,
  type CreativeEpisode,
  type CreativeEpisodeEvent,
  type EpisodeStatus,
} from "./contracts.js";

const readerTrace=channel("zhiyuan.episode.reader");
/** A rejected audit acknowledgement is not evidence that an external action was rolled back. */
export class EpisodePersistenceError extends Error {
  readonly code: string;
  constructor(cause: unknown) {
    super("Episode persistence failed: " + (cause instanceof Error ? cause.message : String(cause)), { cause });
    this.name = "EpisodePersistenceError";
    const code = (cause as { code?: unknown } | null)?.code;
    this.code = typeof code === "string" ? code : "EPISODE_PERSISTENCE_FAILED";
  }
}

export class CreativeEpisodeStore {
  private reader?:DatabaseSync;
  private schemaReady=false;
  private closed=false;
  private get db():DatabaseSync{
    if(this.closed)throw new Error("Episode store is closed.");
    if(!this.reader){
      const started=readerTrace.hasSubscribers?performance.now():0;
      const db=openEpisodeDatabase(this.path,this.schemaReady);
      try{if(!this.schemaReady)ensureEpisodeSchema(db);}
      catch(error){db.close();throw error;}
      this.reader=db;this.schemaReady=true;
      if(started)readerTrace.publish({start:started,end:performance.now()});
    }
    return this.reader;
  }
  private readonly statements=new Map<string,StatementSync>();
  private prepare(sql:string):StatementSync{
    let stmt=this.statements.get(sql);
    if(!stmt){stmt=this.db.prepare(sql);this.statements.set(sql,stmt);}
    return stmt;
  }
  private readonly writer?:EpisodeWriterLease;
  private async persist<T>(pending:Promise<T>):Promise<T>{
    try{return await pending;}catch(error){throw new EpisodePersistenceError(error);}
  }
  private async persistLifecycle(event:CreativeEpisodeEvent,lifecycle:EpisodeLifecycle):Promise<EpisodeRecord|undefined>{
    const writer=this.writer!;
    try{return await writer.lifecycle(event,lifecycle);}
    catch(cause){
      const error=new EpisodePersistenceError(cause);
      if(error.code!=="EPISODE_WRITE_OUTCOME_UNKNOWN" || "bind" in lifecycle)throw error;
      // Only these receipts have stable causal identity. Do not replay any
      // action, and keep the original unknown outcome if proof is absent.
      if("actionReceipt" in lifecycle && (!["action-started","action-completed","action-output-retained"].includes(event.type)
          || typeof event.payload.actionExecutionId!=="string" || !event.payload.actionExecutionId))throw error;
      try{
        const receipt=await writer.readEpisode(event.episodeId,{
          row:this.eventRow(event),
          useEpisodeWorkId:"finish" in lifecycle||("actionReceipt" in lifecycle&&!lifecycle.preserveEventWorkId),
        });
        if(receipt && ("finish" in lifecycle
          ? receipt.status===lifecycle.finish && receipt.completedAt===event.timestamp
          : receipt.status==="running"))return receipt;
      }catch{
        // Reading the ledger is advisory; it cannot replace the original ambiguity.
      }
      throw error;
    }
  }
  constructor(private readonly path:string,deferReader=false){
    if(!deferReader||path===":memory:")void this.db;
    if(path!==":memory:")this.writer=acquireEpisodeWriter(resolve(path),EPISODE_INSERT_SQL);
  }

  /** Async write-first path. Sync reads open a connection only when required. */
  static forAsyncWrites(path:string):CreativeEpisodeStore{
    return new CreativeEpisodeStore(path,true);
  }

  create(input: CreativeEpisode): CreativeEpisode {
    const episode = CreativeEpisodeSchema.parse(input);
    this.prepare(`
      INSERT INTO creative_episodes (
        episode_id, work_id, profile_id, status, started_at, completed_at, owner_pid
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      episode.id,
      episode.workId,
      episode.profileId,
      episode.status,
      episode.startedAt,
      episode.completedAt,
      process.pid,
    );
    return episode;
  }

  /** Publish the episode and its opening receipt in one durable transaction. */
  start(input:CreativeEpisode,payload:CreativeEpisodeEvent["payload"]):CreativeEpisode{
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const episode=this.create(input);
      this.append({episodeId:episode.id,workId:episode.workId,type:"episode-started",payload},episode.startedAt);
      this.db.exec("COMMIT");
      return episode;
    }catch(error){if(this.db.isTransaction)this.db.exec("ROLLBACK");throw error;}
  }

  async startAsync(input:CreativeEpisode,payload:CreativeEpisodeEvent["payload"],recover=false):Promise<CreativeEpisode>{
    if(!this.writer){if(recover)this.recoverInterruptedEpisodes();return this.start(input,payload);}
    const episode=CreativeEpisodeSchema.parse(input);
    const event=CreativeEpisodeEventSchema.parse({version:HARNESS_VERSION,episodeId:episode.id,workId:episode.workId,type:"episode-started",payload,seq:0,timestamp:episode.startedAt});
    await this.persistLifecycle(event,{create:episode,...(recover?{recover:true}:{})});
    this.schemaReady=true;
    return episode;
  }

  append(
    input: Omit<CreativeEpisodeEvent, "version" | "seq" | "timestamp">,
    timestamp = new Date().toISOString(),
  ): CreativeEpisodeEvent {
    // One SQLite statement owns both sequence allocation and insertion. The
    // write lock spans the subquery and insert, including across connections.
    const event = CreativeEpisodeEventSchema.parse({
      version: HARNESS_VERSION,
      ...input,
      seq: 0,
      timestamp,
    });
    const row=this.prepare(EPISODE_INSERT_SQL).get(...this.eventRow(event)) as {seq:number}|undefined;
    if(!row)throw new Error(`Unknown creative episode: ${event.episodeId}`);
    return {...event,seq:row.seq};
  }

  private eventRow(event:CreativeEpisodeEvent):EpisodeWriteRow{
    return [event.timestamp,event.type,event.workId,event.capabilityId??null,event.actionId??null,JSON.stringify(event.payload),event.episodeId];
  }

  /** Begin opening the dedicated connection while independent async work proceeds. */
  prepareWrites():void{this.writer?.prepare();}

  /** Resolves only after the dedicated writer commits the complete causal group. */
  async appendAsync(input:Omit<CreativeEpisodeEvent,"version"|"seq"|"timestamp">):Promise<void>{
    await this.appendBatchAsync([input]);
  }

  async appendBatchAsync(inputs:readonly Omit<CreativeEpisodeEvent,"version"|"seq"|"timestamp">[]):Promise<void>{
    try{
      if(!this.writer){this.appendBatch(inputs);return;}
      const rows=inputs.map(input=>CreativeEpisodeEventSchema.parse({
        version:HARNESS_VERSION,...input,seq:0,timestamp:new Date().toISOString(),
      }));
      await this.persist(this.writer.append(rows));
      if(rows.length)this.schemaReady=true;
    }catch(error){throw error instanceof EpisodePersistenceError?error:new EpisodePersistenceError(error);}
  }

  /** Read the authoritative binding, optionally bind a new Work, and append the
   * action receipt in the same transaction. No read/ack round trip beforehand. */
  async appendActionAsync(input:Omit<CreativeEpisodeEvent,"version"|"seq"|"timestamp">,bindIfUnbound?:string,preserveEventWorkId?:true):Promise<CreativeEpisode>{
    try{
      const event=CreativeEpisodeEventSchema.parse({version:HARNESS_VERSION,...input,seq:0,timestamp:new Date().toISOString()});
      const binding=bindIfUnbound===undefined?undefined:WorkResourceIdSchema.parse(bindIfUnbound);
      if(this.writer){
        const receipt=await this.persistLifecycle(event,{actionReceipt:true,bindIfUnbound:binding,preserveEventWorkId});
        this.schemaReady=true;
        return CreativeEpisodeSchema.parse({version:HARNESS_VERSION,...receipt});
      }
      this.db.exec("BEGIN IMMEDIATE");
      try{
        const episode=this.requireEpisode(event.episodeId);
        if(episode.status!=="running")throw new Error("Cannot append action receipt to terminal episode: "+episode.id);
        const workId=episode.workId??binding??null;
        if(episode.workId===null&&workId!==null){
          this.prepare("UPDATE creative_episodes SET work_id=? WHERE episode_id=? AND work_id IS NULL AND status='running'").run(workId,episode.id);
          this.append({episodeId:episode.id,workId,type:"episode-work-bound",payload:{}},event.timestamp);
        }
        this.append({episodeId:event.episodeId,workId:preserveEventWorkId?event.workId:workId,type:event.type,capabilityId:event.capabilityId,actionId:event.actionId,payload:event.payload},event.timestamp);
        this.db.exec("COMMIT");
        return {...episode,workId};
      }catch(error){if(this.db.isTransaction)this.db.exec("ROLLBACK");throw error;}
    }catch(error){throw error instanceof EpisodePersistenceError?error:new EpisodePersistenceError(error);}
  }

  /** Atomically record evidence from a single causal boundary. */
  appendBatch(inputs:readonly Omit<CreativeEpisodeEvent,"version"|"seq"|"timestamp">[]):void{
    if(inputs.length===0)return;
    if(inputs.length===1){this.append(inputs[0]!);return;}
    this.db.exec("BEGIN IMMEDIATE");
    try{
      for(const input of inputs)this.append(input);
      this.db.exec("COMMIT");
    }catch(error){
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finish(
    episodeId: string,
    status: Exclude<EpisodeStatus, "running">,
    completedAt = new Date().toISOString(),
  ): CreativeEpisode {
    const id = HarnessIdSchema.parse(episodeId);
    EpisodeStatusSchema.parse(status);
    const result = this.prepare(`
      UPDATE creative_episodes
      SET status = ?, completed_at = ?
      WHERE episode_id = ? AND status = 'running'
    `).run(status, completedAt, id);
    if (Number(result.changes) !== 1) {
      throw new Error(`Creative episode is missing or already terminal: ${id}`);
    }
    return this.requireEpisode(id);
  }

  /** A terminal receipt must not outlive an uncommitted status transition. */
  finishWithEvent(episodeId:string,status:Exclude<EpisodeStatus,"running">,completedAt=new Date().toISOString()):CreativeEpisode{
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const episode=this.finish(episodeId,status,completedAt);
      this.append({episodeId:episode.id,workId:episode.workId,type:`episode-${status}`,payload:{}},completedAt);
      this.db.exec("COMMIT");
      return episode;
    }catch(error){if(this.db.isTransaction)this.db.exec("ROLLBACK");throw error;}
  }

  async finishWithEventAsync(episodeId:string,status:Exclude<EpisodeStatus,"running">,completedAt=new Date().toISOString()):Promise<CreativeEpisode>{
    if(!this.writer)return this.finishWithEvent(episodeId,status,completedAt);
    const id=HarnessIdSchema.parse(episodeId);
    const terminal=EpisodeStatusSchema.exclude(["running"]).parse(status);
    const event=CreativeEpisodeEventSchema.parse({version:HARNESS_VERSION,episodeId:id,workId:null,type:"episode-"+terminal,payload:{},seq:0,timestamp:completedAt});
    const receipt=await this.persistLifecycle(event,{finish:terminal});
    this.schemaReady=true;
    return CreativeEpisodeSchema.parse({version:HARNESS_VERSION,...receipt});
  }

  getEpisode(episodeId: string): CreativeEpisode | undefined {
    const id = HarnessIdSchema.parse(episodeId);
    const row = this.prepare(`
      SELECT episode_id AS id, work_id AS workId, profile_id AS profileId,
             status, started_at AS startedAt, completed_at AS completedAt
      FROM creative_episodes
      WHERE episode_id = ?
    `).get(id) as unknown as Record<string, unknown> | undefined;
    return row ? CreativeEpisodeSchema.parse({ version: HARNESS_VERSION, ...row }) : undefined;
  }

  async requireEpisodeAsync(episodeId:string):Promise<CreativeEpisode>{
    if(!this.writer)return this.requireEpisode(episodeId);
    const id=HarnessIdSchema.parse(episodeId);
    const row=await this.persist(this.writer.readEpisode(id));
    this.schemaReady=true;
    if(!row)throw new Error("Unknown creative episode: "+id);
    return CreativeEpisodeSchema.parse({version:HARNESS_VERSION,...row});
  }

  requireEpisode(episodeId: string): CreativeEpisode {
    const episode = this.getEpisode(episodeId);
    if (!episode) throw new Error(`Unknown creative episode: ${episodeId}`);
    return episode;
  }

  bindWork(
    episodeId: string,
    workId: string,
    timestamp = new Date().toISOString(),
  ): CreativeEpisode {
    const id = HarnessIdSchema.parse(episodeId);
    const boundWorkId = WorkResourceIdSchema.parse(workId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.prepare(`
        SELECT work_id AS workId, status
        FROM creative_episodes
        WHERE episode_id = ?
      `).get(id) as unknown as { readonly workId: string | null; readonly status: EpisodeStatus } | undefined;
      if (!row) throw new Error(`Unknown creative episode: ${id}`);
      if (row.workId !== null && row.workId !== boundWorkId) {
        throw new Error(`Creative episode "${id}" is already bound to Work "${row.workId}"`);
      }
      if (row.workId === boundWorkId) {
        this.db.exec("COMMIT");
        return this.requireEpisode(id);
      }
      if (row.status !== "running") {
        throw new Error(`Cannot bind terminal creative episode: ${id}`);
      }

      const seqRow = this.prepare(
        "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM creative_episode_events WHERE episode_id = ?",
      ).get(id) as unknown as { readonly seq: number };
      const event = CreativeEpisodeEventSchema.parse({
        version: HARNESS_VERSION,
        episodeId: id,
        seq: seqRow.seq,
        timestamp,
        type: "episode-work-bound",
        workId: boundWorkId,
        payload: {},
      });
      this.prepare(`
        UPDATE creative_episodes
        SET work_id = ?
        WHERE episode_id = ? AND work_id IS NULL AND status = 'running'
      `).run(boundWorkId, id);
      this.prepare(`
        INSERT INTO creative_episode_events (
          episode_id, seq, timestamp, type, work_id,
          capability_id, action_id, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.episodeId,
        event.seq,
        event.timestamp,
        event.type,
        event.workId,
        null,
        null,
        JSON.stringify(event.payload),
      );
      this.db.exec("COMMIT");
      return this.requireEpisode(id);
    } catch (error) {
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async bindWorkAsync(episodeId:string,workId:string,timestamp=new Date().toISOString()):Promise<CreativeEpisode>{
    if(!this.writer)return this.bindWork(episodeId,workId,timestamp);
    const id=HarnessIdSchema.parse(episodeId),boundWorkId=WorkResourceIdSchema.parse(workId);
    const event=CreativeEpisodeEventSchema.parse({version:HARNESS_VERSION,episodeId:id,seq:0,timestamp,type:"episode-work-bound",workId:boundWorkId,payload:{}});
    const receipt=await this.persist(this.writer.lifecycle(event,{bind:boundWorkId}));
    this.schemaReady=true;
    return CreativeEpisodeSchema.parse({version:HARNESS_VERSION,...receipt});
  }

  listEpisodes(options: {
    readonly workId?: string;
    readonly profileId?: string;
    readonly status?: EpisodeStatus;
    readonly limit?: number;
  } = {}): CreativeEpisode[] {
    const workId = options.workId === undefined ? null : WorkResourceIdSchema.parse(options.workId);
    const profileId = options.profileId === undefined ? null : HarnessIdSchema.parse(options.profileId);
    const status = options.status === undefined ? null : EpisodeStatusSchema.parse(options.status);
    const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
    const predicates:string[]=[];
    const values:(string|number)[]=[];
    if(workId!==null){
      predicates.push(`(work_id = ? OR EXISTS (
        SELECT 1 FROM creative_episode_events e WHERE e.episode_id=creative_episodes.episode_id
          AND (e.work_id=? OR (e.type='action-started' AND (
            json_extract(e.payload_json,'$.parameters.workId')=?
            OR json_extract(e.payload_json,'$.parameters.projectId')=?
            OR json_extract(e.payload_json,'$.parameters.bookId')=?
          )))
      ))`);
      values.push(workId,workId,workId,workId,workId);
    }
    if(profileId!==null){predicates.push("profile_id=?");values.push(profileId);}
    if(status!==null){predicates.push("status=?");values.push(status);}
    const rows=this.prepare(`
      SELECT episode_id AS id, work_id AS workId, profile_id AS profileId,
             status, started_at AS startedAt, completed_at AS completedAt
      FROM creative_episodes
      ${predicates.length?"WHERE "+predicates.join(" AND "):""}
      ORDER BY started_at DESC,episode_id DESC LIMIT ?
    `).all(...values,limit) as unknown as ReadonlyArray<Record<string,unknown>>;
    return rows.map((row) => CreativeEpisodeSchema.parse({ version: HARNESS_VERSION, ...row }));
  }

  listEvents(episodeId: string, type?: string): CreativeEpisodeEvent[] {
    const id = HarnessIdSchema.parse(episodeId);
    return this.readEvents(
      `WHERE episode_id = ?${type === undefined ? "" : " AND type = ?"} ORDER BY seq ASC`,
      [id,...(type===undefined?[]:[HarnessIdSchema.parse(type)])],
    );
  }

  /** Read a bounded page in primary-key order, without OFFSET or a total-count scan. */
  listEventPage(episodeId:string,after=-1,limit=100):{events:CreativeEpisodeEvent[];nextAfter:number|null}{
    const id=HarnessIdSchema.parse(episodeId);
    if(!Number.isSafeInteger(after)||after< -1||!Number.isSafeInteger(limit)||limit<1||limit>500)
      throw new RangeError("Invalid episode event cursor or page size.");
    const events=this.readEvents("WHERE episode_id=? AND seq>? ORDER BY seq ASC LIMIT ?",[id,after,limit+1]);
    const hasMore=events.length>limit;
    if(hasMore)events.pop();
    return {events,nextAfter:hasMore?events.at(-1)!.seq:null};
  }

  /** List headers without selecting, reconstructing or serializing payloads. */
  listEventHeaders(episodeId:string,after=-1,limit=100):{events:Array<{seq:number;type:string}>;nextAfter:number|null}{
    const id=HarnessIdSchema.parse(episodeId);
    if(!Number.isSafeInteger(after)||after< -1||!Number.isSafeInteger(limit)||limit<1||limit>500)
      throw new RangeError("Invalid episode event cursor or page size.");
    const events=this.prepare("SELECT seq,type FROM creative_episode_events WHERE episode_id=? AND seq>? ORDER BY seq ASC LIMIT ?").all(id,after,limit+1) as Array<{seq:number;type:string}>;
    const hasMore=events.length>limit;
    if(hasMore)events.pop();
    return {events,nextAfter:hasMore?events.at(-1)!.seq:null};
  }

  getEvent(episodeId:string,seq:number):CreativeEpisodeEvent|undefined{
    const id=HarnessIdSchema.parse(episodeId);
    if(!Number.isSafeInteger(seq)||seq<0)throw new RangeError("Invalid episode event sequence.");
    return this.readEvents("WHERE episode_id=? AND seq=?",[id,seq])[0];
  }

  private readEvents(clause:string,values:(string|number)[]):CreativeEpisodeEvent[]{
    const stmt=this.prepare(`
      SELECT episode_id,seq,timestamp,type,work_id,capability_id,action_id,payload_json,
        CASE WHEN type IN ('model-call-started','model-call-completed') THEN EXISTS(
          SELECT 1 FROM creative_episode_audit_encoding a WHERE a.episode_id=creative_episode_events.episode_id AND a.seq=creative_episode_events.seq
        ) ELSE 0 END
      FROM creative_episode_events ${clause}
    `);
    stmt.setReturnArrays(true);
    type EventRow=[string,number,string,string,string|null,string|null,string|null,string,number];
    const rows=stmt.all(...values) as unknown as EventRow[];
    const verified=new Map<string,string>();
    let verifiedBytes=0;
    return rows.map(([episodeId,seq,timestamp,type,workId,capabilityId,actionId,payloadJson,encoded])=>CreativeEpisodeEventSchema.parse({
      version:HARNESS_VERSION,episodeId,seq,timestamp,type,workId,
      ...(typeof capabilityId==="string"?{capabilityId}:{}),
      ...(typeof actionId==="string"?{actionId}:{}),
      payload:encoded?decodeAudit(payloadJson,id=>{
        const cached=verified.get(id);
        if(cached!==undefined){
          if(!this.prepare("SELECT 1 FROM creative_episode_audit_refs WHERE episode_id=? AND seq=? AND fragment_id=?").get(episodeId,seq,id))
            throw new Error("Missing audit fragment: "+id);
          return cached;
        }
        const fragment=this.prepare("SELECT f.json FROM creative_episode_audit_refs r JOIN creative_episode_audit_fragments f ON f.id=r.fragment_id WHERE r.episode_id=? AND r.seq=? AND r.fragment_id=?").get(episodeId,seq,id) as {json:string}|undefined;
        if(!fragment)throw new Error("Missing audit fragment: "+id);
        const text=verifyAuditFragment(id,fragment.json);
        const bytes=text.length*2+128;
        if(verifiedBytes+bytes<=16*1024*1024){verified.set(id,text);verifiedBytes+=bytes;}
        return text;
      }):JSON.parse(payloadJson),
    }));

  }

  recoverInterruptedEpisodes(
    completedAt = new Date().toISOString(),
    reason = "studio-process-restarted",
  ): number {
    return recoverEpisodeOwners(this.db,completedAt,reason);
  }

  async recoverInterruptedEpisodesAsync(completedAt=new Date().toISOString(),reason="studio-process-restarted"):Promise<number>{
    if(!this.writer)return this.recoverInterruptedEpisodes(completedAt,reason);
    const recovered=await this.persist(this.writer.recover(completedAt,reason));
    this.schemaReady=true;
    return recovered;
  }

  async closeAsync():Promise<void>{
    // Leave the last WAL checkpoint to the dedicated writer connection.
    const closeReader=()=>{if(this.closed)return;this.closed=true;this.statements.clear();this.reader?.close();this.reader=undefined;};
    if(this.writer)await this.writer.closeAsync(closeReader);
    else closeReader();
  }

  close(): void {
    this.writer?.close();
    if(this.closed)return;
    this.closed=true;
    this.reader?.close();this.reader=undefined;
    this.statements.clear();
  }
}
