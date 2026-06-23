interface CloudflareBindings {
  ASSETS: Fetcher;
  DB: D1Database;
  ARTICLE_KV: KVNamespace;
  APP_ENV?: string;
  QUEUE_ENABLED?: string;
  GEMINI_API_KEY?: string;
  ADMIN_TOKEN?: string;
  WEBSHARE_PROXY_HOST?: string;
  WEBSHARE_PROXY_PORT?: string;
  WEBSHARE_USERNAME?: string;
  WEBSHARE_PASSWORD?: string;
  WEBSHARE_PROXY_POOL?: string;
  GEMINI_MODE?: string;
}
