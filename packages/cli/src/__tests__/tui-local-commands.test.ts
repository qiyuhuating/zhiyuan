import { describe, expect, it } from "vitest";
import { classifyLocalTuiCommand, parseDepthCommand, parseModelCommand } from "../tui/local-commands.js";
import { applySlashSuggestion, buildSlashCommands, getSlashSuggestions, getNextSlashSelection, SLASH_COMMANDS } from "../tui/slash-autocomplete.js";
import { resolveChatDepthProfile } from "../tui/chat-depth.js";

describe("TUI slash-command protocol", () => {
  it("keeps host commands explicit and leaves free text to Pi", () => {
    expect([
      classifyLocalTuiCommand("/help"),
      classifyLocalTuiCommand("/status"),
      classifyLocalTuiCommand("/clear"),
      classifyLocalTuiCommand("/config"),
      classifyLocalTuiCommand("/quit"),
    ]).toEqual(["help", "status", "clear", "config", "quit"]);
    expect(["help", "状态", "bye", "配置", "continue current book"]
      .map(classifyLocalTuiCommand)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("parses only explicit depth and model commands", () => {
    expect([
      parseDepthCommand("/depth deep"),
      parseDepthCommand("/深度 轻量"),
      parseDepthCommand("depth light"),
    ]).toEqual(["deep", "light", undefined]);
    expect(parseModelCommand("/model gemini-3.1-pro-preview"))
      .toEqual({ kind: "set", model: "gemini-3.1-pro-preview" });
    expect(parseModelCommand("我们讨论一下模型选择")).toBeUndefined();
  });
});

describe('tui-slash-autocomplete', () => {
  describe("tui slash autocomplete", () => {
    it("filters slash commands by prefix", () => {
      expect(getSlashSuggestions("/st", SLASH_COMMANDS)).toEqual(["/status"]);
      expect(getSlashSuggestions("/w", SLASH_COMMANDS)).toEqual(["/write"]);
      expect(getSlashSuggestions("/o", SLASH_COMMANDS)).toEqual([]);
      expect(getSlashSuggestions("/d", SLASH_COMMANDS)).toEqual(["/depth <light|normal|deep>"]);
      expect(getSlashSuggestions("/cr", SLASH_COMMANDS)).toEqual([]);
    });

    it("does not suggest anything for non-slash input", () => {
      expect(getSlashSuggestions("status", SLASH_COMMANDS)).toEqual([]);
      expect(getSlashSuggestions("", SLASH_COMMANDS)).toEqual([]);
    });

    it("cycles the active suggestion index", () => {
      expect(getNextSlashSelection(0, 3, "down")).toBe(1);
      expect(getNextSlashSelection(2, 3, "down")).toBe(0);
      expect(getNextSlashSelection(0, 3, "up")).toBe(2);
    });

    it("applies the selected suggestion to the composer input", () => {
      expect(applySlashSuggestion("/st", ["/status"], 0)).toBe("/status");
      expect(applySlashSuggestion("/d", ["/depth <light|normal|deep>"], 0)).toBe("/depth ");
    });

    it("builds locale-specific command lists with identical stems", () => {
      const zh = buildSlashCommands();
      const en = buildSlashCommands("en");

      expect(zh).toEqual(SLASH_COMMANDS);
      expect(zh[0]).toBe("/new 输入你的想法");
      expect(en[0]).toBe("/new describe your idea");
      expect(en).toHaveLength(zh.length);
      expect(en.map((c) => c.match(/^\/\S+/)?.[0])).toEqual(zh.map((c) => c.match(/^\/\S+/)?.[0]));
    });
  });
});

describe('tui-chat-depth', () => {
  describe("tui chat depth", () => {
    it("maps light/normal/deep to stable chat options", () => {
      expect(resolveChatDepthProfile("light")).toEqual({
        depth: "light",
        temperature: 0.3,
        maxTokens: 160,
        label: "light",
      });
      const normal = resolveChatDepthProfile("normal");
      expect(normal).toEqual({
        depth: "normal",
        temperature: 0.4,
        label: "normal",
      });
      // normal depth must NOT include maxTokens — let the model decide
      expect(normal.maxTokens).toBeUndefined();
      expect(resolveChatDepthProfile("deep")).toEqual({
        depth: "deep",
        temperature: 0.45,
        maxTokens: 420,
        label: "deep",
      });
    });
  });
});
