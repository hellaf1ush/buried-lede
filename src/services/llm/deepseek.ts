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

export function deepseekAvailable(env: Env): boolean {
  return Boolean(env.DEEPSEEK_API_KEY);
}

async function callDeepseek(env: Env, body: Record<string, unknown>): Promise<Response> {
  return fetch(deepseekUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify({ model, ...body })
  });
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

async function* streamOpenAiSseText(response: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = response.body!.getReader();

  while (true) {
    const { done, value } = await reader.read();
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
}
