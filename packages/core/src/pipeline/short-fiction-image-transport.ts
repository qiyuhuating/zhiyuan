import { Buffer } from "node:buffer";
import { readFile, realpath } from "node:fs/promises";
import { safeChildPath } from "../utils/path-safety.js";
import { isAbsolute, join, relative } from "node:path";
import { agentTrajectoryHeaders, beginAgentModelCall, type AgentModelCallTrace } from "../llm/agent-trajectory.js";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";
import { createHash } from "node:crypto";
import { coverSecretKey, normalizeCoverBaseUrl, normalizeCoverModelReference, resolveCoverProviderPreset, type CoverProviderPreset } from "../llm/cover-providers.js";
import { ProjectConfigSchema } from "../models/project.js";
import { loadSecrets } from "../llm/secrets.js";

/**
 * Generate one image from a free-text prompt via whichever image API the cover
 * config resolves to (gemini / images / responses). Shared by cover generation
 * and the interactive-world (Play) illustration feature so both go through the
 * same provider plumbing.
 */
export interface ImageReference {
  readonly buffer: Buffer;
  readonly mimeType: "image/png" | "image/jpeg";
}

/** Only saved image bytes inside this project may become a provider reference. */
export async function loadImageReference(root: string, path: string): Promise<ImageReference | undefined> {
  const canonicalRoot = await realpath(root);
  let canonicalPath: string;
  try { canonicalPath = await realpath(safeChildPath(root, path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const child = relative(canonicalRoot, canonicalPath);
  if (child === ".." || child.startsWith("../") || isAbsolute(child)) throw Object.assign(new Error("Image reference must remain inside the project."), {code:"IMAGE_REFERENCE_OUTSIDE_PROJECT"});
  const buffer = await readFile(canonicalPath);
  const mimeType = buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png"
    : buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 ? "image/jpeg" : undefined;
  if (!mimeType) throw Object.assign(new Error("The image reference is not a PNG or JPEG."), {code:"IMAGE_REFERENCE_INVALID"});
  return {buffer, mimeType};
}

export async function generateImageFromPrompt(
  request: ShortFictionCoverRequest,
  prompt: string,
  size: string,
  signal?: AbortSignal,
  reference?: ImageReference,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const trace = beginAgentModelCall();
  recordExecutionEvidence("model-call-started", { trace, model: request.model, modality: "image", prompt, size,
    ...(reference ? {reference:{mimeType:reference.mimeType,byteLength:reference.buffer.length,checksum:`sha256:${createHash("sha256").update(reference.buffer).digest("hex")}`}} : {}),
  });
  try {
    const image = await generateImageFromPromptImpl({ ...request, trace }, prompt, size, signal, reference);
    recordExecutionEvidence("model-call-completed", { modelCallId: trace?.modelCallId, status: "done", modality: "image", byteLength: image.buffer.length, checksum: `sha256:${createHash("sha256").update(image.buffer).digest("hex")}` });
    return image;
  } catch (error) {
    recordExecutionEvidence("model-call-completed", { modelCallId: trace?.modelCallId, status: "error", modality: "image", error: String(error) });
    throw error;
  }
}

async function generateImageFromPromptImpl(request: ShortFictionCoverRequest, prompt: string, size: string, signal?: AbortSignal, reference?: ImageReference): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  if (request.api === "gemini") {
    const payload = await generateGeminiCover(request, prompt, signal, reference);
    return { buffer: Buffer.from(payload.base64, "base64"), extension: payload.extension };
  }
  if (request.api === "images") {
    return generateImagesCover(request, prompt, size, signal, reference);
  }

  const endpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/u, "")}/responses`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${request.apiKey}`,
      ...agentTrajectoryHeaders(request.endpoint ?? request.baseUrl, request.trace, 1, { effort: "disabled" }),
    },
    body: JSON.stringify({
      model: request.model,
      input: reference ? [{role:"user",content:[{type:"input_text",text:prompt},{type:"input_image",image_url:`data:${reference.mimeType};base64,${reference.buffer.toString("base64")}`}]}] : prompt,
      tools: [{ type: "image_generation", size }],
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`image generation failed: HTTP ${response.status} ${text}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`image generation returned non-JSON response: ${String(error)}`);
  }

  const imageBase64 = extractResponsesImageBase64(payload);
  if (!imageBase64) {
    throw new Error("image generation response did not include image_generation_call result.");
  }
  return { buffer: Buffer.from(imageBase64, "base64"), extension: "png" };
}

export interface ShortFictionCoverRequest {
  readonly api: CoverProviderPreset["api"];
  readonly trace?: AgentModelCallTrace;
  readonly baseUrl: string;
  readonly endpoint?: string;
  readonly model: string;
  readonly apiKey: string;
}

export async function resolveCoverGenerationRequest(input: {
  readonly root: string;
  readonly coverBaseUrl?: string;
  readonly coverEndpoint?: string;
  readonly coverModel?: string;
  readonly coverApiKeyEnv?: string;
}): Promise<ShortFictionCoverRequest> {
  if (input.coverEndpoint || input.coverBaseUrl || process.env.INKOS_COVER_ENDPOINT || process.env.INKOS_COVER_BASE_URL) {
    const endpoint = resolveCoverEndpoint(input.coverEndpoint, input.coverBaseUrl);
    const baseUrl = input.coverBaseUrl || process.env.INKOS_COVER_BASE_URL || endpoint
      .replace(/\/responses\/?$/u, "")
      .replace(/\/images\/generations\/?$/u, "");
    const requestedModel = input.coverModel || process.env.INKOS_COVER_MODEL;
    const preset = ["kkaiapi", "openai", "google"].map(resolveCoverProviderPreset)
      .find(provider => provider && normalizeCoverBaseUrl(baseUrl) === provider.baseUrl);
    return {
      api: endpoint.includes("/responses") ? "responses" : "images",
      baseUrl,
      endpoint,
      model: preset ? normalizeCoverModelReference(requestedModel, preset) : requestedModel || "gpt-image-2",
      apiKey: resolveCoverApiKey(input.coverApiKeyEnv || "INKOS_COVER_API_KEY"),
    };
  }

  const projectCover = await readProjectCoverConfig(input.root);
  if (!projectCover) {
    throw new Error("cover endpoint is required. Configure cover generation in Studio or set INKOS_COVER_BASE_URL.");
  }

  const preset = resolveCoverProviderPreset(projectCover.service);
  if (!preset) {
    throw new Error(`Unsupported cover service: ${projectCover.service}`);
  }
  const apiKey = await resolveProjectCoverApiKey(input.root, projectCover.service);
  if (!apiKey) {
    throw new Error(`Cover API key is required. Configure a cover key for ${preset.label}.`);
  }

  return {
    api: preset.api,
    baseUrl: projectCover.baseUrl || preset.baseUrl,
    model: normalizeCoverModelReference(input.coverModel, preset, projectCover.model),
    apiKey,
  };
}

async function readProjectCoverConfig(root: string): Promise<{
  readonly service: string;
  readonly model?: string;
  readonly baseUrl?: string;
} | undefined> {
  const parsed = ProjectConfigSchema.parse(JSON.parse(await readFile(join(root, "inkos.json"), "utf-8")));
  const cover = parsed.llm.cover;
  if (!cover) return undefined;
  const baseUrl = normalizeCoverBaseUrl(cover.baseUrl);
  return {
    service: cover.service,
    model: cover.model,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

async function resolveProjectCoverApiKey(root: string, service: string): Promise<string> {
  const secrets = await loadSecrets(root);
  return secrets.services[coverSecretKey(service)]?.apiKey
    || secrets.services[service]?.apiKey
    || process.env[`${service.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`]
    || "";
}

async function generateImagesCover(
  request: ShortFictionCoverRequest,
  prompt: string,
  size: string,
  signal?: AbortSignal,
  reference?: ImageReference,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const generationEndpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/u, "")}/images/generations`;
  const endpoint = reference ? generationEndpoint.replace(/\/images\/(?:generations|edits)\/?$/u, "/images/edits") : generationEndpoint;
  if (reference && !endpoint.endsWith("/images/edits")) throw Object.assign(new Error("The configured image endpoint has no compatible image-edit route."), {code:"IMAGE_EDIT_ENDPOINT_REQUIRED"});
  const form = reference ? new FormData() : undefined;
  if (form && reference) {
    form.set("model", request.model); form.set("prompt", prompt); form.set("n", "1"); form.set("size", size);
    form.set("image", new Blob([new Uint8Array(reference.buffer)], {type:reference.mimeType}), reference.mimeType === "image/png" ? "reference.png" : "reference.jpg");
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      ...(form ? {} : {"Content-Type": "application/json"}),
      Authorization: `Bearer ${request.apiKey}`,
      ...agentTrajectoryHeaders(request.endpoint ?? request.baseUrl, request.trace, 1, { effort: "disabled" }),
    },
    body: form ?? JSON.stringify({
      model: request.model,
      prompt,
      n: 1,
      size,
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`cover generation failed: HTTP ${response.status} ${text}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`cover generation returned non-JSON response: ${String(error)}`);
  }

  const image = extractImagesGenerationImage(payload);
  recordExecutionEvidence('image-http-response',{
    modelCallId:request.trace?.modelCallId,status:response.status,requestId:response.headers.get('x-request-id'),
    responseBytes:Buffer.byteLength(text),responseHash:createHash('sha256').update(text).digest('hex'),
    payloadKeys:payload&&typeof payload==='object'?Object.keys(payload):[],imagePresent:!!image,
  });
  if (image?.base64) {
    return {
      buffer: Buffer.from(image.base64, "base64"),
      extension: image.extension,
    };
  }
  if (image?.url) {
    return downloadGeneratedCoverImage(image.url, request.apiKey, request.endpoint ?? request.baseUrl, signal);
  }
  throw new Error("cover generation response did not include image URL or base64 data.");
}

export function extractImagesGenerationImage(payload: unknown): (
  | { readonly base64: string; readonly extension: "png" | "jpg"; readonly url?: undefined }
  | { readonly url: string; readonly base64?: undefined; readonly extension?: undefined }
) | undefined {
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return undefined;

  for (const item of data) {
    const record = item as { b64_json?: unknown; url?: unknown };
    if (typeof record.b64_json === "string" && record.b64_json.trim()) {
      return { base64: record.b64_json.trim(), extension: "png" };
    }
    if (typeof record.url === "string" && record.url.trim()) {
      return { url: record.url.trim() };
    }
  }

  return undefined;
}

async function downloadGeneratedCoverImage(
  url: string,
  apiKey: string,
  providerUrl: string,
  signal?: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly extension: "png" | "jpg" }> {
  const response = await fetch(url, { signal });
  const providerOrigin = new URL(providerUrl).origin;
  const trusted = new URL(url).origin === providerOrigin
    && (!response.url || new URL(response.url).origin === providerOrigin);
  const fallbackResponse = trusted && (response.status === 401 || response.status === 403)
    ? await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal })
    : response;
  if (!fallbackResponse.ok) {
    const text = await fallbackResponse.text();
    throw Object.assign(new Error(`cover image download failed: HTTP ${fallbackResponse.status} ${text}`), {code:"IMAGE_DOWNLOAD_FAILED", status:fallbackResponse.status});
  }
  const contentType = fallbackResponse.headers.get("content-type") ?? "";
  const buffer = Buffer.from(await fallbackResponse.arrayBuffer());
  return {
    buffer,
    extension: coverImageExtension(contentType, url),
  };
}

function coverImageExtension(contentType: string, url: string): "png" | "jpg" {
  const normalized = `${contentType} ${url}`.toLowerCase();
  return normalized.includes("jpeg") || normalized.includes(".jpg") || normalized.includes(".jpeg") ? "jpg" : "png";
}

async function generateGeminiCover(
  request: ShortFictionCoverRequest,
  prompt: string,
  signal?: AbortSignal,
  reference?: ImageReference,
): Promise<{ readonly base64: string; readonly extension: "png" | "jpg" }> {
  const endpoint = `${request.baseUrl.replace(/\/+$/u, "")}/models/${encodeURIComponent(request.model)}:generateContent?key=${encodeURIComponent(request.apiKey)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }, ...(reference ? [{inlineData:{mimeType:reference.mimeType,data:reference.buffer.toString("base64")}}] : [])] }],
      generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`cover generation failed: HTTP ${response.status} ${text}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`cover generation returned non-JSON response: ${String(error)}`);
  }

  const image = extractGeminiImageBase64(payload);
  if (!image) {
    throw new Error("cover generation response did not include Gemini inline image data.");
  }
  return image;
}

export function extractResponsesImageBase64(payload: unknown): string | undefined {
  const output = (payload as { output?: unknown }).output;
  if (!Array.isArray(output)) return undefined;

  for (const item of output) {
    const record = item as { type?: unknown; result?: unknown; content?: unknown };
    if (record.type === "image_generation_call" && typeof record.result === "string" && record.result.trim()) {
      return record.result.trim();
    }
    if (Array.isArray(record.content)) {
      for (const contentItem of record.content) {
        const contentRecord = contentItem as { result?: unknown; image_base64?: unknown };
        if (typeof contentRecord.result === "string" && contentRecord.result.trim()) return contentRecord.result.trim();
        if (typeof contentRecord.image_base64 === "string" && contentRecord.image_base64.trim()) return contentRecord.image_base64.trim();
      }
    }
  }

  return undefined;
}

export function extractGeminiImageBase64(payload: unknown): { readonly base64: string; readonly extension: "png" | "jpg" } | undefined {
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return undefined;

  for (const candidate of candidates) {
    const parts = (candidate as { content?: { parts?: unknown } }).content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inlineData = (part as { inlineData?: unknown; inline_data?: unknown }).inlineData
        ?? (part as { inlineData?: unknown; inline_data?: unknown }).inline_data;
      const record = inlineData as { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined;
      if (typeof record?.data !== "string" || !record.data.trim()) continue;
      const mimeType = String(record.mimeType ?? record.mime_type ?? "image/png").toLowerCase();
      return {
        base64: record.data.trim(),
        extension: mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : "png",
      };
    }
  }

  return undefined;
}

export function resolveCoverApiKey(apiKeyEnv: string): string {
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    throw new Error(`Cover API key is required. Set ${apiKeyEnv} or pass coverApiKeyEnv.`);
  }
  return apiKey;
}

function resolveCoverEndpoint(coverEndpoint?: string, coverBaseUrl?: string): string {
  const endpoint = coverEndpoint || process.env.INKOS_COVER_ENDPOINT;
  if (endpoint) return endpoint;
  const baseUrl = coverBaseUrl || process.env.INKOS_COVER_BASE_URL;
  if (!baseUrl) {
    throw new Error("cover endpoint is required. Set INKOS_COVER_BASE_URL or disable cover generation.");
  }
  return `${baseUrl.replace(/\/+$/u, "")}/images/generations`;
}
