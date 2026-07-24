import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Dot, Pill } from "../src/shared/ui/Pill";
import { ProjectForm } from "../src/features/projects/ProjectForm";

describe("status indicators don't rely on colour alone", () => {
  it("Dot is a labeled image", () => {
    const { rerender } = render(<Dot status="failed" />);
    expect(screen.getByRole("img", { name: "status: failed" })).toBeTruthy();
    rerender(<Dot status="" />);
    expect(screen.getByRole("img", { name: "no runs yet" })).toBeTruthy();
  });

  it("Pill carries the status as text", () => {
    // The canonical status label (see shared/ui/status) is title-cased; the
    // guarantee is that the status is present as text, not colour alone.
    render(<Pill status="success" />);
    expect(screen.getByText("Success")).toBeTruthy();
  });
});

describe("form inputs have accessible names", () => {
  it("ProjectForm fields are labeled (not placeholder-only)", () => {
    render(<ProjectForm submitLabel="Create" onSubmit={vi.fn()} />);
    for (const name of ["Project name", "Git repository URL", "Branch optional", "Pipeline file", "Setup command optional", "Schedule (cron) optional"]) {
      expect(screen.getByLabelText(name)).toBeTruthy();
    }
    // The submit button has an accessible name too.
    expect(screen.getByRole("button", { name: "Create" })).toBeTruthy();
  });
});
