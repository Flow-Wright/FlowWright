---
"@flowwright/api-contract": patch
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
"@flowwright/web": patch
---

Admin-surface fixes: an operation that reported work it didn't do, a URL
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
