import { describe, expect, it } from "vitest";
import { moveNodeDelta, addNodeDelta, addChoiceDelta, removeChoiceDelta, removeChoicesDelta, removeNodeDelta } from "../lib/story-editor-deltas";
import { StoryNodeSchema, StoryGraphSchema } from "@actalk/inkos-core";
import { layoutStoryGraph } from "../lib/story-flow-layout";
import { computePhaseProgress, computeStaleFlags } from "../lib/film-wizard-progress";

const node = StoryNodeSchema.parse({ id: "s", type: "branch", title: "T", choices: [{ id: "c1", text: "A", targetNodeId: "e" }] });

describe("editor delta builders", () => {
  it("moveNodeDelta upserts the node with new position, preserving fields", () => {
    const d = moveNodeDelta(node, 12, 34) as { delta: { nodes: { upsert: any[] } } };
    const up = d.delta.nodes.upsert[0];
    expect(up.position).toEqual({ x: 12, y: 34 });
    expect(up.choices[0].targetNodeId).toBe("e"); // preserved
  });
  it("addNodeDelta upserts the given node", () => {
    const d = addNodeDelta(StoryNodeSchema.parse({ id: "n2", type: "normal", choices: [] })) as { delta: { nodes: { upsert: any[] } } };
    expect(d.delta.nodes.upsert[0].id).toBe("n2");
  });
  it("addChoiceDelta appends a choice to the source node", () => {
    const d = addChoiceDelta(node, { id: "c2", text: "新选项", targetNodeId: "e2" }) as { delta: { nodes: { upsert: any[] } } };
    const up = d.delta.nodes.upsert[0];
    expect(up.choices.map((c: any) => c.id)).toEqual(["c1", "c2"]);
  });
  it("removeChoiceDelta drops the choice from the source node", () => {
    const d = removeChoiceDelta(node, "c1") as { delta: { nodes: { upsert: any[] } } };
    expect(d.delta.nodes.upsert[0].choices).toEqual([]);
  });
  it("removeChoicesDelta drops multiple choices in a single delta", () => {
    const multiNode = StoryNodeSchema.parse({
      id: "m",
      type: "branch",
      title: "Multi",
      choices: [
        { id: "c1", text: "A", targetNodeId: "e1" },
        { id: "c2", text: "B", targetNodeId: "e2" },
        { id: "c3", text: "C", targetNodeId: "e3" },
      ],
    });
    const d = removeChoicesDelta(multiNode, ["c1", "c3"]) as { delta: { nodes: { upsert: any[] } } };
    const remaining = d.delta.nodes.upsert[0].choices;
    expect(remaining.map((c: any) => c.id)).toEqual(["c2"]);
  });
  it("removeNodeDelta removes by id", () => {
    const d = removeNodeDelta("x") as { delta: { nodes: { remove: string[] } } };
    expect(d.delta.nodes.remove).toEqual(["x"]);
  });
});

describe('story-flow-layout', () => {
  const g = StoryGraphSchema.parse({
    schemaVersion: 1, projectId: "p", title: "T", variables: [],
    nodes: [
      { id: "s", type: "start", title: "开场", choices: [{ id: "c1", text: "A", targetNodeId: "m" }, { id: "c2", text: "B", targetNodeId: "ghost" }] },
      { id: "m", type: "branch", title: "中段", choices: [{ id: "c3", text: "go", targetNodeId: "e" }] },
      { id: "e", type: "ending", title: "结局", choices: [] },
    ],
    endings: [{ id: "g1", nodeId: "e", title: "end", type: "good" }],
  });

  describe("layoutStoryGraph", () => {
    it("positions nodes left-to-right by BFS depth", () => {
      const byId = Object.fromEntries(layoutStoryGraph(g).nodes.map((n) => [n.id, n]));
      expect(byId.s.position.x).toBe(0);
      expect(byId.m.position.x).toBeGreaterThan(byId.s.position.x);
      expect(byId.e.position.x).toBeGreaterThan(byId.m.position.x);
    });
    it("builds an edge per valid choice (with label) and skips dangling targets", () => {
      const edges = layoutStoryGraph(g).edges;
      const c1 = edges.find((e) => e.id === "s->c1");
      expect(c1).toBeDefined();
      expect(c1?.source).toBe("s");
      expect(c1?.target).toBe("m");
      expect(c1?.label).toBe("A");
      expect(edges.some((e) => e.target === "ghost")).toBe(false);
    });
    it("carries node type + label in data", () => {
      const nodes = layoutStoryGraph(g).nodes;
      expect(nodes.find((n) => n.id === "e")?.data.nodeType).toBe("ending");
      expect(nodes.find((n) => n.id === "s")?.data.label).toBe("开场");
    });
    it("places an unreachable node at a deeper column than reachable ones", () => {
      const g2 = StoryGraphSchema.parse({ ...g, nodes: [...g.nodes, { id: "island", type: "normal", title: "孤岛", choices: [] }] });
      const byId = Object.fromEntries(layoutStoryGraph(g2).nodes.map((n) => [n.id, n]));
      expect(byId.island.position.x).toBeGreaterThanOrEqual(byId.e.position.x);
    });
  });
});

describe('film-wizard-progress', () => {
  const empty = StoryGraphSchema.parse({ schemaVersion: 1, projectId: "p", title: "", variables: [], nodes: [], endings: [] });
  const full = StoryGraphSchema.parse({
    schemaVersion: 1, projectId: "p", title: "T",
    worldAnchor: { storyCore: "核心", theme: "信任", genre: "宫斗", worldRules: "", durationMinutes: 20 },
    characters: [{ id: "mei", name: "阿梅" }], variables: [],
    nodes: [
      { id: "s", type: "start", title: "开场", sceneDesc: "宫门", choices: [{ id: "c", text: "去", targetNodeId: "e" }] },
      { id: "e", type: "ending", title: "结局", choices: [] },
    ],
    endings: [{ id: "g", nodeId: "e", title: "好", type: "good" }],
  });

  describe("computePhaseProgress", () => {
    it("empty graph → all empty (scale always empty placeholder)", () => {
      const p = computePhaseProgress(empty);
      expect(p.world).toBe("empty");
      expect(p.structure).toBe("empty");
    });
    it("full graph → world done, structure done", () => {
      const p = computePhaseProgress(full);
      expect(p.world).toBe("done");        // worldAnchor.storyCore + a character
      expect(p.structure).toBe("done");    // start + ending + an edge
    });
  });

  describe("computeStaleFlags", () => {
    it("downstream phase visited at older rev than current → stale", () => {
      const flags = computeStaleFlags(full, { workshop: 1 }, 3);
      expect(flags.workshop).toBe(true);   // workshop recorded at rev1, graph now rev3, workshop non-empty
    });
    it("no recorded rev → not stale", () => {
      expect(computeStaleFlags(full, {}, 3).workshop).toBe(false);
    });
  });
});
