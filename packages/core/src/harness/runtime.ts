import { projectRuntimeAdmission } from "../pipeline/runtime-admission.js";
import { performance } from "node:perf_hooks";
import { withWorkMutationScope, runInWorkMutationQueue } from "../utils/work-mutation-scope.js";
import { StateManager } from "../state/manager.js";
import { withExecutionEvidence, type EvidenceEntry } from "./execution-evidence.js";
import { actionFailureFacts } from "./action-observation.js";
import { randomUUID } from "node:crypto";
import {
  HARNESS_VERSION,
  type ActionResult,
  type CreativeEpisode,
  type WorkManifest,
  type WorkProfile,
} from "./contracts.js";
import {
  CapabilityRegistry,
  type CapabilityAction,
  type CapabilityExecutionContext,
} from "./capability-registry.js";
import { CreativeEpisodeStore, EpisodePersistenceError } from "./episode-store.js";
import { WorkProfileRegistry } from "./profile-registry.js";
import type { GoalInputVersion } from "./goal-store.js";
import { loadWorkManifest } from "./work-store.js";
import { verifyArtifactRevision } from "./artifact-reader.js";

export type ActionRequestSource = "agent" | "explicit";
export type AgentExecutionMode = "chat" | "plan";
type EpisodeMode = AgentExecutionMode | "goal";


export interface HarnessEpisodeHandle {
  readonly episode: CreativeEpisode;
  readonly mode: EpisodeMode;
  readonly profile: WorkProfile;
  readonly work: WorkManifest | null;
  readonly authorRequest?: string;
  readonly baselineWork?: WorkManifest | null;
}

export class ActionConfirmationRequiredError extends Error {
  constructor(
    readonly capabilityId: string,
    readonly actionId: string,
    readonly risk: CapabilityAction["risk"],
  ) {
    super(`Action requires confirmation: ${capabilityId}.${actionId}`);
    this.name = "ActionConfirmationRequiredError";
  }
}

class ActionEffectUnconfirmedError extends EpisodePersistenceError {
  override readonly code="ACTION_EFFECT_UNCONFIRMED";
}

export class CreativeHarnessRuntime {
  constructor(
    readonly projectRoot: string,
    readonly capabilities: CapabilityRegistry,
    readonly profiles: WorkProfileRegistry,
    readonly episodes: CreativeEpisodeStore,
  ) {}

  private prepareEpisode(input: {
    readonly profileId: string;
    readonly mode?: EpisodeMode;
    readonly work?: WorkManifest | null;
    readonly episodeId?: string;
    readonly startedAt?: string;
    readonly authorRequest?: string;
    readonly baselineWork?: WorkManifest | null;
  }) {
    const profile = this.profiles.require(input.profileId);
    const work = input.work ?? null;
    if (work && work.profileId !== profile.id) {
      throw new Error(`Work "${work.id}" uses profile "${work.profileId}", not "${profile.id}"`);
    }
    const episode: CreativeEpisode = {
      version: HARNESS_VERSION,
      id: input.episodeId ?? `episode-${randomUUID()}`,
      workId: work?.id ?? null,
      profileId: profile.id,
      status: "running",
      startedAt: input.startedAt ?? new Date().toISOString(),
      completedAt: null,
    };
    const payload = { profileId: profile.id, mode: input.mode ?? "chat", ...(input.authorRequest ? {authorRequest:input.authorRequest} : {}),
      baseline: (input.baselineWork === undefined ? work : input.baselineWork)?.artifacts.map(a=>({artifactId:a.id,revisionId:a.currentRevisionId})) ?? null };
    const handle: HarnessEpisodeHandle = { episode, profile, work, mode: input.mode ?? "chat", authorRequest: input.authorRequest, baselineWork: input.baselineWork === undefined ? work : input.baselineWork };
    return {handle,payload};
  }

  startEpisode(input: Parameters<CreativeHarnessRuntime["prepareEpisode"]>[0]): HarnessEpisodeHandle {
    const {handle,payload}=this.prepareEpisode(input);
    this.episodes.recoverInterruptedEpisodes();
    return {...handle,episode:this.episodes.start(handle.episode,payload)};
  }

  async startEpisodeAsync(input: Parameters<CreativeHarnessRuntime["prepareEpisode"]>[0]): Promise<HarnessEpisodeHandle> {
    const {handle,payload}=this.prepareEpisode(input);
    return {...handle,episode:await this.episodes.startAsync(handle.episode,payload,true)};
  }

  async executeAction(input: {
    readonly handle: HarnessEpisodeHandle;
    readonly capabilityId: string;
    readonly actionId: string;
    readonly parameters: unknown;
    readonly source: ActionRequestSource;
    readonly confirmed?: boolean;
    readonly expectedInputs?: ReadonlyArray<GoalInputVersion>;
    readonly signal?: AbortSignal;
    readonly onUpdate?: (partialResult: unknown) => void;
  }): Promise<ActionResult> {
    const { capability, action } = this.capabilities.resolve(input.capabilityId, input.actionId);
    if (!input.handle.profile.capabilityIds.includes(capability.id)) {
      throw new Error(`Profile "${input.handle.profile.id}" cannot use capability "${capability.id}"`);
    }
    if (input.handle.mode === "plan" && action.risk !== "read") {
      await this.episodes.appendAsync({
        episodeId: input.handle.episode.id, workId: input.handle.episode.workId,
        type: "action-confirmation-required", capabilityId: capability.id, actionId: action.id,
        payload: { risk: action.risk, source: input.source, mode: "plan" },
      });
      throw Object.assign(new Error("Plan mode permits read-only capabilities. Approve a plan and switch to execution before modifying a Work."), { code: "PLAN_MODE_READ_ONLY" });
    }
    if (!isActionAuthorized(input.handle.profile, action, input.source, input.confirmed === true)) {
      await this.episodes.appendAsync({
        episodeId: input.handle.episode.id,
        workId: input.handle.episode.workId,
        type: "action-confirmation-required",
        capabilityId: capability.id,
        actionId: action.id,
        payload: { risk: action.risk, source: input.source },
      });
      throw new ActionConfirmationRequiredError(capability.id, action.id, action.risk);
    }
    const actionExecutionId = `action-${randomUUID()}`;
    let actionWorkId = input.handle.episode.workId;
    let invoked=false;
    try {
      const invoke = async () => {
        if (input.signal?.aborted) throw input.signal.reason;
        if (input.expectedInputs?.length) await assertGoalInputVersions(this.projectRoot, input.expectedInputs);
        input.signal?.throwIfAborted();
        const started = await this.episodes.appendActionAsync({
          episodeId: input.handle.episode.id,
          workId: input.handle.episode.workId,
          type: "action-started",
          capabilityId: capability.id,
          actionId: action.id,
          payload: { actionExecutionId, risk: action.risk, source: input.source, parameters: input.parameters },
        });
        actionWorkId=started.workId;
        input.signal?.throwIfAborted();
        const context: CapabilityExecutionContext = {
          projectRoot: this.projectRoot,
          episodeId: input.handle.episode.id,
          work: input.handle.work,
          profile: input.handle.profile,
          signal: input.signal,
          onUpdate: input.onUpdate,
          appendEvent: async (event) => {
            await this.episodes.appendAsync(event);
          },
        };
        const appendEvidence=(type:string,payload:Record<string,unknown>)=>({episodeId:input.handle.episode.id,workId:actionWorkId,capabilityId:capability.id,actionId:action.id,type,payload:{...payload,actionExecutionId}});
        const sink=(type:string,payload:Record<string,unknown>)=>{
          if (type === "work-artifacts-synced" && typeof payload.workId === "string") {
            actionWorkId = payload.workId;
            if (!this.episodes.requireEpisode(input.handle.episode.id).workId) this.episodes.bindWork(input.handle.episode.id, actionWorkId);
          }
          this.episodes.append(appendEvidence(type,payload));
        };
        const writeAsync=async(type:string,payload:Record<string,unknown>)=>{
          if(type==="work-artifacts-synced"&&typeof payload.workId==="string"){
            actionWorkId=payload.workId;
            // Preserve the evidence Work even when the episode is already bound
            // to another Work; only an unbound episode acquires a new binding.
            await this.episodes.appendActionAsync(appendEvidence(type,payload),actionWorkId,true);
          }else await this.episodes.appendAsync(appendEvidence(type,payload));
        };
        return withExecutionEvidence(Object.assign(sink,{batch:(entries:readonly EvidenceEntry[])=>{
          // Work binding changes the sink's identity, so it is a separate boundary.
          if(entries.some(([type])=>type==="work-artifacts-synced")){
            for(const [type,payload] of entries)sink(type,payload);
          }else this.episodes.appendBatch(entries.map(([type,payload])=>appendEvidence(type,payload)));
        },writeAsync,batchAsync:async(entries:readonly EvidenceEntry[])=>{
          if(entries.some(([type])=>type==="work-artifacts-synced")){
            for(const [type,payload] of entries)await writeAsync(type,payload);
          }else await this.episodes.appendBatchAsync(entries.map(([type,payload])=>appendEvidence(type,payload)));
        }}), () => {
          invoked=true;
          return this.capabilities.invoke(capability.id,action.id,context,input.parameters);
        }, input.handle.profile, input.handle.work, input.handle.authorRequest, input.handle.baselineWork);
      };
      const execute = () => action.risk === "read" || !input.handle.work || action.managesWorkLock
        ? invoke()
        : runInWorkMutationQueue(
            `${this.projectRoot}\0${input.handle.work.id}`,
            () => withWorkMutationScope(this.projectRoot, input.handle.work!.id,
              () => new StateManager(this.projectRoot).acquireBookLock(input.handle.work!.id), invoke),
          );
      const result=await projectRuntimeAdmission(this.projectRoot).executeValue({
        priority: input.handle.mode==="goal"?2:1,
        domain: action.risk==="read"||action.managesWorkLock?"action:"+actionExecutionId:"work:"+(input.handle.work?.id??"project"),
        deadline: performance.now()+(input.handle.mode==="goal"?60_000:5_000),
        signal: input.signal??new AbortController().signal,
        run:execute,
      });
      const workIds=new Set(result.artifacts.map(artifact=>artifact.workId));
      const createdWorkId=workIds.size===1?[...workIds][0]:undefined;
      // A returned goal action result is authoritative even if cancellation
      // arrived during its final commit. Preserve its receipt before stopping verification.
      if (input.signal?.aborted && input.handle.mode !== "goal") {
        const retained=await this.episodes.appendActionAsync({ episodeId: input.handle.episode.id, workId: actionWorkId,
          type: "action-output-retained", capabilityId: capability.id, actionId: action.id,
          payload: { actionExecutionId, result } },createdWorkId);
        actionWorkId=retained.workId;
        input.signal.throwIfAborted();
      }
      await this.episodes.appendActionAsync({
        episodeId: input.handle.episode.id,
        workId: actionWorkId,
        type: "action-completed",
        capabilityId: capability.id,
        actionId: action.id,
        payload: {
          actionExecutionId,
          result,
          status: result.status,
          summary: result.summary,
          artifactCount: result.artifacts.length,
          observationCount: result.observations.length,
        },
      },createdWorkId);
      return result;
    } catch (error) {
      // A missing/ambiguous durable receipt is not an ordinary action failure.
      // Never manufacture a second terminal receipt for that execution.
      if (error instanceof EpisodePersistenceError) {
        // Losing the audit acknowledgement does not undo an already invoked
        // write action, even if the audit write itself never reached SQLite.
        if(invoked&&action.risk!=="read")throw new ActionEffectUnconfirmedError(error);
        throw error;
      }
      const { message, ...failure } = actionFailureFacts(error);
      await this.episodes.appendAsync({
        episodeId: input.handle.episode.id,
        workId: actionWorkId,
        type: input.signal?.aborted ? "action-cancelled" : "action-failed",
        capabilityId: capability.id,
        actionId: action.id,
        payload: { actionExecutionId, error: message, ...failure },
      });
      throw error;
    }
  }

  finishEpisode(
    handle: HarnessEpisodeHandle,
    status: "completed" | "failed" | "cancelled",
    completedAt?: string,
  ): CreativeEpisode {
    return this.episodes.finishWithEvent(handle.episode.id,status,completedAt);
  }

  async finishEpisodeAsync(handle:HarnessEpisodeHandle,status:"completed"|"failed"|"cancelled",completedAt?:string):Promise<CreativeEpisode>{
    return this.episodes.finishWithEventAsync(handle.episode.id,status,completedAt);
  }
}

export function isActionAuthorized(
  profile: WorkProfile,
  action: Pick<CapabilityAction, "risk" | "requiresConfirmation">,
  source: ActionRequestSource,
  confirmed: boolean,
): boolean {
  if (action.risk === "read") return true;
  if (confirmed) return true;
  if (action.requiresConfirmation) return false;
  if (action.risk === "destructive-write") return false;
  return source === "explicit"
    ? profile.confirmation.explicitRecoverableMutation === "execute"
    : profile.confirmation.inferredMutation === "execute";
}

/** Validate current registered input revisions inside the normal action lock when one exists. */
export async function assertGoalInputVersions(projectRoot: string, inputs: ReadonlyArray<GoalInputVersion>): Promise<void> {
  const manifests = new Map<string, WorkManifest>();
  for (const input of inputs) {
    let work = manifests.get(input.workId);
    if (!work) { work = await loadWorkManifest(projectRoot, input.workId); manifests.set(input.workId, work); }
    if (work.artifacts.find(artifact => artifact.id === input.artifactId)?.currentRevisionId !== input.revisionId) {
      throw Object.assign(new Error("Goal input revision changed: " + input.workId + "/" + input.artifactId), { code: "GOAL_INPUT_REVISION_CONFLICT" });
    }
    await verifyArtifactRevision({projectRoot,...input});
  }
}