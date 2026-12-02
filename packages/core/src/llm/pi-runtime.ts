import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { normalizeContext, type Api, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";

let models: ReturnType<typeof builtinModels> | undefined;
// A custom gateway's provider ID need not match the selected wire protocol.
const protocols = new Map([
  ["anthropic-messages", anthropicMessagesApi()],
  ["openai-completions", openAICompletionsApi()],
  ["openai-responses", openAIResponsesApi()],
]);

export async function providerApiKey(provider: string) {
  return (await (models ??= builtinModels()).getAuth(provider))?.auth.apiKey;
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
    : (models ??= builtinModels()).streamSimple(model, context, options);
}

export function completeSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  return streamSimple(model, context, options).result();
}
