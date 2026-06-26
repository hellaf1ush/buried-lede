import { useEffect, useState } from "preact/hooks";
import type { AppErrorView, ContentSourceAudit, HistoryEntry, SavedPartial, SectionSummary } from "./types";
import { historyStorageKey, partialStorageKey } from "./constants";

// 从流式 markdown 实时解析章节标题（## 开头，跳过一级 # 总标题）——用于目录/5W1H「生成一部分展示一部分」。
// 章节标题在管线里是整块 yield（一个 delta），不会出现半截标题；故可放心边写边解析。
export function parseLiveSections(markdown: string): SectionSummary[] {
  const out: SectionSummary[] = [];
  for (const line of markdown.split("\n")) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) out.push({ id: `live-${out.length}`, idx: out.length, title: m[1].replace(/\*\*/g, "").trim(), level: 2 });
  }
  return out;
}

export function clampPct(n: number): number {
  return Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
}

export function useElapsed(startedAt: number | null, running: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || startedAt == null) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [running, startedAt]);
  if (startedAt == null) return "0.0";
  return ((now - startedAt) / 1000).toFixed(1);
}

export function parseSourceAudit(value: unknown): ContentSourceAudit | null {
  if (!value || typeof value !== "object" || !("kind" in value)) return null;
  const source = value as ContentSourceAudit;
  return source.kind === "transcript" || source.kind === "video_understanding" ? source : null;
}

export function formatMethod(method: ContentSourceAudit["method"]): string {
  const labels: Record<ContentSourceAudit["method"], string> = {
    timedtext_list: "Timedtext List",
    watch_caption_tracks: "Watch Caption Tracks",
    innertube_player: "Innertube Player",
    browser_caption_tracks: "Browser Caption Tracks",
    browser_network_timedtext: "Browser Timedtext",
    known_fixture: "Fixture",
    external_service: "外置抓取服务",
    cache: "KV Cache",
    youtube_url_video_understanding: "YouTube URL 理解"
  };
  return labels[method];
}

export function formatTransport(transport: ContentSourceAudit["transport"]): string {
  const labels: Record<ContentSourceAudit["transport"], string> = {
    direct_fetch: "Direct Fetch",
    webshare_proxy: "Webshare ISP Proxy",
    cloudflare_browser_run: "Cloudflare Browser Run",
    local_fixture: "Local Fixture",
    external_service: "外置抓取服务",
    kv_cache: "KV Cache",
    gemini_api: "Gemini API"
  };
  return labels[transport];
}

// 与后端 estimateTokens 阈值对应：直观显示这段字幕会走哪一档（方便排查）。
export function routeTierLabel(tokens: number): string {
  if (tokens <= 1200) return "单次生成";
  if (tokens <= 12000) return "整篇 Plan→写作";
  return "Map 分片精读";
}

export function toAppErrorView(reason: unknown, fallbackCode: string, fallbackMessage: string): AppErrorView {
  if (
    typeof reason === "object" &&
    reason !== null &&
    "code" in reason &&
    "message" in reason &&
    typeof (reason as AppErrorView).code === "string" &&
    typeof (reason as AppErrorView).message === "string"
  ) {
    return reason as AppErrorView;
  }

  return { code: fallbackCode, message: reason instanceof Error ? reason.message : fallbackMessage };
}

export function loadSavedPartial(): SavedPartial | null {
  const raw = localStorage.getItem(partialStorageKey);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as SavedPartial;
    return parsed.jobId && parsed.partialMarkdown ? parsed : null;
  } catch {
    localStorage.removeItem(partialStorageKey);
    return null;
  }
}

export function savePartial(partial: SavedPartial) {
  localStorage.setItem(partialStorageKey, JSON.stringify(partial));
}

// —— 本浏览器历史记录（localStorage 索引；正文按 jobId 拉快照）——
export function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(historyStorageKey);
    const parsed = raw ? (JSON.parse(raw) as HistoryEntry[]) : [];
    return Array.isArray(parsed) ? parsed.filter((e) => e && e.jobId) : [];
  } catch {
    return [];
  }
}

// 生成完成后追加一条（去重、置顶、最多保留 50 条）。
export function pushHistory(entry: HistoryEntry): HistoryEntry[] {
  const next = [entry, ...loadHistory().filter((e) => e.jobId !== entry.jobId)].slice(0, 50);
  localStorage.setItem(historyStorageKey, JSON.stringify(next));
  return next;
}

export function removeHistory(jobId: string): HistoryEntry[] {
  const next = loadHistory().filter((e) => e.jobId !== jobId);
  localStorage.setItem(historyStorageKey, JSON.stringify(next));
  return next;
}

export function formatPayload(payload: unknown): string {
  const text = JSON.stringify(payload);
  if (!text) return "{}";
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

export function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

// Cloudflare Turnstile：sitekey 存在才渲染 widget；无人机验证时整段不显示。
let turnstileScriptPromise: Promise<void> | null = null;
export function loadTurnstileScript(): Promise<void> {
  if (turnstileScriptPromise) return turnstileScriptPromise;
  turnstileScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("turnstile script failed"));
    document.head.appendChild(script);
  });
  return turnstileScriptPromise;
}

// 校验输入能否解析出 YouTube 视频 ID（与后端 src/services/transcript/video-id.ts 规则一致）。
// 用于在「乱输入也能点生成」前拦下来——非法 URL 不进流程。
export function parseYoutubeVideoId(input: string): string | null {
  const t = input.trim();
  const norm = (v: string) => (/^[a-zA-Z0-9_-]{11}$/.test(v.trim()) ? v.trim() : null);
  if (/^[a-zA-Z0-9_-]{11}$/.test(t)) return t;
  try {
    const url = new URL(t);
    const host = url.hostname.replace(/^www\./, "");
    if (host === "youtu.be") return norm(url.pathname.slice(1));
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (url.pathname === "/watch") return norm(url.searchParams.get("v") ?? "");
      if (url.pathname.startsWith("/shorts/")) return norm(url.pathname.split("/")[2] ?? "");
      if (url.pathname.startsWith("/embed/")) return norm(url.pathname.split("/")[2] ?? "");
    }
  } catch {
    return null;
  }
  return null;
}
