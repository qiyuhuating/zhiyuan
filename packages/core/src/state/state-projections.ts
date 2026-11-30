import {epistemicAt} from "./epistemic-ledger.js";
import type {
  ChapterSummariesState,
  CurrentStateState,
  HooksState,
} from "../models/runtime-state.js";

export function renderHooksProjection(
  state: HooksState,
  language: "zh" | "en" = "zh",
  options?: { readonly currentChapter?: number },
): string {
  void options;
  const title = language === "en" ? "# Pending Hooks" : "# 伏笔池";
  const headers = language === "en"
    ? [
      "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    : [
      "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    ];

  const rows = [...state.hooks]
    .sort((left, right) => (
      left.startChapter - right.startChapter
      || left.lastAdvancedChapter - right.lastAdvancedChapter
      || left.hookId.localeCompare(right.hookId)
    ))
    .map((hook) => `| ${
        [
          hook.hookId,
          hook.startChapter,
          hook.type,
          hook.status,
          hook.lastAdvancedChapter,
          hook.expectedPayoff,
          [hook.notes,hook.dependsOn?.length ? (language==="en"?"Prerequisites: ":"前置伏笔：")+hook.dependsOn.join(", ") : "",hook.paysOffInArc ? (language==="en"?"Planned arc: ":"计划回收篇章：")+hook.paysOffInArc : ""].filter(Boolean).join(" | "),
        ].map(escapeTableCell).join(" | ")
      } |`);

  return [title, "", ...headers, ...rows, ""].join("\n");
}

export function renderChapterSummariesProjection(
  state: ChapterSummariesState,
  language: "zh" | "en" = "zh",
): string {
  const title = language === "en" ? "# Chapter Summaries" : "# 章节摘要";
  const headers = language === "en"
    ? [
      "| Chapter | Title | Characters | Key Events | State Changes | Hook Activity | Mood | Chapter Type |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    : [
      "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ];

  const rows = [...state.rows]
    .sort((left, right) => left.chapter - right.chapter)
    .map((summary) => `| ${
      [
        summary.chapter,
        summary.title,
        summary.characters,
        summary.events,
        summary.stateChanges,
        summary.hookActivity,
        summary.mood,
        summary.chapterType,
      ].map(escapeTableCell).join(" | ")
    } |`);

  return [title, "", ...headers, ...rows, ""].join("\n");
}

export function renderCurrentStateProjection(
  state: CurrentStateState,
  language: "zh" | "en" = "zh",
): string {
  const title = language === "en" ? "# Current State" : "# 当前状态";
  const chapterLabel = language === "en" ? "Current chapter" : "当前章节";
  const headers = language === "en"
    ? [
        "| Subject | Predicate | Object | Valid from | Source chapter |",
        "| --- | --- | --- | --- | --- |",
      ]
    : [
        "| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 来源章节 |",
        "| --- | --- | --- | --- | --- |",
      ];
  const identityNames=new Map((state.entities??[]).map(entity=>[entity.id,entity.name]));
  const facts = state.facts
    .filter((fact) => fact.validFromChapter<=state.chapter && (fact.validUntilChapter === null || fact.validUntilChapter >= state.chapter))
    .sort((left, right) => (
      left.subject.localeCompare(right.subject)
      || left.predicate.localeCompare(right.predicate)
      || left.object.localeCompare(right.object)
    ))
    .map((fact) => `| ${[
      fact.subjectId ? fact.subject+" ["+fact.subjectId+"]" : fact.subject,
      fact.predicate,
      fact.objectEntityId ? fact.object+" ["+fact.objectEntityId+"]" : fact.object,
      fact.validFromChapter,
      fact.sourceChapter,
    ].map(escapeTableCell).join(" | ")} |`);

  return [
    title,
    "",
    `> ${chapterLabel}: ${state.chapter}`,
    "",
    ...headers,
    ...facts,
    "",
    ...(state.epistemic?.length?[
      language==="en"?"## Documented knowledge and beliefs (not world facts)":"## 已记录认知（不等于客观事实）","",
      ...epistemicAt(state.epistemic,state.chapter).map(record=>{
        const holder=record.holder.kind==="reader"?(language==="en"?"Reader":"读者"):identityNames.get(record.holder.entityId)??record.holder.entityId;
        const stance=language==="en"?record.stance:({knows:"已知",believes:"相信",suspects:"怀疑",disbelieves:"不相信",unaware:"明确尚不知情"})[record.stance];
        return "- "+holder+" / "+stance+" / "+record.proposition+" ("+(language==="en"?"chapter ":"第")+record.sourceChapter+(language==="en"?"":"章")+")"+(record.acquisition?" ["+record.acquisition.mode+" / "+record.acquisition.eventId+(record.acquisition.fromEntityId?" / "+(identityNames.get(record.acquisition.fromEntityId)??record.acquisition.fromEntityId):"")+"]":"");
      }),"",
    ]:[]),
    ...(state.entities?.length ? [language==="en"?"## Registered identities":"## 已登记身份", "", ...state.entities.filter(entity=>entity.sourceChapter<=state.chapter).map(entity=>JSON.stringify({...entity,aliases:entity.aliases.filter(alias=>alias.sourceChapter<=state.chapter)})), ""] : []),
  ].join("\n");
}

function escapeTableCell(value: string | number): string {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>").trim();
}