import { Type, type Static } from "@sinclair/typebox";
import { type AgentTool, type AgentToolResult, type AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { searchWeb } from "../utils/web-search.js";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { retrieveMaterials } from "../materials/retrieve.js";
import { estimateTextTokens } from "../llm/context-budget.js";
import { prefixByEstimatedTokens } from "../llm/semantic-input.js";
import { ResearchSearchConfigSchema } from "../models/project.js";
import { textResult } from "./tool-common.js";

// ---------------------------------------------------------------------------
// 2. Research Tool (research_web)
// ---------------------------------------------------------------------------

const ResearchWebParams = Type.Object({
  topic: Type.String({
    description: "Research question or topic, e.g. 1990s county cold-storage accounting workflow or Tang dynasty courier stations.",
  }),
  purpose: Type.String({
    description: "Why this research is needed, in the user's own terms. Research reports are references only and must not directly mutate story state.",
  }),
  depth: Type.Optional(Type.Union([
    Type.Literal("quick"),
    Type.Literal("standard"),
    Type.Literal("deep"),
  ], {
    description: "Research depth. Default standard.",
  })),
});

type ResearchWebParamsType = Static<typeof ResearchWebParams>;

export function createResearchWebTool(projectRoot: string): AgentTool<typeof ResearchWebParams> {
  return {
    name: "research_web",
    description:
      "Collect traceable web research for worldbuilding, era, profession, market, or fact-check questions. " +
      "Saves a Markdown report under .inkos/research/. It is reference material only; it must not modify books, chapters, or truth files.",
    label: "Research Web",
    parameters: ResearchWebParams,
    async execute(
      _toolCallId: string,
      params: ResearchWebParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { runResearchReport } = await import("../agents/researcher.js");
      onUpdate?.(textResult(`Researching: ${params.topic}`));
      const searchConfig = await readResearchSearchConfig(projectRoot);
      const searchOptions = searchConfig.enabled
        ? {
            apiKey: searchConfig.apiKey,
            apiKeyEnv: searchConfig.apiKeyEnv,
            baseUrl: searchConfig.baseUrl,
          }
        : {};
      const report = await runResearchReport({
        topic: params.topic,
        purpose: params.purpose,
        depth: params.depth ?? "standard",
      }, {
        search: (query, maxResults) => searchWeb(query, maxResults, searchOptions),
      });
      const reportDir = join(projectRoot, ".inkos", "research");
      await mkdir(reportDir, { recursive: true });
      const fileName = `${new Date().toISOString().replace(/[:.]/g, "-")}-${slugResearchTopic(params.topic)}.md`;
      const reportPath = join(reportDir, fileName);
      await writeFile(reportPath, report.markdown, "utf-8");
      return textResult(
        [
          `Research report saved: ${reportPath}`,
          `Sources collected: ${report.sources.length}.`,
          report.partialFailures.length > 0 ? `Partial failures: ${report.partialFailures.length}.` : "Partial failures: none.",
        ].join("\n"),
        {
          kind: "research_report",
          reportPath,
          topic: params.topic,
          purpose: params.purpose,
          depth: params.depth ?? "standard",
          sources: report.sources,
          partialFailures: report.partialFailures,
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Material Ingestion Tool (ingest_material)
// ---------------------------------------------------------------------------

const IngestMaterialParams = Type.Object({
  sourceKind: Type.Union([
    Type.Literal("url"),
    Type.Literal("file"),
  ], {
    description: "Use url for an external URL; use file for a user-uploaded file path shown in the Uploaded Files block.",
  }),
  url: Type.Optional(Type.String({
    description: "HTTP/HTTPS URL to fetch and extract. Supports HTML/text/JSON/PDF/DOCX/XLSX.",
  })),
  filePath: Type.Optional(Type.String({
    description: "Project-relative stored_path from the Uploaded Files block, e.g. .inkos/uploads/session/file.pdf.",
  })),
  filename: Type.Optional(Type.String({
    description: "Original filename when known.",
  })),
  mimeType: Type.Optional(Type.String({
    description: "MIME type when known, e.g. application/pdf or text/markdown.",
  })),
  title: Type.Optional(Type.String({
    description: "Human-readable material title.",
  })),
  purpose: Type.Optional(Type.String({
    description: "Why this material is being ingested. It remains reference material unless the user explicitly promotes it.",
  })),
});

type IngestMaterialParamsType = Static<typeof IngestMaterialParams>;

export function createIngestMaterialTool(projectRoot: string): AgentTool<typeof IngestMaterialParams> {
  return {
    name: "ingest_material",
    description:
      "Extract and archive a user-provided URL or uploaded file into .inkos/materials as traceable Markdown. " +
      "Supports HTML/text/JSON/Markdown/PDF/DOCX/XLSX. Office files are extracted as searchable text with table structure or cell references. This creates reference material only; it must not mutate canon, chapters, scripts, or play state.",
    label: "Ingest Material",
    parameters: IngestMaterialParams,
    async execute(
      _toolCallId: string,
      params: IngestMaterialParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const { ingestMaterial } = await import("../materials/ingest.js");
      onUpdate?.(textResult(params.sourceKind === "url"
        ? `Extracting URL: ${params.url ?? "(missing)"}`
        : `Extracting file: ${params.filePath ?? params.filename ?? "(missing)"}`));
      const asset = await ingestMaterial(projectRoot, {
        sourceKind: params.sourceKind,
        url: params.url,
        filePath: params.filePath,
        filename: params.filename,
        mimeType: params.mimeType,
        title: params.title,
        purpose: params.purpose ?? "reference",
      });
      return textResult(
        [
          `Material ingested: ${asset.markdownPath}`,
          `Material ID: ${asset.id}`,
          `Kind: ${asset.kind}; chars: ${asset.charCount}; source: ${asset.source}`,
          asset.totalPages !== undefined ? `PDF pages: ${asset.totalPages}` : "",
          `Use retrieve_material for task-relevant passages or read ${asset.markdownPath} for the complete source.`,
        ].filter(Boolean).join("\n"),
        {
          kind: "material_ingested",
          asset,
        },
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Material Retrieval Tool (retrieve_material)
// ---------------------------------------------------------------------------

const RetrieveMaterialParams = Type.Object({
  query: Type.String({
    description: "Natural-language query written by the agent from the user's current task, e.g. 冷库赔偿款 0607 账页 or storyboard shot requirements.",
  }),
  purpose: Type.Optional(Type.String({
    description: "Optional material purpose filter.",
  })),
  limit: Type.Optional(Type.Number({
    description: "Maximum number of material snippets to return. Default 5.",
  })),
});

type RetrieveMaterialParamsType = Static<typeof RetrieveMaterialParams>;

export function createRetrieveMaterialTool(projectRoot: string): AgentTool<typeof RetrieveMaterialParams> {
  return {
    name: "retrieve_material",
    description:
      "Retrieve traceable snippets from previously ingested .inkos/materials reference cards. " +
      "The agent supplies the semantic query; InkOS returns evidence pointers. This must not mutate canon, chapters, scripts, or play state.",
    label: "Retrieve Material",
    parameters: RetrieveMaterialParams,
    async execute(
      _toolCallId: string,
      params: RetrieveMaterialParamsType,
      _signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult(`Retrieving materials: ${params.query}`));
      const results = await retrieveMaterials(projectRoot, {
        query: params.query,
        purpose: params.purpose,
        limit: params.limit,
      });
      if (results.length === 0) {
        return textResult(
          "No matching archived materials were found. Ask the user to upload or ingest relevant material if needed.",
          {
            kind: "material_retrieval",
            query: params.query,
            purpose: params.purpose,
            results: [],
          },
        );
      }
      const snippets: string[] = [];
      const seen = new Set<string>();
      let omitted = 0;
      let remaining = 4096;
      for (const result of results) {
        // Ingested Markdown may include a generated title and metadata wrapper.
        // Keep its evidence span in the pointer; deduplicate the extracted text.
        const extracted = result.excerpt.replace(/^#[^\r\n]*\r?\n(?:\r?\n)?## Metadata\r?\n[\s\S]*?\r?\n## Extracted content\r?\n/u, "");
        const key = extracted.trim();
        if (seen.has(key)) { omitted++; continue; }
        seen.add(key);
        const pointer = "## " + result.title + "\n"
          + "material_id: " + result.id + "\n"
          + "source: " + result.source + "\n"
          + "path: " + result.markdownPath + ":" + result.charStart + "-" + result.charEnd + "\n";
        const allowance = Math.min(1200, remaining - estimateTextTokens(pointer) - 120);
        if (allowance <= 0) { omitted++; continue; }
        const excerpt = prefixByEstimatedTokens(extracted, allowance);
        const partial = excerpt.length !== extracted.length;
        const block = pointer + (partial ? "[Partial excerpt; path identifies the complete source span]\n" : "") + excerpt;
        const tokens = estimateTextTokens(block + "\n\n");
        if (tokens > remaining - 100) { omitted++; continue; }
        snippets.push(block);
        remaining -= tokens;
      }
      return textResult(
        [
          "Retrieved " + snippets.length + " material snippets.",
          ...snippets,
          ...(omitted ? [omitted + " duplicate or over-budget snippets omitted. Narrow the query or read the referenced material directly for additional evidence."] : []),
        ].join("\n\n"),
        {
          kind: "material_retrieval",
          query: params.query,
          purpose: params.purpose,
          results,
        },
      );
    },
  };
}

function slugResearchTopic(topic: string): string {
  const slug = topic
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "research";
}

async function readResearchSearchConfig(projectRoot: string) {
  try {
    const raw = JSON.parse(await readFile(join(projectRoot, "inkos.json"), "utf-8")) as Record<string, unknown>;
    return ResearchSearchConfigSchema.parse(raw.researchSearch ?? {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return ResearchSearchConfigSchema.parse({});
  }
}
