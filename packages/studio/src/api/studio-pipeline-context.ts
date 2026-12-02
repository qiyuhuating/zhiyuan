import { createLLMClient, createLogger, loadProjectConfig, type LogEntry, type LogSink, type PipelineConfig, type ProjectConfig } from "@actalk/inkos-core";
import { broadcast } from "./studio-event-bus.js";
import { loadRawConfig } from "./service-read.js";
import { normalizeStudioLanguage, type StudioLanguage } from "./studio-language.js";

export function createStudioPipelineContext(root:string){

  // Logger sink that broadcasts to SSE
  const sseSink: LogSink = {
    write(entry: LogEntry): void {
      broadcast("log", { level: entry.level, tag: entry.tag, message: entry.message });
    },
  };

  // Logger sink that prints to server terminal
  const consoleSink: LogSink = {
    write(entry: LogEntry): void {
      const prefix = `[${entry.tag}]`;
      if (entry.level === "warn") console.warn(prefix, entry.message);
      else if (entry.level === "error") console.error(prefix, entry.message);
      else console.log(prefix, entry.message);
    },
  };

  async function loadCurrentProjectConfig(
    options?: { readonly requireApiKey?: boolean },
  ): Promise<ProjectConfig> {
    const freshConfig = await loadProjectConfig(root, { ...options, consumer: "studio" });
    return freshConfig;
  }

  // Read the project language fresh from inkos.json on every call, so a language
  // switch takes effect on the next request instead of being frozen at startup.
  // A missing/corrupt inkos.json means "no project language configured" -> zh.
  async function currentProjectLanguage(): Promise<StudioLanguage> {
    const raw = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    return normalizeStudioLanguage(raw.language);
  }

  async function buildPipelineConfig(
    overrides?: Partial<Pick<PipelineConfig, "externalContext" | "client" | "model">> & {
      readonly currentConfig?: ProjectConfig;
      readonly sessionIdForSSE?: string;
      // 确认式生产任务的 execution id。给任务构建 pipeline 时传入，该 pipeline
      // 广播的 log / llm:progress / context:compression 事件都会带上 executionId，
      // 前端据此把事件精确附加到任务卡；同会话聊天轮构建的 pipeline 不传，
      // 事件维持只带 sessionId，走"最近一张运行中卡"的回退。
      readonly executionIdForSSE?: string;
      readonly bookIdForSettings?: string;
    },
  ): Promise<PipelineConfig> {
    const currentConfig = overrides?.currentConfig ?? await loadCurrentProjectConfig();
    const sseExecutionTag = overrides?.executionIdForSSE
      ? { executionId: overrides.executionIdForSSE }
      : {};
    const scopedSseSink: LogSink = overrides?.sessionIdForSSE
      ? {
          write(entry) {
            broadcast("log", {
              sessionId: overrides.sessionIdForSSE,
              ...sseExecutionTag,
              level: entry.level,
              tag: entry.tag,
              message: entry.message,
            });
          },
        }
      : sseSink;
    const logger = createLogger({ tag: "studio", sinks: [scopedSseSink, consoleSink] });
    return {
      client: overrides?.client ?? createLLMClient(currentConfig.llm),
      model: overrides?.model ?? currentConfig.llm.model,
      projectRoot: root,
      defaultLLMConfig: currentConfig.llm,
      modelOverrides: currentConfig.modelOverrides,
      notifyChannels: currentConfig.notify,
      logger,
      onContextCompression: (event) => {
        broadcast("context:compression", {
          ...(overrides?.sessionIdForSSE ? { sessionId: overrides.sessionIdForSSE } : {}),
          ...sseExecutionTag,
          ...event,
        });
      },
      onStreamProgress: (progress) => {
        broadcast("llm:progress", {
          ...(overrides?.sessionIdForSSE ? { sessionId: overrides.sessionIdForSSE } : {}),
          ...sseExecutionTag,
          status: progress.status,
          elapsedMs: progress.elapsedMs,
          totalChars: progress.totalChars,
          chineseChars: progress.chineseChars,
        });
      },
      externalContext: overrides?.externalContext,
    };
  }
  return {loadCurrentProjectConfig,currentProjectLanguage,buildPipelineConfig};
}
export type StudioPipelineContext=ReturnType<typeof createStudioPipelineContext>;
