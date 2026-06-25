import type { StreamEvent, StreamEventType } from "../schemas/stream-event";

export function encodeNdjson(event: StreamEvent): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(event)}\n`);
}

export function createStreamEventWriter(
  controller: ReadableStreamDefaultController<Uint8Array>,
  jobId: string,
  startSeq = 0 // 续传时从已有 MAX(seq) 接着排，避免 events 主键 (job_id, seq) 冲突
) {
  let seq = startSeq;

  return {
    write(type: StreamEventType, payload: Record<string, unknown>) {
      seq += 1;
      controller.enqueue(encodeNdjson({ jobId, seq, type, payload }));
      return seq;
    }
  };
}
