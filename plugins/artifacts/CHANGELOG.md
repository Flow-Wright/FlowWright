# @flowwright/plugin-artifacts

## 0.2.0

### Minor Changes

- ee5a2b9: Stop the authoring API from lying at plan time.

  - **A stage body that throws now fails the build.** Previously the exception was swallowed: the stage was marked `dynamic: true`, kept whatever steps it had recorded before the throw, and the run reported **success**. A typo in `pipeline.ts` produced a green build that ran half a stage. The error now names the stage — `stage "Build" (build) threw while recording the plan:` — followed by the original stack. `IRStage.dynamic` is retained for plan-contract compatibility but is always `false`, and `flow explain` no longer prints its `(dynamic)` marker.
  - **`flow validate` rejects malformed durations.** `timeout: "10 minutes"` used to throw mid-stage at run time; it is now a `bad_duration` validation error. A unitless duration is also rejected at author time — `timeout: "10"` parses as 10 _milliseconds_, which nobody means — while `parseDuration` stays lenient so already-stored plans keep running. `parseDuration` moved to `@flowwright/core` (still re-exported from `@flowwright/runtime`) so the validator and the runtime share one grammar.
  - **`cache.restore()` returns `Promise<void>`.** It previously returned `{ hit: boolean }` that was a hard-coded `false` — the call runs during recording, before any cache is consulted, so there was never a hit to report. `if (!hit) await sh\`install\``read as "install on a miss" and behaved as "always install". The real signal is the`cache.restored`event.`CacheRestoreResult` is removed.
  - **`artifact.upload(path)` no longer takes options.** `name` and `ifNotFound` were accepted and discarded. `ArtifactUploadOptions` is removed, and `@flowwright/plugin-artifacts`' `archiveArtifacts`/`ArchiveStageOptions` drop the same two keys.

### Patch Changes

- 8410609: Stop the plugin option surfaces from lying, and fix two real bugs.

  **Bugs**

  - **`checkoutStage` lost its SSH credential on the ref checkout.** `plugin-git` passed the derived `GIT_SSH_COMMAND` to `git clone` and `git fetch --tags` but not to `git -C <dir> checkout <ref>`. A ref that needs a fetch, or a private submodule, was attempted unauthenticated.
  - **`dockerStages`' login stage ignored `needs`.** With `login` plus `needs: ["install"]`, `docker-login` sat at the root of the graph and could run before the stage that sets up its credentials. `needs` now applies to whichever stage heads the chain, and the build depends on it transitively.

  **Options that were accepted and discarded now throw at plan time**, rather than silently doing nothing. Only an explicitly passed value is a contradiction — a default the configuration cannot use is still narrowed silently, so `pythonStages({ packageManager: "pip" })` and `nodeStages({ install: false })` are unaffected.

  - `dockerBuild()` accepted `push` and `login` and hard-overrode both. They are now off the parameter type and rejected at runtime — under `buildx`, `push` changes the build argv, so dropping it produced an image that could not be published. Use `dockerStages()` for those.
  - `artifactPath` with the build stage disabled (`plugin-node`, `plugin-python`).
  - `cache: true` with `install: false` (`plugin-node`, `plugin-python`), and `cache: true` with `packageManager: "pip"`, which has no in-project venv to cache.
  - `name` passed to `nodeStages()`/`pythonStages()`, which never read it — only the `*ServicePipeline` wrappers do.

  **Packaging**

  - `@flowwright/plugin-std` re-exports `checkout`/`gitCheckout`/`gitClone` from `@flowwright/plugin-git`, but declared it only as a peer and dev dependency — so `npm install @flowwright/plugin-std` on its own produced an unresolvable import. It is now a real dependency.

  **Types**

  - `ArchiveStageOptions` is a type alias instead of a members-less interface. Same name, same shape.
