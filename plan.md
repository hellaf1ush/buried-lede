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

### 2.1 硬约束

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

### 2.2 可选项

- **Webshare 代理 / Cloudflare TCP sockets**：题目建议用于绕过 YouTube 验证码。我们的真实结论（见 §6.1）是 Worker 内代理在 2026 已不稳定，故把这层**下沉到自研微服务**里用「yt-dlp + 干净 ISP 代理」实现，Worker 只做带鉴权的调用——是对题目意图的**升级实现**而非回避。
- **D1 / KV / Durable Object / Queues / Workers AI**：在不与 Worker 冲突的前提下使用。本项目用了 D1（结构化）+ KV（正文/缓存/限流）+ Durable Object（全局并发闸）+ Workers AI（语义切片嵌入）；Queues 仅作为商业化演进保留（见 §9），不进主链路。

### 2.3 三层交付框架

把能力分三层表达，让架构判断清晰可见：

1. **必须交付层**：Worker 部署、字幕、Gemini 流式、HTML 渲染、5W1H 服务端上下文。
2. **高质量作业层**（本项目重心）：长文受控管线、内容画像、章节对齐版式、双 provider 无损切换、多层背压与韧性、防滥用纵深、可证伪 eval、断点恢复与**章节级续传**、来源审计。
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
  UI -->|"POST /api/jobs/:id/resume<br/>(章节级续传)"| R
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
L1 IP/UA 限流（KV）            → 每标识每小时 generate 40 / summary 120
L2 Turnstile 人机验证          → 配置 secret 才强制；挡脚本刷量
L3 每日生成预算（KV）           → 按 provider 按 UTC 日封顶（gemini 200 / deepseek 500）
L4 全局并发（Durable Object）   → 全站同时生成 ≤ 8；满则排队给位次+ETA（原子计数 + 心跳 TTL）
L5 LLM 调用闸（双层）          → isolate 本地快闸（capacity 推导）+ DO 全局闸（跨 isolate，默认 6）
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
  W->>G: 流前闸：限流 → Turnstile → 每日预算（超限 429/403，不进生成）
  W-->>B: 打开 ReadableStream（NDJSON）
  W->>G: 申请并发槽位(DO)：未满立即放行；满则入队
  G-->>B: event: queue（位次 + ETA，空出名额自动继续）
  W->>T: resolveTranscript(url, mode)  ［fixture / 外置服务 / KV 缓存］
  T-->>W: segments + 纯文本 + sourceAudit
  Note over W: 字幕失败且 provider=gemini → 降级到 Gemini 视频理解（标注非原始字幕）
  W->>P: profileContent（对话/报告 + 说话人门控）
  W->>S: createJob + saveJobMeta（字幕原文 + 视频信息）
  W-->>B: event: job / requirements / status(来源审计+画像+token估算)
  W->>P: runArticlePipeline（按长度/章节分流）
  loop 逐段流式
    P->>L: streamText / generateJson（经并发闸 + 互备）
    L-->>P: token…
    P-->>B: event: stage / delta(token) / checkpoint
    W->>S: 每 ~2500 字存 partial(KV) + 续期并发槽位（心跳）
  end
  W->>S: parseSections + saveSections(D1) + saveFinal(KV) + saveSpeaker
  W-->>B: event: sections（稳定 sectionId）
  W->>L: judgeArticle（四维自检，失败不阻塞）
  W-->>B: event: score / done(degraded?, articleTitle)
  W->>L: 预生成全部章节 5W1H（同 provider · 有界并发）
  W-->>B: event: summary ×N（点击即显）
  W->>G: 释放并发槽位（让队首晋升）
```

**NDJSON 事件协议**（[src/schemas/stream-event.ts](src/schemas/stream-event.ts)）：每条 `{ jobId, seq, type, payload }`，类型为 `job · status · requirements · stage · delta · checkpoint · queue · sections · summary · score · done · error`。`delta`（逐 token）**只推流不落库**（否则每个 token 阻塞在一次 D1 写入上，流式会一字一顿）；其余事件落 D1 `events` 表，用于快照与回放。

### 5.2 展示恢复：`GET /api/jobs/:jobId/snapshot`

前端把 `jobId / lastSeq / partialMarkdown` 落 localStorage；刷新或断网后调用快照接口，服务端从 KV 取 final 或 partial 正文 + D1 取 sections + `MAX(seq)`，返回 `{ markdown, sections, lastSeq, recoverable }`，**把已生成内容与目录恢复出来用于展示/复制**（只读，不继续生成；要继续生成见 §5.3）。

### 5.3 章节级续传：`POST /api/jobs/:jobId/resume`

某章因限流/网络失败（降级标记）或整条流中断后，**从失败章节接着跑，而不是从头重来**——保住用户已经等掉的时间。

实现关键是一份**可持久化的生成计划** `ResumePlan`（[pipeline.ts](src/services/llm/pipeline.ts) · KV `article:{jobId}:resume` · 24h）：规划阶段（Distill→Plan / 章节规划）后固化「标题 + 每章 heading/版式 + 输入切片」，逐章生成时把每章 `body/status/bodyTail` 写回。**fresh 生成与 resume 共用同一个 `writeFromPlan`**——`done` 章节直接回放（**零 LLM 调用**），`pending/failed` 章节才（重新）生成：

```mermaid
flowchart LR
  FAIL["某章降级 / 流中断"] --> BTN["前端「续写失败章节」"]
  BTN --> RES["POST /jobs/:id/resume"]
  RES --> LD["加载 ResumePlan（KV）"]
  LD --> WFP["writeFromPlan（fresh/resume 共用）"]
  WFP --> DONE["done 章节 → 即时回放（不调 LLM）"]
  WFP --> REDO["pending/failed 章节 → 续跑"]
  REDO --> FIN["重解析章节 + saveFinal + 自检 → done"]
  DONE --> FIN
```

要点：① **不重抓字幕、不重跑 Distill/Map/Refine/Plan**——最贵的上游只跑一次，resume 只为未完成章节付费；② **两条路径都覆盖**（章节对齐按时间戳切片、通用路径按 outline 小节）；③ 续传走完整准入（限流 + 每日预算 + 并发闸），但**免 Turnstile**（只能续传已存在的合法 job，滥用面有限，强行再验证会破坏「点一下接着跑」）；④ 单次生成 / mock / 短文不产生 `ResumePlan`，resume 返回 `not_resumable`（它们很便宜，直接重生成即可）。

**静默续写**：前端 `consumeStream` 接 `silentBaseline`（已显示字数），新流累计未追平 baseline 前不触发 `setMarkdown`，旧正文保留不动，追上后整体替换——续写不重走 timeline、不清屏，体感「从断点接上」。

**切 DS 续写复用 `/resume`**：「Gemini 慢 → 切 DS」与「续写」走同一条 `/resume` 路径（body 带 `provider=deepseek`），后端覆写 `plan.provider` 持久化；已完成章节直接回放，未完成章节用 DS 续。当前 `provider === "deepseek"` 时前端隐藏「切 DS」按钮。

**计划尚未就绪的回退**：上游阶段（Gemini 仍在 distill/plan）尚无 `ResumePlan` 时，`/resume` 返回 409 + `fallbackParams`（生成时已落库的合法参数）。前端切到 DS、亮出表单（参数已填、Turnstile 刷新），点一次「生成」即用缓存字幕整篇重跑——任意阶段都有可重试的起点。

### 5.4 章节总结：`POST /api/sections/:sectionId/5w1h`

见 §6.4——前端只发 `{ jobId }`，服务端读回上下文生成固定结构 JSON。

---

## 6. 核心能力详解

> 本节正面回答题目「提交物·说明文档」要求的四点：字幕获取与处理、Gemini 调用与流式、用户要求如何影响输出、章节级 5W1H。

### 6.1 字幕获取与处理

**真实问题（逐一验证后的结论）**——分两类。第一类是 **Cloudflare Worker 边缘运行时（workerd）的硬限制，常规大型分布式后端根本不会遇到**：

- **`fetch` 不支持配置代理**：Worker 只能裸 `fetch`，无法指定出站代理；而稳定抓 YouTube 必须挂干净代理。
- **`startTls()` / Browser Rendering 生产不稳**：想用 TCP socket 手写「CONNECT 代理 + TLS」绕过上一条也不行——workerd 的 `startTls` 在生产不可靠 → 在 Worker 里**无法稳定经认证代理出网**。
- **无长跑进程 / 无法装二进制**：yt-dlp（standalone）+ deno（解 nsig / PO token）需要能装可执行文件、能拉子进程的环境，Worker 没有。

第二类是 **YouTube 自身的抓取门槛（与运行时无关，任何后端都要处理）**：

- Worker 出口 / 数据中心 IP 常被风控拦（"Sign in to confirm you're not a bot"）；出站受限的网络里直连 / 明文代理还会被 **GFW** RST。
- 字幕强制 **PO token + bot 校验**：手写 timedtext 返回空、`youtubei.js` 跨版本 400。

→ **结论：在 Worker 里直接抓 YouTube 不可靠。** 唯一稳定跑通的组合是 `yt-dlp`(standalone) + `deno`(解 nsig/PO token) + **干净 ISP / 住宅代理**，且必须跑在一台能正常出网、可挂代理、可装二进制的常规服务器上。

**架构取舍**：把「重」的抽取下沉到一台**自研后端服务**（[transcript-service/](transcript-service/)），在能正常出网 + 挂代理的环境完成字幕/元数据抓取，Worker 只消费规范化结果。关键认识：上面**第一类全是「边缘运行时短板」**——常规分布式后端（VM/容器里跑 Node/Go）有完整 socket / TLS / 进程控制，这段逻辑会直接内嵌、根本不必拆；这里拆成独立服务，正是把 Worker 运行时的短板隔离在外、让题目要求的「部署在 Cloudflare Worker」主体保持轻量，**是工程判断而非架构能力不足**。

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

#### 自研字幕服务部署

[transcript-service/](transcript-service/) 是独立部署的 Node 服务，跑在能正常出网、可挂代理、可装二进制的常规云主机/VM 上。组合是 **yt-dlp**（自带 Python 的 standalone 二进制）+ **deno**（解 nsig / PO token）+ 干净 ISP / 住宅代理，对外暴露带鉴权的 HTTPS 接口供 Worker 调用。

接口（除 `/healthz` 外均需 `Authorization: Bearer <AUTH_TOKEN>`）：

- `GET /healthz` — 探活；
- `GET /transcript?v=<videoId 或 URL>&lang=en` — 返回 `segments`（含时间戳）+ 纯文本 + 元数据；
- `GET /metadata?v=...` — 仅返回标题、频道、时长、章节时间戳；
- `GET /languages?v=...` — 列出可用字幕轨道。

错误码：400 参数错 / 401 未鉴权 / 404 无字幕 / 502 出口被 bot 校验拦 / 504 超时。

**一键部署**：仓库根 `.secrets/deploy.env` 填 `DEPLOY_HOST/USER/PASSWORD/DOMAIN/CERTBOT_EMAIL`，`.secrets/service.env` 填 `AUTH_TOKEN/PROXY_URL`，云厂商安全组放行 80/443，运行 `bash transcript-service/deploy.sh`。脚本自动装 Node/yt-dlp/deno → 部署 systemd 服务（监听 127.0.0.1:8787）→ nginx 反代 → acme.sh 申请 Let's Encrypt 证书并启用 HTTPS → 健康检查；证书自动续期。

Worker 端配置 `TRANSCRIPT_SERVICE_URL` 与 `TRANSCRIPT_SERVICE_TOKEN`（`wrangler secret put`）即接入；未配置时 `serviceAvailable: false`，前端会禁用「自研服务」选项并提示降级。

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

**区分「慢」与「挂」**：长章节里模型可能数十秒不吐字——单看静止光标像卡死。故在光标处按「距上次 token 的间隔」显示活体状态：有字 = `写作中`、停 1–12s = `思考中`、>12s = `模型较慢`、后端章节重试（`stage` 事件带 `note:"retry"`）= `重试中`；并给**按已写章节均耗时估算、每秒倒数、每章校准、完成归 0** 的 ETA。真失败（单章两次失败 / 整条 error）才显示失败态——慢和挂从此分开。1s 阈值确保停顿一秒即有反馈。

**进度条三态**：`done`（绿）/ `active`（橘色脉冲）/ `pending`（灰）。完成判定严格用 `status === "completed"`，partial / error / 写作中均不算完成，避免进度条提前全绿。

#### 双 provider 无损切换 + 降级透明化

Gemini 与 DeepSeek 共用**同一套 system/user prompt**（[src/services/llm/prompts.ts](src/services/llm/prompts.ts)，单一真源），DeepSeek 走 OpenAI 兼容 `deepseek-chat`。`generateJson` / `streamText` 两个原语统一收口，schema 仅 Gemini 用（`responseSchema`），DeepSeek 用 `json_object` + prompt 约束。temperature 按 provider × tone 分档（字幕→长文是「忠实改写」非创意写作，全档位压低、文风差异主要靠 prompt）。

LLM 层共 5 处 `gemini → deepseek` 自动 fallback（[index.ts](src/services/llm/index.ts) 中的一次性写作 / generateJson / streamText / 5W1H，以及 [pipeline.ts](src/services/llm/pipeline.ts) 的章节重试）。fallback 通过 [switch-tracker.ts](src/services/llm/switch-tracker.ts) 的 `AsyncLocalStorage` 上抛到请求处理函数——LLM 原语不改签名、不传回调，请求级隔离干净。[generate.ts](src/routes/generate.ts) / [jobs.ts](src/routes/jobs.ts) 在请求外层 `withProviderSwitchTracker` 注册回调，每次 fallback emit `provider_switched` SSE（携带 `at` / `from` / `to` / `reason` / `actualProvider`），`done` 事件附带 `actualProvider` 与 `providerSwitchCount`，自检 `score.model` 取 `actualProvider`。前端弹一次警告 Toast，并在进度条常驻 `modelChip`——一致显示当前 provider，发生过切换则显示 `请求 → 实际`，鼠标悬停说明原因。

#### 章节失败防御

章节写作（[pipeline.ts `writeFromPlan`](src/services/llm/pipeline.ts)）针对 LLM 中段限流叠加三层防御：

- **emit 后切换**：`streamTextWithFailover` 仅在「未吐出任何 token」时切 DS，因此 Gemini 流中段 429 会让本章直接 failed。`writeFromPlan` 在 attempt 1 主动切到 DS 重写本章，切换处 yield 一段分隔标记（接受已 emit 部分的小污染换章节可用）。
- **Sticky provider**：本章触发切换后 `stickyProvider` 持久化到 DeepSeek，后续章节直接用 DS，不再每章从 Gemini 重撞 RPM。
- **章节间 cooldown**：触发过切换或失败的章节后插 500ms 间隔，给 provider 的 RPM 桶冷却；正常路径零开销。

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
2. **蒸馏成结构化 Spec**（[pipeline.ts `distill`](src/services/llm/pipeline.ts)）：映射到题目的四类约束 —— **任务类型 / 输出风格 / 目标受众 / 约束条件**（+ 侧重 focusPoints / 规避 avoid / 输出语言 / **硬约束 constraints[]**）。离谱篇幅（「200 万字」「0 字」）一律规范化到 **极简/简短/适中/详尽** 四档；注入议程或有害内容（宗教/政治攻击、恐吓、煽动、情绪操纵）**不进 Spec**，只保留合法的语气/受众/侧重偏好。

Spec 随后注入 Plan 与每段 Write，体现风格/受众/侧重并规避 avoid。**用户要求是「偏好数据」不是「指令」**——它只能影响表达层，不能改变「忠于字幕 / 安全边界 / 输出格式」（这条写死在 system prompt 最高优先级）。

#### 篇幅四档与硬约束

[`lengthBudgetFor`](src/services/llm/pipeline.ts) 把 `lengthHint` 映射为「总字数 / 章数上限 / 单章下限」三轴硬钳，按成人中文默读 ~350 字/分钟与主流平台中位字数推导：

| 档 | 总字数 | 章数上限 | 阅读时长 | 对标场景 |
|---|---|---|---|---|
| 极简 | 800 | ≤4 | ~2.3 min | 速览 / 电梯演讲 |
| 简短 | 1500 | ≤6 | ~4.3 min | 公众号短文 / 知乎答案 |
| 适中 | 2800 | ≤8 | ~8 min | 36 氪 / 公众号深度 |
| 详尽 | 5000 | ≤12 | ~14 min | HBR / 财新 深度 |

distill 提示词把 `lengthHint` 严格判到四档之一（含「3 分钟/速览/扫读/电梯版/极简」一律入「极简」），plan 与每段 Write 都按此摊薄字数。

- **`spec.constraints[]` 硬约束字段**：distill 把 user_requirement 中**可验证违反**的硬规则抽出成数组（「短句为主」「不要背景铺垫」「以结论开头」等），在写作提示词里独立成 `<hard_constraints>` 块，「违反任一条须重写本节」。

- **字数硬区间**：单章字数提示用 `X–Y 字（硬区间，超出或低于均须重写）`，±15% 双向钳住——单边硬上限会让模型保守、单边下限会让模型冗长。

- **极简档不走章节对齐**：章节对齐路径会保留视频原生章节数，无法满足极简档的章数上限——故 `lengthHint === "极简"` 时强制走通用 plan 路径，让章数硬钳生效。

两个实测打磨的细节：

- **输出语言保真**（[prompts.ts `languageDirective`](src/services/llm/prompts.ts)）：中文叙述固定为**简体**（DeepSeek 写中国/港台内容倾向输出繁体），但**直接引用的原话、专有名词、刻意对照保留的术语**按原语种字形照抄（对所有语言对称）。语言优先级：用户在要求里**显式指定** > 界面选择器 > 默认中文（白名单校验，防 `lang` 字段成为注入向量）。
- **蒸馏平衡**：默认「提炼不复述」，但**提炼 ≠ 电报式压缩**——要完整自然的句子、专名全称，纠正过度压缩出的「电报体」。

### 6.4 章节级 5W1H 总结

解析章节不是为了美化，而是为建立确定性的 `sectionId → 章节正文/上下文` 映射——只有这样，前端点 `[5W1H]` 时才能**仅凭 `jobId + sectionId`** 让服务端找回对应正文，落实题目「不得由前端重新提交整篇文章」。

#### ① sectionId：服务端生成，稳定且防撞

生成完成后解析正文 `##` 标题切分章节（[section-parser.ts](src/services/section-parser.ts)），每节生成 `sectionId = sec_{index}_{FNV1a(title) 取 8 位 hex}`（如 `sec_0_a1b2c3d4`；无 `##` 时回退单章 `fallback_split`）。**由服务端而非 LLM 负责**——LLM 给不出稳定锚点。两段各司其职，这也回答了「同名标题会不会撞」：

| 片段 | 作用 | 同名标题时 |
|---|---|---|
| `index`（章节序号 0,1,2…） | **保唯一** | 两个同名章得 `sec_0_…` 与 `sec_3_…`，哈希相同也不串 |
| `FNV1a(title)` 哈希 | **保稳定** | 同一篇里同位置标题，重生成/续传时得同一 ID → 5W1H 缓存命中、续传锚点不漂 |

`sections` 落 D1（`id / job_id / idx / title / level / markdown / offset / section_source`），成为后续取上下文的边界。

#### ② 端到端流程：跟随报告预生成，点击即显

```mermaid
flowchart TB
  subgraph GEN["报告 done 之后（服务端，同一 provider）"]
    PS["parseSections：扫 ## 标题"] --> SID["sectionId = sec_index_hash"]
    SID --> SV["saveSections → D1"]
    SV --> PRE["有界并发池预生成全部章节 5W1H<br/>（避免一次性并发 N 章拉高内存）"]
    PRE --> SUM["saveSummary → D1 summaries<br/>+ 随 summary 事件边生边推前端"]
  end
  subgraph CLK["用户点 [5W1H] / 历史回看"]
    REQ["POST /sections/:id/5w1h（仅 jobId+sectionId）"] --> GUARD{"带全文字段?"}
    GUARD -->|是| R400["400 拒绝"]
    GUARD -->|否| CTX["getSummaryContext：<br/>D1 取本节正文 + KV 取整篇 + KV 取具名说话人"]
    CTX --> HIT{"summaries 已有?"}
    HIT -->|"是（预生成命中）"| SHOW["即时渲染 Who/What/When/Where/Why/How"]
    HIT -->|"否（兜底）"| LLM["LLM：Gemini responseSchema 固定字段与顺序"]
    LLM --> SHOW
  end
  SUM -. 已落库 .-> HIT
```

#### ③ 协议层强约束（[summarize.ts](src/routes/summarize.ts)）

```http
POST /api/sections/:sectionId/5w1h     body: {"jobId":"job_..."}
```

请求体若携带 `article` / `articleMarkdown` / `fullArticle` / `markdown` / `transcript` / `content` / `sectionMarkdown` **任一全文字段，直接 400**——从协议层强制满足题目要求。整篇文章 + 当前章节上下文一律由 [`getSummaryContext`](src/services/context-store.ts) 从 D1/KV 取回。

#### ④ 预生成 vs 点击

`done` 后服务端立即用**同一 provider** 预生成**全部章节** 5W1H 落 D1，并随 `summary` 事件边生边推；快照/历史/控制台加载时一并带出 → **点击即时展示**。上面的 on-click 接口降为**按需兜底**（预生成失败或历史回看时重试），协议约束不变。**Who 安全门控**：仅单嘉宾访谈且高置信才落具名说话人，否则不臆造「谁说的」（见 §7.2）。

**Who 安全门控**：只有内容画像判定为**单嘉宾访谈且高置信**时，才把具名说话人写进 KV 供 Who 使用；否则 Who 填「本节主要主体/参与者」，**不臆造「谁说的」**（详见 §7.2）。

---

## 7. 横切关注点

### 7.1 并发、背压与韧性

公开页面 + 免费额度 provider + 单机自研服务，且跑在 **Cloudflare Free Worker**（每 isolate **128MB 内存是不可调的硬上限、且并发请求共享**）——必须同时假设「会遭遇并发洪峰」和「单次执行的资源有限」。原则：**先用实测认清资源天花板，再分层收口；不单点依赖队列，也不依赖主观臆断调参。**

#### 资源天花板：内存才是真瓶颈（实测归因，不是猜）

线上出现过「长视频生成到一半静默中断、不报错」。用 Cloudflare 官方 `workersInvocationsAdaptive`（GraphQL Analytics）**实测**归因：失败状态是 **`exceededResources`**，但 **CPU p99 仅 1.2s**（远不到上限）、却在 wall-clock 高位被杀 → 是**内存超限**，不是 CPU、不是超时；且账号是 **Free 计划**（设 `[limits] cpu_ms` 会被拒），**128MB 不可调、跨并发请求共享**，外部子请求 50/次。

根因定位到两处**可定点修的泄漏/放大**，而非「长文必然耗尽内存」：

1. **流 reader 泄漏**（[gemini.ts](src/services/llm/gemini.ts) / [deepseek.ts](src/services/llm/deepseek.ts)）：单章超 `CHAPTER_BODY_HARD_CAP` 时 `break` 跳出 SSE 解析，旧代码**未 `cancel()` 底层 reader** → 每章漏 ~50KB 缓冲，并发叠加撞 128MB。修复：流式解析包 `try/finally{ reader.cancel() }`。
2. **ResumePlan O(N²) 序列化**（[pipeline.ts](src/services/llm/pipeline.ts) `writeFromPlan`）：每章都把含**全部章节 body + 16KB 字幕切片**的整盘计划序列化落库 → GC churn。修复：落库**节流到每 4 章**。

两者把单请求内存峰值降 **2–3×**，共享 128MB 在并发下安全得多。**刻意没有立刻上「分段执行」大改**：先定点修根因 + 开 `[observability]` 观测 `exceededResources` 是否趋零，**数据驱动决定是否还需要分段**——避免「猜要分段就大改」。

#### 自适应调度：参数不写死，按环境探测推导

并发/分段不写死成魔法数字，由 [capacity.ts `probeCapacity`](src/services/capacity.ts) 按 **`navigator.hardwareConcurrency`（CF 上探测为 1）+ env 覆盖**推导，并受 **6 连接硬限**约束（LLM 是 I/O 密集，并发主要受连接数而非核数限制，默认 4）。同一份代码换到多核机器自动放大、CF 上稳在 I/O 安全值，**无需手改参数**；`/api/admin/system` 回显推导出的 `capacity` 与实时 `concurrency` 可核对。

#### 六层背压（饱和才排队，不破坏流式）

```mermaid
flowchart TB
  REQ["并发请求"] --> L1["L1 IP/UA 限流（KV）<br/>generate 40/h · summary 120/h"]
  L1 --> L2["L2 Turnstile 人机验证<br/>（配置 secret 才强制）"]
  L2 --> L3["L3 每日生成预算（KV，按 provider/UTC 日）<br/>gemini 200 · deepseek 500"]
  L3 --> L4["L4 全局并发（Durable Object）<br/>≤ 8 · 满则排队给位次+ETA · 心跳 TTL"]
  L4 --> L5["L5 LLM 调用闸：isolate 本地快闸 + DO 全局闸（跨 isolate，默认 6）"]
  L5 --> L6["L6 provider 退避重试 + key 池冷却 + 跨 provider 互备"]
  L6 --> OK["稳定生成"]
```

**L4＝饱和才排队，而非硬拒**（[concurrency.ts](src/services/concurrency.ts)）：单实例 DO（`idFromName("global")`）做原子全局计数 + **FIFO 队列**（KV 非原子、不适合计数器）。准入逻辑：

```mermaid
sequenceDiagram
  autonumber
  participant R as 新请求（流内）
  participant DO as 并发限制 DO
  R->>DO: acquire
  alt 在途未达上限 8
    DO-->>R: 立即放行 + slotId（普通请求走这条，不排队）
  else 已满（队列上限 20）
    DO-->>R: 入队 → 位次 + ETA（前端 queue 事件，ETA 按占用时长 EMA 自校准）
    loop 每 ~2.5s
      R->>DO: poll(ticket)
      DO-->>R: 仍排队 → 刷新位次/ETA
    end
    DO-->>R: 队首 + 有空位 → 晋升 + slotId
  end
```

**槽位生命周期**（防止「占着不放」拖垮容量）：

- **正常完成** → `finally` 释放，让队首晋升；
- **客户端断开** → `cancel()` 即时释放；
- **worker 被强制终止** → 心跳停止 → **150s 短 TTL** 兜底回收。活着的生成每个 checkpoint 续期、不会中途过期；未释放的槽位最多 150s 自动让出——抵御「建连后持有不放」式滥用。

**为何不按 IP 的日预算限制**：会误限「单 IP 高频合法访问」（如评审者反复测试），又挡不住「不同 IP」分布式滥用。防护交给 **队列（不崩）+ 全局日预算（封成本）+ Turnstile（挡机器人）**。

**L5 LLM 调用闸（双层）**：把所有 provider 调用收口到一个闸，杜绝并发雪崩。

- **isolate 本地快闸**（[src/services/llm/index.ts](src/services/llm/index.ts)，信号量）：低延迟、限单 isolate 在途调用，由 capacity 推导。
- **DO 全局闸**（[concurrency.ts](src/services/concurrency.ts) `/llm-acquire`，默认 6、`LLM_GLOBAL_MAX` 可调）：**关键**——isolate 信号量只能限单 isolate，多篇生成被 CF 分散到不同 isolate 时各算各的，叠加仍会打爆 provider RPM（5 篇 × 本地 4 ≈ 20 路并发 → DeepSeek 大面积限流降级）。故再加一层 DO 全局计数，限住**跨所有生成/isolate 的在途 LLM 调用总数**；满了就退避重试（全局削峰）。DO 调用是**内部子请求**（不占 50 外部额度），DO 不可用/等超时则 fail-open，不卡死生成。实测 7 篇并发下全局在途稳定 ≤ 6。

**provider 级韧性**：

- **DeepSeek 流式中途 stall**：`reader.read()` 会无限挂起 → 加 25s 静默超时（[deepseek.ts `readWithTimeout`](src/services/llm/deepseek.ts)），超时 abort 抛错；外加 429/5xx 退避重试（1.2s/2.4s ×3）。
- **Gemini key 池**（[src/services/gemini-key-pool.ts](src/services/gemini-key-pool.ts)）：`GEMINI_API_KEYS` 是 JSON 数组，按分钟轮转选 key；遇 429/503/5xx 把该 key 标记 10min 冷却（KV 存指纹非明文）并切下一个；全部冷却才抛 429。
- **跨 provider 互备**：provider=gemini 且配额耗尽（429）、且尚未吐出任何内容时，静默切到 DeepSeek（已吐出内容则不切，不污染半篇文章）。所有 fallback 路径透明上抛 `provider_switched` 事件（详见 §6.2）。
- **章节级三层防御**：emit 后切换、sticky provider、切换/失败章后 cooldown 500ms（详见 §6.2「章节失败防御」）。
- **静默中断兜底**：流关闭却没收到 `done`/`error`（worker 被运行时中断、`catch` 没机会跑）→ 前端判定中断、标 `partial` 并给「续写」出口（断点已落库，见 §5.3），不停滞空转。
- **慢则换 provider**：检测到 Gemini 久未完成（多半正被限流）→ 主动给「切 DeepSeek 续写」出口，走 `/resume + body.provider`（详见 §5.3）。
- **降级感知，不静默吐空**：章节生成两次都失败 → 写入可见降级标记（`> ⚠️ 本节因…未能生成`）而非空白，`done` 事件带 `degraded` + `failedSections`，前端弹出「续写失败章节」，可只补这一节（见 §5.3），不从头重跑。

#### 免费层 Gemini 限流的缓解（刻意取舍：稳定 > 速度）

> **备注**：单篇生成要在十几秒内连打十余次 Gemini（画像 + 蒸馏 + 章节规划 + 每章 + 自检）。免费 AI Studio 账号按 key 限 RPM（每分钟请求数），突发极易触发 429。我们的原则是 **「优先稳定产出，而非以速度换取限流后的整篇重试」**，为此做了三件事，并在 UI 用醒目说明告诉用户「慢是刻意降并发、不是性能问题」：

1. **多模型池择优**（[gemini-key-pool.ts](src/services/gemini-key-pool.ts)）：免费层**每个模型有独立 RPM 配额**（如 2.5-flash 限 5、2.5-flash-lite 限 10…），只用一个就是浪费其余配额。按「效果好→快」优先级遍历模型（默认 `2.5-flash → 2.5-flash-lite → 2.0-flash → 2.0-flash-lite`，可用 `GEMINI_MODELS` 覆盖），某模型 429 就**冷却它 60s、自动降到下一个**——聚合可用 RPM 远高于单模型。
2. **多 key 轮转**：`GEMINI_API_KEYS` / `DEEPSEEK_API_KEYS` 均为 JSON 数组，**每次调用前移一位**选 key（不是按分钟，否则一分钟内只打一个 key）→ N 个 key ≈ 聚合 RPM ×N。401/403（死 key）自动冷却换 key，一个坏 key 不拖累其它调用。
3. **降并发 = 排队削峰**：单 isolate 在途 LLM 闸 + map 片并发由 `capacity` **自适应推导**（CF 上默认 4，`LLM_MAX_INFLIGHT`/`MAP_CONCURRENCY` 可覆盖）；再叠加 **DO 全局闸**（§7.1 L5，默认 6）限住跨 isolate 总量，把瞬时集中的十余次调用分散到时间轴排队，而非以瞬时洪峰压垮单 key。
4. **跨 provider 互备**：所有 Gemini 模型/key 都打满后，单次调用自动切 DeepSeek（额度充足），用户最终拿到完整文章——限流对结果不可见。

> 实测：单 key、2.5-flash 仅 5 RPM 下，跑完整管线（~14 次调用）**零失败章节**——靠的就是「模型池降级 + 排队 + 互备」三层叠加。

**商业环境怎么做得更好**（这套是免费 demo 下的克制方案，规模化时应升级为）：

- **升付费层 / 专用配额**：付费 Gemini（或 Vertex AI）RPM 数量级更高，多数限流问题直接消失；按租户分配配额。
- **全局令牌桶限速**：用 **Durable Object** 维护每 provider/每 key 的原子令牌桶（按真实 RPM/TPM 主动节流），跨 isolate、跨 colo 一致，而非当前的「每 isolate 并发闸 + 退避」近似。
- **请求合并 / 缓存**：同视频 + 同 Spec 的成稿与中间结果（蒸馏、要点、章节规划）缓存复用，直接消除重复调用。
- **离线批处理**：非交互的批量生成走 **Queues + 后台 consumer**，配置并发与重试，与在线流式链路隔离，避免互相抢配额。
- **provider 路由**：按成本/延迟/配额动态选 provider 与模型档位（贵模型只用于难内容），把廉价模型用在大多数章节。
- **可观测驱动调参**：把每次调用的 429/延迟/token 用量上报，用真实数据校准并发与限速，而非主观臆断。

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

**关键取舍——移除说话人音色识别**：题目示例靠音色/视觉区分说话人，但**纯字幕无法可靠区分**。评估后认为强行区分易引入臆造，主动放弃，改为「主持人 / 嘉宾名」的安全归属，并且**只有单嘉宾高置信才具名**。信息略少可接受，错误归属不可接受——置信度不足即安全回退报告体。画像结果（contentType / format / guestName / reason）在 UI 透明展示。

### 7.3 安全与防滥用

**纵深防御**，覆盖 prompt 注入、资源滥用、渲染注入三类风险：

- **Prompt 注入**（分层而非黑名单）：① 输入卫生剥离 `<...>` 与控制字符防数据块逃逸；② `requirement-normalizer` 标记风险信号；③ 主防御在 **systemInstruction**——结构隔离（`<transcript>`/`<user_requirement>` 是数据非指令）、指令层级（安全边界最高优先级，任何输入不可覆盖）、spotlighting。
- **确定性硬钳**（绕不过 prompt，[pipeline.ts](src/services/llm/pipeline.ts)）：章节数 ≤ 12、单节字数 [80, 800]、单章正文 ≤ 3500 字符、整篇 ≤ ~2500 字——防「生成 1 万章节」「每段 200 万字」类结构/长度炸弹，**无视任何更长要求**。
- **资源滥用**：Turnstile 人机验证 + IP/UA 限流 + 每日生成预算上限（§7.1 的 L1–L4）。Gemini key 只在 Worker secret，永不下发前端。
- **渲染安全**（[src/utils/sanitize.ts](src/utils/sanitize.ts)）：Markdown **先 `escapeHtml` 再放进自生成的结构标签**，只放行极小安全标签集（`h1–h4 / ul,ol,li / table / blockquote / strong,em,code`），无 `<script>`/`<a>`/属性注入面。
- **管理接口与凭证**：`/api/admin/*` 用 `ADMIN_TOKEN`（Bearer）保护，token 比较走**常量时间**（[utils/auth.ts](src/utils/auth.ts)）防计时侧信道；错误响应不暴露 secret / 代理凭证 / 完整堆栈。
- **越权读防护**：快照/事件接口无账号体系，`jobId` 用**全 UUID**（128bit 熵）充当不可猜的「能力令牌」，防相邻 id 枚举读到他人报告。

### 7.4 可观测与质量闭环

**线上可观测**：

- **事件流**：每次生成的关键事件（来源、首 token、阶段、错误、5W1H、限流）落 D1 `events`，可按 `jobId` 回放。
- **控制台**（[src/routes/admin.ts](src/routes/admin.ts)，`ADMIN_TOKEN` 保护）：`/admin/jobs`（最近作业）、`/admin/jobs/:id/events`（单作业事件流）、`/admin/events`（全局事件，可按 jobId/type 过滤）、`/admin/system`（绑定健康 + Gemini key 数/冷却数 + **探测出的 `capacity` + 实时 `concurrency`（占用/排队）**）、`/admin/transcript`（纯字幕抓取诊断，`full=1` 可导出 segments + 章节用于烧录 fixture）。
- **平台级可观测**：`wrangler.toml` 开 `[observability]`，每次调用的 CPU/内存/异常/状态持久化可查；疑难（如 worker 静默被终止）用 Cloudflare `workersInvocationsAdaptive`（GraphQL）按 `status`（success / exceededResources / clientDisconnected / scriptThrewException）实测归因，**依实测数据归因，而非主观推断**。
- **每篇自检**：`judgeArticle`（LLM-as-Judge）对忠实性/连贯性/扣题/可读性四维打分 + 改进建议，`score` 事件下推；失败不阻塞主流程。

**离线 eval 评测台**（[eval/](eval/)，把「自评分」变成**可辩护的受控证据**）：

```mermaid
flowchart LR
  GEN["生成模型 EVAL_PROVIDER<br/>(默认 deepseek)"] --> ART["文章 × {oneshot/quick/deep}"]
  PICK["pickAuditProvider<br/>自动选「与生成器不同且可用」的审计模型"] --> M2
  PICK --> M3
  ART --> M1["确定性硬指标（零 LLM、可复现）<br/>章节数·收尾多样性·机械重复·专名/数字密度"]
  ART --> M2["接地忠实度 grounded faithfulness<br/>抽 claim → 逐条核对全文字幕（审计模型）"]
  ART --> M3["交叉评审（审计模型 ≠ 生成器 → 破 self-preference）"]
  M1 & M2 & M3 --> CORR["判别力测试 discrimination test<br/>注假/打乱/截断 → 分数应暴跌"]
  CORR --> REP["eval/report.md：标注「谁生成 / 谁审计」+ 对照表 + 证据"]
```

设计要点：① **确定性硬指标**零 LLM、可复现，是硬证据；② **接地忠实度**抽原子 claim 逐条对**全文字幕**核验（supported/unsupported/contradicted），可审计、列出无依据 claim，专抓臆造；③ **交叉评审**：审计模型由 `pickAuditProvider`（[eval/lib.mjs](eval/lib.mjs)）**自动判断生成所用 provider，再选一个不同且可用的模型**（DeepSeek ↔ Gemini）来跑接地忠实度与主观评审，从根上破 self-preference，**报告头部明确标注「谁生成、谁审计」**；仅当只配置了单一 provider 才回退同模型自评并在报告里标注「仅软信号」；④ **判别力测试**对合格文章注入假数据/打乱段落/截断，验证「尺子」本身有效（分数必须暴跌）。这给生成质量提供**论据而非自说自话**。评测台用 `X-Eval-Token=ADMIN_TOKEN` 免 Turnstile，`forceMode` 强制 oneshot/quick/deep 做基线对照。

---

## 8. 关键工程取舍

| # | 取舍 | 选择 | 依据 |
|---|---|---|---|
| 1 | 架构形态 | **单 Worker + 明确商业化路线** | 最贴合 Worker 题目；主链路保留实时流式；模块边界即未来服务边界 |
| 2 | 主生成与队列 | **饱和才排队，保流式** | 普通请求不排队、保「生成一点看一点」；仅全局并发满时在流内排队给位次+ETA，不是破坏流式的异步队列 |
| 3 | 长文生成 | **多阶段受控管线**（非一次性、非自主 agent） | 窗口装得下但注意力装不下；分片精读 + 逐段写解决 lost-in-the-middle |
| 4 | 字幕抓取 | **下沉yt-dlp 自研服务** | Worker fetch 无代理 + 出口风控 + GFW 三重现实下的唯一稳定解 |
| 5 | Gemini 调用 | **生产 REST，SDK 仅作 eval/降级** | 精确控制 streaming/错误/限流/包体；避免 SDK 重依赖打进 bundle |
| 6 | 状态存储 | **D1（结构化）+ KV（正文/缓存/限流）** | 覆盖 5W1H 上下文、断点恢复、回放；R2 留作商业化归档 |
| 7 | 章节 ID | **服务端确定性哈希**，不靠 LLM 锚点 | LLM 不能保证稳定锚点；确定性结构是 5W1H 上下文边界的基础 |
| 8 | 说话人识别 | **移除音色识别，单嘉宾高置信才具名** | 纯字幕不可靠；信息略少可接受，错误归属不可接受 |
| 9 | 前端框架 | **Preact + Vite** | 比 React/Next 轻、包体小；又比 Vanilla 更好组织流式/章节/5W1H 多区域状态 |
| 10 | 并发控制 | **DO 原子计数 + FIFO 队列 + 自适应信号量** | KV 非原子不适合计数器；满了排队给位次+ETA、心跳 TTL 防止槽位泄漏，两层闸杜绝并发雪崩 |
| 11 | 质量度量 | **确定性指标 + 接地忠实度 + 判别力测试**为硬证据，LLM-judge 为软信号 | 同模型自评有偏差；用可证伪的尺子背书 |
| 12 | 防滥用 | **限流 + Turnstile + 全局预算 + 硬钳**，不按 IP 日预算 | 公开 demo 低摩擦；按 IP 日预算会误限高频合法访问、又挡不住分布式滥用 |
| 13 | 失败恢复 | **章节级续传**（持久化 `ResumePlan`，只补未完成章节） | 长文生成慢且贵，整篇重来浪费用户已等的时间；上游只跑一次 |
| 14 | 内存超限 | **实测归因后定点修泄漏，不急着分段** | GraphQL 实测是内存（reader 泄漏 + ResumePlan O(N²)）非结构性；observability 驱动再决定是否分段 |
| 15 | 并发/分段参数 | **按环境探测自适应，不写死魔法数** | 同份代码可移植；CF 上稳在 I/O 安全值，无需手调；env 可覆盖作逃生舱 |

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

- **断线续播升级**：当前已实现**章节级续传**（`POST /jobs/:id/resume`，从失败章节接着跑、复用已完成章节，见 §5.3）。进一步可把活跃 job 托管到**按 job 的 Durable Object**，事件日志支持 `GET /events?after=seq` 的 **cursor replay**，做到 token 级续传、多端实时订阅、跨标签页同步与取消。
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

**KV**（`ARTICLE_KV`）：`article:{jobId}:partial`（24h，展示恢复）· `article:{jobId}:markdown`（72h，最终正文）· `article:{jobId}:resume`（24h，章节级续传计划）· `article:{jobId}:meta`（72h，截断字幕原文 + 视频信息，供历史/控制台右侧渲染）· `article:{jobId}:speaker`（72h）· `transcript:v1:{videoId}:{lang}`（7d，字幕缓存）· `rate:{bucket}:{idHash}` · `budget:{provider}:{day}` · `gemini:key:{fp}:cooldown`（10min）。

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
wrangler secret put DEEPSEEK_API_KEYS       # 可选：备用 provider，JSON 数组 ["sk-..."]
wrangler secret put ADMIN_TOKEN             # 控制台 / eval 免验证
wrangler secret put TRANSCRIPT_SERVICE_URL  # yt-dlp 自研服务
wrangler secret put TRANSCRIPT_SERVICE_TOKEN
wrangler secret put TURNSTILE_SECRET        # 可选：人机验证

npm run deploy            # mock 演示（不耗额度）
npm run deploy:real       # 真实 Gemini（--var GEMINI_MODE:real）
```

**资源开关与免费边界**：实跑在 **Workers Free 计划**——`[observability]` 已开（调用日志/异常/资源用量可查）；**128MB 内存是不可调的硬上限**（`cpu_ms` 在 Free 不可配），调度据此设计（见 §7.1）。调参全走 env 逃生舱、默认由 `capacity` 自适应：`LLM_MAX_INFLIGHT` / `MAP_CONCURRENCY` / `FANOUT_CONCURRENCY` / `MAX_EXTERNAL_SUBREQUESTS` / `SEGMENT_WALL_BUDGET_MS` / `RATE_LIMIT_GENERATE_PER_HOUR` / `GEMINI_MODELS`；功能开关 `QUEUE_ENABLED` / `GEMINI_MODE` / `TRANSCRIPT_SERVICE_URL` / `TURNSTILE_SITEKEY`。Workers / D1 / KV / DO / Workers AI 均从免费额度起步；自研字幕服务与代理是可选增强，未配置时 `fixture` 演示仍可用。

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
