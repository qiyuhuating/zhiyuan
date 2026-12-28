import { access, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Hono } from "hono";
import type { StateManager } from "@actalk/inkos-core";



// --- Truth files ---

const TRUTH_FLAT_FILES = [
  "author_intent.md", "current_focus.md",
  "book_rules.md", "current_state.md", "pending_hooks.md", "chapter_summaries.md",
  "style_guide.md", "parent_canon.md", "fanfic_canon.md",
];

const TRUTH_OUTLINE_FILES = [
  "outline/story_frame.md",
  "outline/volume_map.md",
];

const RUNTIME_DIAGNOSTIC_FILE_RE = /^runtime\/chapter-\d{4}\.(?:intent\.md|plan\.json|context\.json|trace\.json)$/;

/**
 * Validate a requested truth-file path:
 *   1. Must be one of the declared flat files, an outline/* allow-listed
 *      entry, a runtime chapter trace file, or a roles/**\/*.md file under
 *      主要角色/ | 次要角色/.
 *   2. Must resolve to a path inside bookDir/story/ (no `..`, no absolute
 *      paths, no traversal via the tier-name segment).
 */
function resolveTruthFilePath(bookDir: string, file: string): string | null {
  // Reject absolute paths, traversal, null bytes outright.
  if (!file || file.includes("\0") || isAbsolute(file) || file.includes("..")) {
    return null;
  }

  // Phase hotfix 3: accept both Chinese and English locale role dirs so
  // English-layout books (roles/major, roles/minor) are reachable through
  // Studio. The runtime reader (utils/outline-paths.ts:75) already scans
  // both — Studio used to drop English books to read-only.
  const allowed =
    TRUTH_FLAT_FILES.includes(file)
    || TRUTH_OUTLINE_FILES.includes(file)
    || RUNTIME_DIAGNOSTIC_FILE_RE.test(file)
    || /^roles\/(主要角色|次要角色|major|minor)\/[^/]+\.md$/.test(file);

  if (!allowed) return null;

  const storyDir = resolve(bookDir, "story");
  const resolved = resolve(storyDir, file);
  const relativePath = relative(storyDir, resolved);
  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return null;
  }
  return resolved;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function registerTruthReadRoutes(app:Hono,state:StateManager) {

  // Use `:file{.+}` wildcard so nested paths (outline/..., roles/.../...) match.
  app.get("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const file = c.req.param("file");
    const id = c.req.param("id");

    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }

    try {
      const content = await readFile(resolved, "utf-8");
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    } catch {
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content: null,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    }
  });
}

export function registerTruthListRoutes(app:Hono,state:StateManager) {

  // --- Truth files browser ---

  app.get("/api/v1/books/:id/truth", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);
    const storyDir = join(bookDir, "story");

    async function listDir(subdir: string): Promise<string[]> {
      try {
        const entries = await readdir(join(storyDir, subdir));
        return entries.filter((f) => f.endsWith(".md") || f.endsWith(".json") || f.endsWith(".yaml"));
      } catch {
        return [];
      }
    }

    async function describe(relPath: string): Promise<{ readonly name: string; readonly size: number; readonly preview: string; readonly readonly?: true; readonly readonlyReason?: string } | null> {
      try {
        const content = await readFile(join(storyDir, relPath), "utf-8");
        const isRuntimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(relPath);
        const entry = isRuntimeDiagnostic
          ? { name: relPath, size: content.length, preview: content.slice(0, 200), readonly: true as const, readonlyReason: "runtime-diagnostic" }
          : { name: relPath, size: content.length, preview: content.slice(0, 200) };
        return entry;
      } catch {
        return null;
      }
    }

    try {
      const flatFiles = (await listDir(".")).filter((file) => TRUTH_FLAT_FILES.includes(file));
      const outlineFiles = (await listDir("outline"))
        .map((file) => `outline/${file}`)
        .filter((file) => TRUTH_OUTLINE_FILES.includes(file));
      // Phase 5 roles/主要角色 + roles/次要角色, plus Phase hotfix 3
      // English-locale equivalents so en-language books are visible.
      const majorRolesZh = (await listDir("roles/主要角色")).map((f) => `roles/主要角色/${f}`);
      const minorRolesZh = (await listDir("roles/次要角色")).map((f) => `roles/次要角色/${f}`);
      const majorRolesEn = (await listDir("roles/major")).map((f) => `roles/major/${f}`);
      const minorRolesEn = (await listDir("roles/minor")).map((f) => `roles/minor/${f}`);
      const runtimeFiles = (await listDir("runtime"))
        .map((f) => `runtime/${f}`)
        .filter((f) => RUNTIME_DIAGNOSTIC_FILE_RE.test(f));

      const all = [
        ...flatFiles,
        ...outlineFiles,
        ...majorRolesZh,
        ...minorRolesZh,
        ...majorRolesEn,
        ...minorRolesEn,
        ...runtimeFiles,
      ];
      const described = await Promise.all(all.map(describe));
      const result = described.filter((x): x is NonNullable<typeof x> => x !== null);
      return c.json({ files: result });
    } catch {
      return c.json({ files: [] });
    }
  });
}

export function registerTruthWriteRoutes(app:Hono,state:StateManager) {

  // --- Truth file edit ---

  app.put("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const id = c.req.param("id");
    const file = c.req.param("file");
    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }
    if (RUNTIME_DIAGNOSTIC_FILE_RE.test(file)) {
      return c.json({ error: "Runtime diagnostic files are read-only" }, 400);
    }
    const { content } = await c.req.json<{ content: string }>();
    const { writeFile: writeFileFs, mkdir: mkdirFs } = await import("node:fs/promises");
    const { dirname: dirnameFs } = await import("node:path");
    await mkdirFs(dirnameFs(resolved), { recursive: true });
    await writeFileFs(resolved, content, "utf-8");
    if (file === "book_rules.md") {
      const { rm } = await import("node:fs/promises");
      await rm(join(bookDir, "story", "book_rules.json"), { force: true });
    }
    return c.json({ ok: true });
  });
}
