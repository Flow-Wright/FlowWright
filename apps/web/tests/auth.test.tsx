import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { UseQueryResult } from "@tanstack/react-query";
import type { MeDto } from "@flowwright/api-contract";
import { RoleBadge } from "../src/features/auth/RoleBadge";
import { SessionBadge } from "../src/features/auth/SessionBadge";
import { ApiRequestError } from "../src/shared/lib/api";

const me = (over: Partial<MeDto>): MeDto => ({ authenticated: true, open: false, role: "viewer", permissions: [], ...over });
const q = (over: Partial<UseQueryResult<MeDto>>): UseQueryResult<MeDto> => ({ isLoading: false, error: null, data: undefined, ...over } as unknown as UseQueryResult<MeDto>);

describe("RoleBadge", () => {
  it("shows the role, the open-admin mode, or signed-out", () => {
    const { rerender } = render(<RoleBadge me={me({ role: "admin" })} />);
    expect(screen.getByText("admin")).toBeTruthy();
    rerender(<RoleBadge me={me({ open: true, authenticated: false })} />);
    expect(screen.getByText("open · admin")).toBeTruthy();
    rerender(<RoleBadge me={undefined} />);
    expect(screen.getByText("signed out")).toBeTruthy();
  });
});

describe("SessionBadge", () => {
  function renderBadge(query: UseQueryResult<MeDto>): void {
    render(<MemoryRouter><SessionBadge me={query} /></MemoryRouter>);
  }
  it("offers a sign-in link when signed out or rejected", () => {
    renderBadge(q({ data: me({ authenticated: false }) }));
    expect(screen.getByRole("link", { name: "sign in" }).getAttribute("href")).toBe("/login");
  });
  it("flags a rejected browser session", () => {
    renderBadge(q({ error: new ApiRequestError(401, "nope") }));
    expect(screen.getByText(/Sign in required/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "sign in" })).toBeTruthy();
  });
  it("shows the actor and role when authenticated", () => {
    renderBadge(q({ data: me({ authenticated: true, name: "alice", role: "member" }) }));
    expect(screen.getByText("alice")).toBeTruthy();
    expect(screen.getByText("member")).toBeTruthy();
  });
});
