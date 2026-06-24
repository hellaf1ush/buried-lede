import { describe, expect, it } from "vitest";
import { streamArticleFromYouTubeUrl } from "../src/services/llm";

describe("Gemini YouTube URL fallback", () => {
  it("marks video understanding output as a fallback, not a transcript", async () => {
    const chunks: string[] = [];

    for await (const chunk of streamArticleFromYouTubeUrl(
      {
        youtubeUrl: "https://www.youtube.com/watch?v=u1BAG9bGp74",
        sourceLabel: "video_understanding:gemini:youtube_url_video_understanding:gemini_api:unknown",
        failureReason: "该视频没有公开字幕轨道。",
        tone: "balanced",
        requirements: {
          taskType: "article",
          style: "深度商业杂志风格",
          audience: "普通中文读者",
          constraints: [],
          userRequirement: "",
          rejectedRequests: [],
          riskLevel: "low"
        }
      },
      { GEMINI_MODE: "mock" } as CloudflareBindings
    )) {
      chunks.push(chunk);
    }

    const article = chunks.join("");
    expect(article).toContain("Gemini 视频理解兜底");
    expect(article).toContain("不是原始字幕转写");
    expect(article).toContain("video_understanding:gemini:youtube_url_video_understanding:gemini_api:unknown");
  });
});
