import type { Env } from "../../env";
import { AppError, toAppError } from "../../utils/errors";
import { proxyAvailable } from "../proxy-client";
import { getCachedTranscript, putCachedTranscript } from "./cache";
import { fetchTimedTextListTranscript } from "./strategies/timedtext-list";
import { fetchWatchCaptionTracksTranscript } from "./strategies/watch-caption-tracks";
import { fetchProxyWatchCaptionTracksTranscript } from "./strategies/proxy-watch-caption-tracks";
import { fixtureTranscript } from "./strategies/fixture";
import type { CaptionMode, TranscriptResult } from "./types";
import { parseVideoId } from "./video-id";

export async function resolveTranscript(
  youtubeUrl: string,
  mode: CaptionMode,
  env: Env
): Promise<TranscriptResult> {
  const videoId = parseVideoId(youtubeUrl);
  if (!videoId) throw new AppError("invalid_url", "请输入有效的 YouTube 视频链接。");

  if (mode === "fixture") return fixtureTranscript(videoId);

  if (mode === "proxy") {
    if (!proxyAvailable(env)) {
      throw new AppError("proxy_unavailable", "代理未配置，请先设置 Webshare Worker secrets。");
    }
    return fetchProxyWatchCaptionTracksTranscript(videoId, env);
  }

  const cached = await getCachedTranscript(env, videoId);
  if (cached) return cached;

  const transcript = await resolveAutoOrDirectTranscript(videoId, mode, env);
  await putCachedTranscript(env, transcript);
  return transcript;
}

async function resolveAutoOrDirectTranscript(videoId: string, mode: CaptionMode, env: Env): Promise<TranscriptResult> {
  try {
    return await resolveDirectTranscript(videoId);
  } catch (error) {
    const appError = toAppError(error);
    if (mode === "auto" && proxyAvailable(env) && canRecoverWithProxy(appError)) {
      return fetchProxyWatchCaptionTracksTranscript(videoId, env);
    }
    throw appError;
  }
}

async function resolveDirectTranscript(videoId: string): Promise<TranscriptResult> {
  const failures: AppError[] = [];

  for (const strategy of [fetchTimedTextListTranscript, fetchWatchCaptionTracksTranscript]) {
    try {
      return await strategy(videoId);
    } catch (error) {
      const appError = toAppError(error);
      failures.push(appError);
      if (!canTryNextDirectStrategy(appError)) throw appError;
    }
  }

  throw failures.at(-1) ?? new AppError("no_caption", "该视频没有可用公开字幕。");
}

function canTryNextDirectStrategy(error: AppError): boolean {
  return error.code === "no_caption" || error.code === "parse_failed";
}

function canRecoverWithProxy(error: AppError): boolean {
  return error.code === "captcha_or_blocked" || error.code === "region_limited" || error.code === "stream_interrupted";
}
