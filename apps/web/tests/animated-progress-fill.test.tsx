import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";

const { AnimatedProgressFill } = await import("../src/shared/ui/AnimatedProgressFill");

describe("AnimatedProgressFill", () => {
  it("clamps percentage values and applies the shared CSS transition class", () => {
    const { container, rerender } = render(<AnimatedProgressFill value={150} className="warn" />);
    let fill = container.querySelector<HTMLElement>("[data-progress-fill]")!;
    expect(fill.dataset.progressValue).toBe("100");
    expect(fill.style.width).toBe("100%");
    expect(fill.classList.contains("animated-progress-fill")).toBe(true);
    expect(fill.classList.contains("warn")).toBe(true);

    rerender(<AnimatedProgressFill value={-25} />);
    fill = container.querySelector<HTMLElement>("[data-progress-fill]")!;
    expect(fill.dataset.progressValue).toBe("0");
    expect(fill.style.width).toBe("0%");
  });

  it("renders the final width directly for CSS to animate", () => {
    const { container } = render(<AnimatedProgressFill value={42} />);
    const fill = container.querySelector<HTMLElement>("[data-progress-fill]")!;
    expect(fill.style.width).toBe("42%");
  });
});
