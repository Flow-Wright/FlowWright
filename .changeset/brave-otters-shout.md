---
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
"@flowwright/web": patch
---

Five defects on the projects and runs surface, four of which showed the user nothing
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
  else did. A manual trigger checked only whether the *workspace* was archived, so
  an archived project still ran on demand, and retry and validate ran too. One
  check now covers every path that starts a run.
- **Run actions are capability-gated.** Cancel, retry and replay rendered enabled
  for anyone who could see the run, including a workspace viewer, who then got a
  server-side rejection on click. They follow the same capabilities the sidebar
  already uses.
- **`skipped` is gone from the run-status filter.** It is a *stage* status; a run
  only ever finishes `success`, `failed` or `cancelled`, so selecting it was
  guaranteed to return nothing.
