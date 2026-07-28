# @flowwright/api-contract

## 0.2.0

### Minor Changes

- bae995c: Config files reject what they cannot use, instead of silently ignoring it.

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

### Patch Changes

- 2a1217e: Credential and source-control fixes, mostly things that reported success while
  doing nothing.

  - **Rotating a provider-backed credential is refused instead of silently doing
    nothing.** `rotateCredential` never checked `provider`, so rotating an `env`,
    `file` or `vault` credential returned 200, wrote an encrypted value onto a row
    that stores none by design, and left the resolver still calling the external
    provider. It now fails with `credentials.providerBacked`.
  - **A create body carrying both `provider` and `value` is rejected.** The
    provider-backed arm of the credential union is tried first and wasn't strict, so
    Zod stripped `value` and the submitted secret vanished behind a 200.
  - **Toggling any installation scan option no longer wipes `branchFilter`.** The
    three checkboxes send only the flag they changed, and the absent field was
    coerced to null on every save — clearing a filter that can be set at install time
    and has no UI to restore it. An absent value now means "leave it alone"; an
    explicit null still clears it.
  - **The legacy webhook route answers when ingestion fails.** It hijacks the reply
    and started an async ingest with no rejection handler — the same defect already
    fixed in the two provider webhook controllers, whose comments now warn about
    exactly this. A store failure left the provider's connection open until timeout.
  - **A credential's "used by" list and its last-used timestamp are written
    reliably.** Both were fire-and-forget, so they drifted from each other and a
    rejection escaped as an unhandled promise.
  - **Project credentials show the project's name.** The workspace and project
    credential lists printed the credential's _provider_ where the scope name
    belongs — "Project · builtin". The project screen also now hides create, rotate
    and delete from callers without `credential:write`, which those routes require;
    they previously rendered enabled and failed on click.

- 5edd243: Admin-surface fixes: an operation that reported work it didn't do, a URL
  operators must register but were never shown, and a banner that came back.

  - **Manual garbage collection deletes through the configured artifact and log
    stores.** The admin button called `runGc` without them, so it fell back to
    filesystem-backed defaults while the scheduled sweep passed the real ones. On
    an object-store deployment it pruned the database rows and any local files,
    left the remote bytes orphaned, and reported them as freed.
  - **The account-link callback URL is shown on the provider screen.** Provider
    configs derive three URLs and the registration screen rendered two. The
    service's own comment says operators must register both callbacks on the app,
    but the account-link one reached no DTO at all — so following the screen left
    account linking broken with nothing on it to explain why.
  - **Saving an announcement unchanged no longer re-shows it to everyone.**
    Dismissal is keyed by `updatedAt`, and every PATCH bumped it with no change
    detection, so opening a banner in the editor and saving it untouched
    re-surfaced it instance-wide to every user who had dismissed it. The timestamp
    now moves only when a field actually differs.
  - **`gcAvailable` reflects whether a sweep would prune anything**, instead of
    being hardcoded `true` — which made both the Storage tab's status field and
    the Run-GC button's disabled state meaningless.
  - **Backup is audited with its outcome.** The row was written before the
    snapshot was attempted, so a store with no in-process snapshot (Postgres)
    answered 501 while the audit log showed a successful backup.
  - **`incompatible` workers can be removed.** They were counted in the stale tile
    but the Remove action rendered only for `stale`, so a protocol-incompatible
    worker was stuck in the fleet list permanently.
  - The workers page's breadcrumbs were hardcoded English in an otherwise
    translated screen; announcement bodies are HTML from the rich-text editor, not
    Markdown as two comments claimed.
