import { type StudioTaskSnapshot } from "./task-store.js";
import { pick, type StudioLanguage } from "./studio-language.js";

// -- Pipeline stage definitions per agent type --
interface BilingualLabel {
  readonly zh: string;
  readonly en: string;
}

const TOOL_LABELS: Record<string, BilingualLabel> = {
  read: { zh: "读取文件", en: "Read file" },
  edit: { zh: "编辑文件", en: "Edit file" },
  grep: { zh: "搜索", en: "Search" },
  ls: { zh: "列目录", en: "List directory" },
  propose_action: { zh: "确认动作", en: "Confirm action" },
  short_fiction_run: { zh: "短篇生产", en: "Short fiction" },
  script_create: { zh: "剧本创作", en: "Script creation" },
  storyboard_create: { zh: "分镜创作", en: "Storyboard creation" },
  interactive_film_create: { zh: "互动影游", en: "Interactive film" },
  translation_create: { zh: "翻译项目", en: "Translation" },
  fanfic_create: { zh: "同人创作", en: "Fanfiction" },
  continuation_import: { zh: "导入续写", en: "Continuation import" },
  spinoff_create: { zh: "番外创作", en: "Side story" },
  imitation_create: { zh: "仿写创作", en: "Style imitation" },
  generate_cover: { zh: "生成封面", en: "Cover generation" },
  play_edit: { zh: "编辑互动世界", en: "Edit interactive world" },
  play_start: { zh: "启动互动世界", en: "Start interactive world" },
  play_revise: { zh: "重做互动回合", en: "Redo interactive turn" },
  generate: { zh: "生成当前作品", en: "Generate current work" },
  play_step: { zh: "推进互动世界", en: "Advance interactive world" },
  create_book: { zh: "创建长篇", en: "Create long-form Work" },
  revise_foundation: { zh: "重建设定", en: "Revise foundation" },
  write_chapters: { zh: "写作章节", en: "Write chapters" },
  review_chapter: { zh: "审查章节", en: "Review chapter" },
  revise_chapter: { zh: "修订章节", en: "Revise chapter" },
  export_book: { zh: "导出作品", en: "Export Work" },
  create_narrative_forecast: { zh: "剧情多线推演", en: "Narrative forecast" },
  get_narrative_forecast: { zh: "核验剧情推演", en: "Recheck forecast" },
  select_narrative_branch: { zh: "采用候选分支", en: "Select candidate branch" },
};

export function resolveToolLabel(tool: string, _agent?: string, lang: StudioLanguage = "zh"): string {
  const label = TOOL_LABELS[tool];
  return label ? pick(lang, label.zh, label.en) : tool;
}

function formatTaskElapsed(ms: number, lang: StudioLanguage): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return pick(lang, `${seconds} 秒`, `${seconds}s`);
  return pick(lang, `${minutes} 分 ${seconds} 秒`, `${minutes}m ${seconds}s`);
}

/**
 * 把正在后台运行的生产任务状态渲染成一段系统提示词附录，注入聊天 agent 的上下文。
 * 没有这段信息时，用户在任务运行期间问"在写吗"，agent 会答"没有任务在运行"。
 */
export function buildRunningTaskContextBlock(task: StudioTaskSnapshot, lang: StudioLanguage): string {
  const exec = task.execution;
  const elapsed = formatTaskElapsed(Date.now() - exec.startedAt, lang);
  const status = exec.status === "processing"
    ? pick(lang, "处理中", "processing")
    : pick(lang, "运行中", "running");
  const logsTail = (exec.logs ?? []).slice(-3);
  const logsBlock = logsTail.length > 0
    ? `\n${pick(lang, "- 最近日志：", "- Recent logs:")}\n${logsTail.map((line) => `  - ${line}`).join("\n")}`
    : "";
  return pick(
    lang,
    [
      "## 后台任务状态",
      "本会话有一个正在后台运行的生产任务：",
      `- 任务：${exec.label}（${exec.tool}）`,
      `- 状态：${status}`,
      `- 已运行：${elapsed}${logsBlock}`,
      "该任务在后台独立运行，本轮对话不会打断它。用户询问任务进展时，基于以上信息如实回答。不要再次发起同类生产任务，也不要声称没有任务在运行。生产类工具已临时不可用，任务结束后恢复。",
    ].join("\n"),
    [
      "## Background task status",
      "A production task is currently running in the background of this session:",
      `- Task: ${exec.label} (${exec.tool})`,
      `- Status: ${status}`,
      `- Elapsed: ${elapsed}${logsBlock}`,
      "The task runs independently in the background; this chat turn does not interrupt it. When the user asks about its progress, answer truthfully from the information above. Do not start another production task of the same kind, and do not claim that no task is running. Production tools are temporarily unavailable and will be restored when the task finishes.",
    ].join("\n"),
  );
}
