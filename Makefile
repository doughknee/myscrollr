# MyScrollr — the single entry point for local development.
#
#   make            Show this help
#   make setup      One-time: generate every .env file
#   make up         Start the whole backend
#
# Everything local runs in Docker (docker/compose.yml). The backend
# hot-reloads: edit a Go or Rust file on the host and that one service
# rebuilds inside its container in seconds — no image rebuild per change.
#
# The two FRONT-ENDS stay native on purpose: a GUI window can't run inside a
# Linux container, and Vite/Tauri hot-reload better on the host.
#
# Full runbook: docs/LOCAL_SETUP.md

# ── Shell ────────────────────────────────────────────────────────────
# On Windows, make defaults to cmd.exe, which cannot parse the POSIX tests
# in the recipes below (`[ -f ... ]`, if/fi). Force a real shell.
#
# It has to be Git Bash by absolute path, NOT plain `bash`: on Windows
# `bash` resolves to the WSL launcher stub in WindowsApps, which
# fails outright when WSL has no distro installed (the recommended
# `wsl --install --no-distribution` leaves it that way). The failure looks
# nothing like a shell problem.
ifeq ($(OS),Windows_NT)
  # 8.3 short name on purpose: MSYS2 builds of make (e.g. the one devkitPro
  # puts on PATH) split an unquoted SHELL at the space and die with
  # `make: C:/Program: No such file`. Both MSYS2 and ezwinports make run this.
  SHELL := C:/PROGRA~1/Git/bin/bash.exe
else
  SHELL := /bin/bash
endif

# docker/compose.override.yml is layered in automatically when it exists.
# Compose only auto-discovers an override next to the default compose.yml,
# and passing -f opts out of that discovery entirely — so name it
# explicitly. Gitignored and per-machine: host port remaps when something
# else already owns 5432/6379, extra mounts, whatever your box needs.
COMPOSE_OVERRIDE := $(wildcard docker/compose.override.yml)
COMPOSE      := docker compose -f docker/compose.yml $(if $(COMPOSE_OVERRIDE),-f $(COMPOSE_OVERRIDE))

.DEFAULT_GOAL := help
.PHONY: help setup doctor up down restart rebuild reset logs ps shell \
        web desktop dev screenshots marketing check kb

# ── Help ─────────────────────────────────────────────────────────────
# Targets are documented with `##<group>: description` and grouped below.
help:
	@node scripts/dev/help.mjs

# ── Setup ────────────────────────────────────────────────────────────
setup: ##setup: Generate every .env file (run this first; DEV_API=remote = front-end only, no Docker)
	@DEV_API="$(DEV_API)" node scripts/dev/setup.mjs

doctor: ##setup: Check Docker, ports and required tooling
	@node scripts/dev/doctor.mjs

# ── Run ──────────────────────────────────────────────────────────────
up: ##run: Start the backend, wait until healthy (svc= for a subset)
	@node scripts/dev/doctor.mjs --quiet
	@echo "[up] infrastructure..."
	@$(COMPOSE) up -d --wait postgres redis
	@if [ -n "$(svc)" ]; then \
	  echo "[up] $(svc) only (compose pulls in what it depends on)..."; \
	  $(COMPOSE) up -d --build $(svc); \
	else \
	  echo "[up] all services..."; \
	  $(COMPOSE) up -d --build --remove-orphans; \
	fi
	@$(SHELL) scripts/dev/wait-healthy.sh
	@$(COMPOSE) exec -T postgres psql -U scrollr -d scrollr -At -c "SELECT count(*) FROM trades" 2>/dev/null | grep -qx 0 && echo "[hint] no data yet - run 'make seed' to load the dev dataset." || true

down: ##run: Stop the backend (keeps your database)
	@$(COMPOSE) down --remove-orphans

restart: down up ##run: Stop and start again

# ── Data ─────────────────────────────────────────────────────────────
# Local dev runs with every upstream API key blank, so the ingesters stay up
# and serve whatever is in Postgres — which on a fresh clone is nothing. This
# loads a committed snapshot instead of making anyone paste a production key
# to see a working app. See scripts/dev/seed.sh.
seed: ##run: Load the committed dev dataset (makes no API calls)
	@$(SHELL) scripts/dev/seed.sh load

seed-capture: ##setup: Re-record the dev dataset from SOURCE_DATABASE_URL
	@$(SHELL) scripts/dev/seed.sh capture

# Production's database is on DigitalOcean's PRIVATE endpoint and cannot be
# reached from a laptop, so this runs psql in a throwaway pod inside the
# cluster and streams the result back. Read-only, content tables only.
seed-capture-prod: ##setup: Re-record the dev dataset from PRODUCTION (needs kubectl)
	@$(SHELL) scripts/dev/seed.sh capture --from-cluster

# The seed is a snapshot and does not move. This gives it a clock: games kick
# off, scores change, finals land, prices drift, and the app's caches are
# dropped each tick so what you see is what is in the database. No upstream
# requests, no API keys. Ctrl-C to stop. Re-anchors the data on "now" first.
live: ##run: Make the seeded dev data move (games, scores, prices) — no API calls
	@$(SHELL) scripts/dev/live.sh

dev: up ##run: Backend, then web + desktop in their own windows
	@$(SHELL) scripts/dev/launch-frontends.sh

web: ##run: Marketing site only, natively (Vite :3000)
	@cd myscrollr.com && npm run dev

desktop: ##run: Desktop app only, natively (Tauri)
	@cd desktop && npm run tauri:dev

screenshots: ##run: Re-shoot the site's ticker screenshots from the running dev app (Windows)
	@cd myscrollr.com && node scripts/capture-ticker.mjs $(args)

marketing: ##run: Shoot marketing PNGs from the real ticker (web build); args=--prod for myscrollr.com/bar/
	@test -f desktop/dist-embed/embed.html || (cd desktop && npx vite build --mode embed)
	@node scripts/marketing/shoot.mjs $(args)

# ── Iterate ──────────────────────────────────────────────────────────
# Editing Go/Rust source needs NO command here — the containers watch and
# rebuild. `rebuild` is for dependency changes (go.mod, Cargo.toml).
rebuild: ##iterate: Rebuild images after a dependency change (svc= for one)
	@$(COMPOSE) build $(svc)
	@$(COMPOSE) up -d --remove-orphans $(svc)

logs: ##iterate: Tail logs, all or one with svc=core-api
	@$(COMPOSE) logs -f --tail=80 $(svc)

ps: ##iterate: Show what's running
	@$(COMPOSE) ps

shell: ##iterate: Open a shell in a service, svc=core-api
	@test -n "$(svc)" || { echo "usage: make shell svc=core-api"; exit 1; }
	@$(COMPOSE) exec $(svc) sh

# The support knowledge base is generated (api/cmd/kbgen) from the docs, the
# settings copy, the widget catalog and the last eight GitHub releases, and
# CI diffs it. Regenerate after a release or an edit to one of its sources
# (each section of the file names its own). Host Go when there is one,
# otherwise the same image the backend runs on; GITHUB_TOKEN is optional.
kb: ##iterate: Regenerate the support knowledge base (api/internal/support/kb)
	@if command -v go >/dev/null 2>&1; then cd api && go run ./cmd/kbgen; 	else MSYS_NO_PATHCONV=1 docker run --rm -v "$(CURDIR):/src" -v scrollr-gomodcache:/go/pkg/mod -w /src/api -e GITHUB_TOKEN golang:1.26.12-alpine go run ./cmd/kbgen; fi

# ── Reset ────────────────────────────────────────────────────────────
reset: ##reset: Stop and wipe the database, Redis and build caches
	@$(COMPOSE) down -v --remove-orphans

check: ##reset: Run the test suites that can run locally
	@echo "-- desktop --"       && cd desktop        && npm test --silent
	@echo "-- myscrollr.com --" && cd myscrollr.com  && npm test --silent
	@echo "note: Go and Rust suites run in CI, no local toolchain needed."
