import { Type } from "@sinclair/typebox";
import { expect, it, vi } from "vitest";
import { CapabilityRegistry, CreativeEpisodeStore, CreativeHarnessRuntime, createBuiltInWorkProfileRegistry, defineCapabilityAction } from "../harness/index.js";

it("enforces read-only plan mode even with explicit confirmation", async () => {
  const registry = new CapabilityRegistry();
  const write = vi.fn(async () => ({ status: "success" as const, summary: "written", artifacts: [], observations: [] }));
  registry.register({
    id: "workspace", title: "Workspace", description: "", actions: [
      defineCapabilityAction({ id: "inspect", title: "Inspect", description: "", risk: "read", parameters: Type.Object({}), async execute() { return { status:"success", summary:"observed", artifacts:[], observations:[] }; } }),
      defineCapabilityAction({ id: "write", title: "Write", description: "", risk: "recoverable-write", parameters: Type.Object({}), execute: write }),
      defineCapabilityAction({ id: "delete", title: "Delete", description: "", risk: "destructive-write", parameters: Type.Object({}), execute: write }),
    ],
  });
  const episodes = new CreativeEpisodeStore(":memory:");
  try {
    const runtime = new CreativeHarnessRuntime("/unused", registry, createBuiltInWorkProfileRegistry(), episodes);
    const plan = runtime.startEpisode({ profileId: "workspace-default", mode: "plan" });
    const invoke = (actionId: string) => runtime.executeAction({ handle: plan, capabilityId:"workspace", actionId, parameters:{}, source:"explicit", confirmed:true });
    expect((await invoke("inspect")).summary).toBe("observed");
    for (const action of ["write","delete"]) await expect(invoke(action)).rejects.toMatchObject({code:"PLAN_MODE_READ_ONLY"});
    expect(write).not.toHaveBeenCalled();
    expect(episodes.listEvents(plan.episode.id).filter(event => event.type === "action-confirmation-required")).toHaveLength(2);
    expect(episodes.listEvents(plan.episode.id)[0]?.payload).toMatchObject({mode:"plan"});
    runtime.finishEpisode(plan,"completed");
    const chat = runtime.startEpisode({profileId:"workspace-default"});
    await runtime.executeAction({handle:chat,capabilityId:"workspace",actionId:"write",parameters:{},source:"explicit",confirmed:true});
    expect(write).toHaveBeenCalledTimes(1);
    runtime.finishEpisode(chat,"completed");
  } finally { episodes.close(); }
});
