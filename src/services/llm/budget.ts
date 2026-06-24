import type { Env } from "../../env";
import { AppError } from "../../utils/errors";
import type { ProviderName } from "./prompts";

// 每个 provider 的「每日生成次数」上限，防止公开页面被刷爆免费额度。
// 用 KV 计数（按 UTC 日期），非严格原子但足够做成本封顶。可由 env 覆盖。
const DEFAULT_LIMITS: Record<ProviderName, number> = { gemini: 200, deepseek: 500 };

function limitFor(env: Env, provider: ProviderName): number {
  const raw = provider === "gemini" ? env.GEMINI_DAILY_LIMIT : env.DEEPSEEK_DAILY_LIMIT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LIMITS[provider];
}

export async function assertDailyBudget(env: Env, provider: ProviderName): Promise<void> {
  const limit = limitFor(env, provider);
  const day = new Date().toISOString().slice(0, 10);
  const key = `budget:${provider}:${day}`;

  const current = Number((await env.ARTICLE_KV.get(key)) ?? "0");
  if (current >= limit) {
    throw new AppError("rate_limited", `今日 ${provider} 生成额度已用满（${limit} 次）。请明日再试或切换 provider。`, 429);
  }
  await env.ARTICLE_KV.put(key, String(current + 1), { expirationTtl: 172_800 });
}

// gemini 在 mock 模式不消耗真实额度；deepseek 始终真实调用。
export function willCallRealApi(provider: ProviderName, env: Env): boolean {
  return provider === "deepseek" || env.GEMINI_MODE === "real";
}
