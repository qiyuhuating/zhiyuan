import { Type, type Static } from "@sinclair/typebox";
import { CreationSourceReference } from "./creation-source.js";
import { StoryNodeToolSchema } from "../interactive-film/tool-schemas.js";
import { ActionPayloadSchema, type ActionPayload } from "../interaction/action-envelope.js";
import { type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { SuggestedActionParam } from "./play-tool-common.js";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 1. Proposed Action Tool (propose_action)
// ---------------------------------------------------------------------------

const ProposeActionParams = Type.Object({
  action: Type.Union([
    Type.Literal("create_book"),
    Type.Literal("short_run"),
    Type.Literal("play_start"),
    Type.Literal("generate_cover"),
    Type.Literal("fanfic_init"),
    Type.Literal("continuation_import"),
    Type.Literal("spinoff_create"),
    Type.Literal("style_imitation"),
    Type.Literal("script_create"),
    Type.Literal("storyboard_create"),
    Type.Literal("interactive_film_create"),
    Type.Literal("translation_create"),
    Type.Literal("draft_structure"),
    Type.Literal("connect_choice"),
    Type.Literal("remove_node"),
  ], {
    description: "The production or assisted Studio workflow for which the Profile or action requires confirmation, or whose scope needs the user's decision.",
  }),
  instruction: Type.String({ minLength: 1,
    description: "The exact production instruction to run after the user confirms. It must be self-contained: include title, story direction, active target, output directory, cover visual direction, or any referenced context that would otherwise be lost when switching sessions.",
  }),
  title: Type.String({ minLength: 1,
    description: "Short user-facing title for the confirmation card.",
  }),
  summary: Type.String({ minLength: 1,
    description: "One or two sentences explaining what will happen if the user confirms.",
  }),
  createBook: Type.Optional(Type.Object({
    title: Type.String({
      description: "Confirmed long-form book title.",
    }),
    genre: Type.Optional(Type.String({
      description: "Confirmed book genre/category.",
    })),
    platform: Type.Optional(Type.String({ minLength: 1, description: "Confirmed target platform, preserved exactly as Work metadata." })),
    language: Type.Optional(Type.Union([
      Type.Literal("zh"),
      Type.Literal("en"),
    ], { description: "Confirmed writing language." })),
    targetChapters: Type.Optional(Type.Number({
      description: "Confirmed total chapter count.",
    })),
    chapterWordCount: Type.Optional(Type.Number({
      description: "Confirmed per-chapter length in the book's native unit.",
    })),
    minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum chapter length."})),
    maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum chapter length."})),
  }, { description: "Structured execution args for action=create_book. Put platform/length here; do not leave them only in instruction text." })),
  shortRun: Type.Optional(Type.Object({
    minChapterLength:Type.Optional(Type.Integer({minimum:1})),
    openingHookChars:Type.Optional(Type.Integer({minimum:1})),
    maxChapterLength:Type.Optional(Type.Integer({minimum:1})),
    minChapterLengthRatio:Type.Optional(Type.Number({exclusiveMinimum:0,maximum:1})),
    title: Type.String({
      description: "Confirmed standalone short title or working title. The host uses it as the stable project identity.",
    }),
    direction: Type.String({
      description: "Confirmed standalone short direction.",
    }),
    reference: Type.Optional(Type.String({
      description: "Optional confirmed reference notes or constraints.",
    })),
    storyId: Type.Optional(Type.String({
      description: "Optional confirmed Work id for the generated short fiction.",
    })),
    language: Type.Optional(Type.Union([
      Type.Literal("zh"),
      Type.Literal("en"),
    ], { description: "Output language of the short fiction. Fill the language the user asked the story to be written in; it may differ from the conversation language (e.g. a Chinese chat asking for an English short => en). When the user does not name one, it defaults to the conversation language." })),
    chapters: Type.Optional(Type.Number({
      minimum: 1,
      description: "Confirmed complete short chapter count. Preserve the user's explicit scale.",
    })),
    charsPerChapter: Type.Optional(Type.Number({
      minimum: 1,
      description: "Confirmed per-chapter length in the story language's native unit. Preserve the user's explicit target; do not put total story length here.",
    })),
    cover: Type.Optional(Type.Boolean({
      description: "Whether to attempt cover generation.",
    })),
  }, { description: "Structured execution args for action=short_run." })),
  playStart: Type.Optional(Type.Object({
    choiceCount:Type.Optional(Type.Integer({minimum:1,description:'Exact number of choices per guided turn requested by the user.'})),
    title: Type.String({ description: "Confirmed interactive world title." }),
    premise: Type.String({ description: "Confirmed playable premise." }),
    worldContract: Type.Optional(Type.String({
      description: "Confirmed durable world contract in natural language: time semantics, role autonomy, object/clue/relationship rules, taboos, or other long-lived rules the user explicitly asked for. Do not invent RPG/level systems.",
    })),
    visualContract: Type.Optional(Type.String({
      description: "Confirmed visual contract for Play illustrations in natural language. Only include user-defined visual semantics; do not invent game frames, colored tiers, UI, or stats.",
    })),
    mode: Type.Optional(Type.Union([
      Type.Literal("open"),
      Type.Literal("guided"),
    ], { description: "Confirmed play mode: open for free actions, guided for suggested choices." })),
    initialScene: Type.String({
      description: "Confirmed opening scene shown to the player after confirmation. It must be pure narrative prose, not a title/setup/rules summary, not a question prompt, and not an action/options list.",
    }),
    suggestedActions: Type.Optional(Type.Array(SuggestedActionParam, {
      description: "Optional action springboards shown as separate UI chips. Do not include these in initialScene.",
    })),
  }, { description: "Structured execution args for action=play_start." })),
  generateCover: Type.Optional(Type.Object({
    title: Type.String({ description: "Confirmed cover title." }),
    intro: Type.Optional(Type.String({ description: "Confirmed synopsis/hook for the cover." })),
    sellingPoints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Confirmed selling points for the cover." })),
    coverPrompt: Type.Optional(Type.String({ description: "Confirmed visual direction." })),
    outputDir: Type.Optional(Type.String({ description: "Confirmed output directory." })),
  }, { description: "Structured execution args for action=generate_cover." })),
  scriptCreate: Type.Optional(Type.Object({
    title: Type.String({ description: "Confirmed script project title." }),
    sourceKind: Type.Optional(Type.String({ description: "Source type, e.g. novel excerpt, original idea, outline, existing script." })),
    targetFormat: Type.Optional(Type.String({ description: "Confirmed script output format in the user's own terms." })),
    sourceText: Type.Optional(Type.String({ description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing." })),
    sourcePath: Type.Optional(Type.String({ description: "Optional project-relative source file path." })),
    requirements: Type.Optional(Type.String({ description: "Confirmed script format, production constraints, tone, episode structure, or user preferences." })),
    episodeCount: Type.Optional(Type.Number({ description: "Optional target episode/segment count." })),
    episodeDuration: Type.Optional(Type.String({ description: "Optional per-episode/per-segment duration." })),
    projectId: Type.Optional(Type.String({ description: "Optional stable Script Work ID." })),
  }, { description: "Structured execution args for action=script_create." })),
  storyboardCreate: Type.Optional(Type.Object({
    title: Type.String({ description: "Confirmed storyboard project title." }),
    sourceKind: Type.Optional(Type.String({ description: "Source type, e.g. script, novel excerpt, idea, scene list." })),
    sourceText: Type.Optional(Type.String({ description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing." })),
    sourcePath: Type.Optional(Type.String({ description: "Optional project-relative source file path." })),
    requirements: Type.Optional(Type.String({ description: "Confirmed shot/storyboard requirements." })),
    visualStyle: Type.Optional(Type.String({ description: "Confirmed visual style, if the user specified one." })),
    aspectRatio: Type.Optional(Type.String({ description: "Confirmed aspect ratio, e.g. 9:16, 16:9, 1:1." })),
    granularity: Type.Optional(Type.String({ description: "Confirmed storyboard granularity." })),
    maxShots: Type.Optional(Type.Number({ description: "Optional max shot count." })),
    projectId: Type.Optional(Type.String({ description: "Optional stable Work ID." })),
  }, { description: "Structured execution args for action=storyboard_create." })),
  interactiveFilmCreate: Type.Optional(Type.Object({
    title: Type.String({ description: "Confirmed interactive-film project title." }),
    sourceKind: Type.Optional(Type.String({ description: "Source type, e.g. novel excerpt, script, outline, original idea." })),
    sourceText: Type.Optional(Type.String({ description: "User-provided source text. For long sources, prefer sourcePath instead of summarizing." })),
    sourcePath: Type.Optional(Type.String({ description: "Optional project-relative source file path." })),
    requirements: Type.Optional(Type.String({ description: "Confirmed branching, variable/flag, ending, production, visual, or market requirements." })),
    targetAudience: Type.Optional(Type.String({ description: "Confirmed target audience or market." })),
    episodeCount: Type.Optional(Type.Number({ description: "Optional target episode/segment count." })),
    episodeDuration: Type.Optional(Type.String({ description: "Optional per-episode/per-segment duration." })),
    budget: Type.Optional(Type.String({ description: "Optional budget or production constraints." })),
    referenceMode: Type.Optional(Type.String({ description: "Optional reference mode, e.g. 盛世天下-style multi-ending interactive drama." })),
    projectId: Type.Optional(Type.String({ description: "Optional stable Work ID." })),
  }, { description: "Structured execution args for action=interactive_film_create." })),
  translationCreate: Type.Optional(Type.Object({
    filePath: Type.Optional(Type.String({ description: "Project-relative EPUB/PDF/TXT/Markdown source file path to translate. Use sourceText for pasted input." })),
    sourceText: Type.Optional(Type.String({ minLength: 1 })),
    glossary: Type.Optional(Type.Array(Type.Object({ source: Type.String(), target: Type.String(), note: Type.Optional(Type.String()) }))),
    sourceLanguage: Type.String({ description: "Source language as a human-readable name, e.g. Auto detect, Japanese, English, Chinese (Simplified), 繁体中文（台湾）. Do not require ISO abbreviations." }),
    targetLanguage: Type.String({ description: "Target language as a human-readable name, e.g. Chinese (Simplified), English, Japanese, Korean, Brazilian Portuguese. Do not require ISO abbreviations." }),
    title: Type.Optional(Type.String({ description: "Optional translation project title." })),
    segmentMaxChars: Type.Optional(Type.Number({ description: "Optional long-paragraph split threshold." })),
  }, { description: "Structured execution args for action=translation_create." })),
  fanficCreate: Type.Optional(Type.Object({
    source: Type.Optional(CreationSourceReference),
    title: Type.String({ description: "Confirmed fanfiction book title." }),
    sourceText: Type.Optional(Type.String({ description: "Provided canon/source text. Prefer sourcePath for uploaded or long files." })),
    sourcePath: Type.Optional(Type.String({ description: "Project-relative uploaded canon/source file path." })),
    sourceName: Type.Optional(Type.String({ description: "Human-readable source work name." })),
    mode: Type.Optional(Type.String({ description: "Confirmed fanfiction boundary in the user's own terms." })),
    genre: Type.Optional(Type.String({ description: "Confirmed genre." })),
    platform: Type.Optional(Type.String({ minLength: 1 })),
    language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
    targetChapters: Type.Optional(Type.Number({ description: "Confirmed total chapter count." })),
    chapterWordCount: Type.Optional(Type.Number({ description: "Confirmed per-chapter length." })),
    minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum chapter length."})),
    maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum chapter length."})),
  }, { description: "Structured execution args for action=fanfic_init. This creates the book directly after confirmation." })),
  continuationImport: Type.Optional(Type.Object({
    instruction: Type.Optional(Type.String({ description: "Explicit future story direction and constraints supplied by the user; preserve them when importing the source." })),
    bookId: Type.Optional(Type.String({ description: "Existing target book id. Omit when creating a new continuation book." })),
    title: Type.Optional(Type.String({ description: "New continuation book title when bookId is omitted." })),
    sourcePath: Type.String({ description: "Project-relative uploaded novel file or chapter directory." }),
    splitPattern: Type.Optional(Type.String({ description: "Optional custom chapter-heading regex source." })),
    resumeFrom: Type.Optional(Type.Number({ description: "Existing Work only: resume an interrupted import from this 1-based source chapter. Omit when creating a new continuation Work." })),
    genre: Type.Optional(Type.String({ description: "Genre for a newly created continuation book." })),
    platform: Type.Optional(Type.String({ minLength: 1 })),
    language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
    targetChapters: Type.Optional(Type.Number({ description: "Target total chapters for a new book." })),
    chapterWordCount: Type.Optional(Type.Number({ description: "Per-chapter length for a new book." })),
    minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum chapter length."})),
    maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum chapter length."})),
  }, { description: "Structured execution args for action=continuation_import. This imports and rebuilds state directly after confirmation." })),
  spinoffCreate: Type.Optional(Type.Object({
    source: Type.Optional(CreationSourceReference),
    title: Type.String({ description: "Confirmed side-story title." }),
    parentBookId: Type.String({ description: "Existing InkOS parent book id whose canon is inherited." }),
    direction: Type.Optional(Type.String({ description: "Confirmed standalone side-story direction." })),
    genre: Type.Optional(Type.String({ description: "Optional genre override; defaults to the parent book." })),
    platform: Type.Optional(Type.String({ minLength: 1 })),
    language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
    targetChapters: Type.Optional(Type.Number({ description: "Optional chapter count; defaults to the parent book." })),
    chapterWordCount: Type.Optional(Type.Number({ description: "Optional chapter length; defaults to the parent book." })),
    minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum chapter length."})),
    maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum chapter length."})),
  }, { description: "Structured execution args for action=spinoff_create. This creates the side-story directly after confirmation." })),
  imitationCreate: Type.Optional(Type.Object({
    source: Type.Optional(CreationSourceReference),
    title: Type.String({ description: "Confirmed original imitation-project title." }),
    referenceText: Type.Optional(Type.String({ description: "Reference prose. Prefer referencePath for uploaded or long files." })),
    referencePath: Type.Optional(Type.String({ description: "Project-relative uploaded reference-work path." })),
    storyIdea: Type.String({ description: "Confirmed original story idea; do not copy the reference plot." }),
    sourceName: Type.Optional(Type.String({ description: "Human-readable reference work name." })),
    genre: Type.Optional(Type.String({ description: "Confirmed genre." })),
    platform: Type.Optional(Type.String({ minLength: 1 })),
    language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
    targetChapters: Type.Optional(Type.Number({ description: "Confirmed total chapter count." })),
    chapterWordCount: Type.Optional(Type.Number({ description: "Confirmed per-chapter length." })),
    minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit minimum chapter length."})),
    maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Explicit maximum chapter length."})),
  }, { description: "Structured execution args for action=style_imitation. This creates an original book and style guide directly after confirmation." })),
  draftStructure: Type.Optional(Type.Object({
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    instruction: Type.String({ description: "Confirmed instruction for the branching structure draft." }),
  }, { description: "Structured execution args for action=draft_structure." })),
  connectChoice: Type.Optional(Type.Object({
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    node: StoryNodeToolSchema,
  }, { description: "Structured execution args for action=connect_choice." })),
  removeNode: Type.Optional(Type.Object({
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    nodeId: Type.String({ minLength: 1 }),
  }, { description: "Structured execution args for action=remove_node." })),
});

type ProposeActionParamsType = Static<typeof ProposeActionParams>;

export type ProposedActionName = ProposeActionParamsType["action"];

type ProposeActionToolOptions = {
  readonly allowedActions?: ReadonlyArray<ProposedActionName>;
  readonly sameSession?: boolean;
  readonly proposalAction?: ProposedActionName;
  readonly playMode?: "open" | "guided";
  readonly requestedSkillIds?: () => ReadonlyArray<string>;
  readonly attachmentPaths?: () => ReadonlyArray<string>;
};

const PROPOSAL_PAYLOAD_KEYS: Readonly<Partial<Record<ProposeActionParamsType["action"], keyof ProposeActionParamsType>>> = {
  create_book: "createBook",
  short_run: "shortRun",
  play_start: "playStart",
  generate_cover: "generateCover",
  script_create: "scriptCreate",
  storyboard_create: "storyboardCreate",
  interactive_film_create: "interactiveFilmCreate",
  translation_create: "translationCreate",
  fanfic_init: "fanficCreate",
  continuation_import: "continuationImport",
  spinoff_create: "spinoffCreate",
  style_imitation: "imitationCreate",
  draft_structure: "draftStructure",
  connect_choice: "connectChoice",
  remove_node: "removeNode",
};

function proposalParameters(
  action: ProposeActionParamsType["action"] | undefined,
  playMode?: "open" | "guided",
) {
  const payloadKey = action ? PROPOSAL_PAYLOAD_KEYS[action] : undefined;
  if (!action || !payloadKey) return ProposeActionParams;
  const properties = (ProposeActionParams as any).properties as Record<string, any>;
  let payloadSchema = properties[payloadKey];
  if (action === "play_start" && playMode === "open") {
    const { suggestedActions: _suggestedActions, ...openWorldProperties } = payloadSchema.properties;
    payloadSchema = Type.Object(openWorldProperties, {
      description: "Structured execution args for an open-world play_start. The player responds with free text, so fixed suggested actions are not part of this surface.",
    });
  }
  const requiredPayload = Type.Required(Type.Object({ [payloadKey]: payloadSchema } as any)) as any;
  return Type.Object({
    action: Type.Literal(action),
    instruction: properties.instruction,
    title: properties.title,
    summary: properties.summary,
    [payloadKey]: requiredPayload.properties[payloadKey],
  } as any, { additionalProperties: false });
}

type ProposedSessionKind = "book-create" | "short" | "play" | "script" | "storyboard" | "interactive-film" | "interactive-film-authoring" | "chat";

const PROPOSED_ACTION_SESSION_KIND: Readonly<Record<ProposedActionName, ProposedSessionKind>> = {
  create_book: "book-create",
  short_run: "short",
  play_start: "play",
  generate_cover: "short",
  fanfic_init: "chat",
  continuation_import: "chat",
  spinoff_create: "chat",
  style_imitation: "chat",
  script_create: "script",
  storyboard_create: "storyboard",
  interactive_film_create: "interactive-film",
  translation_create: "chat",
  draft_structure: "interactive-film-authoring",
  connect_choice: "interactive-film-authoring",
  remove_node: "interactive-film-authoring",
};

function proposedActionSessionKind(action: ProposedActionName): ProposedSessionKind {
  return PROPOSED_ACTION_SESSION_KIND[action];
}

function proposedActionPayload(
  params: ProposeActionParamsType,
  language: "zh" | "en",
): ActionPayload | undefined {
  const payloadKey = PROPOSAL_PAYLOAD_KEYS[params.action];
  if (!payloadKey) return undefined;
  const value = params[payloadKey] as Record<string, unknown> | undefined;
  if (!value) return undefined;
  return ActionPayloadSchema.parse({
    [payloadKey]: payloadKey === "shortRun" ? { language, ...value } : value,
  });
}

function validateProposedActionPayload(payload: ActionPayload | undefined): {
  readonly payload?: ActionPayload;
  readonly error?: string;
} {
  if (!payload) return {};
  const parsed = ActionPayloadSchema.safeParse(payload);
  if (parsed.success) return { payload: parsed.data };
  return { error: parsed.error.issues.map((issue) => issue.message).join("; ") };
}

function withSingleAttachmentFallback(
  params: ProposeActionParamsType,
  payload: ActionPayload | undefined,
  attachmentPaths: ReadonlyArray<string>,
): ActionPayload | undefined {
  const paths = [...new Set(attachmentPaths.map((path) => path.trim()).filter(Boolean))];
  if (!payload || paths.length !== 1) return payload;
  const [path] = paths;
  const useHostAttachment = (candidate: string | undefined): boolean => {
    const value = candidate?.trim();
    return !value || (value.startsWith(".inkos/uploads/") && value !== path);
  };

  if (params.action === "translation_create" && payload.translationCreate && useHostAttachment(payload.translationCreate.filePath)) {
    return { ...payload, translationCreate: { ...payload.translationCreate, filePath: path } };
  }
  if (
    params.action === "fanfic_init"
    && payload.fanficCreate
    && !payload.fanficCreate.sourceText?.trim()
    && useHostAttachment(payload.fanficCreate.sourcePath)
  ) {
    return { ...payload, fanficCreate: { ...payload.fanficCreate, sourcePath: path } };
  }
  if (
    params.action === "continuation_import"
    && payload.continuationImport
    && useHostAttachment(payload.continuationImport.sourcePath)
  ) {
    return { ...payload, continuationImport: { ...payload.continuationImport, sourcePath: path } };
  }
  if (
    params.action === "style_imitation"
    && payload.imitationCreate
    && !payload.imitationCreate.referenceText?.trim()
    && useHostAttachment(payload.imitationCreate.referencePath)
  ) {
    return { ...payload, imitationCreate: { ...payload.imitationCreate, referencePath: path } };
  }
  return payload;
}

function requireProposedText(value: string | undefined, label: string): void {
  if (typeof value === "string" && value.trim().length > 0) return;
  throw new Error(`propose_action is missing ${label}; retry with that field in the structured payload, not only in summary or instruction.`);
}

function assertExecutableProposedAction(params: ProposeActionParamsType, payload: ActionPayload | undefined): void {
  if (params.action === "create_book") {
    requireProposedText(payload?.createBook?.title, "createBook.title");
    return;
  }
  if (params.action === "play_start") {
    requireProposedText(payload?.playStart?.title, "playStart.title");
    requireProposedText(payload?.playStart?.premise, "playStart.premise");
    requireProposedText(payload?.playStart?.initialScene, "playStart.initialScene");
    return;
  }
  if (params.action === "short_run") {
    requireProposedText(payload?.shortRun?.title, "shortRun.title");
    requireProposedText(payload?.shortRun?.direction, "shortRun.direction");
    return;
  }
  if (params.action === "generate_cover") {
    requireProposedText(payload?.generateCover?.title, "generateCover.title");
    return;
  }
  if (params.action === "script_create") {
    requireProposedText(payload?.scriptCreate?.title, "scriptCreate.title");
    return;
  }
  if (params.action === "storyboard_create") {
    requireProposedText(payload?.storyboardCreate?.title, "storyboardCreate.title");
    return;
  }
  if (params.action === "interactive_film_create") {
    requireProposedText(payload?.interactiveFilmCreate?.title, "interactiveFilmCreate.title");
    return;
  }
  if (params.action === "translation_create") {
    if (!payload?.translationCreate?.filePath?.trim() && !payload?.translationCreate?.sourceText?.trim()) {
      throw new Error("propose_action requires translationCreate.filePath or sourceText.");
    }
    requireProposedText(payload?.translationCreate?.sourceLanguage, "translationCreate.sourceLanguage");
    requireProposedText(payload?.translationCreate?.targetLanguage, "translationCreate.targetLanguage");
    return;
  }
  if (params.action === "fanfic_init") {
    requireProposedText(payload?.fanficCreate?.title, "fanficCreate.title");
    if (!payload?.fanficCreate?.source && !payload?.fanficCreate?.sourceText?.trim() && !payload?.fanficCreate?.sourcePath?.trim()) {
      throw new Error("propose_action is missing fanficCreate.sourceText/sourcePath; ask for or use the attached source before proposing production.");
    }
    return;
  }
  if (params.action === "continuation_import") {
    requireProposedText(payload?.continuationImport?.sourcePath, "continuationImport.sourcePath");
    if (!payload?.continuationImport?.bookId?.trim() && !payload?.continuationImport?.title?.trim()) {
      throw new Error("propose_action requires continuationImport.bookId or continuationImport.title.");
    }
    return;
  }
  if (params.action === "spinoff_create") {
    requireProposedText(payload?.spinoffCreate?.title, "spinoffCreate.title");
    requireProposedText(payload?.spinoffCreate?.parentBookId, "spinoffCreate.parentBookId");
    return;
  }
  if (params.action === "style_imitation") {
    requireProposedText(payload?.imitationCreate?.title, "imitationCreate.title");
    requireProposedText(payload?.imitationCreate?.storyIdea, "imitationCreate.storyIdea");
    if (!payload?.imitationCreate?.source && !payload?.imitationCreate?.referenceText?.trim() && !payload?.imitationCreate?.referencePath?.trim()) {
      throw new Error("propose_action is missing imitationCreate.referenceText/referencePath; ask for or use the attached reference before proposing production.");
    }
    return;
  }
  if (params.action === "draft_structure") {
    if (!payload?.draftStructure) throw new Error("propose_action is missing draftStructure payload.");
    return;
  }
  if (params.action === "connect_choice") {
    if (!payload?.connectChoice?.node) throw new Error("propose_action is missing connectChoice.node.");
    return;
  }
  if (params.action === "remove_node") {
    requireProposedText(payload?.removeNode?.nodeId, "removeNode.nodeId");
  }
}

export function createProposeActionTool(
  language: "zh" | "en" = "zh",
  options: ProposeActionToolOptions = {},
): AgentTool<any, unknown> {
  const allowed = options.allowedActions;
  const scopedAction = allowed
    ? options.proposalAction && allowed.includes(options.proposalAction) ? options.proposalAction
      : allowed.length === 1 ? allowed[0] : undefined
    : options.proposalAction;
  const original = proposalParameters(scopedAction, options.playMode);
  const parameters = allowed ? { ...original, properties: {
    ...original.properties, action: Type.Union(allowed.map(action => Type.Literal(action))),
  } } : original;
  return {
    name: "propose_action",
    description:
      "Ask the user to confirm an action when required by its Profile or risk policy, or settle an unresolved scope choice. " +
      "For an allowed recoverable action that the user already requested, call the corresponding action directly.",
    label: "Confirm Action",
    parameters,
    async execute(_toolCallId: string, params: ProposeActionParamsType): Promise<AgentToolResult<unknown>> {
      if (allowed && !allowed.includes(params.action)) {
        throw Object.assign(new Error("This action is not available for a confirmation proposal in the current Profile."), { code: "ACTION_PROPOSAL_NOT_AVAILABLE" });
      }
      const targetSessionKind = proposedActionSessionKind(params.action);
      const title = params.title.trim();
      const summary = params.summary.trim();
      const instruction = params.instruction.trim();
      if (!title || !summary || !instruction) {
        throw new Error("propose_action requires non-empty title, summary, and instruction.");
      }
      const proposedPayload = validateProposedActionPayload(withSingleAttachmentFallback(
        params,
        proposedActionPayload(params, language),
        options.attachmentPaths?.() ?? [],
      ));
      if (proposedPayload.error) {
        throw new Error(`Invalid proposed action payload: ${proposedPayload.error}`);
      }
      const actionPayload = proposedPayload.payload;
      assertExecutableProposedAction(params, actionPayload);
      const requestedSkills = normalizeProposedSkillIds(options.requestedSkillIds?.());
      return textResult(
        [
          title,
          summary,
          "",
          `Instruction: ${instruction}`,
        ].join("\n"),
        {
          kind: "proposed_action",
          action: params.action,
          targetSessionKind,
          sameSession: options.sameSession === true,
          title,
          summary,
          instruction,
          ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
          ...(actionPayload ? { actionPayload } : {}),
        },
      );
    },
  };
}

function normalizeProposedSkillIds(values: ReadonlyArray<string> | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const id = value.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
