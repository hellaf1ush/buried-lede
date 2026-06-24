import type { Env } from "../../env";
import { AppError, toAppError } from "../../utils/errors";
import { getCachedTranscript, putCachedTranscript } from "./cache";
import { externalServiceAvailable, fetchExternalServiceTranscript } from "./strategies/external-service";
import { fixtureTranscript } from "./strategies/fixture";
import type { CaptionMode, TranscriptProviderAttempt, TranscriptResult } from "./types";
import { parseVideoId } from "./video-id";

// 字幕解析只保留两条真正可用的路径：
//  - fixture：内置演示字幕（离线、稳定，保证 demo 必成）
//  - 外置香港服务：live 视频在 2026 唯一稳定的抓取方式（worker 自身的直连/代理/浏览器
//    策略因 PO token 强制化 + workerd startTls 失效已全部不可用，故移除以保持简洁）。
// auto 与 service 都走外置服务；auto 失败时由 generate 路由决定是否回退 Gemini 视频理解。
export async function resolveTranscript(
  youtubeUrl: string,
  mode: CaptionMode,
  env: Env,
  lang?: string
): Promise<TranscriptResult> {
  const videoId = parseVideoId(youtubeUrl);
  if (!videoId) throw new AppError("invalid_url", "请输入有效的 YouTube 视频链接。");

  if (mode === "fixture") return fixtureTranscript(videoId);

  // 统一走 KV 缓存：同一视频+语言 7 天内只抓一次，降低抓取频率与 bot 风控风险。
  const cached = await getCachedTranscript(env, videoId, lang);
  if (cached) return cached;

  if (!externalServiceAvailable(env)) {
    throw new AppError("proxy_unavailable", "外置字幕服务未配置（TRANSCRIPT_SERVICE_URL/TOKEN）。");
  }

  const attempts: TranscriptProviderAttempt[] = [];
  try {
    const transcript = await recordAttempt(attempts, () => fetchExternalServiceTranscript(videoId, env, lang));
    const withMeta = withAttempts(transcript, attempts);
    await putCachedTranscript(env, withMeta, lang);
    return withMeta;
  } catch (error) {
    throw withAttemptError(toAppError(error), attempts);
  }
}

async function recordAttempt(
  attempts: TranscriptProviderAttempt[],
  fn: () => Promise<TranscriptResult>
): Promise<TranscriptResult> {
  const attempt: TranscriptProviderAttempt = {
    id: "external_service",
    status: "failed",
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    costTier: "proxy"
  };
  attempts.push(attempt);

  try {
    const result = await fn();
    attempt.status = "success";
    attempt.endedAt = new Date().toISOString();
    return result;
  } catch (error) {
    const appError = toAppError(error);
    attempt.status = "failed";
    attempt.endedAt = new Date().toISOString();
    attempt.errorCode = appError.code;
    attempt.message = appError.message;
    throw appError;
  }
}

function withAttempts(transcript: TranscriptResult, attempts: TranscriptProviderAttempt[]): TranscriptResult {
  return {
    ...transcript,
    source: {
      ...transcript.source,
      attempts: attempts.map((attempt) => ({ ...attempt }))
    }
  };
}

function withAttemptError(error: AppError, attempts: TranscriptProviderAttempt[]): AppError {
  (error as AppError & { attempts?: TranscriptProviderAttempt[] }).attempts = attempts.map((attempt) => ({ ...attempt }));
  return error;
}
