import {describe,it,expect} from "vitest";
import {literalManuscriptQuote} from "../utils/manuscript-quote.js";
import {groundedLiteraryMemory} from "../utils/literary-memory.js";

describe("literal manuscript quotations",()=>{
  const body="她说：‘我不去了。’\n\n门外下着雨。";
  it("keeps literal speech punctuation and unwraps only presentation quotation marks",()=>{
    expect(literalManuscriptQuote(body,"‘我不去了。’")).toBe("‘我不去了。’");
    expect(literalManuscriptQuote(body,"“门外下着雨。”")).toBe("门外下着雨。");
    expect(literalManuscriptQuote(body,"“‘我不去了。’”")).toBe("‘我不去了。’");
    expect(literalManuscriptQuote(body,"“门外正在下雨。”")).toBeUndefined();
    expect(literalManuscriptQuote(body,"“门外下着雨！”")).toBeUndefined();
    expect(literalManuscriptQuote(body,"“”")).toBeUndefined();
  });
  it("stores only literal excerpts and deduplicates wrapped and unwrapped memories",()=>{
    expect(groundedLiteraryMemory([
      {note:"Weather",quote:"“门外下着雨。”"},
      {note:"Duplicate",quote:"门外下着雨。"},
      {note:"False",quote:"窗外下着雨。"},
    ],body)).toEqual([{note:"Weather",quote:"门外下着雨。"}]);
  });
});
