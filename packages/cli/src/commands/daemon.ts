import { Command } from "commander";
import { Scheduler } from "@actalk/inkos-core/pipeline/scheduler";
import { loadConfig, findProjectRoot, buildPipelineConfig, log, logError } from "../utils.js";
import { createWriteStream, type WriteStream } from "node:fs";
import { writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

const PID_FILE = "inkos.pid";

export const upCommand = new Command("up")
  .description("Start the InkOS daemon (autonomous mode)")
  .option("-q, --quiet", "Suppress console output")
  .action(async (opts) => {
    let logStream: WriteStream | undefined;
    let pidPath: string | undefined;
    let scheduler: Scheduler | undefined;
    let shutdown: (()=>void) | undefined;
    let ownsPid = false;
    let failed = false;
    try {
      const config = await loadConfig();
      const root = findProjectRoot();

      // Atomically acquire the PID file; never remove a different daemon's file.
      pidPath = join(root, PID_FILE);
      try {
        await writeFile(pidPath, String(process.pid), {encoding:"utf-8",flag:"wx"});
        ownsPid = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existingPid = await readFile(pidPath,"utf-8");
        throw new Error(`Daemon already running (PID: ${existingPid.trim()}). Run 'inkos down' first.`);
      }

      log("Starting InkOS daemon...");
      log(`  Write cycle: ${config.daemon.schedule.writeCron}`);
      log(`  Radar scan: ${config.daemon.schedule.radarCron}`);
      log(`  Max concurrent books: ${config.daemon.maxConcurrentBooks}`);
      log("");

      // File logging for daemon
      const logPath = join(root, "inkos.log");
      logStream = createWriteStream(logPath, { flags: "a" });

      scheduler = new Scheduler({
        ...buildPipelineConfig(config, root, { logFile: logStream, quiet: opts.quiet }),
        radarCron: config.daemon.schedule.radarCron,
        writeCron: config.daemon.schedule.writeCron,
        maxConcurrentBooks: config.daemon.maxConcurrentBooks,
        chaptersPerCycle: config.daemon.chaptersPerCycle,
        retryDelayMs: config.daemon.retryDelayMs,
        cooldownAfterChapterMs: config.daemon.cooldownAfterChapterMs,
        maxChaptersPerDay: config.daemon.maxChaptersPerDay,
        onChapterComplete: (bookId, chapter) => {
          log(`  [+] ${bookId} Ch.${chapter}`);
        },
        onError: (bookId, error) => {
          logError(`${bookId}: ${error.message}`);
        },
      });

      const stopped = new Promise<void>(resolve=>{
        shutdown = ()=>{
          scheduler!.stop();
          resolve();
        };
      });
      process.on("SIGINT",shutdown!);
      process.on("SIGTERM",shutdown!);
      await scheduler.start();
      if(scheduler.isRunning) log("Daemon running. Press Ctrl+C to stop.");
      await stopped;
    } catch (error) {
      failed = true;
      logError(`Failed to start daemon: ${error}`);
    } finally {
      if(shutdown) {
        process.removeListener("SIGINT",shutdown);
        process.removeListener("SIGTERM",shutdown);
      }
      scheduler?.stop();
      await scheduler?.drain();
      logStream?.end();
      if(ownsPid && pidPath) {
        try { await unlink(pidPath); }
        catch(error) {
          if((error as NodeJS.ErrnoException).code!=="ENOENT") {
            failed=true;
            logError(`Failed to remove daemon PID file: ${error}`);
          }
        }
      }
    }
    if(failed) process.exit(1);
  });

export const downCommand = new Command("down")
  .description("Stop the InkOS daemon")
  .action(async () => {
    const root = findProjectRoot();
    const pidPath = join(root, PID_FILE);

    try {
      const pid = (await readFile(pidPath, "utf-8")).trim();
      try {
        process.kill(parseInt(pid, 10), "SIGTERM");
        log(`Daemon (PID: ${pid}) stopping; waiting for admitted tasks to drain.`);
      } catch(error) {
        if((error as NodeJS.ErrnoException).code!=="ESRCH") throw error;
        log(`Daemon (PID: ${pid}) not found. Cleaning up.`);
        await unlink(pidPath);
      }
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==="ENOENT") log("No daemon running.");
      else {logError(String(error));process.exitCode=1;}
    }
  });
