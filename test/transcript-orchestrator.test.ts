import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTranscript } from "../src/services/transcript";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("transcript orchestrator", () => {
  it("tries timedtext list before watch caption tracks in direct mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("<transcript_list></transcript_list>"))
        .mockResolvedValueOnce(
          new Response(
            `<script>var ytInitialPlayerResponse = ${JSON.stringify({
              videoDetails: { title: "Watch Demo" },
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
            })};</script>`
          )
        )
        .mockResolvedValueOnce(new Response('<transcript><text start="0" dur="1">hello</text></transcript>'))
    );

    const result = await resolveTranscript("https://www.youtube.com/watch?v=abc12345678", "direct", {} as CloudflareBindings);

    expect(result.source.discovery).toBe("watch_caption_tracks");
    expect(result.text).toBe("hello");
  });

  it("does not use fixture captions for non-fixture auto failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("<transcript_list></transcript_list>"))
        .mockResolvedValueOnce(new Response("<html></html>"))
    );

    await expect(
      resolveTranscript("https://www.youtube.com/watch?v=u1BAG9bGp74", "auto", {} as CloudflareBindings)
    ).rejects.toMatchObject({
      code: "parse_failed"
    });
  });

  it("keeps fixture mode explicit", async () => {
    await expect(
      resolveTranscript("https://www.youtube.com/watch?v=u1BAG9bGp74", "fixture", {} as CloudflareBindings)
    ).rejects.toMatchObject({
      code: "no_caption"
    });
  });

  it("requires proxy configuration in proxy mode", async () => {
    await expect(
      resolveTranscript("https://www.youtube.com/watch?v=u1BAG9bGp74", "proxy", {} as CloudflareBindings)
    ).rejects.toMatchObject({
      code: "proxy_unavailable"
    });
  });
});
