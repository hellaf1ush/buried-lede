import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchViaWebshareProxy, proxyCandidates } from "../src/services/proxy-client";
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

  it("uses the configured default proxy before pool entries", () => {
    const candidates = proxyCandidates({
      WEBSHARE_PROXY_HOST: "seattle.example.com",
      WEBSHARE_PROXY_PORT: "6014",
      WEBSHARE_USERNAME: "user",
      WEBSHARE_PASSWORD: "pass",
      WEBSHARE_PROXY_POOL: "london,london.example.com,6754,user,pass|tokyo,tokyo.example.com,6185,user,pass"
    } as CloudflareBindings);

    expect(candidates.map((candidate) => candidate.label)).toEqual(["default", "london", "tokyo"]);
    expect(candidates[0]).toMatchObject({ host: "seattle.example.com", port: "6014" });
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
