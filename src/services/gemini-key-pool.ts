import type { Env } from "../env";
import { AppError } from "../utils/errors";

const cooldownSeconds = 10 * 60; // key 冷却（跨 isolate，KV）
const MODEL_COOLDOWN_MS = 60_000; // 模型冷却（按分钟限流，60s 后 RPM 自动回血）

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// 模型优先级（效果好→快/额度多）。每个模型在免费层有**独立的 RPM 配额**，
// 所以轮着用 = 聚合可用 RPM 远高于单模型。可用 GEMINI_MODELS 环境变量覆盖（JSON 数组或逗号分隔）。
// 下列 ID 均经 ListModels API 核实存在、且免费 key 实测可用 + 结构化(JSON schema)输出正常：
// gen-3 最新 flash 打头（效果优先），逐级回退到 2.5 / 2.0，配合 60s 冷却跨模型分摊。
const DEFAULT_GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite"
];

export function parseGeminiModels(env: Env): string[] {
  const raw = env.GEMINI_MODELS?.trim();
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const m = arr.map((x) => String(x).trim()).filter(Boolean);
        if (m.length) return [...new Set(m)];
      }
    } catch {
      /* 非 JSON → 试逗号分隔 */
    }
    const csv = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (csv.length) return [...new Set(csv)];
  }
  return DEFAULT_GEMINI_MODELS;
}

// 模型冷却用「isolate 内 Map」即可：限流是按分钟的，单次生成的突发都在同一 isolate；
// 跨 isolate 各自重新探测，最多浪费一次 429 探测。无需 KV，省读写。
const modelCooldownUntil = new Map<string, number>();
function coolModel(model: string): void {
  modelCooldownUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
}
export function availableGeminiModels(env: Env): string[] {
  const now = Date.now();
  const all = parseGeminiModels(env);
  const live = all.filter((m) => (modelCooldownUntil.get(m) ?? 0) <= now);
  return live.length ? live : all; // 全冷却 → 仍按优先级返回（让其再试一次，配合 key 池/跨 provider 兜底）
}

function modelUrl(model: string, endpoint: "stream" | "generate"): string {
  return endpoint === "stream"
    ? `${GEMINI_BASE}/${model}:streamGenerateContent?alt=sse`
    : `${GEMINI_BASE}/${model}:generateContent`;
}

type GeminiFetchInput = {
  endpoint: "stream" | "generate";
  init: Omit<RequestInit, "headers"> & { headers?: HeadersInit };
  model?: string; // 指定固定模型（如视频理解只用 2.5-flash）；不传则走模型池择优
};

// 多模型 + 多 key 的择优重试：
//  - 模型按优先级遍历：429/503/5xx（多半是该模型的 RPM 打满）→ 冷却该模型、换下一个模型；
//  - 同模型内遍历 key：401/403（key 失效/被拒）→ 冷却该 key、换下一个 key；
//  - 2xx → 返回；4xx（非 401/403）→ 是请求本身的问题，直接返回让上层处理；
//  - 全部打满 → 抛 gemini_rate_limited（上层会跨 provider 切 DeepSeek）。
export async function fetchGeminiWithKeyPool(input: GeminiFetchInput, env: Env): Promise<Response> {
  const keys = await availableGeminiKeys(parseGeminiApiKeys(env), env);
  if (keys.length === 0) throw new AppError("gemini_rate_limited", "所有 Gemini key 当前都在冷却中，请稍后再试。", 429);

  const models = input.model ? [input.model] : availableGeminiModels(env);
  let sawLimited = false;

  for (const model of models) {
    const url = modelUrl(model, input.endpoint);
    let modelLimited = false;
    for (const key of rotateKeys(keys)) {
      const response = await fetch(url, {
        ...input.init,
        headers: { ...headersToRecord(input.init.headers), "x-goog-api-key": key }
      });

      if (response.ok) return response;

      if (response.status === 401 || response.status === 403) {
        await markGeminiKeyCooling(key, env); // key 失效/被拒 → 冷却该 key，换下一个 key
        sawLimited = true;
        continue;
      }
      if (response.status === 429 || response.status === 503 || response.status >= 500 || response.status === 404) {
        coolModel(model); // 该模型 RPM 打满/波动/不存在(404) → 冷却该模型，换下一个模型
        sawLimited = true;
        modelLimited = true;
        break;
      }
      return response; // 400 等：请求本身的问题，模型/key 都换不好，交回上层
    }
    if (!modelLimited) {
      // 没因模型限流跳出，而是 key 都用尽（全 401/403）→ 后续模型也是同样的 key，不必再试
      break;
    }
  }

  throw new AppError(
    "gemini_rate_limited",
    sawLimited ? "所有 Gemini 模型/可用 key 当前都被限流或暂不可用，请稍后再试。" : "没有可用的 Gemini 模型或 key。",
    429
  );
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

// 每次调用都把起始 key 前移一位 → 多 key 真正分摊负载。
let geminiKeyCursor = 0;
function rotateKeys(keys: string[]): string[] {
  if (keys.length <= 1) return keys;
  const offset = geminiKeyCursor++ % keys.length;
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

async function markGeminiKeyCooling(key: string, env: Env): Promise<void> {
  await env.ARTICLE_KV.put(cooldownKey(await keyFingerprint(key)), "1", { expirationTtl: cooldownSeconds });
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
