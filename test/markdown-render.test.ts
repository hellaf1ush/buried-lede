import { describe, expect, it } from "vitest";
import { markdownToSafeHtml } from "../src/utils/sanitize";

describe("markdownToSafeHtml", () => {
  it("渲染 #–### 三级标题", () => {
    const h = markdownToSafeHtml("# 标题\n## 章节\n### 小节");
    expect(h).toContain("<h1>标题</h1>");
    expect(h).toContain("<h2>章节</h2>");
    expect(h).toContain("<h3>小节</h3>");
  });

  it("标题外层 **粗体** 被剥离，不嵌套 strong", () => {
    expect(markdownToSafeHtml("## **技术革命**")).toContain("<h2>技术革命</h2>");
  });

  it("有序列表", () => {
    const h = markdownToSafeHtml("1. 第一\n2. 第二");
    expect(h).toContain("<ol><li>第一</li><li>第二</li></ol>");
  });

  it("无序列表", () => {
    const h = markdownToSafeHtml("- A\n- B");
    expect(h).toContain("<ul><li>A</li><li>B</li></ul>");
  });

  it("表格", () => {
    const h = markdownToSafeHtml("| 维度 | 分数 |\n| --- | --- |\n| 忠实 | 88 |");
    expect(h).toContain("<table>");
    expect(h).toContain("<th>维度</th>");
    expect(h).toContain("<td>忠实</td>");
  });

  it("对话说话人前缀（粗体）", () => {
    expect(markdownToSafeHtml("**Mark:** 你好")).toContain("<p><strong>Mark:</strong> 你好</p>");
  });

  it("还原导出的转义符 GPT\\-5 → GPT-5", () => {
    expect(markdownToSafeHtml("GPT\\-5 很强")).toContain("GPT-5 很强");
  });

  it("转义 HTML 防注入", () => {
    expect(markdownToSafeHtml("<script>alert(1)</script>")).not.toContain("<script>");
  });
});
