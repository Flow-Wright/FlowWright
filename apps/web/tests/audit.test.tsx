import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const apiMocks = vi.hoisted(() => ({ audit: vi.fn() }));

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return { ...actual, api: { ...actual.api, audit: apiMocks.audit } };
});

const { Audit } = await import("../src/features/audit/Audit");
const { categoryFor, isDestructive } = await import("../src/features/audit/audit-shared");
const now = Date.now();
const events = [
  { seq: 3, at: now, actor: "alex", action: "run.cancel", target: "#a3f2", workspaceId: "ws-main", details: null },
  { seq: 2, at: now - 60_000, actor: "dk", action: "credential.create", target: "billing/TOKEN", workspaceId: null, details: { type: "secret" } },
  { seq: 1, at: now - 86_400_000, actor: "schedule", action: "run.trigger", target: "#a3f7", workspaceId: "ws-main", details: { branch: "main" } },
];

function renderAudit(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><MemoryRouter><Audit /></MemoryRouter></QueryClientProvider>);
}

describe("Audit page", () => {
  beforeEach(() => {
    apiMocks.audit.mockReset().mockResolvedValue(events);
  });

  it("classifies production action namespaces into the correct tabs", () => {
    expect(categoryFor("run.enqueue")).toBe("runs");
    expect(categoryFor("credential.rotate")).toBe("credentials");
    expect(categoryFor("user.role")).toBe("auth");
    expect(categoryFor("user.token")).toBe("auth");
    expect(categoryFor("profile.update")).toBe("auth");
    expect(categoryFor("worker.identity.revoke")).toBe("workers");
    expect(categoryFor("workspace.member.update")).toBe("projects");
    expect(categoryFor("sourcecontrol.push")).toBe("sourceControl");
    expect(categoryFor("provider.installation.revoke")).toBe("sourceControl");
    expect(categoryFor("account.link")).toBe("sourceControl");
    expect(categoryFor("notification.sent")).toBe("notifications");
    expect(categoryFor("config.update")).toBe("system");
  });

  it("flags only actions that actually destroy or deny something", () => {
    for (const a of ["project.delete", "project.archive", "credential.resolve_failed", "provider.installation.revoke", "workspace.member.remove", "auth.mfa.failure", "provider.event.skipped"]) {
      expect(isDestructive(a), a).toBe(true);
    }
    // `unarchive` contains `archive`: a substring test painted a restore red.
    for (const a of ["project.unarchive", "worker.identity.restore", "worker.resume", "credential.rotate", "auth.login"]) {
      expect(isDestructive(a), a).toBe(false);
    }
  });

  it("renders grouped live events, metadata, categories, and the current count", async () => {
    renderAudit();
    expect(await screen.findByRole("heading", { name: "Audit log" })).toBeTruthy();
    expect(await screen.findByText("run.cancel", { selector: "code" })).toBeTruthy();
    expect(screen.getByText("3 events", { selector: ".audit-count" })).toBeTruthy();
    expect(screen.getByText("billing/TOKEN")).toBeTruthy();
    expect(screen.getAllByText("ws-main").length).toBeGreaterThan(0);
    const kv = [...document.querySelectorAll(".audit-kv")].find((el) => el.textContent === "branch main");
    expect(kv).toBeTruthy();
    expect(kv?.closest(".audit-event-details")?.getAttribute("title")).toBe('{"branch":"main"}');
    expect(screen.getByRole("button", { name: "Runs" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Credentials" })).toBeTruthy();
    expect(screen.getAllByRole("region").length).toBeGreaterThan(0);
  });

  it("filters events by text, actor, action, and category", async () => {
    renderAudit();
    await screen.findByText("run.cancel", { selector: "code" });

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter audit log" }), { target: { value: "branch" } });
    expect(screen.queryByText("run.cancel", { selector: "code" })).toBeNull();
    expect(screen.getByText("run.trigger", { selector: "code" })).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter audit log" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Filter by actor" }));
    fireEvent.click(screen.getByRole("option", { name: "alex" }));
    await waitFor(() => expect(screen.queryByText("credential.create", { selector: "code" })).toBeNull());
    expect(screen.getByText("1 of 3 event", { selector: ".audit-count" })).toBeTruthy();

    fireEvent.click(screen.getByRole("combobox", { name: "Filter by action" }));
    fireEvent.click(screen.getByRole("option", { name: "credential.create" }));
    expect(await screen.findByText("No entries match these filters.")).toBeTruthy();
  });

  it("uses mobile category shortcuts to narrow the log", async () => {
    renderAudit();
    await screen.findByText("run.cancel", { selector: "code" });
    const categories = screen.getByLabelText("Audit categories");
    fireEvent.click(within(categories).getByRole("button", { name: "Credentials" }));
    expect(screen.getByText("credential.create", { selector: "code" })).toBeTruthy();
    expect(screen.queryByText("run.cancel", { selector: "code" })).toBeNull();
    expect(within(categories).getByRole("button", { name: "Credentials" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("exports the currently visible events as CSV", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:audit");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderAudit();
    await screen.findByText("run.cancel", { selector: "code" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter audit log" }), { target: { value: "alex" } });
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:audit");
    createObjectURL.mockRestore(); revokeObjectURL.mockRestore(); click.mockRestore();
  });

  it("renders a loading state", () => {
    apiMocks.audit.mockReturnValueOnce(new Promise(() => {}));
    renderAudit();
    expect(screen.getByText("Loading the audit log…")).toBeTruthy();
  });

  it("renders an empty state", async () => {
    apiMocks.audit.mockResolvedValueOnce([]);
    renderAudit();
    expect(await screen.findByText("No activity yet")).toBeTruthy();
  });

  it("renders an error state", async () => {
    apiMocks.audit.mockRejectedValueOnce(new Error("offline"));
    renderAudit();
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the audit log.");
  });
});
