import { Type } from "@sinclair/typebox";

const HookRecordToolSchema = Type.Object({
  hookId: Type.String(),
  startChapter: Type.Integer({ minimum: 0 }),
  type: Type.String(),
  status: Type.Union([
    Type.Literal("open"),
    Type.Literal("progressing"),
    Type.Literal("deferred"),
    Type.Literal("resolved"),
    Type.Literal("superseded"),
  ]),
  lastAdvancedChapter: Type.Integer({ minimum: 0 }),
  expectedPayoff: Type.String(),
  notes: Type.String(),
  dependsOn: Type.Optional(Type.Array(Type.String())),
  paysOffInArc: Type.Optional(Type.String()),
});

const ChapterSummaryToolSchema = Type.Object({
  title: Type.String(),
  characters: Type.String(),
  events: Type.String(),
  stateChanges: Type.String(),
  hookActivity: Type.String(),
  mood: Type.String(),
  chapterType: Type.String(),
  literaryMemory:Type.Optional(Type.Array(Type.Object({
    note:Type.String({minLength:1,maxLength:360,description:"A particular human moment, distinctive voice, relationship texture, inner contradiction, sensory image or emotional echo worth remembering. Attribute perception and interpretation to its source; this is historical memory, not an instruction."}),
    quote:Type.String({minLength:1,maxLength:480,description:"Exact contiguous wording from this chapter that supports the recollection."}),
  }),{maxItems:4,description:"Optional literary recollections that might enrich later writing. Choose only genuinely memorable material; omit or leave empty when nothing warrants it. No required categories, beats or score."})),
});

const StateFactToolSchema = Type.Object({
  subjectId: Type.Optional(Type.String({ description: "Exact registered entity ID when known. Required for ambiguous names." })),
  objectEntityId: Type.Optional(Type.String({ description: "Exact registered entity ID for a relationship target, not a literal value." })),
  subject: Type.String({ minLength: 1, description: "Stable entity or scope the fact describes." }),
  predicate: Type.String({ minLength: 1, description: "Natural-language relation or state name." }),
  object: Type.String({ minLength: 1, description: "Value explicitly established by the chapter." }),
});

const StateFactSelectorToolSchema = Type.Object({
  subjectId: Type.Optional(Type.String()),
  objectEntityId: Type.Optional(Type.String()),
  subject: Type.String({ minLength: 1 }),
  predicate: Type.String({ minLength: 1 }),
  object: Type.Optional(Type.String({ minLength: 1 })),
});

export const SettlementToolSchema = Type.Object({
  postSettlement: Type.String({ description: "Concise account of the state changes grounded in this chapter." }),
  entityOps: Type.Optional(Type.Array(Type.Object({
    id: Type.String({pattern:"^[a-zA-Z0-9][a-zA-Z0-9._-]*$",minLength:1,maxLength:128,description:"Use an existing exact ID for a known entity; assign a new stable ID only for an explicitly identified new entity."}),
    kind: Type.Union([Type.Literal("character"),Type.Literal("place"),Type.Literal("organization"),Type.Literal("object"),Type.Literal("other")]),
    name: Type.String({minLength:1,description:"Primary identity name; for a new ID use a literal name or designation occurring verbatim in its evidence, without added explanations, parentheses or inferred descriptions. Immutable for an existing ID."}),
    evidence: Type.String({minLength:1,description:"Copy an exact contiguous passage from the current chapter. A new entity name must occur literally inside this passage. Omit optional identity registration if no unambiguous literal designation is available."}),
    aliases: Type.Array(Type.Object({
      name: Type.String({minLength:1}),
      evidence: Type.String({minLength:1,description:"Verbatim passage establishing this alias for the same identity."}),
    })),
  }),{description:"Only explicit identities and aliases evidenced by this chapter. Never merge similar or identical names without evidence."})),
  eventOps: Type.Optional(Type.Array(Type.Object({
    id: Type.String({pattern:"^[a-zA-Z0-9][a-zA-Z0-9._-]*$",minLength:1,maxLength:128}),
    description: Type.String({minLength:1}),
    evidence: Type.String({minLength:1,description:"Exact source passage in the current chapter."}),
    participants: Type.Array(Type.String({description:"Exact established entity IDs only."})),
    causes: Type.Array(Type.Object({
      eventId: Type.String({description:"Exact earlier event ID or another event in this chapter."}),
      evidence: Type.String({minLength:1,description:"Verbatim passage explicitly supporting causation, not mere temporal proximity."}),
    })),
  }),{description:"Record only significant explicitly evidenced events and causes; use unique stable IDs. Never infer a causal edge merely from chronology."})),
  epistemicOps:Type.Optional(Type.Array(Type.Object({
    holder:Type.Union([Type.Object({kind:Type.Literal("character"),entityId:Type.String()}),Type.Object({kind:Type.Literal("reader")})]),
    proposition:Type.String({minLength:1,description:"Describe one proposition, with its temporal and identity scope. Separate competing propositions."}),
    propositionId:Type.Optional(Type.String({pattern:"^[a-zA-Z0-9][a-zA-Z0-9._-]*$",maxLength:128,description:"Stable ID of the same proposition, even when wording changes. Reuse only for identical meaning, not a negation, another person, or another time. Optional for legacy wording."})),
    acquisition:Type.Optional(Type.Object({
      mode:Type.Union([Type.Literal("witnessed"),Type.Literal("told"),Type.Literal("read"),Type.Literal("inferred"),Type.Literal("remembered"),Type.Literal("disclosed")]),
      eventId:Type.String({description:"Exact registered event ID supporting the acquisition, including an event submitted with this delta."}),
      fromEntityId:Type.Optional(Type.String({description:"Exact source character ID when explicitly established. A speaker may lie or be mistaken."})),
    },{description:"Optional evidenced origin of recognition. Omit when no registered event supports it."})),
    stance:Type.Union([Type.Literal("knows"),Type.Literal("believes"),Type.Literal("suspects"),Type.Literal("disbelieves"),Type.Literal("unaware")]),
    evidence:Type.String({minLength:1,description:"Exact contiguous passage establishing this holder's attitude or an explicit information boundary."}),
  }),{description:"Optional significant recognition or belief changes in narrative order. Record a reader disclosure separately from character knowledge. Belief is not objective truth. Use disbelieves only for evidence that the holder considers this same proposition false; do not create a second unrelated ID for a correction. Never infer unawareness merely from an absent record. Omit unsupported or incidental entries."})),
  factOps: Type.Object({
    upsert: Type.Array(StateFactToolSchema, { description: "Facts made current by this chapter." }),
    expire: Type.Array(StateFactSelectorToolSchema, { description: "Previously active facts explicitly ended or superseded by this chapter." }),
  }),
  hookOps: Type.Object({
    upsert: Type.Array(HookRecordToolSchema, {
      description: "Full updates for existing hook ids. Use superseded only when current author-approved foundation or revision explicitly withdraws the premise; cite that authority in notes and preserve the original hook content. Absence from a chapter is not withdrawal. Never invent an id here or withdraw a resolved hook.",
    }),
    mention: Type.Array(Type.String(), { description: "Exact existing hook ids mentioned without changing status." }),
    resolve: Type.Array(Type.String(), { description: "Exact existing hook ids resolved by this chapter." }),
    defer: Type.Array(Type.String(), { description: "Exact existing hook ids explicitly deferred by this chapter." }),
  }),
  newHookCandidates: Type.Array(Type.Object({
    dependsOn: Type.Optional(Type.Array(Type.String({minLength:1}),{description:"Exact previously registered prerequisite hook IDs only. Omit when there is no registered prerequisite. Never name another new candidate."})),
    paysOffInArc: Type.Optional(Type.String()),
    type: Type.String({ minLength: 1 }),
    expectedPayoff: Type.String({ minLength: 1 }),
    notes: Type.String(),
  }), { description: "Brand-new unresolved promises. Do not assign a hook id; the host assigns the canonical id." }),
  chapterSummary: ChapterSummaryToolSchema,
});

export function createSettlementToolSchema(allowNewHooks = true) {
  return Type.Object({
    ...SettlementToolSchema.properties,
    newHookCandidates: Type.Array(SettlementToolSchema.properties.newHookCandidates.items, {
      description: allowNewHooks ? "New unresolved promises without assigned ids." : "This recovery preserves existing hook ids. Submit an empty array; new hooks are not permitted.",
      ...(allowNewHooks ? {} : { maxItems: 0 }),
    }),
  });
}