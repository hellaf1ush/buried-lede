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
});

function fakeEnv(): Env {
  const kv = new Map<string, string>();

  return {
    APP_ENV: "test",
    QUEUE_ENABLED: "false",
    GEMINI_MODE: "mock",
    ASSETS: {
      fetch: () => Promise.resolve(new Response("not found", { status: 404 }))
    },
    ARTICLE_KV: {
      get: (key: string) => Promise.resolve(kv.get(key) ?? null),
      put: (key: string, value: string) => {
        kv.set(key, value);
        return Promise.resolve();
      }
    } as unknown as KVNamespace,
    DB: {} as D1Database
  };
}
