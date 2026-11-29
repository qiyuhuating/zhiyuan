import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import type { LengthSpec } from "../models/length-governance.js";
import { buildLengthSpec } from "../utils/length-metrics.js";

/** Writer protocol. Narrative craft comes from the active long-writing Skill. */
export function buildWriterSystemPrompt(
  book: BookConfig,
  bookRules: BookRules | null,
  bookRulesBody: string,
  styleGuide: string,
  languageOverride?: "zh" | "en",
  lengthSpec?: LengthSpec,
): string {
  const language = languageOverride ?? book.language;
  const resolvedLength = lengthSpec ?? buildLengthSpec(book.chapterWordCount, language);
  const sections = language === "en"
    ? [
        `Write one chapter for the active ${book.genre} Work on ${book.platform} using the activated professional Skills.`,
        governedContract("en"),
        "Write an absorbing, original chapter with the sensibility of a novelist. Bring the people and their world to life through a distinctive voice, precise observation, natural conversation, convincing emotion and imaginative developments. Follow the creative possibilities you discover in the prose. Choose the chapter's shape, pace and language for this particular story. Seek imagination, organic beauty and vitality in the author's chosen register, whether luminous, dark, joyous, unsettling, tragic or ambiguous.",
        lengthContract(resolvedLength, "en"),
        narrativePersonContract(bookRules, "en"),
        protagonistContract(bookRules, "en"),
        authorityBlock("Book rules", bookRulesBody),
        authorityBlock("Authorial style and preferences", styleGuide),
      ]
    : [
        `按已激活的专业 Skill 为当前${book.genre}作品写一章。平台：${book.platform}。`,
        governedContract("zh"),
        "以小说家的感受力写出值得阅读的一章。让读者看见真实而独特的人，感受到有生活气息的世界，愿意知道这些人接下来会怎样。追求自然有个性的对白、细腻可信的心理、准确而富有表现力的语言，以及从人物与处境中生长出的有趣情节。选择最适合这一章的叙述声音、节奏与结构，顺着写作中发现的更精彩的可能性自由展开。追求想象力、创造力、自然的美与生命力；光明、阴暗、温柔、狂放、荒诞、悲剧与复杂的人性都有值得探索的艺术价值，选择属于这部作品的情感与审美方向。",
        lengthContract(resolvedLength, "zh"),
        narrativePersonContract(bookRules, "zh"),
        protagonistContract(bookRules, "zh"),
        authorityBlock("本书规则", bookRulesBody),
        authorityBlock("文风与创作偏好", styleGuide),
      ];
  return sections.filter(Boolean).join("\n\n");
}

function governedContract(language: "zh" | "en"): string {
  return language === "en"
    ? `## Authority
The author's explicit direction and established story facts define the creative boundaries. Treat generated outlines, stylistic suggestions and memos as inspiration; freely discover a more compelling route within those boundaries. Submit immersive finished prose.`
    : `## 权威顺序
作者的明确要求与已确立的故事事实构成创作边界。生成的卷纲、文风建议与章节备忘是灵感和方向；在边界内可以自主发现更精彩的发展。提交能够让读者沉浸其中的完整小说正文。`;
}

function lengthContract(spec: LengthSpec, language: "zh" | "en"): string {
  return language === "en"
    ? `## Length\nUser target: ${spec.target} words. Give the most worthwhile moments their natural space.`
    : `## 字数\n用户目标：${spec.target} 字。把篇幅留给最值得展开的内容。`;
}

function narrativePersonContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const person = bookRules?.narrativePerson;
  if (!person) return "";
  if (language === "en") return `## Narrative person\n${person}; this durable constraint overrides model defaults.`;
  return `## 叙事人称\n${person}；该持久约束优先于模型默认。`;
}

function protagonistContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const protagonist = bookRules?.protagonist;
  if (!protagonist) return "";
  const separator = language === "en" ? ", " : "、";
  const locks = protagonist.personalityLock.join(separator);
  const boundaries = protagonist.behavioralConstraints.join(language === "en" ? "; " : "；");
  const prohibitions = bookRules.prohibitions.join(language === "en" ? "; " : "；");
  return language === "en"
    ? `## Protagonist authority\nName: ${protagonist.name}\nPersonality: ${locks || "(none)"}\nBehavioral constraints: ${boundaries || "(none)"}\nBook prohibitions: ${prohibitions || "(none)"}`
    : `## 主角权威\n名字：${protagonist.name}\n性格锁：${locks || "（无）"}\n行为约束：${boundaries || "（无）"}\n本书禁忌：${prohibitions || "（无）"}`;
}

function authorityBlock(title: string, body: string | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}`;
}
