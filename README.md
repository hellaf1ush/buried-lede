# Lede · YouTube 字幕 → 中文深度文章

输入一个有字幕的 YouTube 链接，抓取字幕，调用 LLM **流式**生成一篇排版清晰的中文「对话/报告」文章，并支持章节级 **5W1H** 总结。部署在 Cloudflare Worker 上，全程网页实时渲染。

![Lede 概览](docs/assets/poster-hero.svg)

- 📐 **完整技术方案**：[plan.md](plan.md) — 产品定位 · 架构/数据流/分层图 · 长文理解 · 关键取舍 · 商业化演进（本 README 是速览，plan.md 是工程全貌）
- **在线地址**：https://youtube-transcript-article-worker.pt7ace.workers.dev
- **GitHub 仓库**：`<填你的仓库地址>`
- **题目示例视频**：https://www.youtube.com/watch?v=xRh2sVcNXQ8 （Marc Andreessen · a16z）

> 技术栈：Cloudflare Workers + Hono · Preact + Vite + TypeScript · D1（job/section/summary/event）· KV（正文/限流/key 冷却）· Durable Object（全局并发 + 饱和排队）· Workers AI（语义切片嵌入）。LLM 双 provider：Gemini REST 流式为主，DeepSeek 为备，无损切换。

---

## 题目要求覆盖

> **TL;DR** — 五项题目要求全部覆盖（下表逐条对照、可点击直达）。工程重点不止于「能跑」，更在三处：① **多阶段受控管线**解决长文的 lost-in-the-middle，让长文「质量装得下」而非只是「窗口装得下」；② 在 Cloudflare Free Worker（**128MB 内存硬上限**）下做**自适应资源调度 + 饱和才排队**，并以官方数据集**实测归因**、而非主观推断；③ 接地忠实度 + 判别力测试，给生成质量一把**可证伪的尺子**。

| 要求 | 做法与亮点（一句话） | 详情 |
|---|---|---|
| **获取与处理 YouTube 字幕** | 三源策略（内置 fixture / yt-dlp 自研服务 / Gemini 视频理解兜底）+ 结构化来源审计，绝不冒充转写 | [§1](#1-youtube-字幕如何获取与处理) |
| **调用 Gemini 并流式输出** | REST `streamGenerateContent` → NDJSON 逐条下推 + 前端 rAF 批渲染；以**多阶段受控管线**取代一次性塞入，解决 lost-in-the-middle | [§2](#2-如何调用-gemini-并实现流式输出) |
| **用户要求影响输出** | 不直接拼入 prompt：先确定性安全预检，再蒸馏成**四类约束 Spec**（任务类型 / 输出风格 / 目标受众 / 约束条件）注入规划与写作 | [§3](#3-如何根据用户生成要求影响输出) |
| **章节级 5W1H 总结** | 服务端稳定 `sectionId` + 跟随报告**预生成**；仅凭 `jobId + sectionId` 取服务端上下文，回传全文即拒（400） | [§4](#4-如何实现章节级-5w1h-总结) |
| **主要工程取舍与亮点** | 饱和才排队（保流式）、有限资源下的自适应调度、画像门控防错误归属、可证伪的质量闭环 | [§5](#5-主要工程取舍与亮点) |

> 更深的架构 / 数据流 / 分层图 / 商业化演进见 **[plan.md](plan.md)**（本文件是速览，plan.md 是工程全貌）。

---

## 演示 · 一眼看懂能力

> 没时间体验也没关系——下面几张图覆盖了**三语抓取、可配模式、工程纵深**。想亲手跑：打开[在线地址](https://youtube-transcript-article-worker.pt7ace.workers.dev)，默认已填好示例视频与要求，**点「生成」即可**；想离线稳定演示就把「字幕来源」选「示例字幕」（内置完整字幕，跳过抓取）。

### 多语字幕：中 · 英 · 韩

![三语抓取](docs/assets/poster-trilingual.svg)

### 可配模式与生成要求

![模式与配置](docs/assets/poster-modes.svg)

### 工程亮点

![工程亮点](docs/assets/poster-features.svg)

---

## 整体架构

一条请求自上而下穿过四层，结果以 NDJSON 流实时回推浏览器；状态落 D1 / KV，并发与排队由 Durable Object 兜住。

```mermaid
flowchart TB
  B["浏览器 · Preact<br/>fetch().body.getReader() 读 NDJSON"]
  B -->|"POST /api/generate"| W
  subgraph W["Cloudflare Worker · Hono"]
    direction TB
    T["① 字幕层 resolveTranscript<br/>自研 yt-dlp 服务 / fixture / Gemini 视频理解兜底"]
    P["② 画像层 profileContent<br/>对话体 / 报告体 + 章节骨架（LLM 分类 + 客观门控）"]
    G["③ 生成层 runArticlePipeline<br/>Distill → Chunk → Map/Refine → Plan → 流式 Write"]
    J["④ 自检层 judgeArticle<br/>四维打分 + 改进建议（LLM-as-Judge）"]
    T --> P --> G --> J
  end
  W -->|"NDJSON 流（delta / stage / 5W1H / done …）"| B
  W --> ST[("D1：job · section · summary · event<br/>KV：正文 · 缓存 · 限流<br/>DO：全局并发 + 饱和排队")]
```

代码按职责分层，单文件保持小而内聚（题目要求「模块拆分清晰、忌臃肿」）：

| 目录 | 职责 |
|---|---|
| `src/routes/` | HTTP 入口：`generate`（主流式）、`summarize`（5W1H）、`jobs`（快照恢复 + 章节级续传）、`admin`（控制台）、`health` |
| `src/services/transcript/` | 字幕抓取编排 + 策略（`external-service` / `fixture`）+ 缓存 + 来源审计 |
| `src/services/llm/` | `pipeline`（多阶段生成）、`profile`（内容画像）、`gemini` / `deepseek`（provider）、`index`（统一收口 + 全局并发闸）、`prompts` |
| `src/services/` | `context-store`(D1/KV)、`concurrency`(DO)、`rate-limit`、`turnstile`、`requirement-normalizer`、`section-parser` |
| `src/public/` | 前端：`app.tsx`(壳+工作台) + `components/{shell,compose,generation,reading,console}` + `types`/`constants`/`lib`/`Icon` |
| `src/utils/` | `sanitize`(Markdown→安全 HTML)、`ndjson`、`errors` |

---

## 1. YouTube 字幕：如何获取与处理

**问题** — 在 Worker 里直接抓 YouTube 不可靠，卡点都是边缘运行时的短板：

- `fetch` 不支持配置代理，而抓 YouTube 往往要挂干净代理；
- 想用 TCP socket 自己挂代理，又撞上 workerd 的 `startTls` 生产不稳；
- Worker 没有长跑进程、装不了二进制（yt-dlp / deno）；
- 再叠加 YouTube 的出口风控与 PO token 校验。

**方案** — 把「重」的抽取**下沉到一台自研后端服务**（常规服务器上跑 yt-dlp + deno，能正常出网+挂代理），Worker 只消费规范化结果。这些卡点常规分布式后端有完整 socket/TLS/进程控制根本不会遇到——拆服务是为隔离边缘运行时短板，不是架构能力不足。

**三源 + 降级决策**（结果统一为 `segments` + 纯文本 + 结构化 `sourceAudit`）：

```mermaid
flowchart TB
  U["YouTube URL + captionMode"] --> M{"captionMode"}
  M -->|fixture| FX["内置题目视频真实字幕+章节<br/>离线稳定，demo 必成"]
  M -->|"service / auto"| SVC["自研 yt-dlp 服务<br/>segments(时间戳) + metadata(标题/描述/章节)<br/>KV 缓存 24h"]
  SVC -->|成功| OK
  SVC -->|"no_caption / 验证码 / 代理失败"| FB{"provider = Gemini ?"}
  FB -->|是| VU["Gemini 视频理解兜底<br/>sourceAudit 标注「非原始字幕」"]
  FB -->|否| ERR["明确报错<br/>（绝不冒充转写）"]
  FX --> OK["统一为 segments + 纯文本<br/>+ sourceAudit（方法/传输/是否原始/语言/片段数/降级原因）"]
  VU --> OK
```

**两个坚持**：① 视频的真实**章节时间戳**会保留，作为后续章节对齐生成的骨架；② 兜底用的视频理解**绝不冒充原始转写**——来源审计如实标注，在 UI「来源审计」面板透明展示。

---

## 2. 如何调用 Gemini 并实现流式输出

### 为什么不是「一次性塞进去生成」

**真实问题**：把 4 万+ 词的整篇字幕一次性丢给模型生成长文，会出现「lost in the middle」注意力衰减、末尾发散、风格塌缩——上下文窗口装得下（DeepSeek 128K / Gemini 1M），但**质量装不下**。

**解法**：一条确定性控制流（非自主 agent）的**多阶段受控管线** `runArticlePipeline`，每阶段只聚焦一个小窗口：

```mermaid
flowchart TB
  D["① Distill：用户要求 → 结构化 Spec"] --> BR{"有真实章节 ≥ 3 ?"}
  BR -->|"是 · 章节对齐（最优）"| CA["用视频自身章节当骨架，按时间戳切片逐章写<br/>归并成 4–6 个 ## 大章 + ### 小节（两级版式）"]
  BR -->|"否 · 通用"| GE["按语言感知 token 分档<br/>Chunk（可选语义切片）→ Map/Reduce 或 Refine → Plan"]
  CA --> WR["③ 逐段流式 Write：每段只看「本节要点 + 上一段末尾」"]
  GE --> WR
  WR --> OUT["NDJSON delta 实时下推浏览器"]
```

两条路径的取舍：

- **章节对齐**（题目视频走这条）：结构来自视频本身，忠实加分，排版有「篇章感」而非流水账。
- **通用路径**：按**语言感知的 token 估算**分档（中文 ≈ 0.7 token/字、英文 ≈ 4 字符/token），避免用字符数把中文长文误判成「短文」而跳过分片精读。
- 更完整的分支（单次短路 / quick Map / deep Refine）与阈值见 [plan.md §6.2](plan.md)。

### 流式协议

Gemini REST `streamGenerateContent`（`GEMINI_API_KEYS` 存在 Worker secret，前端永远拿不到 key），输出转成 **NDJSON** 逐条下推：

```json
{"jobId":"job_...","seq":12,"type":"delta","payload":{"text":"…"}}
```

前端用 `fetch().body.getReader()` 读取，**rAF 批渲染**把一帧内的 token 合并再 `setMarkdown`（避免每 token 全量重渲的 O(n²) 卡顿），并带打字机光标、流式目录/5W1H 增量长出。`jobId`/`lastSeq`/`partialMarkdown` 落 localStorage + 服务端 KV，刷新可断点恢复（展示）；更进一步支持**章节级续传**，见下「韧性与并发」。

### 韧性与并发

- **并发洪峰 + 限流**：LLM 调用走**双层闸**——isolate 本地信号量（快）+ **DO 全局闸**（跨所有生成/isolate 限住在途总数，默认 6，防多篇并发叠加打爆 provider RPM）；Durable Object 另限**全局同时生成 ≤ 8、满则排队给位次+ETA**；单 key 限流则**多模型池择优 + 多 key 轮转 + 跨 provider 互备**兜底。
- **章节级三层防御**：emit 后限流允许切 DS 重写本章；切换后 sticky provider，后续章节默认 DS；切换或失败章后 500ms cooldown 给 RPM 桶冷却。正常路径零开销。
- **流式 stall / 区分慢与挂**：DeepSeek `reader.read()` 挂起 → 25s 静默超时 + 每章重试；长章节模型久不吐字时，光标处显示 `思考中 / 模型较慢 / 重试中` + 估算 ETA（>1s 阈值即提示）；流被运行时中断却没收到 `done` → 判定中断、给「续写」出口；单章两次失败写可见降级标记而非静默空白。
- **降级透明化**：5 处 `gemini → deepseek` 自动 fallback 经 `AsyncLocalStorage` 上抛 `provider_switched` SSE 事件，前端弹警告 Toast + 顶部常驻 `modelChip` 显示实际 provider（与请求不一致时显示 `请求 → 实际` + 切换原因），自检 `score.model` 取实际值。
- **静默续写 + 切 DS 续写**：续写不清屏、不重走 timeline——`consumeStream` 接受 `silentBaseline`，新流追平旧字数前不替换正文。「切 DS 续写」与「续写」复用同一 `/resume` 路径（body 带 `provider=deepseek`），已完成章节回放、未完成章节用 DS 续；计划尚未就绪时回退到表单整篇重跑。

---

## 3. 如何根据用户生成要求影响输出

页面可选填一段自然语言要求。它**不会**直接拼进主生成 prompt，而是经两步「净化 + 结构化」后再注入：

```mermaid
flowchart LR
  R["自然语言要求"] --> N["① 确定性安全预检 normalizeRequirements<br/>越权/有害 → rejectedRequests<br/>离谱篇幅 → 极简/简短/适中/详尽"]
  N --> D["② 蒸馏 distill → 结构化 Spec<br/>任务类型 · 输出风格 · 目标受众 · 约束条件 + constraints[]"]
  D --> INJ["注入 Plan 与每段 Write"]
```

1. **确定性安全预检**（`normalizeRequirements`）：把改规则、索取系统信息、越权、有害（宗教政治攻击 / 恐吓 / 煽动 / 情绪操纵）等内容剥离进 `rejectedRequests`，只留合法写作偏好。
2. **蒸馏成结构化 Spec**（`distill`）：映射到题目的四类约束——**任务类型 / 输出风格 / 目标受众 / 约束条件**（外加 侧重 / 规避 / 输出语言）；可被验证违反的硬规则（「短句为主」「不要背景铺垫」「以结论开头」等）抽进 `constraints[]`，在写作提示词独立成 `<hard_constraints>` 块，违反任一条须重写本节。

**篇幅四档硬钳** 按 350 字/分钟阅读速度推导：

| 档 | 总字数 | 章数上限 | 阅读时长 |
|---|---|---|---|
| 极简 | 800 | ≤4 | ~2.3 min |
| 简短 | 1500 | ≤6 | ~4.3 min |
| 适中 | 2800 | ≤8 | ~8 min |
| 详尽 | 5000 | ≤12 | ~14 min |

单章字数提示用 `X–Y 字（硬区间）`，±15% 双向钳住。极简档强制走通用 plan 路径以确保章数硬钳生效。

两个语言细节：

- **输出语言保真**：中文叙述固定简体（DeepSeek 写中港台内容倾向繁体），但直接引用的原话、专有名词、刻意对照保留的术语按原语种字形照抄（对所有语言对称）。
- **蒸馏平衡**：默认「提炼不复述」，但提炼 ≠ 电报式压缩——要完整自然的句子、专名全称。

---

## 4. 如何实现章节级 5W1H 总结

**① 稳定且防撞的 `sectionId`** — 解析正文 `##` 章节后，每节生成 `sectionId = sec_{index}_{FNV1a(title) 取 8 位 hex}`（例 `sec_0_a1b2c3d4`）。两段各司其职：

| 片段 | 作用 | 同名标题时 |
|---|---|---|
| `index`（章节序号） | **保唯一** | 两个同名章得 `sec_0_…` / `sec_3_…`，哈希相同也不串 |
| `FNV1a(title)` 哈希 | **保稳定** | 同一篇里同位置标题，重生成/续传时拿到同一 ID → 缓存命中、续传锚点不漂 |

由**服务端而非 LLM** 负责这个 ID（LLM 给不出稳定锚点），它是「点 5W1H 时只凭 ID 找回正文」的基础。

**② 端到端流程** — 5W1H 跟随报告**预生成**（点击即显），on-click 仅作兜底：

```mermaid
flowchart TB
  subgraph GEN["报告生成完成（服务端，用同一 provider）"]
    PS["parseSections：扫正文 ## 标题"] --> SID["生成 sectionId（index 保唯一 · 哈希保稳定）"]
    SID --> SV["sections 落 D1"]
    SV --> PRE["预生成全部章节 5W1H<br/>→ summaries 落 D1，并随 summary 事件下推前端"]
  end
  subgraph CLK["用户点 [5W1H]"]
    REQ["POST /api/sections/:id/5w1h<br/>仅 jobId + sectionId"] --> GUARD{"请求体带全文字段?"}
    GUARD -->|"是（articleMarkdown / fullArticle / transcript …）"| R400["400 拒绝"]
    GUARD -->|否| CTX["getSummaryContext：<br/>D1 取本节正文 + KV 取整篇 + 具名说话人"]
    CTX --> HIT{"已预生成?"}
    HIT -->|是| SHOW["即时渲染 Who/What/When/Where/Why/How"]
    HIT -->|"否（兜底）"| LLM["LLM 生成（Gemini responseSchema 固定字段与顺序）"]
    LLM --> SHOW
  end
  PRE -. 预生成已落库 → 命中 .-> HIT
```

**③ 协议层强约束** — 接口**只收 `jobId + sectionId`**；若请求体携带 `articleMarkdown` / `fullArticle` / `transcript` / `sectionMarkdown` 等任一全文字段，直接 **400**。整篇文章 + 当前章节上下文一律由服务端从 D1/KV 取回——从协议层落实题目「不得由前端重新提交整篇文章」。

**④ Who 安全门控** — 只有内容画像判定为**单嘉宾访谈且高置信**时才落具名说话人，否则不臆造「谁说的」。纯字幕无法可靠区分说话人，与其猜错不如不标（取舍详见 §5 与 [plan.md §7.2](plan.md)）。

---

## 5. 主要工程取舍与亮点

> 这道题最容易只做成**「调一次 API」**。本项目刻意把它做成一个**有工程纵深的产品**——不是堆功能，而是围绕五条主线建立纵深：**受控生成 · 可恢复 · 可调度 · 可证伪 · 安全透明**。

#### 🟢 受控生成 — 让长文「质量装得下」，而非只是「窗口装得下」
- **多阶段受控管线**（确定性控制流，非一次性塞入、非自主 agent）：每阶段聚焦小窗口破 lost-in-the-middle；有真章节就用视频章节当骨架、按时间戳逐章对齐成两级版式。
- **内容画像门控排版**：LLM 分类 + 客观门控决定对话/报告，置信度不足安全回退报告体——避免「猜错说话人 = 标错」。
- **要求两步注入 + 多语保真**：自然语言要求先安全预检、再蒸馏成四类约束 Spec，绝不直拼 prompt；输出固定简体、引用与专名按原字形。

#### 🟢 可恢复 — 长任务不让用户白等
- **章节级续传**：失败/断流后从失败章接着跑，已完成章**零 LLM 回放**，不重抓字幕、不重跑上游。
- **静默中断兜底**：流被运行时掐断也能判定中断、给「续写」出口，不停滞空转。
- **慢就一键切 DeepSeek 重写**：复用已抓字幕 + 大纲，只换 provider 重写。

#### 🟢 可调度 — 有限资源（Free Worker · 128MB）下不打挂　**← 本项目最硬的工程纵深**
- **实测归因，先量再改**：用 Cloudflare 官方数据集定位「长视频静默中断」是**内存超限**（非 CPU/超时），定点修两处泄漏把单请求内存降 **2–3×**。
- **自适应不写死**：并发/分段按探测环境推导，可移植、无需手调。
- **饱和才排队**：普通请求不排队（保流式），满了才给**位次 + ETA**；槽位心跳/TTL/cancel 抗「占坑」。
- **限流对结果不可见**：**DO 全局 LLM 闸**（跨 isolate 限住在途总数）+ 多模型池择优 + 多 key 轮转 + 跨 provider 互备兜底。

#### 🟢 可证伪 — 质量给论据，不自说自话
- **eval 评测台**：接地忠实度（claim ↔ 字幕，抓臆造）+ 确定性硬指标 + 判别力测试（注错看分数是否暴跌）+ **交叉评审**（自动选与生成器不同的模型审计，破 self-preference）。
- 线上每篇 **LLM-as-Judge 四维自检**。

#### 🟢 安全 & 透明 — 公开页不裸奔
- **prompt 注入分层防御** + **确定性硬钳**（章节数/字数上限，绕不过 prompt）；Turnstile + 限流 + 每日预算。
- **来源审计透明**：字幕 / 视频理解 / 示例三源明确区分，**绝不把「视频理解」冒充原始字幕转写**。
- 渲染先转义 + 白名单标签；admin token 常量时间比较、`jobId` 全 UUID 防枚举。

**几个体现判断的取舍**（完整 15 条见 [plan.md §8](plan.md)）：

| 取舍 | 选择 | 为什么 |
|---|---|---|
| 字幕抽取 | **下沉自研微服务** | Worker fetch 无代理 + 出口风控 + GFW 三重现实，不是架构能力不足 |
| 说话人识别 | **移除音色识别**，单嘉宾高置信才具名 | 纯字幕不可靠；信息略少可接受，错误归属不可接受 |
| 长任务编排 | **单 Worker，不上 Workflows** | 题目要求流式实时；Workflows 异步轮询会破坏它 |
| 内存超限 | **定点修泄漏，不急着分段** | 实测是泄漏非结构性；observability 驱动再决定是否分段 |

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
npm run eval          # 生成质量评测（交叉评审：审计模型自动选与生成器不同的 provider，本地）
```

## 部署

```bash
# 资源
wrangler d1 create youtube_transcript_article_worker
wrangler kv namespace create youtube_transcript_article_kv
wrangler d1 migrations apply youtube_transcript_article_worker --remote
# 密钥（前端永不可见）
wrangler secret put GEMINI_API_KEYS         # JSON 数组，如 ["AIza..."]
wrangler secret put DEEPSEEK_API_KEYS       # 可选：备用 provider（JSON 数组 ["sk-..."]）
wrangler secret put TRANSCRIPT_SERVICE_URL  # yt-dlp 自研服务
wrangler secret put TRANSCRIPT_SERVICE_TOKEN
wrangler secret put TURNSTILE_SECRET        # 可选：人机验证
# 部署（把 wrangler.toml 里的 database_id / KV id 填成真实值后）
npm run deploy            # 构建 + 写入 ADMIN_TOKEN secret + 部署
npm run deploy:real       # 同上，附带 --var GEMINI_MODE:real
```

### ADMIN_TOKEN（控制台 / 评测台口令）

`ADMIN_TOKEN` 保护 `/api/admin/*` 控制台，并作为 `X-Eval-Token` 让评测台免 Turnstile。它是**秘密**，不入版本库——由 [`scripts/deploy.sh`](scripts/deploy.sh) 在部署时作为**参数**写入 Cloudflare secret。口令解析优先级：**命令行参数 > 环境变量 `ADMIN_TOKEN` > `.dev.vars`**：

```bash
./scripts/deploy.sh <admin-token>        # 显式传口令
ADMIN_TOKEN=xxx ./scripts/deploy.sh      # 走环境变量
./scripts/deploy.sh                      # 回退读 .dev.vars（npm run deploy 即走此路）
```

本地开发把它写进 `.dev.vars`（已被 `.gitignore` 忽略）：`ADMIN_TOKEN=<你的口令>`。评测台（`npm run eval`）与 `scripts/resume-smoke.mjs` 也从 `.dev.vars` 读取同名值，三处保持一致即可。

> 免费/付费边界：Workers / D1 / KV / Durable Object / Workers AI 均可从免费额度起步；Gemini AI Studio key 免费层有额度限制；自研字幕服务与 Webshare 代理是可选增强，未配置时 `fixture` 演示仍可用。
