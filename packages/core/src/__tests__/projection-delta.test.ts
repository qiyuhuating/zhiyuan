import { expect,it } from "vitest";
import { projectionEdits,renderProjectionComparison } from "../state/projection-delta.js";
import { splitSourceLines } from "../utils/source-text.js";
import { renderCurrentStateProjection } from "../state/state-projections.js";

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
