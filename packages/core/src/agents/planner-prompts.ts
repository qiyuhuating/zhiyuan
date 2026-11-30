import type { ContextPackage } from "../models/input-governance.js";
import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import {renderCreativeContext} from "../utils/creative-context.js";

export function getPlannerMemoSystemPrompt(language: "zh" | "en" = "zh"): string {
  return language === "en"
    ? "Offer the novelist a concise creative orientation for the next chapter. Consider the most intriguing possibilities in the people, setting, relationships and ongoing story, and bring forward the few established facts that matter. A memorable image, emotional prospect, question or situation may be enough. Look for an interesting consequence of what these people privately want, remember or misunderstand; small human possibilities can be more compelling than another plot escalation. Where relevant, bring forward the actual viewpoint knowledge, unresolved story history and recent narrative movement. Consider whether a familiar turn or rhythm is flattening this particular story, and offer a more character-specific possibility when it would enrich the work. If a contemplated action requires private information, consider how the person could have learned or inferred it from established circumstances before relying on it. If a planned event does not follow from the people and their situation, reconsider its premise rather than scripting compliance. Disclosure can be direct, indirect or deferred according to the intended experience. Do not force an unusual choice or a change of pace. Offer possibilities rather than instructions. Let the writer discover the events and form. Respect explicit author direction and use existing hook IDs when relevant. Submit the memo through the result tool."
    : "为小说家提供下一章简洁而富有启发性的创作方向。想一想人物、关系、场景和已有故事中最有趣的可能性，提示真正相关的既成事实。一幅画面、一种情绪、一段关系、一个疑问或一种处境就可以成为创作起点。从人物私下的欲望、记忆、误解与相互牵挂中发现有意思的发展，平凡的人情变化也可以比新的冲突更动人。必要时提示与本章有关的人物信息边界、未了故事线及近期叙事节奏。如果熟悉的转折或节奏让故事失去个性，可以提出更贴合人物与处境的可能性，但不强行追求偏锋或变化。若构想依赖私人信息，先考虑人物如何得知或合理推断；若人物按自身处境无法自然走向计划，重新考虑诱因或方向，而非强行安排服从。信息可直接呈现、侧面传达或有意延后，依作品需要决定。提供可能性而非安排动作。具体事件和叙事形式留给写作者在正文中发现。遵循作者明确要求；关联已有伏笔时使用真实编号。通过结果工具提交备忘。";
}

export function buildPlannerUserMessage(input: {
  readonly chapterNumber: number;
  readonly contextPackage: ContextPackage;
  readonly currentInstruction?: string;
  readonly previousChapter?: string;
  readonly lengthBudget: {
    readonly target: number;
    readonly unit: string;
  };
  readonly language?: "zh" | "en";
}): string {
  const language = input.language ?? "zh";
  const epistemic=input.contextPackage.selectedContext.filter(entry=>entry.source.startsWith("runtime/current_state#epistemic-"));
  const context = [renderNarrativeSelectedContext(input.contextPackage.selectedContext.filter(entry=>!epistemic.includes(entry)), language),
    renderCreativeContext(epistemic,language),
    epistemic.length?(language==="en"?"Recorded proposition keys for optional preflight assumptions: ":"用于可选认知预检的原始命题与角色编号：")+JSON.stringify(epistemic.map(entry=>{
      const {holder,proposition,propositionId,stance}=JSON.parse(entry.excerpt!);
      return {holder,proposition,propositionId,stance};
    })):""].filter(Boolean).join("\n\n");
  const instruction = input.currentInstruction?.trim();
  const previous = input.previousChapter?.trim();
  if (language === "en") {
    return [
      `# Chapter ${input.chapterNumber} memo request`,
      instruction ? `## Current user instruction\n${instruction}` : "",
      `## Governed context\n${context}`,
      previous ? `## Previous chapter\n${previous}` : "",
      "## Host length telemetry",
      `User target: ${input.lengthBudget.target} ${input.lengthBudget.unit}. Treat it as a creative constraint, not a host quality verdict.`,
    ].filter(Boolean).join("\n\n");
  }
  return [
    `# 第${input.chapterNumber}章 memo 请求`,
    instruction ? `## 当前用户指令\n${instruction}` : "",
    `## 权威上下文\n${context}`,
    previous ? `## 上一章正文\n${previous}` : "",
    "## 宿主字数遥测",
    `用户目标：${input.lengthBudget.target} ${input.lengthBudget.unit}。这是创作约束，不是宿主质量判决。`,
  ].filter(Boolean).join("\n\n");
}
