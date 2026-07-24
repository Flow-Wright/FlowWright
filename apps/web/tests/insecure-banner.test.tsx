import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { InsecureBanner } from "../src/layout/InsecureBanner";

describe("InsecureBanner", () => {
  it("loudly explains the open-server risk with first-run guidance and a CTA", () => {
    render(<MemoryRouter><InsecureBanner /></MemoryRouter>);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The dam's wide open");
    expect(alert.textContent).toContain("every visitor on the network is an admin");
    expect(alert.textContent).toContain("Turn on authentication in Settings");
    expect(screen.getByRole("link", { name: /Secure it/ }).getAttribute("href")).toBe("/admin/settings");
  });
});
