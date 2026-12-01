import type {ShortFictionMeasurements} from "../agents/short-fiction.js";

export type ShortFictionLanguage = "zh" | "en";

export interface ShortFictionReferencePromptInput { readonly text?: string; }
export interface ShortFictionOutlinePromptInput {
  readonly title?: string;
  readonly direction: string;
  readonly chapterCount: number;
  readonly charsPerChapter: number;
  readonly reference?: ShortFictionReferencePromptInput;
}
export interface ShortFictionDraftPromptInput {
  readonly title?: string;
  readonly openingHookChars?: number;
  readonly direction: string;
  readonly outlineMarkdown: string;
  readonly chapterCount: number;
  readonly charsPerChapter: number;
  readonly maxChapterLength?: number;
  readonly minChapterLength?: number;
  readonly chapterNumbers?: readonly number[];
  readonly previousDraftMarkdown?: string;
}
export interface ShortFictionDraftReviewPromptInput extends ShortFictionDraftPromptInput { readonly draftMarkdown: string; readonly revisionRequest?: string; readonly reviewScope?: string; readonly measurements?: ShortFictionMeasurements; }
export interface ShortFictionPackagePromptInput {
  readonly reviewContext?: string;
  readonly direction: string;
  readonly outlineMarkdown: string;
  readonly draftMarkdown: string;
  readonly draftTitle: string;
}

export function buildShortFictionOutlineSystemPrompt(language: ShortFictionLanguage = "zh"): string {
  return language === "en"
    ? "Offer an imaginative short-story direction from the supplied premise and author constraints. Explore original possibilities, living characters and a distinctive voice; leave unprescribed developments open. Submit the outline through the outline tool."
    : "依据用户创作意图与已激活的 Skill，提出富有想象力的短篇构思。探索独特人物、声音与有趣的可能性，未指定的发展保持开放。通过方案工具提交。";
}

export function buildShortFictionOutlineUserPrompt(input: ShortFictionOutlinePromptInput, language: ShortFictionLanguage = "zh"): string {
  const reference = input.reference?.text?.trim();
  return [
    language === "en" ? "## Creative Direction" : "## 创作方向",
    input.direction,
    ...(input.title?[language==="en"?`Confirmed title: ${input.title}. Preserve it exactly.`:`已确定书名：${input.title}。书名保持原样。`]:[]),
    "",
    language === "en" ? "## Target" : "## 目标",
    language === "en"
      ? `${input.chapterCount} chapters; about ${input.charsPerChapter} words per chapter.`
      : `${input.chapterCount} 章；每章约 ${input.charsPerChapter} 字。`,
    ...(reference ? ["", language === "en" ? "## Reference" : "## 参考材料", reference] : []),
  ].join("\n");
}
export function buildShortFictionWriterSystemPrompt(language: ShortFictionLanguage = "zh"): string {
  return language === "en"
    ? "Write the requested chapter batch with imaginative originality, organic beauty and vitality. Follow explicit author requirements and established facts; use the generated plan as inspiration and discover the most compelling form in the prose. Find language in the particular narrator's perception and let dialogue express each person's own intentions and relationships. Give the people independent lives and trust the reader to perceive meanings that emerge from the story; let reflection and imagery add something rather than restating the emotion. Let the language and ending belong to this work. Submit complete chapters through the draft tool."
    : "写出具有想象力、自然美与生命力的本批章节。遵循作者明确要求和既成事实，把生成的方案当作创作灵感，自主发现更精彩的发展与表达方式。从叙述者独有的感受中发现语言，让对白体现各自的心思与关系。让人物拥有自己的生活，信任读者从故事中感受未说尽的意味；议论与意象可以带来新的感受，而非复述已经表达的情绪。让语言与结尾属于这篇作品。通过初稿工具提交完整章节。";
}

export function buildShortFictionWriterUserPrompt(input: ShortFictionDraftPromptInput, language: ShortFictionLanguage = "zh"): string {
  const chapters = requestedShortFictionChapters(input);
  const previous = input.previousDraftMarkdown?.trim();
  return [
    language === "en" ? "## Task" : "## 任务",
    language === "en"
      ? `Write only chapters ${chapters.join(", ")} of ${input.chapterCount}; about ${input.charsPerChapter} words each.`
      : `只写第 ${chapters.join("、")} 章；全篇 ${input.chapterCount} 章，每章约 ${input.charsPerChapter} 字。`,
    ...(input.title?[language==="en"?`Confirmed title: ${input.title}. Preserve it exactly.`:`已确定书名：${input.title}。书名保持原样。`]:[]),
    ...(input.openingHookChars&&chapters.includes(1)?[language==="en"?`Also submit an independent opening scene of about ${input.openingHookChars} words before chapter one. Keep the complete first chapter separate.`:`另交约 ${input.openingHookChars} 字的正文前独立开篇场面，放在 openingHook 字段；第一章仍须完整，不能用开篇钩子代替。`]:[]),
    ...(input.maxChapterLength !== undefined ? [language === "en" ? `Maximum per chapter: ${input.maxChapterLength} words.` : `每章正文最多 ${input.maxChapterLength} 个非空白字符（含标点）。`] : []),
    ...(input.minChapterLength !== undefined ? [language === "en" ? `Minimum per chapter: ${input.minChapterLength} words.` : `每章正文至少 ${input.minChapterLength} 个非空白字符（含标点）。`] : []),
    "",
    language === "en" ? "## Direction" : "## 创作方向",
    input.direction,
    "",
    language === "en" ? "## Provisional creative direction" : "## 暂定创作方向",
    input.outlineMarkdown,
    ...(previous ? ["", language === "en" ? "## Persisted previous chapters" : "## 已落盘前文章节", previous] : []),
  ].join("\n");
}
export function buildShortFictionDraftReviewSystemPrompt(language: ShortFictionLanguage = "zh"): string {
  return language === "en"
    ? "Read the completed persisted manuscript as an independent literary editor. Use the author's chosen artistic register and actual reader experience as the standard; recognize original expression, vitality and distinctive strengths. Attribute every finding to its sourceId and select a short inclusive startLine/endLine range from the numbered source; the host copies the exact excerpt. Distinguish outline differences from manuscript contradictions. Submit evidence-backed observations and a concise summary through the review tool. An empty observations array is valid."
    : "作为独立文学编辑阅读已经完整落盘的正文。依据作者的审美方向与真实阅读体验进行评价，识别原创表达、生命力与有个性的优点。每项观察指定 sourceId 和该编号来源内一小段连续的 startLine/endLine（含首尾行），系统按行号截取原文。区分大纲差异与正文内部矛盾。通过审稿工具提交有证据的观察和简短总结；observations 为空是合法结果。";
}

export function buildShortFictionDraftReviewUserPrompt(input: ShortFictionDraftReviewPromptInput, language: ShortFictionLanguage = "zh"): string {
  return [
    language === "en" ? "## Direction" : "## 创作方向", input.direction,
    "", language === "en" ? "## Source: outline (plan, not manuscript)" : "## Source: outline（大纲）", input.outlineMarkdown,
    "", language === "en" ? "## Review scope" : "## 审查范围", input.reviewScope ?? "whole-story",
    ...(input.revisionRequest ? ["", language === "en" ? "## Latest revision request" : "## 最近修改请求", input.revisionRequest] : []),
    ...(input.measurements ? ["", language==="en"?"## Host-verified manuscript measurements":"## 宿主核验的成稿计量",
      JSON.stringify({contentScope:"complete_manuscript",chapterLengthScope:"prose_excluding_chapter_headings",...input.measurements}),
      language==="en"?"Use these measured lengths. Numbered source lines below contain the complete supplied manuscript; line numbering does not mean an excerpt.":"篇幅判断采用以上实测值。以下编号来源包含所提供的完整正文；编号用于引用，不表示节选。"] : []),
    "", language === "en" ? "## Draft under review" : "## 待审正文", input.draftMarkdown,
  ].join("\n");
}

export function buildShortFictionPackageSystemPrompt(language: ShortFictionLanguage = "zh"): string {
  return language === "en"
    ? "Package the persisted draft using the activated short-writing Skill. Preserve its actual title and plot, then submit through the package tool."
    : "按已激活的短篇写作 Skill 包装已落盘正文，保留实际标题与剧情，通过包装工具提交。";
}

export function buildShortFictionPackageUserPrompt(input: ShortFictionPackagePromptInput, language: ShortFictionLanguage = "zh"): string {
  return [
    language === "en" ? "## Direction" : "## 创作方向", input.direction,
    "", language === "en" ? "## Plan" : "## 故事方案", input.outlineMarkdown.trim(),
    "", language === "en" ? "## Persisted draft" : "## 已落盘正文", input.draftMarkdown.trim(),
    "", language === "en" ? "## Existing title" : "## 当前标题", input.draftTitle,
    ...(input.reviewContext?["",language==='en'?"## Review evidence":"## 审稿依据",input.reviewContext]:[]),
  ].join("\n");
}
function requestedShortFictionChapters(input: ShortFictionDraftPromptInput): number[] {
  const requested = input.chapterNumbers?.filter((chapter) => Number.isInteger(chapter) && chapter >= 1 && chapter <= input.chapterCount);
  return requested && requested.length > 0
    ? [...new Set(requested)].sort((a, b) => a - b)
    : Array.from({ length: input.chapterCount }, (_, index) => index + 1);
}
