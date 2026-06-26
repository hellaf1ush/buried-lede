import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../env";
import { admitWithQueue, refreshSlot, releaseSlot } from "../services/concurrency";
import { createContextStore, makeStoredEvent } from "../services/context-store";
import { assertDailyBudget, willCallRealApi } from "../services/llm/budget";
import { generateFiveWOneH, resolveProviderName, withProviderSwitchTracker, type ProviderName, type ProviderSwitchInfo } from "../services/llm";
import { CHAPTER_FAILED_MARKER, judgeArticle, mapPool, writeFromPlan, type ResumePlan } from "../services/llm/pipeline";
import { probeCapacity } from "../services/capacity";
import { assertRateLimit } from "../services/rate-limit";
import { parseSections } from "../services/section-parser";
import { FiveWOneHSchema } from "../schemas/five-w-one-h";
import { toAppError } from "../utils/errors";
import { createStreamEventWriter } from "../utils/ndjson";

export const jobsRoutes = new Hono<{ Bindings: Env }>();

jobsRoutes.get("/jobs/:jobId/snapshot", async (c) => {
  const jobId = c.req.param("jobId");
  const snapshot = await createContextStore(c.env).getSnapshot(jobId);
  if (!snapshot) return c.json({ error: "job_not_found" }, 404);
  return c.json(snapshot);
});

// 续传 / 换 provider 重写 共用的流式核心：按 plan 跑 writeFromPlan → 落库 → 自检 → 预生成 5W1H。
// 返回与 /generate 同构的 NDJSON 流。并发准入（饱和才排队）在流内做、释放也在此。
function planStreamResponse(c: Context<{ Bindings: Env }>, jobId: string, plan: ResumePlan, resumedFrom: number): Response {
  const provider = plan.provider;
  const startSeqPromise = createContextStore(c.env).getLastSeq(jobId); // 事件序号接着排，避免主键冲突

  let slotId: string | undefined; // 提到流外：cancel（客户端断开）也能立刻释放槽位
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const startSeq = await startSeqPromise;
      const events = createStreamEventWriter(controller, jobId, startSeq);
      const contextStore = createContextStore(c.env);
      let chars = 0;
      let markdown = "";
      let lastSavedChars = 0;
      let actualProvider: ProviderName = provider;
      const switchHistory: ProviderSwitchInfo[] = [];

      const emit = async (type: Parameters<typeof events.write>[0], payload: Record<string, unknown>) => {
        const seq = events.write(type, payload);
        await contextStore.appendEvent(makeStoredEvent(jobId, seq, type, payload));
      };

      const onProviderSwitch = (info: ProviderSwitchInfo) => {
        switchHistory.push(info);
        actualProvider = info.to;
        Promise.resolve(emit("provider_switched", { ...info, actualProvider })).catch(() => undefined);
      };

      try {
        await withProviderSwitchTracker(onProviderSwitch, async () => {
        // 并发准入（饱和才排队）：续写/重写也走同一队列，公平；满了在流里推「排队中第 N 位」。
        if (willCallRealApi(provider, c.env)) {
          const admitted = await admitWithQueue(c.env, (info) => events.write("queue", info));
          if (!admitted.ok) {
            await emit("error", { code: "busy", message: "当前排队人数过多或等待超时，请稍后再试。" });
            controller.close();
            return;
          }
          slotId = admitted.slotId;
        }
        await emit("job", { status: "running", transport: "ndjson", provider, tone: plan.tone, outputLang: plan.resolvedLang, resumed: true, resumedFrom });
        await emit("requirements", plan.requirements as unknown as Record<string, unknown>);
        await emit("status", { stage: "source", sourceAudit: plan.sourceAudit ?? null, profile: plan.profileView ?? null, resumed: true });

        for await (const chunk of writeFromPlan(plan, c.env, (stage) => events.write("stage", stage), {
          onItem: async (_i, _item, p) => contextStore.saveResumePlan(jobId, p)
        })) {
          chars += chunk.length;
          markdown += chunk;
          events.write("delta", { text: chunk });
          if (chars - lastSavedChars >= 2500) {
            lastSavedChars = chars;
            await contextStore.savePartial(jobId, markdown);
            events.write("checkpoint", { chars });
            refreshSlot(c.env, slotId); // 心跳续期
          }
        }

        const sections = parseSections(markdown);
        await contextStore.saveSections(jobId, sections);
        await contextStore.saveFinal(jobId, markdown);
        // 标题以「文章标题」为准（原生成可能中途夭折、没来得及落标题，历史卡片会显示视频原名）。
        const articleTitle = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || plan.title;
        if (articleTitle) await contextStore.updateJobTitle(jobId, articleTitle);
        await emit("sections", { sections: sections.map((s) => ({ id: s.id, idx: s.idx, title: s.title, level: s.level })) });

        if (willCallRealApi(provider, c.env) && markdown.trim()) {
          try {
            events.write("stage", { stage: "judge" });
            const score = await judgeArticle(markdown, plan.requirements, provider, c.env);
            // 文案与实际 provider 一致；不再用「多模型自动择优」误导。
            const usedModel = actualProvider === "deepseek" ? "deepseek-chat" : c.env.GEMINI_MODE === "real" ? "Gemini" : "gemini (mock)";
            await emit("score", { ...score, model: usedModel } as unknown as Record<string, unknown>);
          } catch {
            /* 自检失败不影响文章 */
          }
        }

        const failedSections = markdown.split(CHAPTER_FAILED_MARKER).length - 1;
        await emit("done", { status: "completed", chars, articleTitle: plan.title, degraded: failedSections > 0, failedSections, actualProvider, providerSwitchCount: switchHistory.length });

        // 预生成全部章节 5W1H（与 /generate 一致）：换 provider 重写后，5W1H 也用新 provider 重出。
        if (willCallRealApi(provider, c.env) && markdown.trim() && sections.length) {
          // 自适应有界扇出（同 generate）：避免一次性并发 N 章拉高内存峰值/撞连接硬限。
          await mapPool(sections, probeCapacity(c.env).fanoutConcurrency, async (section) => {
            try {
              let summary = await contextStore.getSummary(jobId, section.id);
              if (!summary) {
                const ctx = await contextStore.getSummaryContext(jobId, section.id);
                if (!ctx) return;
                summary = FiveWOneHSchema.parse(await generateFiveWOneH(provider, ctx, plan.tone, c.env));
                await contextStore.saveSummary(jobId, section.id, summary);
              }
              events.write("summary", { sectionId: section.id, summary });
            } catch {
              /* 单章失败不影响其它 */
            }
          });
        }
        }); // 闭合 withProviderSwitchTracker
      } catch (error) {
        const appError = toAppError(error);
        await contextStore.markFailed(jobId, appError.code, appError.message, markdown);
        await emit("error", { code: appError.code, message: appError.message });
      } finally {
        await releaseSlot(c.env, slotId);
        try {
          controller.close();
        } catch {
          /* 已被 cancel 关闭 */
        }
      }
    },
    async cancel() {
      await releaseSlot(c.env, slotId); // 客户端断开 → 立刻释放槽位
    }
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" }
  });
}

// 预算闸（流前，拒为 JSON）。并发槽/排队改到 planStreamResponse 流内做（可推位次+ETA）。
async function checkBudget(c: Context<{ Bindings: Env }>, provider: ReturnType<typeof resolveProviderName>): Promise<Response | null> {
  if (!willCallRealApi(provider, c.env)) return null;
  try {
    await assertDailyBudget(c.env, provider);
    return null;
  } catch (error) {
    return c.json(toAppError(error).toResponse(), 429);
  }
}

// 断点续传：只补未完成章节、复用已完成章节，不重抓字幕/不重规划。免 Turnstile（基于已存在的合法 job）。
jobsRoutes.post("/jobs/:jobId/resume", async (c) => {
  const jobId = c.req.param("jobId");
  try {
    await assertRateLimit(c, "generate");
  } catch (error) {
    return c.json(toAppError(error).toResponse(), 429);
  }

  // 允许带 provider 覆盖 plan.provider——「切 DS 续写」走这条：未完成章节用新 provider 写，已完成章节直接回放（不重写）。
  const body = (await c.req.json().catch(() => ({}))) as { provider?: string };
  const store = createContextStore(c.env);
  const plan = await store.getResumePlan(jobId);
  if (!plan) {
    return c.json({ error: { code: "not_resumable", message: "该任务没有可续传的生成计划（可能已过期、或不是多阶段生成）。请重新生成。" } }, 404);
  }
  if (typeof body.provider === "string") {
    plan.provider = resolveProviderName(body.provider, c.env);
    await store.saveResumePlan(jobId, plan); // 持久化新 provider：后续再 resume 也用它
  }
  const resumedFrom = plan.items.filter((item) => item.status === "done").length;
  if (plan.items.length - resumedFrom === 0) return c.json({ ok: true, nothingToResume: true });

  const budgetReject = await checkBudget(c, plan.provider);
  if (budgetReject) return budgetReject;
  return planStreamResponse(c, jobId, plan, resumedFrom);
});

// 换 provider 重写：复用已抓字幕 + 已蒸馏规格 + 大纲/切片（最贵的上游全不重跑），只**用新 provider 重写每章**。
// 免 Turnstile（基于已存在的合法 job）。用于「Gemini 太慢/限流 → 一键切 DeepSeek 重跑」。
jobsRoutes.post("/jobs/:jobId/rerun", async (c) => {
  const jobId = c.req.param("jobId");
  try {
    await assertRateLimit(c, "generate");
  } catch (error) {
    return c.json(toAppError(error).toResponse(), 429);
  }

  const body = (await c.req.json().catch(() => ({}))) as { provider?: string };
  const store = createContextStore(c.env);
  const provider = resolveProviderName(typeof body.provider === "string" ? body.provider : undefined, c.env);
  const plan = await store.getResumePlan(jobId);
  if (!plan) {
    // 计划尚未就绪（慢在上游 / Gemini 生成已被中止，计划永不会建好）→ 不能热切换。返回已存的原始参数，
    // 让前端用同一份合法参数 + 缓存字幕，在表单整篇用新 provider 重生成（CF 不允许 worker 自调本路由，
    // 故不在服务端 self-fetch）。前端据此**无缝**预填并重跑，用户无需手敲参数。
    const params = await store.getGenParams(jobId);
    return c.json({ error: { code: "not_resumable", message: "规划尚未就绪，已切到所选模型，正在用缓存字幕整篇重生成…" }, fallbackParams: params ?? null }, 409);
  }

  plan.provider = provider; // 换 provider
  for (const item of plan.items) {
    item.status = "pending"; // 全量重写（复用 heading/切片/要点，不重抓不重规划）
    item.body = "";
    item.bodyTail = "";
  }
  await store.saveResumePlan(jobId, plan);

  const budgetReject = await checkBudget(c, provider);
  if (budgetReject) return budgetReject;
  return planStreamResponse(c, jobId, plan, 0);
});
