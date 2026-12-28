import { Scheduler } from "@actalk/inkos-core";
import { broadcast } from "./studio-event-bus.js";
import type { Hono } from "hono";
import type { StudioPipelineContext } from "./studio-pipeline-context.js";


export function registerDaemonRoutes(app:Hono,pipeline:StudioPipelineContext) {
  const {loadCurrentProjectConfig,buildPipelineConfig}=pipeline;

  // --- Daemon control ---

  let schedulerInstance: Scheduler | null = null;
  let schedulerStarting = false;

  app.get("/api/v1/daemon", (c) => {
    return c.json({
      running: schedulerInstance?.isRunning ?? false,
    });
  });

  app.post("/api/v1/daemon/start", async (c) => {
    if (schedulerStarting || schedulerInstance) {
      return c.json({ error: "Daemon already running or draining" }, 400);
    }
    schedulerStarting = true;
    try {
      const currentConfig = await loadCurrentProjectConfig();
      const scheduler = new Scheduler({
        ...(await buildPipelineConfig()),
        radarCron: currentConfig.daemon.schedule.radarCron,
        writeCron: currentConfig.daemon.schedule.writeCron,
        maxConcurrentBooks: currentConfig.daemon.maxConcurrentBooks,
        chaptersPerCycle: currentConfig.daemon.chaptersPerCycle,
        retryDelayMs: currentConfig.daemon.retryDelayMs,
        cooldownAfterChapterMs: currentConfig.daemon.cooldownAfterChapterMs,
        maxChaptersPerDay: currentConfig.daemon.maxChaptersPerDay,
        onChapterComplete: (bookId, chapter) => {
          broadcast("daemon:chapter", { bookId, chapter });
        },
        onError: (bookId, error) => {
          broadcast("daemon:error", { bookId, error: error.message });
        },
      });
      schedulerInstance = scheduler;
      broadcast("daemon:started", {});
      void scheduler.start().catch((e) => {
        const error = e instanceof Error ? e : new Error(String(e));
        if (schedulerInstance === scheduler) {
          scheduler.stop();
          schedulerInstance = null;
          broadcast("daemon:stopped", {});
        }
        broadcast("daemon:error", { bookId: "scheduler", error: error.message });
      });
      return c.json({ ok: true, running: true });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    } finally {
      schedulerStarting = false;
    }
  });

  app.post("/api/v1/daemon/stop", async (c) => {
    if (!schedulerInstance?.isRunning) {
      return c.json({ error: "Daemon not running" }, 400);
    }
    const scheduler = schedulerInstance;
    scheduler.stop();
    await scheduler.drain();
    if (schedulerInstance === scheduler) schedulerInstance = null;
    broadcast("daemon:stopped", {});
    return c.json({ ok: true, running: false });
  });
}
