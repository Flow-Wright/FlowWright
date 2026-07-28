# @flowwright/store-postgres

## 0.1.1

### Patch Changes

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

- Updated dependencies [5414086]
  - @flowwright/runtime@0.2.0
