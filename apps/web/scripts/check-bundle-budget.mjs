import { readFile, readdir, stat } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

const dist = new URL("../dist/", import.meta.url);
const html = await readFile(new URL("index.html", dist), "utf8");
const entry = html.match(/src="\/(assets\/index-[^"]+\.js)"/)?.[1];
if (!entry) throw new Error("Could not locate the initial JS entry");

const files = await readdir(new URL("assets/", dist));
const css = files.find((name) => /^index-.*\.css$/.test(name));
if (!css) throw new Error("Could not locate the initial CSS entry");

const budgets = [
  [entry, 180 * 1024],
  [`assets/${css}`, 35 * 1024],
];
for (const [relative, limit] of budgets) {
  const bytes = gzipSync(await readFile(join(dist.pathname, relative))).byteLength;
  if (bytes > limit) throw new Error(`${relative} is ${(bytes / 1024).toFixed(1)} KiB gzip; budget is ${(limit / 1024).toFixed(0)} KiB`);
  process.stdout.write(`${relative}: ${(bytes / 1024).toFixed(1)} KiB gzip\n`);
}

const imageBudgets = [
  [new URL("../src/assets/brand/mascot-beaver-badge.svg", import.meta.url), 50 * 1024],
];
for (const [url, limit] of imageBudgets) {
  const bytes = (await stat(url)).size;
  if (bytes > limit) throw new Error(`${url.pathname} exceeds its image budget`);
}
if (html.includes("fonts.googleapis.com") || html.includes("fonts.gstatic.com")) throw new Error("External font dependency found");
if (files.filter((name) => name.startsWith("startup-") && name.endsWith(".js")).length !== 1) throw new Error("Spanish startup catalogs must share one chunk");
