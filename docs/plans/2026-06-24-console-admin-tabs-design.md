# Console Admin Tabs Design

**Goal:** Make the Console sidebar entries real, openable admin pages instead of static visual placeholders.

## Scope

The Console will have four tabs:

- `history`: Existing job history list with selected job snapshot.
- `jobs`: Read-only operations table for recent jobs.
- `events`: Read-only global event stream with optional selected-job focus.
- `settings`: Read-only runtime status page for mode, queue, proxy, Gemini key pool, D1, and KV.

This pass does not add destructive actions, job replay, queue controls, or secret editing.

## Backend

Existing admin auth stays unchanged: every `/api/admin/*` request requires `Authorization: Bearer <ADMIN_TOKEN>`.

Add:

- `GET /api/admin/events?limit=50&jobId=&type=`
  Returns global events joined with job metadata where possible.
- `GET /api/admin/system`
  Returns non-secret system status: app env, Gemini mode, queue enabled, proxy configured, Gemini key count and cooled count, and whether D1/KV bindings are present.

Secrets are never returned. Gemini key state uses hashes internally and exposes only counts.

## Frontend

`ConsolePage` gets:

```ts
type ConsoleTab = "history" | "jobs" | "events" | "settings";
```

The left sidebar sets `activeTab`. Each tab renders a distinct page in the main content area. History keeps the current two-column behavior. Jobs, events, and settings use dense admin panels rather than marketing cards.

## Error Handling

Each tab uses the existing admin token. A failed admin request shows a compact error inside Console and keeps the current tab visible. Snapshot remains best-effort because it is a public job endpoint.

## Tests

Add integration tests for:

- Admin events require auth and return event rows.
- Admin system requires auth and hides secret values while reporting configured counts.

