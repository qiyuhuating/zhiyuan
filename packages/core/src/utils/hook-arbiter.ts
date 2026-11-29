import {
  RuntimeStateDeltaSchema,
  type HookRecord,
  type NewHookCandidate,
  type RuntimeStateDelta,
} from "../models/runtime-state.js";

export interface HookArbiterDecision {
  readonly action: "created";
  readonly reason: string;
  readonly hookId?: string;
  readonly candidate: NewHookCandidate;
}

type PendingHookCandidate = NewHookCandidate;

export function arbitrateRuntimeStateDeltaHooks(params: {
  readonly hooks: ReadonlyArray<HookRecord>;
  readonly delta: RuntimeStateDelta;
  readonly allowNewHooks?: boolean;
}): {
  readonly resolvedDelta: RuntimeStateDelta;
  readonly decisions: ReadonlyArray<HookArbiterDecision>;
} {
  const delta = RuntimeStateDeltaSchema.parse(params.delta);
  const knownHookIds = new Set(params.hooks.map(hook => hook.hookId));
  const allocatedIds = new Set(knownHookIds);
  let nextSuffix = 1;
  const allocateId = () => {
    let id: string;
    do { id = nextSuffix === 1 ? "hook" : "hook-" + nextSuffix; nextSuffix++; } while (allocatedIds.has(id));
    allocatedIds.add(id);
    return id;
  };
  const upsertsById = new Map<string, HookRecord>();
  const mentions = uniqueHookIds(delta.hookOps.mention, "mention");
  const resolves = uniqueHookIds(delta.hookOps.resolve, "resolve");
  const defers = uniqueHookIds(delta.hookOps.defer, "defer");
  const decisions: HookArbiterDecision[] = [];

  for (const hook of delta.hookOps.upsert) {
    if (knownHookIds.has(hook.hookId)) {
      if (upsertsById.has(hook.hookId)) throw new Error("Duplicate hook upsert: "+hook.hookId);
      upsertsById.set(hook.hookId,hook);
      continue;
    }

    throw new Error(`Hook upsert references unknown hook id: ${hook.hookId}. Submit a newHookCandidate instead.`);
  }

  if (params.allowNewHooks === false && delta.newHookCandidates.length > 0) {
    throw new Error("This settlement forbids new hooks, but the model submitted newHookCandidates.");
  }
  for (const candidate of delta.newHookCandidates) {
    if (!candidate.type.trim() || !candidate.expectedPayoff.trim()) {
      throw new Error("New hook candidates require non-empty type and expectedPayoff.");
    }

    if (candidate.dependsOn?.some(id=>!knownHookIds.has(id))) throw new Error("New hook prerequisites must name existing hooks.");
    const created = createCanonicalHook({candidate,chapter:delta.chapter,id:allocateId()});
    upsertsById.set(created.hookId, created);
    decisions.push({
      action: "created",
    reason: "admit",
      hookId: created.hookId,
      candidate,
    });
  }

  const resolvedDelta = RuntimeStateDeltaSchema.parse({
    ...delta,
    hookOps: {
      upsert: [...upsertsById.values()].sort(sortHooks),
      mention: mentions
        .filter((hookId) => !upsertsById.has(hookId))
        .filter((hookId) => !resolves.includes(hookId))
        .filter((hookId) => !defers.includes(hookId))
        .sort(),
      resolve: resolves,
      defer: defers,
    },
    newHookCandidates: [],
  });

  return {
    resolvedDelta,
    decisions,
  };
}

function createCanonicalHook(params: {
  readonly candidate: PendingHookCandidate;
  readonly chapter: number;
  readonly id: string;
}): HookRecord {
  return {
    hookId: params.id,
    startChapter: params.chapter,
    type: params.candidate.type.trim(),
    status: "open",
    lastAdvancedChapter: params.chapter,
    expectedPayoff: params.candidate.expectedPayoff.trim(),
    notes: params.candidate.notes.trim(),
    ...(params.candidate.dependsOn ? {dependsOn:params.candidate.dependsOn} : {}),
    ...(params.candidate.paysOffInArc !== undefined ? {paysOffInArc:params.candidate.paysOffInArc} : {}),
  };
}

function sortHooks(left: HookRecord, right: HookRecord): number {
  return left.startChapter - right.startChapter
    || left.lastAdvancedChapter - right.lastAdvancedChapter
    || left.hookId.localeCompare(right.hookId);
}

function uniqueHookIds(values: ReadonlyArray<string>, operation: string): string[] {
  const normalized = values.map((value) => value.trim());
  if (normalized.some((value) => !value)) throw new Error(`Hook ${operation} contains an empty id.`);
  if (new Set(normalized).size !== normalized.length) throw new Error(`Hook ${operation} contains duplicate ids.`);
  return normalized;
}
