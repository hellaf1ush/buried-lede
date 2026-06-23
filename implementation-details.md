# Implementation Details: YouTube Transcript Article Worker

本文档是 `plan.md` 的执行层补充，目标是防止实现漂移。`plan.md` 负责解释为什么这样选型；本文负责说明如何落地、模块边界、伪代码、边界 case、验收标准和铁律。

## 0. 铁律

1. **不能偏离题目硬要求**
   - 必须是 Node.js / TypeScript。
   - 必须部署到 Cloudflare Worker。
   - 必须提供公开访问 URL。
   - 必须调用 Gemini AI Studio API。
   - 主文章必须流式输出。
   - 用户必须能输入 YouTube 链接。
   - 必须有硬编码字幕 fixture 保底。
   - 5W1H 必须基于服务端保存的生成上下文，前端不得重新提交整篇文章内容。

2. **不能把密钥下发前端**
   - `GEMINI_API_KEY`、Webshare 凭证、`ADMIN_TOKEN` 全部只存在 Worker secrets。
   - 前端只能看到能力状态，例如 `proxyAvailable: true/false`。

3. **不能静默伪装数据来源**
   - 直连字幕、代理字幕、fixture 字幕必须在 UI 上明确标注。
   - 直连失败后不能偷偷切 fixture 并假装成功抓取。

4. **主生成不进队列**
   - 主文章生成必须保持实时 streaming。
   - Queues 只做旁路：events flush、replay persist、eval run、transcript prefetch、summary warmup。

5. **前端 5W1H 请求只传标识**
   - 允许：`{ jobId, sectionId }`
   - 禁止：`articleMarkdown`, `fullArticle`, `transcript`, `sectionMarkdown`

6. **LLM 输出永远不可信**
   - 主文章 Markdown 渲染前必须 sanitize。
   - 5W1H JSON 必须 Zod 校验。
   - 用户自然语言要求必须先 normalized，再进入主生成。

7. **外部服务不能进入默认 CI**
   - 默认测试使用 fixture transcript + mock Gemini stream。
   - 真实 YouTube / Gemini / Webshare 只做手动 smoke。

8. **实现优先级**
   - 先保证：公开页面 -> fixture 生成 -> Gemini 流式 -> Markdown 渲染 -> section -> 5W1H。
   - 再做：真实 YouTube 字幕 -> D1/KV -> Queue 旁路 -> eval -> proxy。

## 1. 最终架构切面

```mermaid
flowchart LR
  UI["Preact UI"] --> GEN["POST /api/generate"]
  GEN --> REQ["Requirement Normalizer"]
  GEN --> CAP["Caption Resolver"]
  CAP --> YTA["Direct YouTube timedtext"]
  CAP --> PROXY["Webshare via TCP sockets"]
  CAP --> FIX["Fixture transcript"]
  GEN --> GEM["Gemini REST stream"]
  GEM --> STREAM["NDJSON session stream"]
  STREAM --> UI
  GEN --> D1["D1 jobs/sections/summaries/events"]
  GEN --> KV["KV transcript/article/context/replay/rate"]
  GEN --> Q["Queues side tasks"]
  UI --> FIVE["POST /api/sections/:id/5w1h"]
  FIVE --> D1
  FIVE --> KV
  FIVE --> GEM
```

核心链路：

1. 前端加载能力：`GET /api/capabilities`。
2. 用户提交 URL、字幕模式、自然语言要求。
3. Worker 先 normalized 用户要求。
4. Worker 获取字幕：直连、代理、fixture。
5. Worker 创建 job，返回第一条 NDJSON `job` 事件。
6. Worker 调 Gemini REST streaming，转成会话化 NDJSON。
7. Worker 逐段保存 partial checkpoint。
8. 生成完成后解析章节，保存 D1 sections。
9. 前端渲染章节标题旁 `[5W1H]`。
10. 点击 5W1H 时，只提交 `jobId + sectionId`。

## 2. 目录与模块职责

```text
src/
  worker.ts                 # Worker entry
  app.ts                    # Hono app wiring
  env.ts                    # Env typings
  routes/
    health.ts               # health/capabilities
    generate.ts             # main streaming endpoint
    summarize.ts            # 5W1H endpoint
    jobs.ts                 # snapshot/replay read APIs
    admin.ts                # protected events/replay/eval APIs
  services/
    requirement-normalizer.ts
    youtube.ts
    transcript.ts
    proxy-client.ts
    gemini-rest.ts
    gemini-sdk-adapter.ts
    context-store.ts
    section-parser.ts
    queue.ts
    rate-limit.ts
    observability.ts
    replay-store.ts
    evaluation.ts
  prompts/
    article.ts
    requirement-normalizer.ts
    five-w-one-h.ts
    judge.ts
  schemas/
    generation-requirements.ts
    five-w-one-h.ts
    stream-event.ts
  utils/
    ids.ts
    ndjson.ts
    sanitize.ts
    errors.ts
    timeouts.ts
  public/
    index.html
    app.tsx
    styles.css
fixtures/
  xRh2sVcNXQ8.ts
migrations/
  0001_init.sql
eval_cases/
  sample_xRh2sVcNXQ8.json
test/
```

模块边界：

- `routes/*` 只做 HTTP 入参、出参、错误映射，不写业务细节。
- `services/*` 负责可测试业务逻辑。
- `prompts/*` 只负责 prompt 字符串和 prompt version。
- `schemas/*` 只负责 Zod schema。
- `public/*` 不知道 Gemini key、Webshare 凭证、D1/KV 细节。

## 3. 数据模型细化

### D1

`jobs`

- `id`
- `video_id`
- `youtube_url`
- `status`: `queued | running | partial | completed | failed | cancelled`
- `caption_mode`: `auto | direct | proxy | fixture`
- `transcript_source`: `youtube_direct | youtube_proxy | fixture`
- `generation_request`
- `normalized_requirements_json`
- `title`
- `prompt_version`
- `model`
- `created_at`
- `completed_at`
- `error_code`
- `error_message`

`sections`

- `id`
- `job_id`
- `idx`
- `title`
- `level`
- `markdown`
- `start_offset`
- `end_offset`
- `transcript_excerpt`
- `section_source`: `markdown_heading | fallback_split`

`summaries`

- `id`
- `job_id`
- `section_id`
- `who`
- `what`
- `when_text`
- `where_text`
- `why`
- `how`
- `model`
- `prompt_version`
- `created_at`

`events`

- `id`
- `job_id`
- `seq`
- `type`
- `payload_json`
- `created_at`

`eval_runs`

- `id`
- `prompt_version`
- `model`
- `case_id`
- `score_json`
- `created_at`

### KV

- `transcript:{videoId}:{source}:{lang}` -> normalized transcript JSON
- `article:{jobId}:partial` -> partial markdown checkpoint
- `article:{jobId}:markdown` -> final markdown
- `context:{jobId}:compact` -> compact server context
- `replay:{jobId}` -> replay package
- `rate:{bucket}:{hash}` -> rate limit counters

TTL:

- transcript: 7 days
- partial article: 24 hours
- final article: 72 hours for public demo
- replay: 72 hours for public demo
- rate: 1-24 hours by bucket

## 4. API 细化

### `GET /api/capabilities`

Purpose: 前端展示可用能力。

Response:

```json
{
  "proxyAvailable": true,
  "queueEnabled": true,
  "fixtureAvailable": true,
  "models": {
    "article": "gemini-2.5-flash",
    "summary": "gemini-2.5-flash"
  }
}
```

Boundary:

- 不返回任何 secret。
- 代理可用只代表 secrets 配齐，不代表代理一定健康。

### `POST /api/generate`

Request:

```json
{
  "youtubeUrl": "https://www.youtube.com/watch?v=xRh2sVcNXQ8",
  "generationRequest": "写给 AI 产品经理，风格像深度商业杂志",
  "captionMode": "auto"
}
```

Response:

- `Content-Type: application/x-ndjson; charset=utf-8`
- Events:

```json
{"jobId":"job_...","seq":1,"type":"job","payload":{"status":"running"}}
{"jobId":"job_...","seq":2,"type":"status","payload":{"stage":"transcript","source":"youtube_direct"}}
{"jobId":"job_...","seq":3,"type":"requirements","payload":{"taskType":"...","style":"..."}}
{"jobId":"job_...","seq":4,"type":"delta","payload":{"text":"..."}}
{"jobId":"job_...","seq":30,"type":"checkpoint","payload":{"chars":2000}}
{"jobId":"job_...","seq":50,"type":"sections","payload":{"sections":[...]}}
{"jobId":"job_...","seq":51,"type":"done","payload":{"status":"completed"}}
```

Boundary:

- 非 YouTube URL 返回 `invalid_url`。
- 不能在 response 中暴露 Gemini raw error stack。
- 流中断前已发出的内容要能恢复 partial。

### `GET /api/jobs/:jobId/snapshot`

Purpose: 刷新或误操作后恢复。

Response:

```json
{
  "jobId": "job_...",
  "status": "partial",
  "markdown": "...",
  "sections": [],
  "lastSeq": 31,
  "recoverable": true
}
```

Boundary:

- public demo 可允许读取最近 job snapshot。
- admin replay 仍需 `ADMIN_TOKEN`。

### `POST /api/sections/:sectionId/5w1h`

Request:

```json
{
  "jobId": "job_..."
}
```

Reject:

```json
{
  "jobId": "job_...",
  "articleMarkdown": "..."
}
```

Response:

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

Boundary:

- 如果 body 包含 `article`, `markdown`, `transcript`, `content` 等字段，返回 400。
- 如果 section 不属于 job，返回 404。
- 如果 summary 已缓存，直接返回。

## 5. 核心伪代码

### 5.1 Generate route

```ts
async function handleGenerate(c: Context<Env>) {
  const input = await parseGenerateRequest(c.req)
  await rateLimit.assertCanGenerate(c)

  const stream = new TransformStream()
  const writer = stream.writable.getWriter()
  const encoder = new TextEncoder()
  const session = createStreamSession(writer, encoder)

  c.executionCtx.waitUntil(runGeneration({ input, env: c.env, session }))

  return new Response(stream.readable, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no"
    }
  })
}

async function runGeneration({ input, env, session }) {
  let jobId: string | undefined
  let markdown = ""

  try {
    const normalized = await normalizeRequirements(input.generationRequest, env)
    const transcript = await resolveTranscript(input.youtubeUrl, input.captionMode, env)

    jobId = await contextStore.createJob({ input, normalized, transcript })
    await session.write("job", { status: "running" }, jobId)
    await session.write("requirements", normalized, jobId)
    await session.write("status", { stage: "transcript", source: transcript.source }, jobId)

    const prompt = buildArticlePrompt({ transcript, normalized })

    for await (const delta of geminiRest.streamArticle(prompt, env)) {
      markdown += delta.text
      await session.write("delta", { text: delta.text }, jobId)

      if (shouldCheckpoint(markdown)) {
        await contextStore.savePartial(jobId, markdown)
        await session.write("checkpoint", { chars: markdown.length }, jobId)
      }
    }

    const safeMarkdown = normalizeMarkdown(markdown)
    const sections = parseSections(safeMarkdown)
    await contextStore.completeJob({ jobId, markdown: safeMarkdown, sections, transcript, normalized })
    await queue.enqueueOptional("summary.warmup", { jobId, sectionId: sections[0]?.id })
    await queue.enqueueOptional("replay.persist", { jobId })
    await queue.enqueueOptional("eval.run", { jobId, caseId: "sample_xRh2sVcNXQ8" })

    await session.write("sections", { sections }, jobId)
    await session.write("done", { status: "completed" }, jobId)
  } catch (error) {
    const appError = toAppError(error)
    if (jobId) await contextStore.failOrPartial(jobId, appError, markdown)
    await session.write("error", appError.toPublicJSON(), jobId)
  } finally {
    await session.close()
  }
}
```

Important:

- `runGeneration` must not throw past `finally`.
- `writer.close()` must happen exactly once.
- If `createJob` fails before `jobId`, stream still returns structured error.
- Do not enqueue side tasks before final markdown is saved.

### 5.2 Requirement normalizer

```ts
async function normalizeRequirements(raw: string | undefined, env: Env): Promise<GenerationRequirements> {
  const cleaned = deterministicClean(raw ?? "")
  const precheck = detectInjection(cleaned)

  if (!cleaned) return defaultRequirements()

  if (precheck.riskLevel === "high") {
    return {
      ...defaultRequirements(),
      rejectedRequests: precheck.rejected,
      riskLevel: "high"
    }
  }

  try {
    const json = await geminiRest.generateJson({
      prompt: buildRequirementPrompt(cleaned, precheck),
      schema: GenerationRequirementsSchema
    })
    return GenerationRequirementsSchema.parse(json)
  } catch {
    return localRuleBasedRequirements(cleaned, precheck)
  }
}
```

Boundary:

- Raw user requirement never goes directly into article prompt.
- High-risk injected text is kept only in `rejectedRequests`, not in constraints.
- If normalizer fails, generation should still proceed with safe defaults.

### 5.3 Transcript resolver

```ts
async function resolveTranscript(url: string, mode: CaptionMode, env: Env): Promise<TranscriptResult> {
  const videoId = parseVideoId(url)
  if (!videoId) throw new AppError("invalid_url")

  if (mode === "fixture") return fixtureTranscript(videoId)

  if (mode === "direct" || mode === "auto") {
    try {
      return await getCachedOrFetchDirect(videoId, env)
    } catch (error) {
      if (mode === "direct") throw classifyCaptionError(error)
      if (!isProxyWorthy(error)) throw classifyCaptionError(error)
    }
  }

  if (mode === "proxy" || mode === "auto") {
    if (!proxyClient.available(env)) {
      if (mode === "proxy") throw new AppError("proxy_unavailable")
    } else {
      try {
        return await getCachedOrFetchViaProxy(videoId, env)
      } catch (error) {
        if (mode === "proxy") throw classifyCaptionError(error)
      }
    }
  }

  if (isKnownFixture(videoId)) return fixtureTranscript(videoId, { explicitFallback: true })
  throw new AppError("captcha_or_blocked")
}
```

Boundary:

- `auto` can fallback to fixture only for known demo video, and UI must mark it.
- `proxy` mode must not be selectable if `proxyAvailable=false`.
- Caption text must be normalized: strip timestamps only after preserving rough segment metadata.

### 5.4 Gemini REST stream parser

```ts
async function* streamArticle(prompt: ArticlePrompt, env: Env): AsyncGenerator<{ text: string }> {
  const response = await fetch(geminiStreamUrl(env), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify(prompt.body),
    signal: timeoutSignal(120_000)
  })

  if (!response.ok) throw await geminiError(response)
  if (!response.body) throw new AppError("gemini_empty_stream")

  for await (const event of parseGeminiStream(response.body)) {
    const text = extractTextDelta(event)
    if (text) yield { text }
  }
}
```

Boundary:

- No raw Gemini error stack in public response.
- First token timeout should produce `gemini_timeout_first_token`.
- 429 should map to `gemini_rate_limited`.
- Retry at most once for transient network/5xx.

### 5.5 Section parser

```ts
function parseSections(markdown: string): SectionDraft[] {
  const headings = findMarkdownHeadings(markdown, { level: 2 })

  if (headings.length === 0) {
    return fallbackSplitByParagraphs(markdown)
  }

  const sections = headings.map((heading, index) => {
    const start = heading.offset
    const end = headings[index + 1]?.offset ?? markdown.length
    const body = markdown.slice(start, end).trim()
    return {
      id: sectionId(index, heading.title),
      idx: index,
      title: heading.title,
      level: heading.level,
      markdown: body,
      startOffset: start,
      endOffset: end,
      sectionSource: "markdown_heading"
    }
  })

  return mergeTooShortSections(sections)
}
```

Boundary:

- Do not rely on LLM-generated anchors.
- If headings are malformed, fallback and record event.
- Section IDs must be stable for same title/order within same job.

### 5.6 5W1H

```ts
async function handleFiveWOneH(c: Context<Env>) {
  const { jobId } = await parseStrictBody(c.req, ["jobId"])
  const sectionId = c.req.param("sectionId")
  await rateLimit.assertCanSummarize(c)

  const cached = await contextStore.getSummary(jobId, sectionId)
  if (cached) return c.json(cached)

  const context = await contextStore.getSummaryContext(jobId, sectionId)
  if (!context) throw new AppError("section_not_found")

  const rawJson = await geminiRest.generateJson({
    prompt: buildFiveWOneHPrompt(context),
    schema: FiveWOneHSchema
  })

  const summary = FiveWOneHSchema.parse(rawJson)
  await contextStore.saveSummary(jobId, sectionId, summary)
  return c.json(summary)
}
```

Boundary:

- Reject request body with article/transcript/markdown fields.
- If JSON parse fails, retry once with repair prompt.
- Return fixed field names only.

## 6. Frontend implementation details

### State machine

```ts
type AppState =
  | { status: "idle" }
  | { status: "preparing"; jobId?: string }
  | { status: "streaming"; jobId: string; markdown: string; lastSeq: number }
  | { status: "partial"; jobId: string; markdown: string; error: AppErrorView }
  | { status: "completed"; jobId: string; markdown: string; sections: Section[] }
  | { status: "failed"; error: AppErrorView }
```

### Components

- `App`
- `InputPanel`
- `CapabilityBar`
- `GenerationStatus`
- `ArticleStream`
- `SectionNavigator`
- `FiveWOneHPanel`
- `ErrorRecoveryPanel`
- `HistoryDrawer`

### Streaming parser

```ts
async function readNdjsonStream(response: Response, onEvent: (event: StreamEvent) => void) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""

    for (const line of lines) {
      if (!line.trim()) continue
      onEvent(StreamEventSchema.parse(JSON.parse(line)))
    }
  }
}
```

### Rendering rules

- Buffer delta for 50-100ms before state update.
- Article component renders sanitized Markdown.
- Do not re-render entire app on every delta.
- Use CSS variables for parallax, not React state per mouse event.
- Persist `{ jobId, lastSeq, partialMarkdown }` to localStorage.

## 7. Boundary cases checklist

### Input

- Empty URL.
- Non-YouTube URL.
- Shorts URL.
- `youtu.be` URL.
- Playlist URL with `v`.
- URL with extra params.
- Very long generation requirement.
- Injection-like generation requirement.

### Transcript

- No captions.
- Captions only in English.
- Captions in auto-generated track.
- YouTube captcha / blocked page.
- Region limited.
- timedtext XML parse error.
- Proxy secrets absent.
- Proxy configured but connection fails.
- Fixture selected manually.

### Gemini

- API key missing.
- 401/403.
- 429 free tier limit.
- 5xx.
- Empty stream.
- First token timeout.
- Stream interrupted mid-article.
- JSON summary malformed.
- JSON summary missing fields.

### Storage

- D1 unavailable.
- KV write fails during partial checkpoint.
- KV final article write fails.
- D1 section insert fails.
- Summary unique conflict.

### Queue

- Queue binding absent.
- Queue send fails.
- Consumer fails.
- Queue disabled by env.

### Frontend

- User aborts generation.
- Browser refreshes mid-stream.
- Network disconnects.
- Duplicate generate clicks.
- 5W1H clicked before sections saved.
- Proxy mode selected while unavailable.
- Reduced motion enabled.
- Mobile viewport.

## 8. Task breakdown

### Phase 1: Project foundation

Tasks:

1. Create Worker + Hono + Preact + Vite skeleton.
2. Add `Env` typings for D1/KV/Queues/secrets.
3. Add `/api/health` and `/api/capabilities`.
4. Add README setup skeleton.

Acceptance:

- `npm run dev` serves UI and API.
- `GET /api/health` works.
- Typecheck passes.

### Phase 2: Storage and events

Tasks:

1. Create D1 migration.
2. Implement `ContextStore`.
3. Implement `ObservabilityService`.
4. Implement `ReplayStore`.

Acceptance:

- Can create job.
- Can append event.
- Can save partial and final article.
- Can fetch snapshot.

### Phase 3: Requirement normalizer

Tasks:

1. Implement deterministic precheck.
2. Implement prompt and schema.
3. Implement Gemini JSON call or mock.
4. Add fallback local parser.

Acceptance:

- Safe request becomes four tags.
- Injection text goes to `rejectedRequests`.
- Failure falls back safely.

### Phase 4: Transcript resolver

Tasks:

1. Implement `parseVideoId`.
2. Add fixture transcript.
3. Implement direct YouTube caption fetch.
4. Implement caption parse normalization.
5. Implement proxy client interface.
6. Implement capability-gated proxy path.

Acceptance:

- Demo video always produces transcript.
- Direct and fixture sources are clearly labeled.
- Proxy unavailable produces actionable error.

### Phase 5: Gemini REST streaming

Tasks:

1. Implement REST stream client.
2. Implement Gemini stream parser.
3. Implement NDJSON session writer.
4. Add SDK adapter for eval/parity only.
5. Add bundle check script.

Acceptance:

- Mock stream emits delta events.
- Public errors are sanitized.
- SDK adapter not in production bundle by default.

### Phase 6: Main generation endpoint

Tasks:

1. Wire normalizer + transcript + Gemini.
2. Emit session events with `jobId` and `seq`.
3. Save partial checkpoints.
4. Parse sections after completion.
5. Save final context.
6. Enqueue side tasks.

Acceptance:

- UI can stream article from fixture.
- Snapshot restores partial.
- D1 has sections after completion.

### Phase 7: 5W1H

Tasks:

1. Implement strict request parser.
2. Load server-side context by `jobId + sectionId`.
3. Implement JSON schema generation.
4. Cache summaries.
5. Add queue warmup for first/current section.

Acceptance:

- Request with article body is rejected.
- First click generates summary.
- Second click returns cache.

### Phase 8: Frontend product UI

Tasks:

1. Build Preact layout.
2. Add input and caption mode selector.
3. Add capability bar.
4. Add streaming article renderer.
5. Add section navigator and 5W1H panel.
6. Add error recovery panel.
7. Add local history and snapshot restore.

Acceptance:

- One-click demo works.
- Stream visibly updates.
- Errors show actions.
- Refresh can restore partial/completed job.

### Phase 9: Visual design

Tasks:

1. CSS grid/light-band background.
2. Pointer parallax via CSS variables.
3. Magazine typography.
4. Responsive mobile layout.
5. Reduced motion support.

Acceptance:

- No text overlap desktop/mobile.
- Article remains stable while background moves.
- Reduced motion disables parallax.

### Phase 10: Queue side tasks

Tasks:

1. Add queue producer.
2. Add consumer route/handler.
3. Implement `events.flush`.
4. Implement `replay.persist`.
5. Implement `summary.warmup`.
6. Implement `eval.run`.

Acceptance:

- Queue disabled does not break main flow.
- Queue enabled records side task events.

### Phase 11: Evaluation

Tasks:

1. Add eval case fixture.
2. Implement rule evaluator.
3. Implement optional LLM judge.
4. Store eval run.

Acceptance:

- `npm run eval` does not call Gemini.
- `npm run eval:judge` calls Gemini only when key exists.

### Phase 12: Security and limits

Tasks:

1. Implement rate limits.
2. Implement sanitize.
3. Protect admin APIs.
4. Add error mapping.
5. Add CORS/cache headers.

Acceptance:

- Admin APIs reject missing token.
- XSS sample is sanitized.
- Excessive requests get 429.

### Phase 13: Tests and deployment

Tasks:

1. Vitest unit tests.
2. Worker integration tests.
3. Playwright smoke.
4. Wrangler config.
5. Deployment README.

Acceptance:

- `npm run test` passes.
- `npm run typecheck` passes.
- `npm run build` passes.
- Public URL works.

## 9. Do-not-merge checklist

Do not merge if:

- Gemini key appears in frontend bundle or logs.
- 5W1H endpoint accepts article/transcript text from frontend.
- Main generation waits for full article before showing output.
- Fixture fallback is silent.
- Queue failure breaks main generation.
- Markdown is rendered without sanitize.
- Requirement raw text is directly injected into article prompt.
- Sections rely on LLM-generated IDs.
- Tests require real YouTube or Gemini by default.
- UI has no visible source/status/error state.

## 10. Implementation order

Recommended order:

1. Foundation
2. Fixture-only streaming
3. Markdown rendering and Preact UI
4. D1/KV context
5. Section parser
6. 5W1H from server context
7. Real YouTube direct captions
8. Requirement normalizer
9. Observability/replay
10. Queue side tasks
11. Proxy path
12. Eval
13. Visual polish
14. Deployment

Reason:

- Fixture-only streaming proves the hardest UX requirement early.
- Real YouTube and proxy are unstable external dependencies, so they should not block core product shape.
- 5W1H must be validated before visual polish, because it drives section data design.
