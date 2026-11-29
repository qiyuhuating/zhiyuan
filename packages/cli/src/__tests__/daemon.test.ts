import { beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";

const readFileMock = vi.fn();
const writeFileMock = vi.fn();
const unlinkMock = vi.fn();
const endMock = vi.fn();
const createWriteStreamMock = vi.fn(() => ({ end: endMock }));
const schedulerStartMock = vi.fn();
const schedulerStopMock = vi.fn();
const schedulerDrainMock = vi.fn(async()=>{});
const logMock = vi.fn();
const logErrorMock = vi.fn();

vi.mock("node:fs/promises", () => ({
  readFile: readFileMock,
  writeFile: writeFileMock,
  unlink: unlinkMock,
}));

vi.mock("node:fs", () => ({
  createWriteStream: createWriteStreamMock,
}));

vi.mock("@actalk/inkos-core/pipeline/scheduler", () => ({
  Scheduler: class {
    start = schedulerStartMock;
    stop = schedulerStopMock;
    drain = schedulerDrainMock;
    isRunning = true;
  },
}));

vi.mock("../utils.js", () => ({
  loadConfig: vi.fn(async () => ({
    daemon: {
      schedule: {
        radarCron: "0 */6 * * *",
        writeCron: "*/15 * * * *",
      },
      maxConcurrentBooks: 1,
      chaptersPerCycle: 1,
      retryDelayMs: 0,
      cooldownAfterChapterMs: 0,
      maxChaptersPerDay: 10,
    },
  })),
  findProjectRoot: vi.fn(() => "/project"),
  buildPipelineConfig: vi.fn(() => ({
    client: {
      provider: "openai",
      apiFormat: "chat",
      stream: false,
      defaults: {
        temperature: 0.7,
        maxTokens: 1024,
        thinkingBudget: 0,
      },
    },
    model: "test-model",
    projectRoot: "/project",
  })),
  log: logMock,
  logError: logErrorMock,
}));

describe("daemon command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("removes the pid file when startup fails after writing it", async () => {
    writeFileMock.mockResolvedValue(undefined);
    unlinkMock.mockResolvedValue(undefined);
    schedulerStartMock.mockRejectedValueOnce(new Error("scheduler boot failed"));

    const exitError = new Error("process.exit");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw Object.assign(exitError, { code });
    }) as never);

    const originalListeners=process.listeners("SIGTERM");
    const { upCommand } = await import("../commands/daemon.js");

    await expect(
      upCommand.parseAsync(["node", "up", "--quiet"]),
    ).rejects.toMatchObject({ code: 1 });

    const pidPath = join("/project", "inkos.pid");
    expect(writeFileMock).toHaveBeenCalledWith(pidPath, expect.any(String), {encoding:"utf-8",flag:"wx"});
    expect(schedulerDrainMock).toHaveBeenCalledTimes(1);
    expect(schedulerDrainMock.mock.invocationCallOrder[0]).toBeLessThan(unlinkMock.mock.invocationCallOrder[0]!);
    expect(unlinkMock).toHaveBeenCalledWith(pidPath);

    expect(process.listeners("SIGTERM")).toEqual(originalListeners);
    exitSpy.mockRestore();
  });
});

it("retains the PID file until admitted operations drain after shutdown",async()=>{
  vi.clearAllMocks();
  vi.resetModules();
  writeFileMock.mockResolvedValue(undefined);
  unlinkMock.mockResolvedValue(undefined);
  schedulerStartMock.mockResolvedValue(undefined);
  let release!:()=>void;
  schedulerDrainMock.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
  const originalListeners=process.listeners("SIGTERM");
  const {upCommand}=await import("../commands/daemon.js");
  const running=upCommand.parseAsync(["node","up","--quiet"]);
  await vi.waitFor(()=>expect(schedulerStartMock).toHaveBeenCalledTimes(1));
  const added=process.listeners("SIGTERM").find(listener=>!originalListeners.includes(listener))!;
  added("SIGTERM");
  await vi.waitFor(()=>expect(schedulerDrainMock).toHaveBeenCalledTimes(1));
  expect(unlinkMock).not.toHaveBeenCalled();
  release();
  await running;
  expect(unlinkMock).toHaveBeenCalledWith(join("/project","inkos.pid"));
  expect(process.listeners("SIGTERM")).toEqual(originalListeners);
});
