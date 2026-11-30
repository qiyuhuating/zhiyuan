import { Type } from "@sinclair/typebox";

export const ChapterMemoToolSchema = Type.Object({
  goal: Type.String({ minLength: 1, description: "A concise provisional creative direction, including a quiet or exploratory direction when appropriate." }),
  body: Type.String({ minLength: 1, description: "A brief, readable creative orientation; do not prescribe unrequested scene actions." }),
  threadRefs: Type.Array(Type.String({ minLength: 1, description: "An existing thread or hook id from the supplied context." })),
  preexistingKnowledge:Type.Optional(Type.Array(Type.Object({
    entityId:Type.String({minLength:1}),
    proposition:Type.String({minLength:1}),
    propositionId:Type.Optional(Type.String({description:"Exact existing proposition ID, when registered. Do not invent semantic equivalence."})),
  }),{maxItems:16,description:"Only indispensable assumptions that an already registered character knows a specific recorded proposition before this chapter starts. Copy the exact character ID and proposition from the ledger. If the character learns, guesses or investigates it during the chapter, describe that opportunity in the memo instead. Omit when not needed."})),
});
