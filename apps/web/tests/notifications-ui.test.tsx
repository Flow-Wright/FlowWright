import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useNotificationStore } from "../src/shared/lib/notifications";
import { Notifications } from "../src/shared/ui/Notifications";

describe("Notifications", () => {
  beforeEach(() => {
    useNotificationStore.setState({
      notifications: [{ id: "login-error", kind: "error", message: "Could not sign in." }],
    });
  });

  it("renders Signal feedback semantics and dismisses the toast", async () => {
    const { container } = render(<Notifications />);

    expect(container.querySelector(".notifications")?.getAttribute("aria-live")).toBe("polite");
    expect(container.querySelector(".toast.error")).toBeTruthy(); // error toast
    // Error notifications use the beaver badge's danger tone.
    expect(container.querySelector(".toast.error .beaver-badge.bv-danger")).toBeTruthy();
    expect(screen.getByText("Could not sign in.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    // Dismissal now plays an exit animation before unmounting.
    await waitFor(() => expect(screen.queryByText("Could not sign in.")).toBeNull());
  });
});
