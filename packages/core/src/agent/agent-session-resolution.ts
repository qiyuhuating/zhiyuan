import { assertSafeBookId } from "../utils/book-id.js";
import { type SessionKind } from "../interaction/session.js";
import { applyRequiredProfileSkills, applyRequiredWorkSkills, createSkillRegistry, loadAvailableAgentSkills } from "../skills/index.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { resolveSessionHarnessBinding } from "../harness/session-binding.js";
import { readTranscriptRevision } from "../interaction/session-transcript.js";
import { type AgentSessionConfig } from "./agent-session-contracts.js";
import { agentCacheKey } from "./agent-session-cache.js";
import { actionPayloadCacheKey, agentModelIdentity, envFlagEnabled, isHostConfirmedAction, loadSurfaceWork, resolveModel, skillResolutionCacheKey } from "./agent-session-identity.js";

export async function resolveAgentSession(config:AgentSessionConfig){
  const { sessionId, language, pipeline, projectRoot, onEvent, onContextCompression } = config;
  // Normalize at the entry point so downstream comparisons, closures, and
  // fs paths never see `undefined`. The type is already `string | null`, but
  // some callers may bypass the type system (e.g. `activeBookId ?? null` gets
  // skipped) and we don't want that to (a) throw in path.join or (b) trigger
  // a spurious cache eviction because `null !== undefined`.
  const bookId: string | null = config.bookId ? assertSafeBookId(config.bookId) : null;
  const sessionKind: SessionKind = config.sessionKind ?? (bookId ? "book" : "chat");
  const playMode = config.playMode;
  const actionSource = config.actionSource ?? "free-text";
  const requestedIntent = config.requestedIntent;
  const proposalAction = config.proposalAction;
  const actionPayload = config.actionPayload;
  const actionPayloadKey = actionPayloadCacheKey(actionPayload);
  const configuredSkills = await loadAvailableAgentSkills({ projectRoot });
  const skillRegistry = createSkillRegistry({ skills: configuredSkills.skills });
  const skillResolution = skillRegistry.resolveSkills({
    requestedSkills: config.requestedSkills,
    disabledSkills: config.disabledSkills,
  });
  const model = resolveModel(config.model);
  const requestedModelIdentity = `${agentModelIdentity(model)}|stream:${config.stream ?? true}|proxy:${config.proxyUrl ?? ""}`;
  const allowSystemFileRead = config.allowSystemFileRead ?? envFlagEnabled(process.env.INKOS_AGENT_ALLOW_SYSTEM_READ, false);
  const executionMode = config.executionMode ?? "chat";
  if (executionMode !== "chat" && executionMode !== "plan") throw new Error("Invalid agent execution mode.");
  if (executionMode === "plan" && (isHostConfirmedAction(actionSource, requestedIntent) || config.resumeAction)) {
    throw Object.assign(new Error("Plan mode cannot execute a confirmed or resumed action."), { code: "PLAN_MODE_READ_ONLY" });
  }
  const suppressProductionTools = executionMode === "plan" || (config.suppressProductionTools ?? false);
  const profiles = createBuiltInWorkProfileRegistry(projectRoot);
  const surfaceBinding = resolveSessionHarnessBinding({ sessionKind, bookId, sessionId });
  const workId = config.workId === undefined
    ? surfaceBinding.workId
    : config.workId;
  const work = await loadSurfaceWork(projectRoot, workId);
  if (work && config.profileId && work.profileId !== config.profileId) {
    throw new Error(`Work "${work.id}" uses profile "${work.profileId}", not "${config.profileId}"`);
  }
  const profileId = work?.profileId ?? config.profileId ?? surfaceBinding.profileId;
  const profile = profiles.require(profileId);
  const effectiveSkillResolution = applyRequiredWorkSkills(
    applyRequiredProfileSkills(skillResolution, profile),
    work,
  );
  const skillResolutionKey=skillResolutionCacheKey(effectiveSkillResolution)+JSON.stringify(profile);
  const playWorldId = profile.capabilityIds.includes("interactive-world") ? (workId ?? sessionId) : null;
  const playWorldExists = playWorldId
    ? Boolean(await new (await import("../play/play-store.js")).PlayStore(projectRoot).loadWorld(playWorldId))
    : false;
  const cacheKey = agentCacheKey(projectRoot, sessionId);

  const currentRevision=await readTranscriptRevision(projectRoot,sessionId);
  return { config, sessionId, language, pipeline, projectRoot, onEvent, onContextCompression, bookId, sessionKind, playMode, actionSource, requestedIntent, proposalAction, actionPayload, actionPayloadKey, skillRegistry, skillResolution, model, requestedModelIdentity, allowSystemFileRead, executionMode, suppressProductionTools, profiles, workId, work, profileId, profile, effectiveSkillResolution, skillResolutionKey, playWorldExists, cacheKey, currentRevision };
}

export type ResolvedAgentSession=Awaited<ReturnType<typeof resolveAgentSession>>;
