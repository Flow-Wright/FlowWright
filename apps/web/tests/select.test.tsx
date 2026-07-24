import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Select, type SelectOption } from "../src/shared/ui/Select";

const OPTS: SelectOption[] = [
  { value: "admin", color: "#c2f53c" },
  { value: "member" },
  { value: "viewer" },
];

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

function mockGeometry(
  triggerRect: () => DOMRect,
  { viewportWidth = 800, viewportHeight = 800, menuHeight = 180 } = {},
): void {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(viewportWidth);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(viewportHeight);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("sel-menu") ? menuHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("sel-trigger")) return triggerRect();
    if (this.classList.contains("sel-menu")) return rect(0, 0, 200, menuHeight);
    return rect(0, 0, 0, 0);
  });
}

function SingleHarness({ onChange }: { onChange: (v: string) => void }): JSX.Element {
  const [v, setV] = useState<string | null>(null);
  return <Select ariaLabel="role" placeholder="select role" options={OPTS} value={v} onChange={(x) => { setV(x); onChange(x); }} />;
}

function MultiHarness(): JSX.Element {
  const [v, setV] = useState<string[]>([]);
  return <Select ariaLabel="actions" placeholder="all actions" multi searchable options={OPTS} value={v} onChange={setV} />;
}

describe("Select", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("single: opens, selects an option, closes, and reports the value", () => {
    const onChange = vi.fn();
    render(<SingleHarness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "role" });
    expect(trigger.textContent).toContain("select role");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "member" }));

    expect(onChange).toHaveBeenCalledWith("member");
    expect(screen.queryByRole("listbox")).toBeNull(); // closed after single pick
    expect(trigger.textContent).toContain("member");
  });

  it("multi: toggles options into chips and stays open with a footer", () => {
    render(<MultiHarness />);
    fireEvent.click(screen.getByRole("combobox", { name: "actions" }));
    fireEvent.click(screen.getByRole("option", { name: "admin" }));
    fireEvent.click(screen.getByRole("option", { name: "viewer" }));

    expect(screen.getByRole("listbox")).toBeTruthy(); // still open
    expect(screen.getByText("2 selected")).toBeTruthy();
    const trigger = screen.getByRole("combobox", { name: "actions" });
    expect(within(trigger).getByText("admin")).toBeTruthy(); // chip
    expect(within(trigger).getByText("viewer")).toBeTruthy();
  });

  it("searchable: filters options and shows an empty state for no matches", () => {
    render(<MultiHarness />);
    fireEvent.click(screen.getByRole("combobox", { name: "actions" }));
    fireEvent.change(screen.getByLabelText("Filter options"), { target: { value: "adm" } });
    expect(screen.getByRole("option", { name: "admin" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "member" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Filter options"), { target: { value: "zzz" } });
    expect(screen.getByText(/No matches/)).toBeTruthy();
  });

  it("positions the menu below the trigger when it fits", () => {
    mockGeometry(() => rect(100, 100, 120, 34));
    render(<SingleHarness onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("combobox", { name: "role" }));

    const menu = screen.getByRole("listbox");
    expect(menu.dataset.placement).toBe("bottom");
    expect(menu.style.top).toBe("140px");
    expect(menu.style.left).toBe("100px");
    expect(menu.style.width).toBe("200px");
  });

  it("flips the menu above the trigger near the bottom edge", () => {
    mockGeometry(() => rect(100, 730, 120, 34));
    render(<SingleHarness onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("combobox", { name: "role" }));

    const menu = screen.getByRole("listbox");
    expect(menu.dataset.placement).toBe("top");
    expect(menu.style.top).toBe("544px");
    expect(menu.style.maxHeight).toBe("716px");
  });

  it("clamps the menu inside the left and right viewport margins", () => {
    let triggerRect = rect(-30, 100, 100, 34);
    mockGeometry(() => triggerRect);
    render(<SingleHarness onChange={vi.fn()} />);
    const trigger = screen.getByRole("combobox", { name: "role" });

    fireEvent.click(trigger);
    expect(screen.getByRole("listbox").style.left).toBe("8px");

    triggerRect = rect(760, 100, 100, 34);
    fireEvent.scroll(window);
    expect(screen.getByRole("listbox").style.left).toBe("592px");
  });

  it("aligns the menu to the trigger's inline start in RTL layouts", () => {
    mockGeometry(() => rect(400, 100, 100, 34));
    render(<div dir="rtl"><SingleHarness onChange={vi.fn()} /></div>);

    fireEvent.click(screen.getByRole("combobox", { name: "role" }));

    expect(screen.getByRole("listbox").style.left).toBe("300px");
  });

  it("limits menu height to the available viewport space", () => {
    mockGeometry(() => rect(100, 80, 120, 34), { viewportHeight: 200 });
    render(<SingleHarness onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("combobox", { name: "role" }));

    const menu = screen.getByRole("listbox");
    expect(menu.dataset.placement).toBe("bottom");
    expect(menu.style.maxHeight).toBe("72px");

    // Re-measuring unchanged geometry must not leak the temporary unconstrained style.
    fireEvent.resize(window);
    expect(menu.style.maxHeight).toBe("72px");
  });

  it("repositions an open menu after its scroll container moves", () => {
    let triggerRect = rect(100, 100, 120, 34);
    mockGeometry(() => triggerRect);
    render(<SingleHarness onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("combobox", { name: "role" }));
    expect(screen.getByRole("listbox").style.top).toBe("140px");

    triggerRect = rect(100, 40, 120, 34);
    fireEvent.scroll(window);

    expect(screen.getByRole("listbox").style.top).toBe("80px");
  });
});
