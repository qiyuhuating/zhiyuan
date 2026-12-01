import { mkdtemp, mkdir, writeFile, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LibraryProgressProjection } from "../state/library-progress-projection.js";

it("persists verified progress, invalidates external changes and rebuilds corrupt cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "library-projection-"));
  const book = join(root, "works", "book", "source");
  const chapters = join(book, "chapters");
  const index = join(chapters, "index.json");
  const cache = join(root, ".inkos", "library-progress-v1.json");
  const now = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 10000);
  try {
    await mkdir(chapters, { recursive: true });
    await writeFile(index, JSON.stringify([{ number: 1 }]));
    await writeFile(join(chapters, "0001_a.md"), "chapter");
    let projection = await LibraryProgressProjection.open(root);
    expect(await projection.read(book)).toBe(1);
    await projection.persist();
    const first = await readFile(cache, "utf8");
    expect(JSON.parse(first).entries).toHaveLength(1);
    projection = await LibraryProgressProjection.open(root);
    expect(await projection.read(book)).toBe(1);
    await projection.persist();
    expect(await readFile(cache, "utf8")).toBe(first);

    await writeFile(join(chapters, "0002_b.md"), "chapter");
    await writeFile(index, JSON.stringify([{ number: 1 }, { number: 2 }]));
    projection = await LibraryProgressProjection.open(root);
    expect(await projection.read(book)).toBe(2);
    await projection.persist();

    await rename(join(chapters, "0002_b.md"), join(chapters, "0003_b.md"));
    projection = await LibraryProgressProjection.open(root);
    await expect(projection.read(book)).rejects.toThrow("Chapter index/files disagree");

    await rename(join(chapters, "0003_b.md"), join(chapters, "0002_b.md"));
    await writeFile(cache, "invalid json");
    projection = await LibraryProgressProjection.open(root);
    expect(await projection.read(book)).toBe(2);
    await projection.persist();
    expect(JSON.parse(await readFile(cache, "utf8")).entries).toHaveLength(1);
  } finally {
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
