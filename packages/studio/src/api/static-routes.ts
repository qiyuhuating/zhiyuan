import type { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";

const contentTypes: Record<string, string> = {
  js: "application/javascript", css: "text/css", svg: "image/svg+xml",
  png: "image/png", ico: "image/x-icon", json: "application/json",
  woff2: "font/woff2", woff: "font/woff",
};

export async function registerStudioStaticRoutes(app: Hono, staticDir: string, desktop = false): Promise<string | undefined> {
  const root = resolve(staticDir);
  const assets = resolve(root, "assets");
  app.get("/assets/*", async c => {
    const file = resolve(root, "." + c.req.path);
    const rel = relative(assets, file);
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return c.notFound();
    try {
      return new Response(await readFile(file), {
        headers: {
          "Content-Type": contentTypes[file.split(".").pop() ?? ""] ?? "application/octet-stream",
          // Only content-addressed build assets are immutable; never cache project data.
          ...(desktop && /-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|svg|png|webp)$/.test(rel)
            ? { "Cache-Control": "private, max-age=31536000, immutable" } : {}),
        },
      });
    } catch { return c.notFound(); }
  });
  let indexHtml: string;
  try { indexHtml = await readFile(resolve(root, "index.html"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (desktop) {
    // Start the authenticated reads during HTML parsing, while V8 loads the UI modules.
    // The promises are one-shot startup reads, not a persistent data cache.
    const startup = '<script>(()=>{const read=path=>fetch(path,{credentials:"same-origin"}).then(r=>r.ok?r.json():null).catch(()=>null);const createdAt=Date.now();const entries=[["/api/v1/project",{createdAt,result:read("/api/v1/project")}]];if(!location.hash||location.hash==="#/"){const library=read("/api/v1/startup-library");for(const [path,key] of [["books","books"],["works","works"],["interactive-films","films"]])entries.push(["/api/v1/"+path,{createdAt,result:library.then(value=>value?.[key]??null)}])}window.__zhiyuanStartupReads=new Map(entries);})();</script>';
    indexHtml = indexHtml.replace("<head>", "<head>" + startup);
  }
  app.get("*", c => c.req.path.startsWith("/api/v1/") ? c.notFound() : c.html(indexHtml, 200, {"Cache-Control":"no-store"}));
  return indexHtml;
}
