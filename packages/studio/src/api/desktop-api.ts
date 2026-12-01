import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { recoverAtomicFileSets } from "@actalk/inkos-core/utils/atomic-file-set";
import { loadProjectConfigSnapshot } from "@actalk/inkos-core/utils/config-loader";
import { registerStartupReadRoutes } from "./startup-read-routes.js";
import { registerStudioEvents } from "./studio-event-bus.js";
import { ApiError } from "./errors.js";
import { loadBookSession } from "@actalk/inkos-core/interaction/book-session-store";
import { ChatRequestStore } from "./chat-request-store.js";
import { loadStudioTaskSnapshot } from "./task-store.js";

type Snapshot = Awaited<ReturnType<typeof loadProjectConfigSnapshot>>;

/** Initialize only the read-side graph. Production actions load the engine on demand. */
export function createDesktopApi(root:string) {
  const app = new Hono();
  let ready = false;
  let preparation: Promise<Snapshot> | undefined;
  let api: Promise<ReturnType<typeof import("./server.js")["createStudioServer"]>> | undefined;
  const requestStore = new ChatRequestStore(root);
  const freshConfig = () => loadProjectConfigSnapshot(root, { consumer: "studio", requireApiKey: false });
  const prepare = () => {
    if (ready) return;
    return preparation ??= (async () => {
      await recoverAtomicFileSets(root, true);
      const snapshot = await freshConfig();
      ready = true;
      return snapshot;
    })().finally(() => { preparation = undefined; });
  };
  const readProject = async () => (await prepare()) ?? await freshConfig();

  const dispatchEngine = async (request: Request): Promise<Response> => {
    if (!api) {
      api = Promise.all([import("./server.js"),readProject()]).then(([{createStudioServer},snapshot]) =>
        createStudioServer(snapshot.config,root,{hostname:"127.0.0.1"}));
    }
    const pending = api;
    let engine: Awaited<typeof pending>;
    try { engine = await pending; }
    catch (error) {
      if (api === pending) api = undefined;
      console.error("Desktop API initialization failed:",error);
      return Response.json({error:{code:"STUDIO_INITIALIZATION_FAILED",message:"Failed to initialize the project."}},{status:500});
    }
    return engine.fetch(request);
  };
  app.onError((error,c) => {
    if (error instanceof ApiError) return c.json({error:{code:error.code,message:error.message}},error.status as 400);
    console.error("Desktop API error:",error);
    return c.json({error:{code:"INTERNAL_ERROR",message:"Unexpected server error."}},500);
  });
  app.use("/api/v1/*",async(c,next)=>{
    // /project handles validation errors itself and shares the first config read.
    if(c.req.path!=="/api/v1/project") await prepare();
    await next();
  });
  registerStartupReadRoutes(app,root,readProject);
  app.get("/api/v1/sessions/:sessionId",async c=>{
    if (api) return dispatchEngine(c.req.raw);
    const id=c.req.param("sessionId");
    const [session, task, chatRequest]=await Promise.all([
      loadBookSession(root,id),loadStudioTaskSnapshot(root,id),requestStore.load(id),
    ]);
    if(api) return dispatchEngine(c.req.raw);
    if(!session) return c.json({error:"Session not found"},404);
    // Persisted or live execution state must use the full reconciliation path.
    if(api || task || chatRequest) return dispatchEngine(c.req.raw);
    return c.json({session,chatRequest:null});
  });
  app.get("/api/v1/goals",async c=>{
    if (!c.req.query("sessionId")) throw new ApiError(400,"GOAL_SESSION_REQUIRED","Session required.");
    if(api) return dispatchEngine(c.req.raw);
    try { await stat(join(root,".inkos","goals.sqlite")); }
    catch(error) {
      if((error as NodeJS.ErrnoException).code==="ENOENT" && !api) return c.json({goals:[]});
      if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    }
    return dispatchEngine(c.req.raw);
  });
  registerStudioEvents(app,undefined,dispatchEngine);
  app.get("/api/v1/daemon",c=>api?dispatchEngine(c.req.raw):c.json({running:false}));
  app.all("/api/v1/*",c=>dispatchEngine(c.req.raw));
  // Recovery is still mandatory. Begin it while the native WebView initializes;
  // the first authenticated API request awaits the same preparation promise.
  void prepare()?.catch(() => {});
  return app;
}
