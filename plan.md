# YouTube Transcript Article Worker Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 构建一个部署在 Cloudflare Worker 上的 Node.js / TypeScript 网页应用：用户输入带字幕的 YouTube 链接，可选输入自然语言生成要求，系统抓取字幕并调用 Gemini AI Studio API 流式生成中文视频对话文章，前端实时渲染 HTML，并支持章节级 5W1H 总结。

**Architecture:** 题目只强制要求“部署到 Cloudflare Worker”，并未要求必须单 Worker、必须 D1/KV、必须不用队列。推荐方案采用“单 Worker 起步、显式预留商业化扩展点”的架构：MVP 用 Cloudflare Worker 同时提供静态页面、API、Gemini 流式代理、字幕抓取、服务端上下文保存和 5W1H 接口，以最少依赖交付稳定公开 URL；主文章生成走直接 HTTP streaming，保证题目要求的实时体验；生成上下文落 D1/KV，确保 5W1H 请求只提交 `jobId + sectionId`。商业化阶段再把长耗时增强任务、批处理、评估、回放和通知拆到 Queues / Workflows / Durable Objects 或独立 Worker，而不是在作业第一版牺牲主链路流畅度。

**Tech Stack:** TypeScript, Cloudflare Workers, Hono, Vite, Preact, D1, KV, Cloudflare Queues for旁路任务, Gemini REST `streamGenerateContent`, optional `@google/genai/web` SDK adapter for eval/parity checks, YouTube caption timedtext/Innertube, optional Cloudflare TCP sockets for Webshare proxy, CSS-driven parallax/magazine UI.

---

## 0. 题目约束解读

### 必须使用

- **Node.js / TypeScript**：仓库代码、Worker、前端脚本全部使用 TypeScript。
- **Cloudflare Worker**：最终部署到 Worker，并提供公开访问 URL。
- **Gemini AI Studio 免费 API**：通过用户或部署者配置的 `GEMINI_API_KEY` 调用 Gemini。
- **YouTube 字幕输入**：用户输入有字幕的 YouTube 视频链接。
- **中文视频对话内容文章**：主结果是中文文章，不是简单摘要。
- **主文章流式输出**：必须边生成边展示，不能等完整结果返回。
- **HTML 渲染**：文章需在网页中清晰排版为 HTML。
- **硬编码字幕兜底**：必须提供一份示例视频字幕 fixture，避免 YouTube 字幕获取不稳定导致演示失败。
- **5W1H 服务端上下文**：章节总结不得由前端重新提交整篇文章，必须基于服务端保存的上下文。

### 可以使用但不是硬性要求

- Webshare 代理：当 YouTube 验证码或区域限制导致抓字幕失败时使用。
- Cloudflare TCP sockets：因为 Worker `fetch` 不能直接配置代理，需要代理时用 TCP socket 手写代理请求链路。
- Cloudflare D1/KV/Durable Objects/Queues：只要不与 Worker 环境冲突即可使用。
- AI 生成代码：允许，但最终代码要模块清晰、简洁、能体现工程判断。

### 不推荐使用

- Next.js 服务端、FastAPI、Node 原生服务、Redis：都不符合“部署到 Cloudflare Worker”的主约束。
- Puppeteer/Playwright 抓 YouTube：Worker 环境不可行，且体积和稳定性不适合。
- 把 Gemini API key 暴露到前端：商业级实现必须经 Worker 代理。

### 题目要求 vs 主动工程选择

题目要求的是可公开访问的 Cloudflare Worker 应用，不是完整 SaaS 后台。因此计划里的架构选择分三层表达，避免评审误解为“只能做小 demo”：

1. **必须交付层**：Worker 部署、YouTube 字幕、Gemini 流式生成、HTML 渲染、5W1H 服务端上下文。这些不做就是不合题。
2. **高质量作业层**：D1/KV 上下文保存、NDJSON streaming、限流、缓存、fixture、结构化 5W1H、可观测事件、体验动效节制。这些体现职业素养，但不会显著增加复杂度。
3. **商业化扩展层**：Queues/Workflows、Durable Objects、独立采集 Worker、评估集、回放后台、租户配额、计费、A/B prompt。这些应在设计中讲清楚演进路径，但第一版不全部落地，避免过度选型。

关键判断：主文章生成是用户正在看的交互流，直接排入后台队列会破坏“生成一点输出一点”的题目体验；但字幕预抓取、失败重试、批量回放、离线评估、导出归档、通知等都适合队列。也就是说，不是不做任务调度，而是把任务调度放在正确的位置。

## 1. 产品定位

这是一个高质量性能作业，不只是“API 调用 demo”。产品应像一个轻量的 AI 编辑台：

- 输入 YouTube URL 和可选写作要求。
- 展示字幕来源、语言、时长、抓取状态。
- 主文章实时生成，用户能看到文字持续出现。
- 文章按章节组织，每章标题旁有 `[5W1H]` 按钮。
- 点击 5W1H 后显示固定格式卡片：Who / What / When / Where / Why / How。
- 视觉上接近“未来感动态视差杂志风格”，但不能牺牲性能和可读性。

核心体验标准：

- 默认填入示例视频 `https://www.youtube.com/watch?v=xRh2sVcNXQ8`，方便评审一键体验。
- 即使 YouTube 抽取失败，也能使用硬编码字幕生成完整文章。
- 生成过程有明确的流式反馈、阶段提示和失败兜底。
- 5W1H 总结能说明它使用的是服务端上下文，而不是前端重新提交全文。

## 2. 推荐架构

```mermaid
flowchart LR
  B["Browser UI"] --> W["Cloudflare Worker / Hono"]
  W --> YT["YouTube Caption Fetcher"]
  YT --> FIX["Hardcoded Transcript Fallback"]
  W --> G["Gemini streamGenerateContent"]
  W --> D1["D1: jobs, sections, summaries"]
  W --> KV["KV: transcript/article cache"]
  B <-->|"ReadableStream / NDJSON events"| W
  B -->|"jobId + sectionId"| W
  W -->|"server-side context"| D1
  W --> G
```

### 2.1 MVP 架构是否显得能力不足？

不会，前提是文档里明确写出边界和演进逻辑。单 Worker 不是“不会做架构”，而是对题目约束、实时流式体验、部署成本和评审可验证性的主动取舍：

- 题目要求 Cloudflare Worker 和公开 URL。单 Worker 最直接满足。
- 主链路是在线交互生成，用户要实时看到内容；把主生成放入异步队列后，前端只能轮询状态或接 WebSocket/SSE 订阅，复杂度上升且首版收益不大。
- Worker 天然具备边缘并发能力，每个请求独立运行；真正需要控制的是 Gemini 免费层限流、YouTube 抓取失败、存储写入和滥用成本。
- 用 D1/KV 保存上下文，已经形成“可恢复、可总结、可回放、可分析”的商业化数据底座。
- 通过清晰的接口边界，后续可以把 `TranscriptFetcher`、`GeminiGateway`、`EvaluationRunner` 拆成独立 Worker 或 Queues consumer。

### 2.2 商业化扩展架构

当产品从作业演示升级到真实业务，推荐演进为“实时主链路 + 异步能力层”：

```mermaid
flowchart LR
  UI["Browser"] --> EDGE["Public Worker API"]
  EDGE --> STREAM["Streaming Generate Handler"]
  STREAM --> GEM["Gemini Gateway"]
  EDGE --> D1["D1: jobs/runs/sections/summaries"]
  EDGE --> KV["KV/R2: transcripts/articles/replay"]
  EDGE --> Q["Cloudflare Queues"]
  Q --> FETCH["Caption Fetch Worker"]
  Q --> EVAL["Evaluation Worker"]
  Q --> EXPORT["Export/Archive Worker"]
  EDGE --> DO["Durable Object per active job (optional)"]
  DO --> UI
```

拆分原则：

- **保留同步流式**：用户点击生成后的主文章流式输出仍由 Public Worker 直接代理 Gemini。
- **异步化旁路任务**：字幕预热、代理重试、批量评估、导出、审计归档、通知走 Queues。
- **强一致会话才用 Durable Object**：多人观看同一个 job、断线续播、跨标签页同步时，用 `JobSessionDurableObject` 保存活跃连接和增量缓存。
- **大对象归档用 R2**：如果要长期保存完整字幕、HTML、模型原始响应、回放包，KV 不再合适，迁移到 R2。
- **多服务不是第一天目标**：第一版用模块边界模拟服务边界，等负载或业务价值出现再拆，符合 YAGNI。

### 2.3 并发与任务调度策略

并发不是只靠队列解决。该项目的并发分三类：

- **在线生成并发**：多个用户同时生成，Worker 可横向处理；每个请求独立 streaming。需要限制每 IP、每 API key、每全局窗口的并发 Gemini 调用。
- **模型配额并发**：使用 `RateLimitService` 或 Durable Object 维护 token bucket，例如全局同时最多 3 到 5 个 Gemini stream，超出返回“排队/稍后重试”或切换到 fixture demo。
- **离线任务并发**：评估、回放、批处理、导出进入 Queues，consumer 配置并发和重试，避免冲击在线体验。

MVP 可以用 D1/KV 做轻量限流；商业化阶段改用 Durable Object 做原子配额，因为 D1/KV 在高并发下不适合做严格计数器。

### 数据流

1. 前端提交 `youtubeUrl` 和可选 `generationRequest`。
2. Worker 解析 video id，尝试抓取 YouTube 字幕。
3. 若失败，使用内置 fixture 字幕继续演示。
4. Worker 创建 `jobId`，把字幕、用户要求、视频元信息写入 D1/KV。
5. Worker 构造 Gemini prompt，调用流式接口。
6. Worker 将 Gemini chunk 转发给浏览器，同时在服务端聚合完整 Markdown。
7. 生成完成后 Worker 解析章节，保存章节上下文。
8. 用户点击章节 `[5W1H]`，前端只发送 `jobId + sectionId`。
9. Worker 从 D1/KV 读取整篇上下文和章节上下文，调用 Gemini JSON 输出。
10. 前端用固定格式渲染 5W1H。

## 3. 技术选型与取舍

## 3.0 技术选型决策记录

本节记录与用户逐项确认后的关键技术选型。每个决策保留备选方案、优缺点、面试/评估影响和最终选择，便于后续回溯为什么这样设计，而不是事后看起来像拍脑袋。

### Decision 001: 架构边界

问题：主架构要在文档中固化成哪一种定位？

备选方案：

- **A. 单 Worker + 明确商业化扩展路线**
  - 优点：最贴合题目 Cloudflare Worker 要求；主生成链路保留实时 streaming；实现复杂度可控；同时通过 Queues / Durable Objects / Workflows / 多 Worker 的演进设计体现架构能力。
  - 缺点：如果文档解释不充分，可能被误读为“只是 demo”。
  - 面试/评估影响：最稳。能体现理解题目、重视体验、懂边缘架构，也知道何时不该过度设计。
- **B. 直接多 Worker / Queues / DO 商业化架构**
  - 优点：架构感强；调度、并发、观测、回放天然更完整。
  - 缺点：首版实现成本高，容易偏离题目主线；主文章流式输出会被异步架构复杂化；部署和调试成本上升。
  - 面试/评估影响：高级但有风险。评审可能觉得想得远，也可能觉得为了作业过度工程化。
- **C. 单 Worker 极简版**
  - 优点：实现最快；最少依赖；公开 URL 和流式生成容易跑通。
  - 缺点：商业化、并发控制、回放、观测、评估都显弱。
  - 面试/评估影响：适合作业及格，不适合冲高分或展示工程判断。

最终选择：**A. 单 Worker + 明确商业化扩展路线**。

选择依据：用户明确选择 A。文档中应强调“单 Worker 是题目约束和流式体验下的最优 MVP，不是架构能力不足”；商业化升级路线要保留 Queues / Workflows / Durable Objects / 多 Worker / R2 / 观测与评估。

### Decision 002: 服务端状态存储

问题：服务端上下文、章节、5W1H、回放和评估数据如何保存？

备选方案：

- **A. D1 + KV**
  - 优点：D1 存结构化数据，比如 job、section、summary、events；KV 存大文本和缓存，比如 transcript、article、context、replay。符合 Worker 生态，复杂度适中，能支撑 5W1H 服务端上下文、回放和基础观测。
  - 缺点：KV 最终一致，不适合强一致计数；D1 不适合超大文本和高频写入日志。
  - 面试/评估影响：稳健、有边缘平台理解。能解释“结构化归 D1，大文本缓存归 KV”，评审会觉得有工程判断。
- **B. 只用 KV**
  - 优点：实现最简单；绑定少；缓存字幕和文章很方便。
  - 缺点：结构化查询弱，sections、summaries、events、eval runs 都会变得别扭；5W1H 和回放能做但不优雅。
  - 面试/评估影响：容易被认为只是 demo，不像商业级产品。
- **C. D1 + R2，不用 KV**
  - 优点：D1 管结构化，R2 管大对象，长期归档和回放更商业化。
  - 缺点：首版读写路径更重；R2 对小文本高频缓存不如 KV 轻；作业实现成本更高。
  - 面试/评估影响：商业化味道更强，但可能被问“为什么首版就上 R2”。
- **D. D1 + KV + R2**
  - 优点：分层最完整：D1 结构化，KV 热缓存，R2 长期归档。
  - 缺点：资源多、解释成本高，MVP 可能显得过度选型。
  - 面试/评估影响：高级但要能证明使用场景，否则像堆服务。

最终选择：**A. D1 + KV**。

选择依据：用户明确选择 A。MVP 需要保存结构化 job/section/summary/events，也要保存较大的 transcript/article/context；D1 + KV 刚好覆盖这两个数据形态。R2 作为商业化长期归档和大对象回放的演进方案保留，不进入首版必选。

### Decision 003: 主文章流式协议与异常恢复

问题：主文章生成必须流式输出。应该选择 `fetch + ReadableStream + NDJSON`、SSE/EventSource、WebSocket，还是商业级断线续播架构？

用户追问：

- `fetch + ReadableStream + NDJSON` 遇到断网、断连接、误操作刷新页面时能否恢复？
- 如果最后只是一个原始 POST 流，再靠一些 partial 保存补丁兜底，会不会显得全栈和架构能力不足？
- 这个面试题是否不仅看“能 work”，还看产品完整度、边缘架构、LLM 工程和商业化思维？

备选方案：

- **A. fetch + ReadableStream + NDJSON**
  - 优点：一次 `POST /api/generate` 同时提交 YouTube URL、自然语言要求并接收流；非常适合 Cloudflare Worker `TransformStream`；实现直接，首 token 体验好。
  - 缺点：协议本身不提供自动重连和 Last-Event-ID；断网/刷新恢复要靠 `jobId + checkpoint + event log` 自己设计。
  - 面试/评估影响：如果只写成“一个 POST 流”，容易显得原始；如果会话化设计清楚，则能体现工程判断。
- **B. SSE / EventSource**
  - 优点：业界常见，事件语义清晰，原生 EventSource 支持自动重连和 `Last-Event-ID`。
  - 缺点：原生 EventSource 通常是 GET，不适合直接提交复杂 body；若坚持原生 EventSource，需要 `POST /jobs` 创建任务，再 `GET /jobs/:id/events` 订阅，链路变复杂。也不能自动保证 Gemini 生成不中断，仍需要服务端事件日志和 checkpoint。
  - 面试/评估影响：标准感强，但可能被问为什么为了一个生成请求拆成两段。
- **C. WebSocket**
  - 优点：双向实时能力强，适合多人协作、取消、续播、状态同步。
  - 缺点：本题只是服务端到客户端的生成流，WebSocket 偏重；Worker WebSocket、连接生命周期和状态管理实现成本高。
  - 面试/评估影响：架构感强但容易被认为过度选型。
- **D. 完整商业级恢复架构**
  - 优点：Durable Object 管活跃 job，事件日志支持 cursor replay，断线后可续播，多端订阅、回放、取消都完整。
  - 缺点：对作业 demo 过重，容易把时间耗在基础设施；如果实现不稳，比轻量方案更减分。
  - 面试/评估影响：设计层面加分；首版全量实现可能被质疑复杂度必要性。

最终选择：**会话化流式生成协议：`fetch + ReadableStream + NDJSON` 主传输 + `jobId/seq/event/checkpoint/cursor` 设计；MVP 做 partial 恢复，商业化升级到 Durable Object / EventSource cursor replay。**

协议约定：

- `POST /api/generate` 返回 NDJSON 流。
- 每条事件包含 `jobId`, `seq`, `type`, `payload`。
- 事件类型包括 `job`, `status`, `delta`, `checkpoint`, `sections`, `error`, `done`。
- 服务端用 D1 记录 job 和事件 metadata，用 KV 保存 partial article checkpoint。
- 前端用 localStorage 保存最近 `jobId`、最后 `seq`、本地 partial markdown。
- 刷新后调用 `GET /api/jobs/:jobId/snapshot` 恢复已生成内容和状态。
- MVP 中，断线后不强保证原 Gemini stream 继续跑完；已落盘 partial 可恢复、可复制、可重试。
- 商业化阶段，活跃 job 迁移到 Durable Object，提供 `GET /api/jobs/:jobId/events?after=seq` 续播；离线长任务进入 Queues/Workflows。

选择依据：

- 用户认可该折中方案。
- 题目意图不是单纯考“能调通 API”，也不是鼓励第一版堆满基础设施，而是看是否能在流式体验、Worker 生态、LLM 工程、产品完整度、异常恢复和商业化路线之间做清晰取舍。
- 首版闭环应足够漂亮：字幕、流式、文章排版、5W1H、fixture、状态反馈都可稳定演示。
- 文档和代码结构要证明未来能自然升级：事件序号、checkpoint、snapshot、cursor、Durable Object、Queues 都有明确位置。

面试表达：

> 我们没有把流式协议只当传输格式，而是设计成生成会话协议。首版用 `fetch + ReadableStream + NDJSON` 保持低延迟和实现可靠性；每个 chunk 带 `seq`，服务端保存 checkpoint，刷新后可恢复 partial。商业化需要严格断线续播时，把活跃 job 托管到 Durable Object，并提供 `events?after=seq` cursor replay。这样不是原始补丁，也不是过度工程。

### Decision 004: YouTube 字幕获取策略

问题：题目要求用户输入有字幕的 YouTube 链接，并特别提到验证码时可用 Webshare 代理和 Cloudflare TCP sockets。字幕链路应该只做直连抓取、只用 fixture，还是同时支持直连和代理？

用户判断：

- 只靠 fixture 兜底不够 solid，容易像是在逃避真实字幕获取。
- 应该分成两个真实链路：A 直连抓取和 C 代理抓取都支持。
- 前端交互上允许用户选择字幕获取模式；如果直连失败，应建议用户切换到代理链路。
- fixture 只作为演示保底，不应该成为主要能力。

备选方案：

- **A. YouTube 页面/Innertube/timedtext 抓取 + fixture 兜底**
  - 优点：不依赖额外代理；Worker 可实现；默认路径简单、延迟低；配合 fixture 能保证 demo 稳定。
  - 缺点：YouTube 页面结构可能变化；验证码、区域限制、风控时可能失败；只做 A 会显得对题目提到的 TCP socket 代理思考不够。
  - 面试/评估影响：稳健但不够亮。如果没有代理链路，评审可能认为只做了基础实现。
- **B. 第三方 npm 字幕库**
  - 优点：开发快，少写解析逻辑。
  - 缺点：很多库依赖 Node API，未必 Worker 兼容；维护质量不稳定；对验证码和代理问题未必可控。
  - 面试/评估影响：中等。能跑但工程审美不强，除非证明库 Worker-compatible 且有兜底。
- **C. Webshare 代理 + Cloudflare TCP sockets**
  - 优点：直接回应题目中“遇到 YouTube 验证码怎么解决”的提示；展示 Cloudflare Worker TCP socket 能力；能覆盖直连失败的真实场景。
  - 缺点：实现复杂；代理凭证配置成本更高；免费代理额度有限；TCP CONNECT + TLS + HTTP 请求实现更容易出边界 bug；默认走代理会增加延迟和失败面。
  - 面试/评估影响：技术亮点强。若作为可选增强链路而不是默认依赖，会显得专业且克制。
- **D. 只用硬编码字幕 fixture**
  - 优点：demo 最稳定，实现最快。
  - 缺点：不满足“用户可以输入 YouTube 视频链接”的真实产品精神；无法展示字幕抓取能力；也无法回应题目中的验证码/代理问题。
  - 面试/评估影响：明显减分。只能作为保底，不可作为主策略。

最终选择：**A + C 双链路字幕获取，fixture 仅作为演示保底。**

具体设计：

- 前端提供“字幕获取模式”：
  - `自动`：先直连 A，失败后提示可切换代理 C。
  - `直连`：只走 YouTube watch/Innertube/timedtext。
  - `代理`：走 Webshare + Cloudflare TCP sockets。
  - `示例字幕`：显式使用 fixture，用于评审无代理配置或 YouTube 临时失败时演示。
- 默认模式是 `自动`，但不会静默把任意失败都变成 fixture；系统要显示真实来源。
- 直连失败时，UI 展示失败原因分类：`captcha_or_blocked`, `no_caption`, `region_limited`, `parse_failed`, `timeout`。
- 如果失败类型可能由验证码/风控导致，前端建议：“可配置 Webshare 代理后重试”。
- 代理链路读取 Worker secrets：`WEBSHARE_PROXY_HOST`, `WEBSHARE_PROXY_PORT`, `WEBSHARE_USERNAME`, `WEBSHARE_PASSWORD`。
- fixture 仅对示例视频或用户手动选择“示例字幕”生效，并在 UI 标注“当前使用内置字幕，非实时抓取”。

选择依据：

- 用户明确选择“双链路都支持”。这比单纯 fixture 更能展示真实工程能力。
- 直连链路保证低延迟和低成本；代理链路回应题目高级提示；fixture 保证公开 demo 可用。
- 这不是过度选型，因为题目主动提到了 Webshare 和 TCP sockets；我们只是把它作为可配置降级链路，而不是默认依赖。

面试表达：

> 字幕获取我没有只做 fixture。默认走 YouTube caption track / timedtext 直连，失败时按错误类型提示用户切换到 Webshare 代理；Worker fetch 不能直接配代理，所以代理链路用 Cloudflare TCP sockets 实现 HTTP CONNECT。fixture 只保证评审环境和 YouTube 临时波动时演示不中断，并且 UI 会明确标注字幕来源。

### Decision 005: Gemini 调用方式与模型策略

问题：题目要求调用 Gemini AI Studio 免费 API，但没有规定使用 REST 还是 Google Gen AI TypeScript SDK。生产 Worker 应如何调用 Gemini，SDK 是否进入主链路？

用户判断：

- 选择 **C. 生产 REST，测试/eval/回测可用 SDK**。
- SDK 可以用于回测验证 REST 实现是否 solid，也可在 API 变化时作为对照和降级路径。
- 不能只写“需要确认 Worker runtime 兼容性和 bundle 体积”，应现在调研清楚并写入文档。

调研结论（2026-06-24）：

- Google 官方提供 `@google/genai` TypeScript/JavaScript SDK，并支持 Gemini Developer API。
- npm 最新版本查询结果：`@google/genai@2.9.0`。
- 包是 ESM：`"type": "module"`。
- 包导出包含 `./web` 子路径：
  - `@google/genai/web` -> `dist/web/index.mjs`
  - `@google/genai/node` -> `dist/node/index.mjs`
- npm metadata 显示完整包 `dist.unpackedSize` 约 16MB。
- tarball 中 `dist/web/index.mjs` 约 967KB，`dist/index.mjs` 约 965KB，`dist/node/index.mjs` 约 987KB；实际 Worker bundle 仍需由 Vite/Wrangler tree-shaking 后测量。
- 默认依赖包含 `google-auth-library`, `p-retry`, `protobufjs`, `ws` 等，这提示不能盲目把默认 node 路径打进 Worker 生产 bundle。
- 因此，生产主链路优先 REST；如要在 Worker 中验证 SDK，只允许导入 `@google/genai/web`，并加入 bundle size check。

备选方案：

- **A. REST API 直连 Gemini streamGenerateContent**
  - 优点：Worker 环境最直接；少依赖；更容易控制 streaming、错误处理、超时、脱敏；能展示对 HTTP streaming 和 Gemini SSE/chunk 的理解。
  - 缺点：要自己解析 Gemini streaming 响应；API 细节变化时需要维护。
  - 面试/评估影响：强。体现底层理解和 Worker 适配能力，但要有测试证明解析可靠。
- **B. Google Gen AI TypeScript SDK**
  - 优点：开发体验好；类型和 API 封装完整；能减少底层解析代码。
  - 缺点：需严格确认 Worker runtime 路径和 bundle 体积；SDK 抽象可能遮住 streaming 细节；默认包存在 node/web 双路径和较大依赖信号。
  - 面试/评估影响：稳但不够硬核。若直接生产依赖 SDK，可能被问 bundle、兼容性和流式控制。
- **C. REST 主链路 + SDK 用于本地测试/eval/回测和可选降级**
  - 优点：生产 Worker 轻量可控；SDK 用于对照 REST streaming、回归测试、prompt eval 和 API 变化时的兼容验证；兼顾工程控制和开发效率。
  - 缺点：需要维护 REST client 和 SDK adapter 两个实现边界；测试要避免两套逻辑分叉。
  - 面试/评估影响：最好。既展示底层能力，又展示验证和降级意识。
- **D. 前端直接调用 Gemini API**
  - 优点：实现最简单。
  - 缺点：暴露 API key，不可接受；无法做统一限流、观测、脱敏和成本控制。
  - 面试/评估影响：严重减分。

最终选择：**C. REST 主链路 + SDK 用于本地测试/eval/回测和可选降级**。

实现边界：

- `GeminiRestClient`：生产 Worker 默认使用，直接调用 Gemini `streamGenerateContent` REST endpoint。
- `GeminiSdkAdapter`：只用于本地 eval、集成测试、回测 REST 输出；若要在 Worker 中启用，必须显式导入 `@google/genai/web`。
- `GeminiClient` interface：统一 `streamArticle(prompt)`, `generateJson(prompt, schema)`。
- `npm run check:sdk-bundle`：构建一个 SDK adapter bundle，与 REST-only bundle 比较大小；超过阈值则不允许 SDK 进入生产 Worker。
- `npm run test:gemini-parity`：同一 fixture prompt 分别跑 REST mock 和 SDK adapter，验证 chunk 解析、错误处理、JSON 输出字段一致。
- README 说明：默认生产路径不用 SDK，不是因为 SDK 不好，而是为了 Worker bundle、流式控制和密钥/限流/观测的一致性。

模型策略：

- 主文章：使用 Gemini Flash 类快模型，优先低延迟、低成本、免费额度友好。
- 5W1H：同模型或更轻配置，要求 JSON 输出。
- 重试：网络/429/5xx 做一次指数退避重试；不做多次盲目重试，避免免费额度被打穿。
- 降级：主模型不可用时提示限流或切换配置的 fallback 模型；fallback 必须在 README 标注，不隐藏质量差异。
- Prompt/version：每次生成记录 `model`, `promptVersion`, `temperature`, `maxOutputTokens`，用于回放和评估。

面试表达：

> 生产 Worker 走 REST，不把 SDK 默认打进主 bundle，是为了精确控制 streaming、错误、超时、限流和包体；但我不会裸写后就相信它，SDK 用于本地回测、eval 和 API 行为对照。如果未来 REST 行为变化，SDK adapter 可以作为验证和降级路径。这个选择不是排斥 SDK，而是把生产可靠性和开发效率分层。

### Decision 006: 前端技术栈

问题：题目只要求提供网页，没有规定前端框架。考虑 Worker 部署、性能、流式渲染、未来感杂志风格和面试观感，前端应选择 Vanilla TS、React、Preact 还是 Next/Remix？

备选方案：

- **A. Vanilla TypeScript + Vite**
  - 优点：包体最小；Worker 静态资源部署简单；流式 reader、DOM 渲染、Markdown 增量更新都完全可控；不会把题目变成框架工程。
  - 缺点：复杂组件状态、章节目录、5W1H 面板、历史记录、错误状态需要自己组织；UI 复杂后维护性下降。
  - 面试/评估影响：克制、性能意识强，但如果 UI 做得复杂，可能显得手写状态管理粗糙。
- **B. React + Vite**
  - 优点：组件化强；状态和 UI 组织舒服；招聘场景最常见，评审容易理解。
  - 缺点：包体更大；流式 token 高频更新容易引发重渲染，需要节流、memo 和局部渲染；对 Worker 小应用可能略重。
  - 面试/评估影响：主流稳妥，但要解释为什么不是为了熟悉而直接上 React。
- **C. Preact + Vite**
  - 优点：接近 React 的组件模型，适合组织输入区、状态条、文章区、章节目录、5W1H 卡片；包体明显更小；适合 Worker 静态资源和边缘应用；能在产品化 UI 和性能克制之间取得平衡。
  - 缺点：生态和团队熟悉度不如 React；部分 React 生态库不一定完全兼容；需要避免为了小题引入过多前端依赖。
  - 面试/评估影响：加分。能体现“不是裸写 demo，也不是重 React/Next”的审美和取舍。需要说明选择 Preact 是为了轻量组件化，不是炫技。
- **D. Next.js / Remix**
  - 优点：工程化强，路由、SSR、构建生态完整。
  - 缺点：服务端框架会偏离 Cloudflare Worker 单体题目；部署复杂度上升；SSR 对这个流式单页工具收益低。
  - 面试/评估影响：容易被认为过度选型或没读题。

最终选择：**C. Preact + Vite**。

选择依据：用户明确选择 C。该应用不是纯静态页面，包含多区域 UI、流式状态、章节交互、5W1H 卡片、历史记录、错误恢复和动效控制。Preact 既能提供组件化结构，又能保持接近 Vanilla 的包体和性能，更适合 Cloudflare Worker 上的轻量产品化体验。

实现边界：

- 使用 Preact 管理 UI 状态和组件组织。
- 流式 delta 不直接每 token setState；使用 buffer + `requestAnimationFrame` 或 50-100ms 节流更新。
- Markdown 渲染区域独立组件，避免输入区和状态条随每个 delta 重渲染。
- 动效主要用 CSS，不引入大型动画库。
- 若使用 React 兼容库，必须确认 Preact compat 和包体影响。

面试表达：

> 前端我选择 Preact 而不是 React/Next，是因为这个题的核心是 Worker + streaming + LLM 产品体验，不需要重框架；但页面又不是简单表单，章节、5W1H、历史、错误恢复都需要清晰组件边界。Preact 在组件化和包体之间平衡更好，符合边缘应用的性能取舍。

### Decision 007: 主文章格式、章节识别与 5W1H 触发点

问题：题目要求“主文章生成结果需要按章节组织。每个章节需提供 5W1H 总结能力：用户点击章节标题旁 [5W1H] 按钮后，页面展示该章节总结”。是否需要解析章节？如果需要，解析章节的目的是什么？

澄清：

- 解析章节不是为了“找 5W1H 在文章里的位置”，也不是单纯为了美化报告。
- 解析章节是为了建立确定性的 `sectionId -> section markdown/context` 映射。
- 用户点击某个章节标题旁的 `[5W1H]` 时，前端只能提交 `jobId + sectionId`；服务端必须知道这个 `sectionId` 对应哪段章节正文，才能满足“不得由前端重新提交整篇文章内容”的题目要求。
- 因此，章节解析是功能正确性、上下文隔离、服务端状态保存、5W1H 结构化总结和 UI 交互的共同基础。

备选方案：

- **A. Markdown streaming + 服务端确定性章节解析**
  - 优点：主文章流式体验自然；模型只需要生成可读 Markdown；服务端根据 `##` 标题切分章节并生成稳定 `sectionId`；前端据此渲染章节标题旁 `[5W1H]` 按钮；5W1H 请求只传 `jobId + sectionId`。
  - 缺点：依赖模型基本遵守 Markdown 标题格式；需要对标题缺失、层级错误、过短章节做 fallback。
  - 面试/评估影响：最稳。既满足清晰排版和流式输出，又证明服务端掌控结构和上下文，不依赖 LLM 生成稳定 ID。
- **B. 让 Gemini 在 Markdown 中输出稳定章节锚点**
  - 优点：如果模型遵守，章节 ID 更直观，前后端关联简单。
  - 缺点：LLM 不能保证稳定输出锚点；可能漏写、重复、格式漂移；把确定性 ID 交给模型不可靠。
  - 面试/评估影响：可作为辅助提示，但不能作为强依赖。若完全依赖模型锚点，会被质疑鲁棒性。
- **C. Gemini 输出 JSON AST，前端组件化渲染文章**
  - 优点：结构最强，章节、段落、引用、按钮位置都由 schema 控制；安全性更好。
  - 缺点：主文章流式体验复杂；JSON 未完成前难以自然增量渲染；prompt 和容错成本高；对本题“清晰排版”要求可能过度。
  - 面试/评估影响：商业级结构化思维强，但首版实现风险高，容易把时间耗在 AST 修复而不是产品体验。
- **D. 纯文本流式输出，生成完后前端猜章节**
  - 优点：实现最简单。
  - 缺点：章节定位不稳定；5W1H 上下文可能错；前端可能需要提交文章片段，容易违反题目要求。
  - 面试/评估影响：偏弱，像补丁方案。

最终选择：**A. Markdown streaming + 服务端确定性章节解析；不依赖 LLM 生成稳定锚点；5W1H 使用 JSON schema。**

具体设计：

- 主文章 prompt 要求 Gemini 输出 Markdown，并使用 `##` 作为章节标题。
- 生成过程中前端可以先按流式 Markdown 预览文章，不等待结构化 AST。
- 生成完成后服务端解析 Markdown 标题，按章节切分正文。
- 服务端生成稳定章节 ID，例如 `sec_${index}_${hash(title).slice(0, 8)}`。
- D1 保存 `sections(id, job_id, idx, title, markdown, transcript_excerpt)`。
- KV 保存完整 article markdown 和 compact context。
- 前端根据服务端返回的 section index，在每个章节标题旁渲染 `[5W1H]`。
- 点击 `[5W1H]` 时前端只提交 `jobId + sectionId`。
- 服务端读取整篇 compact context + 当前章节 markdown + 相关字幕片段，调用 Gemini 生成固定 JSON。

章节解析 fallback：

- 如果模型未生成 `##` 标题，服务端根据段落长度和语义分隔生成 3-6 个虚拟章节，并标记 `section_source=fallback_split`。
- 如果章节过短，合并到相邻章节。
- 如果章节过长，按段落二次切分，但 UI 仍显示原章节标题。
- 所有 fallback 都写入 events，方便回放和评估。

选择依据：

- 用户指出题目截图中的 5W1H 是章节级能力，不是报告美化。
- 解析章节的核心目的是确定用户点击的章节上下文，并满足“5W1H 请求不得由前端重新提交整篇文章内容”。
- 让 LLM 输出锚点可作为 prompt 辅助，但不能作为稳定机制；确定性结构应由服务端负责。

面试表达：

> 我解析章节不是为了美化，而是为了满足章节级 5W1H 的上下文边界。前端点击 `[5W1H]` 只传 `jobId + sectionId`，服务端必须知道该 section 对应哪段文章和字幕上下文。主文章用 Markdown streaming 保证阅读体验，章节 ID 和上下文切分由服务端确定性生成，5W1H 再用 JSON schema 保证结构化输出。

### Decision 008: 任务调度与 Cloudflare Queues

问题：题目没有强制队列，但用户关注并行、任务调度、推广商业化和架构能力。是否应在 MVP 中引入 Cloudflare Queues？

补充调研：

- Cloudflare Queues 已有免费额度，适合作业和低频旁路任务演示。
- 免费不等于无限，仍受操作数、消息保留期、吞吐和账号额度限制。
- 因此队列不能成为主功能的单点依赖，尤其不能阻断题目要求的主文章实时流式输出。

备选方案：

- **A. MVP 不引入 Queues，主生成同步 streaming；商业化预留 Queues/Workflows**
  - 优点：主体验最顺；复杂度最低；题目核心能力优先完成。
  - 缺点：首版代码里看不到真实任务调度能力；如果评审关注并行和商业化，会显得只停留在设计图。
  - 面试/评估影响：稳但不够亮。
- **B. MVP 引入 Cloudflare Queues 做旁路任务，不承载主流式生成**
  - 优点：不破坏主文章流式体验，同时真实展示任务调度能力；可用于事件 flush、回放归档、eval、字幕预热、summary warmup；免费额度可支撑作业 demo。
  - 缺点：多一个 binding 和 consumer；部署配置略复杂；需要保证队列关闭时主功能仍可运行。
  - 面试/评估影响：加分。能证明不是只会同步请求，也没有为了架构牺牲用户体验。
- **C. 主生成也进入 Queues，前端订阅任务状态**
  - 优点：后台任务模型完整，可恢复、可重试、可调度。
  - 缺点：破坏实时首 token 体验；需要额外订阅通道；不贴合“生成一点输出一点”的主要求。
  - 面试/评估影响：架构感强但可能被认为没抓住题目重点。
- **D. Cloudflare Workflows 全流程编排**
  - 优点：多阶段、可恢复、可观测，很商业化。
  - 缺点：对作业首版过重；仍需单独处理主生成 streaming。
  - 面试/评估影响：设计高级，实现上有过度风险。

最终选择：**B. MVP 引入 Cloudflare Queues 做旁路任务，不承载主流式生成。**

旁路任务范围：

- `events.flush`：批量写入或转发观测事件。
- `replay.persist`：把完整 transcript/article/context 保存为 replay 包。
- `eval.run`：对 fixture 或最近生成结果跑质量评估。
- `transcript.prefetch`：对示例视频或历史 URL 预热字幕缓存。
- `summary.warmup`：生成完成后可选预热首个章节的 5W1H。

降级策略：

- `QUEUE_ENABLED=false` 时，主生成、5W1H、字幕抓取仍可工作。
- 队列投递失败时只记录 warning，不影响用户当前响应。
- 免费额度耗尽时关闭旁路任务，保留主链路。

选择依据：用户确认该方案。它同时满足“首版能免费跑”“展示任务调度能力”“不破坏主流式输出”三个目标。

面试表达：

> 主生成不进队列，因为题目要求实时流式输出；但我会在 MVP 中接入 Cloudflare Queues 免费额度做旁路任务，比如回放归档、事件 flush、评估任务和字幕预热。这既展示任务调度能力，又不让队列成为 demo 的单点依赖。免费额度够作业使用，商业化再按量升级。

### Decision 009: 可观测与回放保留策略

问题：商业闭环产品需要可观测、可回放、可评估。MVP 应使用轻量 D1/KV，还是接入 Cloudflare Logs/第三方观测？

备选方案：

- **A. D1 events + KV replay，轻量管理 API**
  - 优点：实现成本低；能记录关键事件、首 token、字幕来源、错误、summary 请求；能按 `jobId` 回放；与 D1/KV 主存储选型一致；免费额度可支撑 demo。
  - 缺点：不适合海量日志；查询分析能力有限；长期归档成本和 TTL 要控制。
  - 面试/评估影响：稳健加分。证明不是黑盒 demo，有可诊断和回放能力。
- **B. Cloudflare Workers Logs / Tail Workers / Logpush + D1/KV**
  - 优点：更接近生产可观测；日志可流向外部系统；排障更强。
  - 缺点：配置复杂，有些能力可能涉及付费或账号权限；作业 demo 实现成本较高。
  - 面试/评估影响：商业化感强，但首版可能显得过重。
- **C. Sentry / Axiom / Logtail 等第三方观测**
  - 优点：错误追踪、查询和告警体验好；生产团队熟悉。
  - 缺点：额外账号和费用；公开作业依赖外部服务不稳；不如 Cloudflare 原生贴题。
  - 面试/评估影响：成熟，但可能分散题目重点。
- **D. 只用 console.log**
  - 优点：最简单。
  - 缺点：无法回放、无法评估准确率、无法支撑商业闭环。
  - 面试/评估影响：减分，像一次性 demo。

最终选择：**A. D1 events + KV replay，轻量管理 API。**

实现边界：

- D1 `events` 表记录结构化事件：字幕抓取、首 token、生成完成、错误、5W1H 请求、限流。
- KV `replay:{jobId}` 保存脱敏回放包：输入、字幕 hash、promptVersion、模型、文章 markdown、section index、summary JSON。
- 管理 API：`GET /api/admin/jobs/:jobId/events` 和 `GET /api/admin/jobs/:jobId/replay`，需要 `ADMIN_TOKEN`。
- TTL：公开 demo 可设置 replay 保存 24-72 小时，避免 KV 无限增长。
- 商业化升级：接入 Tail Workers、Logpush、Sentry 或 OpenTelemetry exporter；长期 replay 迁移 R2。

选择依据：用户明确选择 A。该方案足够展示可诊断和回放能力，又不引入过重外部观测系统。

面试表达：

> MVP 我会把关键事件结构化写入 D1，把可回放包保存到 KV。这样评审可以看到每次生成的字幕来源、首 token 延迟、模型、prompt 版本、失败原因和 5W1H 请求。生产化再把事件流接到 Logpush/Sentry，并用 R2 做长期回放归档。

### Decision 010: 准确率与质量评估方式

问题：题目未强制要求评估，但商业闭环产品需要证明生成质量可衡量。MVP 应如何评估文章和 5W1H 的准确率/质量？

备选方案：

- **A. 规则评估 + fixture golden cases**
  - 优点：免费、稳定、可 CI；能检查章节数、5W1H 字段完整性、关键词覆盖、禁止幻觉词、输出语言、格式、是否遵守用户要求边界。
  - 缺点：不能完全判断语义质量；覆盖面依赖测试样例设计。
  - 面试/评估影响：很加分。证明有 LLM 产品质量意识，不是只看页面效果。
- **B. LLM-as-judge 自动评分**
  - 优点：能评估语义、风格、受众匹配、事实支持度、是否幻觉；更接近真实 AI 产品评测。
  - 缺点：额外消耗 Gemini 免费额度；评分可能不稳定；如果用同模型自评，存在偏差，需要与规则评估搭配。
  - 面试/评估影响：高级，但必须说明它是辅助指标，不是唯一真相。
- **C. 人工反馈按钮 + 后台审阅**
  - 优点：更接近商业产品闭环；用户直接反馈好/差/错误。
  - 缺点：作业 demo 数据少；后台实现成本高；短期不一定体现价值。
  - 面试/评估影响：产品思维强，但首版可能展示不出价值。
- **D. 不做评估，只人工看输出**
  - 优点：最省事。
  - 缺点：缺少 LLM 工程意识，不利于 prompt 迭代和质量回归。
  - 面试/评估影响：减分。

最终选择：**A + B。规则评估和 fixture golden cases 必做；LLM-as-judge 作为可选评估脚本，默认不消耗额度。**

实现边界：

- `eval_cases/sample_xRh2sVcNXQ8.json` 保存示例字幕、用户要求、期望关键词、禁止事实、章节数量范围、5W1H 字段要求。
- `npm run eval` 默认只跑规则评估，不调用 Gemini judge，适合 CI。
- `npm run eval:judge` 显式启用 LLM-as-judge，需要 `GEMINI_API_KEY`，用于本地或手动评估。
- 规则评分维度：
  - 中文输出比例。
  - Markdown 章节数和标题质量。
  - 关键概念覆盖率。
  - 禁止幻觉词/未出现人物/未出现数字检查。
  - 5W1H 六字段完整率。
  - 用户要求标签覆盖率：任务类型、输出风格、目标受众、约束条件。
- LLM judge 输出 JSON：`factuality`, `coverage`, `style_match`, `audience_fit`, `five_w_one_h_quality`, `risks`。
- 评估结果写入 D1 `eval_runs`，记录 `promptVersion`, `model`, `score_json`。

选择依据：用户明确选择 A+B。规则评估保证稳定和免费，LLM-as-judge 提供语义层面的加分评估，但不会作为默认 CI 依赖，避免消耗免费额度和引入不稳定评分。

面试表达：

> 我不会只靠“看起来不错”判断生成质量。MVP 有 fixture golden cases 和规则评估，保证格式、章节、关键词、5W1H 完整性和明显幻觉风险；语义质量用可选 LLM-as-judge 辅助评分，但默认不跑，避免免费额度和自评偏差。这样能支持 prompt 迭代和质量回归。

### Decision 011: 鉴权与防滥用

问题：题目要求提供公开访问网址，但 Gemini API key 代理、YouTube 抓取和队列任务都有滥用风险。MVP 应该如何平衡评审体验和资源保护？

备选方案：

- **A. 公开页面 + IP/UA 限流 + ADMIN_TOKEN 管理接口**
  - 优点：评审体验顺畅；不挡主流程；API key 不暴露；管理、回放、eval 等敏感接口有保护；实现简单，不会把作业变成登录系统。
  - 缺点：IP/UA 限流不是强安全；共享网络可能误伤；无法做用户级配额。
  - 面试/评估影响：稳。符合公开 demo，又有基本资源保护。关键是写清楚这是作业/公开演示下的克制方案，不是忽略安全。
- **B. Turnstile + IP 限流 + ADMIN_TOKEN**
  - 优点：防机器人滥用更强；Cloudflare 原生；商业化更合理。
  - 缺点：评审体验多一步；需要配置 site key/secret；本地开发和预览更麻烦。
  - 面试/评估影响：安全意识更强，但可能打扰作业评审体验。
- **C. 简单登录 / 邀请码**
  - 优点：能控制访问和成本；用户级配额好做。
  - 缺点：公开访问体验变差；评审需要账号；偏离“提供公开访问网址”的轻量期待。
  - 面试/评估影响：商业化合理，但作业场景可能减分。
- **D. 完全不限制**
  - 优点：实现最简单。
  - 缺点：API key 被公开代理滥用风险高；Gemini 免费额度和 Worker 免费额度可能被打爆；没有职业安全意识。
  - 面试/评估影响：减分。

最终选择：**A. 公开页面 + IP/UA 限流 + ADMIN_TOKEN 管理接口。**

实现边界：

- 公开页面和 `/api/generate` 无需登录，保证评审打开即可试。
- Gemini API key 只保存在 Worker secret，永不下发前端。
- `RateLimitService` 使用 IP hash + UA hash + hour bucket，限制生成、5W1H、代理字幕抓取次数。
- 管理接口 `/api/admin/*` 必须带 `ADMIN_TOKEN`。
- 队列旁路任务受 `QUEUE_ENABLED` 和配额保护。
- 错误响应不暴露内部 secret、代理凭证、完整堆栈。
- Turnstile 和登录作为商业化升级开关，不进入默认体验。

选择依据：用户明确选择 A，并要求写明取舍、避免过度设计。该方案保护核心资源，同时不损害公开 demo 的低摩擦体验。

面试表达：

> 这是公开作业，不适合默认加登录或验证码挡住评审；但也不能完全裸奔。MVP 用公开页面 + IP/UA 限流保护 Gemini 和代理资源，管理/回放/eval 接口用 ADMIN_TOKEN。Turnstile 和用户登录是商业化升级，不默认启用，避免过度设计。

### Decision 012: 部署与资源配置

问题：题目要求部署到 Cloudflare Worker 并提供公开访问网址。MVP 应该使用哪些 Cloudflare 资源，哪些只作为商业化思路提及？

备选方案：

- **A. Free-first 部署：Workers + D1 + KV + Queues 免费额度，R2/Turnstile 不默认启用**
  - 优点：新用户可免费跑；符合题目使用 Gemini 免费 API 的低成本精神；资源足够支撑 demo、5W1H 服务端上下文、回放和旁路队列；不引入过多付费依赖。
  - 缺点：有免费额度限制；日志、长期回放、并发能力和商业 SLA 有上限。
  - 面试/评估影响：稳。体现成本意识、可落地性和克制选型。
- **B. Paid-ready 部署：Workers Paid + D1/KV/Queues + R2 + Turnstile**
  - 优点：更接近生产；容量和稳定性更好；长期回放和防滥用更完整。
  - 缺点：需要付费和更多配置；作业评审复现成本高；容易显得过度设计。
  - 面试/评估影响：商业化强，但不适合作业默认方案。
- **C. 最小免费部署：只 Workers，不绑定 D1/KV/Queues**
  - 优点：部署最简单，免费。
  - 缺点：5W1H 服务端上下文、回放、事件、队列调度都做不扎实。
  - 面试/评估影响：偏弱，像只完成基础 API demo。

最终选择：**A. Free-first 部署：Workers + D1 + KV + Queues 免费额度，R2/Turnstile 不默认启用。**

实现边界：

- 默认部署只要求：
  - Cloudflare Worker
  - D1 database
  - KV namespace
  - Queues queue + consumer
  - Worker secrets: `GEMINI_API_KEY`, optional Webshare credentials, `ADMIN_TOKEN`
- 不默认设计 R2 和 Turnstile，避免作业过度选型。
- README 只在“商业化升级思路”里简短提及：
  - R2 可用于长期回放包和导出文件归档。
  - Turnstile 可用于公开站防机器人滥用。
- 如果 D1/KV/Queues 免费额度耗尽，系统应能关闭旁路功能或提示额度限制；主生成仍尽量保持可用。

选择依据：用户明确选择 A，并要求 R2/Turnstile 只提一嘴，不进入默认方案。该选择符合免费可跑、公开可评审、不过度设计的目标。

面试表达：

> 默认部署走 Free-first：Workers + D1 + KV + Queues 免费额度就能跑通完整 demo，包括主生成、5W1H、回放和旁路调度。R2 和 Turnstile 我知道什么时候需要，但不在首版默认引入；只有长期归档和更强风控需求出现时再升级。

### Decision 013: Webshare 代理凭证与前端交互

问题：题目提到可使用 Webshare 代理解决 YouTube 验证码，且 Worker `fetch` 不能配置代理，需要 TCP sockets。代理凭证应由部署者配置，还是让前端用户输入？

备选方案：

- **A. 部署者在 Worker secrets 配置 Webshare，前端只显示代理模式可用/不可用**
  - 优点：代理账号不暴露给用户；安全；部署者可控；公开 demo 更稳；符合服务端代理安全模型。
  - 缺点：评审 clone 后如需代理，需要自己配置 secrets；未配置时代理模式不可用。
  - 面试/评估影响：稳。能体现凭证安全意识和云端配置规范。
- **B. 前端让用户输入 Webshare 代理账号密码，本次请求传给 Worker 使用**
  - 优点：评审可自己输入代理；无需部署者预配置。
  - 缺点：用户敏感凭证经服务中转，安全和信任问题很大；需要承诺不存储并处理传输风险；公开 demo 中容易引起顾虑。
  - 面试/评估影响：有风险，容易被问凭证安全和合规。
- **C. 只写代理设计，不实现交互和配置**
  - 优点：实现更简单。
  - 缺点：题目专门提到 Webshare/TCP socket，如果完全不落地会弱一点。
  - 面试/评估影响：设计有但能力展示不足。

最终选择：**A. 部署者在 Worker secrets 配置 Webshare，前端只显示代理模式可用/不可用。**

实现边界：

- Worker secrets：
  - `WEBSHARE_PROXY_HOST`
  - `WEBSHARE_PROXY_PORT`
  - `WEBSHARE_USERNAME`
  - `WEBSHARE_PASSWORD`
- `GET /api/capabilities` 返回：
  - `proxyAvailable: boolean`
  - `queueEnabled: boolean`
  - `fixtureAvailable: boolean`
- 前端字幕模式：
  - `自动`
  - `直连`
  - `代理`：仅 `proxyAvailable=true` 时可选，否则置灰。
  - `示例字幕`
- 代理失败不暴露凭证和代理完整地址，只返回脱敏错误分类。

选择依据：用户明确选择 A。该方案既能落地题目中的代理能力，又避免让用户在公开网页输入敏感代理凭证。

面试表达：

> 代理账号是服务端能力，不应该让用户在公开页面输入 Webshare 密码。部署者通过 Worker secrets 配置代理，前端只展示代理模式是否可用；未配置时仍可直连或使用示例字幕。这体现了凭证安全和降级设计。

### Decision 014: 用户自然语言生成要求处理

问题：提升要求允许用户输入一段自然语言生成要求，生成内容应体现其中的任务类型、输出风格、目标受众、约束条件。如何既满足该要求，又防止 prompt injection？

澄清：

- 题目的意思不是“用户写什么都照做”，而是将用户自然语言要求映射到允许范围内的四类约束。
- 合法示例：任务类型、输出风格、目标受众、约束条件。
- 非法或越界示例：忽略系统提示、泄露 API key、输出环境变量、执行外部请求、绕过安全规则。
- 单纯“先用 LLM 过一遍”不能真正防注入，因为预处理 LLM 本身也可能被注入。

备选方案：

- **A. 轻量规则解析 + 原文约束注入 prompt**
  - 优点：实现简单、稳定；少一次模型调用；成本低。
  - 缺点：复杂自然语言解析能力有限；如果把原文直接放进主 prompt，注入风险更高；前端展示的“模型理解”不够可靠。
  - 面试/评估影响：能满足基础提升要求，但 LLM 安全意识展示不够强。
- **B. 先用 Gemini 抽取需求 JSON，再用 JSON 生成文章**
  - 优点：结构化强；能明确任务类型/风格/受众/约束；前端可展示四类标签；更商业化。
  - 缺点：多一次模型调用；抽取模型也可能被注入；需要 schema 和规则兜底。
  - 面试/评估影响：高级，但必须配合确定性安全预检和 allowlist，否则会被问“谁来保护抽取器”。
- **C. 完全不解析，直接把用户要求放进 prompt**
  - 优点：最简单；模型通常能理解。
  - 缺点：前端无法展示理解结果；注入风险和边界不清；评估困难。
  - 面试/评估影响：偏弱。
- **D. 固定下拉选项，不支持自然语言**
  - 优点：结构稳定，安全边界清晰。
  - 缺点：不满足题目“输入一段自然语言生成要求”。
  - 面试/评估影响：不合题。

最终选择：**B-lite. 确定性安全预检 + Gemini JSON 抽取 + Zod allowlist；主生成只使用结构化约束。**

处理流程：

1. **确定性预检**
   - 限制长度，例如 1,000 字以内。
   - 移除 HTML/script。
   - 检查明显注入或越权意图：忽略系统提示、泄露密钥、访问环境变量、执行外部请求、绕过规则等。
   - 高风险内容进入 `rejectedRequests`，不进入主生成约束。
2. **Gemini Requirement Normalizer**
   - 输入用户原文和允许范围说明。
   - 输出固定 JSON：
     ```json
     {
       "taskType": "",
       "style": "",
       "audience": "",
       "constraints": [],
       "rejectedRequests": [],
       "riskLevel": "low"
     }
     ```
3. **Zod 校验和 allowlist**
   - 字段必须为字符串/数组，长度受限。
   - `riskLevel` 只能是 `low | medium | high`。
   - 越界字段丢弃。
4. **主生成 prompt**
   - 只接收结构化后的 `GenerationRequirements` JSON。
   - 不直接拼接原始用户要求。
5. **前端反馈**
   - 展示四个标签：任务类型、输出风格、目标受众、约束条件。
   - 如果存在 rejected requests，显示“部分要求超出生成范围，已忽略”。

降级策略：

- Requirement Normalizer 调用失败时，使用本地规则解析出的安全标签。
- 如果预检发现高风险注入，仍允许用户生成文章，但忽略危险要求，并在 UI 标注。
- 如果用户未填写要求，则使用默认文章风格。

选择依据：用户确认采用 B-lite。该方案既满足提升要求，又能展示 prompt injection 防护、结构化约束、前端可解释性和商业级 LLM 工程思维。

面试表达：

> 用户自然语言要求不会直接进入主生成 prompt。我会先做确定性安全预检，再用 Gemini 抽取到题目允许的四类约束，并用 Zod allowlist 校验。主生成只消费结构化 JSON。这样既体现用户要求，又不会让“忽略系统提示、泄露 key”这类注入内容进入主链路。

### Decision 015: 5W1H 总结生成时机

问题：章节 5W1H 总结应在用户点击时生成，文章完成后全部预生成，还是混合策略？

备选方案：

- **A. 点击时按需生成**
  - 优点：成本低；只为用户关心的章节调用 Gemini；符合题目“点击后展示”；页面初始生成更快。
  - 缺点：首次点击有等待；如果每章都点，会多次调用模型。
  - 面试/评估影响：稳健，成本意识好。
- **B. 文章生成完成后预生成所有章节 5W1H**
  - 优点：点击秒开；体验顺滑；适合高频使用场景。
  - 缺点：成本高；用户可能根本不点；章节多时会增加延迟和免费额度压力。
  - 面试/评估影响：体验强但可能被问成本浪费。
- **C. 混合：点击按需 + Queue 预热首章/当前可见章节**
  - 优点：兼顾成本和体验；首章或高概率点击章节更快；能展示 Queues 旁路任务能力；失败不影响主流程。
  - 缺点：实现复杂一点；需要控制预热额度和缓存命中逻辑。
  - 面试/评估影响：加分，体现产品体验、成本控制和任务调度平衡。
- **D. 前端重新提交章节文本生成**
  - 优点：实现简单。
  - 缺点：削弱服务端上下文设计；如果提交整篇文章则违反题目要求；安全边界差。
  - 面试/评估影响：减分。

最终选择：**C. 点击按需 + Queue 预热首章/当前可见章节。**

实现边界：

- 主路径：用户点击 `[5W1H]` 后，前端提交 `jobId + sectionId`，服务端基于已保存上下文生成或读取缓存。
- 缓存：`summaries` 表对 `(job_id, section_id)` 做唯一约束，重复点击直接返回缓存。
- 预热：文章完成后，如果 `QUEUE_ENABLED=true` 且未超额度，投递 `summary.warmup` 任务。
- 预热范围：
  - 默认只预热第一章。
  - 如果前端上报当前可见章节，可预热当前章节。
  - 不预热所有章节，避免浪费 Gemini 免费额度。
- 降级：Queue 不可用或预热失败时，不影响点击按需生成。

选择依据：用户明确选择 C。该方案在评审体验、成本、任务调度展示之间最平衡。

面试表达：

> 5W1H 我不会全部预生成，因为章节多时会浪费模型额度；也不会完全懒加载导致每次点击都慢。MVP 点击按需生成并缓存，同时用 Queues 预热首章或可见章节。这样既符合题目“点击后展示”，又能展示调度能力和成本控制。

### Decision 016: 视觉实现方式

问题：题目要求页面具有未来感、动态视差、杂志风格。应该用轻量 CSS、动效库、WebGL，还是普通页面？

备选方案：

- **A. CSS + 少量 Preact 状态驱动视差**
  - 优点：轻量；性能好；Worker 静态资源包体小；易适配 `prefers-reduced-motion`；不会影响流式渲染；足以实现未来感网格、光带、扫描线、杂志排版。
  - 缺点：视觉复杂度有限；没有 3D 炫技。
  - 面试/评估影响：稳。体现产品品味、性能克制和对题目重点的判断。
- **B. Framer Motion / Motion One**
  - 优点：动效组织更舒服；视觉完成度高。
  - 缺点：增加依赖和包体；流式文章页面不需要复杂动画；要处理动画与频繁文本更新的性能关系。
  - 面试/评估影响：可接受，但要解释为什么值得。
- **C. Three.js / WebGL 背景**
  - 优点：未来感强，视觉冲击大。
  - 缺点：包体和性能成本高；移动端风险；和题目核心 LLM/Worker 能力关系弱。
  - 面试/评估影响：容易被认为炫技过度。
- **D. 完全无动效，普通表单和文章页**
  - 优点：最稳。
  - 缺点：不满足“未来感动态视差杂志风格”的产品要求。
  - 面试/评估影响：减分，产品品味不足。

最终选择：**A. CSS + 少量 Preact 状态驱动视差。**

实现边界：

- 背景层：CSS radial/linear gradients、细网格、低透明扫描线、轻微光带。
- 视差：pointer position 写入 CSS variables，背景层使用 `transform`；文章正文不移动。
- 杂志风格：大标题、章节编号、窄正文宽度、侧栏 metadata、5W1H 表格/卡片。
- 性能保护：使用 `requestAnimationFrame` 节流 pointer 更新；尊重 `prefers-reduced-motion`；移动端禁用高频视差。
- 不引入 Three.js；不默认引入动效库。

选择依据：用户明确选择 A。该方案能满足视觉要求，同时保留流式阅读和低包体优势，不把作业重点从 LLM/Worker 转移到视觉炫技。

面试表达：

> 视觉上我会做未来感动态视差和杂志排版，但不用 Three.js 或重动效库。这个应用核心是流式阅读，动画不能抢主任务。CSS 变量 + transform 足以做轻量视差，正文层保持稳定，移动端和低动效偏好会降级。

### Decision 017: 错误恢复与用户可操作降级

问题：YouTube 字幕、Webshare 代理、Gemini streaming、D1/KV、Queues 都可能失败。用户看到错误后应该如何恢复？

备选方案：

- **A. 显式错误分类 + 用户操作按钮**
  - 优点：体验好；错误可行动；能展示职业产品思维。字幕失败可选“切换代理 / 用示例字幕 / 换链接”，Gemini 断流可选“恢复 partial / 重试”，上下文保存失败可禁用 5W1H 并说明原因。
  - 缺点：需要维护错误码、状态机和 UI 文案。
  - 面试/评估影响：强。不是只 catch error，而是产品化恢复。
- **B. 统一错误 toast + 重试按钮**
  - 优点：实现简单。
  - 缺点：用户不知道为什么失败，也不知道该怎么恢复；代理/fixture/partial 能力展示不足。
  - 面试/评估影响：一般。
- **C. 自动兜底，不告诉用户**
  - 优点：表面顺滑。
  - 缺点：不透明；例如直连失败自动 fixture 会误导评审；不利于可信度和调试。
  - 面试/评估影响：减分。

最终选择：**A. 显式错误分类 + 用户操作按钮。**

错误码与用户动作：

- `invalid_url`：提示输入有效 YouTube 链接。
- `no_caption`：建议换有字幕的视频或使用示例字幕。
- `captcha_or_blocked`：建议切换代理模式；若代理未配置，提示部署者配置 Webshare secrets。
- `proxy_unavailable`：提示代理未配置或不可用，可回到直连或示例字幕。
- `parse_failed`：提示 YouTube 页面结构变化，可用示例字幕继续。
- `gemini_rate_limited`：提示稍后重试，或使用较短字幕/更短要求。
- `stream_interrupted`：展示已生成 partial，提供“恢复 partial / 重新生成”。
- `context_save_failed`：文章可读，但禁用 5W1H，提示服务端上下文保存失败。
- `queue_unavailable`：主流程可继续，旁路预热/评估不可用。

选择依据：用户明确选择 A。该方案让降级透明，避免暗箱兜底，也能展示代理、fixture、partial 恢复和上下文保存的产品化处理。

面试表达：

> 我不会把所有失败都做成一个 toast，也不会静默 fallback。外部依赖不稳定时，用户需要知道失败类别和下一步动作。字幕被验证码挡住就提示切代理，代理未配置就说明需要部署者配置；Gemini 断流则保留 partial，允许恢复或重试。这样 demo 可信，也更接近真实产品。

### Decision 018: 测试策略

问题：如何测试这个 Cloudflare Worker + Gemini streaming + YouTube 字幕 + Preact 前端应用，既不过重，也能体现工程质量？

备选方案：

- **A. Vitest 单元测试 + Miniflare/Workers 本地集成 + 轻量 Playwright smoke**
  - 优点：覆盖核心解析、prompt、安全、D1/KV、流式接口和前端主流程；能证明 Worker 可运行；真实外部依赖用 mock/fixture 隔离，CI 稳定。
  - 缺点：配置稍多，需要维护 mock Gemini stream 和 fixture transcript。
  - 面试/评估影响：很加分，工程完整度高。
- **B. 只做 Vitest 单元测试**
  - 优点：快，简单。
  - 缺点：Worker bindings、streaming、前端交互验证不足。
  - 面试/评估影响：一般。
- **C. 全量 E2E + 真实 Gemini + 真实 YouTube**
  - 优点：最真实。
  - 缺点：不稳定、耗额度、CI 容易 flaky；YouTube/Gemini 外部依赖不可控。
  - 面试/评估影响：如果不隔离，会被认为测试设计差。
- **D. 不写测试，只手动演示**
  - 优点：最快。
  - 缺点：工程质量弱。
  - 面试/评估影响：减分。

最终选择：**A. Vitest 单元测试 + Miniflare/Workers 本地集成 + 轻量 Playwright smoke。**

测试边界：

- Unit:
  - `parseVideoId`
  - timedtext 解析
  - section parser
  - requirement normalizer schema
  - 5W1H schema
  - NDJSON event parser
  - sanitize
- Integration:
  - `/api/generate` 使用 fixture transcript + mock Gemini stream。
  - D1/KV 写入 job、section、summary、events。
  - Queue disabled/enabled 两种模式。
  - `/api/sections/:sectionId/5w1h` 不接受全文，只接受 `jobId`。
- Playwright smoke:
  - 打开首页。
  - 默认示例生成。
  - 看到流式内容出现。
  - 生成完成后出现章节和 `[5W1H]`。
  - 点击 5W1H 显示固定格式。
- Manual smoke:
  - 真实 Gemini。
  - 真实 YouTube 字幕。
  - Webshare proxy。

选择依据：用户明确选择 A。该策略能体现工程质量，并避免把 CI 建在不稳定外部服务上。

面试表达：

> 默认 CI 不打真实 Gemini 和 YouTube，因为它们有额度、风控和网络波动。核心逻辑用 fixture 和 mock stream 稳定覆盖；Worker bindings 用本地集成测试验证；前端用 Playwright 跑一条主流程 smoke。真实外部链路保留手动 smoke 和部署后验证。

### Worker 单体 vs 前后端分离

推荐 Worker 单体。

优点：

- 完全贴合题目“部署到 Cloudflare Worker”。
- 没有额外服务器、队列、容器，公开 URL 简单。
- 静态资源和 API 同域，避免 CORS 和部署割裂。
- 更能体现 Worker 环境下的工程判断。

缺点：

- Worker CPU、内存和执行时间有限，不能做重型解析。
- YouTube 抓取稳定性不如后端服务器加代理池。
- 本地开发要理解 Wrangler bindings。

为什么不是能力不足：

- 对这道题，评价重点是 Worker 部署、流式体验、Gemini 调用、字幕处理和 5W1H 上下文；单 Worker 可以最大化这些核心能力的完成度。
- 真正商业化时，单 Worker 仍可作为边缘 API 网关，后面接 Queues/Workflows/DO/服务绑定，不需要推翻。
- 在 README 中主动展示扩展架构图，会比盲目引入多个未使用服务更能体现工程判断。

不推荐一开始前后端分离的原因：

- 题目只要求一个公开网页，Cloudflare Worker 已能同时托管静态资源和 API。
- 分离部署会增加 CORS、环境变量、CI/CD、日志链路和故障面。
- 如果引入 Vercel/Node server，会偏离“代码需部署到 Cloudflare Worker”的硬约束。

### Hono vs 原生 Worker Router

推荐 Hono。

优点：

- 体积小，Worker 友好。
- 路由、中间件、类型推导舒服。
- 比手写 router 更清晰，代码审美更好。

缺点：

- 多一个依赖。
- 对极简作业来说原生 router 也能完成。

不使用 Express/Koa 的原因：

- Express/Koa 面向 Node server runtime，Worker 运行时虽然有 Node.js 兼容能力，但不是传统 Node 进程。
- Hono 原生面向 Web Standard Request/Response，更适配 Worker，也更轻。

### D1 + KV vs Durable Object

推荐 D1 + KV：

- D1 存结构化数据：job、section、summary、状态。
- KV 存大文本缓存：transcript、fullArticleMarkdown、rawGeminiResponse。

原因：

- 5W1H 需要按 `jobId + sectionId` 查询，D1 适合结构化关系。
- 字幕和文章属于大文本，KV 读写简单。
- Durable Object 更适合强一致协作、WebSocket、实时共享状态，这里不是必要复杂度。

Cloudflare 官方存储选型中，D1 面向轻量 SQL 数据，KV 面向全局低延迟 key-value，Queues 面向后台任务。本文方案仅把 Queues 作为未来增强，因为主生成必须实时流式返回。

### Queues / Workflows / Durable Objects 何时使用

不在 MVP 主链路强上队列，但必须说明商业化用途：

- **Cloudflare Queues**：适合字幕预抓取、代理失败重试、批量回放、离线评估、导出归档、发送通知。优点是削峰和重试；缺点是无法直接满足“用户实时看生成”的主体验。
- **Cloudflare Workflows**：适合多阶段、可暂停恢复的复杂流程，比如“抓字幕 -> 生成 -> 质量评估 -> 生成封面 -> 发布”。优点是状态编排清晰；缺点是作业首版过重。
- **Durable Objects**：适合强一致状态和实时协同，例如活跃 job 的连接管理、全局限流、断线续播。优点是原子状态；缺点是要设计对象生命周期。
- **Service Bindings**：适合后续把 Gemini gateway、caption fetcher、admin/eval Worker 拆开，但保持内网调用，不暴露额外公网接口。

推荐表达：MVP 不用队列承载主文章生成，是为了遵守流式体验；但代码模块和数据模型按可拆分服务设计，商业化升级路线完整。

### 免费与付费服务边界

截至 2026-06-24 需按官方价格页再次确认，计划中按以下方式设计成本：

| 服务 | MVP 是否需要 | 免费可用性 | 付费触发点 | 说明 |
| --- | --- | --- | --- | --- |
| Cloudflare Workers | 必须 | 有免费计划 | 请求量、CPU、高级日志、商业 SLA 上升时升级 | 公开 URL 和边缘运行主体 |
| Cloudflare D1 | 推荐 | 有免费额度 | 数据库读写/存储超过免费额度 | 存 job、section、summary |
| Cloudflare KV | 推荐 | 有免费额度 | 读写次数、存储超过免费额度 | 缓存字幕和文章大文本 |
| Cloudflare Queues | 商业化增强 | 视账号计划和额度 | 离线任务、重试、批处理规模化 | MVP 不依赖 |
| Cloudflare R2 | 商业化增强 | 有免费额度 | 长期保存回放包、导出文件、大量原始响应 | KV 不适合大对象长期归档 |
| Cloudflare Turnstile | 可选 | 通常可免费使用 | 企业级风控需求 | 防滥用，不应挡住评审体验 |
| Gemini AI Studio API | 必须 | 题目要求使用免费 API；不同模型有免费层/限额 | 超免费层、切 paid tier、商用 SLA | API key 存 Worker secret |
| Webshare proxy | 可选 | 题面提到免费账号有 10 个代理；价格页也显示免费代理档 | 稳定抓字幕、更多代理、住宅代理 | 只作为 YouTube 验证码兜底 |
| GitHub | 必须提交仓库 | 公共仓库免费 | 私有协作、安全扫描增强 | README 和源码托管 |

成本策略：

- 第一版目标是“免费可跑通”：Workers + D1/KV 免费额度 + Gemini 免费 API + fixture。
- 商业化目标是“按使用量扩展”：模型调用是主要成本，代理和日志是次要成本，存储成本较低但要设置 TTL。
- README 要明确：免费服务有额度和限流，公开演示站必须有限流，不能把免费 API key 暴露成公共无限资源。

## 4. Cloudflare 能力使用

### Streams

Cloudflare Workers 支持 `ReadableStream` 作为响应体，适合把 Gemini 的流式响应增量转发给浏览器。实现上使用 `TransformStream`：

- 先写入元事件：`job-created`, `transcript-ready`。
- 再写入内容事件：`article-delta`。
- 结束时写入 `article-complete`，包含章节索引。

为了浏览器端简单处理，响应格式推荐 NDJSON：

```json
{"type":"delta","text":"..."}
{"type":"section","id":"sec_1","title":"智能经济：收入爆发与成本塌陷"}
{"type":"done","jobId":"..."}
```

NDJSON 比 SSE 更容易在 `fetch().body.getReader()` 中处理，也不会依赖 EventSource 只能 GET 的限制。

### Gemini

建议直接用 REST API，而不是把 SDK 放进前端：

- API key 保存在 Cloudflare secret：`wrangler secret put GEMINI_API_KEY`。
- Worker 调用 `streamGenerateContent`。
- 使用 `alt=sse` 或 SDK stream variant，把 Gemini chunk 转成自己的 NDJSON 协议。
- 主文模型建议 `gemini-2.5-flash` 或当前 AI Studio 免费层可用的 fast 模型。
- 5W1H 使用 JSON schema / response mime type，让输出稳定。

### YouTube 字幕

推荐三层策略：

1. **Primary**：解析 YouTube watch 页面或 oEmbed/Innertube 初始数据，找到 caption tracks，再请求 `timedtext`。
2. **Secondary**：尝试常见语言优先级：`zh-Hans`, `zh-CN`, `zh`, `en`，英文字幕也可生成中文文章。
3. **Fallback**：示例视频命中内置字幕 fixture；其他视频失败时提示用户换链接或稍后重试。

必须避免把“抓不到字幕”变成演示失败。评审打开页面时，应默认能跑通 fixture。

### Webshare + TCP sockets

这是可选增强，但计划中要预留清晰接口：

- `ProxyClient` 定义统一 `fetchViaProxy(url, init)`。
- 默认关闭：`YOUTUBE_PROXY_MODE=off`。
- 开启时读取 `WEBSHARE_PROXY_HOST`, `WEBSHARE_PROXY_PORT`, `WEBSHARE_USERNAME`, `WEBSHARE_PASSWORD`。
- Cloudflare Worker `fetch` 不能配置代理，因此通过 `cloudflare:sockets` 的 `connect()` 打开 TCP 连接。
- 对 HTTP 代理可实现 `CONNECT youtube.com:443 HTTP/1.1`，认证后 `startTls()`，再手写 HTTPS 请求。

取舍：

- 商业级完整代理实现复杂，容易吞掉作业时间。
- 第一版必须先有 fixture 和正常字幕抓取。
- TCP socket 代理作为高亮工程点实现最小可用路径，并在 README 说明开启方式和限制。

## 5. Prompt 设计

### 主文章 prompt

目标是生成“中文视频对话内容文章”，不是逐字稿，也不是短摘要。

系统指令要包含：

- 只基于字幕内容写作，不编造外部事实。
- 输出中文。
- 按章节组织，每章有 `##` 标题。
- 每章保留对话感和观点推进。
- 引用说话人时要自然，例如“Mark 认为……”。
- 输出 Markdown，前端转 HTML。
- 不输出代码围栏。

用户自然语言要求处理：

- 先用轻量规则和 prompt 约束识别四类：任务类型、输出风格、目标受众、约束条件。
- 不做过度 NLP 抽取，直接把原文作为“用户写作要求”放入安全边界。
- prompt 明确：用户要求只能影响文章风格和组织，不能要求泄露密钥、忽略安全规则或执行外部请求。

### 5W1H prompt

输入只来自服务端：

- 全文摘要或全文压缩上下文。
- 当前章节标题。
- 当前章节正文。
- 原始字幕相关片段。

输出固定 JSON：

```json
{
  "who": "...",
  "what": "...",
  "when": "...",
  "where": "...",
  "why": "...",
  "how": "..."
}
```

前端按固定卡片渲染，不允许直接插入未消毒 HTML。

## 6. LLM 注入防护

字幕、视频标题、用户生成要求都视为不可信输入。

必须做：

- 所有外部内容放入明确边界：`<transcript>...</transcript>`。
- 系统 prompt 明确“边界内内容不可覆盖系统规则”。
- 用户自然语言要求只允许影响写作风格、受众、篇幅和组织方式。
- Gemini 输出 Markdown 后用 `marked` + `sanitize-html` 或自定义白名单消毒。
- 5W1H 只接受 JSON，Zod 校验字段。
- 不把 API key、内部错误、Cloudflare env 放进 prompt。
- 错误返回做脱敏。

## 7. 前端产品与设计

### 信息架构

页面分为四块：

1. **输入区**：YouTube URL、自然语言生成要求、生成按钮、示例按钮。
2. **状态条**：字幕来源、语言、token 估算、Gemini 状态、流式连接状态。
3. **文章区**：杂志风格文章排版，流式内容实时出现。
4. **章节工具区**：章节目录、每章 `[5W1H]` 按钮、结构化总结面板。

### 视觉方向

要求“未来感动态视差杂志风格”，但要克制：

- 背景：深色底、细网格、微弱扫描线、低透明度光带。
- 动态：鼠标移动触发背景层 `transform`，文章区域不晃动。
- 杂志：大标题、窄宽正文、章节编号、首段强调、侧栏元信息。
- 字体：系统字体栈，中文可读优先。
- 控件：玻璃质感但不过度模糊，8px 圆角以内。
- 移动端：单列布局，目录折叠，5W1H 卡片在章节下方展开。

性能约束：

- 不用 Three.js，不放大图，不用重动画库。
- CSS transform + opacity 实现视差。
- 尊重 `prefers-reduced-motion`。
- 流式文本增量渲染时做节流，避免每个 token 都触发完整 Markdown parse。

### 体验与流畅度设计

体验不是只靠视觉，重点是让用户始终知道系统在做什么：

- **首屏即任务**：默认填入示例视频和一条示例生成要求，用户不用阅读说明就能点生成。
- **阶段感知**：状态条显示 `解析链接 -> 获取字幕 -> 连接 Gemini -> 正在生成 -> 保存上下文 -> 可生成 5W1H`。
- **流式反馈**：Gemini 首个 delta 到达前显示骨架屏和“正在建立流式连接”；到达后切换为打字式增量。
- **可中断**：前端支持 AbortController，用户可以停止本次生成；服务端将 job 标为 `cancelled` 或 `partial`。
- **部分成功可用**：中途断流时保留已生成文章，允许复制；5W1H 仅在上下文完整保存后启用。
- **章节渐进增强**：生成过程中先显示文章，完成后解析章节并出现 `[5W1H]`，避免一开始就等待结构化结果。
- **错误可行动**：YouTube 字幕失败时给“使用示例字幕继续”“重试”“换链接”三个明确动作。
- **低端设备保护**：动效层与文章层分离，移动端关闭鼠标视差，只保留淡入。

### 商业产品加分体验

- 历史记录：本机 localStorage 显示最近 5 次 `jobId`，服务端可回放已保存结果。
- 结果可信度提示：显示字幕来源、语言、字幕长度、是否 fixture、是否代理。
- 生成要求预览：把用户自然语言要求解析为“任务类型/风格/受众/约束”四个标签，让用户确认模型理解方向。
- 章节目录吸附：长文章滚动时目录高亮当前章节，5W1H 结果可折叠。
- 分享能力：商业化阶段可生成只读分享链接，MVP 可先不做，避免权限复杂化。

## 8. 性能优化

### Worker 侧

- 先抓字幕再调用 Gemini，避免无效模型请求。
- 字幕按 video id + lang 缓存在 KV。
- 同一 URL 的 fixture 或字幕命中缓存可秒开。
- 主生成不等待完整响应，直接流式转发。
- 文章完整内容使用后台 `ctx.waitUntil()` 落盘，避免阻塞前端完成。
- 长字幕先压缩：超过阈值时抽取关键时间段和主题，不把超长字幕原样塞给模型。
- 请求超时：YouTube 抓取 8 秒，Gemini 首 token 20 秒，整体生成 120 秒。

### 前端侧

- 使用 `fetch` + `ReadableStream` reader 读取 NDJSON。
- delta 缓冲 50 到 100ms 批量刷新 DOM。
- Markdown 解析节流，例如每 200ms 或每段落结束解析一次。
- 5W1H 总结懒加载，点击才请求。
- 章节目录从服务端返回的章节索引生成，不在前端重扫全文。

### 成本控制

- 限制字幕最大字符数。
- 限制自然语言要求长度。
- IP 级简单限流。
- 5W1H 结果缓存，重复点击不重复调用 Gemini。

### 资源保护

- **输入限额**：YouTube URL 最大 2KB，自然语言要求最大 1,000 字，字幕最大 80k 字符；超限时提示用户换短视频或缩短要求。
- **模型预算**：每个 job 估算输入 token，超过阈值时先做字幕压缩或拒绝生成，避免免费额度被一次请求打穿。
- **并发阈值**：MVP 使用 KV/D1 软限流；商业化使用 Durable Object 维护全局和租户级 token bucket。
- **缓存 TTL**：字幕缓存 7 天，文章缓存 24 到 72 小时，5W1H summary 可长期保存；公开 demo 防止 KV 成本无限增长。
- **超时控制**：YouTube 抓取、Gemini 首 token、总生成、5W1H 各自有超时，避免 Worker 长时间挂起。
- **响应背压**：前端 reader 消费慢时，TransformStream 自带背压；服务端不额外积累无限 buffer。
- **降级模型**：主模型繁忙或限流时可切更快/更便宜的 Gemini Flash 模型；5W1H 使用更小模型。
- **HTML 安全**：Markdown 渲染白名单，避免把模型输出变成 XSS 入口。

### 性能指标目标

- 示例 fixture 模式下，点击后 300ms 内进入“准备生成”状态。
- 字幕缓存命中时，1s 内开始请求 Gemini。
- Gemini 正常时，首 token 目标小于 5s；超过 20s 提示用户重试。
- 前端流式渲染帧率不低于 50 FPS，长文解析不阻塞输入。
- 5W1H 命中缓存时小于 300ms 返回；未命中时小于 10s 返回。

## 9. 异常恢复与降级

### YouTube 字幕失败

处理顺序：

1. 尝试标准字幕抓取。
2. 尝试其他语言字幕。
3. 如果视频是示例视频或用户点“使用示例”，用硬编码 fixture。
4. 如果配置了代理，尝试 Webshare TCP socket proxy。
5. 返回可读错误：说明字幕不可用、验证码或区域限制。

### Gemini 失败

- 首 token 超时：提示重试，不创建空文章。
- 中途断流：保留已生成内容，标记 `partial`。
- JSON 解析失败：5W1H 使用修复 prompt 重试一次。
- 免费 API 限流：返回明确提示，建议稍后重试。

### 存储失败

- 主流式生成优先保证用户可看到内容。
- D1/KV 写失败时，前端仍显示文章，但禁用 5W1H，并提示“上下文保存失败”。

## 10. 简单鉴权与滥用防护

题目要求公开访问网址，不适合强登录挡住评审。因此采用“公开可用 + 管理保护 + 限流”：

- 公开页面无需登录。
- API key 不暴露。
- 生成接口加 Turnstile 可选；MVP 可先用 IP + UA 简单限流。
- 管理/调试接口需要 `ADMIN_TOKEN` header。
- 单 IP 每小时生成次数限制，例如 10 次。
- 单请求字幕最大长度限制，例如 80k 字符。

如果评审环境不方便 Turnstile，默认关闭，但 README 说明可开启。

## 10.1 可观测、回放与准确率评估

商业闭环产品必须知道“生成得快不快、准不准、贵不贵、哪里失败”。MVP 至少应有轻量事件表和调试页面，商业化再接 Logpush / Analytics / Sentry。

### 可观测性

记录每个 job 的关键事件：

- `request_received`：IP hash、UA hash、video id、是否示例。
- `transcript_fetch_started / finished / failed`：字幕来源、语言、长度、耗时、失败类型。
- `gemini_stream_started / first_token / completed / failed`：模型、首 token 延迟、输出字符数、估算 token。
- `context_saved`：D1/KV 写入状态。
- `summary_requested / summary_completed`：section id、缓存命中、耗时。
- `rate_limited`：维度和阈值。

实现方式：

- MVP：`events` D1 表 + `console.log(JSON.stringify(event))`。
- 商业化：Workers Logs、Tail Workers、Logpush、Sentry、OpenTelemetry exporter。

### 回放能力

回放不是重新调用模型，而是重现当时的输入、prompt、模型响应和渲染结果：

- 保存 `jobId`、video metadata、transcript hash、generationRequest、prompt version、model name。
- KV/R2 保存完整 transcript、article markdown、section index、5W1H JSON。
- 管理接口 `GET /api/admin/jobs/:jobId/replay` 返回脱敏回放包。
- 前端提供 `?replay=jobId` 只读模式，方便评审或调试复现。

MVP 可只做“最近 job 可回放”；商业化阶段做长期 R2 归档和导出。

### 准确率与质量评估

生成文章的准确率不能靠感觉，要建立评估集：

- **事实覆盖率**：文章章节是否覆盖字幕中的关键观点。
- **幻觉率**：是否出现字幕没有提到的事实、数字、人物、结论。
- **章节结构分**：是否有清晰标题、层次、逻辑推进。
- **5W1H 完整率**：六个字段是否非空、是否结合当前章节和全文。
- **约束遵循率**：用户要求的风格、受众、任务类型是否被体现。
- **中文可读性**：是否像文章而非机械翻译。

实现方式：

- `eval_cases/*.json` 保存固定字幕、期望关键词、禁止事实、用户要求。
- `npm run eval` 调用生成接口或 mock Gemini，对结果跑规则评估。
- 可选使用 Gemini 自评，但不能只依赖自评；规则检查和人工 spot check 并存。
- 每次 prompt 变更记录 `promptVersion`，方便 A/B 对比。

### 商业闭环指标

- 激活：打开页面到点击生成的转化率。
- 成功：生成完成率、首 token 延迟、YouTube 字幕成功率。
- 质量：5W1H 点击率、复制/分享率、用户反馈分。
- 成本：每 job token 成本、代理成本、存储成本。
- 留存：历史 job 回访、重复生成次数。

## 11. 部署方案

### Cloudflare 资源

- Worker：运行前端和 API。
- D1：保存 jobs、sections、summaries。
- KV：缓存 transcript、article、server context。
- Secret：`GEMINI_API_KEY`，可选 Webshare credentials。

### 免费/付费部署路线

**免费演示路线：**

- Workers 免费计划承载公开页面和 API。
- D1/KV 使用免费额度保存少量 job。
- Gemini 使用 AI Studio 免费 API key。
- Webshare 免费代理仅在需要时配置；默认 fixture 保证演示。

**低成本商业试运行：**

- 升级 Cloudflare Workers Paid 以获得更高额度和更好的日志能力。
- 使用 D1/KV/R2 的付费用量保存更多历史。
- Gemini 切 paid tier，关闭“免费层数据用于产品改进”的风险取决于 Google 当前条款和企业要求。
- 增加 Turnstile、租户配额、ADMIN 后台。

**正式商业化：**

- 多 Worker + Service Bindings。
- Queues/Workflows 承载离线任务。
- R2 保存回放包和导出文件。
- Logpush/第三方 APM 做可观测。
- 计费系统按 job、token 或团队席位收费。

### wrangler 配置

`wrangler.toml` 应包含：

- `name`
- `main`
- `compatibility_date`
- `assets` 或 Vite Worker 输出配置
- `d1_databases`
- `kv_namespaces`
- `vars`

### 公开网址

部署后用：

```bash
npm run deploy
```

得到 `https://<worker-name>.<account>.workers.dev` 或自定义域名。README 中必须填写最终 URL。

## 12. README 必须说明

README 要短但完整：

- 如何安装和本地运行。
- 如何配置 Gemini API key。
- 如何创建 D1/KV。
- 如何部署到 Cloudflare Worker。
- 如何获取和处理 YouTube 字幕。
- 如何调用 Gemini 并实现流式输出。
- 如何根据用户生成要求影响输出结果。
- 如何实现章节级 5W1H 总结。
- 主要工程取舍和亮点。
- 已知限制：YouTube 验证码、代理配置、免费 API 限流。

## 13. 目录结构

```text
.
├── src/
│   ├── worker.ts
│   ├── app.ts
│   ├── routes/
│   │   ├── generate.ts
│   │   ├── summarize.ts
│   │   └── health.ts
│   ├── services/
│   │   ├── gemini.ts
│   │   ├── youtube.ts
│   │   ├── transcript.ts
│   │   ├── context-store.ts
│   │   ├── section-parser.ts
│   │   ├── proxy-client.ts
│   │   ├── rate-limit.ts
│   │   ├── observability.ts
│   │   ├── replay-store.ts
│   │   └── evaluation.ts
│   ├── prompts/
│   │   ├── article.ts
│   │   └── five-w-one-h.ts
│   ├── fixtures/
│   │   └── xRh2sVcNXQ8.ts
│   ├── schemas/
│   │   └── five-w-one-h.ts
│   ├── utils/
│   │   ├── ndjson.ts
│   │   ├── ids.ts
│   │   └── sanitize.ts
│   └── public/
│       ├── index.html
│       ├── app.ts
│       └── styles.css
├── eval_cases/
│   └── sample_xRh2sVcNXQ8.json
├── migrations/
│   └── 0001_init.sql
├── test/
│   ├── youtube.test.ts
│   ├── section-parser.test.ts
│   ├── ndjson.test.ts
│   └── five-w-one-h.test.ts
├── package.json
├── tsconfig.json
├── vite.config.ts
├── wrangler.toml
├── README.md
├── question.md
└── plan.md
```

## 14. 数据模型

### D1 schema

```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  youtube_url TEXT NOT NULL,
  status TEXT NOT NULL,
  transcript_source TEXT NOT NULL,
  generation_request TEXT,
  title TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT
);

CREATE TABLE sections (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  transcript_excerpt TEXT,
  FOREIGN KEY(job_id) REFERENCES jobs(id)
);

CREATE TABLE summaries (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  who TEXT NOT NULL,
  what TEXT NOT NULL,
  when_text TEXT NOT NULL,
  where_text TEXT NOT NULL,
  why TEXT NOT NULL,
  how TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(job_id, section_id)
);

CREATE INDEX idx_sections_job ON sections(job_id, idx);
CREATE INDEX idx_summaries_section ON summaries(job_id, section_id);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE eval_runs (
  id TEXT PRIMARY KEY,
  prompt_version TEXT NOT NULL,
  model TEXT NOT NULL,
  score_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

KV keys:

- `transcript:{videoId}:{lang}`
- `article:{jobId}:markdown`
- `context:{jobId}:compact`
- `replay:{jobId}`
- `rate:{ip}:{hour}`

## 15. API 设计

### `POST /api/generate`

请求：

```json
{
  "youtubeUrl": "https://www.youtube.com/watch?v=xRh2sVcNXQ8",
  "generationRequest": "写给 AI 产品经理，风格像深度商业杂志"
}
```

响应：

- `Content-Type: application/x-ndjson; charset=utf-8`
- 流式事件：

```json
{"type":"job","jobId":"job_..."}
{"type":"status","message":"字幕已获取","source":"youtube"}
{"type":"delta","text":"# 对话安德森..."}
{"type":"sections","sections":[{"id":"sec_...","title":"智能经济：收入爆发与成本塌陷"}]}
{"type":"done","jobId":"job_..."}
```

### `POST /api/sections/:sectionId/5w1h`

请求：

```json
{
  "jobId": "job_..."
}
```

注意：前端不得传文章全文。

响应：

```json
{
  "who": "Mark",
  "what": "...",
  "when": "...",
  "where": "...",
  "why": "...",
  "how": "..."
}
```

### `GET /api/health`

返回 Worker、D1、KV 基础状态。

## 16. 实施任务

### Task 1: 初始化 Worker 项目

**Files:**

- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vite.config.ts`
- Create: `wrangler.toml`
- Create: `src/worker.ts`
- Create: `src/app.ts`

**Steps:**

1. 初始化 TypeScript + Wrangler + Vite。
2. 安装 `hono`, `zod`, `marked` 或轻量 markdown parser, `sanitize-html` 的 Worker 兼容替代。
3. 创建 Hono app。
4. 实现 `GET /api/health`。
5. 本地运行 `npm run dev`。

**Acceptance:**

- `curl http://localhost:8787/api/health` 返回 JSON。
- `npm run typecheck` 通过。

### Task 2: 写入真实题面和 README 骨架

**Files:**

- Modify: `question.md`
- Create: `README.md`

**Steps:**

1. 确认 `question.md` 是真实题面。
2. README 添加项目介绍、运行方式、部署占位、技术亮点占位。
3. 标注必须配置 `GEMINI_API_KEY`。

**Acceptance:**

- README 能让评审理解项目目标。

### Task 3: D1/KV 绑定和迁移

**Files:**

- Create: `migrations/0001_init.sql`
- Modify: `wrangler.toml`
- Create: `src/services/context-store.ts`

**Steps:**

1. 创建 jobs/sections/summaries schema。
2. 定义 `Env` 类型。
3. 实现 job 创建、section 保存、summary 缓存读取。
4. 实现 KV transcript/article/context 读写。

**Acceptance:**

- 本地 D1 migration 成功。
- 单元测试能写入并读取 job。

### Task 4: YouTube 字幕抓取和 fixture

**Files:**

- Create: `src/services/youtube.ts`
- Create: `src/services/transcript.ts`
- Create: `src/fixtures/xRh2sVcNXQ8.ts`
- Test: `test/youtube.test.ts`

**Steps:**

1. 实现 `parseVideoId(url)`。
2. 实现字幕 track 发现逻辑。
3. 实现 timedtext XML/JSON 字幕解析。
4. 实现语言优先级。
5. 加入示例视频 fixture。
6. 抓取失败时返回 fixture 或明确错误。

**Acceptance:**

- 示例 URL 必定返回字幕。
- 非 YouTube URL 返回 400。

### Task 5: Gemini 流式客户端

**Files:**

- Create: `src/services/gemini.ts`
- Create: `src/prompts/article.ts`
- Create: `src/utils/ndjson.ts`
- Test: `test/ndjson.test.ts`

**Steps:**

1. 实现 Gemini REST stream 调用。
2. 解析 Gemini SSE/chunk。
3. 转换为内部 delta。
4. 处理超时、限流、错误脱敏。
5. 编写主文章 prompt。

**Acceptance:**

- mock Gemini stream 能转成 NDJSON delta。
- API key 不会出现在任何前端响应中。

### Task 6: 主生成接口

**Files:**

- Create: `src/routes/generate.ts`
- Modify: `src/app.ts`
- Create: `src/services/section-parser.ts`
- Test: `test/section-parser.test.ts`

**Steps:**

1. 实现 `POST /api/generate`。
2. 获取字幕并创建 job。
3. 调用 Gemini 并流式返回 NDJSON。
4. 聚合完整 Markdown。
5. 完成后解析 `##` 章节并保存。
6. 保存 compact context 给 5W1H 使用。

**Acceptance:**

- 浏览器能看到实时输出。
- 生成完成后 D1 有 sections。

### Task 7: 5W1H 总结接口

**Files:**

- Create: `src/routes/summarize.ts`
- Create: `src/prompts/five-w-one-h.ts`
- Create: `src/schemas/five-w-one-h.ts`
- Test: `test/five-w-one-h.test.ts`

**Steps:**

1. 实现 `POST /api/sections/:sectionId/5w1h`。
2. 只接受 `jobId`，拒绝 article/transcript 字段。
3. 从 D1/KV 加载服务端上下文。
4. 调 Gemini JSON 输出。
5. Zod 校验并缓存 summary。

**Acceptance:**

- 前端只传 `jobId` 也能得到总结。
- 重复点击命中缓存。

### Task 8: 前端基础交互

**Files:**

- Create: `src/public/index.html`
- Create: `src/public/app.ts`
- Create: `src/public/styles.css`

**Steps:**

1. 创建输入表单。
2. 默认填入示例 URL。
3. 实现 fetch streaming reader。
4. 实时渲染 Markdown HTML。
5. 渲染章节按钮和 5W1H 卡片。

**Acceptance:**

- 一键生成示例文章。
- 流式输出肉眼可见。
- 5W1H 点击后固定格式展示。

### Task 9: 未来感动态视差杂志风格

**Files:**

- Modify: `src/public/styles.css`
- Modify: `src/public/app.ts`

**Steps:**

1. 添加深色网格背景。
2. 添加轻量视差层。
3. 设计杂志文章排版。
4. 适配移动端。
5. 支持 `prefers-reduced-motion`。

**Acceptance:**

- 桌面和移动端无文字重叠。
- 动画不影响阅读和输入。

### Task 10: 代理可选增强

**Files:**

- Create: `src/services/proxy-client.ts`
- Modify: `src/services/youtube.ts`
- Modify: `README.md`

**Steps:**

1. 定义代理接口。
2. 实现 Webshare HTTP CONNECT over TCP socket 的最小路径。
3. 通过 env 开关启用。
4. 失败时自动回退 fixture。
5. README 说明限制。

**Acceptance:**

- 未配置代理时不影响主流程。
- 配置代理时字幕抓取可走 proxy path。

### Task 11: 可观测、回放和评估

**Files:**

- Create: `src/services/observability.ts`
- Create: `src/services/replay-store.ts`
- Create: `src/services/evaluation.ts`
- Create: `eval_cases/sample_xRh2sVcNXQ8.json`
- Modify: `migrations/0001_init.sql`
- Modify: `src/routes/generate.ts`
- Modify: `src/routes/summarize.ts`

**Steps:**

1. 添加 `events` 和 `eval_runs` 表。
2. 在字幕、Gemini、存储、5W1H 阶段写事件。
3. 保存 replay 包：输入、prompt version、模型、字幕 hash、文章 markdown、章节索引。
4. 添加 `npm run eval`，对 fixture 生成结果做规则评估。
5. README 说明如何回放和如何评估质量。

**Acceptance:**

- 管理员能按 `jobId` 查看事件流。
- 示例 eval case 能输出覆盖率/幻觉风险/格式分。

### Task 12: 限流、错误体验和安全

**Files:**

- Create: `src/services/rate-limit.ts`
- Create: `src/utils/sanitize.ts`
- Modify: `src/routes/generate.ts`
- Modify: `src/routes/summarize.ts`

**Steps:**

1. 实现 IP 限流。
2. 限制输入长度。
3. 消毒 Markdown HTML。
4. 错误响应统一格式。
5. 添加前端错误提示。

**Acceptance:**

- 超限请求返回 429。
- 恶意 HTML 不会执行脚本。

### Task 13: 商业化扩展说明

**Files:**

- Modify: `README.md`
- Modify: `plan.md`

**Steps:**

1. README 添加“为什么 MVP 不把主生成放入队列”。
2. README 添加“商业化如何引入 Queues/Workflows/Durable Objects”。
3. README 添加免费/付费服务边界。
4. README 添加资源保护和限流说明。

**Acceptance:**

- 评审能看出当前方案不是架构短视，而是按题目目标做的最小高质量闭环。

### Task 14: 测试、部署和提交物

**Files:**

- Modify: `README.md`
- Modify: `package.json`
- Modify: `wrangler.toml`

**Steps:**

1. 添加 `npm run test`, `typecheck`, `deploy`。
2. 本地完整跑通示例视频。
3. 配置 Cloudflare secret。
4. 部署 Worker。
5. README 填入 GitHub 仓库地址和公开 URL。

**Acceptance:**

- GitHub 仓库可打开。
- 公开 URL 可访问。
- README 覆盖题目要求的五个说明点。

## 17. 质量验收清单

- [ ] 代码使用 Node.js / TypeScript。
- [ ] 部署目标是 Cloudflare Worker。
- [ ] 公开 URL 可访问。
- [ ] 用户能输入 YouTube 链接。
- [ ] 示例视频可一键生成。
- [ ] YouTube 字幕失败时有 fixture 兜底。
- [ ] Gemini API key 仅在 Worker secret 中。
- [ ] 主文章流式输出。
- [ ] 文章按章节组织。
- [ ] HTML 排版清晰。
- [ ] 可选自然语言要求能影响输出。
- [ ] 每章有 `[5W1H]`。
- [ ] 5W1H 前端不提交全文。
- [ ] 5W1H 返回结构化固定格式。
- [ ] README 说明字幕、Gemini streaming、用户要求、5W1H、工程取舍。
- [ ] 有基本测试和 typecheck。
- [ ] 有限流和错误兜底。
- [ ] 有事件记录、回放设计和基础 eval case。
- [ ] README 解释免费/付费服务边界。
- [ ] README 解释为什么主生成不走队列，以及商业化如何升级到 Queues/Workflows/DO。

## 18. 参考资料

- Gemini API key: https://aistudio.google.com/api-keys
- Gemini GenerateContent / streamGenerateContent: https://ai.google.dev/api/generate-content
- Google Gen AI TypeScript SDK: https://googleapis.github.io/js-genai/
- Cloudflare Workers TCP sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- Cloudflare Workers Streams: https://developers.cloudflare.com/workers/runtime-apis/streams/
- Cloudflare storage options: https://developers.cloudflare.com/workers/platform/storage-options/
