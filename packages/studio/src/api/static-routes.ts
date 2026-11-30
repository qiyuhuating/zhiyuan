import type { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";

const contentTypes: Record<string, string> = {
  js: "application/javascript", css: "text/css", svg: "image/svg+xml",
  png: "image/png", ico: "image/x-icon", json: "application/json",
  woff2: "font/woff2", woff: "font/woff",
};

export async function registerStudioStaticRoutes(app: Hono, staticDir: string): Promise<void> {
  const root = resolve(staticDir);
  const assets = resolve(root, "assets");
  app.get("/assets/*", async c => {
    const file = resolve(root, "." + c.req.path);
    const rel = relative(assets, file);
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return c.notFound();
    try {
      return new Response(await readFile(file), {
        headers: { "Content-Type": contentTypes[file.split(".").pop() ?? ""] ?? "application/octet-stream" },
      });
    } catch { return c.notFound(); }
  });
  let indexHtml: string;
  try { indexHtml = await readFile(resolve(root, "index.html"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  app.get("*", c => c.req.path.startsWith("/api/v1/") ? c.notFound() : c.html(indexHtml));
}
