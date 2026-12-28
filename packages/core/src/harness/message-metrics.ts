import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { estimatePiMessageTokens } from "../llm/context-budget.js";

export class MessageMetrics {
  private readonly cache = new WeakMap<AgentMessage, { units: number; bytes: number }>();
  private readonly frameHashes = new WeakMap<AgentMessage, string>();
  private readonly chains = new Map<string, { frames: string[]; digests: string[] }>();
  private readonly userDigests = new WeakMap<AgentMessage, string>();
  constructor(private readonly immutable: boolean) {}
  private measure(message: AgentMessage) {
    const previous = this.immutable ? this.cache.get(message) : undefined;
    if (previous) return previous;
    const frame = renderAgentMessage(message);
    let cjk = 0;
    for (let i = 0; i < frame.length; i++) { const code = frame.charCodeAt(i); if (code >= 0x3400 && code <= 0x9fff) cjk++; }
    const transportUnits = ["user","assistant","toolResult"].includes(message.role)
      ? 4 * estimatePiMessageTokens(message as Message) : 0;
    const value = { units: Math.max(frame.length + 3 * cjk, transportUnits), bytes: Buffer.byteLength(frame) };
    if (this.immutable) this.cache.set(message, value);
    return value;
  }
  // Checkpoint hashing is not needed for a pure budget scan.
  private frameHash(message: AgentMessage): string {
    const cached = this.immutable ? this.frameHashes.get(message) : undefined;
    if (cached !== undefined) return cached;
    const hash = createHash("sha256").update(renderAgentMessage(message)).digest("hex");
    if (this.immutable) this.frameHashes.set(message, hash);
    return hash;
  }
  invalidate(message: AgentMessage): void {
    this.cache.delete(message);
    this.frameHashes.delete(message);
    this.userDigests.delete(message);
  }
  userDigest(message: AgentMessage): string {
    const cached = this.immutable ? this.userDigests.get(message) : undefined;
    if (cached) return cached;
    const digest = createHash("sha256").update(renderAgentMessage(message)).update(String(message.timestamp)).digest("hex");
    if (this.immutable) this.userDigests.set(message, digest);
    return digest;
  }
  units(message: AgentMessage): number { return this.measure(message).units; }
  estimate(messages: readonly AgentMessage[]): number {
    let units = Math.max(0, messages.length - 1);
    for (const message of messages) units += this.units(message);
    return Math.ceil(units / 4);
  }
  totals(messages: readonly AgentMessage[]): { units: number; bytes: number } {
    let units = Math.max(0, messages.length - 1), bytes = units;
    for (const message of messages) {
      const measured = this.measure(message);
      units += measured.units;
      bytes += measured.bytes;
    }
    return { units, bytes };
  }
  budgetCost(messages: readonly AgentMessage[], tokens: number, byteBudget: number): number {
    const { units, bytes } = this.totals(messages);
    return Math.max(Math.ceil(units / 4), Math.ceil(bytes * tokens / byteBudget));
  }
  bytes(messages: readonly AgentMessage[]): number {
    let bytes = Math.max(0, messages.length - 1);
    for (const message of messages) bytes += this.measure(message).bytes;
    return bytes;
  }
  digest(messages: readonly AgentMessage[], count: number, prefix?: string): string {
    const seed = prefix ?? EMPTY_CONVERSATION_DIGEST;
    if (count === 0) return seed;
    // The chain retains only hashes, never message bodies. Validate each frame
    // before reuse so retiring an archived observation invalidates its suffix.
    if (!this.immutable || count > 4096) {
      let digest = seed;
      for (let i = 0; i < count; i++) digest = extendDigest(digest, this.frameHash(messages[i]!));
      return digest;
    }
    const key = seed + ":" + this.frameHash(messages[0]!);
    const chain = this.chains.get(key) ?? { frames: [], digests: [seed] };
    let matched = 0;
    while (matched < count && matched < chain.frames.length && chain.frames[matched] === this.frameHash(messages[matched]!)) matched++;
    if (matched < count) {
      chain.frames.length = matched;
      chain.digests.length = matched + 1;
      for (let i = matched; i < count; i++) {
        const hash = this.frameHash(messages[i]!);
        chain.frames.push(hash);
        chain.digests.push(extendDigest(chain.digests[i]!, hash));
      }
    }
    this.chains.delete(key);
    this.chains.set(key, chain);
    if (this.chains.size > 4) this.chains.delete(this.chains.keys().next().value!);
    return chain.digests[count]!;
  }
}

const EMPTY_CONVERSATION_DIGEST = createHash("sha256").update("").digest("hex");

function extendDigest(prefix: string, frameHash: string): string {
  return createHash("sha256").update(prefix).update(frameHash).digest("hex");
}

/** Same canonical chain used by in-memory and streamed prefix validation. */
export function digestConversationMessages(messages: readonly AgentMessage[], prefix?: string): string {
  let digest = prefix ?? createHash("sha256").update("").digest("hex");
  for (const message of messages) digest = extendDigest(digest,createHash("sha256").update(renderAgentMessage(message)).digest("hex"));
  return digest;
}

export function renderAgentMessage(message: AgentMessage): string {
  // UI details often repeat the full tool payload. Pi sends content to the
  // model; counting details/cost/signature metadata can double the budget.
  const raw = message as {role:string;content?:unknown;toolCallId?:string;toolName?:string;isError?:boolean};
  return JSON.stringify({role:raw.role,content:raw.content,
    ...(raw.role === "toolResult" ? {toolCallId:raw.toolCallId,toolName:raw.toolName,isError:raw.isError} : {}),
  });
}

export function renderAgentMessages(messages: readonly AgentMessage[]): string {
  return messages.map(renderAgentMessage).join("\n");
}
