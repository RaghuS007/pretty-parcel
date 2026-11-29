# Pretty Parcel — AI Agent Guide

E-commerce app ("The Pretty Parcel by Neems", Indian jewellery/hair accessories).
One repo, one Hostinger deployment: Expo web build (static assets) + Node.js API,
served by a single Node process, backed by MySQL.

## Stack
- **Frontend**: Expo 57 / React Native 0.86, expo-router (file-based routes in `app/`), Zustand + AsyncStorage. Read https://docs.expo.dev/versions/v57.0.0/ before writing Expo code — APIs changed.
- **Backend**: Node.js 20 app, plain TS — `server/index.ts` (router/handlers, unchanged from the original Cloudflare Worker design), `server/lib.ts` (auth, serializers, shared types). `server/node-entry.ts` is the Hostinger/Passenger startup file: it serves `/api/*` through `index.ts`'s `fetch(req, env)` handler and everything else as static files from `dist/`. `server/mysql-db.ts` and `server/local-images.ts` are the MySQL and local-disk adapters `env.DB`/`env.IMAGES` are backed by. MySQL schema: `server/schema.mysql.sql`, seed data: `server/seed.mysql.sql`.

## Commands
```bash
pnpm install              # deps (pnpm only; workspace allowlists workerd/esbuild builds)
pnpm typecheck            # tsc for app AND server — run before every commit
pnpm start / pnpm web     # Expo dev
pnpm build                # expo export --platform web, using .env.production's EXPO_PUBLIC_API_URL=/api
pnpm host:build           # compile server/ to server-dist/ (CommonJS, for Hostinger's Node app)
pnpm host:start           # run the compiled server locally (needs DB_HOST/DB_USER/DB_PASSWORD/DB_NAME env vars)
```
## Hostinger deployment (theprettyparcel.in)
Git auto-deploy from `main` — every push to `main` rebuilds and redeploys the live site.
Hostinger build settings: package manager **pnpm** (no package-lock.json — don't add one), app type `express`,
build script `build:hostinger`, entry file `server-dist/node-entry.js`, Node 22.
Runtime env vars (set in hPanel / Hostinger API, never committed): `DB_HOST=127.0.0.1`, `DB_PORT=3306`,
`DB_USER`, `DB_PASSWORD`, `DB_NAME`, `ADMIN_MOBILES`, `OTP_DEV_MODE`.

No test suite exists. Verify API changes with `pnpm host:build && pnpm host:start` + curl, against a local or tunneled MySQL.

One-time MySQL setup (local dev or Hostinger's hPanel → MySQL Databases):
```bash
mysql -h <host> -P <port> -u <user> -p <database> < server/schema.mysql.sql
mysql -h <host> -P <port> -u <user> -p <database> < server/seed.mysql.sql
```

## Architecture rules
- **Repository pattern is the seam**: screens call interfaces in `src/repository/types.ts` only. `src/repository/index.ts` picks `MockRepository` (AsyncStorage, offline demo) vs `ApiRepository` (live backend) based on `EXPO_PUBLIC_API_URL` env var (empty ⇒ mock). Never call `fetch` from screens.
- **Money**: DB + API use integer **paise** (`pricePaise`); frontend `Product.price` is **rupees**. `ApiRepository` converts (`/100`). Coupons: `pct` value = percent, `flat` value = whole rupees.
- **Auth**: OTP login → HttpOnly `pp_session` cookie (SHA-256 hashed in MySQL `sessions`). Admin = mobile listed in `ADMIN_MOBILES` env var (default `9999999999`). Admin routes are enforced **server-side** (`withAdmin`); client-side guards are cosmetic only.
- **Server is price-authoritative**: `POST /api/orders` recomputes subtotal/coupon/shipping from MySQL, ignores client totals. Shipping constants in `server/lib.ts` mirror `THEME.layout` in `src/constants/theme.ts` — change both together.
- **OTP delivery**: no SMS gateway; `OTP_DEV_MODE=true` returns the code in the send-otp response. Mock mode OTP is `123456`.

## Key paths
- `app/` — screens: `(tabs)/` shop/cart/account, `admin/` back-office, `auth/` OTP login
- `src/repository/` — data access seam (types, Mock, Api, selector)
- `src/data/types.ts` — canonical frontend types; `src/data/mockProducts.ts` — demo catalog (mirrored in `server/seed.mysql.sql`)
- `src/store/useStore.ts` — Zustand store (cart, wishlist, user, orders)
- `server/` — the entire backend; `docs/API.md` — full endpoint contract

## Gotchas
- `server/` has its own tsconfig (`server/tsconfig.json` for typechecking against Node types, `server/tsconfig.build.json` for the actual Hostinger build output); it is excluded from the root Expo tsconfig.
- `wrangler.toml` and `server/wrangler.dev.toml` are leftover from this project's original Cloudflare Worker + D1 design and are no longer used — the app now runs as a plain Node.js app on Hostinger.
- Seeds use `INSERT IGNORE` — re-running never clobbers admin edits.
- Order ids: API `order.id` is an internal UUID; customers see `orderNumber` (`PP-ORD-…`); admin status updates key on `orderNumber`.
