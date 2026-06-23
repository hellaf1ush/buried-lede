import { afterEach, describe, expect, it, vi } from "vitest";
import { FiveWOneHSchema } from "../src/schemas/five-w-one-h";
import { GenerationRequirementsSchema } from "../src/schemas/generation-requirements";
import { parseSections } from "../src/services/section-parser";
import { parseTimedText, parseVideoId, resolveTranscript } from "../src/services/youtube";
import { encodeNdjson } from "../src/utils/ndjson";
import { markdownToSafeHtml } from "../src/utils/sanitize";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseVideoId", () => {
  it("parses common YouTube URLs", () => {
    expect(parseVideoId("https://www.youtube.com/watch?v=xRh2sVcNXQ8&list=abc")).toBe("xRh2sVcNXQ8");
    expect(parseVideoId("https://youtu.be/xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
    expect(parseVideoId("https://www.youtube.com/shorts/xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
  });

  it("rejects non YouTube URLs", () => {
    expect(parseVideoId("https://example.com/watch?v=xRh2sVcNXQ8")).toBeNull();
  });
});

describe("timedtext parser", () => {
  it("normalizes caption XML", () => {
    const segments = parseTimedText('<transcript><text start="1.2" dur="3">AI &amp; cost</text></transcript>');
    expect(segments).toEqual([{ start: 1.2, duration: 3, text: "AI & cost" }]);
  });
});

describe("resolveTranscript", () => {
  it("does not silently fall back to fixture in auto mode for non-fixture videos", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 200 }))
        .mockResolvedValueOnce(new Response("<html></html>", { status: 200 }))
    );

    await expect(
      resolveTranscript("https://www.youtube.com/watch?v=u1BAG9bGp74", "auto", {} as CloudflareBindings)
    ).rejects.toMatchObject({
      code: "parse_failed"
    });
  });
});

describe("section parser", () => {
  it("creates deterministic section IDs from markdown headings", () => {
    const sections = parseSections("Intro\n\n## 第一章\n内容\n\n## 第二章\n内容");
    expect(sections).toHaveLength(2);
    expect(sections[0].id).toMatch(/^sec_0_/);
    expect(sections[0].title).toBe("第一章");
  });
});

describe("schemas", () => {
  it("validates requirements and 5W1H", () => {
    expect(GenerationRequirementsSchema.parse({ riskLevel: "low" }).taskType).toBe("深度文章");
    expect(FiveWOneHSchema.parse({ who: "Mark", what: "AI", when: "Now", where: "Cloud", why: "Value", how: "Build" }).how).toBe("Build");
  });
});

describe("NDJSON event", () => {
  it("encodes one event per line with required fields", () => {
    const encoded = new TextDecoder().decode(
      encodeNdjson({ jobId: "job_1", seq: 1, type: "delta", payload: { text: "hi" } })
    );
    expect(encoded.endsWith("\n")).toBe(true);
    expect(JSON.parse(encoded).payload.text).toBe("hi");
  });
});

describe("sanitize", () => {
  it("escapes raw HTML while preserving simple markdown", () => {
    const html = markdownToSafeHtml("## T\n\n<script>alert(1)</script> **ok**");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>ok</strong>");
  });
});
