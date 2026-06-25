import type { Env } from "../env";
import { AppError } from "../utils/errors";

// Cloudflare Turnstile：免费、无需登录的人机验证，用于公开页面防脚本刷爆 LLM 额度。
// 设计为「可选」：只有配置了 TURNSTILE_SECRET 才强制校验；未配置则放行（开发/本地友好）。
const siteVerifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function turnstileEnabled(env: Env): boolean {
  return Boolean(env.TURNSTILE_SECRET);
}

// 公开 sitekey 给前端渲染 widget。
// 仅当 Turnstile 真正启用（配置了 secret，后端会强制校验）时才透出；否则返回 null，
// 前端据此跳过 widget。本地 mock/dev（.dev.vars 不含 TURNSTILE_SECRET）天然 bypass：
// 不渲染 widget、后端也放行，避免在 localhost 卡在连不上的 Cloudflare challenge。
// 也顺带挡住「线上配了 sitekey 却忘配 secret」时渲染一个不会被校验的伪验证。
export function turnstileSiteKey(env: Env): string | null {
  if (!turnstileEnabled(env)) return null;
  return env.TURNSTILE_SITEKEY || null;
}

export async function assertTurnstile(env: Env, token: string | undefined, remoteIp?: string): Promise<void> {
  if (!turnstileEnabled(env)) return; // 未启用，直接放行

  if (!token) {
    throw new AppError("invalid_request", "缺少人机验证 token（Turnstile）。", 403);
  }

  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET!);
  form.set("response", token);
  if (remoteIp) form.set("remoteip", remoteIp);

  let outcome: { success?: boolean; "error-codes"?: string[] };
  try {
    const response = await fetch(siteVerifyUrl, { method: "POST", body: form });
    outcome = (await response.json()) as typeof outcome;
  } catch (error) {
    throw new AppError("invalid_request", `Turnstile 校验请求失败：${error instanceof Error ? error.message : "unknown"}`, 502);
  }

  if (!outcome.success) {
    throw new AppError("invalid_request", `人机验证未通过（${(outcome["error-codes"] || []).join(",") || "failed"}）。`, 403);
  }
}
