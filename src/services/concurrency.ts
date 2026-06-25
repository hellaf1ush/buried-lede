import type { Env } from "../env";

// 全局并发上限（背压 L3）：保护下游 LLM API + 香港单机字幕服务不被瞬时洪峰打挂。
// 用单个 Durable Object 做原子计数（KV 非原子、有写热点，不适合计数器）。
// 槽位带 TTL 自动过期，防止生成中断/断连导致计数泄漏。
const MAX_CONCURRENT = 8; // 全局同时进行的生成上限（可按下游配额调）
const SLOT_TTL_MS = 6 * 60 * 1000; // 槽位自动过期（> 单次生成时长），防泄漏

export class ConcurrencyLimiter {
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const now = Date.now();
    const slots = (await this.state.storage.get<Record<string, number>>("slots")) ?? {};

    // 清理过期槽位
    let changed = false;
    for (const k of Object.keys(slots)) {
      if (slots[k] < now) {
        delete slots[k];
        changed = true;
      }
    }

    if (url.pathname === "/acquire") {
      const count = Object.keys(slots).length;
      if (count >= MAX_CONCURRENT) {
        if (changed) await this.state.storage.put("slots", slots);
        return Response.json({ ok: false, inFlight: count, max: MAX_CONCURRENT });
      }
      const id = crypto.randomUUID();
      slots[id] = now + SLOT_TTL_MS;
      await this.state.storage.put("slots", slots);
      return Response.json({ ok: true, slotId: id, inFlight: count + 1, max: MAX_CONCURRENT });
    }

    if (url.pathname === "/release") {
      const id = url.searchParams.get("id");
      if (id && slots[id]) {
        delete slots[id];
        changed = true;
      }
      if (changed) await this.state.storage.put("slots", slots);
      return Response.json({ ok: true, inFlight: Object.keys(slots).length });
    }

    if (changed) await this.state.storage.put("slots", slots);
    return Response.json({ inFlight: Object.keys(slots).length, max: MAX_CONCURRENT });
  }
}

export type SlotResult = { ok: boolean; slotId?: string; inFlight: number; max: number };

function stub(env: Env) {
  const ns = env.CONCURRENCY!; // 调用方已 guard env.CONCURRENCY 存在
  const id = ns.idFromName("global"); // 固定名 → 全局唯一 DO 实例 → 原子全局计数
  return ns.get(id);
}

// 申请一个并发槽位。DO 不可用时 fail-open（不阻断生成），背压只是尽力而为。
export async function acquireSlot(env: Env): Promise<SlotResult> {
  if (!env.CONCURRENCY) return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  try {
    const res = await stub(env).fetch("https://limiter/acquire");
    return (await res.json()) as SlotResult;
  } catch {
    return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  }
}

export async function releaseSlot(env: Env, slotId?: string): Promise<void> {
  if (!slotId || !env.CONCURRENCY) return;
  try {
    await stub(env).fetch(`https://limiter/release?id=${encodeURIComponent(slotId)}`);
  } catch {
    /* 忽略：槽位会 TTL 过期 */
  }
}
