import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { resolveState, StateView } from "../src/shared/ui/StateView";
import { ApiRequestError } from "../src/shared/lib/api";

const M = {
  loading: "Loading…",
  notFound: "Run not found.",
  unauthorized: "Sign in to continue.",
  forbidden: "No permission.",
  error: "Could not load.",
  empty: "Nothing yet.",
};

describe("resolveState", () => {
  it("reports loading", () => {
    expect(resolveState({ isLoading: true, error: null, messages: M })).toMatchObject({ kind: "loading", message: "Loading…" });
  });

  it("maps a 404 to not-found", () => {
    expect(resolveState({ isLoading: false, error: new ApiRequestError(404, "x"), messages: M })).toMatchObject({ kind: "notfound", message: "Run not found." });
  });

  it("maps 401/403 to auth states", () => {
    expect(resolveState({ isLoading: false, error: new ApiRequestError(401, "x"), messages: M })).toMatchObject({ kind: "unauthorized", message: "Sign in to continue." });
    expect(resolveState({ isLoading: false, error: new ApiRequestError(403, "x"), messages: M })).toMatchObject({ kind: "forbidden", message: "No permission." });
  });

  it("falls back to a generic error (incl. non-API errors and 404 without a message)", () => {
    expect(resolveState({ isLoading: false, error: new Error("boom"), messages: M })).toMatchObject({ kind: "error", message: "Could not load." });
    expect(resolveState({ isLoading: false, error: new ApiRequestError(500, "x"), messages: M })).toMatchObject({ kind: "error" });
    expect(resolveState({ isLoading: false, error: new ApiRequestError(404, "x"), messages: { error: "err" } })).toMatchObject({ kind: "error" });
  });

  it("distinguishes empty from ready", () => {
    expect(resolveState({ isLoading: false, error: null, isEmpty: true, messages: M })).toMatchObject({ kind: "empty", message: "Nothing yet." });
    expect(resolveState({ isLoading: false, error: null, isEmpty: false, messages: M })).toMatchObject({ kind: "ready" });
  });
});

describe("StateView", () => {
  it("renders the forbidden message without any bearer-token hint", () => {
    render(<StateView state={resolveState({ isLoading: false, error: new ApiRequestError(403, "x"), messages: M })} />);
    expect(screen.getByText("No permission.")).toBeTruthy();
    expect(screen.queryByText(/bearer token/i)).toBeNull();
  });

  it("renders a plain message for non-auth states", () => {
    render(<StateView state={resolveState({ isLoading: false, error: new ApiRequestError(404, "x"), messages: M })} />);
    expect(screen.getByText("Run not found.")).toBeTruthy();
    expect(screen.queryByText(/bearer token/i)).toBeNull();
  });
});
