import { isTextChatModelId, loadRawConfig, mergeServiceModelIds, normalizeServiceConfig, serviceConfigKey, type ServiceConfigEntry } from "./service-read.js";
import { normalizeCoverBaseUrl, resolveCoverProviderPreset, resolveServicePreset, resolveServiceProviderFamily } from "@actalk/inkos-core";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export function isCustomServiceId(serviceId: string): boolean {
  return serviceId === "custom" || serviceId.startsWith("custom:");
}

export function mergeServiceConfig(existing: ServiceConfigEntry[], updates: ServiceConfigEntry[]): ServiceConfigEntry[] {
  const merged = new Map(existing.map((entry) => [serviceConfigKey(entry), entry]));
  for (const update of updates) {
    const key = serviceConfigKey(update);
    const previous = merged.get(key);
    merged.set(key, {
      ...previous,
      ...update,
      ...(update.models === undefined && previous?.models ? { models: previous.models } : {}),
    });
  }
  return [...merged.values()];
}

export function appendModelToServiceCatalog(
  llm: Record<string, unknown>,
  serviceId: string | undefined,
  modelId: string,
): void {
  const trimmedService = serviceId?.trim() ?? "";
  const trimmedModel = modelId.trim();
  if (!trimmedService || !trimmedModel || !isTextChatModelId(trimmedModel)) return;

  const existing = normalizeServiceConfig(llm.services);
  const previous = existing.find((entry) => serviceConfigKey(entry) === trimmedService);
  const nextEntry: ServiceConfigEntry = previous
    ? { ...previous, models: mergeServiceModelIds(previous.models, [trimmedModel]) }
    : isCustomServiceId(trimmedService)
      ? {
          service: "custom",
          name: decodeURIComponent(trimmedService.slice("custom:".length)),
          models: [trimmedModel],
        }
      : { service: trimmedService, models: [trimmedModel] };

  llm.services = mergeServiceConfig(existing, [nextEntry]);
}

export function normalizeCoverConfig(raw: unknown): { service: string; model: string; baseUrl?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const service = typeof record.service === "string" ? record.service : "";
  const preset = resolveCoverProviderPreset(service);
  if (!preset) return undefined;
  const requestedModel = typeof record.model === "string" ? record.model.trim() : "";
  const model = requestedModel && preset.models.includes(requestedModel)
    ? requestedModel
    : preset.defaultModel;
  const baseUrl = normalizeCoverBaseUrl(record.baseUrl);
  return {
    service: preset.service,
    model,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

export function syncTopLevelLlmMirror(llm: Record<string, unknown>): void {
  const selectedService = typeof llm.service === "string" ? llm.service : undefined;
  if (!selectedService) return;

  const services = normalizeServiceConfig(llm.services);
  const selectedEntry = services.find((entry) => serviceConfigKey(entry) === selectedService)
    ?? (!isCustomServiceId(selectedService) ? { service: selectedService } : undefined);
  if (!selectedEntry) return;

  const preset = resolveServicePreset(selectedEntry.service);
  llm.provider = resolveServiceProviderFamily(selectedEntry.service) ?? "openai";
  llm.baseUrl = selectedEntry.baseUrl ?? preset?.baseUrl ?? "";

  const defaultModel = typeof llm.defaultModel === "string" ? llm.defaultModel.trim() : "";
  if (defaultModel) llm.model = defaultModel;
  if (selectedEntry.temperature !== undefined) llm.temperature = selectedEntry.temperature;
  if (selectedEntry.apiFormat !== undefined) llm.apiFormat = selectedEntry.apiFormat;
  if (selectedEntry.stream !== undefined) llm.stream = selectedEntry.stream;
}

export async function saveRawConfig(root: string, config: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, "inkos.json"), JSON.stringify(config, null, 2), "utf-8");
}

export async function resolveConfiguredServiceBaseUrl(root: string, serviceId: string, inlineBaseUrl?: string): Promise<string | undefined> {
  if (inlineBaseUrl?.trim()) return inlineBaseUrl.trim();

  if (!isCustomServiceId(serviceId)) {
    return resolveServicePreset(serviceId)?.baseUrl;
  }

  try {
    const config = await loadRawConfig(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    const matched = services.find((entry) => serviceConfigKey(entry) === serviceId);
    return matched?.baseUrl;
  } catch {
    return undefined;
  }
}

export async function resolveConfiguredServiceEntry(root: string, serviceId: string): Promise<ServiceConfigEntry | undefined> {
  try {
    const config = await loadRawConfig(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    return services.find((entry) => serviceConfigKey(entry) === serviceId);
  } catch {
    return undefined;
  }
}
