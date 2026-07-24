import { describe, expect, it } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmProvider, useConfirm } from "../src/shared/ui/ConfirmDialog";

function Inner(): JSX.Element {
  const confirm = useConfirm();
  const [result, setResult] = useState("");
  return (
    <>
      <button
        onClick={async () =>
          setResult((await confirm({ title: "Delete your account?", confirmLabel: "Delete account", danger: true, requireText: "admin" })) ? "confirmed" : "cancelled")
        }
      >
        open
      </button>
      <div data-testid="result">{result}</div>
    </>
  );
}

function App(): JSX.Element {
  return (
    <ConfirmProvider>
      <Inner />
    </ConfirmProvider>
  );
}

describe("ConfirmDialog", () => {
  it("gates the destructive action behind type-to-confirm", async () => {
    render(<App />);
    fireEvent.click(screen.getByText("open"));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const confirmBtn = screen.getByRole("button", { name: "Delete account" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    const input = screen.getByLabelText(/type admin to confirm/i);
    fireEvent.change(input, { target: { value: "adm" } });
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "admin" } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(screen.getByTestId("result").textContent).toBe("confirmed"));
  });

  it("resolves false on Escape", async () => {
    render(<App />);
    fireEvent.click(screen.getByText("open"));
    await screen.findByRole("dialog");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("result").textContent).toBe("cancelled"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
