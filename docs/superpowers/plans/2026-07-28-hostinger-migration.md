# Hostinger Migration (Worker+D1 → Node+MySQL) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Pretty Parcel entirely on Hostinger Business Web Hosting (Node.js app + MySQL), replacing the Cloudflare Worker + D1 + R2 architecture, while keeping `server/index.ts`'s route handlers and business logic unchanged.

**Architecture:** Node 20's built-in Web-standard `fetch`/`Request`/`Response`/`FormData` let the existing `fetch(req, env)` Worker handler run unmodified under a thin Node HTTP adapter. New adapter modules make `env.DB` (MySQL via `mysql2`) and `env.IMAGES` (local disk) match the shapes `index.ts`/`lib.ts` already call. A new Node entrypoint serves `/api/*` through that handler and everything else as static files from `dist/`.

**Tech Stack:** Node.js 20.x, TypeScript, `mysql2` (new dependency), MySQL 8.x (Hostinger-provided). No new frameworks.

## Global Constraints

- Preserve `server/index.ts` / `server/lib.ts` route logic and validation byte-for-byte except where SQLite-specific SQL must change to MySQL syntax (see spec table).
- No data migration script — pre-launch, seed data only (per `docs/superpowers/specs/2026-07-28-hostinger-migration-design.md`).
- No SMS gateway work; `OTP_DEV_MODE` behavior unchanged.
- No frontend/UI code changes.
- One new runtime dependency only: `mysql2`. Everything else uses Node built-ins.
- `pnpm typecheck` (`tsc --noEmit && tsc -p server`) must stay green after every task that touches `server/` or root TS.

---

### Task 1: Node-portable types and MySQL SQL dialect fixes

**Files:**
- Modify: `server/lib.ts`
- Modify: `server/index.ts`
- Modify: `server/tsconfig.json`
- Modify: `package.json`

**Interfaces:**
- Produces: `Db`, `DbStatement`, `DbAllResult<T>`, `DbRunResult`, `ImageObject`, `ImageStore` (all exported from `server/lib.ts`) — these are the exact shapes Task 2 (`server/mysql-db.ts`) and Task 3 (`server/local-images.ts`) must implement.
- Produces: `Env` in `server/lib.ts` now typed as `{ DB: Db; IMAGES?: ImageStore; ADMIN_MOBILES: string; OTP_DEV_MODE?: string }`.

- [ ] **Step 1: Replace the D1/R2 ambient types in `server/lib.ts` with local interfaces**

In `server/lib.ts`, replace lines 1-11 (the file header comment and `Env` interface) with:

```ts
// Shared helpers for the Pretty Parcel API: env typing, JSON/CORS
// responses, session auth, and row → API-shape serializers.
// DB/ImageStore are Node-portable interfaces (see server/mysql-db.ts and
// server/local-images.ts for the concrete implementations) shaped after the
// Cloudflare D1Database / R2Bucket APIs this code originally targeted.

export interface DbAllResult<T> {
  results: T[];
}

export interface DbRunResult {
  meta: { changes: number };
}

export interface DbStatement {
  bind(...values: any[]): DbStatement;
  all<T>(): Promise<DbAllResult<T>>;
  first<T>(): Promise<T | null>;
  run(): Promise<DbRunResult>;
}

export interface Db {
  prepare(sql: string): DbStatement;
  batch(statements: DbStatement[]): Promise<DbRunResult[]>;
}

export interface ImageObject {
  body: ReadableStream;
  httpMetadata?: { contentType?: string };
}

export interface ImageStore {
  put(key: string, stream: ReadableStream, opts: { httpMetadata?: { contentType?: string } }): Promise<void>;
  get(key: string): Promise<ImageObject | null>;
  delete(key: string): Promise<void>;
}

export interface Env {
  DB: Db;
  IMAGES?: ImageStore;
  /** Comma-separated mobile numbers granted the admin role at login. */
  ADMIN_MOBILES: string;
  /** "true" (default) returns the generated OTP in the send-otp response — no SMS provider is wired up. */
  OTP_DEV_MODE?: string;
}
```

- [ ] **Step 2: Fix the SQLite-only `unixepoch()` call in `getSessionUser`**

In `server/lib.ts`, in `getSessionUser`, replace:

```ts
  const row = await env.DB.prepare(
    `SELECT u.mobile, u.name, u.role FROM sessions s JOIN users u ON u.mobile = s.mobile
     WHERE s.token_hash = ? AND s.expires_at > unixepoch()`
  ).bind(tokenHash).first<SessionUser>();
```

with:

```ts
  const row = await env.DB.prepare(
    `SELECT u.mobile, u.name, u.role FROM sessions s JOIN users u ON u.mobile = s.mobile
     WHERE s.token_hash = ? AND s.expires_at > UNIX_TIMESTAMP()`
  ).bind(tokenHash).first<SessionUser>();
```

- [ ] **Step 3: Fix the three SQLite-only call sites in `server/index.ts`**

In `sendOtp`, replace the upsert:

```ts
  await env.DB.prepare(
    `INSERT INTO otp_codes (mobile, code, expires_at, attempts, last_sent_at)
     VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(mobile) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at,
       attempts = 0, last_sent_at = excluded.last_sent_at`
  ).bind(mobile, await sha256Hex(code), now + OTP_TTL_SECONDS, now).run();
```

with:

```ts
  await env.DB.prepare(
    `INSERT INTO otp_codes (mobile, code, expires_at, attempts, last_sent_at)
     VALUES (?, ?, ?, 0, ?) AS new
     ON DUPLICATE KEY UPDATE code = new.code, expires_at = new.expires_at,
       attempts = 0, last_sent_at = new.last_sent_at`
  ).bind(mobile, await sha256Hex(code), now + OTP_TTL_SECONDS, now).run();
```

In `verifyOtp`, replace the users upsert and the session cleanup:

```ts
  const role = isAdminMobile(env, mobile) ? "admin" : "customer";
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM otp_codes WHERE mobile = ?").bind(mobile),
    env.DB.prepare(
      `INSERT INTO users (mobile, name, role) VALUES (?, ?, ?)
       ON CONFLICT(mobile) DO UPDATE SET
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE users.name END,
         role = excluded.role`
    ).bind(mobile, name, role),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < unixepoch()"),
    env.DB.prepare("INSERT INTO sessions (token_hash, mobile, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Hex(token), mobile, now + SESSION_TTL_SECONDS),
  ]);
```

with:

```ts
  const role = isAdminMobile(env, mobile) ? "admin" : "customer";
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM otp_codes WHERE mobile = ?").bind(mobile),
    env.DB.prepare(
      `INSERT INTO users (mobile, name, role) VALUES (?, ?, ?) AS new
       ON DUPLICATE KEY UPDATE
         name = CASE WHEN new.name != '' THEN new.name ELSE users.name END,
         role = new.role`
    ).bind(mobile, name, role),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < UNIX_TIMESTAMP()"),
    env.DB.prepare("INSERT INTO sessions (token_hash, mobile, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Hex(token), mobile, now + SESSION_TTL_SECONDS),
  ]);
```

In `updateProduct`, replace:

```ts
  await env.DB.prepare(
    `UPDATE products SET name = ?, price_paise = ?, mrp_paise = ?, bestseller = ?, is_new = ?,
       tags = ?, material = ?, collection = ?, images = ?, is_active = ?, stock_quantity = ?, updated_at = unixepoch()
     WHERE id = ?`
  ).bind(
```

with:

```ts
  await env.DB.prepare(
    `UPDATE products SET name = ?, price_paise = ?, mrp_paise = ?, bestseller = ?, is_new = ?,
       tags = ?, material = ?, collection = ?, images = ?, is_active = ?, stock_quantity = ?, updated_at = UNIX_TIMESTAMP()
     WHERE id = ?`
  ).bind(
```

In `createOrder`, replace the numbered-placeholder stock decrement:

```ts
    ...products.map((p) =>
      env.DB.prepare(
        "UPDATE products SET stock_quantity = stock_quantity - ?1 WHERE id = ?2 AND stock_quantity >= ?1"
      ).bind(qtyById.get(p.id)!, p.id)
    ),
```

with:

```ts
    ...products.map((p) =>
      env.DB.prepare(
        "UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?"
      ).bind(qtyById.get(p.id)!, p.id, qtyById.get(p.id)!)
    ),
```

- [ ] **Step 4: Remove the Cloudflare `ExportedHandler` type from `server/index.ts`**

Replace:

```ts
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
```

with:

```ts
type WorkerHandler = { fetch(req: Request, env: Env): Promise<Response> };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
```

And replace the closing:

```ts
  },
} satisfies ExportedHandler<Env>;
```

with:

```ts
  },
} satisfies WorkerHandler;
```

- [ ] **Step 5: Swap `server/tsconfig.json` from Workers types to Node types**

Replace the whole file with:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "types": ["node"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "isolatedModules": true
  },
  "include": ["./**/*.ts"]
}
```

- [ ] **Step 6: Update `package.json` devDependencies and add `engines`**

In `package.json`, remove the `"@cloudflare/workers-types": "^5.20260708.1"` line from `devDependencies`, add `"@types/node": "^20.14.0"`, and add an `"engines"` field (top level, alongside `"private": true`):

```json
  "engines": {
    "node": ">=20"
  },
```

- [ ] **Step 7: Install and typecheck**

Run: `pnpm install`
Run: `pnpm typecheck`

Expected: both commands succeed with no errors. If `tsc -p server` reports that `Request`, `Response`, `Headers`, `FormData`, or `File` are not found, `@types/node` on this system doesn't ship the ambient fetch-API globals — add `"lib": ["ES2022", "DOM"]` to `server/tsconfig.json`'s `compilerOptions` (safe: it only adds type declarations, not runtime browser APIs) and re-run `pnpm typecheck`.

- [ ] **Step 8: Commit**

```bash
git add server/lib.ts server/index.ts server/tsconfig.json package.json pnpm-lock.yaml
git commit -m "refactor: make server types and SQL Node/MySQL-portable"
```

---

### Task 2: MySQL adapter (`server/mysql-db.ts`)

**Files:**
- Create: `server/mysql-db.ts`

**Interfaces:**
- Consumes: `Db`, `DbStatement`, `DbAllResult<T>`, `DbRunResult` from `server/lib.ts` (Task 1).
- Produces: `MysqlDb` class — `new MysqlDb(options: mysql.PoolOptions)` implementing `Db`. Used by Task 5 (`server/node-entry.ts`) as `env.DB`.

- [ ] **Step 1: Add the `mysql2` dependency**

Run: `pnpm add mysql2`

- [ ] **Step 2: Write `server/mysql-db.ts`**

```ts
// D1Database-shaped adapter over mysql2, for running server/index.ts's
// fetch(req, env) handler against MySQL instead of Cloudflare D1.
//
// Uses pool.query() (client-side parameter interpolation) rather than
// pool.execute() (server-side prepared statements): mysql2's prepared-
// statement protocol has known issues binding LIMIT/OFFSET parameters on
// some MySQL/MariaDB versions, which listProducts() relies on.
import mysql from "mysql2/promise";
import type { Db, DbStatement, DbAllResult, DbRunResult } from "./lib";

class MysqlStatement implements DbStatement {
  constructor(
    private pool: mysql.Pool,
    private sql: string,
    private params: any[] = []
  ) {}

  bind(...values: any[]): DbStatement {
    return new MysqlStatement(this.pool, this.sql, values);
  }

  async all<T>(): Promise<DbAllResult<T>> {
    const [rows] = await this.pool.query(this.sql, this.params);
    return { results: rows as T[] };
  }

  async first<T>(): Promise<T | null> {
    const [rows] = await this.pool.query(this.sql, this.params);
    const list = rows as T[];
    return list[0] ?? null;
  }

  async run(): Promise<DbRunResult> {
    const [result] = await this.pool.query(this.sql, this.params);
    const header = result as mysql.ResultSetHeader;
    return { meta: { changes: header.affectedRows ?? 0 } };
  }

  /** Internal accessor used by MysqlDb.batch() to run this statement on a transaction connection. */
  get _sqlAndParams(): { sql: string; params: any[] } {
    return { sql: this.sql, params: this.params };
  }
}

export class MysqlDb implements Db {
  private pool: mysql.Pool;

  constructor(options: mysql.PoolOptions) {
    this.pool = mysql.createPool(options);
  }

  prepare(sql: string): DbStatement {
    return new MysqlStatement(this.pool, sql, []);
  }

  // Runs all statements on one connection inside a transaction. Matches D1's
  // batch() semantics: rolls back only if a statement throws — a guarded
  // UPDATE that matches zero rows does NOT throw, it just reports
  // meta.changes = 0, and the batch still commits. createOrder()'s stock-race
  // compensation logic in server/index.ts depends on this exact behavior.
  async batch(statements: DbStatement[]): Promise<DbRunResult[]> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const results: DbRunResult[] = [];
      for (const stmt of statements) {
        const { sql, params } = (stmt as MysqlStatement)._sqlAndParams;
        const [result] = await conn.query(sql, params);
        const header = result as mysql.ResultSetHeader;
        results.push({ meta: { changes: header.affectedRows ?? 0 } });
      }
      await conn.commit();
      return results;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}
```

- [ ] **Step 3: Typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add server/mysql-db.ts package.json pnpm-lock.yaml
git commit -m "feat: add MySQL-backed D1Database-shaped adapter"
```

---

### Task 3: Local disk image adapter (`server/local-images.ts`)

**Files:**
- Create: `server/local-images.ts`

**Interfaces:**
- Consumes: `ImageStore`, `ImageObject` from `server/lib.ts` (Task 1).
- Produces: `LocalImageStore` class — `new LocalImageStore(root: string)` implementing `ImageStore`. Used by Task 5 (`server/node-entry.ts`) as `env.IMAGES`.

- [ ] **Step 1: Write `server/local-images.ts`**

```ts
// R2Bucket-shaped adapter over local disk, for Hostinger deployment where no
// object storage service is configured. Content-type isn't a native
// filesystem attribute, so it's recorded in a small JSON sidecar per file.
//
// server/index.ts's SAFE_IMAGE_KEY_RE already restricts keys to
// products/<safe-chars>.(jpg|jpeg|png|webp) before any of these methods are
// called, so this adapter does not re-validate the key against path
// traversal itself.
import { createWriteStream, createReadStream, existsSync } from "node:fs";
import { mkdir, unlink, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { ImageStore, ImageObject } from "./lib";

export class LocalImageStore implements ImageStore {
  constructor(private root: string) {}

  private filePath(key: string): string {
    return join(this.root, key);
  }

  private metaPath(key: string): string {
    return join(this.root, `${key}.meta.json`);
  }

  async put(key: string, stream: ReadableStream, opts: { httpMetadata?: { contentType?: string } }): Promise<void> {
    const filePath = this.filePath(key);
    await mkdir(dirname(filePath), { recursive: true });
    const nodeStream = Readable.fromWeb(stream as any);
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(filePath);
      nodeStream.pipe(out);
      out.on("finish", resolve);
      out.on("error", reject);
      nodeStream.on("error", reject);
    });
    await writeFile(
      this.metaPath(key),
      JSON.stringify({ contentType: opts.httpMetadata?.contentType || "application/octet-stream" })
    );
  }

  async get(key: string): Promise<ImageObject | null> {
    const filePath = this.filePath(key);
    if (!existsSync(filePath)) return null;
    let contentType = "application/octet-stream";
    try {
      const meta = JSON.parse(await readFile(this.metaPath(key), "utf-8"));
      if (typeof meta.contentType === "string") contentType = meta.contentType;
    } catch {
      // No sidecar (shouldn't happen for files written via put()) — fall back to the default above.
    }
    const body = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
    return { body, httpMetadata: { contentType } };
  }

  async delete(key: string): Promise<void> {
    const filePath = this.filePath(key);
    const metaPath = this.metaPath(key);
    if (existsSync(filePath)) await unlink(filePath);
    if (existsSync(metaPath)) await unlink(metaPath);
  }
}
```

- [ ] **Step 2: Typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add server/local-images.ts
git commit -m "feat: add local-disk image storage adapter"
```

---

### Task 4: MySQL schema and seed data

**Files:**
- Create: `server/schema.mysql.sql`
- Create: `server/seed.mysql.sql`

**Interfaces:**
- Produces: the table structure Task 2's `MysqlDb` and all of `server/index.ts`/`server/lib.ts`'s queries run against. Column names and types must match `ProductRow`, `OrderRow`, `OrderItemRow`, `CouponRow`, `SessionUser` in `server/lib.ts`.

- [ ] **Step 1: Write `server/schema.mysql.sql`**

```sql
-- Pretty Parcel — MySQL schema (Hostinger). Money is stored in integer paise
-- unless noted. Consolidates the three D1/SQLite migrations
-- (0001_init, 0002_product_is_active, 0003_product_stock) into one file —
-- there is no deployed D1 database to replay incremental migrations against.

CREATE TABLE IF NOT EXISTS users (
  mobile VARCHAR(16) PRIMARY KEY,
  name VARCHAR(120) NOT NULL DEFAULT '',
  role VARCHAR(16) NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  created_at INT NOT NULL DEFAULT (UNIX_TIMESTAMP())
);

CREATE TABLE IF NOT EXISTS otp_codes (
  mobile VARCHAR(16) PRIMARY KEY,
  code VARCHAR(64) NOT NULL,
  expires_at INT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  last_sent_at INT NOT NULL DEFAULT (UNIX_TIMESTAMP())
);

-- Session tokens are stored as SHA-256 hashes; the raw token only lives in the cookie.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash VARCHAR(64) PRIMARY KEY,
  mobile VARCHAR(16) NOT NULL,
  expires_at INT NOT NULL,
  created_at INT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
  FOREIGN KEY (mobile) REFERENCES users(mobile)
);
CREATE INDEX idx_sessions_mobile ON sessions(mobile);

CREATE TABLE IF NOT EXISTS products (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  cat VARCHAR(20) NOT NULL CHECK (cat IN ('demi-fine', 'oxidised', 'hair')),
  sub VARCHAR(60) NOT NULL,
  price_paise INT NOT NULL,
  mrp_paise INT NOT NULL,
  material VARCHAR(200) NOT NULL DEFAULT '',
  collection VARCHAR(100) NOT NULL DEFAULT '',
  tags TEXT NOT NULL,               -- JSON string[]
  rating DOUBLE NOT NULL DEFAULT 0,
  reviews INT NOT NULL DEFAULT 0,
  bestseller TINYINT(1) NOT NULL DEFAULT 0,
  is_new TINYINT(1) NOT NULL DEFAULT 0,
  icon VARCHAR(60) NOT NULL DEFAULT '',
  images TEXT NOT NULL,             -- JSON string[] of URLs
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  stock_quantity INT NOT NULL DEFAULT 0,
  updated_at INT NOT NULL DEFAULT (UNIX_TIMESTAMP())
);

CREATE TABLE IF NOT EXISTS coupons (
  code VARCHAR(40) PRIMARY KEY,
  type VARCHAR(10) NOT NULL CHECK (type IN ('pct', 'flat')),
  value INT NOT NULL,               -- pct: percentage (10 = 10%); flat: whole rupees
  min_rupees INT,                   -- minimum subtotal in whole rupees, NULL = no minimum
  label VARCHAR(120) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id VARCHAR(64) PRIMARY KEY,                -- internal uuid
  order_number VARCHAR(40) NOT NULL UNIQUE,  -- customer-facing, e.g. PP-ORD-4821
  mobile VARCHAR(16) NOT NULL,
  subtotal_paise INT NOT NULL,
  discount_paise INT NOT NULL DEFAULT 0,
  shipping_paise INT NOT NULL DEFAULT 0,
  total_paise INT NOT NULL,
  coupon_code VARCHAR(40),
  payment_method VARCHAR(10) NOT NULL DEFAULT 'cod' CHECK (payment_method IN ('cod', 'upi', 'card')),
  status VARCHAR(20) NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'shipped', 'delivered', 'cancelled')),
  shipping_address TEXT NOT NULL,            -- JSON Address (src/data/types.ts)
  created_at INT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
  FOREIGN KEY (mobile) REFERENCES users(mobile)
);
CREATE INDEX idx_orders_mobile ON orders(mobile, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  order_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  qty INT NOT NULL,
  unit_price_paise INT NOT NULL,             -- price captured at checkout
  PRIMARY KEY (order_id, product_id),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);
```

- [ ] **Step 2: Write `server/seed.mysql.sql`**

```sql
-- Idempotent seed (INSERT IGNORE) mirroring src/data/mockProducts.ts.
-- Prices converted to paise (rupees * 100). Safe to re-run: never clobbers admin edits.

INSERT IGNORE INTO products (id, name, cat, sub, price_paise, mrp_paise, material, collection, tags, rating, reviews, bestseller, is_new, icon, images, stock_quantity) VALUES
  ('p01', 'Aurelia Layered Necklace', 'demi-fine', 'Necklaces', 149900, 189900, '18k rose-gold plated brass', 'Golden Hour', '["layered","rose-gold","minimal","everyday"]', 4.8, 32, 1, 0, 'necklace', '[]', 25),
  ('p02', 'Petal Drop Earrings', 'demi-fine', 'Earrings', 89900, 109900, 'Rose-gold plated, cubic zirconia', 'First Light', '["drop","rose-gold","party","zirconia"]', 4.7, 21, 1, 0, 'earring', '[]', 25),
  ('p03', 'Mira Chain Bracelet', 'demi-fine', 'Bracelets', 74900, 94900, 'Gold-tone stainless steel', 'Golden Hour', '["chain","minimal","everyday","stackable"]', 4.6, 14, 0, 1, 'bracelet', '[]', 25),
  ('p04', 'Solstice Stacking Rings (Set of 3)', 'demi-fine', 'Rings', 99900, 129900, 'Rose-gold plated brass', 'First Light', '["stackable","minimal","set","rose-gold"]', 4.9, 41, 1, 0, 'ring', '[]', 25),
  ('p05', 'Sia Pearl Anklet', 'demi-fine', 'Anklets', 64900, 79900, 'Freshwater pearl, gold-tone chain', 'Sea Whisper', '["pearl","dainty","summer"]', 4.5, 9, 0, 1, 'anklet', '[]', 25),
  ('p06', 'Noor Jewellery Set', 'demi-fine', 'Jewellery Sets', 249900, 319900, 'Rose-gold plated, zirconia', 'Golden Hour', '["set","party","gifting","zirconia","rose-gold"]', 4.8, 18, 0, 1, 'set', '[]', 25),
  ('p07', 'Rani Oxidised Choker', 'oxidised', 'Necklaces', 129900, 159900, 'Oxidised german silver', 'Raat Rani', '["oxidised","traditional","choker","festive"]', 4.9, 56, 1, 0, 'necklace', '[]', 25),
  ('p08', 'Jhilmil Jhumkas', 'oxidised', 'Earrings', 79900, 99900, 'Oxidised silver-tone alloy', 'Raat Rani', '["jhumka","oxidised","festive","traditional"]', 4.8, 63, 1, 0, 'jhumka', '[]', 25),
  ('p09', 'Tara Coin Pendant', 'oxidised', 'Pendants', 69900, 89900, 'Oxidised german silver', 'Mitti', '["coin","oxidised","boho","everyday"]', 4.6, 12, 0, 1, 'pendant', '[]', 25),
  ('p10', 'Meera Carved Bangles (Pair)', 'oxidised', 'Bangles', 109900, 139900, 'Oxidised brass, hand-carved', 'Mitti', '["bangles","oxidised","traditional","pair"]', 4.7, 24, 0, 0, 'bangle', '[]', 25),
  ('p11', 'Peach Blush Claw Clip', 'hair', 'Claw Clips', 39900, 49900, 'Cellulose acetate', 'Soft Hour', '["claw","peach","matte","everyday"]', 4.7, 48, 1, 0, 'claw', '[]', 25),
  ('p12', 'Ivory Pearl Hair Clip Duo', 'hair', 'Hair Clips', 34900, 44900, 'Faux pearl, gold-tone alloy', 'Soft Hour', '["pearl","clip","duo","party"]', 4.6, 17, 0, 1, 'clip', '[]', 25),
  ('p13', 'Velvet Ribbon Hair Band', 'hair', 'Hair Bands', 29900, 39900, 'Velvet over flexible frame', 'Soft Hour', '["band","velvet","minimal"]', 4.4, 8, 0, 0, 'band', '[]', 25),
  ('p14', 'Satin Scrunchie Trio', 'hair', 'Scrunchies', 32900, 42900, 'Mulberry satin', 'Soft Hour', '["scrunchie","satin","set","everyday"]', 4.8, 35, 1, 0, 'scrunchie', '[]', 25),
  ('p15', 'Grand Peach Bow', 'hair', 'Hair Bows', 44900, 54900, 'Structured satin bow', 'Soft Hour', '["bow","peach","statement","gifting"]', 4.9, 26, 0, 1, 'bow', '[]', 25),
  ('p16', 'Champa Flower Studs', 'oxidised', 'Earrings', 54900, 69900, 'Oxidised silver-tone alloy', 'Mitti', '["studs","oxidised","floral","everyday"]', 4.5, 11, 0, 1, 'earring', '[]', 25);

INSERT IGNORE INTO coupons (code, type, value, min_rupees, label, is_active) VALUES
  ('NEEMS10', 'pct', 10, NULL, '10% off', 1),
  ('PARCEL200', 'flat', 200, 1499, '₹200 off on ₹1,499+', 1);

-- Bootstrap admin account (mobile must also be listed in ADMIN_MOBILES).
INSERT IGNORE INTO users (mobile, name, role) VALUES ('9999999999', 'Store Admin', 'admin');
```

- [ ] **Step 3: Commit**

```bash
git add server/schema.mysql.sql server/seed.mysql.sql
git commit -m "feat: add MySQL schema and seed data for Hostinger"
```

---

### Task 5: Node HTTP entrypoint (`server/node-entry.ts`)

**Files:**
- Create: `server/node-entry.ts`

**Interfaces:**
- Consumes: `worker` default export from `server/index.ts` (`{ fetch(req: Request, env: Env): Promise<Response> }`), `MysqlDb` from `server/mysql-db.ts` (Task 2), `LocalImageStore` from `server/local-images.ts` (Task 3), `Env` from `server/lib.ts` (Task 1).
- Produces: the Passenger startup file, run as `node server-dist/node-entry.js` after Task 6's build step.

- [ ] **Step 1: Write `server/node-entry.ts`**

```ts
// Hostinger Node.js app entrypoint (Phusion Passenger). Bridges Node's
// http.Server to the Web-standard fetch(Request) handler in index.ts, and
// serves the Expo static web export for every non-/api path — mirroring
// wrangler.toml's old `[assets] run_worker_first = ["/api/*"]` behavior.
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { join, extname, normalize } from "node:path";
import { Readable } from "node:stream";
import worker from "./index";
import { MysqlDb } from "./mysql-db";
import { LocalImageStore } from "./local-images";
import type { Env } from "./lib";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const PORT = Number(process.env.PORT) || 3000;
const DIST_DIR = join(__dirname, "..", "dist");
const UPLOADS_DIR = join(__dirname, "..", "uploads");

const env: Env = {
  DB: new MysqlDb({
    host: requireEnv("DB_HOST"),
    port: Number(process.env.DB_PORT) || 3306,
    user: requireEnv("DB_USER"),
    password: requireEnv("DB_PASSWORD"),
    database: requireEnv("DB_NAME"),
  }),
  IMAGES: new LocalImageStore(UPLOADS_DIR),
  ADMIN_MOBILES: process.env.ADMIN_MOBILES || "",
  OTP_DEV_MODE: process.env.OTP_DEV_MODE,
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".hbc": "application/octet-stream",
};

function toWebRequest(req: IncomingMessage): Request {
  const host = req.headers.host || "localhost";
  const url = `http://${host}${req.url}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(url, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as any) : undefined,
    duplex: hasBody ? "half" : undefined,
  } as RequestInit);
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  const setCookies: string[] = [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") setCookies.push(value);
    else headers[key] = value;
  });
  if (setCookies.length) headers["set-cookie"] = setCookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(Buffer.from(value));
  }
  res.end();
}

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const safePath = normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
  const candidates = [
    join(DIST_DIR, safePath),
    join(DIST_DIR, `${safePath}.html`),
    join(DIST_DIR, safePath, "index.html"),
  ];
  const filePath = candidates.find((p) => existsSync(p) && statSync(p).isFile());
  const finalPath = filePath || join(DIST_DIR, "+not-found.html");
  if (!existsSync(finalPath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  const ext = extname(finalPath);
  res.writeHead(filePath ? 200 : 404, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  createReadStream(finalPath).pipe(res);
}

const server = createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path.startsWith("/api/")) {
    Promise.resolve(toWebRequest(req))
      .then((request) => worker.fetch(request, env))
      .then((response) => sendWebResponse(res, response))
      .catch((err) => {
        console.error("Unhandled server error:", err);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      });
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Pretty Parcel server listening on port ${PORT}`);
});
```

- [ ] **Step 2: Typecheck**

Run: `pnpm typecheck`
Expected: no errors. If `RequestInit`'s `duplex` property is reported as unknown, this is expected (it's a newer addition many `@types/node` versions omit from the `RequestInit` type even though undici supports it at runtime) — the existing `as RequestInit` cast in `toWebRequest` already suppresses this; no further action needed.

- [ ] **Step 3: Commit**

```bash
git add server/node-entry.ts
git commit -m "feat: add Node HTTP entrypoint for Hostinger"
```

---

### Task 6: Build scripts, production API URL, and config cleanup

**Files:**
- Modify: `package.json`
- Create: `server/tsconfig.build.json`
- Create: `.env.production`

**Interfaces:**
- Produces: `pnpm host:build` (compiles `server/` to `server-dist/`) and `pnpm host:start` (runs the compiled entrypoint) — these are what Hostinger's Node.js app build/start commands invoke.

- [ ] **Step 1: Create `server/tsconfig.build.json`**

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "module": "CommonJS",
    "moduleResolution": "Node10",
    "noEmit": false,
    "outDir": "../server-dist"
  }
}
```

- [ ] **Step 2: Add build/start scripts and remove obsolete Cloudflare scripts in `package.json`**

Replace the `"scripts"` block with:

```json
  "scripts": {
    "start": "expo start",
    "android": "expo start --android",
    "ios": "expo start --ios",
    "web": "expo start --web",
    "build": "expo export",
    "typecheck": "tsc --noEmit && tsc -p server",
    "host:build": "tsc -p server/tsconfig.build.json",
    "host:start": "node server-dist/node-entry.js",
    "test:e2e": "playwright test"
  },
```

This removes `api:dev`, `db:migrate`, `db:migrate:local`, `db:seed`, `db:seed:local`, `db:migrate:0002`, `db:migrate:0002:local`, `db:migrate:0003`, `db:migrate:0003:local`, and `deploy` — all `wrangler`/D1-specific and non-functional once `env.DB` is MySQL-backed (a Cloudflare Worker deploy can no longer bind `mysql2`'s TCP sockets; D1 no longer exists in this design).

- [ ] **Step 3: Fix the production API URL**

Create `.env.production`:

```
EXPO_PUBLIC_API_URL=/api
```

Expo automatically loads `.env.production` (merged over `.env`) when `expo export` runs in production mode, so this makes the exported web build call same-origin `/api/*` — the origin the Node app itself serves — instead of the `.env` file's `http://localhost:8787/api` dev value. This removes the "contains localhost in web production" mock-mode fallback in `src/repository/ApiRepository.ts:13`.

- [ ] **Step 4: Verify the production build no longer forces mock mode**

Run: `pnpm build`
Expected: the build output does NOT print `EXPO_PUBLIC_API_URL contains localhost in web production. Forcing mock repository mode.` (compare against the original failing build log, which did print this line).

- [ ] **Step 5: Verify the server build compiles**

Run: `pnpm host:build`
Expected: `server-dist/node-entry.js` and its compiled dependencies (`index.js`, `lib.js`, `mysql-db.js`, `local-images.js`) are created with no tsc errors.

- [ ] **Step 6: Commit**

```bash
git add package.json server/tsconfig.build.json .env.production
git commit -m "build: add Hostinger build/start scripts, fix production API URL"
```

---

### Task 7: Update CLAUDE.md for the new architecture

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: Replace the header, Stack, and Commands sections**

Replace from the top of the file through the end of the `## Commands` code block with:

```markdown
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
No test suite exists. Verify API changes with `pnpm host:build && pnpm host:start` + curl, against a local or tunneled MySQL.

One-time MySQL setup (local dev or Hostinger's hPanel → MySQL Databases):
```bash
mysql -h <host> -P <port> -u <user> -p <database> < server/schema.mysql.sql
mysql -h <host> -P <port> -u <user> -p <database> < server/seed.mysql.sql
```
```

- [ ] **Step 2: Update the Architecture rules section's D1/R2 references**

Find:

```markdown
- **Server is price-authoritative**: `POST /api/orders` recomputes subtotal/coupon/shipping from D1, ignores client totals. Shipping constants in `server/lib.ts` mirror `THEME.layout` in `src/constants/theme.ts` — change both together.
```

Replace with:

```markdown
- **Server is price-authoritative**: `POST /api/orders` recomputes subtotal/coupon/shipping from MySQL, ignores client totals. Shipping constants in `server/lib.ts` mirror `THEME.layout` in `src/constants/theme.ts` — change both together.
```

- [ ] **Step 3: Update Key paths and Gotchas**

Find:

```markdown
- `server/` — the entire backend; `docs/API.md` — full endpoint contract
- `wrangler.toml` — deploy config (D1 binding, vars); `server/wrangler.dev.toml` — API-only local dev
```

Replace with:

```markdown
- `server/` — the entire backend; `docs/API.md` — full endpoint contract
```

Find:

```markdown
## Gotchas
- `wrangler.toml` `database_id` is a placeholder until `wrangler d1 create pretty-parcel-db` is run once.
- `server/` has its own tsconfig (workers-types); it is excluded from the root Expo tsconfig.
```

Replace with:

```markdown
## Gotchas
- `server/` has its own tsconfig (`server/tsconfig.json` for typechecking against Node types, `server/tsconfig.build.json` for the actual Hostinger build output); it is excluded from the root Expo tsconfig.
- `wrangler.toml` and `server/wrangler.dev.toml` are leftover from this project's original Cloudflare Worker + D1 design and are no longer used — the app now runs as a plain Node.js app on Hostinger.
```

- [ ] **Step 4: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: update CLAUDE.md for the Hostinger Node+MySQL architecture"
```

---

### Task 8: End-to-end verification against a real MySQL instance

**Files:**
- Create: `scripts/verify-hostinger-migration.mjs`

**Interfaces:**
- Consumes: `server-dist/node-entry.js` (Task 6's build output), a running MySQL instance.

- [ ] **Step 1: Check what's available to run MySQL locally**

Run: `docker --version`

If Docker is available, continue to Step 2. If not, run: `mysql --version`

If neither Docker nor a local MySQL server/client is available, **stop here** and ask the user for one of: (a) confirmation Docker can be installed, or (b) Hostinger's remote MySQL host/port/user/password/database (from hPanel → MySQL Databases) and whether it's reachable from this machine (remote MySQL access may need enabling in hPanel, or an SSH tunnel) — this task cannot produce a meaningful pass/fail without a real MySQL server, since it is specifically verifying MySQL-dialect SQL and transaction semantics that cannot be faked with a mock.

- [ ] **Step 2: Start a throwaway MySQL container**

Run:
```bash
docker run --name pp-verify-mysql -e MYSQL_ROOT_PASSWORD=verify -e MYSQL_DATABASE=pretty_parcel_verify -p 3307:3306 -d mysql:8.0
```

Wait for it to accept connections:
```bash
docker exec pp-verify-mysql sh -c 'until mysqladmin ping -uroot -pverify --silent; do sleep 1; done'
```
Expected: command returns (no timeout) within ~30s.

- [ ] **Step 3: Load schema and seed data**

Run:
```bash
docker exec -i pp-verify-mysql mysql -uroot -pverify pretty_parcel_verify < server/schema.mysql.sql
docker exec -i pp-verify-mysql mysql -uroot -pverify pretty_parcel_verify < server/seed.mysql.sql
```
Expected: both commands exit 0 with no error output.

- [ ] **Step 4: Write `scripts/verify-hostinger-migration.mjs`**

```js
// One-shot integration check for the Hostinger migration: starts the
// compiled Node server against a real MySQL instance and exercises every
// code path this migration touched (DB adapter, image adapter, node-entry
// routing). Run once after `pnpm host:build` and a schema+seed load — see
// docs/superpowers/plans/2026-07-28-hostinger-migration.md Task 8.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const PORT = 4000;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_MOBILE = "9999999999";
const CUSTOMER_MOBILE = "9123456789";

const child = spawn(process.execPath, ["server-dist/node-entry.js"], {
  env: {
    ...process.env,
    PORT: String(PORT),
    DB_HOST: process.env.DB_HOST || "127.0.0.1",
    DB_PORT: process.env.DB_PORT || "3307",
    DB_USER: process.env.DB_USER || "root",
    DB_PASSWORD: process.env.DB_PASSWORD || "verify",
    DB_NAME: process.env.DB_NAME || "pretty_parcel_verify",
    ADMIN_MOBILES: ADMIN_MOBILE,
    OTP_DEV_MODE: "true",
  },
  stdio: ["ignore", "inherit", "inherit"],
});

async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BASE}/api/products`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Server did not become ready in time");
}

async function login(mobile) {
  const sendRes = await fetch(`${BASE}/api/auth/send-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mobile }),
  });
  const sendBody = await sendRes.json();
  assert.equal(sendRes.status, 200);
  const otp = sendBody.devOtp;
  assert.ok(otp, "expected devOtp in send-otp response (OTP_DEV_MODE=true)");

  const verifyRes = await fetch(`${BASE}/api/auth/verify-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mobile, otp, name: "Verify Script" }),
  });
  assert.equal(verifyRes.status, 200);
  const cookie = verifyRes.headers.getSetCookie()[0].split(";")[0];
  const body = await verifyRes.json();
  return { cookie, user: body.user };
}

async function run() {
  await waitForServer();

  console.log("Customer OTP login...");
  const customer = await login(CUSTOMER_MOBILE);
  assert.equal(customer.user.role, "customer");

  console.log("Admin OTP login...");
  const admin = await login(ADMIN_MOBILE);
  assert.equal(admin.user.role, "admin");

  console.log("Browse products...");
  const productsRes = await fetch(`${BASE}/api/products`);
  const { products } = await productsRes.json();
  assert.ok(products.length >= 16, `expected seeded products, got ${products.length}`);

  console.log("Validate coupon...");
  const couponRes = await fetch(`${BASE}/api/coupons/validate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "NEEMS10", subtotal: 1000 }),
  });
  const couponBody = await couponRes.json();
  assert.equal(couponBody.valid, true);
  assert.equal(couponBody.discount, 100);

  console.log("Checkout with coupon...");
  const orderRes = await fetch(`${BASE}/api/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: customer.cookie },
    body: JSON.stringify({
      items: [{ id: "p01", qty: 1 }],
      shippingAddress: { line: "221B Baker Street", pincode: "560001" },
      paymentMethod: "cod",
      couponCode: "NEEMS10",
    }),
  });
  const orderBody = await orderRes.json();
  assert.equal(orderRes.status, 201, JSON.stringify(orderBody));
  assert.ok(orderBody.order.orderNumber.startsWith("PP-ORD-"));

  console.log("Admin: create product with stock=1...");
  const createRes = await fetch(`${BASE}/api/admin/products`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({
      name: "Verify Race Product",
      cat: "hair",
      sub: "Hair Bands",
      pricePaise: 10000,
      mrpPaise: 10000,
      stockQuantity: 1,
    }),
  });
  const createBody = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createBody));
  const raceProductId = createBody.product.id;

  console.log("Admin: upload, serve, and delete an image...");
  const jpegBytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=",
    "base64"
  );
  const form = new FormData();
  form.set("file", new Blob([jpegBytes], { type: "image/jpeg" }), "test.jpg");
  const uploadRes = await fetch(`${BASE}/api/admin/upload`, {
    method: "POST",
    headers: { Cookie: admin.cookie },
    body: form,
  });
  const uploadBody = await uploadRes.json();
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadBody));

  const serveRes = await fetch(`${BASE}${uploadBody.url}`);
  assert.equal(serveRes.status, 200);
  assert.equal(serveRes.headers.get("content-type"), "image/jpeg");

  const deleteRes = await fetch(`${BASE}/api/admin/upload`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ key: uploadBody.key }),
  });
  assert.equal(deleteRes.status, 200);

  console.log("Concurrent checkout stock race (stock=1, two buyers)...");
  const buyRace = () =>
    fetch(`${BASE}/api/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: customer.cookie },
      body: JSON.stringify({
        items: [{ id: raceProductId, qty: 1 }],
        shippingAddress: { line: "221B Baker Street", pincode: "560001" },
        paymentMethod: "cod",
      }),
    });
  const [raceA, raceB] = await Promise.all([buyRace(), buyRace()]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [201, 409], `expected one order to win and one to sell out, got ${statuses}`);

  const allProductsRes = await fetch(`${BASE}/api/admin/products`, { headers: { Cookie: admin.cookie } });
  const { products: allProducts } = await allProductsRes.json();
  const raceProduct = allProducts.find((p) => p.id === raceProductId);
  assert.equal(raceProduct.stockQuantity, 0, "stock must settle at 0, not negative");

  console.log("Admin: update order status...");
  const statusRes = await fetch(`${BASE}/api/admin/orders/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ orderId: orderBody.order.orderNumber, status: "shipped" }),
  });
  assert.equal(statusRes.status, 200);

  console.log("All checks passed.");
}

run()
  .then(() => {
    child.kill();
    process.exit(0);
  })
  .catch((err) => {
    console.error("VERIFICATION FAILED:", err);
    child.kill();
    process.exit(1);
  });
```

- [ ] **Step 5: Run it**

Run: `node scripts/verify-hostinger-migration.mjs`
Expected: `All checks passed.` printed, exit code 0.

If it fails, fix the underlying adapter/route code (not the script) and re-run — this script is exercising real behavior, not a scenario to special-case around.

- [ ] **Step 6: Tear down the throwaway MySQL container**

Run:
```bash
docker rm -f pp-verify-mysql
```

- [ ] **Step 7: Commit**

```bash
git add scripts/verify-hostinger-migration.mjs
git commit -m "test: add end-to-end verification script for Hostinger migration"
```

---

## After this plan

Deploying to Hostinger still requires manual hPanel steps not automatable from here: creating the MySQL database and Node.js app in hPanel, setting the Node.js app's startup file to `server-dist/node-entry.js`, setting environment variables (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `ADMIN_MOBILES`, `OTP_DEV_MODE`) in hPanel's Node.js app UI, setting the build command to `npm install && npm run host:build && npm run build` (hPanel's Node app feature invokes `npm`, not `pnpm`, per the original failing build log), and running the one-time schema/seed load from Task 7's Commands section against the real Hostinger MySQL credentials.
