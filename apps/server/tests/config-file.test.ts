/**
 * Configuration-as-code end to end: a config file declaring operational knobs and
 * declarative resources is applied via the reload path (the same one SIGHUP and
 * `POST /api/admin/reload` use), reflected in `GET /api/config` provenance and the
 * projects/users APIs, and reverts UI edits on the next reload.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { ServerConfigDto } from "@flowwright/api-contract";
import { hashToken } from "@flowwright/control-plane";
import { createNestHost, type NestHost } from "../src/host.js";

let dir: string;
let store: RunStore;
let host: NestHost | undefined;
let base: string;

async function boot(configFilePath: string): Promise<void> {
  store.addUser({ id: "u1", name: "admin", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
  host = await createNestHost({
    store,
    logsRoot: join(dir, "runs"),
    workers: 0,
    authMode: "required",
    secretKey: randomBytes(32),
    env: { NPM: "tok-value" },
    configFilePath,
    operationalDefaults: { logLevel: "info", concurrency: 2 },
  });
  await host.app.listen(0, "127.0.0.1");
  base = (await host.app.getUrl()).replace("[::1]", "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
}

const get = async (path: string): Promise<Record<string, unknown>> =>
  (await fetch(`${base}${path}`, { headers: { authorization: "Bearer admintok" } })).json() as Promise<Record<string, unknown>>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-cfgfile-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  if (host) await host.shutdown();
  host = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("config file (config-as-code)", () => {
  it("applies operational + resources on reload, with file provenance", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(
      path,
      [
        "operational:",
        "  logLevel: debug",
        "  concurrency: 4",
        "resources:",
        "  projects:",
        "    - name: web",
        "      repo: github.com/acme/web",
        "  users:",
        "    - name: ezequiel",
        "      role: admin",
        "",
      ].join("\n"),
    );
    await boot(path);

    const result = (await host!.reload());
    expect(result.ok).toBe(true);
    expect(result.reconcile?.projectsCreated).toBe(1);

    const cfg = (await get("/api/config")) as unknown as ServerConfigDto;
    expect(cfg.runtime.logLevel).toBe("debug");
    expect(cfg.sources?.logLevel).toBe("file");
    expect(cfg.sources?.concurrency).toBe("file");

    const projects = (await get("/api/projects")) as unknown as Array<{ name: string }>;
    expect(projects.map((p) => p.name)).toContain("web");
    expect((await store.getUserByName("ezequiel"))?.role).toBe("admin");
  });

  it("reverts a UI edit to the file value on reload", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(path, "operational:\n  logLevel: warn\n");
    await boot(path);
    (await host!.reload());

    // Admin edits the log level via the API → source ui.
    await fetch(`${base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", authorization: "Bearer admintok" }, body: JSON.stringify({ logLevel: "error" }) });
    let cfg = (await get("/api/config")) as unknown as ServerConfigDto;
    expect(cfg.runtime.logLevel).toBe("error");
    expect(cfg.sources?.logLevel).toBe("ui");

    // Reload re-stamps the file value (config-as-code wins).
    (await host!.reload());
    cfg = (await get("/api/config")) as unknown as ServerConfigDto;
    expect(cfg.runtime.logLevel).toBe("warn");
    expect(cfg.sources?.logLevel).toBe("file");
  });

  it("POST /api/admin/reload keeps the server up on a malformed file", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(path, "operational:\n  logLevel: info\n");
    await boot(path);

    await writeFile(path, "operational: : broken : :\n  - x");
    const res = await fetch(`${base}/api/admin/reload`, { method: "POST", headers: { authorization: "Bearer admintok" } });
    expect(res.status).toBe(400);
    // Server still answers afterwards.
    expect((await get("/api/config")).runtime).toBeDefined();
  });

  it("rejects a reload whose file has a typo'd key, naming the key", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(path, "operational:\n  logLevel: info\n");
    await boot(path);

    await writeFile(path, "operational:\n  logLevel: info\n  retention:\n    maxAgeDay: 30\n");
    const res = await fetch(`${base}/api/admin/reload`, { method: "POST", headers: { authorization: "Bearer admintok" } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("operational.retention.maxAgeDay");
    // The typo did not take the running server down, and nothing was applied.
    expect((await get("/api/config")).runtime).toBeDefined();
  });

  it("reports boot-only sections as restart-required rather than claiming it applied them", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(
      path,
      [
        "operational:",
        "  logLevel: debug",
        "notifications:",
        "  email:",
        "    host: smtp.example.com",
        "    from: ci@example.com",
        "    externalBaseUrl: https://ci.example.com",
        "",
      ].join("\n"),
    );
    await boot(path);

    const result = await host!.reload();
    expect(result.ok).toBe(true);
    // Reload does not rebuild the SMTP transport; saying so is the whole point.
    expect(result.restartRequired).toContain("notifications.email");
  });
});
