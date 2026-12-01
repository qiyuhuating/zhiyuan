import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  bindBookSessionToBook,
  createAndPersistBookSession,
  deleteBookSession,
  extractFirstUserMessageTitle,
  listBookSessions,
  loadBookSession,
  renameBookSession,
  SessionAlreadyBoundError,
  transitionSessionToWork,
} from "../interaction/book-session-store.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { transcriptIndexPath } from "../interaction/transcript-index.js";
import { appendManualSessionMessages, readTranscriptEvents } from "../interaction/session-transcript.js";

describe("book session transcript flow", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "inkos-session-flow-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("creates, appends, renames, lists, and deletes one append-only session", async () => {
    const created = await createAndPersistBookSession(root, null, "session-flow", "chat");
    await appendManualSessionMessages(root, created.sessionId, [{
      role: "user",
      content: "设计一部长篇",
      timestamp: Date.now(),
    } as never]);
    await renameBookSession(root, created.sessionId, "长篇讨论");

    const loaded = await loadBookSession(root, created.sessionId);
    const listed = await listBookSessions(root, null);
    expect({
      title: loaded?.title,
      messages: loaded?.messages.map((message) => message.content),
      listed: listed.map((session) => session.sessionId),
      eventTypes: (await readTranscriptEvents(root, created.sessionId)).map((event) => event.type),
    }).toEqual({
      title: "长篇讨论",
      messages: ["设计一部长篇"],
      listed: ["session-flow"],
      eventTypes: ["session_created", "request_started", "message", "request_committed", "session_metadata_updated"],
    });

    await deleteBookSession(root, created.sessionId);
    expect(await loadBookSession(root, created.sessionId)).toBeNull();
  });

  it("isolates cached projections from callers and invalidates them when the transcript changes", async () => {
    const id = "projection-flow";
    await createAndPersistBookSession(root, null, id, "chat");
    await appendManualSessionMessages(root, id, [{ role: "user", content: "Original", timestamp: Date.now() } as never]);
    await listBookSessions(root, null);
    const first = (await loadBookSession(root, id))!;
    first.messages[0]!.content = "Changed in memory";
    expect((await loadBookSession(root, id))?.messages[0]?.content).toBe("Original");
    await appendManualSessionMessages(root, id, [{ role: "user", content: "Appended", timestamp: Date.now() } as never]);
    expect((await loadBookSession(root, id))?.messages.map(m => m.content)).toEqual(["Original", "Appended"]);
    await renameBookSession(root, id, "New title");
    expect((await loadBookSession(root, id))?.title).toBe("New title");
    await deleteBookSession(root, id);
    expect(await loadBookSession(root, id)).toBeNull();
  });

  it("reuses a versioned summary and rebuilds it after transcript changes or index corruption", async () => {
    const id="summary-flow";
    await createAndPersistBookSession(root,null,id,"chat");
    await appendManualSessionMessages(root,id,[{role:"user",content:"First",timestamp:Date.now()} as never]);
    const index=transcriptIndexPath(root,id,"summary");
    const first=await listBookSessions(root,null);
    expect(first[0]).toMatchObject({title:"First",messageCount:1});
    const bytes=await readFile(index,"utf8");
    expect(await listBookSessions(root,null)).toEqual(first);
    expect(await readFile(index,"utf8")).toBe(bytes);
    await renameBookSession(root,id,"Renamed");
    await appendManualSessionMessages(root,id,[{role:"assistant",content:"Second",timestamp:Date.now()} as never]);
    expect((await listBookSessions(root,null))[0]).toMatchObject({title:"Renamed",messageCount:2});
    await writeFile(index,"invalid JSON");
    await renameBookSession(root,id,"After corruption");
    expect((await listBookSessions(root,null))[0]).toMatchObject({title:"After corruption",messageCount:2});
    expect(JSON.parse(await readFile(index,"utf8")).summary.messageCount).toBe(2);
    await deleteBookSession(root,id);
    expect(await listBookSessions(root,null)).toEqual([]);
    await expect(access(index)).rejects.toMatchObject({code:"ENOENT"});
  });

  it("binds an unbound session to one Work exactly once", async () => {
    await createAndPersistBookSession(root, null, "bind-flow", "chat");
    const bound = await bindBookSessionToBook(root, "bind-flow", "book-a");
    expect(bound).toMatchObject({ bookId: "book-a", profileId: "longform-novel", workId: "book-a" });
    await expect(bindBookSessionToBook(root, "bind-flow", "book-b"))
      .rejects.toBeInstanceOf(SessionAlreadyBoundError);
  });

  it("moves the execution target with a compare-and-set while preserving conversation and model selection", async () => {
    for (const id of ["parent", "child", "other"]) await saveWorkManifest(root, createWorkManifest({ id, title: id,
      profileId: id === "parent" ? "longform-novel" : "script", language: "en" }));
    await createAndPersistBookSession(root, "parent", "target-flow", "book", { modelOverride: "fixture", serviceOverride: "custom:fixture" });
    await appendManualSessionMessages(root, "target-flow", [{ role: "user", content: "Create a derived script", timestamp: Date.now() } as never]);
    const before = await loadBookSession(root, "target-flow");
    const child = await transitionSessionToWork(root, "target-flow", "parent", "child");
    expect(child).toMatchObject({ workId: "child", bookId: null, sessionKind: "work", profileId: "script",
      modelOverride: "fixture", serviceOverride: "custom:fixture", messages: before!.messages });
    await expect(transitionSessionToWork(root, "target-flow", "parent", "other")).rejects.toMatchObject({ code: "SESSION_TARGET_CONFLICT", actualWorkId: "child" });
    expect((await loadBookSession(root, "target-flow"))?.workId).toBe("child");
    const count = (await readTranscriptEvents(root, "target-flow")).length;
    await transitionSessionToWork(root, "target-flow", "parent", "child");
    expect((await readTranscriptEvents(root, "target-flow")).length).toBe(count);
  });

  it("persists the selected model with the canonical session", async () => {
    await createAndPersistBookSession(root, null, "model-flow", "chat", {
      modelOverride: "gpt-5.6-terra",
    });
    await createAndPersistBookSession(root, null, "model-flow", "chat", {
      modelOverride: "claude-opus-4-8",
    });

    expect(await loadBookSession(root, "model-flow")).toMatchObject({
      modelOverride: "claude-opus-4-8",
    });
    expect(await listBookSessions(root, null)).toEqual([
      expect.objectContaining({ modelOverride: "claude-opus-4-8" }),
    ]);
  });

  it("keeps the complete first user message as title data", () => {
    const title = "这是一条超过二十个字符但不应由宿主截断的完整创作要求";
    expect(extractFirstUserMessageTitle([{ role: "user", content: title }])).toBe(title);
  });
});
