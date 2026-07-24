# Web app design — "Signal"

One design system: shared **tokens** + a small set of **primitives** that every
feature composes. A new screen can't drift — you reach for a primitive, not a
fresh per-feature CSS namespace.

> Rule of thumb: **compose the primitives below; do not hand-roll headers, buttons,
> tables, filters, or status.** If a primitive can't express something, extend the
> primitive — don't fork it per feature.

## Identity & visual language

- **Dark-first, deep-teal chrome.** Surfaces sit on a near-black teal ramp
  (`--sg-deep #0b1f2a` → `--sg-panel #0f2733`) with hairline borders, not drop
  shadows, doing most of the separation work. Light theme is a full token remap,
  not a second design.
- **Status is the color story.** Four saturated accents — lime `--sg-lime` (ok),
  cyan `--sg-cyan` (running), amber `--sg-amber` (warn), red `--sg-red` (fail) —
  against otherwise muted ink. Brand blue (`--fw-blue*`) is reserved for the
  primary accent (`--accent`), links, and focus.
- **Typography:** Space Grotesk (variable) for display/headings (`--ff-display`),
  Hanken Grotesk (variable) for sans UI (`--ff-sans`), and a monospace **body**
  (`body { font: 13.5px/1.55 var(--sg-mono) }`, `src/styles.css:98`) — the app
  reads like a tool, not a marketing site. Faces load from `src/fonts.css`.
- **The beaver is the personality unit** ("Beaver Moments"): the mascot appears
  in tinted halos for empty states, errors, confirms, toasts, and loading — never
  as decoration on happy paths. Assets in `public/brand/` and `src/assets/brand/`.

## CSS architecture

- `src/styles.css` — tokens (`:root`), light-theme remap, app-shell layout, and
  shared component rules, organized by `/* === Signal … === */` section banners.
- `src/fonts.css` — the two variable `@font-face`s.
- `src/styles/admin.css`, `auth.css`, `runs.css` — scoped feature sheets.
- New tokens use the `--sg-*` prefix; legacy semantic aliases (`--bg`, `--panel`,
  `--accent`, `--ok`, `--fail`, `--warn`, `--running`, `--skip`) are kept and
  remapped onto Signal values. Component classes are BEM-ish kebab
  (`.empty-state--page`, `.sidebar.rail`).
- **New/changed CSS must use tokens** — no hardcoded px radii/sizes or
  hand-written font families. Components theme purely through `--sg-*`
  (no per-component light block).

## Tokens (`src/styles.css` `:root`)

| Group | Tokens |
|---|---|
| Surfaces | `--sg-deep` · `--sg-chrome` · `--sg-panel` · `--sg-inset` · `--sg-hover` · `--sg-hair` · `--sg-border` · `--sg-strong` |
| Ink | `--sg-text` · `--sg-bright` · `--sg-dim` · `--sg-faint` · `--sg-fainter` |
| Status accents | `--sg-lime` · `--sg-cyan` · `--sg-amber` · `--sg-red` |
| Brand | `--fw-blue` · `--fw-blue-bright` · `--fw-blue-tile` · `--fw-blue-border` |
| Semantic aliases | `--accent` (=blue-bright) · `--ok` (=lime) · `--running` (=cyan) · `--warn` (=amber) · `--fail` (=red) · `--skip` (=fainter) |
| Radius | `--r-xs 4` · `--r-sm 6` · `--r-md 9` · `--r-lg 13` · `--r-xl 16` · `--r-pill 999` |
| Type size | `--fs-xs 11` · `--fs-sm 12.5` · `--fs-md 13.5` · `--fs-lg 15` · `--fs-xl 18` · `--fs-2xl 23` · `--fs-display 26` |
| Font family | `--ff-sans` (Hanken Grotesk) · `--ff-display` (Space Grotesk) · `--ff-mono` |
| Spacing | `--sp-1 4` … `--sp-6 24` (4px base) · `--card-pad 18` · `--card-gap 16` |
| Control height | `--ctl-h-sm 32` · `--ctl-h-md 36` · `--ctl-h-lg 40` |
| Breakpoints | `--bp-mobile 640` · `--bp-tablet 900` · `--bp-wide 1200` |
| Layout | `--sidebar-w 248` · `--rail-w 54` |

**Scoped layer:** `.detail-canvas` (`src/styles/admin.css`) defines a `--set-*`
token scope (`--set-canvas`, `--set-card`, `--set-input-*`, …) for the carded
settings surfaces; `AdminShell` applies it on `/admin/settings` and `/admin/users`.

## Theming

- Dark is the default `:root`; light is `:root[data-theme="light"]` — a full
  token remap only. Components never carry their own light block.
- `data-theme` is set on `<html>` by `src/shared/lib/theme.ts` (zustand):
  precedence **admin-enforced > user choice > server default > dark**, persisted
  in `localStorage["fw.theme"]`, with a FOUC guard inline in `index.html`.
- Theme switching animates via a View Transitions circular clip-path reveal from
  the click point (`theme#switchTheme`), falling back to an instant swap.
- Status hues shift slightly in light theme to hold contrast on white.

## Layout & shells

- `#app` is a CSS grid: `topbar / banner / sidebar detail`. The sidebar column is
  `auto` so it animates between `--sidebar-w` and the collapsed icon rail
  `--rail-w` (`.sidebar.rail` — one DOM, two widths).
- Two shells in `src/layout/`: **`WorkspaceShell`** (`/w/:workspaceSlug`,
  `WorkspaceSidebar`, archived-workspace banner) and **`AdminShell`** (`/admin`,
  admin-only redirect, conditional `.detail-canvas`). Routed content renders in
  `<main class="detail">` wrapped in `PageTransition`.
- Chrome: `TopBar`/`PublicTopBar`, `Breadcrumbs`, `WorkspaceSwitcher`,
  `AccountMenu`, `NotificationBell`, `CommandSearch` (palette), `ThemeToggle`,
  `AnnouncementBanners`/`InsecureBanner`, `ScrollToTopButton`.
- Modals/overlays always `createPortal` to `document.body` — ancestor transforms
  trap `position: fixed`.

## Primitives (`src/shared/ui/`)

- **`PageHeader`** — the one header: optional breadcrumbs, a single `<h1>`, optional
  status dot/badge, subtitle/meta, an actions cluster, and an optional tab row.
- **`Button`** — `variant: primary | secondary | ghost | danger` × `size: sm | md | lg`,
  `iconOnly`. Renders as `<button>`, or `<Link>`/`<a>` via `to`/`href`.
- **`DataTable`** — semantic `<table>` with a `columns` config, the accessible
  **stretched-row-link** model (`rowHref` + `rowLabel`) or in-cell `rowActions`, and a
  built-in **mobile card mode** below `--bp-mobile`. `rowClassName` for row states.
- **`DataList`** — the card/feed sibling for genuinely non-tabular collections.
- **`FilterBar`** + **`SegmentedControl`** — search input + `Select`(s) + segmented
  control. Pair with **`useFilterParams`** (`src/shared/lib/`) so filter state lives in
  the URL (shareable, survives refresh).
- **`Select`** — the Signal dropdown replacing native `<select>`: single/multi,
  typeahead, status dots, keyboard nav, loading/empty states.
- **`Switch`** — the one `role="switch"` toggle (`aria-checked`, `aria-label`);
  token-styled and usable on any route.
- **`Modal`** — focus-trapping portal dialog (Escape/backdrop close, Tab trap,
  initial-focus selector, focus restore). **`ConfirmDialog`** + `useConfirm()`,
  **`StepUpDialog`** for MFA step-up.
- **`StateView`** + `resolveState` — loading / notfound / unauthorized / forbidden /
  error / empty, plus **`nomatch`** (filtered-empty) via `resolveState({ isFiltered })`.
  Use this instead of bespoke empty divs. **`EmptyState`** renders the mascot halo +
  title/description/actions (`size: page | compact`).
- **Status** — `Pill` / `StatusText` / `StagePill` / `Dot`, all resolving one canonical
  vocabulary from **`src/shared/ui/status.ts`** (`statusMeta`). Route all status display
  through these — don't reinvent status spans.
- **`BeaverBadge`** — the mascot in a tinted halo with a status pip. `tone`
  (`success`/`info`/`warning`/`danger`/`neutral`) × `size` (`toast`/`inline`/`hero`/`empty`).
  Drives one token `--bv`; the pip glyph uses `--sg-deep` so contrast flips per theme.
  Wired into `StateView`, `ConfirmDialog`, and `Notifications`. Use it for any warm
  "moment"; keep `BeaverLoader` for pure loading.
- **`Notifications`** — the toast stack (`aria-live="polite"`), backed by the
  zustand store in `src/shared/lib/notifications.ts`; toast kind maps to a BeaverTone.

## Motion

CSS/WAAPI for purposeful animation, always paired with a `prefers-reduced-motion`
fallback (or the shared `useReducedMotion()` hook for JavaScript-driven transitions).
Current uses:

- **Login mascot** ("Login Directions") — the badge beaver **hops** (squash → apex
  stretch → landing squash) with a ground shadow that shrinks at the apex; settles
  into a "nudge" on hover.
- **`NavActivePill`** — the sidebar's active highlight slides between items via
  shared-layout `layoutId` (one id per indicator group: main nav vs projects list).
- **`PageTransition`** — the routed content area fades + rises on navigation (keyed
  by pathname, so query-param changes don't replay it); the sidebar stays put.
- **Theme switch** — the circular clip-path reveal described under Theming.
- **Micro/liveness** — `.btn:active` press (CSS); toast enter/exit + beaver hop/shake
  (`Notifications`, `AnimatePresence`); status **pop** on change (`Pill`/`Dot`/
  `StatusText`/`StagePill`, `usePop` — change-only, not first mount); `CountUp` on
  dashboard stats; run-detail Gantt bars grow in (`scaleX 0→1`, small stagger).

Keep motion opt-in and reduced-motion-safe (return children unwrapped / spread an
empty prop object when reduced). Prefer CSS for pure state feedback (e.g. `:active`);
framer for orchestrated/animate-presence/shared-layout cases.

## Accessibility

- Keyboard-only focus ring: `:focus-visible { outline: 2px solid var(--accent) }`.
- `Modal` traps and restores focus; `Select` has full keyboard nav; `Switch` is a
  real `role="switch"`; toasts announce via `aria-live="polite"`.
- Tables are semantic `<table>`s; row links use the stretched-link model with an
  explicit `rowLabel`.
- WCAG-AA contrast is enforced by an axe-core Playwright gate
  (`e2e/a11y.spec.ts`) run in **both themes** (via `localStorage fw.theme` + reload).
- Reduced motion honored everywhere (see Motion).

## i18n

- react-i18next, namespaced JSON per feature in `src/i18n/locales/` — **en**, **es**,
  plus pseudo-locales **en-XA** (expansion) and **ar-XB** (RTL testing).
- Every new UI string goes through i18n in en **and** es; no hardcoded copy.
- RTL via CSS logical properties (`inset-inline-*`, `border-inline-end`);
  technical/mono content isolates direction with `unicode-bidi: isolate`.

## Iconography

`lucide-react` everywhere, standardized via `.icon` (15×15, stroke-width 2) and
`.icon-inline` (1em, inline with text). No ad-hoc SVGs for standard glyphs.

## Standards

- **Headings** — every routed page uses `PageHeader` (one `<h1>`). Embedded sections
  may use `<h3>`; never skip levels or use a non-heading span as a title.
- **Breadcrumbs** — every page under a workspace/admin shell renders breadcrumbs; detail
  pages (incl. Compare) inherit their parent chain.
- **Destructive actions** — `Button variant="danger"` (filled red for text buttons; a
  tinted, fill-on-hover treatment for `iconOnly` row actions) paired with
  `useConfirm()` (`ConfirmDialog`). One contract everywhere.
- **Filters** — URL search params via `useFilterParams`. Filters are shareable state.
- **Empty/error states** — always `StateView`/`EmptyState`; never a bespoke div.

## Migration status

Tables/lists, every CTA/form/modal/row-action button, page headers, and filter rows
are migrated: **every table/list is a `DataTable`/`DataList`** and the `Button`
primitive backs every CTA/action/form-submit/modal-footer button (legacy classes
`.modal-btn`, `.pd-btn*`, `.rd-btn*`, `.cancel-btn`, `.dash-run-btn`, `.ws-sec-btn`,
`.cred-act`, `.dash-head*`/`.dash-filters` all retired). Reference implementations:
Runs (`WorkspaceRunsPage`, `ComparePage`), Admin Users, Admin Worker Identities,
workspace sections, Projects, Workers, Audit, Credentials, Dashboard, Run detail.

Intentionally kept: the utility icon-button family (`.iconbtn` / `.runbtn` and the
topbar/sidebar/command-palette buttons `.tb-ws-btn`, `.sec-action`, `.nav-action`,
`.wd-action`) — uniform navigation/utility affordances; fold into `Button iconOnly`
opportunistically when touching those files.

### Follow-up backlog

| Surface | File(s) | Change |
|---|---|---|
| Dashboard active-run cards | `features/dashboard/DashboardPage.tsx` | Optional: the live `.dash-run-active`/`.dash-run-queued` panel could become a `DataList` |
| Utility icon buttons | topbar / sidebar / command-palette / worker-detail | Fold into `Button iconOnly` when touching those files |
| Dead-CSS sweep | `styles.css` | A few scoped, unreferenced rules remain (`.detail-canvas table.runs`, `.profile .btn`) |

**Known deviation:** the Audit page keeps its filter state in local `useState`
(not URL params) because its action filter is multi-select — encoding a multi-value
filter in the URL is a separate enhancement. All other migrated filters use
`useFilterParams`.

When migrating, also collapse each feature's private light-theme token block into the
core `--sg-*` remap, and drop the per-feature `--pj-*`/`--wd-*`/etc. palettes where a
core token exists.
