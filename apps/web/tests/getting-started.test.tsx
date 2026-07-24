import { describe, expect, it, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useLocation } from "react-router-dom";
import type { MeDto, ServerConfigDto, WorkerDto, WorkspaceWithRoleDto } from "@flowwright/api-contract";

const adminMe = { authenticated: true, open: false, role: "admin", permissions: [], name: "admin" } as unknown as MeDto;
const memberMe = { authenticated: true, open: false, role: "member", permissions: [], name: "m" } as unknown as MeDto;

const baseConfig = (over: Partial<ServerConfigDto> = {}): ServerConfigDto =>
  ({
    auth: { mode: "required", configured: true, open: false, users: 1 },
    security: { webhookConfigured: false, secretKeyConfigured: false, rateLimitConfigured: false },
    infra: { port: 4317, portSource: "env", externalBaseUrl: null },
    runtime: { workersMode: "delegated", concurrency: 0, workerProtocol: 1, logLevel: "info" },
    retention: { gcAvailable: true },
    onboardingDismissed: false,
    ...over,
  }) as ServerConfigDto;

const onlineWorker = { id: "w1", status: "online", concurrency: 2, active: 0 } as unknown as WorkerDto;
const defaultWs = { id: "ws1", slug: "default", name: "Default", capabilities: { createProject: true } } as unknown as WorkspaceWithRoleDto;

let meValue: MeDto = adminMe;
let configValue: ServerConfigDto = baseConfig();
let workersValue: WorkerDto[] = [];
let providersValue: unknown[] = [];
let workspacesValue: WorkspaceWithRoleDto[] = [defaultWs];
let workspaceCtx: WorkspaceWithRoleDto = defaultWs;

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(() => Promise.resolve(meValue)),
      config: vi.fn(() => Promise.resolve(configValue)),
      workspaces: vi.fn(() => Promise.resolve(workspacesValue)),
      workers: vi.fn(() => Promise.resolve(workersValue)),
      sourceControlProviders: vi.fn(() => Promise.resolve(providersValue)),
      workspaceProjects: vi.fn(() => Promise.resolve({ items: [], nextCursor: null })),
      updateConfig: vi.fn(() => Promise.resolve(configValue)),
    },
  };
});

// ProjectsPage reads its workspace from context; stub it so the page renders standalone.
vi.mock("../src/shared/lib/workspace-context", () => ({ useWorkspaceContext: () => workspaceCtx }));

const { api } = await import("../src/shared/lib/api");
const { GettingStartedPage } = await import("../src/features/onboarding/GettingStartedPage");
const { ProjectsPage } = await import("../src/features/projects/ProjectsPage");

function Loc(): JSX.Element {
  const l = useLocation();
  return <div data-testid="loc">{l.pathname}</div>;
}

function renderWizard(initial = "/getting-started"): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initial]}>
        <Routes>
          <Route path="/getting-started" element={<GettingStartedPage />} />
          <Route path="*" element={<Loc />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const click = (name: RegExp | string): void => { fireEvent.click(screen.getByRole("button", { name })); };
const loc = (): string => screen.getByTestId("loc").textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  meValue = adminMe;
  configValue = baseConfig();
  workersValue = [];
  providersValue = [];
  workspacesValue = [defaultWs];
  workspaceCtx = defaultWs;
});

describe("GettingStartedPage — access", () => {
  it("redirects a non-admin to the workspace, showing no admin controls", async () => {
    meValue = memberMe;
    renderWizard();
    await waitFor(() => expect(loc()).toBe("/"));
    expect(screen.queryByText("Public base URL")).toBeNull();
  });
});

describe("GettingStartedPage — steps", () => {
  it("shows the public base URL step first, prefilled with the browser origin", async () => {
    renderWizard();
    expect(await screen.findByRole("heading", { name: "Public base URL" })).toBeTruthy();
    // Provider step is not shown yet — base URL genuinely comes before it.
    expect(screen.queryByRole("heading", { name: "Connect source control" })).toBeNull();
    const input = screen.getByLabelText("Public base URL") as HTMLInputElement;
    expect(input.value).toBe(window.location.origin);
  });

  it("saving the base URL calls updateConfig with externalBaseUrl, then advances to the provider step", async () => {
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Save & continue");
    await waitFor(() => expect(api.updateConfig).toHaveBeenCalledWith({ externalBaseUrl: window.location.origin }));
    expect(await screen.findByRole("heading", { name: "Connect source control" })).toBeTruthy();
  });

  it("lets every step be skipped, reaching the finish step", async () => {
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Not now"); // base URL → provider
    await screen.findByRole("heading", { name: "Connect source control" });
    click("Continue"); // provider → execution
    await screen.findByRole("heading", { name: "Execution readiness" });
    click(/Skip for now|Continue/); // execution → recommendations
    await screen.findByRole("heading", { name: "Before production" });
    click("Continue"); // recommendations → finish
    expect(await screen.findByRole("heading", { name: "You're set up" })).toBeTruthy();
  });

  it("detects execution capacity from an online worker", async () => {
    workersValue = [onlineWorker];
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Not now");
    await screen.findByRole("heading", { name: "Connect source control" });
    click("Continue");
    await screen.findByRole("heading", { name: "Execution readiness" });
    expect(await screen.findByText("You're ready to run pipelines.")).toBeTruthy();
  });

  it("prompts to configure workers when no capacity is detected", async () => {
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Not now");
    await screen.findByRole("heading", { name: "Connect source control" });
    click("Continue");
    await screen.findByRole("heading", { name: "Execution readiness" });
    expect(screen.getByRole("link", { name: "Manage workers" })).toBeTruthy();
  });
});

describe("GettingStartedPage — skip and finish", () => {
  it("'Skip configuration' records the instance dismissal and opens the default workspace", async () => {
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Skip configuration");
    await waitFor(() => expect(loc()).toBe("/w/default"));
    expect(api.updateConfig).toHaveBeenCalledWith({ onboardingDismissed: true });
  });

  it("finish → create project routes to the manual project form when no provider is set", async () => {
    workersValue = [onlineWorker];
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Not now");
    await screen.findByRole("heading", { name: "Connect source control" });
    click("Continue");
    await screen.findByRole("heading", { name: "Execution readiness" });
    await screen.findByText("You're ready to run pipelines."); // wait for workers query → ready
    click("Continue");
    await screen.findByRole("heading", { name: "Before production" });
    click("Continue");
    await screen.findByRole("heading", { name: "You're set up" });
    click("Create your first project");
    await waitFor(() => expect(loc()).toBe("/w/default/projects/new"));
  });

  it("finish → create project routes to the repo flow when a provider is configured", async () => {
    workersValue = [onlineWorker];
    providersValue = [{ id: "p", provider: "github", configured: true }];
    renderWizard();
    await screen.findByRole("heading", { name: "Public base URL" });
    click("Not now");
    await screen.findByRole("heading", { name: "Connect source control" });
    click("Continue");
    await screen.findByRole("heading", { name: "Execution readiness" });
    await screen.findByText("You're ready to run pipelines."); // wait for workers query → ready
    click("Continue");
    await screen.findByRole("heading", { name: "Before production" });
    click("Continue");
    await screen.findByRole("heading", { name: "You're set up" });
    click("Create your first project");
    await waitFor(() => expect(loc()).toBe("/w/default/integrations"));
  });
});

describe("ProjectsPage — reopen hint", () => {
  function renderProjects(): void {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ProjectsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("offers the setup link to an admin while onboarding is not dismissed", async () => {
    renderProjects();
    expect(await screen.findByRole("link", { name: /Set up your instance/ })).toBeTruthy();
  });

  it("hides the setup link once onboarding is dismissed instance-wide", async () => {
    configValue = baseConfig({ onboardingDismissed: true });
    renderProjects();
    await screen.findByRole("link", { name: /New project/ });
    expect(screen.queryByRole("link", { name: /Set up your instance/ })).toBeNull();
  });

  it("does not show the setup link to a non-admin", async () => {
    meValue = memberMe;
    renderProjects();
    await screen.findByText(/first pipeline running/i);
    expect(screen.queryByRole("link", { name: /Set up your instance/ })).toBeNull();
  });
});
