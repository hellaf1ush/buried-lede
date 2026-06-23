import type { StreamEvent, StreamEventType } from "../schemas/stream-event";

export function encodeNdjson(event: StreamEvent): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(event)}\n`);
}

export function createStreamEventWriter(
  controller: ReadableStreamDefaultController<Uint8Array>,
  jobId: string
) {
  let seq = 0;

  return {
    write(type: StreamEventType, payload: Record<string, unknown>) {
      seq += 1;
      controller.enqueue(encodeNdjson({ jobId, seq, type, payload }));
      return seq;
    }
  };
}
