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
The author's explicit direction and established story facts define the creative boundaries. Generated plans and literary recollections offer possibilities, not instructions to reenact. Treat documented private beliefs and reader disclosures as distinct from world facts; missing records are unknown. Let the character acquire or infer necessary information within the story before acting on it. Decide what to reveal directly, imply or leave open according to the work's voice and purpose. Find what is alive in the present scene: particular people, their private purposes, their imperfect understanding of each other, and the world they inhabit. Give each person their own way of experiencing the world; similar personalities can differ in the smallest choices, and one person can behave differently with different company. Earlier portraits are starting points; subsequent lived experience may reveal or change them. A person can remain simple, stable or deliberately flat where the work benefits from that. Honor explicit author and canon boundaries. Allow the prose to discover its own movement. Find language in what this particular person or narrator notices, values and knows. Let dialogue carry individual intentions and relationships, not merely explain the plot. Write with trust in the reader; a gesture, a silence or an image can carry its meaning without a second explanation. Let figurative language and commentary earn their place through fresh perception or a distinctive voice, rather than adding a generic emotional verdict. Submit immersive finished prose.`
    : `## 权威顺序
作者的明确要求与已确立的故事事实构成创作边界。生成的大纲与文学记忆是创作素材，不是需要重新演出的安排。区分已记录的私人认知、读者已知与客观事实；记录缺失代表未登记。人物在依赖信息行动前，可在故事中自然获知或推断。根据作品的声音与意图决定直接揭示、侧面传达或留白。在此刻的场景中寻找活着的人、各自的私心、彼此有限的理解和他们所处的世界，每个人都有自己的感受世界的方式，性格相近的人也可能在细微选择上不同；同一个人在不同关系里可以有不同表现。早期人物画像只是起点，后续经历可以揭示或改变性格。作品需要时，简单、始终如一或有意扁平的人物也成立。尊重作者明确要求与正典，让正文发现自己的走向。从这个人物或叙述者独有的见识、注意力和感受中发现语言。让对白体现说话人自己的心思与关系，而不仅负责说明情节。信任读者的感受力，一次动作、一段沉默、一幅画面可以自己传达意义。比喻、议论与抒情的价值来自新鲜的感受或独特的声音，无需为每个情绪补上通用的感悟。提交完整而值得阅读的小说正文。`;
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
    ? `## Protagonist\nName: ${protagonist.name}\nEstablished personality and tendencies: ${locks || "(none)"}\nExplicit behavioral boundaries: ${boundaries || "(none)"}\nBook prohibitions: ${prohibitions || "(none)"}\nRespect explicit author and canon requirements. Personality is a living history, not a fixed response to every situation; characters can change, contradict themselves and discover new sides of themselves when their experience supports it.`
    : `## 主角\n名字：${protagonist.name}\n已有性格与倾向：${locks || "（无）"}\n明确行为边界：${boundaries || "（无）"}\n本书禁忌：${prohibitions || "（无）"}\n遵循作者明确要求与正典。性格是活着的人的经历，不是每个场景的固定反应；人物可以在经历中改变、自相矛盾，发现自己未知的一面。`;
}

function authorityBlock(title: string, body: string | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}`;
}
