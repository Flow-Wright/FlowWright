import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packPath, unpackInto } from "../src/tar.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "fw-tar-"));
  dirs.push(d);
  return d;
};

describe("tar pack/unpack", () => {
  it("round-trips a directory tree, preserving structure + content", () => {
    const src = tmp();
    mkdirSync(join(src, "a", "b"), { recursive: true });
    writeFileSync(join(src, "root.txt"), "root");
    writeFileSync(join(src, "a", "x.txt"), "ex");
    writeFileSync(join(src, "a", "b", "deep.bin"), Buffer.from([1, 2, 3, 0, 255]));

    const blob = packPath(src);
    const dest = join(tmp(), "out");
    unpackInto(blob, dest);

    expect(readFileSync(join(dest, "root.txt"), "utf8")).toBe("root");
    expect(readFileSync(join(dest, "a", "x.txt"), "utf8")).toBe("ex");
    expect([...readFileSync(join(dest, "a", "b", "deep.bin"))]).toEqual([1, 2, 3, 0, 255]);
  });

  it("round-trips a single file to the exact destination path", () => {
    const src = tmp();
    writeFileSync(join(src, "f"), "hello");
    const blob = packPath(join(src, "f"));
    const dest = join(tmp(), "restored.txt");
    unpackInto(blob, dest);
    expect(readFileSync(dest, "utf8")).toBe("hello");
  });

  it("handles a deep/long nested path (ustar name+prefix split)", () => {
    const src = tmp();
    const deep = join(src, "node_modules", ".pnpm", "some-very-long-package-name@1.2.3", "node_modules", "some-very-long-package-name", "dist");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "index.js"), "module.exports = 1");
    const dest = join(tmp(), "out");
    unpackInto(packPath(src), dest);
    expect(readFileSync(join(dest, "node_modules", ".pnpm", "some-very-long-package-name@1.2.3", "node_modules", "some-very-long-package-name", "dist", "index.js"), "utf8")).toBe("module.exports = 1");
  });
});
