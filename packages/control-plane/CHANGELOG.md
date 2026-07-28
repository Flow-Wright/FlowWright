# @flowwright/control-plane

## 0.1.1

### Patch Changes

- 5414086: Close the gaps between the event/plan contracts and what actually consumes them.

  - **`step.output` events now carry `at`.** It was the only one of the twelve
    `ExecEvent` variants without a timestamp, which forced the durable event log to
    stamp its own clock. Additive to the `--reporter json` NDJSON stream.
  - **The `pretty` and `ci` reporters now show stash and unstash.** Both renderers
    handled ten of the twelve event variants and silently dropped `stash.saved` and
    `stash.restored`, so a stage that stashed produced no output at all — while the
    `github` and `gitlab` reporters showed it. Both switches, and the run-history
    subscriber, now fail to compile if a new event variant goes unhandled.
  - **`flow explain` validates the plan and exits 1 if it is invalid.** It used to
    render whatever loaded: on a cyclic plan it printed a confident execution order
    the runtime would never produce, and `--json` piped unchecked IR downstream.
    `run`, `validate` and `doctor` already validated.
  - **`flow explain` shows cache operations and `continueOnError`.** It listed
    stashes but not the caching beside them, and never revealed that a stage's
    failure would not fail the run.
  - **`NO_COLOR=""` no longer disables color.** Per the spec, an empty value counts
    as unset.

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

- bae995c: Fix `GET /api/admin/backup` against a PostgreSQL store.

  The snapshot call wasn't awaited. On PostgreSQL — which has no in-process snapshot —
  it rejected after the `200` and the attachment header had already been sent, so the
  caller downloaded a zero-byte file that looked like a real backup, and the unobserved
  rejection took the server process down.

  It now answers `501` with a message naming `pg_dump`/`pg_basebackup` before writing
  any header, and the endpoint's last-resort handler no longer ends a response with no
  status at all.

  Reload also stops under-reporting: `notifications.email`, `infra.outboundProxy`,
  `database` and `artifacts` are reconciled at boot only, and reload now says so in
  `restartRequired` rather than reporting that everything applied.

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

- d3cf79e: Close an authorization divergence in the workspace read paths, and remove the
  embedded prototype UI.

  - **Workspace scope is now enforced on every workspace read.** `getWorkspace`,
    `listWorkspaceMembers`, `listWorkspaceAudit`, `getWorkspaceUsage` and
    `workspaceMetricsSummary` resolved membership through a local helper that never
    checked `workspaceScope`, while `getWorkspaceAccess` — the function that does —
    guarded every other workspace-scoped route. A service account scoped to one
    workspace but granted membership in another could therefore read that other
    workspace's identity, member list, audit trail, usage and run metrics. All five
    now go through `getWorkspaceAccess`, the second copy of the check is gone, and
    such a workspace no longer appears in the account's workspace list either.
  - **A scoped service account can no longer be added as a member of another
    workspace.** `addWorkspaceMember` checked the caller's scope but not the target's,
    which is what made the above reachable. Scope is now a hard boundary in both
    directions.
  - **A hidden credential answers alike from the list and from detail.** The list
    omits credentials the caller cannot act on, but `GET /api/credentials/:id`
    returned 403 for those same rows, confirming the id exists. It now returns 404,
    matching the list.
  - **Provider webhook ingestion answers when it fails.** Both the GitHub and GitLab
    webhook handlers hijack the reply and started ingestion without a rejection
    handler, so a store failure left the provider's connection open until it timed
    out instead of returning a 5xx it would retry. Whole-run log download had the
    same shape after its headers were already sent, leaving a truncated response.
  - **The embedded prototype UI is deleted.** `UI_HTML` was served at `/` only when
    `apps/web/dist` was absent, and only for `/` and `/index.html`, so every deep
    link 404'd anyway. The published image always ships the built app; a source
    checkout without a build now returns 404 rather than a stand-in that hadn't
    matched the product in a long time.
  - **An unauthenticated request that slipped past the guard would have been a 500.**
    Twelve controllers threw a bare `Error` on a null principal; they now throw
    `UnauthorizedException`. All twelve are unreachable behind `PermissionGuard` —
    this is about what happens the day one isn't.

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

- Updated dependencies [5414086]
- Updated dependencies [2a1217e]
- Updated dependencies [ee5a2b9]
- Updated dependencies [bae995c]
- Updated dependencies [5edd243]
  - @flowwright/core@0.2.0
  - @flowwright/runtime@0.2.0
  - @flowwright/api-contract@0.2.0
  - @flowwright/outbound-network@0.1.1
