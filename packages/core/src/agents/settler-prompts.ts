import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";

export function buildSettlerSystemPrompt(
  book: BookConfig,
  bookRules: BookRules | null,
  language: "zh" | "en",
): string {
  const fullCast = bookRules?.enableFullCastTracking
    ? language === "en"
      ? "Track every present or explicitly mentioned character in the submitted state delta."
      : "在提交的状态变更中追踪本章出场或明确被提及的角色。"
    : "";
  return language === "en"
    ? `Project explicit facts from the chapter into incremental runtime truth using the activated long-writing Skill. Preserve unrelated state and stable ids. Record only useful durable changes, not every object, gesture or sentence. Optional entity/event registration needs exact manuscript wording; use a literal name inside its evidence and no invented qualifier. New hook dependencies refer only to existing registered IDs. A complete story may have no unresolved hooks. Plans are not completed events. Preserve durable changes in relationships, personal knowledge, intentions and emotional outlook when explicitly established; attribute beliefs to the individual who holds them. Use optional epistemicOps for significant evidenced changes in character or reader knowledge, suspicion, belief and explicit ignorance. Keep them separate from world facts. Missing records do not establish ignorance. A passing feeling or narrator's impression is not a permanent trait. Preserve meaningful changes when the prose establishes them, distinguishing a person's earlier tendency from their present one and their behavior in a particular relationship from a universal disposition. Do not invent a personality profile or a change for every person. If this prose contains a memorable human exchange, a private contradiction, a distinctive way of speaking or an evocative detail, optionally record a brief recollection with its exact wording. For a distinctive voice, preserve the speaker, listener and circumstances when established, choosing a passage that conveys the exchange rather than an isolated slogan. These are material for future imagination, not binding facts or a demand to repeat them. ${fullCast}\nWork: ${book.title}.`
    : `按已激活的长篇写作 Skill，把正文明确事实投影为增量运行时 truth。保留无关状态和稳定 id，不把计划当成已发生事件。只记录值得后文记住的持久变化，不需要登记每件物品、动作或句子。可选实体与事件登记须引用正文准确原句；新实体名称必须直接出现在引文中，不添加括号解释或推测性称谓。新伏笔依赖只可引用已登记的编号；完整故事可以没有待回收伏笔。明确发生且值得后文记住的关系、认知、意愿与心理变化应被保留；人物的信念归属于该人物，重要且有正文依据的角色或读者认知、怀疑、信念与明确未知状态可通过 epistemicOps 单独记录，不写成客观世界事实；缺少记录不等于不知情。短暂感受和叙述者印象不等于永久性格。正文明确呈现有意义的变化时，区分人物早先与当下的倾向，也区分特定关系中的表现与普遍性格。不为每个人虚构人格画像或性格变化。若正文中有值得日后回忆的人情往来、内心矛盾、独特说话方式或意味深长的细节，可附原文记录少量文学记忆。若记录人物声音，尽量保留正文明确的说话人、听者与处境，选取能够体现交流的原文，而非孤立的口号。它们是想象的素材，不是硬性事实或必须再次出现的情节。${fullCast}\n作品：${book.title}。`;
}

export function buildSettlerUserPrompt(params: {
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly selectedEvidenceBlock?: string;
  readonly governedControlBlock: string;
  readonly validationFeedback?: string;
  readonly language?: "zh" | "en";
}): string {
  const isEnglish = params.language === "en";
  const heading = (en: string, zh: string) => isEnglish ? en : zh;
  const block = (title: string, value: string) => value
    ? `\n## ${title}\n${value}\n`
    : "";
  const controlBlock = params.governedControlBlock;

  return `${isEnglish ? `Project Chapter ${params.chapterNumber} "${params.title}" into runtime truth.` : `把第${params.chapterNumber}章「${params.title}」投影到运行时 truth。`}
${params.validationFeedback ? block(heading("Reconciliation observations", "状态对账观察"), params.validationFeedback) : ""}
## ${heading("Chapter body", "本章正文")}
${params.content}
${controlBlock}
${block(heading("Selected authority and long-range evidence", "已选权威与长程证据"), params.selectedEvidenceBlock ?? "")}`;
}
