import { z } from "zod";

export const RuntimeStateLanguageSchema = z.enum(["zh", "en"]);
export type RuntimeStateLanguage = z.infer<typeof RuntimeStateLanguageSchema>;

export const StateManifestSchema = z.object({
  schemaVersion: z.literal(2),
  language: RuntimeStateLanguageSchema,
  lastAppliedChapter: z.number().int().min(0),
  projectionVersion: z.number().int().min(1),
}).strict();

export type StateManifest = z.infer<typeof StateManifestSchema>;

export const HookStatusSchema = z.enum(["open", "progressing", "deferred", "resolved", "superseded"]);
export type HookStatus = z.infer<typeof HookStatusSchema>;

export const HookRecordSchema = z.object({
  hookId: z.string().min(1),
  startChapter: z.number().int().min(0),
  type: z.string().min(1),
  status: HookStatusSchema,
  lastAdvancedChapter: z.number().int().min(0),
  // A stored hook may have an unspecified payoff. New candidates require one.
  expectedPayoff: z.string(),
  notes: z.string(),
  dependsOn: z.array(z.string().min(1)).optional(),
  paysOffInArc: z.string().optional(),
}).strict();

export type HookRecord = z.infer<typeof HookRecordSchema>;

export const HooksStateSchema = z.object({
  hooks: z.array(HookRecordSchema),
}).strict();

export type HooksState = z.infer<typeof HooksStateSchema>;

// Optional, historical literary recollections. These are interpretations of
// quoted prose, not current facts, plot obligations or evaluation criteria.
export const LiteraryMemorySchema=z.object({
  note:z.string().trim().min(1).max(360),
  quote:z.string().min(1).max(480),
}).strict();
export type LiteraryMemory=z.infer<typeof LiteraryMemorySchema>;

export const ChapterSummaryRowSchema = z.object({
  chapter: z.number().int().min(1),
  title: z.string().min(1),
  characters: z.string(),
  events: z.string(),
  stateChanges: z.string(),
  hookActivity: z.string(),
  mood: z.string(),
  chapterType: z.string(),
  literaryMemory:z.array(LiteraryMemorySchema).max(4).optional(),
}).strict();

export type ChapterSummaryRow = z.infer<typeof ChapterSummaryRowSchema>;

export const ChapterSummariesStateSchema = z.object({
  rows: z.array(ChapterSummaryRowSchema),
}).strict();

export type ChapterSummariesState = z.infer<typeof ChapterSummariesStateSchema>;

const EntityIdSchema = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._-]*$/i);
const EntityNameSchema = z.string().trim().min(1);
const EntityKindSchema = z.enum(["character", "place", "organization", "object", "other"]);
const EntityEvidenceSchema = z.object({
  name: EntityNameSchema,
  evidence: z.string().trim().min(1),
  sourceChapter: z.number().int().min(0),
}).strict();

export const StoryEntitySchema = z.object({
  id: EntityIdSchema,
  kind: EntityKindSchema,
  name: EntityNameSchema,
  evidence: z.string().trim().min(1),
  sourceChapter: z.number().int().min(0),
  aliases: z.array(EntityEvidenceSchema),
}).strict();
export type StoryEntity = z.infer<typeof StoryEntitySchema>;

export const StoryEntityInputSchema = z.object({
  id: EntityIdSchema,
  kind: EntityKindSchema,
  name: EntityNameSchema,
  evidence: z.string().trim().min(1),
  aliases: z.array(EntityEvidenceSchema.omit({sourceChapter:true})),
}).strict();
export type StoryEntityInput = z.infer<typeof StoryEntityInputSchema>;

export const CurrentStateFactSchema = z.object({
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1),
  validFromChapter: z.number().int().min(0),
  validUntilChapter: z.number().int().min(0).nullable(),
  sourceChapter: z.number().int().min(0),
  subjectId: EntityIdSchema.optional(),
  objectEntityId: EntityIdSchema.optional(),
}).strict();

export type CurrentStateFact = z.infer<typeof CurrentStateFactSchema>;

const CausalEventInputSchema = z.object({
  id: EntityIdSchema,
  description: z.string().trim().min(1),
  evidence: z.string().trim().min(1),
  participants: z.array(EntityIdSchema),
  causes: z.array(z.object({eventId:EntityIdSchema,evidence:z.string().trim().min(1)}).strict()),
}).strict();
export type CausalEventInput = z.infer<typeof CausalEventInputSchema>;
export const CausalEventSchema = CausalEventInputSchema.extend({sourceChapter:z.number().int().min(1)});
export type CausalEvent = z.infer<typeof CausalEventSchema>;

// A proposition is not a world fact merely because a person believes it.
export const EpistemicInputSchema=z.object({
  holder:z.discriminatedUnion("kind",[
    z.object({kind:z.literal("character"),entityId:EntityIdSchema}).strict(),
    z.object({kind:z.literal("reader")}).strict(),
  ]),
  proposition:z.string().trim().min(1),
  propositionId:EntityIdSchema.optional(),
  acquisition:z.object({
    mode:z.enum(["witnessed","told","read","inferred","remembered","disclosed"]),
    eventId:EntityIdSchema,
    fromEntityId:EntityIdSchema.optional(),
  }).strict().optional(),
  stance:z.enum(["knows","believes","suspects","disbelieves","unaware"]),
  evidence:z.string().min(1),
}).strict();
export type EpistemicInput=z.infer<typeof EpistemicInputSchema>;
export const EpistemicRecordSchema=EpistemicInputSchema.extend({sourceChapter:z.number().int().min(1)});
export type EpistemicRecord=z.infer<typeof EpistemicRecordSchema>;

export const CurrentStateStateSchema = z.object({
  chapter: z.number().int().min(0),
  facts: z.array(CurrentStateFactSchema),
  entities: z.array(StoryEntitySchema).optional(),
  events: z.array(CausalEventSchema).optional(),
  epistemic:z.array(EpistemicRecordSchema).optional(),
}).strict();

export type CurrentStateState = z.infer<typeof CurrentStateStateSchema>;

export const StateFactInputSchema = z.object({
  subjectId: EntityIdSchema.optional(),
  objectEntityId: EntityIdSchema.optional(),
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1),
}).strict();

export type StateFactInput = z.infer<typeof StateFactInputSchema>;

export const StateFactSelectorSchema = z.object({
  subjectId: EntityIdSchema.optional(),
  objectEntityId: EntityIdSchema.optional(),
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1).optional(),
}).strict();

export type StateFactSelector = z.infer<typeof StateFactSelectorSchema>;

export const StateFactOpsSchema = z.object({
  upsert: z.array(StateFactInputSchema),
  expire: z.array(StateFactSelectorSchema),
}).strict();

export type StateFactOps = z.infer<typeof StateFactOpsSchema>;

export const HookOpsSchema = z.object({
  upsert: z.array(HookRecordSchema),
  mention: z.array(z.string().min(1)),
  resolve: z.array(z.string().min(1)),
  defer: z.array(z.string().min(1)),
}).strict();

export type HookOps = z.infer<typeof HookOpsSchema>;

export const NewHookCandidateSchema = z.object({
  dependsOn: z.array(z.string().min(1)).optional(),
  paysOffInArc: z.string().optional(),
  type: z.string().min(1),
  expectedPayoff: z.string().min(1),
  notes: z.string(),
}).strict();

export type NewHookCandidate = z.infer<typeof NewHookCandidateSchema>;

export const RuntimeStateDeltaSchema = z.object({
  chapter: z.number().int().min(1),
  factOps: StateFactOpsSchema,
  entityOps: z.array(StoryEntityInputSchema).optional(),
  eventOps: z.array(CausalEventInputSchema).optional(),
  epistemicOps:z.array(EpistemicInputSchema).optional(),
  hookOps: HookOpsSchema,
  newHookCandidates: z.array(NewHookCandidateSchema),
  chapterSummary: ChapterSummaryRowSchema.optional(),
}).strict();

export type RuntimeStateDelta = z.infer<typeof RuntimeStateDeltaSchema>;