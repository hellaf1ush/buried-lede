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
  // 第二个 LLM provider：DeepSeek（OpenAI 兼容），Gemini 没额度时切换
  DEEPSEEK_API_KEY?: string;
  // 每个 provider 的每日生成次数上限（防滥用/封顶成本）
  GEMINI_DAILY_LIMIT?: string;
  DEEPSEEK_DAILY_LIMIT?: string;
  // Cloudflare Turnstile 人机验证（可选；配了 SECRET 才强制）
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  // 外置字幕抓取服务（阿里云香港 yt-dlp 服务）
  TRANSCRIPT_SERVICE_URL?: string;
  TRANSCRIPT_SERVICE_TOKEN?: string;
  MYBROWSER?: { fetch: typeof fetch };
  BROWSER_PROVIDER_ENABLED?: string;
  YOUTUBE_BROWSER_STORAGE_STATE_JSON?: string;
  BROWSER_MAX_DURATION_MS?: string;
  // Workers AI（平台内嵌入推理）。可选：缺失时语义切片自动回退固定切片。
  // 最小接口（解耦 workers-types 版本）：只用到 run(model, {text}) → {data: 向量数组}。
  AI?: { run(model: string, inputs: { text: string[] }): Promise<{ data: number[][] }> };
  // 全局并发上限 Durable Object（背压 L3）。可选：缺失时 fail-open。
  CONCURRENCY?: DurableObjectNamespace;
}
