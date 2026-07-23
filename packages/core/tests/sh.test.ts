import { describe, it, expect, afterEach } from "vitest";
import { sh, tokenizeTemplate, type ShValue } from "../src/sh.js";
import { setActiveRecorder, clearActiveRecorder, type StageRecorder } from "../src/recorder.js";

/** Helper tag to capture a TemplateStringsArray and tokenize it. */
const tok = (strings: TemplateStringsArray, ...values: ShValue[]): string[] => tokenizeTemplate(strings, values);

afterEach(() => clearActiveRecorder());

describe("tokenizeTemplate", () => {
  it("splits static text on whitespace", () => {
    expect(tok`pnpm test`).toEqual(["pnpm", "test"]);
    expect(tok`  pnpm   run   build  `).toEqual(["pnpm", "run", "build"]);
  });

  it("treats a scalar interpolation as one atomic token", () => {
    const file = "a file.txt";
    expect(tok`cat ${file}`).toEqual(["cat", "a file.txt"]);
  });

  it("attaches interpolations adjacent to static text", () => {
    expect(tok`foo${"X"}bar`).toEqual(["fooXbar"]);
    expect(tok`--tag=${"v1.2"}`).toEqual(["--tag=v1.2"]);
  });

  it("stringifies numbers", () => {
    expect(tok`node --max ${4}`).toEqual(["node", "--max", "4"]);
  });

  it("expands array interpolations to one token each", () => {
    expect(tok`echo ${["a", "b", "c"]}`).toEqual(["echo", "a", "b", "c"]);
  });
});

describe("sh recording", () => {
  function record(fn: () => Promise<void>): Promise<StageRecorder> {
    const rec: StageRecorder = { steps: [], produces: [], cacheKeys: [], stashes: [] };
    setActiveRecorder(rec);
    return fn().finally(() => clearActiveRecorder()).then(() => rec);
  }

  it("records the tagged-template form as a no-shell exec step", async () => {
    const rec = await record(async () => {
      await sh`pnpm test`;
    });
    expect(rec.steps).toEqual([
      { shell: false, cmd: ["pnpm", "test"], raw: null, cwd: ".", env: {}, timeout: null },
    ]);
  });

  it("records the array form as a no-shell exec step with options", async () => {
    const rec = await record(async () => {
      await sh(["pnpm", "build"], { cwd: "packages/api", env: { NODE_ENV: "production" }, timeout: "5m" });
    });
    expect(rec.steps[0]).toEqual({
      shell: false,
      cmd: ["pnpm", "build"],
      raw: null,
      cwd: "packages/api",
      env: { NODE_ENV: "production" },
      timeout: "5m",
    });
  });

  it("records string and sh.raw forms as shell steps", async () => {
    const rec = await record(async () => {
      await sh("a | b");
      await sh.raw("c && d", { cwd: "x" });
    });
    expect(rec.steps).toEqual([
      { shell: true, cmd: null, raw: "a | b", cwd: ".", env: {}, timeout: null },
      { shell: true, cmd: null, raw: "c && d", cwd: "x", env: {}, timeout: null },
    ]);
  });

  it("throws when called outside a stage body", () => {
    clearActiveRecorder();
    expect(() => sh`x`).toThrow(/recording pass/);
    expect(() => sh.raw("y")).toThrow(/recording pass/);
  });
});
