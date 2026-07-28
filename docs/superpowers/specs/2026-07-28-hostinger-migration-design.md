# Hostinger migration: Cloudflare Worker + D1 → Node.js + MySQL

**Date:** 2026-07-28
**Status:** Approved for planning

## Context

Pretty Parcel is currently architected as a single Cloudflare deployment: a Worker
(`server/index.ts` + `server/lib.ts`) serving `/api/*`, backed by D1 (SQLite), with the
Expo static web export (`dist/`) served as Cloudflare assets from the same origin
(`wrangler.toml`, `[assets] run_worker_first = ["/api/*"]`).

The target host is now **Hostinger Business Web Hosting**, which offers:
- A Node.js app slot (hPanel → Advanced → Node.js), running under Phusion Passenger.
- MySQL databases (hPanel → Advanced → MySQL Databases). No D1/SQLite-as-a-service, no R2.

There is no production data in D1 yet (`wrangler.toml` still has a placeholder
`database_id`) — this is a pre-launch cutover, not a live-data migration.

Two build-time bugs were also observed and are folded into this work:
1. `expo export` writes to `dist/`, but Hostinger's build step reported
   "No output directory found after build" — a build-output-path mismatch that
   resolves naturally once the Hostinger app is pointed at the right directory
   (see Deployment section).
2. `.env` has `EXPO_PUBLIC_API_URL=http://localhost:8787/api`. The safety guard in
   `src/repository/ApiRepository.ts` detects `localhost` in a production web build and
   silently forces mock-repository mode — the deployed site would show fake demo data
   only. Must be fixed as part of this change.

## Goals

- Run the entire app (static frontend + API) on one Hostinger Node.js app, no Cloudflare
  dependency.
- Preserve all existing business logic in `server/index.ts` / `server/lib.ts`
  byte-for-byte where possible — only the DB dialect and image-storage backend change.
- Replace D1 with MySQL (Hostinger-native).
- Replace R2 image storage with local disk storage under the Node app.
- Fix the `EXPO_PUBLIC_API_URL` / mock-mode bug as part of the cutover.

## Non-goals

- No data migration script (pre-launch, seed data only).
- No SMS gateway integration (`OTP_DEV_MODE` behavior is unchanged by this work, just
  called out as something to flip before real launch).
- No change to frontend code, `src/repository/*`, Zustand store, or any UI.
- No incremental D1 migration history preserved — the 3 SQLite migration files are
  consolidated into one MySQL schema file, since there's no real deployed history to
  replay.

## Architecture

Node's built-in `fetch` implementation (undici, stable since Node 18, used via Node 20
LTS here) provides Web-standard `Request`, `Response`, `Headers`, and `FormData` —
including native `multipart/form-data` parsing for `request.formData()`. This is exactly
what `server/index.ts`'s `fetch(req, env)` handler already uses. That makes a thin
adapter possible instead of a rewrite:

```
Hostinger Node app (Passenger)
  └─ server/node-entry.ts   (new — Passenger startup file)
       ├─ builds a Web Request from each incoming http.IncomingMessage
       ├─ path starts with /api/  → calls existing worker.fetch(request, env)
       ├─ otherwise                → serves static file from dist/
       └─ converts the Web Response back to http.ServerResponse

  env passed to worker.fetch():
    DB      → server/mysql-db.ts      (new — D1Database-shaped adapter over mysql2)
    IMAGES  → server/local-images.ts  (new — R2Bucket-shaped adapter over local disk)
    ADMIN_MOBILES, OTP_DEV_MODE → from process.env, same as today's wrangler vars
```

`server/index.ts` and `server/lib.ts` keep their existing signatures
(`fetch(req: Request, env: Env)`, `env.DB.prepare(...).bind(...).all()/.first()/.run()`,
`env.DB.batch([...])`, `env.IMAGES.put/get/delete`). Only the following call sites change,
because they use SQLite-specific SQL:

| Location | Current (SQLite/D1) | New (MySQL) |
|---|---|---|
| `lib.ts: getSessionUser` | `s.expires_at > unixepoch()` | `s.expires_at > UNIX_TIMESTAMP()` |
| `index.ts: verifyOtp` | `DELETE ... WHERE expires_at < unixepoch()` | `... < UNIX_TIMESTAMP()` |
| `index.ts: updateProduct` | `updated_at = unixepoch()` | `updated_at = UNIX_TIMESTAMP()` |
| `index.ts: sendOtp` | `INSERT ... ON CONFLICT(mobile) DO UPDATE SET ... excluded.col` | `INSERT ... ON DUPLICATE KEY UPDATE col = VALUES(col)` |
| `index.ts: verifyOtp` (users upsert) | same `ON CONFLICT` pattern | same `ON DUPLICATE KEY UPDATE` rewrite |
| `index.ts: createOrder` stock decrement | `stock_quantity - ?1 ... >= ?1` (numbered placeholder) | `stock_quantity - ? ... >= ?` (qty bound twice) |

Everything else — routing, validation, pricing/coupon math, session cookie logic,
stock-race compensation, serializers — is unchanged.

### `server/mysql-db.ts` (D1Database-shaped adapter)

Wraps a `mysql2/promise` connection pool. Implements the subset of the D1 API actually
used by `index.ts`/`lib.ts`:

- `prepare(sql)` → returns an object with `.bind(...args)`, and `.bind(...)` returns
  an object with `.all<T>()`, `.first<T>()`, `.run()` (matching D1's return shapes:
  `.all()` → `{ results: T[] }`, `.run()` → `{ meta: { changes: number } }`).
- `batch(statements)` → runs all statements against a single connection inside a MySQL
  transaction: `BEGIN` → execute each statement in order, collecting per-statement
  results (so `createOrder`'s `results.slice(1 + products.length)` indexing keeps
  working) → `COMMIT`. Rolls back only if a statement throws (e.g. a real DB error),
  **not** when a guarded `UPDATE` matches zero rows — this matches D1's batch semantics
  exactly, which `createOrder`'s manual compensation logic depends on.

### `server/local-images.ts` (R2Bucket-shaped adapter)

- `put(key, stream, { httpMetadata })` → writes the stream to
  `<app-root>/uploads/<key>`, creating parent dirs as needed. Content-type is recorded
  in a small sidecar (e.g. `<key>.meta.json`) since local disk has no built-in metadata.
- `get(key)` → returns `{ body: ReadableStream, httpMetadata: { contentType } }` or
  `null` if missing.
- `delete(key)` → removes the file and its sidecar.
- The existing `SAFE_IMAGE_KEY_RE` allowlist in `index.ts` already constrains `key` to
  `products/<safe-chars>.(jpg|jpeg|png|webp)`, so this adapter does not need its own
  path-traversal guard beyond trusting that pattern is still enforced upstream (it is,
  unchanged).

### `server/node-entry.ts` (Passenger startup file)

- Reads MySQL connection info and app vars from environment (`DB_HOST`, `DB_PORT`,
  `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `ADMIN_MOBILES`, `OTP_DEV_MODE`) — set in
  hPanel's Node.js app environment-variables UI, not committed to the repo.
- For every request: build a `Request` (method, headers, and body stream for
  methods that carry one), call `worker.fetch(request, env)` when the path starts with
  `/api/`, otherwise resolve the path against `dist/` (serving `index.html` /
  per-route `.html` files as Expo's static export already produces per-route pages —
  no SPA catch-all rewriting needed beyond a 404 fallback to `dist/+not-found.html`).
- Convert the resulting `Response` back to the Node response: status, headers
  (including multi-value `Set-Cookie`), and pipe the body.
- Listens on the port Passenger assigns (`process.env.PORT`).

### Schema

`server/migrations/0001_init.sql` + `0002_product_is_active.sql` +
`0003_product_stock.sql` are consolidated into one `server/schema.mysql.sql`, written
directly in final form (no incremental ALTERs needed since there's no deployed DB to
migrate):

- `TEXT PRIMARY KEY` → `VARCHAR(64) PRIMARY KEY` (ids are UUIDs/short codes, well
  under 64 chars).
- `REAL` (rating) → `DOUBLE`.
- `INTEGER NOT NULL DEFAULT (unixepoch())` → `INT NOT NULL DEFAULT (UNIX_TIMESTAMP())`
  (MySQL 8.0.13+ supports expression defaults; Hostinger's MySQL is 8.x).
- `CREATE INDEX IF NOT EXISTS` → plain `CREATE INDEX` (MySQL's `IF NOT EXISTS` support
  for indexes is inconsistent across versions; the schema file is run once against a
  fresh DB, so this doesn't need re-run safety).
- `CHECK (...)` constraints carry over as-is (enforced since MySQL 8.0.16).
- `ON DELETE CASCADE` on `order_items.order_id` carries over as-is (InnoDB, MySQL's
  default engine, supports it).

`server/seed.sql`: `INSERT OR IGNORE` → `INSERT IGNORE`, otherwise unchanged.

## Configuration & environment fix

- `.env`'s `EXPO_PUBLIC_API_URL=http://localhost:8787/api` is a **local-dev-only**
  value. For the Hostinger build, the production env must set
  `EXPO_PUBLIC_API_URL=/api` (relative, same-origin — the Node app now serves both
  the static build and `/api/*` from one origin, same as the Cloudflare design did).
  This also means the `containsLocalhost` mock-mode guard in `ApiRepository.ts` never
  triggers, and the real backend is used.
- New required env vars for the Node app (set in hPanel, not committed):
  `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `ADMIN_MOBILES`,
  `OTP_DEV_MODE`. `OTP_DEV_MODE` should be set to `false` before real launch (currently
  `true` everywhere, including this design) — noted as a launch-readiness follow-up,
  out of scope to build an SMS gateway here.

## Deployment on Hostinger

- hPanel Node.js app: set the **application startup file** to `server/node-entry.js`
  (compiled) or configure it to run via a start script; set **Node version** to 20.x.
  Build command: `npm install && npm run build:server && npm run build` (Expo export)
  or equivalent — exact script wiring is an implementation detail for the plan.
- The build-output-path error ("No output directory found") goes away once the
  Node app serves `dist/` itself via `node-entry.ts`, rather than Hostinger's generic
  static-site build step looking for a specific folder — there is no separate "static
  site" deploy step anymore, just the one Node app.
- `uploads/` directory must be writable by the Node app process and persist across
  deploys (Hostinger Node app storage persists between deploys; only a fresh app
  creation would need `uploads/` recreated).

## Testing

- `pnpm typecheck` must pass for `server/` against the new adapters (module boundary:
  `mysql-db.ts` and `local-images.ts` satisfy the same `D1Database`/`R2Bucket`-shaped
  interfaces `Env` currently declares in `lib.ts`, so `index.ts` needs no type changes
  beyond `Env.DB`/`Env.IMAGES` typing to the new interfaces).
- Manual end-to-end verification against a local MySQL instance (or Hostinger's remote
  MySQL over an SSH tunnel / whitelisted IP) covering: OTP login, browse/search
  products, add to cart, checkout with and without a coupon, concurrent-checkout stock
  race (two near-simultaneous orders for the last unit of a product), admin
  product create/edit with image upload, admin order status update.
- Per this repo's testing convention, prefer exercising these flows through the existing
  Playwright e2e setup (`tests/e2e/`) pointed at the Node server + MySQL, rather than
  new unit tests for the adapters.

## Open questions / follow-ups (not blocking this migration)

- SMS gateway integration to turn off `OTP_DEV_MODE` for real launch — separate task.
- Whether Hostinger Business Web Hosting's Node app supports long-lived MySQL
  connection pools well, or whether `mysql-db.ts` should use short-lived connections
  per request — to be confirmed during implementation/testing against the actual
  hosting environment.
