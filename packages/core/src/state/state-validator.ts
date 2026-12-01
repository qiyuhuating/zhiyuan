import { StoryCausalGraph } from "./causal-graph.js";
import {epistemicIssues} from "./epistemic-ledger.js";
import { HookDependencyIndex } from "./hook-graph.js";
import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  StateManifestSchema,
  type StateManifest,
  type CurrentStateState,
  type HooksState,
  type ChapterSummariesState,
} from "../models/runtime-state.js";

export interface RuntimeStateValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export function validateRuntimeState(input: {
  readonly manifest: unknown;
  readonly currentState: unknown;
  readonly hooks: unknown;
  readonly chapterSummaries: unknown;
}): RuntimeStateValidationIssue[] {
  try {
    const issues: RuntimeStateValidationIssue[] = [];

    const manifest = parseOrIssue(
      StateManifestSchema,
      input.manifest,
      issues,
      "invalid_manifest",
      "manifest",
    );
    const currentState = parseOrIssue(
      CurrentStateStateSchema,
      input.currentState,
      issues,
      "invalid_current_state",
      "currentState",
    );
    const hooks = parseOrIssue(
      HooksStateSchema,
      input.hooks,
      issues,
      "invalid_hooks_state",
      "hooks",
    );
    const chapterSummaries = parseOrIssue(
      ChapterSummariesStateSchema,
      input.chapterSummaries,
      issues,
      "invalid_chapter_summaries_state",
      "chapterSummaries",
    );

    return validateParsedRuntimeState({manifest, currentState, hooks, chapterSummaries}, issues);
  } catch (error) {
    return [
      {
        code: "validator_crash",
        message: String(error),
        path: "",
      },
    ];
  }
}

/** Only for schema-validated components; external data must use validateRuntimeState. */
export function validateParsedRuntimeState(input: {
  readonly manifest?: StateManifest;
  readonly currentState?: CurrentStateState;
  readonly hooks?: HooksState;
  readonly chapterSummaries?: ChapterSummariesState;
}, issues: RuntimeStateValidationIssue[] = []): RuntimeStateValidationIssue[] {
  const {manifest, currentState, hooks, chapterSummaries} = input;
  if (hooks) {
    const seen = new Set<string>();
    for (const hook of hooks.hooks) {
      if (seen.has(hook.hookId)) {
        issues.push({
          code: "duplicate_hook_id",
          message: `duplicate hook id: ${hook.hookId}`,
          path: `hooks.${hook.hookId}`,
        });
      }
      seen.add(hook.hookId);
    }
  }

  if (hooks) for (const issue of new HookDependencyIndex(hooks.hooks).issues) issues.push({code:issue.code,message:issue.message,path:"hooks."+issue.hookId});

  if (chapterSummaries) {
    const seen = new Set<number>();
    for (const row of chapterSummaries.rows) {
      if (seen.has(row.chapter)) {
        issues.push({
          code: "duplicate_summary_chapter",
          message: `duplicate summary chapter: ${row.chapter}`,
          path: `chapterSummaries.${row.chapter}`,
        });
      }
      seen.add(row.chapter);
    }
  }

  if (currentState) {
    const entities = new Map<string, NonNullable<typeof currentState.entities>[number]>();
    for (const entity of currentState.entities ?? []) {
      if (entities.has(entity.id)) issues.push({code:"duplicate_entity_id",message:"Duplicate entity ID: "+entity.id,path:"currentState.entities."+entity.id});
      entities.set(entity.id,entity);
      if (entity.sourceChapter > currentState.chapter || entity.aliases.some(alias=>alias.sourceChapter<entity.sourceChapter || alias.sourceChapter>currentState.chapter)) {
        issues.push({code:"invalid_entity_timeline",message:"Entity or alias evidence falls outside its chapter history: "+entity.id,path:"currentState.entities."+entity.id});
      }
    }
    if(currentState.events?.length)for(const issue of new StoryCausalGraph(currentState.events,currentState.entities??[],currentState.chapter).issues)
      issues.push({code:issue.code,message:issue.message,path:"currentState.events."+issue.eventId});
    if(currentState.epistemic?.length)issues.push(...epistemicIssues(currentState.epistemic,currentState.entities??[],currentState.chapter,currentState.events??[]));
    for (const [index,fact] of currentState.facts.entries()) {
      for (const [id,name] of [[fact.subjectId,fact.subject],[fact.objectEntityId,fact.object]] as const) {
        if (id === undefined) continue;
        const entity = entities.get(id);
        if (!entity || entity.sourceChapter>fact.validFromChapter || (entity.name!==name && !entity.aliases.some(alias=>alias.name===name && alias.sourceChapter<=fact.validFromChapter))) {
          issues.push({code:"invalid_fact_entity_reference",message:"Invalid fact entity reference: "+id,path:"currentState.facts."+index});
        }
      }
    }
  }

  if (manifest && currentState && currentState.chapter > manifest.lastAppliedChapter) {
    issues.push({
      code: "current_state_ahead_of_manifest",
      message: `current state chapter ${currentState.chapter} exceeds manifest ${manifest.lastAppliedChapter}`,
      path: "currentState.chapter",
    });
  }

  return issues;
}

function parseOrIssue<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
  issues: RuntimeStateValidationIssue[],
  code: string,
  path: string,
): T | undefined {
  try {
    return schema.parse(value);
  } catch (error) {
    issues.push({
      code,
      message: String(error),
      path,
    });
    return undefined;
  }
}
