import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  // Generous: the flow does several full page loads against Expo's dev
  // bundler, which compiles each route's bundle on first request.
  timeout: 90000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [["html", { open: "never" }]],
  use: {
    baseURL: "http://localhost:8081",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    // Expo's dev bundler can take a while to compile a route's bundle on
    // its first request.
    navigationTimeout: 60000,
  },
  // Mobile viewport: the tab bar (Home/Shop/Cart/Account nav) is hidden above
  // 768px width (see app/(tabs)/_layout.tsx), and mobile is the primary
  // supported experience for this app.
  projects: [
    { name: "mobile-chrome", use: { ...devices["Pixel 5"] } },
  ],
  // .env sets EXPO_PUBLIC_API_URL for local dev against the real Worker, but
  // that puts the web app (:8081) and API (:8787) on different origins/ports
  // - the session cookie needs SameSite=None, which browsers refuse to store
  // without Secure, which in turn requires HTTPS. There's no HTTPS-free way
  // to test an authenticated flow in a real browser across two plain-HTTP
  // local ports, so this overrides back to empty and runs against
  // MockRepository instead (AsyncStorage-backed, no D1/wrangler needed) -
  // the same offline-demo code path real users hit. See src/repository/index.ts.
  webServer: {
    command: "pnpm web",
    url: "http://localhost:8081",
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
    env: { EXPO_PUBLIC_API_URL: "" },
  },
});
