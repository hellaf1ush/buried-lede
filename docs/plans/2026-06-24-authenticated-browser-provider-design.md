# Authenticated Browser Provider Design

## Goal

Build a high-availability transcript acquisition pipeline for YouTube that keeps the user-facing mode simple while escalating internally through increasingly capable providers. The pipeline should prefer original subtitles, use authenticated browser automation only when public fetch paths fail, and fall back to Gemini video understanding only when subtitles cannot be acquired.

## User-Facing Model

The product should expose a small source-mode surface:

- `auto`: production default. Runs the full high-availability provider chain.
- `fixture`: demo, local, and CI mode. Uses known fixture data only.

Existing `direct` and `proxy` modes can remain accepted for compatibility and tests, but the UI should guide normal users toward `auto`. `direct` and `proxy` become internal provider steps rather than primary product choices.

## Provider Chain

The `auto` chain runs serially:

1. `direct_public`: fetch public YouTube transcript endpoints directly from the Worker.
2. `proxy_public`: fetch the same public endpoints through a configured proxy transport such as Webshare or ISP proxy.
3. `browser_authenticated`: use Cloudflare Browser Run with `@cloudflare/playwright`, a service test account session, and shortest-path subtitle extraction.
4. `video_understanding`: use Gemini YouTube URL understanding as a final non-transcript fallback.

Providers should stop the chain immediately on success. The chain should not run providers in parallel because proxy, browser, and LLM work have cost and platform-risk implications.

## Attempt Ledger

Every provider attempt should be recorded in a lightweight ledger:

```ts
type TranscriptProviderAttempt = {
  id: "direct_public" | "proxy_public" | "browser_authenticated";
  status: "success" | "failed" | "skipped";
  startedAt: string;
  endedAt: string;
  errorCode?: string;
  message?: string;
  costTier: "free" | "proxy" | "browser";
};
```

The final transcript source should keep its existing `method`, `transport`, `language`, and stats fields, while adding attempt history. Gemini fallback audit should include the same attempted provider history so users can see why the result is not an original transcript.

## Escalation Rules

Direct failures:

- `captcha_or_blocked`, `region_limited`, `stream_interrupted`, `parse_failed`: try proxy when configured.
- `login_required`: skip proxy and try browser.
- `no_caption`: try browser, then Gemini fallback.

Proxy failures:

- `no_caption`, `login_required`, `parse_failed`, `proxy_failed`, `proxy_unavailable`, `captcha_or_blocked`: try browser if configured.

Browser failures:

- `browser_session_missing`, `browser_session_expired`, `browser_login_challenge`, `browser_timeout`, `no_caption`, `parse_failed`: fall back to Gemini video understanding when the caller is in `auto`.

Gemini video understanding is explicitly not an original transcript and must remain labeled as such.

## Proxy Transport Design

`proxy_public` should treat Webshare and ISP proxy as transports behind one provider:

```text
PublicProxyProvider
  - WebshareProxyTransport
  - IspProxyTransport
```

Initial implementation can keep the current Webshare client and expose configuration state through admin status. ISP support should be represented in the design and config shape, but it does not need a fully new TCP implementation unless proxy URLs are provided.

Suggested config:

```text
PROXY_PROVIDER=auto|webshare|isp
ISP_PROXY_URLS=["http://user:pass@host1:port","http://user:pass@host2:port"]
```

## Authenticated Browser Provider

The browser provider handles login-gated subtitle discovery using a dedicated service test account. It must not accept end-user credentials.

Cloudflare configuration:

```toml
compatibility_flags = ["nodejs_compat"]

[browser]
binding = "MYBROWSER"
```

Secrets and vars:

```text
BROWSER_PROVIDER_ENABLED=true
YOUTUBE_BROWSER_STORAGE_STATE_JSON=<playwright storageState json secret>
BROWSER_MAX_DURATION_MS=45000
```

Shortest-path extraction flow:

1. Launch Browser Run.
2. Create a browser context with stored cookies/origins when available.
3. Navigate to `https://www.youtube.com/watch?v=<videoId>`.
4. Parse `ytInitialPlayerResponse` from page HTML as soon as possible.
5. Listen for `youtubei/v1/player` responses and parse caption tracks.
6. Listen for `timedtext` responses and accept subtitle payloads directly when present.
7. Once a caption `baseUrl` or subtitle payload is found, parse with the existing timedtext parsers.
8. Close the browser in `finally`.

The provider should reuse existing parsing helpers:

- `parseCaptionTracks`
- `parseCaptionTracksFromPlayerResponse`
- `chooseCaptionTrack`
- `withJson3Format`
- `parseCaptionPayload`
- `buildTranscriptResult`

New transcript method/transport values:

```ts
TranscriptMethod += "browser_caption_tracks" | "browser_network_timedtext";
SourceTransport += "cloudflare_browser_run";
```

## Prelogin

First version uses secret injection:

```bash
wrangler secret put YOUTUBE_BROWSER_STORAGE_STATE_JSON
```

The value is a Playwright-compatible `storageState` JSON exported from an administrator-controlled login session for the dedicated service test account.

Admin endpoints should only reveal whether browser auth is configured:

```json
{
  "browser": {
    "enabled": true,
    "bindingConfigured": true,
    "sessionConfigured": true
  }
}
```

No cookie, token, account email, or raw page content should be logged or returned.

## Caching

Transcript cache should avoid mixing public and authenticated results. Cache metadata should carry the source transport and authentication marker. If a dedicated cache key split is introduced later, use:

```text
transcript:v2:youtube:<videoId>:public
transcript:v2:youtube:<videoId>:authenticated
```

For the first implementation, authenticated browser transcripts may skip cache or use existing transcript source metadata carefully. Skipping cache is safer until content access scope is fully defined.

## Error Codes

Add browser-specific error codes:

- `browser_unavailable`
- `browser_session_missing`
- `browser_session_expired`
- `browser_login_challenge`
- `browser_timeout`

These errors should be user-actionable but sanitized.

## Testing Strategy

Unit tests should cover:

- `auto` attempts direct before proxy/browser.
- `login_required` skips proxy and tries browser when configured.
- Browser unavailable falls back to Gemini in the generate route.
- Attempt ledger records failed/skipped/success states.
- Browser provider extraction can parse caption tracks from mocked page HTML or network payloads.

Integration/smoke testing with real Browser Run should be manual and require a service account storage state secret.

