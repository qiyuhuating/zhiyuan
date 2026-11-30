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
import { CreativeEpisodeStore } from "./episode-store.js";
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

export class CreativeHarnessRuntime {
  constructor(
    readonly projectRoot: string,
    readonly capabilities: CapabilityRegistry,
    readonly profiles: WorkProfileRegistry,
    readonly episodes: CreativeEpisodeStore,
  ) {}

  startEpisode(input: {
    readonly profileId: string;
    readonly mode?: EpisodeMode;
    readonly work?: WorkManifest | null;
    readonly episodeId?: string;
    readonly startedAt?: string;
    readonly authorRequest?: string;
    readonly baselineWork?: WorkManifest | null;
  }): HarnessEpisodeHandle {
    this.episodes.recoverInterruptedEpisodes();
    const profile = this.profiles.require(input.profileId);
    const work = input.work ?? null;
    if (work && work.profileId !== profile.id) {
      throw new Error(`Work "${work.id}" uses profile "${work.profileId}", not "${profile.id}"`);
    }
    const episode = this.episodes.start({
      version: HARNESS_VERSION,
      id: input.episodeId ?? `episode-${randomUUID()}`,
      workId: work?.id ?? null,
      profileId: profile.id,
      status: "running",
      startedAt: input.startedAt ?? new Date().toISOString(),
      completedAt: null,
    }, { profileId: profile.id, mode: input.mode ?? "chat", ...(input.authorRequest ? {authorRequest:input.authorRequest} : {}),
      baseline: (input.baselineWork === undefined ? work : input.baselineWork)?.artifacts.map(a=>({artifactId:a.id,revisionId:a.currentRevisionId})) ?? null });
    return { episode, profile, work, mode: input.mode ?? "chat", authorRequest: input.authorRequest, baselineWork: input.baselineWork === undefined ? work : input.baselineWork };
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
      this.episodes.append({
        episodeId: input.handle.episode.id, workId: input.handle.episode.workId,
        type: "action-confirmation-required", capabilityId: capability.id, actionId: action.id,
        payload: { risk: action.risk, source: input.source, mode: "plan" },
      });
      throw Object.assign(new Error("Plan mode permits read-only capabilities. Approve a plan and switch to execution before modifying a Work."), { code: "PLAN_MODE_READ_ONLY" });
    }
    if (!isActionAuthorized(input.handle.profile, action, input.source, input.confirmed === true)) {
      this.episodes.append({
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
    let actionWorkId = this.episodes.requireEpisode(input.handle.episode.id).workId;
    try {
      const invoke = async () => {
        if (input.signal?.aborted) throw input.signal.reason;
        if (input.expectedInputs?.length) await assertGoalInputVersions(this.projectRoot, input.expectedInputs);
        input.signal?.throwIfAborted();
        this.episodes.append({
          episodeId: input.handle.episode.id,
          workId: input.handle.episode.workId,
          type: "action-started",
          capabilityId: capability.id,
          actionId: action.id,
          payload: { actionExecutionId, risk: action.risk, source: input.source, parameters: input.parameters },
        });
        const context: CapabilityExecutionContext = {
          projectRoot: this.projectRoot,
          episodeId: input.handle.episode.id,
          work: input.handle.work,
          profile: input.handle.profile,
          signal: input.signal,
          onUpdate: input.onUpdate,
          appendEvent: async (event) => {
            this.episodes.append(event);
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
        return withExecutionEvidence(Object.assign(sink,{batch:(entries:readonly EvidenceEntry[])=>{
          // Work binding changes the sink's identity, so it is a separate boundary.
          if(entries.some(([type])=>type==="work-artifacts-synced")){
            for(const [type,payload] of entries)sink(type,payload);
          }else this.episodes.appendBatch(entries.map(([type,payload])=>appendEvidence(type,payload)));
        }}), () => this.capabilities.invoke(
          capability.id,
          action.id,
          context,
          input.parameters,
        ), input.handle.profile, input.handle.work, input.handle.authorRequest, input.handle.baselineWork);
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
      const episodeWorkId = bindCreatedWork(this.episodes, input.handle, result);
      if (input.signal?.aborted) {
        this.episodes.append({ episodeId: input.handle.episode.id, workId: episodeWorkId,
          type: "action-output-retained", capabilityId: capability.id, actionId: action.id,
          payload: { actionExecutionId, result } });
        input.signal.throwIfAborted();
      }
      this.episodes.append({
        episodeId: input.handle.episode.id,
        workId: episodeWorkId,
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
      });
      return result;
    } catch (error) {
      const { message, ...failure } = actionFailureFacts(error);
      this.episodes.append({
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
}

function bindCreatedWork(
  episodes: CreativeEpisodeStore,
  handle: HarnessEpisodeHandle,
  result: ActionResult,
): string | null {
  const current = episodes.requireEpisode(handle.episode.id);
  if (current.workId) return current.workId;
  const workIds = new Set(result.artifacts.map((artifact) => artifact.workId));
  if (workIds.size !== 1) return null;
  return episodes.bindWork(handle.episode.id, [...workIds][0]!).workId;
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