# AGENTS.md

Operational guide for AI coding agents working in this repository.

## Linear coordination

Canonical team: **Scrollr** (`8741ef7f-7860-4467-9ab9-ef3079240865`, SCROLLR), in the **doughknee** workspace (URL slug remains `relentnet`). One home coordinates this repository across outcome-focused projects:

- **Support operations** (`401d3117-0fe5-4074-a01c-03fc94395fed`): support queue, trustworthy identities, legacy handling and support integration decisions.
- **Signup analytics** (`b2eb4570-8817-470c-900c-09f7e5f05861`): admin signup events and failures, through verified deployment.
- **Product usage discovery** (`0f3f71ab-7429-40c8-877b-ca4c9d800d2f`): activation, retention and usage questions; planning before new collection.

Standalone bugs and ideas belong to the Scrollr team without a project until they support a defined outcome. Do not create a catch-all project named after the repo. `Scrollr — historical work` (`4b180bbc-2dae-4d02-8e73-3548abe725f1`) retains completed/canceled history; `myscrollr — moved to Scrollr` is an older redirect. Neither receives new work. Historical REL issue links still resolve; use current issue identifiers for new work and preserve existing PR branches.

- Read the [Project playbook](https://linear.app/relentnet/document/project-playbook-90f99def87d1) for intake, readiness, status and completion rules.
- Read the [Home register](https://linear.app/relentnet/document/home-register-a42dac9d04bf) before taking ownership or sharing dev resources. Home maintains the register; workers maintain their issues.
- Search before creating. Capture new ideas/bugs in Backlog unless execution was assigned. Todo means a ready brief, not permission to dispatch or ship.
- Keep one current issue brief; replace superseded directions and put concise evidence in comments. Use real dependency relations and record the next owner.
- A PR-only handoff stays In Review. Done requires the agreed acceptance and finish; shipping work needs deployment/release verification. Reconcile squash-merge history before closing old issues.
- If issue creation hits quota, record the intended title/scope in the register without inventing an ID. Never delete/archive issues to make capacity.

## Project Overview

MyScrollr aggregates financial market data, sports scores, and RSS feeds. Tauri desktop app (primary product), React marketing website, Go gateway API, and independent channel services. Infrastructure: PostgreSQL, Redis, Logto (auth), Sequin (CDC), Stripe (billing). Deployed on DigitalOcean Kubernetes (DOKS) with images stored in DigitalOcean Container Registry (DOCR). See `k8s/` for manifests and `.github/workflows/deploy.yml` for the build-and-deploy pipeline.

## Before building anything new

Scrollr is one product with several hosts. The ticker in `desktop/src` is shared;
each host is a small adapter around it:

- desktop app: Tauri (`desktop/src-tauri`)
- website live bar: `desktop/embed.html` + `desktop/src/embed/boot.ts` (`vite build --mode embed`, see `desktop/vite.config.ts`)
- web mode: `desktop/web.html` + `desktop/src/dev/web.ts`
- data: every source is served by core (`api/internal/ingestread`), see `api/CHANNELS.md`

Before proposing a new app, service, server, package or top-level folder:

1. Find what already does something similar and name the files.
2. Propose the change as an extension of it: a new host adapter, a new widget,
   a new ingestread source, a new admin route.
3. Only if nothing fits, say why in one paragraph and ask before building.

Repo skills for these paths are in `.claude/skills/`; `CONTRIBUTING.md` is the human start.
Never copy ticker, chip, layout or data code into a new place. If a change
touches a chip, page, layout or data fetch, it goes in the shared code for every host.
CI (`scripts/ci/check-repo-shape.sh`) fails a PR that adds a top-level folder, or a new
`package.json` / `go.mod` / `Cargo.toml`, that is not named in Repository Layout below.

| Where does it go? | Read first | Files |
|---|---|---|
| A new widget / data source | `api/CHANNELS.md` | `api/internal/ingestread/` + catalog entry in `api/internal/widgets/catalog.go`; client in `desktop/src/datawidgets/<name>/`; usually a Rust ingester in `channels/<name>/service/` |
| A new place the ticker shows up (overlay, TV, kiosk, embed) | the existing hosts above | a new adapter beside `desktop/embed.html` + `desktop/src/embed/boot.ts` that mounts the shared ticker; no copy of ticker code |
| A chip or page change | `docs/CHIP_SPEC.md` | `desktop/src/components/chips/`, `desktop/src/components/pages/`, `desktop/src/datawidgets/*/ticker.tsx` |
| An admin console page | Code Style, Website | route `myscrollr.com/src/routes/admin.<page>.tsx` + handlers in `api/internal/admin/` |
| A backend route | Architecture Rules | `api/internal/<package>/`, wired in `api/core/server.go` |
| A schema change | Database Migrations | `api/migrations/000NNN_*.up.sql` + `.down.sql` |

## Ticker chips

Before building or changing anything on the ticker (a page cell, the edge zone or the page
engine in `desktop/src/components/pages/`; a chip in `desktop/src/components/chips/`; any
`desktop/src/datawidgets/*/ticker.tsx`), read **`docs/CHIP_SPEC.md`** in full and follow
the half of its build recipe (§12A page cells, §12B chips) and review checklist (§13A,
§13B) that matches. The bar has two presentations of one set of selection rules: **Pages**
(the default: one whole widget per page, equal columns, a fixed edge zone for clocks,
weather and pins, §P) and **Continuous** chips (rotating slots, §2 to §9). It is the exact
contract: geometry, reservations, palette fields, the page and visit rules, the
horizon/slot/rotation rules, and the traps. `docs/CHIP_DESIGN.md` is the short human
version (and feeds the support KB, so a change to it needs `kbgen`).

## Repository Layout

Monorepo — each component is independently deployable with its own dependencies:

- `.claude/skills/` — project skills for AI assistants: routers to the extension points above (`scripts/ci/check-doc-paths.sh` keeps their paths real)
- `api/` — Core API (Go 1.26.12, Fiber v2). Internal packages under `api/internal/`; `api/core` wires them into one binary
- `myscrollr.com/` — Marketing website + auth/billing (React 19, Vite 7, TanStack Router, Tailwind v4)
- `desktop/` — Tauri v2 desktop app (React 19, Vite 7, TanStack Router + Query, Tailwind v4, Rust backend) — **primary product**
- The finance, sports, rss, and predictions Go APIs were folded into `api/internal/ingestread/` (ADR-0002); fantasy and predictions were removed outright (SCROLLR-239) — every widget source is now served in-process by core
- `channels/{finance,sports,rss}/service/` — Rust ingestion services (independent crates, edition 2024)

## Running it locally

**Two commands from a fresh clone.** Everything below assumes you did this.

```sh
make setup   # generate every .env file (once)
make up      # start the whole backend in Docker, wait until healthy
make seed    # load the dev dataset — no API keys, no upstream requests
make live    # optional: make that data move (games, scores, prices) — still no API calls
```

The seed is a snapshot and does not move on its own. Two days after `make seed`
every fixture that was "tonight" is in the past and the app looks broken; that
is the seed's clock, not the app. `make live` re-anchors the data on "now" and
then advances it every few seconds. `scripts/dev/seed.sh rebase` re-anchors
without the loop.

**Never tell anyone to paste a production API key into `channels/*/.env`.**
They are blank by design; the ingesters stay up and serve what is in
Postgres, and `make seed` is what puts data there. A production key spends
quota that live users depend on.

`make` on its own prints every command, grouped. `make doctor` diagnoses a
broken machine and names the fix for each problem.

You need **Docker Desktop**, **Node 22+** and **make**. You do **not** need a
Go or Rust toolchain — the backend compiles inside its containers. Do not tell
a user to install Go or Rust to run this project.

| What | Where | Port |
|---|---|---|
| Postgres, Redis | Docker | 5432, 6379 |
| Core API | Docker | **18080** |
| finance / sports / rss ingesters | Docker | 3001 / 3002 / 3004 |
| Marketing site | native — `make web` | 3000 |
| Desktop app | native — `make desktop` | — |

**Core is published on 18080, not 8080.** Steam's CEF debugger claims
localhost:8080 on Windows. Inside the compose network services still reach core
on 8080; anything on the host uses 18080.

**Editing backend code needs no command.** Each container runs a file watcher
against bind-mounted source (`air` for Go, `cargo watch` for Rust), so saving a
`.go` or `.rs` file rebuilds that one service in place. `make rebuild` is only
for dependency changes (`go.mod`, `Cargo.toml`). `make logs svc=core-api` tails
one service; `make down` stops and keeps data; `make reset` wipes it.

Full runbook, including the Windows-specific traps: `docs/LOCAL_SETUP.md`.

## Build, Lint, Test Commands

### Website (`myscrollr.com/`)

```sh
npm run dev          # Vite dev server on port 3000
npm run build        # vite build && tsc (includes type-checking)
npm run check        # prettier --write . && eslint --fix (run before committing)
npm run lint         # eslint (no flags — pass your own, e.g. npm run lint -- --fix)
npm run format       # prettier (no flags — e.g. npm run format -- --write .)
```

### Desktop (`desktop/`)

```sh
npm run dev          # Vite frontend only on port 5174
npm run build        # vite build && tsc --noEmit (includes type-checking)
npm run tauri:dev    # Full Tauri dev (Vite + Rust backend)
npm run tauri:build  # Production build (native binary)
```

### Backend (Go and Rust)

**You don't run these by hand.** `make up` builds and runs every backend
service in Docker, and the containers hot-reload on save. There is no
supported native workflow and no host toolchain requirement.

To compile-check or test a specific service without a local toolchain, use its
container: `make shell svc=core-api` then `go build ./...`, or
`make shell svc=rss-service` then `cargo check`.

### Tests

- **TypeScript** (Vitest): All: `npx vitest run`. File: `npx vitest run path/to/file.test.ts`. Single: `npx vitest run -t "test name"`.
- **Go**: All: `go test ./...`. File: `go test ./path/to/pkg`. Single: `go test -run TestName ./path/to/pkg`.
- **Rust**: All: `cargo test`. Single: `cargo test test_name`.

Go integration tests (GDPR purge cascade, Stripe webhook idempotency, the read-query schema contract) need a real Postgres and gate on `TEST_DATABASE_URL` — they skip when it's unset, so plain `go test ./...` always works without a database. To run them locally, point the variable at a scratch database (the tests apply the repo's migrations and truncate the tables they touch — never use a database with real data):

```sh
TEST_DATABASE_URL="postgres://postgres@127.0.0.1:5432/scrollr_test?sslmode=disable" go test ./...
```

### CI

**`main` is protected by a repository ruleset** (set 21 Oct 2026, id 25516065): changes land through a pull request, the `repo-shape` check must pass, force-pushes and deletion are blocked. Only repository admins and deploy keys bypass it. Work on a branch and open a PR; never ask for the ruleset to be loosened to get a change in. The one automated writer, `support-kb-refresh.yml`, pushes with the `KB_DEPLOY_KEY` deploy key for exactly this reason (GitHub Actions cannot be a bypass actor on a personal-account repo); a deploy-key push starts workflows, unlike a `GITHUB_TOKEN` push.

- `.github/workflows/backend-tests.yml` — three job groups: `go-tests` (`api` — the only Go module since SCROLLR-239 deleted the last other one), `rust-tests` (the three channel service crates), and `desktop-rust-tests` (`desktop/src-tauri`, added 2026-07-24 — that crate was in no matrix and its 18 tests ran nowhere). Triggers on `api/**`, `channels/**/*.{go,rs}`, and `desktop/src-tauri/**`. The Go and channel jobs get a Postgres 16 service container with `TEST_DATABASE_URL` set, so the integration tests run for real. `desktop-rust-tests` needs no database but does need the webkit dev headers to link, which is why it's its own job.
- `.github/workflows/frontend-tests.yml` — Vitest suites for `myscrollr.com/` and `desktop/` on every push/PR touching them.
- `.github/workflows/desktop-release.yml` — desktop releases. Triggers on push to `main` when `desktop/` changes, or via `workflow_dispatch`. Builds Linux/macOS/Windows via `tauri-action`. Node 22, stable Rust, `npm ci`.
  **A `preflight` job gates the build**: it skips when the version in `tauri.conf.json` already has a *published* release, because `tauri-action` would otherwise upload into it and silently replace the live binaries. So a push to `main` touching `desktop/` usually builds nothing — that's correct, not a failure. To actually cut a release, bump the version.
- `.github/workflows/deploy.yml` — builds and deploys the API, channels, and website to production on push to `main`. Ends with `scripts/smoke/production-readiness.sh`; if that fails, every service is re-pinned to the image it was running before the deploy (explicit tags, because `kubectl rollout undo` is defeated by the `:latest` unpinning trap) and the workflow still fails.
- `.github/workflows/dev-stack.yml` — runs the local dev environment the way a new contributor runs it: `make setup`, `make up svc=core-api`, `make seed`, then asserts `/public/feed` actually serves rows, then `make down`. A second job checks the dev scripts and Makefile recipes on Windows. This exists because nothing used to execute `make up`, so the dev stack rotted between manual attempts and had to be un-broken four times in July 2026.

### Migrations are gated

`backend-tests.yml` runs `scripts/migrations/check-additive.sh` against the
migrations a change introduces. Destructive statements (`DROP COLUMN`,
`SET NOT NULL`, `ALTER COLUMN ... TYPE`, renames) fail the build, because
migrations run at core-api startup — they land before any smoke test and
cannot be undone by an image rollback. Use expand/contract, or opt out per
statement with `-- allow-destructive: <reason>` on the line above.

## Code Style — TypeScript

Two sub-projects with divergent conventions:

| | Website (`myscrollr.com/`) | Desktop (`desktop/`) |
|---|---|---|
| Semicolons | No | Yes |
| Quotes | Single | Double |
| Formatter | Prettier (`semi: false, singleQuote: true, trailingComma: 'all'`) | None |
| Linter | ESLint (`@tanstack/eslint-config` flat config) | None |
| `noUnusedLocals` | Yes | No |
| `noUnusedParameters` | Yes | No |
| Path alias `@/` | Yes (`./src/*`) | **No** — use relative `../` imports |
| Conditional classes | Template literals | `clsx` |
| Data fetching | None (static marketing site) | TanStack Query |
| Component exports | Named only | Default (`export default function C()`) |

**Shared rules:**

- Strict mode. Target ES2022. `verbatimModuleSyntax: true` — always use `import type` for type-only imports.
- Function components with named exports. Hooks as named function exports (`export function useX()`).
- No barrel files. Never edit `src/routeTree.gen.ts` (auto-generated by TanStack Router).
- Import order: 1) React/framework 2) third-party 3) internal modules 4) relative imports 5) `import type` last.

**Website-specific**: No default exports except route modules (`export const Route = createFileRoute(...)`). Tailwind v4 zero-config via `@tailwindcss/vite` — no `tailwind.config.*`. Dark mode via `.dark` class on `<html>`. Self-hosted fonts via `@font-face`. Also enables `noUncheckedSideEffectImports`.

### Website rendering: TanStack Start static prerender

The marketing site is **statically prerendered** via `@tanstack/react-start` in static mode. The build emits `dist/client/` (shipped) and `dist/server/` (Node SSR bundle, not shipped). The Dockerfile copies only `dist/client/`.

- **Marketing routes** (`/`, `/channels`, `/download`, `/uplink`, `/uplink/lifetime`, `/business`, `/architecture`, `/support`, `/legal`) emit `dist/client/<route>/index.html` at build time with full per-route `<title>`, meta, OpenGraph, Twitter card, canonical, and JSON-LD scripts.
- **Auth/dynamic routes** (`/account`, `/callback`, `/invite`, `/status`, `/u/$username`) are excluded from prerender. They fall back to the SPA shell via nginx `try_files $uri $uri/ /index.html;`.
- **Per-route head**: every route uses `Route.head: () => seo({...})` from `src/lib/seo.ts`. Do NOT use `useEffect` to set `document.title` or meta tags — they will be ignored by social-preview crawlers. The `usePageMeta` hook has been removed; do not reintroduce it.
- **Structured data** lives in `src/lib/structured-data.ts` (Organization, WebSite, SoftwareApplication, productOffers, faqPage, breadcrumbs). Add new schemas there.
- **OpenGraph images** are 1200×630 PNGs in `public/og/`. Regenerate with `npm run og-images` (requires Playwright + Chromium binary).
- **Sitemap** is auto-generated by `scripts/generate-sitemap.mjs` as part of `prebuild`. Edit the `ROUTES` array there, not `public/sitemap.xml` directly.
- **Postbuild check** (`scripts/check-prerender.mjs`) asserts every marketing route prerenders with title, single canonical, and the expected JSON-LD count. Fails the build on regression.
- **SPA shell**: `dist/client/_shell.html` is the SPA fallback shell, rendered from the synthetic `/tss-spa-shell` maskPath so it can't collide with the home prerender (`dist/client/index.html`). The postbuild `check-prerender.mjs` guard fails the build if the home prerender goes missing.

### Website SSR safety

Components are rendered at build time in a Node environment. Any module-scope access to `window`, `document`, `localStorage`, or `navigator` will crash the prerender step. Wrap such access in `typeof window !== 'undefined'` checks or move into `useEffect` / event handlers. Decorative randomness must use `src/lib/seededRandom.ts` (Mulberry32) — `Math.random()` at module scope or render time causes hydration mismatches.

**Desktop-specific**: Multi-page build: two HTML entry points (`index.html` for ticker, `app.html` for main window). Dark mode via `data-theme` attribute (dark is default). Tailwind uses `@source` directives and `@utility` custom utilities. Fonts are self-hosted in `public/fonts/` (`font-display: block`, no CDN; `main.tsx` holds the ticker mount on `lib/fonts.ts`). Root route (`__root.tsx`) contains the entire app shell, state management, and context provider.

## Code Style — Go

- `gofmt` formatting. No custom linter. Go 1.26.12 across all modules.
- All use Fiber v2, pgx v5, go-redis v9.
- One Go module: `api/` (core, incl. every folded widget source). `channels/fantasy/api/` was the only other module and was deleted outright (SCROLLR-239) rather than folded — no shared packages, no HTTP-only contract to preserve.
- Core API: internal packages under `api/internal/` (`platform`, `events`, `widgets`, `ingestread`, `accounts`, `billing`, `support`, plus `testsupport` for test helpers) wired by `api/core`. One binary. `platform` is the leaf — package-level `DBPool`/`Rdb` live there; `core` is the only package that imports everything. Widget sources register in `LocalSources` (`api/internal/ingestread/sources.go`).
- Naming: PascalCase exports, camelCase unexported, short receivers (`s *Server`, `a *App`), `snake_case` JSON tags. Constants are PascalCase, grouped with `=====` comment separators.
- Error handling: `if err != nil` returns. `fmt.Errorf("context: %w", err)` wrapping. `log.Printf("[Context] message: %v", err)` with bracketed prefixes. `log.Fatalf` for startup failures. HTTP errors via `ErrorResponse` struct.
- **Keep `api/internal/accounts/extension_auth.go` and `/extension/token` routes** — the desktop app uses these for PKCE auth despite the legacy naming.

## Code Style — Rust

### Ingestion Services (`channels/{name}/service/`)

- Edition 2024. Default `rustfmt`.
- Error handling: `anyhow` exclusively (`anyhow::{Context, Result}`). No custom error types. Use `.context("msg")?`. Avoid `unwrap()`/`panic!` except truly unrecoverable init failures.
- Async: Tokio + tokio-util, Axum HTTP, SQLx Postgres. Shutdown via `CancellationToken` (tokio_util).
- Logging: `log` crate macros. Custom async file logger (`log.rs`) writes to `./logs/`.
- `database.rs` and `log.rs` are copy-pasted across services. Do not extract a shared crate.
- Finance is unique: uses WebSocket (tokio-tungstenite) for TwelveData streaming. Others use HTTP polling.

### Desktop Tauri (`desktop/src-tauri/`)

- Edition 2021 (not 2024). `lib.rs` is the entry point (~280 lines); commands live under `src/commands/` and the Wayland shims under `src/compositor/`.
- Commands: `#[tauri::command]`, `Result<(), String>` + `.map_err(|e| format!("context: {e}"))`.
- State: custom structs via `app.manage()`. Two windows: `ticker` (always-on-top, 1920x228) and `main` (960x640 default). Close hides instead of destroying.
- **`desktop/src/App.tsx` runs once per ticker window, not once per app.** Since v1.6.0 `sync_ticker_windows` builds one ticker per chosen monitor (`ticker`, `ticker-2`, …) and `main.tsx` renders `App` in every one of them. Anything in `App` that is not per-window therefore happens N times. Per-window is fine (`position_ticker`, `pin_window`, `set_ticker_visible`, show/hide). Process-wide is not: the SSE connection is a single Rust task (`start_sse` cancels the previous one, `stop_sse` kills it and broadcasts `disconnected` to every window), and a shared pref flipped from each window's own cache cancels itself out with an even number of windows — both were live bugs (REL-237). Gate anything process-wide behind `desktop/src/lib/windowRole.ts` (`isPrimaryTicker` / `ownsSharedConnection`) and put the lifecycle in a hook the main window shares, as `hooks/useSharedSSE.ts` does; non-owner windows still listen to `sse-status` and still consume CDC events.
- MCP bridge plugin: opt-in behind the `dev-mcp-bridge` Cargo feature, dev-only, non-Windows — `#[cfg(all(feature = "dev-mcp-bridge", debug_assertions, not(target_os = "windows")))]`. Release builds never link the crate. Run it with `npm run tauri:dev:mcp`.
- Dev command bus (works on Windows, where the MCP bridge does not): `node scripts/dev/devctl.mjs <ticker|main> '<js>'` runs code inside a window of the running dev build and prints the result. It is a Vite middleware (`desktop/scripts/dev-bus.ts`) plus a poller behind `import.meta.env.DEV` (`desktop/src/dev/bus.ts`); nothing of it exists in a release build. Change prefs from the `main` window -- the ticker listens cross-window and ignores its own writes. `scripts/dev/capture-window.ps1 -Title "Scrollr Ticker" -Out x.png` captures a window pixel-exact (PrintWindow, no screen grab). `make screenshots` chains both to re-shoot the site's ticker screenshots.

## Architecture Rules

(Reshaped by [ADR-0002](docs/adr/0002-consolidate-widget-read-apis.md), July 2026.)

1. **Widget read APIs live in core.** Finance, sports, and rss are served natively from `api/internal/ingestread/` behind the `localSource` seam (`sources.go`): native routes registered ahead of any legacy proxy path, plus in-process dashboard/health/lifecycle hooks. Adding a data source = a file in `ingestread` + a catalog entry + (usually) a Rust ingester. See `api/CHANNELS.md`.
2. **Ingestion is isolated.** Each source's poller is a separate Rust service with its own schedule, quota blast radius, and rollout cadence. Core reaches ingesters only via `INTERNAL_{SOURCE}_URL` health probes.
3. **No proxied channel service remains.** Fantasy was the last one (SCROLLR-239); Redis service discovery and the dynamic proxy it fed (`platform/discovery.go`, `core/proxy.go`) were deleted with it. Every widget source is now either a local source in `ingestread` or does not exist.
4. **Topic-based CDC PubSub**: Core maps CDC events to topics in-process and dispatches via Redis PubSub (O(1) per event); every replica fans out to its own SSE clients (ADR-0001).
5. **Desktop is the primary product.** The website serves marketing, auth, and billing only.

## Error Monitoring — GlitchTip via Sentry SDKs

Scrollr reports to self-hosted GlitchTip at https://errors.relentnet.dev (organization `relentnet`) through the Sentry SDKs. See [production configuration](docs/production-isolation.md#error-reporting) for DSNs and uploads.

**Privacy is the hard constraint** — the invariants below are canonical (this section, not any dated doc).

### What's instrumented

| Component | SDK | Project |
|---|---|---|
| `myscrollr.com/` | `@sentry/react` | `scrollr-web` |
| `desktop/` (webview, both windows) | `@sentry/react` | `scrollr-desktop` (tagged `runtime=webview`, `window=ticker|app`) |
| `desktop/src-tauri/` (Rust core) | `sentry@0.42` crate | `scrollr-desktop` (tagged `runtime=rust-core`) |
| `api/` (core Go) | `sentry-go@v0.46` + `sentry-go/fiber` | `scrollr-core-api` (finance/sports/rss report here since ADR-0002; fantasy and predictions were removed, SCROLLR-239) |
| `channels/{finance,sports,rss}/service/` | `sentry@0.42` + `sentry-anyhow@0.42` Rust crates | `scrollr-{name}-service` |

### Adding a new error capture site

**JS (React):**
```ts
import * as Sentry from '@sentry/react'

try {
  await doSomething()
} catch (err) {
  Sentry.captureException(err, { tags: { feature: 'checkout' } })
}
```

**Go (Fiber):** panics are auto-captured by `sentryfiber`. For non-panic errors:
```go
hub := sentryfiber.GetHubFromContext(c)
if hub != nil {
    hub.CaptureException(err)
}
```

**Rust:** use `sentry_anyhow::capture_anyhow(&e)` for `anyhow::Error`. For custom error types that don't impl `Into<anyhow::Error>`, use `sentry::capture_message(&fmt::format!("..."), sentry::Level::Error)`.

### Forbidden patterns

- **Never** call `Sentry.replayIntegration()` or `Sentry.feedbackIntegration()`.
- **Never** add tokens, emails, IPs, or request bodies to a Sentry event. Format strings like `fmt.Errorf("token %s: %w", token, err)` are forbidden — wrap with `%w` only.
- **Never** propagate trace headers to third-party services (Stripe, Logto, Yahoo, TwelveData, ESPN, RSS sources). The default `tracePropagationTargets` covers this; don't widen it.
- **Never** rotate `SENTRY_USER_SALT` — existing hashes would un-cluster all historical events.
- **Never** use `#[tokio::main]` in Rust services. Sentry must initialize before the Tokio runtime starts. Use `fn main() -> Result<()>` that inits Sentry, builds the runtime manually, and calls `runtime.block_on(run_service())`.

### Privacy enforcement

Each Go service ships a `sentry_scrubbing_test.go` that constructs a worst-case event (auth headers, OAuth code/state, refresh token in body, IP/email/username) and asserts the scrubber strips it all. If that test ever fails, the integration is leaking — do NOT deploy.

This section is the whole contract — the rollout plan that used to hold a longer audit checklist was archived material and has been deleted. If a case isn't covered above, treat it as forbidden until someone decides otherwise.

## Database Migrations

**core-api owns every shared table. It is the only thing that migrates.**
(VISION §4.3, landed 2026-07-20.) The three Rust ingesters are pure
writers: they connect and write, and run no migrations at all.

| | |
|---|---|
| Migrations live in | `api/migrations/` — nowhere else |
| Tool | golang-migrate v4, one version line (`schema_migrations_core`) |
| Runs | on core-api startup, in `platform.ConnectDB()` |

`api/migrations/000001_baseline.up.sql` is a squashed baseline covering all
26 tables — core's own plus every content table (`trades`, `games`,
`standings`, `teams`, `markets`, `rss_items`, `tracked_*`, `yahoo_*`). Do not
edit it; write new migrations on top.

### Adding a migration

Create `000NNN_description.up.sql` + `.down.sql` in `api/migrations/`. That's
it — there is no per-service prefix, no `_sqlx_migrations`, no version band.
Adding a column an ingester needs is a core migration, same as any other.

Verify against a scratch database (never one with real data):

```bash
TEST_DATABASE_URL="postgres://postgres@127.0.0.1:5432/scrollr_test?sslmode=disable" go -C api test ./...
```

### Drift guards

Nothing stops a core migration from dropping a column an ingester depends on,
so each writer carries its own guard:

- **Rust ingesters** — sqlx is the intended guard (compile-time `query!`
  macros, so a mismatch fails the build). Not yet adopted; see the deferred
  note in ROLLOUT Phase 2.

### Rules

- **Never mix inline SQL and migration files.** All schema changes go through `api/migrations/`.
- **Down migrations** are written for development/testing.
- **Data-only operations** (cleanup, pruning) stay as inline code — they don't need versioning.
- **A schema change that an ingester depends on is still a core migration** — update the ingester's drift guard in the same change.

## Docker & Deployment

Local dev is driven by the root `Makefile` — run `make` for the grouped command list. The whole backend runs in Docker from a single `docker/compose.yml`; each service builds its Dockerfile's `dev` stage, which runs a file watcher (`air` for Go, `cargo watch` for Rust) against bind-mounted source, so editing backend code needs no rebuild. That `dev` stage sits BEFORE the production runtime stage in every Dockerfile on purpose: `deploy.yml` builds with no `--target`, so the last stage is what ships. `make setup` generates every `.env`; `make doctor` diagnoses. The front-ends stay native (`make web`, `make desktop`). See `docs/LOCAL_SETUP.md`. Production uses standalone Dockerfiles built and pushed to DigitalOcean Container Registry (`registry.digitalocean.com/scrollr/*`) by `.github/workflows/deploy.yml`, then rolled out to a DigitalOcean Kubernetes cluster (`scrollr-cluster`) via `kubectl apply -f k8s/`. Secrets live in the `scrollr-secrets` Kubernetes Secret (template in `k8s/secrets.yaml.template`). ConfigMaps in `k8s/configmap-*.yaml` hold non-sensitive runtime config. Ingress + TLS via nginx-ingress + cert-manager.

## Git Workflow

Branch off `main`: `git checkout -b <prefix>/short-description`. PR back into `main`. Squash merge. Trivial fixes commit directly to `main`. Prefixes: `feature/`, `fix/`, `refactor/`, `chore/`.

## Environment

`make setup` generates every `.env` file — do not hand-assemble them, and do not tell a user to copy a root `.env.example` (there isn't one; it was a Coolify-era fossil, deleted 2026-07-24).

Per-component templates that DO exist: `api/`, `channels/{finance,sports,rss}/`, `desktop/`, `myscrollr.com/`, `scripts/`. `api/.env.example` documents the 16 vars needed locally; the API reads ~65 in total, but the rest drive production-only integrations that all degrade gracefully when unset.

`ENCRYPTION_KEY` must be **identical** across `api/.env` and every `channels/*/.env` — core encrypts third-party tokens and the channels decrypt them. `make setup` generates one value and writes it everywhere.

Never commit `.env` files. Package manager is **npm** throughout (not pnpm/yarn).

## Home

Lessons the Home session learned running this repo; every worker reads them.

- **Retiring a widget is four changes, not three** (SCROLLR-245, 27 Sep 2026): the
  catalog entry, the client strip list, the generated mirrors — and the rows in
  `user_widgets`. Purge those rows in the same change (`000024` is the shape).
  `CountEnabledWidgets` now ignores unknown types, so a miss no longer blocks users,
  but the phantom rows still have to go.
- **Removal PRs must grep the GDPR path and the dev scripts.** #421 left readers of
  the Yahoo tables in `api/internal/accounts/user_deletion.go` and a `markets`
  update in `scripts/dev/live.sh` (SCROLLR-242). Before any DROP TABLE, grep
  `api/ channels/ scripts/ k8s/ docker/` for the table names and check
  `pg_publication_tables` on prod. Two more readers hide from that grep's
  obvious hits: `ingestTables` in `api/internal/admin/handlers_overview.go` (the
  Overview freshness tile) and the TRUNCATE/COPY lists inside the gzipped
  `scripts/dev/seed.sql.gz` (found by CI on #428).
- **Sequin's sink table list is not in the repo.** Sequin is self-hosted
  (`sequin.myscrollr.com`, console login); removing a table from the sink is a
  console action. `docs/cdc-runbook.md` has the topology.
- **Kubernetes collapses `$$` to `$` in pod env values.** A psql script passed
  through `env` cannot use `DO $$ … $$` blocks; use plain SQL.
- **A "detached" process launched by a worker dies with the Claude app** (SCROLLR-302,
  5 Oct 2026): the overnight sampler was started with `Start-Process -WindowStyle Hidden`
  from a subagent's shell, wrote its meta line, and was gone by kickoff with no error,
  no sleep event and no shutdown in the Windows System log. Anything that must outlive
  the session on Brandon's box runs as a Windows scheduled task
  (`Register-ScheduledTask`, `-WakeToRun`), never as a child of a tool shell.
- **A folder a tool shell creates under the user profile is virtualized** (SCROLLR-302,
  16 Oct 2026): the 15 Oct sampler task fired and died with `0xFFFD0000` ("the `-File`
  argument does not exist") because its wrapper and key had been written by a Claude tool
  shell into a new `%LOCALAPPDATA%\scrollr-measure`. Every tool shell sees that folder,
  sandboxed or not; the Task Scheduler's process does not. Anything another process must
  read goes under the repo (git-ignored `results/` is shared) or a plain root path such as
  `C:\scrollr-measure`, and the task is smoke-tested with `Start-ScheduledTask` before
  it is left to fire. The reproducer is a scheduled `cmd.exe /c dir <path> > probe.txt`.
- **Verify webview changes in web mode, not in the Tauri app** (SCROLLR-249/250,
  29 Sep 2026): `make setup DEV_API=remote` then `cd desktop && npm run web` opens
  `http://localhost:5190/web.html` with the real ticker and main window against the
  always-on dev backend `https://dev-api.myscrollr.com` (keyless, seeded, moving; no
  Sequin, so polling only). Same bundle as the app; only `src/dev/web.ts` stands in
  for Rust. Anything in the Rust layer (windows, monitors, tray, autostart, DPI)
  still needs the real app. Signing in needs a human: the login page is the real
  Logto, not a local host. The dev backend reads image tags from its Coolify env
  (`CORE_API_TAG`, `FINANCE_TAG`, `SPORTS_TAG`, `RSS_TAG`; any unset one falls back
  to `:latest`, and only CORE and SPORTS are set as of 30 Sep); `:latest` proved
  stale on 29 Sep (SCROLLR-253), so after a prod deploy create or PATCH the new
  `sha-…` tag there first (PATCH 404s on a key that does not exist yet), then `POST $COOLIFY_URL/api/v1/deploy?uuid=nul3d5vffjhnie0mh3xvy7pj&force=true`.
