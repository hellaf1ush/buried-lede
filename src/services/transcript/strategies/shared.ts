import { AppError } from "../../../utils/errors";
import { parseTimedTextJson } from "../parsers/timedtext-json";
import { parseTimedTextXml } from "../parsers/timedtext-xml";
import type { TranscriptResult, TranscriptSegment, TranscriptSource } from "../types";

export function parseCaptionPayload(raw: string): TranscriptSegment[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  try {
    if (trimmed.startsWith("{")) return parseTimedTextJson(trimmed);
    return parseTimedTextXml(trimmed);
  } catch {
    throw new AppError("parse_failed", "字幕内容解析失败。");
  }
}

export function buildTranscriptResult(input: {
  videoId: string;
  title: string;
  language: string;
  source: Omit<TranscriptSource, "fetchedAt" | "warnings"> & { warnings?: string[] };
  segments: TranscriptSegment[];
}): TranscriptResult {
  const text = input.segments.map((segment) => segment.text).join("\n");
  const lastSegment = input.segments.at(-1);

  return {
    videoId: input.videoId,
    title: input.title,
    language: input.language,
    source: {
      ...input.source,
      fetchedAt: new Date().toISOString(),
      warnings: input.source.warnings ?? []
    },
    segments: input.segments,
    text,
    stats: {
      segmentCount: input.segments.length,
      charCount: text.length,
      durationSeconds: lastSegment ? lastSegment.start + lastSegment.duration : undefined
    }
  };
}

export function withJson3Format(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("fmt", "json3");
  return parsed.toString();
}
