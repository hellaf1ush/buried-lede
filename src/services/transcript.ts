export type CaptionMode = "auto" | "direct" | "proxy" | "fixture";

export type TranscriptSegment = {
  start: number;
  duration: number;
  text: string;
};

export type TranscriptResult = {
  videoId: string;
  title: string;
  language: string;
  source: "youtube_direct" | "youtube_proxy" | "fixture";
  segments: TranscriptSegment[];
  text: string;
};
