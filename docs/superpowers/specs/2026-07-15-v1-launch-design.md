# Pretty Parcel v1 Launch — Design

**Date:** 2026-07-15
**Status:** Approved

## Goal

Finish remaining development, add an end-to-end test, and deploy the app to
production on Cloudflare (Workers + D1 + R2), using the existing Cloudflare
account. A custom domain (Hostinger-registered) is attached later via DNS.

## Scope decisions

- **Payments:** COD only for v1. Razorpay deferred to its own project.
- **OTP delivery:** MSG91 SMS, gated behind env vars so it activates when
  DLT registration is approved. Until then `OTP_DEV_MODE=true` stays on.
- **Hosting:** Cloudflare as designed. Hostinger is only the (future)
  domain registrar; no backend port.

## Development remaining

### 1. Restock on cancel (bug fix)
In the admin order-status handler in `server/index.ts`: when status changes
to `cancelled` (and the previous status was not already `cancelled`), restore
each order item's quantity to `products.stock_quantity`. Removes the existing
`TODO` at `server/index.ts:644`.

### 2. MSG91 OTP delivery
In the send-OTP handler: if `MSG91_AUTH_KEY` and `MSG91_TEMPLATE_ID` are set
and `OTP_DEV_MODE` is not `"true"`, POST the code to MSG91's OTP API
(`https://control.msg91.com/api/v5/otp`) via `fetch`. On MSG91 failure,
return an error (do not silently strand the user). Dev-mode behavior
(code echoed in response) unchanged when vars are absent. No new deps.

### 3. Re-enable R2 image uploads
Uncomment the `[[r2_buckets]]` binding in `wrangler.toml`. The upload
pipeline code already exists and checks for the optional binding. Bucket
creation is a deploy step.

## Testing

- **E2E API journey script** (`scripts/e2e.mjs`, plain Node, zero deps),
  run against `pnpm api:dev` on :8787:
  browse catalog → send/verify OTP (dev mode) → place order → assert stock
  decremented → assert totals are server-computed → admin login → cancel
  order → assert stock restored. Exits non-zero on any failed assertion.
- **Browser smoke pass** of home, product page, cart/checkout, admin
  screens against the local build before deploy.
- `pnpm typecheck` before every commit (repo rule).

## Deployment steps

1. `wrangler d1 create pretty-parcel-db` → paste real `database_id` into
   `wrangler.toml`.
2. `wrangler r2 bucket create pretty-parcel-images` (name per existing
   binding config).
3. Production vars: real admin mobile in `ADMIN_MOBILES`,
   `OTP_DEV_MODE=true` for now; MSG91 secrets via `wrangler secret put`
   when available.
4. `pnpm db:migrate && pnpm db:seed` (remote), then `pnpm deploy`.
5. Verify live at `*.workers.dev` (repeat E2E journey against prod URL).
6. Later: attach custom domain to the Worker; point Hostinger DNS at it.

## Explicitly deferred

- Razorpay payments
- Real SMS until DLT approval (flag flip, no code change)
- Custom domain attachment
- Restock for flows other than admin cancel
