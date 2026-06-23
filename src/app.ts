import { Hono } from "hono";
import type { Env } from "./env";
import { adminRoutes } from "./routes/admin";
import { generateRoutes } from "./routes/generate";
import { healthRoutes } from "./routes/health";
import { jobsRoutes } from "./routes/jobs";
import { summarizeRoutes } from "./routes/summarize";

export const app = new Hono<{ Bindings: Env }>();

app.route("/api", healthRoutes);
app.route("/api", generateRoutes);
app.route("/api", jobsRoutes);
app.route("/api", summarizeRoutes);
app.route("/api", adminRoutes);

app.notFound((c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});
