import { useState } from "preact/hooks";
import type { FiveWOneH, HistoryEntry, JobSnapshot, Notify } from "../types";
import { loadHistory, parseSourceAudit, removeHistory } from "../lib";
import { Icon } from "../Icon";
import { SideAudit, SideFiveW, SideTranscript } from "./reading";
import { markdownToSafeHtml } from "../../utils/sanitize";

// 时长秒数 → h:mm:ss / m:ss
function fmtDuration(sec: number | null): string | null {
  if (!sec || sec <= 0) return null;
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
}

// 历史报告页（公开态）：记录存本浏览器 localStorage，正文 + 章节 + 元信息按 jobId 从快照接口拉取；
// 章节 5W1H 点开时按 jobId+sectionId 现取（服务端从本次生成上下文出，不重传全文）——与工作台一致。
export function HistoryPage({ notify, onOpenWorkspace, onOpenConsole }: { notify: Notify; onOpenWorkspace: () => void; onOpenConsole: () => void }) {
  const [entries, setEntries] = useState<HistoryEntry[]>(() => loadHistory());
  const [openId, setOpenId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<Record<string, FiveWOneH>>({});
  const [summaryStatus, setSummaryStatus] = useState<Record<string, "loading" | "error">>({});
  const [fivewOpen, setFivewOpen] = useState<string | null>(null);

  async function open(jobId: string) {
    setOpenId(jobId);
    setSnapshot(null);
    setError(null);
    setSummaries({});
    setSummaryStatus({});
    setFivewOpen(null);
    setLoading(true);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/snapshot`);
      if (!res.ok) throw new Error(String(res.status));
      const snap = (await res.json()) as JobSnapshot;
      setSnapshot(snap);
      setSummaries(snap.summaries ?? {}); // 预生成的 5W1H 直接带出，点击即时展示
    } catch {
      setError("这条记录在服务端已不可用（正文留存有限，可能已过期）。");
    } finally {
      setLoading(false);
    }
  }

  // 点开某章 5W1H：与工作台同一个接口，只发 jobId + sectionId（不回传正文）；带 loading/error 态。
  async function fetchFiveW(sectionId: string) {
    if (!openId) return;
    setSummaryStatus((s) => ({ ...s, [sectionId]: "loading" }));
    try {
      const provider = snapshot?.model?.includes("deepseek") ? "deepseek" : "gemini";
      const res = await fetch(`/api/sections/${encodeURIComponent(sectionId)}/5w1h`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: openId, provider })
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as FiveWOneH;
      setSummaries((s) => ({ ...s, [sectionId]: data }));
      setSummaryStatus((s) => {
        const n = { ...s };
        delete n[sectionId];
        return n;
      });
    } catch {
      setSummaryStatus((s) => ({ ...s, [sectionId]: "error" }));
    }
  }

  // 把历史正文滚动到第 idx 个章节（第 idx 个 <h2>）。
  function scrollArticleToChapter(idx: number) {
    requestAnimationFrame(() => {
      const heads = document.querySelector(".paperScroll")?.querySelectorAll("h2");
      (heads?.[idx] as HTMLElement | undefined)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function toggleFiveW(sectionId: string, idx?: number) {
    const opening = fivewOpen !== sectionId;
    setFivewOpen(opening ? sectionId : null);
    if (!opening) return;
    if (typeof idx === "number") scrollArticleToChapter(idx);
    if (!summaries[sectionId]) fetchFiveW(sectionId);
  }

  function del(jobId: string, event: Event) {
    event.stopPropagation();
    setEntries(removeHistory(jobId));
    if (openId === jobId) {
      setOpenId(null);
      setSnapshot(null);
    }
    notify("已从历史移除");
  }

  function fmt(ts: number): string {
    return new Date(ts).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function prettySource(label?: string): string {
    if (!label) return "—";
    const parts = label.split(":");
    if (parts[1] === "fixture") return "示例字幕（内置）";
    if (parts[0] === "video_understanding") return "Gemini 视频理解";
    return `原始字幕 · ${parts[parts.length - 1] || ""}`;
  }

  // —— 详情视图：正文 + 统计信息 + 章节 5W1H（与工作台一致）——
  if (openId) {
    const meta = entries.find((e) => e.jobId === openId);
    return (
      <div className="main reading">
        <div className="historyDetailTop">
          <button className="miniBtn" type="button" onClick={() => { setOpenId(null); setSnapshot(null); }}>
            <Icon name="chevron" /> 返回历史
          </button>
          <strong className="hdTitle">{snapshot?.title || meta?.title || "报告"}</strong>
          <span className="hdId">{openId}</span>
        </div>
        <div className="readBody">
          <div className="readMain">
            <section className="studio">
              <div className="paperScroll">
                <div className="paper">
                  {loading ? (
                    <div className="paperGen">
                      <div className="paperGenHead">
                        <span className="loadSpinner" />
                        <span>正在从服务端拉取正文与章节…</span>
                      </div>
                    </div>
                  ) : error ? (
                    <div className="emptyState">
                      <div className="bigMark"><span className="bm">L</span></div>
                      <h1>无法打开这篇报告</h1>
                      <p>{error}</p>
                    </div>
                  ) : snapshot ? (
                    <div dangerouslySetInnerHTML={{ __html: markdownToSafeHtml(snapshot.markdown) }} />
                  ) : null}
                </div>
              </div>
            </section>
          </div>
          {snapshot && !error && (
            <div className="readSide">
              <div className="sideCard quiet">
                <div className="sideHead">
                  <h3>本篇信息</h3>
                  <span className="badge">{snapshot.status === "completed" ? "已完成" : snapshot.status}</span>
                </div>
                <div className="dRow"><Icon name="doc" /><span className="k">字数</span><span className="v">{(snapshot.chars ?? snapshot.markdown.length).toLocaleString()} 字</span></div>
                <div className="dRow"><Icon name="sequence" /><span className="k">章节</span><span className="v">{snapshot.sections.length} 章</span></div>
                <div className="dRow"><Icon name="spark" /><span className="k">模型</span><span className="v">{snapshot.model ?? "—"}</span></div>
                <div className="dRow"><Icon name="caption" /><span className="k">字幕来源</span><span className="v">{prettySource(snapshot.transcriptSource)}</span></div>
                <div className="dRow"><Icon name="storage" /><span className="k">生成时间</span><span className="v">{snapshot.createdAt ? fmt(new Date(snapshot.createdAt).getTime()) : "—"}</span></div>
              </div>
              {/* 视频信息（标题/频道/时长/简介）——与工作台一致，历史也带着 */}
              {snapshot.videoInfo && (snapshot.videoInfo.title || snapshot.videoInfo.channel || snapshot.videoInfo.description) && (
                <div className="sideCard quiet">
                  <div className="sideHead">
                    <h3>视频信息</h3>
                    {fmtDuration(snapshot.videoInfo.durationSeconds) && <span className="badge">{fmtDuration(snapshot.videoInfo.durationSeconds)}</span>}
                  </div>
                  {snapshot.videoInfo.title && <div className="dRow"><Icon name="doc" /><span className="k">标题</span><span className="v">{snapshot.videoInfo.title}</span></div>}
                  {snapshot.videoInfo.channel && <div className="dRow"><Icon name="spark" /><span className="k">频道</span><span className="v">{snapshot.videoInfo.channel}</span></div>}
                  {snapshot.videoInfo.description && <pre className="videoDesc">{snapshot.videoInfo.description}</pre>}
                </div>
              )}
              {/* 来源审计 + 字幕原文：复用工作台的两块面板 */}
              {parseSourceAudit(snapshot.sourceAudit) && <SideAudit source={parseSourceAudit(snapshot.sourceAudit)} />}
              {snapshot.transcriptPreview && <SideTranscript preview={snapshot.transcriptPreview} segmentCount={null} />}
              <SideFiveW sections={snapshot.sections} summaries={summaries} summaryStatus={summaryStatus} fivewOpen={fivewOpen} onToggle={toggleFiveW} onRetry={fetchFiveW} />
            </div>
          )}
        </div>
      </div>
    );
  }

  // —— 列表视图 ——
  return (
    <div className="main historyPage">
      <div className="historyHead">
        <h2>历史报告</h2>
        <p>本浏览器生成过的报告（仅缓存在你本地，共 {entries.length} 条）。点击查看，正文 / 章节 / 5W1H 按 ID 从服务端拉取。</p>
        <p className="historyNote">
          <Icon name="bulb" />
          <span>
            设计取舍：未做账号体系与服务端「我的历史」，个人记录只缓存在本浏览器，以避免不必要的工程复杂度。需要服务端全量记录与详情（作业 / 事件 / 快照），请进{" "}
            <button type="button" className="lnk" onClick={onOpenConsole}>控制台</button>（需 ADMIN_TOKEN）查看。
          </span>
        </p>
      </div>
      {entries.length === 0 ? (
        <div className="emptyState">
          <div className="bigMark"><span className="bm">L</span></div>
          <h1>还没有历史记录</h1>
          <p>在工作台生成一篇报告后，会自动出现在这里。</p>
          <button className="primaryBtn" type="button" onClick={onOpenWorkspace}>
            <Icon name="spark" /> 去生成
          </button>
        </div>
      ) : (
        <div className="historyGrid">
          {entries.map((entry) => (
            <button className="historyCard" key={entry.jobId} type="button" onClick={() => open(entry.jobId)}>
              <span className="hcDel" title="移除" onClick={(event) => del(entry.jobId, event)}>×</span>
              <div className="hcTitle">{entry.title || "未命名报告"}</div>
              <div className="hcMeta">
                <span>{fmt(entry.createdAt)}</span>
                <span>{entry.chars.toLocaleString()} 字</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
