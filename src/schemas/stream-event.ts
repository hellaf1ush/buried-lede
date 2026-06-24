export type StreamEventType =
  | "job"
  | "status"
  | "requirements"
  | "stage"
  | "delta"
  | "checkpoint"
  | "sections"
  | "score"
  | "done"
  | "error";

export type StreamEvent = {
  jobId: string;
  seq: number;
  type: StreamEventType;
  payload: Record<string, unknown>;
};
