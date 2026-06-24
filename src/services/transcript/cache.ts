import type { Env } from "../../env";
import type { TranscriptResult } from "./types";

const transcriptCacheTtlSeconds = 60 * 60 * 24 * 7;

type CachedTranscriptPayload = {
  result: TranscriptResult;
  cachedAt: string;
};

export async function getCachedTranscript(env: Env, videoId: string, lang?: string): Promise<TranscriptResult | null> {
  if (!env.ARTICLE_KV) return null;

  const raw = await env.ARTICLE_KV.get(cacheKey(videoId, lang));
  if (!raw) return null;

  const payload = JSON.parse(raw) as CachedTranscriptPayload;
  return {
    ...payload.result,
    source: {
      ...payload.result.source,
      method: "cache",
      transport: "kv_cache",
      fetchedAt: payload.cachedAt,
      warnings: [...payload.result.source.warnings, "cache_hit"]
    }
  };
}

export async function putCachedTranscript(env: Env, transcript: TranscriptResult, lang?: string): Promise<void> {
  if (!env.ARTICLE_KV || transcript.source.provider !== "youtube") return;
  if (transcript.source.authenticated) return;

  const payload: CachedTranscriptPayload = {
    result: transcript,
    cachedAt: new Date().toISOString()
  };

  // 同时按「请求语言」和「实际拿到的语言」两个键缓存，命中率更高。
  const keys = new Set([cacheKey(transcript.videoId, lang), cacheKey(transcript.videoId, transcript.language)]);
  for (const key of keys) {
    await env.ARTICLE_KV.put(key, JSON.stringify(payload), { expirationTtl: transcriptCacheTtlSeconds });
  }
}

function cacheKey(videoId: string, lang?: string): string {
  return `transcript:v1:${videoId}:${lang || "auto"}`;
}
