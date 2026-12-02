import { type AgentContext } from "../agents/base.js";
import { type ShortFictionLanguage, type ShortFictionReference } from "../agents/short-fiction.js";
import { type ShortProductionState } from "./short-production-state.js";
import { type Observation } from "../models/observation.js";

export interface ShortFictionRunRuntimes {
  readonly planner: AgentContext;
  readonly writer: AgentContext;
  readonly draftReview: AgentContext;
  readonly package: AgentContext;
}

export interface ShortFictionRunOptions {
  readonly projectRoot: string;
  readonly title?: string;
  readonly direction: string;
  readonly runtimes: ShortFictionRunRuntimes;
  readonly reference?: ShortFictionReference;
  readonly storyId?: string;
  readonly chapterCount?: number;
  // Per-chapter length in the language's native unit: zh characters or en words.
  readonly charsPerChapter?: number;
  readonly minChapterLengthRatio?: number;
  readonly minChapterLength?: number;
  readonly openingHookChars?: number;
  readonly maxChapterLength?: number;
  readonly maxChaptersPerCall?: number;
  readonly retryStages?: ReadonlyArray<"review" | "package" | "cover">;
  readonly revisionRequest?: string;
  readonly reviewScope?: string;
  readonly revisionChapterNumbers?: ReadonlyArray<number>;
  readonly resumeOperationId?: string;
  readonly restartPendingRevision?: boolean;
  readonly language?: ShortFictionLanguage;
  readonly cover?: boolean;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface ShortFictionRunResult {
  readonly revisionChanges?: {
    readonly chapterNumbers: readonly number[];
    readonly openingChanged: boolean;
    readonly titleChanged: boolean;
    readonly outlineChanged: boolean;
  };
  readonly delivery?: ShortProductionState['delivery'];
  readonly storyId: string;
  readonly stageResults?: ShortProductionState["stages"];
  readonly observations: ReadonlyArray<Observation>;
  readonly outlinePath: string;
  readonly draftReviewPath: string;
  readonly finalMarkdownPath: string;
  readonly finalJsonPath: string;
  readonly salesPackagePath: string;
  readonly coverPromptPath: string;
  readonly coverImagePath?: string;
  readonly coverError?: string;
  readonly packageError?: string;
}

export interface ShortFictionCoverOptions {
  readonly projectRoot: string;
  readonly authorRequest?: string;
  readonly workId?: string;
  readonly title: string;
  readonly intro?: string;
  readonly sellingPoints?: ReadonlyArray<string>;
  readonly coverPrompt?: string;
  readonly language?: ShortFictionLanguage;
  readonly outputDir?: string;
  readonly includeTitle?: boolean;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverSize?: string;
  readonly coverApiKeyEnv?: string;
  readonly signal?: AbortSignal;
}

export interface ShortFictionCoverResult {
  readonly title: string;
  readonly workId: string;
  readonly outputDir: string;
  readonly coverPromptPath: string;
  readonly coverImagePath: string;
}

export type ShortProductionStage = "outline" | "draft" | "review" | "package";

export interface ShortProductionStageResult { readonly storyId: string; readonly stage: ShortProductionStage; readonly stageStatus: "completed" | "failed"; readonly observations: ReadonlyArray<Observation>; readonly artifactPaths: ReadonlyArray<string>; readonly delivery?:ShortProductionState['delivery']; }
