import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scheduler, type SchedulerConfig } from "../pipeline/scheduler.js";
import { PipelineRunner, type ChapterPipelineResult } from "../pipeline/runner.js";
import { StateManager } from "../state/manager.js";
import type { BookConfig } from "../models/book.js";

function fixture(overrides: Partial<SchedulerConfig> = {}) {
  return new Scheduler({
    projectRoot: "/scheduler-fixture", model: "fixture", client: {} as never,
    writeCron: "*/1 * * * *", radarCron: "0 */6 * * *",
    maxConcurrentBooks: 2, chaptersPerCycle: 1, retryDelayMs: 0,
    cooldownAfterChapterMs: 0, maxChaptersPerDay: 50, ...overrides,
  });
}
const result = (chapterNumber: number) => ({ chapterNumber } as ChapterPipelineResult);
function books(ids: string[]) {
  vi.spyOn(StateManager.prototype, "listBooks").mockResolvedValue(ids);
  return vi.spyOn(StateManager.prototype, "loadBookConfig").mockImplementation(async id => ({ id, status: "active" } as BookConfig));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function clock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("event-driven scheduler", () => {
  it("rotates admission fairly and does not read unadmitted active configs", async () => {
    clock();
    const load = books(["c", "a", "b"]);
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockResolvedValue(result(1));
    const scheduler = fixture();
    try {
      await scheduler.start();
      expect(write.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
      expect(load).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(write.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c", "a"]);
      expect(load).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(1);
    } finally { scheduler.stop(); await scheduler.drain(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reserves the daily limit before parallel writes", async () => {
    books(["a", "b", "c"]);
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockResolvedValue(result(1));
    const scheduler = fixture({ maxConcurrentBooks: 3, maxChaptersPerDay: 2, chaptersPerCycle: 3 });
    try {
      await scheduler.start();
      expect(write).toHaveBeenCalledTimes(2);
    } finally { scheduler.stop(); await scheduler.drain(); }
  });

  it("stops during initial work and refuses a restart until admitted work drains", async () => {
    clock();
    books(["a"]);
    const entered = deferred<void>();
    const finish = deferred<ChapterPipelineResult>();
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockImplementation(() => {
      entered.resolve();
      return finish.promise;
    });
    const scheduler = fixture({ chaptersPerCycle: 3 });
    const starting = scheduler.start();
    await entered.promise;
    scheduler.stop();
    await expect(scheduler.start()).rejects.toThrow("still draining");
    finish.resolve(result(1));
    await starting;
    await scheduler.drain();
    expect(scheduler.isRunning).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    write.mockResolvedValue(result(2));
    await scheduler.start();
    scheduler.stop();
    await scheduler.drain();
    expect(write).toHaveBeenCalledTimes(4);
  });

  it("does not retry a committed chapter when the completion notification throws", async () => {
    books(["a"]);
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockResolvedValue(result(1));
    const onError = vi.fn();
    const scheduler = fixture({ retryDelayMs: 1, onError, onChapterComplete: () => { throw new Error("notification failed"); } });
    try {
      await scheduler.start();
      expect(write).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith("scheduler", expect.objectContaining({ message: "notification failed" }));
    } finally { scheduler.stop(); await scheduler.drain(); }
  });

  it("cancels retry backoff without admitting another chapter", async () => {
    books(["a"]);
    const failed = deferred<void>();
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockRejectedValue(new Error("temporary failure"));
    const scheduler = fixture({ retryDelayMs: 60_000, onError: () => failed.resolve() });
    const starting = scheduler.start();
    await failed.promise;
    scheduler.stop();
    await starting;
    await scheduler.drain();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("skips expired write deadlines while a cycle is running", async () => {
    clock();
    books(["a"]);
    const entered = deferred<void>();
    const finish = deferred<ChapterPipelineResult>();
    const write = vi.spyOn(PipelineRunner.prototype, "writeNextChapter").mockResolvedValueOnce(result(1)).mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    }).mockResolvedValue(result(3));
    const scheduler = fixture();
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(write).toHaveBeenCalledTimes(2);
      finish.resolve(result(2));
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(write).toHaveBeenCalledTimes(3);
    } finally { scheduler.stop(); await scheduler.drain(); }
  });
});
