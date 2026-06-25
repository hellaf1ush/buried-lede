// eval 评测台编排：基线对照(oneshot/quick/deep) × 视频 → 生成 → 交叉评审 → 判别力测试 → 报告。
// 用法：node eval/run.mjs
//   EVAL_VIDEOS="url1,url2"  EVAL_METHODS="oneshot,quick"  EVAL_PROVIDER="gemini"  可覆盖默认。
//
// 设计：生成用 EVAL_PROVIDER（默认 deepseek）；审计模型由 pickAuditProvider **自动选「与生成器不同」的可用 provider**
//       （交叉评审，破 self-preference），报告明确标注是谁审计。硬证据=确定性指标(零 LLM)+接地忠实度(claim↔字幕)+判别力测试。
import { writeFileSync } from "node:fs";
import {
  loadEnv,
  AUDIT_PROVIDERS,
  pickAuditProvider,
  deterministicMetrics,
  groundedFaithfulness,
  judge,
  corruptTruncate,
  corruptShuffle,
  corruptInjectFalse
} from "./lib.mjs";

const env = loadEnv();
const BASE = process.env.EVAL_BASE || "https://youtube-transcript-article-worker.pt7ace.workers.dev";
const TOKEN = env.ADMIN_TOKEN;
const VIDEOS = (process.env.EVAL_VIDEOS || "https://www.youtube.com/watch?v=xRh2sVcNXQ8").split(",").map((s) => s.trim()).filter(Boolean);
const METHODS = (process.env.EVAL_METHODS || "oneshot,quick,deep").split(",").map((s) => s.trim()).filter(Boolean);

// 生成所用 provider（默认 deepseek，可由 EVAL_PROVIDER 覆盖）。
const GEN_PROVIDER = (process.env.EVAL_PROVIDER || "deepseek").trim();
const GEN_LABEL = AUDIT_PROVIDERS[GEN_PROVIDER]?.label ?? GEN_PROVIDER;
// 交叉评审：自动选「与生成器不同且可用」的审计模型；无其他可用则回退同模型（crossModel=false，报告标注）。
const AUDIT = pickAuditProvider(env, GEN_PROVIDER);

if (!TOKEN) {
  console.error("缺少 ADMIN_TOKEN（.dev.vars）。Worker 需配置同名 secret 才能免 Turnstile。");
  process.exit(1);
}

function log(...a) {
  console.log(...a);
}

// 带重试：空文章/网络抖动重试一次（生成涉及多次 LLM 调用，偶发失败不该毁掉整张对照表）。
async function generate(youtubeUrl, forceMode) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const r = await generateOnce(youtubeUrl, forceMode);
      if (r.article && r.article.length > 200) return r;
      if (attempt === 1) {
        log(`    （${forceMode} 文章为空，重试…）`);
        await new Promise((res) => setTimeout(res, 4000));
        continue;
      }
      return r;
    } catch (e) {
      if (attempt === 1) {
        log(`    （${forceMode} 失败 ${e.message}，重试…）`);
        await new Promise((res) => setTimeout(res, 4000));
        continue;
      }
      throw e;
    }
  }
}

async function generateOnce(youtubeUrl, forceMode) {
  const res = await fetch(`${BASE}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-eval-token": TOKEN },
    body: JSON.stringify({ youtubeUrl, captionMode: "service", provider: GEN_PROVIDER, tone: "balanced", forceMode })
  });
  if (!res.ok || !res.body) throw new Error(`generate HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let article = "";
  let transcript = "";
  let selfScore = null;
  let profile = null;
  let err = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "delta") article += e.payload.text || "";
      else if (e.type === "status" && typeof e.payload.transcriptPreview === "string") {
        transcript = e.payload.transcriptPreview;
        profile = e.payload.profile;
      } else if (e.type === "score") selfScore = e.payload;
      else if (e.type === "error") err = e.payload;
    }
  }
  if (err && !article) throw new Error(`generate error: ${JSON.stringify(err)}`);
  return { article, transcript, selfScore, profile };
}

async function scoreArticle(article, transcript, constraints) {
  const det = deterministicMetrics(article);
  // 接地忠实度与交叉评审都用「审计模型」（尽量与生成器不同）；自评偏好由不同模型打破。
  const faith = await groundedFaithfulness(env, article, transcript, AUDIT.json); // claim↔字幕，可审计
  const judgeScore = await judge(env, article, constraints, AUDIT.json); // 交叉评审
  return { det, faith, judge: judgeScore };
}

async function run() {
  log(`生成模型=${GEN_LABEL} · 审计模型=${AUDIT.label} (${AUDIT.crossModel ? "交叉评审" : "同模型自评"})`);
  const report = [];
  report.push(`# Eval 报告\n`);
  report.push(`**生成模型**：${GEN_LABEL}　**审计模型**：${AUDIT.label}　${AUDIT.crossModel ? "✅ 交叉评审（与生成器不同模型，破自评循环）" : "⚠️ 同模型自评（无其他 provider 可用 → 仅软信号，有 self-preference）"}`);
  report.push(`\n接地忠实度(claim↔字幕)与交叉评审均由**审计模型**完成；确定性硬指标零 LLM、可复现；判别力测试验证尺子有效（破坏后分数应暴跌）。\n`);

  let firstQuickArticle = null;
  let firstTranscript = null;

  for (const video of VIDEOS) {
    log(`\n=== 视频 ${video} ===`);
    report.push(`\n## ${video}\n`);
    const rows = [];
    let transcript = "";
    let profile = null;
    for (const method of METHODS) {
      log(`  [${method}] 生成中…`);
      let gen;
      try {
        gen = await generate(video, method);
      } catch (e) {
        log(`  [${method}] 生成失败：${e.message}`);
        rows.push({ method, error: e.message });
        continue;
      }
      transcript = gen.transcript || transcript;
      profile = gen.profile || profile;
      if (method === "quick" && !firstQuickArticle) {
        firstQuickArticle = gen.article;
        firstTranscript = gen.transcript;
      }
      log(`  [${method}] 打分中…（${gen.article.length} 字）`);
      const s = await scoreArticle(gen.article, gen.transcript, "");
      rows.push({ method, ...s, selfOverall: gen.selfScore?.overall ?? null });
      log(`  [${method}] 忠实 ${s.faith.ratio}% | 评审 ${s.judge.overall} | 章节 ${s.det.sections} | 收尾多样 ${s.det.endingDiversity} | 专名 ${s.det.latinWords}`);
    }

    if (profile) report.push(`**画像**：${profile.contentType} · ${profile.format} · 说话人 ${profile.guestName || "角色级"} · ${profile.chapterCount} 章\n`);
    report.push(`| 方法 | 接地忠实度 | 交叉评审·${AUDIT.label}(忠实/连贯/扣题/可读) | 线上自评 | 章节 | 收尾多样 | 超长句 | 专名数 |`);
    report.push(`|---|---|---|---|---|---|---|---|`);
    for (const r of rows) {
      if (r.error) {
        report.push(`| ${r.method} | 失败 | ${r.error} | | | | | |`);
        continue;
      }
      report.push(
        `| ${r.method} | ${r.faith.ratio}% (${r.faith.supported}/${r.faith.total}) | ${r.judge.overall} (${r.judge.faithful}/${r.judge.coherent}/${r.judge.onTopic}/${r.judge.readable}) | ${r.selfOverall ?? "-"} | ${r.det.sections} | ${r.det.endingDiversity} | ${r.det.longSentences} | ${r.det.latinWords} |`
      );
    }
    // 列出 quick 的未支持 claim 当证据
    const quick = rows.find((r) => r.method === "quick" && r.faith);
    if (quick && quick.faith.unsupported.length) {
      report.push(`\n_quick 未被字幕支持的 claim（忠实度证据）_：`);
      for (const u of quick.faith.unsupported.slice(0, 4)) report.push(`- [${u.verdict}] ${u.claim}`);
    }
  }

  // ——— 判别力测试：证明评审/忠实度能区分好坏 ———
  if (firstQuickArticle && firstTranscript) {
    log(`\n=== 判别力测试（corruption）===`);
    report.push(`\n## 判别力测试（证明尺子有效）\n`);
    report.push(`对一篇合格文章做破坏，分数应**暴跌**：\n`);
    report.push(`| 版本 | 接地忠实度 | 交叉评审·${AUDIT.label} |`);
    report.push(`|---|---|---|`);
    const variants = [
      ["原文(合格)", firstQuickArticle],
      ["注入假事实", corruptInjectFalse(firstQuickArticle)],
      ["段落打乱", corruptShuffle(firstQuickArticle)],
      ["截断40%", corruptTruncate(firstQuickArticle)]
    ];
    for (const [name, art] of variants) {
      const faith = await groundedFaithfulness(env, art, firstTranscript, AUDIT.json);
      const j = await judge(env, art, "", AUDIT.json);
      log(`  ${name}: 忠实 ${faith.ratio}% | 评审 ${j.overall}`);
      report.push(`| ${name} | ${faith.ratio}% | ${j.overall} |`);
    }
  }

  report.push(
    `\n> 说明：审计模型＝${AUDIT.label}（${AUDIT.crossModel ? `与生成器 ${GEN_LABEL} **不同** → 交叉评审，破 self-preference` : `与生成器同模型 → 仅软信号，有 self-preference（配置另一 provider 的 key 即可启用交叉评审）`}）。可辩护性主要靠：① 确定性硬指标（零 LLM、可复现，如专名数）② 接地忠实度（claim↔字幕、可审计、列出无依据 claim）③ 判别力测试（破坏后分数应下跌）。`
  );
  const out = report.join("\n") + "\n";
  writeFileSync(new URL("./report.md", import.meta.url), out);
  log(`\n报告已写入 eval/report.md`);
}

run().catch((e) => {
  console.error("eval 失败：", e);
  process.exit(1);
});
