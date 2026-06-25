import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import "./styles.css";
import type {
  AppErrorView,
  AppView,
  ArticleScore,
  CaptionLanguage,
  CaptionMode,
  Capabilities,
  ContentProfileView,
  ContentSourceAudit,
  FiveWOneH,
  GenSpecView,
  Health,
  JobSnapshot,
  LlmProvider,
  NormalizedRequirementsView,
  Notify,
  PipelineStage,
  SavedPartial,
  SectionSummary,
  StreamEvent,
  ToneLevel
} from "./types";
import { adminTokenKey, AUTH_ERROR_CODES, partialStorageKey, PIPELINE_KEYS, STYLE_TEMPLATES, TIMELINE, WRITE_IDX } from "./constants";
import { loadSavedPartial, parseLiveSections, parseSourceAudit, pushHistory, savePartial, toAppErrorView } from "./lib";
import { Icon } from "./Icon";
import { Toast, TopBar } from "./components/shell";
import { ComposeCard, ComposeOverlay } from "./components/compose";
import { ErrorStrip, ProgressStrip, ScoreStrip, SuggestPop, SummaryBar, Theater } from "./components/generation";
import { SideAudit, SideFiveW, SideTranscript, SideUnderstanding, Studio } from "./components/reading";
import { ConsolePage, LoginModal } from "./components/console";
import { HistoryPage } from "./components/history";

function App() {
  const [view, setView] = useState<AppView>("workspace");
  const [health, setHealth] = useState<Health | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [adminToken, setAdminToken] = useState(() => sessionStorage.getItem(adminTokenKey) ?? "");
  const [showLogin, setShowLogin] = useState(false);
  const [toast, setToast] = useState<{ message: string; key: number } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const adminAuthed = adminToken.length > 0;

  const notify: Notify = (message) => {
    setToast({ message, key: Date.now() });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  };

  useEffect(() => {
    Promise.all([
      fetch("/api/health").then((response) => response.json<Health>()),
      fetch("/api/capabilities").then((response) => response.json<Capabilities>())
    ]).then(([nextHealth, nextCapabilities]) => {
      setHealth(nextHealth);
      setCapabilities(nextCapabilities);
    });
  }, []);

  function login(token: string) {
    sessionStorage.setItem(adminTokenKey, token);
    setAdminToken(token);
    setShowLogin(false);
    setView("console");
    notify("已进入控制台");
  }

  function logout() {
    sessionStorage.removeItem(adminTokenKey);
    setAdminToken("");
    setView("workspace");
    notify("已退出后台");
  }

  return (
    <div className="appShell">
      <TopBar
        view={view}
        health={health}
        adminAuthed={adminAuthed}
        onWorkspace={() => setView("workspace")}
        onHistory={() => setView("history")}
        onConsole={() => (adminAuthed ? setView("console") : setShowLogin(true))}
        onLogin={() => setShowLogin(true)}
        onLogout={logout}
      />

      {view === "console" && adminAuthed ? (
        <ConsolePage
          token={adminToken}
          capabilities={capabilities}
          notify={notify}
          onOpenWorkspace={() => setView("workspace")}
        />
      ) : view === "history" ? (
        <HistoryPage notify={notify} onOpenWorkspace={() => setView("workspace")} onOpenConsole={() => (adminAuthed ? setView("console") : setShowLogin(true))} />
      ) : (
        <WorkspacePage capabilities={capabilities} health={health} notify={notify} />
      )}

      {showLogin && <LoginModal onClose={() => setShowLogin(false)} onLogin={login} />}
      <Toast toast={toast} />
    </div>
  );
}

function WorkspacePage({ capabilities, health, notify }: { capabilities: Capabilities | null; health: Health | null; notify: Notify }) {
  const [youtubeUrl, setYoutubeUrl] = useState("https://www.youtube.com/watch?v=xRh2sVcNXQ8");
  const [generationRequest, setGenerationRequest] = useState(STYLE_TEMPLATES[0].value);
  const [captionMode, setCaptionMode] = useState<CaptionMode>("auto");
  const [provider, setProvider] = useState<LlmProvider>("gemini");
  const [tone, setTone] = useState<ToneLevel>("balanced");
  const [outputLang, setOutputLang] = useState("中文");
  const [pipelineMode, setPipelineMode] = useState<"quick" | "deep">("quick");
  const [langChoice, setLangChoice] = useState("");
  const [availableLanguages, setAvailableLanguages] = useState<CaptionLanguage[]>([]);
  const [langStatus, setLangStatus] = useState<"idle" | "loading" | "done" | "none">("idle");
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [requirements, setRequirements] = useState<NormalizedRequirementsView | null>(null);
  const [sourceAudit, setSourceAudit] = useState<ContentSourceAudit | null>(null);
  const [transcriptPreview, setTranscriptPreview] = useState<string | null>(null);
  const [transcriptTokens, setTranscriptTokens] = useState<number | null>(null);
  const [profile, setProfile] = useState<ContentProfileView | null>(null);
  const [pipelineStage, setPipelineStage] = useState<PipelineStage | null>(null);
  const [stageSummaries, setStageSummaries] = useState<Record<string, string>>({}); // 各流程节点一句话摘要
  const [genSpec, setGenSpec] = useState<GenSpecView | null>(null); // 蒸馏出的四类约束（题目要求）
  const [score, setScore] = useState<ArticleScore | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);
  const [markdown, setMarkdown] = useState("");
  const [sections, setSections] = useState<SectionSummary[]>([]);
  const [summaries, setSummaries] = useState<Record<string, FiveWOneH>>({});
  const [summaryStatus, setSummaryStatus] = useState<Record<string, "loading" | "error">>({}); // 每章 5W1H 加载/失败态
  const [status, setStatus] = useState("idle");
  const [savedPartial, setSavedPartial] = useState<SavedPartial | null>(null);
  const [error, setError] = useState<AppErrorView | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [degraded, setDegraded] = useState<{ failed: number } | null>(null); // 有章节降级 → 可续写
  const [slowHint, setSlowHint] = useState(false); // Gemini 久未完成 → 提示可一键切 DeepSeek 重写
  const [interrupted, setInterrupted] = useState(false); // 流被无声掐断（worker 被杀，没发 error）→ 给续写出口
  const [queueInfo, setQueueInfo] = useState<{ position: number; ahead: number; etaSeconds: number } | null>(null); // 并发饱和排队中
  const abortRef = useRef<AbortController | null>(null); // 切换/重跑时中断当前流

  // UI-only state（复刻自原型交互）
  const [composeOpen, setComposeOpen] = useState(false);
  const [fivewOpen, setFivewOpen] = useState<string | null>(null);
  const [revealTranscript, setRevealTranscript] = useState(false);
  const [showSuggest, setShowSuggest] = useState(false);

  // 生成中 = 非终态。关键：status 事件会把 status 置为阶段名 "source"，写作期 status 一直停在 "source"
  // 直到 done。若只白名单 connecting/running，会在「拿到字幕→首个 delta」之间误判为已完成 → 闪现空态、
  // 写作期不显示打字机光标。改为「不在终态集合即生成中」，覆盖 source 及未来任何阶段名。
  const TERMINAL_STATUS = new Set(["idle", "completed", "partial", "partial_local"]);
  const isGenerating = !TERMINAL_STATUS.has(status) && !status.endsWith("_snapshot");

  useEffect(() => setSavedPartial(loadSavedPartial()), []);

  // Gemini 久未完成（多半在限流排队）→ 提示可一键切 DeepSeek 重写（复用字幕与大纲，DeepSeek 额度足、很快）。
  useEffect(() => {
    if (!isGenerating || provider !== "gemini" || !capabilities?.deepseekAvailable) {
      setSlowHint(false);
      return;
    }
    const id = setTimeout(() => setSlowHint(true), 40000);
    return () => clearTimeout(id);
  }, [isGenerating, provider, startedAt, capabilities?.deepseekAvailable]);

  // 输入 URL 后自动查询可用字幕语言（防抖），填充下拉框——用户只能从「实际可用」里选。
  useEffect(() => {
    const url = youtubeUrl.trim();
    if (!url) {
      setAvailableLanguages([]);
      setLangStatus("idle");
      return;
    }
    let cancelled = false;
    setLangStatus("loading");
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/transcript/languages?v=${encodeURIComponent(url)}`);
        const data = (await response.json()) as { ok?: boolean; languages?: CaptionLanguage[] };
        if (cancelled) return;
        const langs = data.ok && Array.isArray(data.languages) ? data.languages : [];
        setAvailableLanguages(langs);
        setLangStatus(langs.length ? "done" : "none");
        setLangChoice((current) => (current && langs.some((l) => l.code === current) ? current : ""));
      } catch {
        if (!cancelled) setLangStatus("none");
      }
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [youtubeUrl]);

  async function generate(providerOverride?: LlmProvider) {
    const useProvider = providerOverride ?? provider;
    // 前置人机验证守卫：启用了 Turnstile 但还没拿到 token，就不发请求、不进流程节点，
    // 当场提示并把含验证控件的表单亮出来——避免进了进度剧场再被后端 invalid_request 拒。
    if (capabilities?.turnstileSiteKey && !turnstileToken) {
      notify("请先完成人机验证（Turnstile）再生成");
      if (status !== "idle") setComposeOpen(true);
      return;
    }
    abortRef.current?.abort(); // 中断上一条流（如有）
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setSlowHint(false);
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setSummaryStatus({});
    setLastSeq(0);
    setJobId(null);
    setSourceAudit(null);
    setRequirements(null);
    setTranscriptPreview(null);
    setTranscriptTokens(null);
    setProfile(null);
    setPipelineStage(null);
    setStageSummaries({});
    setGenSpec(null);
    setScore(null);
    setDegraded(null);
    setInterrupted(false);
    setQueueInfo(null);
    setShowSuggest(false);
    setRevealTranscript(false);
    setComposeOpen(false);
    setFivewOpen(null);
    setStartedAt(Date.now());
    setStatus("connecting");

    try {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ youtubeUrl, generationRequest, captionMode, provider: useProvider, tone, outputLang, mode: pipelineMode, lang: langChoice, turnstileToken }),
        signal: controller.signal
      });
      if (!response.ok) throw await readApiError(response, "stream_interrupted", `生成请求失败：${response.status}`);
      await consumeStream(response);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return; // 主动中断（切换/重跑）不报错
      setStatus("partial");
      setError(toAppErrorView(reason, "stream_interrupted", "流式生成中断"));
    } finally {
      // 本次请求已消费 token（Turnstile 一次性），重置控件以便下次重新验证。
      if (turnstileToken) setTurnstileResetKey((key) => key + 1);
    }
  }

  // 共享的 NDJSON 流消费器：rAF 批渲染 + 事件处理。generate 与 resume 共用同一套逻辑。
  async function consumeStream(response: Response) {
    let nextMarkdown = "";
    let sawTerminal = false; // 是否收到 done/error（终态）。没收到就说明流被「无声掐断」。
    // rAF 批渲染：把流入的 token 合并到一帧再 setMarkdown，避免每 token 全量重渲染（O(n²) 卡顿）。
    let pendingFlush = 0;
    const flushMarkdown = () => {
      pendingFlush = 0;
      setMarkdown(nextMarkdown);
    };
    const scheduleFlush = () => {
      if (!pendingFlush) pendingFlush = requestAnimationFrame(flushMarkdown);
    };

    await readNdjsonStream(response, (event) => {
      setJobId(event.jobId);
      setLastSeq(event.seq);

      if (event.type === "queue") {
        // 并发饱和排队中：显示「第 N 位 · 预计 X」，用户可感知。拿到槽位后续事件会清掉它。
        setQueueInfo({
          position: Number(event.payload.position ?? 1),
          ahead: Number(event.payload.ahead ?? 0),
          etaSeconds: Number(event.payload.etaSeconds ?? 0)
        });
      }
      if (event.type === "job" || event.type === "status" || event.type === "delta") {
        setQueueInfo(null); // 已被准入、开始干活 → 退出排队态
      }
      if (event.type === "job") setStatus(String(event.payload.status ?? "running"));
      if (event.type === "requirements") {
        setRequirements({
          userRequirement: String(event.payload.userRequirement ?? ""),
          rejectedRequests: Array.isArray(event.payload.rejectedRequests) ? (event.payload.rejectedRequests as string[]) : [],
          riskLevel: (event.payload.riskLevel as NormalizedRequirementsView["riskLevel"]) ?? "low"
        });
      }
      if (event.type === "status") {
        setStatus(String(event.payload.stage ?? "running"));
        setSourceAudit(parseSourceAudit(event.payload.sourceAudit));
        if (typeof event.payload.transcriptPreview === "string") setTranscriptPreview(event.payload.transcriptPreview);
        if (typeof event.payload.transcriptTokens === "number") setTranscriptTokens(event.payload.transcriptTokens);
        if (event.payload.profile) setProfile(event.payload.profile as ContentProfileView);
      }
      if (event.type === "stage") {
        const s = event.payload as PipelineStage;
        setPipelineStage(s);
        if (s.spec) setGenSpec(s.spec); // 蒸馏出的四类约束 → 落到「理解与判定」面板
        // 累积每个节点的一句话摘要（理解/切分/提炼/规划），在该节点下常驻显示「在干什么、产出什么」。
        setStageSummaries((prev) => {
          if (s.summary) return { ...prev, [s.stage]: s.summary };
          if (s.stage === "map" && s.total) return { ...prev, map: `并行提炼 ${s.done ?? 0}/${s.total} 片要点` };
          return prev;
        });
      }
      if (event.type === "score") {
        setScore(event.payload as unknown as ArticleScore);
      }
      if (event.type === "delta") {
        const text = typeof event.payload.text === "string" ? event.payload.text : "";
        nextMarkdown += text;
        scheduleFlush();
      }
      if (event.type === "checkpoint") {
        savePartial({ jobId: event.jobId, lastSeq: event.seq, partialMarkdown: nextMarkdown });
        setSavedPartial(loadSavedPartial());
      }
      if (event.type === "sections") {
        setSections(Array.isArray(event.payload.sections) ? (event.payload.sections as SectionSummary[]) : []);
      }
      if (event.type === "summary") {
        // 报告完成后服务端预生成的章节 5W1H：直接入库，点击即时展示（无需再请求）。
        const sid = typeof event.payload.sectionId === "string" ? event.payload.sectionId : "";
        const sum = event.payload.summary as FiveWOneH | undefined;
        if (sid && sum) {
          setSummaries((c) => ({ ...c, [sid]: sum }));
          setSummaryStatus((s) => {
            const n = { ...s };
            delete n[sid];
            return n;
          });
        }
      }
      if (event.type === "done") {
        sawTerminal = true;
        if (pendingFlush) cancelAnimationFrame(pendingFlush);
        setMarkdown(nextMarkdown);
        setStatus("completed");
        setPipelineStage(null);
        localStorage.removeItem(partialStorageKey);
        setSavedPartial(null);
        // 计入本浏览器历史（仅存轻量索引，正文按 jobId 从快照接口拉取）。
        if (event.jobId && nextMarkdown.trim()) {
          const title = String(event.payload.articleTitle ?? "").trim() || nextMarkdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || "未命名报告";
          pushHistory({ jobId: event.jobId, title, createdAt: Date.now(), chars: Number(event.payload.chars ?? nextMarkdown.length) });
        }
        const failed = Number(event.payload.failedSections ?? 0);
        // 闭环：status 变 completed → isGenerating=false → 生成中的全屏辉光自动消失，再弹 toast 收尾。
        if (event.payload.degraded && failed > 0) {
          setDegraded({ failed });
          notify(`报告已生成，但有 ${failed} 节因限流/网络失败，可点「续写失败章节」补全（不会从头重跑）`);
        } else {
          setDegraded(null);
          notify("✅ 已生成完成，可随意查看");
        }
      }
      if (event.type === "error") {
        sawTerminal = true;
        if (pendingFlush) cancelAnimationFrame(pendingFlush);
        setMarkdown(nextMarkdown);
        setStatus("partial");
        setError({
          code: String(event.payload.code ?? "stream_interrupted"),
          message: String(event.payload.message ?? "流式生成中断")
        });
      }
    });

    // 流已关闭却没收到 done/error：后端 worker 多半被运行时「无声掐断」（长任务撞执行限制/isolate 被回收/
    // 限流挂死），catch 根本没机会跑、发不出 error 事件。兜底：判定为中断 → 标 partial + 亮「续写」出口，
    // 不再像之前那样卡在「生成中」转圈无提示。续写用新 worker 从断点继续，正好绕开单次时长上限。
    if (!sawTerminal) {
      if (pendingFlush) cancelAnimationFrame(pendingFlush);
      setMarkdown(nextMarkdown);
      setStatus("partial");
      setPipelineStage(null);
      if (nextMarkdown.trim()) {
        setInterrupted(true);
        notify("⚠️ 生成中断（连接断开，可能服务端超时/被限流）——可从断点续写");
      } else {
        setError({ code: "stream_interrupted", message: "生成还没产出正文就中断了，请重试或换 DeepSeek。" });
      }
    }
  }

  // 断点续传：只补未完成章节、复用已完成章节（服务端从持久化的生成计划恢复），不从头重跑。
  async function resumeReport() {
    if (!jobId) {
      notify("没有可续写的任务");
      return;
    }
    setError(null);
    setInterrupted(false);
    setQueueInfo(null);
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("ndjson")) {
        // 非流式（application/json）：not_resumable / nothingToResume / 限流 / 繁忙——不动当前已生成的文章。
        // 注意：成功流是 application/x-ndjson，其字符串含 "json"，故必须按 "ndjson" 判定而非 "json"。
        const data = (await response.json().catch(() => ({}))) as { nothingToResume?: boolean; error?: { code?: string; message?: string } };
        if (!response.ok) {
          setError(toAppErrorView(data?.error, "not_resumable", "无法续写该任务，请重新生成"));
          notify(data?.error?.message ?? "无法续写，请重新生成");
          return;
        }
        if (data?.nothingToResume) {
          setDegraded(null);
          notify("没有需要续写的章节，已是最新");
          return;
        }
        return;
      }
      // 流式：现在才重置视图，从流里重建（已完成章节秒回 + 失败章节续跑）。
      setMarkdown("");
      setSections([]);
      setScore(null);
      setDegraded(null);
      setStartedAt(Date.now());
      setStatus("connecting");
      await consumeStream(response);
    } catch (reason) {
      setStatus("partial");
      setError(toAppErrorView(reason, "stream_interrupted", "续写中断"));
    }
  }

  // Gemini 太慢/限流 → 一键切 DeepSeek 重写：复用已抓字幕 + 大纲/切片（不重抓、不重规划），只换 provider 重写每章。
  async function switchToDeepSeek() {
    if (!jobId) {
      notify("任务还没开始，请稍候");
      return;
    }
    if (!capabilities?.deepseekAvailable) {
      notify("DeepSeek 未配置，无法切换");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setProvider("deepseek");
    setSlowHint(false);
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setSummaryStatus({});
    setScore(null);
    setDegraded(null);
    setInterrupted(false);
    setQueueInfo(null);
    setStartedAt(Date.now());
    setStatus("connecting");
    notify("已切到 DeepSeek 重写（复用字幕与大纲，不重抓）");
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/rerun`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "deepseek" }),
        signal: controller.signal
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("ndjson")) {
        const data = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
        setStatus("partial");
        setError(toAppErrorView(data?.error, "not_resumable", "暂时无法切换重写，请在表单切 DeepSeek 重新生成"));
        notify(data?.error?.message ?? "暂时无法切换重写");
        return;
      }
      await consumeStream(response);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setStatus("partial");
      setError(toAppErrorView(reason, "stream_interrupted", "重写中断"));
    }
  }

  function newReport() {
    setStatus("idle");
    setSlowHint(false);
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setSummaryStatus({});
    setScore(null);
    setSourceAudit(null);
    setTranscriptPreview(null);
    setError(null);
    setJobId(null);
    setLastSeq(0);
    setPipelineStage(null);
    setStageSummaries({});
    setComposeOpen(false);
    setStartedAt(null);
    setDegraded(null);
    setInterrupted(false);
    setQueueInfo(null);
  }

  async function restorePartial(partial: SavedPartial) {
    setError(null);
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(partial.jobId)}/snapshot`);
      if (!response.ok) throw new Error(`snapshot unavailable: ${response.status}`);
      const snapshot = (await response.json()) as JobSnapshot;
      if (!snapshot.recoverable) throw new Error("snapshot is not recoverable");
      setJobId(snapshot.jobId);
      setLastSeq(snapshot.lastSeq);
      setMarkdown(snapshot.markdown);
      setSections(snapshot.sections);
      setStatus(`${snapshot.status}_snapshot`);
      notify("已恢复上次草稿");
    } catch {
      setJobId(partial.jobId);
      setLastSeq(partial.lastSeq);
      setMarkdown(partial.partialMarkdown);
      setSections([]);
      setStatus("partial_local");
      notify("已恢复本地 partial 草稿");
    }
  }

  // 拉取某章 5W1H：带 loading/error 态（失败不污染全局 error，章内可见可重试）。
  async function fetchFiveW(sectionId: string) {
    if (!jobId) return;
    setSummaryStatus((s) => ({ ...s, [sectionId]: "loading" }));
    try {
      const response = await fetch(`/api/sections/${encodeURIComponent(sectionId)}/5w1h`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, provider, tone })
      });
      if (!response.ok) throw new Error(String(response.status));
      const summary = (await response.json()) as FiveWOneH;
      setSummaries((current) => ({ ...current, [sectionId]: summary }));
      setSummaryStatus((s) => {
        const next = { ...s };
        delete next[sectionId];
        return next;
      });
    } catch {
      setSummaryStatus((s) => ({ ...s, [sectionId]: "error" }));
    }
  }

  // 把正文滚动到第 idx 个章节（第 idx 个 <h2>）——无论当前读到哪都跳过去。
  function scrollArticleToChapter(idx: number) {
    requestAnimationFrame(() => {
      const scroller = document.querySelector(".paperScroll");
      const heads = scroller?.querySelectorAll("h2");
      (heads?.[idx] as HTMLElement | undefined)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function toggleFiveW(sectionId: string, idx?: number) {
    const opening = fivewOpen !== sectionId;
    setFivewOpen(opening ? sectionId : null);
    if (!opening) return;
    if (typeof idx === "number") scrollArticleToChapter(idx); // 展开同时，正文跳到对应章节
    if (!summaries[sectionId]) fetchFiveW(sectionId);
  }

  // —— 派生状态：把真实生成生命周期映射到原型的三阶段 + 时间线步进 ——
  const phase: "compose" | "generating" | "reading" =
    status === "idle"
      ? "compose"
      : isGenerating
        ? "generating"
        : error && !markdown
          ? "generating"
          : "reading";

  const stepIndex = (() => {
    if (status === "completed") return TIMELINE.length;
    if (score) return TIMELINE.findIndex((s) => s.key === "judge");
    if (pipelineStage) {
      const i = PIPELINE_KEYS.indexOf(pipelineStage.stage);
      if (i >= 0) return 3 + i;
    }
    if (markdown) return WRITE_IDX;
    if (sourceAudit) return 3;
    if (status === "connecting") return 0;
    if (isGenerating) return 2;
    return -1;
  })();

  const errored = Boolean(error) && phase === "generating";
  // 鉴权/验证类错误归到「鉴权校验」步，抓取类错误才归到 连接/拉取 步。
  const authError = error ? AUTH_ERROR_CODES.includes(error.code) : false;
  const erroredStep = authError ? 0 : sourceAudit ? 3 : 2;

  const commandProps = {
    youtubeUrl,
    generationRequest,
    captionMode,
    provider,
    tone,
    serviceAvailable: Boolean(capabilities?.serviceAvailable),
    deepseekAvailable: Boolean(capabilities?.deepseekAvailable),
    isGenerating,
    onUrl: setYoutubeUrl,
    onRequirement: setGenerationRequest,
    onCaptionMode: setCaptionMode,
    onProvider: setProvider,
    onTone: setTone,
    outputLang,
    onOutputLang: setOutputLang,
    pipelineMode,
    onPipelineMode: setPipelineMode,
    langChoice,
    availableLanguages,
    langStatus,
    onLangChoice: setLangChoice,
    turnstileSiteKey: capabilities?.turnstileSiteKey ?? null,
    turnstileResetKey,
    onTurnstileToken: setTurnstileToken
  };

  const mainClass =
    phase === "compose" ? "main compose" : phase === "reading" ? "main reading" : stepIndex >= WRITE_IDX ? "main streaming" : "main";

  const showStudioLayout = phase === "reading" || (phase === "generating" && stepIndex >= WRITE_IDX && !errored);

  // 目录/5W1H 流式：完成后用后端解析的 sections（有稳定 id，可点开 5W1H）；生成中后端还没发
  // sections 事件 → 用从流式正文实时解析的 liveSections，边写边长出来（打字机式增量）。
  const streamingSections = sections.length === 0;
  const displaySections = streamingSections ? parseLiveSections(markdown) : sections;

  return (
    <section className="view show workspace">
      {/* 任务进行中的全屏「工作辉光」；done 后 isGenerating=false 自动消失 → 闭环 */}
      {isGenerating && <div className="activeGlow" aria-hidden="true" />}
      <aside className="leftRail">
        <div className="wsSelect">
          Lede Studio <Icon name="chevron" />
        </div>
        <div className={isGenerating ? "runBadge active" : "runBadge"}>
          <span className="rIcon">
            <Icon name={isGenerating ? "spark" : phase === "reading" ? "check" : "doc"} />
          </span>
          <span className="rText">
            <strong>{phase === "compose" ? "待机" : phase === "reading" ? "已完成" : "生成中"}</strong>
            <small>{jobId ?? "填写参数开始"}</small>
          </span>
          <span className="rMeta">seq {lastSeq}</span>
        </div>

        {displaySections.length > 0 && (
          <div className="card pad tocCard">
            <div className="tocTitle">报告目录{streamingSections && <span className="tocLive">生成中</span>}</div>
            {displaySections.map((section) => (
              <button
                className="tocRow tocRowIn"
                key={section.id}
                type="button"
                disabled={streamingSections}
                onClick={() => !streamingSections && toggleFiveW(section.id, section.idx)}
              >
                <span className="num">{String(section.idx + 1).padStart(2, "0")}</span>
                <strong>{section.title}</strong>
              </button>
            ))}
          </div>
        )}

        <div className="card pad">
          <div className="miniInfo">
            <Icon name="storage" />
            <span className="k">存储</span>
            <span className="v good">{health?.ok ? "D1 / KV" : "checking"}</span>
          </div>
          <div className="miniInfo">
            <Icon name="caption" />
            <span className="k">抓取服务</span>
            <span className={capabilities?.serviceAvailable ? "v good" : "v"}>{capabilities?.serviceAvailable ? "在线" : "off"}</span>
          </div>
        </div>
      </aside>

      <div className={mainClass}>
        {phase === "compose" && <ComposeCard command={commandProps} onGenerate={generate} />}

        {phase !== "compose" && (
          <SummaryBar
            youtubeUrl={youtubeUrl}
            captionMode={captionMode}
            provider={provider}
            tone={tone}
            pipelineMode={pipelineMode}
            onClick={() => setComposeOpen(true)}
          />
        )}

        {/* 并发饱和排队（可感知）：只在全局并发打满时出现，给位次 + ETA；空出名额会自动开始。 */}
        {queueInfo && (
          <div className="queueBanner">
            <span className="qSpin" aria-hidden="true" />
            <span>
              <b>排队中 · 第 {queueInfo.position} 位</b>
              {queueInfo.ahead > 0 && <> · 前面还有 {queueInfo.ahead} 个任务</>}
              {queueInfo.etaSeconds > 0 && <> · 预计 {queueInfo.etaSeconds < 90 ? `约 ${queueInfo.etaSeconds} 秒` : `约 ${Math.ceil(queueInfo.etaSeconds / 60)} 分钟`}</>}
              <br />
              <small>当前全局并发已满，系统自动为你排队（保护服务、避免打挂）。空出名额即开始，请保持页面打开。</small>
            </span>
          </div>
        )}

        {/* 生成中限流说明 + 久未完成时主动给「切 DeepSeek 重写」的出口（复用字幕/大纲，不重抓）。 */}
        {isGenerating && provider === "gemini" && !queueInfo && (
          <div className="rateNote">
            <Icon name="spark" />
            <span>
              <b>免费 Gemini 账号有接口限流</b>：已主动<b>降并发排队</b>（稳定优先），过程偏慢是刻意取舍、不是性能问题。
              {slowHint && <> 已等较久，<b>多半正被限流</b>——可一键切到额度充足的 DeepSeek 重写（字幕与大纲都复用，很快）。</>}
            </span>
            {slowHint && capabilities?.deepseekAvailable && (
              <button className="miniBtn miniBtnAccent" type="button" onClick={switchToDeepSeek}>切到 DeepSeek 重写</button>
            )}
          </div>
        )}

        {phase === "generating" && !showStudioLayout && !queueInfo && (
          <Theater
            startedAt={startedAt}
            stepIndex={stepIndex}
            errored={errored}
            erroredStep={erroredStep}
            captionMode={captionMode}
            sourceAudit={sourceAudit}
            transcriptPreview={transcriptPreview}
            transcriptTokens={transcriptTokens}
            pipelineStage={pipelineStage}
            stageSummaries={stageSummaries}
            error={error}
            revealTranscript={revealTranscript}
            onToggleReveal={() => setRevealTranscript((v) => !v)}
            savedPartial={savedPartial}
            serviceAvailable={Boolean(capabilities?.serviceAvailable)}
            onRetryService={() => {
              setCaptionMode("service");
              notify("已切换自研服务，重新生成");
              generate();
            }}
            onRetryFixture={() => {
              setCaptionMode("fixture");
              notify("已退回示例字幕，重新生成");
              generate();
            }}
            onRestore={restorePartial}
            onEditForm={newReport}
          />
        )}

        {showStudioLayout && (
          <>
            <ProgressStrip stepIndex={stepIndex} done={phase === "reading"} startedAt={startedAt} />
            {/* 降级常驻提示：不依赖打分面板（自检可能也被限流挂掉），保证「续写」总能点到 */}
            {degraded && !isGenerating && (
              <div className="degradedBar">
                <span className="dTxt">⚠️ 有 {degraded.failed} 节因限流/网络失败，可只补这些章节、复用其余内容</span>
                <button className="miniBtn miniBtnAccent" type="button" onClick={resumeReport}>
                  <Icon name="restore" /> 续写失败章节
                </button>
              </div>
            )}
            {/* 流被无声掐断（后端 worker 被运行时杀掉、没发 error 事件）：兜底给「续写」出口，不再卡在生成中无提示。 */}
            {interrupted && !isGenerating && (
              <div className="degradedBar">
                <span className="dTxt">⚠️ 生成中断（连接断开 / 服务端超时或被限流）——可从断点续写，不会从头重跑</span>
                <button className="miniBtn miniBtnAccent" type="button" onClick={resumeReport}>
                  <Icon name="restore" /> 续写
                </button>
                {capabilities?.deepseekAvailable && (
                  <button className="miniBtn" type="button" onClick={switchToDeepSeek}>切 DeepSeek 重写</button>
                )}
              </div>
            )}
            {score && (
              <ScoreStrip
                score={score}
                showSuggest={showSuggest}
                onToggleSuggest={() => setShowSuggest((v) => !v)}
                onRegenerate={generate}
                onResume={resumeReport}
                resumable={Boolean(degraded)}
                disabled={isGenerating}
              />
            )}
            {showSuggest && score && score.suggestions.length > 0 && <SuggestPop suggestions={score.suggestions} />}
            {error && markdown && (
              <ErrorStrip
                error={error}
                savedPartial={savedPartial}
                serviceAvailable={Boolean(capabilities?.serviceAvailable)}
                onRestore={restorePartial}
                onRetryService={() => {
                  setCaptionMode("service");
                  notify("已切换自研服务，重新生成");
                  generate();
                }}
                onRetryFixture={() => {
                  setCaptionMode("fixture");
                  notify("已退回示例字幕，重新生成");
                  generate();
                }}
                onEditForm={newReport}
              />
            )}

            <div className="readBody">
              <div className="readMain">
                <Studio
                  markdown={markdown}
                  status={status}
                  jobId={jobId}
                  working={isGenerating}
                  notify={notify}
                  onNew={newReport}
                />
              </div>
              <div className="readSide">
                <SideFiveW sections={displaySections} summaries={summaries} summaryStatus={summaryStatus} fivewOpen={fivewOpen} onToggle={toggleFiveW} onRetry={fetchFiveW} live={streamingSections} />
                <SideAudit source={sourceAudit} />
                {phase === "reading" && (requirements || profile) && (
                  <SideUnderstanding requirements={requirements} profile={profile} genSpec={genSpec} transcriptTokens={transcriptTokens} />
                )}
                {phase === "reading" && transcriptPreview && (
                  <SideTranscript preview={transcriptPreview} segmentCount={sourceAudit?.kind === "transcript" ? sourceAudit.stats.segmentCount : null} />
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {composeOpen && (
        <ComposeOverlay
          command={commandProps}
          onClose={() => setComposeOpen(false)}
          onApply={() => {
            setComposeOpen(false);
            generate();
          }}
        />
      )}
    </section>
  );
}

async function readNdjsonStream(response: Response, onEvent: (event: StreamEvent) => void) {
  if (!response.body) throw new Error("响应没有可读流");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) onEvent(JSON.parse(line) as StreamEvent);
    }
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer) as StreamEvent);
}

async function readApiError(response: Response, fallbackCode: string, fallbackMessage: string): Promise<AppErrorView> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    const code = typeof body.error?.code === "string" ? body.error.code : fallbackCode;
    const message = typeof body.error?.message === "string" ? body.error.message : fallbackMessage;
    return { code, message };
  } catch {
    return { code: fallbackCode, message: fallbackMessage };
  }
}

render(<App />, document.getElementById("app")!);
