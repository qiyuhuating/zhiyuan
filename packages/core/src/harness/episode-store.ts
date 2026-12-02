import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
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

function isLiveProcess(pid: number): boolean {
  if(pid===process.pid)return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class CreativeEpisodeStore {
  private readonly db: DatabaseSync;
  private readonly statements=new Map<string,StatementSync>();
  private prepare(sql:string):StatementSync{
    let stmt=this.statements.get(sql);
    if(!stmt){stmt=this.db.prepare(sql);this.statements.set(sql,stmt);}
    return stmt;
  }
  private readonly insertEvent: StatementSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    // Long tool loops append request snapshots. Checkpoint every 4096 pages
    // (16 MiB with 4 KiB pages) without changing commit synchronization.
    this.db.exec("PRAGMA wal_autocheckpoint = 4096");
    this.db.exec("PRAGMA foreign_keys = ON");
    try {
      this.initializeSchema();
      const columns = this.prepare("PRAGMA table_info(creative_episodes)").all();
      if (!columns.some(column => column.name === "owner_pid")) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (!this.prepare("PRAGMA table_info(creative_episodes)").all().some(column => column.name === "owner_pid")) {
            this.db.exec("ALTER TABLE creative_episodes ADD COLUMN owner_pid INTEGER");
          }
          this.db.exec("COMMIT");
        } catch (error) {
          if(this.db.isTransaction)this.db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.insertEvent = this.prepare(`
      INSERT INTO creative_episode_events (
        episode_id, seq, timestamp, type, work_id, capability_id, action_id, payload_json
      )
      VALUES (?, (SELECT COALESCE(MAX(seq), -1) + 1 FROM creative_episode_events WHERE episode_id = ?),
              ?, ?, ?, ?, ?, ?)
      RETURNING seq
    `);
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
    // VALUES avoids staging the whole payload in a temporary table when the
    // sequence subquery reads from the same table we are appending to.
    try {
      const row = this.insertEvent.get(
        event.episodeId,
        event.episodeId,
        event.timestamp,
        event.type,
        event.workId,
        event.capabilityId ?? null,
        event.actionId ?? null,
        JSON.stringify(event.payload),
      ) as {seq:number} | undefined;
      if (!row) throw new Error("Creative episode event was not inserted");
      return {...event,seq:row.seq};
    } catch (error) {
      // SQLITE_CONSTRAINT_FOREIGNKEY. The event belongs to exactly one parent.
      if (error instanceof Error && "errcode" in error && error.errcode === 787) {
        throw new Error(`Unknown creative episode: ${event.episodeId}`, {cause:error});
      }
      throw error;
    }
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
    const stmt=this.prepare(`
      SELECT episode_id,seq,timestamp,type,work_id,capability_id,action_id,payload_json
      FROM creative_episode_events
      WHERE episode_id = ?${type === undefined ? "" : " AND type = ?"}
      ORDER BY seq ASC
    `);
    stmt.setReturnArrays(true);
    type EventRow=[string,number,string,string,string|null,string|null,string|null,string];
    const rows=stmt.all(id,...(type===undefined?[]:[HarnessIdSchema.parse(type)])) as unknown as EventRow[];
    return rows.map(([episodeId,seq,timestamp,type,workId,capabilityId,actionId,payloadJson])=>CreativeEpisodeEventSchema.parse({
      version:HARNESS_VERSION,episodeId,seq,timestamp,type,workId,
      ...(typeof capabilityId==="string"?{capabilityId}:{}),
      ...(typeof actionId==="string"?{actionId}:{}),
      payload:JSON.parse(payloadJson),
    }));

  }

  recoverInterruptedEpisodes(
    completedAt = new Date().toISOString(),
    reason = "studio-process-restarted",
  ): number {
    // Do not contend with active writers when every running episode has a live owner.
    const running=this.prepare(`
      SELECT episode_id AS episodeId, work_id AS workId, owner_pid AS ownerPid
      FROM creative_episodes WHERE status = 'running' ORDER BY started_at ASC, episode_id ASC
    `);
    type Running={readonly episodeId:string;readonly workId:string|null;readonly ownerPid:number|null};
    const candidates=(running.all() as unknown as Running[]).filter(row=>!row.ownerPid||!isLiveProcess(row.ownerPid));
    if(!candidates.length)return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck the candidate under the write lock; another connection may have recovered it.
      const current=this.prepare(`SELECT episode_id AS episodeId,work_id AS workId,owner_pid AS ownerPid FROM creative_episodes WHERE episode_id=? AND status='running'`);
      const rows=candidates.flatMap(candidate=>{const row=current.get(candidate.episodeId) as Running|undefined;return row?[row]:[];});
      let recovered = 0;
      for (const row of rows) {
        if (row.ownerPid && isLiveProcess(row.ownerPid)) continue;
        const seqRow = this.prepare(
          "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM creative_episode_events WHERE episode_id = ?",
        ).get(row.episodeId) as unknown as { readonly seq: number };
        const event = CreativeEpisodeEventSchema.parse({
          version: HARNESS_VERSION,
          episodeId: row.episodeId,
          seq: seqRow.seq,
          timestamp: completedAt,
          type: "episode-failed",
          workId: row.workId,
          payload: { reason },
        });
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
        this.prepare(`
          UPDATE creative_episodes
          SET status = 'failed', completed_at = ?
          WHERE episode_id = ? AND status = 'running'
        `).run(completedAt, row.episodeId);
        recovered++;
      }
      this.db.exec("COMMIT");
      return recovered;
    } catch (error) {
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
    this.statements.clear();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS creative_episodes (
        episode_id TEXT PRIMARY KEY,
        work_id TEXT,
        profile_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        owner_pid INTEGER
      );

      CREATE TABLE IF NOT EXISTS creative_episode_events (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        work_id TEXT,
        capability_id TEXT,
        action_id TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (episode_id, seq),
        FOREIGN KEY (episode_id) REFERENCES creative_episodes(episode_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_creative_episodes_recent ON creative_episodes(started_at DESC,episode_id DESC);
      CREATE INDEX IF NOT EXISTS idx_creative_episode_events_type
        ON creative_episode_events(type);
      CREATE INDEX IF NOT EXISTS idx_creative_episodes_work
        ON creative_episodes(work_id, started_at);
      CREATE INDEX IF NOT EXISTS creative_episode_event_work ON creative_episode_events(work_id, episode_id);
    `);
  }
}