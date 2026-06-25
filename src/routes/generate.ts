import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore, makeStoredEvent } from "../services/context-store";
import {
  isToneLevel,
  resolveProviderName,
  streamArticle,
  streamArticleFromYouTubeUrl,
  supportsVideoUnderstanding
} from "../services/llm";
import { assertDailyBudget, willCallRealApi } from "../services/llm/budget";
import { CHAPTER_FAILED_MARKER, estimateTokens, judgeArticle, runArticlePipeline, shouldUsePipeline } from "../services/llm/pipeline";
import { assertTurnstile } from "../services/turnstile";
import { assertRateLimit } from "../services/rate-limit";
import { normalizeRequirements } from "../services/requirement-normalizer";
import { parseSections } from "../services/section-parser";
import type { CaptionMode, TranscriptProviderAttempt } from "../services/transcript";
import { parseVideoId, resolveTranscript } from "../services/transcript";
import {
  externalServiceAvailable,
  fetchExternalServiceLanguages,
  fetchExternalServiceMetadata
} from "../services/transcript/strategies/external-service";
import { fixtureMetadata } from "../services/transcript/strategies/fixture";
import { profileContent, type ContentProfile } from "../services/llm/profile";
import { acquireSlot, releaseSlot } from "../services/concurrency";
import {
  sourceAuditLabel,
  transcriptAuditFromResult,
  videoUnderstandingAudit,
  type ContentSourceAudit
} from "../services/source-audit";
import { createJobId } from "../utils/ids";
import { createStreamEventWriter } from "../utils/ndjson";
import { toAppError } from "../utils/errors";

type GenerateRequest = {
  youtubeUrl?: string;
  generationRequest?: string;
  captionMode?: CaptionMode;
  provider?: string;
  tone?: string;
  lang?: string;
  outputLang?: string;
  mode?: string;
  forceMode?: string;
  turnstileToken?: string;
};

// 文章输出语言白名单（默认中文）。白名单而非自由文本：避免 lang 字段被当注入向量。
const SUPPORTED_OUTPUT_LANGS = ["中文", "English", "日本語", "한국어", "Español", "Français", "Deutsch"];
function resolveOutputLang(requested: string | undefined): string {
  const value = requested?.trim();
  return value && SUPPORTED_OUTPUT_LANGS.includes(value) ? value : "中文";
}

export const generateRoutes = new Hono<{ Bindings: Env }>();

generateRoutes.post("/generate", async (c) => {
  let input: GenerateRequest = {};

  try {
    input = await c.req.json<GenerateRequest>();
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  try {
    await assertRateLimit(c, "generate");
  } catch (error) {
    const appError = toAppError(error);
    return c.json(appError.toResponse(), 429);
  }

  // 人机验证（Turnstile）：配置了密钥才强制，挡脚本/爬虫刷免费额度。
  // 评测台用 X-Eval-Token=ADMIN_TOKEN 免验证（仅内部自动化，不对外）。
  const evalBypass = Boolean(c.env.ADMIN_TOKEN && c.req.header("X-Eval-Token") === c.env.ADMIN_TOKEN);
  if (!evalBypass) {
    try {
      await assertTurnstile(c.env, input.turnstileToken, c.req.header("CF-Connecting-IP"));
    } catch (error) {
      const appError = toAppError(error);
      return c.json(appError.toResponse(), appError.status === 403 ? 403 : 400);
    }
  }

  const provider = resolveProviderName(input.provider, c.env);
  const tone = isToneLevel(input.tone) ? input.tone : "balanced";
  const outputLang = resolveOutputLang(input.outputLang);
  // forceMode：评测台用，强制 oneshot(基线单次) / quick / deep，覆盖默认分流。
  const forceMode = input.forceMode === "oneshot" || input.forceMode === "quick" || input.forceMode === "deep" ? input.forceMode : null;
  const pipelineMode = forceMode === "deep" ? "deep" : forceMode === "quick" ? "quick" : input.mode === "deep" ? "deep" : "quick";

  // 每日额度上限：仅在会真实调用 LLM 时计数（gemini mock 模式不消耗）。
  if (willCallRealApi(provider, c.env)) {
    try {
      await assertDailyBudget(c.env, provider);
    } catch (error) {
      return c.json(toAppError(error).toResponse(), 429);
    }
  }

  // 全局并发上限（背压 L3）：保护下游 LLM/香港服务不被洪峰打挂。超限直接返回繁忙提示。
  const slot = willCallRealApi(provider, c.env) ? await acquireSlot(c.env) : { ok: true as const, inFlight: 0, max: 0, slotId: undefined };
  if (!slot.ok) {
    return c.json(
      {
        error: {
          code: "busy",
          message: `当前同时生成已达上限（${slot.max} 个），约有 ${Math.max(1, slot.inFlight - slot.max + 1)} 个请求在你前面，请稍后重试。`
        },
        inFlight: slot.inFlight,
        max: slot.max
      },
      503
    );
  }

  const jobId = createJobId();
  const youtubeUrl = input.youtubeUrl?.trim() || "https://www.youtube.com/watch?v=xRh2sVcNXQ8";
  const generationRequest = input.generationRequest?.trim() || "默认深度商业杂志风格";
  const captionMode = isCaptionMode(input.captionMode) ? input.captionMode : "fixture";

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const events = createStreamEventWriter(controller, jobId);
      const contextStore = createContextStore(c.env);
      let chars = 0;
      let markdown = "";
      let jobCreated = false;

      const emit = async (type: Parameters<typeof events.write>[0], payload: Record<string, unknown>) => {
        const seq = events.write(type, payload);
        await contextStore.appendEvent(makeStoredEvent(jobId, seq, type, payload));
      };

      try {
        const normalizedRequirements = await normalizeRequirements(generationRequest, c.env);
        let articleStream: AsyncGenerator<string>;
        let sourceAudit: ContentSourceAudit;
        let transcriptPreview: string | null = null;
        let profileView: ContentProfile | null = null;

        try {
          const transcript = await resolveTranscript(youtubeUrl, captionMode, c.env, input.lang?.trim() || undefined);
          sourceAudit = transcriptAuditFromResult(transcript);
          transcriptPreview = transcript.text;
          // 长字幕 + 真实 LLM → 走多阶段管线（含内容画像 + 章节对齐 + 排版决策）；
          // 短字幕 / mock 模式 → 单次生成。forceMode(评测台) 可强制 oneshot/quick/deep。
          const usePipeline =
            forceMode === "oneshot"
              ? false
              : willCallRealApi(provider, c.env) && (forceMode === "quick" || forceMode === "deep" || shouldUsePipeline(transcript));
          if (usePipeline) {
            // 取视频 metadata（description + 章节）；非致命，拿不到就走无章节兜底。
            // 示例字幕（fixture）用内置 metadata（含真实章节）→ 离线也能走章节对齐两级输出。
            let metadata = null;
            try {
              if (captionMode === "fixture") metadata = fixtureMetadata();
              else if (externalServiceAvailable(c.env)) metadata = await fetchExternalServiceMetadata(transcript.videoId, c.env);
            } catch {
              /* metadata 失败不影响生成 */
            }
            // 内容画像：决定排版（对话/报告）+ 说话人归属（客观门控、安全兜底）。
            const profile = await profileContent(
              {
                title: metadata?.title ?? transcript.title ?? null,
                description: metadata?.description ?? "",
                chapters: metadata?.chapters ?? [],
                transcriptSample: transcript.text,
                provider
              },
              c.env
            );
            profileView = profile;
            articleStream = runArticlePipeline(
              { transcript, requirements: normalizedRequirements, provider, tone, mode: pipelineMode, outputLang, profile },
              c.env,
              (stage) => events.write("stage", stage)
            );
          } else {
            articleStream = streamArticle(provider, { transcript, requirements: normalizedRequirements, tone, outputLang }, c.env);
          }
        } catch (error) {
          const transcriptError = toAppError(error);
          // 视频理解兜底是 Gemini 专属；DeepSeek 不支持，字幕失败则直接抛错。
          if (!supportsVideoUnderstanding(provider) || !canFallbackToGeminiVideoUnderstanding(transcriptError, captionMode)) {
            throw transcriptError;
          }

          sourceAudit = videoUnderstandingAudit({
            youtubeUrl,
            requestedCaptionMode: captionMode,
            errorCode: transcriptError.code,
            message: transcriptError.message,
            attempts: (transcriptError as typeof transcriptError & { attempts?: TranscriptProviderAttempt[] }).attempts
          });
          articleStream = streamArticleFromYouTubeUrl(
            {
              youtubeUrl,
              sourceLabel: sourceAuditLabel(sourceAudit),
              requirements: normalizedRequirements,
              failureReason: transcriptError.message,
              tone,
              outputLang
            },
            c.env
          );
        }

        const usedModel =
          provider === "deepseek"
            ? "deepseek-chat"
            : c.env.GEMINI_MODE === "real"
              ? "gemini-2.5-flash"
              : "gemini-2.5-flash (mock)";
        const jobTitle = "title" in sourceAudit ? (sourceAudit.title ?? undefined) : undefined;

        await contextStore.createJob({
          id: jobId,
          youtubeUrl,
          generationRequest,
          normalizedRequirements,
          captionMode,
          transcriptSource: sourceAuditLabel(sourceAudit),
          title: jobTitle,
          model: usedModel
        });
        jobCreated = true;

        await emit("job", {
          status: "running",
          transport: "ndjson",
          provider,
          tone,
          outputLang,
          pipelineMode,
          mode: provider === "gemini" && c.env.GEMINI_MODE !== "real" ? "mock" : "real"
        });
        await emit("requirements", normalizedRequirements);
        await emit("status", {
          stage: "source",
          sourceAudit,
          transcriptPreview,
          transcriptChars: transcriptPreview ? transcriptPreview.length : null,
          transcriptTokens: transcriptPreview ? estimateTokens(transcriptPreview) : null,
          profile: profileView
            ? {
                contentType: profileView.contentType,
                format: profileView.format,
                guestName: profileView.guestName,
                participants: profileView.participants,
                chapterCount: profileView.chapters.length,
                reason: profileView.reason
              }
            : null,
          youtubeUrl,
          generationRequest
        });

        // delta 只推流给前端，不逐条写 D1（否则每个 token 都阻塞在一次数据库写入上，流式会一字一顿）。
        // partial 落库节流：每累积约 2500 字才存一次，用于断点恢复。
        let lastSavedChars = 0;
        for await (const chunk of articleStream) {
          chars += chunk.length;
          markdown += chunk;
          events.write("delta", { text: chunk });

          if (chars - lastSavedChars >= 2500) {
            lastSavedChars = chars;
            await contextStore.savePartial(jobId, markdown);
            events.write("checkpoint", { chars });
          }
        }

        const sections = parseSections(markdown);
        await contextStore.saveSections(jobId, sections);
        await contextStore.saveFinal(jobId, markdown);
        // 具名说话人（仅单嘉宾高置信）→ 供 5W1H 的 Who 安全门控。
        if (profileView?.guestName) await contextStore.saveSpeaker(jobId, profileView.guestName);

        // 标题以「文章自身的标题」为准（模型生成的自然语言标题），而非视频原标题。
        const articleTitle = extractArticleTitle(markdown);
        if (articleTitle) await contextStore.updateJobTitle(jobId, articleTitle);

        await emit("sections", {
          sections: sections.map((section) => ({
            id: section.id,
            idx: section.idx,
            title: section.title,
            level: section.level
          }))
        });
        // 自检打分（LLM-judge）：仅真实生成时；失败不阻塞主流程。
        if (willCallRealApi(provider, c.env) && markdown.trim()) {
          try {
            events.write("stage", { stage: "judge" });
            const score = await judgeArticle(markdown, normalizedRequirements, provider, c.env);
            await emit("score", score as unknown as Record<string, unknown>);
          } catch {
            /* 评审失败不影响文章 */
          }
        }

        // 降级感知：正文里含失败标记 → 告诉前端「部分章节失败」，可弹提示/引导重试（不再静默）。
        const failedSections = markdown.split(CHAPTER_FAILED_MARKER).length - 1;
        await emit("done", { status: "completed", chars, articleTitle, degraded: failedSections > 0, failedSections });
      } catch (error) {
        const appError = toAppError(error);
        if (jobCreated) {
          await contextStore.markFailed(jobId, appError.code, appError.message, markdown);
          await emit("error", {
            code: appError.code,
            message: appError.message
          });
        } else {
          events.write("error", {
            code: appError.code,
            message: appError.message
          });
        }
      } finally {
        await releaseSlot(c.env, slot.slotId); // 释放并发槽位
        controller.close();
      }
    }
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no"
    }
  });
});

// 阶段一：查询某视频的可用字幕语言（供前端选择）。带轻量限流，不需鉴权（只读元数据）。
generateRoutes.get("/transcript/languages", async (c) => {
  const v = c.req.query("v")?.trim();
  if (!v || !parseVideoId(v)) return c.json({ error: { code: "invalid_url", message: "请输入有效的 YouTube 链接。" } }, 400);
  if (!externalServiceAvailable(c.env)) {
    return c.json({ error: { code: "service_unavailable", message: "外置字幕服务未配置。" } }, 503);
  }

  try {
    await assertRateLimit(c, "generate");
  } catch (error) {
    return c.json(toAppError(error).toResponse(), 429);
  }

  try {
    const result = await fetchExternalServiceLanguages(parseVideoId(v)!, c.env);
    return c.json({ ok: true, ...result });
  } catch (error) {
    const appError = toAppError(error);
    return c.json({ ok: false, error: appError.toResponse().error }, appError.status === 404 ? 404 : 502);
  }
});

function canFallbackToGeminiVideoUnderstanding(error: ReturnType<typeof toAppError>, captionMode: CaptionMode): boolean {
  if (captionMode === "fixture") return false;

  return (
    error.code === "no_caption" ||
    error.code === "captcha_or_blocked" ||
    error.code === "login_required" ||
    error.code === "proxy_failed" ||
    error.code === "browser_unavailable" ||
    error.code === "browser_session_missing" ||
    error.code === "browser_session_expired" ||
    error.code === "browser_login_challenge" ||
    error.code === "browser_timeout" ||
    error.code === "parse_failed" ||
    error.code === "stream_interrupted"
  );
}

function isCaptionMode(mode: unknown): mode is CaptionMode {
  return mode === "auto" || mode === "service" || mode === "fixture";
}

// 从生成的 Markdown 里取「文章标题」：优先一级 #，其次二级 ##，再次首个非空行。
function extractArticleTitle(markdown: string): string | null {
  const h1 = markdown.match(/^\s*#\s+(.+?)\s*$/m);
  if (h1) return clampTitle(h1[1]);
  const h2 = markdown.match(/^\s*##\s+(.+?)\s*$/m);
  if (h2) return clampTitle(h2[1]);
  const firstLine = markdown.split("\n").map((line) => line.trim()).find(Boolean);
  return firstLine ? clampTitle(firstLine) : null;
}

function clampTitle(raw: string): string {
  const cleaned = raw.replace(/[#*`>_]/g, "").replace(/\s+/g, " ").trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned;
}
