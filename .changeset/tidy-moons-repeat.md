---
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
"@flowwright/web": patch
---

Audit and notification fixes: rows that never reached the page meant to show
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
