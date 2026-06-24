import { describe, expect, it } from "vitest";
import { chunkText, estimateTokens, pickBoundaries, semanticChunk, shouldUsePipeline } from "../src/services/llm/pipeline";
import type { TranscriptResult } from "../src/services/transcript";
import type { Env } from "../src/env";

function transcript(text: string): TranscriptResult {
  return { text, source: "fixture", language: "zh", segments: [] } as unknown as TranscriptResult;
}

describe("estimateTokens（语言感知）", () => {
  it("同样字数，中文 token 数明显高于英文（修复字符阈值误判的核心）", () => {
    const en = "a".repeat(4000);
    const zh = "字".repeat(4000);
    expect(estimateTokens(zh)).toBeGreaterThan(estimateTokens(en) * 2);
  });

  it("英文约 4 字符/token，中文约 0.7 token/字", () => {
    expect(estimateTokens("a".repeat(4000))).toBe(1000);
    expect(estimateTokens("字".repeat(1000))).toBe(700);
  });

  it("43371 字符：英文判为中等(<12k token)、中文判为超长(>12k token)", () => {
    const len = 43371;
    expect(estimateTokens("a".repeat(len))).toBeLessThan(12000); // 英文 ~10.8k → 直接读
    expect(estimateTokens("字".repeat(len))).toBeGreaterThan(12000); // 中文 ~30k → 该 map
  });
});

describe("shouldUsePipeline", () => {
  it("极短文本走单次生成、长文本走管线", () => {
    expect(shouldUsePipeline(transcript("字".repeat(200)))).toBe(false);
    expect(shouldUsePipeline(transcript("字".repeat(5000)))).toBe(true);
  });
});

describe("chunkText（① 硬约束：每片必装得下窗口）", () => {
  it("常规超长：小而聚焦的片（约 6k token/片）", () => {
    const chunks = chunkText("字".repeat(30000)); // ~21k token
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) expect(estimateTokens(c)).toBeLessThanOrEqual(8000);
  });

  it("极端超长（10h+ 视频）：突破成本片数上限，但每片仍 ≤ 窗口安全线", () => {
    const huge = "字".repeat(3_000_000); // ~210 万 token，远超 128K
    const chunks = chunkText(huge);
    expect(chunks.length).toBeGreaterThan(24); // 兜底强制增片
    for (const c of chunks) expect(estimateTokens(c)).toBeLessThanOrEqual(100000); // 每片装得下
  });
});

describe("语义切片（B）", () => {
  it("pickBoundaries 选 k 个相似度最低点、按位置排序", () => {
    expect(pickBoundaries([0.9, 0.2, 0.8, 0.1, 0.7], 2)).toEqual([1, 3]);
    expect(pickBoundaries([0.5, 0.6], 0)).toEqual([]);
  });

  it("无 AI binding 时回退固定切片（与 chunkText 一致、保证可用）", async () => {
    const text = "字".repeat(30000);
    const out = await semanticChunk(text, {} as Env);
    expect(out).toEqual(chunkText(text));
  });
});
