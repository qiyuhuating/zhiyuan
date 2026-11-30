import { describe, expect, it } from "vitest";
import { detectTerminalBackground, resolveTuiTheme, WARM_ACCENT } from "../tui/theme.js";
import { describeActivityState } from "../tui/activity-state.js";
import { getTuiCopy, resolveTuiLocale } from "../tui/i18n.js";
import { buildAutoInitMessages, buildInteractiveSetupCopy, resolveSetupProvider, resolveSetupService } from "../tui/setup.js";

describe("tui theme", () => {
  it("detects terminal backgrounds from COLORFGBG", () => {
    expect(detectTerminalBackground({ COLORFGBG: "15;0" })).toBe("dark");
    expect(detectTerminalBackground({ COLORFGBG: "0;15" })).toBe("light");
    expect(detectTerminalBackground({ COLORFGBG: "15;8" })).toBe("dark");
  });

  it("allows an explicit theme override", () => {
    expect(resolveTuiTheme({ INKOS_TUI_THEME: "light" }).reply).toBe("#1f1711");
    expect(resolveTuiTheme({ INKOS_TUI_THEME: "dark" }).reply).toBe("#f7efe3");
  });
});

describe('tui-activity-state', () => {
  describe("tui activity state", () => {
    it("uses a neutral agent thinking state", () => {
      const copy = getTuiCopy("en");
      expect(describeActivityState(copy)).toMatchObject({ label: "thinking", accent: WARM_ACCENT });
      expect(describeActivityState(copy).intervalMs).toBeGreaterThanOrEqual(180);
    });
  });
});

describe('tui-i18n', () => {
  describe("tui i18n", () => {
    it("defaults to Chinese and supports explicit English override", () => {
      expect(resolveTuiLocale({})).toBe("zh-CN");
      expect(resolveTuiLocale({ INKOS_TUI_LOCALE: "en" })).toBe("en");
      expect(resolveTuiLocale({ LANG: "en_US.UTF-8" })).toBe("en");
      expect(resolveTuiLocale({}, "en")).toBe("en");
    });
  });
});

describe('tui-setup-i18n', () => {
  describe("tui setup i18n", () => {
    it("builds Chinese setup copy by default", () => {
      const copy = buildInteractiveSetupCopy("zh-CN");
      expect(copy.title).toBe("模型配置");
      expect(copy.subtitle).toContain("配置模型服务");
      expect(copy.steps.provider).toBe("服务提供方");
      expect(copy.hints.provider).toContain("kkaiapi");
      expect(copy.hints.apiKey).not.toMatch(/kkaiapi/i);
      expect(copy.steps.scope).toBe("保存范围");
      expect(copy.scopeChoices.project).toBe("当前目录");
    });

    it("builds localized auto-init messages", () => {
      expect(buildAutoInitMessages("山海", "zh-CN").initializing).toContain("正在初始化项目：山海");
      expect(buildAutoInitMessages("harbor", "en").initialized).toContain("Project initialized");
    });

    it("uses Anthropic protocol for Kimi Code base URLs even when the user picked custom", () => {
      expect(resolveSetupProvider("custom", "https://api.kimi.com/coding")).toBe("anthropic");
      expect(resolveSetupProvider("openai", "https://api.kimi.com/coding/v1")).toBe("anthropic");
    });

    it("keeps kkaiapi as a service while using the OpenAI-compatible transport", () => {
      expect(resolveSetupProvider("kkaiapi", "https://api.kkaiapi.com/v1")).toBe("openai");
      expect(resolveSetupService("kkaiapi", "")).toBe("kkaiapi");
      expect(resolveSetupService("openai", "https://api.kkaiapi.com/v1")).toBe("kkaiapi");
    });
  });
});
