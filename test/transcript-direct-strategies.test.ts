import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTimedTextListTranscript } from "../src/services/transcript/strategies/timedtext-list";
import { fetchWatchCaptionTracksTranscript } from "../src/services/transcript/strategies/watch-caption-tracks";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("direct transcript strategies", () => {
  it("fetches transcript from timedtext list", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('<transcript_list><track id="0" name="English" lang_code="en"/></transcript_list>')
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ events: [{ tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: "hello" }] }] }))
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchTimedTextListTranscript("abc12345678");

    expect(result.source.discovery).toBe("timedtext_list");
    expect(result.source.language).toBe("en");
    expect(result.text).toBe("hello");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fetches transcript from watch caption tracks", async () => {
    const playerResponse = {
      videoDetails: { title: "Watch Demo" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: "https://www.youtube.com/api/timedtext?v=abc12345678&lang=zh-CN",
              languageCode: "zh-CN",
              name: { simpleText: "Chinese" }
            }
          ]
        }
      }
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script>`))
        .mockResolvedValueOnce(new Response('<transcript><text start="0" dur="1">你好</text></transcript>'))
    );

    const result = await fetchWatchCaptionTracksTranscript("abc12345678");

    expect(result.title).toBe("Watch Demo");
    expect(result.source.discovery).toBe("watch_caption_tracks");
    expect(result.language).toBe("zh-CN");
    expect(result.text).toBe("你好");
  });

  it("classifies login-required watch pages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          `<script>var ytInitialPlayerResponse = ${JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED" } })};</script>`
        )
      )
    );

    await expect(fetchWatchCaptionTracksTranscript("abc12345678")).rejects.toMatchObject({
      code: "login_required"
    });
  });

  it("classifies bot-check watch pages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("Sign in to confirm you're not a bot")));

    await expect(fetchWatchCaptionTracksTranscript("abc12345678")).rejects.toMatchObject({
      code: "login_required"
    });
  });
});
