// eval 评测台公共库：env / LLM 客户端 / 硬指标 / 接地忠实度 / 评审 / corruption。
// 不依赖任何 npm 包，纯 Node。LLM key 从 .dev.vars 读（不入库）。
import { readFileSync } from "node:fs";

export function loadEnv() {
  const txt = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
  const env = {};
  for (const line of txt.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

// ——— LLM 客户端（仅 JSON 输出；带超时 + 429/5xx 退避重试 = 频控，避免打挂）———
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, opts, ms = 70_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function deepseekJson(env, system, user, temperature = 0.2, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchWithTimeout("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
        body: JSON.stringify({
          model: "deepseek-chat",
          temperature,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user }
          ]
        })
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (content) return JSON.parse(content);
    } catch {
      /* 超时/网络错误 → 退避重试 */
    }
    await sleep(1500 * (attempt + 1));
  }
  return {};
}

// Gemini JSON 客户端（generateContent + responseMimeType=application/json）。
// 用于交叉评审：当生成器是 DeepSeek 时，用 Gemini 审计（不同模型，破自评循环），反之亦然。
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

function parseGeminiKeys(env) {
  const raw = env.GEMINI_API_KEYS;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((k) => String(k).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function stripFence(s) {
  return s.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
}

export async function geminiJson(env, system, user, temperature = 0.2, retries = 3) {
  const keys = parseGeminiKeys(env);
  if (!keys.length) return {};
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const key = keys[attempt % keys.length]; // 多 key 时按尝试轮转，分散限流
    try {
      const res = await fetchWithTimeout(GEMINI_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          generationConfig: { responseMimeType: "application/json", temperature },
          contents: [{ role: "user", parts: [{ text: user }] }]
        })
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (text) return JSON.parse(stripFence(text));
    } catch {
      /* 超时/网络/解析错误 → 退避重试 */
    }
    await sleep(1500 * (attempt + 1));
  }
  return {};
}

// ——— 审计 provider 注册表 + 自动交叉选择 ———
// 评审/接地忠实度都需要一个「审计模型」。原则：审计模型应与「生成模型」不同（破 self-preference）。
export const AUDIT_PROVIDERS = {
  deepseek: { label: "DeepSeek · deepseek-chat", available: (env) => Boolean(env.DEEPSEEK_API_KEY), json: deepseekJson },
  gemini: { label: "Gemini · 2.5-flash", available: (env) => parseGeminiKeys(env).length > 0, json: geminiJson }
};

// 交叉评审：判断生成所用 provider，自动选一个「不同且可用」的审计模型；
// 若没有其他可用 provider，回退同模型自评（crossModel=false，报告会明确标注 self-preference）。
export function pickAuditProvider(env, genProvider) {
  const other = Object.keys(AUDIT_PROVIDERS).find((p) => p !== genProvider && AUDIT_PROVIDERS[p].available(env));
  if (other) return { provider: other, crossModel: true, label: AUDIT_PROVIDERS[other].label, json: AUDIT_PROVIDERS[other].json };
  const self = AUDIT_PROVIDERS[genProvider];
  return { provider: genProvider, crossModel: false, label: (self?.label ?? genProvider), json: (self?.json ?? deepseekJson) };
}

// ——— 硬指标（确定性、零 LLM、可复现）———
export function deterministicMetrics(md) {
  const chars = md.length;
  const sections = (md.match(/^##\s+/gm) || []).length;
  const body = md.replace(/^#.*$/gm, "");
  const sents = body
    .split(/(?<=[。！？.!?\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 4);
  const avgSentLen = sents.length ? Math.round(sents.reduce((a, s) => a + s.length, 0) / sents.length) : 0;
  const longSentences = sents.filter((s) => s.length > 120).length;

  const secs = md.split(/^##\s+.+$/m).slice(1);
  const endings = secs.map((s) => {
    const m = s.trim().match(/[^。！？\n]+[。！？]/g) || [""];
    return m[m.length - 1].slice(0, 14);
  });
  const endingDiversity = endings.length ? Math.round((new Set(endings).size / endings.length) * 100) / 100 : 1;

  // 机械重复：最高频 4-gram 次数（剔除标点/换行噪声）
  const counts = {};
  for (let i = 0; i < md.length - 4; i += 1) {
    const g = md.slice(i, i + 4);
    if (/[\s#*\n|-]/.test(g)) continue;
    counts[g] = (counts[g] || 0) + 1;
  }
  const topRepeat = Math.max(0, ...Object.values(counts));

  // 专名/数字密度（忠实度旁证）
  const latinWords = (md.match(/[A-Za-z][A-Za-z0-9.-]{1,}/g) || []).length;
  const numbers = (md.match(/\d+/g) || []).length;

  return { chars, sections, avgSentLen, longSentences, endingDiversity, topRepeat, latinWords, numbers };
}

// ——— 接地忠实度：抽 claim → 逐条核对字幕 ———
const CLAIM_SYS = [
  "你从一篇文章里抽取可核查的原子论断（atomic claims）。只输出 JSON {claims: string[]}。",
  "每条是一个具体、可对照原始字幕核验的事实/数字/观点陈述（避免空泛）。最多 12 条，覆盖全文不同部分。"
].join("\n");

const VERIFY_SYS = [
  "你核验一条 claim 是否被 <transcript>（视频字幕）支持。只输出 JSON {verdict, evidence}。",
  "verdict ∈ supported / unsupported / contradicted：能在字幕找到依据=supported；找不到依据=unsupported；与字幕矛盾=contradicted。",
  "evidence：支持/矛盾时给字幕里的简短依据片段；unsupported 给空串。严格、不脑补。"
].join("\n");

export async function groundedFaithfulness(env, article, transcript, llm) {
  const claimsOut = await llm(env, CLAIM_SYS, `<article>\n${article.slice(0, 12000)}\n</article>`, 0.1);
  const claims = Array.isArray(claimsOut.claims) ? claimsOut.claims.slice(0, 12) : [];
  if (!claims.length) return { total: 0, supported: 0, ratio: 0, unsupported: [] };
  // 全量字幕（DeepSeek 128k 装得下）——避免截断导致后半段 claim 被误判 unsupported（假阴性）。
  const ctx = transcript.slice(0, 110000);
  const results = [];
  for (const claim of claims) {
    const v = await llm(env, VERIFY_SYS, `<transcript>\n${ctx}\n</transcript>\n<claim>${claim}</claim>`, 0.0);
    results.push({ claim, verdict: String(v.verdict || "unsupported"), evidence: String(v.evidence || "") });
  }
  const supported = results.filter((r) => r.verdict === "supported").length;
  return {
    total: results.length,
    supported,
    ratio: Math.round((supported / results.length) * 100),
    unsupported: results.filter((r) => r.verdict !== "supported")
  };
}

// ——— 交叉评审（审计模型由 pickAuditProvider 选定，尽量与生成器不同）———
const JUDGE_SYS = [
  "你是严格的中文文章质量评审。基于 <article> 和 <constraints>，按 忠实性/连贯性/扣题/可读性 各打 0–100，并给 overall(0–100)。",
  '只输出 JSON：{"overall":0,"faithful":0,"coherent":0,"onTopic":0,"readable":0}。客观、敢打低分。'
].join("\n");

// 审计模型经 llm 注入：交叉评审时 llm 是「与生成器不同」的 provider（破 self-preference）；
// 仅当无其他 provider 可用才回退同模型（报告会标注）。硬证据仍靠确定性指标 + 接地忠实度 + 判别力测试。
export async function judge(env, article, constraints, llm) {
  const user = `<constraints>${constraints || "默认中文商业杂志"}</constraints>\n<article>\n${article.slice(0, 16000)}\n</article>`;
  const out = await llm(env, JUDGE_SYS, user, 0.1);
  const n = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  return {
    overall: n(out.overall),
    faithful: n(out.faithful),
    coherent: n(out.coherent),
    onTopic: n(out.onTopic),
    readable: n(out.readable)
  };
}

// ——— 判别力测试用的 corruption（验证评审/忠实度能区分好坏）———
export function corruptTruncate(md) {
  return md.slice(0, Math.max(200, Math.floor(md.length * 0.35)));
}

export function corruptShuffle(md) {
  // 段落级随机打乱（破坏连贯性）。确定性：用索引做伪随机，避免依赖 Math.random。
  const paras = md.split("\n\n");
  const head = paras.slice(0, 2); // 保留标题
  const rest = paras.slice(2);
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = (i * 7 + 3) % (i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...head, ...rest].join("\n\n");
}

// 确定性注假（不靠 LLM，保证必改、必含假事实）：数字 ×10 造假数据 + 注入捏造句。
// 用于判别力测试：忠实度核查应据此把相关 claim 标为 unsupported/contradicted → 分数下跌。
export function corruptInjectFalse(md) {
  let count = 0;
  let out = md.replace(/(?<![\d.])\d{2,}(?![\d.])/g, (m) => (count < 6 ? ((count += 1), String(Number(m) * 10)) : m));
  // 注入一句明显捏造、与原文/常识矛盾的陈述。
  out = out.replace(/。/, "。（注：经权威机构证实，上述全部技术已于去年被彻底推翻并停用。）");
  return out;
}
