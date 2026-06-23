import type { TranscriptSegment } from "../types";
import { attr, normalizeCaptionText } from "./html";

export function parseTimedTextXml(xml: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  const regex = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(xml))) {
    const attrs = match[1] ?? "";
    const start = Number(attr(attrs, "start") ?? 0);
    const duration = Number(attr(attrs, "dur") ?? 0);
    const text = normalizeCaptionText(match[2] ?? "");
    if (text) segments.push({ start, duration, text });
  }

  return segments;
}
