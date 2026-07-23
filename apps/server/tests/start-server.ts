/**
 * Boot the Nest control-plane host on an ephemeral port for HTTP integration
 * tests, returning its base URL + a close fn. `createNestHost` is the same
 * wiring production uses.
 */
import { createNestHost, type NestHostConfig } from "../src/host.js";

export interface TestServer {
  base: string;
  close(): Promise<void>;
}

export async function startTestServer(cfg: NestHostConfig): Promise<TestServer> {
  // Defaults for integration tests, both overridable via cfg:
  //   - workers: 0  — no in-process pool (spinning one per test oversubscribes the
  //     fork pool); tests that need queued runs to execute pass `workers`.
  //   - authMode: "disabled" — most tests exercise features on an open server.
  //     The production default is secure (`required`); auth/config tests opt into
  //     it explicitly with `authMode: "required"`.
  const host = await createNestHost({ workers: 0, authMode: "disabled", ...cfg });
  await host.app.listen(0, "127.0.0.1");
  const base = (await host.app.getUrl()).replace("[::1]", "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
  return { base, close: () => host.shutdown() };
}
