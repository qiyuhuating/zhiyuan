import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { enableCompileCache } from "node:module";

const traceStart = performance.now();
const trace = stage => { if (process.env.ZHIYUAN_STARTUP_TRACE) console.error(`STARTUP_TRACE sidecar pid=${process.pid} stage=${stage} ms=${(performance.now()-traceStart).toFixed(3)}`); };
const resource = dirname(fileURLToPath(import.meta.url));
const [data, requestedProject] = process.argv.slice(2);
if (!data || !isAbsolute(data)) throw Error("Desktop data path is required.");
const prepareOnly = requestedProject === "--prepare-runtime";
// Node manages version-specific cache entries. Correctness never depends on a cache hit.
if (!prepareOnly) enableCompileCache(join(data, "module-cache"));
const abort = new AbortController();
let server;
if (!prepareOnly) {
  process.stdin.resume();
  process.stdin.once("end", () => {
    abort.abort();
    if (!server) return;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
const hash = (file) => new Promise((resolve, reject) => {
  const h = createHash("sha256");
  const stream = createReadStream(file);
  stream.on("data", chunk => h.update(chunk));
  stream.on("error", reject);
  stream.on("end", () => resolve(h.digest("hex")));
});
function child(root, name) {
  if (typeof name !== "string" || !name || name.includes("\\") || isAbsolute(name)) throw Error("Invalid runtime path.");
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw Error("Runtime path escapes its root.");
  return path;
}
async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

// Drain each bounded batch before rollback so no outstanding filesystem work
// can recreate entries after the staging directory is removed.
async function eachBatch(entries, operation) {
  for (let offset = 0; offset < entries.length; offset += 16) {
    abort.signal.throwIfAborted();
    const outcomes = await Promise.allSettled(entries.slice(offset, offset + 16).map(operation));
    const failed = outcomes.find(outcome => outcome.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function prepareRuntime() {
  const digest = (await readFile(join(resource, "runtime.sha256"), "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid bundled runtime checksum.");
  const cache = join(data, "runtime");
  const target = join(cache, digest);
  const studioApi = join(target, "node_modules", "@actalk", "inkos-studio", "dist", "api");
  if ((await Promise.all([
    exists(join(target, ".ready")),
    exists(join(target, "dist", "project-bootstrap.js")),
    exists(join(studioApi, "server.js")),
    exists(join(studioApi, "desktop-server.bundle.js")),
    exists(join(studioApi, "desktop-api.js")),
  ])).every(Boolean)) return target;
  await mkdir(cache, { recursive: true });
  const archive = join(resource, "runtime.tar.gz");
  if (await hash(archive) !== digest) throw Error("Bundled runtime checksum mismatch.");
  const stage = join(cache, ".extract-" + randomUUID());
  await mkdir(stage);
  try {
    // Windows 10 (1803+) and Windows 11 provide this OS component.
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    await promisify(execFile)(tar, ["-xzf", archive, "-C", stage], { windowsHide: true, signal: abort.signal });
    const links = JSON.parse(await readFile(join(stage, "desktop-junctions.json"), "utf8"));
    if (!Array.isArray(links)) throw Error("Invalid runtime junction manifest.");
    await eachBatch(links, async entry => {
      abort.signal.throwIfAborted();
      if (!Array.isArray(entry) || entry.length !== 2) throw Error("Invalid runtime junction entry.");
      const [name, targetName] = entry;
      const path = child(stage, name);
      const destination = targetName === "." ? stage : child(stage, targetName);
      if (!(await lstat(destination)).isDirectory()) throw Error("Missing runtime dependency target.");
      // Absolute Windows junctions must be created at their final location;
      // leave them until after the atomic directory move.
      if (await exists(path)) throw Error("Unexpected runtime junction path.");
    });
    if (await exists(target)) await rm(target, { recursive: true, force: true });
    await rename(stage, target);
    try {
      await eachBatch(links, async ([name, targetName]) => {
        abort.signal.throwIfAborted();
        await symlink(targetName === "." ? target : child(target, targetName), child(target, name), "junction");
      });
      await writeFile(join(target, ".ready"), digest, { flag: "wx" });
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
    return target;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

try {
  const app = await prepareRuntime();
  trace("runtime-prepared");
  if (prepareOnly) {
    process.stdout.write("ZHIYUAN_RUNTIME_PREPARED\n");
    process.exit(0);
  }
  abort.signal.throwIfAborted();
  const project = requestedProject ? resolve(requestedProject) : join(data, "workspace");
  const studio = join(app, "node_modules", "@actalk", "inkos-studio", "dist");
  const [created, { startDesktopStudioServer }] = await Promise.all([
    import(pathToFileURL(join(app, "dist", "project-bootstrap.js")).href)
      .then(({ ensureProjectDirectoryInitialized }) => ensureProjectDirectoryInitialized(project, { language: "zh" })),
    import(pathToFileURL(join(studio, "api", "desktop-server.bundle.js")).href),
  ]);
  trace("project-and-host-loaded");
  const token = randomBytes(32).toString("hex");
  abort.signal.throwIfAborted();
  server = await startDesktopStudioServer(project, 0, {
    staticDir: studio,
    desktopSession: { token, initialHash: created ? "#/services" : "" },
  });
  abort.signal.throwIfAborted();
  const address = server.address();
  if (!address || typeof address === "string" || !address.port) throw Error("Desktop Studio did not bind a port.");
  trace("listener-ready");
  process.stdout.write("ZHIYUAN_READY " + address.port + " " + token + "\n");
} catch (error) {
  if (!abort.signal.aborted) console.error("Desktop startup failed:", error);
  process.exit(abort.signal.aborted ? 0 : 1);
}
