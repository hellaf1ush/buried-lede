import { describe, expect, it } from "vitest";
import { assertDailyBudget, willCallRealApi } from "../src/services/llm/budget";

function makeKV(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    }
  };
}

describe("每日预算上限", () => {
  it("达到上限后拒绝并返回 rate_limited", async () => {
    const env = { ARTICLE_KV: makeKV(), GEMINI_DAILY_LIMIT: "2" } as unknown as CloudflareBindings;
    await assertDailyBudget(env, "gemini"); // 0 -> 1
    await assertDailyBudget(env, "gemini"); // 1 -> 2
    await expect(assertDailyBudget(env, "gemini")).rejects.toMatchObject({ code: "rate_limited", status: 429 });
  });

  it("不同 provider 各自独立计数", async () => {
    const env = { ARTICLE_KV: makeKV(), GEMINI_DAILY_LIMIT: "1", DEEPSEEK_DAILY_LIMIT: "1" } as unknown as CloudflareBindings;
    await assertDailyBudget(env, "gemini");
    await expect(assertDailyBudget(env, "deepseek")).resolves.toBeUndefined();
  });

  it("willCallRealApi：gemini mock 不计费、deepseek 始终真实", () => {
    expect(willCallRealApi("deepseek", {} as CloudflareBindings)).toBe(true);
    expect(willCallRealApi("gemini", { GEMINI_MODE: "mock" } as CloudflareBindings)).toBe(false);
    expect(willCallRealApi("gemini", { GEMINI_MODE: "real" } as CloudflareBindings)).toBe(true);
  });
});
