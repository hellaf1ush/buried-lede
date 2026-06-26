import { useEffect, useRef } from "preact/hooks";
import type { ContentProfileView, ContentSourceAudit, FiveWOneH, GenLive, GenSpecView, JobVideoInfo, NormalizedRequirementsView, Notify, SectionSummary } from "../types";
import { formatMethod, formatTransport, routeTierLabel } from "../lib";
import { Icon } from "../Icon";
import { markdownToSafeHtml } from "../../utils/sanitize";

export function Studio({ markdown, status, jobId, working, live, notify, onNew }: { markdown: string; status: string; jobId: string | null; working: boolean; live?: GenLive | null; notify: Notify; onNew: () => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!working || !el) return;
    // 仅当用户已贴近底部时才自动跟随；用户向上滚动查看历史时不强行拽回——否则一吐字就被拉到底，像卡死/无法滚动。
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [markdown, working]);

  function copyId() {
    if (!jobId) return;
    navigator.clipboard?.writeText(jobId).then(() => notify("Job ID 已复制"));
  }
  function download() {
    if (!markdown) return;
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${jobId ?? "lede"}.md`;
    a.click();
    URL.revokeObjectURL(url);
    notify("开始下载 Markdown");
  }

  return (
    <section className="studio">
      <div className="studioTop">
        <div className="tabState">
          <span className="paperTag">报告</span>
          <span className={working ? "stateDot work" : "stateDot"}>{working ? "流式写作中" : `已完成 · ${status}`}</span>
        </div>
        <div className="studioActions">
          <span>Job ID: {jobId ?? "pending"}</span>
          <button className="miniBtn" type="button" onClick={copyId}>
            <Icon name="copy" /> 复制
          </button>
          <button className="miniBtn" type="button" onClick={download}>
            <Icon name="download" /> 下载
          </button>
          <button className="miniBtn" type="button" onClick={onNew}>
            <Icon name="spark" /> 新建
          </button>
        </div>
      </div>
      <div className="paperScroll" ref={scrollRef}>
        <div className="paper">
          {markdown ? (
            <>
              <div dangerouslySetInnerHTML={{ __html: markdownToSafeHtml(markdown) }} />
              {working && <span className="streamCursor" aria-label="生成中" />}
              {working && live && live.tone !== "writing" && (
                // 仅在「停顿」时浮出（思考/慢/重试）——写作中光标在动，已说明没卡死，不必加噪。
                <span className={`streamStatus ${live.tone}`}>
                  <span className="ssDots"><i /><i /><i /></span>
                  {live.label}
                  {live.chap && <span className="ssMeta"> · {live.chap}</span>}
                  {live.etaText && <span className="ssMeta"> · {live.etaText}</span>}
                </span>
              )}
            </>
          ) : working ? (
            // 等待首字：动效占位（旋转 + 骨架行流光 + 光标），明确「在生成」而非卡死。
            <div className="paperGen">
              <div className="paperGenHead">
                <span className="loadSpinner" />
                <span>{live?.label ? `${live.label}，马上开始逐字写作…` : "正在抓取字幕、理解与规划，马上开始逐字写作…"}</span>
                <span className="streamCursor" aria-label="生成中" />
              </div>
              <div className="genSkeleton">
                {[92, 98, 76, 88, 70, 94, 62].map((w, i) => (
                  <span className="skLine" key={i} style={{ width: `${w}%` }} />
                ))}
              </div>
            </div>
          ) : (
            // 已完成但正文为空（生成失败/被限流）——给明确失败态，而非营销占位。
            <div className="emptyState">
              <div className="bigMark">
                <span className="bm">L</span>
              </div>
              <h1>本次没有生成出正文</h1>
              <p>可能是字幕为空或接口限流。请点上方「新建」调整参数，或重试一次。</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function SideFiveW({
  sections,
  summaries,
  summaryStatus = {},
  fivewOpen,
  onToggle,
  onRetry,
  live = false
}: {
  sections: SectionSummary[];
  summaries: Record<string, FiveWOneH>;
  summaryStatus?: Record<string, "loading" | "error">;
  fivewOpen: string | null;
  onToggle: (id: string, idx: number) => void;
  onRetry?: (id: string) => void;
  live?: boolean;
}) {
  return (
    <div className="sideCard">
      <div className="sideHead">
        <h3>5W1H 概览</h3>
        <span className="badge">{live ? "生成中" : "逐章固定"}</span>
      </div>
      {sections.length > 0 ? (
        sections.map((section) =>
          live ? (
            // 生成中：随章节流式长出，仅展示标题（5W1H 待完成后可点开），带淡入动效。
            <div className="fwItem fwItemIn live" key={section.id}>
              <div className="fwBtn fwBtnLive">
                <span>{section.title}</span>
                <span className="fwDots"><i /><i /><i /></span>
              </div>
            </div>
          ) : (
            <div className={fivewOpen === section.id ? "fwItem fwItemIn open" : "fwItem fwItemIn"} key={section.id}>
              <button className="fwBtn" type="button" onClick={() => onToggle(section.id, section.idx)}>
                <span>{section.title}</span>
                <Icon name={fivewOpen === section.id ? "chevron" : "chevronR"} />
              </button>
              {fivewOpen === section.id &&
                (summaries[section.id] ? (
                  <SummaryGrid summary={summaries[section.id]} />
                ) : summaryStatus[section.id] === "error" ? (
                  // 不再静默空白：失败可见、可一键重试（多为接口限流，重试通常即成）。
                  <div className="fwState fwErr">
                    <span>5W1H 生成失败（多为接口限流）</span>
                    <button type="button" onClick={() => onRetry?.(section.id)}>重试</button>
                  </div>
                ) : (
                  <div className="fwState"><span className="loadSpinner" /> 正在生成 5W1H…</div>
                ))}
            </div>
          )
        )
      ) : (
        <p style={{ fontSize: "12px", color: "var(--faint)", lineHeight: 1.6 }}>章节拆解完成后，每一章的 5W1H 会固定显示在这里。</p>
      )}
    </div>
  );
}

export function SideAudit({ source }: { source: ContentSourceAudit | null }) {
  if (!source) {
    return (
      <div className="sideCard quiet">
        <div className="sideHead">
          <h3>来源审计</h3>
          <span className="badge">pending</span>
        </div>
        <div className="dRow">
          <Icon name="caption" />
          <span className="k">内容来源</span>
          <span className="v">等待抓取</span>
        </div>
      </div>
    );
  }

  if (source.kind === "video_understanding") {
    return (
      <div className="sideCard quiet">
        <div className="sideHead">
          <h3>来源审计</h3>
          <span className="badge">视频理解</span>
        </div>
        <div className="dRow"><Icon name="spark" /><span className="k">来源</span><span className="v">Gemini 视频理解</span></div>
        <div className="dRow"><Icon name="caption" /><span className="k">原始字幕</span><span className="v">否</span></div>
        <div className="dRow"><Icon name="sequence" /><span className="k">触发原因</span><span className="v">{source.fallbackFrom.errorCode}</span></div>
        <div className="dRow"><Icon name="proxy" /><span className="k">传输</span><span className="v">{formatTransport(source.transport)}</span></div>
        <div className="dRow"><Icon name="storage" /><span className="k">视频 ID</span><span className="v">{source.videoId}</span></div>
      </div>
    );
  }

  const attempts = source.attempts ?? [];
  return (
    <div className="sideCard quiet">
      <div className="sideHead">
        <h3>来源审计</h3>
        <span className="badge">原始字幕</span>
      </div>
      <div className="dRow"><Icon name="caption" /><span className="k">方法</span><span className="v">{formatMethod(source.method)}</span></div>
      <div className="dRow"><Icon name="proxy" /><span className="k">传输</span><span className="v">{formatTransport(source.transport)}</span></div>
      <div className="dRow"><Icon name="storage" /><span className="k">语言</span><span className="v">{source.language}</span></div>
      <div className="dRow"><Icon name="lock" /><span className="k">登录态</span><span className="v">{source.authenticated ? "是" : "否"}</span></div>
      <div className="dRow"><Icon name="sequence" /><span className="k">片段 / 字符</span><span className="v">{source.stats.segmentCount} / {source.stats.charCount}</span></div>
      {attempts.length > 0 && (
        <div className="attemptList">
          {attempts.map((a, idx) => (
            <span key={idx} className={`attemptPill ${a.status === "success" ? "ok" : a.status === "failed" ? "fail" : "skip"}`}>{a.id} · {a.status}</span>
          ))}
        </div>
      )}
    </div>
  );
}

export function SideUnderstanding({ requirements, profile, genSpec, transcriptTokens }: { requirements: NormalizedRequirementsView | null; profile: ContentProfileView | null; genSpec: GenSpecView | null; transcriptTokens: number | null }) {
  const riskLabel = requirements ? { low: "正常", medium: "可疑", high: "高风险已隔离" }[requirements.riskLevel] : "";
  const typeLabel: Record<string, string> = { interview: "访谈", panel: "多人讨论", monologue: "独白", lecture: "讲座", other: "其他" };
  return (
    <div className="sideCard quiet">
      <div className="sideHead">
        <h3>理解与判定</h3>
        <span className="badge">自动</span>
      </div>
      {requirements && (
        <>
          <div className="dRow"><Icon name="spark" /><span className="k">用户要求</span><span className="v">{requirements.userRequirement || "默认"}</span></div>
          <div className="dRow"><Icon name="lock" /><span className="k">安全风险</span><span className={requirements.riskLevel === "low" ? "v good" : "v"}>{riskLabel}</span></div>
          {requirements.rejectedRequests.length > 0 && (
            <div className="dRow"><Icon name="sequence" /><span className="k">已隔离指令</span><span className="v">{requirements.rejectedRequests.length}</span></div>
          )}
        </>
      )}
      {/* 题目「提升要求 1」：把自由文本要求蒸馏成四类约束并注入生成——这里透明回显。 */}
      {genSpec && (
        <>
          <div className="specSep">已解析的四类约束（注入生成）</div>
          <div className="dRow"><Icon name="spark" /><span className="k">任务类型</span><span className="v">{genSpec.taskType}</span></div>
          <div className="dRow"><Icon name="doc" /><span className="k">输出风格</span><span className="v">{genSpec.style}</span></div>
          <div className="dRow"><Icon name="caption" /><span className="k">目标受众</span><span className="v">{genSpec.audience}</span></div>
          <div className="dRow"><Icon name="sequence" /><span className="k">约束条件</span><span className="v">{[genSpec.avoid.join("、"), `篇幅 ${genSpec.lengthHint}`].filter(Boolean).join(" · ") || "无"}</span></div>
          {genSpec.focusPoints.length > 0 && <div className="dRow"><Icon name="sequence" /><span className="k">侧重</span><span className="v">{genSpec.focusPoints.join("、")}</span></div>}
          {genSpec.constraints && genSpec.constraints.length > 0 && (
            <div className="dRow"><Icon name="lock" /><span className="k">硬约束</span><span className="v">{genSpec.constraints.join("； ")}</span></div>
          )}
        </>
      )}
      {profile && (
        <>
          <div className="dRow"><Icon name="spark" /><span className="k">内容类型</span><span className="v">{typeLabel[profile.contentType] ?? profile.contentType} · {profile.format === "dialogue" ? "对话体" : "报告体"}</span></div>
          {profile.chapterCount > 0 && <div className="dRow"><Icon name="sequence" /><span className="k">章节对齐</span><span className="v">{profile.chapterCount} 个真章节</span></div>}
        </>
      )}
      {transcriptTokens != null && (
        <div className="dRow"><Icon name="storage" /><span className="k">路由档位</span><span className="v">{routeTierLabel(transcriptTokens)}</span></div>
      )}
      {profile?.reason && <p className="sideReason">{profile.reason}</p>}
    </div>
  );
}

export function SideTranscript({ preview, segmentCount }: { preview: string; segmentCount: number | null }) {
  return (
    <div className="sideCard quiet">
      <div className="sideHead">
        <h3>字幕原文</h3>
        <span className="badge">{segmentCount != null ? `${segmentCount} 段` : `${preview.length} 字`}</span>
      </div>
      <pre className="transcriptPrev">{preview}</pre>
    </div>
  );
}

// 视频信息（标题/频道/时长/简介）：工作台 / 历史 / 控制台三处共用同一组件，布局一致。
function fmtDuration(sec: number | null | undefined): string | null {
  if (!sec || sec <= 0) return null;
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
}

export function SideVideoInfo({ info }: { info: JobVideoInfo | null }) {
  if (!info || (!info.title && !info.channel && !info.description)) return null;
  const dur = fmtDuration(info.durationSeconds);
  return (
    <div className="sideCard quiet">
      <div className="sideHead">
        <h3>视频信息</h3>
        {dur && <span className="badge">{dur}</span>}
      </div>
      {info.title && (
        <div className="dRow"><Icon name="doc" /><span className="k">标题</span><span className="v">{info.title}</span></div>
      )}
      {info.channel && (
        <div className="dRow"><Icon name="spark" /><span className="k">频道</span><span className="v">{info.channel}</span></div>
      )}
      {info.description && <pre className="videoDesc">{info.description}</pre>}
    </div>
  );
}

export function SummaryGrid({ summary }: { summary: FiveWOneH }) {
  return (
    <dl className="summaryGrid">
      <dt>Who</dt>
      <dd>{summary.who}</dd>
      <dt>What</dt>
      <dd>{summary.what}</dd>
      <dt>When</dt>
      <dd>{summary.when}</dd>
      <dt>Where</dt>
      <dd>{summary.where}</dd>
      <dt>Why</dt>
      <dd>{summary.why}</dd>
      <dt>How</dt>
      <dd>{summary.how}</dd>
    </dl>
  );
}
