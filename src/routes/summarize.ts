import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore } from "../services/context-store";
import { generateFiveWOneH } from "../services/gemini-rest";
import { assertRateLimit } from "../services/rate-limit";
import { FiveWOneHSchema } from "../schemas/five-w-one-h";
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

    const summary = FiveWOneHSchema.parse(await generateFiveWOneH(context, c.env));
    await store.saveSummary(jobId, sectionId, summary);
    return c.json(summary);
  } catch (error) {
    const appError = toAppError(error);
    const status = appError.status === 404 ? 404 : appError.status === 429 ? 429 : 400;
    return c.json(appError.toResponse(), status);
  }
});
