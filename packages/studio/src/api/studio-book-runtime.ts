import { loadWorkManifest, type WorkManifest } from "@actalk/inkos-core";
import { type CollectedToolExec } from "./studio-action-results.js";

// --- Event bus for SSE ---
export const bookCreateStatus = new Map<string, { status: "creating" | "error"; error?: string }>();

export function deriveBookIdFromTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
}

export async function completeBookExists(bookDir: string): Promise<boolean> {
  const { isBookFoundationComplete } = await import("@actalk/inkos-core");
  return isBookFoundationComplete(bookDir);
}

export function resolveCreatedBookIdFromArgs(args?: Record<string, unknown>): string | null {
  if (!args) return null;
  if (typeof args.bookId === "string" && args.bookId.trim()) return args.bookId.trim();
  if (typeof args.title === "string" && args.title.trim()) {
    return deriveBookIdFromTitle(args.title) || null;
  }
  return null;
}

export function resolveCreatedBookIdFromToolExecs(execs: ReadonlyArray<CollectedToolExec>): string | null {
  for (let i = execs.length - 1; i >= 0; i -= 1) {
    const exec = execs[i];
    if (exec.status !== "completed") continue;

    const details = exec.details as { kind?: unknown; bookId?: unknown } | undefined;
    if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
      return details.bookId.trim();
    }
  }
  return null;
}

export function resolveCreatedBookIdFromDetails(details: Readonly<Record<string, unknown>> | undefined): string | null {
  if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
    return details.bookId.trim();
  }
  return null;
}

export function resolveCreatedWorkIdFromToolExec(exec: CollectedToolExec): string | null {
  if (exec.status !== "completed" || !exec.details || typeof exec.details !== "object") return null;
  const details = exec.details as Record<string, unknown>;
  return typeof details.workId === "string" && details.workId.trim()
    ? details.workId.trim()
    : null;
}

export async function loadWorkIfExists(root: string, workId: string): Promise<WorkManifest | null> {
  try {
    return await loadWorkManifest(root, workId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
