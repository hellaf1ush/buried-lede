import type { Env } from "../../env";
import { probeCapacity } from "../capacity";
import { acquireLlmGlobal, releaseLlmGlobal } from "../concurrency";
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
import { notifyProviderSwitch } from "./switch-tracker";

export type { ArticleInput, FiveWOneHContext, ProviderName, ToneLevel, YouTubeVideoArticleInput };
export { withProviderSwitchTracker, type ProviderSwitchInfo } from "./switch-tracker";

const PROVIDERS: ProviderName[] = ["gemini", "deepseek"];

// —— 全局 LLM 调用并发闸（isolate 级信号量，背压 L4）——
// 生成「数量」由 Durable Object 限到 8，但每个 map/refine 生成内部 mapPool 仍并发 5 →
// 多生成叠加可达数十路并发，打爆单 key 速率（429）→ 章节流静默失败（吐空）。
// 这里把**所有 provider 调用**收口到一个闸：无论多少生成/分片并行，实际在途调用 ≤ 上限，
// 配合每调用的 429 退避重试，杜绝并发雪崩。无嵌套获取（管线各阶段顺序 await），不会死锁。
// 默认 5：有了「多模型池」（gen-3→2.5→2.0，每模型独立 RPM）后聚合可用 RPM 大幅提高，可以放开并发提速；
// 某模型打满会自动降级到下一个，配合 key 轮转 + 跨 provider 互备兜底。仍可用 LLM_MAX_INFLIGHT 环境变量按额度调。
// 不写死：由 probeCapacity 按「探测核数 + env 覆盖」推导，并受 6 连接硬限约束（见 capacity.ts）。
let LLM_MAX_INFLIGHT = 5;
// 全局在途 LLM 调用上限（跨所有生成/isolate，由 DO 统一计数）——解决「单 isolate 信号量限不住
// 多生成跨 isolate 叠加打爆 provider RPM」。默认 6，env `LLM_GLOBAL_MAX` 可调。
let LLM_GLOBAL_CAP = 6;
let llmConfigured = false;
function configureLlm(env: Env): void {
  if (llmConfigured) return;
  llmConfigured = true;
  LLM_MAX_INFLIGHT = probeCapacity(env).llmConcurrency;
  const g = Number(env.LLM_GLOBAL_MAX);
  if (Number.isFinite(g) && g >= 1) LLM_GLOBAL_CAP = Math.floor(g);
}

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

// 本地快闸（isolate 信号量）+ 全局闸（DO，跨 isolate）双层：前者低延迟、后者真正限住全局并发。
// 全局闸 fail-open（DO 不可用/等超时不卡死生成）。
async function withLlmSlot<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  await acquireLlmSlot();
  const gid = await acquireLlmGlobal(env, LLM_GLOBAL_CAP);
  try {
    return await fn();
  } finally {
    releaseLlmSlot();
    await releaseLlmGlobal(env, gid);
  }
}

async function* streamWithLlmSlot(env: Env, make: () => AsyncGenerator<string>): AsyncGenerator<string> {
  await acquireLlmSlot();
  const gid = await acquireLlmGlobal(env, LLM_GLOBAL_CAP);
  try {
    yield* make();
  } finally {
    releaseLlmSlot();
    await releaseLlmGlobal(env, gid);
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
  configureLlm(env);
  await acquireLlmSlot();
  const gid = await acquireLlmGlobal(env, LLM_GLOBAL_CAP);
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
        notifyProviderSwitch({ at: "article", from: "gemini", to: "deepseek", reason: "gemini_rate_limited" });
        yield* deepseekStreamArticle(input, env);
        return;
      }
      throw appError;
    }
  } finally {
    releaseLlmSlot();
    await releaseLlmGlobal(env, gid);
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
// 跨 provider 互备：provider=gemini 且 429（配额耗尽/单 key 限流）时，自动改用 DeepSeek——
// 否则单 Gemini key 一被限流，管线十几次调用会全军覆没（profile/distill/plan/每章/自检 全挂），
// 整篇变成「失败标记墙」。有 DeepSeek 兜底就不该让用户看到这种结果。
export function generateJson(
  provider: ProviderName,
  system: string,
  userContent: string,
  schema: object,
  temperature: number,
  env: Env
): Promise<unknown> {
  configureLlm(env);
  return withLlmSlot(env, async () => {
    if (provider === "deepseek") return deepseekGenerateJson(system, userContent, temperature, env);
    try {
      return await geminiGenerateJson(system, userContent, schema, temperature, env);
    } catch (error) {
      const appError = toAppError(error);
      if (appError.code === "gemini_rate_limited" && deepseekAvailable(env)) {
        notifyProviderSwitch({ at: "json", from: "gemini", to: "deepseek", reason: "gemini_rate_limited" });
        return deepseekGenerateJson(system, userContent, temperature, env);
      }
      throw appError;
    }
  });
}

async function* streamTextWithFailover(
  provider: ProviderName,
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): AsyncGenerator<string> {
  if (provider === "deepseek") {
    yield* deepseekStreamText(system, userContent, temperature, env);
    return;
  }
  let emitted = false;
  try {
    for await (const chunk of geminiStreamText(system, userContent, temperature, env)) {
      emitted = true;
      yield chunk;
    }
  } catch (error) {
    const appError = toAppError(error);
    // 仅在「尚未吐出任何 token」时切换，避免污染半段正文。
    if (!emitted && appError.code === "gemini_rate_limited" && deepseekAvailable(env)) {
      notifyProviderSwitch({ at: "stream-text", from: "gemini", to: "deepseek", reason: "gemini_rate_limited" });
      yield* deepseekStreamText(system, userContent, temperature, env);
      return;
    }
    throw appError;
  }
}

export function streamText(
  provider: ProviderName,
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): AsyncGenerator<string> {
  configureLlm(env);
  return streamWithLlmSlot(env, () => streamTextWithFailover(provider, system, userContent, temperature, env));
}

export async function generateFiveWOneH(
  provider: ProviderName,
  context: FiveWOneHContext,
  tone: ToneLevel,
  env: Env
): Promise<FiveWOneH> {
  configureLlm(env);
  return withLlmSlot(env, async () => {
    if (provider === "deepseek") return deepseekGenerateFiveWOneH(context, tone, env);
    try {
      return await geminiGenerateFiveWOneH(context, tone, env);
    } catch (error) {
      const appError = toAppError(error);
      if (appError.code === "gemini_rate_limited" && deepseekAvailable(env)) {
        notifyProviderSwitch({ at: "fivewoneh", from: "gemini", to: "deepseek", reason: "gemini_rate_limited" });
        return deepseekGenerateFiveWOneH(context, tone, env);
      }
      throw appError;
    }
  });
}
