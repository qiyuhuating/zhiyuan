import { Type } from "@sinclair/typebox";

export const ChapterMemoToolSchema = Type.Object({
  goal: Type.String({ minLength: 1, description: "A concise provisional creative direction, including a quiet or exploratory direction when appropriate." }),
  body: Type.String({ minLength: 1, description: "A brief, readable creative orientation; do not prescribe unrequested scene actions." }),
  threadRefs: Type.Array(Type.String({ minLength: 1, description: "An existing thread or hook id from the supplied context." })),
});
