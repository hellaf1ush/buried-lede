export type StreamEventType =
  | "job"
  | "status"
  | "requirements"
  | "delta"
  | "checkpoint"
  | "sections"
  | "done"
  | "error";

export type StreamEvent = {
  jobId: string;
  seq: number;
  type: StreamEventType;
  payload: Record<string, unknown>;
};
