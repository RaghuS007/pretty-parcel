// Hostinger Node.js app entrypoint (Phusion Passenger). Bridges Node's
// http.Server to the Web-standard fetch(Request) handler in index.ts, and
// serves the Expo static web export for every non-/api path — mirroring
// wrangler.toml's old `[assets] run_worker_first = ["/api/*"]` behavior.
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname, extname, normalize } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
  ".ttf": "font/ttf",
  ".otf": "font/otf",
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
  await pipeline(Readable.fromWeb(response.body as any), res);
}

/**
 * Expo's static web export emits one literal file per dynamic route segment
 * (e.g. app/(tabs)/product/[id].tsx -> dist/product/[id].html), not one file
 * per id. A request like /product/p01 matches none of the exact/.html/
 * index.html candidates above, so fall back to any `[param].html` sibling in
 * the requested path's directory. Generalizes to any dynamic route, not just
 * /product/[id].
 */
function findDynamicRouteFile(requestedPath: string): string | null {
  const dir = dirname(join(DIST_DIR, requestedPath));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  const match = readdirSync(dir).find((f) => /^\[.+\]\.html$/.test(f));
  return match ? join(dir, match) : null;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000",
};

/**
 * Expo's export content-hashes everything under /_expo/static and /assets,
 * so those can be cached forever (by Hostinger's CDN and by browsers). HTML
 * and anything else must be revalidated so a deploy is picked up immediately.
 */
function cacheControlFor(urlPath: string, ext: string): string {
  const p = urlPath.replace(/\\/g, "/");
  if (ext !== ".html" && (p.startsWith("/_expo/static/") || p.startsWith("/assets/"))) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const formatRupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

/**
 * The static export has one product/[id].html for every product, with an
 * empty <title>, and link-preview crawlers (WhatsApp, Facebook) don't run
 * JavaScript. So fill in the product's title, description and image here.
 * Keep the wording in step with the <Head> in app/(tabs)/product/[id].tsx.
 * data-rh lets expo-router/head take these tags over once the app loads.
 */
async function withProductMeta(html: string, productId: string, origin: string): Promise<string> {
  let row: { name: string; material: string; price_paise: number; images: string } | null = null;
  try {
    row = await env.DB.prepare(
      "SELECT name, material, price_paise, images FROM products WHERE id = ? AND is_active = 1"
    ).bind(productId).first();
  } catch (err) {
    console.error("Product meta lookup failed:", err);
  }
  if (!row) return html;

  const title = `${row.name} | The Pretty Parcel`;
  const description = `${row.name} – ${row.material}. ${formatRupees.format(row.price_paise / 100)} at The Pretty Parcel by Neems.`;
  let image: string | undefined;
  try {
    const first = (JSON.parse(row.images) as string[])[0];
    if (first) image = /^https?:/i.test(first) ? first : origin + first;
  } catch {
    // Malformed images JSON: skip og:image rather than fail the page.
  }

  const tags = [
    `<title data-rh="true">${escapeHtml(title)}</title>`,
    `<meta data-rh="true" name="description" content="${escapeHtml(description)}"/>`,
    `<meta data-rh="true" property="og:title" content="${escapeHtml(title)}"/>`,
    `<meta data-rh="true" property="og:description" content="${escapeHtml(description)}"/>`,
    `<meta property="og:type" content="product"/>`,
    `<meta property="og:url" content="${escapeHtml(`${origin}/product/${productId}`)}"/>`,
    `<link rel="canonical" href="${escapeHtml(`${origin}/product/${productId}`)}"/>`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}"/>` : "",
  ].join("");

  // Drop the site-wide defaults the static export put in (app/_layout.tsx)
  // so crawlers see one title and one description.
  const stripped = html
    .replace(/<title data-rh="true">[^<]*<\/title>/g, "")
    .replace(/<meta data-rh="true" (?:name="description"|property="og:(?:title|description)")[^>]*>/g, "");
  return stripped.replace("</head>", `${tags}</head>`);
}

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const safePath = normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
  const candidates = [
    join(DIST_DIR, safePath),
    join(DIST_DIR, `${safePath}.html`),
    join(DIST_DIR, safePath, "index.html"),
  ];
  const filePath =
    candidates.find((p) => existsSync(p) && statSync(p).isFile()) || findDynamicRouteFile(safePath) || undefined;
  const finalPath = filePath || join(DIST_DIR, "+not-found.html");
  if (!existsSync(finalPath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  const ext = extname(finalPath);

  const productMatch = filePath && urlPath.match(/^\/product\/([\w-]+)\/?$/);
  if (productMatch) {
    const html = await readFile(filePath, "utf-8");
    const host = req.headers.host || "theprettyparcel.in";
    res.writeHead(200, { "Content-Type": MIME_TYPES[".html"], "Cache-Control": "no-cache", ...SECURITY_HEADERS });
    res.end(await withProductMeta(html, productMatch[1], `https://${host}`));
    return;
  }

  res.writeHead(filePath ? 200 : 404, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": filePath ? cacheControlFor(safePath, ext) : "no-cache",
    ...SECURITY_HEADERS,
  });
  try {
    await pipeline(createReadStream(finalPath), res);
  } catch (err) {
    console.error("Error streaming static file:", err);
    // Headers are already sent at this point, so we can't send a fresh error
    // response — just let the connection close.
  }
}

const server = createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path.startsWith("/api/")) {
    Promise.resolve(toWebRequest(req))
      .then((request) => worker.fetch(request, env))
      .then((response) => sendWebResponse(res, response))
      .catch((err) => {
        console.error("Unhandled server error:", err);
        if (res.headersSent || res.writableEnded) {
          // Response already started (or finished) — appending a fresh JSON
          // body now would corrupt it. Just close the connection.
          res.end();
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      });
    return;
  }
  serveStatic(req, res).catch((err) => {
    console.error("Unhandled error serving static file:", err);
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal server error");
    } else {
      res.end();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Pretty Parcel server listening on port ${PORT}`);
});
