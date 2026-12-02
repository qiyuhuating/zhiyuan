import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { lazyStream, normalizeContext, type Api, type Context, type Model, type MutableModels, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";

let registry: MutableModels | undefined;
async function getRegistry(): Promise<MutableModels> {
  if (registry) return registry;
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  return registry ??= builtinModels();
}

// A custom gateway's provider ID need not match the selected wire protocol.
const protocols = new Map([
  ["anthropic-messages", anthropicMessagesApi()],
  ["openai-completions", openAICompletionsApi()],
  ["openai-responses", openAIResponsesApi()],
]);

export async function providerApiKey(provider: string) {
  const models = await getRegistry();
  return (await models.getAuth(provider))?.auth.apiKey;
}

export function streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  const protocol = protocols.get(model.api);
  if ((model.api === "openai-completions" || model.api === "openai-responses") &&
      !options?.apiKey && isApiKeyOptionalForEndpoint(model)) {
    // The SDK requires a key even for unauthenticated servers. Suppress its
    // generated Bearer header while preserving explicitly configured headers.
    options = { ...options, apiKey: "unused", headers: { Authorization: null, ...model.headers, ...options?.headers } };
  }
  return protocol
    ? protocol.streamSimple(model, normalizeContext(context), options)
    : lazyStream(model, async () => (await getRegistry()).streamSimple(model, context, options), undefined, options?.signal);
}

export function completeSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  return streamSimple(model, context, options).result();
}
