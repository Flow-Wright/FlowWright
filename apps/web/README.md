<p align="center">
  <img src="../../docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

# FlowWright Web

`@flowwright/web` is the browser interface for the FlowWright team server. It turns
projects, runs, workers, audit events, and runtime configuration into one responsive
control-plane experience—with live execution output when a pipeline is running and the
full record when it is done.

The app is a React + Vite single-page application. It is served by
[`flowwright-server`](../server) in production and communicates exclusively through the
versioned [`@flowwright/api-contract`](../../packages/api-contract).

[FlowWright](../../README.md) · [Server guide](../server/README.md)

## What you can do

- **Understand the system at a glance** — see queue pressure, active runs, worker
  capacity, recent outcomes, and project health from the dashboard.
- **Follow runs live** — stream typed run events and stage output as execution happens,
  then inspect logs, tests, artifacts, cache activity, and timing.
- **Compare executions** — compare a run with its previous successful baseline and see
  status or duration regressions stage by stage.
- **Operate projects** — create and edit git-backed projects, trigger runs, manage
  schedules, archive projects, and bind secrets without exposing their values.
- **Manage workers** — inspect capacity and labels, follow assigned runs, drain workers,
  and remove stale instances.
- **Audit changes** — search the immutable record of configuration, authentication, and
  execution actions.
- **Administer the server** — update supported runtime settings, reload config-as-code,
  run retention garbage collection, and manage users, roles, service accounts, and
  tokens.
- **Work safely** — session authentication, permission-aware navigation, destructive
  action confirmation, forced password-change handling, and a persistent warning when
  authentication is disabled.

## Run it locally

Requirements: **Node.js 24+** and **pnpm 9**. The repository includes `.nvmrc`
and `.node-version` with Node `24`; use Corepack so `packageManager` resolves the
pinned pnpm release.

From the repository root:

```console
$ nvm use
$ corepack enable
$ pnpm install
$ pnpm dev
```

This starts the server at `http://localhost:4317` and the Vite app at
`http://localhost:5173`. Vite proxies `/api` to the server, so the browser uses the same
relative API paths in development and production.

To run each side independently:

```console
# terminal 1
$ pnpm dev:server

# terminal 2
$ pnpm dev:web
```

Authentication is required by default. For an intentionally open local server, start
development with `FW_AUTH=disabled pnpm dev`; the UI will display an explicit insecure
server warning.

## Product areas

Routing has three shells: a handful of public/global surfaces, the **workspace shell**
under `/w/:workspaceSlug`, and the **instance-administration shell** under `/admin`.
Legacy flat URLs (`/projects`, `/projects/:id`, `/runs`, `/runs/:id`,
`/runs/:id/compare`, `/dashboard`, `/workspaces`, `/workspaces/:id`, `/workers`,
`/workers/:id`, `/credentials`, `/audit`, `/settings`, `/settings/:section`) redirect to
their canonical scoped locations.

### Public and global surfaces

| Route | Experience |
|---|---|
| `/setup` | First-run bootstrap: welcome animation, admin account creation |
| `/login` | Sign in |
| `/register` | Self-service registration |
| `/` | Entry: resolves and enters the active workspace |
| `/home` | Choose a workspace when more than one is available |
| `/getting-started` | Optional first-run wizard guiding a new admin to their first project |
| `/profile` | Account, password, MFA, connected accounts, and personal API token |
| `/notifications` | Full notification inbox: filterable, cursor-paged list |
| `/runs/:runId` · `/runs/:runId/compare` | Legacy run deep links: resolve the owning workspace and redirect to the canonical scoped URL |

### Workspace shell (`/w/:workspaceSlug`)

| Route | Experience |
|---|---|
| *(index)* | Workspace overview: headline metrics, recent runs, and the project list |
| `projects` | Project directory and creation |
| `projects/new` | Create a project |
| `projects/:projectId` | Project shell — tab navigation for the six routes below |
| `↳ (index)` | Project overview |
| `↳ runs` | Project-scoped run history |
| `↳ branches` | One row per git branch/PR the project's runs have targeted, with latest run status |
| `↳ credentials` | Project-scoped credentials |
| `↳ triggers` | How the project is triggered — schedules today, webhook/provider triggers later |
| `↳ history` | Config revision history, with diffs between revisions and restore |
| `runs` | Workspace-wide run history across all projects |
| `projects/:projectId/runs/:runNumber` | Run console for a project run, addressed by its per-project run number |
| `runs/:runId` | Live or completed run console: stages, logs, tests, and artifacts |
| `runs/:runId/compare` | Stage-by-stage comparison against a baseline run |
| `credentials` | Workspace-scoped credentials |
| `profile` | Account, password, MFA, connected accounts, and personal API token |
| `notifications` | Workspace-scoped notification inbox |
| `members` | Workspace membership and role management |
| `integrations` | Connected source-control installations for the workspace |
| `integrations/:installationId` | One installation's health and repository browser; link an unlinked repo to a new project or jump to its existing one |
| `activity` | Workspace-scoped audit trail, full parity with the admin audit log |
| `settings` | Workspace operational policy, including notification defaults and channels |

### Instance-administration shell (`/admin`, admin-only)

| Route | Experience |
|---|---|
| *(index)* | Instance overview: global health and cross-workspace aggregates |
| `workspaces` | Workspaces directory and management |
| `workspaces/:workspaceId` | Single-workspace inspector for reviewing any workspace by id, including ones the admin isn't a member of |
| `workers` · `workers/:workerId` | Worker fleet, health, labels, load, and capacity |
| `users` | User administration |
| `credentials` | Instance-scoped credentials |
| `announcements` | Announcement banners: level, target, enabled state, delete |
| `announcements/new` · `announcements/:id/edit` | Announcement authoring |
| `source-control` | Source-control provider app configuration |
| `audit` | Searchable instance-wide audit trail |
| `profile` | Account, password, MFA, connected accounts, and personal API token |
| `notifications` | Admin-scoped notification inbox |
| `settings` · `settings/:section` | Server, security, storage, email, outbound proxy, appearance, and worker-identity administration |

The shell includes global command search, responsive navigation, a collapsible desktop
rail, permission-aware routes, Signal-style notifications, and route-level error
boundaries.

## Architecture

The web app is intentionally a client of the control plane, not a second implementation
of it.

![FlowWright web architecture: React routes use TanStack Query and a typed API client to communicate with flowwright-server, while both sides share the versioned API contract.](public/brand/flowwright-web-architecture.svg)

| Layer | Responsibility |
|---|---|
| **React Router** | Route composition and standalone authentication views |
| **TanStack Query** | Server state, polling, mutations, cache invalidation, and retries |
| **Zustand** | Small client-only state such as transient notifications |
| **API client** | Same-origin requests, typed errors, EventSource streams, and development-time response validation |
| **API contract** | Shared DTO and schema boundary between browser and server |
| **Signal UI** | FlowWright’s dark, high-density operational design system |

Running pipelines use `EventSource` for live events. Other operational views poll at a
frequency appropriate to the data: workers and active runs update quickly, while health,
storage, and configuration update less often.

### Security boundary

- The browser authenticates with the server-issued HttpOnly session cookie.
- The server resolves roles into `me.permissions`; the UI uses those permissions to
  expose the appropriate actions.
- Server authorization remains authoritative. Hiding a button is never treated as a
  security control.
- Browser code never accesses storage directly and never contains control-plane business
  logic.
- API and service-account tokens are shown once when generated and are not persisted by
  the client.

## Source layout

```text
src/
  app/           route composition and application shell
  layout/        sidebar, top bar, command search, security banner
  features/
    admin/         instance overview and announcement banners
    audit/         audit trail
    auth/          login, registration, setup wizard, profile, MFA, connected accounts, and role UI
    credentials/   project, workspace, and instance-scoped credentials
    dashboard/     control-plane overview (used by the admin instance overview)
    integrations/  source-control installations and repo-linked project creation
    not-found/     404 recovery screen
    notifications/ notification inbox and preference UI
    onboarding/    first-run getting-started wizard
    projects/      projects, secrets, branches, triggers, and revision history
    runs/          run console, logs, results, comparison, and legacy redirects
    settings/      server administration
    system-down/   full-screen unreachable-server recovery
    workers/       fleet and worker detail
    workspaces/    workspace directory, entry/selection, membership, and settings
  shared/
    lib/         API client, query hooks, permissions, notifications, utilities
    ui/          reusable controls, state views, dialogs, and error boundaries
  main.tsx       browser entry point
  styles.css     global Signal design system
```

Feature folders own product-specific presentation. Shared API and state behavior stays in
`shared/lib`; reusable visual primitives stay in `shared/ui`.

## Development commands

Run these from the repository root:

```console
$ corepack pnpm dev:web                              # Vite development server
$ corepack pnpm --filter @flowwright/web typecheck   # strict TypeScript validation
$ corepack pnpm --filter @flowwright/web test        # Vitest component and utility tests
$ corepack pnpm --filter @flowwright/web build       # typecheck + production bundle
$ corepack pnpm --filter @flowwright/web preview     # serve the built bundle locally
```

If your shell does not automatically load `.nvmrc`, prefix validation commands
with the Node 24 binary path before `corepack pnpm`.

The test suite uses Vitest, Testing Library, and Happy DOM. It covers routing,
authentication redirects, forced password changes, permissions, response validation,
run logs, command search, workers, settings, audit views, dialogs, notifications,
accessibility behavior, and error states.

## Production delivery

```console
$ pnpm --filter @flowwright/web build
```

Vite writes the production bundle to `apps/web/dist`. The server host serves that
directory as static assets with a single-page-app fallback, so production has one origin,
one authentication boundary, and no separate frontend deployment requirement.

The package is private and is not published independently. It ships as part of the
FlowWright server application.
