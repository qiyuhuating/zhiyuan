import { describe, expect, it } from "vitest";
import { renderComposerDisplay } from "../tui/composer-display.js";
import { resolveComposerCaretState } from "../tui/composer-caret.js";
import { inputPromptPrefix } from "../tui/effects.js";
import { stripAnsi } from "../tui/ansi.js";
import { buildInputHistory, moveHistoryCursor, type InputHistoryState } from "../tui/input-history.js";

describe("tui composer display", () => {
  it("renders placeholder when empty", () => {
    expect(renderComposerDisplay("", "Ask InkOS", false)).toEqual({
      textBeforeCursor: "Ask InkOS",
      textAfterCursor: "",
      cursor: "",
      isPlaceholder: true,
    });
  });

  it("keeps the initial caret before the placeholder text", () => {
    expect(renderComposerDisplay("", "Ask InkOS", true)).toEqual({
      textBeforeCursor: "",
      textAfterCursor: "Ask InkOS",
      cursor: "│",
      isPlaceholder: true,
    });
  });

  it("renders plain input text with a blinking bar cursor when active", () => {
    expect(renderComposerDisplay("continue", "Ask InkOS", true)).toEqual({
      textBeforeCursor: "continue",
      textAfterCursor: "",
      cursor: "│",
      isPlaceholder: false,
    });
  });

  it("hides the cursor between blink frames", () => {
    expect(renderComposerDisplay("continue", "Ask InkOS", false)).toEqual({
      textBeforeCursor: "continue",
      textAfterCursor: "",
      cursor: "",
      isPlaceholder: false,
    });
  });
});

describe('tui-composer-caret', () => {
  describe("tui composer caret", () => {
    it("keeps the empty composer caret visible without animation", () => {
      expect(resolveComposerCaretState({
        inputValue: "",
        isSubmitting: false,
        blinkTick: 0,
      })).toEqual({
        visible: true,
        shouldAnimate: false,
      });
    });

    it("keeps the typed composer caret visible without animation", () => {
      expect(resolveComposerCaretState({
        inputValue: "continue",
        isSubmitting: false,
        blinkTick: 0,
      })).toEqual({
        visible: true,
        shouldAnimate: false,
      });

      expect(resolveComposerCaretState({
        inputValue: "continue",
        isSubmitting: false,
        blinkTick: 1,
      })).toEqual({
        visible: true,
        shouldAnimate: false,
      });
    });

    it("hides the caret while submitting", () => {
      expect(resolveComposerCaretState({
        inputValue: "continue",
        isSubmitting: true,
        blinkTick: 0,
      })).toEqual({
        visible: false,
        shouldAnimate: false,
      });
    });
  });
});

describe('tui-input-chrome', () => {
  describe("tui input chrome", () => {
    it("produces a prompt prefix with the › indicator", () => {
      const prefix = stripAnsi(inputPromptPrefix());
      expect(prefix).toContain("›");
    });
  });
});

describe('tui-input-history', () => {
  describe("tui input history", () => {
    it("builds unique history from user messages only", () => {
      const history = buildInputHistory([
        { role: "user", content: "first", timestamp: 1 },
        { role: "assistant", content: "reply", timestamp: 2 },
        { role: "user", content: "second", timestamp: 3 },
        { role: "user", content: "second", timestamp: 4 },
        { role: "user", content: "third", timestamp: 5 },
      ]);

      expect(history).toEqual(["first", "second", "third"]);
    });

    it("moves up through history and restores draft when moving back down", () => {
      const entries = ["first", "second", "third"];
      const initial: InputHistoryState = { cursor: null, draft: "" };

      const firstUp = moveHistoryCursor(entries, initial, "drafting", "up");
      expect(firstUp.value).toBe("third");
      expect(firstUp.state).toEqual({ cursor: 2, draft: "drafting" });

      const secondUp = moveHistoryCursor(entries, firstUp.state, firstUp.value, "up");
      expect(secondUp.value).toBe("second");
      expect(secondUp.state.cursor).toBe(1);

      const down = moveHistoryCursor(entries, secondUp.state, secondUp.value, "down");
      expect(down.value).toBe("third");

      const finalDown = moveHistoryCursor(entries, down.state, down.value, "down");
      expect(finalDown.value).toBe("drafting");
      expect(finalDown.state.cursor).toBeNull();
    });
  });
});
