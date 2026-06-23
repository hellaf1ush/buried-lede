import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore } from "../services/context-store";

export const adminRoutes = new Hono<{ Bindings: Env }>();

adminRoutes.use("*", async (c, next) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!c.env.ADMIN_TOKEN || token !== c.env.ADMIN_TOKEN) {
    return c.json({ error: "admin_unauthorized" }, 401);
  }
  await next();
});

adminRoutes.get("/admin/jobs/:jobId/events", async (c) => {
  const events = await createContextStore(c.env).getEvents(c.req.param("jobId"));
  return c.json({ events });
});

adminRoutes.get("/admin/jobs", async (c) => {
  const limit = Number(c.req.query("limit") ?? "20");
  const jobs = await createContextStore(c.env).listJobs(limit);
  return c.json({ jobs });
});
