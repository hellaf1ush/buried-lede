import type { Env } from "../env";

// 运行时容量探测 + 自适应调度参数。核心原则：**不写死并发/分段大小**，而是「探测 + 反馈」推导——
// 高性能环境放开跑、低性能/受限环境自动节流，两边都不撞 128MB 内存上限、保持稳定不挂。
//
// Cloudflare 现实：每个 isolate 限制一致（128MB 内存、6 个出站并发连接、30s–5min CPU），
// 硬件是被统一抽象的——没有「不同机型」可探。所以自适应靠两条腿：
//  1) 探测 navigator.hardwareConcurrency + env 作为**可移植性种子**：同一份代码换到本地/大机
//     也能自动放大并发，无需手改参数；
//  2) CF 上真正的自适应杠杆 = **分段用 wall-time 预算**（见 segmentWallBudgetMs）：快就一段多跑几章、
//     慢/被限流就少跑几章，都按时 checkpoint 交棒——内存不随长时间运行累积爆掉。
// env 显式覆盖永远优先（逃生舱），但默认无需手调。

const HARD_CONNECTION_CAP = 6; // CF 硬限：单请求最多 6 个并发出站连接（等响应头）→ 任何并发不得越过它
// Free 计划单次 invocation 最多 50 个**外部**子请求（fetch 到非 CF 服务，即 LLM/字幕调用都算）。
// 取 90% = 45 作软上限留余量。付费档是 10000+，可用 MAX_EXTERNAL_SUBREQUESTS 放开。
const FREE_EXTERNAL_SUBREQUEST_LIMIT = 50;
const EXTERNAL_PER_CHAPTER = 2; // 每章约 1 次写 + 偶发重试/失败转移 + 后续 5W1H，保守按 2 估

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function envInt(value: string | undefined): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

export type Capacity = {
  cores: number; // 探测到的逻辑核数（可移植性种子；CF 上多为固定值）
  llmConcurrency: number; // 同时在途 LLM 调用上限（再受 6 连接硬限约束）
  mapConcurrency: number; // 分片精读并发
  fanoutConcurrency: number; // 5W1H 等扇出并发（收住，避免一次性并发 N 个章节炸内存）
  segmentWallBudgetMs: number; // 单次 invocation 跑多久就 checkpoint 交棒（内存的时间代理）
  maxExternalSubrequests: number; // 单次 invocation 外部子请求软上限（Free=45，90% of 50）
  segmentChapterCap: number; // 单段最多写多少章（由外部子请求预算反推，硬保护不撞 50）
  source: "env" | "probe"; // 参数来自显式 env 覆盖还是探测推导（透明可观测）
};

// 探测逻辑核数。CF Workers 多返回固定值；探不到则保守取 4。换到本地/容器会拿到真实核数 → 自动放大。
export function probeCores(): number {
  try {
    const nav = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator;
    const n = nav?.hardwareConcurrency;
    if (typeof n === "number" && n > 0 && n <= 256) return n;
  } catch {
    /* 探测失败走兜底 */
  }
  return 4;
}

export function probeCapacity(env: Env): Capacity {
  const cores = probeCores();
  // 基准并发：LLM 调用是 **I/O 密集**（基本在等响应），并发主要受 **6 连接硬限**约束、与 CPU 核数关系不大
  // ——CF 单核 isolate 也能轻松并发 await 多个 fetch。所以默认取 4（留 1-2 连接给 D1/KV/控制流），
  // 多核机器最多到 5（连接硬限 6 - 1）。核数只作可移植性种子：换到 CPU 密集场景能自动放大下限。
  const base = clamp(Math.max(cores, 4), 2, HARD_CONNECTION_CAP - 1);

  const llmEnv = envInt(env.LLM_MAX_INFLIGHT);
  const mapEnv = envInt(env.MAP_CONCURRENCY);
  const fanoutEnv = envInt(env.FANOUT_CONCURRENCY);
  const budgetEnv = envInt(env.SEGMENT_WALL_BUDGET_MS);

  const llmConcurrency = clamp(llmEnv ?? base, 1, HARD_CONNECTION_CAP - 1);
  const mapConcurrency = clamp(mapEnv ?? base, 1, HARD_CONNECTION_CAP - 1);
  const fanoutConcurrency = clamp(fanoutEnv ?? Math.max(2, base - 1), 1, HARD_CONNECTION_CAP - 1);
  // 默认 75s：生产 exceededResources 多发生在 wall>130s，留足余量；20s 地板保证总能产出至少几章。
  const segmentWallBudgetMs = clamp(budgetEnv ?? 75_000, 20_000, 240_000);

  // 外部子请求预算：Free 默认 90% of 50 = 45；付费档用 MAX_EXTERNAL_SUBREQUESTS 放开（如 9000）。
  const extEnv = envInt(env.MAX_EXTERNAL_SUBREQUESTS);
  const maxExternalSubrequests = clamp(extEnv ?? Math.floor(FREE_EXTERNAL_SUBREQUEST_LIMIT * 0.9), 10, 9_000_000);
  // 单段章节硬上限：留 ~6 个子请求给 distill/plan/judge 等非章节调用，其余按每章 2 估算反推。
  const segmentChapterCap = Math.max(1, Math.floor((maxExternalSubrequests - 6) / EXTERNAL_PER_CHAPTER));

  return {
    cores,
    llmConcurrency,
    mapConcurrency,
    fanoutConcurrency,
    segmentWallBudgetMs,
    maxExternalSubrequests,
    segmentChapterCap,
    source: llmEnv != null || mapEnv != null || fanoutEnv != null || budgetEnv != null || extEnv != null ? "env" : "probe"
  };
}
