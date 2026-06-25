import type { Context } from "hono";
import type { Env } from "../env";
import { AppError } from "../utils/errors";

type Bucket = "generate" | "summary";

// 每 IP 限流：只为拦「单 IP 狂刷」。阈值刻意放宽到「正常评估打不到」——每篇生成约 2 分钟，
// 一小时顺序最多也就 ~30 篇，故 generate 默认 40/小时 ≈ 对真人无感；summary 更轻给 120。
// 真正防分布式刷靠 Turnstile + 全局日预算 + 并发队列，不靠把单 IP 卡死（避免误伤面试官式高频合法使用）。
function limitFor(env: Env, bucket: Bucket): { count: number; ttl: number } {
  if (bucket === "summary") return { count: 120, ttl: 60 * 60 };
  const override = Number(env.RATE_LIMIT_GENERATE_PER_HOUR);
  const count = Number.isFinite(override) && override > 0 ? Math.floor(override) : 40;
  return { count, ttl: 60 * 60 };
}

export async function assertRateLimit(c: Context<{ Bindings: Env }>, bucket: Bucket): Promise<void> {
  const id = await requestIdentity(c);
  const key = `rate:${bucket}:${id}`;
  const limit = limitFor(c.env, bucket);
  const current = Number((await c.env.ARTICLE_KV.get(key)) ?? "0");

  if (current >= limit.count) {
    throw new AppError("rate_limited", `操作过于频繁（每小时最多 ${limit.count} 次），请过几分钟再试。`, 429);
  }

  await c.env.ARTICLE_KV.put(key, String(current + 1), { expirationTtl: limit.ttl });
}

async function requestIdentity(c: Context<{ Bindings: Env }>): Promise<string> {
  const ip =
    c.req.header("CF-Connecting-IP") ??
    c.req.header("x-forwarded-for") ??
    c.req.header("x-real-ip") ??
    "local";
  const ua = c.req.header("user-agent") ?? "unknown";
  const source = `${ip}:${ua}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
}
