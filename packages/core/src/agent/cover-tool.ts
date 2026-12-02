import { Type, type Static } from "@sinclair/typebox";
import { type ActionPayload } from "../interaction/action-envelope.js";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 4. Standalone Cover Tool
// ---------------------------------------------------------------------------

const GenerateCoverParams = Type.Object({
  includeTitle: Type.Optional(Type.Boolean({ description: "Render the title in the final cover. Set false only when the user requests an unlettered background." })),
  title: Type.String({
    description: "Required book or short-fiction title. Use the real story title when regenerating an existing cover.",
  }),
  intro: Type.Optional(Type.String({
    description: "Optional synopsis or one-paragraph story hook to guide the cover.",
  })),
  sellingPoints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
    description: "Optional concrete selling points for the cover.",
  })),
  coverPrompt: Type.Optional(Type.String({
    description: "Optional concrete or revised visual direction. Use this when the user changes the cover prompt through chat. Keep it short and commercial; do not paste the whole story.",
  })),
  outputDir: Type.Optional(Type.String({
    description: "Usually omit for the active Work: its current sales package supplies missing synopsis, selling points and visual direction, and determines the canonical cover location. An explicit directory must be works/<id>/source or works/<id>/source/final.",
  })),
  coverModel: Type.Optional(Type.String({
    description: "Optional image model. Usually omit and use Studio cover config.",
  })),
  coverSize: Type.Optional(Type.String({
    description: "Optional image size, default 1024x1360.",
  })),
});

type GenerateCoverParamsType = Static<typeof GenerateCoverParams>;

export function createGenerateCoverTool(
  projectRoot: string,
  options: { readonly actionPayload?: ActionPayload; readonly activeWorkId?: string } = {},
): AgentTool<typeof GenerateCoverParams> & { readonly artifactsCommitted: true } {
  return {
    artifactsCommitted: true,
    name: "generate_cover",
    description:
      "Generate only a cover image and cover prompt from a title/synopsis/visual direction. " +
      "Use this when the user asks to create/regenerate a cover or revise the cover prompt through chat, without rerunning story generation.",
    label: "Generate Cover",
    parameters: GenerateCoverParams,
    async execute(
      _toolCallId: string,
      params: GenerateCoverParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { generateShortFictionCover } = await import("../pipeline/short-fiction-runner.js");
      onUpdate?.(textResult("Generating cover image..."));
      const coverPayload = options.actionPayload?.generateCover;
      const result = await generateShortFictionCover({
        projectRoot,
        workId: options.activeWorkId,
        title: coverPayload?.title ?? params.title,
        intro: coverPayload?.intro ?? params.intro,
        sellingPoints: coverPayload?.sellingPoints ?? params.sellingPoints,
        coverPrompt: coverPayload?.coverPrompt ?? params.coverPrompt,
        includeTitle: params.includeTitle,
        outputDir: coverPayload?.outputDir ?? params.outputDir,
        coverModel: params.coverModel,
        coverSize: params.coverSize,
        signal: _signal,
      });
      return textResult(
        [
          `Cover generated for "${result.title}".`,
          `Cover prompt: ${result.coverPromptPath}`,
          `Cover image: ${result.coverImagePath}`,
        ].join("\n"),
        { kind: "cover_generated", ...result },
      );
    },
  };
}
