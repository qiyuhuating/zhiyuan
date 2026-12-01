import { defineConfig } from "vite";

// Bundle the loopback host into one module. Keep the read/agent graph lazy
// and shared with standalone Studio; the dynamic import resolves next to it.
export default defineConfig({
  ssr: { noExternal: ["hono", "@hono/node-server"] },
  build: {
    ssr: "src/api/desktop-server.ts",
    outDir: "dist/api",
    emptyOutDir: false,
    target: "node22",
    rollupOptions: {
      external: ["./desktop-api.js"],
      output: { entryFileNames: "desktop-server.bundle.js", inlineDynamicImports: true },
    },
  },
});
