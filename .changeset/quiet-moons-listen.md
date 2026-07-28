---
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
---

Close an authorization divergence in the workspace read paths, and remove the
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
