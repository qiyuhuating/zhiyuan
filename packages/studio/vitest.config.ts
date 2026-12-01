import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
      // Subpath aliases must precede the bare package alias: a string alias also
      // matches `<key>/...`, so the bare entry would otherwise swallow these.
      // The app/build resolves these subpaths via core's package.json "exports"
      // (browser-safe, zod-only); tests resolve them to source like the bare pkg.
      "@actalk/inkos-core/interactive-film/evaluator": resolve(__dirname, "../core/src/interactive-film/evaluator.ts"),
      "@actalk/inkos-core/interactive-film/graph-schema": resolve(__dirname, "../core/src/interactive-film/graph-schema.ts"),
      "@actalk/inkos-core/forecast/schema": resolve(__dirname, "../core/src/forecast/schema.ts"),
      "@actalk/inkos-core/llm/api-format": resolve(__dirname, "../core/src/llm/api-format.ts"),
      "@actalk/inkos-core/utils/atomic-file-set": resolve(__dirname, "../core/src/utils/atomic-file-set.ts"),
      "@actalk/inkos-core/utils/llm-env": resolve(__dirname, "../core/src/utils/llm-env.ts"),
      "@actalk/inkos-core/utils/config-loader": resolve(__dirname, "../core/src/utils/config-loader.ts"),
      "@actalk/inkos-core/state/manager": resolve(__dirname, "../core/src/state/manager.ts"),
      "@actalk/inkos-core/harness/work-store": resolve(__dirname, "../core/src/harness/work-store.ts"),
      "@actalk/inkos-core/interaction/book-session-store": resolve(__dirname, "../core/src/interaction/book-session-store.ts"),
      "@actalk/inkos-core/interactive-film/graph-store": resolve(__dirname, "../core/src/interactive-film/graph-store.ts"),
      "@actalk/inkos-core/llm/secrets": resolve(__dirname, "../core/src/llm/secrets.ts"),
      "@actalk/inkos-core/llm/providers/index": resolve(__dirname, "../core/src/llm/providers/index.ts"),
      "@actalk/inkos-core/llm/service-presets": resolve(__dirname, "../core/src/llm/service-presets.ts"),
      "@actalk/inkos-core/utils/llm-endpoint-auth": resolve(__dirname, "../core/src/utils/llm-endpoint-auth.ts"),
      "@actalk/inkos-core": resolve(__dirname, "../core/src/index.ts"),
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    fileParallelism: false,
    // server.ts is large enough that first-load esbuild transforms can exceed
    // Vitest's default 5s timeout on a cold full-suite run.
    testTimeout: 30_000,
  },
});
