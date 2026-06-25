import type { Env } from "../../env";
import type { FiveWOneH } from "../../schemas/five-w-one-h";
import { FiveWOneHSchema } from "../../schemas/five-w-one-h";
import { AppError } from "../../utils/errors";
import {
  buildArticleUserContent,
  buildFiveWOneHUserContent,
  SYSTEM_5W1H,
  SYSTEM_ARTICLE,
  temperatureFor,
  type ArticleInput,
  type FiveWOneHContext,
  type ToneLevel
} from "./prompts";

// DeepSeek 是 OpenAI 兼容 API，复用 Gemini 的同一套 system/user prompt，实现无损切换。
// 注意：DeepSeek 没有 YouTube 视频理解能力，故不提供 streamArticleFromYouTubeUrl。
const deepseekUrl = "https://api.deepseek.com/chat/completions";
const model = "deepseek-chat";

// DeepSeek 多 key：统一用 DEEPSEEK_API_KEYS（JSON 字符串数组），与 Gemini 对称。
// DeepSeek 额度充足，故只轮转分摊、不做冷却。
function deepseekKeys(env: Env): string[] {
  const raw = env.DEEPSEEK_API_KEYS;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.map((k) => (typeof k === "string" ? k.trim() : "")).filter(Boolean))];
  } catch {
    return [];
  }
}

export function deepseekAvailable(env: Env): boolean {
  return deepseekKeys(env).length > 0;
}

let deepseekKeyCursor = 0;
function pickDeepseekKey(env: Env): string {
  const keys = deepseekKeys(env);
  return keys[deepseekKeyCursor++ % keys.length]; // 每调用轮转一个 key
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 请求超时 + 429/5xx 退避重试（背压 L6）：限流时不立即失败，退避后重试，让瞬时洪峰平滑。
async function callDeepseek(env: Env, body: Record<string, unknown>): Promise<Response> {
  let lastRes: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const res = await fetch(deepseekUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pickDeepseekKey(env)}` // 每次尝试轮转 key，限流时换一个重试
        },
        body: JSON.stringify({ model, ...body }),
        signal: controller.signal
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        lastRes = res;
        clearTimeout(timer);
        await sleep(1200 * (attempt + 1)); // 退避：1.2s / 2.4s
        continue;
      }
      clearTimeout(timer);
      return res;
    } catch (error) {
      clearTimeout(timer);
      if (attempt < 2) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  return lastRes!; // 重试用尽仍 429/5xx → 交回上层处理（会抛 429 / 触发跨 provider 互备）
}

export async function* deepseekStreamArticle(input: ArticleInput, env: Env): AsyncGenerator<string> {
  if (!deepseekAvailable(env)) throw new AppError("invalid_request", "DeepSeek 未配置 DEEPSEEK_API_KEY。", 400);

  const response = await callDeepseek(env, {
    messages: [
      { role: "system", content: SYSTEM_ARTICLE },
      { role: "user", content: buildArticleUserContent(input) }
    ],
    temperature: temperatureFor("deepseek", input.tone),
    stream: true
  });

  if (response.status === 429) throw new AppError("gemini_rate_limited", "DeepSeek 额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "DeepSeek 流式响应失败。", 502);

  yield* streamOpenAiSseText(response);
}

export async function deepseekGenerateFiveWOneH(
  context: FiveWOneHContext,
  tone: ToneLevel,
  env: Env
): Promise<FiveWOneH> {
  if (!deepseekAvailable(env)) throw new AppError("invalid_request", "DeepSeek 未配置 DEEPSEEK_API_KEY。", 400);

  const response = await callDeepseek(env, {
    messages: [
      { role: "system", content: SYSTEM_5W1H },
      { role: "user", content: buildFiveWOneHUserContent(context) }
    ],
    temperature: temperatureFor("deepseek", tone),
    response_format: { type: "json_object" }
  });

  if (response.status === 429) throw new AppError("gemini_rate_limited", "DeepSeek 额度暂时受限。", 429);
  if (!response.ok) throw new AppError("stream_interrupted", "DeepSeek 5W1H 生成失败。", 502);

  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content ?? "";
  if (!text) throw new AppError("stream_interrupted", "DeepSeek 5W1H 返回为空。", 502);
  return FiveWOneHSchema.parse(JSON.parse(text));
}

// ——— 通用原语：长文管线各阶段用 ———

export async function deepseekGenerateJson(
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): Promise<unknown> {
  if (!deepseekAvailable(env)) throw new AppError("invalid_request", "DeepSeek 未配置 DEEPSEEK_API_KEY。", 400);
  const response = await callDeepseek(env, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: userContent }
    ],
    temperature,
    response_format: { type: "json_object" }
  });
  if (response.status === 429) throw new AppError("gemini_rate_limited", "DeepSeek 额度暂时受限。", 429);
  if (!response.ok) throw new AppError("stream_interrupted", "DeepSeek 结构化生成失败。", 502);
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content ?? "";
  if (!text) throw new AppError("stream_interrupted", "DeepSeek 结构化返回为空。", 502);
  return JSON.parse(text);
}

export async function* deepseekStreamText(
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): AsyncGenerator<string> {
  if (!deepseekAvailable(env)) throw new AppError("invalid_request", "DeepSeek 未配置 DEEPSEEK_API_KEY。", 400);
  const response = await callDeepseek(env, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: userContent }
    ],
    temperature,
    stream: true
  });
  if (response.status === 429) throw new AppError("gemini_rate_limited", "DeepSeek 额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "DeepSeek 流式响应失败。", 502);
  yield* streamOpenAiSseText(response);
}

// 读取带「不活跃超时」：若超过 idleMs 没有新数据块，判定流卡死、abort 并抛错，
// 避免 DeepSeek 流式中途 stall 时 worker 无限干等。
function readWithTimeout<T>(reader: ReadableStreamDefaultReader<T>, idleMs: number): Promise<ReadableStreamReadResult<T>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reader.cancel().catch(() => {});
      reject(new AppError("stream_interrupted", "DeepSeek 流式响应卡死（无数据超时）。", 504));
    }, idleMs);
    reader.read().then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

const STREAM_IDLE_MS = 25_000;

async function* streamOpenAiSseText(response: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = response.body!.getReader();

  try {
    while (true) {
      const { done, value } = await readWithTimeout(reader, STREAM_IDLE_MS);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const json = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
          const text = json.choices?.[0]?.delta?.content ?? "";
          if (text) yield text;
        } catch {
          // 跳过非完整 JSON 行
        }
      }
    }
  } finally {
    // 关键：上游 break（单章超硬上限）/异常会 .return() 本生成器——必须 cancel reader，
    // 否则 SSE 缓冲 + 流锁泄漏，长视频/并发下累积撞 128MB（exceededResources）。
    await reader.cancel().catch(() => {});
  }
}
