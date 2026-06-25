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
        <HistoryPage notify={notify} onOpenWorkspace={() => setView("workspace")} />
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
  const [score, setScore] = useState<ArticleScore | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);
  const [markdown, setMarkdown] = useState("");
  const [sections, setSections] = useState<SectionSummary[]>([]);
  const [summaries, setSummaries] = useState<Record<string, FiveWOneH>>({});
  const [status, setStatus] = useState("idle");
  const [savedPartial, setSavedPartial] = useState<SavedPartial | null>(null);
  const [error, setError] = useState<AppErrorView | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);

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

  async function generate() {
    // 前置人机验证守卫：启用了 Turnstile 但还没拿到 token，就不发请求、不进流程节点，
    // 当场提示并把含验证控件的表单亮出来——避免进了进度剧场再被后端 invalid_request 拒。
    if (capabilities?.turnstileSiteKey && !turnstileToken) {
      notify("请先完成人机验证（Turnstile）再生成");
      if (status !== "idle") setComposeOpen(true);
      return;
    }
    setError(null);
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setLastSeq(0);
    setJobId(null);
    setSourceAudit(null);
    setRequirements(null);
    setTranscriptPreview(null);
    setTranscriptTokens(null);
    setProfile(null);
    setPipelineStage(null);
    setScore(null);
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
        body: JSON.stringify({ youtubeUrl, generationRequest, captionMode, provider, tone, outputLang, mode: pipelineMode, lang: langChoice, turnstileToken })
      });
      if (!response.ok) throw await readApiError(response, "stream_interrupted", `生成请求失败：${response.status}`);

      let nextMarkdown = "";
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

        if (event.type === "job") setStatus(String(event.payload.status ?? "running"));
        if (event.type === "requirements") {
          setRequirements({
            userRequirement: String(event.payload.userRequirement ?? ""),
            rejectedRequests: Array.isArray(event.payload.rejectedRequests)
              ? (event.payload.rejectedRequests as string[])
              : [],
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
          setPipelineStage(event.payload as PipelineStage);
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
        if (event.type === "done") {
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
          if (event.payload.degraded && failed > 0) {
            notify(`报告已生成，但有 ${failed} 节因限流/网络失败，可点「重新生成」重试`);
          } else {
            notify("报告生成完成");
          }
        }
        if (event.type === "error") {
          if (pendingFlush) cancelAnimationFrame(pendingFlush);
          setMarkdown(nextMarkdown);
          setStatus("partial");
          setError({
            code: String(event.payload.code ?? "stream_interrupted"),
            message: String(event.payload.message ?? "流式生成中断")
          });
        }
      });
    } catch (reason) {
      setStatus("partial");
      setError(toAppErrorView(reason, "stream_interrupted", "流式生成中断"));
    } finally {
      // 本次请求已消费 token（Turnstile 一次性），重置控件以便下次重新验证。
      if (turnstileToken) setTurnstileResetKey((key) => key + 1);
    }
  }

  function newReport() {
    setStatus("idle");
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setScore(null);
    setSourceAudit(null);
    setTranscriptPreview(null);
    setError(null);
    setJobId(null);
    setLastSeq(0);
    setPipelineStage(null);
    setComposeOpen(false);
    setStartedAt(null);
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

  async function loadFiveWOneH(sectionId: string) {
    if (!jobId || summaries[sectionId]) return;
    setError(null);
    try {
      const response = await fetch(`/api/sections/${encodeURIComponent(sectionId)}/5w1h`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, provider, tone })
      });
      if (!response.ok) throw await readApiError(response, "section_summary_failed", `5W1H 请求失败：${response.status}`);
      const summary = (await response.json()) as FiveWOneH;
      setSummaries((current) => ({ ...current, [sectionId]: summary }));
    } catch (reason) {
      setError(toAppErrorView(reason, "section_summary_failed", "5W1H 请求失败"));
    }
  }

  function toggleFiveW(sectionId: string) {
    const next = fivewOpen === sectionId ? null : sectionId;
    setFivewOpen(next);
    if (next) loadFiveWOneH(next);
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
                onClick={() => !streamingSections && toggleFiveW(section.id)}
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

        {phase === "generating" && !showStudioLayout && (
          <Theater
            startedAt={startedAt}
            stepIndex={stepIndex}
            errored={errored}
            erroredStep={erroredStep}
            sourceAudit={sourceAudit}
            transcriptPreview={transcriptPreview}
            transcriptTokens={transcriptTokens}
            pipelineStage={pipelineStage}
            error={error}
            revealTranscript={revealTranscript}
            onToggleReveal={() => setRevealTranscript((v) => !v)}
            savedPartial={savedPartial}
            serviceAvailable={Boolean(capabilities?.serviceAvailable)}
            onRetryService={() => {
              setCaptionMode("service");
              notify("已切换香港服务，重新生成");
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
            {score && (
              <ScoreStrip
                score={score}
                showSuggest={showSuggest}
                onToggleSuggest={() => setShowSuggest((v) => !v)}
                onRegenerate={generate}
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
                  notify("已切换香港服务，重新生成");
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
                <SideFiveW sections={displaySections} summaries={summaries} fivewOpen={fivewOpen} onToggle={toggleFiveW} live={streamingSections} />
                <SideAudit source={sourceAudit} />
                {phase === "reading" && (requirements || profile) && (
                  <SideUnderstanding requirements={requirements} profile={profile} transcriptTokens={transcriptTokens} />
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
