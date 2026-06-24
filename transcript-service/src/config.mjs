// 运行时配置：全部来自环境变量（生产由 systemd EnvironmentFile 注入，见 deploy.sh）。

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8787),
    host: env.BIND_HOST || "127.0.0.1", // 默认只听本机，由 nginx 反代对外
    authToken: env.AUTH_TOKEN || "",

    // 工具路径
    ytdlpBin: env.YTDLP_BIN || "yt-dlp",
    denoBin: env.DENO_BIN || "/root/.deno/bin/deno",

    // 代理：yt-dlp 直连 YouTube 会被 bot 校验拦，必须经干净 ISP 代理出网。
    // 形如 http://user:pass@host:port（留空则直连，多半会失败）。
    proxyUrl: env.PROXY_URL || "",

    // 抓取参数
    defaultLang: env.DEFAULT_LANG || "en",
    timeoutMs: Number(env.YTDLP_TIMEOUT_MS || 60000),
    maxBytes: Number(env.MAX_SUB_BYTES || 12_000_000)
  };
}
