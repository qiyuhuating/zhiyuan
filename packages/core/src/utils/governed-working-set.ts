import type { ContextPackage } from "../models/input-governance.js";
import type { HookRecord } from "../models/runtime-state.js";
import { renderHooksProjection } from "../state/state-projections.js";
import { HookDependencyIndex } from "../state/hook-graph.js";

export function buildGovernedHookWorkingSet(params: {
  readonly hooks: ReadonlyArray<HookRecord>;
  readonly contextPackage: ContextPackage;
  readonly language: "zh" | "en";
}): string {
  if (params.hooks.length === 0) return renderHooksProjection({ hooks: [] }, params.language);

  const selectedIds = new Set(
    params.contextPackage.selectedContext
      .filter(entry=>entry.source.startsWith("story/pending_hooks.md#") || entry.source.startsWith("runtime/referenced_hook#"))
      .map(entry=>entry.source.slice(entry.source.indexOf("#")+1))
      .filter(Boolean),
  );
  if (selectedIds.size === 0) return renderHooksProjection({ hooks: [...params.hooks] }, params.language);

  const workingSet = new HookDependencyIndex(params.hooks).dependencyClosure([...selectedIds]);
  return workingSet.length > 0
    ? renderHooksProjection({ hooks: workingSet }, params.language)
    : renderHooksProjection({ hooks: [...params.hooks] }, params.language);
}
