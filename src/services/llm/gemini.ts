import type { Env } from "../../env";
import type { FiveWOneH } from "../../schemas/five-w-one-h";
import { AppError } from "../../utils/errors";
import { fetchGeminiWithKeyPool } from "../gemini-key-pool";
import { sourceAuditLabel, transcriptAuditFromResult } from "../source-audit";
import {
  buildArticleUserContent,
  buildFallbackUserContent,
  buildFiveWOneHUserContent,
  FIVE_W_ONE_H_SCHEMA,
  SYSTEM_5W1H,
  SYSTEM_ARTICLE,
  SYSTEM_FALLBACK,
  temperatureFor,
  type ArticleInput,
  type FiveWOneHContext,
  type YouTubeVideoArticleInput
} from "./prompts";

// 模型已不再硬编码在 URL 里：由 gemini-key-pool 的多模型池按优先级 + 冷却择优（见 fetchGeminiWithKeyPool）。
export async function* geminiStreamArticle(input: ArticleInput, env: Env): AsyncGenerator<string> {
  if (env.GEMINI_MODE !== "real") {
    yield* mockArticle(input);
    return;
  }

  const response = await fetchGeminiWithKeyPool(
    {
      endpoint: "stream",
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_ARTICLE }] },
          generationConfig: { temperature: temperatureFor("gemini", input.tone) },
          contents: [{ role: "user", parts: [{ text: buildArticleUserContent(input) }] }]
        })
      }
    },
    env
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "Gemini 流式响应失败。", 502);

  yield* streamGeminiSseText(response);
}

export async function* geminiStreamArticleFromYouTubeUrl(
  input: YouTubeVideoArticleInput,
  env: Env
): AsyncGenerator<string> {
  if (env.GEMINI_MODE !== "real") {
    yield* mockVideoUnderstandingArticle(input);
    return;
  }

  const response = await fetchGeminiWithKeyPool(
    {
      endpoint: "stream",
      model: "gemini-2.5-flash", // 视频理解需固定到支持视频的模型，不走多模型池
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_FALLBACK }] },
          generationConfig: { temperature: temperatureFor("gemini", input.tone) },
          contents: [
            {
              role: "user",
              parts: [{ text: buildFallbackUserContent(input) }, { file_data: { file_uri: input.youtubeUrl } }]
            }
          ]
        })
      }
    },
    env
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "Gemini YouTube 视频理解流式响应失败。", 502);

  yield* streamGeminiSseText(response);
}

export async function geminiGenerateFiveWOneH(context: FiveWOneHContext, tone: string, env: Env): Promise<FiveWOneH> {
  if (env.GEMINI_MODE !== "real") return mockFiveWOneH();

  const response = await fetchGeminiWithKeyPool(
    {
      endpoint: "generate",
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_5W1H }] },
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: FIVE_W_ONE_H_SCHEMA,
            temperature: temperatureFor("gemini", tone as never)
          },
          contents: [{ role: "user", parts: [{ text: buildFiveWOneHUserContent(context) }] }]
        })
      }
    },
    env
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok) throw new AppError("stream_interrupted", "Gemini 5W1H 生成失败。", 502);

  const json = (await response.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
  if (!text) throw new AppError("stream_interrupted", "Gemini 5W1H 返回为空。", 502);
  return JSON.parse(stripJsonFence(text)) as FiveWOneH;
}

// ——— 通用原语：长文管线各阶段用 ———

export async function geminiGenerateJson(
  system: string,
  userContent: string,
  schema: object,
  temperature: number,
  env: Env
): Promise<unknown> {
  const response = await fetchGeminiWithKeyPool(
    {
      endpoint: "generate",
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature },
          contents: [{ role: "user", parts: [{ text: userContent }] }]
        })
      }
    },
    env
  );
  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok) throw new AppError("stream_interrupted", "Gemini 结构化生成失败。", 502);

  const json = (await response.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
  if (!text) throw new AppError("stream_interrupted", "Gemini 结构化返回为空。", 502);
  return JSON.parse(stripJsonFence(text));
}

export async function* geminiStreamText(
  system: string,
  userContent: string,
  temperature: number,
  env: Env
): AsyncGenerator<string> {
  const response = await fetchGeminiWithKeyPool(
    {
      endpoint: "stream",
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          generationConfig: { temperature },
          contents: [{ role: "user", parts: [{ text: userContent }] }]
        })
      }
    },
    env
  );
  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "Gemini 流式响应失败。", 502);
  yield* streamGeminiSseText(response);
}

async function* streamGeminiSseText(response: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = response.body!.getReader();

  try {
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
        const json = JSON.parse(data) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
        if (text) yield text;
      }
    }
  } finally {
    // 关键：上游 break（单章超硬上限）/异常会 .return() 本生成器——必须 cancel reader，
    // 否则 SSE 缓冲 + 流锁泄漏，长视频/并发下累积撞 128MB（exceededResources）。
    await reader.cancel().catch(() => {});
  }
}

function stripJsonFence(value: string): string {
  return value.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
}

function mockFiveWOneH(): FiveWOneH {
  return {
    who: "Mark",
    what: "AI 行业的收入增长、商业模式、推理成本下降和产品化路径。",
    when: "当前 AI 商业化早期，以及未来十年。",
    where: "消费者 AI、企业 AI、云服务和数据中心基础设施领域。",
    why: "AI 可以依托现有互联网快速触达用户，并为个人和企业创造效率与收入价值。",
    how: "通过订阅、企业 token 计费和基于业务价值的定价获得收入，同时借助算力供给改善降低单位成本。"
  };
}

async function* mockArticle(input: ArticleInput): AsyncGenerator<string> {
  const sourceNote = `内容来源：${sourceAuditLabel(transcriptAuditFromResult(input.transcript))}，目标读者：${input.requirements.audience}`;
  const chunks = [
    "# 对话安德森：AI 革命的万亿美金之问\n\n",
    `${sourceNote}。\n\n`,
    "## 智能经济：收入爆发与成本塌陷\n\n",
    "对话首先讨论 AI 产品如何从消费者订阅进入企业工作流。收入增长不是单点爆发，而是由更低的推理成本、更快的产品分发和更明确的业务价值共同推动。\n\n",
    "## 基础设施：算力、数据中心与需求循环\n\n",
    "当模型能力提升、GPU 供给扩大、单位 token 成本下降时，新的使用场景会被打开。需求并不会因为成本下降而消失，反而可能因为可负担而继续扩大。\n\n",
    "## 产品判断：把复杂能力变成可用工具\n\n",
    "真正重要的不是把 AI 能力摆在页面上，而是把它嵌入用户已经理解的任务中。好的 AI 产品应当让用户更快看见结构、结论和下一步行动。\n"
  ];
  for (const chunk of chunks) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    yield chunk;
  }
}

async function* mockVideoUnderstandingArticle(input: YouTubeVideoArticleInput): AsyncGenerator<string> {
  const chunks = [
    "# Gemini 视频理解兜底：公开视频内容文章\n\n",
    `来源：${input.sourceLabel}。字幕抓取失败原因：${input.failureReason}。\n\n`,
    "## 视频理解兜底说明\n\n",
    "当前视频没有可用公开字幕轨道，系统改用 Gemini YouTube URL 视频理解能力生成文章。该结果不是原始字幕转写，因此页面会明确标注来源。\n\n",
    "## 内容生成\n\n",
    "在真实 Gemini 模式下，这里会基于 YouTube 视频内容流式生成中文文章，并继续支持章节和 5W1H 后续处理。\n"
  ];
  for (const chunk of chunks) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    yield chunk;
  }
}
