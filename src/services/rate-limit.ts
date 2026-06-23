import type { Context } from "hono";
import type { Env } from "../env";
import { AppError } from "../utils/errors";

type Bucket = "generate" | "summary";

const limits: Record<Bucket, { count: number; ttl: number }> = {
  generate: { count: 20, ttl: 60 * 60 },
  summary: { count: 60, ttl: 60 * 60 }
};

export async function assertRateLimit(c: Context<{ Bindings: Env }>, bucket: Bucket): Promise<void> {
  const id = await requestIdentity(c);
  const key = `rate:${bucket}:${id}`;
  const limit = limits[bucket];
  const current = Number((await c.env.ARTICLE_KV.get(key)) ?? "0");

  if (current >= limit.count) {
    throw new AppError("gemini_rate_limited", "当前访问频率过高，请稍后再试。", 429);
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
