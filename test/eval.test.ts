import { describe, expect, it } from "vitest";
import { parseSections } from "../src/services/section-parser";

describe("rule eval", () => {
  it("fixture-style article has multiple markdown sections and Chinese text", () => {
    const markdown = [
      "# 标题",
      "",
      "## 智能经济",
      "这是中文内容。",
      "",
      "## 基础设施",
      "这是第二段中文内容。"
    ].join("\n");

    expect(parseSections(markdown).length).toBeGreaterThanOrEqual(2);
    expect((markdown.match(/[\u4e00-\u9fff]/g) ?? []).length).toBeGreaterThan(10);
  });
});
