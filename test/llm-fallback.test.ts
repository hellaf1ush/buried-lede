import { describe, expect, it, vi } from "vitest";
import { AppError } from "../src/utils/errors";

// 模拟 Gemini 配额耗尽（429），验证 dispatcher 自动降级到 DeepSeek。
vi.mock("../src/services/llm/gemini", () => ({
  geminiStreamArticle: async function* () {
    throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
    yield ""; // 让其成为 generator
  },
  geminiStreamArticleFromYouTubeUrl: async function* () {
    yield "video";
  },
  geminiGenerateFiveWOneH: async () => {
    throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  }
}));

vi.mock("../src/services/llm/deepseek", () => ({
  deepseekAvailable: () => true,
  deepseekStreamArticle: async function* () {
    yield "DeepSeek 文章";
  },
  deepseekGenerateFiveWOneH: async () => ({
    who: "ds",
    what: "ds",
    when: "ds",
    where: "ds",
    why: "ds",
    how: "ds"
  })
}));

const { streamArticle, generateFiveWOneH } = await import("../src/services/llm");

const env = { GEMINI_MODE: "real", DEEPSEEK_API_KEY: "x" } as unknown as CloudflareBindings;
const articleInput = {
  transcript: { text: "t" },
  requirements: { userRequirement: "" },
  tone: "balanced"
} as never;

describe("LLM provider 自动降级", () => {
  it("Gemini 429 且未吐内容时，streamArticle 切到 DeepSeek", async () => {
    const chunks: string[] = [];
    for await (const chunk of streamArticle("gemini", articleInput, env)) chunks.push(chunk);
    expect(chunks.join("")).toBe("DeepSeek 文章");
  });

  it("Gemini 429 时，5W1H 也降级到 DeepSeek", async () => {
    const result = await generateFiveWOneH("gemini", { articleMarkdown: "", sectionMarkdown: "", sectionTitle: "" }, "balanced", env);
    expect(result.who).toBe("ds");
  });
});
