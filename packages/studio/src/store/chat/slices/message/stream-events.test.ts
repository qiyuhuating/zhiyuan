import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TOOL_LOGS,
  applyStreamTextDeltas,
  appendBoundedToolLogs,
  createLatestEventThrottle,
  createStreamTextDeltaBatcher,
} from "./stream-events";

describe("stream event performance helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("applies queued text deltas in their original order", () => {
    const parts = applyStreamTextDeltas(
      [{ type: "thinking", content: "why", streaming: true }],
      [
        { kind: "thinking", text: " it matters" },
        { kind: "text", text: "Answer " },
        { kind: "text", text: "body." },
      ],
    );

    expect(parts).toEqual([
      { type: "thinking", content: "why it matters", streaming: true },
      { type: "text", content: "Answer body." },
    ]);
  });

  it("batches many text deltas into one scheduled flush", () => {
    vi.useFakeTimers();
    const flush = vi.fn();
    const batcher = createStreamTextDeltaBatcher(flush, 50);

    for (let i = 0; i < 100; i += 1) {
      batcher.enqueue({ kind: "text", text: "x" });
    }

    expect(flush).not.toHaveBeenCalled();
    vi.advanceTimersByTime(49);
    expect(flush).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0][0]).toHaveLength(100);
  });

  it("publishes first reasoning and answer text immediately while batching later deltas", () => {
    vi.useFakeTimers();
    const flush = vi.fn();
    const batcher = createStreamTextDeltaBatcher(flush, 48, true);
    batcher.enqueue({ kind: "thinking", text: "first" });
    expect(flush).toHaveBeenLastCalledWith([{ kind: "thinking", text: "first" }]);
    batcher.enqueue({ kind: "thinking", text: "second" });
    expect(flush).toHaveBeenCalledTimes(1);
    batcher.enqueue({ kind: "text", text: "answer" });
    expect(flush).toHaveBeenLastCalledWith([{ kind: "thinking", text: "second" }, { kind: "text", text: "answer" }]);
    batcher.enqueue({ kind: "text", text: " continued" });
    vi.advanceTimersByTime(47);
    expect(flush).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(flush).toHaveBeenLastCalledWith([{ kind: "text", text: " continued" }]);
    batcher.enqueue({ kind: "text", text: " cancelled" });
    batcher.cancel();
    vi.advanceTimersByTime(48);
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it("aligns subsequent deltas to the host frame, with cancellation and timer fallback", () => {
    vi.useFakeTimers();
    let render: FrameRequestCallback | undefined;
    const request = vi.fn((callback: FrameRequestCallback) => {
      render = callback;
      return 7;
    });
    const cancel = vi.fn();
    vi.stubGlobal("requestAnimationFrame", request);
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const flush = vi.fn();
    const batcher = createStreamTextDeltaBatcher(flush, 48, true, true);
    batcher.enqueue({ kind: "text", text: "first" });
    batcher.enqueue({ kind: "text", text: "a" });
    batcher.enqueue({ kind: "text", text: "b" });
    expect(request).toHaveBeenCalledTimes(1);
    render!(8);
    expect(flush).toHaveBeenLastCalledWith([{ kind: "text", text: "a" }, { kind: "text", text: "b" }]);
    expect(cancel).toHaveBeenCalledWith(7);
    vi.advanceTimersByTime(48);
    expect(flush).toHaveBeenCalledTimes(2);
    batcher.enqueue({ kind: "text", text: "fallback" });
    vi.advanceTimersByTime(48);
    expect(flush).toHaveBeenCalledTimes(3);
    batcher.enqueue({ kind: "text", text: "cancel" });
    batcher.cancel();
    vi.advanceTimersByTime(48);
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it("flushes queued text immediately before structural stream events", () => {
    vi.useFakeTimers();
    const flush = vi.fn();
    const batcher = createStreamTextDeltaBatcher(flush, 50);

    batcher.enqueue({ kind: "text", text: "before tool" });
    batcher.flush();
    vi.advanceTimersByTime(50);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith([{ kind: "text", text: "before tool" }]);
  });

  it("throttles frequent progress events and publishes the latest one", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const publish = vi.fn();
    const throttle = createLatestEventThrottle<string>(publish, 1000);

    throttle.enqueue("first");
    throttle.enqueue("second");
    throttle.enqueue("third");

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith("first");

    vi.advanceTimersByTime(999);
    expect(publish).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith("third");
  });

  it("keeps only recent tool logs", () => {
    const existing = Array.from({ length: MAX_TOOL_LOGS + 20 }, (_, i) => `old-${i}`);
    const logs = appendBoundedToolLogs(existing, ["latest"]);

    expect(logs).toHaveLength(MAX_TOOL_LOGS);
    expect(logs[0]).toBe("old-21");
    expect(logs.at(-1)).toBe("latest");
  });
});
