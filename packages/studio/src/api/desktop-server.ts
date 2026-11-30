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
  app.use("/*", async (c,next) => {
    const origin=c.req.header("Origin");
    if (origin && origin !== new URL(c.req.url).origin) return c.json({error:{code:"STUDIO_ORIGIN_FORBIDDEN",message:"This browser origin is not allowed to access Studio."}},403);
    await next();
  });
  app.all("/api/v1/*",async c=>{
    const pending=api??=(import("./desktop-api.js").then(({createDesktopApi})=>createDesktopApi(root)));
    let engine:Awaited<typeof pending>;
    try { engine=await pending; }
    catch (error) {
      if(api===pending)api=undefined;
      console.error("Desktop read-side initialization failed:",error);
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
