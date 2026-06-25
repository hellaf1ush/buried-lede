import { useState } from "preact/hooks";
import type { HistoryEntry, JobSnapshot, Notify } from "../types";
import { loadHistory, removeHistory } from "../lib";
import { Icon } from "../Icon";
import { markdownToSafeHtml } from "../../utils/sanitize";

// 历史报告页（公开态）：记录存本浏览器 localStorage，正文按 jobId 从快照接口拉取。
export function HistoryPage({ notify, onOpenWorkspace }: { notify: Notify; onOpenWorkspace: () => void }) {
  const [entries, setEntries] = useState<HistoryEntry[]>(() => loadHistory());
  const [openId, setOpenId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(jobId: string) {
    setOpenId(jobId);
    setSnapshot(null);
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/snapshot`);
      if (!res.ok) throw new Error(String(res.status));
      setSnapshot((await res.json()) as JobSnapshot);
    } catch {
      setError("这条记录在服务端已不可用（正文留存有限，可能已过期）。");
    } finally {
      setLoading(false);
    }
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

  // —— 详情视图：渲染该 jobId 的正文 ——
  if (openId) {
    const meta = entries.find((e) => e.jobId === openId);
    return (
      <div className="main reading">
        <div className="historyDetailTop">
          <button className="miniBtn" type="button" onClick={() => { setOpenId(null); setSnapshot(null); }}>
            <Icon name="chevron" /> 返回历史
          </button>
          <strong className="hdTitle">{meta?.title || "报告"}</strong>
          <span className="hdId">{openId}</span>
        </div>
        <div className="readMain">
          <section className="studio">
            <div className="paperScroll">
              <div className="paper">
                {loading ? (
                  <div className="paperGen">
                    <div className="paperGenHead">
                      <span className="loadSpinner" />
                      <span>正在从服务端拉取正文…</span>
                    </div>
                  </div>
                ) : error ? (
                  <div className="emptyState">
                    <div className="bigMark">
                      <span className="bm">L</span>
                    </div>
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
      </div>
    );
  }

  // —— 列表视图 ——
  return (
    <div className="main historyPage">
      <div className="historyHead">
        <h2>历史报告</h2>
        <p>本浏览器生成过的报告（仅存在你本地，共 {entries.length} 条）。点击查看，正文按 ID 从服务端拉取。</p>
      </div>
      {entries.length === 0 ? (
        <div className="emptyState">
          <div className="bigMark">
            <span className="bm">L</span>
          </div>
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
