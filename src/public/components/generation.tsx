import { Fragment } from "preact";
import type { ComponentChildren } from "preact";
import type { AppErrorView, ArticleScore, CaptionMode, ContentSourceAudit, GenLive, LlmProvider, PipelineStage, ProviderAttempt, SavedPartial, ToneLevel } from "../types";
import { canDowngradeError, TIMELINE, WRITE_IDX } from "../constants";
import { clampPct, formatMethod, formatTransport, routeTierLabel, useElapsed } from "../lib";
import { Icon } from "../Icon";

export function SummaryBar(props: {
  youtubeUrl: string;
  captionMode: CaptionMode;
  provider: LlmProvider;
  tone: ToneLevel;
  pipelineMode: "quick" | "deep";
  onClick: () => void;
}) {
  const sourceLabel = { auto: "自动", service: "自研服务", fixture: "示例字幕" }[props.captionMode];
  const toneLabel = { rigorous: "严谨", balanced: "均衡", lively: "活跃" }[props.tone];
  const shortUrl = props.youtubeUrl.replace(/^https?:\/\/(www\.)?/, "");
  return (
    <div className="summaryBar" onClick={props.onClick}>
      <span className="sTitle">
        <Icon name="doc" /> {shortUrl}
      </span>
      <div className="sChips">
        <span className="sChip">
          来源 <b>{sourceLabel}</b>
        </span>
        <span className="sChip">
          模型 <b>{props.provider === "gemini" ? "Gemini" : "DeepSeek"}</b>
        </span>
        <span className="sChip">
          文风 <b>{toneLabel}</b>
        </span>
        <span className="sChip">{props.pipelineMode === "deep" ? "深度精读" : "快速概览"}</span>
      </div>
      <span className="expandIc">
        <Icon name="settings" />
      </span>
    </div>
  );
}

export function Theater(props: {
  startedAt: number | null;
  stepIndex: number;
  errored: boolean;
  erroredStep: number;
  captionMode: CaptionMode;
  sourceAudit: ContentSourceAudit | null;
  transcriptPreview: string | null;
  transcriptTokens: number | null;
  pipelineStage: PipelineStage | null;
  stageSummaries: Record<string, string>;
  error: AppErrorView | null;
  revealTranscript: boolean;
  onToggleReveal: () => void;
  savedPartial: SavedPartial | null;
  serviceAvailable: boolean;
  onRetryService: () => void;
  onRetryFixture: () => void;
  onRestore: (partial: SavedPartial) => void;
  onEditForm: () => void;
}) {
  const elapsed = useElapsed(props.startedAt, !props.errored);
  return (
    <div className="theater">
      <div className="theaterHead">
        <h2>正在生成报告</h2>
        <span className="elapsed">{props.errored ? "已中断" : `${elapsed}s`}</span>
      </div>
      <div className="timeline">
        {TIMELINE.slice(0, WRITE_IDX).map((step, i) => (
          <TimelineStep key={step.key} step={step} i={i} {...props} />
        ))}
      </div>
    </div>
  );
}

export function TimelineStep(props: {
  step: { key: string; label: string };
  i: number;
  stepIndex: number;
  errored: boolean;
  erroredStep: number;
  captionMode: CaptionMode;
  sourceAudit: ContentSourceAudit | null;
  transcriptPreview: string | null;
  transcriptTokens: number | null;
  pipelineStage: PipelineStage | null;
  stageSummaries: Record<string, string>;
  error: AppErrorView | null;
  revealTranscript: boolean;
  onToggleReveal: () => void;
  savedPartial: SavedPartial | null;
  serviceAvailable: boolean;
  onRetryService: () => void;
  onRetryFixture: () => void;
  onRestore: (partial: SavedPartial) => void;
  onEditForm: () => void;
}) {
  const { step, i } = props;
  const isErr = props.errored && i === props.erroredStep;
  const state = isErr ? "error" : props.stepIndex > i ? "done" : props.stepIndex === i ? "active" : "pending";
  const audit = props.sourceAudit?.kind === "transcript" ? props.sourceAudit : null;
  const isFixture = props.captionMode === "fixture"; // 示例字幕已内置 → 不走 YouTube 抓取

  let detail: ComponentChildren = null;
  if (step.key === "auth" && state !== "pending") {
    detail = <div className="tlDetail">Turnstile 与限流配额校验</div>;
  }
  if (step.key === "connect") {
    const list: ProviderAttempt[] =
      audit?.attempts ?? (props.sourceAudit?.kind === "video_understanding" ? props.sourceAudit.fallbackFrom.attempts ?? [] : []);
    detail = isFixture ? (
      <div className="attemptRow"><span className="attemptPill skip">已内置字幕 · 跳过抓取链路</span></div>
    ) : (
      <div className="attemptRow">
        {list.length > 0 ? (
          list.map((a, idx) => <span key={idx} className={`attemptPill ${a.status === "success" ? "ok" : a.status === "failed" ? "fail" : "skip"}`}>{a.id} · {a.status}</span>)
        ) : (
          <span className={`attemptPill ${state === "pending" ? "skip" : "ok"}`}>抓取链路 · {state === "pending" ? "…" : "连接中"}</span>
        )}
      </div>
    );
  }
  if (step.key === "fetch" && !isErr) {
    if (state !== "pending" && audit) {
      detail = (
        <>
          <div className="auditChips">
            {isFixture && <span className="auditChip skipChip">⤼ 跳过 YouTube 抓取 · 直接用内置字幕</span>}
            <span className="auditChip">方法 <b>{formatMethod(audit.method)}</b></span>
            <span className="auditChip">传输 <b>{formatTransport(audit.transport)}</b></span>
            <span className="auditChip">语言 <b>{audit.language}</b></span>
            <span className="auditChip">片段/字符 <b>{audit.stats.segmentCount} / {audit.stats.charCount}</b></span>
            {props.transcriptTokens != null && <span className="auditChip">约 <b>{props.transcriptTokens.toLocaleString()} token</b> · {routeTierLabel(props.transcriptTokens)}</span>}
          </div>
          {props.transcriptPreview && (
            <>
              <button className="revealBtn" type="button" onClick={props.onToggleReveal}>
                <Icon name={props.revealTranscript ? "chevron" : "chevronR"} /> {props.revealTranscript ? "收起" : "查看"}字幕原文
              </button>
              {props.revealTranscript && <pre className="transcriptPrev">{props.transcriptPreview}</pre>}
            </>
          )}
        </>
      );
    }
  }
  // 流程节点摘要：理解要求 / 切分字幕 / 提炼要点 / 规划结构——展示后端推来的一句话「在干什么、产出什么」，
  // 让用户看懂每一步而不是干等转圈（结合 LLM 蒸馏/规划的真实产出）。
  if (["distill", "chunk", "map", "plan"].includes(step.key) && state !== "pending" && props.stageSummaries[step.key]) {
    detail = <div className="tlDetail">{props.stageSummaries[step.key]}</div>;
  }

  // 出错步：无论落在哪一步，都覆盖渲染错误卡——降级按钮仅对抓取类错误显示，「返回表单」始终可用。
  if (isErr && props.error) {
    const downgradeable = canDowngradeError(props.error.code);
    detail = (
      <div className="tlError">
        <strong>{props.error.code}</strong>
        <p>{props.error.message}</p>
        <div className="acts">
          <button type="button" onClick={props.onEditForm}>返回表单重新填写</button>
          {downgradeable && props.serviceAvailable && <button type="button" onClick={props.onRetryService}>改用自研服务</button>}
          {downgradeable && <button type="button" onClick={props.onRetryFixture}>退回示例字幕</button>}
          {props.savedPartial && <button type="button" onClick={() => props.onRestore(props.savedPartial!)}>恢复 partial</button>}
        </div>
      </div>
    );
  }

  const node =
    state === "done" ? <Icon name="check" /> : state === "error" ? "!" : state === "active" ? <span className="spinner" /> : i + 1;
  const right =
    state === "active" ? null : state === "done" ? <span className="tlTime">✓</span> : null;

  return (
    <div className={`tlStep ${state}`}>
      <div className="tlNode">{node}</div>
      <div className="tlBody">
        <span className="tlLabel">{step.label}</span>
        {detail}
      </div>
      <div>{right}</div>
    </div>
  );
}

export function ProgressStrip({ stepIndex, done, startedAt, live, requested, actual }: { stepIndex: number; done: boolean; startedAt: number | null; live?: GenLive | null; requested?: string; actual?: string | null }) {
  const elapsed = useElapsed(startedAt, !done);
  const detail = live ? [live.label, live.chap, live.etaText || `${elapsed}s`].filter(Boolean).join(" · ") : `逐段写作中… ${elapsed}s`;
  // 常驻 model chip：实际 != 请求时显示「Gemini → DeepSeek」+ ⚠️ 角标；一致则只显示当前 model。
  // 用户截图问题：toast 一闪而过、看完文章不知道 model 是否切换过——给一个**持久可见**的强感知。
  const requestedLabel = requested === "deepseek" ? "DeepSeek" : requested === "gemini" ? "Gemini" : "";
  const actualLabel = actual === "deepseek" ? "DeepSeek" : actual === "gemini" ? "Gemini" : "";
  const switched = !!actualLabel && !!requestedLabel && actualLabel !== requestedLabel;
  return (
    <div className="progressStrip">
      <div className="stripSteps">
        {TIMELINE.map((step, i) => {
          const st = done || stepIndex > i ? "done" : stepIndex === i ? "active" : "";
          return (
            <Fragment key={step.key}>
              <span className={`stripStep ${st}`}>
                <span className="sd" />
                {step.label}
              </span>
              {i < TIMELINE.length - 1 && <span className="arrow">›</span>}
            </Fragment>
          );
        })}
      </div>
      {requestedLabel && (
        <span className={switched ? "modelChip switched" : "modelChip"} title={switched ? `用户选 ${requestedLabel}，因限流自动切到 ${actualLabel}` : `当前 ${actualLabel || requestedLabel}`}>
          {switched ? <>⚠️ {requestedLabel} → {actualLabel}</> : <>● {actualLabel || requestedLabel}</>}
        </span>
      )}
      <span className={`stripState${live && live.tone !== "writing" ? " busy" : ""}`}>{done ? "✓ 完成" : detail}</span>
    </div>
  );
}

export function ScoreStrip({ score, showSuggest, onToggleSuggest, onRegenerate, onResume, resumable, disabled }: { score: ArticleScore; showSuggest: boolean; onToggleSuggest: () => void; onRegenerate: () => void; onResume?: () => void; resumable?: boolean; disabled: boolean }) {
  const circumference = 2 * Math.PI * 24;
  // 直接由分数算偏移/宽度（不再用 rAF+state，避免流式期父组件频繁重渲导致填充不出现）。
  const offset = circumference * (1 - clampPct(score.overall) / 100);

  return (
    <div className="scoreStrip">
      <div className="scoreRing">
        <svg viewBox="0 0 54 54">
          <circle cx="27" cy="27" r="24" stroke="rgba(255,255,255,.08)" stroke-width="5" fill="none" />
          <circle
            cx="27"
            cy="27"
            r="24"
            stroke="url(#scoreGrad)"
            stroke-width="5"
            fill="none"
            stroke-linecap="round"
            stroke-dasharray={circumference}
            stroke-dashoffset={offset}
            style={{ transition: "stroke-dashoffset 1s var(--ease)" }}
          />
          <defs>
            <linearGradient id="scoreGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#10b981" />
              <stop offset="1" stop-color="#3ddc97" />
            </linearGradient>
          </defs>
        </svg>
        <span className="num">{score.overall}</span>
      </div>
      <div className="scoreBody">
        <div className="scoreHead">
          <span className="scoreTitle">质量自检</span>
          <span className="scoreModel" title="自检模型（自评自写，仅作软信号；客观证据见 eval 评测台）">
            自检模型：{score.model ?? "—"} · 自评
            {/* 自检模型与正文 model 一致是设计行为；这里只是回显，避免「我选了 DS 怎么显示 Gemini」的困惑——
                差异化的强感知通过顶部常驻 modelChip 已经做了，这里维持简洁。 */}
          </span>
        </div>
        <div className="scoreMeters">
          {score.dimensions.map((d) => (
            <div className="meter" key={d.name} title={d.reason}>
              <span className="ml">{d.name}</span>
              <span className="track">
                <span className="fill" style={{ width: `${clampPct(d.score)}%` }} />
              </span>
              <span className="mv">{d.score}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="scoreActions">
        {score.suggestions.length > 0 && (
          <button className="suggestBtn" type="button" onClick={onToggleSuggest}>
            <Icon name="bulb" /> 建议 {score.suggestions.length}
          </button>
        )}
        {resumable && onResume && (
          <button className="miniBtn miniBtnAccent" type="button" disabled={disabled} onClick={onResume} title="只补失败的章节，复用已生成内容，不从头重跑">
            <Icon name="restore" /> 续写失败章节
          </button>
        )}
        <button className="miniBtn" type="button" disabled={disabled} onClick={onRegenerate}>
          <Icon name="restore" /> 重新生成
        </button>
      </div>
    </div>
  );
}

export function SuggestPop({ suggestions }: { suggestions: string[] }) {
  return (
    <div className="suggestPop">
      <ul>
        {suggestions.map((s, i) => (
          <li key={i}>
            <Icon name="bulb" /> {s}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ErrorStrip(props: {
  error: AppErrorView;
  savedPartial: SavedPartial | null;
  serviceAvailable: boolean;
  onRestore: (p: SavedPartial) => void;
  onRetryService: () => void;
  onRetryFixture: () => void;
  onEditForm: () => void;
}) {
  const downgradeable = canDowngradeError(props.error.code);
  return (
    <div className="tlError" style={{ marginBottom: "13px" }}>
      <strong>{props.error.code}</strong>
      <p>{props.error.message}</p>
      <div className="acts">
        <button type="button" onClick={props.onEditForm}>返回表单重新填写</button>
        {downgradeable && props.serviceAvailable && <button type="button" onClick={props.onRetryService}>改用自研服务</button>}
        {downgradeable && <button type="button" onClick={props.onRetryFixture}>退回示例字幕</button>}
        {props.savedPartial && <button type="button" onClick={() => props.onRestore(props.savedPartial!)}>恢复 partial</button>}
      </div>
    </div>
  );
}
