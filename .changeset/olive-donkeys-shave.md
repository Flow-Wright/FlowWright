---
"@flowwright/plugin-node": minor
"@flowwright/plugin-python": minor
"@flowwright/plugin-docker": minor
"@flowwright/plugin-git": patch
"@flowwright/plugin-std": patch
"@flowwright/plugin-artifacts": patch
---

Stop the plugin option surfaces from lying, and fix two real bugs.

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
