import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  CurrentStateFactSchema,
  HooksStateSchema,
  RuntimeStateDeltaSchema,
  StateManifestSchema,
  type HookRecord,
  type ChapterSummariesState,
  type CurrentStateState,
  type HooksState,
  type RuntimeStateDelta,
  type StateManifest,
} from "../models/runtime-state.js";
import { validateParsedRuntimeState } from "./state-validator.js";
import { applyStoryEntities, StoryIdentityIndex, factValidAt } from "./story-identity.js";
import { HookDependencyIndex } from "./hook-graph.js";

export interface RuntimeStateSnapshot {
  readonly manifest: StateManifest;
  readonly currentState: CurrentStateState;
  readonly hooks: HooksState;
  readonly chapterSummaries: ChapterSummariesState;
}

export function applyRuntimeStateDelta(params: {
  readonly snapshot: RuntimeStateSnapshot;
  readonly delta: RuntimeStateDelta;
  readonly allowReapply?: boolean;
}): RuntimeStateSnapshot {
  const snapshot = {
    manifest: StateManifestSchema.parse(params.snapshot.manifest),
    currentState: CurrentStateStateSchema.parse(params.snapshot.currentState),
    hooks: HooksStateSchema.parse(params.snapshot.hooks),
    chapterSummaries: ChapterSummariesStateSchema.parse(params.snapshot.chapterSummaries),
  };
  const delta = RuntimeStateDeltaSchema.parse(params.delta);
  const allowReapply = params.allowReapply ?? false;

  if (allowReapply ? delta.chapter < snapshot.manifest.lastAppliedChapter : delta.chapter <= snapshot.manifest.lastAppliedChapter) {
    throw new Error(`delta chapter ${delta.chapter} goes backwards`);
  }

  if (delta.chapterSummary && delta.chapterSummary.chapter !== delta.chapter) {
    throw new Error(`chapter summary ${delta.chapterSummary.chapter} does not match delta chapter ${delta.chapter}`);
  }

  if (
    delta.chapterSummary
    && snapshot.chapterSummaries.rows.some((row) => row.chapter === delta.chapterSummary?.chapter)
    && !allowReapply
  ) {
    throw new Error(`duplicate summary row for chapter ${delta.chapterSummary.chapter}`);
  }

  const hooks = applyHookOps(snapshot.hooks, delta);
  const currentState = applyFactOps(snapshot.currentState, delta);
  if(delta.eventOps!==undefined) {
    const existing=(snapshot.currentState.events??[]).filter(event=>!allowReapply||event.sourceChapter!==delta.chapter);
    currentState.events=[...existing,...delta.eventOps.map(event=>({...event,sourceChapter:delta.chapter}))];
  }
  if(delta.epistemicOps!==undefined||snapshot.currentState.epistemic!==undefined){
    const existing=(snapshot.currentState.epistemic??[]).filter(record=>!allowReapply||record.sourceChapter!==delta.chapter);
    currentState.epistemic=[...existing,...(delta.epistemicOps??[]).map(record=>({...record,sourceChapter:delta.chapter}))];
  }
  const chapterSummaries = applySummaryDelta(snapshot.chapterSummaries, delta, allowReapply);

  const next: RuntimeStateSnapshot = {
    manifest: {
      ...snapshot.manifest,
      lastAppliedChapter: delta.chapter,
    },
    currentState,
    hooks,
    chapterSummaries,
  };

  // Every input component and new fact has been parsed; recheck cross-record invariants without cloning all history again.
  const issues = validateParsedRuntimeState(next);
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
  }

  return next;
}

function applyHookOps(hooksState: HooksState, delta: RuntimeStateDelta): HooksState {
  const hooksById = new Map(hooksState.hooks.map((hook) => [hook.hookId, hook]));

  const originallyResolved = new Set(hooksState.hooks.filter(hook=>hook.status==="resolved").map(hook=>hook.hookId));
  const resolves = new Set(delta.hookOps.resolve);
  if (delta.hookOps.defer.some(id=>resolves.has(id))) throw Object.assign(new Error("Cannot resolve and defer the same hook in one chapter."),{code:"HOOK_OPERATION_CONFLICT"});
  const upserts = new Set<string>();
  for (const hook of delta.hookOps.upsert) {
    if (upserts.has(hook.hookId)) throw new Error("Duplicate hook upsert: "+hook.hookId);
    upserts.add(hook.hookId);
    if (hook.startChapter>hook.lastAdvancedChapter || hook.lastAdvancedChapter>delta.chapter) throw Object.assign(new Error("Hook chronology exceeds current chapter: "+hook.hookId),{code:"HOOK_TIMELINE_INVALID"});
    const sameHook = hooksById.get(hook.hookId);
    if (sameHook) {
      hooksById.set(sameHook.hookId, mergeHookRecord(sameHook, hook));
      continue;
    }

    hooksById.set(hook.hookId, { ...hook });
  }

  for (const hookId of delta.hookOps.mention) {
    if (!hooksById.has(hookId)) throw new Error("cannot mention unknown hook "+hookId);
  }
  for (const hookId of delta.hookOps.resolve) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot resolve unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot resolve superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    if (existing.status === "resolved") continue;
    hooksById.set(hookId, {
      ...existing,
      status: "resolved",
      lastAdvancedChapter: Math.max(existing.lastAdvancedChapter, delta.chapter),
    });
  }

  for (const hookId of delta.hookOps.defer) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot defer unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot defer superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    if (existing.status === "resolved") throw Object.assign(new Error("Cannot defer resolved hook "+hookId),{code:"HOOK_RESOLVED_HISTORY"});
    hooksById.set(hookId, {
      ...existing,
      status: "deferred",
      // Postponing a promise is not evidence that its narrative advanced.
      // Keep the last supported advancement rather than inventing one here.
    });
  }

  const graph = new HookDependencyIndex([...hooksById.values()]);
  if (graph.issues.length) throw Object.assign(new Error(graph.issues[0]!.message),{code:graph.issues[0]!.code});
  for (const hook of hooksById.values()) {
    if (hook.status!=="resolved" || originallyResolved.has(hook.hookId)) continue;
    const blocked=graph.blockedBy(hook.hookId);
    if (blocked.length) throw Object.assign(new Error("Unresolved prerequisites for "+hook.hookId+": "+blocked.map(dep=>dep.hookId).join(", ")),{code:"HOOK_PREREQUISITE_UNRESOLVED"});
  }
  return {
    hooks: [...hooksById.values()].sort((left, right) => (
      left.startChapter - right.startChapter
      || left.lastAdvancedChapter - right.lastAdvancedChapter
      || left.hookId.localeCompare(right.hookId)
    )),
  };
}

function mergeHookRecord(existing: HookRecord, incoming: HookRecord): HookRecord {
  if (existing.status === "superseded") return existing;
  if (incoming.status === "superseded") {
    if (existing.status === "resolved") throw Object.assign(new Error(`Cannot withdraw resolved history ${existing.hookId}`), { code: "HOOK_RESOLVED_HISTORY" });
    if (!incoming.notes.trim()) throw Object.assign(new Error(`Withdrawal authority is required for ${existing.hookId}`), { code: "HOOK_WITHDRAWAL_REASON_REQUIRED" });
    return { ...existing, status: "superseded", notes: `${existing.notes}\n${incoming.notes.trim()}`.trim() };
  }
  if (existing.status === "resolved") return existing;
  const advanced = Math.max(existing.lastAdvancedChapter, incoming.lastAdvancedChapter);

  return {
    ...existing,
    startChapter: existing.startChapter,
    type: incoming.type.trim() || existing.type,
    status: incoming.status,
    lastAdvancedChapter: advanced,
    expectedPayoff: incoming.expectedPayoff.trim() || existing.expectedPayoff,
    notes: incoming.notes.trim() || existing.notes,
    ...(incoming.dependsOn !== undefined ? {dependsOn:incoming.dependsOn} : {}),
    ...(incoming.paysOffInArc !== undefined ? {paysOffInArc:incoming.paysOffInArc} : {}),
  };
}

function applyFactOps(
  currentState: CurrentStateState,
  delta: RuntimeStateDelta,
): CurrentStateState {
  const entities = delta.entityOps?.length
    ? applyStoryEntities(currentState.entities ?? [],delta.entityOps,delta.chapter)
    : currentState.entities;
  const identities = new StoryIdentityIndex(entities);
  // Zod parsed a private copy of the input snapshot before mutation.
  const nextFacts = currentState.facts.slice();
  type Fact = CurrentStateState["facts"][number];
  const active = new Map<string, Fact[]>();
  const removed = new Set<Fact>();
  // Identity and raw name occupy separate namespaces; legacy facts are not
  // silently linked to identities created after the original evidence.
  const key = (subject: string, predicate: string, id?: string) => JSON.stringify([id ? "entity" : "name",id ?? subject,predicate]);
  const factKey = (fact: Fact) => key(fact.subject,fact.predicate,fact.subjectId);
  for (const fact of nextFacts) {
    if (!factValidAt(fact,delta.chapter)) continue;
    const k = factKey(fact);
    const bucket = active.get(k);
    if (bucket) bucket.push(fact); else active.set(k,[fact]);
  }
  const objectMatches = (fact: Fact, object: string | undefined, id: string | undefined) =>
    id !== undefined ? fact.objectEntityId === id : object === undefined || (!fact.objectEntityId && fact.object === object);
  const expire = (fact: Fact) => {
    // A chapter-granularity revision has no interval before its own start.
    if (fact.validFromChapter === delta.chapter) removed.add(fact);
    else fact.validUntilChapter = delta.chapter-1;
  };
  for (const selector of delta.factOps.expire) {
    const subject = selector.subject.trim();
    // Keep legacy name-keyed facts editable without silently assigning an ID.
    const rawKey = key(subject,selector.predicate.trim());
    const subjectId = selector.subjectId === undefined && active.has(rawKey)
      ? undefined : identities.reference(subject,selector.subjectId,delta.chapter)?.id;
    const object = selector.object?.trim();
    if (selector.objectEntityId && object === undefined) throw new Error("An object entity selector requires its name.");
    const objectEntityId = selector.objectEntityId === undefined ? undefined : identities.reference(object!,selector.objectEntityId,delta.chapter)?.id;
    const k = key(subject,selector.predicate.trim(),subjectId);
    const bucket = active.get(k) ?? [];
    const remaining = bucket.filter(fact => {
      if (!objectMatches(fact,object,objectEntityId)) return true;
      expire(fact);
      return false;
    });
    if (remaining.length) active.set(k,remaining); else active.delete(k);
  }
  for (const input of delta.factOps.upsert) {
    const subject = input.subject.trim(), predicate = input.predicate.trim(), object = input.object.trim();
    const rawKey = key(subject,predicate);
    const subjectEntity = input.subjectId === undefined && active.has(rawKey)
      ? undefined : identities.reference(subject,input.subjectId,delta.chapter);
    // Literal values are not implicitly interpreted as entities.
    const objectEntity = input.objectEntityId === undefined ? undefined : identities.reference(object,input.objectEntityId,delta.chapter);
    const k = key(subject,predicate,subjectEntity?.id);
    const bucket = active.get(k) ?? [];
    if (bucket.some(fact=>objectMatches(fact,object,objectEntity?.id))) continue;
    for (const fact of bucket) expire(fact);
    const fact: Fact = CurrentStateFactSchema.parse({
      subject:subjectEntity?.name ?? subject,predicate,object:objectEntity?.name ?? object,
      ...(subjectEntity ? {subjectId:subjectEntity.id} : {}),
      ...(objectEntity ? {objectEntityId:objectEntity.id} : {}),
      validFromChapter:delta.chapter,validUntilChapter:null,sourceChapter:delta.chapter,
    });
    nextFacts.push(fact);
    active.set(k,[fact]);
  }
  return {
    chapter:delta.chapter,
    ...(entities ? {entities} : {}),
    ...(currentState.events ? {events:currentState.events} : {}),
    facts: (removed.size ? nextFacts.filter(fact=>!removed.has(fact)) : nextFacts).sort((left,right)=>(
      left.predicate.localeCompare(right.predicate) || left.object.localeCompare(right.object)
    )),
  };
}

function applySummaryDelta(
  state: ChapterSummariesState,
  delta: RuntimeStateDelta,
  allowReapply = false,
): ChapterSummariesState {
  if (!delta.chapterSummary) {
    return {
      rows: [...state.rows].sort((left, right) => left.chapter - right.chapter),
    };
  }

  return {
    rows: [
      ...(allowReapply ? state.rows.filter((row) => row.chapter !== delta.chapterSummary!.chapter) : state.rows),
      delta.chapterSummary,
    ].sort((left, right) => left.chapter - right.chapter),
  };
}
