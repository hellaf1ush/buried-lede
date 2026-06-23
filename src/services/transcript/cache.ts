import type { Env } from "../../env";
import type { TranscriptResult } from "./types";

const transcriptCacheTtlSeconds = 60 * 60 * 24 * 7;

type CachedTranscriptPayload = {
  result: TranscriptResult;
  cachedAt: string;
};

export async function getCachedTranscript(env: Env, videoId: string): Promise<TranscriptResult | null> {
  if (!env.ARTICLE_KV) return null;

  const raw = await env.ARTICLE_KV.get(cacheKey(videoId));
  if (!raw) return null;

  const payload = JSON.parse(raw) as CachedTranscriptPayload;
  return {
    ...payload.result,
    source: {
      ...payload.result.source,
      mode: "cache",
      discovery: "cache",
      transport: "kv_cache",
      fetchedAt: payload.cachedAt,
      warnings: [...payload.result.source.warnings, "cache_hit"]
    }
  };
}

export async function putCachedTranscript(env: Env, transcript: TranscriptResult): Promise<void> {
  if (!env.ARTICLE_KV || transcript.source.provider !== "youtube") return;

  const payload: CachedTranscriptPayload = {
    result: transcript,
    cachedAt: new Date().toISOString()
  };

  await env.ARTICLE_KV.put(cacheKey(transcript.videoId), JSON.stringify(payload), {
    expirationTtl: transcriptCacheTtlSeconds
  });
}

function cacheKey(videoId: string): string {
  return `transcript:v1:${videoId}:default`;
}
