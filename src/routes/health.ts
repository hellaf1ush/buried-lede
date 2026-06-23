import { Hono } from "hono";
import type { Env } from "../env";
import { proxyAvailable } from "../services/proxy-client";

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
    proxyAvailable: proxyAvailable(c.env),
    queueEnabled: c.env.QUEUE_ENABLED === "true",
    fixtureAvailable: true,
    models: {
      article: "gemini-2.5-flash",
      summary: "gemini-2.5-flash"
    }
  });
});
