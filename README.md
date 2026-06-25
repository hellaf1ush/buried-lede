# Lede · YouTube 字幕 → 中文深度文章

输入一个有字幕的 YouTube 链接，抓取字幕，调用 LLM **流式**生成一篇排版清晰的中文「对话/报告」文章，并支持章节级 **5W1H** 总结。部署在 Cloudflare Worker 上，全程网页实时渲染。

- 📐 **完整技术方案**：[plan.md](plan.md) — 产品定位 · 架构/数据流/分层图 · 长文理解 · 关键取舍 · 商业化演进（本 README 是速览，plan.md 是工程全貌）
- **在线地址**：https://youtube-transcript-article-worker.pt7ace.workers.dev
- **GitHub 仓库**：`<填你的仓库地址>`
- **题目示例视频**：https://www.youtube.com/watch?v=xRh2sVcNXQ8 （Marc Andreessen · a16z）

> 技术栈：Cloudflare Workers + Hono · Preact + Vite + TypeScript · D1（job/section/summary/event）· KV（正文/限流/key 冷却）· Durable Object（全局并发）· Workers AI（语义切片嵌入）。LLM 双 provider：Gemini REST 流式为主，DeepSeek 为备，无损切换。

---

## 整体架构

```
浏览器 (Preact)
   │  POST /api/generate           ← NDJSON 流式
   ▼
Cloudflare Worker (Hono)
   ├─ 字幕层    resolveTranscript → yt-dlp 自研服务 / fixture / Gemini 视频理解兜底
   ├─ 画像层    profileContent     → 对话体 / 报告体 + 章节骨架（LLM 分类 + 客观门控）
   ├─ 生成层    runArticlePipeline → Distill→Chunk→Map/Refine→Plan→逐段流式 Write
   ├─ 自检层    judgeArticle       → 四维打分 + 改进建议（LLM-as-Judge）
   └─ 存储      D1 (job/section/summary/event) · KV (正文/限流) · DO (并发闸)
```

代码按职责分层，单文件保持小而内聚（题目要求「模块拆分清晰、忌臃肿」）：

| 目录 | 职责 |
|---|---|
| `src/routes/` | HTTP 入口：`generate`（主流式）、`summarize`（5W1H）、`jobs`（快照恢复）、`admin`（控制台）、`health` |
| `src/services/transcript/` | 字幕抓取编排 + 策略（`external-service` / `fixture`）+ 缓存 + 来源审计 |
| `src/services/llm/` | `pipeline`（多阶段生成）、`profile`（内容画像）、`gemini` / `deepseek`（provider）、`index`（统一收口 + 全局并发闸）、`prompts` |
| `src/services/` | `context-store`(D1/KV)、`concurrency`(DO)、`rate-limit`、`turnstile`、`requirement-normalizer`、`section-parser` |
| `src/public/` | 前端：`app.tsx`(壳+工作台) + `components/{shell,compose,generation,reading,console}` + `types`/`constants`/`lib`/`Icon` |
| `src/utils/` | `sanitize`(Markdown→安全 HTML)、`ndjson`、`errors` |

---

## 1. YouTube 字幕：如何获取与处理

**遇到的真实问题**：Cloudflare Worker 的 `fetch` 不支持配置代理；Worker 出口 IP 又常被 YouTube 风控/验证码拦；而把抓取放回国内服务器时，直连和明文代理都被 GFW 封死。逐一验证后结论是：**在 Worker 里直接抓 YouTube 不可靠**。

**取舍**：把「重」的 YouTube 抽取下沉到一台**自研的 yt-dlp 服务**，由它在能正常出网+挂代理的环境里完成字幕/元数据抓取，Worker 只消费规范化后的结果。三种来源：

- **`fixture`**：内置题目视频的**真实完整字幕 + 章节**（硬编码，离线稳定，保证 demo 必成），可离线复现完整的章节对齐两级输出。
- **`service` / `auto`**：调用yt-dlp 自研服务（`TRANSCRIPT_SERVICE_URL`），拿到 `segments`（带时间戳）+ `metadata`（标题、描述、**章节**），KV 缓存 24h。
- **Gemini 视频理解兜底**：当字幕链路返回可降级错误（`no_caption`/验证码/代理失败/解析失败）且 provider 是 Gemini 时，改用 Gemini 的 YouTube URL 视频理解直接生成——但**来源审计会明确标注为「非原始字幕」，绝不冒充转写**。

**处理**：统一成 `segment` 列表 + 纯文本，并产出结构化 `sourceAudit`（方法 / 传输路径 / 是否原始字幕 / 语言 / 片段数 / 字符数 / 降级原因），在 UI「来源审计」面板透明展示。视频的真实**章节时间戳**会被保留，作为后续章节对齐生成的骨架。

---

## 2. 如何调用 Gemini 并实现流式输出

### 为什么不是「一次性塞进去生成」

**真实问题**：把 4 万+ 词的整篇字幕一次性丢给模型生成长文，会出现「lost in the middle」注意力衰减、末尾发散、风格塌缩——上下文窗口装得下（DeepSeek 128K / Gemini 1M），但**质量装不下**。

**解法**：一条确定性控制流（非自主 agent）的**多阶段受控管线** `runArticlePipeline`：

```
Distill（把用户要求蒸成 Spec）
  → Chunk（按 token 切片；可选 Workers AI 语义切片在主题边界切）
  → Map/Reduce（快速概览）或 Refine（深度精读，逐片串行维护累积笔记）
  → Plan（规划大纲）
  → 逐段流式 Write（每段聚焦小窗口）
```

对**有真实章节**的视频（如题目视频），走更优的**章节对齐**路径：用视频自己的章节当骨架，按时间戳切片逐章写，再把相邻章归并成 **4–6 个主题大章（`##`）+ 小节（`###`）的两级版式**，对齐示例文档的「篇章感」而非流水账。分档按**语言感知的 token 估算**（中文 ≈0.7 token/字，英文 ≈4 字符/token），避免用字符数把中文长文误判。

### 流式协议

Gemini REST `streamGenerateContent`（`GEMINI_API_KEYS` 存在 Worker secret，前端永远拿不到 key），输出转成 **NDJSON** 逐条下推：

```json
{"jobId":"job_...","seq":12,"type":"delta","payload":{"text":"…"}}
```

前端用 `fetch().body.getReader()` 读取，**rAF 批渲染**把一帧内的 token 合并再 `setMarkdown`（避免每 token 全量重渲的 O(n²) 卡顿），并带打字机光标、流式目录/5W1H 增量长出。`jobId`/`lastSeq`/`partialMarkdown` 落 localStorage + 服务端 KV，刷新可断点恢复。

### 韧性与并发（开发中踩到的两个坑）

- **DeepSeek 流式中途 stall**：`reader.read()` 会无限挂起 → 加 25s 静默超时 + 每章重试 + key 池在 429/5xx 时短期冷却切换。
- **并发取消导致章节空白**：多篇生成同时打 LLM 时，DeepSeek 限流 + Cloudflare 把部分请求 `Canceled`，章节流中断却被旧代码**静默吐空**。三层缓解：① `src/services/llm/index.ts` 把所有 provider 调用收口到一个**全局并发闸（信号量）**，钳住在途调用总数（防 `mapPool(5)×N 篇`爆几十路）；② Durable Object 限全局**同时生成数 ≤ 8**；③ 单章两次都失败时写入**可见降级标记**并在 `done` 事件带 `degraded`，前端提示可重试——不再静默空白。

---

## 3. 如何根据用户生成要求影响输出

页面可选填一段自然语言要求。它**不会**直接拼进主生成 prompt，而是两步处理：

1. **确定性安全预检**（`normalizeRequirements`）：把改规则/索取系统信息/越权/有害（宗教政治攻击、恐吓、煽动、情绪操纵）等内容剥离进 `rejectedRequests`，只留合法写作偏好；离谱篇幅（「200 万字」「0 字」）规范化到 简短/适中/详尽 三档。
2. **蒸馏成结构化 Spec**（`distill`）：映射到题目的四类约束 —— **任务类型 / 输出风格 / 目标受众 / 约束条件**（+ 侧重 / 规避 / 输出语言），再注入到 Plan 与每段 Write。

两个细节来自实测打磨：

- **输出语言保真**：中文叙述钉死**简体**（DeepSeek 写中国/港台内容会漂繁体），但**直接引用的原话、专有名词、刻意对照保留的术语**按原语种字形照抄（对所有语言对称）。
- **蒸馏平衡**：默认「提炼不复述」，但**提炼 ≠ 电报式压缩**——要完整自然的句子、专名全称，纠正过度压缩出的「电报体」。

---

## 4. 如何实现章节级 5W1H 总结

生成完成后，服务端解析 Markdown 的 `##` 章节并生成**稳定 `sectionId`**（基于标题哈希）。前端点 `[5W1H]` 时**只发 `sectionId` + `jobId`**：

```http
POST /api/sections/:sectionId/5w1h     body: {"jobId":"job_..."}
```

**强约束**：若请求体携带 `articleMarkdown`/`fullArticle`/`transcript`/`sectionMarkdown` 等全文字段，接口直接 **400**——满足题目「不得由前端重新提交整篇文章」。服务端从 D1/KV 读回**本次生成的整篇文章 + 当前章节上下文**，生成固定结构的 Who/What/When/Where/Why/How JSON，前端按固定格式渲染。

其中 **Who 做了安全门控**：只有当内容画像判定为**单嘉宾访谈且高置信**时才落具名说话人；否则不臆造「谁说的」。这是一个刻意的取舍——题目示例靠音色/视觉区分说话人，但纯字幕无法可靠区分，与其猜错不如不标（详见下节）。

---

## 5. 主要工程取舍与亮点

- **单 Worker + 主生成不进队列**：流式实时性是体验核心，排队会破坏「生成一点看一点」。并发压力交给上面的并发闸 + DO 上限，而非异步队列。
- **字幕抽取下沉到自研微服务**：是对「CF Worker fetch 无代理 + 出口风控 + GFW」三重现实的工程判断，不是架构能力不足。
- **内容画像决定排版**：`profileContent` 用 LLM 分类 + **客观门控**（有问答结构/单嘉宾才走对话体）决定 dialogue / report，**置信度不足即安全回退报告体**——避免「猜错说话人=标错」。
- **砍掉说话人音色识别**：评估后认为纯字幕下不可靠、且易引入臆造，主动放弃，改为「主持人 / 嘉宾名」的安全归属。宁可信息略少，不可错误归属。
- **可证伪的质量闭环**：内置 `eval` 评测台（`npm run eval`），用 grounded faithfulness（对全文字幕核对，抓臆造）、确定性指标、判别力测试（注入错误看分数是否下降）给生成质量提供**论据**，而非自说自话；线上每篇生成也有 LLM-as-Judge 四维自检分。
- **防滥用纵深**：Turnstile 人机验证 + 限流 + 每日 token 预算上限 + 对无理/有害 prompt 的确定性硬钳（章节数/字数上限，绕不过 prompt）。
- **渲染安全**：Markdown 先转义 HTML，只放行极小安全标签集；控制台 `/api/admin/*` 用 `ADMIN_TOKEN` 保护。
- **前端模块化**：2252 行的 `app.tsx` 拆为 `types/constants/lib/Icon + components/{shell,compose,generation,reading,console}`，依赖单向无环。

---

## 本地运行

```bash
npm install
npx wrangler d1 migrations apply youtube_transcript_article_worker --local
npm run dev            # 默认 GEMINI_MODE=mock，可离线跑完整演示
# 打开 http://localhost:8787
```

质量检查：

```bash
npm run typecheck && npm run test && npm run build
npm run eval          # 生成质量评测（DeepSeek-judge，本地）
```

## 部署

```bash
# 资源
wrangler d1 create youtube_transcript_article_worker
wrangler kv namespace create youtube_transcript_article_kv
wrangler d1 migrations apply youtube_transcript_article_worker --remote
# 密钥（前端永不可见）
wrangler secret put GEMINI_API_KEYS         # JSON 数组，如 ["AIza..."]
wrangler secret put DEEPSEEK_API_KEY        # 可选：备用 provider
wrangler secret put ADMIN_TOKEN             # 控制台
wrangler secret put TRANSCRIPT_SERVICE_URL  # yt-dlp 自研服务
wrangler secret put TRANSCRIPT_SERVICE_TOKEN
wrangler secret put TURNSTILE_SECRET        # 可选：人机验证
# 部署（把 wrangler.toml 里的 database_id / KV id 填成真实值后）
npm run deploy            # mock 演示
npm run deploy:real       # 真实 Gemini（--var GEMINI_MODE:real）
```

> 免费/付费边界：Workers / D1 / KV / Durable Object / Workers AI 均可从免费额度起步；Gemini AI Studio key 免费层有额度限制；自研字幕服务与 Webshare 代理是可选增强，未配置时 `fixture` 演示仍可用。
