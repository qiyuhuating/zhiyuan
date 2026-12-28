import {mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {isSafeBookId} from "../utils/book-id.ts";

export const EPISODE_INSERT_SQL=`
      INSERT INTO creative_episode_events (
        episode_id, seq, timestamp, type, work_id, capability_id, action_id, payload_json
      )
      SELECT episode_id, (SELECT COALESCE(MAX(seq), -1) + 1 FROM creative_episode_events WHERE episode_id = creative_episodes.episode_id),
             ?, ?, ?, ?, ?, ?
      FROM creative_episodes WHERE episode_id = ?
      RETURNING seq
    `;

export function openEpisodeDatabase(path:string,ready=false):DatabaseSync {
  if(path!==":memory:"&&!ready)mkdirSync(dirname(path),{recursive:true});
  const db=new DatabaseSync(path);
  try{
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    if(!ready)db.exec("PRAGMA journal_mode=WAL");
    return db;
  }catch(error){db.close();throw error;}
}

/** Run migrations inside the caller's transaction when one is already active. */
export function ensureEpisodeSchema(db:DatabaseSync):void {
  const schema=db.prepare(`SELECT count(*) AS present FROM sqlite_schema WHERE name IN (
    'creative_episodes','creative_episode_events','creative_episode_audit_fragments',
    'creative_episode_audit_encoding','creative_episode_audit_refs',
    'idx_creative_episodes_recent','idx_creative_episode_events_type',
    'idx_creative_episodes_work','creative_episode_event_work','idx_creative_episodes_running'
  )`).get() as {present:number};
  const hasOwner=()=>db.prepare("PRAGMA table_info(creative_episodes)").all().some(column=>column.name==="owner_pid");
  if(schema.present===10&&hasOwner())return;
  const ownsTransaction=!db.isTransaction;
  if(ownsTransaction)db.exec("BEGIN IMMEDIATE");
  try{
    db.exec(`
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

      CREATE TABLE IF NOT EXISTS creative_episode_audit_fragments (
        id TEXT PRIMARY KEY,json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS creative_episode_audit_encoding (
        episode_id TEXT NOT NULL,seq INTEGER NOT NULL,
        PRIMARY KEY(episode_id,seq),
        FOREIGN KEY(episode_id,seq) REFERENCES creative_episode_events(episode_id,seq) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS creative_episode_audit_refs (
        episode_id TEXT NOT NULL,seq INTEGER NOT NULL,fragment_id TEXT NOT NULL,
        PRIMARY KEY(episode_id,seq,fragment_id),
        FOREIGN KEY(episode_id,seq) REFERENCES creative_episode_audit_encoding(episode_id,seq) ON DELETE CASCADE,
        FOREIGN KEY(fragment_id) REFERENCES creative_episode_audit_fragments(id)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_creative_episodes_recent ON creative_episodes(started_at DESC,episode_id DESC);
      CREATE INDEX IF NOT EXISTS idx_creative_episode_events_type
        ON creative_episode_events(type);
      CREATE INDEX IF NOT EXISTS idx_creative_episodes_work
        ON creative_episodes(work_id, started_at);
      CREATE INDEX IF NOT EXISTS creative_episode_event_work ON creative_episode_events(work_id, episode_id);
      CREATE INDEX IF NOT EXISTS idx_creative_episodes_running ON creative_episodes(started_at,episode_id) WHERE status = 'running';
    `);
    if(!hasOwner())db.exec("ALTER TABLE creative_episodes ADD COLUMN owner_pid INTEGER");
    if(ownsTransaction)db.exec("COMMIT");
  }catch(error){
    if(ownsTransaction&&db.isTransaction)db.exec("ROLLBACK");
    throw error;
  }
}

type Running={episodeId:string;workId:string|null;ownerPid:number|null};
function isLiveProcess(pid:number):boolean {
  if(pid===process.pid)return true;
  try{process.kill(pid,0);return true;}
  catch(error){return (error as NodeJS.ErrnoException).code!=="ESRCH";}
}

/** Recover dead owners under the same write lock as the opening receipt. */
export function recoverEpisodeOwners(db:DatabaseSync,completedAt:string,reason:string):number {
  const candidates=(db.prepare("SELECT episode_id AS episodeId,work_id AS workId,owner_pid AS ownerPid FROM creative_episodes WHERE status='running' AND (owner_pid IS NULL OR owner_pid<>?) ORDER BY started_at ASC,episode_id ASC").all(process.pid) as unknown as Running[]).filter(row=>!row.ownerPid||!isLiveProcess(row.ownerPid));
  if(!candidates.length)return 0;
  const ownsTransaction=!db.isTransaction;
  if(ownsTransaction)db.exec("BEGIN IMMEDIATE");
  try{
    const current=db.prepare("SELECT episode_id AS episodeId,work_id AS workId,owner_pid AS ownerPid FROM creative_episodes WHERE episode_id=? AND status='running'");
    const insert=db.prepare(EPISODE_INSERT_SQL);
    const finish=db.prepare("UPDATE creative_episodes SET status='failed',completed_at=? WHERE episode_id=? AND status='running'");
    let recovered=0;
    const payload=JSON.stringify({reason});
    for(const candidate of candidates){
      const row=current.get(candidate.episodeId) as Running|undefined;
      if(!row||(row.ownerPid&&isLiveProcess(row.ownerPid)))continue;
      // Match the persisted event identity constraints without importing Zod into the worker.
      if(typeof row.episodeId!=="string"||row.episodeId.length>128||!/^[a-z0-9][a-z0-9._-]*$/i.test(row.episodeId)
        ||(row.workId!==null&&!isSafeBookId(row.workId))||typeof completedAt!=="string"||!completedAt.length)
        throw new Error("Invalid interrupted episode: "+row.episodeId);
      const receipt=insert.get(completedAt,"episode-failed",row.workId,null,null,payload,row.episodeId) as {seq:number}|undefined;
      if(!receipt||!Number.isSafeInteger(receipt.seq)||receipt.seq<0)throw new Error("Cannot persist recovery receipt: "+row.episodeId);
      finish.run(completedAt,row.episodeId);
      recovered++;
    }
    if(ownsTransaction)db.exec("COMMIT");
    return recovered;
  }catch(error){
    if(ownsTransaction&&db.isTransaction)db.exec("ROLLBACK");
    throw error;
  }
}
