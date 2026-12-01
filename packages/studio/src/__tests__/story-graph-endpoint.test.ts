import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { gunzipSync } from "node:zlib";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveStoryGraph, StoryGraphSchema, loadStoryGraph } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";

const graph = StoryGraphSchema.parse({
  schemaVersion: 1, projectId: "demo", title: "Demo", variables: [],
  nodes: [
    { id: "s", type: "start", choices: [{ id: "c", text: "go", targetNodeId: "e" }] },
    { id: "e", type: "ending", choices: [] },
  ],
  endings: [{ id: "x", nodeId: "e", title: "end", type: "good" }],
});

describe("GET /api/v1/projects/:id/story-graph", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "if-api-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("returns the saved story graph", async () => {
    await saveStoryGraph(root, "demo", graph);
    const app = createStudioServer({} as never, root);
    const res = await app.request("/api/v1/projects/demo/story-graph");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(graph);
  });

  it("returns 404 when missing", async () => {
    const app = createStudioServer({} as never, root);
    const res = await app.request("/api/v1/projects/nope/story-graph");
    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("returns 400 for a path-traversal id", async () => {
    const app = createStudioServer({} as never, root);
    const res = await app.request("/api/v1/projects/..%2Fsecret/story-graph");
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_ID");
  });

  it("exports an interactive-film project package", async () => {
    await saveStoryGraph(root, "demo", graph);
    await mkdir(join(root, "works", "demo", "source"), { recursive: true });
    await writeFile(join(root, "works", "demo", "source", "script.md"), "# Script\n", "utf-8");
    const app = createStudioServer({} as never, root);

    const res = await app.request("/api/v1/projects/demo/export");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-disposition")).toContain("demo.tar.gz");
    const body = Buffer.from(await res.arrayBuffer());
    const tar = gunzipSync(body);
    expect(tar.toString("utf-8")).toContain("demo/story-graph.json");
    expect(tar.toString("utf-8")).toContain("demo/script.md");
  });
});

describe('story-graph-analysis-endpoint', () => {
  describe("GET /api/v1/projects/:id/story-graph/analysis", () => {
    let root: string;
    beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "if-an-")); await mkdir(join(root, "works", "p", "source"), { recursive: true }); });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    it("returns report + arcs + distribution", async () => {
      await saveStoryGraph(root, "p", StoryGraphSchema.parse({
        schemaVersion: 1, projectId: "p", title: "T", variables: [],
        nodes: [
          { id: "s", type: "start", choices: [{ id: "a", text: "A", targetNodeId: "e1" }, { id: "b", text: "B", targetNodeId: "e2" }] },
          { id: "e1", type: "ending", choices: [] }, { id: "e2", type: "ending", choices: [] },
        ],
        endings: [{ id: "g1", nodeId: "e1", title: "好", type: "good" }, { id: "b1", nodeId: "e2", title: "坏", type: "bad" }],
      }));
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/story-graph/analysis");
      expect(res.status).toBe(200);
      const body = await res.json() as { report: { issues: unknown[] }; arcs: { arcs: unknown[] }; distribution: { total: number } };
      expect(Array.isArray(body.report.issues)).toBe(true);
      expect(body.distribution.total).toBe(2);
    });

    it("404 no graph, 400 unsafe id", async () => {
      const app = createStudioServer({} as never, root);
      expect((await app.request("/api/v1/projects/nope/story-graph/analysis")).status).toBe(404);
      expect((await app.request("/api/v1/projects/..%2Fx/story-graph/analysis")).status).toBe(400);
    });
  });
});

describe('story-graph-delta-endpoint', () => {
  describe("POST /api/v1/projects/:id/story-graph/delta", () => {
    let root: string;
    beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "if-delta-")); await mkdir(join(root, "works", "p", "source"), { recursive: true }); });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    it("applies a delta and returns the new rev", async () => {
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/story-graph/delta", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delta: { worldAnchor: { storyCore: "X" } } }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { rev: number };
      expect(body.rev).toBe(1);
      expect((await loadStoryGraph(root, "p"))?.worldAnchor?.storyCore).toBe("X");
    });

    it("rejects an unsafe id with 400", async () => {
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/..%2Fx/story-graph/delta", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(res.status).toBe(400);
    });
  });
});

describe('story-graph-validation-endpoint', () => {
  describe("GET /api/v1/projects/:id/story-graph/validation", () => {
    let root: string;
    beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "if-val-")); await mkdir(join(root, "works", "p", "source"), { recursive: true }); });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    it("returns a report including IMAGE_MISSING for an imageless node", async () => {
      await saveStoryGraph(root, "p", StoryGraphSchema.parse({
        schemaVersion: 1, projectId: "p", title: "T", variables: [],
        nodes: [{ id: "s", type: "start", choices: [{ id: "c", text: "go", targetNodeId: "e" }] }, { id: "e", type: "ending", choices: [] }],
        endings: [{ id: "g1", nodeId: "e", title: "end", type: "good" }],
      }));
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/story-graph/validation");
      expect(res.status).toBe(200);
      const report = await res.json() as { ok: boolean; issues: { code: string }[] };
      expect(report.issues.map((i) => i.code)).toContain("IMAGE_MISSING");
    });

    it("404 when no graph, 400 for unsafe id", async () => {
      const app = createStudioServer({} as never, root);
      expect((await app.request("/api/v1/projects/nope/story-graph/validation")).status).toBe(404);
      expect((await app.request("/api/v1/projects/..%2Fx/story-graph/validation")).status).toBe(400);
    });
  });
});

describe('story-graph-export-endpoints', () => {
  const PNG = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);

  describe("export endpoints", () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "if-exp-"));
      const dir = join(root, "works", "p", "source", "assets", "nodes");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "s.png"), PNG);
      await saveStoryGraph(root, "p", StoryGraphSchema.parse({
        schemaVersion: 1, projectId: "p", title: "T", variables: [],
        nodes: [
          { id: "s", type: "start", title: "开场", imageSlot: { prompt: "x", assetRef: "works/p/source/assets/nodes/s.png" }, choices: [{ id: "c", text: "go", targetNodeId: "e" }] },
          { id: "e", type: "ending", title: "结局", choices: [] },
        ],
        endings: [{ id: "g1", nodeId: "e", title: "好", type: "good" }],
      }));
    });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    it("json export", async () => {
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/export/json");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain("attachment");
      const body = await res.json() as { projectId: string };
      expect(body.projectId).toBe("p");
    });
    it("ink export", async () => {
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/export/ink");
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("=== node_s ===");
    });
    it("html export inlines the image as base64 + is self-contained", async () => {
      const app = createStudioServer({} as never, root);
      const res = await app.request("/api/v1/projects/p/export/html");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("<!doctype html>");
      expect(html).toMatch(/data:image\/png;base64,/); // image inlined
    });
    it("exports projects with non-ascii ids without invalid response headers", async () => {
      const id = "测试项目";
      const dir = join(root, "works", id, "source", "assets", "nodes");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "s.png"), PNG);
      await saveStoryGraph(root, id, StoryGraphSchema.parse({
        schemaVersion: 1, projectId: id, title: "中文项目", variables: [],
        nodes: [
          { id: "s", type: "start", title: "开场", imageSlot: { prompt: "x", assetRef: `works/${id}/source/assets/nodes/s.png` }, choices: [{ id: "c", text: "go", targetNodeId: "e" }] },
          { id: "e", type: "ending", title: "结局", choices: [] },
        ],
        endings: [{ id: "g1", nodeId: "e", title: "好", type: "good" }],
      }));

      const app = createStudioServer({} as never, root);
      for (const fmt of ["json", "ink", "html"] as const) {
        const res = await app.request(`/api/v1/projects/${encodeURIComponent(id)}/export/${fmt}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toContain("attachment");
      }
    });
    it("404 no graph, 400 unsafe id", async () => {
      const app = createStudioServer({} as never, root);
      expect((await app.request("/api/v1/projects/nope/export/json")).status).toBe(404);
      expect((await app.request("/api/v1/projects/..%2Fx/export/html")).status).toBe(400);
    });
  });
});
