export type { CaptionMode, TranscriptResult, TranscriptSegment, TranscriptSource, TranscriptStats } from "./types";
export { resolveTranscript } from "./orchestrator";
export { parseVideoId } from "./video-id";

import type { TranscriptSource } from "./types";

export function transcriptSourceLabel(source: TranscriptSource): string {
  return [source.provider, source.mode, source.discovery, source.transport, source.language]
    .filter(Boolean)
    .join(":");
}
