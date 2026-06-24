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

  it("sitekey 透出供前端渲染", () => {
    expect(turnstileSiteKey({ TURNSTILE_SITEKEY: "k" } as CloudflareBindings)).toBe("k");
    expect(turnstileSiteKey({} as CloudflareBindings)).toBeNull();
  });
});
