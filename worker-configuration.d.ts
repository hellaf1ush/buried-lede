interface CloudflareBindings {
  ASSETS: Fetcher;
  DB: D1Database;
  ARTICLE_KV: KVNamespace;
  APP_ENV?: string;
  QUEUE_ENABLED?: string;
  GEMINI_API_KEYS?: string;
  ADMIN_TOKEN?: string;
  WEBSHARE_PROXY_HOST?: string;
  WEBSHARE_PROXY_PORT?: string;
  WEBSHARE_USERNAME?: string;
  WEBSHARE_PASSWORD?: string;
  WEBSHARE_PROXY_POOL?: string;
  GEMINI_MODE?: string;
  // Gemini 模型优先级池（JSON 数组或逗号分隔，按效果好→快排序）。每个模型有独立 RPM 配额，
  // 限流时自动降到下一个。不配则用默认：2.5-flash → 2.5-flash-lite → 2.0-flash → 2.0-flash-lite。
  GEMINI_MODELS?: string;
  // 第二个 LLM provider：DeepSeek（OpenAI 兼容），Gemini 没额度时切换。
  // 统一用 DEEPSEEK_API_KEYS（JSON 字符串数组，如 ["sk-a","sk-b"]）。
  DEEPSEEK_API_KEYS?: string;
  // 并发/分段参数（均为「逃生舱」覆盖；不设则由 probeCapacity 按探测核数自适应推导，见 capacity.ts）。
  LLM_MAX_INFLIGHT?: string; // 单 isolate 在途 LLM 调用并发上限（本地快闸）
  LLM_GLOBAL_MAX?: string; // 全局在途 LLM 调用上限（跨所有生成/isolate，DO 统一计数；默认 6）
  MAP_CONCURRENCY?: string; // 分片精读并发
  FANOUT_CONCURRENCY?: string; // 5W1H 等扇出并发
  SEGMENT_WALL_BUDGET_MS?: string; // 单次 invocation 跑多久就 checkpoint 交棒（超长视频分段）
  MAX_EXTERNAL_SUBREQUESTS?: string; // 单次外部子请求软上限（Free=45；付费档放开如 9000）
  RATE_LIMIT_GENERATE_PER_HOUR?: string; // 每 IP 每小时生成上限（默认 40，对真人无感；只拦狂刷）
  // 每个 provider 的每日生成次数上限（防滥用/封顶成本）
  GEMINI_DAILY_LIMIT?: string;
  DEEPSEEK_DAILY_LIMIT?: string;
  // Cloudflare Turnstile 人机验证（可选；配了 SECRET 才强制）
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  // 字幕抓取自研服务（yt-dlp）
  TRANSCRIPT_SERVICE_URL?: string;
  TRANSCRIPT_SERVICE_TOKEN?: string;
  // Workers AI（平台内嵌入推理）。可选：缺失时语义切片自动回退固定切片。
  // 最小接口（解耦 workers-types 版本）：只用到 run(model, {text}) → {data: 向量数组}。
  AI?: { run(model: string, inputs: { text: string[] }): Promise<{ data: number[][] }> };
  // 全局并发上限 Durable Object（背压 L3）。可选：缺失时 fail-open。
  CONCURRENCY?: DurableObjectNamespace;
}
