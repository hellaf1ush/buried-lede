# Gemini Key Pool Design

**Goal:** Replace the single Gemini key with one configured key array, then automatically choose and fail over across available keys for stable Worker service.

## Design

The Worker will read only `GEMINI_API_KEYS`, a JSON array string stored as a Worker secret or variable, for example:

```json
["AIza...primary","AIza...backup"]
```

`GEMINI_API_KEY` is removed from runtime code and type bindings. A deployment with no valid `GEMINI_API_KEYS` array fails fast with `invalid_request`.

## Runtime Behavior

All real Gemini calls go through a shared key-pool helper. The helper parses the configured array, filters out keys currently in KV cooldown, and tries keys in a stable rotated order. A response with `429`, `503`, or any `5xx` marks that key as temporarily unavailable and retries the next key.

Cooldown state is stored in `ARTICLE_KV` using a hash of the key:

```txt
gemini:key:<hash>:cooldown
```

The raw key is never written to KV or logs. Initial cooldown is 10 minutes.

## Call Sites

The same pool is used by:

- Article streaming from transcript
- Article streaming from Gemini YouTube URL fallback
- Section-level 5W1H JSON generation

If every key is cooled down or fails with retryable Gemini errors, the API returns `gemini_rate_limited` with a message explaining that all configured Gemini keys are currently limited or unavailable.

## Testing

Tests cover:

- `GEMINI_API_KEYS` must be a JSON array with at least one non-empty string.
- A 429 on the first key retries the second key and writes a cooldown marker.
- If all keys are cooled down, the helper returns `gemini_rate_limited`.

