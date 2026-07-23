import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotificationStore } from "../src/shared/lib/notifications";

describe("notification store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.setState({ notifications: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds a notification", () => {
    useNotificationStore.getState().notify("error", "boom");
    const ns = useNotificationStore.getState().notifications;
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ kind: "error", message: "boom" });
  });

  it("keeps only the four most recent notifications", () => {
    const { notify } = useNotificationStore.getState();
    for (let i = 0; i < 6; i++) notify("info", `msg ${i}`);
    const ns = useNotificationStore.getState().notifications;
    expect(ns).toHaveLength(4);
    expect(ns[0]?.message).toBe("msg 2");
    expect(ns[3]?.message).toBe("msg 5");
  });

  it("dismisses a notification by id", () => {
    useNotificationStore.getState().notify("success", "done");
    const id = useNotificationStore.getState().notifications[0]!.id;
    useNotificationStore.getState().dismiss(id);
    expect(useNotificationStore.getState().notifications).toHaveLength(0);
  });

  it("auto-dismisses a notification after 6s", () => {
    useNotificationStore.getState().notify("error", "transient");
    expect(useNotificationStore.getState().notifications).toHaveLength(1);
    vi.advanceTimersByTime(6000);
    expect(useNotificationStore.getState().notifications).toHaveLength(0);
  });
});
