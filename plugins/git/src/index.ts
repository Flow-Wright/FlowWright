/**
 * @flowwright/plugin-git — git helpers as recorded, explainable steps.
 *
 * Thin wrappers over the `@flowwright/core` `sh` primitive (array form — no
 * shell), so every git command shows up in `flow explain` / graph / export.
 * Step helpers (`checkout`, `gitTag`, …) run inside a stage body; the
 * `checkoutStage()` builder produces a ready-made stage, optionally binding an
 * SSH deploy key credential.
 */
import { sh, stage } from "@flowwright/core";
import type { StageDefinition } from "@flowwright/core";

/** Options for {@link checkout}. */
export interface CheckoutOptions {
  /** Branch, tag, or commit to check out after cloning. */
  ref?: string;
  /** Target directory for the clone. Default `.` (the workspace). */
  dir?: string;
  /** Shallow-clone depth. Omit for a full clone. */
  depth?: number;
  /** Also clone submodules (`--recurse-submodules`). */
  submodules?: boolean;
  /** Fetch all tags after cloning (shallow clones omit most tags). */
  fetchTags?: boolean;
}

/**
 * Clone a repository and optionally check out a ref.
 *
 * A shallow (`depth`) clone combined with an arbitrary-commit `ref` may fail — a
 * shallow clone lacks the history to reach a bare SHA. Drop `depth`, or fetch the
 * SHA explicitly, if you need that combination.
 */
export async function checkout(url: string, opts: CheckoutOptions = {}): Promise<void> {
  return runCheckout(url, opts);
}

async function runCheckout(url: string, opts: CheckoutOptions, env?: Record<string, string>): Promise<void> {
  const shOpts = env !== undefined ? { env } : {};
  const dir = opts.dir ?? ".";
  const clone = ["git", "clone"];
  if (opts.depth !== undefined) clone.push("--depth", String(opts.depth));
  if (opts.submodules === true) clone.push("--recurse-submodules");
  clone.push("--", url, dir);
  await sh(clone, shOpts);
  if (opts.fetchTags === true) await sh(["git", "-C", dir, "fetch", "--tags"], shOpts);
  // shOpts carries GIT_SSH_COMMAND when a credential is bound — a ref that needs a
  // fetch, or a submodule update, has to go over the same authenticated transport.
  if (opts.ref !== undefined) await sh(["git", "-C", dir, "checkout", opts.ref], shOpts);
}

/** Check out a ref in the current git working tree. */
export function gitCheckout(ref: string): Promise<void> {
  return sh(["git", "checkout", ref]).then(() => undefined);
}

/** Clone a repository into `dir` (default: git's own default directory). */
export function gitClone(url: string, dir?: string): Promise<void> {
  const argv = ["git", "clone", "--", url];
  if (dir !== undefined) argv.push(dir);
  return sh(argv).then(() => undefined);
}

/** Options for {@link gitTag}. */
export interface GitTagOptions {
  /** Create an annotated tag with this message (lightweight tag otherwise). */
  message?: string;
  /** Push the tag to `origin` after creating it. */
  push?: boolean;
}

/** Create a tag, optionally annotated, optionally pushed to `origin`. */
export async function gitTag(name: string, opts: GitTagOptions = {}): Promise<void> {
  const argv = ["git", "tag"];
  if (opts.message !== undefined) argv.push("-a", "-m", opts.message);
  argv.push("--", name);
  await sh(argv);
  if (opts.push === true) await sh(["git", "push", "origin", `refs/tags/${name}`]);
}

/** Options for {@link gitPush}. */
export interface GitPushOptions {
  /** Remote to push to. Default `origin`. */
  remote?: string;
  /** Ref to push (branch or refspec). Omit to push the current branch. */
  ref?: string;
  /** Also push tags (`--tags`). */
  tags?: boolean;
}

/** Push the current branch (or a given ref) to a remote. */
export function gitPush(opts: GitPushOptions = {}): Promise<void> {
  const argv = ["git", "push"];
  if (opts.tags === true) argv.push("--tags");
  argv.push(opts.remote ?? "origin");
  if (opts.ref !== undefined) argv.push(opts.ref);
  return sh(argv).then(() => undefined);
}

/** Options for {@link checkoutStage}. */
export interface CheckoutStageOptions extends CheckoutOptions {
  /** Stage id. Default `"checkout"`. */
  id?: string;
  /** Stage ids this stage depends on. */
  needs?: string[];
  /**
   * SSH deploy-key credential id to bind. The key lands in a temp file whose
   * path is exposed as `GIT_SSH_KEY`; git is pointed at it via `GIT_SSH_COMMAND`.
   */
  credential?: string;
}

/** A ready-made "Checkout" stage, optionally authenticated with an SSH key credential. */
export function checkoutStage(url: string, opts: CheckoutStageOptions = {}): StageDefinition {
  const { id, needs, credential, ...checkoutOpts } = opts;
  // git spawns GIT_SSH_COMMAND through a shell, so $GIT_SSH_KEY expands there —
  // the recorded step itself stays exec-form (no shell).
  const env = credential !== undefined ? { GIT_SSH_COMMAND: 'ssh -i "$GIT_SSH_KEY" -o IdentitiesOnly=yes' } : undefined;
  return stage("Checkout", {
    id: id ?? "checkout",
    ...(needs !== undefined ? { needs } : {}),
    ...(credential !== undefined ? { credentials: [{ id: credential, as: "sshPrivateKey" as const, env: "GIT_SSH_KEY" }] } : {}),
    run: () => runCheckout(url, checkoutOpts, env),
  });
}
