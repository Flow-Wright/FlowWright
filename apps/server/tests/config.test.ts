import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { parseServerConfig } from "../src/config.js";

describe("parseServerConfig", () => {
  it("applies defaults from an empty environment", () => {
    const cfg = parseServerConfig({}, "/srv");
    expect(cfg).toEqual({
      port: 4317,
      dataDir: resolve("/srv", ".flowwright"),
      workers: 2,
      logLevel: "info",
      authMode: "required",
      mfaPolicy: "optional",
      registrationMode: "closed",
    });
  });

  it("reads PORT, data dir, workers, webhook secret and log level", () => {
    const cfg = parseServerConfig(
      { PORT: "8080", FW_DATA_DIR: "/data", FW_WORKERS: "0", FW_WEBHOOK_SECRET: "wh", FW_LOG_LEVEL: "debug", FW_AUTH: "required" },
      "/srv",
    );
    expect(cfg).toMatchObject({ port: 8080, dataDir: "/data", workers: 0, webhookSecret: "wh", logLevel: "debug", authMode: "required" });
    expect(parseServerConfig({ FW_MFA_POLICY: "required_privileged" }, "/srv").mfaPolicy).toBe("required_privileged");
    expect(parseServerConfig({ FW_MFA_POLICY: "bogus" }, "/srv").mfaPolicy).toBe("optional");
    expect(parseServerConfig({ FW_REGISTRATION_MODE: "open" }, "/srv").registrationMode).toBe("open");
    expect(parseServerConfig({ FW_REGISTRATION_MODE: "bogus" }, "/srv").registrationMode).toBe("closed");
  });

  it("falls back on invalid numeric and level values", () => {
    const cfg = parseServerConfig({ PORT: "not-a-port", FW_WORKERS: "-3", FW_LOG_LEVEL: "loud" }, "/srv");
    expect(cfg.port).toBe(4317);
    expect(cfg.workers).toBe(2);
    expect(cfg.logLevel).toBe("info");
  });

  it("prefers PORT over FW_SERVER_PORT", () => {
    expect(parseServerConfig({ PORT: "1", FW_SERVER_PORT: "2" }, "/srv").port).toBe(1);
    expect(parseServerConfig({ FW_SERVER_PORT: "2" }, "/srv").port).toBe(2);
  });

  it("is secure by default — only an explicit `disabled` opts out", () => {
    expect(parseServerConfig({ FW_AUTH: "disabled" }, "/srv").authMode).toBe("disabled");
    expect(parseServerConfig({ FW_AUTH: "required" }, "/srv").authMode).toBe("required");
    expect(parseServerConfig({ FW_AUTH: "bogus" }, "/srv").authMode).toBe("required");
    expect(parseServerConfig({}, "/srv").authMode).toBe("required");
  });
});
