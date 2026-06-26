import type { Env } from "../env";

// 全局并发上限 + **饱和才排队**（背压 L5）：保护下游 LLM/自研字幕服务不被洪峰打挂，同时让用户「可感知地排队」。
// 单个 Durable Object 做原子计数 + FIFO 队列（KV 非原子、有写热点，不适合）。
// 设计要点：① 没满 → 立即放行（小/普通任务永不排队，不因噎废食）；② 满了 → 入队，返回**位次 + ETA**，
// 客户端在流里轮询、实时显示「排队中第 N 位 预计 X」；③ ticket/slot 都有 TTL，断连自动让位、不泄漏。
const MAX_CONCURRENT = 8; // 全局同时进行的生成上限
const MAX_QUEUE = 20; // 排队上限：再满直接拒（防无限堆积 + 连接耗尽）
// 槽位 TTL 短（150s）+ **心跳续期**：活着的生成每个 checkpoint 续期，不会中途过期；客户端断开 →
// 停止心跳 → 槽位 150s 内自动释放（不必等 6min），抗「开连接占坑」式滥用。比 cancel() 可靠（不依赖 CF 是否回调）。
const SLOT_TTL_MS = 150 * 1000;
const TICKET_TTL_MS = 15 * 1000; // 排队 ticket 超时未轮询即剔除 → 客户端断开自动让位
const DEFAULT_HOLD_MS = 90 * 1000; // ETA 用的平均占用时长初值（之后按真实完成 EMA 自校准）
// 全局 LLM 调用闸：isolate 内信号量只能限单 isolate，多生成跨 isolate 叠加仍会打爆 provider RPM。
// 这里在 DO 里做**跨所有生成/isolate 的全局在途 LLM 调用上限**（DO 调用是内部子请求，不占 50 外部额度）。
const LLM_SLOT_TTL_MS = 60 * 1000; // LLM 槽位 TTL（> 单次调用时长，防泄漏）

type Slots = Record<string, number>; // slotId -> 过期时间
type Acquired = Record<string, number>; // slotId -> 获取时刻（算占用时长 → ETA 自校准）
type QueueEntry = { ticket: string; seenAt: number };

export class ConcurrencyLimiter {
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const now = Date.now();
    const slots = (await this.state.storage.get<Slots>("slots")) ?? {};
    const acquiredAt = (await this.state.storage.get<Acquired>("acquiredAt")) ?? {};
    let queue = (await this.state.storage.get<QueueEntry[]>("queue")) ?? [];
    let avgHoldMs = (await this.state.storage.get<number>("avgHoldMs")) ?? DEFAULT_HOLD_MS;
    const llmSlots = (await this.state.storage.get<Slots>("llmSlots")) ?? {}; // 全局在途 LLM 调用槽

    // 清理过期槽位 + 过期 ticket + 过期 LLM 槽（断连/中断不会让计数泄漏）
    for (const k of Object.keys(slots)) {
      if (slots[k] < now) {
        delete slots[k];
        delete acquiredAt[k];
      }
    }
    for (const k of Object.keys(llmSlots)) if (llmSlots[k] < now) delete llmSlots[k];
    queue = queue.filter((q) => now - q.seenAt < TICKET_TTL_MS);

    const active = () => Object.keys(slots).length;
    const grant = (): string => {
      const id = crypto.randomUUID();
      slots[id] = now + SLOT_TTL_MS;
      acquiredAt[id] = now;
      return id;
    };
    // ETA：前面 ahead 人 + 你自己，按「平均每个槽 avgHold 释放、共 MAX 个槽」估算等待。
    const etaMs = (ahead: number) => Math.ceil(((ahead + 1) * avgHoldMs) / MAX_CONCURRENT);
    const save = async () => {
      await this.state.storage.put("slots", slots);
      await this.state.storage.put("acquiredAt", acquiredAt);
      await this.state.storage.put("queue", queue);
      await this.state.storage.put("avgHoldMs", avgHoldMs);
      await this.state.storage.put("llmSlots", llmSlots);
    };

    if (url.pathname === "/acquire") {
      if (active() < MAX_CONCURRENT) {
        const id = grant();
        await save();
        return Response.json({ ok: true, slotId: id, inFlight: active(), max: MAX_CONCURRENT });
      }
      if (queue.length >= MAX_QUEUE) {
        await save();
        return Response.json({ ok: false, rejected: true, inFlight: active(), max: MAX_CONCURRENT, queueLen: queue.length });
      }
      const ticket = crypto.randomUUID();
      queue.push({ ticket, seenAt: now });
      const ahead = queue.length - 1;
      await save();
      return Response.json({ ok: false, queued: true, ticket, position: ahead + 1, ahead, etaMs: etaMs(ahead), max: MAX_CONCURRENT });
    }

    if (url.pathname === "/poll") {
      const ticket = url.searchParams.get("ticket") ?? "";
      const idx = queue.findIndex((q) => q.ticket === ticket);
      if (idx === -1) {
        // ticket 已过期/被剔除：有空位就直接发新槽（省一次重排），否则让客户端重新 acquire。
        if (active() < MAX_CONCURRENT) {
          const id = grant();
          await save();
          return Response.json({ ok: true, slotId: id, inFlight: active(), max: MAX_CONCURRENT });
        }
        await save();
        return Response.json({ ok: false, expired: true });
      }
      queue[idx].seenAt = now; // 心跳：证明客户端还在等
      if (idx === 0 && active() < MAX_CONCURRENT) {
        queue.shift(); // 队首 + 有空位 → 晋升
        const id = grant();
        await save();
        return Response.json({ ok: true, slotId: id, inFlight: active(), max: MAX_CONCURRENT });
      }
      await save();
      return Response.json({ ok: false, queued: true, ticket, position: idx + 1, ahead: idx, etaMs: etaMs(idx), max: MAX_CONCURRENT });
    }

    if (url.pathname === "/refresh") {
      const id = url.searchParams.get("id");
      if (id && slots[id]) slots[id] = now + SLOT_TTL_MS; // 心跳续期：证明生成还活着
      await save();
      return Response.json({ ok: Boolean(id && slots[id]) });
    }

    if (url.pathname === "/release") {
      const id = url.searchParams.get("id");
      if (id && slots[id]) {
        const dur = now - (acquiredAt[id] ?? now);
        if (dur > 1000 && dur < SLOT_TTL_MS) avgHoldMs = Math.round(0.7 * avgHoldMs + 0.3 * dur); // EMA 自校准 ETA
        delete slots[id];
        delete acquiredAt[id];
      }
      await save();
      return Response.json({ ok: true, inFlight: active() });
    }

    // 全局 LLM 调用闸：未达上限则发槽，否则告知 busy（调用方退避重试 = 全局削峰）。
    if (url.pathname === "/llm-acquire") {
      const cap = Math.max(1, Number(url.searchParams.get("cap")) || 6);
      if (Object.keys(llmSlots).length < cap) {
        const id = crypto.randomUUID();
        llmSlots[id] = now + LLM_SLOT_TTL_MS;
        await save();
        return Response.json({ ok: true, id, inFlight: Object.keys(llmSlots).length, cap });
      }
      await save();
      return Response.json({ ok: false, inFlight: Object.keys(llmSlots).length, cap });
    }
    if (url.pathname === "/llm-release") {
      const id = url.searchParams.get("id");
      if (id) delete llmSlots[id];
      await save();
      return Response.json({ ok: true });
    }

    await save();
    return Response.json({ inFlight: active(), max: MAX_CONCURRENT, queueLen: queue.length, llmInFlight: Object.keys(llmSlots).length });
  }
}

export type SlotResult = {
  ok: boolean;
  slotId?: string;
  inFlight: number;
  max: number;
  queued?: boolean;
  rejected?: boolean;
  expired?: boolean;
  ticket?: string;
  position?: number;
  ahead?: number;
  etaMs?: number;
};

export type QueueInfo = { position: number; ahead: number; etaSeconds: number; max: number };

function stub(env: Env) {
  const ns = env.CONCURRENCY!; // 调用方已 guard
  return ns.get(ns.idFromName("global")); // 固定名 → 全局唯一 DO 实例
}

async function call(env: Env, path: string): Promise<SlotResult> {
  const res = await stub(env).fetch(`https://limiter${path}`);
  return (await res.json()) as SlotResult;
}

// DO 不可用时 fail-open（不阻断生成）；背压尽力而为。
export async function acquireSlot(env: Env): Promise<SlotResult> {
  if (!env.CONCURRENCY) return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  try {
    return await call(env, "/acquire");
  } catch {
    return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  }
}

export async function pollSlot(env: Env, ticket: string): Promise<SlotResult> {
  if (!env.CONCURRENCY) return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  try {
    return await call(env, `/poll?ticket=${encodeURIComponent(ticket)}`);
  } catch {
    return { ok: true, inFlight: 0, max: MAX_CONCURRENT };
  }
}

// 当前并发占用 + 队列长度（可观测：admin 面板/排查）。
export async function concurrencyStatus(env: Env): Promise<{ inFlight: number; max: number; queueLen: number; llmInFlight?: number }> {
  if (!env.CONCURRENCY) return { inFlight: 0, max: MAX_CONCURRENT, queueLen: 0 };
  try {
    const res = await stub(env).fetch("https://limiter/status");
    return (await res.json()) as { inFlight: number; max: number; queueLen: number; llmInFlight?: number };
  } catch {
    return { inFlight: 0, max: MAX_CONCURRENT, queueLen: 0 };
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

// 心跳续期：活着的生成定期调用（每个 checkpoint），把槽位过期时间往后推。fire-and-forget，不阻塞流。
export function refreshSlot(env: Env, slotId?: string): void {
  if (!slotId || !env.CONCURRENCY) return;
  void stub(env)
    .fetch(`https://limiter/refresh?id=${encodeURIComponent(slotId)}`)
    .catch(() => {});
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 全局 LLM 闸：跨所有生成/isolate 的在途 LLM 调用上限。满了就退避重试（全局削峰），
// 等超时或 DO 出错则 fail-open（返回 undefined，不卡死生成）。返回的 id 用于释放。
export async function acquireLlmGlobal(env: Env, cap: number, maxWaitMs = 30000): Promise<string | undefined> {
  if (!env.CONCURRENCY) return undefined;
  const start = Date.now();
  for (;;) {
    try {
      const res = await stub(env).fetch(`https://limiter/llm-acquire?cap=${cap}`);
      const data = (await res.json()) as { ok: boolean; id?: string };
      if (data.ok && data.id) return data.id;
    } catch {
      return undefined; // DO 出错 → fail-open
    }
    if (Date.now() - start >= maxWaitMs) return undefined; // 等超时 → fail-open
    await sleep(800);
  }
}

export async function releaseLlmGlobal(env: Env, id?: string): Promise<void> {
  if (!id || !env.CONCURRENCY) return;
  try {
    await stub(env).fetch(`https://limiter/llm-release?id=${encodeURIComponent(id)}`);
  } catch {
    /* 忽略：LLM 槽会 TTL 过期 */
  }
}

// 准入（饱和才排队）：没满立即返回 slotId；满了则入队、每 ~2.5s 轮询并通过 onQueue 推「位次+ETA」，
// 直到拿到槽位 / 被拒 / 超时。把等待放进流里，用户可感知排队进度。
export async function admitWithQueue(
  env: Env,
  onQueue: (info: QueueInfo) => void,
  opts?: { maxWaitMs?: number; pollMs?: number }
): Promise<{ ok: boolean; slotId?: string }> {
  const maxWaitMs = opts?.maxWaitMs ?? 10 * 60 * 1000;
  const pollMs = opts?.pollMs ?? 2500;

  let res = await acquireSlot(env);
  if (res.ok) return { ok: true, slotId: res.slotId };
  if (res.rejected) return { ok: false };

  let ticket = res.ticket ?? "";
  const pushInfo = (r: SlotResult) => onQueue({ position: r.position ?? 1, ahead: r.ahead ?? 0, etaSeconds: Math.ceil((r.etaMs ?? 0) / 1000), max: r.max });
  pushInfo(res);

  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await sleep(pollMs);
    const p = await pollSlot(env, ticket);
    if (p.ok) return { ok: true, slotId: p.slotId };
    if (p.expired) {
      // ticket 过期 → 重新入队（或直接拿到空位）
      res = await acquireSlot(env);
      if (res.ok) return { ok: true, slotId: res.slotId };
      if (res.rejected) return { ok: false };
      ticket = res.ticket ?? "";
      pushInfo(res);
      continue;
    }
    pushInfo(p);
  }
  return { ok: false }; // 排队超时
}
