import { Type, type Static } from "@sinclair/typebox";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { assertSafeBookId } from "../utils/book-id.js";
import { bindBookReference, listBookReferences, unbindBookReference } from "../references/book-references.js";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 5. Book Reference Binding Tool (manage_book_reference)
// ---------------------------------------------------------------------------

const ManageBookReferenceParams = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("bind"),
    Type.Literal("unbind"),
  ], {
    description: "list = inspect bindings; bind = attach an ingested material to this book; unbind = remove that attachment without deleting the project asset.",
  }),
  materialId: Type.Optional(Type.String({
    description: "Exact material asset id returned by ingest_material. Required for bind and unbind.",
  })),
  uses: Type.Optional(Type.Array(Type.String(), {
    description: "bind only: user-defined natural-language purposes, e.g. 开篇机制, 人物关系, 调查节奏. Preserve the user's words instead of mapping them to a fixed taxonomy.",
  })),
  note: Type.Optional(Type.String({
    description: "bind only: optional user instruction that limits how this reference may be used.",
  })),
});

type ManageBookReferenceParamsType = Static<typeof ManageBookReferenceParams>;

export function createManageBookReferenceTool(
  projectRoot: string,
  activeBookId: string,
): AgentTool<typeof ManageBookReferenceParams> {
  const bookId = assertSafeBookId(activeBookId, "manage_book_reference.bookId");
  return {
    name: "manage_book_reference",
    description:
      "Bind already-ingested project materials to the active book with user-defined purposes, list current bindings, or unbind them. " +
      "The material remains stored once under .inkos/materials. Binding never copies prose into the book and never changes canon by itself.",
    label: "Manage Book Reference",
    parameters: ManageBookReferenceParams,
    async execute(
      _toolCallId: string,
      params: ManageBookReferenceParamsType,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      signal?.throwIfAborted();
      if (params.action === "list") {
        const listed = await listBookReferences(projectRoot, bookId);
        const references = listed.references.map((reference) => ({
          materialId: reference.materialId,
          title: reference.title,
          uses: reference.uses,
          note: reference.note,
          available: reference.available,
          error: reference.error,
        }));
        return textResult(
          references.length === 0
            ? `No reference materials are bound to book "${bookId}".`
            : [
                `Bound references for "${bookId}":`,
                ...references.map((reference) => [
                  `- ${reference.title ?? reference.materialId} (${reference.materialId})`,
                  `  uses: ${reference.uses.join("; ")}`,
                  reference.note ? `  note: ${reference.note}` : undefined,
                  reference.available ? undefined : `  unavailable: ${reference.error ?? "material missing"}`,
                ].filter(Boolean).join("\n")),
              ].join("\n"),
          { kind: "book_reference_list", bookId, references },
        );
      }

      const materialId = params.materialId?.trim();
      if (!materialId) throw new Error(`manage_book_reference.${params.action} requires materialId.`);
      if (params.action === "unbind") {
        onUpdate?.(textResult(`Unbinding reference ${materialId} from ${bookId}...`));
        const result = await unbindBookReference(projectRoot, bookId, materialId);
        return textResult(
          result.removed
            ? `Reference ${materialId} was unbound from "${bookId}". The project asset was kept.`
            : `Reference ${materialId} was not bound to "${bookId}".`,
          { kind: "book_reference_unbound", bookId, materialId, removed: result.removed },
        );
      }

      const uses = params.uses ?? [];
      onUpdate?.(textResult(`Binding reference ${materialId} to ${bookId}...`));
      const manifest = await bindBookReference(projectRoot, bookId, {
        materialId,
        uses,
        note: params.note,
      });
      const binding = manifest.bindings.find((entry) => entry.materialId === materialId)!;
      return textResult(
        [
          `Reference ${materialId} was bound to "${bookId}".`,
          `Uses: ${binding.uses.join("; ")}`,
          binding.note ? `Note: ${binding.note}` : undefined,
          "Future chapter composition may select relevant sections; the reference does not override author intent or canon.",
        ].filter(Boolean).join("\n"),
        {
          kind: "book_reference_bound",
          bookId,
          materialId,
          uses: binding.uses,
          note: binding.note,
        },
      );
    },
  };
}
