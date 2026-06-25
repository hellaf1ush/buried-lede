export const partialStorageKey = "yt_article_partial_v1";
export const adminTokenKey = "tf_admin_token";
export const historyStorageKey = "lede_history_v1";
// 示例字幕只内置了这一支演示视频；选「示例字幕」时 URL 锁定为它。
export const FIXTURE_DEMO_URL = "https://www.youtube.com/watch?v=xRh2sVcNXQ8";

// 生成要求的风格模板：一键填入「生成要求」文本框，省去用户全部自己写。第一个为默认。
export const STYLE_TEMPLATES: Array<{ label: string; value: string }> = [
  { label: "深度商业杂志", value: "面向 AI 产品经理与投资人的深度商业杂志稿：提炼核心论点，保留关键数据与专有名词，逻辑清晰、有洞察、不堆砌辞藻。" },
  { label: "通俗科普", value: "面向大众读者的通俗解读：少用术语、多用类比，把复杂观点讲明白，语气轻松、好读不啰嗦。" },
  { label: "高管速览", value: "高管视角的极简速览：每节只保留最关键的结论与数字，短句、可扫读，3 分钟看懂全片。" },
  { label: "学术严谨", value: "研究者视角，严谨克制：保留完整论证链条、专有名词与数据，不夸张、不脑补、忠实原意。" },
  { label: "对话纪要", value: "忠实的问答纪要：保留对话推进与观点交锋，去掉口语赘述，原汁原味呈现双方立场。" }
];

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
// 抓取链路类错误：换源降级（自研服务 / 示例字幕）才对症。
export const DOWNGRADEABLE_ERROR_CODES = ["captcha_or_blocked", "proxy_unavailable", "no_caption", "region_limited", "stream_interrupted"];
export const canDowngradeError = (code: string | undefined): boolean => (code ? DOWNGRADEABLE_ERROR_CODES.includes(code) : false);
