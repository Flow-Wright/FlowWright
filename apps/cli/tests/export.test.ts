import { describe, it, expect } from "vitest";
import { exportConfig, exportCommand } from "../src/export.js";
import type { Io } from "../src/io.js";

describe("exportConfig", () => {
  it("generates a GitHub Actions workflow that runs flow", () => {
    const yml = exportConfig("github-actions")!;
    expect(yml).toContain("actions/checkout@v7");
    expect(yml).toContain("actions/setup-node@v6");
    expect(yml).toContain("npx @flowwright/cli run");
  });

  it("generates GitLab and Jenkins wrappers", () => {
    expect(exportConfig("gitlab-ci")).toContain("npx @flowwright/cli run");
    expect(exportConfig("jenkins")).toContain("sh 'npx @flowwright/cli run'");
  });

  it("returns null for an unknown target", () => {
    expect(exportConfig("travis")).toBeNull();
  });
});

describe("exportCommand", () => {
  function mkIo(): { io: Io; out: () => string; err: () => string } {
    const o: string[] = [];
    const e: string[] = [];
    const io: Io = { out: (s) => o.push(s), err: (s) => e.push(s), cwd: ".", color: false, json: false, env: {} };
    return { io, out: () => o.join(""), err: () => e.join("") };
  }

  it("prints the config for a known target", () => {
    const { io, out } = mkIo();
    expect(exportCommand(io, "github-actions")).toBe(0);
    expect(out()).toContain("npx @flowwright/cli run");
  });

  it("errors for an unknown target", () => {
    const { io, err } = mkIo();
    expect(exportCommand(io, "bamboo")).toBe(1);
    expect(err()).toContain("unknown export target");
  });
});
