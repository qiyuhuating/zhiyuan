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
    name: Type.String({minLength:1,description:"Primary identity name; immutable for an existing ID."}),
    evidence: Type.String({minLength:1,description:"Verbatim source passage from the current chapter supporting this identity."}),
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
    dependsOn: Type.Optional(Type.Array(Type.String({minLength:1}),{description:"Exact existing prerequisite hook IDs only."})),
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
