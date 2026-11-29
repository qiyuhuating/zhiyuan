import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { BigIntStats } from "node:fs";

import { fileFingerprint, isStableFileFingerprint } from "./file-fingerprint.js";

/** Process-local bounded cache. Every hit revalidates the source file identity. */
export class FingerprintFileCache<T> {
  private readonly entries = new Map<string, { fingerprint: string; revision: string; stable: boolean; bytes: number; value: T }>();
  private bytes = 0;

  constructor(
    private readonly decode: (text: string) => T,
    private readonly maxEntries = 256,
    private readonly maxBytes = 8 * 1024 * 1024,
  ) {}

  private remove(path: string): void {
    const old = this.entries.get(path);
    if (!old) return;
    this.bytes -= old.bytes;
    this.entries.delete(path);
  }

  async read(path: string): Promise<T> {
    return (await this.readVersioned(path)).value;
  }

  async readVersioned(path: string): Promise<{ value: T; revision?: string }> {
    const key = resolve(path);
    let before: BigIntStats;
    try {
      before = await stat(key, { bigint: true });
    } catch (error) {
      this.remove(key);
      throw error;
    }
    const identity = fileFingerprint(before);
    const cached = this.entries.get(key);
    const stable = isStableFileFingerprint(before);
    if (stable && cached?.stable && cached.fingerprint === identity) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return { value: cached.value, revision: cached.revision };
    }
    const content = await readFile(key);
    const revision = "sha256:" + createHash("sha256").update(content).digest("hex");
    const value = cached?.revision === revision ? cached.value : this.decode(content.toString("utf8"));
    const after = await stat(key, { bigint: true });
    const bytes = content.length;
    this.remove(key);
    // Recent writes are rehashed on each access; no timestamp-only reuse until
    // the bytes themselves have been verified outside the timestamp window.
    if (identity !== fileFingerprint(after)) return { value };
    if (bytes > this.maxBytes) return { value, revision };
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      this.remove(this.entries.keys().next().value!);
    }
    this.entries.set(key, { fingerprint: identity, revision, stable, bytes, value });
    this.bytes += bytes;
    return { value, revision };
  }
}
