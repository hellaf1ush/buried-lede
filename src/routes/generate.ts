import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore, makeStoredEvent } from "../services/context-store";
import {
  generateFiveWOneH,
  isToneLevel,
  resolveProviderName,
  streamArticle,
  streamArticleFromYouTubeUrl,
  supportsVideoUnderstanding
} from "../services/llm";
import { FiveWOneHSchema } from "../schemas/five-w-one-h";
import { assertDailyBudget, willCallRealApi } from "../services/llm/budget";
import { CHAPTER_FAILED_MARKER, estimateTokens, judgeArticle, mapPool, runArticlePipeline, shouldUsePipeline } from "../services/llm/pipeline";
import { withProviderSwitchTracker, type ProviderName, type ProviderSwitchInfo } from "../services/llm";
import { probeCapacity } from "../services/capacity";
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
import { fixtureMetadata, fixtureVideoId } from "../services/transcript/strategies/fixture";
import { profileContent, type ContentProfile } from "../services/llm/profile";
import { admitWithQueue, refreshSlot, releaseSlot } from "../services/concurrency";
import {
  sourceAuditLabel,
  transcriptAuditFromResult,
  videoUnderstandingAudit,
  type ContentSourceAudit
} from "../services/source-audit";
import { createJobId } from "../utils/ids";
import { createStreamEventWriter } from "../utils/ndjson";
import { toAppError } from "../utils/errors";
import { checkAdminToken } from "../utils/auth";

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
  const evalBypass = checkAdminToken(c.env.ADMIN_TOKEN, c.req.header("X-Eval-Token"));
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

  // 并发准入改到流内做（饱和才排队）：把等待放进 NDJSON 流，实时推「排队中第 N 位 预计 X」，
  // 用户可感知；只在全局并发打满时排队，普通任务立即放行（见 admitWithQueue）。
  const jobId = createJobId();
  const captionMode = isCaptionMode(input.captionMode) ? input.captionMode : "fixture";
  const DEMO_URL = `https://www.youtube.com/watch?v=${fixtureVideoId}`;
  // 示例字幕只内置了演示视频：选 fixture 就锁定到该视频，避免「fixture + 任意 URL → no_caption」报错。
  const youtubeUrl = captionMode === "fixture" ? DEMO_URL : input.youtubeUrl?.trim() || DEMO_URL;
  const generationRequest = input.generationRequest?.trim() || "默认深度商业杂志风格";

  // 后端兜底校验（防绕过前端）：非 fixture 必须能解析出合法 YouTube 视频 ID，否则不浪费配额、直接拒。
  if (captionMode !== "fixture" && !parseVideoId(youtubeUrl)) {
    return c.json({ error: { code: "invalid_request", message: "无效的 YouTube 链接，请检查后重试（或选『示例字幕』）。" } }, 400);
  }

  let slotId: string | undefined; // 提到流外：start 申请、finally 释放、cancel（客户端断开）也能立刻释放
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const events = createStreamEventWriter(controller, jobId);
      const contextStore = createContextStore(c.env);
      let chars = 0;
      let markdown = "";
      let jobCreated = false;
      let actualProvider: ProviderName = provider; // 起始 = 用户选；发生静默切换后会被改写，最终随 done 下发。
      const switchHistory: ProviderSwitchInfo[] = [];

      const emit = async (type: Parameters<typeof events.write>[0], payload: Record<string, unknown>) => {
        const seq = events.write(type, payload);
        await contextStore.appendEvent(makeStoredEvent(jobId, seq, type, payload));
      };

      // 降级透明化：LLM 层任意 fallback 触发 → 立刻 emit provider_switched + 累积。
      // 用 AsyncLocalStorage 注入，整段生成核心都在它的作用域内（无须改任何 LLM 函数签名）。
      const onProviderSwitch = (info: ProviderSwitchInfo) => {
        switchHistory.push(info);
        actualProvider = info.to;
        // emit 是 async，但 LLM 内部回调不能 await——投递到 microtask 队列，错误吞掉不影响主流程。
        Promise.resolve(emit("provider_switched", { ...info, actualProvider })).catch(() => undefined);
      };

      const runWithTracker = <T>(fn: () => Promise<T>): Promise<T> => withProviderSwitchTracker(onProviderSwitch, fn);

      try {
        await runWithTracker(async () => {
        // 并发准入（饱和才排队）：没满立即过；满了在流里推「排队中第 N 位 · 预计 X」，等到空位再继续。
        if (willCallRealApi(provider, c.env)) {
          const admitted = await admitWithQueue(c.env, (info) => events.write("queue", info));
          if (!admitted.ok) {
            await emit("error", { code: "busy", message: "当前排队人数过多或等待超时，请稍后再试。" });
            controller.close();
            return;
          }
          slotId = admitted.slotId;
        }

        // 立即把 UI 从「鉴权校验」推进到「拉取字幕」：抓字幕（外置服务/解析）可能耗时数秒，
        // 在此之前不发任何事件会让前端一直停在第 0 步、误以为鉴权很慢。stream-only（不落 D1）。
        events.write("status", { stage: "fetch" });

        const normalizedRequirements = await normalizeRequirements(generationRequest, c.env);
        let articleStream: AsyncGenerator<string>;
        let sourceAudit: ContentSourceAudit;
        let transcriptPreview: string | null = null;
        let profileView: ContentProfile | null = null;
        // 视频信息（标题/频道/时长/简介）：先从来源审计取底，拿到 metadata 再补全——供历史/控制台右侧展示。
        let videoInfo: { title: string | null; channel: string | null; durationSeconds: number | null; description: string } = {
          title: null,
          channel: null,
          durationSeconds: null,
          description: ""
        };

        try {
          const transcript = await resolveTranscript(youtubeUrl, captionMode, c.env, input.lang?.trim() || undefined);
          sourceAudit = transcriptAuditFromResult(transcript);
          transcriptPreview = transcript.text;
          if ("title" in sourceAudit) videoInfo.title = sourceAudit.title ?? null;
          if ("stats" in sourceAudit) videoInfo.durationSeconds = sourceAudit.stats.durationSeconds ?? null;
          // 字幕一就绪（命中缓存时几乎瞬时）就把 UI 推进到「理解要求」——后面的内容画像/蒸馏是 LLM 调用，
          // 不该还挂在「拉取字幕」上让人误以为在抓字幕。stream-only（不落 D1），最终 status 再带上 profile。
          events.write("status", {
            stage: "source",
            sourceAudit,
            transcriptPreview,
            transcriptChars: transcriptPreview.length,
            transcriptTokens: estimateTokens(transcriptPreview),
            profile: null,
            youtubeUrl,
            generationRequest
          });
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
            if (metadata) {
              videoInfo = {
                title: metadata.title ?? videoInfo.title,
                channel: metadata.channel ?? metadata.uploader ?? videoInfo.channel,
                durationSeconds: metadata.durationSeconds ?? videoInfo.durationSeconds,
                description: metadata.description ?? ""
              };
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
            // 续传钩子：规划完成 + 每章完成都把 ResumePlan 落库（含来源审计/画像，供 resume 回显侧栏）。
            const compactProfile = {
              contentType: profile.contentType,
              format: profile.format,
              guestName: profile.guestName,
              participants: profile.participants,
              chapterCount: profile.chapters.length,
              reason: profile.reason
            };
            articleStream = runArticlePipeline(
              { transcript, requirements: normalizedRequirements, provider, tone, mode: pipelineMode, outputLang, profile },
              c.env,
              (stage) => events.write("stage", stage),
              {
                onPlan: async (plan) => {
                  plan.sourceAudit = sourceAudit;
                  plan.profileView = compactProfile;
                  await contextStore.saveResumePlan(jobId, plan);
                },
                onItem: async (_i, _item, plan) => contextStore.saveResumePlan(jobId, plan)
              }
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

        // 起始 usedModel = 用户选择；emit score 时再用 actualProvider 重算（包含降级后真值）。
        const usedModel =
          provider === "deepseek" ? "deepseek-chat" : c.env.GEMINI_MODE === "real" ? "Gemini" : "gemini (mock)";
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

        // 存一份 job-meta（截断字幕 + 来源审计 + 视频信息）→ 历史/控制台右侧复刻工作台面板（非致命）。
        try {
          await contextStore.saveJobMeta(jobId, { transcriptPreview: transcriptPreview ?? "", sourceAudit, videoInfo });
          // 存原始参数（已过 Turnstile）→ 供「Gemini 慢 → 切 DeepSeek」在计划未就绪时整篇换 provider 重生成。
          await contextStore.saveGenParams(jobId, {
            youtubeUrl,
            generationRequest,
            captionMode,
            tone,
            outputLang,
            mode: input.mode,
            lang: input.lang
          });
        } catch {
          /* meta 落库失败不影响生成 */
        }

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
          videoInfo, // 视频信息（标题/频道/时长/简介）→ 生成结果页右侧也能展示，与历史/控制台一致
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
            refreshSlot(c.env, slotId); // 心跳续期：证明生成还活着，槽位不被短 TTL 回收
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
            // 透明化自检模型来源（含跨 provider 互备：gemini 没额度会自动用 deepseek 评）。
            // 自检文案随实际 provider；发生过降级时显示真值（不再误导成「多模型自动择优」）。
            const scoreModel = actualProvider === "deepseek" ? "deepseek-chat" : c.env.GEMINI_MODE === "real" ? "Gemini" : "gemini (mock)";
            await emit("score", { ...score, model: scoreModel } as unknown as Record<string, unknown>);
          } catch {
            /* 评审失败不影响文章 */
          }
        }

        // 降级感知：正文里含失败标记 → 告诉前端「部分章节失败」，可弹提示/引导重试（不再静默）。
        const failedSections = markdown.split(CHAPTER_FAILED_MARKER).length - 1;
        // actualProvider：发生过静默切换则=新 provider；否则=用户选的。switchCount 让前端能区分「这次没切」vs「切了 N 次」。
        await emit("done", { status: "completed", chars, articleTitle, degraded: failedSections > 0, failedSections, actualProvider, providerSwitchCount: switchHistory.length });

        // 报告完成后，用同一 provider **预生成全部章节 5W1H**（存库 + 边生成边下推）——
        // 用户点击即时展示、刷新/历史/控制台也带着，不再点一次等一次。在 done 之后做，不挡用户先读正文。
        if (willCallRealApi(provider, c.env) && markdown.trim() && sections.length) {
          // 自适应扇出：不再一次性 Promise.all 并发 N 个章节（会拉高内存峰值 + 撞 6 连接硬限），
          // 改用 probeCapacity 推导的有界并发池——快环境多并发、受限环境收住，稳不挂。
          await mapPool(sections, probeCapacity(c.env).fanoutConcurrency, async (section) => {
            try {
              let summary = await contextStore.getSummary(jobId, section.id);
              if (!summary) {
                const summaryCtx = await contextStore.getSummaryContext(jobId, section.id);
                if (!summaryCtx) return;
                summary = FiveWOneHSchema.parse(await generateFiveWOneH(provider, summaryCtx, tone, c.env));
                await contextStore.saveSummary(jobId, section.id, summary);
              }
              events.write("summary", { sectionId: section.id, summary });
            } catch {
              /* 单章 5W1H 失败不影响其它章节；用户仍可点击时按需重试 */
            }
          });
        }
        }); // 闭合 runWithTracker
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
        await releaseSlot(c.env, slotId); // 释放并发槽位（让队首晋升）
        try {
          controller.close();
        } catch {
          /* 已被 cancel 关闭 */
        }
      }
    },
    async cancel() {
      // 客户端断开：立刻释放槽位让队首晋升，不必等 6min TTL（抗「开连接占坑」式滥用）。
      // 正在跑的生成会在下次 enqueue 到已关闭 controller 时抛错 → 自行停止，不浪费算力。
      await releaseSlot(c.env, slotId);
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
