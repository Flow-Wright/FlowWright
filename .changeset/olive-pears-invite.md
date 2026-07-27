---
"@flowwright/api-contract": minor
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
"@flowwright/worker-host": patch
---

Config files reject what they cannot use, instead of silently ignoring it.

- **An unknown key is now an error, at any depth.** The schemas stripped unrecognised
  keys, so `secuirty:` or `operational.retention.maxAgeDay` booted clean and did
  nothing. Every typo is reported at once, with its dotted path.
- **The worker's `policy:` is validated.** It was cast, not parsed — so
  `forbidCommand:` (singular) was accepted and enforced nothing. A policy is a
  security control; a misspelled rule that reports no error is worse than no policy,
  because you believe you are covered. Rules are now checked against the thirteen the
  engine enforces, and the worker refuses to start on a bad one.
- **`security.credentialProviders` is gone from the server file.** It was never read.
  Credentials are resolved by the worker, just-in-time before the declaring stage —
  declare providers in `flowwright.worker.yaml`.

Two things a config may contain today that will now fail to boot, both of which were
already doing nothing: `security.sourceControl` (provider apps are admin-managed and
DB-backed) and `resources.projects[].secrets` (project credentials are created
through the API, never declared in the file).
