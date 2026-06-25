import type { Env } from "../../env";
import type { FiveWOneH } from "../../schemas/five-w-one-h";
import { toAppError } from "../../utils/errors";
import {
  deepseekAvailable,
  deepseekGenerateFiveWOneH,
  deepseekGenerateJson,
  deepseekStreamArticle,
  deepseekStreamText
} from "./deepseek";
import {
  geminiGenerateFiveWOneH,
  geminiGenerateJson,
  geminiStreamArticle,
  geminiStreamArticleFromYouTubeUrl,
  geminiStreamText
} from "./gemini";
import type { ArticleInput, FiveWOneHContext, ProviderName, ToneLevel, YouTubeVideoArticleInput } from "./prompts";

export type { ArticleInput, FiveWOneHContext, ProviderName, ToneLevel, YouTubeVideoArticleInput };

const PROVIDERS: ProviderName[] = ["gemini", "deepseek"];

// —— 全局 LLM 调用并发闸（isolate 级信号量，背压 L4）——
// 生成「数量」由 Durable Object 限到 8，但每个 map/refine 生成内部 mapPool 仍并发 5 →
// 多生成叠加可达数十路并发，打爆单 key 速率（429）→ 章节流静默失败（吐空）。
// 这里把**所有 provider 调用**收口到一个闸：无论多少生成/分片并行，实际在途调用 ≤ 上限，
// 配合每调用的 429 退避重试，杜绝并发雪崩。无嵌套获取（管线各阶段顺序 await），不会死锁。
const LLM_MAX_INFLIGHT = 6;
let llmInflight = 0;
const llmWaiters: Array<() => void> = [];

function acquireLlmSlot(): Promise<void> {
  if (llmInflight < LLM_MAX_INFLIGHT) {
    llmInflight += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => llmWaiters.push(resolve));
}

function releaseLlmSlot(): void {
  const next = llmWaiters.shift();
  if (next) next(); // 名额直接转交等待者，inflight 计数不变
  else llmInflight -= 1;
}

async function withLlmSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquireLlmSlot();
  try {
    return await fn();
  } finally {
    releaseLlmSlot();
  }
}

async function* streamWithLlmSlot(make: () => AsyncGenerator<string>): AsyncGenerator<string> {
  await acquireLlmSlot();
  try {
    yield* make();
  } finally {
    releaseLlmSlot();
  }
}

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === "string" && (PROVIDERS as string[]).includes(value);
}

export function isToneLevel(value: unknown): value is ToneLevel {
  return value === "rigorous" || value === "balanced" || value === "lively";
}

export function providerAvailable(provider: ProviderName, env: Env): boolean {
  if (provider === "deepseek") return deepseekAvailable(env);
  return true; // Gemini 始终可用（mock 或 real）
}

// 仅 Gemini 支持 YouTube URL 视频理解兜底。
export function supportsVideoUnderstanding(provider: ProviderName): boolean {
  return provider === "gemini";
}

// 解析最终使用的 provider：尊重用户选择；选 deepseek 但未配置则回退 gemini。
export function resolveProviderName(requested: string | undefined, env: Env): ProviderName {
  if (requested === "deepseek" && deepseekAvailable(env)) return "deepseek";
  return "gemini";
}

// 自动韧性：当 provider=gemini 且配额耗尽（429），在「尚未吐出任何内容」时静默切到 DeepSeek，
// 避免 Gemini 没额度直接失败。已经吐出过内容则不切换（不污染半篇文章）。
export async function* streamArticle(provider: ProviderName, input: ArticleInput, env: Env): AsyncGenerator<string> {
  await acquireLlmSlot();
  try {
    if (provider === "deepseek") {
      yield* deepseekStreamArticle(input, env);
      return;
    }

    let emitted = false;
    try {
      for await (const chunk of geminiStreamArticle(input, env)) {
        emitted = true;
        yield chunk;
      }
    } catch (error) {
      const appError = toAppError(error);
      if (!emitted && appError.code === "gemini_rate_limited" && deepseekAvailable(env)) {
        yield* deepseekStreamArticle(input, env);
        return;
      }
      throw appError;
    }
  } finally {
    releaseLlmSlot();
  }
}

// 视频理解兜底（Gemini 专属）。调用前应先 supportsVideoUnderstanding(provider) 判断。
export function streamArticleFromYouTubeUrl(
  input: YouTubeVideoArticleInput,
  env: Env
): AsyncGenerator<string> {
  return geminiStreamArticleFromYouTubeUrl(input, env);
}

// 通用原语（长文管线各阶段用）。schema 仅 Gemini 用；DeepSeek 走 json_object + prompt 约束。
export function generateJson(
  provider: ProviderName,
  system: string,
  userContent: string,
  schema: object,
  temperature: number,
  env: Env
): Promise<unknown> {
  return withLlmSlot(() =>
    provider === "deepseek"
      ? deepseekGenerateJson(system, userContent, temperature, env)
      : geminiGenerateJson(system, userContent, schema, temperature, env)
  );
}

export function streamText(
  provider: ProviderName,
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): AsyncGenerator<string> {
  return streamWithLlmSlot(() =>
    provider === "deepseek"
      ? deepseekStreamText(system, userContent, temperature, env)
      : geminiStreamText(system, userContent, temperature, env)
  );
}

export async function generateFiveWOneH(
  provider: ProviderName,
  context: FiveWOneHContext,
  tone: ToneLevel,
  env: Env
): Promise<FiveWOneH> {
  return withLlmSlot(async () => {
    if (provider === "deepseek") return deepseekGenerateFiveWOneH(context, tone, env);
    try {
      return await geminiGenerateFiveWOneH(context, tone, env);
    } catch (error) {
      const appError = toAppError(error);
      if (appError.code === "gemini_rate_limited" && deepseekAvailable(env)) {
        return deepseekGenerateFiveWOneH(context, tone, env);
      }
      throw appError;
    }
  });
}
