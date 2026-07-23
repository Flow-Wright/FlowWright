import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Accessibility regression gate. Runs axe-core over the key surfaces in
 * both themes and fails on any serious/critical violation. Engine-independent, so
 * it self-limits to chromium — the functional specs cover cross-browser behaviour.
 */

const config = {
  auth: { mode: "required", configured: true, open: false, users: 1 },
  security: { webhookConfigured: false, secretKeyConfigured: true, rateLimitConfigured: false },
  infra: { port: 4317, portSource: "env", externalBaseUrl: null },
  runtime: { workersMode: "delegated", concurrency: 1, workerProtocol: 1, logLevel: "info" },
  retention: { gcAvailable: true },
  ui: { defaultTheme: "dark", enforceTheme: false, defaultLocale: "en" },
};

const workspace = {
  id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false,
  role: "workspace_admin", maxConcurrency: null, retentionDays: null, allowedLabels: [], artifactQuotaBytes: null,
  capabilities: {
    read: true, createProject: true, updateProject: true, deleteProject: true, triggerRun: true, cancelRun: true,
    retryRun: true, manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true, readActivity: true,
  },
};

const me = {
  authenticated: true, open: false, id: "u-admin", name: "alice", email: "alice@example.test",
  role: "admin", permissions: ["users:admin", "run:read", "run:cancel", "workers:read", "workers:remove"], locale: null,
};

const worker = {
  id: "w-1", host: "ci-runner-01", pid: 4821, concurrency: 4, active: 1, labels: ["linux"], capabilities: ["docker"],
  availableSlots: 3, version: "1.0.0", protocol: 1, startedAt: 1, lastSeen: Date.now(), status: "online",
  identity: "ci", trusted: true, trustedLabels: [],
};

async function mockApi(page: Page, authed = true): Promise<void> {
  await page.route("**/api/**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/config") return route.fulfill({ json: config });
    if (path === "/api/auth/options") return route.fulfill({ json: { registration: "open" } });
    if (path === "/api/me") return authed ? route.fulfill({ json: me }) : route.fulfill({ status: 401, json: { error: "unauthorized" } });
    if (path === "/api/workspaces") return route.fulfill({ json: [workspace] });
    if (path === "/api/workers") return route.fulfill({ json: [worker] });
    if (path === "/api/health") return route.fulfill({ json: { status: "ok", uptimeMs: 1, schemaVersion: 42, serverProtocol: 1, checks: { store: "ok" } } });
    if (path.endsWith("/metrics/summary")) return route.fulfill({ json: { windowDays: 7, successRate: 98, runs24h: 4, avgDurationMs: 1200, p95DurationMs: 2400 } });
    if (path.endsWith("/projects") || path.endsWith("/runs")) return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path.endsWith("/usage")) return route.fulfill({ json: { workspaceId: "ws-a", runsTotal: 4, runsByStatus: {}, artifactBytes: 0 } });
    if (path === "/api/queue") return route.fulfill({ json: { concurrency: 1, running: 1, queued: 0 } });
    if (path === "/api/profile/mfa") return route.fulfill({ json: { enabled: false, unusedRecoveryCodes: 0, canDisable: false } });
    return route.fulfill({ json: [] });
  });
}

/** Serious/critical axe violations on `path`, in both themes. Theme is set the
 * way the app does (localStorage `fw.theme`) + a reload, so the app applies it
 * natively instead of racing a manual `data-theme` toggle. */
async function auditBothThemes(page: Page, path: string, ready: () => Promise<void>): Promise<void> {
  await page.goto(path); // establish the origin so localStorage is writable
  await ready();
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => localStorage.setItem("fw.theme", t), theme);
    await page.reload();
    await ready();
    // Let async content settle so axe scans the loaded UI, not loading skeletons.
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(400);
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(blocking, `${theme} @ ${path}: ${blocking.map((v) => `${v.id} (${v.nodes.length})`).join(", ")}`).toEqual([]);
  }
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "axe results are engine-independent; run once on chromium");
});

test("login page has no serious a11y violations", async ({ page }) => {
  await mockApi(page, false);
  await auditBothThemes(page, "/login", async () => {
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
  });
});

test("workspace home has no serious a11y violations", async ({ page }) => {
  await mockApi(page);
  await auditBothThemes(page, "/w/team-a", async () => {
    await expect(page.getByRole("heading", { name: "Team A" })).toBeVisible();
  });
});

test("runs list has no serious a11y violations", async ({ page }) => {
  await mockApi(page);
  await auditBothThemes(page, "/w/team-a/runs", async () => { await page.waitForTimeout(300); });
});

test("admin workers page has no serious a11y violations", async ({ page }) => {
  await mockApi(page);
  await auditBothThemes(page, "/admin/workers", async () => { await page.waitForTimeout(300); });
});

test("profile page has no serious a11y violations", async ({ page }) => {
  await mockApi(page);
  await auditBothThemes(page, "/profile", async () => { await page.waitForTimeout(300); });
});
