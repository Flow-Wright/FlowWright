import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { PublicTopBar } from "../src/layout/PublicTopBar";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: false, open: false, role: "viewer", permissions: [] }),
    },
  };
});

function renderBar(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <PublicTopBar />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PublicTopBar", () => {
  it("shows the brand home link and the language selector", () => {
    renderBar();
    const brand = screen.getByRole("link", { name: "FlowWright home" });
    expect(brand.getAttribute("href")).toBe("/");
    expect(screen.getByText("FlowWright")).toBeTruthy();
    // Desktop styled Select + minimal mobile native <select> share the "Language"
    // name; CSS shows only one per viewport, but jsdom applies no stylesheet.
    expect(screen.getAllByRole("combobox", { name: "Language" }).length).toBeGreaterThan(0);
  });
});
