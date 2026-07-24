import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { createLogBatcher, LIVE_LOG_FLUSH_MS, LogLines, visibleRange } from "../src/features/runs/RunDetail";

describe("live log batching", () => {
  it("coalesces a 200-event burst into one ordered update", () => {
    vi.useFakeTimers();
    const updates: string[] = [];
    const batcher = createLogBatcher((chunk) => updates.push(chunk));
    for (let i = 0; i < 200; i += 1) batcher.push(`${i},`);
    expect(updates).toHaveLength(0);
    vi.advanceTimersByTime(LIVE_LOG_FLUSH_MS);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toBe(Array.from({ length: 200 }, (_, i) => `${i},`).join(""));
    batcher.dispose();
    vi.useRealTimers();
  });
});

describe("visibleRange", () => {
  it("windows a small slice of a large list at the top", () => {
    const { start, end } = visibleRange(0, 360, 5000); // 360px viewport ≈ 20 rows
    expect(start).toBe(0);
    expect(end).toBeLessThan(60); // overscan only — not all 5000
  });

  it("offsets the window when scrolled", () => {
    const { start, end } = visibleRange(18 * 1000, 360, 5000); // scrolled to ~row 1000
    expect(start).toBeGreaterThan(980);
    expect(start).toBeLessThan(1000);
    expect(end - start).toBeLessThan(60);
  });

  it("clamps to the list bounds", () => {
    expect(visibleRange(0, 360, 10)).toMatchObject({ start: 0, end: 10 });
    const { end } = visibleRange(18 * 4990, 360, 5000);
    expect(end).toBe(5000);
  });
});

describe("LogLines", () => {
  it("renders one row per line for a small log", () => {
    const { container } = render(<LogLines lines={["a", "b", "c"]} />);
    const rows = container.querySelectorAll(".log-line");
    expect([...rows].map((r) => r.textContent)).toEqual(["a", "b", "c"]);
    expect(container.querySelectorAll(".log-row")).toHaveLength(0); // virtual-only class
  });

  it("highlights failure lines and shows a jump control", () => {
    const { container, queryByRole } = render(<LogLines lines={["ok", "× loads a pipeline", "FAIL tests/x", "done"]} />);
    expect(container.querySelectorAll(".log-line.err")).toHaveLength(2);
    expect(queryByRole("button", { name: /next failure/i })).not.toBeNull();
  });

  it("has no jump control when there are no failures", () => {
    const { queryByRole } = render(<LogLines lines={["ok", "all good"]} />);
    expect(queryByRole("button", { name: /next failure/i })).toBeNull();
  });

  it("collapses an absurdly long line and expands it on click", () => {
    const long = "x".repeat(5000);
    const { container } = render(<LogLines lines={[long]} />);
    const line = container.querySelector(".log-line") as HTMLElement;
    expect(line.textContent!.length).toBeLessThan(600); // truncated
    const toggle = line.querySelector(".log-more") as HTMLButtonElement;
    fireEvent.click(toggle);
    expect(container.querySelector(".log-line")!.textContent).toContain(long);
  });

  it("virtualizes a large log — only a window of rows is in the DOM", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    const { container } = render(<LogLines lines={lines} />);
    const rows = container.querySelectorAll(".log-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(200); // far fewer than 5000
    // the full scroll height is reserved so the scrollbar is correct
    const inner = container.querySelector(".log-virtual > div") as HTMLElement;
    expect(inner.style.height).toBe(`${5000 * 18}px`);
  });
});
