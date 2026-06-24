# Gemini Key Pool Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace single Gemini API key usage with a JSON-array key pool that automatically avoids limited or unavailable keys.

**Architecture:** Add a `gemini-key-pool` service that parses `GEMINI_API_KEYS`, checks KV cooldown state, executes Gemini fetches with failover, and marks retryable failures as cooled down. Update all Gemini REST call sites to use this helper.

**Tech Stack:** Cloudflare Workers, TypeScript, Hono, KV, Vitest.

---

### Task 1: Add Key Pool Service

**Files:**
- Create: `src/services/gemini-key-pool.ts`
- Modify: `worker-configuration.d.ts`

**Steps:**
1. Parse `GEMINI_API_KEYS` as a JSON string array.
2. Reject missing, invalid, or empty arrays with `invalid_request`.
3. Hash each key for KV cooldown IDs.
4. Filter keys with `gemini:key:<hash>:cooldown`.
5. Execute fetch attempts with retry on `429`, `503`, and `5xx`.

### Task 2: Wire Gemini REST Calls

**Files:**
- Modify: `src/services/gemini-rest.ts`

**Steps:**
1. Replace direct `env.GEMINI_API_KEY` checks.
2. Use the key-pool helper for both streaming endpoints and 5W1H.
3. Preserve current mock-mode behavior.
4. Preserve existing response parsing.

### Task 3: Add Tests

**Files:**
- Create: `test/gemini-key-pool.test.ts`

**Steps:**
1. Test invalid key array config.
2. Test 429 failover from first key to second key.
3. Test all-cooled state returns `gemini_rate_limited`.

### Task 4: Update Docs

**Files:**
- Modify: `README.md`

**Steps:**
1. Replace `GEMINI_API_KEY` references with `GEMINI_API_KEYS`.
2. Document JSON array format.
3. Mention automatic cooldown/failover.

### Task 5: Verify

Run:

```bash
npm run typecheck
npm test
```

