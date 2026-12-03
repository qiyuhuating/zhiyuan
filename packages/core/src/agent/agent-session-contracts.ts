import { type AgentExecutionMode } from "../harness/runtime.js";
import { type BookSession, type PlayMode, type SessionKind } from "../interaction/session.js";
import { type ActionResult, type WorkManifest } from "../harness/contracts.js";
import { type ActionPayload, type ActionSource, type RequestedIntent } from "../interaction/action-envelope.js";
import { type PipelineRunner } from "../pipeline/runner.js";
import { type Api, type Model } from "@earendil-works/pi-ai";
import { type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { type ContextCompressionCallback } from "../models/context-compression.js";
import { type TurnCompletion } from "./turn-completion.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface AgentSessionConfig {
  /** Unique session identifier (typically the BookSession id). */
  sessionId: string;
  /** Plan mode exposes only read capabilities, independently of model instructions. */
  executionMode?: AgentExecutionMode;
  /** Book ID, or null if in "new book" mode. */
  bookId: string | null;
  /** Studio conversation surface. Used to narrow the visible tools. */
  sessionKind?: SessionKind;
  /** Authoritative Work profile. Surface mapping is used only when omitted before a Work exists. */
  profileId?: string;
  /** Authoritative Work ID. Use null for a profile-scoped creation conversation with no Work yet. */
  workId?: string | null;
  /** Original request's Work revision inventory, retained by a trusted retry host. */
  baselineWork?: WorkManifest | null;
  /** Play interaction mode chosen by the player at launch (guided = choice-only, open = free text). */
  playMode?: PlayMode;
  /** Where this turn came from. Button/slash turns can execute confirmed production actions. */
  actionSource?: ActionSource;
  /** Explicit user-confirmed action requested by the UI/command surface. */
  requestedIntent?: RequestedIntent;
  /** Creation-entry proposal schema. This narrows propose_action but grants no execution authority. */
  proposalAction?: RequestedIntent;
  /** Structured execution arguments confirmed by the UI/command surface. */
  actionPayload?: ActionPayload;
  /** User/UI-forced Agent Skills for this turn, e.g. @open-world-play. */
  requestedSkills?: ReadonlyArray<string>;
  /** Agent Skills explicitly disabled for this turn. */
  disabledSkills?: ReadonlyArray<string>;
  /** Language for the system prompt. */
  language: string;
  /** PipelineRunner for sub-agent tool delegation. */
  pipeline: PipelineRunner;
  /** Project root directory (all creative Works live under works/). */
  projectRoot: string;
  /** pi-ai Model to use, or provider+modelId to resolve via getModel. */
  model: Model<Api> | { provider: string; modelId: string };
  /** Optional API key. When omitted, falls back to env-based key lookup. */
  apiKey?: string;
  /** Use SSE when true; adapt a complete response into Pi events when false. */
  stream?: boolean;
  /** Return only the retained window instead of materializing the full disk history. */
  historyScope?: "full" | "window";
  /** Optional HTTP proxy shared with the project LLM client. */
  proxyUrl?: string;
  /** Cancellation of a containing workflow also stops its continuation turn. */
  signal?: AbortSignal;
  /** Allow the read tool to read absolute paths outside projectRoot/works. Defaults to false; set INKOS_AGENT_ALLOW_SYSTEM_READ=1 to enable. */
  allowSystemFileRead?: boolean;
  /** Optional listener for streaming events (for SSE forwarding). */
  onEvent?: (event: AgentEvent) => void;
  /** Published only after the host durably commits a creation's execution target. */
  onWorkTransition?: (session: BookSession) => void;
  /** Optional listener for context compression lifecycle events. */
  onContextCompression?: ContextCompressionCallback;
  /** Attachments uploaded with this user turn. Text is injected as protected user context; images use pi-ai ImageContent. */
  attachments?: ReadonlyArray<AgentSessionAttachment>;
  /**
   * Status block for a production task running in the background of this session
   * (e.g. a confirmed short-fiction run). Appended to the system prompt so the
   * agent can answer progress questions instead of claiming nothing is running.
   * Changing this value evicts the cached Agent so the prompt stays current.
   */
  backgroundTaskContext?: string;
  /**
   * Remove book/artifact-mutating production tools from this turn's tool table
   * (a confirmed production task is already running in this session, so a
   * parallel chat turn must not mutate the same book concurrently). Read-style
   * tools, research/material tools, and propose_action stay available —
   * confirmed actions started via propose_action are gated host-side anyway.
   * Changing this value evicts the cached Agent so the tool table stays current.
   */
  suppressProductionTools?: boolean;
  /** Resume Pi after a host-confirmed capability completed outside the loop. */
  resumeAction?: {
    /** The original action is already in the transcript; this pair is model context only. */
    readonly replayOnly?: boolean;
    readonly toolCallId: string;
    readonly capabilityId: string;
    readonly actionId: string;
    readonly parameters: Record<string, unknown>;
    readonly result: ActionResult;
  };
}

export interface AgentSessionResult {
  /** Explicit main-agent outcome; independent of model transport completion. */
  completion?: TurnCompletion;
  /** Host-owned transition after a creation action; consumed before returning to the surface. */
  workTransition?: AgentWorkTransition;
  /** Extracted text from the final assistant message. */
  responseText: string;
  /** Full history by default; bounded recent messages when historyScope is window. */
  messages: AgentMessage[];
  /** Number of normalized historical messages represented by the omitted checkpoint. */
  compactedHistoryCount?: number;
  /** Upstream model error surfaced by pi-agent-core, if the final assistant turn failed. */
  errorMessage?: string;
  /** Output is committed, but its secondary audit terminal receipt could not be confirmed. */
  auditWarning?: {code:"EPISODE_FINALIZATION_UNCONFIRMED";episodeId:string};
  /** Profile that governed this turn. */
  profileId: string;
  /** Work bound to this turn, if any. */
  workId: string | null;
}

export interface AgentSessionAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  readonly storedPath?: string;
  readonly text?: string;
  readonly image?: {
    readonly data: string;
    readonly mimeType: string;
  };
}

export interface AgentWorkTransition {
  readonly work: WorkManifest;
  readonly action: NonNullable<AgentSessionConfig["resumeAction"]>;
}
