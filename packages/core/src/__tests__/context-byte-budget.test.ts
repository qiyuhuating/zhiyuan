import { describe, expect, it } from "vitest";
import { compileContext, ContextByteOverflowError, ContextSourceRegistry, type ContextFragment } from "../harness/context-compiler.js";
import { createHarnessContextTransform } from "../harness/agent-context.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";

const profile = createBuiltInWorkProfileRegistry().require("workspace-default");
const request = { projectRoot: "/tmp", work: null, profile, actionId: "draft", intent: "continue" };
const recipe = { id: "test", sourceIds: ["fixture"] };
function registry(fragments: ContextFragment[]) {
  const sources = new ContextSourceRegistry();
  sources.register({ id: "fixture", load: async () => fragments });
  return sources;
}
const canon: ContextFragment = { id: "canon", source: "canon", protection: "protected", priority: 100, content: "事实不可更改" };
const history: ContextFragment = { id: "history", source: "history", protection: "compressible", priority: 1, content: "😀".repeat(100) };
describe("independent context byte budget", () => {
  it("compacts byte-heavy text even if it fits the token budget", async () => {
    const result = await compileContext({ recipe, request, sources: registry([canon, history]), budgetTokens: 1000, budgetBytes: 160,
      compiler: async ({ maxBytes, fragments }) => {
        expect(maxBytes).toBeLessThan(160);
        expect(fragments.map(f => f.id)).toEqual(["history"]);
        return { content: "Earlier event.", sourceIds: ["history"] };
      } });
    expect(result.trace.compressionTriggered).toBe(true);
    expect(result.markdown).toContain(canon.content);
    expect(result.trace.finalBytes).toBe(Buffer.byteLength(result.markdown));
    expect(result.trace.finalBytes).toBeLessThanOrEqual(160);
  });
  it("rejects protected overflow and oversized compaction results", async () => {
    await expect(compileContext({recipe, request, sources: registry([canon]), budgetTokens: 1000, budgetBytes: 8})).rejects.toBeInstanceOf(ContextByteOverflowError);
    await expect(compileContext({recipe, request, sources: registry([canon, history]), budgetTokens: 1000, budgetBytes: 160,
      compiler: async () => ({content: history.content, sourceIds: ["history"]})})).rejects.toBeInstanceOf(ContextByteOverflowError);
  });
  it("enforces the independent byte limit on actual agent message frames", async () => {
    const transform = createHarnessContextTransform({ projectRoot: "/tmp", work: null, profile, budgetTokens: 1000, budgetBytes: 128 });
    await expect(transform([{role:"user",content:"😀".repeat(100),timestamp:1}])).rejects.toBeInstanceOf(ContextByteOverflowError);
    const messages = await transform([{role:"user",content:"continue",timestamp:1}]);
    expect(messages).toHaveLength(1);
  });
});
