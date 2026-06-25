import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore } from "../services/context-store";
import { generateFiveWOneH, isToneLevel, resolveProviderName } from "../services/llm";
import { assertRateLimit } from "../services/rate-limit";
import { FiveWOneHSchema, type FiveWOneH } from "../schemas/five-w-one-h";
import { AppError, toAppError } from "../utils/errors";

const forbiddenBodyKeys = ["article", "articleMarkdown", "fullArticle", "markdown", "transcript", "content", "sectionMarkdown"];

export const summarizeRoutes = new Hono<{ Bindings: Env }>();

summarizeRoutes.post("/sections/:sectionId/5w1h", async (c) => {
  try {
    await assertRateLimit(c, "summary");
    const body = (await c.req.json()) as Record<string, unknown>;

    for (const key of forbiddenBodyKeys) {
      if (key in body) {
        throw new AppError("invalid_request", "5W1H 只允许前端提交 jobId + sectionId，不接受全文或章节正文。");
      }
    }

    const jobId = typeof body.jobId === "string" ? body.jobId : "";
    if (!jobId) throw new AppError("invalid_request", "缺少 jobId。");

    const sectionId = c.req.param("sectionId");
    const store = createContextStore(c.env);
    const cached = await store.getSummary(jobId, sectionId);
    if (cached) return c.json(cached);

    const context = await store.getSummaryContext(jobId, sectionId);
    if (!context) throw new AppError("section_not_found", "章节不存在或上下文尚未保存。", 404);

    // 复用文章生成所用的 provider / tone（前端随 jobId 一并回传，仍不含正文）。
    const provider = resolveProviderName(typeof body.provider === "string" ? body.provider : undefined, c.env);
    const tone = isToneLevel(body.tone) ? body.tone : "balanced";

    // 5W1H 是题目硬要求、且用户会逐章点开 → 力求每章必出：限流/瞬时错误重试一次
    //（generateFiveWOneH 内部已含多模型池 + 跨 provider 互备，这里再加一层 gen+parse 重试）。
    let summary: FiveWOneH | null = null;
    for (let attempt = 0; attempt < 2 && !summary; attempt += 1) {
      try {
        summary = FiveWOneHSchema.parse(await generateFiveWOneH(provider, context, tone, c.env));
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }
    await store.saveSummary(jobId, sectionId, summary!);
    return c.json(summary!);
  } catch (error) {
    const appError = toAppError(error);
    const status = appError.status === 404 ? 404 : appError.status === 429 ? 429 : 400;
    return c.json(appError.toResponse(), status);
  }
});
