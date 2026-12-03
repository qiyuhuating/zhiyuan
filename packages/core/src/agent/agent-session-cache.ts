import { certifiedAuditMessage, type AuditMessageProjection } from "../harness/audit-message-projection.js";
import { TurnArtifactDeliveries, type TurnCompletion } from "./turn-completion.js";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { type HarnessContextWindow } from "../harness/agent-context.js";
import { type RecoveryIndex } from "../interaction/transcript-recovery-index.js";
import { type SessionKind } from "../interaction/session.js";
import { type ActivatedSkillGuidance } from "./skill-tool.js";
import { CreativeHarnessRuntime, type AgentExecutionMode, type HarnessEpisodeHandle } from "../harness/runtime.js";
import { CreativeEpisodeStore, type EpisodePersistenceError } from "../harness/episode-store.js";
import { type AgentSessionConfig, type AgentWorkTransition } from "./agent-session-contracts.js";

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------
export interface CachedAgent {
  turnCompletion?: TurnCompletion;
  activeActions: number;
  hasDelivery: boolean;
  deliveryFailed: boolean;
  actionPersistenceError?: EpisodePersistenceError;
  artifactDeliveries: TurnArtifactDeliveries;
  pendingWorkTransition?: AgentWorkTransition;
  completedPlayScene?: string;
  agent: Agent;
  historyWindow: HarnessContextWindow;
  auditProjection: AuditMessageProjection;
  recoveryIndex?: RecoveryIndex;
  recoveryIndexDisabled?: boolean;
  recoveryIdentity: string;
  canReadArchives: boolean;
  historyScope: "full" | "window";
  fullHistoryFromDisk: boolean;
  persistedObservations: WeakSet<AgentMessage>;
  sessionId: string;
  projectRoot: string;
  bookId: string | null;
  sessionKind: SessionKind;
  profileId: string;
  workId: string | null;
  actionSource: NonNullable<AgentSessionConfig["actionSource"]>;
  requestedIntent: AgentSessionConfig["requestedIntent"];
  proposalAction: AgentSessionConfig["proposalAction"];
  actionPayloadKey: string;
  skillResolutionKey: string;
  turnSkills: Map<string, ActivatedSkillGuidance>;
  harnessRuntime: CreativeHarnessRuntime;
  episodeStore: CreativeEpisodeStore;
  currentEpisode: HarnessEpisodeHandle | null;
  playWorldExists: boolean;
  language: string;
  modelIdentity: string;
  apiKey: string | undefined;
  allowSystemFileRead: boolean;
  backgroundTaskContext: string | undefined;
  suppressProductionTools: boolean;
  executionMode: AgentExecutionMode;
  currentAttachmentPaths: string[];
  lastCommittedSeq: number;
  transcriptFingerprint?: string;
  historyBytes: number;
  lastActive: number;
}

export const agentCache = new Map<string, CachedAgent>();

const agentSessionQueues = new Map<string, Promise<void>>();

export function removeCachedAgent(key: string): boolean {
  const entry = agentCache.get(key);
  if (!entry || entry.currentEpisode) return false;
  entry.episodeStore.close();
  return agentCache.delete(key);
}

/** Internal callers await disposal, avoiding Atomics.wait on the event loop. */
export async function removeCachedAgentAsync(key:string):Promise<boolean>{
  const entry=agentCache.get(key);
  if(!entry||entry.currentEpisode)return false;
  agentCache.delete(key);
  await entry.episodeStore.closeAsync();
  return true;
}

/** TTL for cached agents: 5 minutes. */
const CACHE_TTL_MS = 5 * 60 * 1000;

const MAX_IDLE_AGENTS = 16;

const MAX_CACHED_MESSAGES = 512;

const MAX_IDLE_HISTORY_BYTES = 32 * 1024 * 1024;

async function trimIdleAgents():Promise<void>{
  const idle=[...agentCache].filter(([key,entry])=>entry.currentEpisode===null&&!agentSessionQueues.has(key));
  const retained:typeof idle=[];
  for(const [key,entry] of idle){
    if(entry.agent.state.messages.length<=MAX_CACHED_MESSAGES&&entry.historyBytes<=MAX_IDLE_HISTORY_BYTES)retained.push([key,entry]);
    else if(agentCache.get(key)===entry&&!agentSessionQueues.has(key))await removeCachedAgentAsync(key);
  }
  retained.sort((a,b)=>a[1].lastActive-b[1].lastActive);
  let remaining = retained.length;
  let bytes = retained.reduce((sum, [, entry]) => sum + entry.historyBytes, 0);
  for (const [key, entry] of retained) {
    if (remaining <= MAX_IDLE_AGENTS && bytes <= MAX_IDLE_HISTORY_BYTES) break;
    if (agentCache.get(key)===entry&&!agentSessionQueues.has(key)&&await removeCachedAgentAsync(key)) {
      remaining--;
      bytes -= entry.historyBytes;
    }
  }
}

/** Cleanup interval handle (lazy-started). */
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

export function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of agentCache) {
      if (entry.currentEpisode === null && !agentSessionQueues.has(id) && now - entry.lastActive > CACHE_TTL_MS) {
        void removeCachedAgentAsync(id).catch(error=>process.emitWarning("Agent cache disposal failed: "+String(error)));
      }
    }
    // Stop the timer when nothing left to watch.
    if (agentCache.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }, 60_000); // run every 60 s
  // Allow the process to exit even if this timer is alive.
  if (cleanupTimer && typeof cleanupTimer === "object" && "unref" in cleanupTimer) {
    cleanupTimer.unref();
  }
}

function sessionQueueKey(projectRoot: string, sessionId: string): string {
  return `${projectRoot}\0${sessionId}`;
}

export function agentCacheKey(projectRoot: string, sessionId: string): string {
  return sessionQueueKey(projectRoot, sessionId);
}

/** The cache limit is advisory, so stop at its bound rather than encoding an
 * unbounded history into a second monolithic string. Never cache mutable graphs. */
function retainedHistoryBytes(messages:readonly AgentMessage[]):number{
  if(messages.length>MAX_CACHED_MESSAGES)return Infinity;
  let bytes=2+Math.max(0,messages.length-1);
  for(const message of messages){
    const json=certifiedAuditMessage(message)??JSON.stringify(message)??"null";
    bytes+=Buffer.byteLength(json);
    if(bytes>MAX_IDLE_HISTORY_BYTES)return Infinity;
  }
  return bytes;
}

export async function runInAgentSessionQueue<T>(
  projectRoot: string,
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = sessionQueueKey(projectRoot, sessionId);
  const previous = agentSessionQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => gate);
  agentSessionQueues.set(key, queued);

  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    // Account for the retained window, not the authoritative disk history.
    const entry = agentCache.get(key);
    if (entry) {
      try {
        entry.auditProjection.retain(entry.agent.state.messages);
        entry.historyBytes = retainedHistoryBytes(entry.agent.state.messages);
      } catch {
        entry.historyBytes = Infinity;
      }
      entry.lastActive = Date.now();
    }
    release();
    if (agentSessionQueues.get(key) === queued) {
      agentSessionQueues.delete(key);
      await trimIdleAgents();
    }
  }
}

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------

/** Manually evict a cached Agent session. */
export function evictAgentCache(sessionId: string): boolean {
  let deleted = removeCachedAgent(sessionId);
  for (const [key, entry] of agentCache) {
    if (entry.sessionId !== sessionId) continue;
    deleted = removeCachedAgent(key) || deleted;
  }
  return deleted;
}

/** Abort an active cached pi-agent session and evict it from cache. */
export function abortAgentSession(projectRoot: string, sessionId: string): boolean {
  let aborted = false;
  for (const [key, entry] of agentCache) {
    if (entry.projectRoot !== projectRoot || entry.sessionId !== sessionId) continue;
    entry.agent.abort();
    entry.agent.clearAllQueues?.();
    if (entry.currentEpisode === null) removeCachedAgent(key);
    aborted = true;
  }
  return aborted;
}
