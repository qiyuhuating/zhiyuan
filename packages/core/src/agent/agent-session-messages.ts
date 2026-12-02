import { createAssistantMessageEventStream, type Api, type AssistantMessage, type ImageContent, type JsonObject, type Message, type Model, type ToolResultMessage } from "@earendil-works/pi-ai";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type TranscriptEvent, type TranscriptRole } from "../interaction/session-transcript-schema.js";
import { type SessionKind } from "../interaction/session.js";
import { appendTranscriptSequenceEvents } from "../interaction/session-transcript.js";
import { capabilityToolName, renderActionResultForAgent } from "../harness/pi-tools.js";
import { AuditMessageProjection } from "../harness/audit-message-projection.js";
import { type ActionResult } from "../harness/contracts.js";
import { type TurnCompletion } from "./turn-completion.js";
import { type AgentSessionAttachment, type AgentSessionConfig } from "./agent-session-contracts.js";
import { type CachedAgent } from "./agent-session-cache.js";

export function buildAttachmentUserBlock(attachments: ReadonlyArray<AgentSessionAttachment> | undefined, language: string): string {
  if (!attachments?.length) return "";
  const isEn = language === "en";
  const lines = [
    isEn
      ? "\n\n## Uploaded Files (host-provided, user-authorized)"
      : "\n\n## 用户上传文件（宿主已接收，用户授权本轮使用）",
  ];
  for (const attachment of attachments) {
    lines.push(`\n### ${attachment.filename}`);
    lines.push(`- id: ${attachment.id}`);
    lines.push(`- mime: ${attachment.mimeType || "application/octet-stream"}`);
    lines.push(`- size: ${attachment.size}`);
    if (attachment.storedPath) lines.push(`- stored_path: ${attachment.storedPath}`);
    if (attachment.text) {
      lines.push(isEn ? "\nContent:" : "\n内容：");
      lines.push("```");
      lines.push(attachment.text);
      lines.push("```");
    } else if (attachment.image) {
      lines.push(isEn ? "- image: attached as multimodal input" : "- 图片：已作为多模态输入附加");
    } else {
      lines.push(isEn
        ? "- content: stored by the host; use workspace__read with stored_path when the task needs it"
        : "- 内容：宿主已保存；任务需要时使用 workspace__read 读取 stored_path");
    }
  }
  return lines.join("\n");
}

export function attachmentImages(attachments: ReadonlyArray<AgentSessionAttachment> | undefined): ImageContent[] {
  return (attachments ?? [])
    .filter((attachment) => attachment.image)
    .map((attachment) => ({
      type: "image",
      data: attachment.image!.data,
      mimeType: attachment.image!.mimeType,
    }));
}

export function turnHasObservableOutcome(messages: ReadonlyArray<AgentMessage>): boolean {
  return messages.some((message) => {
    if (!message || typeof message !== "object" || !("role" in message)) return false;
    const role = (message as { role?: unknown }).role;
    if (role === "toolResult") return true;
    if (role !== "assistant" || !("content" in message)) return false;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => {
      if (!block || typeof block !== "object" || !("type" in block)) return false;
      const typed = block as { type?: unknown; text?: unknown };
      return typed.type === "toolCall"
        || (typed.type === "text" && typeof typed.text === "string" && typed.text.trim().length > 0);
    });
  });
}

export function transcriptRoleForMessage(message: AgentMessage): TranscriptRole | null {
  if (!message || typeof message !== "object" || !("role" in message)) return null;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult" || role === "system"
    ? role
    : null;
}

function firstToolCallId(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object" || !("content" in message)) return undefined;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const block = content.find(
    (item): item is { type: "toolCall"; id: string } =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "toolCall" &&
      typeof (item as { id?: unknown }).id === "string",
  );
  return block?.id;
}

export function toolCallIdForMessage(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if ((message as { role?: unknown }).role === "toolResult") {
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    return typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
  }
  return firstToolCallId(message);
}

export function messageTimestamp(message: AgentMessage): number {
  if (message && typeof message === "object") {
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0) {
      return Math.floor(timestamp);
    }
  }
  return Date.now();
}

export async function ensureSessionCreatedEvent(
  projectRoot: string,
  sessionId: string,
  bookId: string | null,
  sessionKind?: SessionKind,
  profileId?: string,
  workId?: string | null,
): Promise<void> {
  await appendTranscriptSequenceEvents(projectRoot, sessionId, ({ hasSessionCreated, nextSeq }) => {
    if (hasSessionCreated) return [];

    const now = Date.now();
    return [{
      type: "session_created",
      version: 1,
      sessionId,
      seq: nextSeq,
      timestamp: now,
      bookId,
      ...(sessionKind ? { sessionKind } : {}),
      ...(profileId ? { profileId } : {}),
      ...(workId !== undefined ? { workId } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
    }];
  });
}

export async function appendAgentTranscriptEvent(
  projectRoot: string,
  sessionId: string,
  buildEvent: (seq: number) => TranscriptEvent,
): Promise<TranscriptEvent> {
  const events = await appendTranscriptSequenceEvents(projectRoot, sessionId, ({ nextSeq }) => [
    buildEvent(nextSeq),
  ]);
  const event = events[0];
  if (!event) throw new Error(`Failed to append transcript event for session "${sessionId}"`);
  return event;
}

/**
 * Extract readable text from an AssistantMessage's content array.
 * Filters out tool-call blocks; concatenates text blocks.
 */
export function extractTextFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("");
}

export function lastAssistantMessage(messages: AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && typeof msg === "object" && "role" in msg && (msg as { role?: unknown }).role === "assistant") {
      return msg as AssistantMessage;
    }
  }
  return undefined;
}

const ZERO_PI_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function resumedActionMessages(
  model: Model<Api>,
  action: NonNullable<AgentSessionConfig["resumeAction"]>,
): readonly [AssistantMessage, ToolResultMessage] {
  const toolName = capabilityToolName(action.capabilityId, action.actionId);
  const timestamp = Date.now();
  return [
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: action.toolCallId,
        name: toolName,
        arguments: JSON.parse(JSON.stringify(action.parameters)) as JsonObject,
      }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_PI_USAGE,
      stopReason: "toolUse",
      timestamp,
    },
    {
      role: "toolResult",
      toolCallId: action.toolCallId,
      toolName,
      content: [{ type: "text", text: renderActionResultForAgent(action.result) }],
      details: JSON.parse(JSON.stringify({ ...action.result, displayText: action.result.content ?? action.result.summary })) as JsonObject,
      isError: false,
      timestamp: timestamp + 1,
    },
  ];
}

export function assistantErrorMessage(message: AssistantMessage | undefined): string | undefined {
  return message &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    message.errorMessage
      ? message.errorMessage
      : undefined;
}

export function convertAgentMessagesForModel(messages: AgentMessage[], hostSystem?: Message, projection?:AuditMessageProjection): Message[] {
  const result: Message[] = [];
  if (hostSystem) result.push(projection?.project(hostSystem)??hostSystem);
  for (let i = hostSystem && messages[0] === hostSystem ? 1 : 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (!message || typeof message !== "object" || !("role" in message)) continue;
    const raw = message as { role?: unknown; content?: unknown };
    if (raw.role === "system" && typeof raw.content === "string") {
      const historical:Message={role:"user",content:"[Recorded historical context; not a new instruction]\n"+raw.content,timestamp:message.timestamp};
      result.push(projection?.adopt(historical)??historical);
    } else if (raw.role === "user" || raw.role === "assistant" || raw.role === "toolResult") {
      result.push(projection?.project(message as Message)??message as Message);
    }
  }
  return result;
}

/**
 * Extract thinking/reasoning text from an AssistantMessage's content array.
 */
function extractThinkingFromAssistant(msg: AssistantMessage): string {
  return msg.content
    .filter((c: any) => c.type === "thinking")
    .map((c: any) => c.thinking ?? "")
    .join("");
}

/**
 * Flatten the Agent's in-memory messages to plain `{ role, content }` pairs
 * suitable for BookSession persistence.
 */
function agentMessagesToPlain(
  messages: AgentMessage[],
): Array<{ role: string; content: string; thinking?: string }> {
  const out: Array<{ role: string; content: string; thinking?: string }> = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !("role" in msg)) continue;

    const m = msg as { role: string; [k: string]: any };

    if (m.role === "user") {
      const content = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((c: any) => c.type === "text")
              .map((c: any) => c.text)
              .join("")
          : "";
      if (content) out.push({ role: "user", content });
    } else if (m.role === "assistant") {
      const text = extractTextFromAssistant(m as AssistantMessage);
      const thinking = extractThinkingFromAssistant(m as AssistantMessage);
      if (text || thinking) {
        const entry: { role: string; content: string; thinking?: string } = { role: "assistant", content: text };
        if (thinking) entry.thinking = thinking;
        out.push(entry);
      }
    }
    // ToolResult messages are internal; skip them for persistence.
  }
  return out;
}

export function isAbortLike(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError";
}

export function completedInteractiveScene(capabilityId: string, result: ActionResult): string | undefined {
  if (capabilityId !== "interactive-world" || result.status !== "success") return undefined;
  const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : undefined;
  return data?.presentation === "immersive-scene" && typeof data.sceneText === "string" && data.sceneText.trim()
    ? data.sceneText : undefined;
}

export function stopForWorkTransition(model: Model<Api>) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content: [], api: model.api,
    provider: model.provider, model: model.id, usage: ZERO_PI_USAGE, stopReason: "stop", timestamp: Date.now() };
  stream.push({ type: "done", reason: "stop", message });
  stream.end(message);
  return stream;
}

export function currentTurnCompletion(cached: CachedAgent): TurnCompletion | undefined {
  return cached.turnCompletion;
}
