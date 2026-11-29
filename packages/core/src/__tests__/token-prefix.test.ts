import { describe, expect, it } from "vitest";
import { estimateTextTokens } from "../llm/provider.js";
import { prefixByEstimatedTokens } from "../llm/semantic-input.js";

describe("estimated-token prefix", () => {
  it("matches the old longest-prefix algorithm without splitting surrogate pairs", () => {
    for (const text of ["", "abc", "冷库账页签收单", "中文 a😀𠀀 é", "\ud800x\udc00"]) {
      const points = Array.from(text);
      for (let budget = 0; budget <= 12; budget++) {
        let expected = "";
        for (let i = 1; i <= points.length; i++) {
          const candidate = points.slice(0, i).join("");
          if (estimateTextTokens(candidate) > budget) break;
          expected = candidate;
        }
        expect(prefixByEstimatedTokens(text, budget)).toBe(expected);
      }
    }
  });
});
