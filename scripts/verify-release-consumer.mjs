import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const npm = process.env.npm_execpath;
if (!npm?.endsWith("npm-cli.js")) throw Error("Run using npm run verify:consumer");
const temporary = await mkdtemp(join(tmpdir(), "zhiyuan-consumer-"));
const consumer = join(temporary, "consumer");
const run = (args, cwd = workspace, options = {}) => execFileSync(process.execPath, args, { cwd, stdio: "inherit", ...options });
try {
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), '{"name":"zhiyuan-consumer-smoke","version":"0.0.0","private":true,"type":"module"}');
  const packs = [];
  for (const name of ["core", "studio", "cli"]) {
    const cwd = join(workspace, "packages", name);
    try {
      run([join(workspace, "scripts/prepare-package-for-publish.mjs")], cwd);
      const output = run([npm, "pack", "--ignore-scripts", "--workspaces=false", "--json", "--pack-destination", temporary], cwd, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
      const [pack] = JSON.parse(output);
      packs.push(join(temporary, pack.filename));
      console.log("Packed " + pack.filename);
    } finally {
      run([join(workspace, "scripts/restore-package-json.mjs")], cwd);
    }
  }
  run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--workspaces=false", ...packs], consumer);
  const installed = join(consumer, "node_modules", "@actalk");
  for (const name of ["inkos-core", "inkos-studio", "inkos"]) {
    const manifest = JSON.parse(await readFile(join(installed, name, "package.json"), "utf8"));
    for (const value of Object.values(manifest.dependencies ?? {})) assert.ok(!value.startsWith("workspace:"), name);
  }
  const core = join(installed, "inkos-core");
  const files = ["pi-agent-core/dist/agent-loop.js", "pi-agent-core/dist/agent.js", "pi-agent-core/dist/types.d.ts", "pi-ai/dist/utils/transcript.js"];
  for (const file of files) {
    const expected = await readFile(join(workspace, "packages/core/dist/vendor", file));
    const actual = await readFile(join(core, "dist/vendor", file));
    assert.equal(createHash("sha256").update(actual).digest("hex"), createHash("sha256").update(expected).digest("hex"), file);
  }
  for (const name of ["pi-ai", "pi-agent-core"]) {
    try {
      await readFile(join(consumer, "node_modules/@earendil-works", name, "package.json"));
      throw Error("External Pi unexpectedly installed: " + name);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  run(["--input-type=module", "-e", "import { PipelineRunner } from '@actalk/inkos-core'; if (!PipelineRunner) throw Error('missing PipelineRunner'); console.log('Installed Core import OK')"], consumer);
  const cli = join(installed, "inkos/dist/index.js");
  run([cli, "--version"], consumer);
  run([cli, "init", "workspace", "--lang", "zh"], consumer);
  const probe = `import assert from "node:assert/strict";
import { join } from "node:path";
import { startStudioServer } from "./node_modules/@actalk/inkos-studio/dist/api/server.js";
const server = await startStudioServer(join(process.cwd(), "workspace"), 0, {staticDir: join(process.cwd(), "node_modules/@actalk/inkos-studio/dist")});
try {
  const base = "http://127.0.0.1:" + server.address().port;
  assert.equal((await fetch(base)).status, 200);
  const response = await fetch(base + "/api/v1/books");
  assert.equal(response.status, 200);
  console.log("Installed Studio HTTP and static assets OK");
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}`;
  await writeFile(join(consumer, "studio-probe.mjs"), probe);
  run([join(consumer, "studio-probe.mjs")], consumer, {timeout: 30_000});
  const loopbackEnv={...process.env,NO_PROXY:"127.0.0.1",no_proxy:"127.0.0.1"};
  for(const key of ["INKOS_LLM_PROXY_URL","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"])
    delete loopbackEnv[key];
  run([join(workspace,"scripts/verify-studio-request-replay.mjs"),consumer,installed],consumer,{
    env:loopbackEnv,timeout:30_000,
  });
  run([join(workspace, "benchmarks/active-tool-loop-replay.mjs")], workspace, {
    env: {...process.env, ZHIYUAN_BENCH_CORE_DIST: join(core, "dist")},
    timeout: 120_000,
  });
  console.log("Isolated npm consumer verified: Core, CLI, Studio and Agent replay");
} finally {
  await rm(temporary, {recursive: true, force: true});
}
