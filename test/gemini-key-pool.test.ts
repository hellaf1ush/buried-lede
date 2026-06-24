import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGeminiWithKeyPool, parseGeminiApiKeys } from "../src/services/gemini-key-pool";
import type { Env } from "../src/env";

describe("Gemini key pool", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("requires GEMINI_API_KEYS to be a JSON string array", () => {
    expect(() => parseGeminiApiKeys(fakeEnv({ GEMINI_API_KEYS: undefined }))).toThrow("GEMINI_API_KEYS 未配置");
    expect(() => parseGeminiApiKeys(fakeEnv({ GEMINI_API_KEYS: "old-single-key" }))).toThrow("JSON 字符串数组");
    expect(() => parseGeminiApiKeys(fakeEnv({ GEMINI_API_KEYS: "[]" }))).toThrow("至少需要一个");
    expect(parseGeminiApiKeys(fakeEnv({ GEMINI_API_KEYS: JSON.stringify(["key-a", " key-a ", "key-b"]) }))).toEqual([
      "key-a",
      "key-b"
    ]);
  });

  it("cools a 429 key and retries the next configured key", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));

    const kv = new Map<string, string>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchGeminiWithKeyPool(
      {
        url: "https://example.test/gemini",
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        }
      },
      fakeEnv({ GEMINI_API_KEYS: JSON.stringify(["key-a", "key-b"]), kv })
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "x-goog-api-key": "key-a" });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ "x-goog-api-key": "key-b" });
    expect([...kv.keys()].some((key) => key.startsWith("gemini:key:") && key.endsWith(":cooldown"))).toBe(true);
  });

  it("fails fast when every configured key is cooling down", async () => {
    await expect(
      fetchGeminiWithKeyPool(
        {
          url: "https://example.test/gemini",
          init: {
            method: "POST"
          }
        },
        fakeEnv({ GEMINI_API_KEYS: JSON.stringify(["key-a", "key-b"]), allKeysCooling: true })
      )
    ).rejects.toMatchObject({
      code: "gemini_rate_limited",
      status: 429
    });
  });
});

function fakeEnv(options: {
  GEMINI_API_KEYS?: string;
  kv?: Map<string, string>;
  allKeysCooling?: boolean;
}): Env {
  const kv = options.kv ?? new Map<string, string>();

  return {
    APP_ENV: "test",
    QUEUE_ENABLED: "false",
    GEMINI_MODE: "real",
    GEMINI_API_KEYS: options.GEMINI_API_KEYS,
    ASSETS: {
      fetch: () => Promise.resolve(new Response("not found", { status: 404 }))
    },
    ARTICLE_KV: {
      get: (key: string) => Promise.resolve(options.allKeysCooling && key.startsWith("gemini:key:") ? "1" : kv.get(key) ?? null),
      put: (key: string, value: string) => {
        kv.set(key, value);
        return Promise.resolve();
      }
    } as unknown as KVNamespace,
    DB: {} as D1Database
  };
}
