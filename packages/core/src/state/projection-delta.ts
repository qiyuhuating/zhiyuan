import { estimateTextTokens } from "../llm/context-budget.js";
import { splitSourceLines } from "../utils/source-text.js";

export interface ProjectionEdit {
  readonly startLine: number;
  readonly remove: string;
  readonly insert: string;
}

/** Lossless edits in original physical-line coordinates; no semantic interpretation. */
export function projectionEdits(previous: string, proposed: string): ProjectionEdit[] {
  const before = splitSourceLines(previous);
  const after = splitSourceLines(proposed);
  const positions = new Map<string, number[]>();
  for (let i = 0; i < before.length; i++) {
    const line = before[i]!;
    const indices = positions.get(line);
    if (indices) indices.push(i); else positions.set(line, [i]);
  }
  const edits: ProjectionEdit[] = [];
  let cursor = 0;
  let pending: string[] = [];
  const flush = (end: number) => {
    if (end !== cursor || pending.length) {
      edits.push({startLine:cursor+1,remove:before.slice(cursor,end).join(""),insert:pending.join("")});
      pending = [];
    }
  };
  for (const line of after) {
    const indices = positions.get(line);
    if (!indices) { pending.push(line); continue; }
    let lo = 0, hi = indices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (indices[mid]! < cursor) lo = mid + 1; else hi = mid;
    }
    if (lo === indices.length) { pending.push(line); continue; }
    const index = indices[lo]!;
    flush(index);
    cursor = index + 1;
  }
  flush(before.length);
  return edits;
}

/** Keep the full previous authority; transmit an exact proposed snapshot or a smaller patch. */
export function renderProjectionComparison(label: string, previous: string, proposed: string): {
  text: string; mode: "full" | "delta"; fullTokens: number; selectedTokens: number;
} {
  const base = "## Previous " + label + "\n" + previous + "\n\n## Proposed " + label + "\n";
  const full = base + proposed;
  const delta = base + "Exact changes to the previous projection (one-based original line coordinates). Apply edits in order using original coordinates, removing the exact remove text and inserting the exact insert text. All other lines remain unchanged. An empty array means no changes.\n" + JSON.stringify(projectionEdits(previous,proposed));
  const fullTokens = estimateTextTokens(full), deltaTokens = estimateTextTokens(delta);
  return deltaTokens < fullTokens
    ? {text:delta,mode:"delta",fullTokens,selectedTokens:deltaTokens}
    : {text:full,mode:"full",fullTokens,selectedTokens:fullTokens};
}
