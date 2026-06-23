import { Hono } from "hono";
import type { Env } from "../env";

export const healthRoutes = new Hono<{ Bindings: Env }>();

healthRoutes.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "youtube-transcript-article-worker",
    env: c.env.APP_ENV ?? "development"
  });
});

healthRoutes.get("/capabilities", (c) => {
  const proxyAvailable = Boolean(
    c.env.WEBSHARE_PROXY_HOST &&
      c.env.WEBSHARE_PROXY_PORT &&
      c.env.WEBSHARE_USERNAME &&
      c.env.WEBSHARE_PASSWORD
  );

  return c.json({
    proxyAvailable,
    queueEnabled: c.env.QUEUE_ENABLED === "true",
    fixtureAvailable: true,
    models: {
      article: "gemini-2.5-flash",
      summary: "gemini-2.5-flash"
    }
  });
});
