import { Type } from "@sinclair/typebox";

export const FoundationOutlineToolSchema = Type.Object({
  storyFrame: Type.String({ minLength: 1, description: "Readable foundation: premise, distinctive interests, character motives, established boundaries and provisional possibilities. Do not prescribe an unrequested resolution." }),
  volumeMap: Type.String({ minLength: 1, description: "Readable broad direction for the requested span; use arcs, chapters or other divisions as appropriate. Do not require a fixed event sequence unless the author requests it." }),
});

export const BookRulesDataToolSchema = Type.Object({
  protagonist: Type.Optional(Type.Object({
    name: Type.String(),
    personalityLock: Type.Array(Type.String({description:"Author-required or canon-established traits; do not turn a habit into an absolute behavioral rule."})),
    behavioralConstraints: Type.Array(Type.String({description:"Explicit author or established canon constraints only, not predictions of future choices."})),
  })),
  genreLock: Type.Optional(Type.Object({
    primary: Type.String(),
    forbidden: Type.Array(Type.String()),
  })),
  narrativePerson: Type.Optional(Type.String({ description: "Narrative person in the user's own terms." })),
  prohibitions: Type.Array(Type.String({description:"Only author-imposed or established world constraints; never generic craft advice."})),
  enableFullCastTracking: Type.Boolean(),
  fanficMode: Type.Optional(Type.String()),
  allowedDeviations: Type.Array(Type.String()),
});

export const FoundationDetailsToolSchema = Type.Object({
  bookRules: Type.String({ minLength: 1, description: "Readable book-rules Markdown." }),
  bookRulesData: BookRulesDataToolSchema,
  pendingHooks: Type.Array(Type.Object({
    hookId: Type.String({ minLength: 1 }),
    type: Type.String({ minLength: 1 }),
    expectedPayoff: Type.String({ minLength: 1 }),
    notes: Type.String(),
  })),
});

export const FoundationCastIndexToolSchema = Type.Object({
  roles: Type.Array(Type.Object({
    tier: Type.Union([Type.Literal("major"), Type.Literal("minor")]),
    name: Type.String({ minLength: 1 }),
  }), { minItems: 1 }),
});

export function foundationCastDocumentsToolSchema(roles:readonly {name:string}[]) {
  return Type.Object(Object.fromEntries(roles.map((role,index)=>[
    `role_${index+1}_content`,
    Type.String({minLength:1,description:`An individual opening portrait of ${role.name}, in freely chosen Markdown prose. Choose depth and length appropriate to this character; a few telling details can be enough. Leave future development open. Submit text directly.`}),
  ])),{additionalProperties:false});
}
