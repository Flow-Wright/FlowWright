import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { cleanup, configure } from "@testing-library/react";
import { initI18n, i18n, UI_NAMESPACES } from "../src/i18n";

// The default 1000ms findBy/waitFor timeout is too tight on cold CI runners —
// async workspace/route resolution occasionally lands just past 1s. Give async
// queries headroom so slow-but-correct renders don't flake.
configure({ asyncUtilTimeout: 5000 });

let unexpectedFetches: string[] = [];

beforeAll(async () => {
  await initI18n();
  await i18n.changeLanguage("en");
  // Component tests render feature leaves directly, outside the application's
  // Suspense boundary. Preload English so they stay synchronous and deterministic.
  await i18n.loadNamespaces(UI_NAMESPACES);
});

if (typeof localStorage.getItem !== "function") {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
      clear: () => {
        values.clear();
      },
    },
  });
}

function fetchLabel(input: RequestInfo | URL, init?: RequestInit): string {
  const method =
    init?.method ??
    (typeof Request !== "undefined" && input instanceof Request
      ? input.method
      : "GET");
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : typeof Request !== "undefined" && input instanceof Request
          ? input.url
          : String(input);
  return `${method} ${url}`;
}

beforeEach(() => {
  unexpectedFetches = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const label = fetchLabel(input, init);
      unexpectedFetches.push(label);
      return Promise.reject(
        new Error(
          `Unexpected fetch in web test: ${label}. Mock the API method used by this test, or stub global fetch for API-client tests.`
        )
      );
    })
  );
});

// Unmount any rendered React trees between tests so DOM and query state never
// leak across cases.
afterEach(() => {
  let cleanupError: unknown;
  try {
    cleanup();
  } catch (error) {
    cleanupError = error;
  }
  const calls = unexpectedFetches;
  unexpectedFetches = [];
  vi.unstubAllGlobals();
  if (cleanupError !== undefined) throw cleanupError;
  if (calls.length > 0) {
    throw new Error(
      [
        "Unexpected network calls escaped the web test API mocks:",
        ...calls.map((call) => `- ${call}`),
        "Mock the relevant method on apps/web/src/shared/lib/api.ts, or explicitly stub global fetch in API-client tests.",
      ].join("\n")
    );
  }
});
