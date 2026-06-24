import { Hono } from "hono";
import type { Env } from "../env";
import { deepseekAvailable } from "../services/llm/deepseek";
import { turnstileSiteKey } from "../services/turnstile";
import { externalServiceAvailable } from "../services/transcript/strategies/external-service";

export const healthRoutes = new Hono<{ Bindings: Env }>();

healthRoutes.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "youtube-transcript-article-worker",
    env: c.env.APP_ENV ?? "development"
  });
});

healthRoutes.get("/capabilities", (c) => {
  return c.json({
    serviceAvailable: externalServiceAvailable(c.env),
    deepseekAvailable: deepseekAvailable(c.env),
    turnstileSiteKey: turnstileSiteKey(c.env),
    queueEnabled: c.env.QUEUE_ENABLED === "true",
    fixtureAvailable: true,
    models: {
      article: "gemini-2.5-flash",
      summary: "gemini-2.5-flash"
    }
  });
});
