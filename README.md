# YouTube 字幕中文文章生成器

GitHub 仓库地址：`TODO: https://github.com/<owner>/<repo>`

部署公开 URL：`TODO: https://youtube-transcript-article-worker.<account>.workers.dev`

这是一个 Cloudflare Worker 上的 Node.js / TypeScript 应用：输入 YouTube 视频链接，获取字幕，经过 Gemini 流式生成中文文章，页面实时渲染 HTML，并支持章节级 5W1H 总结。当前默认本地使用 mock Gemini 和内置示例字幕，避免 CI 和本地开发触达真实 YouTube/Gemini。

## 技术栈

- Cloudflare Workers + Hono
- Preact + Vite + TypeScript
- D1：jobs、sections、summaries、events
- KV：partial/final article、rate limit counters
- Gemini REST streaming：生产主链路，不把 SDK 打进前端或默认 Worker bundle

## 本地运行

```bash
npm install
npx wrangler d1 migrations apply youtube_transcript_article_worker --local
npm run dev
```

一键启动：

```bash
npm run start:local
```

打开 `http://localhost:8787`。默认 `GEMINI_MODE=mock`，可本地 bypass 真实 Gemini key 限制完成完整演示。

核心检查：

```bash
npm run test
npm run eval
npm run typecheck
npm run build
```

## YouTube 字幕获取和处理

生产默认建议使用 `auto` 高可用字幕链路。用户不需要理解每个底层 provider；系统会按成本和真实性逐层升级，优先拿原始字幕，最后才使用 Gemini 视频理解兜底。

- `auto`：高可用模式。内部依次尝试 `direct_public -> proxy_public -> browser_authenticated -> video_understanding`。
- `fixture`：显式使用内置示例视频 `xRh2sVcNXQ8` 字幕，UI 会标注来源，不静默冒充真实字幕。
- `direct`：兼容/调试模式。先尝试 `timedtext?type=list`，再解析 watch 页面 `captionTracks`，最后尝试 Innertube player API，支持公开人工字幕和公开 ASR 自动字幕。
- `proxy`：兼容/调试模式。通过 Webshare + Cloudflare TCP sockets 走 HTTP CONNECT 抓取公开 watch/caption/Innertube player 地址；未配置时明确返回 `proxy_unavailable`。
- `video_understanding`：当公开字幕链路返回 `no_caption`、验证码/风控、代理失败或解析失败等可降级错误时，改用 Gemini YouTube URL 视频理解生成文章。页面和存储 source 会标注 `video_understanding:gemini:youtube_url_video_understanding:gemini_api:unknown`，这不是原始字幕转写。

`auto` 的升级规则：

1. `direct_public`：Worker 直连公开视频字幕，最低成本，成功后立即返回。
2. `proxy_public`：Webshare/ISP 代理路径，解决 Cloudflare 出口 IP、地区或验证码风控；不解决登录态权限。
3. `browser_authenticated`：Cloudflare Browser Run + Playwright，使用服务专用测试账号的 storage state，处理登录后才暴露字幕轨道的场景。
4. `video_understanding`：Gemini YouTube URL 理解，最后兜底，严格标注为非原始字幕。

解析后字幕统一成 segment 列表和纯文本，并产出结构化 `sourceAudit`。审计模型第一层区分 `transcript` 和 `video_understanding`；字幕来源再区分 `timedtext_list`、`watch_caption_tracks`、`innertube_player`、`browser_caption_tracks`、`browser_network_timedtext`、`known_fixture` 和 `cache`；传输路径区分 `direct_fetch`、`webshare_proxy`、`cloudflare_browser_run`、`local_fixture`、`kv_cache` 和 `gemini_api`。UI 会展示内容来源、字幕方法、传输路径、是否原始字幕、语言、片段数、字符数和降级原因。

公开抓取边界：

- 支持公开可访问且 YouTube 暴露字幕轨道的视频。
- 默认公开链路不使用用户账号、用户 Cookie 或用户密码。
- `browser_authenticated` 只使用服务专用测试账号的预登录 storage state。不要接收或保存终端用户账号密码。
- `login_required` 表示该视频需要账号验证；`auto` 会在 browser provider 启用且已配置会话时尝试登录态字幕链路。
- `no_caption` 表示该视频没有公开字幕轨道；验证码/风控、代理失败或解析失败表示当前公开字幕链路不可用。这些情况可以走 Gemini YouTube URL 视频理解兜底，但输出必须标注来源，不能冒充字幕提取结果。
- Webshare 只解决出口 IP 风控、验证码或区域网络不稳定，不绕过账号权限。
- fixture 只用于显式演示，不能冒充真实字幕。

## 登录态浏览器 provider

浏览器 provider 使用 Cloudflare Browser Run 和 Cloudflare 的 Playwright fork。Wrangler 配置需要：

```toml
compatibility_flags = ["nodejs_compat"]

[browser]
binding = "MYBROWSER"
```

生产启用：

```bash
wrangler secret put YOUTUBE_BROWSER_STORAGE_STATE_JSON
wrangler deploy --keep-vars --var BROWSER_PROVIDER_ENABLED:true --var BROWSER_MAX_DURATION_MS:45000
```

`YOUTUBE_BROWSER_STORAGE_STATE_JSON` 是 Playwright `storageState` JSON，由管理员用服务专用测试账号在本地人工登录后导出。服务不会接收用户账号密码，也不会把 cookie/storage state 返回前端或写日志。

手动 smoke 流程：

1. 使用测试账号在本地 Playwright/Chrome 登录 YouTube。
2. 导出 Playwright storage state JSON。
3. 写入 `YOUTUBE_BROWSER_STORAGE_STATE_JSON` secret。
4. 将 `BROWSER_PROVIDER_ENABLED` 设置为 `true` 并部署。
5. 打开 Console 系统状态，确认 `浏览器` 和 `浏览器会话` 都显示 configured/ready。
6. 用需要登录后才能看到字幕的视频测试 `auto`。

浏览器 provider 的最短路径是：打开 watch 页，解析 `ytInitialPlayerResponse`，监听 `youtubei/v1/player` 和 `timedtext` 响应；一旦拿到字幕 `baseUrl` 或 payload 就解析并关闭浏览器。

## Gemini 流式输出

生产设计使用 Gemini REST `streamGenerateContent`，Worker 保存 `GEMINI_API_KEYS` secret，前端永远拿不到 key。`GEMINI_API_KEYS` 必须是 JSON 字符串数组，即使只有一个 key 也按数组配置：

```json
["AIza...primary"]
```

Worker 会在 `429`、`503` 或 `5xx` 时自动把当前 key 放入短期冷却，并尝试下一个 key。冷却标记只保存 key hash，不保存原始 key。

当字幕抓取成功时，Gemini 只接收规范化后的字幕文本。当字幕抓取失败且属于可降级的公开视频字幕不可用场景时，Worker 调用 Gemini 的 YouTube URL 视频理解能力，将公开视频 URL 作为输入生成文章，并在 source 中保留原失败原因和 fallback 标记。

本地 `wrangler dev` 如果 shell 里存在 `HTTP_PROXY`、`HTTPS_PROXY` 或 `ALL_PROXY`，会影响 workerd 的网络层。测试 Webshare/ISP 代理时建议这样启动：

```bash
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy npm run dev
```

默认本地：

```toml
GEMINI_MODE = "mock"
```

真实 Gemini 手动 smoke：

```bash
wrangler secret put GEMINI_API_KEYS
# 将 wrangler.toml 或部署环境变量 GEMINI_MODE 设置为 real
npm run deploy:real
```

如果只想部署 mock 演示，可使用 `npm run deploy`。真实 Gemini 生产部署使用 `npm run deploy:real`，它会通过 `--var GEMINI_MODE:real` 覆盖默认 mock 变量，并用 `--keep-vars` 保留已经上传的 Worker secrets。

流式协议是 NDJSON。每条事件包含：

```json
{"jobId":"job_...","seq":1,"type":"delta","payload":{"text":"..."}}
```

前端使用 `fetch().body.getReader()` 读取，实时更新文章，并把 `jobId`、`lastSeq`、`partialMarkdown` 保存到 localStorage。服务端也将 events 写入 D1、partial/final markdown 写入 KV，刷新后可通过 snapshot 恢复。

## 用户生成要求

用户自然语言要求不会直接进入主生成 prompt。系统先做确定性安全预检，再映射到四类约束：

- 任务类型
- 输出风格
- 目标受众
- 约束条件

高风险注入类要求会进入 `rejectedRequests`，不会进入主文章生成约束。

## 章节级 5W1H

主文章生成完成后，服务端解析 Markdown `##` 章节并生成稳定 `sectionId`。前端点击 `[5W1H]` 时只发送：

```json
{"jobId":"job_..."}
```

接口路径携带 `sectionId`：

```http
POST /api/sections/:sectionId/5w1h
```

如果请求体包含 `articleMarkdown`、`fullArticle`、`transcript`、`sectionMarkdown` 等全文/正文字段，接口会直接返回 400。服务端从 D1/KV 读取整篇文章和当前章节上下文，再生成固定 Who / What / When / Where / Why / How JSON。

## 主要工程取舍

- 单 Worker 是题目约束和流式体验下的 MVP 最优路径，不是架构能力不足。
- 主文章生成不进队列，确保用户实时看到输出。
- D1 存结构化 job/events/sections/summaries，KV 存大文本和限流计数。
- 默认 CI 不调用真实 Gemini/YouTube，避免额度、风控和网络波动。
- Markdown 渲染前先转义 HTML，只允许极小的安全标签集合。
- 管理接口 `/api/admin/*` 使用 `ADMIN_TOKEN` 保护。

## 免费/付费边界

- Cloudflare Workers、D1、KV、Queues 都可从免费额度开始，但公开站点必须限流。
- Gemini AI Studio API key 可从 [AI Studio](https://aistudio.google.com/api-keys) 获取；免费层有额度限制。
- Webshare 代理为可选增强，用于公开视频的 YouTube 验证码/风控场景；未配置不影响直连和示例字幕演示。
- R2、Turnstile、Durable Objects、Workflows 是商业化升级项，不是默认部署依赖。

## Cloudflare 资源创建

查看命令：

```bash
bash scripts/setup-cloudflare-resources.sh
```

典型流程：

```bash
wrangler d1 create youtube_transcript_article_worker
wrangler kv namespace create youtube_transcript_article_kv
wrangler queues create youtube-transcript-article-side-tasks
wrangler d1 migrations apply youtube_transcript_article_worker --remote

wrangler secret put GEMINI_API_KEYS
wrangler secret put ADMIN_TOKEN

# 可选 Webshare
wrangler secret put WEBSHARE_PROXY_HOST
wrangler secret put WEBSHARE_PROXY_PORT
wrangler secret put WEBSHARE_USERNAME
wrangler secret put WEBSHARE_PASSWORD

npm run deploy
```

部署前需要把 Cloudflare 返回的真实 `database_id` 和 KV namespace `id` 写入 `wrangler.toml`。
