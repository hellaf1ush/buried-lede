import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchViaWebshareProxy } from "../src/services/proxy-client";
import { resolveTranscript } from "../src/services/transcript";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("transcript proxy support", () => {
  it("rejects unavailable proxy configuration", async () => {
    await expect(fetchViaWebshareProxy("https://www.youtube.com/watch?v=abc12345678", {} as CloudflareBindings)).rejects.toMatchObject({
      code: "proxy_unavailable"
    });
  });

  it("restricts proxy targets to YouTube caption hosts", async () => {
    const env = {
      WEBSHARE_PROXY_HOST: "proxy.example.com",
      WEBSHARE_PROXY_PORT: "80",
      WEBSHARE_USERNAME: "user",
      WEBSHARE_PASSWORD: "pass"
    } as CloudflareBindings;

    await expect(fetchViaWebshareProxy("https://example.com/", env)).rejects.toMatchObject({
      code: "invalid_request"
    });
  });

  it("auto mode falls back to proxy when direct is blocked and proxy is configured", async () => {
    const playerResponse = {
      videoDetails: { title: "Proxy Demo" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: "https://www.youtube.com/api/timedtext?v=abc12345678&lang=en",
              languageCode: "en",
              name: { simpleText: "English" }
            }
          ]
        }
      }
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 403 }))
        .mockResolvedValueOnce(new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script>`))
        .mockResolvedValueOnce(new Response('<transcript><text start="0" dur="1">via proxy</text></transcript>'))
    );

    const result = await resolveTranscript("https://www.youtube.com/watch?v=abc12345678", "auto", {
      APP_ENV: "test",
      WEBSHARE_PROXY_HOST: "proxy.example.com",
      WEBSHARE_PROXY_PORT: "80",
      WEBSHARE_USERNAME: "user",
      WEBSHARE_PASSWORD: "pass"
    } as CloudflareBindings);

    expect(result.source.mode).toBe("proxy");
    expect(result.text).toBe("via proxy");
  });
});
