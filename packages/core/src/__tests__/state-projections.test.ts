import { describe, expect, it } from "vitest";
import { renderChapterSummariesProjection, renderCurrentStateProjection, renderHooksProjection } from "../state/state-projections.js";
import { projectionEdits, renderProjectionComparison } from "../state/projection-delta.js";
import { splitSourceLines } from "../utils/source-text.js";

describe("state projections", () => {
  it("renders pending hooks projection with deterministic English ordering", () => {
    const markdown = renderHooksProjection({
      hooks: [
        {
          hookId: "b-courier",
          startChapter: 12,
          type: "mystery",
          status: "open",
          lastAdvancedChapter: 13,
          expectedPayoff: "Identify the courier.",
          notes: "The seal is still broken.",
        },
        {
          hookId: "a-debt",
          startChapter: 4,
          type: "relationship",
          status: "progressing",
          lastAdvancedChapter: 11,
          expectedPayoff: "Reveal the debt.",
          notes: "Old oath token resurfaces.",
        },
      ],
    }, "en");

    expect(markdown).toBe([
      "# Pending Hooks",
      "",
      "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| a-debt | 4 | relationship | progressing | 11 | Reveal the debt. | Old oath token resurfaces. |",
      "| b-courier | 12 | mystery | open | 13 | Identify the courier. | The seal is still broken. |",
      "",
    ].join("\n"));
  });

  it("renders chapter summaries projection with deterministic Chinese ordering", () => {
    const markdown = renderChapterSummariesProjection({
      rows: [
        {
          chapter: 12,
          title: "河埠对账",
          characters: "林月",
          events: "林月核对货单与誓令碎片",
          stateChanges: "师债线索进一步收束",
          hookActivity: "mentor-debt 推进",
          mood: "紧绷",
          chapterType: "主线推进",
        },
        {
          chapter: 11,
          title: "雨巷旧账",
          characters: "林月",
          events: "林月查到旧账册断页",
          stateChanges: "师债线被重新钉牢",
          hookActivity: "mentor-debt 推进",
          mood: "压抑",
          chapterType: "主线推进",
        },
      ],
    }, "zh");

    expect(markdown).toBe([
      "# 章节摘要",
      "",
      "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| 11 | 雨巷旧账 | 林月 | 林月查到旧账册断页 | 师债线被重新钉牢 | mentor-debt 推进 | 压抑 | 主线推进 |",
      "| 12 | 河埠对账 | 林月 | 林月核对货单与誓令碎片 | 师债线索进一步收束 | mentor-debt 推进 | 紧绷 | 主线推进 |",
      "",
    ].join("\n"));
  });

  it("renders current state as generic typed facts without semantic slots", () => {
    const markdown = renderCurrentStateProjection({
      chapter: 12,
      facts: [
        {
          subject: "protagonist",
          predicate: "Current Goal",
          object: "Track the mentor debt through the river-port ledger.",
          validFromChapter: 12,
          validUntilChapter: null,
          sourceChapter: 12,
        },
        {
          subject: "protagonist",
          predicate: "Current Conflict",
          object: "Guild pressure keeps pulling against the debt trail.",
          validFromChapter: 12,
          validUntilChapter: null,
          sourceChapter: 12,
        },
        {
          subject: "current_state",
          predicate: "note_1",
          object: "Lin Yue still hides the broken oath token.",
          validFromChapter: 12,
          validUntilChapter: null,
          sourceChapter: 12,
        },
      ],
    }, "en");

    expect(markdown).toBe([
      "# Current State",
      "",
      "> Current chapter: 12",
      "",
      "| Subject | Predicate | Object | Valid from | Source chapter |",
      "| --- | --- | --- | --- | --- |",
      "| current_state | note_1 | Lin Yue still hides the broken oath token. | 12 | 12 |",
      "| protagonist | Current Conflict | Guild pressure keeps pulling against the debt trail. | 12 | 12 |",
      "| protagonist | Current Goal | Track the mentor debt through the river-port ledger. | 12 | 12 |",
      "",
    ].join("\n"));
  });
});

describe('projection-delta',()=>{
function restore(previous:string,proposed:string) {
  const lines=splitSourceLines(previous);
  let cursor=0;
  const output:string[]=[];
  for(const edit of projectionEdits(previous,proposed)){
    const start=edit.startLine-1;
    const removed=splitSourceLines(edit.remove);
    expect(start).toBeGreaterThanOrEqual(cursor);
    expect(lines.slice(start,start+removed.length).join("")).toBe(edit.remove);
    output.push(lines.slice(cursor,start).join(""),edit.insert);
    cursor=start+removed.length;
  }
  output.push(lines.slice(cursor).join(""));
  return output.join("");
}
it("round-trips exact physical lines, repeated rows, insertions, deletions and reordering",()=>{
  for(const [a,b] of [["","林月"],["a\r\nb\n","a\r\nx\nb"],["a\na\nb\n","b\na\na\n"],["a\n",""],["a\nb\na","a\nx\na"],["a\nb\n","a\nb\n"]]) expect(restore(a!,b!)).toBe(b);
});
it("reduces the input for sparse fact updates without deleting unchanged authority",()=>{
  const previous=Array.from({length:800},(_,i)=>`| 人物${i} | 位置 | 山谷中的旧书房 | 1 | 1 |\n`).join("");
  const proposed=previous.replace("| 人物100 | 位置 | 山谷中的旧书房 | 1 | 1 |","| 人物100 | 位置 | 山顶 | 2 | 2 |");
  expect(restore(previous,proposed)).toBe(proposed);
  const result=renderProjectionComparison("State Card",previous,proposed);
  expect(result.mode).toBe("delta");
  expect(result.text).toContain(previous);
  expect(result.selectedTokens).toBeLessThan(result.fullTokens*0.55);
  expect(renderProjectionComparison("State Card","a","b").mode).toBe("full");
});
it("includes stable entity IDs and source evidence in the validation projection",()=>{
  const projection=renderCurrentStateProjection({chapter:2,entities:[{id:"lin",name:"林月",kind:"character",sourceChapter:1,evidence:"林月来了",aliases:[{name:"小月",sourceChapter:2,evidence:"小名小月"}]}],facts:[{subject:"林月",subjectId:"lin",predicate:"位置",object:"家",validFromChapter:1,validUntilChapter:null,sourceChapter:1}]},"zh");
  expect(projection).toContain("林月 [lin]");
  expect(projection).toContain("小名小月");
});
});
