import { describe, expect, it } from "vitest";
import { assertTurnstile, turnstileEnabled, turnstileSiteKey } from "../src/services/turnstile";

describe("Turnstile 可选人机验证", () => {
  it("未配置 secret 时直接放行（开发友好）", async () => {
    await expect(assertTurnstile({} as CloudflareBindings, undefined)).resolves.toBeUndefined();
    expect(turnstileEnabled({} as CloudflareBindings)).toBe(false);
  });

  it("配置了 secret 但缺 token → 403", async () => {
    await expect(
      assertTurnstile({ TURNSTILE_SECRET: "secret" } as CloudflareBindings, undefined)
    ).rejects.toMatchObject({ status: 403 });
  });

  it("sitekey 仅在启用（配了 secret）时透出，否则 null（本地/未启用 bypass）", () => {
    expect(
      turnstileSiteKey({ TURNSTILE_SITEKEY: "k", TURNSTILE_SECRET: "s" } as CloudflareBindings)
    ).toBe("k");
    // 有 sitekey 但没 secret → 不会被后端校验，不透出，前端跳过 widget
    expect(turnstileSiteKey({ TURNSTILE_SITEKEY: "k" } as CloudflareBindings)).toBeNull();
    expect(turnstileSiteKey({} as CloudflareBindings)).toBeNull();
  });
});
