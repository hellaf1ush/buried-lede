import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";

describe("Worker integration", () => {
  it("rejects 5W1H requests that submit article content", async () => {
    const response = await app.request(
      "/api/sections/sec_1/5w1h",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "vitest"
        },
        body: JSON.stringify({ jobId: "job_1", articleMarkdown: "forbidden" })
      },
      fakeEnv()
    );

    expect(response.status).toBe(400);
    const json = (await response.json()) as { error: { code: string } };
    expect(json.error.code).toBe("invalid_request");
  });

  it("reports app rate limits separately from Gemini rate limits", async () => {
    const response = await app.request(
      "/api/sections/sec_1/5w1h",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "vitest"
        },
        body: JSON.stringify({ jobId: "job_1" })
      },
      // summary 桶阈值已上调到 120/小时（对真人无感）—— current=120 才触发 429。
      fakeEnv({ rateCount: "120" })
    );

    expect(response.status).toBe(429);
    const json = (await response.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe("rate_limited");
    expect(json.error.message).toContain("操作过于频繁");
  });

  it("requires admin auth for global events", async () => {
    const response = await app.request("/api/admin/events", { method: "GET" }, fakeEnv());

    expect(response.status).toBe(401);
  });

  it("returns global admin events with auth", async () => {
    const response = await app.request(
      "/api/admin/events?limit=10",
      {
        method: "GET",
        headers: { Authorization: "Bearer test-admin-token" }
      },
      fakeEnv({ adminToken: "test-admin-token" })
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as { events: Array<{ jobId: string; type: string; payload: unknown }> };
    expect(json.events[0]).toMatchObject({
      jobId: "job_1",
      type: "done",
      payload: { status: "completed" }
    });
  });

  it("returns system status without exposing Gemini key values", async () => {
    const response = await app.request(
      "/api/admin/system",
      {
        method: "GET",
        headers: { Authorization: "Bearer test-admin-token" }
      },
      fakeEnv({
        adminToken: "test-admin-token",
        geminiApiKeys: JSON.stringify(["secret-key-a", "secret-key-b"])
      })
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("secret-key-a");
    expect(text).not.toContain("secret-key-b");
    const json = JSON.parse(text) as { system: { gemini: { configured: boolean; keyCount: number; coolingCount: number } } };
    expect(json.system.gemini).toEqual({
      configured: true,
      keyCount: 2,
      coolingCount: 0
    });
  });
});

function fakeEnv(options: { rateCount?: string; adminToken?: string; geminiApiKeys?: string } = {}): Env {
  const kv = new Map<string, string>();

  return {
    APP_ENV: "test",
    QUEUE_ENABLED: "false",
    GEMINI_MODE: "mock",
    ADMIN_TOKEN: options.adminToken,
    GEMINI_API_KEYS: options.geminiApiKeys,
    ASSETS: {
      fetch: () => Promise.resolve(new Response("not found", { status: 404 }))
    },
    ARTICLE_KV: {
      get: (key: string) => Promise.resolve(key.startsWith("rate:") ? options.rateCount ?? null : kv.get(key) ?? null),
      put: (key: string, value: string) => {
        kv.set(key, value);
        return Promise.resolve();
      }
    } as unknown as KVNamespace,
    DB: fakeD1() as unknown as D1Database
  };
}

function fakeD1() {
  return {
    prepare: () => ({
      bind: () => ({
        all: () =>
          Promise.resolve({
            results: [
              {
                jobId: "job_1",
                jobTitle: "Mock Article",
                jobStatus: "completed",
                seq: 3,
                type: "done",
                payloadJson: JSON.stringify({ status: "completed" }),
                createdAt: "2026-06-24T00:00:00.000Z"
              }
            ]
          })
      })
    })
  };
}
