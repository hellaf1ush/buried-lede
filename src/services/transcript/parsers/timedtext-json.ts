import type { TranscriptSegment } from "../types";

type Json3Payload = {
  events?: Array<{
    tStartMs?: number;
    dDurationMs?: number;
    segs?: Array<{ utf8?: string }>;
  }>;
};

export function parseTimedTextJson(raw: string): TranscriptSegment[] {
  const payload = JSON.parse(raw) as Json3Payload;

  return (payload.events ?? [])
    .map((event) => {
      const text = (event.segs ?? []).map((segment) => segment.utf8 ?? "").join("").replace(/\s+/g, " ").trim();
      if (!text) return null;

      return {
        start: (event.tStartMs ?? 0) / 1000,
        duration: (event.dDurationMs ?? 0) / 1000,
        text
      };
    })
    .filter((segment): segment is TranscriptSegment => Boolean(segment));
}
