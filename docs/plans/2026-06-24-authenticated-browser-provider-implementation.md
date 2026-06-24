# Authenticated Browser Provider Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a high-availability transcript provider chain that escalates from public direct fetch, to proxy fetch, to Cloudflare Browser Run authenticated browser extraction, then to Gemini video understanding fallback.

**Architecture:** Keep the existing transcript APIs while adding provider attempt tracking and a Browser Run strategy. `resolveTranscript()` remains the transcript entry point; `/api/generate` remains responsible for Gemini fallback, now with richer attempt audit.

**Tech Stack:** Cloudflare Workers, Hono, TypeScript, Vitest, `@cloudflare/playwright`, existing YouTube transcript parsers.

---

### Task 1: Extend Transcript Types and Errors

**Files:**
- Modify: `src/services/transcript/types.ts`
- Modify: `src/utils/errors.ts`

**Steps:**

1. Add `browser_caption_tracks` and `browser_network_timedtext` to `TranscriptMethod`.
2. Add `cloudflare_browser_run` to `SourceTransport`.
3. Add `TranscriptProviderAttempt` type.
4. Add optional `attempts` and `authenticated` fields to `TranscriptSource`.
5. Add browser error codes to `AppErrorCode`.
6. Run `npm run typecheck` and fix type issues.

### Task 2: Track Provider Attempts in Orchestrator

**Files:**
- Modify: `src/services/transcript/orchestrator.ts`
- Test: `test/transcript-orchestrator.test.ts`

**Steps:**

1. Wrap direct and proxy calls in attempt recording.
2. Preserve explicit `direct` and `proxy` behavior for tests and backward compatibility.
3. In `auto`, try browser after direct/proxy when escalation rules allow.
4. Attach attempts to returned transcript source.
5. Add tests for direct success, login-required browser escalation, and no fixture fallback.

### Task 3: Add Browser Availability and Strategy

**Files:**
- Create: `src/services/transcript/strategies/browser-authenticated.ts`
- Modify: `src/services/transcript/orchestrator.ts`
- Modify: `worker-configuration.d.ts`
- Modify: `wrangler.toml`
- Modify: `package.json`

**Steps:**

1. Add `@cloudflare/playwright` dependency.
2. Add Wrangler `nodejs_compat` and `[browser]` binding.
3. Implement `browserTranscriptAvailable(env)`.
4. Implement `fetchBrowserAuthenticatedTranscript(videoId, env)` with dynamic import of `@cloudflare/playwright`.
5. Parse storage state from `YOUTUBE_BROWSER_STORAGE_STATE_JSON`.
6. Add browser timeout with `BROWSER_MAX_DURATION_MS`.
7. Always close the browser in `finally`.
8. Unit-test extraction helpers with mocks where possible.

### Task 4: Update Source Audit and Generate Fallback

**Files:**
- Modify: `src/services/source-audit.ts`
- Modify: `src/routes/generate.ts`
- Test: `test/source-audit.test.ts`
- Test: `test/gemini-youtube-fallback.test.ts`

**Steps:**

1. Include transcript attempts in transcript audit.
2. Include attempted providers in video understanding fallback audit.
3. Let `login_required` and browser errors fall back to Gemini video understanding in `auto`.
4. Ensure UI-compatible source labels remain stable.

### Task 5: Update Admin Capability Status and UI Types

**Files:**
- Modify: `src/routes/admin.ts`
- Modify: `src/routes/health.ts`
- Modify: `src/public/app.tsx`

**Steps:**

1. Add browser configured/sessionConfigured status to admin system endpoint.
2. Add browser availability to public capabilities only as a boolean, without exposing secrets.
3. Update frontend source audit types to accept new method, transport, attempts, and browser status.

### Task 6: Documentation and Verification

**Files:**
- Modify: `README.md`

**Steps:**

1. Document `auto` provider chain.
2. Document Browser Run config and storage state secret.
3. Document manual test flow for service account cookies.
4. Run:

```bash
npm install
npm run test
npm run typecheck
npm run build
```

