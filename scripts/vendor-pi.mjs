import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const core = resolve(fileURLToPath(new URL("../packages/core/", import.meta.url)));
const manifest = JSON.parse(await readFile(join(core, "package.json"), "utf8"));
const ts = createRequire(join(core, "package.json"))("typescript");
const dist = join(core, "dist");
const vendor = join(dist, "vendor");
const names = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai"];
const parent = pathToFileURL(join(core, "package.json")).href;
execFileSync(process.execPath, ["--experimental-import-meta-resolve", fileURLToPath(new URL("verify-pi-patches.mjs", import.meta.url))], { stdio: "inherit" });
const packages = new Map();
for (const name of names) {
  const source = dirname(dirname(fileURLToPath(import.meta.resolve(name, parent))));
  const upstream = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const destination = join(vendor, name.split("/")[1]);
  for (const [dependency, version] of Object.entries(upstream.dependencies)) {
    if (!names.includes(dependency) && manifest.dependencies[dependency] !== version) {
      throw Error("Declare vendored Pi runtime dependency: " + dependency + "@" + version);
    }
  }
  await mkdir(destination, { recursive: true });
  await cp(join(source, "dist"), join(destination, "dist"), { recursive: true });
  await cp(join(source, "README.md"), join(destination, "README.md"));
  await cp(fileURLToPath(new URL("../patches/pi-LICENSE", import.meta.url)), join(destination, "LICENSE"));
  await writeFile(join(destination, "package.json"), JSON.stringify(upstream, null, 2) + "\n");
  packages.set(name, { destination, exports: upstream.exports });
}

function targetFor(specifier) {
  for (const [name, info] of packages) {
    if (specifier !== name && !specifier.startsWith(name + "/")) continue;
    const key = specifier === name ? "." : "." + specifier.slice(name.length);
    let target = info.exports[key];
    if (!target) {
      for (const [pattern, value] of Object.entries(info.exports)) {
        if (!pattern.endsWith("*") || !key.startsWith(pattern.slice(0, -1))) continue;
        const suffix = key.slice(pattern.length - 1);
        target = typeof value === "string" ? value.replace("*", suffix) : value.import.replace("*", suffix);
        break;
      }
    }
    const path = typeof target === "string" ? target : target?.import;
    if (!path) throw Error("Unknown vendored Pi export: " + specifier);
    return join(info.destination, path);
  }
}

let rewritten = 0;
async function rewrite(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { await rewrite(path); continue; }
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".d.ts")) continue;
    const original = await readFile(path, "utf8");
    const source = path.startsWith(vendor + (process.platform === "win32" ? "\\" : "/")) ? original.replaceAll("\r\n", "\n") : original;
    if (!source.includes("@earendil-works/pi-")) {
      if (source !== original) await writeFile(path, source);
      continue;
    }
    const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const edits = [];
    function visit(node) {
      if (ts.isStringLiteralLike(node)) {
        const parent = node.parent;
        if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node ||
          ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent) ||
          ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const target = targetFor(node.text);
          if (target) {
            let specifier = relative(dirname(path), target).replaceAll("\\", "/");
            if (!specifier.startsWith(".")) specifier = "./" + specifier;
            edits.push([node.getStart(ast), node.getEnd(), JSON.stringify(specifier)]);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    if (!edits.length) {
      if (source !== original) await writeFile(path, source);
      continue;
    }
    let result = source;
    for (const [start, end, replacement] of edits.reverse()) result = result.slice(0, start) + replacement + result.slice(end);
    await writeFile(path, result);
    rewritten++;
  }
}
await rewrite(dist);
console.log("Vendored patched Pi 1.7.0; rewrote imports in " + rewritten + " compiled modules.");
