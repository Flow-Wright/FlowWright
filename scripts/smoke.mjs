#!/usr/bin/env node
/**
 * Release smoke gate.
 *
 * Black-box, no browser, CI-friendly. Exits non-zero on the first failed check.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER = join(ROOT, "apps/server/dist/main.js");
const WEB_INDEX = join(ROOT, "apps/web/dist/index.html");
const BOOT_TIMEOUT_MS = 30_000;

// Default to a free ephemeral port so a running dev server can't break the gate;
// SMOKE_PORT pins it, for example to 4317 during a manual run.
let PORT = process.env.SMOKE_PORT ?? "";
let BASE = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(String(port)));
    });
  });
}

let failures = 0;
function check(name, ok, detail = "") {
  process.stdout.write(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` — ${detail}` : ""}\n`);
  if (!ok) failures += 1;
}

async function get(path, headers = {}) {
  const res = await fetch(`${BASE}${path}`, { headers, redirect: "manual" });
  return { status: res.status, ct: res.headers.get("content-type") ?? "", body: await res.text() };
}

/** Spawn the server and resolve once it prints `listening on:PORT`. */
function startServer(env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      env: { ...process.env, PORT, FW_WORKERS: "0", FW_LOG_LEVEL: "error", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("server did not start within timeout")); }, BOOT_TIMEOUT_MS);
    let out = "";
    const onData = (chunk) => {
      out += String(chunk);
      if (out.includes("listening on :")) {
        clearTimeout(timer);
        proc.stdout.off("data", onData);
        resolve({
          stop: () => new Promise((res) => { proc.once("exit", () => res()); proc.kill("SIGTERM"); }),
          // Captured stdout+stderr so far. Boot-time logs (e.g. the one-time
          // service-account token) are emitted before "listening", so they're here.
          output: () => out,
        });
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", (c) => { out += String(c); });
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited early (code ${code})\n${out}`)); });
  });
}

async function main() {
  check("server binary is built", existsSync(SERVER), SERVER);
  check("web app is built", existsSync(WEB_INDEX), WEB_INDEX);
  if (failures > 0) { process.exit(1); }

  if (PORT === "") PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;

  const data = mkdtempSync(join(tmpdir(), "fw-smoke-"));
  try {
    // Boot A — explicit open mode (FW_AUTH=disabled): SPA serving + open /api/me.
    const dataA = join(data, "a"); mkdirSync(dataA);
    const a = await startServer({ FW_DATA_DIR: dataA, FW_AUTH: "disabled" });
    try {
      const health = await get("/api/health");
      check("GET /api/health → 200 ok", health.status === 200, `status ${health.status}`);

      const me = await get("/api/me");
      const meOpen = me.status === 200 && JSON.parse(me.body).open === true;
      check("GET /api/me (open) → open:true", meOpen, `status ${me.status}`);

      for (const route of ["/", "/home", "/w/acme", "/w/acme/runs", "/w/acme/runs/abc", "/admin", "/admin/audit", "/profile", "/no-such-page"]) {
        const r = await get(route);
        const servesShell = r.status === 200 && r.ct.includes("text/html") && r.body.includes('id="root"');
        check(`GET ${route} → app shell`, servesShell, `status ${r.status}, ${r.ct}`);
      }

      const idx = await get("/");
      const faviconPath = idx.body.match(/<link\s+rel=["']icon["'][^>]*href=["']([^"']+)["']/i)?.[1];
      const favicon = faviconPath?.startsWith("/") ? await get(faviconPath) : null;
      check(
        "favicon is declared and served",
        favicon !== null && favicon.status === 200 && favicon.ct.startsWith("image/"),
        faviconPath === undefined ? "no favicon link" : `${faviconPath} → status ${favicon?.status ?? "invalid URL"}, ${favicon?.ct ?? "no content type"}`,
      );
    } finally {
      await a.stop();
    }

    // Boot B — required mode: authenticated vs unauthorized /api/me. A bearer
    // token comes from a service account declared via the config file (the
    // shared-token shortcut is gone); the server logs its one-time API token at
    // boot, which we parse out and present as a Bearer credential.
    const dataB = join(data, "b"); mkdirSync(dataB);
    writeFileSync(
      join(dataB, "flowwright.server.yaml"),
      "resources:\n  users:\n    - name: smoke-svc\n      kind: service\n      role: admin\n",
    );
    // FW_LOG_LEVEL=warn so the `config.user.created` (warn) line carrying the
    // one-time token is emitted (the default smoke level, error, would drop it).
    const b = await startServer({ FW_DATA_DIR: dataB, FW_AUTH: "required", FW_LOG_LEVEL: "warn" });
    try {
      const anon = await get("/api/me");
      check("GET /api/me (no token) → 401", anon.status === 401, `status ${anon.status}`);

      // Parse after the request above so the server's stderr pipe has flushed the boot logs.
      const token = /"token":"(fw_[0-9a-f]+)"/.exec(b.output())?.[1];
      check("service account token logged at boot", token !== undefined);

      const authed = await get("/api/me", token ? { authorization: `Bearer ${token}` } : {});
      const ok = authed.status === 200 && JSON.parse(authed.body).authenticated === true;
      check("GET /api/me (Bearer) → authenticated", ok, `status ${authed.status}`);
    } finally {
      await b.stop();
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }

  process.stdout.write(failures === 0 ? "\nsmoke: OK\n" : `\nsmoke: ${failures} check(s) FAILED\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { process.stderr.write(`smoke: ${err?.stack ?? err}\n`); process.exit(1); });
