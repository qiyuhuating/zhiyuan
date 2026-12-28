import { Type } from "@sinclair/typebox";
import { type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { StateManager } from "../state/manager.js";
import { deleteLatestChapter } from "../state/chapter-delete.js";
import { type PipelineRunner } from "../pipeline/runner.js";
import { activatedSkillIds } from "../skills/activations.js";
import { resolveToolBookId, textResult } from "./tool-common.js";
import { resolveProductionToolSkills, runPipelineWithAgentContext, type SkillAwareProductionOptions } from "./production-tool-common.js";

const DeleteLatestChapterParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  chapterNumber: Type.Optional(Type.Number({
    description: "Latest chapter number expected by the user. The tool rejects middle-chapter deletion.",
  })),
});

export function createDeleteLatestChapterTool(
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof DeleteLatestChapterParams> {
  return {
    name: "delete_latest_chapter",
    description:
      "Safely delete only the latest chapter, preserve its manuscript under chapters/.trash, " +
      "and roll story state back to the previous chapter snapshot. Never deletes a middle chapter.",
    label: "Delete Latest Chapter",
    parameters: DeleteLatestChapterParams,
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      const bookId = resolveToolBookId("delete_latest_chapter", params.bookId, activeBookId);
      const state = new StateManager(projectRoot);
      const releaseLock = await state.acquireBookLock(bookId);
      try {
        const result = await deleteLatestChapter(state, bookId, {
          chapterNumber: params.chapterNumber,
        });
        return textResult(
          `Deleted latest chapter ${result.deletedChapter} from "${bookId}", preserved it in trash, and rolled story state back to chapter ${result.rolledBackTo}.`,
          {
            kind: "chapter_deleted",
            ...result,
          },
        );
      } finally {
        await releaseLock();
      }
    },
  };
}

const ResyncChapterStateParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Book ID. Omit to use the active book." })),
  chapterNumber: Type.Optional(Type.Number({ description: "Latest chapter number to rebuild from its persisted body. Omit to use the latest chapter." })),
  allowNewHooks: Type.Optional(Type.Boolean({
    description:
      "Whether settlement may create brand-new hook IDs. Set false when the user asks to preserve stable hook IDs, avoid replacement hooks, or only repair existing truth state.",
  })),
});

export function createResyncChapterStateTool(
  pipeline: PipelineRunner,
  activeBookId: string | null,
  options: SkillAwareProductionOptions & { readonly language?: "zh" | "en" } = {},
): AgentTool<typeof ResyncChapterStateParams> {
  return {
    name: "resync_chapter_state",
    description:
      "Keep the persisted chapter body unchanged, rebuild its derived story state, summaries, and hooks from the previous chapter snapshot, then run a fresh audit. " +
      "Use after an explicit chapter edit or when the user asks to repair/synchronize truth state without rewriting prose. Only the latest chapter is supported.",
    label: "Resync Chapter State",
    parameters: ResyncChapterStateParams,
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
      const bookId = resolveToolBookId("resync_chapter_state", params.bookId, activeBookId);
      const activatedSkills = resolveProductionToolSkills(options);
      const result = await runPipelineWithAgentContext(
        pipeline,
        signal,
        activatedSkills,
        () => pipeline.resyncChapterStateAndAudit(bookId, params.chapterNumber, {
          allowNewHooks: params.allowNewHooks,
        }),
      );
      const observations = result.audit.observations;
      const zh = options.language !== "en";
      const summary = [
        zh
          ? `第 ${result.chapter.chapterNumber} 章正文未改动；状态、摘要与伏笔已重建，记录 ${observations.length} 条审查观察。`
          : `Chapter ${result.chapter.chapterNumber} prose was unchanged; state, summaries, and hooks were rebuilt with ${observations.length} review observation(s).`,
        ...observations.map((observation) => `- ${observation.code}: ${observation.summary}`),
      ].join("\n");
      return textResult(summary, {
        kind: "chapter_state_resynced",
        workId: bookId,
        bookId,
        chapterNumber: result.chapter.chapterNumber,
        observations,
        summary: result.audit.summary,
        skillIds: activatedSkillIds(activatedSkills),
      });
    },
  };
}
