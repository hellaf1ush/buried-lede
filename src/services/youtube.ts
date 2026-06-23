import type { Env } from "../env";
import { sampleTranscript } from "../fixtures/xRh2sVcNXQ8";
import { AppError } from "../utils/errors";
import { proxyAvailable } from "./proxy-client";
import type { CaptionMode, TranscriptResult, TranscriptSegment } from "./transcript";

const fixtureVideoId = sampleTranscript.videoId;

export function parseVideoId(input: string): string | null {
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/^www\./, "");

    if (host === "youtu.be") return normalizeVideoId(url.pathname.slice(1));
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (url.pathname === "/watch") return normalizeVideoId(url.searchParams.get("v") ?? "");
      if (url.pathname.startsWith("/shorts/")) return normalizeVideoId(url.pathname.split("/")[2] ?? "");
      if (url.pathname.startsWith("/embed/")) return normalizeVideoId(url.pathname.split("/")[2] ?? "");
    }
  } catch {
    return null;
  }

  return null;
}

export async function resolveTranscript(
  youtubeUrl: string,
  mode: CaptionMode,
  env: Env
): Promise<TranscriptResult> {
  const videoId = parseVideoId(youtubeUrl);
  if (!videoId) throw new AppError("invalid_url", "请输入有效的 YouTube 视频链接。");

  if (mode === "fixture") return fixtureTranscript(videoId);

  let directError: unknown;
  if (mode === "direct" || mode === "auto") {
    try {
      return await fetchTimedTextTranscript(videoId);
    } catch (error) {
      directError = error;
      if (mode === "direct") throw error;
    }
  }

  if (mode === "proxy") {
    if (!proxyAvailable(env)) {
      throw new AppError("proxy_unavailable", "代理未配置，请先设置 Webshare Worker secrets。");
    }
    throw new AppError("captcha_or_blocked", "代理接口已预留，当前本地实现未启用 TCP socket 链路。");
  }

  if (videoId === fixtureVideoId) return fixtureTranscript(videoId);
  if (mode === "auto" && directError) throw directError;
  throw new AppError("captcha_or_blocked", "字幕抓取失败，可切换代理或示例字幕。");
}

export function fixtureTranscript(videoId: string): TranscriptResult {
  if (videoId !== fixtureVideoId) {
    throw new AppError("no_caption", "示例字幕仅支持内置演示视频。");
  }

  return {
    ...sampleTranscript,
    source: "fixture",
    text: sampleTranscript.segments.map((segment) => segment.text).join("\n")
  };
}

export async function fetchTimedTextTranscript(videoId: string): Promise<TranscriptResult> {
  const url = `https://video.google.com/timedtext?lang=en&v=${encodeURIComponent(videoId)}`;
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 compatible; transcript-worker/0.1"
    }
  });

  if (!response.ok) throw new AppError("captcha_or_blocked", "YouTube 字幕直连失败。");
  const xml = await response.text();
  const segments = parseTimedText(xml);
  if (segments.length === 0) throw new AppError("no_caption", "该视频没有可用英文 timedtext 字幕。");

  return {
    videoId,
    title: "YouTube Transcript",
    language: "en",
    source: "youtube_direct",
    segments,
    text: segments.map((segment) => segment.text).join("\n")
  };
}

export function parseTimedText(xml: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  const regex = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(xml))) {
    const attrs = match[1] ?? "";
    const start = Number(attr(attrs, "start") ?? 0);
    const duration = Number(attr(attrs, "dur") ?? 0);
    const text = decodeHtml(match[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (text) segments.push({ start, duration, text });
  }

  return segments;
}

function normalizeVideoId(value: string): string | null {
  const id = value.trim();
  return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

function attr(attrs: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrs);
  return match?.[1] ?? null;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
