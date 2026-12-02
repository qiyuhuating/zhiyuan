import { type LLMClient, type OnStreamProgress } from "../llm/provider.js";
import { type AgentLLMOverride, type LLMConfig, type NotifyChannel } from "../models/project.js";
import { type RadarSource } from "../agents/radar-source.js";
import { type Logger } from "../utils/logger.js";
import { type ContextCompressionCallback } from "../models/context-compression.js";
import { type ChapterTrace } from "../models/input-governance.js";
import { chapterLengthDelivery } from "../utils/length-metrics.js";
import { type AuditResult } from "../agents/continuity.js";
import { type LengthTelemetry } from "../models/length-governance.js";
import { changedSourceRegion } from "../utils/source-text.js";
import { type Observation } from "../models/observation.js";

export interface PipelineConfig {
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly defaultLLMConfig?: LLMConfig;
  readonly notifyChannels?: ReadonlyArray<NotifyChannel>;
  readonly radarSources?: ReadonlyArray<RadarSource>;
  readonly externalContext?: string;
  readonly modelOverrides?: Record<string, string | AgentLLMOverride>;
  readonly logger?: Logger;
  readonly onStreamProgress?: OnStreamProgress;
  readonly onContextCompression?: ContextCompressionCallback;
}

export interface TokenUsageSummary {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ChapterContextTraceSummary {
  readonly tracePath: string;
  readonly selectedSources: ReadonlyArray<string>;
  readonly protectedSources: ReadonlyArray<string>;
  readonly compressibleSources: ReadonlyArray<string>;
  readonly tokenBudget: ChapterTrace["tokenBudget"];
  readonly retrieval?: ChapterTrace["retrieval"];
  readonly compression?: ChapterTrace["compression"];
}

export interface ChapterPipelineResult {
  readonly delivery?: ReturnType<typeof chapterLengthDelivery>;
  readonly chapterNumber: number;
  readonly title: string;
  readonly wordCount: number;
  readonly review: AuditResult;
  readonly editorialStatus?: "draft"|"passed"|"needs_revision"|"unavailable";
  readonly lengthTelemetry?: LengthTelemetry;
  readonly tokenUsage?: TokenUsageSummary;
  readonly contextTrace?: ChapterContextTraceSummary;
}

export interface WriteChaptersOptions {
  readonly planningMode?:"memo"|"discovery";
  readonly startChapterNumber?: number;
  readonly wordCount?: number;
  readonly temperatureOverride?: number;
  readonly externalContext?: string;
  readonly onChapterComplete?: (
    result: ChapterPipelineResult,
    completedCount: number,
    requestedCount: number,
  ) => void;
}

export interface ReviseResult {
  readonly changedRegion?:ReturnType<typeof changedSourceRegion>;
  readonly delivery?: ReturnType<typeof chapterLengthDelivery>;
  readonly chapterNumber: number;
  readonly wordCount: number;
  readonly changed: boolean;
  readonly observations: ReadonlyArray<Observation>;
  readonly lengthTelemetry?: LengthTelemetry;
}

export interface ImportChaptersInput {
  readonly continuationInstruction?: string;
  readonly bookId: string;
  readonly chapters: ReadonlyArray<{ readonly title: string; readonly content: string }>;
  readonly resumeFrom?: number;
  /** "continuation" (default) = pick up where the text left off, no new spacetime.
   *  "series" = shared universe but independent new story, requires new spacetime. */
  readonly importMode?: "continuation" | "series";
}

export interface ImportChaptersResult {
  readonly bookId: string;
  readonly importedCount: number;
  readonly totalWords: number;
  readonly nextChapter: number;
}

export interface InitBookOptions {
  readonly externalContext?: string;
  readonly authorIntent?: string;
  readonly currentFocus?: string;
}
