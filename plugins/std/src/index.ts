/**
 * @flowwright/plugin-std — the standard reusable-steps shared library.
 *
 * The everyday workspace steps (`cleanWs`, `deleteDir`, `checkout`, …) as an
 * importable, versioned library. These are thin wrappers over the
 * `@flowwright/core` primitives, so every call is recorded into the execution-plan
 * IR and shows up in `flow explain` / graph / export — no hidden behavior.
 *
 * Call them inside a stage body:
 *
 *   stage("Cleanup", async () => { await cleanWs(); });
 */
import { sh, file, type FileWriteOptions } from "@flowwright/core";

// Re-export the run-scoped file-passing primitives so the standard library is a
// single import. The recorded primitives live in core (they need the recorder);
// these are just ergonomics.
export { stash, unstash } from "@flowwright/core";
export type { StashOptions } from "@flowwright/core";

// Git helpers moved to @flowwright/plugin-git; re-exported here so existing
// imports keep working and the standard library stays a single import.
export { checkout, gitCheckout, gitClone } from "@flowwright/plugin-git";
export type { CheckoutOptions } from "@flowwright/plugin-git";

/**
 * Empty the working directory. Deletes every entry under `.`
 * — including dotfiles — but keeps the directory itself. No shell, no globbing.
 */
export function cleanWs(): Promise<void> {
  return sh(["find", ".", "-mindepth", "1", "-delete"]).then(() => undefined);
}

/** Recursively remove a path. `--` guards against paths that look like flags. */
export function deleteDir(path: string): Promise<void> {
  return sh(["rm", "-rf", "--", path]).then(() => undefined);
}

/** Write a literal file into the workspace. Bytes, no shell. */
export function writeFile(path: string, content: string, opts?: FileWriteOptions): Promise<void> {
  return file.write(path, content, opts);
}
