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

Routing is **workspace-scoped**: most surfaces live under `/w/:workspaceSlug`, and
instance administration lives under `/admin`. Global sidebar-less surfaces resolve the
active workspace first. Legacy flat URLs (`/runs`, `/projects/:id`, `/workers`,
`/audit`, `/settings`) redirect to their canonical scoped locations.

| Route | Experience |
|---|---|
| `/` | Entry: resolves and enters the active workspace |
| `/home` | Choose a workspace when more than one is available |
| `/w/:workspaceSlug` | Workspace overview and recent activity |
| `/w/:workspaceSlug/projects` | Project directory and creation |
| `/w/:workspaceSlug/projects/:projectId` | Project overview, runs, credentials, and triggers |
| `/w/:workspaceSlug/runs` | Workspace run history |
| `/w/:workspaceSlug/runs/:runId` | Live or completed run console, stages, logs, tests, and artifacts |
| `/w/:workspaceSlug/runs/:runId/compare` | Stage-by-stage comparison against a baseline run |
| `/w/:workspaceSlug/credentials` | Workspace-scoped credentials |
| `/w/:workspaceSlug/members` | Workspace membership |
| `/w/:workspaceSlug/integrations` | Source-control installations for the workspace |
| `/w/:workspaceSlug/settings` | Workspace settings |
| `/admin` | Instance administration (admin-only) |
| `/admin/workspaces` | Workspaces directory and management |
| `/admin/workers` · `/admin/workers/:workerId` | Worker fleet, health, labels, load, and capacity |
| `/admin/users` · `/admin/credentials` · `/admin/source-control` | Users, instance credentials, and provider apps |
| `/admin/audit` | Searchable audit trail |
| `/admin/settings/:section` | Server, security, storage, and worker administration |
| `/profile` | Account, password, MFA, connected accounts, and personal API token |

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
    audit/       audit trail
    auth/        login, profile, MFA, connected accounts, and role UI
    dashboard/   control-plane overview
    projects/    projects and secrets
    runs/        run console, logs, results, and comparison
    settings/    server administration
    workers/     fleet and worker detail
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
