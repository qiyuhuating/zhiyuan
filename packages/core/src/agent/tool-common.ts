import { type AgentToolResult } from "@earendil-works/pi-agent-core";
import { safeChildPath } from "../utils/path-safety.js";
import { assertSafeBookId, deriveBookIdFromTitle } from "../utils/book-id.js";
import { type BookConfig, type FanficMode, type Platform } from "../models/book.js";
import { defaultChapterLength } from "../utils/length-metrics.js";
import { loadWorkManifest } from "../harness/work-store.js";
import { stat } from "node:fs/promises";
import { StateManager } from "../state/manager.js";


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export function textResult(text: string): AgentToolResult<undefined>;

export function textResult<T>(text: string, details: T): AgentToolResult<T>;

export function textResult<T = undefined>(text: string, details?: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details: details as T };
}

/**
 * Resolve a user-supplied relative path against the books root and guard
 * against path-traversal (../ etc.).
 */
export function safeBooksPath(booksRoot: string, relativePath: string): string {
  return safeChildPath(booksRoot, relativePath);
}

export function resolveToolBookId(
  toolName: string,
  paramsBookId: string | undefined,
  activeBookId: string | null,
): string {
  const resolvedBookId = paramsBookId ?? activeBookId ?? undefined;
  if (!resolvedBookId) {
    throw new Error(`${toolName} requires bookId when there is no active book.`);
  }
  const safeBookId = assertSafeBookId(resolvedBookId, `${toolName}.bookId`);
  if (paramsBookId && activeBookId && safeBookId !== activeBookId) {
    throw new Error(`${toolName}.bookId must match the active book.`);
  }
  return safeBookId;
}

export function buildAgentBookConfig(input: {
  readonly title: string;
  readonly genre?: string;
  readonly platform?: Platform;
  readonly language?: "zh" | "en";
  readonly targetChapters?: number;
  readonly chapterWordCount?: number;
  readonly minChapterLength?: number;
  readonly maxChapterLength?: number;
  readonly parentBookId?: string;
  readonly fanficMode?: FanficMode;
}, defaults: { readonly targetChapters?: number; readonly chapterWordCount?: number } = {}): BookConfig {
  const now = new Date().toISOString();
  const id = deriveBookIdFromTitle(input.title);
  if (!id) throw new Error(`Could not derive a valid book id from title: ${JSON.stringify(input.title)}`);
  return {
    id,
    title: input.title.trim(),
    platform: input.platform ?? "other",
    genre: input.genre?.trim() || "other",
    status: "outlining",
    targetChapters: input.targetChapters ?? defaults.targetChapters ?? 200,
    chapterWordCount: input.chapterWordCount
      ?? defaults.chapterWordCount
      ?? defaultChapterLength(input.language === "en" ? "en" : "zh"),
    ...(input.minChapterLength!==undefined?{minChapterLength:input.minChapterLength}:{}),
    ...(input.maxChapterLength!==undefined?{maxChapterLength:input.maxChapterLength}:{}),
    language: input.language ?? "zh",
    ...(input.parentBookId ? { parentBookId: input.parentBookId } : {}),
    ...(input.fanficMode ? { fanficMode: input.fanficMode } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export async function assertBookCreatable(projectRoot: string, bookId: string): Promise<boolean> {
  try {
    const work = await loadWorkManifest(projectRoot, bookId);
    if (work.status === "draft") return true;
    throw new Error(`Book "${bookId}" already exists.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await stat(new StateManager(projectRoot).bookDir(bookId));
        throw new Error(`Book "${bookId}" already exists without a Work manifest.`);
      } catch (sourceError) {
        if ((sourceError as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw sourceError;
      }
    }
    throw error;
  }
}
