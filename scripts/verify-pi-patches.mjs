import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.execArgv.includes("--experimental-import-meta-resolve")) {
  throw new Error("Run with --experimental-import-meta-resolve to resolve Pi from the consumer package");
}

const workspace = fileURLToPath(new URL("../", import.meta.url));
const core = resolve(process.argv[2] ?? join(workspace, "packages/core"));
const parent = pathToFileURL(join(core, "dist/index.js")).href;
const manifest = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"));
const patches = Object.entries(manifest.pnpm.patchedDependencies)
  .filter(([key]) => key.startsWith("@earendil-works/"));

if (patches.length === 0) throw new Error("No pinned Pi patches found");

let checked = 0;
for (const [key, patchPath] of patches) {
  const separator = key.lastIndexOf("@");
  const name = key.slice(0, separator);
  const version = key.slice(separator + 1);
  const entry = fileURLToPath(import.meta.resolve(name, parent));
  const packageRoot = dirname(dirname(entry));
  const installed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (installed.name !== name || installed.version !== version) {
    throw new Error(`Unexpected Pi package at ${packageRoot}: ${installed.name}@${installed.version}`);
  }

  const patch = await readFile(join(workspace, patchPath), "utf8");
  const files = [...patch.matchAll(/^diff --git a\/([^\r\n]+) b\/([^\r\n]+)\r?\nindex [a-f0-9]+\.\.([a-f0-9]+)(?: \d+)?\r?$/gm)];
  if (files.length === 0 || files.length !== (patch.match(/^diff --git /gm) ?? []).length) {
    throw new Error(`Unsupported patch format: ${patchPath}`);
  }

  for (const [, before, after, expected] of files) {
    if (before !== after || expected.length !== 40) {
      throw new Error(`Expected full Git postimage for ${name}/${after}`);
    }
    const data = await readFile(join(packageRoot, after));
    const actual = createHash("sha1")
      .update(`blob ${data.length}\0`)
      .update(data)
      .digest("hex");
    if (actual !== expected) {
      throw new Error(`Pi patch mismatch: ${name}/${after}\nexpected ${expected}\nactual   ${actual}`);
    }
    checked++;
    console.log(`OK ${name}@${version}/${after}`);
  }
}
console.log(`Verified ${checked} patched Pi files from ${core}`);
