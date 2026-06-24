import type { TranscriptResult, TranscriptSegment, TranscriptSource } from "../types";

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
