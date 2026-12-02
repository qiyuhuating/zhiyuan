import { type PlayGraphDB } from "../play/play-db-factory.js";
import { Type, type Static } from "@sinclair/typebox";


export function closePlayDB(db: PlayGraphDB): void {
  db.close?.();
}

// runnerFactory 注入的测试替身没有 close 方法，可选调用兜底。
export function closePlayRunner(runner: unknown): void {
  (runner as { close?: () => void } | null | undefined)?.close?.();
}

export function safePlayId(value: string | undefined, fallback: string): string {
  const raw = value?.trim() || fallback;
  if (raw.length > 80 || !raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new Error(`Invalid play id: ${JSON.stringify(value)}`);
  }
  return raw;
}

export const SuggestedActionParam = Type.String({ description: "A short clickable player action." });

type SuggestedActionParamType = Static<typeof SuggestedActionParam>;

export function validateSuggestedActions(value: readonly SuggestedActionParamType[] | undefined): string[] {
  if (value === undefined) return [];
  const actions = value.map((action) => action.trim());
  if (actions.some((action) => !action)) throw new Error("Play suggestedActions cannot contain an empty action.");
  if (new Set(actions).size !== actions.length) throw new Error("Play suggestedActions must be unique.");
  return actions;
}
