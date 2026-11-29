import { PipelineRunner } from "./runner.js";
import { projectRuntimeAdmission, type RuntimeAdmissionQueue } from "./runtime-admission.js";
import type { PipelineConfig } from "./runner.js";
import { StateManager } from "../state/manager.js";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import type { DetectionConfig } from "../models/project.js";
import { detectChapter } from "./detection-runner.js";
import type { Logger } from "../utils/logger.js";

export interface SchedulerConfig extends PipelineConfig {
  readonly radarCron: string;
  readonly writeCron: string;
  readonly maxConcurrentBooks: number;
  readonly chaptersPerCycle: number;
  readonly retryDelayMs: number;
  readonly cooldownAfterChapterMs: number;
  readonly maxChaptersPerDay: number;
  readonly detection?: DetectionConfig;
  readonly onChapterComplete?: (bookId: string, chapter: number) => void;
  readonly onError?: (bookId: string, error: Error) => void;
}

interface ScheduledTask {
  readonly name: string;
  readonly intervalMs: number;
  readonly run: (signal: AbortSignal) => Promise<void>;
  due: number;
  inFlight?: Promise<void>;
}

export class Scheduler {
  private readonly pipeline: PipelineRunner;
  private readonly state: StateManager;
  private readonly config: SchedulerConfig;
  private readonly tasks: ScheduledTask[];
  private readonly admission: RuntimeAdmissionQueue;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private readonly inFlight = new Set<Promise<void>>();
  private lastBookId?: string;
  private dailyDate = "";
  private dailyChapterCount = 0;
  private reservedChapters = 0;

  private readonly log?: Logger;

  constructor(config: SchedulerConfig) {
    this.config = config;
    this.pipeline = new PipelineRunner(config);
    this.state = new StateManager(config.projectRoot);
    this.admission = projectRuntimeAdmission(config.projectRoot);
    this.log = config.logger?.child("scheduler");
    this.tasks = [
      { name: "scheduler", intervalMs: this.cronToMs(config.writeCron), due: Infinity, run: signal => this.runWriteCycle(signal) },
      { name: "radar", intervalMs: this.cronToMs(config.radarCron), due: Infinity, run: signal => this.runRadarScan(signal) },
    ];
  }

  async start(): Promise<void> {
    if (this.controller) return;
    if (this.inFlight.size) throw new Error("Previous scheduler run is still draining.");
    const controller = new AbortController();
    this.controller = controller;
    try {
      await this.launch(this.tasks[0]!, controller.signal);
      if (controller.signal.aborted) return;
      const now = performance.now();
      for (const task of this.tasks) task.due = now + task.intervalMs;
      this.arm(controller.signal);
    } catch (error) {
      if (this.controller === controller) this.stop();
      throw error;
    }
  }

  stop(): void {
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const task of this.tasks) task.due = Infinity;
  }

  /** Stop admission immediately; callers may await already admitted operations. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  get isRunning(): boolean {
    return this.controller !== undefined;
  }

  private arm(signal: AbortSignal): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (signal.aborted) return;
    const due = Math.min(...this.tasks.filter(task => !task.inFlight).map(task => task.due));
    if (!Number.isFinite(due)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = performance.now();
      // Earlier deadlines first; ties preserve write-before-maintenance priority.
      const ready = this.tasks.filter(task => !task.inFlight && task.due <= now).sort((a,b) => a.due - b.due);
      for (const task of ready) {
        void this.launch(task, signal).catch(error => {
          if (!signal.aborted) this.config.onError?.(task.name, error as Error);
        });
      }
      this.arm(signal);
    }, Math.max(1, Math.min(2_147_483_647, Math.ceil(due - performance.now()))));
  }

  private launch(task: ScheduledTask, signal: AbortSignal): Promise<void> {
    const run = Promise.resolve().then(() => {
      if (!signal.aborted) return task.run(signal);
    }).finally(() => {
      this.inFlight.delete(run);
      task.inFlight = undefined;
      if (signal.aborted) return;
      const now = performance.now();
      // Skip missed intervals instead of enqueueing overlapping or stale ticks.
      if (Number.isFinite(task.due)) {
        task.due += Math.max(1, Math.floor((now - task.due) / task.intervalMs) + 1) * task.intervalMs;
        this.arm(signal);
      }
    });
    task.inFlight = run;
    this.inFlight.add(run);
    return run;
  }

  private refreshDay(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dailyDate) {
      this.dailyDate = today;
      this.dailyChapterCount = 0;
    }
  }

  private isDailyCapReached(): boolean {
    this.refreshDay();
    return this.dailyChapterCount + this.reservedChapters >= this.config.maxChaptersPerDay;
  }

  private async runWriteCycle(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.isDailyCapReached()) return;
    const bookIds = [...await this.state.listBooks()].sort();
    // Round-robin cursor prevents the first N active books from monopolizing cycles.
    const after = this.lastBookId === undefined ? 0 : bookIds.findIndex(id => id > this.lastBookId!);
    const start = after < 0 ? 0 : after;
    const selected: string[] = [];
    const limit = Math.min(this.config.maxConcurrentBooks, this.config.maxChaptersPerDay - this.dailyChapterCount - this.reservedChapters);
    for (let i = 0; i < bookIds.length && selected.length < limit && !signal.aborted; i++) {
      const id = bookIds[(start + i) % bookIds.length]!;
      const config = await this.state.loadBookConfig(id);
      if (config.status === "active" || config.status === "outlining") selected.push(id);
    }
    if (signal.aborted || !selected.length) return;
    this.lastBookId = selected[selected.length - 1];
    // Keep the cycle bounded by the configured admission limit.
    const settled = await Promise.allSettled(selected.map(id => this.admission.submit({priority: 2, domain: "work:" + id, deadline: performance.now() + this.tasks[0]!.intervalMs, signal, run: () => this.processBook(id, signal)})));
    for (const result of settled) {
      if (result.status === "rejected" && !signal.aborted) this.config.onError?.("scheduler", result.reason as Error);
    }
  }

  private async wait(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    try {
      if (ms > 0) await delay(ms, undefined, { signal });
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted && (error as Error).name === "AbortError") return false;
      throw error;
    }
  }

  private async processBook(bookId: string, signal: AbortSignal): Promise<void> {
    for (let i = 0; i < this.config.chaptersPerCycle; i++) {
      if (signal.aborted || this.isDailyCapReached()) return;
      if (i > 0 && !await this.wait(this.config.cooldownAfterChapterMs, signal)) return;
      if (!await this.writeOneChapter(bookId, signal)) {
        if (signal.aborted || this.config.retryDelayMs <= 0) return;
        if (!await this.wait(this.config.retryDelayMs, signal)) return;
        if (!await this.writeOneChapter(bookId, signal)) return;
      }
    }
  }

  private async writeOneChapter(bookId: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.isDailyCapReached()) return false;
    // Reserve before the first await so parallel workers cannot overshoot the cap.
    this.reservedChapters++;
    let chapter: number;
    try {
      const result = await this.pipeline.runWithAbortSignal(signal, () => this.pipeline.writeNextChapter(bookId));
      chapter = result.chapterNumber;
      this.refreshDay();
      this.dailyChapterCount++;
    } catch (error) {
      if (!signal.aborted) this.config.onError?.(bookId, error as Error);
      return false;
    } finally {
      this.reservedChapters--;
    }
    // Notification or detection failure must not retry an already committed write.
    if (!signal.aborted && this.config.detection?.enabled) await this.runDetection(bookId, chapter);
    this.config.onChapterComplete?.(bookId, chapter);
    return true;
  }

  private async runDetection(
    bookId: string,
    chapterNumber: number,
  ): Promise<void> {
    if (!this.config.detection) return;
    try {
      const bookDir = this.state.bookDir(bookId);
      const chapterContent = await this.readChapterContent(bookDir, chapterNumber);
      await detectChapter(
        this.config.detection,
        chapterContent,
        chapterNumber,
        bookDir,
      );
    } catch (e) {
      this.config.onError?.(bookId, e as Error);
    }
  }

  private async runRadarScan(signal: AbortSignal): Promise<void> {
    await this.admission.submit({priority: 3, domain: "radar", deadline: performance.now() + this.tasks[1]!.intervalMs, signal, run: async () => { await this.pipeline.runWithAbortSignal(signal, () => this.pipeline.runRadar()); }});
  }

  private async readChapterContent(bookDir: string, chapterNumber: number): Promise<string> {
    const { readFile, readdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const chaptersDir = join(bookDir, "chapters");
    const files = await readdir(chaptersDir);
    const paddedNum = String(chapterNumber).padStart(4, "0");
    const chapterFile = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
    if (!chapterFile) {
      throw new Error(`Chapter ${chapterNumber} file not found in ${chaptersDir}`);
    }
    const raw = await readFile(join(chaptersDir, chapterFile), "utf-8");
    const lines = raw.split("\n");
    const contentStart = lines.findIndex((l, i) => i > 0 && l.trim().length > 0);
    return contentStart >= 0 ? lines.slice(contentStart).join("\n") : raw;
  }

  private cronToMs(cron: string): number {
    const parts = cron.split(" ");
    if (parts.length < 5) return 24 * 60 * 60 * 1000;

    const minute = parts[0]!;
    const hour = parts[1]!;

    // "*/N * * * *" → every N minutes
    if (minute.startsWith("*/")) {
      const interval = parseInt(minute.slice(2), 10);
      if (Number.isInteger(interval) && interval > 0) return interval * 60 * 1000;
    }

    // "0 */N * * *" → every N hours
    if (hour.startsWith("*/")) {
      const interval = parseInt(hour.slice(2), 10);
      if (Number.isInteger(interval) && interval > 0) return interval * 60 * 60 * 1000;
    }

    // Fixed time → treat as daily
    return 24 * 60 * 60 * 1000;
  }

}
