# Console Admin Tabs Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Turn the Console sidebar entries into working read-only admin pages.

**Architecture:** Extend `ContextStore` with global event and system status helpers, add two admin routes, then refactor `ConsolePage` into tabbed panels. Keep all views read-only and reuse existing D1/KV data.

**Tech Stack:** TypeScript, Cloudflare Workers, Hono, Preact, Vitest.

---

### Task 1: Backend Admin Data

**Files:**
- Modify: `src/services/context-store.ts`
- Modify: `src/routes/admin.ts`

**Steps:**
1. Add `listEvents({ limit, jobId, type })` to read global events joined with job title/status.
2. Add `getSystemStatus(env)` helper in `admin.ts` or route-local code.
3. Add `GET /api/admin/events`.
4. Add `GET /api/admin/system`.

### Task 2: Frontend Console Tabs

**Files:**
- Modify: `src/public/app.tsx`

**Steps:**
1. Add `ConsoleTab` type and `activeTab` state.
2. Wire sidebar buttons to set active tab.
3. Keep current history layout in `history`.
4. Add jobs table panel.
5. Add global events panel.
6. Add system settings panel.

### Task 3: Styling

**Files:**
- Modify: `src/public/styles.css`

**Steps:**
1. Add stable grid classes for tab content.
2. Add table/list styling for jobs and events.
3. Add compact status rows for settings.
4. Preserve mobile behavior.

### Task 4: Tests

**Files:**
- Modify: `test/integration.test.ts`

**Steps:**
1. Add fake D1 responses for admin events/system.
2. Assert admin routes require auth.
3. Assert system response contains counts, not secret values.

### Task 5: Verify

Run:

```bash
npm run typecheck
npm test
```

