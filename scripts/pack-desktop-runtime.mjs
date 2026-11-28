import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";

const [source, output] = process.argv.slice(2);
if (!source || !output) throw Error("Usage: node pack-desktop-runtime.mjs <deployment> <output>");
const root = await realpath(resolve(source));
const bundle = resolve(output);
const links = [];
function inside(path) {
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw Error("Dependency is outside deployment: " + path);
  return rel.split(sep).join("/");
}
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await realpath(path);
      if (!(await lstat(target)).isDirectory()) throw Error("Unexpected non-directory runtime link: " + path);
      const name = inside(path);
      // pnpm deploy also creates one workspace self-link to the original
      // CLI directory. Rebase that exact link onto the deployed CLI root.
      const self = name === "node_modules/.pnpm/node_modules/@actalk/inkos"
        && target === await realpath(resolve("packages/cli"));
      links.push([name, self ? "." : inside(target)]);
    } else if (entry.isDirectory()) {
      await scan(path);
    } else if (!entry.isFile()) {
      throw Error("Unsupported runtime entry: " + path);
    }
  }
}
await scan(root);
for (const [name] of links) await unlink(join(root, name));
await writeFile(join(root, "desktop-junctions.json"), JSON.stringify(links), { flag: "wx" });
const archive = join(bundle, "runtime.tar.gz");
const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
execFileSync(tar, ["-czf", archive, "-C", root, "."], { stdio: "inherit", windowsHide: true });
const h = createHash("sha256");
for await (const chunk of createReadStream(archive)) h.update(chunk);
await writeFile(join(bundle, "runtime.sha256"), h.digest("hex") + "\n", "utf8");
console.log("Packaged " + links.length + " relocatable dependency junctions.");
