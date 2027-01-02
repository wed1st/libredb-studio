/**
 * End-to-end reproduction of #4173: deployment-wide monitoring alert thresholds in server storage mode.
 *
 * Runs under `chromium-passkey` (STORAGE_PROVIDER=sqlite). Two separate browser contexts sign in
 * as an admin and a non-admin user:
 *   1. Non-admin gets 403 on PUT /api/threshold-config and opens /monitoring with cacheHitRatio=92%
 *      (healthy under DEFAULT_THRESHOLDS where warning=90%, critical=80%).
 *   2. Admin opens /admin/security -> Thresholds, raises Cache Hit Ratio warning above 92%, and
 *      clicks Save Config.
 *   3. Non-admin's next read of /monitoring reflects the new threshold level (warning border).
 */
import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { DEFAULT_THRESHOLDS } from "@/lib/monitoring-thresholds";

const USER_PASSWORD = "threshold-config-e2e-password";
const CONNECTION = {
  id: "threshold-e2e-pg",
  name: "Threshold E2E PG",
  type: "postgres",
  host: "127.0.0.1",
  port: 5432,
  user: "studio",
  database: "studio",
  createdAt: "2026-12-01T00:00:00.000Z",
};

test.describe.configure({ mode: "serial", timeout: 120_000 });

function originOf(baseURL: string | undefined): string {
  if (!baseURL) throw new Error("the chromium-passkey project sets baseURL");
  return new URL(baseURL).origin;
}

async function adminApi(playwright: PlaywrightWorkerArgs["playwright"], origin: string): Promise<APIRequestContext> {
  const api = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const signedIn = await api.post("/api/auth/login", { data: { email: "admin@libredb.org", password: "test-admin" } });
  expect(signedIn.status()).toBe(200);
  return api;
}

async function signIn(page: Page, email: string, password: string, expectedUrl: RegExp): Promise<void> {
  await page.goto("/login");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(expectedUrl, { timeout: 20_000 });
}

test("admin alert threshold changes apply to a non-admin user's Monitoring view", async ({
  browser,
  playwright,
  baseURL,
}) => {
  const origin = originOf(baseURL);
  const api = await adminApi(playwright, origin);
  const userEmail = `threshold-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const created = await api.post("/api/admin/accounts", {
    data: { email: userEmail, password: USER_PASSWORD, role: "user" },
  });
  expect(created.status()).toBe(201);

  const userApi = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  expect(
    (await userApi.post("/api/auth/login", { data: { email: userEmail, password: USER_PASSWORD } })).status(),
  ).toBe(200);
  expect((await userApi.put("/api/storage/connections", { data: { data: [CONNECTION] } })).status()).toBe(200);

  // Non-admin attempting to write deployment thresholds gets 403.
  const forbidden = await userApi.put("/api/threshold-config", {
    data: { thresholds: DEFAULT_THRESHOLDS },
  });
  expect(forbidden.status()).toBe(403);
  await userApi.dispose();

  const adminContext = await browser.newContext({ baseURL: origin });
  const userContext = await browser.newContext({ baseURL: origin });
  try {
    const adminPage = await adminContext.newPage();
    const userPage = await userContext.newPage();

    // Stub monitoring payload with cacheHitRatio = 92% (healthy under defaults: warning=90, critical=80).
    await userPage.route("**/api/db/monitoring", (route) =>
      route.fulfill({
        json: {
          timestamp: new Date().toISOString(),
          overview: {
            version: "PostgreSQL 16",
            uptimeSeconds: 3600,
            activeConnections: 5,
            maxConnections: 100,
            databaseSize: "12 MB",
            databaseSizeBytes: 12_582_912,
            tableCount: 4,
            indexCount: 4,
          },
          performance: {
            cacheHitRatio: 92,
            bufferPoolUsage: 20,
            deadlocks: 0,
          },
          slowQueries: [],
          activeSessions: [],
          tables: [],
          indexes: [],
          storage: [],
        },
      }),
    );

    await userPage.route("**/api/db/provider-meta", (route) =>
      route.fulfill({ json: { capabilities: { query: true, monitoring: true }, labels: {} } }),
    );
    await userPage.route("**/api/db/pool-stats", (route) =>
      route.fulfill({ json: { totalCount: 1, idleCount: 1, waitingCount: 0 } }),
    );

    await signIn(adminPage, "admin@libredb.org", "test-admin", /\/admin\//);
    await signIn(userPage, userEmail, USER_PASSWORD, /\/$/);

    // Wait for initial storage sync on `/` so the seeded connection is hydrated before opening Monitoring.
    await expect(userPage.getByText(CONNECTION.name).first()).toBeVisible({ timeout: 20_000 });

    // 1. User opens Monitoring under defaults: 92% cache hit ratio is healthy (green border).
    await userPage.goto("/monitoring");
    const cacheCard = userPage.locator('[data-slot="card"]', { hasText: "Cache Hit" }).first();
    await expect(cacheCard).toBeVisible({ timeout: 20_000 });
    await expect(cacheCard).toHaveClass(/border-hue-green/);

    // 2. Admin raises Cache Hit Ratio warning from 90% to 95% and clicks Save Config.
    await adminPage.goto("/admin/security");
    const thresholdsTab = adminPage.getByRole("tab", { name: "Thresholds" });
    await expect(thresholdsTab).toBeVisible({ timeout: 15_000 });
    await thresholdsTab.click();

    const firstSlider = adminPage.getByRole("slider").first();
    await expect(firstSlider).toBeVisible({ timeout: 10_000 });
    await firstSlider.focus();
    for (let i = 0; i < 5; i++) {
      // oxlint-disable-next-line no-await-in-loop -- sequential key presses step the slider by 1 each.
      await adminPage.keyboard.press("ArrowRight");
    }
    await expect(adminPage.getByText("95%").first()).toBeVisible();
    await adminPage.getByRole("button", { name: "Save Config" }).click();
    await expect(adminPage.getByRole("button", { name: "Save Config" })).toBeDisabled({ timeout: 10_000 });

    // 3. User's next read of Monitoring sees 92% graded as warning (yellow border).
    await userPage.reload();
    await expect(cacheCard).toBeVisible({ timeout: 20_000 });
    await expect(cacheCard).toHaveClass(/border-hue-yellow/);
  } finally {
    await api.put("/api/threshold-config", { data: { thresholds: DEFAULT_THRESHOLDS } });
    await adminContext.close();
    await userContext.close();
    await api.dispose();
  }
});
