import { expect, test, type Page } from "@playwright/test";

const config = {
  auth: { mode: "required", configured: true, open: false, users: 1 },
  security: {
    webhookConfigured: false,
    secretKeyConfigured: true,
    rateLimitConfigured: false,
  },
  infra: { port: 4317, portSource: "env", externalBaseUrl: null },
  runtime: {
    workersMode: "delegated",
    concurrency: 0,
    workerProtocol: 1,
    logLevel: "info",
  },
  retention: { gcAvailable: true },
  ui: { defaultTheme: "dark", enforceTheme: false, defaultLocale: "en" },
};

const me = {
  authenticated: true,
  open: false,
  id: "u-admin",
  name: "alice",
  email: "alice@example.test",
  role: "admin",
  permissions: ["users:admin"],
  locale: null,
};

const users = [
  {
    id: "u-admin",
    name: "alice",
    email: "alice@example.test",
    role: "admin",
    kind: "human",
    hasPassword: true,
    forcePasswordChange: false,
    workspaceScope: null,
    createdAt: 1,
  },
  {
    id: "u-viewer",
    name: "carol",
    email: null,
    role: "viewer",
    kind: "human",
    hasPassword: true,
    forcePasswordChange: false,
    workspaceScope: null,
    createdAt: 2,
  },
];

async function authenticate(page: Page): Promise<void> {
  await page.unroute("**/api/me");
  await page.route("**/api/me", (route) => route.fulfill({ json: me }));
  await page.route("**/api/admin/users", (route) =>
    route.fulfill({ json: users })
  );
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/config", (route) => route.fulfill({ json: config }));
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { error: "unauthorized" } })
  );
});

test("selects stable Spanish before authentication and persists it", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "Español (España)" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(
    page.getByRole("heading", { name: "Iniciar sesión" })
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("fw.locale")))
    .toBe("es");
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Iniciar sesión" })
  ).toBeVisible();
});

test("technical content remains left-to-right", async ({ page }) => {
  await page.goto("/login?pseudo=ar-XB");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.evaluate(() => {
    const code = document.createElement("code");
    code.textContent = "pnpm test";
    document.body.append(code);
  });
  const direction = await page
    .locator("code")
    .last()
    .evaluate((element) => getComputedStyle(element).direction);
  expect(direction).toBe("ltr");
});

test("expanded English remains usable at desktop and narrow widths", async ({
  page,
}) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/login?pseudo=en-XA");
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("[");
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
  }
});

test("loads feature catalogs during client-side navigation", async ({
  page,
}) => {
  await authenticate(page);
  await page.goto("/profile?pseudo=en-XA");
  await expect(
    page.getByText("[Prëfërëñcës~~]", { exact: true })
  ).toBeVisible();

  await page.evaluate(() => {
    history.pushState({}, "", "/admin/users?pseudo=en-XA");
    dispatchEvent(new PopStateEvent("popstate"));
  });

  await expect(
    page.getByRole("heading", { name: /Üsërs/ }).first()
  ).toBeVisible();
  await expect(page.getByRole("table").first()).toBeVisible();
});

test("mirrored locale covers forms, menus, tables, dialogs, and technical identifiers", async ({
  page,
}) => {
  await authenticate(page);
  await page.goto("/admin/users?pseudo=ar-XB");

  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByRole("table").first()).toBeVisible();
  await expect(page.getByRole("table").first()).toHaveCSS("direction", "rtl");

  const role = page.getByRole("combobox", { name: /carol/ });
  await role.click();
  await expect(page.getByRole("listbox")).toHaveCSS("direction", "rtl");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /API/ }).last().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCSS("direction", "rtl");

  await expect(page.getByText("u-viewer", { exact: true })).toHaveCSS(
    "direction",
    "ltr"
  );
});
