import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { CapacityState } from "@flowwright/api-contract";

const { QueueCapacityBanner } = await import("../src/features/dashboard/DashboardPage");

const counts = (over: Partial<Record<CapacityState, number>>): Record<CapacityState, number> => ({
  ready: 0,
  waiting_capacity: 0,
  blocked_no_worker: 0,
  blocked_draining: 0,
  blocked_incompatible: 0,
  ...over,
});

describe("QueueCapacityBanner", () => {
  it("renders nothing when every queued run is ready", () => {
    const { container } = render(<QueueCapacityBanner byCapacityState={counts({ ready: 5 })} />);
    expect(container.querySelector(".banner")).toBeNull();
  });

  it("renders nothing when there is no capacity breakdown", () => {
    const { container } = render(<QueueCapacityBanner byCapacityState={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it("flags blocked runs (no compatible worker) as a hard failure", () => {
    const { container } = render(<QueueCapacityBanner byCapacityState={counts({ blocked_no_worker: 2, ready: 1 })} />);
    const banner = container.querySelector(".banner");
    expect(banner?.classList.contains("fail")).toBe(true);
    expect(banner?.textContent).toContain("no compatible worker");
  });

  it("treats pure saturation as a soft (amber) warning, not a failure", () => {
    const { container } = render(<QueueCapacityBanner byCapacityState={counts({ waiting_capacity: 3 })} />);
    const banner = container.querySelector(".banner");
    expect(banner?.classList.contains("warn")).toBe(true);
    expect(banner?.classList.contains("fail")).toBe(false);
    expect(banner?.textContent).toContain("saturated");
  });

  it("escalates to failure when both blocked and saturated runs exist", () => {
    const { container } = render(<QueueCapacityBanner byCapacityState={counts({ waiting_capacity: 1, blocked_draining: 1 })} />);
    expect(container.querySelector(".banner")?.classList.contains("fail")).toBe(true);
  });
});
