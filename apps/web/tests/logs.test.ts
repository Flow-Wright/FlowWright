import { afterEach, describe, expect, it, vi } from "vitest";
import { capTail, fmtBytes } from "../src/shared/lib/util";
import { fetchFullStageLog, logsDownloadUrl } from "../src/shared/lib/api";

describe("capTail", () => {
  it("returns text unchanged when within the cap", () => {
    expect(capTail("short", 100)).toBe("short");
  });

  it("trims the oldest output on a line boundary and marks it", () => {
    const text = "line1\nline2\nline3\nline4\n";
    const out = capTail(text, 12);
    expect(out.startsWith("…(earlier output trimmed)…\n")).toBe(true);
    expect(out).not.toContain("line1");
    expect(out).toContain("line4");
  });
});

describe("fmtBytes", () => {
  it("formats bytes, KB and MB", () => {
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(2048)).toBe("2.0 KB");
    expect(fmtBytes(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(fmtBytes(10 * 1024 * 1024 * 1024)).toBe("10.0 GB");
  });
});

describe("log download + paged fetch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("builds the download URL", () => {
    expect(logsDownloadUrl("r 1")).toBe("/api/runs/r%201/logs/download");
  });

  it("pages a stage log until eof", async () => {
    const pages = [
      { stageId: "build", offset: 0, content: "abc", nextOffset: 3, size: 6, eof: false },
      { stageId: "build", offset: 3, content: "def", nextOffset: 6, size: 6, eof: true },
    ];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, status: 200, json: async () => pages[call++] } as unknown as Response),
    ));
    expect(await fetchFullStageLog("r1", "build")).toBe("abcdef");
    expect(call).toBe(2);
  });
});
