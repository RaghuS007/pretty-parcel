// One-shot integration check for the Hostinger migration: starts the
// compiled Node server against a real MySQL instance and exercises every
// code path this migration touched (DB adapter, image adapter, node-entry
// routing). Run once after `pnpm build` (Expo static export, needed for the
// dynamic-route static-file check), `pnpm host:build`, and a schema+seed
// load — see docs/superpowers/plans/2026-07-28-hostinger-migration.md Task 8.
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

  console.log("Admin: re-apply the same order status (idempotent update regression)...");
  const statusAgainRes = await fetch(`${BASE}/api/admin/orders/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ orderId: orderBody.order.orderNumber, status: "shipped" }),
  });
  assert.equal(statusAgainRes.status, 200, "re-applying the same status must not 404 (mysql2 affectedRows regression)");

  console.log("Admin: re-apply the same coupon active flag (idempotent update regression)...");
  const couponActiveRes = await fetch(`${BASE}/api/admin/coupons/active`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ code: "NEEMS10", isActive: true }),
  });
  assert.equal(couponActiveRes.status, 200, "re-applying the same isActive value must not 404 (mysql2 affectedRows regression)");

  console.log("Static file server: product detail deep-link (dynamic route fallback)...");
  const productPageRes = await fetch(`${BASE}/product/p01`);
  assert.equal(productPageRes.status, 200, "GET /product/p01 must resolve to the [id].html static export, not 404");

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
