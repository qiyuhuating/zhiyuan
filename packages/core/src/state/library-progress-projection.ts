import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileFingerprint, isStableFileFingerprint } from "../utils/file-fingerprint.js";
import { resolveDurableStoryProgress } from "./state-bootstrap.js";

type Entry = { fingerprint: string; chapters: number };
const MAX_ENTRIES = 4096;
const MAX_BYTES = 2 * 1024 * 1024;

// Only chapter membership matters here: the index and the chapter directory
// must both have unchanged, stable identities. Never use this display cache
// to choose the next writable chapter.
async function revision(bookDir: string): Promise<string | undefined> {
  const directory = join(bookDir, "chapters");
  try {
    const [dir, index] = await Promise.all([
      stat(directory, { bigint: true }),
      stat(join(directory, "index.json"), { bigint: true }),
    ]);
    if (!dir.isDirectory() || !index.isFile() || !dir.ino || !index.ino ||
        !isStableFileFingerprint(dir) || !isStableFileFingerprint(index)) return undefined;
    return fileFingerprint(dir) + "/" + fileFingerprint(index);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class LibraryProgressProjection {
  private readonly entries = new Map<string, Entry>();
  private readonly used = new Map<string, Entry>();
  private constructor(private readonly file: string) {}

  static async open(root: string): Promise<LibraryProgressProjection> {
    const projection = new LibraryProgressProjection(join(root, ".inkos", "library-progress-v1.json"));
    try {
      if ((await stat(projection.file)).size > MAX_BYTES) return projection;
      const raw = JSON.parse(await readFile(projection.file, "utf8"));
      if (raw?.version !== 1 || !Array.isArray(raw.entries) || raw.entries.length > MAX_ENTRIES) return projection;
      for (const pair of raw.entries) {
        if (!Array.isArray(pair) || typeof pair[0] !== "string") continue;
        const item = pair[1];
        if (typeof item?.fingerprint === "string" && Number.isSafeInteger(item.chapters) && item.chapters >= 0) {
          projection.entries.set(pair[0], { fingerprint: item.fingerprint, chapters: item.chapters });
        }
      }
    } catch { /* A missing or damaged derived cache is rebuilt from authority. */ }
    return projection;
  }

  async read(bookDir: string): Promise<number> {
    const key = resolve(bookDir);
    const before = await revision(key);
    const cached = this.entries.get(key);
    if (before !== undefined && cached?.fingerprint === before) {
      this.used.set(key, cached);
      return cached.chapters;
    }
    const chapters = await resolveDurableStoryProgress({ bookDir: key });
    if (before !== undefined && before === await revision(key)) {
      this.used.set(key, { fingerprint: before, chapters });
    }
    return chapters;
  }

  async persist(): Promise<void> {
    if (this.used.size > MAX_ENTRIES) return;
    if (this.entries.size === this.used.size && [...this.used].every(([key, value]) => {
      const old = this.entries.get(key);
      return old?.fingerprint === value.fingerprint && old.chapters === value.chapters;
    })) return;
    const data = JSON.stringify({ version: 1, entries: [...this.used] });
    if (Buffer.byteLength(data) > MAX_BYTES) return;
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
      await rename(temporary, this.file);
    } catch { /* Cache persistence must not affect an authoritative read. */ }
    finally { await rm(temporary, { force: true }).catch(() => {}); }
  }
}
