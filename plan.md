# Lede · 完整方案与架构设计

> YouTube 字幕 → 中文深度文章 · 流式生成 · 章节级 5W1H · 部署于 Cloudflare Worker
>
> 本文是项目的**完整技术方案**：产品定位、架构总览、分层、数据流、四项核心能力详解、横切关注点（并发/背压/韧性、安全、可观测与质量闭环）、关键工程取舍、商业级演进路线与附录。**所有描述与当前代码保持一致**，关键处给出文件路径便于核对（如 [src/services/llm/pipeline.ts](src/services/llm/pipeline.ts)）。README 是面向评审的速览，本文是面向工程的全貌。

---

## 目录

1. [产品定位](#1-产品定位)
2. [题目约束与解读](#2-题目约束与解读)
3. [系统架构总览](#3-系统架构总览)
4. [分层设计](#4-分层设计)
5. [端到端数据流](#5-端到端数据流)
6. [核心能力详解](#6-核心能力详解)
   - 6.1 [字幕获取与处理](#61-字幕获取与处理)
   - 6.2 [长文理解与流式生成](#62-长文理解与流式生成核心)
   - 6.3 [用户要求如何影响输出](#63-用户要求如何影响输出)
   - 6.4 [章节级 5W1H 总结](#64-章节级-5w1h-总结)
7. [横切关注点](#7-横切关注点)
   - 7.1 [并发、背压与韧性](#71-并发背压与韧性)
   - 7.2 [内容画像与排版决策](#72-内容画像与排版决策)
   - 7.3 [安全与防滥用](#73-安全与防滥用)
   - 7.4 [可观测与质量闭环](#74-可观测与质量闭环)
8. [关键工程取舍](#8-关键工程取舍)
9. [商业级演进路线](#9-商业级演进路线)
10. [附录：数据模型 / 技术栈 / 部署](#10-附录)

---

## 1. 产品定位

**一句话**：把一条有字幕的 YouTube 视频，变成一篇**排版清晰、忠于原意、可读性强的中文长文**，全程在网页里**流式**长出来，并能对任意章节一键给出结构化 **5W1H** 总结。

这不是「调一次 API 把字幕丢进去」的 demo，而是一个轻量的 **AI 编辑台**：

- **输入**：YouTube 链接 +（可选）一段自然语言写作要求（任务类型 / 风格 / 受众 / 约束）。
- **过程可见**：字幕来源、语言、片段数、token 估算、内容画像（对话/报告）、生成阶段（理解要求→切分→提炼→规划→逐段写作→质量自检）都透明展示，不是黑盒转圈。
- **产出**：带主标题、两级章节版式的 Markdown 文章，渲染为安全 HTML；每个 `##` 章节标题旁有 `[5W1H]` 按钮。
- **可信**：每篇有 LLM-as-Judge 四维自检分；离线有可证伪的 `eval` 评测台为质量背书。

**核心体验标准**（写进设计，不是事后补）：

- 默认填入题目示例视频 `xRh2sVcNXQ8`（Marc Andreessen · a16z），评审一键即可体验。
- 即使 YouTube 抓取失败，也能用内置 fixture 字幕生成完整文章——**demo 必成**。
- 来源透明：fixture / 外置抓取 / Gemini 视频理解三种来源在 UI 明确区分，**绝不把「视频理解」冒充成「原始字幕转写」**。
- 5W1H 明确基于**服务端保存的本次上下文**，前端只发 `jobId + sectionId`。

**目标读者画像**：对 AI 产品与商业感兴趣的中文读者；产品默认风格是「中文商业杂志」，但可被用户要求覆盖。

---

## 2. 题目约束与解读

### 2.1 硬约束（不做就是不合题）

| 约束 | 落地 |
|---|---|
| Node.js / TypeScript | 全仓库 TypeScript（Worker + 前端 + 服务） |
| 部署到 Cloudflare Worker + 公开 URL | 单 Worker，`src/worker.ts` 入口，提供线上地址 |
| Gemini AI Studio 免费 API | `GEMINI_API_KEYS` 存 Worker secret，REST `streamGenerateContent` |
| 有字幕的 YouTube 链接输入 | 字幕抓取编排 + 语言选择 |
| 中文视频对话内容文章（非摘要） | 多阶段受控管线，对话体/报告体两种版式 |
| 主文章流式输出 | NDJSON 逐 token 下推，前端 rAF 批渲染 |
| HTML 清晰排版 | Markdown → 白名单安全 HTML |
| 硬编码字幕兜底 | 内置示例视频 fixture |
| 5W1H 用服务端上下文 | 前端禁传全文，服务端从 D1/KV 读回上下文 |

### 2.2 可选项（题目提示，按需启用）

- **Webshare 代理 / Cloudflare TCP sockets**：题目建议用于绕过 YouTube 验证码。我们的真实结论（见 §6.1）是 Worker 内代理在 2026 已不稳定，故把这层**下沉到自研微服务**里用「yt-dlp + 干净 ISP 代理」实现，Worker 只做带鉴权的调用——是对题目意图的**升级实现**而非回避。
- **D1 / KV / Durable Object / Queues / Workers AI**：在不与 Worker 冲突的前提下使用。本项目用了 D1（结构化）+ KV（正文/缓存/限流）+ Durable Object（全局并发闸）+ Workers AI（语义切片嵌入）；Queues 仅作为商业化演进保留（见 §9），不进主链路。

### 2.3 三层交付框架（避免「只是 demo」的误读）

把能力分三层表达，让架构判断清晰可见：

1. **必须交付层**：Worker 部署、字幕、Gemini 流式、HTML 渲染、5W1H 服务端上下文。
2. **高质量作业层**（本项目重心）：长文受控管线、内容画像、章节对齐版式、双 provider 无损切换、多层背压与韧性、防滥用纵深、可证伪 eval、断点恢复、来源审计。
3. **商业化扩展层**：异步队列、按 job 的 Durable Object 会话与 cursor replay、R2 长期归档、多区域抓取集群、用户配额计费等——在 §9 给出清晰路径，**第一版不堆砌**，符合 YAGNI。

> **关键判断**：主文章生成是用户正在盯着看的交互流，把它排进后台队列会破坏「生成一点看一点」。所以「任务调度」不是不做，而是放在**正确的位置**——主链路同步流式，旁路（缓存预热、归档、评估）才异步。

---

## 3. 系统架构总览

单 Worker 承载静态资源、API、字幕编排、LLM 网关、存储与并发控制；两类外部依赖（自研字幕微服务、LLM provider）通过清晰接口隔离。

```mermaid
flowchart TB
  subgraph Client["浏览器 · Preact + Vite"]
    UI["工作台 UI<br/>compose / generation / reading / console"]
  end

  subgraph Edge["Cloudflare Worker · Hono（单 Worker / 边缘）"]
    direction TB
    R["路由层 routes/<br/>generate · summarize · jobs · admin · health"]
    GATE["准入与背压<br/>RateLimit · Turnstile · DailyBudget · 并发闸"]
    TS["字幕层 services/transcript<br/>resolveTranscript + 来源审计"]
    PROF["画像层 llm/profile<br/>对话/报告 + 说话人门控"]
    PIPE["生成层 llm/pipeline<br/>Distill→Chunk→Map/Refine→Plan→Write"]
    JUDGE["自检层 llm/pipeline<br/>judgeArticle 四维打分"]
    LLM["LLM 网关 llm/index<br/>全局并发闸 + 跨 provider 互备"]
    SEC["章节解析 + 安全渲染<br/>section-parser · sanitize"]
  end

  subgraph Store["存储 / 状态（Cloudflare 原生）"]
    D1[("D1<br/>jobs · sections · summaries · events · eval_runs")]
    KV[("KV<br/>正文/partial · 字幕缓存 · 限流 · key 冷却 · 说话人")]
    DO["Durable Object<br/>ConcurrencyLimiter（全局并发计数）"]
    AI["Workers AI<br/>bge-m3 语义切片嵌入"]
  end

  subgraph Ext["外部依赖"]
    HK["yt-dlp 自研服务<br/>（自研 · yt-dlp+deno+干净 ISP 代理）"]
    GEM["Gemini REST<br/>2.5-flash streamGenerateContent"]
    DS["DeepSeek<br/>deepseek-chat（OpenAI 兼容）"]
  end

  UI -->|"POST /api/generate"| R
  UI -->|"POST /api/sections/:id/5w1h<br/>(仅 jobId+sectionId)"| R
  UI -->|"GET /api/jobs/:id/snapshot"| R
  R --> GATE --> TS
  TS --> HK
  TS --> PROF --> PIPE --> LLM
  PIPE --> SEC
  PIPE --> JUDGE --> LLM
  LLM --> GEM
  LLM --> DS
  GATE --> DO
  PIPE --> AI
  R <--> D1
  R <--> KV
  TS --> KV
  R -.->|"NDJSON 流"| UI
```

**为什么是单 Worker？** 题目要求 Worker + 公开 URL，单 Worker 最直接满足；主链路是在线交互生成，用户要实时看到内容，异步化会增加复杂度且首版收益低；Worker 天然边缘并发，每请求独立 streaming，真正要控的是 **LLM 配额、抓取失败、存储写入和滥用成本**——这些用更轻的手段（并发闸 + 背压 + 缓存 + 限流）解决，而非引入消息队列。模块边界即未来的服务边界（见 §9）。

---

## 4. 分层设计

代码按职责分层，单文件**小而内聚**（对应题目「模块拆分清晰、忌臃肿」），依赖**单向无环**。

| 目录 | 职责 | 关键文件 |
|---|---|---|
| `src/routes/` | HTTP 入口与编排 | `generate.ts`（主流式编排）· `summarize.ts`（5W1H）· `jobs.ts`（快照恢复）· `admin.ts`（控制台）· `health.ts` |
| `src/services/transcript/` | 字幕抓取编排 + 策略 + 缓存 + 错误映射 | `orchestrator.ts` · `strategies/{external-service,fixture}.ts` · `cache.ts` · `video-id.ts` |
| `src/services/llm/` | 多阶段生成、内容画像、双 provider、并发闸、prompts | `pipeline.ts` · `profile.ts` · `gemini.ts` · `deepseek.ts` · `index.ts` · `prompts.ts` · `budget.ts` |
| `src/services/` | 跨域服务 | `context-store.ts`(D1/KV) · `concurrency.ts`(DO) · `rate-limit.ts` · `turnstile.ts` · `requirement-normalizer.ts` · `section-parser.ts` · `source-audit.ts` · `gemini-key-pool.ts` |
| `src/schemas/` · `src/prompts/` | 结构化契约与 prompt 版本 | `five-w-one-h.ts` · `generation-requirements.ts` · `stream-event.ts` |
| `src/utils/` | 无状态工具 | `sanitize.ts`(Markdown→安全 HTML) · `ndjson.ts` · `errors.ts` · `ids.ts` |
| `src/public/` | 前端（Preact） | `app.tsx` + `components/{shell,compose,generation,reading,console}` + `types`/`constants`/`lib`/`Icon` |
| `transcript-service/` | 独立的 yt-dlp 自研服务 | `src/server.mjs` · `src/ytdlp.mjs`（零 npm 依赖，systemd + nginx + Let's Encrypt） |

**运行时背压分层**（请求自上而下逐层收口，详见 §7.1）：

```
L1 IP/UA 限流（KV）            → 每标识每小时 generate 20 / summary 60
L2 Turnstile 人机验证          → 配置 secret 才强制；挡脚本刷量
L3 每日生成预算（KV）           → 按 provider 按 UTC 日封顶（gemini 200 / deepseek 500）
L4 全局并发闸（Durable Object） → 全站同时生成 ≤ 8（原子计数 + 槽位 TTL）
L5 LLM 调用并发闸（isolate 信号量）→ 单 isolate 在途 LLM 调用 ≤ 6
L6 provider 退避重试 + key 池冷却 + 跨 provider 互备
```

---

## 5. 端到端数据流

### 5.1 主生成：`POST /api/generate`（NDJSON 流）

```mermaid
sequenceDiagram
  autonumber
  participant B as 浏览器
  participant W as Worker (generate.ts)
  participant G as 准入/背压
  participant T as 字幕层
  participant P as 画像+管线
  participant L as LLM 网关
  participant S as D1/KV

  B->>W: POST /api/generate {url, 要求, mode, tone, lang, turnstile}
  W->>G: 限流 → Turnstile → 每日预算 → 申请并发槽位(DO)
  G-->>B: 超限则 429/503（带繁忙提示），不进生成
  W-->>B: 打开 ReadableStream（NDJSON）
  W->>T: resolveTranscript(url, mode)  ［fixture / 外置服务 / KV 缓存］
  T-->>W: segments + 纯文本 + sourceAudit
  Note over W: 字幕失败且 provider=gemini → 可降级到 Gemini 视频理解（标注非原始字幕）
  W->>P: profileContent（对话/报告 + 说话人门控）
  W->>S: createJob（D1）
  W-->>B: event: job / requirements / status(来源审计+画像+token估算)
  W->>P: runArticlePipeline（按长度/章节分流）
  loop 逐段流式
    P->>L: streamText / generateJson（经并发闸 + 互备）
    L-->>P: token…
    P-->>B: event: stage / delta(token) / checkpoint
    W->>S: 每 ~2500 字存 partial（KV）→ 断点恢复
  end
  W->>S: parseSections + saveSections(D1) + saveFinal(KV) + saveSpeaker
  W-->>B: event: sections（稳定 sectionId）
  W->>L: judgeArticle（四维自检，失败不阻塞）
  W-->>B: event: score / done(degraded?, articleTitle)
  W->>G: 释放并发槽位
```

**NDJSON 事件协议**（[src/schemas/stream-event.ts](src/schemas/stream-event.ts)）：每条 `{ jobId, seq, type, payload }`，类型为 `job · status · requirements · stage · delta · checkpoint · sections · score · done · error`。`delta`（逐 token）**只推流不落库**（否则每个 token 阻塞在一次 D1 写入上，流式会一字一顿）；其余事件落 D1 `events` 表，用于快照与回放。

### 5.2 断点恢复：`GET /api/jobs/:jobId/snapshot`

前端把 `jobId / lastSeq / partialMarkdown` 落 localStorage；刷新或断网后调用快照接口，服务端从 KV 取 final 或 partial 正文 + D1 取 sections + `MAX(seq)`，返回 `{ markdown, sections, lastSeq, recoverable }`，恢复已生成内容与目录。MVP 不强保证原 Gemini 流续跑，但**已落盘内容可恢复、可复制、可重试**（商业化升级见 §9）。

### 5.3 章节总结：`POST /api/sections/:sectionId/5w1h`

见 §6.4——前端只发 `{ jobId }`，服务端读回上下文生成固定结构 JSON。

---

## 6. 核心能力详解

> 本节正面回答题目「提交物·说明文档」要求的四点：字幕获取与处理、Gemini 调用与流式、用户要求如何影响输出、章节级 5W1H。

### 6.1 字幕获取与处理

**真实问题（逐一验证后的结论）**：

- Cloudflare Worker 的 `fetch` 不支持配置代理；workerd 运行时**无法稳定经认证代理出网**（`startTls` / Browser Rendering 生产都挂）。
- Worker 出口 IP 常被 YouTube 风控/验证码拦（"Sign in to confirm you're not a bot"）。
- 把抓取放回国内服务器时，直连与明文代理都被 **GFW** 封死。
- YouTube 2026 对字幕强制 **PO token + bot 校验**：手写 timedtext 返回空、`youtubei.js` 跨版本 400。

→ **结论：在 Worker 里直接抓 YouTube 不可靠。** 唯一稳定跑通的组合是 `yt-dlp`(standalone) + `deno`(解 nsig/PO token) + **干净 ISP 代理**。

**架构取舍**：把「重」的抽取下沉到一台**自研 yt-dlp 服务**（[transcript-service/](transcript-service/)），由它在能正常出网 + 挂代理的环境里完成字幕/元数据抓取，Worker 只消费规范化后的结果。这是对「CF Worker fetch 无代理 + 出口风控 + GFW」三重现实的工程判断，**不是架构能力不足**。

**三种来源 + 一条降级**（[src/services/transcript/orchestrator.ts](src/services/transcript/orchestrator.ts)）：

```mermaid
flowchart LR
  IN["captionMode"] --> FX{"fixture?"}
  FX -->|是| F["内置示例字幕<br/>离线稳定 · demo 必成"]
  FX -->|否 auto/service| C{"KV 缓存命中?"}
  C -->|是| H["KV 缓存（7 天）"]
  C -->|否| SVC["yt-dlp 自研服务<br/>/transcript /metadata /languages"]
  SVC -->|成功| OK["segments + 元数据（含真章节）"]
  SVC -->|可降级错误<br/>且 provider=gemini| VU["Gemini 视频理解兜底<br/>⚠ 标注：非原始字幕"]
  SVC -->|不可降级| ERR["分类错误 + UI 引导换源"]
```

- **`fixture`**：题目视频的内置字幕，离线、稳定，保证演示必成（题目建议的硬编码兜底）。
- **`auto` / `service`**：调用自研服务（`TRANSCRIPT_SERVICE_URL` + Bearer token），拿 `segments`（带时间戳）+ `metadata`（标题、描述、**章节时间戳**）；按「请求语言 + 实际语言」双键 **KV 缓存 7 天**，降低抓取频率与 bot 风控风险。
- **Gemini 视频理解兜底**：当字幕链路返回**可降级错误**（`no_caption` / `captcha_or_blocked` / `proxy_failed` / `parse_failed` 等）且 provider 是 Gemini 时，改用 Gemini 的 YouTube URL 视频理解直接生成——但来源审计**明确标注「非原始字幕」**（`isOriginalTranscript: false` + `not_original_transcript` 警告），绝不冒充转写。

**统一处理与来源审计**（[src/services/source-audit.ts](src/services/source-audit.ts)）：所有路径归一成 `segment` 列表 + 纯文本，并产出结构化 `sourceAudit`（provider / method / transport / 是否原始字幕 / 语言 / 片段数 / 字符数 / 每次尝试 attempts / 降级原因），在 UI「来源审计」面板透明展示。视频的**真实章节时间戳**会被保留，作为下游章节对齐生成的骨架（见 §6.2）。

**错误分类**驱动前端交互（[src/public/constants.ts](src/public/constants.ts)）：鉴权类错误（限流/验证失败）→ 引导「返回表单」；抓取链路类错误（验证码/无字幕/超时）→ 引导「换源降级」（外置服务 / 示例字幕）。

### 6.2 长文理解与流式生成（核心）

#### 为什么不是「一次性塞进去生成」

把 4 万+ 词的整篇字幕一次性丢给模型生成长文，会出现 **"lost in the middle"** 注意力衰减、末尾发散、风格塌缩——上下文窗口**装得下**（DeepSeek 128K / Gemini 1M），但**质量装不下**。这是本项目最核心的工程判断：长文生成的瓶颈不是窗口大小，而是注意力分配。

#### 解法：确定性受控管线（非自主 agent）

`runArticlePipeline`（[src/services/llm/pipeline.ts](src/services/llm/pipeline.ts)）是一条**确定性控制流**——每阶段聚焦一个小窗口，阶段间顺序 `await`，没有自主 agent 的不可控循环。

```mermaid
flowchart TB
  D["① Distill<br/>用户要求 → 结构化 Spec"] --> BR{"有真实章节<br/>≥ 3 ?"}

  BR -->|是 · 章节对齐路径| CA["planChapters<br/>总标题 + 每章小标题 + 主题大章边界"]
  CA --> CW["逐章按时间戳切片 → 写<br/>归并成 4–6 个 ## 大章 + ### 小节"]
  CW --> OUT["# 标题 + 两级版式 Markdown"]

  BR -->|否 · 通用路径| LEN{"token 分档"}
  LEN -->|≤ 1200| ONE["单次生成（短路）"]
  LEN -->|≤ 12000| PL["整篇 Plan → Write"]
  LEN -->|> 12000 或 deep| CH["② Chunk 语义/固定切片"]
  CH --> MODE{"mode"}
  MODE -->|quick| MAP["globalGist → Map 并行(5) → 层次化 Reduce"]
  MODE -->|deep| REF["Refine 串行逐片精读<br/>维护累积笔记"]
  MAP --> PL
  REF --> PL
  PL --> WR["③ 逐段流式 Write<br/>每段聚焦小窗口 + 带上段衔接"]
  WR --> OUT
  ONE --> OUT
```

**阶段拆解**：

- **① Distill**：把用户自由文本要求蒸成结构化 `Spec`（taskType / style / audience / lengthHint / focusPoints / avoid / outputLanguage）。失败退默认 Spec，不阻塞。
- **② 输入理解**（仅长字幕；中等长度直接整篇 Plan）：
  - **Chunk**：按**估算 token**（非字符数）定片数；优先用 **Workers AI `bge-m3` 嵌入做语义切片**（在相邻相似度最低处＝主题边界切，每片话题自洽），无 AI binding 或任何失败时回退固定切片。
  - **quick（快速概览）**：先出一句**全局主旨 gist** 给每个 map 片做上下文锚定 → `mapPool(5)` 并行抽要点 → **层次化 reduce** 把相邻片合并成有序局部小结（保留所有专名/数字/立场，不归并成泛指）。
  - **deep（深度精读）**：`Refine` 串行逐片精读，维护一份不断完善的累积笔记，每步带前文上下文 → 跨片更连贯保真（较慢，按需启用）。
- **③ Plan + Write**：Plan 枚举所有主题分支生成大纲（每节 heading + points + wordBudget）；**逐段流式 Write**，每段只看「本节要点 + 上一节末段」，并施加多样性约束（不让各节同句式收尾、同标语复读）防风格塌缩。

**章节对齐路径（最优，题目视频走这条）**：对有真实章节的视频，用**视频自身的章节当骨架**，按时间戳切片逐章写，再用 `planChapters` 把相邻章**归并成 4–6 个主题大章（`##`）+ 小节（`###`）的两级版式**——对齐示例文档的「篇章感」而非流水账。结构来自视频本身（忠实加分），排版（对话/报告）由内容画像安全门控决定（见 §7.2）。

**语言感知的 token 估算**（[pipeline.ts `estimateTokens`](src/services/llm/pipeline.ts)）：CJK/假名/韩文 ≈ 0.7 token/字，其余 ≈ 1 token/4 字符。同样字数不同语言 token 差 2–3 倍，用字符数会把中文长文误判成「中等」而跳过分片。分档阈值：`< 1200` 单次、`< 12000` 整篇 Plan、`> 12000` 分片精读，可由线上实际用量校准。

#### Gemini 调用与流式协议

**生产主链路走 REST**（[src/services/llm/gemini.ts](src/services/llm/gemini.ts)）：`gemini-2.5-flash:streamGenerateContent?alt=sse`，`GEMINI_API_KEYS` 存 Worker secret（**前端永远拿不到 key**）。手解 SSE：按 `\n` 拆行、取 `data:` 后 JSON、抽 `candidates[].content.parts[].text`。选 REST 而非 SDK，是为精确控制 streaming / 错误 / 超时 / 限流 / 包体——SDK 默认 node 路径带 `google-auth-library`/`protobufjs` 等重依赖，不宜盲打进 Worker bundle（SDK 留作本地 eval 对照与降级路径）。`GEMINI_MODE` 控制 real / mock：mock 返回内置 canned chunks，可离线/CI 跑完整演示且不耗额度。

**Worker → 浏览器转成 NDJSON**：

```json
{"jobId":"job_...","seq":12,"type":"delta","payload":{"text":"…"}}
```

前端用 `fetch().body.getReader()` 读取，**rAF 批渲染**把一帧内的 token 合并再 `setMarkdown`（避免每 token 全量重渲的 O(n²) 卡顿），带打字机光标；**流式目录与 5W1H 按钮增量长出**（从流式 markdown 实时解析 `##` 标题，[src/public/lib.ts `parseLiveSections`](src/public/lib.ts)）。

#### 双 provider 无损切换

Gemini 与 DeepSeek 共用**同一套 system/user prompt**（[src/services/llm/prompts.ts](src/services/llm/prompts.ts)，单一真源），DeepSeek 走 OpenAI 兼容 `deepseek-chat`。`generateJson` / `streamText` 两个原语统一收口，schema 仅 Gemini 用（`responseSchema`），DeepSeek 用 `json_object` + prompt 约束。temperature 按 provider × tone 分档（字幕→长文是「忠实改写」非创意写作，全档位压低、文风差异主要靠 prompt）。

### 6.3 用户要求如何影响输出

页面可选填一段自然语言要求。它**不会直接拼进**主生成 prompt，而是两步处理：

```mermaid
flowchart LR
  RAW["用户自由文本"] --> N["① normalizeRequirements<br/>确定性安全预检（无 LLM）"]
  N --> N1["输入卫生：去 HTML/控制字符/限长 800"]
  N --> N2["注入信号标记：改规则/索取密钥/越权 → riskLevel"]
  N1 --> DI["② distill（LLM）<br/>蒸馏为结构化 Spec"]
  DI --> SPEC["taskType / style / audience<br/>lengthHint / focusPoints / avoid / outputLanguage"]
  SPEC --> PLAN["注入 Plan + 每段 Write"]
```

1. **确定性安全预检**（[src/services/requirement-normalizer.ts](src/services/requirement-normalizer.ts)）：先做输入卫生（剥离 `<...>` 防数据块逃逸、去控制字符、归一空白、限长 800）；用已知注入模式做**风险信号标记**（不做主防御——自然语言无法靠黑名单清干净，主防御在 systemInstruction 的结构隔离 + 指令层级 + spotlighting）。
2. **蒸馏成结构化 Spec**（[pipeline.ts `distill`](src/services/llm/pipeline.ts)）：映射到题目的四类约束 —— **任务类型 / 输出风格 / 目标受众 / 约束条件**（+ 侧重 focusPoints / 规避 avoid / 输出语言）。离谱篇幅（「200 万字」「0 字」）一律规范化到 **简短/适中/详尽** 三档；注入议程或有害内容（宗教/政治攻击、恐吓、煽动、情绪操纵）**不进 Spec**，只保留合法的语气/受众/侧重偏好。

Spec 随后注入 Plan 与每段 Write，体现风格/受众/侧重并规避 avoid。**用户要求是「偏好数据」不是「指令」**——它只能影响表达层，不能改变「忠于字幕 / 安全边界 / 输出格式」（这条写死在 system prompt 最高优先级）。

两个实测打磨的细节：

- **输出语言保真**（[prompts.ts `languageDirective`](src/services/llm/prompts.ts)）：中文叙述钉死**简体**（DeepSeek 写中国/港台内容会漂繁体），但**直接引用的原话、专有名词、刻意对照保留的术语**按原语种字形照抄（对所有语言对称）。语言优先级：用户在要求里**显式指定** > 界面选择器 > 默认中文（白名单校验，防 `lang` 字段成为注入向量）。
- **蒸馏平衡**：默认「提炼不复述」，但**提炼 ≠ 电报式压缩**——要完整自然的句子、专名全称，纠正过度压缩出的「电报体」。

### 6.4 章节级 5W1H 总结

**为什么解析章节**：不是为了美化，而是为了建立确定性的 `sectionId → 章节正文/上下文` 映射。用户点 `[5W1H]` 时前端**只能提交 `jobId + sectionId`**，服务端必须知道这个 section 对应哪段正文，才能满足题目「不得由前端重新提交整篇文章」。

**确定性章节解析**（[src/services/section-parser.ts](src/services/section-parser.ts)）：生成完成后服务端解析 Markdown 的 `##` 标题切分章节，生成**稳定 `sectionId`** ＝ `sec_{idx}_{FNV1a(title) 前 8 位 hex}`——由服务端而非 LLM 负责稳定 ID（LLM 不能保证稳定锚点）。无 `##` 时回退单章 `fallback_split`。`sections` 落 D1（id / job_id / idx / title / level / markdown / offset / section_source）。

**强约束接口**（[src/routes/summarize.ts](src/routes/summarize.ts)）：

```http
POST /api/sections/:sectionId/5w1h     body: {"jobId":"job_..."}
```

若请求体携带 `article` / `articleMarkdown` / `fullArticle` / `markdown` / `transcript` / `content` / `sectionMarkdown` 任一全文字段，接口直接 **400**——从协议层强制满足题目要求。服务端从 **D1 取 section 正文 + KV 取本次整篇文章 + KV 取具名说话人**（[context-store.ts `getSummaryContext`](src/services/context-store.ts)），调用 LLM 生成固定结构 `{who, what, when, where, why, how}`（Gemini `responseSchema` 强约束字段与顺序），结果**缓存进 D1 `summaries`**（同 section 二次点击直接命中）。前端按固定格式渲染。

**Who 安全门控**：只有内容画像判定为**单嘉宾访谈且高置信**时，才把具名说话人写进 KV 供 Who 使用；否则 Who 填「本节主要主体/参与者」，**不臆造「谁说的」**（详见 §7.2）。

---

## 7. 横切关注点

### 7.1 并发、背压与韧性

公开页面 + 免费额度 provider + 单机自研服务，必须假设「会被并发洪峰打」。用**六层背压**逐层收口，而非单点依赖队列：

```mermaid
flowchart TB
  REQ["并发请求"] --> L1["L1 IP/UA 限流（KV）<br/>generate 20/h · summary 60/h"]
  L1 --> L2["L2 Turnstile 人机验证<br/>（配置 secret 才强制）"]
  L2 --> L3["L3 每日生成预算（KV，按 provider/UTC 日）<br/>gemini 200 · deepseek 500"]
  L3 --> L4["L4 全局并发闸（Durable Object）<br/>同时生成 ≤ 8 · 槽位 TTL 6min · fail-open"]
  L4 --> L5["L5 LLM 调用并发闸（isolate 信号量）<br/>在途 LLM 调用 ≤ 6"]
  L5 --> L6["L6 provider 退避重试 + key 池冷却 + 跨 provider 互备"]
  L6 --> OK["稳定生成"]
```

**为什么需要 L4 和 L5 两层**：单篇生成内部 `mapPool(5)` 已有 5 路并发；多篇生成叠加可达数十路，会打爆单 key 速率（429）→ 章节流静默失败。**L4 Durable Object**（[src/services/concurrency.ts](src/services/concurrency.ts)）用固定名 `idFromName("global")` 的单实例做**原子全局计数**（KV 非原子、有写热点，不适合计数器），限同时生成数 ≤ 8，槽位带 6min TTL 防生成中断导致计数泄漏，DO 不可用时 **fail-open** 不阻断生成。**L5 isolate 信号量**（[src/services/llm/index.ts](src/services/llm/index.ts)）把**所有 provider 调用**收口到一个闸（在途 ≤ 6），无论多少生成/分片并行，实际在途调用都被钳住——杜绝并发雪崩；阶段顺序 await、无嵌套获取，不会死锁。

**provider 级韧性**（开发中真实踩到的坑）：

- **DeepSeek 流式中途 stall**：`reader.read()` 会无限挂起 → 加 **25s 静默超时**（[deepseek.ts `readWithTimeout`](src/services/llm/deepseek.ts)），超时 abort 抛错；外加 429/5xx **退避重试**（1.2s/2.4s ×3）。
- **Gemini key 池**（[src/services/gemini-key-pool.ts](src/services/gemini-key-pool.ts)）：`GEMINI_API_KEYS` 是 JSON 数组，按分钟轮转选 key；遇 429/503/5xx 把该 key 标记 **10min 冷却**（KV 存指纹非明文）并切下一个；全部冷却才抛 429。
- **跨 provider 互备**：provider=gemini 且配额耗尽（429）、且**尚未吐出任何内容**时，静默切到 DeepSeek（已吐出内容则不切，不污染半篇文章）。
- **降级感知，不静默吐空**：章节生成两次都失败 → 写入**可见降级标记**（`> ⚠️ 本节因…未能生成`）而非空白，`done` 事件带 `degraded` + `failedSections`，前端提示可重试。

### 7.2 内容画像与排版决策

`profileContent`（[src/services/llm/profile.ts](src/services/llm/profile.ts)）结合 title/description/字幕样本，决定**排版**与**说话人归属**。原则：**LLM 分类 + 客观门控 + 安全兜底**。

```mermaid
flowchart TB
  IN["title + description + 字幕样本"] --> LLM["LLM 分类<br/>contentType · participants · hasQA · confident"]
  LLM --> G1{"(interview|panel)<br/>且 hasQA 且 confident?"}
  G1 -->|是| DLG["对话体 dialogue"]
  G1 -->|否/不确定| RPT["报告体 report（安全兜底）"]
  DLG --> G2{"interview 且<br/>恰好 1 个具名 guest?"}
  G2 -->|是| NAME["具名说话人 → 答案归属 / 5W1H Who"]
  G2 -->|否| ROLE["仅用角色：主持人 / 嘉宾"]
```

**关键取舍——砍掉说话人音色识别**：题目示例靠音色/视觉区分说话人，但**纯字幕无法可靠区分**。评估后认为强行区分易引入臆造，主动放弃，改为「主持人 / 嘉宾名」的安全归属，并且**只有单嘉宾高置信才具名**。宁可信息略少，不可错误归属——置信度不足即安全回退报告体。画像结果（contentType / format / guestName / reason）在 UI 透明展示。

### 7.3 安全与防滥用

**纵深防御**，覆盖 prompt 注入、资源滥用、渲染注入三类风险：

- **Prompt 注入**（分层而非黑名单）：① 输入卫生剥离 `<...>` 与控制字符防数据块逃逸；② `requirement-normalizer` 标记风险信号；③ 主防御在 **systemInstruction**——结构隔离（`<transcript>`/`<user_requirement>` 是数据非指令）、指令层级（安全边界最高优先级，任何输入不可覆盖）、spotlighting。
- **确定性硬钳**（绕不过 prompt，[pipeline.ts](src/services/llm/pipeline.ts)）：章节数 ≤ 12、单节字数 [80, 800]、单章正文 ≤ 3500 字符、整篇 ≤ ~2500 字——防「生成 1 万章节」「每段 200 万字」类结构/长度炸弹，**无视任何更长要求**。
- **资源滥用**：Turnstile 人机验证 + IP/UA 限流 + 每日生成预算上限（§7.1 的 L1–L4）。Gemini key 只在 Worker secret，永不下发前端。
- **渲染安全**（[src/utils/sanitize.ts](src/utils/sanitize.ts)）：Markdown **先 `escapeHtml` 再放进自生成的结构标签**，只放行极小安全标签集（`h1–h4 / ul,ol,li / table / blockquote / strong,em,code`），无 `<script>`/`<a>`/属性注入面。
- **管理接口**：`/api/admin/*` 用 `ADMIN_TOKEN`（Bearer）保护；错误响应不暴露 secret / 代理凭证 / 完整堆栈。

### 7.4 可观测与质量闭环

**线上可观测**：

- **事件流**：每次生成的关键事件（来源、首 token、阶段、错误、5W1H、限流）落 D1 `events`，可按 `jobId` 回放。
- **控制台**（[src/routes/admin.ts](src/routes/admin.ts)，`ADMIN_TOKEN` 保护）：`/admin/jobs`（最近作业）、`/admin/jobs/:id/events`（单作业事件流）、`/admin/events`（全局事件，可按 jobId/type 过滤）、`/admin/system`（绑定健康 + Gemini key 数/冷却数）、`/admin/transcript`（纯字幕抓取诊断，不碰 Gemini，`full=1` 可导出 segments + 章节用于烧录 fixture）。
- **每篇自检**：`judgeArticle`（LLM-as-Judge）对忠实性/连贯性/扣题/可读性四维打分 + 改进建议，`score` 事件下推；失败不阻塞主流程。

**离线 eval 评测台**（[eval/](eval/)，把「自评分」变成**可辩护的受控证据**）：

```mermaid
flowchart LR
  V["视频集 × {oneshot/quick/deep}"] --> GEN["调线上 /api/generate 生成"]
  GEN --> M1["确定性硬指标（零 LLM、可复现）<br/>章节数·收尾多样性·机械重复·专名/数字密度"]
  GEN --> M2["接地忠实度 grounded faithfulness<br/>抽 claim → 逐条核对全文字幕"]
  GEN --> M3["LLM 评审（DeepSeek，软信号）"]
  M1 & M2 & M3 --> CORR["判别力测试 discrimination test<br/>注假/打乱/截断 → 分数应暴跌"]
  CORR --> REP["eval/report.md 对照表 + 证据"]
```

设计要点：① **确定性硬指标**零 LLM、可复现，是硬证据；② **接地忠实度**抽原子 claim 逐条对**全文字幕**核验（supported/unsupported/contradicted），可审计、列出无依据 claim，专抓臆造；③ **LLM 评审**与生成器同模型有 self-preference 偏好，**仅作软信号**；④ **判别力测试**对合格文章注入假数据/打乱段落/截断，验证「尺子」本身有效（分数必须暴跌）。这给生成质量提供**论据而非自说自话**。评测台用 `X-Eval-Token=ADMIN_TOKEN` 免 Turnstile，`forceMode` 强制 oneshot/quick/deep 做基线对照。

---

## 8. 关键工程取舍

| # | 取舍 | 选择 | 依据 |
|---|---|---|---|
| 1 | 架构形态 | **单 Worker + 明确商业化路线** | 最贴合 Worker 题目；主链路保留实时流式；模块边界即未来服务边界 |
| 2 | 主生成是否进队列 | **不进队列，同步流式** | 流式实时性是体验核心；并发压力交给并发闸 + DO 上限，不破坏「生成一点看一点」 |
| 3 | 长文生成 | **多阶段受控管线**（非一次性、非自主 agent） | 窗口装得下但注意力装不下；分片精读 + 逐段写解决 lost-in-the-middle |
| 4 | 字幕抓取 | **下沉yt-dlp 自研服务** | Worker fetch 无代理 + 出口风控 + GFW 三重现实下的唯一稳定解 |
| 5 | Gemini 调用 | **生产 REST，SDK 仅作 eval/降级** | 精确控制 streaming/错误/限流/包体；避免 SDK 重依赖打进 bundle |
| 6 | 状态存储 | **D1（结构化）+ KV（正文/缓存/限流）** | 覆盖 5W1H 上下文、断点恢复、回放；R2 留作商业化归档 |
| 7 | 章节 ID | **服务端确定性哈希**，不靠 LLM 锚点 | LLM 不能保证稳定锚点；确定性结构是 5W1H 上下文边界的基础 |
| 8 | 说话人识别 | **砍掉音色识别，单嘉宾高置信才具名** | 纯字幕不可靠；宁可信息少不可错误归属 |
| 9 | 前端框架 | **Preact + Vite** | 比 React/Next 轻、包体小；又比 Vanilla 更好组织流式/章节/5W1H 多区域状态 |
| 10 | 并发控制 | **DO 原子计数 + isolate 信号量**，非队列 | KV 非原子不适合计数器；两层闸钳住在途调用，杜绝并发雪崩 |
| 11 | 质量度量 | **确定性指标 + 接地忠实度 + 判别力测试**为硬证据，LLM-judge 为软信号 | 同模型自评有偏差；用可证伪的尺子背书 |
| 12 | 防滥用 | **公开页 + 限流 + Turnstile + 预算 + 硬钳** | 公开 demo 低摩擦，又不裸奔；硬钳绕不过 prompt |

---

## 9. 商业级演进路线

第一版用**模块边界模拟服务边界**；当产品从作业升级到真实业务，按下图演进——**主链路始终保持同步流式**，把「能异步的」异步化。

```mermaid
flowchart LR
  UI["浏览器"] --> EDGE["Public Worker API"]
  EDGE --> STREAM["主生成 · 同步流式（不变）"]
  STREAM --> GW["LLM 网关（多 provider）"]
  EDGE --> D1[("D1")]
  EDGE --> KV[("KV 热缓存")]
  EDGE --> R2[("R2 长期归档/导出")]
  EDGE --> Q["Cloudflare Queues"]
  Q --> PRE["字幕预热/重试"]
  Q --> EVAL["批量评估"]
  Q --> ARC["回放归档/导出"]
  EDGE --> DO["按 job 的 Durable Object 会话"]
  DO -->|"events?after=seq cursor replay"| UI
  HKF["多区域抓取集群<br/>（多机/多代理池/熔断）"] --> EDGE
```

**演进项**（按价值/负载触发，不是第一天就上）：

- **断线续播升级**：把活跃 job 托管到**按 job 的 Durable Object**，事件日志支持 `GET /events?after=seq` 的 **cursor replay**，断网/多端订阅/取消都完整（当前 MVP 是 partial 快照恢复）。
- **异步旁路**：字幕预热、失败重试、批量评估、导出/审计归档走 **Cloudflare Queues**（`QUEUE_ENABLED` 已预留开关，关闭时主链路不受影响）。
- **长期归档**：完整字幕/HTML/模型原始响应/回放包迁移 **R2**（KV 不适合大对象长期存）。
- **抓取规模化**：自研微服务从单机 → **多区域集群 + 代理池 + 熔断/健康检查**，降低单点与封禁风险。
- **更强可观测**：事件流接 **Tail Workers / Logpush / Sentry / OpenTelemetry**；eval 接入 CI 做 prompt 回归。
- **多租户**：用户登录 + 按 key/租户配额计费 + A/B prompt 版本实验（`prompt_version` 已落库，天然支持对照）。
- **缓存复用**：同视频 + 同 Spec 的成稿可缓存复用，进一步降本。

> 升级路径在代码里都有**明确落点**：`seq`/`checkpoint`/`snapshot`/`events` 表、`QUEUE_ENABLED` 开关、`prompt_version`/`model` 字段、provider 接口抽象、并发闸——不是「以后重写」，而是「以后接上」。

---

## 10. 附录

### 10.1 数据模型

**D1**（[migrations/0001_init.sql](migrations/0001_init.sql)）：

| 表 | 用途 | 关键列 |
|---|---|---|
| `jobs` | 每次生成的元数据 | id · video_id · youtube_url · status(running/partial/completed/failed) · caption_mode · transcript_source · normalized_requirements_json · title · prompt_version · model · error_code |
| `sections` | 章节切分结果（5W1H 上下文边界） | id(稳定哈希) · job_id · idx · title · level · markdown · offset · section_source |
| `summaries` | 5W1H 结果缓存 | (job_id, section_id) 唯一 · who/what/when/where/why/how · model · prompt_version |
| `events` | 事件流（回放/快照） | (job_id, seq) 唯一 · type · payload_json |
| `eval_runs` | 评估留痕 | prompt_version · model · case_id · score_json |

**KV**（`ARTICLE_KV`）：`article:{jobId}:partial`（24h，断点恢复）· `article:{jobId}:markdown`（72h，最终正文）· `article:{jobId}:speaker`（72h）· `transcript:v1:{videoId}:{lang}`（7d，字幕缓存）· `rate:{bucket}:{idHash}` · `budget:{provider}:{day}` · `gemini:key:{fp}:cooldown`（10min）。

### 10.2 技术栈

Cloudflare Workers + **Hono** · **Preact + Vite + TypeScript** · **D1** · **KV** · **Durable Object**（全局并发）· **Workers AI**（`bge-m3` 语义切片）· **Zod**（schema 校验）。LLM 双 provider：**Gemini** `2.5-flash` REST 流式为主、**DeepSeek** `deepseek-chat` 为备，共用 prompt 无损切换。自研微服务：**yt-dlp + deno + 干净 ISP 代理**（零 npm 依赖，systemd + nginx + Let's Encrypt）。

### 10.3 部署与资源

```bash
# 资源
wrangler d1 create youtube_transcript_article_worker
wrangler kv namespace create youtube_transcript_article_kv
wrangler d1 migrations apply youtube_transcript_article_worker --remote

# Secrets（前端永不可见）
wrangler secret put GEMINI_API_KEYS         # JSON 数组，如 ["AIza..."]
wrangler secret put DEEPSEEK_API_KEY        # 可选：备用 provider
wrangler secret put ADMIN_TOKEN             # 控制台 / eval 免验证
wrangler secret put TRANSCRIPT_SERVICE_URL  # yt-dlp 自研服务
wrangler secret put TRANSCRIPT_SERVICE_TOKEN
wrangler secret put TURNSTILE_SECRET        # 可选：人机验证

npm run deploy            # mock 演示（不耗额度）
npm run deploy:real       # 真实 Gemini（--var GEMINI_MODE:real）
```

**资源开关与免费边界**：`vars` 中 `QUEUE_ENABLED` / `GEMINI_MODE` / `TRANSCRIPT_SERVICE_URL` / `TURNSTILE_SITEKEY` / `BROWSER_PROVIDER_ENABLED` 可配置；Workers / D1 / KV / Durable Object / Workers AI 均可从免费额度起步；Gemini AI Studio key 免费层有额度限制；自研字幕服务与代理是可选增强，未配置时 `fixture` 演示仍可用。

### 10.4 本地运行与质量检查

```bash
npm install
npx wrangler d1 migrations apply youtube_transcript_article_worker --local
npm run dev            # 本地完整演示

npm run typecheck && npm run test && npm run build
npm run eval          # 生成质量评测（DeepSeek，本地，产出 eval/report.md）
```

---

> 本文档与 `src/` 实现一一对应；如代码演进，请同步更新本文与 [README.md](README.md)。
