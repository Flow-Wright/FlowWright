# @flowwright/web

## 0.1.1

### Patch Changes

- 8f2af60: Five defects on the projects and runs surface, four of which showed the user nothing
  where something should have been.

  - **A run that fails before its first stage now shows why.** The live console
    subscribes to named event frames, and the list of types it listened for omitted
    `run.error` — so the handler that renders it was unreachable. A clone, setup or
    policy failure, exactly the case with no failed stage to point at, streamed
    silence and then dropped to the static view.
  - **Log download and per-stage paging honour the configured log store.** Both
    routes constructed a filesystem-backed store directly instead of using the one
    the server was configured with, so on a deployment using a remote store they
    returned empty while the inline log tail on the same page rendered fine. Test
    results had the same flaw against the artifact store, and reported every run as
    having no tests.
  - **Archiving a project now stops it.** The scheduler honoured `archived`; nothing
    else did. A manual trigger checked only whether the _workspace_ was archived, so
    an archived project still ran on demand, and retry and validate ran too. One
    check now covers every path that starts a run.
  - **Run actions are capability-gated.** Cancel, retry and replay rendered enabled
    for anyone who could see the run, including a workspace viewer, who then got a
    server-side rejection on click. They follow the same capabilities the sidebar
    already uses.
  - **`skipped` is gone from the run-status filter.** It is a _stage_ status; a run
    only ever finishes `success`, `failed` or `cancelled`, so selecting it was
    guaranteed to return nothing.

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

- cc1018a: Two places where the UI described something the server doesn't do.

  - **The MFA control can now express `required_privileged`.** `MfaPolicy` has three
    values and the server implements all three, but the settings control was binary:
    it rendered `required_privileged` as "on" and wrote back only `required_all` or
    `optional`. An instance scoped to privileged accounts by config file or API was
    therefore **silently widened to every human** the next time an admin toggled MFA
    off and on. All three are now selectable, and the "this will lock people out"
    confirmation fires on any move to a stricter policy rather than only on the jump
    to `required_all`.
  - **The empty-workspace screen no longer promises an invitation.** There is no
    invite anywhere in the product — no token, no pending membership, no email; a
    membership row requires an existing user id. The copy now says an administrator
    has to add your account to a workspace, which is what actually has to happen.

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

- e00c98c: Audit and notification fixes: rows that never reached the page meant to show
  them, and a retention sweep that mostly never ran.

  - **Credential and quota audit rows now carry their workspace.**
    `credential.use`, `credential.resolve_failed` and `workspace.quota.exceeded`
    were written with `workspace_id` NULL — the id was in the details JSON but not
    in the column the workspace activity page filters on — so the events an
    auditor most wants were only ever visible in the instance-wide log.
  - **Sign-in events are attributed to the account.** `auth.login`, the MFA
    challenge/success/failure rows, `user.self_register` and `auth.setup` run
    before a principal exists, so every one recorded `anonymous` as the actor and
    an actor filter matched every login on the instance.
  - **The workspace audit route accepts `limit` and `before`.** It dropped every
    query parameter, so the trail was capped at the newest 200 rows with no cursor
    while the instance-wide route already paged. Both web screens now page.
  - **The retention sweep always runs.** Run deletion stays opt-in — a policy with
    no limits prunes no runs — but the 90-day notification prune rides the same
    sweep, so gating the timer on a run retention policy left every inbox row with
    an `expires_at` that nothing enforced.
  - **A workspace channel can no longer subscribe to events it cannot receive.**
    The API accepted any catalog event, but dispatch skips events with no
    workspace, and security and operational events never have one — selecting them
    was silently a no-op. The web UI already offered only the deliverable four.
  - **`worker.heartbeat_lost` has an email template**, instead of falling through
    to the generic "FlowWright notification" subject while its in-app copy
    rendered fine.
  - **Webhook deliveries no longer draw on the email rate-limit budget** — they
    shared the instance bucket key, so a chatty channel could throttle outgoing
    mail.
  - **The audit category filter matches the actions that exist.** Seven of its
    namespaces were used by no action at all, while source-control and
    notification events fell through to "system". The destructive-red styling was
    a substring test, so `project.unarchive` matched `archive` and an un-archive
    rendered as a deletion.
  - **A workspace's "Full audit" link points at that workspace's activity** rather
    than the instance audit log, which its members lack permission to read.

- Updated dependencies [2a1217e]
- Updated dependencies [bae995c]
- Updated dependencies [5edd243]
  - @flowwright/api-contract@0.2.0
