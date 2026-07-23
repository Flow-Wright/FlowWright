import { expect, test, type Page, type Route } from "@playwright/test";

const config = {
  auth: { mode: "required", configured: true, open: false, users: 1 },
  security: { webhookConfigured: false, secretKeyConfigured: true, rateLimitConfigured: false },
  infra: { port: 4317, portSource: "env", externalBaseUrl: null },
  runtime: { workersMode: "delegated", concurrency: 1, workerProtocol: 1, logLevel: "info" },
  retention: { gcAvailable: true },
  ui: { defaultTheme: "dark", enforceTheme: false, defaultLocale: "en" },
};

const workspace = {
  id: "ws-a",
  slug: "team-a",
  name: "Team A",
  createdAt: 1,
  archived: false,
  role: "workspace_admin",
  maxConcurrency: null,
  retentionDays: null,
  allowedLabels: [],
  artifactQuotaBytes: null,
  capabilities: {
    read: true,
    createProject: true,
    updateProject: true,
    deleteProject: true,
    triggerRun: true,
    cancelRun: true,
    retryRun: true,
    manageCredentials: true,
    manageMembers: true,
    manageSettings: true,
    archiveWorkspace: true,
    readActivity: true,
  },
};

const me = {
  authenticated: true,
  open: false,
  id: "u-admin",
  name: "alice",
  email: "alice@example.test",
  role: "admin",
  permissions: ["users:admin", "run:read", "run:cancel"],
  locale: null,
};

async function mockPrivateApi(page: Page, meOverride = {}): Promise<void> {
  await page.route("**/api/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/config") return route.fulfill({ json: config });
    if (path === "/api/me") return route.fulfill({ json: { ...me, ...meOverride } });
    if (path === "/api/workspaces") return route.fulfill({ json: [workspace] });
    if (path === "/api/workspaces/ws-a/metrics/summary") {
      return route.fulfill({ json: { windowDays: 7, successRate: 98, runs24h: 4, avgDurationMs: 1200, p95DurationMs: 2400 } });
    }
    if (path === "/api/workspaces/ws-a/projects") return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path === "/api/workspaces/ws-a/runs") return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path === "/api/workspaces/ws-a/usage") {
      return route.fulfill({ json: { workspaceId: "ws-a", runsTotal: 4, runsByStatus: {}, artifactBytes: 0 } });
    }
    if (path === "/api/queue") return route.fulfill({ json: { concurrency: 1, running: 1, queued: 0 } });
    if (path === "/api/profile/mfa") {
      return route.fulfill({ json: { enabled: false, unusedRecoveryCodes: 0, canDisable: false } });
    }
    if (path === "/api/me/notification-preferences") {
      return route.fulfill({ json: { items: [], emailVerified: false, emailChannelEnabled: false } });
    }
    if (path === "/api/me/notification-subscriptions") return route.fulfill({ json: [] });
    if (path === "/api/profile/mfa/enroll" && request.method() === "POST") {
      return route.fulfill({ json: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/FlowWright:alice?secret=JBSWY3DPEHPK3PXP&issuer=FlowWright" } });
    }
    return route.fulfill({ json: [] });
  });
}

test("opens an authenticated workspace without mounting private queries before auth", async ({ page }) => {
  let resolveMe: (() => void) | undefined;
  const meGate = new Promise<void>((resolve) => { resolveMe = resolve; });
  const privateRequests: string[] = [];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/config") return route.fulfill({ json: config });
    if (path === "/api/me") { await meGate; return route.fulfill({ json: me }); }
    privateRequests.push(path);
    if (path === "/api/workspaces") return route.fulfill({ json: [workspace] });
    if (path.endsWith("/metrics/summary")) return route.fulfill({ json: { windowDays: 7, successRate: 98, runs24h: 4, avgDurationMs: 1200, p95DurationMs: 2400 } });
    if (path.endsWith("/projects") || path.endsWith("/runs")) return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path.endsWith("/usage")) return route.fulfill({ json: { workspaceId: "ws-a", runsTotal: 4, runsByStatus: {}, artifactBytes: 0 } });
    return route.fulfill({ json: [] });
  });

  const navigation = page.goto("/w/team-a");
  await expect.poll(() => privateRequests.length).toBe(0);
  resolveMe?.();
  await navigation;
  await expect(page.getByRole("heading", { name: "Team A" })).toBeVisible();
  await expect(page.getByText("98%")).toBeVisible();
});

test("renders a live run from its SSE stream", async ({ page }) => {
  await mockPrivateApi(page);
  const run = {
    id: "run-live",
    pipeline: "Deploy production",
    status: "running",
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: null,
    exitCode: null,
    gitBranch: "main",
    gitSha: "abc123",
    projectId: "p-1",
    workspaceId: "ws-a",
    triggeredBy: "alice",
    workerId: "worker-1",
    requiredLabels: [],
    requiredCapabilities: [],
  };
  await page.route("**/api/runs/run-live", (route) => route.fulfill({ json: { run, stages: [], logs: {}, replayable: false, queuePosition: null } }));
  await page.route("**/api/runs/run-live/events", (route) => route.fulfill({
    contentType: "text/event-stream",
    body: [
      `event: run.started\ndata: ${JSON.stringify({ seq: 1, at: Date.now(), workerId: "worker-1", payload: { type: "run.started", plan: { name: "Deploy production", stages: [{ id: "build", name: "Build" }] } } })}\n\n`,
      `event: stage.started\ndata: ${JSON.stringify({ seq: 2, at: Date.now(), workerId: "worker-1", payload: { type: "stage.started", stageId: "build" } })}\n\n`,
      `event: step.output\ndata: ${JSON.stringify({ seq: 3, at: Date.now(), workerId: "worker-1", payload: { type: "step.output", stageId: "build", chunk: "compiled successfully" } })}\n\n`,
    ].join(""),
  }));

  await page.goto("/w/team-a/runs/run-live");
  await expect(page.getByRole("heading", { name: /Deploy production/ })).toBeVisible();
  await expect(page.getByText("compiled successfully")).toBeVisible();
});

test("redirects an MFA-required session and loads enrollment on demand", async ({ page }) => {
  await mockPrivateApi(page, { mfaEnrollmentRequired: true });
  await page.goto("/w/team-a");
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByText("Two-factor authentication", { exact: true })).toBeVisible();
  await page.locator("#mfa-enroll-pw").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Set up two-factor" }).click();
  await expect(page.getByRole("img", { name: "QR code for authenticator enrollment" })).toBeVisible();
});

test("registers from the public page and enters the workspace", async ({ page }) => {
  let registered = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/config") return route.fulfill({ json: config });
    if (path === "/api/auth/options") return route.fulfill({ json: { registration: "open" } });
    if (path === "/api/me") {
      return registered
        ? route.fulfill({ json: me })
        : route.fulfill({ status: 401, json: { error: "unauthorized" } });
    }
    if (path === "/api/auth/register" && request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({
        username: "new-user",
        email: "new@example.test",
        password: "correct horse battery staple",
      });
      registered = true;
      return route.fulfill({ status: 201, json: { status: "authenticated", me } });
    }
    if (path === "/api/workspaces") return route.fulfill({ json: [workspace] });
    if (path.endsWith("/metrics/summary")) return route.fulfill({ json: { windowDays: 7, successRate: 100, runs24h: 0, avgDurationMs: null, p95DurationMs: null } });
    if (path.endsWith("/projects") || path.endsWith("/runs")) return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path.endsWith("/usage")) return route.fulfill({ json: { workspaceId: "ws-a", runsTotal: 0, runsByStatus: {}, artifactBytes: 0 } });
    return route.fulfill({ json: [] });
  });

  await page.goto("/register");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await expect(page.getByRole("img", { name: /beaver/i })).toBeVisible();
  await page.getByLabel("Username").fill("new-user");
  await page.getByLabel(/Email/).fill("new@example.test");
  await page.getByLabel("Password", { exact: true }).fill("correct horse battery staple");
  await page.getByLabel("Confirm password", { exact: true }).fill("correct horse battery staple");
  await page.getByRole("button", { name: "Create account" }).click();

  await expect(page).toHaveURL(/\/w\/team-a$/);
  await expect(page.getByRole("heading", { name: "Team A" })).toBeVisible();
});
