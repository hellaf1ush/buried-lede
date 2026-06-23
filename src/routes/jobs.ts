import { Hono } from "hono";
import type { Env } from "../env";
import { createContextStore } from "../services/context-store";

export const jobsRoutes = new Hono<{ Bindings: Env }>();

jobsRoutes.get("/jobs/:jobId/snapshot", async (c) => {
  const jobId = c.req.param("jobId");
  const snapshot = await createContextStore(c.env).getSnapshot(jobId);

  if (!snapshot) {
    return c.json({ error: "job_not_found" }, 404);
  }

  return c.json(snapshot);
});
