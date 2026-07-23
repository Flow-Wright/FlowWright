import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/** Build the CLI and its dependencies so the e2e tests can drive the real binary. */
export default function setup(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  execSync('pnpm --filter "@flowwright/cli..." build', { cwd: root, stdio: "ignore" });
}
