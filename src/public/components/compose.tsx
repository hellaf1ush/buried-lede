import { useEffect, useRef } from "preact/hooks";
import type { CaptionMode, CommandProps, LlmProvider, ToneLevel } from "../types";
import { FIXTURE_DEMO_URL, STYLE_TEMPLATES } from "../constants";
import { loadTurnstileScript, parseYoutubeVideoId } from "../lib";
import { Icon } from "../Icon";

export function CommandFields({ command, submitLabel, onSubmit }: { command: CommandProps; submitLabel: string; onSubmit: () => void }) {
  const realLangs = command.availableLanguages.filter((l) => l.kind !== "auto-translated");
  const translated = command.availableLanguages.filter((l) => l.kind === "auto-translated");
  const langHint = {
    idle: "输入链接后自动检测",
    loading: "检测中…",
    done: `${command.availableLanguages.length} 种可用`,
    none: "未检测到字幕"
  }[command.langStatus];
  const modes: Array<{ value: CaptionMode; label: string; desc: string; disabled?: boolean }> = [
    { value: "auto", label: "自动（推荐）", desc: "优先用自研服务抓真实字幕；失败则回退 Gemini 直接理解视频。" },
    {
      value: "service",
      label: "自研服务",
      desc: "经自研服务器 + ISP 代理抓真实字幕，适用任意有字幕的视频。首次较慢，之后走 7 天缓存。",
      disabled: !command.serviceAvailable
    },
    { value: "fixture", label: "示例字幕", desc: "内置演示视频的字幕，离线可用、最快，用于稳定演示。" }
  ];
  const activeMode = modes.find((mode) => mode.value === command.captionMode) ?? modes[0];
  const fixtureLocked = command.captionMode === "fixture"; // 示例字幕 → URL 锁定为演示视频
  // URL 校验：fixture 模式忽略（锁定演示视频）；否则必须能解析出合法视频 ID，否则禁用「生成」+ 提示。
  const urlValid = fixtureLocked || parseYoutubeVideoId(command.youtubeUrl) !== null;
  const urlInvalidShown = !fixtureLocked && command.youtubeUrl.trim().length > 0 && !urlValid;
  const providers: Array<{ value: LlmProvider; label: string; disabled?: boolean }> = [
    { value: "gemini", label: "Gemini" },
    { value: "deepseek", label: "DeepSeek", disabled: !command.deepseekAvailable }
  ];
  const tones: Array<{ value: ToneLevel; label: string }> = [
    { value: "rigorous", label: "严谨" },
    { value: "balanced", label: "均衡" },
    { value: "lively", label: "活跃" }
  ];
  const outputLangs = ["中文", "English", "日本語", "한국어", "Español", "Français", "Deutsch"];

  return (
    <>
      <div className="fieldBlock">
        <label htmlFor="youtube-url">
          YouTube 链接
          {fixtureLocked && <span className="lockTag"><Icon name="lock" /> 示例字幕已锁定演示视频</span>}
        </label>
        <input
          className={fixtureLocked ? "inp locked" : "inp"}
          id="youtube-url"
          name="youtubeUrl"
          type="url"
          value={fixtureLocked ? FIXTURE_DEMO_URL : command.youtubeUrl}
          disabled={fixtureLocked}
          onInput={(event) => command.onUrl(event.currentTarget.value)}
        />
        {fixtureLocked && (
          <span className="fieldNote">已选「示例字幕」：链接锁定为内置演示视频（Marc Andreessen · a16z）。要换视频，请把「字幕来源」改为「自动」或「自研服务」。</span>
        )}
        {urlInvalidShown && <span className="fieldNote err">无效的 YouTube 链接，请粘贴形如 https://www.youtube.com/watch?v=… 的地址。</span>}
      </div>
      <div className="fieldBlock">
        <label htmlFor="generation-request">生成要求（自由文本，自动注入并做安全隔离）</label>
        <textarea className="ta" id="generation-request" name="generationRequest" value={command.generationRequest} onInput={(event) => command.onRequirement(event.currentTarget.value)} />
        <div className="tplRow">
          <span className="tplHint">风格模板</span>
          {STYLE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.label}
              type="button"
              className={command.generationRequest === tpl.value ? "tplBtn active" : "tplBtn"}
              onClick={() => command.onRequirement(tpl.value)}
              title={tpl.value}
            >
              {tpl.label}
            </button>
          ))}
        </div>
      </div>

      <div className="optionGrid">
        <div className="optionGroup wide" role="group" aria-label="字幕来源">
          <span className="optLabel">字幕来源</span>
          <div className="segmented">
            {modes.map((mode) => (
              <button key={mode.value} type="button" className={command.captionMode === mode.value ? "segBtn active" : "segBtn"} disabled={mode.disabled} onClick={() => command.onCaptionMode(mode.value)}>
                {mode.label}
              </button>
            ))}
          </div>
          <span className="optDesc">{activeMode.desc}</span>
        </div>

        <div className="optionGroup">
          <span className="optLabel">
            字幕语言 <span className="optHint">{langHint}</span>
          </span>
          <select className="sel" aria-label="字幕语言" value={command.langChoice} disabled={command.langStatus === "loading"} onChange={(event) => command.onLangChoice(event.currentTarget.value)}>
            <option value="">自动（最佳）</option>
            {realLangs.length > 0 && (
              <optgroup label="字幕">
                {realLangs.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.name}（{lang.code}
                    {lang.kind === "auto" ? " · 自动" : ""}）
                  </option>
                ))}
              </optgroup>
            )}
            {translated.length > 0 && (
              <optgroup label="机器翻译">
                {translated.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.name}（{lang.code}）
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>

        <div className="optionGroup" role="group" aria-label="模型">
          <span className="optLabel">
            模型 <span className="optHint">Gemini 没额度可切 DeepSeek</span>
          </span>
          <div className="segmented">
            {providers.map((item) => (
              <button
                key={item.value}
                type="button"
                className={command.provider === item.value ? "segBtn active" : "segBtn"}
                disabled={item.disabled}
                title={item.disabled && item.value === "deepseek" ? "DeepSeek 未配置（DEEPSEEK_API_KEY 缺失）" : undefined}
                onClick={() => command.onProvider(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="optionGroup" role="group" aria-label="文风档位">
          <span className="optLabel">
            文风档位 <span className="optHint">temperature</span>
          </span>
          <div className="segmented">
            {tones.map((item) => (
              <button key={item.value} type="button" className={command.tone === item.value ? "segBtn active" : "segBtn"} onClick={() => command.onTone(item.value)}>
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="optionGroup">
          <span className="optLabel">
            输出语言 <span className="optHint">要求里可覆盖</span>
          </span>
          <select className="sel" aria-label="输出语言" value={command.outputLang} onChange={(event) => command.onOutputLang(event.currentTarget.value)}>
            {outputLangs.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>
        </div>

        <div className="optionGroup wide" role="group" aria-label="精读模式">
          <span className="optLabel">
            精读模式 <span className="optHint">较长视频生效</span>
          </span>
          <div className="segmented">
            <button type="button" className={command.pipelineMode === "quick" ? "segBtn active" : "segBtn"} onClick={() => command.onPipelineMode("quick")}>
              快速概览
            </button>
            <button type="button" className={command.pipelineMode === "deep" ? "segBtn active" : "segBtn"} onClick={() => command.onPipelineMode("deep")}>
              深度精读
            </button>
          </div>
          <span className="optDesc">{command.pipelineMode === "deep" ? "逐片串行精读、维护累积笔记，跨片连贯更保真——较慢。" : "分片并行抓要点，快；超长视频默认即可。"}</span>
        </div>
      </div>

      <div className="actionBlock">
        <div className="actionLeft">
          <TurnstileWidget sitekey={command.turnstileSiteKey} onToken={command.onTurnstileToken} resetKey={command.turnstileResetKey} />
        </div>
        <button className="primaryBtn" type="button" disabled={command.isGenerating || !urlValid} onClick={onSubmit}>
          <Icon name="spark" /> {command.isGenerating ? "生成中" : submitLabel}
        </button>
      </div>
    </>
  );
}

export function ComposeCard({ command, onGenerate }: { command: CommandProps; onGenerate: () => void }) {
  return (
    <div className="composeWrap">
      <div className="composeHero">
        <h1>把字幕，生成一份报告</h1>
        <p>粘贴 YouTube 链接，设定要求与文风，Lede 会全程透明地为你抓取、理解并撰写。</p>
      </div>
      <section className="card pad">
        <CommandFields command={command} submitLabel="生成报告" onSubmit={onGenerate} />
      </section>
    </div>
  );
}

export function ComposeOverlay({ command, onClose, onApply }: { command: CommandProps; onClose: () => void; onApply: () => void }) {
  return (
    <div
      className="backdrop show"
      style={{ alignItems: "flex-start" }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="card pad" style={{ width: "780px", maxWidth: "92vw", marginTop: "74px", animation: "fadeUp .3s var(--ease)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
          <strong style={{ fontFamily: "var(--font-read)", fontSize: "17px" }}>调整参数</strong>
          <button className="closeBtn" style={{ position: "static" }} type="button" onClick={onClose}>
            ×
          </button>
        </div>
        <CommandFields command={command} submitLabel="应用并重新生成" onSubmit={onApply} />
      </div>
    </div>
  );
}

export function TurnstileWidget({ sitekey, onToken, resetKey }: { sitekey: string | null; onToken: (token: string | null) => void; resetKey: number }) {
  const widgetIdRef = useRef<string | undefined>(undefined);
  const turnstile = () => (window as unknown as { turnstile?: any }).turnstile;

  useEffect(() => {
    if (!sitekey) return;
    let cancelled = false;

    loadTurnstileScript()
      .then(() => {
        if (cancelled) return;
        const el = document.getElementById("turnstile-container");
        if (!el || !turnstile()) return;
        widgetIdRef.current = turnstile().render(el, {
          sitekey,
          callback: (token: string) => onToken(token),
          "expired-callback": () => onToken(null),
          "error-callback": () => onToken(null)
        });
      })
      .catch(() => onToken(null));

    return () => {
      cancelled = true;
      if (widgetIdRef.current && turnstile()) turnstile().remove(widgetIdRef.current);
    };
  }, [sitekey]);

  useEffect(() => {
    if (resetKey > 0 && widgetIdRef.current && turnstile()) {
      onToken(null);
      turnstile().reset(widgetIdRef.current);
    }
  }, [resetKey]);

  if (!sitekey) {
    return (
      <div className="turnstile">
        <span className="box">
          <Icon name="check" />
        </span>{" "}
        人机验证已通过
      </div>
    );
  }
  return (
    <div className="turnstileBlock">
      <span className="optLabel">人机验证</span>
      <div id="turnstile-container" />
    </div>
  );
}
