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
