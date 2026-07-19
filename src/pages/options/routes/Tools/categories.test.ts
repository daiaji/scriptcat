import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { initTestLanguage } from "@Tests/initTestLanguage";
import i18n from "@App/locales/locales";

beforeAll(() => initTestLanguage("zh-CN"));

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe("Tools 分类项 · MCP 桥接卡片可见性", () => {
  it("EnableMCP=true 时包含 mcp-bridge 分类（含 Firefox 实验路径）", async () => {
    vi.doMock("@App/app/const", () => ({ EnableMCP: true }));
    const { getToolsCategories } = await import("./categories.ts");
    const categories = getToolsCategories(i18n.t);
    expect(categories.some((c: { id: string }) => c.id === "mcp-bridge")).toBe(true);
  });

  it("EnableMCP=false 时不包含 mcp-bridge 分类", async () => {
    vi.doMock("@App/app/const", () => ({ EnableMCP: false }));
    const { getToolsCategories } = await import("./categories.ts");
    const categories = getToolsCategories(i18n.t);
    expect(categories.some((c: { id: string }) => c.id === "mcp-bridge")).toBe(false);
  });
});
