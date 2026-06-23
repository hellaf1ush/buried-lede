import type { Env } from "../env";
import type { FiveWOneH } from "../schemas/five-w-one-h";
import type { GenerationRequirements } from "../schemas/generation-requirements";
import { AppError } from "../utils/errors";
import type { TranscriptResult } from "./transcript";
import { transcriptSourceLabel } from "./transcript";

export type ArticleInput = {
  transcript: TranscriptResult;
  requirements: GenerationRequirements;
};

export type YouTubeVideoArticleInput = {
  youtubeUrl: string;
  sourceLabel: string;
  requirements: GenerationRequirements;
  failureReason: string;
};

export async function* streamArticle(input: ArticleInput, env: Env): AsyncGenerator<string> {
  if (env.GEMINI_MODE !== "real") {
    yield* mockArticle(input);
    return;
  }

  if (!env.GEMINI_API_KEY) {
    throw new AppError("invalid_request", "GEMINI_API_KEY 未配置。", 500);
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ text: buildArticlePrompt(input) }]
          }
        ]
      })
    }
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "Gemini 流式响应失败。", 502);

  yield* streamGeminiSseText(response);
}

export async function* streamArticleFromYouTubeUrl(
  input: YouTubeVideoArticleInput,
  env: Env
): AsyncGenerator<string> {
  if (env.GEMINI_MODE !== "real") {
    yield* mockVideoUnderstandingArticle(input);
    return;
  }

  if (!env.GEMINI_API_KEY) {
    throw new AppError("invalid_request", "GEMINI_API_KEY 未配置。", 500);
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: buildYouTubeUrlFallbackPrompt(input) },
              {
                file_data: {
                  file_uri: input.youtubeUrl
                }
              }
            ]
          }
        ]
      })
    }
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok || !response.body) throw new AppError("stream_interrupted", "Gemini YouTube 视频理解流式响应失败。", 502);

  yield* streamGeminiSseText(response);
}

async function* streamGeminiSseText(response: Response): AsyncGenerator<string> {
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
      const json = JSON.parse(data) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
      if (text) yield text;
    }
  }
}

export async function generateFiveWOneH(
  context: { articleMarkdown: string; sectionMarkdown: string; sectionTitle: string },
  env: Env
): Promise<FiveWOneH> {
  if (env.GEMINI_MODE !== "real") {
    return {
      who: "Mark",
      what: "AI 行业的收入增长、商业模式、推理成本下降和产品化路径。",
      when: "当前 AI 商业化早期，以及未来十年。",
      where: "消费者 AI、企业 AI、云服务和数据中心基础设施领域。",
      why: "AI 可以依托现有互联网快速触达用户，并为个人和企业创造效率与收入价值。",
      how: "通过订阅、企业 token 计费和基于业务价值的定价获得收入，同时借助算力供给改善降低单位成本。"
    };
  }

  if (!env.GEMINI_API_KEY) {
    throw new AppError("invalid_request", "GEMINI_API_KEY 未配置。", 500);
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        generationConfig: {
          responseMimeType: "application/json"
        },
        contents: [
          {
            role: "user",
            parts: [{ text: buildFiveWOneHPrompt(context) }]
          }
        ]
      })
    }
  );

  if (response.status === 429) throw new AppError("gemini_rate_limited", "Gemini 免费额度暂时受限。", 429);
  if (!response.ok) throw new AppError("stream_interrupted", "Gemini 5W1H 生成失败。", 502);

  const json = (await response.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
  if (!text) throw new AppError("stream_interrupted", "Gemini 5W1H 返回为空。", 502);

  return JSON.parse(stripJsonFence(text)) as FiveWOneH;
}

function buildArticlePrompt(input: ArticleInput): string {
  return [
    "请基于字幕写一篇中文视频对话内容文章。",
    "必须使用 Markdown，章节标题使用 ##，不要编造字幕以外事实。",
    `任务类型：${input.requirements.taskType}`,
    `输出风格：${input.requirements.style}`,
    `目标受众：${input.requirements.audience}`,
    `约束：${input.requirements.constraints.join("；") || "无"}`,
    "<transcript>",
    input.transcript.text,
    "</transcript>"
  ].join("\n");
}

function buildYouTubeUrlFallbackPrompt(input: YouTubeVideoArticleInput): string {
  return [
    "请基于提供的 YouTube 视频内容，生成一篇中文视频对话内容文章。",
    "这是字幕抓取失败后的 Gemini YouTube URL 视频理解兜底，不要声称已获取原始字幕。",
    `字幕抓取失败原因：${input.failureReason}`,
    "必须使用 Markdown，章节标题使用 ##。",
    "只基于视频可理解内容写作，不要编造视频之外的事实。",
    `任务类型：${input.requirements.taskType}`,
    `输出风格：${input.requirements.style}`,
    `目标受众：${input.requirements.audience}`,
    `约束：${input.requirements.constraints.join("；") || "无"}`,
    `来源标记：${input.sourceLabel}`
  ].join("\n");
}

async function* mockArticle(input: ArticleInput): AsyncGenerator<string> {
  const sourceNote = `字幕来源：${transcriptSourceLabel(input.transcript.source)}，目标读者：${input.requirements.audience}`;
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

function buildFiveWOneHPrompt(context: {
  articleMarkdown: string;
  sectionMarkdown: string;
  sectionTitle: string;
}): string {
  return [
    "请基于整篇文章上下文和当前章节，生成章节级 5W1H 总结。",
    "只输出 JSON，不要输出 Markdown，不要添加解释。",
    "JSON 字段必须是 who, what, when, where, why, how，值必须是中文字符串。",
    `<article>${context.articleMarkdown.slice(0, 12000)}</article>`,
    `<sectionTitle>${context.sectionTitle}</sectionTitle>`,
    `<section>${context.sectionMarkdown}</section>`
  ].join("\n");
}

function stripJsonFence(value: string): string {
  return value.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
}
