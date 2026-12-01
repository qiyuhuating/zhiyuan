import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";

const resources = resolve(process.argv[2] ?? ".desktop-bundle");
const root = await mkdtemp(join(tmpdir(), "zhiyuan desktop smoke "));
async function run(phase) {
  const start = performance.now();
  const child = spawn(join(resources, "node.exe"), [join(resources, "runtime.mjs"), root], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"], cwd: root,
  });
  const exit = once(child, "close");
  let stderr = "";
  child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    const ready = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error("Desktop startup timed out.")), 240000);
      lines.on("line", line => {
        const match = /^ZHIYUAN_READY (\d+) ([a-f0-9]{64})$/.exec(line);
        if (match) resolve({ port: Number(match[1]), token: match[2] });
      });
      child.once("exit", code => reject(Error("Runtime exited " + code + ": " + stderr)));
      child.once("error", reject);
    });
    clearTimeout(timer);
    const url = "http://127.0.0.1:" + ready.port;
    assert.equal((await fetch(url)).status, 403);
    const path = "/__zhiyuan/start/" + ready.token;
    const entry = await fetch(url + path);
    assert.equal(entry.status, 200);
    const cookie = entry.headers.get("set-cookie").split(";")[0];
    assert.match(await entry.text(), phase === "first" ? /#\/services/ : /history\.replaceState\(null,\s*\x27\x27,\s*"\/"\)/);
    assert.equal((await fetch(url + path)).status, 403);
    const index = await fetch(url, { headers: { cookie } });
    assert.equal(index.status, 200);
    const html = await index.text();
    const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(asset, "Compiled Studio JS entry is missing.");
    assert.equal((await fetch(url + asset, { headers: { cookie } })).status, 200);
    const books = await fetch(url + "/api/v1/books", { headers: { cookie } });
    assert.equal(books.status, 200);
    assert.equal((await fetch(url + "/api/v1/books", { headers: { cookie, origin: "https://example.org" } })).status, 403);
    assert.equal(JSON.parse(await readFile(join(root, "workspace", "inkos.json"), "utf8")).language, "zh");
    console.log(JSON.stringify({ phase, startupAndHttpMs: Math.round(performance.now() - start),
      port: ready.port, indexBytes: Buffer.byteLength(html), books: await books.json(),
      cacheDirectories: (await readdir(join(root, "runtime"))).length }));
    child.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0, stderr);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await exit;
  }
}
try {
  await run("first");
  await run("cached");
} finally {
  await rm(root, { recursive: true, force: true });
}