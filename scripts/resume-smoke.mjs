// 章节级断点续传 · 线上验证场景
// 场景：真实生成 → 中途 abort（留下「部分章节已完成、部分待生成」）→ resume → 断言：
//   ① resume 跳过了昂贵上游（无 distill/chunk/map/plan 阶段事件，只有 write/judge）
//   ② 已完成章节被「原样回放」而非重新生成（首个完成章节的正文在续传结果里逐字保留）
//   ③ resume 跑完、把全文补齐；再次 resume → nothingToResume
// 用法：node scripts/resume-smoke.mjs   （读 .dev.vars 的 ADMIN_TOKEN 免 Turnstile）
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const BASE = process.env.EVAL_BASE || "https://youtube-transcript-article-worker.pt7ace.workers.dev";
const KV_ID = "9ffa29a67a3d46fe9b76bf0f5b325006";
const VIDEO = "https://www.youtube.com/watch?v=xRh2sVcNXQ8";

function loadAdminToken() {
  const txt = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
  for (const line of txt.split("\n")) {
    const m = /^ADMIN_TOKEN=(.*)$/.exec(line.trim());
    if (m) return m[1].replace(/^["']|["']$/g, "");
  }
  throw new Error("ADMIN_TOKEN not found in .dev.vars");
}
const TOKEN = loadAdminToken();

const headingCount = (md) => (md.match(/^#{2,3}\s/gm) || []).length;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (line.trim()) onEvent(JSON.parse(line));
    }
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer));
}

// 1) 启动真实生成，累计到「≥2 章已起头且 ≥12s」后 abort，模拟断线/刷新。
async function generateAndInterrupt() {
  const controller = new AbortController();
  const started = Date.now();
  let jobId = null;
  let markdown = "";
  let aborted = false;
  const stages = new Set();

  const watchdog = setInterval(() => {
    if (Date.now() - started > 12000 && headingCount(markdown) >= 3) {
      aborted = true;
      controller.abort();
    } else if (Date.now() - started > 40000) {
      aborted = true;
      controller.abort();
    }
  }, 300);

  try {
    const res = await fetch(`${BASE}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-eval-token": TOKEN },
      body: JSON.stringify({ youtubeUrl: VIDEO, captionMode: "fixture", provider: "deepseek", tone: "balanced" }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`generate HTTP ${res.status}: ${await res.text()}`);
    await readStream(res, (e) => {
      jobId = e.jobId || jobId;
      if (e.type === "stage" && e.payload?.stage) stages.add(e.payload.stage);
      if (e.type === "delta") markdown += e.payload.text || "";
    });
  } catch (err) {
    if (err.name !== "AbortError") throw err;
  } finally {
    clearInterval(watchdog);
  }
  return { jobId, markdown, aborted, elapsed: Date.now() - started, stages: [...stages] };
}

function readPlanViaWrangler(jobId) {
  try {
    const out = execSync(`npx wrangler kv key get "article:${jobId}:resume" --namespace-id ${KV_ID} --remote 2>/dev/null`, {
      encoding: "utf8",
      cwd: new URL("..", import.meta.url).pathname
    });
    const plan = JSON.parse(out);
    const done = plan.items.filter((i) => i.status === "done").length;
    return { total: plan.items.length, done, pending: plan.items.length - done, kind: plan.kind };
  } catch {
    return null; // KV API 偶发不一致/命令差异：不致命，核心断言走 resume 流本身
  }
}

async function resume(jobId) {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("ndjson")) {
    // 成功流是 application/x-ndjson（字符串含 "json"），故按 "ndjson" 判定。
    return { json: await res.json(), status: res.status, elapsed: Date.now() - started };
  }
  let markdown = "";
  let donePayload = null;
  let errorPayload = null;
  const stages = new Set();
  const types = {};
  await readStream(res, (e) => {
    types[e.type] = (types[e.type] || 0) + 1;
    if (e.type === "stage" && e.payload?.stage) stages.add(e.payload.stage);
    if (e.type === "delta") markdown += e.payload.text || "";
    if (e.type === "done") donePayload = e.payload;
    if (e.type === "error") errorPayload = e.payload;
  });
  return { markdown, donePayload, errorPayload, stages: [...stages], types, elapsed: Date.now() - started };
}

// 取第一个「有实质正文」的章节里一段稳定指纹（中段 120 字），用于断言「原样回放、未重生成」。
// 注意两级版式里 `## 大章` 紧跟 `### 小节` 之间是空的，要跳过这种空段，找到第一段真正的正文。
function firstChapterFingerprint(md) {
  const lines = md.split("\n");
  const heads = [];
  lines.forEach((l, i) => {
    if (/^#{2,3}\s/.test(l)) heads.push(i);
  });
  for (let h = 0; h < heads.length; h += 1) {
    const end = heads[h + 1] ?? lines.length;
    const body = lines.slice(heads[h] + 1, end).join("\n").trim();
    if (body.length >= 80) {
      const start = Math.max(0, Math.floor(body.length / 2) - 60);
      return body.slice(start, start + 120);
    }
  }
  return null;
}

function assert(name, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${name}${detail ? `  — ${detail}` : ""}`);
  if (!cond) process.exitCode = 1;
}

async function main() {
  console.log(`BASE=${BASE}\n`);
  // 调试快捷：RESUME_JOB=<jobId> 直接对已存在的部分任务跑一次 resume，不重新生成。
  if (process.env.RESUME_JOB) {
    const r = await resume(process.env.RESUME_JOB);
    console.log(JSON.stringify(r, null, 2).slice(0, 2000));
    return;
  }
  console.log("① 启动真实生成并中途 abort（模拟断线）…");
  const gen = await generateAndInterrupt();
  console.log(`   jobId=${gen.jobId} aborted=${gen.aborted} 用时=${(gen.elapsed / 1000).toFixed(1)}s 章节标题=${headingCount(gen.markdown)} 生成阶段=[${gen.stages.join(",")}]`);
  if (!gen.jobId) return assert("拿到 jobId", false, "生成未起头");

  const fp = firstChapterFingerprint(gen.markdown);
  assert("中断时已完成 ≥1 章（拿到首章指纹）", Boolean(fp), fp ? `指纹「${fp.slice(0, 24)}…」` : "首章未完成，调大 abort 阈值");

  await sleep(6000); // 让最后一次 onItem 的 KV 写入沉淀
  const before = readPlanViaWrangler(gen.jobId);
  if (before) console.log(`   中断后计划：${before.done}/${before.total} 已完成、${before.pending} 待续（kind=${before.kind}）`);

  console.log("\n② 调用 /resume 续传…");
  const r = await resume(gen.jobId);
  if (r.json) return assert("resume 返回流（非 JSON 短路）", false, `得到 ${r.status} ${JSON.stringify(r.json)}`);
  console.log(`   续传用时=${(r.elapsed / 1000).toFixed(1)}s 事件=${JSON.stringify(r.types)} 阶段=[${r.stages.join(",")}]`);
  console.log(`   done=${JSON.stringify(r.donePayload)} error=${JSON.stringify(r.errorPayload)}`);

  // 核心断言
  const skippedUpstream = !r.stages.some((s) => ["distill", "chunk", "map", "plan"].includes(s));
  assert("resume 跳过昂贵上游（无 distill/chunk/map/plan，只 write/judge）", skippedUpstream, `阶段=[${r.stages.join(",")}]`);
  assert("resume 实际续写了章节（有 write 阶段）", r.stages.includes("write"));
  assert("resume 跑到完成（done 事件，status=completed）", r.donePayload?.status === "completed");
  if (fp) assert("已完成章节被原样回放、未重新生成（首章指纹逐字保留）", r.markdown.includes(fp));
  assert("续传结果不短于中断时（补齐了后续章节）", r.markdown.length >= gen.markdown.length, `中断 ${gen.markdown.length} 字 → 续传 ${r.markdown.length} 字`);

  const after = readPlanViaWrangler(gen.jobId);
  if (after) {
    console.log(`   续传后计划：${after.done}/${after.total} 已完成、${after.pending} 待续`);
    assert("续传后计划全部完成", after.pending === 0);
  }

  console.log("\n③ 再次 /resume（应无可续）…");
  const again = await resume(gen.jobId);
  assert("已完成任务再续传 → nothingToResume", Boolean(again.json?.nothingToResume), JSON.stringify(again.json));

  console.log(`\n${process.exitCode ? "存在失败断言 ✗" : "全部断言通过 ✓"}`);
}

main().catch((e) => {
  console.error("smoke 失败：", e);
  process.exit(1);
});
