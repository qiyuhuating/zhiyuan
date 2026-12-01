import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureNodeRuntimePinFiles, evaluateNodeRuntimeSupport, inspectNodeRuntimePinFiles, parseNodeMajor } from "../runtime-requirements.js";

describe("project bootstrap", () => {
  const originalHome = process.env.HOME;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "inkos-bootstrap-"));
    process.env.HOME = tempDir;
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates a minimal Studio-first project when none exists", async () => {
    const { ensureProjectDirectoryInitialized } = await import("../project-bootstrap.js");

    const initialized = await ensureProjectDirectoryInitialized(tempDir, { language: "zh" });

    expect(initialized).toBe(true);
    const config = JSON.parse(await readFile(join(tempDir, "inkos.json"), "utf-8"));
    expect(config.name).toMatch(/^inkos-bootstrap-/);
    expect(config.version).toBe("0.1.0");
    expect(config.llm.configSource).toBe("studio");
    expect(config.llm.service).toBe("custom");
    expect(config.llm.model).toBe("");
    expect(config.llm.baseUrl).toBe("");
    await expect(readFile(join(tempDir, ".nvmrc"), "utf-8")).resolves.toBe("26.14.0\n");
    await expect(readFile(join(tempDir, ".node-version"), "utf-8")).resolves.toBe("26.14.0\n");
  }, 20_000);

  it("does not overwrite support files when auto-initializing", async () => {
    await writeFile(join(tempDir, ".env"), "EXISTING=1\n", "utf-8");
    await writeFile(join(tempDir, ".gitignore"), "CUSTOM\n", "utf-8");

    const { ensureProjectDirectoryInitialized } = await import("../project-bootstrap.js");
    await ensureProjectDirectoryInitialized(tempDir, { language: "zh" });

    await expect(readFile(join(tempDir, ".env"), "utf-8")).resolves.toBe("EXISTING=1\n");
    const gitignore = await readFile(join(tempDir, ".gitignore"), "utf-8");
    expect(gitignore).toContain("CUSTOM\n");
    expect(gitignore).toContain(".env\n");
    expect(gitignore).toContain("node_modules/\n");
    expect(gitignore).toContain(".DS_Store\n");
  });

  it("preserves an existing .gitignore when explicitly initializing", async () => {
    await writeFile(join(tempDir, ".gitignore"), "dist/\n# keep me\n", "utf-8");

    const { initializeProjectDirectory } = await import("../project-bootstrap.js");
    await initializeProjectDirectory(tempDir, { language: "zh" });

    const gitignore = await readFile(join(tempDir, ".gitignore"), "utf-8");
    expect(gitignore).toContain("dist/\n# keep me\n");
    expect(gitignore).toContain(".env\n");
    expect(gitignore).toContain("node_modules/\n");
    expect(gitignore).toContain(".DS_Store\n");
  });

  it("returns false when the directory is already an InkOS project", async () => {
    await writeFile(join(tempDir, "inkos.json"), "{}\n", "utf-8");
    const { ensureProjectDirectoryInitialized } = await import("../project-bootstrap.js");

    await expect(ensureProjectDirectoryInitialized(tempDir, { language: "zh" })).resolves.toBe(false);
  });
});

describe('runtime-requirements', () => {
  let tempRoot: string;

  describe("runtime requirements", () => {
    beforeEach(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), "inkos-runtime-requirements-"));
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it("parses Node major versions", () => {
      expect(parseNodeMajor("v20.17.0")).toBe(20);
      expect(parseNodeMajor("v26.14.0")).toBe(26);
    });

    it("rejects runtimes outside the supported Node 26 LTS range", () => {
      const result = evaluateNodeRuntimeSupport({
        nodeVersion: "v20.17.0",
        hasNodeSqlite: false,
      });

      expect(result.ok).toBe(false);
      expect(evaluateNodeRuntimeSupport({nodeVersion:"v22.16.0",hasNodeSqlite:true}).ok).toBe(false);
      expect(evaluateNodeRuntimeSupport({nodeVersion:"v24.16.0",hasNodeSqlite:true}).ok).toBe(false);
      expect(evaluateNodeRuntimeSupport({nodeVersion:"v26.13.0",hasNodeSqlite:true}).ok).toBe(false);
      expect(evaluateNodeRuntimeSupport({nodeVersion:"v27.0.0",hasNodeSqlite:true}).ok).toBe(false);
      expect(evaluateNodeRuntimeSupport({nodeVersion:"v26.14.0",hasNodeSqlite:true}).ok).toBe(true);
      expect(result.detail).toContain("v20.17.0");
    });

    it("accepts supported runtimes", () => {
      const result = evaluateNodeRuntimeSupport({
        nodeVersion: "v26.14.0",
        hasNodeSqlite: true,
      });

      expect(result.ok).toBe(true);
      expect(result.detail).toContain("v26.14.0");
    });

    it("reports missing node runtime pin files", async () => {
      const status = await inspectNodeRuntimePinFiles(tempRoot);

      expect(status.ok).toBe(false);
      expect(status.detail).toContain(".nvmrc");
      expect(status.detail).toContain(".node-version");
    });

    it("writes node runtime pin files for old projects", async () => {
      const repair = await ensureNodeRuntimePinFiles(tempRoot);

      expect(repair.updated).toBe(true);
      expect(repair.written).toEqual([".nvmrc", ".node-version"]);
      await expect(readFile(join(tempRoot, ".nvmrc"), "utf-8")).resolves.toBe("26.14.0\n");
      await expect(readFile(join(tempRoot, ".node-version"), "utf-8")).resolves.toBe("26.14.0\n");

      const status = await inspectNodeRuntimePinFiles(tempRoot);
      expect(status.ok).toBe(true);
    });
  });
});