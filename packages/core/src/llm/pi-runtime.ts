import { lazyStream, normalizeContext, type Api, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";

const apis = new Map([
  ["openai-completions", openAICompletionsApi()],
  ["openai-responses", openAIResponsesApi()],
  ["anthropic-messages", anthropicMessagesApi()],
]);
let models: ReturnType<typeof builtinModels> | undefined;
export async function resolvePiApiKey(provider: string): Promise<string | undefined> {
  models ??= builtinModels();
  return (await models.getAuth(provider))?.auth.apiKey;
}
export function streamPi(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  const api = apis.get(model.api);
  if (!api) throw new Error("Unsupported model API: " + model.api);
  const transcript = normalizeContext(context);
  if (options?.apiKey) return api.streamSimple(model, transcript, options);
  return lazyStream(model, async () => api.streamSimple(model, transcript, {
    ...options, apiKey: await resolvePiApiKey(model.provider),
  }), undefined, options?.signal);
}
export function completePi(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  return streamPi(model, context, options).result();
}
