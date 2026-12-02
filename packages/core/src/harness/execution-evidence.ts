import type {WorkProfile, WorkManifest} from "./contracts.js";
import { AsyncLocalStorage } from "node:async_hooks";

export type EvidenceEntry = readonly [type:string,payload:Record<string,unknown>];
export type ExecutionEvidenceSink = ((type: string, payload: Record<string, unknown>) => void) & {
  batch?:(entries:readonly EvidenceEntry[])=>void;
  writeAsync?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
  batchAsync?:(entries:readonly EvidenceEntry[])=>Promise<void>;
};
const storage = new AsyncLocalStorage<{sink: ExecutionEvidenceSink; profile?: WorkProfile; work?: WorkManifest | null; baselineWork?: WorkManifest | null; authorRequest?: string}>();
export function withExecutionEvidence<T>(sink: ExecutionEvidenceSink, task: () => T, profile?: WorkProfile, work?: WorkManifest | null, authorRequest?: string, baselineWork?: WorkManifest | null): T {
  const parent = storage.getStore();
  const selectedWork = work === undefined ? parent?.work : work;
  return storage.run({sink, profile: profile ?? parent?.profile, work: selectedWork,
    baselineWork: baselineWork === undefined ? parent?.baselineWork === undefined ? selectedWork : parent.baselineWork : baselineWork,
    authorRequest: authorRequest === undefined ? parent?.authorRequest : authorRequest}, task);
}
export function recordExecutionEvidence(type: string, payload: Record<string, unknown>): void {
  storage.getStore()?.sink(type, payload);
}

/** All entries describe the same causal boundary; durable sinks may commit once. */
export function recordExecutionEvidenceBatch(entries:readonly EvidenceEntry[]):void{
  const sink=storage.getStore()?.sink;
  if(sink?.batch)sink.batch(entries);
  else if(sink)for(const [type,payload] of entries)sink(type,payload);
}

/** Await durable evidence at asynchronous causal boundaries. */
export async function recordExecutionEvidenceAsync(type:string,payload:Record<string,unknown>):Promise<void>{
  const sink=storage.getStore()?.sink;
  if(sink?.writeAsync)await sink.writeAsync(type,payload);
  else sink?.(type,payload);
}

export async function recordExecutionEvidenceBatchAsync(entries:readonly EvidenceEntry[]):Promise<void>{
  const sink=storage.getStore()?.sink;
  if(sink?.batchAsync)await sink.batchAsync(entries);
  else if(sink?.batch)sink.batch(entries);
  else if(sink)for(const [type,payload] of entries)sink(type,payload);
}

export function currentExecutionProfile(): WorkProfile | undefined { return storage.getStore()?.profile; }
export function currentExecutionWork(): WorkManifest | null { return storage.getStore()?.work ?? null; }
/** The current user's request, independent of an agent's task paraphrase. */
export function currentExecutionAuthorRequest(): string | undefined { return storage.getStore()?.authorRequest; }
/** The episode's initial Work snapshot remains stable while actions update current work. */
export function currentExecutionBaselineWork(): WorkManifest | null | undefined { return storage.getStore()?.baselineWork; }
export function updateExecutionWork(work: WorkManifest): void { const context=storage.getStore();if(context)context.work=work; }
