export type StreamEventType =
  | "job"
  | "status"
  | "requirements"
  | "stage"
  | "delta"
  | "checkpoint"
  | "queue" // 并发饱和时排队中：{ position, ahead, etaSeconds, max }
  | "sections"
  | "summary" // 报告完成后预生成的某章 5W1H（边生成边下推）
  | "score"
  | "done"
  | "error";

export type StreamEvent = {
  jobId: string;
  seq: number;
  type: StreamEventType;
  payload: Record<string, unknown>;
};
