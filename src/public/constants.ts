export const partialStorageKey = "yt_article_partial_v1";
export const adminTokenKey = "tf_admin_token";

// 进度剧场的固定时间线：从鉴权到质量自检。前 7 步在剧场展示，到「逐段写作」切到工作室视图。
export const TIMELINE: Array<{ key: string; label: string }> = [
  { key: "auth", label: "鉴权校验" },
  { key: "connect", label: "连接抓取服务" },
  { key: "fetch", label: "拉取字幕" },
  { key: "distill", label: "理解要求" },
  { key: "chunk", label: "切分字幕" },
  { key: "map", label: "提炼要点" },
  { key: "plan", label: "规划结构" },
  { key: "write", label: "逐段写作" },
  { key: "judge", label: "质量自检" }
];
export const WRITE_IDX = TIMELINE.findIndex((s) => s.key === "write");
export const PIPELINE_KEYS = ["distill", "chunk", "map", "plan", "write", "judge"];

// 鉴权/验证类错误：跟抓取链路无关，给「返回表单」而非「换源降级」。
export const AUTH_ERROR_CODES = ["invalid_request", "turnstile_failed", "rate_limited", "unauthorized", "forbidden"];
// 抓取链路类错误：换源降级（香港服务 / 示例字幕）才对症。
export const DOWNGRADEABLE_ERROR_CODES = ["captcha_or_blocked", "proxy_unavailable", "no_caption", "region_limited", "stream_interrupted"];
export const canDowngradeError = (code: string | undefined): boolean => (code ? DOWNGRADEABLE_ERROR_CODES.includes(code) : false);
