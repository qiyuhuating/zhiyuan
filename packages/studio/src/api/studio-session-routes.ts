import { abortAgentSession, createAndPersistBookSession, createBuiltInWorkProfileRegistry, deleteBookSession, loadBookSession, renameBookSession, resolveSessionHarnessBinding } from "@actalk/inkos-core";
import { ApiError } from "./errors.js";
import { deleteStudioTaskSnapshot } from "./task-store.js";
import { broadcast } from "./studio-event-bus.js";
import { normalizeApiBookId, normalizeStudioPlayMode, normalizeStudioProposalAction, normalizeStudioSessionKind } from "./studio-request-normalization.js";
import { loadWorkIfExists } from "./studio-book-runtime.js";
import type { Hono } from "hono";
import type { StudioSessionRuntime } from "./studio-session-runtime.js";


export function registerSessionRoutes(app:Hono,root:string,sessionRuntime:StudioSessionRuntime) {
  const {chatRequests,chatRequestStore,loadChatRequest,deletedSessionIds,loadReconciledTaskSnapshot,findRunningTaskController}=sessionRuntime;

  // -- Per-book session endpoints --

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const session = await loadBookSession(root, sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    const task = await loadReconciledTaskSnapshot(sessionId);
    return c.json({ session, chatRequest: await loadChatRequest(sessionId), ...(task ? { task } : {}) });
  });

  app.post("/api/v1/sessions", async (c) => {
    type CreateSessionBody = {
      bookId?: string | null;
      workId?: string | null;
      profileId?: string;
      proposalAction?: string;
      sessionId?: string;
      sessionKind?: string;
      playMode?: string;
      modelOverride?: string;
      serviceOverride?: string;
    };
    const body = await c.req.json<CreateSessionBody>().catch(() => ({} as CreateSessionBody));
    const bookId = normalizeApiBookId((body as { bookId?: unknown }).bookId, "bookId");
    const sessionKind = normalizeStudioSessionKind(
      (body as { sessionKind?: unknown }).sessionKind,
      bookId ? "book" : "chat",
    );
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    const proposalAction = normalizeStudioProposalAction((body as { proposalAction?: unknown }).proposalAction);
    const modelOverride = typeof body.modelOverride === "string" && body.modelOverride.trim()
      ? body.modelOverride.trim()
      : undefined;
    const serviceOverride = typeof body.serviceOverride === "string" && body.serviceOverride.trim()
      ? body.serviceOverride.trim()
      : undefined;
    const sessionId = (body as { sessionId?: string }).sessionId;
    // sessionId 只允许 timestamp-random 格式；防止注入任意文件名
    const safeSessionId = sessionId && /^[0-9]+-[a-z0-9]+$/.test(sessionId) ? sessionId : undefined;
    const resolvedSessionId = safeSessionId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const surfaceBinding = resolveSessionHarnessBinding({ sessionKind, bookId, sessionId: resolvedSessionId });
    const requestedWorkId = (body as { workId?: unknown }).workId;
    const workId = requestedWorkId === null
      ? null
      : typeof requestedWorkId === "string" && requestedWorkId.trim()
        ? normalizeApiBookId(requestedWorkId, "workId")
        : surfaceBinding.workId;
    const boundWork = workId ? await loadWorkIfExists(root, workId) : null;
    if (typeof requestedWorkId === "string" && requestedWorkId.trim() && !boundWork) {
      return c.json({ error: `Work not found: ${requestedWorkId.trim()}` }, 404);
    }
    const requestedProfileId = (body as { profileId?: unknown }).profileId;
    const profileId = boundWork?.profileId
      ?? (typeof requestedProfileId === "string" && requestedProfileId.trim() ? requestedProfileId.trim() : surfaceBinding.profileId);
    createBuiltInWorkProfileRegistry(root).require(profileId);
    const session = await createAndPersistBookSession(
      root,
      bookId,
      resolvedSessionId,
      sessionKind,
      { ...(playMode ? { playMode } : {}), profileId, workId, ...(proposalAction ? { proposalAction } : {}), ...(modelOverride ? { modelOverride } : {}), ...(serviceOverride ? { serviceOverride } : {}) },
    );
    // 客户端可以用同一个 sessionId 重新创建会话：移除删除标记，
    // 让新会话的生产任务可以正常持久化快照。
    deletedSessionIds.delete(session.sessionId);
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId/play-mode", async (c) => {
    const body = await c.req.json<{ playMode?: string }>().catch(() => ({}));
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    if (!playMode) {
      throw new ApiError(400, "INVALID_PLAY_MODE", "playMode is required");
    }
    const existing = await loadBookSession(root, c.req.param("sessionId"));
    if (!existing) return c.json({ error: "Session not found" }, 404);
    const session = await createAndPersistBookSession(
      root,
      existing.bookId,
      existing.sessionId,
      existing.sessionKind,
      { playMode, ...(existing.profileId ? { profileId: existing.profileId } : {}), ...(existing.workId !== undefined ? { workId: existing.workId } : {}) },
    );
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ title?: string }>().catch(() => ({}) as { title?: string });
    const title = body.title?.trim();
    if (!title) {
      throw new ApiError(400, "INVALID_SESSION_TITLE", "Session title is required");
    }

    const session = await renameBookSession(root, sessionId, title);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ session });
  });

  app.delete("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    // 先标记删除，再中止任务：任务被中止后的错误持久化会检查这个标记，
    // 不会把已删除会话的快照文件重建出来。
    deletedSessionIds.add(sessionId);
    chatRequests.get(sessionId)?.controller.abort();
    abortAgentSession(root, sessionId);
    chatRequests.delete(sessionId);
    const controller = await findRunningTaskController(sessionId);
    controller?.abort();
    await Promise.all([
      deleteBookSession(root, sessionId),
      deleteStudioTaskSnapshot(root, sessionId),
      chatRequestStore.delete(sessionId),
    ]);
    return c.json({ ok: true });
  });

  app.post("/api/v1/sessions/:sessionId/abort", async (c) => {
    const sessionId = c.req.param("sessionId");
    const chatOnly = c.req.query("scope") === "chat";
    const controller = chatOnly ? undefined : await findRunningTaskController(sessionId);
    controller?.abort();
    const taskAborted = Boolean(controller);
    const chat = chatRequests.get(sessionId);
    const chatRunning = chat?.snapshot.status === "running";
    if (chatRunning) chat.controller.abort();
    const aborted = abortAgentSession(root, sessionId) || taskAborted || chatRunning;
    broadcast("agent:aborted", { sessionId, aborted, scope: chatOnly ? "chat" : "all" });
    return c.json({ ok: true, aborted });
  });
}
