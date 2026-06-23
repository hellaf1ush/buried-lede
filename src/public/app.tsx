import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { markdownToSafeHtml } from "../utils/sanitize";
import "./styles.css";

type Capabilities = {
  proxyAvailable: boolean;
  queueEnabled: boolean;
  fixtureAvailable: boolean;
  models: { article: string; summary: string };
};

type Health = { ok: boolean; service: string; env: string };
type CaptionMode = "auto" | "direct" | "proxy" | "fixture";
type AppView = "workspace" | "console";

type StreamEvent = {
  jobId: string;
  seq: number;
  type: "job" | "status" | "requirements" | "delta" | "checkpoint" | "sections" | "done" | "error";
  payload: Record<string, unknown>;
};

type SectionSummary = { id: string; idx: number; title: string; level: number };
type FiveWOneH = { who: string; what: string; when: string; where: string; why: string; how: string };
type AppErrorView = { code: string; message: string };
type SavedPartial = { jobId: string; lastSeq: number; partialMarkdown: string };

type JobSnapshot = {
  jobId: string;
  status: string;
  markdown: string;
  sections: SectionSummary[];
  lastSeq: number;
  recoverable: boolean;
};

type AdminJob = {
  id: string;
  status: string;
  title: string | null;
  transcriptSource: string;
  model: string;
  createdAt: string;
  completedAt: string | null;
  lastSeq: number;
};

type AdminEvent = { seq: number; type: string; payload: unknown; createdAt: string };

const partialStorageKey = "yt_article_partial_v1";
const adminTokenKey = "tf_admin_token";

function App() {
  const [view, setView] = useState<AppView>("workspace");
  const [health, setHealth] = useState<Health | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [adminToken, setAdminToken] = useState(() => sessionStorage.getItem(adminTokenKey) ?? "");
  const [showLogin, setShowLogin] = useState(false);

  const adminAuthed = adminToken.length > 0;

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
  }

  function logout() {
    sessionStorage.removeItem(adminTokenKey);
    setAdminToken("");
    setView("workspace");
  }

  return (
    <main className="appShell">
      <TopBar
        view={view}
        health={health}
        adminAuthed={adminAuthed}
        onWorkspace={() => setView("workspace")}
        onConsole={() => (adminAuthed ? setView("console") : setShowLogin(true))}
        onLogin={() => setShowLogin(true)}
        onLogout={logout}
      />

      {view === "console" && adminAuthed ? (
        <ConsolePage
          token={adminToken}
          capabilities={capabilities}
          onOpenWorkspace={() => setView("workspace")}
        />
      ) : (
        <WorkspacePage capabilities={capabilities} health={health} />
      )}

      {showLogin && <LoginModal onClose={() => setShowLogin(false)} onLogin={login} />}
    </main>
  );
}

function TopBar(props: {
  view: AppView;
  health: Health | null;
  adminAuthed: boolean;
  onWorkspace: () => void;
  onConsole: () => void;
  onLogin: () => void;
  onLogout: () => void;
}) {
  return (
    <header className="topBar">
      <button className="brandButton" type="button" onClick={props.onWorkspace}>
        <span className="brandMark">TF</span>
        <span>
          <strong>Transcript Forge</strong>
          <small>AI Transcript to Article</small>
        </span>
      </button>

      <nav className="topNav" aria-label="Primary">
        <button className={props.view === "workspace" ? "navItem active" : "navItem"} onClick={props.onWorkspace} type="button">
          <Icon name="workspace" /> Workspace
        </button>
        <button className={props.view === "console" ? "navItem active" : "navItem"} onClick={props.onConsole} type="button">
          <Icon name="console" /> Console
        </button>
      </nav>

      <div className="systemHealth" aria-label="System health">
        <span className="healthChip">API {props.health?.ok ? "99.8%" : "..."}</span>
        <span className="healthChip">Workers {props.health?.env ?? "local"}</span>
      </div>

      <button className="adminButton" type="button" onClick={props.adminAuthed ? props.onLogout : props.onLogin}>
        <Icon name={props.adminAuthed ? "unlock" : "lock"} />
        {props.adminAuthed ? "Studio Admin" : "Encrypted"}
      </button>
    </header>
  );
}

function WorkspacePage({ capabilities, health }: { capabilities: Capabilities | null; health: Health | null }) {
  const [youtubeUrl, setYoutubeUrl] = useState("https://www.youtube.com/watch?v=xRh2sVcNXQ8");
  const [generationRequest, setGenerationRequest] = useState("写给 AI 产品经理，深度商业杂志风格");
  const [captionMode, setCaptionMode] = useState<CaptionMode>("fixture");
  const [captionSource, setCaptionSource] = useState("未开始");
  const [jobId, setJobId] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);
  const [markdown, setMarkdown] = useState("");
  const [sections, setSections] = useState<SectionSummary[]>([]);
  const [summaries, setSummaries] = useState<Record<string, FiveWOneH>>({});
  const [status, setStatus] = useState("idle");
  const [savedPartial, setSavedPartial] = useState<SavedPartial | null>(null);
  const [error, setError] = useState<AppErrorView | null>(null);
  const isGenerating = status === "connecting" || status === "running" || status === "transcript";

  useEffect(() => setSavedPartial(loadSavedPartial()), []);

  async function generate() {
    setError(null);
    setMarkdown("");
    setSections([]);
    setSummaries({});
    setLastSeq(0);
    setJobId(null);
    setStatus("connecting");

    try {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ youtubeUrl, generationRequest, captionMode })
      });
      if (!response.ok) throw new Error(`生成请求失败：${response.status}`);

      let nextMarkdown = "";
      await readNdjsonStream(response, (event) => {
        setJobId(event.jobId);
        setLastSeq(event.seq);

        if (event.type === "job") setStatus(String(event.payload.status ?? "running"));
        if (event.type === "status") {
          setStatus(String(event.payload.stage ?? "running"));
          if (typeof event.payload.source === "string") setCaptionSource(event.payload.source);
        }
        if (event.type === "delta") {
          const text = typeof event.payload.text === "string" ? event.payload.text : "";
          nextMarkdown += text;
          setMarkdown(nextMarkdown);
          savePartial({ jobId: event.jobId, lastSeq: event.seq, partialMarkdown: nextMarkdown });
          setSavedPartial(loadSavedPartial());
        }
        if (event.type === "checkpoint") {
          savePartial({ jobId: event.jobId, lastSeq: event.seq, partialMarkdown: nextMarkdown });
          setSavedPartial(loadSavedPartial());
        }
        if (event.type === "sections") {
          setSections(Array.isArray(event.payload.sections) ? (event.payload.sections as SectionSummary[]) : []);
        }
        if (event.type === "done") {
          setStatus("completed");
          localStorage.removeItem(partialStorageKey);
          setSavedPartial(null);
        }
        if (event.type === "error") {
          setStatus("partial");
          setError({
            code: String(event.payload.code ?? "stream_interrupted"),
            message: String(event.payload.message ?? "流式生成中断")
          });
        }
      });
    } catch (reason) {
      setStatus("partial");
      setError({ code: "stream_interrupted", message: reason instanceof Error ? reason.message : "流式生成中断" });
    }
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
    } catch {
      setJobId(partial.jobId);
      setLastSeq(partial.lastSeq);
      setMarkdown(partial.partialMarkdown);
      setSections([]);
      setStatus("partial_local");
    }
  }

  async function loadFiveWOneH(sectionId: string) {
    if (!jobId) return;
    setError(null);
    try {
      const response = await fetch(`/api/sections/${encodeURIComponent(sectionId)}/5w1h`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId })
      });
      if (!response.ok) throw new Error(`5W1H 请求失败：${response.status}`);
      const summary = (await response.json()) as FiveWOneH;
      setSummaries((current) => ({ ...current, [sectionId]: summary }));
    } catch (reason) {
      setError({ code: "section_summary_failed", message: reason instanceof Error ? reason.message : "5W1H 请求失败" });
    }
  }

  return (
    <div className="workspacePage">
      <aside className="leftRail">
        <div className="railSection">
          <span className="railLabel">Workspace</span>
          <div className="workspaceSelect">TF Editorial Studio <Icon name="chevron" /></div>
        </div>
        <StatusStack
          health={health}
          capabilities={capabilities}
          status={status}
          captionSource={captionSource}
          lastSeq={lastSeq}
          savedPartial={savedPartial}
          onRestore={restorePartial}
        />
        {sections.length > 0 && <SectionList sections={sections} onSummary={loadFiveWOneH} />}
      </aside>

      <section className="workspaceMain">
        <CommandPanel
          youtubeUrl={youtubeUrl}
          generationRequest={generationRequest}
          captionMode={captionMode}
          proxyAvailable={Boolean(capabilities?.proxyAvailable)}
          isGenerating={isGenerating}
          onUrl={setYoutubeUrl}
          onRequirement={setGenerationRequest}
          onCaptionMode={setCaptionMode}
          onGenerate={generate}
        />
        {error && <ErrorPanel error={error} savedPartial={savedPartial} onFixture={() => setCaptionMode("fixture")} onDirect={() => setCaptionMode("direct")} onRestore={restorePartial} />}
        <ArticleStudio markdown={markdown} status={status} jobId={jobId} sections={sections} summaries={summaries} onSummary={loadFiveWOneH} />
      </section>
    </div>
  );
}

function CommandPanel(props: {
  youtubeUrl: string;
  generationRequest: string;
  captionMode: CaptionMode;
  proxyAvailable: boolean;
  isGenerating: boolean;
  onUrl: (value: string) => void;
  onRequirement: (value: string) => void;
  onCaptionMode: (value: CaptionMode) => void;
  onGenerate: () => void;
}) {
  const modes: Array<{ value: CaptionMode; label: string; disabled?: boolean }> = [
    { value: "auto", label: "自动" },
    { value: "direct", label: "直连" },
    { value: "proxy", label: "代理", disabled: !props.proxyAvailable },
    { value: "fixture", label: "示例" }
  ];

  return (
    <section className="commandPanel" aria-label="Generation command">
      <div className="fieldBlock urlField">
        <label>YouTube URL</label>
        <input value={props.youtubeUrl} onInput={(event) => props.onUrl(event.currentTarget.value)} />
      </div>
      <div className="fieldBlock">
        <label>生成要求</label>
        <textarea value={props.generationRequest} onInput={(event) => props.onRequirement(event.currentTarget.value)} />
      </div>
      <div className="modeBlock" role="group" aria-label="字幕模式">
        {modes.map((mode) => (
          <button
            key={mode.value}
            type="button"
            className={props.captionMode === mode.value ? "modeButton active" : "modeButton"}
            disabled={mode.disabled}
            onClick={() => props.onCaptionMode(mode.value)}
          >
            {mode.label}
          </button>
        ))}
      </div>
      <button className="primaryAction" type="button" disabled={props.isGenerating} onClick={props.onGenerate}>
        <Icon name="spark" /> {props.isGenerating ? "生成中" : "生成文章"}
      </button>
    </section>
  );
}

function StatusStack(props: {
  health: Health | null;
  capabilities: Capabilities | null;
  status: string;
  captionSource: string;
  lastSeq: number;
  savedPartial: SavedPartial | null;
  onRestore: (partial: SavedPartial) => void;
}) {
  return (
    <div className="statusStack">
      <InfoRow icon="pulse" label="生成状态" value={props.status} />
      <InfoRow icon="caption" label="字幕来源" value={props.captionSource} />
      <InfoRow icon="storage" label="存储" value={props.health?.ok ? "D1 / KV ready" : "checking"} />
      <InfoRow icon="proxy" label="代理" value={props.capabilities?.proxyAvailable ? "configured" : "not configured"} />
      <InfoRow icon="sequence" label="Last seq" value={String(props.lastSeq)} />
      {props.savedPartial && (
        <button className="restoreButton" type="button" onClick={() => props.onRestore(props.savedPartial!)}>
          <Icon name="restore" /> 恢复上次 partial
        </button>
      )}
    </div>
  );
}

function SectionList({ sections, onSummary }: { sections: SectionSummary[]; onSummary: (sectionId: string) => void }) {
  return (
    <div className="railSection sectionRail">
      <span className="railLabel">Sections</span>
      {sections.map((section) => (
        <button className="sectionRow" key={section.id} type="button" onClick={() => onSummary(section.id)}>
          <span>{String(section.idx + 1).padStart(2, "0")}</span>
          <strong>{section.title}</strong>
        </button>
      ))}
    </div>
  );
}

function ArticleStudio(props: {
  markdown: string;
  status: string;
  jobId: string | null;
  sections: SectionSummary[];
  summaries: Record<string, FiveWOneH>;
  onSummary: (sectionId: string) => void;
}) {
  return (
    <section className="articleStudio" aria-label="Article studio">
      <div className="articleTop">
        <div>
          <span className="paperTag">作业快照</span>
          <span className={props.status.includes("completed") ? "completeDot" : "workingDot"}>{props.status}</span>
        </div>
        <div className="articleActions">
          <span>Job ID: {props.jobId ?? "pending"}</span>
          <button type="button"><Icon name="copy" /> 复制 ID</button>
          <button type="button"><Icon name="download" /> 下载</button>
        </div>
      </div>

      <div className="paperSurface">
        <article className="articlePaper">
          {props.markdown ? (
            <div dangerouslySetInnerHTML={{ __html: markdownToSafeHtml(props.markdown) }} />
          ) : (
            <div className="emptyArticle">
              <span className="brandMark large">TF</span>
              <h1>把字幕锻造成可读文章</h1>
              <p>输入 YouTube 链接，选择字幕模式，然后让 Worker 以 NDJSON 流式写作。文章完成后，章节级 5W1H 会出现在右侧。</p>
            </div>
          )}
        </article>

        <aside className="fivePanel">
          <h2>5W1H 概览</h2>
          {props.sections.length === 0 && <p className="muted">生成完成后，这里会显示章节工具。</p>}
          {props.sections.map((section) => (
            <div className="summaryBlock" key={section.id}>
              <button type="button" onClick={() => props.onSummary(section.id)}>
                <span>{section.title}</span>
                <strong>[5W1H]</strong>
              </button>
              {props.summaries[section.id] && <SummaryGrid summary={props.summaries[section.id]} />}
            </div>
          ))}
        </aside>
      </div>
    </section>
  );
}

function ConsolePage(props: { token: string; capabilities: Capabilities | null; onOpenWorkspace: () => void }) {
  const [jobs, setJobs] = useState<AdminJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadJobs();
  }, []);

  useEffect(() => {
    if (selectedJobId) loadJobDetail(selectedJobId);
  }, [selectedJobId]);

  async function adminFetch(path: string) {
    const response = await fetch(path, { headers: { Authorization: `Bearer ${props.token}` } });
    if (!response.ok) throw new Error(`Admin request failed: ${response.status}`);
    return response;
  }

  async function loadJobs() {
    try {
      setError(null);
      const response = await adminFetch("/api/admin/jobs?limit=30");
      const data = (await response.json()) as { jobs: AdminJob[] };
      setJobs(data.jobs);
      setSelectedJobId((current) => current ?? data.jobs[0]?.id ?? null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法读取后台历史");
    }
  }

  async function loadJobDetail(jobId: string) {
    try {
      setError(null);
      const [eventsResponse, snapshotResponse] = await Promise.all([
        adminFetch(`/api/admin/jobs/${encodeURIComponent(jobId)}/events`),
        fetch(`/api/jobs/${encodeURIComponent(jobId)}/snapshot`)
      ]);
      const eventsData = (await eventsResponse.json()) as { events: AdminEvent[] };
      setEvents(eventsData.events);
      setSnapshot(snapshotResponse.ok ? ((await snapshotResponse.json()) as JobSnapshot) : null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法读取 job 详情");
    }
  }

  const selectedJob = jobs.find((job) => job.id === selectedJobId) ?? null;

  return (
    <div className="consolePage">
      <aside className="consoleSidebar">
        <div className="consoleSelect">TF Editorial Studio <Icon name="chevron" /></div>
        <button className="consoleNav active" type="button"><Icon name="history" /> 历史记录</button>
        <button className="consoleNav" type="button"><Icon name="jobs" /> 作业管理</button>
        <button className="consoleNav" type="button"><Icon name="events" /> 事件日志</button>
        <button className="consoleNav" type="button"><Icon name="settings" /> 系统设置</button>
        <div className="consoleMetrics">
          <InfoRow icon="jobs" label="总作业数" value={String(jobs.length)} />
          <InfoRow icon="storage" label="队列" value={props.capabilities?.queueEnabled ? "enabled" : "disabled"} />
          <InfoRow icon="proxy" label="代理" value={props.capabilities?.proxyAvailable ? "ready" : "off"} />
        </div>
        <button className="tokenButton" type="button" onClick={props.onOpenWorkspace}>在 Workspace 中打开</button>
      </aside>

      <section className="jobHistory">
        <div className="panelHeader">
          <div>
            <h1>作业历史</h1>
            <p>登录后可查看最近生成、事件、snapshot 和章节状态。</p>
          </div>
          <button className="ghostButton" type="button" onClick={loadJobs}><Icon name="restore" /> 刷新</button>
        </div>
        <div className="searchBox"><Icon name="search" /> 搜索作业标题、来源或关键词...</div>
        <div className="jobList">
          {jobs.map((job) => (
            <button
              className={job.id === selectedJobId ? "jobRow selected" : "jobRow"}
              key={job.id}
              type="button"
              onClick={() => setSelectedJobId(job.id)}
            >
              <span className={job.status === "completed" ? "statusDot success" : "statusDot warn"} />
              <span>
                <strong>{job.title ?? "Untitled job"}</strong>
                <small>{job.transcriptSource} · {job.model}</small>
              </span>
              <time>{formatTime(job.createdAt)}</time>
              <Icon name="more" />
            </button>
          ))}
        </div>
        {error && <p className="consoleError">{error}</p>}
      </section>

      <section className="jobSnapshot">
        <div className="snapshotHeader">
          <div>
            <span className="paperTag">作业快照</span>
            <span className="completeDot">{selectedJob?.status ?? "empty"}</span>
          </div>
          <span>{selectedJob?.id ?? "No job selected"}</span>
        </div>

        <div className="snapshotPaper">
          {snapshot?.markdown ? (
            <div className="snapshotGrid">
              <article dangerouslySetInnerHTML={{ __html: markdownToSafeHtml(snapshot.markdown) }} />
              <aside>
                <h2>事件流</h2>
                {events.slice(-8).map((event) => (
                  <div className="eventRow" key={event.seq}>
                    <span>{event.seq}</span>
                    <strong>{event.type}</strong>
                    <small>{formatTime(event.createdAt)}</small>
                  </div>
                ))}
              </aside>
            </div>
          ) : (
            <div className="emptyArticle"><h1>暂无选中作业</h1><p>生成一次文章后，Console 会展示历史、事件和 snapshot。</p></div>
          )}
        </div>
      </section>
    </div>
  );
}

function LoginModal({ onClose, onLogin }: { onClose: () => void; onLogin: (token: string) => void }) {
  const [token, setToken] = useState("");

  return (
    <div className="modalBackdrop" role="presentation">
      <form
        className="loginModal"
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim()) onLogin(token.trim());
        }}
      >
        <button className="closeButton" type="button" onClick={onClose}>×</button>
        <span className="brandMark">TF</span>
        <h1>Encrypted Console</h1>
        <p>输入 ADMIN_TOKEN 后进入完整后台控制台。Token 只保存在本次浏览器会话。</p>
        <label>
          Admin Token
          <input value={token} type="password" autoFocus onInput={(event) => setToken(event.currentTarget.value)} />
        </label>
        <button className="primaryAction full" type="submit"><Icon name="unlock" /> 进入 Console</button>
      </form>
    </div>
  );
}

function SummaryGrid({ summary }: { summary: FiveWOneH }) {
  return (
    <dl className="summaryGrid">
      <dt>Who</dt><dd>{summary.who}</dd>
      <dt>What</dt><dd>{summary.what}</dd>
      <dt>When</dt><dd>{summary.when}</dd>
      <dt>Where</dt><dd>{summary.where}</dd>
      <dt>Why</dt><dd>{summary.why}</dd>
      <dt>How</dt><dd>{summary.how}</dd>
    </dl>
  );
}

function ErrorPanel({ error, savedPartial, onFixture, onDirect, onRestore }: {
  error: AppErrorView;
  savedPartial: SavedPartial | null;
  onFixture: () => void;
  onDirect: () => void;
  onRestore: (partial: SavedPartial) => void;
}) {
  return (
    <section className="errorPanel">
      <strong>{error.code}</strong>
      <p>{error.message}</p>
      <div className="errorActions">
        {error.code === "captcha_or_blocked" && <button type="button" onClick={onFixture}>改用示例字幕</button>}
        {error.code === "proxy_unavailable" && <button type="button" onClick={onDirect}>改用直连</button>}
        {error.code === "stream_interrupted" && savedPartial && <button type="button" onClick={() => onRestore(savedPartial)}>恢复 partial</button>}
      </div>
    </section>
  );
}

function InfoRow({ icon, label, value }: { icon: IconName; label: string; value: string }) {
  return (
    <div className="infoRow">
      <Icon name={icon} />
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

type IconName =
  | "workspace" | "console" | "lock" | "unlock" | "chevron" | "pulse" | "caption"
  | "storage" | "proxy" | "sequence" | "restore" | "spark" | "copy" | "download"
  | "history" | "jobs" | "events" | "settings" | "search" | "more";

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, string> = {
    workspace: "M4 5h16v14H4z M8 9h8 M8 13h5",
    console: "M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5",
    lock: "M7 10h10v9H7z M9 10V8a3 3 0 0 1 6 0v2",
    unlock: "M7 10h10v9H7z M9 10V8a3 3 0 0 1 5.5-1.7",
    chevron: "M8 10l4 4 4-4",
    pulse: "M4 13h4l2-6 4 10 2-4h4",
    caption: "M4 6h16v12H4z M7 14h4 M13 14h4",
    storage: "M5 7c0-2 14-2 14 0v10c0 2-14 2-14 0z M5 12c0 2 14 2 14 0",
    proxy: "M7 12a5 5 0 0 1 10 0 M5 18h14 M12 12v6",
    sequence: "M7 7h10 M7 12h10 M7 17h10",
    restore: "M8 8H4v-4 M5 9a7 7 0 1 1 1 8",
    spark: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z",
    copy: "M8 8h10v10H8z M6 16H4V4h12v2",
    download: "M12 4v10 M8 10l4 4 4-4 M5 19h14",
    history: "M4 12a8 8 0 1 0 2-5.3 M4 5v5h5 M12 8v5l3 2",
    jobs: "M5 5h14v14H5z M8 9h8 M8 13h8 M8 17h5",
    events: "M12 4v16 M6 8h12 M8 16h8",
    settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M4 12h2 M18 12h2 M12 4v2 M12 18v2",
    search: "M10 17a7 7 0 1 1 5-2l5 5",
    more: "M6 12h.1 M12 12h.1 M18 12h.1"
  };
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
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

function loadSavedPartial(): SavedPartial | null {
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

function savePartial(partial: SavedPartial) {
  localStorage.setItem(partialStorageKey, JSON.stringify(partial));
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

render(<App />, document.getElementById("app")!);
