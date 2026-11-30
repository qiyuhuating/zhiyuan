import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createDesktopSessionFetch } from "./desktop-session.js";
import { registerStudioStaticRoutes } from "./static-routes.js";

/** Bind the authenticated static workbench before loading the creative engine.
 * All API calls, including reads, share the same recovery/validation barrier. */
export async function startDesktopStudioServer(
  root: string, port: number,
  options: { readonly staticDir: string; readonly desktopSession: { readonly token: string; readonly initialHash: "" | "#/services" } },
): Promise<ServerType> {
  const app = new Hono();
  let api: Promise<Awaited<ReturnType<typeof import("./server.js")["initializeStudioApi"]>>> | undefined;
  app.use("/*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin && origin !== new URL(c.req.url).origin) return c.json({error:{code:"STUDIO_ORIGIN_FORBIDDEN",message:"This browser origin is not allowed to access Studio."}},403);
    await next();
  });
  app.all("/api/v1/*", async c => {
    if (!api) {
      api = import("./server.js").then(({initializeStudioApi}) => initializeStudioApi(root,{hostname:"127.0.0.1"}));
    }
    const pending = api;
    let engine: Awaited<typeof pending>;
    try { engine = await pending; }
    catch (error) {
      if (api === pending) api = undefined;
      console.error("Desktop API initialization failed:",error);
      return c.json({error:{code:"STUDIO_INITIALIZATION_FAILED",message:"Failed to initialize the project."}},500);
    }
    return engine.fetch(c.req.raw);
  });
  await registerStudioStaticRoutes(app,options.staticDir);
  const {token,initialHash}=options.desktopSession;
  const fetch=createDesktopSessionFetch(token,initialHash,app.fetch);
  return new Promise<ServerType>((resolve,reject)=>{
    const server=serve({fetch,port,hostname:"127.0.0.1"},()=>{server.off("error",reject);resolve(server);});
    server.once("error",reject);
  });
}
