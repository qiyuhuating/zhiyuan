import { Type, type Static } from "@sinclair/typebox";
import { isAbsolute, join, resolve } from "node:path";
import { safeChildPath } from "../utils/path-safety.js";
import { type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { readArtifactRevisionPage } from "../harness/artifact-reader.js";
import { readFile, readdir, stat } from "node:fs/promises";
import { listWorkManifests, loadWorkManifest } from "../harness/work-store.js";
import { toPosixPath } from "../utils/posix-path.js";
import { safeBooksPath, textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 3. Read Tool
// ---------------------------------------------------------------------------

const ReadParams = Type.Object({
    artifactId: Type.Optional(Type.String({ minLength: 1, description: "Registered artifact ID from current Work context or inspect_work. No file path needed." })),
    workId: Type.Optional(Type.String({ minLength: 1, description: "Omit for the bound Work. Use an exact catalog Work ID for a reference Work." })),
    revisionId: Type.Optional(Type.String({ minLength: 1, description: "Omit to read the accepted current revision; supply an exact ID to inspect a candidate or history." })),
    startLine: Type.Optional(Type.Integer({ minimum: 1 })),
    lineCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 })),
    path: Type.Optional(Type.String({ minLength: 1, description: "For uploaded inputs and project files outside the artifact catalog. Supply either artifactId or path, never both." })),
});

export interface ReadToolOptions {
  readonly allowSystemPaths?: boolean;
  readonly scope?: "works" | "project";
  readonly workId?: string;
}

export class WorkFileNotFoundError extends Error {
  readonly code = "WORK_FILE_NOT_FOUND";

  constructor(readonly requestedPath: string) {
    super(
      `File not found: ${requestedPath}. `
      + "Do not guess another path. Call workspace__list_works, then workspace__inspect_work with the exact Work ID, and read one of the returned canonical artifact paths.",
    );
    this.name = "WorkFileNotFoundError";
  }
}

function resolveReadPath(readRoot: string, requestedPath: string, options: ReadToolOptions): string {
  if (options.allowSystemPaths && isAbsolute(requestedPath)) {
    return resolve(requestedPath);
  }
  return safeChildPath(readRoot, requestedPath);
}

export function createReadTool(
  projectRoot: string,
  options: ReadToolOptions = {},
): AgentTool<typeof ReadParams> {
  const readRoot = options.scope === "project" ? projectRoot : join(projectRoot, "works");
  const description = options.allowSystemPaths
    ? "Read a file. Relative paths resolve under works/; absolute paths read from the system filesystem."
    : options.scope === "project"
      ? "Read a UTF-8 file inside the current InkOS project. Path is relative to the project root."
    : "Read a file from the Work store. Path is relative to works/.";

  return {
    name: "read",
    description: "Read a registered artifact by ID (defaults to the bound Work and accepted revision). Returns full-document measurements and JSON collection counts alongside a page of text with exact 1-based line numbers. If contentScope is page_excerpt, follow nextRead before claiming content is absent; the page is not the complete document or a parseable JSON replacement. Line-number prefixes are addresses, not part of the source. For external inputs only: " + description,
    label: "Read File",
    parameters: ReadParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof ReadParams>,
    ): Promise<AgentToolResult<unknown>> {
      if (Boolean(params.artifactId) === Boolean(params.path) || (params.path && (params.workId || params.revisionId || params.startLine || params.lineCount))) {
        throw Object.assign(new Error("Supply either artifactId (with optional Work/revision/page) or an external input path."), { code: "READ_TARGET_INVALID" });
      }
      if (params.artifactId) {
        const workId = params.workId ?? options.workId;
        if (!workId) throw Object.assign(new Error("Select a Work from workspace__list_works."), { code: "WORK_REQUIRED" });
        const startLine = params.startLine ?? 1;
        const lineCount = params.lineCount ?? 200;
        const { artifact, revision, text, endLine, totalLines, measurements, structure } = await readArtifactRevisionPage({ projectRoot, workId, artifactId: params.artifactId, revisionId: params.revisionId, startLine, lineCount });
        return textResult(text, {
          kind: "artifact_read", workId, artifactId: artifact.id, revisionId: revision.id,
          path: revision.path,
          status: revision.status, checksum: revision.checksum, startLine, endLine, totalLines,
          lineFormat: "number-tab-source", measurements,
          contentScope: startLine === 1 && endLine === totalLines ? "full_artifact" : "page_excerpt",
          ...(revision.contentType === "application/json" ? { structure } : {}),
          nextRead: endLine < totalLines ? { artifactId: artifact.id, workId, revisionId: revision.id, startLine: endLine + 1, lineCount } : null,
        });
      }
      const filePath = resolveReadPath(readRoot, params.path!, options);
      let content: string;
      try {
        content = await readFile(filePath, "utf-8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new WorkFileNotFoundError(params.path!);
        }
        if ((error as NodeJS.ErrnoException).code === "EISDIR") {
          throw Object.assign(new Error(JSON.stringify({
            code: "WORK_PATH_IS_DIRECTORY", path: params.path,
            nextAction: "workspace__ls", instruction: "List this Work source directory with bookId and subdir; read one of the returned file paths.",
          })), {code:"WORK_PATH_IS_DIRECTORY",path:params.path});
        }
        throw error;
      }
      return textResult(content);
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Work Catalog / Grep Tools
// ---------------------------------------------------------------------------

const ListWorksParams = Type.Object({
  profileId: Type.Optional(Type.String({
    description: "Optional Work Profile ID filter, for example longform-novel, short-fiction, or translation.",
  })),
});

export function createListWorksTool(projectRoot: string): AgentTool<typeof ListWorksParams> {
  return {
    name: "list_works",
    description:
      "List usable creative Works from the canonical works/ catalog. " +
      "Use this before deriving from an existing work when the user gives a title but not an exact Work ID; never guess legacy paths such as .inkos/books.",
    label: "List Works",
    parameters: ListWorksParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof ListWorksParams>,
    ): Promise<AgentToolResult<undefined>> {
      const works = await listWorkManifests(projectRoot, params.profileId?.trim() || undefined);
      if (works.length === 0) {
        return textResult(params.profileId
          ? `No usable Works found for profile "${params.profileId}".`
          : "No usable Works found.");
      }
      return textResult(works.map((work) => (
        `- title=${JSON.stringify(work.title)} | id=${JSON.stringify(work.id)} | profile=${work.profileId} | status=${work.status}`
      )).join("\n") + "\nUse workspace__inspect_work with an exact id to inspect its canonical artifact paths.");
    },
  };
}

const InspectWorkParams = Type.Object({
  workId: Type.String({ description: "Exact Work ID returned by workspace__list_works." }),
});

export function createInspectWorkTool(projectRoot: string): AgentTool<typeof InspectWorkParams> {
  return {
    name: "inspect_work",
    description:
      "Inspect one Work manifest and return canonical current and pending candidate artifact paths with revision status. " +
      "Read with workspace__read using artifactId, workId and optionally revisionId; paths are display references, not identifiers to reconstruct.",
    label: "Inspect Work",
    parameters: InspectWorkParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof InspectWorkParams>,
    ) {
      const work = await loadWorkManifest(projectRoot, params.workId);
      const artifacts = work.artifacts.flatMap((artifact) => {
        const current = artifact.revisions.find((revision) => revision.id === artifact.currentRevisionId);
        const pending = artifact.revisions.filter((revision) => revision.status === "candidate").at(-1);
        const latest = artifact.revisions.at(-1);
        return [current, pending].flatMap((revision) => revision ? [{
          artifactId: artifact.id,
          revisionId: revision.id,
          kind: artifact.kind,
          status: revision.status,
          logicalPath: revision.path,
          path: `works/${work.id}/${revision === latest ? revision.path : revision.snapshotPath ?? revision.path}`,
        }] : []);
      });
      return textResult([
        `title=${JSON.stringify(work.title)}`,
        `id=${JSON.stringify(work.id)}`,
        `profile=${work.profileId}`,
        `language=${work.language}`,
        `status=${work.status}`,
        `lineage=${JSON.stringify(work.lineage)}`,
        "Artifacts:",
        ...(artifacts.length > 0 ? artifacts.map((artifact) => (
          `- artifact=${JSON.stringify(artifact.artifactId)} | kind=${artifact.kind} | status=${artifact.status} | path=${JSON.stringify(artifact.path)}`
        )) : ["- none"]),
      ].join("\n"), { kind: "work_inspected", workId: work.id, title: work.title,
        profileId: work.profileId, language: work.language, status: work.status, lineage: work.lineage, artifacts });
    },
  };
}

const GrepParams = Type.Object({
  bookId: Type.String({ description: "Book ID to search within" }),
  pattern: Type.String({ description: "Search pattern (plain text or regex)" }),
});

export function createGrepTool(projectRoot: string): AgentTool<typeof GrepParams> {
  const worksRoot = join(projectRoot, "works");

  return {
    name: "grep",
    description:
      "Search for a text pattern across a book's story/ and chapters/ directories. Returns matching lines.",
    label: "Search",
    parameters: GrepParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof GrepParams>,
    ): Promise<AgentToolResult<undefined>> {
      try {
        const bookDir = safeBooksPath(worksRoot, join(params.bookId, "source"));
        const regex = new RegExp(params.pattern, "gi");
        const results: string[] = [];

        async function searchDir(dir: string, prefix: string) {
          let entries: string[];
          try {
            entries = await readdir(dir);
          } catch {
            return; // directory doesn't exist
          }
          for (const entry of entries) {
            const fullPath = join(dir, entry);
            const entryStat = await stat(fullPath);
            if (entryStat.isDirectory()) {
              await searchDir(fullPath, `${prefix}${entry}/`);
            } else if (entry.endsWith(".md") || entry.endsWith(".txt") || entry.endsWith(".json")) {
              const content = await readFile(fullPath, "utf-8");
              const lines = content.split("\n");
              for (let i = 0; i < lines.length; i++) {
                if (regex.test(lines[i])) {
                  results.push(`${prefix}${entry}:${i + 1}: ${lines[i]}`);
                  regex.lastIndex = 0; // reset for next test
                }
              }
            }
          }
        }

        await Promise.all([
          searchDir(join(bookDir, "story"), "story/"),
          searchDir(join(bookDir, "chapters"), "chapters/"),
        ]);

        if (results.length === 0) {
          return textResult(`No matches for "${params.pattern}" in book "${params.bookId}".`);
        }

        return textResult(results.join("\n"));
      } catch (err) {
        throw new Error(`Grep failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Ls Tool
// ---------------------------------------------------------------------------

const LsParams = Type.Object({
  bookId: Type.String({ description: "Book ID" }),
  subdir: Type.Optional(
    Type.String({ description: "Subdirectory within the book, e.g. 'story', 'chapters', 'story/runtime'" }),
  ),
});

export function createLsTool(projectRoot: string): AgentTool<typeof LsParams> {
  const worksRoot = join(projectRoot, "works");

  return {
    name: "ls",
    description: "List files in a Work source directory. Returns canonical project-relative paths that can be passed directly to workspace__read.",
    label: "List Files",
    parameters: LsParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof LsParams>,
    ): Promise<AgentToolResult<undefined>> {
      try {
        const base = safeBooksPath(worksRoot, join(params.bookId, "source"));
        const subdir=toPosixPath(params.subdir??'').replace(/^source(?:\/|$)/u,'');
        const target = subdir ? safeBooksPath(base, subdir) : base;

        const entries = await readdir(target);
        const details: string[] = [];

        for (const entry of entries) {
          const fullPath = join(target, entry);
          try {
            const entryStat = await stat(fullPath);
            const suffix = entryStat.isDirectory() ? "/" : ` (${entryStat.size} bytes)`;
            details.push(`${toPosixPath(join("works", params.bookId, "source", subdir, entry))}${suffix}`);
          } catch {
            details.push(toPosixPath(join("works", params.bookId, "source", subdir, entry)));
          }
        }

        if (details.length === 0) {
          return textResult(`Directory is empty: ${params.bookId}/${params.subdir ?? ""}`);
        }

        return textResult(details.join("\n"));
      } catch (err) {
        throw new Error(
          `Failed to list "${params.bookId}/${params.subdir ?? ""}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    },
  };
}
