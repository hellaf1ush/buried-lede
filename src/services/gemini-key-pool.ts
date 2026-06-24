import type { Env } from "../env";
import { AppError } from "../utils/errors";

const cooldownSeconds = 10 * 60;

type GeminiFetchInput = {
  url: string;
  init: Omit<RequestInit, "headers"> & {
    headers?: HeadersInit;
  };
};

export async function fetchGeminiWithKeyPool(input: GeminiFetchInput, env: Env): Promise<Response> {
  const keys = parseGeminiApiKeys(env);
  const availableKeys = await availableGeminiKeys(keys, env);
  if (availableKeys.length === 0) {
    throw new AppError("gemini_rate_limited", "所有 Gemini key 当前都在冷却中，请稍后再试。", 429);
  }

  let sawRetryableFailure = false;

  for (const key of rotateKeys(availableKeys)) {
    const response = await fetch(input.url, {
      ...input.init,
      headers: {
        ...headersToRecord(input.init.headers),
        "x-goog-api-key": key
      }
    });

    if (!isRetryableGeminiStatus(response.status)) return response;

    sawRetryableFailure = true;
    await markGeminiKeyCooling(key, env);
  }

  if (sawRetryableFailure) {
    throw new AppError("gemini_rate_limited", "所有 Gemini key 当前都被限流或暂时不可用，请稍后再试。", 429);
  }

  throw new AppError("gemini_rate_limited", "没有可用的 Gemini key。", 429);
}

export function parseGeminiApiKeys(env: Env): string[] {
  const raw = env.GEMINI_API_KEYS;
  if (!raw) {
    throw new AppError("invalid_request", "GEMINI_API_KEYS 未配置，请配置 JSON 字符串数组。", 500);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError("invalid_request", "GEMINI_API_KEYS 必须是 JSON 字符串数组。", 500);
  }

  if (!Array.isArray(parsed)) {
    throw new AppError("invalid_request", "GEMINI_API_KEYS 必须是 JSON 字符串数组。", 500);
  }

  const keys = parsed.map((key) => (typeof key === "string" ? key.trim() : "")).filter(Boolean);
  if (keys.length === 0) {
    throw new AppError("invalid_request", "GEMINI_API_KEYS 至少需要一个可用 key。", 500);
  }

  return [...new Set(keys)];
}

async function availableGeminiKeys(keys: string[], env: Env): Promise<string[]> {
  const states = await Promise.all(
    keys.map(async (key) => ({
      key,
      cooling: Boolean(await env.ARTICLE_KV.get(cooldownKey(await keyFingerprint(key))))
    }))
  );

  return states.filter((state) => !state.cooling).map((state) => state.key);
}

function rotateKeys(keys: string[]): string[] {
  if (keys.length <= 1) return keys;
  const offset = Math.floor(Date.now() / 60000) % keys.length;
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

async function markGeminiKeyCooling(key: string, env: Env): Promise<void> {
  await env.ARTICLE_KV.put(cooldownKey(await keyFingerprint(key)), "1", {
    expirationTtl: cooldownSeconds
  });
}

function isRetryableGeminiStatus(status: number): boolean {
  return status === 429 || status === 503 || status >= 500;
}

async function keyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

function cooldownKey(fingerprint: string): string {
  return `gemini:key:${fingerprint}:cooldown`;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return headers;
}
