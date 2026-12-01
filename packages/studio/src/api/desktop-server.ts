import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createDesktopSessionFetch } from "./desktop-session.js";
import { registerStudioStaticRoutes } from "./static-routes.js";

/** Static assets can be served before either the read-side or Agent graph loads. */
export async function startDesktopStudioServer(
  root: string, port: number,
  options: { readonly staticDir: string; readonly desktopSession: { readonly token: string; readonly initialHash: "" | "#/services" } },
): Promise<ServerType> {
  const app = new Hono();
  let api: Promise<ReturnType<typeof import("./desktop-api.js")["createDesktopApi"]>> | undefined;
  const loadApi = () => {
    if (api) return api;
    const pending = import("./desktop-api.js").then(({createDesktopApi}) => createDesktopApi(root));
    api = pending;
    void pending.catch(() => { if (api === pending) api = undefined; });
    return pending;
  };
  app.use("/*", async (c,next) => {
    const origin=c.req.header("Origin");
    if (origin && origin !== new URL(c.req.url).origin) return c.json({error:{code:"STUDIO_ORIGIN_FORBIDDEN",message:"This browser origin is not allowed to access Studio."}},403);
    await next();
  });
  app.all("/api/v1/*",async c=>{
    const pending=loadApi();
    let engine:Awaited<typeof pending>;
    try { engine=await pending; }
    catch (error) {
      if(api===pending)api=undefined;
      console.error("Desktop read-side initialization failed:",error);
      return c.json({error:{code:"STUDIO_INITIALIZATION_FAILED",message:"Failed to initialize the project."}},500);
    }
    return engine.fetch(c.req.raw);
  });
  const document = await registerStudioStaticRoutes(app,options.staticDir,true);
  const {token,initialHash}=options.desktopSession;
  const fetch=createDesktopSessionFetch(token,initialHash,app.fetch,document);
  return new Promise<ServerType>((resolve,reject)=>{
    const server=serve({fetch,port,hostname:"127.0.0.1"},()=>{
      server.off("error",reject);
      resolve(server);
      // Begin loading the read-side graph while the native WebView initializes.
      // Actual requests still await this exact promise and project recovery.
      setImmediate(() => { if (server.listening) void loadApi().catch(() => {}); });
    });
    server.once("error",reject);
  });
}
