import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { RevealInput } from "../src/shared/ui/RevealInput";

function Harness(): JSX.Element {
  const [v, setV] = useState("hunter2");
  return <RevealInput value={v} onChange={setV} ariaLabel="Value" />;
}

describe("RevealInput", () => {
  it("masks by default and toggles to reveal what you typed", () => {
    render(<Harness />);
    const input = screen.getByLabelText("Value") as HTMLInputElement;
    expect(input.type).toBe("password");

    fireEvent.click(screen.getByRole("button", { name: /show value/i }));
    expect((screen.getByLabelText("Value") as HTMLInputElement).type).toBe("text");

    fireEvent.click(screen.getByRole("button", { name: /hide value/i }));
    expect((screen.getByLabelText("Value") as HTMLInputElement).type).toBe("password");
  });
});
