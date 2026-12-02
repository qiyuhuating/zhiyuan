import { Hono } from "hono";
import { CreativeEpisodeStore, LLMConfigurationError, StateManager, loadProjectConfig, recoverAtomicFileSets, type NodeImageDeps, type ProjectConfig } from "@actalk/inkos-core";
import { join } from "node:path";
import { ApiError } from "./errors.js";
import { cors } from "hono/cors";
import { isSafeBookId } from "./safety.js";
import { registerStartupReadRoutes } from "./startup-read-routes.js";
import { loadProjectConfigSnapshot } from "@actalk/inkos-core/utils/config-loader";
import { registerStudioEvents } from "./studio-event-bus.js";
import { serve, type ServerType } from "@hono/node-server";
import { registerStudioStaticRoutes } from "./static-routes.js";
import { createDesktopSessionFetch } from "./desktop-session.js";
import { createStudioPipelineContext } from "./studio-pipeline-context.js";
import { createStudioSessionRuntime } from "./studio-session-runtime.js";
import { registerWorkRoutes, registerProfileRoutes } from "./studio-work-routes.js";
import { registerGoalRoutes } from "./studio-goal-routes.js";
import { registerBookCreateRoutes, registerBookGenerationRoutes, registerBookMaintenanceRoutes } from "./studio-book-routes.js";
import { registerChapterRoutes, registerChapterReviewRoutes, registerStyleRoutes } from "./studio-chapter-routes.js";
import { registerTruthReadRoutes, registerTruthListRoutes, registerTruthWriteRoutes } from "./studio-truth-routes.js";
import { registerServiceRoutes } from "./studio-service-routes.js";
import { registerSkillRoutes } from "./studio-skill-routes.js";
import { registerProjectFiles, registerProjectConfig, registerLogRoutes, registerProjectLanguage, registerProjectSettings } from "./studio-project-routes.js";
import { registerDaemonRoutes } from "./studio-daemon-routes.js";
import { registerPlayRoutes } from "./studio-play-routes.js";
import { registerSessionRoutes } from "./studio-session-routes.js";
import { registerAgentRoutes } from "./studio-agent-routes.js";
import { registerImportRoutes } from "./studio-import-routes.js";
import { registerRadarDoctorRoutes } from "./studio-radar-routes.js";
import { registerTranslationRoutes } from "./studio-translation-routes.js";
import { registerStoryGraphRoutes } from "./studio-story-routes.js";

// --- Server factory ---

export function createStudioServer(_initialConfig: ProjectConfig, root: string, overrides: { readonly nodeImageGenerator?: NodeImageDeps; readonly hostname?: string; readonly allowedOrigins?: readonly string[] } = {}) {
  const app = new Hono();
  const state = new StateManager(root);
  const recoveryStore = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
  try {
    const recovered = recoveryStore.recoverInterruptedEpisodes();
    if (recovered > 0) {
      console.warn(`[studio] Recovered ${recovered} interrupted creative episode${recovered === 1 ? "" : "s"}.`);
    }
  } finally {
    recoveryStore.close();
  }
  const pipeline=createStudioPipelineContext(root);
  const sessionRuntime=createStudioSessionRuntime(root, pipeline.currentProjectLanguage);


  const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  const bindHostname = overrides.hostname?.trim().toLowerCase() || "127.0.0.1";
  const allowedOrigins = new Set((overrides.allowedOrigins ?? []).map(origin => new URL(origin).origin));
  const allowedHosts = new Set([...loopbackHosts, ...[...allowedOrigins].map(origin => new URL(origin).hostname)]);
  app.use("/*", async (c, next) => {
    const url = new URL(c.req.url);
    // A loopback listener must not become an API for an arbitrary DNS name.
    // Explicit network binding retains its configured network scope.
    if (loopbackHosts.has(bindHostname) && !allowedHosts.has(url.hostname)) {
      throw new ApiError(403, "STUDIO_HOST_FORBIDDEN", "This host is not allowed for the local Studio server.");
    }
    const origin = c.req.header("Origin");
    if (origin && origin !== url.origin && !allowedOrigins.has(origin)) {
      throw new ApiError(403, "STUDIO_ORIGIN_FORBIDDEN", "This browser origin is not allowed to access Studio.");
    }
    await next();
  });
  // Only origins admitted above receive CORS headers; rejected requests never
  // reach readers, mutations or preflight handling.
  app.use("/*", cors({ origin: origin => origin || undefined }));

  // Structured error handler — ApiError returns typed JSON, others return 500
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    }
    if (error instanceof LLMConfigurationError) {
      return c.json({ error: { code: "LLM_CONFIG_ERROR", message: error.message } }, 400);
    }
    const goalErrorCode=(error as {code?:unknown}).code;
    if(new URL(c.req.url).pathname.startsWith("/api/v1/goals/") && typeof goalErrorCode==="string" && goalErrorCode.startsWith("GOAL_")){
      return c.json({error:{code:goalErrorCode,message:error.message}},409);
    }
    console.error("[studio] Unexpected server error", { method: c.req.method, path: new URL(c.req.url).pathname, aborted: c.req.raw.signal.aborted }, error);
    return c.json(
      { error: { code: "INTERNAL_ERROR", message: "Unexpected server error." } },
      500,
    );
  });

  // BookId validation middleware — blocks path traversal on all book routes
  app.use("/api/v1/books/:id/*", async (c, next) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) {
      throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
    }
    await next();
  });
  app.use("/api/v1/books/:id", async (c, next) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) {
      throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
    }
    await next();
  });

  registerStartupReadRoutes(app, root, async () => {
    const snapshot = await loadProjectConfigSnapshot(root, { consumer: "studio", requireApiKey: false });
    return snapshot;
  });
  registerWorkRoutes(app, root);

  registerGoalRoutes(app, root, pipeline);

  registerProfileRoutes(app, root);

  registerBookCreateRoutes(app, root, state, pipeline);

  registerChapterRoutes(app, root, state, pipeline);

  registerTruthReadRoutes(app, state);

  registerBookGenerationRoutes(app, root, state, pipeline);


  // --- SSE ---
  registerStudioEvents(app, sessionRuntime.loadReconciledTaskSnapshot);
  registerServiceRoutes(app, root, pipeline);

  registerSkillRoutes(app, root);

  registerProjectFiles(app, root);

  registerProjectConfig(app, root);

  registerTruthListRoutes(app, state);

  registerDaemonRoutes(app, pipeline);

  registerLogRoutes(app, root);

  registerPlayRoutes(app, root);

  registerSessionRoutes(app, root, sessionRuntime);

  registerAgentRoutes(app, root, state, pipeline, sessionRuntime);

  registerProjectLanguage(app, root);

  registerChapterReviewRoutes(app, root, state, pipeline);

  registerProjectSettings(app, root);

  registerTruthWriteRoutes(app, state);

  registerBookMaintenanceRoutes(app, root, state, pipeline);

  registerStyleRoutes(app, root, pipeline);

  registerImportRoutes(app, root, state, pipeline);

  registerRadarDoctorRoutes(app, root, state, pipeline);

  registerTranslationRoutes(app, root, pipeline);

  registerStoryGraphRoutes(app, root, overrides);


  return app;
}

// Recover and validate once before exposing any production API.
export async function initializeStudioApi(root: string, options?: { readonly hostname?: string; readonly allowedOrigins?: readonly string[] }) {
  await recoverAtomicFileSets(root, true);
  const config = await loadProjectConfig(root, { consumer: "studio", requireApiKey: false });
  return createStudioServer(config, root, options);
}

// --- Standalone runner ---

export async function startStudioServer(
  root: string,
  port = 4567,
  options?: { readonly staticDir?: string; readonly hostname?: string; readonly allowedOrigins?: readonly string[];
    readonly desktopSession?: { readonly token: string; readonly initialHash: "" | "#/services" } },
): Promise<ServerType> {
  const app = await initializeStudioApi(root, options);
  if (options?.staticDir) await registerStudioStaticRoutes(app, options.staticDir);

  const hostname = options?.hostname?.trim() || "127.0.0.1";
  if (options?.desktopSession && hostname !== "127.0.0.1") {
    throw new Error("Desktop Studio must bind to the IPv4 loopback address.");
  }
  const fetch = options?.desktopSession
    ? createDesktopSessionFetch(options.desktopSession.token, options.desktopSession.initialHash, app.fetch)
    : app.fetch;
  return new Promise<ServerType>((resolve, reject) => {
    const server = serve({ fetch, port, hostname }, info => {
      server.off("error", reject);
      console.log("InkOS Studio running on http://" + hostname + ":" + info.port);
      resolve(server);
    });
    server.once("error", reject);
  });
}
