import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore, makeStoredEvent } from "../services/context-store";
import { streamArticle, streamArticleFromYouTubeUrl } from "../services/gemini-rest";
import { assertRateLimit } from "../services/rate-limit";
import { normalizeRequirements } from "../services/requirement-normalizer";
import { parseSections } from "../services/section-parser";
import type { CaptionMode, TranscriptSource } from "../services/transcript";
import { parseVideoId, transcriptSourceLabel } from "../services/transcript";
import { resolveTranscript } from "../services/youtube";
import { createJobId } from "../utils/ids";
import { createStreamEventWriter } from "../utils/ndjson";
import { AppError, toAppError } from "../utils/errors";

type GenerateRequest = {
  youtubeUrl?: string;
  generationRequest?: string;
  captionMode?: CaptionMode;
};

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
        let transcriptSource: TranscriptSource;
        let transcriptLanguage = "unknown";

        try {
          const transcript = await resolveTranscript(youtubeUrl, captionMode, c.env);
          transcriptSource = transcript.source;
          transcriptLanguage = transcript.language;
          articleStream = streamArticle({ transcript, requirements: normalizedRequirements }, c.env);
        } catch (error) {
          const transcriptError = toAppError(error);
          if (!canFallbackToGeminiVideoUnderstanding(transcriptError, captionMode)) throw transcriptError;

          transcriptSource = geminiYouTubeFallbackSource(youtubeUrl, transcriptError);
          articleStream = streamArticleFromYouTubeUrl(
            {
              youtubeUrl,
              sourceLabel: transcriptSourceLabel(transcriptSource),
              requirements: normalizedRequirements,
              failureReason: transcriptError.message
            },
            c.env
          );
        }

        await contextStore.createJob({
          id: jobId,
          youtubeUrl,
          generationRequest,
          normalizedRequirements,
          captionMode,
          transcriptSource: transcriptSourceLabel(transcriptSource)
        });
        jobCreated = true;

        await emit("job", {
          status: "running",
          transport: "ndjson",
          mode: c.env.GEMINI_MODE === "real" ? "real" : "mock"
        });
        await emit("requirements", normalizedRequirements);
        await emit("status", {
          stage: "transcript",
          source: transcriptSource,
          language: transcriptLanguage,
          youtubeUrl,
          generationRequest
        });

        for await (const chunk of articleStream) {
          chars += chunk.length;
          markdown += chunk;
          await emit("delta", { text: chunk });

          if (chars > 120) {
            await contextStore.savePartial(jobId, markdown);
            await emit("checkpoint", { chars });
          }
        }

        const sections = parseSections(markdown);
        await contextStore.saveSections(jobId, sections);
        await contextStore.saveFinal(jobId, markdown);
        await emit("sections", {
          sections: sections.map((section) => ({
            id: section.id,
            idx: section.idx,
            title: section.title,
            level: section.level
          }))
        });
        await emit("done", { status: "completed", chars });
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

function geminiYouTubeFallbackSource(youtubeUrl: string, error: AppError): TranscriptSource {
  return {
    provider: "gemini",
    mode: "fallback",
    discovery: "youtube_url_video_understanding",
    transport: "gemini_api",
    videoId: parseVideoId(youtubeUrl) ?? "unknown",
    language: "unknown",
    isAutoGenerated: false,
    fetchedAt: new Date().toISOString(),
    warnings: [`caption_fetch_failed:${error.code}`, "not_original_transcript"]
  };
}

function canFallbackToGeminiVideoUnderstanding(error: AppError, captionMode: CaptionMode): boolean {
  if (captionMode === "fixture") return false;

  return (
    error.code === "no_caption" ||
    error.code === "captcha_or_blocked" ||
    error.code === "proxy_failed" ||
    error.code === "parse_failed" ||
    error.code === "stream_interrupted"
  );
}

function isCaptionMode(mode: unknown): mode is CaptionMode {
  return mode === "auto" || mode === "direct" || mode === "proxy" || mode === "fixture";
}
